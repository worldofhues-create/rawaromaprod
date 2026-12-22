/**
 * REBRAND-2: the RAW logo and the QC status bands on every label, in every printer language, from the one
 * brand source (web/brand-marks.js). What a scanner reads must be exactly what it read before, no quiet zone
 * may be entered, and a status that is not PASS or REJECT must never look like either.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = (p: string) => readFileSync(new URL('../../../../' + p, import.meta.url), 'utf8');
/* eslint-disable @typescript-eslint/no-explicit-any */
function load(files: string[]): any { const sb: any = { Buffer }; for (const f of files) runInNewContext(read('web/' + f), sb); return sb; }
const sb = load(['qrcode.js', 'label-pdf-font.js', 'brand-marks.js', 'label-render.js']);
const L = sb.RaLabel, B = sb.RaBrandMarks, bare = load(['qrcode.js', 'label-pdf-font.js', 'label-render.js']).RaLabel;
const BRAND = 'RESEARCH-LED AROMA WORKS';
const qc = (title: string) => ({ brand: BRAND, title, code: 'OB-2026-0042', lines: [['Batch', 'OB-2026-0042'], ['Inspected', '2026-12-20']] });
const el = (t: any, k: string) => t.elements.find((e: any) => e.t === k);
const body = (t: any, lang: string, dpi = 203) => { const o = L.render(t, lang, { dpi }); return o.encoding === 'base64' ? Buffer.from(o.body, 'base64').toString('latin1') : o.body; };
const SIZES = ['38x25', '50x25', '75x50', '100x50', '100x100', '100x150', '62mm'];
const LONG = 'Midnight Oud Imperiale & Bergamot di Calabria Absolue';

/** ZPL ^GFA graphics as rows of dots, by the ^FX comment before each. */
function graphics(zpl: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const m of zpl.matchAll(/\^FX([^^]*)\^FS\n\^FO\d+,\d+\^GFA,(\d+),(\d+),(\d+),([0-9A-F]+)\^FS/g)) {
    const [, name, a, b, bpr, hex] = m;
    assert.equal(Number(a), hex!.length / 2); assert.equal(a, b); assert.equal(hex!.length % (Number(bpr) * 2), 0);
    out[name!] = hex!.match(new RegExp(`.{${Number(bpr) * 2}}`, 'g'))!.map((r) => r.match(/../g)!.map((h) => parseInt(h, 16).toString(2).padStart(8, '0')).join(''));
  }
  return out;
}
const ink = (rows: string[]) => rows.join('').split('1').length - 1;

