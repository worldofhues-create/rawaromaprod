/**
 * VAULT-SHEET — the factory's two downloads (the ingredient codes and colours; the recipe sheet with
 * them), who may have them, the buttons in both consoles, and the other import templates left alone.
 * No database: the services run over stubs. The SQL itself is run by the database tests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { META_PERMISSIONS, templateCsv, templateXlsx } from '@core/backend-kernel';
import { FACTORY_IMPORT_SPECS } from '../imports/kind-specs.js';
import { codeListSheets, type CodeListRow } from '../floor/code-list.js';
import { FloorController } from '../floor/floor.controller.js';
import { FormulaSetupController } from '../formula-setup/formula-setup.controller.js';
import { FormulaSetupService } from '../formula-setup/formula-setup.service.js';
import { ingredientResolver, productResolver } from '../../../cluster-formula/src/imports/recipe-sheet.js';
import { CAPABILITY_PERMISSIONS, ROLES } from '../../../../scripts/ra-roles.js';
import { RA_PERMISSIONS } from '../../../../scripts/ra-permissions.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
/** The parts of a zip our writer made. Contents, not bytes: two machines may deflate differently. */
function parts(b: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; b.readUInt32LE(at) === 0x04034b50;) {
    const size = b.readUInt32LE(at + 18), data = at + 30 + b.readUInt16LE(at + 26);
    out.set(b.subarray(at + 30, data).toString(), inflateRawSync(b.subarray(data, data + size)).toString()); at = data + size;
  }
  return out;
}
/** A sheet's cells, by its number in the workbook. */
const cells = (b: Buffer, n: number) => [...parts(b).get(`xl/worksheets/sheet${n}.xml`)!.matchAll(/<row [^>]*>(.*?)<\/row>/g)]
  .map((r) => [...r[1]!.matchAll(/<c r="([A-Z]+)\d+"[^>]*><is><t[^>]*>(.*?)<\/t>/g)].map((c) => `${c[1]}=${c[2]}`));

const row = (materialCode: string, materialName: string, over: Partial<CodeListRow> = {}): CodeListRow =>
  ({ materialCode, materialName, unit: 'kg', status: 'ACTIVE', shopProduct: false, familyName: null, colourName: null, colourHex: null, number: null, ...over });
const ROWS = [
  row('RAW-1007', 'Amber base', { shopProduct: true }),
  row('RM-00002', 'Rose oil', { status: 'UNFINISHED' }),
  row('RM-00009', 'Orange oil', { familyName: 'Citrus', colourName: 'Yellow', colourHex: '#E8C547', number: 12 }),
  row('RM-00001', 'Lemon oil', { familyName: 'Citrus', colourName: 'Yellow', colourHex: '#E8C547', number: 1 }),
];

/* sha256 of each template's contents, recorded on 32f27b0, before the writer learned colours and lists
   (the .xlsx bytes were compared equal on that day too). A kind whose columns or words change on purpose
   changes its line here: the failure prints the new one. */
const FROZEN: Record<string, string> = {
  'ingredients': '937bbe143ed1c7fc2deaf74828b34ab270aef77eee384445aab1d4dfbfb00b36',
  'suppliers': '85e876b77f9b3c484d6800c1431b72a9be5a72e3a00f39b59e33d42b8f9e3f95',
  'supplier-lots': '841ec570d3797d5bf128aafd063f6db1a6775c47aaa447a10ea88bc24cd849dd',
  'dilutions': '9a4c61d8790887a64380f4b353412a057b6235b921d808e6be815fa41bcf0ec0',
  'raw-stock-opening': 'f04d4e0764e43d83ee5f63e469cc30c026fc573b1e11a523f6c600d9856ecf69',
  'raw-stock-adjustment': 'dfd3c4b235a1a0dc92836598cbb720feeae986cdf4eabd2e45c554b928e90926',
  'packaging-materials': '26643f91e5bb076d5cc8ffbbf87afe6a20431334e748289a923d2e76fe3da9ae',
  'material-purchase-prices': 'ff90a925c3203b6d561e6a580306d90e5923a83c889e9f1cd1fb0134505010ca',
};
// FLOOR-FAULTS: "Create only." became "This only adds new rows." in six of them, on purpose. The recording is not taken again:
// that one sentence is put back before the hash, so this still fails on any other difference.
const asRecorded = (text: string | Buffer) => String(text).replaceAll('This only adds new rows.', 'Create only.');
test('the other kinds\' templates are what they were', () => {
  const now = Object.fromEntries(FACTORY_IMPORT_SPECS.map((s) => {
    const h = createHash('sha256').update(asRecorded(templateCsv(s)));
    for (const [name, text] of parts(templateXlsx(s))) h.update(name).update('\0').update(asRecorded(text));
    return [s.kind, h.digest('hex')];
  }));
  assert.deepEqual(now, FROZEN);
});

