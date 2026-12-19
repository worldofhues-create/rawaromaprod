/**
 * FA-11 (gap-audit rawprod.md, review-full.md CONFIRMED): Mix finish booked the batch at the sum of what
 * went IN (`producedMg = sum(actual_mg)`). Real output is lower (vessel hold-up, evaporation), so the oil
 * ledger held oil that did not exist, the loss showed only at the remnant count after packing, and an
 * order could end short with nobody told.
 *
 * Now the mixer weighs the batch off the mixer and enters it. The batch is booked at what came out
 * (never above what went in); input, output and yield are kept on the job; output heavier than the
 * inputs beyond the plant tolerance is refused (re-weigh); and output below what the order needs raises
 * a floor alert for the planner with the shortfall. Integer mg throughout.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchema, testClient, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { signedTyped } from '../../../test-support/typed-check-fixtures.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import type { VaultPort } from '../../../cluster-formula/src/vault-port.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { readLabelsOnHandOff } from '../../../test-support/handoff-fixtures.js';

const vault: VaultPort = { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } };
let codes: FloorCodeService;
let stations: FloorStationService;
let raw: FloorStationService;
const sql = () => testClient();
const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
const NAMES = ['Zephyr Absolute Test', 'Quillwood Isolate Test'];
const REVEAL = 'production:floor_mix:reveal_name';

const admin = principal({ roles: ['admin'], userId: uid() });
const proc = principal({ roles: ['procurement'], userId: uid(), permissions: ['masterdata:material:reveal'] });
const picker = principal({ roles: ['picker'], userId: uid(), permissions: [] });
const verifier = principal({ roles: ['verifier'], userId: uid(), permissions: [] });
let mixerA: ReturnType<typeof principal>;

async function user(role: string) {
  const id = uid();
  await sql()`insert into iam.role_master (role_code, role_name, status) values (${role}, ${role}, 'ACTIVE') on conflict (role_code) do nothing`;
  await sql()`insert into iam.user_master (user_id, user_name, email, is_active, status) values (${id}, ${'Mixer ' + tag()}, ${`m-${id.slice(0, 8)}@test.local`}, true, 'ACTIVE')`;
  await sql()`insert into iam.user_role_mapping (user_id, role_id, status) select ${id}, role_id, 'ACTIVE' from iam.role_master where role_code = ${role}`;
  return principal({ roles: [role], userId: id, permissions: ['production:floor_mix:write', REVEAL] });
}

before(async () => {
  await ensureSchema();
  codes = new FloorCodeService(sql());
  const db = productionDb();
  raw = new FloorStationService(sql(), codes, new PickingService(db, vault), new MixingService(db), new BatchService(db));
  stations = readLabelsOnHandOff(raw); // C31 (b); completeMix stays the real one below (raw)
  mixerA = await user('mixer');
});
after(closeTestClient);

async function gram() {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  return (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
}

/** A job at MIX with two material lines and one production note, picked and verified. */
async function jobAtMix(orderGrams = 1) {
  const t = tag();
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const fam = `fam_${t.toLowerCase()}`;
  await codes.setFamily({ familyCode: fam, familyName: `Family ${t}`, colourName: `Tone${letters}`, colourHex: '#2F5DFF' }, admin);
  const g = await gram();
  const mats: Array<{ id: string; code: string; lot: { barcode: string; bin: string } }> = [];
  for (const name of NAMES) {
    const id = uid();
    await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${'M-' + tag()}, ${name}, 'ACTIVE')`;
    const fc = await codes.assignCode(id, fam, proc);
    const rb = uid(), ib = uid(), bin = uid(), binCode = `PF-R-${tag()}`;
    await sql()`insert into location.bin_master (bin_id, bin_code, status) values (${bin}, ${binCode}, 'ACTIVE')`;
    await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status) values (${rb}, ${id}, ${'RM-' + tag()}, '2099-01-01', 'ACTIVE')`;
    await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${rb}, 'ACCEPT')`;
    await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status) values (${ib}, ${rb}, ${id}, ${bin}, 1000, ${g}, 'ACTIVE')`;
    mats.push({ id, code: fc.code, lot: { barcode: await codes.lotBarcode(ib, null), bin: binCode } });
  }
  const orderId = uid(), pl = uid();
  await sql()`insert into production.production_order (production_order_id, order_qty, uom_id, status) values (${orderId}, ${orderGrams}, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values (${pl}, ${orderId}, 'ACTIVE')`;
  for (const [i, m] of mats.entries()) {
    await sql()`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, issued_qty, uom_id, status) values (${uid()}, ${orderId}, ${m.id}, ${10 + i}, false, ${g}, 'ACTIVE')`;
    await sql()`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status, created_dt) values (${uid()}, ${pl}, ${m.id}, ${10 + i}, ${g}, 'ACTIVE', clock_timestamp())`;
  }
  const job = await stations.createJob(orderId, { steps: ['Stir 10 minutes'] }, admin);
  const lines = (await stations.pickView(job.floorJobId)).lines;
  for (const [i, l] of lines.entries()) await stations.pickLine(job.floorJobId, l.floorLineId, { bin: mats[i]!.lot.bin, barcode: mats[i]!.lot.barcode }, picker);
  await stations.completePick(job.floorJobId, { tote: `T-${tag()}` }, picker);
  for (const l of (await stations.verifyView(job.floorJobId)).lines) await stations.verifyLine(job.floorJobId, l.floorLineId, { actualMg: l.targetMg, ...(await signedTyped(l.targetMg, verifier)) }, verifier);
  await stations.completeVerify(job.floorJobId, verifier);
  return { job, mats };
}

