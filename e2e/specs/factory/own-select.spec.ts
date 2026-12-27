/* Factory: every dropdown opens the console's own list (web/select.js), by mouse, touch and keys. */
import { expect, test } from '@playwright/test';
import { openNav, signIn } from '../../harness/walk';

test('a dropdown opens our own list, works by keys, and Escape closes the list before the sheet behind it', async ({ page }, info) => {
  const shot = async (n: string) => { if (process.env.JOURNEY_SHOTS) await page.screenshot({ path: `${process.env.JOURNEY_SHOTS}/${info.project.name.replace('chromium-', '')}/${n}.png` }); };
  await signIn(page, 'factory', 'admin');
  await openNav(page, 'Devices');
  const kind = page.locator('#fo-kind'), list = page.locator('.ra-sel');
  if (info.project.name.endsWith('375')) await kind.tap(); else await kind.click();
  await expect(list.getByRole('option')).toHaveCount(await kind.locator('option').count());
  await shot('select-open');
  await page.evaluate(() => document.documentElement.classList.add('ra-kiosk'));
  await shot('select-open-kiosk');
  await page.evaluate(() => document.documentElement.classList.remove('ra-kiosk'));
  await page.keyboard.type('kio');
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(kind).toHaveValue('kiosk');
  await expect(kind).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(kind).toHaveValue('kiosk');
  await page.locator('#fo-lang').click();
  await page.locator('#fo-name').click();
  await expect(list).toHaveCount(0);

  await signIn(page, 'factory', 'receiving');
  await openNav(page, 'Gate entries');
  await page.locator('#ra-new').click();
  const vendor = page.getByRole('dialog').locator('select').first();
  await vendor.focus();
  await page.keyboard.press('Enter');
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(page.getByRole('dialog')).toBeVisible();
});
