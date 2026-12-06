import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../js/sync/sync-merge-engine.js', import.meta.url), 'utf8');
function engine() {
  const context = { window: {} };
  vm.runInNewContext(source, context);
  return context.window.BakrySyncMergeEngine;
}

test('three-way merge safely combines edits to different ordinary fields', () => {
  const result = engine().mergeThreeWay({
    base: { name: 'A', phone: '111', address: 'Old' },
    local: { name: 'A', phone: '222', address: 'Old' },
    remote: { name: 'A', phone: '111', address: 'New' }
  });
  assert.equal(result.safe, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.merged)), { name: 'A', phone: '222', address: 'New' });
  assert.deepEqual(Array.from(result.conflicts), []);
});

test('different edits to the same field are marked for review, never silently overwritten', () => {
  const result = engine().mergeThreeWay({ base: { name: 'A' }, local: { name: 'Local' }, remote: { name: 'Cloud' } });
  assert.equal(result.safe, false);
  assert.equal(result.merged, null);
  assert.deepEqual(Array.from(result.conflicts), ['name']);
});

test('identical concurrent edits are idempotently compatible', () => {
  const result = engine().mergeThreeWay({ base: { name: 'A' }, local: { name: 'B' }, remote: { name: 'B' } });
  assert.equal(result.safe, true);
  assert.equal(result.merged.name, 'B');
});

test('independently modified arrays are not guessed or concatenated', () => {
  const result = engine().mergeThreeWay({ base: { items: [1] }, local: { items: [1, 2] }, remote: { items: [1, 3] } });
  assert.equal(result.safe, false);
  assert.deepEqual(Array.from(result.conflicts), ['items']);
});

test('record identity changes are not auto-merged', () => {
  const result = engine().mergeThreeWay({
    base: { id: 1, _cloudUuid: 'same' },
    local: { id: 2, _cloudUuid: 'same' },
    remote: { id: 1, _cloudUuid: 'same' }
  });
  assert.equal(result.safe, false);
  assert.deepEqual(Array.from(result.conflicts), ['id']);
});
