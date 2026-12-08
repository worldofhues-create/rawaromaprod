-- Rollback of 2026-12-09-in-flight-at-deploy (C28, C25d). Removes the ledger row only. The AT-DEPLOY shelf and
-- blend rows it wrote are records (sales.despatch_shelf_put is append-only) and go with their tables when
-- 2026-12-08-c28-despatch-shelf and 2026-12-08-c25d-blend-rack are rolled back; with those tables kept, a
-- re-apply finds nothing left to record and writes nothing.
-- @target: main
delete from public.schema_migrations where id like '2026-12-09-in-flight-at-deploy%';
