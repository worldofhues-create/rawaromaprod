/**
 * MAP-RP-1 — the factory answers RAW OS about each product's links, over the signed catalogue
 * endpoint: `op: 'links'` and `op: 'held'`. Real Postgres, the real endpoint service; the Vault is a
 * stub that answers in the wire shape and, on purpose, sends MORE than it should.
 *
 *   shape    exactly the request and the reply RAW OS's caller sends and reads
 *   words    each of the four states, each value of each
 *   honest   a Vault that is down, or too old to say whether an ingredient is retired, is null
 *   secret   a recipe's name and code, a material and a percentage are planted in every place this
 *            code reads and in the Vault's answer and its error, and looked for in the reply and in
 *            everything the process wrote
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FormulaLabels, FormulaLabelsQuery } from '@ra/cluster-formula';
import { ensureSchema, testClient, bridgeDb, closeTestClient } from '../../../test-support/db.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { FactoryCatalogueService } from '../factory-setup/catalogue.service.js';
import { ProductLinksService, type ProductLinkAnswer } from '../factory-setup/product-links.service.js';
import { requestProblems } from '../factory-setup/catalogue.contract.js';

const SECRET = 'map-rp1-test-secret', TENANT = '0190f0a1-0000-7000-8000-00000000c4aa';
const run = randomUUID().slice(0, 6).toUpperCase();
/* The canaries: none of these may ever leave. */
const NAME = `Canary Accord ${run}`, FCODE = `ZQF-${run}`, MATERIAL = `Canaryol ${run}`, MCODE = `ZQM-${run}`, SHARE = '61.13771';
const CANARIES = [NAME, FCODE, MATERIAL, MCODE, SHARE, 'Canary', 'ZQF', 'ZQM'];
const sql = () => testClient();
const kekPrior = process.env.BRIDGE_HMAC_KEK;

type Fake = { approved: Set<string>; retiredIn: Set<string>; mode: 'ok' | 'down' | 'old' | 'cannot'; asked: FormulaLabelsQuery[] };
const vault: Fake = { approved: new Set(), retiredIn: new Set(), mode: 'ok', asked: [] };
const formulaLabels = async (q: FormulaLabelsQuery): Promise<FormulaLabels> => {
  vault.asked.push(q);
  if (vault.mode === 'down') throw new Error(`could not open ${NAME} (${FCODE}): ${MATERIAL} ${SHARE}%`);
  return {
    versions: [], recent: null,
    formulas: q.formulaIds.map((id) => ({
      formulaId: id, formulaCode: FCODE, formulaName: NAME, ingredients: [{ materialCode: MCODE, percentage: SHARE }],
      approvedVersion: vault.approved.has(id) ? { formulaVersionId: randomUUID(), versionNumber: 4 } : null,
      ...(vault.approved.has(id) && q.retiredMaterialIds && vault.mode !== 'old' ? { ingredientsActive: vault.mode === 'cannot' ? null : !vault.retiredIn.has(id) } : {}),
    })),
  };
};

