/**
 * MAP-RP-3, MAP-RP-4 — new goods may be saved unfinished, the system says what is missing, and no
 * batch uses them until it is entered. Real Postgres, the real services.
 *
 *   ingredient   no CAS number, or kept in litres with no density: saved UNFINISHED; a recipe line
 *                that is unfinished refuses the order; entering the last fact finishes it by itself
 *   not judged   a material and a product on file before the rule carry on as they were
 *   product      added now with no quality spec: Produce next refuses it; a pack with no list is not
 *                packed; a line switched off is not packed with
 *   told         the checklist's list of gaps, one product's packing list by its code, one spec by code
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { DilutionService, MaterialService, masterdataSchema, type CreateMaterial } from '@ra/cluster-masterdata';
import { PlanningService } from '../../../cluster-production/src/planning/planning.service.js';
import { ProducePlanService, PlanBlockedException } from '../../../cluster-production/src/produce/produce-plan.service.js';
import { CoaService } from '../../../cluster-production/src/coa/coa.service.js';
import { OrdersService } from '../../../cluster-packaging/src/orders/orders.service.js';
import { CatalogService } from '../../../cluster-packaging/src/catalog/catalog.service.js';
import { EditService } from '../edit/edit.service.js';
import { ProductLinksService } from '../factory-setup/product-links.service.js';
import { SetupGapsService } from '../factory-setup/setup-gaps.service.js';
import { FactorySetupController } from '../factory-setup/factory-setup.controller.js';
import { ensureSchema, testClient, productionDb, packagingDb, principal, closeTestClient } from '../../../test-support/db.js';
import { measureOil } from '../../../test-support/oil-fixtures.js';
import { kgUom, productWithSku, requirement } from '../../../test-support/produce-fixtures.js';

const sql = () => testClient();
const t = () => randomUUID().slice(0, 8).toUpperCase();
const owner = principal({ roles: ['owner'], permissions: ['masterdata:material:write', 'packaging:packaging_bom_master:write'] });
let materials: MaterialService, dilutions: DilutionService, edit: EditService, gaps: SetupGapsService, orders: OrdersService, catalog: CatalogService;
let kg = '', litre = '';

before(async () => {
  await ensureSchema();
  const db = drizzle(sql(), { schema: masterdataSchema }) as never;
  materials = new MaterialService(db); dilutions = new DilutionService(db); edit = new EditService(sql());
  gaps = new SetupGapsService(sql(), new ProductLinksService(sql())); orders = new OrdersService(packagingDb() as never); catalog = new CatalogService(packagingDb() as never);
  kg = await kgUom();
  await sql()`insert into platform.uom_master (uom_code, uom_name, status) values ('l', 'Litre', 'ACTIVE') on conflict (uom_code) do nothing`;
  litre = (await sql()`select uom_id::text as id from platform.uom_master where uom_code = 'l'`)[0]!.id as string;
});
after(closeTestClient);

const make = (over: Partial<CreateMaterial> = {}) => materials.createMaterial({ materialCode: `UF-${t()}`, materialName: `Made-up oil ${t()}`, uomId: kg, ...over } as CreateMaterial, owner);
const statusOf = async (id: string) => (await sql()`select status from masterdata.material where material_id = ${id}`)[0]!.status as string;
const planning = (lines: string[]) => new PlanningService(productionDb(), { resolvePickList: async () => lines.map((materialId) => ({ materialId, requiredQty: '1', sequenceNo: 1 })) } as never);
const orderWith = (...lines: string[]) => planning(lines).createOrder({ formulaVersionId: randomUUID(), orderQty: 1 } as never, owner);

test('an ingredient is saved without its CAS number or its density, says which, and is finished by entering them', async () => {
  const bare = await make({ uomId: litre });
  assert.deepEqual([bare.status, bare.missing], ['UNFINISHED', ['cas', 'density']]);
  assert.deepEqual((await make({ casNumber: '5989-27-5' })).missing, []);
  assert.equal((await make({ casNumber: ' none ' })).casNumber, 'NONE', 'a blend or a packing item: said, not left empty');

  await assert.rejects(() => edit.update('materials', bare.materialId, { casNumber: '5989-27-6' }, owner), /not a CAS number/);
  const half = await edit.update('materials', bare.materialId, { casNumber: '5989-27-5', density: '', reorderLevel: '', status: '' }, owner);
  assert.deepEqual([half!.status, half!.missing], ['UNFINISHED', ['density']], 'an empty number is none, not an error');
  assert.equal((await edit.update('materials', bare.materialId, { status: 'ACTIVE' }, owner))!.status, 'UNFINISHED', 'it is not activated past what is missing');
  assert.equal((await edit.update('materials', bare.materialId, { density: '0.842' }, owner))!.status, 'ACTIVE');
  assert.equal((await edit.update('materials', bare.materialId, { casNumber: '' }, owner))!.status, 'UNFINISHED', 'a fact taken away is missing again');
});

test('what a dilution is made of answers its CAS number', async () => {
  const d = await make(), base = await make({ casNumber: '5989-27-5' }), solvent = await make({ casNumber: 'NONE' });
  assert.equal(d.status, 'UNFINISHED');
  await dilutions.createDilution({ dilutionMaterialId: d.materialId, baseMaterialId: base.materialId, solventMaterialId: solvent.materialId, basePercent: '10', solventPercent: '90' }, owner);
  assert.equal(await statusOf(d.materialId), 'ACTIVE');
});

test('a material on file before the rule keeps its status, whatever else on it is edited', async () => {
  const id = randomUUID();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${id}, ${`OLD-${t()}`}, 'On file before', 'ACTIVE')`;
  assert.equal((await edit.update('materials', id, { reorderLevel: '5' }, owner))!.status, 'ACTIVE');
  await assert.doesNotReject(() => orderWith(id));
});

test('no batch takes an unfinished ingredient; the refusal names no material', async () => {
  const good = await make({ casNumber: 'NONE' }), bad = await make();
  await assert.rejects(() => orderWith(good.materialId, bad.materialId), (e: Error) => /saved unfinished/.test(e.message) && !e.message.includes(bad.materialName!) && !e.message.includes(bad.materialCode!));
  await edit.update('materials', bad.materialId, { casNumber: 'NONE' }, owner);
  await assert.doesNotReject(() => orderWith(good.materialId, bad.materialId));
});

const spec = (productId: string) => sql()`insert into production.product_qc_spec (product_qc_spec_id, product_id, sg_min, sg_max, flash_point_min_c, flash_point_max_c, shelf_life_months, status)
  values (${randomUUID()}, ${productId}, 0.9, 1, 60, 90, 24, 'ACTIVE')`;

test('a product added now with no quality spec is not produced; one on file before is', async () => {
  const plan = new ProducePlanService(productionDb(), planning([]), { formulaLabels: async (q: { formulaIds: string[] }) => ({ versions: [], recent: null, formulas: q.formulaIds.map((formulaId) => ({ formulaId, formulaCode: 'F-1', approvedVersion: { formulaVersionId: randomUUID(), versionNumber: 1 } })) }) } as never);
  const now = await productWithSku({ addedNow: true }), old = await productWithSku();
  const ask = async (p: { skuCode: string }) => plan.planRequirement((await requirement({ sku: p.skuCode })).id, owner);
  await assert.rejects(() => ask(now), (e: unknown) => e instanceof PlanBlockedException && e.reason === 'PRODUCT_UNFINISHED' && /no quality spec/.test(e.message));
  await spec(now.productId);
  await assert.doesNotReject(() => ask(now));
  await assert.doesNotReject(() => ask(old));
});

test('a pack added now is not packed without a list, nor with a line that is switched off', async () => {
  const p = await productWithSku({ packSize: '1 kg', addedNow: true });
  const oil = randomUUID();
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, produced_qty, uom_id, produced_dt, status) values (${oil}, ${`A${t()}`}, 100, ${kg}, now(), 'RELEASED')`;
  await measureOil(oil);
  const raise = () => orders.createPackageOrder({ productSkuId: p.skuId, oilBatchId: oil, orderQty: 1, uomId: kg }, owner);
  await assert.rejects(raise, /no packing list yet/);
  const cap = await catalog.createPackagingBom({ productSkuId: p.skuId, packagingMaterialId: randomUUID(), requiredQty: 1 }, owner);
  await edit.update('packaging-boms', cap.packagingBomId, { status: 'INACTIVE' }, owner);
  await assert.rejects(raise, /no packing list yet/, 'a list of lines nobody uses is not a list');
  const bottle = randomUUID();
  await catalog.createPackagingBom({ productSkuId: p.skuId, packagingMaterialId: bottle, requiredQty: 1 }, owner);
  const made = await raise();
  assert.deepEqual(made.items.map((i) => i.packagingMaterialId), [bottle]);
});

test('the gaps: an unfinished ingredient, and every step a new product still has, until none is left', async () => {
  const m = await make();
  const p = await productWithSku({ addedNow: true, formulaId: null });
  const all = await gaps.gaps({ materials: true, products: true, productId: null });
  assert.deepEqual(all.materials.find((x) => x.materialId === m.materialId)?.missing, ['cas']);
  const one = async () => (await gaps.gaps({ materials: false, products: true, productId: p.productId })).products[0]!;
  assert.deepEqual((await one()).missing, ['recipe', 'spec', 'packing_list']);
  await spec(p.productId);
  await catalog.createPackagingBom({ productSkuId: p.skuId, packagingMaterialId: randomUUID(), requiredQty: 1 }, owner);
  assert.deepEqual((await one()).missing, ['recipe']);
  await sql()`update packaging.product_master set formula_id = ${randomUUID()} where product_id = ${p.productId}`;
  const linked = await one();
  assert.deepEqual([linked.missing, linked.vaultAnswered], [[], false], 'with no Vault, approval is said as not known');
});

test('by its code: one product\'s packing list with its live and switched-off lines, and its quality spec', async () => {
  const p = await productWithSku({ packSize: '100 g', addedNow: true });
  const item = await catalog.createPackagingMaterial({ packagingMaterialCode: `CAP-${t()}`, packagingMaterialName: 'Made-up cap' }, owner);
  const line = await catalog.createPackagingBom({ productSkuId: p.skuId, packagingMaterialId: item.packagingMaterialId, requiredQty: 2 }, owner);
  for (const code of [p.productCode, p.productCode.toLowerCase(), p.skuCode]) {
    const list = await gaps.packingList(code);
    assert.equal(list.productId, p.productId);
    assert.deepEqual((list.packs as unknown as Array<{ skuCode: string; lines: unknown[] }>)[0]!.lines, [{ packagingBomId: line.packagingBomId, itemCode: item.packagingMaterialCode, itemName: 'Made-up cap', requiredQty: 2, status: 'ACTIVE' }]);
  }
  await assert.rejects(() => gaps.packingList(`NO-${t()}`), /no product with the code/);
  assert.ok((await gaps.packingLists()).items.some((x) => x.productId === p.productId && x.packs === 1 && x.packsListed === 1));
  const coa = new CoaService(productionDb());
  assert.deepEqual((await coa.listSpecs(200, p.skuCode)).map((r) => [r.productId, r.status]), [[p.productId, 'NO_SPEC']]);
});

test('each half of the gaps is for those who may read it', async () => {
  const seen: unknown[] = [];
  const ctl = new FactorySetupController({} as never, {} as never, {} as never, { gaps: async (o: unknown) => { seen.push(o); return {}; } } as never);
  assert.throws(() => ctl.gaps(principal({ permissions: ['production:floor_queue:read'] })), /does not see/);
  await ctl.gaps(principal({ permissions: ['masterdata:material:read', 'production:product_qc_spec:read'] }));
  assert.deepEqual(seen.at(-1), { materials: false, products: true, productId: null }, 'real names only for a role that may see them');
});
