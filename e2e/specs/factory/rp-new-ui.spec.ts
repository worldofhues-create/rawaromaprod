/* RP-NEW-UI: the device surfaces, the sign-in and the welcome are on RAC OS's new UI (the brand's Ink frame,
 * Manrope, the RAC Console Factory prototype's kiosk and TV wall), at a desk width and at a phone width.
 *
 *   - the welcome (rac-preload.js) and the sign-in card of all three consoles;
 *   - /pair.html: the pairing pad, a kiosk paired, a TV paired and its floor board;
 *   - a paired kiosk: the Factory locked to one station's screen.
 *
 * What does NOT change is asserted beside it: pairing still posts { code, info } to /v1/device-agent/pair,
 * the board still reads /v1/device-agent/display with the x-device-token header, and the kiosk still beats
 * /v1/device-agent/heartbeat. Native-app rule: nothing is pinned to the bottom of the screen.
 *
 * RP_NEW_UI_SHOTS=<dir> also saves a picture of each surface there, named by surface and width. */
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { URLS } from '../../harness/config.mjs';
import { signIn, uniq } from '../../harness/walk';
import { must } from '../../harness/chain';

const SHOTS = process.env.RP_NEW_UI_SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  const w = page.viewportSize()?.width ?? 0;
  await page.screenshot({ path: join(SHOTS, `${name}-${w}.png`) });
}

const INK = 'rgb(11, 11, 13)';
/** Nothing pinned to the bottom edge: no sticky footer, no fixed tag or banner there (native-app rule). */
async function noStickyFooter(page: Page) {
  const pinned = await page.evaluate(() => Array.from(document.querySelectorAll('body *')).filter((el) => {
    const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    return (s.position === 'fixed' || s.position === 'sticky') && s.display !== 'none' && s.visibility !== 'hidden' && r.height > 0 &&
      Math.abs(r.bottom - window.innerHeight) < 2 && !el.closest('[role=status],.toast');
  }).map((el) => `${el.tagName.toLowerCase()}#${el.id}.${String(el.className).slice(0, 40)}`));
  expect(pinned, 'pinned to the bottom of the screen').toEqual([]);
}

test('the welcome is the new Entry preloader, never the old lockup line', async ({ browser }) => {
  const ctx = await browser.newContext({ reducedMotion: 'no-preference', viewport: test.info().project.use.viewport ?? undefined });
  const page = await ctx.newPage();
  await page.goto(`${URLS.factory}/`);
  const pl = page.locator('#rac-pl');
  await expect(pl).toBeVisible();
  await page.waitForTimeout(5600); // the mark and the RAC lockup are drawn at 4.9 s on a first visit
  await shot(page, 'preloader');
  await expect(pl).toHaveCSS('background-color', INK);
  await expect(pl).toContainText('Research-led Aroma Works');
  await expect(pl).not.toContainText(/FRAGRANCE ARCHITECTS/i);
  await expect(pl).toBeHidden({ timeout: 20_000 }); // it always lifts
  await ctx.close();
});

for (const [name, url] of [['factory', URLS.factory], ['platform', URLS.platform], ['vault', URLS.vault]] as const) {
  test(`${name}: the sign-in card is the new UI`, async ({ page }) => {
    await page.addInitScript(() => { try { sessionStorage.setItem('rac.preload.seen', '1'); } catch { /* */ } });
    await page.goto(`${url}/`);
    const wrap = page.locator('.login-wrap');
    await expect(wrap).toBeVisible();
    await expect(page.locator('#rac-pl')).toBeHidden({ timeout: 20_000 });
    await shot(page, `signin-${name}`);
    await expect(wrap).toHaveCSS('background-color', INK);
    await expect(page.locator('.login-card .brand-logo--login')).toHaveAttribute('src', /rac-icon-shell-fluke-white\.png$/);
    await expect(page.locator('.login-card')).toHaveCSS('font-family', /Manrope/);
    await noStickyFooter(page);
  });
}

test('pairing: the pad, a TV paired, its floor board, and the same device contract', async ({ page }, info) => {
  const station = uniq('TV', info);
  const made = await must('admin', 'POST', '/v1/devices', { kind: 'display', station, name: 'Floor TV', config: {} }) as { pairing: { code: string } };
  const calls: { url: string; method: string; body: string | null; token: string | undefined }[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/device-agent/')) calls.push({ url: new URL(r.url()).pathname, method: r.method(), body: r.postData(), token: r.headers()['x-device-token'] }); });
  await page.goto(`${URLS.factory}/pair.html`);
  await expect(page.locator('#pair')).toBeVisible();
  await expect(page.locator('#pair')).toHaveCSS('background-color', INK);
  await shot(page, 'pair-pad');
  await noStickyFooter(page);
  /* the pad types the code; the form posts it exactly as before */
  for (const d of made.pairing.code) await page.getByRole('button', { name: d, exact: true }).click();
  await expect(page.locator('#code')).toHaveValue(made.pairing.code);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  const board = page.locator('#board');
  for (const h of ['Floor queue', 'Maceration', 'QC backlog']) await expect(board).toContainText(h);
  await expect(board).toHaveCSS('background-color', INK);
  await expect(board.locator('.tv-tile').first()).toBeVisible();
  await shot(page, 'tv-board');
  await noStickyFooter(page);
  const pair = calls.find((c) => c.url === '/v1/device-agent/pair')!;
  expect(pair.method).toBe('POST');
  expect(Object.keys(JSON.parse(pair.body!)).sort()).toEqual(['code', 'info']);
  expect(JSON.parse(pair.body!).code).toBe(made.pairing.code);
  await expect.poll(() => calls.some((c) => c.url === '/v1/device-agent/display' && c.method === 'GET' && !!c.token)).toBe(true);
  expect(calls.some((c) => c.url === '/v1/device-agent/heartbeat' && c.method === 'POST' && !!c.token)).toBe(true);
});

test('a kiosk pairs, then the Factory is locked to its station on the new UI', async ({ page }, info) => {
  const station = uniq('Packing', info);
  const made = await must('admin', 'POST', '/v1/devices', { kind: 'kiosk', station, name: 'Packing tablet', config: { screen: 'packing' } }) as { pairing: { code: string } };
  await page.addInitScript(() => { try { sessionStorage.setItem('rac.preload.seen', '1'); } catch { /* */ } });
  await page.goto(`${URLS.factory}/pair.html#code=${made.pairing.code}`);
  await expect(page.locator('#code')).toHaveValue(made.pairing.code);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await expect(page.locator('#paired')).toContainText('Kiosk paired');
  await shot(page, 'kiosk-paired');
  await noStickyFooter(page);
  const beats: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/v1/device-agent/heartbeat')) beats.push(r.headers()['x-device-token'] || ''); });
  await signIn(page, 'factory', 'packing');
  await expect(page.locator('html')).toHaveClass(/ra-kiosk/);
  await expect(page.locator('#ra-view')).toContainText('Packing station');
  const head = page.locator('#ra-kiosk-head');
  await expect(head).toBeVisible();
  await expect(head).toContainText(station);
  await expect(page.locator('body')).toHaveCSS('background-color', INK);
  await expect.poll(() => beats.filter(Boolean).length).toBeGreaterThan(0);
  await shot(page, 'kiosk-station');
  await noStickyFooter(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
