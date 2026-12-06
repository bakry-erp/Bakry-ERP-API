import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadPlanner(initialStoredReport = null) {
  const listeners = new Map();
  const makeElement = () => ({ disabled: false, value: '', textContent: '', children: [], append(node) { this.children.push(node); }, replaceChildren(...nodes) { this.children = nodes; }, addEventListener(name, fn) { listeners.set(name, fn); } });
  const elements = new Map();
  const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); }, createElement() { return makeElement(); } };
  const storage = new Map();
  if (initialStoredReport) storage.set('bakry_erp_stage4_migration_planner_v1', JSON.stringify(initialStoredReport));
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  const windowObject = { indexedDB: {}, dispatchEvent() {} };
  const context = { window: windowObject, document, localStorage, Date, Object, String, Number, Array, Boolean, RegExp, Error, TypeError, Promise, Set, JSON, CustomEvent: function CustomEvent(name) { this.type = name; }, setTimeout, clearTimeout };
  vm.runInNewContext(read('js/data/sqlite-migration-planner.js'), context);
  return { planner: windowObject.BakrySQLiteMigrationPlanner, windowObject, elements };
}

test('Stage 4 store planner maps only the 16 operational stores to same-name SQLite targets', () => {
  const { planner } = loadPlanner();
  const { classifyStore, OPERATIONAL_STORES } = planner.internals;
  assert.equal(OPERATIONAL_STORES.length, 16);
  for (const store of OPERATIONAL_STORES) {
    const plan = classifyStore(store);
    assert.equal(plan.category, 'operational');
    assert.equal(plan.target, store);
    assert.match(plan.policy, /Shadow Verification/);
  }
});

test('Stage 4 protects cloud metadata, outbox, backups and file handles with separate policies', () => {
  const { planner } = loadPlanner();
  const { classifyStore } = planner.internals;
  assert.equal(classifyStore('cloud_meta').category, 'system');
  assert.match(classifyStore('cloud_meta').policy, /مفاتيح أو قيم اعتماد حساسة/);
  assert.match(classifyStore('cloud_outbox').policy, /مرحلة المزامنة/);
  assert.match(classifyStore('backup_snapshots').policy, /مرحلة النسخ الاحتياطي/);
  assert.equal(classifyStore('file_handles').category, 'capability');
  assert.match(classifyStore('file_handles').policy, /تبقى.*IndexedDB/);
});

test('Stage 4 database discovery allows only existing Bakry local DB naming conventions and masks tenant IDs', () => {
  const { planner } = loadPlanner();
  const { APP_DATABASE_PATTERN, safeDatabaseLabel } = planner.internals;
  assert.equal(APP_DATABASE_PATTERN.test('bakry_erp_local'), true);
  assert.equal(APP_DATABASE_PATTERN.test('bakry_erp_local_offline'), true);
  assert.equal(APP_DATABASE_PATTERN.test('bakry_erp_local_tenant_0123456789abcdef0123456789abcdef'), true);
  assert.equal(APP_DATABASE_PATTERN.test('unrelated-user-database'), false);
  assert.doesNotMatch(safeDatabaseLabel('bakry_erp_local_tenant_0123456789abcdef0123456789abcdef'), /0123456789abcdef/);
});

test('Stage 4 IndexedDB planner uses only readonly transactions and count requests', () => {
  const source = read('js/data/sqlite-migration-planner.js');
  assert.match(source, /db\.transaction\(storeNames, 'readonly'\)/);
  assert.match(source, /objectStore\.count\(\)/);
  assert.match(source, /recordBodiesRead: false/);
  assert.match(source, /sourceDatabaseMutated: false/);
  assert.match(source, /recordsCopied: false/);
  assert.match(source, /request\.onupgradeneeded[\s\S]*request\.transaction\.abort\(\)/);
  assert.doesNotMatch(source, /indexedDB\.open\([^)]*,\s*\d+/);
});

test('Stage 4 synthetic rehearsal writes only fixed fixtures to its isolated OPFS database', () => {
  const source = read('js/data/sqlite-migration-planner.js');
  assert.match(source, /bakry_erp_stage4_migration_probe\.sqlite/);
  assert.match(source, /990640001/);
  assert.match(source, /990640002/);
  assert.match(source, /990640003/);
  assert.match(source, /sourceIndexedDbRead: false/);
  assert.match(source, /sourceIndexedDbWritten: false/);
  assert.match(source, /businessDataTouched: false/);
  assert.match(source, /liveWritesEnabled: false/);
});

