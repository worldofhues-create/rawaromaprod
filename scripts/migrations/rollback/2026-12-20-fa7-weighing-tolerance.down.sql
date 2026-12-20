-- Rollback for 2026-12-20-fa7-weighing-tolerance (FA-7). Removes the weighing.tolerance rule, its
-- versions, overrides and decisions. Floor lines keep the tolerance_ppm they were opened with (records).
-- Roll the code back with it: without the policy the floor reads no version and uses the plant setting.

-- @target: main

delete from platform.policy_decision where policy_key = 'weighing.tolerance';
delete from platform.policy_override where policy_key = 'weighing.tolerance';
delete from platform.policy_version where policy_key = 'weighing.tolerance';
delete from platform.policy where policy_key = 'weighing.tolerance';
delete from public.schema_migrations where id like '2026-12-20-fa7-weighing-tolerance%';
