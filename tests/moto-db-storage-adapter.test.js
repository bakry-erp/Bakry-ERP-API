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
  vm.runInNewContext(read('js/data/moto-db-storage-adapter.js'), { window, Promise, Set, Map, Array, Object, String, TypeError, Error });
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
  assert.match(html, /moto-db-storage-adapter\.js\?v=9\.3\.54/);
  assert.match(html, /moto-db-storage-adapter\.js\?v=9\.3\.54[\s\S]*?moto-db-core\.js/);
  assert.match(sw, /bakry-erp-local-v79/);
  assert.match(sw, /moto-db-storage-adapter\.js\?v=9\.3\.54/);
  assert.match(core, /getStorageDriver\(\)/);
  assert.match(records, /getStorageDriver\(\)\.execute/);
  assert.match(sync, /getStorageDriver\(\)\.read/);
  assert.match(backups, /getStorageDriver\(\)\.snapshot/);
});
