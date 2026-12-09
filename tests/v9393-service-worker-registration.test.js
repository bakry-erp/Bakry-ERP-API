'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function runRegistrationHarness({ responseStatus = 200, contentType = 'application/javascript', existingActive = false } = {}) {
  const listeners = {};
  let registerCalls = 0;
  const registration = {
    scope: 'https://example.test/bakry/',
    active: { state: 'activated', scriptURL: 'https://example.test/bakry/sw.js' },
    waiting: null,
    installing: null,
    update: async () => undefined
  };
  const sandbox = {
    URL,
    Promise,
    Date,
    Object,
    String,
    Boolean,
    Error,
    setTimeout,
    clearTimeout,
    location: { protocol: 'https:', hostname: 'example.test', origin: 'https://example.test', href: 'https://example.test/bakry/index.html' },
    document: {
      baseURI: 'https://example.test/bakry/index.html',
      readyState: 'interactive',
      addEventListener(name, fn) { listeners[name] = fn; }
    },
    navigator: { onLine: true,
      serviceWorker: {
        async getRegistration() { return existingActive ? registration : null; },
        async register(url, options) {
          registerCalls += 1;
          assert.equal(url, 'https://example.test/bakry/sw.js');
          assert.equal(options.scope, 'https://example.test/bakry/');
          return registration;
        }
      }
    },
    fetch: async () => ({
      ok: responseStatus >= 200 && responseStatus < 300,
      status: responseStatus,
      headers: { get: name => name === 'content-type' ? contentType : null }
    }),
    window: { isSecureContext: true }
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.navigator = sandbox.navigator;
  sandbox.window.document = sandbox.document;
  vm.runInNewContext(read('js/platform/service-worker-registration.js'), sandbox, { timeout: 1000 });
  return { sandbox, registration, get registerCalls() { return registerCalls; } };
}

test('ERP registers its worker immediately after parsing and exposes successful readiness', async () => {
  const harness = runRegistrationHarness({ existingActive: true });
  const result = await harness.sandbox.window.BakryServiceWorkerRegistration.ready();
  assert.equal(result.ok, true);
  assert.equal(result.registration.scope, 'https://example.test/bakry/');
  assert.equal(result.state.status, 'active-existing-reused');
  assert.equal(harness.registerCalls, 0);
});

test('ERP worker preflight reports HTTP errors and does not attempt invalid registration', async () => {
  const harness = runRegistrationHarness({ responseStatus: 404 });
  const result = await harness.sandbox.window.BakryServiceWorkerRegistration.ready();
  assert.equal(result.ok, false);
  assert.match(result.error, /HTTP 404/);
  assert.equal(result.state.status, 'failed');
  assert.equal(harness.registerCalls, 0);
});

test('ERP worker preflight rejects an incorrect JavaScript MIME type', async () => {
  const harness = runRegistrationHarness({ contentType: 'text/html; charset=utf-8' });
  const result = await harness.sandbox.window.BakryServiceWorkerRegistration.ready();
  assert.equal(result.ok, false);
  assert.match(result.error, /نوع محتوى sw\.js مفقود أو غير صالح/);
  assert.equal(harness.registerCalls, 0);
});

test('V9.4.4 release identity, invoice fallback, manifest and worker cache are synchronized', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.4\.4'/);
  assert.match(read('js/modules/sales.js'), /'V9\.4\.4'/);
  const release = JSON.parse(read('release.json'));
  assert.equal(release.cacheName, 'bakry-erp-local-v944-r48');
  assert.match(read('sw.js'), /DEFAULT_CACHE_NAME = 'bakry-erp-migration-staging-r1'/);
  assert.match(read('index.html'), /app-release\.js\?v=9\.4\.4-r48/);
  assert.match(read('index.html'), /service-worker-registration\.js\?v=9\.4\.4-r48/);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  for (const icon of manifest.icons) assert.ok(fs.existsSync(path.join(root, icon.src.split('?')[0])));
});
