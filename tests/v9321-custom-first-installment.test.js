import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadEngine() {
  const window = {};
  vm.runInNewContext(read('js/core/installment-engine.js'), { window, Number, Math, Date, String, Array, Object, Error, JSON });
  return window.BakryInstallmentEngine;
}

test('custom-only first installment drives the later installments and leaves the exact remainder to the last', () => {
  const engine = loadEngine();
  const base = engine.byMonths(56000, 23, '2026-12-20').schedule.map(row => ({ ...row, locked: false }));
  const result = engine.customFromFirstInstallment(56000, base, 2500, '2026-12-20');
  assert.equal(result.schedule.length, 23);
  assert.equal(result.schedule[0].amount, 2500);
  assert.ok(result.schedule.slice(1, 22).every(row => row.amount === 2500));
  assert.equal(result.schedule[22].amount, 1000);
  assert.equal(result.total, 56000);
  assert.equal(result.schedule.reduce((sum, row) => sum + engine.toMinor(row.amount), 0), 5600000);
  assert.equal(result.schedule[0].locked, true);
});

test('custom first payment rejects a non-positive final installment and preserves additional locked rows', () => {
  const engine = loadEngine();
  const schedule = engine.byMonths(10000, 4, '2026-12-20').schedule.map(row => ({ ...row, locked: false }));
  assert.throws(() => engine.customFromFirstInstallment(10000, schedule, 4000, '2026-12-20'), /القسط الأخير صفرًا أو بالسالب/);
  schedule[2].locked = true;
  schedule[2].amount = 1500;
  const result = engine.customFromFirstInstallment(10000, schedule, 2000, '2026-12-20');
  assert.equal(result.schedule[0].amount, 2000);
  assert.equal(result.schedule[2].amount, 1500);
  assert.equal(result.schedule.reduce((sum, row) => sum + engine.toMinor(row.amount), 0), 1000000);
});

test('normal and reverse calculation modes remain independent from custom first-payment behavior', () => {
  const engine = loadEngine();
  const normal = engine.byMonths(56000, 23, '2026-12-20');
  const reverse = engine.byMonthly(56000, 2500, '2026-12-20');
  assert.equal(normal.schedule[0].amount, 2434.78);
  assert.equal(normal.total, 56000);
  assert.equal(reverse.months, 23);
  assert.equal(reverse.last, 1000);
});


test('custom rebalance keeps first amount for unlocked rows and leaves exact remainder last', () => {
  const engine = loadEngine();
  const base = engine.byMonths(56000, 23, '2026-12-20').schedule.map(row => ({ ...row, locked: false }));
  const initialized = engine.customFromFirstInstallment(56000, base, 2500, '2026-12-20').schedule;
  initialized[4].locked = true;
  initialized[4].amount = 3000;
  const result = engine.redistributeCustomKeepingLocked(56000, initialized, '2026-12-20');
  assert.equal(result.schedule[0].amount, 2500);
  assert.equal(result.schedule[4].amount, 3000);
  assert.ok(result.schedule.filter((row, index) => index > 0 && index < 22 && !row.locked).every(row => row.amount === 2500));
  assert.equal(result.schedule.at(-1).amount, 500);
  assert.equal(result.total, 56000);
});
