/**
 * VAULT-SHEET — the recipe workbook a formulator downloads, and how its cells are read back (owner,
 * 29 Dec 2026: "a sheet with prefilled product (masked and color coded) and drop down based in formula
 * ... otherwise how is it going to map with final goods?").
 *
 *   Recipe        the sheet that is uploaded. Product and Ingredient are chosen from lists.
 *   Products      one row for each final product: its formula, the version the Vault would seal next and
 *                 whether it can take a recipe now. This is the map from a recipe to finished goods.
 *   Ingredients   one row for each ingredient on file.
 *   Instructions  read past by the importer, as in every template.
 *
 * PURE: it is handed two lists and returns sheets. NO RECIPE LINE CAN REACH IT. Neither type below has a
 * field for one, and the caller (formula-import.kind.ts) reads product links, version numbers and the
 * ingredient list, never formula.formula_ingredients.
 *
 * FLOOR CODES. A floor code (YELLOW-0417, masterdata.floor_code) is the masking code the kiosk shows a
 * worker for a pick, with its family's colour. The Vault box does not hold them:
 * facts-bridge/material-catalogue.ts keeps them on the factory on purpose, and three tests guard it. So
 * the FACTORY builds this same workbook with them (backend/api/src/formula-setup recipeSheet: products,
 * formula codes and version numbers are all it needs, and it has those), the person carries the file to
 * the Vault, and the Vault reads each ingredient by the name and material code in its label. `floor` has
 * three states and the sheet never confuses them: undefined (this box does not hold floor codes: the
 * sheet says where they are), null (held, and this ingredient has none yet), or the code with its colour.
 *
 * SHOP PRODUCTS. The shop's catalogue files every one of its products as a material too, about 4,000 of
 * them, and a recipe may use one (a base). They are listed after the ingredients and marked, never dropped.
 */
import type { WorkbookFill, WorkbookSheet } from '@core/backend-kernel';
import { materialMatchKey } from '@ra/cluster-masterdata';
import { sameTarget, targetKey } from '../setup/recipe-target.js';

export interface SheetProduct {
  readonly productCode: string;
  readonly productName: string | null;
  readonly formulaCode: string;
  /** The version number the Vault would seal a recipe into. */
  readonly nextVersion: number;
  readonly takes: 'yes' | 'waiting' | 'sealed_draft';
}
export interface SheetFloorCode { readonly code: string; readonly family: string; readonly colourName: string; readonly colourHex: string }
export interface SheetIngredient {
  readonly materialCode: string | null;
  readonly materialName: string | null;
  readonly unit?: string | null;
  readonly floor?: SheetFloorCode | null;
  /** The shop's catalogue put it on file: a product we sell, which a recipe may use as a base. */
  readonly shopProduct?: boolean;
}

export const RECIPE_SHEET = 'Recipe', PRODUCTS_SHEET = 'Products', INGREDIENTS_SHEET = 'Ingredients';
/** Rows of the Recipe sheet that carry the lists. */
export const RECIPE_SHEET_ROWS = 500;
export const NO_FLOOR_CODE = 'no floor code yet';
export const SHOP_PRODUCT = 'Shop product';
const TAKES: Record<SheetProduct['takes'], string> = {
  yes: 'Yes',
  waiting: 'No. A version is waiting for a decision.',
  sealed_draft: 'No. The draft already has sealed lines. Start a new version first.',
};

/* A list shows about 255 characters of a choice. The code keeps a label unique, so only the name is cut. */
const short = (s: string | null) => { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > 120 ? `${t.slice(0, 119)}…` : t; };
/** The formula drafted for a product is F-<product code>; any other was linked by hand. */
const ownFormula = (p: Pick<SheetProduct, 'productCode' | 'formulaCode'>) => sameTarget(p.formulaCode.replace(/^F-/i, ''), p.productCode.trim());
/** `<product code> · <product name>`. A product linked by hand to another formula carries that formula's
 *  code too: the link is the factory's, and the Vault would otherwise read the product's first formula. */
export const productLabel = (p: Pick<SheetProduct, 'productCode' | 'productName' | 'formulaCode'>): string =>
  [p.productCode.trim(), short(p.productName)].filter(Boolean).join(' · ') + (ownFormula(p) ? '' : ` (${p.formulaCode.trim()})`);
/** The part of an ingredient's label that says which material it is, on either box. */
const plainLabel = (m: SheetIngredient): string => `${short(m.materialName)} (${(m.materialCode ?? '').trim()})`.trim();
/** `<floor code> · <name> (<material code>)`; with no floor code the front is left out, or says Shop product. */
export const ingredientLabel = (m: SheetIngredient): string => `${m.floor ? `${m.floor.code} · ` : m.shopProduct ? `${SHOP_PRODUCT} · ` : ''}${plainLabel(m)}`;

