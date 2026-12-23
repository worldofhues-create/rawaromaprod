/* RAC-CODES-RP-2: the RAC code and grade, for RawProd's browser screens.
 *
 * The browser cannot load packages/contracts/src/rac (TypeScript). This is the
 * DISPLAY half of it, and contract-guard-rac-codes.test.ts runs both over the
 * same codes and asserts they agree, so a floor screen cannot read a code the
 * label or the server search reads differently.
 *
 *   RacCode.line('RAC 27 / 1150', 'RAC 27 / 1150 / 1K / ALIKE')  -> 'RAC 27 / 1150 · 1K · ALIKE 90%'
 *   RacCode.version('RAC 27 / 1150 / ALIKE', 3)                  -> 'RAC 27 / 1150 / ALIKE / F3'
 *
 * A code that is not a RAC code (DEMO-MAT-0001, an old SKU) is returned as it
 * was: nothing is renamed on a screen by guesswork.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RacCode = api;
})(typeof self !== 'undefined' ? self : this, function () {
  var PCT = { RESEMBLE: 70, ALIKE: 90, CLOSE: 99, MATERIAL: null };
  /* RAW-NAME (owner, 20 Dec 2026): RAW OS issues every NEW code as RAW; a code already issued stays RAC and
     keeps resolving. Both prefixes are house codes, and a code keeps the prefix it was issued with. */
  var PRODUCT = /^(RA[CW]) (\d{2}) \/ (\d{4})$/;
  var VARIANT = /^(RA[CW]) (\d{2}) \/ (\d{4}) \/ ([A-Z0-9]+) \/ (RESEMBLE|ALIKE|CLOSE|MATERIAL)$/;
  var FORMULA = /^(RA[CW]) (\d{2}) \/ (\d{4}) \/ (RESEMBLE|ALIKE|CLOSE)$/;
  function gradeLabel(g) { if (!(g in PCT)) return ''; return PCT[g] === null ? g : g + ' ' + PCT[g] + '%'; }
  function parse(s) {
    var t = String(s == null ? '' : s).trim(), m;
    if ((m = PRODUCT.exec(t))) return { product: t };
    if ((m = VARIANT.exec(t))) return { product: m[1] + ' ' + m[2] + ' / ' + m[3], pack: m[4], grade: m[5] };
    return null;
  }
  /* productCode and/or skuCode -> one display line; non-RAC values pass through. */
  function line(productCode, skuCode) {
    var v = parse(skuCode), p = parse(productCode);
    if (v && v.grade) return v.product + ' · ' + v.pack + ' · ' + gradeLabel(v.grade);
    if (p) return p.product + (skuCode ? ' · ' + skuCode : '');
    return [productCode, skuCode].filter(Boolean).join(' · ');
  }
  /* A formula's version: F{n} under a RAC formula code, the old 'v{n}' otherwise. */
  function version(formulaCode, n) {
    if (n == null || n === '') return '';
    return FORMULA.test(String(formulaCode || '').trim()) ? String(formulaCode).trim() + ' / F' + n : 'v' + n;
  }
  /* RAC-CODES-RP-3: a QC checkpoint spec is pinned per PRODUCT (quality.qc_checkpoint_set.product_id),
     not per formula grade, and the floor never holds the formula -- so its version is named by the
     RAC product code, 'RAC 27 / 1150 · spec v3', never by a formula id (F{n} is a formula's, and a
     spec version is not one). A product without a RAC code keeps plain 'v{n}'. */
  function spec(productCode, n) {
    if (n == null || n === '') return '';
    return PRODUCT.test(String(productCode || '').trim()) ? String(productCode).trim() + ' · spec v' + n : 'v' + n;
  }
  function normalise(s) { return String(s == null ? '' : s).replace(/[\s/.\-·_]+/g, '').toUpperCase(); }
  /* RP-J (RAW-NAME): the pinned module's sameCode, for the browser. Two spellings of one code are the same code,
     prefix (RAC or RAW), spacing and separators aside, so a RAW pack RAW OS sends after its migration 2080 is
     still a pack of the RAC product RawProd holds. contract-guard-rac-codes.test.ts holds this to sameCode. */
  function same(a, b) {
    var x = normalise(a).replace(/^RAW/, 'RAC'), y = normalise(b).replace(/^RAW/, 'RAC');
    return x !== '' && x === y;
  }
  return { gradeLabel: gradeLabel, parse: parse, line: line, version: version, spec: spec, normalise: normalise, same: same };
});
