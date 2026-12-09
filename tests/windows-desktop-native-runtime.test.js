import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('Windows desktop reuses the current application shell and loads the native bridge before the browser bridge', () => {
  const html = read('index.html');
  assert.match(html, /<meta name="bakry-app-version" content="9\.4\.8">/);
  assert.ok(html.indexOf('js/data/sqlite-desktop-runtime-bridge.js') < html.indexOf('js/data/sqlite-runtime-bridge.js'));
  assert.match(read('js/data/sqlite-runtime-bridge.js'), /BakryDesktopRuntime\.createBridge\(\)/);
  assert.match(read('desktop/BakryERP.spec'), /Tree\(str\(path\), prefix=f"app\//);
});

test('Windows local mode does not register a Service Worker and updater only checks when explicitly requested', () => {
  assert.match(read('js/platform/service-worker-registration.js'), /disabled-native-desktop/);
  const updater = read('js/platform/release-updater.js');
  assert.match(updater, /window\.BakryDesktopRuntime\?\.isDesktop === true/);
  assert.match(updater, /options\.manual !== true/);
  assert.match(updater, /github\.com\/bakry-erp\/Bakry-erp\/releases\/latest/);
  const init = updater.slice(updater.indexOf('function init()'));
  assert.doesNotMatch(init, /fetchManifestManually|setInterval|registration\.update/);
});

test('native desktop layer declares the required Python/FastAPI/Uvicorn/SQLite ports and packaging', () => {
  const requirements = read('desktop/requirements.txt');
  const build = read('desktop/build_windows.bat');
  const main = read('desktop/main.py');
  const api = read('desktop/backend/api.py');
  assert.match(requirements, /fastapi==/);
  assert.match(requirements, /uvicorn==/);
  assert.match(requirements, /pyinstaller==/);
  assert.match(build, /py -3\.12/);
  assert.match(build, /PyInstaller/);
  assert.match(main, /UI_HOST, UI_PORT = .*18080/);
  assert.match(main, /API_HOST, API_PORT = .*18081/);
  assert.match(api, /SQLite Native\/Python/);
});

test('every declared release resource exists in the current project used by the PyInstaller app bundle', () => {
  const manifest = JSON.parse(read('release.json'));
  assert.equal(manifest.version, '9.4.8');
  assert.equal(manifest.displayVersion, manifest.invoiceVersion);
  for (const entry of manifest.assets.resources) {
    const relative = entry.url.split('?')[0].replace(/^\.\//, '');
    assert.ok(fs.existsSync(path.join(root, relative)), `missing release resource: ${relative}`);
  }
});
