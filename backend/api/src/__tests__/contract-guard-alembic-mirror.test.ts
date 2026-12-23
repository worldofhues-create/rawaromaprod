/**
 * FLOOR-FIX-12 (Alembic doc 17 §5.5) — the mirror of ALEMBIC's CONTRACT-GUARD-1. Every RawProd bridge
 * test checked RawProd against RawProd, so both halves could drift from ALEMBIC together and stay
 * green. ALEMBIC's lists are PINNED here, copied by hand from
 *   worldofhues-create/alembic origin/lane/contract-guard @ 78aa0ab4 (2026-11-10):
 *   packages/domain/src/bridge/envelope.ts      OUTBOUND_EVENT_TYPES, INBOUND_EVENT_TYPES
 *   packages/domain/src/copilot/rawprod-facts.ts RAWPROD_FACT_KINDS
 *   packages/domain/src/fulfil/contract.ts       the requirement `uom` it emits ("mg")
 *   packages/domain/test/contract-guard-rawprod.test.ts  RP_UOMS (what ALEMBIC believes we convert)
 * When ALEMBIC changes one, update this file in the same release, citing the new commit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { INBOUND_FROM_ALEMBIC, OUTBOUND_TO_ALEMBIC } from '../bridge/contract.js';
import { FACT_KINDS } from '../facts/facts.contract.js';
import { convertQty } from '../bridge/quantity.js';

const ALEMBIC_OUTBOUND_EVENT_TYPES = [
  'ProductionRequirementCreated', 'ProductionRequirementChanged', 'ProductionRequirementCancelled', 'ProductionRequirementFulfilled',
  // C25f, COMPLIANCE-DOCS-IN: alembic lane c20b-docs @ 38b57545c packages/domain/src/bridge/envelope.ts OUTBOUND_EVENT_TYPES
  // (returnAuthorisedPayload, documentsAvailablePayload; its contract-guard-rawprod.test.ts ports our validators).
  // Not yet on ALEMBIC's release branch: until it is, nothing arrives and nothing changes here.
  'customer.return.authorised', 'compliance.documents.available',
  // REV-1 (+MAS-2): alembic lane/p0-bridge packages/domain/src/bridge/envelope.ts OUTBOUND_EVENT_TYPES, migration 1972.
  'staff.access.revoked',
  // FA-15: alembic lane/p1-f @ 0aa9a861e packages/domain/src/bridge/envelope.ts OUTBOUND_EVENT_TYPES (attendanceChangedPayload).
  // RAC OS queues it only with ALEMBIC_BRIDGE_SEND_ATTENDANCE=1 until it leaves OUTBOUND_AWAITING_RAWPROD there.
  'staff.attendance.changed',
];
/* Receive-first, the inbound mirror of the "ALEMBIC accepts first, then RawProd sends" rule below: a type
 * RawProd ACCEPTS before ALEMBIC sends it changes nothing (nothing arrives), and lets ALEMBIC ship its sender
 * without waiting for a RawProd release. Each is pinned here with its reason; the test fails if one is
 * missing from INBOUND_FROM_ALEMBIC, and fails again the day ALEMBIC's list gains it, so the note is moved
 * up into ALEMBIC_OUTBOUND_EVENT_TYPES with the commit that sends it, never left to go stale. */
