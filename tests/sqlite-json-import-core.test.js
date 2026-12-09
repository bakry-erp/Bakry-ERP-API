import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createSQLiteImportPlan, verifyBakrySnapshot, SQLITE_IMPORT_STAGE_DATABASE } from '../../js/data/sqlite-json-import-core.js';

globalThis.crypto ||= webcrypto;
const active = ['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records','purchases','purchase_items','sale_guarantors','local_licenses'];

test('legacy table-array JSON is planned with activity_log alias and protected tables excluded', async () => {
  const doc = {
    customers: [{ id: 7, name: 'Test' }],
    activity_log: [{ id: 9, action: 'check' }],
    licensing: [{ id: 1, activation_key: 'must-not-import' }],
    backup_config: [{ id: 1, cloud_secret: 'must-not-import' }]
  };
  const plan = await createSQLiteImportPlan(doc, active);
  assert.equal(plan.sourceFormat, 'legacy-table-arrays');
  assert.equal(plan.totalRows, 2);
  assert.deepEqual(plan.items.map(x => [x.store, x.records.length]), [['customers',1],['audit_logs',1]]);
  assert.deepEqual(plan.skipped.map(x => x.store), ['licensing','backup_config']);
  assert.equal(plan.items[0].records[0].payload, JSON.stringify(doc.customers[0]));
});

test('duplicate IDs are rejected before a SQL transaction can begin', async () => {
  await assert.rejects(() => createSQLiteImportPlan({ customers: [{id:1},{id:1}] }, active), /معرف مكرر/);
});

test('conflicting legacy and canonical aliases are rejected', async () => {
  await assert.rejects(() => createSQLiteImportPlan({ audit_logs: [{id:1}], activity_log: [{id:2}] }, active), /مصدرين لنفس جدول/);
});

test('non-numeric IDs are rejected instead of silently regenerated', async () => {
  await assert.rejects(() => createSQLiteImportPlan({ customers: [{id:'customer-A'}] }, active), /عددًا صحيحًا موجبًا/);
});

test('a signed V2 Bakry backup is checksum-verified before being planned', async () => {
  const stores = { customers: [{id:1,name:'A'}], sales: [] };
  const pending_cloud_operations = [];
  const counts = { record_counts: { customers:1, sales:0 }, total_records:1, pending_operations:0 };
  const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
    : JSON.stringify(value);
  const bytes = new TextEncoder().encode(canonical({stores,pending_cloud_operations}));
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)), b => b.toString(16).padStart(2,'0')).join('');
  const doc = { format:'bakry-erp-local-backup', format_version:2, stores, pending_cloud_operations, integrity:{sha256,counts} };
  assert.equal((await verifyBakrySnapshot(doc)).verified, true);
  const plan = await createSQLiteImportPlan(doc, active);
  assert.equal(plan.sourceFormat, 'bakry-erp-local-backup-v2');
  assert.equal(plan.totalRows, 1);
  doc.integrity.sha256 = '0'.repeat(64);
  await assert.rejects(() => createSQLiteImportPlan(doc, active), /SHA-256/);
});

test('import stage name remains dedicated and stable', () => {
  assert.equal(SQLITE_IMPORT_STAGE_DATABASE, 'bakry_erp_json_import_stage_v1.sqlite');
});
