-- Migration: 2026-12-20-fa15c-handover-note (FA-15c). The outgoing supervisor's note to the next shift.
--
-- FA-15b put what the floor already holds on one page (Floor > Shift handover), but a note in the
-- supervisor's own words ("MIX-2 smells of the last batch, clean before the next one") had nowhere to go
-- but a phone message or a sheet of paper, and the next shift could start without reading it. Each note is
-- one row: who wrote it, when, the India day, which shift, and the text (3 to 2000 characters). The
-- handover shows the last two days' notes, newest first.
--
-- APPEND-ONLY: a note is corrected by writing another. A trigger refuses UPDATE, DELETE and TRUNCATE, and
-- the application role is granted SELECT and INSERT only. The grant follows
-- 2026-12-20-sys6c-app-role-grants.sql: the role is the DB_APP_ROLE parameter (`rawprod.app_role`), never a
-- literal; unset -> notice, no grant.
--
-- ADDITIVE. One new table. Rollback: scripts/migrations/rollback/2026-12-20-fa15c-handover-note.down.sql

-- @target: main

create table if not exists production.shift_handover_note (
  shift_handover_note_id uuid primary key default gen_random_uuid(),
  day          date not null,
  shift        varchar(40) not null check (length(btrim(shift)) between 1 and 40),
  note         text not null check (length(btrim(note)) between 3 and 2000),
  written_by   varchar(255) not null,
  written_dt   timestamptz not null default clock_timestamp()
);
create index if not exists shift_handover_note_written_idx on production.shift_handover_note (written_dt desc);

create or replace function production.shift_handover_note_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'production.shift_handover_note is append-only: a handover note is corrected by writing another, never rewritten (% refused)', tg_op;
end $$;
drop trigger if exists shift_handover_note_append_only on production.shift_handover_note;
create trigger shift_handover_note_append_only before update or delete on production.shift_handover_note
  for each row execute function production.shift_handover_note_append_only();
drop trigger if exists shift_handover_note_no_truncate on production.shift_handover_note;
create trigger shift_handover_note_no_truncate before truncate on production.shift_handover_note
  for each statement execute function production.shift_handover_note_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'fa15c grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'fa15c grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant usage on schema production to %I', app);
  -- Written once by the supervisor, read by the handover; never changed or deleted.
  execute format('grant select, insert on production.shift_handover_note to %I', app);
end $$;
