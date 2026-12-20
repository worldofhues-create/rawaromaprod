/**
 * ImporterService — the inbound half: ALEMBIC's ProductionRequirementCreated/
 * Changed/Cancelled land here. Three-step discipline (verify raw bytes → dedupe → decide)
 * matches ALEMBIC's own webhook handler and RawProd's own `RelayService.importPackage` —
 * the same ordering is the idempotency and security property on every side of every
 * channel in both codebases, so this is not a new convention, it is the existing one
 * applied to a third boundary.
 *
 * §24: before accepting, checks `payload.mapped_sku` against `packaging.product_sku` —
 * RawProd, not ALEMBIC, is the authority on whether the factory SKU exists. A miss emits
 * `ProductionRequirementRejectedMapping`, never a silent accept.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { PG_CLIENT, recordProduceAlert, emitRequirementUnblocked, indiaDay } from '@core/backend-kernel';
import { bridge as bridgeContracts } from '@core/contracts';
import { PRODUCE_ALERT_ROLES } from '@ra/cluster-production';
import { uuidv7 } from '@core/data-kernel';
import type { Sql } from 'postgres';
import { BRIDGE_DB, bridgeSchema, type BridgeDb } from './bridge.tokens.js';
import { openSecret } from './secret-box.js';
import { verifyBody } from './signing.js';
import {
  validateEnvelope, INBOUND_FROM_ALEMBIC, decideInbound, decideAcceptance,
  validateInboundPayload, isPermanentDbError, BRIDGE_CODES, normalizeRequirementPayload, requirementHoldOf,
  clockSkewSeconds, BRIDGE_CLOCK_SKEW_TOLERANCE_SECONDS,
  type LocalStatus, type BridgeEnvelope, type NormalizedRequirementFields,
} from './contract.js';
import { convertQty } from './quantity.js';
import { flagAwayMixers } from '../floor/mixer-attendance.js';

const { productionRequirement, inboundEvent, connectorConfig, outbox, auditEvents } = bridgeSchema;

/** The transaction handle every apply step runs on (M4: one tx per inbound event). */
type Tx = Parameters<Parameters<BridgeDb['transaction']>[0]>[0];

/* OPS_GREEN §17 (P1 poison event). Every refusal carries `permanent` and a
 * machine-readable `code` (docs/bridge/EVENT_CONTRACT.md, "DLQ /
 * reconciliation"): 400 + permanent:true for an event that can never apply
 * (ALEMBIC parks it after one attempt), 503 + permanent:false for a fault that
 * may clear (ALEMBIC retries on backoff, bounded), 401 + permanent:false for a
 * signature/configuration fault. A 500 no longer escapes this handler. */
export interface ImportResult {
  readonly status: number;
  readonly body: {
    readonly outcome: string;
    readonly detail?: string;
    readonly permanent?: boolean;
    readonly code?: string;
  };
}

/** PROM-9: the columns a hold sets. `undefined` (no `hold` field) writes nothing. */
function holdColumns(h: ReturnType<typeof requirementHoldOf>): { customerHoldReason?: string | null; customerHoldSince?: Date | null } {
  if (h === undefined) return {};
  return h === null ? { customerHoldReason: null, customerHoldSince: null } : { customerHoldReason: h.reasonCode, customerHoldSince: h.since };
}

/** BR-1: the requirement aggregate's event types -- the ones decided by version and parked when early. */
const REQUIREMENT_TYPES: ReadonlySet<string> = new Set([
  'ProductionRequirementCreated', 'ProductionRequirementChanged', 'ProductionRequirementCancelled', 'ProductionRequirementFulfilled',
]);

@Injectable()
export class ImporterService {
  private readonly logger = new Logger(ImporterService.name);

  constructor(
    @Inject(BRIDGE_DB) private readonly db: BridgeDb,
    @Inject(PG_CLIENT) private readonly sql: Sql,
  ) {}

  async handleAlembicEvent(rawBody: string, signatureHeader: string | null | undefined): Promise<ImportResult> {
    const config = (await this.db.select().from(connectorConfig)
      .where(eq(connectorConfig.id, 'default')).limit(1))[0];
    const secret = config?.hmacSecretSealed ? openSecret(config.hmacSecretSealed) : null;

    // Fail closed: no configured/openable secret verifies nothing, ever.
    if (!secret || !verifyBody(rawBody, secret, signatureHeader)) {
      return { status: 401, body: { outcome: 'signature_invalid', permanent: false, code: BRIDGE_CODES.signatureInvalid } };
    }

    let parsed: unknown;
    try { parsed = JSON.parse(rawBody); } catch {
      return { status: 400, body: { outcome: 'bad_json', permanent: true, code: BRIDGE_CODES.badJson } };
    }

    const v = validateEnvelope(parsed, INBOUND_FROM_ALEMBIC);
    if (!v.ok) {
      return { status: 400, body: {
        outcome: 'bad_envelope', detail: v.problems.join(','), permanent: true,
        code: v.problems.includes('unknown_type') ? BRIDGE_CODES.unknownType : BRIDGE_CODES.invalidEnvelope,
      } };
    }
    const env = v.envelope;

    // The payload against its type's contract, BEFORE anything is recorded: a Created
    // event with no parseable `needed_by` used to reach `new Date(String(undefined))`
    // and surface as a 500 that ALEMBIC retried for ever.
    const payloadProblems = validateInboundPayload(env.type, env.payload);
    if (payloadProblems.length > 0) {
      return { status: 400, body: {
        outcome: 'bad_payload', detail: payloadProblems.join(','), permanent: true,
        code: BRIDGE_CODES.invalidPayload,
      } };
    }

    try {
      return await this.apply(env);
    } catch (err) {
      // Defence in depth: the database refusing the VALUES (SQLSTATE 22/23) is as
      // permanent as a failed validation; anything else may clear on its own.
      const code = typeof err === 'object' && err !== null ? String((err as { code?: unknown }).code ?? '') : '';
      this.logger.warn(`bridge inbound ${env.type} ${env.eventId} not applied (sqlstate ${code || 'n/a'}): `
        + `${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`);
      if (isPermanentDbError(err)) {
        return { status: 400, body: { outcome: 'unappliable', permanent: true, code: BRIDGE_CODES.unappliable } };
      }
      return { status: 503, body: { outcome: 'transient_error', permanent: false, code: BRIDGE_CODES.transient } };
    }
  }

