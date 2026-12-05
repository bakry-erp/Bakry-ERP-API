import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'js/core/branch-identity.js'), 'utf8');
const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;
function setup(seed = {}) {
  const stores = new Map(Object.entries(seed).map(([key, rows]) => [key, rows.map(row => ({ ...row }))]));
  let serial = 20;
  let uuidSerial = 1;
  const local = new Map([['motomax_branches', JSON.stringify([])]]);
  const localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, String(value)), removeItem: key => local.delete(key) };
  const meta = new Map();
  const MotoDB = {
    getMeta: async key => meta.get(key) ?? null,
    putMeta: async (key, value) => { meta.set(key, value); return true; },
    makeRecordUuid: () => id(uuidSerial++),
    getAll: async store => (stores.get(store) || []).map(row => ({ ...row })),
    add: async (store, row) => { const rows = stores.get(store) || []; const saved = { ...row, id: row.id || ++serial, _cloudUuid: row._cloudUuid || id(uuidSerial++), _cloudRevision: 0 }; rows.push(saved); stores.set(store, rows); return saved.id; },
    update: async (store, row) => { const rows = stores.get(store) || []; const index = rows.findIndex(item => Number(item.id) === Number(row.id)); if (index < 0) throw new Error('missing'); rows[index] = { ...row }; stores.set(store, rows); return row.id; },
    updateBatch: async (store, changes) => { const rows = stores.get(store) || []; const map = new Map(rows.map(row => [Number(row.id), row])); changes.forEach(row => map.set(Number(row.id), { ...row })); stores.set(store, [...map.values()]); return true; }
  };
  const window = { MotoDB };
  vm.runInNewContext(source, { window, MotoDB, localStorage, currentRole: 'admin', String, Number, Array, Set, Map, Object, RegExp, Error });
  return { api: window.BakryBranchIdentity, stores, localStorage, meta };
}

test('legacy branch rows get a stable UUID and historical sales/units receive the same association', async () => {
  const branch = { id: 1, configType: 'operating_branch', name: 'فرع المعرض', active: true, _cloudUuid: id(50), _cloudRevision: 1 };
  const { api, stores } = setup({ branches: [branch], sales: [{ id: 7, branch: 'فرع المعرض' }], units: [{ id: 9, branch: 'فرع المعرض' }] });
  const result = await api.load();
  assert.deepEqual(Array.from(result.names), ['فرع المعرض']);
  const savedBranch = (await api.refreshCache())[0];
  assert.equal(savedBranch.branchUuid, id(50));
  assert.equal(stores.get('sales')[0].branchUuid, id(50));
  assert.equal(stores.get('units')[0].branchUuid, id(50));
});

test('rename keeps branch UUID and updates sale/inventory links, while deactivate preserves the row', async () => {
  const branch = { id: 1, configType: 'operating_branch', name: 'فرع قديم', branchUuid: id(50), _cloudUuid: id(50), active: true, previousNames: [] };
  const { api, stores } = setup({ branches: [branch], sales: [{ id: 7, branch: 'فرع قديم', branchUuid: id(50) }], units: [{ id: 9, branch: 'فرع قديم', branchUuid: id(50) }] });
  await api.load();
  const renamed = await api.rename(id(50), 'فرع جديد');
  assert.equal(renamed.branchUuid, id(50));
  assert.equal(stores.get('sales')[0].branch, 'فرع جديد');
  assert.equal(stores.get('units')[0].branch, 'فرع جديد');
  await api.deactivate(id(50));
  const all = await api.refreshCache();
  assert.equal(all.find(row => row.branchUuid === id(50)).active, false);
  assert.equal(stores.get('branches').length, 1);
});

test('load does not interpret an empty active branch list as permission to erase inactive branch identities', async () => {
  const branch = { id: 1, configType: 'operating_branch', name: 'فرع مؤرشف', branchUuid: id(50), _cloudUuid: id(50), active: false };
  const { api, stores } = setup({ branches: [branch] });
  const result = await api.load();
  assert.deepEqual(Array.from(result.names), []);
  assert.equal(stores.get('branches')[0].branchUuid, id(50));
  assert.equal(stores.get('branches')[0].active, false);
});


test('non-admin client keeps its existing local branch view while canonical branch rows have not arrived', async () => {
  const stores = new Map();
  let uuidSerial = 1;
  const local = new Map([['motomax_branches', JSON.stringify(['فرع محلي'])]]);
  const localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, String(value)), removeItem: key => local.delete(key) };
  const MotoDB = {
    makeRecordUuid: () => id(uuidSerial++), getAll: async name => stores.get(name) || [],
    update: async () => true, add: async () => { throw new Error('non-admin must not create branch identities'); },
    updateBatch: async () => true, getMeta: async () => null, putMeta: async () => true
  };
  const window = { MotoDB };
  vm.runInNewContext(source, { window, MotoDB, localStorage, currentRole: 'sales', String, Number, Array, Set, Map, Object, RegExp, Error });
  const result = await window.BakryBranchIdentity.load();
  assert.deepEqual(Array.from(result.names), ['فرع محلي']);
  assert.equal(stores.has('branches'), false);
});

test('inactive branch can be explicitly reactivated without changing its UUID', async () => {
  const branch = { id: 1, configType: 'operating_branch', name: 'فرع مؤرشف', branchUuid: id(50), _cloudUuid: id(50), active: false };
  const { api, stores } = setup({ branches: [branch] });
  await api.load();
  const restored = await api.reactivate(id(50));
  assert.equal(restored.branchUuid, id(50));
  assert.equal(restored.active, true);
  assert.equal(stores.get('branches').length, 1);
});