/** An ingredient the seal can be given: it is sealed by its material code, so it needs one. */
const usable = (m: SheetIngredient) => !!m.materialCode?.trim();
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The workbook. The Recipe sheet comes first: it is the one read back. */
export function recipeSheets(products: readonly SheetProduct[], materials: readonly SheetIngredient[]): WorkbookSheet[] {
  const goods = [...products].sort((a, b) => byText(a.productCode, b.productCode));
  const coded = materials.some((m) => m.floor !== undefined);
  // Coded ingredients first, in code order; then those with no floor code; then the shop's products.
  const ingredients = materials.filter(usable).sort((a, b) =>
    Number(!a.floor) - Number(!b.floor) || (a.floor ? 0 : Number(!!a.shopProduct) - Number(!!b.shopProduct)) || byText(a.floor?.code ?? '', b.floor?.code ?? '') || byText(a.materialCode!, b.materialCode!));
  const fills: WorkbookFill[] = coded ? ingredients.flatMap((m, i) => (m.floor ? [{ row: i + 1, col: 1, hex: m.floor.colourHex }] : [])) : [];
  const shop = ingredients.some((m) => m.shopProduct);

  return [
    {
      name: RECIPE_SHEET,
      rows: [['Product', 'Version', 'Line number', 'Ingredient', 'Parts by weight']],
      lists: [
        { col: 0, rows: RECIPE_SHEET_ROWS, from: { sheet: PRODUCTS_SHEET, col: 0, count: goods.length }, title: 'Product', prompt: 'Choose the final product this recipe makes. The Products sheet shows its next version.' },
        { col: 3, rows: RECIPE_SHEET_ROWS, from: { sheet: INGREDIENTS_SHEET, col: 0, count: ingredients.length }, title: 'Ingredient', prompt: 'Choose the ingredient for this line. Use one line for each ingredient.' },
      ],
    },
    {
      name: PRODUCTS_SHEET,
      rows: [
        ['Choose this in the Recipe sheet', 'Product code', 'Product name', 'Formula code', 'Next version', 'Can it take a recipe now?'],
        ...(goods.length
          ? goods.map((p) => [productLabel(p), p.productCode, p.productName ?? '', p.formulaCode, String(p.nextVersion), TAKES[p.takes]])
          : [['No product has a formula yet. On the factory, open Formula setup and draft the formulas, then download this file again.']]),
      ],
    },
    {
      name: INGREDIENTS_SHEET,
      rows: [
        ['Choose this in the Recipe sheet', ...(coded ? ['Floor code', 'Colour', 'Family'] : []), 'Material code', 'Name', ...(coded ? ['Unit'] : []), ...(shop ? ['Kind'] : [])],
        ...(ingredients.length
          ? ingredients.map((m) => [ingredientLabel(m), ...(coded ? [m.floor?.code ?? NO_FLOOR_CODE, m.floor?.colourName ?? '', m.floor?.family ?? ''] : []), m.materialCode!, m.materialName ?? '', ...(coded ? [m.unit ?? ''] : []), ...(shop ? [m.shopProduct ? SHOP_PRODUCT : 'Ingredient'] : [])])
          : [['No ingredient is on file yet. On the factory, open Materials and add the ingredients, then download this file again.']]),
      ],
      fills,
    },
    { name: 'Instructions', rows: instructions(coded, shop) },
  ];
}

function instructions(coded: boolean, shop: boolean): string[][] {
  const lines = [
    'Fill in the Recipe sheet: one row for each line of a recipe. Do not change the column names.',
    'Product: choose the final product from the list. The Products sheet shows which formula it belongs to.',
    'Version: write the Next version shown for that product in the Products sheet.',
    'Line number: 1, 2, 3 and so on, in the order of the recipe.',
    'Ingredient: choose it from the list. Each ingredient goes on one line only.',
    'Parts by weight: grams of a trial batch, or percent. The lines of one version must add up to 100 or 1,000 (or another power of ten).',
    'Upload one version of a product at a time. All its rows are accepted or refused together.',
    'Upload the file, read the preview, then import. Nothing is written until you press Import.',
    'An accepted version is sealed under your name and sent for review. A second person approves it; you cannot approve your own upload.',
    'Once it is filled in, this file is a recipe. Keep it as carefully as the recipe. Its lines are read on the Vault only and are not kept with the import.',
    'The lists are as they were when you downloaded this file. If a product or an ingredient is missing, download it again.',
    ...(shop ? ['Shop products come after the ingredients in the list. Choose one only when the recipe uses that finished oil as a base.'] : []),
    ...(coded
      ? ['An ingredient marked "no floor code yet" can be in a recipe, but the factory cannot start the batch until it has a code. On the factory, open Floor codes and put it in a family.', 'Upload this file in the Vault: Recipes needed, Import from a sheet.']
      : ['Floor codes and colours are not in this file, because the Vault does not hold them. For the same sheet with codes and colours, on the factory open Formula setup and press Download the recipe sheet.']),
  ];
  return [['Recipes: how to fill in this file'], [], ...lines.map((l, i) => [`${i + 1}. ${l}`])];
}

