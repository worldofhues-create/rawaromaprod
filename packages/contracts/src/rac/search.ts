/* RAC-CODES-2: ONE normaliser and ONE ranking for every RAC catalogue search.
 *
 * Used by the storefront, every console (admin, agent, Sales Desk) through the
 * API, and by RawProd's search through the same rules ported verbatim. Two
 * surfaces that rank differently is how a customer finds a product the agent
 * on the phone cannot.
 *
 * WHAT MATCHES (RAC_CODE_RULES.md "Search"; NAMING-1, LD-104 "search finds
 * by everything"): the name a customer sees (name.ts `displayName` line one)
 * and the register name it replaced, the old name (reference fragrance) and
 * the house, the owner's approved keyword and added scent words, each note
 * (base, heart, top), the type, each accord, family, mood, season, occasion,
 * audience, category and shop label, the full code in any spacing
 * (`RAC 27 / 1150`, `RAC271150`), the bare number (`1150`), grade word,
 * percentage or letter, old grade words (`identical` -> ALIKE), the old RAC
 * code in either form (`RAC / 40 · 01437`, `RAC40-01437`), old RAC SKUs, the
 * Shopify SKU and the Shopify handle.
 *
 * CODES ARE EXACT AND RANK FIRST. A code-shaped query is normalised (spaces,
 * slashes, dots, middle dots, hyphens removed; upper-cased) and looked up by
 * equality. Text is matched by token: exact, then prefix, then a bounded edit
 * distance (typo tolerance) -- never fuzzy on codes, where a one-character
 * difference is a different product.
 *
 * OLD NAMES AND HOUSES MATCH EVERYWHERE, AND ARE SHOWN NOWHERE BY THIS FILE.
 * LD-104 (owner, 13 Nov) replaces OQ-RAC-6's "an uncleared reference matches
 * in consoles only": a customer typing a house or an old name ("tom ford",
 * "ombre nomad", "cool water") gets the products, whether or not line two is
 * shown for them. What a result DISPLAYS is decided by name.ts (line two only
 * where approved and cleared) and line.ts, never here: a hit carries a code,
 * a score and which fields matched, and the storefront route returns no
 * `matched` at all. Drafts stay excluded from the storefront. Legacy keys
 * MATCH (old links and old order slips keep working) and are never returned
 * for display.
 *
 * RANKING, WRITTEN DOWN. Score = sum over query words of the best posting's
 * weight for that product (exact x1, prefix x0.75, one edit x0.5, two edits
 * x0.35), times coverage squared (the share of query words that hit), plus:
 * +5 every word hit (multi-word); +20 the query IS the line-one name or the
 * register name, +18 the old name, +15 the house; +12 the name contains the
 * phrase, +10 the old name contains it; +12 the query is the category or shop
 * label; up to +4 for how much of the name the query accounts for; and the
 * exact-code weight (1000 product code ... 700 bare number) when the whole
 * query is a code. Field weights: name 10, register name 9, category 9, old
 * name 8, house 8, keyword 8, base note 7, accord 6, heart note 6, type 6,
 * scent word 6, top note 5, unverified accord 5, family 5, mood / season /
 * occasion 4, grade 4, audience 3, handle word 2. Name, register name, old
 * name, house and keyword are also indexed run together (two or three
 * adjacent words, same weight), so "tomford" finds what "tom ford" finds.
 *
 * RAW AND RAC ARE ONE WORD (I3, the owner, 7 Dec 2026: "in search RAW and RAC
 * both gets accepted"; RAW-NAME, 20 Dec: codes and names are written RAW now,
 * and RAC stays a search alias for ever). The house wrote RAW before it wrote RAC, and buyers
 * still type it: "RAW 40/4217", "raw40 4217", "raw smoke pineapple". A query's
 * "raw" (any case, alone or glued to the code's digits) is read as "rac"
 * (`racQueryAlias`), so a code finds its product exactly and a name finds it
 * by its words; neither word is a search term in its own right.
 *
 * OLD NAMES. A product's earlier register names (`old_names`: what the register
 * held before a rename, from its history) stay search terms at the register
 * name's weight, so a renamed product is found by what it used to be called.
 *
 * WHAT A WORD MEANS (SEARCH-ALL, owner, 23 Dec 2026; search-words.ts). Another name for a note ("chandan", "bergamote") is read as the
 * note, x0.95. A word the register does not hold ("winter", "laundry") is read as the notes people mean by it: x0.45 each, added
 * up, 14 at most, so an oil with more of them stands higher and a real match on the word itself still wins. And when at least one oil
 * holds every word of a query of two or more, the oils that hold only some of them are left out.
 *
 * Pure and deterministic: equal scores break on live-before-draft, then code.
 */
