import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('legacy full database exporter opens the actual IndexedDB version instead of requesting version 3', () => {
  const worker = read('js/excel-export-worker.js');
  assert.match(worker, /indexedDB\.open\(safeName\)/);
  assert.match(worker, /MotoDBStorageAdapter\.createIndexedDbDriver/);
  assert.doesNotMatch(worker, /db\.transaction\(name, 'readonly'\)/);
  assert.doesNotMatch(worker, /DB_VERSION\s*=\s*3/);
  assert.match(worker, /metadata\?\.databaseName/);
  assert.match(worker, /metadata\?\.databaseVersion/);
  assert.match(worker, /event\.oldVersion === 0/);
});

test('full JSON export refuses missing application stores and embeds per-table record counts', () => {
  const worker = read('js/excel-export-worker.js');
  assert.match(worker, /const omitted = ALL_STORES\.filter/);
  assert.match(worker, /recordCounts: \{ \.\.\.counts \}/);
  assert.match(worker, /totalRecords,/);
  assert.match(worker, /records\.length !== count/);
  assert.match(worker, /exportedStores: \[\.\.\.stores\]/);
});


test('full backup store registry matches the live MotoDB application store list', () => {
  const core = read('js/data/moto-db-core.js');
  const worker = read('js/excel-export-worker.js');
  const coreMatch = core.match(/stores:\s*\[([^\]]+)\]/);
  const workerMatch = worker.match(/const ALL_STORES = \[([^\]]+)\]/);
  assert.ok(coreMatch, 'MotoDB store registry must be found');
  assert.ok(workerMatch, 'Export worker store registry must be found');
  const parse = value => [...value.matchAll(/'([^']+)'/g)].map(match => match[1]);
  assert.deepEqual(parse(workerMatch[1]), parse(coreMatch[1]));
  assert.equal(parse(coreMatch[1]).length, 16);
});

test('the old Export Database button is retained and the duplicate manual JSON button is absent', () => {
  const html = read('index.html');
  const settings = read('js/modules/settings.js');
  assert.match(html, /onclick="App\.Settings\.exportDatabase\(\)"/);
  assert.doesNotMatch(html, /backup-directory-manual|createManualJsonBackup/);
  assert.doesNotMatch(settings, /createManualJsonBackup/);
  assert.match(settings, /downloadLocalBackup: async function\(\) \{[\s\S]*?return this\.exportDatabase\(\)/);
});

test('export runs against the active database and checks all registered application stores', () => {
  const settings = read('js/modules/settings.js');
  const worker = read('js/excel-export-worker.js');
  assert.match(settings, /databaseName: activeDatabaseName/);
  assert.match(settings, /MotoDB\.db\?\.version \|\| MotoDB\.version/);
  assert.match(settings, /storeNames: expectedStores/);
  assert.match(settings, /payload\.totalRecords/);
  assert.match(settings, /_meta\.recordCounts/);
  assert.match(worker, /bakryVersion: '9\.3\.55'/);
});

test('worker and service worker cache URLs are advanced for the export fix', () => {
  const settings = read('js/modules/settings.js');
  const sw = read('sw.js');
  const html = read('index.html');
  assert.match(settings, /excel-export-worker\.js\?v=9\.3\.55/);
  assert.match(sw, /bakry-erp-local-v81/);
  assert.match(sw, /excel-export-worker\.js\?v=9\.3\.55/);
  assert.match(html, /settings\.js\?v=9\.3\.55/);
  assert.match(html, /backup-import-compat\.js\?v=1\.2\.0/);
  assert.match(sw, /backup-import-compat\.js\?v=1\.2\.0/);
});
