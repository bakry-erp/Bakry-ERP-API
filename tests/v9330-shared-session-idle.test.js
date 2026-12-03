import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const html = read('index.html');
const sw = read('sw.js');
const auth = read('js/modules/auth.js');
const cloud = read('js/cloud-sync.js');
const server = read('independent-api-repository/server.js');
const coordinator = read('js/platform/auth-session-coordinator.js');

test('V9.3.30 loads and precaches the shared same-origin auth coordinator before auth modules', () => {
  assert.ok(html.includes('js/platform/auth-session-coordinator.js?v=9.3.30'));
  assert.ok(html.includes('js/cloud-sync.js?v=9.3.38'));
  assert.ok(html.includes('js/platform/auth-state-bootstrap.js?v=9.3.30'));
  assert.ok(sw.includes('./js/platform/auth-session-coordinator.js?v=9.3.30'));
  assert.ok(sw.includes('./js/cloud-sync.js?v=9.3.38'));
  assert.ok(sw.includes('./js/platform/auth-state-bootstrap.js?v=9.3.30'));
  assert.ok(html.indexOf('js/cloud-sync.js') < html.indexOf('js/platform/auth-session-coordinator.js'));
  assert.ok(html.indexOf('js/platform/auth-session-coordinator.js') < html.indexOf('js/modules/auth.js'));
  assert.match(sw, /bakry-erp-local-v66/);
});

