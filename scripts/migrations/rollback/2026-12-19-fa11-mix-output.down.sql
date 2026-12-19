-- Rollback for 2026-12-19-fa11-mix-output (FA-11). Drops the weighed output of floor batches. The oil
-- batches already booked at their output keep that figure (it is the true one); only the record of the
-- input sum, the output read and who weighed it is lost. Roll back FloorStationService.completeMix with
-- this: it writes these columns.

-- @target: main

alter table production.floor_job drop constraint if exists floor_job_output_chk;
alter table production.floor_job drop column if exists output_dt;
alter table production.floor_job drop column if exists output_by;
alter table production.floor_job drop column if exists output_mg;
alter table production.floor_job drop column if exists input_mg;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-19-fa11-mix-output%';
