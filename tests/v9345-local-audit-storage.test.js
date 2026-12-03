import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');

test('V9.3.45 audit route avoids the normal page preload and releases its large table on exit', () => {
  const nav = read('js/core/app-navigation.js');
  const audit = read('js/modules/inventory-audit.js');
  assert.match(nav, /if \(tabId === 'inventory-audit'\)[\s\S]*?MotoDB\.ensureReady\(\)[\s\S]*?loadSharedBranchConfiguration/);
  assert.match(nav, /previousActivePage\?\.id === 'inventory-audit-page'[\s\S]*?InventoryAudit\?\.onLeave/);
  assert.match(audit, /pageSize: 40/);
  assert.match(audit, /_searchIndexes = new WeakMap\(\)/);
  assert.match(audit, /async _buildReport\(data/);
  assert.match(audit, /_forEachInChunks/);
  assert.match(audit, /_mapInChunks/);
  assert.match(audit, /_renderSearchResults\(table/);
  assert.match(audit, /const chunkSize = 300/);
  assert.match(audit, /invalidateCache\(\)/);
  assert.match(audit, /clearTimeout\(this\._searchTimer\)/);
  assert.doesNotMatch(audit, /sales\.some\(sale => String\(sale\.invoiceNo/);
});

test('PDF export stays in the current page, builds report chunks asynchronously and does not open about:blank', () => {
  const audit = read('js/modules/inventory-audit.js');
  const start = audit.indexOf('async exportPdf()');
  const end = audit.indexOf('\n  }\n};', start);
  const pdf = audit.slice(start, end);
  assert.match(pdf, /_reportHtmlAsync\(\)/);
  assert.match(pdf, /inventory-audit-print-root/);
  assert.match(pdf, /window\.print\(\)/);
  assert.match(pdf, /afterprint/);
  assert.doesNotMatch(pdf, /window\.open\(/);
  assert.doesNotMatch(pdf, /location\.reload/);
});

test('local default branch is persisted in the durable file_handles store and survives clearAll', () => {
  const preferences = read('js/core/local-preferences.js');
  const backups = read('js/data/moto-db-backups.js');
  const records = read('js/data/moto-db-records.js');
  assert.match(preferences, /saveLocalPreference\(DEFAULT_BRANCH_KEY, clean\)/);
  assert.match(preferences, /getLocalPreference\(DEFAULT_BRANCH_KEY\)/);
  assert.match(backups, /local-pref:/);
  assert.match(backups, /async saveLocalPreference/);
  assert.match(backups, /async getLocalPreference/);
  assert.match(records, /const protectedStores = new Set\(\['audit_logs', 'branches', 'defaults'\]\)/);
  assert.equal(sha('js/data/moto-db-records.js'), '342178bd60af5c3ab902deefcea2058cf29a78b5a4d57d36acad8b230953f0a8');
});

test('local auto-backup is debounced, local-only, full JSON, and deletes the previous external file only after verification', () => {
  const coordinator = read('js/backup/local-backup-coordinator.js');
  const settings = read('js/modules/settings.js');
  const appData = read('js/core/app-data.js');
  assert.match(coordinator, /schedule\(reason = 'data-change', delay = 4500\)/);
  assert.match(coordinator, /CloudSync\?\.isActive\?\.\(\)/);
  assert.match(coordinator, /BakryTenantStorage\?\.isTenantPartition/);
  assert.match(coordinator, /createLocalBackupSnapshot\(true, \{ automatic: true/);
  assert.match(coordinator, /writePrivateBackup/);
  assert.match(settings, /Bakry_ERP_Auto_\$\{/);
  assert.match(settings, /savedText !== expectedText/);
  const externalSave = settings.slice(settings.indexOf('_saveVerifiedAutomaticBackupToChosenDirectory'), settings.indexOf('createLocalBackupSnapshot', settings.indexOf('_saveVerifiedAutomaticBackupToChosenDirectory')));
  assert.ok(externalSave.indexOf('savedText !== expectedText') < externalSave.indexOf('await this.pruneChosenAutoBackupFiles(filename)'));
  assert.match(externalSave, /catch\s*\(cleanupError\)[\s\S]*?return true/);
  assert.match(coordinator, /cleanup_warning/);
  assert.match(settings, /\.\.\.\(snapshot\.stores \|\| \{\}\)/);
  assert.match(settings, /backupType: 'full-local-json'/);
  assert.match(settings, /_bakry_backup:/);
  assert.match(appData, /BakryLocalBackupCoordinator\?\.schedule\(`store:\$\{storeName\}`\)/);
});

test('new worker, local preferences and coordinator are loaded and precached under V9.3.45', () => {
  const html = read('index.html');
  const sw = read('sw.js');
  assert.match(html, /js\/backup\/local-backup-coordinator\.js\?v=9\.3\.45/);
  assert.match(html, /js\/core\/local-preferences\.js\?v=9\.3\.45/);
  assert.match(html, /js\/modules\/inventory-audit\.js\?v=9\.3\.45/);
  assert.match(sw, /bakry-erp-local-v69/);
  assert.match(sw, /local-backup-coordinator\.js\?v=9\.3\.45/);
  assert.match(sw, /local-backup-hash-worker\.js\?v=9\.3\.45/);
  assert.match(sw, /local-preferences\.js\?v=9\.3\.45/);
});

test('login and session-critical files remain unchanged from the V9.3.44 baseline', () => {
  const expected = {
    'js/modules/auth.js':'fd0a7fc4179b5959bb2978f3182fca64e838b269ffcc628317079fc49e49c213',
    'js/modules/auth-login-controller.js':'f0c870413cd7018a63cb2a2f065fd353e98530c676178d908a290bf98cf2aec3',
    'js/platform/auth-session-coordinator.js':'fd3f76564d634c7fbdd192ef12b5e80de750c5b992438c721a1282a6126ff8a3',
    'js/platform/auth-state-bootstrap.js':'3e14925889b4e1c7ba1d67ad22e38675a28fa8566bbf7aed109ef01d01a2c8e5',
    'independent-api-repository/auth-token.js':'27dc47ab22bdc8804a715296d66861a05c2d62fe05cd5a9ee230f5e2ad34aca7',
    'independent-api-repository/tenant-auth-schema.js':'07e39d1190055d0ea52f35f210fef2ae18f12807ab7344da6d6fb2747ed6bfa6',
    'independent-api-repository/cloudflare-worker.js':'8278cc0d93925bcdb573b2de5ec21a644003a1226e04ce9679b4f80a86235d74'
  };
  for (const [file, hash] of Object.entries(expected)) assert.equal(sha(file), hash, `${file} must stay unchanged`);
});

test('large audit builds can yield and cancel as soon as the user leaves the page', async () => {
  const vm = await import('node:vm');
  const context = { App:{}, setTimeout, clearTimeout, Promise, Date, Map, Set, Number, String, Math };
  vm.runInNewContext(read('js/modules/inventory-audit.js'), context, { filename:'inventory-audit.js' });
  const audit = context.App.InventoryAudit;
  const task = audit._forEachInChunks(Array.from({length:401}, () => ({})), (_row, index) => {
    if (index === 399) setTimeout(() => { audit._renderGeneration += 1; }, 0);
  }, audit._renderGeneration, 400);
  await assert.rejects(task, error => error?.name === 'AbortError');
});

test('portable local JSON backup restores the saved default branch on local import', () => {
  const compat = read('js/backup-import-compat.js');
  const settings = read('js/modules/settings.js');
  const html = read('index.html');
  const sw = read('sw.js');
  assert.match(compat, /const defaultBranch = typeof meta\.defaultBranch === 'string'/);
  assert.match(settings, /if \(!CloudSync\.isActive\(\) && normalized\.defaultBranch && BRANCHES\.includes\(normalized\.defaultBranch\)\)/);
  assert.match(settings, /setDefaultBranch\?\.\(normalized\.defaultBranch, BRANCHES\)/);
  assert.match(html, /backup-import-compat\.js\?v=1\.1\.0/);
  assert.match(sw, /backup-import-compat\.js\?v=1\.1\.0/);
});
