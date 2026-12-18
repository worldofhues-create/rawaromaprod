/**
 * emitBridgeOutbound — lane F6 (RP-EMIT): the shared emission point every cluster's
 * production/packaging/dispatch flow calls, INSIDE its own transaction, right beside the
 * domain state change it accompanies. Mirrors `recordOutbox` in shape and intent (see
 * outbox.recorder.ts) but targets the `bridge` schema's outbox specifically, toward
 * ALEMBIC, per docs/bridge/EVENT_CONTRACT.md and backend/api/src/bridge/contract.ts.
 *
 * Every RawProd cluster already depends on `@core/backend-kernel` (recordOutbox lives
 * here too), so putting this here — rather than in a new shared package, or adding
 * `@ra/data-bridge` as a dependency of cluster-production/packaging/quality/sales — adds
 * no new workspace dependency anywhere (C3). It stays a plain, schema-typeless function
 * (raw cross-schema SQL, the same idiom `batch.service.ts`/`orders.service.ts`/
 * `dispatch.service.ts` already use for `production.*`/`packaging.*` reads from other
 * clusters' transactions) rather than importing `@ra/data-bridge`'s Drizzle table objects,
 * for the same reason — this file otherwise stays domain-free.
 *
 * Contract:
 *   - Looks up `bridge.production_requirement` by `production_order_id` (the reverse of
 *     the FK bridge's importer sets when RawProd schedules against an accepted
 *     requirement — see planning.service.ts's createOrder). If nothing links back to a
 *     requirement, emits NOTHING: the order is ordinary RawProd-internal production, not
 *     bridge-originated, and that's the common case, not an error.
 *   - When a requirement IS linked, atomically increments `last_emitted_version` on that
 *     requirement row (UPDATE ... RETURNING) and stamps the new value onto the outbox
 *     row's payload as `_bridge_version` — the exact counter `relay.service.ts` reads to
 *     set the outgoing envelope's `version`. Because the increment and the outbox insert
 *     run in the SAME statement-ordered transaction as the caller's own domain write, a
 *     rollback of the state change rolls back both, and two concurrent callers racing the
 *     same requirement serialize on the row (ordinary MVCC row-level locking from the
 *     UPDATE), so versions never collide or go out of order.
 */
import { sql } from 'drizzle-orm';

/** The minimal read/write surface this needs: any Drizzle db or transaction handle. */
export interface BridgeEmitTx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(query: any): Promise<unknown>;
}

interface LinkedRequirementRow {
  alembic_requirement_id: string;
  correlation_id: string;
}

interface EmittedVersionRow {
  last_emitted_version: string | number;
}

/**
 * Emits `type` toward ALEMBIC for every `bridge.production_requirement` row linked to
 * `productionOrderId` (its `production_order_id` column), inside the caller's own
 * transaction. No-ops when `productionOrderId` is null/undefined, or when no requirement
 * is linked to it.
 *
 * @param tx the caller's active transaction (or db handle) — same connection as the
 *   domain write this call sits beside.
 * @param type one of contract.ts's `OutboundToAlembic` values.
 * @param productionOrderId the production order this state change happened against —
 *   resolved by the caller (directly, or via a join through oil_batch/package_order for
 *   the packaging/dispatch clusters, which don't hold it themselves).
 * @param extraPayload additional domain fields for ALEMBIC's side; `correlation_id` and
 *   `_bridge_version` are added automatically and override anything passed here.
 */
export async function emitBridgeOutbound(
  tx: BridgeEmitTx,
  type: string,
  productionOrderId: string | null | undefined,
  extraPayload: Record<string, unknown> = {},
): Promise<void> {
  if (!productionOrderId) return; // not bridge-originated — nothing to emit

  // Lane produce: one master run may serve SEVERAL requirements (the "Produce next" plan extends
  // an open run of the same approved formula version instead of starting a second one), so every
  // requirement linked to the order hears about it — each with its own version counter. Ordered
  // so concurrent callers always lock the rows in the same order.
  const linked = (await tx.execute(sql`
    select alembic_requirement_id, correlation_id
      from bridge.production_requirement
     where production_order_id = ${productionOrderId}
     order by alembic_requirement_id
  `)) as unknown as LinkedRequirementRow[];
  for (const requirement of linked) {
    await emitBridgeToRequirement(tx, type, requirement.alembic_requirement_id, extraPayload, requirement.correlation_id);
  }
}

