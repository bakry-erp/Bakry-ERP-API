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

test('accepts legacy backups and keeps old protected stores in the archive instead of aborting', () => {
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
  assert.equal(result.tables.audit_logs.length, 1);
  assert.equal(result.tables.licensing, undefined);
  assert.equal(result.tables.backup_config, undefined);
  assert.equal(result.totalRecords, 5);
  assert.equal(result.operationalRecordCount, 3);
  assert.equal(result.archivedOnlyRecords, 2);
  assert.deepEqual(Array.from(result.sourceEntries.filter(entry => !entry.targetStore).map(entry => entry.sourceName)), ['licensing', 'backup_config']);
  assert.equal(result.sourceEntries.find(entry => entry.sourceName === 'licensing').records[0].secret, 'must-remain-source-only');
});

test('accepts current metadata backups and preserves optional branches', () => {
  const result = normalize({ _meta: { app: 'Bakry_ERP', branches: ['فرع أ'] }, customers: [{ id: '7', name: 'عميل' }] }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.tables.customers[0].id, 7);
  assert.deepEqual(Array.from(result.branches), ['فرع أ']);
});

test('keeps unknown tables and malformed rows for archive-only review', () => {
  const result = normalize({ random: [{ id: 1 }], suppliers: [null, 7, { id: 3, name: 'مورد' }] }, stores);
  assert.equal(result.ok, true);
  assert.equal(result.totalRecords, 4);
  assert.equal(result.operationalRecordCount, 1);
  assert.equal(result.archivedOnlyRecords, 3);
  assert.equal(result.sourceEntries.find(entry => entry.sourceName === 'random').targetStore, null);
  assert.deepEqual(Array.from(result.sourceEntries.find(entry => entry.sourceName === 'suppliers').records.slice(0, 2)), [null, 7]);
});

test('keeps mismatching metadata counts as warnings and uses the actual source records', () => {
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

test('reassigns missing and duplicate operational IDs without changing archived source rows', () => {
  const result = normalize({ customers: [{ id: 1 }, { id: 1 }, { name: 'بدون معرف' }] }, stores);
  assert.equal(result.ok, true);
  const liveRows = result.tables.customers;
  assert.deepEqual(Array.from(liveRows.map(row => row.id)), [1, 2, 3]);
  assert.equal(liveRows[1]._bakryImportOriginalId, 1);
  assert.equal(liveRows[2]._bakryImportIdReason, 'missing-or-invalid-source-id');
  assert.deepEqual(Array.from(result.sourceEntries[0].records.map(row => row.id)), [1, 1, undefined]);
  assert.ok(result.warnings.some(item => item.type === 'duplicate_id_reassigned'));
  assert.ok(result.warnings.some(item => item.type === 'invalid_id_reassigned'));
});

test('does not treat an empty file as an importable backup', () => {
  assert.equal(normalize({ customers: [], suppliers: [] }, stores).ok, false);
  assert.equal(normalize({}, stores).ok, false);
});
