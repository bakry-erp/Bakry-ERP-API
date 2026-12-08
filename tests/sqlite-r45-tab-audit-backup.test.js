import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function makeSharedBrowserHarness() {
  const channelGroups = new Map();
  const lockState = { held: false, owner: null };
  const workers = [];
  let clientCounter = 0;
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.listeners = new Set();
      const group = channelGroups.get(name) || new Set();
      group.add(this); channelGroups.set(name, group);
    }
    addEventListener(type, callback) { if (type === 'message') this.listeners.add(callback); }
    postMessage(data) {
      const group = channelGroups.get(this.name) || new Set();
      for (const peer of group) if (peer !== this) queueMicrotask(() => {
        for (const listener of peer.listeners) listener({ data });
      });
    }
    close() { channelGroups.get(this.name)?.delete(this); this.listeners.clear(); }
  }
  class FakeWorker {
    constructor(url, options) { this.url = url; this.options = options; this.terminated = false; workers.push(this); }
    postMessage(message) {
      const { requestId, action, payload = {} } = message;
      let result = {};
      if (action === 'hello') result = {
        workerVersion: '9.4.1-r45', bridgeProtocol: 11, workerType: 'DedicatedWorker',
        opfsSyncAccessHandle: true, originLockRequired: true, liveWritesEnabled: true,
        engineVersion: '3.55.0', storageBackend: 'opfs-sahpool', storageBackends: ['opfs-sahpool']
      };
      else if (action === 'open-clean-database' || action === 'open-database') result = {
        opened: true, databaseName: payload.databaseName || 'bakry_erp_clean_local_v1.sqlite',
        schemaVersion: 5, liveWritesEnabled: true, storageBackend: 'opfs-sahpool', availableStorageBackends: ['opfs-sahpool']
      };
      else if (action === 'database-execute') result = [{ committed: true, rowsAffected: 1 }];
      else if (action === 'database-integrity-check') result = { passed: true, integrityCheck: 'ok' };
      else if (action === 'license-db-open') result = { opened: true, databaseName: 'bakry_local_licenses_v1.sqlite' };
      else if (action === 'license-db-close' || action === 'close-database' || action === 'close-clean-database') result = { closed: true };
      queueMicrotask(() => this.onmessage?.({ data: { requestId, ok: true, result } }));
    }
    terminate() { this.terminated = true; }
  }
  const navigator = {
    locks: {
      request: async (_name, options, callback) => {
        if (lockState.held && options?.ifAvailable) return callback(null);
        if (lockState.held) throw Object.assign(new Error('Lock already held'), { name: 'LockNotAvailableError' });
        lockState.held = true;
        try { return await callback({ name: _name, owner: lockState.owner }); }
        finally { lockState.held = false; lockState.owner = null; }
      }
    }
  };
  function createTab() {
    const events = [];
    const window = {
      isSecureContext: true,
      location: { href: 'https://erp.example.test/app/' },
      addEventListener() {},
      dispatchEvent(event) { events.push(event); return true; }
    };
    class FakeCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
    const documentListeners = new Map();
    const document = {
      currentScript: { src: 'https://erp.example.test/app/js/data/sqlite-runtime-bridge.js' },
      visibilityState: 'visible',
      addEventListener(type, callback) { const set = documentListeners.get(type) || new Set(); set.add(callback); documentListeners.set(type, set); },
      dispatchEvent(event) { for (const callback of documentListeners.get(event.type) || []) callback(event); return true; }
    };
    const context = vm.createContext({
      window, document, navigator, Worker: FakeWorker, BroadcastChannel: FakeBroadcastChannel,
      CustomEvent: FakeCustomEvent, URL, Promise, Map, Set, Uint8Array, Uint32Array,
      Array, Object, String, Number, Boolean, Error, TypeError, JSON, Math, Date, RegExp,
      setTimeout, clearTimeout, setInterval: () => ++clientCounter, clearInterval: () => {}, queueMicrotask,
      crypto: { randomUUID: () => `test-client-${++clientCounter}` }
    });
    vm.runInContext(read('js/data/sqlite-runtime-bridge.js'), context, { filename: 'sqlite-runtime-bridge.js' });
    return { bridge: window.BakrySQLiteBridge, window, document, events, context };
  }
  return { createTab, workers, lockState };
}

