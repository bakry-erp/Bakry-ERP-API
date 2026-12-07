import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadStage5() {
  const listeners = new Map();
  const makeElement = () => ({
    disabled: false, textContent: '', children: [],
    replaceChildren(...nodes) { this.children = nodes; },
    append(node) { this.children.push(node); },
    addEventListener(name, fn) { listeners.set(name, fn); }
  });
  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); },
    createElement() { return makeElement(); }
  };
  const storage = new Map();
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  const windowObject = { dispatchEvent() {}, indexedDB: {} };
  const context = {
    window: windowObject, document, localStorage, navigator: {}, crypto: webcrypto,
    globalThis: { crypto: webcrypto }, Date, Object, String, Number, Array, Boolean,
    RegExp, Error, TypeError, Promise, Set, Map, WeakSet, TextEncoder,
    ArrayBuffer, Uint8Array, BigInt, JSON, Math, CustomEvent: function CustomEvent(name) { this.type = name; },
    setTimeout, clearTimeout, console
  };
  vm.runInNewContext(read('js/data/sqlite-stage5-shadow-verification.js'), context);
  return { stage5: windowObject.BakrySQLiteShadowVerification, elements, listeners, storage };
}

function loadStage5IsolatedRealm() {
  const listeners = new Map();
  const makeElement = () => ({ disabled: false, textContent: '', children: [], replaceChildren(...nodes) { this.children = nodes; }, append(node) { this.children.push(node); }, addEventListener(name, fn) { listeners.set(name, fn); } });
  const elements = new Map();
  const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); }, createElement() { return makeElement(); } };
  const storage = new Map();
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  const windowObject = { dispatchEvent() {}, indexedDB: {} };
  const context = { window: windowObject, document, localStorage, navigator: {}, crypto: webcrypto, globalThis: { crypto: webcrypto }, Date, String, Number, Boolean, RegExp, Error, TypeError, Promise, Set, Map, WeakSet, TextEncoder, ArrayBuffer, Uint8Array, BigInt, JSON, Math, CustomEvent: function CustomEvent(name) { this.type = name; }, setTimeout, clearTimeout, console };
  vm.createContext(context);
  vm.runInContext(read('js/data/sqlite-stage5-shadow-verification.js'), context);
  return { stage5: windowObject.BakrySQLiteShadowVerification, context };
}

test('Stage 5 canonical fingerprints are order-independent for object keys and preserve value changes', () => {
  const { stage5 } = loadStage5();
  const { canonicalize, keyToken } = stage5.internals;
  assert.equal(canonicalize({ b: 2, a: 1 }), canonicalize({ a: 1, b: 2 }));
  assert.notEqual(canonicalize({ a: 1 }), canonicalize({ a: 2 }));
  assert.equal(keyToken(7), '7');
  assert.notEqual(keyToken(7), keyToken('7'));
});

test('Stage 5 canonicalizer explicitly tags dates, binary values and undefined values', () => {
  const { stage5 } = loadStage5();
  const normalized = stage5.internals.canonicalize({
    when: new Date('2026-12-05T00:00:00.000Z'),
    bytes: new Uint8Array([1, 2, 255]),
    absent: undefined
  });
  assert.match(normalized, /"\$type":"date"/);
  assert.match(normalized, /"\$type":"Uint8Array"/);
  assert.match(normalized, /"\$type":"undefined"/);
});

test('Stage 5 blocks cyclic and unsupported class instances instead of silently dropping values', () => {
  const { stage5 } = loadStage5();
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => stage5.internals.canonicalize(cyclic), /دائري/);
  assert.throws(() => stage5.internals.canonicalize(new Map([['x', 1]])), /غير مدعوم/);
});

test('Stage 5 checks the expected operational schema and relationships only for explicit mapped fields', () => {
  const { stage5 } = loadStage5();
  assert.equal(stage5.internals.OPERATIONAL_STORES.length, 16);
  assert.ok(stage5.internals.RELATIONSHIPS.some(([source, field, target]) => source === 'installments' && field === 'saleId' && target === 'sales'));
  assert.ok(stage5.internals.RELATIONSHIPS.some(([source, field, target]) => source === 'sales' && field === 'customerId' && target === 'customers'));
  assert.deepEqual([...stage5.internals.NUMERIC_FIELDS.sales], ['total', 'totalAmount', 'grandTotal', 'subtotal', 'downPayment', 'paidAmount', 'remaining', 'remainingAmount', 'discount']);
});

