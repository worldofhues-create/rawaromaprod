/**
 * VAULT-SHEET — the recipe workbook: what it lists, how its cells are read back, and that no recipe line
 * can reach it. No database: the Vault's services are stubs that say what they were asked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { readImportFile, writeWorkbook, type ImportContext, type ImportTableRow, type WorkbookSheet } from '@core/backend-kernel';
import type { FormulaSetupService } from '../setup/formula-setup.service.js';
import { FORMULAS, formulasKind } from '../imports/formula-import.kind.js';
import { ingredientLabel, ingredientResolver, NO_FLOOR_CODE, productLabel, productResolver, recipeSheets, type SheetIngredient, type SheetProduct } from '../imports/recipe-sheet.js';

const good = (productCode: string, productName: string, over: Partial<SheetProduct> = {}): SheetProduct =>
  ({ productCode, productName, formulaCode: `F-${productCode}`, nextVersion: 1, takes: 'yes', ...over });
const yellow = { family: 'Citrus', colourName: 'Yellow', colourHex: '#E8C547' };
const LEMON: SheetIngredient = { materialCode: 'RM-00001', materialName: 'Lemon oil', unit: 'kg', floor: { code: 'YELLOW-0001', ...yellow } };
const ROSE: SheetIngredient = { materialCode: 'RM-00002', materialName: 'Rose oil', unit: 'kg', floor: null };
const BASE: SheetIngredient = { materialCode: 'RAW-1007', materialName: 'Amber base', unit: 'kg', floor: null, shopProduct: true };
const sheet = (s: readonly WorkbookSheet[], name: string) => s.find((x) => x.name === name)!;

test('the sheets: Recipe first with the two lists, one row for each product with its next version, ingredients coded first and shop products last and marked', () => {
  const s = recipeSheets([good('P-2', 'Second', { nextVersion: 3, takes: 'waiting' }), good('P-1', 'First')], [BASE, ROSE, LEMON]);
  assert.deepEqual(s.map((x) => x.name), ['Recipe', 'Products', 'Ingredients', 'Instructions']);
  assert.deepEqual(s[0]!.rows, [['Product', 'Version', 'Line number', 'Ingredient', 'Parts by weight']]);
  assert.deepEqual(s[0]!.lists!.map((l) => [l.col, l.rows, l.from]), [[0, 500, { sheet: 'Products', col: 0, count: 2 }], [3, 500, { sheet: 'Ingredients', col: 0, count: 3 }]]);
  assert.deepEqual(sheet(s, 'Products').rows.slice(1), [
    ['P-1 · First', 'P-1', 'First', 'F-P-1', '1', 'Yes'],
    ['P-2 · Second', 'P-2', 'Second', 'F-P-2', '3', 'No. A version is waiting for a decision.'],
  ]);
  assert.deepEqual(sheet(s, 'Ingredients').rows, [
    ['Choose this in the Recipe sheet', 'Floor code', 'Colour', 'Family', 'Material code', 'Name', 'Unit', 'Kind'],
    ['YELLOW-0001 · Lemon oil (RM-00001)', 'YELLOW-0001', 'Yellow', 'Citrus', 'RM-00001', 'Lemon oil', 'kg', 'Ingredient'],
    ['Rose oil (RM-00002)', NO_FLOOR_CODE, '', '', 'RM-00002', 'Rose oil', 'kg', 'Ingredient'],
    ['Shop product · Amber base (RAW-1007)', NO_FLOOR_CODE, '', '', 'RAW-1007', 'Amber base', 'kg', 'Shop product'],
  ]);
  assert.deepEqual(sheet(s, 'Ingredients').fills, [{ row: 1, col: 1, hex: '#E8C547' }]);
});

test('a box that holds no floor codes never says an ingredient has none: it says where the codes are', () => {
  const s = recipeSheets([good('P-1', 'First')], [{ materialCode: 'RM-00001', materialName: 'Lemon oil' }]);
  assert.deepEqual(sheet(s, 'Ingredients').rows, [['Choose this in the Recipe sheet', 'Material code', 'Name'], ['Lemon oil (RM-00001)', 'RM-00001', 'Lemon oil']]);
  assert.doesNotMatch(JSON.stringify(s), /no floor code yet/);
  assert.match(JSON.stringify(sheet(s, 'Instructions').rows), /Formula setup and press Download the recipe sheet/);
});

test('empty lists say what to do, and carry no drop-down to an empty range', () => {
  const s = recipeSheets([], []);
  assert.match(sheet(s, 'Products').rows[1]![0]!, /Formula setup and draft the formulas/);
  assert.match(sheet(s, 'Ingredients').rows[1]![0]!, /open Materials and add the ingredients/);
  assert.deepEqual(s[0]!.lists!.map((l) => l.from.count), [0, 0]);
});

test('every ingredient label reads back to its own material, on a box with floor codes and on one without', () => {
  const all = [LEMON, ROSE, BASE, { materialCode: 'RM-3', materialName: 'Lemon oil', floor: null }, { materialCode: 'RM-4', materialName: null, floor: null }];
  const vault = ingredientResolver(all.map((m) => ({ materialCode: m.materialCode, materialName: m.materialName }))), factory = ingredientResolver(all);
  for (const m of all) for (const read of [vault, factory]) {
    assert.deepEqual(read(ingredientLabel(m)), { code: m.materialCode });
    assert.deepEqual(read(` ${m.materialCode!.toLowerCase()} `), { code: m.materialCode });
  }
  assert.deepEqual(factory('yellow-0001'), { code: 'RM-00001' });
  assert.equal(vault('YELLOW-0001'), 'none', 'a bare floor code means nothing where none are held');
  assert.equal(vault('YELLOW-0001 · Rose oil (RM-00001)'), 'none', 'the name and the code must agree');
  assert.equal(factory('YELLOW-0001 · Rose oil (RM-00002)'), 'many', 'the floor code of one and the name of another');
});

test('a Product cell: label, product code, formula code, a RAC spelling; a label after a rename; a product linked to another formula; two matches', () => {
  const products = [good('RAW 27 / 1150', 'Oudh'), good('P-1', 'First (50%)'), good('P-2', 'Second')];
  const read = productResolver(products, ['F-P-1', 'F-P-2', 'P-2']);
  for (const p of products) assert.deepEqual(read(productLabel(p)), { code: p.formulaCode });
  assert.deepEqual(read('rac 27 / 1150'), { code: 'F-RAW 27 / 1150' });
  assert.deepEqual(read('F-P-1'), { code: 'F-P-1' });
  assert.deepEqual(read('P-1 · First, its new name'), { code: 'F-P-1' });
  const relinked = productLabel({ productCode: 'P-1', productName: 'First (50%)', formulaCode: 'F-P-2' });
  assert.equal(relinked, 'P-1 · First (50%) (F-P-2)');
  assert.deepEqual(read(relinked), { code: 'F-P-2' }, 'the factory\'s link wins, not the formula first drafted for the product');
  assert.equal(read('P-2'), 'many', 'one formula\'s product and another formula\'s own code');
  assert.equal(read('P-9 · Nobody'), 'none');
  assert.equal(read('  '), 'none');
});

test('5,000 materials and 4,000 products: built and read back quickly, and the file is one the console can send', () => {
  const products = Array.from({ length: 4000 }, (_, i) => good(`RAW-${10000 + i}`, `Research oil number ${i} and a second note ${(i * 7919) % 4001}`));
  const materials: SheetIngredient[] = [
    ...Array.from({ length: 1000 }, (_, i) => ({ materialCode: `RM-${10000 + i}`, materialName: `Ingredient ${i} ${(i * 104729) % 9973}`, unit: 'kg', floor: { code: `YELLOW-${String(i + 1).padStart(4, '0')}`, ...yellow } })),
    ...products.map((p) => ({ materialCode: p.productCode, materialName: p.productName, unit: 'kg', floor: null, shopProduct: true })),
  ];
  const t0 = performance.now();
  const sheets = recipeSheets(products, materials), bytes = writeWorkbook(sheets);
  const built = performance.now() - t0;
  assert.equal(sheet(sheets, 'Ingredients').rows.length, 5001, 'nothing is dropped');
  assert.match(sheet(sheets, 'Ingredients').rows[1000]![0]!, /^YELLOW-1000 · /);
  assert.match(sheet(sheets, 'Ingredients').rows[1001]![0]!, /^Shop product · /);
  assert.ok(built < 5000, `built in ${built.toFixed(0)} ms`);
  assert.ok(bytes.length < 550 * 1024 * 0.8, `${bytes.length} bytes; the console sends a file of up to 550 KB`);
  const back = readImportFile(bytes);
  assert.ok(back.ok); assert.deepEqual(back.table[0], ['Product', 'Version', 'Line number', 'Ingredient', 'Parts by weight']);
  const t1 = performance.now();
  const ing = ingredientResolver(materials), prod = productResolver(products, []);
  for (const m of materials) assert.deepEqual(ing(ingredientLabel(m)), { code: m.materialCode });
  for (const p of products) assert.deepEqual(prod(productLabel(p)), { code: p.formulaCode });
  assert.ok(performance.now() - t1 < 5000);
  console.log(`# ${bytes.length} bytes, built in ${built.toFixed(0)} ms`);
});

/* ── the import kind over stubs ─────────────────────────────────────────────────────────── */

