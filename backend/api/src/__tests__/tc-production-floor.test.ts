/**
 * FIX-RP — Test_Cases rows for the factory floor, on a real Postgres with the real station services
 * (the same flow as floor-stations.test.ts and stk-15-mixer-reveal.test.ts):
 *
 *   E088  released materials become station work: exact quantities in mg, the tolerance each is
 *         weighed to, and the route PICK -> VERIFY -> MIX, enforced in order.
 *   P12   minimum necessary disclosure per station: the picker sees no weight and no name, the
 *         verifier weights and codes but no name, the mixer codes, and one name, for the current
 *         step, only when assigned; no floor role holds a formula or Vault permission.
 *   E094  a floor user asking for the unrestricted formula is refused, and the refusal is recorded
 *         on the tamper-evident audit sink.
 *   E283  two active batches drawing on the same material: each batch is reserved its own lot
 *         stock, a station acts only on its own batch's lines, and no lot is over-allocated.
 *   E089  batches competing for the pick station: a feasible sequence, the ready batch ahead of
 *   P27   the one waiting on stock, each with a predicted finish (or a stated reason for none).
 *   P28   the batch goes to an available, qualified person: a mixer, not the one who picked or
 *   E095  verified it, with the fewest open batches; the system assigns it (auto-assign).
 *   E090  the assigned mixer becomes unavailable mid-batch: the batch is handed to an eligible
 *         mixer instead of being stranded.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { ensureSchema, testClient, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { signedTyped } from '../../../test-support/typed-check-fixtures.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import type { VaultPort } from '../../../cluster-formula/src/vault-port.js';
import { FormulasController } from '../../../cluster-formula/src/formulas/formulas.controller.js';
import { PermissionsGuard } from '../../../backend-kernel/src/edge/permissions.guard.js';
import type { SecurityAuditEntry } from '../../../backend-kernel/src/edge/security-audit-sink.js';
import { ROLES, FLOOR_ROLES, floorForbidden } from '../../../../scripts/ra-roles.js';
import { RA_PERMISSIONS } from '../../../../scripts/ra-permissions.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService, defaultTolerancePpm, toleranceMg } from '../floor/floor-station.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { readLabelsOnHandOff } from '../../../test-support/handoff-fixtures.js';

const vault: VaultPort = { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } };
const NAMES = ['Floor Test Secret Absolute', 'Floor Test Hidden Isolate'];
const REVEAL = 'production:floor_mix:reveal_name';
let codes: FloorCodeService;
let stations: FloorStationService;
let queue: FloorQueueService;
const sql = () => testClient();
const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
const grantOf = (code: string) => RA_PERMISSIONS.filter((p) => ROLES.find((r) => r.code === code)!.select(p));

const admin = principal({ roles: ['admin'], userId: uid() });
const proc = principal({ roles: ['procurement'], userId: uid(), permissions: ['masterdata:material:reveal'] });
let picker: ReturnType<typeof principal>, verifier: ReturnType<typeof principal>;

async function person(role: string, perms: string[] = []) {
  const id = uid();
  await sql()`insert into iam.role_master (role_code, role_name, status) values (${role}, ${role}, 'ACTIVE') on conflict (role_code) do nothing`;
  await sql()`insert into iam.user_master (user_id, user_name, email, is_active, status) values (${id}, ${role + ' ' + tag()}, ${`${role}-${id.slice(0, 8)}@test.local`}, true, 'ACTIVE')`;
  await sql()`insert into iam.user_role_mapping (user_id, role_id, status) select ${id}, role_id, 'ACTIVE' from iam.role_master where role_code = ${role}`;
  return principal({ roles: [role], userId: id, permissions: perms });
}
const mixerPerson = () => person('mixer', ['production:floor_mix:write', REVEAL]);

before(async () => {
  await ensureSchema();
  codes = new FloorCodeService(sql());
  const db = productionDb();
  stations = readLabelsOnHandOff(new FloorStationService(sql(), codes, new PickingService(db, vault), new MixingService(db), new BatchService(db))); // C31 (b): the next station reads the previous label
  queue = new FloorQueueService(sql(), new PolicyService(sql()), codes);
  picker = await person('picker');
  verifier = await person('verifier');
});
after(closeTestClient);

async function gram() {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  return (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
}
async function family() {
  const t = tag();
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const fam = `fam_${t.toLowerCase()}`;
  await codes.setFamily({ familyCode: fam, familyName: `Family ${t}`, colourName: `Tone${letters}`, colourHex: '#2F5DFF' }, admin);
  return fam;
}
async function material(fam: string, name: string) {
  const id = uid();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${'M-' + tag()}, ${name}, 'ACTIVE')`;
  return { id, code: (await codes.assignCode(id, fam, proc)).code };
}
async function lot(materialId: string, grams: number, expiry = '2099-01-01') {
  const g = await gram();
  const rb = uid(), ib = uid(), bin = uid(), binCode = `PF-T-${tag()}`;
  await sql()`insert into location.bin_master (bin_id, bin_code, status) values (${bin}, ${binCode}, 'ACTIVE')`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status) values (${rb}, ${materialId}, ${'RM-' + tag()}, ${expiry}, 'ACTIVE')`;
  await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${rb}, 'ACCEPT')`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status) values (${ib}, ${rb}, ${materialId}, ${bin}, ${grams}, ${g}, 'ACTIVE')`;
  return { inventoryBatchId: ib, barcode: await codes.lotBarcode(ib, null), bin: binCode };
}
async function order(lines: Array<{ materialId: string; grams: number }>) {
  const g = await gram();
  const orderId = uid(), pl = uid();
  await sql()`insert into production.production_order (production_order_id, order_qty, uom_id, status) values (${orderId}, 1, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values (${pl}, ${orderId}, 'ACTIVE')`;
  for (const l of lines) {
    // required_mg as the planner writes it (STK-7/STK-9): the line is reserved at planning from it.
    await sql()`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, required_mg, issued_qty, uom_id, status) values (${uid()}, ${orderId}, ${l.materialId}, ${l.grams}, ${Math.round(l.grams * 1000)}, false, ${g}, 'ACTIVE')`;
    await sql()`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status, created_dt) values (${uid()}, ${pl}, ${l.materialId}, ${l.grams}, ${g}, 'ACTIVE', clock_timestamp())`;
  }
  return orderId;
}
/** Two coded materials with a lot each, one order on them, opened on the floor. */
async function released() {
  const fam = await family();
  const mats = [await material(fam, NAMES[0]!), await material(fam, NAMES[1]!)];
  const lots = [await lot(mats[0]!.id, 1000), await lot(mats[1]!.id, 1000)];
  const orderId = await order([{ materialId: mats[0]!.id, grams: 125.5 }, { materialId: mats[1]!.id, grams: 2.25 }]);
  const job = await stations.createJob(orderId, { steps: ['Stir 10 minutes'] }, admin);
  return { mats, lots, orderId, job };
}
async function pickAll(r: Awaited<ReturnType<typeof released>>, who = picker) {
  const lines = (await stations.pickView(r.job.floorJobId)).lines;
  for (const [i, l] of lines.entries()) await stations.pickLine(r.job.floorJobId, l.floorLineId, { bin: r.lots[i]!.bin, barcode: r.lots[i]!.barcode }, who);
  await stations.completePick(r.job.floorJobId, { tote: `T-${tag()}` }, who);
}
async function verifyAll(jobId: string, who = verifier) {
  for (const l of (await stations.verifyView(jobId)).lines) await stations.verifyLine(jobId, l.floorLineId, { actualMg: l.targetMg, ...(await signedTyped(l.targetMg, who)) }, who);
  await stations.completeVerify(jobId, who);
}
const noNames = (what: string, v: unknown) => { const s = JSON.stringify(v); for (const n of NAMES) assert.ok(!s.includes(n), `${what} carries no material name`); };

