import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { assertDatabaseName } from '../../js/data/sqlite-storage-engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadRunner({ badIdentity = false } = {}) {
  const calls = [];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, textContent: '', disabled: false, dataset: {}, listeners: {},
        addEventListener(type, handler) { this.listeners[type] = handler; }
      });
    }
    return elements.get(id);
  };
  const report = {
    release: 'V9.3.86', stage: 'B5.1', status: 'passed',
    databaseName: 'bakry_erp_stage_b5_core_probe.sqlite',
    checks: [{ name: 'rollback', passed: true }],
    liveWritesEnabled: false, indexedDbTouched: false, motodbChanged: false
  };
  const bridge = {
    version: '9.3.90', protocolVersion: 5,
    status: () => ({ originLockHeld: true, liveWritesEnabled: false }),
    async connect() { calls.push('connect'); },
    async request(action, payload) {
      calls.push([action, payload]);
      if (action === 'hello') return {
        workerVersion: badIdentity ? '9.3.82' : '9.3.90', bridgeProtocol: 5,
        workerType: 'DedicatedWorker', originLockRequired: true,
        opfsSyncAccessHandle: true, liveWritesEnabled: false
      };
      if (action === 'stage-b5-core-probe') return structuredClone(report);
      throw new Error(`Unexpected action: ${action}`);
    },
    async openDatabase(name) { calls.push(['open', name]); return { opened: true, databaseName: name, liveWritesEnabled: false }; },
    async closeDatabase(name) { calls.push(['close', name]); return { closed: true }; }
  };
  const window = {
    BakryAppRelease: { version: 'V9.3.90' },
    BakrySQLiteBridge: bridge,
    dispatchEvent(event) { calls.push(['event', event.type]); }
  };
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
  const context = vm.createContext({ window, document: { getElementById: element }, CustomEvent, Date, JSON, String, Error, Promise });
  vm.runInContext(read('js/data/sqlite-stage-b5-core-tests.js'), context, { filename: 'sqlite-stage-b5-core-tests.js' });
  return { elements, calls, bridge };
}

test('V9.3.88 central release, bridge, worker and service-worker cache identities are synchronized', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.90'/);
  assert.match(read('js/data/sqlite-runtime-bridge.js'), /const VERSION = '9\.3\.90'/);
  assert.match(read('js/data/sqlite-db.dedicated-worker.js'), /WORKER_BUILD_VERSION = '9\.3\.90'/);
  assert.match(read('sw.js'), /bakry-erp-local-v9390-r1/);
  for (const file of ['sqlite-runtime-bridge.js','sqlite-db.dedicated-worker.js','sqlite-storage-engine.js','sqlite-stage-b5-core-tests.js']) {
    assert.ok(read('sw.js').includes(`${file}?v=${['sqlite-storage-engine.js'].includes(file) ? '9.3.89' : '9.3.90'}`), `${file} must be pre-cached with the current release or its unchanged asset version`);
  }
  for (const page of ['index.html','sqlite-test.html']) {
    assert.match(read(page), /app-release\.js\?v=9\.3\.90/);
  }
  assert.match(read('owner-app/index.html'), /app-release\.js\?v=9\.3\.89-r5/);
});

test('B5.1 worker confines CRUD tests to its own database and blocks generic writes', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(worker, /STAGE_B5_PROBE_DATABASE = 'bakry_erp_stage_b5_core_probe\.sqlite'/);
  assert.match(worker, /function assertStageB5ProbeDatabase\(/);
  assert.match(worker, /function assertStageB5GenericWritesDisabled\(/);
  assert.match(worker, /if \(action === 'stage-b5-core-probe'\) return runStageB5CoreProbe\(payload\)/);
  assert.match(worker, /executeOperations\(db, \[\{ store: 'outgoing_records', method: 'add'/);
  assert.match(worker, /mode: 'readonly'/);
  assert.match(worker, /mode: 'readwrite'/);
  assert.match(worker, /PRAGMA integrity_check/);
  assert.match(worker, /liveWritesEnabled: false/);
  assert.match(worker, /indexedDbTouched: false/);
  assert.match(worker, /sourceDatabaseCopied: false/);
});

test('B5.1 browser runner opens, tests, and closes only the dedicated probe database', async () => {
  const { elements, calls } = loadRunner();
  const button = elements.get('stage-b5-core-run');
  await button.listeners.click();
  assert.equal(button.disabled, false);
  assert.deepEqual(calls.filter(value => Array.isArray(value) && ['open','close'].includes(value[0])), [
    ['open','bakry_erp_stage_b5_core_probe.sqlite'],
    ['close','bakry_erp_stage_b5_core_probe.sqlite']
  ]);
  assert.ok(calls.some(value => Array.isArray(value) && value[0] === 'stage-b5-core-probe'));
  const output = JSON.parse(elements.get('stage-b5-core-output').textContent);
  assert.equal(output.status, 'passed');
  assert.equal(output.liveWritesEnabled, false);
  assert.equal(output.indexedDbTouched, false);
  assert.equal(elements.get('stage-b5-core-status').dataset.state, 'success');
});

test('B5.1 browser runner refuses a mismatched Worker before opening any database', async () => {
  const { elements, calls } = loadRunner({ badIdentity: true });
  const button = elements.get('stage-b5-core-run');
  await button.listeners.click();
  assert.equal(button.disabled, false);
  assert.equal(calls.some(value => Array.isArray(value) && value[0] === 'open'), false);
  const output = JSON.parse(elements.get('stage-b5-core-output').textContent);
  assert.equal(output.status, 'blocked-or-failed');
  assert.equal(output.productionDataTouched, false);
  assert.equal(elements.get('stage-b5-core-status').dataset.state, 'error');
});

test('B5.1 is exposed in diagnostics and is cached without enabling archived Stage 5 tools', () => {
  const html = read('sqlite-test.html');
  const sw = read('sw.js');
  assert.match(html, /Stage B5\.1 — اختبارات SQLite الأساسية المعزولة/);
  assert.match(html, /stage-b5-core-run/);
  assert.match(html, /sqlite-stage-b5-core-tests\.js\?v=9\.3\.90/);
  assert.match(sw, /sqlite-stage-b5-core-tests\.js\?v=9\.3\.90/);
  for (const id of ['stage4-run-readonly-plan','stage5b-run','stage5c-run']) {
    const button = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`));
    assert.ok(button && /disabled/.test(button[0]), `${id} remains archived`);
  }
  assert.match(html, /لا يقرأ أو يكتب قاعدة المعرض النظيفة ولا MotoDB أو IndexedDB/);
});

test('B5.1 exact probe database is allowed while arbitrary stage_b5 names remain blocked', () => {
  assert.equal(assertDatabaseName('bakry_erp_stage_b5_core_probe.sqlite'), 'bakry_erp_stage_b5_core_probe.sqlite');
  assert.equal(assertDatabaseName('bakry_erp_clean_local_v1.sqlite'), 'bakry_erp_clean_local_v1.sqlite');
  assert.throws(() => assertDatabaseName('bakry_erp_stage_b5_other.sqlite'), /اسم قاعدة SQLite/);
  assert.throws(() => assertDatabaseName('bakry_erp_stage_b5_core_probe_extra.sqlite'), /اسم قاعدة SQLite/);
});

