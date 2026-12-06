import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('V9.3.63 diagnostic requires direct Dedicated Worker, OPFS and Web Locks', () => {
  const html = read('sqlite-test.html');
  const page = read('js/data/sqlite-diagnostics-page.js');
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.85/);
  assert.match(html, /sqlite-diagnostics-page\.js\?v=9\.3\.85/);
  assert.match(page, /bakry_erp_stage3g_multitab_probe\.sqlite/);
  assert.match(page, /capabilities\.dedicatedWorker/);
  assert.match(page, /capabilities\.webLocks/);
  assert.match(page, /createSyncAccessHandle/);
  assert.match(page, /database-integrity-check/);
  assert.match(page, /استمرار البيانات بعد إعادة التحميل/);
  assert.match(page, /ROLLBACK/);
  assert.match(page, /liveWritesEnabled: false/);
  assert.match(page, /IndexedDB remains the live engine/);
  assert.doesNotMatch(page, /indexedDB\.deleteDatabase|dropDatabase|localStorage\.clear/);
});

test('V9.3.63 caches local Stage 3G diagnostics and application release assets', () => {
  const sw = read('sw.js');
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(sw, /sqlite-db\.dedicated-worker\.js\?v=9\.3\.85/);
  assert.match(sw, /sqlite-storage-engine\.js\?v=9\.3\.85/);
  assert.match(sw, /sqlite-test\.html/);
  assert.match(sw, /sqlite-runtime-bridge\.js\?v=9\.3\.85/);
});

test('V9.3.63 keeps IndexedDB v8 live and all SQLite writes isolated', () => {
  const core = read('js/data/moto-db-core.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(core, /indexedDB\.open\(this\.dbName, this\.version\)/);
  assert.match(core, /version:\s*8/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.match(worker, /purpose: 'isolated-local-diagnostic-probe'/);
  assert.match(worker, /liveWritesEnabled:\s*false/);
});

test('OPFS runtime is opened only inside a DedicatedWorker and legacy SharedWorker is passive', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const legacy = read('js/data/sqlite-db.shared-worker.js');
  assert.match(worker, /DedicatedWorkerGlobalScope/);
  assert.match(worker, /FileSystemFileHandle\.prototype\?\.createSyncAccessHandle/);
  assert.match(worker, /installOpfsSAHPoolVfs/);
  assert.match(worker, /self\.onmessage/);
  assert.doesNotMatch(legacy, /installOpfsSAHPoolVfs|new Worker\(/);
});

test('V9.3.63 diagnostics identifies the direct Worker and lock protocol', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const html = read('sqlite-test.html');
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.3\.85'/);
  assert.match(worker, /workerType: 'DedicatedWorker'/);
  assert.match(worker, /bridgeProtocol: 4/);
  assert.match(bridge, /const VERSION = '9\.3\.85'/);
  assert.match(bridge, /const PROTOCOL_VERSION = 4/);
  assert.match(bridge, /new Worker\(WORKER_URL/);
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.85/);
});
