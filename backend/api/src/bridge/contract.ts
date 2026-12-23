/**
 * The bridge contract, RawProd's side — pure functions, no I/O, no NestJS. Mirrors
 * ALEMBIC's `packages/domain/src/bridge/` module in shape (same envelope, same
 * idempotency/ordering rule from docs/bridge/EVENT_CONTRACT.md) so "duplicate", "out of
 * order" and "replay" mean the exact same thing on both sides of the channel — a
 * defect here is exactly the kind of thing the two-process contract test in
 * `bridge.contract.spec.ts` exists to catch before either service is running.
 */
import { bridge as bridgeContracts } from '@core/contracts';
import { isConvertibleUnit } from './quantity.js';

const { LEGACY_PRIORITIES, LOT_POLICIES, isRequirementPriority } = bridgeContracts;

export const INBOUND_FROM_ALEMBIC = [
  'ProductionRequirementCreated',
  'ProductionRequirementChanged',
  'ProductionRequirementCancelled',
  // Golden-journey gap 3: ALEMBIC's goods receipt of the factory FG IS the physical
  // hand-over for a bridge requirement (no RawProd sales order / Dispatched exists for it).
  // Payload: { requirement_id, order_ref, received_qty, uom, receipt_ref, received_at }.
  'ProductionRequirementFulfilled',
  // C25f: a customer return RAC OS authorised, coming back to the factory (aggregate `goods_return`, its
  // RAC OS id). Not tied to a production_requirement. Payload:
  // { return_number, order_ref?, awb?, carrier?, authorised_at?, lines: [{ line_ref, sku?, lot_ref?, qty, uom }] }.
  // RAC OS sends it once the return is approved; until RAC OS does, nothing arrives and nothing changes.
  'customer.return.authorised',
  // COMPLIANCE-DOCS-IN: RAC OS issued (or withdrew) a customer compliance document: a COA, IFRA conformity
  // certificate, allergen statement, SDS or GC-MS report (aggregate `compliance_document`, its RAC OS id).
  // RawProd stores the fact that it exists and shows it in the dispatch pack; it never fetches or edits it.
  // Payload: { document_number, kind, version, status, issued_at, batch_number?, sku?, order_ref?, sha256, url? }.
  'compliance.documents.available',
  // REV-1 (+MAS-2): RAC OS suspended or deactivated a staff account (aggregate `staff_access`, its RAC OS staff id,
  // which is the assertion `sub` a bound account holds in alembic_subject). RawProd makes that account inactive.
  // Payload: { staff_id, email, hold: 'suspended'|'deactivated', revoked_at }.
  'staff.access.revoked',
  // FA-15: RAC OS People says who is in: checked in (present), checked out, or on approved leave (aggregate
  // `staff_access`, the RAC OS staff id = the assertion `sub` held in alembic_subject). The floor's mixer
  // suggestion skips anyone whose latest mark today is not `present`. Payload: { staff_id, date, status, at }.
  'staff.attendance.changed',
] as const;
/** C25f: inbound events that are not about a production requirement; the importer applies them on their own. */
export const INBOUND_NON_REQUIREMENT = ['customer.return.authorised', 'compliance.documents.available', 'staff.access.revoked',
  'staff.attendance.changed'] as const;
/** FA-15: RAC OS's ATTENDANCE_STATUSES. RAC OS does not send `absent` yet; it is accepted for when it does. */
export const ATTENDANCE_STATUSES = ['present', 'absent', 'leave', 'checked_out'] as const;
/** COMPLIANCE-DOCS-IN: the kinds RAC OS issues (its DOCUMENT_KINDS), and the ones that belong to one batch. */
export const COMPLIANCE_DOCUMENT_KINDS = ['coa', 'ifra', 'allergen', 'msds', 'gcms'] as const;
export const COMPLIANCE_BATCH_KINDS = ['coa', 'gcms'] as const;
export type InboundFromAlembic = (typeof INBOUND_FROM_ALEMBIC)[number];

