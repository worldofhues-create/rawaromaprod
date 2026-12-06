-- Rollback of 2026-12-07-device-revoke-reason (DEVICE-REVOKE). Drops the reason column. Revokes
-- themselves stay revoked (status, revoked_at, revoked_by are untouched); only the words go, which is
-- why this is run only together with the code that writes them.
-- @target: main
alter table platform.device_master drop column if exists revoked_reason;
