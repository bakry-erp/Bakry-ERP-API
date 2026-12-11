import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadGlobalConsistency(motoDb, confirm = async () => true, completeStage5C = true) {
  const storage = { value: completeStage5C ? { release:'V9.3.72', reportComplete:true, sourceReadMode:'readonly', sourceDatabaseMutated:false, businessDataMutated:false } : null, getItem() { return this.value ? JSON.stringify(this.value) : null; }, setItem(_key, value) { this.value = JSON.parse(value); } };
  const windowObject = { BakryAppRelease: { version: 'V9.3.72' }, BakryDialogs: { confirm }, confirm, localStorage: storage };
  const context = { window: windowObject, MotoDB: motoDb, Number, String, Boolean, Map, Set, Array, Object, TypeError, Error, Promise, Date, JSON };
  vm.runInNewContext(read('js/data/global-data-consistency.js'), context);
  return windowObject.BakryGlobalDataConsistency;
}

function loadRecordsModule() {
  let registered;
  const invalidated = [];
  const windowObject = {
    currentRole: 'admin',
    App: { invalidateDataSnapshot: name => invalidated.push(name) },
    CloudSync: { isActive: () => false }
  };
  const context = { window: windowObject, Number, String, Boolean, Map, Set, Array, Object, TypeError, Error, Promise, Date, JSON, localStorage: { getItem: () => null } };
  windowObject.MotoDB = { registerModule(name, module) { assert.equal(name, 'records'); registered = module; } };
  vm.runInNewContext(read('js/data/moto-db-records.js'), context);
  return { module: registered, windowObject, invalidated };
}

test('Stage 5C rechecks exactly the reported orphan rows against full SQLite record HMACs and remains readonly', () => {
  const source = read('js/data/sqlite-stage5c-legacy-audit.js');
  assert.match(source, /report5\.relationshipDiagnostics/);
  assert.match(source, /stage5b-shadow-readback-page/);
  assert.match(source, /canonicalize\(sourceRow\.rawValue\)/);
  assert.match(source, /sourceRecordHmac !== shadowRecord\.recordHmac/);
  assert.match(source, /db\.transaction\(\[storeName\], 'readonly'\)/);
  assert.match(source, /sourceDatabaseMutated: false/);
  assert.match(source, /businessDataWritten: false/);
  assert.doesNotMatch(source, /objectStore\.(put|add|delete|clear)\(/);
  assert.doesNotMatch(source, /indexedDB\.deleteDatabase/);
});

test('Stage 5C records that historical cause cannot be inferred from a current snapshot alone', () => {
  const source = read('js/data/sqlite-stage5c-legacy-audit.js');
  assert.match(source, /historicalCauseLimit:[\s\S]*نسخة احتياطية للمقارنة/);
  assert.match(source, /liveImportExecuted: false/);
  assert.match(source, /duplicateSerialsAreNotProofOfDuplicateSales: true/);
  assert.match(source, /customersWithoutSalesStillReferencedCount/);
  assert.match(source, /customersWithoutSalesWithoutOtherReferencesCount/);
  assert.match(source, /scanReferenceIds/);
});

test('JSON import does not use chassis or motor as unique natural keys, while invoice identity remains protected', () => {
  const source = read('js/modules/settings.js');
  const begin = source.indexOf('const importNaturalKeys = (store, record) =>');
  const end = source.indexOf('const rememberImportRecord', begin);
  const method = source.slice(begin, end);
  assert.match(method, /store === 'units'[\s\S]*?Unit identity is protected/);
  assert.doesNotMatch(method, /add\('(chassis|motor)'/);
  assert.match(method, /store === 'sales'[\s\S]*?add\('invoice', record\.invoiceNo\)/);
  const compat = read('js/backup-import-compat.js');
  // Pin the compatibility helper to the V9.3.79 baseline archive. The old external
  // V9.3.68 comparison directory is not part of a self-contained release checkout.
  assert.equal(crypto.createHash('sha256').update(compat).digest('hex'), '561360730034f6cc6452ce00386c316227c8e9dfa02564de58b6fb319658f419');
});

test('Smart spreadsheet import gives a new sale a separate unit identity when an old serial already belongs to a sold unit', () => {
  const source = read('js/modules/settings.js');
  assert.match(source, /earlyUnitAlreadySold/);
  assert.match(source, /forceNewUnitForSale/);
  assert.match(source, /createdFromSale: true, legacySerialCollision: true, legacyDuplicateOfUnitId/);
  assert.match(source, /invoiceSet\.has\(requestedInvoiceEarly\)/);
  assert.match(source, /invoiceSet\.has\(requestedInvoiceEarly\)/);
});

test('Stage 5C readonly audit readiness remains callable but is not an operational write prerequisite', () => {
  const blocked = loadGlobalConsistency({ getById: async () => null }, async () => true, false);
  assert.throws(() => blocked.assertStage5CComplete(), /شغّل تدقيق Stage 5C/);
  const unlocked = loadGlobalConsistency({ getById: async () => null });
  assert.equal(unlocked.assertStage5CComplete(), true);
});

test('MotoDB supplier updates proceed without Stage 5C report and remain on the IndexedDB driver', async () => {
  const supplier = { id: 31, name: 'مورد قديم', code: 'SUP-31', _cloudRevision: 0 };
  const commits = [];
  const motoDb = {
    async ensureReady() { return true; },
    getStorageDriver() { return { kind: 'indexeddb' }; },
    async getById(store, id) { return store === 'suppliers' && Number(id) === 31 ? supplier : null; },
    async getAll() { return []; },
    async applyDataConsistencyBatch(payload) { commits.push(payload); return { auditId: 88, updated: payload.updates }; }
  };
  const engine = loadGlobalConsistency(motoDb, async () => true, false);
  const saved = await engine.saveMaster('suppliers', { id: 31, name: 'مورد جديد' }, { skipConfirm: true });
  assert.equal(saved.auditId, 88);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].updates[0].row.name, 'مورد جديد');
});

