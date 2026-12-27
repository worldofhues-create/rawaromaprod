/* Factory: the blending machine, as the mixer meets it. With none on file the station works as it always did;
 * with one on file the machine's label is read too, what does not fit is refused in words, a machine that held
 * another oil asks one question, and ending before the set time asks why.
 * FLOOR-KIOSK: the station is one step on the screen at a time (batch, machine, clean?, "How much time?", Start),
 * so the walk presses what each step gives. The time asked is kept as the planned minutes, so a blend ended at
 * once is always early and gives its reason. The station no longer asks for a speed figure: the owner gave none,
 * and the screen now tells the worker High speed, Slower, Stop (kiosk-floor.spec.ts walks those). */
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { registerMachine, retireMachines } from '../../harness/blend';
import { endBlendEarly, startBlend } from '../../harness/kiosk';
import { master, must } from '../../harness/chain';
import { openNav, signIn, sql, uniq } from '../../harness/walk';
import { wedge } from '../../harness/labels';

test.beforeEach(retireMachines);
test.afterEach(retireMachines);

/** A batch off the mixer, weighed at `kg`. Each one is its own oil. */
async function mixed(no: string, kg = 10) {
  const { kg: uom } = await master();
  const oil = randomUUID(), order = randomUUID(), mg = kg * 1_000_000;
  sql(`insert into production.production_order (production_order_id, order_qty, uom_id, status) values ('${order}', 1, '${uom}', 'INPROGRESS');
       insert into production.oil_batch_master (oil_batch_id, batch_number, uom_id, status) values ('${oil}', '${no}', '${uom}', 'ACTIVE');
       insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, batch_no, oil_batch_id, mixed_dt, input_mg, output_mg, output_by, output_dt)
       values ('${randomUUID()}', 'J${no}', '${order}', '${randomUUID()}', 'DONE', '${no}', '${oil}', now(), ${mg}, ${mg}, 'walk', now())`);
  return { no, oil };
}
const open = async (page: Page) => { await signIn(page, 'factory', 'mixer'); await openNav(page, 'Blend'); await expect(page.locator('#fl-bl-code')).toBeVisible(); };
/** Back to the first step from wherever the last walk left the station (a refusal stays on its own step). */
const first = async (page: Page) => {
  for (let i = 0; i < 4; i++) {
    await expect(page.locator('#fl-bl-code, #kx-back').first()).toBeVisible(); // a step is drawn (not the moment between two)
    if (await page.locator('#fl-bl-code').isVisible()) return;
    await page.locator('#kx-back').click();
  }
  await expect(page.locator('#fl-bl-code')).toBeVisible();
};
const both = async (page: Page, batch: string, machine: string) => { await first(page); await wedge(page, '#fl-bl-code', batch); await expect(page.locator('#fl-bl-m')).toBeFocused(); await wedge(page, '#fl-bl-m', machine); };

test('no machine on file: the MIXED label alone starts the blend, and ending it hands the batch to QC 1', async ({ page }, info) => {
  const b = await mixed(`BN-${uniq('N', info)}`);
  await open(page);
  await expect(page.locator('#fl-bl-m')).toHaveCount(0);
  await wedge(page, '#fl-bl-code', b.no);
  await startBlend(page);
  await endBlendEarly(page, b.oil, 'walk: ended at once');
  await expect(page.locator('.toast', { hasText: 'It goes to QC 1' })).toBeVisible();
  expect(sql(`select ended_at is not null and machine_id is null from production.floor_blend where oil_batch_id='${b.oil}'`)).toBe('t');
});

