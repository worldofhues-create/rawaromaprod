/**
 * InboundAdminService -- PL-1: the events from the sales system that RawProd PARKED, as a list.
 *
 * BR-1 re-applies a parked requirement event as soon as the event before it lands. What it cannot
 * do is re-apply one whose predecessor never arrives (the sales system dropped it, or it was refused
 * there). Until PL-1 the Platform console showed only a count of those, so nobody could say WHICH
 * order's cancel or change was waiting, and nothing alerted (Ruh's `bridge.failing` reads outbound
 * only). The list is what an operator takes to the sales system to have the missing event re-sent;
 * Ruh's `bridge.inbound_parked` (ruh-detectors.ts) tells the admins when one waits too long.
 *
 * Read-only and WITHOUT the payload: type, order (aggregate), version, reason and when it arrived is
 * what an operator acts on, and the payload may name a customer's order. No discard: dropping a
 * customer's cancel here would make the factory produce a cancelled order, and the cure is a re-send
 * from the sales system, which BR-1 then applies.
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT } from '@core/backend-kernel';
import { isoOf } from '../pg-timestamp.js';

export interface ParkedInboundRow {
  readonly eventId: string;
  readonly type: string;
  readonly aggregateId: string;
  readonly version: number;
  readonly parkedReason: string;
  readonly receivedAt: string;
  readonly occurredAt: string;
}

interface Raw {
  event_id: string; type: string; aggregate_id: string; version: number; parked_reason: string;
  received_at: Date | string; occurred_at: Date | string;
}

@Injectable()
export class InboundAdminService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  /** Parked and not since applied, oldest first. `total` is the whole backlog, not the page. */
  async listParked(limit = 200): Promise<{ items: ParkedInboundRow[]; total: number }> {
    const n = Math.min(Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 200)), 500);
    const rows = (await this.sql`
      select event_id, type, aggregate_id, version, parked_reason, received_at, occurred_at
        from bridge.inbound_event
       where parked_reason is not null and processed_at is null
       order by received_at, event_id
       limit ${n}`) as unknown as Raw[];
    const [c] = (await this.sql`
      select count(*)::int as n from bridge.inbound_event where parked_reason is not null and processed_at is null`) as unknown as Array<{ n: number }>;
    return {
      items: rows.map((r) => ({
        eventId: r.event_id, type: r.type, aggregateId: r.aggregate_id, version: Number(r.version),
        parkedReason: r.parked_reason, receivedAt: isoOf(r.received_at), occurredAt: isoOf(r.occurred_at),
      })),
      total: Number(c?.n ?? 0),
    };
  }
}
