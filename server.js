import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import pg from 'pg';
import {
  createHash, randomBytes, randomUUID, scrypt as scryptCallback,
  timingSafeEqual
} from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { calculateSubscriptionEnd } from './domain.js';
import { normalizeAllowedOrigins } from './cors-origin.js';
import { signToken, verifyToken } from './auth-token.js';
import { DATABASE_ENGINES, decryptSetting, encryptSetting, normalizeTenantIdentity, uploadCloudBackup, validateWebhookUrl } from './storage-services.js';
import { buildTenantLoginFailureDiagnostic } from './auth-diagnostics.js';

const { Pool } = pg;
const scrypt = promisify(scryptCallback);

const STORE_NAMES = new Set([
  'customers', 'guarantors', 'suppliers', 'products', 'units', 'sales',
  'installments', 'transactions', 'supplier_dues', 'audit_logs', 'branches',
  'defaults', 'traffic', 'notifications', 'collection_notes'
]);
const ROLES = new Set(['admin', 'sales', 'accounting', 'viewer']);
const DURATIONS = new Set(['month_1', 'month_2', 'month_4', 'year_1', 'lifetime']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CURSOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const API_VERSION = '9.3.40';
const TENANT_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const loginAttempts = new Map();

export { calculateSubscriptionEnd };

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

// Connection failures from Neon/Hyperdrive are retryable; schema/validation
// errors are not. Keep the list narrow so permanent defects are not hidden
// behind an endless automatic retry cycle.
function isTransientDatabaseError(error) {
  const code = String(error?.code || error?.errno || '').toUpperCase();
  return code.startsWith('08') || [
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
    'EPIPE', '53300', '53400', '57P01', '57P02', '57P03', '58000', '58030',
    '40001', '40P01', '55P03', '57014'
  ].includes(code);
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(String(password), salt, 64);
  return `scrypt$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, saltText, hashText] = String(stored || '').split('$');
    if (scheme !== 'scrypt' || !saltText || !hashText) return false;
    const salt = Buffer.from(saltText, 'base64url');
    const expected = Buffer.from(hashText, 'base64url');
    const actual = Buffer.from(await scrypt(String(password), salt, expected.length));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// Seed a tenant's own default showroom identity and main branch. Records are
// committed with tenant provisioning and are never copied from browser storage.
// Existing tenant rows are preserved; only missing default rows are inserted.
async function ensureTenantDefaultRecords(client, tenantId, displayName) {
  const safeName = String(displayName || '').trim() || 'معرض جديد';
  const branchLookup = await client.query(`
    SELECT record_uuid FROM app_records
    WHERE tenant_id=$1 AND store_name='branches'
      AND record_data->>'configType'='operating_branch' AND deleted_at IS NULL
    LIMIT 1
  `, [tenantId]);
  const settingsLookup = await client.query(`
    SELECT record_uuid, record_data,
           NULLIF(BTRIM(record_data->'settings'->>'name'),'') AS saved_name
    FROM app_records
    WHERE tenant_id=$1 AND store_name='branches'
      AND record_data->>'configType'='business_settings' AND deleted_at IS NULL
    ORDER BY updated_at DESC, record_uuid
    LIMIT 1
  `, [tenantId]);

  // IDs are local to the branches store. Allocate after the highest existing
  // ID so a tenant that already has partial settings cannot hit an IndexedDB
  // primary-key collision when the missing default row is hydrated.
  const maxIdResult = await client.query(`
    SELECT COALESCE(MAX(CASE
      WHEN record_data->>'id' ~ '^[0-9]+$' THEN (record_data->>'id')::BIGINT
      ELSE NULL
    END),0) AS max_id
    FROM app_records
    WHERE tenant_id=$1 AND store_name='branches'
  `, [tenantId]);
  let nextId = Number(maxIdResult.rows[0]?.max_id || 0);
  if (!Number.isSafeInteger(nextId) || nextId < 0) nextId = 0;

  let branchCreated = false;
  let settingsCreated = false;
  if (!branchLookup.rowCount) {
    const branch = {
      id: ++nextId,
      configType: 'operating_branch',
      name: 'الفرع الرئيسي',
      branchUuid: randomUUID(),
      active: true,
      previousNames: []
    };
    await client.query(
      `INSERT INTO app_records(record_uuid,tenant_id,store_name,record_data) VALUES($1,$2,'branches',$3::jsonb)`,
      [randomUUID(), tenantId, JSON.stringify(branch)]
    );
    branchCreated = true;
  }
  if (!settingsLookup.rowCount) {
    const businessSettings = {
      id: ++nextId,
      configType: 'business_settings',
      active: true,
      settings: {
        name: safeName,
        logo: '',
        address: '',
        phone: '',
        invoiceFooter: 'شكراً لتعاملكم معنا',
        receiptFooter: 'إيصال تحصيل'
      }
    };
    await client.query(
      `INSERT INTO app_records(record_uuid,tenant_id,store_name,record_data) VALUES($1,$2,'branches',$3::jsonb)`,
      [randomUUID(), tenantId, JSON.stringify(businessSettings)]
    );
    settingsCreated = true;
  } else {
    // A previous bootstrap could have persisted the generic placeholder before
    // the authenticated tenant identity was available. Repair only that
    // placeholder; never overwrite a real showroom name chosen by the owner.
    const savedName = String(settingsLookup.rows[0]?.saved_name || '').trim();
    if (!savedName || ['معرض جديد', 'معرض', 'bakry erp'].includes(savedName.toLowerCase())) {
      await client.query(`
        UPDATE app_records
        SET record_data=jsonb_set(
              jsonb_set(COALESCE(record_data,'{}'::jsonb), '{settings}',
                COALESCE(record_data->'settings','{}'::jsonb), true),
              '{settings,name}', to_jsonb($2::text), true),
            revision=revision+1,
            updated_at=now()
        WHERE record_uuid=$1 AND tenant_id=$3 AND store_name='branches'
      `, [settingsLookup.rows[0].record_uuid, safeName, tenantId]);
    }
  }
  return { branchCreated, settingsCreated };
}

function readBearer(req) {
  const value = req.headers.authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7) : '';
}

function loginClientKey(req) {
  return req.get?.('cf-connecting-ip') || req.ip || req.socket?.remoteAddress || 'unknown';
}

function rateLimitLogin(req, res) {
  const key = loginClientKey(req);
  const now = Date.now();
  let entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) entry = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    loginAttempts.set(key, entry);
    res.status(429).json({ error: 'too_many_attempts', retry_after_seconds: Math.ceil((entry.resetAt - now) / 1000) });
    return false;
  }
  entry.count += 1;
  loginAttempts.set(key, entry);
  return true;
}

function roleCanWrite(role, store) {
  if (role === 'admin') return true;
  const permissions = {
    sales: new Set(['customers', 'guarantors', 'products', 'units', 'sales', 'installments', 'traffic', 'defaults', 'notifications']),
    accounting: new Set(['customers', 'guarantors', 'suppliers', 'products', 'units', 'sales', 'installments', 'transactions', 'supplier_dues', 'audit_logs', 'branches', 'defaults', 'traffic', 'notifications', 'collection_notes']),
    viewer: new Set()
  };
  return permissions[role]?.has(store) || false;
}

function roleCanRead(role, store) {
  if (!STORE_NAMES.has(store)) return false;
  if (role === 'admin' || role === 'accounting' || role === 'viewer') return true;
  const salesReadable = new Set(['customers','guarantors','products','units','sales','installments','branches','traffic','defaults','notifications']);
  return role === 'sales' && salesReadable.has(store);
}

function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateActivationCode() {
  const raw = randomBytes(15).toString('hex').toUpperCase();
  return `BKRY-${raw.match(/.{1,5}/g).join('-')}`;
}

function makeSlug() {
  return `bakry-${randomBytes(6).toString('hex')}`;
}

function normalizeTenantDisplayNameKey(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

async function assertTenantDisplayNameAvailable(client, displayName, excludeTenantId = null) {
  const key = normalizeTenantDisplayNameKey(displayName);
  if (!key) {
    const error = new Error('invalid_tenant_name'); error.code = 'invalid_tenant_name'; throw error;
  }
  // Serialize same-name creation/renaming even when two activation codes are used simultaneously.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`bakry-erp-tenant-name:${key}`]);
  const existing = await client.query('SELECT id, slug, display_name FROM tenants WHERE ($1::uuid IS NULL OR id <> $1)', [excludeTenantId]);
  const duplicate = (existing.rows || []).find(row => normalizeTenantDisplayNameKey(row.display_name) === key);
  if (duplicate) {
    const error = new Error('tenant_name_already_exists');
    error.code = 'tenant_name_already_exists';
    error.existingTenantSlug = duplicate.slug;
    throw error;
  }
}

function durationMonths(duration) {
  return ({ month_1: 1, month_2: 2, month_4: 4, year_1: 12 })[duration] || 0;
}

export function createApp({ pool, env = process.env } = {}) {
  if (!pool) throw new Error('pool_required');
  for (const key of ['DATABASE_URL', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'JWT_SECRET', 'APP_ORIGIN']) {
    if (!env[key]) throw new Error(`${key} is required`);
  }
  if (String(env.JWT_SECRET).length < 32) throw new Error('JWT_SECRET must be at least 32 characters');

  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  const origins = normalizeAllowedOrigins(env.APP_ORIGIN);
  // The production frontend is fixed on GitHub Pages. Keep it explicitly
  // allow-listed even if the previous host's APP_ORIGIN contains an old path/value.
  // This is a single trusted origin, not a wildcard.
  origins.add('https://bakry-erp.github.io');
  if (!origins.size) throw new Error('APP_ORIGIN must contain at least one valid HTTPS origin');

  // Trace before CORS so failed OPTIONS preflights are visible too. Never log
  // request bodies, credentials, authorization headers, cookies or query strings.
  app.use((req, res, next) => {
    const startedAt = Date.now();
    const requestId = String(req.get('X-Bakry-Worker-Request-Id') || randomUUID()).slice(0, 100);
    req.requestId = requestId;
    const requestOrigin = req.get('origin') || null;
    const requestOriginAllowed = !requestOrigin || origins.has(requestOrigin);
    res.setHeader('X-Request-Id', requestId);
    res.on('finish', () => {
      const isAuthOrOwner = req.path.startsWith('/api/auth/') || req.path.startsWith('/api/owner/');
      if (isAuthOrOwner || res.statusCode >= 400) {
        console.log(JSON.stringify({
          event: 'api_request',
          request_id: requestId,
          cf_ray: String(req.get('cf-ray') || '').slice(0, 100) || null,
          method: req.method,
          path: String(req.path || '').slice(0, 120),
          status: res.statusCode,
          origin: requestOrigin,
          origin_allowed: requestOriginAllowed,
          duration_ms: Date.now() - startedAt
        }));
      }
    });
    next();
  });

  app.use(cors({
    origin(origin, callback) {
      if (!origin || origins.has(origin)) return callback(null, true);
      return callback(new Error('origin_not_allowed'));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
    optionsSuccessStatus: 204
  }));
  app.use(express.json({ limit: '1mb' }));

  let tenantSettingsSchemaPromise = null;
  async function ensureTenantSettingsSchema() {
    if (!tenantSettingsSchemaPromise) {
      tenantSettingsSchemaPromise = pool.query(`
        CREATE TABLE IF NOT EXISTS tenant_app_settings (
          tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
          settings JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `).catch(error => { tenantSettingsSchemaPromise = null; throw error; });
    }
    await tenantSettingsSchemaPromise;
  }

  // Mark a tenant's full R2 snapshot dirty inside the same PostgreSQL
  // transaction as the accepted record mutations. The marker is tenant-scoped
  // and does not alter authentication/session state or the browser import path.
  async function markTenantBackupDirty(client, tenantId) {
    await client.query(`
      INSERT INTO tenant_app_settings(tenant_id,settings,updated_at)
      VALUES($1, jsonb_build_object('backup', jsonb_build_object('last_data_change_at', clock_timestamp()::text)), now())
      ON CONFLICT(tenant_id) DO UPDATE SET
        settings=jsonb_set(
          jsonb_set(
            COALESCE(tenant_app_settings.settings,'{}'::jsonb),
            '{backup}',
            COALESCE(tenant_app_settings.settings->'backup','{}'::jsonb),
            true
          ),
          '{backup,last_data_change_at}',
          to_jsonb(clock_timestamp()::text),
          true
        ),
        updated_at=now()
    `, [tenantId]);
  }

  // Auth/session schema is shared by login, health checks and refresh routes.
  // A database advisory lock serializes additive DDL across separate Worker
  // isolates (module-level Promises alone cannot coordinate Cloudflare isolates).
  let tenantAuthSchemaPromise = null;
  async function ensureTenantAuthSchema() {
    if (!tenantAuthSchemaPromise) {
      tenantAuthSchemaPromise = (async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended('bakry-tenant-auth-schema-v1', 0))");

          await client.query(`
            CREATE TABLE IF NOT EXISTS tenant_data_state (
              tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
              generation BIGINT NOT NULL DEFAULT 1,
              updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            ALTER TABLE tenant_data_state ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1;
            ALTER TABLE tenant_data_state ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
          `);

          await client.query(`
            CREATE TABLE IF NOT EXISTS tenant_refresh_sessions (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
              user_id UUID NOT NULL REFERENCES tenant_users(id) ON DELETE CASCADE,
              token_hash CHAR(64) NOT NULL UNIQUE,
              device_id UUID,
              created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
              expires_at TIMESTAMPTZ NOT NULL,
              last_used_at TIMESTAMPTZ,
              last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
              revoked_at TIMESTAMPTZ
            );
            ALTER TABLE tenant_refresh_sessions ADD COLUMN IF NOT EXISTS device_id UUID;
            ALTER TABLE tenant_refresh_sessions ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now();
            ALTER TABLE tenant_refresh_sessions ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
            ALTER TABLE tenant_refresh_sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
            UPDATE tenant_refresh_sessions
              SET last_activity_at=COALESCE(last_activity_at,last_used_at,created_at,now())
              WHERE last_activity_at IS NULL;
            CREATE INDEX IF NOT EXISTS tenant_refresh_sessions_user_idx
              ON tenant_refresh_sessions(user_id, expires_at DESC);
            CREATE INDEX IF NOT EXISTS tenant_refresh_sessions_device_idx
              ON tenant_refresh_sessions(tenant_id, device_id, expires_at DESC)
          `);

          await client.query(`
            CREATE TABLE IF NOT EXISTS tenant_devices (
              tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
              device_id UUID NOT NULL,
              user_id UUID NOT NULL REFERENCES tenant_users(id) ON DELETE CASCADE,
              device_label TEXT NOT NULL DEFAULT 'Bakry device',
              device_mode TEXT NOT NULL DEFAULT 'cloud_only' CHECK (device_mode IN ('primary','cloud_only')),
              created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
              last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
              revoked_at TIMESTAMPTZ,
              PRIMARY KEY (tenant_id, device_id)
            );
            ALTER TABLE tenant_devices ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES tenant_users(id) ON DELETE CASCADE;
            ALTER TABLE tenant_devices ADD COLUMN IF NOT EXISTS device_label TEXT NOT NULL DEFAULT 'Bakry device';
            ALTER TABLE tenant_devices ADD COLUMN IF NOT EXISTS device_mode TEXT NOT NULL DEFAULT 'cloud_only';
            ALTER TABLE tenant_devices ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
            ALTER TABLE tenant_devices ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now();
            ALTER TABLE tenant_devices ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ
          `);

          // Repair legacy duplicate Primary rows before creating/enforcing the
          // one-primary-per-tenant index. Keep the most recently active device.
          await client.query(`
            WITH ranked AS (
              SELECT tenant_id, device_id,
                     ROW_NUMBER() OVER (
                       PARTITION BY tenant_id
                       ORDER BY last_seen_at DESC NULLS LAST, created_at DESC NULLS LAST, device_id
                     ) AS position
              FROM tenant_devices
              WHERE device_mode='primary' AND revoked_at IS NULL
            )
            UPDATE tenant_devices d
            SET device_mode='cloud_only'
            FROM ranked r
            WHERE d.tenant_id=r.tenant_id AND d.device_id=r.device_id
              AND r.position > 1
          `);
          await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS tenant_devices_one_primary_idx
              ON tenant_devices(tenant_id)
              WHERE device_mode='primary' AND revoked_at IS NULL;
            CREATE INDEX IF NOT EXISTS tenant_devices_user_idx
              ON tenant_devices(tenant_id,user_id,last_seen_at DESC)
          `);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        } finally {
          client.release();
        }
      })().catch(error => { tenantAuthSchemaPromise = null; throw error; });
    }
    await tenantAuthSchemaPromise;
  }

  async function ensureTenantDataStateSchema() { return ensureTenantAuthSchema(); }
  async function ensureTenantRefreshSessionsSchema() { return ensureTenantAuthSchema(); }
  async function ensureTenantDevicesSchema() { return ensureTenantAuthSchema(); }

  function createTenantRefreshToken() {
    return randomBytes(48).toString('base64url');
  }

  async function deleteTenantR2Backups(tenantId) {
    const bucket = env.BAKRY_BACKUPS;
    if (!bucket || typeof bucket.list !== 'function' || typeof bucket.delete !== 'function') {
      const error = new Error('r2_binding_unavailable'); error.code = 'r2_binding_unavailable'; throw error;
    }
    const prefix = `bakry-erp-backups/${tenantId}/`;
    let cursor;
    let pages = 0;
    const keys = [];
    // Finish listing first. A listing/network error therefore never deletes only
    // the first part of a tenant's backup namespace.
    do {
      const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}), limit: 1000 });
      for (const item of page.objects || []) {
        if (typeof item.key === 'string' && item.key.startsWith(prefix)) keys.push(item.key);
      }
      pages += 1;
      if (keys.length > 20000) {
        const error = new Error('r2_cleanup_too_many_objects'); error.code = error.message; throw error;
      }
      if (pages > 10000) {
        const error = new Error('r2_cleanup_page_limit'); error.code = error.message; throw error;
      }
      if (page.truncated) {
        if (!page.cursor || page.cursor === cursor) {
          const error = new Error('r2_cleanup_cursor_invalid'); error.code = error.message; throw error;
        }
        cursor = page.cursor;
      } else cursor = undefined;
    } while (cursor);

    let deletedObjects = 0;
    for (let index = 0; index < keys.length; index += 1000) {
      const batch = keys.slice(index, index + 1000);
      try {
        await bucket.delete(batch);
        deletedObjects += batch.length;
      } catch (cause) {
        const error = new Error('r2_cleanup_failed');
        error.code = 'r2_cleanup_failed';
        error.deletedObjects = deletedObjects;
        error.cause = cause;
        throw error;
      }
    }
    return { prefix, deletedObjects, pages };
  }

  // Cloudflare Cron checks every ten minutes, but only tenants with data
  // changes newer than their last successful full snapshot are uploaded.
  // The stable R2 key retains one latest full backup per tenant.
  app.locals.runScheduledR2Backups = async function runScheduledR2Backups() {
    if (!env.BAKRY_BACKUPS || typeof env.BAKRY_BACKUPS.put !== 'function') {
      console.warn(JSON.stringify({ event: 'scheduled_r2_backup_skipped', reason: 'r2_binding_unavailable' }));
      return { ok: false, skipped: true, reason: 'r2_binding_unavailable', processed: 0 };
    }
    await ensureTenantSettingsSchema();
    const dueTenants = await pool.query(`
      SELECT t.id, t.slug, t.display_name, s.settings,
        COALESCE(s.settings #>> '{backup,last_data_change_at}', data_clock.last_record_change_at) AS data_change_at
      FROM tenant_app_settings s
      JOIN tenants t ON t.id=s.tenant_id
      LEFT JOIN LATERAL (
        SELECT MAX(updated_at)::text AS last_record_change_at
        FROM app_records WHERE tenant_id=t.id
      ) data_clock ON TRUE
      WHERE s.settings #>> '{backup,backup_cloud_enable}' = 'true'
        AND s.settings #>> '{backup,backup_cloud_provider}' = 'r2'
      ORDER BY s.updated_at ASC
    `);
    const results = [];
    for (const tenant of dueTenants.rows || []) {
      const saved = tenant.settings || {};
      const backup = saved.backup || {};
      if (backup.backup_cloud_enable !== true || backup.backup_cloud_provider !== 'r2') continue;
      const dataChangeAt = tenant.data_change_at || null;
      const lastBackedUpChangeAt = backup.last_backup_data_change_at || null;
      if (saved.last_backup_at && lastBackedUpChangeAt &&
          (!dataChangeAt || new Date(dataChangeAt).getTime() <= new Date(lastBackedUpChangeAt).getTime())) {
        results.push({ tenant_id: tenant.id, skipped: true, reason: 'no_new_data_changes' });
        continue;
      }
      try {
        const recordsResult = await pool.query(`
          SELECT store_name,record_uuid,record_data,revision,created_at,updated_at,deleted_at
          FROM app_records WHERE tenant_id=$1 ORDER BY store_name,created_at,record_uuid
        `, [tenant.id]);
        const payload = {
          format: 'bakry-erp-tenant-backup', format_version: 1,
          exported_at: new Date().toISOString(),
          tenant: { id: tenant.id, slug: tenant.slug, display_name: tenant.display_name },
          record_count: recordsResult.rowCount,
          records: recordsResult.rows
        };
        const uploaded = await uploadCloudBackup({ backup_cloud_provider: 'r2', tenant_id: tenant.id }, payload, { r2Bucket: env.BAKRY_BACKUPS });
        const completedAt = new Date().toISOString();
        const backupResult = {
          destination: uploaded.destination, object_key: uploaded.object_key,
          record_count: recordsResult.rowCount, bytes: uploaded.bytes,
          superseded_objects_deleted: uploaded.superseded_objects_deleted || 0,
          retention_cleanup_pending: uploaded.retention_cleanup_pending === true,
          trigger: 'cloudflare_cron', data_change_at: dataChangeAt || completedAt
        };
        // Patch only backup metadata in JSONB so concurrent settings changes are
        // preserved. Store the marker captured before the snapshot: if another
        // sync commits during upload, its newer marker remains dirty for next run.
        await pool.query(`
          UPDATE tenant_app_settings SET settings=
            jsonb_set(
              jsonb_set(
                jsonb_set(COALESCE(settings,'{}'::jsonb), '{last_backup_at}', to_jsonb($2::text), true),
                '{last_backup_result}', $4::jsonb, true
              ),
              '{backup,last_backup_data_change_at}', to_jsonb($3::text), true
            ), updated_at=now()
          WHERE tenant_id=$1
        `, [tenant.id, completedAt, dataChangeAt || completedAt, JSON.stringify(backupResult)]);
        await pool.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details)
          VALUES($1,'tenant_cloud_backup_completed','cloudflare-cron',$2::jsonb)`, [tenant.id, JSON.stringify(backupResult)]);
        results.push({ tenant_id: tenant.id, success: true, record_count: recordsResult.rowCount, bytes: uploaded.bytes, data_change_at: dataChangeAt || completedAt });
      } catch (error) {
        const safeCode = ['backup_too_large','r2_binding_unavailable','r2_tenant_identity_missing','r2_upload_failed'].includes(error?.message)
          ? error.message : (typeof error?.code === 'string' ? error.code : 'backup_failed');
        console.error(JSON.stringify({ event: 'scheduled_r2_backup_failed', tenant_id: tenant.id, error_code: safeCode }));
        results.push({ tenant_id: tenant.id, success: false, error: safeCode });
      }
    }
    const successful = results.filter(item => item.success).length;
    console.log(JSON.stringify({ event: 'scheduled_r2_backup_completed', eligible: dueTenants.rowCount, successful, skipped: results.filter(item => item.skipped).length, failed: results.filter(item => item.success === false).length }));
    return { ok: results.every(item => item.success !== false), processed: results.length, results };
  };

  function requireOwner(req, res, next) {
    const payload = verifyToken(readBearer(req), env.JWT_SECRET);
    if (!payload || payload.type !== 'owner' || payload.sub !== env.ADMIN_USERNAME) {
      return res.status(401).json({ error: 'owner_unauthorized' });
    }
    req.owner = payload;
    return next();
  }

  async function requireTenant(req, res, next) {
    const payload = verifyToken(readBearer(req), env.JWT_SECRET);
    if (!payload || payload.type !== 'tenant' || !UUID_RE.test(payload.tenantId || '') || !UUID_RE.test(payload.userId || '')) {
      return res.status(401).json({ error: 'tenant_unauthorized' });
    }
    try {
      await ensureTenantDataStateSchema();
      // The idle-session join is also used by legacy signed access tokens, so
      // make the additive refresh-session schema ready before every tenant auth check.
      await ensureTenantRefreshSessionsSchema();
      if (payload.deviceId) await ensureTenantDevicesSchema();
      const result = await pool.query(`
        SELECT u.id AS user_id, u.username, u.role, u.is_active,
               t.id AS tenant_id, t.slug, t.display_name, t.status AS tenant_status,
               COALESCE(ds.generation,1) AS data_generation,
               td.device_id AS registered_device_id, td.device_mode, td.revoked_at AS device_revoked_at,
               auth_session.id AS auth_session_id, auth_session.last_activity_at AS auth_session_last_activity_at,
               auth_session.expires_at AS auth_session_expires_at, auth_session.revoked_at AS auth_session_revoked_at,
               s.id AS subscription_id, s.status AS subscription_status, s.duration_code,
               s.starts_at, s.ends_at, s.user_limit, s.user_limit_unlimited
        FROM tenant_users u
        JOIN tenants t ON t.id = u.tenant_id
        LEFT JOIN tenant_data_state ds ON ds.tenant_id=t.id
        LEFT JOIN tenant_devices td ON td.tenant_id=t.id AND td.device_id=$3
        LEFT JOIN LATERAL (
          SELECT rs.id, rs.last_activity_at, rs.expires_at, rs.revoked_at
          FROM tenant_refresh_sessions rs
          WHERE rs.tenant_id=t.id AND rs.user_id=u.id
            AND (
              ($4::uuid IS NOT NULL AND rs.id=$4::uuid)
              OR ($4::uuid IS NULL AND $3::uuid IS NOT NULL AND rs.device_id=$3::uuid)
            )
          ORDER BY CASE WHEN $4::uuid IS NOT NULL THEN 0 ELSE 1 END,
                   rs.created_at DESC, rs.id DESC
          LIMIT 1
        ) auth_session ON TRUE
        LEFT JOIN LATERAL (
          SELECT id, status, duration_code, starts_at, ends_at, user_limit, user_limit_unlimited
          FROM tenant_subscriptions
          WHERE tenant_id = t.id
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        ) s ON TRUE
        WHERE u.id = $1 AND u.tenant_id = $2
      `, [payload.userId, payload.tenantId, payload.deviceId || null, payload.sessionId || null]);
      const row = result.rows[0];
      if (!row || !row.is_active) return res.status(403).json({ error: 'tenant_user_inactive' });
      if (payload.deviceId && (!row.registered_device_id || row.device_revoked_at)) return res.status(401).json({ error: 'tenant_device_revoked' });
      if ((payload.sessionId || payload.deviceId) && (!row.auth_session_id || row.auth_session_revoked_at || !row.auth_session_expires_at || new Date(row.auth_session_expires_at).getTime() <= Date.now())) return res.status(401).json({ error: 'tenant_session_invalid' });
      if ((payload.sessionId || payload.deviceId) && (!row.auth_session_last_activity_at || Date.now() - new Date(row.auth_session_last_activity_at).getTime() >= 60 * 60 * 1000)) return res.status(401).json({ error: 'tenant_idle_timeout' });
      const liveDataGeneration = Math.max(1, Number(row.data_generation) || 1);
      const tokenDataGeneration = Math.max(1, Number(payload.dataGeneration) || 1);
      if (liveDataGeneration !== tokenDataGeneration) return res.status(401).json({ error: 'tenant_data_reset_required' });
      if (row.tenant_status !== 'active') return res.status(403).json({ error: 'tenant_suspended' });
      if (!row.subscription_id) return res.status(403).json({ error: 'subscription_missing' });
      if (row.subscription_status !== 'active') {
        const code = row.subscription_status === 'suspended' ? 'subscription_suspended'
          : (row.subscription_status === 'expired' ? 'subscription_expired' : 'license_inactive');
        return res.status(403).json({ error: code });
      }
      if (row.starts_at && new Date(row.starts_at).getTime() > Date.now()) {
        return res.status(403).json({ error: 'subscription_not_started' });
      }
      if (row.ends_at && new Date(row.ends_at).getTime() <= Date.now()) {
        await pool.query("UPDATE tenant_subscriptions SET status='expired' WHERE id=$1 AND status='active'", [row.subscription_id]);
        return res.status(403).json({ error: 'subscription_expired' });
      }
      req.tenant = {
        id: row.tenant_id,
        slug: row.slug,
        name: row.display_name,
        userId: row.user_id,
        username: row.username,
        role: row.role,
        userLimit: row.user_limit,
        userLimitUnlimited: row.user_limit_unlimited,
        dataGeneration: liveDataGeneration,
        deviceId: payload.deviceId || null,
        deviceMode: payload.deviceId ? (row.device_mode || 'cloud_only') : 'cloud_only',
        // Legacy access JWTs issued before the idle-session rollout are safely
        // bound to the newest refresh session for their registered device.
        sessionId: row.auth_session_id || payload.sessionId || null,
        subscription: { durationCode: row.duration_code, status: row.subscription_status, startsAt: row.starts_at, endsAt: row.ends_at }
      };
      return next();
    } catch (error) {
      return next(error);
    }
  }

  function requireRoles(...roles) {
    return (req, res, next) => roles.includes(req.tenant?.role)
      ? next()
      : res.status(403).json({ error: 'forbidden' });
  }


  // Read-only connection probe: deliberately performs only SELECT 1 and does
  // not run schema migrations, inspect tenant data, or expose connection details.
  app.get('/api/health/hyperdrive-probe', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const startedAt = Date.now();
    const timeoutMs = 8000;
    let timeoutHandle;
    try {
      await Promise.race([
        pool.query('SELECT 1'),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            const error = new Error('database_probe_timeout');
            error.code = 'PROBE_TIMEOUT';
            reject(error);
          }, timeoutMs);
        })
      ]);
      return res.json({
        ok: true,
        stage: 'query',
        database: 'connected',
        api_version: API_VERSION,
        duration_ms: Date.now() - startedAt,
        request_id: String(req.get('x-request-id') || req.get('cf-ray') || '').slice(0, 100) || null
      });
    } catch (error) {
      const safeCode = typeof error?.code === 'string' && /^[A-Z0-9_-]{1,40}$/i.test(error.code)
        ? error.code : null;
      console.error(JSON.stringify({
        event: 'hyperdrive_connection_probe_failed',
        stage: 'query',
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: safeCode,
        duration_ms: Date.now() - startedAt,
        timestamp: new Date().toISOString()
      }));
      return res.status(503).json({
        ok: false,
        stage: 'query',
        database: 'unavailable',
        api_version: API_VERSION,
        duration_ms: Date.now() - startedAt,
        error_code: safeCode,
        request_id: String(req.get('x-request-id') || req.get('cf-ray') || '').slice(0, 100) || null
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  });

  app.get('/api/health', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await pool.query('SELECT 1');
      await ensureTenantDevicesSchema();
      let schemaReady = false;
      let tenantDataStateReady = false;
      let schemaMissing = [];
      try {
        const check = await pool.query(`
          WITH required(table_name, column_name) AS (VALUES
            ('tenants','id'),('tenants','slug'),('tenants','display_name'),('tenants','status'),('tenants','created_at'),
            ('tenant_users','id'),('tenant_users','tenant_id'),('tenant_users','username'),
            ('tenant_users','password_hash'),('tenant_users','role'),('tenant_users','is_active'),('tenant_users','created_at'),
            ('tenant_subscriptions','id'),('tenant_subscriptions','tenant_id'),('tenant_subscriptions','status'),
            ('tenant_subscriptions','duration_code'),('tenant_subscriptions','month_mode'),('tenant_subscriptions','starts_at'),('tenant_subscriptions','ends_at'),
            ('tenant_subscriptions','user_limit'),('tenant_subscriptions','user_limit_unlimited'),('tenant_subscriptions','created_by'),('tenant_subscriptions','created_at'),
            ('activation_codes','code_hash'),('activation_codes','duration_code'),('activation_codes','user_limit_unlimited'),
            ('app_records','record_uuid'),('app_records','tenant_id'),('app_records','store_name'),
            ('app_records','record_data'),('app_records','revision'),('app_records','updated_at'),('app_records','deleted_at'),
            ('sync_operations','operation_uuid'),('sync_operations','tenant_id'),('sync_operations','applied_at'),
            ('license_audit_events','tenant_id'),('license_audit_events','action'),('license_audit_events','actor'),('license_audit_events','details'),
            ('tenant_data_state','tenant_id'),('tenant_data_state','generation'),('tenant_data_state','updated_at'),
            ('tenant_refresh_sessions','tenant_id'),('tenant_refresh_sessions','user_id'),
            ('tenant_refresh_sessions','token_hash'),('tenant_refresh_sessions','expires_at'),('tenant_refresh_sessions','device_id'),
            ('tenant_devices','tenant_id'),('tenant_devices','device_id'),('tenant_devices','user_id'),
            ('tenant_devices','device_mode'),('tenant_devices','last_seen_at'),('tenant_devices','revoked_at')
          )
          SELECT table_name || '.' || column_name AS missing
          FROM required r
          WHERE to_regclass(format('public.%I', r.table_name)) IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM information_schema.columns c
               WHERE c.table_schema='public' AND c.table_name=r.table_name AND c.column_name=r.column_name
             )
          ORDER BY missing
        `);
        schemaMissing = check.rows.map(row => row.missing);
        schemaReady = schemaMissing.length === 0;
        tenantDataStateReady = !schemaMissing.some(item => item.startsWith('tenant_data_state.'));
      } catch {
        schemaMissing = ['تعذر فحص مخطط الاشتراكات؛ راجع صلاحيات اتصال Neon والجداول الأساسية.'];
        schemaReady = false;
        tenantDataStateReady = false;
      }
      res.json({
        ok: true,
        database: 'connected',
        subscriptions_schema_ready: schemaReady,
        subscriptions_schema_missing: schemaMissing,
        tenant_data_state_ready: tenantDataStateReady,
        device_registry_ready: !schemaMissing.some(item => item.startsWith('tenant_devices.') || item === 'tenant_refresh_sessions.device_id'),
        api_version: API_VERSION,
        auth_routes: { owner_login: true, tenant_login: true },
        owner_login_paths: ['/api/auth/login', '/api/owner/login', '/api/auth/owner-login'],
        concurrent_sessions: 'independent'
      });
    } catch (error) {
      // Log only a strict allowlist of diagnostic fields. Never log the
      // connection string, hostname, username, password, SQL, or raw message.
      console.error(JSON.stringify({
        event: 'database_health_check_failed',
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: typeof error?.code === 'string' ? error.code : null,
        error_errno: typeof error?.errno === 'number' ? error.errno : null,
        error_syscall: typeof error?.syscall === 'string' ? error.syscall : null,
        error_severity: typeof error?.severity === 'string' ? error.severity : null,
        timestamp: new Date().toISOString()
      }));
      res.status(503).json({
        ok: false,
        database: 'unavailable',
        api_version: API_VERSION,
        auth_routes: { owner_login: true, tenant_login: true },
        owner_login_paths: ['/api/auth/login', '/api/owner/login', '/api/auth/owner-login'],
        concurrent_sessions: 'independent'
      });
    }
  });

  // Explicit, cache-free route check used by the owner dashboard before diagnosing a 404.
  app.get('/api/auth/owner-login-status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const paths = ['/api/auth/login', '/api/owner/login', '/api/auth/owner-login'];
    const registeredPaths = paths.filter(path => app._router.stack.some(layer =>
      layer.route?.path === path && layer.route.methods?.post === true
    ));
    const requestOrigin = req.get('origin') || null;
    return res.json({
      ok: true,
      api_version: API_VERSION,
      owner_login_ready: registeredPaths.length === paths.length,
      owner_login_paths: paths,
      registered_owner_login_paths: registeredPaths,
      cors_configured: origins.size > 0,
      request_origin: requestOrigin,
      request_origin_allowed: !requestOrigin || origins.has(requestOrigin)
    });
  });

  // All supported owner-login URLs share exactly the same validation, rate limit and token logic.
  const ownerLoginHandler = (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!rateLimitLogin(req, res)) return;
    const usernameOk = safeEqual(req.body?.username || '', env.ADMIN_USERNAME);
    const passwordOk = safeEqual(req.body?.password || '', env.ADMIN_PASSWORD);
    if (!usernameOk || !passwordOk) return res.status(401).json({ error: 'invalid_credentials' });
    loginAttempts.delete(loginClientKey(req));
    const token = signToken({ type: 'owner', sub: env.ADMIN_USERNAME }, env.JWT_SECRET);
    return res.json({ token, token_type: 'Bearer', expires_in: 28800, role: 'owner' });
  };
  // Register each alias explicitly to make the deployed route table unambiguous.
  app.post('/api/auth/login', ownerLoginHandler);
  app.post('/api/owner/login', ownerLoginHandler);
  app.post('/api/auth/owner-login', ownerLoginHandler);

  app.post('/api/auth/tenant-login', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    let loginStage = 'rate_limit';
    if (!rateLimitLogin(req, res)) return;
    const tenantSlug = String(req.body?.tenantSlug || '').trim().toLowerCase();
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const deviceId = String(req.body?.device_id || '').trim().toLowerCase();
    const deviceLabel = String(req.body?.device_label || 'Bakry device').trim().slice(0, 100) || 'Bakry device';
    if (!tenantSlug || username.length > 64 || !password || password.length > 256) return res.status(400).json({ error: 'invalid_credentials' });
    if (deviceId && !UUID_RE.test(deviceId)) return res.status(400).json({ error: 'invalid_device_id' });
    let client;
    try {
      loginStage = 'ensure_auth_schema';
      await ensureTenantDataStateSchema();
      await ensureTenantDevicesSchema();
      loginStage = 'lookup_tenant_user';
      const result = await pool.query(`
        SELECT u.id AS user_id, u.username, u.password_hash, u.role, u.is_active,
               t.id AS tenant_id, t.slug, t.display_name, t.status AS tenant_status,
               COALESCE(ds.generation,1) AS data_generation,
               s.status AS subscription_status, s.duration_code, s.starts_at, s.ends_at
        FROM tenant_users u
        JOIN tenants t ON t.id = u.tenant_id
        LEFT JOIN tenant_data_state ds ON ds.tenant_id=t.id
        LEFT JOIN LATERAL (
          SELECT status, duration_code, starts_at, ends_at FROM tenant_subscriptions
          WHERE tenant_id = t.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) s ON TRUE
        WHERE t.slug = $1 AND u.username = $2
      `, [tenantSlug, username]);
      const row = result.rows[0];
      if (!row || !row.is_active) return res.status(401).json({ error: 'invalid_credentials' });
      if (!(await verifyPassword(password, row.password_hash))) return res.status(401).json({ error: 'invalid_password' });
      if (row.tenant_status !== 'active') return res.status(403).json({ error: 'tenant_suspended' });
      if (!row.subscription_status) return res.status(403).json({ error: 'subscription_missing' });
      if (row.subscription_status !== 'active') {
        const code = row.subscription_status === 'suspended' ? 'subscription_suspended'
          : (row.subscription_status === 'expired' ? 'subscription_expired' : 'license_inactive');
        return res.status(403).json({ error: code });
      }
      if (row.starts_at && new Date(row.starts_at).getTime() > Date.now()) return res.status(403).json({ error: 'subscription_not_started' });
      if (row.ends_at && new Date(row.ends_at).getTime() <= Date.now()) return res.status(403).json({ error: 'subscription_expired' });

      let deviceMode = 'cloud_only';
      loginStage = 'database_connect';
      client = await pool.connect();
      loginStage = 'begin_login_transaction';
      await client.query('BEGIN');
      loginStage = 'lock_device_registry';
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`bakry-primary-device:${row.tenant_id}`]);
      if (deviceId) {
        loginStage = 'register_device';
        const existing = await client.query(`SELECT device_mode,revoked_at FROM tenant_devices WHERE tenant_id=$1 AND device_id=$2 FOR UPDATE`, [row.tenant_id, deviceId]);
        if (existing.rowCount && existing.rows[0].revoked_at) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'tenant_device_revoked' });
        }
        // Login must never grant Primary implicitly. Existing explicitly assigned
        // Primary devices retain their mode; every newly registered device starts
        // as cloud_only until an administrator promotes it from Settings.
        if (existing.rowCount) {
          deviceMode = existing.rows[0].device_mode === 'primary' ? 'primary' : 'cloud_only';
          await client.query(`UPDATE tenant_devices SET user_id=$3,device_label=$4,last_seen_at=now() WHERE tenant_id=$1 AND device_id=$2`, [row.tenant_id, deviceId, row.user_id, deviceLabel]);
        } else {
          deviceMode = 'cloud_only';
          await client.query(`INSERT INTO tenant_devices(tenant_id,device_id,user_id,device_label,device_mode) VALUES($1,$2,$3,$4,'cloud_only')`, [row.tenant_id, deviceId, row.user_id, deviceLabel]);
        }
      }
      loginStage = 'create_refresh_session';
      const refreshToken = createTenantRefreshToken();
      const refreshSessionInsert = await client.query(`INSERT INTO tenant_refresh_sessions(tenant_id,user_id,token_hash,device_id,expires_at,last_activity_at)
        VALUES($1,$2,$3,$4,$5,now()) RETURNING id`, [row.tenant_id, row.user_id, sha256(refreshToken), deviceId || null, new Date(Date.now() + TENANT_REFRESH_TTL_MS)]);
      const sessionId = refreshSessionInsert.rows[0]?.id || null;
      const token = signToken({
        type: 'tenant', sub: row.user_id, userId: row.user_id, tenantId: row.tenant_id,
        username: row.username, role: row.role, dataGeneration: Math.max(1, Number(row.data_generation) || 1),
        deviceId: deviceId || null, deviceMode, sessionId
      }, env.JWT_SECRET);
      loginStage = 'commit_login';
      await client.query('COMMIT');
      loginAttempts.delete(loginClientKey(req));
      return res.json({
        token, token_type: 'Bearer', expires_in: 28800,
        refresh_token: refreshToken, refresh_expires_in: Math.floor(TENANT_REFRESH_TTL_MS / 1000),
        device_id: deviceId || null, device_mode: deviceMode,
        user: { id: row.user_id, username: row.username, role: row.role },
        tenant: { id: row.tenant_id, slug: row.slug, name: row.display_name, data_generation: Math.max(1, Number(row.data_generation) || 1), device_id: deviceId || null, device_mode: deviceMode, subscription: { duration_code: row.duration_code, status: row.subscription_status, starts_at: row.starts_at, ends_at: row.ends_at } }
      });
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      const diagnostic = buildTenantLoginFailureDiagnostic(loginStage, error);
      req.tenantLoginFailureDiagnostic = diagnostic;
      console.error(JSON.stringify({
        event: 'tenant_login_failed',
        request_id: req.requestId || null,
        stage: diagnostic.failure_stage,
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: diagnostic.diagnostic_code || null,
        error_severity: typeof error?.severity === 'string' ? error.severity : null,
        timestamp: new Date().toISOString()
      }));
      return next(error);
    } finally { client?.release(); }
  });

  app.post('/api/auth/tenant-refresh', async (req, res, next) => {
    if (!rateLimitLogin(req, res)) return;
    const refreshToken = String(req.body?.refresh_token || '');
    if (refreshToken.length < 48 || refreshToken.length > 256) return res.status(400).json({ error: 'refresh_token_invalid' });
    let client;
    try {
      await ensureTenantDataStateSchema();
      await ensureTenantDevicesSchema();
      client = await pool.connect();
      await client.query('BEGIN');
      const sessionResult = await client.query(`
        SELECT rs.id AS session_id, rs.tenant_id, rs.user_id, rs.device_id, rs.expires_at, rs.last_activity_at, rs.revoked_at,
               td.device_mode, td.revoked_at AS device_revoked_at,
               u.username,u.role,u.is_active,t.slug,t.display_name,t.status AS tenant_status,
               COALESCE(ds.generation,1) AS data_generation,
               s.status AS subscription_status,s.duration_code,s.starts_at,s.ends_at
        FROM tenant_refresh_sessions rs
        JOIN tenant_users u ON u.id=rs.user_id AND u.tenant_id=rs.tenant_id
        JOIN tenants t ON t.id=rs.tenant_id
        LEFT JOIN tenant_devices td ON td.tenant_id=rs.tenant_id AND td.device_id=rs.device_id
        LEFT JOIN tenant_data_state ds ON ds.tenant_id=t.id
        LEFT JOIN LATERAL (SELECT status,duration_code,starts_at,ends_at FROM tenant_subscriptions
          WHERE tenant_id=t.id ORDER BY created_at DESC,id DESC LIMIT 1) s ON TRUE
        WHERE rs.token_hash=$1 AND rs.revoked_at IS NULL AND rs.expires_at>now()
        FOR UPDATE OF rs
      `, [sha256(refreshToken)]);
      const row = sessionResult.rows[0];
      if (!row || !row.is_active || (row.device_id && (!row.device_mode || row.device_revoked_at))) {
        await client.query('ROLLBACK');
        return res.status(401).json({ error: row?.device_id ? 'tenant_device_revoked' : 'refresh_session_invalid' });
      }
      if (!row.last_activity_at || Date.now() - new Date(row.last_activity_at).getTime() >= 60 * 60 * 1000) {
        await client.query('ROLLBACK');
        return res.status(401).json({ error: 'tenant_idle_timeout' });
      }
      if (row.tenant_status !== 'active' || row.subscription_status !== 'active' ||
          (row.starts_at && new Date(row.starts_at).getTime() > Date.now()) ||
          (row.ends_at && new Date(row.ends_at).getTime() <= Date.now())) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'subscription_expired' });
      }
      const nextRefreshToken = createTenantRefreshToken();
      await client.query(`UPDATE tenant_refresh_sessions SET token_hash=$2,last_used_at=now(),expires_at=$3 WHERE id=$1`,
        [row.session_id, sha256(nextRefreshToken), new Date(Date.now() + TENANT_REFRESH_TTL_MS)]);
      const token = signToken({
        type:'tenant', sub:row.user_id, userId:row.user_id, tenantId:row.tenant_id,
        username:row.username, role:row.role, dataGeneration:Math.max(1,Number(row.data_generation)||1),
        deviceId:row.device_id || null, deviceMode:row.device_id ? (row.device_mode || 'cloud_only') : 'cloud_only', sessionId:row.session_id
      }, env.JWT_SECRET);
      await client.query('COMMIT');
      res.set('Cache-Control','no-store');
      return res.json({
        ok:true, token, token_type:'Bearer', expires_in:28800,
        refresh_token:nextRefreshToken, refresh_expires_in:Math.floor(TENANT_REFRESH_TTL_MS/1000),
        device_id:row.device_id || null, device_mode:row.device_id ? (row.device_mode || 'cloud_only') : 'cloud_only',
        user:{id:row.user_id,username:row.username,role:row.role},
        tenant:{id:row.tenant_id,slug:row.slug,name:row.display_name,data_generation:Math.max(1,Number(row.data_generation)||1), device_id:row.device_id || null, device_mode:row.device_id ? (row.device_mode || 'cloud_only') : 'cloud_only',
          subscription:{duration_code:row.duration_code,status:row.subscription_status,starts_at:row.starts_at,ends_at:row.ends_at}}
      });
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(()=>{});
      return next(error);
    } finally { client?.release(); }
  });

  app.post('/api/auth/tenant-activity', requireTenant, async (req, res, next) => {
    try {
      if (!req.tenant.sessionId) return res.json({ ok: true, legacy_session: true });
      const result = await pool.query(`UPDATE tenant_refresh_sessions
        SET last_activity_at=now(), last_used_at=now()
        WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND revoked_at IS NULL
          AND expires_at>now() AND last_activity_at>now()-interval '60 minutes'`,
        [req.tenant.sessionId, req.tenant.id, req.tenant.userId]);
      if (!result.rowCount) return res.status(401).json({ error: 'tenant_idle_timeout' });
      res.set('Cache-Control','no-store');
      return res.json({ ok: true, activity_recorded: true });
    } catch (error) { return next(error); }
  });

  app.post('/api/auth/tenant-logout', requireTenant, async (req, res, next) => {
    try {
      if (req.tenant.sessionId) {
        await pool.query(`UPDATE tenant_refresh_sessions
          SET revoked_at=COALESCE(revoked_at,now())
          WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
          [req.tenant.sessionId, req.tenant.id, req.tenant.userId]);
      }
      res.set('Cache-Control','no-store');
      return res.json({ ok:true, session_revoked:Boolean(req.tenant.sessionId) });
    } catch (error) { return next(error); }
  });

  app.get('/api/auth/me', requireTenant, (req, res) => {
    res.json({ user: { id: req.tenant.userId, username: req.tenant.username, role: req.tenant.role }, tenant: { id: req.tenant.id, slug: req.tenant.slug, name: req.tenant.name, data_generation: req.tenant.dataGeneration, device_id: req.tenant.deviceId, device_mode: req.tenant.deviceMode, subscription: req.tenant.subscription } });
  });

  app.post('/api/tenant/bootstrap-defaults', requireTenant, async (req, res, next) => {
    if (req.tenant.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query('BEGIN');
      transactionOpen = true;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`bakry-tenant-defaults:${req.tenant.id}`]);
      const tenantResult = await client.query('SELECT display_name FROM tenants WHERE id=$1 FOR UPDATE', [req.tenant.id]);
      if (!tenantResult.rowCount) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(404).json({ error: 'tenant_not_found' });
      }
      const seeded = await ensureTenantDefaultRecords(client, req.tenant.id, tenantResult.rows[0].display_name);
      await client.query('COMMIT');
      transactionOpen = false;
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, tenant_id: req.tenant.id, defaults: seeded });
    } catch (error) {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally { client.release(); }
  });

  // Explicitly transfer the single primary-device role. Password confirmation
  // is required; all other registered devices become cloud-only atomically.
  app.post('/api/auth/tenant-device/claim-primary', requireTenant, async (req, res, next) => {
    if (req.tenant.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    const password = String(req.body?.password || '');
    if (!password || password.length > 256 || req.body?.confirm !== true) return res.status(400).json({ error: 'primary_device_confirmation_required' });
    if (!req.tenant.deviceId) return res.status(400).json({ error: 'device_identity_required' });
    let client;
    try {
      await ensureTenantDevicesSchema();
      client = await pool.connect();
      await client.query('BEGIN');
      // Serialize all transfers for this tenant before checking credentials or
      // touching the registry, so concurrent claims cannot create two primaries.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`bakry-primary-device:${req.tenant.id}`]);
      const admin = await client.query(`SELECT password_hash FROM tenant_users WHERE id=$1 AND tenant_id=$2 AND role='admin' AND is_active=true FOR UPDATE`, [req.tenant.userId, req.tenant.id]);
      if (!admin.rowCount || !(await verifyPassword(password, admin.rows[0].password_hash))) {
        await client.query('ROLLBACK');
        return res.status(401).json({ error: 'invalid_password' });
      }
      const current = await client.query(`SELECT device_mode,revoked_at FROM tenant_devices WHERE tenant_id=$1 AND device_id=$2 FOR UPDATE`, [req.tenant.id, req.tenant.deviceId]);
      if (!current.rowCount || current.rows[0].revoked_at) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'tenant_device_revoked' });
      }
      await client.query(`UPDATE tenant_devices SET device_mode='cloud_only' WHERE tenant_id=$1 AND device_mode='primary' AND revoked_at IS NULL AND device_id<>$2`, [req.tenant.id, req.tenant.deviceId]);
      await client.query(`UPDATE tenant_devices SET device_mode='primary',last_seen_at=now(),user_id=$3 WHERE tenant_id=$1 AND device_id=$2`, [req.tenant.id, req.tenant.deviceId, req.tenant.userId]);
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details) VALUES($1,'tenant_primary_device_changed',$2,$3::jsonb)`, [req.tenant.id, req.tenant.username, JSON.stringify({ deviceId: req.tenant.deviceId, deviceLabel: String(req.body?.device_label || 'Bakry device').slice(0,100) })]);
      const token = signToken({ type:'tenant', sub:req.tenant.userId, userId:req.tenant.userId, tenantId:req.tenant.id, username:req.tenant.username, role:req.tenant.role, dataGeneration:req.tenant.dataGeneration, deviceId:req.tenant.deviceId, deviceMode:'primary', sessionId:req.tenant.sessionId || undefined }, env.JWT_SECRET);
      await client.query('COMMIT');
      res.set('Cache-Control','no-store');
      return res.json({ ok:true, token, device_id:req.tenant.deviceId, device_mode:'primary', tenant:{ id:req.tenant.id, slug:req.tenant.slug, name:req.tenant.name, data_generation:req.tenant.dataGeneration, device_id:req.tenant.deviceId, device_mode:'primary', subscription:req.tenant.subscription } });
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(()=>{});
      return next(error);
    } finally { client?.release(); }
  });

  // Per-tenant storage/backup preferences. PostgreSQL remains the production engine;
  // SQLite and MySQL can be selected as future targets without switching live storage.
  app.get('/api/settings/storage', requireTenant, async (req, res, next) => {
    if (req.tenant.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    try {
      await ensureTenantSettingsSchema();
      const result = await pool.query('SELECT settings FROM tenant_app_settings WHERE tenant_id=$1', [req.tenant.id]);
      const saved = result.rows[0]?.settings || {};
      const db = saved.db || {};
      const backup = saved.backup || {};
      return res.json({
        current_engine: 'postgres',
        db: {
          preferred_engine: DATABASE_ENGINES.has(db.preferred_engine) ? db.preferred_engine : 'postgres',
          sqlite_file: db.sqlite_file || 'bakry-erp.db', host: db.host || '',
          port: db.port || (db.preferred_engine === 'mysql' ? 3306 : 5432),
          database: db.database || '', user: db.user || '',
          password_configured: Boolean(db.password_encrypted)
        },
        backup: {
          backup_local_enable: backup.backup_local_enable !== false,
          backup_cloud_enable: Boolean(backup.backup_cloud_enable),
          backup_cloud_provider: backup.backup_cloud_provider || 'r2',
          webhook_url: '',
          webhook_url_configured: Boolean(backup.webhook_url_encrypted || backup.webhook_url), s3_endpoint: backup.s3_endpoint || '',
          s3_bucket: backup.s3_bucket || '', s3_region: backup.s3_region || 'auto',
          s3_credentials_configured: Boolean(backup.s3_access_key_encrypted && backup.s3_secret_key_encrypted),
          r2_binding_available: Boolean(env.BAKRY_BACKUPS)
        },
        last_backup_at: saved.last_backup_at || null,
        last_backup_result: saved.last_backup_result || null
      });
    } catch (error) { return next(error); }
  });

  app.put('/api/settings/storage', requireTenant, async (req, res, next) => {
    if (req.tenant.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    try {
      await ensureTenantSettingsSchema();
      const body = req.body || {};
      const dbInput = body.db || {};
      const backupInput = body.backup || {};
      const preferredEngine = String(dbInput.preferred_engine || 'postgres').toLowerCase();
      if (!DATABASE_ENGINES.has(preferredEngine)) return res.status(400).json({ error: 'database_engine_invalid' });
      const oldResult = await pool.query('SELECT settings FROM tenant_app_settings WHERE tenant_id=$1', [req.tenant.id]);
      const old = oldResult.rows[0]?.settings || {};
      const oldDb = old.db || {};
      const oldBackup = old.backup || {};
      const webhookUrl = String(backupInput.webhook_url || (oldBackup.webhook_url_encrypted
        ? decryptSetting(oldBackup.webhook_url_encrypted, env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET)
        : (oldBackup.webhook_url || ''))).trim();
      const provider = String(backupInput.backup_cloud_provider || oldBackup.backup_cloud_provider || 'r2');
      if (!['s3', 'webhook', 'r2'].includes(provider)) return res.status(400).json({ error: 'backup_provider_invalid' });
      const cloudEnabled = backupInput.backup_cloud_enable === true;
      if (cloudEnabled && provider === 'r2' && !env.BAKRY_BACKUPS) return res.status(503).json({ error: 'r2_binding_unavailable' });
      const backup = {
        backup_local_enable: backupInput.backup_local_enable !== false,
        backup_cloud_enable: cloudEnabled,
        backup_cloud_provider: provider,
        webhook_url_encrypted: webhookUrl
          ? encryptSetting(webhookUrl, env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET)
          : '',
        s3_endpoint: String(backupInput.s3_endpoint || '').trim(),
        s3_bucket: String(backupInput.s3_bucket || '').trim(),
        s3_region: String(backupInput.s3_region || 'auto').trim(),
        s3_access_key_encrypted: backupInput.s3_access_key
          ? encryptSetting(String(backupInput.s3_access_key).trim(), env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET)
          : (oldBackup.s3_access_key_encrypted || ''),
        s3_secret_key_encrypted: backupInput.s3_secret_key
          ? encryptSetting(String(backupInput.s3_secret_key), env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET)
          : (oldBackup.s3_secret_key_encrypted || '')
      };
      if (cloudEnabled && provider === 's3') {
        if (!backup.s3_endpoint || !backup.s3_bucket || !backup.s3_access_key_encrypted || !backup.s3_secret_key_encrypted) {
          return res.status(400).json({ error: 's3_backup_config_incomplete' });
        }
      }
      if (cloudEnabled && provider === 'webhook') {
        await validateWebhookUrl(webhookUrl);
      }
      const db = {
        preferred_engine: preferredEngine,
        sqlite_file: String(dbInput.sqlite_file || 'bakry-erp.db').trim().slice(0, 160),
        host: String(dbInput.host || '').trim().slice(0, 255),
        port: Number.isInteger(Number(dbInput.port)) && Number(dbInput.port) > 0 && Number(dbInput.port) <= 65535 ? Number(dbInput.port) : null,
        database: String(dbInput.database || '').trim().slice(0, 128),
        user: String(dbInput.user || '').trim().slice(0, 128),
        password_encrypted: dbInput.password
          ? encryptSetting(String(dbInput.password), env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET)
          : (oldDb.password_encrypted || '')
      };
      const updated = { ...old, db, backup };
      await pool.query(`
        INSERT INTO tenant_app_settings(tenant_id,settings,updated_at) VALUES($1,$2::jsonb,now())
        ON CONFLICT(tenant_id) DO UPDATE SET settings=EXCLUDED.settings,updated_at=now()
      `, [req.tenant.id, JSON.stringify(updated)]);
      await pool.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details)
        VALUES($1,'storage_settings_updated',$2,$3::jsonb)`, [req.tenant.id, req.tenant.username, JSON.stringify({ preferredEngine, localBackup: backup.backup_local_enable, cloudBackup: cloudEnabled, provider })]);
      return res.json({ success: true, current_engine: 'postgres', preferred_engine: preferredEngine,
        engine_note: preferredEngine === 'postgres' ? 'PostgreSQL هو محرك التشغيل الحالي.' : 'تم حفظ اختيار المحرك للمستقبل؛ التشغيل الفعلي ما زال على PostgreSQL.',
        backup: { backup_local_enable: backup.backup_local_enable, backup_cloud_enable: backup.backup_cloud_enable,
          backup_cloud_provider: backup.backup_cloud_provider, s3_credentials_configured: Boolean(backup.s3_access_key_encrypted && backup.s3_secret_key_encrypted), r2_binding_available: Boolean(env.BAKRY_BACKUPS) } });
    } catch (error) { return next(error); }
  });

  app.post('/api/settings/db/test', requireTenant, async (req, res, next) => {
    if (req.tenant.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    const requestedEngine = String(req.body?.engine || 'postgres').toLowerCase();
    if (!DATABASE_ENGINES.has(requestedEngine)) return res.status(400).json({ error: 'database_engine_invalid' });
    if (requestedEngine !== 'postgres') return res.status(409).json({ success: false, error: 'engine_not_enabled_yet', current_engine: 'postgres', requested_engine: requestedEngine });
    try { await pool.query('SELECT 1'); return res.json({ success: true, engine: 'postgres', message: 'اتصال PostgreSQL الفعلي يعمل بنجاح.' }); }
    catch (error) { return next(error); }
  });

  app.post('/api/settings/backups/cloud', requireTenant, async (req, res, next) => {
    if (req.tenant.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    try {
      await ensureTenantSettingsSchema();
      const settingsResult = await pool.query('SELECT settings FROM tenant_app_settings WHERE tenant_id=$1', [req.tenant.id]);
      const saved = settingsResult.rows[0]?.settings || {};
      const config = saved.backup || {};
      if (!config.backup_cloud_enable) return res.status(409).json({ error: 'cloud_backup_disabled' });
      const markerResult = await pool.query(`
        SELECT COALESCE(settings #>> '{backup,last_data_change_at}',
          (SELECT MAX(updated_at)::text FROM app_records WHERE tenant_id=$1)) AS data_change_at
        FROM tenant_app_settings WHERE tenant_id=$1
      `, [req.tenant.id]);
      const dataChangeAt = markerResult.rows[0]?.data_change_at || null;
      const tenantResult = await pool.query('SELECT id,slug,display_name FROM tenants WHERE id=$1', [req.tenant.id]);
      if (!tenantResult.rowCount) return res.status(404).json({ error: 'tenant_not_found' });
      const recordsResult = await pool.query(`
        SELECT store_name,record_uuid,record_data,revision,created_at,updated_at,deleted_at
        FROM app_records WHERE tenant_id=$1 ORDER BY store_name,created_at,record_uuid
      `, [req.tenant.id]);
      const backupPayload = {
        format: 'bakry-erp-tenant-backup', format_version: 1,
        exported_at: new Date().toISOString(),
        tenant: tenantResult.rows[0],
        record_count: recordsResult.rowCount,
        records: recordsResult.rows
      };
      const uploadConfig = {
        ...config, tenant_id: req.tenant.id,
        s3_access_key: decryptSetting(config.s3_access_key_encrypted, env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET),
        s3_secret_key: decryptSetting(config.s3_secret_key_encrypted, env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET),
        webhook_url: config.webhook_url_encrypted
          ? decryptSetting(config.webhook_url_encrypted, env.BACKUP_ENCRYPTION_KEY || env.JWT_SECRET)
          : (config.webhook_url || '')
      };
      const uploaded = await uploadCloudBackup(uploadConfig, backupPayload, { r2Bucket: env.BAKRY_BACKUPS });
      const completedAt = new Date().toISOString();
      const backupResult = { destination: uploaded.destination, object_key: uploaded.object_key, record_count: recordsResult.rowCount, bytes: uploaded.bytes, data_change_at: dataChangeAt || completedAt };
      await pool.query(`
        UPDATE tenant_app_settings SET settings=
          jsonb_set(
            jsonb_set(
              jsonb_set(COALESCE(settings,'{}'::jsonb), '{last_backup_at}', to_jsonb($2::text), true),
              '{last_backup_result}', $4::jsonb, true
            ),
            '{backup,last_backup_data_change_at}', to_jsonb($3::text), true
          ), updated_at=now()
        WHERE tenant_id=$1
      `, [req.tenant.id, completedAt, dataChangeAt || completedAt, JSON.stringify(backupResult)]);
      await pool.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details)
        VALUES($1,'tenant_cloud_backup_completed',$2,$3::jsonb)`, [req.tenant.id, req.tenant.username, JSON.stringify(backupResult)]);
      return res.json({ success: true, completed_at: completedAt, ...uploaded, record_count: recordsResult.rowCount, data_change_at: dataChangeAt || completedAt });
    } catch (error) {
      const known = new Set(['backup_too_large','backup_provider_invalid','r2_binding_unavailable','r2_tenant_identity_missing','r2_upload_failed','s3_endpoint_invalid','s3_bucket_invalid','s3_credentials_missing','webhook_url_invalid','webhook_url_must_be_public_https','webhook_host_unresolved']);
      if (known.has(error.message) || /^(backup_upload_failed_|backup_upload_timeout|backup_upload_network_error)/.test(error.message)) return res.status(502).json({ error: error.message });
      return next(error);
    }
  });

  app.post('/api/owner/activation-codes', requireOwner, async (req, res, next) => {
    const duration = String(req.body?.duration || '');
    const monthMode = req.body?.monthMode ?? null;
    const userLimitProvided = Object.prototype.hasOwnProperty.call(req.body || {}, 'userLimit');
    const userLimit = req.body?.userLimit;
    if (!DURATIONS.has(duration)) return res.status(400).json({ error: 'invalid_duration' });
    if (duration.startsWith('month_') && !['calendar', '30_days'].includes(monthMode)) {
      return res.status(400).json({ error: 'month_mode_required', allowed: ['calendar', '30_days'] });
    }
    if (!userLimitProvided || !(userLimit === 'unlimited' || (Number.isInteger(userLimit) && userLimit >= 1))) {
      return res.status(400).json({ error: 'user_limit_decision_required', allowed: 'positive_integer_or_unlimited' });
    }
    const userLimitUnlimited = userLimit === 'unlimited';
    const finiteUserLimit = userLimitUnlimited ? null : userLimit;
    const code = generateActivationCode();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        INSERT INTO activation_codes (code_hash, code_hint, duration_code, month_mode, user_limit, user_limit_unlimited, status, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,'unused',$7)
        RETURNING id, duration_code, month_mode, user_limit, user_limit_unlimited, status, created_at
      `, [sha256(normalizeCode(code)), code.slice(-4), duration, monthMode, finiteUserLimit, userLimitUnlimited, req.owner.sub]);
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details) VALUES(NULL,'activation_code_created',$1,$2::jsonb)`, [req.owner.sub, JSON.stringify({ codeId: result.rows[0].id, codeHint: code.slice(-4), duration, monthMode, userLimit })]);
      await client.query('COMMIT');
      return res.status(201).json({ code, activation: result.rows[0], warning: 'يظهر الكود مرة واحدة فقط. احتفظ به في مكان آمن.' });
    } catch (error) {
      await client.query('ROLLBACK');
      return next(error);
    } finally { client.release(); }
  });

  app.post('/api/owner/activation-codes/:codeId/cancel', requireOwner, async (req, res, next) => {
    if (!UUID_RE.test(req.params.codeId)) return res.status(400).json({ error: 'invalid_code_id' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE activation_codes SET status='cancelled'
        WHERE id=$1 AND status='unused'
        RETURNING id, code_hint, duration_code, status, created_at
      `, [req.params.codeId]);
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'code_not_unused_or_not_found' });
      }
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details) VALUES(NULL,'activation_code_cancelled',$1,$2::jsonb)`, [req.owner.sub, JSON.stringify({ codeId: result.rows[0].id, codeHint: result.rows[0].code_hint })]);
      await client.query('COMMIT');
      return res.json({ activation: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      return next(error);
    } finally { client.release(); }
  });

  app.get('/api/owner/activation-codes', requireOwner, async (_req, res, next) => {
    try {
      const result = await pool.query(`
        SELECT id, code_hint, duration_code, month_mode, user_limit, user_limit_unlimited, status, tenant_id, created_at, activated_at
        FROM activation_codes ORDER BY created_at DESC LIMIT 500
      `);
      return res.json({ items: result.rows });
    } catch (error) {
      console.error(JSON.stringify({
        event: 'owner_activation_code_list_failed', request_id: _req.requestId || null,
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: typeof error?.code === 'string' ? error.code : null,
        timestamp: new Date().toISOString()
      }));
      return next(error);
    }
  });

  // One-time, owner-only provisioning for the first tenant on a newly prepared Neon database.
  // It refuses to run if any tenant or business/sync data already exists, preventing accidental
  // duplicate tenants or silently attaching legacy records to the wrong business.
  app.get('/api/owner/initial-tenant-status', requireOwner, async (_req, res, next) => {
    try {
      const result = await pool.query(`
        SELECT
          (SELECT COUNT(*)::bigint FROM tenants) AS tenant_count,
          (SELECT COUNT(*)::bigint FROM app_records) AS app_record_count,
          (SELECT COUNT(*)::bigint FROM sync_operations) AS sync_operation_count
      `);
      const counts = {
        tenants: Number(result.rows[0]?.tenant_count || 0),
        app_records: Number(result.rows[0]?.app_record_count || 0),
        sync_operations: Number(result.rows[0]?.sync_operation_count || 0)
      };
      const available = counts.tenants === 0 && counts.app_records === 0 && counts.sync_operations === 0;
      return res.json({
        ok: true,
        can_create_initial_tenant: available,
        counts,
        reason: available ? 'empty_neon_ready' : 'database_already_initialized'
      });
    } catch (error) { return next(error); }
  });

  app.post('/api/owner/tenants/initial', requireOwner, async (req, res, next) => {
    const body = req.body || {};
    let identity;
    try { identity = normalizeTenantIdentity(body); }
    catch (error) { return res.status(400).json({ error: error.code || 'invalid_tenant_identity' }); }

    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const duration = String(body.duration || '');
    const monthMode = body.monthMode ?? null;
    const userLimit = body.userLimit;
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) return res.status(400).json({ error: 'invalid_admin_username' });
    if (password.length < 10 || password.length > 256) return res.status(400).json({ error: 'invalid_admin_password' });
    if (!DURATIONS.has(duration)) return res.status(400).json({ error: 'invalid_duration' });
    if (duration.startsWith('month_') && !['calendar', '30_days'].includes(monthMode)) {
      return res.status(400).json({ error: 'month_mode_required' });
    }
    if (!(userLimit === 'unlimited' || (Number.isInteger(userLimit) && userLimit >= 1 && userLimit <= 10000))) {
      return res.status(400).json({ error: 'user_limit_decision_required' });
    }
    if (body.confirmInitialProvisioning !== true) return res.status(400).json({ error: 'initial_provisioning_confirmation_required' });

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query('BEGIN');
      transactionOpen = true;
      // Serialize first-tenant setup requests so two owner tabs cannot both pass the empty check.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('bakry-erp-initial-tenant-provisioning', 0))");
      const existing = await client.query(`
        SELECT
          (SELECT COUNT(*)::bigint FROM tenants) AS tenant_count,
          (SELECT COUNT(*)::bigint FROM app_records) AS app_record_count,
          (SELECT COUNT(*)::bigint FROM sync_operations) AS sync_operation_count
      `);
      const counts = {
        tenants: Number(existing.rows[0]?.tenant_count || 0),
        app_records: Number(existing.rows[0]?.app_record_count || 0),
        sync_operations: Number(existing.rows[0]?.sync_operation_count || 0)
      };
      if (counts.tenants || counts.app_records || counts.sync_operations) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'initial_provisioning_not_available', counts });
      }
      await assertTenantDisplayNameAvailable(client, identity.displayName);

      const tenantId = randomUUID();
      const userId = randomUUID();
      const startsAt = new Date();
      const endsAt = calculateSubscriptionEnd(startsAt, duration, monthMode);
      const passwordHash = await hashPassword(password);
      const userLimitUnlimited = userLimit === 'unlimited';
      const finiteUserLimit = userLimitUnlimited ? null : userLimit;

      await client.query(
        `INSERT INTO tenants(id,slug,display_name,status) VALUES($1,$2,$3,'active')`,
        [tenantId, identity.slug, identity.displayName]
      );
      await client.query(`
        INSERT INTO tenant_subscriptions(
          tenant_id,duration_code,month_mode,starts_at,ends_at,status,user_limit,user_limit_unlimited,created_by
        ) VALUES($1,$2,$3,$4,$5,'active',$6,$7,$8)
      `, [tenantId, duration, duration.startsWith('month_') ? monthMode : null, startsAt, endsAt,
        finiteUserLimit, userLimitUnlimited, req.owner.sub]);
      await client.query(`
        INSERT INTO tenant_users(id,tenant_id,username,password_hash,role,is_active)
        VALUES($1,$2,$3,$4,'admin',true)
      `, [userId, tenantId, username, passwordHash]);
      await ensureTenantDefaultRecords(client, tenantId, identity.displayName);
      await client.query(`
        INSERT INTO license_audit_events(tenant_id,action,actor,details)
        VALUES($1,'initial_tenant_provisioned',$2,$3::jsonb)
      `, [tenantId, req.owner.sub, JSON.stringify({
        slug: identity.slug,
        username,
        duration,
        user_limit: finiteUserLimit,
        user_limit_unlimited: userLimitUnlimited
      })]);
      await client.query('COMMIT');
      transactionOpen = false;
      loginAttempts.delete(loginClientKey(req));
      res.set('Cache-Control', 'no-store');
      return res.status(201).json({
        ok: true,
        tenant: { id: tenantId, slug: identity.slug, display_name: identity.displayName, status: 'active' },
        user: { id: userId, username, role: 'admin', is_active: true },
        subscription: {
          duration_code: duration,
          month_mode: duration.startsWith('month_') ? monthMode : null,
          starts_at: startsAt,
          ends_at: endsAt,
          status: 'active',
          user_limit: finiteUserLimit,
          user_limit_unlimited: userLimitUnlimited
        },
        note: 'تم إنشاء أول منشأة ومديرها واشتراكها. كلمة المرور لا تُعاد في الاستجابة.'
      });
    } catch (error) {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
      if (error?.code === '23505') return res.status(409).json({ error: 'tenant_slug_already_exists' });
      if (error?.code === 'tenant_name_already_exists') return res.status(409).json({ error: error.code, existing_tenant_slug: error.existingTenantSlug || null });
      return next(error);
    } finally { client.release(); }
  });

  // Standard owner-only tenant provisioning. Unlike /initial, this route is
  // intentionally available after the first tenant exists. Tenant, admin and
  // subscription are committed atomically so no partial account can be created.
  app.post('/api/owner/tenants', requireOwner, async (req, res, next) => {
    const body = req.body || {};
    let identity;
    try { identity = normalizeTenantIdentity(body); }
    catch (error) { return res.status(400).json({ error: error.code || 'invalid_tenant_identity' }); }

    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const duration = String(body.duration || '');
    const monthMode = body.monthMode ?? null;
    const userLimit = body.userLimit;
    const allowedTenantDurations = new Set([...DURATIONS, 'trial_2days']);
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) return res.status(400).json({ error: 'invalid_admin_username' });
    if (password.length < 10 || password.length > 256) return res.status(400).json({ error: 'invalid_admin_password' });
    if (!allowedTenantDurations.has(duration)) return res.status(400).json({ error: 'invalid_duration' });
    if (duration.startsWith('month_') && !['calendar', '30_days'].includes(monthMode)) {
      return res.status(400).json({ error: 'month_mode_required' });
    }
    if (!(userLimit === 'unlimited' || (Number.isInteger(userLimit) && userLimit >= 1 && userLimit <= 10000))) {
      return res.status(400).json({ error: 'user_limit_decision_required' });
    }

    let client;
    let transactionOpen = false;
    try {
      await ensureTenantDataStateSchema();
      client = await pool.connect();
      await client.query('BEGIN');
      transactionOpen = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('bakry-erp-tenant-provisioning', 0))");
      await assertTenantDisplayNameAvailable(client, identity.displayName);

      const tenantId = randomUUID();
      const userId = randomUUID();
      const startsAt = new Date();
      const endsAt = calculateSubscriptionEnd(startsAt, duration, monthMode);
      const passwordHash = await hashPassword(password);
      const userLimitUnlimited = userLimit === 'unlimited';
      const finiteUserLimit = userLimitUnlimited ? null : userLimit;

      await client.query(
        `INSERT INTO tenants(id,slug,display_name,status) VALUES($1,$2,$3,'active')`,
        [tenantId, identity.slug, identity.displayName]
      );
      await client.query(`
        INSERT INTO tenant_subscriptions(
          tenant_id,duration_code,month_mode,starts_at,ends_at,status,user_limit,user_limit_unlimited,created_by
        ) VALUES($1,$2,$3,$4,$5,'active',$6,$7,$8)
      `, [tenantId, duration, duration.startsWith('month_') ? monthMode : null, startsAt, endsAt,
        finiteUserLimit, userLimitUnlimited, req.owner.sub]);
      await client.query(`
        INSERT INTO tenant_users(id,tenant_id,username,password_hash,role,is_active)
        VALUES($1,$2,$3,$4,'admin',true)
      `, [userId, tenantId, username, passwordHash]);
      await ensureTenantDefaultRecords(client, tenantId, identity.displayName);
      await client.query(`
        INSERT INTO tenant_data_state(tenant_id,generation,updated_at) VALUES($1,1,now())
        ON CONFLICT(tenant_id) DO NOTHING
      `, [tenantId]);
      await client.query(`
        INSERT INTO license_audit_events(tenant_id,action,actor,details)
        VALUES($1,'tenant_provisioned',$2,$3::jsonb)
      `, [tenantId, req.owner.sub, JSON.stringify({
        slug: identity.slug,
        username,
        duration,
        month_mode: duration.startsWith('month_') ? monthMode : null,
        user_limit: finiteUserLimit,
        user_limit_unlimited: userLimitUnlimited
      })]);
      await client.query('COMMIT');
      transactionOpen = false;
      loginAttempts.delete(loginClientKey(req));
      res.set('Cache-Control', 'no-store');
      return res.status(201).json({
        ok: true,
        tenant: { id: tenantId, slug: identity.slug, display_name: identity.displayName, status: 'active' },
        user: { id: userId, username, role: 'admin', is_active: true },
        subscription: {
          duration_code: duration,
          month_mode: duration.startsWith('month_') ? monthMode : null,
          starts_at: startsAt,
          ends_at: endsAt,
          status: 'active',
          user_limit: finiteUserLimit,
          user_limit_unlimited: userLimitUnlimited
        },
        note: duration === 'trial_2days'
          ? 'تم إنشاء منشأة تجريبية صالحة لمدة 48 ساعة. كلمة المرور لا تُعاد في الاستجابة.'
          : 'تم إنشاء المنشأة والمدير والاشتراك داخل معاملة واحدة. كلمة المرور لا تُعاد في الاستجابة.'
      });
    } catch (error) {
      if (transactionOpen && client) await client.query('ROLLBACK').catch(() => {});
      if (error?.code === '23505') return res.status(409).json({ error: 'tenant_slug_already_exists' });
      if (error?.code === 'tenant_name_already_exists') return res.status(409).json({ error: error.code, existing_tenant_slug: error.existingTenantSlug || null });
      return next(error);
    } finally { client?.release(); }
  });

  app.post('/api/owner/tenants/trial', requireOwner, async (req, res, next) => {
    const body = req.body || {};
    let identity;
    try { identity = normalizeTenantIdentity(body); }
    catch (error) { return res.status(400).json({ error: error.code || 'invalid_tenant_identity' }); }
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const userLimit = Number(body.userLimit || 5);
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) return res.status(400).json({ error: 'invalid_admin_username' });
    if (password.length < 10 || password.length > 256) return res.status(400).json({ error: 'invalid_admin_password' });
    if (!Number.isInteger(userLimit) || userLimit < 1 || userLimit > 10000) return res.status(400).json({ error: 'user_limit_decision_required' });
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query('BEGIN'); transactionOpen = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('bakry-erp-tenant-trial-provisioning',0))");
      await assertTenantDisplayNameAvailable(client, identity.displayName);
      const tenantId = randomUUID(); const userId = randomUUID();
      const startsAt = new Date(); const endsAt = new Date(startsAt.getTime() + 2 * 24 * 60 * 60 * 1000);
      const passwordHash = await hashPassword(password);
      await client.query(`INSERT INTO tenants(id,slug,display_name,status) VALUES($1,$2,$3,'active')`, [tenantId,identity.slug,identity.displayName]);
      await client.query(`INSERT INTO tenant_subscriptions(tenant_id,duration_code,starts_at,ends_at,status,user_limit,user_limit_unlimited,created_by)
        VALUES($1,'trial_2days',$2,$3,'active',$4,false,$5)`, [tenantId,startsAt,endsAt,userLimit,req.owner.sub]);
      await client.query(`INSERT INTO tenant_users(id,tenant_id,username,password_hash,role,is_active) VALUES($1,$2,$3,$4,'admin',true)`, [userId,tenantId,username,passwordHash]);
      await ensureTenantDefaultRecords(client, tenantId, identity.displayName);
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details) VALUES($1,'trial_tenant_created',$2,$3::jsonb)`,
        [tenantId,req.owner.sub,JSON.stringify({slug:identity.slug,username,duration:'trial_2days',user_limit:userLimit,ends_at:endsAt})]);
      await client.query('COMMIT'); transactionOpen = false;
      res.set('Cache-Control','no-store');
      return res.status(201).json({ok:true,tenant:{id:tenantId,slug:identity.slug,display_name:identity.displayName,status:'active'},
        user:{id:userId,username,role:'admin'},subscription:{duration_code:'trial_2days',status:'active',starts_at:startsAt,ends_at:endsAt,user_limit:userLimit},
        note:'تم إنشاء منشأة تجريبية صالحة لمدة 48 ساعة. كلمة المرور لا تُعاد في الاستجابة.'});
    } catch (error) {
      if (transactionOpen) await client.query('ROLLBACK').catch(()=>{});
      if (error?.code === '23505') return res.status(409).json({ error: 'tenant_slug_already_exists' });
      if (error?.code === 'tenant_name_already_exists') return res.status(409).json({ error:error.code, existing_tenant_slug:error.existingTenantSlug||null });
      return next(error);
    } finally { client.release(); }
  });

  app.get('/api/owner/tenants', requireOwner, async (_req, res, next) => {
    try {
      const result = await pool.query(`
        SELECT t.id, t.slug, t.display_name, t.status, t.created_at,
               s.duration_code, s.status AS subscription_status, s.starts_at, s.ends_at, s.user_limit, s.user_limit_unlimited,
               CASE
                 WHEN t.status <> 'active' THEN t.status
                 WHEN s.id IS NULL THEN 'no_subscription'
                 WHEN s.status <> 'active' THEN s.status
                 WHEN s.starts_at IS NOT NULL AND s.starts_at > now() THEN 'not_started'
                 WHEN s.ends_at IS NOT NULL AND s.ends_at <= now() THEN 'expired'
                 ELSE 'active'
               END AS effective_status,
               (SELECT COUNT(*)::int FROM tenant_users u WHERE u.tenant_id=t.id AND u.is_active=true) AS active_users
        FROM tenants t
        LEFT JOIN LATERAL (SELECT * FROM tenant_subscriptions WHERE tenant_id=t.id ORDER BY created_at DESC, id DESC LIMIT 1) s ON TRUE
        ORDER BY t.created_at DESC
      `);
      return res.json({ items: result.rows });
    } catch (error) { return next(error); }
  });

  app.patch('/api/owner/tenants/:tenantId/identity', requireOwner, async (req, res, next) => {
    if (!UUID_RE.test(req.params.tenantId)) return res.status(400).json({ error: 'invalid_tenant_id' });
    let identity;
    try { identity = normalizeTenantIdentity(req.body || {}); }
    catch (error) { return res.status(400).json({ error: error.code || 'invalid_tenant_identity' }); }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const before = await client.query('SELECT id,slug,display_name FROM tenants WHERE id=$1 FOR UPDATE', [req.params.tenantId]);
      if (!before.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'tenant_not_found' }); }
      await assertTenantDisplayNameAvailable(client, identity.displayName, req.params.tenantId);
      const updated = await client.query(`UPDATE tenants SET slug=$2,display_name=$3,updated_at=now()
        WHERE id=$1 RETURNING id,slug,display_name,status,updated_at`, [req.params.tenantId, identity.slug, identity.displayName]);
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details)
        VALUES($1,'tenant_identity_updated',$2,$3::jsonb)`, [req.params.tenantId, req.owner.sub,
          JSON.stringify({ previous: { slug: before.rows[0].slug, display_name: before.rows[0].display_name }, current: identity })]);
      await client.query('COMMIT');
      return res.json({ success: true, tenant: updated.rows[0], note: 'تغير كود المنشأة؛ استخدم الكود الجديد عند تسجيل الدخول القادم. جلسات المستخدمين الحالية لا تتغير.' });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') return res.status(409).json({ error: 'tenant_slug_already_exists' });
      if (error.code === 'tenant_name_already_exists') return res.status(409).json({ error: error.code, existing_tenant_slug: error.existingTenantSlug || null });
      return next(error);
    } finally { client.release(); }
  });

  app.delete('/api/owner/tenants/:tenantId', requireOwner, async (req, res, next) => {
    const tenantId = String(req.params.tenantId || '').trim();
    if (!UUID_RE.test(tenantId)) return res.status(400).json({ error: 'invalid_tenant_id' });
    const tenantCode = String(req.body?.tenantCode || '').trim().toLowerCase();
    const adminUsername = String(req.body?.adminUsername || '').trim();
    const confirmation = String(req.body?.confirmation || '').trim();
    if (!tenantCode || !adminUsername || confirmation !== 'DELETE') {
      return res.status(400).json({ error: 'tenant_delete_confirmation_required' });
    }

    const client = await pool.connect();
    let transactionOpen = false;
    let r2Cleanup = null;
    try {
      await ensureTenantSettingsSchema();
      await ensureTenantDataStateSchema();
      await client.query('BEGIN');
      transactionOpen = true;
      const tenantResult = await client.query('SELECT id,slug,display_name FROM tenants WHERE id=$1 FOR UPDATE', [tenantId]);
      if (!tenantResult.rowCount) {
        await client.query('ROLLBACK'); transactionOpen = false;
        return res.status(404).json({ error: 'tenant_not_found' });
      }
      const tenant = tenantResult.rows[0];
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`bakry-erp-tenant-name:${normalizeTenantDisplayNameKey(tenant.display_name)}`]);
      if (tenantCode !== String(tenant.slug).toLowerCase()) {
        await client.query('ROLLBACK'); transactionOpen = false;
        return res.status(403).json({ error: 'tenant_delete_code_mismatch' });
      }
      const adminResult = await client.query(`
        SELECT id FROM tenant_users
        WHERE tenant_id=$1 AND role='admin' AND username=$2
        ORDER BY created_at ASC LIMIT 1
      `, [tenantId, adminUsername]);
      if (!adminResult.rowCount) {
        await client.query('ROLLBACK'); transactionOpen = false;
        return res.status(403).json({ error: 'tenant_delete_admin_mismatch' });
      }

      // Delete only this tenant's backup namespace. If the R2 binding is absent or cleanup fails,
      // abort the Neon transaction and keep the tenant itself intact.
      try { r2Cleanup = await deleteTenantR2Backups(tenantId); }
      catch (r2Error) {
        await client.query('ROLLBACK'); transactionOpen = false;
        const code = ['r2_binding_unavailable','r2_cleanup_page_limit','r2_cleanup_cursor_invalid','r2_cleanup_too_many_objects'].includes(r2Error?.message)
          ? r2Error.message : 'r2_cleanup_failed';
        return res.status(503).json({ error: code, tenant_preserved: true, r2_deleted_before_failure: Number(r2Error?.deletedObjects || 0) });
      }

      const counts = {};
      for (const [key, table] of [
        ['records','app_records'], ['sync_operations','sync_operations'],
        ['settings','tenant_app_settings'], ['data_state','tenant_data_state'],
        ['activation_codes','activation_codes'], ['license_audit_events','license_audit_events'],
        ['users','tenant_users'], ['subscriptions','tenant_subscriptions']
      ]) {
        const removed = await client.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
        counts[key] = removed.rowCount || 0;
      }
      const removedTenant = await client.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
      if (!removedTenant.rowCount) throw new Error('tenant_delete_commit_missing');
      await client.query('COMMIT');
      transactionOpen = false;
      return res.json({
        ok: true,
        deleted: true,
        tenant_id: tenantId,
        tenant_slug: tenant.slug,
        display_name: tenant.display_name,
        neon: counts,
        r2: { prefix: r2Cleanup.prefix, deleted_objects: r2Cleanup.deletedObjects, pages: r2Cleanup.pages },
        note: 'تم حذف المنشأة وحساباتها واشتراكاتها وسجلاتها السحابية ونسخ R2 التابعة لمعرّفها. لم تُحذف السجلات القديمة غير المنسوبة لأي منشأة.'
      });
    } catch (error) {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
      if (error?.code === '23503') return res.status(409).json({ error: 'tenant_delete_dependency_conflict', tenant_preserved: true, r2_deleted_before_failure: Number(r2Cleanup?.deletedObjects || 0) });
      if (r2Cleanup) return res.status(503).json({ error: 'tenant_delete_neon_commit_failed_after_r2', tenant_preserved: true, r2_deleted_before_failure: Number(r2Cleanup.deletedObjects || 0) });
      return next(error);
    } finally { client.release(); }
  });

  app.post('/api/owner/tenants/:tenantId/suspend', requireOwner, async (req, res, next) => {
    if (!UUID_RE.test(req.params.tenantId)) return res.status(400).json({ error: 'invalid_tenant_id' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const update = await client.query("UPDATE tenants SET status='suspended', updated_at=now() WHERE id=$1 RETURNING id", [req.params.tenantId]);
      if (!update.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'tenant_not_found' }); }
      await client.query("UPDATE tenant_subscriptions SET status='suspended' WHERE tenant_id=$1 AND status='active'", [req.params.tenantId]);
      await client.query(`INSERT INTO license_audit_events(tenant_id, action, actor, details) VALUES($1,'tenant_suspended',$2,'{}'::jsonb)`, [req.params.tenantId, req.owner.sub]);
      await client.query('COMMIT');
      return res.json({ ok: true, tenant_id: req.params.tenantId, status: 'suspended' });
    } catch (error) { await client.query('ROLLBACK'); return next(error); }
    finally { client.release(); }
  });

  app.post('/api/owner/tenants/:tenantId/user-limit', requireOwner, async (req, res, next) => {
    if (!UUID_RE.test(req.params.tenantId)) return res.status(400).json({ error: 'invalid_tenant_id' });
    const limit = req.body?.userLimit;
    if (!(limit === 'unlimited' || (Number.isInteger(limit) && limit >= 1))) return res.status(400).json({ error: 'invalid_user_limit' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE tenant_subscriptions
        SET user_limit=$2, user_limit_unlimited=$3
        WHERE id=(SELECT id FROM tenant_subscriptions WHERE tenant_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1)
        RETURNING tenant_id, user_limit, user_limit_unlimited
      `, [req.params.tenantId, limit === 'unlimited' ? null : limit, limit === 'unlimited']);
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'subscription_not_found' });
      }
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details) VALUES($1,'user_limit_changed',$2,$3::jsonb)`, [req.params.tenantId, req.owner.sub, JSON.stringify({ userLimit: limit })]);
      await client.query('COMMIT');
      return res.json({ plan: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      return next(error);
    } finally { client.release(); }
  });

  app.post('/api/owner/tenants/:tenantId/extend', requireOwner, async (req, res, next) => {
    if (!UUID_RE.test(req.params.tenantId)) return res.status(400).json({ error: 'invalid_tenant_id' });
    const duration = String(req.body?.duration || '');
    const monthMode = req.body?.monthMode ?? null;
    if (!DURATIONS.has(duration)) return res.status(400).json({ error: 'invalid_duration' });
    if (duration.startsWith('month_') && !['calendar', '30_days'].includes(monthMode)) return res.status(400).json({ error: 'month_mode_required' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(`SELECT ends_at FROM tenant_subscriptions WHERE tenant_id=$1 AND status IN ('active','expired','suspended') ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`, [req.params.tenantId]);
      const tenant = await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [req.params.tenantId]);
      if (!tenant.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'tenant_not_found' }); }
      const now = new Date();
      const prevEnd = current.rows[0]?.ends_at ? new Date(current.rows[0].ends_at) : null;
      const startsAt = prevEnd && prevEnd > now ? prevEnd : now;
      const endsAt = calculateSubscriptionEnd(startsAt, duration, monthMode);
      await client.query(`UPDATE tenant_subscriptions SET status='renewed' WHERE tenant_id=$1 AND status IN ('active','expired','suspended')`, [req.params.tenantId]);
      const inserted = await client.query(`
        INSERT INTO tenant_subscriptions(tenant_id,duration_code,month_mode,starts_at,ends_at,status,user_limit,user_limit_unlimited,created_by)
        SELECT $1,$2,$3,$4,$5,'active',user_limit,user_limit_unlimited,$6 FROM tenant_subscriptions WHERE tenant_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1
        RETURNING id, duration_code, starts_at, ends_at, status
      `, [req.params.tenantId, duration, monthMode, startsAt, endsAt, req.owner.sub]);
      if (!inserted.rowCount) throw new Error('subscription_missing');
      await client.query("UPDATE tenants SET status='active', updated_at=now() WHERE id=$1", [req.params.tenantId]);
      await client.query(`INSERT INTO license_audit_events(tenant_id, action, actor, details) VALUES($1,'subscription_extended',$2,$3::jsonb)`, [req.params.tenantId, req.owner.sub, JSON.stringify({ duration, monthMode })]);
      await client.query('COMMIT');
      return res.json({ ok: true, subscription: inserted.rows[0] });
    } catch (error) { await client.query('ROLLBACK'); return next(error); }
    finally { client.release(); }
  });

  app.post('/api/license/activate', async (req, res, next) => {
    const code = normalizeCode(req.body?.code || req.body?.key || '');
    const tenantName = String(req.body?.tenantName || '').trim();
    const adminUsername = String(req.body?.adminUsername || '').trim();
    const adminPassword = String(req.body?.adminPassword || '');
    if (code.length < 20 || tenantName.length < 2 || adminUsername.length < 3 || adminUsername.length > 64 || adminPassword.length < 10 || adminPassword.length > 256) {
      return res.status(400).json({ error: 'invalid_activation_details' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query('SELECT * FROM activation_codes WHERE code_hash=$1 FOR UPDATE', [sha256(code)]);
      const license = found.rows[0];
      if (!license || license.status !== 'unused') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'invalid_or_used_code' });
      }
      await assertTenantDisplayNameAvailable(client, tenantName);
      const startsAt = new Date();
      const endsAt = calculateSubscriptionEnd(startsAt, license.duration_code, license.month_mode);
      const tenantId = randomUUID();
      const tenantSlug = makeSlug();
      const userId = randomUUID();
      const passwordHash = await hashPassword(adminPassword);
      await client.query(`INSERT INTO tenants(id,slug,display_name,status) VALUES($1,$2,$3,'active')`, [tenantId, tenantSlug, tenantName]);
      await client.query(`INSERT INTO tenant_subscriptions(tenant_id,duration_code,month_mode,starts_at,ends_at,status,user_limit,user_limit_unlimited,created_by)
        VALUES($1,$2,$3,$4,$5,'active',$6,$7,'activation-code')`, [tenantId, license.duration_code, license.month_mode, startsAt, endsAt, license.user_limit, license.user_limit_unlimited]);
      await client.query(`INSERT INTO tenant_users(id,tenant_id,username,password_hash,role,is_active)
        VALUES($1,$2,$3,$4,'admin',true)`, [userId, tenantId, adminUsername, passwordHash]);
      await ensureTenantDefaultRecords(client, tenantId, tenantName);
      await client.query(`UPDATE activation_codes SET status='activated', tenant_id=$2, activated_at=now() WHERE id=$1`, [license.id, tenantId]);
      await client.query(`INSERT INTO license_audit_events(tenant_id, action, actor, details) VALUES($1,'license_activated','activation-code',$2::jsonb)`, [tenantId, JSON.stringify({ duration: license.duration_code })]);
      await client.query('COMMIT');
      await ensureTenantDataStateSchema();
      const token = signToken({ type: 'tenant', sub: userId, userId, tenantId, username: adminUsername, role: 'admin', dataGeneration: 1 }, env.JWT_SECRET);
      res.set('Cache-Control', 'no-store');
      return res.status(201).json({
        ok: true, token, token_type: 'Bearer', expires_in: 28800,
        tenant: { id: tenantId, slug: tenantSlug, name: tenantName, data_generation: 1 },
        subscription: { duration: license.duration_code, starts_at: startsAt, ends_at: endsAt, status: 'active' },
        warning: 'احتفظ باسم المنشأة واسم المستخدم. لا يمكن استرجاع كود التفعيل بعد استخدامه.'
      });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error?.code === '23505') return res.status(409).json({ error: 'tenant_slug_already_exists' });
      if (error?.code === 'tenant_name_already_exists') return res.status(409).json({ error: error.code, existing_tenant_slug: error.existingTenantSlug || null });
      return next(error);
    } finally { client.release(); }
  });

  app.get('/api/license/status', async (req, res, next) => {
    const payload = verifyToken(readBearer(req), env.JWT_SECRET);
    if (!payload || payload.type !== 'tenant') return res.json({ is_licensed: false, status: 'not_authenticated' });
    try {
      const result = await pool.query(`
        SELECT t.status AS tenant_status, s.status AS subscription_status, s.duration_code, s.starts_at, s.ends_at
        FROM tenants t LEFT JOIN LATERAL (
          SELECT status,duration_code,starts_at,ends_at FROM tenant_subscriptions
          WHERE tenant_id=t.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) s ON TRUE WHERE t.id=$1
      `, [payload.tenantId]);
      const row = result.rows[0];
      const active = Boolean(row && row.tenant_status === 'active' && row.subscription_status === 'active' && (!row.starts_at || new Date(row.starts_at).getTime() <= Date.now()) && (!row.ends_at || new Date(row.ends_at).getTime() > Date.now()));
      return res.json({ is_licensed: active, status: active ? 'active' : 'inactive', subscription: row || null });
    } catch (error) { return next(error); }
  });

  app.get('/api/stores/:store', requireTenant, async (req, res, next) => {
    const { store } = req.params;
    if (!STORE_NAMES.has(store)) return res.status(400).json({ error: 'unknown_store' });
    if (!roleCanRead(req.tenant.role, store)) return res.status(403).json({ error: 'forbidden' });
    try {
      const clock = await pool.query('SELECT now() AS server_time');
      const result = await pool.query(`
        SELECT record_uuid, record_data, revision, updated_at, deleted_at
        FROM app_records WHERE tenant_id=$1 AND store_name=$2 ORDER BY updated_at, record_uuid
      `, [req.tenant.id, store]);
      return res.json({ items: result.rows, server_time: clock.rows[0]?.server_time || new Date().toISOString() });
    } catch (error) { return next(error); }
  });

  // Incremental cross-device sync. A tenant-scoped keyset cursor avoids downloading
  // every table on every poll and still includes explicit tombstones for deletions.
  app.get('/api/sync/changes', requireTenant, async (req, res, next) => {
    const sinceText = String(req.query?.since_updated_at || '1970-01-01T00:00:00.000Z');
    const sinceUuid = String(req.query?.since_record_uuid || '00000000-0000-0000-0000-000000000000');
    const parsedSince = new Date(sinceText);
    if (Number.isNaN(parsedSince.getTime()) || !CURSOR_UUID_RE.test(sinceUuid)) return res.status(400).json({ error:'invalid_sync_cursor' });
    const allowedStores = [...STORE_NAMES].filter(store => roleCanRead(req.tenant.role, store));
    try {
      const clock = await pool.query('SELECT now() AS server_time');
      const highWater = clock.rows[0]?.server_time || new Date().toISOString();
      const result = await pool.query(`
        SELECT record_uuid, store_name, record_data, revision, updated_at, deleted_at
        FROM app_records
        WHERE tenant_id=$1 AND store_name = ANY($2::text[])
          AND (updated_at, record_uuid) > ($3::timestamptz, $4::uuid)
          AND updated_at <= $5::timestamptz
        ORDER BY updated_at, record_uuid
        LIMIT 2501
      `, [req.tenant.id, allowedStores, parsedSince, sinceUuid, highWater]);
      const hasMore = result.rows.length > 2500;
      const rows = hasMore ? result.rows.slice(0,2500) : result.rows;
      const last = rows[rows.length-1];
      const cursor = hasMore && last
        ? { updated_at:last.updated_at, record_uuid:last.record_uuid }
        : { updated_at:highWater, record_uuid:'00000000-0000-0000-0000-000000000000' };
      res.set('Cache-Control','no-store');
      return res.json({ items:rows, cursor, has_more:hasMore, server_time:highWater });
    } catch (error) { return next(error); }
  });

  // Permanently clear only the authenticated tenant's application records.
  // Tenant identity, users, subscription, application audit_logs and license audit trail are preserved.
  app.post('/api/admin/data/clear', requireTenant, requireRoles('admin'), async (req, res, next) => {
    let clearStage = 'rate_limit';
    if (!rateLimitLogin(req, res)) return;
    const password = String(req.body?.password || '');
    if (!password || password.length > 256) return res.status(400).json({ error: 'password_required' });

    try {
      clearStage = 'verify_admin_password';
      const adminResult = await pool.query(`
        SELECT password_hash FROM tenant_users
        WHERE id=$1 AND tenant_id=$2 AND role='admin' AND is_active=true
      `, [req.tenant.userId, req.tenant.id]);
      if (!adminResult.rowCount || !(await verifyPassword(password, adminResult.rows[0].password_hash))) {
        return res.status(401).json({ error: 'invalid_password' });
      }

      clearStage = 'ensure_data_schema';
      await ensureTenantDataStateSchema();
      await ensureTenantSettingsSchema();
      clearStage = 'database_connect';
      const client = await pool.connect();
      try {
        clearStage = 'begin_transaction';
        await client.query('BEGIN');
        // Serialize with sync batches and advance the tenant reset generation so
        // stale JWTs on other devices cannot re-upload pre-clear outbox records.
        clearStage = 'tenant_lock';
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [req.tenant.id]);
        clearStage = 'advance_data_generation';
        const generationResult = await client.query(`
          INSERT INTO tenant_data_state(tenant_id,generation,updated_at) VALUES($1,2,now())
          ON CONFLICT(tenant_id) DO UPDATE SET generation=tenant_data_state.generation+1,updated_at=now()
          RETURNING generation
        `, [req.tenant.id]);
        const newDataGeneration = Number(generationResult.rows[0]?.generation || 2);
        clearStage = 'delete_application_records';
        const records = await client.query("DELETE FROM app_records WHERE tenant_id=$1 AND store_name NOT IN ('audit_logs','branches','defaults')", [req.tenant.id]);
        clearStage = 'delete_sync_operations';
        const operations = await client.query('DELETE FROM sync_operations WHERE tenant_id=$1', [req.tenant.id]);
        if (records.rowCount > 0) {
          clearStage = 'mark_backup_dirty';
          await markTenantBackupDirty(client, req.tenant.id);
        }
        clearStage = 'write_audit';
        await client.query(`
          INSERT INTO license_audit_events(tenant_id, action, actor, details)
          VALUES($1, 'tenant_application_data_cleared', $2, $3::jsonb)
        `, [req.tenant.id, req.tenant.username, JSON.stringify({
          deletedRecords: records.rowCount,
          deletedSyncOperations: operations.rowCount,
          actorUserId: req.tenant.userId
        })]);
        clearStage = 'commit_transaction';
        await client.query('COMMIT');
        loginAttempts.delete(loginClientKey(req));
        const renewedToken = signToken({
          type: 'tenant', sub: req.tenant.userId, userId: req.tenant.userId,
          tenantId: req.tenant.id, username: req.tenant.username,
          role: req.tenant.role, dataGeneration: newDataGeneration
        }, env.JWT_SECRET);
        return res.json({
          ok: true, token: renewedToken, data_generation: newDataGeneration,
          deleted: { records: records.rowCount, syncOperations: operations.rowCount },
          preserved: ['tenant', 'tenant_users', 'tenant_subscriptions', 'branches', 'defaults', 'audit_logs', 'license_audit_events']
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(JSON.stringify({
          event: 'tenant_data_clear_failed', request_id: req.requestId || null,
          stage: clearStage,
          error_name: typeof error?.name === 'string' ? error.name : 'Error',
          error_code: typeof error?.code === 'string' ? error.code : null,
          timestamp: new Date().toISOString()
        }));
        return next(error);
      } finally {
        client.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/sync/batch', requireTenant, async (req, res, next) => {
    const startedAt = Date.now();
    const operations = req.body?.operations;
    let stage = 'validate';
    let client = null;
    let transactionStarted = false;

    try {
      if (!Array.isArray(operations) || operations.length < 1 || operations.length > 500) {
        return res.status(400).json({ error: 'invalid_batch', request_id: req.requestId || null });
      }
      for (const op of operations) {
        if (!op || !UUID_RE.test(op.operation_uuid || '') || !UUID_RE.test(op.record_uuid || '') || !STORE_NAMES.has(op.store_name) || !['put', 'delete'].includes(op.action)) {
          return res.status(400).json({ error: 'invalid_operation', request_id: req.requestId || null });
        }
        if (!roleCanWrite(req.tenant.role, op.store_name)) {
          return res.status(403).json({ error: 'forbidden', request_id: req.requestId || null });
        }
        if (op.action === 'put' && (!op.record_data || typeof op.record_data !== 'object' || Array.isArray(op.record_data))) {
          return res.status(400).json({ error: 'invalid_record_data', request_id: req.requestId || null });
        }
        if (!Number.isInteger(op.base_revision) || op.base_revision < 0) {
          return res.status(400).json({ error: 'base_revision_required', request_id: req.requestId || null });
        }
      }

      // IMPORTANT: both schema preparation and pool.connect() are inside this
      // try/catch. In Express 4 an async route rejection before a local try/catch
      // is not automatically forwarded to the error middleware; on Workers that
      // can become a platform HTML 503 with no CORS headers.
      stage = 'ensure_settings_schema';
      await ensureTenantSettingsSchema();

      stage = 'database_connect';
      client = await pool.connect();

      stage = 'begin_transaction';
      await client.query('BEGIN');
      transactionStarted = true;

      // Use the same tenant-scoped lock as the destructive clear endpoint.
      stage = 'tenant_lock';
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [req.tenant.id]);
      stage = 'read_data_generation';
      const generationState = await client.query('SELECT generation FROM tenant_data_state WHERE tenant_id=$1', [req.tenant.id]);
      if (Number(generationState.rows[0]?.generation || 1) !== Number(req.tenant.dataGeneration || 1)) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({ error: 'tenant_data_reset_required', retry_login: true, request_id: req.requestId || null });
      }

      let applied = 0;
      let skipped = 0;
      const conflicts = [];
      const acceptedOperationUuids = [];
      stage = 'apply_operations';
      for (const op of operations) {
        const seen = await client.query('SELECT tenant_id FROM sync_operations WHERE operation_uuid=$1', [op.operation_uuid]);
        if (seen.rowCount) {
          if (seen.rows[0].tenant_id !== req.tenant.id) {
            const error = new Error('idempotency_collision');
            error.code = 'idempotency_collision';
            throw error;
          }
          skipped++;
          acceptedOperationUuids.push(op.operation_uuid);
          continue;
        }
        const current = await client.query(`
          SELECT revision FROM app_records WHERE tenant_id=$1 AND record_uuid=$2 AND store_name=$3 FOR UPDATE
        `, [req.tenant.id, op.record_uuid, op.store_name]);
        const currentRevision = current.rows[0]?.revision ?? 0;
        if (op.base_revision !== currentRevision) {
          // Isolate a stale record. Safe operations in this same tenant batch
          // continue and commit; the conflicting operation remains retryable.
          conflicts.push({ operation_uuid: op.operation_uuid, record_uuid: op.record_uuid, store_name: op.store_name, server_revision: currentRevision, client_base_revision: op.base_revision });
          continue;
        }
        await client.query('INSERT INTO sync_operations(operation_uuid,tenant_id) VALUES($1,$2)', [op.operation_uuid, req.tenant.id]);
        if (op.action === 'delete') {
          if (current.rowCount) {
            await client.query(`UPDATE app_records SET deleted_at=now(), updated_at=now(), revision=revision+1 WHERE tenant_id=$1 AND record_uuid=$2 AND store_name=$3`, [req.tenant.id, op.record_uuid, op.store_name]);
          }
        } else if (current.rowCount) {
          await client.query(`UPDATE app_records SET record_data=$4::jsonb, updated_at=now(), revision=revision+1, deleted_at=NULL WHERE tenant_id=$1 AND record_uuid=$2 AND store_name=$3`, [req.tenant.id, op.record_uuid, op.store_name, JSON.stringify(op.record_data)]);
        } else {
          await client.query(`INSERT INTO app_records(record_uuid,tenant_id,store_name,record_data) VALUES($1,$2,$3,$4::jsonb)`, [op.record_uuid, req.tenant.id, op.store_name, JSON.stringify(op.record_data)]);
        }
        applied++;
        acceptedOperationUuids.push(op.operation_uuid);
      }

      // Mark the full R2 snapshot dirty inside the same PostgreSQL transaction
      // as accepted operations. Never acknowledge Outbox rows before COMMIT.
      if (applied > 0) {
        stage = 'mark_backup_dirty';
        await markTenantBackupDirty(client, req.tenant.id);
      }

      stage = 'commit_transaction';
      await client.query('COMMIT');
      transactionStarted = false;
      res.set('Cache-Control', 'no-store');
      if (req.requestId) res.set('X-Sync-Request-Id', req.requestId);
      return res.json({ ok: true, applied, skipped, accepted_operation_uuids: acceptedOperationUuids, conflicts, partial: conflicts.length > 0, request_id: req.requestId || null });
    } catch (error) {
      if (transactionStarted && client) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error(JSON.stringify({
            event: 'sync_batch_rollback_failed',
            request_id: req.requestId || null,
            error_name: typeof rollbackError?.name === 'string' ? rollbackError.name : 'Error',
            error_code: typeof rollbackError?.code === 'string' ? rollbackError.code : null
          }));
        }
        transactionStarted = false;
      }

      const errorCode = typeof error?.code === 'string' ? error.code : null;
      console.error(JSON.stringify({
        event: 'sync_batch_failed',
        request_id: req.requestId || null,
        cf_ray: String(req.get('cf-ray') || '').slice(0, 100) || null,
        stage,
        operation_count: Array.isArray(operations) ? operations.length : 0,
        duration_ms: Date.now() - startedAt,
        error_name: typeof error?.name === 'string' ? error.name : 'Error',
        error_code: errorCode,
        error_severity: typeof error?.severity === 'string' ? error.severity : null,
        timestamp: new Date().toISOString()
      }));

      if (error?.message === 'idempotency_collision') {
        return res.status(409).json({ error: 'idempotency_collision', request_id: req.requestId || null });
      }
      if (isTransientDatabaseError(error)) {
        res.set('Retry-After', '15');
        res.set('Cache-Control', 'no-store');
        return res.status(503).json({ error: 'sync_database_temporarily_unavailable', retryable: true, request_id: req.requestId || null });
      }
      return next(error);
    } finally {
      if (client) {
        try { client.release(); }
        catch (releaseError) {
          console.error(JSON.stringify({
            event: 'sync_batch_release_failed',
            request_id: req.requestId || null,
            error_name: typeof releaseError?.name === 'string' ? releaseError.name : 'Error',
            error_code: typeof releaseError?.code === 'string' ? releaseError.code : null
          }));
        }
      }
    }
  });

  app.get('/api/users', requireTenant, requireRoles('admin'), async (req, res, next) => {
    try {
      const result = await pool.query(`SELECT id, username, role, is_active, created_at FROM tenant_users WHERE tenant_id=$1 ORDER BY created_at`, [req.tenant.id]);
      return res.json({ items: result.rows });
    } catch (error) { return next(error); }
  });

  app.post('/api/users', requireTenant, requireRoles('admin'), async (req, res, next) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const role = String(req.body?.role || '');
    if (username.length < 3 || username.length > 64 || password.length < 10 || password.length > 256 || !ROLES.has(role)) return res.status(400).json({ error: 'invalid_user_data' });
    if (role === 'admin' && req.body?.allowAdmin !== true) return res.status(400).json({ error: 'explicit_admin_role_required' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize employee additions for this tenant so two simultaneous requests
      // cannot exceed the subscription's configured user limit.
      const subscription = await client.query(`
        SELECT id, user_limit, user_limit_unlimited
        FROM tenant_subscriptions
        WHERE tenant_id=$1 AND status='active'
        ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE
      `, [req.tenant.id]);
      const sub = subscription.rows[0];
      if (!sub || (!sub.user_limit_unlimited && (!Number.isInteger(sub.user_limit) || sub.user_limit < 1))) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'user_limit_not_configured' });
      }
      const count = await client.query(`SELECT COUNT(*)::int AS total FROM tenant_users WHERE tenant_id=$1 AND is_active=true`, [req.tenant.id]);
      if (!sub.user_limit_unlimited && count.rows[0].total >= sub.user_limit) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'user_limit_reached', user_limit: sub.user_limit });
      }
      const passwordHash = await hashPassword(password);
      const created = await client.query(`INSERT INTO tenant_users(tenant_id,username,password_hash,role,is_active)
        VALUES($1,$2,$3,$4,true) RETURNING id,username,role,is_active,created_at`, [req.tenant.id, username, passwordHash, role]);
      await client.query('COMMIT');
      return res.status(201).json({ user: created.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') return res.status(409).json({ error: 'username_already_exists' });
      return next(error);
    } finally { client.release(); }
  });

  app.patch('/api/users/:userId', requireTenant, requireRoles('admin'), async (req, res, next) => {
    if (!UUID_RE.test(req.params.userId)) return res.status(400).json({ error: 'invalid_user_id' });
    const { isActive, role } = req.body || {};
    if (isActive === undefined && role === undefined) return res.status(400).json({ error: 'no_changes' });
    if (role !== undefined && !ROLES.has(role)) return res.status(400).json({ error: 'invalid_role' });
    if (req.params.userId === req.tenant.userId && isActive === false) return res.status(400).json({ error: 'cannot_disable_current_admin' });
    if (req.params.userId === req.tenant.userId && role !== undefined && role !== 'admin') return res.status(400).json({ error: 'cannot_demote_current_admin' });
    try {
      const result = await pool.query(`
        UPDATE tenant_users SET is_active=COALESCE($3,is_active), role=COALESCE($4,role)
        WHERE id=$1 AND tenant_id=$2 RETURNING id,username,role,is_active,created_at
      `, [req.params.userId, req.tenant.id, typeof isActive === 'boolean' ? isActive : null, role ?? null]);
      if (!result.rowCount) return res.status(404).json({ error: 'user_not_found' });
      return res.json({ user: result.rows[0] });
    } catch (error) { return next(error); }
  });

  // This is deliberately explicit: old local/cloud records are never assigned to a tenant automatically.
  app.post('/api/owner/tenants/:tenantId/adopt-legacy-records', requireOwner, async (req, res, next) => {
    if (!UUID_RE.test(req.params.tenantId) || req.body?.confirm !== 'ASSIGN_NULL_TENANT_RECORDS') return res.status(400).json({ error: 'explicit_confirmation_required' });
    await ensureTenantSettingsSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const exists = await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [req.params.tenantId]);
      if (!exists.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'tenant_not_found' }); }
      const records = await client.query('UPDATE app_records SET tenant_id=$1 WHERE tenant_id IS NULL', [req.params.tenantId]);
      const operations = await client.query('UPDATE sync_operations SET tenant_id=$1 WHERE tenant_id IS NULL', [req.params.tenantId]);
      if (records.rowCount > 0) await markTenantBackupDirty(client, req.params.tenantId);
      await client.query(`INSERT INTO license_audit_events(tenant_id,action,actor,details) VALUES($1,'legacy_records_adopted',$2,$3::jsonb)`, [req.params.tenantId, req.owner.sub, JSON.stringify({ records: records.rowCount, operations: operations.rowCount })]);
      await client.query('COMMIT');
      return res.json({ ok: true, adopted_records: records.rowCount, adopted_operations: operations.rowCount });
    } catch (error) { await client.query('ROLLBACK'); return next(error); }
    finally { client.release(); }
  });

  app.use((error, req, res, _next) => {
    const requestId = req.requestId || randomUUID();
    res.setHeader('X-Request-Id', requestId);
    if (error.message === 'origin_not_allowed') {
      return res.status(403).json({ error: 'origin_not_allowed', request_id: requestId });
    }
    if (error.message === 'settings_encryption_key_unavailable') {
      return res.status(503).json({ error: 'settings_encryption_key_unavailable', request_id: requestId });
    }
    if (['42P01', '42703', '42883', '42704'].includes(error.code)) {
      const schemaObject = [error.schema, error.table, error.column, error.constraint]
        .filter(value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value))
        .slice(0, 3);
      console.error(JSON.stringify({
        event: 'api_schema_error', request_id: requestId,
        method: req.method, path: String(req.path || '').slice(0, 120),
        error_code: String(error.code), schema_object: schemaObject,
        timestamp: new Date().toISOString()
      }));
      return res.status(503).json({
        error: 'subscription_schema_not_migrated',
        request_id: requestId,
        schema_object: schemaObject,
        ...(req.tenantLoginFailureDiagnostic || {})
      });
    }
    // Correlatable diagnostics: never return SQL, credentials, hostnames, stack traces, or raw messages.
    console.error(JSON.stringify({
      event: 'api_request_failed', request_id: requestId,
      method: req.method, path: String(req.path || '').slice(0, 120),
      error_name: typeof error?.name === 'string' ? error.name : 'Error',
      error_code: typeof error?.code === 'string' ? error.code : null,
      error_severity: typeof error?.severity === 'string' ? error.severity : null,
      error_hint: /^[a-z0-9_:-]{1,80}$/i.test(String(error?.message || '')) ? String(error.message) : null,
      timestamp: new Date().toISOString()
    }));
    return res.status(500).json({
      error: 'internal_error',
      request_id: requestId,
      ...(req.tenantLoginFailureDiagnostic || {})
    });
  });

  return app;
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  // Load .env only for local Node execution; do not initialize dotenv in Workers.
  await import('dotenv/config');
  const required = ['DATABASE_URL', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'JWT_SECRET'];
  required.push('APP_ORIGIN');
  for (const key of required) if (!process.env[key]) throw new Error(`${key} is required`);
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== 'false' },
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  const app = createApp({ pool });
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`Bakry ERP API listening on ${port}`));
}
