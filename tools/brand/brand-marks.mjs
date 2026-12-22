#!/usr/bin/env node
/* REBRAND-2: regenerate the DATA line of web/brand-marks.js, the one brand source every print path uses.
 *   node tools/brand/brand-marks.mjs
 * From the owner's logo kit of 22 Dec 2026, copied byte for byte into web/logo:
 *   raw-logo-thermal-black.svg   the letters, TM and AROMA WORKS, and the SOLID dot (one-colour thermal)
 *   raw-logo-abyss.svg           the same letters, and the ripple of the dot (raw-logo-white.svg is the same drawing in white)
 * and the capitals and digits a status band prints, taken from the Manrope Bold already in
 * web/label-pdf-font.js. Outlines are copied as they are; nothing is redrawn or simplified. No dependency. */
import { readFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const ROOT = new URL('../../', import.meta.url);
const svg = (f) => readFileSync(new URL('web/logo/' + f, ROOT), 'utf8');
const paths = (s) => [...s.matchAll(/<path([^>]*)>/g)].map((m) => ({ d: / d="([^"]+)"/.exec(m[1])[1], tf: /transform="([^"]+)"/.exec(m[1])?.[1] ?? null, stroke: /stroke="/.test(m[1]) }));
const solid = svg('raw-logo-thermal-black.svg'), abyss = svg('raw-logo-abyss.svg'), white = svg('raw-logo-white.svg');
if (white.replace('#FFFFFF', '#0E1420') !== abyss) throw new Error('raw-logo-white.svg is not raw-logo-abyss.svg in white');
const letters = paths(solid), withRipple = paths(abyss);
const ripple = withRipple.filter((p) => p.stroke);
if (ripple.length !== 1 || JSON.stringify(withRipple.filter((p) => !p.stroke)) !== JSON.stringify(letters)) throw new Error('the two logo files no longer share their letters');
const [, w, h] = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(solid);
const c = /<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/.exec(solid);
const logo = { w: +w, h: +h, dot: { x: +c[1], y: +c[2], r: +c[3] }, ripple: ripple[0].d,
  paths: letters.map((p) => { const t = /translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)/.exec(p.tf ?? ''); return t ? { d: p.d, x: +t[1], y: +t[2], k: +t[3] } : { d: p.d }; }) };

// ── the band's letters: simple TrueType glyphs -> 'M L Q Z' paths, y down from the baseline, in font units ──
const box = {}; runInNewContext(readFileSync(new URL('web/label-pdf-font.js', ROOT), 'utf8'), box);
const F = box.RaLabelPdfFont.bold, ttf = Buffer.from(F.ttf, 'base64'), tab = {};
for (let i = 0; i < ttf.readUInt16BE(4); i++) { const o = 12 + i * 16; tab[ttf.toString('latin1', o, o + 4)] = ttf.readUInt32BE(o + 8); }
const upem = ttf.readUInt16BE(tab.head + 18), long = ttf.readInt16BE(tab.head + 50) === 1;
const loca = (g) => (long ? ttf.readUInt32BE(tab.loca + g * 4) : ttf.readUInt16BE(tab.loca + g * 2) * 2);
function glyph(g) {
  if (loca(g) === loca(g + 1)) return '';
  let o = tab.glyf + loca(g); const n = ttf.readInt16BE(o); if (n < 0) throw new Error('composite glyph ' + g); o += 10;
  const ends = []; for (let i = 0; i < n; i++, o += 2) ends.push(ttf.readUInt16BE(o));
  o += 2 + ttf.readUInt16BE(o);
  const N = ends[n - 1] + 1, fl = []; while (fl.length < N) { const f = ttf[o++]; fl.push(f); if (f & 8) for (let r = ttf[o++]; r > 0; r--) fl.push(f); }
  const axis = (sh, same) => { let v = 0; return fl.map((f) => { if (f & sh) v += (f & same ? 1 : -1) * ttf[o++]; else if (!(f & same)) { v += ttf.readInt16BE(o); o += 2; } return v; }); };
  const xs = axis(2, 16), ys = axis(4, 32).map((y) => -y); let d = '', s = 0;
  for (const e of ends) {
    const P = []; for (let i = s; i <= e; i++) P.push([xs[i], ys[i], fl[i] & 1]); s = e + 1;
    const Q = []; P.forEach((p, i) => { Q.push(p); const q = P[(i + 1) % P.length]; if (!p[2] && !q[2]) Q.push([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 1]); });
    while (!Q[0][2]) Q.push(Q.shift());
    d += `M${Q[0][0]} ${Q[0][1]}`;
    for (let i = 1; i <= Q.length; i++) { const p = Q[i % Q.length]; if (p[2]) { if (i < Q.length) d += `L${p[0]} ${p[1]}`; } else { const q = Q[(i + 1) % Q.length]; d += `Q${p[0]} ${p[1]} ${q[0]} ${q[1]}`; i++; } }
    d += 'Z';
  }
  return d;
}
const glyphs = {}; for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/ ') { const g = F.cmap[ch.codePointAt(0)]; glyphs[ch] = { a: F.w[g], d: glyph(g) }; }
const out = new URL('web/brand-marks.js', ROOT), src = readFileSync(out, 'utf8');
const line = `  var DATA = ${JSON.stringify({ logo, type: { upem, cap: F.cap, glyphs } })};`;
if (!/^ {2}var DATA = .*$/m.test(src)) throw new Error('web/brand-marks.js has no DATA line');
writeFileSync(out, src.replace(/^ {2}var DATA = .*$/m, () => line));
console.log('web/brand-marks.js', line.length, 'bytes of artwork; cap', F.cap, 'upem', upem);
