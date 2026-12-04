import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Stage 3F diagnostics explicitly checks Dedicated Worker OPFS support', () => {
  const html = read('sqlite-test.html');
  const page = read('js/data/sqlite-diagnostics-page.js');
  assert.match(html, /V9\.3\.59/);
  assert.match(html, /sqlite-diagnostics-page\.js\?v=9\.3\.59/);
  assert.match(page, /bakry_erp_stage3f_dedicated_worker_probe\.sqlite/);
  assert.match(page, /capabilities\.dedicatedWorker/);
  assert.match(page, /createSyncAccessHandle/);
  assert.match(page, /database-integrity-check/);
  assert.match(page, /استمرار البيانات بعد إعادة التحميل/);
  assert.match(page, /ROLLBACK/);
  assert.match(page, /liveWritesEnabled: false/);
  assert.match(page, /IndexedDB remains the live engine/);
  assert.doesNotMatch(page, /indexedDB\.deleteDatabase|dropDatabase|localStorage\.clear/);
});

test('Stage 3F caches the Dedicated Worker and its dependencies in the new offline shell', () => {
  const sw = read('sw.js');
  assert.match(sw, /bakry-erp-local-v84/);
  assert.match(sw, /sqlite-db\.dedicated-worker\.js\?v=9\.3\.59/);
  assert.match(sw, /sqlite-db\.shared-worker\.js\?v=9\.3\.59/);
  assert.match(sw, /sqlite-storage-engine\.js\?v=9\.3\.59/);
  assert.match(sw, /sqlite-test\.html/);
});

test('Stage 3F keeps IndexedDB v8 as the application engine and isolates the SQLite probe', () => {
  const core = read('js/data/moto-db-core.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const coordinator = read('js/data/sqlite-db.shared-worker.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(core, /indexedDB\.open\(this\.dbName, this\.version\)/);
  assert.match(core, /version:\s*8/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.match(coordinator, /Dedicated Worker/);
  assert.match(worker, /purpose: 'isolated-stage-3f-validation'/);
  assert.match(worker, /liveWritesEnabled:\s*false/);
});

test('OPFS runtime executes only in DedicatedWorkerGlobalScope', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const coordinator = read('js/data/sqlite-db.shared-worker.js');
  assert.match(worker, /DedicatedWorkerGlobalScope/);
  assert.match(worker, /FileSystemFileHandle\.prototype\?\.createSyncAccessHandle/);
  assert.match(worker, /installOpfsSAHPoolVfs/);
  assert.match(worker, /self\.onmessage/);
  assert.doesNotMatch(coordinator, /installOpfsSAHPoolVfs/);
  assert.doesNotMatch(coordinator, /OpfsSAHPoolDb/);
  assert.match(coordinator, /new Worker\(DEDICATED_WORKER_URL/);
  assert.match(coordinator, /self\.onconnect/);
});

test('Stage 3F protocol binds the coordinator, Dedicated Worker, and bridge to the same build', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const coordinator = read('js/data/sqlite-db.shared-worker.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const html = read('sqlite-test.html');
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.3\.59'/);
  assert.match(worker, /workerType: 'DedicatedWorker'/);
  assert.match(worker, /protocolVersion: 2/);
  assert.match(coordinator, /COORDINATOR_BUILD_VERSION = '9\.3\.59'/);
  assert.match(coordinator, /PROTOCOL_VERSION = 2/);
  assert.match(bridge, /const VERSION = '9\.3\.59'/);
  assert.match(bridge, /hello\?\.coordinatorVersion !== VERSION/);
  assert.match(bridge, /hello\?\.workerType !== 'DedicatedWorker'/);
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.59/);
});
