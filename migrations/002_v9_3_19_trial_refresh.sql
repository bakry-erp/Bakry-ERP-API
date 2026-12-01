-- Bakry ERP V9.3.19 additive migration: two-day trial + persistent tenant sync sessions.
-- Run on the Neon database after taking a database backup.
-- This changes only the allowed subscription duration and adds a refresh-session table.
BEGIN;
ALTER TABLE tenant_subscriptions DROP CONSTRAINT IF EXISTS tenant_subscriptions_duration_code_check;
ALTER TABLE tenant_subscriptions ADD CONSTRAINT tenant_subscriptions_duration_code_check
  CHECK (duration_code IN ('month_1','month_2','month_4','year_1','lifetime','trial_2days'));
CREATE TABLE IF NOT EXISTS tenant_refresh_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES tenant_users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tenant_refresh_sessions_user_idx ON tenant_refresh_sessions(user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS app_records_tenant_updated_cursor_idx ON app_records(tenant_id, updated_at, record_uuid);
INSERT INTO bakry_schema_migrations(version) VALUES ('2026_12_01_v9_3_19_trial_refresh') ON CONFLICT (version) DO NOTHING;
COMMIT;
