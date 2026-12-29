/* RAW AROMA — ws-floor module (lane pf-a, production-floor plan P1, PROD-A-7).
 *
 *   Floor queue   which job is next: strict alternation New / Delayed, expedite and the floor.queue
 *                 rule above it, and what a waiting job waits on. Production opens a job from a run.
 *   Pick / Verify / Mix   kiosk checklists, one line at a time, big targets for gloved hands. Each
 *                 completion prints the hand-off label (PICKED, VERIFIED, MIXED) through the
 *                 browser's print dialog at 75 x 50 mm. A reprint asks for a reason and says REPRINT.
 *   Scan a lot    what a lot label resolves to, under your own permissions.
 *   Rules         the admin Rules screen: IF / ELSE IF / OTHERWISE per policy, test a sample case
 *                 before publishing, versions with who/why, and one-record overrides.
 *   Floor colours the ingredient family -> colour table.
 *
 * Weights are integer mg from the server and shown with web/weight.js (RaWeight). The server
 * decides every permission, the tolerance and the order of steps; this file only shows answers.
 */
'use strict';
(function () {
  var W = window.RaWeight;
  function err(res, f) { return (res && res.json && res.json.error && res.json.error.message) || f; }
  function data(res) { return res && res.json && res.json.data; }
  function esc(v) { return escHtml(v == null ? '' : String(v)); }
  function chip(tone, t) { return '<span class="chip ' + tone + '"><i class="dot"></i>' + esc(t) + '</span>'; }
  function btn(id, label, cls, attrs) { return '<button ' + (/\btype=/.test(attrs || '') ? '' : 'type="button" ') + 'id="' + id + '" class="btn ' + (cls || '') + '"' + (attrs || '') + '>' + label + '</button>'; }
  /* STAGE-2-RP (STK-44): .btn is one line by rule (white-space:nowrap, width:max-content), so a floor
   * button with a long label ("Return and print the lot label", 18 px) was wider than its card on a 375
   * phone and ran past the edge. A big button may now take two lines and never more than its card's
   * width; one that fits is drawn exactly as before (56 px high, one line). */
  function big(attrs) { return ' style="min-height:56px;height:auto;font-size:18px;line-height:1.2;padding:8px 22px;white-space:normal;max-width:100%;box-sizing:border-box"' + (attrs || ''); }
  function swatch(l) {
    if (!l || !l.colourName) return '';
    // Colour is never the only signal: the name and its initial are printed beside it.
    return '<span style="display:inline-flex;align-items:center;gap:8px"><span aria-hidden="true" style="width:22px;height:22px;border-radius:6px;border:1px solid var(--line);background:' + esc(l.colourHex) + '"></span>' +
      '<b>' + esc(l.colourName) + '</b> <span style="font-family:var(--font-mono)">(' + esc(l.initial) + ')</span></span>';
  }
  // WALK2-RP-6: printed and shown times were the UTC clock sliced out of the ISO string (a label's
  // time 5h30 off is a wrong record). Local time, same YYYY-MM-DD HH:mm shape.
  function localTime(v) { var d = new Date(v); if (!v || isNaN(d)) return v ? String(v) : ''; var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); }
  function code(v) { return '<span style="font-family:var(--font-mono);font-size:20px;font-weight:600">' + esc(v) + '</span>'; }
  async function call(path, opts) {
    // WALK2-RP-28: an unreachable server answered status 0, which every `status >= 400` check read as
    // success: with the API down the picker read "Nothing waiting at this station". 503, so it is a failure.
    // DV-3: the floor is told the server is out of reach and where the handbook says what to do.
    try { return await tunnel(path, opts); } catch (e) { return { status: 503, json: { error: { message: 'No connection to the factory server. Nothing was saved. Stop at the next safe point (Floor handbook: No internet).' } } }; }
  }

  /* STOCK2-4: a debit the ledger refused, or a reading held over the pick, is on every floor screen until
   * it is settled: what happened, what to do, and for whoever can answer it, the way to answer it. */
  async function stockAlerts(V) {
    var r = await call('/v1/floor/alerts');
    if (r.status >= 400 || !V.isConnected) return;
    var items = ((data(r) || {}).items || []).filter(function (a) { return /^STOCK_/.test(a.kind); });
    var old = V.querySelector('#fl-stock-alerts'); if (old) old.remove();
    if (!items.length) return;
    var canAnswer = can('production:floor_job:write');
    var box = document.createElement('div');
    box.id = 'fl-stock-alerts'; box.className = 'card'; box.setAttribute('role', 'alert');
    box.style.cssText = 'display:flex;flex-direction:column;gap:10px;max-width:880px;margin-bottom:14px;border-color:var(--red)';
    box.innerHTML = items.map(function (a, i) {
      return '<div style="display:flex;flex-direction:column;gap:6px">' + '<b>' + esc(a.title) + '</b><div>' + esc(a.body || '') + '</div>' +
        (a.kind === 'STOCK_OVER_PICK' && canAnswer ? '<div>' + btn('fl-over-' + i, 'Record why', 'p', big(' data-over="' + i + '"')) + '</div>' : '') + '</div>';
    }).join('');
    V.insertBefore(box, V.firstChild);
    box.querySelectorAll('[data-over]').forEach(function (b) { b.onclick = function () {
      var a = items[+b.getAttribute('data-over')];
      askForm({ title: a.title, submit: 'Record and accept the reading', intro: a.body,
        fields: [{ n: 'reason', l: 'Why was more than the pick used?', req: true }],
        onSubmit: async function (v, fail, close) {
          var res = await call('/v1/floor/lines/' + a.subjectId + '/over-pick', { method: 'POST', body: { reason: v.reason } });
          if (res.status >= 400) { fail(err(res, 'The reason was not recorded.')); return; }
          close(); toast('Recorded. The reading stands and the lot is corrected.', 'good'); loadView();
        } });
    }; });
  }

  /* ── nav: new floor roles and who sees which screen ─────────────────────────────────── */
  var NAV = {
    floorqueue: ['floorqueue', 'Floor queue', 'activity', '__floorqueue__'],
    floorstations: ['floorstations', 'Stations', 'grid', '__floorstations__'],
    floorpick: ['floorpick', 'Pick', 'boxOut', '__floorpick__'],
    floorverify: ['floorverify', 'Verify', 'scale', '__floorverify__'],
    floormix: ['floormix', 'Mix', 'flask', '__floormix__'],
    floorblend: ['floorblend', 'Blend', 'beaker', '__floorblend__'],
    floorrack: ['floorrack', 'QC rack', 'shelf', '__floorrack__'],
    floorowed: ['floorowed', 'Labels owed', 'tag', '__floorowed__'],
    floorhandover: ['floorhandover', 'Shift handover', 'clipboard', '__floorhandover__'],
    floorscan: ['floorscan', 'Scan a lot', 'scan', '__floorscan__'],
    rules: ['rules', 'Rules', 'sliders', '__rules__'],
    floorcolours: ['floorcolours', 'Floor colours', 'tag', '__floorcolours__'],
    floortemps: ['floortemps', 'Temperatures', 'thermo', '__floortemps__']
  };
  var NEW_ROLES = {
    picker: ['Picker', 'Picking', ['floorpick', 'floorqueue', 'floorscan', 'floorowed', 'floorhandover']],
    verifier: ['Verifier', 'Verifying', ['floorverify', 'floorqueue', 'floorscan', 'floorowed', 'floorhandover']],
    mixer: ['Mixer', 'Mixing', ['floormix', 'floorblend', 'floorqueue', 'floorscan', 'floorowed', 'floorhandover']],
    packing: ['Packing', 'Packing', ['floorscan', 'floorowed']],
    logistics: ['Logistics', 'Logistics', ['floorscan', 'floorowed']],
    finance: ['Finance', 'Finance', ['rules']]
  };
  Object.keys(NEW_ROLES).forEach(function (k) {
    if (ROLES[k]) return;
    var d = NEW_ROLES[k];
    ROLES[k] = { label: d[0], dept: d[1], user: d[0], nav: d[2].map(function (n) { return NAV[n].slice(); }) };
    ROLES[k].nav.push(['tutorial', 'Tutorials', 'bookOpen', '__tutorial__']);
  });
  // FLOOR-TEMP-1: Temperatures for the roles that log or own them (the server decides each action).
  // FA-15b: Shift handover for the people who run and work the floor (production:floor_queue:read decides).
  var ADD = { superadmin: ['floorqueue', 'floorstations', 'floorhandover', 'floorblend', 'floorrack', 'floorowed', 'rules', 'floorcolours', 'floorscan', 'floortemps'], admin: ['rules', 'floorcolours'], production: ['floorqueue', 'floorstations', 'floorhandover', 'floorblend', 'floorowed', 'floorscan', 'floortemps'], warehouse: ['floorscan', 'floortemps', 'floorowed'], qc: ['floorrack', 'floortemps', 'floorowed'], packaging: ['floorowed'] };
  Object.keys(ADD).forEach(function (role) {
    var R = ROLES[role]; if (!R) return;
    ADD[role].forEach(function (k) { if (!R.nav.some(function (n) { return n[0] === k; })) R.nav.push(NAV[k].slice()); });
  });
  if (window.RaRoutes) {
    var WS = window.RaRoutes.WORKSPACE, SL = window.RaRoutes.SLUG;
    Object.keys(NEW_ROLES).forEach(function (k) { if (!WS[k]) WS[k] = k; });
    SL.__floorqueue__ = 'floor-queue'; SL.__floorstations__ = 'stations'; SL.__floorpick__ = 'pick'; SL.__floorverify__ = 'verify'; SL.__floormix__ = 'mix'; SL.__floorblend__ = 'blend'; SL.__floorrack__ = 'qc-rack'; SL.__floorowed__ = 'labels-owed'; SL.__floorhandover__ = 'shift-handover';
    SL.__floorscan__ = 'scan-a-lot'; SL.__rules__ = 'rules'; SL.__floorcolours__ = 'floor-colours'; SL.__floortemps__ = 'temperatures';
  }

  /* ── hand-off labels: browser print at 75 x 50 mm ────────────────────────────────────── */
  // SCAN-5: both codes (Code 128 + QR, same opaque id) from the one renderer. If the value is not an
  // opaque id it is printed as text and says so, rather than encoding something that should not be.
  function scanCodes(code, maxW, o) {
    try { var x = (o || {}); x.maxWidthMm = maxW; return window.RaLabel.codesHtml(String(code), x).html; }
    catch (e) { return '<span style="font:700 12px JetBrains Mono, ui-monospace, monospace">' + esc(code) + '</span><span style="font-size:9px"> (no scan code: not an opaque id)</span>'; }
  }
  function printLabel(l) {
    if (!l) return;
    // the next station scans this: the verifier and mixer find the job by its tote (or job number).
    var payload = l.kind === 'MIXED' && l.batchNo ? l.batchNo : (l.tote || l.jobNo);
    // JOURNEY-FIX-RP-2: a print job like every other step's label, so a printer paired at the station
    // prints it and the Print queue keeps it; with none paired, stepPrint prints it in the browser.
    // A role without platform:print_job:write (picker, verifier, mixer today: an owner RBAC decision)
    // gets null back, and the label still prints in the browser below rather than not at all.
    // The picker, verifier and mixer hold no Print queue rights (an owner decision): their label prints in the
    // browser. Asking the server first only put a refusal on their screen after every label.
    if (payload && window.RA && window.RA.stepPrint && !l._browser) {
      var spec = { labelKind: 'floor_' + String(l.kind).toLowerCase(), subjectRef: payload, code: payload, defaultStation: 'Floor',
        title: l.kind + (l.reprint ? ' REPRINT' : ''),
        lines: [['Order', l.orderRef || '—'], ['Job', l.jobNo]].concat(l.tote ? [['Tote', l.tote]] : [], l.batchNo ? [['Batch', l.batchNo]] : [],
          [['Lots', (l.lots || []).join(', ') || '—'], ['By', l.person || ''], ['Time', localTime(l.printedDt)]]) };
      Promise.resolve(can('platform:print_job:write') ? window.RA.stepPrint(spec) : null).then(function (job) { if (!job) printLabel(Object.assign({}, l, { _browser: true })); },
        function () { printLabel(Object.assign({}, l, { _browser: true })); });
      return;
    }
    var w = window.open('', '_blank', 'width=420,height=320');
    if (!w) { toast('The label window was blocked. Allow pop-ups for this site, then reprint.', 'bad'); return; }
    var time = localTime(l.printedDt);
    w.document.write('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui-contract/fonts/type.css"><title>' + esc(l.kind) + ' ' + esc(l.jobNo) + '</title>' +
      '<style>@page{size:75mm 50mm;margin:0}body{margin:0;font:9px/1.15 Manrope, system-ui, sans-serif}.l{position:relative;width:71mm;height:46mm;padding:2mm;box-sizing:border-box;border:1px solid #000;display:flex;flex-direction:column}.cd{margin-top:auto}' +
      'h1{margin:0 0 .5mm;font-size:18px;letter-spacing:.06em}.r{font-weight:700;border:2px solid #000;padding:0 3px;margin-left:6px;font-size:13px}td{padding:0 4px 0 0;vertical-align:top}</style>' +
      '<div class="l">' + window.RaLabel.brandHtml(18, 'position:absolute;right:2mm;top:2mm') + '<h1>' + esc(l.kind) + (l.reprint ? '<span class="r">REPRINT</span>' : '') + '</h1><table>' +
      '<tr><td>Order</td><td><b>' + esc(l.orderRef || '—') + '</b></td></tr><tr><td>Job</td><td><b>' + esc(l.jobNo) + '</b></td></tr>' +
      (l.tote ? '<tr><td>Tote</td><td><b>' + esc(l.tote) + '</b></td></tr>' : '') +
      (l.batchNo ? '<tr><td>Batch</td><td><b>' + esc(l.batchNo) + '</b></td></tr>' : '') +
      '<tr><td>Lots</td><td>' + esc((l.lots || []).join(', ') || '—') + '</td></tr>' +
      '<tr><td>By</td><td>' + esc(l.person) + '</td></tr><tr><td>Time</td><td>' + esc(time) + '</td></tr></table>' +
      (payload ? '<div class="cd">' + scanCodes(payload, 66, { barHeightMm: 7, textMm: 2.2 }) + '</div>' : '') + '</div>' +
      '<script>window.onload=function(){window.print()}<\/script>');
    w.document.close();
    confirmPrinted('floor_' + String(l.kind).toLowerCase(), payload); // C31 (a)
  }
  // SCAN-10/11: Print / Reprint for a step's label (ws-floor-ops.js RA.stepButtons), or nothing if it failed to load.
  function SB(id, o) { return window.RA && window.RA.stepButtons ? window.RA.stepButtons(id, o) : ''; }

  /* C25d (c): one label per weighed portion: the floor CODE (never a material name), the weight and its
   * unit, the job and the lot. Through the station printer when one is paired, else the browser. */
  function browserLabel(title, rows, payload, reprinted) {
    var w = window.open('', '_blank', 'width=420,height=320');
    if (!w) { toast('The label window was blocked. Allow pop-ups for this site, then reprint.', 'bad'); return false; }
    w.document.write('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui-contract/fonts/type.css"><title>' + esc(title) + '</title>' +
      '<style>@page{size:75mm 50mm;margin:0}body{margin:0;font:9px/1.15 Manrope, system-ui, sans-serif}.l{position:relative;width:71mm;height:46mm;padding:2mm;box-sizing:border-box;border:1px solid #000;display:flex;flex-direction:column}.cd{margin-top:auto}' +
      'h1{margin:0 0 .5mm;font-size:16px;letter-spacing:.06em}.r{font-weight:700;border:2px solid #000;padding:0 3px;margin-left:6px;font-size:12px}td{padding:0 4px 0 0;vertical-align:top}</style>' +
      '<div class="l">' + window.RaLabel.brandHtml(18, 'position:absolute;right:2mm;top:2mm') + '<h1>' + esc(title) + (reprinted ? '<span class="r">REPRINT</span>' : '') + '</h1><table>' +
      rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td><b>' + esc(r[1] == null ? '—' : r[1]) + '</b></td></tr>'; }).join('') + '</table>' +
      (payload ? '<div class="cd">' + scanCodes(payload, 66, { barHeightMm: 7, textMm: 2.2 }) + '</div>' : '') + '</div>' +
      '<script>window.onload=function(){window.print()}<\/script>');
    w.document.close();
    return true;
  }
  /* C31 (a): a browser print is not known to have come out until the person says so. Until then the
   * label is on Labels owed with its code, to write on the container by hand; a reprint clears it. */
  function confirmPrinted(labelKind, codeOnLabel) {
    if (!codeOnLabel) return;
    askForm({ title: 'Did the label ' + codeOnLabel + ' print?', submit: 'Yes, it printed',
      intro: 'If it did not, write ' + codeOnLabel + ' on the container by hand now. The label stays on Labels owed until a reprint comes out.',
      fields: [],
      onSubmit: async function (v, fail, close) {
        var r = await call('/v1/floor/labels-owed/confirm', { method: 'POST', body: { labelKind: labelKind, code: codeOnLabel } });
        if (r.status >= 400 && r.status !== 409) { fail(err(r, 'Not recorded. The label stays on Labels owed.')); return; }
        close(); toast('Label ' + codeOnLabel + ' printed.', 'good');
      } });
  }
  function printPortion(p) {
    if (!p) return;
    var rows = [['Code', p.floorCode + (p.initial ? ' (' + p.initial + ')' : '')], ['Qty', p.qtyText], ['Job', p.jobNo + ' · line ' + p.seq], ['Lot', p.lot || 'Not on file'], ['By', p.person], ['Time', localTime(p.printedDt)]];
    if (window.RA && window.RA.stepPrint && !p._browser) {
      var spec = { labelKind: 'floor_portion', subjectRef: p.portionCode, code: p.portionCode, defaultStation: 'Floor', title: 'PORTION' + (p.reprint ? ' REPRINT' : ''), lines: rows };
      Promise.resolve(can('platform:print_job:write') ? window.RA.stepPrint(spec) : null).then(function (job) { if (!job) printPortion(Object.assign({}, p, { _browser: true })); },
        function () { printPortion(Object.assign({}, p, { _browser: true })); });
      return;
    }
    if (browserLabel('PORTION', rows, p.portionCode, p.reprint)) confirmPrinted('floor_portion', p.portionCode);
  }
  function reprintPortion(jobId, lineId, seq) {
    askForm({ title: 'Reprint the label for line ' + seq, submit: 'Reprint', intro: 'Two labels on one portion is a mix-up risk, so the reprint says REPRINT and is logged with your name.',
      fields: [{ n: 'reason', l: 'Why reprint?', req: true }],
      onSubmit: async function (v, fail, close) {
        var res = await call('/v1/floor/jobs/' + jobId + '/lines/' + lineId + '/portion-label', { method: 'POST', body: { reason: v.reason } });
        if (res.status >= 400) { fail(err(res, 'The label was not reprinted.')); return; }
        close(); (function () { var x = document.querySelector('#kx-more:not([hidden]) [data-ks-close]'); if (x) x.click(); })(); printPortion(data(res));
      } });
  }

  /* C31 (b): before the station starts, it reads the label the station before printed. A scanned code goes
   * straight through; a typed one asks why the label could not be scanned. The server keeps the read. */
  function handoffGate(V, id, d, path, after) {
    var h = d.handoff, K = window.RaKiosk;
    var draw = function () {
      // The sentence under the big one is the server's own ("the PICKED label on tote T-12"): it names the label to read.
      K.frame(V, { room: path === 'mix' ? 'mix' : 'verify', count: d.jobNo + (d.tote ? ' · ' + d.tote : ''), say: K.t('scanPrev'), sub: K.tr('Before you start, scan ' + h.read + '.'),
        help: K.t('hPrev'), back: loadView, redraw: draw,
        body: '<form id="fl-ho"><input id="fl-ho-code" data-scan class="fld kx-in" autocomplete="off" placeholder="' + esc((h.expect || [])[0] || '') + '" aria-label="' + esc(K.t('scanPrev')) + '">' +
          '<label id="fl-ho-why-l" hidden><span class="kx-sub" style="display:block;margin-bottom:8px">' + esc(K.t('whyTyped')) + '</span><input id="fl-ho-why" class="fld kx-in" style="font-family:var(--kx-font)!important;font-size:24px!important" autocomplete="off"></label>' +
          '<div id="fl-err" class="kx-err" role="alert"></div><button type="submit" id="fl-ho-go" class="kx-go">' + esc(K.t('labelOk')) + '</button></form>' });
      $('fl-ho-code').focus();
      $('fl-ho').onsubmit = async function (e) {
        e.preventDefault();
        var inp = $('fl-ho-code'), source = inp.getAttribute('data-scan-source') || 'typed';
        if (source === 'typed' && $('fl-ho-why-l').hidden) { $('fl-ho-why-l').hidden = false; $('fl-ho-why').focus(); $('fl-err').textContent = K.tr('A typed code needs a reason.'); return; }
        var r = await call('/v1/floor/jobs/' + id + '/' + path + '/handoff', { method: 'POST', body: { code: inp.value.trim(), source: source, reason: $('fl-ho-why').value.trim() } });
        if (r.status >= 400) { $('fl-err').textContent = K.tr(err(r, 'That label was not accepted.')); if (window.RaSound) window.RaSound.play('scan-bad'); return; }
        K.good(V, after);
      };
    };
    draw();
  }
  function reprint(jobId, kind) {
    askForm({ title: 'Reprint ' + kind, submit: 'Reprint', intro: 'A duplicate label is a recall risk, so the reprint says REPRINT and is logged with your name.',
      fields: [{ n: 'reason', l: 'Why reprint?', req: true }],
      onSubmit: async function (v, fail, close) {
        var res = await call('/v1/floor/jobs/' + jobId + '/labels', { method: 'POST', body: { kind: kind, reason: v.reason } });
        if (res.status >= 400) { fail(err(res, 'The label was not reprinted.')); return; }
        close(); (function () { var x = document.querySelector('#kx-more:not([hidden]) [data-ks-close]'); if (x) x.click(); })(); printLabel(data(res));
      } });
  }

  /* ── FLOOR-1 (R8): child lots — a split across two bins, or the verifier's leftover ─────────
   * The child has its own L- code, so it gets its own label: both codes, the colour NAME and the
   * initial (never the colour alone), the lot it came from, and the parent's lot number and expiry. */
  function printLotLabel(l) {
    if (!l) return;
    var w = window.open('', '_blank', 'width=520,height=360');
    if (!w) { toast('The label window was blocked. Allow pop-ups for this site, then reprint.', 'bad'); return; }
    var row = function (k, v) { return v ? '<div>' + esc(k) + ' <b>' + esc(v) + '</b></div>' : ''; };
    w.document.write('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui-contract/fonts/type.css"><title>Lot ' + esc(l.barcode) + '</title>' +
      '<style>@page{size:100mm 50mm;margin:0}body{margin:0;font:9px/1.15 Manrope, system-ui, sans-serif}.l{position:relative;width:96mm;height:46mm;padding:2mm;box-sizing:border-box;border:1px solid #000;display:flex;flex-direction:column}.t{min-width:0}.g{display:grid;grid-template-columns:1fr 1fr;gap:0 3mm;font-size:8px;margin-right:20mm}.g div{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.g .w{grid-column:1/-1}.cd{margin-top:auto}' +
      'h1{margin:0 0 .5mm;font-size:14px;letter-spacing:.04em}.r{font-weight:700;border:2px solid #000;padding:0 3px;margin-left:4px;font-size:11px}td{padding:0 4px 0 0;vertical-align:top}.sw{display:inline-block;width:9px;height:9px;border:1px solid #000;vertical-align:middle;margin-right:3px}</style>' +
      '<div class="l">' + window.RaLabel.brandHtml(18, 'position:absolute;right:2mm;top:1mm') + '<div class="t"><h1>' + (l.kind === 'RETURN' ? 'RAW LOT · RETURNED' : 'RAW LOT · SPLIT') + (l.reprint ? '<span class="r">REPRINT</span>' : '') + '</h1><div class="g">' +
      row('Code', l.floorCode || 'no floor code yet') + (l.colourName ? '<div>Colour <span class="sw" style="background:' + esc(l.colourHex) + '"></span><b>' + esc(l.colourName) + ' (' + esc(l.initial) + ')</b></div>' : '') +
      row('Lot', l.lot) + row('From', l.splitFrom) + row('Job', l.jobNo) + row('Qty', l.qtyMg != null ? W.formatWeight(l.qtyMg) : null) + row('Bin', l.bin) + row('Expiry', l.expiry || 'Not on file') +
      row('By', l.person) + row('Time', localTime(l.printedDt)) + '<div class="w">' + esc(l.hazard) + '</div></div></div>' +
      // Code 128 of an L- id needs ~60 mm at the minimum bar: the codes run the full width under the text.
      '<div class="cd">' + scanCodes(l.barcode, 90, { barHeightMm: 6, textMm: 2 }) + '</div></div>' +
      '<script>window.onload=function(){window.print()}<\/script>');
    w.document.close();
  }
  /** Reprint a child lot's label: through the job (the verifier) or from Stock. Asks why. */
  function reprintLot(barcode, jobId) {
    askForm({ title: 'Reprint lot ' + barcode, submit: 'Reprint', intro: 'A duplicate lot label is a recall risk, so the reprint says REPRINT and is logged with your name.',
      fields: [{ n: 'reason', l: 'Why reprint?', req: true }],
      onSubmit: async function (v, fail, close) {
        var res = jobId
          ? await call('/v1/floor/jobs/' + jobId + '/leftover/label', { method: 'POST', body: { lot: barcode, reason: v.reason } })
          : await call('/v1/floor/lots/' + encodeURIComponent(barcode) + '/label', { method: 'POST', body: { reason: v.reason } });
        if (res.status >= 400) { fail(err(res, 'The label was not reprinted.')); return; }
        close(); printLotLabel(data(res));
      } });
  }
  /** Split a lot across two bins (Stock, Scan a lot). `then` runs after the child label prints. */
  function splitLot(barcode, then) {
    askForm({ title: 'Split lot ' + barcode, submit: 'Split and print', intro: 'Part of this lot goes to another bin as a new lot with its own code and label. It keeps this lot\'s number, QC release and expiry.',
      fields: [{ n: 'qty', l: 'How much goes to the new bin (g)', req: true, help: 'Weigh it. Up to the mg, e.g. 250.5' }, { n: 'bin', l: 'Scan the new bin', req: true }, { n: 'reason', l: 'Why (optional)' }],
      onSubmit: async function (v, fail, close) {
        var mg = W.parseToMg(v.qty, 'g');
        if (mg === null || mg <= 0) { fail('Type the weight as a number of grams, e.g. 250.5.'); return; }
        var res = await call('/v1/floor/lots/' + encodeURIComponent(barcode) + '/split', { method: 'POST', body: { qtyMg: mg, bin: v.bin, reason: v.reason || undefined } });
        if (res.status >= 400) { fail(err(res, 'The lot was not split.')); return; }
        var d = data(res);
        close(); toast('Split: ' + d.child.barcode + ' (' + W.formatWeight(d.child.qtyMg) + ') in ' + d.child.bin + '. ' + barcode + ' keeps ' + W.formatWeight(d.parent.qtyMg) + '.', 'good');
        printLotLabel(d.label); if (then) then(d);
      } });
  }
  /** Stock (FEFO) row action: the row is a stock row, so its L- code is minted (or read) first. */
  async function splitStockRow(inventoryBatchId) {
    var r = await call('/v1/floor/lots/' + encodeURIComponent(inventoryBatchId) + '/barcode', { method: 'POST' });
    if (r.status >= 400) { toast(err(r, 'This lot has no label code yet.'), 'bad'); return; }
    splitLot(data(r).barcode, function () { if (typeof loadView === 'function') loadView(); });
  }
  function genealogyHtml(g) {
    if (!g) return '';
    var kindWord = function (k) { return k === 'RETURN' ? 'returned from the verifier' : 'split'; };
    var up = (g.ancestors || []).map(function (a, i) {
      return '<li>' + (i === 0 ? 'Cut from ' : 'which was cut from ') + code(a.barcode || '—') + ' · ' + esc(kindWord(a.kind)) + ' · ' + esc(W.formatWeight(a.qtyMg)) + (a.jobNo ? ' · job ' + esc(a.jobNo) : '') + ' · ' + esc(a.by) + ' · ' + esc(localTime(a.at)) + '</li>';
    }).join('');
    var down = (g.children || []).map(function (c) {
      return '<li>' + code(c.barcode || '—') + ' · ' + esc(kindWord(c.kind)) + ' · ' + esc(W.formatWeight(c.qtyMg)) + ' in ' + esc(c.bin || '—') + (c.jobNo ? ' · job ' + esc(c.jobNo) : '') + ' · ' + esc(c.by) + ' · ' + esc(localTime(c.at)) + '</li>';
    }).join('');
    return '<div class="card" id="fl-gen"><b>Genealogy</b>' +
      (up ? '<ul style="margin:6px 0 0;padding-left:18px">' + up + '</ul>' : '<div style="color:var(--ink-3)">An original lot: not cut from another.</div>') +
      (down ? '<div style="margin-top:8px"><b>Child lots</b><ul style="margin:6px 0 0;padding-left:18px">' + down + '</ul></div>' : '<div style="color:var(--ink-3);margin-top:6px">No child lots.</div>') + '</div>';
  }
  window.RA = window.RA || {};
  window.RA.splitStockRow = splitStockRow;

  // WALK2-RP-33: the station card read 'New  New: taken in turn…': the chip already says New / Delayed Nd.
  /* ── job picker shared by the three stations ────────────────────────────────────────── */
  var FS = { jobs: {} };
  async function pickJob(V, stage, title, open) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/floor/queue?stage=' + stage);
    var K = window.RaKiosk;
    if (res.status === 403) { V.innerHTML = errBox(K.tr('Your role does not work this station.')); return; }
    if (res.status >= 400) { V.innerHTML = errBox(K.tr(err(res, 'The floor queue is not available.'))); return; }
    var items = (data(res) || {}).items || [];
    var find = stage === 'PICK' ? '' :
      '<form id="fl-find" class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><label style="flex:1;min-width:200px">' + esc(K.tr('Scan the tote')) + '<input id="fl-tote" data-scan class="fld" autocomplete="off" placeholder="T-12" style="min-height:52px;font-size:18px"></label>' + btn('fl-go', esc(K.tr('Open')), 'p', big(' type="submit"')) + '</form>';
    var inner = '<div class="kx-list">' + find +
      (items.length ? items.map(function (j) {
        var tone = j.priority === 'HOLD' ? 'r' : !j.ready ? 'a' : j.lane === 'DELAYED' ? 'r' : 'b';
        return '<div class="card" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:220px">' +
          '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' + (j.position ? '<b style="font-size:20px">#' + j.position + '</b>' : '') + code(j.jobNo) + chip(tone, j.priority === 'HOLD' ? K.t('cHeld') : !j.ready ? K.t('cWaiting') : j.lane === 'DELAYED' ? K.t('cDelayed', { n: j.daysLate }) : K.t('cNew')) + (j.stopped ? chip('r', K.t('cStopped')) : '') + '</div>' +
          '<div style="color:var(--ink-3);margin-top:4px">' + [j.orderRef ? esc(j.orderRef) : '', j.tote ? esc(K.t('tote')) + ' ' + esc(j.tote) : ''].filter(Boolean).join(' · ') + '</div>' +
          // The queue's reason is shown only when the job cannot be opened (waiting, held): that is news to the
          // worker. For a job that is simply next in turn the line said nothing a picker can use, so it is gone here
          // (desk screens keep it).
          (j.ready && j.priority !== 'HOLD' ? '' : '<div style="margin-top:4px">' + K.tr(esc(String(j.why || '').replace(/^(New|Delayed \d+ days?): /, ''))) + '</div>') + '</div>' +
          (j.ready && j.priority !== 'HOLD' ? btn('fl-open-' + j.floorJobId, esc(K.tr(title)), 'p', big(' data-job="' + esc(j.floorJobId) + '"')) : '') + '</div>';
      }).join('') : '') + '</div>';
    // FLOOR-KIOSK: the same list under the picture of this station and one sentence. loadView draws the whole
    // screen again (the language button), with whatever the station adds under the list.
    K.frame(V, { room: stage === 'PICK' ? 'pick' : stage === 'VERIFY' ? 'verify' : 'mix', photo: true, say: items.length ? K.t('choose') : K.t('nothing'), list: true,
      help: stage === 'PICK' ? K.t('hChoose') : K.t('hChooseTote'), redraw: loadView, body: inner });
    V.querySelectorAll('[data-job]').forEach(function (b) { b.onclick = function () { open(b.getAttribute('data-job')); }; });
    var f = $('fl-find');
    if (f) f.onsubmit = async function (e) {
      e.preventDefault();
      var r = await call('/v1/floor/find?ref=' + encodeURIComponent($('fl-tote').value.trim()));
      if (r.status >= 400) { toast(K.tr(err(r, 'Nothing answers to that tote.')), 'bad'); return; }
      open(data(r).floorJobId);
    };
  }

  /* ── FLOOR-LOT-STOP-1: the full-stop screen ──────────────────────────────────────────────
   * A wrong lot stopped this job on the server; every station write on it is refused until a supervisor
   * resumes it. This screen is all the station shows: what was scanned, what the line needed, who scanned
   * it, and for someone holding the supervisor's permission, the resume with a reason. The person who
   * scanned cannot resume it (the server refuses them too). */
  function lineStopped(V, id, d, after, why, room) {
    var s = d.stop;
    if (!s) {
      // From the Floor queue: the supervisor's resume, straight to the reason.
      askForm({ title: 'Resume ' + d.jobNo, submit: 'Resume the line', intro: why,
        fields: [{ n: 'reason', l: 'What was wrong, and what was done?', req: true }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/floor/jobs/' + id + '/stop/resume', { method: 'POST', body: { reason: v.reason } });
          if (r.status >= 400) { fail(err(r, 'The line was not resumed.')); return; }
          close(); toast('Resumed. The reason is on file.', 'good'); after();
        } });
      return;
    }
    if (window.RaSound) window.RaSound.play('alarm');
    var canResume = can('production:floor_job:write'), K = window.RaKiosk;
    var resume = function () {
      askForm({ title: 'Resume ' + d.jobNo, submit: 'Resume the line', intro: s.detail,
        fields: [{ n: 'reason', l: 'What was wrong, and what was done?', req: true }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/floor/jobs/' + id + '/stop/resume', { method: 'POST', body: { reason: v.reason } });
          if (r.status >= 400) { fail(K.tr(err(r, 'The line was not resumed.'))); return; }
          close(); toast('Resumed. The reason is on file.', 'good'); after();
        } });
    };
    /* FLOOR-KIOSK: the same step frame as every station, in red. What was scanned beside what the line needs,
     * who stopped it, and ONE thing to do: put it back and call a supervisor (or, for a supervisor, resume it).
     * The server's own sentence (s.detail) is shown as sent. */
    var draw = function () {
      K.frame(V, { room: room || null, alarm: true, count: d.jobNo + (s.lineSeq ? ' · ' + K.t('line') + ' ' + s.lineSeq : ''), say: K.t('lineStop'), sub: K.tr(s.detail), help: K.t('hStopped'),
        back: loadView, redraw: draw,
        body: '<div role="alert" id="fl-stop">' + K.badHtml({ title: K.t('putBack'), got: { code: s.scanned || '' }, need: { code: s.expected || 'Not on file' },
          buttons: '<div class="kx-sub ks-onred">' + esc(K.t('stoppedBy')) + ': <b>' + esc(s.stoppedBy) + '</b> · ' + esc(localTime(s.stoppedDt)) + '</div>' +
            (canResume ? '<button type="button" id="fl-resume" class="kx-go">' + esc(K.t('resume')) + '</button>' : '<div class="kx-do" id="fl-callsup"><span>' + esc(K.t('callASup')) + '</span></div>') }) + '</div>' });
      var b = $('fl-resume'); if (b) b.onclick = resume;
    };
    draw();
  }

  /* ── FLOOR-TEMP-1: Temperatures ─────────────────────────────────────────────────────────
   * Each zone, its last reading and when the next is due; a zone past its interval is overdue (the floor
   * sweep also raises it on every screen). A reading is typed from the room thermometer; the server stamps
   * the time. A reading outside a material's sourced limit holds its lots in the zone. Materials with no
   * sourced limit are counted as "no limit on file", never as within limits. */
  function fmtC(a, b) {
    var t = function (c) { return (c / 100).toFixed(2) + ' °C'; };
    return a != null && b != null ? t(a) + ' to ' + t(b) : a != null ? 'at or above ' + t(a) : 'at or below ' + t(b);
  }
  async function viewTemps(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/temperature/zones');
    if (res.status === 403) { V.innerHTML = errBox('Your role does not log temperatures.'); return; }
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The zones did not load.')); return; }
    var zones = (data(res) || {}).items || [];
    var canLog = can('quality:temperature:write'), canZone = can('quality:storage_zone:write'), canLimit = can('quality:temperature_limit:write');
    var note = '<div class="card" style="color:var(--ink-3)">A zone with a paired sensor is read by the sensor. Every other zone is logged by hand from the room thermometer at its interval, and between readings its temperature is not known. A sensor that stops sending makes its zone overdue, so it is logged by hand.</div>';
    var list = zones.length ? zones.map(function (z) {
      var last = z.lastReading;
      return '<form class="card" data-zone="' + esc(z.zoneId) + '" style="display:flex;flex-direction:column;gap:10px">' +
        '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + code(z.code) + '<b>' + esc(z.name) + '</b>' + chip('n', z.kind === 'PRODUCTION' ? 'Production' : 'Storage') +
          (z.source === 'SENSOR' ? chip('g', 'Sensor: ' + z.sensor.name) : chip('a', 'Manual logging')) + (z.overdue ? chip('r', last ? (z.source === 'SENSOR' ? 'Sensor silent: log by hand' : 'Overdue') : 'Never logged') : chip('g', 'Due ' + localTime(z.dueAt))) + (z.openExcursions ? chip('r', z.openExcursions + ' lot(s) on hold') : '') + '</div>' +
        '<div>' + (last ? 'Last: <b>' + esc(last.text) + '</b> at ' + esc(localTime(last.readAt)) + ' by ' + esc(last.by) : 'No reading on file.') + ' · every ' + esc(z.logIntervalMin) + ' min' + (z.bounds ? ' · kept ' + esc(fmtC(z.bounds.minCentiC, z.bounds.maxCentiC)) + ' (' + esc(z.bounds.source) + ')' : ' · no zone bounds on file') + ' · bins ' + esc((z.bins || []).join(', ') || 'none') + '</div>' +
        (canLog ? '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:end"><label style="flex:1;min-width:160px">Thermometer reading (°C)<input name="t" class="fld" inputmode="decimal" autocomplete="off" style="min-height:56px;font-size:22px"></label>' +
          '<label style="flex:2;min-width:200px">Note (optional)<input name="n" class="fld" style="min-height:56px;font-size:18px"></label>' + btn('fl-t-' + esc(z.zoneId), 'Log reading', 'p', big(' type="submit"')) + '</div>' : '') +
        '<div data-out role="status" style="min-height:20px"></div></form>';
    }).join('') : '<div class="card">No zones are set up yet. QC sets up each storage and production zone and the bins in it.</div>';
    var setup = '';
    if (canZone) setup += '<div class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><span style="flex:1">Add a storage or production zone, its bins, and how often it is logged.</span>' + btn('fl-zone-add', 'Add zone', '', big()) + '</div>';
    if (can('platform:device:write')) setup += '<div class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><span style="flex:1">Pair a temperature sensor to a zone. It pairs like a scale or printer, with a 6-digit code, from Devices.</span>' + btn('fl-sensor', 'Pair sensor', '', big()) + '</div>';
    if (canLimit) setup += '<div class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><span style="flex:1">Material temperature limits: only from a source (SDS section, supplier specification, CoA). A material with no limit on file is never checked.</span>' + btn('fl-limit-add', 'Set a limit', '', big()) + '</div>';
    V.innerHTML = '<div style="display:flex;flex-direction:column;gap:14px;max-width:880px">' + note + list + setup + '</div>';
    V.querySelectorAll('form[data-zone]').forEach(function (f) { f.onsubmit = async function (e) {
      e.preventDefault();
      var out = f.querySelector('[data-out]');
      var r = await call('/v1/temperature/zones/' + f.getAttribute('data-zone') + '/readings', { method: 'POST', body: { tempC: f.t.value.trim(), note: f.n.value.trim() } });
      if (r.status >= 400) { out.style.color = 'var(--red)'; out.textContent = err(r, 'The reading was not logged.'); if (window.RaSound) window.RaSound.play('scan-bad'); return; }
      var x = data(r);
      var msg = 'Logged ' + x.text + '.' + (x.checked ? ' ' + x.checked + ' lot(s) checked against their limit.' : '') + (x.noLimitOnFile ? ' ' + x.noLimitOnFile + ' lot(s) have no limit on file and were not checked.' : '');
      if (x.excursions.length) {
        if (window.RaSound) window.RaSound.play('alarm');
        toast('Excursion: ' + x.excursions.length + ' lot(s) put on hold: ' + x.excursions.map(function (e) { return e.lot + ' (' + e.limit + ')'; }).join(', ') + '. QC decides each.', 'bad');
      } else toast(msg, 'good');
      viewTemps(item, V);
    }; });
    var ps = $('fl-sensor');
    if (ps) ps.onclick = function () {
      askForm({ title: 'Pair a temperature sensor', submit: 'Get pairing code',
        fields: [{ n: 'zone', l: 'Zone code', req: true }, { n: 'name', l: 'Sensor name', req: true }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/devices', { method: 'POST', body: { kind: 'temp_sensor', station: 'Temperature ' + String(v.zone).toUpperCase(), name: v.name, config: { zoneCode: v.zone } } });
          if (r.status >= 400) { fail(err(r, 'The sensor was not added.')); return; }
          var p = data(r).pairing;
          close(); toast('Pairing code ' + p.code + ', valid ' + p.validMinutes + ' min. Enter it on the sensor; the zone switches to the sensor once it pairs.', 'good'); viewTemps(item, V);
        } });
    };
    var za = $('fl-zone-add');
    if (za) za.onclick = function () {
      askForm({ title: 'Add a zone', submit: 'Add zone',
        fields: [{ n: 'code', l: 'Zone code (e.g. RM-STORE-A)', req: true }, { n: 'name', l: 'Name', req: true }, { n: 'kind', l: 'Kind: STORAGE or PRODUCTION', value: 'STORAGE', req: true },
          { n: 'interval', l: 'Log every (minutes)', t: 'number', min: 5, req: true }, { n: 'bins', l: 'Bin codes in this zone, separated by commas' },
          { n: 'min', l: 'Zone min °C (blank if none)' }, { n: 'max', l: 'Zone max °C (blank if none)' }, { n: 'bsrc', l: 'Document that sets the bounds (required with bounds)' }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/temperature/zones', { method: 'POST', body: { code: v.code, name: v.name, kind: String(v.kind || 'STORAGE').trim().toUpperCase(), logIntervalMin: Number(v.interval), bins: String(v.bins || '').split(',').map(function (b) { return b.trim(); }).filter(Boolean), minC: v.min, maxC: v.max, boundsSource: v.bsrc } });
          if (r.status >= 400) { fail(err(r, 'The zone was not added.')); return; }
          close(); toast('Zone added.', 'good'); viewTemps(item, V);
        } });
    };
    var la = $('fl-limit-add');
    if (la) la.onclick = function () {
      askForm({ title: 'Set a material temperature limit', submit: 'Save limit', intro: 'A limit replaces the current one; the old one stays on file.',
        fields: [{ n: 'code', l: 'Material code', req: true }, { n: 'min', l: 'Min °C (blank if none)' }, { n: 'max', l: 'Max °C (blank if none)' }, { n: 'source', l: 'Source (SDS section, supplier spec or CoA)', req: true }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/temperature/limits', { method: 'POST', body: { materialCode: v.code, minC: v.min, maxC: v.max, source: v.source } });
          if (r.status >= 400) { fail(err(r, 'The limit was not saved.')); return; }
          close(); toast('Limit saved, with its source.', 'good'); viewTemps(item, V);
        } });
    };
  }

  /* ── 1 Picker ───────────────────────────────────────────────────────────────────────── */
  async function viewPick(item, V) { await pickJob(V, 'PICK', 'Start picking', function (id) { pickJobView(V, id); }); await stockAlerts(V); }
  /* FLOOR-KIOSK: the picker's job, one ingredient and one step at a time. The owner: "big colour-coded picking
   * buttons, matching the color code of ingredients to pick, always one at a time". So the screen is ONE big
   * button in the ingredient's own colour (colour name and letters, floor code, rack), never a list:
   *   go to the rack (tap the button there) -> scan the rack -> scan the bottle -> green tick -> the next one.
   * The button does not replace a scan: tapping it opens the scan step. The rack is the bin of the lot the
   * server directs (our record); with none on file the button says so and no place is pretended.
   * The server's rules are untouched: it still decides the bin, FEFO and its reason, and a wrong lot still
   * stops the line. A rack that is not the directed one is shown red at once, scanned against needed; the
   * picker may still say they are taking another lot, and then the server asks its own reason. */
  var K = window.RaKiosk;
  async function pickJobView(V, id, keep) {
    var res = await call('/v1/floor/jobs/' + id + '/pick');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'This job cannot be opened.')); return; }
    var d = data(res), open = d.lines.filter(function (l) { return !l.picked; }), next = open[0];
    if (d.stop) { lineStopped(V, id, d, function () { pickJobView(V, id); }, null, 'pick'); return; }
    var total = d.lines.length, at = total - open.length + 1;
    if (!next) {
      var drawTote = function () {
        K.frame(V, { room: 'pick', count: K.t('item', { a: total, b: total }), say: K.t('pickTote'), sub: K.t('pickToteSub'), help: K.t('hPickTote'), back: loadView, redraw: drawTote,
          body: '<form id="fl-done"><input id="fl-tote2" data-scan class="fld kx-in" autocomplete="off" placeholder="T-12" aria-label="' + esc(K.t('pickTote')) + '">' +
            '<div id="fl-err" class="kx-err" role="alert"></div><button type="submit" id="fl-finish" class="kx-go ok">' + esc(K.t('pickFinish')) + '</button></form>' });
        $('fl-tote2').focus();
        $('fl-done').onsubmit = async function (e) {
          e.preventDefault();
          var r = await call('/v1/floor/jobs/' + id + '/pick/complete', { method: 'POST', body: { tote: $('fl-tote2').value.trim() } });
          if (r.status >= 400) { $('fl-err').textContent = K.tr(err(r, 'The pick was not finished.')); K.badSound(); return; }
          K.good(V, function () { toast('Picked. The tote goes to the verifier.', 'good'); printLabel(data(r).label); loadView(); }, K.t('picked'));
        };
      };
      drawTote();
      return;
    }
    var t = next.takeLot, rack = t ? (t.bin || null) : null;
    var st = keep && keep.line === next.floorLineId ? keep : { line: next.floorLineId, step: 'go', bin: '', lot: '', why: '', bad: null, msg: '' };
    var STEPS = ['go', 'rack', 'bottle'];
    function lotLine() { return t ? K.t('lot') + ' ' + (t.lot || t.barcode) + (t.expiry ? ' · ' + t.expiry : '') : ''; }
    function draw() {
      var s = st.step, body, say, help, sub = '';
      if (s === 'go') {
        /* The new step (kiosk.js stage): the pick room with this ingredient's colour in it; the rack number the
         * largest thing on the screen, on a block of the ingredient's colour, with its code and the colour's
         * name under it; one main button. Tapping the block does the same as the button: neither replaces a scan. */
        K.stage(V, { room: 'pick', tint: next.colourName ? next.colourHex : null, count: K.t('item', { a: at, b: total }), progress: { a: at, b: total },
          say: K.t('pickGo'), sub: t ? '' : K.tr(next.waiting || K.t('pickNoLot')), help: K.t('hPickGo'), redraw: draw, back: loadView,
          more: t ? '<div id="fl-lotline">' + esc(lotLine()) + '</div>' : '', spoken: (next.colourName ? K.colourWord(next.colourName) + '. ' : '') + (rack ? K.t('rack') + ' ' + rack : ''),
          body: K.colourBtn(next, rack, { id: 'fl-pick-go', block: true }) + '<div id="fl-err" class="kx-err" role="alert">' + esc(K.tr(st.msg || '')) + '</div>',
          foot: '<button type="button" id="fl-pick-here" class="ks-go">' + esc(K.t('pickHere')) + '</button>' });
        var on2 = function () { st.step = 'rack'; st.msg = ''; draw(); };
        $('fl-pick-go').onclick = on2; $('fl-pick-here').onclick = on2; $('fl-pick-here').focus();
        return;
      }
      // The button carries what the eye matches: colour, code, rack. The lot's own number is under "More".
      var colour = s === 'bad' ? '' : K.colourBtn(next, rack, { id: 'fl-pick-go', fill: true, line: s === 'go' && t ? K.t('pickTap') : '' });
      var errLine = '<div id="fl-err" class="kx-err" role="alert">' + esc(K.tr(st.msg || '')) + '</div>';
      if (s === 'bad') {
        say = st.bad.title; help = K.t('hPickRack');
        body = colour + '<form id="fl-pick">' + K.badHtml({ title: st.bad.title, got: st.bad.got, need: st.bad.need,
          buttons: errLine + '<button type="submit" id="fl-again" class="kx-go">' + esc(K.t('again')) + '</button>' +
            (st.bad.other ? '<button type="button" id="fl-other" class="kx-b">' + esc(K.t('pickOther')) + '</button>' : '') }) + '</form>';
      } else if (s === 'go') {
        say = K.t('pickGo'); help = K.t('hPickGo'); sub = t ? '' : (next.waiting || K.t('pickNoLot'));
        body = colour + errLine;
      } else if (s === 'rack') {
        say = K.t('pickRack'); help = K.t('hPickRack');
        body = colour + '<form id="fl-pick"><input id="fl-bin" data-scan class="fld kx-in" autocomplete="off" aria-label="' + esc(K.t('pickRack')) + '">' + errLine +
          '<button type="submit" id="fl-tick" class="kx-go">' + esc(K.t('next')) + '</button></form>';
      } else if (s === 'bottle') {
        say = K.t('pickBottle'); help = K.t('hPickBottle');
        body = colour + '<form id="fl-pick"><input id="fl-lot" data-scan class="fld kx-in" autocomplete="off" placeholder="L-…" aria-label="' + esc(K.t('pickBottle')) + '">' + errLine +
          '<button type="submit" id="fl-tick" class="kx-go ok">' + esc(K.t('picked')) + '</button></form>';
      } else { // why: the server asked for the reason a different lot is taken (FEFO); its words are the alert line
        say = K.t('pickWhy'); help = K.t('hPickBottle');
        body = colour + '<form id="fl-pick">' + errLine + '<label id="fl-why-l" style="display:block"><input id="fl-why" class="fld kx-in" style="font-family:var(--kx-font)!important;font-size:24px!important" autocomplete="off" aria-label="' + esc(K.t('pickWhy')) + '"></label>' +
          '<button type="submit" id="fl-tick" class="kx-go ok">' + esc(K.t('picked')) + '</button></form>';
      }
      K.frame(V, { room: 'pick', rack: rack, tint: s !== 'bad' && next.colourName ? next.colourHex : null, count: K.t('item', { a: at, b: total }), dots: { n: 3, at: Math.max(0, STEPS.indexOf(s === 'why' ? 'bottle' : s === 'bad' ? st.bad.at : s)) },
        say: say, sub: sub, help: help, redraw: draw, more: t ? '<div class="card" id="fl-lotline" style="font-size:20px">' + esc(lotLine()) + '</div>' : '', spoken: (next.colourName ? K.colourWord(next.colourName) + '. ' : '') + (rack ? K.t('rack') + ' ' + rack : ''),
        back: function () { if (s === 'go') { loadView(); return; } st.step = s === 'bottle' || s === 'why' ? 'rack' : 'go'; st.msg = ''; draw(); },
        body: body });
      var goBtn = $('fl-pick-go');
      if (goBtn) goBtn.onclick = function () { if (st.step === 'go') { st.step = 'rack'; st.msg = ''; draw(); return; } var i = $('fl-bin') || $('fl-lot') || $('fl-why'); if (i) i.focus(); };
      var f = $('fl-pick');
      if (s === 'go') goBtn.focus();
      if (s === 'rack') { $('fl-bin').value = st.bin; $('fl-bin').focus(); }
      if (s === 'bottle') { $('fl-lot').value = st.lot; $('fl-lot').focus(); }
      if (s === 'why') { $('fl-why').value = st.why; $('fl-why').focus(); }
      if (s === 'bad') { $('fl-again').focus(); var o = $('fl-other'); if (o) o.onclick = function () { st.step = 'bottle'; st.bad = null; st.msg = ''; draw(); }; }
      if (f) f.onsubmit = onSubmit;
    }
    async function onSubmit(e) {
      e.preventDefault();
      if (st.step === 'bad') { st.step = st.bad.at; st.bad = null; st.msg = ''; if (st.step === 'rack') { st.bin = ''; st.lot = ''; } draw(); return; }
      if (st.step === 'rack') {
        st.bin = $('fl-bin').value.trim(); st.msg = '';
        if (!st.bin) { $('fl-bin').focus(); return; }
        // Not the directed rack: red at once, scanned against needed. The server still has the last word.
        if (rack && st.bin.toUpperCase() !== String(rack).toUpperCase()) {
          K.badSound(); st.bad = { at: 'rack', title: K.t('wrongRack'), other: true, got: { rack: st.bin }, need: { rack: rack, code: next.floorCode || '', colourName: next.colourName || null, colourHex: next.colourHex, initial: next.initial } };
          st.step = 'bad'; draw(); return;
        }
        if (window.RaSound) window.RaSound.play('toggle');
        st.step = 'bottle'; draw(); return;
      }
      if (st.step === 'bottle') st.lot = $('fl-lot').value.trim();
      if (st.step === 'why') st.why = $('fl-why').value.trim();
      if (!st.lot) { if ($('fl-lot')) $('fl-lot').focus(); return; }
      var tick = $('fl-tick'); if (tick) tick.disabled = true;
      var r = await call('/v1/floor/jobs/' + id + '/pick/lines/' + next.floorLineId, { method: 'POST', body: { bin: st.bin, barcode: st.lot, reason: st.why } });
      if (r.status >= 400) {
        var m = err(r, 'That scan was refused.');
        // FLOOR-LOT-STOP-1: a wrong lot stops the line; the server says so and the job reopens on the stop screen.
        if (/line is stopped/.test(m)) { pickJobView(V, id); return; }
        if (window.RaSound) window.RaSound.play('scan-bad'); K.badSound();
        st.msg = m;
        if (/give a reason/.test(m)) { st.step = 'why'; draw(); return; }
        var wb = /^Wrong bin: that lot is in (\S+), you scanned (.+)\.$/.exec(m);
        if (wb) { st.bad = { at: 'rack', title: K.t('wrongRack'), got: { rack: st.bin }, need: { rack: wb[1], code: next.floorCode || '', colourName: next.colourName || null, colourHex: next.colourHex, initial: next.initial } }; st.step = 'bad'; draw(); return; }
        st.step = 'bottle'; st.lot = ''; st.why = ''; draw(); return;
      }
      K.good(V, function () { pickJobView(V, id); }, K.t('picked'));
    }
    draw();
  }

  /* ── 2 Verifier ─────────────────────────────────────────────────────────────────────── */
  // LEFTOVER-AFTER-FINISH: a kiosk locked to this screen cannot reach Scan a lot from a rail it does
  // not have, so the scan opens in this view, not by navTo, and the lock stays as it is.
  async function viewVerify(item, V) {
    await pickJob(V, 'VERIFY', 'Verify', function (id) { verifyJobView(V, id); });
    if (!V.firstChild || !can('inventory:lot_barcode:resolve')) return;
    var row = document.createElement('div');
    row.className = 'card'; row.style.cssText = 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;max-width:880px;margin-bottom:14px';
    row.innerHTML = '<span style="flex:1;min-width:200px">Leftover from a job that has moved on? Scan its lot.</span>' + btn('fl-left-scan', 'Return leftover', '', big());
    (V.querySelector('.kx-list') || V).appendChild(row);
    $('fl-left-scan').onclick = function () { viewScan(item, V); };
    await stockAlerts(V);
  }
  async function verifyJobView(V, id) {
    var res = await call('/v1/floor/jobs/' + id + '/verify');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'This job cannot be opened.')); return; }
    var K = window.RaKiosk, d = data(res), open = d.lines.filter(function (l) { return !l.verified; }), next = open[0];
    if (d.handoff && !d.handoff.done) { handoffGate(V, id, d, 'verify', function () { verifyJobView(V, id); }); return; }
    var rows = d.lines.map(function (l) {
      var u = W.lineUnit(l.targetMg, 'g');
      return '<div style="display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid var(--line);flex-wrap:wrap"><b>' + l.seq + '</b>' + code(l.floorCode) + swatch(l) +
        '<span>' + esc(W.formatTolerance(l.targetMg, l.toleranceMg, u)) + '</span><span style="margin-left:auto">' +
        (l.verified ? chip('g', W.formatIn(l.actualMg, u) + (l.source === 'typed' ? ' ' + K.t('srcTyped') : '')) + ' ' + btn('fl-pl-' + l.seq, esc(K.tr('Reprint label')), 'sm', ' data-portion="' + esc(l.floorLineId) + '" data-seq="' + l.seq + '"') : l.heldOverMg ? chip('r', W.formatIn(l.heldOverMg, u) + ' ' + K.t('heldSup')) : chip('n', K.t('cOpen'))) + '</span></div>';
    }).join('');
    /* FLOOR-KIOSK: one item on the screen. Its colour and code (what the worker matches by eye), the weight to
     * reach, the scale. Everything else at this station (the list, reprints, leftover) sits under "More". */
    var total = d.lines.length, doneN = total - open.length, body, foot = '', level = null;
    if (next) {
      /* The new step: the weight to reach is the largest thing on the screen, with a level that fills towards it
       * as the scale is read or a figure is typed. The band under the instruction is the ingredient's own colour
       * with its code and name. The range is the server's own rule, not a new one: it accepts a weight within
       * toleranceMg of targetMg, both ends included, so the lowest and highest it takes are target - tolerance
       * and target + tolerance. */
      var u = W.lineUnit(next.targetMg, 'g'), lo = Math.max(0, next.targetMg - next.toleranceMg), hi = next.targetMg + next.toleranceMg, top = Math.max(hi * 1.12, next.targetMg * 1.25);
      // The ends are printed to two places of a gram. They are rounded INWARDS (the low end up, the high end down), so
      // the screen never names as OK a weight the server would refuse.
      var loP = u === 'g' ? Math.ceil(lo / 10) * 10 : lo, hiP = u === 'g' ? Math.floor(hi / 10) * 10 : hi, fig = W.formatIn(next.targetMg, u), cut = fig.lastIndexOf(' ');
      body = K.colourBtn(next, null, { id: 'fl-vcol', band: true, rack: false }) +
        '<div class="ks-lab">' + esc(K.t('need')) + '</div><div class="ks-fig" id="fl-vfig" data-ks-fit="44">' + (cut > 0 ? esc(fig.slice(0, cut)) + '<small>' + esc(fig.slice(cut)) + '</small>' : esc(fig)) + '</div>' +
        '<div class="ks-level" id="fl-vlevel" aria-hidden="true"><i style="left:' + (100 * lo / top).toFixed(2) + '%;width:' + (100 * (hi - lo) / top).toFixed(2) + '%"></i><b id="fl-vfill" style="width:0%"></b><u id="fl-vmark" hidden></u></div>' +
        '<div class="kx-sub" id="fl-vtarget">' + esc(K.t('okRange', { a: W.formatIn(loP, u), b: W.formatIn(hiP, u) })) + '</div>' +
        '<form id="fl-w"><div class="ks-labrow"><label class="ks-lab" for="fl-wt">' + esc(K.t('onScale')) + '</label><b id="fl-vsay" class="ks-off" role="status"></b></div><div class="ks-entry" id="fl-ventry"><input id="fl-wt" class="fld kx-in" inputmode="decimal" autocomplete="off" aria-label="' + esc(K.t('onScale')) + ' (' + u + ')"><small>' + esc(u) + '</small></div>' +
        '<div id="fl-wsrc" class="kx-sub" role="status"></div><div id="fl-err" class="kx-err" role="alert"></div></form>';
      // JOURNEY-FIX: read the paired scale at this station, as Packing does; typing over it files the weight as typed.
      foot = '<button type="button" id="fl-wsc" class="ks-quiet">' + esc(K.t('readScale')) + '</button><button type="submit" form="fl-w" id="fl-wtick" class="ks-go">' + esc(K.t('saveWeight')) + '</button>';
      level = function (mg) { var f = $('fl-vfill'), lv = $('fl-vlevel'); if (!f) return; var v = mg > 0 ? Math.min(100, 100 * mg / top) : 0; f.style.width = v.toFixed(2) + '%';
        /* Said at once, in a word, a colour and a marker, as the figure is typed or the scale is read. lo and hi are
         * the server's own target and tolerance for this line; this is not a second rule: Save still asks the
         * server, and the server alone accepts or refuses the weight. */
        var how = !(mg > 0) ? 'no' : mg < lo ? 'under' : mg > hi ? 'over' : 'yes', off = how === 'under' || how === 'over';
        lv.setAttribute('data-in', how);
        var say = $('fl-vsay'), en = $('fl-ventry'), mk = $('fl-vmark');
        if (say) say.textContent = how === 'over' ? K.t('tooMuch') : how === 'under' ? K.t('tooLittle') : '';
        if (en) { if (off) en.setAttribute('data-off', how); else en.removeAttribute('data-off'); }
        if (mk) { mk.hidden = !(mg > 0); mk.style.left = v.toFixed(2) + '%'; } };
    } else {
      // every line as it was weighed, before the worker says the job is finished
      body = '<div class="ks-rows">' + d.lines.map(function (l) {
        var u = W.lineUnit(l.targetMg, 'g');
        return '<div class="ks-row"><i style="background:' + esc(l.colourName ? l.colourHex : 'transparent') + '"></i><b>' + esc(l.floorCode) + '</b><span>' +
          esc(l.verified ? W.formatIn(l.actualMg, u) + (l.source === 'typed' ? ' ' + K.t('srcTyped') : '') : '') + '</span></div>';
      }).join('') + '</div><div id="fl-err" class="kx-err" role="alert"></div>';
      foot = '<button type="button" id="fl-vdone" class="ks-go">' + esc(K.t('verifyFinish')) + '</button>';
    }
    var more = '<div class="card" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + code(d.jobNo) + (d.tote ? '<span>' + esc(K.t('tote')) + ' ' + esc(d.tote) + '</span>' : '') +
      btn('fl-rp', esc(K.tr('Reprint PICKED')), 'sm') + '</div><div class="card">' + rows + '</div>' +
      // FLOOR-1 (R8): plan §6 "Leftover goes back to stock as a partial lot with a new label".
      '<form id="fl-lo" class="card" style="display:flex;flex-direction:column;gap:10px"><b>' + esc(K.tr('Leftover back to stock')) + '</b>' +
      '<div style="color:var(--ink-3)">' + esc(K.tr('What is left in a picked lot goes back as a new lot with its own code and label. It keeps the lot\'s number, QC release and expiry.')) + '</div>' +
      // Weight first: a scan's suffix moves on to the next empty scan field and the last one submits
      // (scan-input.js), so weigh, then scan the lot, then scan the bin, and the bin's scan returns it.
      '<label>' + esc(K.tr('Leftover weight (g)')) + '<input id="fl-lo-wt" class="fld" inputmode="decimal" autocomplete="off" style="min-height:52px;font-size:18px"></label>' +
      '<label>' + esc(K.tr('Scan the lot the leftover is in')) + '<input id="fl-lo-lot" data-scan class="fld" autocomplete="off" placeholder="L-…" style="min-height:52px;font-size:18px"></label>' +
      '<label>' + esc(K.tr('Scan the bin it goes back to')) + '<input id="fl-lo-bin" data-scan class="fld" autocomplete="off" style="min-height:52px;font-size:18px"></label>' +
      '<div id="fl-lo-err" role="alert" style="color:var(--red);min-height:20px"></div>' + btn('fl-lo-go', esc(K.tr('Return and print the lot label')), '', big(' type="submit"')) +
      '<div id="fl-lo-list"></div></form>';
    if (next) K.stage(V, { room: 'verify', tint: next.colourName ? next.colourHex : null, count: K.t('item', { a: doneN + 1, b: total }), progress: { a: doneN + 1, b: total }, say: K.t('weigh'), help: K.t('hVerify'),
      back: loadView, redraw: function () { verifyJobView(V, id); }, body: body, foot: foot, more: more, spoken: W.formatIn(next.targetMg, W.lineUnit(next.targetMg, 'g')) });
    else K.stage(V, { room: 'verify', count: K.t('item', { a: total, b: total }), progress: { a: total, b: total }, say: K.t('verifyDone'), help: K.t('hVerify'),
      back: loadView, redraw: function () { verifyJobView(V, id); }, body: body, foot: foot, more: more });
    if (next) { var vc = $('fl-vcol'); if (vc) vc.onclick = function () { $('fl-wt').focus(); }; }
    $('fl-rp').onclick = function () { reprint(id, 'PICKED'); };
    V.querySelectorAll('[data-portion]').forEach(function (b) { b.onclick = function () { reprintPortion(id, b.getAttribute('data-portion'), b.getAttribute('data-seq')); }; });
    var listReturns = async function () {
      var lr = await call('/v1/floor/jobs/' + id + '/leftover'), box = $('fl-lo-list');
      if (!box || lr.status >= 400) return;
      var items = data(lr) || [];
      box.innerHTML = items.length ? '<div style="display:flex;flex-direction:column;gap:6px">' + items.map(function (x, i) {
        return '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + code(x.barcode) + '<span>' + esc(W.formatWeight(x.qtyMg)) + ' in ' + esc(x.bin || '—') + '</span>' +
          btn('fl-lo-rp-' + i, 'Reprint', 'sm', ' data-lo-rp="' + esc(x.barcode) + '"') + '</div>';
      }).join('') + '</div>' : '';
      box.querySelectorAll('[data-lo-rp]').forEach(function (b) { b.onclick = function () { reprintLot(b.getAttribute('data-lo-rp'), id); }; });
    };
    listReturns();
    $('fl-lo').onsubmit = async function (e) {
      e.preventDefault();
      var mg = W.parseToMg($('fl-lo-wt').value, 'g');
      if (!$('fl-lo-lot').value.trim()) { $('fl-lo-err').textContent = 'Scan the lot label first.'; return; }
      if (mg === null || mg <= 0) { $('fl-lo-err').textContent = 'Type the leftover weight in grams, e.g. 874.5.'; return; }
      var r = await call('/v1/floor/jobs/' + id + '/leftover', { method: 'POST', body: { lot: $('fl-lo-lot').value.trim(), qtyMg: mg, bin: $('fl-lo-bin').value.trim() } });
      if (r.status >= 400) { $('fl-lo-err').textContent = err(r, 'The leftover was not returned.'); return; }
      var d = data(r);
      toast('Back to stock: ' + d.child.barcode + ' (' + W.formatWeight(d.child.qtyMg) + ') in ' + d.child.bin + '.', 'good');
      printLotLabel(d.label);
      $('fl-lo-lot').value = ''; $('fl-lo-wt').value = ''; $('fl-lo-bin').value = ''; $('fl-lo-err').textContent = '';
      listReturns();
    };
    var f = $('fl-w'), reading = null, verifyTyped = null; // STK-27: the typed weight's sign-off, once asked
    if (f) {
      $('fl-wt').oninput = function () { reading = null; verifyTyped = null; $('fl-wsrc').textContent = ''; level(W.parseToMg($('fl-wt').value, W.lineUnit(next.targetMg, 'g')) || 0); };
      $('fl-wsc').onclick = async function () {
        // The kiosk's station when this tablet is paired as one, else the floor's own station name.
        var k = null; try { k = JSON.parse(localStorage.getItem('ra.kiosk') || 'null'); } catch (x) { /* private mode */ }
        var r = await call('/v1/scales/latest?station=' + encodeURIComponent((k && k.station) || 'Floor'));
        var rd = r.status < 400 ? (data(r) || {}).reading : null;
        if (!rd) { $('fl-err').textContent = K.t('noScale'); return; }
        reading = rd; $('fl-err').textContent = '';
        $('fl-wt').value = W.formatIn(rd.mg, W.lineUnit(next.targetMg, 'g')).replace(/\s*(k?g|mg)$/, '');
        $('fl-wsrc').textContent = K.t('srcScale'); level(rd.mg);
      };
    }
    // a figure carried over a change of language is judged again as the step is drawn
    if (f && $('fl-wt').value) level(W.parseToMg($('fl-wt').value, W.lineUnit(next.targetMg, 'g')) || 0);
    if (f) { $('fl-wt').focus(); f.onsubmit = async function (e) {
      e.preventDefault();
      var u2 = W.lineUnit(next.targetMg, 'g'), mg = reading ? reading.mg : W.parseToMg($('fl-wt').value, u2);
      if (mg === null || mg <= 0) { $('fl-err').textContent = K.t('typeNumber'); return; }
      // STOCK-FIX-RP (STK-27): a typed weight is accepted only once a second person has signed it
      // (FLOOR-FIX-3): the first press asks for the sign-off, the press after it is signed sends it.
      var typedBody = null;
      if (!reading) {
        if (!(verifyTyped && verifyTyped.mg === mg)) {
          var kq = null; try { kq = JSON.parse(localStorage.getItem('ra.kiosk') || 'null'); } catch (x) { /* private mode */ }
          var c = await call('/v1/scales/typed-checks', { method: 'POST', body: { station: (kq && kq.station) || 'Floor', mg: mg, reason: 'Typed at the verify station: no stable scale reading' } });
          if (c.status >= 400) { $('fl-err').textContent = K.tr(err(c, 'The sign-off was not asked for.')); return; }
          verifyTyped = { mg: mg, checkId: (data(c) || {}).checkId };
          $('fl-wsrc').textContent = K.t('srcWait');
          $('fl-err').textContent = K.t('askSign');
          return;
        }
        typedBody = { actualMg: mg, source: 'typed', weightCheckId: verifyTyped.checkId };
      }
      var r = await call('/v1/floor/jobs/' + id + '/verify/lines/' + next.floorLineId, { method: 'POST',
        body: reading ? { actualMg: mg, source: 'scale', scaleRef: reading.scaleReadingId } : typedBody });
      if (!reading && r.status < 400) verifyTyped = null;
      if (r.status >= 400) { $('fl-err').textContent = K.tr(err(r, 'That weight was not recorded.')); return; }
      var x = data(r);
      if (x.overPick) { verifyJobView(V, id); return; } // STOCK2-1: the row and the alert carry it from here
      if (!x.verified) { $('fl-err').textContent = x.withinTolerance ? K.tr(x.message) : W.formatIn(x.actualMg, u2) + ': ' + K.t('okRange', { a: W.formatIn(u2 === 'g' ? Math.ceil(Math.max(0, x.targetMg - x.toleranceMg) / 10) * 10 : Math.max(0, x.targetMg - x.toleranceMg), u2), b: W.formatIn(u2 === 'g' ? Math.floor((x.targetMg + x.toleranceMg) / 10) * 10 : x.targetMg + x.toleranceMg, u2) }) + '. ' + K.tr(x.message); K.badSound(); $('fl-wt').select(); return; }
      printPortion(x.portionLabel); // C25d (c): label this portion now
      // the next item is drawn first, then the tick shows over it: a fast worker is never held by the tick
      await verifyJobView(V, id); K.flash(V, K.t('weighed'));
    }; }
    var dn = $('fl-vdone');
    if (dn) dn.onclick = async function () {
      var r = await call('/v1/floor/jobs/' + id + '/verify/complete', { method: 'POST' });
      if (r.status >= 400) { $('fl-err').textContent = K.tr(err(r, 'Verification was not finished.')); return; }
      K.good(V, function () { toast('Verified. The tote goes to the mixer.', 'good'); printLabel(data(r).label); loadView(); });
    };
    stockAlerts(V);
  }

  /* ── 3 Mixer ────────────────────────────────────────────────────────────────────────── */
  // SCAN-13: once mixed the job leaves the queue, so MIXED is reprinted from here: scan the MIXED label
  // (its batch number), the tote or the job number, give a reason; it says REPRINT.
  async function viewMix(item, V) {
    await pickJob(V, 'MIX', 'Mix', function (id) { mixJobView(V, id); });
    var host = V.querySelector('.kx-list') || V.firstElementChild; if (!host || !document.getElementById('fl-find')) return;
    var f = document.createElement('form');
    f.id = 'fl-rpm-form'; f.className = 'card'; f.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;align-items:center';
    f.innerHTML = '<label style="flex:1;min-width:200px">Reprint a MIXED label: scan it, the tote or the job<input id="fl-rpm-ref" data-scan class="fld" autocomplete="off" placeholder="B-2611-0001" style="min-height:52px;font-size:18px"></label>' + btn('fl-rpm-go', 'Reprint MIXED', '', big(' type="submit"'));
    host.appendChild(f);
    f.onsubmit = async function (e) {
      e.preventDefault();
      var r = await call('/v1/floor/find?ref=' + encodeURIComponent($('fl-rpm-ref').value.trim()));
      if (r.status >= 400) { toast(err(r, 'Nothing answers to that.'), 'bad'); return; }
      if (data(r).stage !== 'DONE') { toast('That job is not mixed yet: there is no MIXED label to reprint.', 'warn'); return; }
      reprint(data(r).floorJobId, 'MIXED');
    };
  }
  async function mixJobView(V, id) {
    var res = await call('/v1/floor/jobs/' + id + '/mix');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'This job cannot be opened.')); return; }
    var d = data(res), next = d.steps.filter(function (s) { return !s.done; })[0];
    if (d.handoff && !d.handoff.done) { handoffGate(V, id, d, 'mix', function () { mixJobView(V, id); }); return; }
    /* STAGE-2-RP (STK-38; owner decision D-1): the mixer assigned to this batch may see the NAME of the
     * material on the step they are doing: one name, beside its floor code, asked for by a press. The
     * server decides (assigned mixer, current step, a running line) and logs every view. This screen
     * keeps no copy: the name is text in one element, which goes when the step is confirmed (the view
     * is drawn again), when the screen is left, or when the tab is hidden. It is never put in a
     * variable that outlives the press, in browser storage, or on a label. */
    var showName = can('production:floor_mix:reveal_name');
    /* FLOOR-KIOSK: the step to do now, alone and big, with one Done. The steps done and the steps to come are
     * a quiet list under "More". The words of a step are the server's own. */
    var K = window.RaKiosk, total = d.steps.length, doneN = d.steps.filter(function (x) { return x.done; }).length;
    var body = (next
      ? '<div class="kx-do" id="fl-step"><b>' + next.seq + '</b><span>' + esc(K.tr(next.instruction)) + '</span></div>' +
        (showName && /^Add line \d+:/.test(next.instruction) ? '<button type="button" id="fl-rv" class="kx-b wide" data-reveal="' + next.seq + '">' + esc(K.t('showName')) + '</button>' : '') +
        // The name lands here, under the step it belongs to, and nowhere else.
        '<div id="fl-reveal" role="status" aria-live="polite" style="display:none;padding:10px 0;font-size:22px"></div>' +
        '<div id="fl-err" class="kx-err" role="alert"></div><button type="button" id="fl-st-' + next.seq + '" data-step="' + next.seq + '" class="kx-go ok">' + esc(K.t('done')) + '</button>'
      : '<div id="fl-err" class="kx-err" role="alert"></div><button type="button" id="fl-mdone" class="kx-go ok">' + esc(K.t('mixFinish')) + '</button>');
    var more = '<div class="card" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + code(d.jobNo) + (d.tote ? '<span>' + esc(K.t('tote')) + ' ' + esc(d.tote) + '</span>' : '') + btn('fl-rpv', esc(K.tr('Reprint VERIFIED')), 'sm') + '</div>' +
      '<div class="card">' + d.steps.filter(function (x) { return x !== next; }).map(function (x) {
        return '<div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)"><b style="font-size:20px">' + x.seq + '</b><span style="flex:1 1 200px;min-width:0;overflow-wrap:anywhere;font-size:18px">' + esc(K.tr(x.instruction)) + '</span>' + (x.done ? chip('g', K.t('cDone')) : chip('n', K.t('cLater'))) + '</div>';
      }).join('') + '</div>';
    K.frame(V, { room: 'mix', count: K.t('step', { a: Math.min(doneN + 1, total), b: total }), say: next ? K.t('mixDo') : K.t('mixDone'), help: K.t('hMix'),
      back: loadView, redraw: function () { mixJobView(V, id); }, body: body, more: more });
    $('fl-rpv').onclick = function () { reprint(id, 'VERIFIED'); };
    var rv = $('fl-rv');
    if (rv) {
      var hide = function () { var box = $('fl-reveal'); if (box) { box.textContent = ''; box.style.display = 'none'; } };
      var onHidden = function () { if (!$('fl-reveal')) { document.removeEventListener('visibilitychange', onHidden); return; } if (document.hidden) hide(); };
      document.addEventListener('visibilitychange', onHidden);
      rv.onclick = async function () {
        $('fl-err').textContent = '';
        var r = await call('/v1/floor/jobs/' + id + '/mix/reveal', { method: 'POST', body: { seq: +rv.getAttribute('data-reveal') } });
        var box = $('fl-reveal'); if (!box) return; // the step was confirmed, or the screen left, while it was asked
        if (r.status >= 400) { hide(); $('fl-err').textContent = K.tr(err(r, 'The name was not shown.')); return; }
        var o = data(r) || {};
        box.innerHTML = (o.code ? code(o.code) + ' ' : '') + '<b style="font-size:22px">' + esc(o.name || 'No name on file for this material') + '</b>' +
          '<div style="font-size:14px;color:var(--ink-3)">Shown to you for step ' + esc(o.seq) + ' only, until you press Done. This view is logged.</div>';
        box.style.display = 'block';
      };
    }
    V.querySelectorAll('[data-step]').forEach(function (b) { b.onclick = async function () {
      var r = await call('/v1/floor/jobs/' + id + '/mix/steps/' + b.getAttribute('data-step'), { method: 'POST' });
      if (r.status >= 400) { $('fl-err').textContent = K.tr(err(r, 'That step was not recorded.')); K.badSound(); return; }
      await mixJobView(V, id); K.flash(V, K.t('done'));
    }; });
    var m = $('fl-mdone');
    // FA-11: the batch is weighed off the mixer and booked at what came out, not at the inputs' sum.
    if (m) m.onclick = function () {
      askForm({ title: 'Weigh the batch', submit: 'Finish and print MIXED', intro: 'Weigh what came off the mixer (tare the vessel). The batch is booked at this weight; hold-up and evaporation are the difference.',
        fields: [{ n: 'g', l: 'Batch weight (g, up to 3 decimals)', req: true }],
        onSubmit: async function (v, fail, close) {
          var outputMg = W.parseToMg(v.g, 'g');
          if (!outputMg) { fail('Type the weight in grams, like 2015.5.'); return; }
          var r = await call('/v1/floor/jobs/' + id + '/mix/complete', { method: 'POST', body: { outputMg: outputMg } });
          if (r.status >= 400) { fail(err(r, 'The mix was not finished.')); return; }
          var d = data(r); close();
          toast('Mixed: batch ' + d.batchNo + (d.shortMg > 0 ? '. Short of the order by ' + W.formatIn(d.shortMg, 'g') + ': the planner is told.' : '.') + ' It goes to the blending machine.', d.shortMg > 0 ? 'bad' : 'good');
          printLabel(d.label); loadView();
        } });
    };
  }

  /* ── C25d (a) + FLOOR-KIOSK: the blending station ───────────────────────────────────────
   * One step at a time: scan the batch's MIXED label -> scan the machine's label (only when the plant has a
   * machine on Devices) -> "Cleaned since?" when it last held a different oil -> "How much time?" -> Start.
   * The time: the owner's word is 15 minutes at high speed, then slowing step by step to a stop. The figure
   * already chosen is the machine's own minutes (Devices) when it has them, else the blend.minutes rule, else
   * 15; big minus and plus and a few big choices change it. What is started with is kept as the blend's
   * planned minutes, and ending before they are up asks why (the server's rule, unchanged).
   * Then a big countdown and the speed to turn the machine to: High speed for the minutes, then "Slower" once
   * a step (the blend.slowdown rule: 3 steps of 1 minute unless changed), then Stop. We do not drive the
   * motor: the screen tells the worker. No speed figure is ever printed: none was given.
   * End blend prints READY FOR QC; QC 1 waits for it. Batch numbers and machine codes only. */
  function blendPhase(g, slow, now) {
    // -> { kind: 'none' | 'high' | 'slow' | 'stop', secLeft, step, steps, level (bars lit), levels }
    var steps = slow && slow.steps >= 0 ? slow.steps : 3, each = (slow && slow.minutesEach) || 1, levels = steps + 1;
    if (!g.plannedMinutes) return { kind: 'none', secLeft: 0, step: 0, steps: steps, level: levels, levels: levels };
    var t0 = new Date(g.startedAt).getTime(), highEnd = t0 + g.plannedMinutes * 60000, end = highEnd + steps * each * 60000;
    if (now < highEnd) return { kind: 'high', secLeft: Math.ceil((highEnd - now) / 1000), step: 0, steps: steps, level: levels, levels: levels };
    if (now < end) { var k = Math.floor((now - highEnd) / (each * 60000)); return { kind: 'slow', secLeft: Math.ceil((highEnd + (k + 1) * each * 60000 - now) / 1000), step: k + 1, steps: steps, level: levels - (k + 1), levels: levels }; }
    return { kind: 'stop', secLeft: 0, step: steps, steps: steps, level: 0, levels: levels };
  }
  function clock(sec) { var m = Math.floor(sec / 60), s = sec % 60; return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s; }
  function blendLeft(g, slow, now) {
    var p = blendPhase(g, slow, now);
    if (p.kind === 'none') return K.t('noTime');
    if (p.kind === 'high') return K.t('left', { n: Math.ceil(p.secLeft / 60) });
    return p.kind === 'slow' ? K.t('slower') + ' ' + p.step + '/' + p.steps : K.t('stopNow');
  }
  /* A machine is named once: "Blender BM-BE152", never "Blender BM-BE152 BM-BE152" when its name already
   * carries its code. */
  function machineOnce(m) { var n = String((m && m.name) || '').trim(), c = String((m && m.code) || '').trim(); return !n ? c : !c || n.toUpperCase().indexOf(c.toUpperCase()) >= 0 ? n : n + ' ' + c; }
  var blendTimer = null;
  async function viewBlend(item, V, o) {
    o = o || {};
    if (blendTimer) { clearInterval(blendTimer); blendTimer = null; }
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/floor/blend/queue');
    if (res.status === 403) { V.innerHTML = errBox('Your role does not work the blending station.'); return; }
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The blending queue is not available.')); return; }
    var d = data(res) || {}, items = d.items || [], machines = d.machines || [], skew = d.now ? new Date(d.now).getTime() - Date.now() : 0, slow = d.slowdown || { steps: 3, minutesEach: 1 };
    var k = null; try { k = JSON.parse(localStorage.getItem('ra.kiosk') || 'null'); } catch (x) { /* private mode */ }
    var station = (k && k.station) || 'Blending';
    var now = function () { return Date.now() + skew; };
    var running = items.filter(function (b) { return b.blending; }), waiting = items.filter(function (b) { return !b.blending; });
    var home = function () { viewBlend(item, V); };
    function src(el) { return el.getAttribute('data-scan-source') || 'typed'; }

    async function end(id, reason, fail) {
      var r = await call('/v1/floor/blend/' + id + '/end', { method: 'POST', body: reason ? { reason: reason } : {} });
      if (r.status >= 400) { fail(err(r, 'The blend was not ended.')); return false; }
      var x = data(r);
      (async function () { if (window.RA && window.RA.printJobs) await window.RA.printJobs([x.label]); })();
      K.good(V, function () { toast(x.batchNo + ' blended. READY FOR QC: it goes to QC 1.', 'good'); home(); }, K.t('done'));
      return true;
    }

    /* The running blend: the countdown and the speed to turn the machine to. */
    function run(b) {
      var g = b.blending, last = null;
      function paint() {
        var p = blendPhase(g, slow, now()), bars = '';
        for (var i = 0; i < p.levels; i++) bars += '<i class="' + (i < p.level ? 'on' : '') + '" style="height:' + Math.round(22 + 42 * (i + 1) / p.levels) + 'px"></i>';
        var word = p.kind === 'high' ? K.t('high') : p.kind === 'slow' ? K.t('slower') : p.kind === 'stop' ? K.t('stop') : K.t('noTime');
        var cls = p.kind === 'high' ? 'high' : p.kind === 'slow' ? 'slow' : p.kind === 'stop' ? 'stop' : '';
        var early = p.kind === 'high';
        /* The new step: a ring that empties as the time passes, the time inside it, and the speed as ONE word
         * under it. Ink while it runs at high speed, amber while it is slowed step by step, red at stop. The
         * batch's own number is the one code on the screen, small; the machine was scanned and is not repeated. */
        var C = 326.73, span = p.kind === 'high' ? g.plannedMinutes * 60 : p.kind === 'slow' ? ((slow && slow.minutesEach) || 1) * 60 : 1;
        var off = function (q) { return (C * (1 - Math.max(0, Math.min(1, q.secLeft / span)))).toFixed(2); };
        K.stage(V, { room: 'blend', code: b.batchNo, back: home, redraw: paint, help: K.t('hBlendRun'),
          progress: p.kind === 'none' ? null : { a: (p.kind === 'high' ? 0 : p.kind === 'slow' ? p.step : p.steps + 1) + 1, b: p.steps + 2 },
          // ONE line at the top: the speed, as the large word ("High speed", "Slower", "Stop the machine")
          say: p.kind === 'stop' ? K.t('stopNow') : word,
          // which machine this clock is for (two can run at once): its name, and its code unless the name has it
          sub: g.machine ? K.t('inMachine', { x: g.machine.name + (String(g.machine.name).toUpperCase().indexOf(String(g.machine.code).toUpperCase()) >= 0 ? '' : ' ' + g.machine.code) }) : '',
          body: (p.kind === 'none' ? '' : '<div class="ks-ring ' + cls + '" id="fl-bl-ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle class="t" cx="60" cy="60" r="52"/>' +
              '<circle class="f" id="fl-bl-arc" cx="60" cy="60" r="52" stroke-dasharray="' + C + '" stroke-dashoffset="' + (p.kind === 'stop' ? '0' : off(p)) + '" transform="rotate(-90 60 60)"/>' +
              (p.kind === 'stop' ? '<rect x="42" y="42" width="36" height="36" rx="3"/>' : '') + '</svg>' +
              (p.kind === 'high' || p.kind === 'slow' ? '<div class="kx-clock" id="fl-bl-clock" role="timer">' + clock(p.secLeft) + '</div>' : '') + '</div>') +
            // the same word for the walk and a screen reader's status; the eye has it once, at the top
            '<div class="ks-vh ' + cls + '" id="fl-bl-speed" data-phase="' + p.kind + '" data-step="' + p.step + '"><b>' + esc(word) + '</b></div>' +
            '<div class="ks-vh" data-left="' + esc(b.oilBatchId) + '">' + esc(blendLeft(g, slow, now())) + (g.plannedMinutes && p.kind === 'high' ? ' / ' + g.plannedMinutes + ' ' + esc(K.t('min')) : '') + '</div>' +
            '<div id="fl-err" class="kx-err" role="alert"></div>',
          // While it turns the worker waits: ending early is a small text button (it still asks why). The main
          // button is there only when there is something to do: the time is up.
          foot: '<button type="button" id="fl-bl-end-' + esc(b.oilBatchId) + '" data-end="' + esc(b.oilBatchId) + '" class="' + (p.kind === 'stop' || p.kind === 'none' ? 'ks-go' : 'ks-quiet') + '">' + esc(early ? K.t('endEarly') : K.t('endBlend')) + '</button>' });
        V.firstChild.setAttribute('data-phase', p.kind);
        V.setAttribute('data-ring-span', String(span));
        last = p.kind + p.step;
        V.querySelector('[data-end]').onclick = async function () {
          var btnEl = this;
          if (g.dueAt && new Date(g.dueAt).getTime() > now()) {
            askForm({ title: 'End the blend early?', submit: 'End blend and print READY FOR QC', tone: 'bad', intro: blendLeft(g, slow, now()) + '. The reason is kept with your name.',
              fields: [{ n: 'reason', l: 'Why end it now?', req: true }], onSubmit: async function (v, fail, close) { if (await end(b.oilBatchId, v.reason, fail)) close(); } });
            return;
          }
          btnEl.disabled = true;
          await end(b.oilBatchId, '', function (m) { btnEl.disabled = false; $('fl-err').textContent = K.tr(m); });
        };
      }
      paint();
      blendTimer = setInterval(function () {
        var c = $('fl-bl-clock'), sp = $('fl-bl-speed');
        if (!V.querySelector('[data-left="' + b.oilBatchId + '"]')) { clearInterval(blendTimer); blendTimer = null; return; }
        var p = blendPhase(g, slow, now());
        if (p.kind + p.step !== last) { // the speed changes: say it, loudly
          paint();
          if (window.RaSound) window.RaSound.play(p.kind === 'stop' ? 'alert' : 'notify');
          K.speak(p.kind === 'stop' ? K.t('stopNow') : K.t('turnTo') + ': ' + (p.kind === 'slow' ? K.t('slower') : K.t('high')));
          return;
        }
        if (c) c.textContent = clock(p.secLeft);
        var arc = $('fl-bl-arc'), sp2 = +V.getAttribute('data-ring-span') || 1; if (arc && p.kind !== 'stop') arc.setAttribute('stroke-dashoffset', (326.73 * (1 - Math.max(0, Math.min(1, p.secLeft / sp2)))).toFixed(2));
        var l = V.querySelector('[data-left]'); if (l && p.kind === 'high') l.textContent = blendLeft(g, slow, now()) + ' / ' + g.plannedMinutes + ' ' + K.t('min');
        void sp;
      }, 1000);
    }
    if (o.open) { var ob = items.filter(function (x) { return x.oilBatchId === o.open && x.blending; })[0]; if (ob) { run(ob); return; } }

    /* Starting one: batch -> machine -> clean? -> time. `st` carries what was read from step to step. */
    var st = { step: 'batch', code: '', codeSrc: 'typed', why: '', askWhy: false, machine: '', machineSrc: 'typed', mwhy: '', askMwhy: false, check: null, cleaned: false, minutes: d.defaultMinutes || 15, msg: '' };
    var ORDER = machines.length ? ['batch', 'machine', 'time'] : ['batch', 'time'];
    var waitShow = waiting.slice(0, Math.max(0, 3 - running.length)), waitRest = waiting.slice(waitShow.length);
    function draw() {
      var s = st.step, body, say, help, errLine = '<div id="fl-err" class="kx-err" role="alert">' + esc(K.tr(st.msg || '')) + '</div>';
      if (s === 'batch') {
        say = K.t('blendBatch'); help = K.t('hBlendBatch');
        body = '<form id="fl-bl"><input id="fl-bl-code" data-scan class="fld kx-in" autocomplete="off" placeholder="B-2612-0001" aria-label="' + esc(K.t('blendBatch')) + '">' +
          '<label id="fl-bl-why-l"' + (st.askWhy ? '' : ' hidden') + '><span class="kx-sub" style="display:block;margin-bottom:8px">' + esc(K.t('whyTyped')) + '</span><input id="fl-bl-why" class="fld kx-in" style="font-family:var(--kx-font)!important;font-size:24px!important" autocomplete="off"></label>' +
          errLine + '<button type="submit" id="fl-bl-go" class="kx-go">' + esc(K.t('next')) + '</button></form>' +
          (running.length ? '<div class="kx-tiles" id="fl-bl-running">' + running.map(function (b) {
            return '<button type="button" class="kx-tile" data-open="' + esc(b.oilBatchId) + '"><b>' + esc(b.batchNo) + '</b><span data-left="' + esc(b.oilBatchId) + '">' + esc(blendLeft(b.blending, slow, now())) + '</span></button>';
          }).join('') + '</div>' : '') +
          /* Waiting batches: the next few as rows a thumb can press, in the server's order (three rows in all with the
           * running ones, so the step never scrolls); the rest are behind "More". Pressing one writes its number in
           * the field and does nothing else: the worker still presses Next, and the server still decides. */
          (waitShow.length ? '<div class="ks-lab">' + esc(K.t('waiting')) + '</div><div class="kx-tiles ks-waits" id="fl-bl-waiting">' + waitShow.map(function (b) {
            return '<button type="button" class="kx-tile" data-fill="' + esc(b.batchNo) + '"><b>' + esc(b.batchNo) + '</b></button>';
          }).join('') + '</div>' : waiting.length || running.length ? '' : '<div class="kx-wait" id="fl-bl-waiting">' + esc(K.t('blendNone')) + '</div>');
      } else if (s === 'machine') {
        say = K.t('blendMachine'); help = K.t('hBlendMachine');
        body = '<form id="fl-bl"><input id="fl-bl-m" data-scan class="fld kx-in" autocomplete="off" placeholder="' + esc(machines[0].code) + '" aria-label="' + esc(K.t('blendMachine')) + '">' +
          '<label id="fl-bl-mwhy-l"' + (st.askMwhy ? '' : ' hidden') + '><span class="kx-sub" style="display:block;margin-bottom:8px">' + esc(K.t('whyTyped')) + '</span><input id="fl-bl-mwhy" class="fld kx-in" style="font-family:var(--kx-font)!important;font-size:24px!important" autocomplete="off"></label>' +
          errLine + '<button type="submit" id="fl-bl-go" class="kx-go">' + esc(K.t('next')) + '</button></form>' +
          // which machines there are and what each is doing: the worker picks a free one before walking to it
          '<div class="kx-tiles" id="fl-bl-machines">' + machines.map(function (m) {
            return '<div class="kx-tile" style="cursor:default"><b>' + esc(m.code) + '</b><span style="flex:1;font-weight:500;font-size:18px">' + [String(m.name).toUpperCase().indexOf(String(m.code).toUpperCase()) >= 0 ? '' : esc(m.name), m.takesUpTo ? esc(K.t('takesUpTo', { x: m.takesUpTo })) : ''].filter(Boolean).join(' · ') + '</span>' +
              (m.outOfUse ? chip('a', K.t('cOut')) : m.holding ? chip('b', K.t('cHolding', { x: m.holding })) : chip('g', K.t('cFree'))) + '</div>';
          }).join('') + '</div>';
      } else if (s === 'clean') {
        say = K.t('blendClean'); help = K.t('hBlendMachine');
        body = '<div id="fl-bl-ask" role="group" aria-live="polite"><div class="kx-sub" style="margin-bottom:12px">Cleaned since ' + esc(st.check.cleanedSince) + '? ' + esc(machineOnce(st.check.machine)) + ' last held a different oil. Your name is kept with the answer.</div>' +
          '<div class="kx-row"><button type="button" id="fl-bl-clean" class="kx-go ok">' + esc(K.t('yesClean')) + '</button><button type="button" id="fl-bl-dirty" class="kx-b">' + esc(K.t('notYet')) + '</button></div></div>' + errLine;
      } else {
        say = K.t('blendTime'); help = K.t('hBlendTime');
        var picks = [10, 15, 20, 30]; if (picks.indexOf(d.defaultMinutes) < 0 && d.defaultMinutes) picks.push(d.defaultMinutes);
        if (st.check && picks.indexOf(st.check.defaultMinutes) < 0) picks.push(st.check.defaultMinutes);
        picks.sort(function (a, b) { return a - b; });
        body = '<form id="fl-bl"><div class="kx-time"><button type="button" class="kx-pm" id="fl-bl-minus" aria-label="-1">−</button>' +
          '<output class="kx-min" id="fl-bl-min" aria-live="polite">' + st.minutes + '</output><button type="button" class="kx-pm" id="fl-bl-plus" aria-label="+1">+</button></div>' +
          '<div class="kx-unit">' + esc(K.t('minutes')) + ' · ' + esc(K.t('high')) + '</div>' +
          '<div class="kx-row" id="fl-bl-picks">' + picks.map(function (m) { return '<button type="button" class="kx-b" data-min="' + m + '" aria-pressed="' + (m === st.minutes ? 'true' : 'false') + '">' + m + '</button>'; }).join('') + '</div>' +
          errLine + '<button type="submit" id="fl-bl-start" class="kx-go ok">' + esc(K.t('start')) + '</button></form>';
      }
      K.frame(V, { room: 'blend', photo: s === 'batch', more: s === 'batch' && waitRest.length ? '<div class="ks-lab">' + esc(K.t('waiting')) + '</div><div class="kx-tiles" id="fl-bl-waiting-more">' + waitRest.map(function (b) {
          return '<button type="button" class="kx-tile" data-fill="' + esc(b.batchNo) + '"><b>' + esc(b.batchNo) + '</b></button>'; }).join('') + '</div>' : '', count: st.code ? st.code + (st.check ? ' · ' + st.check.machine.code : '') : (station !== 'Blending' ? station : ''), dots: { n: ORDER.length, at: Math.max(0, ORDER.indexOf(s === 'clean' ? 'machine' : s)) },
        say: say, help: help, redraw: draw, body: body,
        back: s === 'batch' ? null : function () { st.msg = ''; st.step = s === 'time' ? (machines.length ? 'machine' : 'batch') : s === 'clean' ? 'machine' : 'batch'; if (st.step !== 'time') { st.check = null; st.cleaned = false; } draw(); } });
      var f = $('fl-bl');
      if (s === 'batch') {
        var inp = $('fl-bl-code'); inp.value = st.code; if (st.code && st.codeSrc !== 'typed') inp.setAttribute('data-scan-source', st.codeSrc); $('fl-bl-why').value = st.why; (st.askWhy ? $('fl-bl-why') : inp).focus();
        V.querySelectorAll('[data-open]').forEach(function (b) { b.onclick = function () { viewBlend(item, V, { open: b.getAttribute('data-open') }); }; });
        V.querySelectorAll('[data-fill]').forEach(function (b) { b.onclick = function () {
          var i2 = $('fl-bl-code'); i2.value = b.getAttribute('data-fill'); i2.removeAttribute('data-scan-source');
          var cl = V.querySelector('#kx-more [data-ks-close]'), sh = $('kx-more'); if (sh && !sh.hidden && cl) cl.click();
          i2.focus();
        }; });
        blendTimer = setInterval(function () {
          if (!$('fl-bl-code')) { clearInterval(blendTimer); blendTimer = null; return; }
          running.forEach(function (b) { var el = V.querySelector('[data-left="' + b.oilBatchId + '"]'); if (el) el.textContent = blendLeft(b.blending, slow, now()); });
        }, 5000);
      }
      if (s === 'machine') { var mac = $('fl-bl-m'); mac.value = st.machine; $('fl-bl-mwhy').value = st.mwhy; (st.askMwhy ? $('fl-bl-mwhy') : mac).focus(); }
      if (s === 'clean') {
        $('fl-bl-clean').focus();
        $('fl-bl-clean').onclick = function () { st.cleaned = true; st.step = 'time'; st.msg = ''; draw(); };
        $('fl-bl-dirty').onclick = function () { st.cleaned = false; st.check = null; st.machine = ''; st.step = 'machine'; st.msg = 'Clean ' + st.lastMachine + ' first, or scan another machine.'; draw(); };
      }
      if (s === 'time') {
        var set = function (m) { st.minutes = Math.max(1, Math.min(600, m)); $('fl-bl-min').textContent = st.minutes; V.querySelectorAll('[data-min]').forEach(function (b) { b.setAttribute('aria-pressed', +b.getAttribute('data-min') === st.minutes ? 'true' : 'false'); }); };
        $('fl-bl-minus').onclick = function () { set(st.minutes - 1); }; $('fl-bl-plus').onclick = function () { set(st.minutes + 1); };
        V.querySelectorAll('[data-min]').forEach(function (b) { b.onclick = function () { set(+b.getAttribute('data-min')); }; });
        $('fl-bl-start').focus();
      }
      if (f) f.onsubmit = onSubmit;
    }
    function refuse(m) { st.msg = m; draw(); if (window.RaSound) window.RaSound.play('scan-bad'); K.badSound(); }
    async function onSubmit(e) {
      e.preventDefault();
      if (st.step === 'batch') {
        var inp = $('fl-bl-code'); st.code = inp.value.trim(); st.codeSrc = src(inp); st.why = $('fl-bl-why').value.trim(); st.msg = '';
        if (!st.code) { inp.focus(); return; }
        // A typed code opens its reason field once, and waits for it.
        if (st.codeSrc === 'typed' && !st.askWhy) { st.askWhy = true; st.msg = 'A typed code needs a reason.'; draw(); return; }
        st.step = machines.length ? 'machine' : 'time'; draw(); return;
      }
      if (st.step === 'machine') {
        var mac = $('fl-bl-m'); st.machine = mac.value.trim(); st.machineSrc = src(mac); st.mwhy = $('fl-bl-mwhy').value.trim(); st.msg = '';
        if (!st.machine) { st.msg = 'Now scan the label on the blending machine.'; draw(); return; }
        if (st.machineSrc === 'typed' && !st.askMwhy) { st.askMwhy = true; st.msg = 'A typed code needs a reason.'; draw(); return; }
        $('fl-bl-go').disabled = true;
        var c = await call('/v1/floor/blend/check?batch=' + encodeURIComponent(st.code) + '&machine=' + encodeURIComponent(st.machine));
        if (c.status >= 400) { refuse(err(c, 'That batch cannot go in that machine.')); return; }
        var x = data(c); st.check = x; st.lastMachine = x.machine.code; st.minutes = x.defaultMinutes || st.minutes;
        if (!x.weightKnown) toast('No weight is on file for ' + x.batchNo + '. Check that it fits in ' + x.machine.code + '.', 'warn');
        if (window.RaSound) window.RaSound.play('toggle');
        st.step = x.cleanedSince ? 'clean' : 'time'; draw(); return;
      }
      var go = $('fl-bl-start'); go.disabled = true;
      var body = { code: st.code, source: st.codeSrc, reason: st.why, station: station, minutes: st.minutes };
      if (machines.length) { body.machine = st.machine; body.machineSource = st.machineSrc; body.machineReason = st.mwhy; if (st.cleaned) body.cleaned = true; }
      var r = await call('/v1/floor/blend/start', { method: 'POST', body: body });
      if (r.status >= 400) { refuse(err(r, 'Blending was not started.')); return; }
      var y = data(r);
      K.good(V, function () { toast('Blending ' + y.batchNo + (y.machine ? ' in ' + y.machine.code : '') + '.', 'good'); viewBlend(item, V, { open: y.oilBatchId }); }, K.t('start'));
    }
    draw();
  }

  /* ── C31 (a): Labels owed ───────────────────────────────────────────────────────────────
   * Every label that did not print (no printer, the printer failed, or a browser print nobody
   * confirmed), with the code to write on the container by hand. "Print again" prints it in the
   * browser as a REPRINT; once the person says it came out, it leaves the list. */
  var OWED_WHY = { NO_PRINTER: 'No printer at the station: printed in the browser, not confirmed', PRINT_FAILED: 'The printer failed', NOT_CONFIRMED: 'Printed in the browser, not confirmed' };
  function owedTitle(kind) { return String(kind || '').replace(/^floor_/, '').replace(/_/g, ' ').toUpperCase(); }
  async function viewOwed(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var k = null; try { k = JSON.parse(localStorage.getItem('ra.kiosk') || 'null'); } catch (x) { /* private mode */ }
    var res = await call('/v1/floor/labels-owed');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'Labels owed is not available.')); return; }
    var items = (data(res) || {}).items || [];
    var mine = k && k.station ? items.filter(function (o) { return o.station === k.station || o.station === 'Floor'; }) : items;
    V.innerHTML = '<div style="display:flex;flex-direction:column;gap:14px;max-width:880px">' +
      '<div class="card">' + (mine.length ? '<b>' + mine.length + (mine.length === 1 ? ' label is' : ' labels are') + ' owed.</b> Write the code on the container by hand until the label prints. ' : 'No labels are owed. ') +
      (k && k.station ? 'Station ' + esc(k.station) + ' and the floor.' : 'Every station.') + '</div>' +
      mine.map(function (o, i) {
        return '<div class="card" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:240px">' +
          '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' + chip('a', owedTitle(o.labelKind)) + code(o.handCode) + '</div>' +
          '<div style="color:var(--ink-3);margin-top:4px">' + esc(OWED_WHY[o.cause] || o.cause) + (o.detail ? ' (' + esc(o.detail) + ')' : '') + ' · ' + esc(o.station) + ' · since ' + esc(localTime(o.since)) + (o.jobNo ? ' · job ' + esc(o.jobNo) : '') + '</div></div>' +
          btn('fl-ow-print-' + i, 'Print again', 'p', big(' data-owed="' + i + '"')) + '</div>';
      }).join('') + '</div>';
    V.querySelectorAll('[data-owed]').forEach(function (b) { b.onclick = function () {
      var o = mine[Number(b.getAttribute('data-owed'))];
      if (browserLabel(owedTitle(o.labelKind), [['Code', o.handCode]].concat(o.jobNo ? [['Job', o.jobNo]] : []), o.handCode, true)) {
        askForm({ title: 'Did the label ' + o.handCode + ' print?', submit: 'Yes, it printed', intro: 'If it did not, it stays on this list. Keep the code written on the container.', fields: [],
          onSubmit: async function (v, fail, close) {
            var r = await call('/v1/floor/labels-owed/confirm', { method: 'POST', body: { labelKind: o.labelKind, code: o.handCode } });
            if (r.status >= 400 && r.status !== 409) { fail(err(r, 'Not recorded.')); return; }
            close(); toast('Label ' + o.handCode + ' printed.', 'good'); viewOwed(item, V);
          } });
      }
    }; });
  }

  /* ── FA-15b: the end-of-shift handover ──────────────────────────────────────────────────
   * What the next shift takes over, on one page, from what the floor already holds: work started at
   * its stage, what is held and why, stations out, jobs waiting in the queue's order, labels owed and
   * the problems raised at a station not yet resolved. Read only: each item is acted on in its own
   * screen. Job numbers, stations, people and reasons only.
   * FA-15c: the one thing written here, the outgoing supervisor's note to the next shift (the supervisor's
   * permission; append-only, so a correction is another note). The last two days' notes come first. */
  async function viewHandover(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/floor/handover');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The handover is not available.')); return; }
    var h = data(res) || {}, c = h.counts || {};
    var word = { PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix' };
    var section = function (title, n, body, none) {
      return '<div class="card" style="display:flex;flex-direction:column;gap:8px"><b style="font-size:18px">' + esc(title) + ' (' + n + ')</b>' + (n ? body : '<div style="color:var(--ink-3)">' + esc(none) + '</div>') + '</div>';
    };
    var row = function (inner) { return '<div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--line)">' + inner + '</div>'; };
    var who = function (j) { return (j.people || []).map(function (p) { return esc(p.role) + ' ' + esc(p.name || 'a person with no name on their account'); }).join(' · '); };
    var job = function (j) {
      return code(j.jobNo) + chip('a', word[j.stage] || j.stage) + (j.station ? '<span>at ' + esc(j.station) + '</span>' : '') + '<span>' + esc(j.progress) + '</span>' +
        (j.orderRef ? '<span style="color:var(--ink-3)">Order ' + esc(j.orderRef) + '</span>' : '') + '<span style="color:var(--ink-3)">' + who(j) + '</span>';
    };
    var canNote = can('production:floor_job:write');
    V.innerHTML = '<div style="display:flex;flex-direction:column;gap:14px;max-width:960px">' +
      '<div class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><span style="flex:1;min-width:240px"><b>Handover for ' + esc(h.day || '') + '</b>, read at ' + esc(localTime(h.at)) + '. Each item is acted on in its own screen; this page only reads, except the supervisor\'s note.</span>' +
        (canNote ? btn('fl-ho-note', 'Write a handover note', '', big()) : '') + '</div>' +
      section('Handover notes', c.handoverNotes || 0, (h.handoverNotes || []).map(function (n) {
          return row(chip('a', n.shift) + '<span style="flex-basis:100%;white-space:pre-wrap">' + esc(n.text) + '</span>' +
            '<span style="color:var(--ink-3)">' + esc(n.writtenBy) + ' · ' + esc(localTime(n.writtenAt)) + '</span>');
        }).join(''), 'No supervisor has written a note in the last two days.') +
      section('Running', c.running || 0, (h.running || []).map(function (j) { return row(job(j)); }).join('') +
        (h.blends || []).map(function (b) { return row(chip('a', 'Blend') + (b.batchNo ? code(b.batchNo) : '') + '<span>' + (b.machine ? 'in ' + esc(b.machine) : 'at ' + esc(b.station)) + '</span><span style="color:var(--ink-3)">since ' + esc(localTime(b.since)) + (b.startedBy ? ' · started by ' + esc(b.startedBy) : '') + '</span>'); }).join(''), 'Nothing is under way.') +
      section('Held', (c.held || 0) + (c.stationsOut || 0), '<div role="alert">' + (h.held || []).map(function (j) {
          return row(job(j) + '<div style="flex-basis:100%">' + (j.reasons || []).map(function (r) { return '<div>' + chip('r', 'Held') + ' ' + esc(r) + '</div>'; }).join('') + '</div>');
        }).join('') +
        (h.stationsOut || []).map(function (s) { return row(code(s.code) + chip('r', 'Unavailable') + '<span>' + esc(s.stageName) + '</span><span>' + esc(s.reason || '') + '</span>' + (s.since ? '<span style="color:var(--ink-3)">since ' + esc(localTime(s.since)) + '</span>' : '')); }).join('') + '</div>', 'Nothing is held.') +
      section('Waiting', c.waiting || 0, (h.waiting || []).map(function (j) {
          return row((j.position ? '<b>' + esc(j.position) + '</b>' : '') + job(j) + (j.ready ? '' : chip('a', 'Waiting on ' + (j.waitingOn || []).join(', '))));
        }).join(''), 'No job is waiting.') +
      section('Labels owed', c.labelsOwed || 0, (h.labelsOwed || []).map(function (o) {
          return row(chip('a', owedTitle(o.labelKind)) + code(o.handCode) + '<span style="color:var(--ink-3)">' + esc(OWED_WHY[o.cause] || o.cause) + ' · ' + esc(o.station) + (o.jobNo ? ' · job ' + esc(o.jobNo) : '') + '</span>');
        }).join(''), 'No labels are owed.') +
      section('Notes from the floor', c.notes || 0, (h.notes || []).map(function (n) {
          return row(chip('a', n.kind) + '<span>' + esc(n.station) + '</span>' + (n.jobNo ? code(n.jobNo) : '') + '<span style="flex-basis:100%">' + esc(n.note || 'No note written.') + '</span>' +
            '<span style="color:var(--ink-3)">' + esc(n.raisedBy || '') + ' · ' + esc(localTime(n.since)) + '</span>');
        }).join(''), 'No problem raised at a station is open.') +
      '</div>';
    if ($('fl-ho-note')) $('fl-ho-note').onclick = function () {
      askForm({ title: 'Write a handover note', submit: 'Save note',
        intro: 'For the next shift: what they must know or do first. It cannot be edited afterwards; to correct it, write another note.',
        fields: [{ n: 'shift', l: 'Which shift is handing over? (e.g. Night)', req: true }, { n: 'text', l: 'The note (at most 2000 characters)', t: 'textarea', req: true }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/floor/handover/notes', { method: 'POST', body: { shift: v.shift, text: v.text } });
          if (r.status >= 400) { fail(err(r, 'The note was not saved.')); return; }
          close(); toast('Handover note saved for the next shift.', 'good'); viewHandover(item, V);
        } });
    };
  }

  /* ── STAGE-2-RP (STK-38): assign a batch to one mixer ─────────────────────────────────
   * The route existed (STK-15: POST /v1/floor/jobs/:id/mix/assign) and nothing called it, so no batch
   * had a mixer and the mixer's reveal refused everyone. The sheet says who holds the batch now and
   * offers the people who may take it, by the name on their account; the server keeps every rule
   * (an active mixer, not the job's picker or verifier, no change once mixing has started). */
  async function assignMixer(jobId, jobNo, done) {
    var r = await call('/v1/floor/jobs/' + jobId + '/mix/assignment');
    if (r.status >= 400) { toast(err(r, 'The mixers did not load. Nothing was changed.'), 'bad'); return; }
    var a = data(r) || {}, free = (a.mixers || []).filter(function (m) { return !m.cannot; });
    var now = a.assigned ? 'Assigned to ' + (a.assigned.name || 'a person with no name on their account') + (a.assigned.assignedAt ? ' since ' + localTime(a.assigned.assignedAt) : '') + '.' : 'No mixer is assigned yet.';
    if (a.mixingStarted) { askForm({ title: 'Mixer for ' + jobNo, submit: 'Close', intro: now + ' Mixing has started, so this batch stays with its mixer.', fields: [], onSubmit: function (v, fail, close) { close(); } }); return; }
    if (!free.length) { askForm({ title: 'Mixer for ' + jobNo, submit: 'Close', intro: now + ' Nobody can be assigned: no active person holds the mixer role' + ((a.mixers || []).length ? ' other than the people who picked or verified this job' : '') + '. Give someone the mixer role on Platform first.', fields: [], onSubmit: function (v, fail, close) { close(); } }); return; }
    askForm({ title: 'Assign mixer for ' + jobNo, submit: 'Assign', intro: now + ' Only the assigned mixer moves this batch\'s steps, and only they are shown the name of the material on the step they are doing. Each time a name is shown it is logged.',
      fields: [{ n: 'userId', l: 'Mixer', t: 'select', req: true, opts: free.map(function (m) { return [m.userId, m.name]; }) }],
      onSubmit: async function (v, fail, close) {
        var res = await call('/v1/floor/jobs/' + jobId + '/mix/assign', { method: 'POST', body: { userId: v.userId } });
        if (res.status >= 400) { fail(err(res, 'The mixer was not assigned.')); return; }
        var who = free.filter(function (m) { return m.userId === v.userId; })[0];
        close(); toast(jobNo + ' is assigned to ' + (who ? who.name : 'the mixer') + '.', 'good'); if (done) done();
      } });
  }

  /* ── Floor queue (overview + open a job from a run) ─────────────────────────────────── */
  async function viewQueue(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/floor/queue');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The floor queue is not available.')); return; }
    var d = data(res) || { items: [], counters: {} }, c = d.counters || {};
    var canOpen = can('production:floor_job:write');
    // WALK2-RP-12: the run was typed as a production-order uuid; chosen by its order number.
    var cand = canOpen ? await call('/v1/floor/job-candidates') : null, runs = (cand && cand.status < 400 && (data(cand) || {}).items) || [];
    var candErr = cand && cand.status >= 400 ? err(cand, 'The runs did not load.') : '';
    V.innerHTML = '<div class="stats">' + kpi('activity', String(c.total || 0), 'On the floor') + kpi('zap', String(c.ready || 0), 'Ready') + kpi('alert', String(c.delayed || 0), 'Delayed') +
      kpi('lock', String(c.waiting || 0), 'Waiting on stock') + kpi('shieldCheck', String(c.held || 0), 'Held') + '</div>' +
      (canOpen ? '<form id="fl-new" class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end"><label style="flex:1;min-width:240px">Production run (with a pick list)<select id="fl-po" class="fld"><option value="">' + esc(candErr || (runs.length ? 'Choose a run…' : 'No run with a pick list is waiting')) + '</option>' +
        runs.map(function (r) { return '<option value="' + esc(r.productionOrderId) + '">' + esc(r.orderNumber || 'Run without a number') + '</option>'; }).join('') + '</select></label>' +
        '<label style="flex:1;min-width:240px">Extra mixing steps, one per line (optional)<textarea id="fl-steps" class="fld" rows="2"></textarea></label>' +
        '<label style="flex:1;min-width:240px">Approved stock-cover suggestion (optional: ranks below customer orders)<select id="fl-cs" class="fld"><option value="">None</option>' +
          (d.planned || []).map(function (s) { return '<option value="' + esc(s.coverSuggestionId) + '">' + esc(s.sku + ': make ' + s.qty) + '</option>'; }).join('') + '</select></label>' + btn('fl-newgo', 'Put on the floor', 'p', ' type="submit"') + '<div id="fl-nerr" role="alert" style="color:var(--red);width:100%"></div></form>' : '') +
      // PROD-D-2: each job's late prediction from measured station times, maceration and stock; at-risk
      // jobs are flagged before they are Delayed. Approved stock-cover suggestions are listed below.
      (d.pipeline && d.pipeline.atRisk ? '<div class="card" id="fl-risk" role="status">' + chip('r', d.pipeline.atRisk + ' at risk') + ' Predicted to finish after the promise date: expedite before they become Delayed.</div>' : '') +
      '<div class="card" style="overflow-x:auto"><table class="tbl" style="width:100%;min-width:640px"><thead><tr><th>#</th><th>Job</th><th>Station</th><th>Order</th><th>Why here</th><th>Finish</th></tr></thead><tbody>' +
      (d.items.length ? d.items.map(function (j) {
        var p = j.prediction;
        var fin = !p ? '' : p.atRisk ? chip('r', 'Late by ' + p.lateByDays + 'd') + ' ' + esc(p.explain) : esc(p.explain);
        return '<tr><td>' + (j.position || '—') + '</td><td>' + esc(j.jobNo) + (j.expedite ? ' ' + chip('r', 'Expedite') : '') + (j.priority === 'SUGGESTED' ? ' ' + chip('n', 'Suggested') : '') +
          // FLOOR-LOT-STOP-1: a stopped job says so here, and a supervisor resumes it from this row.
          (j.stopped ? '<div style="margin-top:6px">' + chip('r', 'Line stopped') + '</div><div style="margin-top:4px">' + esc(j.stopped) + '</div>' +
            (canOpen ? '<div style="margin-top:6px">' + btn('fl-res-' + j.floorJobId, 'Resume the line', 'p', ' data-resume="' + esc(j.floorJobId) + '" data-jobno="' + esc(j.jobNo) + '" data-why="' + esc(j.stopped) + '"') + '</div>' : '') : '') + '</td><td>' + esc(({ PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix', DONE: 'Done' })[j.stage] || j.stage) + '</td><td>' + esc(j.orderRef || '') + '</td><td>' + esc(j.why) + '</td><td>' + fin +
          // SCAN-11: the job ticket (its job number is what the next station's find field takes).
          '<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">' + SB('fl-jt-' + j.floorJobId, { labelKind: 'floor_job', subjectRef: j.jobNo, code: j.jobNo, title: 'FLOOR JOB', defaultStation: 'Floor', lines: [['Order', j.orderRef], ['Stage', ({ PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix', DONE: 'Done' })[j.stage] || j.stage]] }) +
          // STAGE-2-RP (STK-38): a supervisor gives the batch to one mixer, by person. Until a job has a
          // mixer, nobody is shown a material name on it (the mixer's one-name reveal, on the Mix station).
          (canOpen && j.stage !== 'DONE' ? btn('fl-as-' + j.floorJobId, 'Assign mixer', 'sm', ' data-assign="' + esc(j.floorJobId) + '" data-jobno="' + esc(j.jobNo) + '"') : '') +
          '</div></td></tr>';
      }).join('') : '<tr><td colspan="6">Nothing on the floor.</td></tr>') + '</tbody></table></div>' +
      ((d.planned || []).length ? '<div class="card" id="fl-planned"><b>Approved stock-cover suggestions (below every customer order)</b>' + d.planned.map(function (s) {
        return '<p style="margin:6px 0 0">' + esc(s.sku) + ': make ' + esc(s.qty) + '. ' + esc(s.reasoning) + ' <span class="t-cap">Choose it as the stock-cover suggestion when you put a run on the floor.</span></p>';
      }).join('') + '</div>' : '');
    stockAlerts(V);
    V.querySelectorAll('[data-resume]').forEach(function (b) { b.onclick = function () {
      var id = b.getAttribute('data-resume');
      lineStopped(V, id, { jobNo: b.getAttribute('data-jobno'), stop: null }, function () { viewQueue(item, V); }, b.getAttribute('data-why'));
    }; });
    V.querySelectorAll('[data-assign]').forEach(function (b) { b.onclick = function () {
      assignMixer(b.getAttribute('data-assign'), b.getAttribute('data-jobno'), function () { viewQueue(item, V); });
    }; });
    var f = $('fl-new');
    if (f) f.onsubmit = async function (e) {
      e.preventDefault();
      var steps = $('fl-steps').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      if (!$('fl-po').value) { $('fl-nerr').textContent = 'Choose the run.'; return; }
      var r = await call('/v1/floor/jobs', { method: 'POST', body: { productionOrderId: $('fl-po').value, steps: steps, coverSuggestionId: ($('fl-cs') && $('fl-cs').value) || undefined } });
      if (r.status >= 400) { $('fl-nerr').textContent = err(r, 'The job was not opened.'); return; }
      // FA-8: a line too fine for a floor scale is verified at a lab-scale station; say which lines.
      var ls = data(r).labScaleLines || [];
      toast('On the floor as ' + data(r).jobNo + (ls.length ? '. Line' + (ls.length > 1 ? 's ' : ' ') + ls.join(', ') + ' must be verified on a lab scale.' : ''), 'good'); loadView();
    };
  }

  /* ── E090: production station by station ──────────────────────────────────────────────
   * Each stage's stations with their status, the reason one is unavailable, what each can do and its
   * queue in the floor queue's order; the jobs no station can take, held with the reason. The server
   * chooses every station (and says why); a supervisor takes a station out or back with a reason,
   * adds one, or moves a job to another station that can take it, with a reason. */
  async function viewStations(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/floor/stations/board');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The stations are not available.')); return; }
    var d = data(res) || { stages: [] }, sup = can('production:floor_job:write');
    var word = { PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix' };
    var jobRow = function (j, pos) {
      return '<div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--line)">' + (pos ? '<b>' + esc(pos) + '</b>' : '') + code(j.jobNo) +
        (j.ready ? '' : chip('a', 'Waiting on ' + (j.waitingOn || []).join(', '))) + (j.stopped ? chip('r', 'Line stopped') : '') +
        '<span style="flex:1;min-width:200px;color:var(--ink-3)">' + esc(j.reason || j.why || '') + '</span>' +
        (sup ? btn('fl-mv-' + j.floorJobId, 'Move', 'sm', ' data-move="' + esc(j.floorJobId) + '" data-jobno="' + esc(j.jobNo) + '"') : '') + '</div>';
    };
    // FA-14: today's staffing against each station's minimum people (a supervisor's setting). A station
    // with none set is named "minimum not set" and no warning is claimed for it.
    var sf = d.staffing || { stages: [], warnings: [], notes: [] };
    var roleWord = { picker: ['picker', 'pickers'], verifier: ['verifier', 'verifiers'], mixer: ['mixer', 'mixers'] };
    var staffCard = '<div class="card" style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px"><b style="font-size:18px">Staffing today</b>' +
      (sf.warnings.length ? '<div role="alert" style="display:flex;flex-direction:column;gap:6px">' + sf.warnings.map(function (w) { return '<div>' + chip('r', 'Too thin') + ' ' + esc(w) + '</div>'; }).join('') + '</div>' : '') +
      sf.stages.map(function (g) {
        var rw = roleWord[g.role] || [g.role, g.role + 's'];
        return '<div>' + '<b>' + esc(word[g.stage] || g.stage) + '</b>: ' + (g.needed == null ? 'minimum not set' : 'needs at least ' + g.needed + (g.needed === 1 ? ' person' : ' people')) +
          ', ' + g.eligible + ' ' + esc(g.eligible === 1 ? rw[0] : rw[1]) + ' eligible today' + (g.short ? ' ' + chip('r', g.short + ' short') : '') + '</div>';
      }).join('') +
      '<div style="color:var(--ink-3)">Eligible: holds the role, active, and not marked away today by RAW OS attendance.</div>' +
      sf.notes.map(function (n) { return '<div style="color:var(--ink-3)">' + esc(n) + '</div>'; }).join('') + '</div>';
    V.innerHTML = (sup ? '<div style="margin-bottom:14px">' + btn('fl-st-add', 'Add a station', 'p', big()) + '</div>' : '') + staffCard + d.stages.map(function (g) {
      return '<div class="card" style="display:flex;flex-direction:column;gap:12px;margin-bottom:14px"><b style="font-size:18px">' + esc(word[g.stage] || g.stage) + '</b>' +
        (!g.stations.length ? '<div style="color:var(--ink-3)">No ' + esc((word[g.stage] || g.stage).toLowerCase()) + ' station is set up, so these jobs queue for the stage.</div>' + g.byStage.map(function (j, i) { return jobRow(j, i + 1); }).join('') : '') +
        g.stations.map(function (st) {
          var up = st.status === 'AVAILABLE';
          return '<div style="border:1px solid var(--line);border-radius:12px;padding:12px">' +
            '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + code(st.code) + '<span>' + esc(st.name) + '</span>' + chip(up ? 'g' : 'r', up ? 'Available' : 'Unavailable') +
            (st.capabilities.length ? '<span style="color:var(--ink-3)">Can do ' + esc(st.capabilities.join(', ')) + '</span>' : '') +
            '<span style="color:var(--ink-3)">' + (st.minPeople == null ? 'Minimum not set' : 'Needs at least ' + st.minPeople + (st.minPeople === 1 ? ' person' : ' people')) + '</span>' +
            (sup ? btn('fl-st-min-' + st.floorStationId, 'Set minimum', 'sm', ' data-min="' + esc(st.floorStationId) + '" data-code="' + esc(st.code) + '" data-cur="' + esc(st.minPeople == null ? '' : st.minPeople) + '"') : '') +
            (sup ? (up ? btn('fl-st-dn-' + st.floorStationId, 'Mark unavailable', 'sm', ' data-down="' + esc(st.floorStationId) + '" data-code="' + esc(st.code) + '"')
              : btn('fl-st-up-' + st.floorStationId, 'Mark available', 'sm', ' data-up="' + esc(st.floorStationId) + '" data-code="' + esc(st.code) + '"')) : '') + '</div>' +
            (up ? '' : '<div style="margin-top:6px">' + esc(st.reason) + '</div>') +
            (st.next ? '<div style="margin-top:6px"><b>Next:</b> ' + esc(st.next.jobNo) + '</div>' : '') +
            (st.jobs.length ? st.jobs.map(function (j) { return jobRow(j, j.position); }).join('') : '<div style="margin-top:6px;color:var(--ink-3)">Nothing queued here.</div>') + '</div>';
        }).join('') +
        (g.held.length ? '<div role="alert"><b>Held: no station can take these</b>' + g.held.map(function (j) { return jobRow(j, null); }).join('') + '</div>' : '') +
        (g.unplaced.length ? '<div><b>Not at a station yet</b>' + g.unplaced.map(function (j) { return jobRow(j, null); }).join('') + '</div>' : '') + '</div>';
    }).join('');
    var again = function () { viewStations(item, V); };
    var add = $('fl-st-add');
    if (add) add.onclick = function () {
      askForm({ title: 'Add a station', submit: 'Add', intro: 'A station works one stage. Jobs that need nothing in particular can go to any station of their stage; a job that needs something (heated, a large vessel) goes only to a station that can do it.',
        fields: [{ n: 'code', l: 'Code', req: true, help: 'Short, e.g. MIX-2' }, { n: 'name', l: 'Name' }, { n: 'stage', l: 'Stage', t: 'select', req: true, opts: [['PICK', 'Pick'], ['VERIFY', 'Verify'], ['MIX', 'Mix']] },
          { n: 'caps', l: 'What it can do (optional)', help: 'Comma separated, e.g. heated, large_vessel' },
          { n: 'minPeople', l: 'People it needs (optional)', t: 'number', help: 'At least this many people to run it. Empty: minimum not set, and no staffing warning is given for it.' }],
        onSubmit: async function (v, fail, close) {
          var caps = String(v.caps || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
          var r = await call('/v1/floor/stations', { method: 'POST', body: { code: v.code, name: v.name, stage: v.stage, capabilities: caps, minPeople: String(v.minPeople || '').trim() || null } });
          if (r.status >= 400) { fail(err(r, 'The station was not added.')); return; }
          close(); toast(data(r).station.code + ' added.', 'good'); again();
        } });
    };
    // FA-14: a station's minimum people, entered by a supervisor; empty clears it (minimum not set).
    V.querySelectorAll('[data-min]').forEach(function (b) { b.onclick = function () {
      askForm({ title: 'People ' + b.getAttribute('data-code') + ' needs', submit: 'Save',
        intro: 'The staffing card warns when the stations of a stage need more people than are eligible today. Leave it empty for minimum not set: no warning is given for this station.',
        fields: [{ n: 'minPeople', l: 'At least this many people', t: 'number', value: b.getAttribute('data-cur') || '' }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/floor/stations/' + b.getAttribute('data-min') + '/min-people', { method: 'PUT', body: { minPeople: String(v.minPeople || '').trim() || null } });
          if (r.status >= 400) { fail(err(r, 'The minimum was not saved.')); return; }
          var o = data(r);
          close(); toast(o.station.minPeople == null ? b.getAttribute('data-code') + ': minimum not set.' : b.getAttribute('data-code') + ' needs at least ' + o.station.minPeople + '.', o.staffing && o.staffing.thin ? 'bad' : 'good'); again();
        } });
    }; });
    V.querySelectorAll('[data-down]').forEach(function (b) { b.onclick = function () {
      askForm({ title: 'Take ' + b.getAttribute('data-code') + ' out', submit: 'Mark unavailable', tone: 'bad', intro: 'Its queued jobs move to another station of the same stage that can do what they need, with every step done kept. A job no station can take is held, with the reason, until one comes back.',
        fields: [{ n: 'reason', l: 'Why is it unavailable?', t: 'textarea', req: true }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/floor/stations/' + b.getAttribute('data-down') + '/unavailable', { method: 'POST', body: { reason: v.reason } });
          if (r.status >= 400) { fail(err(r, 'The station was not changed.')); return; }
          var o = data(r);
          close(); toast(o.moved.length + ' moved, ' + o.held.length + ' held.', o.held.length ? 'bad' : 'good'); again();
        } });
    }; });
    V.querySelectorAll('[data-up]').forEach(function (b) { b.onclick = function () {
      askForm({ title: b.getAttribute('data-code') + ' back in service', submit: 'Mark available', intro: 'Held jobs of this stage that it can take are queued here.',
        fields: [{ n: 'reason', l: 'Note (optional)' }],
        onSubmit: async function (v, fail, close) {
          var r = await call('/v1/floor/stations/' + b.getAttribute('data-up') + '/available', { method: 'POST', body: { reason: v.reason } });
          if (r.status >= 400) { fail(err(r, 'The station was not changed.')); return; }
          close(); toast(data(r).queued.length + ' queued at ' + b.getAttribute('data-code') + '.', 'good'); again();
        } });
    }; });
    V.querySelectorAll('[data-move]').forEach(function (b) { b.onclick = async function () {
      var id = b.getAttribute('data-move'), jobNo = b.getAttribute('data-jobno');
      var r = await call('/v1/floor/jobs/' + id + '/station');
      if (r.status >= 400) { toast(err(r, 'The stations did not load. Nothing was changed.'), 'bad'); return; }
      var o = data(r) || {}, free = (o.stations || []).filter(function (x) { return !x.cannot && (!o.station || x.floorStationId !== o.station.floorStationId); });
      var now = (o.station ? jobNo + ' is at ' + o.station.code + '.' : (o.held || jobNo + ' is not at a station.')) + (o.suggested ? ' The system\'s choice: ' + o.suggested.code + '. ' + o.suggested.why : '');
      if (!free.length) { askForm({ title: 'Move ' + jobNo, submit: 'Close', intro: now + ' No other station can take it: ' + (o.stations || []).map(function (x) { return x.cannot; }).filter(Boolean).join(' '), fields: [], onSubmit: function (v, fail, close) { close(); } }); return; }
      askForm({ title: 'Move ' + jobNo, submit: 'Move', intro: now,
        fields: [{ n: 'stationId', l: 'To station', t: 'select', req: true, opts: free.map(function (x) { return [x.floorStationId, x.code + ' (' + x.queued + ' waiting)']; }) }, { n: 'reason', l: 'Why not the system\'s choice?', t: 'textarea', req: true }],
        onSubmit: async function (v, fail, close) {
          var res2 = await call('/v1/floor/jobs/' + id + '/station', { method: 'POST', body: { stationId: v.stationId, reason: v.reason } });
          if (res2.status >= 400) { fail(err(res2, 'The job was not moved.')); return; }
          close(); toast(jobNo + ' moved to ' + data(res2).station + '.', 'good'); again();
        } });
    }; });
  }

  /* ── Scan a lot ─────────────────────────────────────────────────────────────────────── */
  /* LEFTOVER-AFTER-FINISH: the verify screen's form goes when the job moves on, so the lot's own scan
   * offers the return for every job that picked it. The server keeps every rule; this shows the cap. */
  async function leftoverCard(barcode) {
    var box = $('fl-left'); if (!box) return;
    var r = await call('/v1/floor/lots/' + encodeURIComponent(barcode) + '/leftover');
    if (r.status >= 400 || !$('fl-left')) return;
    var o = data(r), jobs = o.jobs || [], stageWord = { VERIFY: 'at Verify', MIX: 'at Mix', DONE: 'finished' };
    var rp = o.returnedFromJobId && !can('inventory:lot_split:write') ? btn('fl-left-rp', 'Reprint lot label', '', big()) : '';
    if (!jobs.length && !rp) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="card" style="display:flex;flex-direction:column;gap:10px">' + (jobs.length ? '<b>Leftover back to stock</b>' +
      '<div style="color:var(--ink-3)">' + (o.returnableMg > 0 ? 'At most ' + esc(W.formatWeight(o.returnableMg)) + ' can come back from this lot.' : 'Nothing on this lot can come back: what it holds is still to be issued.') + '</div>' +
      jobs.map(function (j, i) {
        return '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + code(j.jobNo) + '<span>' + esc(stageWord[j.stage] || j.stage) + '</span>' +
          (j.pickedByYou ? '<span style="color:var(--ink-3)">You picked this job, so someone else takes the leftover back.</span>'
            : o.returnableMg > 0 ? btn('fl-left-' + i, 'Return leftover', '', big(' data-left="' + i + '"')) : '') + '</div>';
      }).join('') : '') + rp + '</div>';
    box.querySelectorAll('[data-left]').forEach(function (b) { b.onclick = function () { returnFromScan(barcode, jobs[+b.getAttribute('data-left')], o.returnableMg); }; });
    var lp = $('fl-left-rp'); if (lp) lp.onclick = function () { reprintLot(barcode, o.returnedFromJobId); };
  }
  function returnFromScan(barcode, job, capMg) {
    askForm({ title: 'Return leftover from ' + job.jobNo, submit: 'Return and print', intro: 'The leftover goes back as a new lot with its own code and label. It keeps this lot\'s number, QC release and expiry. At most ' + W.formatWeight(capMg) + '.',
      fields: [{ n: 'qty', l: 'Leftover weight (g)', req: true, help: 'Weigh it. Up to the mg, e.g. 874.5' }, { n: 'bin', l: 'Scan the bin it goes back to', req: true }],
      onSubmit: async function (v, fail, close) {
        var mg = W.parseToMg(v.qty, 'g');
        if (mg === null || mg <= 0) { fail('Type the leftover weight in grams, e.g. 874.5.'); return; }
        var res = await call('/v1/floor/jobs/' + job.floorJobId + '/leftover', { method: 'POST', body: { lot: barcode, qtyMg: mg, bin: v.bin } });
        if (res.status >= 400) { fail(err(res, 'The leftover was not returned.')); return; }
        var d = data(res);
        close(); toast('Back to stock: ' + d.child.barcode + ' (' + W.formatWeight(d.child.qtyMg) + ') in ' + d.child.bin + '.', 'good');
        printLotLabel(d.label); $('fl-sc').requestSubmit();
      } });
  }
  function viewScan(item, V) {
    V.innerHTML = '<form id="fl-sc" class="card" style="display:flex;gap:10px;flex-wrap:wrap;max-width:880px"><label style="flex:1;min-width:220px">Scan or type a lot label<input id="fl-sci" data-scan class="fld" placeholder="L-…" autocomplete="off" style="min-height:52px;font-size:18px"></label>' + btn('fl-scgo', 'Look up', 'p', big(' type="submit"')) + '</form><div id="fl-sco" style="max-width:880px;margin-top:14px"></div>';
    $('fl-sci').focus();
    $('fl-sc').onsubmit = async function (e) {
      e.preventDefault();
      var r = await call('/v1/floor/scan?code=' + encodeURIComponent($('fl-sci').value.trim()));
      if (r.status >= 400) { $('fl-sco').innerHTML = errBox(err(r, 'That label is not known.')); return; }
      var x = data(r);
      var row = function (k, v) { return '<div style="display:flex;flex-wrap:wrap;gap:4px 14px;padding:6px 0;border-bottom:1px solid var(--line)"><b style="min-width:110px">' + k + '</b><span style="flex:1;min-width:0;overflow-wrap:anywhere">' + v + '</span></div>'; };
      // FLOOR-5: a table here clipped long values at 375 px, hazard line included: stacked rows wrap instead.
      $('fl-sco').innerHTML = '<div class="card">' + row('Floor code', code(x.floorCode || 'No code yet')) + row('Colour', swatch(x) || '—') +
        (x.materialName ? row('Material', esc(x.materialName) + ' (' + esc(self.RacCode ? self.RacCode.line(x.materialCode, null) : x.materialCode) + ')') : '') +
        row('Bin', esc(x.bin || '—')) + row('Lot', esc(x.lot || '—')) + row('Left', esc(x.quantityLeftMg != null ? W.formatWeight(x.quantityLeftMg) : x.quantityLeft || '—')) +
        row('Expiry', esc(x.expiry || 'Not on file')) +
        // C25e: the supplier's certificate of analysis, as captured at goods receipt (a reference, not a verdict).
        row('Supplier lot', esc(x.supplierLot || (x.supplierLotAbsentReason ? 'None at receipt: ' + x.supplierLotAbsentReason : 'Not recorded at receipt'))) + row('Supplier CoA', esc(x.supplierCoa || (x.supplierCoaAbsentReason ? 'None at receipt: ' + x.supplierCoaAbsentReason : 'None recorded at receipt'))) + row('GRN', esc(x.grn || '—')) + row('Status', chip(x.pickable ? 'g' : 'r', (function (v) { v = String(v || '').replace(/_/g, ' ').toLowerCase(); return v ? v.charAt(0).toUpperCase() + v.slice(1) : (x.pickable ? 'Pickable' : 'Not pickable'); })(x.status))) +
        (x.holdReason ? row('Hold', esc(x.holdReason)) : '') +
        // FLOOR-QC-IN-1-LEGACY: released by QC before the sample rule. The date and releaser are from the release record; none on file says so.
        (x.legacyRelease ? row('QC', chip('a', x.legacyRelease.label) + ' ' + esc((x.legacyRelease.releasedAt ? 'on ' + String(x.legacyRelease.releasedAt).slice(0, 10) : 'release date not on file') + ' · ' + (x.legacyRelease.releasedByName || x.legacyRelease.releasedBy ? 'by ' + (x.legacyRelease.releasedByName || x.legacyRelease.releasedBy) : 'releaser not on file'))) : '') +
        (x.status === 'QUARANTINE' ? row('QC', 'Waiting for incoming QC. Not pickable until QC releases it.') : '') + row('Hazard', esc(x.hazard)) +
        (x.splitFrom ? row(x.splitKind === 'RETURN' ? 'Returned from' : 'Split from', code(x.splitFrom)) : '') +
        // FLOOR-1 (R8): split this lot across two bins; a child lot's own label reprints with a reason.
        (can('inventory:lot_split:write') ? '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' + btn('fl-split', 'Split this lot', '', big()) +
          (x.splitFrom ? btn('fl-lotrp', 'Reprint lot label', '', big()) : '') + '</div>' : '') + '</div><div id="fl-left" style="margin-top:14px"></div><div id="fl-geno" style="margin-top:14px"></div>';
      var sp = $('fl-split'); if (sp) sp.onclick = function () { splitLot(x.barcode, function () { $('fl-sc').requestSubmit(); }); };
      var rp = $('fl-lotrp'); if (rp) rp.onclick = function () { reprintLot(x.barcode, null); };
      var g = await call('/v1/floor/lots/' + encodeURIComponent(x.barcode) + '/genealogy');
      if (g.status < 400 && $('fl-geno')) $('fl-geno').innerHTML = genealogyHtml(data(g));
      if (can('production:floor_verify:write')) leftoverCard(x.barcode);
    };
  }

  /* ── Floor colours ──────────────────────────────────────────────────────────────────── */
  async function viewColours(item, V) {
    var res = await call('/v1/floor/families');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The colour table is not available.')); return; }
    var rows = data(res) || [], canEdit = can('masterdata:floor_family:write');
    V.innerHTML = '<div style="display:flex;flex-direction:column;gap:14px;max-width:880px"><div class="card">Each ingredient family has one colour. A code is the colour and a random number inside the family, and every label prints the colour name and its initial too. A colour cannot change once codes are printed under it.</div>' +
      '<div class="card"><table class="tbl" style="width:100%"><thead><tr><th>Family</th><th>Colour</th><th>Codes</th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (f) { return '<tr><td>' + esc(f.familyName) + ' <span style="color:var(--ink-3)">' + esc(f.familyCode) + '</span></td><td>' + swatch(f) + '</td><td>' + esc(f.codes) + '</td></tr>'; }).join('') : '<tr><td colspan="3">No families yet.</td></tr>') + '</tbody></table></div>' +
      (canEdit ? '<form id="fl-fam" class="card form" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;align-items:end">' +
        '<label>Family code<input id="fl-fc" class="fld" placeholder="citrus"></label><label>Family name<input id="fl-fn" class="fld" placeholder="Citrus"></label>' +
        '<label>Colour name<input id="fl-cn" class="fld" placeholder="Yellow"></label><label>Colour<input id="fl-ch" class="fld" type="color" value="#E8C547"></label>' +
        btn('fl-fsave', 'Save family', 'p', ' type="submit"') + '<div id="fl-ferr" role="alert" style="color:var(--red);grid-column:1/-1"></div></form>' : '') + '</div>';
    var f = $('fl-fam');
    if (f) f.onsubmit = async function (e) {
      e.preventDefault();
      var r = await call('/v1/floor/families/' + encodeURIComponent($('fl-fc').value.trim()), { method: 'PUT', body: { familyName: $('fl-fn').value.trim(), colourName: $('fl-cn').value.trim(), colourHex: $('fl-ch').value } });
      if (r.status >= 400) { $('fl-ferr').textContent = err(r, 'The family was not saved.'); return; }
      toast('Saved', 'good'); loadView();
    };
  }

  /* ── Rules (12.0) ───────────────────────────────────────────────────────────────────── */
  var OPS = [['eq', '='], ['neq', '≠'], ['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['in', 'is one of'], ['exists', 'is set']];
  var SCOPES = [['record', 'One record'], ['vendor', 'Vendor'], ['material_family', 'Material family'], ['global', 'General']];
  function parseVal(t) { var s = String(t == null ? '' : t).trim(); if (s === '') return ''; try { return JSON.parse(s); } catch (e) { return s; } }
  function showVal(v) { return typeof v === 'string' ? v : JSON.stringify(v); }
  // WALK2-RP-17: the Rules list read 'otherwise {"mode":"alternate"}'. Words for reading; the editor's
  // inputs keep the exact value (showVal) because that is what is published.
  function sayVal(v) {
    if (v === null || v === undefined) return 'nothing';
    if (typeof v !== 'object') return String(v);
    if (Array.isArray(v)) return v.map(sayVal).join(', ');
    return Object.keys(v).map(function (k) { return k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase() + ': ' + sayVal(v[k]); }).join(', ');
  }
  async function viewRules(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var res = await call('/v1/policies');
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'The rules are not available.')); return; }
    var list = data(res) || [];
    V.innerHTML = '<div style="display:flex;flex-direction:column;gap:14px;max-width:1000px"><div class="card">Each policy is a list of rules: IF the conditions hold THEN this value, ELSE IF the next rule…, OTHERWISE the default. A rule for one record beats a vendor rule, which beats a material-family rule, which beats a general rule. With no match and no default the system holds and asks.</div>' +
      list.map(function (p) { return '<div class="card" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:220px"><b>' + esc(p.title) + '</b> <span style="font-family:var(--font-mono);color:var(--ink-3)">' + esc(p.key) + '</span><div style="color:var(--ink-3)">' + esc(p.description || '') + '</div><div>v' + esc(p.version) + ' · ' + (function (n) { return n + (n === 1 ? ' rule' : ' rules'); })((p.body.rules || []).length) + ' · ' + (p.body.hasDefault ? 'otherwise ' + esc(sayVal(p.body.defaultValue)) : chip('a', 'no default: holds')) + (p.activeOverrides ? ' · ' + p.activeOverrides + (Number(p.activeOverrides) === 1 ? ' override' : ' overrides') : '') + '</div></div>' + btn('fl-pol-' + p.key.replace(/\W/g, '_'), 'Open', '', ' data-pol="' + esc(p.key) + '"') + '</div>'; }).join('') + '</div>';
    V.querySelectorAll('[data-pol]').forEach(function (b) { b.onclick = function () { ruleEditor(V, b.getAttribute('data-pol')); }; });
  }
  async function ruleEditor(V, key) {
    var res = await call('/v1/policies/' + encodeURIComponent(key));
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'This policy cannot be opened.')); return; }
    var h = data(res), cur = (h.versions[0] || {}).body || { rules: [], hasDefault: false };
    var draft = JSON.parse(JSON.stringify(cur));
    var canWrite = can('platform:policy:write'), canOverride = can('platform:policy_override:write');
    function condHtml(ri, ci, c) {
      return '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center"><input class="fld" data-f="field" data-r="' + ri + '" data-c="' + ci + '" value="' + esc(c.field) + '" placeholder="field (vendor, days_late…)" style="max-width:200px">' +
        '<select class="fld" data-f="op" data-r="' + ri + '" data-c="' + ci + '" style="max-width:140px">' + OPS.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === c.op ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
        '<input class="fld" data-f="value" data-r="' + ri + '" data-c="' + ci + '" value="' + esc(c.value === undefined ? '' : showVal(c.value)) + '" placeholder="value" style="max-width:200px">' +
        btn('fl-dc-' + ri + '-' + ci, 'Remove', 'sm', ' data-delc="' + ri + ':' + ci + '"') + '</div>';
    }
    function render() {
      V.innerHTML = '<div style="display:flex;flex-direction:column;gap:14px;max-width:1000px">' +
        '<div class="card" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + btn('fl-back', '← All rules', 'sm') + '<b>' + esc(h.title || key) + '</b><span>in force: v' + esc((h.versions[0] || {}).version) + '</span></div>' +
        draft.rules.map(function (r, ri) {
          return '<div class="card" style="display:flex;flex-direction:column;gap:8px"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>' + (ri === 0 ? 'IF' : 'ELSE IF') + '</b> Rule ' + (ri + 1) +
            '<select class="fld" data-f="scope" data-r="' + ri + '" style="max-width:180px">' + SCOPES.map(function (s) { return '<option value="' + s[0] + '"' + (s[0] === r.scope ? ' selected' : '') + '>' + s[1] + '</option>'; }).join('') + '</select>' +
            '<input class="fld" data-f="label" data-r="' + ri + '" value="' + esc(r.label || '') + '" placeholder="label (optional)" style="max-width:220px">' + btn('fl-dr-' + ri, 'Remove rule', 'sm', ' data-delr="' + ri + '"') + '</div>' +
            (r.when.length ? r.when.map(function (c, ci) { return condHtml(ri, ci, c); }).join('<div>AND</div>') : '<div style="color:var(--ink-3)">Always (no condition)</div>') +
            btn('fl-ac-' + ri, '+ Condition', 'sm', ' data-addc="' + ri + '"') +
            '<label><b>THEN</b> <input class="fld" data-f="then" data-r="' + ri + '" value="' + esc(showVal(r.then === undefined ? '' : r.then)) + '" placeholder=\'e.g. {"shortPct":10}\'></label></div>';
        }).join('') +
        '<div class="card" style="display:flex;flex-direction:column;gap:8px">' + btn('fl-ar', '+ Rule', 'sm') +
        '<label><input type="checkbox" id="fl-hd"' + (draft.hasDefault ? ' checked' : '') + '> <b>OTHERWISE</b> use</label><input id="fl-dv" class="fld" value="' + esc(draft.hasDefault ? showVal(draft.defaultValue) : '') + '" placeholder="leave unticked to hold and ask"></div>' +
        '<div class="card" style="display:flex;flex-direction:column;gap:8px"><b>Test a sample case</b><textarea id="fl-ctx" class="fld" rows="2" placeholder=\'{"vendor":"Givaudan","material_family":"naturals"}\'></textarea>' + btn('fl-test', 'Test this draft', '') + '<div id="fl-tout" role="status"></div></div>' +
        (canWrite ? '<div class="card" style="display:flex;flex-direction:column;gap:8px"><label>Why are the rules changing?<input id="fl-why" class="fld"></label>' + btn('fl-pub', 'Publish as v' + ((h.versions[0] || {}).version + 1), 'p') + '<div id="fl-perr" role="alert" style="color:var(--red)"></div></div>' : '') +
        (canOverride ? '<form id="fl-ov" class="card" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;align-items:end"><b style="grid-column:1/-1">Override on one record (admin or owner, with a reason)</b>' +
          '<label>Record type<input id="fl-ovt" class="fld" placeholder="po, floor_job"></label><label>Record<input id="fl-ovi" class="fld" placeholder="PO-123"></label><label>Value<input id="fl-ovv" class="fld"></label><label>Reason<input id="fl-ovr" class="fld"></label>' +
          btn('fl-ovgo', 'Override', '', ' type="submit"') + '<div id="fl-overr" role="alert" style="color:var(--red);grid-column:1/-1"></div></form>' : '') +
        '<div class="card"><b>Versions</b>' + h.versions.map(function (v) { return '<div>v' + esc(v.version) + ' · ' + esc(localTime(v.createdDt)) + ' · ' + esc(v.createdByName || 'Someone no longer on file') + ' · ' + esc(v.reason) + '</div>'; }).join('') +
        '<b style="display:block;margin-top:8px">Overrides</b>' + (h.overrides.length ? h.overrides.map(function (o) { return '<div>' + chip(o.revokedDt ? 'n' : 'a', o.revokedDt ? 'Revoked' : 'OVERRIDDEN') + ' ' + esc(o.recordType) + ' ' + esc(o.recordId) + ' → ' + esc(showVal(o.value)) + ' · ' + esc(o.reason) + (!o.revokedDt && canOverride ? ' ' + btn('fl-rv-' + o.overrideId, 'Withdraw', 'sm', ' data-rev="' + esc(o.overrideId) + '"') : '') + '</div>'; }).join('') : '<div>None.</div>') +
        '<b style="display:block;margin-top:8px">Recent decisions</b>' + (h.decisions.length ? h.decisions.map(function (d) { return '<div>v' + esc(d.version) + ' · ' + esc(d.recordType || '') + ' ' + esc(d.recordId || '') + ' · ' + esc(d.explain) + '</div>'; }).join('') : '<div>None yet.</div>') + '</div></div>';
      bind();
    }
    function collect() {
      V.querySelectorAll('[data-f]').forEach(function (el) {
        var r = draft.rules[+el.getAttribute('data-r')], f = el.getAttribute('data-f'), ci = el.getAttribute('data-c');
        if (!r) return;
        if (ci !== null) { var c = r.when[+ci]; c[f] = f === 'value' ? parseVal(el.value) : el.value; if (c.op === 'in' && typeof c.value === 'string') c.value = c.value.split(',').map(function (s) { return s.trim(); }); if (c.op === 'exists') delete c.value; }
        else if (f === 'then') r.then = parseVal(el.value);
        else if (f === 'label') { if (el.value.trim()) r.label = el.value.trim(); else delete r.label; }
        else r[f] = el.value;
      });
      draft.hasDefault = $('fl-hd').checked;
      if (draft.hasDefault) draft.defaultValue = parseVal($('fl-dv').value); else delete draft.defaultValue;
    }
    function bind() {
      $('fl-back').onclick = function () { viewRules(null, V); };
      $('fl-ar').onclick = function () { collect(); draft.rules.push({ id: 'r' + Date.now().toString(36), scope: 'global', when: [], then: '' }); render(); };
      V.querySelectorAll('[data-addc]').forEach(function (b) { b.onclick = function () { collect(); draft.rules[+b.getAttribute('data-addc')].when.push({ field: '', op: 'eq', value: '' }); render(); }; });
      V.querySelectorAll('[data-delc]').forEach(function (b) { b.onclick = function () { collect(); var p = b.getAttribute('data-delc').split(':'); draft.rules[+p[0]].when.splice(+p[1], 1); render(); }; });
      V.querySelectorAll('[data-delr]').forEach(function (b) { b.onclick = function () { collect(); draft.rules.splice(+b.getAttribute('data-delr'), 1); render(); }; });
      $('fl-test').onclick = async function () {
        collect();
        var ctx; try { ctx = $('fl-ctx').value.trim() ? JSON.parse($('fl-ctx').value) : {}; } catch (e) { $('fl-tout').textContent = 'The sample case must be JSON, e.g. {"vendor":"X"}.'; return; }
        var r = await call('/v1/policies/' + encodeURIComponent(key) + '/test', { method: 'POST', body: { body: draft, ctx: ctx } });
        if (r.status >= 400) { $('fl-tout').textContent = err(r, 'The test did not run.'); return; }
        var t = data(r);
        $('fl-tout').innerHTML = !t.valid ? '<span style="color:var(--red)">' + esc(t.problems.join(' ')) + '</span>' : t.resolved ? chip('g', 'Result: ' + showVal(t.value)) + ' ' + esc(t.explain) : chip('a', 'HOLD') + ' ' + esc(t.explain);
      };
      var pub = $('fl-pub');
      if (pub) pub.onclick = async function () {
        collect();
        var r = await call('/v1/policies/' + encodeURIComponent(key) + '/versions', { method: 'POST', body: { body: draft, reason: $('fl-why').value } });
        if (r.status >= 400) { $('fl-perr').textContent = err(r, 'Not published.'); return; }
        toast('Published v' + data(r).version, 'good'); ruleEditor(V, key);
      };
      var ov = $('fl-ov');
      if (ov) ov.onsubmit = async function (e) {
        e.preventDefault();
        var r = await call('/v1/policies/' + encodeURIComponent(key) + '/overrides', { method: 'POST', body: { recordType: $('fl-ovt').value.trim(), recordId: $('fl-ovi').value.trim(), value: parseVal($('fl-ovv').value), reason: $('fl-ovr').value } });
        if (r.status >= 400) { $('fl-overr').textContent = err(r, 'Not overridden.'); return; }
        toast('OVERRIDDEN', 'good'); ruleEditor(V, key);
      };
      V.querySelectorAll('[data-rev]').forEach(function (b) { b.onclick = function () {
        askForm({ title: 'Withdraw override', submit: 'Withdraw', fields: [{ n: 'reason', l: 'Why withdraw it?', req: true }],
          onSubmit: async function (v, fail, close) {
            var r = await call('/v1/policy-overrides/' + b.getAttribute('data-rev') + '/revoke', { method: 'POST', body: { reason: v.reason } });
            if (r.status >= 400) { fail(err(r, 'Not revoked.')); return; }
            close(); ruleEditor(V, key);
          } });
      }; });
    }
    render();
  }

  /* ── FLOOR-KIOSK: the QC rack, as a kiosk step ───────────────────────────────────────────
   * After QC 1 approves a batch it goes on the QC 1 rack by scan. The put is the server's own
   * (POST /v1/floor/qc1/rack: it checks the batch is approved at QC 1 and that the rack is on file, and it
   * asks a reason for a typed rack): nothing about it is changed. This is the same put the Batch QC card
   * makes, drawn as two steps: scan the batch, scan the rack. It is offered only to the roles that already
   * hold the put (QC, super admin); a role without it is told so in words and nothing is sent. */
  async function viewRack(item, V) {
    var K = window.RaKiosk, st = { step: 'batch', batch: '', loc: '', why: '', askWhy: false, msg: '' }, onRack = [];
    var may = can('quality:qc_inspections:write');
    async function load() {
      if (!can('production:maceration:read')) return;
      var lr = await call('/v1/floor/qc1/rack'); if (lr.status < 400) onRack = (data(lr) || {}).items || [];
    }
    function draw() {
      var s = st.step, body, errLine = '<div id="fl-err" class="kx-err" role="alert">' + esc(K.tr(st.msg || '')) + '</div>';
      if (!may) body = '';
      else if (s === 'batch') body = '<form id="fl-rk"><input id="fl-rk-batch" data-scan class="fld kx-in" autocomplete="off" placeholder="B-2612-0001" aria-label="' + esc(K.t('scanBatch')) + '">' +
        errLine + '<button type="submit" id="fl-rk-go" class="kx-go">' + esc(K.t('next')) + '</button></form>';
      else body = '<div class="kx-fact" id="fl-rk-b">' + esc(st.batch) + '</div><form id="fl-rk"><input id="fl-rk-loc" data-scan class="fld kx-in" autocomplete="off" placeholder="R3" aria-label="' + esc(K.t('scanRack')) + '">' +
        '<label id="fl-rk-why-l"' + (st.askWhy ? '' : ' hidden') + '><span class="kx-sub" style="display:block;margin-bottom:8px">' + esc(K.t('whyTyped')) + '</span><input id="fl-rk-why" class="fld kx-in" style="font-family:var(--kx-font)!important;font-size:24px!important" autocomplete="off"></label>' +
        errLine + '<button type="submit" id="fl-rk-put" class="kx-go ok">' + esc(K.t('rackPut')) + '</button></form>';
      K.frame(V, { room: 'qc', photo: s === 'batch', count: '', dots: may ? { n: 2, at: s === 'batch' ? 0 : 1 } : null, say: !may ? K.t('room_qc') : s === 'batch' ? K.t('scanBatch') : K.t('scanRack'), sub: may ? '' : K.t('hRackRole'),
        help: K.t('hRack'), redraw: draw, body: body, back: s === 'batch' ? null : function () { st.step = 'batch'; st.msg = ''; st.askWhy = false; draw(); },
        more: onRack.length ? '<div class="card" id="fl-rk-list">' + onRack.map(function (x) {
          return '<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line)">' + code(x.batchNumber || '') + '<span style="font-size:18px">' + esc(K.t('rackNow', { x: x.location })) + ' · ' + esc(localTime(x.putAt)) + '</span></div>';
        }).join('') + '</div>' : '' });
      var f = $('fl-rk'); if (!f) return;
      if (s === 'batch') { $('fl-rk-batch').value = st.batch; $('fl-rk-batch').focus(); }
      else { $('fl-rk-loc').value = st.loc; $('fl-rk-why').value = st.why; (st.askWhy ? $('fl-rk-why') : $('fl-rk-loc')).focus(); }
      f.onsubmit = async function (e) {
        e.preventDefault();
        if (st.step === 'batch') {
          st.batch = $('fl-rk-batch').value.trim(); st.msg = '';
          if (!st.batch) { $('fl-rk-batch').focus(); return; }
          if (window.RaSound) window.RaSound.play('toggle');
          st.step = 'rack'; st.loc = ''; st.why = ''; st.askWhy = false; draw(); return;
        }
        var inp = $('fl-rk-loc'), source = inp.getAttribute('data-scan-source') || 'typed';
        st.loc = inp.value.trim(); st.why = $('fl-rk-why').value.trim(); st.msg = '';
        if (!st.loc) { inp.focus(); return; }
        // A typed rack opens its reason field once, and waits for it (the server asks for the reason too).
        if (source === 'typed' && !st.askWhy) { st.askWhy = true; st.msg = 'A typed code needs a reason.'; draw(); return; }
        $('fl-rk-put').disabled = true;
        var r = await call('/v1/floor/qc1/rack', { method: 'POST', body: { batch: st.batch, location: st.loc, source: source, reason: st.why } });
        if (r.status >= 400) { st.msg = err(r, 'The batch was not put on the rack.'); K.badSound(); draw(); return; }
        var x = data(r);
        (async function () { if (window.RA && window.RA.printJobs) await window.RA.printJobs([x.label]); })();
        K.good(V, async function () { toast(x.batchNumber + ' on rack ' + x.location + '.', 'good'); st = { step: 'batch', batch: '', loc: '', why: '', askWhy: false, msg: '' }; await load(); draw(); }, K.t('rackDone'));
      };
    }
    V.innerHTML = '<div class="loading">Loading…</div>';
    await load(); draw();
  }

  window.RA.registerViews({
    __floorrack__: viewRack, __floorqueue__: viewQueue, __floorstations__: viewStations, __floorpick__: viewPick, __floorverify__: viewVerify, __floormix__: viewMix, __floorblend__: viewBlend, __floorowed__: viewOwed, __floorhandover__: viewHandover,
    __floorscan__: viewScan, __rules__: viewRules, __floorcolours__: viewColours, __floortemps__: viewTemps
  });
})();
