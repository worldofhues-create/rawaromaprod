-- Rollback of 2026-12-08-c28-despatch-shelf (C28). DESTRUCTIVE for the despatch shelf log: export
-- sales.despatch_shelf_put first. Shipments, cartons and dispatches are not touched. Roll the code back
-- first: the logistics station refuses carton checks without this table.
-- @target: main
drop trigger if exists despatch_shelf_put_append_only on sales.despatch_shelf_put;
drop table if exists sales.despatch_shelf_put;
delete from public.schema_migrations where id like '2026-12-08-c28-despatch-shelf%';
