import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

 test('V9.4.13 R5.7 login exposes local activation only', () => {
  const html = read('index.html');
  assert.match(html, /id="login-local-activate-btn"/);
  assert.doesNotMatch(html, /id="login-cloud-create-btn"/);
  assert.doesNotMatch(html, /id="login-retry-local-db"/);
  assert.doesNotMatch(html, /id="sidebar-activate-btn"/);
  assert.doesNotMatch(html, /تفعيل النسخة الكاملة/);
});

test('SQLite startup keeps bounded automatic owner recovery without a retry control', () => {
  const startup = read('js/core/app-startup.js');
  assert.match(startup, /await MotoDB\.ensureReady\(\)/);
  assert.match(startup, /transientOwnerErrors/);
  assert.match(startup, /setTimeout\(resolve, 450\)/);
  assert.doesNotMatch(startup, /login-retry-local-db|retryButton/);
});

test('manual updater installs a waiting bridge only after explicit confirmation', () => {
  const updater = read('js/platform/release-updater.js');
  assert.match(updater, /await registration\.update\(\)/);
  assert.match(updater, /BAKRY_GET_PRECACHE_REPORT/);
  assert.match(updater, /migrationPending \|\| report\.legacyBridge/);
  assert.match(updater, /BAKRY_ACTIVATE_UPDATE/);
  assert.match(updater, /options\.manual !== true/);
  const init = updater.slice(updater.indexOf('function init()'));
  assert.doesNotMatch(init, /registration\.update|fetchManifestManually|setInterval|addEventListener\('online'/);
});

test('stable service worker keeps a durable bridge for old BAKRY_ACTIVATE_UPDATE clients', () => {
  const worker = read('sw.js');
  assert.match(worker, /const LEGACY_BRIDGE_PROTOCOL = 1/);
  assert.match(worker, /const MIGRATION_RELEASE = 'V9\.4\.13'/, 'legacy version guards must see the current target release, not a stale bridge version');
  assert.match(worker, /legacyBridge: true, bridgeProtocol: LEGACY_BRIDGE_PROTOCOL/);
  assert.match(worker, /message\.type === 'BAKRY_ACTIVATE_UPDATE'/);
  assert.match(worker, /const expectedRelease = String\(message\.expectedRelease \|\| ''\)/);
  assert.match(worker, /precacheManifest\(manifest/);
  assert.match(worker, /activateCache\(manifest\.cacheName, manifest\)/);
  assert.match(worker, /await self\.skipWaiting\(\)/);
  assert.match(worker, /BAKRY_UPDATE_FAILED/);
});

test('R5.7 release identity is aligned and leaves the database schema untouched', () => {
  const manifest = JSON.parse(read('release.json'));
  assert.equal(manifest.version, '9.4.13');
  assert.equal(manifest.displayVersion, 'V9.4.13');
  assert.equal(manifest.release, 'R5.7');
  assert.equal(manifest.workerBuild, '9.4.13-r57');
  assert.equal(manifest.workerProtocol, 13);
  assert.equal(manifest.invoiceVersion, 'V9.4.13');
  assert.equal(manifest.schemaVersion, 8);
  assert.equal(manifest.sqliteRuntime, '3.55.0');
  assert.equal(manifest.sqliteRuntimeCache, 'bakry-sqlite-runtime-3.55.0-r57');
  assert.equal(manifest.cacheName, 'bakry-erp-local-v9413-r57');
  assert.ok(manifest.assets.resources.every(item => !item.url.includes('9.4.6-r50')));
});
