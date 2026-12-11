import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('Windows desktop reuses the current application shell and loads the native bridge before the browser bridge', () => {
  const html = read('index.html');
  assert.match(html, /<meta name="bakry-app-version" content="9\.4\.13">/);
  assert.ok(html.indexOf('js/data/sqlite-desktop-runtime-bridge.js') < html.indexOf('js/data/sqlite-runtime-bridge.js'));
  assert.match(read('js/data/sqlite-runtime-bridge.js'), /BakryDesktopRuntime\.createBridge\(\)/);
  const spec = read('desktop/BakryERP.spec');
  assert.match(spec, /Path\("app"\) \/ name \/ relative_parent/);
  assert.match(read('desktop/window_host.py'), /webview\.start\([\s\S]*gui=engine/);
  assert.doesNotMatch(read('desktop/main.py'), /webbrowser\.open|msedge\.exe|chrome\.exe|--app=/);
});

test('Windows local mode does not register a Service Worker and updater only checks when explicitly requested', () => {
  assert.match(read('js/platform/service-worker-registration.js'), /disabled-native-desktop/);
  const updater = read('js/platform/release-updater.js');
  assert.match(updater, /window\.BakryDesktopRuntime\?\.isDesktop === true/);
  assert.match(updater, /options\.manual !== true/);
  const nativeBridge = read('desktop/native_bridge.py');
  assert.match(nativeBridge, /api\.github\.com\/repos\/bakry-erp\/Bakry-erp\/releases\/latest/);
  assert.match(read('js/platform/desktop-native-bridge.js'), /getLatestInstallerInfo:[\s]*\(\) => callNative\('get_latest_installer_info'\)/);
  const init = updater.slice(updater.indexOf('function init()'));
  assert.doesNotMatch(init, /fetchManifestManually|setInterval|registration\.update/);
});

test('Windows native bridge is shared with the authenticated local API service', () => {
  const main = read('desktop/main.py');
  const api = read('desktop/backend/api.py');
  const host = read('desktop/window_host.py');
  const native = read('desktop/native_bridge.py');
  assert.match(main, /native_api = DesktopNativeBridge\(data\)/);
  assert.match(main, /native_bridge=native_api/);
  assert.match(api, /@app\.post\("\/native\/rpc"\)/);
  assert.match(api, /check_token\(request\)/);
  assert.match(host, /native_api\.attach_window\(window\)/);
  assert.match(native, /def invoke_native\(/);
});

test('native desktop layer declares the required Python/FastAPI/Uvicorn/SQLite ports and packaging', () => {
  const requirements = read('desktop/requirements.txt');
  const build = read('desktop/build_windows.bat');
  const main = read('desktop/main.py');
  const api = read('desktop/backend/api.py');
  assert.match(requirements, /fastapi==/);
  assert.match(requirements, /uvicorn==/);
  assert.match(requirements, /pyinstaller==/);
  assert.match(requirements, /pywebview==/);
  assert.match(requirements, /pythonnet==/);
  assert.match(requirements, /pywin32==306/);
  assert.match(build, /py -3\.12/);
  assert.match(build, /PyInstaller/);
  assert.match(read('setup/BakryERP.iss'), /NDP48-x86-x64-AllOS-ENU/);
  const setup = read('setup/BakryERP.iss');
  assert.match(setup, /MicrosoftEdgeWebView2RuntimeInstaller/);
  assert.match(setup, /\{autodesktop\}\\Bakry ERP/);
  assert.match(setup, /SetupBaseName \"BakryERP-Setup-x64-V9\.4\.13-R5\.7-HF1\"/);
  assert.match(setup, /BakryERP-Setup-Windows7-x86-V9\.4\.13-R5\.7-HF1/);
  assert.match(setup, /BakryERP-Setup-Windows7-x64-V9\.4\.13-R5\.7-HF1/);
  assert.match(setup, /OutputBaseFilename=\{#SetupBaseName\}/);
  assert.match(read('.github/workflows/build-windows-exe.yml'), /BakryERP-Windows-x64-V9\.4\.13-R5\.7-HF1/);
  assert.match(read('.github/workflows/build-windows7-exe.yml'), /BakryERP-Windows7-\$\{\{ matrix\.arch \}\}-V9\.4\.13-R5\.7-HF1/);
  assert.match(main, /UI_HOST, UI_PORT = .*18080/);
  assert.match(main, /API_HOST, API_PORT = .*18081/);
  assert.match(api, /SQLite Native\/Python/);
});

test('every declared release resource exists in the current project used by the PyInstaller app bundle', () => {
  const manifest = JSON.parse(read('release.json'));
  assert.equal(manifest.version, '9.4.13');
  assert.equal(manifest.displayVersion, manifest.invoiceVersion);
  assert.equal(manifest.hotfix, 'HF1');
  for (const entry of manifest.assets.resources) {
    const relative = entry.url.split('?')[0].replace(/^\.\//, '');
    assert.ok(fs.existsSync(path.join(root, relative)), `missing release resource: ${relative}`);
  }
});
