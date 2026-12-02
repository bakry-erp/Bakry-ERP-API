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
        }, runtimeConfig.missing.length ? 503 : 200, corsHeaders);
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
          }, 503, corsHeaders);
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
      return await handleAsNodeRequest(PORT, request);
    } catch (error) {
      const requestId = globalThis.crypto?.randomUUID?.() || `wrkr-${Date.now().toString(36)}`;
      const missingRuntime = String(error?.message || '').startsWith('worker_runtime_configuration_missing:');
      console.error(JSON.stringify({
        event: 'worker_request_failed',
        request_id: requestId,
        path: String(url.pathname || '').slice(0, 120),
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: typeof error?.code === 'string' ? error.code : null,
        timestamp: new Date().toISOString()
      }));
      return jsonResponse({
        ok: false,
        error: missingRuntime ? 'worker_runtime_configuration_missing' : 'worker_initialization_failed',
        request_id: requestId
      }, 503, corsHeaders);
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
