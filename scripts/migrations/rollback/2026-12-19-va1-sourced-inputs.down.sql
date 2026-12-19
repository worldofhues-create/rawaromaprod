-- Rollback of 2026-12-19-va1-sourced-inputs (VA-1). Drops the attestation; RAC OS then reads every
-- certificate as unsourced and leaves each to a person, which is the safe direction.

-- @target: formula
alter table formula.compliance_certificate drop column if exists inputs_sourced;

delete from public.schema_migrations where id like '2026-12-19-va1-sourced-inputs%';

-- @target: main
alter table bridge.compliance_certificate drop column if exists inputs_sourced;
-- Each database keeps its own ledger, so each block clears its own rows (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-19-va1-sourced-inputs%';
