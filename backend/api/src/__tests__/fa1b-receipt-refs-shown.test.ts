/**
 * FA-1b and NEW-RP-3 (gap-audit review-full.md): what came with a delivery, and why something did not,
 * is shown wherever the receipt or the raw lot is looked at.
 *
 * Before: FA-1 made the receiving kiosk capture the supplier's lot number and the CoA reference, or the
 * words for why there was none, and stored them on `inventory.receiving_audit_line`. Nothing read the
 * words back, and receiving history listed only decision and quantities: QC or purchase answering a
 * supplier recall could not see the supplier lot or CoA there, and nobody could see that a CoA was owed.
 *
 * Now: receiving history lines carry the four fields; the lot scan and the raw-lot recall trace carry
 * the supplier lot, the CoA reference and the "not given" reasons, read from the receipt, never invented.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ensureSchema, testClient, inventoryDb, principal, closeTestClient } from '../../../test-support/db.js';
import { GateService } from '../../../cluster-inventory/src/gate/gate.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { ReceivingService } from '../prodfloor/receiving.service.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';

const sql = () => testClient();
let gate: GateService, recv: ReceivingService, lots: LotTraceService, codes: FloorCodeService;
let kg: string;
const BUYER = '00000000-0000-7000-8000-0000000000d1';
const KG = 1_000_000;
const OK = { countWeight: { ok: true }, sealIntact: { ok: true }, labelMatches: { ok: true }, coaPresent: { ok: true }, expiryOk: { ok: true }, noDamage: { ok: true } };
const NO_COA = { ...OK, coaPresent: { ok: false, reason: 'No CoA with the drum; vendor to mail it' } };
const receiver = principal({ userId: '00000000-0000-7000-8000-0000000000d9', roles: ['receiving'] });

before(async () => {
  await ensureSchema();
  const s = sql();
  kg = String((await s`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                       on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
  gate = new GateService(inventoryDb());
  recv = new ReceivingService(s, new PolicyService(s));
  codes = new FloorCodeService(s);
  lots = new LotTraceService(s, codes);
});
after(async () => { await closeTestClient(); });

async function po(n: number) {
  const s = sql();
  const poId = randomUUID(), vendor = randomUUID();
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status, created_by) values (${poId}, ${'PO-' + poId.slice(0, 6)}, ${vendor}, 'ISSUED', ${BUYER})`;
  const items: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID(); items.push(id);
    await s`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, rate, amount, status)
            values (${id}, ${poId}, ${randomUUID()}, 10, ${kg}, 100, 1000, 'ACTIVE')`;
  }
  return { poId, vendor, items };
}
const truck = async (poId: string, vendor: string) =>
  (await gate.createGateEntry({ purchaseOrderId: poId, vendorId: vendor, documents: [] } as never, principal({ userId: BUYER }))).gateEntry;

async function delivered() {
  const p = await po(2);
  const r = await recv.submit({ gateEntryId: (await truck(p.poId, p.vendor)).gateEntryId, lines: [
    { poItemId: p.items[0], receivedBase: 10 * KG, checks: OK, supplierLotRef: 'SUP-77', certificateRef: 'COA-2026-118' },
    { poItemId: p.items[1], receivedBase: 10 * KG, checks: NO_COA, supplierLotRefNotGiven: 'Drum label has no lot number' },
  ] }, receiver);
  const rm = await sql()`select b.rm_batch_id::text as id, gi.purchase_order_item_id::text as po_item
                           from inventory.rm_batch_master b join inventory.grn_items gi on gi.grn_item_id = b.grn_item_id
                          where gi.grn_id = ${r.grnId as string}`;
  const lotOf = (poItem: string) => rm.find((x) => x.po_item === poItem)!.id as string;
  return { p, r, withRefs: lotOf(p.items[0]!), without: lotOf(p.items[1]!) };
}

test('receiving history: each line shows the supplier lot and CoA reference, or why none was given', async () => {
  const { p } = await delivered();
  const page = await recv.listAudits({ purchaseOrderId: p.poId });
  assert.equal(page.items.length, 1);
  const lines = (page.items[0] as unknown as { lines: Array<Record<string, unknown>> }).lines;
  const byItem = new Map(lines.map((l) => [l.poItemId, l]));
  assert.deepEqual(
    [byItem.get(p.items[0])!.supplierLotRef, byItem.get(p.items[0])!.supplierLotRefAbsentReason, byItem.get(p.items[0])!.certificateRef, byItem.get(p.items[0])!.certificateRefAbsentReason],
    ['SUP-77', null, 'COA-2026-118', null]);
  assert.deepEqual(
    [byItem.get(p.items[1])!.supplierLotRef, byItem.get(p.items[1])!.supplierLotRefAbsentReason, byItem.get(p.items[1])!.certificateRef, byItem.get(p.items[1])!.certificateRefAbsentReason],
    [null, 'Drum label has no lot number', null, 'No CoA with the drum; vendor to mail it']);
});

test('raw-lot recall trace: the lot names its supplier lot and CoA, or the reason each is missing', async () => {
  const { withRefs, without } = await delivered();
  const a = await lots.recall(withRefs);
  assert.equal(a.lot.supplierLotRef, 'SUP-77');
  assert.equal(a.lot.certificateRef, 'COA-2026-118');
  assert.equal(a.lot.supplierLotRefAbsentReason, null);
  assert.equal(a.lot.certificateRefAbsentReason, null);
  assert.ok(a.lot.grnNumber, 'and the GRN it came in on');
  const b = await lots.recall(without);
  assert.equal(b.lot.supplierLotRef, null);
  assert.equal(b.lot.supplierLotRefAbsentReason, 'Drum label has no lot number');
  assert.equal(b.lot.certificateRef, null);
  assert.equal(b.lot.certificateRefAbsentReason, 'No CoA with the drum; vendor to mail it');
});

test('lot scan: a lot with no CoA says why, from the receipt', async () => {
  const { without } = await delivered();
  const s = sql();
  const ib = randomUUID();
  await s`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, quantity_on_hand, status) values (${ib}, ${without}, 5, 'ACTIVE')`;
  const barcode = await codes.lotBarcode(ib, principal());
  const out = await codes.resolve(barcode, principal()) as Record<string, unknown>;
  assert.equal(out.supplierLot, null);
  assert.equal(out.supplierLotAbsentReason, 'Drum label has no lot number');
  assert.equal(out.supplierCoa, null);
  assert.equal(out.supplierCoaAbsentReason, 'No CoA with the drum; vendor to mail it');
});

test('the screens read the new fields: receiving history card, recall card, lot scan', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const floorb = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(floorb, /\/v1\/prodfloor\/receiving\/audits\?purchaseOrderId=/, 'the PO view loads its receiving history');
  assert.match(floorb, /certificateRefAbsentReason/);
  assert.match(floorb, /d\.lot\.supplierLotRefAbsentReason/, 'the recall card shows the supplier lot or why not');
  const floor = readFileSync(join(root, 'web/ws-floor.js'), 'utf8');
  assert.match(floor, /x\.supplierCoaAbsentReason/);
});

/* NEW-RP-2: receiving history returned the newest 200 receipts and `nextCursor: null`, so older GRNs and
 * their decisions vanished from the screen. Now a real keyset page, oldest pages reachable. */
