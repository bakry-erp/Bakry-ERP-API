import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../../', import.meta.url);
const [server, cloud, records, login, auth, settings, index, sw, registration] = await Promise.all([
  readFile(new URL('../server.js', import.meta.url), 'utf8'),
  readFile(new URL('js/cloud-sync.js', root), 'utf8'),
  readFile(new URL('js/data/moto-db-records.js', root), 'utf8'),
  readFile(new URL('js/modules/auth-login-controller.js', root), 'utf8'),
  readFile(new URL('js/modules/auth.js', root), 'utf8'),
  readFile(new URL('js/modules/settings.js', root), 'utf8'),
  readFile(new URL('index.html', root), 'utf8'),
  readFile(new URL('sw.js', root), 'utf8'),
  readFile(new URL('js/platform/service-worker-registration.js', root), 'utf8')
]);

test('server assigns at most one primary device per tenant and supports an explicit safe transfer', async () => {
  const deviceSchemaMigration = await readFile(new URL('../../database/neon/004_v9_3_25_primary_cloudonly_devices.sql', import.meta.url), 'utf8');
  assert.match(deviceSchemaMigration, /CREATE TABLE IF NOT EXISTS public\.tenant_devices/);
  assert.match(deviceSchemaMigration, /tenant_devices_one_primary_idx/);
  assert.match(deviceSchemaMigration, /WHERE device_mode = 'primary' AND revoked_at IS NULL/);
  assert.match(server, /Login must never grant Primary implicitly/);
  assert.match(server, /deviceMode = 'cloud_only'/);
  assert.doesNotMatch(server, /isAdminDesktop|!primary\.rowCount/);
  assert.match(server, /app\.post\('\/api\/auth\/tenant-device\/claim-primary', requireTenant/);
  assert.match(server, /verifyPassword\(password, admin\.rows\[0\]\.password_hash\)/);
  assert.match(server, /pg_advisory_xact_lock\(hashtextextended/);
  assert.match(server, /sessionId:req\.tenant\.sessionId \|\| undefined/);
  assert.match(server, /SET device_mode='cloud_only' WHERE tenant_id=\$1 AND device_mode='primary'/);
});

test('primary device uses local plus cloud while secondary cloud devices bootstrap from paginated changes', () => {
  assert.match(cloud, /if\(this\.isCloudOnlyDevice\(\) && \(!cursorValue \|\| initialInProgress\)\)/);
  assert.match(cloud, /this\.fetchChanges\(cursor\)/);
  assert.match(cloud, /page\.has_more===true/);
  assert.match(cloud, /else if\(!cursorValue\)[\s\S]*?this\.fetchAll\(\{onProgress:/);
  assert.match(cloud, /tenant_id:tenantId,device_id:deviceId,device_mode:deviceMode/);
  assert.match(cloud, /if\(this\.isCloudOnlyDevice\(\) && op\.device_mode!=='cloud_only'\)/);
  assert.match(cloud, /const operations=eligible/);
});

test('cloud-only writes require initial download and online connection; primary can work during initial snapshot fetch', () => {
  assert.match(records, /primaryFetchMayContinue=Boolean\(sync\.isPrimaryDevice\?\.\(\) && sync\.primarySnapshotLoading && !sync\.primaryReconcileInProgress\)/);
  assert.match(records, /if\(typeof navigator!=='undefined' && !navigator\.onLine\)/);
  assert.match(records, /blockedOutboxCount/);
  assert.match(cloud, /this\.primarySnapshotLoading=true/);
  assert.match(cloud, /this\.primaryReconcileInProgress=true/);
});

test('all public business mutations share the database-partition scoped lock with JSON import', () => {
  for (const name of ['add','addBatch','update','updateBatch','delete','applyInstallmentScheduleChange','applyInstallmentPaymentBatch']) {
    assert.match(records, new RegExp(`async ${name}\\(\\.\\.\\.args\\) \\{ return this\\._withUserMutationLock`));
  }
  assert.match(cloud, /const lockName=`bakry-erp-cloud-sync:\$\{scope\}`/);
  assert.match(settings, /databaseName: String\(MotoDB\.dbName\|\|MotoDB\.db\?\.name\|\|'\'\)/);
  assert.match(records, /sameDatabase=!guard\?\.databaseName \|\| !currentDatabase \|\| guard\.databaseName===currentDatabase/);
});

test('local login on a demoted secondary switches to the independent local workspace', () => {
  assert.match(login, /const stillPrimaryOnServer = Boolean\(pairedTenantId/);
  assert.match(login, /if \(!pairedSyncReady && pairedTenantId && !stillPrimaryOnServer\)/);
  assert.match(login, /await MotoDB\.selectLocalPartition\(\)/);
  assert.match(auth, /CloudSync\.deviceMode==='primary'\?'primary':'cloud'/);
});

test('shared backup import is primary-only, while cache busting updates browser and PWA together', () => {
  assert.match(settings, /CloudSync\.isCloudOnlyDevice\?\.\(\)/);
  assert.match(settings, /استيراد النسخ الاحتياطية إلى بيانات المنشأة المشتركة متاح من الجهاز الأساسي فقط/);
  assert.match(index, /cloud-sync\.js\?v=9\.3\.47/);
  assert.match(sw, /bakry-erp-local-v72/);
  assert.match(sw, /cloud-sync\.js\?v=9\.3\.47/);
  assert.match(registration, /updateViaCache: 'none'/);
  assert.match(registration, /registration\.update\(\)/);
});

test('normal edits share a read-compatible data lock while remote merges and imports take the exclusive data lock', () => {
  assert.match(cloud, /navigator\.locks\.request\(this\._dataWriteLockName\(\),\{mode:'shared'\}/);
  assert.match(cloud, /async withRemoteApplyLock\(task\)[\s\S]*?navigator\.locks\.request\(this\._dataWriteLockName\(\),\{mode:'exclusive'\}/);
  assert.match(cloud, /async withImportLock\(task[\s\S]*?this\.withSyncLock\(async\(\)=>\{[\s\S]*?mode:'exclusive'/);
  assert.match(records, /sync\.withUserMutationLock\(task\)/);
});

test('secondary local workspaces do not restore or reuse the tenant cloud partition', () => {
  assert.match(login, /savedDeviceMode==='primary'\?localStorage\.getItem\('bakry_paired_tenant_id'\):null/);
  assert.match(login, /else \{ localStorage\.removeItem\('bakry_paired_tenant_id'\); await MotoDB\.selectLocalPartition\(\); \}/);
  assert.match(auth, /else \{ localStorage\.removeItem\('bakry_paired_tenant_id'\); await restoreWithTimeout\(\(\) => MotoDB\.selectLocalPartition\(\)/);
});

test('outbox upload and acknowledgement are protected from concurrent cross-tab row edits', () => {
  assert.match(cloud, /async flushOutbox\(\{onProgress\}={}\)\{[\s\S]*?return this\.withRemoteApplyLock\(\(\)=>this\._flushOutboxUnlocked\(\{onProgress\}\)\)/);
  assert.match(cloud, /async _flushOutboxUnlocked\(\{onProgress\}={}\)[\s\S]*?await this\.request\('\/api\/sync\/batch'/);
  assert.match(cloud, /await MotoDB\.deleteOutbox\(op\.operation_uuid\)/);
});

test('Neon migration is idempotent and only adds device registry metadata without deleting business data', async () => {
  const migration = await readFile(new URL('../../database/neon/004_v9_3_25_primary_cloudonly_devices.sql', import.meta.url), 'utf8');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS device_id UUID/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.tenant_devices/);
  assert.match(migration, /device_mode IN \('primary', 'cloud_only'\)/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS tenant_devices_one_primary_idx/);
  assert.doesNotMatch(migration, /\b(DELETE\s+FROM|TRUNCATE|DROP\s+TABLE)\b/i);
});


test('Primary assignment is explicit from Settings and hidden from non-admin or local sessions', async () => {
  const management = await readFile(new URL('../../js/modules/device-management.js', import.meta.url), 'utf8');
  assert.match(index, /id=\"primary-device-settings-card\"/);
  assert.match(index, /App\.DeviceManagement\.claimCurrentDevice\(\)/);
  assert.match(management, /sync\?\.isActive\?\.\(\) && sync\.user\?\.role === 'admin'/);
  assert.match(management, /button\.disabled = !sync\.initialSyncReady/);
  assert.match(cloud, /window\.App\?\.DeviceManagement\?\.refreshPrimaryPanel\?\.\(\)/);
  assert.doesNotMatch(cloud, /claim\.textContent='اعتماد هذا الجهاز كالجهاز الأساسي'/);
});


test('V9.3.32 migration demotes only unaudited automatic Primary rows without deleting data', async () => {
  const migration = await readFile(new URL('../../database/neon/005_v9_3_31_primary_explicit_assignment.sql', import.meta.url), 'utf8');
  assert.match(migration, /tenant_primary_device_changed/);
  assert.match(migration, /details->>'deviceId'/);
  assert.match(migration, /SET device_mode = 'cloud_only'/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.doesNotMatch(migration, /\b(DELETE\s+FROM|TRUNCATE|DROP\s+TABLE)\b/i);
});
