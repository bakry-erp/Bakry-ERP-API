import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const read = path => readFile(resolve(root, path), 'utf8');
const [server, cloudSync, dbRecords, loginController, diagnostics, ownerHtml, ownerSubs, ownerProvisioning, ownerBootstrap, ownerApi, authModule, sw, index] = await Promise.all([
  read('independent-api-repository/server.js'),
  read('js/cloud-sync.js'),
  read('js/data/moto-db-records.js'),
  read('js/modules/auth-login-controller.js'),
  read('js/login-diagnostics.js'),
  read('owner-app/index.html'),
  read('js/owner/subscriptions-controller.js'),
  read('js/owner/tenant-provisioning-controller.js'),
  read('js/owner/bootstrap.js'),
  read('js/owner/api-client.js'),
  read('js/modules/auth.js'),
  read('sw.js'),
  read('index.html')
]);

test('release reports V9.3.41 and accepts DELETE CORS preflight', () => {
  assert.match(server, /const API_VERSION = '9\.3\.47'/);
  assert.match(server, /methods: \['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'\]/);
});

test('owner tenant hard deletion requires owner session, tenant code, manager username and explicit phrase', () => {
  assert.match(server, /app\.delete\('\/api\/owner\/tenants\/:tenantId', requireOwner/);
  assert.match(server, /tenant_delete_confirmation_required/);
  assert.match(server, /tenant_delete_code_mismatch/);
  assert.match(server, /tenant_delete_admin_mismatch/);
  assert.match(ownerSubs, /حذف نهائي/);
  assert.match(ownerSubs, /adminUsername/);
  assert.match(ownerSubs, /confirmation: finalWord/);
});

test('tenant delete removes only the tenant-owned Neon rows and its exact R2 UUID prefix', () => {
  assert.match(server, /const prefix = `bakry-erp-backups\/\$\{tenantId\}\/`/);
  assert.match(server, /bucket\.list\(\{ prefix, .*limit: 1000 \}\)/);
  assert.match(server, /await bucket\.delete\(batch\)/);
  assert.match(server, /const keys = \[\]/);
  assert.match(server, /keys\.length > 20000/);
  for (const table of ['app_records','sync_operations','tenant_app_settings','tenant_data_state','activation_codes','license_audit_events','tenant_users','tenant_subscriptions']) assert.ok(server.includes(`'${table}'`));
  assert.match(server, /DELETE FROM \$\{table\} WHERE tenant_id=\$1/);
  assert.match(server, /DELETE FROM tenants WHERE id=\$1/);
  assert.match(server, /لم تُحذف السجلات القديمة غير المنسوبة لأي منشأة/);
});

test('tenant display names are serialized and uniqueness is checked on activation and rename', () => {
  assert.match(server, /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
  assert.match(server, /function normalizeTenantDisplayNameKey/);
  assert.match(server, /await assertTenantDisplayNameAvailable\(client, tenantName\)/);
  assert.match(server, /await assertTenantDisplayNameAvailable\(client, identity\.displayName, req\.params\.tenantId\)/);
  assert.match(authModule, /tenant_name_already_exists/);
});

test('authoritative server tombstones no longer prevent a valid cloud login', () => {
  assert.match(cloudSync, /if\(remoteItem\.deleted_at\)/);
  assert.match(cloudSync, /cloud_orphan_record_requeued/);
  assert.match(cloudSync, /server_record_id_collision/);
  assert.match(cloudSync, /server_record_id_collision/);
  assert.match(diagnostics, /'conflict_type', 'store_name', 'record_id', 'local_revision', 'server_revision', 'pending_count'/);
});

test('cloud conflict recovery downloads a local rescue copy before replacing only the tenant replica', () => {
  assert.match(cloudSync, /format:'bakry-erp-local-conflict-recovery'/);
  assert.match(cloudSync, /async restoreLocalReplicaFromCloud/);
  assert.match(dbRecords, /async clearTenantReplicaForCloudRestore/);
  assert.match(dbRecords, /partition\|\|''\)\.toLowerCase\(\)!==id/);
  assert.match(loginController, /1\) تنزيل نسخة احتياطية من بيانات هذا الجهاز/);
  assert.match(loginController, /window\.__bakryCloudRecoveryBackupReady/);
  assert.match(loginController, /لن يتم حذف أي بيانات من Neon أو R2/);
});

test('initial Neon warnings and the stale prepared-identity card are hidden after provisioning', () => {
  assert.doesNotMatch(ownerHtml, /initial-tenant-result-panel|initial-tenant-id|tenant-provisioning-controller/);
  assert.match(ownerHtml, /id="tenant-form"/);
  assert.match(ownerBootstrap, /BakryOwnerSubscriptions\.createTenant/);
  assert.doesNotMatch(ownerBootstrap, /BakryOwnerProvisioning/);
});

test('owner UI identifies legacy duplicate names but does not silently delete them', () => {
  assert.match(ownerSubs, /اسم مكرر في سجلات قديمة/);
  assert.match(ownerSubs, /هل تريد المتابعة/);
  assert.match(ownerSubs, /اكتب DELETE بالإنجليزية/);
  assert.match(ownerApi, /tenant_name_already_exists/);
});

test('modified frontend login diagnostics are cache-busted for V9.3.41', async () => {
  assert.match(index, /cloud-sync\.js\?v=9\.3\.55/);
  assert.match(index, /moto-db-records\.js\?v=9\.3\.88/);
  assert.match(index, /modules\/settings\.js\?v=9\.3\.88/);
  assert.match(index, /moto-db-sync\.js\?v=9\.3\.55/);
  assert.match(index, /login-diagnostics\.js\?v=1\.2\.0/);
  assert.match(index, /auth-login-controller\.js\?v=9\.3\.88/);
  assert.match(sw, /bakry-erp-local-v93/);
  const ownerWorker = await read('owner-app/sw.js');
  assert.match(ownerWorker, /assets\/js\/owner\/subscriptions-controller\.js\?v=1\.2\.0-r3/);
  assert.match(sw, /moto-db-records\.js\?v=9\.3\.88/);
});
