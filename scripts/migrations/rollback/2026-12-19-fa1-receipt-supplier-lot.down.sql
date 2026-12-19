-- Rollback for 2026-12-19-fa1-receipt-supplier-lot (FA-1). Drops the four audit-line columns and
-- their check. The supplier lot and CoA reference already written to inventory.grn_items and
-- inventory.rm_batch_master stay (those columns belong to earlier migrations). Roll the
-- ReceivingService change back with this: it writes these columns.

-- @target: main

alter table inventory.receiving_audit_line drop constraint if exists receiving_audit_line_origin_chk;
alter table inventory.receiving_audit_line drop column if exists certificate_ref_absent_reason;
alter table inventory.receiving_audit_line drop column if exists certificate_ref;
alter table inventory.receiving_audit_line drop column if exists supplier_lot_ref_absent_reason;
alter table inventory.receiving_audit_line drop column if exists supplier_lot_ref;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-19-fa1-receipt-supplier-lot%';