test('legacy Stage 4 controls remain archived and disabled on the diagnostics page', () => {
  const html = read('sqlite-test.html');
  const page = read('js/data/sqlite-diagnostics-page.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const engine = read('js/data/sqlite-storage-engine.js');
  assert.match(html, /أرشيف قديم — تخطيط الترحيل/);
  assert.match(html, /id="stage4-discover-databases"[^>]*disabled/);
  assert.match(html, /id="stage4-run-readonly-plan"[^>]*disabled/);
  assert.match(html, /id="stage4-run-synthetic-trial"[^>]*disabled/);
  assert.match(html, /sqlite-migration-planner\.js\?v=9\.3\.64/);
  assert.match(page, /stage4MigrationPlanner/);
  assert.match(page, /V9\.3\.82/);
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.3\.85'/);
  assert.match(bridge, /const VERSION = '9\.3\.85'/);
  assert.match(engine, /bakry_erp_stage\(\?:3\(\?:c\|f\|g\)\|4\|5\)/);
});

test('Stage 4 keeps the live IndexedDB schema and data path unchanged', () => {
  const core = read('js/data/moto-db-core.js');
  const dbFacade = read('js/db.js');
  const page = read('js/data/sqlite-migration-planner.js');
  assert.match(core, /version:\s*8/);
  assert.match(core, /dbName:\s*'bakry_erp_local'/);
  assert.match(dbFacade, /db\.version\s*=\s*Math\.max\(Number\(db\.version\)\s*\|\|\s*0,\s*8\)/);
  assert.match(page, /sourceDatabaseMutated: false/);
  assert.match(page, /sourceRecordsCopied: false/);
  assert.match(page, /sourceIndexedDbWritten: false/);
});


test('Stage 4 planner inventories an existing DB through one readonly transaction and closes it', async () => {
  const { planner, windowObject, elements } = loadPlanner();
  const modes = [];
  let closed = false;
  let openedName = '';
  const names = ['customers', 'sales', 'cloud_meta', 'file_handles'];
  const mockDb = {
    version: 8,
    objectStoreNames: names,
    close() { closed = true; },
    transaction(scope, mode) {
      modes.push({ scope: [...scope], mode });
      const tx = {
        objectStore(name) {
          return {
            keyPath: name === 'cloud_meta' ? 'key' : 'id',
            autoIncrement: name !== 'cloud_meta',
            indexNames: name === 'sales' ? [] : [],
            count() {
              const request = { result: name === 'customers' ? 12 : name === 'sales' ? 4 : 1 };
              queueMicrotask(() => request.onsuccess?.());
              return request;
            }
          };
        }
      };
      queueMicrotask(() => tx.oncomplete?.());
      return tx;
    }
  };
  windowObject.indexedDB = {
    async databases() { return [{ name: 'bakry_erp_local', version: 8 }, { name: 'other-app-db', version: 1 }]; },
    open(name) {
      openedName = name;
      const request = {};
      queueMicrotask(() => { request.result = mockDb; request.onsuccess?.(); });
      return request;
    }
  };
  await planner.discoverDatabases();
  elements.get('stage4-source-database').value = 'bakry_erp_local';
  const plan = await planner.runReadOnlyPlan();
  assert.equal(openedName, 'bakry_erp_local');
  assert.equal(closed, true);
  assert.equal(modes.length, 1);
  assert.equal(modes[0].mode, 'readonly');
  assert.deepEqual(plan.stores.map(item => item.store), names);
  assert.equal(plan.totalOperationalRecords, 16);
  assert.equal(plan.recordBodiesRead, false);
  assert.equal(plan.sourceDatabaseMutated, false);
  assert.equal(plan.recordsCopied, false);
  assert.equal(plan.sqliteOpened, false);
});


test('Stage 4 restores its own saved report after a page reload without rerunning source scans', () => {
  const saved = {
    release: 'V9.3.64',
    discovery: { candidateCount: 1, databases: [] },
    readOnlyPlan: { generatedAt: '2026-12-05T00:00:00.000Z', decision: 'ready-for-stage-5-shadow-verification' },
    syntheticSqliteTrial: { status: 'passed', targetDatabase: 'bakry_erp_stage4_migration_probe.sqlite' }
  };
  const { planner, elements } = loadPlanner(saved);
  assert.equal(planner.restoreStoredReport(), true);
  const report = planner.readReport();
  assert.equal(report.readOnlyPlan.generatedAt, saved.readOnlyPlan.generatedAt);
  assert.equal(report.syntheticSqliteTrial.status, 'passed');
  assert.match(elements.get('stage4-status').textContent, /محفوظة محليًا/);
});
