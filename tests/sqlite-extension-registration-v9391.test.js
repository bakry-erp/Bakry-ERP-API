import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadSdk({ failPage = false } = {}) {
  const pages = [];
  const window = {};
  window.BakrySQLitePageBindings = {
    list: () => pages.map(({ key, title, pageId, modules }) => ({ key, title, pageId, modules })),
    registerPage(definition) {
      if (failPage) throw new Error('synthetic page registration failure');
      if (pages.some(item => item.key === definition.key || item.pageId === definition.pageId)) throw new Error('duplicate page');
      const page = Object.freeze({ ...definition });
      pages.push(page);
      return page;
    },
    unregisterPage(key) {
      const index = pages.findIndex(item => item.key === key);
      if (index < 0) return false;
      pages.splice(index, 1);
      return true;
    }
  };
  const context = vm.createContext({ window, console, Object, Array, Set, Map, Number, String, TypeError, Error, RangeError, RegExp });
  for (const file of [
    'js/data/sqlite-domain-schema-catalog.js',
    'js/data/sqlite-repository-contracts.js',
    'js/data/sqlite-module-registry.js',
    'js/data/sqlite-business-module-catalog.js',
    'js/data/sqlite-extension-registration.js'
  ]) vm.runInContext(read(file), context, { filename: file });
  return { window, pages };
}

function feature(overrides = {}) {
  return {
    schema: {
      moduleId: 'maintenance-orders',
      migrationKey: 'maintenance-orders-v5',
      schemaVersion: 5,
      stores: ['maintenance_orders'],
      relationships: []
    },
    module: {
      id: 'maintenance-orders', title: 'أوامر الصيانة', kind: 'entity',
      stores: ['maintenance_orders'], primaryStore: 'maintenance_orders',
      dependencies: ['units'], schemaVersion: 5
    },
    page: {
      key: 'maintenance-orders', title: 'أوامر الصيانة', pageId: 'maintenance-orders-page',
      component: 'MaintenanceOrders', modules: ['maintenance-orders']
    },
    ...overrides
  };
}

test('SQLite extension SDK registers a new feature, schema, repository and page additively', () => {
  const { window, pages } = loadSdk();
  const salesBefore = window.BakrySQLiteModuleRegistry.get('sales');
  const result = window.BakrySQLiteFeatureRegistration.registerFeature(feature());

  assert.equal(result.id, 'maintenance-orders');
  assert.equal(result.status, 'pending-migration');
  assert.equal(result.readyForLiveData, false);
  assert.equal(window.BakrySQLiteModuleRegistry.has('maintenance-orders'), true);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.getStore('maintenance_orders').status, 'pending-migration');
  assert.equal(pages.length, 1);
  assert.equal(window.BakrySQLiteModuleRegistry.get('sales'), salesBefore);
  assert.equal(window.BakrySQLiteFeatureRegistration.writesEnabled, false);
});

test('SQLite extension SDK rejects duplicate/invalid definitions without changing the registry', () => {
  const { window, pages } = loadSdk();
  const sdk = window.BakrySQLiteFeatureRegistration;
  const before = window.BakrySQLiteModuleRegistry.size;
  assert.throws(() => sdk.registerFeature(feature({ module: { ...feature().module, dependencies: ['missing-domain'] } })), /اعتمادية غير مسجلة/);
  assert.throws(() => sdk.registerFeature(feature({ schema: { ...feature().schema, schemaVersion: 4 } })), /أكبر من 4/);
  assert.equal(window.BakrySQLiteModuleRegistry.size, before);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.hasStore('maintenance_orders'), false);
  assert.equal(pages.length, 0);
});

test('SQLite extension SDK rolls schema and module registration back when page binding fails', () => {
  const { window, pages } = loadSdk({ failPage: true });
  const before = window.BakrySQLiteModuleRegistry.size;
  assert.throws(() => window.BakrySQLiteFeatureRegistration.registerFeature(feature()), /synthetic page registration failure/);
  assert.equal(window.BakrySQLiteModuleRegistry.size, before);
  assert.equal(window.BakrySQLiteModuleRegistry.has('maintenance-orders'), false);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.hasStore('maintenance_orders'), false);
  assert.equal(window.BakrySQLiteDomainSchemaCatalog.getExtension('maintenance-orders'), null);
  assert.equal(pages.length, 0);
});

test('R2 local-first worker keeps strict official SQLite runtime integrity pins', () => {
  const worker = read('js/data/sqlite-db.dedicated-worker.js');
  assert.match(worker, /LOCAL_PACKAGE_BASE/);
  assert.match(worker, /sqlite3-bundler-friendly\.mjs/);
  assert.match(worker, /sqlite3\.wasm/);
  assert.match(worker, /gitBlobSha1/);
  assert.match(worker, /3\.54\.1-build1/);
  assert.match(worker, /bakry_sqlite_runtime/);
});
