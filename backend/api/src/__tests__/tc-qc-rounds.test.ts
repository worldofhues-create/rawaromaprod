/**
 * FIX-RP (Test_Cases E113, E114, E115, E117, E118, E119, E120, P33) — batch QC against real Postgres,
 * the real QcFloorService, FactoryDeskService, LotTraceService and the packaging BatchService. Every
 * case is named by its Test_Cases row.
 *
 * E114 is the software side only: results are typed (or posted) per checkpoint and judged by the
 * server against the batch's pinned limits. No instrument (GC, density meter, refractometer)
 * integration exists in RawProd; the checkpoint records which instrument it is read on.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { ensureSchema, testClient, packagingDb, principal, closeTestClient } from '../../../test-support/db.js';
import { PolicyService } from '../policy/policy.service.js';
import { QcFloorService } from '../prodfloor/qc-floor.service.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FactoryDeskService } from '../factory-desk/factory-desk.service.js';
import { BatchService as PackagingBatchService } from '../../../cluster-packaging/src/batch/batch.service.js';
import { recurringFailures } from '../prodfloor/qc-intelligence.js';
import { blendedAndRead } from '../../../test-support/handoff-fixtures.js';

const sql = () => testClient();
let qc: QcFloorService, lots: LotTraceService, desk: FactoryDeskService;
let kg: string;
const QC1 = '00000000-0000-7000-8000-0000000fc001';
const QC2 = '00000000-0000-7000-8000-0000000fc002';
const KG = 1_000_000;
const p1 = principal({ userId: QC1, roles: ['qc'] });
const p2 = principal({ userId: QC2, roles: ['qc'] });

before(async () => {
  await ensureSchema();
  const s = sql();
  kg = String((await s`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                       on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
  qc = new QcFloorService(s, new PolicyService(s));
  lots = new LotTraceService(s, new FloorCodeService(s));
  desk = new FactoryDeskService(s);
});
after(async () => { await closeTestClient(); });

async function product() {
  const productId = randomUUID();
  await sql()`insert into packaging.product_master (product_id, product_code, product_name, status) values (${productId}, ${'TCQ-' + productId.slice(0, 6)}, 'TC QC product', 'ACTIVE')`;
  return productId;
}
/** An oil batch that has come off the mixer and the blender: a floor job at DONE, not resting. */
async function mixedBatch() {
  const oil = randomUUID(), batchNumber = 'OB-TCQ-' + oil.slice(0, 6);
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, produced_qty, uom_id, status) values (${oil}, ${batchNumber}, 100, ${kg}, 'ACTIVE')`;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, oil_batch_id, mixed_dt)
              values (${randomUUID()}, ${'TCQ' + oil.slice(0, 8)}, ${randomUUID()}, ${randomUUID()}, 'DONE', ${oil}, now())`;
  await blendedAndRead(oil); // C25d: QC 1 takes a floor batch after the blending machine, on its READY FOR QC label
  return { oil, batchNumber };
}
const CPS: Array<Record<string, unknown>> = [
  { name: 'Odour profile', checkType: 'REFERENCE', critical: true },
  { name: 'Strength', checkType: 'RANGE', min: 9.5, max: 10.5, instrument: 'Refractometer' },
];
async function spec(productId: string, cps = CPS, reason = 'tc spec') {
  const v = await qc.publish(productId, { reason, checkpoints: cps }, principal());
  const [c1, c2] = (await qc.checkpoints(productId)).checkpoints;
  return { version: v.version, odour: c1!.id, strength: c2!.id };
}
const res = (s: { odour: string; strength: string }, strength: number, odour = true, extra: Record<string, unknown> = {}) =>
  [{ checkpointId: s.odour, pass: odour }, { checkpointId: s.strength, value: strength, ...extra }];
const activeHold = async (oil: string) => (await sql()`select lot_hold_id::text as id, source from inventory.lot_hold where subject_type = 'OIL_BATCH' and subject_id = ${oil} and released_dt is null`)[0];
async function queueHas(oil: string) {
  for (let c: string | null | undefined = undefined, first = true; first || c; first = false) {
    const q = await desk.qcQueue({ kind: 'batch', limit: '100', cursor: c ?? undefined });
    const hit = q.items.find((r) => r.id === oil);
    if (hit) return hit;
    c = q.nextCursor;
  }
  return undefined;
}

