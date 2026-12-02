/**
 * Test_Cases rows E073, E074, E076, E023 and P26 (procurement and material shortage), against real
 * Postgres. Each title starts with the row it proves.
 *
 *   E073  the shortfall is worked out against the order's resolved (approved-formula) lines and the
 *         lots actually on hand, net of what other orders hold.
 *   E074  supply already on order (an open PO line not yet received, or a PR not yet ordered) is
 *         counted, so a second order is not raised for it; supply earmarked for ANOTHER production
 *         order is not counted, because it is already spoken for.
 *   E076  the shortfall becomes a requirement, a DRAFT purchase request and a DRAFT RFQ; the PO is
 *         a human step (never auto-issued).
 *   E023  the shortage names its dependencies: the requirement points at the production order, the
 *         PR at the requirement, the RFQ at the PR and the vendor that can supply it.
 *   P26   the reorder plan gives the quantity to order (net of supply on order, rounded up to the
 *         vendor's minimum), the vendor, its lead time and when to order.
 *
 * No material name, formula or share is written anywhere: materials are fresh uuids.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';
import { MaterialShortageService } from '../automation/material-shortage.service.js';
import { PlanningService } from '../planning/planning.service.js';

const sql = () => testClient();
let shortage: MaterialShortageService;
let kg: string;

before(async () => {
  await ensureSchema();
  shortage = new MaterialShortageService(testClient() as never);
  kg = String((await sql()`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                     on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
});
after(async () => { await closeTestClient(); });

const applyOne = (id: string) => (shortage as unknown as { applyOne(id: string): Promise<void> }).applyOne(id);

async function order(lines: Array<{ materialId: string; qty: number }>): Promise<string> {
  const id = randomUUID();
  await sql()`insert into production.production_order (production_order_id, order_qty, status) values (${id}, 100, 'PLANNING')`;
  for (const l of lines) {
    await sql()`insert into production.production_order_ingredients (production_order_id, material_id, required_qty, uom_id, issued_qty, status)
      values (${id}, ${l.materialId}, ${l.qty}, ${kg}, false, 'PENDING')`;
  }
  return id;
}
async function onHand(materialId: string, qty: number) {
  await sql()`insert into inventory.inventory_batch (rm_batch_id, material_id, quantity_on_hand, uom_id, status) values (${randomUUID()}, ${materialId}, ${qty}, ${kg}, 'ACTIVE')`;
}
/** An open PO line for the material; `forOrder` earmarks it (through its PR's requirement) for a production order. */
async function openPoLine(materialId: string, qty: number, opts: { status?: string; forOrder?: string; receivedAccepted?: number } = {}) {
  let prId: string | null = null;
  if (opts.forOrder) {
    const reqId = randomUUID();
    prId = randomUUID();
    await sql()`insert into procurement.stock_requirement (stock_requirement_id, material_id, required_qty, uom_id, requirement_source, status)
      values (${reqId}, ${materialId}, ${qty}, ${kg}, ${'PRODUCTION_ORDER:' + opts.forOrder}, 'OPEN')`;
    await sql()`insert into procurement.purchase_request (purchase_request_id, pr_number, stock_requirement_id, status)
      values (${prId}, ${'PR-T-' + prId.slice(0, 8)}, ${reqId}, 'APPROVED')`;
  }
  const poId = randomUUID(), itemId = randomUUID();
  await sql()`insert into procurement.purchase_order (purchase_order_id, po_number, purchase_request_id, status)
    values (${poId}, ${'PO-T-' + poId.slice(0, 8)}, ${prId}, ${opts.status ?? 'ISSUED'})`;
  await sql()`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, status)
    values (${itemId}, ${poId}, ${materialId}, ${qty}, ${kg}, 'ACTIVE')`;
  if (opts.receivedAccepted) {
    const grnId = randomUUID();
    await sql()`insert into inventory.grn_master (grn_id, grn_number, purchase_order_id, status) values (${grnId}, ${'GRN-T-' + grnId.slice(0, 8)}, ${poId}, 'RECEIVED')`;
    await sql()`insert into inventory.grn_items (grn_id, purchase_order_item_id, material_id, received_qty, accepted_qty, uom_id, status)
      values (${grnId}, ${itemId}, ${materialId}, ${opts.receivedAccepted}, ${opts.receivedAccepted}, ${kg}, 'ACTIVE')`;
  }
  return poId;
}
async function requirementsFor(orderId: string) {
  return sql()`select stock_requirement_id::text as id, material_id::text as m, required_qty::float8 as q
                 from procurement.stock_requirement where requirement_source = ${'PRODUCTION_ORDER:' + orderId}`;
}

