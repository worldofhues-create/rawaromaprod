/**
 * Test_Cases rows E077-E083 (approval, escalation, sending the PO, a supplier date change, goods
 * arriving, a quantity mismatch, a new lot), against real Postgres. Each title starts with its row.
 * Mail goes through a fake transport that records what would have been sent: the real provider
 * (Resend, behind EmailTransport) is the part these tests cannot reach.
 */
import { test, before, after } from 'node:test';
import { OUTBOUND_TO_ALEMBIC } from '../bridge/contract.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { ensureSchema, testClient, procurementDb, inventoryDb, principal, closeTestClient } from '../../../test-support/db.js';
import { PoService } from '../../../cluster-procurement/src/po/po.service.js';
import { GateService } from '../../../cluster-inventory/src/gate/gate.service.js';
import { GrnService } from '../../../cluster-inventory/src/grn/grn.service.js';
import { EmailNotifierService } from '../notify/email-notifier.service.js';
import type { EmailTransport } from '../notify/email-transport.service.js';
import { AutomationAlertsService } from '../automation/alerts.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { ReceivingService } from '../prodfloor/receiving.service.js';
import { QuarantineIntakeService } from '../automation/quarantine-intake.service.js';

const sql = () => testClient();
let pos: PoService;
let kg: string;
const sent: Array<{ to: string[]; subject: string; body: string }> = [];
const transport = { send: async (to: string[], subject: string, body: string) => { sent.push({ to, subject, body }); return { status: 'LOGGED' as const }; } } as unknown as EmailTransport;
let notifier: EmailNotifierService;
const KG = 1_000_000;
const OK = { countWeight: { ok: true }, sealIntact: { ok: true }, labelMatches: { ok: true }, coaPresent: { ok: true }, expiryOk: { ok: true }, noDamage: { ok: true } };
const synth = (s: string) => { const h = createHash('md5').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };

