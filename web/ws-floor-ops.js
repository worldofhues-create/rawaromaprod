/* RAW AROMA — ws-floor-ops module (lane pf-c, production-floor plan P3 + P4, sections 2, 6, 8, 9,
 * 12.4-12.6). Screens:
 *
 *   Devices          Admin: add a printer / TV / kiosk / scale for ONE station; a 6-digit code and
 *                    QR (10 minutes); new code; revoke; online/offline; station alerts.
 *   Print queue      a station's labels: printed / queued / failed / parked; print in the browser
 *                    (the fallback, same template); reprint only with a reason (REPRINT); retry.
 *   Maceration       timers ("Day 23 of 45"), freeze step, extend, admin-only early release; the
 *                    per-formula setting (required, min/max days, freeze).
 *   Packing station  QC-approved lots -> units (weight from the scale or typed, within tolerance,
 *                    sealed) -> cartons (scan units; wrong order/lot refused) -> carton weight ->
 *                    finish (carton i of N labels + packing list).
 *   Logistics        scan every carton -> documents -> courier + AWB (scan or type) -> handover;
 *                    exceptions (no-show, damaged, address mismatch).
 *   Couriers         connectors: off/test/live, one-click Connect (credentials sealed, never shown).
 *   Floor board      the TV board: queue, maceration timers, QC backlog, alerts. #floorboard=tv
 *                    opens it full screen.
 *
 * Kiosk lock: a tablet paired at /pair.html as a kiosk keeps {station, screen} in this browser;
 * once someone signs in, the console shows ONLY that station's screen (no rail, no way out short of
 * an admin unpairing it), and every completion is blocked while the network is down.
 *
 * Plain classic script after shell.js (tunnel, escHtml, toast, can, st, session, ROLES, navTo,
 * loadView). Weights are integer mg on the wire; display is lane A's web/weight.js (RaWeight).
 * Labels render with web/label-render.js (RaLabel). Nothing here decides a permission.
 */
