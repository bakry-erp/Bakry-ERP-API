import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('reload and new-tab session restoration uses the V9.4.6 pre-paint session continuity surface', () => {
  const bootstrap = read('js/platform/auth-state-bootstrap.js');
  const css = read('css/bakry-stability.css');
  assert.match(bootstrap, /sessionStorage\.getItem\('bakry_tenant_token'\)/);
  assert.match(bootstrap, /sessionStorage\.getItem\('motomax_session'\)/);
  assert.match(bootstrap, /bakry_local_shared_session_v1/);
  assert.match(bootstrap, /root\.classList\.add\('bakry-auth-pending'\)/);
  assert.match(bootstrap, /setTimeout\?\.\([\s\S]*?80000\)/);
  assert.match(css, /html\.bakry-auth-pending:not\(\.bakry-authenticated\) #login-overlay \{ display:none !important; \}/);
  assert.match(css, /html\.bakry-auth-pending:not\(\.bakry-authenticated\) #app-wrapper \{ display:none !important; \}/);
  assert.match(css, /bakry-auth-restore-spin/);
  assert.doesNotMatch(css, /جارٍ استعادة الجلسة/);
});

test('per-tab and shared-session coordinators are retained for multi-tab continuity', () => {
  const auth = read('js/platform/auth-session-coordinator.js');
  const local = read('js/platform/local-session-coordinator.js');
  const route = read('js/platform/initial-route-bootstrap.js');
  assert.match(auth, /sessionStorage/);
  assert.match(local, /bakry_local_shared_session_v1/);
  assert.match(route, /bakry-auth-pending|initial-route/);
  assert.doesNotMatch(auth + local, /localStorage\.clear\(|sessionStorage\.clear\(/);
});