before(async () => {
  await ensureSchema();
  pos = new PoService(procurementDb());
  notifier = new EmailNotifierService(sql(), transport);
  (notifier as unknown as { logger: unknown }).logger = { log() {}, warn() {}, error() {} };
  kg = String((await sql()`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                     on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
});
after(async () => { await closeTestClient(); });

async function user(opts: { org?: string; role?: string; perm?: string; active?: boolean; email?: string } = {}) {
  const id = randomUUID();
  await sql()`insert into iam.user_master (user_id, organization_id, user_name, email, is_active, status)
              values (${id}, ${opts.org ?? null}, ${'u-' + id.slice(0, 6)}, ${opts.email ?? id + '@rawaroma.local'}, ${opts.active ?? true}, ${opts.active === false ? 'SUSPENDED' : 'ACTIVE'})`;
  if (opts.role) {
    const [role] = await sql()`insert into iam.role_master (role_code, status) values (${opts.role}, 'ACTIVE')
                               on conflict (role_code) do update set status = 'ACTIVE' returning role_id`;
    await sql()`insert into iam.user_role_mapping (user_id, role_id, status) values (${id}, ${role!.role_id}, 'ACTIVE')`;
    if (opts.perm) {
      const [perm] = await sql()`insert into iam.permission_master (permission_code, status) values (${opts.perm}, 'ACTIVE')
                                 on conflict (permission_code) do update set status = 'ACTIVE' returning permission_id`;
      await sql()`insert into iam.role_permission_mapping (role_id, permission_id, status) values (${role!.role_id}, ${perm!.permission_id}, 'ACTIVE') on conflict do nothing`;
    }
  }
  return id;
}

// ── E077 / E078: approval routing and escalation ──
test('E077: a PO over the configured threshold names its independent approvers: never the creator, and at level 2 never the first approver', async () => {
  const org = randomUUID();
  await sql()`insert into iam.org_master (organization_id, organization_name, status) values (${org}, 'E077 org', 'ACTIVE')`;
  await sql()`insert into iam.approval_matrix (organization_id, policy_type, threshold_amount, is_enabled, status) values (${org}, 'PO_APPROVAL_THRESHOLD', 100000, true, 'ACTIVE')`;
  const role = 'e077-approver-' + randomUUID().slice(0, 6);
  const creator = await user({ org, role, perm: 'procurement:purchase_order:write' });
  const a = await user({ org, role }), b = await user({ org, role });
  const away = await user({ org, role, active: false });
  const po = (await pos.createPurchaseOrder({ items: [{ materialId: randomUUID(), orderedQty: 1, rate: 200000, amount: 200000 }] }, principal({ userId: creator }))).purchaseOrder.purchaseOrderId;

  const r1 = await pos.approvalRoute(po);
  assert.equal(r1.level, 1);
  assert.equal(r1.requiresSecondLevel, true, '200,000 is over the 100,000 configured for this organisation');
  const ids1 = r1.eligible.map((e) => e.userId);
  assert.ok(ids1.includes(a) && ids1.includes(b));
  assert.ok(!ids1.includes(creator), 'the creator is never pointed at their own PO');
  assert.ok(!ids1.includes(away), 'a suspended approver is unavailable');
  assert.deepEqual(r1.excluded, [{ userId: creator, why: 'created the purchase order' }]);

  await pos.approvePurchaseOrder(po, {}, principal({ userId: a }));
  const r2 = await pos.approvalRoute(po);
  assert.equal(r2.level, 2);
  const ids2 = r2.eligible.map((e) => e.userId);
  assert.ok(ids2.includes(b) && !ids2.includes(a) && !ids2.includes(creator));
  // the named approver is one the approval itself accepts
  const done = await pos.approvePurchaseOrder(po, {}, principal({ userId: b }));
  assert.equal(done.purchaseOrder.status, 'APPROVED');
  assert.equal((await pos.approvalRoute(po)).awaitingApproval, false);
});

test('E078: when the only other approver is unavailable, the approval escalates up the hierarchy to the owner', async () => {
  const org = randomUUID();
  await sql()`insert into iam.org_master (organization_id, organization_name, status) values (${org}, 'E078 org', 'ACTIVE')`;
  const role = 'e078-approver-' + randomUUID().slice(0, 6);
  const creator = await user({ org, role, perm: 'procurement:purchase_order:write' });
  const away = await user({ org, role, active: false });
  const owner = await user({ org, role: 'owner' });
  await user({ role: 'owner' }); // an owner of no organisation is not this PO's escalation
  const po = (await pos.createPurchaseOrder({ items: [{ materialId: randomUUID(), orderedQty: 1, rate: 10, amount: 10 }] }, principal({ userId: creator }))).purchaseOrder.purchaseOrderId;
  const route = await pos.approvalRoute(po);
  assert.equal(route.eligible.length, 0, 'the creator may not, and the other approver is suspended');
  assert.deepEqual(route.escalateTo.map((e) => e.userId), [owner], 'escalated to this organisation\'s owner, not another\'s');
  // once an approver is back, the PO goes to them and the escalation falls away
  await sql()`update iam.user_master set is_active = true, status = 'ACTIVE' where user_id = ${away}`;
  const back = await pos.approvalRoute(po);
  assert.deepEqual([back.eligible.map((e) => e.userId), back.escalateTo.length], [[away], 0]);
});

test('E078: a PO stuck at the SECOND approval is escalated to the owner and alerted, and never auto-approved by the clock', async () => {
  const highId = randomUUID(), lowId = randomUUID();
  await sql()`insert into procurement.purchase_order (purchase_order_id, po_number, status, total_amount, created_dt, updated_dt)
              values (${highId}, ${'PO-L2H-' + highId.slice(0, 6)}, 'PENDING_L2_APPROVAL', 600000, now() - interval '3 days', now() - interval '3 days'),
                     (${lowId}, ${'PO-L2L-' + lowId.slice(0, 6)}, 'PENDING_L2_APPROVAL', 9000, now() - interval '3 days', now() - interval '3 days')`;
  await (notifier as unknown as { scan(): Promise<void> }).scan();
  const esc = await sql()`select event_type from platform.notification_log where event_id = ${synth('po-escalate:' + highId)}`;
  assert.deepEqual(esc.map((e) => e.event_type), ['procurement.po.escalation']);
  const low = await sql()`select status from procurement.purchase_order where purchase_order_id = ${lowId}`;
  assert.equal(low[0]!.status, 'PENDING_L2_APPROVAL', 'a PO that needs a second independent approver is not approved by a timer');

  await (new AutomationAlertsService(sql() as never) as unknown as { scan(): Promise<void> }).scan();
  const alert = await sql()`select count(*)::int c from platform.notification_log where event_type = 'procurement.po.overdue' and body like ${'%PO-L2H-' + highId.slice(0, 6) + '%'}`;
  assert.equal(alert[0]!.c, 1);
});

// ── E079: send to the supplier, track the acknowledgement ──
async function issuedPo(vendorEmail: string | null) {
  const vendor = randomUUID();
  await sql()`insert into procurement.vendor_details (vendor_id, vendor_code, vendor_name, contact_email, status) values (${vendor}, ${'V-' + vendor.slice(0, 6)}, 'E079 Supplier', ${vendorEmail}, 'ACTIVE')`;
  const creator = randomUUID();
  const po = (await pos.createPurchaseOrder({ vendorId: vendor, items: [{ materialId: randomUUID(), orderedQty: 2, rate: 500, amount: 1000 }] } as never, principal({ userId: creator }))).purchaseOrder.purchaseOrderId;
  await pos.approvePurchaseOrder(po, {}, principal({ userId: randomUUID() }));
  await pos.issuePurchaseOrder(po, principal({ userId: randomUUID() }));
  const [ev] = await sql()`select id::text, type, payload::text as payload from procurement.outbox where aggregate_id = ${po} and type = 'procurement.po.issued'`;
  return { po, vendor, ev: ev as unknown as { id: string; type: string; payload: string } };
}

test('E079: an issued PO is sent to the supplier\'s email, once, with no line or material in it; the acknowledgement is tracked', async () => {
  const email = `buyer-desk-${randomUUID().slice(0, 6)}@supplier.example`;
  const { po, ev } = await issuedPo(email);
  sent.length = 0;
  const notify = (r: unknown) => (notifier as unknown as { notifyEvent(r: unknown): Promise<void> }).notifyEvent(r);
  await notify(ev);
  await notify(ev); // a redelivered event does not send twice
  const toVendor = sent.filter((m) => m.to.includes(email));
  assert.equal(toVendor.length, 1);
  assert.match(toVendor[0]!.subject, /^Purchase order .+ from Research-led Aroma Works$/);
  assert.match(toVendor[0]!.body, /acknowledge it, with the date you will deliver/);
  assert.doesNotMatch(toVendor[0]!.body, /material|formula|kg|qty/i);
  const log = await sql()`select event_type, recipient from platform.notification_log where event_id = ${synth('po-vendor:' + ev.id)}`;
  assert.deepEqual(log.map((l) => [l.event_type, l.recipient]), [['procurement.po.sent_to_vendor', email]]);

  // not acknowledged after 2 days: chased
  await sql()`update procurement.purchase_order set updated_dt = now() - interval '3 days' where purchase_order_id = ${po}`;
  await (notifier as unknown as { scan(): Promise<void> }).scan();
  assert.equal((await sql()`select count(*)::int c from platform.notification_log where event_id = ${synth('po-ack:' + po)}`)[0]!.c, 1);
  // acknowledged with a date: tracked on the PO
  const ack = await pos.acknowledgePurchaseOrder(po, { acceptedDeliveryDate: '2031-01-15' }, principal({ userId: randomUUID() }));
  assert.equal(ack.purchaseOrder.status, 'ACKNOWLEDGED');
  assert.equal(String(ack.ack.acceptedDeliveryDate), '2031-01-15');
  await assert.rejects(() => pos.acknowledgePurchaseOrder(po, {}, principal({ userId: randomUUID() })), ConflictException);
});

test('E079: a supplier with no email on file is not silently skipped: procurement is told to send it by hand', async () => {
  const { ev } = await issuedPo(null);
  await (notifier as unknown as { notifyEvent(r: unknown): Promise<void> }).notifyEvent(ev);
  const log = await sql()`select event_type, subject from platform.notification_log where event_id = ${synth('po-vendor-missing:' + ev.id)}`;
  assert.equal(log[0]!.event_type, 'procurement.po.vendor_unreachable');
  assert.match(String(log[0]!.subject), /no email on file/);
});

// ── E080: the supplier changes the delivery date ──
test('E080: a supplier date change is recorded beside the old promise, becomes the date every reader uses, and flags the production orders and ALEMBIC orders riding on it', async () => {
  const s = sql();
  const orderId = randomUUID(), reqId = randomUUID(), prId = randomUUID(), m = randomUUID();
  await s`insert into production.production_order (production_order_id, order_qty, status) values (${orderId}, 10, 'PLANNING')`;
  const orderRef = 'SO-E080-' + orderId.slice(0, 6);
  await s`insert into bridge.production_requirement (alembic_requirement_id, org_id, correlation_id, order_ref, mapped_sku, qty, uom, needed_by, production_order_id)
          values (${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${orderRef}, 'SKU-E080', 1, 'kg', now() + interval '20 days', ${orderId})`;
  await s`insert into procurement.stock_requirement (stock_requirement_id, material_id, required_qty, requirement_source, status) values (${reqId}, ${m}, 5, ${'PRODUCTION_ORDER:' + orderId}, 'OPEN')`;
  await s`insert into procurement.purchase_request (purchase_request_id, pr_number, stock_requirement_id, status) values (${prId}, ${'PR-E080-' + prId.slice(0, 6)}, ${reqId}, 'APPROVED')`;
  const po = (await pos.createPurchaseOrder({ purchaseRequestId: prId, items: [{ materialId: m, orderedQty: 5, rate: 10, amount: 50 }] } as never, principal({ userId: randomUUID() }))).purchaseOrder.purchaseOrderId;
  await assert.rejects(() => pos.changeDeliveryDate(po, { acceptedDeliveryDate: '2031-02-01', reason: 'x' }, principal()), /issued, acknowledged or part-received/);
  await pos.approvePurchaseOrder(po, {}, principal({ userId: randomUUID() }));
  await pos.issuePurchaseOrder(po, principal({ userId: randomUUID() }));
  await pos.acknowledgePurchaseOrder(po, { acceptedDeliveryDate: '2031-02-01' }, principal({ userId: randomUUID() }));

  const r = await pos.changeDeliveryDate(po, { acceptedDeliveryDate: '2031-02-20', reason: 'supplier stock-out' }, principal({ userId: randomUUID() }));
  assert.deepEqual([r.previousDate, r.newDate, r.affectedProductionOrderIds, r.affectedOrderRefs], ['2031-02-01', '2031-02-20', [orderId], [orderRef]]);
  const acks = await s`select accepted_delivery_date::text d, remarks from procurement.vendor_po_ack where purchase_order_id = ${po} order by acknowledged_dt`;
  assert.deepEqual(acks.map((a) => a.d), ['2031-02-01', '2031-02-20'], 'the old promise is kept; the new one is added');
  assert.match(String(acks[1]!.remarks), /from 2031-02-01: supplier stock-out/);
  const [ev] = await s`select payload from procurement.outbox where aggregate_id = ${po} and type = 'procurement.po.delivery_date_changed'`;
  const p = typeof ev!.payload === 'string' ? JSON.parse(ev!.payload) : ev!.payload;
  assert.deepEqual([p.newDate, p.affectedOrderRefs], ['2031-02-20', [orderRef]]);
  /* QA-D-852: the same change goes to ALEMBIC on the bridge, so the customer's commitment there is
     re-read too. Ids, the PO number and dates only: no line, material or quantity. */
  const [bx] = await s`select payload from bridge.outbox where aggregate_id = ${po} and type = 'procurement.po.delivery_date_changed'`;
  assert.ok(bx, 'a bridge row for ALEMBIC');
  const bp = typeof bx!.payload === 'string' ? JSON.parse(bx!.payload) : bx!.payload;
  assert.deepEqual(Object.keys(bp).sort(), ['affected_order_refs', 'new_date', 'po_id', 'po_number', 'previous_date']);
  assert.deepEqual([bp.previous_date, bp.new_date, bp.affected_order_refs], ['2031-02-01', '2031-02-20', [orderRef]]);
  assert.ok((OUTBOUND_TO_ALEMBIC as readonly string[]).includes('procurement.po.delivery_date_changed'), 'and the relay may send it');
  // every reader takes the newest acknowledgement as the promise (poLate, supplier performance)
  const due = await s`select a.accepted_delivery_date::text d from procurement.vendor_po_ack a where a.purchase_order_id = ${po} order by a.acknowledged_dt desc nulls last limit 1`;
  assert.equal(due[0]!.d, '2031-02-20');
  await assert.rejects(() => pos.changeDeliveryDate(po, { acceptedDeliveryDate: '2031-02-20', reason: 'again' }, principal()), /already 2031-02-20/);
});

// ── E081-E083: goods arrive, a mismatch, a new lot ──
async function receivingFixture(lines: Array<{ qty: number; rate: number }>) {
  const s = sql();
  const poId = randomUUID(), vendor = randomUUID(), items: string[] = [];
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status) values (${poId}, ${'PO-RX-' + poId.slice(0, 6)}, ${vendor}, 'ISSUED')`;
  for (const l of lines) {
    const id = randomUUID(); items.push(id);
    await s`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, rate, amount, status)
            values (${id}, ${poId}, ${randomUUID()}, ${l.qty}, ${kg}, ${l.rate}, ${l.qty * l.rate}, 'ACTIVE')`;
  }
  return { poId, vendor, items };
}
const receiver = principal({ userId: '00000000-0000-7000-8000-0000000000e8', roles: ['receiving'] });

test('E081: goods arriving against an open PO open a receiving task on that PO: the gate entry stands, and the PO\'s lines wait to be audited', async () => {
  const p = await receivingFixture([{ qty: 10, rate: 100 }, { qty: 4, rate: 50 }]);
  const gate = (await new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: p.poId, vendorId: p.vendor, documents: [] } as never, principal())).gateEntry;
  assert.equal(gate.status, 'ACTIVE');
  const recv = new ReceivingService(sql(), new PolicyService(sql()));
  const task = await recv.preview(p.poId);
  assert.deepEqual(task.lines.map((l) => [l.poItemId, l.orderedBase, l.priorAcceptedBase, l.auditable]), [[p.items[0], 10 * KG, 0, true], [p.items[1], 4 * KG, 0, true]]);
  assert.deepEqual(task.gateEntries.map((g) => [g.gateEntryId, g.audited]), [[gate.gateEntryId, false]]);
  // a truck with no PO is not a receiving task: it is held at the gate
  const stray = (await new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: null, vendorId: p.vendor, documents: [] } as never, principal())).gateEntry;
  assert.equal(stray.status, 'HELD');
});

