import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const bridge = read('js/data/sqlite-runtime-bridge.js');
const legacySharedWorker = read('js/data/sqlite-db.shared-worker.js');
const dedicated = read('js/data/sqlite-db.dedicated-worker.js');
const html = read('index.html');
const sw = read('sw.js');

test('SQLite bridge creates the Dedicated Worker directly from the page', () => {
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.90/);
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(sw, /sqlite-runtime-bridge\.js\?v=9\.3\.90/);
  assert.match(sw, /sqlite-db\.dedicated-worker\.js\?v=9\.3\.90/);
  assert.match(bridge, /new Worker\(WORKER_URL/);
  assert.doesNotMatch(bridge, /new SharedWorker\(/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.match(read('js/data/moto-db-core.js'), /version:\s*8/);
});

test('Web Locks grants one same-origin OPFS owner and reports contention safely', () => {
  assert.match(bridge, /navigator\.locks\.request\(LOCK_NAME/);
  assert.match(bridge, /mode: 'exclusive'/);
  assert.match(bridge, /ifAvailable: true/);
  assert.match(bridge, /lockHeld/);
  assert.match(bridge, /releaseOriginLock/);
  assert.match(bridge, /await requestTask/);
  assert.match(bridge, /originLockReleasePending/);
  assert.match(bridge, /LockNotGrantedError/);
});

test('Legacy SharedWorker no longer attempts to create a nested Dedicated Worker', () => {
  assert.match(legacySharedWorker, /Deprecated V9\.3\.63/);
  assert.doesNotMatch(legacySharedWorker, /new Worker\(/);
  assert.doesNotMatch(legacySharedWorker, /installOpfsSAHPoolVfs/);
});

test('OPFS VFS and SQLite WASM runtime remain isolated in the Dedicated Worker', () => {
  assert.match(dedicated, /DedicatedWorkerGlobalScope/);
  assert.match(dedicated, /createSyncAccessHandle/);
  assert.match(dedicated, /installOpfsSAHPoolVfs/);
  assert.match(dedicated, /preserveOnInitFailure:\s*true/);
  assert.match(dedicated, /sqlite-wasm\/3\.54\.1-build1\/src\/bin/);
  assert.match(dedicated, /c55b1ed1943b2d712c586e1111d655f77ea8f463/);
  assert.match(dedicated, /2be0556ad829aa59bdcd3a19a688f38d131cf633/);
  assert.match(dedicated, /bridgeProtocol: 5/);
});

test('Bridge rejects stale worker identity and requires protocol 5 plus an origin lock', () => {
  assert.match(bridge, /const VERSION = '9\.3\.90'/);
  assert.match(bridge, /const PROTOCOL_VERSION = 5/);
  assert.match(bridge, /hello\?\.workerVersion === VERSION/);
  assert.match(bridge, /hello\?\.bridgeProtocol === PROTOCOL_VERSION/);
  assert.match(bridge, /hello\?\.originLockRequired === true/);
});
