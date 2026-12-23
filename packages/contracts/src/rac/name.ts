/* NAMING-1, NAMING-3, I3 (LD-103, LD-187, LD-188; owner 7 Dec 2026): THE NAME A CUSTOMER OR USER SEES, FROM ONE FUNCTION.
 *
 *   line one   RAW Smoke & Pineapple                      "RAW" + the character + "&" + the opening
 *   type       Fragrance oil                              from the category (`typeLine`)
 *   describe   Pineapple with a smoky finish.             from the same two elements, nothing else
 *   line two   Reference fragrance: Creed Aventus         digital surfaces only, approved + cleared
 *   compare    If you know Creed Aventus, the familiar elements here are pineapple and smoke.
 *   footnote   Research-led Aroma Works is not affiliated with or endorsed by <house>; ...
 *   line three Amber · Spicy · RAW 27 / 1156 · ALIKE 90%    accords (at most 3) · code · grade
 *
 * Every surface -- storefront, consoles, invoices, the digital copy of a label,
 * messages -- takes its product name from `displayName`. A surface that builds
 * a name itself is the defect this file exists to remove (N-PREFIX: the
 * `'RAC ' + name` prefix used to be written out in two places, and after that
 * in five more; test/naming-one-function.test.ts fails if it comes back).
 *
 * THE RULE (I3, the owner, 7 Dec 2026: "instead of RAW it will be RAC", his
 * example "RAC Smoke & Pineapple / Fragrance oil / Bright pineapple with a
 * smoky finish", "you need to do this for all products"). Supersedes R1
 * ("RAC + first base note + type", 14 Nov). Two elements, both ON RECORD for
 * the product, never guessed:
 *   the CHARACTER  an accord on record that names a material (smoky -> Smoke,
 *                  leather, oud, tobacco ...; `ACCORD_ELEMENT`), else the first
 *                  base note, else the first heart note, else a top note;
 *   the OPENING    the first top note, else heart, else base, that is not the
 *                  character (nor contains it, nor is contained by it).
 * His example takes pineapple from the top and smoke from the character. A
 * family word (Fresh, Amber, Woody, Floral ...) is a classification, not an
 * element, and never names a product. A note with no source is not on file.
 *
 * ONLY FRAGRANCE OILS ARE NAMED THIS WAY (`NAMED_CATEGORIES`: Oil, RAW
 * Original). Aroma chemicals, naturals, solvents, bases, fixatives, attars,
 * application oils, kits, decants and packaging keep their register names --
 * a chemical is never given a scent name. A fragrance oil with fewer than two
 * distinct elements on file keeps its register name too (reason
 * `too_few_elements`).
 *
 * ON A CLASH. Two live products would read the same. They then take one step
 * at a time, together, and stop as soon as they read differently:
 *   1. the NEXT opening (character kept)          RAC Musk & Lemon
 *   2. the next character with the next opening    RAC Cedar & Lemon
 *   3. still equal: the product's code             RAC Musk & Bergamot · RAC 09 / 1012
 * A product with no element for a step reads as it did; if the others have
 * moved away from it, it keeps that name. A NAME THAT DOES NOT CLASH NEVER
 * MOVES: when products that stepped up land on a name one other product reads
 * at a LOWER step, that one keeps it and they step on. A register name never
 * moves (it has no step to take), so two register names alike stay alike: the
 * residue `unsettledClashes` reports. Pure and order-free: the same products,
 * in any order, give the same names (`nameClashes`).
 *
 * THE TYPE LINE AND THE DESCRIPTION are made from the category and from the
 * SAME two elements line one printed: no adjective, no note, no claim that is
 * not on file. THE SCENT COMPARISON names the reference only where line two
 * prints (approved, cleared, digital) and only the two elements on record;
 * with no elements, or no line two, there is none. It travels with its
 * non-affiliation statement and never reaches a pack or label.
 *
 * LINE TWO FAILS CLOSED. It prints only when ALL hold: the product is a
 * fragrance; the owner's reference record is `approved`, names who approved it
 * and when, and carries a keyword; the record was approved against the old
 * name the register holds NOW (an edited register reference voids the
 * approval rather than carrying it to a different name); a clearance is in
 * force for the market (rac_reference_clearance, 0500: the per-house switch
 * the owner already holds, `catalogue.clear_reference`); and the surface is
 * not a pack or label, where no reference ever appears. Anything else is null.
 * The words are always "Reference fragrance: <house> <fragrance>". "Inspired
 * by" is retired (owner, 14 Nov): a record stored under the old `phrasing`
 * prints the new words, and the field no longer decides anything. The
 * non-affiliation line travels with line two and only with it.
 *
 * LINE THREE is the accords (at most three, the register's verified first and
 * then `accords_unverified`), the product code and the grade. It is not
 * printed on a pack: the pack prints line one only. Nothing in it is guessed:
 * no accord on file, no accord; no grade given, no grade.
 *
 * Pure: no I/O, no clock, no randomness. Byte-for-byte shareable with RawProd
 * (packages/contracts/src/rac), like code.ts, line.ts and search.ts.
 */
