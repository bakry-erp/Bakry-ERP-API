import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('R5.6 EXE routes exports through native Save As and hides install affordances only on desktop', () => {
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

test('R5.6 EXE keyboard shortcuts stay inside the active embedded tab', () => {
  const shell = read('js/platform/desktop-tabs-shell.js');
  const child = read('js/platform/desktop-tab-bridge.js');
  assert.match(shell, /event\.key === 'F5'/);
  assert.match(shell, /toggle_fullscreen/);
  assert.match(child, /location\.reload\(\)/);
  assert.match(child, /BAKRY_DESKTOP_REOPEN_TAB/);
  assert.match(child, /BAKRY_DESKTOP_CLOSE_TAB/);
  assert.match(child, /event\.ctrlKey && !event\.shiftKey[^\n]*key\.toLowerCase\(\) === 't'/);
  assert.match(child, /window\.print\(\)/);
  assert.match(child, /focusedForm\.requestSubmit\(\)/);
  assert.match(child, /input\[type=\"search\"\]/);
});

test('R5.6 native SQLite writes broadcast changes to sibling EXE tabs', () => {
  const bridge = read('js/data/sqlite-desktop-runtime-bridge.js');
  assert.match(bridge, /new BroadcastChannel\('bakry-desktop-sqlite-changes-v1'\)/);
  assert.match(bridge, /changeChannel\?\.postMessage/);
  assert.match(bridge, /bakry:sqlite-change/);
});

test('R5.6 notifications use a bounded native SQLite summary instead of loading all rows into WebView', () => {
  const toast = read('js/platform/desktop-notifications.js');
  const engine = read('desktop/backend/native_sqlite.py');
  assert.match(toast, /desktop-notification-summary/);
  assert.match(engine, /def _desktop_notification_summary/);
  assert.match(engine, /LIMIT \?/);
});

test('R5.6 legal cases page is registered as a separate SQLite extension', () => {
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

test('R5.6 release, installer and invoice identities stay centralized', () => {
  const manifest = JSON.parse(read('release.json'));
  const html = read('index.html');
  const setup = read('setup/BakryERP.iss');
  assert.equal(manifest.version, '9.4.12');
  assert.equal(manifest.displayVersion, 'V9.4.12');
  assert.equal(manifest.invoiceVersion, 'V9.4.12');
  assert.equal(manifest.release, 'R5.6');
  assert.equal(manifest.schemaVersion, 8);
  assert.match(html, /bakry-app-version" content="9\.4\.12"/);
  assert.match(setup, /V9\.4\.12-R5\.6/);
});
