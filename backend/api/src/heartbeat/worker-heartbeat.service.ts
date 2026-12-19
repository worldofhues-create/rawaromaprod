/**
 * SYS-6b — the worker's heartbeat: one row in platform.worker_heartbeat, stamped every minute.
 *
 * The bridge relay, the auto-produce and ready-date sweeps and every alert run in the worker, and nothing
 * outside the box could tell a stopped worker from a quiet one without a person signing in: /health only
 * proved the API and the database. The stamp is read by the public /health (backend-kernel
 * health.controller.ts) as a time and an age in seconds, which RAC OS polls with no sign-in. Nothing else
 * is written: no host, no queue depth, no error text.
 *
 * Its own interval, not piggy-backed on a sweep, so a sweep that throws every round still shows a live
 * worker (the sweep logs its own failure), and a worker whose scheduler has stopped shows a stale stamp.
 */
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Sql } from 'postgres';
import { PG_CLIENT } from '@core/backend-kernel';

export const WORKER_HEARTBEAT_MS = 60_000;
/** The row name. One worker per box today; a second worker would stamp its own name. */
export const WORKER_NAME = 'worker';

@Injectable()
export class WorkerHeartbeatService implements OnModuleInit {
  private readonly logger = new Logger(WorkerHeartbeatService.name);

  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  async onModuleInit(): Promise<void> {
    await this.beat();
  }

  @Interval('worker-heartbeat', WORKER_HEARTBEAT_MS)
  async beat(): Promise<void> {
    try {
      await this.sql`insert into platform.worker_heartbeat (worker, beat_at) values (${WORKER_NAME}, now())
                     on conflict (worker) do update set beat_at = excluded.beat_at`;
    } catch (err) {
      this.logger.warn(`worker heartbeat not stamped: ${(err as Error).message}`);
    }
  }
}
