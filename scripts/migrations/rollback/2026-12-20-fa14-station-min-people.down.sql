-- Rollback for 2026-12-20-fa14-station-min-people (FA-14). Drops each station's minimum people. The
-- board then has no minimum to warn from: roll back StationQueueService.setMinPeople and the staffing
-- part of board() with this, they read these columns. Only the supervisors' settings are lost; no stock,
-- job or reading is touched.

-- @target: main

alter table production.floor_station drop constraint if exists floor_station_min_people_chk;
alter table production.floor_station drop column if exists min_people_dt;
alter table production.floor_station drop column if exists min_people_by;
alter table production.floor_station drop column if exists min_people;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-20-fa14-station-min-people%';
