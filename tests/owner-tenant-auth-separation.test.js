import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root,file),'utf8');
const ownerHtml = read('owner-app/index.html');
const tenantHtml = read('index.html');
const ownerApi = read('js/owner/api-client.js');
const ownerAuth = read('js/owner/auth-controller.js');
const tenantAuth = read('js/modules/auth-login-controller.js');
const server = read('independent-api-repository/server.js');

test('owner login uses system ADMIN credentials and never calls tenant login', () => {
  assert.match(ownerApi, /fetchJson\('\/api\/owner\/login'/);
  assert.match(ownerApi, /ADMIN_USERNAME \/ ADMIN_PASSWORD/);
  assert.equal((ownerApi.match(/fetchJson\('\/api\/[^']+'/g) || []).filter(path => path.includes('tenant-login')).length, 0);
  assert.match(ownerAuth, /bakry_owner_token/);
  assert.doesNotMatch(ownerAuth, /bakry_tenant_token|motomax_session/);
  assert.match(server, /const usernameOk = safeEqual\(req\.body\?\.username \|\| '', env\.ADMIN_USERNAME\)/);
  assert.match(server, /const passwordOk = safeEqual\(req\.body\?\.password \|\| '', env\.ADMIN_PASSWORD\)/);
});

test('tenant login uses tenant credentials and tenant-only session storage', () => {
  assert.match(tenantAuth, /\/api\/auth\/tenant-login/);
  assert.match(tenantAuth, /tenantSlug,username,password/);
  assert.match(tenantAuth, /bakry_tenant_token/);
  assert.doesNotMatch(tenantAuth, /bakry_owner_token|ADMIN_PASSWORD/);
  assert.match(server, /app\.post\('\/api\/auth\/tenant-login'/);
  assert.match(server, /FROM tenant_users u/);
});

test('owner page defaults only the owner username to admin and does not expose API URL', () => {
  assert.match(ownerHtml, /class="owner-identity-value"[^>]*>admin<\/div>/);
  assert.match(ownerAuth, /const username = 'admin'/);
  assert.doesNotMatch(ownerHtml, /owner-username|bakry_system_owner_username/);
  assert.match(ownerHtml, /name="bakry_system_owner_password_entry"/);
  assert.match(ownerHtml, /data-credential-scope="system-owner"/);
  assert.doesNotMatch(ownerHtml, /id="api-base"|رابط API الآمن|https:\/\/bakry-erp-api/);
  assert.match(ownerHtml, /name="bakry_new_tenant_admin_username"/);
  assert.doesNotMatch(ownerHtml, /name="username" autocomplete="username"/);
});

test('tenant page uses independent credential names and hides the service URL', () => {
  assert.match(tenantHtml, /data-credential-scope="tenant-login"/);
  assert.match(tenantHtml, /name="bakry_tenant_login_slug"/);
  assert.match(tenantHtml, /name="bakry_tenant_login_username"/);
  assert.match(tenantHtml, /name="bakry_tenant_login_password"/);
  assert.doesNotMatch(tenantHtml, /login-api-url|activation-api-url|رابط السيرفر الآمن/);
  assert.match(tenantHtml, /id="login-hint"[\s\S]*?<\/form>/);
});

test('owner and tenant API destinations share one internal config but use separate storage keys', () => {
  const api = read('js/core/api-config.js');
  assert.match(api, /getTenantApiBase\(\) \{ return resolveStorageKey\('bakry_api_base_url'\)/);
  assert.match(api, /getOwnerApiBase\(\) \{ return resolveStorageKey\('bakry_owner_api_base'\)/);
});


test('each cloud tenant selects a UUID-specific local database and blocks unmarked legacy rows', () => {
  const dbCore = read('js/data/moto-db-core.js');
  const login = read('js/modules/auth-login-controller.js');
  const restore = read('js/modules/auth.js');
  assert.match(dbCore, /\$\{baseName\}_tenant_\$\{id\.replace\(/);
  assert.match(dbCore, /legacyDatabasePreserved: true/);
  assert.doesNotMatch(dbCore, /_captureLegacyTenantSnapshot|_importLegacyTenantSnapshot/);
  assert.match(dbCore, /rowCount \|\| outboxCount/);
  assert.match(dbCore, /tenant_partition_id/);
  assert.match(login, /MotoDB\.selectTenantPartition\(result\.tenant\.id, result\.tenant\.data_generation\)/);
  assert.match(restore, /MotoDB\.selectTenantPartition\(me\.tenant\.id, me\.tenant\.data_generation\)/);
});

test('local login restores only the previously paired tenant partition and validates the refresh session', () => {
  const cloudSync = read('js/cloud-sync.js');
  const login = read('js/modules/auth-login-controller.js');
  assert.match(cloudSync, /async restorePairedSession\(tenantId, expectedRole\)/);
  assert.match(cloudSync, /bakry_paired_tenant_id/);
  assert.match(login, /MotoDB\.selectTenantPartition\(pairedTenantId, null\)/);
  assert.match(login, /CloudSync\.restorePairedSession\(pairedTenantId, role\)/);
});


test('local-only mode returns to the unassigned local database and isolates it from tenant data', () => {
  const dbCore = read('js/data/moto-db-core.js');
  assert.match(dbCore, /if \(this\.dbName !== baseName\) await this\._switchDatabaseName\(baseName\)/);
  assert.match(dbCore, /if \(previousTenant \|\| previousPartition\)[\s\S]*?\$\{baseName\}_offline/);
  assert.match(dbCore, /offlineTenant \|\| offlinePartition/);
});
