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

/** The three screens a floor step is proved on: a 1280 tablet, a 1024 tablet, a phone. */
export const KIOSK_SIZES = [{ width: 1280, height: 800 }, { width: 1024, height: 768 }, { width: 390, height: 844 }];

/* What is wrong with the step on the screen as it stands, in words; nothing when it is right.
 *  - the step is exactly the screen: the page does not scroll, the pane does not overflow, the one thing is not cut
 *    (a list of jobs scrolls inside its own box, and only there);
 *  - every button and field on it is at least 64 px, and at its centre and its four corners it is the thing on
 *    top (document.elementFromPoint): nothing covers it, none of it is off the screen;
 *  - the instruction and the blend clock are not covered either. */
function stepFaults(): string[] {
  const out: string[] = [], k = document.querySelector<HTMLElement>('#ra-view .kx.ks');
  if (!k) return ['no kiosk step is on the screen'];
  const W = innerWidth, H = innerHeight, de = document.documentElement;
  if (de.scrollHeight > H + 1 || de.scrollWidth > W + 1) out.push(`the page scrolls: ${de.scrollWidth}x${de.scrollHeight} in ${W}x${H}`);
  const kr = k.getBoundingClientRect();
  if (kr.top < -1 || kr.left < -1 || kr.right > W + 1 || kr.bottom > H + 1) out.push(`the step is not within the screen: ${Math.round(kr.left)},${Math.round(kr.top)} to ${Math.round(kr.right)},${Math.round(kr.bottom)}`);
  for (const dead of ['.rail', '#ra-dock', '#ra-dock-handle', '.main > .bar', '.ra-focus-exit', '#ra-aria', '#kx-top', 'body > .toast']) {
    const e = document.querySelector<HTMLElement>(dead); if (e && e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== 'hidden' && document.documentElement.classList.contains('ra-kx')) out.push(`${dead} is drawn over a kiosk step`);
  }
  const pane = k.querySelector<HTMLElement>('.ks-pane')!, main = k.querySelector<HTMLElement>('.kx-main')!, list = k.classList.contains('list');
  const sheet = [...k.querySelectorAll<HTMLElement>('.ks-sheet')].find((s) => !s.hidden) || null;
  if (pane.scrollHeight > pane.clientHeight + 1) out.push(`the pane overflows: ${pane.scrollHeight} in ${pane.clientHeight}`);
  if (!list && main.scrollHeight > main.clientHeight + 1) out.push(`the one thing is cut: ${main.scrollHeight} in ${main.clientHeight}`);
  // FLOOR-FAULTS: the job or shipment number at the top is what the worker checks the paper against: whole, never "ORDER-…"
  for (const e of k.querySelectorAll<HTMLElement>('.ks-prog .kx-count, .ks-prog .ks-code')) if (e.scrollWidth > e.clientWidth + 1) out.push(`the number at the top is cut: ${e.textContent} needs ${e.scrollWidth}, has ${e.clientWidth}`);
  const shown = (e: HTMLElement) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && !e.closest('[hidden]') && !e.closest('.ks-vh'); };
  const all = [...(sheet || k).querySelectorAll<HTMLElement>('button, input:not([type=hidden]), select, textarea, a[href], [role=button], [role=combobox], #fl-bl-clock, #kx-say, #fl-wsrc:not(:empty)')].filter(shown);
  for (const e of all) {
    const r = e.getBoundingClientRect(), name = e.id ? '#' + e.id : (e.textContent || '').trim().slice(0, 24) || e.tagName;
    // a list scrolls in its own box (so does an open sheet): what is further down it is reached by scrolling there
    const box = sheet ? sheet.getBoundingClientRect() : list && main.contains(e) ? main.getBoundingClientRect() : null;
    if (box && (r.bottom > box.bottom + 1 || r.top < box.top - 1)) continue;
    const words = e.matches('#fl-bl-clock, #kx-say, #fl-wsrc'), tick = e.matches('input[type=checkbox], input[type=radio]');
    if (!words && !tick && (r.height < 63.5 || (e.tagName === 'BUTTON' && r.width < 63.5))) out.push(`${name} is ${Math.round(r.width)}x${Math.round(r.height)}: under 64 px`);
    const round = parseFloat(getComputedStyle(e).borderTopLeftRadius) >= Math.min(r.width, r.height) / 2 - 1;
    const i = round ? Math.min(r.width, r.height) * 0.3 : Math.min(12, r.width / 4, r.height / 4);
    const at: Array<[string, number, number]> = [['centre', r.left + r.width / 2, r.top + r.height / 2]];
    if (!words) at.push(['top left', r.left + i, r.top + i], ['top right', r.right - i, r.top + i], ['bottom left', r.left + i, r.bottom - i], ['bottom right', r.right - i, r.bottom - i]);
    for (const [where, x, y] of at) {
      if (x < 0 || y < 0 || x > W || y > H) { out.push(`${name}: its ${where} is off the screen`); break; }
      const hit = document.elementFromPoint(x, y) as HTMLElement | null;
      // the field's own wrapper (the scan field's camera button sits inside its right end) is the field
      const own = !!hit && (e.contains(hit) || (hit.closest('.ra-scan, .ks-entry, label') !== null && hit.closest('.ra-scan, .ks-entry, label')!.contains(e)));
      if (!own) { out.push(`${name}: at its ${where} the thing on top is ${hit ? (hit.id ? '#' + hit.id : hit.tagName + '.' + hit.className) : 'nothing'}`); break; }
    }
  }
  // the station's picture (a room's first view only): loaded, inside the room's pane, clear of the words, the buttons
  // and the logo, and never on a step that shows an ingredient's colour
  const ph = k.querySelector<HTMLElement>('.ks-photo');
  if (ph) {
    const r = ph.getBoundingClientRect(), room = k.querySelector('.ks-room')!.getBoundingClientRect(), pn = pane.getBoundingClientRect(), img = ph.querySelector('img')!;
    const cross = (b: DOMRect) => r.left < b.right - 1 && b.left < r.right - 1 && r.top < b.bottom - 1 && b.top < r.bottom - 1;
    if (!img.complete || !img.naturalWidth) out.push('the station picture did not load');
    if (r.width < 60 || r.height < 60) out.push(`the station picture is ${Math.round(r.width)}x${Math.round(r.height)}: too small to see`);
    if (r.left < room.left - 1 || r.top < room.top - 1 || r.right > room.right + 1 || r.bottom > room.bottom + 1) out.push('the station picture leaves the room pane');
    if (cross(pn)) out.push('the station picture is over the step');
    const lg = k.querySelector('.ks-logo'); if (lg && cross(lg.getBoundingClientRect())) out.push('the station picture is over the logo');
    if (k.querySelector('.ks-tint, .kx-col')) out.push('the station picture is on a step that shows an ingredient colour');
  }
  return out;
}