import { RAC_GRADES, normaliseCode, type RacGrade } from "./code.ts";
import { meaningOf, readForeign } from "./search-words.ts"; /* SEARCH-ALL */
import { displayName, nameClashes, productType, type RacNote, type RacReferenceRecord } from "./name.ts";

export interface RacSearchVariant {
  readonly code: string;
  readonly pack?: string | null;
  readonly grade: string;
  readonly old_grade?: string | null;
  readonly shopify_sku?: string | null;
  readonly old_rac_sku?: string | null;
  readonly default?: boolean;
}

export interface RacSearchProduct {
  readonly code: string;
  readonly family_code?: string;
  readonly category: string;
  readonly shop_label?: string | null;
  readonly name: string;
  readonly reference_fragrance?: string | null;
  /* The house the old name belongs to (0494 `brand_reference`). */
  readonly brand_reference?: string | null;
  readonly accords?: readonly string[];
  readonly accords_unverified?: readonly string[];
  readonly family?: string | null;
  readonly grades?: readonly string[];
  readonly old_rac_code?: string | null;
  readonly old_primary?: string | null;
  readonly shopify_handle?: string | null;
  readonly draft?: boolean;
  readonly variants?: readonly RacSearchVariant[];
  /* NAMING-1. All optional: a product without them is named and found by
     the register alone. */
  readonly type?: string | null;
  readonly notes?: readonly RacNote[];
  readonly reference_record?: RacReferenceRecord | null;
  readonly cleared?: boolean;
  readonly mood?: readonly string[];
  readonly season?: readonly string[];
  readonly occasion?: readonly string[];
  readonly audience?: string | null;
  /* I3: the register's earlier names, newest first (rac_register_history). Search only; never shown. */
  readonly old_names?: readonly string[];
}

export type RacSearchScope = "storefront" | "console";

export interface RacIndexOptions {
  readonly scope: RacSearchScope;
}

export interface RacSearchHit {
  readonly code: string;
  readonly score: number;
  readonly draft: boolean;
  /* The grade the query asked for, in NEW words, when it asked for one. */
  readonly grade?: RacGrade;
  /* The variant an exact variant-level key (variant code, Shopify SKU, old RAC SKU) named. */
  readonly variant?: string;
  readonly matched: readonly string[];
}

/* Lower-case, diacritics off, everything that is not a letter or digit is a
   word break. `Frédéric Malle` -> `frederic malle`. */
export function normaliseText(s: unknown): string {
  return String(s ?? "")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/&/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
}

export const tokens = (s: unknown): string[] => normaliseText(s).split(" ").filter(Boolean);

/* Every name starts "RAW ", so the word carries no information; "rac" is the same word (I3, RAW-NAME). */
const STOP = new Set(["rac", "raw", "the", "of", "and", "for", "by"]);

/* SEARCH-ALL: words that say "I am looking for", dropped while another word is left ("a perfume like aventus", "olfactory floral"). */
const FILLER = new Set(["a", "an", "i", "me", "my", "is", "to", "in", "with", "some", "show", "want", "need", "find", "looking", "please", "like", "similar", "type", "dupe", "something", "smell", "smells", "smelling", "scent", "scents", "scented", "perfume", "perfumes", "parfum", "fragrance", "fragrances", "olfactory", "note", "notes", "best", "good", "price", "buy"]);
/* I3: a query's "RAW" read as "RAC" -- the word alone ("RAW 40/4217", "raw smoke") or glued to the code's digits
   ("RAW40/4217", "raw-40-4217"). Inside another word ("strawberry", "rawhide") it is left alone. */
export function racQueryAlias(q: string): string {
  return String(q ?? "").replace(/(^|[^\p{L}\p{N}])raw(?=$|[^\p{L}]|\d)/giu, (_m, lead: string) => `${lead}RAC`);
}

