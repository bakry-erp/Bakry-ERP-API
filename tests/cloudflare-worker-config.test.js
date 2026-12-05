import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const backend = path.resolve(root, '..');
const worker = await readFile(path.join(backend, 'cloudflare-worker.js'), 'utf8');
const hyperdrivePool = await readFile(path.join(backend, 'hyperdrive-pool.js'), 'utf8');
const config = await readFile(path.join(backend, 'wrangler.jsonc'), 'utf8');
const packageJson = JSON.parse(await readFile(path.join(backend, 'package.json'), 'utf8'));

test('Worker global scope imports only the inert Cloudflare bridge', () => {
  assert.match(worker, /^import \{ handleAsNodeRequest \} from 'cloudflare:node';$/m);
  assert.doesNotMatch(worker, /httpServerHandler/);
  assert.match(worker, /^import \{ env as cloudflareEnv \} from 'cloudflare:workers';$/m);
  assert.doesNotMatch(worker, /^\s*import\s+(?:pg|\{[^}]*\}\s+from ['"]\.\/server\.js)/m);
  assert.match(worker, /let initializationPromise = null/);
  assert.match(worker, /async fetch\(request, requestEnv, executionCtx\)/);
  assert.match(worker, /initializationPromise = initializeWorker\(runtimeEnv\)/);
  assert.match(worker, /await initializationPromise;\s*const nodeResponse = await handleAsNodeRequest\(PORT, withWorkerRequestId\(request, requestId\)\);\s*const response = applyWorkerResponseHeaders\(nodeResponse, corsHeaders, requestId, url\.pathname\);[\s\S]{0,1400}?return response;/);
  assert.match(worker, /passedEnv\[key\] \?\? cloudflareEnv\[key\]/);
  assert.match(worker, /url\.pathname === '\/api\/health\/runtime-config'/);
  assert.match(worker, /missing_required: runtimeConfig\.missing/);
  assert.match(worker, /Access-Control-Allow-Origin|corsHeaders/);
  assert.match(worker, /worker_sync_batch_received/);
  assert.match(worker, /worker_sync_batch_completed/);
});

test('Express, pg, and server initialize only on first request', () => {
  const initStart = worker.indexOf('async function initializeWorker(runtimeEnv)');
  const fetchStart = worker.indexOf('export default {');
  assert.ok(initStart > 0 && fetchStart > initStart);
  const initBlock = worker.slice(initStart, fetchStart);
  assert.doesNotMatch(initBlock, /import\('cloudflare:node'\)/);
  assert.match(initBlock, /import\('pg'\)/);
  assert.match(initBlock, /import\('\.\/server\.js'\)/);
  assert.match(initBlock, /serverModule\.createApp\(\{ pool, env: appEnv \}\)/);
  assert.match(initBlock, /const server = app\.listen\(PORT\)/);
  assert.match(initBlock, /return server/);
  assert.doesNotMatch(initBlock, /httpServerHandler/);
});

test('Hyperdrive connection is resolved inside a database operation', () => {
  assert.match(worker, /import \{ createHyperdrivePool \} from '\.\/hyperdrive-pool\.js'/);
  assert.match(worker, /createHyperdrivePool\(Client, runtimeEnv\)/);
  assert.match(hyperdrivePool, /async function openClient\(\)/);
  assert.match(hyperdrivePool, /runtimeEnv\?\.HYPERDRIVE\?\.connectionString/);
  assert.match(hyperdrivePool, /await client\.connect\(\)/);
  assert.match(hyperdrivePool, /await closeClient\(client\)/);
});

test('Wrangler config binds Neon Hyperdrive and private R2 storage', () => {
  assert.match(config, /"binding": "HYPERDRIVE"/);
  assert.match(config, /"binding": "BAKRY_BACKUPS"/);
  assert.match(config, /"bucket_name": "bakry-erp-backups"/);
  assert.match(config, /"id": "[a-f0-9]{32}"/);
});

test('Cloudflare deploy dependencies retain the known stream compatibility pin', () => {
  assert.match(packageJson.dependencies.pg, /^\^8\.16\.3$/);
  assert.equal(packageJson.devDependencies.wrangler, '4.158.0');
  assert.equal(packageJson.overrides?.['iconv-lite'], '0.7.2');
});