const RAWPROD_ACCEPTS_AHEAD_OF_ALEMBIC: string[] = [
  // Empty: C25f and COMPLIANCE-DOCS-IN were accepted here first and are now sent (see ALEMBIC_OUTBOUND_EVENT_TYPES).
];
const ALEMBIC_INBOUND_EVENT_TYPES = [
  'ProductionRequirementAccepted', 'ProductionRequirementRejectedMapping', 'ProductionScheduled', 'ProductionStarted',
  'QcStatusChanged', 'PackagingStarted', 'FgBatchAvailable', 'AtpAllocationGranted', 'DispatchReady', 'Dispatched',
  'ProductionRequirementCancelledAck', 'ProductionRequirementCompleted',
  'qc.batch.released', 'compliance.certificate.calculated', 'fg.batch.received',
  // PROM-2: alembic lane/prom packages/domain/src/bridge/envelope.ts (ALEMBIC accepts first, then RawProd sends).
  'batch.rest.recorded',
  // PROM-3: alembic lane/prom 87390015 packages/domain/src/bridge/envelope.ts.
  'qc.reference.established',
  // PROM-5: alembic lane/prom packages/domain/src/bridge/envelope.ts.
  'product.continuity.current',
  'product.material.changed',
  // PROM-6: alembic lane/prom 5142a7df packages/domain/src/bridge/envelope.ts.
  'factory.rules.state', 'batch.rest.started',
  'procurement.vendor.upserted', 'procurement.po.issued', 'procurement.po.amended', 'procurement.po.cancelled', 'inventory.grn.created',
  'SalesOrderManualContinuityCreated', 'SalesOrderManualContinuityConfirmed', 'SalesOrderManualContinuityItemAdded',
  // IMPORT-RP-COST (LD-156, 2026-11-13): NOT copied from an ALEMBIC commit. The lead gave both sides the
  // same contract text and ALEMBIC's receiver is being built against it on its own lane; when that lane
  // lands, replace this note with its commit. Until ALEMBIC accepts the type a fact waits parked in
  // bridge.outbox and is replayed under the same event id, so RawProd must not go live with this first.
  'material.cost.recorded',
  // QA-D-852 (E080): alembic st8/fix-rp-2 @ 6b063ebf8 packages/domain/src/bridge/envelope.ts INBOUND_EVENT_TYPES
  // (migration 1680). Not yet on ALEMBIC's release branch: until it is, a sent fact parks there and is re-sent.
  'procurement.po.delivery_date_changed',
  // E211 (QA-D-806): alembic st8/fix-rp-3 @ 171a63476 packages/domain/src/bridge/envelope.ts INBOUND_EVENT_TYPES
  // (migration 1721). Not yet on ALEMBIC's release branch: until it is, a sent fact parks there and is re-sent.
  'production.batch.issued',
  // FACTORY-DOCS: alembic st4/docs-auto @ 1ac64c85a packages/domain/src/bridge/envelope.ts:46 (handleGcmsFact,
  // apps/api/src/compliance/gcms.ts). Not yet on ALEMBIC's release branch: until it is, a sent fact parks here.
  'qc.gcms.attached',
  // FA-2: alembic lane/p0-bridge @ 9fb3419c5 packages/domain/src/bridge/envelope.ts INBOUND_EVENT_TYPES
  // (handleLotHoldFact, migration 1971). Not yet on ALEMBIC's release branch: until it is, a sent hold parks there.
  'fg.lot.held', 'fg.lot.hold_released',
  // BR-2: alembic lane/p0-bridge @ 9552e787b envelope.ts INBOUND_EVENT_TYPES (handleFactoryRecall). Not yet on
  // ALEMBIC's release branch: until it is, a sent recall parks there and is re-sent.
  'fg.lot.recall.started',
  // BR-3, BR-4, BR-5: alembic lane/p1-f @ 2b3797613 packages/domain/src/bridge/envelope.ts INBOUND_EVENT_TYPES
  // (requirement-signals.ts, payable-adjustments.ts; migrations 1990, 1991). NOT DEPLOYED on RAC OS yet: RawProd
  // queues them only when RAWPROD_BRIDGE_SEND turns them on (backend-kernel events/bridge-gate.ts).
  'ProductionRequirementBlocked', 'ProductionRequirementUnblocked', 'ProductionEtaChanged',
  'procurement.debit_note.raised', 'procurement.vendor_credit.qc_rejected',
  // FOUR-STATIONS: alembic lane/four-stations packages/domain/src/bridge/envelope.ts INBOUND_EVENT_TYPES (migration 2300).
  // NOT DEPLOYED on RAC OS yet: gated with the five above.
  'production.station.reached',
];
const ALEMBIC_RAWPROD_FACT_KINDS = [
  'production_requirement_status', 'material_availability', 'po_status', 'grn_status', 'qc_status', 'fg_atp', 'dispatch_status',
  'production_blockers', 'po_late', 'factory_status', 'batch_quarantine',
  // FIX-RP (Test_Cases E231, E024, E232): alembic st8/fix-rp-bridge @ 5b2b6d7e9
  // packages/domain/src/copilot/rawprod-facts.ts RAWPROD_FACT_KINDS. Not yet on ALEMBIC's release
  // branch: until it is, production ALEMBIC simply never asks for them.
  'manufacture_next', 'ready_date', 'supplier_performance',
];
const ALEMBIC_EMITTED_UOMS = ['mg'];
const ALEMBIC_BELIEVED_RP_UOMS = ['mg', 'g', 'kg', 't', 'ml', 'l', 'pcs', 'nos', 'ea'];

