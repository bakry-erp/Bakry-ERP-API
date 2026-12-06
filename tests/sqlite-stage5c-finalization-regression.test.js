import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function makeIndexedDbMock({ orphan = true } = {}) {
  const rowsByStore = new Map([
    ['installments', orphan ? [{ key: 701, value: { customerId: 'C-1', saleId: 999 } }] : []]
  ]);
  const allStores = ['products', 'suppliers', 'sales', 'units', 'customers', 'installments', 'collection_notes', 'transactions', 'guarantors'];
  return {
    transaction(storeNames, mode) {
      assert.equal(mode, 'readonly');
      let pending = 0;
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
      const finishRequest = () => {
        pending -= 1;
        if (pending === 0) queueMicrotask(() => tx.oncomplete?.());
      };
      const schedule = (request, result) => {
        pending += 1;
        queueMicrotask(() => {
          request.result = result;
          request.onsuccess?.();
          finishRequest();
        });
        return request;
      };
      tx.objectStore = name => {
        assert.ok(storeNames.includes(name), `Unexpected object store ${name}`);
        const rows = rowsByStore.get(name) || [];
        return {
          count() { return schedule({}, rows.length); },
          get(key) { return schedule({}, rows.find(row => row.key === key)?.value); },
          openCursor() {
            const request = {};
            pending += 1;
            let index = 0;
            const emit = () => {
              const row = rows[index];
              if (!row) {
                request.result = null;
                request.onsuccess?.();
                finishRequest();
                return;
              }
              let continued = false;
              request.result = {
                primaryKey: row.key,
                value: row.value,
                continue() { continued = true; index += 1; queueMicrotask(emit); }
              };
              request.onsuccess?.();
              // A cursor that is not continued lets its readonly transaction finish.
              if (!continued) finishRequest();
            };
            queueMicrotask(emit);
            return request;
          }
        };
      };
      return tx;
    },
    close() { this.closed = true; },
    allStores
  };
}

function buildHarness({ storageThrows = false, orphan = true, persistent = true, stage5bStatus = 'review-required' } = {}) {
  const elements = new Map();
  const makeElement = id => {
    const element = {
      id, textContent: '', disabled: false, value: 0, listeners: {}, attributes: {},
      addEventListener(name, callback) { this.listeners[name] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; },
      classList: { add() {}, remove() {}, toggle() {} }
    };
    elements.set(id, element);
    return element;
  };
  for (const id of ['stage5c-run','stage5c-export','stage5c-status','stage5c-output','stage5c-progress-bar','stage5c-progress-label','stage5c-progress-percent','stage5c-progress-detail','stage5c-progress-elapsed']) makeElement(id);
  const progressPanel = { classList: { add() {}, remove() {}, toggle() {} } };
  const sourceDb = makeIndexedDbMock({ orphan });
  const hash = '0123456789abcdef-fixed-hmac';
  const stores = [
    { storeName: 'products', recordCount: 0, keyIndexHmac: 'zero-root' },
    { storeName: 'suppliers', recordCount: 0, keyIndexHmac: 'zero-root' },
    { storeName: 'sales', recordCount: 0, keyIndexHmac: 'zero-root' },
    { storeName: 'units', recordCount: 0 },
    { storeName: 'customers', recordCount: 0 },
    { storeName: 'installments', recordCount: orphan ? 1 : 0 },
    { storeName: 'collection_notes', recordCount: 0 },
    { storeName: 'transactions', recordCount: 0 },
    { storeName: 'guarantors', recordCount: 0 }
  ];
  const diagnostic = {
    sourceStore: 'installments', sourceField: 'saleId', targetStore: 'sales',
    sourceRecordOrdinal: 1, referenceValueType: 'number', sourceRecordKeyFingerprint: hash.slice(0, 16)
  };
  const report5 = {
    release: 'V9.3.68', reportComplete: true, runId: 'stage5b-run-1',
    sourceRevalidationPassed: true, recordFingerprintsMatched: true, integrityCheck: 'ok',
    sourceRecordCount: 1, sourceStoreCount: 1, relationshipFingerprintsMatched: true,
    storagePersistent: persistent, sqliteReadbackMatched: true, status: stage5bStatus, stores, relationshipDiagnostics: orphan ? [diagnostic] : [], relationshipDiagnosticsTotal: orphan ? 1 : 0, duplicateRecords: 0
  };
  const planStores = stores.map(item => ({ store: item.storeName, count: item.recordCount }));
  const report4 = { readOnlyPlan: { sourceDatabaseLabel: 'Brave test profile', sourceDatabaseVersion: 8, stores: planStores } };
  const stage5 = {
    SHADOW_DATABASE: 'shadow-probe.sqlite',
    readStoredReport: () => report5,
    readCheckpoint: async () => ({ cryptoKey: {}, runId: 'stage5b-run-1', sourceNameHmac: 'source-hmac' }),
    internals: {
      ZERO_HASH: 'zero-root',
      resolveFromStage4: async () => ({ name: 'brave-source', label: 'Brave test profile', version: 8 }),
      openExistingSource: async () => sourceDb,
      inspectSource: async () => ({ version: 8 }),
      comparePlan() {},
      validateCheckpoint: async () => true,
      readStoreBatch: async () => ({ items: [], total: 0, nextCursor: null }),
      chain: async () => 'zero-root',
      keyToken: () => 'key-token',
      hmac: async () => hash,
      canonicalize: value => JSON.stringify(value)
    }
  };
  const localData = new Map();
  const localStorage = {
    setItem(key, value) { if (storageThrows) throw new Error('storage quota unavailable'); localData.set(key, String(value)); },
    getItem(key) { return localData.get(key) ?? null; }
  };
  const windowObject = {
    BakryAppRelease: { version: 'V9.3.80' },
    BakrySQLiteShadowVerification: stage5,
    BakrySQLiteMigrationPlanner: { readStoredReport: () => report4 },
    BakrySQLiteBridge: {
      async request(action, args) {
        assert.equal(action, 'stage5b-shadow-readback-page');
        assert.equal(args.storeName, 'installments');
        return { rows: [{ ordinal: 1, recordKeyHmac: hash, recordHmac: hash }] };
      }
    },
    dispatchEvent() {}
  };
  const documentObject = {
    getElementById: id => elements.get(id) || null,
    querySelector: selector => selector === '.stage5c-progress' ? progressPanel : null
  };
  class CustomEvent { constructor(type) { this.type = type; } }
  const context = {
    window: windowObject, document: documentObject, localStorage, navigator: { storage: { persisted: async () => persistent } },
    setInterval, clearInterval, Date, Math, Number, String, Array, Map, Set, Promise, JSON, Error, Blob, URL,
    CustomEvent, console
  };
  vm.runInNewContext(read('js/data/sqlite-stage5c-legacy-audit.js'), context, { filename: 'sqlite-stage5c-legacy-audit.js' });
  return { windowObject, elements, localData, sourceDb };
}

