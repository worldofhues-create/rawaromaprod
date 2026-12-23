/* SEARCH-ALL (owner, 23 Dec 2026: "search to work for season, mood, olfactory, reference fragrance, product name, product code, discovery
 * set keyword, relative keywords, auto correction ... nobody should be lost"): WHAT A BUYER'S WORD MEANS IN THE REGISTER'S WORDS. Pure.
 *
 * The register holds notes, families, moods and names. A buyer types "winter", "date", "chandan", "samples". Three tables turn one into
 * the other:
 *   MEANS   a word that is not a note: the notes and families people mean by it. The register holds no season, so "winter" is answered by
 *           scent words, and the page says which words were looked for. It is never a claim that an oil is made for winter.
 *   ALIAS   another name for the same thing: a spelling, or Hindi; French, Spanish and German names are search-foreign.ts.
 *   PLACES  words that ask for a page, not an oil: samples, delivery, returns, trade. */
import { FOREIGN_NOTES } from "./search-foreign.ts";
const list = (s: string): readonly string[] => s.split(" ");
const WINTER = list("amber vanilla oud cinnamon tobacco leather tonka benzoin incense clove"), SUMMER = list("bergamot lemon grapefruit neroli marine mint lime mandarin coconut fresh");
const SPRING = list("peony freesia rose green violet lily jasmine floral pear"), AUTUMN = list("patchouli sandalwood cedar fig cinnamon tobacco plum nutmeg woody");
const CLEAN = list("aldehydes cotton musk soap lavender fresh"), SWEET = list("vanilla caramel praline honey sugar tonka chocolate gourmand");
const EVENING = list("oud amber leather vanilla tuberose patchouli"), WORK = list("bergamot cedar vetiver iris lavender tea musk");
const SEA = list("marine calone seaweed ambergris aquatic coconut salt");
export const MEANS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  winter: WINTER, winters: WINTER, cold: WINTER, christmas: list("cinnamon clove orange incense pine fir vanilla"), warm: list("amber vanilla cinnamon benzoin tonka spicy"),
  summer: SUMMER, summers: SUMMER, hot: SUMMER, spring: SPRING, autumn: AUTUMN, fall: AUTUMN, monsoon: list("vetiver patchouli green moss earth water"), rain: list("vetiver moss earth water green"), rainy: list("vetiver moss earth water green"),
  clean: CLEAN, laundry: CLEAN, detergent: CLEAN, soapy: CLEAN, shower: CLEAN, baby: list("musk talc milk violet iris"), powdery: list("iris violet heliotrope musk talc"), powder: list("iris violet heliotrope musk talc"),
  sweet: SWEET, dessert: SWEET, sugary: SWEET, edible: SWEET, candy: SWEET, bakery: list("vanilla caramel almond cinnamon praline"), cake: list("vanilla caramel almond"), creamy: list("sandalwood coconut milk vanilla"),
  night: EVENING, evening: EVENING, party: EVENING, club: EVENING, wedding: list("rose oud saffron jasmine tuberose"), romantic: list("rose vanilla jasmine musk"), sexy: list("musk amber vanilla oud"),
  office: WORK, work: WORK, daily: WORK, everyday: WORK, casual: WORK, gym: list("mint lemon marine lavender"), sport: list("mint lemon marine grapefruit"), sporty: list("mint lemon marine grapefruit"),
  sea: SEA, ocean: SEA, beach: SEA, aqua: SEA, water: list("marine calone aquatic water"), citrusy: list("lemon bergamot orange grapefruit lime mandarin"), citrus: list("lemon bergamot orange grapefruit lime mandarin"),
  smoky: list("smoke birch incense guaiac leather cade"), smoke: list("birch incense guaiac leather cade"), wood: list("cedar sandalwood vetiver oud woody"), earthy: list("patchouli vetiver moss oakmoss earth"),
  floral: list("rose jasmine tuberose peony violet ylang"), flower: list("rose jasmine tuberose peony violet ylang"), flowers: list("rose jasmine tuberose peony violet ylang"), flowery: list("rose jasmine tuberose peony violet ylang"),
  fruity: list("apple peach raspberry pineapple pear currant"), spicy: list("cardamom cinnamon pepper clove saffron nutmeg"), spice: list("cardamom cinnamon pepper clove saffron nutmeg"), herbal: list("lavender sage rosemary basil thyme"),
  oriental: list("amber oud vanilla incense benzoin"), arabic: list("oud amber saffron rose musk"), arabian: list("oud amber saffron rose musk"), attar: list("oud rose sandalwood musk"), attars: list("oud rose sandalwood musk"), gourmand: SWEET,
  spa: list("eucalyptus lavender mint tea bamboo"), relaxing: list("lavender chamomile sandalwood vanilla"), forest: list("pine fir cedar moss cypress"), garden: list("rose jasmine grass green geranium"),
});
export const ALIAS: Readonly<Record<string, string>> = Object.freeze({
  santal: "sandalwood", sandalo: "sandalwood", oranger: "neroli", gaiac: "guaiac", tuberosa: "tuberose", bois: "woods", madera: "woods", holz: "woods",
  gulab: "rose", chandan: "sandalwood", sandal: "sandalwood", mogra: "jasmine", chameli: "jasmine", khus: "vetiver", khas: "vetiver", kesar: "saffron", zafran: "saffron", elaichi: "cardamom", dalchini: "cinnamon", laung: "clove", adrak: "ginger", pudina: "mint", tulsi: "basil",
  nimbu: "lemon", santra: "orange", mosambi: "citrus", aam: "mango", nariyal: "coconut", anar: "pomegranate", tambaku: "tobacco", chai: "tea", shahad: "honey", badam: "almond", loban: "frankincense", kapoor: "camphor", kamal: "lotus", kewda: "pandan", mitti: "earth", agar: "oud", bakhoor: "incense", dhoop: "incense", itr: "attar", ittar: "attar", doodh: "milk",
  aoud: "oud", oudh: "oud", ud: "oud", agarwood: "oud", ambroxan: "ambroxan", tonka: "tonka", mandarine: "mandarin", vetyver: "vetiver", muguet: "lily", ylang: "ylang", olibanum: "frankincense", blackcurrant: "currant", passionfruit: "passion",
  man: "men", male: "men", mens: "men", gents: "men", him: "men", boys: "men", woman: "women", female: "women", womens: "women", ladies: "women", her: "women", girls: "women", girl: "women",
});
const PHRASES = Object.entries(FOREIGN_NOTES).filter(([k]) => k.includes(" ")).sort(([a], [b]) => b.length - a.length);
/** A name of several words in another language, read as the note: "fleur d'oranger" is orange blossom. `q` is normalised text. */
export function readForeign(q: string): string {
  let s = ` ${q} `;
  if (q.includes(" ")) for (const [k, en] of PHRASES) if (s.includes(` ${k} `)) s = s.replace(` ${k} `, ` ${en} `);
  return s.trim();
}
/** The register's words for one of the buyer's, or none. */
export function meaningOf(token: string): { readonly means: readonly string[]; readonly same: string | null } {
  const same = ALIAS[token] ?? (FOREIGN_NOTES[token] ? FOREIGN_NOTES[token]!.split(" ").at(-1)! : null);
  return { means: MEANS[token] ?? (same ? MEANS[same] ?? [] : []), same };
}
export type SearchPlace = "panels" | "kits" | "application" | "grades" | "shipping" | "returns" | "track" | "documents" | "trade" | "circle" | "custom" | "offers" | "moods" | "contact" | "materials" | "questions";
/* Word by word, or the start of a word from three letters. */
const PLACES: readonly (readonly [SearchPlace, string])[] = [
  ["panels", "sample samples sampler tester testers trial discovery panel panels set sets box vial vials 10ml mini small try smell"], ["kits", "kit kits combo gift gifts bundle starter"],
  ["application", "candle candles soap incense agarbatti dhoop detergent shampoo lotion bodywash roomspray diffuser freshener cosmetic haircare skincare handwash"],
  ["grades", "grade grades close alike resemble 99 95 90 70 quality percentage difference"], ["shipping", "ship shipping delivery deliver courier dispatch days cod freight export international"], ["returns", "return returns refund refunds damaged leaked exchange replace broken"],
  ["track", "track tracking order orders awb invoice"], ["documents", "coa sds msds ifra tds gcms certificate document documents safety datasheet"], ["trade", "trade wholesale bulk b2b dealer distributor reseller gst business manufacturer credit"],
  ["circle", "circle loyalty points reward rewards birthday refer referral member membership"], ["custom", "custom customise customize bespoke formulate formulation private label perfumer own"], ["offers", "offer offers coupon discount promo sale deal code"],
  ["moods", "mood moods collection collections occasion season seasons"], ["contact", "contact call phone whatsapp address email help support visit store"], ["materials", "solvent solvents dpg ethanol alcohol carrier fixative fixatives base bases bottle bottles packaging molecule aromachemical chemicals"],
  ["questions", "faq question questions how dilute mix longevity lasting maturation shelf"],
];
/** The pages a query asks for, best first. */
export function placesFor(tokens: readonly string[]): SearchPlace[] {
  const score = PLACES.map(([place, words], i) => { const w = new Set(words.split(" ")); return { place, i, n: tokens.reduce((a, t) => a + (w.has(t) ? 2 : t.length >= 4 && [...w].some((x) => x.startsWith(t)) ? 1 : 0), 0) }; });
  if (/\b10 ?ml\b/.test(tokens.join(" "))) score[0]!.n += 2;
  return score.filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.i - b.i).slice(0, 3).map((x) => x.place);
}