const SECRET = 'CANARY-37.125';
function stubs() {
  const asked: string[] = [], recipes: string[] = [];
  // The Vault's database: every query is recorded, and one for a recipe line would answer with one.
  const sql = ((parts: TemplateStringsArray, ...v: unknown[]) => {
    const text = parts.join('?'); asked.push(text);
    if (/formula_ingredients/.test(text) && !/count\(\*\)/.test(text)) return Promise.resolve([{ code: SECRET, percentage: SECRET }]);
    if (/select formula_code as code/.test(text)) return Promise.resolve(['F-P-1', 'F-P-2'].filter((c) => (v[0] as string[]).includes(c)).map((code) => ({ code })));
    return Promise.resolve([]);
  }) as unknown as Sql;
  const view = (n: string, name: string) => ({ productId: n, productCode: `P-${n}`, productName: name, kind: 'blend', formulaId: n, formulaCode: `F-P-${n}`, latestVersion: { formulaVersionId: 'v', versionNumber: 1, status: 'DRAFT', sealedCount: 0, lines: SECRET }, approvedVersionNumber: null, state: 'recipe_needed', recipe: SECRET });
  const setup = {
    recipes: async () => [view('1', 'First'), view('2', 'Second')],
    importRecipes: async ({ csv }: { csv: string }) => { recipes.push(csv); return { committed: false, fileErrors: [], rows: [], errorCount: 0, warningCount: 0,
      recipes: [{ formulaId: '1', formulaCode: 'F-P-1', productCode: 'P-1', lineCount: 2, total: 100, version: { versionNumber: 1, create: false, formulaVersionId: 'v' }, warnings: [], errors: [] }] }; },
  } as unknown as FormulaSetupService;
  const kind = formulasKind(sql, setup, () => [LEMON, ROSE, { ...LEMON, materialCode: 'P-2', materialName: 'Second' }].map(({ materialCode, materialName }) => ({ materialCode, materialName })));
  return { kind, asked, recipes };
}
const ctx = { principal: { userId: 'u' }, today: '2026-12-29' } as unknown as ImportContext;
const rows = (...r: string[][]): ImportTableRow[] => r.map(([formula, version, line, ingredient, parts], i) => ({ row: i + 2, values: { formula: formula!, version: version!, line: line!, ingredient: ingredient!, parts: parts! } }) as unknown as ImportTableRow);

