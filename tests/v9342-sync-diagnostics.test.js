import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../js/sync/sync-diagnostics.js', import.meta.url), 'utf8');
function load() {
  const context = { window: {}, MotoDB: {}, Date, Map, Set, Number, String, Object, Array, Promise, Math };
  context.window.MotoDB = context.MotoDB;
  vm.runInNewContext(source, context);
  return context.window.BakrySyncAudit;
}

test('sync audit summarizes queued work and isolated conflicts without record payloads', () => {
  const audit = load();
  const outbox = [
    { operation_uuid: 'op-1', record_uuid: 'row-1', store_name: 'customers', action: 'put', base_revision: 2, tenant_id: 'tenant', device_id: 'device', device_mode: 'primary', created_at: '2026-12-02T10:00:00Z', record_data: { name: 'PRIVATE NAME', phone: '01000000000' } },
    { operation_uuid: 'op-2', record_uuid: 'row-1', store_name: 'customers', action: 'put', base_revision: 3, tenant_id: 'tenant', device_id: 'device', device_mode: 'primary', created_at: '2026-12-02T11:00:00Z', record_data: { name: 'PRIVATE NAME' } },
    { operation_uuid: 'op-3', record_uuid: 'sale-1', store_name: 'sales', action: 'put', base_revision: 0, created_at: '2026-12-02T12:00:00Z' }
  ];
  const conflicts = { 'op-2': { store_name: 'customers', server_revision: 5, client_base_revision: 3, detected_at: '2026-12-02T11:01:00Z' }, 'orphan': { store_name: 'sales' } };
  const report = audit.summarize(outbox, conflicts, { tenantId: 'tenant', deviceId: 'device' });
  assert.equal(report.outbox.total, 3);
  assert.equal(report.outbox.by_store.customers, 2);
  assert.equal(report.outbox.repeated_record_groups, 1);
  assert.equal(report.outbox.by_identity_issue.missing_tenant, 1);
  assert.equal(report.conflicts.total, 2);
  assert.equal(report.conflicts.orphan_conflicts, 1);
  assert.equal(report.conflicts.details[0].base_snapshot_available, false);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('PRIVATE NAME'), false);
  assert.equal(serialized.includes('01000000000'), false);
});

test('diagnostics source is strictly read-only and never exports auth/session secrets', () => {
  assert.match(source, /read_only_sync_forensics/);
  assert.match(source, /report_is_read_only:\s*true/);
  assert.doesNotMatch(source, /cloud_refresh_token|accessToken|refreshToken|password_hash|record_data\s*:/);
  assert.match(source, /automatic_merge_eligible:\s*false/);
});
