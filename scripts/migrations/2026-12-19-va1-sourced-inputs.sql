-- Migration: 2026-12-19-va1-sourced-inputs (VA-1)
--
-- ADDITIVE + IDEMPOTENT ONLY. A Vault certificate now says whether every input material's
-- allergen / IFRA data named its source document when it was calculated. Before, a clerk's
-- unsourced "complete" tick (or a CSV import, which wrote the literal 'csv import' as its
-- source) became a customer's IFRA and allergen document, issued by RAC OS with no person.
-- Older certificates read false: RAC OS will not issue them by rule, a person decides.
--
--   @target: formula  formula.compliance_certificate.inputs_sourced (the Vault's own record)
--   @target: main     bridge.compliance_certificate.inputs_sourced  (the main box's pulled copy)
-- Rollback: scripts/migrations/rollback/2026-12-19-va1-sourced-inputs.down.sql

-- @target: formula
alter table formula.compliance_certificate add column if not exists inputs_sourced boolean not null default false;

-- @target: main
alter table bridge.compliance_certificate add column if not exists inputs_sourced boolean not null default false;
