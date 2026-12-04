import test from 'node:test';
import assert from 'node:assert/strict';
import { createHyperdrivePool } from '../hyperdrive-pool.js';

function makeLogger() {
  const entries = [];
  return { entries, error(value) { entries.push(JSON.parse(value)); } };
}

function makeClientClass(options = {}) {
  const instances = [];
  class FakeClient {
    constructor(config) {
      this.config = config;
      this.calls = [];
      this.connected = false;
      this.closed = false;
      instances.push(this);
    }
    async connect() {
      this.calls.push('connect');
      if (options.connectError) throw options.connectError;
      this.connected = true;
    }
    async query(...args) {
      this.calls.push(['query', ...args]);
      if (options.queryError) throw options.queryError;
      return { rows: [{ ok: 1 }] };
    }
    async end() {
      this.calls.push('end');
      this.closed = true;
      if (options.endError) throw options.endError;
    }
  }
  return { FakeClient, instances };
}

const runtimeEnv = { HYPERDRIVE: { connectionString: 'postgresql://fake.invalid/example' } };

test('pool query opens one Hyperdrive client and awaits its close', async () => {
  const { FakeClient, instances } = makeClientClass();
  const logger = makeLogger();
  const pool = createHyperdrivePool(FakeClient, runtimeEnv, logger);

  const result = await pool.query('SELECT 1');
  assert.deepEqual(result.rows, [{ ok: 1 }]);
  assert.equal(instances.length, 1);
  assert.deepEqual(instances[0].calls, ['connect', ['query', 'SELECT 1'], 'end']);
  assert.equal(instances[0].closed, true);
  assert.deepEqual(logger.entries, []);
});

test('pool connect closes a failed partial client and logs only a safe category', async () => {
  const connectError = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
  const { FakeClient, instances } = makeClientClass({ connectError });
  const logger = makeLogger();
  const pool = createHyperdrivePool(FakeClient, runtimeEnv, logger);

  await assert.rejects(pool.connect(), error => error === connectError);
  assert.equal(instances[0].closed, true);
  assert.deepEqual(instances[0].calls, ['connect', 'end']);
  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0].stage, 'connect');
  assert.equal(logger.entries[0].diagnostic_code, 'DB_CONNECTION_FAILED');
  assert.equal(JSON.stringify(logger.entries).includes('fake.invalid'), false);
});

test('transaction client release is deterministic and idempotent', async () => {
  const { FakeClient, instances } = makeClientClass();
  const pool = createHyperdrivePool(FakeClient, runtimeEnv, makeLogger());
  const client = await pool.connect();

  const result = await client.query('BEGIN');
  assert.deepEqual(result.rows, [{ ok: 1 }]);
  await client.release();
  await client.release();
  assert.equal(instances[0].calls.filter(call => call === 'end').length, 1);
  assert.equal(instances[0].closed, true);
  await assert.rejects(client.query('SELECT 1'), error => error.code === 'HYPERDRIVE_CLIENT_RELEASED');
});

test('pool reports missing Hyperdrive binding without leaking connection details', async () => {
  const { FakeClient, instances } = makeClientClass();
  const logger = makeLogger();
  const pool = createHyperdrivePool(FakeClient, {}, logger);
  await assert.rejects(pool.query('SELECT 1'), error => error.code === 'HYPERDRIVE_BINDING_UNAVAILABLE');
  assert.equal(instances.length, 0);
  assert.equal(logger.entries[0].diagnostic_code, 'DB_UNCLASSIFIED');
});
