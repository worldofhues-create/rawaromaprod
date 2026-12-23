/**
 * FOUR-STATIONS: Receive, Test, Pick and Verify reach RAW OS for the batch made for an order. Real Postgres,
 * the real floor stations, the real relay; what is sent is run through ALEMBIC's own parser (verbatim copy).
 *
 *   - each station's time is the record's own: the job's pick and verify, and the LATEST receipt and the
 *     LATEST release among the raw lots the batch used; sent once, to every requirement the run serves;
 *   - receive and test are held back unless EVERY lot has one, and never borrow another station's time;
 *   - the payload is { station, at } and nothing else; no lot, material, supplier, quantity or person;
 *   - off by default (an older RAW OS refuses the type), and what happened while off is sent once on;
 *   - a refused station fact never holds up the requirement's own events.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID as uid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import { BRIDGE_SEND_ENV, emitBridgeToRequirement } from '@core/backend-kernel';
import { bridge } from '@core/contracts';
import { drizzle } from 'drizzle-orm/postgres-js';
import { ensureSchema, testClient, bridgeDb, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { signedTyped } from '../../../test-support/typed-check-fixtures.js';
import { readLabelsOnHandOff } from '../../../test-support/handoff-fixtures.js';
import { requirement } from '../../../test-support/produce-fixtures.js';
import { parseStationReached } from '../../../test-support/alembic-prom.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { StationFactSweepService } from '../produce/station-fact-sweep.service.js';
import { BridgeRelayService } from '../bridge/relay.service.js';
import { sealSecret } from '../bridge/secret-box.js';

const sql = () => testClient();
const TYPE = 'production.station.reached';
const NAME = 'Bergamot oil', VENDOR = 'Vendor Secret Ltd';
const who = (role: string, permissions: string[] = []) => principal({ roles: [role], userId: uid(), permissions } as never);
const admin = who('admin'), proc = who('procurement', ['masterdata:material:reveal']), picker = who('picker'), verifier = who('verifier'), mixer = who('mixer');
let codes: FloorCodeService, stations: FloorStationService, batches: BatchService, sweep: StationFactSweepService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  const db = productionDb();
  codes = new FloorCodeService(sql());
  batches = new BatchService(db);
  stations = readLabelsOnHandOff(new FloorStationService(sql(), codes,
    new PickingService(db, { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } } as never), new MixingService(db), batches));
  sweep = new StationFactSweepService(sql());
});
beforeEach(() => { process.env[BRIDGE_SEND_ENV] = TYPE; });
after(async () => { delete process.env[BRIDGE_SEND_ENV]; await closeTestClient(); });

const RECEIVED = ['2026-12-01T05:00:00.000Z', '2026-12-03T09:30:00.000Z'] as const;
const RELEASED = ['2026-12-05T07:00:00.000Z', '2026-12-04T11:00:00.000Z'] as const; // the later receipt was released first

async function gram(): Promise<string> {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  return (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
}
async function material(): Promise<string> {
  const id = uid(), t = id.slice(0, 6), letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  await codes.setFamily({ familyCode: `fs_${t}`, familyName: `Family ${t}`, colourName: `Tone${letters}`, colourHex: '#E8C547' }, admin);
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${'M-' + t}, ${NAME}, 'ACTIVE')`;
  await codes.assignCode(id, `fs_${t}`, proc);
  return id;
}
type LotOpts = { received?: string | null; grnDate?: string; grnStatus?: string; released?: string | null; legacy?: string | null };
/** A raw lot QC accepted. `received: null` = no goods receipt on file; `released: null` = accepted with no dated release. */
async function lot(materialId: string, o: LotOpts = {}) {
  const rb = uid(), ib = uid(), bin = uid(), insp = uid();
  let item: string | null = null;
  if (o.received !== null) {
    const grn = uid(), at = o.received ?? RECEIVED[0]; item = uid();
    await sql()`insert into inventory.grn_master (grn_id, grn_number, vendor_id, grn_date, status, created_dt) values (${grn}, ${VENDOR + grn.slice(0, 6)}, ${uid()}, ${o.grnDate ?? null}, ${o.grnStatus ?? 'RECEIVED'}, ${at})`;
    await sql()`insert into inventory.grn_items (grn_item_id, grn_id, material_id, received_qty) values (${item}, ${grn}, ${materialId}, 1000)`;
  }
  await sql()`insert into location.bin_master (bin_id, bin_code, status) values (${bin}, ${'FS-' + bin.slice(0, 8)}, 'ACTIVE')`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, grn_item_id, material_id, batch_number, expiry_date, status, created_dt) values (${rb}, ${item}, ${materialId}, ${'RM-' + rb.slice(0, 8)}, '2099-01-01', 'RELEASED', '2026-12-01T05:00:00Z')`;
  await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result, created_dt) values (${insp}, ${rb}, 'ACCEPT', '2026-12-03T10:00:00Z')`;
  const released = o.released === undefined ? RELEASED[0] : o.released;
  if (released) await sql()`insert into quality.qc_disposition (qc_inspection_id, disposition_code, disposed_dt) values (${insp}, 'ACCEPT', ${released})`;
  if (o.legacy !== undefined) await sql()`insert into inventory.lot_qc_event (rm_batch_id, event, detail, actor, at, released_at, source) values (${rb}, 'LEGACY_RELEASE', 'legacy', 'test', '2026-12-06T00:00:00Z', ${o.legacy}, 'test')`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status) values (${ib}, ${rb}, ${materialId}, ${bin}, 1000, ${await gram()}, 'ACTIVE')`;
  await codes.lotBarcode(ib, null);
  return { ib, rb };
}
/** A two-line order made for `reqs` ALEMBIC requirements, one lot per line. */
async function order(lots: [LotOpts, LotOpts], reqs = 1) {
  const orderId = uid(), pl = uid(), g = await gram();
  await sql()`insert into production.production_order (production_order_id, order_qty, uom_id, status) values (${orderId}, 1, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values (${pl}, ${orderId}, 'ACTIVE')`;
  const used = [];
  for (const o of lots) {
    const m = await material();
    used.push(await lot(m, o));
    await sql()`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, issued_qty, uom_id, status) values (${uid()}, ${orderId}, ${m}, 10, false, ${g}, 'ACTIVE')`;
    await sql()`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status, created_dt) values (${uid()}, ${pl}, ${m}, 10, ${g}, 'ACTIVE', clock_timestamp())`;
  }
  const rs = [];
  for (let i = 0; i < reqs; i++) {
    const r = await requirement({ sku: `FS-${uid().slice(0, 8)}` });
    await sql()`update bridge.production_requirement set production_order_id = ${orderId} where alembic_requirement_id = ${r.id}`;
    rs.push(r);
  }
  return { orderId, reqs: rs, used };
}
async function pickAll(jobId: string) {
  for (const l of (await stations.pickView(jobId)).lines) await stations.pickLine(jobId, l.floorLineId, { bin: l.takeLot!.bin!, barcode: l.takeLot!.barcode }, picker);
  await stations.completePick(jobId, { tote: `T-${uid().slice(0, 8)}` }, picker);
}
async function verifyAll(jobId: string) {
  for (const l of (await stations.verifyView(jobId)).lines) await stations.verifyLine(jobId, l.floorLineId, { actualMg: l.targetMg, ...(await signedTyped(l.targetMg, verifier)) }, verifier);
  await stations.completeVerify(jobId, verifier);
}
const facts = async (correlationId: string) => Array.from(await sql()`select payload, aggregate_id::text as aggregate from bridge.outbox where type = ${TYPE} and payload->>'_correlation_id' = ${correlationId} order by seq`) as unknown as Array<{ payload: Record<string, any>; aggregate: string }>;
const times = async (r: { correlationId: string }) => Object.fromEntries((await facts(r.correlationId)).map((f) => [f.payload.station, f.payload.at]));
const jobTimes = async (jobId: string) => {
  const [j] = await sql()`select (extract(epoch from picked_dt) * 1000)::float8 as p, (extract(epoch from verified_dt) * 1000)::float8 as v from production.floor_job where floor_job_id = ${jobId}`;
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return { pick: iso(j!.p as number | null), verify: iso(j!.v as number | null) };
};

test('the shared fixture is what RawProd sends and ALEMBIC parses; any other key is refused on both sides', () => {
  const f = JSON.parse(readFileSync(new URL('../../../test-support/fixtures/station-reached.json', import.meta.url), 'utf8'));
  assert.deepEqual(bridge.checkStationReachedWire(f), []);
  assert.ok(parseStationReached(f).ok);
  for (const extra of [{ lot: 'RM-1' }, { material: NAME }, { qty_mg: 1 }, { by: 'x' }, { batch_no: 'B-1' }]) {
    assert.equal(bridge.checkStationReachedWire({ ...f, ...extra }).length, 1, JSON.stringify(extra));
    assert.equal(parseStationReached({ ...f, ...extra }).ok, false, JSON.stringify(extra));
  }
  assert.deepEqual(bridge.checkStationReachedWire({ station: 'compound' as never, at: '2026-12-10' }), ['station', 'at']);
});

test('nothing before the pick; then the pick with the latest receipt and release of the lots picked; then the verify; each once, to every requirement of the run', async () => {
  const o = await order([{ received: RECEIVED[0], released: RELEASED[0] }, { received: RECEIVED[1], released: RELEASED[1] }], 2);
  await sweep.sweep(o.reqs[0]!.id);
  assert.deepEqual(await times(o.reqs[0]!), {}, 'planned is not picked');
  const { floorJobId } = await stations.createJob(o.orderId, {}, admin);
  await sweep.sweep(o.reqs[0]!.id);
  assert.deepEqual(await times(o.reqs[0]!), {}, 'on the floor is not picked');
  await pickAll(floorJobId);
  for (const r of o.reqs) assert.equal(await sweep.sweep(r.id), 3);
  const { pick } = await jobTimes(floorJobId);
  for (const r of o.reqs) assert.deepEqual(await times(r), { receive: RECEIVED[1], test: RELEASED[0], pick }, 'the LATEST of each, from different lots');
  await verifyAll(floorJobId);
  assert.equal(await sweep.sweep(o.reqs[0]!.id), 1);
  const { verify } = await jobTimes(floorJobId);
  assert.ok(verify && verify > pick!);
  assert.deepEqual(await times(o.reqs[0]!), { receive: RECEIVED[1], test: RELEASED[0], pick, verify });
  // The mix consumes exactly the picked lots, so nothing is told again or told differently.
  for (const st of (await stations.mixView(floorJobId)).steps) await stations.doStep(floorJobId, st.seq, mixer);
  await stations.completeMix(floorJobId, mixer);
  const consumed = await sql()`select c.consumed_for_document_id::text as id from production.oil_batch_consumption c join production.floor_job j on j.oil_batch_id = c.oil_batch_id where j.floor_job_id = ${floorJobId}`;
  assert.deepEqual(consumed.map((c) => c.id as string).sort(), o.used.map((u) => u.ib).sort());
  assert.equal(await sweep.sweep(o.reqs[0]!.id), 0);
  assert.equal((await facts(o.reqs[0]!.correlationId)).length, 4);

  // What crosses: the station and the time.
  for (const f of await facts(o.reqs[0]!.correlationId)) {
    const wire = Object.fromEntries(Object.entries(f.payload).filter(([k]) => !k.startsWith('_')));
    assert.deepEqual(Object.keys(wire).sort(), ['at', 'station']);
    assert.ok(parseStationReached(wire).ok);
    for (const w of [NAME, VENDOR, picker.userId, verifier.userId, ...o.used.flatMap((u) => [u.ib, u.rb]), o.orderId]) assert.ok(!JSON.stringify(f).includes(w), w);
  }
});

test('receive and test are held back unless every lot has one; no other time stands in', async () => {
  const cases: Array<[string, LotOpts, string[]]> = [
    ['a lot with no goods receipt', { received: null }, ['pick', 'test']],
    ['a cancelled receipt', { grnStatus: 'CANCELLED' }, ['pick', 'test']],
    ['a receipt entered on another day than the goods came: the time is not known', { grnDate: '2026-11-28' }, ['pick', 'test']],
    ['a receipt dated the day it was entered', { grnDate: '2026-12-01' }, ['pick', 'receive', 'test']],
    ['accepted with no dated release', { released: null }, ['pick', 'receive']],
    ['a legacy release whose own record had no date', { released: null, legacy: null }, ['pick', 'receive']],
    ['a legacy release with its date', { released: null, legacy: '2026-12-02T08:00:00.000Z' }, ['pick', 'receive', 'test']],
  ];
  for (const [why, bad, expected] of cases) {
    const o = await order([{}, bad]);
    const { floorJobId } = await stations.createJob(o.orderId, {}, admin);
    await pickAll(floorJobId);
    await sweep.sweep(o.reqs[0]!.id);
    assert.deepEqual(Object.keys(await times(o.reqs[0]!)).sort(), expected, why);
  }
});

test('a release or a receipt recorded after the pick is not the one the batch was made on', async () => {
  const o = await order([{}, {}]);
  const { floorJobId } = await stations.createJob(o.orderId, {}, admin);
  await pickAll(floorJobId);
  const later = new Date(Date.now() + 3_600_000).toISOString(), insp = uid();
  await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result, created_dt) values (${insp}, ${o.used[0]!.rb}, 'ACCEPT', ${later})`;
  await sql()`insert into quality.qc_disposition (qc_inspection_id, disposition_code, disposed_dt) values (${insp}, 'ACCEPT', ${later})`;
  await sweep.sweep(o.reqs[0]!.id);
  assert.equal((await times(o.reqs[0]!)).test, RELEASED[0]);
});