async function mixed(orderGrams = 1) {
  const { job } = await jobAtMix(orderGrams); // lines of 10 g and 11 g: 21 g in
  await stations.assignMixer(job.floorJobId, mixerA.userId, admin);
  for (const st of (await stations.mixView(job.floorJobId)).steps) await stations.doStep(job.floorJobId, st.seq, mixerA);
  return job;
}

test('Mix finish without the weighed output is refused: the batch is booked at what came out', async () => {
  const job = await mixed();
  await assert.rejects(() => raw.completeMix(job.floorJobId, mixerA, { outputMg: 20.5 } as never), /Weigh the batch/);
  await assert.rejects(() => raw.completeMix(job.floorJobId, mixerA, { outputMg: 0 }), /Weigh the batch/);
});

test('an old cached screen that sends no output is told to update the app, and nothing is booked', async () => {
  const job = await mixed();
  await assert.rejects(() => raw.completeMix(job.floorJobId, mixerA, {} as never), /out of date.*reload/i);
  // What the controller hands over for an old client's empty body: { outputMg: b?.outputMg }.
  await assert.rejects(() => raw.completeMix(job.floorJobId, mixerA, { outputMg: undefined }), /out of date.*reload/i);
  await assert.rejects(() => raw.completeMix(job.floorJobId, mixerA, { outputMg: null } as never), /out of date.*reload/i);
  // Refused before anything was written: the job is still at MIX, nothing booked, no output on file.
  const [j] = await testClient()`select stage, output_mg, input_mg from production.floor_job where floor_job_id = ${job.floorJobId}`;
  assert.equal(j!.stage, 'MIX');
  assert.equal(j!.output_mg, null);
  assert.equal(j!.input_mg, null);
  // The same job then finishes normally from an updated screen.
  const done = await raw.completeMix(job.floorJobId, mixerA, { outputMg: 21_000 });
  assert.equal(done.bookedMg, 21_000);
});

test('the batch is booked at its weighed output; input, output and yield are kept on the job', async () => {
  const job = await mixed();
  const done = await raw.completeMix(job.floorJobId, mixerA, { outputMg: 20_160 });
  assert.equal(done.inputMg, 21_000);
  assert.equal(done.outputMg, 20_160);
  assert.equal(done.lossMg, 840);
  assert.equal(done.yieldPpm, 960_000);
  const [ob] = await sql()`select produced_qty::text as q from production.oil_batch_master where oil_batch_id = ${done.oilBatchId}`;
  assert.equal(Number(ob!.q), 20.16);
  const [fj] = await sql()`select input_mg::text as i, output_mg::text as o, output_by from production.floor_job where floor_job_id = ${job.floorJobId}`;
  assert.deepEqual([fj!.i, fj!.o, fj!.output_by], ['21000', '20160', mixerA.userId]);
});

test('heavier than everything that went in, beyond the tolerance: refused; within it, booked at the inputs', async () => {
  const job = await mixed();
  await assert.rejects(() => raw.completeMix(job.floorJobId, mixerA, { outputMg: 21_300 }), /more than the 21 g that went in/);
  const done = await raw.completeMix(job.floorJobId, mixerA, { outputMg: 21_100 }); // +100 mg at 1 % of 21 g (210 mg)
  assert.equal(done.outputMg, 21_100);
  assert.equal(done.bookedMg, 21_000, 'mass is never created in the ledger');
});

test('output below what the order needs raises a floor alert with the shortfall', async () => {
  const job = await mixed(21); // the order is for 21 g
  const done = await raw.completeMix(job.floorJobId, mixerA, { outputMg: 20_160 });
  assert.equal(done.shortMg, 840);
  const [a] = await sql()`select kind, title, body from platform.floor_alert where dedupe_key = ${'batch_short:' + job.floorJobId}`;
  assert.equal(a!.kind, 'BATCH_SHORT');
  assert.match(String(a!.body), /short by 0\.84 g/);
  const ok = await mixed(1);
  const d2 = await raw.completeMix(ok.floorJobId, mixerA, { outputMg: 20_160 });
  assert.equal(d2.shortMg, 0);
  assert.equal((await sql()`select 1 from platform.floor_alert where dedupe_key = ${'batch_short:' + ok.floorJobId}`).length, 0);
});

test('the Mix screen asks for the weighed output before finishing', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const w = readFileSync(join(root, 'web/ws-floor.js'), 'utf8');
  assert.match(w, /'\/mix\/complete', \{ method: 'POST', body: \{ outputMg:/);
});
