import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SQLITE_ENGINE_VERSION, initializeSchema, executeOperations, commitBatch,
  clearOperationalData, acknowledgeOutboxBatch, mutateMetaLease, snapshot,
  hasStore, hasIndex, assertDatabaseName
} from '../../js/data/sqlite-storage-engine.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const schema = fs.readFileSync(path.join(root, 'database/sqlite/schema-v1.sql'), 'utf8');
const domainSchema = fs.readFileSync(path.join(root, 'database/sqlite/schema-v2.sql'), 'utf8');
const migrations = [{ version: 2, name: 'bakry-domain-schema-v2', sql: domainSchema }];
let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch (_) {}
const skipWithoutNativeSqlite = !DatabaseSync;

function createO1Facade() {
  const native = new DatabaseSync(':memory:');
  return {
    native,
    exec(config) {
      const { sql, bind, rowMode, resultRows } = typeof config === 'string' ? { sql: config } : config;
      if (resultRows) {
        const rows = native.prepare(sql).all(...(bind || []));
        resultRows.push(...rows.map(row => rowMode === 'object' ? { ...row } : Object.values(row)));
        return;
      }
      if (!bind && /;\s*\S/.test(sql)) return native.exec(sql);
      const statement = native.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...(bind || []));
      return statement.run(...(bind || []));
    },
    close() { native.close(); }
  };
}

function setup() {
  const db = createO1Facade();
  const result = initializeSchema(db, schema, migrations);
  assert.equal(result.integrityCheck, 'ok');
  assert.equal(result.schemaVersion, 2);
  return db;
}

test('SQLite storage engine v2 initializes the relational domain schema safely', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  assert.equal(SQLITE_ENGINE_VERSION, '1.0.0');
  const versionRows = [];
  db.exec({ sql: 'PRAGMA user_version', rowMode: 'object', resultRows: versionRows });
  assert.equal(Number(versionRows[0].user_version), 2);
  assert.equal(hasStore(db, 'purchases'), true);
  assert.equal(hasStore(db, 'purchase_items'), true);
  assert.equal(hasStore(db, 'sale_guarantors'), true);
  assert.equal(hasStore(db, 'unknown_dynamic_store'), false);
  assert.equal(hasIndex(db, 'sales', 'byCustomerId'), true);
  assert.equal(hasIndex(db, 'outgoing_records', 'byOutgoingNumber'), true);
  const integrityRows = [];
  db.exec({ sql: 'PRAGMA integrity_check', rowMode: 'object', resultRows: integrityRows });
  assert.equal(integrityRows[0].integrity_check, 'ok');
  assert.equal(hasStore('customers'), true);
  assert.equal(hasStore('file_handles'), true);
  assert.equal(hasStore('unknown'), false);
  assert.equal(hasIndex('installments', 'bySaleId'), true);
  assert.equal(hasIndex('sales', 'bySaleId'), false);
  assert.equal(assertDatabaseName('bakry_erp_stage3c_probe.sqlite'), 'bakry_erp_stage3c_probe.sqlite');
  assert.equal(assertDatabaseName('bakry_erp_stage3f_dedicated_worker_probe.sqlite'), 'bakry_erp_stage3f_dedicated_worker_probe.sqlite');
  assert.equal(assertDatabaseName('bakry_erp_stage3g_multitab_probe.sqlite'), 'bakry_erp_stage3g_multitab_probe.sqlite');
  assert.equal(assertDatabaseName('bakry_erp_clean_local_v1.sqlite'), 'bakry_erp_clean_local_v1.sqlite');
  assert.throws(() => assertDatabaseName('bakry_erp_live.sqlite'), /قاعدة اختبار معزولة/);
  assert.throws(() => assertDatabaseName('../not-bakry.sqlite'), /اسم قاعدة SQLite/);
  const stores = [];
  db.exec({ sql: "SELECT COUNT(*) AS count FROM bakry_sqlite_store_registry WHERE store_kind='record' AND status='active'", rowMode: 'object', resultRows: stores });
  assert.equal(Number(stores[0].count), 19);
  db.close();
});

