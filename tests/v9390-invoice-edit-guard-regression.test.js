import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('V9.3.90 invoice edits are not blocked by the historical readonly Stage 5C audit', () => {
  const source = read('js/modules/sales.js');
  const match = source.match(/saveEditSale: async function\(e\) \{([\s\S]*?)\n        \}\n    \};/);
  assert.ok(match, 'saveEditSale method must exist');
  const body = match[1];
  assert.doesNotMatch(body, /assertStage5CComplete/);
  assert.match(body, /Stage 5C is a historical read-only legacy-data audit/);
  assert.match(body, /MotoDB\.applyDataConsistencyBatch/);
  assert.match(body, /MotoDB\.applyInstallmentScheduleChange/);
  assert.match(body, /لم يتم تعديل أي بيانات/);
});

test('Stage 5C audit remains available as a readonly diagnostic, not a save gate', () => {
  const consistency = read('js/data/global-data-consistency.js');
  const audit = read('js/data/sqlite-stage5c-legacy-audit.js');
  assert.match(consistency, /assertStage5CComplete,/);
  assert.match(audit, /readonly/);
  assert.match(audit, /sourceDatabaseMutated: false|businessDataMutated: false/);
});

test('V9.3.90 release and ERP service-worker cache point to the invoice-edit fix', () => {
  assert.match(read('js/core/app-release.js'), /RELEASE_VERSION = 'V9\.3\.90'/);
  assert.match(read('index.html'), /js\/modules\/sales\.js\?v=9\.3\.90/);
  assert.match(read('index.html'), /js\/core\/app-release\.js\?v=9\.3\.90/);
  assert.match(read('sw.js'), /bakry-erp-local-v9390-r1/);
  assert.match(read('sw.js'), /js\/modules\/sales\.js\?v=9\.3\.90/);
});
