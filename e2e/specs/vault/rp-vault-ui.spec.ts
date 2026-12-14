/* RP-NEW-UI part 3: the Vault's own console on RAC OS's new UI, with every call it makes unchanged.
 *
 * The Vault never puts a readable request on the wire: every call is one sealed POST to /rpc (its own box) or
 * /main/rpc (the main box). So the capture is taken where the page seals it: the plaintext handed to AES-GCM is
 * matched to the ciphertext that leaves in the POST, and what is compared is the inner request itself: method,
 * path, body, whether it carries the session token and an idempotency key, which box it went to, and the
 * x-ra-key header.
 *
 * rp-vault-ui.calls.json was RECORDED from the old console (RawProd 879eeb4, before any line of the rebuild) by
 * running this same walk with RP_VAULT_RECORD=1. The walk uses only what both consoles have (ids, button names,
 * addresses), so the rebuild passes only if it sends the same requests, step for step. Re-record only when a
 * route truly changes, and say so in the commit: recorded from the console under test, the file proves nothing.
 *
 * Native-app rule: nothing is pinned to the bottom of the screen at either width. */
import { expect, test, type Page } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { master, rp, until } from '../../harness/chain';
import { EMAIL, mintAssertion, signIn, sql, uniq } from '../../harness/walk';
import { PORTS, URLS } from '../../harness/config.mjs';

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'rp-vault-ui.calls.json');
const RECORD = process.env.RP_VAULT_RECORD === '1';
const SIGN_IN_URL = `http://127.0.0.1:${PORTS.deadPeer}/master/admin`; // nothing listens: the leaving request is caught and answered here

type Inner = { method: string; path: string; body?: unknown; token?: string; idempotencyKey?: string };
type Seen = { box: string; headers: string[]; inner: Inner | null };

/** Record every sealed call where the page seals it. Runs before the console's own script. */
async function tap(page: Page) {
  await page.addInitScript((signInUrl) => {
    const w = window as unknown as { __seen: unknown[]; ALEMBIC_CONSOLE_URL: string };
    w.__seen = [];
    w.ALEMBIC_CONSOLE_URL = signInUrl; // the deploy sets it (vault-config.js); the harness's stand-in does not
    const plain = new Map<string, string>();
    const b64 = (u8: Uint8Array) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 0x8000))); return btoa(s); };
    const seal = SubtleCrypto.prototype.encrypt;
    SubtleCrypto.prototype.encrypt = async function (alg: any, key: CryptoKey, data: BufferSource) {
      const out = await seal.call(this, alg, key, data);
      try { if (alg && alg.name === 'AES-GCM') plain.set(b64(new Uint8Array(out)), new TextDecoder().decode(data as ArrayBuffer)); } catch { /* not ours */ }
      return out;
    };
    const send = window.fetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      try {
        const path = new URL(String(input), location.href).pathname;
        const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
        const rec: { box: string; headers: string[]; inner: unknown } = { box: path, headers: Object.keys((init && init.headers) || {}).sort(), inner: null };
        if (body && typeof body.enc === 'string') { const ct = btoa(atob(body.enc).slice(12)); rec.inner = JSON.parse(plain.get(ct) || 'null'); plain.delete(ct); }
        w.__seen.push(rec);
      } catch { /* a call this tap cannot read is still sent */ }
      return send.call(window, input, init);
    };
  }, SIGN_IN_URL);
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/* Ruh's watch, Ask Ruh's status and the 60-second formula-needed poll run on their own clocks, so they are not
 * part of any step; the Formula needed screen's own read is asserted by name in its step. */
const BACKGROUND = /^\/v1\/(ruh|aria)\b|^\/v1\/produce\/formula-needs$/;

function norm(s: Seen, code: string): string {
  if (!s.inner) return `${s.box} ${s.headers.join(',')}`;
  const scrub = (v: unknown): unknown => typeof v === 'string'
    ? (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(v) && v.length > 100 ? '<assertion>' : v.split(code).join('<code>').replace(UUID, '<id>'))
    : Array.isArray(v) ? v.map(scrub)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]))
    : v;
  const i = s.inner;
  return JSON.stringify({ box: s.box, headers: s.headers, method: i.method, path: scrub(i.path), body: i.body === undefined ? '<none>' : scrub(i.body),
    token: i.token ? 'yes' : 'no', idempotencyKey: i.idempotencyKey ? 'yes' : 'no' });
}

