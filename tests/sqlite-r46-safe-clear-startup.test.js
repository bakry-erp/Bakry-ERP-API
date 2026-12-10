import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema, clearOperationalData } from '../../js/data/sqlite-storage-engine.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

function createDb() {
  const native = new DatabaseSync(':memory:');
  const db = {
    native,
    exec(config) {
      const { sql, bind, rowMode, resultRows } = typeof config === 'string' ? { sql: config } : config;
      if (resultRows) {
        const rows = native.prepare(sql).all(...(bind || []));
        resultRows.push(...rows.map(row => rowMode === 'object' ? { ...row } : Object.values(row)));
        return;
      }
      if (bind === undefined && /;\s*\S/.test(sql)) return native.exec(sql);
      const statement = native.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...(bind || []));
      return statement.run(...(bind || []));
    },
    close() { native.close(); }
  };
  const schema = read('database/sqlite/schema-v1.sql');
  const domainSchema = read('database/sqlite/schema-v2.sql');
  const result = initializeSchema(db, schema, [{ version: 2, name: 'bakry-domain-schema-v2', sql: domainSchema }]);
  assert.equal(result.integrityCheck, 'ok');
  native.exec('PRAGMA foreign_keys = ON');
  return db;
}

function count(db, table) {
  const rows = [];
  db.exec({ sql: `SELECT COUNT(*) AS n FROM ${table}`, rowMode: 'object', resultRows: rows });
  return Number(rows[0].n);
}

test('R4.6 safe clear deletes relational records child-first and preserves branch/admin/audit identity', () => {
  const db = createDb();
  try {
    db.exec(`
      INSERT INTO customers(id,payload_json) VALUES(1,'{}');
      INSERT INTO guarantors(id,payload_json) VALUES(1,'{}');
      INSERT INTO suppliers(id,payload_json) VALUES(1,'{}');
      INSERT INTO branches(id,payload_json) VALUES(1,'{}');
      INSERT INTO products(id,payload_json,supplier_id) VALUES(1,'{}',1);
      INSERT INTO units(id,payload_json,product_id,supplier_id,branch_id) VALUES(1,'{}',1,1,1);
      INSERT INTO sales(id,payload_json,customer_id,unit_id,branch_id) VALUES(1,'{}',1,1,1);
      INSERT INTO installments(id,payload_json,sale_id,customer_id) VALUES(1,'{}',1,1);
      INSERT INTO purchases(id,payload_json,supplier_id,branch_id) VALUES(1,'{}',1,1);
      INSERT INTO purchase_items(id,payload_json,purchase_id,product_id,unit_id) VALUES(1,'{}',1,1,1);
      INSERT INTO supplier_dues(id,payload_json,supplier_id,purchase_id) VALUES(1,'{}',1,1);
      INSERT INTO transactions(id,payload_json,sale_id,installment_id,supplier_due_id,unit_id,purchase_id,branch_id) VALUES(1,'{}',1,1,1,1,1,1);
      INSERT INTO sale_guarantors(id,payload_json,sale_id,customer_id,guarantor_id,slot_number,display_name) VALUES(1,'{}',1,1,1,1,'A');
      INSERT INTO collection_notes(id,payload_json,sale_id,installment_id,customer_id) VALUES(1,'{}',1,1,1);
      INSERT INTO traffic(id,payload_json,sale_id,unit_id,branch_id) VALUES(1,'{}',1,1,1);
      INSERT INTO audit_logs(id,payload_json) VALUES(1,'{}');
      INSERT INTO defaults(id,payload_json) VALUES(1,'{}');
      INSERT INTO notifications(id,payload_json) VALUES(1,'{}');
      INSERT INTO outgoing_records(id,payload_json) VALUES(1,'{}');
      INSERT INTO bakry_cloud_meta(key,value_json) VALUES('tenant_partition_id','"tenant-x"');
      INSERT INTO bakry_cloud_meta(key,value_json) VALUES('cloud_tenant_id','"tenant-x"');
      INSERT INTO bakry_cloud_meta(key,value_json) VALUES('throwaway','"remove-me"');
      INSERT INTO bakry_cloud_outbox(operation_uuid,store_name,payload_json) VALUES('op-customer','customers','{"operation_uuid":"op-customer","store_name":"customers"}');
      INSERT INTO bakry_cloud_outbox(operation_uuid,store_name,payload_json) VALUES('op-branch','branches','{"operation_uuid":"op-branch","store_name":"branches"}');
    `);

    const beforeCheck = [];
    db.exec({ sql: 'PRAGMA foreign_key_check', rowMode: 'object', resultRows: beforeCheck });
    assert.equal(beforeCheck.length, 0, 'fixture starts with valid foreign keys');

    const clearStores = [
      'customers','guarantors','suppliers','products','units','sales','installments','transactions',
      'supplier_dues','traffic','notifications','collection_notes','outgoing_records','purchases',
      'purchase_items','sale_guarantors'
    ];
    assert.equal(clearOperationalData(db, {
      storesToClear: clearStores,
      preserveOutboxStoreNames: ['audit_logs','branches','defaults'],
      preserveMetaKeys: ['tenant_partition_id','cloud_tenant_id']
    }), true);

    for (const table of clearStores) assert.equal(count(db, table), 0, `${table} should be empty`);
    assert.equal(count(db, 'audit_logs'), 1, 'audit history remains');
    assert.equal(count(db, 'branches'), 1, 'branch identity remains');
    assert.equal(count(db, 'defaults'), 1, 'local defaults remain');
    assert.equal(count(db, 'bakry_cloud_outbox'), 1, 'only preserved branch outbox remains');
    assert.equal(count(db, 'bakry_cloud_meta'), 2, 'tenant identity metadata remains');
    const afterCheck = [];
    db.exec({ sql: 'PRAGMA foreign_key_check', rowMode: 'object', resultRows: afterCheck });
    assert.equal(afterCheck.length, 0, 'no foreign-key violations after clear');
  } finally { db.close(); }
});

