/* FLOOR-KIOSK: how a person works the one-step-at-a-time station screens, for every walk that crosses them.
 * A step is one screen: the walks press what a worker presses, in the order the screen gives it. */
import { expect, type Page, type TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { must } from './chain';
import { sql, uniq } from './walk';

const letters = () => Array.from({ length: 7 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');

/**
 * Pick one ingredient as the screen asks: tap the big colour button at the rack, scan the rack, scan the bottle.
 * `otherLot`: the rack scanned is not the one the screen names, and the picker says they are taking another lot
 * (the screen shows it red first; the server then decides, as it always did).
 */
export async function pickLine(page: Page, bin: string, barcode: string, opts: { otherLot?: boolean } = {}) {
  await page.locator('#fl-pick-go').click();
  await page.locator('#fl-bin').fill(bin);
  await page.locator('#fl-tick').click();
  // Either the bottle step, or the red "wrong rack" panel when this is not the rack the screen named.
  await expect(page.locator('#fl-lot, #kx-bad').first()).toBeVisible();
  const red = await page.locator('#kx-bad').isVisible();
  if (opts.otherLot !== undefined) expect(red, 'the screen shows a rack it did not name in red').toBe(opts.otherLot);
  if (red) await page.locator('#fl-other').click();
  await page.locator('#fl-lot').fill(barcode);
  await page.locator('#fl-tick').click();
}

/** The Blend station's last step: the time already chosen stands, and the worker presses Start. */
export async function startBlend(page: Page) {
  await expect(page.locator('#fl-bl-min')).toBeVisible();
  await page.locator('#fl-bl-start').click();
}

/** From a running blend's countdown back to the station's first step (scan a batch). */
export async function blendHome(page: Page) {
  await page.locator('#kx-back').click();
  await expect(page.locator('#fl-bl-code')).toBeVisible();
}

/** End a blend that still has minutes left: the station asks why, as the server's rule says. */
export async function endBlendEarly(page: Page, oil: string, reason: string) {
  await page.locator(`[data-end="${oil}"]`).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Why end it now?').fill(reason);
  await sheet.getByRole('button', { name: /End blend/ }).click();
}

/** One coded material in a colour of its own, one released lot in a bin, on a pick list. `hex: null`: no floor code at all. */
export async function colouredJob(info: TestInfo, opts: { hex?: string | null; colour?: string; lots?: number } = {}) {
  const mat = randomUUID();
  sql(`insert into masterdata.material (material_id, material_code, material_name, status) values ('${mat}', '${uniq('MK', info)}${letters()}', 'Kiosk walk oil', 'ACTIVE')`);
  let code: string | null = null; const colour = opts.colour ?? 'Tone' + letters();
  if (opts.hex !== null) {
    const fam = uniq('kfam', info).toLowerCase() + letters().toLowerCase();
    await must('admin', 'PUT', `/v1/floor/families/${fam}`, { familyName: 'Kiosk walk family', colourName: colour, colourHex: opts.hex ?? '#E8C547' });
    code = ((await must('procurement', 'POST', '/v1/floor/codes', { materialId: mat, familyCode: fam })) as { code: string }).code;
  }
  sql(`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values ('${randomUUID()}', 'g', 'gram', 'ACTIVE') on conflict do nothing`);
  const g = sql(`select uom_id from platform.uom_master where uom_code='g'`);
  const lots: Array<{ barcode: string; bin: string }> = [];
  for (let i = 0; i < (opts.lots ?? 1); i++) {
    const rb = randomUUID(), ib = randomUUID(), bin = randomUUID(), binCode = `R${letters().slice(0, 3)}-${10 + i}`;
    sql(`insert into location.bin_master (bin_id, bin_code, status) values ('${bin}', '${binCode}', 'ACTIVE')`);
    sql(`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status) values ('${rb}', '${mat}', '${uniq('RMK', info)}${letters()}', '${2098 + i}-01-01', 'ACTIVE')`);
    sql(`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values ('${randomUUID()}', '${rb}', 'ACCEPT')`);
    sql(`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status) values ('${ib}', '${rb}', '${mat}', '${bin}', 1000, '${g}', 'ACTIVE')`);
    lots.push({ barcode: ((await must('warehouse', 'POST', `/v1/floor/lots/${ib}/barcode`)) as { barcode: string }).barcode, bin: binCode });
  }
  const order = randomUUID(), pl = randomUUID();
  sql(`insert into production.production_order (production_order_id, order_qty, uom_id, status) values ('${order}', 1, '${g}', 'INPROGRESS')`);
  sql(`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values ('${pl}', '${order}', 'ACTIVE')`);
  sql(`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, issued_qty, uom_id, status) values ('${randomUUID()}', '${order}', '${mat}', 125.5, false, '${g}', 'ACTIVE')`);
  sql(`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status) values ('${randomUUID()}', '${pl}', '${mat}', 125.5, '${g}', 'ACTIVE')`);
  const job = (await must('production', 'POST', '/v1/floor/jobs', { productionOrderId: order, steps: ['Stir 10 minutes'] })) as { floorJobId: string; jobNo: string };
  return { ...job, code, colour, lot: lots[0]!, lots };
}

/** KIOSK_SHOTS names a folder: a picture of the screen as it stands, named by width and language. */
export async function kioskShot(page: Page, name: string) {
  const dir = process.env.KIOSK_SHOTS; if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const vp = page.viewportSize()!, lang = await page.locator('.kx').first().getAttribute('data-kx-lang').catch(() => 'en');
  await page.screenshot({ path: join(dir, `${name}-${vp.width}x${vp.height}-${lang ?? 'en'}.png`) });
}
