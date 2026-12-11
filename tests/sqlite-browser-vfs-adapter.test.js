import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSQLiteBrowserVfsAdapter,
  listSQLiteStorageBackends,
  SQLITE_VFS_PROFILE_FILE
} from '../../js/data/sqlite-browser-vfs-adapter.js';

function makeStorage() {
  const contents = new Map();
  const root = {
    async getFileHandle(name, options = {}) {
      if (!contents.has(name) && !options.create) {
        const error = new Error('Not found'); error.name = 'NotFoundError'; throw error;
      }
      if (!contents.has(name)) contents.set(name, '');
      return {
        async getFile() {
          const snapshot = contents.get(name);
          return { async text() { return snapshot; } };
        },
        async createWritable() {
          let draft = '';
          return {
            async write(value) { draft = String(value); },
            async close() { contents.set(name, draft); },
            async abort() {}
          };
        }
      };
    }
  };
  return { contents, async getDirectory() { return root; } };
}

function createDbClass(label, behavior, calls) {
  return class MockDb {
    constructor(filename, flags) {
      calls.push({ label, filename, flags });
      const outcome = behavior?.();
      if (outcome instanceof Error) throw outcome;
      this.label = label;
      this.closed = false;
    }
    close() { this.closed = true; }
  };
}

test('storage backend list is ordered by the intended compatibility preference', () => {
  const calls = [];
  const pool = { OpfsSAHPoolDb: createDbClass('sahpool', null, calls) };
  const module = { oo1: {
    OpfsWlDb: createDbClass('opfs-wl', null, calls),
    OpfsDb: createDbClass('opfs', null, calls)
  } };
  assert.deepEqual(listSQLiteStorageBackends(module, pool), ['opfs-sahpool', 'opfs-wl', 'opfs']);
});

test('adapter falls back after CANTOPEN and pins the first backend that opens successfully', async () => {
  const storage = makeStorage();
  const calls = [];
  const pool = { OpfsSAHPoolDb: createDbClass('sahpool', () => new Error('SQLITE_CANTOPEN: result code 14'), calls) };
  const opfsWlClass = createDbClass('opfs-wl', null, calls);
  const module = { oo1: { OpfsWlDb: opfsWlClass } };
  const adapter = createSQLiteBrowserVfsAdapter(module, pool, storage);
  const first = await adapter.openDatabase('bakry_erp_stage_b5_core_probe.sqlite', { allowFirstUseFallback: true });
  assert.equal(first.backend, 'opfs-wl');
  assert.equal(first.fallbackUsed, true);
  assert.deepEqual(first.attempts.map(item => [item.backend, item.opened]), [
    ['opfs-sahpool', false], ['opfs-wl', true]
  ]);
  assert.equal(storage.contents.has(SQLITE_VFS_PROFILE_FILE), true);

  const laterCalls = [];
  const secondAdapter = createSQLiteBrowserVfsAdapter({ oo1: {
    OpfsWlDb: createDbClass('opfs-wl-reused', null, laterCalls),
    OpfsDb: createDbClass('opfs', null, laterCalls)
  } }, { OpfsSAHPoolDb: createDbClass('sahpool-now-works', null, laterCalls) }, storage);
  const second = await secondAdapter.openDatabase('bakry_erp_clean_local_v1.sqlite');
  assert.equal(second.backend, 'opfs-wl');
  assert.equal(second.profileLocked, true);
  assert.deepEqual(laterCalls.map(call => call.label), ['opfs-wl-reused']);
});

test('profile-locked backend failure never silently opens a different physical SQLite store', async () => {
  const storage = makeStorage();
  const calls = [];
  const initial = createSQLiteBrowserVfsAdapter({ oo1: {
    OpfsWlDb: createDbClass('opfs-wl', null, calls)
  } }, null, storage);
  await initial.openDatabase('bakry_erp_stage_b5_core_probe.sqlite');

  const fallbackCalls = [];
  const adapter = createSQLiteBrowserVfsAdapter({ oo1: {
    OpfsWlDb: createDbClass('opfs-wl-fails', () => new Error('cannot open'), fallbackCalls),
    OpfsDb: createDbClass('opfs-would-open', null, fallbackCalls)
  } }, { OpfsSAHPoolDb: createDbClass('sahpool-would-open', null, fallbackCalls) }, storage);
  await assert.rejects(
    () => adapter.openDatabase('bakry_erp_clean_local_v1.sqlite'),
    error => error.details?.profileLocked === true && /لم نبدّل المحرك تلقائيًا/.test(error.message)
  );
  assert.deepEqual(fallbackCalls.map(call => call.label), ['opfs-wl-fails']);
});

