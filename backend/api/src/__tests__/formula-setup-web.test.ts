/**
 * Lane vaultsetup — the consoles carry the formula-setup screens (static checks, no browser; the
 * screens were also driven in a headless browser against the real two-process stack — see the
 * lane report). Factory: ws-formula-setup.js loads after ws-produce.js, is cached offline, renders
 * the two-owner Ruh card, the shells and the guarded link — formula CODES only, everything through
 * the encrypted tunnel. Vault: "Recipes needed" + the upload go to the Vault box (never the main
 * box), and the bulk approval goes through withFreshAuth.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCacheAtLeast } from './sw-cache.js'; /* RP-NEW-UI: the shipped name, not a pinned one */

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('Factory: ws-formula-setup.js loads after ws-produce.js (before tutorial.js) and is cached offline in the bumped shell', () => {
  const html = read('web/index.html');
  const at = (s: string) => html.indexOf(`<script src="/${s}"></script>`);
  assert.ok(at('ws-formula-setup.js') > at('ws-produce.js') && at('ws-produce.js') > 0);
  assert.ok(at('ws-formula-setup.js') < at('tutorial.js'));
  const sw = read('web/sw.js');
  assert.match(sw, /'\/ws-formula-setup\.js'/);
  assertCacheAtLeast(sw, 'ra-shell', 147);
});

test('Factory: the screen — two-owner Ruh card, shells, guarded link; tunnel only; no formula name or content', () => {
  const js = read('web/ws-formula-setup.js');
  assert.ok(js.includes('__formulasetup__'));
  for (const route of [
    "'/v1/service-principals/ruh'",
    "'/v1/service-principals/ruh/formulator-request'",
    "'/v1/vault-role-grant-requests/'",
    "'/v1/formula-setup/products'",
    "'/v1/formula-setup/shells'",
    "'/v1/formulas'", // every page, via fkRows (SWEEP)
    "'/formula-link'",
  ]) assert.ok(js.includes(route), route);
  assert.ok(!/\bfetch\(/.test(js), 'every call goes through tunnel()');
  assert.ok(!/formulaName|formula_name|percentage/.test(js), 'the factory never reads a formula name or a percentage');
  // The approval is the EXISTING two-person route — no Ruh-specific shortcut.
  assert.ok(!/ruh\/approve/.test(js));
  // The kind defaults to the catalogue's; a catalogue blend sealed as a single chemical is sent as an
  // explicit override (the server refuses it otherwise) and the confirmation says so.
  assert.match(js, /var kind = p\.catalogueKind \|\| 'blend';/);
  assert.match(js, /if \(body\.kind === 'single_chemical' && p\.catalogueKind === 'blend'\) body\.overrideCatalogue = true;/);
  assert.match(js, /blends in the sales catalogue — you are overriding it/);
  // Products table row action, gated by the new permission.
  assert.match(js, /ACTIONS\['\/v1\/products'\]/);
  assert.match(js, /perm: 'packaging:product_formula_link:write'/);
});

/** The screen's own drafting code, over a stub channel that answers as the server does: at most 200 products in one request. */
function drafting(answer: (call: number, n: number) => { status: number; json: unknown } | Error) {
  const js = read('web/ws-formula-setup.js'), sent: string[][] = [];
  const at = js.indexOf('  var DRAFT_AT_ONCE'), end = js.indexOf('  function draftShells(');
  assert.ok(at > 0 && end > at, 'the drafting code is in ws-formula-setup.js');
  const tunnel = async (path: string, o: { body: { products: Array<{ productId: string }> } }) => {
    assert.equal(path, '/v1/formula-setup/shells');
    const ids = o.body.products.map((p) => p.productId); sent.push(ids);
    const a = ids.length > 200 ? { status: 400, json: { error: { message: 'Validation failed' } } } : answer(sent.length, ids.length);
    if (a instanceof Error) throw a;
    return a.status >= 400 ? a : { status: 201, json: { data: { results: ids.map((productId) => ({ productId, outcome: 'created' })) } } };
  };
  const send = new Function('tunnel', 'data', 'err', `${js.slice(at, end)}; return sendDrafts;`)(tunnel,
    (r: { json: { data: unknown } }) => r.json.data, (r: { json: { error: { message: string } } }) => r.json.error.message);
  return { send, sent };
}
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ productId: String(i), kind: 'blend' }));

test('Factory: more than 200 ticked products are drafted 200 at a time, each once, and the screen is told how far it is', async () => {
  const { send, sent } = drafting(() => ({ status: 201, json: null })), steps: number[] = [];
  const out = await send(many(4100), (done: number) => steps.push(done));
  assert.equal(sent.length, 21); assert.ok(sent.every((b) => b.length <= 200));
  assert.deepEqual(sent.flat(), many(4100).map((p) => p.productId));
  assert.equal(out.results.length, 4100); assert.equal(out.stopped, null);
  assert.deepEqual([steps[0], steps[1], steps.at(-1)], [0, 200, 4000]);
});

test('Factory: when one of the requests fails, drafting stops there, keeps what was done and says why', async () => {
  const refused = drafting((c) => (c === 3 ? { status: 503, json: { error: { message: 'The Vault did not answer.' } } } : { status: 201, json: null }));
  const a = await refused.send(many(900), () => {});
  assert.equal(refused.sent.length, 3); assert.equal(a.results.length, 400); assert.equal(a.stopped, 'The Vault did not answer.');
  const b = await drafting((c) => (c === 2 ? new Error('network') : { status: 201, json: null })).send(many(900), () => {});
  assert.equal(b.results.length, 200); assert.equal(b.stopped, 'Can\'t connect.');
});

test('Factory: the New product form\'s Formula dropdown reads /v1/formulas, which now exists on the main box', () => {
  const shell = read('web/shell.js');
  assert.match(shell, /\{ n: 'formulaId', l: 'Formula', t: 'select', fk: '\/v1\/formulas', fv: 'formulaId', fl: 'formulaCode' \}/);
  const ctl = read('backend/api/src/formula-setup/formula-setup.controller.ts');
  assert.match(ctl, /@Get\('v1\/formulas'\)/);
});

test('Vault: Recipes needed + upload talk to the Vault box only; the bulk approval asks for one fresh sign-in', () => {
  const js = read('web-vault/vault.js');
  assert.match(js, /\{ id: 'recipes', label: 'Recipes needed', icon: 'testtube', need: 'formula:formula_version:read' \}/);
  assert.match(js, /\{ id: 'review', label: 'Approve recipes', icon: 'clipCheck', need: 'formula:formula_approval:write' \}/);
  assert.match(js, /[^n]api\('\/v1\/formula-setup\/recipes'\)/);
  assert.match(js, /[^n]api\('\/v1\/formula-recipes\/import'/);
  assert.match(js, /[^n]api\('\/v1\/formula-review-queue'\)/);
  assert.ok(!/mainApi\('\/v1\/formula-(recipes|setup|review)/.test(js), 'recipe content never goes to the main box');
  assert.match(js, /withFreshAuth\(function \(\) \{\s*return api\('\/v1\/formula-versions\/approve-batch'/);
  // No recipe is ever logged.
  assert.ok(!/console\.log\(/.test(js));
});
