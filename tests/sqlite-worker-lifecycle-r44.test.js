import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');
const read = relative => fs.readFileSync(path.join(projectRoot, relative), 'utf8');

function makeBridgeContext() {
  const lockState = { release: null, held: false };
  const workerInstances = [];
  class FakeBroadcastChannel { constructor(name) { this.name=name; this.listeners=new Set(); } addEventListener(type,fn){ if(type==='message') this.listeners.add(fn); } postMessage(){} close(){ this.listeners.clear(); } }
  class FakeWorker {
    constructor() { this.terminated = false; workerInstances.push(this); }
    postMessage(message) {
      const { requestId, action } = message;
      let result = {};
      if (action === 'hello') result = {
        workerVersion: '9.4.0-r44', bridgeProtocol: 10, workerType: 'DedicatedWorker',
        opfsSyncAccessHandle: true, originLockRequired: true, liveWritesEnabled: true,
        engineVersion: '3.55.0', storageBackend: null, storageBackends: []
      };
      else if (action === 'open-clean-database') result = {
        opened: true, databaseName: 'bakry_erp_clean_local_v1.sqlite',
        schemaVersion: 5, liveWritesEnabled: true, storageBackend: 'opfs-sahpool', availableStorageBackends: ['opfs-sahpool']
      };
      else if (action === 'open-database') result = { opened: true, databaseName: message.payload.databaseName, storageBackend: 'opfs-sahpool', engineVersion: '3.55.0', availableStorageBackends: ['opfs-sahpool'] };
      else if (action === 'database-integrity-check') result = { passed: true, integrityCheck: 'ok' };
      else if (action === 'license-db-read-atomic') result = { active: false, current: null, state: { installationId: message.payload.installationId, activeLicenseId: null } };
      else if (action === 'database-execute') result = [];
      else if (action === 'close-clean-database' || action === 'close-database' || action === 'license-db-close') result = { closed: true };
      else if (action === 'license-db-open') result = { opened: true, databaseName: 'bakry_local_licenses_v1.sqlite' };
      queueMicrotask(() => this.onmessage?.({ data: { requestId, ok: true, result } }));
    }
    terminate() { this.terminated = true; }
  }
  const navigator = {
    locks: {
      request: async (_name, _options, callback) => {
        if (lockState.held && _options?.ifAvailable) return callback(null);
        lockState.held = true;
        await callback({ name: 'mock-lock' });
        lockState.held = false;
      }
    }
  };
  const window = { isSecureContext: true, location: { href: 'https://example.test/app/' }, addEventListener() {} };
  const document = { currentScript: { src: 'https://example.test/app/js/data/sqlite-runtime-bridge.js' }, visibilityState: 'visible', addEventListener() {} };
  const context = vm.createContext({
    window, document, navigator, Worker: FakeWorker, BroadcastChannel: FakeBroadcastChannel, URL, Promise, Map, Set,
    Uint8Array, Uint32Array, Array, Object, String, Number, Boolean, Error, TypeError,
    JSON, Math, Date, RegExp, setTimeout, clearTimeout, setInterval:()=>1, clearInterval:()=>{}, queueMicrotask,
    isSecureContext: true
  });
  vm.runInContext(read('js/data/sqlite-runtime-bridge.js'), context, { filename: 'sqlite-runtime-bridge.js' });
  return { bridge: window.BakrySQLiteBridge, lockState, workerInstances, context, window };
}

test('license repository sends one atomic Worker request and never opens/closes the shared DB in separate calls', async () => {
  const calls = { open: 0, closeLicense: 0, closeWorker: 0, reads: 0 };
  const fakeBridge = {
    async openLicenseDatabase() { calls.open++; return { opened: true }; },
    async readLicenseState() { calls.reads++; return { active: true }; },
    async closeLicenseDatabase() { calls.closeLicense++; return { closed: true }; },
    async close() { calls.closeWorker++; return { closed: true }; }
  };
  const window = { BakrySQLiteBridge: fakeBridge };
  const context = vm.createContext({ window, Promise, TypeError, Error, RegExp, String, Object });
  vm.runInContext(read('js/data/sqlite-license-repository.js'), context, { filename: 'sqlite-license-repository.js' });
  const installationId = '123e4567-e89b-42d3-a456-426614174000';
  const result = await window.BakrySQLiteLicenseRepository.read(installationId);
  assert.equal(result.active, true);
  assert.deepEqual(calls, { open: 0, closeLicense: 0, closeWorker: 0, reads: 1 });
});

