import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function makeRunner({ badIdentity = false } = {}) {
  const elements = new Map();
  const calls = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, textContent: '', disabled: false, dataset: {}, listeners: {},
      addEventListener(type, handler) { this.listeners[type] = handler; }
    });
    return elements.get(id);
  };
  let lockHeld = false;
  let connected = false;
  let open = false;
  let restarts = 0;
  const locks = {
    async request(name, options, callback) {
      assert.equal(name, 'bakry-erp-sqlite-opfs-owner-v1');
      assert.equal(options.mode, 'exclusive');
      assert.equal(options.ifAvailable, true);
      if (lockHeld) return callback(null);
      lockHeld = true;
      try { return await callback({ name }); }
      finally { lockHeld = false; }
    }
  };
  const hello = () => ({
    workerVersion: badIdentity ? '9.3.84' : '9.3.91',
    bridgeProtocol: 5, workerType: 'DedicatedWorker', originLockRequired: true,
    opfsSyncAccessHandle: true, liveWritesEnabled: false
  });
  const bridge = {
    version: '9.3.91', protocolVersion: 5, lockName: 'bakry-erp-sqlite-opfs-owner-v1',
    status: () => ({ connected, originLockHeld: lockHeld, originLockReleasePending: false, liveWritesEnabled: false }),
    async connect() { calls.push('connect'); connected = true; lockHeld = true; return true; },
    async request(action, payload = {}, timeoutMs) {
      calls.push([action, payload, timeoutMs]);
      if (action === 'hello') return hello();
      if (action === 'stage-b52-stability-probe' && payload.phase === 'prepare') {
        return { phase: 'prepared', runId: payload.runId, cleanedInterruptedFixtures: 0, performance: { rows: 40, verifiedRows: 40, sequenceSum: 780, elapsedMs: 2.4 } };
      }
      if (action === 'stage-b52-stability-probe' && payload.phase === 'verify-and-clean') {
        return {
          status: 'passed', cleanupSucceeded: true, integrityCheck: 'ok',
          checks: [
            { name: 'استمرار السجل بعد إعادة التشغيل', passed: true, detail: 'persisted' },
            { name: 'اختبار أداء SQLite المعزول', passed: true, detail: '40 rows' },
            { name: 'Rollback بعد خطأ مفتاح مكرر', passed: true, detail: 'rolled back' },
            { name: 'سلامة SQLite بعد إعادة الفتح', passed: true, detail: 'ok' },
            { name: 'تنظيف ملفات الاختبار', passed: true, detail: 'clean' }
          ]
        };
      }
      if (action === 'stage-b52-timeout-probe') {
        const error = new Error('timeout'); error.name = 'TimeoutError'; throw error;
      }
      if (action === 'stage-b52-intentional-invalid-action') throw new Error('طلب غير معروف لمحرك SQLite');
      throw new Error(`Unexpected action: ${action}`);
    },
    async openDatabase(name) { calls.push(['open', name]); open = true; return { opened: true, databaseName: name, storageBackend: 'opfs-sahpool', storageBackendProfileLocked: true, storageBackendFallbackUsed: false, liveWritesEnabled: false }; },
    async closeDatabase(name) { calls.push(['close', name]); open = false; return { closed: true }; },
    async close() { calls.push('bridge-close'); connected = false; await Promise.resolve(); lockHeld = false; restarts += 1; return { closed: true, originLockReleased: true }; }
  };
  const window = { BakryAppRelease: { version: 'V9.3.91' }, BakrySQLiteBridge: bridge, dispatchEvent(event) { calls.push(['event', event.type]); } };
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
  const context = vm.createContext({
    window, navigator: { locks }, document: { getElementById: element }, CustomEvent,
    Date, JSON, String, Error, Promise, Math, globalThis: { crypto: { randomUUID: () => '12345678-1234-1234-1234-123456789abc' } }
  });
  vm.runInContext(read('js/data/sqlite-stage-b52-stability-tests.js'), context, { filename: 'sqlite-stage-b52-stability-tests.js' });
  return { elements, calls, bridge, get restarts() { return restarts; }, get open() { return open; } };
}

test('V9.3.88 central version, worker protocol, B5.2 page and cache references are synchronized', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.93'/);
  assert.match(read('js/data/sqlite-runtime-bridge.js'), /const VERSION = '9\.3\.91'/);
  assert.match(read('js/data/sqlite-runtime-bridge.js'), /const PROTOCOL_VERSION = 5/);
  assert.match(read('js/data/sqlite-db.dedicated-worker.js'), /WORKER_BUILD_VERSION = '9\.3\.91'/);
  assert.match(read('js/data/sqlite-db.dedicated-worker.js'), /bridgeProtocol: 5/);
  assert.match(read('sw.js'), /bakry-erp-local-v9393-r31/);
  assert.match(read('sw.js'), /sqlite-stage-b52-stability-tests\.js\?v=9\.3\.90/);
  assert.match(read('sw.js'), /sqlite-stage-b52-stability-probe\.js\?v=9\.3\.91/);
  assert.match(read('sqlite-test.html'), /stage-b52-run/);
  assert.match(read('sqlite-test.html'), /sqlite-stage-b52-stability-tests\.js\?v=9\.3\.90/);
});