test('Stage 5C completes finalization without leaking block-scoped orphan variables', async () => {
  const h = buildHarness();
  const report = await h.windowObject.BakrySQLiteStage5CLegacyAudit.run();
  assert.equal(report.reportStatus, 'completed');
  assert.equal(report.reportComplete, true);
  assert.equal(report.orphanCases.length, 1);
  assert.equal(report.orphanCases[0].classification, 'confirmed-dangling-reference');
  assert.equal(report.reportPersistence.saved, true);
  assert.equal(report.reportPersistence.verified, true);
  assert.equal(h.elements.get('stage5c-progress-bar').value, 100);
  assert.match(h.elements.get('stage5c-status').textContent, /1 حالة علاقات/);
  assert.match(h.elements.get('stage5c-status').textContent, /اكتمل Stage 5C للقراءة فقط/);
  assert.equal(h.sourceDb.closed, true);
  const stored = JSON.parse(h.localData.get('bakry_erp_stage5c_legacy_audit_v1'));
  assert.equal(stored.reportComplete, true);
  assert.equal(stored.orphanCases.length, 1);
});

test('Stage 5C never reports 100% when the completed report cannot be persisted and verified', async () => {
  const h = buildHarness({ storageThrows: true });
  const report = await h.windowObject.BakrySQLiteStage5CLegacyAudit.run();
  assert.equal(report.reportStatus, 'completed');
  assert.equal(report.reportComplete, true);
  assert.equal(report.reportPersistence.saved, false);
  assert.equal(report.reportPersistence.verified, false);
  assert.equal(report.progress.percent, 99);
  assert.equal(h.elements.get('stage5c-progress-bar').value, 99);
  assert.match(h.elements.get('stage5c-status').textContent, /تعذر حفظ التقرير/);
  assert.equal(h.elements.get('stage5c-export').disabled, false);
});


test('Stage 5C does not approve Stage 5B while persistent storage is unverified', async () => {
  const h = buildHarness({ orphan: false, persistent: false, stage5bStatus: 'passed' });
  const report = await h.windowObject.BakrySQLiteStage5CLegacyAudit.run();
  assert.equal(report.reportStatus, 'completed');
  assert.equal(report.orphanCases.length, 0);
  assert.equal(report.persistenceCheck.currentNavigatorPersisted, false);
  assert.equal(report.decision, 'persistence-recheck-required');
  assert.equal(report.reportPersistence.verified, true);
});


test('Stage 5C approves only a fully clean, persisted Stage 5B result', async () => {
  const h = buildHarness({ orphan: false, persistent: true, stage5bStatus: 'passed' });
  const report = await h.windowObject.BakrySQLiteStage5CLegacyAudit.run();
  assert.equal(report.reportStatus, 'completed');
  assert.equal(report.orphanCases.length, 0);
  assert.equal(report.stage5BRecheck.diagnosticsTotal, 0);
  assert.equal(report.stage5BRecheck.consistencyPassed, true);
  assert.equal(report.persistenceCheck.currentNavigatorPersisted, true);
  assert.equal(report.decision, 'passed-readonly-no-repair');
});