test('the codes and colours: coded ingredients first in code order, then those with none, then shop products; the code cell painted; the colour table', () => {
  const [list, colours] = codeListSheets(ROWS, [{ familyName: 'Citrus', colourName: 'Yellow', colourHex: '#E8C547', initial: 'Y', codes: 2 }]);
  assert.deepEqual(list!.rows, [
    ['Floor code', 'Colour', 'Family', 'Material code', 'Name', 'Unit', 'Kind', 'Status'],
    ['YELLOW-0001', 'Yellow', 'Citrus', 'RM-00001', 'Lemon oil', 'kg', 'Ingredient', 'In use'],
    ['YELLOW-0012', 'Yellow', 'Citrus', 'RM-00009', 'Orange oil', 'kg', 'Ingredient', 'In use'],
    ['no floor code yet', '', '', 'RM-00002', 'Rose oil', 'kg', 'Ingredient', 'Unfinished'],
    ['no floor code yet', '', '', 'RAW-1007', 'Amber base', 'kg', 'Shop product', 'In use'],
  ]);
  assert.deepEqual(list!.fills!.map((f) => [f.row, f.col]), [[1, 0], [2, 0]]);
  assert.deepEqual(colours!.rows[1], ['Yellow', 'Citrus', 'Y', '#E8C547', '2']);
});

function setupOver(pages: unknown[][], products: unknown[], vaultDown = false) {
  const cursors: unknown[] = [];
  const vault = { formulaDirectory: async (_n: number, c: string | null) => { if (vaultDown) throw new Error('connect ECONNREFUSED 10.0.0.9'); cursors.push(c); const i = Number(c ?? 0); return { items: pages[i], nextCursor: i + 1 < pages.length ? String(i + 1) : null }; } };
  return { cursors, svc: new FormulaSetupService({ execute: async () => products } as never, {} as never, vault as never, undefined, { codeRows: async () => ROWS } as never) };
}
const f = (formulaId: string, formulaCode: string, latestVersionNumber: number, latestVersionStatus: string) => ({ formulaId, formulaCode, status: 'ACTIVE', approvedVersion: null, latestVersionNumber, latestVersionStatus });

test('the factory\'s recipe sheet: every page of formulas, the next version of each, the masking code and the name together, and the Vault reads each label back', async () => {
  const { svc, cursors } = setupOver([[f('1', 'F-P-1', 1, 'DRAFT')], [f('2', 'F-P-2', 2, 'APPROVED'), f('3', 'F-P-3', 1, 'REVIEW')]], [
    { product_code: 'P-1', product_name: 'First', formula_id: '1' }, { product_code: 'P-2', product_name: 'Second', formula_id: '2' },
    { product_code: 'P-3', product_name: 'Third', formula_id: '3' }, { product_code: 'P-4', product_name: 'Its formula is not in the Vault', formula_id: '9' }]);
  const file = await svc.recipeSheet(), book = Buffer.from(file.base64, 'base64');
  assert.equal(file.fileName, 'recipe-sheet-with-codes.xlsx');
  assert.deepEqual(cursors, [null, '1']);
  assert.deepEqual(cells(book, 2).slice(1), [
    ['A=P-1 · First', 'B=P-1', 'C=First', 'D=F-P-1', 'E=1', 'F=Yes'],
    ['A=P-2 · Second', 'B=P-2', 'C=Second', 'D=F-P-2', 'E=3', 'F=Yes'],
    ['A=P-3 · Third', 'B=P-3', 'C=Third', 'D=F-P-3', 'E=1', 'F=No. A version is waiting for a decision.']]);
  const labels = cells(book, 3).slice(1).map((r) => r[0]!.slice(2));
  assert.deepEqual(labels, ['YELLOW-0001 · Lemon oil (RM-00001)', 'YELLOW-0012 · Orange oil (RM-00009)', 'Rose oil (RM-00002)', 'Shop product · Amber base (RAW-1007)']);
  // The Vault holds the code and the name of a material, and no floor code.
  const vaultReads = ingredientResolver(ROWS.map((r) => ({ materialCode: r.materialCode, materialName: r.materialName })));
  assert.deepEqual(labels.map(vaultReads), ['RM-00001', 'RM-00009', 'RM-00002', 'RAW-1007'].map((code) => ({ code })));
  assert.deepEqual(productResolver([{ productCode: 'P-2', productName: 'Second', formulaCode: 'F-P-2', nextVersion: 3, takes: 'yes' }], [])('P-2 · Second'), { code: 'F-P-2' });
});

