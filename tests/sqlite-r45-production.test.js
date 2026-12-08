import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = p => fs.existsSync(path.join(ROOT, p));

function htmlRefs(html) {
  const refs = new Set();
  for (const match of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
    const value = match[1];
    if (!/^(?:https?:|data:|mailto:|#)/i.test(value)) refs.add(value.replace(/^\.\//, ''));
  }
  return refs;
}

test('release identity, invoice footer and worker protocol share V9.4.1 R4.5', () => {
  const html = read('index.html');
  const release = read('js/core/app-release.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  const sales = read('js/modules/sales.js');
  const sw = read('sw.js');
  assert.match(html, /name="bakry-app-version" content="9\.4\.1"/);
  assert.match(release, /RELEASE_VERSION = 'V9\.4\.1'/);
  assert.match(sales, /BakryAppRelease\?\.version \|\| 'V9\.4\.1'/);
  assert.match(bridge, /VERSION = '9\.4\.1-r45'/);
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.4\.1-r45'/);
  assert.match(worker, /bridgeProtocol: 11/);
  assert.match(worker, /bakry-sqlite-runtime-3\.55\.0-r45/);
  assert.match(sw, /bakry-erp-local-v941-r45/);
});

test('business storage uses only the canonical SQLite OPFS database', () => {
  const core = read('js/data/moto-db-core.js');
  const router = read('js/data/sqlite-page-data-router.js');
  const adapter = read('js/data/moto-db-storage-adapter.js');
  const runtime = read('js/data/sqlite-repository-runtime.js');
  assert.match(core, /dbName: 'bakry_erp_clean_local_v1\.sqlite'/);
  assert.match(core, /SQLite WASM\/OPFS/);
  assert.match(router, /provider:'sqlite'/);
  assert.match(router, /legacyProvider:null/);
  assert.match(router, /activeProviderIsSQLite:true/);
  assert.match(router, /activeProviderIsSQLite:true/);
  assert.doesNotMatch(adapter, /class IndexedDBStorageDriver/);
  assert.match(adapter, /supportedDrivers: Object\.freeze\(\['sqlite-opfs'\]\)/);
  assert.match(adapter, /createIndexedDbDriver\(\) \{ throw new Error/);
  assert.match(runtime, /WRITE_OPERATIONS_ENABLED = true/);
  assert.match(runtime, /database-execute/);
});

test('all business mutations and clear operations route through the SQLite driver', () => {
  const records = read('js/data/moto-db-records.js');
  const clear = records.slice(records.indexOf('async clearAll('), records.indexOf('async clearVerifiedTenantPartition('));
  assert.match(records, /getStorageDriver\(\)\.commitBatch/);
  assert.match(records, /getStorageDriver\(\)\.commitBatch/);
  assert.match(clear, /clearOperationalData/);
  assert.match(clear, /audit_logs.*branches.*defaults/);
  assert.match(clear, /_assertUserWriteAllowed/);
});

test('all current HTML-linked application assets exist and are mandatory in the Service Worker cache', () => {
  const refs = htmlRefs(read('index.html'));
  const sw = read('sw.js');
  const coreText = sw.match(/const CORE = \[([\s\S]*?)\n\];/)?.[1] || '';
  const requiredText = sw.match(/const REQUIRED = new Set\(\[([\s\S]*?)\n\]\);/)?.[1] || '';
  const core = new Set([...coreText.matchAll(/["'](\.\/[^"']+)["']/g)].map(m => m[1]));
  const required = new Set([...requiredText.matchAll(/["'](\.\/[^"']+)["']/g)].map(m => m[1]));
  const misses = [];
  for (const ref of refs) {
    const key = './' + ref.replace(/^\.\//, '');
    const file = ref.split('?')[0];
    if (!exists(file)) misses.push(`missing file ${file}`);
    if (!core.has(key)) misses.push(`not CORE ${key}`);
    if (!required.has(key)) misses.push(`not REQUIRED ${key}`);
  }
  assert.deepEqual(misses, []);
  assert.match(sw, /CACHE_NAME = 'bakry-erp-local-v941-r45'/);
});

test('SQLite official WASM runtime and OPFS assets are bundled locally', () => {
  for (const file of [
    'vendor/sqlite-wasm/3.55.0/sqlite3.mjs',
    'vendor/sqlite-wasm/3.55.0/sqlite3.wasm',
    'vendor/sqlite-wasm/3.55.0/sqlite3-opfs-async-proxy.js',
    'js/data/sqlite-browser-vfs-adapter.js',
    'js/data/sqlite-db.dedicated-worker.js',
    'js/data/sqlite-runtime-bridge.js'
  ]) assert.ok(exists(file), `Missing ${file}`);
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(worker, /3\.55\.0/);
  assert.match(worker, /openOperationalDatabase/);
  assert.match(worker, /database-export-snapshot/);
});

test('schema and migrations are local, versioned and include integrity checks', () => {
  const migration = JSON.parse(read('database/sqlite/schema-migrations.json'));
  assert.equal(Number(migration.latestVersion), 5);
  for (const file of ['schema-v1.sql','schema-v2.sql','schema-v3.sql','schema-v4.sql','schema-v5.sql','license-schema-v1.sql']) {
    assert.ok(exists(`database/sqlite/${file}`));
  }
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(worker, /PRAGMA integrity_check/);
  assert.match(worker, /PRAGMA foreign_key_check/);
  assert.match(worker, /CLEAN_DATABASE_NAME/);
});

test('local-only security policy blocks remote APIs and all non-local API routes', () => {
  const policy = read('js/platform/local-runtime-policy.js');
  assert.match(policy, /const MODE = 'local-only'/);
  assert.match(policy, /!isSameOrigin/);
  assert.match(policy, /isApiRoute && !isLocalDesktopApi/);
  assert.match(policy, /window\.__BAKRY_LOCAL_DESKTOP__ === true/);
  assert.match(policy, /bakry_tenant_token/);
});

test('cloud login and cloud backup are disabled in the shipped local UI/runtime', () => {
  const policy = read('js/platform/local-runtime-policy.js');
  const settings = read('js/modules/settings.js');
  const html = read('index.html');
  assert.match(policy, /cloudOption\.disabled = true/);
  assert.match(settings, /backup_cloud_enable: false/);
  assert.match(settings, /runCloudBackupManually: async function\(\) \{[\s\S]*?return false/);
  assert.match(settings, /preferred_engine: 'sqlite'/);
  assert.match(html, /النسخ السحابي: متوقف في وضع التشغيل المحلي/);
});

test('hourly JSON and SQLite backups are generated and verified with retention', () => {
  const coordinator = read('js/backup/local-backup-coordinator.js');
  const backupEngine = read('js/backup/sqlite-backup-engine.js');
  const settings = read('js/modules/settings.js');
  const manager = read('js/backup/backup-directory-manager.js');
  assert.match(coordinator, /AUTO_INTERVAL_MS = 60 \* 60 \* 1000/);
  assert.match(coordinator, /setInterval\(\(\) => schedule\('hourly-safety-backup'/);
  assert.match(coordinator, /name\.startsWith\('Bakry_ERP_Auto_'/);
  assert.match(coordinator, /candidates\.slice\(5\)/);
  assert.match(settings, /backupType: options\.kind === 'manual' \? 'backup_manual' : 'backup_auto'/);
  assert.match(settings, /createVerifiedSnapshot\(\{ databaseName: MotoDB\.dbName, automatic: true, createdAt: backupAt \}\)/);
  assert.match(backupEngine, /SHA-256/);
  assert.match(backupEngine, /SQLite format 3/);
  assert.match(backupEngine, /keepLast: 5/);
  assert.match(manager, /keepLast = Math\.max\(1/);
  assert.match(manager, /savedBytes\.some/);
});

test('chosen backup folder handle is persisted in the device capability vault, not business tables', () => {
  const manager = read('js/backup/backup-directory-manager.js');
  const capability = read('js/platform/local-capability-store.js');
  assert.match(manager, /BakryLocalCapabilities/);
  assert.match(manager, /backup-directory-v1/);
  assert.match(manager, /queryPermission/);
  assert.match(manager, /requestPermission/);
  assert.doesNotMatch(manager, /MotoDB\.getBackupDirectoryHandle|MotoDB\.clearBackupDirectoryHandle/);
  assert.match(capability, /indexedDB\.open/);
});

test('capability-only IndexedDB is isolated from the business SQLite database', () => {
  const capability = read('js/platform/local-capability-store.js');
  const core = read('js/data/moto-db-core.js');
  const license = read('js/modules/local-license.js');
  assert.match(capability, /BakryLocalCapabilities/);
  assert.match(core, /SQLite-only local business storage lifecycle/);
  assert.doesNotMatch(core, /indexedDB\.open/);
  assert.match(license, /INTEGRITY_DB_NAME/);
  assert.match(license, /crypto\.subtle\.generateKey/);
});

test('manual export and pre-clear operations require both JSON and SQLite backups first', () => {
  const settings = read('js/modules/settings.js');
  assert.match(settings, /Bakry_ERP_Manual_/);
  assert.match(settings, /backup_manual/);
  assert.match(settings, /تعذر إنشاء نسخة JSON احتياطية مستقلة؛ أُلغي المسح/);
  assert.match(settings, /لم يتم التحقق من نسخة SQLite السابقة؛ أُلغي المسح/);
  assert.match(settings, /await MotoDB\.clearAll\(\{ reason: 'administrator-local-clear' \}\)/);
});

test('future feature registration stays additive and disabled until its SQL migration is live', () => {
  const registration = read('js/data/sqlite-extension-registration.js');
  assert.match(registration, /status: 'pending-migration'/);
  assert.match(registration, /readyForLiveData: false/);
  assert.match(registration, /Schema \+ Repository \+ Page Binding/);
  assert.match(registration, /migrationKey/);
});

test('directory selection survives reload through structured-clone capability storage', () => {
  const capability = read('js/platform/local-capability-store.js');
  const manager = read('js/backup/backup-directory-manager.js');
  assert.match(capability, /const STORE_NAME = 'capabilities'/);
  assert.match(capability, /objectStore\(STORE_NAME\)\.put\(\{ key: String\(key\), value/);
  assert.match(manager, /await capabilities\.put\('backup-directory-v1', handle\)/);
  assert.match(manager, /await capabilities\.get\('backup-directory-v1'\)/);
});

// Smoke-load the adapter in a sandbox so the old business-storage factory cannot silently return.
test('storage adapter refuses any IndexedDB business-driver creation', async () => {
  const adapterSource = read('js/data/moto-db-storage-adapter.js');
  const context = { console, Promise, Set, Object, Array, String, Number, TypeError, Error, globalThis: null };
  context.globalThis = context;
  vm.runInNewContext(adapterSource, context);
  assert.deepEqual(Array.from(context.MotoDBStorageAdapter.supportedDrivers), ['sqlite-opfs']);
  assert.throws(() => context.MotoDBStorageAdapter.createIndexedDbDriver(), /IndexedDB/);
});


test('settings labels SQLite as the only engine and never exposes the retired future-preference notice', () => {
  const html = read('index.html');
  const settings = read('js/modules/settings.js');
  assert.match(html, /SQLite WASM\/OPFS \(محرك بيانات المعرض الوحيد\)/);
  assert.doesNotMatch(html, /<option value=\"(?:mysql|postgres)\"/);
  assert.match(html, /settings-db-sqlite-file\" value=\"bakry_erp_clean_local_v1\.sqlite\" readonly/);
  assert.match(settings, /businessDatabaseOpen !== true/);
  assert.doesNotMatch(settings, /محفوظ كاختيار مستقبلي فقط/);
});

test('Worker capability probe checks SyncAccessHandle in the Dedicated Worker realm', () => {
  const probe = read('js/data/sqlite-platform-capabilities.js');
  const bridge = read('js/data/sqlite-runtime-bridge.js');
  assert.match(probe, /await bridge\.connect\(\)/);
  assert.match(probe, /opfsSyncAccessHandle === true/);
  assert.match(bridge, /workerInfo\?\.opfsSyncAccessHandle === true/);
});

test('updated Service Worker controller triggers one clean reload to prevent mixed cache generations', () => {
  const registration = read('js/platform/service-worker-registration.js');
  assert.match(registration, /addEventListener\('controllerchange'/);
  assert.match(registration, /__bakrySwControllerReloadedForR45/);
  assert.match(registration, /window\.location\.reload\(\)/);
});

test('all dynamically created workers and their imported scripts are present in the offline core cache', () => {
  const sw = read('sw.js');
  const settings = read('js/modules/settings.js');
  const backupEngine = read('js/backup/local-backup-engine.js');
  const excelExport = read('js/excel-export-worker.js');
  const excelImport = read('js/excel-import-worker.js');
  const coreText = sw.match(/const CORE = \[([\s\S]*?)\n\];/)?.[1] || '';
  const requiredText = sw.match(/const REQUIRED = new Set\(\[([\s\S]*?)\n\]\);/)?.[1] || '';
  const core = new Set([...coreText.matchAll(/["'](\.\/[^"']+)["']/g)].map(match => match[1]));
  const required = new Set([...requiredText.matchAll(/["'](\.\/[^"']+)["']/g)].map(match => match[1]));
  const workers = [
    './js/excel-export-worker.js?v=9.4.1-r45',
    './js/excel-import-worker.js?v=9.4.1-r45',
    './js/backup/local-backup-hash-worker.js?v=9.4.1-r45'
  ];
  for (const request of workers) {
    assert.ok(core.has(request), `CORE must include ${request}`);
    assert.ok(required.has(request), `REQUIRED must include ${request}`);
    assert.ok(exists(request.replace(/^\.\//, '').split('?')[0]), `missing ${request}`);
  }
  assert.match(settings, /excel-export-worker\.js\?v=9\.4\.1-r45/);
  assert.match(settings, /excel-import-worker\.js/);
  assert.match(settings, /local-backup-hash-worker\.js\?v=9\.4\.1-r45/);
  assert.match(backupEngine, /local-backup-hash-worker\.js\?v=9\.4\.1-r45/);
  assert.match(excelExport, /moto-db-storage-adapter\.js\?v=9\.4\.1-r45/);
  assert.match(excelExport, /importScripts\('\.\/xlsx\.full\.min\.js'\)/);
  assert.match(excelImport, /importScripts\('\.\/xlsx\.full\.min\.js'\)/);
});

test('future SQLite pages use a documented additive extension contract with migration gating', () => {
  const sdk = read('js/data/sqlite-extension-registration.js');
  const contract = read('docs/development/SQLITE_ADDON_PAGE_CONTRACT_AR.md');
  assert.match(sdk, /registerPage/);
  assert.match(sdk, /registerFeature/);
  assert.match(sdk, /pending-migration/);
  assert.match(contract, /registerPage/);
  assert.match(contract, /registerFeature/);
  assert.match(contract, /أكبر من رقم المخطط الحالي/);
  assert.match(contract, /لا تعدّل جداول أو شاشات/);
});

test('Service Worker pre-cache rebuilds complete responses and retries transient Cache.put network failures', async () => {
  const source = `${read('sw.js')}\nglobalThis.__cacheResourceForTest = cacheResource;`;
  let fetchCalls = 0;
  let putCalls = 0;
  const stored = new Map();
  const cache = {
    async put(key, response) {
      putCalls += 1;
      if (putCalls === 1) throw new TypeError('Cache.put() encountered a network error');
      assert.equal(response.status, 200);
      assert.equal(await response.text(), 'offline-resource');
      stored.set(String(key), response);
    }
  };
  const sandbox = {
    URL, Request, Headers, Response, Promise, Set, Map, Array, Object, String, Number, Boolean, Math, Date, Error, TypeError,
    setTimeout, clearTimeout,
    fetch: async request => {
      fetchCalls += 1;
      assert.equal(new URL(request.url).origin, 'https://erp.example.test');
      return new Response('offline-resource', { status: 200, headers: { 'Content-Type': 'application/javascript; charset=utf-8' } });
    },
    self: {
      location: { origin: 'https://erp.example.test', href: 'https://erp.example.test/app/sw.js' },
      registration: { scope: 'https://erp.example.test/app/' },
      addEventListener() {}, clients: { matchAll: async () => [] }
    },
    caches: { open: async () => cache }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { timeout: 2000 });
  const result = await sandbox.__cacheResourceForTest(cache, './js/example.js?v=9.4.1-r45');
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(fetchCalls, 2);
  assert.equal(putCalls, 2);
  assert.equal(stored.size, 1);
});

test('Service Worker rejects cross-origin and incorrect-MIME pre-cache responses before cache insertion', async () => {
  const source = `${read('sw.js')}\nglobalThis.__cacheResourceForTest = cacheResource;`;
  const calls = [];
  const cache = { async put(key) { calls.push(String(key)); } };
  const sandbox = {
    URL, Request, Headers, Response, Promise, Set, Map, Array, Object, String, Number, Boolean, Math, Date, Error, TypeError,
    setTimeout, clearTimeout,
    fetch: async () => new Response('not-css', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
    self: {
      location: { origin: 'https://erp.example.test', href: 'https://erp.example.test/app/sw.js' },
      registration: { scope: 'https://erp.example.test/app/' },
      addEventListener() {}, clients: { matchAll: async () => [] }
    },
    caches: { open: async () => cache }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { timeout: 2000 });
  await assert.rejects(sandbox.__cacheResourceForTest(cache, 'https://evil.example/x.js'), /cross-origin/);
  await assert.rejects(sandbox.__cacheResourceForTest(cache, './css/example.css'), /wrong or missing MIME/);
  assert.deepEqual(calls, []);
});


test('SQLite diagnostics and Repository Runtime accept a connected shared-owner tab without weakening database identity checks', () => {
  const settings = read('js/modules/settings.js');
  const runtime = read('js/data/sqlite-repository-runtime.js');
  assert.match(settings, /state\.originLockHeld !== true && state\.sharedOwnerConnected !== true/);
  assert.match(settings, /status\.originLockHeld !== true && status\.sharedOwnerConnected !== true/);
  assert.match(settings, /state\.businessDatabaseOpen !== true/);
  assert.match(settings, /state\.operationalDatabaseName !== window\.MotoDB\.dbName/);
  assert.match(runtime, /!state\.originLockHeld && !state\.sharedOwnerConnected/);
  assert.match(runtime, /state\.connected !== true/);
  assert.match(runtime, /state\.sourceEngine !== 'SQLite WASM\/OPFS'/);
});
