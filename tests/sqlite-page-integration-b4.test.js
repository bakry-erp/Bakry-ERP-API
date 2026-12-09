import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadB4({ withApp = true } = {}) {
  const calls = [];
  const writes = [];
  const components = [
    'Dashboard','Customers','Guarantors','Suppliers','Products','Sales','Traffic',
    'Installments','Accounting','Reports','InventoryAudit','Defaults','Settings',
    'OutgoingRegister','SixMonthAudit','Audit','LocalLicense'
  ];
  const App = withApp ? Object.fromEntries(components.map(name => [name, {}])) : undefined;
  const MotoDB = {
    stores: ['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records','local_licenses'],
    async getAll(name) { calls.push(['motodb-getAll', name]); return [{ id: 91, source: 'motodb' }]; },
    async getById(name, id) { calls.push(['motodb-getById', name, id]); return { id, source: 'motodb' }; },
    async getAllByIndex(name, index, key) { calls.push(['motodb-index', name, index, key]); return [{ id: 92, source: 'motodb' }]; },
    async getSnapshot(names) { calls.push(['motodb-snapshot', names]); return Object.fromEntries(names.map(name => [name, []])); }
  };
  for (const method of [
    'add','addBatch','update','updateBatch','delete','deleteSaleCascade',
    'applyInstallmentScheduleChange','applyInstallmentPaymentBatch','applyDataConsistencyBatch',
    '_addUnlocked','_addBatchUnlocked','_updateUnlocked','_updateBatchUnlocked',
    '_deleteUnlocked','_deleteSaleCascadeUnlocked','_applyDataConsistencyBatchUnlocked',
    '_applyInstallmentScheduleChangeUnlocked','_applyInstallmentPaymentBatchUnlocked',
    'rawPut','rawApplyRemoteBatch','rawDelete','clearAll',
    'clearTenantReplicaForCloudRestore','clearVerifiedTenantPartition'
  ]) {
    MotoDB[method] = async (...args) => { writes.push([method, ...args]); return true; };
  }

  const window = { MotoDB, ...(App ? { App } : {}) };
  window.BakryAppRelease = { version: 'V9.3.91' };
  window.BakrySQLiteBridge = {
    async connect() { calls.push(['bridge-connect']); return true; },
    status() { return { originLockHeld: true, workerType: 'DedicatedWorker', liveWritesEnabled: false }; },
    async openCleanDatabase() { calls.push(['bridge-open']); return { opened: true, databaseName: 'bakry_erp_clean_local_v1.sqlite', schemaVersion: 4 }; },
    async closeCleanDatabase() { calls.push(['bridge-close']); return { closed: true }; },
    close() { calls.push(['bridge-close-port']); },
    async request(action, payload) {
      calls.push([action, payload]);
      if (action === 'database-has-store') return { supported: true };
      if (action === 'database-validate-record') return { record: payload.record, projection: {}, schemaVersion: 4 };
      if (action === 'database-delete-policy') return { allowed: true, mode: 'allow', blockers: [] };
      if (action === 'database-execute') {
        assert.equal(payload.options.mode, 'readonly');
        return payload.operations.map(operation => {
          if (operation.method === 'count' || operation.method === 'countByIndex') return 0;
          if (operation.method === 'get') return { id: operation.key, source: 'sqlite' };
          return [{ id: 1, source: 'sqlite' }];
        });
      }
      throw new Error(`Unexpected SQLite action: ${action}`);
    }
  };

  const context = vm.createContext({
    window, console, Object, Array, Set, Map, Number, String, TypeError, Error,
    Promise, RegExp, Date, JSON, Math
  });
  for (const file of [
    'js/data/sqlite-domain-schema-catalog.js',
    'js/data/sqlite-repository-contracts.js',
    'js/data/sqlite-module-registry.js',
    'js/data/sqlite-business-module-catalog.js',
    'js/data/sqlite-repository-runtime.js',
    'js/data/sqlite-page-repository-bindings.js',
    'js/data/sqlite-page-data-router.js'
  ]) vm.runInContext(read(file), context, { filename: file });
  return { window, context, calls, writes, components };
}

test('B4 registers every current business page against existing SQLite modules', () => {
  const { window, components } = loadB4();
  const bindings = window.BakrySQLitePageBindings;
  const pages = bindings.list();
  assert.equal(pages.length, 18);
  assert.equal(bindings.moduleCount, 24);
  assert.ok(pages.some(page => page.key === 'outgoing-register' && page.moduleIds.includes('outgoing-register')));
  assert.ok(pages.some(page => page.key === 'comprehensive-inventory' && page.moduleIds.includes('comprehensive-inventory')));
  assert.ok(pages.some(page => page.key === 'six-month-overdue' && page.moduleIds.includes('six-month-overdue')));
  assert.ok(pages.every(page => page.moduleIds.every(id => window.BakrySQLiteModuleRegistry.has(id))));
  for (const component of components) assert.ok(window.App[component].sqliteRepository, `${component} binding missing`);
  assert.equal(window.App.SQLiteRepositories, bindings);
});