test('with the Vault not answering there is no sheet, and the sentence names no address', async () => {
  await assert.rejects(setupOver([], [], true).svc.recipeSheet(), (e: Error) => { assert.equal(e.message, 'The Vault did not answer, so the next version of each formula is not known. Try again in a minute.'); return true; });
});

test('who may have the key to the mask: permissions that already exist, all of them needed, and no floor role holds them', () => {
  const needs = (c: object, m: string) => Reflect.getMetadata(META_PERMISSIONS, (c as Record<string, object>)[m]!) as string[];
  const list = needs(FloorController.prototype, 'codeList'), sheet = needs(FormulaSetupController.prototype, 'recipeSheet');
  assert.deepEqual(list, ['masterdata:floor_code:write', 'masterdata:material:reveal']);
  assert.deepEqual(sheet, ['packaging:product_formula_link:read', ...list]);
  for (const p of sheet) assert.ok([...RA_PERMISSIONS, ...CAPABILITY_PERMISSIONS].includes(p), p);
  const holders = (perms: string[]) => ROLES.filter((r) => perms.every((p) => r.select(p))).map((r) => r.code).sort();
  assert.deepEqual(holders(list), ['owner', 'procurement']);
  assert.deepEqual(holders(sheet), ['owner']);
});

test('Factory: the buttons, each a download through the console\'s own channel', () => {
  const mat = read('web/ws-imports.js'), setup = read('web/ws-formula-setup.js');
  assert.match(mat, /if \(mine\.indexOf\('ingredients'\) >= 0\) \{[\s\S]*Download codes and colours[\s\S]*api\('\/v1\/floor\/code-list'\)\.then\(RaImportPanel\.save\)/);
  assert.match(setup, /can\('masterdata:floor_code:write'\) && can\('masterdata:material:reveal'\)\s*\? '[^\n]*Download the recipe sheet/);
  assert.match(setup, /tunnel\('\/v1\/formula-setup\/recipe-sheet'\)/);
  for (const p of ['web/import-panel.js', 'web-vault/import-panel.js']) assert.match(read(p), /open: open, save: save/);
});

/** The Vault console's own button code, run over a stub page. */
async function vaultButton(kinds: (() => Promise<unknown>)) {
  const js = read('web-vault/vault.js');
  const src = js.slice(js.indexOf('  var importWanted = false;'), js.indexOf('  async function screenFormulas()'));
  const page = { view: 'formulas', hash: '', scrolled: 0, card: null as null | object };
  const make = new Function('h', 'api', 'pageItems', 'currentRoute', 'location', 'document', `${src}; return { button: importButton, show: showImport, wanted: function () { return importWanted; } };`);
  const ui = make((_t: string, a: Record<string, unknown>, c: string[]) => ({ ...a, text: c.join(''), style: { display: 'none' } }), (p: string) => { assert.equal(p, '/v1/imports/kinds'); return kinds(); },
    (x: { items?: unknown[] } | unknown[]) => (Array.isArray(x) ? x : x.items ?? []), () => ({ view: page.view }), { set hash(v: string) { page.hash = v; } }, { querySelector: () => page.card });
  const b = ui.button(); await new Promise((r) => setImmediate(r));
  return { b, ui, page };
}
test('Vault: "Import from a sheet" is drawn only when the Vault lists recipes for this person, and leads to the one import card', async () => {
  for (const no of [async () => [], async () => { throw new Error('403'); }]) assert.equal((await vaultButton(no)).b.style.display, 'none');
  const { b, ui, page } = await vaultButton(async () => [{ kind: 'formulas' }]);
  assert.equal(b.text, 'Import from a sheet'); assert.equal(b.style.display, '');
  b.onclick(); assert.equal(page.hash, '#/recipes'); assert.equal(ui.wanted(), true);
  page.card = { scrollIntoView: () => { page.scrolled += 1; } }; ui.show();
  assert.equal(page.scrolled, 1); assert.equal(ui.wanted(), false, 'the next visit to the screen does not jump');
  const js = read('web-vault/vault.js');
  assert.equal((js.match(/importButton\(\)/g) ?? []).length, 3, 'the function, the Formulas header and the Recipes needed header');
  assert.ok(js.indexOf('RaImportPanel.card(') < js.indexOf('content.appendChild(recipeUploadCard())'), 'the sheet comes before the pasted CSV');
});
