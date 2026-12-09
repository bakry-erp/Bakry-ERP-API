import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadRegistry() {
  const window = {};
  const context = vm.createContext({ window, console, Object, Array, Set, Map, Number, String, TypeError, Error });
  vm.runInContext(read('js/data/sqlite-domain-schema-catalog.js'), context);
  vm.runInContext(read('js/data/sqlite-repository-contracts.js'), context);
  vm.runInContext(read('js/data/sqlite-module-registry.js'), context);
  vm.runInContext(read('js/data/sqlite-business-module-catalog.js'), context);
  return { window, context };
}

test('SQLite module catalogue contains independent and derived Bakry ERP domains', () => {
  const { window } = loadRegistry();
  const modules = window.BakrySQLiteBusinessModules.list();
  const byId = new Map(modules.map(module => [module.id, module]));

  assert.equal(window.BakrySQLiteBusinessModules.validation.valid, true);
  assert.equal(byId.get('outgoing-register').kind, 'entity');
  assert.deepEqual(Array.from(byId.get('outgoing-register').stores), ['outgoing_records']);
  assert.equal(byId.get('comprehensive-inventory').kind, 'derived');
  assert.equal(byId.get('six-month-overdue').kind, 'derived');
  assert.equal(byId.get('invoices').aliasOf, 'sales');
  assert.equal(byId.get('purchases').status, 'schema-ready-not-ui-wired');
  assert.equal(byId.get('guarantors').kind, 'derived');
  assert.equal(byId.get('sales').stores.includes('sale_guarantors'), false);
  assert.ok(modules.length >= 22);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.currentSchemaVersion, 4);
  assert.ok(window.BakrySQLiteDomainSchemaCatalog.getRelationship('sale_guarantors.customer_id'));
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.listRelationships().length, 31);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.listStores().filter(store => store.kind === 'record').length, 20);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.getStore('outgoing_records').ownerModule, 'outgoing-register');
  assert.equal(byId.get('invoices').stores[0], 'sales');
});

test('future modules can be registered additively after the initial registry is finalized', () => {
  const { window } = loadRegistry();
  const registry = window.BakrySQLiteModuleRegistry;
  window.BakrySQLiteDomainSchemaCatalog.registerExtension({
    moduleId: 'vehicle-service', migrationKey: 'vehicle-service-v5', schemaVersion: 5,
    stores: ['vehicle_service']
  });
  assert.throws(() => registry.register({ id: 'unregistered-page', title: 'غير مسجل', kind: 'entity', stores: ['unknown_store'], primaryStore: 'unknown_store' }), /مخزنًا غير مسجل/);
  const future = registry.register({
    id: 'vehicle-service', title: 'الصيانة', kind: 'entity',
    stores: ['vehicle_service'], primaryStore: 'vehicle_service',
    schemaVersion: 5, migrationKey: 'vehicle-service-v5'
  });
  assert.equal(future.id, 'vehicle-service');
  assert.equal(registry.has('vehicle-service'), true);
  assert.equal(registry.finalized, true);
  const futureView = registry.register({
    id: 'vehicle-service-dashboard', title: 'لوحة الصيانة', kind: 'derived',
    stores: ['vehicle_service'], dependencies: ['vehicle-service'], schemaVersion: 5
  });
  assert.equal(futureView.kind, 'derived');
  assert.deepEqual(Array.from(futureView.dependencies), ['vehicle-service']);
  assert.throws(() => registry.register({ id: 'vehicle-service', title: 'مكرر', kind: 'entity', stores: ['vehicle_service'], primaryStore: 'vehicle_service', schemaVersion: 5, migrationKey: 'vehicle-service-v5' }), /مسجل بالفعل/);
});

test('future module batches validate dependencies and reject missing references or cycles atomically', () => {
  const { window } = loadRegistry();
  const registry = window.BakrySQLiteModuleRegistry;
  const before = registry.size;
  assert.throws(() => registry.register({
    id: 'future-summary', title: 'ملخص مستقبلي', kind: 'derived', stores: ['sales'],
    dependencies: ['not-registered'], schemaVersion: 4
  }), /اعتمادياته/);
  assert.throws(() => registry.registerBatch([
    { id: 'future-a', title: 'A', kind: 'derived', stores: ['sales'], dependencies: ['future-b'], schemaVersion: 4 },
    { id: 'future-b', title: 'B', kind: 'derived', stores: ['sales'], dependencies: ['future-a'], schemaVersion: 4 }
  ]), /حلقة اعتماد/);
  assert.equal(registry.size, before);
  window.BakrySQLiteDomainSchemaCatalog.registerExtension({
    moduleId: 'service-items', migrationKey: 'service-items-v5', schemaVersion: 5,
    stores: ['service_items']
  });
  const added = registry.registerBatch([
    { id: 'service-items', title: 'بيانات الصيانة', kind: 'entity', stores: ['service_items'], primaryStore: 'service_items', schemaVersion: 5, migrationKey: 'service-items-v5' },
    { id: 'service-report', title: 'تقرير الصيانة', kind: 'derived', stores: ['service_items'], dependencies: ['service-items'], schemaVersion: 5 }
  ]);
  assert.equal(added.length, 2);
  assert.equal(registry.has('service-report'), true);
  assert.equal(registry.validateGraph().valid, true);
});

