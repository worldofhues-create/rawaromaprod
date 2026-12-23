/* SEARCH-ALL: WHAT THE SEARCH BOX OFFERS WHILE SOMEBODY TYPES. Pure, over the one index (search.ts).
 *   correctQuery   the query with its spelling mended, or null: a word no oil holds, or one that only a slip in the register holds, becomes
 *                  the nearest word many oils hold. Never a number, never a word that means something (search-words.ts).
 *   suggestWords   whole words and names to finish what is typed: notes, families, moods, references and oils, most oils first.
 *   lookedFor      the scent words a word like "winter" was read as, so the page can say so. */
import { allowedEdits, editDistance, normaliseText, tokens, type RacSearchIndex } from "./search.ts";
import { ALIAS, MEANS, meaningOf } from "./search-words.ts";

export type WordKind = "note" | "family" | "mood" | "reference" | "house" | "name" | "category";
export interface SuggestWord { readonly text: string; readonly kind: WordKind; readonly products: number }
interface Entry extends SuggestWord { readonly key: string; readonly words: readonly string[] }
const RANK: Record<WordKind, number> = { note: 0, family: 1, mood: 2, category: 3, reference: 4, house: 5, name: 6 };

/** Every word the box can offer, with how many oils stand behind it. `names`: line one by code; `references`: the reference a page may
 *  show, by code (cleared ones only: nothing the shop would not print is ever offered). */
export function buildWords(index: RacSearchIndex, references: ReadonlyMap<string, { readonly name: string; readonly house: string | null }>): readonly Entry[] {
  const m = new Map<string, { text: string; kind: WordKind; docs: Set<number> }>();
  const add = (kind: WordKind, raw: unknown, doc: number): void => {
    const text = String(raw ?? "").replace(/\s+/g, " ").trim(), key = normaliseText(text);
    if (key.length < 2 || key.length > 60) return;
    const id = `${kind}|${key}`, had = m.get(id);
    if (had) had.docs.add(doc); else m.set(id, { text, kind, docs: new Set([doc]) });
  };
  index.docs.forEach((p, doc) => {
    for (const n of p.notes ?? []) if (n.note && n.source) add("note", n.note, doc);
    if (p.family) add("family", p.family, doc);
    for (const x of p.mood ?? []) add("mood", x, doc);
    if (p.shop_label) add("category", p.shop_label, doc);
    add("name", String(index.names[doc] ?? "").replace(/\s+·\s+RA[CW] \d.*$/, ""), doc);
    const r = references.get(p.code);
    if (r) { add("reference", r.name, doc); if (r.house) add("house", r.house, doc); }
  });
  return [...m.values()].map((e) => { const key = normaliseText(e.text).replace(/^ra[cw] /, ""); return { text: e.text, kind: e.kind, products: e.docs.size, key, words: key.split(" ") }; });
}

export function suggestWords(words: readonly Entry[], q: string, limit = 6): SuggestWord[] {
  const typed = normaliseText(q).replace(/^ra[cw]( |$)/, ""), out: (Entry & { at: number })[] = [];
  if (typed.length < 2) return [];
  for (const e of words) {
    const at = e.key === typed ? 0 : e.key.startsWith(typed) ? 1 : e.words.some((w) => w.startsWith(typed)) ? 2 : -1;
    if (at >= 0) out.push({ ...e, at });
  }
  out.sort((a, b) => a.at - b.at || Number(a.kind === "name") - Number(b.kind === "name") || b.products - a.products || RANK[a.kind] - RANK[b.kind] || a.text.length - b.text.length || (a.key < b.key ? -1 : 1));
  const seen = new Set<string>(), done: SuggestWord[] = [];
  for (const e of out) { if (seen.has(e.key)) continue; seen.add(e.key); done.push({ text: e.text, kind: e.kind, products: e.products }); if (done.length === limit) break; }
  return done;
}

/* Words a mended spelling may become: the index's own, and the ones that carry a meaning. */
const KNOWN = [...Object.keys(MEANS), ...Object.keys(ALIAS)].filter((w) => w.length >= 4);
export function correctQuery(index: RacSearchIndex, q: string): string | null {
  const weight = (w: string): number => new Set((index.vocab.get(w) ?? []).filter((p) => p.field !== "handle").map((p) => p.doc)).size;
  let changed = false;
  const said = tokens(q).map((t) => {
    if (t.length < 4 || /\d/.test(t) || /^ra[cw]$/.test(t)) return t;
    const m = meaningOf(t);
    if (m.same || m.means.length) return t;
    const own = weight(t), max = allowedEdits(t.length);
    if (own > 3) return t;
    if (!own && [...index.vocab.keys()].some((v) => v.startsWith(t))) return t; /* still being typed */
    let best: { w: string; d: number; n: number } | null = null;
    const look = (w: string, n: number): void => {
      if (w === t || w[0] !== t[0] || n < Math.max(1, own * 20)) return;
      const d = editDistance(t, w, max);
      if (d <= max && (!best || d < best.d || (d === best.d && n > best.n))) best = { w, d, n };
    };
    for (let len = t.length - max; len <= t.length + max; len++) for (const w of index.vocabByLen.get(len) ?? []) look(w, weight(w));
    for (const w of KNOWN) look(w, 50);
    if (!best) return t;
    changed = true;
    return (best as { w: string }).w;
  });
  return changed ? said.join(" ") : null;
}

/** For each word of the query that was read by its meaning: the word, and the scent words looked for that some oil holds. */
export function lookedFor(index: RacSearchIndex, q: string): { readonly word: string; readonly means: readonly string[] }[] {
  const seen = new Set<string>();
  return tokens(q).flatMap((t) => { const m = meaningOf(t), means = m.means.filter((w) => index.vocab.has(w)).slice(0, 6); if (means.length) { const k = means.join(); if (seen.has(k)) return []; seen.add(k); }
    return means.length ? [{ word: t, means }] : m.same && index.vocab.has(m.same) ? [{ word: t, means: [m.same] }] : []; });
}