test('Stage 5 readback comparator rejects mismatched hashes, counts and integrity failures', () => {
  const { stage5 } = loadStage5();
  const rows = [{ storeName: 'customers', recordKeyHmac: 'a'.repeat(64), recordHmac: 'b'.repeat(64), relationshipHmac: 'c'.repeat(64), numericHmac: 'd'.repeat(64) }];
  const stores = [{ storeName: 'customers', recordCount: 1, rootHmac: 'e'.repeat(64), relationshipChecks: 0, danglingRelationships: 0, numericMetricCount: 0, numericSummaryHmac: 'f'.repeat(64) }];
  const result = { integrityPassed: true, integrityCheck: 'ok', records: structuredClone(rows), stores: structuredClone(stores) };
  assert.equal(stage5.internals.compareReadback(rows, stores, result), true);
  assert.throws(() => stage5.internals.compareReadback(rows, stores, { ...result, records: [] }), /عدد بصمات/);
  assert.throws(() => stage5.internals.compareReadback(rows, stores, { ...result, integrityPassed: false, integrityCheck: 'corrupt' }), /Integrity Check/);
});

test('Stage 5 reads source stores through readonly transactions and never mutates IndexedDB', () => {
  const source = read('js/data/sqlite-stage5-shadow-verification.js');
  assert.match(source, /db\.transaction\(OPERATIONAL_STORES, 'readonly'\)/);
  assert.match(source, /store\.count\(\)/);
  assert.match(source, /objectStore\.openCursor\(\)/);
  assert.match(source, /MAX_CANONICAL_BYTES/);
  assert.match(source, /sourceDatabaseMutated: false/);
  assert.match(source, /businessDataMutated: false/);
  assert.match(source, /rawRecordBodiesPersistedInSqlite: false/);
  assert.match(source, /relationshipDiagnostics/);
  assert.match(source, /sourceRecordKeyFingerprint/);
  assert.match(source, /referencedKeyFingerprint/);
  assert.match(source, /diagnosticValuesPersisted: false/);
  assert.doesNotMatch(source, /objectStore\.(put|add|delete|clear)\(/);
  assert.doesNotMatch(source, /indexedDB\.deleteDatabase/);
});

test('Stage 5 persists only keyed digests and summary metadata in the dedicated probe database', () => {
  const source = read('js/data/sqlite-stage5-shadow-verification.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const storage = read('js/data/sqlite-storage-engine.js');
  assert.match(worker, /bakry_erp_stage5_shadow_probe\.sqlite/);
  assert.match(worker, /bakry_stage5_shadow_records/);
  assert.match(worker, /record_key_hmac/);
  assert.match(worker, /record_hmac/);
  assert.match(worker, /relationship_hmac/);
  assert.match(worker, /numeric_hmac/);
  assert.match(worker, /rawRecordBodiesPersisted: false/);
  assert.match(source, /reportComplete: true/);
  assert.match(source, /closeDatabase\(SHADOW_DATABASE\)/);
  assert.ok(storage.includes('bakry_erp_stage(?:3(?:c|f|g)|4|5)'));
  assert.match(worker, /if \(action === 'stage5-shadow-start'\)/);
  assert.match(worker, /if \(action === 'stage5-shadow-write-batch'\)/);
  assert.match(worker, /if \(action === 'stage5-shadow-readback'\)/);
});

test('Stage 5 page is wired before the combined diagnostics report and included in the service worker cache', () => {
  const html = read('sqlite-test.html');
  const page = read('js/data/sqlite-diagnostics-page.js');
  const sw = read('sw.js');
  assert.match(html, /أرشيف قديم — Stage 5B/);
  assert.match(html, /id="stage5b-run"[^>]*disabled/);
  assert.match(html, /id="stage5c-run"[^>]*disabled/);
  assert.match(html, /sqlite-stage5b-smart-shadow-verification\.js\?v=9\.3\.78/);
  assert.ok(html.indexOf('smart-processing-engine.js') < html.indexOf('sqlite-stage5b-smart-shadow-verification.js'));
  assert.ok(html.indexOf('sqlite-stage5b-smart-shadow-verification.js') < html.indexOf('sqlite-diagnostics-page.js'));
  assert.match(page, /stage5ShadowVerification/);
  assert.match(page, /bakry:stage5-updated/);
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(sw, /smart-processing-engine\.js\?v=9\.3\.68/);
  assert.match(sw, /sqlite-stage5b-smart-shadow-verification\.js\?v=9\.3\.78/);
});

test('Stage 5 excludes cloud credentials, outbox, backup snapshots and FileSystem handles', () => {
  const source = read('js/data/sqlite-stage5-shadow-verification.js');
  assert.doesNotMatch(source, /cloud_meta|cloud_outbox|backup_snapshots|file_handles/);
  assert.match(source, /cloudDataRead: false/);
  assert.match(source, /cloudSyncUsed: false/);
});

test('Stage 5 reads real-shaped IndexedDB fixtures readonly and produces HMAC-only manifests', async () => {
  const { stage5, context } = loadStage5IsolatedRealm();
  const storesData = vm.runInContext(`(() => {
    const data = Object.fromEntries(${JSON.stringify(['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records'])}.map(name => [name, { values: [], keys: [] }]));
    data.customers.values = [{ id: 1, displayName: 'PRIVATE CUSTOMER NAME', phone: '01000000000' }]; data.customers.keys = [1];
    data.branches.values = [{ id: 2, name: 'Main Branch' }]; data.branches.keys = [2];
    data.units.values = [{ id: 3, name: 'Piece' }]; data.units.keys = [3];
    data.products.values = [{ id: 4, unitId: 3, price: 40, quantity: 2 }]; data.products.keys = [4];
    data.sales.values = [{ id: 5, customerId: 1, branchId: 2, productId: 4, total: 80 }]; data.sales.keys = [5];
    data.installments.values = [{ id: 6, saleId: 5, amount: 20 }]; data.installments.keys = [6];
    return data;
  })()`, context);

  const modes = [];
  const db = {
    objectStoreNames: stage5.internals.OPERATIONAL_STORES,
    transaction(scope, mode) {
      modes.push({ scope: [...scope], mode });
      let pending = 0;
      let completed = false;
      const tx = { error: null, oncomplete: null, onabort: null, onerror: null, abort() { this.onabort?.(); } };
      const completeIfIdle = () => {
        if (pending === 0 && !completed) {
          completed = true;
          queueMicrotask(() => tx.oncomplete?.());
        }
      };
      const queueRequest = (request, result) => {
        pending += 1;
        queueMicrotask(() => {
          request.result = result;
          request.onsuccess?.();
          pending -= 1;
          completeIfIdle();
        });
        return request;
      };
      tx.objectStore = name => ({
        keyPath: 'id', autoIncrement: true, indexNames: [],
        count() { return queueRequest({}, storesData[name].values.length); },
        openCursor() {
          pending += 1;
          const request = {};
          let index = 0;
          const fire = () => queueMicrotask(() => {
            if (index >= storesData[name].values.length) {
              request.result = null;
              request.onsuccess?.();
              pending -= 1;
              completeIfIdle();
              return;
            }
            request.result = {
              value: storesData[name].values[index],
              primaryKey: storesData[name].keys[index],
              continue() { index += 1; fire(); }
            };
            request.onsuccess?.();
          });
          fire();
          return request;
        }
      });
      return tx;
    }
  };

  const snapshot = await stage5.internals.readSourceSnapshot(db);
  assert.equal(modes.length, 1);
  assert.equal(modes[0].mode, 'readonly');
  assert.equal(snapshot.totalRecords, 6);
  assert.equal(snapshot.counts.customers, 1);
  assert.equal(snapshot.counts.sales, 1);

  const hmacKey = await stage5.internals.createEphemeralHmacKey();
  const built = await stage5.internals.buildSourceManifest(snapshot, hmacKey);
  assert.equal(built.manifestRows.length, 6);
  assert.equal(built.duplicateKeys, 0);
  assert.equal(built.danglingRelationships, 0);
  assert.equal(built.relationshipChecks, 5);
  assert.equal(built.numericMetricCount, 4);
  assert.equal(built.summaries.length, 16);
  assert.deepEqual(Object.keys(built.manifestRows[0]).sort(), [
    'numericHmac', 'recordHmac', 'recordKeyHmac', 'relationshipHmac', 'storeName'
  ]);
  assert.equal(JSON.stringify(built).includes('PRIVATE CUSTOMER NAME'), false);
  assert.equal(JSON.stringify(built).includes('01000000000'), false);
  assert.match(built.manifestRows[0].recordHmac, /^[a-f0-9]{64}$/);
});


test('Stage 5.1 pinpoints a dangling relation without retaining raw keys or record values', async () => {
  const { stage5, context } = loadStage5IsolatedRealm();
  const data = vm.runInContext(`(() => {
    const names = ${JSON.stringify(['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records'])};
    const stores = Object.fromEntries(names.map(name => [name, { values: [], keys: [] }]));
    stores.customers.values = [{ id: 1, displayName: 'PRIVATE NAME' }]; stores.customers.keys = [1];
    stores.sales.values = [{ id: 2, customerId: 1 }]; stores.sales.keys = [2];
    stores.installments.values = [{ id: 3, saleId: 404, note: 'PRIVATE NOTE' }]; stores.installments.keys = [3];
    return stores;
  })()`, context);
  const snapshot = { data, totalRecords: 3 };
  const key = await stage5.internals.createEphemeralHmacKey();
  const result = await stage5.internals.buildSourceManifest(snapshot, key);
  assert.equal(result.relationshipChecks, 2);
  assert.equal(result.danglingRelationships, 1);
  assert.equal(result.relationshipDiagnosticsTotal, 1);
  assert.equal(result.relationshipDiagnostics.length, 1);
  const diagnostic = result.relationshipDiagnostics[0];
  assert.equal(diagnostic.sourceStore, 'installments');
  assert.equal(diagnostic.sourceField, 'saleId');
  assert.equal(diagnostic.targetStore, 'sales');
  assert.equal(diagnostic.sourceRecordOrdinal, 1);
  assert.equal(diagnostic.classification, 'target-key-not-found');
  assert.match(diagnostic.sourceRecordKeyFingerprint, /^[a-f0-9]{16}$/);
  assert.match(diagnostic.referencedKeyFingerprint, /^[a-f0-9]{16}$/);
  const serialized = JSON.stringify(result);
  assert.equal(Object.prototype.hasOwnProperty.call(diagnostic, 'key'), false);
  assert.equal(serialized.includes('PRIVATE NAME'), false);
  assert.equal(serialized.includes('PRIVATE NOTE'), false);
});

test('Stage 5.1 distinguishes a string-number key-type candidate without treating it as a valid relation', async () => {
  const { stage5, context } = loadStage5IsolatedRealm();
  const data = vm.runInContext(`(() => {
    const names = ${JSON.stringify(['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records'])};
    const stores = Object.fromEntries(names.map(name => [name, { values: [], keys: [] }]));
    stores.sales.values = [{ id: 27 }]; stores.sales.keys = [27];
    stores.installments.values = [{ id: 28, saleId: '27' }]; stores.installments.keys = [28];
    return stores;
  })()`, context);
  const snapshot = { data, totalRecords: 2 };
  const key = await stage5.internals.createEphemeralHmacKey();
  const result = await stage5.internals.buildSourceManifest(snapshot, key);
  assert.equal(result.danglingRelationships, 1);
  assert.equal(result.relationshipDiagnostics[0].classification, 'possible-key-type-mismatch');
  assert.equal(result.relationshipDiagnostics[0].candidateTargetKeyTypes.length, 1);
  assert.equal(result.relationshipDiagnostics[0].candidateTargetKeyTypes[0], 'number');
  assert.equal(result.relationshipDiagnosticSummary[0].count, 1);
});

test('Stage 5.1 caps detailed anomaly entries but keeps the complete aggregate count', async () => {
  const { stage5, context } = loadStage5IsolatedRealm();
  const data = vm.runInContext(`(() => {
    const names = ${JSON.stringify(['customers','guarantors','suppliers','products','units','sales','installments','transactions','supplier_dues','audit_logs','branches','defaults','traffic','notifications','collection_notes','outgoing_records'])};
    const stores = Object.fromEntries(names.map(name => [name, { values: [], keys: [] }]));
    stores.installments.values = Array.from({ length: 105 }, (_, index) => ({ id: index + 1, saleId: 9000 + index }));
    stores.installments.keys = stores.installments.values.map(record => record.id);
    return stores;
  })()`, context);
  const key = await stage5.internals.createEphemeralHmacKey();
  const result = await stage5.internals.buildSourceManifest({ data, totalRecords: 105 }, key);
  assert.equal(result.relationshipDiagnosticsTotal, 105);
  assert.equal(result.relationshipDiagnostics.length, 100);
  assert.equal(result.relationshipDiagnosticsTruncated, 5);
});

test('Stage 5 flags dangling mapped relationships rather than silently accepting them', () => {
  const { stage5 } = loadStage5();
  const result = stage5.internals.relationshipEntries('sales', { id: 9, customerId: 404 }, {
    customers: new Set(['1'])
  });
  assert.equal(result.checked, 1);
  assert.equal(result.dangling, 1);
  assert.equal(result.entries[0].field, 'customerId');
  assert.equal(result.entries[0].targetStore, 'customers');
  assert.equal(result.entries[0].key, 404);
  assert.equal(result.entries[0].exists, false);
});


test('Stage 5B requests persistent storage during explicit user-triggered verification and verifies it', () => {
  const source = read('js/data/sqlite-stage5b-smart-shadow-verification.js');
  assert.match(source, /async function requestStoragePersistence\(\)/);
  assert.match(source, /storage\.persist\(\)/);
  assert.match(source, /storage\.persisted\(\)/);
  assert.match(source, /storagePersistenceRequestAttempted/);
  assert.match(source, /storagePersistenceRequestGranted/);
  assert.match(source, /storagePersistenceCheckedAt/);
});