test('E082: a quantity mismatch is held, not absorbed: short at close is rejected with a debit note, excess above tolerance is held for purchase, and the supplier is told', async () => {
  const p = await receivingFixture([{ qty: 10, rate: 1000 }, { qty: 10, rate: 500 }]);
  const gate = (await new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: p.poId, vendorId: p.vendor, documents: [] } as never, principal())).gateEntry;
  const recv = new ReceivingService(sql(), new PolicyService(sql()));
  // PO-wide rule (20 % short rejects): 4 + 10 of 20 is 30 % short, so the short line is rejected
  const r = await recv.submit({ gateEntryId: gate.gateEntryId, finalDelivery: true, lines: [
    { poItemId: p.items[0], receivedBase: 4 * KG, checks: OK, supplierLotRef: 'SUP-1', certificateRef: 'COA-1' },
    { poItemId: p.items[1], receivedBase: 10 * KG, checks: OK, supplierLotRef: 'SUP-1', certificateRef: 'COA-1' },
  ] }, receiver);
  assert.deepEqual(r.lines.map((l) => l.decision), ['REJECT_LINE', 'ACCEPT']);
  assert.ok(r.debitNote, 'the short line is priced on a debit note');
  // 12 of 10 is 20 % over the 5 % tolerance: the extra 2 kg is held for purchase, not taken into stock
  const x = await receivingFixture([{ qty: 10, rate: 100 }]);
  const gx = (await new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: x.poId, vendorId: x.vendor, documents: [] } as never, principal())).gateEntry;
  const rx = await recv.submit({ gateEntryId: gx.gateEntryId, finalDelivery: true, lines: [{ poItemId: x.items[0], receivedBase: 12 * KG, checks: OK, supplierLotRef: 'SUP-1', certificateRef: 'COA-1' }] }, receiver);
  assert.deepEqual([rx.lines[0]!.decision, rx.lines[0]!.excessHeldBase, rx.lines[0]!.acceptedBase], ['EXCESS_HELD', 2 * KG, 10 * KG]);
  // the GRN records the variance per line and the supplier notice is on file for each mismatch
  const vars = await sql()`select variance_type from inventory.grn_items where grn_id in (${r.grnId}, ${rx.grnId}) and variance_type <> 'MATCHED' order by received_qty`;
  assert.deepEqual(vars.map((v) => v.variance_type), ['SHORT', 'EXCESS']);
  const notices = await sql()`select count(*)::int c from platform.notification_log where event_type = 'grn.variance' and event_id in (select grn_item_id from inventory.grn_items where grn_id in (${r.grnId}, ${rx.grnId}))`;
  assert.equal(notices[0]!.c, 2);
});

