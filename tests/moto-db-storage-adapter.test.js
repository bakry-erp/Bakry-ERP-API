import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function createFakeDatabase() {
  const definitions = {
    customers: { keyPath: 'id', autoIncrement: true, indexes: {} },
    sales: { keyPath: 'id', autoIncrement: true, indexes: {} },
    transactions: { keyPath: 'id', autoIncrement: true, indexes: {} },
    audit_logs: { keyPath: 'id', autoIncrement: true, indexes: {} },
    branches: { keyPath: 'id', autoIncrement: true, indexes: {} },
    defaults: { keyPath: 'id', autoIncrement: true, indexes: {} },
    installments: { keyPath: 'id', autoIncrement: true, indexes: { bySaleId: 'saleId', byStatus: 'status' } },
    cloud_meta: { keyPath: 'key', autoIncrement: false, indexes: {} },
    cloud_outbox: { keyPath: 'operation_uuid', autoIncrement: false, indexes: {} },
    backup_snapshots: { keyPath: 'id', autoIncrement: true, indexes: {} },
    file_handles: { keyPath: 'key', autoIncrement: false, indexes: {} }
  };
  const data = new Map(Object.keys(definitions).map(name => [name, new Map()]));
  const counters = new Map();
  const names = { contains: name => Object.hasOwn(definitions, name) };

  class FakeTransaction {
    constructor(storeNames, mode) {
      this.mode = mode;
      this.storeNames = storeNames;
      this.pending = 0;
      this.finished = false;
      this.error = null;
    }
    objectStore(name) {
      if (!this.storeNames.includes(name)) throw new Error(`Store ${name} is outside transaction`);
      const definition = definitions[name];
      const rows = data.get(name);
      const keyOf = value => value?.[definition.keyPath];
      const enqueue = (request, action) => {
        this.pending++;
        setTimeout(() => {
          if (this.finished) return;
          try {
            request.result = action();
            request.onsuccess?.();
          } catch (error) {
            request.error = error;
            this.error = error;
            request.onerror?.();
            this.abort();
            return;
          }
          this.pending--;
          if (this.pending === 0) setTimeout(() => {
            if (!this.finished) {
              this.finished = true;
              this.oncomplete?.();
            }
          }, 0);
        }, 0);
        return request;
      };
      const indexNames = { contains: index => Object.hasOwn(definition.indexes, index) };
      const index = indexName => {
        if (!indexNames.contains(indexName)) throw new Error(`Unknown index ${indexName}`);
        const field = definition.indexes[indexName];
        return {
          getAll: query => enqueue({}, () => [...rows.values()].filter(row => query === undefined || row[field] === query)),
          get: query => enqueue({}, () => [...rows.values()].find(row => row[field] === query) || undefined),
          count: query => enqueue({}, () => [...rows.values()].filter(row => query === undefined || row[field] === query).length)
        };
      };
      return {
        indexNames,
        index,
        get: key => enqueue({}, () => rows.get(key)),
        getAll: query => enqueue({}, () => [...rows.values()].filter(row => query === undefined || keyOf(row) === query)),
        count: query => enqueue({}, () => [...rows.values()].filter(row => query === undefined || keyOf(row) === query).length),
        add: value => enqueue({}, () => {
          const row = structuredClone(value);
          let key = keyOf(row);
          if ((key === undefined || key === null) && definition.autoIncrement) {
            key = (counters.get(name) || 0) + 1;
            counters.set(name, key);
            row[definition.keyPath] = key;
          }
          if (rows.has(key)) throw new Error('ConstraintError');
          rows.set(key, row);
          return key;
        }),
        put: value => enqueue({}, () => {
          const row = structuredClone(value);
          let key = keyOf(row);
          if ((key === undefined || key === null) && definition.autoIncrement) {
            key = (counters.get(name) || 0) + 1;
            counters.set(name, key);
            row[definition.keyPath] = key;
          }
          rows.set(key, row);
          return key;
        }),
        delete: key => enqueue({}, () => rows.delete(key)),
        clear: () => enqueue({}, () => rows.clear())
      };
    }
    abort() {
      if (this.finished) return;
      this.finished = true;
      this.onabort?.();
    }
  }

  return {
    objectStoreNames: names,
    transaction(storeNames, mode) {
      return new FakeTransaction(Array.isArray(storeNames) ? storeNames : [storeNames], mode);
    },
    _data: data
  };
}

function loadAdapter(database = createFakeDatabase()) {
  const window = {};
  vm.runInNewContext(read('js/data/moto-db-storage-adapter.js'), { window, globalThis: window, Promise, Set, Map, Array, Object, String, TypeError, Error, Date, Number, Boolean });
  const driver = window.MotoDBStorageAdapter.createIndexedDbDriver(database);
  return { driver, window, database };
}

