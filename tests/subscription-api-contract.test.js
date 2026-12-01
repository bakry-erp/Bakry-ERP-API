import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(here, '..');
const server = fs.readFileSync(path.join(apiRoot, 'server.js'), 'utf8');
const schema = fs.readFileSync(path.join(apiRoot, 'schema_subscription_v1.sql'), 'utf8');
const worker = fs.readFileSync(path.join(apiRoot, 'cloudflare-worker.js'), 'utf8');
const wrangler = fs.readFileSync(path.join(apiRoot, 'wrangler.jsonc'), 'utf8');

test('API exposes all owner subscription and licensing operations', () => {
  for (const route of [
    "app.post('/api/owner/activation-codes'",
    "app.get('/api/owner/activation-codes'",
    "app.post('/api/owner/activation-codes/:codeId/cancel'",
    "app.get('/api/owner/initial-tenant-status'",
    "app.post('/api/owner/tenants/initial'",
    "app.get('/api/owner/tenants'",
    "app.post('/api/owner/tenants/:tenantId/extend'",
    "app.post('/api/owner/tenants/:tenantId/suspend'",
    "app.post('/api/owner/tenants/:tenantId/user-limit'",
    "app.post('/api/license/activate'",
    "app.get('/api/license/status'"
  ]) assert.ok(server.includes(route), `Missing subscription route: ${route}`);
});

test('subscription schema is additive and protects existing unassigned records', () => {
  for (const table of ['tenants', 'tenant_users', 'tenant_subscriptions', 'activation_codes', 'license_audit_events']) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
  }
  assert.match(schema, /ADD COLUMN IF NOT EXISTS tenant_id UUID/);
  assert.match(schema, /No existing application data is deleted|No existing data is deleted|no existing rows removed/i);
  assert.match(schema, /ON DELETE RESTRICT/);
});

test('Worker has required Neon and optional private R2 bindings without embedding secrets', () => {
  assert.match(worker, /'HYPERDRIVE'/);
  assert.match(worker, /'BAKRY_BACKUPS'/);
  assert.match(wrangler, /"binding": "HYPERDRIVE"/);
  assert.match(wrangler, /"binding": "BAKRY_BACKUPS"/);
  assert.match(worker, /runtimeEnv\.HYPERDRIVE\?\.connectionString/);
  assert.doesNotMatch(worker, /postgres(?:ql)?:\/\/[^\s'"`]+/i);
});

test('health responses identify this release and expose subscription schema readiness', () => {
  assert.equal((server.match(/api_version: API_VERSION/g) || []).length, 3);
  assert.match(server, /const API_VERSION = '9\.3\.22'/);
  assert.match(server, /subscriptions_schema_ready: schemaReady/);
  assert.match(server, /app\.get\('\/api\/health'/);
});


test('tenant session validation uses the same deterministic latest-subscription rule as login', () => {
  assert.match(server, /WHERE tenant_id = t\.id\s+ORDER BY created_at DESC, id DESC\s+LIMIT 1/);
  assert.match(server, /s\.status AS subscription_status/);
  assert.match(server, /row\.tenant_status !== 'active'/);
});

test('owner tenant list exposes effective subscription state separately from tenant state', () => {
  assert.match(server, /AS subscription_status, s\.starts_at, s\.ends_at/);
  assert.match(server, /AS effective_status/);
  assert.match(server, /WHEN s\.id IS NULL THEN 'no_subscription'/);
  assert.match(server, /WHEN s\.status <> 'active' THEN s\.status/);
});


test('tenant login and restored sessions return the actual subscription or facility block reason', () => {
  assert.match(server, /tenant_suspended/);
  assert.match(server, /subscription_missing/);
  assert.match(server, /subscription_suspended/);
  assert.match(server, /subscription_expired/);
  assert.match(server, /subscription_not_started/);
});


test('health returns the exact missing auth schema elements for database repair', () => {
  assert.match(server, /subscriptions_schema_missing:\s*schemaMissing/);
  assert.match(server, /tenant_refresh_sessions/);
  assert.match(server, /tenant_subscriptions.*user_limit_unlimited/s);
});
