import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SQLITE_ENGINE_VERSION, initializeSchema, executeOperations, commitBatch,
  clearOperationalData, acknowledgeOutboxBatch, mutateMetaLease, snapshot,
  hasStore, hasIndex, assertDatabaseName, validateDomainRecord, inspectDeletePolicy
} from '../../js/data/sqlite-storage-engine.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const schema = fs.readFileSync(path.join(root, 'database/sqlite/schema-v1.sql'), 'utf8');
const domainSchema = fs.readFileSync(path.join(root, 'database/sqlite/schema-v2.sql'), 'utf8');
const typedSchema = fs.readFileSync(path.join(root, 'database/sqlite/schema-v3.sql'), 'utf8');
const migrations = [{ version: 2, name: 'bakry-domain-schema-v2', sql: domainSchema }];
const typedMigrations = [...migrations, { version: 3, name: 'typed-repository-contracts-v3', sql: typedSchema }];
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

function setupTyped() {
  const db = createO1Facade();
  const result = initializeSchema(db, schema, typedMigrations);
  assert.equal(result.integrityCheck, 'ok');
  assert.equal(result.schemaVersion, 3);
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

test('SQLite invoice financial cascade selectively deletes only dependents verified inside the same transaction', { skip: skipWithoutNativeSqlite }, () => {
  const db = setupTyped();
  const saleId = 61001;
  const installmentId = 61002;
  executeOperations(db, [
    { store: 'sales', method: 'put', value: { id: saleId, invoiceNo: 'INV-SAFE-61001' } },
    { store: 'installments', method: 'put', value: { id: installmentId, saleId, installmentNumber: 1, amount: 1000 } },
    { store: 'collection_notes', method: 'put', value: { id: 61003, saleId, installmentId, note: 'ملاحظة اختبار' } },
    { store: 'collection_notes', method: 'put', value: { id: 61010, installmentId, note: 'ملاحظة قديمة مرتبطة بالقسط فقط' } },
    { store: 'transactions', method: 'put', value: { id: 61004, saleId, category: 'مقدم قسط', refId: saleId, amount: 1000 } },
    { store: 'transactions', method: 'put', value: { id: 61005, installmentId, category: 'قسط شهري', refId: installmentId, amount: 100 } },
    { store: 'transactions', method: 'put', value: { id: 61006, category: 'مبيعات كاش', refId: saleId, amount: 500 } },
    { store: 'transactions', method: 'put', value: { id: 61007, category: 'قسط شهري', refId: installmentId, amount: 100 } },
    { store: 'sale_guarantors', method: 'put', value: { id: 61008, saleId, slotNumber: 1, displayName: 'ضامن اختبار' } },
    { store: 'traffic', method: 'put', value: { id: 61009, saleId, trafficStatus: 'قيد المتابعة' } }
  ]);

  assert.throws(() => executeOperations(db, [{ store: 'transactions', method: 'delete', key: 61004 }]), /غير قابلة للحذف/);
  assert.throws(() => executeOperations(db, [{ store: 'installments', method: 'delete', key: installmentId }]), /لا يسمح بالحذف المباشر/);
  assert.throws(() => executeOperations(db, [{ store: 'collection_notes', method: 'delete', key: 61003 }]), /لا تحذف مباشرة/);
  assert.throws(() => executeOperations(db, [{ store: 'sale_guarantors', method: 'delete', key: 61008 }]), /لا تحذف مباشرة/);

  const result = commitBatch(db, {
    writes: [
      { store: 'traffic', method: 'put', value: { id: 61009, saleId: null, trafficStatus: 'قيد المتابعة', linkNote: 'تم فك الربط' } },
      { store: 'sales', method: 'delete', key: saleId }
    ],
    financialCascade: {
      type: 'sale-invoice-delete-v1', saleId,
      installmentIds: [installmentId],
      transactionIds: [61004, 61005, 61006, 61007],
      collectionNoteIds: [61003, 61010], saleGuarantorIds: [61008],
      deleteUnit: false, unitId: null
    }
  });
  assert.deepEqual(result.financialCascade, {
    saleId, deletedTransactions: 4, deletedCollectionNotes: 2, deletedInstallments: 1, deletedSaleGuarantors: 1
  });
  for (const [store, id] of [
    ['sales', saleId], ['installments', installmentId], ['collection_notes', 61003], ['collection_notes', 61010],
    ['transactions', 61004], ['transactions', 61005], ['transactions', 61006], ['transactions', 61007],
    ['sale_guarantors', 61008]
  ]) {
    assert.equal(executeOperations(db, [{ store, method: 'get', key: id }])[0], undefined);
  }
  const preservedTraffic = executeOperations(db, [{ store: 'traffic', method: 'get', key: 61009 }])[0];
  assert.ok(preservedTraffic, 'traffic record is preserved');
  assert.equal(preservedTraffic.saleId, null, 'only invoice relation is detached');
  db.close();
});

test('SQLite invoice financial cascade rejects unrelated records and rolls back the complete operation on later failure', { skip: skipWithoutNativeSqlite }, () => {
  const db = setupTyped();
  const saleId = 62001;
  const installmentId = 62002;
  executeOperations(db, [
    { store: 'customers', method: 'put', value: { id: 62000, name: 'Existing' } },
    { store: 'sales', method: 'put', value: { id: saleId, invoiceNo: 'INV-SAFE-62001' } },
    { store: 'installments', method: 'put', value: { id: installmentId, saleId, installmentNumber: 1, amount: 1000 } },
    { store: 'transactions', method: 'put', value: { id: 62003, saleId, category: 'قبض', amount: 100 } },
    { store: 'transactions', method: 'put', value: { id: 62004, category: 'مصروف مستقل', refId: 99999, amount: 30 } }
  ]);
  const invalidPlan = {
    type: 'sale-invoice-delete-v1', saleId,
    installmentIds: [installmentId], transactionIds: [62003, 62004], collectionNoteIds: [], saleGuarantorIds: [],
    deleteUnit: false, unitId: null
  };
  assert.throws(() => commitBatch(db, {
    financialCascade: invalidPlan,
    writes: [{ store: 'sales', method: 'delete', key: saleId }]
  }), /حركات الخزنة الفعلية لا تطابق/);
  assert.ok(executeOperations(db, [{ store: 'sales', method: 'get', key: saleId }])[0]);
  assert.ok(executeOperations(db, [{ store: 'installments', method: 'get', key: installmentId }])[0]);
  assert.ok(executeOperations(db, [{ store: 'transactions', method: 'get', key: 62003 }])[0]);

  assert.throws(() => commitBatch(db, {
    financialCascade: { ...invalidPlan, transactionIds: [62003] },
    writes: [
      { store: 'sales', method: 'delete', key: saleId },
      { store: 'customers', method: 'add', value: { id: 62000, name: 'Duplicate must fail' } }
    ]
  }), /UNIQUE|constraint/i);
  assert.ok(executeOperations(db, [{ store: 'sales', method: 'get', key: saleId }])[0], 'sale remains after rollback');
  assert.ok(executeOperations(db, [{ store: 'installments', method: 'get', key: installmentId }])[0], 'installment remains after rollback');
  assert.ok(executeOperations(db, [{ store: 'transactions', method: 'get', key: 62003 }])[0], 'transaction remains after rollback');
  assert.ok(executeOperations(db, [{ store: 'transactions', method: 'get', key: 62004 }])[0], 'unrelated transaction remains untouched');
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


test('SQLite v3 typed field registry projects canonical payload fields into relational columns', { skip: skipWithoutNativeSqlite }, () => {
  const db = setupTyped();
  const customerId = executeOperations(db, [{ store: 'customers', method: 'add', value: { name: 'عميل تجريبي' } }])[0];
  const supplierId = executeOperations(db, [{ store: 'suppliers', method: 'add', value: { name: 'مورد تجريبي' } }])[0];
  const branchId = executeOperations(db, [{ store: 'branches', method: 'add', value: { name: 'فرع رئيسي', active: true } }])[0];
  const productId = executeOperations(db, [{ store: 'products', method: 'add', value: { name: 'دراجة', supplierId } }])[0];
  const unitId = executeOperations(db, [{ store: 'units', method: 'add', value: { productId, supplierId, branchId, chassis: 'CH-100', motor: 'MT-100' } }])[0];
  const saleId = executeOperations(db, [{ store: 'sales', method: 'add', value: { customerId, unitId, branchId, invoiceNo: 'INV-100', saleDate: '2026-12-06' } }])[0];
  const installmentId = executeOperations(db, [{ store: 'installments', method: 'add', value: { saleId, customerId, installmentNumber: 1, dueDate: '2027-01-06', amount: 2500, paidAmount: 0, status: 'due' } }])[0];
  const outgoingId = executeOperations(db, [{ store: 'outgoing_records', method: 'add', value: { name: 'صادر مستقل', nid: '12345678901234', chassis: 'CH-100', motor: 'MT-100', outgoingNumber: 'OUT-100' } }])[0];

  assert.equal(db.native.prepare('SELECT display_name FROM customers WHERE id=?').get(customerId).display_name, 'عميل تجريبي');
  assert.equal(db.native.prepare('SELECT branch_name,active FROM branches WHERE id=?').get(branchId).branch_name, 'فرع رئيسي');
  assert.equal(db.native.prepare('SELECT active FROM branches WHERE id=?').get(branchId).active, 1);
  assert.equal(db.native.prepare('SELECT supplier_id,product_name FROM products WHERE id=?').get(productId).supplier_id, supplierId);
  assert.equal(db.native.prepare('SELECT chassis_key,motor_key FROM units WHERE id=?').get(unitId).chassis_key, 'CH-100');
  assert.equal(db.native.prepare('SELECT customer_id,invoice_no FROM sales WHERE id=?').get(saleId).customer_id, customerId);
  assert.equal(db.native.prepare('SELECT sale_id,customer_id,amount FROM installments WHERE id=?').get(installmentId).sale_id, saleId);
  assert.equal(db.native.prepare('SELECT outgoing_number,chassis_key FROM outgoing_records WHERE id=?').get(outgoingId).outgoing_number, 'OUT-100');
  assert.equal(executeOperations(db, [{ store: 'sales', method: 'getByIndex', indexName: 'byCustomerId', query: customerId }])[0].id, saleId);
  assert.equal(executeOperations(db, [{ store: 'installments', method: 'getByIndex', indexName: 'bySaleId', query: saleId }])[0].id, installmentId);

  const validated = validateDomainRecord(db, 'customers', { name: 'اسم مختصر' });
  assert.equal(validated.record.displayName, 'اسم مختصر');
  assert.equal(validated.projection.display_name, 'اسم مختصر');
  assert.throws(() => validateDomainRecord(db, 'installments', { amount: -1 }), /أقل من الحد المسموح/);
  assert.throws(() => validateDomainRecord(db, 'customers', { name: 'أ', displayName: 'ب' }), /تعارض/);

  const blockedCustomer = inspectDeletePolicy(db, 'customers', customerId);
  assert.equal(blockedCustomer.allowed, false);
  assert.ok(blockedCustomer.blockers.some(item => item.sourceStore === 'sales'));
  assert.equal(inspectDeletePolicy(db, 'transactions', 1).allowed, false);
  assert.equal(inspectDeletePolicy(db, 'outgoing_records', outgoingId).allowed, true);
  assert.throws(() => executeOperations(db, [{ store: 'transactions', method: 'delete', key: 1 }]), /غير قابلة للحذف/);

  const purchaseId = executeOperations(db, [{ store: 'purchases', method: 'add', value: { supplierId, branchId, purchaseNumber: 'PUR-100', totalAmount: 75000 } }])[0];
  const itemId = executeOperations(db, [{ store: 'purchase_items', method: 'add', value: { purchaseId, productId, unitId, quantity: 1 } }])[0];
  const purchase = executeOperations(db, [{ store: 'purchases', method: 'get', key: purchaseId }])[0];
  assert.equal(purchase.status, 'draft');
  assert.equal(db.native.prepare('SELECT purchase_id,product_id,quantity,unit_cost FROM purchase_items WHERE id=?').get(itemId).purchase_id, purchaseId);
  assert.equal(db.native.prepare('SELECT quantity,unit_cost,line_total FROM purchase_items WHERE id=?').get(itemId).quantity, 1);
  db.close();
});

test('SQLite v3 sale guarantors enforce required snapshot fields and slot range', { skip: skipWithoutNativeSqlite }, () => {
  const db = setupTyped();
  const customerId = executeOperations(db, [{ store: 'customers', method: 'add', value: { name: 'عميل' } }])[0];
  const unitId = executeOperations(db, [{ store: 'units', method: 'add', value: { chassis: 'CH-X' } }])[0];
  const saleId = executeOperations(db, [{ store: 'sales', method: 'add', value: { customerId, unitId, invoiceNo: 'INV-X' } }])[0];
  const id = executeOperations(db, [{ store: 'sale_guarantors', method: 'add', value: { saleId, slotNumber: 1, name: 'ضامن أول' } }])[0];
  assert.equal(db.native.prepare('SELECT sale_id,slot_number,display_name FROM sale_guarantors WHERE id=?').get(id).display_name, 'ضامن أول');
  assert.throws(() => executeOperations(db, [{ store: 'sale_guarantors', method: 'add', value: { saleId, slotNumber: 4, displayName: 'ضامن غير صالح' } }]), /أكبر من الحد المسموح/);
  assert.throws(() => executeOperations(db, [{ store: 'sale_guarantors', method: 'add', value: { saleId, slotNumber: 2 } }]), /مطلوب/);
  db.close();
});