test('MotoDB storage adapter supports atomic multi-operation writes and result reads', async () => {
  const { driver } = loadAdapter();
  const results = await driver.execute([
    { store: 'customers', method: 'add', value: { name: 'أحمد' } },
    { store: 'customers', method: 'add', value: { name: 'محمد' } },
    { store: 'customers', method: 'getAll' }
  ]);
  assert.deepEqual(results.slice(0, 2), [1, 2]);
  assert.equal(results[2].length, 2);
  assert.equal(results[2][0].name, 'أحمد');
});

test('MotoDB storage adapter supports index reads and consistent snapshots', async () => {
  const { driver } = loadAdapter();
  await driver.execute([
    { store: 'installments', method: 'put', value: { id: 1, saleId: 22, status: 'paid' } },
    { store: 'installments', method: 'put', value: { id: 2, saleId: 22, status: 'due' } },
    { store: 'installments', method: 'put', value: { id: 3, saleId: 44, status: 'due' } }
  ]);
  const rows = await driver.read('installments', 'getAllByIndex', { indexName: 'bySaleId', query: 22 });
  assert.equal(rows.length, 2);
  const snapshot = await driver.snapshot(['installments', 'customers']);
  assert.equal(snapshot.installments.length, 3);
  assert.deepEqual(snapshot.customers, []);
});

test('MotoDB storage adapter rejects unsafe stores, operations, and writes in readonly mode', async () => {
  const { driver } = loadAdapter();
  assert.throws(() => driver.execute([{ store: 'unknown', method: 'getAll' }]), /مخزن تخزين غير معروف/);
  assert.throws(() => driver.execute([{ store: 'customers', method: 'executeSql' }]), /غير مسموح بها/);
  await assert.rejects(driver.execute([{ store: 'customers', method: 'put', value: { id: 1 } }], { mode: 'readonly' }), /قراءة فقط/);
  assert.throws(() => driver.execute([{ store: 'customers', method: 'get' }]), /تحتاج key/);
});

test('MotoDB modules route basic CRUD, sync metadata, and backup operations through the driver', () => {
  const core = read('js/data/moto-db-core.js');
  const records = read('js/data/moto-db-records.js');
  const sync = read('js/data/moto-db-sync.js');
  const backups = read('js/data/moto-db-backups.js');
  const html = read('index.html');
  const sw = read('sw.js');
  assert.match(html, /moto-db-storage-adapter\.js\?v=9\.3\.56/);
  assert.match(html, /moto-db-storage-adapter\.js\?v=9\.3\.56[\s\S]*?moto-db-core\.js/);
  assert.match(sw, /bakry-erp-local-v82/);
  assert.match(sw, /moto-db-storage-adapter\.js\?v=9\.3\.56/);
  assert.match(core, /getStorageDriver\(\)/);
  assert.match(records, /getStorageDriver\(\)\.commitBatch/);
  assert.match(sync, /getStorageDriver\(\)\.acknowledgeOutboxBatch/);
  assert.match(backups, /getStorageDriver\(\)\.snapshot/);
});


test('Stage 3B commitBatch keeps sale, installments and outbox in one adapter transaction', async () => {
  const { driver, database } = loadAdapter();
  const sale = { id: 7, _cloudUuid: 'sale-u7', total: 12000, _cloudRevision: 2 };
  const installment = { id: 71, saleId: 7, _cloudUuid: 'inst-u71', amount: 1000, _cloudRevision: 1 };
  await driver.commitBatch({
    writes: [
      { store: 'sales', method: 'put', value: sale },
      { store: 'installments', method: 'put', value: installment }
    ],
    outbox: {
      owner: { tenant_id: 'tenant-a', device_id: 'device-a', device_mode: 'primary' },
      changes: [
        { store: 'sales', row: sale, action: 'put', operationUuid: 'op-sale' },
        { store: 'installments', row: installment, action: 'put', operationUuid: 'op-inst' }
      ],
      now: '2026-12-04T00:00:00.000Z'
    }
  });
  assert.equal(database._data.get('sales').get(7).total, 12000);
  assert.equal(database._data.get('installments').get(71).amount, 1000);
  const outbox = [...database._data.get('cloud_outbox').values()];
  assert.equal(outbox.length, 2);
  assert.equal(outbox.find(row => row.record_uuid === 'sale-u7').record_data.total, 12000);
  assert.equal(outbox.find(row => row.record_uuid === 'inst-u71').base_revision, 1);
});

