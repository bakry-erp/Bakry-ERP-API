import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const exists = relative => fs.existsSync(path.join(ROOT, relative));

function makeFieldDb(rules, storeName) {
  return {
    exec({ sql, bind = [], resultRows }) {
      if (!resultRows) return;
      if (sql.includes('SELECT 1 AS found FROM bakry_sqlite_store_registry')) {
        if (String(bind[0]) === storeName) resultRows.push({ found: 1 });
      } else if (sql.includes('FROM bakry_sqlite_field_registry')) {
        resultRows.push(...rules);
      } else if (sql.includes('PRAGMA user_version')) {
        resultRows.push({ user_version: 5 });
      }
    }
  };
}

test('release, invoice fallback, Worker protocol and both caches are aligned on V9.4.1 R4.5', () => {
  const html = read('index.html');
  const release = read('js/core/app-release.js');
  const sales = read('js/modules/sales.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const sw = read('sw.js');
  assert.match(html, /bakry-app-version" content="9\.4\.1/);
  assert.match(release, /RELEASE_VERSION = 'V9\.4\.1'/);
  assert.match(sales, /BakryAppRelease\?\.version \|\| 'V9\.4\.1'/);
  assert.match(bridge, /VERSION = '9\.4\.1-r45'/);
  assert.match(bridge, /PROTOCOL_VERSION = 11/);
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.4\.1-r45'/);
  assert.match(worker, /bridgeProtocol: 11/);
  assert.match(worker, /bakry-sqlite-runtime-3\.55\.0-r45/);
  assert.match(sw, /bakry-erp-local-v941-r45/);
  assert.match(sw, /schema-v5\.sql\?v=9\.4\.1-r45/);
  assert.doesNotMatch(`${html}\n${sw}\n${worker}`, /9\.3\.97-r41|v9397-r41/);
});

test('installment state aliases are normalized from the actual module field and synchronized', async () => {
  const engineUrl = pathToFileURL(path.join(ROOT, 'js/data/sqlite-storage-engine.js')).href;
  const { validateDomainRecord } = await import(engineUrl);
  const rules = [{
    field_name: 'paymentStatus', sql_column: 'payment_status', field_type: 'text',
    nullable: 1, required: 0, min_value: null, max_value: null, max_length: 40,
    aliases_json: '["status", "payment_status"]', default_json: null
  }];
  const db = makeFieldDb(rules, 'installments');
  for (const status of ['pending', 'partial', 'paid', 'overdue']) {
    const source = { id: 10, paymentStatus: 'pending', status, amount: 2500 };
    const result = validateDomainRecord(db, 'installments', source);
    assert.equal(result.record.paymentStatus, status);
    assert.equal(result.record.status, status);
    assert.equal(result.record.payment_status, status);
    assert.equal(result.projection.payment_status, status);
    assert.equal(source.paymentStatus, 'pending', 'validation must not mutate caller-owned input');
  }
});

test('legacy JSON import archives unknown rows and repairs duplicate IDs without deleting source records', () => {
  const source = read('js/backup-import-compat.js');
  const window = {};
  const context = vm.createContext({ window, Object, Array, Set, Map, Number, String, TypeError });
  vm.runInContext(source, context, { filename: 'backup-import-compat.js' });
  const original = {
    _meta: { app: 'MotoMax 3.0', recordCounts: { customers: 9, installments: 1 }, totalRecords: 99 },
    customers: [{ id: 41, name: 'A' }, { id: 41, name: 'A duplicate ID must not be removed' }],
    installments: [{ id: 99, saleId: 8, status: 'paid', paymentStatus: 'pending' }],
    emptyOldStore: []
  };
  const normalized = window.BakryBackupCompat.normalize(original, ['customers', 'installments']);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.totalRecords, 3);
  assert.equal(normalized.operationalRecordCount, 3);
  assert.equal(normalized.tables.customers.length, 2);
  assert.equal(normalized.tables.installments.length, 1);
  assert.equal(normalized.tables.customers[0].id, 41);
  assert.notEqual(normalized.tables.customers[1].id, 41);
  assert.equal(normalized.sourceEntries.find(entry => entry.sourceName === 'customers').records[1].id, 41, 'original row remains untouched in the archive');
  assert.ok(normalized.warnings.some(item => item.type === 'duplicate_id_reassigned'));
  assert.ok(normalized.warnings.some(item => item.type === 'manifest_count_mismatch'));
  assert.equal(normalized.counts.emptyOldStore, 0);

  const unknown = window.BakryBackupCompat.normalize({ customers: [{ id: 1 }], unknownPaidReceipts: [{ id: 2 }] }, ['customers']);
  assert.equal(unknown.ok, true);
  assert.equal(unknown.archivedOnlyRecords, 1);
  assert.equal(unknown.sourceEntries.find(entry => entry.sourceName === 'unknownPaidReceipts').targetStore, null);
  assert.equal(unknown.sourceEntries.find(entry => entry.sourceName === 'unknownPaidReceipts').records[0].id, 2);

  const ambiguousAliases = window.BakryBackupCompat.normalize({ audit_logs: [{ id: 1 }], activity_log: [{ id: 2 }] }, ['audit_logs']);
  assert.equal(ambiguousAliases.ok, true);
  assert.equal(ambiguousAliases.tables.audit_logs.length, 2);
});

