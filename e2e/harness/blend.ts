/* The blending machines of the browser walks. Production has none on file until a person adds one, so every
 * walk that adds one retires it again: the next walk starts where the floor starts. */
import { expect, type Page } from '@playwright/test';
import { openNav, signIn, sql } from './walk';

export function retireMachines() {
  sql(`update production.floor_blend set ended_at=now(), ended_by=started_by where machine_id is not null and ended_at is null;
       update platform.device_master set status='revoked' where kind='blending_machine' and status<>'revoked'`);
}

/** An admin adds the machine on Devices, choosing its kind from the console's own list. */
/** `minutes`: the machine's own blending time, when the plant knows it (the Blend screen then offers it). */
export async function registerMachine(page: Page, code: string, kg: number, minutes?: number) {
  await signIn(page, 'factory', 'admin');
  await openNav(page, 'Devices');
  await page.locator('#fo-kind').click();
  await page.locator('.ra-sel').getByRole('option', { name: 'Blending machine', exact: true }).click();
  await expect(page.locator('#fo-kind')).toHaveValue('blending_machine');
  await page.locator('#fo-station').fill('Blending');
  await page.locator('#fo-name').fill(`Blender ${code}`);
  await page.locator('#fo-mcode').fill(code);
  await page.locator('#fo-mmax').fill(String(kg));
  if (minutes) await page.locator('#fo-mmin').fill(String(minutes));
  await page.getByRole('button', { name: 'Add device', exact: true }).click();
  await expect(page.locator('tr', { hasText: `Blender ${code}` })).toContainText(`takes up to ${kg} kg` + (minutes ? ` · blends ${minutes} min` : ''));
}
