import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Wrangler keeps the public APP_ORIGIN in its single deployment config', () => {
  const config = JSON.parse(read('independent-api-repository/wrangler.jsonc'));
  assert.equal(config.vars.APP_ORIGIN, 'https://bakry-erp.github.io');
  assert.equal(config.name, 'bakry-erp-api');
  assert.ok(config.hyperdrive.some(binding => binding.binding === 'HYPERDRIVE'));
  assert.ok(config.r2_buckets.some(binding => binding.binding === 'BAKRY_BACKUPS'));
});

test('date parser accepts D/M/YYYY and rejects impossible calendar dates', () => {
  class FakeInput {}
  Object.defineProperty(FakeInput.prototype, 'value', {
    configurable: true,
    get() { return this._value || ''; },
    set(value) { this._value = String(value ?? ''); }
  });
  const window = {};
  const document = { readyState: 'complete', querySelectorAll: () => [], documentElement: null };
  const source = read('js/ui/date-fields.js');
  vm.runInNewContext(source, {
    HTMLInputElement: FakeInput,
    window,
    document,
    Date,
    Number,
    String,
    Object,
    Array,
    Math,
    RegExp,
    setTimeout: () => 1,
    clearTimeout: () => {},
    MutationObserver: undefined
  });
  const dates = window.BakryDateFields;
  assert.equal(dates.parseDate('20/2/2026'), '2026-02-20');
  assert.equal(dates.parseDate('5/3/2026'), '2026-03-05');
  assert.equal(dates.parseDate('29/2/2026'), '');
  assert.equal(dates.parseDate('29/2/2028'), '2028-02-29');
  assert.equal(dates.parseDate('2026-12-01'), '2026-12-01');
  assert.equal(dates.toDmy('2026-03-05'), '5/3/2026');
  assert.equal(dates.formatDate('2026-12-01'), '1/12/2026');
  assert.equal(dates.formatDate('2026-12-01T23:30:00.000Z'), '1/12/2026');
  assert.equal(dates.formatDate(''), '-');
});

test('date controls observe late-created date inputs and installment editor explicitly installs them', () => {
  assert.match(read('js/ui/date-fields.js'), /new MutationObserver/);
  assert.match(read('js/modules/sales.js'), /BakryDateFields\?\.installAll\(table\)/);
});

test('custom installment redistribution preserves locked rows and matches total to the piastre', () => {
  const window = {};
  vm.runInNewContext(read('js/core/installment-engine.js'), {
    window, Number, Math, Date, String, Array, Object, Error, JSON
  });
  const engine = window.BakryInstallmentEngine;
  const input = [
    { amount: 1000, dueDate: '2026-12-05', locked: true },
    { amount: 500, dueDate: '2027-01-05', locked: true },
    { amount: 0, dueDate: '2027-02-05', locked: false },
    { amount: 0, dueDate: '2027-03-05', locked: false }
  ];
  const result = engine.redistributeKeepingLocked(3000, input, '2026-12-05');
  assert.deepEqual(Array.from(result.schedule.slice(0, 2), row => row.amount), [1000, 500]);
  assert.deepEqual(Array.from(result.schedule.slice(2), row => row.amount), [750, 750]);
  assert.equal(result.schedule.reduce((sum, row) => sum + engine.toMinor(row.amount), 0), 300000);
  assert.equal(result.schedule[0].dueDate, '2026-12-05');
  assert.equal(result.schedule[2].dueDate, '2027-02-05');
  assert.throws(() => engine.redistributeKeepingLocked(1200, input, '2026-12-05'), /أكبر من المديونية/);
});

test('installment date validation rejects impossible dates and retains month-end safety', () => {
  const window = {};
  vm.runInNewContext(read('js/core/installment-engine.js'), {
    window, Number, Math, Date, String, Array, Object, Error, JSON
  });
  const engine = window.BakryInstallmentEngine;
  assert.throws(() => engine.custom([{ amount: 100, dueDate: '2026-02-29' }], 100), /تاريخ استحقاق غير صحيح/);
  assert.equal(engine.addMonths('2027-01-31', 1), '2027-02-28');
});
