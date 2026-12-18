-- Migration: 2026-12-19-fa1-receipt-supplier-lot (FA-1). The supplier's lot number and the CoA
-- reference on every receiving audit line, or the words for why the delivery gave none.
--
-- The material-audit kiosk wrote the GRN with only the dates, so every raw lot it received had
-- no supplier lot and no certificate reference: a recall from a supplier could not find our lots,
-- and our recall could not go back to theirs. ReceivingService.submit now carries both into the
-- GRN line and the raw lot (columns added by 2026-11-23-stk-materials and 2026-11-24-imports), and
-- keeps here, per audit line, what the receiver typed or why there was nothing to type.
--
-- ADDITIVE. Four nullable columns; audit lines written before this have none of them and stay so
-- (nobody gave a reason then, and none is made up now). The check is NOT VALID for that reason:
-- it binds every new line that received goods, not the rows already there.
-- Rollback: scripts/migrations/rollback/2026-12-19-fa1-receipt-supplier-lot.down.sql

-- @target: main

alter table inventory.receiving_audit_line add column if not exists supplier_lot_ref varchar(100);
alter table inventory.receiving_audit_line add column if not exists supplier_lot_ref_absent_reason text;
alter table inventory.receiving_audit_line add column if not exists certificate_ref varchar(100);
alter table inventory.receiving_audit_line add column if not exists certificate_ref_absent_reason text;
do $$ begin
  alter table inventory.receiving_audit_line add constraint receiving_audit_line_origin_chk check (
    received_base = 0 or (
      (supplier_lot_ref is not null or length(trim(coalesce(supplier_lot_ref_absent_reason, ''))) > 0)
      and (certificate_ref is not null or length(trim(coalesce(certificate_ref_absent_reason, ''))) > 0))) not valid;
exception when duplicate_object then null; end $$;
