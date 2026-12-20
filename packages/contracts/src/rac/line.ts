/* RAC-CODES-3: the product line, the same five lines on every surface.
 *
 *   RAW Vanilla Amber                                   (name.ts displayName)
 *   Reference fragrance: Maison X Noir Epices           (approved and cleared only)
 *   Amber                                               (accords, up to 3)
 *   RAW 27 / 1150
 *   ALIKE 95%
 *
 * NAMING-1 (LD-103): the name and the reference line both come from
 * `displayName` in name.ts and nowhere else. Line two needs the owner's
 * approved keyword on file AND a clearance in force for the market
 * (rac_reference_clearance, 0500). `referenceCleared` absent means not
 * cleared -- fail closed. Where line two does not print, a product whose
 * export reference IS "RAW Original" says so; every other product omits the
 * line. On a pack or label (`surface: "label"`) it never appears: 0500 has one
 * scope, 'digital'.
 *
 * LEGACY KEYS. Old RAC code, Shopify SKU and old grade words are returned
 * only for `surface: "console"`. The storefront and labels never get them,
 * so a renderer cannot print what it was never handed.
 */
import { gradeLabel, gradeInfo, type RacGrade } from "./code.ts";
import type { RacSearchProduct } from "./search.ts";
import { displayName, lineThreeAccords, type RacScentComparison } from "./name.ts";

export type RacSurface = "storefront" | "console" | "label";

export interface RacProductLine {
  readonly name: string;
  /* "Reference fragrance: Creed Aventus" (approved and cleared),
     "RAW Original", or null (omitted). */
  readonly reference: string | null;
  /* Present exactly when `reference` is an approved line two. */
  readonly nonAffiliation: string | null;
  /* accords (at most 3) · product code · grade, from displayName; null on a label. */
  readonly line3: string | null;
  /* I3, from displayName: "Fragrance oil"; one sentence from the two elements of the name (null on a label, or
     where the register name stands); the scent comparison with its statement (digital, approved and cleared only). */
  readonly typeLine: string | null;
  readonly description: string | null;
  readonly comparison: RacScentComparison | null;
  readonly accords: readonly string[];
  readonly code: string;
  readonly variantCode: string | null;
  readonly grade: string | null;
  readonly legacy?: {
    readonly oldCode: string | null;
    readonly oldPrimary: string | null;
    readonly shopifyHandle: string | null;
    readonly shopifySku: string | null;
    readonly oldRacSku: string | null;
    readonly oldGrade: string | null;
  };
}

export const RAW_ORIGINAL = "RAW Original";
/* Materials (and other non-oil categories) carry no reference at all. */
const REFERENCE_CATEGORIES = new Set(["Oil", "RAW Original", "Attar", "Application oil"]);

export interface RacLineOptions {
  readonly surface: RacSurface;
  readonly referenceCleared?: boolean;
  /* Line-one keys two live products share (name.ts `nameClashes`). */
  readonly clashes?: ReadonlySet<string>;
  /* A variant code; defaults to the product's default (largest pack). */
  readonly variant?: string;
  /* A grade to show when no variant is named (e.g. the grade a search asked for). */
  readonly grade?: RacGrade;
}

type LineProduct = RacSearchProduct & {
  readonly default_variant?: string | null;
  readonly variants?: readonly (NonNullable<RacSearchProduct["variants"]>[number] & { readonly default?: boolean })[];
};

export function racProductLine(p: LineProduct, opts: RacLineOptions): RacProductLine {
  const variants = p.variants ?? [];
  const v = (opts.variant ? variants.find((x) => x.code === opts.variant) : undefined)
    ?? (opts.grade ? variants.find((x) => x.grade === opts.grade && x.pack === variants.find((y) => y.code === p.default_variant)?.pack) ?? variants.find((x) => x.grade === opts.grade) : undefined)
    ?? variants.find((x) => x.code === p.default_variant)
    ?? variants.find((x) => x.default)
    ?? variants[0];

  const shown = displayName({ ...p, cleared: opts.referenceCleared === true }, {
    surface: opts.surface, ...(opts.clashes ? { clashes: opts.clashes } : {}), grade: v?.grade ?? opts.grade ?? null,
  });
  let reference: string | null = shown.line2;
  const ref = (p.reference_fragrance ?? "").trim();
  if (!reference && opts.surface !== "label" && REFERENCE_CATEGORIES.has(p.category) && ref === RAW_ORIGINAL) reference = RAW_ORIGINAL;

  const accords = lineThreeAccords(p); /* NAMING-3: the one list, name.ts */
  const grade = v ? gradeLabel(v.grade) || null : opts.grade ? gradeLabel(opts.grade) : null;
  const line: RacProductLine = {
    name: shown.line1,
    reference,
    nonAffiliation: shown.nonAffiliation,
    line3: shown.line3,
    typeLine: shown.typeLine,
    description: shown.description,
    comparison: shown.comparison,
    accords,
    code: p.code,
    variantCode: v?.code ?? null,
    grade,
  };
  if (opts.surface !== "console") return line;
  return {
    ...line,
    legacy: {
      oldCode: p.old_rac_code ?? null,
      oldPrimary: p.old_primary ?? null,
      shopifyHandle: p.shopify_handle ?? null,
      shopifySku: v?.shopify_sku ?? null,
      oldRacSku: v?.old_rac_sku ?? null,
      oldGrade: v?.old_grade ?? (v ? gradeInfo(v.grade)?.old[0] ?? null : null),
    },
  };
}

/* schema.org Product. brand = RAW, always (RAW-NAME, owner 20 Dec 2026: the storefront's short name; it was RAC); the benchmark house is never a
   brand. `sku` = variant code, `mpn` = product code. No offers here: prices
   come from the server's quote, never from this file. */
export function racStructuredData(p: LineProduct, opts: { referenceCleared?: boolean; variant?: string; clashes?: ReadonlySet<string> } = {}): Record<string, unknown> {
  const line = racProductLine(p, { surface: "storefront", ...opts });
  /* The old name reaches structured data only as line two, so only where it is
     approved and cleared, and then always with the non-affiliation line. */
  const description = [line.description, line.reference, line.accords.join(" "), line.grade, line.nonAffiliation].filter(Boolean).join(" · ");
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: line.name,
    brand: { "@type": "Brand", name: "RAW" },
    mpn: line.code,
    ...(line.variantCode ? { sku: line.variantCode } : {}),
    category: p.category,
    ...(description ? { description } : {}),
  };
}