test('E088: released materials become exact mg quantities, each with its tolerance, on the route PICK -> VERIFY -> MIX in order', async () => {
  const r = await released();
  assert.equal(r.job.lines, 2);
  assert.equal(r.job.steps, 3, 'one add step per line plus the production note');
  const lines = await sql()`select seq, target_mg::int as mg, tolerance_ppm::int as ppm from production.floor_line where floor_job_id = ${r.job.floorJobId} order by seq`;
  assert.deepEqual(lines.map((l) => [l.seq, l.mg]), [[1, 125500], [2, 2250]], 'the pick list quantity, exactly, in mg');
  for (const l of lines) assert.equal(l.ppm, defaultTolerancePpm());
  const [stage] = await sql()`select stage from production.floor_job where floor_job_id = ${r.job.floorJobId}`;
  assert.equal(stage!.stage, 'PICK');
  // The route is enforced: no verifying before the pick, no mixing before the verify.
  await assert.rejects(() => stations.verifyLine(r.job.floorJobId, uid(), { actualMg: 1 }, verifier), /not ready to verify/);
  const mixer = await mixerPerson();
  await assert.rejects(() => stations.doStep(r.job.floorJobId, 1, mixer));
  await pickAll(r);
  const v = await stations.verifyView(r.job.floorJobId);
  assert.deepEqual(v.lines.map((l) => [l.targetMg, l.toleranceMg]), [[125500, toleranceMg(125500, defaultTolerancePpm())], [2250, toleranceMg(2250, defaultTolerancePpm())]]);
  await verifyAll(r.job.floorJobId);
  const m = await stations.mixView(r.job.floorJobId);
  assert.deepEqual(m.steps.map((s) => s.seq), [1, 2, 3]);
  assert.match(m.steps[0]!.instruction, new RegExp(`^Add line 1: ${r.mats[0]!.code}`));
});