test('bridge reports actual worker/database state and survives license DB open/close', async () => {
  const { bridge, lockState, workerInstances } = makeBridgeContext();
  await bridge.connect();
  assert.equal(bridge.status().connected, true);
  assert.equal(bridge.status().liveWritesEnabled, true);
  assert.equal(bridge.status().businessDatabaseOpen, false);

  const opened = await bridge.openCleanDatabase();
  assert.equal(opened.opened, true);
  assert.equal(bridge.status().businessDatabaseOpen, true);
  assert.equal(bridge.status().operationalDatabaseName, 'bakry_erp_clean_local_v1.sqlite');
  assert.equal(bridge.status().storageBackend, 'opfs-sahpool');

  await bridge.openLicenseDatabase({ installationId: '123e4567-e89b-42d3-a456-426614174000' });
  await bridge.closeLicenseDatabase();
  assert.equal(bridge.status().connected, true);
  assert.equal(bridge.status().businessDatabaseOpen, true);
  assert.equal(workerInstances[0].terminated, false);

  await bridge.close();
  assert.equal(bridge.status().connected, false);
  assert.equal(bridge.status().liveWritesEnabled, false);
  assert.equal(bridge.status().businessDatabaseOpen, false);
  assert.equal(lockState.held, false);
});


test('full MotoDB login prerequisite: license inspection leaves the canonical business DB open and usable', async () => {
  const { bridge, context, window, workerInstances } = makeBridgeContext();
  const moto = { registerModule(_name, module) { Object.assign(this, module); } };
  window.MotoDB = moto;
  window.MotoDBStorageAdapter = {
    createSqliteDriver({ databaseName, bridge: runtimeBridge }) {
      return {
        databaseName, _closed: false,
        async initialize() { return runtimeBridge.openDatabase(databaseName); }
      };
    }
  };
  context.crypto = globalThis.crypto;
  vm.runInContext(read('js/data/moto-db-core.js'), context, { filename: 'moto-db-core.js' });
  vm.runInContext(read('js/data/sqlite-license-repository.js'), context, { filename: 'sqlite-license-repository.js' });

  await window.MotoDB.ensureReady();
  assert.equal(window.MotoDB._isDatabaseUsable(), true);
  const installationId = '123e4567-e89b-42d3-a456-426614174000';
  const license = await window.BakrySQLiteLicenseRepository.read(installationId);
  assert.equal(license.active, false);
  assert.equal(bridge.status().connected, true);
  assert.equal(bridge.status().businessDatabaseOpen, true);
  assert.equal(window.MotoDB._isDatabaseUsable(), true);
  await bridge.request('database-execute', { databaseName: window.MotoDB.dbName, operations: [], options: { mode: 'readonly' } });
  assert.equal(workerInstances.length, 1);
  assert.equal(workerInstances[0].terminated, false);
});

test('MotoDB reopens SQLite after page lifecycle closes the Worker instead of trusting stale readiness', async () => {
  const { bridge, context, window, workerInstances } = makeBridgeContext();
  const moto = { registerModule(_name, module) { Object.assign(this, module); } };
  window.MotoDB = moto;
  window.MotoDBStorageAdapter = {
    createSqliteDriver({ databaseName, bridge: runtimeBridge }) {
      return { databaseName, _closed: false, async initialize() { return runtimeBridge.openDatabase(databaseName); } };
    }
  };
  context.crypto = globalThis.crypto;
  vm.runInContext(read('js/data/moto-db-core.js'), context, { filename: 'moto-db-core.js' });
  await window.MotoDB.ensureReady();
  await bridge.close();
  assert.equal(window.MotoDB._isDatabaseUsable(), false);
  await window.MotoDB.ensureReady();
  assert.equal(window.MotoDB._isDatabaseUsable(), true);
  assert.equal(workerInstances.length, 2);
  assert.equal(bridge.status().businessDatabaseOpen, true);
});

test('MotoDB refuses stale readiness after the shared worker is gone', () => {
  const source = read('js/data/moto-db-core.js');
  assert.match(source, /state\.connected === true/);
  assert.match(source, /state\.businessDatabaseOpen === true/);
  assert.match(source, /state\.operationalDatabaseName === this\.dbName/);
});

test('service worker cache uses a new release namespace and exact versioned asset requests', () => {
  const sw = read('sw.js');
  assert.match(sw, /bakry-erp-local-v940-r44/);
  assert.match(sw, /ignoreSearch:\s*false/);
  assert.doesNotMatch(sw, /ignoreSearch:\s*true/);
  assert.match(sw, /release:\s*'V9\.4\.0'/);
});

test('settings page reports verified SQLite runtime state instead of a saved future preference', () => {
  const settings = read('js/modules/settings.js');
  assert.match(settings, /_refreshDbEngineRuntimeNote/);
  assert.match(settings, /businessDatabaseOpen !== true/);
  assert.doesNotMatch(settings, /محفوظ كاختيار مستقبلي فقط/);
  assert.match(settings, /لم يتم الرجوع إلى IndexedDB أو أي محرك بديل/);
});