import type { RacSurface } from "./line.ts";
import { gradeLabel, currentCode } from "./code.ts";

export type RacNoteTier = "top" | "heart" | "base";

export interface RacNote {
  readonly tier: RacNoteTier;
  /* 1 = first. The order the source lists them in. */
  readonly position: number;
  readonly note: string;
  /* Where the note came from. A note without a source is not a note on file. */
  readonly source: string;
}

export type RacReferencePhrasing = "inspired_by" | "reference";
export type RacReferenceStatus = "proposed" | "approved" | "withdrawn";

export interface RacReferenceRecord {
  readonly status: RacReferenceStatus;
  /* The words printed after "Inspired by" / "Reference:" -- the owner's
     approved keyword, never the raw register value by default. */
  readonly keyword: string | null;
  readonly phrasing: RacReferencePhrasing;
  /* The register's old name and house AS THEY STOOD when approved. */
  readonly oldName: string | null;
  readonly house: string | null;
  readonly approvedBy?: string | null;
  readonly approvedAt?: string | null;
  /* Extra search words the owner adds (misspellings, nicknames). Search only. */
  readonly scentWords?: readonly string[];
}

export interface RacNameProduct {
  readonly code: string;
  readonly category: string;
  /* The register name, bare (`Ambergris`) or already prefixed (`RAC Ambergris`). */
  readonly name: string;
  readonly reference_fragrance?: string | null;
  readonly brand_reference?: string | null;
  readonly accords?: readonly string[];
  /* Accords 2 and 3 of line three: not verified, never line one's type. */
  readonly accords_unverified?: readonly string[];
  readonly type?: string | null;
  readonly notes?: readonly RacNote[];
  readonly reference_record?: RacReferenceRecord | null;
  /* A clearance in force for the market being served (0500). Absent = no. */
  readonly cleared?: boolean;
  readonly draft?: boolean;
}

export interface RacDisplayName {
  readonly line1: string;
  readonly line2: string | null;
  readonly nonAffiliation: string | null;
  /* accords (at most 3) · product code · grade; null on a pack or label. */
  readonly line3: string | null;
  /* I3: "Fragrance oil", "Aroma chemical" ...: the category in words, or null for a category with no word. */
  readonly typeLine: string | null;
  /* I3: one sentence from the two elements line one printed ("Pineapple with a smoky finish."), or null
     where line one is the register name. Null on a pack or label. */
  readonly description: string | null;
  /* I3: "If you know <reference>, the familiar elements here are <x> and <y>." with its non-affiliation
     statement. Only where line two prints and line one was made from two elements on record. */
  readonly comparison: RacScentComparison | null;
  /* "notes": line one was made from two elements on record. "register":
     the register name stands (not a fragrance oil, or too few elements on file). */
  readonly basis: "notes" | "register";
  /* Why the register name stands, when it does. */
  readonly reason: "not_a_fragrance" | "too_few_elements" | null;
}

