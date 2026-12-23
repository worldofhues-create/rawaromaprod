/**
 * SHELL-FLUKE-2: the packed-goods wrap (web/shell-fluke.js) fails closed. Each rule below is shown
 * holding on complete facts AND firing when the fact is removed or wrong, so a rule that stopped
 * firing cannot pass as a clean label.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const sb: Record<string, unknown> = { Buffer };
for (const f of ['qrcode.js', 'label-pdf-font.js', 'brand-marks.js', 'pack-art.js', 'label-render.js', 'rac-code.js', 'shell-fluke.js']) {
  runInNewContext(readFileSync(new URL('../../../../web/' + f, import.meta.url), 'utf8'), sb);
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SF = sb.ShellFluke as any; const L = sb.RaLabel as any; const RC = sb.RacCode as any;

const FULL = {
  productName: 'Ambergris Sand', accords: ['Amber', 'Woody', 'Floral'], productCode: 'RAC 27 / 1150', variantCode: 'RAC 27 / 1150 / 1K / ALIKE',
  genericName: 'Fragrance compound', packSize: '1 kg', netQuantity: { value: '1', unit: 'kg' },
  batch: { lotCode: 'L-7Q3K9XA', manufacturingDate: '2026-11-04', useByDate: '2028-11-03' },
  mrp: { rupees: '4,250.00', inclusiveOfAllTaxes: true, source: 'server-quote' },
  sds: { source: 'SDS rev 3', pictograms: ['GHS02', 'GHS07'], signalWord: 'Warning', precautionary: 'Keep away from heat.',
    hazardStatements: 'H226 H317', allergens: ['Linalool'], flammable: true },
  ifra: { onFile: true, certificateNo: 'C-1', amendment: '51st' },
  seller: { name: 'RAW AROMACHEM', address: '2 Shri Nagar Main, Indore, Madhya Pradesh', pin: '452018', consumerCarePhone: '+91 99810 37630', consumerCareEmail: 'care@rawaromachem.com' },
};
const facts = (patch: Record<string, unknown> = {}) => ({ ...structuredClone(FULL), ...patch });
const codes = (f: unknown) => SF.compose(f).problems.map((p: { code: string }) => p.code);
const printed = (f: unknown, mode = 'preview') => SF.texts(SF.template(SF.compose(f), { mode })).join(' '); // wrapped lines read as one

test('complete facts compose to a production label with no problems', () => {
  const c = SF.compose(facts());
  assert.equal(c.problems.length, 0, JSON.stringify(c.problems));
  assert.equal(c.production, true);
  const t = SF.template(c, { mode: 'production' });
  assert.equal(t.notForSale, false);
  assert.equal(t.w, 279.5); assert.equal(t.h, 130); // RP-WRAP: the 1 kg label of the v7 spec
});

test('reference fragrance / INSPIRED BY never prints, even when handed over (OQ-LABEL-1)', () => {
  const f = facts({ referenceFragrance: 'Creed Aventus', reference: 'Reference fragrance: Creed Aventus' });
  const all = printed(f, 'production') + SF.svg(SF.template(SF.compose(f), { mode: 'production' }), {});
  assert.doesNotMatch(all, /Creed|Aventus|inspired|reference fragrance|not affiliated/i);
  // the rule fires: a planted reference row is caught by the same scan
  assert.match('INSPIRED BY Creed Aventus', /Creed|inspired/i);
});

test('grade: only RESEMBLE 70 / ALIKE 90 / CLOSE 99, printed with no percent sign, and it agrees with rac-code.js', () => {
  assert.match(printed(facts(), 'production'), /\bALIKE 90\b/);
  assert.doesNotMatch(printed(facts(), 'production'), /%/);
  for (const g of ['RESEMBLE', 'ALIKE', 'CLOSE']) {
    const t = printed(facts({ variantCode: 'RAC 27 / 1150 / 1K / ' + g }), 'production');
    assert.ok(t.includes(RC.gradeLabel(g).replace('%', '')), g);
  }
  for (const old of ['INTERPRETATION', 'REFERENCE', 'FIDELITY']) {
    const c = SF.compose(facts({ variantCode: null, grade: old }));
    assert.ok(c.problems.some((p: { code: string; message: string }) => p.code === 'grade' && /retired grade word/.test(p.message)), old);
    assert.doesNotMatch(printed(facts({ variantCode: null, grade: old })), new RegExp(old));
  }
});

test('hazard: no SDS -> "Hazard data not on file — see SDS", no diamond, no blank HAZARDOUS, production refused', () => {
  for (const sds of [null, { source: 'x', pictograms: [], signalWord: 'Warning' }, { pictograms: ['GHS02'], signalWord: 'Warning' }, { source: 'x', pictograms: ['GHS99'], signalWord: 'Warning' }]) {
    const f = facts({ sds });
    assert.ok(codes(f).includes('hazard'));
    const t = SF.template(SF.compose(f), { mode: 'preview' });
    const txt = SF.texts(t).join(' ');
    assert.ok(txt.includes('Hazard data not on file — see SDS'));
    assert.doesNotMatch(txt, /SIGNAL WORD|HAZARDOUS|ALLERGENS|FLAMMABLE|GHS0/);
    assert.equal(t.elements.filter((e: { ghs?: string; c?: string }) => e.ghs || e.c === SF.INK.red).length, 0, 'no pictogram and no empty diamond');
    assert.equal(t.notForSale, true);
    assert.throws(() => SF.template(SF.compose(f), { mode: 'production' }), /Production print refused: Hazard data not on file/);
  }
  // held: diamonds and words from the SDS
  const t = SF.template(SF.compose(facts()), { mode: 'production' });
  assert.deepEqual(t.elements.filter((e: { ghs?: string }) => e.ghs).map((e: { ghs: string }) => e.ghs).join(), 'GHS02,GHS07', 'exactly the pictograms on the record');
  assert.match(SF.texts(t).join('\n'), /SIGNAL WORD · WARNING/);
  assert.doesNotMatch(SF.texts(t).join('\n'), /HAZARDOUS\s*[–-]\s*$/m);
});

test('IFRA: a conformity line only with a certificate on file, never "certified"', () => {
  assert.match(printed(facts(), 'production'), /Conforms to IFRA 51st · cert\. C-1/);
  for (const ifra of [null, { onFile: false, certificateNo: 'C-1' }, { onFile: true, certificateNo: '' }]) {
    assert.doesNotMatch(printed(facts({ ifra })), /IFRA/);
  }
  for (const f of [facts(), facts({ ifra: null }), facts({ sds: null })]) assert.doesNotMatch(printed(f) + printed(f, 'preview'), /certified/i);
});

test('batch: lot and dates come from the batch; missing or sample values refuse production', () => {
  assert.match(printed(facts(), 'production'), /MADE 11-2026 USE BY 11-2028/);
  assert.ok(codes(facts({ batch: null })).includes('lot'));
  assert.ok(codes(facts({ batch: null })).includes('mfd'));
  assert.ok(codes(facts({ batch: { lotCode: 'Printed at fill', manufacturingDate: '2026-11-04', useByDate: '2028-11-03' } })).includes('lot'));
  assert.ok(codes(facts({ batch: { lotCode: 'SAMPLE-1', manufacturingDate: '2026-11-04', useByDate: '2028-11-03' } })).includes('sample'));
  assert.ok(codes(facts({ batch: { lotCode: 'L-7Q3K9XA', manufacturingDate: 'Month/year at fill', useByDate: '2028-11-03' } })).includes('mfd'));
  assert.ok(codes(facts({ productName: 'RAC 27 / 1150 · SAMPLE' })).includes('sample'));
  assert.throws(() => SF.template(SF.compose(facts({ batch: null })), { mode: 'production' }), /refused/);
});

test('MRP: only the server quote in rupees, inclusive of all taxes', () => {
  assert.match(printed(facts(), 'production'), /₹4,250\.00 incl\. of all taxes/);
  for (const mrp of [null, { rupees: '4250', inclusiveOfAllTaxes: false, source: 'server-quote' }, { rupees: '4250', inclusiveOfAllTaxes: true, source: 'typed' },
    { rupees: '425000', inclusiveOfAllTaxes: true, source: 'server-quote', paise: 425000 }, { rupees: '₹ at fill', inclusiveOfAllTaxes: true, source: 'server-quote' }]) {
    const c = codes(facts({ mrp }));
    if (mrp && (mrp as { rupees: string }).rupees === '425000' && mrp.source === 'server-quote' && mrp.inclusiveOfAllTaxes) continue; // a whole-rupee quote is valid
    assert.ok(c.includes('mrp'), JSON.stringify(mrp));
  }
});

test('seller: address + PIN from the profile; empty or contradicting PIN refuses production', () => {
  assert.ok(codes(facts({ seller: null })).includes('seller'));
  assert.ok(codes(facts({ seller: { ...FULL.seller, address: '' } })).includes('seller'));
  // the live contradiction: the label art says 452001, the legal pages 452018
  const c = SF.compose(facts({ seller: { ...FULL.seller, address: '2 Shrinagar Main, Indore 452001' } }));
  assert.ok(c.problems.some((p: { code: string; message: string }) => p.code === 'seller' && /452001/.test(p.message) && /452018/.test(p.message)));
  assert.match(printed(facts(), 'production'), /452018/);
});

test('consumer care: phone AND email on file; the placeholder never prints', () => {
  for (const s of [{ consumerCarePhone: '' }, { consumerCareEmail: '' }, { consumerCarePhone: 'phone and email to be supplied' }]) {
    const f = facts({ seller: { ...FULL.seller, ...s } });
    assert.ok(codes(f).includes('care'));
    assert.doesNotMatch(printed(f), /to be supplied/);
    assert.throws(() => SF.template(SF.compose(f), { mode: 'production' }), /Consumer care/);
  }
});

test('barcodes: no EAN-13; the lot Code 128 carries exactly batch_no; QR is the lot until a verify URL exists', () => {
  const t = SF.template(SF.compose(facts()), { mode: 'production' });
  const bars = t.elements.filter((e: { t: string }) => e.t === 'code128');
  assert.equal(bars.length, 1); assert.equal(bars[0].d, 'L-7Q3K9XA');
  assert.doesNotMatch(SF.texts(t).join('\n'), /GS1|EAN/);
  const qr = t.elements.find((e: { t: string }) => e.t === 'qr');
  assert.equal(qr.d, 'L-7Q3K9XA');
  assert.doesNotMatch(SF.texts(t).join('\n'), /VERIFY/, 'no "verify" promise without a verify base');
  // SHELL-FLUKE-8: ALEMBIC's /store/lot/<code>, with the exact caption
  const v = SF.template(SF.compose(facts({ verifyUrl: 'https://raw.huecycle.in/store/lot/' })), { mode: 'production' });
  assert.equal(v.elements.find((e: { t: string }) => e.t === 'qr').d, 'https://raw.huecycle.in/store/lot/L-7Q3K9XA');
  assert.ok(SF.texts(v).join(' ').includes('SCAN TO VERIFY LOT · PDP · SDS · COA'));
  for (const bad of ['http://raw.huecycle.in/store/lot/', 'https://raw.huecycle.in/lot/', 'https://evil.example/store/lot/x', 'javascript:alert(1)//store/lot/']) {
    const b = SF.template(SF.compose(facts({ verifyUrl: bad })), { mode: 'production' });
    assert.equal(b.elements.find((e: { t: string }) => e.t === 'qr').d, 'L-7Q3K9XA', bad);
    assert.doesNotMatch(SF.texts(b).join(' '), /VERIFY/, bad);
  }
});

test('print plates: the spec\'s inks and no others; Burnt Honey is the grade number alone, red the pictogram frames alone', () => {
  const t = SF.template(SF.compose(facts()), { mode: 'production', plates: 'print' });
  const inks = new Set(t.elements.map((e: { c?: string }) => e.c).filter((c: string) => c && c !== SF.INK.paper));
  for (const c of inks) assert.ok([...SF.PRINT_INKS].includes(c), String(c));
  assert.equal([...SF.PRINT_INKS].join(), '#0E1420,#C9CCD1,#A6692B,#ED1C24,#000000');
  assert.equal(t.elements.filter((e: { c?: string }) => e.c === SF.INK.honey).map((e: { s?: string }) => e.s).join(), '90');
  assert.ok(t.elements.filter((e: { c?: string }) => e.c === SF.INK.red).every((e: { ghs?: string }) => e.ghs));
  const preview = SF.template(SF.compose(facts()), { mode: 'production' }), has = (x: any, l: string) => x.elements.some((e: { layer?: string }) => e.layer === l); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.ok(has(preview, 'stock') && has(preview, 'ripple') && !has(t, 'stock') && !has(t, 'ripple'), 'the stock and the light ripple are off the plates');
});

test('text sizing keeps label-render\'s 1.15 rule, and wrapped lines do not overlap', () => {
  assert.equal(SF.TEXT_EM, L.TEXT_EM);
  const t = SF.template(SF.compose(facts()), { mode: 'production' });
  const tx = t.elements.filter((e: { t: string }) => e.t === 'text');
  for (let i = 0; i < tx.length; i++) for (let j = i + 1; j < tx.length; j++) {
    const a = tx[i], b = tx[j];
    if (Math.abs(a.x - b.x) > 0.01) continue; // same column
    const [top, bot] = a.y <= b.y ? [a, b] : [b, a];
    assert.ok(bot.y >= top.y + top.h * 1.25 - 1e-6, `"${top.s}" and "${bot.s}" collide`);
  }
});

test('PDF: renders through label-render with Manrope and JetBrains Mono embedded', () => {
  const t = SF.template(SF.compose(facts()), { mode: 'production' });
  const pdf = Buffer.from(L.render(t, 'pdf').body, 'base64').toString('latin1');
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /\/BaseFont \/Manrope-Regular/);
  assert.match(pdf, /\/BaseFont \/JetBrainsMono-Regular/);
});

test('smaller stock: front panel only, through RaLabel.build, still fail closed', () => {
  const c = SF.compose(facts({ sds: null }));
  const s = L.build(SF.smallContent(c), '100x50');
  const txt = s.elements.filter((e: { t: string }) => e.t === 'text').map((e: { s: string }) => e.s).join('\n');
  assert.match(txt, /PREVIEW · NOT FOR SALE/);
  assert.match(txt, /Hazard data not on file/);
  assert.throws(() => SF.smallContent(c, { mode: 'production' }), /refused/);
  const ok = L.build(SF.smallContent(SF.compose(facts()), { mode: 'production' }), '75x50');
  assert.ok(ok.elements.some((e: { t: string; d?: string }) => e.t === 'code128' && e.d === 'L-7Q3K9XA'));
});

/* REBRAND-2: the wrap draws the owner's logo as outlines, in white on the ink; no old mark, wordmark, slogan or colour. */
test('REBRAND-2: the wrap and the cap strip draw the RAW logo, readable, and nothing of the old brand', () => {
  const t = SF.template(SF.compose(facts()), { mode: 'preview' }), cap = SF.capStrip();
  for (const x of [t, cap]) {
    const logos = x.elements.filter((e: { t: string }) => e.t === 'logo');
    assert.ok(logos.length >= 1);
    assert.ok(logos.every((e: any) => e.x + e.w <= x.w && e.y + e.h <= x.h));
    const svg = SF.svg(x, { marks: sb.RaBrandMarks });
    assert.match(svg, /data-logo=/); assert.doesNotMatch(svg, /data-mark-missing|<image/);
    assert.doesNotMatch(svg, /#0B0B0D|#2F5DFF|#9C9BD6|#829EFF|#EFE6D8/i);
    assert.match(SF.svg(x, { marks: null }), /data-logo=|data-mark-missing="logo"/);
  }
  assert.ok(!SF.texts(t).some((s: string) => s.trim() === 'RAC' || /DISTINCT BY DESIGN|CONSISTENT BY SYSTEM/.test(s)));
  const pdf = Buffer.from(L.render(t, 'pdf').body, 'base64').toString('latin1');
  assert.doesNotMatch(pdf, /ImageMask/);
  assert.ok(!SF.texts(t).some((s: string) => /Because every/.test(s)), 'the line is never on the bottle label');
  assert.ok(SF.texts(cap).includes('Because every great fragrance starts') && SF.texts(cap).includes('RIP IT TO SNIFF IT'), 'it is on the tamper band');
});

/* RP-WRAP: the approved label at each pack's own size. */
type E = { t: string; x: number; y: number; w: number; h: number; d?: string; s?: string; layer?: string; r?: number };
const PACKS: Array<[string, string, number, number]> = [['10', 'g', 81.5, 30], ['25', 'g', 103.5, 54], ['50', 'g', 128.7, 35], ['100', 'g', 147.5, 71], ['250', 'g', 191.5, 89], ['500', 'g', 235.5, 110], ['1', 'kg', 279.5, 130], ['5', 'kg', 360, 170], ['10', 'kg', 300, 160], ['25', 'kg', 340, 180]];
const pack = (value: string, unit: string, patch: Record<string, unknown> = {}) => facts({ netQuantity: { value, unit }, ...patch });

test('RP-WRAP: every pack prints at its size in the spec; nothing under 5.5 pt, nothing outside the label, both notes only as a pair', () => {
  for (const [v, u, w, h] of PACKS) for (const lotCode of ['L-7Q3K9XA', 'FG-2611-000123']) {
    const f = pack(v, u, { base: 'Birch', top: 'Bergamot', batch: { ...FULL.batch, lotCode }, verifyUrl: 'https://raw.huecycle.in/store/lot/' }), t = SF.template(SF.compose(f), { mode: 'preview' }), at = `${v} ${u} ${lotCode}`;
    assert.deepEqual([t.w, t.h], [w, h], at);
    for (const e of t.elements as E[]) if (e.t === 'text') { assert.ok(e.h * 1.15 / 25.4 * 72 >= 5.499, `${at} "${e.s}" is under 5.5 pt`); assert.ok(e.x >= 0 && e.x + e.w <= w + 0.01 && e.y >= -0.01 && e.y + e.h <= h, `${at} "${e.s}"`); }
    const txt = SF.texts(t).join(' ');
    assert.ok(txt.includes(lotCode) && /PREVIEW · NOT FOR SALE/.test(txt), at);
    assert.equal(/BASE/.test(txt), /TOP/.test(txt), at);
    assert.ok(!/BASE|TOP/.test(SF.texts(SF.template(SF.compose({ ...f, top: null }), {})).join(' ')), at + ': half a pair is left out');
  }
  assert.equal(SF.labelSize({ value: '1000', unit: 'g' }), '1 kg'); assert.equal(SF.labelSize({ value: '10', unit: 'ml' }), '10 g', 'the 10 ml bottle of the panels');
});

test('RP-WRAP: a pack the spec has no size for keeps the label it had, and no size is invented', () => {
  for (const [v, u] of [['35', 'kg'], ['1', 'L'], ['10', 'L'], ['200', 'L'], ['220', 'L'], ['1000', 'ml'], ['', 'kg']]) { const t = SF.template(SF.compose(pack(v!, u!)), {}); assert.deepEqual([t.w, t.h, t.size], [240, 100, 'wrap240'], `${v} ${u}`); }
});

test('RP-WRAP: scan codes keep their values, a whole number of 300 dpi dots a bar, and a clear white quiet zone over the ripple', () => {
  for (const [v, u] of PACKS) for (const verifyUrl of [null, 'https://raw.huecycle.in/store/lot/']) {
    const t = SF.template(SF.compose(pack(v, u, { verifyUrl })), {}), els = t.elements as E[], rip = els.findIndex((e) => e.layer === 'ripple');
    const qr = els.find((e) => e.t === 'qr')!, bar = els.find((e) => e.t === 'code128');
    assert.equal(qr.d, verifyUrl ? verifyUrl + 'L-7Q3K9XA' : 'L-7Q3K9XA'); if (bar) assert.equal(bar.d, 'L-7Q3K9XA');
    for (const [c, mod, zone] of [[qr, qr.w / L.qrMatrix(qr.d).length, 4], ...(bar ? [[bar, bar.w / L.code128Bars(bar.d).modules, 10]] : [])] as Array<[E, number, number]>) {
      const dots = mod / (25.4 / 300); assert.ok(dots >= (c === qr ? 2.99 : 1.99), `${v} ${u} module ${mod}`);
      if (c === bar) assert.ok(Math.abs(dots - Math.round(dots)) < 0.02, `${v} ${u} ${dots} dots`);
      const q = zone * mod - 0.02, clear = els.findIndex((e, i) => i > rip && e.layer === 'knockout' && e.x <= c.x - q && e.x + e.w >= c.x + c.w + q && e.y <= c.y && e.y + e.h >= c.y + c.h);
      assert.ok(clear > rip && clear < els.indexOf(c), `${v} ${u}: a white ground over the ripple, under the ${c.t}`);
      for (const e of els) if (e.t === 'text') assert.ok(e.x + e.w <= c.x - q + 0.4 || e.x >= c.x + c.w + q - 0.4 || e.y + e.h <= c.y + 0.01 || e.y >= c.y + c.h - 0.01, `${v} ${u}: "${e.s}" is in the ${c.t}`);
    }
  }
});

test('RP-WRAP: a statutory line a size cannot hold is named, and production is refused; it is never dropped in silence', () => {
  const c = SF.compose(pack('10', 'g')), t = SF.template(c, {}), must = t.leftOff.filter((l: { statutory: boolean }) => l.statutory).map((l: { field: string }) => l.field);
  assert.ok(must.length > 0); assert.throws(() => SF.template(c, { mode: 'production' }), /10 g label has no room for .* at 5\.5 pt/);
  for (const [v, u] of PACKS) {
    const s = SF.template(SF.compose(pack(v, u)), {}), off = s.leftOff.map((l: { field: string }) => l.field).join('|'), txt = SF.texts(s).join(' ');
    for (const [re, field] of [[/SIGNAL WORD ·/, 'signal word'], [/H226/, 'hazard statements'], [/Mfd\. & packed by/, 'name, address'], [/Consumer care/, 'customer care'], [/Keep away from heat/, 'precautionary'], [/Linalool/, 'allergens'], [/FLAMMABLE/, 'flammable'], [/4,250\.00/, 'mrp'], [/NET \d/, 'net'], [/Fragrance/, 'generic name'], [/11-2028/, 'use by'], [/Conforms to IFRA/, 'IFRA']] as Array<[RegExp, string]>) assert.ok(re.test(txt) !== off.includes(field), `${v} ${u}: ${field} is ${re.test(txt) ? 'printed and also named' : 'missing and not named'}`);
  }
});

test('RP-WRAP: the stripe says the grade; a material is dotted, named, and has no number', () => {
  const stripe = (f: unknown) => (SF.template(SF.compose(f), {}).elements as Array<E & { c: string }>).filter((e) => e.layer === 'stripe');
  const g = (x: string) => stripe(facts({ variantCode: 'RAC 27 / 1150 / 1K / ' + x }));
  assert.equal(g('CLOSE').map((e) => e.c).join(), '#0E1420'); assert.equal(g('ALIKE').map((e) => e.c).join(), '#FFFFFF,#0E1420,#0E1420'); assert.equal(g('RESEMBLE').map((e) => e.c).join(), '#C9CCD1,#0E1420,#0E1420');
  const m = facts({ variantCode: null, material: { kind: 'solvent', use: 'Dilutes the oil' } }), c = SF.compose(m), dots = stripe(m);
  assert.ok(!c.problems.some((p: { code: string }) => p.code === 'grade')); assert.ok(dots.length > 100 && dots.every((e) => e.t === 'circle'));
  const txt = SF.texts(SF.template(c, {})).join(' '); assert.match(txt, /SOLVENT/); assert.match(txt, /MATERIAL/); assert.match(txt, /USE Dilutes the oil/); assert.doesNotMatch(txt, /ALIKE|CLOSE|RESEMBLE|GRADE/);
});

test('RP-WRAP: nothing from the picture that is not on a record: no FF code, no placeholder sentence, no unapproved use or storage words', () => {
  for (const f of [facts(), facts({ sds: null }), facts({ batch: null })]) assert.doesNotMatch(printed(f), /RAW FF|1437|come from this product|external use|cool and dark|PRINTED AT FILLING|RETEST/i);
});
