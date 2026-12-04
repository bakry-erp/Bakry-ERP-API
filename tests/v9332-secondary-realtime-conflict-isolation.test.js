import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../../', import.meta.url);
const [server, cloud, records, index, sw, syncEngine, dbSync] = await Promise.all([
  readFile(new URL('../server.js', import.meta.url), 'utf8'),
  readFile(new URL('js/cloud-sync.js', root), 'utf8'),
  readFile(new URL('js/data/moto-db-records.js', root), 'utf8'),
  readFile(new URL('index.html', root), 'utf8'),
  readFile(new URL('sw.js', root), 'utf8'),
  readFile(new URL('../sync-batch-engine.js', import.meta.url), 'utf8'),
  readFile(new URL('js/data/moto-db-sync.js', root), 'utf8')
]);

test('Secondary business writes are authorized by employee role, not Primary device mode', () => {
  const batch = server.slice(server.indexOf("app.post('/api/sync/batch'"), server.indexOf("app.get('/api/users'"));
  assert.match(batch, /roleCanWrite\(req\.tenant\.role, op\.store_name\)/);
  assert.doesNotMatch(batch, /deviceMode\s*!==\s*'primary'|device_mode\s*!==\s*'primary'/);
  assert.match(records, /if\(sync\.isPrimaryDevice\?\.\(\)\) return true;/);
  assert.match(records, /if\(typeof navigator!=='undefined' && !navigator\.onLine\)/);
  assert.match(cloud, /if\(this\.isCloudOnlyDevice\(\) && op\.device_mode!=='cloud_only'\)/);
});

test('one stale record no longer rolls back safe operations in the same tenant batch', () => {
  const batch = server.slice(server.indexOf("app.post('/api/sync/batch'"), server.indexOf("app.get('/api/users'"));
  assert.match(batch, /await applySyncBatch\(client, req\.tenant\.id, operations\)/);
  assert.match(batch, /await client\.query\('COMMIT'\);[\s\S]*?accepted_operation_uuids: acceptedOperationUuids, conflicts/);
  assert.match(syncEngine, /conflicts\.push\([\s\S]*?continue;/);
  assert.match(syncEngine, /strategy: 'set_based'/);
  assert.doesNotMatch(batch, /if\(conflicts\.length\)[\s\S]*?ROLLBACK/);
});

test('client acknowledges only accepted operations and durably isolates conflicting Outbox entries', () => {
  assert.match(cloud, /accepted_operation_uuids/);
  assert.match(cloud, /cloud_sync_conflicts/);
  assert.match(cloud, /if\(\[\.\.\.chunkIds\]\.some\(operationId=>!accepted\.has\(operationId\) && !conflictIds\.has\(operationId\)\)\)/);
  assert.match(cloud, /MotoDB\.acknowledgeOutboxBatch\(acknowledged,conflictMap\)/);
  assert.match(dbSync, /tx\s*=\s*this\.db\.transaction\(transactionStores, 'readwrite'\)/);
  assert.match(dbSync, /outbox\.delete\(operation\.operation_uuid\)/);
  assert.match(cloud, /تستمر مزامنة السجلات السليمة/);
});

test('same-origin tabs are nudged immediately and visible devices poll for cross-device changes', () => {
  assert.match(cloud, /new BroadcastChannel\('bakry-erp-cloud-sync-v1'\)/);
  assert.match(cloud, /broadcastRealtimeHint\('local-change'\)/);
  assert.match(cloud, /},2500\)/);
});

test('authentication and refresh-token implementation are not changed by this sync update', () => {
  assert.doesNotMatch(server, /API_VERSION = '9\.3\.3[0-1]'/);
  assert.match(server, /API_VERSION = '9\.3\.47'/);
  assert.match(cloud, /async refreshSession\(/);
  assert.match(cloud, /withAuthRefreshLock\(task\)/);
  assert.match(index, /cloud-sync\.js\?v=9\.3\.47/);
  assert.match(sw, /cloud-sync\.js\?v=9\.3\.47/);
  assert.match(sw, /bakry-erp-local-v79/);
});
