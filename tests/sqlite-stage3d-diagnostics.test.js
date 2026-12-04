import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Stage 3D mobile diagnostics page loads only isolated SQLite probes', () => {
  const html = read('sqlite-test.html');
  const page = read('js/data/sqlite-diagnostics-page.js');
  assert.match(html, /اختبار قاعدة SQLite التجريبية/);
  assert.match(html, /sqlite-platform-capabilities\.js/);
  assert.match(html, /sqlite-runtime-bridge\.js/);
  assert.match(html, /sqlite-diagnostics-page\.js\?v=9\.3\.58/);
  assert.match(page, /bakry_erp_stage3c_mobile_probe\.sqlite/);
  assert.match(page, /database-integrity-check/);
  assert.match(page, /استمرار البيانات بعد إعادة التحميل/);
  assert.match(page, /ROLLBACK/);
  assert.match(page, /liveWritesEnabled: false/);
  assert.match(page, /IndexedDB remains the live engine/);
  assert.doesNotMatch(page, /indexedDB\.deleteDatabase|dropDatabase|localStorage\.clear/);
});

test('Stage 3D diagnostic page and assets are included in the updated offline cache', () => {
  const sw = read('sw.js');
  assert.match(sw, /bakry-erp-local-v83/);
  assert.match(sw, /\.\/sqlite-test\.html/);
  assert.match(sw, /\.\/css\/sqlite-diagnostics\.css\?v=9\.3\.58/);
  assert.match(sw, /\.\/js\/data\/sqlite-diagnostics-page\.js\?v=9\.3\.58/);
});

test('Stage 3D retains the explicit IndexedDB production engine and v8 schema', () => {
  const core = read('js/data/moto-db-core.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const worker = read('js/data/sqlite-db.shared-worker.js');
  assert.match(core, /indexedDB\.open\(this\.dbName, this\.version\)/);
  assert.match(core, /version:\s*8/);
  assert.match(bridge, /liveWritesEnabled: false/);
  assert.match(worker, /liveWritesEnabled:\s*false/);
  assert.match(worker, /purpose: 'isolated-stage-3c-validation'/);
});


test('Stage 3E worker identity matches the bridge build and is cache-busted', () => {
  const worker = read('js/data/sqlite-db.shared-worker.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const html = read('sqlite-test.html');
  const sw = read('sw.js');
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.3\.58'/);
  assert.match(worker, /workerVersion: WORKER_BUILD_VERSION/);
  assert.match(worker, /sqlite-storage-engine\.js\?v=9\.3\.58/);
  assert.match(bridge, /const VERSION = '9\.3\.58'/);
  assert.match(bridge, /bakry-erp-sqlite-runtime-v9-3-58/);
  assert.match(bridge, /hello\?\.workerVersion !== VERSION/);
  assert.match(html, /sqlite-runtime-bridge\.js\?v=9\.3\.58/);
  assert.match(sw, /sqlite-db\.shared-worker\.js\?v=9\.3\.58/);
});

test('Stage 3E does not allow copying an incomplete mobile diagnostic report', () => {
  const page = read('js/data/sqlite-diagnostics-page.js');
  assert.match(page, /reportStatus: completed \? 'completed' : running \? 'in-progress' : 'not-started'/);
  assert.match(page, /reportComplete: completed/);
  assert.match(page, /copyButton\.disabled = results\.length === 0 \|\| running \|\| !completed/);
  assert.match(page, /if \(running \|\| !completed\)/);
  assert.match(page, /Worker Build/);
  assert.match(page, /Storage Engine/);
});