test('no recipe line can reach the workbook: the template asks the database for nothing, and what the Vault holds beside the version number is not in it', async () => {
  const { kind, asked } = stubs();
  const sheets = await kind.templateSheets!(ctx);
  assert.deepEqual(asked, []);
  assert.doesNotMatch(JSON.stringify(sheets), /CANARY|37\.125/);
  assert.deepEqual(sheet(sheets, 'Recipe').rows.length, 1, 'the sheet to fill in is blank');
  assert.equal(sheet(sheets, 'Ingredients').rows.at(-1)![0], 'Shop product · Second (P-2)', 'a material with a product\'s code is marked');
});

test('the factory\'s coded labels, the Vault\'s labels and bare codes all come to the same formula and material codes', async () => {
  for (const [product, a, b] of [['P-1 · First', 'YELLOW-0001 · Lemon oil (RM-00001)', 'Rose oil (RM-00002)'], ['P-1', 'Lemon oil (RM-00001)', 'RM-00002'], ['F-P-1', 'RM-00001', 'RM-00002']]) {
    const { kind, recipes } = stubs();
    const plan = await kind.plan(rows([product!, '1', '1', a!, '60'], [product!, '1', '2', b!, '40']), ctx);
    assert.deepEqual(plan.flatMap((p) => p.problems), []);
    assert.equal(recipes[0], 'formula_code,material_code,percentage,sequence\nF-P-1,RM-00001,60,1\nF-P-1,RM-00002,40,2\n');
  }
});

test('a cell that names nothing or two things refuses the version, names the row, and never says an ingredient or a quantity', async () => {
  const { kind } = stubs();
  const plan = await kind.plan(rows(['P-1', '1', '1', 'Lemon oil (RM-00001)', '61.7'], ['Lemon oil (RM-00001)', '1', '1', 'RM-00001', '100']), ctx);
  const said = JSON.stringify(plan);
  assert.equal(plan[1]!.label, 'Product not found version 1');
  assert.doesNotMatch(JSON.stringify(plan.map((p) => [p.problems, p.label, p.naturalKey, p.cells])), /Lemon|RM-00001|61\.7/, said);
  assert.ok(plan.every((p) => p.input === null && p.problems.length));
});

test('the old headers still read, and Product and Ingredient are read as the same columns', () => {
  const names = (key: string) => { const c = FORMULAS.columns.find((x) => x.key === key)!; return [c.header, ...(c.aliases ?? [])]; };
  for (const h of ['Formula code', 'Product']) assert.ok(names('formula').includes(h));
  for (const h of ['Ingredient code', 'Ingredient']) assert.ok(names('ingredient').includes(h));
});
