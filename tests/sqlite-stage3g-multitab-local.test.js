import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadCoordination(lockManager, bridgeLockName = 'bakry-erp-sqlite-opfs-owner-v1') {
  const windowObject = { BakrySQLiteBridge: { lockName: bridgeLockName } };
  const context = { window: windowObject, navigator: { locks: lockManager }, Promise, Boolean, Error, Object, Date, TypeError, String };
  vm.runInNewContext(read('js/data/sqlite-tab-coordination.js'), context);
  return windowObject.BakrySQLiteTabCoordination;
}

test('Stage 3G probe checks the exact same lock name used by the live bridge', async () => {
  let requestedName = null;
  const locks = {
    async request(name, options, callback) {
      requestedName = name;
      assert.equal(options.mode, 'exclusive');
      assert.equal(options.ifAvailable, true);
      return callback(null);
    }
  };
  const coordination = loadCoordination(locks, 'bakry-erp-sqlite-opfs-owner-v1');
  const result = await coordination.probeOwnership();
  assert.equal(requestedName, 'bakry-erp-sqlite-opfs-owner-v1');
  assert.equal(result.blockedByAnotherContext, true);
  assert.equal(result.acquired, false);
  assert.equal(result.sqliteOpened, false);
  assert.equal(result.businessDataTouched, false);
});

test('Stage 3G available diagnostic lease is released before the next bridge acquisition', async () => {
  let held = false;
  const locks = {
    async request(_name, _options, callback) {
      if (held) return callback(null);
      held = true;
      try { return await callback({ name: _name }); }
      finally { held = false; }
    }
  };
  const result = await loadCoordination(locks).probeOwnership();
  assert.equal(result.acquired, true);
  assert.equal(result.blockedByAnotherContext, false);
  assert.equal(result.diagnosticLeaseReleased, true);
  assert.equal(held, false);
});

test('Stage 3G reacquire path reports lock, prior record and integrity as separate checks', () => {
  const page = read('js/data/sqlite-diagnostics-page.js');
  const html = read('sqlite-test.html');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  assert.match(page, /V9\.3\.63/);
  assert.match(page, /تحرير قفل التبويب الأول/);
  assert.match(page, /امتلاك التبويب الثاني للقفل/);
  assert.match(page, /قراءة سجل التبويب السابق/);
  assert.match(page, /Integrity Check بعد إعادة الامتلاك/);
  assert.match(page, /probeOwnership\(window\.BakrySQLiteBridge\?\.lockName\)/);
  assert.match(page, /bakry_erp_stage3g_multitab_probe\.sqlite/);
  assert.match(html, /reacquire-lock/);
  assert.match(bridge, /const VERSION = '9\.3\.63'/);
  assert.match(bridge, /pagehide/);
});

test('sidebar release badge is stacked below the developer phone on desktop and mobile', () => {
  const html = read('index.html');
  const releaseModule = read('js/core/app-release.js');
  const css = read('css/app-release.css');
  assert.match(html, /meta name="bakry-app-version" content="9\.3\.63"/);
  assert.match(html, /developer-phone[\s\S]*sidebar-build-version/);
  assert.match(html, /data-app-release/);
  assert.match(html, /js\/core\/app-release\.js\?v=9\.3\.63/);
  assert.match(releaseModule, /meta\[name="bakry-app-version"\]/);
  assert.match(css, /flex-direction:\s*column\s*!important/);
  assert.match(css, /width:\s*min\(100%,\s*176px\)/);
});

test('Stage 3H records Chrome/PWA environment only and does not touch SQLite or business data', () => {
  const html = read('sqlite-test.html');
  const surface = read('js/data/sqlite-pwa-surface-diagnostics.js');
  const page = read('js/data/sqlite-diagnostics-page.js');
  assert.match(html, /المرحلة 3H/);
  assert.match(html, /sqlite-pwa-surface-diagnostics\.js\?v=9\.3\.62/);
  assert.match(surface, /display-mode:\s*standalone/);
  assert.match(surface, /bakry_erp_stage3h_surface_checks_v1/);
  assert.match(surface, /businessDataTouched:\s*false/);
  assert.match(surface, /sqliteOpened:\s*false/);
  assert.match(page, /تسجيل بيئة التشغيل الحالية/);
  assert.match(html, /مسح سجلات مقارنة Chrome وPWA فقط/);
  assert.match(page, /coordinationChecks\.length === 0 && !hasSurfaceRecord/);
});

test('Stage 3H stores separate browser and installed-PWA snapshots without opening SQLite', async () => {
  const storage = new Map();
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key)
  };
  const windowObject = { location: { search: '?bakry_surface=pwa' }, innerWidth: 390, innerHeight: 844, matchMedia: query => ({ matches: query === '(display-mode: standalone)' }) };
  const navigatorObject = {
    standalone: false,
    userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/130 Mobile',
    storage: { async persisted() { return true; }, async estimate() { return { usage: 100, quota: 1000 }; } },
    onLine: true,
    serviceWorker: { controller: {} }
  };
  const context = { window: windowObject, navigator: navigatorObject, localStorage, URLSearchParams, globalThis: { isSecureContext: true }, Date, Object, Boolean, String, Number, JSON, Promise };
  vm.runInNewContext(read('js/data/sqlite-pwa-surface-diagnostics.js'), context);
  const result = await windowObject.BakrySQLitePwaSurfaceDiagnostics.recordCurrentSurface();
  assert.equal(result.current.surface, 'pwa');
  assert.equal(result.current.persistentStorage, true);
  assert.equal(result.current.opfsApi, false);
  assert.equal(result.current.businessDataTouched, false);
  assert.equal(result.current.sqliteOpened, false);
  assert.equal(Boolean(result.saved.pwa), true);
  assert.equal(windowObject.BakrySQLitePwaSurfaceDiagnostics.clearSavedSurfaces(), true);
  assert.equal(storage.size, 0);
});

test('V9.3.63 stays local-first and keeps IndexedDB as the live engine', () => {
  const page = read('js/data/sqlite-diagnostics-page.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const core = read('js/data/moto-db-core.js');
  const roadmap = read('Bakry_ERP_V9_3_62_PHASE_CONTINUATION_AND_ROADMAP_AR.md');
  assert.match(page, /localOnly: true/);
  assert.match(page, /liveWritesEnabled: false/);
  assert.match(worker, /liveWritesEnabled: false/);
  assert.match(core, /version:\s*8/);
  assert.match(roadmap, /المزامنة السحابية \| مؤجلة بالكامل/);
  assert.doesNotMatch(page, /cloudSync\.sync|fetch\(.*cloud/i);
});
