import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('V9.3.46 inventory page builds only the active section and lazily loads other sections', async () => {
  const vm = await import('node:vm');
  const source = read('js/modules/inventory-audit.js');
  const context = { App:{}, BRANCHES:['الفرع الرئيسي'], BRANDING:{name:'معرض البكري'}, Date, Map, Set, Number, String, Math };
  vm.runInNewContext(source, context, { filename:'inventory-audit.js' });
  const audit = context.App.InventoryAudit;
  const data = {
    products:[{id:1,code:'P1',brand:'موديل',supplierId:1}],
    units:[{id:1,productId:1,branch:'الفرع الرئيسي',chassis:'CH-1',motor:'MT-1',status:'متاح',supplierId:1}],
    suppliers:[{id:1,name:'مورد'}], customers:[{id:1,name:'عميل'}],
    sales:[{id:1,invoiceNo:'INV-1',customerId:1,unitId:1,branch:'الفرع الرئيسي',g3_name:'الضامن الثالث'}],
    installments:[], transactions:[], supplier_dues:[], branches:[], defaults:[], traffic:[],
    notifications:[], collection_notes:[], audit_logs:[]
  };
  const partial = await audit._buildReport(data, audit._renderGeneration, 'units');
  assert.deepEqual(Array.from(partial.builtSections), ['units']);
  assert.equal(partial.tables.units.rows.length, 1);
  assert.equal(partial.tables.sales.rows.length, 0);
  const complete = await audit._buildReport(data, audit._renderGeneration);
  assert.equal(complete.tables.sales.rows.length, 1);
  assert.equal(complete.tables.guarantors.rows.length, 1);
  assert.equal(complete.tables.guarantors.rows[0]['اسم الضامن'], 'الضامن الثالث');
});