class Walk {
  private at = 0;
  readonly steps: Record<string, string[]> = {};
  constructor(private page: Page, private code: string, private golden: Record<string, string[]> | null) {}
  /** The page was loaded again, so its record starts again. */
  reset() { this.at = 0; }
  private async delta(keep?: RegExp): Promise<string[]> {
    const seen = (await this.page.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen)) as Seen[];
    return seen.slice(this.at).filter((s) => !s.inner || !BACKGROUND.test(s.inner.path) || (keep && keep.test(s.inner.path)))
      .map((s) => norm(s, this.code)).sort();
  }
  /** What this step sent, once it has stopped sending: the same list twice, 400 ms apart. */
  async step(name: string, keep?: RegExp) {
    let last = '';
    await expect.poll(async () => { const now = JSON.stringify(await this.delta(keep)); const still = now === last; last = now; return still; }, { intervals: [400], timeout: 30_000 }).toBe(true);
    const got = await this.delta(keep);
    this.at = ((await this.page.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen.length)) as number);
    this.steps[name] = got;
    if (this.golden) expect(got, `${name}: the calls the old console made`).toEqual(this.golden[name]);
  }
}

function golden(key: string): Record<string, string[]> | null {
  if (RECORD) return null;
  const all = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, Record<string, string[]>>;
  expect(all[key], `${key} is recorded in rp-vault-ui.calls.json`).toBeTruthy();
  return all[key]!;
}
function record(key: string, steps: Record<string, string[]>) {
  if (!RECORD) return;
  const all = existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, unknown> : {};
  all[key] = steps;
  writeFileSync(GOLDEN, JSON.stringify(all, null, 1) + '\n');
}

const title = (page: Page) => page.locator('#vault-title');
const go = (page: Page, hash: string) => page.evaluate((h) => { location.hash = h; }, hash);

/** Nothing pinned to the bottom edge: no sticky footer, no fixed dock, tab bar or banner there (native-app rule). */
async function expectNothingPinnedBelow(page: Page, where: string) {
  const pinned = await page.evaluate(() => Array.from(document.querySelectorAll('body *')).filter((el) => {
    const cs = getComputedStyle(el); if (cs.position !== 'fixed' && cs.position !== 'sticky') return false;
    const r = el.getBoundingClientRect(); if (!r.width || !r.height || cs.display === 'none' || cs.visibility === 'hidden') return false;
    // A full-height layer (a scrim, a drawer, the navigation column) touches the bottom without being pinned to it.
    return Math.abs(r.bottom - window.innerHeight) < 2 && r.top > window.innerHeight * 0.5 && !el.closest('[role=status],[role=alert],.toast');
  }).map((el) => `${el.tagName.toLowerCase()}.${String(el.className).replace(/\s+/g, '.')}`));
  expect(pinned, `${where}: pinned to the bottom of the screen`).toEqual([]);
}

