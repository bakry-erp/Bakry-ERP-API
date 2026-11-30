import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SOURCE_TO_STORE = Object.freeze({
  suppliers: 'suppliers',
  products: 'products',
  customers: 'customers',
  units: 'units',
  sales: 'sales',
  installments: 'installments',
  supplier_dues: 'supplier_dues',
  transactions: 'transactions',
  activity_log: 'audit_logs',
  collection_notes: 'collection_notes'
});

export const SENSITIVE_OR_LEGACY_KEYS = Object.freeze(['licensing', 'backup_config']);

const REQUIRED_COLUMNS = Object.freeze({
  app_records: ['record_uuid', 'tenant_id', 'store_name', 'record_data'],
  sync_operations: ['operation_uuid', 'tenant_id', 'applied_at'],
  tenants: ['id', 'slug', 'display_name', 'status'],
  tenant_users: ['id', 'tenant_id', 'role', 'is_active'],
  tenant_subscriptions: ['tenant_id', 'duration_code', 'month_mode', 'status', 'starts_at', 'ends_at', 'user_limit', 'user_limit_unlimited', 'created_by', 'created_at'],
  activation_codes: ['id', 'code_hash', 'code_hint', 'duration_code', 'month_mode', 'status', 'tenant_id', 'created_by', 'created_at', 'activated_at', 'user_limit_unlimited'],
  license_audit_events: ['id', 'tenant_id', 'action', 'actor', 'details', 'created_at']
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function deterministicRecordUuid(tenantId, storeName, legacyId) {
  const bytes = createHash('sha256')
    .update(`bakry-erp-json-import-v1\0${tenantId}\0${storeName}\0${legacyId}`)
    .digest()
    .subarray(0, 16);
  // RFC 4122 UUID version 5 / variant bits, derived deterministically from SHA-256.
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getIdMap(rows) {
  return new Map(rows.filter(row => Number.isSafeInteger(Number(row?.id)) && Number(row.id) > 0)
    .map(row => [String(Number(row.id)), row]));
}

function collectReferenceWarnings(tables) {
  const checks = [
    ['products', 'supplierId', 'suppliers'],
    ['units', 'productId', 'products'],
    ['units', 'supplierId', 'suppliers'],
    ['sales', 'customerId', 'customers'],
    ['sales', 'unitId', 'units'],
    ['installments', 'saleId', 'sales'],
    ['installments', 'customerId', 'customers'],
    ['collection_notes', 'saleId', 'sales']
  ];
  const warnings = [];
  for (const [source, field, target] of checks) {
    const targetIds = getIdMap(tables[target] || []);
    const missing = [];
    for (const row of tables[source] || []) {
      const value = row[field];
      if (value === undefined || value === null || value === '') continue;
      if (!targetIds.has(String(Number(value)))) missing.push({ sourceId: row.id, referenceValue: value });
    }
    if (missing.length) warnings.push({ source, field, target, count: missing.length, sample: missing.slice(0, 5) });
  }
  return warnings;
}

export function buildImportPlan(payload, tenantId = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('ملف JSON لا يحتوي على كائن نسخة احتياطية صالح.');
  }
  if (tenantId !== null && !UUID_PATTERN.test(tenantId)) {
    throw new Error('tenant-id must be a valid UUID.');
  }

  const tables = {};
  const duplicateIds = [];
  const unexpectedArrays = [];
  for (const [sourceKey, targetStore] of Object.entries(SOURCE_TO_STORE)) {
    if (payload[sourceKey] === undefined) continue;
    const rows = payload[sourceKey];
    if (!Array.isArray(rows)) throw new Error(`الحقل ${sourceKey} ليس قائمة سجلات.`);
    if (!rows.length) {
      tables[targetStore] = [];
      continue;
    }
    const normalized = [];
    const seenIds = new Set();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error(`الجدول ${sourceKey} يحتوي سجلًا غير صالح عند الموضع ${index + 1}.`);
      }
      if (!Number.isSafeInteger(Number(row.id)) || Number(row.id) < 1) {
        throw new Error(`الجدول ${sourceKey} يحتوي سجلًا بمعرّف غير صالح عند الموضع ${index + 1}.`);
      }
      const id = String(Number(row.id));
      if (seenIds.has(id)) duplicateIds.push({ store: targetStore, id });
      seenIds.add(id);
      const copy = { ...row, id: Number(row.id) };
      if (targetStore === 'audit_logs' && !copy.action && copy.activity) copy.action = copy.activity;
      normalized.push(copy);
    }
    tables[targetStore] = normalized;
  }

  for (const [key, value] of Object.entries(payload)) {
    if (Array.isArray(value) && !SOURCE_TO_STORE[key] && !SENSITIVE_OR_LEGACY_KEYS.includes(key)) {
      unexpectedArrays.push(key);
    }
  }
  if (duplicateIds.length) {
    throw new Error(`تم العثور على معرّفات مكررة داخل النسخة (${duplicateIds.slice(0, 5).map(x => `${x.store}#${x.id}`).join('، ')}). أوقفنا التجهيز قبل لمس قاعدة البيانات.`);
  }

  const included = Object.entries(tables).filter(([, rows]) => rows.length > 0);
  const totalRecords = included.reduce((sum, [, rows]) => sum + rows.length, 0);
  if (!totalRecords) throw new Error('لم يتم العثور على سجلات معروفة قابلة للاستيراد.');

  const counts = Object.fromEntries(Object.entries(tables).map(([store, rows]) => [store, rows.length]));
  const referenceWarnings = collectReferenceWarnings(tables);
  return {
    sourceFormat: String(payload?._meta?.app || (Array.isArray(payload.activity_log) ? 'MotoMax/Bakry legacy JSON' : 'Bakry JSON')).slice(0, 80),
    tenantId,
    counts,
    totalRecords,
    tables,
    excluded: Object.fromEntries(SENSITIVE_OR_LEGACY_KEYS.map(key => [key, Array.isArray(payload[key]) ? payload[key].length : (payload[key] === undefined ? 0 : 1)])),
    unexpectedArrays,
    referenceWarnings
  };
}

function printPlan(plan, backupSha256) {
  const printable = {
    source_format: plan.sourceFormat,
    source_sha256: backupSha256,
    tenant_id: plan.tenantId || '(not set — preview only)',
    total_records: plan.totalRecords,
    import_counts: plan.counts,
    excluded_sensitive_or_legacy: plan.excluded,
    unexpected_arrays_ignored: plan.unexpectedArrays,
    reference_warnings_preserved_without_rewriting: plan.referenceWarnings
  };
  process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
}

async function verifyTarget(client, tenantId) {
  const columnRows = await client.query(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema='public' AND table_name = ANY($1::text[])
  `, [Object.keys(REQUIRED_COLUMNS)]);
  const found = new Set(columnRows.rows.map(row => `${row.table_name}.${row.column_name}`));
  const missing = [];
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    for (const column of columns) if (!found.has(`${table}.${column}`)) missing.push(`${table}.${column}`);
  }
  if (missing.length) throw new Error(`Neon schema is not ready. Missing columns: ${missing.join(', ')}`);

  const tenant = await client.query(`
    SELECT t.id, t.status,
      EXISTS (SELECT 1 FROM tenant_users u WHERE u.tenant_id=t.id AND u.role='admin' AND u.is_active=true) AS has_admin,
      EXISTS (SELECT 1 FROM tenant_subscriptions s WHERE s.tenant_id=t.id AND s.status='active'
        AND s.starts_at <= now() AND (s.ends_at IS NULL OR s.ends_at > now())) AS has_active_subscription
    FROM tenants t WHERE t.id=$1 FOR UPDATE
  `, [tenantId]);
  if (!tenant.rowCount) throw new Error('The tenant does not exist in Neon. Activate its license before importing records.');
  if (tenant.rows[0].status !== 'active') throw new Error('The target tenant is not active.');
  if (!tenant.rows[0].has_admin) throw new Error('The target tenant has no active admin user.');
  if (!tenant.rows[0].has_active_subscription) throw new Error('The target tenant has no currently active subscription.');

  const existing = await client.query(`
    SELECT
      (SELECT count(*)::bigint FROM app_records WHERE tenant_id=$1) AS records,
      (SELECT count(*)::bigint FROM sync_operations WHERE tenant_id=$1) AS operations
  `, [tenantId]);
  const recordCount = Number(existing.rows[0].records);
  const operationCount = Number(existing.rows[0].operations);
  if (recordCount || operationCount) {
    throw new Error(`Target tenant is not empty (records=${recordCount}, sync_operations=${operationCount}). Import stopped; no rows were changed.`);
  }
}

export async function importPlanToNeon(plan, { connectionString, confirmEmptyTenant = false, batchSize = 300 } = {}) {
  if (!connectionString) throw new Error('DATABASE_URL is required for --apply.');
  if (!plan.tenantId) throw new Error('--tenant-id is required for --apply.');
  if (!confirmEmptyTenant) throw new Error('Import requires the explicit --confirm-empty-tenant flag.');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new Error('batchSize must be between 1 and 1000.');

  const pgModule = await import('pg');
  const Client = pgModule.Client || pgModule.default?.Client;
  if (typeof Client !== 'function') throw new Error('Unable to load the PostgreSQL Client from pg.');
  const client = new Client({ connectionString, connectionTimeoutMillis: 15000, application_name: 'bakry-erp-legacy-json-import' });
  let transactionOpen = false;
  try {
    await client.connect();
    await client.query('BEGIN');
    transactionOpen = true;
    await verifyTarget(client, plan.tenantId);

    let imported = 0;
    for (const [storeName, rows] of Object.entries(plan.tables)) {
      const records = rows.map(row => ({
        record_uuid: deterministicRecordUuid(plan.tenantId, storeName, row.id),
        store_name: storeName,
        record_data: JSON.stringify(row)
      }));
      for (let offset = 0; offset < records.length; offset += batchSize) {
        const batch = records.slice(offset, offset + batchSize);
        const values = [];
        const placeholders = batch.map((record, index) => {
          const base = index * 4;
          values.push(record.record_uuid, plan.tenantId, record.store_name, record.record_data);
          return `($${base + 1}::uuid,$${base + 2}::uuid,$${base + 3}::text,$${base + 4}::jsonb)`;
        });
        const result = await client.query(`
          INSERT INTO app_records(record_uuid,tenant_id,store_name,record_data)
          VALUES ${placeholders.join(',')}
        `, values);
        if (result.rowCount !== batch.length) {
          throw new Error(`Unexpected insert count for ${storeName}: expected ${batch.length}, inserted ${result.rowCount}.`);
        }
        imported += result.rowCount;
      }
    }

    const finalCounts = await client.query(`
      SELECT store_name, count(*)::bigint AS total
      FROM app_records WHERE tenant_id=$1 GROUP BY store_name ORDER BY store_name
    `, [plan.tenantId]);
    const actual = Object.fromEntries(finalCounts.rows.map(row => [row.store_name, Number(row.total)]));
    for (const [storeName, expected] of Object.entries(plan.counts)) {
      if ((actual[storeName] || 0) !== expected) {
        throw new Error(`Post-import verification failed for ${storeName}: expected ${expected}, got ${actual[storeName] || 0}.`);
      }
    }
    const totalActual = Object.values(actual).reduce((sum, value) => sum + value, 0);
    if (totalActual !== plan.totalRecords || imported !== plan.totalRecords) {
      throw new Error(`Post-import total mismatch: expected ${plan.totalRecords}, actual ${totalActual}, inserted ${imported}.`);
    }

    await client.query('COMMIT');
    transactionOpen = false;
    return { ok: true, imported, counts: actual, tenantId: plan.tenantId };
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

function parseArgs(argv) {
  const args = { apply: false, confirmEmptyTenant: false, file: '', tenantId: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--confirm-empty-tenant') args.confirmEmptyTenant = true;
    else if (arg === '--file') args.file = argv[++i] || '';
    else if (arg === '--tenant-id') args.tenantId = argv[++i] || '';
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || !args.file) {
    process.stdout.write([
      'Bakry ERP legacy JSON → Neon importer',
      'Preview only (default): node scripts/neon-json-import.mjs --file <backup.json>',
      'Apply: node scripts/neon-json-import.mjs --file <backup.json> --tenant-id <UUID> --apply --confirm-empty-tenant',
      'Apply requires DATABASE_URL in the local environment. The target tenant must already exist and be empty.'
    ].join('\n') + '\n');
    return;
  }
  const filePath = path.resolve(process.cwd(), args.file);
  const raw = await readFile(filePath);
  const backupSha256 = sha256(raw);
  const payload = JSON.parse(raw.toString('utf8'));
  const plan = buildImportPlan(payload, args.tenantId || null);
  printPlan(plan, backupSha256);
  if (!args.apply) {
    process.stdout.write('PREVIEW ONLY: no database connection was opened and no data was written.\n');
    return;
  }
  const result = await importPlanToNeon(plan, {
    connectionString: process.env.DATABASE_URL,
    confirmEmptyTenant: args.confirmEmptyTenant
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch(error => {
    process.stderr.write(`IMPORT STOPPED: ${error?.message || 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