/* ── reading a cell back ──────────────────────────────────────────────────────────────────── */

/** One record's code, or why there is not one. */
export type Resolved = { readonly code: string } | 'none' | 'many';
const only = (codes: ReadonlySet<string>): Resolved => (codes.size === 0 ? 'none' : codes.size > 1 ? 'many' : { code: [...codes][0]! });

const labelCodes = (text: string): { product: string; formula: string | null } | null => {
  const at = text.indexOf(' · ');
  return at > 0 ? { product: text.slice(0, at).trim(), formula: / \(([^()]+)\)\s*$/.exec(text)?.[1]?.trim() ?? null } : null;
};
/** Every code a Product cell may be naming: what to look the Vault's formulas up by. */
export const codesInProductCell = (text: string): string[] => {
  const l = labelCodes(text);
  return l ? [text, l.product, ...(l.formula ? [l.formula] : [])] : [text];
};

/**
 * The formula a Product cell names: the label from the list, a product code, or a formula code.
 * `heldFormulaCodes` are the Vault's own formula codes that the cell may be (a formula need not be
 * linked to a product). The label is asked first and alone: it is the unambiguous one. A bare code that
 * is one formula's code and another formula's product is "many", never a guess.
 *
 * A label from the factory's sheet may name what the Vault spells differently (a product renamed since
 * its formula was drafted), so a label is also read by the codes in it: the formula code it ends with,
 * else the product code it starts with.
 */
export function productResolver(products: readonly SheetProduct[], heldFormulaCodes: readonly string[]): (text: string) => Resolved {
  const index = (rows: readonly (readonly [string, string])[]) => {
    const m = new Map<string, Set<string>>();
    for (const [k, code] of rows) m.set(k, (m.get(k) ?? new Set()).add(code));
    return (k: string) => m.get(k) ?? new Set<string>();
  };
  const byLabel = index(products.map((p) => [materialMatchKey(productLabel(p)), p.formulaCode]));
  const byProduct = index(products.map((p) => [targetKey(p.productCode), p.formulaCode])); // RAC and RAW spellings are one
  const byFormula = index(heldFormulaCodes.map((c) => [targetKey(c), c]));
  return (text) => {
    const key = materialMatchKey(text);
    if (!key) return 'none';
    const labelled = byLabel(key);
    if (labelled.size) return only(labelled);
    const label = labelCodes(text);
    if (label) {
      const linked = label.formula ? byFormula(targetKey(label.formula)) : new Set<string>();
      return only(linked.size ? linked : byProduct(targetKey(label.product)));
    }
    const hits = new Map<string, string>(); // one entry per formula
    for (const c of byProduct(targetKey(text))) hits.set(targetKey(c), c);
    // The formula's own code, as the person wrote it.
    if (byFormula(targetKey(text)).size) hits.set(targetKey(text), text);
    return only(new Set(hits.values()));
  };
}

/* What the factory's sheet puts before a name: a floor code, or the shop mark. */
const FRONT = /^(?:([A-Z]+-\d{4,})|shop product) · /i;

/**
 * The material code an Ingredient cell names, by the label, the floor code or the material code. The
 * floor code in front of a label is the factory's; a box that holds no floor codes reads past it, and the
 * name and material code after it must both still agree. A box that holds them checks it.
 */
export function ingredientResolver(materials: readonly SheetIngredient[]): (text: string) => Resolved {
  const index = new Map<string, Set<string>>();
  const add = (key: string, code: string) => { const k = materialMatchKey(key); if (k) index.set(k, (index.get(k) ?? new Set()).add(code)); };
  for (const m of materials.filter(usable)) {
    const code = m.materialCode!.trim();
    add(plainLabel(m), code); add(code, code);
    if (m.floor) add(m.floor.code, code);
  }
  const at = (key: string) => index.get(materialMatchKey(key)) ?? new Set<string>();
  return (text) => {
    const whole = at(text), front = FRONT.exec(text.trim());
    if (whole.size || !front) return only(whole);
    const found = at(text.trim().slice(front[0].length)), owner = front[1] ? at(front[1]) : found;
    return found.size && owner.size && ![...owner].some((c) => found.has(c)) ? 'many' : only(found);
  };
}