test('B4 keeps MotoDB as default and provides a switchable readonly SQLite page provider', async () => {
  const { window, calls, writes } = loadB4();
  const router = window.BakrySQLitePageDataRouter;
  assert.equal(router.status().provider, 'motodb');
  assert.equal((await window.MotoDB.getAll('customers'))[0].source, 'motodb');
  assert.equal(calls.filter(([name]) => name === 'motodb-getAll').length, 1);

  const status = await router.selectProvider('sqlite-readonly');
  assert.equal(status.activeProviderIsSQLite, true);
  assert.equal((await window.MotoDB.getAll('customers'))[0].source, 'sqlite');
  assert.equal((await window.MotoDB.getById('sales', 7)).source, 'sqlite');
  assert.equal((await window.MotoDB.getAllByIndex('installments', 'bySaleId', 7))[0].source, 'sqlite');
  await assert.rejects(window.MotoDB.add('customers', { name: 'ممنوع' }), error => error.name === 'WritesDisabledError');
  await assert.rejects(window.MotoDB.clearAll(), error => error.name === 'WritesDisabledError');
  await assert.rejects(window.MotoDB.rawPut('customers', { id: 1 }), error => error.name === 'WritesDisabledError');
  assert.equal(writes.length, 0);
  assert.equal(router.status().indexedDbAccessByBusinessReads, false);

  const restored = await router.selectProvider('motodb');
  assert.equal(restored.provider, 'motodb');
  assert.ok(calls.some(([action]) => action === 'bridge-close'), 'leaving SQLite preview must release OPFS/Web Lock');
  assert.equal((await window.MotoDB.getAll('customers'))[0].source, 'motodb');
});

test('B4 allows adding a future page by registering a new module and one new page binding', () => {
  const { window } = loadB4();
  const schema = window.BakrySQLiteDomainSchemaCatalog;
  const registry = window.BakrySQLiteModuleRegistry;
  schema.registerExtension({ moduleId: 'vehicle-service', migrationKey: 'vehicle-service-v5', schemaVersion: 5, stores: ['vehicle_service'] });
  registry.register({ id: 'vehicle-service', title: 'الصيانة', kind: 'entity', stores: ['vehicle_service'], primaryStore: 'vehicle_service', schemaVersion: 5, migrationKey: 'vehicle-service-v5' });
  window.App.VehicleService = {};
  const page = window.BakrySQLitePageBindings.registerPage({
    key: 'vehicle-service', title: 'الصيانة', pageId: 'vehicle-service-page',
    component: 'VehicleService', modules: ['vehicle-service']
  });
  assert.equal(page.key, 'vehicle-service');
  assert.equal(window.App.VehicleService.sqliteRepository, page);
  assert.ok(window.BakrySQLitePageBindings.list().some(item => item.key === 'vehicle-service'));
  assert.throws(() => window.BakrySQLitePageBindings.registerPage({
    key: 'vehicle-service', title: 'مكرر', pageId: 'another-page', modules: ['vehicle-service']
  }), /مسجلة بالفعل/);
});

test('B4 database binding diagnostics checks every declared record store using count-only readonly calls', async () => {
  const { window, calls } = loadB4({ withApp: false });
  const report = await window.BakrySQLitePageBindings.verifyDatabaseBindings();
  assert.equal(report.status, 'page-bindings-ready-readonly');
  assert.equal(report.release, 'V9.3.91');
  assert.equal(report.moduleCount, 24);
  assert.equal(report.pageBindingCount, 18);
  assert.equal(report.registeredRecordStores, 20);
  assert.equal(report.operationalRows, 0);
  assert.equal(report.allStoresAccessible, true);
  assert.equal(report.liveWritesEnabled, false);
  assert.equal(report.indexedDbTouched, false);
  assert.equal(report.sourceDatabaseCopied, false);
  const readCalls = calls.filter(([action]) => action === 'database-execute');
  assert.equal(readCalls.length, 20);
  assert.ok(readCalls.every(([, payload]) => payload.options.mode === 'readonly' && payload.operations.every(operation => operation.method === 'count')));
});

test('B4 release, cache, page router order and legacy audit controls are safe', () => {
  const html = read('index.html');
  const diagnostics = read('sqlite-test.html');
  const sw = read('sw.js');
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.93'/);
  assert.match(sw, /bakry-erp-local-v9393-r31/);
  for (const [file, version] of [['sqlite-page-data-router.js', '9.3.88'], ['sqlite-page-repository-bindings.js', '9.3.91'], ['sqlite-page-integration-diagnostics.js', '9.3.91']]) {
    assert.ok(sw.includes(`${file}?v=${version}`), `${file} missing from Service Worker cache`);
  }
  assert.ok(html.indexOf('moto-db-ready.js') < html.indexOf('sqlite-page-data-router.js'));
  assert.ok(html.indexOf('sqlite-page-data-router.js') < html.indexOf('customers.js'));
  assert.ok(html.indexOf('six-month-audit.js') < html.indexOf('sqlite-page-repository-bindings.js'));
  assert.match(diagnostics, /Stage B4 — ربط صفحات البرنامج بمستودعات SQLite/);
  assert.match(diagnostics, /sqlite-page-bindings-run/);
  for (const id of ['stage4-run-readonly-plan','stage5b-run','stage5c-run']) {
    const button = diagnostics.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`));
    assert.ok(button && /disabled/.test(button[0]), `${id} should remain archived`);
  }
  assert.doesNotMatch(diagnostics, /disabled disabled/);
});
