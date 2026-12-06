import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('clean SQLite database is explicitly allowlisted and uses the independent operational schema', () => {
  const engine = read('js/data/sqlite-storage-engine.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const schema = read('database/sqlite/schema-v1.sql');
  const domainSchema = read('database/sqlite/schema-v2.sql');
  const migrationManifest = JSON.parse(read('database/sqlite/schema-migrations.json'));
  const manifestSqlHash = createHash('sha256').update(domainSchema).digest('hex');
  assert.match(engine, /bakry_erp_clean_local_v1/);
  assert.match(worker, /CLEAN_DATABASE_NAME = 'bakry_erp_clean_local_v1\.sqlite'/);
  assert.match(worker, /browserVfsAdapter\.openDatabase\(safeName,/);
  assert.match(worker, /storageBackend/);
  assert.match(worker, /allowFirstUseFallback: safeName === STAGE_B5_PROBE_DATABASE/);
  assert.match(worker, /availableStorageBackends: openedHandle\.availableBackends/);
  assert.match(worker, /PRAGMA integrity_check/);
  assert.match(worker, /liveWritesEnabled: false/);
  assert.match(schema, /independent clean local SQLite foundation/);
  assert.match(schema, /never reads or copies IndexedDB records/i);
  assert.match(worker, /loadSchemaMigrations/);
  assert.match(worker, /SHA-256/);
  assert.match(worker, /crypto\.subtle\.digest\('SHA-256'/);
  assert.equal(migrationManifest.latestVersion, 4);
  assert.deepEqual(migrationManifest.migrations.map(item => item.file), ['schema-v2.sql', 'schema-v3.sql', 'schema-v4.sql']);
  assert.equal(migrationManifest.migrations[0].sha256, manifestSqlHash);
  assert.equal(migrationManifest.migrations[1].file, 'schema-v3.sql');
  const licenseSchema = read('database/sqlite/schema-v4.sql');
  assert.equal(migrationManifest.migrations[2].sha256, createHash('sha256').update(licenseSchema).digest('hex'));
  assert.match(licenseSchema, /CREATE TABLE IF NOT EXISTS local_licenses/);
  assert.match(worker, /schema-migrations\.json/);
  assert.match(domainSchema, /CREATE TABLE purchases/);
  assert.match(domainSchema, /CREATE TABLE sale_guarantors/);
});

test('clean SQLite initialization is opt-in, does not migrate IndexedDB, and leaves live app untouched', () => {
  const client = read('js/data/sqlite-clean-engine.js');
  const html = read('sqlite-test.html');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  assert.match(client, /addEventListener\('click', initialize\)/);
  assert.match(client, /openCleanDatabase/);
  assert.match(client, /inspectCleanDatabase/);
  assert.match(client, /indexedDbTouched: false/);
  assert.match(client, /liveWritesEnabled: false/);
  assert.doesNotMatch(client, /indexedDB\.|MotoDBStorageAdapter/);
  assert.match(html, /sqlite-clean-init/);
  assert.match(html, /sqlite-clean-engine\.js\?v=9\.3\.87/);
  assert.match(bridge, /open-clean-database/);
  assert.match(bridge, /inspect-clean-database/);
  assert.match(bridge, /close-clean-database/);
});

test('clean SQLite inspection never deletes an existing database or its records automatically', () => {
  const client = read('js/data/sqlite-clean-engine.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.doesNotMatch(client, /clearOperationalData|database-clear-operational-data|deleteDatabase/);
  assert.doesNotMatch(worker, /deleteDatabase|dropDatabase/i);
  assert.match(client, /لم ننظفها تلقائيًا/);
  assert.match(worker, /totalOperationalRows === 0/);
});
