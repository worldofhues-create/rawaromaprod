/* FLOOR-KIOSK: the still of each room of the works, as the kiosk shows it where the tablet cannot draw 3D.
 * Each is the live 3D room photographed whole (web/dollhouse/rooms/<room>.jpg). KIOSK_STILLS names the folder.
 * Run it after web/dollhouse/lab.min.js is rebuilt. It asserts nothing about the product. */
import { join } from 'node:path';
import { test } from '@playwright/test';
import { openNav, signIn } from '../../harness/walk';

test('a still of every room', async ({ page }) => {
  const dir = process.env.KIOSK_STILLS; if (!dir) throw new Error('set KIOSK_STILLS to web/dollhouse/rooms');
  test.setTimeout(300_000);
  // focus mode asks for the whole screen on a floor step, and a full-screen window cannot be given another size
  await page.addInitScript(() => { Element.prototype.requestFullscreen = function () { return Promise.reject(new Error('pictures')); }; });
  await page.setViewportSize({ width: 1200, height: 2400 });
  await signIn(page, 'factory', 'picker'); await openNav(page, 'Pick');
  const rooms = await page.evaluate(() => Object.keys((window as unknown as { RaKiosk: { ROOMS: Record<string, unknown> } }).RaKiosk.ROOMS));
  for (const room of rooms) {
    await page.evaluate((r) => { const K = (window as unknown as { RaKiosk: { stage(v: Element, o: unknown): void } }).RaKiosk; K.stage(document.getElementById('ra-view')!, { room: r, say: r, body: '' }); }, room);
    await page.locator('.ks-clip .kx-3d.on').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1800);
    // the whole room's box, with nothing of the screen's own over it
    await page.addStyleTag({ content: '.ks-room,.kx.ks{overflow:visible!important}.ks-clip{left:0!important;top:0!important;z-index:99}.ks-logo,.ks-tint,.ks-still{display:none!important}' });
    await page.locator('.ks-clip').screenshot({ path: join(dir, `${room}.jpg`), type: 'jpeg', quality: 84 });
  }
});
