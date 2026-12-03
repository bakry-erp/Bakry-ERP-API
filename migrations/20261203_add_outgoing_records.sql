-- Bakry ERP V9.3.47: add synced outgoing-register records without touching existing rows.
BEGIN;
ALTER TABLE app_records DROP CONSTRAINT IF EXISTS app_records_store_name_check;
ALTER TABLE app_records ADD CONSTRAINT app_records_store_name_check CHECK (store_name IN (
  'customers','guarantors','suppliers','products','units','sales','installments',
  'transactions','supplier_dues','audit_logs','branches','defaults','traffic',
  'notifications','collection_notes','outgoing_records'
));
COMMIT;
