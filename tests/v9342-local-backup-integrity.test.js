import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';

const source = fs.readFileSync(new URL('../../js/backup/local-backup-engine.js', import.meta.url), 'utf8');
function createHarness({ corrupt = false } = {}) {
  const snapshots = [{ id: 1, created_at: '2026-12-01T00:00:00.000Z', snapshot: { format: 'legacy' } }];
  const metas = new Map();
  let nextId = 2;
  let pruneCalls = 0;
  const MotoDB = {
    stores: ['customers', 'sales'],
    async ensureReady() { return true; },
    async getSnapshot(names) { return Object.fromEntries(names.map(name => [name, name === 'customers' ? [{ id: 1, name: 'Client' }] : [{ id: 9, total: 100 }]])); },
    async getOutbox() { return [{ operation_uuid: 'safe-op', store_name: 'sales', action: 'put' }]; },
    async addBackupSnapshot(snapshot) {
      const id = nextId++;
      const stored = structuredClone(snapshot);
      if (corrupt) stored.integrity.sha256 = '0'.repeat(64);
      snapshots.push({ id, created_at: new Date().toISOString(), snapshot: stored });
      return id;
    },
    async getBackupSnapshots() { return structuredClone(snapshots); },
    async pruneBackupSnapshots(keep) {
      pruneCalls++;
      snapshots.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || Number(b.id) - Number(a.id));
      snapshots.splice(keep);
      return 1;
    },
    async putMeta(key, value) { metas.set(key, value); }
  };
  const context = { window: {}, MotoDB, crypto: webcrypto, TextEncoder, Date, Object, Array, Number, String, Set, Map, Math, JSON, Error, globalThis: null };
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return { engine: context.window.BakryLocalBackupEngine, snapshots, metas, get pruneCalls() { return pruneCalls; } };
}

test('local backup writes and verifies a complete snapshot before pruning older copies', async () => {
  const harness = createHarness();
  const result = await harness.engine.createVerifiedSnapshot({ tenant: { id: 'tenant-id', slug: 'bakry-test' }, now: new Date('2026-12-03T00:00:00.000Z') });
  assert.equal(result.verification.ok, true);
  assert.equal(result.snapshot.format_version, 2);
  assert.deepEqual(Object.keys(result.snapshot.stores).sort(), ['customers', 'sales']);
  assert.equal(result.snapshot.integrity.counts.pending_operations, 1);
  assert.equal(harness.pruneCalls, 1);
  assert.equal(harness.snapshots.length, 1);
  assert.equal(harness.metas.has('bakry_local_backup_last_at'), true);
});

test('corrupt new local backup is rejected and previous backup is retained', async () => {
  const harness = createHarness({ corrupt: true });
  await assert.rejects(() => harness.engine.createVerifiedSnapshot(), /فشل التحقق من النسخة الجديدة/);
  assert.equal(harness.pruneCalls, 0);
  assert.equal(harness.snapshots.length, 2);
  assert.equal(harness.snapshots.some(row => row.id === 1), true);
  assert.equal(harness.metas.has('bakry_local_backup_last_at'), false);
});

test('backup verification rejects malformed snapshots', async () => {
  const harness = createHarness();
  const result = await harness.engine.verifySnapshot({ format: 'wrong', stores: {}, pending_cloud_operations: [] });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid_snapshot_shape');
});
