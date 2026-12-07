import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../../js/ui-preferences.js'), 'utf8');

function createSurface(storage, standalone, screenWidth = 393, search = '', sessionStorage = new Map(), userAgent = 'Mozilla/5.0 (Linux; Android 14) Mobile') {
  const attrs = {};
  const meta = { content: '', setAttribute(name, value) { if (name === 'content') this.content = value; } };
  const layoutHint = { textContent: '' };
  const layoutSelect = {
    value: 'desktop', disabled: false, title: '', attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    parentElement: { querySelector(selector) { return selector === 'small' ? layoutHint : null; } }
  };
  const listeners = {};
  const location = { search, pathname: '/Bakry-erp/', hash: '#dashboard' };
  const history = { state: null, lastUrl: null, replaceState(_state, _title, url) { this.lastUrl = url; } };
  const document = {
    referrer: '', readyState: 'complete', hidden: false,
    documentElement: { setAttribute(name, value) { attrs[name] = value; } },
    querySelector(selector) { return selector === 'meta[name="viewport"]' ? meta : null; },
    getElementById(id) { return id === 'set-layout-mode' ? layoutSelect : null; },
    addEventListener(name, callback) { (listeners[name] ||= []).push(callback); }
  };
  const window = {
    document, history, location,
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); }
    },
    sessionStorage: {
      getItem(key) { return sessionStorage.has(key) ? sessionStorage.get(key) : null; },
      setItem(key, value) { sessionStorage.set(key, String(value)); }
    },
    navigator: { standalone, userAgent },
    screen: { width: screenWidth },
    location,
    addEventListener(name, callback) { (listeners[name] ||= []).push(callback); },
    matchMedia(query) { return { matches: query === '(display-mode: standalone)' && standalone }; }
  };
  vm.runInNewContext(source, { window, Boolean, Number, Math, JSON, String, URLSearchParams });
  return { prefs: window.BakryUIPreferences, attrs, meta, layoutSelect, layoutHint, listeners, location, history, sessionStorage };
}

test('browser and installed PWA keep independent visual preferences', () => {
  const sharedOriginStorage = new Map([['motomax_branding', JSON.stringify({ theme: 'light', name: 'معرض البكري' })]]);
  const browser = createSurface(sharedOriginStorage, false);
  const pwa = createSurface(sharedOriginStorage, true);
  browser.prefs.setTheme('dark');
  browser.prefs.setLayout('desktop');
  pwa.prefs.setTheme('bluegold');
  pwa.prefs.setLayout('desktop');
  assert.equal(browser.prefs.get().theme, 'dark');
  assert.equal(browser.prefs.get().layout, 'desktop');
  assert.equal(pwa.prefs.get().theme, 'bluegold');
  assert.equal(pwa.prefs.get().layout, 'desktop');
  assert.equal(browser.prefs.get().surface, 'browser');
  assert.equal(pwa.prefs.get().surface, 'pwa');
  assert.match(browser.meta.content, /^width=1100,/);
  assert.match(pwa.meta.content, /^width=1100,/);
  assert.equal(pwa.layoutSelect.disabled, false);
  assert.equal(pwa.layoutSelect.value, 'desktop');
});

test('a legacy showroom theme never overrides the default white theme', () => {
  const storage = new Map([['motomax_branding', JSON.stringify({ theme: 'dark', name: 'معرض البكري' })]]);
  const browser = createSurface(storage, false);
  assert.equal(browser.prefs.get().theme, 'light');
  assert.equal(JSON.parse(storage.get('motomax_branding')).name, 'معرض البكري');
});

test('installed PWA on a computer defaults to desktop and allows manual layout choice', () => {
  const pwa = createSurface(new Map(), true, 1440, '', new Map(), 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit Chrome/140.0');
  assert.equal(pwa.prefs.get().layout, 'auto');
  assert.match(pwa.meta.content, /^width=device-width,/);
  pwa.prefs.setLayout('mobile');
  assert.equal(pwa.prefs.get().layout, 'mobile');
  assert.match(pwa.meta.content, /^width=430,/);
  pwa.prefs.setLayout('desktop');
  assert.equal(pwa.prefs.get().layout, 'desktop');
  assert.match(pwa.meta.content, /^width=device-width,/);
});

test('visual preferences do not overwrite shared business branding data', () => {
  const storage = new Map([['motomax_branding', JSON.stringify({ theme: 'light', name: 'معرض البكري' })]]);
  const browser = createSurface(storage, false);
  browser.prefs.setTheme('bluegold');
  const branding = JSON.parse(storage.get('motomax_branding'));
  assert.equal(branding.name, 'معرض البكري');
  assert.equal(branding.theme, 'light');
  assert.equal(JSON.parse(storage.get('bakry_ui_preferences_v1_browser')).theme, 'bluegold');
});

test('PWA fallback launch marker is removed from the address and scoped to the app session', () => {
  const session = new Map();
  const firstLaunch = createSurface(new Map(), false, 1440, '?bakry_surface=pwa&ref=home', session);
  assert.equal(firstLaunch.prefs.get().surface, 'pwa');
  assert.equal(firstLaunch.prefs.get().layout, 'auto');
  assert.equal(firstLaunch.history.lastUrl, '/Bakry-erp/?ref=home#dashboard');
  assert.equal(session.get('bakry_pwa_surface_session_v1'), '1');
  const secondPage = createSurface(new Map(), false, 1440, '?ref=home', session);
  assert.equal(secondPage.prefs.get().surface, 'pwa');
  assert.equal(secondPage.prefs.get().layout, 'auto');
});

test('ordinary browser tabs remain browser surfaces and retain their own desktop setting', () => {
  const storage = new Map([['bakry_ui_preferences_v1_browser', JSON.stringify({ layout: 'desktop' })]]);
  const browser = createSurface(storage, false, 1440, '?ref=home', new Map(), 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit Chrome/140.0');
  assert.equal(browser.prefs.get().surface, 'browser');
  assert.equal(browser.prefs.get().layout, 'desktop');
  assert.match(browser.meta.content, /^width=device-width,/);
});
