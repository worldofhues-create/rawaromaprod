/**
 * AUTO-PRODUCE (GAP-1, owner 10 Dec: "hands-free manufacturing"): an accepted ALEMBIC requirement
 * becomes a production order, a pick list and a floor job by itself, but ONLY where the published
 * `planning.auto_produce` policy says so for that product or product class. Real Postgres, the real
 * PolicyService, PlanningService, ProducePlanService, PickingService and FloorStationService; the
 * Vault is a stub (as produce-plan.test.ts).
 *
 *   off       the policy as shipped (OTHERWISE false): a sweep creates nothing, logs nothing, and the
 *             requirement stays on Produce next for a person, exactly as before.
 *   on        a rule names a product, another names a product class: both are produced (order, raw
 *             lots reserved, pick list, floor job), a product neither rule names is not. Every step is
 *             logged "by the system, policy planning.auto_produce v<n>"; the bridge carries only the
 *             ProductionScheduled it always carried, payload unchanged.
 *   override  a person turns it off for one requirement, with a reason: not produced.
 *   short     raw material short: nothing is produced (no order, no reservation, no event); the
 *             requirement is blocked RAW_SHORT and a DRAFT purchase request is raised once.
 *   switch    `production.batch.start` off: the order and pick list are made, the floor job waits.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pickLinesMg, pickLineRequiredQty, type PickLine, type VaultPort } from '@ra/cluster-formula';
import { PlanningService } from '../../../cluster-production/src/planning/planning.service.js';
import { ProducePlanService } from '../../../cluster-production/src/produce/produce-plan.service.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import { PolicyService } from '../policy/policy.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { AutoProduceService, AUTO_PRODUCE_ACTOR, AUTO_PRODUCE_POLICY } from '../automation/auto-produce.service.js';
import { ensureSchema, productionDb, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { productWithSku, requirement, kgUom } from '../../../test-support/produce-fixtures.js';

const sql = () => testClient();
const uid = () => randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();

/** formulaId → approved version; version → made-up recipe (shares total 100). */
const approved = new Map<string, { formulaVersionId: string; versionNumber: number }>();
const recipes = new Map<string, Array<{ materialId: string; percentage: number }>>();
/** What the main box told the Vault about who is asking (the Vault audits it; its actor column is a uuid). */
const vaultCtx: Array<{ actorId: string | null; requestId?: string | null }> = [];

const vaultApi = {
  async formulaLabels(q: { formulaVersionIds: string[]; formulaIds: string[] }) {
    return {
      versions: [],
      formulas: q.formulaIds.map((formulaId) => ({
        formulaId, formulaCode: `FRM-${formulaId.slice(0, 4).toUpperCase()}`, approvedVersion: approved.get(formulaId) ?? null,
      })),
      recent: null,
    };
  },
};
const vaultPort: VaultPort = {
  async resolveManufacturingInstruction() { return null; },
  async resolvePickList(formulaVersionId, orderQty, ctx, orderMg): Promise<PickLine[] | null> {
    vaultCtx.push({ ...ctx });
    const r = recipes.get(formulaVersionId);
    if (!r) return null;
    const mg = orderMg !== undefined ? pickLinesMg(orderMg, r.map((x) => x.percentage)) : null;
    return r.map((x, i) => ({ materialId: x.materialId, requiredQty: pickLineRequiredQty(orderQty, x.percentage), ...(mg ? { requiredMg: mg[i]! } : {}), sequenceNo: i + 1 }));
  },
};

let flagOn = true;
let policy: PolicyService;
let auto: AutoProduceService;
let codes: FloorCodeService;
let fam: string;
let gramId: string;

const admin = principal({ roles: ['admin'], userId: uid() });
const owner = principal({ roles: ['owner'], userId: uid(), authTime: Math.floor(Date.now() / 1000) } as never);
const proc = principal({ roles: ['procurement'], userId: uid(), permissions: ['masterdata:material:reveal'] });