test('PDF is an offline direct download and does not invoke the print dialog', () => {
  const pdf = read('js/modules/inventory-audit-pdf.js');
  const audit = read('js/modules/inventory-audit.js');
  assert.match(pdf, /canvas\.toBlob/);
  assert.match(pdf, /application\/pdf/);
  assert.match(pdf, /DCTDecode/);
  assert.match(pdf, /link\.download/);
  assert.match(audit, /BakryInventoryAuditPDF\?\.download/);
  assert.doesNotMatch(pdf + audit.slice(audit.indexOf('async exportPdf()')), /window\.print\(|window\.open\(/);
});

test('local showroom name is saved as a durable device preference and takes precedence over stale local business settings', () => {
  const prefs = read('js/core/local-preferences.js');
  const settings = read('js/modules/settings.js');
  assert.match(prefs, /local-branding-v1/);
  assert.match(prefs, /saveLocalPreference\(BRANDING_KEY/);
  assert.match(settings, /BakryLocalPreferences\?\.getBranding/);
  assert.match(settings, /BakryLocalPreferences\?\.setBranding/);
  assert.match(settings, /device-local preference is canonical/i);
});

test('local new tabs reuse the same local session and logout clears it across tabs', () => {
  const local = read('js/platform/local-session-coordinator.js');
  const auth = read('js/modules/auth.js');
  const login = read('js/modules/auth-login-controller.js');
  const bootstrap = read('js/platform/auth-state-bootstrap.js');
  const shared = read('js/platform/auth-session-coordinator.js');
  assert.match(local, /bakry_local_shared_session_v1/);
  assert.match(local, /window\.addEventListener\('storage'/);
  assert.match(auth, /BakryLocalSession\?\.read/);
  assert.match(login, /BakryLocalSession\?\.begin\?\.\(role\)/);
  assert.match(bootstrap, /bakry_local_shared_session_v1/);
  assert.match(shared, /localStorage\.removeItem\('bakry_local_shared_session_v1'\)/);
  assert.doesNotMatch(local, /bakry_tenant_token|refresh_token|Authorization/);
});

test('sale preflight requires serials and confirms repeated serials as separate sales before writes', () => {
  const sales = read('js/modules/sales.js');
  const preflight = sales.indexOf('Preflight: validate every required value');
  const firstCustomerWrite = sales.indexOf("MotoDB.add('customers'");
  const firstUnitWrite = sales.indexOf("MotoDB.add('units'");
  assert.ok(preflight >= 0 && firstCustomerWrite > preflight && firstUnitWrite > preflight);
  const preflightBlock = sales.slice(preflight, firstCustomerWrite);
  assert.match(preflightBlock, /preChassis/);
  assert.match(preflightBlock, /preMotor/);
  assert.match(preflightBlock, /matchingSerialUnits/);
  assert.match(preflightBlock, /تشابه الرقم وحده لا يعني أن عملية البيع مكررة/);
  assert.match(preflightBlock, /if \(!accepted\)/);
  assert.match(preflightBlock, /preUnit\.chassis/);
  assert.match(preflightBlock, /preUnit\.motor/);
  assert.match(preflightBlock, /scheduleError/);
});

test('installment guarantors are optional and support three independent records', () => {
  const html = read('index.html');
  const sales = read('js/modules/sales.js');
  const guarantors = read('js/modules/guarantors.js');
  const customers = read('js/modules/customers.js');
  assert.match(html, /btn-guar-count-0/);
  assert.match(html, /btn-guar-count-3/);
  for (const field of ['name','phone','nid','address','rel']) assert.match(html, new RegExp(`g3-${field}`));
  assert.match(sales, /guarantorsCount: 0/);
  assert.match(sales, /Math\.min\(3/);
  assert.match(sales, /g3_name/);
  assert.match(sales, /g3_phone/);
  assert.match(sales, /g3_nid/);
  assert.doesNotMatch(sales, /بيانات الضامن الأول إجبارية/);
  assert.match(guarantors, /\[1, 2, 3\]/);
  assert.match(customers, /\[1, 2, 3\]/);
});

test('motor-number search is supported in all linked inventory and sales sections', () => {
  assert.match(read('js/live-search.js'), /unit\.motor/);
  assert.match(read('js/modules/products.js'), /productMotors/);
  assert.match(read('js/modules/suppliers.js'), /supplierMotors/);
  assert.match(read('js/modules/sales.js'), /const motor = unit \? String\(unit\.motor/);
  assert.match(read('js/modules/installments.js'), /motorNo\.toLowerCase\(\)\.includes\(term\)/);
  assert.match(read('js/modules/guarantors.js'), /String\(row\.motor \|\| ''\)\.toLowerCase\(\)\.includes\(term\)/);
  assert.match(read('js/modules/customers.js'), /motorIndex\.get\(Number\(c\.id\)\)/);
});


test('local session coordinator shares a role with a new tab and clears it on logout', async () => {
  const vm = await import('node:vm');
  const source = read('js/platform/local-session-coordinator.js');
  const shared = new Map([['bakry_login_mode','local']]);
  const createTab = () => {
    const windowListeners = new Map();
    const session = new Map();
    const nodes = new Map([
      ['app-wrapper', { setAttribute() {} }],
      ['login-overlay', { style: {} }]
    ]);
    const document = {
      visibilityState: 'visible',
      documentElement: { classList: { contains: () => true, remove() {} }, removeAttribute() {} },
      addEventListener() {},
      getElementById: id => nodes.get(id) || null
    };
    const localStorage = {
      getItem: key => shared.has(key) ? shared.get(key) : null,
      setItem: (key,value) => shared.set(key,String(value)),
      removeItem: key => shared.delete(key)
    };
    const sessionStorage = {
      getItem: key => session.get(key) || null,
      setItem: (key,value) => session.set(key,String(value)),
      removeItem: key => session.delete(key)
    };
    const window = {
      CloudSync: { isActive: () => false },
      addEventListener: (name,fn) => windowListeners.set(name,fn),
      setInterval: () => 1,
      App: { switchUserRole() {} }
    };
    vm.runInNewContext(source, { window, document, localStorage, sessionStorage, Date, JSON, String, Set, console });
    return { window, sessionStorage, windowListeners, nodes, localStorage };
  };
  const first = createTab();
  const second = createTab();
  assert.equal(first.window.BakryLocalSession.begin('admin'), true);
  assert.equal(second.window.BakryLocalSession.read(), 'admin');
  const stored = shared.get('bakry_local_shared_session_v1');
  second.windowListeners.get('storage')({ key:'bakry_local_shared_session_v1', newValue:stored });
  assert.equal(second.sessionStorage.getItem('motomax_session'), 'admin');
  first.window.BakryLocalSession.clear();
  second.windowListeners.get('storage')({ key:'bakry_local_shared_session_v1', newValue:null });
  assert.equal(second.sessionStorage.getItem('motomax_session'), null);
  assert.equal(shared.has('bakry_local_shared_session_v1'), false);
});

test('local branding preference survives reload through the IndexedDB preference adapter', async () => {
  const vm = await import('node:vm');
  const values = new Map();
  const localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key,value) => values.set(key,String(value))
  };
  const prefs = new Map();
  const MotoDB = {
    async ensureReady() {},
    async getLocalPreference(key) { return prefs.get(key) || ''; },
    async saveLocalPreference(key,value) { prefs.set(key,String(value)); }
  };
  const window = {
    MotoDB,
    CloudSync: { isActive: () => false },
    BakryTenantStorage: { isTenantPartition: () => false }
  };
  vm.runInNewContext(read('js/core/local-preferences.js'), { window, localStorage, JSON, String, Boolean, Promise, Error, console });
  await window.BakryLocalPreferences.setBranding({ name:'معرض البكري - فرع المنيرة', phone:'0100' });
  const afterReload = await window.BakryLocalPreferences.getBranding();
  assert.equal(afterReload.name, 'معرض البكري - فرع المنيرة');
  assert.equal(afterReload.phone, '0100');
});

test('offline PDF renderer builds a PDF blob and triggers a download without print preview', async () => {
  const vm = await import('node:vm');
  const noop = () => {};
  const ctx = new Proxy({
    measureText: value => ({ width: String(value).length * 12 }),
    fillText: noop
  }, { get(target,key) { return key in target ? target[key] : noop; }, set(target,key,value) { target[key]=value; return true; } });
  const canvas = {
    width:0,height:0,
    getContext: () => ctx,
    toBlob: callback => callback(new Blob([new Uint8Array([255,216,255,217])], { type:'image/jpeg' }))
  };
  const anchors = [];
  const document = {
    createElement: tag => tag === 'canvas' ? Object.create(canvas) : ({
      style:{}, setAttribute:noop, click() { this.clicked = true; },
      remove:noop, set href(value) { this._href=value; }, set download(value) { this._download=value; }
    }),
    body: { appendChild: element => anchors.push(element) }
  };
  const window = {};
  const URLApi = { createObjectURL: () => 'blob:test-pdf', revokeObjectURL:noop };
  const context = {
    window, document, URL:URLApi, Blob, TextEncoder, Uint8Array, Map, Set, String, Number, Math, Date,
    requestAnimationFrame: callback => callback(), setTimeout:noop, console
  };
  vm.runInNewContext(read('js/modules/inventory-audit-pdf.js'), context);
  const report = {
    showroom:'معرض البكري', title:'تقرير الجرد الشامل', createdAt:'3/12/2026', branchFilter:'all',
    summary:{units:1,available:1,sold:0,stockCost:100,salesValue:0,customerReceivables:0,supplierOutstanding:0,treasuryNet:0},
    recordCounts:{'الوحدات':1},
    tables:{units:{title:'جرد الوحدات',columns:['كود الوحدة','رقم الموتور'],rows:[{'كود الوحدة':1,'رقم الموتور':'MT-001'}]}}
  };
  const result = await window.BakryInventoryAuditPDF.download(report, { textContent:'' });
  assert.equal(result.pages, 2);
  assert.ok(result.bytes > 100);
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].clicked, true);
  assert.match(anchors[0]._download, /\.pdf$/);
});