test('E113: a batch that reaches QC is on the QC queue as an open task, and the screen gets the stage and the product\'s current specification', async () => {
  const productId = await product();
  const s = await spec(productId);
  const { oil } = await mixedBatch();
  const task = await queueHas(oil);
  assert.ok(task, 'the batch is waiting on the QC queue');
  assert.equal(task.lastRound, null, 'no round taken yet');
  const ctx = await qc.context(oil, productId);
  assert.equal(ctx.stage.next, 'QC1');
  assert.equal(ctx.stage.canRecord, true);
  const cur = await qc.checkpoints(productId);
  assert.equal(cur.current!.version, s.version);
  assert.deepEqual(cur.checkpoints.map((c) => [c.name, c.checkType, c.min ?? null, c.max ?? null]), [['Odour profile', 'REFERENCE', null, null], ['Strength', 'RANGE', 9.5, 10.5]]);
  // Once tested, the batch carries the specification it is held to, and leaves the queue when approved.
  await qc.recordRound(oil, { productId, results: res(s, 10) }, p1);
  assert.equal((await qc.batch(oil)).checkpoints!.length, 2);
  assert.equal(await queueHas(oil), undefined, 'approved: no longer a QC task');
});

test('E114: entered results are judged by the server against the batch\'s pinned limits, not the client\'s pass flag, and a later spec does not move them', async () => {
  const productId = await product();
  const s = await spec(productId);
  assert.equal(((await qc.checkpoints(productId)).checkpoints[1] as unknown as { instrument: string | null }).instrument, 'Refractometer', 'the checkpoint names the instrument it is read on');
  const edge = await mixedBatch();
  assert.equal((await qc.recordRound(edge.oil, { productId, results: res(s, 10.5) }, p1)).decision, 'APPROVE', 'the limit itself is in specification');
  const over = await mixedBatch();
  const r = await qc.recordRound(over.oil, { productId, results: res(s, 10.6, true, { pass: true }), defectType: 'STRENGTH' }, p1);
  assert.equal(r.decision, 'REWORK', 'a pass flag sent with an out-of-range value is ignored');
  assert.deepEqual(r.failed, [s.strength]);
  const bad = await mixedBatch();
  await assert.rejects(() => qc.recordRound(bad.oil, { productId, results: [{ checkpointId: s.odour, pass: true }, { checkpointId: s.strength, value: 'ten' }] }, p1),
    (e: unknown) => e instanceof BadRequestException && /Strength.*measured value/.test((e as Error).message));
  // A tighter version is published; the batch already on v1 keeps v1's limits, a new batch is judged on v2.
  await spec(productId, [CPS[0]!, { ...CPS[1]!, min: 9.8, max: 10.2 }], 'tighter strength');
  await qc.recordRework(over.oil, { adjustmentMg: 1 * KG, note: 'diluted to bring strength down' }, principal());
  assert.equal((await qc.recordRound(over.oil, { results: res(s, 10.4), defectType: 'STRENGTH' }, p1)).decision, 'APPROVE', '10.4 is inside v1 (9.5-10.5)');
  const v2 = await mixedBatch();
  const s2 = (await qc.checkpoints(productId)).checkpoints;
  const d2 = await qc.recordRound(v2.oil, { productId, results: [{ checkpointId: s2[0]!.id, pass: true }, { checkpointId: s2[1]!.id, value: 10.4 }], defectType: 'STRENGTH' }, p1);
  assert.equal(d2.decision, 'REWORK', '10.4 is outside v2 (9.8-10.2)');
});

