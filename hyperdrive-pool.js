import { classifyDatabaseFailure } from './auth-diagnostics.js';

const SAFE_ERROR_CODE = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * Minimal pg-compatible pool adapter for Cloudflare Hyperdrive.
 * Each query/transaction owns one pg.Client and closes it deterministically.
 */
export function createHyperdrivePool(Client, runtimeEnv, logger = console) {
  if (typeof Client !== 'function') throw new TypeError('pg_client_constructor_required');

  function logFailure(stage, error) {
    logger.error(JSON.stringify({
      event: 'hyperdrive_pool_operation_failed',
      stage,
      diagnostic_code: classifyDatabaseFailure(error),
      error_name: typeof error?.name === 'string' ? error.name : 'Error',
      error_code: typeof error?.code === 'string' && SAFE_ERROR_CODE.test(error.code)
        ? error.code : null,
      timestamp: new Date().toISOString()
    }));
  }

  async function openClient() {
    const connectionString = runtimeEnv?.HYPERDRIVE?.connectionString;
    if (!connectionString) {
      const error = new Error('hyperdrive_binding_unavailable');
      error.code = 'HYPERDRIVE_BINDING_UNAVAILABLE';
      throw error;
    }

    const client = new Client({ connectionString });
    try {
      await client.connect();
      return client;
    } catch (error) {
      // A failed connect must not leave a partially initialized client behind.
      await Promise.resolve().then(() => client.end()).catch(() => {});
      throw error;
    }
  }

  async function closeClient(client) {
    if (!client) return;
    try {
      await client.end();
    } catch (error) {
      logger.error(JSON.stringify({
        event: 'hyperdrive_client_close_failed',
        diagnostic_code: classifyDatabaseFailure(error),
        error_name: typeof error?.name === 'string' ? error.name : 'Error'
      }));
    }
  }

  return Object.freeze({
    async query(...args) {
      let client = null;
      let stage = 'connect';
      try {
        client = await openClient();
        stage = 'query';
        return await client.query(...args);
      } catch (error) {
        logFailure(stage, error);
        throw error;
      } finally {
        await closeClient(client);
      }
    },

    async connect() {
      let client;
      try {
        client = await openClient();
      } catch (error) {
        logFailure('connect', error);
        throw error;
      }

      let released = false;
      let releasePromise = null;
      return Object.freeze({
        async query(...args) {
          if (released) {
            const error = new Error('hyperdrive_client_already_released');
            error.code = 'HYPERDRIVE_CLIENT_RELEASED';
            throw error;
          }
          try {
            return await client.query(...args);
          } catch (error) {
            logFailure('transaction_query', error);
            throw error;
          }
        },
        release() {
          if (released) return releasePromise || Promise.resolve();
          released = true;
          releasePromise = closeClient(client);
          return releasePromise;
        }
      });
    }
  });
}
