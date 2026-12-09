import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const read = path => readFile(resolve(root, path), 'utf8');

function createStorageHarness(dbName, tenantId) {
  const values = new Map([
    ['motomax_branding', JSON.stringify({ name: 'معرض البكري القديم', address: 'الحرفية' })],
    ['motomax_branches', JSON.stringify(['فرع البكري القديم'])],
    ['motomax_local_branch', 'فرع البكري القديم']
  ]);
  const localStorage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
  const window = {
    MotoDB: { dbName },
    CloudSync: { tenant: tenantId ? { id: tenantId } : null },
    localStorage
  };
  vm.runInNewContext(fs.readFileSync(resolve(root, 'js/core/tenant-storage.js'), 'utf8'), { window, localStorage });
  return { window, localStorage, values };
}

test('tenant preference keys are namespaced by the authenticated IndexedDB partition', () => {
  const tenantA = '11111111-1111-4111-8111-111111111111';
  const tenantB = '22222222-2222-4222-8222-222222222222';
  const a = createStorageHarness(`bakry_erp_local_tenant_${tenantA.replaceAll('-', '')}`, tenantA);
  const b = createStorageHarness(`bakry_erp_local_tenant_${tenantB.replaceAll('-', '')}`, tenantB);

  a.window.BakryTenantStorage.set('motomax_local_branch', 'الفرع الرئيسي');
  assert.equal(a.window.BakryTenantStorage.get('motomax_local_branch'), 'الفرع الرئيسي');
  assert.equal(b.window.BakryTenantStorage.get('motomax_local_branch'), null);
  assert.equal(a.values.get('motomax_local_branch'), 'فرع البكري القديم');
  assert.equal(b.window.BakryTenantStorage.get('motomax_branding'), null);
  assert.match(a.window.BakryTenantStorage.storageKey('motomax_branding'), new RegExp(tenantA.replaceAll('-', '')));
  assert.notEqual(a.window.BakryTenantStorage.storageKey('motomax_branding'), b.window.BakryTenantStorage.storageKey('motomax_branding'));
});

test('tenant branch bootstrap never imports unscoped legacy branches into a new tenant partition', async () => {
  const tenantId = '33333333-3333-4333-8333-333333333333';
  const h = createStorageHarness(`bakry_erp_local_tenant_${tenantId.replaceAll('-', '')}`, tenantId);
  let addCalls = 0;
  const MotoDB = {
    dbName: h.window.MotoDB.dbName,
    async getAll(store) { assert.equal(store, 'branches'); return []; },
    async getMeta(key) {
      if (key === 'tenant_partition_id') return tenantId;
      return null;
    },
    makeRecordUuid() { return '44444444-4444-4444-8444-444444444444'; },
    async add() { addCalls++; throw new Error('unexpected legacy import'); }
  };
  h.window.MotoDB = MotoDB;
  const context = { window: h.window, MotoDB, localStorage: h.localStorage, currentRole: 'admin', LEGACY_DEFAULT_BRANCHES: undefined };
  vm.runInNewContext(fs.readFileSync(resolve(root, 'js/core/branch-identity.js'), 'utf8'), context);
  const state = await h.window.BakryBranchIdentity.load();
  assert.deepEqual(Array.from(state.names), ['الفرع الرئيسي']);
  assert.equal(addCalls, 0);
  assert.equal(h.values.get('motomax_branches'), JSON.stringify(['فرع البكري القديم']));
});

