'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('Owner PWA has a unique app id and a non-overlapping scope', () => {
  const manifest = JSON.parse(read('owner-app/manifest.webmanifest'));
  const cloudManifest = JSON.parse(read('owner-app/manifest-cloud.webmanifest'));
  assert.equal(manifest.id, './local.html');
  assert.equal(cloudManifest.id, './cloud');
  assert.equal(manifest.scope, './');
  assert.equal(cloudManifest.scope, './');
  assert.notEqual(manifest.id, cloudManifest.id);
});

test('Legacy owner URL is only a redirect and cannot install as the ERP root app', () => {
  const html = read('owner.html');
  assert.match(html, /owner-app\/\?view=cloud/);
  assert.doesNotMatch(html, /rel=["']manifest["']/i);
  assert.doesNotMatch(html, /serviceWorker\.register/i);
});

test('Owner authentication initializes the first-run password gate', () => {
  const js = read('js/owner/local-license-registry.js');
  assert.match(js, /await refreshAuthGate\(\)/);
  assert.match(js, /local-manager-confirm-wrap/);
  assert.match(js, /async function resetLocalPassword/);
  assert.match(js, /store.delete\(AUTH_KEY\)/);
});

test('Owner workspace route survives reload through URL state', () => {
  const js = read('js/owner/local-license-registry.js');
  assert.match(js, /searchParams\.set\('view',selected\)/);
  assert.match(js, /searchParams\.get\('view'\)/);
  assert.match(js, /popstate/);
});

test('Owner worker registration does not trigger a reload loop', () => {
  const js = read('js/owner/owner-pwa-registration.js');
  assert.match(js, /navigator\.serviceWorker\.register\('\.\/sw\.js'/);
  assert.doesNotMatch(js, /location\.reload\(/);
  assert.match(js, /controllerchange/);
});

test('Owner worker and root worker use new R3 cache identities', () => {
  assert.match(read('owner-app/sw.js'), /bakry-license-manager-pwa-v1-2-0-r3/);
  assert.match(read('sw.js'), /bakry-erp-local-v9393-r31/);
});
