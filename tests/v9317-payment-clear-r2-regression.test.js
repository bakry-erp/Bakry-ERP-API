import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(apiDir, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const readApi = relative => fs.readFileSync(path.join(apiDir, relative), 'utf8');

test('local clear preserves the tenant partition markers while retaining the audit trail', () => {
  const db = read('js/data/moto-db-records.js');
  const adapter = read('js/data/moto-db-storage-adapter.js');
  assert.match(db, /const identityKeys = \['tenant_partition_id','cloud_tenant_id','cloud_data_generation','cloud_refresh_token','cloud_refresh_saved_at'\]/);
  assert.match(db, /clearVerifiedTenantPartition\(tenantId, remoteGeneration = 1\)/);
  assert.match(db, /await this\.clearAll\(\{ metaUpdates: \[/);
  assert.match(db, /protectedStores = new Set\(\['audit_logs', 'branches', 'defaults'\]\)/);
  assert.match(db, /preserveOutboxStoreNames: \[\.\.\.protectedStores\]/);
  assert.match(db, /preserveMetaKeys: identityKeys/);
  assert.match(adapter, /clearOperationalData\(/);
  assert.match(adapter, /outboxStore\.getAll\(/);
  assert.match(adapter, /meta\.getAll\(/);
});

test('installment receipts, installment status, sale balance and cloud outbox use one IndexedDB transaction', () => {
  const db = read('js/data/moto-db-records.js');
  const app = read('js/modules/installments.js');
  assert.match(db, /applyInstallmentPaymentBatch/);
  assert.match(db, /getStorageDriver\(\)\.commitBatch/);
  assert.match(db, /outboxChanges|changes: changes\.map/);
  assert.match(db, /cloudQueueAvailable = Boolean\([\s\S]*getMeta\('tenant_partition_id'\)/);
  assert.match(app, /applyInstallmentPaymentBatch\(\{ installments: paidInstallments, sale: updatedSale, transactions \}\)/);
  assert.match(app, /_showPlanPaymentSuccess\(this\._lastPaymentNotice\)/);
  assert.match(app, /_successSvgMarkup: function\(text = 'تم التحصيل بنجاح'\)/);
  assert.match(app, /bakry-inline-spinner/);
  assert.doesNotMatch(app, /await App\.loadAllData\(\)[\s\S]{0,150}this\.render\(\)/);
});

test('all external API hostnames are restricted to the current Cloudflare Worker', () => {
  const config = read('js/core/api-config.js');
  assert.match(config, /PRIMARY_API_BASE = 'https:\/\/bakry-erp-api\.cinajone222\.workers\.dev'/);
  assert.match(config, /LOCAL_HOSTS\.has\(hostname\)/);
  assert.doesNotMatch(config, /onrender\.com/);
  assert.match(config, /localStorage\.setItem\(key, PRIMARY_API_BASE\)/);
});

test('server data clear asks for tenant code and admin username, logs into that tenant, and scopes deletion by JWT', () => {
  const settings = read('js/modules/settings.js');
  const api = readApi('server.js');
  assert.match(settings, /tenantSlug/);
  assert.match(settings, /Admin Username/);
  assert.match(settings, /\/api\/auth\/tenant-login/);
  assert.match(settings, /\/api\/admin\/data\/clear/);
  assert.match(settings, /clearVerifiedTenantPartition\(selectedTenant\.id, cleared\.data_generation\)/);
  assert.match(settings, /activeTenantMatches/);
  assert.match(api, /DELETE FROM app_records WHERE tenant_id=\$1 AND store_name NOT IN \('audit_logs','branches','defaults'\)/);
  assert.match(settings, /const activeCloudToken = cloudWasActive/);
  assert.doesNotMatch(settings, /sessionStorage\.setItem\(tenantTokenKey, login\.token\)/);
});

test('cloud restore does not discard a validated tenant token after a bootstrap failure', () => {
  const auth = read('js/modules/auth.js');
  assert.match(auth, /sessionValidated = true/);
  assert.match(auth, /bakry_cloud_restore_retry_required/);
  assert.match(auth, /selectTenantPartition\(me\.tenant\.id, me\.tenant\.data_generation\)/);
  assert.match(auth, /else \{\s*sessionStorage\.removeItem\('bakry_tenant_token'\)/);
  assert.match(auth, /localStorage\.setItem\('bakry_login_mode', 'cloud'\)/);
});

test('guarantor and traffic pages use lookup maps and bounded DOM pagination', () => {
  const guarantors = read('js/modules/guarantors.js');
  const traffic = read('js/modules/traffic.js');
  assert.match(guarantors, /new Map\(allCustomers\.map/);
  assert.match(guarantors, /pageSize: 40/);
  assert.match(guarantors, /renderPage: function/);
  assert.match(traffic, /new Map\(allCustomers\.map/);
  assert.match(traffic, /fullWeeks \* 5/);
  assert.match(traffic, /renderMore: function/);
  assert.match(traffic, /Math\.min\(start \+ 40/);
});


test('tenant data clear advances a server generation and invalidates stale device tokens', () => {
  const api = readApi('server.js');
  const schemaMigration = read('database/neon/003_v9_3_20_auth_schema_repair.sql');
  const db = read('js/data/moto-db-core.js');
  const records = read('js/data/moto-db-records.js');
  const sync = read('js/cloud-sync.js');
  assert.match(schemaMigration, /CREATE TABLE IF NOT EXISTS tenant_data_state/);
  assert.match(api, /verifyTenantAuthSchema\(pool\)/);
  assert.doesNotMatch(api, /CREATE TABLE IF NOT EXISTS tenant_data_state/);
  assert.match(api, /COALESCE\(ds\.generation,1\) AS data_generation/);
  assert.match(api, /data_generation: req\.tenant\.dataGeneration/);
  assert.match(api, /liveDataGeneration !== tokenDataGeneration/);
  assert.match(api, /generation=tenant_data_state\.generation\+1/);
  assert.match(api, /role: req\.tenant\.role, dataGeneration: newDataGeneration/);
  assert.match(api, /SELECT generation FROM tenant_data_state WHERE tenant_id=\$1/);
  assert.match(db, /selectTenantPartition\(tenantId, remoteDataGeneration = 1\)/);
  assert.match(db, /if \(Number\(remoteDataGeneration\) > 1\) await this\.clearAll\(\)/);
  assert.match(sync, /tenant_data_reset_required/);
  assert.match(db, /remoteGeneration < Number\(savedGeneration\)/);
  assert.match(records, /key: 'cloud_data_generation', value: String\(generation\)/);
  assert.match(sync, /tenant_data_reset_required/);
});

test('Cloudflare Cron invokes a tenant-scoped private R2 backup runner', () => {
  const worker = readApi('cloudflare-worker.js');
  const server = readApi('server.js');
  const wrangler = readApi('wrangler.jsonc');
  assert.match(wrangler, /"crons":\s*\[\s*"\*\/10 \* \* \* \*"\s*\]/);
  assert.match(worker, /async scheduled\(/);
  assert.match(worker, /scheduledR2BackupRunner\(\)/);
  assert.match(server, /runScheduledR2Backups/);
  assert.match(server, /backup_cloud_provider}' = 'r2'/);
  assert.match(server, /BAKRY_BACKUPS/);
});

