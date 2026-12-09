import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const apiDir = path.resolve(root, 'independent-api-repository');
const read = file => fs.readFileSync(path.join(root,file),'utf8');
const readApi = file => fs.readFileSync(path.join(apiDir,file),'utf8');
const server=readApi('server.js');
const cloud=read('js/cloud-sync.js');
const login=read('js/modules/auth-login-controller.js');
const auth=read('js/modules/auth.js');
const storage=readApi('storage-services.js');
const settings=read('js/modules/settings.js');
const localBackupEngine=read('js/backup/local-backup-engine.js');
const ownerHtml=read('owner-app/index.html');
const ownerSubs=read('js/owner/subscriptions-controller.js');
const records=read('js/data/moto-db-records.js');
const installments=read('js/modules/installments.js');
const sales=read('js/modules/sales.js');
const migration=read('database/neon/002_v9_3_19_trial_refresh.sql');

test('release is V9.3.41 and the API supports tenant refresh sessions', () => {
  assert.match(server,/const API_VERSION = '9\.3\.47'/);
  assert.match(server,/app\.post\('\/api\/auth\/tenant-refresh'/);
  assert.match(server,/tenant_refresh_sessions/);
  assert.match(server,/refresh_token: refreshToken/);
  assert.match(server,/refresh_token:\s*nextRefreshToken/);
  assert.match(migration,/trial_2days/);
});

test('local login reopens the paired tenant partition and syncs after local authentication', () => {
  assert.match(login,/localStorage\.getItem\('bakry_paired_tenant_id'\)/);
  assert.match(login,/MotoDB\.selectTenantPartition\(pairedTenantId, null\)/);
  assert.match(login,/CloudSync\.restorePairedSession\(pairedTenantId, role\)/);
  assert.match(login,/CloudSync\.bootstrap\(\)\.then\(\(\) => CloudSync\.startPolling\(\)\)/);
  assert.match(cloud,/cloud_refresh_token/);
  assert.match(cloud,/tenant-refresh/);
});

test('cross-device updates use incremental tenant-scoped polling instead of downloading every store each time', () => {
  assert.match(server,/app\.get\('\/api\/sync\/changes'/);
  assert.match(server,/store_name = ANY\(\$2::text\[\]\)/);
  assert.match(server,/deleted_at/);
  assert.match(cloud,/async fetchChanges\(cursor\)/);
  assert.match(cloud,/async _applyRemoteDeltaUnlocked\(items=\[\]\)/);
  assert.match(cloud,/async applyRemoteDelta\(\.\.\.args\)/);
  assert.match(cloud,/setInterval\(\(\)\s*=>\{ if\(document\.visibilityState==='visible'\)this\.sync\(\)\.catch\(\(\)=>\{\}\); \},2500\)/);
  assert.match(cloud,/server_record_id_collision/);
  assert.match(cloud,/cloud_orphan_record_requeued/);
});

test('local automatic backups verify the new IndexedDB snapshot before pruning older copies', () => {
  assert.match(settings,/BakryLocalBackupEngine\?\.createVerifiedSnapshot/);
  const directoryManager = read('js/backup/backup-directory-manager.js');
  assert.match(settings,/Bakry_ERP_Auto_\$\{/);
  assert.match(directoryManager,/prunePrefix/);
  assert.match(directoryManager,/savedText !== expectedText/);
  assert.match(localBackupEngine,/MotoDB\.pruneBackupSnapshots\(1\)/);
  assert.ok(localBackupEngine.indexOf('const verification = await verifySnapshot(stored?.snapshot)') < localBackupEngine.indexOf('MotoDB.pruneBackupSnapshots(1)'), 'old IndexedDB backup must not be pruned before the replacement verifies');
});

test('R2 keeps one latest object per tenant and removes legacy timestamp objects after successful upload', () => {
  assert.match(storage,/bakry-erp-backups\/\$\{tenantId\}\/latest\.json\.gz/);
  assert.match(storage,/bucket\.list\(\{ prefix/);
  assert.match(storage,/await bucket\.delete\(batch\)/);
  assert.match(server,/retention_cleanup_pending/);
});

test('two-day trial registration is owner-only and asks owner to choose admin credentials', () => {
  assert.match(server,/app\.post\('\/api\/owner\/tenants\/trial', requireOwner/);
  assert.match(server,/2 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(server,/trial_2days/);
  assert.match(ownerHtml,/id="tenant-form"/);
  assert.match(ownerHtml,/id="tenant-duration"/);
  assert.match(ownerHtml,/<option value="trial_2days">تجريبي — يومان<\/option>/);
  assert.doesNotMatch(ownerHtml,/id="trial-form"|id="trial-admin-username"|id="trial-admin-password"/);
  assert.match(ownerSubs,/api\.request\('\/api\/owner\/tenants'/);
  assert.doesNotMatch(ownerSubs,/\/api\/owner\/tenants\/trial/);
  assert.match(read('index.html'),/id="trial-mode-banner"/);
  assert.match(cloud,/هذه نسخة تجريبية/);
});

test('installment payment uses exact money, partial paid state, idempotent batch persistence and read-only audit', () => {
  assert.match(sales,/BakryInstallmentEngine\.custom\(this\.customInstallmentSchedule, remainingAmount\)/);
  assert.match(sales,/installmentScheduleType: calcMode/);
  assert.match(sales,/applyInstallmentScheduleChange/);
  assert.match(installments,/status: newPaidCents >= amountCents \? 'paid' : 'partial'/);
  assert.match(installments,/paidAmount: engine\.fromMinor\(newPaidCents\)/);
  assert.match(installments,/auditInstallmentData/);
  assert.match(installments,/لم يتم تعديل أو حذف أي فاتورة أو قسط أو إيصال/);
  assert.match(records,/applyInstallmentPaymentBatch/);
  assert.match(records,/applyInstallmentScheduleChange/);
});