test('the logo in the brand source is the owner\'s kit, unchanged: letters, dot and ripple', () => {
  const solid = read('web/logo/raw-logo-thermal-black.svg'), src = read('web/brand-marks.js');
  const paths = [...solid.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(paths.length, 3);
  for (const d of paths) assert.ok(src.includes(JSON.stringify(d)), 'each outline is copied byte for byte');
  assert.ok(src.includes(/ d="([^"]+)" fill="none" stroke/.exec(read('web/logo/raw-logo-abyss.svg'))![1]!));
  assert.deepEqual({ ...B.COLOUR }, { abyss: '#0E1420', white: '#FFFFFF', silver: '#C9CCD1', gunmetal: '#2B2F34', black: '#000000', honey: '#A6692B' });
});

test('every label from 75 mm up carries the logo at a readable width, never the typed name; both scan codes are what they were', () => {
  for (const size of SIZES) for (const c of [{ brand: BRAND, title: LONG, code: 'U-1234-2', lines: [['Size', '100 g'], ['Lot', 'FG-2611-014'], ['QC', 'APPROVED'], ['Hazard', 'UN1266']] }, qc('QC 1 PASSED')]) {
    const t = L.build(c, size), logo = el(t, 'logo');
    if (!['38x25', '50x25'].includes(size)) {
      assert.ok(logo && logo.w >= B.LOGO_MIN_W, size);
      assert.ok(!t.elements.some((e: any) => e.s === BRAND), size);
    } else assert.ok(logo || t.elements.some((e: any) => e.s === BRAND), `${size}: no room, so the name stays in words`);
    const plain = L.build({ ...c, brand: undefined, title: 'X' }, size); // the same record with no brand and no status
    for (const k of ['code128', 'qr']) { assert.equal(el(t, k)?.d, el(plain, k)?.d, `${size} ${k}`); }
    for (const e of t.elements) assert.ok(e.x >= 0 && e.y >= 0 && e.x + (e.w ?? 0) <= t.w + 0.01 && e.y + (e.h ?? 0) <= t.h + 0.01, `${size} ${JSON.stringify(e)}`);
  }
});

test('nothing enters a scan code or its quiet zone', () => {
  for (const size of SIZES) for (const title of ['QC RELEASED', 'QC HOLD', 'QC REJECTED', 'READY FOR QC', 'BATCH', LONG]) {
    const t = L.build(qc(title), size);
    for (const k of t.elements.filter((e: any) => e.t === 'qr' || e.t === 'code128')) {
      const side = (k.t === 'qr' ? 4 : 10) * k.m;
      for (const e of t.elements.filter((x: any) => x.t !== 'qr' && x.t !== 'code128')) {
        const above = e.y + e.h <= k.y + 0.4, below = e.y >= k.y + k.h - 0.01; // text height is its cap: a descender may touch the row
        assert.ok(above || below || e.x + e.w <= k.x - Math.min(side, 1.5) + 0.01 || e.x >= k.x + k.w + side - 0.01, `${size} "${title}": ${JSON.stringify(e)} against ${k.t}`);
      }
    }
  }
});

test('QC stickers: one family; PASS solid, HOLD striped, REJECT outlined and crossed, anything else its own word', () => {
  const want: Record<string, [string, string]> = { 'QC RELEASED': ['pass', 'PASS'], 'QC APPROVED': ['pass', 'PASS'], 'QC 1 PASSED': ['pass', 'PASS'], 'QC HOLD': ['hold', 'HOLD'], 'ON HOLD': ['hold', 'HOLD'],
    'QC REWORK': ['hold', 'REWORK'], QUARANTINE: ['hold', 'QUARANTINE'], 'QC REJECTED': ['reject', 'REJECT'], 'READY FOR QC': ['plain', 'READY FOR QC'] };
  const share: Record<string, number> = {};
  for (const [title, [k, word]] of Object.entries(want)) {
    const t = L.build(qc(title), '100x50'), b = el(t, 'band');
    assert.deepEqual([b.k, b.s], [k, word], title);
    const layers = B.band(b.k, b.s, b.x, b.y, b.w, b.h);
    const tallest = Math.max(...t.elements.filter((e: any) => e.t === 'text').map((e: any) => e.h), el(t, 'logo').h * 0.81);
    assert.ok(layers.cap > tallest, `${title}: the status word (${layers.cap}) is the largest thing (${tallest})`);
    const g = graphics(body(t, 'zpl'))[`STATUS ${word}`]!; assert.ok(g, title);
    share[title] = ink(g) / g.join('').length;
  }
  assert.ok(share['QC RELEASED']! > 0.8, 'PASS is mostly black');
  assert.ok(share['QC REJECTED']! < 0.5 && share['READY FOR QC']! < 0.35, 'REJECT and READY are mostly white');
  for (const other of ['BATCH', 'MACERATING', 'PASS', 'constructor', LONG]) assert.equal(el(L.build(qc(other), '100x50'), 'band'), undefined, other);
  assert.equal(el(L.build({ ...qc('QC RELEASED'), brand: 'SOMEONE ELSE' }, '100x50'), 'band'), undefined);
});

test('Checked by: the name on the record, else a blank line to sign, never an invented name', () => {
  const blank = L.build(qc('QC RELEASED'), '100x50'), i = blank.elements.findIndex((e: any) => e.s === 'Checked by:');
  assert.ok(i > 0); assert.equal(blank.elements[i + 1].t, 'line');
  const named = L.build({ ...qc('QC RELEASED'), lines: [['Checked by', 'Asha Verma']] }, '100x50');
  assert.ok(named.elements.some((e: any) => e.s === 'Checked by: Asha Verma')); assert.equal(el(named, 'line'), undefined);
});

test('every printer language draws the same dots, and none sends a byte its text encoding would break', () => {
  for (const dpi of [203, 300]) for (const title of ['QC 1 PASSED', 'QC HOLD', 'QC REJECTED']) {
    const t = L.build(qc(title), '100x50'), dpmm = Math.round(dpi / 25.4), z = body(t, 'zpl', dpi), G = graphics(z);
    assert.equal(Object.keys(G).length, 2, 'the logo and the band');
    for (const [lang, re] of [['tspl', /^BAR (\d+),(\d+),(\d+),(\d+)\r?$/gm], ['epl', /^LO(\d+),(\d+),(\d+),(\d+)$/gm]] as Array<[string, RegExp]>) {
      const out = body(t, lang, dpi);
      assert.ok([...out].every((c) => c.charCodeAt(0) < 128), lang + ' is ASCII');
      for (const [e, name] of [[el(t, 'logo'), 'RAW LOGO'], [el(t, 'band'), 'STATUS ' + el(t, 'band').s]] as Array<[any, string]>) {
        const w = Math.round(e.w * dpmm), h = Math.round(e.h * dpmm), x0 = Math.round(e.x * dpmm), y0 = Math.round(e.y * dpmm);
        const grid = Array.from({ length: h }, () => new Array(w).fill('0'));
        for (const m of out.matchAll(re)) { const [x, y, bw, bh] = m.slice(1).map(Number) as [number, number, number, number];
          for (let r = y; r < y + bh; r++) for (let c = x; c < x + bw; c++) if (r >= y0 && r < y0 + h && c >= x0 && c < x0 + w) grid[r - y0]![c - x0] = '1'; }
        assert.deepEqual(grid.map((r) => r.join('')), G[name]!.map((r) => r.slice(0, w)), `${lang} ${name} ${dpi}`);
      }
    }
  }
});

test('ESC/POS: each raster image declares exactly the bytes it carries and fits a 58 mm roll', () => {
  const b = Buffer.from(L.render(L.build(qc('QC HOLD'), '62mm'), 'escpos').body, 'base64');
  let n = 0;
  for (let i = 0; i + 8 < b.length; i++) if (b[i] === 0x1d && b[i + 1] === 0x76 && b[i + 2] === 0x30 && b[i + 3] === 0) {
    const bpr = b.readUInt16LE(i + 4), h = b.readUInt16LE(i + 6); n++;
    assert.ok(bpr <= 48 && h > 0); i += 8 + bpr * h; assert.equal(b[i], 0x0a, 'the line feed after the image');
  }
  assert.equal(n, 2);
});

test('without the brand file the name and the status print as words in every language', () => {
  const stored = L.build(qc('QC REJECTED'), '100x50');
  for (const t of [stored, bare.build(qc('QC REJECTED'), '100x50')]) for (const lang of L.LANGUAGES) {
    const o = bare.render(t, lang), s = o.encoding === 'base64' ? Buffer.from(o.body, 'base64').toString('latin1') : o.body;
    if (lang !== 'pdf') { assert.match(s, /RESEARCH-LED AROMA WORKS/, lang); assert.match(s, /REJECT/, lang); }
    assert.doesNotMatch(s, /undefined|NaN|\^GFA/, lang);
  }
});

test('a stored job with the old typed name gets the logo when it is reprinted, and still says REPRINT', () => {
  for (const brand of ['RAW AROMA CHEM', 'RESEARCH-LED AROMA WORKS', 'RAW']) {
    const t = L.build({ ...qc('BATCH'), brand, reprint: true }, '100x50');
    assert.ok(el(t, 'logo')); assert.ok(t.elements.some((e: any) => e.s === 'REPRINT')); assert.ok(!t.elements.some((e: any) => e.s === brand));
  }
  assert.ok(L.build({ ...qc('BATCH'), brand: 'PREVIEW' }, '100x50').elements.some((e: any) => e.s === 'PREVIEW'), 'any other brand line is still text');
});

test('A4 documents: logo top left, name and number top right, one Lab Silver line, footer, and no fact cut', () => {
  const goods = 'UN1266 · PERFUMERY PRODUCTS with flammable solvents · Class 3 · PG III · lot FG-2611-014; '.repeat(6).trim();
  const t = L.build({ brand: BRAND, title: 'DG DECLARATION', code: 'SHP-SO1234', lines: [['Number', '(blank: not held here)'], ['goods', goods], ['lotsWithoutCoa', 'FG-1'], ...Array.from({ length: 17 }, (_, i) => [`Carton ${i}`, `CTN-${i}`])] }, 'a4');
  const text = t.elements.filter((e: any) => e.t === 'text').map((e: any) => e.s);
  assert.ok(text.join(' ').includes(goods), 'the whole goods description prints, wrapped');
  assert.ok(text.includes('CTN-16')); assert.ok(text.includes('Lots without COA')); assert.ok(!text.some((s: string) => s.endsWith('…')));
  assert.equal(el(t, 'logo').x, 14); assert.equal(el(t, 'logo').v, 'ripple');
  assert.equal(t.elements.filter((e: any) => e.t === 'line').map((e: any) => e.c).join(), '#C9CCD1');
  assert.ok(text.includes('Page 1 of 1') && text.includes('Research-led Aroma Works · 2, Shrinagar Main, Indore, Madhya Pradesh 452018') && text.includes('+91 86299 12883 · hello@rawaromaworks.com · rawaromaworks.com'));
  assert.equal(el(t, 'qr').d, 'SHP-SO1234'); assert.equal(el(t, 'code128').d, 'SHP-SO1234');
  for (const e of t.elements) assert.ok(e.x + e.w <= 210.01 && e.y + e.h <= 297.01);
});

test('the page loads the brand source before everything that prints, and no print path keeps old artwork, names or colours', () => {
  const html = read('web/index.html'), at = (f: string) => html.indexOf(`src="/${f}"`);
  assert.ok(at('brand-marks.js') > 0);
  for (const f of ['doc-format.js', 'shell.js', 'ws-mfg.js', 'ws-produce.js', 'ws-floor.js', 'label-render.js', 'shell-fluke.js']) assert.ok(at('brand-marks.js') < at(f), f);
  assert.match(read('web/sw.js'), /'\/brand-marks\.js'/);
  for (const f of ['brand-marks.js', 'label-render.js', 'shell-fluke.js', 'doc-format.js']) assert.doesNotMatch(read('web/' + f), /data:image|rac-icon|rac-wordmark|#0B0B0D|#2F5DFF|#141413|#66665E/i, f);
  assert.doesNotMatch(read('tools/print-agent/agent.mjs'), /RAW AROMA CHEM/);
  for (const f of ['web/brand-marks.js', 'web/doc-format.js', 'web/shell.js', 'web/ws-mfg.js', 'web/ws-produce.js', 'web/shell-fluke.js', 'backend/api/src/notify/mail-html.ts', 'backend/api/src/notify/email-notifier.service.ts', 'tools/labels/shell-fluke-preview.mjs']) assert.doesNotMatch(read(f), /rawaromachem|99810|84350/i, f);
});
