/* RAW AROMA — device pairing page logic (web/pair.html), lane pf-c. External so a strict CSP
 * (script-src 'self') never blocks it.
 *
 * RP-NEW-UI: drawn on RAC OS's new UI (the RAC Console Factory prototype's kiosk pad and TV wall). What a
 * device says to the server is unchanged to the byte: POST /v1/device-agent/pair { code, info: { ua } },
 * then POST heartbeat + GET display every 15 s, and GET me on return, all with the x-device-token header;
 * localStorage 'ra.device' and 'ra.kiosk' keep their shapes. */
  'use strict';
  (function () {
    var KEY = 'ra.device';
    function store() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
    function save(v) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (e) { /* private mode */ } }
    function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function msg(t, cls) { var m = document.getElementById('msg'); m.textContent = t; m.className = 'rp-msg ' + (cls || ''); }
    async function api(method, path, body, token) {
      var r = await fetch(path, { method: method, headers: Object.assign({ 'content-type': 'application/json' }, token ? { 'x-device-token': token } : {}), body: body ? JSON.stringify(body) : undefined });
      var j = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error((j && j.error && j.error.message) || ('Error ' + r.status));
      return j && j.data !== undefined ? j.data : j;
    }
    var SCREEN = { packing: 'Packing station', logistics: 'Logistics station', maceration: 'Maceration', printq: 'Print queue', floorboard: 'Floor board' };

    /* The clock in every header: the floor reads the time off the wall it is looking at. */
    function hhmm() { return new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
    function clocks() { Array.prototype.forEach.call(document.querySelectorAll('[data-clock]'), function (c) { c.textContent = hhmm(); }); }
    clocks(); setInterval(clocks, 10000);

    /* The pad: six boxes mirror #code, which a keyboard, the keypad, a #code= link or a scanner fills. */
    var codeIn = document.getElementById('code');
    function boxes() {
      var v = codeIn.value.replace(/\D/g, '').slice(0, 6); if (v !== codeIn.value) codeIn.value = v;
      Array.prototype.forEach.call(document.querySelectorAll('#boxes .rp-box'), function (b, i) { b.textContent = v[i] || ''; b.classList.toggle('on', i < v.length); });
    }
    codeIn.addEventListener('input', boxes);
    document.getElementById('keys').addEventListener('click', function (e) {
      var k = e.target.closest && e.target.closest('[data-k]'); if (!k) return;
      var key = k.getAttribute('data-k'), v = codeIn.value;
      codeIn.value = key === 'clear' ? '' : key === 'back' ? v.slice(0, -1) : (v.length < 6 ? v + key : v);
      boxes(); msg('');
    });

    function done(title, lines, acts) {
      return '<div class="rp-done" aria-hidden="true">✓</div><h2 class="rp-lead" style="font-weight:500">' + esc(title) + '</h2>' + lines +
        '<div class="rp-acts">' + acts + '</div>';
    }
    function showPaired(dev) {
      document.getElementById('form-panel').hidden = true;
      var p = document.getElementById('paired'); p.hidden = false;
      var who = '<p class="rp-eyebrow">' + esc(dev.name) + ' · ' + esc(dev.station) + '</p>';
      var forget = '<button type="button" class="rp-pill rp-pill--ghost" id="forget">Forget this pairing</button>';
      if (dev.kind === 'kiosk') {
        var screen = (dev.config && dev.config.screen) || 'packing';
        try { localStorage.setItem('ra.kiosk', JSON.stringify({ station: dev.station, screen: screen, deviceId: dev.deviceId })); } catch (e) { /* private mode */ }
        p.innerHTML = done('Kiosk paired', who + '<p class="rp-note">Locked to ' + esc(SCREEN[screen] || screen) + '. A person signs in to act; every action names them.</p>',
          '<button type="button" class="rp-pill rp-pill--white" id="go">Open the station</button>' + forget);
        document.getElementById('go').onclick = function () { location.href = '/'; };
      } else if (dev.kind === 'display') {
        p.innerHTML = done('Display paired', who, '<button type="button" class="rp-pill rp-pill--white" id="go">Show the floor board</button>' + forget);
        document.getElementById('go').onclick = startBoard;
      } else {
        p.innerHTML = done('Paired', who + '<p class="rp-note">A ' + esc(dev.kind.replace('_', ' ')) + ' sends its work through the print agent or its reader, not this page.</p>', forget);
      }
      var head = document.querySelector('#pair .rp-who'); if (head) head.innerHTML = '<b>' + esc(dev.station) + '</b><span>' + esc(dev.name) + ' · paired</span>';
      document.getElementById('forget').onclick = function () { try { localStorage.removeItem(KEY); localStorage.removeItem('ra.kiosk'); } catch (e) { /* ignore */ } location.hash = ''; location.reload(); };
    }

    /* A row of a tile: a swatch, what it is, and the figure beside it. */
    function row(a, b, c, tone) { return '<div class="tv-row"><span class="sw ' + (tone || '') + '"></span><span class="a"><b class="rp-mono">' + esc(a) + '</b>' + (b ? ' · ' + esc(b) : '') + '</span>' + (c ? '<span class="b">' + esc(c) + '</span>' : '') + '</div>'; }
    function tile(k, v, sub, rows, tone, wide) {
      return '<section class="tv-tile ' + (tone || '') + (wide ? ' wide' : '') + '"><h2 class="tv-k">' + esc(k) + '</h2>' +
        (v != null ? '<div class="tv-v">' + esc(v) + '</div>' : '') + (sub ? '<div class="tv-sub">' + esc(sub) + '</div>' : '') + '<div class="tv-rows">' + rows + '</div></section>';
    }
    async function tick() {
      var d = store(); if (!d) return;
      document.getElementById('net').hidden = navigator.onLine;
      try {
        await api('POST', '/v1/device-agent/heartbeat', {}, d.token);
        var b = await api('GET', '/v1/device-agent/display', null, d.token);
        var B = document.getElementById('board');
        var STAGE = { PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix' };
        var qb = b.qcBacklog || {}, q2 = qb.qc2Ready || [], pq = qb.packagingQc || [];
        var at = new Date(b.at), atText = isNaN(at) ? '' : at.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        var queue = b.queue || [], mac = b.maceration || [], alerts = b.alerts || [];
        var urgent = queue.filter(function (j) { return j.expedite; }).length, past = mac.filter(function (r) { return r.overMax; }).length;
        B.innerHTML = '<header><span class="rp-mark" aria-hidden="true"></span><h1>' + esc(d.station) + '</h1><span class="rp-eyebrow">TV · Floor · Paired</span><span class="rp-clock" data-clock>' + esc(hhmm()) + '</span></header>' +
          '<div class="tv-grid">' +
          tile('Floor queue', String(queue.length), urgent ? urgent + ' urgent' : 'jobs waiting',
            queue.map(function (j) { return row(j.jobNo, STAGE[j.stage] || j.stage, (j.orderRef || '') + (j.expedite ? ' · URGENT' : ''), j.expedite ? 'urgent' : ''); }).join('') || '<div class="tv-empty">Queue empty.</div>',
            urgent ? 'alarm' : '') +
          tile('Maceration', String(mac.length), past ? past + ' past maximum' : 'macerating',
            mac.map(function (r) { return row(r.batchNumber || '', r.label, r.overMax ? 'PAST MAXIMUM' : r.readyForQc2 ? 'Ready for QC 2' : '', r.overMax ? 'bad' : r.readyForQc2 ? 'ok' : 'mac'); }).join('') || '<div class="tv-empty">Nothing macerating.</div>',
            past ? 'alarm' : '') +
          tile('QC backlog', String(q2.length + pq.length), 'waiting for QC',
            row('QC 2 ready', String(q2.length), q2.slice(0, 6).join(', ')) + row('Packaging QC', String(pq.length), pq.slice(0, 6).join(', '))) +
          (alerts.length ? tile('Alerts · ' + (b.station || ''), String(alerts.length), null, alerts.map(function (a) { return row(a.title, '', a.body || '', 'bad'); }).join(''), 'alarm', true) : '') +
          '</div><div class="tv-foot">' + esc(d.station) + ' · updated ' + esc(atText) + '</div>';
      } catch (e) {
        if (/revoked|not recognised|not paired/i.test(e.message)) { try { localStorage.removeItem(KEY); } catch (x) { /* ignore */ } location.reload(); return; }
        // A failed read said nothing: the TV kept a board of unknown age, or stayed blank.
        var Bd = document.getElementById('board'), old = document.getElementById('stale'); if (old) old.remove();
        var anchor = Bd.querySelector('header');
        var note = '<div id="stale" role="alert" class="tv-stale">The floor board did not update' + (Bd.querySelector('.tv-grid') ? '; showing the last one' : '') + '. Trying again every 15 seconds.</div>';
        if (anchor) anchor.insertAdjacentHTML('afterend', note); else Bd.insertAdjacentHTML('afterbegin', note);
      }
    }
    function startBoard() {
      document.getElementById('pair').hidden = true;
      document.getElementById('board').hidden = false;
      try { var fs = document.documentElement.requestFullscreen && document.documentElement.requestFullscreen(); if (fs && fs.catch) fs.catch(function () {}); } catch (e) { /* needs a gesture */ }
      tick(); setInterval(tick, 15000);
    }
    window.addEventListener('online', tick); window.addEventListener('offline', tick);

    document.getElementById('f').addEventListener('submit', async function (e) {
      e.preventDefault();
      var code = document.getElementById('code').value.trim();
      if (!/^\d{6}$/.test(code)) { msg('The code is 6 digits.', 'bad'); return; }
      msg('Pairing…');
      try {
        var r = await api('POST', '/v1/device-agent/pair', { code: code, info: { ua: navigator.userAgent.slice(0, 120) } });
        save({ token: r.token, deviceId: r.device.deviceId, kind: r.device.kind, station: r.device.station, name: r.device.name });
        history.replaceState(null, '', '/pair.html');
        msg('Paired.', 'ok');
        showPaired(r.device);
        if (r.device.kind === 'display') startBoard();
      } catch (err) { msg(err.message, 'bad'); }
    });

    var m = /(?:^|[#&])code=(\d{6})/.exec(location.hash);
    var saved = store();
    if (m && !saved) { document.getElementById('code').value = m[1]; boxes(); }
    else if (saved) {
      api('GET', '/v1/device-agent/me', null, saved.token).then(function (dev) {
        showPaired(dev);
        if (dev.kind === 'display') startBoard();
      }).catch(function () { try { localStorage.removeItem(KEY); localStorage.removeItem('ra.kiosk'); } catch (e) { /* ignore */ } msg('This device was unpaired. Enter a new code.', 'bad'); });
    }
  })();
