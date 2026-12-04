import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadCoordination(lockManager) {
  const windowObject = {};
  const context = { window: windowObject, navigator: { locks: lockManager }, Promise, Boolean, Error, Object, Date };
  vm.runInNewContext(read('js/data/sqlite-tab-coordination.js'), context);
  return windowObject.BakrySQLiteTabCoordination;
}

test('Stage 3G second-tab probe detects an existing exclusive OPFS owner', async () => {
  const locks = {
    async request(name, options, callback) {
      assert.equal(name, 'bakry-erp-sqlite-opfs-owner-v1');
      assert.equal(options.mode, 'exclusive');
      assert.equal(options.ifAvailable, true);
      return callback(null);
    }
  };
  const coordination = loadCoordination(locks);
  const result = await coordination.probeOwnership();
  assert.equal(result.blockedByAnotherContext, true);
  assert.equal(result.acquired, false);
  assert.equal(result.sqliteOpened, false);
  assert.equal(result.businessDataTouched, false);
});

test('Stage 3G probe temporarily acquires and releases an available lock', async () => {
  let held = false;
  const locks = {
    async request(_name, _options, callback) {
      if (held) return callback(null);
      held = true;
      try { return await callback({ name: 'bakry-erp-sqlite-opfs-owner-v1' }); }
      finally { held = false; }
    }
  };
  const result = await loadCoordination(locks).probeOwnership();
  assert.equal(result.acquired, true);
  assert.equal(result.blockedByAnotherContext, false);
  assert.equal(held, false);
});

test('V9.3.61 diagnostic keeps the OPFS owner lock after a successful main run and offers release/reacquire controls', () => {
  const page = read('js/data/sqlite-diagnostics-page.js');
  const html = read('sqlite-test.html');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  assert.match(page, /V9\.3\.61/);
  assert.match(page, /lockRetainedForCoordination = true/);
  assert.match(page, /probeSecondTab/);
  assert.match(page, /reacquireAfterOwnerClosed/);
  assert.match(page, /releaseCurrentLock/);
  assert.match(page, /bakry_erp_stage3g_multitab_probe\.sqlite/);
  assert.match(html, /probe-other-tab/);
  assert.match(html, /reacquire-lock/);
  assert.match(html, /release-owner-lock/);
  assert.match(bridge, /const VERSION = '9\.3\.61'/);
  assert.match(bridge, /pagehide/);
});

test('sidebar build badge reads a single version metadata source and is present below developer phone', () => {
  const html = read('index.html');
  const releaseModule = read('js/core/app-release.js');
  const css = read('css/app-release.css');
  assert.match(html, /meta name="bakry-app-version" content="9\.3\.61"/);
  assert.match(html, /<span>01105353506<\/span><div class="sidebar-build-version"/);
  assert.match(html, /data-app-release/);
  assert.match(html, /js\/core\/app-release\.js\?v=9\.3\.61/);
  assert.match(releaseModule, /meta\[name="bakry-app-version"\]/);
  assert.match(releaseModule, /data-app-release/);
  assert.match(css, /sidebar-build-version/);
});

test('V9.3.61 stays local-first and does not enable live SQLite writes or cloud synchronization', () => {
  const page = read('js/data/sqlite-diagnostics-page.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const engine = read('js/data/sqlite-storage-engine.js');
  const core = read('js/data/moto-db-core.js');
  const roadmap = read('Bakry_ERP_V9_3_61_PHASE_CONTINUATION_AND_ROADMAP_AR.md');
  assert.match(page, /localOnly: true/);
  assert.match(page, /liveWritesEnabled: false/);
  assert.match(worker, /liveWritesEnabled: false/);
  assert.match(core, /version:\s*8/);
  assert.match(engine, /stage3\(\?:c\|f\|g\)/);
  assert.match(roadmap, /المزامنة السحابية \| مؤجلة بالكامل/);
  assert.doesNotMatch(page, /cloudSync\.sync|fetch\(.*cloud/i);
});
