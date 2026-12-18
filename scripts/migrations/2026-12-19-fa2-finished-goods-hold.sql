-- Migration: 2026-12-19-fa2-finished-goods-hold (FA-2). A hold may name a finished-goods lot.
--
-- inventory.lot_hold held only RM_LOT and OIL_BATCH, and only raw-lot holds were ever read. A hold or a
-- recall on an oil batch QC had already released stopped nothing: the oil was filled, packed, put away,
-- sent to RAC OS as fg.batch.received and despatched. The gate (backend-kernel lot-hold-gate.ts) now
-- refuses every onward step for a held oil batch or finished-goods lot, and a single filled lot (a loose
-- cap on one carton) can be held by itself: subject_type FG_BATCH, subject_id the finished-good batch.
--
-- ADDITIVE: the check is widened; no row changes.
-- Rollback: scripts/migrations/rollback/2026-12-19-fa2-finished-goods-hold.down.sql

-- @target: main

alter table inventory.lot_hold drop constraint if exists lot_hold_subject_type_check;
alter table inventory.lot_hold add constraint lot_hold_subject_type_check check (subject_type in ('RM_LOT', 'OIL_BATCH', 'FG_BATCH'));
