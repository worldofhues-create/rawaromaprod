/* FLOOR-KIOSK round 3: pictures of the three steps of the new look, at the three sizes, in English and Hindi.
 * It runs only when KIOSK_SHOTS names a folder; it asserts nothing about the product beyond reaching each step. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { retireMachines } from '../../harness/blend';
import { master } from '../../harness/chain';
import { colouredJob, kioskShot, pickLine, startBlend } from '../../harness/kiosk';
import { readLabelOnScreen, wedge } from '../../harness/labels';
import { openNav, signIn, sql, uniq } from '../../harness/walk';

const SIZES = [{ width: 1280, height: 800 }, { width: 1024, height: 768 }, { width: 390, height: 844 }];

// focus mode takes the whole screen on a floor step, and a full-screen window cannot be given a size
const size = async (page: Page, vp: { width: number; height: number }) => { await page.evaluate(async () => { for (let i = 0; i < 20 && document.fullscreenElement; i++) { await document.exitFullscreen().catch(() => undefined); await new Promise((r) => setTimeout(r, 100)); } }); await page.waitForTimeout(300); await page.setViewportSize(vp); };

async function shots(page: Page, name: string, ready: string, room: string) {
  // the 3D room, when this browser can run it; KIOSK_STILLS keeps a still of the one room for where it cannot
  await size(page, { width: 1200, height: 2400 });
  const live = await page.locator('.ks-clip .kx-3d.on').waitFor({ timeout: 20_000 }).then(() => true, () => false);
  if (live && process.env.KIOSK_STILLS) {
    // the whole room's box, with nothing of the screen's own over it (the logo, the colour on the bottle)
    await page.waitForTimeout(1500);
    await page.addStyleTag({ content: '.ks-room,.kx.ks{overflow:visible!important}.ks-clip{left:0!important;top:0!important;z-index:99}.ks-logo,.ks-tint,.ks-still{display:none!important}' }).then((h) => h.evaluate((e) => e.setAttribute('id', 'zz-still')));
    await page.locator('.ks-clip').screenshot({ path: join(process.env.KIOSK_STILLS, `${room}.jpg`), type: 'jpeg', quality: 84 });
    await page.evaluate(() => document.getElementById('zz-still')?.remove());
  }
  for (const lang of ['en', 'hi']) {
    if ((await page.locator('.kx').getAttribute('data-kx-lang')) !== lang) await page.locator('#kx-lang').click();
    await expect(page.locator('.kx')).toHaveAttribute('data-kx-lang', lang);
    for (const vp of SIZES) {
      await size(page, vp);
      await expect(page.locator(ready)).toBeVisible();
      await page.waitForTimeout(900);
      await kioskShot(page, name);
    }
  }
  if ((await page.locator('.kx').getAttribute('data-kx-lang')) !== 'en') await page.locator('#kx-lang').click();
  await size(page, { width: 1280, height: 800 });
}

test('the new look: pick, weigh and the blend clock', async ({ page }, info) => {
  test.setTimeout(400_000);
  // focus mode asks for the whole screen on a floor step, and a full-screen window cannot be given another size
  await page.addInitScript(() => { Element.prototype.requestFullscreen = function () { return Promise.reject(new Error('pictures')); }; });
  await page.setViewportSize({ width: 1280, height: 800 });
  // a colour name belongs to one family: an earlier run of these pictures gives its name up (test database only)
  sql(`update masterdata.floor_family_colour set colour_name = colour_name || ' ' || substr(md5(random()::text), 1, 5), colour_hex = '#' || substr(md5(random()::text), 1, 6) where colour_name = 'Saffron'`);
  const j = await colouredJob(info, { hex: '#D9A21B', colour: 'Saffron' });
  await signIn(page, 'factory', 'picker'); await openNav(page, 'Pick');
  await page.locator(`[data-job="${j.floorJobId}"]`).click();
  await expect(page.locator('#fl-pick-go')).toBeVisible();
  await shots(page, 'r3-1-pick-rack', '#fl-pick-here', 'pick');

  const tote = uniq('T', info);
  await pickLine(page, j.lot.bin, j.lot.barcode);
  await page.locator('#fl-tote2').fill(tote);
  const popup = page.waitForEvent('popup');
  await page.locator('#fl-finish').click();
  await (await popup).close();
  await expect.poll(() => sql(`select stage from production.floor_job where floor_job_id='${j.floorJobId}'`)).toBe('VERIFY');
  await signIn(page, 'factory', 'verifier'); await openNav(page, 'Verify');
  await page.locator('#fl-tote').fill(tote); await page.locator('#fl-go').click();
  await readLabelOnScreen(page, tote);
  await expect(page.locator('#fl-wt')).toBeVisible();
  await page.locator('#fl-wt').fill('96');
  await shots(page, 'r3-2-verify-weigh', '#fl-wtick', 'verify');

  await retireMachines();
  const { kg: uom } = await master();
  const no = `KT-${uniq('L', info)}`, oil = randomUUID(), order = randomUUID(), mg = 10_000_000;
  sql(`insert into production.production_order (production_order_id, order_qty, uom_id, status) values ('${order}', 1, '${uom}', 'INPROGRESS');
       insert into production.oil_batch_master (oil_batch_id, batch_number, uom_id, status) values ('${oil}', '${no}', '${uom}', 'ACTIVE');
       insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, batch_no, oil_batch_id, mixed_dt, input_mg, output_mg, output_by, output_dt)
       values ('${randomUUID()}', 'J${no}', '${order}', '${randomUUID()}', 'DONE', '${no}', '${oil}', now(), ${mg}, ${mg}, 'walk', now())`);
  await signIn(page, 'factory', 'mixer'); await openNav(page, 'Blend');
  await wedge(page, '#fl-bl-code', no);
  await startBlend(page);
  await expect(page.locator('#fl-bl-clock')).toBeVisible();
  await page.waitForTimeout(4000);
  await shots(page, 'r3-3-blend-clock', '#fl-bl-clock', 'blend');
});
