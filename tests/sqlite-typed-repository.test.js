import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadRuntime() {
  const calls = [];
  const window = {
    BakrySQLiteBridge: {
      async connect() { calls.push(['connect']); return true; },
      status() { return { originLockHeld: true, workerType: 'DedicatedWorker', liveWritesEnabled: false }; },
      async openCleanDatabase() { return { opened: true, databaseName: 'bakry_erp_clean_local_v1.sqlite', schemaVersion: 4 }; },
      close() { calls.push(['close']); },
      async closeCleanDatabase() { return { closed: true }; },
      async request(action, payload) {
        calls.push([action, payload]);
        if (action === 'database-has-store') return { supported: true };
        if (action === 'database-validate-record') {
          const record = { ...payload.record };
          if (payload.storeName === 'customers' && record.displayName === undefined && record.name) record.displayName = record.name;
          return { store: payload.storeName, record, projection: { display_name: record.displayName || null }, fieldsValidated: 1, schemaVersion: 4 };
        }
        if (action === 'database-delete-policy') {
          if (payload.storeName === 'customers') return { store: 'customers', id: payload.recordId, allowed: false, mode: 'foreign-key', reason: 'مرتبط بمبيعات', blockers: [{ sourceStore: 'sales', count: 1 }] };
          return { store: payload.storeName, id: payload.recordId, allowed: true, mode: 'allow', reason: '', blockers: [] };
        }
        if (action === 'database-execute') {
          assert.equal(payload.options.mode, 'readonly');
          return payload.operations.map(operation => operation.method === 'get' ? { id: operation.key, name: 'سجل حالي' } : operation.method === 'count' ? 1 : [{ id: 4 }]);
        }
        throw new Error(`Unexpected action ${action}`);
      }
    }
  };
  const context = vm.createContext({ window, console, Object, Array, Set, Map, Number, String, TypeError, Error, Promise, RegExp });
  vm.runInContext(read('js/data/sqlite-domain-schema-catalog.js'), context);
  vm.runInContext(read('js/data/sqlite-repository-contracts.js'), context);
  vm.runInContext(read('js/data/sqlite-module-registry.js'), context);
  vm.runInContext(read('js/data/sqlite-business-module-catalog.js'), context);
  vm.runInContext(read('js/data/sqlite-repository-runtime.js'), context);
  return { window, calls };
}

test('typed repository exposes read, validation and write-plan methods while blocking all actual writes', async () => {
  const { window, calls } = loadRuntime();
  const runtime = window.BakrySQLiteRepositoryRuntime;
  const customers = runtime.createRepository('customers');
  assert.equal(runtime.schemaVersion, 4);
  assert.equal(runtime.writesEnabled, false);
  assert.equal(customers.writesEnabled, false);
  assert.equal(customers.writePlansEnabled, true);

  const createPlan = await customers.prepareCreate({ name: 'عميل جديد' });
  assert.equal(createPlan.method, 'add');
  assert.equal(createPlan.record.displayName, 'عميل جديد');
  assert.equal(createPlan.projection.display_name, 'عميل جديد');
  assert.equal(createPlan.validated, true);

  const updatePlan = await customers.prepareUpdate(4, { phone: '01000000000' });
  assert.equal(updatePlan.method, 'put');
  assert.equal(updatePlan.record.id, 4);
  assert.equal(updatePlan.record.name, 'سجل حالي');
  assert.equal(updatePlan.record.phone, '01000000000');

  await assert.rejects(customers.create({ name: 'لا تكتب' }), error => error.name === 'WritesDisabledError');
  await assert.rejects(customers.update(4, { phone: '010' }), error => error.name === 'WritesDisabledError');
  await assert.rejects(customers.remove(4), error => error.name === 'WritesDisabledError');
  await assert.rejects(customers.executePrepared(createPlan), error => error.name === 'WritesDisabledError');
  assert.equal(calls.some(([action]) => action === 'database-commit-batch'), false);
  assert.equal(calls.filter(([action]) => action === 'database-execute').every(([, payload]) => payload.options.mode === 'readonly'), true);
});

test('typed repository enforces module ownership, derived read-only behavior and deletion policy', async () => {
  const { window } = loadRuntime();
  const customers = window.BakrySQLiteRepositoryRuntime.createRepository('customers');
  await assert.rejects(customers.prepareDelete(4), /مرتبط بمبيعات/);

  const outgoing = window.BakrySQLiteRepositoryRuntime.createRepository('outgoing-register');
  const deletePlan = await outgoing.prepareDelete(9);
  assert.equal(deletePlan.method, 'delete');
  assert.equal(deletePlan.deletePolicy.allowed, true);

  const report = window.BakrySQLiteRepositoryRuntime.createRepository('comprehensive-inventory');
  await assert.rejects(report.prepareCreate({}), /مشتق/);
  await assert.rejects(outgoing.prepareCreate({}, { store: 'sales' }), /غير معلن/);
});

test('future modules can keep using the same generic repository contract', async () => {
  const { window } = loadRuntime();
  const catalog = window.BakrySQLiteDomainSchemaCatalog;
  const registry = window.BakrySQLiteModuleRegistry;
  catalog.registerExtension({ moduleId: 'vehicle-service', migrationKey: 'vehicle-service-v5', schemaVersion: 5, stores: ['vehicle_service'] });
  registry.register({ id: 'vehicle-service', title: 'الصيانة', kind: 'entity', stores: ['vehicle_service'], primaryStore: 'vehicle_service', schemaVersion: 5, migrationKey: 'vehicle-service-v5' });
  const repo = window.BakrySQLiteRepositoryRuntime.createRepository('vehicle-service');
  assert.equal(repo.module.id, 'vehicle-service');
  assert.equal(repo.writesEnabled, false);
  await assert.rejects(repo.create({}), error => error.name === 'WritesDisabledError');
});

test('V9.3.88 wires the typed schema migration and cache while the Worker blocks clean database writes', () => {
  const html = read('index.html');
  const testHtml = read('sqlite-test.html');
  const sw = read('sw.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.93'/);
  assert.match(sw, /bakry-erp-local-v9393-r31/);
  assert.match(sw, /schema-v3\.sql\?v=3-7c119680d954/);
  assert.match(sw, /sqlite-repository-runtime\.js\?v=9\.3\.88/);
  assert.match(html, /sqlite-repository-runtime\.js\?v=9\.3\.88/);
  assert.match(testHtml, /sqlite-repository-runtime\.js\?v=9\.3\.88/);
  assert.match(worker, /function assertCleanDatabaseWritesDisabled/);
  assert.match(worker, /database-validate-record/);
  assert.match(worker, /database-delete-policy/);
});
