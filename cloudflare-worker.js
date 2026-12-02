import { handleAsNodeRequest } from 'cloudflare:node';
import { env as cloudflareEnv } from 'cloudflare:workers';
import { createWorkerPreflightResponse, getWorkerCorsHeaders } from './worker-cors.js';

const PORT = 8787;

// Keep the module's global scope completely side-effect free. Cloudflare Workers
// reject timers, random generation, sockets, and I/O during module evaluation.
// Express/pg and the Node HTTP server are initialized only on first request;
// the inert Cloudflare bridge import above performs no server startup.
let initializationPromise = null;
let scheduledR2BackupRunner = null;

const RUNTIME_BINDING_KEYS = [
  'HYPERDRIVE',
  'ADMIN_USERNAME',
  'ADMIN_PASSWORD',
  'JWT_SECRET',
  'APP_ORIGIN',
  'BACKUP_ENCRYPTION_KEY',
  'BAKRY_BACKUPS'
];

function resolveRuntimeEnv(requestEnv) {
  const passedEnv = requestEnv && typeof requestEnv === 'object' ? requestEnv : {};
  const resolved = {};
  for (const key of RUNTIME_BINDING_KEYS) {
    // Cloudflare documents both the fetch-event env argument and the
    // cloudflare:workers env import. Prefer the request binding, then use
    // the runtime import as a compatibility fallback.
    resolved[key] = passedEnv[key] ?? cloudflareEnv[key];
  }
  return resolved;
}

function inspectRuntimeConfig(runtimeEnv) {
  const checks = {
    has_hyperdrive: Boolean(runtimeEnv.HYPERDRIVE?.connectionString),
    has_admin_username: Boolean(runtimeEnv.ADMIN_USERNAME),
    has_admin_password: Boolean(runtimeEnv.ADMIN_PASSWORD),
    has_jwt_secret: Boolean(runtimeEnv.JWT_SECRET),
    has_app_origin: Boolean(runtimeEnv.APP_ORIGIN),
    has_backup_bucket: Boolean(runtimeEnv.BAKRY_BACKUPS)
  };
  const missing = [];
  if (!checks.has_admin_username) missing.push('ADMIN_USERNAME');
  if (!checks.has_admin_password) missing.push('ADMIN_PASSWORD');
  if (!checks.has_jwt_secret) missing.push('JWT_SECRET');
  if (!checks.has_hyperdrive) missing.push('HYPERDRIVE');
  return { checks, missing };
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      ...extraHeaders
    }
  });
}

function mergeVaryHeader(existing, addition) {
  const values = new Set(String(existing || '').split(',').map(value => value.trim()).filter(Boolean));
  for (const value of String(addition || '').split(',').map(value => value.trim()).filter(Boolean)) values.add(value);
  return [...values].join(', ');
}

function applyWorkerResponseHeaders(response, corsHeaders, requestId, pathname) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders || {})) {
    if (name.toLowerCase() === 'vary') headers.set('Vary', mergeVaryHeader(headers.get('Vary'), value));
    else headers.set(name, value);
  }
  if (!headers.has('X-Request-Id')) headers.set('X-Request-Id', requestId);
  headers.set('X-Worker-Request-Id', requestId);
  if (String(pathname || '').startsWith('/api/')) headers.set('Cache-Control', 'no-store, max-age=0');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function withWorkerRequestId(request, requestId) {
  const headers = new Headers(request.headers);
  // This value is overwritten at the trusted Worker edge; Express uses it only
  // for correlating its safe logs with the matching Cloudflare invocation.
  headers.set('X-Bakry-Worker-Request-Id', requestId);
  return new Request(request, { headers });
}

