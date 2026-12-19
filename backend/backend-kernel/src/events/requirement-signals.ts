/**
 * BR-3, BR-4: what the factory says about a requirement it has accepted, between the status steps.
 *
 *   ProductionRequirementBlocked    planning refused it, with its PlanBlockedException code
 *   ProductionRequirementUnblocked  planning has since succeeded (the requirement was linked to a run)
 *   ProductionEtaChanged            the date it will be ready moved by a day or more
 *
 * Before, a requirement could sit blocked for days ("Formula not on file", raw material short) and RAC OS
 * showed it as accepted and on its way; a resting batch moved the ready date and sales heard of the missed
 * promise from the customer.
 *
 * FACTS ABOUT A REQUIREMENT, NOT STEPS OF IT (RAC OS docs/platform/17-cross-system-contracts.md 2.2a): they
 * are written with emitBridgeManualEvent, so the envelope `version` is 1 and the requirement's own counter
 * (emitBridgeToRequirement) is NOT moved. Had they taken a version, RAC OS -- which does not count them --
 * would park every later step of the requirement as out of order. Their order is their own timestamps.
 * The relay still sends them in queue order with the requirement's other events (same aggregate id).
 *
 * Payloads are exactly RAC OS's parsers (packages/domain/src/bridge/requirement-signals.ts, lane/p1-f):
 * unknown keys are refused there, so only `_`-prefixed transport keys ride beside them (`_correlation_id`,
 * stripped by the relay). `words` are the floor's BLOCK_MESSAGES: RAC OS keeps them and shows its own.
 * Never a formula, a material or a quantity.
 *
 * Gated (bridge-gate.ts): nothing is queued until RAWPROD_BRIDGE_SEND turns the type on.
 */
import { sql } from 'drizzle-orm';
import { emitBridgeManualEvent, type BridgeEmitTx } from './bridge-emit.js';
import { bridgeSendOn } from './bridge-gate.js';

export const REQUIREMENT_BLOCKED = 'ProductionRequirementBlocked';
export const REQUIREMENT_UNBLOCKED = 'ProductionRequirementUnblocked';
export const REQUIREMENT_ETA_CHANGED = 'ProductionEtaChanged';
export const REQUIREMENT_SIGNAL_TYPES: readonly string[] = [REQUIREMENT_BLOCKED, REQUIREMENT_UNBLOCKED, REQUIREMENT_ETA_CHANGED];

/** The codes RAC OS accepts (FACTORY_BLOCK_CODES there). */
export const FACTORY_BLOCK_CODES = ['UNKNOWN_SKU', 'CUSTOMER_HOLD', 'QTY_NOT_IN_KG', 'NO_FORMULA_LINK', 'NO_APPROVED_FORMULA', 'RAW_SHORT'] as const;
export type FactoryBlockCode = (typeof FACTORY_BLOCK_CODES)[number];

export type EtaBasis = 'plan' | 'rest' | 'queue';

interface ReqHead { order_ref: string | null; correlation_id: string | null; produce_block_reason: string | null }

async function head(tx: BridgeEmitTx, requirementId: string, lock = false): Promise<ReqHead | null> {
  const rows = (await tx.execute(lock
    ? sql`select order_ref, correlation_id::text as correlation_id, produce_block_reason
            from bridge.production_requirement where alembic_requirement_id = ${requirementId}::uuid for update`
    : sql`select order_ref, correlation_id::text as correlation_id, produce_block_reason
            from bridge.production_requirement where alembic_requirement_id = ${requirementId}::uuid`)) as unknown as ReqHead[];
  return rows[0] ?? null;
}

const meta = (h: ReqHead) => (h.correlation_id ? { _correlation_id: h.correlation_id } : {});

/**
 * Records a planning block on the requirement (produce_block_reason, produce_blocked_at) and, when the
 * code CHANGED (was none, or another), tells RAC OS. The auto-produce sweep retries a blocked requirement
 * and lands here again with the same code: that is not news and sends nothing. Returns whether it changed.
 * Only an unplanned requirement is marked, as before.
 */
export async function markRequirementBlocked(tx: BridgeEmitTx, requirementId: string, code: FactoryBlockCode, words: string,
  at: Date = new Date()): Promise<boolean> {
  const h = await head(tx, requirementId, true);
  if (!h) return false;
  const updated = (await tx.execute(sql`
    update bridge.production_requirement set produce_block_reason = ${code}, produce_blocked_at = now()
     where alembic_requirement_id = ${requirementId}::uuid and production_order_id is null
    returning alembic_requirement_id`)) as unknown as unknown[];
  const changed = updated.length > 0 && h.produce_block_reason !== code;
  if (changed && h.order_ref && bridgeSendOn(REQUIREMENT_BLOCKED)) {
    await emitBridgeManualEvent(tx, REQUIREMENT_BLOCKED, requirementId, {
      order_ref: h.order_ref, requirement_id: requirementId, code, words: words.slice(0, 500), blocked_at: at.toISOString(), ...meta(h),
    });
  }
  return changed;
}

/** Planning succeeded for a requirement that had been blocked (the caller cleared the block). */
export async function emitRequirementUnblocked(tx: BridgeEmitTx, requirementId: string, at: Date = new Date()): Promise<void> {
  if (!bridgeSendOn(REQUIREMENT_UNBLOCKED)) return;
  const h = await head(tx, requirementId);
  if (!h?.order_ref) return;
  await emitBridgeManualEvent(tx, REQUIREMENT_UNBLOCKED, requirementId, {
    order_ref: h.order_ref, requirement_id: requirementId, cleared_at: at.toISOString(), ...meta(h),
  });
}

/** Whole calendar days between two YYYY-MM-DD dates (b - a). */
export function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * BR-4: the ready date for a requirement is now `readyBy` (YYYY-MM-DD, India). Sent when it differs from
 * the date last sent by a day or more, or none was sent; the date sent is kept on the requirement
 * (eta_told_ready_by), so the sweep running again with the same date sends nothing. Returns whether sent.
 */
export async function noteRequirementEta(tx: BridgeEmitTx, requirementId: string, readyBy: string, basis: EtaBasis,
  at: Date = new Date()): Promise<boolean> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(readyBy) || !bridgeSendOn(REQUIREMENT_ETA_CHANGED)) return false;
  const rows = (await tx.execute(sql`
    select order_ref, correlation_id::text as correlation_id, eta_told_ready_by::text as told
      from bridge.production_requirement where alembic_requirement_id = ${requirementId}::uuid for update`)) as unknown as
    Array<{ order_ref: string | null; correlation_id: string | null; told: string | null }>;
  const r = rows[0];
  if (!r?.order_ref) return false;
  if (r.told && Math.abs(dayDiff(r.told, readyBy)) < 1) return false;
  await tx.execute(sql`update bridge.production_requirement set eta_told_ready_by = ${readyBy}::date, eta_told_at = now()
                        where alembic_requirement_id = ${requirementId}::uuid`);
  await emitBridgeManualEvent(tx, REQUIREMENT_ETA_CHANGED, requirementId, {
    order_ref: r.order_ref, requirement_id: requirementId, ready_by: readyBy, basis, previous_ready_by: r.told ?? null,
    changed_at: at.toISOString(), ...(r.correlation_id ? { _correlation_id: r.correlation_id } : {}),
  });
  return true;
}