test('E083: a new lot is born with its own identity in QUARANTINE, traced to the supplier lot, and a PENDING inspection is opened for it once', async () => {
  const m = randomUUID();
  const supplierLot = 'SUP-' + randomUUID().slice(0, 8);
  const res = await new GrnService(inventoryDb()).createGrn({ items: [{ materialId: m, receivedQty: 5, uomId: kg, supplierLotRef: supplierLot, containers: [] }] } as never, principal());
  const lot = res.batches[0]!;
  assert.match(String(lot.batchNumber), /^RMB-[0-9A-F]{12}$/);
  assert.equal(lot.status, 'QUARANTINE');
  assert.equal(lot.supplierLotRef, supplierLot);
  const intake = new QuarantineIntakeService(sql() as never);
  const apply = (id: string) => (intake as unknown as { applyOne(id: string): Promise<void> }).applyOne(id);
  await apply(lot.rmBatchId);
  await apply(lot.rmBatchId);
  const insp = await sql()`select overall_result, status from quality.qc_inspections where rm_batch_id = ${lot.rmBatchId}`;
  assert.equal(insp.length, 1, 'one inspection however often the event is seen');
  assert.match(String(insp[0]!.status ?? insp[0]!.overall_result), /PENDING/);
  const stock = await sql()`select count(*)::int c from inventory.inventory_batch where rm_batch_id = ${lot.rmBatchId}`;
  assert.equal(stock[0]!.c, 0, 'a quarantined lot is not stock anyone can pick');
});