test('the formulator\'s walk sends the calls the old console sent: sign-in, list, new formula, new version, seal, submit', async ({ page }, info) => {
  await master();
  const code = uniq('F-UI-', info);
  await tap(page);
  const walk = new Walk(page, code, golden('formulator'));

  await signIn(page, 'vault', 'formulator');
  await expect(title(page)).toHaveText('Formulas');
  await walk.step('sign in and the formula list');

  await page.getByRole('button', { name: /New formula/ }).click();
  await page.getByLabel('Formula code').fill(code);
  await page.getByLabel('Formula name').fill(`Walk ${code}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(title(page)).toHaveText(code);
  await walk.step('new formula, then its screen');
  const formulaId = sql(`select formula_id from formula.formula_master where formula_code='${code}'`, 'vault');
  expect(page.url()).toContain(`#/formula/${formulaId}`);

  await page.getByRole('button', { name: /New version/ }).first().click();
  await expect(title(page)).toHaveText('Version 1');
  await walk.step('new version, then its screen');
  const versionId = sql(`select formula_version_id from formula.formula_version where formula_id='${formulaId}'`, 'vault');
  expect(page.url()).toContain(`#/version/${versionId}`);

  await page.getByRole('button', { name: 'Seal ingredient', exact: true }).click();
  // The catalogue reaches the Vault on a timer: wait for it outside the page, so the page searches once.
  await until('catalogue sync', async () => ((await rp('formulator', 'GET', '/v1/vault/materials?q=CH-RM-1&limit=20', undefined, { vault: true })).body as unknown[] | undefined)?.length);
  await page.getByPlaceholder('Search materials').fill('CH-RM-1');
  const results = page.locator('select[size="5"]');
  await expect(results.locator('option').first()).toBeAttached();
  await results.selectOption({ index: 0 });
  await page.getByLabel('Percentage').fill('100');
  await page.getByRole('button', { name: 'Seal', exact: true }).click();
  await expect(page.getByText('1 sealed ingredient')).toBeVisible();
  await walk.step('search a material and seal it');

  await page.getByRole('button', { name: /Submit for review/ }).click();
  await expect.poll(() => sql(`select status from formula.formula_version where formula_version_id='${versionId}'`, 'vault')).not.toBe('DRAFT');
  await expect(page.getByRole('button', { name: 'Seal ingredient', exact: true })).toHaveCount(0);
  await walk.step('submit for review');

  await go(page, '#/recipes');
  await expect(title(page)).toHaveText('Recipes needed');
  await expect(page.locator('#recipe-upload')).toBeVisible();
  await walk.step('recipes needed');

  await go(page, '#/needed');
  await expect(title(page)).toHaveText('Formula needed');
  await expect(page.locator('.card').first()).toBeVisible();
  await walk.step('formula needed', /formula-needs/);

  await expectNothingPinnedBelow(page, 'formula needed');
  record('formulator', walk.steps);
});

test('the approver\'s walk sends the calls the old console sent: queue, approve, reveal, lock, audits, compliance, and the step-up leaves and returns', async ({ page }, info) => {
  const { mat } = await master();
  const code = uniq('F-UA-', info);
  const f = await rp('formulator', 'POST', '/v1/formulas', { formulaCode: code, formulaName: `Walk ${code}` }, { vault: true });
  const formulaId = (f.body as { formulaId: string }).formulaId;
  const fv = ((await rp('formulator', 'POST', '/v1/formula-versions', { formulaId, versionNumber: 1 }, { vault: true })).body as { formulaVersionId: string }).formulaVersionId;
  await until('catalogue sync', async () => (await rp('formulator', 'POST', `/v1/formula-versions/${fv}/ingredients`, { ingredients: [{ materialId: mat, percentage: 100, sequenceNo: 1 }] }, { vault: true })).status === 201);
  expect((await rp('formulator', 'POST', `/v1/formula-versions/${fv}/submit-for-review`, {}, { vault: true })).status).toBeLessThan(300);

  await tap(page);
  const walk = new Walk(page, code, golden('approver'));
  await signIn(page, 'vault', 'vault_approver');
  await expect(title(page)).toHaveText('Formulas');
  await walk.step('sign in and the formula list');

  await go(page, '#/review');
  await expect(title(page)).toHaveText('Approve recipes');
  await expect(page.locator(`tr[data-version="${fv}"]`)).toBeVisible();
  await walk.step('the approval queue');

  await page.locator(`tr[data-version="${fv}"]`).getByRole('button', { name: 'Open', exact: true }).click();
  await expect(title(page)).toHaveText('Version 1');
  await walk.step('open the version');

  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByLabel('Remarks').fill('Checked against the brief');
  await page.getByRole('button', { name: 'Approve', exact: true }).last().click();
  await expect(page.getByRole('button', { name: 'Reveal formula', exact: true })).toBeVisible();
  await walk.step('approve with remarks');

  await page.getByRole('button', { name: 'Reveal formula', exact: true }).click();
  await page.getByPlaceholder(/QA investigation/).fill('Checking the walk');
  await page.getByRole('button', { name: 'Reveal', exact: true }).click();
  // The approver is neither this formula's owner nor granted it: the reason is sent, the Vault refuses, and says so.
  await expect(page.locator('.toast.bad')).toBeVisible();
  await expect(page.locator('.reveal-panel')).toHaveCount(0);
  await walk.step('reveal with a reason, refused for a formula that is not theirs');

  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await page.getByRole('button', { name: 'Lock', exact: true }).last().click();
  await expect.poll(() => sql(`select status from formula.formula_version where formula_version_id='${fv}'`, 'vault')).toBe('LOCKED');
  await expect(page.getByText('Locked. To change the recipe, create a new version.')).toBeVisible();
  await walk.step('lock');

  await go(page, `#/formula/${formulaId}`);
  await expect(title(page)).toHaveText(code);
  await expect(page.getByRole('heading', { name: 'Access grants' })).toBeVisible();
  await walk.step('the formula, its versions and grants');

  await go(page, '#/audit-access');
  await expect(title(page)).toHaveText('Access audit');
  await expect(page.locator('tbody tr').first()).toBeVisible();
  await page.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(page.getByText(/Verified · \d+ rows intact/)).toBeVisible();
  await walk.step('access audit and verify');

  await go(page, '#/audit-mfg');
  await expect(title(page)).toHaveText('Production audit');
  await expect(page.locator('.card').first()).toBeVisible();
  await walk.step('production audit');

  await go(page, '#/compliance');
  await expect(title(page)).toHaveText('Compliance data');
  await expect(page.getByRole('heading', { name: 'Raw materials' })).toBeVisible();
  await walk.step('compliance data');

  await go(page, '#/certificates');
  await expect(title(page)).toHaveText('Certificates');
  await expect(page.locator('tr').filter({ hasText: code })).toBeVisible();
  await walk.step('certificates');

  await go(page, '#/missing');
  await expect(title(page)).toHaveText('Missing data');
  await expect(page.getByRole('heading', { name: 'By formula' })).toBeVisible();
  await walk.step('missing data, inside the fresh window');
  await expectNothingPinnedBelow(page, 'missing data');

  // The step-up: five minutes on, the console asks no route. It offers the one door, ends this session and leaves.
  await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 6 * 60_000; });
  await go(page, '#/certificates');
  await expect(title(page)).toHaveText('Certificates');
  await page.locator('tr').filter({ hasText: code }).getByRole('button', { name: 'Preview', exact: true }).click();
  const door = page.getByRole('button', { name: /Open Raw Aromachem sign-in/ });
  await expect(door).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Confirm it\'s you' })).toBeVisible();
  await walk.step('a stale session asks for a fresh code and sends no preview');
  await page.route(`${SIGN_IN_URL}**`, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>sign-in</title>' }));
  const leaving = page.waitForRequest((r) => r.url().startsWith(SIGN_IN_URL));
  await door.click();
  expect(new URL((await leaving).url()).searchParams.get('open'), 'the step-up names the Vault as where to come back').toBe('vault');

  // The return: RAC OS hands the assertion back in the fragment, with the screen the person was sent for.
  await page.goto('about:blank');
  walk.reset();
  await page.goto(`${URLS.vault}/#assertion=${encodeURIComponent(mintAssertion(EMAIL.vault_approver!, 'vault'))}&to=version/${fv}`);
  await expect(title(page)).toHaveText('Version 1');
  expect(page.url(), 'the single-use assertion is scrubbed from the address').not.toContain('assertion');
  expect(page.url()).toContain(`#/version/${fv}`);
  await walk.step('the step-up return lands on the version it named');

  // A reload still ends the session, and says so.
  await page.reload();
  await expect(title(page)).toHaveCount(0);
  await expect(page.locator('#vault-ended')).toBeVisible();
  record('approver', walk.steps);
});

