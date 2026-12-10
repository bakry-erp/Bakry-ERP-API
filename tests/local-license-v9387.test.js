import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, verify as verifySignature, webcrypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, '../..');
const read = relative => readFile(path.join(root, relative), 'utf8');

test('V9.3.88 schema migration v4 is additive, hash-pinned and registers local licenses', async () => {
  const manifest = JSON.parse(await read('database/sqlite/schema-migrations.json'));
  assert.equal(manifest.latestVersion, 4);
  const migration = manifest.migrations.find(item => item.version === 4);
  assert.ok(migration);
  const sql = await read(`database/sqlite/${migration.file}`);
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(sql).digest('hex'), migration.sha256);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS local_licenses/);
  assert.match(sql, /INSERT OR IGNORE INTO bakry_sqlite_store_registry/);
  assert.match(sql, /INSERT OR IGNORE INTO bakry_sqlite_module_registry/);
  assert.match(sql, /writesEnabled":false/);
});

test('local licensing is bound to the local mode and guards MotoDB writes', async () => {
  const [license, auth, records, login, html, bindings] = await Promise.all([
    read('js/modules/local-license.js'), read('js/modules/auth.js'), read('js/data/moto-db-records.js'),
    read('js/modules/auth-login-controller.js'), read('index.html'), read('js/data/sqlite-page-repository-bindings.js')
  ]);
  assert.match(license, /shouldEnforceLocalMode\(\)/);
  assert.match(license, /ECDSA/);
  assert.match(license, /installationId/);
  assert.match(auth, /localNoLicense \? '123456'/);
  assert.match(records, /BakryLocalLicense[\s\S]*?canWriteSync/);
  assert.match(records, /_assertUserWriteAllowed\(\)/);
  assert.match(license, /allowedPlans/);
  assert.doesNotMatch(license, /querySelectorAll\('#app-wrapper form button\[type=\"submit\"\]/);
  assert.match(login, /BakryLocalLicense\?\.initialize/);
  assert.match(html, /تفعيل اشتراك محلي/);
  assert.doesNotMatch(html, /إنشاء منشأة جديدة \(سحابي\)/);
  assert.doesNotMatch(html, /id="login-cloud-create-btn"/);
  assert.match(bindings, /local-license-activation[\s\S]*?local-licenses/);
});

test('embedded application public key is a valid P-256 SPKI key with a pinned fingerprint', async () => {
  const source = await read('js/modules/local-license.js');
  const pem = source.match(/const PUBLIC_KEY_PEM = `([\s\S]*?)`;/)?.[1];
  assert.ok(pem, 'embedded verification key exists');
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  assert.equal(createHash('sha256').update(der).digest('hex'), 'd3b4e5deef87af13ad9fcf28dc7ce4f66a6d2fb34fec02f165f58a2635cfcb84');
  const key = await webcrypto.subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(key);
});

test('offline issuer signs an installation-bound annual license with P-256', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'bakry-license-'));
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const keyFile = path.join(temp, 'issuer-private.pem');
    await writeFile(keyFile, privateKey, { mode: 0o600 });
    const installationId = '5c881e83-3e8f-4eaa-91a5-0ed66d630011';
    const result = spawnSync(process.execPath, [
      path.join(root, 'tools/issue-local-license.mjs'), '--key', keyFile,
      '--installation-id', installationId, '--plan', 'annual'
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const token = result.stdout.trim();
    const parts = token.split('.');
    assert.equal(parts.length, 3);
    assert.equal(parts[0], 'BKRY1');
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(payload.installationId, installationId);
    assert.equal(payload.plan, 'annual');
    assert.ok(Date.parse(payload.expiresAt) > Date.parse(payload.issuedAt));
    const signature = Buffer.from(parts[2], 'base64url');
    const valid = verifySignature('sha256', Buffer.from(parts[1]), {
      key: publicKey, dsaEncoding: 'ieee-p1363'
    }, signature);
    assert.equal(valid, true);
    const publicDer = Buffer.from(publicKey.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
    const subtleKey = await webcrypto.subtle.importKey('spki', publicDer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    assert.equal(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, subtleKey, signature, Buffer.from(parts[1])), true);
    for (const [plan, extra, expectedMonths] of [
      ['permanent', [], null], ['semiannual', [], 6], ['quarterly', [], 3],
      ['custom', ['--months', '2'], 2], ['custom', ['--days', '45'], null]
    ]) {
      const issued = spawnSync(process.execPath, [
        path.join(root, 'tools/issue-local-license.mjs'), '--key', keyFile,
        '--installation-id', installationId, '--plan', plan, ...extra
      ], { encoding: 'utf8' });
      assert.equal(issued.status, 0, issued.stderr);
      const issuedPayload = JSON.parse(Buffer.from(issued.stdout.trim().split('.')[1], 'base64url').toString('utf8'));
      assert.equal(issuedPayload.plan, plan);
      if (expectedMonths === null && plan === 'permanent') assert.equal(issuedPayload.expiresAt, null);
      else assert.ok(Date.parse(issuedPayload.expiresAt) > Date.parse(issuedPayload.issuedAt));
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('V9.3.88 release, worker and service-worker cache identities agree', async () => {
  const [release, worker, bridge, sw, html] = await Promise.all([
    read('js/core/app-release.js'), read('js/data/sqlite-db.dedicated-worker.js'),
    read('js/data/sqlite-runtime-bridge.js'), read('sw.js'), read('index.html')
  ]);
  assert.match(release, /V9\.3\.97/);
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.3\.97-r41'/);
  assert.match(bridge, /VERSION = '9\.3\.97-r41'/);
  assert.match(sw, /bakry-erp-local-v9397-r41/);
  assert.match(sw, /schema-v4\.sql/);
  assert.match(html, /app-release\.js\?v=9\.3\.97-r41/);
});
