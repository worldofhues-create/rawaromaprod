/* FLOOR-FAULTS: QC, Test queue: every action of every row is on the screen, on a 1280 laptop and a 1440 desk.
 * They ran past the right edge, so QC saw "Rec" and no Accept or Reject without finding the sideways scroll. */
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { master, receivedLot } from '../../harness/chain';
import { openNav, signIn } from '../../harness/walk';

test('Test queue: no action button is cut off at the right edge', async ({ page }) => {
  // focus mode asks for the whole screen, and a full-screen window cannot be given another size
  await page.addInitScript(() => { Element.prototype.requestFullscreen = () => Promise.reject(new Error('sizes')); });
  await master();
  await receivedLot(6);
  await signIn(page, 'factory', 'qc');
  await openNav(page, 'Test queue');
  await expect(page.locator('#ra-results .ra-act').first()).toBeVisible();
  for (const [width, height] of [[1024, 768], [1280, 800], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    if (process.env.FAULT_SHOTS) await page.screenshot({ path: join(process.env.FAULT_SHOTS, `qc-queue-${width}.png`) });
    const cut = await page.evaluate(() => {
      const box = document.querySelector('#ra-results')!.getBoundingClientRect(), right = Math.min(innerWidth, box.right);
      return [...document.querySelectorAll<HTMLElement>('#ra-results .ra-act')].map((b) => ({ t: b.textContent, r: b.getBoundingClientRect() }))
        .filter((b) => b.r.right > right + 1 || b.r.left < box.left - 1).map((b) => `${b.t}: ${Math.round(b.r.left)} to ${Math.round(b.r.right)} in ${Math.round(right)}`);
    });
    expect(cut, `at ${width}`).toEqual([]);
    // and the row's own number is still beside them, not under them
    const under = await page.evaluate(() => { const tr = document.querySelector('#ra-results tbody tr')!; return tr.firstElementChild!.getBoundingClientRect().right > tr.querySelector('.ra-actc')!.getBoundingClientRect().left; });
    expect(under, `the lot number is covered at ${width}`).toBe(false);
  }
});