/* RAW-NAME (owner, 20 Dec 2026): codes are now written RAW and RAC stays a search alias for ever. The query
   side already reads "raw" as "rac" (above), so the INDEX keys a code the same way: a normalised code that
   starts RAW is keyed as RAC. `RAW 27 / 1150`, `RAC 27 / 1150`, `raw271150` and `RAC-27-1150` are then one key,
   whichever prefix the row holds. Internal only: nothing printed comes from a key. */
const codeKey = (k: string): string => (k.startsWith("RAW") ? `RAC${k.slice(3)}` : k);

/* Grade aliases, in both directions, from the one grade table. */
const GRADE_ALIAS = new Map<string, RacGrade>();
for (const g of RAC_GRADES) {
  if (g.grade === "MATERIAL") { GRADE_ALIAS.set("material", "MATERIAL"); continue; }
  GRADE_ALIAS.set(g.grade.toLowerCase(), g.grade);
  GRADE_ALIAS.set(String(g.pct), g.grade);
  for (const o of g.old) GRADE_ALIAS.set(o.toLowerCase(), g.grade);
}
/* The numbers were 99, 95 and 90 until 23 Dec 2026 (owner: 99, 90, 70). A label already printed says 95, and that was Alike. */
GRADE_ALIAS.set("95", "ALIKE");
const GRADE_LETTER = new Map(RAC_GRADES.map((g) => [g.letter.toLowerCase(), g.grade] as const));

/* Weights. Codes outrank any text; within text, the name outranks the
   reference, which outranks facets. */
const W = {
  code: 1000, ffnumber: 950, variant: 950, oldCode: 900, oldSku: 880, shopifySku: 870, handle: 860, number: 700,
  name: 10, registerName: 9, reference: 8, house: 8, keyword: 8, baseNote: 7, heartNote: 6, topNote: 5, type: 6, scentWord: 6,
  accord: 6, accordUnverified: 5, category: 9, family: 5, tag: 4, audience: 3, grade: 4, oldGrade: 4, handleWord: 2,
} as const;
const NOTE_W = { base: W.baseNote, heart: W.heartNote, top: W.topNote } as const;

interface Posting { readonly doc: number; readonly w: number; readonly field: string; readonly grade?: RacGrade | undefined; readonly variant?: string | undefined }

export interface RacSearchIndex {
  readonly scope: RacSearchScope;
  readonly docs: readonly RacSearchProduct[];
  /* Line one per doc, as displayName gave it at build time. */
  readonly names: readonly string[];
  readonly codes: ReadonlyMap<string, readonly Posting[]>;
  readonly vocab: ReadonlyMap<string, readonly Posting[]>;
  readonly vocabByLen: ReadonlyMap<number, readonly string[]>;
}

function push<K>(m: Map<K, Posting[]>, k: K, p: Posting): void {
  const a = m.get(k);
  if (!a) { m.set(k, [p]); return; }
  /* One posting per doc+field+grade is enough; keep the heavier. */
  const i = a.findIndex((x) => x.doc === p.doc && x.field === p.field && x.grade === p.grade && x.variant === p.variant);
  if (i < 0) a.push(p); else if (a[i]!.w < p.w) a[i] = p;
}

