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

test('tenant authentication and session-critical files are byte-identical to V9.3.43 baseline', () => {
  const expected = {
    'js/modules/auth.js':'fd0a7fc4179b5959bb2978f3182fca64e838b269ffcc628317079fc49e49c213',
    'js/modules/auth-login-controller.js':'f0c870413cd7018a63cb2a2f065fd353e98530c676178d908a290bf98cf2aec3',
    'js/platform/auth-session-coordinator.js':'fd3f76564d634c7fbdd192ef12b5e80de750c5b992438c721a1282a6126ff8a3',
    'js/platform/auth-state-bootstrap.js':'3e14925889b4e1c7ba1d67ad22e38675a28fa8566bbf7aed109ef01d01a2c8e5',
    'js/data/moto-db-records.js':'342178bd60af5c3ab902deefcea2058cf29a78b5a4d57d36acad8b230953f0a8',
    'independent-api-repository/auth-token.js':'27dc47ab22bdc8804a715296d66861a05c2d62fe05cd5a9ee230f5e2ad34aca7',
    'independent-api-repository/tenant-auth-schema.js':'07e39d1190055d0ea52f35f210fef2ae18f12807ab7344da6d6fb2747ed6bfa6',
    'independent-api-repository/cloudflare-worker.js':'8278cc0d93925bcdb573b2de5ec21a644003a1226e04ce9679b4f80a86235d74'
  };
  for (const [file, hash] of Object.entries(expected)) assert.equal(sha(file), hash, `${file} changed from the V9.3.43 login-safe baseline`);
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
