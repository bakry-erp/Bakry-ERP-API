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
const stores = [
  'customers','guarantors','suppliers','products','units','sales','installments','transactions',
  'supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes',
  'outgoing_records','purchases','purchase_items','sale_guarantors'
];

test('maps known legacy stores while preserving protected licensing and backup settings as source records', () => {
  const result = normalize({
    suppliers: [{ id: 1, name: 'مورد' }],
    products: [{ id: 1, supplierId: 1 }],
    activity_log: [{ id: 1, activity: 'دخول', user: 'admin' }],
    licensing: [{ id: 1, secret: 'must-remain-source-only' }],
    backup_config: [{ id: 1, option: 'old' }]
  }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.tables.suppliers[0].id, 1);
  assert.equal(result.tables.products[0].supplierId, 1);
  assert.equal(result.tables.audit_logs[0].activity, 'دخول');
  assert.equal(result.totalRecords, 5);
  assert.equal(result.operationalRecordCount, 3);
  assert.equal(result.preservedOnlyRecords, 2);
  assert.deepEqual(Array.from(result.sourceEntries.filter(entry => !entry.targetStore).map(entry => entry.sourceName)), ['licensing', 'backup_config']);
  assert.equal(result.sourceEntries.find(entry => entry.sourceName === 'licensing').records[0].secret, 'must-remain-source-only');
  assert.equal(result.sourceEntries.find(entry => entry.sourceName === 'backup_config').reason, 'protected-local-control-data');
});

test('recognizes the complete current operational store catalog including purchases and sale guarantors', () => {
  const result = normalize({
    purchases: [{ id: 1, purchaseNumber: 'P-1' }],
    purchase_items: [{ id: 2, purchaseId: 1 }],
    sale_guarantors: [{ id: 3, saleId: 1 }]
  }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.operationalRecordCount, 3);
  assert.equal(result.sourceEntries.every(entry => entry.targetStore), true);
});

test('keeps unknown tables and malformed values without blocking known operational candidates', () => {
  const result = normalize({ random: [{ id: 1, extra: 'keep' }], suppliers: [null, 7, { id: 3, name: 'مورد' }] }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.totalRecords, 4);
  assert.equal(result.operationalRecordCount, 1);
  assert.equal(result.preservedOnlyRecords, 3);
  assert.equal(result.sourceEntries.find(entry => entry.sourceName === 'random').targetStore, null);
  assert.deepEqual(Array.from(result.sourceEntries.find(entry => entry.sourceName === 'suppliers').records.slice(0, 2)), [null, 7]);
  assert.equal(result.tables.suppliers.length, 1);
});

test('keeps mismatching metadata counts as warnings and uses actual source record counts', () => {
  const result = normalize({
    _meta: { app: 'Bakry_ERP', recordCounts: { customers: 2, outgoing_records: 0 }, totalRecords: 99 },
    customers: [{ id: 1, name: 'عميل' }], outgoing_records: []
  }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.totalRecords, 1);
  assert.equal(result.operationalRecordCount, 1);
  assert.ok(result.warnings.some(item => item.type === 'manifest_count_mismatch'));
  assert.ok(result.warnings.some(item => item.type === 'manifest_total_mismatch'));
});

test('preserves source IDs and records in the compatibility layer; ID remapping belongs to the SQLite transaction', () => {
  const source = [{ id: 1 }, { id: 1 }, { name: 'بدون معرف' }];
  const result = normalize({ customers: source }, stores);
  assert.equal(result.ok, true);
  assert.deepEqual(Array.from(result.tables.customers.map(row => row.id)), [1, 1, undefined]);
  assert.deepEqual(Array.from(result.sourceEntries[0].records.map(row => row.id)), [1, 1, undefined]);
});

test('does not treat an empty file as an importable backup', () => {
  assert.equal(normalize({ customers: [], suppliers: [] }, stores).ok, false);
  assert.equal(normalize({}, stores).ok, false);
});
