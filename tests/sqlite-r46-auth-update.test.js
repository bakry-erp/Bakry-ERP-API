import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');

const html = read('index.html');
const release = read('release.json');
const updater = read('js/platform/release-updater.js');
const releaseCss = read('css/release-updater.css');
const sw = read('sw.js');
const bridge = read('js/data/sqlite-runtime-bridge.js');
const worker = read('js/data/sqlite-db.dedicated-worker.js');
const licenseRepo = read('js/data/sqlite-license-repository.js');
const license = read('js/modules/local-license.js');
const auth = read('js/modules/auth.js');
const login = read('js/modules/auth-login-controller.js');

test('release version, worker build, protocol, invoice and cache are one coherent release', () => {
  const manifest = JSON.parse(release);
  assert.equal(manifest.version, '9.4.2');
  assert.equal(manifest.displayVersion, 'V9.4.2');
  assert.equal(manifest.workerBuild, '9.4.2-r46');
  assert.equal(manifest.workerProtocol, 11);
  assert.equal(manifest.cacheName, 'bakry-erp-local-v942-r46');
  assert.equal(manifest.sqliteRuntimeCache, 'bakry-sqlite-runtime-3.55.0-r46');
  assert.match(html, /name="bakry-app-version" content="9\.4\.2"/);
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.4\.2'/);
  assert.match(bridge, /VERSION = '9\.4\.2-r46'/);
  assert.match(bridge, /PROTOCOL_VERSION = 11/);
  assert.match(worker, /WORKER_BUILD_VERSION = '9\.4\.2-r46'/);
  assert.match(worker, /bridgeProtocol: 11/);
  assert.match(worker, /bakry-sqlite-runtime-3\.55\.0-r46/);
  assert.match(sw, /bakry-erp-local-v942-r46/);
  assert.match(read('js/modules/sales.js'), /BakryAppRelease\?\.version \|\| 'V9\.4\.2'/);
});

test('version label opens an accessible manual update panel and shows a badge when newer release is found', () => {
  assert.match(html, /css\/release-updater\.css\?v=9\.4\.2-r46/);
  assert.match(html, /js\/platform\/release-updater\.js\?v=9\.4\.2-r46/);
  assert.match(updater, /sidebar-build-version/);
  assert.match(updater, /has-update/);
  assert.match(updater, /const comparison = compareVersions\(manifest\.version, currentVersion\(\)\);[\s\S]*?comparison > 0/);
  assert.match(updater, /تنزيل وتحديث/);
  assert.match(updater, /role="dialog"/);
  assert.match(releaseCss, /\.sidebar-build-version\.has-update/);
});

test('update download reports per-resource progress and activation waits for user approval', () => {
  assert.match(sw, /BAKRY_UPDATE_PROGRESS/);
  assert.match(sw, /BAKRY_UPDATE_READY/);
  assert.match(sw, /BAKRY_ACTIVATE_UPDATE/);
  assert.match(sw, /if \(!existing\) await self\.skipWaiting\(\)/);
  assert.doesNotMatch(sw, /if \(report\.readyForOffline\) await self\.skipWaiting\(\)/);
  assert.match(updater, /registration\.update\(\)/);
  assert.match(updater, /queryPrecacheReport\(waiting/);
  assert.match(updater, /requiredFailed/);
  assert.match(updater, /controllerchange/);
  assert.match(read('js/platform/service-worker-registration.js'), /window\.location\.reload\(\)/);
});

test('release discovery is explicit only and equal versions never produce an update badge', () => {
  assert.match(updater, /X-Bakry-Manual-Release-Check/);
  assert.match(updater, /checkForUpdate\(options = \{\}\)/);
  assert.match(updater, /if \(options\.manual !== true\) return state\.manifest/);
  assert.match(updater, /const comparison = compareVersions\(manifest\.version, currentVersion\(\)\);[\s\S]*?comparison > 0/);
  assert.match(updater, /Opening the panel is local-only/);
  assert.doesNotMatch(updater, /setInterval\(/);
  assert.doesNotMatch(updater, /addEventListener\('online'.*checkForUpdate/s);
  assert.match(sw, /X-Bakry-Manual-Release-Check/);
  assert.match(sw, /const cached = await cache\.match\(cacheUrl\('\.\/release\.json'\)\)/);
});

test('license repository uses atomic Worker requests instead of separate open/read/close messages', () => {
  assert.match(licenseRepo, /readLicenseState/);
  assert.match(bridge, /license-db-read-atomic/);
  assert.match(bridge, /license-db-activate-atomic/);
  assert.match(bridge, /license-db-touch-atomic/);
  assert.match(worker, /withAtomicLicenseDatabase/);
  assert.match(worker, /commandQueue = commandQueue\.then\(async \(\) =>/);
  assert.match(worker, /license-db-read-atomic/);
  assert.doesNotMatch(licenseRepo, /openLicenseDatabase\(\).*readLicenseState/s);
});

test('local license distinguishes temporary storage failure from a confirmed missing/expired license', () => {
  assert.match(license, /state: 'verification-unavailable'/);
  assert.match(license, /state: 'storage-unavailable'/);
  assert.match(license, /لم يتم اعتبار الاشتراك منتهيًا أو غير مفعل/);
  assert.match(license, /hasRecentVerifiedLicense/);
  assert.match(license, /verifiedAt/);
  assert.match(license, /لم يتم العثور على تفعيل محلي في مساحة التخزين الخاصة بهذا المتصفح/);
});

test('login does not silently switch to the default password while license storage is unavailable', () => {
  assert.match(auth, /failed SQLite read is not proof that the subscription is missing/i);
  assert.match(auth, /storage-unavailable','verification-unavailable/);
  assert.match(auth, /confirmedReadOnlyStates/);
  assert.match(login, /تعذر التحقق مؤقتًا من الاشتراك المحلي/);
  assert.match(login, /MotoDB\.ensureReady\(\),35000/);
});

test('foreground tab can request a cooperative handoff from a hidden SQLite owner', () => {
  assert.match(bridge, /OWNER_STALE_AFTER_MS = 30000/);
  assert.match(bridge, /OWNER_DISCOVERY_TIMEOUT_MS = 25000/);
  assert.match(bridge, /document\.addEventListener\('visibilitychange'/);
  assert.match(bridge, /document\.visibilityState === 'hidden'/);
  assert.match(bridge, /yieldOwnerWorker\('foreground-tab-request'\)/);
  assert.match(bridge, /activeRemoteRequests/);
  assert.match(bridge, /localPending\.size > 0/);
  assert.match(bridge, /await releaseOriginLock\(\)/);
  assert.match(bridge, /OwnerLostError/);
});

test('business database identity and schema are unchanged by the login/update release', () => {
  assert.match(worker, /const CLEAN_DATABASE_NAME = 'bakry_erp_clean_local_v1\.sqlite'/);
  assert.match(worker, /schema-v1\.sql/);
  assert.match(read('database/sqlite/schema-migrations.json'), /"version"\s*:\s*5/);
  assert.doesNotMatch(sw, /indexedDB\.deleteDatabase|navigator\.storage\.getDirectory\(\).*remove/);
});
