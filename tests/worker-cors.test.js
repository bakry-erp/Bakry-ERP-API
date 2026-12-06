import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerPreflightResponse, getWorkerCorsHeaders } from '../worker-cors.js';

const APP_ORIGIN = 'https://bakry-erp.github.io';

test('Worker answers the production GitHub Pages preflight without starting Express or Neon', async () => {
  const request = new Request('https://bakry-erp-api.cinajone222.workers.dev/api/sync/batch', {
    method: 'OPTIONS',
    headers: {
      Origin: APP_ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type'
    }
  });
  const response = createWorkerPreflightResponse(request, APP_ORIGIN);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), APP_ORIGIN);
  assert.match(response.headers.get('Access-Control-Allow-Methods'), /POST/);
  assert.match(response.headers.get('Access-Control-Allow-Headers'), /Authorization/i);
  assert.match(response.headers.get('Access-Control-Allow-Headers'), /Content-Type/i);
});

test('Worker rejects unknown origins and unexpected request headers', async () => {
  const unknownOrigin = new Request('https://worker.example/api/sync/batch', {
    method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' }
  });
  assert.equal(createWorkerPreflightResponse(unknownOrigin, APP_ORIGIN).status, 403);

  const unknownHeader = new Request('https://worker.example/api/sync/batch', {
    method: 'OPTIONS', headers: { Origin: APP_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-unapproved-header' }
  });
  assert.equal(createWorkerPreflightResponse(unknownHeader, APP_ORIGIN).status, 403);
});

test('Worker exposes only the trusted origin and exposes the request id header', () => {
  const allowed = new Request('https://worker.example/api/health', { headers: { Origin: APP_ORIGIN } });
  const headers = getWorkerCorsHeaders(allowed, APP_ORIGIN);
  assert.equal(headers['Access-Control-Allow-Origin'], APP_ORIGIN);
  assert.equal(headers['Access-Control-Expose-Headers'], 'X-Request-Id');

  const denied = new Request('https://worker.example/api/health', { headers: { Origin: 'https://evil.example' } });
  assert.deepEqual(getWorkerCorsHeaders(denied, APP_ORIGIN), {});
});

test('Worker handles OPTIONS before initialization and returns CORS-readable runtime failures', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const worker = fs.readFileSync(path.join(here, '../cloudflare-worker.js'), 'utf8');
  assert.ok(worker.indexOf('createWorkerPreflightResponse') < worker.indexOf('initializeWorker(runtimeEnv)'));
  assert.match(worker, /worker_initialization_failed/);
  assert.match(worker, /getWorkerCorsHeaders/);
});