test('a batch made off the floor stations reports its consumed lots, and no pick or verify: none was recorded', async () => {
  const o = await order([{}, {}]);
  await batches.produceOilBatch({ productionOrderId: o.orderId, producedQty: 20, consumption: o.used.map((u) => ({ consumedForDocumentId: u.ib, consumedQty: 10 })) }, admin);
  await sweep.sweep(o.reqs[0]!.id);
  assert.deepEqual(await times(o.reqs[0]!), { receive: RECEIVED[0], test: RELEASED[0] });
  const none = await order([{}, {}]);
  await batches.produceOilBatch({ productionOrderId: none.orderId, producedQty: 20 }, admin);
  await sweep.sweep(none.reqs[0]!.id);
  assert.deepEqual(await times(none.reqs[0]!), {}, 'a batch that names no lot says nothing of its lots');
});

test('off by default: nothing is queued for an older RAW OS, and what happened meanwhile is sent once it is on; a cancelled requirement is told nothing', async () => {
  const o = await order([{}, {}], 2);
  await sql()`update bridge.production_requirement set lifecycle_status = 'CANCELLED' where alembic_requirement_id = ${o.reqs[1]!.id}`;
  const { floorJobId } = await stations.createJob(o.orderId, {}, admin);
  await pickAll(floorJobId);
  delete process.env[BRIDGE_SEND_ENV];
  assert.equal(await sweep.sweep(), 0);
  assert.deepEqual(await times(o.reqs[0]!), {});
  process.env[BRIDGE_SEND_ENV] = TYPE;
  await sweep.sweep();
  assert.deepEqual(Object.keys(await times(o.reqs[0]!)).sort(), ['pick', 'receive', 'test']);
  assert.deepEqual(await times(o.reqs[1]!), {});
});