let catalogue: FactoryCatalogueService;
let captured = '';
const restore: Array<() => void> = [];

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = Buffer.alloc(32, 7).toString('base64');
  await sql()`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed, configured_by)
    values ('default', true, 'https://raw-os.example.test/x', ${sealSecret(SECRET)}, 'test')
    on conflict (id) do update set enabled = true, hmac_secret_sealed = excluded.hmac_secret_sealed`;
  const config = { get: (k: string) => (k === 'ALEMBIC_ASSERTION_TENANT_ID' ? TENANT : undefined) } as never;
  catalogue = new FactoryCatalogueService(sql(), bridgeDb(), config, {} as never, {} as never, new ProductLinksService(sql(), { formulaLabels }));
  /* The canaries in the material master, one of them no longer in use (so the Vault is asked). */
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${randomUUID()}, ${MCODE}, ${MATERIAL}, 'INACTIVE')`;
  for (const stream of [process.stdout, process.stderr] as const) {
    const write = stream.write.bind(stream);
    (stream as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => { captured += String(chunk); return (write as (...a: unknown[]) => boolean)(chunk, ...rest); };
    restore.push(() => { (stream as { write: unknown }).write = write; });
  }
});
after(async () => {
  restore.forEach((f) => f());
  if (kekPrior === undefined) delete process.env.BRIDGE_HMAC_KEK; else process.env.BRIDGE_HMAC_KEK = kekPrior;
  await closeTestClient();
});

const ask = (body: Record<string, unknown>) => {
  const raw = JSON.stringify({ tenantId: TENANT, subject: null, items: [], ...body });
  const ts = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
  return catalogue.handle(raw, signBody(`${ts}.${nonce}.${raw}`, SECRET), ts, nonce);
};
const links = async (codes: string[]): Promise<ProductLinkAnswer[]> => {
  const r = await ask({ op: 'links', codes });
  assert.equal(r.status, 200);
  assertClean(JSON.stringify(r.body), 'the reply');
  return (r.body as { links: ProductLinkAnswer[] }).links;
};
const held = async () => ((await ask({ op: 'held' })).body as { held_codes: string[] }).held_codes;
function assertClean(text: string, where: string): void {
  for (const c of CANARIES) assert.equal(text.includes(c), false, `${where} holds a canary`);
}

interface Made { code: string; productId: string; skuId: string; formulaId: string | null }
async function product(o: { formula?: boolean; status?: string; skuStatus?: string; packs?: string[] } = {}): Promise<Made> {
  const code = `ML-${randomUUID().slice(0, 8).toUpperCase()}`, productId = randomUUID(), skuId = randomUUID(), formulaId = o.formula ? randomUUID() : null;
  await sql()`insert into packaging.product_master (product_id, product_code, product_name, formula_id, status) values (${productId}, ${code}, 'Made-up product', ${formulaId}, ${o.status ?? 'ACTIVE'})`;
  await sql()`insert into packaging.product_sku (product_sku_id, product_id, sku_code, status) values (${skuId}, ${productId}, ${code}, ${o.skuStatus ?? 'ACTIVE'})`;
  for (const p of o.packs ?? []) await sql()`insert into packaging.product_sku (product_sku_id, product_id, sku_code, pack_size, net_content_mg, status) values (${randomUUID()}, ${productId}, ${`${code}:${p}`}, ${p}, 100000, 'ACTIVE')`;
  return { code, productId, skuId, formulaId };
}
const listFor = async (skuCode: string, status = 'ACTIVE') => {
  const id = randomUUID();
  await sql()`insert into packaging.packaging_bom_master (packaging_bom_id, product_sku_id, packaging_material_id, required_qty, status)
    select ${id}, product_sku_id, ${randomUUID()}, 1, ${status} from packaging.product_sku where sku_code = ${skuCode}`;
  return id;
};

test('the request: items stay empty, links needs 1 to 200 codes of at most 50 characters, held needs none', () => {
  const base = { tenantId: TENANT, subject: null, items: [] };
  assert.deepEqual(requestProblems({ ...base, op: 'held' }), []);
  assert.deepEqual(requestProblems({ ...base, op: 'links', codes: ['A'] }), []);
  assert.deepEqual(requestProblems({ ...base, op: 'links', codes: Array(200).fill('A') }), []);
  for (const codes of [undefined, [], Array(201).fill('A'), ['x'.repeat(51)], [''], [7], 'A']) assert.deepEqual(requestProblems({ ...base, op: 'links', codes }), ['codes'], JSON.stringify(codes)?.slice(0, 40));
  assert.deepEqual(requestProblems({ ...base, op: 'held', items: [{}] }), ['items']);
  assert.deepEqual(requestProblems({ ...base, op: 'recipes' }), ['op']);
});

test('one row per code asked, in order: a product not on file, one out of use, one held with nothing else', async () => {
  const bare = await product(), off = await product({ status: 'INACTIVE' }), skuOff = await product({ skuStatus: 'INACTIVE' });
  assert.deepEqual(await links([`NO-${run}`, bare.code, off.code, skuOff.code]), [
    { sku_code: `NO-${run}`, held: false, recipe: 'none', packing: 'none', quality: 'none' },
    { sku_code: bare.code, held: true, recipe: 'none', packing: 'none', quality: 'none' },
    { sku_code: off.code, held: false, recipe: 'none', packing: 'none', quality: 'none' },
    { sku_code: skuOff.code, held: false, recipe: 'none', packing: 'none', quality: 'none' },
  ]);
});

test('recipe: approved only with an approved version whose ingredients are all in use; a retired one is linked', async () => {
  const draft = await product({ formula: true }), good = await product({ formula: true }), retired = await product({ formula: true });
  vault.approved.add(good.formulaId!); vault.approved.add(retired.formulaId!); vault.retiredIn.add(retired.formulaId!);
  vault.mode = 'ok';
  const say = async () => (await links([draft.code, good.code, retired.code])).map((l) => l.recipe);
  assert.deepEqual(await say(), ['linked', 'approved', 'linked']);
  assert.ok(vault.asked.at(-1)!.retiredMaterialIds!.length >= 1, 'the Vault is told what is out of use');
  vault.mode = 'down';
  assert.deepEqual(await say(), [null, null, null], 'a Vault that did not answer is not "linked"');
  vault.mode = 'old';
  assert.deepEqual(await say(), ['linked', null, null], 'an older Vault cannot say, so approved is not claimed');
  vault.mode = 'cannot';
  assert.deepEqual(await say(), ['linked', null, null]);
  vault.mode = 'ok';
});

test('packing: listed when every pack in use has a live list; a list on one of two packs, or a stopped line, is none', async () => {
  const p = await product({ packs: ['100G', '1KG'] });
  const packing = async () => (await links([p.code]))[0]!.packing;
  assert.equal(await packing(), 'none');
  await listFor(p.code);
  assert.equal(await packing(), 'none', 'a list on the bulk product is not a list for its packs');
  await listFor(`${p.code}:100G`);
  assert.equal(await packing(), 'none');
  const line = await listFor(`${p.code}:1KG`);
  assert.equal(await packing(), 'listed');
  await sql()`update packaging.packaging_bom_master set status = 'INACTIVE' where packaging_bom_id = ${line}`;
  assert.equal(await packing(), 'none');
  const single = await product();
  await listFor(single.code);
  assert.equal((await links([single.code]))[0]!.packing, 'listed', 'a product with no separate packs is packed as itself');
});

test('quality: none, then drafted while Ruh\'s draft waits, then approved', async () => {
  const p = await product();
  const quality = async () => (await links([p.code]))[0]!.quality;
  assert.equal(await quality(), 'none');
  await sql()`insert into production.setup_proposal (kind, product_id, subject_label, payload, source, evidence, proposer, proposed_by)
    values ('qc_spec', ${p.productId}, 'x', '{}'::jsonb, 'estimate', 'x', 'Ruh', 'test')`;
  assert.equal(await quality(), 'drafted');
  await sql()`insert into production.product_qc_spec (product_qc_spec_id, product_id, sg_min, sg_max, flash_point_min_c, flash_point_max_c, shelf_life_months, status)
    values (${randomUUID()}, ${p.productId}, 0.9, 1, 60, 90, 24, 'ACTIVE')`;
  assert.equal(await quality(), 'approved');
});

test('held: the bulk codes in use, never a pack and never a product out of use', async () => {
  const p = await product({ packs: ['100G'] }), off = await product({ status: 'INACTIVE' }), skuOff = await product({ skuStatus: 'INACTIVE' });
  const codes = await held();
  assert.ok(codes.includes(p.code));
  for (const c of [`${p.code}:100G`, off.code, skuOff.code]) assert.equal(codes.includes(c), false, c);
});

test('nothing of a recipe was written to a log, and an unsigned question is refused', async () => {
  assertClean(captured, 'the log');
  const raw = JSON.stringify({ tenantId: TENANT, subject: null, op: 'held', items: [] });
  assert.equal((await catalogue.handle(raw, 'sha256=00', String(Math.floor(Date.now() / 1000)), randomUUID())).status, 401);
});