function createHyperdrivePool(Client, runtimeEnv) {
  async function openClient() {
    const connectionString = runtimeEnv.HYPERDRIVE?.connectionString;
    if (!connectionString) throw new Error('HYPERDRIVE binding is required');
    const client = new Client({ connectionString });
    await client.connect();
    return client;
  }

  return {
    async query(...args) {
      const client = await openClient();
      try {
        return await client.query(...args);
      } finally {
        await client.end();
      }
    },
    async connect() {
      const client = await openClient();
      let released = false;
      return {
        query: (...args) => client.query(...args),
        release() {
          if (released) return;
          released = true;
          client.end().catch(error => {
            console.error(JSON.stringify({
              event: 'hyperdrive_client_close_failed',
              error_name: typeof error?.name === 'string' ? error.name : 'Error'
            }));
          });
        }
      };
    }
  };
}

async function initializeWorker(runtimeEnv) {
  // Log only presence flags (never values) to distinguish missing Cloudflare
  // runtime bindings from application startup failures.
  const runtimeConfig = inspectRuntimeConfig(runtimeEnv);
  console.log(JSON.stringify({
    event: 'worker_runtime_config_check',
    ...runtimeConfig.checks,
    missing_required: runtimeConfig.missing
  }));
  if (runtimeConfig.missing.length) {
    throw new Error(`worker_runtime_configuration_missing:${runtimeConfig.missing.join(',')}`);
  }

  // Dynamic imports are intentional: package initialization and dotenv loading
  // must happen inside a request, never while the Worker module is evaluated.
  const [pgModule, serverModule] = await Promise.all([
    import('pg'),
    import('./server.js')
  ]);

  const pg = pgModule.default ?? pgModule;
  const { Client } = pg;
  if (typeof Client !== 'function') throw new Error('pg Client is unavailable');
  if (typeof handleAsNodeRequest !== 'function') throw new Error('Cloudflare Node request bridge is unavailable');
  if (typeof serverModule.createApp !== 'function') throw new Error('createApp is unavailable');

  const pool = createHyperdrivePool(Client, runtimeEnv);
  const appEnv = {
    // createApp validates a database setting; the actual URL is supplied by
    // the Hyperdrive binding only when a query is executed.
    DATABASE_URL: 'configured-by-hyperdrive',
    ADMIN_USERNAME: runtimeEnv.ADMIN_USERNAME,
    ADMIN_PASSWORD: runtimeEnv.ADMIN_PASSWORD,
    JWT_SECRET: runtimeEnv.JWT_SECRET,
    APP_ORIGIN: runtimeEnv.APP_ORIGIN || 'https://bakry-erp.github.io',
    BACKUP_ENCRYPTION_KEY: runtimeEnv.BACKUP_ENCRYPTION_KEY || runtimeEnv.JWT_SECRET,
    BAKRY_BACKUPS: runtimeEnv.BAKRY_BACKUPS,
    NODE_ENV: 'production'
  };

  const app = serverModule.createApp({ pool, env: appEnv });
  scheduledR2BackupRunner = app.locals?.runScheduledR2Backups || null;
  // Register the Node server on its routing port, then dispatch each
  // routing port, then dispatch each incoming Request with the documented
  // handleAsNodeRequest(port, request) bridge from the fetch handler.
  const server = app.listen(PORT);
  return server;
}

