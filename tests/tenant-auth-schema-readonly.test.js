import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TENANT_AUTH_SCHEMA_REQUIREMENTS,
  TenantAuthSchemaIncompleteError,
  verifyTenantAuthSchema
} from '../tenant-auth-schema.js';
import {
  buildTenantLoginFailureDiagnostic,
  classifyDatabaseFailure
} from '../auth-diagnostics.js';

test('tenant auth schema verification is read-only and checks the deployed schema contract', async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows: [] };
    }
  };

  const result = await verifyTenantAuthSchema(pool);
  assert.equal(result.ok, true);
  assert.equal(result.checked_columns, TENANT_AUTH_SCHEMA_REQUIREMENTS.columns.length);
  assert.equal(result.checked_indexes, TENANT_AUTH_SCHEMA_REQUIREMENTS.indexes.length);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /pg_catalog\.pg_attribute/);
  assert.match(calls[0].sql, /pg_catalog\.to_regclass/);
  assert.doesNotMatch(calls[0].sql, /\b(?:CREATE|ALTER|UPDATE|INSERT|DELETE|DROP|TRUNCATE)\b/i);
  assert.deepEqual(calls[0].values[0], TENANT_AUTH_SCHEMA_REQUIREMENTS.columns.map(([table]) => table));
  assert.deepEqual(calls[0].values[1], TENANT_AUTH_SCHEMA_REQUIREMENTS.columns.map(([, column]) => column));
  assert.deepEqual(calls[0].values[2], TENANT_AUTH_SCHEMA_REQUIREMENTS.indexes);
});

test('missing auth schema objects produce a stable error without attempting repairs', async () => {
  const pool = {
    async query() {
      return { rows: [{ missing_object: 'column:tenant_devices.device_mode' }, { missing_object: 'index:tenant_devices_one_primary_idx' }] };
    }
  };

  await assert.rejects(
    verifyTenantAuthSchema(pool),
    error => {
      assert.ok(error instanceof TenantAuthSchemaIncompleteError);
      assert.equal(error.code, 'BAKRY_AUTH_SCHEMA_INCOMPLETE');
      assert.deepEqual(error.missingObjects, [
        'column:tenant_devices.device_mode',
        'index:tenant_devices_one_primary_idx'
      ]);
      return true;
    }
  );
});

test('database error classification is safe and identifies common connection and permission failures', () => {
  assert.equal(classifyDatabaseFailure(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })), 'DB_CONNECTION_FAILED');
  assert.equal(classifyDatabaseFailure(Object.assign(new Error('permission denied'), { code: '42501' })), 'DB_PERMISSION_DENIED');
  assert.equal(classifyDatabaseFailure(Object.assign(new Error('no such relation'), { code: '42P01' })), 'DB_SCHEMA_INCOMPLETE');
  assert.equal(classifyDatabaseFailure(new Error('private arbitrary message')), 'DB_UNCLASSIFIED');
});

test('tenant login reports the failing connectivity or read-only schema verification stage', () => {
  assert.deepEqual(buildTenantLoginFailureDiagnostic('database_connectivity', Object.assign(new Error('socket refused'), { code: 'ECONNREFUSED' })), {
    failure_stage: 'database_connectivity', diagnostic_code: 'ECONNREFUSED'
  });
  assert.deepEqual(buildTenantLoginFailureDiagnostic('verify_auth_schema', Object.assign(new Error('missing schema'), { code: 'BAKRY_AUTH_SCHEMA_INCOMPLETE' })), {
    failure_stage: 'verify_auth_schema', diagnostic_code: 'BAKRY_AUTH_SCHEMA_INCOMPLETE'
  });
});


test('V9.3.41 manual Neon migration is additive and never demotes devices or deletes application data', async () => {
  const { readFile } = await import('node:fs/promises');
  const migration = await readFile(new URL('../../database/neon/006_v9_3_41_auth_schema_finalize.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.tenant_data_state/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.tenant_refresh_sessions/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.tenant_devices/);
  assert.match(migration, /UPDATE public\.tenant_refresh_sessions/);
  assert.match(migration, /WHERE last_activity_at IS NULL/);
  assert.doesNotMatch(migration, /\b(?:DELETE\s+FROM|TRUNCATE|DROP\s+TABLE)\b/i);
  assert.doesNotMatch(migration, /SET device_mode\s*=/i);
});