test('E115: a result out of specification on a critical checkpoint holds the batch, opens a CAPA and stops further rounds', async () => {
  const productId = await product();
  const s = await spec(productId);
  const { oil } = await mixedBatch();
  const r = await qc.recordRound(oil, { productId, results: res(s, 10, false), defectType: 'COLOUR' }, p1);
  assert.equal(r.decision, 'REJECT');
  assert.ok(r.capaId, 'a CAPA is opened');
  const [capa] = await sql()`select status, capa_type, description from quality.qc_capa where qc_capa_id = ${r.capaId}::uuid`;
  assert.equal(capa!.status, 'OPEN');
  assert.equal(capa!.capa_type, 'CORRECTIVE');
  assert.match(String(capa!.description), /Critical checkpoint failed: Odour profile/);
  const h = await activeHold(oil);
  assert.ok(h, 'the batch is held');
  assert.equal(h.source, 'QC_ROUND');
  assert.equal((await qc.batch(oil)).rounds[0]!.capaId, r.capaId);
  await assert.rejects(() => qc.recordRound(oil, { results: res(s, 10) }, p2), (e: unknown) => e instanceof ConflictException && /REJECT/.test((e as Error).message));
});

test('E117: a permitted rework carries the instruction to the mixer, inside the adjustment envelope, once per decision, and requires a full re-QC', async () => {
  const productId = await product();
  const s = await spec(productId);
  const { oil } = await mixedBatch();
  const r = await qc.recordRound(oil, { productId, results: res(s, 9.2), defectType: 'STRENGTH' }, p1);
  assert.equal(r.decision, 'REWORK');
  assert.match(r.reasons.join(' '), /correctable: back to the mixer, then a full re-QC on every checkpoint/);
  await assert.rejects(() => qc.recordRound(oil, { results: res(s, 10) }, p1), /Record the rework/);
  await assert.rejects(() => qc.recordRework(oil, { adjustmentMg: 1 * KG, note: '  ' }, principal()), /Say what was adjusted/);
  await assert.rejects(() => qc.recordRework(oil, { adjustmentMg: 6 * KG, note: 'too much' }, principal()), /envelope/);
  const w = await qc.recordRework(oil, { adjustmentMg: 2 * KG, note: 'add the strength correction QC specified' }, principal());
  assert.equal(w.reworkNo, 1);
  assert.equal(w.envelopeMg, 5 * KG);
  assert.equal(w.next, 'Full re-QC on every checkpoint.');
  await assert.rejects(() => qc.recordRework(oil, { adjustmentMg: 1 * KG, note: 'again' }, principal()), /already recorded/);
  const [row] = await sql()`select note, batch_qc_round_id::text as round from quality.batch_rework where oil_batch_id = ${oil}`;
  assert.equal(row!.note, 'add the strength correction QC specified');
  assert.equal(row!.round, r.roundId, 'the rework answers the round that decided it');
  await assert.rejects(() => qc.recordRound(oil, { results: [{ checkpointId: s.strength, value: 10 }] }, p1), /Odour profile/);
  assert.equal((await qc.recordRound(oil, { results: res(s, 10) }, p1)).decision, 'APPROVE');
});

test('E118 + E119: a retest keeps the failed result as recorded; when it passes, an evidence-backed release recommendation is prepared and the hold waits for a person', async () => {
  const productId = await product();
  const s = await spec(productId);
  const { oil } = await mixedBatch();
  const first = await qc.recordRound(oil, { productId, results: res(s, 9.1), defectType: 'STRENGTH', instrumentDoubt: true }, p1);
  assert.equal(first.decision, 'HOLD_RETEST');
  assert.equal(first.releaseRecommendation, null);
  const [before] = await sql()`select results, decision, inspector_id, created_dt from quality.batch_qc_round where oil_batch_id = ${oil} and round_no = 1`;
  assert.ok(await activeHold(oil), 'held for the retest');
  await assert.rejects(() => qc.recordRound(oil, { results: res(s, 10) }, p1), /different QC person/);
  const retest = await qc.recordRound(oil, { results: res(s, 10) }, p2);
  assert.equal(retest.decision, 'APPROVE');

  // E118: the original failed round is untouched, and both are on the batch.
  const [afterRow] = await sql()`select results, decision, inspector_id, created_dt from quality.batch_qc_round where oil_batch_id = ${oil} and round_no = 1`;
  assert.deepEqual(afterRow, before);
  const kept = typeof afterRow!.results === 'string' ? JSON.parse(afterRow!.results) : afterRow!.results;
  assert.deepEqual((kept as { failed: string[] }).failed, [s.strength], 'the failed checkpoint is still on the first round');
  const b = await qc.batch(oil);
  assert.deepEqual(b.rounds.map((x) => [x.roundNo, x.decision]), [[1, 'HOLD_RETEST'], [2, 'APPROVE']]);

  // E119: the recommendation, with its evidence; nothing is lifted automatically.
  const rec = retest.releaseRecommendation!;
  assert.ok(rec, 'a release recommendation is prepared');
  assert.equal(rec.recommend, 'LIFT_HOLD');
  assert.equal(rec.holdId, (await activeHold(oil))!.id);
  assert.deepEqual(rec.originalFailedRounds, [{ roundNo: 1, decision: 'HOLD_RETEST', failed: ['Strength'] }]);
  assert.equal(rec.passingRound, 2);
  assert.match(rec.evidence.join(' '), /Round 1 \(HOLD_RETEST\) failed Strength: kept on file/);
  assert.match(rec.evidence.join(' '), new RegExp(`Round 2 passed every checkpoint of spec version ${s.version}`));
  assert.match(rec.evidence.join(' '), /different QC person/);
  assert.deepEqual(b.releaseRecommendation, rec, 'the batch screen shows the same recommendation');
  assert.ok(await activeHold(oil), 'the hold stands until a person lifts it');
  await lots.release(rec.holdId, { reason: rec.evidence.join(' ') }, p2);
  assert.equal(await activeHold(oil), undefined);
  assert.equal((await qc.batch(oil)).releaseRecommendation, null, 'nothing left to recommend');
});

