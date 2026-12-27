/**
 * "My work" names the batch waiting for the next station. Walking one batch from delivery to van, the QC,
 * compounding, packaging and filling home screens all said "Nothing needs action" while it stood waiting for
 * them, and the filling screen counted 1,990 g of oil as "Units filled". Real Postgres; counts before and after.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uid } from 'node:crypto';
import 'reflect-metadata';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { DashboardService } from '../dashboard/dashboard.service.js';

const sql = () => testClient();
before(ensureSchema);
after(closeTestClient);
const count = async (role: string, title: string) => {
  const r = await new DashboardService(sql(), { formulaLabels: async () => ({ versions: [], formulas: [], recent: null }) } as never).alerts(principal({ roles: [role] }));
  return (r.alerts as Array<{ title: string; count: number }>).find((a) => a.title === title)?.count ?? 0;
};
const round = (oil: string, no: number, stage: string, decision = 'APPROVE') => sql()`
  insert into quality.batch_qc_round (oil_batch_id, round_no, qc_checkpoint_set_id, inspector_id, results, decision, reasons, policy_version, stage)
  values (${oil}, ${no}, ${uid()}, 'x', '[]', ${decision}, '[]', 1, ${stage})`;

test('each hand-off adds one to the next person\'s queue and leaves the last one\'s', async () => {
  const steps: Array<[string, string]> = [['qc', 'Batches for QC 1'], ['compounding', 'Batches to macerate'], ['qc', 'Batches for QC 2'], ['packaging', 'Batches to pack'], ['filling', 'Orders to fill']];
  const all = async () => Promise.all(steps.map(([r, t]) => count(r, t)));
  const base = await all();
  const at = async (i: number, why: string) => assert.deepEqual((await all()).map((n, k) => n - base[k]!), steps.map((_, k) => (k === i ? 1 : 0)), why);
  const oil = uid(), run = uid(), order = uid();
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, status) values (${oil}, ${'B-HQ-' + oil.slice(0, 6)}, 'ACTIVE')`;
  await sql()`insert into production.floor_blend (floor_blend_id, oil_batch_id, station, started_by) values (${uid()}, ${oil}, 'Blending', 'x')`;
  await at(-1, 'still blending: nobody is asked');
  await sql()`update production.floor_blend set ended_at = clock_timestamp(), ended_by = 'x' where oil_batch_id = ${oil}`;
  await at(0, 'blended');
  await round(oil, 1, 'QC1');
  await at(1, 'QC 1 approved');
  await sql()`insert into production.maceration_run (maceration_run_id, oil_batch_id, started_at, min_days, max_days, qc1_production_qc_id) values (${run}, ${oil}, now(), 45, 90, ${uid()})`;
  await at(-1, 'resting');
  await sql()`update production.maceration_run set started_at = now() - interval '46 days' where maceration_run_id = ${run}`;
  await at(2, 'rested');
  await round(oil, 2, 'QC2');
  await at(3, 'QC 2 approved');
  await sql()`insert into packaging.package_order (package_order_id, oil_batch_id, order_qty, status) values (${order}, ${oil}, 1, 'MATERIALS_ISSUED')`;
  await at(4, 'materials issued');
  await sql()`insert into packaging.filling_session (package_order_id, session_start_dt, session_end_dt, status) values (${order}, now(), now(), 'COMPLETED')`;
  await at(-1, 'filled');
});

test('a delivered lot waiting for incoming QC is on the QC person\'s list', async () => {
  const was = await count('qc', 'Lots to test');
  await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${uid()}, 'PENDING')`;
  assert.equal(await count('qc', 'Lots to test'), was + 1);
  assert.equal(await count('picker', 'Lots to test'), 0);
});

test('a tested lot with no bin is on the warehouse list until its label is printed at a bin, and the picker then has the bin', async () => {
  const title = 'Raw lots to put away', was = await count('warehouse', title);
  const rm = uid(), ib = uid(), bin = uid(), code = 'PA-' + bin.slice(0, 6).toUpperCase();
  await sql()`insert into location.bin_master (bin_id, bin_code, status) values (${bin}, ${code}, 'ACTIVE')`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, batch_number, received_qty, status, expiry_date) values (${rm}, ${'RMB-' + rm.slice(0, 8)}, 5, 'ACTIVE', '2099-01-01')`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, quantity_on_hand, status) values (${ib}, ${rm}, 5, 'ACTIVE')`;
  assert.equal(await count('warehouse', title), was, 'not tested yet');
  await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${rm}, 'ACCEPT')`;
  assert.equal(await count('warehouse', title), was + 1);
  const label = await new LotTraceService(sql(), new FloorCodeService(sql())).putawayLabel(rm, { storageLocationId: code }, principal());
  assert.equal(label.binCode, code);
  assert.equal((await sql()`select storage_location_id::text as b from inventory.inventory_batch where inventory_batch_id = ${ib}`)[0]!.b, bin);
  assert.equal(await count('warehouse', title), was);
});