export interface RacScentComparison {
  readonly text: string;
  readonly nonAffiliation: string;
}

export interface RacDisplayOptions {
  readonly surface?: RacSurface;
  /* Line-one keys two or more live products share (from `nameClashes`). */
  readonly clashes?: ReadonlySet<string>;
  /* The grade of the pack being shown (RESEMBLE, ALIKE, CLOSE, MATERIAL), when one is. */
  readonly grade?: string | null;
}

/* RAW-NAME (owner, 20 Dec 2026): "replace all instances of RAC with RAW and Research-led Aroma Works, even in product
   naming architecture". Line one begins RAW; a register name stored with the old "RAC " is read as RAW
   (`registerName`), and RAC stays a search word for ever (search.ts). The export keeps its name: it is an
   identifier, not text. */
export const RAC_PREFIX = "RAW ";
export const LEGACY_NAME_PREFIX = "RAC ";
export const HOUSE_NAME = "Research-led Aroma Works";
/* The categories that are fragrances: they carry notes and may carry a reference line. Materials, naturals,
   solvents, bases, fixatives, kits, decants and packaging carry neither. */
export const FRAGRANCE_CATEGORIES: ReadonlySet<string> = new Set(["Oil", "RAW Original", "Attar", "Application oil"]);
/* I3: the fragrance OILS, the only products named from their elements. An attar and an application oil are
   fragrances, and keep their real names (the owner, 7 Dec 2026: "aroma chemicals, solvents, bottles,
   application oils, attars, etc." keep their material name). */
export const NAMED_CATEGORIES: ReadonlySet<string> = new Set(["Oil", "RAW Original"]);

/* I3: the type line, the category in words. A category not listed has no type line (null), never a guess. */
const TYPE_LINE: Readonly<Record<string, string>> = {
  "Oil": "Fragrance oil", "RAW Original": "Fragrance oil", "Attar": "Attar", "Application oil": "Application oil",
  "Aromachemical": "Aroma chemical", "Natural Fragrance Oil": "Natural fragrance oil", "Bond": "Perfume base",
  "Fixant": "Fixative", "Solvent": "Solvent", "Kit": "Kit", "Decant": "Decant", "Packaging": "Packaging",
};
export function typeLine(category: string | null | undefined): string | null {
  return TYPE_LINE[squash(category)] ?? null;
}
const RAW_ORIGINAL = "RAW Original";
export const LINE_TWO_LABEL = "Reference fragrance:";

