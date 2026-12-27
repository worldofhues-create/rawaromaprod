-- Migration: 2026-12-27-blend-slowdown. The slow-down after the high-speed minutes, as a rule.
--
-- FLOOR-KIOSK: the Blend screen asks "How much time?" (15 minutes chosen unless the machine or the
-- `blend.minutes` rule says otherwise), runs that at high speed, then tells the worker to turn the machine
-- down step by step to a stop. The owner gave no schedule, so the steps are rule data the plant can change:
-- `blend.slowdown` = {"steps": 3, "minutes_each": 1}. No speed figure is kept anywhere: none was given.
-- No column is added: the minutes asked go in production.floor_blend.planned_minutes, which exists.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-27-blend-slowdown.down.sql

-- @target: main

insert into platform.policy (policy_key, title, description) values
  ('blend.slowdown', 'Blending slow-down',
   'After the high-speed minutes the Blend screen tells the worker to turn the machine down step by step, then to stop. steps: how many times it says Slower (0 to 10). minutes_each: how long each step lasts (1 to 60). Rules can match the machine code.')
on conflict (policy_key) do nothing;
insert into platform.policy_version (policy_key, version, body, reason, created_by) values
  ('blend.slowdown', 1, '{"rules":[],"hasDefault":true,"defaultValue":{"steps":3,"minutes_each":1}}',
   'Ships as three steps of one minute until an admin changes it', 'system')
on conflict (policy_key, version) do nothing;