test('SQLite storage engine supports typed CRUD, index reads, and snapshots', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  const [id1, id2] = executeOperations(db, [
    { store: 'customers', method: 'add', value: { name: 'أحمد', _cloudUuid: 'cust-1' } },
    { store: 'customers', method: 'add', value: { name: 'محمد' } }
  ]);
  assert.equal(id1, 1);
  assert.equal(id2, 2);
  assert.deepEqual(executeOperations(db, [{ store: 'customers', method: 'get', key: 1 }])[0], { name: 'أحمد', _cloudUuid: 'cust-1', id: 1 });
  executeOperations(db, [{ store: 'customers', method: 'put', value: { id: 1, name: 'أحمد محدث', _cloudUuid: 'cust-1', _cloudRevision: 2 } }]);
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'count' }])[0], 2);
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'getAll', query: { __bakryKeyRange: true, lower: 1, upper: 1 } }])[0].length, 1);
  executeOperations(db, [
    { store: 'installments', method: 'put', value: { id: 10, saleId: 7, status: 'paid' } },
    { store: 'installments', method: 'put', value: { id: 11, saleId: 7, status: 'due' } },
    { store: 'installments', method: 'put', value: { id: 12, saleId: 8, status: 'due' } }
  ]);
  assert.equal(executeOperations(db, [{ store: 'installments', method: 'countByIndex', indexName: 'bySaleId', query: 7 }])[0], 2);
  assert.equal(executeOperations(db, [{ store: 'installments', method: 'getByIndex', indexName: 'byStatus', query: 'paid' }])[0].id, 10);
  const shot = snapshot(db, ['customers', 'installments']);
  assert.equal(shot.customers.length, 2);
  assert.equal(shot.installments.length, 3);
  db.close();
});

test('SQLite v2 relational columns and newly registered stores are queryable by allowlisted indexes', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  executeOperations(db, [
    { store: 'customers', method: 'put', value: { id: 100, name: 'عميل قاعدة الاختبار' } },
    { store: 'sales', method: 'put', value: { id: 200, invoiceNo: 'INV-200' } },
    { store: 'purchases', method: 'put', value: { id: 300, purchaseNumber: 'PUR-300' } }
  ]);
  db.exec({ sql: 'UPDATE sales SET customer_id=? WHERE id=?', bind: [100, 200] });
  assert.equal(executeOperations(db, [{ store: 'sales', method: 'getByIndex', indexName: 'byCustomerId', query: 100 }])[0].id, 200);
  assert.equal(executeOperations(db, [{ store: 'purchases', method: 'get', key: 300 }])[0].purchaseNumber, 'PUR-300');
  assert.throws(() => db.exec({ sql: 'UPDATE sales SET customer_id=? WHERE id=?', bind: [9999, 200] }), /FOREIGN KEY constraint failed/);
  const foreignKeys = [];
  db.exec({ sql: 'PRAGMA foreign_key_check', rowMode: 'object', resultRows: foreignKeys });
  assert.equal(foreignKeys.length, 0);
  db.close();
});

test('SQLite engine accepts a future extension store and index from the registries without changing engine code', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  db.exec(`
    CREATE TABLE vehicle_service (
      id INTEGER PRIMARY KEY NOT NULL CHECK(id > 0),
      cloud_uuid TEXT,
      cloud_revision INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      status TEXT
    );
    CREATE INDEX idx_vehicle_service_status ON vehicle_service(status);
    INSERT INTO bakry_sqlite_store_registry(store_name,store_kind,owner_module,schema_version,payload_column)
      VALUES('vehicle_service','record','vehicle-service',3,'payload_json');
    INSERT INTO bakry_sqlite_index_registry(store_name,index_name,index_kind,field_path,sql_column,sql_index_name)
      VALUES('vehicle_service','byStatus','column',NULL,'status','idx_vehicle_service_status');
  `);
  assert.equal(hasStore(db, 'vehicle_service'), true);
  assert.equal(hasIndex(db, 'vehicle_service', 'byStatus'), true);
  executeOperations(db, [{ store: 'vehicle_service', method: 'put', value: { id: 701, name: 'صيانة تجريبية' } }]);
  db.exec({ sql: 'UPDATE vehicle_service SET status=? WHERE id=?', bind: ['open', 701] });
  assert.equal(executeOperations(db, [{ store: 'vehicle_service', method: 'getByIndex', indexName: 'byStatus', query: 'open' }])[0].id, 701);
  db.close();
});

