/*
 * Read-only verification for the tenant authentication schema.
 *
 * Schema changes belong to the reviewed Neon migration process, not to a user
 * login request. This module deliberately performs SELECT-only catalog reads;
 * it never creates/changes tables, indexes, rows, devices, or sessions.
 */

const REQUIRED_COLUMNS = [
  ['tenants', 'id'],
  ['tenants', 'slug'],
  ['tenants', 'display_name'],
  ['tenants', 'status'],
  ['tenant_users', 'id'],
  ['tenant_users', 'tenant_id'],
  ['tenant_users', 'username'],
  ['tenant_users', 'password_hash'],
  ['tenant_users', 'role'],
  ['tenant_users', 'is_active'],
  ['tenant_subscriptions', 'id'],
  ['tenant_subscriptions', 'tenant_id'],
  ['tenant_subscriptions', 'status'],
  ['tenant_subscriptions', 'duration_code'],
  ['tenant_subscriptions', 'starts_at'],
  ['tenant_subscriptions', 'ends_at'],
  ['tenant_subscriptions', 'created_at'],
  ['tenant_data_state', 'tenant_id'],
  ['tenant_data_state', 'generation'],
  ['tenant_data_state', 'updated_at'],
  ['tenant_refresh_sessions', 'id'],
  ['tenant_refresh_sessions', 'tenant_id'],
  ['tenant_refresh_sessions', 'user_id'],
  ['tenant_refresh_sessions', 'token_hash'],
  ['tenant_refresh_sessions', 'device_id'],
  ['tenant_refresh_sessions', 'created_at'],
  ['tenant_refresh_sessions', 'expires_at'],
  ['tenant_refresh_sessions', 'last_used_at'],
  ['tenant_refresh_sessions', 'last_activity_at'],
  ['tenant_refresh_sessions', 'revoked_at'],
  ['tenant_devices', 'tenant_id'],
  ['tenant_devices', 'device_id'],
  ['tenant_devices', 'user_id'],
  ['tenant_devices', 'device_label'],
  ['tenant_devices', 'device_mode'],
  ['tenant_devices', 'created_at'],
  ['tenant_devices', 'last_seen_at'],
  ['tenant_devices', 'revoked_at']
];

const REQUIRED_INDEXES = [
  'tenant_refresh_sessions_user_idx',
  'tenant_refresh_sessions_device_idx',
  'tenant_devices_one_primary_idx',
  'tenant_devices_user_idx'
];

const VERIFY_AUTH_SCHEMA_SQL = `
  WITH required_columns(table_name, column_name) AS (
    SELECT * FROM unnest($1::text[], $2::text[])
  ),
  missing_columns AS (
    SELECT 'column:' || r.table_name || '.' || r.column_name AS missing_object
    FROM required_columns r
    WHERE NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = pg_catalog.to_regclass('public.' || quote_ident(r.table_name))
        AND a.attname = r.column_name
        AND a.attnum > 0
        AND NOT a.attisdropped
    )
  ),
  required_indexes(index_name) AS (
    SELECT unnest($3::text[])
  ),
  missing_indexes AS (
    SELECT 'index:' || r.index_name AS missing_object
    FROM required_indexes r
    WHERE pg_catalog.to_regclass('public.' || quote_ident(r.index_name)) IS NULL
  )
  SELECT missing_object FROM missing_columns
  UNION ALL
  SELECT missing_object FROM missing_indexes
  ORDER BY missing_object
`;

export class TenantAuthSchemaIncompleteError extends Error {
  constructor(missingObjects) {
    super('tenant_auth_schema_incomplete');
    this.name = 'TenantAuthSchemaIncompleteError';
    this.code = 'BAKRY_AUTH_SCHEMA_INCOMPLETE';
    this.missingObjects = Object.freeze([...missingObjects]);
  }
}

/**
 * Verifies only the schema objects needed by tenant login/session flows.
 * Throws a sanitized, stable error if required objects are absent.
 */
export async function verifyTenantAuthSchema(pool) {
  if (!pool || typeof pool.query !== 'function') {
    const error = new Error('database_query_interface_unavailable');
    error.code = 'BAKRY_DATABASE_QUERY_UNAVAILABLE';
    throw error;
  }

  const tableNames = REQUIRED_COLUMNS.map(([table]) => table);
  const columnNames = REQUIRED_COLUMNS.map(([, column]) => column);
  const result = await pool.query(VERIFY_AUTH_SCHEMA_SQL, [
    tableNames,
    columnNames,
    REQUIRED_INDEXES
  ]);

  const missingObjects = (result?.rows || [])
    .map(row => String(row?.missing_object || ''))
    .filter(value => /^(?:column|index):[a-z_][a-z0-9_.]{0,120}$/i.test(value));

  if (missingObjects.length) {
    throw new TenantAuthSchemaIncompleteError(missingObjects);
  }

  return Object.freeze({ ok: true, checked_columns: REQUIRED_COLUMNS.length, checked_indexes: REQUIRED_INDEXES.length });
}

export const TENANT_AUTH_SCHEMA_REQUIREMENTS = Object.freeze({
  columns: Object.freeze(REQUIRED_COLUMNS.map(pair => Object.freeze([...pair]))),
  indexes: Object.freeze([...REQUIRED_INDEXES])
});
