-- Migration: 2026-12-20-sys6c-app-role-grants (SYS-6b, FA-15). The application role may use the two tables
-- this lane created.
--
-- 2026-12-20-sys6b-worker-heartbeat and 2026-12-20-br4-fa15-bridge-signals each created a table and granted
-- nothing on it. Production (d2bf1b3d, 19 Dec 21:26 UTC) then logged "worker heartbeat not stamped:
-- permission denied for table worker_heartbeat" once a minute, so /health never showed the worker field
-- SYS-6b exists for, and RAC OS could not tell a stopped worker from a quiet one: the defect it was built
-- to close. bridge.staff_attendance would have refused the first staff.attendance.changed the same way,
-- and the importer's transaction would have rolled back the inbound event with it.
--
-- Named sys6c, not sys6b-...-grants: migrations run in name order, '-' sorts before '.', and a grant
-- that ran before its table exists fails on an empty database.
--
-- App-role grants follow 2026-09-26-automation-app-role-grants.sql: the role is the DB_APP_ROLE
-- parameter (`rawprod.app_role`), never a literal; unset -> notice, no grant. IDEMPOTENT: re-granting
-- what is already held is a no-op. Rollback:
-- scripts/migrations/rollback/2026-12-20-sys6c-app-role-grants.down.sql

-- @target: main

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'sys6c grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'sys6c grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant usage on schema platform, bridge to %I', app);
  -- The heartbeat is an upsert on one row per worker: insert, and update on conflict. /health reads it.
  execute format('grant select, insert, update on platform.worker_heartbeat to %I', app);
  -- An attendance change is written once per inbound event and read by the floor; never changed or deleted.
  execute format('grant select, insert on bridge.staff_attendance to %I', app);
end $$;
