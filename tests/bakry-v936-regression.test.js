import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => readFile(path.join(root, file), 'utf8');
const moduleNames = (await (await import('node:fs/promises')).readdir(path.join(root, 'js/modules'))).filter(name => name.endsWith('.js')).sort();
const coreNames = (await (await import('node:fs/promises')).readdir(path.join(root, 'js/core'))).filter(name => name.endsWith('.js')).sort();
const dataNames = (await (await import('node:fs/promises')).readdir(path.join(root, 'js/data'))).filter(name => name.endsWith('.js')).sort();
const [appCore, moduleSources, coreSources, dbSources, cloud, server, html, sw, backupDirectory] = await Promise.all([
  read('js/app.js'), Promise.all(moduleNames.map(name => read('js/modules/' + name))), Promise.all(coreNames.map(name => read('js/core/' + name))), Promise.all(['js/db.js', ...dataNames.map(name => 'js/data/' + name)].map(read)), read('js/cloud-sync.js'), readFile(new URL('../server.js', import.meta.url), 'utf8'), read('index.html'), read('sw.js'), read('js/backup/backup-directory-manager.js')
]);
const app = [appCore, ...coreSources, ...moduleSources].join('\n');
const db = dbSources.join('\n');

test('JSON import reports file-read and merge progress without destructive replacement', () => {
  assert.match(app, /_jsonImportProgressStart/);
  assert.match(app, /reader\.onprogress/);
  assert.match(app, /processedCount \/ totalRecords/);
  assert.match(app, /قد تكون بعض السجلات أضيفت قبل التوقف/);
  assert.match(app, /naturalKeysByStore/);
  assert.match(app, /naturalKeysByStore/);
  assert.match(app, /لم يتم إنشاء نسخة مكررة/);
});

test('local clear preserves application audit records and backup stores', () => {
  assert.match(db, /this\.stores\.filter\(name => !protectedStores\.has\(name\)\)/);
  const clearFunction = db.slice(db.indexOf('async clearAll('), db.indexOf('async generateNextCode'));
  assert.match(clearFunction, /getStorageDriver\(\)\.clearOperationalData/);
  assert.match(clearFunction, /preserveOutboxStoreNames: \[\.\.\.protectedStores\]/);
  assert.doesNotMatch(clearFunction, /objectStore\('(backup_snapshots|file_handles)'\)\.clear/);
  assert.match(server, /store_name NOT IN \('audit_logs','branches','defaults'\)/);
  assert.match(server, /tenant_subscriptions/);
});

test('branch configuration is user-defined and available in cloud sync for sales users', () => {
  assert.match(app, /const LEGACY_DEFAULT_BRANCHES/);
  assert.match(app, /loadSharedBranchConfiguration/);
  assert.match(app, /if \(localBranch && u\.branch && u\.branch !== localBranch/);
  assert.doesNotMatch(app, /return \['فرع طنطا \(الرئيسي\)', 'فرع القاهرة', 'فرع الجيزة'\]/);
  assert.match(cloud, /sales: \['customers',[^\]]*'branches'/);
  assert.match(server, /'installments','branches','traffic'/);
});

test('installment rendering avoids repeated per-sale and per-installment database lookups', () => {
  assert.match(app, /const installmentsBySale = new Map\(\)/);
  const guarantorSearch = app.slice(app.indexOf('search: async function() {', app.indexOf('App.Guarantors = {')), app.indexOf('openCard: async function(', app.indexOf('App.Guarantors = {')));
  assert.match(guarantorSearch, /const installmentsBySale = new Map\(\)/);
  assert.match(guarantorSearch, /installmentsBySale\.get\(Number\(s\.id\)\)/);
  assert.match(app, /const salesById = new Map\(sales\.map/);
  assert.match(app, /customersById\.get\(Number\(inst\.customerId\)\)/);
  assert.match(app, /getAllByIndex\('installments', 'byStatus', 'pending'\)/);
  const dueSoonFunction = app.slice(app.indexOf('renderDueSoon: async function()'), app.indexOf('openPlanCard: async function('));
  assert.match(dueSoonFunction, /pendingInstallments\.filter/);
  assert.doesNotMatch(dueSoonFunction, /const dueSoon = installments\.filter/);
  assert.match(dueSoonFunction, /customersById\.get/);
  assert.match(dueSoonFunction, /salesById\.get/);
});

test('selected backup folder is stored locally and browser cache references the new build', () => {
  assert.match(db, /saveBackupDirectoryHandle/);
  assert.match(db, /createIndex\('bySaleId', 'saleId'/);
  assert.match(db, /getAllByIndex/);
  assert.match(backupDirectory, /showDirectoryPicker/);
  assert.match(backupDirectory, /BACKUP_FOLDER_NAME = 'النسخ الاحتياطية'/);
  assert.match(backupDirectory, /BakryLocalCapabilities/);
  assert.match(backupDirectory, /capabilities\.put\('backup-directory-v1', handle\)/);
  assert.match(backupDirectory, /getBackupDirectoryHandle/); // non-destructive one-time legacy migration path
  assert.doesNotMatch(backupDirectory, /MotoDB\.saveBackupDirectoryHandle\(handle\)/);
  assert.match(app, /refreshBackupDirectoryStatus/);
  assert.match(html, /js\/app\.js\?v=9\.3\.22/);
  assert.match(html, /js\/db\.js\?v=8\.0\.0/);
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(html, /js\/cloud-sync\.js\?v=9\.3\.95-r33/);
  assert.match(sw, /cloud-sync\.js\?v=9\.3\.95-r33/);
  assert.match(cloud, /VERSION:'1\.9\.6'/);
});


test('invoice branch label can be changed without moving the stock branch', () => {
  assert.match(html, /id=\"edit-sale-invoice-branch\"/);
  assert.match(app, /sale\.invoiceBranch = selectedInvoiceBranch \|\| sale\.branch/);
  assert.match(app, /sale\.invoiceBranch \|\| sale\.branch/);
  assert.match(html, /تغيير هذا الخيار يغيّر اسم الفرع المطبوع فقط/);
  assert.match(app, /خادم المنشآت أعاد HTTP 404 للمسار/);
});
