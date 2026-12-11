'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ORIGIN = 'https://example.test';
const SCOPE = `${ORIGIN}/bakry/`;
const sha = value => createHash('sha256').update(value).digest('hex');

class MemoryCache {
  constructor(name) { this.name = name; this.values = new Map(); }
  async match(input, options = {}) {
    const raw = typeof input === 'string' ? input : input?.url;
    if (!raw) return undefined;
    const wanted = new URL(raw, SCOPE);
    for (const [key, response] of this.values) {
      const current = new URL(key);
      if (options.ignoreSearch) { current.search = ''; wanted.search = ''; }
      if (current.href === wanted.href) return response.clone();
    }
    return undefined;
  }
  async put(input, response) {
    const raw = typeof input === 'string' ? input : input?.url;
    this.values.set(new URL(raw, SCOPE).href, response.clone());
  }
  async keys() { return [...this.values.keys()].map(url => new Request(url)); }
}
class MemoryCacheStorage {
  constructor() { this.items = new Map(); }
  async open(name) { if (!this.items.has(name)) this.items.set(name, new MemoryCache(name)); return this.items.get(name); }
  async has(name) { return this.items.has(name); }
  async delete(name) { return this.items.delete(name); }
  async keys() { return [...this.items.keys()]; }
}

function makeManifest(resources, cacheName = 'bakry-erp-local-v9413-r57') {
  return { version: '9.4.13', displayVersion: 'V9.4.13', cacheName,
    assets: { resourceCount: resources.length, resources } };
}
function resource(url, content) { return { url, required: true, sha256: sha(content) }; }

async function runWorker({ requestUrl, mode = 'navigate', manifest = null, networkAssets = {}, badHashes = false, noVersionedCache = false }) {
  const caches = new MemoryCacheStorage();
  const handlers = {};
  const networkCalls = [];
  const contents = { ...networkAssets };
  const resources = manifest?.assets?.resources || [];
  const release = manifest || makeManifest(resources);
  const meta = await caches.open('bakry-erp-sw-meta-r1');
  if (!noVersionedCache) {
    const active = await caches.open(release.cacheName);
    await active.put(`${SCOPE}release.json`, new Response(JSON.stringify(release), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    await meta.put(`${SCOPE}__bakry_internal__/active-cache.json`, new Response(JSON.stringify({ cacheName: release.cacheName }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
  }
  const fetchMock = async input => {
    const url = typeof input === 'string' ? input : input.url;
    networkCalls.push(url);
    if (url === `${SCOPE}release.json`) {
      return new Response(JSON.stringify(release), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const body = contents[url];
    if (body === undefined) return new Response('not found', { status: 404 });
    const finalBody = badHashes && url.includes('missing.js') ? `${body}tampered` : body;
    const type = url.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8';
    return new Response(finalBody, { status: 200, headers: { 'Content-Type': type } });
  };
  const self = {
    location: { origin: ORIGIN },
    registration: { scope: SCOPE },
    clients: { matchAll: async () => [], claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener(name, handler) { handlers[name] = handler; }
  };
  const sandbox = {
    self, caches, URL, Request, Response, Headers, Promise, Set, Map, Array, Object, String, Number, RegExp,
    Date, Error, Math, JSON, console: { warn() {}, error() {}, log() {} }, crypto: webcrypto,
    fetch: fetchMock, setTimeout, clearTimeout
  };
  const request = { method: 'GET', url: requestUrl, mode, headers: new Headers() };
  let responsePromise;
  // Capture the listener without exposing test-only hooks in production SW code.
  vm.runInNewContext(read('sw.js'), sandbox, { timeout: 2000 });
  handlers.fetch({ request, respondWith(value) { responsePromise = Promise.resolve(value); } });
  return { response: await responsePromise, caches, networkCalls, release };
}

test('missing installed JS asset is restored only after local-manifest SHA-256 verification', async () => {
  const body = 'window.BakryRecovered = true;';
  const assetUrl = `${SCOPE}js/missing.js?v=9.4.13-r57`;
  const manifest = makeManifest([resource('./js/missing.js?v=9.4.13-r57', body)]);
  // Release validation requires a realistic, non-empty release manifest.
  for (let i = 0; i < 19; i++) manifest.assets.resources.push(resource(`./assets/required-${i}.js`, `asset-${i}`));
  manifest.assets.resourceCount = manifest.assets.resources.length;
  const result = await runWorker({ requestUrl: assetUrl, mode: 'same-origin', manifest, networkAssets: { [assetUrl]: body } });
  assert.equal(result.response.status, 200);
  assert.equal(await result.response.text(), body);
  assert.ok(result.networkCalls.includes(assetUrl));
  assert.ok(!result.networkCalls.includes(`${SCOPE}release.json`), 'must not consult the current network release manifest');
});

test('a digest mismatch is rejected and the missing asset is not cached', async () => {
  const body = 'window.BakryRecovered = true;';
  const assetUrl = `${SCOPE}js/missing.js?v=9.4.13-r57`;
  const manifest = makeManifest([resource('./js/missing.js?v=9.4.13-r57', body)]);
  for (let i = 0; i < 19; i++) manifest.assets.resources.push(resource(`./assets/required-${i}.js`, `asset-${i}`));
  manifest.assets.resourceCount = manifest.assets.resources.length;
  const result = await runWorker({ requestUrl: assetUrl, mode: 'same-origin', manifest, networkAssets: { [assetUrl]: body }, badHashes: true });
  assert.equal(result.response.status, 503);
  const cache = await result.caches.open(manifest.cacheName);
  assert.equal(await cache.match(assetUrl), undefined);
});

test('unlisted resources are never downloaded as an implicit update or fallback', async () => {
  const body = '<!doctype html><title>Bakry</title>';
  const manifest = makeManifest([resource('./index.html', body)]);
  for (let i = 0; i < 19; i++) manifest.assets.resources.push(resource(`./assets/required-${i}.js`, `asset-${i}`));
  manifest.assets.resourceCount = manifest.assets.resources.length;
  const result = await runWorker({ requestUrl: `${SCOPE}unlisted.js`, mode: 'same-origin', manifest, networkAssets: { [`${SCOPE}unlisted.js`]: 'evil' } });
  assert.equal(result.response.status, 503);
  assert.equal(result.networkCalls.length, 0);
});

test('a browser profile without any versioned cache bootstraps the first shell without deleting origin data', async () => {
  const html = '<!doctype html><html><title>Bakry ERP</title></html>';
  const resources = [resource('./index.html', html)];
  for (let i = 0; i < 19; i++) resources.push(resource(`./assets/required-${i}.js`, `asset-${i}`));
  const manifest = makeManifest(resources);
  const networkAssets = { [`${SCOPE}index.html`]: html };
  for (let i = 0; i < 19; i++) networkAssets[`${SCOPE}assets/required-${i}.js`] = `asset-${i}`;
  const result = await runWorker({ requestUrl: SCOPE, mode: 'navigate', manifest, networkAssets, noVersionedCache: true });
  assert.equal(result.response.status, 200);
  assert.equal(await result.response.text(), html);
  assert.ok(result.networkCalls.includes(`${SCOPE}release.json`));
  assert.ok(result.networkCalls.includes(`${SCOPE}index.html`));
  assert.ok(await result.caches.has(manifest.cacheName));
});

test('service-worker registration does not reload pages on controllerchange; manual updater owns reload', () => {
  const source = read('js/platform/service-worker-registration.js');
  assert.doesNotMatch(source, /addEventListener\(['"]controllerchange['"]/);
  const updater = read('js/platform/release-updater.js');
  assert.match(updater, /location\.reload\(\)/);
});