export function buildRacSearchIndex(products: readonly RacSearchProduct[], opts: RacIndexOptions): RacSearchIndex {
  const docs = opts.scope === "storefront" ? products.filter((p) => !p.draft) : products.slice();
  const clashes = nameClashes(products);
  const names = docs.map((p) => displayName(p, { clashes }).line1);
  const codes = new Map<string, Posting[]>();
  const vocab = new Map<string, Posting[]>();
  const word = (doc: number, text: unknown, w: number, field: string, grade?: RacGrade): void => {
    for (const t of tokens(text)) if (!STOP.has(t)) push(vocab, t, { doc, w, field, grade });
  };
  /* Names, old names and houses are also indexed run together, every run of
     two or three adjacent words ("Davidoff Cool Water" -> "davidoffcool",
     "coolwater", "davidoffcoolwater"), so "tomford" and "coolwater" find what
     "tom ford" and "cool water" find. Typo tolerance then applies as to any
     word. Not for notes or tags: those are single words a buyer spells out. */
  const joined = (doc: number, text: unknown, w: number, field: string): void => {
    const ts = tokens(text).filter((t) => !STOP.has(t));
    for (let i = 0; i < ts.length; i++) {
      for (let n = 2; n <= 3 && i + n <= ts.length; n++) push(vocab, ts.slice(i, i + n).join(""), { doc, w, field });
    }
  };
  const code = (doc: number, key: unknown, w: number, field: string, grade?: RacGrade, variant?: string): void => {
    const k = codeKey(normaliseCode(key));
    if (k) push(codes, k, { doc, w, field, grade, variant });
  };

  docs.forEach((p, doc) => {
    const m = /^RA[CW] (\d{2}) \/ (\d{4})$/.exec(p.code);
    code(doc, p.code, W.code, "code");
    if (m) { code(doc, m[1]! + m[2]!, W.ffnumber, "code"); code(doc, m[2]!, W.number, "number"); }
    code(doc, p.old_primary, W.oldCode, "old_code");
    code(doc, p.old_rac_code, W.oldCode, "old_code");
    code(doc, p.shopify_handle, W.handle, "handle");
    for (const v of p.variants ?? []) {
      const g = GRADE_ALIAS.get(String(v.grade).toLowerCase()) ?? (v.grade === "MATERIAL" ? "MATERIAL" : undefined);
      code(doc, v.code, W.variant, "variant", g, v.code);
      code(doc, v.old_rac_sku, W.oldSku, "old_sku", g, v.code);
      code(doc, v.shopify_sku, W.shopifySku, "shopify_sku", g, v.code);
    }

    word(doc, names[doc], W.name, "name"); joined(doc, names[doc], W.name, "name");
    if (normaliseText(names[doc]) !== normaliseText(p.name)) { word(doc, p.name, W.registerName, "register_name"); joined(doc, p.name, W.registerName, "register_name"); }
    for (const o of p.old_names ?? []) { word(doc, o, W.registerName, "old_name"); joined(doc, o, W.registerName, "old_name"); }
    /* LD-104: old name and house are search terms in every scope. */
    if (p.reference_fragrance) { word(doc, p.reference_fragrance, W.reference, "reference"); joined(doc, p.reference_fragrance, W.reference, "reference"); }
    if (p.brand_reference) { word(doc, p.brand_reference, W.house, "house"); joined(doc, p.brand_reference, W.house, "house"); }
    const rec = p.reference_record;
    if (rec && rec.status !== "withdrawn" && rec.keyword) { word(doc, rec.keyword, W.keyword, "keyword"); joined(doc, rec.keyword, W.keyword, "keyword"); }
    for (const s of rec?.scentWords ?? []) word(doc, s, W.scentWord, "scent_word");
    for (const n of p.notes ?? []) if (n.note && n.source) word(doc, n.note, NOTE_W[n.tier] ?? W.topNote, "note");
    const type = productType(p);
    if (type && p.type) word(doc, type, W.type, "type");
    for (const t of p.mood ?? []) word(doc, t, W.tag, "mood");
    for (const t of p.season ?? []) word(doc, t, W.tag, "season");
    for (const t of p.occasion ?? []) word(doc, t, W.tag, "occasion");
    if (p.audience) word(doc, p.audience, W.audience, "audience");
    for (const a of p.accords ?? []) word(doc, a, W.accord, "accord");
    for (const a of p.accords_unverified ?? []) word(doc, a, W.accordUnverified, "accord");
    word(doc, p.category, W.category, "category");
    if (p.shop_label) word(doc, p.shop_label, W.category, "category");
    if (p.family) word(doc, p.family, W.family, "family");
    /* Handle words: the old name as a slug. LD-104 makes the old name a search
       term everywhere, so the slug's words are too. The exact handle matches
       as a code, above. */
    word(doc, p.shopify_handle, W.handleWord, "handle");
    const grades = new Set<string>(p.grades?.length ? p.grades : (p.variants ?? []).map((v) => v.grade));
    for (const g of RAC_GRADES) {
      if (!grades.has(g.grade)) continue;
      if (g.grade === "MATERIAL") { push(vocab, "material", { doc, w: W.grade, field: "grade", grade: "MATERIAL" }); continue; }
      push(vocab, g.grade.toLowerCase(), { doc, w: W.grade, field: "grade", grade: g.grade });
      push(vocab, String(g.pct), { doc, w: W.grade, field: "grade", grade: g.grade });
      for (const o of g.old) push(vocab, o.toLowerCase(), { doc, w: W.oldGrade, field: "old_grade", grade: g.grade });
    }
  });

  const vocabByLen = new Map<number, string[]>();
  for (const t of vocab.keys()) {
    const a = vocabByLen.get(t.length);
    if (a) a.push(t); else vocabByLen.set(t.length, [t]);
  }
  return { scope: opts.scope, docs, names, codes, vocab, vocabByLen };
}