test('B5.2 worker actions are restricted to the isolated B5 probe database', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const probe = read('js/data/sqlite-stage-b52-stability-probe.js');
  assert.match(worker, /payload\.databaseName !== STAGE_B52_DATABASE/);
  assert.match(worker, /runStageB52StabilityProbe\(requireOperationalDatabase\(payload\.databaseName\), payload\)/);
  assert.match(probe, /STAGE_B52_DATABASE = 'bakry_erp_stage_b5_core_probe\.sqlite'/);
  assert.match(probe, /function cleanInterruptedFixtures/);
  assert.match(probe, /PRAGMA integrity_check/);
  assert.match(probe, /BEGIN IMMEDIATE/);
  assert.match(probe, /DELETE FROM/);
  assert.doesNotMatch(probe, /bakry_erp_clean_local_v1/);
});

test('B5.2 browser runner verifies lock contention, worker recreation, reopen and recovery', async () => {
  const runtime = makeRunner();
  const { elements, calls, bridge } = runtime;
  const button = elements.get('stage-b52-run');
  await button.listeners.click();
  assert.equal(button.disabled, false);
  const report = JSON.parse(elements.get('stage-b52-output').textContent);
  assert.equal(report.release, 'V9.3.91');
  assert.equal(report.stage, 'B5.2');
  assert.equal(report.status, 'passed');
  assert.ok(report.checks.length >= 12);
  assert.ok(report.checks.every(check => check.passed));
  assert.equal(report.liveWritesEnabled, false);
  assert.equal(report.productionDataTouched, false);
  assert.equal(report.indexedDbTouched, false);
  assert.equal(report.originLockReleasedByBridge, true);
  assert.equal(report.originLockReleasedAtEnd, true);
  assert.equal(runtime.restarts, 2);
  assert.equal(runtime.open, false);
  assert.equal(bridge.status().connected, false);
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'stage-b52-timeout-probe'));
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'stage-b52-intentional-invalid-action'));
});

test('B5.2 refuses a stale worker identity before opening SQLite', async () => {
  const { elements, calls } = makeRunner({ badIdentity: true });
  const button = elements.get('stage-b52-run');
  await button.listeners.click();
  const report = JSON.parse(elements.get('stage-b52-output').textContent);
  assert.equal(report.status, 'blocked-or-failed');
  assert.equal(calls.some(call => Array.isArray(call) && call[0] === 'open'), false);
  assert.equal(report.productionDataTouched, false);
  assert.equal(report.liveWritesEnabled, false);
});

test('B5.2 SQL lifecycle probe persists, rolls back and cleans up against native SQLite when available', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch (_) { t.skip('Node runtime does not expose node:sqlite; browser OPFS test remains the field verification.'); return; }
  const os = await import('node:os');
  const fsModule = await import('node:fs');
  const { join } = await import('node:path');
  const directory = fsModule.mkdtempSync(join(os.tmpdir(), 'bakry-b52-'));
  const databasePath = join(directory, 'probe.sqlite');
  class Adapter {
    constructor(database) { this.database = database; }
    exec({ sql, bind = [], resultRows } = {}) {
      const statement = String(sql).trim();
      if (/^(SELECT|PRAGMA)\b/i.test(statement)) {
        const rows = this.database.prepare(statement).all(...bind);
        if (resultRows) resultRows.push(...rows);
        return;
      }
      if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(statement) || !bind.length) this.database.exec(statement);
      else this.database.prepare(statement).run(...bind);
    }
    close() { this.database.close(); }
  }
  try {
    let db = new Adapter(new DatabaseSync(databasePath));
    const interruptedId = 'b52-11111111-1111-1111-1111-111111111111';
    const first = await import('../../js/data/sqlite-stage-b52-stability-probe.js');
    const preparedInterrupted = first.runStageB52StabilityProbe(db, {
      phase: 'prepare', databaseName: first.STAGE_B52_DATABASE, runId: interruptedId
    });
    assert.equal(preparedInterrupted.phase, 'prepared');
    db.close();

    db = new Adapter(new DatabaseSync(databasePath));
    const runId = 'b52-22222222-2222-2222-2222-222222222222';
    const prepared = first.runStageB52StabilityProbe(db, {
      phase: 'prepare', databaseName: first.STAGE_B52_DATABASE, runId
    });
    assert.equal(prepared.cleanedInterruptedFixtures, 41);
    db.close();

    db = new Adapter(new DatabaseSync(databasePath));
    const verified = first.runStageB52StabilityProbe(db, {
      phase: 'verify-and-clean', databaseName: first.STAGE_B52_DATABASE, runId
    });
    assert.equal(verified.status, 'passed');
    assert.equal(verified.integrityCheck, 'ok');
    assert.equal(verified.cleanupSucceeded, true);
    db.close();
  } finally {
    fsModule.rmSync(directory, { recursive: true, force: true });
  }
});
