/**
 * C25e (a): the supplier's certificate of analysis captured at goods receipt is visible against the raw lot.
 * Scanning a lot label answers the supplier's lot reference, the CoA reference and the GRN it came on; a
 * lot whose receipt recorded none says so (null), and nothing is filled in from elsewhere.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { FloorCodeService } from '../floor/floor-code.service.js';

const sql = () => testClient();
const uid = () => randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
const floor = principal({ roles: ['picker'], userId: '00000000-0000-7000-8000-00000000c0e1', permissions: [] });
let codes: FloorCodeService;

before(async () => { await ensureSchema(); codes = new FloorCodeService(sql()); });
after(closeTestClient);

async function receivedLot(refs: { supplierLot: string | null; coa: string | null }) {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  const [g] = await sql()`select uom_id::text from platform.uom_master where uom_code = 'g' limit 1`;
  const grn = uid(), item = uid(), rb = uid(), ib = uid(), mat = uid(), grnNo = `GRN-${tag()}`;
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${mat}, ${'M-' + tag()}, 'Bergamot oil', 'ACTIVE')`;
  await sql()`insert into inventory.grn_master (grn_id, grn_number) values (${grn}, ${grnNo})`;
  await sql()`insert into inventory.grn_items (grn_item_id, grn_id, material_id, supplier_lot_ref, certificate_ref) values (${item}, ${grn}, ${mat}, ${refs.supplierLot}, ${refs.coa})`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, grn_item_id, material_id, batch_number, supplier_lot_ref, certificate_ref, status, created_dt)
              values (${rb}, ${item}, ${mat}, ${'RMB-' + tag()}, ${refs.supplierLot}, ${refs.coa}, 'ACTIVE', now())`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, uom_id, status) values (${ib}, ${rb}, ${mat}, 500, ${g!.uom_id}, 'ACTIVE')`;
  return { barcode: await codes.lotBarcode(ib, null), grnNo };
}

test('the lot label answers the supplier lot, the supplier CoA reference and the GRN it came on', async () => {
  const l = await receivedLot({ supplierLot: 'SUP-LOT-778', coa: 'COA-2026-0412' });
  const x = await codes.resolve(l.barcode, floor);
  assert.equal(x.supplierLot, 'SUP-LOT-778');
  assert.equal(x.supplierCoa, 'COA-2026-0412');
  assert.equal(x.grn, l.grnNo);
  assert.equal(x.materialName, undefined, 'still no material name for a floor role');
});

test('a lot whose receipt recorded no CoA says none, rather than anything filled in', async () => {
  const l = await receivedLot({ supplierLot: null, coa: null });
  const x = await codes.resolve(l.barcode, floor);
  assert.equal(x.supplierCoa, null);
  assert.equal(x.supplierLot, null);
});