test('Global consistency preview masks customer PII and builds a single atomic change plan', async () => {
  const customer = { id: 7, name: 'اسم قديم', phone: 'cipher-old-phone', nid: 'cipher-old-nid', address: 'عنوان قديم', _cloudRevision: 2 };
  const commits = [];
  const motoDb = {
    async getById(store, id) { return store === 'customers' && Number(id) === 7 ? customer : null; },
    async getAll() { return []; },
    async applyDataConsistencyBatch(payload) { commits.push(payload); return { auditId: 99, updated: payload.updates }; }
  };
  const engine = loadGlobalConsistency(motoDb);
  const preview = await engine.buildMasterPreview('customers', { id: 7, name: 'اسم جديد', phone: 'cipher-new-phone', nid: 'cipher-new-nid', address: 'عنوان جديد' });
  assert.equal(preview.updates.length, 1);
  assert.equal(preview.fieldDiffs.find(item => item.field === 'الهاتف').before, 'بيانات محمية');
  assert.equal(preview.fieldDiffs.find(item => item.field === 'الرقم القومي').after, 'تم تحديث البيانات المحمية');
  const saved = await engine.saveMaster('customers', { id: 7, name: 'اسم جديد' }, { skipConfirm: true });
  assert.equal(saved.auditId, 99);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].updates.length, 1);
});

test('Global consistency refuses broken master references before the confirmation or write', async () => {
  const motoDb = {
    async getById(store, id) {
      if (store === 'products' && Number(id) === 3) return { id: 3, brand: 'موديل', supplierId: null };
      return null;
    },
    async getAll() { return []; },
    async applyDataConsistencyBatch() { throw new Error('must not write'); }
  };
  const engine = loadGlobalConsistency(motoDb);
  await assert.rejects(() => engine.buildMasterPreview('products', { id: 3, brand: 'موديل معدل', supplierId: 17 }), /المورد المرتبط بالموديل رقم 17 غير موجود/);
});

