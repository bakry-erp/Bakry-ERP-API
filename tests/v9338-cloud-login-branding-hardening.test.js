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

test('V9.3.41 verifies auth schema read-only and never performs DDL or data repair during login', async () => {
  const schemaVerifier = await readFile(path.join(root, '../tenant-auth-schema.js'), 'utf8');
  assert.match(server, /import \{ verifyTenantAuthSchema \} from '\.\/tenant-auth-schema\.js'/);
  assert.match(server, /tenantAuthSchemaPromise = verifyTenantAuthSchema\(pool\)/);
  assert.doesNotMatch(server.slice(server.indexOf('let tenantAuthSchemaPromise'), server.indexOf('function createTenantRefreshToken')), /CREATE TABLE|ALTER TABLE|UPDATE tenant_devices|UPDATE tenant_refresh_sessions/);
  assert.match(schemaVerifier, /pg_catalog\.pg_attribute/);
  assert.match(schemaVerifier, /pg_catalog\.to_regclass/);
  assert.doesNotMatch(schemaVerifier, /\b(?:CREATE|ALTER|UPDATE|INSERT|DELETE|DROP|TRUNCATE)\b/i);
  assert.match(schemaVerifier, /tenant_devices_one_primary_idx/);
});

test('tenant login separates database reachability from the read-only auth schema check', () => {
  const start = server.indexOf("app.post('/api/auth/tenant-login'");
  const end = server.indexOf("app.post('/api/auth/tenant-refresh'", start);
  const route = server.slice(start, end);
  assert.match(route, /loginStage = 'database_connectivity'/);
  assert.match(route, /await pool\.query\('SELECT 1'\)/);
  assert.match(route, /loginStage = 'verify_auth_schema'/);
  assert.match(route, /loginStage = 'lookup_tenant_user'/);
  assert.match(route, /event: 'tenant_login_failed'/);
  assert.match(route, /diagnostic_code: diagnostic\.diagnostic_code/);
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
  assert.equal(pkg.version, '9.3.43');
  assert.match(html, /js\/cloud-sync\.js\?v=9\.3\.43/);
  assert.match(sw, /\.\/js\/cloud-sync\.js\?v=9\.3\.43/);
  assert.match(html, /js\/backup-import-compat\.js/);
  assert.match(sw, /js\/backup-import-compat\.js/);
});


test('all API transaction clients await deterministic release during Hyperdrive cleanup', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /(?<!await )client\??\.release\(\)/);
  assert.ok((server.match(/await client\??\.release\(\)/g) || []).length >= 15);
});
