#!/usr/bin/env node
/* RP-WRAP: regenerate the DATA line of web/pack-art.js, the pack label's own artwork, as vector outlines.
 *   node tools/brand/pack-art.mjs <RAW_AROMA_WORKS_Pictograms folder>
 *   ghs     the owner's nine GHS pictograms (01_GHS/*.png, 4096 px): the red frame and the black symbol
 *   digits  the grade number's 0, 5 and 9 in Manrope at the weight the approved label uses
 * Each is traced from the supplied picture at its edge (marching squares, half coverage) and simplified by
 * less than 0.02 mm at the size it prints. The ripple is not here: it is a formula,
 * fitted to the approved label picture, in web/shell-fluke.js.
 * Needs the repository's own Playwright Chromium, to read the pictures. */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const dir = process.argv[2]; if (!dir) throw new Error('usage: pack-art.mjs <pictogram folder>');
const ROOT = new URL('../../', import.meta.url), N = 1400;
const browser = await chromium.launch({ channel: 'chromium' }), page = await browser.newPage();

/** Alpha-weighted masks of one picture drawn N px wide: 'red' and 'black' coverage, 0-255. */
async function masks(src) {
  return page.evaluate(async ([u, N]) => {
    const im = new Image(); im.src = u; await im.decode();
    const c = document.createElement('canvas'); c.width = c.height = N; const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, N, N); g.imageSmoothingQuality = 'high'; g.drawImage(im, 0, 0, N, N);
    const d = g.getImageData(0, 0, N, N).data, red = new Uint8Array(N * N), black = new Uint8Array(N * N);
    for (let i = 0; i < N * N; i++) { const R = d[i * 4], G = d[i * 4 + 1], B = d[i * 4 + 2]; black[i] = 255 - R; red[i] = Math.min(255, Math.max(0, R - (G + B) / 2) * 1.3); }
    const s = (a) => { let o = ''; for (let i = 0; i < a.length; i += 8192) o += String.fromCharCode(...a.subarray(i, i + 8192)); return btoa(o); };
    return { red: s(red), black: s(black) };
  }, ['data:image/png;base64,' + readFileSync(src).toString('base64'), N]);
}
/** Outlines of coverage >= half: marching squares with linear edges; ink on the left, so holes run the other way. */
function trace(b64, w, h, tol) {
  const m = Buffer.from(b64, 'base64'), at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : m[y * w + x]), T = 127.5, next = new Map();
  const edge = (x, y, e) => { const L = (a, b) => (T - a) / (b - a); // e: 0 top, 1 right, 2 bottom, 3 left of the cell x..x+1, y..y+1
    return e === 0 ? [x + L(at(x, y), at(x + 1, y)), y] : e === 1 ? [x + 1, y + L(at(x + 1, y), at(x + 1, y + 1))] : e === 2 ? [x + L(at(x, y + 1), at(x + 1, y + 1)), y + 1] : [x, y + L(at(x, y), at(x, y + 1))]; };
  const id = (x, y, e) => (e === 0 ? `h${x},${y}` : e === 2 ? `h${x},${y + 1}` : e === 3 ? `v${x},${y}` : `v${x + 1},${y}`);
  const SEG = { 1: [[3, 2]], 2: [[2, 1]], 3: [[3, 1]], 4: [[1, 0]], 5: [[3, 0], [1, 2]], 6: [[2, 0]], 7: [[3, 0]], 8: [[0, 3]], 9: [[0, 2]], 10: [[0, 1], [2, 3]], 11: [[0, 1]], 12: [[1, 3]], 13: [[1, 2]], 14: [[2, 3]] };
  for (let y = -1; y < h; y++) for (let x = -1; x < w; x++) {
    const c = (at(x, y) > T ? 8 : 0) | (at(x + 1, y) > T ? 4 : 0) | (at(x + 1, y + 1) > T ? 2 : 0) | (at(x, y + 1) > T ? 1 : 0);
    for (const [a, b] of SEG[c] ?? []) next.set(id(x, y, a), [id(x, y, b), edge(x, y, a)]);
  }
  const rings = [];
  while (next.size) { const s = next.keys().next().value; let k = s; const r = []; while (next.has(k)) { const [n, p] = next.get(k); next.delete(k); r.push(p); k = n; } if (r.length > 6) rings.push(r); }
  const dp = (p) => { // Douglas-Peucker on an open run
    if (p.length < 3) return p; const [a, b] = [p[0], p.at(-1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]); let D = 0, I = 0;
    for (let i = 1; i < p.length - 1; i++) { const q = p[i], d = L ? Math.abs((b[0] - a[0]) * (a[1] - q[1]) - (a[0] - q[0]) * (b[1] - a[1])) / L : Math.hypot(q[0] - a[0], q[1] - a[1]); if (d > D) { D = d; I = i; } }
    return D <= tol ? [a, b] : dp(p.slice(0, I + 1)).slice(0, -1).concat(dp(p.slice(I))); };
  return rings.map((r) => { let f = 0, D = 0; r.forEach((p, i) => { const d = Math.hypot(p[0] - r[0][0], p[1] - r[0][1]); if (d > D) { D = d; f = i; } }); return dp(r.slice(0, f + 1)).slice(0, -1).concat(dp(r.slice(f).concat([r[0]])).slice(0, -1)); }).filter((r) => r.length > 2 && Math.abs(r.reduce((a, p, i) => { const q = r[(i + 1) % r.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) > 24);
}
/** Rings -> 'M L Z' path in a 1000-unit box, or cropped to its own ink with the box reported. */
const f = (v) => Math.round(v * 10) / 10;
function pathOf(rings, x0, y0, k) { return rings.map((r) => r.map((p, i) => (i ? 'L' : 'M') + f((p[0] - x0) * k) + ' ' + f((p[1] - y0) * k)).join('') + 'Z').join(''); }
function box(rings) { const X = rings.flat().map((p) => p[0]), Y = rings.flat().map((p) => p[1]); const lo = (a) => a.reduce((m, v) => Math.min(m, v)), hi = (a) => a.reduce((m, v) => Math.max(m, v)); return [lo(X), lo(Y), hi(X), hi(Y)]; }

const ghs = {};
for (const file of readdirSync(dir + '/01_GHS').sort()) {
  const m = await masks(`${dir}/01_GHS/${file}`), red = trace(m.red, N, N, 0.9), black = trace(m.black, N, N, 0.9);
  const [x0, y0, x1] = box(red), k = 1000 / (x1 - x0);
  ghs[file.slice(0, 5)] = { frame: pathOf(red, x0, y0, k), symbol: pathOf(black, x0, y0, k) };
}
const digits = {}, font = readFileSync(new URL('web/ui-contract/fonts/manrope-latin.woff2', ROOT)).toString('base64');
for (const ch of '059') {
  const g = await page.evaluate(async ([ch, font]) => {
    const face = new FontFace('M', `url(data:font/woff2;base64,${font})`, { weight: '200 800' }); await face.load(); document.fonts.add(face);
    const c = document.createElement('canvas'); c.width = 1200; c.height = 1200; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 1200, 1200); g.fillStyle = '#000'; g.font = '260 1000px M'; g.fillText(ch, 100, 1000);
    const d = g.getImageData(0, 0, 1200, 1200).data; let o = ''; for (let i = 0; i < d.length; i += 4) o += String.fromCharCode(255 - d[i]); return { m: btoa(o), a: g.measureText(ch).width };
  }, [ch, font]);
  digits[ch] = { a: f(g.a), d: pathOf(trace(g.m, 1200, 1200, 0.35), 100, 1000, 1) }; // 1000 units to the em, y down from the baseline
}
await browser.close();
const out = new URL('web/pack-art.js', ROOT), src = readFileSync(out, 'utf8'), line = `  var DATA = ${JSON.stringify({ ghs, digits })};`;
writeFileSync(out, src.replace(/^ {2}var DATA = .*$/m, () => line));
console.log(line.length, 'bytes', Object.entries(ghs).map(([k, v]) => k + ' ' + (v.frame.length + v.symbol.length)).join(', '));
