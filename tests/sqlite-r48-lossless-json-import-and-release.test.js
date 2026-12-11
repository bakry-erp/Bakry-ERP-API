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

function createDb(maxVersion = 7) {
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
  const migrations = manifest.migrations.filter(item => Number(item.version) <= maxVersion).map(item => ({
    ...item, sql: read(`database/sqlite/${item.file}`)
  }));
  const initialized = initializeSchema(db, read('database/sqlite/schema-v1.sql'), migrations);
  assert.equal(initialized.integrityCheck, 'ok');
  assert.equal(initialized.schemaVersion, maxVersion);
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

function sourcePayload(entries, sourceFileName = 'open-world-fixture.json') {
  const totalRecords = entries.reduce((sum, entry) => sum + entry.records.length, 0);
  const serialized = JSON.stringify(entries);
  return {
    databaseName: 'bakry_erp_clean_local_v1.sqlite',
    sourceSha256: createHash('sha256').update(serialized).digest('hex'),
    sourceFileName, totalRecords, sourceEntries: entries,
    tables: Object.fromEntries(entries.filter(entry => entry.targetStore).map(entry => [entry.targetStore, entry.records]))
  };
}

test('R4.9 initializes additive schema v7 and the raw source-retention table', () => {
  const db = createDb();
  try {
    assert.equal(Number(scalar(db, 'PRAGMA user_version')), 7);
    assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bakry_import_preserved_records'")), 1);
    assert.ok(Number(scalar(db, "SELECT COUNT(*) FROM pragma_table_info('bakry_json_import_history') WHERE name='preservation_version'")) === 1);
  } finally { db.close(); }
});

test('R4.9 upgrades a populated schema-v6 database additively without losing existing rows', () => {
  const db = createDb(6);
  try {
    db.exec({
      sql: `INSERT INTO customers(id,payload_json,display_name,imported_from_json)
            VALUES(?,?,'Existing before v7',0)`,
      bind: [900, JSON.stringify({ id: 900, name: 'Existing before v7' })]
    });
    const manifest = JSON.parse(read('database/sqlite/schema-migrations.json'));
    const fullMigrations = manifest.migrations.map(item => ({
      ...item, sql: read(`database/sqlite/${item.file}`)
    }));
    const upgraded = initializeSchema(db, read('database/sqlite/schema-v1.sql'), fullMigrations);
    assert.equal(upgraded.schemaVersion, 8);
    assert.equal(upgraded.migrationsApplied, 2);
    assert.equal(upgraded.integrityCheck, 'ok');
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers WHERE id=900')), 1);
    assert.equal(Number(scalar(db,
      "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bakry_import_preserved_records'")), 1);
    assert.equal(Number(scalar(db,
      "SELECT COUNT(*) FROM pragma_table_info('bakry_json_import_history') WHERE name='preserved_record_count'")), 1);
  } finally { db.close(); }
});

test('R4.9 maps ID collisions without overwriting existing data and rewrites mapped relationships', async () => {
  const db = createDb();
  try {
    db.exec("INSERT INTO products(id,payload_json,product_name,imported_from_json) VALUES(1,'{}','Existing',0)");
    const input = payload({
      products: [{ id: 1, name: 'Imported product' }],
      units: [{ id: 3, productId: 1, chassis: 'R49-CHASSIS-1' }]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.importedOperationalRecords, 2);
    assert.equal(result.preservedRawRecords, 2);
    assert.equal(result.preservedOnlyRecords, 0);
    assert.equal(result.skippedRecords, 0);
    assert.equal(result.remappedRecords, 1);
    assert.equal(result.integrityCheck, 'ok');
    const importedProductId = Number(scalar(db, "SELECT id FROM products WHERE imported_from_json=1 AND product_name='Imported product'"));
    const importedUnitProductId = Number(scalar(db, 'SELECT product_id FROM units WHERE id=3'));
    assert.ok(importedProductId > 1);
    assert.equal(importedUnitProductId, importedProductId);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM products')), 2);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM units')), 1);
    const raw = JSON.parse(String(scalar(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='products'")));
    assert.equal(raw.id, 1, 'source ID remains unchanged in the raw retention store');
  } finally { db.close(); }
});

test('R4.9 preserves unknown, protected licensing, backup_config and malformed rows while valid rows go operational', async () => {
  const db = createDb();
  try {
    const entries = [
      { sourceName: 'customers', targetStore: 'customers', records: [{ id: 1, name: 'عميل صالح' }] },
      { sourceName: 'legacy_extra', targetStore: null, records: [{ id: 91, custom: { nested: true } }] },
      { sourceName: 'licensing', targetStore: null, records: [{ id: 4, licenseSecret: 'must-not-enter-license-db' }] },
      { sourceName: 'backup_config', targetStore: null, records: [{ id: 5, options: ['a', 'b'] }] },
      { sourceName: 'suppliers', targetStore: 'suppliers', records: [null, 7] }
    ];
    const input = sourcePayload(entries);
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.sourceRecordCount, 6);
    assert.equal(result.importedRecordCount, 6);
    assert.equal(result.preservedRawRecords, 6);
    assert.equal(result.importedOperationalRecords, 1);
    assert.equal(result.preservedOnlyRecords, 5);
    assert.equal(result.skippedRecords, 0);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers WHERE imported_from_json=1')), 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM bakry_import_preserved_records')), 6);
    const licenseSource = JSON.parse(String(scalar(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='licensing'")));
    assert.equal(licenseSource.licenseSecret, 'must-not-enter-license-db');
    assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE '%license%'")), 1,
      'business DB still only has its normal license repository objects; import does not add or open the independent license database');
    assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM bakry_import_preserved_records WHERE disposition='preserved-only'")), 5);
    const malformed = rowsFor(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='suppliers' ORDER BY source_ordinal");
    assert.deepEqual(malformed.map(row => JSON.parse(row.record_json)), [null, 7]);
  } finally { db.close(); }
});

function rowsFor(db, sql, bind = []) {
  const result = [];
  db.exec({ sql, bind, rowMode: 'object', resultRows: result });
  return result;
}

test('R4.9 retains unresolved optional FK source values while projecting NULL only to keep operational integrity', async () => {
  const db = createDb();
  try {
    const original = { id: 30, productId: 987654321, chassis: 'ORPHAN-SOURCE-REL' };
    const input = payload({ units: [original] });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.importedOperationalRecords, 1);
    assert.equal(result.preservedOnlyRecords, 0);
    assert.equal(result.unresolvedRelationships.length, 1);
    const raw = JSON.parse(String(scalar(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='units'")));
    assert.deepEqual(raw, original, 'the complete untouched source row is preserved');
    assert.equal(scalar(db, 'SELECT product_id FROM units WHERE id=30'), null,
      'only the operational SQL projection is nulled for a missing optional relation');
    const fk = rowsFor(db, 'PRAGMA foreign_key_check');
    assert.equal(fk.length, 0);
  } finally { db.close(); }
});

test('R4.9 keeps records with unresolved required relationships as preserved-only and imports independent rows', async () => {
  const db = createDb();
  try {
    const requiredOrphan = { id: 9, saleId: 99999, slotNumber: 1, displayName: 'كفيل يتيم' };
    const input = payload({
      customers: [{ id: 3, name: 'عميل صالح' }],
      sale_guarantors: [requiredOrphan]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.preservedRawRecords, 2);
    assert.equal(result.importedOperationalRecords, 1);
    assert.equal(result.preservedOnlyRecords, 1);
    assert.equal(result.skippedRecords, 0);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers WHERE imported_from_json=1')), 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM sale_guarantors WHERE imported_from_json=1')), 0);
    const raw = JSON.parse(String(scalar(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='sale_guarantors'")));
    assert.deepEqual(raw, requiredOrphan);
    assert.equal(String(scalar(db, "SELECT reason FROM bakry_import_preserved_records WHERE source_store='sale_guarantors'" )).includes('required-relation'), true);
  } finally { db.close(); }
});

test('R4.9 prevents children from pointing to a source parent that failed domain validation', async () => {
  const db = createDb();
  try {
    const invalidParent = { id: 100, name: { invalid: 'not a text field' } };
    const input = payload({
      products: [invalidParent],
      units: [{ id: 101, productId: 100, chassis: 'CHILD-OF-INVALID-PARENT' }]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.preservedRawRecords, 2);
    assert.equal(result.importedOperationalRecords, 1);
    assert.equal(result.preservedOnlyRecords, 1);
    const preservedParent = JSON.parse(String(scalar(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='products'")));
    assert.deepEqual(preservedParent, invalidParent);
    assert.equal(scalar(db, 'SELECT product_id FROM units WHERE id=101'), null);
    assert.ok(result.unresolvedRelationships.some(item => item.reason === 'mapped-parent-not-operational'));
    assert.equal(rowsFor(db, 'PRAGMA foreign_key_check').length, 0);
  } finally { db.close(); }
});

test('R4.9 retains duplicate source IDs and does not guess which duplicate a child relationship references', async () => {
  const db = createDb();
  try {
    const input = payload({
      products: [{ id: 50, name: 'duplicate one' }, { id: 50, name: 'duplicate two' }],
      units: [{ id: 51, productId: 50, chassis: 'AMBIGUOUS-CHILD' }]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.preservedRawRecords, 3);
    assert.equal(result.importedOperationalRecords, 3, 'optional ambiguous FK is projected NULL, records remain operational');
    assert.equal(result.preservedOnlyRecords, 0);
    assert.ok(result.remappedRecords >= 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM products WHERE imported_from_json=1')), 2);
    const sourceProducts = rowsFor(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='products' ORDER BY source_ordinal").map(row => JSON.parse(row.record_json));
    assert.deepEqual(sourceProducts.map(row => row.id), [50, 50]);
    const rawUnit = JSON.parse(String(scalar(db, "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='units'")));
    assert.equal(rawUnit.productId, 50);
    assert.equal(scalar(db, 'SELECT product_id FROM units WHERE id=51'), null);
    assert.ok(result.unresolvedRelationships.some(item => item.reason === 'ambiguous-duplicate-source-id'));
  } finally { db.close(); }
});

test('R4.9 source-hash idempotency prevents duplicate raw and operational rows', async () => {
  const db = createDb();
  try {
    const input = payload({ customers: [{ id: 77, name: 'Only one copy' }], legacy: [{ id: 3, keep: true }] });
    const first = await importJsonBackupBatched(db, input, validateDomainRecord);
    const second = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(first.preservedRawRecords, 2);
    assert.equal(second.alreadyImported, true);
    assert.equal(second.preservedRawRecords, 2);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM bakry_import_preserved_records')), 2);
    assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM customers WHERE display_name='Only one copy'")), 1);
  } finally { db.close(); }
});

test('R4.9 backfills raw source retention for a file already imported by the previous R4.8 schema', async () => {
  const db = createDb();
  try {
    const input = payload({ customers: [{ id: 77, name: 'Existing R48 import' }] });
    db.exec({
      sql: `INSERT INTO customers(id,payload_json,display_name,imported_from_json) VALUES(77,?, 'Existing R48 import',1)`,
      bind: [JSON.stringify({ id: 77, name: 'Existing R48 import' })]
    });
    db.exec({
      sql: `INSERT INTO bakry_json_import_history
        (import_id,source_sha256,source_file_name,imported_at,source_record_count,imported_record_count,table_counts_json,remapped_ids_json,unresolved_relationships_json)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      bind: ['old-import', input.sourceSha256, 'fixture.json', new Date().toISOString(), 1, 1,
        JSON.stringify({ customers: 1 }), '{}', '[]']
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.alreadyImported, true);
    assert.equal(result.backfilledSourceRetention, true);
    assert.equal(result.preservedRawRecords, 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers WHERE imported_from_json=1')), 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM bakry_import_preserved_records')), 1);
  } finally { db.close(); }
});

test('R4.9 isolates row-level SQLite constraint failures and repairs children without dropping source records', async () => {
  const db = createDb();
  try {
    // Simulate a real target-schema uniqueness rule that is stricter than the
    // source JSON mapping. Batch insert must retry rows individually.
    db.exec("CREATE UNIQUE INDEX test_import_product_name_unique ON products(product_name) WHERE imported_from_json=1");
    const input = sourcePayload([
      { sourceName: 'customers', targetStore: 'customers', records: [{ id: 1, name: 'عميل مستقل' }] },
      { sourceName: 'products', targetStore: 'products', records: [
        { id: 10, name: 'متكرر' },
        { id: 11, name: 'متكرر' }
      ] },
      { sourceName: 'units', targetStore: 'units', records: [
        { id: 12, productId: 11, chassis: 'CHILD-OF-REJECTED-PRODUCT' }
      ] }
    ]);
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.sourceRecordCount, 4);
    assert.equal(result.preservedRawRecords, 4);
    assert.equal(result.skippedRecords, 0);
    assert.equal(result.importedOperationalRecords, 2);
    assert.equal(result.preservedOnlyRecords, 2);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM customers WHERE imported_from_json=1')), 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM products WHERE imported_from_json=1')), 1);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM units WHERE imported_from_json=1')), 0);
    const failedProduct = JSON.parse(String(scalar(db,
      "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='products' AND source_ordinal=1")));
    const failedChild = JSON.parse(String(scalar(db,
      "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='units'")));
    assert.equal(failedProduct.id, 11);
    assert.equal(failedProduct.name, 'متكرر');
    assert.equal(failedChild.productId, 11, 'raw foreign key remains exactly as supplied');
    assert.match(String(scalar(db,
      "SELECT reason FROM bakry_import_preserved_records WHERE source_store='products' AND source_ordinal=1")), /sqlite-constraint/);
    assert.match(String(scalar(db,
      "SELECT reason FROM bakry_import_preserved_records WHERE source_store='units'")), /foreign-key-integrity/);
    assert.equal(rowsFor(db, 'PRAGMA foreign_key_check').length, 0);
    assert.equal(String(scalar(db, 'PRAGMA integrity_check')), 'ok');
  } finally { db.close(); }
});

test('R4.9 recovers multiple foreign-key violations for one imported row exactly once', async () => {
  const db = createDb();
  try {
    db.exec(`CREATE TRIGGER corrupt_two_unit_relations AFTER INSERT ON units
      WHEN NEW.imported_from_json=1 BEGIN
        UPDATE units SET product_id=987654, supplier_id=987655 WHERE id=NEW.id;
      END;`);
    const sourceUnit = { id: 23, productId: 21, supplierId: 22, chassis: 'TWO-BROKEN-RELATIONS' };
    const input = payload({
      products: [{ id: 21, name: 'Product parent' }],
      suppliers: [{ id: 22, name: 'Supplier parent' }],
      units: [sourceUnit]
    });
    const result = await importJsonBackupBatched(db, input, validateDomainRecord);
    assert.equal(result.preservedRawRecords, 3);
    assert.equal(result.importedOperationalRecords, 2);
    assert.equal(result.preservedOnlyRecords, 1);
    assert.equal(result.skippedRecords, 0);
    assert.equal(Number(scalar(db, 'SELECT COUNT(*) FROM units WHERE imported_from_json=1')), 0);
    const rawUnit = JSON.parse(String(scalar(db,
      "SELECT record_json FROM bakry_import_preserved_records WHERE source_store='units'")));
    assert.deepEqual(rawUnit, sourceUnit);
    assert.equal(rowsFor(db, 'PRAGMA foreign_key_check').length, 0);
    assert.equal(String(scalar(db, 'PRAGMA integrity_check')), 'ok');
  } finally { db.close(); }
});

test('V9.4.13 R5.7 updater checks for releases only after an explicit user request', () => {
  const updater = read('js/platform/release-updater.js');
  const stableWorker = read('sw.js');
  const registration = read('js/platform/service-worker-registration.js');
  assert.match(updater, /options\.manual !== true/);
  assert.match(updater, /Desktop opens a local release-information panel only/);
  assert.doesNotMatch(updater, /new Worker\(|scheduleBackgroundCheck|BACKGROUND_KEY|addEventListener\('online'/);
  assert.match(updater, /await registration\.update\(\)/);
  assert.doesNotMatch(updater.slice(updater.indexOf('function init()')), /registration\.update/);
  assert.match(registration, /if\(existing && existing\.active && hasExpectedWorker\(existing\)\)/);
  assert.ok(registration.indexOf('return existing;') < registration.indexOf('await preflight(scriptURL)'));
  assert.match(stableWorker, /X-Bakry-Manual-Release-Check/);
  assert.doesNotMatch(stableWorker, /X-Bakry-Background-Release-Check/);
  const releaseFetch = stableWorker.slice(stableWorker.indexOf('const releaseManifestPath'));
  assert.match(releaseFetch, /request\.headers\.get\('X-Bakry-Manual-Release-Check'\) === '1'/);
  assert.doesNotMatch(releaseFetch, /fetch\(request\)/);
  assert.doesNotMatch(stableWorker, /try \{ return await fetch\(request\); \}/);
});

test('V9.4.13 R5.7 central app and invoice version, runtime cache, schema migration and release manifest agree', () => {
  const release = JSON.parse(read('release.json'));
  const central = read('js/core/app-release.js');
  const invoice = read('js/modules/sales.js');
  const html = read('index.html');
  const manifest = JSON.parse(read('manifest.webmanifest'));
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const schemaManifest = JSON.parse(read('database/sqlite/schema-migrations.json'));
  assert.equal(release.version, '9.4.13');
  assert.equal(release.displayVersion, 'V9.4.13');
  assert.equal(release.release, 'R5.7');
  assert.equal(release.workerBuild, '9.4.13-r57');
  assert.equal(release.workerProtocol, 13);
  assert.equal(release.cacheName, 'bakry-erp-local-v9413-r57');
  assert.equal(release.sqliteRuntimeCache, 'bakry-sqlite-runtime-3.55.0-r57');
  assert.equal(release.schemaVersion, 8);
  assert.equal(release.invoiceVersion, 'V9.4.13');
  assert.match(central, /RELEASE_VERSION = 'V9\.4\.13'/);
  assert.equal((invoice.match(/window\.BakryAppRelease\?\.version/g) || []).length, 2);
  assert.match(html, /bakry-app-version" content="9\.4\.13"/);
  assert.match(bridge, /VERSION = '9\.4\.13-r57'/);
  assert.match(worker, /bakry-sqlite-runtime-3\.55\.0-r57/);
  assert.equal(schemaManifest.latestVersion, 8);
  assert.equal(manifest.display, 'standalone');
  assert.equal(release.assets.resources.length, release.assets.resourceCount);
  const assetUrls = new Set(release.assets.resources.map(entry => entry.url));
  for (const workerImport of ['sqlite-storage-engine.js','sqlite-stage3g-probe-records.js','sqlite-browser-vfs-adapter.js','sqlite-stage-b52-stability-probe.js','sqlite-json-import-core.js','sqlite-json-merge-import.js']) {
    assert.ok(assetUrls.has(`./js/data/${workerImport}?v=9.4.13-r57`), `missing versioned Dedicated Worker import: ${workerImport}`);
  }
  for (const schemaAsset of ['schema-migrations.json','schema-v1.sql','schema-v2.sql','schema-v3.sql','schema-v4.sql','schema-v5.sql','schema-v6.sql','schema-v7.sql','schema-v8.sql','license-schema-v1.sql']) {
    assert.ok(assetUrls.has(`./database/sqlite/${schemaAsset}?v=9.4.13-r57`), `missing versioned SQLite schema asset: ${schemaAsset}`);
  }
  for (const entry of release.assets.resources) {
    assert.notEqual(entry.url, './sw.js');
    assert.notEqual(entry.url, './release.json');
    const rel = entry.url.slice(2).split('?', 1)[0];
    const bytes = fs.readFileSync(path.join(root, rel));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, entry.url);
  }
});

test('R4.9 future pages still have an additive, modular SQLite page-registration contract', () => {
  const contract = read('docs/development/SQLITE_ADDON_PAGE_CONTRACT_AR.md');
  assert.match(contract, /كوحدة مستقلة/);
  assert.match(contract, /BakrySQLitePageDataRouter/);
  assert.match(contract, /BakrySQLiteBridge/);
  assert.match(contract, /لا يجوز فتح قاعدة أعمال ثانية/);
});


test('R5.7 Windows release panel is local information only and cannot call GitHub update checks', () => {
  const updater = read('js/platform/release-updater.js');
  const central = read('js/core/app-release.js');
  assert.match(updater, /function isDesktopInfoOnly\(\).*BakryDesktopRuntime\?\.isDesktop === true/);
  assert.match(updater, /if \(isDesktopInfoOnly\(\)\) return null/);
  const desktopBranch = updater.slice(updater.indexOf('if (isDesktopInfoOnly()) {'), updater.indexOf('modal.innerHTML = `', updater.indexOf('if (isDesktopInfoOnly()) {')));
  assert.doesNotMatch(desktopBranch, /data-check-button|data-update-button|fetchManifestManually/);
  assert.match(central, /notes: \[/);
  assert.match(central, /دون فحص GitHub أو تحديث تلقائي/);
});