'use strict';
(function () {
  var FV = {};
  var W = window.RaWeight || {
    // Only if lane A's web/weight.js failed to load: same interface, plain grams.
    formatWeight: function (mg) { return (Math.round(Number(mg) / 10) / 100) + ' g'; },
    parseToMg: function (t, unit) { var n = Number(String(t).trim()); if (!isFinite(n) || n < 0) return null; var f = { mg: 1, g: 1000, kg: 1000000 }[unit || 'g']; var v = Math.round(n * f); return Math.abs(v - n * f) < 1e-6 ? v : null; }
  };
  // DV-3: one sentence for a lost connection, naming what to do (docs/floor-handbook/no-internet.md).
  var NET_DOWN = 'No connection to the factory server. Stop at the next safe point (Floor handbook: No internet).';
  function err(res, fallback) { return (res && res.json && res.json.error && res.json.error.message) || fallback; }
  function data(res) { return res && res.json && res.json.data; }
  function chip(tone, text) { return '<span class="chip ' + tone + '"><i class="dot"></i>' + escHtml(text) + '</span>'; }
  function btn(id, label, cls, attrs) { return '<button ' + (/\btype=/.test(attrs || '') ? '' : 'type="button" ') + (id ? 'id="' + id + '" ' : '') + 'class="btn ' + (cls || 'sm') + '"' + (attrs || '') + '>' + label + '</button>'; }
  function fld(id, label, attrs) { return '<label style="display:flex;flex-direction:column;gap:5px;min-width:0"><span class="t-cap">' + escHtml(label) + '</span><input id="' + id + '" class="fld" ' + (attrs || '') + '></label>'; }
  function sel(id, label, opts, cur) { return '<label style="display:flex;flex-direction:column;gap:5px"><span class="t-cap">' + escHtml(label) + '</span><select id="' + id + '" class="fld">' + opts.map(function (o) { return '<option value="' + escHtml(o[0]) + '"' + (o[0] === cur ? ' selected' : '') + '>' + escHtml(o[1]) + '</option>'; }).join('') + '</select></label>'; }
  function card(title, sub, body) { return '<div class="card"><div class="card-hd"><h2>' + escHtml(title) + '</h2>' + (sub ? '<span class="n">' + escHtml(sub) + '</span>' : '') + '</div><div class="card-bd">' + body + '</div></div>'; }
  function grid(cells) { return '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;align-items:end">' + cells.join('') + '</div>'; }
  function table(head, rows) {
    return '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' + head.map(function (h) { return '<th>' + escHtml(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      (rows.length ? rows.join('') : '<tr><td colspan="' + head.length + '" style="color:var(--ink-3)">Nothing here yet.</td></tr>') + '</tbody></table></div>';
  }
  function val(id) { var e = document.getElementById(id); return e ? String(e.value || '').trim() : ''; }
  function on(id, ev, fn) { var e = document.getElementById(id); if (e) e.addEventListener(ev, fn); }
  // WALK2-RP-6: the server sends UTC ISO times; slicing the string printed the UTC clock, 5h30 behind
  // the floor's. Local time, same YYYY-MM-DD HH:mm shape.
  function localTime(v) { var d = new Date(v); if (!v || isNaN(d)) return v ? String(v) : ''; var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); }
  function when(v) { return localTime(v); }
  async function call(path, method, body) {
    // DV-3: onLine alone missed an ISP drop on a live Wi-Fi; RA_REACH is the server itself (shell.js reach).
    if (method && method !== 'GET' && (!navigator.onLine || window.RA_REACH === false)) { toast(NET_DOWN + ' Nothing was saved.', 'bad'); return null; }
    var res;
    try { res = await tunnel(path, method ? { method: method, body: body || {} } : undefined); } catch (e) { toast(NET_DOWN + ' Nothing was saved.', 'bad'); return null; }
    if (res.status >= 400) { toast(err(res, 'That did not work (' + res.status + ').'), 'bad'); return null; }
    return data(res);
  }
  /** In-page questions (the house rule: never the browser's prompt/confirm). */
  function ask(title, intro, fields, submit) {
    return new Promise(function (resolve) {
      var done = false;
      var m = askForm({ title: title, intro: intro, fields: fields, submit: submit, onSubmit: function (vals, fail, close) { done = true; close(); resolve(vals); } });
      var obs = new MutationObserver(function () { if (!m.scrim.parentNode) { obs.disconnect(); if (!done) resolve(null); } });
      obs.observe(document.body, { childList: true });
    });
  }
  function sure(message, label) { return new Promise(function (resolve) { raConfirm(message, function () { resolve(true); }, { confirmLabel: label || 'Confirm' }); setTimeout(function () { var x = document.getElementById('ra-confirm'); if (x) { var no = x.querySelector('[data-confirm-no]'), xx = x.parentNode.querySelector('[data-sheet-x]'); [no, xx].forEach(function (b) { if (b) b.addEventListener('click', function () { resolve(false); }); }); } }, 0); }); }
  function stationKey(kind) { return 'ra.floor.station.' + kind; }
  function station(kind, dflt) {
    var k = kiosk(); if (k && k.station) return k.station;
    try { return localStorage.getItem(stationKey(kind)) || dflt; } catch (e) { return dflt; }
  }
  function setStation(kind, v) { try { localStorage.setItem(stationKey(kind), v); } catch (e) { /* private mode: not remembered */ } }

  /* ── printing: the browser fallback renders the job's own template ─────────────────────── */
  function printTemplate(title, template) {
    if (!window.RaLabel) { toast('The label renderer did not load. Reload the page.', 'bad'); return false; }
    var html = RaLabel.render(template, 'html').body;
    var w = window.open('', '_blank', 'width=700,height=800');
    if (!w) { toast('Allow pop-ups to print in the browser.', 'bad'); return false; }
    w.document.write('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui-contract/fonts/type.css"><title>' + escHtml(title) + '</title><style>@page{size:' + template.w + 'mm ' + template.h + 'mm;margin:0}body{margin:0}</style>' + html);
    w.document.close();
    // Printed from here, not by a script inside the pop-up (a strict CSP would block that).
    setTimeout(function () { try { w.focus(); w.print(); } catch (e) { /* the person can print from the window */ } }, 250);
    return true;
  }
  /** Opens the browser print of one job; false when the window could not open (pop-ups blocked). */
  function browserPrint(job) {
    return printTemplate(job.labelKind + ' ' + (job.subjectRef || ''), job.template);
  }
  function codeOnLabel(job) { return (job.template && job.template.src && job.template.src.code) || job.subjectRef; }
  /** After an action queued labels: print the browser ones now, say where the rest went.
   *  C31 (a): the print dialog opening is not the label coming out. One question for the whole action
   *  ("Did these labels print?"); until the person says yes, each stays on Labels owed with its code to
   *  write by hand. The confirm route is open to the floor roles that print and hold no Print queue rights. */
  async function handleJobs(jobs) {
    var opened = [];
    for (var i = 0; i < jobs.length; i++) {
      var j = jobs[i]; if (!j) continue;
      if (j.status === 'browser' && browserPrint(j)) opened.push(j);
    }
    var sent = jobs.filter(function (j) { return j && j.status === 'queued'; }).length;
    if (sent) toast(sent + (sent === 1 ? ' label' : ' labels') + ' sent to the station printer.', 'good');
    if (!opened.length) return;
    var codes = opened.map(codeOnLabel).join(', ');
    var v = await ask(opened.length === 1 ? 'Did the label ' + codes + ' print?' : 'Did these ' + opened.length + ' labels print?',
      (opened.length === 1 ? '' : codes + '. ') + 'If not, write the code on the container by hand now. It stays on Labels owed until a reprint comes out.', [], 'Yes, it printed');
    if (!v) { toast(opened.length + (opened.length === 1 ? ' label is' : ' labels are') + ' on Labels owed.', 'warn'); return; }
    // One confirm per label kind and code: a confirm answers for every job of that label (dispatch documents share one code).
    var seen = {};
    for (var k = 0; k < opened.length; k++) {
      var key = opened[k].labelKind + '|' + String(codeOnLabel(opened[k])).toUpperCase(); if (seen[key]) continue; seen[key] = 1;
      await call('/v1/floor/labels-owed/confirm', 'POST', { labelKind: opened[k].labelKind, code: codeOnLabel(opened[k]) });
    }
  }

  /* ── navigation ──────────────────────────────────────────────────────────────────────────── */
  var NAV = {
    devices: ['devices', 'Devices', 'panel', '__devices__'],
    printq: ['printq', 'Print queue', 'tag', '__printq__'],
    maceration: ['maceration', 'Maceration', 'calendar', '__maceration__'],
    packing: ['packing', 'Packing station', 'box', '__packing__'],
    logistics: ['logistics', 'Logistics station', 'truck', '__logistics__'],
    couriers: ['couriers', 'Couriers', 'refresh', '__couriers__'],
    floorboard: ['floorboard', 'Floor board', 'activity', '__floorboard__'],
    returns: ['returns', 'Returns', 'history', '__returns__']
  };
  var OWN = { packing: 'packing', logistics: 'logistics' };
  var BY_ROLE = {
    superadmin: ['devices', 'printq', 'maceration', 'packing', 'logistics', 'couriers', 'floorboard', 'returns'],
    admin: ['devices', 'maceration', 'couriers', 'floorboard'],
    production: ['maceration', 'printq', 'floorboard'],
    qc: ['maceration', 'floorboard', 'returns'],
    packaging: ['packing', 'printq', 'floorboard'],
    packing: ['packing', 'printq', 'floorboard'],
    sales: ['logistics', 'printq', 'floorboard'],
    logistics: ['logistics', 'printq', 'floorboard'],
    warehouse: ['printq', 'floorboard', 'returns']
  };
  if (window.RaRoutes && window.RaRoutes.SLUG) window.RaRoutes.SLUG.__returns__ = 'returns'; // C25f
  Object.keys(BY_ROLE).forEach(function (role) {
    var R = ROLES[role]; if (!R) return;
    BY_ROLE[role].forEach(function (k) {
      if (R.nav.some(function (n) { return n[0] === k; })) return;
      // A role whose whole job is one station opens on it: packing and logistics used to land on "Scan a lot".
      if (OWN[role] === k) R.nav.unshift(NAV[k].slice()); else R.nav.push(NAV[k].slice());
    });
  });

  /* ── Devices ─────────────────────────────────────────────────────────────────────────────── */
  var KINDS = [['label_printer', 'Label printer'], ['display', 'TV display'], ['kiosk', 'Kiosk tablet'], ['scale', 'Scale'], ['scanner', 'Barcode scanner'], ['temp_sensor', 'Temperature sensor'], ['blending_machine', 'Blending machine']];
  // SCAN-4: what a scanner reads, recorded per station. Names match BarcodeDetector's, one vocabulary.
  var SYMS = [['qr_code', 'QR'], ['code_128', 'Code 128'], ['code_39', 'Code 39'], ['ean_13', 'EAN-13'], ['ean_8', 'EAN-8'], ['upc_a', 'UPC-A'], ['data_matrix', 'Data Matrix'], ['pdf417', 'PDF417']];
  function symWords(a) { return (a || []).map(function (k) { return (SYMS.filter(function (s) { return s[0] === k; })[0] || [0, k])[1]; }).join(', '); }
  function pairBlock(dev, p) {
    var url = location.origin + '/pair.html#code=' + p.code;
    var qr = ''; try { var q = qrcode(0, 'M'); q.addData(url); q.make(); qr = q.createSvgTag(4, 2); } catch (e) { /* the code still works */ }
    return '<div style="display:flex;gap:18px;align-items:center;flex-wrap:wrap;padding:12px;background:var(--panel-2);border-radius:var(--r-md)">' + qr +
      '<div><div class="t-cap">Pair "' + escHtml(dev.name) + '" at ' + escHtml(dev.station) + '</div><div style="font:600 44px/1.1 var(--font-mono);letter-spacing:.12em">' + escHtml(p.code) + '</div>' +
      '<div class="t-cap">On the device open ' + escHtml(location.origin) + '/pair.html, or scan the QR. Valid until ' + escHtml(when(p.expiresAt)) + ' (10 minutes), once.</div>' +
      (dev.kind === 'temp_sensor' ? '<div class="t-cap">Enter this code on the sensor. Once it is paired it sends each reading by itself; until then the zone is logged by hand.</div>' : '') +
      (dev.kind === 'label_printer' ? '<div class="t-cap">Print agent: <code>node tools/print-agent/agent.mjs pair --api ' + escHtml(location.origin) + ' --code ' + escHtml(p.code) + '</code></div>' : '') + '</div></div>';
  }
  /** What the Blend station scans: the machine's code, its name and the largest batch it takes. */
  async function printMachineLabel(m) {
    var o = { labelKind: 'blending_machine', subjectRef: m.config.code, code: m.config.code, title: 'BLENDING MACHINE', defaultStation: m.station,
      lines: [['Machine', m.name], ['Takes up to', W.formatWeight(m.config.maxBatchMg, 'kg')], ['Station', m.station]] };
    if (can('platform:print_job:write')) { await stepPrint(o); return; }
    printTemplate(o.title + ' ' + o.code, RaLabel.build({ brand: 'RESEARCH-LED AROMA WORKS', title: o.title, lines: o.lines, code: o.code }, '100x50'));
  }
  function cfgOf(x) { return (x && x.config) || {}; }
  async function viewDevices(item, V) {
    var canWrite = can('platform:device:write');
    V.innerHTML = '<div class="loading">Loading…</div>';
    var d = await call('/v1/devices'); if (!d) { V.innerHTML = errBox('Devices are not available.'); return; }
    var alerts = (await call('/v1/floor/alerts')) || { items: [] };
    var rows = (d.items || []).map(function (x) {
      var tone = x.status === 'revoked' ? 'neutral' : cfgOf(x).outOfUse ? 'warn' : x.online ? 'ok' : x.status === 'pending' ? 'warn' : 'bad';
      var word = x.status === 'revoked' ? 'Revoked' : x.kind === 'scanner' ? 'Recorded' : x.kind === 'blending_machine' ? (cfgOf(x).outOfUse ? 'Out of use' : 'In use') : x.online ? 'Online' : x.status === 'pending' ? 'Not paired' : 'Offline';
      var cfg = x.config || {};
      return '<tr><td>' + escHtml(x.name) + '</td><td>' + escHtml((KINDS.filter(function (k) { return k[0] === x.kind; })[0] || [0, x.kind])[1]) + '</td><td>' + escHtml(x.station) + '</td><td>' + chip(tone, word) + '</td>' +
        '<td class="t-cap">' + escHtml([x.kind === 'blending_machine' ? cfg.code + ' · takes up to ' + W.formatWeight(cfg.maxBatchMg, 'kg') + (cfg.minutes ? ' · blends ' + cfg.minutes + ' min' : '') : '', cfg.language, cfg.size, cfg.screen, cfg.resolutionMg ? cfg.resolutionMg + ' mg' : '', x.kind === 'scanner' ? symWords(cfg.symbologies) : '', x.agentVersion ? 'agent ' + x.agentVersion + (x.rendererVersion ? ', labels ' + String(x.rendererVersion).slice(0, 7) : '') : '', cfg.connection === 'usb_wedge' ? 'USB keyboard' : cfg.connection === 'bluetooth' ? 'Bluetooth' : cfg.connection === 'camera' ? 'Camera' : ''].filter(Boolean).join(' · ')) + '</td><td>' + escHtml(when(x.lastSeenAt)) + '</td>' +
        '<td style="' + (x.kind === 'blending_machine' ? 'min-width:210px;line-height:2.6' : 'white-space:nowrap') + '">' + (x.kind === 'scale' && x.status !== 'revoked' ? (canWrite ? btn('', 'Calibration', 'sm', ' data-calib="' + x.deviceId + '"') + ' ' : '') + btn('', 'Check weight', 'sm', ' data-checkw="' + x.deviceId + '"') + ' ' : '') + (canWrite && x.status !== 'revoked' ? (x.kind === 'blending_machine' ? btn('', 'Print label', 'sm', ' data-mlabel="' + x.deviceId + '"') + ' ' + btn('', cfg.outOfUse ? 'Back in use' : 'Take out of use', 'sm', ' data-muse="' + x.deviceId + '"') + ' ' + btn('', 'Edit', 'sm', ' data-medit="' + x.deviceId + '"') + ' ' : x.kind === 'scanner' ? '' : btn('', 'New code', 'sm', ' data-code="' + x.deviceId + '"') + ' ') + btn('', 'Revoke', 'sm', ' data-revoke="' + x.deviceId + '"') : '') + '</td></tr>';
    });
    var form = canWrite ? card('Add a device', 'one station per device', '<form id="fo-add">' + grid([
      sel('fo-kind', 'Kind', KINDS, FV.kind || 'label_printer'), fld('fo-station', 'Station', 'placeholder="Packing 1" required'), fld('fo-name', 'Name', 'placeholder="Zebra ZD421" required'),
      sel('fo-lang', 'Printer language', [['zpl', 'ZPL (Zebra…)'], ['tspl', 'TSPL (TSC…)'], ['epl', 'EPL'], ['escpos', 'ESC/POS (receipt)'], ['pdf', 'PDF (office)']], 'zpl'),
      sel('fo-size', 'Label size', Object.keys((window.RaLabel || { SIZES: {} }).SIZES).map(function (k) { return [k, RaLabel.SIZES[k].name]; }), '100x50'),
      sel('fo-screen', 'Kiosk screen', [['packing', 'Packing station'], ['logistics', 'Logistics station'], ['maceration', 'Maceration'], ['printq', 'Print queue'], ['floorboard', 'Floor board']], 'packing'),
      sel('fo-cat', 'Scale category', [['floor', 'Floor (0.1 g)'], ['lab', 'Lab (0.01 g)'], ['qc', 'QC (0.01 g)']], 'floor'),
      fld('fo-res', 'Scale resolution override (mg)', 'type="number" min="1" placeholder="from the category"'),
      // FLOOR-FIX-16: how the kiosk reads this scale over Web Serial.
      sel('fo-proto', 'Scale protocol', Object.keys((window.RaScaleSerial || { PROTOCOLS: { generic: { name: 'Generic' } } }).PROTOCOLS).map(function (k) { return [k, RaScaleSerial.PROTOCOLS[k].name]; }), 'generic'),
      sel('fo-baud', 'Scale baud rate', [['', 'Protocol default']].concat(((window.RaScaleSerial || { BAUDS: [] }).BAUDS).map(function (b) { return [String(b), String(b)]; })), ''),
      fld('fo-mcode', 'Machine code, printed on its label (for a blending machine)', 'placeholder="BM-1" maxlength="20"'),
      fld('fo-mmax', 'Largest batch it takes, in kg (for a blending machine)', 'inputmode="decimal" placeholder="25"'),
      // FLOOR-KIOSK: optional. The Blend screen offers it as the time already chosen; the worker can change it.
      fld('fo-mmin', 'Minutes it blends (for a blending machine; empty for 15)', 'inputmode="numeric" placeholder="15" maxlength="5"'),
      // FLOOR-TEMP-1: a sensor reads one zone; the zone is set up on the Temperatures screen first.
      fld('fo-zone', 'Sensor zone code (for a temperature sensor)', 'placeholder="RM-STORE-A"'),
      sel('fo-conn', 'Scanner connection', [['usb_wedge', 'USB keyboard (wedge)'], ['bluetooth', 'Bluetooth'], ['camera', 'Tablet / phone camera']], 'usb_wedge'),
      '<fieldset id="fo-syms" style="border:0;padding:0;margin:0;display:flex;flex-wrap:wrap;gap:4px 12px;grid-column:1/-1"><legend class="t-cap">Scanner reads (for a scanner)</legend>' +
        SYMS.map(function (s, i) { return '<label style="display:flex;gap:6px;align-items:center;min-height:44px"><input type="checkbox" name="fo-sym" value="' + s[0] + '"' + (i < 2 ? ' checked' : '') + '> ' + escHtml(s[1]) + '</label>'; }).join('') + '</fieldset>',
      btn('', 'Add device', 'p', ' type="submit"')]) + '</form><div id="fo-pair" style="margin-top:12px">' + (FV.pair || '') + '</div>') : '';
    var al = (alerts.items || []).map(function (a) { return '<tr><td>' + chip('bad', (function (k) { k = String(k || '').replace(/_/g, ' ').toLowerCase(); return k.charAt(0).toUpperCase() + k.slice(1); })(a.kind)) + '</td><td>' + escHtml(a.station || '') + '</td><td>' + escHtml(a.title) + '<div class="t-cap">' + escHtml(a.body || '') + '</div></td><td>' + escHtml(when(a.raisedAt)) + '</td></tr>'; });
    V.innerHTML = form + card('Devices', (d.items || []).length + ' registered', table(['Name', 'Kind', 'Station', 'Status', 'Set-up', 'Last seen', ''], rows)) + card('Station alerts', al.length + ' open', table(['Alert', 'Station', 'What', 'Since'], al)) +
      card('Typed weights', 'a verifier or supervisor who did not type it signs', '<div id="fo-tw">Loading…</div>');
    // FLOOR-FIX-3/16: a weight typed instead of read from a scale needs a second person.
    (async function () {
      var tw = await call('/v1/scales/typed-checks'); var box = document.getElementById('fo-tw'); if (!box) return;
      var its = (tw && tw.items) || [];
      box.innerHTML = its.length ? table(['Station', 'Weight', 'Why typed', ''], its.map(function (c) {
        return '<tr><td>' + escHtml(c.station) + '</td><td>' + escHtml(W.formatWeight(c.mg, 'g')) + '</td><td>' + escHtml(c.reason || '') + '</td><td>' + btn('', 'Sign', 'sm', ' data-sign="' + escHtml(c.checkId) + '"') + '</td></tr>';
      })) : '<p class="t-cap">No typed weight is waiting.</p>';
      box.querySelectorAll('[data-sign]').forEach(function (b) { b.addEventListener('click', async function () {
        var r = await call('/v1/scales/typed-checks/' + b.getAttribute('data-sign') + '/sign', 'POST', {}); if (!r) return;
        toast('Signed: ' + W.formatWeight(r.mg, 'g') + ' at ' + r.station + '.', 'good'); viewDevices(item, V);
      }); });
    })();
    on('fo-add', 'submit', async function (e) {
      e.preventDefault();
      var kind = val('fo-kind'); FV.kind = kind;
      var config = kind === 'label_printer' ? { language: val('fo-lang'), size: val('fo-size') } : kind === 'kiosk' ? { screen: val('fo-screen') } : kind === 'scale' ? Object.assign({ category: val('fo-cat'), protocol: val('fo-proto') }, val('fo-baud') ? { baudRate: Number(val('fo-baud')) } : {}, val('fo-res') ? { resolutionMg: Number(val('fo-res')) } : {}) :
        kind === 'blending_machine' ? Object.assign({ code: val('fo-mcode'), maxBatchMg: W.parseToMg(val('fo-mmax'), 'kg') }, val('fo-mmin') ? { minutes: val('fo-mmin') } : {}) :
        kind === 'temp_sensor' ? { zoneCode: val('fo-zone') } :
        kind === 'scanner' ? { connection: val('fo-conn'), symbologies: [].map.call(document.querySelectorAll('input[name="fo-sym"]:checked'), function (c) { return c.value; }) } : {};
      var r = await call('/v1/devices', 'POST', { kind: kind, station: val('fo-station'), name: val('fo-name'), config: config });
      if (!r) return;
      if (!r.pairing) { FV.pair = ''; if (kind === 'blending_machine') { toast(r.device.name + ' is on file as ' + r.device.config.code + '. Print its label and stick it on the machine.', 'good'); viewDevices(item, V); return; } toast('Scanner recorded for ' + r.device.station + ': ' + symWords(r.device.config.symbologies) + '.', 'good'); viewDevices(item, V); return; }
      FV.pair = pairBlock(r.device, r.pairing); viewDevices(item, V);
    });
    // A blending machine: its label (what the Blend station scans), in or out of use, and its largest batch.
    function machineOf(b, a) { return (d.items || []).filter(function (x) { return x.deviceId === b.getAttribute(a); })[0]; }
    V.querySelectorAll('[data-mlabel]').forEach(function (b) { b.addEventListener('click', function () {
      var m = machineOf(b, 'data-mlabel');
      printMachineLabel(m);
    }); });
    V.querySelectorAll('[data-muse]').forEach(function (b) { b.addEventListener('click', async function () {
      var m = machineOf(b, 'data-muse'), off = !m.config.outOfUse;
      if (off && !(await sure('No batch can be started in ' + m.config.code + ' until it is back in use. A batch already in it can still be ended.', 'Take out of use'))) return;
      if (await call('/v1/devices/' + m.deviceId, 'PATCH', { config: Object.assign({}, m.config, { outOfUse: off }) })) { toast(m.config.code + (off ? ' is out of use.' : ' is back in use.'), 'good'); viewDevices(item, V); }
    }); });
    V.querySelectorAll('[data-medit]').forEach(function (b) { b.addEventListener('click', async function () {
      var m = machineOf(b, 'data-medit');
      var a = await ask('Edit ' + m.config.code, 'The code is on its label, so it does not change here. For a new code, revoke this machine and add it again.', [{ n: 'name', l: 'Name', req: true, value: m.name }, { n: 'max', l: 'Largest batch it takes (kg)', req: true, value: String(m.config.maxBatchMg / 1e6) }, { n: 'min', l: 'Minutes it blends (empty for 15)', value: m.config.minutes ? String(m.config.minutes) : '' }], 'Save');
      if (!a) return;
      var mg = W.parseToMg(a.max, 'kg'); if (!mg) { toast('Type the largest batch in kilograms, for example 25.', 'bad'); return; }
      if (await call('/v1/devices/' + m.deviceId, 'PATCH', { name: a.name, config: Object.assign({}, m.config, { maxBatchMg: mg, minutes: String(a.min || '').trim() || null }) })) { toast('Saved.', 'good'); viewDevices(item, V); }
    }); });
    V.querySelectorAll('[data-code]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var dev = (d.items || []).filter(function (x) { return x.deviceId === b.getAttribute('data-code'); })[0];
        var r = await call('/v1/devices/' + dev.deviceId + '/pairing-code', 'POST'); if (!r) return;
        FV.pair = pairBlock(dev, r); viewDevices(item, V);
      });
    });
    // FA-9: a scale's calibration (certificate + next due date) and its daily check-weight. Once a scale
    // has a calibration on file, its weights are refused when it is past due or has no passing check today.
    V.querySelectorAll('[data-calib]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var a = await ask('Record the calibration', 'From the calibration certificate. Once recorded, this scale also needs a passing check-weight each day before its weights are accepted.', [{ n: 'certificateRef', l: 'Certificate number', req: true }, { n: 'dueDate', l: 'Next calibration due (YYYY-MM-DD)', req: true }], 'Record');
        if (!a) return;
        if (await call('/v1/devices/' + b.getAttribute('data-calib') + '/calibration', 'POST', { certificateRef: String(a.certificateRef || '').trim(), dueDate: String(a.dueDate || '').trim() })) { toast('Calibration recorded.', 'good'); viewDevices(item, V); }
      });
    });
    V.querySelectorAll('[data-checkw]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var W = window.RaWeight;
        var a = await ask('Daily check-weight', 'Put the test weight on the scale. Enter the test weight and what the scale shows, both in grams.', [{ n: 'nominal', l: 'Test weight (g)', req: true }, { n: 'read', l: 'Scale shows (g)', req: true }], 'Record');
        if (!a) return;
        var nominal = W ? W.parseToMg(String(a.nominal || ''), 'g') : null, read = W ? W.parseToMg(String(a.read || ''), 'g') : null;
        if (!nominal || !read) { toast('Enter both weights in grams, for example 100 or 100.01.', 'bad'); return; }
        var r = await call('/v1/devices/' + b.getAttribute('data-checkw') + '/check-weight', 'POST', { checkWeightMg: nominal, readMg: read });
        if (r) toast(r.passed ? 'Check-weight passed.' : 'Check-weight failed: the scale is off by more than one division. Its weights are refused until it passes.', r.passed ? 'good' : 'bad');
      });
    });
    V.querySelectorAll('[data-revoke]').forEach(function (b) {
      b.addEventListener('click', async function () {
        // DEVICE-REVOKE: the server asks for a reason (kept on the device row and in the audit trail).
        var a = await ask('Revoke this device', 'It stops working at once and must be paired again. The reason is logged with your name.', [{ n: 'reason', l: 'Reason', req: true }], 'Revoke');
        if (!a) return;
        if (await call('/v1/devices/' + b.getAttribute('data-revoke') + '/revoke', 'POST', { reason: String(a.reason || '').trim() })) { toast('Revoked.', 'good'); viewDevices(item, V); }
      });
    });
  }

  /* ── Print queue ─────────────────────────────────────────────────────────────────────────── */
  async function viewPrintQueue(item, V) {
    var stn = station('print', '');
    V.innerHTML = card('Print queue', 'labels for one station', '<form id="fo-pq">' + grid([fld('fo-pq-st', 'Station', 'value="' + escHtml(stn) + '" placeholder="Packing 1"'), btn('', 'Show', 'p', ' type="submit"')]) + '</form>') + '<div id="fo-pq-list"><div class="loading">Loading…</div></div>';
    on('fo-pq', 'submit', function (e) { e.preventDefault(); setStation('print', val('fo-pq-st')); viewPrintQueue(item, V); });
    var d = await call('/v1/print-jobs' + (stn ? '?station=' + encodeURIComponent(stn) : '')); var L = document.getElementById('fo-pq-list'); if (!L) return;
    if (!d) { L.innerHTML = errBox('Print jobs are not available.'); return; }
    var TONE = { printed: 'ok', queued: 'warn', sent: 'warn', browser: 'warn', failed: 'bad', parked: 'bad', cancelled: 'neutral' };
    // WALK2-RP-8: the chip printed the wire word (queued, browser, parked) where people read a sentence.
    // WALK2-RP-32: the Label column read wire kinds (courier, dispatch_doc) and For read 'SHP-…-1:EWAY_BILL'.
    var KINDW = { customer: 'Customer label', carton: 'Carton label', packing_list: 'Packing list', courier: 'Courier label', dispatch_doc: 'Shipping document', raw_lot: 'Raw-lot label', picked: 'PICKED label', verified: 'VERIFIED label', mixed: 'MIXED label' };
    var WORD = { printed: 'Printed', queued: 'Waiting for the printer', sent: 'Sent to the printer', browser: 'Print in the browser', failed: 'Failed', parked: 'Stopped after retries', cancelled: 'Cancelled' };
    var jobs = d.items || [];
    L.innerHTML = card('Jobs', jobs.length + ' shown', table(['When', 'Label', 'For', 'Status', 'Tries', ''], jobs.map(function (j, i) {
      return '<tr><td>' + escHtml(when(j.createdAt)) + '</td><td>' + escHtml(KINDW[j.labelKind] || shipWord(j.labelKind)) + (j.reprintOf ? ' ' + chip('warn', 'REPRINT') : '') + '</td><td class="mono">' + escHtml(String(j.subjectRef || '').replace(/:([A-Z_]+)$/, function (m, t) { return ' · ' + shipWord(t); })) + (j.reprintReason ? '<div class="t-cap">' + escHtml(j.reprintReason) + '</div>' : '') + '</td>' +
        '<td>' + chip(TONE[j.status] || 'neutral', WORD[j.status] || j.status) + (j.lastError ? '<div class="t-cap">' + escHtml(j.lastError) + '</div>' : '') + '</td><td>' + j.attempts + '/' + j.maxAttempts + '</td><td style="white-space:nowrap">' +
        (j.status !== 'printed' && j.status !== 'sent' && j.status !== 'cancelled' ? btn('', 'Print in browser', 'sm', ' data-bp="' + i + '"') + ' ' : '') +
        ((j.status === 'parked' || j.status === 'failed') && j.deviceId ? btn('', 'Send again', 'sm', ' data-retry="' + i + '"') + ' ' : '') +
        (j.status === 'printed' ? btn('', 'Reprint', 'sm', ' data-rp="' + i + '"') : '') + '</td></tr>';
    })));
    L.querySelectorAll('[data-bp]').forEach(function (b) { b.addEventListener('click', async function () {
      var jb = jobs[Number(b.getAttribute('data-bp'))];
      if (browserPrint(jb)) { // C31 (a): printed only when the person says it came out
        var ok = await ask('Did the label ' + codeOnLabel(jb) + ' print?', 'If not, it stays here and on Labels owed.', [], 'Yes, it printed');
        if (ok) await call('/v1/print-jobs/' + jb.printJobId + '/browser-printed', 'POST');
      }
      viewPrintQueue(item, V);
    }); });
    L.querySelectorAll('[data-retry]').forEach(function (b) { b.addEventListener('click', async function () { if (await call('/v1/print-jobs/' + jobs[Number(b.getAttribute('data-retry'))].printJobId + '/retry', 'POST')) viewPrintQueue(item, V); }); });
    L.querySelectorAll('[data-rp]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var a = await ask('Reprint', 'The new label says REPRINT, and the reason is logged with your name.', [{ n: 'reason', l: 'Reason', req: true }], 'Reprint');
        if (!a) return; var reason = a.reason;
        var r = await call('/v1/print-jobs/' + jobs[Number(b.getAttribute('data-rp'))].printJobId + '/reprint', 'POST', { reason: reason.trim() });
        if (r) { await handleJobs([r]); viewPrintQueue(item, V); }
      });
    });
  }

  /* ── Maceration ──────────────────────────────────────────────────────────────────────────── */
  async function viewMaceration(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var runs = await call('/v1/maceration/runs'); if (!runs) { V.innerHTML = errBox('Maceration is not available.'); return; }
    // PROM-2: the branch rule every batch rests under (default 45 days, no maximum set).
    var rule = await call('/v1/maceration/rule');
    var settings = can('production:maceration_setting:write') ? await call('/v1/maceration/settings') : null;
    // WALK2-RP-7: the setting asked for a typed formula uuid and listed settings by uuid. WALK2-RP-15: the
    // picker read the Vault directory, which the admin who sets maceration cannot read; it lists the
    // products with a linked formula (a setting is per product), by code and name. A failure is said.
    var fr = { rows: [] };
    if (settings) { try { var sp = await tunnel('/v1/maceration/setting-products'); fr = sp.status < 400 ? { rows: data(sp).items || [] } : { rows: [], error: err(sp, 'The products did not load.') }; } catch (e) { fr = { rows: [], error: 'Can\'t connect, so the products did not load.' }; } }
    var FN = {}; (fr.rows || []).forEach(function (f) { FN[f.formulaId] = [f.productCode, f.productName].filter(Boolean).join(' · ') || 'Product without a name'; });
    var canWrite = can('production:maceration:write'), canEarly = can('production:maceration:release_early'), canAskEarly = can('production:maceration:release_early_request');
    var REASONS = [['customer_commitment', 'Customer commitment'], ['confirmed_outside_system', 'Confirmed outside the system'], ['system_data_wrong', 'System data is wrong'],
      ['supplier_or_carrier_constraint', 'Supplier or carrier constraint'], ['instructed_by_manager', 'Instructed by a manager'], ['other', 'Other']];
    var reasonLabel = function (c) { var f = REASONS.filter(function (x) { return x[0] === c; })[0]; return f ? f[1] : (c || ''); };
    var list = runs.items || [];
    var rows = list.map(function (r, i) {
      var pct = Math.min(100, Math.round(((r.day - 1) / Math.max(1, r.needDays)) * 100));
      var state = r.overMax ? chip('bad', 'Past maximum') : r.readyForQc2 ? chip('ok', 'Ready for QC 2') : r.minReached ? chip('warn', 'Freeze step due') : chip('neutral', 'Macerating');
      return '<tr><td class="mono">' + escHtml(r.batchNumber || 'No batch number yet') + '</td><td><b>' + escHtml(r.boardLabel || r.label) + '</b><div style="height:6px;background:var(--panel-2);border-radius:3px;margin-top:4px"><div style="height:6px;width:' + pct + '%;background:var(--accent,#c60);border-radius:3px"></div></div><div class="t-cap">ends ' + escHtml(when(r.endsAt)) + ' · ' + escHtml(r.maxLabel === 'No maximum set' ? 'no maximum set' : 'max ' + r.maxLabel) + (r.restartCount ? ' · restarted ' + r.restartCount + '×' : '') + '</div></td>' +
        '<td>' + state + (r.releasedEarlyAt ? '<div class="t-cap">Released early by a second person (' + escHtml(reasonLabel(r.earlyReleaseReasonCode)) + '): ' + escHtml(r.earlyReleaseReason || '') + ' · QC 2 still required</div>'
          : r.earlyReleaseRequestedAt ? '<div class="t-cap">' + chip('warn', 'Early release asked') + ' ' + escHtml(reasonLabel(r.earlyReleaseReasonCode)) + ': ' + escHtml(r.earlyReleaseReason || '') + ' · a second person approves or declines</div>' : '') + '</td>' +
        '<td>' + (r.freezeRequired ? (r.freezeDoneAt ? chip('ok', 'Freeze done') : canWrite ? btn('', 'Freeze done', 'sm', ' data-fz="' + i + '"') : chip('warn', 'Freeze due')) : '<span class="t-cap">none</span>') + '</td>' +
        '<td style="white-space:nowrap">' + (canWrite ? btn('', 'Extend', 'sm', ' data-ext="' + i + '"') + ' ' : '') + (canAskEarly && !r.releasedEarlyAt && !r.earlyReleaseRequestedAt && !r.minReached ? btn('', 'Ask to release early', 'sm', ' data-early="' + i + '"') : '') +
          (canEarly && r.earlyReleaseRequestedAt && !r.releasedEarlyAt ? btn('', 'Approve early release', 'sm', ' data-early-ok="' + i + '"') + ' ' + btn('', 'Decline', 'sm', ' data-early-no="' + i + '"') : '') +
          // SCAN-11: the oil batch's own label, the maceration start tag, and the done tag once QC 2 may start.
          (r.batchNumber ? '<div style="margin-top:6px;display:flex;flex-direction:column;gap:6px">' +
            stepButtons('fo-mc-b-' + i, { labelKind: 'oil_batch', subjectRef: r.batchNumber, code: r.batchNumber, title: 'BATCH', defaultStation: 'Maceration', lines: [['Product', r.label]] }) +
            stepButtons('fo-mc-s-' + i, { labelKind: 'maceration_start', subjectRef: r.batchNumber, code: r.batchNumber, title: 'MACERATING', defaultStation: 'Maceration', lines: [['Started', when(r.startedAt)], ['Ends', when(r.endsAt)], ['Max days', r.maxDays]] }) +
            (r.readyForQc2 || r.releasedEarlyAt ? stepButtons('fo-mc-d-' + i, { labelKind: 'maceration_done', subjectRef: r.batchNumber, code: r.batchNumber, title: 'MACERATION DONE', defaultStation: 'Maceration', lines: [['Next', 'QC 2'], ['Early release', r.releasedEarlyAt ? r.earlyReleaseReason : null]] }) : '') + '</div>' : '') + '</td></tr>';
    });
    var setCard = settings ? card('Maceration per product', 'admin', '<form id="fo-ms">' + grid(['<label style="display:flex;flex-direction:column;gap:5px;min-width:0"><span class="t-cap">Formula</span><select id="fo-ms-f" class="fld" required' + (fr.error ? ' aria-invalid="true"' : '') + '><option value="">' + escHtml(fr.error || (fr.rows.length ? 'Choose a product…' : 'No product has a formula linked yet')) + '</option>' +
        (fr.rows || []).map(function (f) { return '<option value="' + escHtml(f.formulaId) + '">' + escHtml(FN[f.formulaId] || f.formulaId) + '</option>'; }).join('') + '</select>' + (fr.error ? '<span role="alert" class="t-cap" style="color:var(--bad,#b3261e)">' + escHtml(fr.error) + '</span>' : '') + '</label>',
      '<label style="display:flex;gap:6px;align-items:center"><input id="fo-ms-req" type="checkbox" checked> Maceration required</label>', fld('fo-ms-min', 'Minimum days', 'type="number" min="' + (rule ? rule.minDays : 1) + '" max="365" value="' + (rule ? rule.minDays : 45) + '"'), fld('fo-ms-max', 'Maximum days', 'type="number" min="1" max="365" value="120"'),
      '<label style="display:flex;gap:6px;align-items:center"><input id="fo-ms-fz" type="checkbox"> Freeze / chill-filter step</label>', fld('fo-ms-note', 'Freeze note', 'placeholder="chill 24 h at 4 °C, filter"'), btn('', 'Save', 'p', ' type="submit"')]) + '</form>' +
      table(['Product', 'Required', 'Days', 'Freeze'], (settings.items || []).map(function (s) { return '<tr><td>' + escHtml(FN[s.formulaId] || 'No product linked to this formula') + '</td><td>' + (s.required ? 'Yes' : 'No') + '</td><td>' + s.minDays + '–' + s.maxDays + '</td><td>' + (s.freezeRequired ? escHtml(s.freezeNote || 'Yes') : 'No') + '</td></tr>'; }))) : '';
    var ruleLine = rule ? '<p class="t-cap" style="margin:0 0 8px">Branch rule: every batch rests ' + rule.minDays + ' days between QC 1 and QC 2 · ' + escHtml(rule.maxLabel) + ' · ' +
      escHtml(rule.source === 'policy' ? 'maceration.rest v' + rule.version : 'registry default') + '. A product may rest longer; a shorter rest for one batch is an early release a second person approves.</p>' : errBox('The branch rest rule did not load, so no batch can start or finish maceration until it does.');
    V.innerHTML = card('Macerating now', list.length + (list.length === 1 ? ' batch' : ' batches') + ' · they cannot ship, go to FG or be reserved until QC 2 passes', ruleLine + table(['Batch', 'Timer', 'State', 'Freeze', ''], rows)) + setCard;
    V.querySelectorAll('[data-fz]').forEach(function (b) { b.addEventListener('click', async function () { if (await call('/v1/maceration/runs/' + list[Number(b.getAttribute('data-fz'))].macerationRunId + '/freeze-done', 'POST', {})) viewMaceration(item, V); }); });
    V.querySelectorAll('[data-ext]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var a = await ask('Extend maceration', 'Never past the product\'s maximum. Logged with your name.', [{ n: 'days', l: 'More days', t: 'number', min: 1, req: true }, { n: 'reason', l: 'Reason', req: true }], 'Extend');
        if (!a) return;
        if (await call('/v1/maceration/runs/' + list[Number(b.getAttribute('data-ext'))].macerationRunId + '/extend', 'POST', { days: a.days, reason: a.reason })) viewMaceration(item, V);
      });
    });
    V.querySelectorAll('[data-early]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var a = await ask('Ask to release early', 'A second person approves or declines it. Logged with your name. QC 2 is still required before the batch is released.',
          [{ n: 'reasonCode', l: 'Reason', t: 'select', opts: REASONS, req: true }, { n: 'reason', l: 'Say why', t: 'textarea', req: true, help: 'At least 8 characters.' }], 'Ask');
        if (!a) return;
        if (await call('/v1/maceration/runs/' + list[Number(b.getAttribute('data-early'))].macerationRunId + '/release-early', 'POST', { reasonCode: a.reasonCode, reason: a.reason })) { toast('Asked. A second person approves or declines it.', 'good'); viewMaceration(item, V); }
      });
    });
    V.querySelectorAll('[data-early-ok]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var a = await ask('Approve early release', 'You are the second person. You cannot approve your own request. QC 2 is still required before the batch is released.', [{ n: 'note', l: 'Note (optional)', t: 'textarea' }], 'Approve');
        if (!a) return;
        if (await call('/v1/maceration/runs/' + list[Number(b.getAttribute('data-early-ok'))].macerationRunId + '/release-early/approve', 'POST', { note: a.note })) { toast('Approved. QC 2 is next.', 'good'); viewMaceration(item, V); }
      });
    });
    V.querySelectorAll('[data-early-no]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var a = await ask('Decline early release', 'The batch keeps resting. Logged with your name.', [{ n: 'reason', l: 'Reason', req: true }], 'Decline');
        if (!a) return;
        if (await call('/v1/maceration/runs/' + list[Number(b.getAttribute('data-early-no'))].macerationRunId + '/release-early/decline', 'POST', { reason: a.reason })) viewMaceration(item, V);
      });
    });
    on('fo-ms', 'submit', async function (e) {
      e.preventDefault();
      var r = await call('/v1/maceration/settings/' + encodeURIComponent(val('fo-ms-f')), 'PUT', { required: document.getElementById('fo-ms-req').checked, minDays: Number(val('fo-ms-min')), maxDays: Number(val('fo-ms-max')), freezeRequired: document.getElementById('fo-ms-fz').checked, freezeNote: val('fo-ms-note') });
      if (r) { toast('Saved.', 'good'); viewMaceration(item, V); }
    });
  }

  /* ── weight entry: from the station's scale, or typed ──────────────────────────────────── */
  function weightField(prefix, label) {
    return '<label style="display:flex;flex-direction:column;gap:5px"><span class="t-cap">' + escHtml(T(label + ' (g)')) + '</span><div style="display:flex;gap:6px"><input id="' + prefix + '" class="fld" inputmode="decimal" style="flex:1;min-width:0" placeholder="0.00">' +
      btn(prefix + '-sc', escHtml(T('Read scale')), 'sm') + (kiosk() ? btn(prefix + '-cn', 'Connect scale', 'sm') : '') + '</div><span id="' + prefix + '-src" class="t-cap" role="status"></span></label>';
  }
  function bindWeight(prefix, stn) {
    var st = { reading: null };
    on(prefix, 'input', function () { st.reading = null; st.check = null; var s = document.getElementById(prefix + '-src'); if (s) s.textContent = ''; });
    on(prefix + '-cn', 'click', function () { connectScale(function (txt) { var s = document.getElementById(prefix + '-src'); if (s) s.textContent = txt; }); });
    on(prefix + '-sc', 'click', async function () {
      var r = await call('/v1/scales/latest?station=' + encodeURIComponent(stn())); if (!r) return;
      if (!r.reading) { toast('No stable reading from a scale at this station in the last minute.', 'bad'); return; }
      st.reading = r.reading;
      document.getElementById(prefix).value = W.formatWeight(r.reading.mg, 'g', r.reading.resolutionMg || undefined).replace(/\s*(k?g|mg)$/, '') ;
      if (/kg$/.test(W.formatWeight(r.reading.mg, 'g'))) document.getElementById(prefix).value = String(r.reading.mg / 1000);
      document.getElementById(prefix + '-src').textContent = 'from scale · stable · ' + W.formatWeight(r.reading.mg, 'g', r.reading.resolutionMg || undefined);
    });
    return function () {
      if (st.reading) return { mg: st.reading.mg, weightSource: 'scale', scaleReadingId: st.reading.scaleReadingId };
      var mg = W.parseToMg(val(prefix), 'g');
      if (mg === null || !(mg > 0)) { toast('Enter the weight in grams (at most 3 decimals).', 'bad'); return null; }
      // FLOOR-FIX-3/16: a typed weight is accepted only once a second person has signed it.
      if (st.check && st.check.mg === mg) {
        var id = st.check.checkId; st.check = null;
        return { mg: mg, weightSource: 'typed', weightCheckId: id };
      }
      (async function () {
        var a = await ask('Typed weight', 'This weight was typed, not read from the scale, so a verifier or supervisor who did not type it signs it.', [{ n: 'reason', l: 'Why typed', t: 'textarea', req: true, value: 'Scale not reading' }], 'Ask for a sign-off');
        if (!a) return; var reason = a.reason;
        var c = await call('/v1/scales/typed-checks', 'POST', { station: stn(), mg: mg, reason: reason }); if (!c) return;
        st.check = c;
        var s = document.getElementById(prefix + '-src');
        if (s) s.textContent = 'typed · waiting for a second person to sign (Floor devices → Typed weights), then press again';
        toast('Ask a verifier or supervisor to sign this typed weight, then press again.', 'warn');
      })();
      return null;
    };
  }

  /* FLOOR-FIX-16: the kiosk reads its station's scale over Web Serial and posts stable lines as the
   * paired SCALE (its own token, paired here once with the code Admin shows), never as the kiosk. */
  var scaleConn = null;
  async function connectScale(say) {
    if (scaleConn) { say('scale connected · reading'); return; }
    if (!window.RaScaleSerial || !navigator.serial) { toast('This browser cannot read a serial scale. Use Chrome or Edge, or type the weight (a second person signs it).', 'bad'); return; }
    var sc; try { sc = JSON.parse(localStorage.getItem('ra.scale') || 'null'); } catch (e) { sc = null; }
    if (!sc || !sc.token) {
      var pa = await ask('Pair the scale', 'Enter the 6-digit code Admin shows for this scale on Floor devices.', [{ n: 'code', l: 'Pairing code', req: true }], 'Pair');
      if (!pa) return; var code = pa.code;
      var pr = await fetch('/v1/device-agent/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code.trim(), info: { via: 'kiosk-serial' } }) });
      var pj = await pr.json().catch(function () { return null; }); var pd = pj && (pj.data || pj);
      if (!pr.ok || !pd || !pd.token || !pd.device || pd.device.kind !== 'scale') { toast('That code did not pair a scale.', 'bad'); return; }
      sc = { token: pd.token, deviceId: pd.device.deviceId }; localStorage.setItem('ra.scale', JSON.stringify(sc));
    }
    var me = await fetch('/v1/device-agent/me', { headers: { 'x-device-token': sc.token } });
    var mj = await me.json().catch(function () { return null; }); var md = mj && (mj.data || mj);
    if (!me.ok || !md) { localStorage.removeItem('ra.scale'); toast('The scale is no longer paired. Pair it again.', 'bad'); return; }
    try {
      scaleConn = await RaScaleSerial.connect({
        token: sc.token, config: md.config || {},
        onReading: function (r) { say('scale · ' + (r.stable ? 'stable · ' : 'settling · ') + W.formatWeight(r.mg, 'g', (md.config || {}).resolutionMg)); },
        onError: function (e) { scaleConn = null; toast(String(e && e.message || e), 'bad'); },
      });
      say('scale connected · reading');
    } catch (e) { toast(String(e && e.message || e), 'bad'); }
  }

  // WALK2-RP-9: shipment and carton chips read the wire words (PACKING, DOCS READY, OPEN), and documents
  // read INVOICE (blank: invoiceNumber, ...): field names, not words.
  var SHIPW = { PACKING: 'Packing', PACKED: 'Packed', DOCS_READY: 'Documents ready', AWB_ASSIGNED: 'AWB assigned', HOLD: 'Held', HANDED_OVER: 'Handed over', OPEN: 'Open', CLOSED: 'Closed', EWAY_BILL: 'E-way bill', DG_DECLARATION: 'Dangerous goods declaration', COMPLIANCE_DOCUMENTS: 'Compliance documents (RAW OS)' };
  function shipWord(v) { v = String(v || ''); return SHIPW[v] || (v.charAt(0) + v.slice(1).toLowerCase()).replace(/_/g, ' '); }
  function fieldWords(k) { if (/^(gstin|hsn|awb)$/i.test(k)) return String(k).toUpperCase(); return String(k || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase(); }
  /* ── Packing station (FLOOR-KIOSK) ───────────────────────────────────────────────────────
   * The same kiosk step as Pick, Verify, Mix and Blend (web/kiosk.js): the picture with the packing room lit,
   * one sentence, ONE thing to do, and the next thing chosen by the screen from what the shipment holds:
   *   fill a unit and weigh it -> open a carton -> scan the unit into it -> weigh the carton -> finish ->
   *   put it on the despatch shelf.
   * Nothing about the work or its rules changed: the same calls, the same fields (each with the id it had),
   * the same typed-weight sign-off, the same labels. What is not the step in hand (another unit, the tables
   * of units and cartons, the station's name) is under "More", so every control the old screen had is still
   * on the page exactly once. Words go through RaKiosk.tr: Hindi where the sentence is one we know. */
  function KX() { return window.RaKiosk; }
  function T(v) { return KX().tr(v); }
  function stationRow(id, kind, dflt) { return '<div class="card kx-form"><div class="kx-cells">' + fld(id, T('Station'), 'value="' + escHtml(station(kind, dflt)) + '"' + (kiosk() ? ' disabled' : '')) + '</div></div>'; }
  async function viewPacking(item, V) {
    var K = KX();
    var stn = function () { return val('fo-pk-st') || station('packing', 'Packing 1'); };
    if (FV.shipmentId) return viewShipment(item, V, stn);
    var q = await call('/v1/packing/queue');
    // WALK2-RP-9: the order and its lots were typed as uuids. Chosen by order number and batch number.
    var cand = can('packaging:packing_station:write') ? await call('/v1/packing/candidates') : null;
    var orders = (cand && cand.orders) || [], lots = (cand && cand.lots) || [], being = (q && q.items) || [];
    var startForm = !cand ? '' : '<form id="fo-pk-new">' +
      sel('fo-pk-so', T('Sales order'), [['', T(orders.length ? 'Choose an order…' : 'No confirmed orders')]].concat(orders.map(function (o) { return [o.salesOrderId, (o.soNumber || 'Order without a number') + (o.customerName ? ' · ' + o.customerName : '')]; })), '') +
      '<fieldset style="border:0;padding:0;margin:0;min-width:0"><legend class="t-cap">' + escHtml(T('QC-approved lots it ships from')) + '</legend>' + (lots.length ? '<div style="display:flex;flex-direction:column;gap:4px;max-height:260px;overflow:auto">' + lots.map(function (l, i) {
        return '<label class="kx-check"><input type="checkbox" name="fo-pk-lot" value="' + escHtml(l.finishedGoodBatchId) + '" id="fo-pk-lot-' + i + '"><span class="mono" style="white-space:nowrap">' + escHtml(l.batchNumber || 'No batch number') + '</span><span class="t-cap">' + escHtml([l.productName, l.packSize].filter(Boolean).join(' · ')) + '</span></label>';
      }).join('') + '</div>' : '<div class="t-cap">' + escHtml(T('No lot has passed packaging QC yet.')) + '</div>') + '</fieldset>' +
      btn('', escHtml(T('Start packing')), 'p', ' type="submit" data-net') + '</form>';
    var draw = function () { viewPacking(item, V); };
    K.frame(V, { room: 'pack', list: true, count: K.t('pkStation') + ' · ' + station('packing', 'Packing 1'), say: being.length ? K.t('pkBeing') : orders.length ? K.t('pkChoose') : K.t('pkNone'), help: K.t('hPkChoose'), redraw: draw,
      body: '<div class="kx-list kx-form">' + (being.length ? '<div class="kx-tiles" id="fo-pk-being">' + being.map(function (s) {
        // one shipment, one large button: its number, then the order and when it was started (a table of four columns did not fit a phone)
        return '<button type="button" class="kx-tile" data-open="' + s.shipmentId + '"><b>' + escHtml(s.shipmentNo) + '</b><span>' + escHtml(s.soNumber || T('Order without a number')) + ' · ' + escHtml(when(s.createdAt)) + (s.awaitingShelf ? '<br>' + escHtml(T('Packed: put it on the despatch shelf')) : '') + '</span></button>';
      }).join('') + '</div>' : '') + startForm + '</div>',
      more: stationRow('fo-pk-st', 'packing', 'Packing 1') });
    on('fo-pk-st', 'change', function () { setStation('packing', val('fo-pk-st')); });
    on('fo-pk-new', 'submit', async function (e) {
      e.preventDefault();
      var picked = [].map.call(V.querySelectorAll('input[name="fo-pk-lot"]:checked'), function (x) { return x.value; });
      if (!val('fo-pk-so')) { toast('Choose the sales order.', 'bad'); return; }
      if (!picked.length) { toast('Tick at least one lot it ships from.', 'bad'); return; }
      var r = await call('/v1/packing/shipments', 'POST', { salesOrderId: val('fo-pk-so'), finishedGoodBatchIds: picked });
      if (r) { FV.shipmentId = r.shipmentId; FV.pkStep = null; viewPacking(item, V); }
    });
    V.querySelectorAll('[data-open]').forEach(function (b) { b.addEventListener('click', function () { FV.shipmentId = b.getAttribute('data-open'); FV.pkStep = null; viewPacking(item, V); }); });
  }
  async function viewShipment(item, V, stn0) {
    var K = KX();
    var s = await call('/v1/shipments/' + FV.shipmentId); if (!s) { FV.shipmentId = null; return viewPacking(item, V); }
    var stn = function () { return val('fo-pk-st') || station('packing', 'Packing 1'); };
    var open = (s.cartons || []).filter(function (c) { return c.status === 'OPEN'; })[0];
    var units = s.units || [];
    var unitRows = units.map(function (u) { return '<tr><td class="mono">' + escHtml(u.unitCode) + '</td><td>' + escHtml(u.batchNumber || '') + '</td><td>' + escHtml(W.formatWeight(u.netMg, 'g')) + ' <span class="t-cap">' + escHtml(T(u.weightSource === 'scale' ? 'from scale' : 'typed')) + '</span></td><td>' + (u.cartonId ? chip('ok', T('in carton ' + ((s.cartons || []).filter(function (c) { return c.cartonId === u.cartonId; })[0] || {}).seq)) : chip('warn', T('not in a carton'))) + '</td></tr>'; });
    var cartonRows = (s.cartons || []).map(function (c) { return '<tr><td class="mono">' + escHtml(c.cartonCode) + '</td><td>' + chip(c.status === 'OPEN' ? 'warn' : 'ok', T(shipWord(c.status))) + '</td><td>' + (c.grossMg ? escHtml(W.formatWeight(c.grossMg, 'g')) : '') + '</td></tr>'; });
    var packing = s.status === 'PACKING', shelfable = !packing && ['PACKED', 'DOCS_READY', 'AWB_ASSIGNED', 'HOLD'].indexOf(s.status) >= 0;
    var loose = units.filter(function (u) { return !u.cartonId; }).length, openHas = !!open && units.some(function (u) { return u.cartonId === open.cartonId; });
    // The next thing to do, from what the shipment holds. "Fill another unit" (FV.pkStep) is the worker's own choice.
    var step = !packing ? (shelfable ? 'shelf' : 'done') : FV.pkStep === 'unit' || !units.length ? 'unit' : loose ? (open ? 'scan' : 'open') : open ? (openHas ? 'close' : 'unit') : 'finish';
    var main = function (k) { return step === k ? 'p' : 'sm'; };
    var unitForm = !packing ? '' : '<form id="fo-u"><div class="kx-cells">' + sel('fo-u-lot', T('Lot'), (s.lotNames || s.lots.map(function (l) { return { finishedGoodBatchId: l }; })).map(function (l) { return [l.finishedGoodBatchId, l.batchNumber || 'No batch number']; }), s.lots[0]) +
      fld('fo-u-t', T('Target (g)'), 'inputmode="decimal" required value="' + escHtml(FV.target || '') + '"') + fld('fo-u-tol', T('Tolerance ± (g)'), 'inputmode="decimal" required value="' + escHtml(FV.tol || '') + '"') + '</div>' + weightField('fo-u-w', 'Net weight') +
      '<label class="kx-check"><input id="fo-u-seal" type="checkbox"> ' + escHtml(T('Sealed / capped / tamper seal')) + '</label>' + btn('', escHtml(T('Record unit + print label')), main('unit'), ' type="submit" data-net') + '</form>';
    var scanForm = !(packing && open) ? '' : '<form id="fo-scan">' + fld('fo-scan-u', T('Scan unit label') + ' · ' + open.cartonCode, 'data-scan autocomplete="off"') + btn('', escHtml(T('Add to carton')), main('scan'), ' type="submit" data-net') + '</form>';
    var closeForm = !(packing && open) ? '' : '<form id="fo-close">' + weightField('fo-c-w', 'Carton gross weight') + btn('', escHtml(T('Weigh + close carton')), main('close'), ' type="submit" data-net') + '</form>';
    var openBtn = !(packing && !open) ? '' : btn('fo-open', escHtml(T('Open next carton')), main('open'), ' data-net');
    var finishBtn = !packing ? '' : btn('fo-finish', escHtml(T('Finish packing: print carton labels + packing list')), main('finish'), ' data-net');
    // C28: packed -> the ready-for-despatch shelf. Logistics picks it up from there and checks no carton until it is.
    var shelfForm = !shelfable ? '' : '<form id="fo-shelf">' + fld('fo-shelf-loc', T(s.shelf ? 'Moved it? Scan the new shelf location' : 'Scan the shelf location label'), 'data-scan autocomplete="off"') +
      '<label id="fo-shelf-why-l" hidden><span class="t-cap">' + escHtml(T('The label could not be scanned: why?')) + '</span><input id="fo-shelf-why" class="fld"></label>' + btn('', escHtml(T(s.shelf ? 'Move on the shelf' : 'Put on the despatch shelf')), 'p', ' type="submit" data-net') + '</form>';
    var another = packing && step !== 'unit' ? '<button type="button" id="fo-more-unit" class="kx-b wide">' + escHtml(K.t('pkAnother')) + '</button>' : '';
    var parts = { unit: unitForm, scan: scanForm, close: closeForm, open: openBtn, finish: finishBtn, shelf: shelfForm, done: '' };
    var SAY = { unit: 'pkUnit', open: 'pkOpen', scan: 'pkScan', close: 'pkClose', finish: 'pkFinish', shelf: s.shelf ? 'pkOnShelf' : 'pkShelf', done: 'pkOnShelf' };
    var HELP = { unit: 'hPkUnit', open: 'hPkScan', scan: 'hPkScan', close: 'hPkClose', finish: 'hPkFinish', shelf: 'hPkShelf', done: 'hPkShelf' };
    var ORDER = ['unit', 'open', 'scan', 'close', 'finish', 'shelf'];
    var rest = ['unit', 'open', 'scan', 'close', 'finish'].filter(function (k) { return k !== step && parts[k]; }).map(function (k) { return '<div class="card kx-form">' + parts[k] + '</div>'; }).join('');
    var draw = function () { viewShipment(item, V); };
    K.frame(V, { room: 'pack', count: s.shipmentNo + ' · ' + (s.soNumber || 'Order without a number'), dots: { n: ORDER.length, at: Math.max(0, ORDER.indexOf(step === 'done' ? 'shelf' : step)) },
      say: step === 'done' ? T(shipWord(s.status)) : K.t(SAY[step]), sub: step === 'shelf' || step === 'done' ? (s.shelf ? T('on shelf ' + s.shelf.location) : '') : step === 'scan' ? T('scan units into ' + open.cartonCode) : '',
      help: K.t(HELP[step]), back: function () { FV.shipmentId = null; FV.pkStep = null; viewPacking(item, V); }, redraw: draw,
      body: '<div class="kx-form" id="fo-step" data-step="' + step + '">' + parts[step] + (step === 'unit' ? '' : another) + '</div>',
      more: '<div class="card" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center"><b class="mono">' + escHtml(s.shipmentNo) + '</b> ' + chip(packing ? 'warn' : 'ok', T(shipWord(s.status))) + ' <span class="t-cap">' + escHtml(T('Order')) + ' ' + escHtml(s.soNumber || 'Order without a number') + '</span></div>' +
        rest + '<div class="card">' + table([T('Unit'), T('Lot'), T('Net'), T('Carton')], unitRows) + '</div><div class="card">' + table([T('Carton'), T('Status'), T('Gross')], cartonRows) + '</div>' + stationRow('fo-pk-st', 'packing', 'Packing 1') });
    on('fo-pk-st', 'change', function () { setStation('packing', val('fo-pk-st')); });
    on('fo-more-unit', 'click', function () { FV.pkStep = 'unit'; viewShipment(item, V); });
    var first = step === 'scan' ? 'fo-scan-u' : step === 'shelf' ? 'fo-shelf-loc' : step === 'unit' ? (FV.target ? 'fo-u-w' : 'fo-u-t') : step === 'close' ? 'fo-c-w' : null;
    var fe = first && document.getElementById(first); if (fe) fe.focus();
    var unitW = packing ? bindWeight('fo-u-w', stn) : null;
    var cartonW = open ? bindWeight('fo-c-w', stn) : null;
    on('fo-u', 'submit', async function (e) {
      e.preventDefault();
      var t = W.parseToMg(val('fo-u-t'), 'g'), tol = W.parseToMg(val('fo-u-tol'), 'g');
      if (t === null || tol === null) { toast('Target and tolerance in grams.', 'bad'); return; }
      FV.target = val('fo-u-t'); FV.tol = val('fo-u-tol');
      var w = unitW(); if (!w) return;
      var r = await call('/v1/packing/shipments/' + s.shipmentId + '/units', 'POST', Object.assign({ station: stn(), finishedGoodBatchId: val('fo-u-lot'), targetMg: t, toleranceMg: tol, sealed: document.getElementById('fo-u-seal').checked }, w));
      if (r) { FV.pkStep = null; await handleJobs([r.label]); viewShipment(item, V); }
    });
    on('fo-open', 'click', async function () { if (await call('/v1/packing/shipments/' + s.shipmentId + '/cartons', 'POST')) viewShipment(item, V); });
    on('fo-scan', 'submit', async function (e) {
      e.preventDefault();
      var r = await call('/v1/packing/cartons/' + open.cartonId + '/scan', 'POST', { unitCode: val('fo-scan-u') });
      if (r) { if (window.RaSound) RaSound.play('notify'); viewShipment(item, V); } else if (window.RaSound) RaSound.play('error');
    });
    on('fo-close', 'submit', async function (e) {
      e.preventDefault(); var w = cartonW(); if (!w) return;
      if (await call('/v1/packing/cartons/' + open.cartonId + '/close', 'POST', Object.assign({ station: stn() }, w))) viewShipment(item, V);
    });
    on('fo-finish', 'click', async function () {
      var r = await call('/v1/packing/shipments/' + s.shipmentId + '/finish', 'POST', { station: stn() });
      if (r) { await handleJobs(r.cartonLabels.concat([r.packingList])); toast('Packed. Put it on the despatch shelf: scan the shelf location.', 'good'); viewShipment(item, V); }
    });
    on('fo-shelf', 'submit', async function (e) {
      e.preventDefault();
      var inp = document.getElementById('fo-shelf-loc'), source = inp.getAttribute('data-scan-source') || 'typed', whyL = document.getElementById('fo-shelf-why-l');
      if (source === 'typed' && whyL.hidden) { whyL.hidden = false; document.getElementById('fo-shelf-why').focus(); toast('A typed location needs a reason.', 'bad'); return; }
      var r = await call('/v1/packing/shipments/' + s.shipmentId + '/shelf', 'POST', { location: inp.value.trim(), source: source, reason: val('fo-shelf-why') });
      if (r) { toast(r.shipmentNo + ' is on shelf ' + r.location + (r.movedFrom ? ' (moved from ' + r.movedFrom + ')' : '') + '. It is on the logistics queue.', 'good'); viewShipment(item, V); }
    });
  }

  /* ── Logistics station: Dispatch (FLOOR-KIOSK) ───────────────────────────────────────────
   * The same kiosk step. With no shipment chosen: the list of what waits to ship. With one chosen, the next
   * thing from where the shipment stands:
   *   scan each carton -> print the documents -> scan the courier slip (AWB) -> who took it (hand over).
   * The same calls and fields as before, each with its id; the server still refuses what is out of order and
   * its words are shown. The other actions, the documents on file, the exceptions and the list are under "More". */
  async function viewLogistics(item, V) {
    var K = KX();
    var stn = function () { return val('fo-lg-st') || station('logistics', 'Logistics 1'); };
    var q = await call('/v1/logistics/queue'); if (!q) { V.innerHTML = errBox(T('The logistics queue is not available.')); return; }
    var couriers = (await call('/v1/couriers')) || { items: [] };
    var list = q.items || [];
    var cur = list.filter(function (s) { return s.shipmentId === FV.lgId; })[0];
    var TONE = { PACKED: 'warn', DOCS_READY: 'warn', AWB_ASSIGNED: 'ok', HOLD: 'bad' };
    var rows = list.map(function (s) { return '<tr' + (cur && cur.shipmentId === s.shipmentId ? ' style="background:var(--panel-2)"' : '') + '><td class="mono">' + escHtml(s.shipmentNo) + '</td><td>' + escHtml(s.soNumber || '') + '</td><td>' + chip(TONE[s.status] || 'neutral', T(shipWord(s.status))) + (s.holdReason ? '<div class="t-cap">' + escHtml(s.holdReason) + '</div>' : '') + '</td><td class="mono">' + (s.shelf ? escHtml(s.shelf) : chip('bad', T('Not on the shelf'))) + '</td><td>' + s.cartonsChecked + ' / ' + (s.cartonCount || 0) + '</td><td>' + escHtml(s.awb || '') + '</td><td>' + btn('', escHtml(T('Work on it')), cur ? 'sm' : 'p', ' data-lg="' + s.shipmentId + '" style="width:auto!important"') + '</td></tr>'; });
    var waiting = '<div class="card" id="fo-lg-wait">' + table([T('Shipment'), T('Order'), T('Status'), T('Shelf'), T('Cartons'), T('AWB'), ''], rows) + '</div>';
    var shipped = FV.shipped ? '<div class="card" id="fo-lg-shipped"><div class="card-hd"><h2>' + escHtml(K.t('lgShipped')) + '</h2><span class="n mono">' + escHtml(FV.shipped.code) + '</span></div>' + stepButtons('fo-lg-shp', FV.shipped) + '</div>' : '';
    var draw = function () { viewLogistics(item, V); };
    var wire = function () {
      on('fo-lg-st', 'change', function () { setStation('logistics', val('fo-lg-st')); });
      V.querySelectorAll('[data-lg]').forEach(function (b) { b.addEventListener('click', function () { FV.lgId = b.getAttribute('data-lg'); viewLogistics(item, V); }); });
    };
    if (!cur) {
      K.frame(V, { room: 'ship', list: true, count: K.t('lgStation') + ' · ' + station('logistics', 'Logistics 1'), say: list.length ? K.t('lgChoose') : K.t('lgNone'), help: K.t('hLgChoose'), redraw: draw,
        // one shipment, one large button (seven columns did not fit a tablet's pane, and the button fell off a phone)
        body: '<div class="kx-list kx-form">' + shipped + (list.length ? '<div class="kx-tiles" id="fo-lg-list">' + list.map(function (s) {
          return '<button type="button" class="kx-tile" data-lg="' + s.shipmentId + '"><b>' + escHtml(s.shipmentNo) + '</b><span>' + escHtml(s.soNumber || '') + ' · ' + escHtml(T(shipWord(s.status))) + '<br>' +
            escHtml(s.shelf ? s.shelf : T('Not on the shelf')) + ' · ' + s.cartonsChecked + ' / ' + (s.cartonCount || 0) + (s.holdReason ? '<br>' + escHtml(s.holdReason) : '') + '</span></button>';
        }).join('') + '</div>' : '') + '</div>', more: stationRow('fo-lg-st', 'logistics', 'Logistics 1') });
      wire(); return;
    }
    // COMPLIANCE-DOCS-IN: the documents RAW OS issued for this shipment's lots, products and order. Facts only:
    // a lot with no COA on file says so; nothing here says a document is not needed.
    var comp = await call('/v1/logistics/shipments/' + cur.shipmentId + '/compliance');
    var compHtml = !comp ? '' : '<div class="card t-cap" id="fo-lg-comp"><b>Compliance documents from RAW OS</b><br>' +
      (comp.documents.length ? comp.documents.map(function (d) { return escHtml(d.label) + ': <span class="mono">' + escHtml(d.documentNumber) + '</span> v' + d.version + (d.batchNumber ? ' · lot ' + escHtml(d.batchNumber) : d.sku ? ' · ' + escHtml(d.sku) : '') + (d.url ? ' · <a href="' + escHtml(d.url) + '" target="_blank" rel="noopener noreferrer">open</a>' : ''); }).join('<br>') : 'None on file for this shipment.') +
      comp.lotsWithoutCoa.map(function (l) { return '<br>' + chip('warn', 'No COA on file for lot ' + l); }).join('') +
      comp.withdrawn.map(function (n) { return '<br>' + chip('bad', n + ' was withdrawn: do not pack it'); }).join('') + '</div>';
    var total = cur.cartonCount || 0;
    var step = cur.status === 'HOLD' ? 'held' : cur.cartonsChecked < total ? 'cartons' : cur.status === 'PACKED' ? 'docs' : cur.status === 'DOCS_READY' && !cur.awb ? 'awb' : 'hand';
    var main = function (k) { return step === k ? 'p' : 'sm'; };
    var cOpts = couriers.items.map(function (c) { return [c.provider, c.displayName]; });
    var parts = {
      cartons: '<form id="fo-lg-c">' + fld('fo-lg-cc', T('Scan carton label'), 'data-scan autocomplete="off"') + btn('', escHtml(T('Check carton')), main('cartons'), ' type="submit" data-net') + '</form>',
      docs: btn('fo-lg-docs', escHtml(T('Generate + print documents')), main('docs'), ' data-net'),
      awb: '<form id="fo-lg-awb"><div class="kx-cells">' + (cOpts.length ? sel('fo-lg-cr', T('Courier'), cOpts, cur.courierCode || cOpts[0][0]) : fld('fo-lg-cr', 'Courier code', 'placeholder="from the transporter list"')) + fld('fo-lg-awbv', T('AWB (scan or type)'), 'data-scan autocomplete="off" value="' + escHtml(cur.awb || '') + '"') + '</div>' + btn('', escHtml(T('Save AWB + print courier label')), main('awb'), ' type="submit" data-net') + '</form>',
      hand: '<form id="fo-lg-ho">' + fld('fo-lg-to', T('Handed to (courier person)'), 'autocomplete="off"') + btn('', escHtml(T('Handed over')), main('hand'), ' type="submit" data-net') + '</form>',
      held: ''
    };
    var exc = '<div class="card kx-form" id="fo-lg-exc"><div style="display:flex;gap:8px;flex-wrap:wrap">' + btn('', escHtml(T('Courier did not come')), 'sm', ' data-ex="COURIER_NO_SHOW" data-net') + btn('', escHtml(T('Carton damaged')), 'sm', ' data-ex="CARTON_DAMAGED" data-net') + btn('', escHtml(T('Address does not match')), 'sm', ' data-ex="ADDRESS_MISMATCH" data-net') + '</div></div>';
    var release = cur.status === 'HOLD' ? btn('', escHtml(T('Release hold')), 'p', ' data-ex="RELEASE_HOLD" data-net') : '';
    var docsOn = cur.docs ? '<div class="card t-cap" id="fo-lg-doclist">' + cur.docs.map(function (d) { return escHtml(shipWord(d.type)) + (d.blanks && d.blanks.length ? ' (blank: ' + escHtml(d.blanks.map(fieldWords).join(', ')) + ')' : '') + (d.note ? ': ' + escHtml(d.note) : ''); }).join('<br>') + '</div>' : '';
    var where = (cur.shelf ? T('on shelf ' + cur.shelf) : K.t('lgNoShelf')) + ' · ' + T(cur.cartonsChecked + ' of ' + total + ' cartons scanned');
    var SAY = { cartons: 'lgCartons', docs: 'lgDocs', awb: 'lgAwb', hand: 'lgHand', held: 'lgHeld' }, HELP = { cartons: 'hLgCartons', docs: 'hLgDocs', awb: 'hLgAwb', hand: 'hLgHand', held: 'hLgChoose' };
    var ORDER = ['cartons', 'docs', 'awb', 'hand'];
    K.frame(V, { room: 'ship', count: cur.shipmentNo + ' · ' + (cur.soNumber || ''), dots: { n: ORDER.length, at: Math.max(0, ORDER.indexOf(step)) }, say: K.t(SAY[step]), sub: step === 'held' ? (cur.holdReason || '') : where, alarm: step === 'held',
      help: K.t(HELP[step]), back: function () { FV.lgId = null; viewLogistics(item, V); }, redraw: draw,
      body: '<div class="kx-form" id="fo-step" data-step="' + step + '">' + (step === 'held' ? release : parts[step]) + '</div>',
      more: ORDER.filter(function (k) { return k !== step; }).map(function (k) { return '<div class="card kx-form">' + parts[k] + '</div>'; }).join('') + docsOn + compHtml + exc + shipped + waiting + stationRow('fo-lg-st', 'logistics', 'Logistics 1') });
    wire();
    var first = step === 'cartons' ? 'fo-lg-cc' : step === 'awb' ? 'fo-lg-awbv' : step === 'hand' ? 'fo-lg-to' : null;
    var fe = first && document.getElementById(first); if (fe) fe.focus();
    var awbTyped = true;
    on('fo-lg-awbv', 'keydown', function (e) { if (e.key && e.key.length === 1 && e.timeStamp - (FV.lastKey || 0) < 30) awbTyped = false; FV.lastKey = e.timeStamp; });
    on('fo-lg-c', 'submit', async function (e) { e.preventDefault(); var r = await call('/v1/logistics/shipments/' + cur.shipmentId + '/cartons/scan', 'POST', { cartonCode: val('fo-lg-cc') }); if (r) { toast(r.checked + ' of ' + r.total + ' cartons' + (r.complete ? ': all here.' : '.'), 'good'); viewLogistics(item, V); } });
    on('fo-lg-docs', 'click', async function () {
      var r = await call('/v1/logistics/shipments/' + cur.shipmentId + '/documents', 'POST', { station: stn() }); if (!r) return;
      var jobs = []; for (var i = 0; i < r.printJobs.length; i++) { if (r.printJobs[i].status === 'browser') jobs.push((await call('/v1/print-jobs?subjectRef=' + encodeURIComponent(r.printJobs[i].subjectRef))).items[0]); }
      await handleJobs(jobs); viewLogistics(item, V);
    });
    on('fo-lg-awb', 'submit', async function (e) {
      e.preventDefault();
      var r = await call('/v1/logistics/shipments/' + cur.shipmentId + '/awb', 'POST', { station: stn(), courierCode: val('fo-lg-cr'), awb: val('fo-lg-awbv'), source: awbTyped ? 'typed' : 'scan' });
      if (r) { if (r.courierLabel.status === 'browser') await handleJobs([(await call('/v1/print-jobs?subjectRef=' + encodeURIComponent(r.shipment.awb))).items[0]]); viewLogistics(item, V); }
    });
    on('fo-lg-ho', 'submit', async function (e) {
      e.preventDefault();
      var to = val('fo-lg-to');
      var r = await call('/v1/logistics/shipments/' + cur.shipmentId + '/handover', 'POST', { handedTo: to });
      if (r) {
        toast('Handed over. Tracking goes to RAW OS with the AWB.', 'good');
        // SCAN-11: the SHIPPED label, printed at handover; reprintable from the card that stays on screen.
        FV.shipped = { labelKind: 'shipped', subjectRef: cur.awb || cur.shipmentNo, code: cur.awb || cur.shipmentNo, title: 'SHIPPED', station: stn(),
          lines: [['Order', cur.soNumber], ['Shipment', cur.shipmentNo], ['AWB', cur.awb], ['Cartons', cur.cartonCount], ['Handed to', to]] };
        await stepPrint(FV.shipped);
        FV.lgId = null; viewLogistics(item, V);
      }
    });
    V.querySelectorAll('[data-ex]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var kind = b.getAttribute('data-ex'), body = { kind: kind, station: stn() };
        if (kind === 'CARTON_DAMAGED') { var a = await ask('Carton damaged', 'It goes back to packing.', [{ n: 'c', l: 'Carton (scan or type its code)', req: true }], 'Back to packing'); if (!a) return; body.cartonCode = a.c; }
        if (kind === 'ADDRESS_MISMATCH') { var a2 = await ask('Address does not match', 'The shipment is held and Sales / CRM are alerted.', [{ n: 'n', l: 'What does not match', req: true }], 'Hold'); if (!a2) return; body.note = a2.n; }
        if (await call('/v1/logistics/shipments/' + cur.shipmentId + '/exception', 'POST', body)) viewLogistics(item, V);
      });
    });
  }

  /* ── Couriers ────────────────────────────────────────────────────────────────────────────── */
  async function viewCouriers(item, V) {
    var d = await call('/v1/couriers'); if (!d) { V.innerHTML = errBox('Couriers are not available.'); return; }
    var canWrite = can('platform:courier_connector:write');
    var HT = { ok: 'ok', error: 'bad', no_adapter: 'warn', unknown: 'neutral' };
    var list = d.items || [];
    V.innerHTML = (canWrite ? card('Add a courier', 'manual AWB works for every courier; a connector adds booking and tracking when an integration exists', '<form id="fo-cr">' + grid([fld('fo-cr-p', 'Code', 'placeholder="delhivery" required'), fld('fo-cr-n', 'Name', 'placeholder="Delhivery" required'), fld('fo-cr-pat', 'AWB format (pattern, optional)', 'placeholder="\\d{13}"'), fld('fo-cr-t', 'Tracking address with {awb} (optional)', 'placeholder="https://…/{awb}"'), btn('', 'Save', 'p', ' type="submit"')]) + '</form>') : '') +
      card('Couriers', list.length + '', table(['Courier', 'Mode', 'Connection', 'AWB format', 'Last sync', ''], list.map(function (c, i) {
        return '<tr><td>' + escHtml(c.displayName) + ' <span class="t-cap mono">' + escHtml(c.provider) + '</span></td><td>' + chip(c.mode === 'off' ? 'neutral' : 'ok', c.mode) + '</td><td>' + chip(HT[c.health] || 'neutral', c.connected ? 'connected' : 'not connected') + '<div class="t-cap">' + escHtml(c.healthNote || '') + '</div></td><td class="mono">' + escHtml(c.awbPattern || 'any') + '</td><td>' + escHtml(when(c.lastSyncAt)) + '</td><td style="white-space:nowrap">' +
          (canWrite ? btn('', c.connected ? 'Reconnect' : 'Connect', 'sm', ' data-cn="' + i + '"') + ' ' + (c.connected ? btn('', 'Test', 'sm', ' data-ts="' + i + '"') + ' ' + btn('', 'Disconnect', 'sm', ' data-dc="' + i + '"') + ' ' : '') + (c.hasIntegration ? sel('fo-md-' + i, 'Mode', [['off', 'Off'], ['test', 'Test'], ['live', 'Live']], c.mode) : '') : '') + '</td></tr>';
      })));
    on('fo-cr', 'submit', async function (e) { e.preventDefault(); if (await call('/v1/couriers/' + encodeURIComponent(val('fo-cr-p').toLowerCase()), 'PUT', { displayName: val('fo-cr-n'), awbPattern: val('fo-cr-pat'), trackingUrlTemplate: val('fo-cr-t') })) viewCouriers(item, V); });
    V.querySelectorAll('[data-cn]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var c = list[Number(b.getAttribute('data-cn'))];
        var a = await ask('Connect ' + c.displayName, 'The key is sealed on the server and never shown again.', [{ n: 'k', l: 'API key or login token', req: true }], 'Connect');
        if (!a) return;
        var r = await call('/v1/couriers/' + c.provider + '/connect', 'POST', { credentials: { apiKey: a.k } }); if (r) { toast(r.healthNote || 'Saved.', r.health === 'ok' ? 'good' : 'warn'); viewCouriers(item, V); }
      });
    });
    V.querySelectorAll('[data-ts]').forEach(function (b) { b.addEventListener('click', async function () { var r = await call('/v1/couriers/' + list[Number(b.getAttribute('data-ts'))].provider + '/test', 'POST'); if (r) { toast(r.healthNote || r.health, r.health === 'ok' ? 'good' : 'warn'); viewCouriers(item, V); } }); });
    V.querySelectorAll('[data-dc]').forEach(function (b) { b.addEventListener('click', async function () { if (await sure('Disconnect? The stored credentials are deleted.', 'Disconnect') && await call('/v1/couriers/' + list[Number(b.getAttribute('data-dc'))].provider + '/disconnect', 'POST')) viewCouriers(item, V); }); });
    list.forEach(function (c, i) { on('fo-md-' + i, 'change', async function () { await call('/v1/couriers/' + c.provider + '/mode', 'POST', { mode: val('fo-md-' + i) }); viewCouriers(item, V); }); });
  }

  /* ── Floor board (TV) ────────────────────────────────────────────────────────────────────── */
  function boardHtml(b, big) {
    // WALK2-RP-20: on a 4K TV the board was 280px cards of 16px text in a corner. TV mode scales with the
    // screen width (3x at 3840) and alerts name their station (two looked identical).
    var f = big ? Math.max(1.6, Math.min(3, (window.innerWidth || 1280) / 1280)) : 1;
    var h = function (t) { return '<h2 style="font:600 ' + (20 * f) + 'px/1.2 var(--font-ui);margin:0 0 8px">' + escHtml(t) + '</h2>'; };
    var STAGE = { PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix' };
    var q = (b.queue || []).map(function (j) { return '<div style="display:flex;justify-content:space-between;gap:10px;padding:8px 10px;background:var(--panel-2);border-radius:8px;font-size:' + (16 * f) + 'px"><b class="mono">' + escHtml(j.jobNo) + '</b><span>' + escHtml(STAGE[j.stage] || j.stage) + '</span><span class="t-cap">' + escHtml(j.orderRef || '') + (j.expedite ? ' · URGENT' : '') + '</span></div>'; }).join('') || '<div class="t-cap" style="font-size:' + (14 * f) + 'px">Queue empty.</div>';
    var m = (b.maceration || []).map(function (r) { return '<div style="padding:8px 10px;background:var(--panel-2);border-radius:8px;font-size:' + (16 * f) + 'px"><b class="mono">' + escHtml(r.batchNumber || '') + '</b> <span style="float:right">' + escHtml(r.boardLabel || r.label) + '</span><div class="t-cap">' + (r.overMax ? 'PAST MAXIMUM' : r.readyForQc2 ? 'Ready for QC 2' : r.freezeDue && r.day >= r.needDays ? 'Freeze step due' : 'ends ' + escHtml(when(r.endsAt))) + '</div></div>'; }).join('') || '<div class="t-cap" style="font-size:' + (14 * f) + 'px">Nothing macerating.</div>';
    var qb = b.qcBacklog || {}, q2 = qb.qc2Ready || [], pq = qb.packagingQc || [];
    var qc = '<div style="font-size:' + (16 * f) + 'px">QC 2 ready: <b>' + q2.length + '</b> ' + escHtml(q2.join(', ')) + '<br>Packaging QC waiting: <b>' + pq.length + '</b> ' + escHtml(pq.slice(0, 8).join(', ')) + '</div>';
    var sh = b.shipments || {};
    // FLOOR-2 (F7): the FG rack by zone. The colour NAME and initials sit beside the swatch, so a
    // colour-blind reader and a black-and-white screen get the same answer.
    var fr = (b.fgRack || []).map(function (x) {
      return '<div style="display:flex;gap:10px;align-items:center;padding:8px 10px;background:var(--panel-2);border-radius:8px;font-size:' + (16 * f) + 'px;border-left:' + Math.round(10 * f) + 'px solid ' + escHtml(x.colourHex || 'var(--line)') + '">' +
        '<b class="mono">' + escHtml(x.batchNumber || '') + '</b><span style="margin-left:auto" class="fo-zone"><b class="mono">' + escHtml(x.zoneCode || 'No zone') + '</b> ' +
        (x.colourName ? escHtml(x.colourName) + ' <b class="mono">(' + escHtml(x.initials) + ')</b>' : '<span class="t-cap">no colour set</span>') + '</span>' +
        '<span class="t-cap">' + escHtml((x.state === 'GOING' ? 'to ' : '') + (x.bin || '')) + '</span></div>';
    }).join('') || '<div class="t-cap" style="font-size:' + (14 * f) + 'px">Nothing on the FG rack.</div>';
    var al = (b.alerts || []).map(function (a) { return '<div style="padding:8px 10px;border-left:6px solid var(--bad,#c33);background:var(--panel-2);border-radius:6px;font-size:' + (15 * f) + 'px"><b>' + escHtml(a.title) + (a.station ? ' · ' + escHtml(a.station) : '') + '</b><div class="t-cap" style="font-size:' + (13 * f) + 'px">' + escHtml(a.body || '') + '</div></div>'; }).join('');
    return '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(' + Math.round(280 * f) + 'px,1fr));gap:' + Math.round(14 * f) + 'px;padding:' + (big ? Math.round(20 * f) : 0) + 'px">' +
      '<div class="card"><div class="card-bd">' + h('Floor queue') + '<div style="display:grid;gap:6px">' + q + '</div></div></div>' +
      '<div class="card"><div class="card-bd">' + h('Maceration') + '<div style="display:grid;gap:6px">' + m + '</div></div></div>' +
      '<div class="card"><div class="card-bd">' + h('QC backlog') + qc + h('Shipping') + '<div style="font-size:' + (16 * f) + 'px">Packing ' + (sh.PACKING || 0) + ' · Packed ' + (sh.PACKED || 0) + ' · Docs ready ' + (sh.DOCS_READY || 0) + ' · AWB ' + (sh.AWB_ASSIGNED || 0) + ' · Held ' + (sh.HOLD || 0) + '</div></div></div>' +
      '<div class="card" id="fo-fgrack"><div class="card-bd">' + h('FG rack by zone') + '<div style="display:grid;gap:6px">' + fr + '</div></div></div>' +
      (al ? '<div class="card" style="grid-column:1/-1"><div class="card-bd">' + h('Alerts') + '<div style="display:grid;gap:6px">' + al + '</div></div></div>' : '') +
      '</div><div class="t-cap" style="padding:0 ' + (big ? Math.round(20 * f) : 0) + 'px;font-size:' + (13 * f) + 'px">Updated ' + escHtml(when(b.at)) + '</div>';
  }
  async function viewBoard(item, V) {
    clearTimeout(FV.boardTimer);
    var k = kiosk();
    var b = await call('/v1/floor/display' + (k && k.station ? '?station=' + encodeURIComponent(k.station) : ''));
    if (st.nav !== 'floorboard') return;
    if (!b) { V.innerHTML = errBox('The floor board is not available.'); }
    else V.innerHTML = '<div style="display:flex;justify-content:flex-end;margin-bottom:8px">' + btn('fo-tv', 'TV mode (full screen)', 'sm') + '</div>' + boardHtml(b, false);
    on('fo-tv', 'click', function () { location.hash = 'floorboard=tv'; enterBoardTv(); });
    FV.boardTimer = setTimeout(function () { if (st.nav === 'floorboard') viewBoard(item, V); }, 15000);
  }
  function enterBoardTv() {
    if (FV.tvHost) return;
    var h = document.createElement('div'); h.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:var(--bg,#EDEDEB);overflow:auto';
    document.body.appendChild(h); FV.tvHost = h;
    try { var fs = document.documentElement.requestFullscreen && document.documentElement.requestFullscreen(); if (fs && fs.catch) fs.catch(function () {}); } catch (e) { /* not allowed without a gesture */ }
    // WALK2-RP-3: the TV read the whole floor even on a station's paired display (viewBoard asks for its
    // station), and a failed read left a blank screen, or the last board with nothing saying it was old.
    var tick = async function () {
      var k = kiosk();
      var b = await call('/v1/floor/display' + (k && k.station ? '?station=' + encodeURIComponent(k.station) : ''));
      if (!FV.tvHost) return;
      if (b) FV.tvHost.innerHTML = boardHtml(b, true);
      else {
        var note = '<div id="fo-tv-stale" role="alert" style="margin:20px;padding:14px 18px;border-left:8px solid var(--bad,#c33);background:var(--panel-2);font:600 24px/1.3 var(--font-ui)">The floor board did not update. Showing the last one; trying again every 15 seconds.</div>';
        var old = FV.tvHost.querySelector('#fo-tv-stale'); if (old) old.remove();
        if (FV.tvHost.innerHTML) FV.tvHost.insertAdjacentHTML('afterbegin', note);
        else FV.tvHost.innerHTML = note.replace('Showing the last one; trying', 'Trying');
      }
      FV.tvTimer = setTimeout(tick, 15000);
    };
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape' && FV.tvHost) { FV.tvHost.remove(); FV.tvHost = null; clearTimeout(FV.tvTimer); document.removeEventListener('keydown', esc); } });
    tick();
  }

  /* ── SCAN-9: one Print / Reprint for every step of both flows ─────────────────────────────
   * Owner: every step prints its label, every label carries both codes, a reprint needs a reason and
   * says REPRINT. Each step's label is a print job (one template, rendered by the station printer's
   * agent, or in the browser when none is paired), so Print queue shows its history and a reprint is
   * logged with the person and the reason. spec: { labelKind, subjectRef, code, title, lines, size?,
   * station?, defaultStation? }. The code is the opaque id the NEXT step scans. */
  var STEP = {}, stepSeq = 0;
  function stepStation(o) { var k = kiosk(); return o.station || (k && k.station) || o.defaultStation || 'Office'; }
  async function stepPrint(o) {
    var job = await call('/v1/print-jobs', 'POST', { station: stepStation(o), labelKind: o.labelKind, subjectRef: o.subjectRef || o.code, size: o.size || '100x50',
      content: { brand: 'RESEARCH-LED AROMA WORKS', title: o.title, lines: o.lines || [], code: o.code, footer: o.footer } });
    if (!job) return null;
    await handleJobs([job]);
    return job;
  }
  async function stepReprint(o) {
    var list = await call('/v1/print-jobs?subjectRef=' + encodeURIComponent(o.subjectRef || o.code)); if (!list) return null;
    var last = (list.items || []).filter(function (j) { return j.labelKind === o.labelKind; })[0];
    if (!last) { toast('Nothing printed yet for ' + (o.subjectRef || o.code) + '. Press Print first.', 'warn'); return null; }
    var v = await ask('Reprint ' + o.title, 'A duplicate label is a recall risk, so the reprint says REPRINT and is logged with your name.', [{ n: 'reason', l: 'Why reprint?', req: true }], 'Reprint');
    if (!v) return null;
    var job = await call('/v1/print-jobs/' + last.printJobId + '/reprint', 'POST', { reason: v.reason });
    if (!job) return null;
    await handleJobs([job]);
    return job;
  }
  /** Print + Reprint buttons as HTML, for any view; `id` names them (id-print, id-reprint). */
  function stepButtons(id, o) {
    var key = 's' + (++stepSeq); STEP[key] = o;
    return '<span class="ra-step-print" style="display:inline-flex;gap:6px;flex-wrap:wrap">' +
      btn(id + '-print', 'Print ' + escHtml(o.title), 'sm', ' data-step-print="' + key + '"') + btn(id + '-reprint', 'Reprint', 'sm', ' data-step-reprint="' + key + '"') + '</span>';
  }
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('[data-step-print],[data-step-reprint]'); if (!t) return;
    var o = STEP[t.getAttribute('data-step-print') || t.getAttribute('data-step-reprint')]; if (!o) return;
    e.preventDefault();
    (t.hasAttribute('data-step-print') ? stepPrint : stepReprint)(o);
  });
  window.RA.stepPrint = stepPrint; window.RA.stepReprint = stepReprint; window.RA.stepButtons = stepButtons;
  // C25d: a label the server already queued (READY FOR QC, the QC 1 rack): print it here if no printer took it.
  window.RA.printJobs = handleJobs;

  /* ── C25f: customer returns at the factory (the flow in reverse) ─────────────────────────────
   * A return RAC OS authorised arrives over the bridge. The parcel is received by scanning its return
   * number or waybill; each line is decided after reading the lot label on the container: RESTOCK (back
   * into the lot's stock), QUARANTINE or SCRAP (each with a reason). Every step prints its label. */
  var RET_STATE = { AWAITING: ['warn', 'Expected'], RECEIVED: ['warn', 'Received: inspect each line'], DONE: ['ok', 'Done'] };
  function typedWhy(inputId, whyLabelId, whyId) {
    var inp = document.getElementById(inputId), src = inp ? (inp.getAttribute('data-scan-source') || 'typed') : 'typed', l = document.getElementById(whyLabelId);
    if (inp && inp.value.trim() && src === 'typed' && l && l.hidden) { l.hidden = false; document.getElementById(whyId).focus(); toast('A typed code needs a reason.', 'bad'); return null; }
    return src;
  }
  async function viewReturns(item, V) {
    var d = await call('/v1/returns'); if (!d) { V.innerHTML = errBox('Returns are not available.'); return; }
    var list = d.items || [], open = list.filter(function (r) { return r.state !== 'DONE'; });
    var cur = list.filter(function (r) { return r.returnId === FV.retId; })[0] || null;
    var lineForm = function (l) {
      if (l.outcome) return chip(l.outcome.kind === 'RESTOCK' ? 'ok' : l.outcome.kind === 'SCRAP' ? 'bad' : 'warn', l.outcome.kind + (l.outcome.lot ? ' · lot ' + l.outcome.lot : '') + (l.outcome.reason ? ' · ' + l.outcome.reason : ''));
      if (!cur || cur.state === 'AWAITING') return chip('neutral', 'Receive the parcel first');
      var k = l.returnLineId;
      return '<form data-insp="' + escHtml(k) + '">' + grid([fld('fo-rt-lot-' + k, 'Lot label on the container', 'data-scan autocomplete="off"'),
        '<label id="fo-rt-why-l-' + k + '" hidden><span class="t-cap">The label could not be scanned: why?</span><input id="fo-rt-why-' + k + '" class="fld"></label>',
        sel('fo-rt-out-' + k, 'Outcome', [['RESTOCK', 'Restock (back into the lot)'], ['QUARANTINE', 'Quarantine'], ['SCRAP', 'Scrap']], 'RESTOCK'),
        fld('fo-rt-rsn-' + k, 'Reason (quarantine or scrap)', 'autocomplete="off"'), btn('', 'Decide + print label', 'p', ' type="submit" data-net')]) + '</form>';
    };
    var work = cur ? card('Return ' + cur.returnNumber, (RET_STATE[cur.state] || ['', cur.state])[1] + (cur.orderRef ? ' · order ' + cur.orderRef : '') + (cur.awb ? ' · waybill ' + cur.awb : ''),
      table(['Line', 'SKU', 'Lot on the return', 'Qty', 'Decision'], cur.lines.map(function (l) {
        return '<tr><td class="mono">' + escHtml(l.code) + '</td><td>' + escHtml(l.sku || '—') + '</td><td class="mono">' + escHtml(l.lotRef || 'Not named: read the container') + '</td><td>' + escHtml(l.qty + ' ' + l.uom) + '</td><td>' + lineForm(l) + '</td></tr>';
      }))) : '';
    V.innerHTML = card('Receive a return', 'scan the return number or the waybill on the parcel',
      '<form id="fo-rt-rcv">' + grid([fld('fo-rt-code', 'Return number or waybill', 'data-scan autocomplete="off" autofocus'),
        '<label id="fo-rt-rwhy-l" hidden><span class="t-cap">The label could not be scanned: why?</span><input id="fo-rt-rwhy" class="fld"></label>', btn('', 'Receive', 'p', ' type="submit" data-net')]) + '</form>') +
      work + card('Returns', open.length + ' open', table(['Return', 'Order', 'State', 'Lines', ''], list.map(function (r) {
        var st = RET_STATE[r.state] || ['neutral', r.state];
        return '<tr><td class="mono">' + escHtml(r.returnNumber) + '</td><td>' + escHtml(r.orderRef || '') + '</td><td>' + chip(st[0], st[1]) + '</td><td>' + r.lines.length + '</td><td>' + btn('', 'Open', 'sm', ' data-ret="' + escHtml(r.returnId) + '"') + '</td></tr>';
      })));
    on('fo-rt-rcv', 'submit', async function (e) {
      e.preventDefault();
      var src = typedWhy('fo-rt-code', 'fo-rt-rwhy-l', 'fo-rt-rwhy'); if (!src) return;
      var r = await call('/v1/returns/receive', 'POST', { code: val('fo-rt-code'), source: src, reason: val('fo-rt-rwhy') });
      if (r) { await handleJobs([r.label]); toast(r.returnNumber + ' received. Inspect each line.', 'good'); FV.retId = r.returnId; viewReturns(item, V); }
    });
    V.querySelectorAll('[data-ret]').forEach(function (b) { b.addEventListener('click', function () { FV.retId = b.getAttribute('data-ret'); viewReturns(item, V); }); });
    V.querySelectorAll('[data-insp]').forEach(function (f) { f.addEventListener('submit', async function (e) {
      e.preventDefault();
      var k = f.getAttribute('data-insp');
      var src = typedWhy('fo-rt-lot-' + k, 'fo-rt-why-l-' + k, 'fo-rt-why-' + k); if (!src) return;
      var outcome = val('fo-rt-out-' + k), why = val('fo-rt-why-' + k), rsn = val('fo-rt-rsn-' + k);
      var r = await call('/v1/returns/lines/' + k + '/inspect', 'POST', { outcome: outcome, lot: val('fo-rt-lot-' + k), source: src, reason: [rsn, why].filter(Boolean).join(' · ') });
      if (r) { await handleJobs([r.label]); toast(r.line + ': ' + r.outcome + (r.restockedQty ? ' · ' + r.restockedQty + ' ' + r.uom + ' back in lot ' + r.lot : '') + '.', 'good'); viewReturns(item, V); }
    }); });
  }

  window.RA.registerViews({
    __returns__: viewReturns,
    __devices__: viewDevices, __printq__: viewPrintQueue, __maceration__: viewMaceration, __packing__: viewPacking,
    __logistics__: viewLogistics, __couriers__: viewCouriers, __floorboard__: viewBoard
  });

  /* ── kiosk lock mode ─────────────────────────────────────────────────────────────────────── */
  function kiosk() { try { var k = JSON.parse(localStorage.getItem('ra.kiosk') || 'null'); return k && k.station && k.screen ? k : null; } catch (e) { return null; } }
  window.RA.floorKiosk = kiosk;
  var wasOff = false;
  function netBanner() {
    var b = document.getElementById('fo-net');
    var off = !navigator.onLine || window.RA_REACH === false;
    // DV-3: back after an outage. Nothing was queued, so the floor is told to press again what it pressed.
    if (wasOff && !off) toast('The connection is back. Anything pressed while it was down was not saved: do it again.', 'good');
    wasOff = off;
    if (off) {
      if (!b) { b = document.createElement('div'); b.id = 'fo-net'; b.setAttribute('role', 'alert'); b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483600;padding:10px 16px;background:#b3261e;color:#fff;font:600 16px/1.3 var(--font-ui);text-align:center'; document.body.appendChild(b); }
      // RP-NEW-UI: on a kiosk the line sits in the page under the station's header, never pinned to the
      // bottom edge of a tablet (rp-new-ui.css .rp-net-top).
      var kh = document.getElementById('ra-kiosk-head');
      if (kh && b.previousElementSibling !== kh) { b.className = 'rp-net-top'; kh.insertAdjacentElement('afterend', b); }
      var msg = NET_DOWN + ' Nothing can be completed until it is back.';
      if (b.textContent !== msg) b.textContent = msg;
    } else if (b) b.remove();
    document.querySelectorAll('[data-net]').forEach(function (x) { if (x.disabled !== off) x.disabled = off; });
  }
  window.addEventListener('online', netBanner); window.addEventListener('offline', netBanner);
  window.addEventListener('ra:reach', netBanner);
  // WALK2-RP-29: offline, the banner rewrote its own text on every mutation, which was itself a mutation:
  // the page spun at 100% CPU and stopped answering. It writes only on a change, and the observer ignores
  // the banner's own nodes.
  new MutationObserver(function (ms) {
    if (navigator.onLine && window.RA_REACH !== false) return;
    for (var i = 0; i < ms.length; i++) { var t = ms[i].target; if (!(t && (t.id === 'fo-net' || (t.closest && t.closest('#fo-net'))))) { netBanner(); return; } }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // WALK2-RP-18: kiosk targets were 52px buttons, 48px fields and 44px header buttons (Ruh, alerts),
  // under the 56px floor for gloved hands. A locked kiosk, and a floor role's own station screens
  // (picker, verifier, mixer, packing, logistics), get 56px on every control.
  var size = document.createElement('style');
  size.textContent = '.ra-kiosk .btn,.ra-kiosk .gbtn,.ra-kiosk button,.ra-floor .btn,.ra-floor .gbtn,.ra-floor button{min-height:56px!important;font-size:17px}' +
    '.ra-kiosk .fld:not([type=checkbox]):not([type=radio]),.ra-kiosk select,.ra-floor .fld:not([type=checkbox]):not([type=radio]),.ra-floor select{min-height:56px!important;font-size:17px}';
  document.head.appendChild(size);
  var FLOOR_ROLES = { picker: 1, verifier: 1, mixer: 1, packing: 1, logistics: 1 };
  setInterval(function () { document.documentElement.classList.toggle('ra-floor', !!(session && st.role && FLOOR_ROLES[st.role])); }, 500);
  var K = kiosk();
  if (K) {
    // The kiosk's own heartbeat (its device token from /pair.html), so Admin sees it online.
    var beat = function () {
      var d; try { d = JSON.parse(localStorage.getItem('ra.device') || 'null'); } catch (e) { d = null; }
      if (d && d.token && navigator.onLine) fetch('/v1/device-agent/heartbeat', { method: 'POST', headers: { 'content-type': 'application/json', 'x-device-token': d.token }, body: '{}' }).catch(function () {});
    };
    beat(); setInterval(beat, 20000); // FLOOR-FIX-6: inside the 60 s offline window
    document.documentElement.classList.add('ra-kiosk');
    var css = document.createElement('style');
    // Kiosk: one station's screen, big touch targets for gloved hands, no rail and no way out.
    // SCAN-8: display:none takes the rail out of the grid, and at >= 1024 px the shell's grid is
    // `0 1fr` (rail folded), so main fell into the 0 px track and a 1024+ tablet showed a blank page.
    // A kiosk has no rail at all: one column. html.ra-kiosk body outranks body.rail-off (both !important).
    css.textContent = '.ra-kiosk .rail,.ra-kiosk nav.rail,.ra-kiosk .dock,.ra-kiosk [data-dock],.ra-kiosk #ra-dock-toggle{display:none!important}' +
      'html.ra-kiosk body .app{grid-template-columns:minmax(0,1fr)!important}html.ra-kiosk body .main{margin-left:0!important}';
    document.head.appendChild(css);
    var lockTries = 0;
    var lockT = setInterval(function () {
      if (++lockTries > 240) { clearInterval(lockT); return; }
      if (!session || !st.role || !ROLES[st.role]) return;
      clearInterval(lockT);
      var R = ROLES[st.role], want = NAV[K.screen];
      if (!want) return;
      R.nav = R.nav.filter(function (n) { return n[0] === K.screen; });
      if (!R.nav.length) { toast('This kiosk is for ' + want[1] + ' at ' + K.station + ', which your role cannot open. Ask an admin.', 'bad'); return; }
      var orig = window.navTo;
      window.navTo = function (k, ref) { if (k !== K.screen) { toast('This tablet is locked to ' + want[1] + ' at ' + K.station + '.', 'warn'); return; } return orig(k, ref); };
      // RP-NEW-UI: the kiosk's own header, as the RAC Console Factory prototype's "09 Floor kiosk" draws it:
      // the mark, the station, the screen and device, who is signed in with a way to sign out, online, the
      // clock. It replaces the desk's top bar and the WALK2-RP-19 tag, which was pinned to the bottom-left
      // corner: on a tablet that is a sticky footer, and it said less than this header does.
      var head = document.createElement('header'); head.id = 'ra-kiosk-head';
      var dv; try { dv = JSON.parse(localStorage.getItem('ra.device') || 'null'); } catch (e) { dv = null; }
      head.innerHTML = '<span class="rp-mark" aria-hidden="true"></span>' +
        '<div class="rp-who"><b>' + escHtml(K.station) + '</b><span>Kiosk · ' + escHtml(want[1]) + (dv && dv.name ? ' · ' + escHtml(dv.name) : '') + ' · ' + escHtml(R.user || '') + '</span></div>' +
        '<span class="rp-on"><span class="rp-dot" data-k-dot></span><span data-k-net>Online</span></span>' +
        '<span class="rp-clock" data-k-clock></span>' +
        '<button type="button" class="rp-pill rp-pill--ghost" id="ra-kiosk-out">Sign out</button>';
      head.querySelector('#ra-kiosk-out').onclick = function () { clearInterval(kT); head.remove(); var o = document.getElementById('ra-logout'); if (o) o.click(); };
      // The shell redraws its frame (#app) after sign-in; the header goes back on top of whatever .main is now.
      var place = function () {
        var main = document.querySelector('#app .main') || document.querySelector('.main');
        if (main && head.parentNode !== main) main.insertBefore(head, main.firstChild);
        else if (main && main.firstChild !== head) main.insertBefore(head, main.firstChild);
      };
      var kTick = function () {
        if (!session) { clearInterval(kT); head.remove(); return; }
        place();
        var on = navigator.onLine, c = head.querySelector('[data-k-clock]');
        head.querySelector('[data-k-dot]').classList.toggle('off', !on); head.querySelector('[data-k-net]').textContent = on ? 'Online' : 'Offline';
        if (c) c.textContent = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      };
      var kT = setInterval(kTick, 1000); kTick();
      orig(K.screen);
      netBanner();
    }, 500);
  }

  // #floorboard=tv (a TV signed in as a person): open the board full screen.
  if (/(?:^|[#&])floorboard=tv/.test(location.hash)) {
    var tvTries = 0;
    var tvT = setInterval(function () { if (++tvTries > 120) { clearInterval(tvT); return; } if (!session || !st.role) return; clearInterval(tvT); enterBoardTv(); }, 500);
  }
})();
