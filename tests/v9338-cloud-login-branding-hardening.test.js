import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(root, '../..');
const server = await readFile(path.join(root, '../server.js'), 'utf8');
const html = await readFile(path.join(project, 'index.html'), 'utf8');
const sw = await readFile(path.join(project, 'sw.js'), 'utf8');
const pkg = JSON.parse(await readFile(path.join(root, '../package.json'), 'utf8'));

test('V9.3.38 serializes additive auth schema migrations across Worker isolates', () => {
  assert.match(server, /pg_advisory_xact_lock\(hashtextextended\('bakry-tenant-auth-schema-v1', 0\)\)/);
  assert.match(server, /async function ensureTenantAuthSchema\(\)/);
  assert.match(server, /async function ensureTenantDevicesSchema\(\) \{ return ensureTenantAuthSchema\(\); \}/);
  assert.match(server, /tenant_devices_one_primary_idx/);
  assert.match(server, /ROW_NUMBER\(\) OVER \([\s\S]*?PARTITION BY tenant_id[\s\S]*?ORDER BY last_seen_at DESC/);
  assert.match(server, /r\.position > 1/);
});

test('tenant login reports a safe failing stage and SQLSTATE without changing login credentials or tokens', () => {
  const start = server.indexOf("app.post('/api/auth/tenant-login'");
  const end = server.indexOf("app.post('/api/auth/tenant-refresh'", start);
  const route = server.slice(start, end);
  assert.match(route, /loginStage = 'ensure_auth_schema'/);
  assert.match(route, /loginStage = 'lookup_tenant_user'/);
  assert.match(route, /event: 'tenant_login_failed'/);
  assert.match(route, /error_code: typeof error\?\.code === 'string' \? error\.code : null/);
  assert.match(route, /await client\.query\('ROLLBACK'\)\.catch\(\(\) => \{\}\)/);
  assert.match(route, /verifyPassword\(password, row\.password_hash\)/);
  assert.match(route, /signToken\(/);
});

test('tenant branding repairs only generic placeholders and preserves custom showroom names', () => {
  const start = server.indexOf('async function ensureTenantDefaultRecords');
  const end = server.indexOf('\nfunction readBearer', start);
  const seed = server.slice(start, end);
  assert.match(seed, /saved_name/);
  assert.match(seed, /\['معرض جديد', 'معرض', 'bakry erp'\]/);
  assert.match(seed, /jsonb_set/);
  assert.match(seed, /revision=revision\+1/);
  assert.match(seed, /WHERE record_uuid=\$1 AND tenant_id=\$3 AND store_name='branches'/);
  assert.match(seed, /if \(!settingsLookup\.rowCount\)/);
});

test('clear-data rollback cannot mask the original failure and keeps its transaction boundary', () => {
  const start = server.indexOf("app.post('/api/admin/data/clear'");
  const end = server.indexOf("app.post('/api/sync/batch'", start);
  const route = server.slice(start, end);
  assert.match(route, /await client\.query\('ROLLBACK'\)\.catch\(\(\) => \{\}\)/);
  assert.match(route, /await client\.query\('COMMIT'\)/);
  assert.match(route, /preserved: \['tenant', 'tenant_users', 'tenant_subscriptions', 'branches', 'defaults'/);
});

test('frontend and service worker fetch the new sync asset while JSON import entry remains unchanged', () => {
  assert.equal(pkg.version, '9.3.38');
  assert.match(html, /js\/cloud-sync\.js\?v=9\.3\.38/);
  assert.match(sw, /\.\/js\/cloud-sync\.js\?v=9\.3\.38/);
  assert.match(html, /js\/backup-import-compat\.js/);
  assert.match(sw, /js\/backup-import-compat\.js/);
});
