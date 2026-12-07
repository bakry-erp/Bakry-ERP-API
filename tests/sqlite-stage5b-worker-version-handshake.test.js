import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadStage5b(storedReport = null) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, textContent: '', disabled: false, style: {}, listeners: {}, children: [],
      addEventListener(type, fn) { this.listeners[type] = fn; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      setAttribute() {}
    });
    return elements.get(id);
  };
  const localData = new Map();
  if (storedReport) localData.set('bakry_erp_stage5b_smart_shadow_verification_v1', JSON.stringify(storedReport));
  const localStorage = {
    getItem(key) { return localData.get(key) ?? null; },
    setItem(key, value) { localData.set(key, String(value)); },
    removeItem(key) { localData.delete(key); }
  };
  const controlDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      return {
        objectStore() {
          return {
            get() {
              const request = {};
              queueMicrotask(() => { request.result = undefined; request.onsuccess?.(); });
              return request;
            }
          };
        }
      };
    },
    close() {}
  };
  const indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => { request.result = controlDb; request.onsuccess?.(); });
      return request;
    }
  };
  const bridge = { version: '9.3.81', status: () => ({ originLockHeld: true }) };
  const windowObject = {
    BakryAppRelease: { version: 'V9.3.81' },
    BakrySmartProcessingEngine: { estimateBatchSize: () => 64 },
    BakrySQLiteBridge: bridge,
    dispatchEvent() {},
    addEventListener() {}
  };
  const context = {
    window: windowObject,
    document: { getElementById: element, createElement: tag => ({ tagName: tag, className: '', textContent: '', append() {} }) },
    navigator: { storage: { async persisted() { return true; } } },
    indexedDB, localStorage, CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
    Date, Math, Number, String, Boolean, Object, Array, Map, Set, WeakSet, Promise, JSON,
    Error, TypeError, RegExp, TextEncoder, ArrayBuffer, Uint8Array, queueMicrotask,
    setTimeout, clearTimeout, setInterval, clearInterval, console,
    crypto: { randomUUID: () => 'test-run-id', getRandomValues: value => value }
  };
  vm.runInNewContext(read('js/data/sqlite-stage5b-smart-shadow-verification.js'), context, {
    filename: 'sqlite-stage5b-smart-shadow-verification.js'
  });
  return { api: windowObject.BakrySQLiteShadowVerification, elements, bridge, windowObject };
}

test('Stage 5B validates worker build version against the actual bridge build, not its old protocol marker', () => {
  const { api, bridge } = loadStage5b();
  const hello = {
    workerVersion: '9.3.81', workerType: 'DedicatedWorker', liveWritesEnabled: false
  };
  assert.equal(api.internals.assertWorkerIdentity(hello, bridge), true);
  assert.throws(() => api.internals.assertWorkerIdentity({ ...hello, workerVersion: '9.3.77' }, bridge), /Worker .* Bridge/);
  assert.throws(() => api.internals.assertWorkerIdentity({ ...hello, liveWritesEnabled: true }, bridge), /تعطيل الكتابة التشغيلية/);
  assert.throws(() => api.internals.assertWorkerIdentity(hello, { ...bridge, status: () => ({ originLockHeld: false }) }), /قفل OPFS/);
});

test('a blocked Stage 5B report is restored as incomplete and never paints a false 100 percent bar', () => {
  const { elements } = loadStage5b({
    release: 'V9.3.68', testedAt: '2026-12-05T20:36:56.890Z',
    reportStatus: 'blocked', reportComplete: false, status: 'blocked', rows: []
  });
  assert.equal(elements.get('stage5b-progress-bar').style.width, '0%');
  assert.match(elements.get('stage5b-progress-text').textContent, /0%/);
  assert.doesNotMatch(elements.get('stage5b-progress-text').textContent, /100%/);
});

test('SQLite test page loads the central release identity before diagnostics that stamp report releases', () => {
  const html = read('sqlite-test.html');
  const releaseIndex = html.indexOf('js/core/app-release.js?v=9.3.92');
  const diagnosticIndex = html.indexOf('js/data/sqlite-diagnostics-page.js?v=9.3.89');
  const diagnostics = read('js/data/sqlite-diagnostics-page.js');
  const desktop = read('js/data/sqlite-desktop-surface-diagnostics.js');
  assert.ok(releaseIndex >= 0 && diagnosticIndex > releaseIndex);
  assert.match(diagnostics, /const RELEASE = window\.BakryAppRelease\?\.version/);
  assert.match(desktop, /release: window\.BakryAppRelease\?\.version/);
});
