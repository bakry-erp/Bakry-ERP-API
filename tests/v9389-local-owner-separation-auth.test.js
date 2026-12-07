import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

const read = path => fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('V9.3.89 R5 keeps cloud and local owner pages isolated', () => {
  const cloud = read('owner-app/index.html');
  const local = read('owner-app/local.html');
  assert.match(cloud, /إدارة الاشتراكات السحابية/);
  assert.doesNotMatch(cloud, /local-manager-auth-form|local-license-registry\.js/);
  assert.match(cloud, /href="local\.html"/);
  assert.match(local, /id="local-manager-auth-form"/);
  assert.match(local, /id="local-license-records-body"/);
  assert.doesNotMatch(local, /api-client|auth-controller|subscriptions-controller|owner\.js|api-config/);
});

test('V9.3.89 R5 bootstraps the requested local Admin credential as a PBKDF2 hash', () => {
  const source = read('js/owner/local-license-registry.js');
  const salt = source.match(/BOOTSTRAP_SALT = '([a-f0-9]+)'/i)?.[1];
  const hash = source.match(/BOOTSTRAP_HASH = '([a-f0-9]+)'/i)?.[1];
  assert.ok(salt && /^[a-f0-9]{32}$/i.test(salt), 'bootstrap salt must be a random 128-bit value');
  assert.ok(hash && /^[a-f0-9]{64}$/i.test(hash), 'bootstrap PBKDF2 verifier must be 256 bits');
  assert.match(source, /PBKDF2_ITERATIONS = 310000/);
  assert.match(source, /local-admin-v2/);
  assert.match(source, /seedBootstrapAuth\(d\)/);
  assert.match(source, /await refreshAuthGate\(\);\s*\}\)\.catch/);
  assert.doesNotMatch(source, /await refreshAuthGate\(\);\s*await render\(\);/);
});

test('V9.3.89 R5 refreshes central version and both PWA caches', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.92'/);
  assert.match(read('owner-app/sw.js'), /bakry-license-manager-pwa-v1-2-0-r3/);
  assert.match(read('owner-app/sw.js'), /'\.\/local\.html'/);
  assert.doesNotMatch(read('sw.js'), /owner-app\/local\.html/);
  assert.match(read('owner-app/sw.js'), /bakry-license-manager-pwa-v1-2-0-r3/);
});
