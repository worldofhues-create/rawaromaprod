/**
 * FA-7 (gap-audit rawprod.md, review-full.md CONFIRMED): every floor line got the one plant-wide
 * WEIGHING_TOLERANCE_PCT (default 1 %), set in the server's environment. A material that needs a
 * tighter window (a potent aldehyde at 2 g) or a looser one could not have it, and nobody could set it
 * from a screen. Now the tolerance is rule data: the `weighing.tolerance` policy on the Rules screen,
 * resolved per line by material family or material, with a one-material override (admin, with a
 * reason), and the plant setting as the OTHERWISE. The value used is written on the floor line.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema, testClient, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import type { VaultPort } from '../../../cluster-formula/src/vault-port.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';

const vault: VaultPort = { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } };
let codes: FloorCodeService;
let stations: FloorStationService;
const sql = () => testClient();

const admin = principal({ roles: ['admin'], userId: '00000000-0000-7000-8000-00000000a001' });
const proc = principal({ roles: ['procurement'], userId: '00000000-0000-7000-8000-00000000a002', permissions: ['masterdata:material:reveal'] });

before(async () => {
  await ensureSchema();
  codes = new FloorCodeService(sql());
  const db = productionDb();
  stations = new FloorStationService(sql(), codes, new PickingService(db, vault), new MixingService(db), new BatchService(db));
});
after(closeTestClient);

const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();

async function gramUom(): Promise<string> {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  const [r] = await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`;
  return r!.uom_id as string;
}

/** A family with its own colour per call (colours are unique). */
async function family(): Promise<string> {
  const t = tag();
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const code = `fam_${t.toLowerCase()}`;
  await codes.setFamily({ familyCode: code, familyName: `Family ${t}`, colourName: `Tone${letters}`, colourHex: '#E8C547' }, admin);
  return code;
}