test('Global consistency allows repeated chassis and motor text without merging unit identities', async () => {
  const unit = { id: 4, productId: 3, chassis: 'CH-1', motor: 'MT-1', supplierId: null };
  const motoDb = {
    async getById(store, id) {
      if (store === 'units' && Number(id) === 4) return unit;
      if (store === 'products' && Number(id) === 3) return { id: 3, brand: 'موديل' };
      return null;
    },
    async getAll(store) { return store === 'units' ? [{ id: 4, ...unit }, { id: 8, productId: 3, chassis: 'CH-2', motor: 'MT-2' }] : []; }
  };
  const engine = loadGlobalConsistency(motoDb);
  const preview = await engine.buildMasterPreview('units', { id: 4, productId: 3, chassis: 'CH-2', motor: 'MT-2', color: 'أحمر' });
  assert.equal(preview.next.id, 4);
  assert.equal(preview.next.chassis, 'CH-2');
  assert.equal(preview.next.motor, 'MT-2');
  assert.equal(preview.updates[0].row.id, 4);
});

test('Atomic MotoDB consistency batch writes all related rows and audit in one commit', async () => {
  const { module, windowObject, invalidated } = loadRecordsModule();
  const commits = [];
  const current = { id: 7, name: 'قديم', _cloudRevision: 3 };
  const db = {
    ...module,
    ensureReady: async () => true,
    _assertUserWriteAllowed: () => true,
    getById: async store => store === 'customers' ? current : null,
    getMeta: async () => null,
    makeCloudLocalId: (() => { let id = 100; return () => ++id; })(),
    makeRecordUuid: (() => { let id = 0; return () => `uuid-${++id}`; })(),
    getStorageDriver: () => ({ commitBatch: async payload => { commits.push(payload); } })
  };
  windowObject.MotoDB = db;
  const result = await db._applyDataConsistencyBatchUnlocked({ updates: [{ store: 'customers', row: { id: 7, name: 'جديد' }, expectedCloudRevision: 3 }] });
  assert.equal(commits.length, 1);
  assert.equal(commits[0].writes.length, 2);
  assert.equal(commits[0].writes[0].value.name, 'جديد');
  assert.equal(commits[0].writes[1].store, 'audit_logs');
  assert.equal(result.updated.length, 1);
  assert.ok(invalidated.includes('customers'));
  assert.ok(invalidated.includes('audit_logs'));
});

test('Atomic MotoDB batch aborts entirely when a record changed since preview', async () => {
  const { module } = loadRecordsModule();
  let commits = 0;
  const db = {
    ...module,
    ensureReady: async () => true,
    _assertUserWriteAllowed: () => true,
    getById: async () => ({ id: 7, name: 'تغير من تبويب آخر', _cloudRevision: 4 }),
    getMeta: async () => null,
    makeCloudLocalId: () => 100,
    makeRecordUuid: () => 'uuid',
    getStorageDriver: () => ({ commitBatch: async () => { commits++; } })
  };
  await assert.rejects(() => db._applyDataConsistencyBatchUnlocked({ updates: [{ store: 'customers', row: { id: 7, name: 'محاولة حفظ' }, expectedCloudRevision: 3 }] }), /تغير السجل customers رقم 7/);
  assert.equal(commits, 0);
});

test('Invoice deletion removes a customer only when no other purchases or links remain, in the same commit', async () => {
  const { module } = loadRecordsModule();
  const commits = [];
  const db = {
    ...module,
    ensureReady: async () => true,
    _assertUserWriteAllowed: () => true,
    getById: async (store, id) => store === 'customers' && Number(id) === 7 ? { id: 7, name: 'عميل' } : null,
    getAll: async store => ({ sales: [], installments: [], collection_notes: [], transactions: [], guarantors: [], sale_guarantors: [], cases_records: [] })[store] || [],
    getMeta: async () => null,
    makeCloudLocalId: (() => { let id = 700; return () => ++id; })(),
    makeRecordUuid: (() => { let id = 0; return () => `uuid-${++id}`; })(),
    getStorageDriver: () => ({ commitBatch: async payload => commits.push(payload) })
  };
  const result = await db._deleteSaleCascadeUnlocked({ sale: { id: 44, customerId: 7 }, cleanupCustomerIfOrphan: true });
  assert.equal(result.deletedCustomerId, 7);
  assert.ok(commits[0].writes.some(item => item.store === 'customers' && item.method === 'delete' && item.key === 7));
  assert.equal(commits.length, 1);
});

