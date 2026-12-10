import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'js/core/installment-engine.js'), 'utf8');
const window = {};
vm.runInNewContext(source, { window, Number, Math, Date, String, Array, Object, Error, JSON });
const engine = window.BakryInstallmentEngine;

test('monthly amount to months keeps 47,000 exact: 18 x 2,500 + 2,000 = 19 payments', () => {
  const result = engine.byMonthly(47000, 2500, '2026-12-05');
  assert.equal(result.months, 19);
  assert.equal(result.schedule.length, 19);
  assert.equal(result.schedule.slice(0,18).every(row => row.amount === 2500), true);
  assert.equal(result.schedule[18].amount, 2000);
  assert.equal(result.schedule.reduce((sum,row)=>sum+engine.toMinor(row.amount),0),4700000);
});

test('months to amount uses exact piastres and the final installment absorbs the remainder', () => {
  const result = engine.byMonths(47000, 19, '2026-12-05');
  assert.equal(result.months, 19);
  assert.equal(result.schedule.length, 19);
  assert.equal(result.schedule.reduce((sum,row)=>sum+engine.toMinor(row.amount),0),4700000);
  assert.equal(result.schedule[18].amount, 2473.76);
  assert.equal(result.schedule[0].amount, 2473.68);
});

test('the 13th and 16th installment balance examples are correct', () => {
  const schedule = engine.byMonthly(47000, 2500, '2026-12-05').schedule;
  const after13 = schedule.map((row,index)=>({...row,status:index<13?'paid':'pending',paidAmount:index<13?row.amount:0}));
  const after16 = schedule.map((row,index)=>({...row,status:index<16?'paid':'pending',paidAmount:index<16?row.amount:0}));
  assert.equal(engine.fromMinor(engine.outstanding(after13)),14500);
  assert.equal(engine.fromMinor(engine.outstanding(after16)),7000);
  const final = schedule.map(row=>({...row,status:'paid',paidAmount:row.amount}));
  assert.equal(engine.fromMinor(engine.outstanding(final)),0);
});

test('partial payment keeps the unpaid amount and does not mark installment fully paid', () => {
  const row = { amount:2500, paidAmount:1000, status:'partial' };
  assert.equal(engine.fromMinor(engine.outstanding([row])),1500);
  assert.equal(engine.fromMinor(engine.paidFromRows([row])),1000);
});

test('custom schedules reject totals that do not exactly equal the remaining debt', () => {
  const valid = engine.custom([
    {amount:1000,dueDate:'2026-12-05'},
    {amount:1500,dueDate:'2027-01-05'}
  ],2500);
  assert.equal(valid.total,2500);
  assert.throws(() => engine.custom([
    {amount:1000,dueDate:'2026-12-05'},
    {amount:1499.99,dueDate:'2027-01-05'}
  ],2500), /لا يساوي المديونية/);
});

test('money rounding and month-end dates are deterministic', () => {
  assert.equal(engine.roundMoney(0.1 + 0.2),0.3);
  assert.equal(engine.addMonths('2027-01-31',1),'2027-02-28');
});

test('audit detects stored remaining balance mismatch without mutating the invoice', () => {
  const sale = {id:7,remainingAmount:1500};
  const rows = [{id:1,amount:2500,paidAmount:1000,status:'partial'}];
  const result = engine.audit(sale,rows,[]);
  assert.equal(result.computedOutstanding,1500);
  assert.equal(result.valid,true);
  const bad = engine.audit({...sale,remainingAmount:2000},rows,[]);
  assert.equal(bad.outstandingMismatch,true);
  assert.equal(sale.remainingAmount,1500);
});


test('locked installments are preserved while only unlocked installments are redistributed', () => {
  const rows = [
    { amount: 1000, dueDate: '2026-12-05', locked: true },
    { amount: 500, dueDate: '2027-01-05', locked: true },
    { amount: 0, dueDate: '2027-02-05', locked: false },
    { amount: 0, dueDate: '2027-03-05', locked: false }
  ];
  const result = engine.redistributeKeepingLocked(3000, rows, '2026-12-05');
  assert.deepEqual(Array.from(result.schedule.slice(0, 2), row => row.amount), [1000, 500]);
  assert.deepEqual(Array.from(result.schedule.slice(2), row => row.amount), [750, 750]);
  assert.throws(() => engine.redistributeKeepingLocked(1200, rows, '2026-12-05'), /أكبر من المديونية/);
});

test('installment schedule rejects impossible calendar dates', () => {
  assert.throws(() => engine.custom([{ amount: 100, dueDate: '2026-02-29' }], 100), /تاريخ استحقاق غير صحيح/);
});
