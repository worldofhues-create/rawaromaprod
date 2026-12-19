/**
 * C25d + C31 (b) on a real Postgres: the owner's floor flow Mix -> blending machine -> READY FOR QC ->
 * QC 1 -> QC 1 rack -> maceration, with a label at every hand-off and the next station reading it.
 *
 *   (a) Blending: the MIXED label is read to start; start and end recorded; the end prints READY FOR QC;
 *       QC 1 refuses a floor batch that has not finished blending, and one whose READY FOR QC was not read.
 *   (b) QC 1 rack: only a QC 1-approved batch, a location on file, a typed location needs a reason; the
 *       Floor board's maceration row reads "Day 23 of 45 · rack R3".
 *   (c) Verify: one label per weighed portion: floor code (never the material name), weight and unit,
 *       job, lot; a second label is a REPRINT with a reason.
 *   C31 (b): Verify and Mix refuse their first write until the previous label was read; a wrong code is
 *       refused; a typed code needs a reason.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { ensureSchema, testClient, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { signedTyped } from '../../../test-support/typed-check-fixtures.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import type { VaultPort } from '../../../cluster-formula/src/vault-port.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { handoffMethod } from '../floor/handoff.js';
import { BlendService, QcRackService } from '../floor-ops/blend.service.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService } from '../floor-ops/devices.service.js';
import { MacerationService } from '../floor-ops/maceration.service.js';
import { DisplayService } from '../floor-ops/display.service.js';
import { QcFloorService } from '../prodfloor/qc-floor.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { inputSumMg } from '../../../test-support/handoff-fixtures.js';

const vault: VaultPort = { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } };
const sql = () => testClient();
const uid = () => randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();

let codes: FloorCodeService, stations: FloorStationService, blend: BlendService, rack: QcRackService, qc: QcFloorService, mac: MacerationService, display: DisplayService;

const admin = principal({ roles: ['admin'], userId: '00000000-0000-7000-8000-00000000c001' });
const proc = principal({ roles: ['procurement'], userId: '00000000-0000-7000-8000-00000000c002', permissions: ['masterdata:material:reveal'] });
const picker = principal({ roles: ['picker'], userId: '00000000-0000-7000-8000-00000000c003', permissions: [] });
const verifier = principal({ roles: ['verifier'], userId: '00000000-0000-7000-8000-00000000c004', permissions: [] });
const mixer = principal({ roles: ['mixer'], userId: '00000000-0000-7000-8000-00000000c005', permissions: [] });
const qcPerson = principal({ roles: ['qc'], userId: '00000000-0000-7000-8000-00000000c006' });

before(async () => {
  await ensureSchema();
  const db = productionDb();
  codes = new FloorCodeService(sql());
  stations = new FloorStationService(sql(), codes, new PickingService(db, vault), new MixingService(db), new BatchService(db));
  const print = new PrintService(sql(), new DevicesService(sql()));
  blend = new BlendService(sql(), print);
  rack = new QcRackService(sql(), print);
  qc = new QcFloorService(sql(), new PolicyService(sql()));
  mac = new MacerationService(sql());
  display = new DisplayService(sql(), mac);
});
after(closeTestClient);

async function gramUom(): Promise<string> {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  return String((await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id);
}
async function coded() {
  const t = tag();
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const fam = `fam_${t.toLowerCase()}`;
  await codes.setFamily({ familyCode: fam, familyName: `Family ${t}`, colourName: `Tone${letters}`, colourHex: '#E8C547' }, admin);
  const id = uid();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${'M-' + tag()}, 'Bergamot oil', 'ACTIVE')`;
  const fc = await codes.assignCode(id, fam, proc);
  return { id, code: fc.code };
}
async function lot(materialId: string, grams: number) {
  const g = await gramUom();
  const rb = uid(), ib = uid(), bin = uid(), binCode = `C25-${tag()}`;
  await sql()`insert into location.bin_master (bin_id, bin_code, status) values (${bin}, ${binCode}, 'ACTIVE')`;
  const batchNo = `RM-${tag()}`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status, created_dt) values (${rb}, ${materialId}, ${batchNo}, '2099-01-01', 'ACTIVE', now())`;
  await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${rb}, 'ACCEPT')`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status)
              values (${ib}, ${rb}, ${materialId}, ${bin}, ${grams}, ${g}, 'ACTIVE')`;
  return { barcode: await codes.lotBarcode(ib, null), bin: binCode, batchNo };
}
async function pickedJob() {
  const m = await coded();
  const l = await lot(m.id, 1000);
  const g = await gramUom();
  const orderId = uid(), pl = uid();
  await sql()`insert into production.production_order (production_order_id, order_qty, uom_id, status) values (${orderId}, 1, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values (${pl}, ${orderId}, 'ACTIVE')`;
  await sql()`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, issued_qty, uom_id, status)
              values (${uid()}, ${orderId}, ${m.id}, 125.5, false, ${g}, 'ACTIVE')`;
  await sql()`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status, created_dt)
              values (${uid()}, ${pl}, ${m.id}, 125.5, ${g}, 'ACTIVE', clock_timestamp())`;
  const job = await stations.createJob(orderId, { steps: ['Stir 10 minutes'] }, admin);
  const view = await stations.pickView(job.floorJobId);
  await stations.pickLine(job.floorJobId, view.lines[0]!.floorLineId, { bin: l.bin, barcode: l.barcode }, picker);
  const tote = `T-${tag()}`;
  await stations.completePick(job.floorJobId, { tote }, picker);
  return { m, l, job, tote, lineId: view.lines[0]!.floorLineId };
}

test('handoffMethod: only a scanner or camera is a scan; anything else is typed (fail closed)', () => {
  assert.equal(handoffMethod('wedge'), 'SCAN');
  assert.equal(handoffMethod('camera'), 'SCAN');
  assert.equal(handoffMethod('typed'), 'TYPED');
  assert.equal(handoffMethod(undefined), 'TYPED');
  assert.equal(handoffMethod('SCANNED-BY-HAND'), 'TYPED');
});

test('C31 (b) + C25d (c): Verify reads the PICKED label first; each weighed portion gets a code-name label', async () => {
  const { m, l, job, tote, lineId } = await pickedJob();
  // No read yet: the write is refused, in words that name the label.
  const early = await signedTyped(125500, verifier);
  await assert.rejects(() => stations.verifyLine(job.floorJobId, lineId, { actualMg: 125500, ...early }, verifier), /Read the PICKED label on the tote/);
  const view0 = await stations.verifyView(job.floorJobId);
  assert.equal(view0.handoff.done, false);
  assert.deepEqual(view0.handoff.expect, [tote, job.jobNo]);
  // A code that is not this tote's label is refused; a typed code needs a reason.
  await assert.rejects(() => stations.handoff(job.floorJobId, 'VERIFY', { code: 'T-NOT-THIS', source: 'wedge' }, verifier), /not this container's label/);
  await assert.rejects(() => stations.handoff(job.floorJobId, 'VERIFY', { code: tote, source: 'typed' }, verifier), /typed code needs a reason/);
  const read = await stations.handoff(job.floorJobId, 'VERIFY', { code: tote.toLowerCase(), source: 'typed', reason: 'tote label smudged by oil' }, verifier);
  assert.equal(read.method, 'TYPED');
  assert.equal(read.reason, 'tote label smudged by oil');
  assert.equal((await stations.verifyView(job.floorJobId)).handoff.done, true);
  // The read is append-only.
  await assert.rejects(() => sql()`update production.floor_handoff set reason = 'x' where subject_id = ${job.floorJobId}`, /append-only/);

  const v = await stations.verifyLine(job.floorJobId, lineId, { actualMg: 125500, ...(await signedTyped(125500, verifier)) }, verifier);
  assert.equal(v.verified, true);
  const p = (v as { portionLabel: Record<string, unknown> }).portionLabel;
  assert.equal(p.kind, 'PORTION');
  assert.equal(p.floorCode, m.code);
  assert.equal(p.qtyText, '125.5 g');
  assert.equal(p.unit, 'g');
  assert.equal(p.jobNo, job.jobNo);
  assert.equal(p.lot, l.batchNo);
  assert.equal(p.portionCode, `${job.jobNo}-L1`);
  assert.equal(p.reprint, false);
  assert.ok(!/bergamot/i.test(JSON.stringify(p)), 'a portion label never carries the material name');
  await assert.rejects(() => stations.portionLabel(job.floorJobId, lineId, null, verifier), /reprint needs a reason/);
  const again = await stations.portionLabel(job.floorJobId, lineId, 'label torn while wiping', verifier);
  assert.equal(again.reprint, true);
  const [n] = await sql()`select count(*)::int as n, count(*) filter (where reprint)::int as r from production.floor_portion_label where floor_line_id = ${lineId}`;
  assert.deepEqual([n!.n, n!.r], [2, 1]);

  await stations.completeVerify(job.floorJobId, verifier);
  // Mix: the VERIFIED label is read before the first step.
  await assert.rejects(() => stations.doStep(job.floorJobId, 1, mixer), /Read the VERIFIED label on the tote/);
  await stations.handoff(job.floorJobId, 'MIX', { code: tote, source: 'wedge' }, mixer);
  assert.equal((await stations.mixView(job.floorJobId)).handoff.last?.method, 'SCAN');
  for (const st of (await stations.mixView(job.floorJobId)).steps) await stations.doStep(job.floorJobId, st.seq, mixer);
  const done = await stations.completeMix(job.floorJobId, mixer, { outputMg: await inputSumMg(job.floorJobId) });
  assert.ok(done.batchNo && done.oilBatchId);
});

/** A batch off the mixer: a floor job at DONE with its oil batch, as completeMix leaves it. */
async function mixedBatch() {
  const g = await gramUom();
  const oil = uid(), batchNo = `B-C25-${tag()}`;
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, produced_qty, uom_id, status) values (${oil}, ${batchNo}, 100, ${g}, 'ACTIVE')`;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, batch_no, oil_batch_id, mixed_dt)
              values (${uid()}, ${'JC' + tag()}, ${uid()}, ${uid()}, 'DONE', ${batchNo}, ${oil}, now())`;
  return { oil, batchNo };
}
async function product() {
  const productId = uid();
  await sql()`insert into packaging.product_master (product_id, product_code, product_name, status) values (${productId}, ${'C25-' + tag()}, 'C25 product', 'ACTIVE')`;
  await qc.publish(productId, { reason: 'c25 spec', checkpoints: [{ name: 'Odour profile', checkType: 'REFERENCE', critical: true }, { name: 'Strength', checkType: 'RANGE', min: 9.5, max: 10.5 }] }, qcPerson);
  const [c1, c2] = (await qc.checkpoints(productId)).checkpoints;
  return { productId, results: [{ checkpointId: c1!.id, pass: true }, { checkpointId: c2!.id, value: 10 }] };
}