export const OUTBOUND_TO_ALEMBIC = [
  'ProductionRequirementAccepted',
  'ProductionRequirementRejectedMapping',
  'ProductionScheduled',
  'ProductionStarted',
  'QcStatusChanged',
  'PackagingStarted',
  'FgBatchAvailable',
  'AtpAllocationGranted',
  'DispatchReady',
  'Dispatched',
  'ProductionRequirementCancelledAck',
  // Emitted exactly once when ProductionRequirementFulfilled is applied (requirement COMPLETE).
  'ProductionRequirementCompleted',
  // G1/PB-08 — break-glass sales-order continuity actions (OrdersService), emitted via
  // emitBridgeManualEvent (not tied to a production_requirement) so ALEMBIC can reconcile a
  // manually-created/confirmed/amended RawProd sales order against its own commercial order.
  'SalesOrderManualContinuityCreated',
  'SalesOrderManualContinuityConfirmed',
  'SalesOrderManualContinuityItemAdded',
  // Owner rulings 2026-09-28 — compliance documents ALEMBIC issues (payload shapes:
  // @core/contracts bridge/compliance-events.ts, docs/bridge/EVENT_CONTRACT.md). Not tied to a
  // production_requirement: each is its own aggregate (the batch COA / the certificate emission).
  'qc.batch.released',
  'compliance.certificate.calculated',
  // FACTORY-DOCS: a lab's GC-MS PDF attached to a finished oil batch (aggregate `qc_batch`, the batch
  // COA). The file rides as a signed link the relay mints per attempt (file-url.ts). Accepted by
  // ALEMBIC on st4/docs-auto (INBOUND_EVENT_TYPES, handleGcmsFact); until that is live there, a sent
  // fact is refused as an unknown type and parks here, replayable under the same event id.
  'qc.gcms.attached',
  // Lane produce (owner requirement 2026-09-29): a finished-good batch was put away on a rack —
  // ALEMBIC allocates it to the orders waiting for it. A fact about the FG batch (aggregate
  // `fg_batch`), not a requirement step. Payload: @core/contracts bridge.FgBatchReceivedPayload.
  'fg.batch.received',
  // PROM-2 (LD-85): a maceration run closed on release; the lot page's "Rested 45 days" comes from
  // it. A fact about the run (aggregate `maceration_run`). Payload: @core/contracts
  // bridge.BatchRestRecordedWire. ALEMBIC accepts it first (lane/prom), then this side sends it.
  'batch.rest.recorded',
  // PROM-3 (LD-85): a second person approved a batch's retained sample as its product's reference;
  // the lot page's "This batch is the retained reference" comes from it. Aggregate `reference_standard`.
  // Payload: @core/contracts bridge.QcReferenceEstablishedWire. ALEMBIC accepts it first (lane/prom 87390015).
  'qc.reference.established',
  // PROM-5 (LD-85): a product's continuity key changed, and what kind of material change that was
  // (formula version, a raw material's supplier, the retained reference). Aggregates
  // `product_continuity` / `material_change`. Payloads: @core/contracts bridge.ProductContinuityCurrentWire,
  // bridge.ProductMaterialChangedWire. ALEMBIC accepts them first (lane/prom).
  'product.continuity.current',
  'product.material.changed',
  // PROM-6 (LD-85): the factory's process-promise rules with the enforcement version of the code that
  // enforces each (on every change, daily and at start; aggregate `factory_rules`), and a rest that has
  // begun or was extended (aggregate `maceration_run`). Payloads: @core/contracts
  // bridge.FactoryRulesStateWire, bridge.BatchRestStartedWire. ALEMBIC accepts them first (lane/prom).
  'factory.rules.state',
  'batch.rest.started',
  // ALEMBIC Books phase 2 (owner 2026-10-09): payables facts -- a purchase order issued, amended or
  // cancelled, and a goods receipt, each carrying its vendor -- for ALEMBIC's three-way match.
  // Emitted via backend-kernel events/payables-facts.ts; contract docs/bridge/PAYABLES_FACTS.md.
  // `procurement.vendor.upserted` is accepted by ALEMBIC and not yet emitted here (the vendor
  // travels inside every PO and GRN fact).
  'procurement.po.issued',
  'procurement.po.amended',
  'procurement.po.cancelled',
  'inventory.grn.created',
  // QA-D-852 (Test_Cases E080): the supplier moved a PO's accepted date; names the ALEMBIC order refs
  // riding on it so their commitment is re-read there. backend-kernel events/payables-facts.ts
  // emitPurchaseOrderDeliveryDateChanged. ALEMBIC accepts it on st8/fix-rp-2.
  'procurement.po.delivery_date_changed',
  // E211 (ALEMBIC QA-D-806): raw materials issued to a batch, the batch's totals only (no lot, material or
  // line quantity: that is the formula). consumption.service.ts emitBatchIssued. ALEMBIC accepts it on st8/fix-rp-3.
  'production.batch.issued',
  // IMPORT-RP-COST (owner 2026-11-13, LD-156): a material's purchase price as recorded (a sheet or the
  // screen), for Books. One fact per price row; its own aggregate (`material_cost`, the price row's
  // id). Body: api/src/imports/purchase-price.service.ts costFact(). Never a formula or a quantity.
  'material.cost.recorded',
  // FA-2: QA held (or released) an oil batch or a finished-goods lot; RAC OS takes the named lots off sale,
  // and back on only when told. Aggregate `lot_hold` (the hold's id). Payload: backend-kernel
  // lot-hold-gate.ts emitLotHeld / emitLotHoldReleased. Batch numbers only: no reason text, no material.
  'fg.lot.held',
  'fg.lot.hold_released',
  // BR-2: a recall review started; the finished lots it reaches go to RAC OS, which finds the orders and
  // customers that received them and sends the recall notice. Aggregate `recall_review` (the review's id).
  // Payload: backend-kernel lot-hold-gate.ts emitRecallStarted. Batch numbers and the recall number only.
  'fg.lot.recall.started',
  // BR-3, BR-4: planning refused an accepted requirement (its PlanBlockedException code), then succeeded;
  // the date it will be ready moved by a day or more. Facts about the requirement, outside its version
  // sequence (version 1, emitBridgeManualEvent). backend-kernel events/requirement-signals.ts.
  // BR-5: the receiving rule wrote a debit note; incoming QC rejected goods a receipt had accepted
  // (aggregate `purchase_order`). backend-kernel events/payables-facts.ts.
  // All five are GATED (backend-kernel events/bridge-gate.ts, RAWPROD_BRIDGE_SEND, default off) until RAC OS
  // production accepts them.
  'ProductionRequirementBlocked',
  'ProductionRequirementUnblocked',
  'ProductionEtaChanged',
  'procurement.debit_note.raised',
  'procurement.vendor_credit.qc_rejected',
  // FOUR-STATIONS: Receive, Test, Pick or Verify was done for the batch made for a requirement: the station and
  // its time only (aggregate `production_station`). backend-kernel events/station-facts.ts. GATED as the five above.
  'production.station.reached',
] as const;
export type OutboundToAlembic = (typeof OUTBOUND_TO_ALEMBIC)[number];

