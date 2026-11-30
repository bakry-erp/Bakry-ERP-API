import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const modulesDir = path.join(root, 'js/modules');
const modulePairs = [
  ['calculator','Calculator'],['security','Security'],['duplicate-checker','DuplicateChecker'],['auth','Auth'],
  ['dashboard','Dashboard'],['customers','Customers'],['guarantors','Guarantors'],['suppliers','Suppliers'],
  ['products','Products'],['sales','Sales'],['installments','Installments'],['accounting','Accounting'],
  ['defaults','Defaults'],['traffic','Traffic'],['reports','Reports'],['settings','Settings'],['audit','Audit']
];
const moduleNames = [...modulePairs.map(([slug]) => slug), 'auth-login-controller'];

test('App business domains are separate files loaded after the core coordinator', () => {
  const core = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.ok(Buffer.byteLength(core) < 60000, 'App coordinator should remain a small orchestration layer');
  assert.match(html, /js\/app\.js\?v=9\.3\.9/);
  const coreTag = html.indexOf('js/app.js?v=9.3.9');
  const liveSearchTag = html.indexOf('js/live-search.js');
  assert.ok(coreTag >= 0 && liveSearchTag > coreTag);
  for (const name of moduleNames) {
    const file = path.join(modulesDir, name + '.js');
    assert.ok(fs.existsSync(file), `Missing module ${name}.js`);
    const htmlVersion = name === 'settings' ? '9.3.9-r2' : (name === 'auth' || name === 'auth-login-controller') ? '9.3.13' : '9.3.8';
    assert.ok(html.includes(`js/modules/${name}.js?v=${htmlVersion}`), `Module ${name} is not loaded by index.html`);
    const swVersion = name === 'settings' ? '9.3.9-r2' : (name === 'auth' || name === 'auth-login-controller') ? '9.3.13' : '9.3.8';
    assert.ok(sw.includes(`./js/modules/${name}.js?v=${swVersion}`), `Module ${name} is not precached`);
    assert.ok(html.indexOf(`js/modules/${name}.js?v=${htmlVersion}`) > coreTag, `Module ${name} must load after App core`);
  }
  assert.match(html, /js\/modules\/auth-login-controller\.js\?v=9\.3\.13/);
  assert.match(sw, /bakry-erp-local-v41/);
});

test('all separated modules attach to App without replacing the core object', () => {
  const App = { coreSentinel: true };
  const window = {};
  const context = vm.createContext({ App, window, console, setTimeout, clearTimeout, Date, Math, Number, String, Boolean, JSON, URL, URLSearchParams });
  for (const name of moduleNames) {
    const source = fs.readFileSync(path.join(modulesDir, name + '.js'), 'utf8');
    vm.runInContext(source, context, { filename: name + '.js' });
  }
  assert.equal(App.coreSentinel, true);
  for (const [slug, key] of modulePairs) assert.ok(App[key], `App.${key} was not registered from ${slug}.js`);
  assert.equal(typeof window.BakryLoginController?.login, 'function');
});

test('App.Auth.login delegates to the isolated login controller', async () => {
  const App = {};
  const window = {};
  const context = vm.createContext({ App, window, console, setTimeout, clearTimeout, Date, Math, Number, String, Boolean, JSON, URL, URLSearchParams });
  for (const name of ['auth.js','auth-login-controller.js']) {
    vm.runInContext(fs.readFileSync(path.join(modulesDir, name), 'utf8'), context, { filename: name });
  }
  const expected = { delegated: true };
  window.BakryLoginController = { login(event) { return Promise.resolve({ event, receiver: this === App.Auth, delegated: true }); } };
  const result = await App.Auth.login('login-event');
  assert.deepEqual({ event: result.event, receiver: result.receiver, delegated: result.delegated }, { event: 'login-event', receiver: true, delegated: true });
});

test('module documentation records the shared service boundaries', () => {
  const doc = fs.readFileSync(path.join(modulesDir, 'MODULES_AR.md'), 'utf8');
  assert.match(doc, /MotoDB/);
  assert.match(doc, /CloudSync/);
  assert.match(doc, /index\.html/);
  assert.match(doc, /sw\.js/);
  assert.match(doc, /لا تُنشئ الوحدة اتصال قاعدة بيانات/);
});
