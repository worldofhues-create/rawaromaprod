/**
 * RelayService (bridge) — drains `bridge.outbox` toward ALEMBIC's inbound webhook, signed
 * per docs/bridge/EVENT_CONTRACT.md. Scheduled the same way `OutboxPublisher` drains every
 * other cluster's outbox (`@Interval`, re-entrancy guarded) — reusing the existing
 * worker-process pattern rather than inventing a second one, per the lane brief. Runs in
 * the `worker` process (registered in worker.module.ts), same as the publisher.
 *
 * Fails closed: an unconfigured connector (no URL, no openable secret) delivers nothing
 * and leaves every event queued.
 *
 * POISON EVENTS (OPS_GREEN §17, P1) — the mirror of ALEMBIC's sweep. A non-2xx used to bump
 * `attempts` and re-POST the same bytes every 2 s for ever. Now every failure is classified
 * (`decideFailedDelivery` in contract.ts): a PERMANENT refusal (ALEMBIC's 400 +
 * `permanent: true`, e.g. a type it does not accept) parks the event after ONE attempt; a
 * TRANSIENT one (network, 5xx, 401) backs off exponentially and parks at 12 attempts. State
 * lives in `bridge.outbox_delivery`; a park is audited in `bridge.audit_events` and listed at
 * GET /v1/bridge/outbox/parked for replay/discard (outbox-admin.service.ts). A later event for
 * an aggregate is held behind ANY undelivered predecessor (backing off, parked, or not yet tried;
 * BR-1R), since ALEMBIC applies strictly in order. Discarding the predecessor releases it.
 */
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { asc, eq, sql } from 'drizzle-orm';
import { bridge as bridgeContracts } from '@core/contracts';
import { ConfigService } from '@core/backend-kernel';
import { BRIDGE_DB, bridgeSchema, type BridgeDb } from './bridge.tokens.js';
import { openSecret } from './secret-box.js';
import { signBody } from './signing.js';
import { decideFailedDelivery, describeFailure, type DeliveryFailure } from './contract.js';
import { signGcmsFileUrl } from './file-url.js';

const { outbox, connectorConfig, productionRequirement, auditEvents } = bridgeSchema;

interface PendingRow {
  id: string; type: string; payload: unknown; aggregate_id: string | null;
  occurred_at: Date | string; attempts: number;
}

/** The receiver's JSON body, if any; never throws. */
async function readBody(res: Response): Promise<unknown> {
  try {
    const text = typeof res.text === 'function' ? await res.text() : '';
    return text ? JSON.parse(text.slice(0, 4096)) : undefined;
  } catch {
    return undefined;
  }
}

@Injectable()
export class BridgeRelayService implements OnModuleDestroy {
  private readonly logger = new Logger(BridgeRelayService.name);
  private draining = false;
  private stopped = false;
  /** The transport. A seam for the bridge-poison tests; production uses the global fetch. */
  fetchImpl: typeof fetch = (input, init) => fetch(input, init);

  constructor(
    @Inject(BRIDGE_DB) private readonly db: BridgeDb,
    @Optional() @Inject(ConfigService) private readonly config?: ConfigService,
  ) {}

  /**
   * The org id for an event that is not about a production requirement (a sales-order continuity
   * action, a QC release, a compliance certificate): RawProd serves one ALEMBIC tenant, so this is
   * the deployment's configured tenant (ALEMBIC_ASSERTION_TENANT_ID) or, failing that, the org of
   * the requirements ALEMBIC has sent. With neither, org_id stays null as before — ALEMBIC refuses
   * it as a permanent envelope error and the event parks, replayable once the tenant is configured.
   */
  private async fallbackOrgId(): Promise<string | null> {
    const configured = this.config?.get('ALEMBIC_ASSERTION_TENANT_ID');
    if (configured && /^[0-9a-f-]{36}$/i.test(configured)) return configured;
    const row = (await this.db.select({ orgId: productionRequirement.orgId }).from(productionRequirement)
      .orderBy(asc(productionRequirement.createdDt)).limit(1))[0];
    return row?.orgId ?? null;
  }

  onModuleDestroy(): void {
    this.stopped = true;
  }

