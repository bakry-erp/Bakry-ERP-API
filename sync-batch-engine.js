/* High-throughput, tenant-scoped sync batch application.
 * Keeps the legacy sequential path for batches containing repeated record identities,
 * where operation order and revision progression must remain explicit.
 */

function recordKey(operation) {
  return `${operation.store_name}:${operation.record_uuid}`;
}

function canUseSetBasedPath(operations) {
  const operationIds = new Set();
  const recordIds = new Set();
  for (const operation of operations) {
    if (operationIds.has(operation.operation_uuid) || recordIds.has(recordKey(operation))) return false;
    operationIds.add(operation.operation_uuid);
    recordIds.add(recordKey(operation));
  }
  return true;
}

async function applySequential(client, tenantId, operations) {
  let applied = 0;
  let skipped = 0;
  const conflicts = [];
  const acceptedOperationUuids = [];

  for (const operation of operations) {
    const seen = await client.query(
      'SELECT tenant_id FROM sync_operations WHERE operation_uuid=$1',
      [operation.operation_uuid]
    );
    if (seen.rowCount) {
      if (seen.rows[0].tenant_id !== tenantId) {
        const error = new Error('idempotency_collision');
        error.code = 'idempotency_collision';
        throw error;
      }
      skipped++;
      acceptedOperationUuids.push(operation.operation_uuid);
      continue;
    }

    const current = await client.query(`
      SELECT revision FROM app_records
      WHERE tenant_id=$1 AND record_uuid=$2 AND store_name=$3 FOR UPDATE
    `, [tenantId, operation.record_uuid, operation.store_name]);
    const currentRevision = current.rows[0]?.revision ?? 0;
    if (operation.base_revision !== Number(currentRevision)) {
      conflicts.push({
        operation_uuid: operation.operation_uuid,
        record_uuid: operation.record_uuid,
        store_name: operation.store_name,
        server_revision: Number(currentRevision),
        client_base_revision: operation.base_revision
      });
      continue;
    }

    await client.query(
      'INSERT INTO sync_operations(operation_uuid,tenant_id) VALUES($1,$2)',
      [operation.operation_uuid, tenantId]
    );
    if (operation.action === 'delete') {
      if (current.rowCount) {
        await client.query(`
          UPDATE app_records SET deleted_at=now(), updated_at=now(), revision=revision+1
          WHERE tenant_id=$1 AND record_uuid=$2 AND store_name=$3
        `, [tenantId, operation.record_uuid, operation.store_name]);
      }
    } else if (current.rowCount) {
      await client.query(`
        UPDATE app_records SET record_data=$4::jsonb, updated_at=now(), revision=revision+1, deleted_at=NULL
        WHERE tenant_id=$1 AND record_uuid=$2 AND store_name=$3
      `, [tenantId, operation.record_uuid, operation.store_name, JSON.stringify(operation.record_data)]);
    } else {
      await client.query(`
        INSERT INTO app_records(record_uuid,tenant_id,store_name,record_data)
        VALUES($1,$2,$3,$4::jsonb)
      `, [operation.record_uuid, tenantId, operation.store_name, JSON.stringify(operation.record_data)]);
    }
    applied++;
    acceptedOperationUuids.push(operation.operation_uuid);
  }

  return { applied, skipped, acceptedOperationUuids, conflicts, strategy: 'sequential_fallback' };
}

/**
 * Applies a sync batch inside the caller's already-open PostgreSQL transaction.
 * Caller must hold the tenant-scoped advisory lock and validate all operations.
 */
