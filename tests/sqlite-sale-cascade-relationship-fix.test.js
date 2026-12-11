import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadRecordsModule({ tenantPartition = null, commitError = null } = {}) {
  let registered;
  const invalidated = [];
  const commitCalls = [];
  const windowObject = {
    MotoDB: { getOutbox: async () => [] },
    App: { invalidateDataSnapshot: name => invalidated.push(name) }
  };
  const context = { window: windowObject, Number, String, Boolean, Map, Set, Array, Object, TypeError, Error, Promise, Date };
  // Load the module with a capturing registerModule implementation.
  context.window.MotoDB = {
    registerModule(name, module) { assert.equal(name, 'records'); registered = module; },
    getOutbox: async () => []
  };
  vm.runInNewContext(read('js/data/moto-db-records.js'), context);
  const db = {
    ...registered,
    ensureReady: async () => true,
    _assertUserWriteAllowed: () => true,
    getMeta: async key => key === 'tenant_partition_id' ? tenantPartition : null,
    _cloudOperationDeviceMeta: async () => ({ tenant_id: 'tenant-1', device_id: 'device-1', device_mode: 'primary' }),
    makeRecordUuid: (() => { let value = 0; return () => `uuid-${++value}`; })(),
    makeCloudLocalId: (() => { let value = 100; return () => ++value; })(),
    getStorageDriver: () => ({
      commitBatch: async payload => {
        commitCalls.push(payload);
        if (commitError) throw commitError;
        return { writes: payload.writes.length, outbox: payload.outbox?.changes?.length || 0 };
      }
    })
  };
  windowObject.MotoDB = { ...db, getOutbox: async () => [] };
  return { db, invalidated, commitCalls, windowObject };
}

test('sale cascade atomically deletes sale, installments, transactions, and collection notes', async () => {
  const { db, invalidated, commitCalls } = loadRecordsModule();
  const result = await db._deleteSaleCascadeUnlocked({
    sale: { id: 77, invoiceNo: 'PRIVATE-INVOICE' },
    installments: [{ id: 10, saleId: 77 }],
    transactions: [{ id: 20, saleId: 77, refId: 77 }],
    collectionNotes: [{ id: 30, saleId: 77, note: 'PRIVATE NOTE' }],
    unit: { id: 40, status: 'متاح' },
    deleteUnit: false
  });
  assert.equal(commitCalls.length, 1);
  const writePairs = commitCalls[0].writes.map(item => `${item.store}:${item.method}:${item.key ?? item.value?.id}`);
  assert.ok(writePairs.includes('sales:delete:77'));
  assert.ok(!writePairs.some(pair => /^(installments|transactions|collection_notes):delete:/.test(pair)), 'protected financial rows never use generic DELETE');
  assert.ok(writePairs.includes('units:put:40'));
  assert.equal(JSON.stringify(commitCalls[0].financialCascade), JSON.stringify({
    type: 'sale-invoice-delete-v1', saleId: 77,
    installmentIds: [10], transactionIds: [20], collectionNoteIds: [30], saleGuarantorIds: [],
    deleteUnit: false, unitId: null
  }));
  assert.equal(result.deletedCollectionNotes, 1);
  assert.equal(JSON.stringify(invalidated), JSON.stringify(['sales', 'installments', 'transactions', 'collection_notes', 'sale_guarantors', 'audit_logs', 'units']));
  assert.ok(writePairs.some(pair => pair.startsWith('audit_logs:add:')), 'sale cascade and its audit entry commit together');
  assert.equal(JSON.stringify(commitCalls[0]).includes('PRIVATE NOTE'), false, 'local commit persists only deletion keys, not note bodies');
});

test('sale cascade rejects an unrelated treasury row before opening a write transaction', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 77 }, installments: [], transactions: [{ id: 20, refId: 77 }], collectionNotes: []
  }), /لا يمكن إثبات ارتباطها/);
  assert.equal(commitCalls.length, 0);
});

