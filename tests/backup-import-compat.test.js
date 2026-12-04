import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const helperPath = path.resolve(here, '../../js/backup-import-compat.js');
const source = fs.readFileSync(helperPath, 'utf8');
const sandbox = { globalThis: {}, window: {} };
vm.runInNewContext(source, sandbox, { filename: helperPath });
const normalize = sandbox.window.BakryBackupCompat.normalize;
const stores = ['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records'];

test('accepts the uploaded legacy MotoMax shape without _meta', () => {
  const result = normalize({ suppliers: [{ id: 1, name: 'مورد' }], products: [{ id: 1, supplierId: 1 }], activity_log: [{ id: 1, activity: 'دخول', user: 'admin' }], licensing: [{ id: 1 }], backup_config: [] }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.tables.suppliers[0].id, 1);
  assert.equal(result.tables.products[0].supplierId, 1);
  assert.equal(result.tables.audit_logs[0].action, 'دخول');
  assert.equal(result.tables.audit_logs.length, 1);
  assert.equal(result.tables.licensing, undefined);
});

test('accepts current metadata backup and known tables', () => {
  const result = normalize({ _meta: { app: 'Moto_ERP', branches: ['فرع أ'] }, customers: [{ id: '7', name: 'عميل' }] }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.tables.customers[0].id, 7);
  assert.deepEqual(Array.from(result.branches), ['فرع أ']);
});

test('rejects unrelated JSON and malformed table rows before import', () => {
  assert.equal(normalize({ random: [{ id: 1 }] }, stores).ok, false);
  assert.equal(normalize({ suppliers: [null] }, stores).ok, false);
  assert.equal(normalize({ suppliers: [] }, stores).ok, false);
});

test('validates declared per-store record counts before import writes', () => {
  const valid = normalize({ _meta: { app: 'Bakry_ERP', recordCounts: { customers: 1, outgoing_records: 0 }, totalRecords: 1 }, customers: [{ id: 1, name: 'عميل' }], outgoing_records: [] }, stores);
  assert.equal(valid.ok, true);
  const truncated = normalize({ _meta: { app: 'Bakry_ERP', recordCounts: { customers: 2 }, totalRecords: 2 }, customers: [{ id: 1, name: 'عميل' }] }, stores);
  assert.equal(truncated.ok, false);
  assert.match(truncated.error, /فشل فحص اكتمال النسخة/);
});
