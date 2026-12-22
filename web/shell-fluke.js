/* SHELL-FLUKE-1: "2b Shell Fluke", the packed-goods label (owner, 2026-11-10).
 *
 * RP-WRAP (owner, 22 Dec 2026): the approved pack label, one per pack size in the v7 spec (10 g to 25 kg),
 * read left to right: SAFETY | FRONT | TRACE, the join at the back. A pack that spec has no size for (35 kg,
 * litres) keeps the 240 x 100 mm wrap it had, presentTemplate(): BACK 90 | FRONT 100 | SIDE 50.
 * REBRAND-2: no Shell Fluke mark, RAC wordmark, dunes or old slogan. The file and its global keep their names:
 * they are wired into both repositories.
 *
 * Pure: no DOM, no network, no clock. UMD, like label-render.js: the RawProd page (window.ShellFluke),
 * the server and the tests (require) load this one file, and ALEMBIC carries a byte-identical copy
 * (apps/web/lib/packaging/shell-fluke.js, pinned by hash in its test).
 *
 *   compose(facts)                -> { model, problems[], production }
 *   template(model, opts)         -> mm elements, the same list the SVG and the PDF draw
 *                                    opts.mode 'production' THROWS while any problem stands
 *   svg(template, deps)           -> the screen preview / browser print
 *   smallContent(model)           -> RaLabel.build content for label stock smaller than the wrap
 *
 * FAIL CLOSED. Every regulatory or customer-kept fact is printed only when the caller hands it over
 * from a record, and a production print is refused while one is missing:
 *   hazard   GHS pictograms, signal word, allergens only from per-material SDS data; none held ->
 *            "Hazard data not on file — see SDS", no diamond, no blank "HAZARDOUS –" (reads as none)
 *   IFRA     a conformity line only with a certificate on file; never the word "certified"
 *   batch    lot, manufacture and use-by dates from the real batch; never a sample value
 *   MRP      from the server quote, in rupees, inclusive of all taxes; this file does no arithmetic on it
 *   seller   manufacturer name, address and PIN, consumer-care phone AND email, from the seller profile
 *   grade    RESEMBLE 90 / ALIKE 95 / CLOSE 99 only (rac-code.js), printed with no percent sign; none on a material; the old intent words are refused
 * NOT DRAWN, on purpose:
 *   - the reference / "INSPIRED BY <house>" row: the benchmark is digital only and is never printed on
 *     a pack or label (packages/contracts/src/rac/line.ts, surface "label"; rac_reference_clearance has
 *     one scope, 'digital'). OQ-LABEL-1. compose() drops a reference it is handed.
 *   - the EAN-13: there is no GS1 GTIN. The lot's Code 128 (batch_no = ALEMBIC lot.code) stays, so the
 *     bridge contract is unchanged.
 */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ShellFluke = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (root) {
  'use strict';

  /* REBRAND-2: from the one brand source where it is loaded; the same values where it is not. */
  var C = (root && root.RaBrandMarks && root.RaBrandMarks.COLOUR) || { abyss: '#0E1420', honey: '#A6692B', white: '#FFFFFF', silver: '#C9CCD1', black: '#000000' };
  var INK = {
    abyss: C.abyss,
    silver: C.silver, // the Resemble stripe, and the hairlines of the lot table
    honey: C.honey,   // Burnt Honey, the grade number and nothing else
    red: '#ED1C24',   // the frame of a GHS pictogram, and nothing else
    black: C.black,   // the symbol of a GHS pictogram
    stock: C.white,   // the stock itself (no ink)
    paper: C.white    // knock-out (no ink)
  };
  var PRINT_INKS = [INK.abyss, INK.silver, INK.honey, INK.red, INK.black];
  var WRAP = { w: 240, h: 100, back: [0, 90], front: [90, 190], side: [190, 240], ink: 66 };
  /* label-render.js FONT-RP-4: font size = 1.15 x element height and lines pitched at 1.25 h, so one
     line's descender never strikes the next line's caps. Kept here, and asserted against RaLabel. */
  var TEXT_EM = 1.15, PITCH = 1.25;
  var HAZARD_NOT_ON_FILE = 'Hazard data not on file — see SDS';
  var GRADES = { RESEMBLE: 90, ALIKE: 95, CLOSE: 99 };
  var OLD_GRADE_WORDS = /\b(INTERPRETATION|REFERENCE|FIDELITY|INSPIRED|IDENTICAL|KLONE)\b/i;
  var SAMPLE_RE = /\b(sample|placeholder|printed at fill|at fill|to be supplied|tbd|tba|lorem|example|xxxx+|dummy|test lot)\b/i;
  /* RAW-NAME (owner, 20 Dec 2026): a NEW product's code is RAW, an issued one stays RAC; both are house codes. */
  var PRODUCT_RE = /^(RA[CW]) (\d{2}) \/ (\d{4})$/;
  var VARIANT_RE = /^(RA[CW]) (\d{2}) \/ (\d{4}) \/ ([A-Z0-9]+) \/ (RESEMBLE|ALIKE|CLOSE)$/;
  var RC = root && root.RacCode ? root.RacCode : (function () { try { return typeof require === 'function' ? require('./rac-code.js') : null; } catch (e) { return null; } })(); // RP-J
  var LOT_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/; // label-render OPAQUE_RE: the lot code is an opaque id
  var ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
  var RUPEES_RE = /^(\d{1,3}(,\d{2})*(,\d{3})|\d+)(\.\d{2})?$/;
  var PIN_RE = /\b(\d{6})\b/g;
  var VERIFY_RE = /^https:\/\/[a-z0-9.-]+(:\d+)?\/store\/lot\/$/;
  var GHS = { GHS01: 'Explosive', GHS02: 'Flammable', GHS03: 'Oxidising', GHS04: 'Gas under pressure', GHS05: 'Corrosive',
    GHS06: 'Toxic', GHS07: 'Harmful / irritant', GHS08: 'Health hazard', GHS09: 'Environmental hazard' };

  function str(v) { return v === undefined || v === null ? '' : String(v).trim(); }
  function present(v) { return str(v) !== ''; }
  function monthYear(iso) { var m = ISO_DATE.exec(str(iso)); return m ? m[2] + '-' + m[1] : ''; }

  /**
   * facts (all from records; nothing here is a default):
   *   productName, accords[], productCode 'RAC 27 / 1150', variantCode 'RAC 27 / 1150 / 1K / ALIKE'
   *   genericName, packSize '1 kg', netQuantity { value, unit }
   *   batch   { lotCode, manufacturingDate 'YYYY-MM-DD', useByDate 'YYYY-MM-DD' }        (null before fill)
   *   mrp     { rupees '1,150.00', inclusiveOfAllTaxes: true, source: 'server-quote' }   (null: none quoted)
   *   base, top   the two notes, both or neither; material { kind 'SOLVENT', use } for an ungraded material
   *   sds     { pictograms ['GHS02'...], signalWord 'Warning'|'Danger', precautionary, allergens [],
   *             hazardStatements, flammable true|false|null, source }                    (null: none held)
   *   ifra    { certificateNo, amendment, onFile: true }                                 (null: none on file)
   *   seller  { name, address, pin, consumerCarePhone, consumerCareEmail, country }      (null: profile empty)
   *   verifyUrl  ALEMBIC's lot-verify base, https://<storefront>/store/lot/ (SHELL-FLUKE-8)
   */
  function compose(facts) {
    var f = facts || {}, problems = [];
    function need(code, msg) { problems.push({ code: code, message: msg }); }

    // ── identity, code and grade ──
    var productCode = str(f.productCode), variant = VARIANT_RE.exec(str(f.variantCode));
    if (!PRODUCT_RE.test(productCode)) need('code', 'No house product code (RAW 00 / 0000, or RAC on a code issued before) on the record.');
    var grade = null;
    if (variant) {
      /* RP-J (RAW-NAME): RawProd holds RAC product codes and, after RAW OS migration 2080, is sent RAW pack codes
         for them. A pack belongs to its product when the codes are the SAME code with the prefix folded (the
         pinned module's sameCode, via rac-code.js); family and number must still agree. Without rac-code.js
         loaded nothing can be checked, so the wrap stays a preview (fail closed). */
      if (!(RC && RC.same(variant[1] + ' ' + variant[2] + ' / ' + variant[3], productCode))) need('code', 'The variant ' + f.variantCode + ' is not a variant of ' + productCode + '.');
      grade = variant[5];
    } else if (present(f.grade) && GRADES[str(f.grade).toUpperCase()]) grade = str(f.grade).toUpperCase();
    var mat = f.material && present(f.material.kind) ? { kind: str(f.material.kind).toUpperCase(), use: str(f.material.use) || null } : null;
    if (mat) grade = null; // a solvent, fixative or booster carries the dotted stripe and no number
    if (!grade && !mat) need('grade', present(f.grade) && OLD_GRADE_WORDS.test(f.grade)
      ? '"' + f.grade + '" is a retired grade word. The grade is RESEMBLE 90%, ALIKE 95% or CLOSE 99%.'
      : 'No grade on the record (RESEMBLE 90%, ALIKE 95% or CLOSE 99%).');
    if (!present(f.productName)) need('name', 'No product name on the record.');
    if (!present(f.genericName)) need('generic', 'No common or generic name (Legal Metrology).');
    var nq = f.netQuantity || {};
    if (!present(nq.value) || !present(nq.unit)) need('netqty', 'No net quantity (Legal Metrology).');

    // ── the batch: lot and dates are printed at fill, from the real batch ──
    var b = f.batch || null;
    var lot = b && LOT_RE.test(str(b.lotCode)) ? str(b.lotCode) : null;
    if (!lot) need('lot', b && present(b.lotCode) ? 'The lot code "' + b.lotCode + '" is not a lot id.' : 'No batch yet: the lot is assigned at fill.');
    var mfd = b ? monthYear(b.manufacturingDate) : '', useBy = b ? monthYear(b.useByDate) : '';
    if (!mfd) need('mfd', 'No month and year of manufacture from the batch (Legal Metrology).');
    if (!useBy) need('useby', 'No use-by date from the batch.');

    // ── MRP: the server's quote, already in rupees, inclusive of all taxes ──
    var m = f.mrp || null, mrp = null;
    if (!m) need('mrp', 'No MRP: it comes from the server quote (Legal Metrology).');
    else if (m.source !== 'server-quote' || m.inclusiveOfAllTaxes !== true || !RUPEES_RE.test(str(m.rupees))) {
      need('mrp', 'The MRP must be the server quote in rupees, inclusive of all taxes.');
    } else mrp = '₹' + str(m.rupees) + ' incl. of all taxes';

    // ── seller profile: manufacturer address + PIN, consumer care phone AND email ──
    var s = f.seller || null, seller = null;
    if (!s || !present(s.name) || !present(s.address) || !present(s.pin)) need('seller', 'The seller profile has no manufacturer name, address and PIN (Legal Metrology).');
    else {
      var pins = (str(s.address).match(PIN_RE) || []).filter(function (p) { return p !== str(s.pin); });
      if (!/^\d{6}$/.test(str(s.pin))) need('seller', 'The seller PIN "' + s.pin + '" is not a six-digit PIN.');
      else if (pins.length) need('seller', 'The seller address says ' + pins.join(', ') + ' but the PIN on file is ' + s.pin + '. Settle one before printing.');
    }
    if (!s || !present(s.consumerCarePhone) || !present(s.consumerCareEmail) || SAMPLE_RE.test(str(s.consumerCarePhone) + ' ' + str(s.consumerCareEmail))) {
      need('care', 'Consumer care needs a phone number and an email on file (Legal Metrology).');
    }
    if (s && !problems.some(function (p) { return p.code === 'seller' || p.code === 'care'; })) {
      seller = {
        address: 'Mfd. & packed by ' + str(s.name) + ', ' + str(s.address).replace(new RegExp(',?\\s*' + str(s.pin) + '\\b'), '') + ' ' + str(s.pin) + '. Country of origin: ' + (str(s.country) || 'India') + '.',
        care: 'Consumer care: ' + str(s.consumerCarePhone) + ' · ' + str(s.consumerCareEmail)
      };
    }

    // ── hazard: only from per-material SDS data held in the system ──
    var sd = f.sds || null, hazard = null;
    var pict = sd && Array.isArray(sd.pictograms) ? sd.pictograms.map(function (p) { return str(p).toUpperCase(); }) : [];
    var held = sd && present(sd.source) && present(sd.signalWord) && pict.length > 0 && pict.every(function (p) { return GHS[p]; });
    if (!held) need('hazard', HAZARD_NOT_ON_FILE + '.');
    else {
      hazard = {
        pictograms: pict.slice(0, 5), // a label has room for five; a fourth used to be left off without a word
        signalWord: str(sd.signalWord).toUpperCase(),
        precautionary: str(sd.precautionary),
        allergens: Array.isArray(sd.allergens) && sd.allergens.length ? sd.allergens.map(str).filter(Boolean).join(', ') : null,
        hazardous: present(sd.hazardStatements) ? str(sd.hazardStatements) : null,
        flammable: sd.flammable === true ? 'Yes' : null
      };
    }

    // ── IFRA: a declaration of conformity, only with the certificate on file ──
    var fi = f.ifra || null;
    var ifra = fi && fi.onFile === true && present(fi.certificateNo)
      ? 'Conforms to IFRA' + (present(fi.amendment) ? ' ' + str(fi.amendment) : '') + ' · cert. ' + str(fi.certificateNo)
      : null;

    // ── nothing printed may be a sample ──
    [f.productName, f.genericName, f.packSize, lot, b && b.lotCode].forEach(function (v) {
      if (present(v) && SAMPLE_RE.test(str(v))) need('sample', '"' + v + '" is a sample value, not a record.');
    });

    var accords = (Array.isArray(f.accords) ? f.accords : []).map(function (a) { return str(a).toUpperCase(); }).filter(Boolean).slice(0, 3);
    var pc = PRODUCT_RE.exec(productCode);
    var model = {
      name: str(f.productName), accords: accords, codeHead: pc ? pc[1] + ' ' + pc[2] : '', codeTail: pc ? pc[3] : '',
      productCode: productCode, grade: grade ? grade + ' ' + GRADES[grade] : null, material: mat, size: labelSize(nq),
      base: str(f.base), top: str(f.top),
      pack: str(f.packSize) || (present(nq.value) ? str(nq.value) + ' ' + str(nq.unit) : ''),
      genericName: str(f.genericName), netQty: present(nq.value) ? str(nq.value) + ' ' + str(nq.unit) : null,
      lot: lot, mfd: mfd || null, useBy: useBy || null, mrp: mrp, ifra: ifra, hazard: hazard, seller: seller,
      /* SHELL-FLUKE-8: ALEMBIC's public lot-verify page, /store/lot/<code> on the storefront origin. Only
         that shape is accepted, so a mistyped config cannot point a pack's QR somewhere else. */
      verifyUrl: VERIFY_RE.test(str(f.verifyUrl)) && lot ? str(f.verifyUrl) + encodeURIComponent(lot) : null
      // f.reference / f.referenceFragrance are deliberately not read: OQ-LABEL-1 (see the header).
    };
    return { model: model, problems: problems, production: problems.length === 0 };
  }

  /* ── layout helpers ─────────────────────────────────────────────────────────────── */
  function r2(v) { return Math.round(v * 100) / 100; }
  /* A conservative advance (Manrope averages 0.53 em, JetBrains Mono is 0.6 em) so a wrapped line never
     runs past its column; the PDF measures exactly, the SVG lets the browser set it. */
  function approxWidth(s, h, mono, ls) { var fs = h * TEXT_EM; return String(s).length * fs * ((mono ? 0.6 : 0.56) + (ls || 0)); }
  function wrap(s, w, h, mono, ls) {
    var words = String(s).split(/\s+/), lines = [], cur = '';
    words.forEach(function (wd) {
      var next = cur ? cur + ' ' + wd : wd;
      if (cur && approxWidth(next, h, mono, ls) > w) { lines.push(cur); cur = wd; } else cur = next;
    });
    if (cur) lines.push(cur);
    return lines;
  }

  /* REBRAND-2: the kit's logo as outlines (web/brand-marks.js), white on the ink. Never the name in type. */
  var LOGO_K = 246.6 / 612;
  function logo(x, y, w) { return { t: 'logo', v: 'ripple', x: r2(x), y: r2(y), w: r2(w), h: r2(w * LOGO_K), c: INK.paper, bg: INK.abyss }; }

  /** The label of a pack with no size in the spec: what it was before RP-WRAP.
   * opts: { mode: 'preview' | 'production', plates: 'preview' | 'print', problems: [] }
   *   production  refused (throws) while any problem stands; the wrap then carries no NOT FOR SALE band
   *   plates      'print' drops the stock, leaving exactly the two spot inks
   */
  function presentTemplate(composed, opts) {
    var o = opts || {}, model = composed.model, problems = composed.problems || [];
    var mode = o.mode || 'preview', print = o.plates === 'print';
    if (mode === 'production' && problems.length) {
      throw new Error('Production print refused: ' + problems.map(function (p) { return p.message; }).join(' '));
    }
    var els = [];
    function T(x, y, h, s, extra) { var e = { t: 'text', x: r2(x), y: r2(y), w: r2((extra && extra.w) || 60), h: r2(h), s: String(s), b: false, c: INK.abyss }; for (var k in extra) if (k !== 'w') e[k] = extra[k]; els.push(e); return e; }
    function lines(x, y, w, h, s, extra) { wrap(s, w, h, extra && extra.mono, extra && extra.ls).forEach(function (ln, i) { T(x, y + i * h * PITCH, h, ln, Object.assign({ w: w }, extra || {})); }); return y + wrap(s, w, h, extra && extra.mono, extra && extra.ls).length * h * PITCH; }

    // ── stock, ink panel ──
    if (!print) els.push({ t: 'rect', x: 0, y: 0, w: WRAP.w, h: WRAP.h, c: INK.stock, layer: 'stock' });
    els.push({ t: 'rect', x: 0, y: WRAP.ink, w: WRAP.w, h: WRAP.h - WRAP.ink, c: INK.abyss, layer: 'ink' });

    // ── BACK (0..90): the Legal Metrology table, the lot QR, the line, the maker ──
    var rows = [['PRODUCT', model.productCode ? model.productCode + (model.grade ? ' · ' + model.grade : '') : 'Not on file'],
      ['GENERIC NAME', model.genericName || 'Not on file'],
      ['NET QTY', model.netQty || 'Not on file'],
      ['MRP', model.mrp || 'Not on file'],
      ['MFD · USE BY', model.mfd && model.useBy ? model.mfd + ' · ' + model.useBy : 'From the batch at fill'],
      ['LOT', model.lot || 'Assigned at fill']];
    if (model.ifra) rows.push(['IFRA', model.ifra]); // a conformity line only with the certificate on file
    // OQ-LABEL-1: no reference / "INSPIRED BY" row. The benchmark reference is digital only and is never
    // printed on a pack or label (packages/contracts/src/rac/line.ts: surface 'label' never carries it).
    var ry = 7.5;
    rows.forEach(function (r) {
      T(6, ry + 0.25, 1.35, r[0], { mono: true, ls: 0.12, w: 19 });
      var ny = lines(26, ry, 31, 1.75, r[1], { mono: r[0] === 'LOT' || r[0] === 'PRODUCT' });
      ry = Math.max(ny, ry + 1.75 * PITCH) + 1.0;
    });
    var qrData = model.verifyUrl || model.lot;
    if (qrData) {
      els.push({ t: 'qr', x: 61, y: 7, w: 22, h: 22, d: qrData, c: INK.abyss });
      if (model.verifyUrl) { T(61, 31, 1.3, 'SCAN TO VERIFY LOT ·', { mono: true, ls: 0.12, w: 24 }); T(61, 33.4, 1.3, 'PDP · SDS · COA', { mono: true, ls: 0.12, w: 24 }); }
      else { T(61, 31, 1.3, 'LOT CODE', { mono: true, ls: 0.12, w: 24 }); } // no verify base configured: no "verify" promise
    }
    T(6, 71, 2.3, 'Because every great fragrance starts RAW.', { c: INK.paper, w: 80 });
    if (model.seller) {
      var ay = lines(6, 83, 80, 1.3, model.seller.address, { c: INK.paper });
      T(6, Math.max(ay + 0.6, 92), 1.3, model.seller.care, { c: INK.paper, w: 80 });
    } else {
      T(6, 86, 1.6, 'Manufacturer address and consumer care not on file', { c: INK.paper, w: 80, b: true });
    }

    // ── FRONT (90..190): name, accords, seal, sun; the ink band with mark, code, grade, pack ──
    // a long name takes a second line instead of running through the seal
    var ny2 = lines(96, 6.5, 62, 3.2, model.name || 'Product name not on file');
    if (model.accords.length) T(96, Math.max(12.6, ny2 + 1.2), 1.6, model.accords.join(' · '), { mono: true, ls: 0.2, w: 60 });
    els.push({ t: 'circle', x: 171, y: 18, r: 10.4, sw: 0.25, c: INK.abyss });
    els.push({ t: 'arctext', x: 171, y: 18, r: 8.0, h: 1.05, s: 'SEALED AT FILL · LOT TRACEABLE · BUILT FROM RAW ·', start: -96, mono: true, ls: 0.08, c: INK.abyss });
    els.push({ t: 'circle', x: 171, y: 18, r: 5.6, c: INK.abyss });
    els.push(logo(96, 69.5, 28));
    if (model.codeHead) {
      /* SHELL-FLUKE-7: "RAC 27" and "/ 1150" are ONE element: the tail starts where the head's own glyphs
         end (the browser measures it in the SVG, the font's widths in the PDF) and shares its baseline, so
         the gap is the design's and no width estimate can make them collide or drift apart. */
      T(96, 83.5, 6.2, model.codeHead, { c: INK.paper, w: 60, tail: { s: '/ ' + model.codeTail, h: 2.5, mono: true, gap: 2.2 } });
    } else T(96, 85, 2.2, 'Product code not on file', { c: INK.paper, w: 40, b: true });
    if (model.grade) { // 'ALIKE 95%': the word in white, its number in Burnt Honey
      var gr = model.grade.split(' ');
      T(143.5, 72.6, 2.4, gr[0], { mono: true, b: true, ls: 0.1, a: 'r', c: INK.paper, w: 30 });
      T(170, 70.5, 5, gr[1], { mono: true, b: true, a: 'r', c: INK.honey, w: 16 });
    } else T(150, 82.5, 2.0, model.material ? model.material.kind : 'GRADE NOT ON FILE', { mono: true, b: true, ls: 0.1, a: 'r', c: INK.paper, w: 36 });
    if (model.pack) T(150, 87.2, 3.6, model.pack, { a: 'r', c: INK.paper, w: 36 });

    // ── SIDE (190..240): GHS block above the horizon, barcode in the ink ──
    var hz = model.hazard;
    if (hz) {
      hz.pictograms.forEach(function (code, i) {
        var cx = 199 + i * 11.5, cy = 11, R = 5.2;
        els.push({ t: 'poly', c: INK.abyss, pts: [[cx, cy - R], [cx + R, cy], [cx, cy + R], [cx - R, cy]] });
        els.push({ t: 'poly', c: INK.stock, pts: [[cx, cy - R + 0.7], [cx + R - 0.7, cy], [cx, cy + R - 0.7], [cx - R + 0.7, cy]] });
        T(cx - 3.2, cy - 0.7, 1.2, code, { mono: true, b: true, w: 6.4 }); // the SDS's pictogram code; artwork: OQ-LABEL-5
      });
      T(194, 19.5, 1.5, 'SIGNAL WORD · ' + hz.signalWord, { mono: true, b: true, ls: 0.08, w: 44 });
      var py = hz.precautionary ? lines(194, 22.6, 43, 1.45, hz.precautionary) : 22.6;
      py += 0.6;
      if (hz.hazardous) py = lines(194, py, 43, 1.1, 'HAZARDOUS · ' + hz.hazardous, { mono: true }) + 0.2;
      py = lines(194, py, 43, 1.1, 'ALLERGENS · ' + (hz.allergens || 'SEE SDS'), { mono: true }) + 0.2;
      if (hz.flammable) lines(194, py, 43, 1.1, 'FLAMMABLE · YES', { mono: true });
    } else {
      // Fail closed: no diamond, no blank "HAZARDOUS –". Saying nothing would read as "nothing applies".
      lines(194, 7, 42, 2.1, HAZARD_NOT_ON_FILE, { b: true });
    }
    if (model.lot) {
      els.push({ t: 'rect', x: 193, y: 76.5, w: 44, h: 16.5, c: INK.paper, layer: 'knockout' });
      els.push({ t: 'code128', x: 195, y: 78, w: 40, h: 10, d: model.lot, c: INK.abyss });
      T(195, 89.4, 1.3, 'LOT ' + model.lot, { mono: true, ls: 0.1, w: 40 });
    }

    // ── preview stamp ──
    var notForSale = mode !== 'production';
    if (notForSale) {
      els.push({ t: 'rect', x: 0, y: 0, w: WRAP.w, h: 3.6, c: INK.abyss, layer: 'stamp' });
      T(3, 0.8, 1.6, 'PREVIEW · NOT FOR SALE' + (problems.length ? ' · ' + problems.length + ' fact' + (problems.length > 1 ? 's' : '') + ' not on file' : ''), { b: true, mono: true, ls: 0.1, c: INK.paper, w: 200 });
    }
    return { v: 1, size: 'wrap240', w: WRAP.w, h: WRAP.h, reprint: false, notForSale: notForSale, mode: mode, plates: print ? 'print' : 'preview', elements: els };
  }

  /* ── RP-WRAP: the approved pack label (owner, 22 Dec 2026) ──────────────────────────────
   * Look: the storefront hand-back, assets/tx-label_{C,A,R,S,F}.webp, which is the 1 kg label at 8 px to
   * the millimetre; every measure below that is not a size is read off that picture. Sizes: the v7 packaging
   * spec, "Label sizes". White label, three zones, one stripe at the foot that carries the grade.
   * Three things in the picture are not copied: its product code, its thin TM (the kit's logo is used), and
   * its two empty hazard diamonds with their placeholder sentence. */
  var PT = 25.4 / 72, MIN_PT = 5.5, DOT300 = 25.4 / 300;
  /* mm; mono and name in points; qr in mm. The picture's own type runs a little over the table's. */
  var LABELS = {
    '10 g': { w: 81.5, h: 30, stripe: 1.4, gap: 0.8, mono: 5.5, name: 8, qr: 6.2 },
    '25 g': { w: 103.5, h: 54, stripe: 2.4, gap: 1.2, mono: 6.2, name: 10.7, qr: 8.7 },
    '50 g': { w: 128.7, h: 35, stripe: 1.6, gap: 0.8, mono: 6, name: 9.4, qr: 6.9 },
    '100 g': { w: 147.5, h: 71, stripe: 3.2, gap: 1.6, mono: 6.3, name: 12, qr: 10.3 },
    '250 g': { w: 191.5, h: 89, stripe: 4, gap: 2, mono: 6.5, name: 13.2, qr: 12.1 },
    '500 g': { w: 235.5, h: 110, stripe: 5, gap: 2.4, mono: 6.6, name: 14.8, qr: 14.1 },
    '1 kg': { w: 279.5, h: 130, stripe: 5.8, gap: 2.9, mono: 6.8, name: 16.2, qr: 16 },
    '5 kg': { w: 360, h: 170, stripe: 7.6, gap: 3.7, mono: 6.8, name: 16.2, qr: 16 },
    '10 kg': { w: 300, h: 160, stripe: 7.2, gap: 3.5, mono: 6.8, name: 16.2, qr: 16 },
    '25 kg': { w: 340, h: 180, stripe: 8.1, gap: 4, mono: 6.8, name: 16.2, qr: 16 }
  };
  /** The spec's size for a net quantity, else null. The spec names its bottles by weight; its label board names the
   *  same six up to 500 by volume ("10 ml, 81.5 x 30 mm"). Past that a volume has no size: 1 L is not read as 1 kg. */
  function labelSize(nq) {
    var u = str(nq && nq.unit).toLowerCase(), v = Number(str(nq && nq.value)), g = u === 'kg' || u === 'kgs' ? v * 1000 : u === 'g' || u === 'gm' || u === 'gms' || (u === 'ml' && v <= 500) ? v : NaN;
    var key = g >= 1000 ? r2(g / 1000) + ' kg' : r2(g) + ' g';
    return Object.prototype.hasOwnProperty.call(LABELS, key) ? key : null;
  }

  /* The ripple, as a formula: rings 52.9 px apart in a picture 1040 px high, each bent by an eight-fold wave
   * and a slower twenty-four-fold one. [a cos 8t, b cos 24t, c sin 24t], in px, ring by ring from the centre;
   * fitted to the picture to within half a pixel. Past the picture's edge the last pattern is carried on. */
  var RINGS = [[17.7, 0.1, 0], [23.5, 0.2, -0.3], [27.2, -0.3, -0.6], [29.2, -0.9, -0.1], [29.7, -0.9, 1], [28.9, 0.5, 1.8], [26.9, 2.3, 0.7], [24.1, 2.3, -2], [20.6, -0.5, -3.7], [16.9, -4.1, -1.9],
    [13.2, -4.5, 2.9], [10.2, 0.1, 6.4], [8.9, 6.3, 4], [9.5, 7.2, -3.3], [10.2, 1.1, -8.3], [10.8, -6.8, -5.8], [11.5, -9.1, 2.7], [12.1, -2.7, 9.6], [12.7, 6.9, 8], [13.3, 11, -1.7]];
  function ripple(W, H) {
    var k = H / 1040, cx = W * 1251.5 / 2236, cy = H * 519.5 / 1040, reach = Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)) / k, segs = [];
    for (var n = 0; (n + 1) * 52.9 < reach; n++) {
      var c = RINGS[n] || [13.3 + 0.6 * (n - 19), 0.58 * n * Math.cos(-0.15 - (n - 19)), 0.58 * n * Math.sin(-0.15 - (n - 19))], open = false;
      for (var i = 0; i <= 360; i++) { // only the points on the label (and one either side) are kept
        var t = i * Math.PI / 180, R = (52.9 * (n + 2) + c[0] * Math.cos(8 * t) + c[1] * Math.cos(24 * t) + c[2] * Math.sin(24 * t)) * k, x = cx + R * Math.cos(t), y = cy + R * Math.sin(t);
        if (x < -4 || y < -4 || x > W + 4 || y > H + 4) { open = false; continue; }
        segs.push([open ? 'L' : 'M', r2(x), r2(y)]); open = true;
      }
    }
    return segs;
  }

  /* The four handling marks, drawn on the picture's grid (48 units to the millimetre, on a 1 kg label). */
  function arc(cx, cy, r, a0, a1) { var n = 6, out = [], s = (a1 - a0) / n, q = r / Math.cos(s / 2); for (var i = 0; i < n; i++) { var m = a0 + s * (i + 0.5), e = a0 + s * (i + 1); out.push(['Q', cx + q * Math.cos(m), cy + q * Math.sin(m), cx + r * Math.cos(e), cy + r * Math.sin(e)]); } return out; }
  function line() { var a = arguments, out = []; for (var i = 0; i < a.length; i += 2) out.push([i ? 'L' : 'M', a[i], a[i + 1]]); return out; }
  var MARKS = [].concat(
    line(95, 170, 135, 103, 176, 170, 215, 103, 257, 170), line(135, 103, 135, 310), line(215, 103, 215, 310), line(97, 339, 257, 339), // this way up
    line(472, 211), arc(570, 211, 98, Math.PI, 2 * Math.PI), [['Z']], line(570, 211, 570, 310), arc(541, 310, 29, 0, Math.PI), line(511, 72, 511, 102), line(570, 52, 570, 82), line(629, 72, 629, 102), // keep dry
    line(924, 242, 924, 93), arc(949, 93, 25, Math.PI, 2 * Math.PI), line(974, 93, 974, 242), line(974, 242), arc(949, 283, 48, -1.02, Math.PI + 1.02), line(985, 160, 1024, 100), line(876, 320, 912, 268), // temperature
    line(1332, 60, 1332, 132), line(1242, 100, 1292, 152), line(1422, 100, 1372, 152), line(1242, 300, 1332, 210, 1422, 300), line(1293, 280, 1293, 339, 1371, 339, 1371, 280)); // away from heat
  function place(segs, dx, dy, k) { return segs.map(function (s) { return s.map(function (v, i) { return i === 0 ? v : r2((v + 0) * k + (i % 2 ? dx : dy)); }); }); }

  /**
   * opts.mode 'preview' | 'production' (refused while any fact is missing, or while this size has no room for
   * a statutory line); opts.plates 'print' leaves off the stock and the ripple, whose light tint some printers band.
   * The template says what it could not hold: leftOff [{ field, statutory }].
   */
  function template(composed, opts) {
    var o = opts || {}, model = composed.model, problems = composed.problems || [];
    if (!model.size) return presentTemplate(composed, opts); // a pack the spec has no size for keeps the label it had
    var mode = o.mode || 'preview', print = o.plates === 'print', production = mode === 'production';
    if (production && problems.length) throw new Error('Production print refused: ' + problems.map(function (p) { return p.message; }).join(' '));
    // smaller safety and trace text, never under 5.5 pt, before a line the law wants is left off
    var big = LABELS[model.size].mono * 1.11 * PT, best = null;
    [big, big * 0.92, MIN_PT * PT].forEach(function (fs, i, all) {
      if (best && !best.must) return;
      var d = draw(model, problems, mode, print, Math.max(MIN_PT * PT, fs)); d.must = d.leftOff.filter(function (l) { return l.statutory; }).length;
      if (!best || d.must < best.must) { best = d; best.fs = fs; }
    });
    if (best.nameScale < 0.75) { // on the narrowest labels the name needs the badge's line
      var bare = draw(model, problems, mode, print, Math.max(MIN_PT * PT, best.fs), true); bare.must = bare.leftOff.filter(function (l) { return l.statutory; }).length;
      if (bare.nameScale > best.nameScale || bare.must < best.must) best = bare;
    }
    var must = best.leftOff.filter(function (l) { return l.statutory; }); delete best.must; delete best.fs; delete best.nameScale;
    if (production && must.length) throw new Error('Production print refused: the ' + model.size + ' label has no room for ' + must.map(function (l) { return l.field; }).join(', ') + ' at ' + MIN_PT + ' pt. It has to go on a peel-back ply or the carton first.');
    return best;
  }
  function draw(model, problems, mode, print, fb, noBadge) {
    var production = mode === 'production', B = root.RaBrandMarks || null, ART = root.RaPackArt || null, Z = LABELS[model.size], W = Z.w, H = Z.h, els = [], leftOff = [];
    var k = Z.name / 16.2, v = H / 130, tall = H >= 71;                       // the front's scale, the height's scale
    var fm = Math.max(MIN_PT, Z.mono * (H >= 71 ? 1.037 : 1)) * PT, small = MIN_PT * PT; // mono type, the floor; fb is the text's size
    if (!tall) fb = Math.min(fb, fm);
    var top = Math.max(3.1, 0.069 * H), stripeTop = r2(H - Z.gap - Z.stripe), bottom = stripeTop - Math.max(1.3, 0.059 * H), m = Math.max(2.2, 0.033 * W);
    var zone = W >= 147 ? [[m, 0.335 * W], [0.3665 * W, 0.633 * W], [0.70 * W, 0.9505 * W]] : [[m, 0.305 * W], [0.325 * W, 0.625 * W], [0.65 * W, W - m]];
    function add(e) { els.push(e); return e; }
    /** Text on a baseline, sized by its font size in mm. */
    function B_(x, base, fs, s, extra) { var h = Math.ceil(fs / TEXT_EM * 100) / 100, e = { t: 'text', x: r2(x), y: r2(base - h), w: 60, h: h, s: String(s), b: false, c: INK.abyss }; for (var q in extra) e[q] = extra[q]; e.w = r2(e.w); return add(e); }
    function wide(s, fs, mono, ls) { return String(s).length * fs * ((mono ? 0.6 : 0.56) + (ls || 0)); }
    /** Lines that fit w. '& Bergamot' and a telephone number stay whole; an address too long for the line breaks after its @. */
    function fold(s, w, fs, mono, ls) {
      s = String(s).replace(/& /g, '&\u0001').replace(/(\d) (?=\d)/g, '$1\u0001').split(' ').map(function (q) { return wide(q, fs, mono, ls) > w ? q.replace('@', '@ ') : q; }).join(' ');
      return wrap(s, w, fs / TEXT_EM, mono, ls).map(function (l) { return l.replace(/\u0001/g, ' '); });
    }
    function fits(lines, w, fs, mono, ls) { return lines.every(function (l) { return wide(l, fs, mono, ls) <= w + 0.01; }); }
    var CAP = 0.73, LEAD = 1.32; // cap height and line pitch, of the font size

    // ── the ground: ripple, then the stripe ──
    if (!print) { add({ t: 'rect', x: 0, y: 0, w: W, h: H, c: INK.stock, layer: 'stock' }); add({ t: 'art', segs: ripple(W, H), sw: r2(Math.max(0.12, 0.36 * v)), c: INK.abyss, tint: 0.065, layer: 'ripple' }); }
    var kind = model.material ? 'material' : model.grade ? model.grade.split(' ')[0] : null, hair = r2(Math.max(0.15, 0.49 * v)), sh = Z.stripe;
    if (kind && kind !== 'material') {
      add({ t: 'rect', x: 0, y: stripeTop, w: W, h: sh, c: kind === 'CLOSE' ? INK.abyss : kind === 'RESEMBLE' ? INK.silver : INK.stock, layer: 'stripe' });
      if (kind !== 'CLOSE') { add({ t: 'rect', x: 0, y: stripeTop, w: W, h: hair, c: INK.abyss, layer: 'stripe' }); add({ t: 'rect', x: 0, y: r2(stripeTop + sh - hair), w: W, h: hair, c: INK.abyss, layer: 'stripe' }); }
    } else if (kind) { // dotted, a whole number of dots round the bottle so the join does not show
      var n = Math.round(W / (3.14 * sh / 5.8)), dr = r2(0.145 * sh);
      for (var i = 0; i < n; i++) [stripeTop + dr, stripeTop + sh - dr].forEach(function (y) { add({ t: 'circle', x: r2((i + 0.5) * W / n), y: r2(y), r: dr, c: INK.abyss, layer: 'stripe' }); });
    }

    // ── FRONT ──
    var F0 = zone[1][0], F1 = zone[1][1], fw = F1 - F0, y = top + CAP * fm, code = model.productCode || 'Product code not on file';
    if (noBadge) leftOff.push({ field: 'AROMA WET LAB', statutory: false });
    var ls = noBadge ? undefined : [0.15, 0.1, 0.05].filter(function (l) { return (3.55 + 13 * (0.6 + l)) * fm <= fw; })[0];
    if (ls !== undefined && B) { // AROMA WET LAB between two brand dots
      var dr2 = 0.62 * fm, tw = 13 * (0.6 + ls) * fm, dy = y - CAP * fm / 2;
      [F0 + dr2, F0 + 1.85 * fm + tw + 0.47 * fm + dr2].forEach(function (x) { var d = B.dot(x, dy, dr2); add({ t: 'art', segs: d.dot, c: INK.abyss }); add({ t: 'art', segs: d.ripple, sw: d.sw, c: INK.abyss, tint: 0.62, clip: d.dot }); });
      B_(F0 + 1.85 * fm, y, fm, 'AROMA WET LAB', { mono: true, ls: ls, w: tw });
    }
    var badge = ls !== undefined && B ? 1.85 * fm + 13 * (0.6 + ls) * fm + 1.7 * fm : 0, rightRows = (model.material ? [model.material.kind] : []).concat([code]);
    var rightRight = badge + fm + wide(rightRows[0], fm, true, 0.15) <= fw;
    rightRows.forEach(function (s, i) { // the code (and a material's kind) on the right; under the badge where the zone is narrow
      var l = [0.15, 0.1, 0.05, 0].filter(function (q) { return wide(s, fm, true, q) <= fw; })[0] || 0;
      if (badge && i === 0 && badge + fm + wide(s, fm, true, l) > fw) y += LEAD * fm; else if (i) y += LEAD * fm;
      if (badge && y === top + CAP * fm || i && rightRight) B_(F0, y, fm, s, { mono: true, ls: l, a: 'r', w: fw }); else B_(F0, y, fm, s, { mono: true, ls: l, w: fw });
    });
    // from the foot up: logo, net, grade, name
    var net = 'NET ' + (model.netQty || 'Not on file').toUpperCase(), nl = wide(net, fm, true, 0.15) + 41.2 * k + 1 <= fw ? 0.15 : 0.03, lw = Math.max(18, Math.min(41.2 * k, fw - wide(net, fm, true, nl) - 1.5));
    if (lw + 1 + wide(net, fm, true, nl) > fw) lw = Math.min(fw, Math.max(18, tall ? 41.2 * k : 20 * v * 4)); // the net quantity takes its own row, so the logo may be wider
    lw = Math.min(lw, fw); var lh = lw * LOGO_K, logoTop = bottom - lh;
    var netBeside = lw + 1 + wide(net, fm, true, nl) <= fw;
    add({ t: 'logo', v: 'ripple', x: r2(F0), y: r2(logoTop), w: r2(lw), h: r2(lh), c: INK.abyss, bg: INK.paper });
    if (netBeside) B_(F0, bottom - 0.085 * lh, fm, net, { mono: true, ls: nl, a: 'r', w: fw });
    else { y += LEAD * fm; B_(F0, y, fm, net, { mono: true, ls: 0.05, w: fw }); }
    var gy = logoTop - Math.max(1, 6 * k), gf = Math.max(small, 3.21 * k), word = model.material ? 'MATERIAL' : model.grade ? model.grade.split(' ')[0] : 'GRADE NOT ON FILE';
    B_(F0, gy, gf, word, { mono: true, ls: 0.12, w: fw, b: !model.grade && !model.material });
    if (model.grade) digits(F1, gy + 0.8 * k, 10.06 * k, model.grade.split(' ')[1]);
    function digits(right, base, fs, s) {
      if (!B || !ART || !ART.digits || !s.split('').every(function (c) { return ART.digits[c]; })) { B_(right - 30, base, fs, s, { a: 'r', c: INK.honey, w: 30 }); return; }
      var total = s.split('').reduce(function (a, c) { return a + ART.digits[c].a; }, 0) * fs / 1000, x = right - total, segs = [];
      s.split('').forEach(function (c) { segs = segs.concat(B.segments(ART.digits[c].d, x, base, fs / 1000)); x += ART.digits[c].a * fs / 1000; });
      add({ t: 'art', segs: segs, c: INK.honey, s: s, layer: 'grade' });
    }
    var fn = Z.name * 1.22 * PT, base0 = gy - Math.max(gf * CAP + 1, 6.57 * k), nameBase = base0, nameTop = y + 0.6 * fm, ok = false, name = model.name || 'Product name not on file', nl2;
    for (; ; fn -= 0.05) { // '& Bergamot' starts its own line, as in the picture; a long name takes more lines, then smaller type
      ok = [[0.64, 1, 3], [1, 1, 99], [1, 0, 99]].some(function (t) {
        nl2 = (t[1] ? name.split(/\s+(?=&\s)/) : [name]).reduce(function (a, q) { return a.concat(fold(q, fw * t[0], fn)); }, []);
        nameBase = wide(nl2[nl2.length - 1], fn) > fw - 13.5 * k && model.grade ? Math.min(base0, gy - 6.6 * k - 0.24 * fn) : base0; // clear of the number
        return nl2.length <= t[2] && fits(nl2, fw * t[0], fn) && nameBase - (nl2.length - 1) * 1.1 * fn - CAP * fn >= nameTop;
      });
      if (ok || fn - 0.05 < small) break;
    }
    if (!ok) { // it does not fit at 5.5 pt: say so, and print what does, never over another line
      var room = Math.max(1, Math.floor((nameBase - CAP * fn - nameTop) / (1.1 * fn)) + 1);
      if (nl2.length > room) { nl2 = nl2.slice(0, room); nl2[room - 1] += '…'; }
      leftOff.push({ field: 'the whole product name', statutory: true });
    }
    var nameCap = nameBase - (nl2.length - 1) * 1.1 * fn - CAP * fn;
    nl2.forEach(function (s, i) { B_(F0, nameBase - (nl2.length - 1 - i) * 1.1 * fn, fn, s, { w: fw }); });
    // the notes: only what the record gives, only where they fit
    var notes = model.base && model.top ? [['BASE', model.base], ['TOP', model.top]] : model.material && model.material.use ? [['USE', model.material.use]] : [];
    if (notes.length) {
      var ny = y + Math.max(1.6 * fm, 7.3 * v), vy = ny + Math.max(LEAD * fb, 4.75 * v), col = 0.553 * fw, nf = fb * 1.12;
      var said = notes.map(function (q, i) { return fold(q[1], notes.length === 1 ? fw : i ? fw - col : col - 0.5 * nf, nf); }), deep = Math.max.apply(null, said.map(function (a) { return a.length; }));
      if (vy + ((deep - 1) * LEAD + 0.4) * nf < nameCap && said.every(function (a, i) { return fits(a, notes.length === 1 ? fw : i ? fw - col : col, nf); })) {
        notes.forEach(function (q, i) { B_(F0 + i * col, ny, fm, q[0], { mono: true, ls: 0.12, w: fw - col }); said[i].forEach(function (l, d) { B_(F0 + i * col, vy + d * LEAD * nf, nf, l, { w: i || notes.length === 1 ? fw - i * col : col }); }); });
        y = vy + (deep - 1) * LEAD * nf;
      } else leftOff.push({ field: notes.map(function (q) { return q[0]; }).join(' and '), statutory: false });
    }
    if (model.accords.length) {
      var ac = model.accords.join(' · '), ay2 = y + Math.max(1.5 * fm, 4.75 * v);
      if (ay2 + 0.4 * fm < nameCap && wide(ac, fm, true, 0.05) <= fw) B_(F0, ay2, fm, ac, { mono: true, ls: 0.05, w: fw }); else leftOff.push({ field: 'the accords', statutory: false });
    }

    // ── TRACE: barcode, lot, dates, generic name, IFRA; MRP and the QR at the foot ──
    var T0 = zone[2][0], T1 = zone[2][1], tw0 = T1 - T0, ty = top;
    if (model.lot) {
      var mods = 11 * model.lot.length + 35, dots = [3, 2].filter(function (d) { var q = 10 * d * DOT300, w = mods * d * DOT300; return T0 - q >= F1 + 0.2 && T0 + w + q <= W - 0.2 && T0 + w <= T1 + 0.01; })[0];
      if (dots) {
        var bm = dots * DOT300, bw = mods * bm, bh = r2(Math.max(5, 7.7 * v));
        add({ t: 'rect', x: r2(T0 - 10 * bm), y: r2(ty - 0.8), w: r2(bw + 20 * bm), h: r2(bh + 1.6), c: INK.paper, layer: 'knockout' });
        add({ t: 'code128', x: r2(T0), y: r2(ty), w: r2(bw), h: bh, d: model.lot, c: INK.abyss });
        ty += bh + (tall ? 0.55 : 0.35) * fm;
        if (tall) { ty += CAP * fm; B_(T0, ty, fm, 'LOT ' + model.lot, { mono: true, ls: 0.1, w: tw0 }); ty += Math.max(0.5 * fm, 5.2 * v); }
      } else leftOff.push({ field: 'the lot barcode (' + model.lot + ' is too long for this width; the QR and the printed lot stay)', statutory: false });
    }
    // the foot first, so the rows know where to stop
    var qrData = model.verifyUrl || model.lot, foot = bottom, fx = T1;
    if (qrData) {
      var ver = [14, 26, 42, 62, 84, 106, 122, 152].filter(function (c) { return c < qrData.length; }).length + 1, qn = 17 + 4 * ver, qs = r2(Math.max(Z.qr, qn * 3 * DOT300)), qq = 4 * qs / qn;
      add({ t: 'rect', x: r2(T1 - qs - qq), y: r2(bottom - qs - qq), w: r2(qs + 2 * qq), h: r2(qs + 2 * qq), c: INK.paper, layer: 'knockout' });
      add({ t: 'qr', x: r2(T1 - qs), y: r2(bottom - qs), w: qs, h: qs, d: qrData, c: INK.abyss });
      foot = bottom - qs - qq; fx = T1 - qs - qq;
    }
    var beside = fx - T0 - 0.4, mrp = fold('MRP ' + (model.mrp || 'Not on file'), beside, fb), my = bottom;
    mrp.slice().reverse().forEach(function (s, i) { B_(T0, bottom - i * LEAD * fb, fb, s, { w: beside }); my = bottom - i * LEAD * fb - CAP * fb; });
    var caption = !qrData ? [] : model.verifyUrl ? ['SCAN TO VERIFY LOT ·', 'PDP · SDS · COA'] : ['LOT CODE'];
    if (caption.length && my - 0.7 * fm - caption.length * LEAD * fm > (tall ? bottom - Z.qr - 4 : 1e9) && caption.every(function (s) { return wide(s, small, true, 0.05) <= beside; })) {
      caption.forEach(function (s, i) { B_(T0, my - 0.8 * fm - (caption.length - 1 - i) * LEAD * small, small, s, { mono: true, ls: 0.05, w: beside }); }); my -= 0.8 * fm + caption.length * LEAD * small;
    }
    var limit = Math.min(foot, my - 0.35 * fm), pitch = Math.max(LEAD * fm, tall ? 5.0 * v : 0), broad = tw0 >= 45, lab = broad ? 9.6 * fm : 4.75 * fm;
    var table = [['LOT', model.lot || 'Assigned at fill', 1, 1], ['MADE', model.mfd || 'From the batch at fill', 1, 1], ['USE BY', model.useBy || 'From the batch at fill', 1, 1], [broad ? 'GENERIC NAME' : 'GENERIC', model.genericName || 'Not on file', 0, 1]];
    if (model.ifra) table.push(['IFRA', model.ifra, 0, 0]);
    ty += CAP * fm;
    table.forEach(function (r) {
      var vl = fold(r[1], tw0 - lab, r[2] ? fm : fb, !!r[2], 0), last = ty + (vl.length - 1) * LEAD * fm;
      if (last > limit || !fits(vl, tw0 - lab, r[2] ? fm : fb, !!r[2], 0)) { leftOff.push({ field: r[0] === 'IFRA' ? 'the IFRA line' : r[0].toLowerCase().replace('generic', 'generic name').replace('name name', 'name'), statutory: !!r[3] }); return; }
      if (tall) add({ t: 'rect', x: r2(T0), y: r2(ty - CAP * fm - (pitch - CAP * fm) / 2 - 0.05), w: r2(tw0), h: 0.1, c: INK.silver, layer: 'rule' });
      B_(T0, ty, fm, r[0], { mono: true, ls: broad ? 0.12 : 0.03, w: lab });
      vl.forEach(function (s, i) { B_(T0 + lab, ty + i * LEAD * fm, r[2] ? fm : fb, s, { mono: !!r[2] || undefined, w: tw0 - lab }); });
      ty = last + pitch;
    });
    var spare = [{ x: T0, w: tw0, y: ty + 0.3 * fm, limit: limit }];

    // ── SAFETY: the record's pictograms and words, who made it, how to handle it ──
    var S0 = zone[0][0], S1 = zone[0][1], sw = S1 - S0, sy = top, hz = model.hazard, sf = tall ? fb : small;
    if (hz) { // only the pictograms the record names, in the owner's artwork; never an empty diamond
      var g = Math.max(7.4, 14.5 * v), gap = 0.09 * g; g = Math.min(g, (sw - gap * (hz.pictograms.length - 1)) / hz.pictograms.length);
      hz.pictograms.forEach(function (codeP, i) {
        var x = S0 + i * (g + gap), a = ART && ART.ghs && ART.ghs[codeP];
        if (a && B) {
          add({ t: 'art', segs: [['M', x + g / 2, sy], ['L', x + g, sy + g / 2], ['L', x + g / 2, sy + g], ['L', x, sy + g / 2], ['Z']], c: INK.paper });
          add({ t: 'art', segs: B.segments(a.frame, x, sy, g / 1000), c: INK.red, ghs: codeP }); add({ t: 'art', segs: B.segments(a.symbol, x, sy, g / 1000), c: INK.black });
        } else B_(x, sy + g / 2, small, codeP, { mono: true, b: true, w: g }); // the code in words, when the artwork is not loaded
      });
      sy += g + 0.55 * sf;
    }
    if (tall) { sy += CAP * sf * 1.16; B_(S0, sy, sf * 1.16, 'Safety', { b: true, w: sw }); sy += Math.max(0.35 * sf, 1.6 * v); }
    var marksH = H >= 71 ? (H >= 89 ? 14 * v : 6.6 * v) : 0, box = { x: S0, w: sw, y: sy, limit: bottom - marksH };
    /** A block of lines in the safety zone, else in the trace zone's spare rows, else named as left off. */
    function block(field, statutory, s, extra) {
      var x = Object.assign({}, extra), zones = x.trace ? spare.concat([box]) : [box].concat(spare); delete x.trace; var mono = !!x.mono;
      for (var q = 0; q < zones.length; q++) {
        var b = zones[q], ln = fold(s, b.w, sf, mono, x.ls), pit = LEAD * sf, first = b.y + CAP * sf + 0.25 * sf;
        if (first + (ln.length - 1) * pit > b.limit + 0.01 || !fits(ln, b.w, sf, mono, x.ls)) continue;
        ln.forEach(function (l, i) { B_(b.x, first + i * pit, sf, l, Object.assign({ w: b.w }, x)); });
        b.y = first + (ln.length - 1) * pit + (tall ? 0.5 : 0.2) * sf; return;
      }
      leftOff.push({ field: field, statutory: statutory });
    }
    if (hz) {
      block('the signal word', true, 'SIGNAL WORD · ' + hz.signalWord, { mono: true, b: true });
      if (hz.hazardous) block('the hazard statements', true, 'HAZARDOUS · ' + hz.hazardous);
    } else block('the hazard line', true, HAZARD_NOT_ON_FILE, { b: true }); // no diamond, no blank: silence would read as "nothing applies"
    var who = function () {
      if (model.seller) { block('the maker’s name, address and country of origin', true, model.seller.address, { trace: H < 89 }); block('customer care', true, model.seller.care, { trace: H < 89 }); }
      else block('the maker’s name and address', true, 'Manufacturer address and consumer care not on file', { b: true });
    };
    if (H < 89) who(); // on the narrow sizes the maker comes before the longer safety text
    if (hz) {
      if (hz.precautionary) block('the precautionary text', true, hz.precautionary);
      block('the allergens', true, 'ALLERGENS · ' + (hz.allergens || 'SEE SDS'));
      if (hz.flammable) block('the flammable line', true, 'FLAMMABLE · YES');
    }
    if (H >= 89) who();
    if (marksH) {
      var mk = Math.max(0.6, v) / 48, letters = H >= 89 && B, base = bottom - (letters ? 5.6 * v : 0);
      add({ t: 'art', segs: place(MARKS, S0 - 95 * mk, base - 349 * mk, mk), sw: r2(20 * mk), c: INK.abyss, layer: 'marks' });
      if (letters) add({ t: 'logo', v: 'letters', x: r2(S0), y: r2(bottom - 6.4 * v * 200 / 612), w: r2(6.4 * v), h: r2(6.4 * v * 200 / 612), c: INK.abyss });
    }

    if (!production) { // in the top margin, inside the cut, so it cannot be trimmed away
      var bar = r2(Math.min(top - 0.3 * fm, Math.max(2.5, 0.034 * H)));
      add({ t: 'rect', x: 0, y: 0, w: W, h: bar, c: INK.abyss, layer: 'stamp' });
      B_(m, (bar + CAP * small) / 2, small, 'PREVIEW · NOT FOR SALE' + (problems.length ? ' · ' + problems.length + ' fact' + (problems.length > 1 ? 's' : '') + ' not on file' : ''), { b: true, mono: true, ls: 0.05, c: INK.paper, w: W - 2 * m });
    }
    return { v: 1, size: 'label ' + model.size, w: W, h: H, reprint: false, notForSale: !production, mode: mode, plates: print ? 'print' : 'preview', leftOff: leftOff, nameScale: fn / (Z.name * 1.22 * PT), elements: els };
  }

  /* The tamper band's repeat, 40 x 8 mm (assets/tx-band.webp): the line, ending in the logo's letters, and the call.
     The picture sets them side by side on a 53 mm repeat; on 40 mm they take two lines, to stay at 5.5 pt. */
  function capStrip() {
    var h = r2(Math.ceil(MIN_PT * PT / TEXT_EM * 100) / 100), s = 'Because every great fragrance starts';
    return { v: 1, size: 'cap40x8', w: 40, h: 8, reprint: false, elements: [
      { t: 'rect', x: 0, y: 0, w: 40, h: 8, c: INK.abyss },
      { t: 'text', x: 0.6, y: r2(3.3 - h), w: 33, h: h, s: s, c: INK.paper },
      { t: 'logo', v: 'letters', x: 34.2, y: 1.72, w: 4.9, h: 1.6, c: INK.paper },
      { t: 'text', x: 0.6, y: r2(6.4 - h), w: 32, h: h, s: 'RIP IT TO SNIFF IT', mono: true, ls: 0.15, c: INK.paper }
    ] };
  }

  /* Smaller stock: the front panel only (code, grade, pack, lot, hazard), laid out by label-render's
     own build() so every printer language, the 1.15 rule and the scan-code floors apply unchanged. */
  function smallContent(composed, opts) {
    var o = opts || {}, m = composed.model, problems = composed.problems || [];
    if (o.mode === 'production' && problems.length) throw new Error('Production print refused: ' + problems.map(function (p) { return p.message; }).join(' '));
    var lines = [['Code', m.productCode ? m.productCode + (m.grade ? ' · ' + m.grade : '') : 'not on file'], ['Pack', m.pack || null],
      ['Lot', m.lot || 'assigned at fill'], ['Hazard', m.hazard ? m.hazard.signalWord + ' · ' + m.hazard.pictograms.join(' ') : HAZARD_NOT_ON_FILE]];
    if (m.mrp) lines.push(['MRP', m.mrp]);
    if (m.mfd) lines.push(['Mfd', m.mfd]);
    return { brand: 'RESEARCH-LED AROMA WORKS', banner: o.mode === 'production' ? undefined : 'PREVIEW · NOT FOR SALE', title: m.name || m.productCode, lines: lines, code: m.lot || undefined,
      stripe: m.material ? 'material' : m.grade ? m.grade.split(' ')[0].toLowerCase() : undefined };
  }

  /* ── SVG: the screen preview and the browser print ───────────────────────────────── */
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  /* Whole literal attributes, so both repos' face scanners read the two faces (fonts-only-two, check-brand). */
  var MONO = ' font-family="JetBrains Mono, ui-monospace, monospace"', SANS = ' font-family="Manrope, system-ui, sans-serif"';
  /** deps: { code128Bars, qrMatrix } (RaLabel's, or ALEMBIC's equivalents). Without them a code is drawn as its text. */
  function svg(t, deps) {
    var D = deps || {}, out = [];
    out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + t.w + 'mm" height="' + t.h + 'mm" viewBox="0 0 ' + t.w + ' ' + t.h + '" data-shell-fluke="' + esc(t.size) + '"' + (t.notForSale ? ' data-not-for-sale="1"' : '') + '>');
    t.elements.forEach(function (e) {
      var fill = ' fill="' + (e.c || '#000') + '"';
      if (e.t === 'rect' || e.t === 'line') out.push('<rect x="' + e.x + '" y="' + e.y + '" width="' + e.w + '" height="' + e.h + '"' + fill + '/>');
      else if (e.t === 'path') out.push('<path fill-rule="evenodd" d="' + e.rings.map(function (r) { return 'M' + r.map(function (p) { return p[0] + ',' + p[1]; }).join('L') + 'Z'; }).join('') + '"' + fill + '/>');
      else if (e.t === 'art') { // RP-WRAP: outlines the template carries
        var ink = e.tint ? tinted(e.c, e.tint) : e.c, cid = 'art-' + out.length;
        if (e.clip) out.push('<clipPath id="' + cid + '"><path d="' + dOf(e.clip) + '"/></clipPath>');
        out.push('<path d="' + dOf(e.segs) + '"' + (e.clip ? ' clip-path="url(#' + cid + ')"' : '') + (e.ghs ? ' data-ghs="' + e.ghs + '"' : '') + (e.sw ? ' fill="none" stroke="' + ink + '" stroke-width="' + e.sw + '"' : ' fill="' + ink + '"') + (e.s ? ' aria-label="' + esc(e.s) + '"' : '') + '/>');
      }
      else if (e.t === 'logo') { // REBRAND-2: the kit's outlines
        var BM = D.marks || root.RaBrandMarks;
        if (!BM) { out.push('<rect x="' + e.x + '" y="' + e.y + '" width="' + e.w + '" height="' + e.h + '" fill="none" stroke="' + e.c + '" stroke-width="0.2" data-mark-missing="logo"/>'); return; }
        out.push('<g data-logo="' + e.w + '">' + BM.logoShapes(e.x, e.y, e.w, e.c, e.v, e.bg) + '</g>');
      }
      else if (e.t === 'poly') out.push('<polygon points="' + e.pts.map(function (p) { return p[0] + ',' + p[1]; }).join(' ') + '"' + fill + '/>');
      else if (e.t === 'circle') out.push('<circle cx="' + e.x + '" cy="' + e.y + '" r="' + e.r + '"' + (e.sw ? ' fill="none" stroke="' + e.c + '" stroke-width="' + e.sw + '"' : fill) + '/>');
      else if (e.t === 'text') {
        var fs = r2(e.h * TEXT_EM);
        out.push('<text x="' + (e.a === 'r' ? r2(e.x + e.w) : e.x) + '" y="' + r2(e.y + e.h) + '" font-size="' + fs + '"' + (e.mono ? MONO : SANS) + ' font-weight="' + (e.b ? 700 : 400) + '"' +
          (e.ls ? ' letter-spacing="' + r2(e.ls * fs) + '"' : '') + (e.a === 'r' ? ' text-anchor="end"' : '') + fill + '>' + esc(e.s) +
          (e.tail ? '<tspan dx="' + e.tail.gap + '" font-size="' + r2(e.tail.h * TEXT_EM) + '"' + (e.tail.mono ? MONO : SANS) + ' font-weight="400">' + esc(e.tail.s) + '</tspan>' : '') + '</text>');
      } else if (e.t === 'arctext') {
        var id = 'arc' + Math.round(e.x * 10) + '-' + Math.round(e.y * 10), a0 = (e.start || 0) * Math.PI / 180;
        var sx = r2(e.x + e.r * Math.sin(a0)), sy = r2(e.y - e.r * Math.cos(a0)), mx = r2(e.x - e.r * Math.sin(a0)), my = r2(e.y + e.r * Math.cos(a0));
        // two half circles: one arc whose ends coincide is dropped by renderers
        out.push('<path id="' + id + '" d="M' + sx + ',' + sy + ' A' + e.r + ',' + e.r + ' 0 0 1 ' + mx + ',' + my + ' A' + e.r + ',' + e.r + ' 0 0 1 ' + sx + ',' + sy + '" fill="none"/>');
        var fs2 = r2(e.h * TEXT_EM);
        out.push('<text font-size="' + fs2 + '"' + (e.mono ? MONO : SANS) + (e.ls ? ' letter-spacing="' + r2(e.ls * fs2) + '"' : '') + fill + '><textPath href="#' + id + '">' + esc(e.s) + '</textPath></text>');
      } else if (e.t === 'code128') {
        if (!D.code128Bars) { out.push('<text x="' + e.x + '" y="' + (e.y + 4) + '" font-size="3"' + MONO + fill + '>' + esc(e.d) + '</text>'); return; }
        var cb = D.code128Bars(e.d), k = e.w / cb.modules;
        out.push('<g data-code128="' + esc(e.d) + '"' + fill + ' shape-rendering="crispEdges">' + cb.bars.map(function (b) { return '<rect x="' + r2(e.x + b[0] * k) + '" y="' + e.y + '" width="' + r2(b[1] * k) + '" height="' + e.h + '"/>'; }).join('') + '</g>');
      } else if (e.t === 'qr') {
        if (!D.qrMatrix) { out.push('<text x="' + e.x + '" y="' + (e.y + 4) + '" font-size="2"' + MONO + fill + '>' + esc(e.d) + '</text>'); return; }
        var M = D.qrMatrix(e.d), q = e.w / M.length, cells = [];
        M.forEach(function (row, r) { row.forEach(function (dk, c) { if (dk) cells.push('<rect x="' + r2(e.x + c * q) + '" y="' + r2(e.y + r * q) + '" width="' + r2(q + 0.01) + '" height="' + r2(q + 0.01) + '"/>'); }); });
        out.push('<g data-qr="' + esc(e.d) + '"' + fill + ' shape-rendering="crispEdges">' + cells.join('') + '</g>');
      }
    });
    out.push('</svg>');
    return out.join('');
  }

  function dOf(segs) { return segs.map(function (s) { return s[0] + s.slice(1).map(function (v) { return Math.round(v * 1000) / 1000; }).join(' '); }).join(''); }
  function tinted(c, t) { return '#' + [1, 3, 5].map(function (i) { return ('0' + Math.round(255 + (parseInt(c.slice(i, i + 2), 16) - 255) * t).toString(16)).slice(-2); }).join(''); }
  /** Every string the template would print, in order (tests and the print gate read this). */
  function texts(t) { return t.elements.filter(function (e) { return e.t === 'text' || e.t === 'arctext' || (e.t === 'art' && e.s); }).map(function (e) { return e.tail ? e.s + ' ' + e.tail.s : e.s; }); }

  return { INK: INK, PRINT_INKS: PRINT_INKS, WRAP: WRAP, TEXT_EM: TEXT_EM, PITCH: PITCH, GRADES: GRADES, GHS: GHS, HAZARD_NOT_ON_FILE: HAZARD_NOT_ON_FILE,
    LABELS: LABELS, labelSize: labelSize, compose: compose, template: template, capStrip: capStrip, smallContent: smallContent, svg: svg, texts: texts, wrap: wrap };
});