test('local-only sale cascade stores the audit record atomically without creating a cloud outbox', async () => {
  const { db, commitCalls } = loadRecordsModule({ tenantPartition: 'tenant-1' });
  await db._deleteSaleCascadeUnlocked({
    sale: { id: 5 }, installments: [], transactions: [],
    collectionNotes: [{ id: 9, saleId: 5, _cloudUuid: 'note-uuid' }]
  });
  const payload = commitCalls[0];
  assert.equal(payload.outbox, undefined, 'local-only mode must not create cloud sync records');
  assert.ok(payload.writes.some(item => item.store === 'audit_logs' && item.method === 'add'));
  assert.equal(JSON.stringify(payload.financialCascade.collectionNoteIds), JSON.stringify([9]));
  assert.ok(!payload.writes.some(item => item.store === 'collection_notes' && item.method === 'delete'));
});


test('sale cascade includes legacy collection notes linked through their installment only', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await db._deleteSaleCascadeUnlocked({
    sale: { id: 88 },
    installments: [{ id: 18, saleId: 88 }],
    transactions: [],
    collectionNotes: [{ id: 38, installmentId: 18 }]
  });
  assert.equal(JSON.stringify(commitCalls[0].financialCascade.collectionNoteIds), JSON.stringify([38]));
});

test('sale cascade aborts on atomic commit failure and does not invalidate application snapshots', async () => {
  const { db, invalidated, commitCalls } = loadRecordsModule({ commitError: new Error('simulated transaction abort') });
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 8 }, installments: [], transactions: [], collectionNotes: [{ id: 3, saleId: 8 }]
  }), /simulated transaction abort/);
  assert.equal(commitCalls.length, 1);
  assert.deepEqual(invalidated, []);
});

test('sale cascade rejects malformed dependencies before opening a write transaction', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 8 }, installments: [], transactions: [], collectionNotes: [{ id: 0, saleId: 8 }]
  }), /سجل غير صالح/);
  assert.equal(commitCalls.length, 0);
});

test('invoice deletion reads collection notes and delegates the full cascade to the atomic MotoDB operation', () => {
  const source = read('js/modules/sales.js');
  const start = source.indexOf('deleteInvoice: async function(saleId) {');
  const end = source.indexOf('// Detailed Printable Invoice View', start);
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  assert.match(block, /MotoDB\.getAll\('collection_notes'\)/);
  assert.match(block, /Number\(note\.saleId\) === normalizedSaleId/);
  assert.match(block, /MotoDB\.deleteSaleCascade\(/);
  assert.doesNotMatch(block, /MotoDB\.delete\('sales'/);
  assert.match(block, /معاملة واحدة/);
});

test('current release identity is centralized at V9.4.15 R5.9 with changed asset refs synchronized', () => {
  assert.match(read('index.html'), /meta name="bakry-app-version" content="9\.4\.15"/);
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.4\.15'/);
  assert.match(read('index.html'), /js\/data\/moto-db-records\.js\?v=9\.4\.15-r59/);
  assert.match(read('index.html'), /js\/modules\/sales\.js\?v=9\.4\.15-r59/);
  const release = JSON.parse(read('release.json'));
  assert.equal(release.version, '9.4.15');
  assert.equal(release.workerBuild, '9.4.15-r59');
  assert.equal(release.invoiceVersion, 'V9.4.15');
  assert.match(read('index.html'), /js\/data\/moto-db-records\.js\?v=9\.4\.15-r59/);
});


test('invoice deletion also captures any transaction with a direct saleId foreign-key reference', () => {
  const source = read('js/modules/sales.js');
  const start = source.indexOf('deleteInvoice: async function(saleId) {');
  const end = source.indexOf('// Detailed Printable Invoice View', start);
  const block = source.slice(start, end);
  assert.match(block, /Number\(tx\.saleId\) === normalizedSaleId/);
  assert.match(block, /Number\(tx\.installmentId\)/);
});

test('sale cascade rejects a collection note linked to another sale before any write', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 8 }, installments: [], transactions: [],
    collectionNotes: [{ id: 3, saleId: 9 }]
  }), /ملاحظة تحصيل لا تتبع الفاتورة/);
  assert.equal(commitCalls.length, 0);
});

