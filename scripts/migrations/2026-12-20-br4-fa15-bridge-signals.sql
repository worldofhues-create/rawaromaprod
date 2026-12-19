-- Migration: 2026-12-20-br4-fa15-bridge-signals (BR-4, FA-15). What the factory last told RAC OS about a
-- requirement's ready date, and who RAC OS says is in today.
--
-- BR-4: the factory's ready date for an order moved (a batch resting longer, the floor queue) and RAC OS
-- heard nothing, so sales learned of a missed promise from the customer. The ETA sweep
-- (api/src/produce/eta-signal-sweep.service.ts) sends ProductionEtaChanged when the date moves by a day or
-- more; eta_told_ready_by/eta_told_at hold the date last sent and when, so the same date is never sent
-- twice, and eta_checked_at puts the longest-unchecked requirement first in the next round.
--
-- FA-15: RAC OS People sends staff.attendance.changed (checked in, checked out, on leave). One row per fact,
-- keyed by the inbound event, so a re-send is a no-op and the latest `at` for a person and a day wins. The
-- floor's mixer suggestion skips a mixer whose latest mark today is not `present`; a mixer with no mark is
-- treated as before (RAC OS may not be sending yet).
--
-- ADDITIVE. Three nullable columns and one new table. Rollback:
-- scripts/migrations/rollback/2026-12-20-br4-fa15-bridge-signals.down.sql

-- @target: main

alter table bridge.production_requirement add column if not exists eta_told_ready_by date;
alter table bridge.production_requirement add column if not exists eta_told_at timestamptz;
alter table bridge.production_requirement add column if not exists eta_checked_at timestamptz;

create table if not exists bridge.staff_attendance (
  staff_attendance_id uuid primary key default gen_random_uuid(),
  staff_id         varchar(255) not null,
  day              date not null,
  status           varchar(12) not null check (status in ('present', 'absent', 'leave', 'checked_out')),
  at               timestamptz not null,
  inbound_event_id uuid not null unique,
  recorded_at      timestamptz not null default now()
);
create index if not exists staff_attendance_staff_day_idx on bridge.staff_attendance (staff_id, day, at desc);
