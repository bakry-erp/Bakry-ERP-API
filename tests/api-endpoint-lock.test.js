import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'js/core/api-config.js'), 'utf8');
const primary = 'https://bakry-erp-api.cinajone222.workers.dev';

function run(saved = {}) {
  const values = new Map(Object.entries(saved));
  const localStorage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); }
  };
  const window = {};
  vm.runInNewContext(source, { window, localStorage, URL, Set, String });
  return { api: window.BakryApiConfig, values };
}

test('Render and obsolete external API addresses are migrated to the single Cloudflare Worker', () => {
  const { api, values } = run({
    bakry_api_base_url: 'https://bakry-erp.onrender.com',
    bakry_owner_api_base: 'https://api.cinajone222.workers.dev'
  });
  assert.equal(api.getTenantApiBase(), primary);
  assert.equal(api.getOwnerApiBase(), primary);
  assert.equal(values.get('bakry_api_base_url'), primary);
  assert.equal(values.get('bakry_owner_api_base'), primary);
});

test('an arbitrary saved external endpoint is never used for production API calls', () => {
  const { api, values } = run({ bakry_api_base_url: 'https://old-api.example.net' });
  assert.equal(api.getTenantApiBase(), primary);
  assert.equal(values.get('bakry_api_base_url'), primary);
});

test('explicit localhost development endpoints remain available and tenant/owner share the same policy', () => {
  const { api } = run({ bakry_api_base_url: 'http://localhost:8787/api', bakry_owner_api_base: 'http://127.0.0.1:8787' });
  assert.equal(api.getTenantApiBase(), 'http://localhost:8787');
  assert.equal(api.getOwnerApiBase(), 'http://127.0.0.1:8787');
  assert.equal(api.primaryBase, primary);
});
