import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sources = ['../../js/db.js','../../js/data/moto-db-storage-adapter.js','../../js/data/moto-db-core.js','../../js/data/moto-db-sync.js','../../js/data/moto-db-records.js','../../js/data/moto-db-backups.js','../../js/data/moto-db-ready.js'].map(file => fs.readFileSync(new URL(file, import.meta.url), 'utf8'));

function createFakeDatabase() {
  const stores = new Map();
  const makeStore = () => {
    const indexes = new Set();
    return {
      indexNames: { contains(name) { return indexes.has(name); } },
      createIndex(name) { indexes.add(name); return {}; }
    };
  };
  return {
    objectStoreNames: { contains(name) { return stores.has(name); } },
    createObjectStore(name) { const store = makeStore(); stores.set(name, store); return store; },
    transaction() { return { objectStore(name) { return stores.get(name); } }; },
    close() { this.closed = true; }
  };
}

function loadMotoDB(open, { fastBlockedTimeout = false } = {}) {
  const window = { indexedDB: { open }, BroadcastChannel: undefined };
  const context = {
    window,
    console,
    setTimeout: (callback, ms) => setTimeout(callback, fastBlockedTimeout && ms === 6000 ? 0 : ms),
    clearTimeout,
    Uint32Array,
    Uint8Array,
    crypto: { getRandomValues(value) { return value; }, randomUUID() { return 'test-uuid'; } }
  };
  vm.createContext(context);
  for (const [index, source] of sources.entries()) vm.runInContext(source, context, { filename: `db-module-${index}.js` });
  return vm.runInContext('MotoDB', context);
}

test('local database initialization creates missing stores and shares one in-flight open', async () => {
  let opens = 0;
  const fakeDb = createFakeDatabase();
  const MotoDB = loadMotoDB((_name, _version) => {
    opens += 1;
    const request = { result: fakeDb, transaction: fakeDb.transaction(), error: null };
    queueMicrotask(() => {
      request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  });

  const [first, second] = await Promise.all([MotoDB.init(), MotoDB.init()]);
  assert.equal(first, true);
  assert.equal(second, true);
  assert.equal(opens, 1);
  assert.equal(MotoDB.db, fakeDb);
  assert.equal(fakeDb.objectStoreNames.contains('cloud_outbox'), true);
  assert.equal(fakeDb.objectStoreNames.contains('backup_snapshots'), true);
  assert.equal(fakeDb.objectStoreNames.contains('sales'), true);
});

test('a blocked database open clears the failed promise so the user can retry', async () => {
  let opens = 0;
  const fakeDb = createFakeDatabase();
  const MotoDB = loadMotoDB((_name, _version) => {
    opens += 1;
    const request = { result: fakeDb, transaction: fakeDb.transaction(), error: null };
    queueMicrotask(() => {
      if (opens === 1) request.onblocked?.();
      else {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      }
    });
    return request;
  }, { fastBlockedTimeout: true });

  await assert.rejects(MotoDB.init(), /محجوزة بواسطة تبويب قديم/);
  assert.equal(MotoDB.initPromise, null);
  assert.equal(await MotoDB.init(), true);
  assert.equal(opens, 2);
});


test('remote batch apply uses one IndexedDB write transaction and filters invalid ids', async () => {
  const operations = [];
  let transactionCount = 0;
  const fakeDb = {
    objectStoreNames: { contains(name) { return name === 'sales'; } },
    transaction(name, mode) {
      transactionCount += 1;
      const tx = { pending: 0, finished: false, objectStore() {
        const queue = (action) => {
          const request = {};
          tx.pending += 1;
          queueMicrotask(() => {
            if (tx.finished) return;
            try { request.result = action(); request.onsuccess?.(); }
            catch (error) { request.error = error; tx.error = error; request.onerror?.(); tx.abort?.(); return; }
            tx.pending -= 1;
            if (tx.pending === 0) queueMicrotask(() => { if (!tx.finished) { tx.finished = true; tx.oncomplete?.(); } });
          });
          return request;
        };
        return {
          put(item) { return queue(() => { operations.push({ type: 'put', item }); return item.id; }); },
          delete(id) { return queue(() => { operations.push({ type: 'delete', id }); return undefined; }); }
        };
      } };
      tx.abort = () => { if (!tx.finished) { tx.finished = true; tx.onabort?.(); } };
      return tx;
    }
  };
  const MotoDB = loadMotoDB(() => { throw new Error('not used'); });
  MotoDB.db = fakeDb;
  MotoDB.ensureReady = async () => true;
  await MotoDB.rawApplyRemoteBatch('sales', [{ id: 3, amount: 10 }, { id: 'bad', amount: 20 }], [2, 0, 'bad']);
  assert.equal(transactionCount, 1);
  assert.deepEqual(operations.map(item => item.type), ['delete', 'put']);
  assert.equal(operations[0].id, 2);
  assert.equal(operations[1].item.id, 3);
});


test('acknowledges accepted Outbox rows and local revisions in one IndexedDB transaction', async () => {
  const maps = new Map([
    ['cloud_outbox', new Map([
      ['accepted-op', { operation_uuid: 'accepted-op' }],
      ['conflict-op', { operation_uuid: 'conflict-op' }]
    ])],
    ['cloud_meta', new Map()],
    ['customers', new Map([[7, { id: 7, _cloudUuid: 'customer-7', _cloudRevision: 0, name: 'preserve' }]])]
  ]);
  let transactions = 0;
  const fakeDb = {
    objectStoreNames: { contains(name) { return maps.has(name); } },
    transaction(names, mode) {
      transactions += 1;
      assert.equal(mode, 'readwrite');
      for (const name of names) assert.ok(maps.has(name), `missing ${name}`);
      const tx = {
        objectStore(name) {
          const map = maps.get(name);
          return {
            delete(key) { map.delete(key); },
            put(value) {
              const key = name === 'cloud_meta' ? value.key : name === 'cloud_outbox' ? value.operation_uuid : value.id;
              map.set(key, structuredClone(value));
            },
            get(key) {
              const request = { result: structuredClone(map.get(key)) };
              queueMicrotask(() => request.onsuccess?.());
              return request;
            }
          };
        }
      };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    }
  };
  const MotoDB = loadMotoDB(() => { throw new Error('not used'); });
  MotoDB.db = fakeDb;
  MotoDB.ensureReady = async () => true;
  await MotoDB.acknowledgeOutboxBatch([{
    operation_uuid: 'accepted-op', store_name: 'customers', action: 'put',
    record_uuid: 'customer-7', base_revision: 0, record_data: { id: 7 }
  }], { 'conflict-op': { conflict_type: 'revision_mismatch_or_unknown' } });

  assert.equal(transactions, 1);
  assert.equal(maps.get('cloud_outbox').has('accepted-op'), false);
  assert.equal(maps.get('cloud_outbox').has('conflict-op'), true);
  assert.equal(maps.get('customers').get(7)._cloudRevision, 1);
  assert.equal(maps.get('customers').get(7).name, 'preserve');
  assert.deepEqual(JSON.parse(maps.get('cloud_meta').get('cloud_sync_conflicts').value), {
    'conflict-op': { conflict_type: 'revision_mismatch_or_unknown' }
  });
});
