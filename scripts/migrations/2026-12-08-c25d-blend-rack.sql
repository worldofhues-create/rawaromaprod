-- Migration: 2026-12-08-c25d-blend-rack (C25d, C31).
--
-- C25d: the owner's floor flow runs Mix -> blending machine -> "READY FOR QC" -> QC 1 -> QC 1 rack ->
-- maceration. Before this, a mixed batch went straight to QC 1 with no record that it was blended,
-- and a batch that passed QC 1 had no place on the floor: the board said "Day 23 of 45" and nobody
-- could say which rack it stood on. Now:
--
--   production.floor_blend       one row per oil batch made on the floor: the blending station, who
--                                started it and when, who ended it and when. QC 1 refuses a floor
--                                batch whose blend has not ended.
--   production.floor_portion_label  one row per label printed at Verify for one weighed portion (its
--                                floor code, never a material name; the weight and unit; the job; the lot).
--                                A second label for the same portion is a REPRINT with a reason.
--   production.batch_rack_put    every put of a batch onto a rack location (QC 1 rack today): the
--                                code, whether it was scanned or typed (typed carries a reason), who
--                                and when. Append-only: a move is a new row; the latest row is where
--                                the batch is.
--
-- C31 (b): the next station checks the previous label by scan before work starts.
--
--   production.floor_handoff     one row per check: what was checked (a floor job or an oil batch), at
--                                which stage (VERIFY, MIX, BLEND, QC1), the code read, SCAN or TYPED (a
--                                typed code carries a reason), who and when. Append-only.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-08-c25d-blend-rack.down.sql

-- @target: main

create table if not exists production.floor_blend (
  floor_blend_id  uuid primary key,
  oil_batch_id    uuid not null unique,   -- soft ref -> production.oil_batch_master
  floor_job_id    uuid references production.floor_job(floor_job_id),
  station         varchar(80) not null,
  started_by      varchar(255) not null,
  started_at      timestamptz not null default clock_timestamp(),
  ended_by        varchar(255),
  ended_at        timestamptz,
  note            text,
  constraint floor_blend_end_chk check ((ended_at is null) = (ended_by is null)),
  constraint floor_blend_order_chk check (ended_at is null or ended_at >= started_at)
);
create index if not exists floor_blend_open_idx on production.floor_blend (started_at) where ended_at is null;

create table if not exists production.floor_portion_label (
  floor_portion_label_id uuid primary key,
  floor_line_id          uuid not null references production.floor_line(floor_line_id),
  reprint                boolean not null default false,
  reason                 text,
  printed_by             varchar(255) not null,
  printed_dt             timestamptz not null default clock_timestamp(),
  constraint floor_portion_label_reprint_chk check (not reprint or (reason is not null and btrim(reason) <> ''))
);
create index if not exists floor_portion_label_line_idx on production.floor_portion_label (floor_line_id, printed_dt);

create table if not exists production.floor_handoff (
  floor_handoff_id uuid primary key,
  subject_type     varchar(12) not null check (subject_type in ('FLOOR_JOB', 'OIL_BATCH')),
  subject_id       uuid not null,
  stage            varchar(12) not null check (stage in ('VERIFY', 'MIX', 'BLEND', 'QC1')),
  code             varchar(80) not null check (btrim(code) <> ''),
  method           varchar(6)  not null check (method in ('SCAN', 'TYPED')),
  reason           text,
  checked_by       varchar(255) not null,
  checked_at       timestamptz not null default clock_timestamp(),
  constraint floor_handoff_typed_reason_chk check (method = 'SCAN' or (reason is not null and btrim(reason) <> ''))
);
create index if not exists floor_handoff_subject_idx on production.floor_handoff (subject_id, stage, checked_at);

create table if not exists production.batch_rack_put (
  batch_rack_put_id uuid primary key,
  oil_batch_id      uuid not null,        -- soft ref -> production.oil_batch_master
  stage             varchar(12) not null check (stage in ('QC1')),
  location_code     varchar(80) not null check (btrim(location_code) <> ''),
  method            varchar(6)  not null check (method in ('SCAN', 'TYPED')),
  reason            text,
  put_by            varchar(255) not null,
  put_at            timestamptz not null default clock_timestamp(),
  constraint batch_rack_put_typed_reason_chk check (method = 'SCAN' or (reason is not null and btrim(reason) <> ''))
);
create index if not exists batch_rack_put_batch_idx on production.batch_rack_put (oil_batch_id, put_at desc);

create or replace function production.stk_append_only() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only: a stock movement is corrected by a new row, never rewritten', tg_table_name;
end $$;
drop trigger if exists floor_handoff_append_only on production.floor_handoff;
create trigger floor_handoff_append_only before update or delete on production.floor_handoff
  for each row execute function production.stk_append_only();
drop trigger if exists batch_rack_put_append_only on production.batch_rack_put;
create trigger batch_rack_put_append_only before update or delete on production.batch_rack_put
  for each row execute function production.stk_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'c25d-blend-rack grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'c25d-blend-rack grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert, update on production.floor_blend to %I', app);
  execute format('grant select, insert on production.floor_handoff to %I', app);
  execute format('grant select, insert on production.floor_portion_label to %I', app);
  execute format('grant select, insert on production.batch_rack_put to %I', app);
end $$;