test('restore commits the raw source archive before best-effort operational import', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const restore = worker.slice(worker.indexOf('function restoreExactBackup('), worker.indexOf('function readDatabaseStorageStats('));
  assert.match(restore, /Phase 1: durably archive every source row/);
  assert.match(restore, /archivePersisted: true/);
  assert.match(restore, /Phase 2: best-effort operational import/);
  assert.match(restore, /archiveOnlyRecords/);
  assert.match(restore, /natural-key-or-unique-conflict/);
  assert.match(restore, /validateDomainRecord/);
  assert.match(restore, /BEGIN IMMEDIATE/);
  assert.match(restore, /ROLLBACK/);
  assert.match(restore, /COMMIT/);
  assert.match(restore, /bakry_backup_restore_records/);
  assert.match(restore, /PRAGMA integrity_check/);
  assert.match(restore, /PRAGMA foreign_key_check/);
  assert.match(restore, /if \(existing\.length\)/);
  assert.match(read('database/sqlite/schema-migrations.json'), /"latestVersion": 5/);
  assert.ok(exists('database/sqlite/schema-v5.sql'));
});

test('the supplied backup schema can be validated without dropping rows using the active typed registry', () => {
  const schema = read('database/sqlite/schema-v3.sql');
  assert.match(schema, /'installments','paymentStatus','payment_status'.*\["status", "payment_status"\]/);
  assert.match(read('js/data/sqlite-storage-engine.js'), /installments: \{ paymentStatus: \['status', 'payment_status'\] \}/);
  assert.match(read('js/modules/settings.js'), /database-restore-exact/);
  assert.match(read('js/modules/settings.js'), /result\?\.archivePersisted !== true/);
  assert.match(read('js/modules/settings.js'), /archiveCommitted && committedRestoreResult\?\.archivePersisted === true/);
  assert.match(read('js/modules/settings.js'), /لا تعِد الاستيراد؛ افتح تقرير آخر عملية استعادة/);
});

test('external backup folder permission is optional; verified automatic snapshots always retain OPFS fallback', () => {
  const manager = read('js/backup/backup-directory-manager.js');
  const engine = read('js/backup/sqlite-backup-engine.js');
  const settings = read('js/modules/settings.js');
  assert.match(manager, /capabilities\.put\('backup-directory-v1', handle\)/);
  assert.match(manager, /queryPermission/);
  assert.match(engine, /writeInternal\(blob, internalName, checksum\)/);
  assert.match(settings, /لا تحتاج لإعادة اختيار المجلد بعد Reload/);
  assert.match(settings, /النسخ التلقائي يستمر دائمًا داخل OPFS/);
});