test('C25d (a): blending starts on the MIXED label, ends with READY FOR QC, and QC 1 waits for both', async () => {
  const b = await mixedBatch();
  const p = await product();
  assert.ok((await blend.queue()).some((x) => x.batchNo === b.batchNo && x.blending === null));
  // QC 1 before blending: refused.
  await assert.rejects(() => qc.recordRound(b.oil, { productId: p.productId, results: p.results }, qcPerson), /has not been blended/);
  await assert.rejects(() => blend.start({ code: 'B-NOT-THIS', source: 'wedge' }, mixer), /No mixed batch answers/);
  await assert.rejects(() => blend.start({ code: b.batchNo, source: 'typed', reason: 'short' }, mixer), /typed code needs a reason/);
  const s = await blend.start({ code: b.batchNo, source: 'wedge', station: 'Blender 1' }, mixer);
  assert.equal(s.station, 'Blender 1');
  assert.equal(s.labelRead.method, 'SCAN');
  await assert.rejects(() => blend.start({ code: b.batchNo, source: 'wedge' }, mixer), /already on the blending machine/);
  await assert.rejects(() => qc.recordRound(b.oil, { productId: p.productId, results: p.results }, qcPerson), /still blending/);
  await assert.rejects(() => rack.readyForQcCheck({ code: b.batchNo, source: 'wedge' }, qcPerson), /not finished blending/);

  const e = await blend.end(b.oil, {}, mixer);
  assert.ok(e.endedAt >= e.startedAt);
  assert.equal(e.label.labelKind, 'ready_for_qc');
  assert.equal(e.label.subjectRef, b.batchNo);
  assert.equal(e.label.status, 'browser', 'no printer paired at Blender 1: the station prints it in the browser');
  assert.equal(e.label.template.src?.title, 'READY FOR QC');
  assert.ok(!(await blend.queue()).some((x) => x.batchNo === b.batchNo));
  await assert.rejects(() => blend.end(b.oil, {}, mixer), /already blended/);
  await assert.rejects(() => blend.reprintReadyForQc(b.oil, '', mixer), /reprint needs a reason/);
  const rp = await blend.reprintReadyForQc(b.oil, 'first label fell off the drum', mixer);
  assert.equal(rp.reprintReason, 'first label fell off the drum');

  // Blended, but QC has not read READY FOR QC yet.
  await assert.rejects(() => qc.recordRound(b.oil, { productId: p.productId, results: p.results }, qcPerson), /Read the READY FOR QC label/);
  const view = await qc.batch(b.oil);
  assert.deepEqual([view.floor.floorMade, view.floor.blendEnded, view.floor.readyForQcLabelRead], [true, true, false]);
  await rack.readyForQcCheck({ code: b.batchNo, source: 'camera' }, qcPerson);
  const r = await qc.recordRound(b.oil, { productId: p.productId, results: p.results }, qcPerson);
  assert.deepEqual([r.stage, r.decision], ['QC1', 'APPROVE']);
});