test('adapter stops safely when no durable OPFS backend is available', async () => {
  const adapter = createSQLiteBrowserVfsAdapter({ oo1: {} }, null, makeStorage());
  await assert.rejects(
    () => adapter.openDatabase('bakry_erp_stage_b5_core_probe.sqlite'),
    error => error.details?.availableBackends?.length === 0
  );
});

test('SAH-pool receives its documented single absolute filename argument', async () => {
  const calls = [];
  const storage = makeStorage();
  const adapter = createSQLiteBrowserVfsAdapter({ oo1: {} }, {
    OpfsSAHPoolDb: createDbClass('sahpool', null, calls)
  }, storage);
  const opened = await adapter.openDatabase('bakry_erp_stage_b5_core_probe.sqlite');
  assert.equal(opened.backend, 'opfs-sahpool');
  assert.deepEqual(calls, [{ label: 'sahpool', filename: '/bakry_erp_stage_b5_core_probe.sqlite', flags: undefined }]);
});

test('profile write failure never falls through to another physical database backend', async () => {
  const storage = {
    async getDirectory() {
      return {
        async getFileHandle(name, options = {}) {
          if (!options.create) { const error = new Error('Not found'); error.name = 'NotFoundError'; throw error; }
          return { async createWritable() { throw new Error('profile storage denied'); } };
        }
      };
    }
  };
  const calls = [];
  const adapter = createSQLiteBrowserVfsAdapter({ oo1: {
    OpfsWlDb: createDbClass('opfs-wl', null, calls),
    OpfsDb: createDbClass('opfs', null, calls)
  } }, null, storage);
  await assert.rejects(
    () => adapter.openDatabase('bakry_erp_stage_b5_core_probe.sqlite'),
    error => error.details?.selectedBackend === 'opfs-wl' && /تعذر حفظ اختيار محرك التخزين/.test(error.message)
  );
  assert.deepEqual(calls.map(call => call.label), ['opfs-wl']);
});


test('unprofiled non-probe databases do not silently switch physical VFS stores', async () => {
  const storage = makeStorage();
  const calls = [];
  const adapter = createSQLiteBrowserVfsAdapter({ oo1: {
    OpfsWlDb: createDbClass('opfs-wl', () => new Error('SQLITE_CANTOPEN'), calls),
    OpfsDb: createDbClass('opfs', null, calls)
  } }, null, storage);
  await assert.rejects(
    () => adapter.openDatabase('bakry_erp_clean_local_v1.sqlite'),
    error => error.details?.fallbackSuppressed === true && /لم نستخدم محركًا مؤقتًا أو نفتح قاعدة بديلة/.test(error.message)
  );
  assert.deepEqual(calls.map(call => call.label), ['opfs-wl']);
});


test('transient error retries the same selected OPFS VFS before deciding whether to stop', async () => {
  const storage = makeStorage();
  const calls = [];
  let attempts = 0;
  const transientClass = createDbClass('opfs-wl-transient', () => {
    attempts += 1;
    if (attempts === 1) { const error = new Error('filesystem waking'); error.name = 'UnknownError'; return error; }
    return null;
  }, calls);
  const adapter = createSQLiteBrowserVfsAdapter({ oo1: { OpfsWlDb: transientClass } }, null, storage);
  const opened = await adapter.openDatabase('bakry_erp_stage_b5_core_probe.sqlite');
  assert.equal(opened.backend, 'opfs-wl');
  assert.deepEqual(calls.map(call => call.label), ['opfs-wl-transient', 'opfs-wl-transient']);
  assert.deepEqual(opened.attempts.map(item => [item.backend, item.attempt, item.opened]), [
    ['opfs-wl', 1, false], ['opfs-wl', 2, true]
  ]);
});
