/**
 * BR-4 — EtaSignalSweepService: tells RAC OS when the factory's ready date for an order moves by a day or more.
 *
 * Before, a batch that rested longer, or a floor queue that grew, moved the date an order would be ready and
 * RAC OS heard nothing: sales learned of the missed promise from the customer. The date is the one the
 * `ready_date` fact already answers (facts/manufacture-facts.ts readyDate: the floor queue's prediction, the
 * maceration run's end, or the measured lead time), never a second planner; it is sent as an India calendar
 * date with its basis:
 *
 *   maceration        -> rest    (the batch is resting; ready when its run ends, before QC release)
 *   floor_prediction  -> queue   (on the floor; the queue's own prediction)
 *   cover_lead_time   -> plan    (planned, not yet on the floor; measured lead time from now)
 *
 * Not sent: a requirement not yet planned (no plan, so no date of its own; BR-3's block says why it waits),
 * one whose mixing is done and awaits QC (the release is not predicted), or one with no measurement. The
 * date last sent is kept on the requirement (noteRequirementEta), so an unchanged date sends nothing.
 *
 * Worker only, every 10 minutes, at most ETA_SWEEP_LIMIT requirements a round, longest-unchecked first.
 * Does no work at all until RAWPROD_BRIDGE_SEND turns ProductionEtaChanged on (bridge-gate.ts): RAC OS
 * production does not accept the type yet.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import { PG_CLIENT, bridgeSendOn, noteRequirementEta, REQUIREMENT_ETA_CHANGED, type EtaBasis } from '@core/backend-kernel';
import { readyDate, type ReadyDate } from '../facts/manufacture-facts.js';

export const ETA_SWEEP_MS = 10 * 60_000;
export const ETA_SWEEP_LIMIT = 40;

const BASIS: Partial<Record<ReadyDate['basis'], EtaBasis>> = { maceration: 'rest', floor_prediction: 'queue', cover_lead_time: 'plan' };

/** An instant as its India calendar date (RAC OS compares with the customer's promised date, an India date). */
export function indiaDay(iso: string): string | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
}

/** The date and basis to tell RAC OS for one reading, or null when there is nothing to tell. */
export function etaOf(d: ReadyDate | null): { readyBy: string; basis: EtaBasis } | null {
  if (!d || !d.readyBy || d.stage === 'NOT_PLANNED') return null;
  const basis = BASIS[d.basis];
  const day = indiaDay(d.readyBy);
  return basis && day ? { readyBy: day, basis } : null;
}

@Injectable()
export class EtaSignalSweepService {
  private readonly logger = new Logger(EtaSignalSweepService.name);
  private running = false;

  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  @Interval('bridge-eta-sweep', ETA_SWEEP_MS)
  async tick(): Promise<void> {
    if (this.running || !bridgeSendOn(REQUIREMENT_ETA_CHANGED)) return;
    this.running = true;
    try {
      const sent = await this.sweep();
      if (sent) this.logger.log(`ready dates sent to RAC OS: ${sent}`);
    } catch (err) {
      this.logger.warn(`eta sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** One round. Returns how many ProductionEtaChanged were queued. */
  async sweep(now: Date = new Date()): Promise<number> {
    if (!bridgeSendOn(REQUIREMENT_ETA_CHANGED)) return 0;
    const rows = await this.sql<{ id: string; order_ref: string }[]>`
      select alembic_requirement_id::text as id, order_ref from bridge.production_requirement
       where upper(lifecycle_status) = 'ACCEPTED' and production_order_id is not null and order_ref is not null
         and coalesce(origin, 'order') <> 'sales_request'
       order by eta_checked_at asc nulls first, created_dt asc
       limit ${ETA_SWEEP_LIMIT}`;
    let sent = 0;
    for (const r of rows) {
      await this.sql`update bridge.production_requirement set eta_checked_at = now() where alembic_requirement_id = ${r.id}::uuid`;
      const eta = etaOf(await readyDate(this.sql, r.order_ref, now, r.id));
      if (!eta) continue;
      if (await drizzle(this.sql).transaction((tx) => noteRequirementEta(tx, r.id, eta.readyBy, eta.basis, now))) sent += 1;
    }
    return sent;
  }
}
