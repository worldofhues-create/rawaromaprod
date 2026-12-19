-- Rollback for 2026-12-19-fa9-scale-calibration (FA-9). Drops the calibration and check-weight record.
-- Roll back floor-ops/scale-calibration.ts with this: ScaleService and FloorStationService read the
-- table on every "scale" weight, and would fail on a missing relation.

-- @target: main

drop index if exists platform.scale_calibration_device_idx;
drop table if exists platform.scale_calibration;
