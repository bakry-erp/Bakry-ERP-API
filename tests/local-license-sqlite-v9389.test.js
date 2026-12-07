import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('C1 license database is a separate additive SQLite schema with activation and usage-clock history', () => {
  const schema = read('database/sqlite/license-schema-v1.sql');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS license_activations/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS license_activation_history/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS license_runtime_state/);
  assert.match(schema, /token_fingerprint TEXT NOT NULL UNIQUE/);
  assert.match(schema, /active_license_id TEXT REFERENCES license_activations/);
  assert.match(schema, /database_purpose','local-license-only'/);
  assert.doesNotMatch(schema, /DROP TABLE|DELETE FROM|bakry_erp_local/i);
});

test('license repository can invoke only dedicated license SQLite actions and fails without the bridge', () => {
  const repository = read('js/data/sqlite-license-repository.js');
  assert.match(repository, /bakry_local_licenses_v1\.sqlite/);
  assert.match(repository, /openLicenseDatabase/);
  assert.match(repository, /readLicenseState/);
  assert.match(repository, /activateLocalLicense/);
  assert.match(repository, /touchLicenseClock/);
  assert.match(repository, /closeLicenseDatabase/);
  assert.match(repository, /LOCK_RETRIES/);
  assert.match(repository, /SQLite الخاص بالتراخيص غير محمّل/);
  assert.doesNotMatch(repository, /openCleanDatabase|database-commit-batch|database-clear-operational-data/);
});

test('Dedicated Worker independently verifies the signed BKRY1 token before persisting it', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(worker, /LICENSE_SCHEMA_SHA256 = 'ef97cfb4fa75ffe5632cef619b5b2809d2c0135e83f0675ba0942b636dd0cf4e'/);
  assert.match(worker, /verifyLicenseTokenInWorker\(token\)/);
  assert.match(worker, /crypto\.subtle\.verify\(\{ name:'ECDSA', hash:'SHA-256' \}/);
  assert.match(worker, /payload\.installationId !== installationId/);
  assert.match(worker, /license-db-activate/);
  assert.match(worker, /liveBusinessWritesEnabled: false/);
  assert.match(worker, /opfs-sahpool.*opfs-wl.*opfs/);
  assert.match(worker, /last_seen_hmac=NULL/);
});

test('Local licensing uses SQLite as its authoritative activation and expiry store', () => {
  const license = read('js/modules/local-license.js');
  assert.match(license, /BakrySQLiteLicenseRepository/);
  assert.match(license, /repository\.activate\(/);
  assert.match(license, /repository\.read\(/);
  assert.match(license, /repository\.touch\(/);
  assert.match(license, /state: 'expired'/);
  assert.match(license, /CLOCK_TOLERANCE_MS/);
  assert.match(license, /clock-rollback/);
  assert.match(license, /storage: 'SQLite-OPFS'/);
  assert.match(license, /getIntegrityKey\(false\)/);
  assert.doesNotMatch(license, /localStorage\.setItem\(LEGACY_LICENSE_KEY/);
});

test('Business-data live writes remain disabled and MotoDB remains the active IndexedDB engine', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const moto = read('js/data/moto-db-core.js');
  const records = read('js/data/moto-db-records.js');
  assert.match(worker, /كتابة SQLite التشغيلية معطلة في هذا الإصدار/);
  assert.match(worker, /liveWritesEnabled: false/);
  assert.match(bridge, /sourceEngine: 'MotoDB\/IndexedDB'/);
  assert.match(moto, /indexedDB\.open\(this\.dbName, this\.version\)/);
  assert.match(records, /BakryLocalLicense\?\.canWriteSync/);
  assert.match(records, /الاشتراك المحلي غير مفعل أو منتهٍ/);
});

test('owner local page points to Windows official issuer and removes the obsolete JSON request workflow', () => {
  const html = read('owner-app/local.html');
  const script = read('js/owner/local-license-registry.js');
  assert.match(html, /إصدار الأكواد الرسمي — كمبيوتر Windows/);
  assert.match(html, /الهاتف مخصص للاختبار والتحقق فقط/);
  assert.match(html, /Installation ID للجهاز المستهدف/);
  assert.match(html, /تسجيل كود محلي موقّع/);
  assert.doesNotMatch(html, /إنشاء طلب إصدار JSON|تحميل ملف JSON/);
  assert.doesNotMatch(script, /format:'bakry-local-license-request-v1'|download\(`Bakry_Local_License_Request/);
});

test('Windows issuer public CNG coordinates match the public SPKI pinned in the client', () => {
  const license = read('js/modules/local-license.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const issuer = read('tools/license-issuer-update/LicenseIssuer.ps1');
  const pemMatch = license.match(/-----BEGIN PUBLIC KEY-----([\s\S]*?)-----END PUBLIC KEY-----/);
  assert.ok(pemMatch, 'client SPKI public key not found');
  const publicKey = createPublicKey(`-----BEGIN PUBLIC KEY-----${pemMatch[1]}-----END PUBLIC KEY-----`);
  const jwk = publicKey.export({ format: 'jwk' });
  const cngMatch = issuer.match(/FromBase64String\('([^']+)'\)/);
  assert.ok(cngMatch, 'Windows issuer CNG public blob not found');
  const cng = Buffer.from(cngMatch[1], 'base64');
  assert.equal(cng.length, 72);
  assert.equal(cng.readUInt32LE(0), 0x31534345);
  assert.equal(cng.readUInt32LE(4), 32);
  assert.equal(cng.subarray(8, 40).toString('base64url'), jwk.x);
  assert.equal(cng.subarray(40, 72).toString('base64url'), jwk.y);
  assert.match(worker, /LICENSE_PUBLIC_KEY_SPKI_B64/);
});

test('Windows issuer protects the private key with CurrentUser DPAPI and verifies signatures before showing codes', () => {
  const issuer = read('tools/license-issuer-update/LicenseIssuer.ps1');
  assert.match(issuer, /DataProtectionScope\]::CurrentUser/);
  assert.match(issuer, /ProtectedData\]::Protect/);
  assert.match(issuer, /ProtectedData\]::Unprotect/);
  assert.match(issuer, /BCryptSignHash/);
  assert.match(issuer, /BCryptVerifySignature/);
  assert.match(issuer, /VerifyData\(\$signingInput,\$signature,\$publicBlob\)/);
  assert.match(issuer, /Array\]::Clear\(\$keyBlob/);
  assert.match(issuer, /issuer-private-key\.dpapi/);
  assert.doesNotMatch(issuer, /-----BEGIN (?:EC )?PRIVATE KEY-----/);
});

test('Windows issuer update package contains no private-key material and documents safe in-place migration', () => {
  const toolDir = path.join(root, 'tools/license-issuer-update');
  const all = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes:true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else all.push(full);
    }
  };
  walk(toolDir);
  assert.ok(all.length >= 4);
  assert.equal(all.some(file => /\.(?:pem|pfx|p12|cng|key)$/i.test(file)), false);
  const script = read('tools/license-issuer-update/LicenseIssuer.ps1');
  const readme = read('tools/license-issuer-update/README_V1_1_AR.md');
  assert.match(script, /DataProtectionScope\]::CurrentUser/);
  assert.match(script, /issuer-private-key\.cng/);
  assert.match(readme, /لا يحتوي أي ملف/);
  assert.match(readme, /احتفظ بمجلد أداة الإصدار السابق/);
});