test('E073: the shortfall is the resolved line less the unreserved lots on hand, in the line\'s unit', async () => {
  const m = randomUUID();
  await onHand(m, 30);
  // another order already holds 10 of the 30 on hand
  const other = await order([{ materialId: m, qty: 10 }]);
  const lot = (await sql()`select inventory_batch_id from inventory.inventory_batch where material_id = ${m} limit 1`)[0]!.inventory_batch_id;
  await sql()`insert into inventory.stock_reservation (inventory_batch_id, reserved_qty, uom_id, reserved_for_document_id) values (${lot}, 10, ${kg}, ${other})`;
  const o = await order([{ materialId: m, qty: 50 }]);
  await applyOne(o);
  const reqs = await requirementsFor(o);
  assert.deepEqual(reqs.map((r) => [r.m, r.q]), [[m, 30]], '50 needed, 30 on hand, 10 of it held: 30 short');
});

test('E074: an open PO already on its way is counted; nothing is ordered twice', async () => {
  const m = randomUUID();
  await onHand(m, 20);
  await openPoLine(m, 100); // issued, nothing received yet
  const o = await order([{ materialId: m, qty: 80 }]);
  await applyOne(o);
  assert.equal((await requirementsFor(o)).length, 0, '20 on hand + 100 on order covers 80: no new requirement, no new PR');
  const prs = await sql()`select count(*)::int c from procurement.purchase_request_items where material_id = ${m}`;
  assert.equal(prs[0]!.c, 0);
});

test('E074: only the unreceived balance of a part-received PO counts, and only the shortfall beyond it is raised', async () => {
  const m = randomUUID();
  // 100 ordered, 60 already received and accepted (so they are on hand), 40 still to come
  await openPoLine(m, 100, { status: 'PARTIALLY_RECEIVED', receivedAccepted: 60 });
  await onHand(m, 60);
  const o = await order([{ materialId: m, qty: 150 }]);
  await applyOne(o);
  assert.deepEqual((await requirementsFor(o)).map((r) => r.q), [50], '150 - 60 on hand - 40 still on order = 50');
});

test('E074: supply earmarked for another production order is not counted for this one', async () => {
  const m = randomUUID();
  const first = randomUUID();
  await openPoLine(m, 100, { forOrder: first });
  const o = await order([{ materialId: m, qty: 40 }]);
  await applyOne(o);
  assert.deepEqual((await requirementsFor(o)).map((r) => r.q), [40], 'the 100 on order belong to another order');
});

test('E074: a cancelled or amended PO is not supply', async () => {
  const m = randomUUID();
  await openPoLine(m, 100, { status: 'CANCELLED' });
  await openPoLine(m, 100, { status: 'AMENDED' });
  const o = await order([{ materialId: m, qty: 40 }]);
  await applyOne(o);
  assert.deepEqual((await requirementsFor(o)).map((r) => r.q), [40]);
});

test('E076: the shortfall is prepared as a requirement, a DRAFT PR and a DRAFT RFQ; no PO is raised', async () => {
  const m = randomUUID();
  const o = await order([{ materialId: m, qty: 25 }]);
  await applyOne(o);
  const pr = await sql()`select pr.status, i.required_qty::float8 q from procurement.purchase_request_items i
                           join procurement.purchase_request pr on pr.purchase_request_id = i.purchase_request_id where i.material_id = ${m}`;
  assert.deepEqual(pr.map((r) => [r.status, r.q]), [['DRAFT', 25]]);
  const rfq = await sql()`select r.status from procurement.rfq_items i join procurement.rfq_master r on r.rfq_id = i.rfq_id where i.material_id = ${m}`;
  assert.deepEqual(rfq.map((r) => r.status), ['DRAFT']);
  const po = await sql()`select count(*)::int c from procurement.purchase_order_items where material_id = ${m}`;
  assert.equal(po[0]!.c, 0, 'a PO is a person\'s decision');
});

