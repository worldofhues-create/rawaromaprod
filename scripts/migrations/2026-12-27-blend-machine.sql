-- Migration: 2026-12-27-blend-machine. Blending happens in a machine, and the record says which.
--
-- production.floor_blend kept who blended a batch and when, at a station whose name anybody could type. It
-- did not say in WHICH machine, so nobody could tell what a machine held last, whether it was cleaned
-- between two different oils, whether it was big enough, or how long the oil was meant to turn.
--
--   platform.device_master    a new kind `blending_machine` (Devices screen). config: code (on its label),
--                             maxBatchMg (the largest batch it takes), outOfUse. Not paired, like a scanner.
--   production.floor_blend    the machine, how its label was read (typed carries a reason), the speed when
--                             given, the planned minutes in force at the start, who confirmed the clean and
--                             after which batch, and why a blend was ended early. All null on a blend made
--                             with no machine on file, which stays allowed.
--   platform.policy           `blend.minutes` on the Rules screen: ships as "no set time". No minutes are
--                             invented here, and no machine is: the plant enters its own.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-27-blend-machine.down.sql
-- floor_blend and device_master already grant the application role select, insert and update; those cover
-- new columns (grants repeated below so this file stands alone).

-- @target: main

alter table platform.device_master drop constraint if exists device_master_kind_check;
alter table platform.device_master add constraint device_master_kind_check
  check (kind in ('label_printer', 'display', 'kiosk', 'scale', 'scanner', 'temp_sensor', 'blending_machine'));
create unique index if not exists device_master_blending_code_uq on platform.device_master (upper(config->>'code'))
  where kind = 'blending_machine' and status <> 'revoked';

-- One statement a column: the schema guard reads them that way.
alter table production.floor_blend add column if not exists machine_id           uuid;          -- soft ref -> platform.device_master
alter table production.floor_blend add column if not exists machine_method       varchar(6);
alter table production.floor_blend add column if not exists machine_reason       text;
alter table production.floor_blend add column if not exists rpm                  integer;
alter table production.floor_blend add column if not exists planned_minutes      integer;
alter table production.floor_blend add column if not exists planned_rule_version integer;
alter table production.floor_blend add column if not exists cleaned_after_batch  varchar(80);
alter table production.floor_blend add column if not exists cleaned_confirmed_by varchar(255);
alter table production.floor_blend add column if not exists cleaned_confirmed_at timestamptz;
alter table production.floor_blend add column if not exists early_reason         text;

alter table production.floor_blend drop constraint if exists floor_blend_machine_chk;
alter table production.floor_blend add constraint floor_blend_machine_chk check (
  (machine_id is null) = (machine_method is null)
  and (machine_method is null or machine_method in ('SCAN', 'TYPED'))
  and (machine_method is distinct from 'TYPED' or btrim(coalesce(machine_reason, '')) <> ''));
alter table production.floor_blend drop constraint if exists floor_blend_run_chk;
alter table production.floor_blend add constraint floor_blend_run_chk check (
  (rpm is null or rpm between 1 and 20000)
  and (planned_minutes is null or planned_minutes between 1 and 10080)
  and (cleaned_after_batch is null or (cleaned_confirmed_by is not null and cleaned_confirmed_at is not null)));
-- One batch in a machine at a time, held by the database as well as by the station.
create unique index if not exists floor_blend_machine_open_uq on production.floor_blend (machine_id)
  where machine_id is not null and ended_at is null;
create index if not exists floor_blend_machine_idx on production.floor_blend (machine_id, started_at desc) where machine_id is not null;

insert into platform.policy (policy_key, title, description) values
  ('blend.minutes', 'Blending time',
   'How many minutes a batch turns in the blending machine: a whole number, for example 30. Rules can match the product code, the machine code or the batch weight in kg. Leave it empty for no set time. Kept on each blend when it starts, so a change never moves a blend already running.')
on conflict (policy_key) do nothing;
insert into platform.policy_version (policy_key, version, body, reason, created_by) values
  ('blend.minutes', 1, '{"rules":[],"hasDefault":true,"defaultValue":null}',
   'Ships with no set time until an admin publishes one', 'system')
on conflict (policy_key, version) do nothing;

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'blend-machine grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'blend-machine grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert, update on production.floor_blend to %I', app);
  execute format('grant select, insert, update on platform.device_master to %I', app);
end $$;
