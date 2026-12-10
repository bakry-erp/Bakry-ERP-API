'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('ERP PWA manifest has a stable identity, standalone display, and local icons', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.id, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some(icon => icon.sizes === '192x192'));
  assert.ok(manifest.icons.some(icon => icon.sizes === '512x512'));
  for (const icon of manifest.icons) assert.ok(fs.existsSync(path.join(root, icon.src.split('?')[0])));
});

test('ERP has an install action and beforeinstallprompt handler with a diagnostic fallback', () => {
  const html = read('index.html');
  const js = read('js/platform/pwa-install.js');
  assert.match(html, /id="bakry-install-app-btn"/);
  assert.match(html, /id="bakry-install-help"/);
  assert.match(js, /beforeinstallprompt/);
  assert.match(js, /appinstalled/);
  assert.match(js, /manifest-status/);
  assert.match(js, /serviceWorker/);
});

test('ERP service worker is secure-origin aware and the root worker skips the manager sub-scope', () => {
  const registration = read('js/platform/service-worker-registration.js');
  const worker = read('sw.js');
  assert.match(registration, /secureLocalhost/);
  assert.match(registration, /serviceWorker\)\.register|serviceWorker\.register/);
  assert.match(registration, /register\(scriptURL\.href/);
  assert.match(registration, /DOMContentLoaded/);
  assert.match(registration, /state\.error/);
  assert.match(worker, /bakry-erp-local-v9393-r31/);
  assert.match(worker, /url\.pathname\.startsWith\(managerPath\)\) return/);
  assert.doesNotMatch(worker, /'\.\/owner-app\/(?:index|local|sw)\.js?/);
});

test('ERP invoice footer and central release are V9.3.93', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.93'/);
  assert.equal((read('js/modules/sales.js').match(/window\.BakryAppRelease\?\.version/g) || []).length, 2);
  assert.match(read('js/modules/sales.js'), /'V9\.3\.93'/);
});