test('two same-origin tabs share one SQLite Worker and proxy writes through the owner', async () => {
  const harness = makeSharedBrowserHarness();
  const owner = harness.createTab();
  const client = harness.createTab();

  await owner.bridge.connect();
  assert.equal(owner.bridge.status().bridgeMode, 'owner');
  await owner.bridge.openCleanDatabase();

  await client.bridge.connect();
  assert.equal(client.bridge.status().bridgeMode, 'client');
  await client.bridge.openCleanDatabase();
  assert.equal(client.bridge.status().sharedOwnerConnected, true);
  assert.equal(client.bridge.status().businessDatabaseOpen, true);
  assert.equal(harness.workers.length, 1, 'the client must never create a second Worker');

  await client.bridge.request('database-execute', {
    databaseName: 'bakry_erp_clean_local_v1.sqlite',
    operations: [{ store: 'customers', method: 'add', value: { id: 71 } }],
    options: { mode: 'readwrite' }
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(owner.events.some(event => event.type === 'bakry:sqlite-change'));
  assert.ok(client.events.some(event => event.type === 'bakry:sqlite-change'));
  assert.equal(harness.workers.length, 1);

  await owner.bridge.close();
  await client.bridge.connect();
  assert.equal(client.bridge.status().bridgeMode, 'owner', 'a surviving tab must be able to become the new owner');
  assert.equal(harness.workers.length, 2);
  await client.bridge.close();
});


test('a hidden owner cooperatively releases the OPFS lock so a foreground tab can take over', async () => {
  const harness = makeSharedBrowserHarness();
  const owner = harness.createTab();
  await owner.bridge.connect();
  await owner.bridge.openCleanDatabase();
  assert.equal(owner.bridge.status().bridgeMode, 'owner');

  owner.document.visibilityState = 'hidden';
  owner.document.dispatchEvent({ type: 'visibilitychange' });
  for (let i = 0; i < 30 && owner.bridge.status().bridgeMode !== 'idle'; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(owner.bridge.status().bridgeMode, 'idle');
  assert.equal(harness.lockState.held, false, 'the hidden owner must release Web Lock after draining requests');
  assert.equal(harness.workers[0].terminated, true);

  const foreground = harness.createTab();
  await foreground.bridge.connect();
  assert.equal(foreground.bridge.status().bridgeMode, 'owner');
  assert.equal(harness.workers.length, 2);
});

test('audit page refreshes from SQLite change events and polls only while active', () => {
  const audit = read('js/modules/audit.js');
  const html = read('index.html');
  assert.match(audit, /bakry:sqlite-change/);
  assert.match(audit, /setInterval\(\(\)=>\{/);
  assert.match(audit, /this\._isActive\(\) && document\.visibilityState!=='hidden'/);
  assert.match(audit, /this\.render\(true\)/);
  assert.match(audit, /Date\.parse/);
  assert.match(html, /id="audit-live-status"/);
  assert.match(read('js/modules/auth-login-controller.js'), /await App\.logActivity\('تسجيل الدخول'/);
  assert.match(read('js/modules/auth.js'), /await App\.logActivity\('تسجيل الخروج'/);
});

test('every installment in bulk payment gets its own audit row in the same SQLite commit', () => {
  const records = read('js/data/moto-db-records.js');
  const start = records.indexOf('async _applyInstallmentPaymentBatchUnlocked');
  const end = records.indexOf('async applyInstallmentPaymentBatch', start);
  const payment = records.slice(start, end);
  assert.match(payment, /const paymentAudits = preparedInstallments\.map/);
  assert.match(payment, /one audit row per installment/i);
  assert.match(payment, /...paymentAudits\.map\(row=>\(\{store:'audit_logs',method:'add',value:row\}\)\)/);
  assert.match(payment, /await this\.getStorageDriver\(\)\.commitBatch\(\{/);
  assert.match(records, /_createAutomaticAudit\(name, method, rows, options = \{\}\)/);
});

test('SQLite export measures reclaimable pages and vacuums only when material free space exists', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const backup = read('js/backup/sqlite-backup-engine.js');
  const local = read('js/backup/local-backup-engine.js');
  assert.match(worker, /PRAGMA page_size/);
  assert.match(worker, /PRAGMA page_count/);
  assert.match(worker, /PRAGMA freelist_count/);
  assert.match(worker, /before\.freePages >= 64 && before\.freeRatio >= 0\.05/);
  assert.match(worker, /db\.exec\(\{ sql: 'VACUUM;' \}\)/);
  assert.match(worker, /PRAGMA integrity_check/);
  assert.match(backup, /database-storage-stats/);
  assert.match(backup, /SHA-256/);
  assert.match(local, /verified-manifest-only/);
  assert.match(local, /verified-manifest-only/);
  assert.match(local, /manifest contains no customer, sale, installment, or audit row bodies/);
  assert.match(local, /pruneBackupSnapshots\(1\)/);
});

test('JSON and SQLite backup artifacts use the same requested timestamp', () => {
  const settings = read('js/modules/settings.js');
  const sqlite = read('js/backup/sqlite-backup-engine.js');
  assert.match(settings, /const backupAt = new Date\(\)/);
  assert.match(settings, /now: backupAt/);
  assert.match(settings, /createdAt: backupAt/);
  assert.match(settings, /const now = backupAt/);
  assert.match(settings, /sqlite-backup-size-diagnostics/);
  assert.match(settings, /report\.textContent = `آخر فحص لنسخة SQLite/);
  assert.match(sqlite, /createdAt = new Date\(\)/);
  assert.match(read('index.html'), /id="sqlite-backup-size-diagnostics"/);
});

