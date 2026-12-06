import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('release marker never matches the html root and never replaces the page DOM', () => {
  const source = fs.readFileSync(path.join(root, 'js/core/app-release.js'), 'utf8');
  const meta = { content: 'pending' };
  const html = {
    textContent: '<head>HEAD</head><body><main id="app-wrapper">LOGIN FORM</main></body>',
    dataset: {},
    setAttribute(name, value) { this[name] = value; }
  };
  const body = { textContent: '<main id="app-wrapper">LOGIN FORM</main>' };
  const labels = [
    { textContent: 'pending', ariaLabel: '', setAttribute(name, value) { this[name] = value; } },
    { textContent: 'pending', ariaLabel: '', setAttribute(name, value) { this[name] = value; } }
  ];
  const document = {
    documentElement: html,
    body,
    querySelector(selector) {
      assert.equal(selector, 'meta[name="bakry-app-version"]');
      return meta;
    },
    querySelectorAll(selector) {
      assert.equal(selector, '.sidebar-build-version [data-app-release]');
      // Model the browser selector: the root becomes a match only if data-app-release
      // is incorrectly assigned to <html>.
      return html.dataset.appRelease ? [html, ...labels] : labels;
    }
  };
  const window = {};
  vm.runInNewContext(source, { document, window });
  assert.equal(html.dataset.releaseVersion, 'V9.3.80');
  assert.equal(html.dataset.appRelease, undefined);
  assert.match(html.textContent, /LOGIN FORM/);
  assert.match(body.textContent, /LOGIN FORM/);
  assert.equal(meta.content, '9.3.80');
  assert.ok(labels.every(label => label.textContent === 'V9.3.80'));
  assert.equal(window.BakryAppRelease.version, 'V9.3.80');
});
