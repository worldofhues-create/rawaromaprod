-- Migration: 2026-12-20-fa14-station-min-people (FA-14). Warn when a shift is planned too thin.
--
-- Separation of duties is fixed (nobody verifies a pick they made, nobody mixes a job they picked or
-- verified), so a night shift of one or two people cannot finish a job, and the floor said so only at
-- mix time, to a batch already verified. The station board now warns ahead of time. How many people a
-- station needs is a SETTING a supervisor enters on the Stations screen ("Set minimum"), kept here with
-- who set it and when. NULL is "minimum not set": the board says so and makes no claim for the station.
--
-- ADDITIVE + IDEMPOTENT. Nullable columns; existing stations stay "not set" (we do not invent a number).
-- Rollback: scripts/migrations/rollback/2026-12-20-fa14-station-min-people.down.sql

-- @target: main

alter table production.floor_station add column if not exists min_people integer;
alter table production.floor_station add column if not exists min_people_by varchar(255);
alter table production.floor_station add column if not exists min_people_dt timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'floor_station_min_people_chk') then
    alter table production.floor_station add constraint floor_station_min_people_chk check (min_people is null or min_people between 1 and 50);
  end if;
end $$;