test('C25d (a): a batch that never passed a floor station is not asked for a blend', async () => {
  const g = await gramUom();
  const oil = uid();
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, produced_qty, uom_id, status) values (${oil}, ${'LEG-' + tag()}, 100, ${g}, 'ACTIVE')`;
  const p = await product();
  const r = await qc.recordRound(oil, { productId: p.productId, results: p.results }, qcPerson);
  assert.equal(r.stage, 'QC1');
});

test('C25d (b): the QC 1 rack takes a QC 1-approved batch to a location on file; the board says where it rests', async () => {
  const b = await mixedBatch();
  const p = await product();
  const rackCode = `R${tag()}`;
  await sql()`insert into location.rack_master (rack_id, rack_code, rack_name, status) values (${uid()}, ${rackCode}, 'QC 1 rack', 'ACTIVE')`;
  await assert.rejects(() => rack.put({ batch: b.batchNo, location: rackCode, source: 'wedge' }, qcPerson), /not approved at QC 1/);
  await sql()`insert into production.floor_blend (floor_blend_id, oil_batch_id, station, started_by, ended_by, ended_at) values (${uid()}, ${b.oil}, 'Blending', 'x', 'x', clock_timestamp())`;
  await rack.readyForQcCheck({ code: b.batchNo, source: 'wedge' }, qcPerson);
  await qc.recordRound(b.oil, { productId: p.productId, results: p.results }, qcPerson);
  await assert.rejects(() => rack.put({ batch: b.batchNo, location: 'NO-SUCH-RACK', source: 'wedge' }, qcPerson), /No rack or bin NO-SUCH-RACK/);
  await assert.rejects(() => rack.put({ batch: b.batchNo, location: rackCode, source: 'typed' }, qcPerson), /typed rack location needs a reason/);
  const put = await rack.put({ batch: b.batchNo, location: rackCode.toLowerCase(), source: 'wedge' }, qcPerson);
  assert.deepEqual([put.location, put.method, put.movedFrom], [rackCode, 'SCAN', null]);
  assert.equal(put.label.labelKind, 'qc1_rack');
  assert.ok(put.label.template.src?.lines?.some(([k, v]) => k === 'Rack' && v === rackCode));
  assert.ok((await rack.rack()).some((x) => x.batchNumber === b.batchNo && x.location === rackCode));

  // Into maceration (22 days ago): the run and the Floor board name the rack.
  await sql()`insert into production.maceration_run (maceration_run_id, oil_batch_id, status, started_at, min_days, max_days, qc1_production_qc_id)
              values (${uid()}, ${b.oil}, 'MACERATING', now() - interval '22 days', 45, 90, ${uid()})`;
  const run = (await mac.runs()).find((x) => x.oilBatchId === b.oil)!;
  assert.equal(run.rack, rackCode);
  assert.equal(run.boardLabel, `Day 23 of 45 · rack ${rackCode}`);
  const row = (await display.feed(null)).maceration.find((x) => x.batchNumber === b.batchNo)!;
  assert.equal(row.boardLabel, `Day 23 of 45 · rack ${rackCode}`);
  assert.equal(row.label, 'Day 23 of 45');
  await assert.rejects(() => sql()`delete from production.batch_rack_put where oil_batch_id = ${b.oil}`, /append-only/);
});
