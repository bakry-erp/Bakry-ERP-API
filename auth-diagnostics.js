/* Safe diagnostic projection for tenant authentication failures.
 * Never return raw PostgreSQL messages, SQL, hostnames, or request payloads.
 */
const TENANT_LOGIN_STAGES = new Set([
  'rate_limit',
  'ensure_auth_schema',
  'lookup_tenant_user',
  'database_connect',
  'begin_login_transaction',
  'lock_device_registry',
  'register_device',
  'create_refresh_session',
  'commit_login'
]);

const SAFE_CODE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function buildTenantLoginFailureDiagnostic(stage, error) {
  const failureStage = TENANT_LOGIN_STAGES.has(stage) ? stage : 'unknown';
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const diagnosticCode = SAFE_CODE_PATTERN.test(rawCode) ? rawCode : null;
  return Object.freeze({
    failure_stage: failureStage,
    ...(diagnosticCode ? { diagnostic_code: diagnosticCode } : {})
  });
}