  @Interval('bridge-outbound-drain', 2000)
  async tick(): Promise<void> {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      await this.drain();
    } catch (err) {
      this.logger.error(`bridge outbound drain failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.draining = false;
    }
  }

  /** One pass over the due queue. Public so a test can drive a pass without the timer. */
  async drain(): Promise<void> {
    const config = (await this.db.select().from(connectorConfig)
      .where(eq(connectorConfig.id, 'default')).limit(1))[0];
    const secret = config?.hmacSecretSealed ? openSecret(config.hmacSecretSealed) : null;

    if (!config?.enabled || !config.webhookUrl || !secret) return; // fail closed, stays queued

    // Due, not parked, not discarded, and not behind ANY undelivered earlier event for the same
    // aggregate. BR-1R: this used to hold a later event only behind a PARKED one, so v2 overtook a v1
    // that was still backing off after a failed attempt (ProductionCompleted before ProductionStarted)
    // and RAC OS, which applies an aggregate strictly in order, had to park it. An earlier event that
    // an operator discarded no longer holds anything; an event with no aggregate never waits.
    const pending = (await this.db.execute(sql`
      select o.id, o.type, o.payload, o.aggregate_id, o.occurred_at,
             coalesce(d.attempts, 0)::int as attempts
        from bridge.outbox o
        left join bridge.outbox_delivery d on d.outbox_id = o.id
       where o.published_at is null
         and (d.outbox_id is null
              or (d.parked_at is null and d.discarded_at is null and d.next_attempt_at <= now()))
         and not exists (
           select 1 from bridge.outbox p
             left join bridge.outbox_delivery pd on pd.outbox_id = p.id
            where p.aggregate_id = o.aggregate_id and p.published_at is null
              and pd.discarded_at is null
              and p.seq < o.seq)
       order by o.occurred_at, o.seq
       limit 50
    `)) as unknown as PendingRow[];

    for (const row of pending) {
      const ev = {
        id: row.id, type: row.type, payload: row.payload, aggregateId: row.aggregate_id,
        occurredAt: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
        attempts: Number(row.attempts),
      };
      const rawPayload = { ...(ev.payload as Record<string, unknown>) };
      const version = typeof rawPayload._bridge_version === 'number' ? rawPayload._bridge_version : 1;
      // Lane produce: a fact (fg.batch.received) is keyed to its own aggregate but belongs to a
      // requirement's journey — the emitter names that journey's correlation id and org here.
      const metaCorrelation = typeof rawPayload._correlation_id === 'string' ? rawPayload._correlation_id : null;
      const metaOrg = typeof rawPayload._org_id === 'string' ? rawPayload._org_id : null;
      // Transport metadata, not part of the safe payload.
      delete rawPayload._bridge_version;
      delete rawPayload._correlation_id;
      delete rawPayload._org_id;
      // FACTORY-DOCS: a GC-MS fact's file link is minted HERE, fresh at every attempt, never stored:
      // a link baked in at attach time would have expired by the time a backed-off retry went out,
      // and ALEMBIC would answer 502 to every retry until the event parked.
      const gcmsReportId = typeof rawPayload[bridgeContracts.GCMS_REPORT_META_KEY] === 'string'
        ? rawPayload[bridgeContracts.GCMS_REPORT_META_KEY] as string : null;
      delete rawPayload[bridgeContracts.GCMS_REPORT_META_KEY];
      if (ev.type === bridgeContracts.QC_GCMS_ATTACHED) {
        const base = this.config?.get('BRIDGE_FILE_BASE_URL');
        const sha = typeof rawPayload.sha256 === 'string' ? rawPayload.sha256 : null;
        if (!base || !gcmsReportId || !sha) {
          // Not sent: a fact whose file ALEMBIC cannot open would be refused. Backs off, then parks
          // where an operator sees it, replayable once the base URL is configured.
          await this.recordFailure(ev, {}, !base
            ? 'BRIDGE_FILE_BASE_URL is not set: the GC-MS file link cannot be formed'
            : 'the queued GC-MS fact names no report or sha256');
          continue;
        }
        rawPayload.file = {
          url: signGcmsFileUrl({
            baseUrl: base, reportId: gcmsReportId, sha256: sha, nowMs: Date.now(),
            ttlSeconds: bridgeContracts.GCMS_FILE_URL_TTL_SECONDS, connectorSecret: secret,
          }),
        };
      }

      const req = ev.aggregateId
        ? (await this.db.select({ orgId: productionRequirement.orgId }).from(productionRequirement)
            .where(eq(productionRequirement.alembicRequirementId, ev.aggregateId)).limit(1))[0]
        : undefined;

      // G1/PB-08: not every bridge.outbox row is about a production_requirement any more —
      // emitBridgeManualEvent (bridge-emit.ts) writes rows for other RawProd aggregates (e.g. a
      // sales order) that have no production_requirement to look an org id up from. Rather than
      // mislabel every such row as 'production_requirement' (the aggregate.type this envelope
      // used to hardcode unconditionally), resolve it from the event's own name: this codebase's
      // event-type convention is PascalCase starting with the aggregate's noun (Production*,
      // SalesOrder*, …), so a type this relay doesn't recognize as production-requirement-shaped
      // is reported as the aggregate it actually names instead of a silently wrong guess.
      const complianceType = (bridgeContracts.COMPLIANCE_AGGREGATE_TYPES as Record<string, string>)[ev.type]
        ?? (ev.type === bridgeContracts.FG_BATCH_RECEIVED ? bridgeContracts.FG_BATCH_AGGREGATE_TYPE
          // PROM-2: the rest record is about one maceration run.
          : ev.type === bridgeContracts.BATCH_REST_RECORDED ? bridgeContracts.BATCH_REST_AGGREGATE_TYPE
          // PROM-3: the reference approval is about one reference standard.
          : ev.type === bridgeContracts.QC_REFERENCE_ESTABLISHED ? bridgeContracts.QC_REFERENCE_AGGREGATE_TYPE
          // PROM-5: a product's continuity record, and one material change.
          : ev.type === bridgeContracts.PRODUCT_CONTINUITY_CURRENT ? bridgeContracts.PRODUCT_CONTINUITY_AGGREGATE_TYPE
          : ev.type === bridgeContracts.PRODUCT_MATERIAL_CHANGED ? bridgeContracts.MATERIAL_CHANGE_AGGREGATE_TYPE
          // PROM-6: the rules state is about the factory's rules; a rest begun is about one maceration run.
          : ev.type === bridgeContracts.FACTORY_RULES_STATE ? bridgeContracts.FACTORY_RULES_AGGREGATE_TYPE
          : ev.type === bridgeContracts.BATCH_REST_STARTED ? bridgeContracts.BATCH_REST_AGGREGATE_TYPE
          // FOUR-STATIONS: one early station of one requirement's batch, its own aggregate.
          : ev.type === bridgeContracts.STATION_REACHED ? bridgeContracts.STATION_AGGREGATE_TYPE : undefined);
      const aggregateType = complianceType ?? (ev.type.startsWith('SalesOrder') ? 'sales_order'
        // ALEMBIC Books phase 2: payables facts name their own aggregate.
        : ev.type.startsWith('procurement.po.') ? 'purchase_order'
        // BR-5: a debit note and a QC rejection are about the order they reduce (the root PO id).
        : ev.type === 'procurement.debit_note.raised' || ev.type === 'procurement.vendor_credit.qc_rejected' ? 'purchase_order'
        : ev.type === 'inventory.grn.created' ? 'goods_receipt'
        // IMPORT-RP-COST: a recorded purchase price is its own aggregate (the price row).
        : ev.type === 'material.cost.recorded' ? 'material_cost'
        // E211: raw materials issued to a batch: the issue is its own aggregate (consumption.service.ts).
        : ev.type === 'production.batch.issued' ? 'material_issue'
        // FA-2: a hold on finished lots, and its release, are about the hold.
        : ev.type === 'fg.lot.held' || ev.type === 'fg.lot.hold_released' ? 'lot_hold'
        // BR-2: a factory recall is about the recall review.
        : ev.type === 'fg.lot.recall.started' ? 'recall_review'
        : 'production_requirement');
      const orgId = req?.orgId ?? metaOrg ?? (await this.fallbackOrgId());

      const body = JSON.stringify({
        event_id: ev.id,
        version,
        type: ev.type,
        org_id: orgId,
        correlation_id: metaCorrelation ?? rawPayload.correlation_id ?? ev.aggregateId,
        causation_id: null,
        occurred_at: ev.occurredAt.toISOString(),
        source: 'rawprod',
        aggregate: { type: aggregateType, id: ev.aggregateId },
        payload: rawPayload,
      });
      let res: Response;
      try {
        res = await this.fetchImpl(config.webhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-bridge-event-id': ev.id,
            'x-bridge-signature': signBody(body, secret),
          },
          body,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`bridge delivery failed for ${ev.id}: ${message}`);
        await this.recordFailure(ev, {}, message);
        continue;
      }
      if (res.ok) {
        await this.db.update(outbox).set({ publishedAt: new Date() }).where(eq(outbox.id, ev.id));
      } else {
        await this.recordFailure(ev, { status: res.status, body: await readBody(res) });
      }
    }
  }

  /** One failed attempt: classify, decide (retry after N s, or park), record, audit a park. */
  private async recordFailure(
    ev: { id: string; type: string; aggregateId: string | null; attempts: number },
    f: DeliveryFailure, networkMessage?: string,
  ): Promise<void> {
    const d = decideFailedDelivery(f, ev.attempts);
    const lastError = describeFailure(f, networkMessage);
    const httpStatus = f.status ?? null;
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into bridge.outbox_delivery
          (outbox_id, attempts, next_attempt_at, last_error, last_http_status, parked_at, parked_reason, updated_at)
        values (${ev.id}::uuid, 1,
                now() + make_interval(secs => ${d.retryInSeconds ?? 0}::double precision),
                ${lastError}, ${httpStatus}::int,
                case when ${d.park}::text is null then null else now() end, ${d.park}::text, now())
        on conflict (outbox_id) do update set
          attempts = bridge.outbox_delivery.attempts + 1,
          next_attempt_at = excluded.next_attempt_at,
          last_error = excluded.last_error,
          last_http_status = excluded.last_http_status,
          parked_at = excluded.parked_at,
          parked_reason = excluded.parked_reason,
          updated_at = now()
      `);
      // Kept in step for anything that still reads the kernel column.
      await tx.update(outbox).set({ attempts: sql`${outbox.attempts} + 1` }).where(eq(outbox.id, ev.id));
      if (d.park) {
        await tx.insert(auditEvents).values({
          actorId: null,
          action: 'bridge.outbox_parked',
          entityType: 'bridge_outbox',
          entityId: ev.id,
          after: {
            type: ev.type, aggregateId: ev.aggregateId, reason: d.park,
            attempts: ev.attempts + 1, lastError, httpStatus,
          },
          occurredAt: new Date(),
        });
      }
    });
    if (d.park) {
      this.logger.warn(`bridge event ${ev.id} (${ev.type}) parked: ${d.park} (${lastError})`);
    }
  }
}
