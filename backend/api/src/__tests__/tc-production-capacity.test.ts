/**
 * FIX-RP — Test_Cases E231 ("What should be manufactured next?": a feasible recommendation from
 * demand AND capacity) and E024 (RawProd's half of an evidence-backed delivery commitment), on a
 * real Postgres, through the signed Facts route ALEMBIC calls (facts.controller.ts). The answers
 * come from the cover engine and the floor queue RawProd already runs (manufacture-facts.ts), and
 * carry counts, statuses and dates only: never a material, a floor code, a share or a formula field.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ensureSchema, testClient, bridgeDb, principal, closeTestClient } from '../../../test-support/db.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { FactsService } from '../facts/facts.service.js';
import { FactsController } from '../facts/facts.controller.js';
import { PolicyService } from '../policy/policy.service.js';
import { manufactureNext, readyDate } from '../facts/manufacture-facts.js';

const sql = () => testClient();
const DAY = 86_400_000;
const NOW = new Date();
/** The measures read the newest 50 finished jobs and QC approvals (cover.service.ts). */
const SAMPLES = 50;
const SECRET = 'tc-capacity-bridge-secret-' + 'x'.repeat(16);
const MATERIAL_NAME = 'Capacity Test Secret Absolute';
const admin = principal({ userId: '00000000-0000-7000-8000-0000000000e1', roles: ['admin'] });
let policies: PolicyService;
let controller: FactsController;
const kekPrior = process.env.BRIDGE_HMAC_KEK;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = Buffer.alloc(32, 5).toString('base64');
  policies = new PolicyService(sql());
  controller = new FactsController(new FactsService(sql(), bridgeDb()));
  // The floor queue's own default, as production has it from 2026-11-05-pfa-floor.sql (strict
  // alternation). The test database is built from schema.sql, which seeds no policy, so without
  // this the E024 on-floor job was HELD on a fresh database and only passed after some earlier
  // file or run had published one.
  await policies.publish('floor.queue', { rules: [], hasDefault: true, defaultValue: { mode: 'alternate' } }, 'E024: the production default', admin);
  // Measured capacity: finished floor jobs at one day per station, and QC approvals two days after
  // their batches were produced. Both measures are medians over the NEWEST 50 rows, so this seeds a
  // full 50 of each, finishing at NOW itself (this file's start). With three, a full run failed:
  // other files' fixtures finish within milliseconds, outnumbered these, and the medians came out
  // 0 days, so no suggestion was made and a ready date equalled NOW instead of following it.
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = NOW.getTime() - 3 * DAY - i;
    await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, created_dt, picked_dt, verified_dt, mixed_dt)
      values (${randomUUID()}, ${'TCM-' + randomUUID().slice(0, 8)}, ${randomUUID()}, ${randomUUID()}, 'DONE',
              ${new Date(t0).toISOString()}, ${new Date(t0 + DAY).toISOString()}, ${new Date(t0 + 2 * DAY).toISOString()}, ${new Date(t0 + 3 * DAY).toISOString()})`;
  }
  for (let i = 0; i < SAMPLES; i++) {
    const ob = randomUUID(), produced = NOW.getTime() - 2 * DAY - i;
    await sql()`insert into production.oil_batch_master (oil_batch_id, production_order_id, batch_number, produced_dt) values (${ob}, ${randomUUID()}, ${'TCQ-' + randomUUID().slice(0, 8)}, ${new Date(produced).toISOString()})`;
    await sql()`insert into quality.batch_qc_round (oil_batch_id, round_no, qc_checkpoint_set_id, inspector_id, results, decision, reasons, policy_version, created_dt)
      values (${ob}, 1, ${randomUUID()}, 'qc', '[]'::jsonb, 'APPROVE', '[]'::jsonb, 1, ${new Date(produced + 2 * DAY).toISOString()})`;
  }
});
after(async () => {
  if (kekPrior === undefined) delete process.env.BRIDGE_HMAC_KEK; else process.env.BRIDGE_HMAC_KEK = kekPrior;
  await closeTestClient();
});

async function product(opts: { formula?: boolean } = {}) {
  const productId = randomUUID(), formulaId = opts.formula === false ? null : randomUUID(), sku = 'TCC-' + randomUUID().slice(0, 8);
  await sql()`insert into packaging.product_master (product_id, formula_id, product_name) values (${productId}, ${formulaId}, 'Capacity accord')`;
  await sql()`insert into packaging.product_sku (product_id, sku_code) values (${productId}, ${sku})`;
  return { productId, formulaId, sku };
}
async function demand(sku: string, qty: number, daysAgo: number, poId: string | null = null, orderRef = 'ORD-' + randomUUID().slice(0, 8), neededInDays = 30) {
  await sql()`insert into bridge.production_requirement (alembic_requirement_id, org_id, correlation_id, order_ref, mapped_sku, qty, uom, needed_by, lifecycle_status, production_order_id, created_dt)
    values (${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${orderRef}, ${sku}, ${qty}, 'unit', ${new Date(NOW.getTime() + neededInDays * DAY).toISOString()}, 'ACCEPTED', ${poId},
            ${new Date(NOW.getTime() - daysAgo * DAY).toISOString()})`;
  return orderRef;
}
/** A finished earlier production order for the SKU gives the bill of materials (1 kg per 10 units). */
async function bom(sku: string, stockKg: number) {
  const mat = randomUUID(), uom = randomUUID(), po = randomUUID();
  await sql()`insert into masterdata.material (material_id, material_code, material_name) values (${mat}, ${'TCC-M-' + sku}, ${MATERIAL_NAME})`;
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name) values (${uom}, ${'U' + sku.slice(-7)}, 'kg-test')`;
  await sql()`insert into production.production_order (production_order_id, order_qty, status) values (${po}, 10, 'COMPLETED')`;
  await sql()`insert into production.production_order_ingredients (production_order_id, material_id, required_qty, uom_id) values (${po}, ${mat}, 1, ${uom})`;
  if (stockKg > 0) {
    await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, uom_id, status)
      values (${randomUUID()}, ${randomUUID()}, ${mat}, ${stockKg}, ${uom}, 'ACTIVE')`;
  }
  await demand(sku, 10, 200, po);
  return { mat };
}
async function rule(sku: string) {
  await policies.publish('planning.cover', { rules: [{ id: 'tc-' + sku, scope: 'global', when: [{ field: 'sku', op: 'eq', value: sku }], then: { mode: 'dynamic' } }], hasDefault: false }, 'FIX-RP E231 rule for ' + sku, admin);
}

async function boundCaller(permissionCode: string) {
  const staffId = `staff:tc-cap-${randomUUID()}@rawaroma.local`, userId = randomUUID();
  await sql()`insert into iam.user_master (user_id, email, user_name, is_active, status, alembic_subject) values (${userId}, ${staffId + '-e'}, 'Capacity reader', true, 'ACTIVE', ${staffId})`;
  const [role] = await sql()`insert into iam.role_master (role_code, status) values (${'tc_cap_' + randomUUID().slice(0, 8)}, 'ACTIVE') returning role_id`;
  await sql()`insert into iam.user_role_mapping (user_id, role_id, status) values (${userId}, ${role!.role_id}, 'ACTIVE')`;
  const [perm] = await sql()`insert into iam.permission_master (permission_code, status) values (${permissionCode}, 'ACTIVE')
    on conflict (permission_code) do update set status = 'ACTIVE' returning permission_id`;
  await sql()`insert into iam.role_permission_mapping (role_id, permission_id, status) values (${role!.role_id}, ${perm!.permission_id}, 'ACTIVE') on conflict do nothing`;
  return staffId;
}
async function signedCall(body: unknown) {
  await sql()`insert into bridge.connector_config (id, enabled, hmac_secret_sealed, configured_by) values ('default', true, ${sealSecret(SECRET)}, 'test')
    on conflict (id) do update set enabled = true, hmac_secret_sealed = ${sealSecret(SECRET)}`;
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
  let code: number | undefined;
  const reply = { status(c: number) { code = c; return reply; } } as unknown as FastifyReply;
  const result = await controller.query({ rawBody: raw } as unknown as FastifyRequest, reply, {}, signBody(`${ts}.${nonce}.${raw}`, SECRET), ts, nonce);
  return { result, status: code };
}

const noFormula = (where: string, v: unknown, extra: string[] = []) => {
  const s = JSON.stringify(v);
  assert.ok(!s.includes(MATERIAL_NAME), `${where}: no material name`);
  for (const x of extra) assert.ok(!s.includes(x), `${where}: no ${x}`);
  assert.ok(!/formula_?(name|version|id)|materialId|material_?name|percentage|floorCode|\b[A-Z]+-\d{4}\b/i.test(s.replace(/"formulaLinked"/g, '')), `${where}: no formula or material field`);
};

test('E231: a feasible product is recommended from demand and capacity; a short one and an unlinked one are not', async () => {
  const ok = await product();
  for (let w = 0; w < 26; w++) await demand(ok.sku, 40, w * 7 + 1);
  const okBom = await bom(ok.sku, 100_000);
  await rule(ok.sku);
  const short = await product();
  for (let w = 0; w < 26; w++) await demand(short.sku, 40, w * 7 + 1);
  await bom(short.sku, 0);
  // planning.cover is one policy: re-publish with both SKUs answered.
  await policies.publish('planning.cover', { rules: [ok.sku, short.sku].map((s) => ({ id: 'tc-' + s, scope: 'global', when: [{ field: 'sku', op: 'eq', value: s }], then: { mode: 'dynamic' } })), hasDefault: false }, 'FIX-RP E231 rules', admin);
  const unlinked = await product({ formula: false });
  for (let w = 0; w < 4; w++) await demand(unlinked.sku, 5, w * 7 + 1);

  const all = await manufactureNext(sql(), { at: NOW });
  assert.equal(all.policy.published, true);
  assert.ok(all.capacity.measuredJobs >= 3, 'station times measured from finished jobs');
  assert.ok(all.capacity.stationDays != null && all.capacity.qcDays != null);
  assert.ok(all.capacity.pickFreeAt, 'the pick station free time is a date once measured');
  for (const k of ['PICK', 'VERIFY', 'MIX'] as const) assert.equal(typeof all.capacity.openJobsByStage[k], 'number');

  const a = all.items.find((i) => i.sku === ok.sku)!;
  assert.equal(a.status, 'SUGGEST');
  assert.ok(a.suggestedUnits > 0 && a.forecastPerWeek > 30);
  assert.equal(a.rawChecked, true);
  assert.equal(a.rawShortLines, 0);
  assert.equal(a.feasible, true, a.notFeasibleBecause.join('; '));
  assert.equal(a.earliestStartAt, all.capacity.pickFreeAt);
  assert.equal(Date.parse(a.readyBy!), Date.parse(a.earliestStartAt!) + a.leadDays! * DAY, 'ready = start on the floor + measured lead time');

  const b = all.items.find((i) => i.sku === short.sku)!;
  assert.equal(b.status, 'SUGGEST');
  assert.equal(b.rawShortLines, 1);
  assert.equal(b.feasible, false);
  assert.ok(b.notFeasibleBecause.some((r) => /raw line\(s\) short/.test(r)));

  const c = all.items.find((i) => i.sku === unlinked.sku)!;
  assert.equal(c.formulaLinked, false);
  assert.equal(c.feasible, false);

  // Feasible recommendations come first.
  assert.ok(all.items.findIndex((i) => i.sku === ok.sku) < all.items.findIndex((i) => i.sku === short.sku));
  noFormula('manufacture_next', all, [okBom.mat]);
});

test('E231: over the signed Facts route, with the caller\'s own RawProd grant; refused without it', async () => {
  const p = await product();
  for (let w = 0; w < 6; w++) await demand(p.sku, 12, w * 7 + 1);
  const staffId = await boundCaller('production:production_order:read');
  const { result, status } = await signedCall({ factKind: 'manufacture_next', params: { sku: p.sku }, caller: { staffId, roles: [] } });
  assert.equal(status, undefined, JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.equal(result.factKind, 'manufacture_next');
  const data = result.data as { items: Array<Record<string, unknown>>; capacity: Record<string, unknown>; asOf: string; policy: Record<string, unknown> };
  assert.deepEqual(Object.keys(data).sort(), ['asOf', 'capacity', 'items', 'policy']);
  assert.equal(data.items.length, 1);
  assert.deepEqual(Object.keys(data.items[0]!).sort(), [
    'availableUnits', 'earliestStartAt', 'feasible', 'forecastPerWeek', 'formulaLinked', 'holds', 'leadDays', 'notFeasibleBecause',
    'planBlocked', 'rawChecked', 'rawShortLines', 'rawUncheckedLines', 'readyBy', 'sku', 'status', 'suggestedUnits',
  ]);
  const stranger = await boundCaller('inventory:inventory_batch:read');
  const refused = await signedCall({ factKind: 'manufacture_next', params: {}, caller: { staffId: stranger, roles: ['owner'] } });
  assert.equal(refused.status, 403);
  assert.equal(refused.result.reason, 'forbidden');
});

test('E024: an order not on the floor gets a date from measured lead time, with its evidence and lateness', async () => {
  const p = await product();
  const ref = await demand(p.sku, 10, 1, null, 'ORD-E024-' + randomUUID().slice(0, 6), 1);
  const r = (await readyDate(sql(), ref, NOW))!;
  assert.equal(r.stage, 'NOT_PLANNED');
  assert.equal(r.basis, 'cover_lead_time');
  assert.ok(r.readyBy && Date.parse(r.readyBy) > NOW.getTime());
  assert.match(r.evidence, /measured from \d+ finished jobs/);
  assert.equal(r.atRisk, true, 'needed tomorrow, ready later: at risk');
  assert.ok(r.lateByDays >= 1);
  assert.equal(await readyDate(sql(), 'NO-SUCH-' + randomUUID()), null);
});

test('E024: an order on the floor reads the floor queue\'s own prediction; over the signed route too', async () => {
  const p = await product();
  const po = randomUUID();
  await sql()`insert into production.production_order (production_order_id, order_qty, status) values (${po}, 10, 'INPROGRESS')`;
  // Promised ten years out: this test is about WHICH prediction an on-floor job reads and how it is
  // worded, not about the floor being empty. In a full run other files leave ~75 open jobs on it, and
  // at a measured day per station a 60-day promise is correctly predicted late.
  const PROMISE_DAYS = 3650;
  const ref = await demand(p.sku, 10, 1, po, 'ORD-E024F-' + randomUUID().slice(0, 6), PROMISE_DAYS);
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, order_ref, promise_dt)
    values (${randomUUID()}, ${'TCF-' + randomUUID().slice(0, 8)}, ${po}, ${randomUUID()}, 'VERIFY', ${ref}, ${new Date(NOW.getTime() + PROMISE_DAYS * DAY).toISOString()})`;
  // As of now, not NOW: the floor queue reads its policy as of the instant it is given, and the
  // floor.queue default was published in before(), AFTER this file's NOW. Asked as of NOW, a fresh
  // database had no policy in force yet and the job was held.
  const at = new Date();
  const r = (await readyDate(sql(), ref, at))!;
  assert.equal(r.stage, 'ON_FLOOR');
  // Station times are measured (before()), so the floor queue predicts a finish for the job.
  assert.equal(r.basis, 'floor_prediction', r.evidence);
  assert.ok(Date.parse(r.readyBy!) > at.getTime());
  assert.match(r.evidence, /^On time: floor done in [\d.]+ days.*\(from \d+ measured jobs?\)\.$/);
  assert.equal(r.atRisk, false);
  const staffId = await boundCaller('production:production_order:read');
  const { result } = await signedCall({ factKind: 'ready_date', params: { orderRef: ref }, caller: { staffId, roles: [] } });
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.data as object).sort(), ['atRisk', 'basis', 'evidence', 'lateByDays', 'orderRef', 'readyBy', 'sku', 'stage']);
  noFormula('ready_date', result);
  const missing = await signedCall({ factKind: 'ready_date', params: { orderRef: 'NOPE-' + randomUUID() }, caller: { staffId, roles: [] } });
  assert.equal(missing.status, 404);
});
