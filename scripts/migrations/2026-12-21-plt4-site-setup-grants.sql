-- Migration: 2026-12-21-plt4-site-setup-grants (PLT-4). The application role may open a site.
--
-- "Open a new site" (backend/api/src/platform-ops/site-setup.service.ts) writes an organization to
-- iam.org_master and its site to location.location_master (typed SITE in location.location_type_master),
-- and reads the checklist from iam.user_master, platform.operating_rule and platform.device_master. No
-- table is created. The application role is granted what those statements need, so the first site opened
-- in production does not fail on "permission denied" the way the worker heartbeat did (sys6c).
--
-- App-role grants follow 2026-12-20-sys6c-app-role-grants.sql: the role is the DB_APP_ROLE parameter
-- (`rawprod.app_role`), never a literal; unset -> notice, no grant. IDEMPOTENT: re-granting what is
-- already held is a no-op. Rollback: scripts/migrations/rollback/2026-12-21-plt4-site-setup-grants.down.sql

-- @target: main

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'plt4 grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'plt4 grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant usage on schema iam, location, platform to %I', app);
  -- Opening a site inserts the organization, its site and (once) the SITE type. Nothing here updates or
  -- deletes: a site opened by mistake is a decision for the owner, not a button.
  execute format('grant select, insert on iam.org_master to %I', app);
  execute format('grant select, insert on location.location_master, location.location_type_master to %I', app);
  -- The checklist's reads.
  execute format('grant select on iam.user_master, platform.operating_rule, platform.device_master to %I', app);
end $$;