test('E119: no recommendation where nothing is held (a rework that passes) or nothing has passed', async () => {
  const productId = await product();
  const s = await spec(productId);
  const { oil } = await mixedBatch();
  await qc.recordRound(oil, { productId, results: res(s, 9.2), defectType: 'STRENGTH' }, p1);
  assert.equal((await qc.batch(oil)).releaseRecommendation, null);
  await qc.recordRework(oil, { adjustmentMg: 1 * KG, note: 'raised strength' }, principal());
  assert.equal((await qc.recordRound(oil, { results: res(s, 10) }, p1)).releaseRecommendation, null);
});

test('E120: the finished lot is created with the quantity actually filled, never the planned one, and its lot number comes from the server', async () => {
  const s = sql();
  const uomId = randomUUID(), oil = randomUUID(), pko = randomUUID(), fs = randomUUID();
  await s`insert into production.oil_batch_master (oil_batch_id, status) values (${oil}, 'RELEASED')`;
  await s`insert into packaging.package_order (package_order_id, oil_batch_id, order_qty, uom_id, status) values (${pko}, ${oil}, 14, ${uomId}, 'COMPLETED')`;
  await s`insert into packaging.filling_session (filling_session_id, package_order_id, status) values (${fs}, ${pko}, 'COMPLETED')`;
  await s`insert into packaging.filling_session_details (filling_session_detail_id, filling_session_id, filled_qty, uom_id, rejected_qty, status)
          values (${randomUUID()}, ${fs}, 12, ${uomId}, 2, 'ACTIVE')`;
  const svc = new PackagingBatchService(packagingDb());
  const make = (producedQty: number, extra: Record<string, unknown> = {}) =>
    svc.produceFinishedGoodBatch({ packageOrderId: pko, productSkuId: randomUUID(), producedQty, uomId, ...extra } as never, principal());
  await assert.rejects(() => make(14), (e: unknown) => e instanceof ConflictException && /12/.test((e as Error).message), 'the planned 14 is refused: 12 were filled');
  await assert.rejects(() => make(12, { batchNumber: 'TYPED-1' }), /assigned at fill/);
  const ok = await make(12);
  assert.equal(Number(ok.batch.producedQty), 12);
  assert.ok(ok.batch.batchNumber && String(ok.batch.batchNumber).length > 0, 'the lot number is minted by the server');
  const [row] = await s`select produced_qty::int as q, batch_number from packaging.finished_good_batch_master where package_order_id = ${pko}`;
  assert.equal(row!.q, 12);
  assert.equal(row!.batch_number, ok.batch.batchNumber);
});

