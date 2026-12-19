/**
 * FA-8 (gap-audit rawprod.md, review-full.md CONFIRMED): a 2 g line at the plant's 1 % tolerance has a
 * 20 mg window; a floor scale reads to 100 mg. Nothing compared the two, so the line could almost never
 * verify on a floor scale and the floor fell back to signed typed weights. Now, when a job is opened,
 * any line whose tolerance window is finer than a floor scale's resolution makes the job need a
 * `lab-scale` station at VERIFY; the station queue already places by capability, and with no such
 * station the job is held saying why. The job says which lines need it (by line number, no material).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema, testClient, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { PickingService, MixingService, BatchService } from '@ra/cluster-production';
import type { VaultPort } from '../../../cluster-formula/src/vault-port.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService, labScaleLines } from '../floor/floor-station.service.js';
import { SCALE_PRECISION_MG } from '../floor-ops/scale.service.js';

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

test('labScaleLines: a window finer than the floor scale reads needs a lab scale; exact integer arithmetic', () => {
  assert.equal(SCALE_PRECISION_MG.floor, 100);
  // 1 % of 2 g = 20 mg < 100 mg; 1 % of 10 g = 100 mg is exactly one floor step (it can verify); 1 % of 9.999 g = 99 mg cannot.
  assert.deepEqual(labScaleLines([2_000, 10_000, 9_999, 50_000].map((mg) => ({ targetMg: mg, ppm: 10_000 }))), [1, 3]);
  assert.deepEqual(labScaleLines([{ targetMg: 2_000, ppm: 50_000 }]), [], '5 % of 2 g is 100 mg');
});

test('a job with a 2 g line needs a lab-scale station at VERIFY; one of big lines does not', async () => {
  const fam = await family();
  const a = await material(fam), b = await material(fam);
  await lot(a.id, 500); await lot(b.id, 500);
  const small = await stations.createJob(await order([{ materialId: a.id, grams: 200 }, { materialId: b.id, grams: 2 }]), {}, admin);
  const [j] = await sql()`select station_needs from production.floor_job where floor_job_id = ${small.floorJobId}`;
  const needs = (typeof j!.station_needs === 'string' ? JSON.parse(j!.station_needs) : j!.station_needs) as Record<string, string[]>;
  assert.deepEqual(needs.VERIFY, ['lab-scale']);
  assert.deepEqual(small.labScaleLines, [2]);

  const c = await material(fam); await lot(c.id, 500);
  const big = await stations.createJob(await order([{ materialId: c.id, grams: 200 }]), {}, admin);
  const [k] = await sql()`select station_needs from production.floor_job where floor_job_id = ${big.floorJobId}`;
  const n2 = (typeof k!.station_needs === 'string' ? JSON.parse(k!.station_needs) : k!.station_needs) as Record<string, string[]>;
  assert.equal(n2.VERIFY, undefined);
  assert.deepEqual(big.labScaleLines, []);
});

test('the lab-scale need is added to what the request asked for at VERIFY, not instead of it', async () => {
  const fam = await family();
  const a = await material(fam); await lot(a.id, 500);
  const job = await stations.createJob(await order([{ materialId: a.id, grams: 2 }]), { stationNeeds: { VERIFY: ['heated'], MIX: ['heated'] } }, admin);
  const [j] = await sql()`select station_needs from production.floor_job where floor_job_id = ${job.floorJobId}`;
  const needs = (typeof j!.station_needs === 'string' ? JSON.parse(j!.station_needs) : j!.station_needs) as Record<string, string[]>;
  assert.deepEqual(needs.VERIFY, ['heated', 'lab-scale']);
  assert.deepEqual(needs.MIX, ['heated']);
});

test('the floor screen names the lines that must be verified on a lab scale', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  assert.match(readFileSync(join(root, 'web/ws-floor.js'), 'utf8'), /data\(r\)\.labScaleLines/);
});
