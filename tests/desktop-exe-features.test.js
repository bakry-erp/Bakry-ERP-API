import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('R5.7 EXE routes exports through native Save As and hides install affordances only on desktop', () => {
  const native = read('js/platform/desktop-native-bridge.js');
  const desktop = read('js/platform/desktop-experience.js');
  const tabs = read('desktop-tabs.html');
  assert.match(native, /save_file/);
  assert.match(native, /anchor\.download/);
  assert.match(native, /saveBlob\(await response\.blob\(\), filename\)/);
  assert.match(desktop, /BakryDesktopRuntime\?\.isDesktop !== true/);
  assert.match(desktop, /bakry-install-app-btn/);
  assert.match(tabs, /desktop-tabs-shell\.js/);
});

test('R5.7 EXE keyboard shortcuts stay inside the active embedded tab', () => {
  const shell = read('js/platform/desktop-tabs-shell.js');
  const child = read('js/platform/desktop-tab-bridge.js');
  const native = read('js/platform/desktop-native-bridge.js');
  assert.match(shell, /event\.key === 'F5'/);
  assert.match(shell, /toggleFullscreen/);
  assert.match(child, /BakryDesktopBridge\?\.toggleFullscreen/);
  assert.match(native, /callNative\('toggle_fullscreen'\)/);
  assert.match(child, /location\.reload\(\)/);
  assert.match(child, /BAKRY_DESKTOP_REOPEN_TAB/);
  assert.match(child, /BAKRY_DESKTOP_CLOSE_TAB/);
  assert.match(child, /event\.ctrlKey && !event\.shiftKey[^\n]*key\.toLowerCase\(\) === 't'/);
  assert.match(child, /window\.print\(\)/);
  assert.match(child, /focusedForm\.requestSubmit\(\)/);
  assert.match(child, /input\[type=\"search\"\]/);
});

test('R5.7 HF1 native Windows features use authenticated loopback RPC, not pywebview JS injection', () => {
  const native = read('js/platform/desktop-native-bridge.js');
  const shell = read('js/platform/desktop-tabs-shell.js');
  const api = read('desktop/backend/api.py');
  const main = read('desktop/main.py');
  assert.match(native, /\/api\/local-sqlite\/native\/rpc/);
  assert.match(native, /X-Bakry-Desktop-Token/);
  assert.match(native, /get_native_status/);
  assert.doesNotMatch(shell, /window\.pywebview/);
  assert.match(api, /@app\.post\("\/native\/rpc"\)/);
  assert.match(api, /bridge\.invoke_native/);
  assert.match(main, /create_api_app\(root, data, native_bridge=native_api\)/);
});

test('R5.7 native SQLite writes broadcast changes to sibling EXE tabs', () => {
  const bridge = read('js/data/sqlite-desktop-runtime-bridge.js');
  assert.match(bridge, /new BroadcastChannel\('bakry-desktop-sqlite-changes-v1'\)/);
  assert.match(bridge, /changeChannel\?\.postMessage/);
  assert.match(bridge, /bakry:sqlite-change/);
});

test('R5.7 notifications use a bounded native SQLite summary instead of loading all rows into WebView', () => {
  const toast = read('js/platform/desktop-notifications.js');
  const engine = read('desktop/backend/native_sqlite.py');
  assert.match(toast, /desktop-notification-summary/);
  assert.match(engine, /def _desktop_notification_summary/);
  assert.match(engine, /LIMIT \?/);
});

test('R5.7 legal cases page is registered as a separate SQLite extension', () => {
  const cases = read('js/modules/cases.js');
  const bindings = read('js/data/sqlite-page-repository-bindings.js');
  const schema = read('database/sqlite/schema-v8.sql');
  assert.match(cases, /const CASE_STORE = 'cases_records'/);
  assert.match(cases, /linkedCustomerId/);
  assert.match(cases, /linkedSaleId/);
  assert.match(cases, /guarantorSlot/);
  assert.match(cases, /preview\(row\)/);
  assert.match(bindings, /key: 'cases'/);
  assert.match(schema, /CREATE TABLE cases_records/);
});

test('R5.7 release, installer and invoice identities stay centralized', () => {
  const manifest = JSON.parse(read('release.json'));
  const html = read('index.html');
  const setup = read('setup/BakryERP.iss');
  assert.equal(manifest.version, '9.4.13');
  assert.equal(manifest.displayVersion, 'V9.4.13');
  assert.equal(manifest.invoiceVersion, 'V9.4.13');
  assert.equal(manifest.release, 'R5.7');
  assert.equal(manifest.schemaVersion, 8);
  assert.match(html, /bakry-app-version" content="9\.4\.13"/);
  assert.match(setup, /V9\.4\.13-R5\.7/);
});


test('R5.7 Windows automatic backups use verified native SQLite snapshots instead of rebuilding full WebView JSON snapshots', () => {
  const coordinator = read('js/backup/local-backup-coordinator.js');
  const runtime = read('js/data/sqlite-desktop-runtime-bridge.js');
  assert.match(coordinator, /BakryDesktopRuntime\?\.isDesktop === true/);
  assert.match(coordinator, /BakrySQLiteBackupEngine\?\.createVerifiedSnapshot/);
  assert.match(coordinator, /externalMirror/);
  assert.match(runtime, /scheduleAutomatic\?\.\(\{ databaseName: databaseName \|\| 'bakry_erp_clean_local_v1\.sqlite'/);
});

test('R5.7 global search caches normalized customer, guarantor, sale and stock indexes until SQLite changes', () => {
  const search = read('js/live-search.js');
  assert.match(search, /loadGlobalSearchSnapshot/);
  assert.match(search, /globalSearchSnapshotPromise/);
  assert.match(search, /bakry:sqlite-change/);
  assert.match(search, /customers', 'units', 'sales/);
  assert.match(search, /normalizedRank/);
});


test('R5.7 PageData does not cache a stale in-flight read after the store is invalidated', async () => {
  const source = read('js/core/app-data.js');
  const listeners = new Map();
  const deferred = [];
  let reads = 0;
  const windowObject = { addEventListener: (name, handler) => listeners.set(name, handler) };
  const context = {
    App: {}, window: windowObject,
    MotoDB: { stores: ['sales'], getAll: () => { reads += 1; return new Promise(resolve => deferred.push(resolve)); } },
    Promise, Map, Set, Object, Array, Number, String, Boolean, Date, Math, Error, TypeError, console
  };
  vm.runInNewContext(source, context);
  const pendingRead = context.App.PageData.get('sales');
  await Promise.resolve();
  assert.equal(reads, 1);
  context.App.PageData.invalidate('sales');
  deferred[0]([{ id: 1 }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2, 'the invalidated in-flight result must trigger a fresh SQLite read');
  deferred[1]([{ id: 2 }]);
  const result = await pendingRead;
  assert.equal(result[0].id, 2);
  const cached = await context.App.PageData.get('sales');
  assert.equal(cached[0].id, 2);
  assert.equal(reads, 2);
});


test('R5.7 HF1 all native automatic backup writes use the authenticated Windows bridge', () => {
  const settings = read('js/modules/settings.js');
  assert.match(settings, /BakryDesktopBridge\?\.saveBackupFile/);
  assert.doesNotMatch(settings, /window\.pywebview\?\.api/);
  assert.match(settings, /savedToFolder = savedNatively/);
});
