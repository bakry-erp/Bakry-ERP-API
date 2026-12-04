import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('V9.3.47 adds an isolated outgoing-record store and upgrades IndexedDB without deleting existing stores', () => {
  const core=read('js/data/moto-db-core.js'), facade=read('js/db.js'), cloud=read('js/cloud-sync.js');
  assert.match(core,/version:\s*8/);
  assert.match(core,/stores:\s*\[[^\]]*outgoing_records/);
  assert.match(facade,/outgoing_records/);
  assert.match(cloud,/const STORES = \[[^\]]*outgoing_records/);
  assert.match(read('independent-api-repository/server.js'),/outgoing_records/);
  assert.match(read('independent-api-repository/migrations/20261203_add_outgoing_records.sql'),/ADD CONSTRAINT app_records_store_name_check/);
  assert.doesNotMatch(read('independent-api-repository/migrations/20261203_add_outgoing_records.sql'),/DELETE FROM|TRUNCATE|DROP TABLE/i);
});

test('local branding is hydrated after selecting the local partition and before opening the restored route', () => {
  const auth=read('js/modules/auth.js'), login=read('js/modules/auth-login-controller.js');
  assert.ok(auth.indexOf('MotoDB.selectLocalPartition()') < auth.indexOf('App.Settings.loadSharedBranchConfiguration()'));
  assert.match(auth,/App\.Settings\.applyBrandingToUI\(\)/);
  assert.match(login,/App\.Settings\.loadSharedBranchConfiguration\(\)/);
});

test('audit page handles legacy activity fields and null records without unsafe string calls', () => {
  const audit=read('js/modules/audit.js');
  assert.match(audit,/row\?\.activity/);
  assert.match(audit,/String\(row\?\.action/);
  assert.match(audit,/pageSize:\s*40/);
  assert.match(audit,/تعذر تحميل سجل العمليات/);
});

test('all high-volume directory and report tables render no more than 40 rows per page', () => {
  const customers=read('js/modules/customers.js'),guarantors=read('js/modules/guarantors.js'),suppliers=read('js/modules/suppliers.js');
  const products=read('js/modules/products.js'),sales=read('js/modules/sales.js'),installments=read('js/modules/installments.js');
  const defaults=read('js/modules/defaults.js'),accounting=read('js/modules/accounting.js'),traffic=read('js/modules/traffic.js');
  assert.match(customers,/pageSize:\s*40/);
  assert.match(guarantors,/pageSize:\s*40/);
  assert.match(suppliers,/pageSize:\s*40/);
  assert.match(products,/modelsPageSize:\s*40/); assert.match(products,/unitsPageSize:\s*40/);
  assert.match(sales,/salesLogPageSize:\s*40/);
  assert.match(installments,/plansPageSize:\s*40/);
  assert.match(installments,/listPageSize:\s*40/);
  assert.match(defaults,/pageSize:\s*40/);
  assert.match(accounting,/pageSize:\s*40/);
  assert.match(traffic,/Math\.min\(start \+ 40/);
});

test('outgoing register is searchable by name, national ID, license, chassis and motor with 40-row pagination', () => {
  const html=read('index.html'), module=read('js/modules/outgoing-register.js'), nav=read('js/core/app-navigation.js');
  for(const id of ['outgoing-register-page','outgoing-name','outgoing-nid','outgoing-trader','outgoing-license','outgoing-chassis','outgoing-motor','outgoing-number','outgoing-date','outgoing-authority']) assert.ok(html.includes(`id="${id}"`),id);
  assert.match(module,/searchableFields\s*=\s*\[[^\]]*'name'[^\]]*'nid'[^\]]*'trader'[^\]]*'licenseNumber'[^\]]*'chassis'[^\]]*'motor'/);
  assert.match(module,/pageSize:\s*40/);
  assert.match(nav,/case 'outgoing-register'/);
});

test('six-month audit derives its list from the first installment date and excludes any paid schedule', () => {
  const html=read('index.html'), module=read('js/modules/six-month-audit.js'), nav=read('js/core/app-navigation.js');
  assert.ok(html.includes('id="six-month-audit-page"'));
  assert.match(module,/addMonths\(today,-6\)/);
  assert.match(module,/schedule\.some\(paid\)/);
  assert.match(module,/downloadTableReport/);
  assert.match(module,/exportExcel\(\)/); assert.match(module,/exportWord\(\)/);
  assert.match(module,/pageSize:\s*40/);
  assert.match(nav,/case 'six-month-audit'/);
});

test('inventory audit exposes a validated date range and records it in exported summaries', () => {
  const html=read('index.html'), module=read('js/modules/inventory-audit.js');
  assert.ok(html.includes('id="inventory-audit-date-from"'));
  assert.ok(html.includes('id="inventory-audit-date-to"'));
  assert.match(module,/setDateRange\(\)/);
  assert.match(module,/this\.dateFrom/); assert.match(module,/this\.dateTo/);
  assert.match(module,/فترة الجرد/);
});

test('V9.3.47 cache includes all new pages and offline assets', () => {
  const sw=read('sw.js');
  assert.match(sw,/bakry-erp-local-v81/);
  for(const file of ['bakry-v947-performance.css','outgoing-register.js','outgoing-register.css','six-month-audit.js','audit.js']) assert.ok(sw.includes(file),file);
});
