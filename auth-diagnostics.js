/* Safe diagnostic projection for tenant authentication/database failures.
 * Never return raw PostgreSQL messages, SQL, hostnames, credentials or payloads.
 */
const TENANT_LOGIN_STAGES = new Set([
  'rate_limit',
  'database_connectivity',
  'verify_auth_schema',
  'ensure_auth_schema',
  'lookup_tenant_user',
  'database_connect',
  'begin_login_transaction',
  'lock_device_registry',
  'register_device',
  'create_refresh_session',
  'commit_login'
]);

const SAFE_CODE_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

function collectErrorText(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (typeof current.message === 'string') parts.push(current.message.slice(0, 240));
    current = current.cause;
  }
  return parts.join(' | ').toLowerCase();
}

export function classifyDatabaseFailure(error) {
  const code = String(error?.code || error?.cause?.code || error?.errno || '').toUpperCase();
  if (code.startsWith('08') || ['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) {
    return 'DB_CONNECTION_FAILED';
  }
  if (['ETIMEDOUT', 'PROBE_TIMEOUT', '57014'].includes(code)) return 'DB_CONNECTION_TIMEOUT';
  if (['28P01', '28000'].includes(code)) return 'DB_AUTHENTICATION_FAILED';
  if (code === '42501') return 'DB_PERMISSION_DENIED';
  if (['42P01', '42703', '42883', '42704', 'BAKRY_AUTH_SCHEMA_INCOMPLETE'].includes(code)) {
    return 'DB_SCHEMA_INCOMPLETE';
  }
  if (code === '3D000') return 'DB_DATABASE_NOT_FOUND';

  const text = collectErrorText(error);
  if (/getaddrinfo|enotfound|eai_again|dns/.test(text)) return 'DB_DNS_FAILED';
  if (/password authentication failed|no pg_hba|authentication failed/.test(text)) return 'DB_AUTHENTICATION_FAILED';
  if (/permission denied|must be owner|not the owner/.test(text)) return 'DB_PERMISSION_DENIED';
  if (/does not exist|undefined table|undefined column|undefined object/.test(text)) return 'DB_SCHEMA_INCOMPLETE';
  if (/certificate|tls|ssl handshake/.test(text)) return 'DB_TLS_FAILED';
  if (/timeout|timed out/.test(text)) return 'DB_CONNECTION_TIMEOUT';
  if (/connection|socket|network|connect|terminated|closed/.test(text)) return 'DB_CONNECTION_FAILED';
  return 'DB_UNCLASSIFIED';
}

export function buildTenantLoginFailureDiagnostic(stage, error) {
  const failureStage = TENANT_LOGIN_STAGES.has(stage) ? stage : 'unknown';
  const rawCode = typeof error?.code === 'string'
    ? error.code
    : (typeof error?.cause?.code === 'string' ? error.cause.code : '');
  const classifiedCode = classifyDatabaseFailure(error);
  const diagnosticCode = SAFE_CODE_PATTERN.test(rawCode)
    ? rawCode
    : (classifiedCode !== 'DB_UNCLASSIFIED' ? classifiedCode : null);

  return Object.freeze({
    failure_stage: failureStage,
    ...(diagnosticCode ? { diagnostic_code: diagnosticCode } : {})
  });
}
