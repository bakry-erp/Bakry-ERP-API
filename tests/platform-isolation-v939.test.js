import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, '../..');
const platformFiles = [
  'js/platform/browser-engine.js',
  'js/platform/pwa-engine.js',
  'js/platform/responsive-engine.js',
  'js/platform/platform-manager.js',
  'js/ui-preferences.js'
];

function boot({ standalone = false, search = '', userAgent = 'Mozilla/5.0 (Linux; Android 14) Mobile', screenWidth = 412, storage = new Map(), session = new Map() } = {}) {
  const attrs = {};
  const rootClasses = new Set();
  const meta = { content: '', setAttribute(name, value) { if (name === 'content') this.content = value; } };
  const layoutHint = { textContent: '' };
  const select = {
    value: 'desktop', disabled: false, title: '', attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    parentElement: { querySelector(name) { return name === 'small' ? layoutHint : null; } }
  };
  const listeners = {};
  const location = { search, pathname: '/Bakry-erp/', hash: '#dashboard' };
  const history = { state: null, lastUrl: null, replaceState(_state, _title, url) { this.lastUrl = url; } };
  const document = {
    referrer: '', readyState: 'complete', hidden: false,
    documentElement: {
      setAttribute(name, value) { attrs[name] = value; },
      classList: { toggle(name, enabled) { if (enabled) rootClasses.add(name); else rootClasses.delete(name); } }
    },
    querySelector(selector) { return selector === 'meta[name="viewport"]' ? meta : null; },
    getElementById(id) { return id === 'set-layout-mode' ? select : null; },
    addEventListener(name, fn) { (listeners[name] ||= []).push(fn); }
  };
  const window = {
    document, history, location, screen: { width: screenWidth },
    navigator: { standalone: false, userAgent },
    localStorage: { getItem(key) { return storage.has(key) ? storage.get(key) : null; }, setItem(key, value) { storage.set(key, String(value)); } },
    sessionStorage: { getItem(key) { return session.get(key) ?? null; }, setItem(key, value) { session.set(key, String(value)); } },
    matchMedia(query) { return { matches: standalone && query === '(display-mode: standalone)' }; },
    addEventListener(name, fn) { (listeners[name] ||= []).push(fn); }
  };
  const context = { window, URLSearchParams, Set, Map, Boolean, Number, Math, JSON, String };
  for (const file of platformFiles) vm.runInNewContext(fs.readFileSync(path.join(project, file), 'utf8'), context, { filename: file });
  return { window, attrs, rootClasses, meta, select, layoutHint, listeners, history, storage, session };
}

test('installed PWA on a desktop computer uses the desktop layout', () => {
  const app = boot({ standalone: true, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit Chrome/140.0', screenWidth: 980 });
  const prefs = app.window.BakryUIPreferences;
  assert.equal(prefs.get().surface, 'pwa');
  assert.equal(prefs.get().layout, 'auto');
  assert.equal(app.attrs['data-bakry-surface'], 'pwa');
  assert.equal(app.attrs['data-layout-mode'], 'desktop');
  assert.match(app.meta.content, /^width=device-width,/);
  assert.equal(app.select.disabled, false);
  assert.equal(app.select.value, 'auto');
  assert.ok(!app.rootClasses.has('bakry-pwa-mobile-surface'));
  prefs.setLayout('mobile');
  assert.equal(app.attrs['data-layout-mode'], 'mobile');
  assert.ok(app.rootClasses.has('bakry-pwa-mobile-surface'));
});

test('installed PWA on an Android phone remains in mobile layout automatically', () => {
  const app = boot({ standalone: true, userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile', screenWidth: 412 });
  assert.equal(app.window.BakryUIPreferences.get().layout, 'auto');
  assert.equal(app.attrs['data-layout-mode'], 'mobile');
  assert.match(app.meta.content, /^width=412,/);
  assert.ok(app.rootClasses.has('bakry-pwa-mobile-surface'));
});

test('browser Desktop Site remains a browser surface and does not become PWA', () => {
  const app = boot({ standalone: false, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit Chrome/140.0', screenWidth: 980 });
  const prefs = app.window.BakryUIPreferences;
  assert.equal(prefs.get().surface, 'browser');
  assert.equal(prefs.get().layout, 'auto');
  assert.equal(app.attrs['data-bakry-surface'], 'browser');
  assert.match(app.meta.content, /^width=device-width,/);
  assert.equal(app.select.disabled, false);
});

test('browser layout and PWA layout preferences stay in separate storage records', () => {
  const storage = new Map();
  const browser = boot({ standalone: false, storage });
  browser.window.BakryUIPreferences.setLayout('desktop');
  const pwa = boot({ standalone: true, storage });
  pwa.window.BakryUIPreferences.setLayout('desktop');
  assert.equal(JSON.parse(storage.get('bakry_ui_preferences_v1_browser')).layout, 'desktop');
  assert.equal(JSON.parse(storage.get('bakry_ui_preferences_v1_pwa')).layout, 'desktop');
  assert.equal(browser.window.BakryUIPreferences.get().layout, 'desktop');
  assert.equal(pwa.window.BakryUIPreferences.get().layout, 'desktop');
});

test('manifest launch marker is consumed and remains scoped to the PWA tab session', () => {
  const session = new Map();
  const app = boot({ standalone: false, search: '?bakry_surface=pwa&ref=home', screenWidth: 980, session });
  assert.equal(app.window.BakryUIPreferences.get().surface, 'pwa');
  assert.equal(app.session.get('bakry_pwa_surface_session_v1'), '1');
  assert.equal(app.history.lastUrl, '/Bakry-erp/?ref=home#dashboard');
});

test('PWA lock stylesheet overrides desktop sidebar/media-query behavior independent of viewport width', () => {
  const css = fs.readFileSync(path.join(project, 'css/pwa-mobile.css'), 'utf8');
  assert.match(css, /html\[data-bakry-surface="pwa"\]\[data-layout-mode="mobile"\] \.sidebar[\s\S]*?transform: translateX\(110%\) !important/);
  assert.match(css, /html\[data-bakry-surface="pwa"\]\[data-layout-mode="mobile"\] \.main-content[\s\S]*?margin: 0 !important/);
  assert.match(css, /html\[data-bakry-surface="pwa"\]\[data-layout-mode="mobile"\] #bakry-menu-toggle[\s\S]*?display: inline-flex !important/);
  const html = fs.readFileSync(path.join(project, 'index.html'), 'utf8');
  assert.ok(html.indexOf('js/platform/platform-manager.js') < html.indexOf('css/pwa-mobile.css'));
  assert.ok(html.indexOf('css/pwa-mobile.css') > html.indexOf('css/bakry-stability.css'));
});

test('Service Worker precaches all platform engines and the PWA lock stylesheet', () => {
  const sw = fs.readFileSync(path.join(project, 'sw.js'), 'utf8');
  assert.match(sw, /bakry-erp-local-v58/);
  for (const file of ['browser-engine.js', 'pwa-engine.js', 'responsive-engine.js', 'platform-manager.js']) assert.ok(sw.includes(`./js/platform/${file}?v=9.3.22`));
  assert.ok(sw.includes('./css/pwa-mobile.css?v=9.3.22'));
});
