/**
 * ProduceSweepService (lane produce) — raises the "overdue" alert for an open ALEMBIC requirement
 * that passes its need-by date, once, from the worker every minute. The consoles' alert feed runs
 * the same sweep when polled; this one makes sure the email to the factory roles goes out even when
 * no console is open. Idempotent (dedupe key + overdue_alerted_at), so the two never double up.
 * FA-15: the same minute flags each open batch whose mixer RAC OS marks away today (floor/mixer-attendance.ts).
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import { PG_CLIENT } from '@core/backend-kernel';
import { ProduceQueueService } from '@ra/cluster-production';
import { flagAwayMixers } from '../floor/mixer-attendance.js';

@Injectable()
export class ProduceSweepService {
  private readonly logger = new Logger(ProduceSweepService.name);
  private running = false;

  constructor(private readonly queue: ProduceQueueService, @Inject(PG_CLIENT) private readonly sql: Sql) {}

  @Interval('produce-overdue-sweep', 60_000)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const raised = await this.queue.sweepOverdue();
      if (raised) this.logger.log(`overdue production requirements alerted: ${raised}`);
    } catch (err) {
      this.logger.warn(`overdue sweep failed: ${(err as Error).message}`);
    }
    // FA-15: leave RAC OS sent days ahead takes effect on its day with no new event; flag those batches now.
    try {
      const flagged = await drizzle(this.sql).transaction((tx) => flagAwayMixers(tx));
      if (flagged) this.logger.log(`batches flagged for reassignment (mixer away today): ${flagged}`);
    } catch (err) {
      this.logger.warn(`away-mixer sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
