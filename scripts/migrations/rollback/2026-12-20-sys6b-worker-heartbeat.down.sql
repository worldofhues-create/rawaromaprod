-- Rollback for 2026-12-20-sys6b-worker-heartbeat (SYS-6b). Drops the worker's last-loop stamp. /health
-- then leaves the worker field out (it checks that the table exists), and the heartbeat service logs a
-- failed stamp once a minute until it is rolled back too.

-- @target: main

drop table if exists platform.worker_heartbeat;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-20-sys6b-worker-heartbeat%';