export interface BridgeEnvelope {
  readonly eventId: string;
  readonly version: number;
  readonly type: string;
  readonly orgId: string;
  readonly correlationId: string;
  readonly causationId: string | null;
  readonly occurredAt: string;
  readonly source: 'alembic' | 'rawprod';
  readonly aggregate: { readonly type: string; readonly id: string };
  readonly payload: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type EnvelopeProblem =
  | 'bad_event_id' | 'bad_version' | 'unknown_type' | 'bad_org_id'
  | 'bad_correlation_id' | 'bad_causation_id' | 'bad_occurred_at'
  | 'bad_source' | 'bad_aggregate' | 'bad_payload';

export type EnvelopeResult =
  | { readonly ok: true; readonly envelope: BridgeEnvelope }
  | { readonly ok: false; readonly problems: readonly EnvelopeProblem[] };

export function validateEnvelope(raw: unknown, allowedTypes: readonly string[]): EnvelopeResult {
  const problems: EnvelopeProblem[] = [];
  if (typeof raw !== 'object' || raw === null) return { ok: false, problems: ['bad_payload'] };
  const r = raw as Record<string, unknown>;

  if (typeof r.event_id !== 'string' || !UUID_RE.test(r.event_id)) problems.push('bad_event_id');
  if (typeof r.version !== 'number' || !Number.isInteger(r.version) || r.version < 1) problems.push('bad_version');
  if (typeof r.type !== 'string' || !allowedTypes.includes(r.type)) problems.push('unknown_type');
  if (typeof r.org_id !== 'string' || !UUID_RE.test(r.org_id)) problems.push('bad_org_id');
  if (typeof r.correlation_id !== 'string' || !UUID_RE.test(r.correlation_id)) problems.push('bad_correlation_id');
  if (r.causation_id !== null && r.causation_id !== undefined) {
    if (typeof r.causation_id !== 'string' || !UUID_RE.test(r.causation_id)) problems.push('bad_causation_id');
  }
  if (typeof r.occurred_at !== 'string' || Number.isNaN(Date.parse(r.occurred_at))) problems.push('bad_occurred_at');
  if (r.source !== 'alembic' && r.source !== 'rawprod') problems.push('bad_source');
  const agg = r.aggregate as Record<string, unknown> | undefined;
  if (typeof agg !== 'object' || agg === null || typeof agg.type !== 'string'
    || typeof agg.id !== 'string' || !UUID_RE.test(agg.id)) {
    problems.push('bad_aggregate');
  }
  if (typeof r.payload !== 'object' || r.payload === null || Array.isArray(r.payload)) problems.push('bad_payload');

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    envelope: {
      eventId: r.event_id as string, version: r.version as number, type: r.type as string,
      orgId: r.org_id as string, correlationId: r.correlation_id as string,
      causationId: (r.causation_id as string | null | undefined) ?? null,
      occurredAt: r.occurred_at as string, source: r.source as 'alembic' | 'rawprod',
      aggregate: agg as { type: string; id: string },
      payload: r.payload as Record<string, unknown>,
    },
  };
}