test('P12: each station sees only what its step needs; one name, to the assigned mixer, for the current step; no floor role holds formula access', async () => {
  const r = await released();
  const pv = await stations.pickView(r.job.floorJobId);
  noNames('pick view', pv);
  assert.ok(!/targetMg|125500|125\.5/.test(JSON.stringify(pv)), 'the picker sees no weight');
  await pickAll(r);
  const vv = await stations.verifyView(r.job.floorJobId);
  noNames('verify view', vv);
  assert.equal(vv.lines[0]!.targetMg, 125500, 'the verifier sees the weight it checks');
  await verifyAll(r.job.floorJobId);
  const mv = await stations.mixView(r.job.floorJobId);
  noNames('mix view', mv);
  const mixer = await mixerPerson(), other = await mixerPerson();
  await assert.rejects(() => stations.revealCurrentStep(r.job.floorJobId, {}, mixer), /no assigned mixer/);
  await stations.assignMixer(r.job.floorJobId, mixer.userId, admin);
  await assert.rejects(() => stations.revealCurrentStep(r.job.floorJobId, {}, other), /another mixer/);
  await assert.rejects(() => stations.revealCurrentStep(r.job.floorJobId, {}, picker), /Only a mixer/);
  await assert.rejects(() => stations.revealCurrentStep(r.job.floorJobId, { seq: 2 }, mixer), /Only the current step/);
  const shown = await stations.revealCurrentStep(r.job.floorJobId, {}, mixer);
  assert.equal(shown.name, NAMES[0]);
  assert.deepEqual(Object.keys(shown).sort(), ['code', 'jobNo', 'name', 'seq', 'shownUntil'], 'one name, no share, no weight');
  const log = await stations.revealLog(r.job.floorJobId);
  assert.equal(log.items.length, 1);
  noNames('reveal log', log);
  for (const role of FLOOR_ROLES) {
    const g = grantOf(role);
    assert.deepEqual(g.filter(floorForbidden), [], `${role} holds nothing forbidden`);
    assert.ok(!g.some((p) => /^vault:|^formula:/.test(p)), `${role} holds no vault or formula permission`);
  }
});

test('E094: a floor user asking for the unrestricted formula is refused, and the refusal is recorded', async () => {
  const recorded: SecurityAuditEntry[] = [];
  const guard = new PermissionsGuard(new Reflector(), { record: async (e: SecurityAuditEntry) => { recorded.push(e); } });
  const handler = (FormulasController.prototype as unknown as Record<string, unknown>).getActualFormula;
  for (const role of ['picker', 'verifier', 'mixer'] as const) {
    const user = principal({ roles: [role], userId: uid(), permissions: grantOf(role) });
    const ctx = { getHandler: () => handler, getClass: () => FormulasController, switchToHttp: () => ({ getRequest: () => ({ user, requestId: `req-${role}`, ip: '10.0.0.9' }) }) } as never;
    assert.throws(() => guard.canActivate(ctx), (e: unknown) => /forbidden|permission/i.test(String((e as Error).message ?? e)));
    await new Promise((res) => setImmediate(res));
    const row = recorded.find((x) => x.actorId === user.userId);
    assert.ok(row, `${role}'s refusal is recorded`);
    assert.deepEqual({ action: row!.action, result: row!.result, requestId: row!.requestId }, { action: 'security.permission.denied', result: 'refuse', requestId: `req-${role}` });
    assert.match(String(row!.reason), /formula:actual:read/);
  }
});

