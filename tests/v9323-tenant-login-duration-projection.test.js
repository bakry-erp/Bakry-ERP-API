import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = await readFile(path.resolve(here, '../server.js'), 'utf8');

test('tenant login exposes duration_code from its LATERAL subscription projection', () => {
  const start = server.indexOf("app.post('/api/auth/tenant-login'");
  const end = server.indexOf("app.post('/api/auth/tenant-refresh'", start);
  assert.notEqual(start, -1, 'tenant-login route must exist');
  assert.notEqual(end, -1, 'tenant-refresh route must follow tenant-login');
  const route = server.slice(start, end);

  // The outer SELECT reads s.duration_code. The LATERAL derived table must
  // explicitly project that column; otherwise PostgreSQL raises 42703 and
  // the global handler incorrectly surfaces it as schema_not_migrated.
  assert.match(route, /s\.duration_code/);
  assert.match(route, /LEFT JOIN LATERAL \(\s*SELECT status,\s*duration_code,\s*starts_at,\s*ends_at\s+FROM tenant_subscriptions/);
});
