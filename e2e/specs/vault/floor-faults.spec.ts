/* FLOOR-FAULTS: the Upload recipes card on a phone: the box to paste into stays inside its card, and the card says what the
 * sheet needs in the words on the sheet, not in field names. */
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { signIn, vaultGo } from '../../harness/walk';

test('Upload recipes: nothing runs past the card, at any width', async ({ page }) => {
  await signIn(page, 'vault', 'formulator');
  await vaultGo(page, '#/recipes', 'Recipes needed');
  await expect(page.locator('#rac-pl')).toBeHidden({ timeout: 20_000 });
  const card = page.locator('#recipe-upload');
  for (const [width, height] of [[390, 844], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    await card.scrollIntoViewIfNeeded();
    if (process.env.FAULT_SHOTS) await page.screenshot({ path: join(process.env.FAULT_SHOTS, `vault-upload-${width}.png`) });
    const out = await card.evaluate((c) => { const cs = getComputedStyle(c), r = c.getBoundingClientRect(), right = r.right - parseFloat(cs.paddingRight);
      return [...c.querySelectorAll<HTMLElement>('*')].filter((e) => e.getBoundingClientRect().right > right + 1).map((e) => `${e.tagName}.${e.className} to ${Math.round(e.getBoundingClientRect().right)} in ${Math.round(right)}`); });
    expect(out, `at ${width}`).toEqual([]);
  }
});

test('Compliance data: the box to paste into stays inside its card on a phone', async ({ page }) => {
  await signIn(page, 'vault', 'vault_approver');
  await vaultGo(page, '#/compliance', 'Compliance data');
  await expect(page.locator('#rac-pl')).toBeHidden({ timeout: 20_000 });
  const box = page.locator('.card > textarea.fld').first();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(box).toBeVisible();
  if (process.env.FAULT_SHOTS) { await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(process.env.FAULT_SHOTS, 'vault-compliance-390.png') }); }
  expect(await box.evaluate((t) => t.getBoundingClientRect().right <= t.parentElement!.getBoundingClientRect().right)).toBe(true);
  for (const kind of ['allergen', 'ifra', 'allergen_ref']) {
    await page.locator('.card select.fld').first().selectOption(kind);
    expect(await box.locator('..').innerText(), kind).not.toMatch(/[a-z]+_[a-z]+/);
  }
});

test('the import help names columns as the sheet shows them', async ({ page }) => {
  await signIn(page, 'vault', 'formulator');
  await vaultGo(page, '#/recipes', 'Recipes needed');
  const card = page.locator('#recipe-upload');
  await expect(card).toBeVisible();
  const words = `${await card.innerText()} ${await card.locator('textarea').getAttribute('placeholder')}`;
  expect(words, 'a field name on a staff screen').not.toMatch(/[a-z]+_[a-z]+/);
});
