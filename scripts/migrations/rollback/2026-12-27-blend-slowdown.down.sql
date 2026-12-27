-- Rollback for 2026-12-27-blend-slowdown. The slow-down rule and its versions go; blends keep their minutes.
-- The Blend screen then uses the built-in three steps of one minute. Roll the code back with it.

-- @target: main

delete from platform.policy_decision where policy_key = 'blend.slowdown';
delete from platform.policy_override where policy_key = 'blend.slowdown';
delete from platform.policy_version where policy_key = 'blend.slowdown';
delete from platform.policy where policy_key = 'blend.slowdown';
delete from public.schema_migrations where id like '2026-12-27-blend-slowdown%';
