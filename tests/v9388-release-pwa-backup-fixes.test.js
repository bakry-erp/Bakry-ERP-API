import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Owner subscriptions console has an independent installable PWA manifest and platform icons', () => {
  const html = read('owner-app/index.html');
  const manifest = JSON.parse(read('owner-app/manifest-cloud.webmanifest'));
  const pwa = read('owner-app/assets/js/owner/pwa-install.js');
  assert.match(html, /manifest-cloud\.webmanifest\?v=1\.2\.0-r3/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /id="install-owner-app-btn"/);
  assert.match(html, /id="owner-install-help"/);
  assert.match(html, /assets\/js\/owner\/owner-pwa-registration\.js\?v=1\.2\.0-r3/);
  assert.match(read('sw.js'), /ownerShell = await caches\.match\('\.\/owner\.html'\)/);
  assert.match(read('owner-app/sw.js'), /bakry-license-manager-pwa-v1-2-0-r3/);
  assert.match(manifest.start_url, /index\.html\?view=cloud/);
  assert.equal(manifest.id, './cloud');
  assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(root, 'owner-app', icon.src.replace(/^\.\//, '').split('?')[0])), `missing PWA icon ${icon.src}`);
  }
  assert.match(pwa, /beforeinstallprompt/);
  assert.match(pwa, /navigator\.standalone/);
  assert.match(pwa, /appinstalled/);
});

test('Owner console explicitly keeps cloud subscription records separate from local licenses', () => {
  const html = read('owner-app/index.html');
  assert.match(html, /إدارة الاشتراكات السحابية/);
  assert.match(html, /تراخيص التشغيل المحلي مستقلة تماماً/);
  assert.doesNotMatch(html, /local_licenses.*owner/);
});

test('Export worker checks IndexedDB stores before creating the driver, preventing driver TDZ ReferenceError', async () => {
  const workerSource = `${read('js/excel-export-worker.js')}\n;globalThis.__openDatabaseForTest = openDatabase;`;
  const openedDb = {
    name: 'bakry_erp_local',
    version: 8,
    objectStoreNames: { contains: name => name === 'customers' },
    close() { this.closed = true; }
  };
  const context = vm.createContext({
    importScripts() {},
    self: { postMessage() {} },
    indexedDB: { open() {
      const request = {};
      queueMicrotask(() => { request.result = openedDb; request.onsuccess?.(); });
      return request;
    } },
    Promise, Error, String, Number, Math, Object, Array, RegExp, setTimeout, clearTimeout, queueMicrotask
  });
  vm.runInContext(workerSource, context, { filename: 'excel-export-worker.js' });
  const result = await context.__openDatabaseForTest('bakry_erp_local', ['customers']);
  assert.equal(result, openedDb);
  assert.equal(openedDb.closed, undefined);
  assert.match(workerSource, /db\.objectStoreNames\.contains\(name\)/);
  const openDatabaseSource = workerSource.slice(workerSource.indexOf('function openDatabase'), workerSource.indexOf('function countStore'));
  assert.doesNotMatch(openDatabaseSource, /driver\./);
});

test('Export worker refuses an incomplete database and closes the opened handle', async () => {
  const workerSource = `${read('js/excel-export-worker.js')}\n;globalThis.__openDatabaseForTest = openDatabase;`;
  const openedDb = {
    name: 'bakry_erp_local', version: 8,
    objectStoreNames: { contains: name => name === 'customers' },
    close() { this.closed = true; }
  };
  const context = vm.createContext({
    importScripts() {}, self: { postMessage() {} },
    indexedDB: { open() { const request = {}; queueMicrotask(() => { request.result = openedDb; request.onsuccess?.(); }); return request; } },
    Promise, Error, String, Number, Math, Object, Array, RegExp, setTimeout, clearTimeout, queueMicrotask
  });
  vm.runInContext(workerSource, context);
  await assert.rejects(() => context.__openDatabaseForTest('bakry_erp_local', ['customers', 'sales']), /لا تحتوي على الجداول المطلوبة/);
  assert.equal(openedDb.closed, true);
});

test('Local JSON import uses a dedicated local write lock instead of requiring cloud sync', () => {
  const settings = read('js/modules/settings.js');
  const coordinator = read('js/backup/backup-import-coordinator.js');
  assert.match(settings, /CloudSync\.isActive\(\)[\s\S]*?CloudSync\.withImportLock\(lockTask, importLockOptions\)[\s\S]*?BakryBackupImportCoordinator\.withImportLock\(lockTask, importLockOptions\)/);
  assert.match(coordinator, /bakry-erp-data-write:/);
  assert.match(coordinator, /mode:\s*'exclusive'/);
  assert.match(coordinator, /withSyncLock\(task, \{ timeoutMs \}\)/);
  assert.match(settings, /const initialCountsByStore = new Map/);
  assert.match(settings, /const addedCountsByStore = new Map/);
  assert.match(settings, /const importCountAudit = \{\}/);
  assert.match(settings, /actual !== expected/);
});

test('Supplier master-data updates no longer require a separate readonly SQLite Stage 5C audit report', async () => {
  const source = read('js/data/global-data-consistency.js');
  const start = source.indexOf('  async function saveMaster(');
  const end = source.indexOf('\n  async function rollbackAudit', start);
  const saveMaster = source.slice(start, end);
  assert.doesNotMatch(saveMaster, /assertStage5CComplete\(\)/);
  assert.match(saveMaster, /activeDriver\.kind !== 'indexeddb'/);
  assert.match(saveMaster, /لم نكتب إلى SQLite/);
});

test('Guarantor and supplier save messages distinguish a committed save from a later backup failure', () => {
  const guarantors = read('js/modules/guarantors.js');
  const suppliers = read('js/modules/suppliers.js');
  assert.match(guarantors, /await MotoDB\.update\('sales', sale\)[\s\S]*?تم حفظ بيانات الضامن بنجاح، لكن تعذر إنشاء النسخة الاحتياطية/);
  assert.match(suppliers, /تم حفظ بيانات المورد بنجاح، لكن تعذر إنشاء النسخة الاحتياطية/);
});

test('V9.3.88 central release, SQLite bridge and worker identity stay aligned while Live Writes remain disabled', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.93'/);
  assert.match(read('js/data/sqlite-runtime-bridge.js'), /const VERSION = '9\.3\.91'/);
  assert.match(read('js/data/sqlite-db.dedicated-worker.js'), /WORKER_BUILD_VERSION = '9\.3\.91'/);
  assert.match(read('js/data/sqlite-db.dedicated-worker.js'), /liveWritesEnabled: false/);
  assert.match(read('sw.js'), /bakry-erp-local-v9393-r31/);
});
