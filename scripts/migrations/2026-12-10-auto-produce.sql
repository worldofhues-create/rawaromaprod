-- Migration: 2026-12-10-auto-produce (AUTO-PRODUCE, GAP-1; owner 10 Dec 2026: hands-free
-- manufacturing). Seeds the rule that lets an accepted ALEMBIC requirement become a production
-- order, a pick list and a floor job with no planner's click:
--
--   platform.policy planning.auto_produce   v1 = OTHERWISE false. OFF for every product until an
--       admin publishes rules naming the products (product_code, sku) or classes (product_class)
--       it covers. A person can turn it off for one requirement with a reason (record_type
--       production_requirement). Raw-material reservation and every QC step are unchanged; when raw
--       material is short nothing is produced and the shortage is raised instead.
--
-- ADDITIVE + IDEMPOTENT. No table changes: the rule is data in the existing rules engine.
-- Rollback: scripts/migrations/rollback/2026-12-10-auto-produce.down.sql

-- @target: main

insert into platform.policy (policy_key, title, description) values
  ('planning.auto_produce', 'Produce by itself',
   'Whether an accepted sales requirement becomes a production order, pick list and floor job with no planner''s click. Off unless a rule names the product or its class. Raw stock is reserved and QC runs as always; when raw material is short it is not produced and the shortage is raised.')
on conflict (policy_key) do nothing;

insert into platform.policy_version (policy_key, version, body, reason, created_by) values
  ('planning.auto_produce', 1, '{"rules":[],"hasDefault":true,"defaultValue":false}',
   'Ships off (AUTO-PRODUCE, 10 Dec 2026): a person plans every requirement until an admin publishes rules naming products or classes', 'system')
on conflict (policy_key, version) do nothing;
