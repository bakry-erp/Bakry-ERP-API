import test from 'node:test';
import assert from 'node:assert/strict';
import { applySyncBatch } from '../sync-batch-engine.js';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const operation = (overrides = {}) => ({
  operation_uuid: '11111111-1111-4111-8111-111111111111',
  record_uuid: '22222222-2222-4222-8222-222222222222',
  store_name: 'customers', action: 'put', base_revision: 0,
  record_data: { id: 1, label: 'safe-test-row' },
  ...overrides
});

function makeClient({ records = [], operations = [] } = {}) {
  const state = {
    records: new Map(records.map(row => [`${row.store_name}:${row.record_uuid}`, structuredClone(row)])),
    operations: new Map(operations.map(row => [row.operation_uuid, structuredClone(row)])),
    calls: []
  };
  const client = {
    async query(sql, values = []) {
      const query = String(sql);
      state.calls.push(query.trim().split('\n')[0]);
      if (query.includes('bakry_sync_batch:seen')) {
        const ids = JSON.parse(values[0]);
        return { rows: ids.flatMap(item => {
          const found = state.operations.get(item.operation_uuid);
          return found ? [{ operation_uuid: found.operation_uuid, tenant_id: found.tenant_id }] : [];
        }), rowCount: 0 };
      }
      if (query.includes('bakry_sync_batch:lock_current')) {
        const incoming = JSON.parse(values[1]);
        const rows = incoming.flatMap(item => {
          const found = state.records.get(`${item.store_name}:${item.record_uuid}`);
          return found && found.tenant_id === values[0]
            ? [{ record_uuid: found.record_uuid, store_name: found.store_name, revision: String(found.revision) }]
            : [];
        });
        return { rows, rowCount: rows.length };
      }
      if (query.includes('bakry_sync_batch:insert_operation_ids')) {
        const incoming = JSON.parse(values[1]);
        for (const row of incoming) state.operations.set(row.operation_uuid, { ...row, tenant_id: values[0] });
        return { rows: [], rowCount: incoming.length };
      }
      if (query.includes('bakry_sync_batch:update_existing')) {
        const incoming = JSON.parse(values[1]);
        for (const row of incoming) {
          const key = `${row.store_name}:${row.record_uuid}`;
          const prior = state.records.get(key);
          if (!prior) continue;
          state.records.set(key, { ...prior, record_data: row.record_data, revision: Number(prior.revision) + 1, deleted_at: null });
        }
        return { rows: [], rowCount: incoming.length };
      }
      if (query.includes('bakry_sync_batch:insert_new')) {
        const incoming = JSON.parse(values[1]);
        for (const row of incoming) {
          const key = `${row.store_name}:${row.record_uuid}`;
          if (state.records.has(key)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
          state.records.set(key, { ...row, tenant_id: values[0], revision: 1, deleted_at: null });
        }
        return { rows: [], rowCount: incoming.length };
      }
      if (query.includes('bakry_sync_batch:soft_delete')) {
        const incoming = JSON.parse(values[1]);
        for (const row of incoming) {
          const key = `${row.store_name}:${row.record_uuid}`;
          const prior = state.records.get(key);
          if (prior) state.records.set(key, { ...prior, revision: Number(prior.revision) + 1, deleted_at: 'now' });
        }
        return { rows: [], rowCount: incoming.length };
      }
      // Legacy fallback statements, used only in the repeated-record test.
      if (/SELECT tenant_id FROM sync_operations/.test(query)) {
        const found = state.operations.get(values[0]);
        return { rows: found ? [{ tenant_id: found.tenant_id }] : [], rowCount: found ? 1 : 0 };
      }
      if (/SELECT revision FROM app_records/.test(query)) {
        const found = state.records.get(`${values[2]}:${values[1]}`);
        return { rows: found ? [{ revision: String(found.revision) }] : [], rowCount: found ? 1 : 0 };
      }
      if (/INSERT INTO sync_operations\(operation_uuid,tenant_id\) VALUES/.test(query)) {
        state.operations.set(values[0], { operation_uuid: values[0], tenant_id: values[1] });
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE app_records SET record_data=/.test(query)) {
        const key = `${values[2]}:${values[1]}`;
        const prior = state.records.get(key);
        state.records.set(key, { ...prior, record_data: JSON.parse(values[3]), revision: Number(prior.revision) + 1, deleted_at: null });
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO app_records\(record_uuid,tenant_id,store_name,record_data\)/.test(query)) {
        const [record_uuid, tenant_id, store_name, recordData] = values;
        state.records.set(`${store_name}:${record_uuid}`, { record_uuid, tenant_id, store_name, record_data: JSON.parse(recordData), revision: 1 });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${query}`);
    }
  };
  return { client, state };
}

test('numeric base revision matches PostgreSQL BIGINT string revision', async () => {
  const row = { record_uuid: operation().record_uuid, store_name: 'customers', tenant_id: TENANT, revision: '1', record_data: { id: 1, label: 'old' } };
  const { client, state } = makeClient({ records: [row] });
  const result = await applySyncBatch(client, TENANT, [operation({ base_revision: 1, record_data: { id: 1, label: 'new' } })]);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.applied, 1);
  assert.equal(result.strategy, 'set_based');
  assert.equal(state.records.get('customers:' + row.record_uuid).revision, 2);
  assert.equal(state.records.get('customers:' + row.record_uuid).record_data.label, 'new');
});

test('set-based batch inserts new records, skips accepted idempotency keys and isolates stale revisions', async () => {
  const alreadyAccepted = operation({ operation_uuid: '33333333-3333-4333-8333-333333333333', record_uuid: '44444444-4444-4444-8444-444444444444' });
  const stale = operation({ operation_uuid: '55555555-5555-4555-8555-555555555555', record_uuid: '66666666-6666-4666-8666-666666666666', base_revision: 0 });
  const { client, state } = makeClient({
    records: [{ record_uuid: stale.record_uuid, store_name: 'customers', tenant_id: TENANT, revision: 2, record_data: { id: 3 } }],
    operations: [{ operation_uuid: alreadyAccepted.operation_uuid, tenant_id: TENANT }]
  });
  const fresh = operation({ operation_uuid: '77777777-7777-4777-8777-777777777777', record_uuid: '88888888-8888-4888-8888-888888888888', record_data: { id: 9 } });
  const result = await applySyncBatch(client, TENANT, [alreadyAccepted, stale, fresh]);
  assert.equal(result.skipped, 1);
  assert.equal(result.applied, 1);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].server_revision, 2);
  assert.deepEqual(result.acceptedOperationUuids.sort(), [alreadyAccepted.operation_uuid, fresh.operation_uuid].sort());
  assert.equal(state.records.get('customers:' + fresh.record_uuid).revision, 1);
});

test('operation UUID already owned by another tenant fails closed', async () => {
  const op = operation();
  const { client } = makeClient({ operations: [{ operation_uuid: op.operation_uuid, tenant_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] });
  await assert.rejects(() => applySyncBatch(client, TENANT, [op]), error => error.code === 'idempotency_collision');
});

test('repeated record operations use ordered sequential fallback and normalize BIGINT revisions', async () => {
  const uuid = operation().record_uuid;
  const first = operation({ operation_uuid: '11111111-1111-4111-8111-111111111112', base_revision: 1, record_uuid: uuid, record_data: { id: 1, label: 'one' } });
  const second = operation({ operation_uuid: '11111111-1111-4111-8111-111111111113', base_revision: 2, record_uuid: uuid, record_data: { id: 1, label: 'two' } });
  const { client, state } = makeClient({ records: [{ record_uuid: uuid, store_name: 'customers', tenant_id: TENANT, revision: '1', record_data: { id: 1 } }] });
  const result = await applySyncBatch(client, TENANT, [first, second]);
  assert.equal(result.strategy, 'sequential_fallback');
  assert.equal(result.applied, 2);
  assert.deepEqual(result.conflicts, []);
  assert.equal(state.records.get('customers:' + uuid).revision, 3);
  assert.equal(state.records.get('customers:' + uuid).record_data.label, 'two');
});