export default {
  async fetch(request, requestEnv, executionCtx) {
    const runtimeEnv = resolveRuntimeEnv(requestEnv);
    const url = new URL(request.url);
    const corsHeaders = getWorkerCorsHeaders(request, runtimeEnv.APP_ORIGIN || 'https://bakry-erp.github.io');
    const requestId = globalThis.crypto?.randomUUID?.() || `wrkr-${Date.now().toString(36)}`;
    const cfRay = String(request.headers.get('cf-ray') || '').slice(0, 100) || null;
    const requestStartedAt = Date.now();
    const isSyncBatch = request.method === 'POST' && url.pathname === '/api/sync/batch';
    if (isSyncBatch) {
      console.log(JSON.stringify({ event: 'worker_sync_batch_received', request_id: requestId, cf_ray: cfRay, content_length: Number(request.headers.get('content-length')) || 0 }));
    }

    // Answer browser preflights at the Worker edge. This avoids starting the
    // database/Express runtime just to approve OPTIONS and makes CORS failures
    // explicit instead of surfacing as an opaque browser TypeError.
    const preflight = createWorkerPreflightResponse(request, runtimeEnv.APP_ORIGIN || 'https://bakry-erp.github.io');
    if (preflight) return preflight;

    try {
      // Safe bootstrap diagnostic. The response includes CORS headers because
      // it is generated at the Worker edge rather than by Express middleware.
      if (request.method === 'GET' && url.pathname === '/api/health/runtime-config') {
        const runtimeConfig = inspectRuntimeConfig(runtimeEnv);
        return jsonResponse({
          ok: runtimeConfig.missing.length === 0,
          service: 'bakry-erp-api',
          config: runtimeConfig.checks,
          missing_required: runtimeConfig.missing
        }, runtimeConfig.missing.length ? 503 : 200, { ...corsHeaders, 'X-Request-Id': requestId, 'X-Worker-Request-Id': requestId });
      }

      // Keep public health useful if required runtime bindings are incomplete.
      if (request.method === 'GET' && url.pathname === '/api/health') {
        const runtimeConfig = inspectRuntimeConfig(runtimeEnv);
        if (runtimeConfig.missing.length) {
          return jsonResponse({
            ok: false,
            error: 'worker_runtime_configuration_missing',
            missing_required: runtimeConfig.missing,
            config: runtimeConfig.checks
          }, 503, { ...corsHeaders, 'X-Request-Id': requestId, 'X-Worker-Request-Id': requestId });
        }
      }

      if (!initializationPromise) {
        initializationPromise = initializeWorker(runtimeEnv).catch(error => {
          // Permit a later request to retry a failed cold start.
          initializationPromise = null;
          throw error;
        });
      }

      await initializationPromise;
      const nodeResponse = await handleAsNodeRequest(PORT, withWorkerRequestId(request, requestId));
      const response = applyWorkerResponseHeaders(nodeResponse, corsHeaders, requestId, url.pathname);
      if (isSyncBatch || response.status >= 500) {
        console.log(JSON.stringify({
          event: isSyncBatch ? 'worker_sync_batch_completed' : 'worker_request_completed',
          request_id: requestId,
          cf_ray: cfRay,
          path: String(url.pathname || '').slice(0, 120),
          status: response.status,
          duration_ms: Date.now() - requestStartedAt,
          content_type: String(response.headers.get('content-type') || '').slice(0, 80)
        }));
      }
      return response;
    } catch (error) {
      const missingRuntime = String(error?.message || '').startsWith('worker_runtime_configuration_missing:');
      console.error(JSON.stringify({
        event: 'worker_request_failed',
        request_id: requestId,
        cf_ray: cfRay,
        path: String(url.pathname || '').slice(0, 120),
        method: request.method,
        duration_ms: Date.now() - requestStartedAt,
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: typeof error?.code === 'string' ? error.code : null,
        timestamp: new Date().toISOString()
      }));
      return jsonResponse({
        ok: false,
        error: missingRuntime ? 'worker_runtime_configuration_missing' : 'worker_initialization_failed',
        request_id: requestId,
        retryable: true
      }, 503, { ...corsHeaders, 'X-Request-Id': requestId, 'X-Worker-Request-Id': requestId });
    }
  },

  async scheduled(controller, requestEnv, executionCtx) {
    const runtimeEnv = resolveRuntimeEnv(requestEnv);
    if (!initializationPromise) {
      initializationPromise = initializeWorker(runtimeEnv).catch(error => {
        initializationPromise = null;
        throw error;
      });
    }
    const task = (async () => {
      await initializationPromise;
      if (typeof scheduledR2BackupRunner !== 'function') throw new Error('scheduled_r2_backup_runner_unavailable');
      return scheduledR2BackupRunner();
    })();
    if (executionCtx?.waitUntil) executionCtx.waitUntil(task);
    else await task;
  }
};