test('the relay signs { station, at } under the requirement\'s journey; a refusal parks the station alone, never the requirement\'s own step', async () => {
  const o = await order([{}, {}]), r = o.reqs[0]!;
  const { floorJobId } = await stations.createJob(o.orderId, {}, admin);
  await pickAll(floorJobId);
  await sql()`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed) values ('default', true, 'https://raw.example.test/in', ${sealSecret('four-stations')})
              on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url, hmac_secret_sealed = excluded.hmac_secret_sealed`;
  await sql()`update bridge.outbox set published_at = now() where published_at is null`; // this test's own events only
  await sweep.sweep(r.id);
  await drizzle(sql()).transaction((tx) => emitBridgeToRequirement(tx, 'ProductionStarted', r.id, {}));
  const relay = new BridgeRelayService(bridgeDb());
  const sent: Array<Record<string, any>> = [];
  relay.fetchImpl = (async (_u: unknown, init: { body: string }) => {
    const e = JSON.parse(init.body); sent.push(e);
    return e.type === TYPE ? new Response(JSON.stringify({ outcome: 'bad_envelope', permanent: true }), { status: 400 }) : new Response('{}', { status: 200 });
  }) as never;
  await relay.drain();
  const mine = sent.filter((e) => e.type === TYPE);
  assert.equal(mine.length, 3);
  for (const e of mine) {
    assert.deepEqual(Object.keys(e.payload).sort(), ['at', 'station']);
    assert.equal(e.correlation_id, r.correlationId);
    assert.equal(e.aggregate.type, 'production_station');
    assert.notEqual(e.aggregate.id, r.id);
    assert.equal(e.version, 1);
    assert.match(e.org_id, /^[0-9a-f-]{36}$/);
  }
  assert.ok(sent.some((e) => e.type === 'ProductionStarted'), 'an older RAW OS that refuses the station still gets the step');
  const parked = await sql()`select count(*)::int as n from bridge.outbox_delivery d join bridge.outbox x on x.id = d.outbox_id where x.payload->>'_correlation_id' = ${r.correlationId} and d.parked_at is not null`;
  assert.equal(parked[0]!.n, 3);
});
