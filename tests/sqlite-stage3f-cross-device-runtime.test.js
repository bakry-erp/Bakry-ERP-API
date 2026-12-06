import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const source = fs.readFileSync(path.join(root, 'js/data/sqlite-runtime-bridge.js'), 'utf8');

function createEnvironment(lockManager) {
  class FakeWorker {
    constructor(url, options) {
      this.url = String(url);
      this.options = options;
      FakeWorker.instances.push(this);
    }
    postMessage(message) {
      const result = {
        workerVersion: '9.3.87', workerType: 'DedicatedWorker',
        opfsSyncAccessHandle: true, runtimeVersion: '3.54.1-build1',
        engineVersion: '1.0.0', bridgeProtocol: 4, originLockRequired: true,
        liveWritesEnabled: false
      };
      queueMicrotask(() => this.onmessage?.({ data: { requestId: message.requestId, ok: true, result } }));
    }
    terminate() { this.terminated = true; }
  }
  FakeWorker.instances = [];
  const windowObject = {
    isSecureContext: true,
    location: { href: 'https://bakry-erp.github.io/Bakry-erp/' },
    addEventListener() {}
  };
  const context = {
    window: windowObject,
    navigator: { locks: lockManager },
    document: { currentScript: { src: 'https://bakry-erp.github.io/Bakry-erp/js/data/sqlite-runtime-bridge.js' } },
    Worker: FakeWorker,
    URL,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
    Map,
    Error,
    Boolean,
    String,
    JSON
  };
  vm.runInNewContext(source, context);
  return { bridge: windowObject.BakrySQLiteBridge, FakeWorker };
}

test('direct worker bridge holds one same-origin lock and releases it when closed', async () => {
  let held = false;
  let currentRelease = null;
  const locks = {
    async request(name, options, callback) {
      assert.equal(name, 'bakry-erp-sqlite-opfs-owner-v1');
      assert.equal(options.mode, 'exclusive');
      assert.equal(options.ifAvailable, true);
      if (held) return callback(null);
      held = true;
      try {
        return await callback({ name });
      } finally {
        held = false;
        currentRelease = null;
      }
    }
  };
  const first = createEnvironment(locks);
  const second = createEnvironment(locks);

  await first.bridge.connect();
  assert.equal(first.bridge.status().originLockHeld, true);
  assert.equal(first.FakeWorker.instances.length, 1);

  await assert.rejects(second.bridge.connect(), /مستخدمة بالفعل/);
  assert.equal(second.FakeWorker.instances.length, 0);

  const firstClosePromise = first.bridge.close();
  assert.equal(first.bridge.status().originLockReleasePending, true);
  // Reconnect in the same task as close(): it must wait for the old Web Locks
  // callback to settle instead of reusing the stale lease or racing the release.
  const firstReconnectPromise = first.bridge.connect();
  const firstClose = await firstClosePromise;
  assert.equal(firstClose.originLockReleased, true);
  await firstReconnectPromise;
  assert.equal(first.bridge.status().originLockHeld, true);
  assert.equal(first.FakeWorker.instances.length, 2);
  await assert.rejects(second.bridge.connect(), /مستخدمة بالفعل/);

  const firstFinalClose = await first.bridge.close();
  assert.equal(firstFinalClose.originLockReleased, true);
  assert.equal(held, false);

  await second.bridge.connect();
  assert.equal(second.bridge.status().originLockHeld, true);
  const secondClose = await second.bridge.close();
  assert.equal(secondClose.originLockReleased, true);
  assert.equal(held, false);
});

test('portable compatibility keeps IndexedDB as fallback and does not assume OPFS crosses devices', () => {
  const platform = fs.readFileSync(path.join(root, 'js/data/sqlite-platform-capabilities.js'), 'utf8');
  const core = fs.readFileSync(path.join(root, 'js/data/moto-db-core.js'), 'utf8');
  const compatibility = fs.readFileSync(path.join(root, 'database/sqlite/SQLITE_CROSS_DEVICE_COMPATIBILITY_AR.md'), 'utf8');
  assert.match(platform, /sqlite-wasm-opfs-direct-dedicated-worker-web-locks/);
  assert.match(platform, /indexeddb-safe-fallback/);
  assert.match(core, /version:\s*8/);
  assert.match(compatibility, /قاعدة محلية مستقلة لكل جهاز/);
  assert.match(compatibility, /المزامنة السحابية/);
});


test('SQLite bridge gracefully refuses unsupported lock environments without creating a worker', async () => {
  const env = createEnvironment(null);
  await assert.rejects(env.bridge.connect(), /لا يوفر Web Locks/);
  assert.equal(env.FakeWorker.instances.length, 0);
  assert.equal(env.bridge.status().liveWritesEnabled, false);
});
