'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('License manager pages load only in-scope duplicated assets', () => {
  for (const file of ['owner-app/index.html', 'owner-app/local.html']) {
    const html = read(file);
    assert.doesNotMatch(html, /\.\.\/(?:css|js|icons|webfonts)\//);
    assert.match(html, /\.\/assets\//);
    assert.doesNotMatch(html, /js\/core\/app-release\.js/);
  }
});

test('Cloud and local license-manager PWAs have separate identities within their own scope', () => {
  const cloud = JSON.parse(read('owner-app/manifest-cloud.webmanifest'));
  const local = JSON.parse(read('owner-app/manifest.webmanifest'));
  assert.notEqual(cloud.id, local.id);
  assert.equal(cloud.scope, './');
  assert.equal(local.scope, './');
  for (const manifest of [cloud, local]) {
    assert.match(manifest.start_url, /^\.\//);
    for (const icon of manifest.icons) assert.ok(fs.existsSync(path.join(root, 'owner-app', icon.src.split('?')[0].replace(/^\.\//, ''))));
  }
});

test('License manager worker and cache are isolated from the ERP root worker', () => {
  const ownerSw = read('owner-app/sw.js');
  const erpSw = read('sw.js');
  assert.match(ownerSw, /bakry-license-manager-pwa-v1-2-0-r3/);
  assert.match(ownerSw, /!url\.pathname\.startsWith\(scopePath\)/);
  assert.match(erpSw, /url\.pathname\.startsWith\(managerPath\)\) return/);
  assert.doesNotMatch(ownerSw, /bakry-erp-local-v/);
});

test('License manager has a separate release identity, session key, and IndexedDB registry', () => {
  assert.match(read('owner-app/assets/js/owner/owner-release.js'), /BakryOwnerRelease/);
  assert.doesNotMatch(read('owner-app/index.html'), /BakryAppRelease|bakry-app-version/);
  assert.match(read('owner-app/assets/js/owner/auth-controller.js'), /bakry_license_manager_owner_token_v1/);
  assert.match(read('owner-app/assets/js/owner/bootstrap.js'), /bakry_license_manager_owner_token_v1/);
  assert.match(read('owner-app/assets/js/owner/local-license-registry.js'), /bakry-owner-local-license-registry-v1/);
});

test('Windows issuer uses DPAPI and a dedicated LOCALAPPDATA namespace; ERP validates the public signature', () => {
  const issuer = read('tools/license-issuer-update/LicenseIssuer.ps1');
  const client = read('js/modules/local-license.js');
  assert.match(issuer, /BakryERP\\LicenseIssuer/);
  assert.match(issuer, /DataProtectionScope\]::CurrentUser/);
  assert.match(issuer, /ProtectedData\]::Protect/);
  assert.match(client, /PUBLIC_KEY_PEM/);
  assert.match(client, /crypto\.subtle\.verify/);
  assert.doesNotMatch(client, /PRIVATE KEY/);
});


test('Both PWA pre-cache manifests point only to files that exist inside their own app scope', () => {
  for (const workerPath of ['sw.js', 'owner-app/sw.js']) {
    const worker = read(workerPath);
    const match = worker.match(/const CORE = \[(.*?)\];/s);
    assert.ok(match, `${workerPath} CORE list must exist`);
    const entries = [...match[1].matchAll(/['\"]([^'\"]+)['\"]/g)].map(item => item[1]);
    assert.ok(entries.length > 20, `${workerPath} must pre-cache its app shell`);
    for (const entry of entries) {
      const relative = entry.split('?')[0].replace(/^\.\//, '');
      const owner = workerPath.startsWith('owner-app/') ? 'owner-app/' : '';
      assert.ok(fs.existsSync(path.join(root, owner, relative)), `${workerPath} missing ${entry}`);
    }
  }
  assert.doesNotMatch(read('sw.js'), /\.\/owner-app\/assets\//);
  assert.doesNotMatch(read('owner-app/sw.js'), /\.\.\/js\//);
});