test('E023: a shortage carries its procurement and production dependencies: order -> requirement -> PR -> RFQ -> vendor', async () => {
  const m = randomUUID(), vendor = randomUUID();
  await sql()`insert into procurement.vendor_details (vendor_id, vendor_name, status) values (${vendor}, 'E023 vendor', 'ACTIVE')`;
  await sql()`insert into procurement.vendor_rm_mapping (vendor_id, material_id, is_preferred, lead_time_days, status) values (${vendor}, ${m}, true, 9, 'ACTIVE')`;
  const o = await order([{ materialId: m, qty: 12 }]);
  await applyOne(o);
  const chain = await sql()`
    select sr.requirement_source as src, pr.status as pr_status, r.status as rfq_status, vm.vendor_id::text as vendor
      from procurement.stock_requirement sr
      join procurement.purchase_request pr on pr.stock_requirement_id = sr.stock_requirement_id
      join procurement.rfq_master r on r.purchase_request_id = pr.purchase_request_id
      left join procurement.rfq_vendor_mappings vm on vm.rfq_id = r.rfq_id
     where sr.material_id = ${m}`;
  assert.deepEqual(chain.map((c) => [c.src, c.pr_status, c.rfq_status, c.vendor]), [[`PRODUCTION_ORDER:${o}`, 'DRAFT', 'DRAFT', vendor]]);
  const log = await sql()`select decision, reason from automation.decision_log where dedupe_key = ${o}`;
  assert.equal(log[0]!.decision, 'FIRED');
  assert.match(String(log[0]!.reason), /1 material\(s\) short/);
});

async function reorderMaterial(level: number, opts: { moq?: number; lead?: number } = {}) {
  const m = randomUUID(), vendor = randomUUID();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, reorder_level, uom_id, status)
    values (${m}, ${'P26-' + m.slice(0, 6)}, 'Reorder test', ${level}, ${kg}, 'ACTIVE')`;
  await sql()`insert into procurement.vendor_details (vendor_id, vendor_name, status) values (${vendor}, 'P26 vendor', 'ACTIVE')`;
  await sql()`insert into procurement.vendor_rm_mapping (vendor_id, material_id, is_preferred, lead_time_days, min_order_qty, status)
    values (${vendor}, ${m}, true, ${opts.lead ?? null}, ${opts.moq ?? null}, 'ACTIVE')`;
  return { m, vendor };
}
const suggestion = async (m: string) =>
  (await new PlanningService(sql() as never).reorderSuggestions(500)).items.find((x) => x.materialId === m)! as unknown as Record<string, unknown>;

test('P26: the reorder quantity is the shortage less what is already on order, with the vendor, its lead time and the order-by date', async () => {
  const { m, vendor } = await reorderMaterial(100, { moq: 25, lead: 7 });
  await onHand(m, 30);
  await openPoLine(m, 20);
  const r = await suggestion(m);
  const [dates] = await sql()`select current_date::text as today, (current_date + 7)::text as due`;
  const { today, due } = dates as { today: string; due: string };
  assert.deepEqual(
    [r.shortage, r.onOrder, r.toOrder, r.suggestedVendorId, r.leadTimeDays, r.orderBy, r.expectedBy],
    [70, 20, 50, vendor, 7, today, due],
    'level 100 - 30 on hand = 70 short; 20 coming; order 50 today, here in 7 days',
  );
});

test('P26: a reorder quantity under the vendor minimum is raised to the minimum; one fully covered by supply on order is zero with no order-by date', async () => {
  const a = await reorderMaterial(100, { moq: 25, lead: 3 });
  await onHand(a.m, 90);
  const ra = await suggestion(a.m);
  assert.deepEqual([ra.shortage, ra.toOrder], [10, 25]);

  const b = await reorderMaterial(100, { moq: 25, lead: 3 });
  await onHand(b.m, 50);
  await openPoLine(b.m, 60);
  const rb = await suggestion(b.m);
  assert.deepEqual([rb.shortage, rb.onOrder, rb.toOrder, rb.orderBy], [50, 60, 0, null]);
});

test('P26: with no lead time on file there is no expected date, never a guessed one', async () => {
  const { m } = await reorderMaterial(10);
  const r = await suggestion(m);
  assert.deepEqual([r.toOrder, r.leadTimeDays, r.expectedBy], [10, null, null]);
});