test('OPFS startup performs bounded same-engine retries and never falls back to ephemeral storage', () => {
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(bridge, /OWNER_DISCOVERY_TIMEOUT_MS = 25000/);
  assert.match(bridge, /OWNER_STALE_AFTER_MS = 30000/);
  assert.match(bridge, /while \(Date\.now\(\) < deadline\)/);
  assert.match(bridge, /yieldOwnerWorker/);
  assert.match(worker, /preserveOnInitFailure: true/);
  assert.match(worker, /forceReinitIfPreviouslyFailed: true/);
  assert.match(worker, /attempt: 3, ok: true, forcedRetry: true, delayedRetry: true/);
  assert.match(worker, /لم يتم فتح قاعدة بيانات/);
  const vfs = read('js/data/sqlite-browser-vfs-adapter.js');
  assert.match(vfs, /TRANSIENT_OPFS_ERRORS/);
  assert.match(vfs, /attempt <= 2/);
  assert.doesNotMatch(worker, /new SQLite3\.oo1\.DB\([^\n]*:memory:/);
});

test('generic CRUD and financial workflows persist audit events in the same SQLite commit', () => {
  const records = read('js/data/moto-db-records.js');
  const activity = read('js/core/app-activity.js');
  for (const marker of ["_addUnlocked(", "_addBatchUnlocked(", "_updateUnlocked(", "_updateBatchUnlocked(", "_deleteUnlocked("]) {
    const start = records.indexOf(marker);
    assert.notEqual(start, -1, `missing ${marker}`);
    const snippet = records.slice(start, start + 5000);
    assert.match(snippet, /_createAutomaticAudit/);
    assert.match(snippet, /auditWrite/);
    assert.match(snippet, /commitBatch/);
  }
  const paymentStart = records.indexOf('async _applyInstallmentPaymentBatchUnlocked');
  const paymentEnd = records.indexOf('async applyInstallmentPaymentBatch', paymentStart);
  const payment = records.slice(paymentStart, paymentEnd);
  assert.match(payment, /paymentAudit/);
  assert.match(payment, /store:'audit_logs',method:'add'/);
  assert.match(payment, /commitBatch/);
  assert.match(payment, /cancellationOnly/);
  assert.match(activity, /bakry:audit-write-failed/);
  assert.match(activity, /deduplicated: true/);
});

test('the app pages do not open IndexedDB business stores; only capability/guard vaults use it', () => {
  const html = read('index.html');
  const loadedScripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map(match => match[1].split('?')[0]);
  const directOpen = [];
  for (const file of loadedScripts) {
    const resolved = path.join(ROOT, file);
    if (!fs.existsSync(resolved) || !file.endsWith('.js')) continue;
    const source = fs.readFileSync(resolved, 'utf8');
    if (/\bindexedDB\.open\s*\(/.test(source)) directOpen.push(file);
  }
  assert.deepEqual(directOpen.sort(), ['js/modules/local-license.js', 'js/platform/local-capability-store.js']);
  assert.match(read('js/data/moto-db-storage-adapter.js'), /createIndexedDbDriver\(\) \{ throw new Error/);
});

test('future pages can register additively through schema, repository module and page binding', () => {
  const sdk = read('js/data/sqlite-extension-registration.js');
  const bindings = read('js/data/sqlite-page-repository-bindings.js');
  const runtime = read('js/data/sqlite-repository-runtime.js');
  assert.match(sdk, /registerFeature/);
  assert.match(sdk, /schema\.registerExtension/);
  assert.match(sdk, /registry\.register/);
  assert.match(sdk, /bindings\.registerPage/);
  assert.match(sdk, /status: 'pending-migration'/);
  assert.match(bindings, /function registerPage\(definition\)/);
  assert.match(bindings, /function unregisterPage\(key\)/);
  assert.match(runtime, /createRepository/);
  assert.match(runtime, /database-execute/);
  assert.match(runtime, /audit_logs/);
});
