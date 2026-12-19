-- Rollback for 2026-12-19-fa4-raw-lot-retest (FA-4). Drops the retest record. Expiry dates already
-- changed by an approved retest stay changed (they are the lot's dates now); the record of who proposed
-- and approved each change survives in platform.audit_events (raw_lot.redated). Roll back
-- RawLotRetestService with this: it reads and writes the table.

-- @target: main

drop index if exists inventory.rm_lot_retest_lot_idx;
drop index if exists inventory.rm_lot_retest_open_uq;
drop table if exists inventory.rm_lot_retest;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-19-fa4-raw-lot-retest%';