/* ── Payload contract per inbound type (OPS_GREEN §17, P1 poison event) ─────
 *
 * `validateEnvelope` checks the envelope and nothing inside `payload`, so a
 * Created event with no `needed_by` passed validation and the importer threw on
 * `new Date(String(undefined))` -> an Invalid Date -> a Postgres error -> 500.
 * ALEMBIC read the 500 as transient and re-sent the same poison bytes for ever.
 *
 * Every field the importer reads is checked here first, against the payload
 * shapes in docs/bridge/EVENT_CONTRACT.md, and a miss is a PERMANENT refusal
 * (400, `BRIDGE_PERMANENT_INVALID_PAYLOAD`): re-sending the same event can never
 * make it valid. Pure, so the rule is testable without a database. Unknown
 * EXTRA fields are tolerated (forward compatibility), missing or malformed
 * required ones are not. */
export type PayloadProblem = `${string}:${'missing' | 'invalid'}`;

const PRIORITIES = LEGACY_PRIORITIES;
const isNonEmptyString = (v: unknown, max = 200): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isPositiveQty = (v: unknown): boolean => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0;
  return typeof v === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(v.trim()) && Number(v) > 0;
};
/** An ISO-8601 instant Postgres will also accept: a date, optionally a time and zone. */
const isIsoInstant = (v: unknown): boolean =>
  typeof v === 'string'
  && /^\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v)
  && !Number.isNaN(Date.parse(v));

/* ── Lane produce: the fields ALEMBIC (lane/fulfil) adds to a requirement ─────
 *
 *   priority   { rank: int, reason: 'high_value'|'fifo'|'promised_date', order_value_inr: number }
 *              (the v1 one-word priority — low|normal|high|urgent — is still accepted)
 *   needed_by  date
 *   order_refs [string]         every commercial order the requirement serves
 *   sku, pack_size, qty_kg      the factory SKU, its pack size, the quantity in kg
 *   lot_policy 'fifo'
 *
 * The v1 fields stay authoritative when present; the new ones fill them in when a sender omits
 * them (order_ref <- order_refs[0], mapped_sku <- sku, qty/uom <- qty_kg/'kg'), so a payload in
 * either shape normalizes to the same requirement row. */
const isOrderRefs = (v: unknown): boolean =>
  Array.isArray(v) && v.length >= 1 && v.length <= 500 && v.every((r) => isNonEmptyString(r, 100));
const isLegacyPriority = (v: unknown): boolean => typeof v === 'string' && (PRIORITIES as readonly string[]).includes(v);
const isPriority = (v: unknown): boolean => isLegacyPriority(v) || isRequirementPriority(v);
const isLotPolicy = (v: unknown): boolean => typeof v === 'string' && (LOT_POLICIES as readonly string[]).includes(v);

/* ── SALES-REQUEST-BRIDGE (docs/bridge/EVENT_CONTRACT.md, "Sales requests") ──────
 *
 * ALEMBIC may ask for production before any order exists: an agent records a request from an
 * enquiry or a customer. It travels on the same Created / Changed / Cancelled with
 * `origin: "sales_request"` and `request_ref` (ALEMBIC's request id) IN PLACE OF `order_ref` /
 * `order_refs`. An order reference on one is refused, not ignored: `order_ref` means "an ALEMBIC
 * commercial order exists" on both sides, and this is exactly the case where none does. No
 * `origin` is an order requirement, validated exactly as before. */
export const REQUIREMENT_ORIGINS = ['order', 'sales_request'] as const;
export type RequirementOrigin = (typeof REQUIREMENT_ORIGINS)[number];
export const isSalesRequest = (p: Record<string, unknown>): boolean => p.origin === 'sales_request';

/** The requirement row's fields, from either payload shape (see the block comment above). */
export interface NormalizedRequirementFields {
  /** Present only when the payload names it; an absent origin is an order requirement. */
  origin?: RequirementOrigin;
  requestRef?: string;
  orderRef?: string;
  mappedSku?: string;
  qty?: string;
  uom?: string;
  packSize?: string | null;
  neededBy?: string;
  /** The legacy varchar column: the v1 word, or the new reason ('high_value' | 'fifo' | 'promised_date'). */
  priority?: string;
  priorityRank?: number | null;
  priorityReason?: string | null;
  orderValueInr?: string | null;
  orderRefs?: string[];
  qtyKg?: string | null;
  lotPolicy?: string | null;
}

