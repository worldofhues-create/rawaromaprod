-- Rollback for 2026-12-20-sys6c-app-role-grants (SYS-6b, FA-15). Takes back the application role's grants
-- on the two tables. The worker heartbeat then fails to stamp again and /health leaves the worker field out.

-- @target: main

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null or not exists (select 1 from pg_roles where rolname = app) then
    return;
  end if;
  if to_regclass('platform.worker_heartbeat') is not null then
    execute format('revoke select, insert, update on platform.worker_heartbeat from %I', app);
  end if;
  if to_regclass('bridge.staff_attendance') is not null then
    execute format('revoke select, insert on bridge.staff_attendance from %I', app);
  end if;
end $$;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-20-sys6c-app-role-grants%';