test('the owner\'s reveal sends the reason in the body, as the old console did, and the logged panel shows the recipe', async ({ page }, info) => {
  const { mat } = await master();
  const code = uniq('F-UR-', info);
  const formulaId = ((await rp('formulator', 'POST', '/v1/formulas', { formulaCode: code, formulaName: `Walk ${code}` }, { vault: true })).body as { formulaId: string }).formulaId;
  const fv = ((await rp('formulator', 'POST', '/v1/formula-versions', { formulaId, versionNumber: 1 }, { vault: true })).body as { formulaVersionId: string }).formulaVersionId;
  await until('catalogue sync', async () => (await rp('formulator', 'POST', `/v1/formula-versions/${fv}/ingredients`, { ingredients: [{ materialId: mat, percentage: 100, sequenceNo: 1 }] }, { vault: true })).status === 201);
  expect((await rp('formulator', 'POST', `/v1/formula-versions/${fv}/submit-for-review`, {}, { vault: true })).status).toBeLessThan(300);
  expect((await rp('vault_approver', 'POST', `/v1/formula-versions/${fv}/approve`, {}, { vault: true })).status).toBeLessThan(300);

  await tap(page);
  const walk = new Walk(page, code, golden('owner'));
  await signIn(page, 'vault', 'formulator');
  await expect(title(page)).toHaveText('Formulas');
  await go(page, `#/version/${fv}`);
  await expect(title(page)).toHaveText('Version 1');
  await expect(page.getByRole('button', { name: 'Reveal formula', exact: true })).toBeVisible();
  await walk.step('sign in and open the approved version');

  await page.getByRole('button', { name: 'Reveal formula', exact: true }).click();
  await expect(page.getByText('Your name, reason and the time are logged.')).toBeVisible();
  await page.getByPlaceholder(/QA investigation/).fill('Checking the walk');
  await page.getByRole('button', { name: 'Reveal', exact: true }).click();
  await expect(page.locator('.reveal-panel')).toContainText('100%');
  await expect(page.locator('.reveal-panel')).toContainText('Revealed · logged with your reason');
  await walk.step('reveal with a reason');
  expect(sql(`select count(*) from formula.audit_events where action='formula.actual.read' and entity_id='${fv}' and after->>'result'='allow' and after->>'reason'='Checking the walk'`, 'vault'), 'the reveal is in the audit log, with its reason').toBe('1');
  await expectNothingPinnedBelow(page, 'the revealed version');
  record('owner', walk.steps);
});