test('new tenant branding defaults to its own display name and not a previous showroom identity', async () => {
  const state = await read('js/core/app-state.js');
  const settings = await read('js/modules/settings.js');
  assert.match(state, /name: tenantName \|\| 'معرض جديد'/);
  assert.match(state, /mainBranchName: 'الفرع الرئيسي'/);
  assert.match(state, /invoiceFooter: 'شكراً لتعاملكم معنا'/);
  assert.match(state, /receiptFooter: 'إيصال تحصيل'/);
  assert.doesNotMatch(state, /localStorage\.getItem\('motomax_branding'\)/);
  assert.match(settings, /if \(CloudSync\?\.isActive\?\.\(\)\)[\s\S]*?replaceBranding\(defaults\)/);
  assert.match(settings, /BakryLocalPreferences\?\.getBranding/);
  assert.match(settings, /BakryLocalPreferences\?\.setBranding/);
  assert.match(settings, /applyBrandingToUI: function\(\)[\s\S]*?BRANDING\.name \|\| 'معرض جديد'/);
});

test('server provisions tenant-owned default branch and business settings transactionally and idempotently', async () => {
  const server = await read('independent-api-repository/server.js');
  assert.match(server, /async function ensureTenantDefaultRecords\(client, tenantId, displayName\)/);
  assert.match(server, /WHERE tenant_id=\$1 AND store_name='branches'[\s\S]*?record_data->>'configType'='operating_branch'/);
  assert.match(server, /record_data->>'configType'='business_settings'/);
  assert.match(server, /id: \+\+nextId/);
  assert.match(server, /name: 'الفرع الرئيسي'/);
  assert.match(server, /invoiceFooter: 'شكراً لتعاملكم معنا'/);
  assert.match(server, /receiptFooter: 'إيصال تحصيل'/);
  assert.match(server, /FROM app_records\s+WHERE tenant_id=\$1 AND store_name='branches'\s+`/);
  assert.match(server, /name: safeName/);
  assert.match(server, /app\.post\('\/api\/tenant\/bootstrap-defaults', requireTenant/);
  assert.match(server, /if \(req\.tenant\.role !== 'admin'\) return res\.status\(403\)/);
  assert.match(server, /bakry-tenant-defaults:\$\{req\.tenant\.id\}/);
  assert.equal((server.match(/await ensureTenantDefaultRecords\(client, tenantId/g) || []).length, 4);
});


test('PWA manifest and runtime branding do not hardcode the previous showroom identity', async () => {
  const manifest = await read('manifest.webmanifest');
  const html = await read('index.html');
  const settings = await read('js/modules/settings.js');
  const sw = await read('sw.js');
  assert.match(manifest, /\"name\": \"Bakry ERP\"/);
  assert.match(manifest, /\"short_name\": \"Bakry ERP\"/);
  assert.doesNotMatch(manifest, /معرض البكري|الحرفية/);
  assert.match(html, /manifest\.webmanifest\?v=9\.3\.93-r31/);
  assert.match(sw, /manifest\.webmanifest\?v=9\.3\.93-r31/);
  assert.match(settings, /document\.title = name \+ ' - نظام إدارة المعرض'/);
  assert.doesNotMatch(settings, /name === 'معرض البكري'/);
  assert.match(settings, /new URL\('js\/excel-export-worker\.js\?v=9\.3\.88'/);
});


test('existing tenant data is reconciled before missing defaults are seeded', async () => {
  const cloud = await read('js/cloud-sync.js');
  const start = cloud.indexOf('async bootstrap(){');
  assert.notEqual(start, -1);
  const end = cloud.indexOf('    startPolling(){', start);
  assert.notEqual(end, -1);
  const bootstrap = cloud.slice(start, end);
  const firstSync = bootstrap.indexOf('await this._syncExclusive();');
  const seedCall = bootstrap.indexOf("this.request('/api/tenant/bootstrap-defaults'");
  const secondSync = bootstrap.indexOf('await this._syncExclusive();', firstSync + 1);
  assert.ok(firstSync >= 0 && seedCall > firstSync, 'the first reconciliation must precede default seeding');
  assert.ok(secondSync > seedCall, 'newly seeded defaults must be fetched in a second sync pass');
  assert.match(bootstrap, /if\(defaults\.branchCreated \|\| defaults\.settingsCreated\)/);
});
