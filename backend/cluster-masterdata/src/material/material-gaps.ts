/**
 * MAP-RP-4: what a material still lacks before it can go into a batch.
 *
 *   cas      its CAS number. A blend, a base or a packing item has none, and a person says so by
 *            typing NONE: an empty cell is "nobody has said", which is not the same thing. A material
 *            with a dilution on file is answered by what it is a dilution of.
 *   density  only when it is kept by volume (l, ml): its recipe share is a weight, so litres of it
 *            cannot be weighed out without one.
 *
 * A new material that lacks one is SAVED, with status UNFINISHED, and a batch is refused while a line
 * of its recipe is unfinished. It becomes ACTIVE by itself when the last fact is entered. Materials on
 * file before this rule keep the status they had: nothing here re-judges them.
 */
export const UNFINISHED = 'UNFINISHED';
export type MaterialGap = 'cas' | 'density';
export const GAP_WORDS: Readonly<Record<MaterialGap, string>> = {
  cas: 'its CAS number (or NONE for a blend or a packing item)',
  density: 'its density (it is kept in litres, and a recipe is weighed)',
};
/** What a person types when a material has no CAS number. */
export const NO_CAS = 'NONE';
export const isNoCas = (v: string | null | undefined): boolean => String(v ?? '').trim().toUpperCase() === NO_CAS;

/** The gaps of `masterdata.material m`, as a text array, in SQL (no parameters). */
export const MATERIAL_GAPS_SQL = `array_remove(array[
  case when coalesce(btrim(m.cas_number), '') = ''
        and not exists (select 1 from masterdata.material_dilution gd where gd.dilution_material_id = m.material_id) then 'cas' end,
  case when m.density is null
        and exists (select 1 from platform.uom_master gu where gu.uom_id = m.uom_id
                     and lower(btrim(gu.uom_code)) in ('l', 'lt', 'ltr', 'ltrs', 'litre', 'litres', 'liter', 'liters', 'ml', 'millilitre', 'millilitres', 'milliliter', 'milliliters')) then 'density' end
]::text[], null)`;

/** Settle one material's status after a write; the material's id follows. */
export const FINISH_MATERIAL_SQL = `update masterdata.material m set status = 'ACTIVE' where m.status = '${UNFINISHED}' and cardinality(${MATERIAL_GAPS_SQL}) = 0 and m.material_id = `;
export const UNFINISH_MATERIAL_SQL = `update masterdata.material m set status = '${UNFINISHED}' where m.status = 'ACTIVE' and cardinality(${MATERIAL_GAPS_SQL}) > 0 and m.material_id = `;

/** "its CAS number … and its density …" */
export const gapWords = (gaps: readonly string[]): string => gaps.map((g) => GAP_WORDS[g as MaterialGap] ?? g).join(' and ');
