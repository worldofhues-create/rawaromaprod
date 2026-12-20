/* RAC-CODES-2: the product and variant code grammar.
 *
 *   product  RAW FF / NNNN                    RAW 27 / 1150
 *   variant  RAW FF / NNNN / PACK / GRADE     RAW 27 / 1150 / 1K / ALIKE
 *   formula  RAW FF / NNNN / GRADE / F{n}     RAW 27 / 1150 / ALIKE / F3
 *
 * RAW-NAME (owner, 20 Dec 2026: "replace all instances of RAC with RAW ... even
 * in product naming architecture, product code"): the prefix is RAW. A code
 * written with the old prefix RAC (a label already printed, a QR on a pack
 * already shipped, a code a buyer saved) is the SAME code: every parser here
 * reads both, `currentCode` gives the RAW form a surface prints, and
 * `legacyCode` the RAC twin search keeps for ever (RB-NAMING: "RAC stays a
 * search alias for ever"). Nothing here rewrites a stored code.
 *
 * Source of truth: docs/design-brief/data/rac/RAC_CODE_RULES.md. The codes are
 * the owner's and final; nothing here MINTS one. This file parses, formats,
 * and normalises, so that every surface (storefront, consoles, RawProd) agrees
 * on what "the same code" means.
 *
 * Pure: no I/O, no clock, no randomness.
 */

export type RacGrade = "RESEMBLE" | "ALIKE" | "CLOSE" | "MATERIAL";

export interface RacGradeInfo {
  readonly grade: RacGrade;
  readonly pct: number | null;
  /* Old words. Consoles and policy pages only; never on the storefront. Each
     stays a search alias forever. */
  readonly old: readonly string[];
  readonly letter: string;
}

export const RAC_GRADES: readonly RacGradeInfo[] = [
  { grade: "RESEMBLE", pct: 90, old: ["INSPIRED", "INTERPRETATION", "INT"], letter: "R" },
  { grade: "ALIKE", pct: 95, old: ["IDENTICAL", "REFERENCE", "REF"], letter: "A" },
  { grade: "CLOSE", pct: 99, old: ["KLONE", "CLONE", "FIDELITY", "FID"], letter: "C" },
  { grade: "MATERIAL", pct: null, old: [], letter: "M" },
];

export const gradeInfo = (g: string): RacGradeInfo | undefined => RAC_GRADES.find((x) => x.grade === g);

/* "ALIKE 95%". MATERIAL is ungraded, so it prints the word alone. */
export function gradeLabel(g: string): string {
  const i = gradeInfo(g);
  if (!i) return "";
  return i.pct === null ? i.grade : `${i.grade} ${i.pct}%`;
}

/* Strip spaces, slashes, dots, middle dots and hyphens; upper-case. The same
   rule as the database's rac_normalise() (0495), extended with the middle dot
   so the old display form `RAC / 40 · 01437` equals `RAC40-01437`. */
export const normaliseCode = (s: unknown): string =>
  String(s ?? "").replace(/[\s/.\-·_]+/g, "").toUpperCase();

/* RAW-NAME: the prefix every new code carries, and the one it replaced. */
export const CODE_PREFIX = "RAW";
export const LEGACY_CODE_PREFIX = "RAC";

const PRODUCT_RE = /^(RA[CW]) (\d{2}) \/ (\d{4})$/;
const VARIANT_RE = /^(RA[CW]) (\d{2}) \/ (\d{4}) \/ ([A-Z0-9]+) \/ (RESEMBLE|ALIKE|CLOSE|MATERIAL)$/;
const FORMULA_RE = /^(RA[CW]) (\d{2}) \/ (\d{4}) \/ (RESEMBLE|ALIKE|CLOSE) \/ F([1-9]\d*)$/;
/* A product, variant or formula code in either prefix: `RAC 27 / 1150 ...` or `RAW 27 / 1150 ...`. */
const ANY_CODE_RE = /^RA[CW] (\d{2} \/ \d{4}(?: \/ [A-Z0-9]+){0,2})$/;

/* RAW-NAME: the form a surface prints. `RAC 27 / 1150` -> `RAW 27 / 1150`; a code already RAW, and anything
   that is not a code of this grammar (an old primary code `RAC40-01437`, a lot, a SKU), is returned as given. */
export function currentCode(s: string): string {
  const t = String(s ?? "").trim();
  const m = ANY_CODE_RE.exec(t);
  return m ? `${CODE_PREFIX} ${m[1]}` : String(s ?? "");
}

/* RAW-NAME: the old twin of a code, `RAW 27 / 1150` -> `RAC 27 / 1150`, so search and lookups keep finding a
   code written the old way. Null for anything that is not a code of this grammar. */
export function legacyCode(s: string): string | null {
  const m = ANY_CODE_RE.exec(String(s ?? "").trim());
  return m ? `${LEGACY_CODE_PREFIX} ${m[1]}` : null;
}

/* Two spellings of one code are the same code: prefix (RAC or RAW), spacing and separators aside, so the scan
   form `RAC-27-1150` equals `raw 27/1150`. */
const prefixFree = (s: unknown): string => normaliseCode(s).replace(/^RAW/, "RAC");
export const sameCode = (a: unknown, b: unknown): boolean => {
  const x = prefixFree(a), y = prefixFree(b);
  return x !== "" && x === y;
};

export interface ParsedRacCode {
  readonly family: string;
  readonly number: string;
  readonly product: string;
  readonly pack?: string;
  readonly grade?: RacGrade;
  readonly version?: number;
}

export function parseRacCode(s: string): ParsedRacCode | null {
  const t = String(s ?? "").trim();
  /* `product` keeps the prefix the code was written with, so a stored RAC code still finds its own product row;
     `currentCode` gives the printed form. */
  let m = PRODUCT_RE.exec(t);
  if (m) return { family: m[2]!, number: m[3]!, product: t };
  m = VARIANT_RE.exec(t);
  if (m) return { family: m[2]!, number: m[3]!, product: `${m[1]} ${m[2]} / ${m[3]}`, pack: m[4]!, grade: m[5] as RacGrade };
  m = FORMULA_RE.exec(t);
  if (m) return { family: m[2]!, number: m[3]!, product: `${m[1]} ${m[2]} / ${m[3]}`, grade: m[4] as RacGrade, version: Number(m[5]) };
  return null;
}

export const isRacProductCode = (s: string): boolean => PRODUCT_RE.test(String(s ?? "").trim());
export const isRacVariantCode = (s: string): boolean => VARIANT_RE.test(String(s ?? "").trim());

/* The formula id: product code + grade + F{version}. MATERIAL has no formula. */
export function formulaId(productCode: string, grade: RacGrade, version: number): string | null {
  if (!isRacProductCode(productCode) || grade === "MATERIAL" || !Number.isSafeInteger(version) || version < 1) return null;
  return `${productCode} / ${grade} / F${version}`;
}

/* Barcode / QR payload. RawProd's label code must match
   /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/ (web/label-render.js OPAQUE_RE), which a
   space or a slash fails. `RAW 27 / 1150 / 1K / ALIKE` -> `RAW-27-1150-1K-ALIKE` (an old
   `RAC-...` payload on a shipped pack still parses: `currentCode` and search read both prefixes). */
export function scanCode(code: string): string {
  return String(code ?? "").split("/").map((x) => x.trim().replace(/\s+/g, "-")).filter(Boolean).join("-");
}