test('sale cascade rejects an installment linked to another sale before any write', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 8 }, installments: [{ id: 4, saleId: 9 }], transactions: [], collectionNotes: []
  }), /قسط لا يتبع الفاتورة/);
  assert.equal(commitCalls.length, 0);
});


test('sale cascade rejects duplicate dependent IDs instead of silently choosing one', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 8 }, installments: [], transactions: [],
    collectionNotes: [{ id: 3, saleId: 8 }, { id: 3, saleId: 8 }]
  }), /معرّف تابع مكرر/);
  assert.equal(commitCalls.length, 0);
});

test('sale cascade preserves an independent guarantor case while detaching only the deleted invoice link', async () => {
  const { db, commitCalls, invalidated } = loadRecordsModule();
  const legalCase = {
    id: 91, partyType: 'guarantor', personName: 'ضامن محفوظ', nationalId: '123456789',
    caseNumber: 'CASE-91', imageFileName: 'case-91.jpg', linkedCustomerId: 44,
    linkedSaleId: 77, guarantorSlot: 2, linkedLabel: 'ضامن 2 — فاتورة 77'
  };
  const result = await db._deleteSaleCascadeUnlocked({
    sale: { id: 77, customerId: 44 }, installments: [], transactions: [], collectionNotes: [], linkedCases: [legalCase]
  });
  const caseWrite = commitCalls[0].writes.find(item => item.store === 'cases_records' && item.method === 'put');
  assert.ok(caseWrite, 'the legal case remains stored');
  assert.equal(caseWrite.value.id, legalCase.id);
  assert.equal(caseWrite.value.linkedSaleId, null);
  assert.equal(caseWrite.value.guarantorSlot, null);
  assert.equal(caseWrite.value.linkedCustomerId, 44);
  assert.equal(caseWrite.value.imageFileName, 'case-91.jpg');
  assert.match(caseWrite.value.linkedLabel, /تم فك ارتباط الفاتورة المحذوفة/);
  assert.equal(result.unlinkedCases, 1);
  assert.ok(invalidated.includes('cases_records'));
});

test('sale cascade rejects a legal case linked to a different invoice before any write', async () => {
  const { db, commitCalls } = loadRecordsModule();
  await assert.rejects(() => db._deleteSaleCascadeUnlocked({
    sale: { id: 77 }, installments: [], transactions: [], collectionNotes: [],
    linkedCases: [{ id: 91, partyType: 'guarantor', linkedSaleId: 78 }]
  }), /قضية لا ترتبط كضامن بالفاتورة المحددة/);
  assert.equal(commitCalls.length, 0);
});

test('orphan customer cleanup preserves a customer referenced by an independent legal case', async () => {
  const { db, commitCalls } = loadRecordsModule();
  db.getById = async (store, id) => store === 'customers' && Number(id) === 44 ? { id: 44, name: 'عميل مرتبط بقضية' } : null;
  db.getAll = async store => ({
    sales: [], installments: [], collection_notes: [], transactions: [], guarantors: [],
    cases_records: [{ id: 91, linkedCustomerId: 44, partyType: 'guarantor' }]
  })[store] || [];
  await db._deleteSaleCascadeUnlocked({
    sale: { id: 77, customerId: 44 }, installments: [], transactions: [], collectionNotes: [],
    cleanupCustomerIfOrphan: true
  });
  assert.equal(commitCalls[0].writes.some(item => item.store === 'customers' && item.method === 'delete'), false);
});
