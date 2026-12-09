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

test('V9.3.44 comprehensive audit page is routed only to authorized admin/accounting roles', () => {
  const html = read('index.html');
  const nav = read('js/core/app-navigation.js');
  const permissions = read('js/core/app-permissions.js');
  const module = read('js/modules/inventory-audit.js');
  assert.match(html, /data-tab="inventory-audit"/);
  assert.match(html, /id="inventory-audit-page"/);
  assert.match(html, /onclick="App\.InventoryAudit\.exportExcel\(\)"/);
  assert.match(html, /onclick="App\.InventoryAudit\.exportWord\(\)"/);
  assert.match(html, /onclick="App\.InventoryAudit\.exportPdf\(\)"/);
  assert.match(html, /data-inventory-section="guarantors"/);
  assert.match(html, /data-inventory-section="collectionNotes"/);
  assert.match(html, /data-inventory-section="activity"/);
  assert.match(html, /data-inventory-section="traffic"/);
  assert.match(nav, /case 'inventory-audit':[\s\S]*?await this\.InventoryAudit\.render\(\)/);
  assert.match(nav, /admin: \[[^\]]*'inventory-audit'/);
  assert.match(nav, /accounting: \[[^\]]*'inventory-audit'/);
  assert.match(permissions, /admin: \[[^\]]*'inventory-audit'/);
  assert.match(permissions, /accounting: \[[^\]]*'inventory-audit'/);
  assert.doesNotMatch(permissions, /sales: \[[^\]]*'inventory-audit'/);
  assert.doesNotMatch(permissions, /viewer: \[[^\]]*'inventory-audit'/);
  assert.match(module, /MotoDB\.getSnapshot\(this\._stores\)/);
  assert.match(module, /XLSX\.utils\.book_new\(\)/);
  assert.match(module, /wb\.Workbook\.Views = \[\{ RTL: true \}\]/);
  assert.match(module, /XLSX\.utils\.aoa_to_sheet\(matrix\)/);
  assert.match(module, /application\/msword/);
  assert.doesNotMatch(module, /window\.open\(/, 'PDF export must stay inside the current document');
  assert.doesNotMatch(module, /MotoDB\.(?:add|update|delete)\(/, 'the inventory report must stay read-only');
});

test('V9.3.44 branded context menu exposes exactly four SVG actions', () => {
  const source = read('js/ui/context-menu.js');
  const css = read('css/bakry-v943-enhancements.css');
  const keys = [...source.matchAll(/key:'([^']+)'/g)].map(match => match[1]);
  assert.deepEqual(keys, ['new-tab', 'copy', 'paste', 'clear']);
  assert.equal((source.match(/<svg viewBox=/g) || []).length, 4);
  assert.match(source, /closest\?\.\('#app-wrapper, \.modal-overlay'\)/);
  assert.match(source, /navigator\.clipboard\?\.readText/);
  assert.match(source, /dispatchEvent\(new Event\('input'/);
  assert.match(css, /\.bakry-context-menu/);
  assert.match(css, /border-top:3px solid #d8b65a/);
});

test('installment collection refreshes the existing UI after confirmed local save without navigation or reload', () => {
  const source = read('js/modules/installments.js');
  const helperStart = source.indexOf('async _refreshInstallmentBackground');
  const helperEnd = source.indexOf('_setPaymentButtonBusy:', helperStart);
  const helper = source.slice(helperStart, helperEnd);
  assert.match(source, /await MotoDB\.applyInstallmentPaymentBatch\(/);
  assert.match(source, /await this\._refreshInstallmentBackground\(inst\.saleId\)/);
  assert.match(helper, /MotoDB\.getById\('sales', id\)/);
  assert.match(helper, /MotoDB\.getAllByIndex\('installments', 'bySaleId', id\)/);
  assert.match(helper, /data-plan-paid-count/);
  assert.match(helper, /viewerIsOpen/);
  assert.doesNotMatch(helper, /location\.reload|switchTab\(/);
  assert.match(source, /data-sale-id/);
  assert.match(source, /onclick="App\.Installments\.openPayWizard\(\$\{i\.id\}\)"/);
});

test('white-theme readability boost is limited to light theme and keeps icon font selectors excluded', () => {
  const css = read('css/bakry-v943-enhancements.css');
  assert.match(css, /html\[data-theme="light"\]/);
  assert.match(css, /:is\(#app-wrapper,\.modal-overlay\)/);
  assert.match(css, /font-weight:600/);
  assert.match(css, /font-weight:800/);
  assert.match(css, /:not\(i\):not\(svg\)/);
  assert.doesNotMatch(css, /^html\[data-theme="dark"\]/m);
});

test('local multi-tab session continuity does not alter cloud token storage', () => {
  const auth = read('js/modules/auth.js');
  const login = read('js/modules/auth-login-controller.js');
  const bootstrap = read('js/platform/auth-state-bootstrap.js');
  const shared = read('js/platform/local-session-coordinator.js');
  const cloudToken = read('independent-api-repository/auth-token.js');
  assert.match(auth, /BakryLocalSession\?\.read/);
  assert.match(auth, /BakryLocalSession\?\.write/);
  assert.match(login, /BakryLocalSession\?\.write\?\.\(role\)/);
  assert.match(bootstrap, /bakry_local_shared_session_v1/);
  assert.match(shared, /mode !== 'cloud'/);
  assert.doesNotMatch(shared, /refresh_token|bakry_tenant_token|Authorization/);
  assert.match(cloudToken, /export function signToken/);
  assert.match(cloudToken, /export function verifyToken/);
});

test('inventory audit calculates stock, receivables and treasury totals from a read-only snapshot', async () => {
  const vm = await import('node:vm');
  const context = { App:{}, BRANCHES:['الفرع الرئيسي','فرع طنطا'], BRANDING:{name:'معرض البكري'}, Date, Map, Set, Number, String, Math };
  vm.runInNewContext(read('js/modules/inventory-audit.js'), context, { filename:'inventory-audit.js' });
  const audit = context.App.InventoryAudit;
  const report = await audit._buildReport({
    products:[{id:1,code:'P1',brand:'موديل تجريبي',year:2026,cc:'150',supplierId:1,price:50000}],
    units:[
      {id:11,productId:1,branch:'الفرع الرئيسي',chassis:'CH-001',motor:'M-001',cost:30000,status:'متاح',supplierId:1},
      {id:12,productId:1,branch:'فرع طنطا',chassis:'CH-002',motor:'M-002',cost:31000,status:'مباع',supplierId:1}
    ],
    suppliers:[{id:1,name:'مورد تجريبي',code:'S1'}],
    customers:[{id:1,name:'عميل تجريبي',code:'C1'}],
    guarantors:[{id:1,name:'ضامن'}],
    sales:[{id:101,invoiceNo:'INV-101',customerId:1,unitId:12,type:'installment',salePrice:55000,downpayment:10000,remainingAmount:45000,branch:'فرع طنطا',g1_name:'ضامن تجريبي',g1_rel:'شقيق',traffic_letter_status:'received',traffic_letter_date:'2026-12-02',traffic_letter_notes:'تم التسليم'}],
    installments:[{id:201,saleId:101,customerId:1,installmentNumber:1,amount:5000,paidAmount:1000,status:'partial',dueDate:'2026-12-01'}],
    transactions:[{id:301,type:'قبض',amount:10000},{id:302,type:'صرف',amount:3000}],
    supplier_dues:[{id:401,supplierId:1,totalAmount:9000,paidAmount:2000,invoiceNo:'SUP-1'}],
    branches:[],defaults:[],traffic:[],notifications:[],collection_notes:[{id:501,saleId:101,date:'2026-12-01',user:'accounting',note:'وعد بالسداد'}],audit_logs:[{id:601,timestamp:'2026-12-01 10:00',user:'admin',action:'تحصيل',details:'اختبار'}]
  });
  assert.equal(report.showroom,'معرض البكري');
  assert.equal(report.summary.units,2);
  assert.equal(report.summary.available,1);
  assert.equal(report.summary.sold,1);
  assert.equal(report.summary.stockCost,30000);
  assert.equal(report.summary.customerReceivables,45000);
  assert.equal(report.summary.supplierOutstanding,7000);
  assert.equal(report.summary.treasuryNet,7000);
  assert.equal(report.tables.units.rows[1]['رقم الشاسيه'],'CH-002');
  assert.equal(report.tables.guarantors.rows[0]['اسم الضامن'],'ضامن تجريبي');
  assert.equal(report.tables.collectionNotes.rows[0]['الملاحظة'],'وعد بالسداد');
  assert.equal(report.tables.activity.rows[0]['العملية'],'تحصيل');
  assert.equal(report.tables.traffic.rows[0]['حالة خطاب المرور'],'تم الاستلام');
  audit.branchFilter='الفرع الرئيسي';
  const branchReport=await audit._buildReport({
    products:[{id:1,brand:'موديل'}],units:[{id:1,productId:1,branch:'الفرع الرئيسي',status:'متاح',cost:10},{id:2,productId:1,branch:'فرع طنطا',status:'متاح',cost:20}],
    suppliers:[],customers:[],guarantors:[],sales:[],installments:[],transactions:[],supplier_dues:[],branches:[],defaults:[],traffic:[],notifications:[],collection_notes:[],audit_logs:[]
  });
  assert.equal(branchReport.summary.units,1);
  assert.equal(branchReport.summary.stockCost,10);
});