test('P33: the same checkpoint failing on one product across batches, and lots of one material or one supplier failing incoming QC, are named as recurring', async () => {
  const productId = await product();
  const s = await spec(productId);
  const a = await mixedBatch(), b = await mixedBatch(), c = await mixedBatch();
  await qc.recordRound(a.oil, { productId, results: res(s, 9.2), defectType: 'STRENGTH' }, p1);
  await qc.recordRound(b.oil, { productId, results: res(s, 10.9), defectType: 'STRENGTH' }, p1);
  await qc.recordRound(c.oil, { productId, results: res(s, 10) }, p1); // passes: not counted

  // Incoming QC: vendor V rejects twice (two materials); material M rejects twice (two vendors).
  const vendor = async (name: string) => String((await sql()`insert into procurement.vendor_details (vendor_code, vendor_name) values (${'V' + randomUUID().slice(0, 6)}, ${name}) returning vendor_id`)[0]!.vendor_id);
  const material = async () => { const id = randomUUID(); await sql()`insert into masterdata.material (material_id, material_code, material_name) values (${id}, ${'TCM-' + id.slice(0, 6)}, 'tc material')`; return id; };
  const lot = async (materialId: string, vendorId: string, result: string) => {
    const grn = randomUUID(), gi = randomUUID(), rm = randomUUID();
    await sql()`insert into inventory.grn_master (grn_id, vendor_id) values (${grn}, ${vendorId})`;
    await sql()`insert into inventory.grn_items (grn_item_id, grn_id, material_id) values (${gi}, ${grn}, ${materialId})`;
    await sql()`insert into inventory.rm_batch_master (rm_batch_id, grn_item_id, material_id, batch_number, status) values (${rm}, ${gi}, ${materialId}, ${'RMT-' + rm.slice(0, 6)}, 'QUARANTINE')`;
    await sql()`insert into quality.qc_inspections (rm_batch_id, overall_result) values (${rm}, ${result})`;
    return 'RMT-' + rm.slice(0, 6);
  };
  const vName = 'TC Supplier ' + randomUUID().slice(0, 4);
  const V = await vendor(vName), W = await vendor('TC Other ' + randomUUID().slice(0, 4)), X = await vendor('TC Third ' + randomUUID().slice(0, 4));
  const M = await material(), N = await material(), O = await material();
  const l1 = await lot(M, V, 'REJECT'), l2 = await lot(N, V, 'FAIL'), l3 = await lot(M, W, 'REJECT');
  await lot(O, X, 'ACCEPT'); await lot(O, X, 'REJECT'); // one rejection only: no signal for X or O

  const { signals } = await qc.recurring({ days: '30' });
  const cp = signals.find((x) => x.kind === 'CHECKPOINT' && x.key === `${productId}|strength`);
  assert.ok(cp, JSON.stringify(signals.filter((x) => x.kind === 'CHECKPOINT')));
  assert.equal(cp.count, 2);
  assert.deepEqual([...cp.records].sort(), [a.batchNumber, b.batchNumber].sort());
  assert.match(cp.next, /open a CAPA/);
  const sup = signals.find((x) => x.kind === 'SUPPLIER' && x.key === V)!;
  assert.equal(sup.label, vName);
  assert.equal(sup.count, 2);
  assert.deepEqual([...sup.records].sort(), [l1, l2].sort());
  const mat = signals.find((x) => x.kind === 'MATERIAL' && x.key === M)!;
  assert.equal(mat.count, 2);
  assert.deepEqual([...mat.records].sort(), [l1, l3].sort());
  assert.equal(signals.some((x) => x.key === X || x.key === O || x.key === W), false, 'a single failure is not recurring');
  // No formula content: no share, quantity or composition field in any signal.
  for (const sg of signals) assert.deepEqual(Object.keys(sg).sort(), ['count', 'key', 'kind', 'label', 'next', 'records']);
});

test('P33: the detector is pure, counts distinct records once, and needs at least two', () => {
  const f = (oil: string) => ({ productId: 'p', productCode: 'P1', checkpointName: 'Clarity', batchNumber: oil, oilBatchId: oil });
  assert.deepEqual(recurringFailures({ checkpointFailures: [f('b1'), f('b1')], lotRejections: [] }), [], 'two failures of ONE batch are not recurring');
  assert.equal(recurringFailures({ checkpointFailures: [f('b1'), f('b2')], lotRejections: [] })[0]!.count, 2);
  assert.deepEqual(recurringFailures({ checkpointFailures: [f('b1'), f('b2')], lotRejections: [] }, 3), []);
});
