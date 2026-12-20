-- Rollback for 2026-12-20-plt3-backup-run (PLT-3). Drops the backup runs' record. /health then leaves the
-- backup field out (it checks that the table exists), and rawprod-backup.sh says once per run on stderr
-- that the run is not recorded; the backup itself goes on.

-- @target: main

drop table if exists platform.backup_run;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-20-plt3-backup-run%';
