/**
 * E090, E283 — jobs queue per station within their stage, on a real Postgres with the real station
 * services (the same flow as floor-stations.test.ts):
 *
 *   E090  a station becomes unavailable: its queued jobs move to an eligible station of the same stage
 *         and capability with their steps kept, or are held with a plain-words reason and never
 *         dropped; the system gives the station and a person can override it with a reason; every
 *         decision is on the station log; production is shown station by station.
 *   E283  ten batches put on the floor at once, each three times, and then worked through pick,
 *         verify and mix at once: each order is on the floor once, at one station per stage, no lot
 *         is promised or taken twice, and raw stock leaves exactly what the finished batches hold.
 *
 * Every station here carries a capability unique to this run, and every job here needs it, so a
 * station left by another file (or another run on the same database) can never take these jobs.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as productionSchema from '@ra/data-production';
import { ensureSchema, testClient, principal, closeTestClient, TEST_DATABASE_URL } from '../../../test-support/db.js';
import { signedTyped } from '../../../test-support/typed-check-fixtures.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import type { VaultPort } from '../../../cluster-formula/src/vault-port.js';
import { ConsumptionService } from '../consumption/consumption.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { StationQueueService } from '../floor/station-queue.service.js';
import { chooseStation, type StationLoad } from '../floor/station-queue.js';
import { PolicyService } from '../policy/policy.service.js';
import { readLabelsOnHandOff } from '../../../test-support/handoff-fixtures.js';

const vault: VaultPort = { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } };
const NAMES = ['Station Test Secret Absolute', 'Station Test Hidden Isolate', 'Station Test Third Accord'];
// Ten batches at once, each three times, need more connections than the shared harness client holds
// (a station write reads floor codes outside its own transaction). Its own pool, closed after.
const big = postgres(TEST_DATABASE_URL, { max: 40, prepare: false });
const sql = () => testClient();
const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
let codes: FloorCodeService, stations: FloorStationService, queue: FloorQueueService, board: StationQueueService, consumption: ConsumptionService;

const admin = principal({ roles: ['admin'], userId: uid() });
const proc = principal({ roles: ['procurement'], userId: uid(), permissions: ['masterdata:material:reveal'] });
const supervisor = principal({ roles: ['production_supervisor'], userId: uid(), permissions: ['production:floor_job:write'] });
const who = (role: string) => principal({ roles: [role], userId: uid() });
const mine: string[] = [];

before(async () => {
  await ensureSchema();
  codes = new FloorCodeService(big as never);
  const db = drizzle(big, { schema: productionSchema });
  stations = readLabelsOnHandOff(new FloorStationService(big as never, codes, new PickingService(db as never, vault), new MixingService(db as never), new BatchService(db as never))); // C31 (b): the next station reads the previous label
  queue = new FloorQueueService(big as never, new PolicyService(big as never), codes);
  board = new StationQueueService(big as never, queue);
  consumption = new ConsumptionService(big as never);
});
after(async () => {
  // Stations made here leave the pool, so no later file's job is queued at one (a note, not a delete:
  // the station log is append-only and names them).
  for (const id of mine) await board.setUnavailable(id, { reason: 'test run finished' }, supervisor).catch(() => undefined);
  await big.end();
  await closeTestClient();
});

async function gram() {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  return (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
}
async function family() {
  const t = tag();
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const fam = `st_${t.toLowerCase()}`;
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
  const rb = uid(), ib = uid(), bin = uid(), binCode = `ST-T-${tag()}`;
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
    await sql()`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, required_mg, issued_qty, uom_id, status, created_dt) values (${uid()}, ${orderId}, ${l.materialId}, ${l.grams}, ${Math.round(l.grams * 1000)}, false, ${g}, 'ACTIVE', clock_timestamp())`;
    await sql()`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status, created_dt) values (${uid()}, ${pl}, ${l.materialId}, ${l.grams}, ${g}, 'ACTIVE', clock_timestamp())`;
  }
  return orderId;
}
async function station(code: string, stage: string, capabilities: string[]) {
  const r = await board.addStation({ code, name: `${code} (test)`, stage, capabilities }, supervisor);
  mine.push(r.station.floorStationId);
  return r.station;
}
/** Pick every line of a job from the lot the screen names (the one planning reserved). */
async function pickAll(jobId: string, picker: ReturnType<typeof who>) {
  for (const l of (await stations.pickView(jobId)).lines) await stations.pickLine(jobId, l.floorLineId, { bin: l.takeLot!.bin!, barcode: l.takeLot!.barcode }, picker);
}
async function verifyAll(jobId: string, verifier: ReturnType<typeof who>) {
  for (const l of (await stations.verifyView(jobId)).lines) await stations.verifyLine(jobId, l.floorLineId, { actualMg: l.targetMg, ...(await signedTyped(l.targetMg, verifier)) }, verifier);
}
const onStation = async (jobId: string) => (await sql()`select floor_station_id::text as s, station_held_reason as held from production.floor_job where floor_job_id = ${jobId}`)[0] as { s: string | null; held: string | null };
const log = (jobId: string) => sql()`select kind, from_station_id::text as "from", to_station_id::text as "to", suggested_station_id::text as suggested, reason, by_system, actor
                                      from production.floor_station_event where floor_job_id = ${jobId} order by at, floor_station_event_id`;
