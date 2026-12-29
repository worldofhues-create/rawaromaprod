/**
 * VAULT-SHEET — the list of floor codes and colours, as a workbook (owner, 29 Dec 2026: "give me the
 * list of color codes and masking codes for ingredients too that should also be auto filled").
 *
 * READ ONLY. The system issues a floor code when an ingredient is filed under a family; nobody types
 * one. So this is its own download and not columns added to the ingredients template: uploaded there,
 * its "Floor code" and "Colour" columns are not that sheet's and are read past.
 *
 * The code stands for the ingredient on the floor, so this list is the key to the mask. The route gives
 * it only to a person who may already file codes AND see real materials (floor.controller.ts).
 *
 * TWO CODES, ONE MASK. The kiosk shows masterdata.floor_code (YELLOW-0417), and a batch cannot go to the
 * floor while a material has none. masterdata.rm_alias of type FLOOR (RM-7K2Q9D), which the shop's
 * catalogue gives each of its products, is not on any kiosk screen and is not listed here.
 */
import type { WorkbookSheet } from '@core/backend-kernel';

/** The floor code as printed: YELLOW-0417. */
export function codeText(colourName: string, n: number): string {
  return `${colourName.toUpperCase().replace(/[^A-Z]/g, '')}-${String(n).padStart(4, '0')}`;
}

export interface CodeListRow {
  materialCode: string | null; materialName: string | null; unit: string | null; status: string | null;
  shopProduct: boolean;
  familyName: string | null; colourName: string | null; colourHex: string | null; number: number | null;
}
export interface FamilyRow { familyName: string; colourName: string; colourHex: string; initial: string; codes: number }

export const codeOf = (r: Pick<CodeListRow, 'colourName' | 'number'>) => (r.colourName && r.number !== null ? codeText(r.colourName, r.number) : null);
export const NO_CODE_YET = 'no floor code yet';

export function codeListSheets(rows: readonly CodeListRow[], families: readonly FamilyRow[]): WorkbookSheet[] {
  const all = rows.map((r) => ({ ...r, code: codeOf(r) }))
    .sort((a, b) => Number(!a.code) - Number(!b.code) || (a.code ? 0 : Number(a.shopProduct) - Number(b.shopProduct)) || (a.code ?? '').localeCompare(b.code ?? '') || (a.materialCode ?? '').localeCompare(b.materialCode ?? ''));
  const table = [...families].sort((a, b) => a.familyName.localeCompare(b.familyName));
  return [
    {
      name: 'Ingredients',
      rows: [['Floor code', 'Colour', 'Family', 'Material code', 'Name', 'Unit', 'Kind', 'Status'],
        ...all.map((r) => [r.code ?? NO_CODE_YET, r.code ? r.colourName! : '', r.code ? r.familyName ?? '' : '', r.materialCode ?? '', r.materialName ?? '', r.unit ?? '', r.shopProduct ? 'Shop product' : 'Ingredient',
          (r.status ?? '').toUpperCase() === 'UNFINISHED' ? 'Unfinished' : (r.status ?? 'ACTIVE').toUpperCase() === 'ACTIVE' ? 'In use' : 'Not in use'])],
      fills: all.flatMap((r, i) => (r.code && r.colourHex ? [{ row: i + 1, col: 0, hex: r.colourHex }] : [])),
    },
    {
      name: 'Colours',
      rows: [['Colour', 'Family', 'Letter on the label', 'Colour value', 'Ingredients with a code'],
        ...table.map((f) => [f.colourName, f.familyName, f.initial, f.colourHex, String(f.codes)])],
      fills: table.map((f, i) => ({ row: i + 1, col: 0, hex: f.colourHex })),
    },
  ];
}
