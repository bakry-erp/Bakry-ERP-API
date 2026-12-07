import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'js/ui/date-fields.js'), 'utf8');
function loadDateTools() {
  class FakeInput {}
  Object.defineProperty(FakeInput.prototype, 'value', { configurable: true, get() { return this._value || ''; }, set(v) { this._value = String(v ?? ''); } });
  const window = {};
  const document = { readyState: 'complete', querySelectorAll: () => [], documentElement: null };
  vm.runInNewContext(source, { HTMLInputElement: FakeInput, window, document, Date, Number, String, Object, Array, Math, RegExp, setTimeout: () => 1, clearTimeout: () => {}, MutationObserver: undefined });
  return window.BakryDateFields;
}

test('date entry adds the first and second separators for two-digit day and one-digit month', () => {
  const dates = loadDateTools();
  assert.equal(dates.formatTyped('20'), '20/');
  assert.equal(dates.formatTyped('202'), '20/2/');
  assert.equal(dates.formatTyped('2022026'), '20/2/2026');
  assert.equal(dates.formatTyped('2012026'), '20/1/2026');
});

test('date entry supports one-digit day, two-digit month, and Arabic digits', () => {
  const dates = loadDateTools();
  assert.equal(dates.formatTyped('532026'), '5/3/2026');
  assert.equal(dates.formatTyped('5122026'), '5/12/2026');
  assert.equal(dates.parseDate('٢٠/٢/٢٠٢٦'), '2026-02-20');
  assert.equal(dates.parseDate('29/2/2026'), '');
  assert.equal(dates.parseDate('29/2/2028'), '2028-02-29');
});

test('timestamps and old ISO dates display by calendar date without UTC day shifting', () => {
  const dates = loadDateTools();
  assert.equal(dates.formatDate('2026-12-01T23:30:00.000Z'), '1/12/2026');
  assert.equal(dates.formatDate('2026-03-05'), '5/3/2026');
});