async function material(fam: string) {
  const id = uid();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${'M-' + tag()}, 'Bergamot oil', 'ACTIVE')`;
  const fc = await codes.assignCode(id, fam, proc);
  return { id, code: fc.code };
}

let binSeq = 0;
async function bin(): Promise<{ id: string; code: string }> {
  const id = uid();
  const code = `PF-A-${tag()}-${++binSeq}`;
  await sql()`insert into location.bin_master (bin_id, bin_code, status) values (${id}, ${code}, 'ACTIVE')`;
  return { id, code };
}

/** A lot of `materialId` holding `grams`, QC `result`, expiring `expiry`. */
async function lot(materialId: string, grams: number, opts: { result?: string; expiry?: string | null; received?: string } = {}) {
  const g = await gramUom();
  const rb = uid(), ib = uid(), b = await bin();
  const batchNo = `RM-${tag()}`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status, created_dt)
    values (${rb}, ${materialId}, ${batchNo}, ${opts.expiry === undefined ? '2099-01-01' : opts.expiry}, 'ACTIVE', ${opts.received ?? new Date().toISOString()})`;
  if (opts.result !== 'NONE') await sql()`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${uid()}, ${rb}, ${opts.result ?? 'ACCEPT'})`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status)
    values (${ib}, ${rb}, ${materialId}, ${b.id}, ${grams}, ${g}, 'ACTIVE')`;
  const barcode = await codes.lotBarcode(ib, null);
  return { inventoryBatchId: ib, barcode, bin: b.code, batchNo };
}

/** A production order with a pick list of (material, grams) lines, like generatePickList writes. */
async function order(lines: Array<{ materialId: string; grams: number }>) {
  const g = await gramUom();
  const orderId = uid(), pl = uid();
  await sql()`insert into production.production_order (production_order_id, order_qty, uom_id, status) values (${orderId}, 1, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values (${pl}, ${orderId}, 'ACTIVE')`;
  for (const l of lines) {
    await sql()`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, issued_qty, uom_id, status)
      values (${uid()}, ${orderId}, ${l.materialId}, ${l.grams}, false, ${g}, 'ACTIVE')`;
    await sql()`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status, created_dt)
      values (${uid()}, ${pl}, ${l.materialId}, ${l.grams}, ${g}, 'ACTIVE', clock_timestamp())`;
  }
  return orderId;
}


import { PolicyService } from '../policy/policy.service.js';
import { resolveWeighingTolerance, weighingToleranceProblems, WEIGHING_TOLERANCE } from '@core/backend-kernel';

const policies = () => new PolicyService(sql());

async function ppmOf(jobId: string): Promise<Record<string, number>> {
  const rows = await sql()<{ material_id: string; tolerance_ppm: number }[]>`
    select material_id::text, tolerance_ppm from production.floor_line where floor_job_id = ${jobId}`;
  return Object.fromEntries(rows.map((r) => [r.material_id, Number(r.tolerance_ppm)]));
}

test('FA-7: the weighing.tolerance rule ships with the plant setting as its OTHERWISE', async () => {
  const keys = ((await policies().list()) as Array<{ key: string }>).map((r) => r.key);
  assert.ok(keys.includes(WEIGHING_TOLERANCE), 'weighing.tolerance is on the Rules screen');
  const r = await policies().evaluate(WEIGHING_TOLERANCE, { record_type: 'material', record_id: uid() });
  assert.deepEqual(r.value, { pct: null });
});

test('FA-7: a value outside 0-10 % is refused at publish', async () => {
  assert.deepEqual(weighingToleranceProblems({ pct: 0.5 }), []);
  assert.deepEqual(weighingToleranceProblems({ pct: null }), []);
  assert.ok(weighingToleranceProblems({ pct: 50 }).length);
  assert.ok(weighingToleranceProblems({ pct: 0 }).length);
  assert.ok(weighingToleranceProblems('1%').length);
  await assert.rejects(() => policies().publish(WEIGHING_TOLERANCE, { rules: [], hasDefault: true, defaultValue: { pct: 50 } }, 'test', admin), /pct/);
});

test('FA-7: resolve is pure; plant default, a rule, an override; a malformed rule holds', () => {
  const body = { rules: [{ id: 'r1', scope: 'material_family' as const, when: [{ field: 'material_family', op: 'eq' as const, value: 'ald' }], then: { pct: 0.5 } }], hasDefault: true, defaultValue: { pct: null } };
  assert.equal(resolveWeighingTolerance({ version: 3, body }, null, { materialId: 'm1', materialFamily: 'other' }, 1).ppm, 10_000);
  const r = resolveWeighingTolerance({ version: 3, body }, null, { materialId: 'm1', materialFamily: 'ald' }, 1);
  assert.equal(r.ppm, 5_000); assert.equal(r.source, 'rule'); assert.equal(r.version, 3);
  assert.equal(resolveWeighingTolerance({ version: 3, body }, { value: { pct: 2 }, reason: 'viscous' }, { materialId: 'm1', materialFamily: 'ald' }, 1).ppm, 20_000);
  assert.equal(resolveWeighingTolerance(null, null, { materialId: 'm1' }, 1.5).ppm, 15_000, 'no rule on this box yet: the plant setting');
  assert.throws(() => resolveWeighingTolerance({ version: 4, body: { rules: [], hasDefault: true, defaultValue: { pct: 99 } } }, null, { materialId: 'm1' }, 1), /held|hold/i);
});

test('FA-7: a job takes each line\'s tolerance from the rule, by family and by one-material override', async () => {
  const fine = await family(), plain = await family();
  const a = await material(fine), b = await material(plain), c = await material(plain);
  await lot(a.id, 500); await lot(b.id, 500); await lot(c.id, 500);
  const [cur] = await sql()<{ body: string }[]>`select body::text as body from platform.policy_version where policy_key = ${WEIGHING_TOLERANCE} order by version desc limit 1`;
  const body = JSON.parse(cur!.body);
  body.rules.push({ id: 'fa7-' + fine, scope: 'material_family', when: [{ field: 'material_family', op: 'eq', value: fine }], then: { pct: 0.5 } });
  await policies().publish(WEIGHING_TOLERANCE, body, 'FA-7 test: a tighter family', admin);
  await policies().override(WEIGHING_TOLERANCE, 'material', c.id, { pct: 2 }, 'FA-7 test: viscous material', admin);
  const job = await stations.createJob(await order([{ materialId: a.id, grams: 200 }, { materialId: b.id, grams: 200 }, { materialId: c.id, grams: 200 }]), {}, admin);
  const ppm = await ppmOf(job.floorJobId);
  assert.equal(ppm[a.id], 5_000, 'family rule: 0.5 %');
  assert.equal(ppm[b.id], 10_000, 'no rule: the plant 1 %');
  assert.equal(ppm[c.id], 20_000, 'one-material override: 2 %');
});