const squash = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").trim();
const fold = (s: unknown): string => squash(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/* `RAW ` + the register name, exactly as stored: not re-cased, not shortened. A name stored with the old
   prefix (`RAC Ambergris`) reads `RAW Ambergris` (RAW-NAME). */
export function registerName(name: string): string {
  const n = squash(name);
  if (n.startsWith(RAC_PREFIX)) return n;
  return RAC_PREFIX + (n.startsWith(LEGACY_NAME_PREFIX) ? n.slice(LEGACY_NAME_PREFIX.length) : n);
}

/* Casing is decided WORD BY WORD. A word written all in lower case reads
   capitalised ("tonka bean" -> "Tonka Bean"); a word that already carries a
   capital is kept as written ("ISO E Super", "Ylang-ylang"); a joining word
   after the first stays lower ("Cypriol Oil or Nagarmotha", "Lily-of-the-
   Valley"). NAMING-2: deciding per NOTE kept any note with one capital as
   written, and the shop writes many that way, so line one read "RAC Java
   vetiver oil Fresh" beside "RAC Vetiver Fresh" (32 of 1,386 made names in
   the 2026-11-13 trial). The type takes the same casing: the shop's accords
   are stored in lower case ("white floral"). */
const JOINING: ReadonlySet<string> = new Set(["and", "or", "of", "the", "de", "du", "la", "le", "des", "di", "en", "et"]);
function noteWords(note: string): string {
  return squash(note).split(" ").map((word, wi) => {
    if (word !== word.toLowerCase()) return word;
    return word.split("-").map((seg, si) =>
      wi + si > 0 && JOINING.has(seg.replace(/[^\p{L}]/gu, "")) ? seg : seg.replace(/\p{L}/u, (ch) => ch.toUpperCase())).join("-");
  }).join(" ");
}

/* ── I3: the two elements ─────────────────────────────────────────────── */

export type RacElementSource = "accord" | RacNoteTier;
export interface RacScentElement {
  /* As line one prints it: "Smoke", "Pineapple", "ISO E Super". */
  readonly word: string;
  readonly from: RacElementSource;
  /* The words on record it came from: the note, or the accord ("smoky"). */
  readonly recorded: string;
}

/* An accord that names a material is a character; its printed word. A family word (fresh, amber, woody, floral,
   aromatic, fruity, musky, citrus, spicy, powdery, green, aquatic ...) classifies a scent and names nothing, so it
   is not here and never names a product. Keys are folded. */
export const ACCORD_ELEMENT: Readonly<Record<string, string>> = {
  "smoky": "Smoke", "smoke": "Smoke", "leather": "Leather", "leathery": "Leather", "tobacco": "Tobacco", "oud": "Oud",
  "vanilla": "Vanilla", "coffee": "Coffee", "honey": "Honey", "rose": "Rose", "iris": "Iris", "lavender": "Lavender",
  "patchouli": "Patchouli", "cherry": "Cherry", "coconut": "Coconut", "almond": "Almond", "chocolate": "Chocolate",
  "caramel": "Caramel", "tuberose": "Tuberose", "violet": "Violet", "beeswax": "Beeswax", "incense": "Incense",
  "saffron": "Saffron", "cinnamon": "Cinnamon",
};

/* "Marine Notes" reads "Marine", "Woody Accord" reads "Woody": the trailing word says what kind of entry it is,
   not what it smells of. Nothing else is cut. */
const element = (note: string): string => {
  const w = noteWords(note);
  const cut = w.replace(/\s+(notes?|accords?)$/i, "");
  return cut || w;
};

/* A note that is only a family word ("Woody Notes", "Fruity Notes", "Green Notes") says what kind of scent it is,
   not what it smells of: it is on record, and it never names a product. Folded. */
const FAMILY_WORDS: ReadonlySet<string> = new Set(["fresh", "fruity", "woody", "floral", "white floral", "yellow floral", "green",
  "spicy", "warm spicy", "fresh spicy", "soft spicy", "sweet", "powdery", "aromatic", "musky", "earthy", "ozonic", "animalic",
  "balsamic", "gourmand", "oriental", "fougere", "aquatic", "mineral", "herbal", "resinous", "creamy", "watery"]);

const tier = (p: RacNameProduct, t: RacNoteTier): RacScentElement[] =>
  (p.notes ?? [])
    .filter((n) => n.tier === t && squash(n.note) && squash(n.source))
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((n) => ({ word: element(n.note), from: t, recorded: squash(n.note) }))
    .filter((e) => !FAMILY_WORDS.has(fold(e.word)));

const accordElements = (p: RacNameProduct): RacScentElement[] =>
  [...(p.accords ?? []), ...(p.accords_unverified ?? [])].flatMap((a) => {
    const w = ACCORD_ELEMENT[fold(a)];
    return w ? [{ word: w, from: "accord" as const, recorded: squash(a) }] : [];
  });

/* Two entries are ONE element when the words of one are all in the other: "Vanilla" and "Vanilla Bean", "Oud"
   and "Agarwood (Oud)". Word by word, so "Rose" and "Rosemary" stay two. */
const wordsOf = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function sameElement(a: string, b: string): boolean {
  const x = wordsOf(a), y = wordsOf(b);
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every((w) => long.includes(w));
}
const distinct = (xs: readonly RacScentElement[]): RacScentElement[] =>
  xs.filter((e, i) => xs.findIndex((f) => sameElement(f.word, e.word)) === i);

/* The candidates, best first. */
export function characterElements(p: RacNameProduct): RacScentElement[] {
  return distinct([...accordElements(p), ...tier(p, "base"), ...tier(p, "heart"), ...tier(p, "top")]);
}
/* The opening is a top note, else a heart note. A base note opens only a product with neither on file, and then
   only as the first pair's (`pairAt` over the base notes): "RAC Musk & Cedar". */
export function openingElements(p: RacNameProduct): RacScentElement[] {
  const upper = distinct([...tier(p, "top"), ...tier(p, "heart")]);
  return upper.length ? upper : distinct(tier(p, "base"));
}

interface Pair { readonly c: RacScentElement; readonly o: RacScentElement }
/* The pair from the ci-th character and the oi-th opening that is not that character. */
function pairAt(cs: readonly RacScentElement[], os: readonly RacScentElement[], ci: number, oi: number): Pair | null {
  const c = cs[ci];
  if (!c) return null;
  const o = os.filter((x) => !sameElement(x.word, c.word))[oi];
  return o ? { c, o } : null;
}

const compose = (x: Pair): string => `${RAC_PREFIX}${x.c.word} & ${x.o.word}`;

/* The order a clash tries other pairs in: nearest first (the sum of the two positions), the character kept before
   the opening is changed. At most the first three characters and four openings: past them a name is no longer the
   product's dominant elements, and the code tells the products apart instead. */
const LADDER: readonly (readonly [number, number])[] = (() => {
  const out: [number, number][] = [];
  for (let ci = 0; ci < 3; ci++) for (let oi = 0; oi < 4; oi++) out.push([ci, oi]);
  return out.sort((a, b) => a[0] + a[1] - (b[0] + b[1]) || a[0] - b[0]);
})();

/* DATA-1, I3: the steps of the clash rule (see ON A CLASH above). */
export type RacNameStep = "pair" | "alternate" | "code";
type NotNamed = { reason: "not_a_fragrance" | "too_few_elements" };
interface Step { readonly name: string; readonly pair: Pair }

/* Line one AT EACH STEP: one step per rung of the ladder and a last one with the code. A rung with no pair, or
   with the same two elements as an earlier rung (either way round), reads as the step before it, so a product
   with nothing new to offer keeps its name while the products it clashed with step away from it. */
function stepNames(p: RacNameProduct): Step[] | NotNamed {
  if (!NAMED_CATEGORIES.has(p.category)) return { reason: "not_a_fragrance" };
  const cs = characterElements(p), os = openingElements(p);
  const at: Step[] = [];
  const seen: Pair[] = [];
  for (const [ci, oi] of LADDER) {
    const x = pairAt(cs, os, ci, oi);
    const fresh = x && !seen.some((y) => (sameElement(y.c.word, x.c.word) && sameElement(y.o.word, x.o.word)) || (sameElement(y.c.word, x.o.word) && sameElement(y.o.word, x.c.word)));
    if (fresh) { seen.push(x); at.push({ name: compose(x), pair: x }); }
    else if (at.length) at.push(at[at.length - 1]!);
  }
  if (!at.length) return { reason: "too_few_elements" };
  while (at.length < LADDER.length) at.push(at[at.length - 1]!);
  const last = at[at.length - 1]!;
  const code = squash(currentCode(p.code)); /* RAW-NAME: the printed form, whichever prefix the row holds */
  at.push(code ? { name: `${last.name}${DOT}${code}`, pair: last.pair } : last);
  return at;
}
/* The step that put this name on the product: the first step that reads it. */
function stepOf(at: readonly Step[], s: number): RacNameStep {
  const first = at.findIndex((n) => fold(n.name) === fold(at[s]!.name));
  return first === 0 ? "pair" : first === at.length - 1 ? "code" : "alternate";
}

/* A product's place in the set `nameClashes` returns: the step it must read at.
   Folded names begin "rac ", so these keys never meet a name key. */
const stepKey = (code: string, s: number): string => `\u0001${fold(code)}\u0001${s}`;
const MAX_STEPS = LADDER.length + 1;

/* THE CLASH SET of the LIVE products, which `displayName` reads. Drafts do not
   take a name from a live product, so they do not count.
   In ROUNDS, each decided from the positions the round began with, so the
   order products are read in decides nothing: products that read the same
   form a group, and every member takes the NEXT step together -- a member with
   no element for that step reads as it did and stays in the race. A member
   that no longer reads like any other stops where it is. One exception keeps a
   name that never clashed: when exactly one member stands at a lower step than
   the rest (the others climbed onto its name), it keeps the name and the rest
   step on. A register name has no step to take: it reads the same at every
   step, so it never moves. Finite: every round moves someone up a step, and
   a product has at most MAX_STEPS.
   The set holds (1) the folded first-step names that two or more live products
   would read -- the key every reader already asks about ("does the name
   clash?") -- and (2) for every live product that had to step up, the step it
   reads at. */
export function nameClashes(products: readonly RacNameProduct[]): ReadonlySet<string> {
  const live = products.filter((p) => !p.draft).map((p) => {
    const at = stepNames(p);
    return "reason" in at ? { code: "", at: [registerName(p.name)], made: false } : { code: squash(p.code), at: at.map((x) => x.name), made: true };
  });
  const name = (i: number, s: number) => { const at = live[i]!.at; return at[Math.min(s, at.length - 1)]!; };
  const step = live.map(() => 0);
  const out = new Set<string>();
  for (let round = 0; ; round++) {
    const groups = new Map<string, number[]>();
    live.forEach((_, i) => {
      const k = fold(name(i, step[i]!));
      const g = groups.get(k);
      if (g) g.push(i); else groups.set(k, [i]);
    });
    let moved = false;
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      if (round === 0) out.add(fold(name(g[0]!, 0)));
      const low = Math.min(...g.map((i) => step[i]!));
      const atLow = g.filter((i) => step[i] === low).length;
      const movers = g.filter((i) => step[i]! < live[i]!.at.length - 1 && (atLow > 1 || step[i]! > low));
      for (const i of movers) step[i]!++;
      if (movers.length) moved = true;
    }
    if (!moved) break;
  }
  live.forEach((x, i) => { if (x.made && x.code && step[i]! > 0) out.add(stepKey(x.code, step[i]!)); });
  return out;
}