/* Optimal string alignment distance, abandoned past `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = b.length;
  let prev2: number[] = [];
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[n]!;
}

/* How far a query word may be from an indexed word and still count as a typo. */
export const allowedEdits = (len: number): number => (len < 4 ? 0 : len <= 7 ? 1 : 2);

interface Acc { score: number; tokens: Set<number>; matched: Set<string>; grade?: RacGrade; variant?: string; codeHit: number; gradeWordInText?: boolean }

export interface RacSearchOptions { readonly limit?: number }

export function searchRac(index: RacSearchIndex, raw: string, opts: RacSearchOptions = {}): RacSearchHit[] {
  const limit = opts.limit ?? 50;
  const query = racQueryAlias(raw);
  const acc = new Map<number, Acc>();
  const get = (doc: number): Acc => {
    let a = acc.get(doc);
    if (!a) { a = { score: 0, tokens: new Set(), matched: new Set(), codeHit: 0 }; acc.set(doc, a); }
    return a;
  };

  /* 1. The whole query as a code. */
  const qc = codeKey(normaliseCode(query));
  const codeHits = qc ? index.codes.get(qc) : undefined;
  for (const p of codeHits ?? []) {
    const a = get(p.doc);
    if (p.w > a.codeHit) { a.codeHit = p.w; a.matched.add(p.field); if (p.grade) a.grade = p.grade; if (p.variant) a.variant = p.variant; }
  }

  /* 2. Word by word. */
  const said = readForeign(normaliseText(query)).split(" ").filter((t) => t && !STOP.has(t)), bare = said.filter((t) => !FILLER.has(t));
  const qt = bare.length ? bare : said;
  const askedGrade = qt.map((t) => GRADE_ALIAS.get(t)).find(Boolean)
    ?? (qt.length === 1 && GRADE_LETTER.has(qt[0]!) ? GRADE_LETTER.get(qt[0]!) : undefined);
  if (qt.length === 1 && GRADE_LETTER.has(qt[0]!) && !GRADE_ALIAS.has(qt[0]!)) {
    /* OQ-RAC-7: a single letter is a grade only when it is the whole query. */
    const g = GRADE_LETTER.get(qt[0]!)!;
    for (const p of index.vocab.get(g.toLowerCase()) ?? []) {
      const a = get(p.doc); a.score += p.w; a.tokens.add(0); a.matched.add("grade"); a.grade = g;
    }
  }

  qt.forEach((t, ti) => {
    const best = new Map<number, Posting & { s: number }>();
    const consider = (list: readonly Posting[] | undefined, factor: number): void => {
      for (const p of list ?? []) {
        const s = p.w * factor;
        const b = best.get(p.doc);
        if (!b || s > b.s) best.set(p.doc, { ...p, s });
      }
    };
    consider(index.vocab.get(t), 1);
    if (t.length >= 3 && !/^\d+$/.test(t)) {
      for (const [v, list] of index.vocab) if (v !== t && v.startsWith(t)) consider(list, 0.75);
    }
    const m = meaningOf(t);
    if (m.same) consider(index.vocab.get(m.same), 0.95);
    if (m.means.length) {
      const sum = new Map<number, number>();
      for (const w of m.means) { const seen = new Set<number>(); for (const p of index.vocab.get(w) ?? []) if (!seen.has(p.doc) && p.field !== "handle") { seen.add(p.doc); sum.set(p.doc, (sum.get(p.doc) ?? 0) + p.w * 0.45); } }
      const own = new Set((index.vocab.get(t) ?? []).map((p) => p.doc));
      for (const [doc, s] of sum) { const b = best.get(doc), v = Math.min(14, s); if (b && own.has(doc)) best.set(doc, { ...b, s: b.s + 14 }); else if (!b || v > b.s) best.set(doc, { doc, w: v, field: "meaning", s: v }); }
      for (const doc of own) if (!sum.has(doc)) { const b = best.get(doc)!; best.set(doc, { ...b, s: b.s + 14 }); }
    }
    const k = /^\d+$/.test(t) || m.same || m.means.length ? 0 : allowedEdits(t.length);
    if (k > 0) {
      for (let len = t.length - k; len <= t.length + k; len++) {
        for (const v of index.vocabByLen.get(len) ?? []) {
          if (v === t || v.startsWith(t)) continue;
          const d = editDistance(t, v, k);
          if (d <= k) consider(index.vocab.get(v), d === 1 ? 0.5 : 0.35);
        }
      }
    }
    for (const [doc, p] of best) {
      const a = get(doc);
      a.score += p.s; a.tokens.add(ti); a.matched.add(p.field);
      if (p.grade && GRADE_ALIAS.get(t) === p.grade) a.grade = p.grade;
      /* "klone" in a kit's NAME is a name match, not a grade request. */
      if (GRADE_ALIAS.has(t) && p.field !== "grade" && p.field !== "old_grade") a.gradeWordInText = true;
    }
  });

  if (qt.length > 1) {
    const whole = [...acc].some(([, a]) => a.tokens.size === qt.length);
    if (whole) for (const [doc, a] of [...acc]) if (a.tokens.size < qt.length && !a.codeHit) acc.delete(doc);
  }

  /* 3. Phrase: the whole normalised query inside the name or reference. */
  const phrase = qt.join(" ");
  const out: RacSearchHit[] = [];
  for (const [doc, a] of acc) {
    const p = index.docs[doc]!;
    /* A grade asked for is a filter: "aventus identical" is not a request for
       an Aventus that has no ALIKE. */
    if (askedGrade && !a.codeHit && !a.gradeWordInText) {
      const has = (p.grades?.length ? p.grades : (p.variants ?? []).map((v) => v.grade)).includes(askedGrade);
      if (!has) continue;
      a.grade = askedGrade;
    }
    let score = a.score;
    if (qt.length) {
      const coverage = a.tokens.size / qt.length;
      score *= coverage * coverage;
      if (a.tokens.size === qt.length && qt.length > 1) score += 5;
      const nameT = tokens(index.names[doc]).filter((t) => !STOP.has(t));
      const nameStr = nameT.join(" ");
      const regT = tokens(p.name).filter((t) => !STOP.has(t));
      const regStr = regT.join(" ");
      const refStr = a.matched.has("reference") ? normaliseText(p.reference_fragrance) : "";
      const houseOf = normaliseText(p.brand_reference);
      const houseStr = a.matched.has("house") ? normaliseText(p.brand_reference) : "";
      if (phrase.length > 2) {
        /* Exact name or exact reference outranks "contains". */
        if (nameStr === phrase || regStr === phrase) score += 20;
        else if (refStr === phrase || (refStr && houseOf && refStr === `${houseOf} ${phrase}`)) score += 18; /* "aventus" is Creed Aventus before it is Aventus Absolu */
        else if (houseStr === phrase) score += 15;
        else if (qt.length > 1 && (nameStr.includes(phrase) || regStr.includes(phrase))) score += 12;
        else if (qt.length > 1 && refStr.includes(phrase)) score += 10;
        /* The query IS a category or shop label: "bond", "solvent". */
        if ([p.category, p.shop_label].some((c) => c && tokens(c).filter((t) => !STOP.has(t)).join(" ") === phrase)) score += 12;
      }
      /* How much of the NAME the query accounts for: "aventus identical"
         prefers RAC Aventus to RAC Aventus Absolu. */
      if (refStr) score += 4 * Math.min(1, qt.length / refStr.split(" ").length);
      const basisT = a.matched.has("name") ? nameT : a.matched.has("register_name") ? regT : [];
      if (basisT.length) {
        const hit = basisT.filter((n) => qt.some((q) => n === q || (q.length >= 3 && n.startsWith(q)) || (allowedEdits(q.length) > 0 && editDistance(q, n, allowedEdits(q.length)) <= allowedEdits(q.length)))).length;
        score += 4 * (hit / basisT.length);
      }
    }
    score += a.codeHit;
    if (score <= 0) continue;
    out.push({
      code: p.code, score: Math.round(score * 100) / 100, draft: !!p.draft,
      ...(a.grade ? { grade: a.grade } : {}), ...(a.variant ? { variant: a.variant } : {}),
      matched: [...a.matched].sort(),
    });
  }
  out.sort((x, y) => y.score - x.score || Number(x.draft) - Number(y.draft) || (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
  return out.slice(0, limit);
}
