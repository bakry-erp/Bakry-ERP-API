import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const apiRoot = path.resolve(here, '..');
const app = [fs.readFileSync(path.join(root, 'js/app.js'), 'utf8'), ...fs.readdirSync(path.join(root, 'js/modules')).filter(name => name.endsWith('.js')).sort().map(name => fs.readFileSync(path.join(root, 'js/modules', name), 'utf8'))].join('\n');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const stability = fs.readFileSync(path.join(root, 'css/bakry-stability.css'), 'utf8');
const prefs = fs.readFileSync(path.join(root, 'js/ui-preferences.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8'));
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');

test('manual login shows a spinner only while processing and restores the original button afterward', () => {
  assert.match(app, /button\.innerHTML='<span class="bakry-login-spinner" aria-hidden="true"><\/span>'/);
  assert.match(app, /const progress=\(\)=>\{\};/);
  assert.match(app, /button\.dataset\.originalHtml/);
  assert.match(app, /button\.removeAttribute\('aria-busy'\)/);
  assert.match(app, /if\(hint\)\{hint\.style\.display='block';hint\.textContent=error\.message/);
  assert.match(app, /diagnostics\?\.attachDownloadButton\(hint\)/);
  assert.match(stability, /\.bakry-login-spinner/);
});

test('login screen has no informational storage and input guidance, while retaining an error region', () => {
  assert.doesNotMatch(html, /local-auth-note/);
  assert.doesNotMatch(html, /الوضع المحلي لا يشارك البيانات/);
  assert.doesNotMatch(html, /تم ضبط اتصال السيرفر تلقائيًا/);
  assert.match(html, /id="login-hint"/);
});

test('startup session restore uses the V9.3.67 pre-paint spinner without a repeated visible toast', () => {
  assert.match(stability, /html\.bakry-auth-pending:not\(\.bakry-authenticated\) #login-overlay\s*\{\s*display:none !important/);
  assert.match(stability, /html\.bakry-auth-pending:not\(\.bakry-authenticated\) #app-wrapper\s*\{\s*display:none !important/);
  assert.match(stability, /body::before[\s\S]*?background:#0b1220/);
  assert.match(stability, /body::after[\s\S]*?bakry-auth-restore-spin/);
  assert.doesNotMatch(stability, /جارٍ استعادة الجلسة/);
});

test('PWA launch uses a stable app id and an explicit mobile-surface marker', () => {
  assert.equal(manifest.id, './');
  assert.equal(manifest.start_url, './?bakry_surface=pwa');
  assert.equal(manifest.display, 'standalone');
  assert.match(prefs, /params.get\('bakry_surface'\) === 'pwa'/);
  assert.match(prefs, /replaceState/);
  assert.match(prefs, /layout: validLayouts\.includes\(saved\.layout\) \? saved\.layout : 'auto'/);
  assert.match(html, /js\/ui-preferences\.js\?v=9\.3\.26/);
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(sw, /ui-preferences\.js\?v=9\.3\.26/);
});


test('installed PWA selects layout by device while browser settings stay isolated', () => {
  assert.match(prefs, /layout: validLayouts\.includes\(saved\.layout\) \? saved\.layout : 'auto'/);
  assert.match(prefs, /bakry_ui_preferences_v1_\$\{surface\}/);
  const manager = fs.readFileSync(path.join(root, 'js/platform/platform-manager.js'), 'utf8');
  const pwaCss = fs.readFileSync(path.join(root, 'css/pwa-mobile.css'), 'utf8');
  assert.match(prefs, /platformManager\.bindInstalledGuards/);
  assert.match(manager, /'pageshow', 'orientationchange', 'resize', 'focus'/);
  assert.match(pwaCss, /html\[data-bakry-surface="pwa"\]\[data-layout-mode="mobile"\] \.sidebar/);
  assert.match(manifest.start_url, /bakry_surface=pwa/);
});

test('login diagnostics never records credential fields and exposes a failure-only export action', () => {
  const diagnostics = fs.readFileSync(path.join(root, 'js/login-diagnostics.js'), 'utf8');
  assert.match(diagnostics, /bakry_login_diagnostics_v1_/);
  assert.match(diagnostics, /attachDownloadButton/);
  assert.match(diagnostics, /تنزيل تقرير تشخيص الدخول/);
  assert.doesNotMatch(diagnostics, /allowed\s*=\s*new Set\(\[[^\]]*password/);
  assert.match(app, /diagnostics\?\.stage\('cloud_auth_response'/);
});

test('cloud login prewarms Cloudflare Worker without waiting for the health probe', () => {
  const cloud = fs.readFileSync(path.join(root, 'js/cloud-sync.js'), 'utf8');
  assert.match(cloud, /async prewarm\(apiBase\)/);
  assert.match(cloud, /\/api\/health/);
  assert.match(app, /CloudSync\.prewarm\(CloudSync\.getConfiguredApiBase\(\)\)/);
});

test('wrong cloud password receives a dedicated error while unknown account remains generic', () => {
  const server = fs.readFileSync(path.join(apiRoot, 'server.js'), 'utf8');
  assert.match(server, /if \(!row \|\| !row\.is_active\)[\s\S]*?error: 'invalid_credentials'/);
  assert.match(server, /if \(!\(await verifyPassword\(password, row\.password_hash\)\)\)[\s\S]*?error: 'invalid_password'/);
  assert.match(app, /invalid_password:'كلمة المرور غير صحيحة/);
});


test('client login diagnostics retain timing and status but never persist submitted secrets', async () => {
  const source = fs.readFileSync(path.join(root, 'js/login-diagnostics.js'), 'utf8');
  const memory = new Map();
  const window = {
    BAKRY_UI_SURFACE: 'browser',
    navigator: { userAgent: 'Mozilla/5.0 Chrome/140.0', platform: 'Linux x86_64', onLine: true },
    screen: { width: 1280 }, innerWidth: 1280,
    localStorage: { getItem(key) { return memory.get(key) || null; }, setItem(key, value) { memory.set(key, value); } },
    document: {}
  };
  const context = { window, Date, Set, String, Number, Boolean, Math, JSON };
  const vm = await import('node:vm');
  vm.runInNewContext(source, context, { filename: 'login-diagnostics.js' });
  window.BakryLoginDiagnostics.start('cloud');
  window.BakryLoginDiagnostics.stage('cloud_auth_request', { http_status: 401, password: 'never-store-this', username: 'private-user' });
  window.BakryLoginDiagnostics.finish(false, { status: 401, payload: { error: 'invalid_password' } }, { mode: 'cloud' });
  const report = window.BakryLoginDiagnostics.report();
  const serialized = JSON.stringify(report);
  assert.match(serialized, /invalid_password/);
  assert.match(serialized, /cloud_auth_request/);
  assert.doesNotMatch(serialized, /never-store-this|private-user/);
  assert.equal(report.events.some(event => Object.hasOwn(event, 'password') || Object.hasOwn(event, 'username')), false);
});

test('Cloudflare Worker is the primary API default for cloud login', () => {
  const cloud = fs.readFileSync(path.join(root, 'js/cloud-sync.js'), 'utf8');
  const apiConfig = fs.readFileSync(path.join(root, 'js/core/api-config.js'), 'utf8');
  assert.ok(cloud.includes('BakryApiConfig?.primaryBase'));
  assert.ok(apiConfig.includes("https://bakry-erp-api.cinajone222.workers.dev"));
});


test('cloud login keeps the API endpoint internal and hidden on every screen size', () => {
  assert.doesNotMatch(html, /login-api-url|activation-api-url|رابط السيرفر الآمن/);
  const apiConfig = fs.readFileSync(path.join(root, 'js/core/api-config.js'), 'utf8');
  assert.match(apiConfig, /PRIMARY_API_BASE/);
});

test('login feedback is placed after the activation button and has an accessible alert region', () => {
  const activationButton = html.indexOf('App.Auth.openActivationModal()');
  const feedback = html.indexOf('id="login-hint" class="login-feedback"');
  assert.ok(activationButton >= 0 && feedback > activationButton, 'feedback should appear below the subscription/activation button');
  assert.match(html, /id="login-hint" class="login-feedback" role="alert" aria-live="assertive"/);
  assert.match(stability, /#login-hint\.login-feedback\.is-visible\s*\{\s*display:block/);
});

test('cloud login gives clear password and connectivity errors without mentioning Render', () => {
  const controller = fs.readFileSync(path.join(root, 'js/modules/auth-login-controller.js'), 'utf8');
  assert.match(controller, /invalid_password:'كلمة المرور غير صحيحة/);
  assert.match(controller, /تعذر الاتصال بالسيرفر السحابي/);
  assert.match(controller, /انتهت مهلة الاتصال بالسيرفر السحابي/);
  assert.doesNotMatch(controller, /Render/);
});

test('login UI and service worker cache versions are bumped together', () => {
  assert.match(html, /bakry-stability\.css\?v=9\.3\.77/);
  assert.match(html, /auth-login-controller\.js\?v=9\.3\.47/);
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(sw, /bakry-stability\.css\?v=9\.3\.77/);
  assert.match(sw, /auth-login-controller\.js\?v=9\.3\.47/);
});


test('subscription activation keeps the API URL internal on mobile and desktop', () => {
  assert.doesNotMatch(html, /activation-api-url|login-api-url/);
  assert.doesNotMatch(html, /اتصال Render مضبوط تلقائيًا/);
});