/** Normalizes a Created/Changed payload; only fields PRESENT in the payload are returned. */
export function normalizeRequirementPayload(p: Record<string, unknown>): NormalizedRequirementFields {
  const out: NormalizedRequirementFields = {};
  const has = (k: string) => p[k] !== undefined && p[k] !== null && p[k] !== '';
  if (has('origin') && (REQUIREMENT_ORIGINS as readonly string[]).includes(String(p.origin))) {
    out.origin = p.origin as RequirementOrigin;
  }
  if (isSalesRequest(p)) {
    // No order exists: never derive an order reference for one (validateInboundPayload refuses
    // a sales request that carries one; this keeps the normalizer honest on its own).
    if (has('request_ref')) out.requestRef = String(p.request_ref).trim();
  }
  const refs = isSalesRequest(p) ? undefined : isOrderRefs(p.order_refs) ? (p.order_refs as string[]).map((r) => r.trim()) : undefined;
  if (refs) out.orderRefs = refs;
  if (isSalesRequest(p)) { /* no order reference */ }
  else if (has('order_ref')) out.orderRef = String(p.order_ref);
  else if (refs) out.orderRef = refs[0];
  if (has('mapped_sku')) out.mappedSku = String(p.mapped_sku);
  else if (has('sku')) out.mappedSku = String(p.sku);
  if (has('qty_kg')) out.qtyKg = String(p.qty_kg);
  if (has('qty')) {
    out.qty = String(p.qty);
    if (has('uom')) out.uom = String(p.uom);
  } else if (has('qty_kg')) {
    out.qty = String(p.qty_kg);
    out.uom = 'kg';
  } else if (has('uom')) out.uom = String(p.uom);
  if (p.pack_size !== undefined) out.packSize = p.pack_size === null || p.pack_size === '' ? null : String(p.pack_size);
  if (has('needed_by')) out.neededBy = String(p.needed_by);
  if (isRequirementPriority(p.priority)) {
    out.priority = p.priority.reason;
    out.priorityRank = p.priority.rank;
    out.priorityReason = p.priority.reason;
    out.orderValueInr = String(p.priority.order_value_inr);
  } else if (isLegacyPriority(p.priority)) {
    out.priority = String(p.priority);
  }
  if (has('lot_policy')) out.lotPolicy = String(p.lot_policy);
  return out;
}

/* PROM-9 (ALEMBIC process-promises.md PROM-9, made to order): ALEMBIC holds a requirement whose
 * product's oil changed after the order was placed, until the customer confirms the notice, and says so
 * on ProductionRequirementChanged as `hold: { reason_code, since } | null` (ALEMBIC
 * packages/domain/src/bridge/outbound-payload.ts requirementHoldPayload; the shared fixture is
 * test-support/fixtures/requirement-hold.json). A held requirement is never planned or linked to a run.
 * The reason codes are a closed list on both sides; nothing about the customer or the notice crosses. */
export const REQUIREMENT_HOLD_REASONS = ['material_change_unacknowledged'] as const;
export type RequirementHoldReason = (typeof REQUIREMENT_HOLD_REASONS)[number];

export function isRequirementHold(v: unknown): v is { reason_code: RequirementHoldReason; since: string } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const h = v as Record<string, unknown>;
  if (Object.keys(h).some((k) => k !== 'reason_code' && k !== 'since')) return false;
  return (REQUIREMENT_HOLD_REASONS as readonly unknown[]).includes(h.reason_code) && isIsoInstant(h.since);
}

/** What a Changed payload says about the hold: `undefined` = nothing (leave it), `null` = released. */
export function requirementHoldOf(payload: Record<string, unknown>): { reasonCode: RequirementHoldReason; since: Date } | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(payload, 'hold')) return undefined;
  if (payload.hold === null) return null;
  if (!isRequirementHold(payload.hold)) return undefined;
  return { reasonCode: payload.hold.reason_code, since: new Date(payload.hold.since) };
}