test('Invoice deletion keeps a customer who still has another sale', async () => {
  const { module } = loadRecordsModule();
  const commits = [];
  const db = {
    ...module,
    ensureReady: async () => true,
    _assertUserWriteAllowed: () => true,
    getById: async (store, id) => store === 'customers' && Number(id) === 7 ? { id: 7, name: 'عميل' } : null,
    getAll: async store => store === 'sales' ? [{ id: 44, customerId: 7 }, { id: 45, customerId: 7 }] : [],
    getMeta: async () => null,
    makeCloudLocalId: (() => { let id = 700; return () => ++id; })(),
    makeRecordUuid: (() => { let id = 0; return () => `uuid-${++id}`; })(),
    getStorageDriver: () => ({ commitBatch: async payload => commits.push(payload) })
  };
  const result = await db._deleteSaleCascadeUnlocked({ sale: { id: 44, customerId: 7 }, cleanupCustomerIfOrphan: true });
  assert.equal(result.deletedCustomerId, null);
  assert.equal(commits[0].writes.some(item => item.store === 'customers' && item.method === 'delete'), false);
});

test('Invoice editor exposes customer, unit serials, supplier and payment method and saves linked data atomically', () => {
  const html = read('index.html');
  const sales = read('js/modules/sales.js');
  assert.match(html, /id="edit-sale-customer-select"/);
  assert.match(html, /id="edit-sale-chassis"/);
  assert.match(html, /id="edit-sale-motor"/);
  assert.match(html, /id="edit-sale-unit-supplier"/);
  assert.match(html, /id="edit-sale-payment-method"/);
  assert.match(sales, /applyInstallmentScheduleChange\(/);
  assert.match(sales, /applyDataConsistencyBatch\(/);
  assert.match(sales, /expectedCloudRevision/);
  assert.match(sales, /معاينة التعديل قبل الحفظ/);
  assert.match(sales, /unitSupplierId/);
  assert.match(sales, /rowsToRelink/);
  assert.match(sales, /applyInstallmentScheduleChange\(\{/);
});

test('Audit screen displays before/after and only offers rollback when audit marks it safe', () => {
  const audit = read('js/modules/audit.js');
  const records = read('js/data/moto-db-records.js');
  assert.match(audit, /viewGlobalChange/);
  assert.match(audit, /rollbackSafe === true/);
  assert.match(audit, /بيانات محمية بعد التعديل/);
  assert.match(records, /rollbackSafe: preparedDeletes\.length === 0 && preparedAdds\.length === 0/);
  assert.match(records, /otherSales/);
  assert.match(records, /otherInstallments/);
  assert.match(records, /otherNotes/);
  assert.match(records, /otherTransactions/);
  assert.match(records, /otherGuarantorLinks/);
});


test('Completed Stage 5B retains its exact checkpoint for Stage 5C source revalidation', () => {
  const source = read('js/data/sqlite-stage5b-smart-shadow-verification.js');
  const completeBranch = source.slice(source.indexOf("if (checkpoint.phase === 'readback')"), source.indexOf("} else if (checkpoint.phase === 'complete')"));
  assert.match(completeBranch, /await controlPut\(checkpoint\)/);
  assert.doesNotMatch(completeBranch, /await controlDelete\(\)/);
  assert.match(source, /readCheckpoint: controlGet/);
  const stage5c = read('js/data/sqlite-stage5c-legacy-audit.js');
  assert.match(stage5c, /checkpoint\.runId !== report5\.runId/);
});