test('Stage 3B outbox coalescing preserves pending operation identity and revision', async () => {
  const { driver, database } = loadAdapter();
  await driver.execute([{ store: 'cloud_outbox', method: 'put', value: {
    operation_uuid: 'op-existing', record_uuid: 'rec-1', store_name: 'customers', action: 'put',
    base_revision: 4, created_at: '2026-12-01', tenant_id: 't1', device_id: 'd1', device_mode: 'primary'
  } }]);
  const row = { id: 1, name: 'Updated', _cloudUuid: 'rec-1', _cloudRevision: 4 };
  await driver.commitBatch({
    writes: [{ store: 'customers', method: 'put', value: row }],
    outbox: {
      owner: { tenant_id: 't1', device_id: 'd1', device_mode: 'primary' },
      changes: [{ store: 'customers', row, action: 'put', operationUuid: 'op-new' }],
      now: '2026-12-04T00:00:00.000Z'
    }
  });
  const outbox = [...database._data.get('cloud_outbox').values()];
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].operation_uuid, 'op-existing');
  assert.equal(outbox[0].base_revision, 4);
  assert.equal(outbox[0].record_data.name, 'Updated');
});

test('Stage 3B clearOperationalData preserves explicit tenant metadata and protected queues', async () => {
  const { driver, database } = loadAdapter();
  await driver.execute([
    { store: 'customers', method: 'put', value: { id: 1, name: 'Remove me' } },
    { store: 'branches', method: 'put', value: { id: 2, name: 'Keep branch' } },
    { store: 'cloud_outbox', method: 'put', value: { operation_uuid: 'keep', store_name: 'branches' } },
    { store: 'cloud_outbox', method: 'put', value: { operation_uuid: 'remove', store_name: 'customers' } },
    { store: 'cloud_meta', method: 'put', value: { key: 'tenant_partition_id', value: 'tenant-a' } },
    { store: 'cloud_meta', method: 'put', value: { key: 'unrelated', value: 'remove' } }
  ]);
  await driver.clearOperationalData({
    storesToClear: ['customers'],
    preserveOutboxStoreNames: ['branches'],
    preserveMetaKeys: ['tenant_partition_id'],
    metaUpdates: [{ key: 'cloud_data_generation', value: '2' }]
  });
  assert.equal(database._data.get('customers').size, 0);
  assert.equal(database._data.get('branches').size, 1);
  assert.deepEqual([...database._data.get('cloud_outbox').keys()], ['keep']);
  assert.equal(database._data.get('cloud_meta').get('tenant_partition_id').value, 'tenant-a');
  assert.equal(database._data.get('cloud_meta').get('cloud_data_generation').value, '2');
  assert.equal(database._data.get('cloud_meta').has('unrelated'), false);
});

test('Stage 3B acknowledgeOutboxBatch updates only a matching cloud identity', async () => {
  const { driver, database } = loadAdapter();
  await driver.execute([
    { store: 'customers', method: 'put', value: { id: 1, name: 'Current', _cloudUuid: 'uuid-current', _cloudRevision: 1 } },
    { store: 'customers', method: 'put', value: { id: 2, name: 'Other', _cloudUuid: 'uuid-other', _cloudRevision: 1 } },
    { store: 'cloud_outbox', method: 'put', value: { operation_uuid: 'ack-1', store_name: 'customers' } },
    { store: 'cloud_outbox', method: 'put', value: { operation_uuid: 'ack-2', store_name: 'customers' } }
  ]);
  const result = await driver.acknowledgeOutboxBatch([
    { operation_uuid: 'ack-1', action: 'put', store_name: 'customers', record_uuid: 'uuid-current', record_data: { id: 1 }, base_revision: 3 },
    { operation_uuid: 'ack-2', action: 'put', store_name: 'customers', record_uuid: 'stale-uuid', record_data: { id: 2 }, base_revision: 9 }
  ], { conflict: 'none' });
  assert.equal(result.acknowledged, 2);
  assert.equal(database._data.get('cloud_outbox').size, 0);
  assert.equal(database._data.get('customers').get(1)._cloudRevision, 4);
  assert.equal(database._data.get('customers').get(2)._cloudRevision, 1);
  assert.equal(JSON.parse(database._data.get('cloud_meta').get('cloud_sync_conflicts').value).conflict, 'none');
});

test('Stage 3B metadata lease is atomic and owner protected', async () => {
  const { driver, database } = loadAdapter();
  assert.equal(await driver.acquireMetaLease('cloud_meta', 'lease', 'owner-a', 100, 200), true);
  assert.equal(await driver.acquireMetaLease('cloud_meta', 'lease', 'owner-b', 150, 250), false);
  assert.equal(await driver.renewMetaLease('cloud_meta', 'lease', 'owner-b', 300), false);
  assert.equal(await driver.renewMetaLease('cloud_meta', 'lease', 'owner-a', 300), true);
  assert.equal(database._data.get('cloud_meta').get('lease').value.expiresAt, 300);
  assert.equal(await driver.releaseMetaLease('cloud_meta', 'lease', 'owner-b'), false);
  assert.equal(await driver.releaseMetaLease('cloud_meta', 'lease', 'owner-a'), true);
  assert.equal(database._data.get('cloud_meta').has('lease'), false);
});


