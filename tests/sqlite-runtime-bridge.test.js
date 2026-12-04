import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const bridge = read('js/data/sqlite-runtime-bridge.js');
const worker = read('js/data/sqlite-db.shared-worker.js');
const html = read('index.html');
const sw = read('sw.js');

 test('SQLite runtime bridge is loaded without replacing MotoDB', () => {
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.56/);
  assert.match(sw, /bakry-erp-local-v82/);
  assert.match(sw, /sqlite-runtime-bridge\.js\?v=9\.3\.56/);
  assert.match(sw, /sqlite-db\.shared-worker\.js\?v=9\.3\.56/);
  assert.match(bridge, /new SharedWorker\(WORKER_URL/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.match(read('js/data/moto-db-core.js'), /version:\s*8/);
});

test('runtime pins the official SQLite WASM package and verifies both Git blob hashes', () => {
  assert.match(worker, /sqlite-wasm\/3\.54\.1-build1\/src\/bin/);
  assert.match(worker, /sqlite3-bundler-friendly\.mjs/);
  assert.match(worker, /sqlite3\.wasm/);
  assert.match(worker, /c55b1ed1943b2d712c586e1111d655f77ea8f463/);
  assert.match(worker, /2be0556ad829aa59bdcd3a19a688f38d131cf633/);
  assert.match(worker, /sha1GitBlob/);
  assert.match(worker, /preserveOnInitFailure:\s*true/);
});

test('V9.3.56 opens only explicitly named isolated SQLite databases and keeps live writes disabled', () => {
  const engine = read('js/data/sqlite-storage-engine.js');
  assert.match(worker, /openOperationalDatabase/);
  assert.match(worker, /assertDatabaseName/);
  assert.match(worker, /purpose: 'isolated-stage-3c-validation'/);
  assert.match(worker, /liveWritesEnabled:\s*false/);
  assert.match(engine, /bakry_erp_/);
  assert.match(engine, /RECORD_STORES/);
  assert.match(engine, /BEGIN IMMEDIATE/);
  assert.doesNotMatch(worker, /bakry_erp_local_tenant_/);
  assert.doesNotMatch(read('js/data/moto-db-core.js'), /createSqliteDriver/);
});

test('bridge exposes the isolated SQLite v2 driver RPC without switching the application engine', () => {
  assert.match(bridge, /inspect:\s*\(\)\s*=>\s*request\('inspect'\)/);
  assert.match(bridge, /runSmokeTest:\s*\(\)\s*=>\s*request\('smoke-test'/);
  assert.match(bridge, /openDatabase:/);
  assert.match(bridge, /closeDatabase:/);
  assert.match(bridge, /request,/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.doesNotMatch(bridge, /executeSql|writeRecord|deleteRecord|migrateAll/);
});
