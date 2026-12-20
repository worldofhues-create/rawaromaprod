/**
 * HealthController — liveness + dependency probe at `/health` (doc 06 §11). Public
 * (no auth), cheap: pings the DB with `SELECT 1`. Returns `ok` overall + a per-dependency
 * segment so the Admin Console / Uptime-Kuma can render a status board.
 *
 * SYS-6b: `worker` is when the worker last went round its loop (platform.worker_heartbeat, stamped every
 * minute by api/src/heartbeat/worker-heartbeat.service.ts) and how many seconds ago that was, so RAC OS can
 * tell a stopped worker from a quiet one without a person signing in. A time and an age only: no host, no
 * queue, no error. It does NOT change `status` (the API answering is what `ok` means, and a deploy's own
 * health check must not fail because the worker is restarting); the reader judges the age. Absent when the
 * table is not there (the Vault box, or before the migration) or no stamp has been written.
 *
 * PLT-3: `backup` is the restore point's record (platform.backup_run, written by
 * infra/aws/backup/rawprod-backup.sh): `lastRunAt` and `ok` are the latest FINISHED run's (a run still
 * going is not yet an outcome), `lastOkAt` the latest good one's. Contract agreed with RAW OS: additive,
 * these exact names, each null when there is none. Times and a yes/no only: never the bucket, the key or
 * the failure text. Like `worker` it does not change `status`; absent where the table is not (the Vault).
 */
import { Controller, Get, Inject } from '@nestjs/common';
import type { Sql } from 'postgres';
import { Public } from '../decorators/public.decorator.js';
import { PG_CLIENT } from '../db/drizzle.tokens.js';

@Controller('health')
export class HealthController {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  @Public()
  @Get()
  async check(): Promise<HealthReport> {
    const deps: Record<string, 'up' | 'down'> = { database: 'down' };
    try {
      await this.sql`SELECT 1`;
      deps.database = 'up';
    } catch {
      deps.database = 'down';
    }
    const status = Object.values(deps).every((s) => s === 'up') ? 'ok' : 'degraded';
    const worker = deps.database === 'up' ? await workerBeat(this.sql) : null;
    const backup = deps.database === 'up' ? await backupRecord(this.sql) : null;
    return { status, deps, at: new Date().toISOString(), ...(worker ? { worker } : {}), ...(backup ? { backup } : {}) };
  }
}

/* SYS-6b: a module function, not a method. route-inventory reads every method of a controller as a route,
   and a helper with no access decorator would read as a route the guard denies. */
let beatTable = false;

/** SYS-6b: the worker's last stamp and its age, or null when there is none to read. Never throws. */
async function workerBeat(sql: Sql): Promise<HealthReport['worker'] | null> {
  try {
    // Asked first, so a box without the table (the Vault) never logs a failed query on every poll.
    if (!beatTable) {
      const [t] = await sql<{ ok: boolean }[]>`select to_regclass('platform.worker_heartbeat') is not null as ok`;
      if (!t?.ok) return null;
      beatTable = true;
    }
    const [r] = await sql<{ beat_at: Date | null; age_s: number | null }[]>`
      select max(beat_at) as beat_at, extract(epoch from now() - max(beat_at))::int as age_s from platform.worker_heartbeat`;
    if (!r?.beat_at) return null;
    return { last_loop_at: new Date(r.beat_at).toISOString(), age_s: Math.max(0, Number(r.age_s ?? 0)) };
  } catch {
    return null;
  }
}

let backupTable = false;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** PLT-3: the latest finished backup run and the latest good one, or null where the table is not. Never throws. */
async function backupRecord(sql: Sql): Promise<HealthReport['backup'] | null> {
  try {
    if (!backupTable) {
      const [t] = await sql<{ ok: boolean }[]>`select to_regclass('platform.backup_run') is not null as ok`;
      if (!t?.ok) return null;
      backupTable = true;
    }
    const [r] = await sql<{ last_run_at: Date | null; ok: boolean | null; last_ok_at: Date | null }[]>`
      select l.finished_at as last_run_at, l.ok,
             (select max(finished_at) from platform.backup_run where ok) as last_ok_at
        from (select 1) one
        left join lateral (select finished_at, ok from platform.backup_run where finished_at is not null
                            order by finished_at desc limit 1) l on true`;
    return { lastOkAt: iso(r?.last_ok_at ?? null), lastRunAt: iso(r?.last_run_at ?? null), ok: r?.ok ?? null };
  } catch {
    return null;
  }
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  deps: Record<string, 'up' | 'down'>;
  at: string;
  /** SYS-6b: when the worker last went round its loop, and how many seconds ago. */
  worker?: { last_loop_at: string; age_s: number };
  /** PLT-3: the latest finished backup run (when, and whether it was good) and the latest good one. */
  backup?: { lastOkAt: string | null; lastRunAt: string | null; ok: boolean | null };
}
