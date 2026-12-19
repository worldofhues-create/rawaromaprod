-- Migration: 2026-12-19-fa11-mix-output (FA-11). A floor batch is booked at what came off the mixer.
--
-- Mix finish booked the oil batch at the sum of the weighed inputs. Real output is lower (vessel
-- hold-up, evaporation), so the ledger held oil that did not exist and an order could end short with
-- nobody told. The mixer now weighs the batch; the job keeps what went in, what came out, who weighed
-- it and when. Integer mg.
--
-- ADDITIVE. Nullable columns: jobs finished before this have no output weight and keep none (we do not
-- invent one). The check makes an output, when present, positive and carry the person and the time.
-- Rollback: scripts/migrations/rollback/2026-12-19-fa11-mix-output.down.sql

-- @target: main

alter table production.floor_job add column if not exists input_mg bigint;
alter table production.floor_job add column if not exists output_mg bigint;
alter table production.floor_job add column if not exists output_by varchar(255);
alter table production.floor_job add column if not exists output_dt timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'floor_job_output_chk') then
    alter table production.floor_job add constraint floor_job_output_chk check (
      output_mg is null or (output_mg > 0 and input_mg is not null and input_mg > 0 and output_by is not null and output_dt is not null));
  end if;
end $$;