export function validateInboundPayload(type: string, payload: Record<string, unknown>): readonly PayloadProblem[] {
  const problems: PayloadProblem[] = [];
  const present = (field: string) => {
    const v = payload[field];
    return !(v === undefined || v === null || v === '');
  };
  const need = (field: string, ok: (v: unknown) => boolean) => {
    const v = payload[field];
    if (v === undefined || v === null || v === '') problems.push(`${field}:missing`);
    else if (!ok(v)) problems.push(`${field}:invalid`);
  };
  const optional = (field: string, ok: (v: unknown) => boolean) => {
    const v = payload[field];
    if (v !== undefined && v !== null && !ok(v)) problems.push(`${field}:invalid`);
  };
  /** `primary` is required unless `fallback` (the new-contract field that fills it) is present. */
  const needEither = (primary: string, ok: (v: unknown) => boolean, fallback: string, okFallback: (v: unknown) => boolean) => {
    if (present(primary)) { if (!ok(payload[primary])) problems.push(`${primary}:invalid`); }
    else if (present(fallback)) { if (!okFallback(payload[fallback])) problems.push(`${fallback}:invalid`); }
    else problems.push(`${primary}:missing`);
  };
  const packSize = (v: unknown) => (typeof v === 'string' && v.length <= 50) || (typeof v === 'number' && Number.isFinite(v));
  const newFields = () => {
    optional('priority', isPriority);
    optional('order_refs', isOrderRefs);
    optional('sku', (v) => isNonEmptyString(v));
    optional('qty_kg', isPositiveQty);
    optional('lot_policy', isLotPolicy);
    optional('pack_size', packSize);
  };

  optional('origin', (v) => typeof v === 'string' && (REQUIREMENT_ORIGINS as readonly string[]).includes(v));
  const sales = isSalesRequest(payload);
  if (sales) {
    // A sales request names no order; an order reference on one would assert an order exists.
    if (present('order_ref')) problems.push('order_ref:invalid');
    if (present('order_refs')) problems.push('order_refs:invalid');
  }

  switch (type) {
    case 'ProductionRequirementCreated':
      if (sales) need('request_ref', (v) => isNonEmptyString(v, 100));
      else needEither('order_ref', (v) => isNonEmptyString(v, 100), 'order_refs', isOrderRefs);
      needEither('mapped_sku', (v) => isNonEmptyString(v), 'sku', (v) => isNonEmptyString(v));
      if (present('qty') || !present('qty_kg')) {
        need('qty', isPositiveQty);
        need('uom', (v) => isNonEmptyString(v, 20) && isConvertibleUnit(v)); // FLOOR-FIX-13
      }
      need('needed_by', isIsoInstant);
      newFields();
      break;
    case 'ProductionRequirementChanged':
      if (sales) optional('request_ref', (v) => isNonEmptyString(v, 100));
      optional('mapped_sku', (v) => isNonEmptyString(v));
      optional('qty', isPositiveQty);
      optional('uom', (v) => isNonEmptyString(v, 20) && isConvertibleUnit(v)); // FLOOR-FIX-13
      optional('needed_by', isIsoInstant);
      newFields();
      // PROM-9: `hold` present means "held" (an object) or "released" (null); absent means unchanged.
      if (Object.prototype.hasOwnProperty.call(payload, 'hold') && payload.hold !== null && !isRequirementHold(payload.hold)) {
        problems.push('hold:invalid');
      }
      break;
    case 'ProductionRequirementCancelled':
      if (sales) optional('request_ref', (v) => isNonEmptyString(v, 100));
      optional('reason', (v) => typeof v === 'string' && v.length <= 1000);
      break;
    case 'customer.return.authorised': { // C25f
      need('return_number', (v) => isNonEmptyString(v, 60) && /^[A-Za-z0-9][A-Za-z0-9-]{0,59}$/.test(v as string));
      optional('order_ref', (v) => typeof v === 'string' && v.length <= 100);
      optional('awb', (v) => typeof v === 'string' && v.length <= 80);
      optional('carrier', (v) => typeof v === 'string' && v.length <= 80);
      optional('authorised_at', isIsoInstant);
      const lines = payload.lines;
      if (!Array.isArray(lines) || lines.length === 0) problems.push('lines:missing');
      else if (lines.length > 200) problems.push('lines:invalid');
      else {
        const refs = new Set<string>();
        for (const l of lines as unknown[]) {
          const o = (typeof l === 'object' && l !== null ? l : {}) as Record<string, unknown>;
          if (!isNonEmptyString(o.line_ref, 100) || refs.has(o.line_ref as string)) problems.push('lines:invalid');
          else refs.add(o.line_ref as string);
          if (!isPositiveQty(o.qty)) problems.push('lines:invalid');
          if (!(isNonEmptyString(o.uom, 20) && isConvertibleUnit(o.uom))) problems.push('lines:invalid');
          if (o.sku !== undefined && o.sku !== null && !isNonEmptyString(o.sku, 100)) problems.push('lines:invalid');
          if (o.lot_ref !== undefined && o.lot_ref !== null && !isNonEmptyString(o.lot_ref, 100)) problems.push('lines:invalid');
        }
      }
      break;
    }
    case 'compliance.documents.available': { // COMPLIANCE-DOCS-IN
      need('document_number', (v) => typeof v === 'string' && /^[A-Z]{2,6}-[0-9]{4}-[0-9]{6}$/.test(v));
      need('kind', (v) => typeof v === 'string' && (COMPLIANCE_DOCUMENT_KINDS as readonly string[]).includes(v));
      need('version', (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100000);
      need('status', (v) => v === 'issued' || v === 'withdrawn');
      need('issued_at', isIsoInstant);
      need('sha256', (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v));
      optional('batch_number', (v) => isNonEmptyString(v, 100));
      optional('sku', (v) => isNonEmptyString(v, 100));
      optional('order_ref', (v) => isNonEmptyString(v, 100));
      // A link, never a file: https only, so a stored url can never be a script or a local path.
      optional('url', (v) => typeof v === 'string' && v.length <= 1000 && /^https:\/\/[^\s]+$/.test(v));
      const has = (k: string) => typeof payload[k] === 'string' && (payload[k] as string).trim() !== '';
      if (!has('batch_number') && !has('sku') && !has('order_ref')) problems.push('subject:missing');
      // A COA or a GC-MS report is about one batch; without the batch it cannot be matched to a consignment.
      if ((COMPLIANCE_BATCH_KINDS as readonly string[]).includes(String(payload.kind)) && !has('batch_number')) problems.push('batch_number:missing');
      break;
    }
    case 'staff.access.revoked': // REV-1
      need('staff_id', (v) => typeof v === 'string' && UUID_RE.test(v));
      need('email', (v) => typeof v === 'string' && v.length <= 150 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v));
      need('hold', (v) => v === 'suspended' || v === 'deactivated');
      need('revoked_at', isIsoInstant);
      break;
    case 'staff.attendance.changed': // FA-15, RAC OS attendanceChangedPayload
      need('staff_id', (v) => typeof v === 'string' && UUID_RE.test(v));
      need('date', (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)));
      need('status', (v) => typeof v === 'string' && (ATTENDANCE_STATUSES as readonly string[]).includes(v));
      need('at', isIsoInstant);
      break;
    case 'ProductionRequirementFulfilled':
      need('received_qty', isPositiveQty);
      need('uom', (v) => isNonEmptyString(v, 20));
      optional('receipt_ref', (v) => typeof v === 'string' && v.length <= 200);
      optional('order_ref', (v) => typeof v === 'string' && v.length <= 100);
      optional('received_at', isIsoInstant);
      break;
    default:
      // validateEnvelope has already refused a type outside INBOUND_FROM_ALEMBIC.
      break;
  }
  return [...new Set(problems)];
}