test('SQLite storage engine rolls an entire multi-operation write back on failure', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  assert.throws(() => executeOperations(db, [
    { store: 'customers', method: 'put', value: { id: 50, name: 'يجب التراجع' } },
    { store: 'customers', method: 'add', value: { id: 50, name: 'تعارض متعمد' } }
  ]), /UNIQUE|constraint/i);
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'count' }])[0], 0);
  db.close();
});

test('SQLite commitBatch atomically saves business records and coalesced outbox rows', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  const sale = { id: 7, _cloudUuid: 'sale-u7', total: 12000, _cloudRevision: 2 };
  const installment = { id: 71, saleId: 7, _cloudUuid: 'inst-u71', amount: 1000, _cloudRevision: 1 };
  const result = commitBatch(db, {
    writes: [
      { store: 'sales', method: 'put', value: sale },
      { store: 'installments', method: 'put', value: installment }
    ],
    outbox: {
      owner: { tenant_id: 'tenant-a', device_id: 'device-a', device_mode: 'primary' },
      changes: [
        { store: 'sales', row: sale, action: 'put', operationUuid: 'op-sale' },
        { store: 'installments', row: installment, action: 'put', operationUuid: 'op-inst' }
      ],
      now: '2026-12-04T00:00:00.000Z'
    }
  });
  assert.deepEqual(result, { writes: 2, outbox: 2 });
  const queue = executeOperations(db, [{ store: 'cloud_outbox', method: 'getAll' }])[0];
  assert.equal(queue.length, 2);
  assert.equal(queue.find(row => row.record_uuid === 'sale-u7').record_data.total, 12000);
  assert.equal(queue.find(row => row.record_uuid === 'inst-u71').base_revision, 1);
  const updated = { ...sale, total: 13000 };
  commitBatch(db, {
    writes: [{ store: 'sales', method: 'put', value: updated }],
    outbox: {
      owner: { tenant_id: 'tenant-a', device_id: 'device-a', device_mode: 'primary' },
      changes: [{ store: 'sales', row: updated, action: 'put', operationUuid: 'op-sale-new' }],
      now: '2026-12-04T01:00:00.000Z'
    }
  });
  const coalesced = executeOperations(db, [{ store: 'cloud_outbox', method: 'getAll' }])[0];
  assert.equal(coalesced.length, 2);
  assert.equal(coalesced.find(row => row.record_uuid === 'sale-u7').operation_uuid, 'op-sale');
  assert.equal(coalesced.find(row => row.record_uuid === 'sale-u7').record_data.total, 13000);
  db.close();
});

test('SQLite clear, outbox acknowledgement, and metadata leases preserve owner and identity rules', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  executeOperations(db, [
    { store: 'customers', method: 'put', value: { id: 1, name: 'Current', _cloudUuid: 'uuid-current', _cloudRevision: 1 } },
    { store: 'customers', method: 'put', value: { id: 2, name: 'Other', _cloudUuid: 'uuid-other', _cloudRevision: 1 } },
    { store: 'cloud_outbox', method: 'put', value: { operation_uuid: 'ack-1', store_name: 'customers', created_at: '2026-12-01' } },
    { store: 'cloud_outbox', method: 'put', value: { operation_uuid: 'ack-2', store_name: 'branches', created_at: '2026-12-01' } },
    { store: 'cloud_meta', method: 'put', value: { key: 'tenant_partition_id', value: 'tenant-a' } },
    { store: 'cloud_meta', method: 'put', value: { key: 'unrelated', value: 'remove' } }
  ]);
  const ack = acknowledgeOutboxBatch(db, [
    { operation_uuid: 'ack-1', action: 'put', store_name: 'customers', record_uuid: 'uuid-current', record_data: { id: 1 }, base_revision: 3 }
  ], { conflict: 'none' });
  assert.equal(ack.acknowledged, 1);
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'get', key: 1 }])[0]._cloudRevision, 4);
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'get', key: 2 }])[0]._cloudRevision, 1);
  assert.equal(mutateMetaLease(db, 'cloud_meta', 'lease-key', 'owner-a', { mode: 'acquire', now: 100, expiresAt: 200 }), true);
  assert.equal(mutateMetaLease(db, 'cloud_meta', 'lease-key', 'owner-b', { mode: 'acquire', now: 150, expiresAt: 250 }), false);
  assert.equal(mutateMetaLease(db, 'cloud_meta', 'lease-key', 'owner-a', { mode: 'renew', expiresAt: 300 }), true);
  assert.equal(mutateMetaLease(db, 'cloud_meta', 'lease-key', 'owner-b', { mode: 'release' }), false);
  assert.equal(mutateMetaLease(db, 'cloud_meta', 'lease-key', 'owner-a', { mode: 'release' }), true);
  clearOperationalData(db, {
    storesToClear: ['customers'], preserveOutboxStoreNames: ['branches'],
    preserveMetaKeys: ['tenant_partition_id'], metaUpdates: [{ key: 'cloud_data_generation', value: '2' }]
  });
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'count' }])[0], 0);
  assert.equal(executeOperations(db, [{ store: 'cloud_outbox', method: 'count' }])[0], 1);
  const meta = executeOperations(db, [{ store: 'cloud_meta', method: 'getAll' }])[0];
  assert.equal(meta.find(row => row.key === 'tenant_partition_id').value, 'tenant-a');
  assert.equal(meta.find(row => row.key === 'cloud_data_generation').value, '2');
  assert.equal(meta.some(row => row.key === 'unrelated'), false);
  db.close();
});

