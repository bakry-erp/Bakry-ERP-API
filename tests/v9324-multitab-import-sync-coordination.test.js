import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const cloudSyncSource = fs.readFileSync(new URL('../../js/cloud-sync.js', import.meta.url), 'utf8');
const settingsSource = fs.readFileSync(new URL('../../js/modules/settings.js', import.meta.url), 'utf8');
const indexSource = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const swSource = fs.readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');

function createQueuedLockManager() {
  let tail = Promise.resolve();
  const requests = [];
  return {
    requests,
    async request(name, options, callback) {
      requests.push({ name, options: { ...options } });
      const previous = tail;
      let release;
      tail = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        return await callback({ name, mode: options.mode || 'exclusive' });
      } finally {
        release();
      }
    }
  };
}

function createCloudSyncHarness() {
  const locks = createQueuedLockManager();
  const window = { addEventListener() {}, document: {} };
  const MotoDB = { dbName:'bakry_erp_local_tenant_test', async ensureReady() { return true; }, async getOutbox() { return []; } };
  const context = {
    window,
    MotoDB,
    navigator: { onLine: true, locks },
    document: { getElementById() { return null; }, addEventListener() {} },
    crypto: webcrypto,
    URL,
    Date,
    Set,
    Map,
    Promise,
    Error,
    TypeError,
    Math,
    JSON,
    structuredClone,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  vm.runInNewContext(cloudSyncSource, context, { filename: 'cloud-sync.js' });
  return { CloudSync: window.CloudSync, locks, context };
}

test('same-origin import and cloud sync share one exclusive cross-tab lock', async () => {
  const { CloudSync, locks } = createCloudSyncHarness();
  const sequence = [];
  const importTask = CloudSync.withSyncLock(async () => {
    sequence.push('import-start');
    await new Promise(resolve => setTimeout(resolve, 15));
    sequence.push('import-end');
  });
  const syncTask = CloudSync.withSyncLock(async () => {
    sequence.push('sync');
  });
  const [importResult, syncResult] = await Promise.all([importTask, syncTask]);
  assert.equal(importResult.acquired, true);
  assert.equal(syncResult.acquired, true);
  assert.deepEqual(sequence, ['import-start', 'import-end', 'sync']);
  assert.equal(locks.requests.length, 2);
  assert.ok(locks.requests.every(item => item.name.startsWith('bakry-erp-cloud-sync:')));
});

test('periodic sync uses the shared exclusive lock and retries when another tab owns it', async () => {
  const { CloudSync, locks } = createCloudSyncHarness();
  CloudSync.active = true;
  CloudSync.token = 'test-token';
  CloudSync.apiBase = 'https://example.test';
  let ran = false;
  CloudSync._syncExclusive = async () => { ran = true; return true; };
  CloudSync.schedule = () => {};
  const result = await CloudSync.sync();
  assert.equal(result, true);
  assert.equal(ran, true);
  assert.match(locks.requests[0].name, /^bakry-erp-cloud-sync:/);
  assert.equal(locks.requests[0].options.ifAvailable, true);
});

test('JSON import is serialized, reconciles cloud first and never trusts backup revision metadata', () => {
  assert.match(settingsSource, /const lockTask = async \(\) =>/);
  assert.match(settingsSource, /CloudSync\.isActive\(\)[\s\S]*?CloudSync\.withImportLock\(lockTask, importLockOptions\)/);
  assert.match(settingsSource, /BakryBackupImportCoordinator\.withImportLock\(lockTask, importLockOptions\)/);
  assert.match(settingsSource, /await CloudSync\._syncExclusive\(\{onProgress:/);
  assert.match(settingsSource, /const remoteSnapshot = await CloudSync\.fetchAll\(\{onProgress:/);
  assert.match(settingsSource, /delete recCopy\._cloudUuid;\s*delete recCopy\._cloudRevision;/);
  assert.match(settingsSource, /recCopy\._cloudRevision = 0;/);
  assert.match(settingsSource, /if \(importedCloudUuid\) cloudIdentityByStore/);
  assert.match(settingsSource, /cloudIdentityByStore/);
});

test('PWA and browser request the same updated sync/import assets', () => {
  assert.match(indexSource, /js\/cloud-sync\.js\?v=9\.3\.55/);
  assert.match(indexSource, /js\/modules\/settings\.js\?v=9\.3\.88/);
  assert.match(swSource, /bakry-erp-local-v93/);
  assert.match(swSource, /js\/cloud-sync\.js\?v=9\.3\.55/);
  assert.match(swSource, /js\/modules\/settings\.js\?v=9\.3\.88/);
});

test('sync waits instead of starting a second writer while the import tab owns the lock', async () => {
  const { CloudSync, context } = createCloudSyncHarness();
  context.navigator.locks = { async request(_name, _options, callback) { return callback(null); } };
  CloudSync.active = true;
  CloudSync.token = 'test-token';
  CloudSync.apiBase = 'https://example.test';
  let ran = false;
  let retryDelay = 0;
  CloudSync._syncExclusive = async () => { ran = true; };
  CloudSync.schedule = delay => { retryDelay = delay; };
  const result = await CloudSync.sync();
  assert.equal(result, false);
  assert.equal(ran, false);
  assert.equal(retryDelay, 1200);
});

test('cloud bootstrap and restore also use the same lock to avoid racing with JSON imports', () => {
  assert.match(cloudSyncSource, /async restoreLocalReplicaFromCloud\(\)[\s\S]*?withSyncLock\(async\s*\(\)\s*=>/);
  assert.match(cloudSyncSource, /async bootstrap\(\)[\s\S]*?withSyncLock\(async\s*\(\)\s*=>/);
});