const sorted = (a: readonly string[]) => [...a].sort();

test('every type RawProd sends that RAC OS production does not accept yet is gated, and off by default', async () => {
  const { BRIDGE_TYPES_AWAITING_RAC_OS, bridgeSendOn } = await import('@core/backend-kernel');
  for (const t of BRIDGE_TYPES_AWAITING_RAC_OS) {
    assert.ok((OUTBOUND_TO_ALEMBIC as readonly string[]).includes(t), `${t} is gated but not an outbound type`);
    assert.equal(bridgeSendOn(t, {}), false, `${t} must be off with no setting`);
  }
});

test('what ALEMBIC sends is exactly what RawProd accepts, plus the pinned receive-first types', () => {
  assert.deepEqual(sorted(INBOUND_FROM_ALEMBIC), sorted([...ALEMBIC_OUTBOUND_EVENT_TYPES, ...RAWPROD_ACCEPTS_AHEAD_OF_ALEMBIC]));
  assert.deepEqual(RAWPROD_ACCEPTS_AHEAD_OF_ALEMBIC.filter((t) => ALEMBIC_OUTBOUND_EVENT_TYPES.includes(t)), [],
    'ALEMBIC now sends it: move it into ALEMBIC_OUTBOUND_EVENT_TYPES with that commit');
});

test('every event RawProd sends is one ALEMBIC accepts (an unknown type is parked there forever)', () => {
  const unknown = OUTBOUND_TO_ALEMBIC.filter((t) => !ALEMBIC_INBOUND_EVENT_TYPES.includes(t));
  assert.deepEqual(unknown, []);
});

test('the fact kinds ALEMBIC asks for are exactly the ones RawProd answers', () => {
  assert.deepEqual(sorted(FACT_KINDS), sorted(ALEMBIC_RAWPROD_FACT_KINDS));
});

test('every unit ALEMBIC emits converts here, and ALEMBIC\'s copy of our unit list is still true', () => {
  for (const u of ALEMBIC_EMITTED_UOMS) assert.notEqual(convertQty(1, u, 'kg'), null, `${u} does not convert to kg`);
  for (const u of ALEMBIC_BELIEVED_RP_UOMS) assert.equal(convertQty(1, u, u), 1);
  const dims: Record<string, string> = { mg: 'kg', g: 'kg', kg: 'mg', t: 'kg', ml: 'l', l: 'ml', pcs: 'ea', nos: 'ea', ea: 'pcs' };
  for (const u of ALEMBIC_BELIEVED_RP_UOMS) assert.notEqual(convertQty(1, u, dims[u]!), null, `${u} is in ALEMBIC's list but does not convert here`);
  assert.equal(convertQty(1, 'unit', 'kg'), null, 'RAC\'s `unit` is not convertible: see the unit-refusal test');
});
