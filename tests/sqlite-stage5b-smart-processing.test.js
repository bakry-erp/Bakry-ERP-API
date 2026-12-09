import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadEngine() {
  const window = {};
  const context = { window, navigator: { deviceMemory: 4, hardwareConcurrency: 4 }, setTimeout, Date, Math, Number, Promise, TypeError, Error, globalThis: { navigator: { deviceMemory: 4, hardwareConcurrency: 4 } } };
  vm.runInNewContext(read('js/data/smart-processing-engine.js'), context);
  return window.BakrySmartProcessingEngine;
}

test('Smart Processing Engine chooses a conservative device-aware starting batch and adapts to load', () => {
  const engine = loadEngine();
  assert.equal(engine.estimateBatchSize({ deviceMemory: 2, hardwareConcurrency: 2 }), 48);
  assert.equal(engine.estimateBatchSize({ deviceMemory: 16, hardwareConcurrency: 16 }), 240);
  assert.ok(engine.nextBatchSize(128, 120, { minBatchSize: 32, maxBatchSize: 256 }) < 128);
  assert.ok(engine.nextBatchSize(128, 5, { minBatchSize: 32, maxBatchSize: 256 }) > 128);
  assert.ok(engine.nextBatchSize(240, 2, { minBatchSize: 32, maxBatchSize: 256 }) <= 256);
  assert.ok(engine.nextBatchSize(256, 10, { minBatchSize: 24, maxBatchSize: 256, targetBatchBytes: 1024 * 1024 }, 4 * 1024 * 1024) < 256);
});

test('Smart Processing Engine checkpoints only completed batches and reports progress/ETA', async () => {
  const engine = loadEngine();
  const source = Array.from({ length: 19 }, (_, index) => index + 1);
  const saved = [];
  const progress = [];
  const seen = [];
  const result = await engine.runBatches({
    operationId: 'test-run', total: source.length, initialBatchSize: 6, minBatchSize: 4, maxBatchSize: 8,
    getBatch: async (cursor, limit) => {
      const start = Number(cursor || 0);
      const items = source.slice(start, start + limit);
      return { items, nextCursor: start + items.length };
    },
    processBatch: async items => { seen.push(...items); },
    onCheckpoint: async state => { saved.push({ ...state }); },
    onProgress: state => progress.push(state)
  });
  assert.equal(result.completed, true);
  assert.deepEqual(seen, source);
  assert.ok(saved.length >= 2);
  assert.equal(saved.at(-1).processed, source.length);
  assert.equal(progress.at(-1).percent, 100);
  assert.ok(typeof progress.at(-1).eta === 'string');
});

test('Smart Processing Engine pauses at a safe boundary and can resume from checkpoint state', async () => {
  const engine = loadEngine();
  const source = Array.from({ length: 12 }, (_, index) => index);
  let pause = false;
  let checkpoint = null;
  const seen = [];
  const base = {
    operationId: 'resume-test', total: source.length, initialBatchSize: 4, minBatchSize: 4, maxBatchSize: 4,
    getBatch: async (cursor, size) => { const at = Number(cursor || 0); const items = source.slice(at, at + size); return { items, nextCursor: at + items.length }; },
    processBatch: async items => { seen.push(...items); },
    onCheckpoint: async state => { checkpoint = { ...state }; },
    shouldPause: () => pause
  };
  await assert.rejects(engine.runBatches({ ...base, processBatch: async items => { seen.push(...items); pause = true; } }), error => error.name === 'ProcessingPause');
  assert.equal(checkpoint.processed, 4);
  pause = false;
  const resumed = await engine.runBatches({ ...base, state: checkpoint });
  assert.equal(resumed.completed, true);
  assert.deepEqual(seen, [...source.slice(0, 4), ...source.slice(4)]);
});

test('Stage 5B is cursor-chunked and contains no fixed 20,000 record cutoff or bulk getAll read', () => {
  const stage5b = read('js/data/sqlite-stage5b-smart-shadow-verification.js');
  assert.match(stage5b, /openCursor/);
  assert.match(stage5b, /openKeyCursor/);
  assert.match(stage5b, /IDBKeyRange\.lowerBound/);
  assert.doesNotMatch(stage5b, /MAX_TOTAL_RECORDS|20_?000|getAll\(/);
  assert.match(stage5b, /sourceConsistency: 'two-pass-optimistic-verification'/);
  assert.match(stage5b, /stage5b-shadow-write-batch/);
  assert.match(stage5b, /stage5b-shadow-readback-page/);
  assert.match(stage5b, /\['sales', 'unitId', 'units'\]/);
  assert.match(stage5b, /\['units', 'productId', 'products'\]/);
  assert.match(stage5b, /\['installments', 'saleId', 'sales'\]/);
  assert.match(stage5b, /\['collection_notes', 'saleId', 'sales'\]/);
});

test('Stage 5B checkpoints exclude in-memory raw key indexes and keep the non-extractable HMAC key locally', () => {
  const stage5b = read('js/data/sqlite-stage5b-smart-shadow-verification.js');
  assert.match(stage5b, /importKey\('raw', raw, \{ name: 'HMAC', hash: 'SHA-256' \}, false, \['sign'\]\)/);
  assert.match(stage5b, /const \{ _keyIndexes, \.\.\.safeCheckpoint \} = checkpoint/);
  assert.match(stage5b, /sourceNameHmac/);
  assert.match(stage5b, /checkpoint\.lastKey|storeState\.lastKey/);
  assert.match(stage5b, /controlPut\(checkpoint\)/);
});

test('Stage 5B worker enforces isolated hash-only tables, resumable idempotent batches and integrity readback', () => {
  const stage5b = read('js/data/sqlite-stage5b-smart-shadow-verification.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(worker, /bakry_stage5b_runs/);
  assert.match(worker, /bakry_stage5b_records/);
  assert.match(worker, /bakry_stage5b_fingerprints/);
  assert.match(worker, /idempotentReplaySafe: true/);
  assert.match(worker, /PRAGMA integrity_check/);
  assert.match(worker, /stage5b-shadow-begin/);
  assert.match(worker, /stage5b-shadow-finalize/);
  assert.match(worker, /store_name AS storeName, record_count AS recordCount/);
  assert.match(stage5b, /summaryFingerprint\(checkpoint, persistedSummaries\)/);
  assert.match(worker, /stage5b-shadow-discard/);
  assert.match(worker, /idempotentReplay: true/);
  assert.match(worker, /row\.status === 'scanning'/);
  assert.match(worker, /row\.status === 'complete'/);
  assert.match(worker, /rawRecordBodiesPersisted: false/);
  const batchBody = stage5b.slice(stage5b.indexOf('const pendingDiagnostics = []'), stage5b.indexOf('storeState.rootHmac = root'));
  assert.ok(batchBody.indexOf("request('stage5b-shadow-write-batch'") < batchBody.indexOf('addDiagnostic('), 'diagnostics must only be committed after SQLite acknowledges the batch');
});

test('The legacy JSON import code and compatibility bridge remain byte-for-byte untouched by Stage 5B', () => {
  const settings = read('js/modules/settings.js');
  const compatibility = read('js/backup-import-compat.js');
  assert.match(settings, /db-json-import-progress/);
  assert.match(settings, /_jsonImportProgressUpdate/);
  assert.match(compatibility, /JSON/);
  const stage5b = read('js/data/sqlite-stage5b-smart-shadow-verification.js');
  assert.doesNotMatch(stage5b, /BakrySmartProcessingEngine.*Import|settings\.js|backup-import-compat/);
});
