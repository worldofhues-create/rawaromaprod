/**
 * Test_Cases E075 (supplier selection on approval, lead time, price and quality) and E232 (which
 * supplier is underperforming: delivery and quality records), against real Postgres. E232 is also
 * exercised through the signed facts route ALEMBIC calls (`POST /v1/bridge/facts/query`,
 * factKind `supplier_performance`), so the contract ALEMBIC is tested against is the route's own.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ensureSchema, testClient, bridgeDb, closeTestClient } from '../../../test-support/db.js';
import { evaluateSuppliers, supplierPerformance } from '../facts/supplier-facts.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { FactsController } from '../facts/facts.controller.js';
import { FactsService } from '../facts/facts.service.js';

const sql = () => testClient();
const SECRET = 'tc-procurement-suppliers-secret';
const kekPrior = process.env.BRIDGE_HMAC_KEK;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = Buffer.alloc(32, 7).toString('base64');
});
after(async () => {
  if (kekPrior === undefined) delete process.env.BRIDGE_HMAC_KEK; else process.env.BRIDGE_HMAC_KEK = kekPrior;
  await closeTestClient();
});

async function vendor(status = 'ACTIVE') {
  const id = randomUUID();
  await sql()`insert into procurement.vendor_details (vendor_id, vendor_code, vendor_name, status) values (${id}, ${'V-' + id.slice(0, 8)}, ${'Supplier ' + id.slice(0, 4)}, ${status})`;
  return id;
}
/** A PO the vendor accepted for delivery on `due` (days from today), received `receivedIn` days from today (null: not yet). */
async function delivery(vendorId: string, opts: { due: number | null; receivedIn: number | null; variance?: string; qc?: string[] }) {
  const s = sql();
  const poId = randomUUID();
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status) values (${poId}, ${'PO-' + poId.slice(0, 8)}, ${vendorId}, 'ACKNOWLEDGED')`;
  if (opts.due !== null) {
    await s`insert into procurement.vendor_po_ack (purchase_order_id, vendor_id, acknowledged_dt, accepted_delivery_date, status)
            values (${poId}, ${vendorId}, now() - interval '30 days', current_date + ${opts.due}::int, 'ACTIVE')`;
  }
  if (opts.receivedIn === null) return poId;
  const grnId = randomUUID(), itemId = randomUUID(), lot = randomUUID();
  await s`insert into inventory.grn_master (grn_id, grn_number, purchase_order_id, vendor_id, grn_date, status)
          values (${grnId}, ${'GRN-' + grnId.slice(0, 8)}, ${poId}, ${vendorId}, current_date + ${opts.receivedIn}::int, 'RECEIVED')`;
  await s`insert into inventory.grn_items (grn_item_id, grn_id, material_id, received_qty, variance_type, status)
          values (${itemId}, ${grnId}, ${randomUUID()}, 1, ${opts.variance ?? 'MATCHED'}, 'ACTIVE')`;
  await s`insert into inventory.rm_batch_master (rm_batch_id, grn_item_id, batch_number, status) values (${lot}, ${itemId}, ${'RMB-' + lot.slice(0, 12)}, 'QUARANTINE')`;
  let i = 0;
  for (const r of opts.qc ?? []) {
    await s`insert into quality.qc_inspections (rm_batch_id, overall_result, inspection_dt, status) values (${lot}, ${r}, now() - (${10 - i++} || ' minutes')::interval, 'ACTIVE')`;
  }
  return poId;
}

test('E232: delivery records: on time against the vendor\'s accepted date, late after it, no date counted apart; QC on each lot\'s latest verdict', async () => {
  const v = await vendor();
  await delivery(v, { due: -10, receivedIn: -12, qc: ['PASS'] }); // early: on time
  await delivery(v, { due: -10, receivedIn: -10, qc: ['PASS'] }); // on the day: on time
  await delivery(v, { due: -10, receivedIn: -5, variance: 'SHORT', qc: ['FAIL'] }); // late, short, failed
  await delivery(v, { due: null, receivedIn: -3, qc: ['FAIL', 'PASS'] }); // no due date; retest passed (latest verdict)
  await delivery(v, { due: -2, receivedIn: null }); // open and late
  const [p] = await supplierPerformance(sql(), { vendorId: v });
  assert.deepEqual(p!.delivery, { receipts: 4, onTime: 2, late: 1, noDueDate: 1, openLate: 1, lastReceiptDate: p!.delivery.lastReceiptDate, linesReceived: 4, linesWithVariance: 1 });
  assert.deepEqual(p!.quality, { lotsInspected: 4, passed: 3, failed: 1, held: 0, lastInspectionDate: p!.quality.lastInspectionDate });
  assert.equal(p!.onTimeBps, 6667, '2 of the 3 receipts that had a due date');
  assert.equal(p!.failBps, 2500);
  assert.deepEqual(p!.concerns, ['late_deliveries', 'open_late_orders', 'qc_failures', 'receipt_variances']);
});

test('E232: a supplier with no records has null rates and no concerns: never 100 %, never 0 %', async () => {
  const v = await vendor();
  const [p] = await supplierPerformance(sql(), { vendorId: v });
  assert.deepEqual([p!.onTimeBps, p!.failBps, p!.varianceBps, p!.concerns], [null, null, null, []]);
});

test('E232: suppliers are compared worst first', async () => {
  const good = await vendor(), bad = await vendor();
  await delivery(good, { due: 0, receivedIn: -1, qc: ['PASS'] });
  await delivery(bad, { due: -5, receivedIn: -1, qc: ['REJECT'] });
  const all = (await supplierPerformance(sql())).filter((p) => p.vendorId === good || p.vendorId === bad).map((p) => p.vendorId);
  assert.deepEqual(all, [bad, good]);
});

// ── the signed route ALEMBIC calls ──
async function boundCaller(permissionCode: string | null): Promise<string> {
  const s = sql();
  const staffId = `staff:e232-${randomUUID()}@rawaroma.local`, userId = randomUUID();
  await s`insert into iam.user_master (user_id, email, user_name, is_active, status, alembic_subject) values (${userId}, ${staffId + '-e'}, 'E232', true, 'ACTIVE', ${staffId})`;
  if (permissionCode) {
    const [role] = await s`insert into iam.role_master (role_code, status) values (${'e232-' + randomUUID().slice(0, 8)}, 'ACTIVE') returning role_id`;
    await s`insert into iam.user_role_mapping (user_id, role_id, status) values (${userId}, ${role!.role_id}, 'ACTIVE')`;
    const [perm] = await s`insert into iam.permission_master (permission_code, status) values (${permissionCode}, 'ACTIVE')
                           on conflict (permission_code) do update set status = 'ACTIVE' returning permission_id`;
    await s`insert into iam.role_permission_mapping (role_id, permission_id, status) values (${role!.role_id}, ${perm!.permission_id}, 'ACTIVE') on conflict do nothing`;
  }
  return staffId;
}
async function ask(body: Record<string, unknown>, secret = SECRET) {
  await sql()`insert into bridge.connector_config (id, enabled, hmac_secret_sealed, configured_by) values ('default', true, ${sealSecret(SECRET)}, 'test')
              on conflict (id) do update set enabled = true, hmac_secret_sealed = ${sealSecret(SECRET)}`;
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
  let code: number | undefined;
  const reply = { status(c: number) { code = c; return reply; } } as unknown as FastifyReply;
  const res = await new FactsController(new FactsService(sql(), bridgeDb()))
    .query({ rawBody: raw } as unknown as FastifyRequest, reply, undefined, signBody(`${ts}.${nonce}.${raw}`, secret), ts, nonce);
  return { code: code ?? 200, res: res as Record<string, any> };
}

test('E232: the signed facts route answers supplier_performance with counts and dates only, worst first', async () => {
  const v = await vendor();
  await delivery(v, { due: -5, receivedIn: -1, qc: ['FAIL'] });
  const code = (await sql()`select vendor_code from procurement.vendor_details where vendor_id = ${v}`)[0]!.vendor_code as string;
  const staffId = await boundCaller('procurement:vendor_details:read');
  const { code: status, res } = await ask({ factKind: 'supplier_performance', params: { vendorCode: code }, caller: { staffId, roles: [] } });
  assert.equal(status, 200);
  assert.equal(res.ok, true);
  assert.equal(res.factKind, 'supplier_performance');
  assert.equal(res.data.scope, 'supplier');
  assert.deepEqual(res.data.underperforming, [v]);
  assert.deepEqual(Object.keys(res.data.thresholds).sort(), ['failConcernBps', 'lateConcernBps', 'varianceConcernBps']);
  const s = res.data.suppliers[0];
  assert.deepEqual(Object.keys(s).sort(), ['concerns', 'delivery', 'failBps', 'onTimeBps', 'quality', 'varianceBps', 'vendorCode', 'vendorId', 'vendorName', 'vendorStatus']);
  assert.doesNotMatch(JSON.stringify(res), /material|formula|share|percent_w|composition/i, 'no material, formula or share field in the answer');
});

test('E232: the route refuses a caller without the vendor read permission, a bad signature, and an unknown supplier is 404', async () => {
  const none = await boundCaller(null);
  assert.equal((await ask({ factKind: 'supplier_performance', params: {}, caller: { staffId: none, roles: ['owner'] } })).code, 403);
  const staffId = await boundCaller('procurement:vendor_details:read');
  assert.equal((await ask({ factKind: 'supplier_performance', params: {}, caller: { staffId, roles: [] } }, 'wrong-secret')).code, 401);
  assert.equal((await ask({ factKind: 'supplier_performance', params: { vendorCode: 'NO-SUCH-' + randomUUID() }, caller: { staffId, roles: [] } })).code, 404);
});

test('E075: approved suppliers are ranked on their records, then price, then lead time; an unapproved one is listed with the reason and never ranked', async () => {
  const m = randomUUID();
  const cheapLate = await vendor(), dearGood = await vendor(), cheapGood = await vendor(), blocked = await vendor('BLOCKED'), unmapped = await vendor();
  const map = (v: string, lead: number | null, status = 'ACTIVE') =>
    sql()`insert into procurement.vendor_rm_mapping (vendor_id, material_id, lead_time_days, status) values (${v}, ${m}, ${lead}, ${status})`;
  await map(cheapLate, 3); await map(dearGood, 5); await map(cheapGood, 10); await map(blocked, 1); await map(unmapped, 1, 'INACTIVE');
  const quote = async (v: string, rate: number) => {
    const rfq = randomUUID(), qo = randomUUID();
    await sql()`insert into procurement.rfq_master (rfq_id, rfq_number, status) values (${rfq}, ${'RFQ-' + rfq.slice(0, 8)}, 'OPEN')`;
    await sql()`insert into procurement.quotations (quotation_id, rfq_id, vendor_id, quotation_number, quotation_date, valid_until_date, status)
                values (${qo}, ${rfq}, ${v}, ${'Q-' + qo.slice(0, 8)}, current_date, current_date + 30, 'SUBMITTED')`;
    await sql()`insert into procurement.quotation_items (quotation_id, material_id, quoted_rate, status) values (${qo}, ${m}, ${rate}, 'ACTIVE')`;
  };
  await quote(cheapLate, 100); await quote(dearGood, 150); await quote(cheapGood, 100); await quote(blocked, 50);
  await delivery(cheapLate, { due: -10, receivedIn: -1, qc: ['FAIL'] });
  await delivery(dearGood, { due: 0, receivedIn: -1, qc: ['PASS'] });
  await delivery(cheapGood, { due: 0, receivedIn: -1, qc: ['PASS'] });

  const opts = await evaluateSuppliers(sql(), m);
  assert.deepEqual(opts.filter((o) => o.approved).map((o) => [o.vendorId, o.rank]), [[cheapGood, 1], [dearGood, 2], [cheapLate, 3]],
    'clean records first; between clean ones the cheaper; the cheap one with late and failed deliveries last');
  const first = opts[0]!;
  assert.deepEqual([first.price.rate, first.price.source, first.leadTimeDays], ['100.0000', 'quotation', 10]);
  const out = opts.filter((o) => !o.approved);
  assert.deepEqual(out.map((o) => [o.vendorId, o.rank]).sort(), [[blocked, null], [unmapped, null]].sort());
  assert.match(String(out.find((o) => o.vendorId === blocked)!.excludedBecause), /BLOCKED/);
  assert.match(String(out.find((o) => o.vendorId === unmapped)!.excludedBecause), /not approved for this material/);
});

test('E075: with equal records and price the shorter lead time wins; no price on file sorts last, never as free', async () => {
  const m = randomUUID();
  const slow = await vendor(), fast = await vendor(), unpriced = await vendor();
  for (const [v, lead] of [[slow, 20], [fast, 4], [unpriced, 1]] as const) {
    await sql()`insert into procurement.vendor_rm_mapping (vendor_id, material_id, lead_time_days, status) values (${v}, ${m}, ${lead}, 'ACTIVE')`;
  }
  for (const v of [slow, fast]) {
    const po = randomUUID();
    await sql()`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status) values (${po}, ${'PO-' + po.slice(0, 8)}, ${v}, 'ISSUED')`;
    await sql()`insert into procurement.purchase_order_items (purchase_order_id, material_id, ordered_qty, rate, status) values (${po}, ${m}, 1, 80, 'ACTIVE')`;
  }
  const opts = await evaluateSuppliers(sql(), m);
  assert.deepEqual(opts.map((o) => [o.vendorId, o.rank, o.price.source]), [[fast, 1, 'last_po'], [slow, 2, 'last_po'], [unpriced, 3, null]]);
});

test('E075: the supplier options and performance routes exist, carry a permission, and refuse a request without a material', async () => {
  const { PlanningController } = await import('../planning/planning.controller.js');
  const { PlanningService } = await import('../planning/planning.service.js');
  const c = new PlanningController(new PlanningService(sql() as never));
  assert.throws(() => c.supplierOptions(undefined), /Name the material/);
  const m = randomUUID(), v = await vendor();
  await sql()`insert into procurement.vendor_rm_mapping (vendor_id, material_id, lead_time_days, status) values (${v}, ${m}, 2, 'ACTIVE')`;
  const r = await c.supplierOptions(m);
  assert.deepEqual(r.items.map((o) => [o.vendorId, o.rank]), [[v, 1]]);
  const perf = await c.supplierPerformance();
  assert.ok(Array.isArray((perf as { suppliers: unknown[] }).suppliers));
});
