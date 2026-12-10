import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'js/platform/local-session-coordinator.js'), 'utf8');
const SESSION_KEY = 'bakry_local_shared_session_v1';

function createHarness(shared, now = { value: 1_000_000 }) {
  const session = new Map();
  const windowListeners = new Map();
  const documentListeners = new Map();
  const classNames = new Set(['bakry-authenticated']);
  const hint = { style: {}, textContent: '' };
  const overlay = { style: {} };
  const app = { setAttribute() {} };
  const rootElement = {
    classList: {
      contains: name => classNames.has(name),
      remove: (...names) => names.forEach(name => classNames.delete(name))
    },
    removeAttribute() {}
  };
  const nodes = new Map([['app-wrapper', app], ['login-overlay', overlay], ['login-hint', hint]]);
  const document = {
    visibilityState: 'visible',
    documentElement: rootElement,
    addEventListener: (name, fn) => documentListeners.set(name, fn),
    getElementById: id => nodes.get(id) || null
  };
  const localStorage = {
    getItem: key => shared.has(key) ? shared.get(key) : null,
    setItem: (key, value) => shared.set(key, String(value)),
    removeItem: key => shared.delete(key)
  };
  const sessionStorage = {
    getItem: key => session.get(key) ?? null,
    setItem: (key, value) => session.set(key, String(value)),
    removeItem: key => session.delete(key)
  };
  class FakeDate extends Date { static now() { return now.value; } }
  const window = {
    CloudSync: { isActive: () => false },
    addEventListener: (name, fn) => windowListeners.set(name, fn),
    setInterval: () => 1,
    App: { switchUserRole() {} }
  };
  vm.runInNewContext(source, { window, document, localStorage, sessionStorage, Date: FakeDate, JSON, String, Number, Set, Math, console });
  return { window, document, documentListeners, windowListeners, sessionStorage, nodes, now, shared };
}

test('local session is shared across tabs and switching tabs does not create a logout', () => {
  const shared = new Map([['bakry_login_mode', 'local']]);
  const first = createHarness(shared);
  const second = createHarness(shared);
  assert.equal(first.window.BakryLocalSession.begin('admin'), true);
  assert.equal(second.window.BakryLocalSession.read(), 'admin');
  const record = JSON.parse(shared.get(SESSION_KEY));
  second.windowListeners.get('storage')({ key: SESSION_KEY, newValue: shared.get(SESSION_KEY) });
  assert.equal(second.sessionStorage.getItem('motomax_session'), 'admin');
  assert.equal(record.role, 'admin');
  assert.equal(first.window.BakryLocalSession.read(), 'admin');
});

test('session expires after 60 idle minutes and only real visible-tab activity renews it', () => {
  const shared = new Map([['bakry_login_mode', 'local']]);
  const tab = createHarness(shared);
  const api = tab.window.BakryLocalSession;
  assert.equal(api.begin('admin'), true);
  const startedAt = JSON.parse(shared.get(SESSION_KEY)).lastActivityAt;

  tab.now.value += 20 * 60 * 1000;
  tab.windowListeners.get('pointerdown')?.(); // activity listener exists on window, not a document timer.
  // Trigger the captured activity handler explicitly.
  const pointer = tab.windowListeners.get('pointerdown');
  assert.equal(typeof pointer, 'function');
  pointer();
  const afterActivity = JSON.parse(shared.get(SESSION_KEY)).lastActivityAt;
  assert.ok(afterActivity > startedAt);

  tab.now.value += 10 * 60 * 1000;
  assert.equal(api.write('sales'), true);
  assert.equal(JSON.parse(shared.get(SESSION_KEY)).lastActivityAt, afterActivity, 'role changes must not slide the idle deadline');

  tab.document.visibilityState = 'hidden';
  tab.now.value += 61 * 60 * 1000;
  pointer();
  assert.equal(JSON.parse(shared.get(SESSION_KEY)).lastActivityAt, afterActivity, 'background-tab interaction must not renew the session');
  tab.document.visibilityState = 'visible';
  assert.equal(api.checkIdle(), false);
  assert.equal(shared.has(SESSION_KEY), false);
  assert.equal(tab.sessionStorage.getItem('motomax_session'), null);
  assert.equal(tab.nodes.get('login-overlay').style.display, 'flex');
  assert.match(tab.nodes.get('login-hint').textContent, /ساعة كاملة/);
});

test('explicit logout propagates to a sibling tab without clearing databases or license data', () => {
  const shared = new Map([['bakry_login_mode', 'local'], ['license_marker', 'keep']]);
  const first = createHarness(shared);
  const second = createHarness(shared);
  first.window.BakryLocalSession.begin('accounting');
  second.window.BakryLocalSession.read();
  first.window.BakryLocalSession.clear();
  second.windowListeners.get('storage')({ key: SESSION_KEY, newValue: null });
  assert.equal(second.sessionStorage.getItem('motomax_session'), null);
  assert.equal(shared.get('license_marker'), 'keep');
  assert.equal(shared.has(SESSION_KEY), false);
  assert.equal(second.nodes.get('login-overlay').style.display, 'flex');
});

test('startup and release policy preserve full diagnostics and explicit manual-only updates', () => {
  const motoDb = fs.readFileSync(path.join(root, 'js/data/moto-db-core.js'), 'utf8');
  const worker = fs.readFileSync(path.join(root, 'js/data/sqlite-db.dedicated-worker.js'), 'utf8');
  const updater = fs.readFileSync(path.join(root, 'js/platform/release-updater.js'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(root, 'js/platform/auth-state-bootstrap.js'), 'utf8');
  assert.match(motoDb, /database-startup-check/);
  assert.match(worker, /PRAGMA quick_check\(1\)/);
  assert.match(worker, /PRAGMA integrity_check/);
  assert.match(updater, /options\.manual !== true/);
  assert.doesNotMatch(updater, /new Worker\(|addEventListener\('online'|scheduleBackgroundCheck|bakry_release_background_check_enabled/);
  assert.match(bootstrap, /80000/);
  assert.match(bootstrap, /Date\.now\(\) - lastActivityAt/);
  assert.match(bootstrap, /Never let a stale per-tab sessionStorage value resurrect a local session/);
});
