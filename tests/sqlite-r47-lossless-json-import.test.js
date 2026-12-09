import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema, validateDomainRecord } from '../../js/data/sqlite-storage-engine.js';
import { importJsonBackupBatched } from '../../js/data/sqlite-json-merge-import.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

function createDb() {
  const native = new DatabaseSync(':memory:');
  const db = {
    native,
    exec(config) {
      const { sql, bind, rowMode, resultRows } = typeof config === 'string' ? { sql: config } : config;
      if (resultRows) {
        const result = native.prepare(sql).all(...(bind || []));
        resultRows.push(...result.map(row => rowMode === 'object' ? { ...row } : Object.values(row)));
        return;
      }
      if (bind === undefined && /;\s*\S/.test(sql)) return native.exec(sql);
      const statement = native.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...(bind || []));
      return statement.run(...(bind || []));
    },
    close() { native.close(); }
  };
  const manifest = JSON.parse(read('database/sqlite/schema-migrations.json'));
  const migrations = manifest.migrations.map(item => ({
    ...item, sql: read(`database/sqlite/${item.file}`)
  }));
  const initialized = initializeSchema(db, read('database/sqlite/schema-v1.sql'), migrations);
  assert.equal(initialized.integrityCheck, 'ok');
  assert.equal(initialized.schemaVersion, 6);
  native.exec('PRAGMA foreign_keys=ON');
  return db;
}

function scalar(db, sql, bind = []) {
  const result = [];
  db.exec({ sql, bind, rowMode: 'object', resultRows: result });
  return result[0] ? Object.values(result[0])[0] : null;
}

function payload(tables, sourceFileName = 'fixture.json') {
  const totalRecords = Object.values(tables).reduce((sum, value) => sum + value.length, 0);
  const serialized = JSON.stringify({ tables, sourceFileName });
  return {
    databaseName: 'bakry_erp_clean_local_v1.sqlite',
    sourceSha256: createHash('sha256').update(serialized).digest('hex'),
    sourceFileName,
    totalRecords,
    tables
  };
}

test('R4.7 imports every source row, remaps ID collisions, and rewrites dependent foreign keys', async () => {
  const db = createDb();
  try {
    db.exec("INSERT INTO products(id,payload_json,product_name,imported_from_json) VALUES(1,'{}','Existing',0)");
    const input = payload({
      products: [{ id: 1, name: 'Imported product' }],
      units: [{ id: 3, productId: 1, chassis: 'R47-CHASSIS-1' }]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.importedOperationalRecords, 2);
    assert.equal(result.skippedRecords, 0);
    assert.equal(result.archiveOnlyRecords, 0);
    assert.equal(result.remappedRecords, 1);
    assert.equal(result.integrityCheck, 'ok');
    assert.equal(result.foreignKeyViolations, 0);
    const importedProductId = Number(scalar(db, "SELECT id FROM products WHERE imported_from_json=1 AND product_name='Imported product'"));
    const importedUnitProductId = Number(scalar(db, "SELECT product_id FROM units WHERE id=3"));
    assert.ok(importedProductId > 1);
    assert.equal(importedUnitProductId, importedProductId);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM products')), 2);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM units')), 1);
  } finally { db.close(); }
});

