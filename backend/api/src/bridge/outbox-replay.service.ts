/**
 * E256 (FIX-RETRY), RawProd's half: REPLAY-SINCE — the outbox events after a given one, for ALEMBIC after a restore.
 *
 * A backup restored on ALEMBIC's side loses every factory event it received after the dump: the bridge here marked
 * them published, so the relay will never send them again, and ALEMBIC's books, stock and documents silently miss
 * them. ALEMBIC asks this route for the events after the newest one it still holds and applies each through its own
 * webhook handler.
 *
 *   SIGNED LIKE THE REST OF THE BRIDGE. The request is ALEMBIC's `${timestamp}.${nonce}.${body}` HMAC (the Facts
 *   API's check, signed-request.ts: a 300 s window, a nonce spent once). Each event in the answer is the exact
 *   envelope the relay POSTs (BridgeRelayService.envelopeFor) with its `x-bridge-signature`, so ALEMBIC verifies
 *   every one as it verifies a delivery, and dedupes it on `event_id` as it dedupes a delivery.
 *   ONLY WHAT THE EVENTS ALREADY CARRY. No field is added: the same envelope, the same safe payload.
 *   ONLY PUBLISHED EVENTS. An event not yet delivered is the relay's to send; a parked or discarded one an operator
 *   has decided about, and a replay must not overrule that decision.
 *   ORDER. `bridge.outbox.seq`, the total order the relay already holds events to. An `after` that names no event
 *   here is refused rather than read as "from the start": a position nobody can prove is not a position.
 */
import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { BRIDGE_DB, bridgeSchema, type BridgeDb } from './bridge.tokens.js';
import { openSecret } from './secret-box.js';
import { signBody } from './signing.js';
import { BridgeRelayService, type PendingRow } from './relay.service.js';

export const REPLAY_MAX_LIMIT = 200;
export const REPLAY_DEFAULT_LIMIT = 100;

export interface ReplayedEvent { readonly event_id: string; readonly body: string; readonly signature: string }
export type ReplayPage =
  | { readonly ok: true; readonly events: readonly ReplayedEvent[]; readonly next: string | null; readonly more: boolean;
      readonly skipped: readonly { readonly event_id: string; readonly why: string }[] }
  | { readonly ok: false; readonly reason: 'unconfigured' | 'unknown_event' };

@Injectable()
export class OutboxReplayService {
  constructor(
    @Inject(BRIDGE_DB) private readonly db: BridgeDb,
    private readonly relay: BridgeRelayService,
  ) {}

  async since(after: string | null, limit: number = REPLAY_DEFAULT_LIMIT): Promise<ReplayPage> {
    const n = Math.max(1, Math.min(REPLAY_MAX_LIMIT, Math.trunc(Number.isFinite(limit) ? limit : REPLAY_DEFAULT_LIMIT)));
    const config = (await this.db.select().from(bridgeSchema.connectorConfig)
      .where(eq(bridgeSchema.connectorConfig.id, 'default')).limit(1))[0];
    const secret = config?.hmacSecretSealed ? openSecret(config.hmacSecretSealed) : null;
    if (!config?.enabled || !secret) return { ok: false, reason: 'unconfigured' };

    let fromSeq: string | null = null;
    if (after !== null) {
      const hit = (await this.db.execute(sql`select seq::text as seq from bridge.outbox where id = ${after}::uuid`)) as unknown as { seq: string }[];
      if (hit.length === 0) return { ok: false, reason: 'unknown_event' };
      fromSeq = hit[0]!.seq;
    }
    const rows = (await this.db.execute(sql`
      select o.id, o.type, o.payload, o.aggregate_id, o.occurred_at, 0::int as attempts
        from bridge.outbox o
       where o.published_at is not null
         and (${fromSeq}::bigint is null or o.seq > ${fromSeq}::bigint)
       order by o.seq
       limit ${n + 1}
    `)) as unknown as PendingRow[];
    const page = rows.slice(0, n);
    const events: ReplayedEvent[] = [];
    const skipped: { event_id: string; why: string }[] = [];
    for (const row of page) {
      const built = await this.relay.envelopeFor(row, secret);
      if ('error' in built) { skipped.push({ event_id: row.id, why: built.error }); continue; }
      events.push({ event_id: row.id, body: built.body, signature: signBody(built.body, secret) });
    }
    return { ok: true, events, skipped, next: page.length ? page[page.length - 1]!.id : after, more: rows.length > n };
  }
}
