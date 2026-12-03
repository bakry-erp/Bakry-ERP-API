import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildTenantLoginFailureDiagnostic } from '../auth-diagnostics.js';

const apiRoot = new URL('../', import.meta.url);
const projectRoot = new URL('../../', import.meta.url);
const server = await readFile(new URL('server.js', apiRoot), 'utf8');
const controller = await readFile(new URL('js/modules/auth-login-controller.js', projectRoot), 'utf8');
const diagnostics = await readFile(new URL('js/login-diagnostics.js', projectRoot), 'utf8');
const index = await readFile(new URL('index.html', projectRoot), 'utf8');
const sw = await readFile(new URL('sw.js', projectRoot), 'utf8');

test('tenant login diagnostic helper only returns allowlisted stage and safe code', () => {
  assert.deepEqual(buildTenantLoginFailureDiagnostic('ensure_auth_schema', { code: '42P01' }), {
    failure_stage: 'ensure_auth_schema', diagnostic_code: '42P01'
  });
  assert.deepEqual(buildTenantLoginFailureDiagnostic('inject-secret', { code: '42P01' }), {
    failure_stage: 'unknown', diagnostic_code: '42P01'
  });
  assert.deepEqual(buildTenantLoginFailureDiagnostic('create_refresh_session', { code: 'postgres password=secret' }), {
    failure_stage: 'create_refresh_session'
  });
  assert.deepEqual(buildTenantLoginFailureDiagnostic('lookup_tenant_user', new Error('private message')), {
    failure_stage: 'lookup_tenant_user'
  });
});

test('tenant login attaches backend stage before the common error handler without exposing raw messages', () => {
  const loginStart = server.indexOf("app.post('/api/auth/tenant-login'");
  const loginEnd = server.indexOf("app.post('/api/auth/tenant-refresh'", loginStart);
  const loginRoute = server.slice(loginStart, loginEnd);
  assert.match(loginRoute, /buildTenantLoginFailureDiagnostic\(loginStage, error\)/);
  assert.match(loginRoute, /loginStage = 'database_connectivity'/);
  assert.match(loginRoute, /loginStage = 'verify_auth_schema'/);
  assert.match(loginRoute, /req\.tenantLoginFailureDiagnostic = diagnostic/);
  assert.match(loginRoute, /event: 'tenant_login_failed'/);
  assert.match(server, /\.\.\.\(req\.tenantLoginFailureDiagnostic \|\| \{\}\)/);
  assert.doesNotMatch(server, /failure_stage:[\s\S]{0,100}error\.message/);
});

test('mobile diagnostic report captures only the safe backend failure fields', () => {
  assert.match(controller, /failure_stage:result\.failure_stage\|\|''/);
  assert.match(controller, /diagnostic_code:result\.diagnostic_code\|\|''/);
  assert.match(diagnostics, /'failure_stage', 'diagnostic_code'/);
  assert.match(diagnostics, /report_version: 2/);
  assert.match(index, /js\/login-diagnostics\.js\?v=1\.2\.0/);
  assert.match(index, /js\/modules\/auth-login-controller\.js\?v=9\.3\.41/);
  assert.match(sw, /bakry-erp-local-v66/);
  assert.match(sw, /js\/login-diagnostics\.js\?v=1\.2\.0/);
  assert.match(sw, /js\/modules\/auth-login-controller\.js\?v=9\.3\.41/);
});