/**
 * Every step the walks stop at is proved here, at the three sizes, as it stands: nothing covered, nothing cut,
 * nothing under 64 px, no scroll (stepFaults). The step is not drawn again for a size: it is the same step,
 * resized, as on a turned tablet. KIOSK_SHOTS names a folder: a picture of each.
 */
export async function kioskShot(page: Page, name: string) {
  const dir = process.env.KIOSK_SHOTS; if (dir) mkdirSync(dir, { recursive: true });
  // the green tick of the step before is a moment, not the step: the step is checked once the tick has gone
  await expect(page.locator('#kx-good')).toHaveCount(0);
  const home = page.viewportSize()!, lang = (await page.locator('.kx').first().getAttribute('data-kx-lang').catch(() => 'en')) ?? 'en';
  const cdp = await page.context().newCDPSession(page);
  const set = async (vp: { width: number; height: number }) => {
    // Focus mode takes the whole screen on a floor step, and a full-screen window refuses a new size: the window
    // is put back to a plain one first (the page is not told, and is not drawn again).
    const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => undefined);
    await page.setViewportSize(vp);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
    await page.waitForTimeout(120);
  };
  try {
    for (const vp of KIOSK_SIZES) {
      await set(vp);
      expect(await page.evaluate(stepFaults), `${name} (${lang}) at ${vp.width}x${vp.height}`).toEqual([]);
      if (dir) await page.screenshot({ path: join(dir, `${name}-${vp.width}x${vp.height}-${lang}.png`) });
    }
  } finally { await set(home); await cdp.detach(); }
}

/** A moment that passes by itself (the green "correct"): a picture only, as it stands, when KIOSK_SHOTS names a folder. */
export async function kioskMoment(page: Page, name: string) {
  const dir = process.env.KIOSK_SHOTS; if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const vp = page.viewportSize()!;
  await page.screenshot({ path: join(dir, `${name}-moment-${vp.width}x${vp.height}.png`) });
}

/** A desk role (QC, the owner, a supervisor) at a station's tablet: Help, then "Kiosk view", as they would press.
 *  The station then owns the whole screen, as it does for a floor role by itself. */
export async function kioskView(page: Page) {
  if (await page.evaluate(() => document.documentElement.classList.contains('ra-kx'))) return;
  await page.locator('#kx-help').click();
  await page.locator('#kx-view').click();
  await expect(page.locator('html')).toHaveClass(/ra-kx/);
  await expect(page.locator('#ra-view .kx.ks')).toBeVisible();
}

/** What a step keeps behind "More" (the units and cartons of a shipment, a job's lines): opened as a worker would,
 *  looked at, and closed again so the step is back on the screen. */
export async function inMore(page: Page, look: () => Promise<void>) {
  await page.locator('#kx-more-b').click();
  await expect(page.locator('#kx-more')).toBeVisible();
  await look();
  await page.locator('#kx-more [data-ks-close]').click();
  await expect(page.locator('#kx-more')).toBeHidden();
}

/** Choose from a dropdown the way a worker does: it opens OUR list (select.js, `.ra-sel`), never the browser's, the
 *  list is on top of the step, and the row is pressed. Proves the kiosk's dropdowns are our own. */
export async function chooseOwn(page: Page, select: string, text: string) {
  const sel = page.locator(select), list = page.locator('.ra-sel');
  if (page.viewportSize()!.width < 500) await sel.tap(); else await sel.click();
  const row = list.getByRole('option', { name: text });
  await expect(row).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  expect((await row.boundingBox())!.height, 'a row a thumb can press').toBeGreaterThanOrEqual(63.5);
  expect(await row.evaluate((e) => { const r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && (hit === e || e.contains(hit)); }), 'our list is on top of the step').toBe(true);
  if (page.viewportSize()!.width < 500) await row.tap(); else await row.click();
  await expect(list).toHaveCount(0);
  await expect(sel.locator('option:checked')).toContainText(text);
}
