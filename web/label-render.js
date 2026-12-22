/* RAW AROMA — one label template definition, many printers (web/label-render.js), lane pf-c,
 * production-floor plan section 2 and 12.4.
 *
 * A label is defined ONCE, as a template in millimetres:
 *   { v: 1, size, w, h, reprint, elements: [
 *       { t: 'text',    x, y, w, h, s, b }      h = cap height in mm, b = bold
 *       { t: 'code128', x, y, w, h, d }         Code 128 (set B)
 *       { t: 'qr',      x, y, w, h, m, d }      QR (model 2, ECC M), m = module mm (SCAN-1)
 *       { t: 'line',    x, y, w, h }            a filled rule
 *       { t: 'logo',    x, y, w, h, v }         the RAW logo (REBRAND-2), v 'solid' (default) | 'ripple'
 *       { t: 'band',    x, y, w, h, k, s }      a QC status band, k pass | hold | reject | plain, s its word
 *   ] }
 * and rendered to the printer's own language:
 *   zpl     Zebra (and ZPL emulation on TSC, Honeywell, Godex, TVS)
 *   tspl    TSC TSPL/TSPL2
 *   epl     Eltron/Zebra EPL2
 *   escpos  receipt printers (Epson TM-T82, TVS RP 3160), base64 bytes
 *   pdf     any office printer, base64 bytes
 *   html    the browser fallback, so the floor never stops when the agent is down
 *
 * The server builds the template (build) and stores it on the print job; the print agent
 * (tools/print-agent) and this page both render that same stored template. A reprint is marked
 * REPRINT in every language, even if the template's own banner was dropped.
 *
 * REBRAND-2: the logo and the bands are outlines from web/brand-marks.js. The PDF and the browser draw
 * them as shapes; the printer languages get dots made here at the head's own resolution: ^GFA in ZPL,
 * GS v 0 in ESC/POS, and black boxes (BAR, LO) in TSPL and EPL, whose bitmap commands take raw bytes that
 * a text job cannot carry. If brand-marks.js did not load, the name and the status word print as text.
 *
 * Pure: no DOM, no network. UMD so the page (window.RaLabel), the agent and the tests (require)
 * load this one file.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RaLabel = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  'use strict';

  /** Plan 12.4 label sizes, mm. 62 mm is continuous: its length follows the content. */
  var SIZES = {
    '38x25': { w: 38, h: 25, name: '38 × 25 mm (vials, 10 ml)' },
    '50x25': { w: 50, h: 25, name: '50 × 25 mm (vials, sample tubes)' },
    '75x50': { w: 75, h: 50, name: '75 × 50 mm (100 ml - 1 kg, hand-off)' },
    '100x50': { w: 100, h: 50, name: '100 × 50 mm (raw lot, bin, rack)' },
    '100x100': { w: 100, h: 100, name: '100 × 100 mm (drums, carton contents)' },
    '100x150': { w: 100, h: 150, name: '100 × 150 mm / 4×6" (carton, courier)' },
    '62mm': { w: 62, h: null, continuous: true, name: '62 mm continuous (Brother)' },
    'a4': { w: 210, h: 297, name: 'A4 sheet (office printer)' }
  };
  var LANGUAGES = ['zpl', 'tspl', 'epl', 'escpos', 'pdf', 'html'];

  /* Code 128 bar/space widths, values 0..106 (106 = stop). */
  var CODE128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 ' +
    '123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 ' +
    '131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 ' +
    '213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 ' +
    '112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 ' +
    '421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112').split(' ');

  /** Set-B values with start, check and stop.
   *  STAGE-2-RP (b): a character outside ASCII 32..126 used to be encoded as '?', so the bars said
   *  something the text beside them did not and a scanner read a code that is no lot's. Set B cannot
   *  carry it, so nothing is encoded: the caller gets a sentence (build() and codesHtml() already
   *  refuse such a code before they reach here; this is the encoder holding the same line). */
  function code128Values(data) {
    var vals = [104];
    var s = String(data);
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 32 || c > 126) {
        throw new Error('This code cannot be printed as a barcode: character ' + (i + 1) + ' of ' + JSON.stringify(s) +
          ' is not one a Code 128 barcode can carry. Nothing was printed in its place.');
      }
      vals.push(c - 32);
    }
    var sum = 104;
    for (var j = 1; j < vals.length; j++) sum += j * vals[j];
    vals.push(sum % 103);
    vals.push(106);
    return vals;
  }
  /** Bars as [startModule, widthModules] runs, plus the total width in modules (no quiet zone). */
  function code128Bars(data) {
    var vals = code128Values(data), bars = [], pos = 0;
    vals.forEach(function (v) {
      var p = CODE128[v];
      for (var k = 0; k < p.length; k++) {
        var w = Number(p[k]);
        if (k % 2 === 0) bars.push([pos, w]);
        pos += w;
      }
    });
    return { bars: bars, modules: pos };
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function r2(v) { return Math.round(v * 100) / 100; }
  /* FONT-RP-4: font size per mm of element height. Lines are pitched at 1.25 h, so a line's
   * descender plus the next line's cap must fit in 1.25 h. Manrope's cap is 0.72 em and its
   * descender 0.30 em: 1.02 em * 1.15 = 1.17 h, leaving a gap. The old 1.4 (cap 1.0 h) put
   * 1.43 h of glyph into 1.25 h -- the descender of one line struck the caps of the next, in
   * Arial too (1.30 h), and visibly in Manrope. */
  var TEXT_EM = 1.15;

  function fit(s, widthMm, hMm) {
    var max = Math.max(3, Math.floor(widthMm / (hMm * 0.62)));
    s = String(s == null ? '' : s);
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  /* SCAN-1 (owner: "we need both QR and barcode"). Every label carries a Code 128 AND a QR with the
   * SAME payload, which is only the opaque id (L-7Q3K9XA, a bin code, a carton code): never a name, a
   * CAS number or a percentage, so build() refuses anything that is not letters, digits
   * and hyphens. Module sizes are whole printer dots at 203 dpi (0.125 mm), the coarsest head sold:
   *   Code 128 narrow bar 0.5 / 0.375 / 0.25 mm (0.25 = 2 dots is the floor), bars >= 5 mm tall,
   *            10-module quiet zone each side (ISO/IEC 15417);
   *   QR       module 0.5 / 0.375 mm (0.375 = 3 dots is the floor for a phone camera), ECC M,
   *            4-module quiet zone.
   * The label edge counts as quiet zone (the stock is white to the edge). If both cannot fit at those
   * floors (38 x 25 mm: the Code 128 alone is wider than the label), the label prints the QR plus the
   * code as text, and the template's `codes.note` says why, so nobody has to rediscover it. */
  var BAR_X = [0.5, 0.375, 0.25], QR_X = [0.5, 0.375], BAR_MIN_H = 5, GAP = 1.5, CODE_TEXT_H = 2;
  var OPAQUE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/; // shipment numbers carry the SO's own case
  function qrLib() {
    if (typeof qrcode === 'function') return qrcode; // eslint-disable-line no-undef
    if (typeof require === 'function') { try { return require('./qrcode.js'); } catch (e) { /* below */ } }
    throw new Error('qrcode.js must load before label-render.js.');
  }
  /** The QR module matrix (rows of booleans), ECC M, smallest version that holds the data. */
  function qrMatrix(data) {
    var q = qrLib()(0, 'M'); q.addData(String(data)); q.make();
    var n = q.getModuleCount(), rows = [];
    for (var r = 0; r < n; r++) { var row = []; for (var c = 0; c < n; c++) row.push(q.isDark(r, c)); rows.push(row); }
    return rows;
  }

  /* REBRAND-2: the names the house has printed as text. A stored job reprinted today carries an older one;
   * the reprint gets the logo, like a new label. Any other brand line prints as the text it is. */
  var HOUSE_RE = /^(RESEARCH-LED AROMA WORKS|RAW AROMA ?CHEM|RAW)$/i, HOUSE_TEXT = 'RESEARCH-LED AROMA WORKS';
  function brandOrNull() {
    return typeof RaBrandMarks !== 'undefined' ? RaBrandMarks : (typeof self !== 'undefined' && self.RaBrandMarks ? self.RaBrandMarks : null);
  }

  /**
   * content: { brand?, title, lines: [[label, value]...], code?, footer?, reprint?, banner?, stripe? }
   *   stripe: the pack label's grade stripe at the foot, 'close' | 'alike' | 'resemble' | 'material'
   * Returns the template. Nothing in it is invented: it carries only what the caller passed.
   * A house brand prints as the logo; a title that is a QC status (brand-marks.js) prints as its band,
   * and a QC label with no Checked by on the record gets a blank line to sign.
   */
  function build(content, size) {
    var S = SIZES[size];
    if (!S) throw new Error('Unknown label size "' + size + '". Sizes: ' + Object.keys(SIZES).join(', '));
    var c = content || {};
    var code = c.code === undefined || c.code === null || c.code === '' ? null : String(c.code);
    if (code !== null && !OPAQUE_RE.test(code)) throw new Error('A label code must be the opaque id only (letters, digits, hyphens; no spaces or symbols), not "' + code + '".');
    var lines = (c.lines || []).filter(function (l) { return l && l[1] !== undefined && l[1] !== null && String(l[1]) !== ''; });
    var B = house(c) ? brandOrNull() : null;
    if (B && size === 'a4') return buildDocument(c, code, lines, B);
    if (c.stripe && !S.continuous) { // RP-WRAP: the stripe takes the foot; if a scan code would lose its place, it goes
      var foot = r2(S.h * 0.045), full0 = layout(c, S, size, code, lines, B, null, 0), up = {}; for (var sk in S) up[sk] = S[sk]; up.h = r2(S.h - foot - 1.6);
      var ts = layout(c, up, size, code, lines, B, null, 0);
      if (!ts.over && (!full0.codes || full0.codes.code128 === ts.codes.code128)) { ts.h = S.h; ts.elements = ts.elements.concat(stripe(c.stripe, S.w, r2(S.h - foot - 0.8), foot)); delete ts.over; return ts; }
    }
    var st = B ? B.status(c.title) : null, t = null;
    // The band as tall as the label allows while both scan codes keep the sizes and rules they had without it.
    if (st) {
      var full = layout(c, S, size, code, lines, B, null, 0);
      var tall = S.w <= 50 ? [6, 5, 4] : S.w <= 75 ? [10, 8, 6] : (S.h || 0) >= 100 ? [22, 16, 12] : [13, 11, 9];
      for (var i = 0; i < tall.length && !t; i++) {
        var o = layout(c, S, size, code, lines, B, st, tall[i]);
        if (!o.over && (!full.codes || !full.codes.code128 || o.codes.code128)) t = o;
      }
      t = t || full; // too small for a band at all: the status stays the bold title it was
    } else t = layout(c, S, size, code, lines, B, null, 0);
    delete t.over;
    return t;
  }

  /** The grade stripe in one colour, from rules every printer has. Lab Silver has no dots of its own: fine uprights. */
  function stripe(kind, W, y, h) {
    var out = [], bar = function (x, yy, w, hh) { out.push({ t: 'line', x: r2(x), y: r2(yy), w: r2(w), h: r2(hh) }); }, x;
    if (kind === 'close') { bar(0, y, W, h); return out; }
    if (kind === 'material') { for (x = 0.5; x + 0.5 < W; x += 1.5) { bar(x, y, 0.5, 0.5); bar(x, y + h - 0.5, 0.5, 0.5); } return out; }
    bar(0, y, W, 0.25); bar(0, y + h - 0.25, W, 0.25);
    if (kind === 'resemble') for (x = 0.5; x + 0.25 < W; x += 1) bar(x, y + 0.25, 0.25, h - 0.5);
    return out;
  }

  /** One label. st + bandH: the status band across the top, the rest of the label under it. */
  function layout(c, S, size, code, lines, B, st, bandH) {
    var W = S.w, m = W <= 50 ? 1.2 : W <= 75 ? 2 : 3;
    var top0 = st ? m + bandH + (W <= 50 ? 0.6 : 1.5) : m; // where the label under the band starts
    var title = st && (st.word === String(c.title) || c.title === 'ON HOLD') ? null : c.title; // the band already says exactly this
    var sign = !!(st && st.sign && !lines.some(function (l) { return /^checked by$/i.test(String(l[0])); }));
    var rest = (c.reprint ? 1.2 : 0) + (c.banner ? 1.2 : 0) + (title ? 1.4 : 0) + lines.length + (sign ? 1.3 : 0) + (c.footer ? 0.8 : 0);
    var units = rest + (c.brand ? 0.9 : 0);
    var pitchK = 1.25, MIN_FH = 1.4;
    var minText = Math.max(units, 0) * MIN_FH * pitchK;
    var els = [], codes = code === null ? null : { code128: true, qr: true, note: null };
    if (st) els.push({ t: 'band', x: r2(m), y: r2(m), w: r2(W - 2 * m), h: r2(bandH), k: st.kind, s: st.word });

    // ── choose where the codes go (heights are only bounded on fixed-size labels) ──
    var L = null;
    if (code !== null) {
      var bars = code128Bars(code).modules, qn = qrMatrix(code).length, HU = S.continuous ? Infinity : S.h - m - top0;
      for (var li = 0; li < 2 && !L; li++) {
        for (var bi = 0; bi < BAR_X.length && !L; bi++) {
          for (var qi = 0; qi < QR_X.length && !L; qi++) {
            var bx = BAR_X[bi], qx = QR_X[qi], bw = bars * bx, qw = qn * qx;
            var bq = Math.max(m, 10 * bx), qq = Math.max(m, 4 * qx);
            if (li === 0) { // row: text above, then [Code 128 | QR] side by side
              var gap = Math.max(10 * bx, 4 * qx);
              if (bq + bw + gap + qw + qq > W + 1e-9) continue;
              var band = Math.max(qw, BAR_MIN_H);
              if (band + CODE_TEXT_H * pitchK + minText > HU + 1e-9) continue;
              L = { kind: 'row', bx: bx, qx: qx, bw: bw, qw: qw, bq: bq, gap: gap, band: band };
            } else { // corner: QR top right beside the text, Code 128 full width underneath
              if (bq + bw + bq > W + 1e-9) continue;
              if (qw + GAP + BAR_MIN_H + CODE_TEXT_H * pitchK > HU + 1e-9) continue;
              if (minText > HU - BAR_MIN_H - GAP - CODE_TEXT_H * pitchK + 1e-9) continue;
              L = { kind: 'corner', bx: bx, qx: qx, bw: bw, qw: qw, bq: bq, qq: qq };
            }
          }
        }
      }
      if (!L) { // QR plus the code as text
        var qx0 = QR_X[QR_X.length - 1], qw0 = qn * qx0, need = 2 * Math.max(m, 10 * BAR_X[BAR_X.length - 1]) + bars * BAR_X[BAR_X.length - 1];
        L = { kind: 'qr', qx: qx0, qw: qw0, qq: Math.max(m, 4 * qx0) };
        codes = { code128: false, qr: true, note: 'Code 128 for ' + code + ' needs ' + r2(need) + ' mm at the ' + BAR_X[BAR_X.length - 1] +
          ' mm minimum bar (quiet zones included); this label is ' + W + ' mm wide. Printed: QR plus the code as text.' };
      }
    }

    // ── the text block ──
    var tx = m, tw = W - 2 * m, textH, H0 = S.continuous ? Infinity : S.h - m - top0;
    if (!L) textH = H0;
    else if (L.kind === 'row') textH = H0 - L.band - CODE_TEXT_H * pitchK - 0.5;
    else if (L.kind === 'corner') { tw = W - m - L.qw - L.qq - GAP; textH = H0 - BAR_MIN_H - GAP - CODE_TEXT_H * pitchK; }
    else { tw = W - m - L.qw - L.qq - GAP; textH = H0; }
    var codeU = L && L.kind === 'qr' ? 1.2 : 0, y = top0;

    /* REBRAND-2: the logo beside the text, or above it, as large as leaves every line its place, and never
     * under the width at which AROMA WORKS is readable. Where even that does not fit (a vial label with a
     * full record), the name prints as text, as it did. */
    var typed = house(c) && !B ? HOUSE_TEXT : c.brand, tUnits = units + codeU;
    if (B) {
      var strs = (title ? [String(title)] : []).concat(lines.map(function (l) { return l[0] + ': ' + l[1]; }), c.footer ? [String(c.footer)] : []);
      var cut = function (w, h) { return strs.filter(function (s) { return s.length > Math.floor(w / (h * 0.62)); }).length; };
      var fh0 = S.continuous ? 3.2 : clamp(textH / Math.max(tUnits, 1) / pitchK, MIN_FH, 7), was = cut(tw, fh0), put = null;
      var want = st ? (S.h >= 100 ? [30, 24, 20, 18] : [20, 18]) : W >= 100 && S.h >= 100 ? [40, 34, 28, 24, 20, 18] : W >= 100 ? [26, 24, 22, 20, 18] : [24, 22, 20, 18];
      for (var wi = 0; wi < want.length && !put; wi++) {
        var lw = want[wi], lh = lw * B.LOGO_K, side = tw - lw - 2.5;
        if (!S.continuous && W >= 75 && S.h < 100 && lh <= textH && side >= 40 && (rest + codeU) * MIN_FH * pitchK <= textH && cut(side, MIN_FH) <= was) put = { side: true, w: lw, h: lh };
        else if (lw <= tw && (S.continuous || lh + 1 + (rest + codeU) * MIN_FH * pitchK <= textH)) put = { side: false, w: lw, h: lh };
      }
      if (put) {
        els.push({ t: 'logo', x: r2(m), y: r2(y), w: r2(put.w), h: r2(put.h) });
        typed = null; tUnits = rest + codeU;
        if (put.side) { tx = m + put.w + 2.5; tw -= put.w + 2.5; } else { y += put.h + 1; textH -= put.h + 1; }
      } else typed = HOUSE_TEXT;
    }
    var fh = S.continuous ? 3.2 : clamp(textH / Math.max(tUnits, 1) / pitchK, MIN_FH, W >= 100 ? 5 : 7);
    /* A long name or reason takes a second line, in type as large as the space allows, before it is shrunk or cut. */
    function rows(s, h) {
      s = String(s); var need = s.length * h * 0.62;
      return !B || need * 0.8 <= tw ? [s] : fold(s, tw, h);
    }
    if (B && !S.continuous) {
      var fixed = tUnits - (title ? 1.4 : 0) - lines.length;
      for (var f2 = fh; f2 >= MIN_FH; f2 -= 0.05) {
        var u = fixed + (title ? 1.4 * rows(title, f2 * 1.4).length : 0) + lines.reduce(function (a, l) { return a + rows(l[0] + ': ' + l[1], f2).length; }, 0);
        if (u * f2 * pitchK <= textH + 1e-9) break;
      }
      if (f2 >= MIN_FH) fh = f2; else rows = function (s) { return [s]; };
    }
    function text(s, h, bold, x, w) {
      var ww = w === undefined ? tw : w, n = String(s).length;
      var hh = n * h * 0.62 > ww ? Math.max(Math.min(h, MIN_FH), ww / (n * 0.62)) : h; // a long name gets smaller before it is cut
      els.push({ t: 'text', x: r2(x === undefined ? tx : x), y: r2(y), w: r2(ww), h: Math.floor(hh * 100) / 100, s: fit(s, ww + 0.01, hh), b: !!bold });
      y += h * pitchK;
    }
    /* FONT-RP-1: the code printed as text is a code, so it is set in JetBrains Mono. */
    function codeText(s, h, bold, x, w) { text(s, h, bold, x, w); els[els.length - 1].mono = true; }
    if (c.reprint) text('REPRINT', fh * 1.2, true);
    if (c.banner) text(c.banner, fh * 1.2, true);
    if (typed) text(typed, B ? Math.min(fh * 0.9, tw / (String(typed).length * 0.8)) : fh * 0.9, true); // capitals run wide: never into the QR
    if (title) rows(title, fh * 1.4).forEach(function (s) { text(s, fh * 1.4, true); });
    lines.forEach(function (l) { rows(l[0] + ': ' + l[1], fh).forEach(function (s) { text(s, fh, false); }); });
    if (sign) { // nobody's name is on the record: a line to sign, never a name
      y += fh * 0.3 * pitchK;
      var lab = Math.min(fh * 0.62 * 12, tw * 0.5);
      text('Checked by:', fh, false, tx, lab);
      els.push({ t: 'line', x: r2(tx + lab), y: r2(y - fh * 0.25), w: r2(Math.min(tw - lab, 45)), h: 0.25 });
    }
    if (c.footer) text(c.footer, fh * 0.8, false);
    if (L && L.kind === 'qr') codeText(code, Math.min(fh * 1.2, 3), true);
    var over = !S.continuous && y > top0 + H0 - (L && L.kind === 'row' ? L.band + CODE_TEXT_H * pitchK : L && L.kind === 'corner' ? BAR_MIN_H + CODE_TEXT_H * pitchK : 0) + 0.3;

    // ── the codes ──
    var H = S.h;
    if (L) {
      var ch = CODE_TEXT_H;
      if (L.kind === 'row') {
        var top = S.continuous ? y + 0.5 : S.h - m - ch * pitchK - L.band;
        var bh = L.band;
        els.push({ t: 'code128', x: r2(L.bq), y: r2(top), w: r2(L.bw), h: r2(bh), m: L.bx, d: code });
        els.push({ t: 'qr', x: r2(L.bq + L.bw + L.gap), y: r2(top), w: r2(L.qw), h: r2(L.qw), m: L.qx, d: code });
        y = top + bh + 0.3;
        codeText(code, ch, false, L.bq, L.bw);
      } else if (L.kind === 'corner') {
        els.push({ t: 'qr', x: r2(W - L.qq - L.qw), y: r2(top0), w: r2(L.qw), h: r2(L.qw), m: L.qx, d: code });
        var top2 = S.continuous ? Math.max(y, top0 + L.qw) + GAP : S.h - m - ch * pitchK - BAR_MIN_H;
        var bh2 = S.continuous ? BAR_MIN_H : Math.max(BAR_MIN_H, top2 - Math.max(y, top0 + L.qw + GAP) + BAR_MIN_H);
        top2 = S.continuous ? top2 : S.h - m - ch * pitchK - bh2;
        els.push({ t: 'code128', x: r2(L.bq), y: r2(top2), w: r2(L.bw), h: r2(bh2), m: L.bx, d: code });
        y = top2 + bh2 + 0.3;
        codeText(code, ch, false, L.bq, L.bw);
      } else {
        els.push({ t: 'qr', x: r2(W - L.qq - L.qw), y: r2(top0), w: r2(L.qw), h: r2(L.qw), m: L.qx, d: code });
        y = Math.max(y, top0 + L.qw);
      }
      if (S.continuous) H = r2(y + m);
    } else if (S.continuous) H = r2(y + m);
    var out = { v: 1, size: size, w: W, h: H, reprint: !!c.reprint, elements: els, over: over };
    if (codes) out.codes = codes;
    return out;
  }
  function house(c) { return !!c.brand && HOUSE_RE.test(String(c.brand)); }

  /* REBRAND-2 (D20-D22): an A4 job is a document, not a big label: the logo top left, its name and number top
   * right, one Lab Silver line, the record as a table that WRAPS (a goods description or a hazard note was
   * cut with "…"), both scan codes, and the company with the page number at the foot. One job is one page. */
  function buildDocument(c, code, lines, B) {
    var S = SIZES.a4, M = 14, els = [], C = B.COLOUR, right = S.w - M;
    function T(x, y, w, h, s, o) { var e = { t: 'text', x: r2(x), y: r2(y), w: r2(w), h: r2(h), s: String(s), b: false, c: C.abyss }; for (var k in o) e[k] = o[k]; els.push(e); }
    els.push({ t: 'logo', x: M, y: M, w: 42, h: r2(42 * B.LOGO_K), c: C.abyss, v: 'ripple' });
    var ty = M;
    if (c.reprint) { T(66, ty, right - 66, 3.4, 'REPRINT', { b: true, a: 'r' }); ty += 6; }
    if (c.title) { var th = Math.min(5, (right - 66) / (String(c.title).length * 0.62)); T(66, ty, right - 66, th, c.title, { b: true, a: 'r' }); ty += 8; }
    if (code !== null) T(66, ty, right - 66, 3, code, { mono: true, a: 'r' });
    var y = M + 42 * B.LOGO_K + 6;
    els.push({ t: 'line', x: M, y: r2(y), w: right - M, h: 0.35, c: C.silver });
    y += 7;
    var qw = code === null ? 0 : qrMatrix(code).length * 0.75, foot = S.h - M - 3, codesTop = code === null ? foot - 11 : foot - 17 - qw;
    var kw = 48, vw = right - M - kw - 4, room = codesTop - 4 - y, fh, rows;
    for (fh = 3; ; fh -= 0.2) { // smaller type before a lost word
      rows = lines.map(function (l) { return [fold(words(l[0]), kw, fh), fold(String(l[1]), vw, fh)]; });
      var used = rows.reduce(function (a, r) { return a + Math.max(r[0].length, r[1].length) * fh * 1.35 + fh * 0.7; }, 0) + (c.footer ? fh * 2 : 0);
      if (used <= room || fh <= 1.6) break;
    }
    var cut = false;
    rows.forEach(function (r) {
      for (var i = 0; i < Math.max(r[0].length, r[1].length); i++, y += fh * 1.35) {
        if (y + fh * 2.7 > codesTop - 4) { if (!cut) T(M, y, right - M, fh, 'More on the record in RawProd: it does not fit on this page.', { b: true }); cut = true; return; }
        if (r[0][i]) T(M, y, kw, fh, r[0][i], { c: C.gunmetal });
        if (r[1][i]) T(M + kw + 4, y, vw, fh, r[1][i], { b: true, mono: RAC_CODE_RE.test(r[1][i]) || undefined });
      }
      y += fh * 0.7;
    });
    if (c.footer && !cut) T(M, y + fh * 0.5, right - M, fh * 0.9, c.footer, {});
    var codes;
    if (code !== null) {
      var bars = code128Bars(code).modules, bx = bars * 0.5 <= 130 ? 0.5 : bars * 0.375 <= 130 ? 0.375 : 0.25, bw = bars * bx;
      codes = { code128: true, qr: true, note: null };
      if (bw > 130) codes = { code128: false, qr: true, note: 'Code 128 for ' + code + ' is ' + r2(bw) + ' mm wide at the 0.25 mm minimum bar and does not fit beside the QR. Printed: QR plus the code as text.' };
      else {
        els.push({ t: 'code128', x: M, y: r2(codesTop), w: r2(bw), h: r2(qw - 4), m: bx, d: code });
      }
      T(M, codesTop + qw - 2.6, 130, 2.4, code, { mono: true });
      els.push({ t: 'qr', x: r2(right - qw), y: r2(codesTop), w: r2(qw), h: r2(qw), m: 0.75, d: code });
    }
    T(M, foot - 3.4, 150, 2.4, B.HOUSE.name + ' · ' + B.HOUSE.address, { c: C.gunmetal });
    T(M, foot, 130, 2.4, B.HOUSE.phone + ' · ' + B.HOUSE.email + ' · ' + B.HOUSE.web, { c: C.gunmetal });
    T(right - 40, foot, 40, 2.4, 'Page 1 of 1', { c: C.gunmetal, a: 'r' });
    var out = { v: 1, size: 'a4', w: S.w, h: S.h, reprint: !!c.reprint, elements: els };
    if (codes) out.codes = codes;
    return out;
  }
  /** 'lotsWithoutCoa' -> 'Lots without COA'. A name already in words is left alone. */
  function words(k) {
    var s = String(k); if (!/^[a-z]+([A-Z][a-z]*)*$/.test(s)) return s;
    s = s.replace(/([A-Z])/g, function (x) { return ' ' + x.toLowerCase(); }).replace(/\bcoa\b/, 'COA');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function fold(s, w, h) {
    var max = Math.max(4, Math.floor(w / (h * 0.62))), out = [], cur = '';
    String(s).split(/\s+/).forEach(function (wd) {
      while (wd.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(wd.slice(0, max)); wd = wd.slice(max); }
      if (cur && (cur + ' ' + wd).length > max) { out.push(cur); cur = wd; } else cur = cur ? cur + ' ' + wd : wd;
    });
    if (cur) out.push(cur);
    return out;
  }

  /** A reprint always says so, even if a stored template lost its banner. */
  function withReprint(t) {
    var els = (t.elements || []).slice();
    if (!brandOrNull()) els = els.map(function (e) { // the artwork did not load: words, never a gap or garbage
      if (e.t === 'logo') return { t: 'text', x: e.x, y: e.y, w: e.w, h: r2(Math.min(e.h, e.w / (HOUSE_TEXT.length * 0.62))), s: HOUSE_TEXT, b: true, c: e.c };
      if (e.t === 'band') return { t: 'text', x: e.x, y: e.y, w: e.w, h: r2(Math.min(e.h * 0.7, e.w / (e.s.length * 0.8))), s: e.s, b: true };
      return e;
    });
    if (t.reprint && !els.some(function (e) { return e.t === 'text' && e.s === 'REPRINT'; })) {
      els.unshift({ t: 'text', x: 1, y: 0.5, w: t.w - 2, h: 2.5, s: 'REPRINT', b: true });
    }
    return els;
  }

  /* ── printer languages ──────────────────────────────────────────────────────────────── */
  function zplSafe(s) { return String(s).replace(/[\^~\\]/g, ' '); }
  function quoteSafe(s, esc) { return String(s).replace(/[\r\n]/g, ' ').replace(/"/g, esc); }

  /** Module width in dots: floor, so a 300 dpi head never prints wider than the layout reserved. */
  function dots(mm, dpmm, max) { return clamp(Math.floor(mm * dpmm + 1e-9), 1, max); }
  function barDots(e, d, dpmm) { return e.m ? dots(e.m, dpmm, 10) : clamp(Math.floor(d(e.w) / code128Bars(e.d).modules), 1, 10); }

  /** The logo or a band as dots at this head's resolution. */
  function artwork(e, dpmm) {
    var B = brandOrNull();
    var layers = e.t === 'logo' ? [{ segs: B.logo(e.x, e.y, e.w).segs, ink: true }] : B.band(e.k, e.s, e.x, e.y, e.w, e.h);
    return B.raster(layers, e.x, e.y, e.w, e.h, dpmm);
  }
  /** Dots -> black boxes: a run of dots, grown down while the rows below repeat it. For TSPL and EPL. */
  function boxes(a) {
    var out = [], open = {};
    for (var r = 0; r <= a.h; r++) {
      var next = {};
      if (r < a.h) for (var c = 0; c < a.w; c++) {
        if (!a.rows[r][c]) continue;
        var n = 1; while (c + n < a.w && a.rows[r][c + n]) n++;
        var key = c + ':' + n; next[key] = open[key] || { x: c, y: r, w: n, h: 0 }; next[key].h++; delete open[key];
        c += n - 1;
      }
      for (var k in open) out.push(open[k]);
      open = next;
    }
    return out;
  }
  /** Dots -> bytes, eight to a byte, first dot in the high bit, 1 = black. */
  function packed(a) {
    var bpr = Math.ceil(a.w / 8), out = [];
    a.rows.forEach(function (row) { for (var i = 0; i < bpr; i++) { var v = 0; for (var j = 0; j < 8; j++) v = (v << 1) | (row[i * 8 + j] ? 1 : 0); out.push(v); } });
    return { bpr: bpr, bytes: out };
  }
  /** The largest built-in font (name, width, height in dots, times 1-8) that keeps the text inside its width. */
  function resident(fonts, e, dpmm, maxMul) {
    var best = null, wide = e.w * dpmm, high = Math.max(e.h * 1.35 * dpmm, 12);
    fonts.forEach(function (f) {
      if (f[3] && !f[3].test(e.s)) return;
      for (var k = 1; k <= maxMul; k++) if (f[2] * k <= high * 1.15 && f[1] * k * e.s.length <= wide && (!best || f[2] * k > best.h)) best = { f: f[0], k: k, h: f[2] * k };
    });
    return best || { f: fonts[0][0], k: 1, h: fonts[0][2] };
  }

  function zpl(t, o) {
    var dpmm = Math.round((o.dpi || 203) / 25.4), d = function (v) { return Math.round(v * dpmm); };
    var out = ['^XA', '^CI28', '^PW' + d(t.w), '^LL' + d(t.h), '^LH0,0'];
    withReprint(t).forEach(function (e) {
      if (e.t === 'text') out.push('^FO' + d(e.x) + ',' + d(e.y) + '^A0N,' + d(e.h * 1.35) + ',' + d(e.h * (e.b ? 1.3 : 1.15)) + '^FD' + zplSafe(e.s) + '^FS');
      else if (e.t === 'logo' || e.t === 'band') {
        var pk = packed(artwork(e, dpmm)), hex = pk.bytes.map(function (v) { return (v < 16 ? '0' : '') + v.toString(16).toUpperCase(); }).join('');
        out.push('^FX' + (e.t === 'logo' ? 'RAW LOGO' : 'STATUS ' + zplSafe(e.s)) + '^FS'); // a comment: it prints nothing
        out.push('^FO' + d(e.x) + ',' + d(e.y) + '^GFA,' + pk.bytes.length + ',' + pk.bytes.length + ',' + pk.bpr + ',' + hex + '^FS');
      }
      else if (e.t === 'code128') {
        out.push('^FO' + d(e.x) + ',' + d(e.y) + '^BY' + barDots(e, d, dpmm) + '^BCN,' + d(e.h) + ',N,N,N^FD' + zplSafe(e.d) + '^FS');
      } else if (e.t === 'qr') {
        // ^BQ model 2, magnification = dots per module; MA = ECC M, automatic data mode.
        out.push('^FO' + d(e.x) + ',' + d(e.y) + '^BQN,2,' + dots(e.m, dpmm, 10) + '^FDMA,' + zplSafe(e.d) + '^FS');
      } else if (e.t === 'line') out.push('^FO' + d(e.x) + ',' + d(e.y) + '^GB' + d(e.w) + ',' + Math.max(1, d(e.h)) + ',' + Math.max(1, d(e.h)) + '^FS');
    });
    out.push('^PQ' + (o.copies || 1), '^XZ');
    return out.join('\n') + '\n';
  }

  /* [name, dots per character, dots high, characters it can print] */
  var TSPL_FONTS = [['1', 8, 12], ['2', 12, 20], ['3', 16, 24], ['4', 24, 32], ['5', 32, 48]];
  var EPL_FONTS = [['1', 10, 12], ['2', 12, 16], ['3', 14, 20], ['4', 16, 24], ['5', 36, 48, /^[A-Z0-9 .\/-]*$/]];
  function tspl(t, o) {
    var dpmm = Math.round((o.dpi || 203) / 25.4), d = function (v) { return Math.round(v * dpmm); };
    var out = ['SIZE ' + t.w + ' mm,' + t.h + ' mm', 'GAP 2 mm,0 mm', 'DIRECTION 1', 'CLS'];
    withReprint(t).forEach(function (e) {
      if (e.t === 'text') {
        // REBRAND-2: font 3 at any length ran a long line off the label or into the QR; the font is now the
        // largest that fits the width the layout gave it.
        var rf = resident(TSPL_FONTS, e, dpmm, 8);
        out.push('TEXT ' + d(e.x) + ',' + d(e.y) + ',"' + rf.f + '",0,' + rf.k + ',' + rf.k + ',"' + quoteSafe(e.s, '\\["]') + '"');
      } else if (e.t === 'code128') {
        var mw = barDots(e, d, dpmm);
        out.push('BARCODE ' + d(e.x) + ',' + d(e.y) + ',"128",' + d(e.h) + ',0,0,' + mw + ',' + mw + ',"' + quoteSafe(e.d, '\\["]') + '"');
      } else if (e.t === 'qr') {
        out.push('QRCODE ' + d(e.x) + ',' + d(e.y) + ',M,' + dots(e.m, dpmm, 10) + ',A,0,"' + quoteSafe(e.d, '\\["]') + '"');
      } else if (e.t === 'logo' || e.t === 'band') {
        boxes(artwork(e, dpmm)).forEach(function (b) { out.push('BAR ' + (d(e.x) + b.x) + ',' + (d(e.y) + b.y) + ',' + b.w + ',' + b.h); });
      } else if (e.t === 'line') out.push('BAR ' + d(e.x) + ',' + d(e.y) + ',' + d(e.w) + ',' + Math.max(1, d(e.h)));
    });
    out.push('PRINT ' + (o.copies || 1) + ',1');
    return out.join('\r\n') + '\r\n';
  }

  function epl(t, o) {
    var dpmm = Math.round((o.dpi || 203) / 25.4), d = function (v) { return Math.round(v * dpmm); };
    var out = ['', 'N', 'q' + d(t.w), 'Q' + d(t.h) + ',24'];
    withReprint(t).forEach(function (e) {
      if (e.t === 'text') {
        // font 5 holds capitals and digits only: a product name set in it lost its small letters.
        var rf = resident(EPL_FONTS, e, dpmm, 6);
        out.push('A' + d(e.x) + ',' + d(e.y) + ',0,' + rf.f + ',' + rf.k + ',' + rf.k + ',N,"' + quoteSafe(e.s, '\\"') + '"');
      } else if (e.t === 'code128') {
        var mw = barDots(e, d, dpmm);
        out.push('B' + d(e.x) + ',' + d(e.y) + ',0,1,' + mw + ',' + mw + ',' + d(e.h) + ',N,"' + quoteSafe(e.d, '\\"') + '"');
      } else if (e.t === 'qr') {
        // EPL2 has no QR command on the Eltron/LP 2844 firmware most EPL printers run, so the symbol
        // is drawn as black boxes, one per horizontal run of dark modules: works on every EPL2 model.
        var q = dots(e.m, dpmm, 20), x0 = d(e.x), y0 = d(e.y);
        qrMatrix(e.d).forEach(function (row, r) {
          for (var cI = 0; cI < row.length; cI++) {
            if (!row[cI]) continue;
            var run = 1; while (row[cI + run]) run++;
            out.push('LO' + (x0 + cI * q) + ',' + (y0 + r * q) + ',' + run * q + ',' + q);
            cI += run - 1;
          }
        });
      } else if (e.t === 'logo' || e.t === 'band') {
        boxes(artwork(e, dpmm)).forEach(function (b) { out.push('LO' + (d(e.x) + b.x) + ',' + (d(e.y) + b.y) + ',' + b.w + ',' + b.h); });
      } else if (e.t === 'line') out.push('LO' + d(e.x) + ',' + d(e.y) + ',' + d(e.w) + ',' + Math.max(1, d(e.h)));
    });
    out.push('P' + (o.copies || 1), '');
    return out.join('\n');
  }

  function latin1Bytes(s) {
    var out = [];
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); out.push(c < 256 ? c : 63); }
    return out;
  }
  function b64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  /** Receipt printers print top to bottom: elements in y order, one per line. */
  function escpos(t, o) {
    var b = [0x1b, 0x40];
    var els = withReprint(t).slice().sort(function (a, c) { return a.y - c.y; });
    for (var n = 0; n < (o.copies || 1); n++) {
      els.forEach(function (e) {
        if (e.t === 'text') {
          b.push(0x1b, 0x45, e.b ? 1 : 0);
          b.push(0x1d, 0x21, e.h >= 4 ? 0x11 : 0x00);
          b = b.concat(latin1Bytes(e.s.replace(/[\x00-\x1f]/g, ' ')), [0x0a]);
        } else if (e.t === 'logo' || e.t === 'band') {
          // GS v 0, a raster image. 48 mm is the printable width of the narrow (58 mm) roll.
          var wide = Math.min(e.w, 48), pk = packed(artwork({ t: e.t, k: e.k, s: e.s, x: 0, y: 0, w: wide, h: e.t === 'logo' ? e.h * wide / e.w : Math.min(e.h, 10) }, 8)), hi = pk.bytes.length / pk.bpr;
          b.push(0x1d, 0x76, 0x30, 0x00, pk.bpr & 0xff, pk.bpr >> 8, hi & 0xff, hi >> 8);
          b = b.concat(pk.bytes, [0x0a]);
        } else if (e.t === 'code128') {
          var data = latin1Bytes('{B' + String(e.d).replace(/[^\x20-\x7e]/g, '?'));
          b.push(0x1d, 0x68, clamp(Math.round(e.h * 8), 24, 255), 0x1d, 0x77, 2, 0x1d, 0x48, 0x02, 0x1d, 0x6b, 0x49, data.length);
          b = b.concat(data, [0x0a]);
        } else if (e.t === 'qr') {
          // GS ( k: model 2, module size, ECC M, store the data, print it.
          var qd = latin1Bytes(String(e.d).replace(/[^\x20-\x7e]/g, '?')), n = qd.length + 3;
          b.push(0x1b, 0x61, 0x01);
          b.push(0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00);
          b.push(0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, clamp(Math.round(e.m * 8), 1, 16));
          b.push(0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31);
          b = b.concat([0x1d, 0x28, 0x6b, n & 0xff, (n >> 8) & 0xff, 0x31, 0x50, 0x30], qd);
          b.push(0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30, 0x0a, 0x1b, 0x61, 0x00);
        } else if (e.t === 'line') b = b.concat(latin1Bytes('--------------------------------'), [0x0a]);
      });
      b.push(0x0a, 0x0a, 0x0a, 0x1d, 0x56, 0x42, 0x00);
    }
    return b;
  }

  /* FONT-RP-5: label PDFs embed Manrope (static 400/700 subsets, web/label-pdf-font.js) as
   * Type0 / CIDFontType2 / Identity-H fonts with a ToUnicode map, so the rupee sign prints and the
   * text copies as what it says. The font file is NOT part of this script: the page loads it with
   * loadPdfFont() only when it renders a PDF; the server and tests load it beside this file. */
  function pdfFont() {
    var F = typeof RaLabelPdfFont !== 'undefined' ? RaLabelPdfFont : (typeof self !== 'undefined' ? self.RaLabelPdfFont : undefined);
    if (!F) throw new Error('The label PDF font is not loaded: call RaLabel.loadPdfFont() first (web/label-pdf-font.js).');
    return F;
  }
  /* REBRAND-2: the one brand source (web/brand-marks.js), loaded before this file by the page, the server and the agent. */
  function brandMarks() {
    var M = brandOrNull();
    if (!M) throw new Error('The brand marks are not loaded (web/brand-marks.js).');
    return M;
  }
  function loadBrandMarks(src) { // for a page that did not load it itself
    if (typeof RaBrandMarks !== 'undefined' || (typeof self !== 'undefined' && self.RaBrandMarks)) return Promise.resolve();
    return new Promise(function (ok, bad) {
      var el = document.createElement('script');
      el.src = src || '/brand-marks.js'; el.onload = function () { ok(); }; el.onerror = function () { bad(new Error('Could not load the brand marks.')); };
      document.head.appendChild(el);
    });
  }
  function loadPdfFont(src) {
    if (typeof RaLabelPdfFont !== 'undefined' || (typeof self !== 'undefined' && self.RaLabelPdfFont)) return Promise.resolve();
    return new Promise(function (ok, bad) {
      var el = document.createElement('script');
      el.src = src || '/label-pdf-font.js'; el.onload = function () { ok(); }; el.onerror = function () { bad(new Error('Could not load the label PDF font.')); };
      document.head.appendChild(el);
    });
  }
  function b64ToLatin1(b) { return typeof Buffer !== 'undefined' ? Buffer.from(b, 'base64').toString('latin1') : atob(b); }
  function hex4(n) { return ('000' + n.toString(16).toUpperCase()).slice(-4); }
  /** Glyph ids for a string in one face; characters the subset lacks print as '?'. */
  function glyphs(face, s) {
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var cp = s.codePointAt(i); if (cp > 0xffff) i++;
      var g = face.cmap[cp]; if (g === undefined) { g = face.cmap[63]; cp = 63; }
      out.push([g, cp]);
    }
    return out;
  }
  /* SHELL-FLUKE-1: the packed-goods wrap (web/shell-fluke.js) draws in two spot colours with shapes,
   * right-aligned and arc-set text and JetBrains Mono codes. Those are opt-in element properties:
   *   any element  c: '#RRGGBB'  fill colour (absent = black, exactly the bytes every older template made)
   *   text         mono, a: 'r' (right edge at x + w), ls (letter spacing, em)
   *   rect         { x, y, w, h }           poly { pts: [[x, y]...] }     circle { x, y, r, sw? (stroke mm) }
   *   path         { rings: [[[x, y]...]...] } even-odd           text tail { s, h, mono, gap } same baseline
   *   arctext      { x, y, r, s, h, start (deg, 0 = 12 o'clock, clockwise) }
   * Every older template has none of them, so its PDF is byte-for-byte what it was. */
  function rgbOp(c) { var n = parseInt(String(c).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) { return (v / 255).toFixed(3); }).join(' '); }
  function faceKey(F, e) { return e.mono && F.mono ? (e.b ? 'monoBold' : 'mono') : (e.b ? 'bold' : 'regular'); }
  var FONT_TAG = { regular: 'F1', bold: 'F2', mono: 'F3', monoBold: 'F4' };
  function textWidthMm(face, gs, fsMm, lsEm) {
    var adv = 0; gs.forEach(function (g) { adv += (face.w[g[0]] || 0) / 1000; });
    return adv * fsMm + (lsEm || 0) * fsMm * Math.max(gs.length - 1, 0);
  }
  function pdf(t) {
    var F = pdfFont();
    var k = 72 / 25.4, Wp = (t.w * k).toFixed(2), Hp = (t.h * k).toFixed(2), ops = [];
    var Y = function (mm) { return (t.h - mm) * k; };
    var used = { regular: null, bold: null, mono: null, monoBold: null };
    function useGlyphs(fk, gs) { used[fk] = used[fk] || {}; gs.forEach(function (g) { used[fk][g[0]] = g[1]; }); }
    var P = function (v) { return (v * k).toFixed(2); };
    function pathOps(segs) { // PDF has no quadratic curve: each becomes the cubic that is the same curve
      var out = [], x = 0, y = 0, pt = function (a, b) { return (a * k).toFixed(3) + ' ' + Y(b).toFixed(3); };
      segs.forEach(function (q) {
        if (q[0] === 'Z') { out.push('h'); return; }
        if (q[0] === 'Q') { out.push(pt(x + 2 / 3 * (q[1] - x), y + 2 / 3 * (q[2] - y)) + ' ' + pt(q[3] + 2 / 3 * (q[1] - q[3]), q[4] + 2 / 3 * (q[2] - q[4])) + ' ' + pt(q[3], q[4]) + ' c'); x = q[3]; y = q[4]; return; }
        out.push(pt(q[1], q[2]) + (q[0] === 'M' ? ' m' : ' l')); x = q[1]; y = q[2];
      });
      return out.join(' ');
    }
    function mix(a, b, f) { var h = function (c, i) { return parseInt(c.slice(1 + i * 2, 3 + i * 2), 16) / 255; }; return [0, 1, 2].map(function (i) { return (h(a, i) * f + h(b, i) * (1 - f)).toFixed(3); }).join(' '); }
    withReprint(t).forEach(function (e) {
      var col = e.tint ? mix(e.c || '#000000', '#FFFFFF', e.tint) : e.c && e.c !== '#000000' ? rgbOp(e.c) : null;
      if (col) ops.push('q ' + col + ' rg ' + col + ' RG');
      if (e.t === 'text') {
        var fk = faceKey(F, e), face = F[fk], gs = glyphs(face, String(e.s)), fs = e.h * TEXT_EM;
        useGlyphs(fk, gs);
        var x = e.x;
        if (e.a === 'r') x = e.x + e.w - textWidthMm(face, gs, fs, e.ls);
        ops.push('BT /' + FONT_TAG[fk] + ' ' + (fs * k).toFixed(2) + ' Tf ' + (e.ls ? (e.ls * fs * k).toFixed(3) + ' Tc ' : '') + (x * k).toFixed(2) + ' ' + Y(e.y + e.h).toFixed(2) + ' Td <' + gs.map(function (g) { return hex4(g[0]); }).join('') + '> Tj ET');
        if (e.tail) { // SHELL-FLUKE-7: a smaller run on the same baseline, starting where the head's glyphs end
          var tk = faceKey(F, e.tail), tf = F[tk], tg = glyphs(tf, String(e.tail.s)), tfs = e.tail.h * TEXT_EM;
          useGlyphs(tk, tg);
          var tx = x + textWidthMm(face, gs, fs, e.ls) + (e.tail.gap || 0);
          ops.push('BT /' + FONT_TAG[tk] + ' ' + (tfs * k).toFixed(2) + ' Tf ' + (tx * k).toFixed(2) + ' ' + Y(e.y + e.h).toFixed(2) + ' Td <' + tg.map(function (g) { return hex4(g[0]); }).join('') + '> Tj ET');
        }
      } else if (e.t === 'arctext') {
        var fk2 = faceKey(F, e), face2 = F[fk2], gs2 = glyphs(face2, String(e.s)), fs2 = e.h * TEXT_EM, ang = (e.start || 0) * Math.PI / 180;
        useGlyphs(fk2, gs2);
        gs2.forEach(function (g) {
          var adv = (face2.w[g[0]] || 0) / 1000 * fs2 + (e.ls || 0) * fs2, mid = ang + adv / 2 / e.r;
          // the glyph's baseline is tangent to the circle at its centre; start half an advance back
          var gx = e.x + e.r * Math.sin(mid) - Math.cos(mid) * adv / 2, gy = e.y - e.r * Math.cos(mid) - Math.sin(mid) * adv / 2;
          var ca = Math.cos(-mid), sa = Math.sin(-mid);
          ops.push('BT /' + FONT_TAG[fk2] + ' ' + (fs2 * k).toFixed(2) + ' Tf ' + ca.toFixed(4) + ' ' + sa.toFixed(4) + ' ' + (-sa).toFixed(4) + ' ' + ca.toFixed(4) + ' ' + P(gx) + ' ' + Y(gy).toFixed(2) + ' Tm <' + hex4(g[0]) + '> Tj ET');
          ang += adv / e.r;
        });
      } else if (e.t === 'rect') {
        ops.push(P(e.x) + ' ' + Y(e.y + e.h).toFixed(2) + ' ' + P(e.w) + ' ' + P(e.h) + ' re f');
      } else if (e.t === 'path') { // SHELL-FLUKE-7: several rings, even-odd (the mark's gaps stay open)
        ops.push(e.rings.map(function (r) { return r.map(function (p, i) { return P(p[0]) + ' ' + Y(p[1]).toFixed(2) + (i ? ' l' : ' m'); }).join(' ') + ' h'; }).join(' ') + ' f*');
      } else if (e.t === 'logo') { // REBRAND-2: the kit's outlines, in the current fill colour
        var lg = brandMarks().logo(e.x, e.y, e.w, e.v);
        ops.push(pathOps(lg.segs) + ' f');
        if (lg.ripple) ops.push('q ' + pathOps(lg.dot) + ' W n ' + mix(e.bg || '#FFFFFF', e.c || '#000000', 0.38) + ' RG ' + (lg.sw * k).toFixed(3) + ' w ' + pathOps(lg.ripple) + ' S Q');
      } else if (e.t === 'art') { // RP-WRAP: outlines a template carries itself, filled or stroked, clipped or not
        ops.push((e.clip ? 'q ' + pathOps(e.clip) + ' W n ' : '') + (e.sw ? (e.sw * k).toFixed(3) + ' w ' : '') + pathOps(e.segs) + (e.sw ? ' S' : ' f') + (e.clip ? ' Q' : ''));
      } else if (e.t === 'band') {
        ops.push('q'); brandMarks().band(e.k, e.s, e.x, e.y, e.w, e.h).forEach(function (ly) { ops.push((ly.ink ? '0 0 0' : '1 1 1') + ' rg ' + pathOps(ly.segs) + ' f'); }); ops.push('Q');
      } else if (e.t === 'poly') {
        ops.push(e.pts.map(function (p, i) { return P(p[0]) + ' ' + Y(p[1]).toFixed(2) + (i ? ' l' : ' m'); }).join(' ') + ' h f');
      } else if (e.t === 'circle') {
        var r = e.r, cx = e.x, cy = e.y, kk = 0.5523 * r;
        var c = function (x, y) { return P(x) + ' ' + Y(y).toFixed(2); };
        ops.push((e.sw ? P(e.sw) + ' w ' : '') + c(cx + r, cy) + ' m ' + c(cx + r, cy - kk) + ' ' + c(cx + kk, cy - r) + ' ' + c(cx, cy - r) + ' c ' +
          c(cx - kk, cy - r) + ' ' + c(cx - r, cy - kk) + ' ' + c(cx - r, cy) + ' c ' + c(cx - r, cy + kk) + ' ' + c(cx - kk, cy + r) + ' ' + c(cx, cy + r) + ' c ' +
          c(cx + kk, cy + r) + ' ' + c(cx + r, cy + kk) + ' ' + c(cx + r, cy) + ' c ' + (e.sw ? 'S' : 'f'));
      } else if (e.t === 'code128') {
        var cb = code128Bars(e.d), mod = e.w / cb.modules;
        cb.bars.forEach(function (bar) {
          ops.push(((e.x + bar[0] * mod) * k).toFixed(2) + ' ' + Y(e.y + e.h).toFixed(2) + ' ' + (bar[1] * mod * k).toFixed(2) + ' ' + (e.h * k).toFixed(2) + ' re f');
        });
      } else if (e.t === 'qr') {
        var QM = qrMatrix(e.d), qm = e.m || e.w / QM.length; // SHELL-FLUKE-1: a sized-by-width QR has no m
        QM.forEach(function (row, r) {
          row.forEach(function (dk, cI) {
            if (dk) ops.push(((e.x + cI * qm) * k).toFixed(2) + ' ' + Y(e.y + (r + 1) * qm).toFixed(2) + ' ' + (qm * k).toFixed(2) + ' ' + (qm * k).toFixed(2) + ' re f');
          });
        });
      } else if (e.t === 'line') ops.push((e.x * k).toFixed(2) + ' ' + Y(e.y + e.h).toFixed(2) + ' ' + (e.w * k).toFixed(2) + ' ' + (e.h * k).toFixed(2) + ' re f');
      if (col) ops.push('Q');
    });
    var stream = ops.join('\n');
    var objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      null, // the page, once the font object numbers are known
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'
    ];
    var fontRefs = [];
    ['regular', 'bold', 'mono', 'monoBold'].forEach(function (fk) {
      if (!used[fk]) return;
      var face = F[fk], gids = Object.keys(used[fk]).map(Number).sort(function (a, b) { return a - b; });
      var ttf = b64ToLatin1(face.ttf), n = objs.length + 1; // n: Type0, n+1 CIDFont, n+2 descriptor, n+3 file, n+4 ToUnicode
      var bf = gids.map(function (g) { return '<' + hex4(g) + '> <' + hex4(used[fk][g]) + '>'; });
      var cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def\n' +
        '1 begincodespacerange <0000> <FFFF> endcodespacerange\n' + bf.length + ' beginbfchar\n' + bf.join('\n') + '\nendbfchar\nendcmap CMapName currentdict /CMap defineresource pop end end';
      objs.push('<< /Type /Font /Subtype /Type0 /BaseFont /' + face.ps + ' /Encoding /Identity-H /DescendantFonts [' + (n + 1) + ' 0 R] /ToUnicode ' + (n + 4) + ' 0 R >>');
      objs.push('<< /Type /Font /Subtype /CIDFontType2 /BaseFont /' + face.ps + ' /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ' + (n + 2) + ' 0 R /DW 0 /W [' +
        gids.map(function (g) { return g + ' [' + face.w[g] + ']'; }).join(' ') + '] /CIDToGIDMap /Identity >>');
      objs.push('<< /Type /FontDescriptor /FontName /' + face.ps + ' /Flags 32 /FontBBox [' + face.bbox.join(' ') + '] /ItalicAngle 0 /Ascent ' + face.ascent + ' /Descent ' + face.descent +
        ' /CapHeight ' + face.cap + ' /StemV ' + (fk === 'bold' || fk === 'monoBold' ? 120 : 80) + ' /FontFile2 ' + (n + 3) + ' 0 R >>');
      objs.push('<< /Length ' + ttf.length + ' /Length1 ' + ttf.length + ' >>\nstream\n' + ttf + '\nendstream');
      objs.push('<< /Length ' + cmap.length + ' >>\nstream\n' + cmap + '\nendstream');
      fontRefs.push('/' + FONT_TAG[fk] + ' ' + n + ' 0 R');
    });
    objs[2] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + Wp + ' ' + Hp + '] /Resources << /Font << ' + fontRefs.join(' ') + ' >> >> /Contents 4 0 R >>';
    var s = '%PDF-1.4\n', offs = [];
    objs.forEach(function (o, i) { offs.push(s.length); s += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
    var xref = s.length;
    s += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
    offs.forEach(function (o) { s += ('0000000000' + o).slice(-10) + ' 00000 n \n'; });
    s += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return latin1Bytes(s);
  }

  /* RAC-CODES-RP-1: a RAC code (RAC 27 / 1150, or a variant / formula id under it)
     prints in JetBrains Mono; everything else in Manrope (owner, 2026-11-10). The
     barcode payload is untouched: it still encodes the opaque code (batch_no). */
  /* RP-J (RAW-NAME): a code is written RAW from RAW OS migration 2080, and an issued one stays RAC; both are house codes. */
  var RAC_CODE_RE = /RA[CW] \d{2} \/ \d{4}/;
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  /** The browser fallback: absolutely placed in mm, so print preview matches the label. */
  function html(t) {
    var parts = ['<div class="ra-label" style="position:relative;box-sizing:border-box;width:' + t.w + 'mm;height:' + t.h + 'mm;background:#fff;color:#000;font-family:Manrope,system-ui,sans-serif;overflow:hidden;page-break-after:always">'];
    withReprint(t).forEach(function (e) {
      if (e.t === 'text') parts.push('<div style="position:absolute;left:' + e.x + 'mm;top:' + e.y + 'mm;width:' + e.w + 'mm;font-size:' + r2(e.h * TEXT_EM) + 'mm;line-height:1;white-space:nowrap;font-weight:' + (e.b ? 700 : 400) + (e.c ? ';color:' + e.c : '') + (e.a === 'r' ? ';text-align:right' : '') + (e.mono || RAC_CODE_RE.test(e.s) ? ';font-family:\'JetBrains Mono\',ui-monospace,monospace' : '') + '">' + esc(e.s) + '</div>');
      else if (e.t === 'code128') {
        var cb = code128Bars(e.d), rects = cb.bars.map(function (b) { return '<rect x="' + b[0] + '" y="0" width="' + b[1] + '" height="10"/>'; }).join('');
        parts.push('<svg style="position:absolute;left:' + e.x + 'mm;top:' + e.y + 'mm;width:' + e.w + 'mm;height:' + e.h + 'mm" viewBox="0 0 ' + cb.modules + ' 10" preserveAspectRatio="none" shape-rendering="crispEdges" data-code128="' + esc(e.d) + '" aria-label="Code 128 ' + esc(e.d) + '">' + rects + '</svg>');
      } else if (e.t === 'qr') {
        var M = qrMatrix(e.d), cells = [];
        M.forEach(function (row, r) { row.forEach(function (dk, cI) { if (dk) cells.push('<rect x="' + cI + '" y="' + r + '" width="1" height="1"/>'); }); });
        parts.push('<svg style="position:absolute;left:' + e.x + 'mm;top:' + e.y + 'mm;width:' + e.w + 'mm;height:' + e.h + 'mm" viewBox="0 0 ' + M.length + ' ' + M.length + '" shape-rendering="crispEdges" data-qr="' + esc(e.d) + '" aria-label="QR ' + esc(e.d) + '">' + cells.join('') + '</svg>');
      } else if (e.t === 'line') parts.push('<div style="position:absolute;left:' + e.x + 'mm;top:' + e.y + 'mm;width:' + e.w + 'mm;height:' + e.h + 'mm;background:' + (e.c || '#000') + '"></div>');
      else if (e.t === 'logo') parts.push(brandMarks().logoHtml(e.w, { colour: e.c, variant: e.v, style: 'position:absolute;left:' + e.x + 'mm;top:' + e.y + 'mm' }));
      else if (e.t === 'band') parts.push('<svg data-status="' + esc(e.s) + '" role="img" aria-label="' + esc(e.s) + '" viewBox="0 0 ' + e.w + ' ' + e.h + '" style="position:absolute;left:' + e.x + 'mm;top:' + e.y + 'mm;width:' + e.w + 'mm;height:' + e.h + 'mm">' +
        brandMarks().band(e.k, e.s, 0, 0, e.w, e.h).map(function (ly) { return '<path d="' + brandMarks().dOf(ly.segs) + '" fill="' + (ly.ink ? '#000' : '#fff') + '"/>'; }).join('') + '</svg>');
    });
    parts.push('</div>');
    return parts.join('');
  }

  /**
   * SCAN-5: both codes as inline HTML, for a browser label that lays itself out (hand-off, raw lot,
   * bin, FG lot). Same floors as build(): bar 0.25 mm and QR 0.375 mm minimum, quiet zones as
   * padding. If the Code 128 cannot fit in maxWidthMm next to the QR, it is QR plus the code as text.
   * -> { html, code128, widthMm }
   */
  function codesHtml(code, opts) {
    var o = opts || {}, d = String(code == null ? '' : code);
    if (!OPAQUE_RE.test(d)) throw new Error('A label code must be the opaque id only (letters, digits, hyphens; no spaces or symbols), not "' + d + '".');
    var maxW = o.maxWidthMm || 90, bars = code128Bars(d), M = qrMatrix(d), n = M.length, pick = null;
    for (var bi = 0; bi < BAR_X.length && !pick; bi++) for (var qi = 0; qi < QR_X.length && !pick; qi++) {
      var bx = BAR_X[bi], qx = QR_X[qi], w = 10 * bx + bars.modules * bx + Math.max(10 * bx, 4 * qx) + n * qx + 4 * qx;
      if (w <= maxW + 1e-9) pick = { bx: bx, qx: qx, w: w };
    }
    var qx0 = pick ? pick.qx : QR_X[QR_X.length - 1], qw = r2(n * qx0);
    var cells = [];
    M.forEach(function (row, r) { row.forEach(function (dk, c) { if (dk) cells.push('<rect x="' + c + '" y="' + r + '" width="1" height="1"/>'); }); });
    var qr = '<svg data-qr="' + esc(d) + '" aria-label="QR ' + esc(d) + '" viewBox="0 0 ' + n + ' ' + n + '" shape-rendering="crispEdges" style="display:block;width:' + qw + 'mm;height:' + qw + 'mm;margin:' + r2(4 * qx0) + 'mm;flex:none">' + cells.join('') + '</svg>';
    var txt = '<span style="font:700 ' + (o.textMm || 2.6) + 'mm/1.1 \'JetBrains Mono\',ui-monospace,monospace;letter-spacing:.04em">' + esc(d) + '</span>';
    if (!pick) {
      return { code128: false, widthMm: r2(qw + 8 * qx0), html: '<span class="ra-codes" style="display:inline-flex;align-items:center;gap:1mm;background:#fff;color:#000">' + qr + txt + '</span>' };
    }
    var bw = r2(bars.modules * pick.bx), bh = r2(Math.max(BAR_MIN_H, Math.min(o.barHeightMm || qw, 15)));
    var rects = bars.bars.map(function (b) { return '<rect x="' + b[0] + '" y="0" width="' + b[1] + '" height="10"/>'; }).join('');
    var bar = '<span style="display:inline-flex;flex-direction:column;align-items:flex-start;gap:.6mm;padding:0 ' + r2(10 * pick.bx) + 'mm;flex:none"><svg data-code128="' + esc(d) + '" aria-label="Code 128 ' + esc(d) + '" viewBox="0 0 ' + bars.modules + ' 10" preserveAspectRatio="none" shape-rendering="crispEdges" style="display:block;width:' + bw + 'mm;height:' + bh + 'mm">' + rects + '</svg>' + txt + '</span>';
    return { code128: true, widthMm: r2(pick.w), html: '<span class="ra-codes" style="display:inline-flex;align-items:center;background:#fff;color:#000">' + bar + qr + '</span>' };
  }

  /** REBRAND-2: the logo for a browser label that lays itself out, solid black, never under the readable width. */
  function brandHtml(wMm, style) {
    var B = brandOrNull();
    return B ? B.logoHtml(Math.max(wMm || 0, B.LOGO_MIN_W), { style: style }) : '<b class="raw-logo" style="font-size:2mm;' + (style || '') + '">Research-led Aroma Works</b>';
  }

  /** template -> { language, encoding: 'utf8' | 'base64', body } */
  function render(t, language, opts) {
    var o = opts || {};
    if (LANGUAGES.indexOf(language) < 0) throw new Error('Unknown printer language "' + language + '". Languages: ' + LANGUAGES.join(', '));
    if (!t || !Array.isArray(t.elements)) throw new Error('Not a label template.');
    if (language === 'zpl') return { language: language, encoding: 'utf8', body: zpl(t, o) };
    if (language === 'tspl') return { language: language, encoding: 'utf8', body: tspl(t, o) };
    if (language === 'epl') return { language: language, encoding: 'utf8', body: epl(t, o) };
    if (language === 'escpos') return { language: language, encoding: 'base64', body: b64(escpos(t, o)) };
    if (language === 'pdf') return { language: language, encoding: 'base64', body: b64(pdf(t)) };
    return { language: language, encoding: 'utf8', body: html(t) };
  }

  return { TEXT_EM: TEXT_EM, SIZES: SIZES, LANGUAGES: LANGUAGES, CODE128: CODE128, code128Values: code128Values, code128Bars: code128Bars, qrMatrix: qrMatrix, codesHtml: codesHtml, brandHtml: brandHtml, build: build, render: render, loadPdfFont: loadPdfFont, loadBrandMarks: loadBrandMarks };
});
