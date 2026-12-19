-- Rollback for 2026-12-20-br4-fa15-bridge-signals (BR-4, FA-15). Drops the record of the ready date last
-- told to RAC OS (the next sweep after a re-apply sends the current date once) and the attendance marks
-- RAC OS sent (the mixer suggestion goes back to ignoring attendance). Roll back the ETA sweep, the
-- importer's staff.attendance.changed branch and FloorStationService's attendance read with this.

-- @target: main

drop index if exists bridge.staff_attendance_staff_day_idx;
drop table if exists bridge.staff_attendance;
alter table bridge.production_requirement drop column if exists eta_checked_at;
alter table bridge.production_requirement drop column if exists eta_told_at;
alter table bridge.production_requirement drop column if exists eta_told_ready_by;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-20-br4-fa15-bridge-signals%';