function lineTwo(p: RacNameProduct, opts: RacDisplayOptions): { line2: string; nonAffiliation: string; house: string; keyword: string } | null {
  if (opts.surface === "label") return null;
  if (!FRAGRANCE_CATEGORIES.has(p.category)) return null;
  if (p.cleared !== true) return null;
  const r = p.reference_record;
  if (!r || r.status !== "approved") return null;
  if (!squash(r.approvedBy) || !squash(r.approvedAt)) return null;
  const keyword = squash(r.keyword);
  if (!keyword) return null;
  const ref = squash(p.reference_fragrance);
  if (!ref || ref === RAW_ORIGINAL || ref.endsWith(" -")) return null;
  if (fold(r.oldName) !== fold(ref)) return null;
  const house = squash(r.house) || squash(p.brand_reference);
  return { ...referenceWords(house, keyword), house, keyword };
}

/* THE WORDS OF LINE TWO AND ITS NON-AFFILIATION LINE, from a house and a fragrance. The one place they are written:
   `lineTwo` above calls it after every gate, and the old storefront (apps/web), which keeps its own cleared-house
   gate, calls it for the same words. "<house> <fragrance>", the house once: a fragrance given with the house already
   in it is not prefixed again. This function does not decide WHETHER a line prints; the caller's gates do. */