  private async apply(env: BridgeEnvelope): Promise<ImportResult> {

    // M4: dedupe-insert, decide, apply and mark-processed are ONE transaction. If the apply
    // throws, the inbound_event row rolls back with it, so ALEMBIC's retry of the same
    // event_id re-applies instead of being swallowed as `already_seen` with nothing applied.
    // A concurrent duplicate blocks on the PK insert until the first commits, then no-ops.
    return this.db.transaction(async (tx) => {
      const inserted = await tx.insert(inboundEvent).values({
        eventId: env.eventId, version: env.version, type: env.type,
        aggregateId: env.aggregate.id, correlationId: env.correlationId,
        causationId: env.causationId, occurredAt: new Date(env.occurredAt), payload: env.payload,
      }).onConflictDoNothing({ target: inboundEvent.eventId }).returning({ eventId: inboundEvent.eventId });

      if (inserted.length === 0) {
        // BR-1: a re-send of an event we PARKED is decided again, never `already_seen`. RAC OS takes
        // already_seen as delivered, so answering it for a parked event lost that event for good.
        const stored = (await tx.select().from(inboundEvent).where(eq(inboundEvent.eventId, env.eventId)).limit(1).for('update'))[0];
        if (stored && stored.parkedReason !== null && stored.processedAt === null && REQUIREMENT_TYPES.has(env.type)) {
          return this.decideAndApply(tx, env);
        }
        return { status: 200, body: { outcome: 'already_seen' } };
      }

      // FIX-RP E259: a sender clock far from ours is put on file once per event (not per
      // duplicate). It changes nothing about the decision below, which is by version.
      const skew = clockSkewSeconds(env.occurredAt, new Date());
      if (skew !== null) {
        await tx.insert(auditEvents).values({
          actorId: null, action: 'bridge.clock_skew', entityType: 'bridge_inbound_event', entityId: env.eventId,
          after: { eventId: env.eventId, type: env.type, aggregateId: env.aggregate.id, occurredAt: env.occurredAt,
            skewSeconds: skew, toleranceSeconds: BRIDGE_CLOCK_SKEW_TOLERANCE_SECONDS },
          occurredAt: new Date(),
        });
      }

      // C25f: a customer return is its own aggregate, not a production requirement: recorded once
      // (the inbound_event dedupe above), no version ordering to decide.
      if (env.type === 'customer.return.authorised') {
        const p = env.payload as Record<string, unknown>;
        const lines = p.lines as Array<Record<string, unknown>>;
        await tx.execute(sql`
          insert into sales.factory_return (return_id, return_number, order_ref, awb, carrier, authorised_at, inbound_event_id)
          values (${env.aggregate.id}::uuid, ${String(p.return_number)}, ${(p.order_ref as string) || null}, ${(p.awb as string) || null},
                  ${(p.carrier as string) || null}, ${(p.authorised_at as string) || null}::timestamptz, ${env.eventId}::uuid)`);
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i]!;
          await tx.execute(sql`
            insert into sales.factory_return_line (return_line_id, return_id, seq, line_ref, sku, lot_ref, qty, uom)
            values (${uuidv7()}::uuid, ${env.aggregate.id}::uuid, ${i + 1}, ${String(l.line_ref)}, ${(l.sku as string) || null},
                    ${(l.lot_ref as string) || null}, ${String(l.qty)}::numeric, ${String(l.uom).trim()})`);
        }
        await tx.update(inboundEvent).set({ processedAt: new Date() }).where(eq(inboundEvent.eventId, env.eventId));
        return { status: 200, body: { outcome: 'applied' } };
      }

      // COMPLIANCE-DOCS-IN: RAC OS issued or withdrew a compliance document. The fact is recorded once (the
      // inbound_event dedupe above); versions are ordered by `version` when read, so a late-arriving older
      // version can never hide a newer one.
      if (env.type === 'compliance.documents.available') {
        const p = env.payload as Record<string, unknown>;
        const opt = (k: string) => (typeof p[k] === 'string' && (p[k] as string).trim() !== '' ? (p[k] as string).trim() : null);
        await tx.execute(sql`
          insert into sales.compliance_document_fact (compliance_document_fact_id, document_id, document_number, kind, version, status,
                                                      issued_at, batch_number, sku, order_ref, sha256, url, inbound_event_id)
          values (${uuidv7()}::uuid, ${env.aggregate.id}::uuid, ${String(p.document_number)}, ${String(p.kind)}, ${Number(p.version)},
                  ${p.status === 'withdrawn' ? 'WITHDRAWN' : 'ISSUED'}, ${String(p.issued_at)}::timestamptz, ${opt('batch_number')},
                  ${opt('sku')}, ${opt('order_ref')}, ${String(p.sha256)}, ${opt('url')}, ${env.eventId}::uuid)`);
        await tx.update(inboundEvent).set({ processedAt: new Date() }).where(eq(inboundEvent.eventId, env.eventId));
        return { status: 200, body: { outcome: 'applied' } };
      }

      // REV-1 (+MAS-2): RAC OS ended a staff account. The account bound to that RAC OS identity -- or, if it was
      // never bound, the one with that email and no binding -- is made inactive, so refresh() and the assertion
      // sign-in refuse it. An account bound to a DIFFERENT identity is never touched; nothing here re-activates.
      if (env.type === 'staff.access.revoked') {
        const p = env.payload as Record<string, unknown>;
        const staffId = String(p.staff_id);
        const email = String(p.email).toLowerCase();
        const hit = await tx.execute(sql`
          update iam.user_master set is_active = false, status = 'SUSPENDED', updated_by = 'system:rac-os-revoked'
           where account_kind = 'HUMAN'
             and (alembic_subject = ${staffId} or (alembic_subject is null and lower(email) = ${email}))
          returning user_id::text as user_id`) as unknown as Array<{ user_id: string }>;
        await tx.insert(auditEvents).values({
          actorId: null, action: 'bridge.staff_access_revoked', entityType: 'bridge_inbound_event', entityId: env.eventId,
          after: { staffId, hold: p.hold, revokedAt: p.revoked_at, userIds: [...hit].map((r) => r.user_id) },
          occurredAt: new Date(),
        });
        await tx.update(inboundEvent).set({ processedAt: new Date() }).where(eq(inboundEvent.eventId, env.eventId));
        return { status: 200, body: { outcome: 'applied' } };
      }

      // FA-15: RAC OS People says who is in. The mark is recorded once (keyed by the event); the latest `at`
      // for a person and a day is their attendance (the floor's mixer suggestion reads it). When the mark is
      // today's latest and is not `present`, every batch still assigned to that person is flagged to the floor
      // supervisors for reassignment. Nothing is reassigned here: a person does that, through Assign mixer.
      if (env.type === 'staff.attendance.changed') {
        const p = env.payload as Record<string, unknown>;
        await tx.execute(sql`
          insert into bridge.staff_attendance (staff_id, day, status, at, inbound_event_id)
          values (${String(p.staff_id)}, ${String(p.date)}::date, ${String(p.status)}, ${String(p.at)}::timestamptz, ${env.eventId}::uuid)
          on conflict (inbound_event_id) do nothing`);
        if (p.status !== 'present') await flagAwayMixers(tx, String(p.staff_id));
        await tx.update(inboundEvent).set({ processedAt: new Date() }).where(eq(inboundEvent.eventId, env.eventId));
        return { status: 200, body: { outcome: 'applied' } };
      }

      return this.decideAndApply(tx, env);
    });
  }

  /** Decide one requirement event against the requirement's current state, and apply or park it.
   *  BR-1: after an event applies, that requirement's parked events are re-applied in version order,
   *  so a Cancelled v2 that arrived before its Created v1 is not stranded once v1 lands. */
  private async decideAndApply(tx: Tx, env: BridgeEnvelope): Promise<ImportResult> {
    const result = await this.decideAndApplyOne(tx, env);
    if (result.body.outcome === 'applied') await this.applyParkedSuccessors(tx, env);
    return result;
  }

  private async applyParkedSuccessors(tx: Tx, trigger: BridgeEnvelope): Promise<void> {
    for (;;) {
      const parked = await tx.select().from(inboundEvent)
        .where(and(eq(inboundEvent.aggregateId, trigger.aggregate.id), isNotNull(inboundEvent.parkedReason), isNull(inboundEvent.processedAt)))
        .orderBy(asc(inboundEvent.version)).for('update');
      let progressed = false;
      for (const row of parked) {
        if (!REQUIREMENT_TYPES.has(row.type)) continue;
        const env: BridgeEnvelope = {
          eventId: row.eventId, version: row.version, type: row.type, orgId: trigger.orgId,
          correlationId: row.correlationId, causationId: row.causationId, occurredAt: row.occurredAt.toISOString(),
          source: 'alembic', aggregate: { type: trigger.aggregate.type, id: row.aggregateId },
          payload: row.payload as Record<string, unknown>,
        };
        if ((await this.decideAndApplyOne(tx, env)).body.outcome === 'applied') { progressed = true; break; }
      }
      if (!progressed) return;
    }
  }

  private async decideAndApplyOne(tx: Tx, env: BridgeEnvelope): Promise<ImportResult> {
    const existing = (await tx.select().from(productionRequirement)
      .where(eq(productionRequirement.alembicRequirementId, env.aggregate.id)).limit(1).for('update'))[0];

    const decision = decideInbound({
      alreadyRecorded: false,
      incomingVersion: env.version,
      lastAppliedVersion: existing ? Number(existing.lastAppliedVersion) : 0,
      currentStatus: (existing?.lifecycleStatus as LocalStatus | undefined) ?? null,
      eventType: env.type,
    });

    if (decision.action === 'unknown_aggregate') {
      await this.park(tx, env.eventId, 'unknown_aggregate');
      return { status: 200, body: { outcome: 'parked_unknown_aggregate' } };
    }
    if (decision.action === 'park') {
      await this.park(tx, env.eventId, decision.parkedReason);
      return { status: 200, body: { outcome: 'parked_out_of_order' } };
    }

    if (env.type === 'ProductionRequirementCreated') {
      await this.applyCreated(tx, env);
    } else if (env.type === 'ProductionRequirementChanged') {
      await this.applyChanged(tx, env);
    } else if (env.type === 'ProductionRequirementCancelled') {
      await this.applyCancelled(tx, env);
    } else if (env.type === 'ProductionRequirementFulfilled') {
      await this.applyFulfilled(tx, env);
    }

    await tx.update(inboundEvent).set({ processedAt: new Date(), parkedReason: null })
      .where(eq(inboundEvent.eventId, env.eventId));

    return { status: 200, body: { outcome: 'applied' } };
  }

  private async park(tx: Tx, eventId: string, reason: 'out_of_order' | 'unknown_aggregate'): Promise<void> {
    await tx.update(inboundEvent).set({ parkedReason: reason })
      .where(eq(inboundEvent.eventId, eventId));
  }

  private async skuExists(mappedSku: string): Promise<boolean> {
    const rows = await this.sql`
      select 1 from packaging.product_sku where sku_code = ${mappedSku} limit 1
    `;
    return rows.length > 0;
  }

  private async applyCreated(tx: Tx, env: BridgeEnvelope): Promise<void> {
    const n = normalizeRequirementPayload(env.payload);
    const mappedSku = n.mappedSku ?? '';
    const exists = await this.skuExists(mappedSku);
    const ack = decideAcceptance(exists);
    const neededBy = new Date(String(n.neededBy));

    await tx.insert(productionRequirement).values({
      alembicRequirementId: env.aggregate.id,
      orgId: env.orgId,
      correlationId: env.correlationId,
      // A sales request has no order: order_ref stays EMPTY (never the request id), so every
      // by-order-number reader passes it by; request_ref says what ALEMBIC asked for.
      orderRef: n.origin === 'sales_request' ? '' : n.orderRef ?? '',
      origin: n.origin ?? 'order',
      requestRef: n.origin === 'sales_request' ? n.requestRef ?? null : null,
      mappedSku,
      qty: n.qty ?? '0',
      uom: n.uom ?? '',
      packSize: n.packSize ?? null,
      neededBy,
      priority: n.priority ?? 'normal',
      priorityRank: n.priorityRank ?? null,
      priorityReason: n.priorityReason ?? null,
      orderValueInr: n.orderValueInr ?? null,
      orderRefs: n.orderRefs ?? (n.orderRef ? [n.orderRef] : null),
      qtyKg: n.qtyKg ?? (String(n.uom ?? '').toLowerCase() === 'kg' ? n.qty ?? null : null),
      lotPolicy: n.lotPolicy ?? null,
      lifecycleStatus: exists ? 'ACCEPTED' : 'REJECTED_MAPPING',
      statusReason: exists ? null : 'mapped_sku not found in packaging.product_sku',
      lastAppliedVersion: '1',
      lastEmittedVersion: '1',
    });

    await tx.insert(outbox).values({
      type: ack,
      aggregateId: env.aggregate.id,
      payload: {
        requirement_id: env.aggregate.id, correlation_id: env.correlationId,
        // Read by relay.service.ts to set the outgoing envelope's `version`; stripped
        // from the payload actually sent to ALEMBIC (transport metadata, not domain data).
        _bridge_version: 1,
      },
    });

    if (exists) await this.alertOnArrival(tx, env.aggregate.id, n, neededBy);
  }

  /** Who the requirement is for, in the alert's words. A sales request is never called an order
   *  (docs/bridge/EVENT_CONTRACT.md, "Sales requests" rule 2). */
  private static forWhom(n: NormalizedRequirementFields): string {
    if (n.origin === 'sales_request') return `ALEMBIC sales request ${n.requestRef ?? ''}`.trimEnd();
    const orders = (n.orderRefs ?? (n.orderRef ? [n.orderRef] : [])).join(', ');
    return orders || 'an ALEMBIC order';
  }

  /**
   * Lane produce — "alerts to PRODUCE": a requirement that lands high value (ALEMBIC's reason, or
   * an order of ₹25,000 or more) or already past its need-by date raises a live alert on every
   * factory console (and an email to the same roles). Once per requirement (dedupe key).
   */
  private async alertOnArrival(tx: Tx, requirementId: string, n: NormalizedRequirementFields, neededBy: Date | null): Promise<void> {
    const what = `${n.mappedSku ?? ''}${n.packSize ? ` (${n.packSize})` : ''}`;
    const qty = n.qtyKg ? `${Number(n.qtyKg)} kg` : `${n.qty ?? ''} ${n.uom ?? ''}`.trim();
    const orders = ImporterService.forWhom(n);
    const due = ((d) => (d ? indiaDay(d) : 'the agreed date'))(neededBy ?? (n.neededBy ? new Date(n.neededBy) : null));
    if (bridgeContracts.isHighValue(n.priorityReason, n.orderValueInr)) {
      const value = n.orderValueInr ? ` · ₹${Number(n.orderValueInr).toLocaleString('en-IN')}` : '';
      await recordProduceAlert(tx, {
        kind: 'high_value_requirement', severity: 'high',
        title: `${n.origin === 'sales_request' ? 'High-value sales request' : 'High-value order'} to produce: ${what}`,
        detail: `${qty} for ${orders}${value} · needed by ${due}`,
        roles: PRODUCE_ALERT_ROLES, refType: 'production_requirement', refId: requirementId,
        dedupeKey: `high_value:${requirementId}`,
      });
    }
    if (neededBy && neededBy.getTime() < Date.now()) {
      await recordProduceAlert(tx, {
        kind: 'overdue_requirement', severity: 'high',
        title: `Overdue on arrival: ${what}`,
        detail: `${qty} for ${orders} was needed by ${due}`,
        roles: PRODUCE_ALERT_ROLES, refType: 'production_requirement', refId: requirementId,
        dedupeKey: `overdue:${requirementId}`,
      });
      await tx.update(productionRequirement).set({ overdueAlertedAt: new Date() })
        .where(eq(productionRequirement.alembicRequirementId, requirementId));
    }
  }

  /** Atomically allocates the next outbound envelope version for `aggregateId` and
   *  returns it — the counter each RawProd->ALEMBIC event after the first Accepted
   *  must carry, per docs/bridge/EVENT_CONTRACT.md ordering. */
  private async nextEmittedVersion(tx: Tx, aggregateId: string): Promise<number> {
    const row = (await tx.update(productionRequirement)
      .set({ lastEmittedVersion: sql`${productionRequirement.lastEmittedVersion} + 1` })
      .where(eq(productionRequirement.alembicRequirementId, aggregateId))
      .returning({ v: productionRequirement.lastEmittedVersion }))[0];
    return row ? Number(row.v) : 1;
  }

  private async applyChanged(tx: Tx, env: BridgeEnvelope): Promise<void> {
    const n = normalizeRequirementPayload(env.payload);
    const p = env.payload;
    // FA-13: the requirement as it stood, to tell the planner what moved under a run already planned.
    const before = (await tx.select().from(productionRequirement)
      .where(eq(productionRequirement.alembicRequirementId, env.aggregate.id)).limit(1))[0];
    await tx.update(productionRequirement).set({
      mappedSku: n.mappedSku,
      qty: n.qty,
      uom: n.uom,
      packSize: p.pack_size !== undefined ? n.packSize ?? null : undefined,
      neededBy: n.neededBy ? new Date(n.neededBy) : undefined,
      priority: n.priority,
      priorityRank: n.priorityRank,
      priorityReason: n.priorityReason,
      orderValueInr: n.orderValueInr,
      orderRefs: n.orderRefs,
      // FA-13: worked out as on Created. A Changed carrying a new qty in kg but no qty_kg left qty_kg at
      // the old figure, so the queue and the plan went on reading 5 kg for an order raised to 8 kg. A new
      // qty in another unit with no qty_kg makes it unknown (null), never the stale number.
      qtyKg: n.qtyKg ?? (n.qty === undefined ? undefined
        : String(n.uom ?? before?.uom ?? '').toLowerCase() === 'kg' ? n.qty : null),
      lotPolicy: n.lotPolicy,
      // A new need-by date may make it overdue again later: re-arm the overdue alert.
      overdueAlertedAt: n.neededBy ? null : undefined,
      // PROM-9: ALEMBIC holds (or releases) a made-to-order requirement while the customer has not
      // confirmed a material-change notice. Absent leaves the hold as it was.
      ...holdColumns(requirementHoldOf(p)),
      lastAppliedVersion: sql`${productionRequirement.lastAppliedVersion} + 1`,
    }).where(eq(productionRequirement.alembicRequirementId, env.aggregate.id));
    if (requirementHoldOf(p) === null) await this.clearHoldBlock(tx, env.aggregate.id);
    if (before) await this.alertOnChange(tx, env, before);
    if (bridgeContracts.isHighValue(n.priorityReason, n.orderValueInr)) {
      const req = (await tx.select().from(productionRequirement)
        .where(eq(productionRequirement.alembicRequirementId, env.aggregate.id)).limit(1))[0];
      if (req && req.lifecycleStatus === 'ACCEPTED') {
        await this.alertOnArrival(tx, env.aggregate.id, {
          ...n, mappedSku: req.mappedSku, packSize: req.packSize, qty: req.qty, uom: req.uom,
          origin: req.origin as NormalizedRequirementFields['origin'], requestRef: req.requestRef ?? undefined,
          qtyKg: req.qtyKg, orderRefs: req.origin === 'sales_request' ? undefined : (req.orderRefs as string[] | null) ?? [req.orderRef],
          neededBy: req.neededBy ? new Date(req.neededBy).toISOString() : undefined,
        }, null); // high value only: overdue after a change is the overdue sweep's job
      }
    }
  }

  /**
   * BR-3b: RAC OS released its customer hold. A plan refused for that hold recorded CUSTOMER_HOLD as the
   * requirement's block; left there, Produce next went on saying "Held by RAC OS" after the hold was gone,
   * the auto-produce sweep waited out its retry, and RAC OS kept the order marked held. Only that block is
   * cleared (another reason, a formula say, still stands), and RAC OS hears it cleared (gated, as BR-3).
   */
  private async clearHoldBlock(tx: Tx, requirementId: string): Promise<void> {
    const cleared = (await tx.execute(sql`
      update bridge.production_requirement set produce_block_reason = null, produce_blocked_at = null
       where alembic_requirement_id = ${requirementId}::uuid and produce_block_reason = 'CUSTOMER_HOLD' and production_order_id is null
      returning alembic_requirement_id`)) as unknown as unknown[];
    if (cleared.length > 0) await emitRequirementUnblocked(tx, requirementId);
  }

  /**
   * FA-13: a Changed used to update the requirement and stop. The SKU was never re-checked (skuExists ran
   * on Created only) and a run already planned kept its old size with nobody told, so a customer who
   * raised 5 kg to 8 kg got 5 kg made. Now:
   *   - a change to a SKU the factory does not know -> `changed_unknown_sku` (add it on Product SKUs);
   *   - a change to quantity, SKU or pack size on a requirement linked to a production run ->
   *     `changed_after_plan`, naming old and new, so the planner tops up or re-plans.
   * The run itself is not resized here: one run can cover several requirements, and resizing a run that
   * is already weighing is the planner's call. One alert per version (dedupe key), so a re-send adds none.
   */
  private async alertOnChange(tx: Tx, env: BridgeEnvelope, before: typeof productionRequirement.$inferSelect): Promise<void> {
    const after = (await tx.select().from(productionRequirement)
      .where(eq(productionRequirement.alembicRequirementId, env.aggregate.id)).limit(1))[0];
    if (!after) return;
    const qtyOf = (r: typeof before) => (r.qtyKg ? `${Number(r.qtyKg)} kg` : `${Number(r.qty)} ${r.uom}`.trim());
    const what = (r: typeof before) => `${r.mappedSku}${r.packSize ? ` (${r.packSize})` : ''}`;
    const orders = after.origin === 'sales_request' ? `sales request ${after.requestRef ?? ''}`.trim()
      : ((after.orderRefs as string[] | null) ?? [after.orderRef]).filter(Boolean).join(', ') || 'an ALEMBIC order';
    if (after.mappedSku !== before.mappedSku && !(await this.skuExists(after.mappedSku))) {
      await recordProduceAlert(tx, {
        kind: 'changed_unknown_sku', severity: 'high',
        title: `Order changed to a SKU the factory does not know: ${after.mappedSku}`,
        detail: `${orders} now asks for ${after.mappedSku} (was ${before.mappedSku}). It cannot be planned until the SKU is added on Product SKUs and linked to its product.`,
        roles: PRODUCE_ALERT_ROLES, refType: 'production_requirement', refId: env.aggregate.id,
        dedupeKey: `changed_unknown_sku:${env.aggregate.id}:v${env.version}`,
      });
    }
    if (!after.productionOrderId) return;
    const moved = Number(before.qty) !== Number(after.qty) || String(before.uom) !== String(after.uom)
      || Number(before.qtyKg ?? NaN) !== Number(after.qtyKg ?? NaN) && !(before.qtyKg == null && after.qtyKg == null)
      || before.mappedSku !== after.mappedSku || (before.packSize ?? null) !== (after.packSize ?? null);
    if (!moved) return;
    await recordProduceAlert(tx, {
      kind: 'changed_after_plan', severity: 'high',
      title: `Order changed after it was planned: ${what(after)}`,
      detail: `${orders} was ${qtyOf(before)} of ${what(before)}, now ${qtyOf(after)} of ${what(after)}. The planned run was not resized: top up or re-plan it.`,
      roles: PRODUCE_ALERT_ROLES, refType: 'production_requirement', refId: env.aggregate.id,
      dedupeKey: `changed_after_plan:${env.aggregate.id}:v${env.version}`,
    });
  }

  private async applyCancelled(tx: Tx, env: BridgeEnvelope): Promise<void> {
    const before = (await tx.select().from(productionRequirement)
      .where(eq(productionRequirement.alembicRequirementId, env.aggregate.id)).limit(1))[0];
    await tx.update(productionRequirement).set({
      lifecycleStatus: 'CANCELLED',
      statusReason: env.payload.reason ? String(env.payload.reason) : 'cancelled by ALEMBIC',
      lastAppliedVersion: sql`${productionRequirement.lastAppliedVersion} + 1`,
    }).where(eq(productionRequirement.alembicRequirementId, env.aggregate.id));

    const version = await this.nextEmittedVersion(tx, env.aggregate.id);
    await tx.insert(outbox).values({
      type: 'ProductionRequirementCancelledAck',
      aggregateId: env.aggregate.id,
      payload: { requirement_id: env.aggregate.id, correlation_id: env.correlationId, _bridge_version: version },
    });
    if (before?.productionOrderId) await this.alertOnCancelAfterStart(tx, env, before);
  }

  /**
   * FA-12: a cancel on a requirement already linked to a run. The run, its raw reservations and any floor
   * job carried on with nobody told, so a batch was finished for an order that no longer exists. One high
   * alert to production says where the run is and the decision a person must make. The cancel itself
   * changes nothing on the floor: "finish to stock" (the batch becomes free stock) or "stop" (release the
   * reservations, cancel the run with a reason) is the owner's rule (TASKMASTER FA-12), not set yet, so the
   * system asks instead of choosing. One alert per requirement (dedupe), so a re-send adds none.
   */
  private async alertOnCancelAfterStart(tx: Tx, env: BridgeEnvelope, req: typeof productionRequirement.$inferSelect): Promise<void> {
    const [run] = Array.from((await tx.execute(sql`
      select po.order_number, po.status, fj.job_no, fj.stage
        from production.production_order po
        left join production.floor_job fj on fj.production_order_id = po.production_order_id
       where po.production_order_id = ${req.productionOrderId}`)) as unknown as Array<{ order_number: string | null; status: string | null; job_no: string | null; stage: string | null }>);
    const what = `${req.mappedSku}${req.packSize ? ` (${req.packSize})` : ''}`;
    const order = req.origin === 'sales_request' ? `Sales request ${req.requestRef ?? ''}`.trim()
      : `Order ${((req.orderRefs as string[] | null) ?? [req.orderRef]).filter(Boolean).join(', ') || 'from the sales system'}`;
    const runName = run?.order_number ? `run ${run.order_number}` : 'its run';
    const where = !run ? `${runName} is linked but was not found on this box`
      : run.job_no
        ? (run.stage === 'DONE' ? `${runName} is mixed (floor job ${run.job_no} done)` : `${runName} is on the floor at ${run.stage} (job ${run.job_no})`)
        : `${runName} is planned but not on the floor yet; its raw stock is still reserved for it`;
    await recordProduceAlert(tx, {
      kind: 'cancelled_after_start', severity: 'high',
      title: `Order cancelled after production started: ${what}`,
      detail: `${order} was cancelled (${env.payload.reason ? String(env.payload.reason) : 'no reason given'}). ${where}. Nothing was stopped automatically. Decide: finish to stock (the batch becomes free stock) or stop (release the reserved raw stock and cancel the run with a reason).`,
      roles: PRODUCE_ALERT_ROLES, refType: 'production_requirement', refId: env.aggregate.id,
      dedupeKey: `cancelled_after_start:${env.aggregate.id}`,
    });
  }

  /**
   * Golden-journey gap 3 — ALEMBIC's goods receipt of the factory FG is the physical
   * hand-over for a bridge requirement, so it (not RawProd's sales `Dispatched`) closes the
   * requirement. Runs inside the caller's per-event transaction (M4).
   *
   * M3 (security review): only `received_qty` is consumed — never the whole reservation.
   *   1. FG hand-over: the event's received_qty is allocated across still-ACTIVE
   *      finished_good_reservation rows for the linked production order (oldest first). A
   *      reservation fully covered becomes HANDED_OVER (released_dt stamped); a partially
   *      covered one has its reserved_qty reduced and stays ACTIVE (the remainder stays
   *      reserved). Each allocation writes an equal finished_goods_batch_consumption row.
   *   2. Partial receipts accumulate: the cumulative received qty is the sum over this
   *      aggregate's applied (non-parked) Fulfilled inbound_event rows — the event_id PK is the
   *      idempotency key, so replaying the same event is `already_seen` and never re-consumes.
   *      The requirement goes COMPLETE (terminal) and ProductionRequirementCompleted is emitted
   *      only once cumulative received >= requirement qty; otherwise it stays in its current
   *      status (so the next Fulfilled version still applies) with a partial status_reason.
   */
  private async applyFulfilled(tx: Tx, env: BridgeEnvelope): Promise<void> {
    const p = env.payload;
    const receiptRef = String(p.receipt_ref ?? '');
    const receivedRaw = Number(p.received_qty);
    const receivedQty = Number.isFinite(receivedRaw) && receivedRaw > 0 ? receivedRaw : 0;
    const uom = String(p.uom ?? '');
    const orderRef = String(p.order_ref ?? '');
    const aggregateId = env.aggregate.id;

    const req = (await tx.select().from(productionRequirement)
      .where(eq(productionRequirement.alembicRequirementId, aggregateId)).limit(1).for('update'))[0];
    const productionOrderId = req?.productionOrderId ?? null;

    let handedOver = 0;
    let consumed = 0;
    if (productionOrderId && receivedQty > 0) {
      const reservations = (await tx.execute(sql`
        select r.finished_good_reservation_id as id, r.finished_good_batch_id as fg_id,
               r.reserved_qty::numeric as qty, r.uom_id
          from packaging.finished_good_reservation r
          join packaging.finished_good_batch_master fg on fg.finished_good_batch_id = r.finished_good_batch_id
          join packaging.package_order po on po.package_order_id = fg.package_order_id
          join production.oil_batch_master ob on ob.oil_batch_id = po.oil_batch_id
         where ob.production_order_id = ${productionOrderId}
           and r.released_dt is null and coalesce(r.status, 'ACTIVE') = 'ACTIVE'
         order by r.created_dt, r.finished_good_reservation_id
         for update of r
      `)) as unknown as Array<{ id: string; fg_id: string; qty: string; uom_id: string | null }>;

      let remaining = receivedQty;
      for (const r of reservations) {
        if (remaining <= 0) break;
        const reserved = Number(r.qty);
        if (!(reserved > 0)) continue;
        const take = Math.min(remaining, reserved);
        if (take >= reserved) {
          await tx.execute(sql`
            update packaging.finished_good_reservation
               set status = 'HANDED_OVER', released_dt = now(), updated_dt = now(), updated_by = 'bridge:alembic'
             where finished_good_reservation_id = ${r.id}`);
          handedOver += 1;
        } else {
          await tx.execute(sql`
            update packaging.finished_good_reservation
               set reserved_qty = reserved_qty - ${take}, updated_dt = now(), updated_by = 'bridge:alembic'
             where finished_good_reservation_id = ${r.id}`);
        }
        await tx.execute(sql`
          insert into packaging.finished_goods_batch_consumption
            (finished_goods_batch_consumption_id, finished_good_batch_id, consumed_for_document_id,
             consumed_qty, uom_id, consumed_dt, status, created_by, updated_by)
          values (${uuidv7()}, ${r.fg_id}, ${aggregateId}::uuid, ${take}, ${r.uom_id}, now(),
                  'ACTIVE', 'bridge:alembic', 'bridge:alembic')`);
        consumed += take;
        remaining -= take;
      }
    }

    // Cumulative received across every applied Fulfilled for this aggregate, INCLUDING this
    // event (its inbound_event row was inserted earlier in this same transaction), each one
    // converted into the REQUIREMENT's unit (ALEMBIC raises in mg, receives in kg).
    const requiredUom = String(req?.uom ?? '');
    const receipts = (await tx.execute(sql`
      select payload->>'received_qty' as qty, payload->>'uom' as uom
        from bridge.inbound_event
       where aggregate_id = ${aggregateId}::uuid and type = 'ProductionRequirementFulfilled'
         and parked_reason is null
    `)) as unknown as Array<{ qty: string | null; uom: string | null }>;
    let cumulative = 0;
    let unconvertible: string | null = null;
    for (const r of receipts) {
      const q = /^[0-9]+([.][0-9]+)?$/.test(String(r.qty ?? '')) ? Number(r.qty) : 0;
      const inReqUnits = convertQty(q, String(r.uom ?? requiredUom), requiredUom);
      if (inReqUnits === null) { unconvertible = String(r.uom ?? ''); continue; }
      cumulative += inReqUnits;
    }
    const required = Number(req?.qty ?? 0);
    const complete = unconvertible === null && cumulative >= required;

    const fgNote = !productionOrderId
      ? 'no linked production order; no FG reservation to hand over'
      : consumed > 0
        ? `${consumed} consumed from FG reservation(s), ${handedOver} fully HANDED_OVER`
        : 'no active FG reservation for the linked production order';
    const statusReason = `${complete ? 'fulfilled' : 'partially fulfilled'}: ALEMBIC goods receipt ${receiptRef || '(no ref)'}`
      + ` received ${String(p.received_qty ?? '')} ${uom}`.trimEnd()
      + ` (cumulative ${cumulative} of ${required} ${requiredUom}); ${fgNote}`
      + (unconvertible === null ? '' : `; receipt unit '${unconvertible}' cannot be converted to '${requiredUom}'`);

    if (!complete) {
      await tx.update(productionRequirement).set({
        statusReason,
        lastAppliedVersion: sql`${productionRequirement.lastAppliedVersion} + 1`,
        updatedDt: new Date(),
      }).where(eq(productionRequirement.alembicRequirementId, aggregateId));
      return;
    }

    const bumped = (await tx.update(productionRequirement).set({
      lifecycleStatus: 'COMPLETE',
      statusReason,
      lastAppliedVersion: sql`${productionRequirement.lastAppliedVersion} + 1`,
      lastEmittedVersion: sql`${productionRequirement.lastEmittedVersion} + 1`,
      updatedDt: new Date(),
    }).where(eq(productionRequirement.alembicRequirementId, aggregateId))
      .returning({ v: productionRequirement.lastEmittedVersion }))[0];

    await tx.insert(outbox).values({
      type: 'ProductionRequirementCompleted',
      aggregateId,
      payload: {
        requirement_id: aggregateId, correlation_id: env.correlationId,
        order_ref: orderRef || req?.orderRef || '', receipt_ref: receiptRef,
        _bridge_version: bumped ? Number(bumped.v) : 1,
      },
    });
  }
}