test('R4.7 keeps duplicate natural identifiers as imported history instead of skipping rows', async () => {
  const db = createDb();
  try {
    const input = payload({
      sales: [
        { id: 10, invoiceNo: 'INV-DUPLICATE-HISTORY' },
        { id: 11, invoiceNo: 'INV-DUPLICATE-HISTORY' }
      ],
      units: [
        { id: 20, chassis: 'SAME-CHASSIS', motor: 'SAME-MOTOR' },
        { id: 21, chassis: 'SAME-CHASSIS', motor: 'SAME-MOTOR' }
      ]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.importedOperationalRecords, 4);
    assert.equal(result.skippedRecords, 0);
    assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM sales WHERE invoice_no='INV-DUPLICATE-HISTORY'")), 2);
    assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM units WHERE chassis_key='SAME-CHASSIS' AND motor_key='SAME-MOTOR'")), 2);
    assert.equal(Number(scalar(db, 'PRAGMA foreign_key_check')), 0);
  } finally { db.close(); }
});

test('R4.7 preserves unresolved nullable source relationship values in payload and reports them', async () => {
  const db = createDb();
  try {
    const input = payload({ units: [{ id: 30, productId: 987654321, chassis: 'ORPHAN-SOURCE-REL' }] });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.importedOperationalRecords, 1);
    assert.equal(result.skippedRecords, 0);
    assert.equal(result.unresolvedRelationships.length, 1);
    const raw = JSON.parse(String(scalar(db, 'SELECT payload_json FROM units WHERE id=30')));
    assert.equal(raw.productId, 987654321, 'the original source foreign-key value must remain in payload_json');
    assert.equal(raw._bakryImportUnresolvedRelationships.length, 1);
    assert.equal(scalar(db, 'SELECT product_id FROM units WHERE id=30'), null, 'only the nullable SQL projection is cleared for FK integrity');
    const fk = [];
    db.exec({ sql: 'PRAGMA foreign_key_check', rowMode: 'object', resultRows: fk });
    assert.equal(fk.length, 0);
  } finally { db.close(); }
});

test('R4.7 aborts the complete import before any write when a source foreign key is ambiguous', async () => {
  const db = createDb();
  try {
    const input = payload({
      products: [{ id: 50, name: 'duplicate one' }, { id: 50, name: 'duplicate two' }],
      units: [{ id: 51, productId: 50 }]
    });
    await assert.rejects(
      importJsonBackupBatched(db, input, validateDomainRecord),
      /معرف مصدر مكرر.*لم يتم تخطي أي سجل/
    );
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM products')), 0);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM units')), 0);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM bakry_json_import_history')), 0);
  } finally { db.close(); }
});

test('R4.7 rejects unknown stores atomically instead of archiving or skipping their records', async () => {
  const db = createDb();
  try {
    const input = payload({ customers: [{ id: 1, name: 'Must not partially import' }], old_unknown_store: [{ id: 9, value: 'keep' }] });
    await assert.rejects(importJsonBackupBatched(db, input, validateDomainRecord), /غير مسجل تشغيليًا/);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers')), 0);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM bakry_json_import_history')), 0);
  } finally { db.close(); }
});

test('R4.7 source hash idempotency prevents duplicate re-import without skipping the first import', async () => {
  const db = createDb();
  try {
    const input = payload({ customers: [{ id: 77, name: 'Only one copy' }] });
    const first = await importJsonBackupBatched(db, input, validateDomainRecord);
    const second = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(first.importedOperationalRecords, 1);
    assert.equal(first.skippedRecords, 0);
    assert.equal(second.alreadyImported, true);
    assert.equal(second.importedOperationalRecords, 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers WHERE display_name=\'Only one copy\'')), 1);
  } finally { db.close(); }
});

