/**
 * RP-LBL-SUP (rp-p1 known limit): the raw-lot label printed at putaway did not carry the supplier's lot
 * number, though FA-1 makes the kiosk capture it. A drum's own label is what a supplier recall names, so
 * the rack label must carry it too: printed when it is on file, and NOTHING printed when it is not (never
 * a placeholder, never the RM batch number standing in for it).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService } from '../floor-ops/devices.service.js';

before(ensureSchema);
after(closeTestClient);

async function released(supplierLot: string | null) {
  const s = testClient();
  const [u] = await s`select uom_id::text as id from platform.uom_master where uom_code = 'KG' limit 1`;
  const kg = u?.id ?? String((await s`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE') returning uom_id::text as id`)[0]!.id);
  const rm = randomUUID(), ib = randomUUID(), bin = randomUUID(), binCode = 'B-' + bin.slice(0, 6).toUpperCase();
  await s`insert into inventory.rm_batch_master (rm_batch_id, batch_number, received_qty, uom_id, status, expiry_date, supplier_lot_ref)
          values (${rm}, ${'RMB-' + rm.slice(0, 8)}, 5, ${kg}, 'ACTIVE', '2099-01-01', ${supplierLot})`;
  await s`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${randomUUID()}, ${rm}, 'ACCEPT')`;
  await s`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, quantity_on_hand, status) values (${ib}, ${rm}, 5, 'ACTIVE')`;
  await s`insert into location.storage_location_master (storage_location_id, storage_location_code, status) values (${bin}, ${binCode}, 'ACTIVE')`;
  return { rm, binCode };
}
async function printed(rm: string, binCode: string) {
  const s = testClient();
  const lots = new LotTraceService(s, new FloorCodeService(s), new PrintService(s, new DevicesService(s)));
  const station = `SUP-${rm.slice(0, 4)}`;
  const label = await lots.putawayLabel(rm, { storageLocationId: binCode, station }, principal());
  const [j] = await s`select template from platform.print_job where print_job_id = ${label.printJobId}::uuid`;
  const tpl = (typeof j!.template === 'string' ? JSON.parse(j!.template) : j!.template) as { elements: { t: string; s?: string }[] };
  return { label, texts: tpl.elements.filter((e) => e.t === 'text').map((e) => String(e.s)) };
}

test('the supplier lot on file is printed on the raw-lot label and kept in the label record', async () => {
  const { rm, binCode } = await released('SUP-4471');
  const { label, texts } = await printed(rm, binCode);
  assert.equal(label.supplierLot, 'SUP-4471');
  assert.ok(texts.some((t) => /Supplier lot: SUP-4471/.test(t)), texts.join(' | '));
  const [row] = await testClient()`select payload from inventory.raw_lot_label where rm_batch_id = ${rm}`;
  const p = (typeof row!.payload === 'string' ? JSON.parse(row!.payload) : row!.payload) as Record<string, unknown>;
  assert.equal(p.supplierLot, 'SUP-4471');
});

test('no supplier lot on file: the label prints no supplier-lot line at all', async () => {
  const { rm, binCode } = await released(null);
  const { label, texts } = await printed(rm, binCode);
  assert.equal(label.supplierLot, null);
  assert.ok(!texts.some((t) => /Supplier/i.test(t)), texts.join(' | '));
});

test('the browser-print fallback prints the supplier lot only when there is one', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const floorb = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(floorb, /p\.supplierLot \? '<p>Supplier lot ' \+ esc\(p\.supplierLot\)/);
});