test('R4.6 clear rolls back every earlier child deletion if a later delete is rejected', () => {
  const db = createDb();
  try {
    db.exec(`
      INSERT INTO customers(id,payload_json) VALUES(1,'{}');
      INSERT INTO sales(id,payload_json,customer_id) VALUES(1,'{}',1);
      INSERT INTO transactions(id,payload_json,sale_id) VALUES(1,'{}',1);
      CREATE TRIGGER reject_sales_clear BEFORE DELETE ON sales
      BEGIN SELECT RAISE(ABORT, 'injected clear interruption'); END;
    `);
    assert.throws(() => clearOperationalData(db, {
      storesToClear: ['customers','sales','transactions'],
      preserveOutboxStoreNames: [],
      preserveMetaKeys: []
    }), /injected clear interruption/);
    assert.equal(count(db, 'customers'), 1);
    assert.equal(count(db, 'sales'), 1);
    assert.equal(count(db, 'transactions'), 1);
    const afterCheck = [];
    db.exec({ sql: 'PRAGMA foreign_key_check', rowMode: 'object', resultRows: afterCheck });
    assert.equal(afterCheck.length, 0, 'rollback restores every relationship');
  } finally { db.close(); }
});

test('R4.6 startup waits for the SQLite bridge lifecycle instead of a short page-level race', () => {
  const startup = read('js/core/app-startup.js');
  const html = read('index.html');
  assert.match(startup, /await MotoDB\.ensureReady\(\)/);
  assert.doesNotMatch(startup, /Promise\.race\s*\(/);
  assert.doesNotMatch(startup, /18000/);
  assert.match(startup, /transientOwnerErrors/);
  assert.doesNotMatch(startup, /login-retry-local-db|retryButton/);
  assert.doesNotMatch(html, /id="login-retry-local-db"/);
  assert.match(html, /id="login-hint"[^>]*role="alert"/);
});

test('R4.6 operational clear does not access the independent local subscription database', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const records = read('js/data/moto-db-records.js');
  const settings = read('js/modules/settings.js');
  assert.match(worker, /LICENSE_DATABASE_NAME\s*=\s*['"]bakry_local_licenses_v1\.sqlite['"]/);
  assert.match(records, /async clearAll\(options\s*=\s*\{\}\)/);
  assert.match(records, /clearOperationalData\(/);
  assert.doesNotMatch(records.slice(records.indexOf('async clearAll(options'), records.indexOf('async clearVerifiedTenantPartition')), /LICENSE_DATABASE_NAME|license_activations|license_runtime_state/);
  assert.match(records, /protectedStores = new Set\(\['audit_logs', 'branches', 'defaults'\]\)/);
  assert.match(settings, /الحفاظ على سجلات النظام والاشتراك/);
  assert.match(settings, /نسخة SQLite الأصلية والتحقق منها/);
  assert.match(settings, /نسخة JSON كاملة والتحقق من جميع السجلات/);
  const sqliteBackupAt = settings.indexOf('createVerifiedSnapshot({ databaseName: MotoDB.dbName');
  const jsonBackupAt = settings.indexOf('BakryLocalBackupEngine.createVerifiedSnapshot');
  const savedJsonAt = settings.indexOf('if (!jsonSaved) throw');
  const clearAt = settings.indexOf("await MotoDB.clearAll({ reason: 'administrator-local-clear' })");
  assert.ok(sqliteBackupAt >= 0 && jsonBackupAt > sqliteBackupAt && savedJsonAt > jsonBackupAt && clearAt > savedJsonAt,
    'both verified backups and the external JSON save must complete before clearing starts');
});