/* The machine-readable refusal vocabulary both sides of the bridge share
 * (docs/bridge/EVENT_CONTRACT.md, "DLQ / reconciliation"). `permanent: true`
 * tells the sender to park the event after this attempt; `permanent: false`
 * tells it to retry on backoff. */
export const BRIDGE_CODES = {
  badJson: 'BRIDGE_PERMANENT_BAD_JSON',
  invalidEnvelope: 'BRIDGE_PERMANENT_INVALID_ENVELOPE',
  unknownType: 'BRIDGE_PERMANENT_UNKNOWN_TYPE',
  invalidPayload: 'BRIDGE_PERMANENT_INVALID_PAYLOAD',
  unappliable: 'BRIDGE_PERMANENT_UNAPPLIABLE',
  transient: 'BRIDGE_TRANSIENT',
  signatureInvalid: 'BRIDGE_SIGNATURE_INVALID',
} as const;

/** SQLSTATE classes that mean "these VALUES are wrong" rather than "try again":
 *  22 data exception (bad date, numeric overflow, string too long), 23 integrity
 *  constraint violation. A serialization failure (40001), deadlock (40P01), a
 *  connection fault (08), or anything unrecognised is transient. */
export function isPermanentDbError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

/* ── Outbound delivery policy (RawProd -> ALEMBIC), the mirror of ALEMBIC's ──
 * @alembic/domain delivery-policy.ts: the same classification and the same
 * bound, so "parked" means the same thing on both sides of the channel. */
export const BRIDGE_MAX_DELIVERY_ATTEMPTS = 12;
export const BRIDGE_BACKOFF_CAP_SECONDS = 30 * 60;
const PERMANENT_STATUSES: ReadonlySet<number> = new Set([400, 404, 410, 413, 415, 422]);

export interface DeliveryFailure { readonly status?: number; readonly body?: unknown }
export interface FailureDecision {
  readonly failureClass: 'permanent' | 'transient';
  readonly park: 'permanent' | 'max_attempts' | null;
  readonly retryInSeconds: number | null;
}

const field = (body: unknown, key: string): unknown =>
  typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)[key] : undefined;

export function classifyDeliveryFailure(f: DeliveryFailure): 'permanent' | 'transient' {
  const said = field(f.body, 'permanent');
  if (said === true) return 'permanent';
  if (said === false) return 'transient';
  if (f.status === undefined) return 'transient';
  return PERMANENT_STATUSES.has(f.status) ? 'permanent' : 'transient';
}