test('SQLite local preference mapping does not move FileSystemDirectoryHandle objects or secrets', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  const prefKey = 'local-pref:backup-mode';
  executeOperations(db, [{ store: 'file_handles', method: 'put', value: { key: prefKey, value: 'manual' } }]);
  assert.deepEqual(executeOperations(db, [{ store: 'file_handles', method: 'get', key: prefKey }])[0], { key: prefKey, value: 'manual' });
  assert.throws(() => executeOperations(db, [{ store: 'file_handles', method: 'put', value: { key: 'backup-directory', handle: {} } }]), /FileSystemDirectoryHandle/);
  assert.throws(() => executeOperations(db, [{ store: 'cloud_meta', method: 'put', value: { key: 'cloud_refresh_token', value: 'do-not-store' } }]), /منع نقل المفتاح الحساس/);
  db.close();
});

test('SQLite schema initialization refuses a newer database version without downgrading it', { skip: skipWithoutNativeSqlite }, () => {
  const db = createO1Facade();
  db.exec('PRAGMA user_version = 3');
  assert.throws(() => initializeSchema(db, schema, migrations), /أحدث.*أوقفنا الفتح/);
  const rows = [];
  db.exec({ sql: 'PRAGMA user_version', rowMode: 'object', resultRows: rows });
  assert.equal(Number(rows[0].user_version), 3);
  db.close();
});

test('SQLite add preserves insert-only duplicate-key behavior and validates limits', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  executeOperations(db, [{ store: 'customers', method: 'add', value: { id: 21, name: 'الأصلي' } }]);
  assert.throws(() => executeOperations(db, [{ store: 'customers', method: 'add', value: { id: 21, name: 'لا يستبدل' } }]), /UNIQUE|constraint/i);
  assert.equal(executeOperations(db, [{ store: 'customers', method: 'get', key: 21 }])[0].name, 'الأصلي');
  assert.throws(() => executeOperations(db, [{ store: 'customers', method: 'getAll', count: -1 }]), /حد نتائج/);
  assert.throws(() => executeOperations(db, [{ store: 'installments', method: 'getAllByIndex', indexName: 'bySaleId', query: 1, count: -1 }]), /حد نتائج/);
  db.close();
});

test('SQLite local preference reads return only JSON preferences and keep handle vault separate', { skip: skipWithoutNativeSqlite }, () => {
  const db = setup();
  executeOperations(db, [
    { store: 'file_handles', method: 'put', value: { key: 'local-pref:theme', value: 'light' } },
    { store: 'file_handles', method: 'put', value: { key: 'local-pref:branch', value: 'main' } }
  ]);
  assert.equal(executeOperations(db, [{ store: 'file_handles', method: 'count' }])[0], 2);
  assert.deepEqual(executeOperations(db, [{ store: 'file_handles', method: 'getAll' }])[0], [
    { key: 'local-pref:branch', value: 'main' },
    { key: 'local-pref:theme', value: 'light' }
  ]);
  db.close();
});
