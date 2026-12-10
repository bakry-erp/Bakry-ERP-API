import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

class FakeDirectory {
  constructor(name, permission = 'granted') {
    this.kind = 'directory';
    this.name = name;
    this.permission = permission;
    this.files = new Map();
    this.directories = new Map();
    this.corruptWrites = false;
  }
  async queryPermission() { return this.permission; }
  async requestPermission() { this.permission = 'granted'; return this.permission; }
  async getDirectoryHandle(name) {
    if (!this.directories.has(name)) this.directories.set(name, new FakeDirectory(name, this.permission));
    return this.directories.get(name);
  }
  async getFileHandle(name) {
    const owner = this;
    return {
      async createWritable() {
        let content = new Blob([]);
        return {
          async write(blob) { content = blob instanceof Blob ? blob : new Blob([blob]); },
          async close() { owner.files.set(name, owner.corruptWrites ? new Blob([await content.text(), 'CORRUPT']) : content); }
        };
      },
      async getFile() {
        const value = owner.files.get(name) || new Uint8Array();
        const blob = value instanceof Blob ? value : new Blob([value]);
        return { async text() { return blob.text(); }, async arrayBuffer() { return blob.arrayBuffer(); }, get size() { return blob.size; } };
      }
    };
  }
  async removeEntry(name) { this.files.delete(name); }
  async *entries() { for (const name of this.files.keys()) yield [name, { kind: 'file' }]; }
}

function bootManager({ savedHandle = null, rootHandle = null, permission = 'granted' } = {}) {
  const capabilityStore = new Map(savedHandle ? [['backup-directory-v1', savedHandle]] : []);
  const local = new Map();
  let pickerCalls = 0;
  const window = {
    CloudSync: { isActive: () => false },
    BakryTenantStorage: { isTenantPartition: () => false },
    MotoDB: {
      dbName: 'bakry_erp_local',
      async ensureReady() {},
      async getBackupDirectoryHandle() { return null; },
      async clearBackupDirectoryHandle() {}
    },
    BakryLocalCapabilities: {
      async get(key) { return capabilityStore.get(key) || null; },
      async put(key, value) { capabilityStore.set(key, value); return true; },
      async remove(key) { capabilityStore.delete(key); return true; }
    },
    BakryLocalPreferences: { async requestPersistentStorage() { return { supported: true, persisted: true }; } },
    showDirectoryPicker: async () => { pickerCalls += 1; return rootHandle || new FakeDirectory('root', permission); }
  };
  const context = {
    window,
    navigator: { storage: { persist: async () => true } },
    localStorage: {
      getItem(key) { return local.get(key) ?? null; },
      setItem(key, value) { local.set(key, String(value)); },
      removeItem(key) { local.delete(key); }
    },
    location: { origin: 'https://bakry-erp.github.io' },
    Date, String, Boolean, Error, Promise, Object, JSON, Map, Set, Blob, console
  };
  window.window = window;
  window.navigator = context.navigator;
  vm.runInNewContext(read('js/backup/backup-directory-manager.js'), context, { filename: 'backup-directory-manager.js' });
  return { api: window.BakryBackupDirectory, window, local, getStored: () => capabilityStore.get('backup-directory-v1') || null, pickerCalls: () => pickerCalls, capabilityStore };
}

test('backup-directory manager persists the selected directory handle and restores its displayed identity', async () => {
  const rootHandle = new FakeDirectory('اختيار المستخدم');
  const appFolder = await rootHandle.getDirectoryHandle('معرض البكري - Bakry ERP');
  const backupFolder = await appFolder.getDirectoryHandle('النسخ الاحتياطية');
  const first = bootManager({ rootHandle });
  const selected = await first.api.choose('معرض البكري - Bakry ERP');
  assert.equal(selected.selected, true);
  assert.equal(selected.name, 'النسخ الاحتياطية');
  assert.equal(first.getStored().kind, 'directory');
  assert.equal(first.local.has('bakry_backup_directory_info_v1'), true);

  // A new page runtime reads the same IndexedDB handle after reload.
  const reloaded = bootManager({ savedHandle: first.getStored() });
  const restored = await reloaded.api.getStatus();
  assert.equal(restored.selected, true);
  assert.equal(restored.name, 'النسخ الاحتياطية');
  assert.equal(restored.permission, 'granted');
  assert.equal(backupFolder.kind, 'directory');
  assert.equal(reloaded.pickerCalls(), 0, 'reload restores the previously selected handle without asking to pick the folder again');
});

