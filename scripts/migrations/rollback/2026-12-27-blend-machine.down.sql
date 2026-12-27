-- Rollback for 2026-12-27-blend-machine. DESTRUCTIVE: which machine each batch was blended in, its speed,
-- the cleaning confirmations and the early-end reasons go with the columns, and the machines registered on
-- Devices are deleted (the old check cannot hold them). Export first if wanted:
--   select * from platform.device_master where kind = 'blending_machine';
--   select * from production.floor_blend where machine_id is not null;
-- The blends themselves (batch, station, who, when) stay. Roll the code back with it.

-- @target: main

drop index if exists production.floor_blend_machine_open_uq;
drop index if exists production.floor_blend_machine_idx;
alter table production.floor_blend drop constraint if exists floor_blend_machine_chk;
alter table production.floor_blend drop constraint if exists floor_blend_run_chk;
alter table production.floor_blend
  drop column if exists machine_id, drop column if exists machine_method, drop column if exists machine_reason,
  drop column if exists rpm, drop column if exists planned_minutes, drop column if exists planned_rule_version,
  drop column if exists cleaned_after_batch, drop column if exists cleaned_confirmed_by,
  drop column if exists cleaned_confirmed_at, drop column if exists early_reason;

drop index if exists platform.device_master_blending_code_uq;
delete from platform.floor_alert where subject_type = 'device' and subject_id in (select device_id from platform.device_master where kind = 'blending_machine');
delete from platform.device_master where kind = 'blending_machine';
alter table platform.device_master drop constraint if exists device_master_kind_check;
alter table platform.device_master add constraint device_master_kind_check
  check (kind in ('label_printer', 'display', 'kiosk', 'scale', 'scanner', 'temp_sensor'));

delete from platform.policy_decision where policy_key = 'blend.minutes';
delete from platform.policy_override where policy_key = 'blend.minutes';
delete from platform.policy_version where policy_key = 'blend.minutes';
delete from platform.policy where policy_key = 'blend.minutes';
delete from public.schema_migrations where id like '2026-12-27-blend-machine%';
