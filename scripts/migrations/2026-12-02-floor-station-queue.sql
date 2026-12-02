-- Migration: 2026-12-02-floor-station-queue (E090, E283).
--
-- E090: jobs queued by stage (PICK, VERIFY, MIX), never by station, so a station going down had
-- nothing to replan: the floor could not say which jobs were waiting on the broken mixing vessel,
-- and there was nowhere to move them. Now:
--
--   production.floor_station         one work station (a pick bench, a weighing bench, a mixing
--                                    vessel) in ONE stage, with what it can do (capabilities) and
--                                    whether it is available. Unavailable always carries a reason.
--   production.floor_job.floor_station_id   the station the job is queued at, within its stage.
--   production.floor_job.station_needs      what the job needs of a station, per stage
--                                           ({"MIX": ["heated"]}); empty means any station.
--   production.floor_job.station_held_reason  set when no eligible station can take the job: the
--                                    job is held, in plain words, and never dropped.
--   production.floor_station_event   every placement, move, hold, override, needs change and
--                                    status change: who or what decided, from where to where, why.
--                                    Append-only (the same trigger as the oil ledger).
--
-- A stage with no station configured keeps queueing by stage, exactly as before.
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-02-floor-station-queue.down.sql

-- @target: main

create table if not exists production.floor_station (
  floor_station_id uuid primary key,
  station_code     varchar(40)  not null unique,
  name             varchar(120) not null,
  stage            varchar(12)  not null check (stage in ('PICK', 'VERIFY', 'MIX')),
  capabilities     text[]       not null default '{}'::text[],
  status           varchar(12)  not null default 'AVAILABLE' check (status in ('AVAILABLE', 'UNAVAILABLE')),
  status_reason    text,
  status_by        varchar(255),
  status_dt        timestamptz,
  created_by       varchar(255),
  created_dt       timestamptz  not null default now(),
  constraint floor_station_unavailable_reason_chk check (status = 'AVAILABLE' or (status_reason is not null and btrim(status_reason) <> ''))
);
create index if not exists floor_station_stage_idx on production.floor_station (stage, status);

alter table production.floor_job add column if not exists floor_station_id uuid references production.floor_station(floor_station_id);
alter table production.floor_job add column if not exists station_needs jsonb not null default '{}'::jsonb;
alter table production.floor_job add column if not exists station_held_reason text;
create index if not exists floor_job_station_open_idx on production.floor_job (floor_station_id) where stage <> 'DONE';

create table if not exists production.floor_station_event (
  floor_station_event_id uuid primary key,
  kind                   varchar(24) not null check (kind in ('STATION_ADDED', 'STATION_UNAVAILABLE', 'STATION_AVAILABLE',
                                                              'JOB_QUEUED', 'JOB_MOVED', 'JOB_HELD', 'JOB_OVERRIDE', 'JOB_NEEDS')),
  floor_station_id       uuid,
  floor_job_id           uuid,
  stage                  varchar(12),
  from_station_id        uuid,
  to_station_id          uuid,
  suggested_station_id   uuid,
  reason                 text not null check (btrim(reason) <> ''),
  by_system              boolean not null default false,
  actor                  varchar(255),
  at                     timestamptz not null default clock_timestamp()
);
create index if not exists floor_station_event_job_idx on production.floor_station_event (floor_job_id, at);
create index if not exists floor_station_event_station_idx on production.floor_station_event (floor_station_id, at);

create or replace function production.stk_append_only() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only: a stock movement is corrected by a new row, never rewritten', tg_table_name;
end $$;
drop trigger if exists floor_station_event_append_only on production.floor_station_event;
create trigger floor_station_event_append_only before update or delete on production.floor_station_event
  for each row execute function production.stk_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'floor-station-queue grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'floor-station-queue grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert, update on production.floor_station to %I', app);
  execute format('grant select, insert on production.floor_station_event to %I', app);
end $$;
