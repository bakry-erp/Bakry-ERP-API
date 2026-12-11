import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, '..');
const root = path.resolve(apiDir, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const readApi = relative => fs.readFileSync(path.join(apiDir, relative), 'utf8');

test('owner page has one unified tenant creation form with the two-day trial as a duration option', () => {
  const html = read('owner-app/index.html');
  const bootstrap = read('js/owner/bootstrap.js');
  const controller = read('js/owner/subscriptions-controller.js');
  assert.match(html, /id="tenant-form"/);
  assert.match(html, /id="tenant-duration"/);
  assert.match(html, /<option value="trial_2days">تجريبي — يومان<\/option>/);
  assert.doesNotMatch(html, /id="trial-form"|id="initial-tenant-form"/);
  assert.match(bootstrap, /BakryOwnerSubscriptions\.createTenant/);
  assert.match(controller, /api\.request\('\/api\/owner\/tenants'/);
  assert.doesNotMatch(controller, /\/api\/owner\/tenants\/trial/);
});

test('owner provisioning route supports additional tenants, normal durations and two-day trial atomically', () => {
  const server = readApi('server.js');
  assert.match(server, /app\.post\('\/api\/owner\/tenants', requireOwner/);
  assert.match(server, /new Set\(\[\.\.\.DURATIONS, 'trial_2days'\]\)/);
  assert.match(server, /INSERT INTO tenants\(id,slug,display_name,status\)/);
  assert.match(server, /INSERT INTO tenant_subscriptions\([\s\S]*duration_code,month_mode,starts_at,ends_at/);
  assert.match(server, /INSERT INTO tenant_users\(id,tenant_id,username,password_hash,role,is_active\)/);
  assert.match(server, /INSERT INTO tenant_data_state\(tenant_id,generation,updated_at\)/);
  assert.match(server, /await client\.query\('COMMIT'\)/);
  assert.match(server, /await client\.query\('ROLLBACK'\)/);
});

test('tenant login and all tenant record paths bind account identity and records to the same tenant UUID', () => {
  const server = readApi('server.js');
  assert.match(server, /WHERE t\.slug = \$1 AND u\.username = \$2/);
  assert.match(server, /WHERE u\.id = \$1 AND u\.tenant_id = \$2/);
  const syncEngine = readApi('sync-batch-engine.js');
  assert.match(server, /await applySyncBatch\(client, req\.tenant\.id, operations\)/);
  assert.match(syncEngine, /WHERE record\.tenant_id = \$1/);
  assert.match(syncEngine, /INSERT INTO app_records\(record_uuid, tenant_id, store_name, record_data\)/);
});

test('login schema failures include a safe request identifier and schema object hint', () => {
  const server = readApi('server.js');
  assert.match(server, /event: 'api_schema_error'/);
  assert.match(server, /schema_object: schemaObject/);
  assert.match(server, /error: 'subscription_schema_not_migrated',[\s\S]*?request_id: requestId,[\s\S]*?schema_object: schemaObject,[\s\S]*?req\.tenantLoginFailureDiagnostic \|\| \{\}/);
  assert.match(server, /tenant_subscriptions','month_mode'/);
});

test('verified remote tenant reset clears only the matching local partition when generation increases', () => {
  const db = read('js/data/moto-db-core.js');
  const records = read('js/data/moto-db-records.js');
  const settings = read('js/modules/settings.js');
  assert.match(db, /const savedGeneration = await this\.getMeta\('cloud_data_generation'\)/);
  assert.match(db, /remoteGeneration > 1/);
  assert.match(db, /remoteGeneration < Number\(savedGeneration\)/);
  assert.match(records, /await this\.clearAll\(\{ metaUpdates: \[/);
  assert.match(records, /key: 'cloud_data_generation', value: String\(generation\)/);
  assert.match(records, /async clearVerifiedTenantPartition\(tenantId, remoteGeneration = 1\)/);
  assert.match(settings, /clearVerifiedTenantPartition\(selectedTenant\.id, cleared\.data_generation\)/);
});


test('duplicate tenant names never instruct the owner to delete an existing tenant', () => {
  const ownerApi = read('js/owner/api-client.js');
  const ownerController = read('js/owner/subscriptions-controller.js');
  const activation = read('js/modules/auth.js');
  for (const source of [ownerApi, ownerController, activation]) {
    assert.doesNotMatch(source, /احذف المنشأة القديمة أولًا/);
  }
  assert.match(ownerApi, /راجع سجل المنشآت دون حذف بيانات/);
});