test('a saved handle with a renewed permission prompt remains selected and can be reauthorized', async () => {
  const folder = new FakeDirectory('النسخ الاحتياطية', 'prompt');
  const app = bootManager({ savedHandle: folder });
  const before = await app.api.getStatus();
  assert.equal(before.selected, true);
  assert.equal(before.permission, 'prompt');
  const after = await app.api.reconnectPermission();
  assert.equal(after.selected, true);
  assert.equal(after.permission, 'granted');
});

test('verified writes remove older matching backups only after the new file is read back correctly', async () => {
  const folder = new FakeDirectory('النسخ الاحتياطية');
  folder.files.set('Bakry_ERP_Auto_old.json', '{"old":true}');
  const app = bootManager({ savedHandle: folder });
  const blob = new Blob(['{"complete":true}'], { type: 'application/json' });
  const result = await app.api.writeVerified(blob, 'Bakry_ERP_Auto_new.json', { prunePrefix: 'Bakry_ERP_Auto_' });
  assert.equal(result.saved, true);
  assert.deepEqual([...folder.files.keys()], ['Bakry_ERP_Auto_new.json']);
});

test('failed verification does not delete the previous good backup', async () => {
  const folder = new FakeDirectory('النسخ الاحتياطية');
  folder.files.set('Bakry_ERP_Auto_old.json', '{"old":true}');
  folder.corruptWrites = true;
  const app = bootManager({ savedHandle: folder });
  const blob = new Blob(['{"complete":true}'], { type: 'application/json' });
  await assert.rejects(app.api.writeVerified(blob, 'Bakry_ERP_Auto_new.json', { prunePrefix: 'Bakry_ERP_Auto_' }));
  assert.equal(folder.files.has('Bakry_ERP_Auto_old.json'), true);
  assert.equal(folder.files.has('Bakry_ERP_Auto_new.json'), false);
});

test('the duplicate manual-backup button is removed and the established database export button remains the single manual export path', () => {
  const html = read('index.html');
  const settings = read('js/modules/settings.js');
  assert.match(html, /onclick="App\.Settings\.exportDatabase\(\)"[^>]*>[\s\S]*?تصدير قاعدة البيانات بالكامل/);
  assert.doesNotMatch(html, /backup-directory-manual|createManualJsonBackup/);
  assert.doesNotMatch(settings, /createManualJsonBackup/);
  assert.match(settings, /exportDatabase: async function\(\)[\s\S]*?await MotoDB\.ensureReady\(\)/);
  assert.match(settings, /_saveBackupToChosenDirectory\(backupBlob, filename, true, false\)/);
  assert.match(settings, /downloadLocalBackup: async function\(\) \{[\s\S]*?return this\.exportDatabase\(\)/);
});

test('settings render refreshes persisted folder status and exposes explicit permission renewal', () => {
  const html = read('index.html');
  const settings = read('js/modules/settings.js');
  const sw = read('sw.js');
  assert.match(settings, /await this\.refreshBackupDirectoryStatus\(\);[\s\S]*?runAutomaticBackups/);
  assert.match(settings, /reconnectBackupDirectoryPermission/);
  assert.match(html, /id="backup-directory-reconnect"/);
  assert.match(html, /js\/backup\/backup-directory-manager\.js\?v=9\.3\.95-r33/);
  assert.match(html, /js\/platform\/local-capability-store\.js\?v=9\.3\.95-r33/);
  assert.match(sw, /bakry-erp-local-v9395-r33/);
  assert.match(sw, /backup-directory-manager\.js\?v=9\.3\.95-r33/);
});

test('automatic backups never request a permission prompt in a background task', () => {
  const manager = read('js/backup/backup-directory-manager.js');
  const settings = read('js/modules/settings.js');
  assert.match(settings, /requestPermission: false/);
  assert.match(manager, /getPermission\(handle, Boolean\(options\.requestPermission\)\)/);
  assert.match(settings, /skipExternalSave/);
});


test('verified backup writer preserves and compares binary SQLite bytes', async () => {
  const folder = new FakeDirectory('النسخ الاحتياطية');
  const app = bootManager({ savedHandle: folder });
  const bytes = new Uint8Array([83, 81, 76, 105, 116, 101, 0, 255, 1, 2, 3]);
  const blob = new Blob([bytes], { type: 'application/vnd.sqlite3' });
  const result = await app.api.writeVerified(blob, 'Bakry_ERP_SQLite_Manual_test.sqlite');
  assert.equal(result.saved, true);
  const saved = new Uint8Array(await (await folder.getFileHandle('Bakry_ERP_SQLite_Manual_test.sqlite')).getFile().then(file => file.arrayBuffer()));
  assert.deepEqual([...saved], [...bytes]);
});