test('R4.7 updater stays local on startup and Reload; background manifest discovery is opt-in only', () => {
  const updater = read('js/platform/release-updater.js');
  const stableWorker = read('sw.js');
  const registration = read('js/platform/service-worker-registration.js');
  assert.match(updater, /localStorage\.getItem\(BACKGROUND_KEY\) === '1'/);
  assert.match(updater, /window\.addEventListener\('bakry:app-booted'/);
  assert.match(updater, /scheduleBackgroundCheck\(180000\)/);
  assert.match(updater, /if \(state\.backgroundEnabled\) scheduleBackgroundCheck/);
  assert.doesNotMatch(updater, /registration\.update\s*\(/);
  assert.match(registration, /if\(existing && existing\.active && hasExpectedWorker\(existing\)\)/);
  assert.ok(registration.indexOf('return existing;') < registration.indexOf('await preflight(scriptURL)'), 'an existing installed worker is reused before any first-install preflight');
  assert.match(stableWorker, /Strict installed-release mode/);
  assert.match(stableWorker, /X-Bakry-Manual-Release-Check/);
  assert.match(stableWorker, /X-Bakry-Background-Release-Check/);
  assert.doesNotMatch(stableWorker, /try \{ return await fetch\(request\); \}/);
});

test('R4.7 backup automation uses OPFS as primary and keeps the selected external folder optional', () => {
  const coordinator = read('js/backup/local-backup-coordinator.js');
  const settings = read('js/modules/settings.js');
  const sqliteBackup = read('js/backup/sqlite-backup-engine.js');
  assert.match(coordinator, /navigator\.storage\?\.getDirectory/);
  assert.match(coordinator, /bakry:app-booted/);
  assert.match(coordinator, /bakry:sqlite-change/);
  assert.match(coordinator, /Bakry ERP - النسخ التلقائية/);
  assert.match(settings, /writePrivateBackup\(backupBlob, filename\)/);
  assert.match(sqliteBackup, /Commit and verify the private origin copy first/);
  assert.match(sqliteBackup, /selected\.permission === 'granted'/);
  assert.doesNotMatch(sqliteBackup, /throw new Error\([^\n]*permission-required/);
});

test('R4.7 central release, invoice footer, cache references, and release asset hashes stay aligned', () => {
  const release = JSON.parse(read('release.json'));
  const central = read('js/core/app-release.js');
  const invoice = read('js/modules/sales.js');
  const html = read('index.html');
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(release.version, '9.4.3');
  assert.equal(release.displayVersion, 'V9.4.3');
  assert.equal(release.release, 'R4.7');
  assert.equal(release.workerBuild, '9.4.3-r47');
  assert.equal(release.workerProtocol, 12);
  assert.equal(release.cacheName, 'bakry-erp-local-v943-r47');
  assert.equal(release.invoiceVersion, 'V9.4.3');
  assert.match(central, /RELEASE_VERSION = 'V9\.4\.3'/);
  assert.equal((invoice.match(/window\.BakryAppRelease\?\.version/g) || []).length, 2);
  assert.match(html, /bakry-app-version" content="9\.4\.3"/);
  assert.doesNotMatch(html, /9\.4\.2-r46/);
  assert.equal(manifest.display, 'standalone');
  assert.equal(release.assets.resources.length, release.assets.resourceCount);
  const assetUrls = new Set(release.assets.resources.map(entry => entry.url));
  for (const workerImport of ['sqlite-storage-engine.js','sqlite-stage3g-probe-records.js','sqlite-browser-vfs-adapter.js','sqlite-stage-b52-stability-probe.js','sqlite-json-import-core.js','sqlite-json-merge-import.js']) {
    assert.ok(assetUrls.has(`./js/data/${workerImport}?v=9.4.3-r47`), `missing versioned Dedicated Worker import: ${workerImport}`);
  }
  for (const schemaAsset of ['schema-migrations.json','schema-v1.sql','schema-v2.sql','schema-v3.sql','schema-v4.sql','schema-v5.sql','schema-v6.sql','license-schema-v1.sql']) {
    assert.ok(assetUrls.has(`./database/sqlite/${schemaAsset}?v=9.4.3-r47`), `missing versioned SQLite schema asset: ${schemaAsset}`);
  }
  for (const entry of release.assets.resources) {
    assert.notEqual(entry.url, './sw.js');
    assert.notEqual(entry.url, './release.json');
    const rel = entry.url.slice(2).split('?', 1)[0];
    const bytes = fs.readFileSync(path.join(root, rel));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, entry.url);
  }
});

test('R4.7 future pages have a modular SQLite add-on contract', () => {
  const contract = read('docs/development/SQLITE_ADDON_PAGE_CONTRACT_AR.md');
  assert.match(contract, /كوحدة مستقلة/);
  assert.match(contract, /BakrySQLitePageDataRouter/);
  assert.match(contract, /BakrySQLiteBridge/);
  assert.match(contract, /لا يجوز فتح قاعدة أعمال ثانية/);
  assert.match(contract, /ترحيل SQLite جديد/);
});