export function referenceWords(house: string | null | undefined, fragrance: string): { line2: string; nonAffiliation: string } {
  const h = squash(house);
  return {
    line2: `${LINE_TWO_LABEL} ${referenceNamed(h, fragrance)}`,
    nonAffiliation: `${HOUSE_NAME} is not affiliated with or endorsed by ${h || "the brand named"}; the name only describes the scent.`,
  };
}
/* "<house> <fragrance>", the house once. Line two's words after its label, and the comparison's. */
function referenceNamed(house: string, fragrance: string): string {
  const f = squash(fragrance);
  return house && !fold(f).startsWith(fold(house)) ? `${house} ${f}` : f;
}

/* ── I3: the type line, the description and the scent comparison ──────── */

/* An element as running text: lower case ("pineapple", "pink pepper"), except a trade name, which carries a word
   in capitals ("ISO E Super", as written), and a capitalised word that names a place or a people ("Virginia cedar",
   "Calabrian bergamot"): `PROPER`, and the -ian / -ean / -ese / -ish words and the longer -an ones ("Mexican",
   never "Bean" or "Pecan"), kept only where the record capitalises them. */
const PROPER: ReadonlySet<string> = new Set(["virginia", "amalfi", "atlas", "bourbon", "mysore", "java", "grasse", "provence",
  "damascus", "haiti", "calabria", "sicily", "madagascar", "tahiti", "texas", "kashmir", "kannauj", "comoros", "guatemala",
  "florence", "tonkin", "ceylon", "siam", "sumatra", "mexico", "peru", "tolu", "laos", "cambodia", "assam", "darjeeling", "nag"]);
