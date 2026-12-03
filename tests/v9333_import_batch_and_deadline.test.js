import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../../', import.meta.url);
const [settings, cloud, records, index, sw, auth] = await Promise.all([
  readFile(new URL('js/modules/settings.js', root), 'utf8'),
  readFile(new URL('js/cloud-sync.js', root), 'utf8'),
  readFile(new URL('js/data/moto-db-records.js', root), 'utf8'),
  readFile(new URL('index.html', root), 'utf8'),
  readFile(new URL('sw.js', root), 'utf8'),
  readFile(new URL('../auth-token.js', import.meta.url), 'utf8')
]);

test('JSON import reports cloud reconciliation progress instead of remaining silently at 34 percent', () => {
  assert.match(settings, /CloudSync\._syncExclusive\(\{onProgress:/);
  assert.match(settings, /جارٍ توحيد بيانات السحابة: اكتمل/);
  assert.match(cloud, /async _syncExclusive\(\{onProgress\}={}\)/);
  assert.match(cloud, /onProgress\?\.\(\{stage:'snapshot'/);
  assert.match(cloud, /onProgress\?\.\(\{stage:'incremental'/);
});

test('cloud request timeout remains active until response JSON body has been consumed', () => {
  const request = cloud.slice(cloud.indexOf('    async request(path,options={})'), cloud.indexOf('    async validateSession()'));
  assert.ok(request.indexOf('response=await fetch') < request.indexOf('body=await response.json()'));
  assert.ok(request.indexOf('body=await response.json()') < request.indexOf('finally { if(timer) clearTimeout(timer); }'));
  assert.match(request, /cloud_response_timeout/);
});

test('JSON import writes in bounded IndexedDB batches without nesting a second Web Lock', () => {
  const importStart = settings.indexOf('        importDatabase: async function()');
  const importEnd = settings.indexOf('        _jsonImportProgressStart:', importStart);
  const importBody = settings.slice(importStart, importEnd > importStart ? importEnd : importStart + 60000);
  assert.match(importBody, /const IMPORT_BATCH_SIZE = 100/);
  assert.match(importBody, /MotoDB\._addBatchUnlocked\(store, entries\.map\(entry => entry\.record\), \{freshIdentities: true\}\)/);
  assert.match(importBody, /MotoDB\._addUnlocked\(store, entry\.record\)/);
  assert.doesNotMatch(importBody, /await MotoDB\.add\(store, recCopy\)/);
  assert.match(records, /if\(options\.freshIdentities===true\)/);
  assert.match(records, /avoid O\(n²\) getAll scans/);
});

test('import batch preserves non-destructive ID and natural-key conflict checks', () => {
  assert.match(settings, /const duplicateKey = naturalKeys\.find/);
  assert.match(settings, /const duplicateId = numericId !== null && !invalidId && usedIdsByStore\.get\(store\)\?\.has\(numericId\)/);
  assert.match(settings, /رقم السجل الداخلي مستخدم بالفعل/);
  assert.match(settings, /تم تخطيه دون حذف البيانات الحالية/);
});

test('PWA cache busting includes the changed import and IndexedDB modules', () => {
  assert.match(index, /settings\.js\?v=9\.3\.47/);
  assert.match(index, /moto-db-records\.js\?v=9\.3\.33/);
  assert.match(sw, /bakry-erp-local-v72/);
  assert.match(sw, /settings\.js\?v=9\.3\.47/);
  assert.match(sw, /moto-db-records\.js\?v=9\.3\.33/);
});

test('authentication token implementation remains unchanged and isolated from import batching', () => {
  assert.match(auth, /export function signToken/);
  assert.match(auth, /export function verifyToken/);
  assert.match(cloud, /async refreshSession\(/);
  assert.match(cloud, /withAuthRefreshLock\(task\)/);
  assert.match(settings, /await CloudSync\._syncExclusive\(/);
});