test('E283: two active batches on the same material each get their own lot stock; a station acts only on its own batch\'s lines', async () => {
  const fam = await family();
  const m = await material(fam, NAMES[0]!);
  const soon = await lot(m.id, 1000, '2098-01-01');
  const late = await lot(m.id, 1000, '2099-06-01');
  const a = await stations.createJob(await order([{ materialId: m.id, grams: 600 }]), {}, admin);
  const b = await stations.createJob(await order([{ materialId: m.id, grams: 600 }]), {}, admin);
  const la = (await stations.pickView(a.floorJobId)).lines[0]!;
  const lb = (await stations.pickView(b.floorJobId)).lines[0]!;
  assert.equal(la.takeLot!.barcode, soon.barcode, 'first batch: first-expiring lot');
  assert.equal(lb.takeLot!.barcode, late.barcode, 'second batch: the lot that still holds 600 g; 400 g left on the first is not enough');
  // A line of batch B cannot be picked through batch A.
  await assert.rejects(() => stations.pickLine(a.floorJobId, lb.floorLineId, { bin: late.bin, barcode: late.barcode }, picker));
  await stations.pickLine(a.floorJobId, la.floorLineId, { bin: soon.bin, barcode: soon.barcode }, picker);
  await stations.pickLine(b.floorJobId, lb.floorLineId, { bin: late.bin, barcode: late.barcode }, picker);
  // No lot is promised beyond what it holds.
  const held = await sql()`select ib.inventory_batch_id::text as id, ib.quantity_on_hand::float as on_hand,
                                  coalesce((select sum(r.reserved_qty) from inventory.stock_reservation r where r.inventory_batch_id = ib.inventory_batch_id and r.released_dt is null), 0)::float as reserved
                             from inventory.inventory_batch ib where ib.inventory_batch_id in (${soon.inventoryBatchId}, ${late.inventoryBatchId})`;
  for (const h of held) assert.ok(h.reserved <= h.on_hand, `lot ${h.id}: reserved ${h.reserved} g within ${h.on_hand} g`);
  // A third batch needing 600 g more cannot reach the floor: there is no lot left that holds it.
  const third = await order([{ materialId: m.id, grams: 600 }]);
  await assert.rejects(() => stations.createJob(third, {}, admin), /short of stock/);
});

