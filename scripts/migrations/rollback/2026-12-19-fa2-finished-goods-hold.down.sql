-- Rollback for 2026-12-19-fa2-finished-goods-hold (FA-2). Narrows lot_hold back to RM_LOT and OIL_BATCH.
-- A finished-goods hold already recorded is kept (NOT VALID): it is a record of a lot QA stopped, and
-- dropping it would put the lot back on sale. Roll the code back with this: the old code cannot place one.

-- @target: main

alter table inventory.lot_hold drop constraint if exists lot_hold_subject_type_check;
alter table inventory.lot_hold add constraint lot_hold_subject_type_check check (subject_type in ('RM_LOT', 'OIL_BATCH')) not valid;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-19-fa2-finished-goods-hold%';
