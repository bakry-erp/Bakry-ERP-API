import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(root, '../..');
const backend = path.resolve(root, '..');
const server = await readFile(path.join(backend, 'server.js'), 'utf8');
const worker = await readFile(path.join(backend, 'cloudflare-worker.js'), 'utf8');
const syncSource = await readFile(path.join(project, 'js/cloud-sync.js'), 'utf8');

function makeCloudSync(meta = new Map()) {
  const MotoDB = {
    async getMeta(key) { return meta.has(key) ? structuredClone(meta.get(key)) : null; },
    async putMeta(key, value) { meta.set(key, structuredClone(value)); },
    async deleteMeta(key) { meta.delete(key); }
  };
  const window = { BakryApiConfig: { primaryBase: 'https://api.example.test' } };
  const context = {
    window,
    MotoDB,
    navigator: { onLine: true, platform: 'test', userAgent: 'test' },
    document: { getElementById: () => null, addEventListener() {}, visibilityState: 'visible' },
    crypto: webcrypto,
    URL,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Promise,
    Error,
    TypeError,
    Uint8Array,
    AbortController,
    Headers,
    Response,
    structuredClone,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    fetch: async () => { throw new Error('fetch should not run in this test'); }
  };
  vm.runInNewContext(syncSource, context, { filename: 'js/cloud-sync.js' });
  return { cloud: window.CloudSync, meta };
}

test('sync batch catches schema preparation and database acquisition failures inside the async route', () => {
  const routeStart = server.indexOf("app.post('/api/sync/batch'");
  const routeEnd = server.indexOf("app.get('/api/users'", routeStart);
  assert.ok(routeStart > 0 && routeEnd > routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /async \(req, res, next\) => \{[\s\S]*?try \{/);
  assert.match(route, /stage = 'ensure_settings_schema';\s*await ensureTenantSettingsSchema\(\);\s*stage = 'database_connect';\s*client = await pool\.connect\(\);/);
  assert.match(route, /catch \(error\) \{[\s\S]*?sync_batch_failed[\s\S]*?return next\(error\);/);
  assert.match(route, /if \(transactionStarted && client\)[\s\S]*?ROLLBACK/);
  assert.match(route, /finally \{[\s\S]*?client\.release\(\)/);
  assert.match(route, /await client\.query\('COMMIT'\);[\s\S]*?accepted_operation_uuids: acceptedOperationUuids/);
});

test('Worker puts CORS and correlation headers on successful and failed API responses', () => {
  assert.match(worker, /const nodeResponse = await handleAsNodeRequest\(PORT, withWorkerRequestId\(request, requestId\)\)/);
  assert.match(worker, /const response = applyWorkerResponseHeaders\(nodeResponse, corsHeaders, requestId, url\.pathname\)/);
  assert.match(worker, /headers\.set\('X-Worker-Request-Id', requestId\)/);
  assert.match(worker, /event: isSyncBatch \? 'worker_sync_batch_completed' : 'worker_request_completed'/);
  assert.match(worker, /worker_sync_batch_received/);
  assert.match(worker, /return jsonResponse\([\s\S]*?worker_initialization_failed[\s\S]*?\.\.\.corsHeaders/);
});

test('temporary sync failure backoff is persisted and grows without deleting pending work', async () => {
  const { cloud, meta } = makeCloudSync();
  cloud.tenant = { id: 'ac9f32ab-b61a-499d-8cf6-570e1d321340' };
  const first = await cloud.recordSyncFailure({ status: 503, code: 'cloudflare_edge_503' });
  assert.ok(first);
  assert.equal(first.failures, 1);
  assert.ok(first.retryAt - Date.now() >= 29_000 && first.retryAt - Date.now() <= 30_500);
  assert.equal(await cloud.deferAutomaticSync(), true);
  const second = await cloud.recordSyncFailure({ status: 503, code: 'cloudflare_edge_503' });
  assert.equal(second.failures, 2);
  assert.ok(second.retryAt - Date.now() >= 59_000 && second.retryAt - Date.now() <= 60_500);
  assert.equal(meta.has('cloud_sync_retry_state'), true);
  await cloud.recordSyncFailure({ status: 403, code: 'forbidden' });
  const afterPermanentFailure = await cloud.getSyncRetryState();
  assert.equal(afterPermanentFailure.failures, 2, 'permanent authorization/permission failures must not enter network backoff');
  await cloud.clearSyncRetryState();
  assert.equal(meta.has('cloud_sync_retry_state'), false);
});

test('HTML 503 is converted to a safe actionable error with request and Ray identifiers', async () => {
  const { cloud } = makeCloudSync();
  cloud.apiBase = 'https://api.example.test';
  cloud.token = 'test-token-not-real';
  const htmlResponse = new Response('<html><body>upstream unavailable</body></html>', {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=UTF-8',
      'X-Request-Id': 'request-test-37',
      'cf-ray': 'ray-test-37'
    }
  });
  const contextFetch = async () => htmlResponse.clone();
  // The VM context receives this replacement through its global fetch binding.
  const context = {
    window: {}, MotoDB: {}, navigator: { onLine: true }, document: {}, crypto: webcrypto,
    URL, Date, Math, JSON, Set, Map, Promise, Error, TypeError, Uint8Array,
    AbortController, Headers, Response, structuredClone, setTimeout, clearTimeout,
    setInterval, clearInterval, console, fetch: contextFetch
  };
  vm.runInNewContext(syncSource, context, { filename: 'js/cloud-sync.js' });
  const client = context.window.CloudSync;
  client.apiBase = 'https://api.example.test';
  client.token = 'test-token-not-real';
  await assert.rejects(client.request('/api/sync/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), error => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'cloudflare_edge_503');
      assert.equal(error.requestId, 'request-test-37');
      assert.equal(error.cfRay, 'ray-test-37');
      assert.match(error.message, /لم نعتبرها مرفوعة/);
      assert.doesNotMatch(error.message, /upstream unavailable|test-token/);
    return true;
  });
});

test('login and legacy JSON import entry files remain outside this sync correction', async () => {
  const protectedFiles = [
    'js/modules/auth.js',
    'js/modules/auth-login-controller.js',
    'js/backup-import-compat.js',
    'js/modules/settings.js',
    'js/data/moto-db-records.js',
    'js/data/moto-db-sync.js'
  ];
  const baseline = path.resolve(project, '..', 'bakry335', 'Bakry_ERP_V9_3_35_Phase_D2A_Cloud_Connection_Fix');
  const { readFile: read } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  for (const relative of protectedFiles) {
    const [before, after] = await Promise.all([
      read(path.join(baseline, relative)),
      read(path.join(project, relative))
    ]);
    const digest = value => createHash('sha256').update(value).digest('hex');
    assert.equal(digest(after), digest(before), `${relative} must remain byte-for-byte unchanged`);
  }
});
