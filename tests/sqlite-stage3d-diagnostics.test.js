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
  assert.match(html, /sqlite-diagnostics-page\.js\?v=9\.3\.57/);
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
  assert.match(sw, /bakry-erp-local-v82/);
  assert.match(sw, /\.\/sqlite-test\.html/);
  assert.match(sw, /\.\/css\/sqlite-diagnostics\.css\?v=9\.3\.57/);
  assert.match(sw, /\.\/js\/data\/sqlite-diagnostics-page\.js\?v=9\.3\.57/);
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
