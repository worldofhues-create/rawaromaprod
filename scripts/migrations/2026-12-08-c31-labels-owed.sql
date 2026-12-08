-- Migration: 2026-12-08-c31-labels-owed (C31 (a)).
--
-- A label the floor could not print (no printer paired, the printer failed and the job parked, or the
-- browser print dialog was never confirmed) used to leave no trace a station could see: the job said
-- `browser` or `parked` on the Print queue, which pickers, verifiers and mixers cannot open, and a floor
-- label printed through the browser by a role without print-queue rights left no print record at all.
-- The container moved on with no label, and the next station had nothing to scan.
--
-- "Labels owed" is DERIVED, not stored: a label record (platform.print_job not printed; a floor
-- hand-off label or portion label with no printed job and no confirmation) is owed until it is
-- printed. The one new fact is the person at the station saying "yes, it printed" for a browser print
-- that has no print job behind it:
--
--   platform.label_confirm   label kind + the code on the label, who confirmed and when. Append-only.
--
-- A hand-written label does NOT clear the debt: the screen shows the code to write by hand so the
-- container is never unlabelled, and only a reprint (or a confirmed print) clears it.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-08-c31-labels-owed.down.sql

-- @target: main

create table if not exists platform.label_confirm (
  label_confirm_id uuid primary key,
  label_kind       varchar(30)  not null,
  subject_ref      varchar(120) not null,
  confirmed_by     varchar(255) not null,
  confirmed_at     timestamptz  not null default clock_timestamp()
);
create index if not exists label_confirm_subject_idx on platform.label_confirm (label_kind, subject_ref, confirmed_at);

drop trigger if exists label_confirm_append_only on platform.label_confirm;
create trigger label_confirm_append_only before update or delete on platform.label_confirm
  for each row execute function production.stk_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'c31-labels-owed grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'c31-labels-owed grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert on platform.label_confirm to %I', app);
end $$;
