/* FLOOR-KIOSK: the floor stations as a worker with little English meets them. One step on the screen; the
 * ingredient as ONE big button in its own colour with the colour's name, its code and the rack; a wrong rack
 * shown red, scanned against needed, and not moving on; the blender asking "How much time?" with 15 chosen,
 * then counting down and telling the worker to slow the machine and stop it; Hindi that stays on the tablet. */
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { registerMachine, retireMachines } from '../../harness/blend';
import { master, must } from '../../harness/chain';
import { blendHome, colouredJob, endBlendEarly, inMore, kioskMoment, kioskShot, kioskView, pickLine, startBlend } from '../../harness/kiosk';
import { wedge } from '../../harness/labels';
import { openNav, signIn, sql, uniq } from '../../harness/walk';

/** WCAG contrast of an element's text against the ground it is printed on (the nearest painted background). MEASURED,
 *  from what the browser computed, for every ingredient colour a walk meets: 4.5:1 or better is the rule. */
const contrast = (page: Page, sel: string) => page.locator(sel).first().evaluate((e) => {
  const rgb = (c: string) => (c.match(/[\d.]+/g) || []).map(Number);
  const lum = (c: number[]) => { const [r, g, b] = c.slice(0, 3).map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
  let g: Element | null = e, bg = [255, 255, 255];
  for (; g; g = g.parentElement) { const c = rgb(getComputedStyle(g).backgroundColor); if (c.length >= 3 && (c[3] === undefined || c[3] > 0.99)) { bg = c; break; } }
  const a = lum(rgb(getComputedStyle(e).color)), b = lum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
});
/** Rack, code and colour name are each printed, seen, and readable on the ingredient's colour. */
async function readable(page: Page, what: string) {
  for (const part of ['.kx-cr b', '.kx-cc', '.kx-cn']) {
    await expect(page.locator(`#fl-pick-go ${part}`), `${what}: ${part}`).toBeVisible();
    expect(await contrast(page, `#fl-pick-go ${part}`), `${what}: contrast of ${part}`).toBeGreaterThanOrEqual(4.5);
  }
}
const openPick = async (page: Page, jobId: string) => { await signIn(page, 'factory', 'picker'); await openNav(page, 'Pick'); await page.locator(`[data-job="${jobId}"]`).click(); await expect(page.locator('#fl-pick-go')).toBeVisible(); };

test('pick: one big button in the ingredient\'s colour with the colour name, code and rack; a wrong rack is red and does not move on', async ({ page }, info) => {
  const j = await colouredJob(info, { hex: '#E8C547' });
  await openPick(page, j.floorJobId);
  const b = page.locator('#fl-pick-go');
  // ONE ingredient on the screen, never a list
  await expect(page.locator('.kx-col')).toHaveCount(1);
  await expect(b).toContainText(j.colour);
  await expect(b.locator('.kx-cc')).toHaveText(j.code!);
  await expect(b.locator('.kx-cr b')).toHaveText(j.lot.bin);
  // the rack is said ONCE (the old look printed it again on the picture of the works)
  expect(await page.locator('#ra-view').evaluate((e, bin) => (e as HTMLElement).innerText.split(bin).length - 1, j.lot.bin)).toBe(1);
  await readable(page, 'yellow');
  await expect(page.locator('.kx-house')).toHaveAttribute('data-room', 'pick');
  await expect(page.locator('#kx-say')).toHaveText('Go to this rack');
  await expect(page.locator('#kx-count')).toHaveText('Item 1 of 1');
  // the button is the ingredient's colour, with ink that can be read on it
  expect(await b.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(232, 197, 71)');
  expect(await b.evaluate((e) => getComputedStyle(e).color)).toBe('rgb(11, 11, 13)');
  // sizes a gloved hand and a tired eye can use
  expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(64);
  expect(await b.locator('.kx-cc').evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(40);
  expect(await b.locator('.kx-cr b').evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(40);
  expect(await page.locator('#kx-say').evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(24);
  // never the material's name, never a quantity
  await expect(page.locator('#ra-view')).not.toContainText('Kiosk walk oil');
  await expect(page.locator('#ra-view')).not.toContainText('125');
  await kioskShot(page, 'pick-1-go');

  // tapping the button opens the scan step; it does not pick
  await b.click();
  await expect(page.locator('#kx-say')).toHaveText('Scan the rack');
  await expect(page.locator('#fl-bin')).toBeFocused();
  await kioskShot(page, 'pick-2-rack');
  await wedge(page, '#fl-bin', 'R-NOT-THIS');
  const bad = page.locator('#kx-bad');
  await expect(bad).toBeVisible();
  await expect(bad.locator('.got')).toContainText('R-NOT-THIS');
  await expect(bad.locator('.need')).toContainText(j.lot.bin);
  await expect(bad.locator('.need')).toContainText(j.code!);
  await expect(bad.locator('.need')).toContainText(j.colour);
  await kioskShot(page, 'pick-3-wrong-rack');
  await page.waitForTimeout(1500);
  await expect(bad, 'a wrong scan does not move on by itself').toBeVisible();
  expect(sql(`select count(*) from production.floor_line where floor_job_id='${j.floorJobId}' and picked_batch_id is not null`)).toBe('0');
  await page.locator('#fl-again').click();
  await expect(page.locator('#fl-bin')).toHaveValue('');

  // the right rack, then the bottle: a green tick, and it moves on by itself
  await wedge(page, '#fl-bin', j.lot.bin);
  await expect(page.locator('#kx-say')).toHaveText('Scan the bottle');
  await expect(page.locator('#fl-lot')).toBeFocused();
  await kioskShot(page, 'pick-4-bottle');
  await wedge(page, '#fl-lot', j.lot.barcode, ']Q1');
  await expect(page.locator('#kx-good')).toBeVisible();
  await kioskMoment(page, 'pick-tick');
  await expect(page.locator('#fl-tote2')).toBeVisible();
  await expect(page.locator('#kx-say')).toHaveText('Scan the tote');
  await kioskShot(page, 'pick-5-tote');
  expect(sql(`select count(*) from production.floor_line where floor_job_id='${j.floorJobId}' and picked_batch_id is not null`)).toBe('1');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll').toBe(true);
});

test('the station picture stands beside the room on the first view only, says Illustration (in Hindi too), and is gone on the colour step', async ({ page }, info) => {
  const j = await colouredJob(info, { hex: '#E8C547' });
  await signIn(page, 'factory', 'picker'); await openNav(page, 'Pick');
  const ph = page.locator('#ra-view .ks-photo');
  await expect(ph.locator('img')).toHaveAttribute('src', '/dollhouse/photos/pick.webp');
  await expect(ph.locator('figcaption')).toHaveText('Illustration');
  await kioskShot(page, 'photo-pick');
  await page.locator('#kx-lang').click();
  await expect(page.locator('#ra-view .ks-photo figcaption')).toHaveText('बनाया हुआ चित्र');
  await kioskShot(page, 'photo-pick');
  await page.locator('#kx-lang').click();
  await openPick(page, j.floorJobId);
  await expect(page.locator('#fl-pick-go')).toBeVisible();
  await expect(page.locator('#ra-view .ks-photo')).toHaveCount(0);
});

test('pick: the server still refuses a wrong rack for the lot scanned, shown red with what is needed', async ({ page }, info) => {
  const j = await colouredJob(info, { hex: '#24387A', lots: 2 });
  await openPick(page, j.floorJobId);
  // white ink on a dark colour
  expect(await page.locator('#fl-pick-go').evaluate((e) => getComputedStyle(e).color)).toBe('rgb(255, 255, 255)');
  await readable(page, 'dark blue');
  await kioskShot(page, 'pick-dark');
  // the second lot's rack, then the first lot's bottle: the picker said "another lot", the server says where that bottle lives
  await pickLine(page, j.lots[1]!.bin, j.lots[0]!.barcode, { otherLot: true });
  await expect(page.locator('#kx-bad')).toBeVisible();
  await expect(page.locator('#fl-err')).toContainText('Wrong bin');
  await expect(page.locator('#kx-bad .need')).toContainText(j.lots[0]!.bin);
  expect(sql(`select count(*) from production.floor_line where floor_job_id='${j.floorJobId}' and picked_batch_id is not null`)).toBe('0');
});

test('pick: an ingredient with no colour on file gets a plain "No colour" button, never a made-up colour', async ({ page }, info) => {
  // The server gives every coded material its family's colour, and refuses a job whose line has no floor code,
  // so this is the screen's own guard: a line that reaches it with no colour is drawn plain.
  const j = await colouredJob(info, { hex: '#E8C547' });
  await openPick(page, j.floorJobId);
  const html = await page.evaluate(() => (window as unknown as { RaKiosk: { colourBtn: (l: unknown, rack: string | null, o: unknown) => string } }).RaKiosk
    .colourBtn({ floorCode: 'X-0001', colourName: null, colourHex: null, initial: null }, 'R-7', { id: 'probe', block: true }));
  // drawn where the step draws its one thing, in place of this job's own block
  await page.evaluate((h) => { document.querySelector('#ra-view .kx-main')!.innerHTML = h; }, html);
  const b = page.locator('#probe');
  await expect(b).toContainText('No colour');
  await expect(b).toHaveClass(/none/);
  await expect(b).toHaveAttribute('data-colour', '');
  expect(await b.getAttribute('style')).toBeNull();
  await expect(b.locator('.kx-cr b')).toHaveText('R-7');
  await expect(b.locator('.kx-cc')).toHaveText('X-0001');
  // a colour name with a hex that is not a colour is no colour either: nothing is guessed from the name
  const odd = await page.evaluate(() => (window as unknown as { RaKiosk: { colourBtn: (l: unknown, rack: string | null, o: unknown) => string } }).RaKiosk
    .colourBtn({ floorCode: 'X-0002', colourName: 'Blue', colourHex: 'blue-ish', initial: 'B' }, null, { id: 'probe2' }));
  expect(odd).toContain('No colour');
  expect(odd).not.toContain('background');
  for (const part of ['.kx-cr b', '.kx-cc', '.kx-cn']) expect(await contrast(page, `#probe ${part}`), `no colour: ${part}`).toBeGreaterThanOrEqual(4.5);
});

test('pick: after a coloured item, an item with no colour has a plain bottle in the room, never the colour before it', async ({ page }, info) => {
  // SAFETY (round 5): the room's bottle is the ingredient's colour, so it must never keep the colour of the item
  // before. The server gives every coded material a colour, so the item with none is made on the wire: the same
  // job's answer with its colour taken off, as a line with no colour on file would arrive.
  const j = await colouredJob(info, { hex: '#E8C547' });
  await openPick(page, j.floorJobId);
  // the coloured item: the room's bottle carries its colour
  await expect(page.locator('.ks-room .ks-tint')).toHaveCount(1);
  expect(await page.locator('.ks-room .ks-tint').evaluate((e) => getComputedStyle(e).getPropertyValue('--ks-c').trim().toUpperCase())).toBe('#E8C547');
  await expect(page.locator('#fl-pick-go')).toHaveAttribute('data-colour', j.colour);
  // the next thing on the screen has no colour (the page's own call to the server is wrapped; the screen reads
  // the answer exactly as it reads any other)
  await page.evaluate((id) => {
    const w = window as unknown as { tunnel: (path: string, opts?: { method?: string }) => Promise<{ status: number; json: { data: { lines: Array<Record<string, unknown>> } } }> };
    const real = w.tunnel;
    w.tunnel = async (path, opts) => {
      const r = await real(path, opts);
      if (path === `/v1/floor/jobs/${id}/pick` && (!opts || !opts.method || opts.method === 'GET')) for (const l of r.json.data.lines) { l.colourName = null; l.colourHex = null; l.initial = null; }
      return r;
    };
  }, j.floorJobId);
  await page.locator('#kx-back').click();
  await page.locator(`[data-job="${j.floorJobId}"]`).click();
  const b = page.locator('#fl-pick-go');
  await expect(b).toContainText('No colour');
  await expect(b).toHaveClass(/none/);
  await expect(b).toHaveAttribute('data-colour', '');
  await expect(page.locator('.ks-room .ks-tint'), 'no colour on the bottle in the room').toHaveCount(0);
  expect(await page.locator('.ks-room').evaluate((e) => e.innerHTML)).not.toMatch(/E8C547/i);
  // and through the scan steps of that item
  await b.click();
  await expect(page.locator('#fl-bin')).toBeVisible();
  await expect(page.locator('.ks-room .ks-tint')).toHaveCount(0);
  await page.locator('#kx-back').click();
  await expect(b).toBeVisible();
  await kioskShot(page, 'pick-no-colour');
});

test('a pale colour has an edge on the white pane (round 5: it must be seen to end); its rack, code and name are in ink and readable', async ({ page }, info) => {
  const j = await colouredJob(info, { hex: '#FFFFFF' });
  await openPick(page, j.floorJobId);
  const b = page.locator('#fl-pick-go');
  await expect(b).toHaveClass(/pale/);
  // was: no border at all. The owner's review asked for a visible edge on pale and white blocks; a block of a
  // strong colour still has none (the yellow one is checked below).
  expect(await b.evaluate((e) => getComputedStyle(e).boxShadow)).toMatch(/rgb\(138, 148, 163\).*3px.*inset|inset.*3px/);
  expect(await b.evaluate((e) => getComputedStyle(e).color)).toBe('rgb(11, 11, 13)');
  await readable(page, 'white');
  await expect(b).toContainText(j.colour);
  await kioskShot(page, 'pick-pale');
});

test('Hindi: the language button turns every step to Hindi, stays chosen on the tablet, and the colour name stays as printed', async ({ page }, info) => {
  const j = await colouredJob(info, { hex: '#B3261E' });
  await openPick(page, j.floorJobId);
  await expect(page.locator('#kx-say')).toHaveText('Go to this rack');
  await page.locator('#kx-lang').click();
  await expect(page.locator('#kx-say')).toHaveText('इस रैक पर जाओ');
  await expect(page.locator('.kx')).toHaveAttribute('lang', 'hi');
  await expect(page.locator('#kx-count')).toHaveText('सामान 1 में से 1');
  await expect(page.locator('#fl-pick-go .kx-cr small')).toHaveText('रैक');
  await expect(page.locator('#fl-pick-go')).toContainText(j.colour); // the name on the label is still there to match
  await expect(page.locator('#fl-pick-go .kx-cc')).toHaveText(j.code!);
  await kioskShot(page, 'pick-1-go');
  await page.locator('#fl-pick-go').click();
  await expect(page.locator('#kx-say')).toHaveText('रैक स्कैन करो');
  await kioskShot(page, 'pick-2-rack');
  await page.locator('#fl-bin').fill('GALAT');
  await page.locator('#fl-tick').click();
  await expect(page.locator('#kx-bad h3')).toHaveText('गलत रैक');
  await expect(page.locator('#kx-bad .got small').first()).toHaveText('आपने स्कैन किया');
  await kioskShot(page, 'pick-3-wrong-rack');
  // it stays chosen on this tablet: a fresh sign-in opens in Hindi
  expect(await page.evaluate(() => localStorage.getItem('ra.kiosk.lang'))).toBe('hi');
  await openPick(page, j.floorJobId);
  await expect(page.locator('#kx-say')).toHaveText('इस रैक पर जाओ');
  await signIn(page, 'factory', 'mixer');
  await openNav(page, 'Blend');
  await expect(page.locator('#kx-say')).toHaveText('बैच का लेबल स्कैन करो');
  await kioskShot(page, 'blend-1-batch');
  await page.locator('#kx-lang').click();
  await expect(page.locator('#kx-say')).toHaveText('Scan the batch label');
});

/* ── the blender ── */
test.describe('blend time', () => {
  test.beforeEach(retireMachines);
  test.afterEach(retireMachines);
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
  const planned = (oil: string) => sql(`select planned_minutes from production.floor_blend where oil_batch_id='${oil}'`);

  test('it asks "How much time?" with 15 chosen; Start keeps 15; the countdown says High speed; ending early asks why', async ({ page }, info) => {
    const b = await mixed(`KT-${uniq('A', info)}`);
    for (const x of ['W1', 'W2', 'W3', 'W4']) await mixed(`KT-${uniq(x, info)}`); // more waiting than the step shows
    await open(page);
    await expect(page.locator('#kx-say')).toHaveText('Scan the batch label');
    await expect(page.locator('.kx-house')).toHaveAttribute('data-room', 'blend');
    // waiting batches: at most three rows to press, the rest behind More; pressing one fills the field, nothing else
    const waits = page.locator('#fl-bl-waiting [data-fill]');
    expect(await waits.count()).toBeGreaterThanOrEqual(1);
    expect(await waits.count() + await page.locator('#fl-bl-running [data-open]').count()).toBeLessThanOrEqual(3);
    expect((await waits.first().boundingBox())!.height).toBeGreaterThanOrEqual(63.5);
    await expect(page.locator('#ra-view .kx-wait')).toHaveCount(0);
    const firstNo = (await waits.first().getAttribute('data-fill'))!;
    await waits.first().click();
    await expect(page.locator('#fl-bl-code')).toHaveValue(firstNo);
    await expect(page.locator('#kx-say')).toHaveText('Scan the batch label');
    await inMore(page, async () => { await expect(page.locator('#fl-bl-waiting-more [data-fill]').first()).toBeVisible(); });
    await kioskShot(page, 'blend-1-batch');
    await page.locator('#fl-bl-code').fill('');
    await wedge(page, '#fl-bl-code', b.no);
    await expect(page.locator('#fl-bl-m'), 'no machine on file: the machine step is skipped').toHaveCount(0);
    await expect(page.locator('#kx-say')).toHaveText('How much time?');
    await expect(page.locator('#fl-bl-min')).toHaveText('15');
    await expect(page.locator('[data-min="15"]')).toHaveAttribute('aria-pressed', 'true');
    for (const id of ['#fl-bl-minus', '#fl-bl-plus', '#fl-bl-start', '[data-min="30"]']) expect((await page.locator(id).boundingBox())!.height, id).toBeGreaterThanOrEqual(64);
    await kioskShot(page, 'blend-3-time');
    await startBlend(page);
    const speed = page.locator('#fl-bl-speed');
    await expect(speed).toHaveAttribute('data-phase', 'high');
    await expect(speed).toContainText('High speed');
    await expect(page.locator('#kx-say'), 'ONE line at the top: the speed').toHaveText('High speed');
    await expect(page.locator('#fl-bl-clock')).toHaveText(/^1[45]:\d\d$/);
    await expect(page.locator(`[data-left="${b.oil}"]`)).toContainText(/(14|15) min left/);
    await expect(page.locator('#ra-view'), 'no speed figure is ever printed: none was given').not.toContainText(/rpm|turns a minute/i);
    await kioskShot(page, 'blend-4-high-speed');
    expect(planned(b.oil)).toBe('15');
    const t0 = await page.locator('#fl-bl-clock').textContent();
    await expect.poll(() => page.locator('#fl-bl-clock').textContent(), { message: 'the clock counts down' }).not.toBe(t0);
    // ending now is early: the planned minutes are the ones asked for
    await page.locator(`[data-end="${b.oil}"]`).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: /End blend/ }).click();
    expect(sql(`select ended_at is null from production.floor_blend where oil_batch_id='${b.oil}'`), 'no reason, not ended').toBe('t');
    await sheet.getByLabel('Why end it now?').fill('walk: the motor smells hot');
    await sheet.getByRole('button', { name: /End blend/ }).click();
    await expect(page.locator('.toast', { hasText: 'It goes to QC 1' })).toBeVisible();
    expect(sql(`select early_reason from production.floor_blend where oil_batch_id='${b.oil}'`)).toBe('walk: the motor smells hot');
  });

  test('the time is changed with the big plus, minus and choices, and what is started with is kept; then Slower step by step, then Stop', async ({ page }, info) => {
    const b = await mixed(`KT-${uniq('B', info)}`);
    await open(page);
    await wedge(page, '#fl-bl-code', b.no);
    await page.locator('[data-min="20"]').click();
    await expect(page.locator('#fl-bl-min')).toHaveText('20');
    await page.locator('#fl-bl-plus').click(); await page.locator('#fl-bl-plus').click(); await page.locator('#fl-bl-minus').click();
    await expect(page.locator('#fl-bl-min')).toHaveText('21');
    await expect(page.locator('[data-min="20"]')).toHaveAttribute('aria-pressed', 'false');
    await startBlend(page);
    await expect(page.locator('#fl-bl-speed')).toHaveAttribute('data-phase', 'high');
    expect(planned(b.oil)).toBe('21');
    expect(sql(`select planned_rule_version is null from production.floor_blend where oil_batch_id='${b.oil}'`), 'the minutes were asked, not a rule').toBe('t');
    // the 21 minutes pass (the walk moves the start back; nobody waits 21 minutes): the first step down
    const back = async (min: number) => { sql(`update production.floor_blend set started_at = now() - interval '${min} seconds' where oil_batch_id='${b.oil}'`); await blendHome(page); await page.locator(`[data-open="${b.oil}"]`).click(); };
    await back(21 * 60 + 5);
    const speed = page.locator('#fl-bl-speed');
    await expect(speed).toHaveAttribute('data-phase', 'slow');
    await expect(speed).toHaveAttribute('data-step', '1');
    await expect(speed).toContainText('Slower');
    await expect(page.locator('#fl-bl-clock')).toHaveText(/^00:\d\d$/);
    await kioskShot(page, 'blend-5-slower');
    await back(21 * 60 + 125);
    await expect(speed).toHaveAttribute('data-step', '3');
    // three steps of one minute (the blend.slowdown rule as shipped), then Stop
    await back(21 * 60 + 185);
    await expect(speed).toHaveAttribute('data-phase', 'stop');
    await expect(page.locator('#kx-say')).toHaveText('Stop the machine');
    await expect(page.locator('#fl-bl-clock')).toHaveCount(0);
    await kioskShot(page, 'blend-6-stop');
    // the minutes are up: End needs no reason, and the batch goes to QC 1
    await page.locator(`[data-end="${b.oil}"]`).click();
    await expect(page.locator('.toast', { hasText: 'It goes to QC 1' })).toBeVisible();
    expect(sql(`select (ended_at is not null) || '|' || coalesce(early_reason, '') from production.floor_blend where oil_batch_id='${b.oil}'`)).toBe('true|');
    // QC 1: the blended batch is put on its rack, one step a screen (scan the batch, then the rack)
    const rack = `RK-${uniq('K', info)}`;
    sql(`insert into location.rack_master (rack_id, rack_code, rack_name, status) values ('${randomUUID()}', '${rack}', 'QC 1 rack', 'ACTIVE')`);
    // the rack takes only a batch QC 1 approved (the server's rule, proven in c25d-blend-rack.test.ts): this walk is
    // about the two rack screens, so the approval is put on file directly
    sql(`insert into quality.batch_qc_round (oil_batch_id, round_no, qc_checkpoint_set_id, inspector_id, results, decision, reasons, policy_version, stage)
         values ('${b.oil}', 1, '${randomUUID()}', 'walk', '[]', 'APPROVE', '[]', 1, 'QC1')`);
    await signIn(page, 'factory', 'qc'); await openNav(page, 'QC rack');
    await expect(page.locator('#fl-rk-batch')).toBeVisible();
    await expect(page.locator('.kx-house')).toHaveAttribute('data-room', 'qc');
    await kioskView(page);
    await expect(page.locator('#fl-rk-batch')).toBeVisible();
    await kioskShot(page, 'qc-1-batch');
    await wedge(page, '#fl-rk-batch', b.no);
    await expect(page.locator('#fl-rk-loc')).toBeVisible();
    await expect(page.locator('#fl-rk-b')).toHaveText(b.no);
    await kioskShot(page, 'qc-2-rack');
    await wedge(page, '#fl-rk-loc', rack);
    await expect(page.locator('#kx-good')).toBeVisible();
    await expect(page.locator('.toast', { hasText: `on rack ${rack}` })).toBeVisible();
  });

  test('a machine with its own minutes on Devices offers them instead of 15; the slow-down follows the rule on the Rules screen', async ({ page }, info) => {
    const u = uniq('D', info), bm = `KM-${u}`.slice(0, 20).toUpperCase();
    const b = await mixed(`KT-${u}`);
    await registerMachine(page, bm, 25, 25);
    await must('admin', 'POST', '/v1/policies/blend.slowdown/versions', { body: { rules: [], hasDefault: true, defaultValue: { steps: 2, minutes_each: 2 } }, reason: 'walk: two steps of two minutes' });
    try {
      await open(page);
      await wedge(page, '#fl-bl-code', b.no);
      await expect(page.locator('#kx-say')).toHaveText('Scan the machine');
      await expect(page.locator('#fl-bl-m')).toBeFocused();
      await kioskShot(page, 'blend-2-machine');
      await wedge(page, '#fl-bl-m', bm);
      await expect(page.locator('#fl-bl-min')).toHaveText('25');
      await expect(page.locator('[data-min="25"]')).toHaveAttribute('aria-pressed', 'true');
      await startBlend(page);
      await expect(page.locator('#fl-bl-speed')).toHaveAttribute('data-phase', 'high');
      expect(planned(b.oil)).toBe('25');
      sql(`update production.floor_blend set started_at = now() - interval '${25 * 60 + 130} seconds' where oil_batch_id='${b.oil}'`);
      await blendHome(page); await page.locator(`[data-open="${b.oil}"]`).click();
      await expect(page.locator('#fl-bl-speed')).toHaveAttribute('data-step', '2');
      sql(`update production.floor_blend set started_at = now() - interval '${25 * 60 + 245} seconds' where oil_batch_id='${b.oil}'`);
      await blendHome(page); await page.locator(`[data-open="${b.oil}"]`).click();
      await expect(page.locator('#fl-bl-speed')).toHaveAttribute('data-phase', 'stop');
    } finally {
      await must('admin', 'POST', '/v1/policies/blend.slowdown/versions', { body: { rules: [], hasDefault: true, defaultValue: { steps: 3, minutes_each: 1 } }, reason: 'walk: back to three steps of one minute' });
    }
  });
});