/**
 * Emits `type` toward ALEMBIC for ONE requirement (lane produce): used where only a newly linked
 * requirement must hear an event — extending an open master run with another requirement tells
 * that requirement `ProductionScheduled`, not every requirement the run already serves. Same
 * version counter and payload rules as `emitBridgeOutbound`. No-op for an unknown requirement.
 */
export async function emitBridgeToRequirement(
  tx: BridgeEmitTx,
  type: string,
  alembicRequirementId: string,
  extraPayload: Record<string, unknown> = {},
  knownCorrelationId?: string,
): Promise<void> {
  const versioned = (await tx.execute(sql`
    update bridge.production_requirement
       set last_emitted_version = last_emitted_version + 1
     where alembic_requirement_id = ${alembicRequirementId}
     returning last_emitted_version, correlation_id
  `)) as unknown as Array<EmittedVersionRow & { correlation_id: string }>;
  const row = versioned[0];
  if (!row) return;
  const payload = JSON.stringify({
    ...extraPayload,
    correlation_id: knownCorrelationId ?? row.correlation_id,
    _bridge_version: Number(row.last_emitted_version),
  });
  await tx.execute(sql`
    insert into bridge.outbox (type, aggregate_id, payload)
    values (${type}, ${alembicRequirementId}, ${payload}::jsonb)
  `);
}

/**
 * emitBridgeManualEvent — a second, simpler bridge.outbox writer alongside emitBridgeOutbound
 * above, for a RawProd-originated event that is NOT keyed to a bridge.production_requirement
 * (G1/PB-08: a break-glass sales-order continuity action ALEMBIC needs to reconcile against its
 * own commercial order — sales orders have no requirement row to look up a correlation/version
 * counter from, unlike production). Unlike emitBridgeOutbound this ALWAYS emits — there is no
 * requirement-lookup gate to no-op on — because the caller (not this helper) is the one
 * deciding whether the event should exist at all; this just performs the write, inside the
 * caller's own transaction, so the bridge row commits atomically with the domain write it
 * accompanies.
 *
 * `aggregateId` here names whatever RawProd-side row the event is about (e.g. a
 * sales_order_id), not an alembic_requirement_id — so, unlike emitBridgeOutbound's rows,
 * `relay.service.ts`'s production_requirement org-id lookup will miss for a row emitted here;
 * that file resolves the outgoing envelope's `aggregate.type` from the event `type`'s prefix
 * (see its own comment) precisely so this stays correct without this helper needing to know
 * about org ids or the production-requirement schema at all.
 */
/**
 * STK-31 (STOCK-E2E-2): THE CODE ALEMBIC KNOWS A FACTORY PRODUCT BY, or null when ALEMBIC's catalogue never sent
 * the product. A product has one SKU per pack (100 g, 500 g, ...), each with its own factory code, and ALEMBIC
 * resolves a fact's product by ONE code: the one its catalogue sent (bridge.catalogue_item.sku_code). Every
 * outbound fact that names a product asks here first, so a lot filled on a pack SKU, and the QC release of the
 * oil it was filled from, name the same product ALEMBIC holds instead of a code it has never heard of.
 */
export async function bridgeProductCode(tx: BridgeEmitTx, productId: string | null | undefined): Promise<string | null> {
  if (!productId) return null;
  const rows = (await tx.execute(sql`
    select sku_code from bridge.catalogue_item where product_id = ${productId}::uuid order by synced_at desc limit 1
  `)) as unknown as Array<{ sku_code: string }>;
  return rows[0]?.sku_code ?? null;
}

export async function emitBridgeManualEvent(
  tx: BridgeEmitTx,
  type: string,
  aggregateId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const json = JSON.stringify(payload);
  /* BR-2: `::text` first. Through a postgres.js transaction (drizzleExec) a parameter the server
     describes as jsonb is serialised AGAIN by the client, and the payload was stored as a JSON string
     holding the JSON: RAC OS's strict parsers then refuse it ("payload") and the event parks for
     ever. Found on the recall path (factory-desk startRecall); a text parameter is sent as it is. */
  await tx.execute(sql`
    insert into bridge.outbox (type, aggregate_id, payload)
    values (${type}, ${aggregateId}, ${json}::text::jsonb)
  `);
}
