-- Migration: 2026-12-20-fa7-weighing-tolerance (FA-7). The weighing tolerance becomes rule data.
--
-- Every floor line took WEIGHING_TOLERANCE_PCT (default 1 %), one environment value for the whole plant
-- that no screen could set. This seeds the policy `weighing.tolerance` on the Rules screen: rules by
-- material family, floor code or material, a one-material override by an admin with a reason, and v1's
-- OTHERWISE `{ "pct": null }` = the plant setting. So nothing changes on the floor until a person
-- publishes a rule; the tolerances themselves are the owner's to supply, none is invented here.
--
-- ADDITIVE + IDEMPOTENT. No table changes. Rollback:
-- scripts/migrations/rollback/2026-12-20-fa7-weighing-tolerance.down.sql

-- @target: main

insert into platform.policy (policy_key, title, description) values
  ('weighing.tolerance', 'Weighing tolerance',
   'How far a weighed line may be from its target, as a percentage, per material family, floor code or material. Otherwise the plant setting (1 % unless the server says otherwise). Kept on each floor line when its job opens, so a change never moves a job already on the floor.')
on conflict (policy_key) do nothing;

insert into platform.policy_version (policy_key, version, body, reason, created_by) values
  ('weighing.tolerance', 1, '{"rules":[],"hasDefault":true,"defaultValue":{"pct":null}}',
   'FA-7 (20 Dec 2026): ships as the plant setting for every material until an admin publishes rules', 'system')
on conflict (policy_key, version) do nothing;