export function decideFailedDelivery(
  f: DeliveryFailure, attemptsBefore: number, maxAttempts = BRIDGE_MAX_DELIVERY_ATTEMPTS,
): FailureDecision {
  const failureClass = classifyDeliveryFailure(f);
  const attempts = attemptsBefore + 1;
  if (failureClass === 'permanent') return { failureClass, park: 'permanent', retryInSeconds: null };
  if (attempts >= maxAttempts) return { failureClass, park: 'max_attempts', retryInSeconds: null };
  return { failureClass, park: null, retryInSeconds: Math.min(2 ** attempts, BRIDGE_BACKOFF_CAP_SECONDS) };
}

export function describeFailure(f: DeliveryFailure, networkMessage?: string): string {
  if (f.status === undefined) return `network: ${(networkMessage ?? 'unknown_error').slice(0, 200)}`;
  const code = field(f.body, 'code');
  const outcome = field(f.body, 'outcome');
  const tag = typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code
    : typeof outcome === 'string' && /^[a-z0-9_]{1,64}$/.test(outcome) ? outcome : null;
  return tag ? `http_${f.status}: ${tag}` : `http_${f.status}`;
}

/** Local lifecycle vocabulary RawProd tracks for a requirement it has accepted. A subset
 *  of ALEMBIC's — RawProd applies Created/Changed/Cancelled from ALEMBIC and its own
 *  internal production flow advances the rest (PLANNED..COMPLETE), which is out of this
 *  bridge slice's scope (see the lane report). */
export const LOCAL_STATUSES = [
  'CREATED', 'ACCEPTED', 'REJECTED_MAPPING', 'CANCELLED',
  // Terminal: ALEMBIC confirmed goods receipt (ProductionRequirementFulfilled applied).
  'COMPLETE',
] as const;
export type LocalStatus = (typeof LOCAL_STATUSES)[number];

export interface InboundDecisionInput {
  readonly alreadyRecorded: boolean;
  readonly incomingVersion: number;
  readonly lastAppliedVersion: number;
  readonly currentStatus: LocalStatus | null;
  readonly eventType: string;
}

/**
 * FIX-RP E259: how far ALEMBIC's `occurred_at` may sit from the factory's clock before it is a
 * discrepancy worth recording. The same 300 s window the signed bridge already allows a timestamp
 * (internal-bridge-signing.ts). Ordering never depends on it: an event applies by its
 * per-requirement `version` (decideInbound), so a wrong clock on either side cannot reorder state.
 * It is recorded so somebody fixes the clock before a time-bound rule (a need-by date, an expiry)
 * is judged on it.
 */
export const BRIDGE_CLOCK_SKEW_TOLERANCE_SECONDS = 300;

/** Seconds `occurredAt` is ahead of (+) or behind (-) `now`; null when it is within tolerance or unparseable. */
export function clockSkewSeconds(occurredAt: string, now: Date): number | null {
  const t = Date.parse(occurredAt);
  if (!Number.isFinite(t)) return null;
  const s = Math.round((t - now.getTime()) / 1000);
  return Math.abs(s) > BRIDGE_CLOCK_SKEW_TOLERANCE_SECONDS ? s : null;
}

export type InboundDecision =
  | { readonly action: 'duplicate' }
  | { readonly action: 'unknown_aggregate' }
  | { readonly action: 'park'; readonly parkedReason: 'out_of_order' }
  | { readonly action: 'apply' };

export function decideInbound(input: InboundDecisionInput): InboundDecision {
  if (input.alreadyRecorded) return { action: 'duplicate' };

  // ProductionRequirementCreated is the one event type allowed to arrive with no known
  // aggregate — it is what CREATES the aggregate. Everything else needs one to already
  // exist.
  if (input.currentStatus === null) {
    if (input.eventType === 'ProductionRequirementCreated' && input.incomingVersion === 1) {
      return { action: 'apply' };
    }
    return { action: 'unknown_aggregate' };
  }

  if (input.currentStatus === 'CANCELLED' && input.eventType !== 'ProductionRequirementCancelled') {
    return { action: 'park', parkedReason: 'out_of_order' };
  }

  // COMPLETE is terminal: nothing after the fulfilment applies, and nothing re-emits.
  if (input.currentStatus === 'COMPLETE') {
    return { action: 'park', parkedReason: 'out_of_order' };
  }

  if (input.incomingVersion !== input.lastAppliedVersion + 1) {
    return { action: 'park', parkedReason: 'out_of_order' };
  }

  return { action: 'apply' };
}

/** SKU existence check result — §24's mirror on RawProd's side: RawProd, not ALEMBIC,
 *  is the authority on whether `mapped_sku` names a real factory SKU. Pure function over
 *  a caller-supplied existence flag so the decision is testable without a database. */
export function decideAcceptance(skuExists: boolean): OutboundToAlembic {
  return skuExists ? 'ProductionRequirementAccepted' : 'ProductionRequirementRejectedMapping';
}
