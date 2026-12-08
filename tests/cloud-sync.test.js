import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createHarness({ rows = {}, outbox = [], remote = {} } = {}) {
  const stores = new Map(Object.entries(rows).map(([name, values]) => [name, values.map(row => ({ ...row }))]));
  const queue = new Map(outbox.map(op => [op.operation_uuid, { ...op }]));
  const meta = new Map([['tenant_partition_id', TENANT_ID], ['cloud_tenant_id', TENANT_ID], ['cloud_device_mode', 'primary']]);
  const leases = new Map();
  const storageDriver = {
    async acquireMetaLease(_store, key, owner, now, expiresAt) { const current = leases.get(key); if (!current || current.expiresAt <= now || current.owner === owner) { leases.set(key, { owner, expiresAt }); return true; } return false; },
    async renewMetaLease(_store, key, owner, expiresAt) { const current = leases.get(key); if (current?.owner !== owner) return false; leases.set(key, { owner, expiresAt }); return true; },
    async releaseMetaLease(_store, key, owner) { const current = leases.get(key); if (current?.owner !== owner) return false; leases.delete(key); return true; }
  };
  const remoteStores = new Map(Object.entries(remote).map(([name, values]) => [name, values.map(item => structuredClone(item))]));
  const MotoDB = {
    dbName: 'bakry_erp_local_tenant_test',
    async ensureReady() { return true; },
    getStorageDriver() { return storageDriver; },
    async getAll(name) { return (stores.get(name) || []).map(row => ({ ...row })); },
    async getSnapshot(names) { return Object.fromEntries(names.map(name => [name, (stores.get(name) || []).map(row => ({ ...row }))])); },
    async getById(name, id) { return (stores.get(name) || []).find(row => Number(row.id) === Number(id)) || null; },
    async getMeta(key) { return meta.get(key) ?? null; },
    async putMeta(key, value) { meta.set(key, value); },
    async getOutbox() { return [...queue.values()].map(op => ({ ...op })); },
    async putOutbox(op) { queue.set(op.operation_uuid, { ...op }); },
    async deleteOutbox(id) { queue.delete(id); },
    async acknowledgeOutboxBatch(operations, conflictMap) {
      for (const operation of operations) {
        queue.delete(operation.operation_uuid);
        if (operation.action === 'put') {
          const list = stores.get(operation.store_name) || [];
          const row = list.find(item => Number(item.id) === Number(operation.record_data?.id));
          if (row && row._cloudUuid === operation.record_uuid) row._cloudRevision = Math.max(Number(row._cloudRevision) || 0, Number(operation.base_revision) + 1);
        }
      }
      meta.set('cloud_sync_conflicts', JSON.stringify(conflictMap || {}));
    },
    async rawPut(name, item) {
      const list = stores.get(name) || [];
      const index = list.findIndex(row => Number(row.id) === Number(item.id));
      if (index >= 0) list[index] = { ...item }; else list.push({ ...item });
      stores.set(name, list);
      return item.id;
    },
    async rawDelete(name, id) { stores.set(name, (stores.get(name) || []).filter(row => Number(row.id) !== Number(id))); },
    async rawApplyRemoteBatch(name, puts = [], deletes = []) {
      let rows = (stores.get(name) || []).filter(row => !deletes.includes(Number(row.id)));
      for (const item of puts) {
        const index = rows.findIndex(row => Number(row.id) === Number(item.id));
        if (index >= 0) rows[index] = { ...item }; else rows.push({ ...item });
      }
      stores.set(name, rows);
    }
  };
  const localValues=new Map([['bakry_device_identity_v1', DEVICE_ID], ['bakry_cloud_device_mode', 'primary']]);
  const localStorage={getItem(key){return localValues.get(key)||null;},setItem(key,value){localValues.set(key,String(value));},removeItem(key){localValues.delete(key);}};
  const sessionValues=new Map();
  const sessionStorage={getItem(key){return sessionValues.get(key)||null;},setItem(key,value){sessionValues.set(key,String(value));},removeItem(key){sessionValues.delete(key);}};
  const window = { __bakryPendingCount: 0, localStorage, addEventListener() {} };
  const context = {
    window, MotoDB, localStorage, sessionStorage, navigator: { onLine: true, platform:'Linux x86_64', userAgent:'Mozilla/5.0 Chrome/140.0' }, document: { getElementById() { return null; } },
    crypto: webcrypto, URL, Date, Set, Map, Promise, Error, Math, JSON, structuredClone,
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
    BakryDialogs: { async confirm() { return false; } },
    fetch: async (url, options = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/health') {
        return { ok: true, status: 200, async json() { return { ok: true, database: 'connected', api_version: '9.3.28' }; } };
      }
      if (pathname === '/api/tenant/bootstrap-defaults' && options.method === 'POST') {
        return { ok: true, status: 200, async json() { return { ok: true, defaults: { branchCreated: false, settingsCreated: false } }; } };
      }
      if (pathname.startsWith('/api/stores/')) {
        const name = decodeURIComponent(pathname.split('/').pop());
        return { ok: true, async json() { return { items: (remoteStores.get(name) || []).map(item => structuredClone(item)) }; } };
      }
      if (pathname === '/api/sync/batch' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        for (const op of body.operations || []) {
          if (op.tenant_id !== TENANT_ID || op.device_id !== DEVICE_ID || !['primary','cloud_only'].includes(op.device_mode)) {
            return { ok: false, status: 403, async json() { return { error: 'sync_operation_identity_mismatch' }; } };
          }
          const list = remoteStores.get(op.store_name) || [];
          const existingIndex = list.findIndex(item => item.record_uuid === op.record_uuid);
          const currentRevision = existingIndex >= 0 ? Number(list[existingIndex].revision) || 0 : 0;
          if (op.base_revision !== currentRevision) {
            return { ok: false, status: 409, async json() { return { error: 'sync_conflict' }; } };
          }
          const next = {
            record_uuid: op.record_uuid,
            record_data: op.action === 'put' ? structuredClone(op.record_data) : (existingIndex >= 0 ? list[existingIndex].record_data : {}),
            revision: currentRevision + 1,
            deleted_at: op.action === 'delete' ? new Date().toISOString() : null
          };
          if (existingIndex >= 0) list[existingIndex] = next; else list.push(next);
          remoteStores.set(op.store_name, list);
        }
        return { ok: true, async json() { return { ok: true, applied: (body.operations || []).length, skipped: 0, accepted_operation_uuids: (body.operations || []).map(op => op.operation_uuid), conflicts: [] }; } };
      }
      throw new Error(`unexpected fetch ${pathname}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../js/cloud-sync.js', import.meta.url), 'utf8'), context, { filename: 'cloud-sync.js' });
  return { CloudSync: window.CloudSync, MotoDB, stores, queue, meta, remoteStores, context };
}

test('server URL normalization avoids double slashes at the API root', async () => {
  const h = createHarness();
  assert.equal(h.CloudSync.DEFAULT_API_BASE, 'https://bakry-erp-api.cinajone222.workers.dev');
  assert.equal(h.CloudSync.normalizeBase('https://bakry-erp-api.cinajone222.workers.dev/'), 'https://bakry-erp-api.cinajone222.workers.dev');
  assert.equal(h.CloudSync.normalizeBase('https://bakry-erp-api.cinajone222.workers.dev/api/'), 'https://bakry-erp-api.cinajone222.workers.dev');
});

test('an edit made while a row operation is in flight advances to the next server revision', async () => {
  const sending = { operation_uuid: 'sending-op', tenant_id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary', record_uuid: 'record-1', store_name: 'sales', action: 'put', base_revision: 3, created_at: '2026-01-01T00:00:00.000Z' };
  const h = createHarness({ outbox: [sending] });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  h.CloudSync.inFlight.add('sending-op');
  await h.CloudSync.enqueue('sales', 'put', { id: 99, _cloudUuid: 'record-1', _cloudRevision: 3, salePrice: 200 });
  const queued = [...h.queue.values()].find(op => op.operation_uuid !== 'sending-op');
  assert.equal(queued.base_revision, 4);
  assert.equal(queued.record_data.salePrice, 200);
});

test('unsent edits coalesce without losing their original base revision', async () => {
  const existing = { operation_uuid: 'pending-op', tenant_id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary', record_uuid: 'record-2', store_name: 'sales', action: 'put', base_revision: 2, created_at: '2026-01-01T00:00:00.000Z', record_data: { id: 2, salePrice: 10 } };
  const h = createHarness({ outbox: [existing] });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.enqueue('sales', 'put', { id: 2, _cloudUuid: 'record-2', _cloudRevision: 2, salePrice: 25 });
  assert.equal(h.queue.size, 1);
  assert.equal(h.queue.get('pending-op').base_revision, 2);
  assert.equal(h.queue.get('pending-op').record_data.salePrice, 25);
});

test('local-mode edits are kept in the outbox even while cloud mode is inactive', async () => {
  const h = createHarness();
  assert.equal(h.CloudSync.isActive(), false);
  await h.CloudSync.enqueue('sales', 'put', { id: 74, _cloudUuid: 'offline-record', _cloudRevision: 0, salePrice: 12500 });
  assert.equal(h.queue.size, 1);
  assert.equal(h.queue.get([...h.queue.keys()][0]).record_data.salePrice, 12500);
});

test('offline outbox ownership is derived from the tenant partition without cloud_tenant_id', async () => {
  const h = createHarness();
  h.meta.delete('cloud_tenant_id');
  assert.equal(h.CloudSync.isActive(), false);
  await h.CloudSync.enqueue('sales', 'put', { id: 75, _cloudUuid: 'offline-partition-only', _cloudRevision: 0, salePrice: 13200 });
  assert.equal(h.queue.size, 1);
  const queued = h.queue.get([...h.queue.keys()][0]);
  assert.equal(queued.tenant_id, TENANT_ID);
  assert.equal(queued.device_id, DEVICE_ID);
  assert.equal(queued.device_mode, 'primary');
});

test('refreshing a demoted device persists the latest server device mode', async () => {
  const h = createHarness();
  await h.MotoDB.putMeta('cloud_refresh_token', 'r'.repeat(64));
  await h.MotoDB.putMeta('cloud_device_mode', 'primary');
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 'old-token', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' }, deviceMode: 'primary' });
  h.context.localStorage.setItem('bakry_paired_tenant_id', TENANT_ID);
  h.context.fetch = async (url) => {
    assert.equal(new URL(url).pathname, '/api/auth/tenant-refresh');
    return { ok: true, status: 200, async json() { return {
      ok: true, token: 'new-token', refresh_token: 'n'.repeat(64), device_mode: 'cloud_only', device_id: DEVICE_ID,
      user: { id: 'user-1', username: 'admin', role: 'admin' },
      tenant: { id: TENANT_ID, slug: 'test', name: 'اختبار', data_generation: 1, device_id: DEVICE_ID, device_mode: 'cloud_only', subscription: null }
    }; } };
  };
  assert.equal(await h.CloudSync.refreshSession(), true);
  assert.equal(h.CloudSync.deviceMode, 'cloud_only');
  assert.equal(await h.MotoDB.getMeta('cloud_device_mode'), 'cloud_only');
  assert.equal(h.context.localStorage.getItem('bakry_cloud_device_mode'), 'cloud_only');
});

test('switching an already tenant-partitioned local database uploads its verified records', async () => {
  const h = createHarness({ rows: { customers: [{ id: 7, name: 'عميل محلي', phone: '01000000000' }] } });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.bootstrap();
  const remote = h.remoteStores.get('customers') || [];
  assert.equal(remote.length, 1);
  assert.equal(remote[0].record_data.name, 'عميل محلي');
  assert.equal((await h.MotoDB.getOutbox()).length, 0);
  const local = await h.MotoDB.getById('customers', 7);
  assert.ok(local._cloudUuid);
  assert.equal(local._cloudRevision, 1);
});

test('unassigned local records are blocked from automatic adoption into a tenant database', async () => {
  const h = createHarness({ rows: { customers: [{ id: 7, name: 'بيانات محلية غير منسوبة' }] } });
  await h.MotoDB.putMeta('tenant_partition_id', null);
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await assert.rejects(() => h.CloudSync.bootstrap(), /مساحة التخزين الخاصة بهذه المنشأة/);
  assert.equal((h.remoteStores.get('customers') || []).length, 0);
  assert.equal((await h.MotoDB.getById('customers', 7)).name, 'بيانات محلية غير منسوبة');
});

test('a local-mode edit to a previously synced row is uploaded before the cloud snapshot is applied', async () => {
  const remoteItem = { record_uuid: 'shared-sales-row', record_data: { id: 21, salePrice: 5000, notes: 'قبل التعديل' }, revision: 3, deleted_at: null };
  const h = createHarness({
    rows: { sales: [{ id: 21, _cloudUuid: 'shared-sales-row', _cloudRevision: 3, salePrice: 5000, notes: 'تعديل محلي غير مرفوع' }] },
    remote: { sales: [remoteItem] }
  });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.bootstrap();
  const updated = (h.remoteStores.get('sales') || []).find(item => item.record_uuid === 'shared-sales-row');
  assert.equal(updated.record_data.notes, 'تعديل محلي غير مرفوع');
  assert.equal(updated.revision, 4);
  assert.equal((await h.MotoDB.getById('sales', 21))._cloudRevision, 4);
});

test('a legacy local delete is translated to the matching cloud record before upload', async () => {
  const deletedSnapshot = { id: 31, name: 'عميل سيتم حذفه', phone: '01011111111' };
  const remoteItem = { record_uuid: 'remote-customer-31', record_data: deletedSnapshot, revision: 2, deleted_at: null };
  const h = createHarness({
    outbox: [{ operation_uuid: 'local-delete-op', device_id: DEVICE_ID, device_mode: 'primary', record_uuid: 'local-temp-uuid', store_name: 'customers', action: 'delete', base_revision: 0, record_id: 31, record_snapshot: deletedSnapshot, created_at: '2026-11-28T00:00:00.000Z' }],
    remote: { customers: [remoteItem] }
  });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.bootstrap();
  const tombstone = (h.remoteStores.get('customers') || []).find(item => item.record_uuid === 'remote-customer-31');
  assert.ok(tombstone.deleted_at);
  assert.equal((await h.MotoDB.getOutbox()).length, 0);
});

test('legacy ID collision is rejected before changing or queuing local rows', async () => {
  const remoteItem = { record_uuid: 'remote-customer', record_data: { id: 7, name: 'عميل سحابي مختلف' }, revision: 1, deleted_at: null };
  const h = createHarness({
    rows: { customers: [{ id: 7, name: 'عميل محلي مختلف' }] },
    remote: { customers: [remoteItem] }
  });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await assert.rejects(() => h.CloudSync.bootstrap(), /تعارض/);
  const local = await h.MotoDB.getById('customers', 7);
  assert.equal(local._cloudUuid, undefined);
  assert.equal((await h.MotoDB.getOutbox()).length, 0);
});

test('an unexpectedly empty server table never deletes confirmed local records', async () => {
  const h = createHarness({ rows: { sales: [{ id: 12, _cloudUuid: 'record-12', _cloudRevision: 4, salePrice: 45000 }] } });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.applyRemote({ sales: [] });
  assert.equal((await h.stores.get('sales'))[0].salePrice, 45000);
  const queued = await h.MotoDB.getOutbox();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].record_uuid, 'record-12');
  assert.equal(queued[0].action, 'put');
});

test('an unsent local record missing from the server is re-queued instead of discarded', async () => {
  const h = createHarness({ rows: { sales: [{ id: 77, _cloudUuid: 'new-record', _cloudRevision: 0, salePrice: 900 }] } });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.applyRemote({ sales: [] });
  const recovered = [...h.queue.values()].find(op => op.record_uuid === 'new-record');
  assert.ok(recovered);
  assert.equal(recovered.action, 'put');
  assert.equal(recovered.base_revision, 0);
  assert.equal((await h.stores.get('sales'))[0].id, 77);
});


test('remote snapshot rows are applied through a single store batch operation', async () => {
  const h = createHarness({ rows: { sales: [{ id: 1, _cloudUuid: 'old', _cloudRevision: 1, amount: 10 }] } });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await h.CloudSync.applyRemote({ sales: [
    { record_uuid: 'old', record_data: { id: 1, amount: 20 }, revision: 2, deleted_at: null },
    { record_uuid: 'deleted', record_data: { id: 2 }, revision: 2, deleted_at: '2026-11-28T00:00:00Z' }
  ] });
  const rows = await h.MotoDB.getAll('sales');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 20);
  assert.equal(rows[0]._cloudRevision, 2);
});


test('server prewarm checks the health route without sending credentials', async () => {
  const h = createHarness();
  let requestSeen = null;
  h.context.fetch = async (url, options) => {
    requestSeen = { url, options };
    return { ok: true, status: 200, async json() { return { ok: true, database: 'connected', api_version: '9.3.28' }; } };
  };
  const warmed = await h.CloudSync.prewarm('https://example.test/');
  assert.equal(warmed, true);
  assert.equal(new URL(requestSeen.url).pathname, '/api/health');
  assert.equal(requestSeen.options.credentials, 'omit');
  assert.equal(requestSeen.options.cache, 'no-store');
  assert.equal(requestSeen.options.headers, undefined);
});

test('remote tombstone cannot delete a different local record with the same numeric id', async () => {
  const localRecord = { id: 44, _cloudUuid: 'local-uuid-44', _cloudRevision: 2, description: 'بيانات محلية مهمة' };
  const h = createHarness({ rows: { sales: [localRecord] } });
  h.CloudSync.configure({ apiBase: 'https://example.test', token: 't', user: { role: 'admin' }, tenant: { id: TENANT_ID, device_id: DEVICE_ID, device_mode: 'primary' } });
  await assert.rejects(() => h.CloudSync.applyRemote({ sales: [
    { record_uuid: 'remote-other-uuid', record_data: { id: 44 }, revision: 4, deleted_at: '2026-11-28T00:00:00Z' }
  ] }), /تعارض معرّف السجل/);
  const stillPresent = await h.MotoDB.getById('sales', 44);
  assert.equal(stillPresent._cloudUuid, 'local-uuid-44');
  assert.equal(stillPresent.description, 'بيانات محلية مهمة');
});


test('outbox flush sends only operations bound to the active tenant and device', async () => {
  const own = { operation_uuid:'own-op', tenant_id:TENANT_ID, device_id:DEVICE_ID, device_mode:'primary', record_uuid:'own-row', store_name:'sales', action:'put', base_revision:0, record_data:{id:81,total:900}, created_at:'2026-12-01T00:00:00Z' };
  const safeLegacy = { operation_uuid:'legacy-same-device', device_id:DEVICE_ID, device_mode:'primary', record_uuid:'legacy-row', store_name:'sales', action:'put', base_revision:0, record_data:{id:82,total:800}, created_at:'2026-12-01T00:00:01Z' };
  const otherTenant = { operation_uuid:'other-tenant-op', tenant_id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc', device_id:DEVICE_ID, device_mode:'primary', record_uuid:'other-tenant-row', store_name:'sales', action:'put', base_revision:0, record_data:{id:83,total:700}, created_at:'2026-12-01T00:00:02Z' };
  const otherDevice = { operation_uuid:'other-device-op', tenant_id:TENANT_ID, device_id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd', device_mode:'primary', record_uuid:'other-device-row', store_name:'sales', action:'put', base_revision:0, record_data:{id:84,total:600}, created_at:'2026-12-01T00:00:03Z' };
  const unknown = { operation_uuid:'unknown-owner-op', record_uuid:'unknown-row', store_name:'sales', action:'put', base_revision:0, record_data:{id:85,total:500}, created_at:'2026-12-01T00:00:04Z' };
  const h=createHarness({outbox:[own,safeLegacy,otherTenant,otherDevice,unknown]});
  h.CloudSync.configure({apiBase:'https://example.test',token:'t',user:{role:'admin'},tenant:{id:TENANT_ID,device_id:DEVICE_ID,device_mode:'primary'}});
  await h.CloudSync.flushOutbox();
  assert.equal((await h.MotoDB.getOutbox()).length,3);
  assert.equal(h.queue.has('other-tenant-op'),true);
  assert.equal(h.queue.has('other-device-op'),true);
  assert.equal(h.queue.has('unknown-owner-op'),true);
  assert.equal(h.queue.has('legacy-same-device'),false);
  assert.equal(h.CloudSync.blockedOutboxCount,3);
  assert.equal(h.CloudSync.outboxAudit.backfilledTenant,1);
});

test('cloud-only flush cannot upload primary or another device queue entries', async () => {
  const h=createHarness({outbox:[
    {operation_uuid:'cloud-own',tenant_id:TENANT_ID,device_id:DEVICE_ID,device_mode:'cloud_only',record_uuid:'c1',store_name:'sales',action:'put',base_revision:0,record_data:{id:91},created_at:'2026-12-01T00:00:00Z'},
    {operation_uuid:'primary-own',tenant_id:TENANT_ID,device_id:DEVICE_ID,device_mode:'primary',record_uuid:'c2',store_name:'sales',action:'put',base_revision:0,record_data:{id:92},created_at:'2026-12-01T00:00:01Z'},
    {operation_uuid:'cloud-other',tenant_id:TENANT_ID,device_id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',device_mode:'cloud_only',record_uuid:'c3',store_name:'sales',action:'put',base_revision:0,record_data:{id:93},created_at:'2026-12-01T00:00:02Z'}
  ]});
  h.CloudSync.configure({apiBase:'https://example.test',token:'t',user:{role:'admin'},tenant:{id:TENANT_ID,device_id:DEVICE_ID,device_mode:'cloud_only'}});
  h.CloudSync.deviceMode='cloud_only';
  await h.MotoDB.putMeta('cloud_device_mode','cloud_only');
  await h.CloudSync.flushOutbox();
  assert.equal(h.queue.has('cloud-own'),false);
  assert.equal(h.queue.has('primary-own'),true);
  assert.equal(h.queue.has('cloud-other'),true);
  assert.equal(h.CloudSync.blockedOutboxCount,2);
});

test('tenant partition mismatch stops upload and preserves every queued operation', async () => {
  const h=createHarness({outbox:[{operation_uuid:'protected-op',tenant_id:TENANT_ID,device_id:DEVICE_ID,device_mode:'primary',record_uuid:'protected-row',store_name:'sales',action:'put',base_revision:0,record_data:{id:101}}]});
  await h.MotoDB.putMeta('cloud_tenant_id','cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  h.CloudSync.configure({apiBase:'https://example.test',token:'t',user:{role:'admin'},tenant:{id:TENANT_ID,device_id:DEVICE_ID,device_mode:'primary'}});
  await assert.rejects(()=>h.CloudSync.flushOutbox(),/لا تتطابق جلسة الدخول/);
  assert.equal(h.queue.has('protected-op'),true);
});


test('secondary device can upload safe work while a conflicting record stays isolated', async () => {
  const conflictOp = { operation_uuid:'conflict-op', tenant_id:TENANT_ID, device_id:DEVICE_ID, device_mode:'cloud_only', record_uuid:'record-conflict', store_name:'customers', action:'put', base_revision:1, created_at:'2026-12-02T10:00:00.000Z', record_id:1, record_data:{id:1,name:'تعديل متعارض'} };
  const safeOp = { operation_uuid:'safe-op', tenant_id:TENANT_ID, device_id:DEVICE_ID, device_mode:'cloud_only', record_uuid:'record-safe', store_name:'customers', action:'put', base_revision:0, created_at:'2026-12-02T10:00:01.000Z', record_id:2, record_data:{id:2,name:'تعديل سليم'} };
  const h = createHarness({ outbox:[conflictOp,safeOp] });
  h.CloudSync.configure({ apiBase:'https://example.test', token:'t', user:{role:'admin'}, tenant:{id:TENANT_ID,device_id:DEVICE_ID,device_mode:'cloud_only'}, deviceMode:'cloud_only' });
  h.context.fetch = async (url, options={}) => {
    assert.equal(new URL(url).pathname, '/api/sync/batch');
    assert.equal(options.method, 'POST');
    const body=JSON.parse(options.body);
    assert.equal(body.operations.length,2);
    return {ok:true,status:200,async json(){return {ok:true,applied:1,skipped:0,accepted_operation_uuids:['safe-op'],conflicts:[{operation_uuid:'conflict-op',record_uuid:'record-conflict',store_name:'customers',server_revision:2,client_base_revision:1}],partial:true};}};
  };
  await h.CloudSync.flushOutbox();
  assert.equal(h.queue.has('safe-op'),false,'server-accepted secondary operation is acknowledged');
  assert.equal(h.queue.has('conflict-op'),true,'conflicting operation remains durable in Outbox');
  const conflicts=await h.MotoDB.getMeta('cloud_sync_conflicts');
  assert.equal(JSON.parse(conflicts)['conflict-op'].server_revision,2);
  assert.equal(h.CloudSync.syncConflictCount,1);
});
