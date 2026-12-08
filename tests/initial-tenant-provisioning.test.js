import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const ownerHtml = fs.readFileSync(path.join(root, '..', 'owner-app/index.html'), 'utf8');
const ownerJs = ['api-client.js','auth-controller.js','tenant-provisioning-controller.js','subscriptions-controller.js','bootstrap.js'].map(name => fs.readFileSync(path.join(root, '..', 'js', 'owner', name), 'utf8')).join('\n');

const provisionStart = server.indexOf("app.post('/api/owner/tenants/initial'");
const provisionEnd = server.indexOf("app.get('/api/owner/tenants'", provisionStart);
const provisionRoute = server.slice(provisionStart, provisionEnd);

test('initial tenant setup is only available through owner-authenticated routes', () => {
  assert.match(server, /app\.get\('\/api\/owner\/initial-tenant-status', requireOwner/);
  assert.match(server, /app\.post\('\/api\/owner\/tenants\/initial', requireOwner/);
  assert.ok(provisionStart >= 0 && provisionEnd > provisionStart);
});

test('initial tenant setup refuses weak credentials and requires explicit confirmation', () => {
  assert.match(provisionRoute, /password\.length < 10 \|\| password\.length > 256/);
  assert.match(provisionRoute, /!\/\^\[A-Za-z0-9\._-\]\{3,64\}\$\/\.test\(username\)/);
  assert.match(provisionRoute, /confirmInitialProvisioning !== true/);
  assert.match(provisionRoute, /DURATIONS\.has\(duration\)/);
});

test('initial tenant setup is serialized and blocked when Neon contains tenants or business data', () => {
  assert.match(provisionRoute, /pg_advisory_xact_lock/);
  assert.match(provisionRoute, /COUNT\(\*\).*FROM tenants/s);
  assert.match(provisionRoute, /COUNT\(\*\).*FROM app_records/s);
  assert.match(provisionRoute, /COUNT\(\*\).*FROM sync_operations/s);
  assert.match(provisionRoute, /initial_provisioning_not_available/);
  assert.match(provisionRoute, /await client\.query\('ROLLBACK'\)/);
});

test('tenant, active subscription, and scrypt admin are inserted atomically with an audit event', () => {
  assert.match(provisionRoute, /await client\.query\('BEGIN'\)/);
  assert.match(provisionRoute, /const passwordHash = await hashPassword\(password\)/);
  assert.match(provisionRoute, /INSERT INTO tenants\(id,slug,display_name,status\)/);
  assert.match(provisionRoute, /INSERT INTO tenant_subscriptions/);
  assert.match(provisionRoute, /INSERT INTO tenant_users\(id,tenant_id,username,password_hash,role,is_active\)/);
  assert.match(provisionRoute, /initial_tenant_provisioned/);
  assert.match(provisionRoute, /await client\.query\('COMMIT'\)/);
  assert.match(provisionRoute, /loginAttempts\.delete\(loginClientKey\(req\)\)/);
  assert.match(provisionRoute, /await client\.query\('ROLLBACK'\)/);
  assert.doesNotMatch(provisionRoute, /password_hash:\s*passwordHash/);
  assert.doesNotMatch(provisionRoute, /password:\s*password[,}]/);
});

test('owner UI creates standard tenants from one form and keeps legacy initial provisioning out of the page', () => {
  assert.match(ownerHtml, /id="tenant-form"/);
  assert.match(ownerHtml, /id="tenant-name"/);
  assert.match(ownerHtml, /id="tenant-slug"/);
  assert.match(ownerHtml, /id="tenant-admin-username"/);
  assert.match(ownerHtml, /id="tenant-admin-password"/);
  assert.match(ownerHtml, /id="tenant-duration"/);
  assert.match(ownerHtml, /id="tenant-user-limit"/);
  assert.match(ownerHtml, /value="trial_2days"/);
  assert.doesNotMatch(ownerHtml, /initial-tenant-result-panel|initial-tenant-id|id="trial-form"|id="initial-tenant-form"/);
  assert.doesNotMatch(ownerHtml, /js\/owner\/tenant-provisioning-controller\.js/);
  assert.match(ownerHtml, /assets\/js\/owner\/subscriptions-controller\.js\?v=1\.2\.0-r3/);
  assert.match(ownerJs, /request\('\/api\/owner\/tenants'/);
  assert.match(ownerJs, /tenant-id-small/);
});

test('API release version is centralized and reports V9.3.41 consistently', () => {
  assert.match(server, /const API_VERSION = '9\.3\.47'/);
  assert.equal((server.match(/api_version: API_VERSION/g) || []).length, 5);
});
