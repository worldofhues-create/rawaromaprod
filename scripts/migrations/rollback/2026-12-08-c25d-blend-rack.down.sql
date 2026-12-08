-- Rollback of 2026-12-08-c25d-blend-rack (C25d, C31). DESTRUCTIVE for the blending record, the hand-off
-- checks and the QC 1 rack log: export production.floor_blend, production.floor_handoff,
-- production.floor_portion_label and production.batch_rack_put first. Nothing about a job's lines, a batch, its QC rounds or stock is touched.
-- @target: main
drop trigger if exists batch_rack_put_append_only on production.batch_rack_put;
drop trigger if exists floor_handoff_append_only on production.floor_handoff;
drop table if exists production.batch_rack_put;
drop table if exists production.floor_handoff;
drop table if exists production.floor_portion_label;
drop table if exists production.floor_blend;
delete from public.schema_migrations where id like '2026-12-08-c25d-blend-rack%';