test('a machine on file: wrong label, too heavy, busy and out of use are refused in words; a typed code needs a reason', async ({ page }, info) => {
  const u = uniq('M', info), bm = `BM-${u}`.slice(0, 20).toUpperCase();
  const a = await mixed(`BA-${u}`), heavy = await mixed(`BH-${u}`, 40), c = await mixed(`BC-${u}`);
  await registerMachine(page, bm, 25);
  await open(page);
  const no = page.locator('#fl-err');
  await both(page, a.no, 'BM-NOT-HERE');
  await expect(no).toContainText('BM-NOT-HERE');
  await both(page, heavy.no, bm);
  await expect(no).toContainText('25 kg');
  await first(page);
  await page.locator('#fl-bl-code').fill(a.no);
  await page.locator('#fl-bl-go').click();
  await expect(no).toHaveText('A typed code needs a reason.');
  await page.locator('#fl-bl-why').fill('label is wet');
  await page.locator('#fl-bl-go').click();
  await page.locator('#fl-bl-m').fill(bm);
  await page.locator('#fl-bl-go').click();
  await expect(no).toHaveText('A typed code needs a reason.');
  await page.locator('#fl-bl-mwhy').fill('label is worn');
  await page.locator('#fl-bl-go').click();
  await startBlend(page);
  await expect(page.locator(`[data-end="${a.oil}"]`)).toBeVisible();
  expect(sql(`select machine_method || '|' || machine_reason || '|' || planned_minutes from production.floor_blend where oil_batch_id='${a.oil}'`)).toBe('TYPED|label is worn|15');
  expect(sql(`select method || '|' || reason from production.floor_handoff where subject_id='${a.oil}' and stage='BLEND'`), 'the typed batch code kept its reason too').toBe('TYPED|label is wet');
  await both(page, c.no, bm);
  await expect(no).toContainText(a.no);
  await first(page);
  await page.locator(`[data-open="${a.oil}"]`).click();
  await endBlendEarly(page, a.oil, 'walk: the next batch is waiting');
  await expect(page.locator(`[data-open="${a.oil}"]`)).toHaveCount(0);
  await expect(page.locator('#fl-bl-code')).toBeVisible();

  await signIn(page, 'factory', 'admin');
  await openNav(page, 'Devices');
  await page.locator('tr', { hasText: bm }).getByRole('button', { name: 'Take out of use' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Take out of use' }).click();
  await expect(page.locator('tr', { hasText: bm })).toContainText('Out of use');
  await open(page);
  await both(page, c.no, bm);
  await expect(no).toContainText('out of use');
});

test('a machine that held another oil asks once, and ending before the set time asks why', async ({ page }, info) => {
  const u = uniq('K', info), bm = `BM-${u}`.slice(0, 20).toUpperCase();
  const a = await mixed(`BA-${u}`), b = await mixed(`BB-${u}`);
  await registerMachine(page, bm, 25);
  await must('admin', 'POST', '/v1/policies/blend.minutes/versions', { body: { rules: [], hasDefault: true, defaultValue: 30 }, reason: 'walk: thirty minutes' });
  try {
    await open(page);
    await both(page, a.no, bm);
    await expect(page.locator('#fl-bl-min'), 'the rule\'s thirty minutes are the time already chosen').toHaveText('30');
    await startBlend(page);
    await expect(page.locator(`[data-left="${a.oil}"]`)).toContainText(/(29|30) min/);
    expect(sql(`select planned_minutes || '|' || (planned_rule_version is not null) from production.floor_blend where oil_batch_id='${a.oil}'`), 'the rule\'s minutes, kept with the rule\'s version').toBe('30|true');
    await page.locator(`[data-end="${a.oil}"]`).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Why end it now?').fill('walk: cannot wait');
    await sheet.getByRole('button', { name: /End blend/ }).click();
    await expect(page.locator(`[data-end="${a.oil}"]`)).toHaveCount(0);
    expect(sql(`select early_reason from production.floor_blend where oil_batch_id='${a.oil}'`)).toBe('walk: cannot wait');
    await both(page, b.no, bm);
    await expect(page.locator('#fl-bl-ask')).toContainText(`Cleaned since ${a.no}?`);
    if (process.env.JOURNEY_SHOTS) await page.screenshot({ path: `${process.env.JOURNEY_SHOTS}/${info.project.name.replace('chromium-', '')}/blend-cleaned.png`, fullPage: true });
    await page.locator('#fl-bl-dirty').click();
    await expect(page.locator('#fl-err')).toContainText(`Clean ${bm} first`);
    await wedge(page, '#fl-bl-m', bm);
    await page.locator('#fl-bl-clean').click();
    await startBlend(page);
    await expect(page.locator(`[data-end="${b.oil}"]`)).toBeVisible();
    expect(sql(`select cleaned_after_batch || '|' || (cleaned_confirmed_by is not null) from production.floor_blend where oil_batch_id='${b.oil}'`)).toBe(`${a.no}|true`);
  } finally {
    await must('admin', 'POST', '/v1/policies/blend.minutes/versions', { body: { rules: [], hasDefault: true, defaultValue: null }, reason: 'walk: back to no set time' });
  }
});