before(async () => {
  await ensureSchema();
  await kgUom();
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  gramId = (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
  const db = productionDb();
  const planning = new PlanningService(db, vaultPort);
  const plan = new ProducePlanService(db, planning, vaultApi as never);
  const picking = new PickingService(db, vaultPort);
  codes = new FloorCodeService(sql() as never);
  const floor = new FloorStationService(sql() as never, codes, picking, new MixingService(db as never), new BatchService(db as never));
  policy = new PolicyService(sql() as never);
  auto = new AutoProduceService(sql() as never, policy, plan, picking, floor, { isEnabled: (k: string) => (k === 'production.batch.start' ? flagOn : true) } as never);
  const t = tag();
  fam = `ap_${t.toLowerCase()}`;
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  await codes.setFamily({ familyCode: fam, familyName: `Auto ${t}`, colourName: `Tone${letters}`, colourHex: '#2F5DFF' }, admin);
});
after(async () => {
  // The shared test database keeps the policy as shipped for every later file: OFF.
  await policy.publish(AUTO_PRODUCE_POLICY, { rules: [], hasDefault: true, defaultValue: false }, 'test run finished: back to off', owner);
  await closeTestClient();
});

/** A raw material with a floor code, and (unless grams is 0) one QC-accepted lot of it in g. */
async function material(grams: number) {
  const id = uid();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${'M-' + tag()}, 'Auto Produce Test Material', 'ACTIVE')`;
  await codes.assignCode(id, fam, proc);
  if (grams > 0) {
    const rb = uid();
    await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status) values (${rb}, ${id}, ${'RM-' + tag()}, '2099-01-01', 'ACTIVE')`;
    await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${rb}, 'ACCEPT')`;
    await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, uom_id, status) values (${uid()}, ${rb}, ${id}, ${grams}, ${gramId}, 'ACTIVE')`;
  }
  return id;
}

/** A product with an approved formula of two lines (60 / 40) whose lots hold `grams` each. */
async function producible(grams = 2000, opts: { category?: string } = {}) {
  const p = await productWithSku({ packSize: '1 kg' });
  const fv = uid();
  approved.set(p.formulaId, { formulaVersionId: fv, versionNumber: 3 });
  recipes.set(fv, [{ materialId: await material(grams), percentage: 60 }, { materialId: await material(grams), percentage: 40 }]);
  if (opts.category) {
    const cat = uid();
    await sql()`insert into packaging.product_category_master (product_category_id, category_code, category_name, status) values (${cat}, ${opts.category}, ${opts.category}, 'ACTIVE')`;
    await sql()`update packaging.product_master set product_category_id = ${cat} where product_id = ${p.productId}`;
  }
  return { ...p, formulaVersionId: fv };
}

const publish = (rules: unknown[]) => policy.publish(AUTO_PRODUCE_POLICY, { rules, hasDefault: true, defaultValue: false }, 'test: auto-produce rules', owner);
const linked = async (reqId: string) => (await sql()`select production_order_id::text as o, produce_block_reason as b from bridge.production_requirement where alembic_requirement_id = ${reqId}`)[0] as { o: string | null; b: string | null };
const decisions = (reqId: string) => sql()<{ explain: string; decided_by: string; version: number }[]>`
  select explain, decided_by, version from platform.policy_decision where policy_key = ${AUTO_PRODUCE_POLICY} and record_id = ${reqId} order by decided_dt, decision_id`;
const bridgeEvents = (reqId: string) => sql()<{ type: string; payload: Record<string, unknown> }[]>`select type, payload from bridge.outbox where aggregate_id = ${reqId} order by seq`;

test('off: the policy as shipped produces nothing; the requirement waits for a person, as before', async () => {
  const p = await producible();
  const r = await requirement({ sku: p.skuCode, qtyKg: 1 });
  const v1 = (await policy.history(AUTO_PRODUCE_POLICY)).versions.at(-1) as { version: number; body: unknown };
  assert.equal(v1.version, 1);
  assert.deepEqual(v1.body, { rules: [], hasDefault: true, defaultValue: false }, 'ships OFF: OTHERWISE false');

  await publish([]); // whatever a previous file left, this run starts from off
  const out = await auto.sweep();
  assert.equal(out.find((o) => o.requirementId === r.id), undefined, 'not produced, not even reported');
  assert.deepEqual(await linked(r.id), { o: null, b: null });
  assert.equal((await decisions(r.id)).length, 0, 'an off policy writes no decision rows');
  assert.equal((await bridgeEvents(r.id)).length, 0);
});

