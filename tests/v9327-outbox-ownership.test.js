import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const server = read('independent-api-repository/server.js');
const cloud = read('js/cloud-sync.js');
const records = read('js/data/moto-db-records.js');
const index = read('index.html');
const sw = read('sw.js');

test('new outbox operations carry tenant, device and mode ownership', () => {
  assert.match(cloud, /tenant_id:tenantId,device_id:deviceId,device_mode:deviceMode/);
  assert.match(records, /return \{tenant_id:tenantId,device_id:deviceId,device_mode:deviceMode\}/);
  assert.equal((records.match(/\.\.\.operationMeta/g)||[]).length, 3);
  assert.match(records, /getMeta\('tenant_partition_id'\)/);
});

test('client verifies the selected tenant partition before any outbox upload', () => {
  assert.match(cloud, /!tenantId \|\| partition!==tenantId \|\| \(savedTenant && savedTenant!==tenantId\)/);
  assert.match(cloud, /registeredDeviceId!==deviceId/);
});

test('unowned, cross-tenant and cross-device outbox rows remain blocked', () => {
  assert.match(cloud, /if\(!op\.tenant_id \|\| !op\.device_id \|\| !op\.device_mode\)/);
  assert.match(cloud, /op\.tenant_id\)\.toLowerCase\(\)!==tenantId/);
  assert.match(cloud, /op\.device_id\)\.toLowerCase\(\)!==deviceId/);
  assert.match(cloud, /if\(this\.isCloudOnlyDevice\(\) && op\.device_mode!=='cloud_only'\)/);
  assert.match(cloud, /await MotoDB\.putMeta\('cloud_device_mode', deviceMode\)/);
});

test('emergency API hotfix preserves the previously working authenticated sync route', () => {
  assert.match(server, /app\.post\('\/api\/sync\/batch', requireTenant/);
  const syncRoute = server.slice(server.indexOf("app.post('/api/sync/batch'"), server.indexOf("app.get('/api/users'"));
  assert.doesNotMatch(syncRoute, /sync_tenant_mismatch|sync_device_mismatch|device_identity_required/);
  assert.match(server, /const API_VERSION = '9\.3\.38'/);
});

test('only modified sync scripts receive new cache-busting versions', () => {
  assert.match(index, /cloud-sync\.js\?v=9\.3\.38/);
  assert.match(index, /moto-db-records\.js\?v=9\.3\.33/);
  assert.match(sw, /cloud-sync\.js\?v=9\.3\.38/);
  assert.match(sw, /moto-db-records\.js\?v=9\.3\.33/);
  assert.match(sw, /bakry-erp-local-v63/);
});
