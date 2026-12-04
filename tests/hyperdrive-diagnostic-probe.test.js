import test from 'node:test';
import assert from 'node:assert/strict';
let createApp = null;
try {
  ({ createApp } = await import('../server.js'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
const canRunHttpProbeTests = typeof createApp === 'function';

const env = {
  DATABASE_URL: 'test-only-placeholder',
  ADMIN_USERNAME: 'test-admin',
  ADMIN_PASSWORD: 'test-password',
  JWT_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
  APP_ORIGIN: 'https://bakry-erp.github.io'
};

async function withServer(pool, run) {
  const app = createApp({ pool, env });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('Hyperdrive probe performs a read-only SELECT and reports success', { skip: !canRunHttpProbeTests && 'server HTTP test dependencies are not installed in this environment' }, async () => {
  const calls = [];
  await withServer({
    async query(sql) {
      calls.push(sql);
      return { rows: [{ '?column?': 1 }] };
    }
  }, async base => {
    const response = await fetch(`${base}/api/health/hyperdrive-probe`, {
      headers: { 'x-request-id': 'probe-test-123' }
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.database, 'connected');
    assert.equal(body.stage, 'query');
    assert.equal(body.request_id, 'probe-test-123');
    assert.deepEqual(calls, ['SELECT 1']);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
});

test('Hyperdrive probe returns a sanitized 503 when the query fails', { skip: !canRunHttpProbeTests && 'server HTTP test dependencies are not installed in this environment' }, async () => {
  await withServer({
    async query() {
      const error = new Error('sensitive connection details must not leak');
      error.code = 'ECONNRESET';
      throw error;
    }
  }, async base => {
    const response = await fetch(`${base}/api/health/hyperdrive-probe`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.database, 'unavailable');
    assert.equal(body.error_code, 'ECONNRESET');
    assert.equal(JSON.stringify(body).includes('sensitive connection details'), false);
  });
});
