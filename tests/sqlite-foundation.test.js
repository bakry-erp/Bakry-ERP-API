import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('SQLite foundation registers a non-mutating platform capability probe', async () => {
  let api;
  const context = {
    window: {},
    navigator: {
      storage: {
        getDirectory() {},
        async persisted() { return true; },
        async estimate() { return { usage: 1024, quota: 4096 }; }
      },
      locks: { request() {} }
    },
    globalThis: { isSecureContext: true },
    WebAssembly: { instantiate() {} },
    Worker: function Worker() {},
    SharedWorker: function SharedWorker() {},
    Atomics: { waitAsync() {} },
    Date,
    Boolean,
    Object,
    Number,
    typeof: undefined
  };
  context.isSecureContext = true;
  context.globalThis = context;
  vm.runInNewContext(read('js/data/sqlite-platform-capabilities.js'), context);
  api = context.window.BakrySQLitePlatform;
  assert.equal(api.version, 3);
  const report = await api.inspect();
  assert.equal(report.opfsApi, true);
  assert.equal(report.sharedWorker, true);
  assert.equal(report.webLocks, true);
  assert.equal(report.candidate, 'sqlite-wasm-opfs-direct-dedicated-worker-web-locks');
  assert.equal(report.liveDatabaseChanged, false);
  assert.equal(report.storageEstimate.usage, 1024);
});

test('SQLite schema covers all current operational MotoDB stores and system queues', () => {
  const map = JSON.parse(read('database/sqlite/store-map-v1.json'));
  const sql = read('database/sqlite/schema-v1.sql');
  const core = read('js/data/moto-db-core.js');
  const list = core.match(/stores:\s*\[([^\]]+)\]/)?.[1] || '';
  const sourceStores = [...list.matchAll(/'([^']+)'/g)].map(match => match[1]);
  assert.deepEqual(map.operationalStores, sourceStores);
  for (const store of sourceStores) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${store} \\(`));
  }
  for (const table of ['bakry_app_meta', 'bakry_local_preferences', 'bakry_cloud_meta', 'bakry_cloud_outbox', 'bakry_backup_snapshots']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`));
  }
  assert.match(sql, /installments_by_sale_id/);
  assert.match(sql, /installments_by_status/);
  assert.match(sql, /collection_notes_by_sale_id/);
});

test('SQLite probe is included in the page and offline service-worker core cache', () => {
  assert.match(read('index.html'), /sqlite-platform-capabilities\.js\?v=9\.3\.62/);
  assert.match(read('sw.js'), /bakry-erp-local-v89/);
  assert.match(read('sw.js'), /sqlite-platform-capabilities\.js\?v=9\.3\.62/);
});

test('V9.3.52 does not silently replace the live IndexedDB storage path', () => {
  const db = read('js/data/moto-db-core.js');
  assert.match(db, /indexedDB\.open\(this\.dbName, this\.version\)/);
  assert.doesNotMatch(read('index.html'), /sqlite-runtime-worker\.js/);
  assert.match(read('database/sqlite/README_AR.md'), /لا تتم الكتابة إلى SQLite بعد/);
});