test('E089 / P27: competing batches get a feasible sequence: the ready one ahead of the one waiting on stock, each with a predicted finish or a reason', async () => {
  const fam = await family();
  const stocked = await material(fam, NAMES[0]!), missing = await material(fam, NAMES[1]!);
  await lot(stocked.id, 1000);
  const t = tag();
  const mk = async (no: string, mat: string, promise: string) => {
    const id = uid();
    await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, promise_dt, created_dt) values (${id}, ${no}, ${uid()}, ${uid()}, ${promise}, clock_timestamp())`;
    await sql()`insert into production.floor_line (floor_job_id, material_pick_list_item_id, material_id, seq, target_mg) values (${id}, ${uid()}, ${mat}, 1, 5000)`;
    return id;
  };
  // The waiting job arrived first and is promised first; the ready one is still taken ahead of it.
  const waiting = await mk(`SQW-${t}`, missing.id, '2099-01-01T00:00:00Z');
  const ready = await mk(`SQR-${t}`, stocked.id, '2099-02-01T00:00:00Z');
  const q = await queue.queue('PICK');
  const w = q.items.find((i) => i.floorJobId === waiting)!, r = q.items.find((i) => i.floorJobId === ready)!;
  assert.equal(w.ready, false);
  assert.deepEqual(w.waitingOn, [missing.code]);
  assert.equal(r.ready, true);
  assert.notEqual(w.priority, 'HOLD', 'the default floor.queue rule answers for both');
  assert.notEqual(r.priority, 'HOLD');
  assert.ok(q.items.indexOf(r) < q.items.indexOf(w), 'the ready job is sequenced ahead of the one that cannot start');
  for (const j of [w, r]) {
    assert.ok(j.prediction === null || typeof j.prediction.explain === 'string');
    if (j.prediction) assert.ok(j.prediction.finishAt !== null || /Cannot predict|No station times/.test(j.prediction.explain), j.prediction.explain);
  }
  assert.equal(typeof q.pipeline.measuredJobs, 'number');
  noNames('queue', q);
});

test('P28 / E095: the system assigns the batch to an available, qualified mixer with the fewest open batches, never its picker or verifier', async () => {
  const busy = await mixerPerson(), free = await mixerPerson();
  // `busy` already holds an open batch at MIX.
  const first = await released();
  await pickAll(first); await verifyAll(first.job.floorJobId);
  await stations.assignMixer(first.job.floorJobId, busy.userId, admin);
  // Everyone else who is a mixer on this database is made unavailable for the comparison, except these two.
  const others = await sql()`select u.user_id::text as id from iam.user_master u join iam.user_role_mapping m on m.user_id = u.user_id join iam.role_master r on r.role_id = m.role_id
                              where r.role_code = 'mixer' and u.is_active and u.user_id not in (${busy.userId}, ${free.userId})`;
  await sql()`update iam.user_master set is_active = false where user_id::text = any(${others.map((o) => o.id)}::text[])`;
  try {
    const job = await released();
    await pickAll(job); await verifyAll(job.job.floorJobId);
    const view = await stations.mixAssignment(job.job.floorJobId);
    assert.equal(view.suggested?.userId, free.userId, 'the mixer with no open batch');
    const res = await stations.autoAssignMixer(job.job.floorJobId, admin);
    assert.equal(res.mixerAssignedTo, free.userId);
    assert.equal(res.changed, true);
    // Asked again, it stays with them.
    assert.equal((await stations.autoAssignMixer(job.job.floorJobId, admin)).changed, false);
    // Never the person who picked or verified it, even when they hold the mixer role too.
    const both = await mixerPerson();
    const third = await released();
    await pickAll(third, both);
    await verifyAll(third.job.floorJobId);
    await sql()`update iam.user_master set is_active = false where user_id in (${busy.userId}, ${free.userId})`;
    await assert.rejects(() => stations.autoAssignMixer(third.job.floorJobId, admin), /No available mixer/);
    await sql()`update iam.user_master set is_active = true where user_id in (${busy.userId}, ${free.userId})`;
  } finally {
    await sql()`update iam.user_master set is_active = true where user_id::text = any(${others.map((o) => o.id)}::text[])`;
  }
});

test('E090: the assigned mixer becomes unavailable mid-batch: the batch is handed to an eligible mixer, and the steps done stay done', async () => {
  const r = await released();
  await pickAll(r); await verifyAll(r.job.floorJobId);
  const away = await mixerPerson(), cover = await mixerPerson();
  await stations.assignMixer(r.job.floorJobId, away.userId, admin);
  await stations.doStep(r.job.floorJobId, 1, away);
  // While they are available, the batch stays theirs.
  await assert.rejects(() => stations.assignMixer(r.job.floorJobId, cover.userId, admin), /already being mixed/);
  await sql()`update iam.user_master set is_active = false where user_id = ${away.userId}`;
  const view = await stations.mixAssignment(r.job.floorJobId);
  assert.equal(view.assigned?.available, false, 'the screen says the holder is not available');
  assert.ok(view.suggested && view.suggested.userId !== away.userId);
  const res = await stations.autoAssignMixer(r.job.floorJobId, admin);
  assert.equal(res.changed, true);
  assert.notEqual(res.mixerAssignedTo, away.userId);
  assert.match(res.why, /not available/);
  const next = principal({ roles: ['mixer'], userId: res.mixerAssignedTo, permissions: ['production:floor_mix:write', REVEAL] });
  await assert.rejects(() => stations.doStep(r.job.floorJobId, 1, next), 'step 1 is already done and is not redone');
  await stations.doStep(r.job.floorJobId, 2, next);
  await stations.doStep(r.job.floorJobId, 3, next);
  const done = await stations.completeMix(r.job.floorJobId, next);
  assert.equal(done.stage, 'DONE');
  await assert.rejects(() => stations.doStep(r.job.floorJobId, 2, away), 'the unavailable mixer no longer moves it');
});
