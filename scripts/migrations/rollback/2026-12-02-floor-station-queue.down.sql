-- Rollback of 2026-12-02-floor-station-queue (E090, E283). DESTRUCTIVE for the station log and the
-- station queue: export production.floor_station and production.floor_station_event first. Jobs
-- fall back to queueing by stage; nothing about a job's lines, steps or stock is touched.
-- @target: main
drop trigger if exists floor_station_event_append_only on production.floor_station_event;
drop table if exists production.floor_station_event;
drop index if exists production.floor_job_station_open_idx;
alter table production.floor_job drop column if exists station_held_reason;
alter table production.floor_job drop column if exists station_needs;
alter table production.floor_job drop column if exists floor_station_id;
drop table if exists production.floor_station;
delete from public.schema_migrations where id like '2026-12-02-floor-station-queue%';
