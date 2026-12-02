import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [server, storage, wrangler, packageJson, importSettings, importRecords, importCompat] = await Promise.all([
  read('server.js'), read('storage-services.js'), read('wrangler.jsonc'), readFile(new URL('../package.json', import.meta.url), 'utf8').then(JSON.parse),
  read('../js/modules/settings.js'), read('../js/data/moto-db-records.js'), read('../js/backup-import-compat.js')
]);

const syncBatch = server.slice(server.indexOf("app.post('/api/sync/batch'"), server.indexOf("app.get('/api/users'"));
const scheduledRunner = server.slice(server.indexOf('app.locals.runScheduledR2Backups'), server.indexOf('function requireOwner'));
const manualBackup = server.slice(server.indexOf("app.post('/api/settings/backups/cloud'"), server.indexOf("app.post('/api/owner/activation-codes'"));

test('release is V9.3.37 without changing authentication endpoints', () => {
  assert.match(server, /const API_VERSION = '9\.3\.37'/);
  assert.match(server, /app\.post\('\/api\/auth\/tenant-refresh'/);
  assert.match(server, /app\.post\('\/api\/auth\/login'/);
});

test('accepted sync writes mark the tenant backup dirty in the same transaction', () => {
  assert.match(syncBatch, /if \(applied > 0\) \{[\s\S]*?await markTenantBackupDirty\(client, req\.tenant\.id\)/);
  assert.ok(syncBatch.indexOf('markTenantBackupDirty') < syncBatch.indexOf("client.query('COMMIT')"));
  assert.match(server, /'{backup,last_data_change_at}'/);
  assert.match(server, /clock_timestamp\(\)::text/);
  const clearRoute = server.slice(server.indexOf("app.post('/api/admin/data/clear'"), server.indexOf("app.post('/api/sync/batch'"));
  assert.match(clearRoute, /markTenantBackupDirty\(client, req\.tenant\.id\)/);
  const adoptRoute = server.slice(server.indexOf("app.post('/api/owner/tenants/:tenantId/adopt-legacy-records'"));
  assert.match(adoptRoute, /markTenantBackupDirty\(client, req\.params\.tenantId\)/);
});

test('scheduled R2 snapshots run only when tenant data changed since the last successful snapshot', () => {
  assert.match(scheduledRunner, /last_data_change_at/);
  assert.match(scheduledRunner, /last_backup_data_change_at/);
  assert.match(scheduledRunner, /no_new_data_changes/);
  assert.doesNotMatch(scheduledRunner, /20 \* 60 \* 60 \* 1000/);
  assert.match(scheduledRunner, /jsonb_set\([\s\S]*?last_backup_data_change_at/);
});

test('manual cloud backup no longer blocks refreshed snapshots for twenty hours', () => {
  assert.match(manualBackup, /data_change_at/);
  assert.match(manualBackup, /last_backup_data_change_at/);
  assert.doesNotMatch(manualBackup, /daily_backup_already_done|20 \* 60 \* 60 \* 1000/);
});

test('R2 keeps one stable latest object and cleans obsolete objects only after put succeeds', () => {
  assert.match(storage, /bakry-erp-backups\/\$\{tenantId\}\/latest\.json\.gz/);
  assert.ok(storage.indexOf('await bucket.put(objectKey, body') < storage.indexOf('let supersededObjectsDeleted = 0'));
  assert.match(storage, /retentionCleanupPending = true/);
});

test('Cloudflare checks dirty backups every ten minutes and keeps the R2 binding', () => {
  assert.match(wrangler, /"crons":\s*\[\s*"\*\/10 \* \* \* \*"\s*\]/);
  assert.match(wrangler, /"binding": "BAKRY_BACKUPS"/);
  assert.equal(packageJson.version, '9.3.37');
});

test('the existing file import implementation is untouched by this phase', () => {
  assert.match(importSettings, /استيراد قاعدة بيانات/);
  assert.match(importRecords, /_addBatchUnlocked/);
  assert.match(importCompat, /normalize/);
});
