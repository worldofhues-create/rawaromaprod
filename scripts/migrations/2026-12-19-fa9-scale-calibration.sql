-- Migration: 2026-12-19-fa9-scale-calibration (FA-9). Scale calibration and the daily check-weight.
--
-- A scale that reads heavy after a knock was trusted like any other: no calibration or check-weight
-- was recorded anywhere, and any fresh stable reading was accepted as "from scale". This table holds a
-- scale's external calibration (certificate, next due date) and its daily check-weights (test weight,
-- what the scale read, passed). floor-ops/scale-calibration.ts refuses a calibrated scale that is past
-- due or has no passing check-weight today. A scale with no calibration row is not stopped (opt-in).
--
-- ADDITIVE. One new table, append-only by use. Rollback:
-- scripts/migrations/rollback/2026-12-19-fa9-scale-calibration.down.sql

-- @target: main

create table if not exists platform.scale_calibration (
  scale_calibration_id uuid primary key default gen_random_uuid(),
  device_id        uuid not null references platform.device_master (device_id),
  kind             varchar(12) not null check (kind in ('CALIBRATION', 'CHECK_WEIGHT')),
  due_date         date,
  certificate_ref  varchar(120),
  check_weight_mg  bigint check (check_weight_mg > 0),
  read_mg          bigint check (read_mg > 0),
  passed           boolean not null,
  recorded_by      varchar(255) not null,
  recorded_at      timestamptz not null default now(),
  constraint scale_calibration_shape_chk check (
    (kind = 'CALIBRATION' and due_date is not null and length(btrim(coalesce(certificate_ref, ''))) > 0)
    or (kind = 'CHECK_WEIGHT' and check_weight_mg is not null and read_mg is not null))
);
create index if not exists scale_calibration_device_idx on platform.scale_calibration (device_id, kind, recorded_at desc);
