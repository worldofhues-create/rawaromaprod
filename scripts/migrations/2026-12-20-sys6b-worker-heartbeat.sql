-- Migration: 2026-12-20-sys6b-worker-heartbeat (SYS-6b). When the worker last went round its loop.
--
-- RAC OS could not tell a stopped RawProd worker from a quiet one without a person signing in: the bridge,
-- the auto-produce sweep and the alerts all run in the worker, and /health only proved the API and the
-- database. The worker now stamps this row every minute (api/src/heartbeat/worker-heartbeat.service.ts)
-- and the public /health JSON shows that time and its age in seconds. Nothing else: no host, no queue.
--
-- ADDITIVE. One new table, one row per worker name. Rollback:
-- scripts/migrations/rollback/2026-12-20-sys6b-worker-heartbeat.down.sql

-- @target: main

create table if not exists platform.worker_heartbeat (
  worker  varchar(40) primary key,
  beat_at timestamptz not null default now()
);