test('on: a rule naming the product and one naming a class produce both, end to end; an unnamed product waits', async () => {
  flagOn = true;
  const cls = `CLS-${tag()}`;
  const a = await producible();
  const b = await producible(2000, { category: cls });
  const c = await producible();
  const ra = await requirement({ sku: a.skuCode, qtyKg: 1 });
  const rb = await requirement({ sku: b.skuCode, qtyKg: 1 });
  const rc = await requirement({ sku: c.skuCode, qtyKg: 1 });
  const { version } = await publish([
    { id: 'r1', label: 'This product', scope: 'global', when: [{ field: 'product_code', op: 'eq', value: a.productCode }], then: true },
    { id: 'r2', label: 'This class', scope: 'global', when: [{ field: 'product_class', op: 'eq', value: cls }], then: true },
  ]);

  const out = await auto.sweep();
  for (const [r, rule] of [[ra, 'r1'], [rb, 'r2']] as const) {
    const o = out.find((x) => x.requirementId === r.id);
    assert.equal(o?.outcome, 'PRODUCED', `${rule}: produced`);
    const { o: orderId, b: block } = await linked(r.id);
    assert.ok(orderId, 'the requirement is linked to its run');
    assert.equal(block, null);
    const [order] = await sql()`select status, created_by from production.production_order where production_order_id = ${orderId}`;
    assert.deepEqual({ ...order }, { status: 'INPROGRESS', created_by: AUTO_PRODUCE_ACTOR }, 'the pick list moved it past PLANNING; made by the system');
    const holds = await sql()`select 1 from inventory.stock_reservation where reserved_for_document_id = ${orderId} and released_dt is null`;
    assert.equal(holds.length, 2, 'both raw lines reserved, exactly as a person\'s plan reserves them');
    const [pl] = await sql()`select status, created_by from production.material_pick_list where production_order_id = ${orderId}`;
    assert.deepEqual({ ...pl }, { status: 'ACTIVE', created_by: AUTO_PRODUCE_ACTOR });
    const [job] = await sql()`select stage, created_by, source from production.floor_job where production_order_id = ${orderId}`;
    assert.equal(job?.created_by, AUTO_PRODUCE_ACTOR, 'a floor job, opened by the system');
    assert.equal(job?.source, 'ORDER');
    const d = await decisions(r.id);
    assert.deepEqual(d.map((x) => x.explain.replace(/:.*$/s, '')), [
      `by the system, policy ${AUTO_PRODUCE_POLICY} v${version} (${rule})`,
      `by the system, policy ${AUTO_PRODUCE_POLICY} v${version} (${rule})`,
      `by the system, policy ${AUTO_PRODUCE_POLICY} v${version} (${rule})`,
    ], 'one row per automatic step');
    assert.match(d[0]!.explain, /production order/);
    assert.match(d[1]!.explain, /pick list/);
    assert.match(d[2]!.explain, /floor job J-\d+/);
    assert.ok(d.every((x) => x.decided_by === AUTO_PRODUCE_ACTOR && x.version === version));
    const ev = await bridgeEvents(r.id);
    assert.deepEqual(ev.map((e) => e.type), ['ProductionScheduled'], 'the bridge hears only what it always heard');
    // The same envelope a person's "Produce next" emits (produce-plan.test.ts): the run's id and the bridge's
    // own correlation and version fields, nothing else. No formula field, no actor.
    assert.deepEqual(Object.keys(ev[0]!.payload).sort(), ['_bridge_version', 'correlation_id', 'production_order_id'], 'payload unchanged');
    assert.equal(ev[0]!.payload.production_order_id, orderId);
  }
  // Found on the browser stack: the real Vault audits every pick-list read against a uuid actor, and refused
  // the system's name (400 "Malformed value"). The system reaches the Vault as no person, named in the request id.
  assert.ok(vaultCtx.length > 0 && vaultCtx.every((c) => c.actorId === null && c.requestId === AUTO_PRODUCE_ACTOR), JSON.stringify(vaultCtx));
  assert.equal(out.find((x) => x.requirementId === rc.id), undefined, 'a product neither rule names is not produced');
  assert.deepEqual(await linked(rc.id), { o: null, b: null });

  // A second sweep does nothing more: each requirement is produced once.
  const again = await auto.sweep();
  assert.equal(again.filter((x) => [ra.id, rb.id].includes(x.requirementId)).length, 0);
});

test('override: a person turns it off for one requirement, with a reason; it is not produced', async () => {
  const p = await producible();
  const r = await requirement({ sku: p.skuCode, qtyKg: 1 });
  await publish([{ id: 'r1', scope: 'global', when: [{ field: 'product_code', op: 'eq', value: p.productCode }], then: true }]);
  await assert.rejects(() => policy.override(AUTO_PRODUCE_POLICY, 'production_requirement', r.id, false, '', owner), /needs a reason/);
  await policy.override(AUTO_PRODUCE_POLICY, 'production_requirement', r.id, false, 'Customer may change the pack size: plan by hand', owner);
  const o = await auto.consider(r.id);
  assert.equal(o.outcome, 'NOT_COVERED');
  assert.match(o.explain, /OVERRIDDEN .*plan by hand/);
  assert.deepEqual(await linked(r.id), { o: null, b: null });
  assert.equal((await decisions(r.id)).length, 0);
});

