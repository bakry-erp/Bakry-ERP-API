import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildImportPlan,
  deterministicRecordUuid
} from '../scripts/neon-json-import.mjs';

const tenantId = '4c0efb6f-5c46-4ec9-9f7a-8aa901cce111';

test('legacy JSON maps activity_log to audit_logs and excludes local license/config secrets', () => {
  const plan = buildImportPlan({
    suppliers: [{ id: 1, name: 'Supplier' }],
    activity_log: [{ id: 8, activity: 'Sale created', user: 'admin' }],
    licensing: [{ id: 1, activation_key: 'DO-NOT-IMPORT' }],
    backup_config: [{ id: 1, s3_secret_key: 'DO-NOT-IMPORT' }]
  }, tenantId);
  assert.equal(plan.counts.suppliers, 1);
  assert.equal(plan.counts.audit_logs, 1);
  assert.equal(plan.tables.audit_logs[0].action, 'Sale created');
  assert.equal(plan.totalRecords, 2);
  assert.deepEqual(plan.excluded, { licensing: 1, backup_config: 1 });
  assert.equal(JSON.stringify(plan).includes('DO-NOT-IMPORT'), false);
});

test('record UUIDs are stable per tenant, store and legacy ID, and isolated across tenants', () => {
  const first = deterministicRecordUuid(tenantId, 'sales', 17);
  assert.equal(first, deterministicRecordUuid(tenantId, 'sales', 17));
  assert.notEqual(first, deterministicRecordUuid(tenantId, 'sales', 18));
  assert.notEqual(first, deterministicRecordUuid('5d0efb6f-5c46-4ec9-9f7a-8aa901cce111', 'sales', 17));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('import plan preserves orphan references as warnings instead of rewriting data', () => {
  const plan = buildImportPlan({
    suppliers: [{ id: 1, name: 'Supplier' }],
    units: [{ id: 10, supplierId: 99, productId: 88 }],
    products: [],
    sales: [],
    collection_notes: [{ id: 1, saleId: 77, note: 'Keep as-is' }]
  });
  assert.equal(plan.referenceWarnings.length, 3);
  assert.equal(plan.tables.units[0].supplierId, 99);
  assert.equal(plan.tables.collection_notes[0].saleId, 77);
});

test('invalid rows, duplicate IDs and malformed payloads are rejected before database use', () => {
  assert.throws(() => buildImportPlan([]), /JSON/);
  assert.throws(() => buildImportPlan({ suppliers: [null] }), /غير صالح/);
  assert.throws(() => buildImportPlan({ suppliers: [{ id: 1 }, { id: 1 }] }), /مكررة/);
  assert.throws(() => buildImportPlan({ suppliers: [{ id: 'x' }] }), /معرّف غير صالح/);
});