const properWord = (x: string): boolean => /^\p{Lu}/u.test(x) && (PROPER.has(fold(x)) || (/^\p{Lu}\p{Ll}{2,}(ian|ean|ese|ish)$/u.test(x) || /^\p{Lu}\p{Ll}{4,}an$/u.test(x)));
const capitals = (x: string): boolean => x.length > 1 && /\p{Lu}/u.test(x) && x === x.toUpperCase();
const inText = (w: string): string => {
  const ws = squash(w).split(" ");
  /* A word in capitals marks a trade name ("ISO E Super"): written exactly as on record. */
  if (ws.some(capitals)) return ws.join(" ");
  return ws.map((x) => (properWord(x) ? x : x.toLowerCase())).join(" ");
};
const article = (w: string): string => (/^[aeiou]/i.test(w) ? "an" : "a");
const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/* One sentence, from the two elements and nothing else. The character is named as it is on record: an accord in its
   own word ("smoky"), a note as the note. Where it sits decides the noun: a base note or an accord is the finish, a
   heart note the heart; two top notes are simply named. Never an adjective that is not on file. */
export function scentDescription(c: RacScentElement, o: RacScentElement): string {
  const open = inText(o.word);
  const ch = c.from === "accord" ? inText(c.recorded) : inText(c.word);
  if (c.from === "accord" || c.from === "base") return sentence(`${open} with ${article(ch)} ${ch} finish.`);
  if (c.from === "heart") return sentence(`${open} with ${article(ch)} ${ch} heart.`);
  return sentence(`${open} and ${ch}.`);
}

/* "If you know <reference>, the familiar elements here are <opening> and <character>." Only the two elements line
   one is made of, both on record; the reference exactly as line two names it. The statement travels with it. */
function comparisonOf(pair: Pair, house: string, keyword: string): RacScentComparison {
  return {
    text: `If you know ${referenceNamed(house, keyword)}, the familiar elements here are ${inText(pair.o.word)} and ${inText(pair.c.word)}.`,
    nonAffiliation: `Trademarks belong to their owners. ${HOUSE_NAME} is not affiliated with or endorsed by ${house || "the brand named"}; the name only describes the scent.`,
  };
}

const DOT = " · ";

/* The accords line three prints, and every surface that draws them as chips: at most three, the register's verified
   first, then `accords_unverified`, a repeat once. The one place this list is made. */
export function lineThreeAccords(p: Pick<RacNameProduct, "accords" | "accords_unverified">): string[] {
  return [...(p.accords ?? []), ...(p.accords_unverified ?? [])].map(squash)
    .filter((a, i, all) => a && all.findIndex((x) => fold(x) === fold(a)) === i).slice(0, 3);
}

