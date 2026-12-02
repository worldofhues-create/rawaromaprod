/* Factory: E090, production station by station. The Stations screen draws each stage's stations, a
 * supervisor takes one out with a reason, and the job queued there is moved or held where the screen
 * shows it, with no console error at either width. */
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { must } from '../../harness/chain';
import { openNav, signIn, sql, uniq } from '../../harness/walk';

const letters = () => Array.from({ length: 7 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');

/** One coded material with a released lot, on a pick list, opened on the floor with a pick need. */
async function job(info: Parameters<Parameters<typeof test>[1]>[1], cap: string) {
  const fam = uniq('fsq', info).toLowerCase();
  await must('admin', 'PUT', `/v1/floor/families/${fam}`, { familyName: 'Station walk', colourName: 'Tone' + letters(), colourHex: '#E8C547' });
  const mat = randomUUID();
  sql(`insert into masterdata.material (material_id, material_code, material_name, status) values ('${mat}', '${uniq('MS', info)}', 'Station walk oil', 'ACTIVE')`);
  await must('procurement', 'POST', '/v1/floor/codes', { materialId: mat, familyCode: fam });
  sql(`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values ('${randomUUID()}', 'g', 'gram', 'ACTIVE') on conflict do nothing`);
  const g = sql(`select uom_id from platform.uom_master where uom_code='g'`);
  const rb = randomUUID(), ib = randomUUID(), bin = randomUUID();
  sql(`insert into location.bin_master (bin_id, bin_code, status) values ('${bin}', '${uniq('BS', info)}${letters()}', 'ACTIVE')`);
  sql(`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, expiry_date, status) values ('${rb}', '${mat}', '${uniq('RMS', info)}${letters()}', '2099-01-01', 'ACTIVE')`);
  sql(`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values ('${randomUUID()}', '${rb}', 'ACCEPT')`);
  sql(`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, storage_location_id, quantity_on_hand, uom_id, status) values ('${ib}', '${rb}', '${mat}', '${bin}', 1000, '${g}', 'ACTIVE')`);
  const order = randomUUID(), pl = randomUUID();
  sql(`insert into production.production_order (production_order_id, order_qty, uom_id, status) values ('${order}', 1, '${g}', 'INPROGRESS')`);
  sql(`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values ('${pl}', '${order}', 'ACTIVE')`);
  sql(`insert into production.production_order_ingredients (production_order_ingredient_id, production_order_id, material_id, required_qty, issued_qty, uom_id, status) values ('${randomUUID()}', '${order}', '${mat}', 10, false, '${g}', 'ACTIVE')`);
  sql(`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status) values ('${randomUUID()}', '${pl}', '${mat}', 10, '${g}', 'ACTIVE')`);
  return (await must('production', 'POST', '/v1/floor/jobs', { productionOrderId: order, stationNeeds: { PICK: [cap] } })) as { floorJobId: string; jobNo: string };
}

test('E090: the Stations screen shows each station and its queue; taking a station out moves or holds its job, in words', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  const cap = uniq('cap', info).toLowerCase();
  const a = uniq('PA', info), b = uniq('PB', info);
  const sa = (await must('production', 'POST', '/v1/floor/stations', { code: a, name: 'Pick bench A', stage: 'PICK', capabilities: [cap] })) as { station: { floorStationId: string } };
  const j = await job(info, cap);
  await signIn(page, 'factory', 'production');
  await openNav(page, 'Stations');
  const view = page.locator('#ra-view');
  await expect(view).toContainText(a);
  await expect(view).toContainText(j.jobNo);
  await page.screenshot({ path: info.outputPath('stations.png'), fullPage: true });
  // Take the only bench that can do the job out: the job is held, with the reason, on the screen.
  await page.locator(`[data-down="${sa.station.floorStationId}"]`).click();
  await page.locator('[data-ask="reason"]').fill('Scanner cable cut');
  await page.locator('[data-ask-go]').click();
  await expect(view).toContainText('Scanner cable cut');
  await expect(view).toContainText('Held: no station can take these');
  await expect(view).toContainText(`${j.jobNo} is held`);
  // A second bench that can do it is added: the held job is queued there.
  await must('production', 'POST', '/v1/floor/stations', { code: b, name: 'Pick bench B', stage: 'PICK', capabilities: [cap] });
  await openNav(page, 'Floor queue');
  await openNav(page, 'Stations');
  await expect(view).toContainText(b);
  await expect(view).not.toContainText(`${j.jobNo} is held`);
  const held = sql(`select coalesce(station_held_reason, '') from production.floor_job where floor_job_id = '${j.floorJobId}'`);
  expect(held, 'placed at the new bench, no longer held').toBe('');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll').toBe(true);
  await page.screenshot({ path: info.outputPath('stations-after.png'), fullPage: true });
  expect(errors, 'no console errors').toEqual([]);
});