test('new same-origin tab restores from tenant-scoped IndexedDB without copying refresh tokens to localStorage', () => {
  assert.match(cloud, /async restoreSharedSession\(\)/);
  assert.match(cloud, /MotoDB\.selectTenantPartition\(tenantId,null\)/);
  assert.match(cloud, /cloud_shared_session_v1/);
  assert.match(cloud, /cloud_refresh_token/);
  assert.doesNotMatch(cloud, /localStorage\.setItem\(['"]bakry_(?:tenant_token|refresh_token)/);
  assert.match(auth, /CloudSync\.restoreSharedSession\(\)/);
  assert.match(auth, /BakryAuthSessionCoordinator\?\.start\(\)/);
});

test('refresh-token rotation is serialized across tabs using Web Locks with an IndexedDB fallback', () => {
  assert.match(cloud, /navigator\.locks\?\.request/);
  assert.match(cloud, /cloud_auth_refresh_lock/);
  assert.match(cloud, /withAuthRefreshLock\(async \(\) =>/);
});

test('one-hour inactivity is shared across tabs and PWA, while background polling is not counted as activity', () => {
  assert.match(coordinator, /60 \* 60 \* 1000/);
  assert.match(coordinator, /BroadcastChannel/);
  assert.match(coordinator, /addEventListener\('storage'/);
  assert.match(coordinator, /pointerdown.*keydown.*touchstart/s);
  assert.match(coordinator, /tenant-activity/);
  assert.match(coordinator, /tenant-logout/);
  assert.match(coordinator, /lastActivityAt/);
});

test('server creates signed refresh-session identity and enforces its 60-minute idle clock', async () => {
  const sessionSchemaMigration = read('database/neon/006_v9_3_41_auth_schema_finalize.sql');
  assert.match(sessionSchemaMigration, /last_activity_at TIMESTAMPTZ/);
  assert.match(sessionSchemaMigration, /ALTER COLUMN last_activity_at SET NOT NULL/);
  assert.match(server, /sessionId\s*\}/);
  assert.match(server, /auth_session_last_activity_at/);
  assert.match(server, /tenant_idle_timeout/);
  assert.match(server, /\(payload\.sessionId \|\| payload\.deviceId\).*auth_session_id/s);
  assert.match(server, /\(payload\.sessionId \|\| payload\.deviceId\).*auth_session_last_activity_at/s);
  assert.match(server, /app\.post\('\/api\/auth\/tenant-activity', requireTenant/);
  assert.match(server, /app\.post\('\/api\/auth\/tenant-logout', requireTenant/);
  assert.match(server, /SET revoked_at=COALESCE\(revoked_at,now\(\)\)/);
});


test('pre-V9.3.30 signed sessions are mapped to the same device refresh-session idle clock', () => {
  assert.match(server, /\$4::uuid IS NULL AND \$3::uuid IS NOT NULL AND rs\.device_id=\$3::uuid/);
  assert.match(server, /sessionId: row\.auth_session_id \|\| payload\.sessionId \|\| null/);
  assert.match(server, /tenant_refresh_sessions rs/);
  assert.match(server, /await ensureTenantRefreshSessionsSchema\(\)/);
});


test('runtime: activity and logout propagate between two same-origin tabs', async () => {
  const shared = new Map([
    ['bakry_cloud_session_tenant_id', '11111111-1111-4111-8111-111111111111'],
    ['bakry_cloud_last_activity_v1', String(Date.now())]
  ]);
  const channels = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.onmessage = null; this.closed = false; channels.push(this); }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name && !peer.closed && typeof peer.onmessage === 'function') {
          peer.onmessage({ data });
        }
      }
    }
    close() { this.closed = true; }
  }
  const createTab = () => {
    const windowListeners = new Map();
    const documentListeners = new Map();
    const store = {
      getItem: key => shared.has(key) ? shared.get(key) : null,
      setItem: (key, value) => shared.set(key, String(value)),
      removeItem: key => shared.delete(key)
    };
    const documentElement = {
      classList: { remove() {}, add() {} },
      removeAttribute() {}
    };
    const nodes = new Map([
      ['app-wrapper', { setAttribute() {} }],
      ['login-overlay', { style: {} }],
      ['login-hint', { style: {}, textContent: '' }]
    ]);
    const doc = {
      visibilityState: 'visible',
      documentElement,
      addEventListener: (name, fn) => documentListeners.set(name, fn),
      removeEventListener: name => documentListeners.delete(name),
      getElementById: id => nodes.get(id) || null
    };
    const win = {
      CloudSync: { isActive: () => true, stop() {}, async request() { return { ok: true }; } },
      addEventListener: (name, fn) => windowListeners.set(name, fn),
      removeEventListener: name => windowListeners.delete(name)
    };
    const moto = {
      async putMeta() {}, async getMeta() { return null; }, async deleteMeta() {}
    };
    const context = {
      window: win, document: doc, localStorage: store, sessionStorage: { removeItem() {} },
      navigator: { onLine: true }, MotoDB: moto, BroadcastChannel: FakeBroadcastChannel,
      Date, Math, Number, String, Boolean, Promise, console,
      setInterval: () => 1, clearInterval() {}, setTimeout: fn => { fn(); return 1; }, clearTimeout() {}
    };
    vm.runInNewContext(coordinator, context, { filename: 'auth-session-coordinator.js' });
    return { coordinator: win.BakryAuthSessionCoordinator, windowListeners, nodes };
  };
  const tabA = createTab();
  const tabB = createTab();
  tabA.coordinator.start();
  tabB.coordinator.start();
  const activityHandler = tabA.windowListeners.get('pointerdown');
  assert.equal(typeof activityHandler, 'function');
  activityHandler();
  assert.equal(tabB.coordinator.lastActivityAt, tabA.coordinator.lastActivityAt);
  await tabA.coordinator.logoutSharedSession();
  assert.equal(tabA.coordinator.expired, true);
  assert.equal(tabB.coordinator.expired, true);
});

test('runtime: one-hour inactivity expires all coordinated tabs', async () => {
  const shared = new Map([
    ['bakry_cloud_session_tenant_id', '22222222-2222-4222-8222-222222222222'],
    ['bakry_cloud_last_activity_v1', String(Date.now() - 3600001)]
  ]);
  const channels = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.onmessage = null; this.closed = false; channels.push(this); }
    postMessage(data) {
      for (const peer of channels) if (peer !== this && peer.name === this.name && !peer.closed) peer.onmessage?.({ data });
    }
    close() { this.closed = true; }
  }
  const createTab = () => {
    const winListeners = new Map();
    const doc = { visibilityState: 'visible', documentElement: { classList: { remove() {} }, removeAttribute() {} }, addEventListener() {}, removeEventListener() {}, getElementById() { return null; } };
    const win = { CloudSync: { isActive: () => true, stop() {} }, addEventListener: (n, fn) => winListeners.set(n, fn), removeEventListener() {} };
    const context = {
      window: win, document: doc,
      localStorage: { getItem: k => shared.get(k) ?? null, setItem: (k,v) => shared.set(k,String(v)), removeItem: k => shared.delete(k) },
      sessionStorage: { removeItem() {} }, navigator: { onLine: true },
      MotoDB: { async putMeta() {}, async getMeta() { return null; }, async deleteMeta() {} },
      BroadcastChannel: FakeBroadcastChannel, Date, Math, Number, String, Boolean, Promise, console,
      setInterval: () => 1, clearInterval() {}, setTimeout: fn => { fn(); return 1; }, clearTimeout() {}
    };
    vm.runInNewContext(coordinator, context, { filename: 'auth-session-coordinator.js' });
    return win.BakryAuthSessionCoordinator;
  };
  const a = createTab();
  const b = createTab();
  a.start(); b.start();
  const stale = Date.now() - 3600001;
  shared.set('bakry_cloud_last_activity_v1', String(stale));
  a.lastActivityAt = stale;
  b.lastActivityAt = stale;
  await a.checkIdle();
  assert.equal(a.expired, true);
  assert.equal(b.expired, true);
});