test('Stage 3B moves multi-table business mutations, sync locks, diagnostics and export reads behind MotoDB adapter', () => {
  const records = read('js/data/moto-db-records.js');
  const sync = read('js/data/moto-db-sync.js');
  const cloud = read('js/cloud-sync.js');
  const diagnostics = read('js/sync/sync-diagnostics.js');
  const worker = read('js/excel-export-worker.js');
  const html = read('index.html');
  const sw = read('sw.js');
  for (const source of [records, sync, cloud, diagnostics]) assert.doesNotMatch(source, /\.transaction\(/);
  assert.doesNotMatch(worker, /db\.transaction\(/);
  assert.match(records, /commitBatch\(/);
  assert.match(records, /clearOperationalData\(/);
  assert.match(sync, /acknowledgeOutboxBatch/);
  assert.match(cloud, /acquireMetaLease/);
  assert.match(cloud, /renewMetaLease/);
  assert.match(diagnostics, /getStorageDriver\(\)\.execute/);
  assert.match(worker, /MotoDBStorageAdapter\.createIndexedDbDriver/);
  assert.match(worker, /driver\.read\(name, 'getAll'\)/);
  assert.match(html, /sync-diagnostics\.js\?v=9\.3\.55/);
  assert.match(sw, /sync-diagnostics\.js\?v=9\.3\.55/);
});

test('MotoDB SQLite adapter uses the same v2 operation surface without replacing IndexedDB', async () => {
  const calls = [];
  const bridge = {
    async openDatabase(databaseName) {
      calls.push({ action: 'open-database', databaseName });
      return { opened: true, databaseName, liveWritesEnabled: false };
    },
    async request(action, payload) {
      calls.push({ action, payload });
      if (action === 'database-execute') return [[{ id: 1, name: 'SQLite isolated test' }]];
      if (action === 'close-database') return { closed: true };
      return { ok: true };
    }
  };
  const window = {};
  vm.runInNewContext(read('js/data/moto-db-storage-adapter.js'), {
    window, globalThis: window, Promise, Set, Map, Array, Object, String,
    TypeError, Error, Date, Number, Boolean
  });
  const adapter = window.MotoDBStorageAdapter;
  assert.equal(adapter.contractVersion, 2);
  assert.ok(adapter.supportedDrivers.includes('sqlite-opfs-sahpool'));
  const driver = adapter.createSqliteDriver({ databaseName: 'bakry_erp_stage3c_adapter_test.sqlite', bridge });
  assert.equal(driver.kind, 'sqlite-opfs-sahpool');
  assert.equal(driver.contractVersion, 2);
  assert.equal(driver.hasStore('customers'), true);
  assert.equal(driver.hasIndex('installments', 'bySaleId'), true);
  assert.equal(driver.hasIndex('sales', 'bySaleId'), false);
  const rows = await driver.read('customers', 'getAll');
  assert.deepEqual(rows, [{ id: 1, name: 'SQLite isolated test' }]);
  assert.equal(calls[0].action, 'open-database');
  assert.equal(calls[1].action, 'database-execute');
  await driver.close();
  assert.equal(calls.at(-1).action, 'close-database');
});

test('MotoDB SQLite adapter guards file handles, unsafe metadata, unsupported indexes, and database names', () => {
  const bridge = { openDatabase: async () => ({}), request: async () => ({}) };
  const window = {};
  vm.runInNewContext(read('js/data/moto-db-storage-adapter.js'), {
    window, globalThis: window, Promise, Set, Map, Array, Object, String,
    TypeError, Error, Date, Number, Boolean
  });
  const adapter = window.MotoDBStorageAdapter;
  assert.throws(() => adapter.createSqliteDriver({ databaseName: '../other.sqlite', bridge }), /اسم قاعدة SQLite/);
  assert.throws(() => adapter.createSqliteDriver({ databaseName: 'bakry_erp_live.sqlite', bridge }), /قاعدة اختبار معزولة/);
  const driver = adapter.createSqliteDriver({ databaseName: 'bakry_erp_stage3c_adapter_test.sqlite', bridge });
  assert.throws(() => driver.execute([{ store: 'file_handles', method: 'put', value: { key: 'backup-directory', handle: {} } }]), /FileSystemDirectoryHandle/);
  assert.throws(() => driver.execute([{ store: 'cloud_meta', method: 'put', value: { key: 'cloud_refresh_token', value: 'x' } }]), /الأسرار/);
  assert.throws(() => driver.execute([{ store: 'sales', method: 'getAllByIndex', indexName: 'bySaleId' }]), /غير متاح/);
});
