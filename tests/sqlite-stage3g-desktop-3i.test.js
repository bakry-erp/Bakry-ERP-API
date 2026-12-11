import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  writeStage3GProbeRecord,
  readStage3GProbeRecord,
  STAGE3G_DATABASE,
  STAGE3G_OWNER_KEY,
  STAGE3G_OWNER_MARKER
} from '../../js/data/sqlite-stage3g-probe-records.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

class FakeProbeDb {
  constructor() { this.tableExists = false; this.rows = new Map(); }
  exec({ sql, bind = [], resultRows = [] }) {
    if (/CREATE TABLE IF NOT EXISTS bakry_stage3g_diagnostic_records/i.test(sql)) {
      this.tableExists = true;
      return;
    }
    if (/INSERT INTO bakry_stage3g_diagnostic_records/i.test(sql)) {
      this.tableExists = true;
      const [recordKey, marker, pageInstance, release, writtenAt] = bind;
      this.rows.set(recordKey, { record_key: recordKey, marker, page_instance: pageInstance, release, written_at: writtenAt });
      return;
    }
    if (/SELECT name FROM sqlite_master/i.test(sql)) {
      if (this.tableExists) resultRows.push({ name: 'bakry_stage3g_diagnostic_records' });
      return;
    }
    if (/SELECT record_key, marker, page_instance, release, written_at FROM bakry_stage3g_diagnostic_records/i.test(sql)) {
      const row = this.rows.get(bind[0]);
      if (row) resultRows.push({ ...row });
      return;
    }
    throw new Error(`Unexpected SQL in fake DB: ${sql}`);
  }
}

test('Stage 3G writes and reads an owner marker from a dedicated probe-only table', () => {
  const db = new FakeProbeDb();
  const saved = writeStage3GProbeRecord(db, STAGE3G_DATABASE, {
    recordKey: STAGE3G_OWNER_KEY,
    marker: STAGE3G_OWNER_MARKER,
    pageInstance: 'tab-one-instance-123',
    release: 'V9.3.91'
  });
  assert.equal(saved.written, true);
  const readBack = readStage3GProbeRecord(db, STAGE3G_DATABASE, STAGE3G_OWNER_KEY);
  assert.equal(readBack.tableExists, true);
  assert.equal(readBack.record.pageInstance, 'tab-one-instance-123');
  assert.equal(readBack.businessDataTouched, false);
  assert.equal(readBack.liveWritesEnabled, false);
});

test('Stage 3G marker writes are refused for every database other than the isolated probe', () => {
  const db = new FakeProbeDb();
  assert.throws(() => writeStage3GProbeRecord(db, 'bakry.sqlite', {
    recordKey: STAGE3G_OWNER_KEY,
    marker: STAGE3G_OWNER_MARKER,
    pageInstance: 'tab-one-instance-123',
    release: 'V9.3.91'
  }), { name: 'SecurityError' });
});

test('Stage 3G missing-table diagnostics do not create a table during the read step', () => {
  const db = new FakeProbeDb();
  const result = readStage3GProbeRecord(db, STAGE3G_DATABASE, STAGE3G_OWNER_KEY);
  assert.equal(result.tableExists, false);
  assert.equal(result.record, null);
  assert.equal(db.tableExists, false);
});

test('Stage 3G second-tab path reads the owner row rather than a customer-store test row', () => {
  const page = read('js/data/sqlite-diagnostics-page.js');
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(page, /stage3g-write-record/);
  assert.match(page, /stage3g-read-record/);
  assert.match(page, /OWNER_MARKER/);
  assert.match(page, /ownerRecord\.pageInstance !== PAGE_INSTANCE/);
  assert.match(worker, /writeStage3GProbeRecord/);
  assert.match(worker, /readStage3GProbeRecord/);
  assert.match(worker, /STAGE3G_DATABASE/);
});

test('Stage 3I desktop test captures a non-mutating device and capability report', async () => {
  const storage = new Map();
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value))
  };
  const windowObject = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040 },
    matchMedia: query => ({ matches: query === '(pointer: fine)' || query === '(hover: hover)' })
  };
  const navigatorObject = {
    platform: 'Win32', userAgent: 'Mozilla/5.0 Windows NT 10.0 Win64 x64 Chrome/140.0',
    userAgentData: {
      platform: 'Windows', mobile: false, brands: [{ brand: 'Chromium', version: '140' }],
      async getHighEntropyValues() { return { architecture: 'x86', bitness: '64', platformVersion: '10.0', uaFullVersion: '140.0.0.0' }; }
    },
    maxTouchPoints: 0, hardwareConcurrency: 8, deviceMemory: 16,
    storage: { getDirectory() {}, async persisted() { return true; }, async estimate() { return { usage: 1024, quota: 100000 }; } },
    serviceWorker: { controller: {} }, onLine: true, locks: { request() {} }
  };
  const context = {
    window: windowObject, navigator: navigatorObject, localStorage,
    globalThis: { isSecureContext: true }, WebAssembly: { instantiate() {} }, Worker: function Worker() {},
    Date, Object, Boolean, String, Number, JSON, Promise
  };
  vm.runInNewContext(read('js/data/sqlite-desktop-surface-diagnostics.js'), context);
  const report = await windowObject.BakrySQLiteDesktopSurfaceDiagnostics.recordCurrentSurface();
  assert.equal(report.classification, 'likely-desktop');
  assert.equal(report.capabilities.opfs, true);
  assert.equal(report.capabilities.webLocks, true);
  assert.equal(report.businessDataTouched, false);
  assert.equal(report.sqliteOpened, false);
  assert.equal(JSON.parse(storage.get('bakry_erp_stage3i_desktop_surface_v1')).release, 'V9.3.91');
});

test('V9.3.63 diagnostics clearly separate Stage 3H and real desktop Stage 3I', () => {
  const html = read('sqlite-test.html');
  const page = read('js/data/sqlite-diagnostics-page.js');
  const roadmap = read('Bakry_ERP_V9_3_64_PHASE_CONTINUATION_AND_ROADMAP_AR.md');
  assert.match(html, /اختبار الكمبيوتر الحقيقي/);
  assert.match(html, /sqlite-desktop-surface-diagnostics\.js\?v=9\.3\.91/);
  assert.match(page, /stage3iDesktopEnvironment/);
  assert.match(page, /runDesktopSuite/);
  assert.match(roadmap, /Stage 3I/);
});
