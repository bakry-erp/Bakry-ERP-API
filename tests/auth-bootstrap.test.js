import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const bootstrapSource = fs.readFileSync(new URL('../../js/platform/auth-state-bootstrap.js', import.meta.url), 'utf8');
assert.match(html, /js\/platform\/auth-state-bootstrap\.js/);

function runBootstrap({ cloudToken = '', localRole = '', sharedTenant = '', sharedActivity = 0 } = {}) {
  const classes = new Set();
  const attributes = new Map();
  const root = {
    classList: {
      add(value) { classes.add(value); },
      contains(value) { return classes.has(value); }
    },
    setAttribute(name, value) { attributes.set(name, value); }
  };
  const context = {
    document: { documentElement: root },
    sessionStorage: { getItem(key) { return key === 'bakry_tenant_token' ? cloudToken : key === 'motomax_session' ? localRole : null; } },
    localStorage: { getItem(key) { return key === 'bakry_cloud_session_tenant_id' ? sharedTenant : key === 'bakry_cloud_last_activity_v1' ? String(sharedActivity || '') : null; } },
    Date
  };
  vm.runInNewContext(bootstrapSource, context, { filename: 'bakry-auth-state-bootstrap.js' });
  return { classes, attributes };
}

test('valid local and cloud sessions enter the pending state before first paint', () => {
  assert.ok(runBootstrap({ localRole: 'admin' }).classes.has('bakry-auth-pending'));
  assert.ok(runBootstrap({ cloudToken: 'signed-token' }).classes.has('bakry-auth-pending'));
});

test('a fresh same-origin tab recognizes an active shared cloud session before first paint', () => {
  const result = runBootstrap({ sharedTenant: '11111111-1111-4111-8111-111111111111', sharedActivity: Date.now() });
  assert.ok(result.classes.has('bakry-auth-pending'));
});

test('an expired shared cloud session does not hide the login screen', () => {
  const result = runBootstrap({ sharedTenant: '11111111-1111-4111-8111-111111111111', sharedActivity: Date.now() - 61 * 60 * 1000 });
  assert.equal(result.classes.has('bakry-auth-pending'), false);
});

test('a tab without a valid saved session keeps the login screen available', () => {
  assert.equal(runBootstrap().classes.has('bakry-auth-pending'), false);
  assert.equal(runBootstrap({ localRole: 'unknown-role' }).classes.has('bakry-auth-pending'), false);
});
