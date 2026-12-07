import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const modulePairs = [
  ['calculator','Calculator'],['security','Security'],['duplicate-checker','DuplicateChecker'],['auth','Auth'],
  ['dashboard','Dashboard'],['customers','Customers'],['guarantors','Guarantors'],['suppliers','Suppliers'],
  ['products','Products'],['sales','Sales'],['installments','Installments'],['accounting','Accounting'],
  ['defaults','Defaults'],['traffic','Traffic'],['reports','Reports'],['settings','Settings'],['audit','Audit']
];
const businessNames = [...modulePairs.map(([name]) => name), 'auth-login-controller'];
const coreNames = ['app-state','app-activity','app-navigation','app-data','app-permissions','app-search','app-notifications','app-ui'];
const dataNames = ['moto-db-core','moto-db-sync','moto-db-records','moto-db-backups'];

test('app.js and db.js remain small compatibility entry points; index has no inline JavaScript', () => {
  assert.ok(Buffer.byteLength(read('js/app.js')) < 1000);
  assert.ok(Buffer.byteLength(read('js/db.js')) < 2500);
  const html = read('index.html');
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i);
  assert.doesNotMatch(html, /id="(?:login|activation)-api-url"/);
  assert.match(html, /css\/index-layout-extracted\.css\?v=9\.3\.15/);
  assert.ok(fs.existsSync(path.join(root,'css/index-layout-extracted.css')));
});

test('app core, storage, and UI responsibilities are physically separated and linked', () => {
  const html = read('index.html');
  const sw = read('sw.js');
  const files = [
    'js/core/api-config.js','js/core/app-state.js', ...coreNames.map(n => `js/core/${n}.js`).filter(p => p !== 'js/core/app-state.js'),
    'js/data/moto-db-core.js','js/data/moto-db-sync.js','js/data/moto-db-records.js','js/data/moto-db-backups.js','js/data/moto-db-ready.js',
    'js/ui/dialogs.js','js/ui/date-fields.js','js/platform/credential-isolation.js'
  ];
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(root,file)), `missing ${file}`);
    assert.ok(html.includes(file), `${file} is not loaded by index.html`);
    assert.ok(sw.includes('./'+file), `${file} is not precached`);
  }
  assert.match(read('js/data/moto-db-ready.js'), /assertReady\(\)/);
  assert.match(read('js/db.js'), /registerModule/);
  assert.match(read('js/core/api-config.js'), /getOwnerApiBase/);
  assert.match(read('js/core/api-config.js'), /getTenantApiBase/);
});

test('script order creates shared namespaces before modules that extend them', () => {
  const html = read('index.html');
  const pos = s => html.indexOf(s);
  assert.ok(pos('js/core/api-config.js') < pos('js/db.js'));
  assert.ok(pos('js/db.js') < pos('js/data/moto-db-core.js'));
  assert.ok(pos('js/data/moto-db-backups.js') < pos('js/data/moto-db-ready.js'));
  assert.ok(pos('js/core/app-state.js') < pos('js/app.js'));
  assert.ok(pos('js/app.js') < pos('js/core/app-activity.js'));
  assert.ok(pos('js/core/app-ui.js') < pos('js/modules/calculator.js'));
  assert.ok(pos('js/modules/auth.js') < pos('js/modules/auth-login-controller.js'));
  assert.ok(pos('js/modules/auth-login-controller.js') < pos('js/core/app-startup.js'));
});

test('all business modules attach to App without replacing the shared object', () => {
  const App = { coreSentinel: true };
  const window = { App };
  const memory = new Map();
  const localStorage = { getItem(key) { return memory.get(key) || null; }, setItem(key, value) { memory.set(key, String(value)); } };
  const context = vm.createContext({ App, window, localStorage, console, setTimeout, clearTimeout, Date, Math, Number, String, Boolean, JSON, URL, URLSearchParams });
  vm.runInContext(read('js/app.js'), context, { filename: 'app.js' });
  for (const name of coreNames) vm.runInContext(read(`js/core/${name}.js`), context, { filename: name+'.js' });
  for (const name of businessNames) vm.runInContext(read(`js/modules/${name}.js`), context, { filename: name+'.js' });
  assert.equal(App.coreSentinel, true);
  for (const [, key] of modulePairs) assert.ok(App[key], `App.${key} is not registered`);
  assert.equal(typeof window.BakryLoginController?.login, 'function');
});

test('owner console is decomposed into API, auth, provisioning, subscriptions and bootstrap modules', () => {
  const html = read('owner-app/index.html');
  const names = ['shared','api-client','auth-controller','subscriptions-controller','bootstrap'];
  for (const name of names) {
    assert.ok(fs.existsSync(path.join(root,`owner-app/assets/js/owner/${name}.js`)));
    assert.ok(html.includes(`assets/js/owner/${name}.js`));
    assert.ok(read('owner-app/sw.js').includes(`./assets/js/owner/${name}.js`));
  }
  assert.ok(Buffer.byteLength(read('js/owner.js')) < 1000);
});

test('module documentation records the separate authentication and storage boundaries', () => {
  const doc = read('js/modules/MODULES_AR.md');
  assert.match(doc, /bakry_owner_token/);
  assert.match(doc, /bakry_tenant_token/);
  assert.match(doc, /لا تضف منطقًا تجاريًا إلى `app.js` أو `db.js`/);
  assert.match(doc, /Service Worker/);
});