const noNames = (what: string, v: unknown) => { const s = JSON.stringify(v); for (const n of NAMES) assert.ok(!s.includes(n), `${what} carries no material name`); };

test('E090: the system chooses the eligible station of the stage with the fewest jobs, and holds the job in words when none can take it', () => {
  const st = (code: string, queued: number, capabilities: string[], status: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE', reason: string | null = null): StationLoad =>
    ({ floor_station_id: code, station_code: code, name: code, stage: 'MIX', capabilities, status, status_reason: reason, queued });
  assert.deepEqual(chooseStation([], 'MIX', [], 'J-1'), { mode: 'STAGE' }, 'a stage with no station queues by stage, as before');
  const c = chooseStation([st('MIX-1', 3, ['heated']), st('MIX-2', 1, ['heated']), st('MIX-3', 0, [])], 'MIX', ['heated'], 'J-1');
  assert.equal(c.mode, 'STATION');
  assert.equal(c.mode === 'STATION' && c.station.station_code, 'MIX-2', 'MIX-3 has fewer jobs but cannot heat');
  const tie = chooseStation([st('MIX-B', 1, []), st('MIX-A', 1, [])], 'MIX', [], 'J-1');
  assert.equal(tie.mode === 'STATION' && tie.station.station_code, 'MIX-A', 'a tie goes by station code, so the answer is the same every time');
  const held = chooseStation([st('MIX-1', 0, ['heated'], 'UNAVAILABLE', 'pump seal leaking'), st('MIX-3', 0, [])], 'MIX', ['heated'], 'J-7');
  assert.equal(held.mode, 'HELD');
  const reason = held.mode === 'HELD' ? held.reason : '';
  assert.match(reason, /^No available mix station can do heated\./);
  assert.match(reason, /MIX-1 is unavailable: pump seal leaking\./);
  assert.match(reason, /MIX-3 cannot do heated, which this job needs\./);
  assert.match(reason, /J-7 is held: nothing on it is lost/);
  const none = chooseStation([st('MIX-1', 0, [], 'UNAVAILABLE', 'cleaning')], 'MIX', [], 'J-8');
  assert.match(none.mode === 'HELD' ? none.reason : '', /^No mix station is available\. MIX-1 is unavailable: cleaning\./);
});

test('E090: a mixing station goes down mid-batch: the batch moves to an eligible station of the same stage and capability, steps kept; with none left it is held, never dropped', async () => {
  const t = tag(), heat = `heated_${t.toLowerCase()}`;
  const m1 = await station(`M1-${t}`, 'MIX', [heat]);
  const m2 = await station(`M2-${t}`, 'MIX', [heat, 'large_vessel']);
  const m3 = await station(`M3-${t}`, 'MIX', []); // same stage, cannot heat
  const fam = await family();
  const mats = [await material(fam, NAMES[0]!), await material(fam, NAMES[1]!)];
  await lot(mats[0]!.id, 1000); await lot(mats[1]!.id, 1000);
  const job = await stations.createJob(await order([{ materialId: mats[0]!.id, grams: 125.5 }, { materialId: mats[1]!.id, grams: 2.25 }]), { steps: ['Stir 10 minutes'], stationNeeds: { MIX: [heat] } }, admin);
  const picker = who('picker'), verifier = who('verifier'), mixer = who('mixer');
  await pickAll(job.floorJobId, picker);
  await stations.completePick(job.floorJobId, { tote: `T-${t}` }, picker);
  await verifyAll(job.floorJobId, verifier);
  const toMix = await stations.completeVerify(job.floorJobId, verifier);
  assert.equal(toMix.station.result, 'STATION', 'the system queues the batch at a mixing station');
  const first = (await onStation(job.floorJobId)).s;
  assert.ok(first === m1.floorStationId || first === m2.floorStationId, 'at a station that can heat');
  const [down, other] = first === m1.floorStationId ? [m1, m2] : [m2, m1];
  await stations.doStep(job.floorJobId, 1, mixer);

  // A reason is required to take a station out.
  await assert.rejects(() => board.setUnavailable(down.floorStationId, { reason: '' }, supervisor), /Say why/);
  const out = await board.setUnavailable(down.floorStationId, { reason: 'agitator motor tripped' }, supervisor);
  assert.equal(out.station.status, 'UNAVAILABLE');
  // (A job of another file, needing nothing, may share the station; only this batch is asserted.)
  const ours = <T extends { floorJobId: string }>(xs: T[]) => xs.filter((x) => x.floorJobId === job.floorJobId);
  assert.deepEqual(ours(out.moved).map((m) => [m.jobNo, m.to]), [[job.jobNo, other.code]], 'to the other heated vessel, not the one that cannot heat');
  assert.equal((await onStation(job.floorJobId)).s, other.floorStationId);
  // Steps kept: step 1 stays done, nobody redoes it, and the batch carries on from step 2.
  await assert.rejects(() => stations.doStep(job.floorJobId, 1, mixer), /already done/);
  await stations.doStep(job.floorJobId, 2, mixer);
  const moved = (await log(job.floorJobId)).filter((e) => e.kind === 'JOB_MOVED');
  assert.equal(moved.length, 1);
  assert.deepEqual([moved[0]!.from, moved[0]!.to, moved[0]!.by_system, moved[0]!.actor], [down.floorStationId, other.floorStationId, true, supervisor.userId]);
  assert.match(String(moved[0]!.reason), new RegExp(`${down.code} is unavailable: agitator motor tripped\\.`));

  // The last heated vessel goes too: the batch is held in words, and is still there.
  const out2 = await board.setUnavailable(other.floorStationId, { reason: 'cleaning between allergen runs' }, supervisor);
  assert.deepEqual(ours(out2.moved), []);
  assert.equal(ours(out2.held).length, 1);
  assert.match(ours(out2.held)[0]!.reason, new RegExp(`^No available mix station can do ${heat}\\.`));
  assert.match(ours(out2.held)[0]!.reason, new RegExp(`${m3.code} cannot do ${heat}, which this job needs\\.`));
  const h = await onStation(job.floorJobId);
  assert.equal(h.s, null);
  assert.equal(h.held, ours(out2.held)[0]!.reason);
  const [still] = await sql()`select stage, (select count(*)::int from production.floor_mix_step s where s.floor_job_id = j.floor_job_id and s.done_dt is not null) as done from production.floor_job j where floor_job_id = ${job.floorJobId}`;
  assert.deepEqual([still!.stage, still!.done], ['MIX', 2], 'held, not dropped: same stage, both steps still done');
  const b = await board.board();
  const mixStage = b.stages.find((s) => s.stage === 'MIX')!;
  assert.ok(mixStage.held.some((x) => x.floorJobId === job.floorJobId && x.reason === h.held), 'the board lists it as held, with the reason');
  assert.ok(!mixStage.stations.some((s) => s.jobs.some((x) => x.floorJobId === job.floorJobId)), 'and at no station');
  // Marking it again is no second status change, and finishes any replan left over (nothing here).
  const again = await board.setUnavailable(other.floorStationId, { reason: 'still cleaning' }, supervisor);
  assert.equal(again.alreadyUnavailable, true);

  // A vessel comes back: the held batch is placed on it by the system.
  const back = await board.setAvailable(down.floorStationId, {}, supervisor);
  assert.deepEqual(ours(back.queued).map((q) => [q.jobNo, q.station]), [[job.jobNo, down.code]]);
  assert.equal((await onStation(job.floorJobId)).held, null);
  await stations.doStep(job.floorJobId, 3, mixer);
  const done = await stations.completeMix(job.floorJobId, mixer);
  assert.equal(done.stage, 'DONE');
  const kinds = (await log(job.floorJobId)).map((e) => e.kind);
  assert.deepEqual(kinds.slice(-3), ['JOB_MOVED', 'JOB_HELD', 'JOB_QUEUED'], 'moved, held, placed again: every step on the log');
  noNames('station log', await log(job.floorJobId));
  noNames('board', b);
});

test('E090: the system gives the station, a person overrides it with a reason, only to a station that can take the job, and the system does not undo it', async () => {
  const t = tag(), cap = `pick_${t.toLowerCase()}`;
  const p1 = await station(`P1-${t}`, 'PICK', [cap]);
  const p2 = await station(`P2-${t}`, 'PICK', [cap]);
  const p3 = await station(`P3-${t}`, 'PICK', []);
  const fam = await family();
  const m = await material(fam, NAMES[2]!);
  await lot(m.id, 1000);
  const a = await stations.createJob(await order([{ materialId: m.id, grams: 10 }]), { stationNeeds: { pick: [cap] } }, admin);
  assert.equal(a.station.result, 'STATION');
  const view = await board.jobStation(a.floorJobId);
  assert.ok(view.station && [p1.code, p2.code].includes(view.station.code), 'the system put it at a station that has what it needs');
  assert.deepEqual(view.needs, [cap]);
  assert.equal(view.stations.find((s) => s.code === p3.code)!.cannot, `${p3.code} cannot do ${cap}, which this job needs.`);
  const target = view.station!.code === p1.code ? p2 : p1;
  // No reason, no override; never to a station that cannot take it.
  await assert.rejects(() => board.overrideStation(a.floorJobId, { stationId: target.floorStationId, reason: '' }, supervisor), /Say why/);
  await assert.rejects(() => board.overrideStation(a.floorJobId, { stationId: p3.floorStationId, reason: 'closer to the door' }, supervisor), /cannot do/);
  const o = await board.overrideStation(a.floorJobId, { stationId: target.floorStationId, reason: 'P-bench operator trained on this family' }, supervisor);
  assert.equal(o.station, target.code);
  const [ev] = (await log(a.floorJobId)).filter((e) => e.kind === 'JOB_OVERRIDE');
  assert.equal(ev!.by_system, false);
  assert.equal(ev!.actor, supervisor.userId);
  assert.match(String(ev!.reason), /^P-bench operator trained on this family \(the system's choice was /);
  // A needs change that the overridden station still meets keeps the person's choice.
  const kept = await board.setNeeds(a.floorJobId, { stage: 'PICK', capabilities: [cap] }, supervisor);
  assert.equal(kept.placement?.station, target.code);
  // Production, station by station: the job is in its station's queue, the next one up if it is the only one.
  const b = await board.board();
  const at = b.stages.find((s) => s.stage === 'PICK')!.stations.find((s) => s.floorStationId === target.floorStationId)!;
  assert.ok(at.jobs.some((j) => j.jobNo === a.jobNo), 'listed at the station a person chose');
  assert.ok(at.next && at.jobs.some((j) => j.floorJobId === at.next!.floorJobId), 'the station says which of its own jobs is next');
  assert.deepEqual(at.jobs.map((j) => j.position), at.jobs.map((_, n) => n + 1), 'numbered within the station');
  assert.deepEqual(b.stages.find((s) => s.stage === 'PICK')!.byStage, [], 'a stage with stations has no stage-only queue');
  // A needs change the station cannot meet moves it, and says why.
  const cap2 = `${cap}_x`;
  const moved = await board.setNeeds(a.floorJobId, { stage: 'PICK', capabilities: [cap2] }, supervisor);
  assert.equal(moved.placement?.result, 'HELD');
  assert.match(String(moved.placement?.why), new RegExp(`cannot do ${cap2}`));
});

test('E283: ten batches put on the floor at once, each three times, then picked, verified and mixed at once: one job each, one station per stage, no lot taken twice, raw out equals finished in', async () => {
  const t = tag(), cap = `e283_${t.toLowerCase()}`;
  const pickS = [await station(`EP1-${t}`, 'PICK', [cap]), await station(`EP2-${t}`, 'PICK', [cap]), await station(`EP3-${t}`, 'PICK', [cap])];
  const verS = [await station(`EV1-${t}`, 'VERIFY', [cap]), await station(`EV2-${t}`, 'VERIFY', [cap])];
  const mixS = [await station(`EM1-${t}`, 'MIX', [cap]), await station(`EM2-${t}`, 'MIX', [cap])];
  const fam = await family();
  const mats = [await material(fam, NAMES[0]!), await material(fam, NAMES[1]!), await material(fam, NAMES[2]!)];
  // Two lots per material, each holding exactly five batches' worth: ten batches use every gram, so a
  // gram promised twice would leave some batch short.
  const per = [40, 25, 10];
  const lots = mats.map((m, i) => [lot(m.id, per[i]! * 5, '2098-01-01'), lot(m.id, per[i]! * 5, '2099-01-01')]);
  const lotIds = (await Promise.all(lots.flat())).map((l) => l.inventoryBatchId);
  // Each order names the three materials in a different order, so their lots are reached in a different order.
  const orders: string[] = [];
  for (let i = 0; i < 10; i++) {
    const rot = [0, 1, 2].map((k) => (k + i) % 3);
    orders.push(await order(rot.map((k) => ({ materialId: mats[k]!.id, grams: per[k]! }))));
  }
  const opened = await Promise.allSettled(orders.flatMap((o) => [0, 1, 2].map(() => stations.createJob(o, { stationNeeds: { PICK: [cap], VERIFY: [cap], MIX: [cap] } }, admin))));
  const ok = opened.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<FloorStationService['createJob']>>>).value);
  const refused = opened.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason?.message ?? r));
  assert.equal(ok.length, 10, `one job per order; refusals: ${refused.join(' | ')}`);
  for (const m of refused) assert.match(m, /already on the floor|a moment ago by another request/, 'every second and third attempt is refused as already on the floor, in words');
  const jobs = await sql()`select floor_job_id::text as id, production_order_id::text as o, floor_station_id::text as s, station_held_reason as held from production.floor_job where production_order_id = any(${orders}::uuid[])`;
  assert.equal(jobs.length, 10);
  assert.equal(new Set(jobs.map((j) => j.o)).size, 10);

  // Material: every line reserved once, on one lot; no lot promised beyond what it holds.
  const lines = await sql()`select production_order_id::text as o, reserved_mg::int as mg, reserved_batch_id::text as lot, required_mg::int as need from production.production_order_ingredients where production_order_id = any(${orders}::uuid[])`;
  assert.equal(lines.length, 30);
  for (const l of lines) assert.ok(l.mg === l.need && l.lot, 'each line reserved in full on one lot');
  const res = await sql()`select reserved_for_document_id::text as o, inventory_batch_id::text as lot, reserved_qty::float as g from inventory.stock_reservation where reserved_for_document_id = any(${orders}::uuid[]) and released_dt is null`;
  assert.equal(res.length, 30, 'three reservations per order, none doubled by the repeated attempts');
  for (const id of lotIds) {
    const [{ on } = { on: 0 }] = await sql()`select quantity_on_hand::float as on from inventory.inventory_batch where inventory_batch_id = ${id}`;
    const held = res.filter((r) => r.lot === id).reduce((a, r) => a + r.g, 0);
    assert.equal(held, on, `lot ${id}: promised exactly what it holds, never more`);
  }
  // An eleventh batch finds nothing free.
  const eleventh = await order([{ materialId: mats[0]!.id, grams: per[0]! }]);
  await assert.rejects(() => stations.createJob(eleventh, {}, admin), /short of stock/);

  // Stations: every job at one of this run's pick stations, placed once, none held.
  const stageEvents = async (stage: string) => sql()`select floor_job_id::text as j, kind, to_station_id::text as "to" from production.floor_station_event where floor_job_id = any(${jobs.map((j) => j.id)}::uuid[]) and stage = ${stage}`;
  const ids = (xs: Array<{ floorStationId: string }>) => new Set(xs.map((x) => x.floorStationId));
  for (const j of jobs) { assert.equal(j.held, null); assert.ok(ids(pickS).has(j.s), 'at one of the pick stations'); }
  assert.deepEqual((await stageEvents('PICK')).map((e) => e.kind).sort(), Array(10).fill('JOB_QUEUED'), 'placed once each');
  const load = pickS.map((s) => jobs.filter((j) => j.s === s.floorStationId).length);
  assert.ok(Math.max(...load) - Math.min(...load) <= 1, `spread over the pick stations, fewest first: ${load.join('/')}`);

  // The floor works all ten at once; every finishing step is sent three times.
  const thrice = async <T>(f: () => Promise<T>) => {
    const r = await Promise.allSettled([f(), f(), f()]);
    const won = r.filter((x) => x.status === 'fulfilled');
    assert.equal(won.length, 1, `exactly one of three goes through: ${r.filter((x) => x.status === 'rejected').map((x) => String((x as PromiseRejectedResult).reason?.message)).join(' | ')}`);
    return (won[0] as PromiseFulfilledResult<T>).value;
  };
  const made = await Promise.all(jobs.map(async (j, i) => {
    const picker = who('picker'), verifier = who('verifier'), mixer = who('mixer');
    await pickAll(j.id, picker);
    await thrice(() => stations.completePick(j.id, { tote: `E${t}-${i}` }, picker));
    await verifyAll(j.id, verifier);
    await thrice(() => stations.completeVerify(j.id, verifier));
    for (const s of (await stations.mixView(j.id)).steps) await stations.doStep(j.id, s.seq, mixer);
    return thrice(() => stations.completeMix(j.id, mixer));
  }));
  assert.equal(new Set(made.map((m) => m.oilBatchId)).size, 10, 'ten finished batches, one per job');
  for (const [stage, set] of [['VERIFY', verS], ['MIX', mixS]] as const) {
    const ev = await stageEvents(stage);
    assert.deepEqual(ev.map((e) => e.kind).sort(), Array(10).fill('JOB_QUEUED'), `placed once each at ${stage}`);
    for (const e of ev) assert.ok(ids(set).has(e.to), `at one of this run's ${stage} stations`);
  }
  const after = await sql()`select floor_station_id::text as s from production.floor_job where floor_job_id = any(${jobs.map((j) => j.id)}::uuid[])`;
  for (const a of after) assert.ok(ids(mixS).has(a.s), 'each mixed at one of the mixing stations');

  // Raw and finished stock move together through the formula: each lot gave exactly what the batches
  // that picked it weighed in, every lot is now empty, and each batch holds exactly its lines.
  for (let n = 0; n < 5; n++) await (consumption as unknown as { drain(): Promise<void> }).drain();
  const picked = await sql()`select fl.picked_batch_id::text as lot, fl.actual_mg::int as mg, fj.oil_batch_id::text as batch from production.floor_line fl join production.floor_job fj on fj.floor_job_id = fl.floor_job_id where fj.floor_job_id = any(${jobs.map((j) => j.id)}::uuid[])`;
  assert.equal(picked.length, 30);
  for (const id of lotIds) {
    const [{ on } = { on: -1 }] = await sql()`select quantity_on_hand::float as on from inventory.inventory_batch where inventory_batch_id = ${id}`;
    const took = picked.filter((p) => p.lot === id).reduce((a, p) => a + p.mg, 0);
    assert.equal(on, 0, `lot ${id}: every gram went into a batch (${took} mg picked), nothing taken twice`);
  }
  for (const m of made) {
    const mine = picked.filter((p) => p.batch === m.oilBatchId);
    const [ob] = await sql()`select coalesce(sum(delta_mg), 0)::int as mg from production.oil_batch_movement where oil_batch_id = ${m.oilBatchId} and kind = 'MADE'`;
    assert.equal(ob!.mg, mine.reduce((a, p) => a + p.mg, 0), 'the finished batch holds exactly what its lines weighed');
    const cons = await sql()`select consumed_for_document_id::text as lot from production.oil_batch_consumption where oil_batch_id = ${m.oilBatchId}`;
    assert.deepEqual(cons.map((c) => c.lot).sort(), mine.map((p) => p.lot).sort(), 'and names the lot each line came from');
  }
  const open = await sql()`select count(*)::int as n from inventory.stock_reservation where reserved_for_document_id = any(${orders}::uuid[]) and released_dt is null`;
  assert.equal(open[0]!.n, 0, 'every reservation was consumed by its own issue');
});
