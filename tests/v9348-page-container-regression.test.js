import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const navigation = fs.readFileSync(path.join(root, 'js/core/app-navigation.js'), 'utf8');
const serviceWorker = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');

test('settings page closes before the three standalone utility pages', () => {
  const marker = html.indexOf('<!-- 10A. OUTGOING REGISTER -->');
  const settingsStart = html.indexOf('<div id="settings-page" class="page">');
  assert.ok(settingsStart >= 0 && marker > settingsStart, 'settings and outgoing markers exist in order');
  const settingsMarkup = html.slice(settingsStart, marker).trimEnd();
  assert.match(settingsMarkup, /<\/div>\s*<!-- close settings-page; feature pages must be siblings, not nested -->\s*$/, 'settings-page must be closed before utility pages');
  assert.doesNotMatch(settingsMarkup, /id="(?:outgoing-register-page|six-month-audit-page|audit-page)"/, 'utility page markup must not be nested inside settings-page');
});

test('outgoing, six-month and audit pages are present as independent route containers', () => {
  for (const route of ['outgoing-register', 'six-month-audit', 'audit']) {
    assert.match(html, new RegExp(`<div id="${route}-page" class="page">`));
    assert.match(html, new RegExp(`data-tab="${route}"`));
  }
});

test('standalone read-only pages do not load the full dashboard snapshot', () => {
  assert.match(navigation, /\['audit',\s*'outgoing-register',\s*'six-month-audit'\]\.includes\(tabId\)/);
  assert.match(navigation, /const contentViewport = document\.querySelector\('\.content-wrapper'\);[\s\S]*contentViewport\.scrollTop = 0/);
});

test('service worker cache version is advanced and references the new navigation asset', () => {
  assert.match(serviceWorker, /bakry-erp-local-v88/);
  assert.match(serviceWorker, /app-navigation\.js\?v=9\.3\.48/);
});
