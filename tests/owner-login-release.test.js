import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const apiRoot = path.resolve(here, '..');
const server = fs.readFileSync(path.join(apiRoot, 'server.js'), 'utf8');
const owner = ['shared.js','api-client.js','auth-controller.js','tenant-provisioning-controller.js','subscriptions-controller.js','bootstrap.js'].map(name => fs.readFileSync(path.join(root, 'js/owner', name), 'utf8')).join('\n');
const ownerHtml = fs.readFileSync(path.join(root, 'owner-app/index.html'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');

test('Backend publishes a no-store owner login status route for V9.3', () => {
  assert.match(server, /app\.get\('\/api\/auth\/owner-login-status'/);
  assert.match(server, /api_version: API_VERSION/);
  assert.match(server, /owner_login_ready: registeredPaths\.length === paths\.length/);
});

test('all owner-login aliases share one handler and common rate limiting', () => {
  assert.match(server, /app\.post\('\/api\/auth\/login', ownerLoginHandler\)/);
  assert.match(server, /app\.post\('\/api\/owner\/login', ownerLoginHandler\)/);
  assert.match(server, /app\.post\('\/api\/auth\/owner-login', ownerLoginHandler\)/);
  assert.match(server, /event: 'api_request'/);
  assert.match(server, /origins\.add\('https:\/\/bakry-erp\.github\.io'\)/);
  assert.match(server, /origin_allowed: requestOriginAllowed/);
  assert.match(server, /registered_owner_login_paths: registeredPaths/);
  assert.match(server, /request_id: requestId/);
  assert.doesNotMatch(server, /console\.log\([^\n]*(?:password|authorization|req\.body)/i);
  assert.match(server, /if \(!rateLimitLogin\(req, res\)\) return/);
});

test('owner page retries supported paths and no longer emits the obsolete V7 warning', () => {
  assert.match(owner, /fetchJson\('\/api\/owner\/login'/);
  assert.doesNotMatch(owner, /fetchJson\('\/api\/auth\/tenant-login'/);
  assert.match(owner, /bakry_owner_token/);
  assert.match(ownerHtml, /value="admin"/);
  assert.doesNotMatch(ownerHtml, /رابط API الآمن|id="api-base"/);
  assert.doesNotMatch(owner, /النسخة المنشورة لا تعلن عن مسار دخول المالك المطلوب/);
  assert.match(ownerHtml, /assets\/js\/owner\.js\?v=1\.2\.0-r3/);
});

test('service worker fetches owner.html network-first instead of stale cache-first', () => {
  assert.match(sw, /const isDocument = .*\.html/);
  assert.match(sw, /Network-first keeps both index\.html and owner\.html/);
  assert.match(sw, /bakry-erp-local-v93/);
});

test('app registers the versioned service worker on HTTPS deployments', () => {
  assert.match(indexHtml, /js\/platform\/service-worker-registration\.js/);
  assert.match(fs.readFileSync(path.join(root, 'js/platform/service-worker-registration.js'), 'utf8'), /register\(scriptURL\.href/);
});

test('request tracing runs before CORS so OPTIONS preflights and rejected origins are logged', () => {
  const traceIndex = server.indexOf('// Trace before CORS');
  const corsIndex = server.indexOf('app.use(cors({');
  assert.ok(traceIndex >= 0 && corsIndex > traceIndex);
  assert.match(server, /method: req\.method/);
  assert.match(server, /origin_allowed: requestOriginAllowed/);
});


test('tenant identity can be edited through an owner-only PATCH route', () => {
  assert.match(server, /app\.patch\('\/api\/owner\/tenants\/:tenantId\/identity', requireOwner/);
  assert.match(server, /normalizeTenantIdentity\(req\.body \|\| \{\}\)/);
  assert.match(server, /tenant_identity_updated/);
  assert.match(server, /tenant_slug_already_exists/);
  assert.match(owner, /editTenantIdentity/);
  assert.match(owner, /تعديل الاسم والكود/);
});

test('storage controls no longer call the missing legacy database endpoints', () => {
  assert.match(server, /app\.get\('\/api\/settings\/storage'/);
  assert.match(server, /app\.put\('\/api\/settings\/storage'/);
  assert.match(server, /app\.post\('\/api\/settings\/db\/test'/);
  assert.match(server, /app\.post\('\/api\/settings\/backups\/cloud'/);
  assert.doesNotMatch(indexHtml + [fs.readFileSync(path.join(root, 'js/app.js'), 'utf8'), ...fs.readdirSync(path.join(root, 'js/modules')).filter(name => name.endsWith('.js')).map(name => fs.readFileSync(path.join(root, 'js/modules', name), 'utf8'))].join('\n'), /\/api\/db\/(?:backup\/config|test-connection|migrate)/);
  assert.match(fs.readFileSync(path.join(root, 'js/data/moto-db-backups.js'), 'utf8'), /backup_snapshots/);
  assert.match([fs.readFileSync(path.join(root, 'js/app.js'), 'utf8'), ...fs.readdirSync(path.join(root, 'js/modules')).filter(name => name.endsWith('.js')).map(name => fs.readFileSync(path.join(root, 'js/modules', name), 'utf8'))].join('\n'), /downloadLocalBackup/);
});

test('storage settings CORS allows the PUT method used by the settings UI', () => {
  assert.match(server, /methods: \[\s*'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'\s*\]/);
});

test('cloud backup upload network failures return controlled gateway errors', () => {
  assert.match(server, /backup_upload_failed_\|backup_upload_timeout\|backup_upload_network_error/);
  assert.match(fs.readFileSync(path.join(apiRoot, 'storage-services.js'), 'utf8'), /backup_upload_network_error/);
});

test('storage secrets are encrypted and are not returned as plaintext', () => {
  assert.match(server, /webhook_url_encrypted/);
  assert.match(server, /webhook_url_configured: Boolean/);
  assert.match(server, /password_configured: Boolean\(db\.password_encrypted\)/);
  const storageGetStart = server.indexOf("app.get('/api/settings/storage'");
  const storagePutStart = server.indexOf("app.put('/api/settings/storage'");
  assert.ok(storagePutStart > storageGetStart);
  assert.doesNotMatch(server.slice(storageGetStart, storagePutStart), /decryptSetting\(backup\.webhook_url_encrypted/);
});

test('local administrator login and restore schedule backups without blocking login', () => {
  const app = [fs.readFileSync(path.join(root, 'js/app.js'), 'utf8'), ...fs.readdirSync(path.join(root, 'js/modules')).filter(name => name.endsWith('.js')).map(name => fs.readFileSync(path.join(root, 'js/modules', name), 'utf8'))].join('\n');
  assert.match(app, /if\(currentRole==='admin'\) setTimeout\(\(\) => App\.Settings\.runAutomaticBackups/);
  assert.match(app, /if\(role==='admin'\) setTimeout\(\(\) => App\.Settings\.runAutomaticBackups/);
});

test('storage UI reports the verified local SQLite engine and explicitly blocks an IndexedDB business fallback', () => {
  const settings = fs.readFileSync(path.join(root, 'js/modules/settings.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(settings, /_refreshDbEngineRuntimeNote/);
  assert.match(settings, /businessDatabaseOpen !== true/);
  assert.match(settings, /محرك بيانات المعرض الفعلي: \$\{state\.sourceEngine\}/);
  assert.match(settings, /state\.sourceEngine === 'SQLite Native\/Python'/);
  assert.match(settings, /state\.sourceEngine === 'SQLite WASM\/OPFS'/);
  assert.match(settings, /لم يتم الرجوع إلى IndexedDB أو أي محرك بديل/);
  assert.match(settings, /جارٍ التحقق من اتصال SQLite وقاعدة الأعمال المحلية/);
});

test('owner login is locked to Cloudflare Worker outside explicit local development', () => {
  const apiConfig = fs.readFileSync(path.join(root, 'js/core/api-config.js'), 'utf8');
  assert.ok(apiConfig.includes('https://bakry-erp-api.cinajone222.workers.dev'));
  assert.match(apiConfig, /LOCAL_HOSTS/);
  assert.match(apiConfig, /normalized !== PRIMARY_API_BASE/);
  assert.doesNotMatch(apiConfig, /onrender\.com/);
  assert.match(owner, /BakryOwnerBootstrap/);
});
