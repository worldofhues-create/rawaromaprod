-- Migration: 2026-12-20-plt3-backup-run (PLT-3). Each backup run's outcome, in RawProd's own database.
--
-- infra/aws/backup/rawprod-backup.sh wrote straight to S3 and kept no record: a run that failed said so
-- on the deploy's terminal and nowhere else, and RAW OS's Platform -> Health could not tell a factory
-- whose last restore point was an hour old from one whose last was a month old. The script now inserts a
-- row here when it starts and closes it when it ends (ok, bytes, or the failure in words), with the owner
-- URL it already reads for pg_dump. The public /health reads the latest finished run and the latest good
-- one (backend-kernel health.controller.ts): times and a yes/no only, never the bucket or the key.
--
-- ADDITIVE. One new table; the application role may read it (the script writes as the owner). The grant
-- follows 2026-12-20-sys6c-app-role-grants.sql: the role is the DB_APP_ROLE parameter
-- (`rawprod.app_role`), never a literal; unset -> notice, no grant. Rollback:
-- scripts/migrations/rollback/2026-12-20-plt3-backup-run.down.sql

-- @target: main

create table if not exists platform.backup_run (
  backup_run_id uuid primary key default gen_random_uuid(),
  kind          varchar(40) not null,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  ok            boolean,
  location      text,
  bytes         bigint,
  detail        text,
  constraint backup_run_outcome_chk check ((finished_at is null) = (ok is null))
);
create index if not exists backup_run_finished_idx on platform.backup_run (finished_at desc) where finished_at is not null;

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'plt3 grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'plt3 grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant usage on schema platform to %I', app);
  -- /health reads it; only the backup script, as the owner, writes it.
  execute format('grant select on platform.backup_run to %I', app);
end $$;
