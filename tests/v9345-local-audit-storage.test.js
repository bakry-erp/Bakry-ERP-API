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
  assert.match(audit, /_builtSections/);
  assert.match(audit, /ensureSection\(section\)/);
  assert.match(audit, /onlySection/);
  assert.match(audit, /_searchIndexes = new WeakMap\(\)/);
  assert.match(audit, /async _buildReport\(data/);
  assert.match(audit, /_forEachInChunks/);
  assert.match(audit, /_mapInChunks/);
  assert.match(audit, /_renderSearchResults\(table/);
  assert.match(audit, /chunkSize\s*=\s*240/);
  assert.match(audit, /invalidateCache\(\)/);
  assert.match(audit, /clearTimeout\(this\._searchTimer\)/);
  assert.doesNotMatch(audit, /sales\.some\(sale => String\(sale\.invoiceNo/);
});

test('PDF export creates a downloadable offline PDF and never opens print preview', () => {
  const audit = read('js/modules/inventory-audit.js');
  const pdf = read('js/modules/inventory-audit-pdf.js');
  const start = audit.indexOf('async exportPdf()');
  const end = audit.indexOf('\n  }\n};', start);
  const method = audit.slice(start, end);
  assert.match(method, /BakryInventoryAuditPDF\?\.download/);
  assert.match(method, /await this\.ensureAllSections\(\)/);
  assert.doesNotMatch(method, /window\.open\(|window\.print\(|afterprint/);
  assert.match(pdf, /application\/pdf/);
  assert.match(pdf, /link\.download/);
  assert.match(pdf, /canvas\.toBlob/);
  assert.match(pdf, /DCTDecode/);
  assert.doesNotMatch(pdf, /window\.print\(|window\.open\(/);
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
  assert.match(records, /async _applyDataConsistencyBatchUnlocked/);
  assert.match(records, /cleanupCustomerIfOrphan/);
  assert.match(records, /await this\.getStorageDriver\(\)\.commitBatch/);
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
  const directoryManager = read('js/backup/backup-directory-manager.js');
  assert.match(settings, /Bakry_ERP_Auto_\$\{/);
  assert.match(settings, /writeVerified/);
  const externalSave = settings.slice(settings.indexOf('_saveVerifiedAutomaticBackupToChosenDirectory'), settings.indexOf('createLocalBackupSnapshot', settings.indexOf('_saveVerifiedAutomaticBackupToChosenDirectory')));
  assert.match(externalSave, /requestPermission: false/);
  assert.match(directoryManager, /const savedBytes = new Uint8Array\(await \(await fileHandle\.getFile\(\)\)\.arrayBuffer\(\)\)/);
  assert.match(directoryManager, /const expectedBytes = new Uint8Array\(await blob\.arrayBuffer\(\)\)/);
  assert.match(directoryManager, /savedBytes\.byteLength !== expectedBytes\.byteLength \|\| savedBytes\.some\(/);
  assert.ok(directoryManager.indexOf('savedBytes.byteLength !== expectedBytes.byteLength') < directoryManager.indexOf("if (entry?.kind === 'file' && name.startsWith(prunePrefix)"), 'older files are pruned only after a successful byte-exact read-back check');
  assert.match(coordinator, /cleanup_warning/);
  assert.match(settings, /\.\.\.\(snapshot\.stores \|\| \{\}\)/);
  assert.match(settings, /backupType: 'full-local-json'/);
  assert.match(settings, /_bakry_backup:/);
  assert.match(appData, /BakryLocalBackupCoordinator\?\.schedule\(`store:\$\{storeName\}`\)/);
});

test('V9.3.46 audit PDF and shared local session assets are loaded and precached', () => {
  const html = read('index.html');
  const sw = read('sw.js');
  assert.match(html, /js\/modules\/inventory-audit\.js\?v=9\.3\.47/);
  assert.match(html, /js\/modules\/inventory-audit-pdf\.js\?v=9\.3\.47/);
  assert.match(html, /js\/platform\/local-session-coordinator\.js\?v=9\.3\.46/);
  assert.match(html, /js\/core\/local-preferences\.js\?v=9\.3\.46/);
  assert.match(sw, /bakry-erp-local-v93/);
  assert.match(sw, /inventory-audit-pdf\.js\?v=9\.3\.47/);
  assert.match(sw, /local-session-coordinator\.js\?v=9\.3\.46/);
  assert.match(sw, /local-preferences\.js\?v=9\.3\.46/);
});

test('local branch branding uses a durable local preference ahead of a stale settings row', () => {
  const preferences = read('js/core/local-preferences.js');
  const settings = read('js/modules/settings.js');
  assert.match(preferences, /BRANDING_KEY = 'local-branding-v1'/);
  assert.match(preferences, /async function getBranding/);
  assert.match(preferences, /async function setBranding/);
  assert.match(preferences, /saveLocalPreference\(BRANDING_KEY/);
  assert.match(settings, /BakryLocalPreferences\?\.getBranding/);
  assert.match(settings, /device-local preference is canonical/i);
  assert.match(settings, /BakryLocalPreferences\?\.setBranding/);
});

test('local new tabs reuse the local role while cloud authentication stays isolated', () => {
  const auth = read('js/modules/auth.js');
  const login = read('js/modules/auth-login-controller.js');
  const bootstrap = read('js/platform/auth-state-bootstrap.js');
  const localSession = read('js/platform/local-session-coordinator.js');
  const coordinator = read('js/platform/auth-session-coordinator.js');
  assert.match(auth, /BakryLocalSession\?\.read/);
  assert.match(auth, /BakryLocalSession\?\.write/);
  assert.match(login, /BakryLocalSession\?\.begin\?\.\(role\)/);
  assert.match(bootstrap, /bakry_local_shared_session_v1/);
  assert.match(localSession, /localStorage\.setItem\(KEY/);
  assert.match(localSession, /mode !== 'cloud'/);
  assert.doesNotMatch(localSession, /bakry_tenant_token|refresh_token|Authorization/);
  assert.match(coordinator, /localStorage\.removeItem\('bakry_local_shared_session_v1'\)/);
});

test('large audit builds can yield and cancel as soon as the user leaves the page', async () => {
  const vm = await import('node:vm');
  const context = { App:{}, setTimeout, clearTimeout, Promise, Date, Map, Set, Number, String, Math };
  vm.runInNewContext(read('js/modules/inventory-audit.js'), context, { filename:'inventory-audit.js' });
  const audit = context.App.InventoryAudit;
  const task = audit._forEachInChunks(Array.from({length:241}, () => ({})), (_row, index) => {
    if (index === 239) setTimeout(() => { audit._renderGeneration += 1; }, 0);
  }, audit._renderGeneration, 240);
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
  assert.match(html, /backup-import-compat\.js\?v=1\.2\.0/);
  assert.match(sw, /backup-import-compat\.js\?v=1\.2\.0/);
});