export async function applySyncBatch(client, tenantId, operations) {
  if (!Array.isArray(operations) || operations.length === 0) {
    return { applied: 0, skipped: 0, acceptedOperationUuids: [], conflicts: [], strategy: 'empty' };
  }
  if (!canUseSetBasedPath(operations)) {
    return applySequential(client, tenantId, operations);
  }

  const seenResult = await client.query(`
    /* bakry_sync_batch:seen */
    SELECT seen.operation_uuid, seen.tenant_id
    FROM sync_operations AS seen
    INNER JOIN jsonb_to_recordset($1::jsonb) AS incoming(operation_uuid uuid)
      ON incoming.operation_uuid = seen.operation_uuid
  `, [JSON.stringify(operations.map(({ operation_uuid }) => ({ operation_uuid })))]);

  const seenById = new Map((seenResult.rows || []).map(row => [String(row.operation_uuid), row.tenant_id]));
  const acceptedOperationUuids = [];
  let skipped = 0;
  for (const operation of operations) {
    if (!seenById.has(operation.operation_uuid)) continue;
    if (seenById.get(operation.operation_uuid) !== tenantId) {
      const error = new Error('idempotency_collision');
      error.code = 'idempotency_collision';
      throw error;
    }
    skipped++;
    acceptedOperationUuids.push(operation.operation_uuid);
  }

  const unseen = operations.filter(operation => !seenById.has(operation.operation_uuid));
  let currentRows = [];
  if (unseen.length) {
    const currentResult = await client.query(`
      /* bakry_sync_batch:lock_current */
      SELECT record.record_uuid, record.store_name, record.revision
      FROM app_records AS record
      INNER JOIN jsonb_to_recordset($2::jsonb) AS incoming(record_uuid uuid, store_name text)
        ON incoming.record_uuid = record.record_uuid AND incoming.store_name = record.store_name
      WHERE record.tenant_id = $1
      FOR UPDATE OF record
    `, [tenantId, JSON.stringify(unseen.map(({ record_uuid, store_name }) => ({ record_uuid, store_name })))]);
    currentRows = currentResult.rows || [];
  }

  const currentByKey = new Map(currentRows.map(row => [recordKey(row), Number(row.revision) || 0]));
  const conflicts = [];
  const toApply = [];
  for (const operation of unseen) {
    const currentRevision = currentByKey.get(recordKey(operation)) ?? 0;
    if (Number(operation.base_revision) !== currentRevision) {
      conflicts.push({
        operation_uuid: operation.operation_uuid,
        record_uuid: operation.record_uuid,
        store_name: operation.store_name,
        server_revision: currentRevision,
        client_base_revision: Number(operation.base_revision)
      });
      continue;
    }
    toApply.push(operation);
  }

  if (toApply.length) {
    const insertOperations = await client.query(`
      /* bakry_sync_batch:insert_operation_ids */
      INSERT INTO sync_operations(operation_uuid, tenant_id)
      SELECT incoming.operation_uuid, $1
      FROM jsonb_to_recordset($2::jsonb) AS incoming(operation_uuid uuid)
    `, [tenantId, JSON.stringify(toApply.map(({ operation_uuid }) => ({ operation_uuid })))]);
    if (Number(insertOperations.rowCount) !== toApply.length) {
      throw new Error('sync_batch_operation_ack_count_mismatch');
    }

    const existingPuts = toApply.filter(operation => operation.action === 'put' && currentByKey.has(recordKey(operation)));
    if (existingPuts.length) {
      const updated = await client.query(`
        /* bakry_sync_batch:update_existing */
        UPDATE app_records AS record
        SET record_data = incoming.record_data,
            updated_at = now(), revision = record.revision + 1, deleted_at = NULL
        FROM jsonb_to_recordset($2::jsonb) AS incoming(record_uuid uuid, store_name text, record_data jsonb)
        WHERE record.tenant_id = $1
          AND record.record_uuid = incoming.record_uuid
          AND record.store_name = incoming.store_name
      `, [tenantId, JSON.stringify(existingPuts.map(({ record_uuid, store_name, record_data }) => ({ record_uuid, store_name, record_data })))]);
      if (Number(updated.rowCount) !== existingPuts.length) throw new Error('sync_batch_update_count_mismatch');
    }

    const newPuts = toApply.filter(operation => operation.action === 'put' && !currentByKey.has(recordKey(operation)));
    if (newPuts.length) {
      const inserted = await client.query(`
        /* bakry_sync_batch:insert_new */
        INSERT INTO app_records(record_uuid, tenant_id, store_name, record_data)
        SELECT incoming.record_uuid, $1, incoming.store_name, incoming.record_data
        FROM jsonb_to_recordset($2::jsonb) AS incoming(record_uuid uuid, store_name text, record_data jsonb)
      `, [tenantId, JSON.stringify(newPuts.map(({ record_uuid, store_name, record_data }) => ({ record_uuid, store_name, record_data })))]);
      if (Number(inserted.rowCount) !== newPuts.length) throw new Error('sync_batch_insert_count_mismatch');
    }

    const existingDeletes = toApply.filter(operation => operation.action === 'delete' && currentByKey.has(recordKey(operation)));
    if (existingDeletes.length) {
      const deleted = await client.query(`
        /* bakry_sync_batch:soft_delete */
        UPDATE app_records AS record
        SET deleted_at = now(), updated_at = now(), revision = record.revision + 1
        FROM jsonb_to_recordset($2::jsonb) AS incoming(record_uuid uuid, store_name text)
        WHERE record.tenant_id = $1
          AND record.record_uuid = incoming.record_uuid
          AND record.store_name = incoming.store_name
      `, [tenantId, JSON.stringify(existingDeletes.map(({ record_uuid, store_name }) => ({ record_uuid, store_name })))]);
      if (Number(deleted.rowCount) !== existingDeletes.length) throw new Error('sync_batch_delete_count_mismatch');
    }

    acceptedOperationUuids.push(...toApply.map(({ operation_uuid }) => operation_uuid));
  }

  return {
    applied: toApply.length,
    skipped,
    acceptedOperationUuids,
    conflicts,
    strategy: 'set_based'
  };
}
