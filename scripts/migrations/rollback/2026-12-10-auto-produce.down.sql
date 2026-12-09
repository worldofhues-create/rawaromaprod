-- Rollback for 2026-12-10-auto-produce (AUTO-PRODUCE). Removes the planning.auto_produce rule, its
-- versions, overrides and decision log. Production orders, pick lists and floor jobs the rule made stay
-- (they are records, created_by automation:auto-produce). The code that reads the rule must be rolled
-- back with this: without the rule the sweep finds no policy and produces nothing.

-- @target: main

delete from platform.policy_decision where policy_key = 'planning.auto_produce';
delete from platform.policy_override where policy_key = 'planning.auto_produce';
delete from platform.policy_version where policy_key = 'planning.auto_produce';
delete from platform.policy where policy_key = 'planning.auto_produce';
delete from public.schema_migrations where id like '2026-12-10-auto-produce%';
