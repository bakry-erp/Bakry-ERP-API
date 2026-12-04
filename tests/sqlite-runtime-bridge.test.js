import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const bridge = read('js/data/sqlite-runtime-bridge.js');
const coordinator = read('js/data/sqlite-db.shared-worker.js');
const dedicated = read('js/data/sqlite-db.dedicated-worker.js');
const html = read('index.html');
const sw = read('sw.js');

test('SQLite bridge remains opt-in and does not replace MotoDB', () => {
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.59/);
  assert.match(sw, /bakry-erp-local-v84/);
  assert.match(sw, /sqlite-runtime-bridge\.js\?v=9\.3\.59/);
  assert.match(sw, /sqlite-db\.shared-worker\.js\?v=9\.3\.59/);
  assert.match(sw, /sqlite-db\.dedicated-worker\.js\?v=9\.3\.59/);
  assert.match(bridge, /new SharedWorker\(WORKER_URL/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.match(read('js/data/moto-db-core.js'), /version:\s*8/);
});

test('SharedWorker is coordinator only and forwards messages to a single Dedicated Worker', () => {
  assert.match(coordinator, /new Worker\(DEDICATED_WORKER_URL/);
  assert.match(coordinator, /pending\.set\(workerRequestId/);
  assert.match(coordinator, /entry\.port\.postMessage/);
  assert.doesNotMatch(coordinator, /installOpfsSAHPoolVfs/);
});

test('OPFS VFS and SQLite WASM runtime are initialized only in the Dedicated Worker', () => {
  assert.match(dedicated, /DedicatedWorkerGlobalScope/);
  assert.match(dedicated, /createSyncAccessHandle/);
  assert.match(dedicated, /installOpfsSAHPoolVfs/);
  assert.match(dedicated, /preserveOnInitFailure:\s*true/);
  assert.match(dedicated, /sqlite-wasm\/3\.54\.1-build1\/src\/bin/);
  assert.match(dedicated, /c55b1ed1943b2d712c586e1111d655f77ea8f463/);
  assert.match(dedicated, /2be0556ad829aa59bdcd3a19a688f38d131cf633/);
});

test('Bridge rejects stale coordinator/worker identities and requires protocol 2', () => {
  assert.match(bridge, /const VERSION = '9\.3\.59'/);
  assert.match(bridge, /hello\?\.workerVersion !== VERSION/);
  assert.match(bridge, /hello\?\.coordinatorVersion !== VERSION/);
  assert.match(bridge, /hello\?\.protocolVersion !== 2/);
  assert.match(bridge, /hello\?\.workerType !== 'DedicatedWorker'/);
});