function lineThree(p: RacNameProduct, opts: RacDisplayOptions): string | null {
  if (opts.surface === "label") return null;
  const accords = lineThreeAccords(p);
  const grade = opts.grade ? gradeLabel(String(opts.grade)) : "";
  const parts = [...accords, squash(currentCode(p.code)), grade].filter(Boolean); /* RAW-NAME: RAW, never a stored RAC */
  return parts.length ? parts.join(DOT) : null;
}

/* The step a product reads at, from the clash set. A live product the set was
   built from carries its step there. A product it was NOT built from (a draft,
   or one without a code) whose first name two live products share takes
   its next step that reads differently: a draft does not read a live
   product's name. */
function lineOne(p: RacNameProduct, clashes: ReadonlySet<string> | undefined): { line1: string; step: RacNameStep; pair: Pair } | NotNamed {
  const at = stepNames(p);
  if ("reason" in at) return at;
  const code = squash(p.code);
  let s = 0;
  if (code && clashes) for (let k = Math.min(at.length, MAX_STEPS) - 1; k > 0; k--) if (clashes.has(stepKey(code, k))) { s = k; break; }
  if (s === 0 && clashes?.has(fold(at[0]!.name))) s = Math.max(0, at.findIndex((n) => fold(n.name) !== fold(at[0]!.name)));
  return { line1: at[s]!.name, step: stepOf(at, s), pair: at[s]!.pair };
}

export function displayName(p: RacNameProduct, opts: RacDisplayOptions = {}): RacDisplayName {
  const two = lineTwo(p, opts);
  const tail = { line2: two?.line2 ?? null, nonAffiliation: two?.nonAffiliation ?? null, line3: lineThree(p, opts), typeLine: typeLine(p.category) };
  const one = lineOne(p, opts.clashes);
  if ("reason" in one) return { line1: registerName(p.name), ...tail, description: null, comparison: null, basis: "register", reason: one.reason };
  const digital = opts.surface !== "label";
  return {
    line1: one.line1, ...tail,
    description: digital ? scentDescription(one.pair.c, one.pair.o) : null,
    comparison: digital && two ? comparisonOf(one.pair, two.house, two.keyword) : null,
    basis: "notes", reason: null,
  };
}

/* DATA-1: the step that put line one on the product (pair: no clash, or every product it clashed with read
   differently first), or null where the register name stands. For the dry runs, which count the clashes
   settled at each step. */
export function displayNameStep(p: RacNameProduct, opts: Pick<RacDisplayOptions, "clashes"> = {}): RacNameStep | null {
  const one = lineOne(p, opts.clashes);
  return "reason" in one ? null : one.step;
}

/* The type tag a product carries (0681), else its first accord. A search field (search.ts), and the admin's
   notes form; since I3 it no longer names a product. */
export function productType(p: RacNameProduct): string | null {
  return squash(p.type) || squash(p.accords?.[0]) || null;
}

/* Products whose line one is STILL shared after the clash ladder -- what the importer's dry
   run and the admin's naming check report. Register names count (a made name
   can land on an Application oil's). Each group is the folded line one and the
   codes that read it, largest first. Live products only: a draft does not
   take a live product's name, and is not named against one. */
export interface UnsettledClash { readonly line1: string; readonly codes: readonly string[] }
export function unsettledClashes(products: readonly RacNameProduct[]): UnsettledClash[] {
  const live = products.filter((p) => !p.draft);
  const clashes = nameClashes(live);
  const by = new Map<string, { line1: string; codes: string[] }>();
  for (const p of live) {
    const line1 = displayName(p, { clashes }).line1;
    const k = fold(line1);
    const g = by.get(k) ?? { line1, codes: [] };
    g.codes.push(p.code);
    by.set(k, g);
  }
  return [...by.values()].filter((g) => g.codes.length > 1).sort((a, b) => b.codes.length - a.codes.length || a.line1.localeCompare(b.line1));
}