test('NEW-RP-2: receiving history pages by cursor, newest first, with no row lost or repeated', async () => {
  const p = await po(1);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await recv.submit({ gateEntryId: (await truck(p.poId, p.vendor)).gateEntryId, lines: [
      { poItemId: p.items[0], receivedBase: 1 * KG, checks: OK, supplierLotRef: 'SUP-' + i, certificateRef: 'COA-' + i },
    ] }, receiver);
    ids.push(r.receivingAuditId as string);
  }
  const one = await recv.listAudits({ purchaseOrderId: p.poId, limit: 2 });
  assert.equal(one.items.length, 2);
  assert.ok(one.nextCursor, 'a full page says there is more');
  const two = await recv.listAudits({ purchaseOrderId: p.poId, limit: 2, cursor: one.nextCursor! });
  assert.equal(two.items.length, 1);
  assert.equal(two.nextCursor, null, 'the last page says so');
  const seen = [...one.items, ...two.items].map((a) => (a as { receivingAuditId: string }).receivingAuditId);
  assert.deepEqual(seen, [...ids].reverse(), 'newest first, each delivery once');
  await assert.rejects(() => recv.listAudits({ cursor: 'not-a-cursor' }), /cursor/i);
});

test('NEW-RP-2: a date window narrows the history', async () => {
  const p = await po(1);
  await recv.submit({ gateEntryId: (await truck(p.poId, p.vendor)).gateEntryId, lines: [
    { poItemId: p.items[0], receivedBase: 1 * KG, checks: OK, supplierLotRef: 'SUP-D', certificateRef: 'COA-D' },
  ] }, receiver);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await recv.listAudits({ purchaseOrderId: p.poId, from: today })).items.length, 1);
  assert.equal((await recv.listAudits({ purchaseOrderId: p.poId, from: '2099-01-01' })).items.length, 0);
  assert.equal((await recv.listAudits({ purchaseOrderId: p.poId, to: '2000-01-01' })).items.length, 0);
  await assert.rejects(() => recv.listAudits({ from: '19-12-2026' }), /date/i);
});

test('NEW-RP-2: the PO view offers older deliveries from the page cursor', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const floorb = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(floorb, /Show older deliveries/);
  assert.match(floorb, /&cursor=' \+ encodeURIComponent\(/);
});