test('short: raw material short, nothing is produced; RAW_SHORT, and the shortage raised once as a DRAFT purchase request', async () => {
  const p = await producible(100); // 100 g lots; the run needs 600 g and 400 g
  const r = await requirement({ sku: p.skuCode, qtyKg: 1 });
  const { version } = await publish([{ id: 'r1', scope: 'global', when: [{ field: 'product_code', op: 'eq', value: p.productCode }], then: true }]);
  const before = (await sql()`select count(*)::int as n from production.production_order`)[0]!.n as number;

  const o = await auto.consider(r.id);
  assert.equal(o.outcome, 'RAW_SHORT');
  assert.deepEqual(await linked(r.id), { o: null, b: 'RAW_SHORT' });
  assert.equal((await sql()`select count(*)::int as n from production.production_order`)[0]!.n, before, 'no production order');
  const mats = recipes.get(p.formulaVersionId)!.map((x) => x.materialId);
  assert.equal((await sql()`select 1 from inventory.stock_reservation r join inventory.inventory_batch b on b.inventory_batch_id = r.inventory_batch_id
                             where b.material_id = any(${mats}::uuid[]) and r.released_dt is null`).length, 0, 'nothing held');
  assert.equal((await bridgeEvents(r.id)).length, 0, 'ALEMBIC hears nothing: the requirement stays accepted, unplanned');
  const sr = await sql()`select material_id::text, required_qty::float, status, created_by from procurement.stock_requirement where requirement_source = ${'PRODUCTION_REQUIREMENT:' + r.id} order by required_qty`;
  assert.deepEqual(sr.map((x) => ({ ...x })), [
    { material_id: mats[1], required_qty: 0.3, status: 'OPEN', created_by: AUTO_PRODUCE_ACTOR },
    { material_id: mats[0], required_qty: 0.5, status: 'OPEN', created_by: AUTO_PRODUCE_ACTOR },
  ], 'the shortfall per material in the line\'s unit (kg): 0.6 - 0.1 and 0.4 - 0.1');
  const pr = await sql()`select distinct pr.status from procurement.purchase_request pr join procurement.purchase_request_items i on i.purchase_request_id = pr.purchase_request_id
                          where i.material_id = any(${mats}::uuid[])`;
  assert.deepEqual(pr.map((x) => x.status), ['DRAFT'], 'a DRAFT purchase request, never an order');
  const [alert] = await sql()`select kind from production.produce_alert where ref_id = ${r.id}::uuid and kind = 'raw_short'`;
  assert.ok(alert, 'production is told');
  const d = await decisions(r.id);
  assert.equal(d.length, 1);
  assert.match(d[0]!.explain, new RegExp(`^by the system, policy planning\\.auto_produce v${version} \\(r1\\): raw material short, not produced`));
  assert.ok(!/Auto Produce Test Material/.test(JSON.stringify(d)), 'no material name in the log');

  // Tried again (stock has not come): no second purchase request, no second log row.
  const again = await auto.consider(r.id);
  assert.equal(again.outcome, 'RAW_SHORT');
  assert.equal((await sql()`select 1 from procurement.stock_requirement where requirement_source = ${'PRODUCTION_REQUIREMENT:' + r.id}`).length, 2);
  assert.equal((await decisions(r.id)).length, 1);
});

test('switch: production.batch.start off, the order and pick list are made and the floor job waits for a person', async () => {
  flagOn = false;
  try {
    const p = await producible();
    const r = await requirement({ sku: p.skuCode, qtyKg: 1 });
    await publish([{ id: 'r1', scope: 'global', when: [{ field: 'product_code', op: 'eq', value: p.productCode }], then: true }]);
    const o = await auto.consider(r.id);
    assert.equal(o.outcome, 'PRODUCED');
    const { o: orderId } = await linked(r.id);
    assert.equal((await sql()`select 1 from production.material_pick_list where production_order_id = ${orderId}`).length, 1);
    assert.equal((await sql()`select 1 from production.floor_job where production_order_id = ${orderId}`).length, 0, 'no floor job while the switch is off');
    const d = await decisions(r.id);
    assert.match(d.at(-1)!.explain, /floor job not opened: .*production\.batch\.start/);
  } finally {
    flagOn = true;
  }
});