test('Repository contracts strictly allow reads only and restrict access to declared stores', () => {
  const { window } = loadRegistry();
  const contracts = window.BakrySQLiteRepositoryContracts;
  assert.deepEqual(
    { ...contracts.assertReadOperation({ store: 'installments', method: 'getAllByIndex', indexName: 'bySaleId', query: 12 }, ['installments']) },
    { store: 'installments', method: 'getAllByIndex', indexName: 'bySaleId', query: 12 }
  );
  assert.throws(() => contracts.assertReadOperation({ store: 'customers', method: 'put', value: { id: 1 } }, ['customers']), /غير مسموح/);
  assert.throws(() => contracts.assertReadOperation({ store: 'suppliers', method: 'getAll' }, ['customers']), /غير معلن/);
  assert.throws(() => contracts.assertReadOperation({ store: 'customers', method: 'getAll', count: 10001 }, ['customers']), /بين 0 و10000/);
});

test('Repository runtime sends readonly operations only and never exposes a write API', async () => {
  const { window, context } = loadRegistry();
  const calls = [];
  window.BakrySQLiteBridge = {
    async connect() { calls.push(['connect']); return true; },
    status() { return { originLockHeld: true, workerType: 'DedicatedWorker', liveWritesEnabled: false }; },
    async openCleanDatabase() { calls.push(['open-clean']); return { opened: true, databaseName: 'bakry_erp_clean_local_v1.sqlite', schemaVersion: 4 }; },
    async closeCleanDatabase() { calls.push(['close-clean']); return { closed: true }; },
    close() { calls.push(['close-bridge']); },
    async request(action, payload) {
      calls.push([action, payload]);
      if (action === 'database-has-store') return { supported: true };
      if (action === 'database-execute') {
        assert.equal(payload.options.mode, 'readonly');
        assert.ok(payload.operations.every(operation => ['get', 'getAll', 'count', 'getAllByIndex', 'getByIndex', 'countByIndex'].includes(operation.method)));
        return payload.operations.map(operation => operation.method === 'count' ? 4 : operation.method === 'get' ? { id: operation.key, name: 'تجريبي' } : [{ id: 1 }, { id: 2 }]);
      }
      throw new Error(`Unexpected action: ${action}`);
    }
  };
  vm.runInContext(read('js/data/sqlite-repository-runtime.js'), context);
  const runtime = window.BakrySQLiteRepositoryRuntime;
  const customers = runtime.createRepository('customers');

  assert.equal(runtime.writesEnabled, false);
  assert.equal(runtime.schemaVersion, 4);
  assert.equal(customers.writesEnabled, false);
  assert.equal(customers.put, undefined);
  assert.deepEqual(await customers.readOne(7), { id: 7, name: 'تجريبي' });
  assert.deepEqual(await customers.readMany({ limit: 20 }), [{ id: 1 }, { id: 2 }]);
  assert.equal(await customers.count(), 4);
  const collection = runtime.createRepository('collections');
  assert.deepEqual(await collection.readByIndex('bySaleId', 9, { store: 'installments' }), [{ id: 1 }, { id: 2 }]);
  const snapshot = await collection.readSnapshot();
  assert.deepEqual(Object.keys(snapshot), ['installments', 'collection_notes']);
  assert.ok(calls.filter(call => call[0] === 'database-execute').every(call => call[1].options.mode === 'readonly'));
});

test('SQLite schema catalogue and repository foundation remain correctly ordered under V9.3.91', () => {
  const html = read('index.html');
  const testHtml = read('sqlite-test.html');
  const sw = read('sw.js');
  const bridgeAt = html.indexOf('sqlite-runtime-bridge.js?v=9.3.91');
  const schemaCatalogAt = html.indexOf('sqlite-domain-schema-catalog.js?v=9.3.91');
  const contractsAt = html.indexOf('sqlite-repository-contracts.js?v=9.3.88');
  const registryAt = html.indexOf('sqlite-module-registry.js?v=9.3.91');
  const catalogAt = html.indexOf('sqlite-business-module-catalog.js?v=9.3.91');
  const runtimeAt = html.indexOf('sqlite-repository-runtime.js?v=9.3.88');
  assert.ok(bridgeAt >= 0 && bridgeAt < schemaCatalogAt && schemaCatalogAt < contractsAt && contractsAt < registryAt && registryAt < catalogAt && catalogAt < runtimeAt);
  for (const [file, version] of [['sqlite-domain-schema-catalog', '9.3.91'], ['sqlite-repository-contracts', '9.3.88'], ['sqlite-module-registry', '9.3.91'], ['sqlite-business-module-catalog', '9.3.91'], ['sqlite-repository-runtime', '9.3.88']]) {
    assert.match(sw, new RegExp(`${file}\\.js\\?v=${version.replaceAll('.', '\\.')}`));
    assert.match(testHtml, new RegExp(`${file}\\.js\\?v=${version.replaceAll('.', '\\.')}`));
  }
  assert.ok(sw.includes('./database/sqlite/schema-v2.sql?v=2-4d3809109b61'));
  assert.ok(sw.includes('./database/sqlite/schema-migrations.json?v=9.3.91'));
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.93'/);
  assert.match(sw, /bakry-erp-local-v9393-r31/);
});
