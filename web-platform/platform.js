/* Platform Operations console — installable PWA for platform_super_admin and owner. Built
 * from EXISTING admin/platform endpoints (backend/backend-kernel/src/health,
 * backend/cluster-platform/src/flags, backend/api/src/audit). No business-data caching
 * (see sw.js — API calls are network-only); no tenant business data or Formula Vault
 * plaintext is ever requested or rendered here (this console calls no formula:* route at
 * all — platform_super_admin's grant is `platform:flag:write` + `iam:user_master:read` +
 * `platformops:console:read` only, per scripts/ra-roles.ts).
 *
 * Tenant list, provider health, deeper (outbox/worker-lag) diagnostics, and deployment/build
 * identity are backed by `backend/api/src/platform-ops` (§6/§113 — `platformops:console:read`,
 * held by platform_super_admin and owner only — PLATFORM_OPS_ROLES — fail-closed for every
 * other role). A caller who reaches this
 * console without that permission (e.g. holding only `iam:user_master:read`) still sees an
 * honest "unavailable — missing permission" card on those screens rather than a silent 403 or
 * fabricated data; "no fake data, no dead controls" still holds.
 */
(function () {
  'use strict';

  // Backend base: same-origin '' always, unless overridden with window.PLATFORM_API — see
  // web/shell.js's own header comment for why a localhost-only :3000 guess here is wrong for
  // this codebase's actual (nginx reverse-proxy, same origin) local and deployed topology.
  var API = (typeof window.PLATFORM_API === 'string') ? window.PLATFORM_API : '';

  /* ---- encrypted tunnel (own implementation, same wire contract as backend/api/src/crypto;
     verified against session-keys.service.ts's exact HKDF salt/info + iv|ct|tag layout) ---- */
  var aesKey = null, keyId = null, handshakePromise = null;
  function te(s) { return new TextEncoder().encode(s); }
  function b64(bytes) { var s = '', CHUNK = 0x8000; for (var i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)); return btoa(s); }
  function ub64(s) { var bin = atob(s), out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
  function handshake() {
    if (aesKey) return Promise.resolve();
    if (handshakePromise) return handshakePromise;
    handshakePromise = (async function () {
      var kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      var pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
      var res = await fetch(API + '/crypto/handshake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientPub: b64(pub) }) });
      var hs = (await res.json()).data;
      var serverKey = await crypto.subtle.importKey('raw', ub64(hs.serverPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      var shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: serverKey }, kp.privateKey, 256);
      var hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
      var bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te('ra-session-v1') }, hk, 256);
      aesKey = await crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      keyId = hs.keyId;
    })();
    return handshakePromise;
  }
  async function seal(pt) { var iv = crypto.getRandomValues(new Uint8Array(12)); var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, aesKey, te(pt))); var out = new Uint8Array(12 + ct.length); out.set(iv, 0); out.set(ct, 12); return b64(out); }
  async function open(blob) { var raw = ub64(blob); var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, aesKey, raw.slice(12)); return new TextDecoder().decode(pt); }
  /* SWEEP2-O6: one press, one write. An identical write (method + path + body) already in flight is
   * answered by that request instead of a second one, and the button just pressed is held until it
   * answers. Only a top-level call is merged: the channel's own retries, the refresh and Ruh's
   * confirmed resend pass through, so none of them waits on itself. */
  var RA_INFLIGHT = {}; var RA_KEYS = {}; var raPress = null;
  function raKey() { return (crypto.randomUUID ? crypto.randomUUID() : 'k-' + Date.now() + '-' + Math.random().toString(36).slice(2)); }
  document.addEventListener('click', function (e) { var b = e.target && e.target.closest ? e.target.closest('button,[role=button],input[type=submit]') : null; raPress = b ? { el: b, at: Date.now() } : null; }, true);
  function raOnce(path, opts, run) {
    var m = String((opts && opts.method) || 'GET').toUpperCase(); if (m === 'GET' || m === 'HEAD') return null;
    var body = opts && opts.body !== undefined ? opts.body : null; var sig;
    try { sig = m + ' ' + path + ' ' + (typeof body === 'string' ? body : JSON.stringify(body)); } catch (x) { return null; }
    if (RA_INFLIGHT[sig]) return RA_INFLIGHT[sig];
    var el = raPress && Date.now() - raPress.at < 1000 ? raPress.el : null, was = el ? !!el.disabled : false;
    if (el) { el.disabled = true; el.setAttribute('aria-busy', 'true'); }
    // SWEEP2-R1: one Idempotency-Key per intent. The channel's own re-sends carry the same opts, so
    // the same key; a press again after the channel failed (no answer) reuses it for a minute, so the
    // server can answer it from the first attempt's stored result. An answer ends the intent.
    var prior = RA_KEYS[sig], key = prior && Date.now() - prior.at < 60000 ? prior.key : raKey();
    RA_KEYS[sig] = { key: key, at: Date.now() };
    var p = Promise.resolve().then(function () { return run(key); });
    RA_INFLIGHT[sig] = p;
    p.then(function () { delete RA_KEYS[sig]; }, function () {}).then(function () { delete RA_INFLIGHT[sig]; if (el) { el.disabled = was; el.removeAttribute('aria-busy'); } });
    return p;
  }
  async function tunnel(path, opts, _retried) {
    if (_retried === undefined && !(opts && opts.ruhConfirmed)) { var once = raOnce(path, opts, function (key) { return tunnel(path, Object.assign({}, opts, { idemKey: key }), false); }); if (once) return once; }
    opts = opts || {};
    try { await handshake(); } catch (e) { handshakePromise = null; throw new PlatformError('NETWORK', 'Can\'t connect. Check the network and try again.', 0); }
    var payload = { method: (opts.method || 'GET').toUpperCase(), path: path };
    if (opts.body !== undefined) payload.body = opts.body;
    if (opts.idemKey) payload.idempotencyKey = opts.idemKey; // SWEEP2-R1
    if (session.token) payload.token = session.token;
    // Keep this console's session across reloads in the tunnel's HttpOnly cookie
    // (backend/api/src/crypto/session-cookie.ts) — the refresh token never reaches page script.
    if (path.indexOf('/auth/') === 0) payload.persist = true;
    // WALK2-RP-34: an unreachable API surfaced the browser's 'Failed to fetch'.
    var res, envelope;
    try {
      res = await fetch(API + '/rpc', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ra-key': keyId }, body: JSON.stringify({ enc: await seal(JSON.stringify(payload)) }) });
      envelope = await res.json();
    } catch (netErr) { aesKey = null; handshakePromise = null; throw new PlatformError('NETWORK', 'Can\'t connect. Check the network and try again.', 0); }
    if (!envelope || !envelope.data || !envelope.data.enc) { aesKey = null; handshakePromise = null; throw new PlatformError('NETWORK', 'Can\'t connect. Try again.', 0); }
    var inner = JSON.parse(await open(envelope.data.enc));
    // Access token expired mid-session (15-min TTL): refresh once from the saved-session cookie
    // and retry, rather than failing the screen.
    if (inner.status === 401 && !_retried && session.token && path.indexOf('/auth/') !== 0) {
      var rr = await tunnel('/auth/refresh', { method: 'POST' }, true);
      var d = rr.json && rr.json.data;
      if (rr.status < 400 && d && d.accessToken) { session.token = d.accessToken; return tunnel(path, opts, true); }
    }
    var body = inner.body ? JSON.parse(inner.body) : null;
    var out = { status: inner.status, json: body };
    // Always-on Ruh (owner rulings 2026-10-06): a guarded action answered RUH_CONFIRM_REQUIRED —
    // RuhConfirm (ruh.js) shows the risks, and with a typed reason the same call goes again.
    if (window.RaRuh && RaRuh.needsConfirm(out) && !opts.ruhConfirmed) return RaRuh.guard(out, opts, function (o) { return tunnel(path, o); });
    return out;
  }
  function PlatformError(code, message, status) { this.code = code; this.message = message; this.status = status; }
  PlatformError.prototype = Object.create(Error.prototype);
  async function api(path, opts) {
    var r = await tunnel(path, opts);
    if (r.status >= 400) { var err = (r.json && r.json.error) || {}; throw new PlatformError(err.code || 'UNKNOWN', err.message || (r.status === 403 ? 'Your role does not allow this. Ask the owner if you need it.' : 'That did not go through. Try again in a minute.'), r.status); }
    return r.json ? r.json.data : null;
  }
  /* A cursor page: the envelope carries the rows as `data` and the next cursor as `meta.cursor`
   * (ResponseEnvelopeInterceptor) — `api()` above keeps only `data`, so paged screens use this. */
  async function apiPage(path) {
    var r = await tunnel(path);
    if (r.status >= 400) { var err = (r.json && r.json.error) || {}; throw new PlatformError(err.code || 'UNKNOWN', err.message || (r.status === 403 ? 'Your role does not allow this. Ask the owner if you need it.' : 'That did not go through. Try again in a minute.'), r.status); }
    return { items: (r.json && r.json.data) || [], cursor: (r.json && r.json.meta && r.json.meta.cursor) || null };
  }

  /* Health is @Public() — usable to prove connectivity even before login, but the rest of
   * the console still requires a platform_super_admin session. */
  function publicHealth() {
    return fetch(API + '/health').then(function (r) { return r.json(); });
  }

  /* ---- session: the access token lives in memory; the refresh token lives only in the tunnel's
   * HttpOnly cookie, so a reload restores the session (tryRestoreSession) without page script ever
   * holding a long-lived credential. ---- */
  var session = { token: null, iat: 0, email: null, roles: [], permissions: [] };
  function hasPerm(p) { return session.permissions.indexOf(p) >= 0; }

  /* PB-04 / SB-02: password sign-in is retired for launch (FINAL_OS §2.4/§9). The only
   * online staff identity rail is ALEMBIC's — one email-OTP sign-in there buys a short-lived
   * signed assertion this console exchanges for its OWN session, exactly the shape
   * `POST /auth/login` used to mint. `backend/cluster-org/src/auth/auth.service.ts` refuses
   * `/auth/login` unconditionally once APP_ENV=prod, so this is not merely the preferred
   * door — it is, in production, the only one. */
  async function loginWithAssertion(assertion) {
    var data = await api('/auth/alembic-assertion', { method: 'POST', body: { assertion: assertion } });
    session.token = data.accessToken;
    session.email = (data.user && data.user.email) || null;
    var me = await api('/me');
    session.roles = me.roles || [];
    session.permissions = me.permissions || [];
  }
  function hasPlatformAccess() { return hasPerm('platform:flag:write') || hasPerm('iam:user_master:read') || hasPerm('platformops:console:read'); }
  function clearSession() { session.token = null; session.email = null; session.roles = []; session.permissions = []; }
  function logout() {
    restoreTried = true; // never silently restore what the person just ended
    if (window.RaRuh) RaRuh.stop();
    ruhOn = false;
    clearSession();
    tunnel('/auth/logout', { method: 'POST' }).catch(function () {});
    location.hash = ''; render();
  }

  /* A reload or new tab: restore the session from the saved-session cookie, once per page load.
   * With no cookie (or an expired one) the server answers 401 and the sign-in card shows. */
  var restoreTried = false;
  async function tryRestoreSession() {
    if (restoreTried) return false;
    restoreTried = true;
    try {
      var r = await tunnel('/auth/refresh', { method: 'POST' });
      var d = r.json && r.json.data;
      if (r.status >= 400 || !d || !d.accessToken) return false;
      session.token = d.accessToken;
      session.email = (d.user && d.user.email) || null;
      var me = await api('/me');
      session.roles = me.roles || [];
      session.permissions = me.permissions || [];
      if (!hasPlatformAccess()) { clearSession(); tunnel('/auth/logout', { method: 'POST' }).catch(function () {}); return false; }
      return true;
    } catch (e) {
      clearSession();
      return false;
    }
  }

  /* Where "Sign in via ALEMBIC" sends the browser: ALEMBIC's own console, which mints the
   * assertion and returns here with it in the URL FRAGMENT (never a query string a server
   * would log) at `#assertion=<token>`. Set at deploy time, same convention as `PLATFORM_API`
   * above — unset is an honest "not configured" card, never a guessed URL. */
  var ALEMBIC_CONSOLE_URL = (typeof window.ALEMBIC_CONSOLE_URL === 'string') ? window.ALEMBIC_CONSOLE_URL : '';
  // ?open=platform: once signed in, ALEMBIC hands this console an assertion in the same tab
  // (docs/bridge/CONSOLE_SIGN_IN.md). Built from the configured URL, never hardcoded.
  function alembicSignInUrl(target) {
    if (!ALEMBIC_CONSOLE_URL) return '';
    try { var u = new URL(ALEMBIC_CONSOLE_URL, location.href); u.searchParams.set('open', target); return u.toString(); }
    catch (e) { return ALEMBIC_CONSOLE_URL; }
  }

  /* Consumes `#assertion=...` left in the URL by an ALEMBIC redirect, exchanges it for a
   * session, and scrubs the fragment with `history.replaceState` — which does NOT fire
   * `hashchange`, so this cannot loop back into itself. A single-use token is worthless a
   * moment after this call regardless, but it should not sit in the address bar either. */
  var consumingAssertion = false;
  async function tryConsumeAssertion() {
    var m = /(?:^|[#&])assertion=([^&]+)/.exec(location.hash);
    if (!m || consumingAssertion) return false;
    consumingAssertion = true;
    restoreTried = true; // an explicit sign-in wins; never fall back to an older saved session
    var token = decodeURIComponent(m[1]);
    // Scrub the fragment BEFORE the exchange — a single-use token must not sit in the address
    // bar even for the duration of one network round trip.
    history.replaceState(null, '', location.pathname + location.search);
    try {
      await loginWithAssertion(token);
      // Back to the screen that was asked for before sign-in (kept across the trip to ALEMBIC).
      var back = takeRemembered(); if (back) { try { history.replaceState(null, '', location.pathname + location.search + back); } catch (x) {} }
      if (!hasPlatformAccess()) {
        toast('This account has no Platform access. Ask an admin for the platform role.', true);
        logout();
      }
    } catch (e) {
      toast('Sign-in didn\'t complete. ' + ((e instanceof PlatformError) ? e.message : 'Try again.'), true);
    }
    consumingAssertion = false;
    return true;
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  }

  /* ---- tiny DOM helpers (own copy — this console shares no code with web-vault either) ---- */
  function h(tag, attrs, children) {
    var el = document.createElement(tag); attrs = attrs || {};
    for (var k in attrs) {
      if (k === 'class') el.className = attrs[k];
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined) el.setAttribute(k, attrs[k]);
    }
    (children || []).forEach(function (c) { if (c == null) return; el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return el;
  }
  function icon(path, size) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', size || 14); svg.setAttribute('height', size || 14);
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('class', 'ic');
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', path); svg.appendChild(p);
    return svg;
  }
  var ICONS = {
    activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
    sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
    building: 'M3 21h18M6 21V4h8v17M14 9h4v12M9 8h.01M9 12h.01M9 16h.01',
    clipboard: 'M9 4h6v3H9zM8 5H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2',
    tag: 'M20.6 13.4 12 22l-9-9V3h10l7.6 7.6a2 2 0 0 1 0 2.8zM7 7h.01',
    logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
    menu: 'M3 6h18M3 12h18M3 18h18',
    panel: 'M4 4h16v16H4zM10 4v16',
  };
  // The dock's glyph set (dock.js) gives every section its own artwork.
  if (window.RaDock) Object.keys(RaDock.GLYPHS).forEach(function (k) { if (!ICONS[k]) ICONS[k] = RaDock.GLYPHS[k]; });
  function toast(msg, bad) { var t = h('div', { class: 'toast' + (bad ? ' bad' : ''), role: bad ? 'alert' : 'status', 'aria-live': bad ? 'assertive' : 'polite' }, [h('span', { class: 'd' }), msg]); document.body.appendChild(t); if (window.RaSound) { if (bad) RaSound.play('alert'); else RaSound.cue(msg); } setTimeout(function () { t.remove(); }, bad ? 6000 : 3400); }
  var dialogRoot = null, dialogKey = null, dialogOpener = null;
  function closeDialog() {
    if (dialogKey) { document.removeEventListener('keydown', dialogKey); dialogKey = null; }
    if (dialogRoot) { dialogRoot.remove(); dialogRoot = null; var o = dialogOpener; dialogOpener = null; if (o && o.focus) { try { o.focus(); } catch (e) {} } }
  }
  function openDialog(title, bodyFn) {
    closeDialog();
    dialogOpener = document.activeElement;
    var scrim = h('div', { class: 'xp-scrim open', onclick: closeDialog });
    var body = h('div', { class: 'xp-sheet-bd' });
    var sheet = h('div', { class: 'glass glass-deep xp-sheet open', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, style: 'max-width:520px' },
      [h('div', { class: 'xp-sheet-hd' }, [h('h2', { class: 't-h1' }, [title]), h('button', { class: 'xp', 'aria-label': 'Close', onclick: closeDialog }, [raw(CI.x)])]), body]);
    sheet.addEventListener('click', function (e) { e.stopPropagation(); });
    dialogRoot = h('div', {}, [scrim, sheet]);
    document.body.appendChild(dialogRoot);
    bodyFn(body, closeDialog);
    dialogKey = function (e) { if (e.key === 'Escape') closeDialog(); };
    document.addEventListener('keydown', dialogKey);
    // Focus lands on the first field, so the keyboard and screen readers start inside the dialog.
    var first = sheet.querySelector('input,select,textarea,button:not(.xp)'); if (first) first.focus();
  }
  function fmtDt(v) { if (!v) return '—'; var d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  function notBuilt(title, why, needs) {
    return h('div', { class: 'card notbuilt' }, [h('h2', {}, [title]), h('p', {}, [why]), needs ? h('div', { class: 'needs' }, [needs]) : null]);
  }
  function skeletonCard() { return h('div', { class: 'card' }, [h('div', { class: 'skl' })]); }

  window.addEventListener('hashchange', render);
  function currentView() {
    var word = location.hash.replace(/^#\/?/, '').split('/')[0];
    var id = idOfRoute(word);
    var seen = id && NAV.some(function (n) { return n.id === id; }) ? id : 'health';
    // Unknown, older or gated addresses settle on the one this screen really has (no reload, no history entry).
    var want = routeOf(seen);
    if (session.token && location.hash !== want && !/assertion=/.test(location.hash)) { try { history.replaceState(null, '', location.pathname + location.search + want); } catch (e) {} }
    return seen;
  }

  var root = document.getElementById('root');

  /* PB-04 / SB-02: no password form. The only door is ALEMBIC — a platform_super_admin
   * signs in there (email OTP) and clicks "Open Platform", which lands here with an
   * assertion this console exchanges automatically (see `tryConsumeAssertion` above). This
   * screen renders only when there is no session AND no assertion in the URL to consume. */
  // UX-C: the one sign-in card all three RawProd consoles share (web/shell.js showLogin,
  // web-vault/vault.js renderLogin) — console name, one line, one button.
  var AFTER_SIGNIN = 'pv_after_signin';
  function takeRemembered() {
    try { var v = JSON.parse(localStorage.getItem(AFTER_SIGNIN) || 'null'); localStorage.removeItem(AFTER_SIGNIN); if (v && v.h && Date.now() - v.t < 15 * 60 * 1000) return v.h; } catch (e) {}
    return '';
  }
  function renderLogin() {
    try { if (/^#\/[a-z-]+/.test(location.hash)) localStorage.setItem(AFTER_SIGNIN, JSON.stringify({ h: location.hash, t: Date.now() })); } catch (e) {}
    root.innerHTML = '';
    var err = h('div', { class: 'err', role: 'alert' });
    var goBtn = h('a', { class: 'btn p', href: alembicSignInUrl('platform') || '#' }, ['RAW OS sign-in →']);
    if (!ALEMBIC_CONSOLE_URL) {
      goBtn.setAttribute('aria-disabled', 'true');
      err.textContent = 'Sign-in is not switched on here yet. Ask your administrator.';
    }
    var card = h('div', { class: 'login-card' }, [
      raw('<span class="brand-lockup brand-lockup--login"><img class="brand-logo brand-logo--login" src="/logo/rac-icon-shell-fluke-white.png" alt=""><img class="brand-wordmark brand-wordmark--login" src="/logo/rac-wordmark-white.png" alt="Research-led Aroma Works"></span>'),
      h('h1', { class: 'mark' }, ['Platform']),
      h('p', { class: 'sub' }, ['Research-led Aroma Works platform operations.']),
      goBtn, err,
    ]);
    root.appendChild(h('div', { class: 'login-wrap' }, [card]));
  }

  var NAV = [
    { id: 'health', label: 'Health', icon: 'activity' },
    { id: 'flags', label: 'Feature switches', icon: 'toggle', need: 'platform:flag:write' },
    { id: 'tenants', label: 'Organizations', icon: 'building', need: 'platformops:console:read' },
    { id: 'providers', label: 'Connectors', icon: 'plug', need: 'platformops:console:read' },
    // Lane produce (owner requirement 2026-09-29): the ALEMBIC bridge's health and counters, and
    // the pick-to-light connector (device-agnostic HTTP + HMAC, or the built-in simulator).
    { id: 'bridge', label: 'Sales system link', icon: 'link', need: 'platformops:console:read' },
    { id: 'picklight', label: 'Pick-to-light', icon: 'bulb', need: 'platform:flag:write' },
    { id: 'deploy', label: 'Version', icon: 'tag', need: 'platformops:console:read' },
    { id: 'support', label: 'Sign-in history', icon: 'login' },
    // G4: in-app tutorial. No `need` — screenTutorial() itself decides which lessons (if any)
    // the signed-in session may see (same fine-grained per-permission gate as web/tutorial.js);
    // an account with zero visible lessons still gets an honest empty state, same as every other
    // "unavailable" card this console already renders.
    { id: 'tutorial', label: 'Tutorials', icon: 'bookOpen' },
  ];
  // Quick-access dock (web/dock.js): at most eight primary destinations, then All sections and
  // Ask Aria; Tutorials stays in the sections sheet. Sections this session cannot see are skipped.
  // Readable addresses: #/<screen> in words (#/sign-in-history), the section ids above stay internal.
  // Older addresses (#/support, #/picklight … — Ruh notes keep these) open the same screen and are
  // rewritten to the readable one.
  var ROUTE = { health: 'health', flags: 'feature-switches', tenants: 'organizations', providers: 'connectors', bridge: 'alembic-bridge',
    picklight: 'pick-to-light', deploy: 'version', support: 'sign-in-history', tutorial: 'tutorials' };
  function routeOf(id) { return '#/' + (ROUTE[id] || id); }
  function idOfRoute(word) { for (var k in ROUTE) { if (ROUTE[k] === word) return k; } return ROUTE[word] ? word : null; }
  // What each screen is for, said under its title.
  var HELP = {
    health: 'Whether every part of the system is working right now.',
    flags: 'Switch features on, down to a limited mode, or off, for testing or for everyone.',
    tenants: 'The companies set up on this system.',
    providers: 'Outside services this system is connected to, and whether each is set up.',
    bridge: 'The link with the sales system: what came in, what went out, and anything held back.',
    picklight: 'Lights on the shelves that show staff which bin to use.',
    deploy: 'Which version of the system is running.',
    support: 'Every sign-in attempt, newest first, including refused ones.',
    tutorial: 'Short guided tours of this console.'
  };
  var NO_ACCESS = 'Your role does not include this screen. If you need it, ask the owner to add it to your role.';
  var DOCK_DEFAULTS = ['health', 'flags', 'tenants', 'providers', 'bridge', 'picklight', 'deploy', 'support'];
  function dockNav() {
    var v = visibleNav(), keys = RaDock.pick(v.map(function (n) { return n.id; }), DOCK_DEFAULTS, null);
    return keys.map(function (k) { return v.filter(function (n) { return n.id === k; })[0]; });
  }

  /* ---- reference shell kit — vanilla port of rac-console.jsx (BrandMark, rail toggle, QuickDock,
   * ExpandSheet markup, usePageEnter), the same markup web/shell.js renders; this console shares
   * no code with it, so the kit is repeated here. Styling is rac-console.css, vendored verbatim. */
  var CI = {
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
    collapse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M13.5 6.5 8 12l5.5 5.5"/><path d="M19 5v14"/></svg>',
    cmd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M9 6.6a2.6 2.6 0 1 0-2.6 2.6H9V6.6zM15 6.6a2.6 2.6 0 1 1 2.6 2.6H15V6.6zM9 17.4a2.6 2.6 0 1 1-2.6-2.6H9v2.6zM15 17.4a2.6 2.6 0 1 0 2.6-2.6H15v2.6z"/><rect x="9" y="9.2" width="6" height="5.6"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.4l1.7 6 5.9.7-4.4 4 1.3 5.8L12 15.9 7.5 18.9l1.3-5.8-4.4-4 5.9-.7z"/></svg>',
  };
  function raw(html) { var t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; }
  // BrandMark — the RAW logo (UX-D, release/ui/BRAND_ASSETS.md): reversed art on the ink rail.
  function brandMark(sub, onInk) {
    return raw('<span class="brandmark' + (onInk ? ' on-ink' : '') + '">' + (onInk ? '<span class="brand-lockup brand-lockup--rail"><img class="brand-logo brand-logo--rail" src="/logo/rac-icon-shell-fluke-white.png" alt=""><img class="brand-wordmark brand-wordmark--rail" src="/logo/rac-wordmark-white.png" alt=""></span>' : '<span class="brand-lockup brand-lockup--rail"><img class="brand-logo brand-logo--rail" src="/logo/rac-icon-shell-fluke-ink.png" alt=""><img class="brand-wordmark brand-wordmark--rail" src="/logo/rac-wordmark-ink.png" alt=""></span>') + '<span class="bt">RawProd<small>' + sub + '</small></span></span>');
  }
  // Rail state, as the reference's useRailToggle: collapsed by default (body.rail-off, the dock is
  // the navigation); on a phone the rail opens as a drawer (body.rail-open).
  var railOpen = false, prevView = null;
  function applyRail() {
    var phone = window.innerWidth <= 1023;
    document.body.classList.toggle('rail-off', !!session.token && !phone && !railOpen);
    document.body.classList.toggle('rail-open', !!session.token && phone && railOpen);
    var r = document.getElementById('pv-rail');
    if (r) { if (railOpen) { r.removeAttribute('inert'); r.removeAttribute('aria-hidden'); } else { r.setAttribute('inert', ''); r.setAttribute('aria-hidden', 'true'); } }
    var t = document.getElementById('pv-dock-toggle');
    if (t) { t.setAttribute('aria-pressed', String(railOpen)); t.setAttribute('aria-label', railOpen ? 'Hide sections' : 'All sections'); }
  }
  function setRail(v) { railOpen = v; applyRail(); }
  function go(id) { if (window.innerWidth <= 1023) railOpen = false; if (location.hash === routeOf(id)) { render(); return; } location.hash = routeOf(id); }
  function visibleNav() { return NAV.filter(function (n) { return !n.need || hasPerm(n.need); }); }
  window.addEventListener('resize', applyRail);
  /* ---- Ask Aria (UX-E panel, UX-H answers): ALEMBIC's own panel (aria-panel.js,
   * AlembicAria.mount), fetched the first time it opens and opened from the top bar and the
   * dock's "Ask Aria · ⌘K", as in ALEMBIC.
   * Answers (UX-H): this console asks its own server's POST /v1/aria/ask through the encrypted
   * /rpc tunnel (so connect-src 'self' holds), and RawProd forwards it to ALEMBIC over the signed
   * rawprod_bridge channel; ALEMBIC answers as the ALEMBIC staff member this sign-in is bound to,
   * with that person's own permissions (same reasoning as web/shell.js's Ask Aria block).
   * When GET /v1/aria/status says the bridge is not configured or this sign-in is not linked, the
   * panel keeps its honest "Aria answers in ALEMBIC" state and invents nothing. */
  var ARIA_HERE = 'I answer from the sales system\'s records, and this console has no connection to them yet. Ask me in the sales admin console.';
  var ariaApi = null, ariaLoading = null, ariaCtx = 'Platform', ariaMode = null, ariaMsg = '';
  function ariaView() { var i = ariaCtx.indexOf(' · '); return i < 0 ? 'Platform' : ariaCtx.slice(i + 3); }
  function loadAria() {
    if (typeof AlembicAria !== 'undefined') return Promise.resolve();
    if (ariaLoading) return ariaLoading;
    ariaLoading = new Promise(function (ok, no) {
      var sc = document.createElement('script'); sc.src = '/aria-panel.js';
      sc.onload = ok; sc.onerror = function () { ariaLoading = null; no(new Error('aria')); };
      document.head.appendChild(sc);
    });
    return ariaLoading;
  }
  function ariaStatus() {
    if (ariaMode === 'live') return Promise.resolve({ live: true });
    return tunnel('/v1/aria/status').then(function (r) {
      var d = r && r.status < 400 && r.json ? r.json.data : null;
      return d && d.available ? { live: true } : { live: false, message: (d && d.message) || ARIA_HERE };
    }).catch(function () { return { live: false, message: ARIA_HERE }; });
  }
  function ariaAsk(question, extra) {
    var body = { question: question, console: 'platform', view: ariaView(), persist: true };
    if (extra && extra.conversationId) body.conversationId = extra.conversationId;
    return tunnel('/v1/aria/ask', { method: 'POST', body: body }).then(function (r) {
      if (r.status >= 400) return { ok: false, reason: 'http-' + r.status };
      var d = r.json && r.json.data;
      if (d && d.status === 'answered') return { ok: true, text: d.text, via: d.via, cited: d.cited || [], conversationId: d.conversationId || null };
      if (d && d.reason === 'rate_limited') return { ok: false, reason: 'http-429' };
      if (d && d.reason !== 'unreachable' && d.message) return { ok: true, via: 'refusal', text: d.message, cited: [] };
      return { ok: false, reason: 'unreachable' };
    }).catch(function () { return { ok: false, reason: 'unreachable' }; });
  }
  function ariaMount(s) {
    var mode = s.live ? 'live' : 'fallback';
    if (ariaApi && ariaMode === mode && (s.live || ariaMsg === s.message)) return;
    if (ariaApi) ariaApi.destroy();
    ariaMode = mode; ariaMsg = s.live ? '' : s.message;
    if (s.live) { ariaApi = AlembicAria.mount({ context: ariaCtx, parent: document.body, ask: ariaAsk }); return; }
    var msg = ariaMsg, panel = AlembicAria.mount({ context: ariaCtx, prompts: ['Where can I ask Ruh?'], parent: document.body,
      ask: function () { return Promise.resolve({ ok: true, via: 'refusal', text: msg, cited: [] }); } });
    ariaApi = panel;
    var fix = function () { var p = panel.element.querySelector('.aria-empty > p'); if (p && p.textContent !== msg) p.textContent = msg; };
    new MutationObserver(fix).observe(panel.element, { childList: true, subtree: true }); fix();
  }
  function ariaReset() { if (ariaApi) ariaApi.destroy(); ariaApi = null; ariaMode = null; ariaMsg = ''; }
  function toggleAria() {
    if (ariaApi && ariaApi.isOpen()) { ariaApi.close(); return; }
    Promise.all([loadAria(), ariaStatus()]).then(function (v) {
      ariaMount(v[1]); ariaApi.setContext(ariaCtx); ariaApi.open();
    }).catch(function () { toast('Ruh didn\'t load. Try again.', true); });
  }
  // QuickDock keys: ⌘K Ask Aria (as ALEMBIC Admin/Agent), ⌘\ rail, ⌘1–8 the dock's destinations,
  // ⌘/ the go-to palette; Escape closes.
  document.addEventListener('keydown', function (e) {
    if (!session.token) return;
    if (e.key === 'Escape' && ariaApi && ariaApi.isOpen()) { ariaApi.close(); return; }
    if (e.key === 'Escape' && railOpen) { setRail(false); return; }
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.key === 'k' || e.key === 'K') { e.preventDefault(); toggleAria(); return; }
    if (e.key === '/') { e.preventDefault(); openPalette(); return; }
    if (e.key === '\\') { e.preventDefault(); setRail(!railOpen); return; }
    var i = parseInt(e.key, 10), v = dockNav();
    if (i >= 1 && i <= 9 && v[i - 1]) { e.preventDefault(); go(v[i - 1].id); }
  });
  function closePalette() { var w = document.getElementById('pv-cmdk'); if (w) w.remove(); }
  // Go-to palette (⌘/): every destination this role holds, filterable, Enter to go.
  function openPalette() {
    if (document.getElementById('pv-cmdk')) { closePalette(); return; }
    var v = visibleNav(), dk = dockNav(), idx = 0, rows = [];
    var q = h('input', { type: 'text', placeholder: 'Go to…', 'aria-label': 'Go to', autocomplete: 'off' });
    var list = h('ul', { role: 'listbox' });
    var wrap = h('div', { id: 'pv-cmdk' }, [h('div', { class: 'xp-scrim open', onclick: closePalette }),
      h('div', { class: 'glass glass-deep cmdk', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Go to' }, [q, list])]);
    function paint() {
      var t = q.value.trim().toLowerCase();
      rows = v.filter(function (n) { return !t || n.label.toLowerCase().indexOf(t) >= 0; });
      if (idx >= rows.length) idx = 0;
      list.innerHTML = '';
      rows.forEach(function (n, i) {
        list.appendChild(h('li', {}, [h('button', { type: 'button', class: i === idx ? 'on' : '', onclick: function () { closePalette(); go(n.id); } },
          [icon(ICONS[n.icon], 15), n.label, dk.indexOf(n) >= 0 ? h('span', { class: 'sc' }, ['⌘' + (dk.indexOf(n) + 1)]) : null])]));
      });
    }
    q.addEventListener('input', function () { idx = 0; paint(); });
    q.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(rows.length - 1, idx + 1); paint(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(0, idx - 1); paint(); }
      else if (e.key === 'Enter' && rows[idx]) { e.preventDefault(); closePalette(); go(rows[idx].id); }
      else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
    });
    document.body.appendChild(wrap); paint(); q.focus();
  }
  // Dock retract (reference QuickDock): with the desktop rail open the dock steps aside at rest
  // and returns near the bottom edge; with the rail folded rac-console.css pins it.
  var awayT = null;
  document.addEventListener('mousemove', function (e) {
    if (!session.token) return;
    if (e.clientY > window.innerHeight - 64) { clearTimeout(awayT); document.body.classList.remove('dock-away'); }
    else if (railOpen && window.innerWidth > 1023 && !document.body.classList.contains('dock-away')) {
      clearTimeout(awayT); awayT = setTimeout(function () { if (railOpen) document.body.classList.add('dock-away'); }, 2400);
    }
  }, { passive: true });

  // The reference Admin/Agent shell, 1:1: rail · top bar (platform brand, page title) · region ·
  // floating glass dock (brand tile, All sections, ≤8 destinations with ⌘1–8, Ask Aria). Below
  // 1024 the dock is the tab bar: the first RaDock.PHONE destinations, Ask Aria and More.
  function renderShell(activeView, contentEl) {
    root.innerHTML = '';
    var visible = visibleNav(), docked = dockNav();
    var navButtons = visible.map(function (n) {
      return h('button', { type: 'button', class: 'ri' + (n.id === activeView ? ' on' : ''), 'aria-current': n.id === activeView ? 'page' : null,
        'data-tutorial-target': 'platform-nav-' + n.id, onclick: function () { go(n.id); } }, [icon(ICONS[n.icon]), h('span', { class: 'nm' }, [n.label])]);
    });
    var rail = h('nav', { class: 'rail', id: 'pv-rail', 'aria-label': 'Platform navigation' }, [
      h('button', { type: 'button', class: 'rail-min', 'aria-label': 'Minimise navigation', onclick: function () { setRail(false); } }, [raw(CI.collapse)]),
      h('button', { type: 'button', class: 'rb', style: 'padding-right:44px;background:none;border:0;cursor:pointer;text-align:left;width:100%', 'aria-label': 'Platform home', onclick: function () { go(visible[0].id); } }, [brandMark('Platform', true)]),
      h('div', { class: 'rail-deep' }, [h('div', {}, [h('div', { class: 'rs' }, ['OPERATIONS'])].concat(navButtons))]),
      h('div', { class: 'rme' }, [
        h('span', { class: 'av' }, [(session.email || '?').slice(0, 2).toUpperCase()]),
        h('span', { class: 'who' }, [session.email]),
        
        h('button', { type: 'button', class: 'rail-min', style: 'position:static;margin-left:auto', onclick: function () { railOpen = false; ariaReset(); document.body.classList.remove('rail-off', 'rail-open', 'dock-away'); logout(); }, 'aria-label': 'Sign out', title: 'Sign out' }, [icon(ICONS.logout, 13)]),
      ]),
    ]);
    /* UX-F: the sound on/off toggle sits beside Sign out, in the reference shell's rail-min style. */
    var rme = rail.querySelector('.rme'); if (window.RaSound && rme) { var so = rme.lastChild; if (RaSound.mountToggle(rme, so, 'rail-min', 'position:static;margin-left:auto')) so.style.marginLeft = '0'; }
    /* Focus mode switch (focus.js), between the sound switch and Sign out. */
    if (window.RaFocus && rme) { var fo = rme.lastChild; if (RaFocus.mountToggle(rme, fo, 'rail-min', 'position:static;margin-left:' + (fo.style.marginLeft === '0px' ? '0' : 'auto'))) fo.style.marginLeft = '0'; }
    var label = (NAV.filter(function (n) { return n.id === activeView; })[0] || {}).label || 'Platform';
    document.title = label + ' · Platform · RawProd';
    ariaCtx = 'Platform · ' + label; if (ariaApi) ariaApi.setContext(ariaCtx);
    var bar = h('div', { class: 'bar' }, [
      h('span', { class: 'bar-brand' }, ['RawProd', h('i', {}, ['·']), 'Research-led Aroma Works']),
      h('h1', {}, [label]),
      h('span', { class: 'chip n', title: 'Only Research-led Aroma Works platform staff can open this console.' }, ['Staff only']),
      h('span', { style: 'flex:1' }),
      // Always-on Ruh: a quiet badge in the top bar (never a dock entry); the panel opens from it.
      window.RaRuh ? RaRuh.badge('gbtn') : null,
      h('button', { type: 'button', class: 'gbtn acc', 'aria-label': 'Ask Ruh', onclick: toggleAria }, [raw(CI.spark), ' Ask Ruh']),
    ]);
    var view = h('section', { class: 'pageview' }, [HELP[activeView] ? h('p', { class: 'screen-help', style: 'margin:0 0 var(--s-snug);font:var(--w-reg) var(--t-body)/1.4 var(--font-ui);color:var(--ink-2);max-width:80ch' }, [HELP[activeView]]) : null, contentEl]);
    var main = h('div', { class: 'main' }, [ bar, h('div', { class: 'content' }, [view])]);
    var dock = h('div', { class: 'glass glass-deep qdock', role: 'toolbar', 'aria-label': 'Quick access' },
      [h('button', { type: 'button', class: 'brandmark qd-brand', 'aria-label': 'Platform home', onclick: function () { go(visible[0].id); } }, [raw('<span class="brand-lockup brand-lockup--dock"><img class="brand-logo brand-logo--dock" src="/logo/rac-icon-shell-fluke-ink.png" alt=""><img class="brand-wordmark brand-wordmark--dock" src="/logo/rac-wordmark-ink.png" alt=""></span>')]),
       h('button', { type: 'button', id: 'pv-dock-toggle', class: 'qb dk-navtoggle hot', 'aria-label': 'All sections', 'aria-pressed': 'false', onclick: function () { setRail(!railOpen); } },
         [raw(CI.menu), h('span', { class: 'kb' }, [h('span', { class: 'kb-d' }, ['All sections']), h('span', { class: 'kb-m' }, ['More']), h('span', { class: 'kc' }, [' · ⌘\\'])])]),
       h('span', { class: 'sep' })]
      .concat(docked.map(function (n, i) {
        var on = n.id === activeView;
        return h('button', { type: 'button', class: 'qb' + (on ? ' on' : '') + (i < RaDock.PHONE ? ' hot' : ''), 'data-dock': n.id, 'aria-label': n.label, 'aria-pressed': String(on), 'aria-current': on ? 'page' : null, onclick: function () { go(n.id); } },
          [icon(ICONS[n.icon], 17), h('span', { class: 'kb' }, [n.label, h('span', { class: 'kc' }, [' · ⌘' + (i + 1)])])]);
      }))
      .concat([h('span', { class: 'sep' }), h('button', { type: 'button', class: 'qb hot', 'aria-label': 'Ask Ruh', onclick: toggleAria }, [raw(CI.cmd), h('span', { class: 'kb' }, ['Ask Ruh', h('span', { class: 'kc' }, [' · ⌘K'])])])]));
    var handle = h('button', { type: 'button', class: 'dock-handle', 'aria-label': 'Show quick access dock', onclick: function () { document.body.classList.remove('dock-away'); } }, [h('i')]);
    root.appendChild(h('div', { class: 'app' }, [rail, h('div', { class: 'rail-scrim', onclick: function () { setRail(false); } }), main, handle, dock]));
    applyRail();
    // usePageEnter — the resting state is correct; the offset is an attribute removed on a timer.
    var order = visible.map(function (n) { return n.id; }), a = order.indexOf(prevView), b = order.indexOf(activeView);
    if (a >= 0 && b >= 0 && a !== b) {
      view.setAttribute('data-enter', b > a ? 'r' : 'l');
      setTimeout(function () { view.setAttribute('data-settling', ''); view.removeAttribute('data-enter'); }, 20);
      setTimeout(function () { view.removeAttribute('data-settling'); }, 460);
    }
    prevView = activeView;
  }


  // Service names as a person says them.
  var DEP = { db: 'Database', database: 'Database', postgres: 'Database', redis: 'Cache', cache: 'Cache', vault: 'Formula vault', formulaVault: 'Formula vault',
    formula_db: 'Formula vault', bridge: 'Sales system link', email: 'Email', mail: 'Email', kms: 'Key service', storage: 'File storage' };
  function depName(k) { if (DEP[k]) return DEP[k]; var w = String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase(); return w.charAt(0).toUpperCase() + w.slice(1); }
  function words(code) { var w = String(code == null ? '' : code).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ').toLowerCase().trim(); return w ? w.charAt(0).toUpperCase() + w.slice(1) : ''; }
  /* ── environment & diagnostics (real: GET /health + GET /v1/platform/health) ─────────────── */
  async function screenHealth() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('health', content);
    try {
      var r = await publicHealth();
      var tiles = Object.keys(r.deps || {}).map(function (k) {
        return h('div', { class: 'health-tile' }, [h('div', { class: 'k' }, [depName(k)]), h('div', { class: 'v' }, [h('span', { class: 'chip ' + (r.deps[k] === 'up' ? 'g' : 'r') }, [r.deps[k] === 'up' ? 'Working' : 'Not responding'])])]);
      });
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Services']), r.status ? h('span', { class: 'chip ' + (r.status === 'ok' ? 'g' : 'a') }, [r.status === 'ok' ? 'All working' : 'Needs attention']) : null, r.at ? h('span', { class: 'n' }, ['Checked ' + fmtDt(r.at)]) : null]),
        h('div', { class: 'health-grid' }, tiles),
      ]);
      content.innerHTML = ''; content.appendChild(card);
      if (!hasPerm('platformops:console:read')) {
        content.appendChild(notBuilt('Diagnostics unavailable', NO_ACCESS));
        return;
      }
      try {
        var deep = await api('/v1/platform/health');
        var outboxRows = (deep.outbox || []).map(function (o) {
          return h('tr', {}, [
            h('td', { 'data-label': 'Area' }, [words(o.schema)]),
            h('td', { 'data-label': 'Waiting' }, [h('span', { class: 'chip ' + (o.backlog > 0 ? 'a' : 'g') }, [String(o.backlog)])]),
            h('td', { 'data-label': 'Oldest waiting' }, [o.oldestUnpublishedSeconds != null ? (Math.round(o.oldestUnpublishedSeconds) + ' s') : '—']),
          ]);
        });
        var diagCard = h('div', { class: 'card' }, [
          h('div', { class: 'card-hd' }, [h('h2', {}, ['Messages waiting to be sent']), h('span', { class: 'n' }, ['Each area queues its own messages; a growing count means they are not going out.'])]),
          outboxRows.length
            ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Area']), h('th', {}, ['Waiting']), h('th', {}, ['Oldest waiting'])])]), h('tbody', {}, outboxRows)])
            : h('div', { class: 'empty' }, [h('h3', {}, ['Nothing waiting'])]),
        ]);
        content.appendChild(diagCard);
      } catch (e) {
        content.appendChild(notBuilt('Diagnostics didn\'t load', e.message));
      }
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Health check failed', e.message));
    }
  }

  /* ── feature flags (real: GET /v1/flags/snapshot, PUT /v1/admin/flags/:key) ───────────────── */
  async function screenFlags() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('flags', content);
    if (!hasPerm('platform:flag:write')) {
      content.innerHTML = ''; content.appendChild(notBuilt('Feature switches unavailable', NO_ACCESS));
      return;
    }
    try {
      var snap = await api('/v1/flags/snapshot');
      var rows = (snap.flags || []).map(function (f) {
        return h('tr', {}, [
          h('td', { class: 'mono', 'data-label': 'Key' }, [f.key]),
          h('td', { 'data-label': 'State' }, [h('span', { class: 'chip ' + (f.state === 'on' ? 'g' : f.state === 'degraded' ? 'a' : 'r') }, [FLAG_WORD[f.state] || words(f.state)])]),
          h('td', { 'data-label': 'Action' }, [h('button', { class: 'btn sm', 'aria-label': 'Change ' + f.key, onclick: function () { toggleFlagDialog(f); } }, ['Change'])]),
        ]);
      });
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Feature switches']), h('span', { class: 'n' }, ['Settings version ' + snap.version])]),
        rows.length ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Switch']), h('th', {}, ['State']), h('th', {}, ['Action'])])]), h('tbody', {}, rows)]) : h('div', { class: 'empty' }, [h('h3', {}, ['No switches yet']), h('p', {}, ['Switches appear here when a feature that can be turned off ships.'])]),
      ]);
      content.innerHTML = ''; content.appendChild(card);
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Feature switches didn\'t load', e.message));
    }
  }
  var FLAG_WORD = { on: 'On', degraded: 'Limited', off: 'Off' };
  function toggleFlagDialog(flag) {
    openDialog('Change ' + flag.key, function (body, close) {
      var err = h('div', { class: 'err', role: 'alert' });
      var env = h('select', { class: 'fld', style: 'width:100%' }, [h('option', { value: 'staging' }, ['Test system (staging)']), h('option', { value: 'prod' }, ['Live system (production)'])]);
      var state = h('select', { class: 'fld', style: 'width:100%' }, [h('option', { value: 'on' }, ['On']), h('option', { value: 'degraded' }, ['Limited (reduced, safe mode)']), h('option', { value: 'off' }, ['Off'])]);
      state.value = flag.state;
      var reason = h('textarea', { placeholder: 'Why this change?' });
      body.appendChild(h('p', { style: 'margin:0 0 10px;color:var(--ink-2)' }, ['Now: ' + (FLAG_WORD[flag.state] || words(flag.state)) + '. Pick which system to change and the new state. The reason is kept with the change.']));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['System']), env]));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['New state']), state]));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Reason']), reason]));
      body.appendChild(err);
      var submit = h('button', { class: 'btn p', 'data-tutorial-target': 'platform-flag-save' }, ['Save']);
      submit.addEventListener('click', async function () {
        if (reason.value.trim().length < 3) { err.textContent = 'A reason is required.'; return; }
        try {
          await api('/v1/admin/flags/' + encodeURIComponent(flag.key), { method: 'PUT', body: { env: env.value, state: state.value, reason: reason.value.trim() } });
          close(); toast(flag.key + ' is now ' + (FLAG_WORD[state.value] || state.value).toLowerCase() + ' on the ' + (env.value === 'prod' ? 'live' : 'test') + ' system'); render();
        } catch (e) { err.textContent = e.message; }
      });
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [submit, h('button', { class: 'btn', onclick: close }, ['Cancel'])]));
    });
  }

  /* ── audit & support: every sign-in attempt, newest first (GET /v1/login-history) ─────────── */
  // Rows come from unauthenticated sign-in attempts, so every value goes in as a text node (h()),
  // never as markup. "Load more" follows the page cursor.
  async function screenSupport() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('support', content);
    var tbody = h('tbody', {});
    var more = h('button', { class: 'btn', style: 'margin-top:12px' }, ['Load more']);
    var cursor = null;
    function row(r) {
      var ok = r.outcome === 'SUCCESS';
      return h('tr', {}, [
        h('td', { 'data-label': 'When' }, [fmtDt(r.when)]),
        h('td', { 'data-label': 'Who' }, [r.who || '—']),
        h('td', { 'data-label': 'How' }, [r.how || '—']),
        h('td', { 'data-label': 'Result' }, [
          h('span', { class: 'chip ' + (ok ? 'g' : 'r') }, [ok ? 'Success' : 'Refused']),
          ok ? null : h('div', { style: 'margin-top:4px;color:var(--ink-3)' }, [r.reason || r.reasonCode || '']),
        ]),
        h('td', { class: 'mono', 'data-label': 'IP' }, [r.ip || '—']),
      ]);
    }
    async function load() {
      var page = await apiPage('/v1/login-history?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      page.items.forEach(function (r) { tbody.appendChild(row(r)); });
      cursor = page.cursor;
      more.style.display = cursor ? '' : 'none';
      return page.items.length;
    }
    more.addEventListener('click', async function () {
      more.disabled = true;
      try { await load(); } catch (e) { toast(e instanceof PlatformError ? e.message : 'Can\'t connect. Try again.', true); }
      more.disabled = false;
    });
    try {
      var n = await load();
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Sign-in history'])]),
        n
          ? h('div', {}, [
              h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['When']), h('th', {}, ['Who']), h('th', {}, ['How']), h('th', {}, ['Result']), h('th', {}, ['IP'])])]), tbody]),
              more,
            ])
          : h('div', { class: 'empty' }, [h('h3', {}, ['No sign-ins recorded yet'])]),
      ]));
    } catch (e) {
      content.innerHTML = '';
      content.appendChild(notBuilt('Sign-in history didn\'t load', (e instanceof PlatformError ? e.message : 'Can\'t connect. Try again.')));
    }
  }

  /* ── organizations and their sites (PLT-4: GET /v1/platform/sites, POST /v1/platform/sites) ──────────
   * Each organization with the sites opened under it, and for each site what must be in place before it
   * can run. The checklist comes from the server on every visit, never kept here, so it cannot go stale.
   * "Not per site yet" is never shown as done: the floor and the sales system link do not know sites
   * yet, and saying a site is ready when they don't would be false. Opening a site needs the console's
   * read and `platform:flag:write` (the same two the server checks). */
  var CHECK_CHIP = { done: 'g', missing: 'a', not_per_site: 'r' };
  var CHECK_WORD = { done: 'Done', missing: 'To do', not_per_site: 'Not per site yet' };
  function siteCard(o, s) {
    var left = s.checklist.filter(function (c) { return c.state !== 'done'; }).length;
    var rows = s.checklist.map(function (c) {
      return h('tr', {}, [
        h('td', { 'data-label': 'What' }, [c.label]),
        h('td', { 'data-label': 'State' }, [h('span', { class: 'chip ' + (CHECK_CHIP[c.state] || 'a') }, [CHECK_WORD[c.state] || words(c.state)])]),
        h('td', { 'data-label': 'Detail' }, [c.detail]),
      ]);
    });
    return h('div', { class: 'card' }, [
      h('div', { class: 'card-hd' }, [
        h('h2', {}, [(s.siteName || s.siteCode) + ' · ' + (o.organizationName || o.organizationCode || '')]),
        h('span', { class: 'chip ' + (s.ready ? 'g' : 'a') }, [s.ready ? 'Ready' : 'Not ready']),
        h('span', { class: 'n' }, [s.ready ? 'Everything is in place.' : (left + ' of ' + s.checklist.length + ' still to do · opened ' + fmtDt(s.openedAt))]),
      ]),
      h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['What']), h('th', {}, ['State']), h('th', {}, ['Detail'])])]), h('tbody', {}, rows)]),
    ]);
  }
  async function screenTenants() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('tenants', content);
    if (!hasPerm('platformops:console:read')) {
      content.innerHTML = ''; content.appendChild(notBuilt('Organizations unavailable', NO_ACCESS));
      return;
    }
    try {
      var orgs = await api('/v1/platform/sites');
      var canOpen = hasPerm('platform:flag:write');
      var trs = (orgs || []).map(function (t) {
        return h('tr', {}, [
          h('td', { class: 'mono', 'data-label': 'Code' }, [t.organizationCode || '—']),
          h('td', { 'data-label': 'Name' }, [t.organizationName || '—']),
          h('td', { 'data-label': 'Sites' }, [t.sites.length ? t.sites.map(function (s) { return s.siteCode; }).join(', ') : '—']),
          h('td', { 'data-label': 'Status' }, [h('span', { class: 'chip ' + (t.status === 'ACTIVE' ? 'g' : 'a') }, [t.status === 'SETUP' ? 'Being set up' : (words(t.status) || '—')])]),
        ]);
      });
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Organizations']),
          canOpen ? h('button', { class: 'btn p sm', 'data-tutorial-target': 'platform-open-site', onclick: openSiteDialog }, ['Open a new site']) : null]),
        trs.length
          ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Code']), h('th', {}, ['Name']), h('th', {}, ['Sites']), h('th', {}, ['Status'])])]), h('tbody', {}, trs)])
          : h('div', { class: 'empty' }, [h('h3', {}, ['No companies set up yet'])]),
      ]);
      content.innerHTML = ''; content.appendChild(card);
      (orgs || []).forEach(function (o) { o.sites.forEach(function (s) { content.appendChild(siteCard(o, s)); }); });
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Organizations didn\'t load', e.message));
    }
  }
  // The wizard: the organization, then its first site, then a last look before anything is written.
  // Codes are what the factory's per-site settings are keyed on (operating rules, devices), so they are
  // upper-cased here as the server will, and the server refuses a code already taken.
  var CODE_OK = /^[A-Z0-9-]{2,40}$/;
  function openSiteDialog() {
    openDialog('Open a new site', function (body, close) {
      var step = 1;
      var f = {
        orgCode: h('input', { class: 'fld', style: 'width:100%', placeholder: 'Like RAW-PUNE', autocapitalize: 'characters', maxlength: '40' }),
        orgName: h('input', { class: 'fld', style: 'width:100%', placeholder: 'The company\'s registered name', maxlength: '200' }),
        siteCode: h('input', { class: 'fld', style: 'width:100%', placeholder: 'Like PUNE', autocapitalize: 'characters', maxlength: '40' }),
        siteName: h('input', { class: 'fld', style: 'width:100%', placeholder: 'Like Pune factory', maxlength: '200' }),
      };
      var err = h('div', { class: 'err', role: 'alert' });
      var pane = h('div', {});
      var back = h('button', { class: 'btn', onclick: function () { if (step > 1) { step--; draw(); } else close(); } }, ['Cancel']);
      var next = h('button', { class: 'btn p', 'data-tutorial-target': 'platform-open-site-next' }, ['Next']);
      var up = function (el) { return el.value.trim().toUpperCase(); };
      function field(label, el) { return h('label', { class: 'field' }, [h('span', { class: 'lbl' }, [label]), el]); }
      function draw() {
        err.textContent = '';
        pane.innerHTML = '';
        back.textContent = step === 1 ? 'Cancel' : 'Back';
        next.textContent = step === 3 ? 'Open the site' : 'Next';
        if (step === 1) {
          pane.appendChild(h('p', { style: 'margin:0 0 10px;color:var(--ink-2)' }, ['Step 1 of 3. The organization that runs the new site.']));
          pane.appendChild(field('Organization code', f.orgCode));
          pane.appendChild(field('Organization name', f.orgName));
          f.orgCode.focus();
        } else if (step === 2) {
          pane.appendChild(h('p', { style: 'margin:0 0 10px;color:var(--ink-2)' }, ['Step 2 of 3. Its first site. The site code is what its rules, printers and people are set against.']));
          pane.appendChild(field('Site code', f.siteCode));
          pane.appendChild(field('Site name', f.siteName));
          f.siteCode.focus();
        } else {
          pane.appendChild(h('p', { style: 'margin:0 0 10px;color:var(--ink-2)' }, ['Step 3 of 3. Check, then open. The organization starts as being set up; the site is ready only when its checklist is done.']));
          pane.appendChild(h('table', {}, [h('tbody', {}, [
            h('tr', {}, [h('td', {}, ['Organization']), h('td', {}, [up(f.orgCode) + ' · ' + f.orgName.value.trim()])]),
            h('tr', {}, [h('td', {}, ['Site']), h('td', {}, [up(f.siteCode) + ' · ' + f.siteName.value.trim()])]),
          ])]));
        }
      }
      next.addEventListener('click', async function () {
        err.textContent = '';
        if (step === 1) {
          if (!CODE_OK.test(up(f.orgCode))) { err.textContent = 'The organization code is 2 to 40 letters, digits or hyphens.'; return; }
          if (f.orgName.value.trim().length < 2) { err.textContent = 'Give the organization\'s name.'; return; }
          step = 2; draw(); return;
        }
        if (step === 2) {
          if (!CODE_OK.test(up(f.siteCode))) { err.textContent = 'The site code is 2 to 40 letters, digits or hyphens.'; return; }
          if (f.siteName.value.trim().length < 2) { err.textContent = 'Give the site\'s name.'; return; }
          step = 3; draw(); return;
        }
        next.disabled = true;
        try {
          var o = await api('/v1/platform/sites', { method: 'POST', body: { organizationCode: up(f.orgCode), organizationName: f.orgName.value.trim(), siteCode: up(f.siteCode), siteName: f.siteName.value.trim() } });
          close(); toast((o && o.sites && o.sites[0] ? o.sites[0].siteCode : up(f.siteCode)) + ' is open. Its checklist shows what is still to do.'); screenTenants();
        } catch (e) { err.textContent = e.message; next.disabled = false; }
      });
      body.appendChild(pane);
      body.appendChild(err);
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [next, back]));
      draw();
    });
  }
  async function screenProviders() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('providers', content);
    if (!hasPerm('platformops:console:read')) {
      content.innerHTML = ''; content.appendChild(notBuilt('Connectors unavailable', NO_ACCESS));
      return;
    }
    try {
      var rows = await api('/v1/platform/providers');
      var trs = (rows || []).map(function (p) {
        return h('tr', {}, [
          h('td', { 'data-label': 'Connector' }, [words(p.id)]),
          h('td', { 'data-label': 'Switched on' }, [h('span', { class: 'chip ' + (p.enabled ? 'g' : 'r') }, [p.enabled ? 'On' : 'Off'])]),
          h('td', { 'data-label': 'Callback address' }, [p.webhookConfigured ? 'Set' : 'Not set']),
          h('td', { 'data-label': 'Secret key' }, [p.secretConfigured ? 'Set' : 'Not set']),
          h('td', { 'data-label': 'Last set up' }, [fmtDt(p.configuredAt) + (p.configuredBy ? (' · ' + (p.configuredByName || 'a user no longer on file')) : '')]),
        ]);
      });
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Connectors'])]),
        trs.length
          ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Connector']), h('th', {}, ['Switched on']), h('th', {}, ['Callback address']), h('th', {}, ['Secret key']), h('th', {}, ['Last set up'])])]), h('tbody', {}, trs)])
          : h('div', { class: 'empty' }, [h('h3', {}, ['No connectors set up yet']), h('p', {}, ['A connector appears here once an outside service is connected.'])]),
      ]);
      content.innerHTML = ''; content.appendChild(card);
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Connectors didn\'t load', e.message));
    }
  }
  /* ── ALEMBIC bridge health (GET /v1/platform/bridge — counts and timestamps only) ─────────── */
  async function screenBridge() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('bridge', content);
    if (!hasPerm('platformops:console:read')) {
      content.innerHTML = ''; content.appendChild(notBuilt('Sales system link unavailable', NO_ACCESS));
      return;
    }
    try {
      var b = await api('/v1/platform/bridge');
      var tile = function (k, v, tone) { return h('div', { class: 'health-tile' }, [h('div', { class: 'k' }, [k]), h('div', { class: 'v' }, [tone ? h('span', { class: 'chip ' + tone }, [String(v)]) : String(v)])]); };
      var q = b.queue || {};
      var pl = b.pickLight;
      var grid = h('div', { class: 'health-grid' }, [
        tile('Link to the sales system', b.connector.configured ? (b.connector.enabled ? 'Connected' : 'Set up, switched off') : 'Not set up', b.connector.configured && b.connector.enabled ? 'g' : 'r'),
        tile('Received in 24 h', b.inbound.last24h + ' (' + b.inbound.applied24h + ' used)'),
        tile('Received, held back', b.inbound.parked, b.inbound.parked ? 'a' : 'g'),
        tile('Last from the sales system', fmtDt(b.inbound.lastAt)),
        tile('Waiting to send', b.outbound.waiting, b.outbound.waiting > 20 ? 'a' : 'g'),
        tile('Not sent, held back', b.outbound.parked, b.outbound.parked ? 'r' : 'g'),
        tile('Delivered in 24 h', b.outbound.delivered24h),
        tile('Last delivered', fmtDt(b.outbound.lastDeliveredAt)),
        tile('Orders still to make', q.open != null ? q.open : '—'),
        tile('kg to produce', q.kgToProduce != null ? q.kgToProduce : '—'),
        tile('Overdue', q.overdue != null ? q.overdue : '—', q.overdue ? 'r' : 'g'),
        tile('High value', q.highValue != null ? q.highValue : '—', q.highValue ? 'a' : 'g'),
        tile('Blocked (no formula)', q.blocked != null ? q.blocked : '—', q.blocked ? 'r' : 'g'),
        tile('Pick-to-light', pl ? (PL_WORD[pl.mode] || words(pl.mode)) + (pl.parked ? ' · ' + pl.parked + ' held back' : '') : '—', pl && pl.mode !== 'off' ? 'g' : 'n'),
      ]);
      var mix = (b.outbound.byType24h || []).map(function (t) {
        return h('tr', {}, [h('td', { 'data-label': 'Message' }, [words(t.type)]), h('td', { 'data-label': 'Sent' }, [String(t.count)]), h('td', { 'data-label': 'Delivered' }, [String(t.delivered)])]);
      });
      var reasons = (b.outbound.parkedByReason || []).map(function (r) { return { reason: 'Not sent: ' + words(r.reason), count: r.count }; })
        .concat((b.inbound.parkedByReason || []).map(function (r) { return { reason: 'Received, not used: ' + words(r.reason), count: r.count }; }));
      var reqs = (b.requirements || []).map(function (r) { return h('span', { class: 'chip n', style: 'margin-right:6px' }, [words(r.status) + ': ' + r.count]); });
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-hd' }, [h('h2', {}, ['Sales system link']), h('span', { class: 'n' }, ['As of ' + fmtDt(b.at)])]), grid]));
      content.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-hd' }, [h('h2', {}, ['Sales orders by stage'])]), h('div', { style: 'padding:0 var(--pad-card) var(--pad-card-btm)' }, reqs.length ? reqs : ['No orders from the sales system yet.'])]));
      content.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-hd' }, [h('h2', {}, ['Sent to the sales system in the last 24 hours'])]),
        mix.length ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Message']), h('th', {}, ['Sent']), h('th', {}, ['Delivered'])])]), h('tbody', {}, mix)]) : h('div', { class: 'empty' }, [h('h3', {}, ['Nothing sent in the last 24 hours'])])]));
      if (reasons.length) content.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-hd' }, [h('h2', {}, ['Held back, and why'])]),
        h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Reason']), h('th', {}, ['How many'])])]), h('tbody', {}, reasons.map(function (r) { return h('tr', {}, [h('td', { 'data-label': 'Reason' }, [String(r.reason)]), h('td', { 'data-label': 'How many' }, [String(r.count)])]); }))])]));
      if (hasPerm('platform:flag:write')) content.appendChild(await connectionCard());
      if (b.inbound.parked) content.appendChild(await heldInCard());
      if (hasPerm('platform:flag:write')) content.appendChild(await heldBackCard());
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Sales system link didn\'t load', e.message));
    }
  }

  /* BRIDGE-SCREEN: the connection itself (GET/PUT /v1/bridge/config). Before this card the address and
   * the shared secret could only be set by an API call, so nobody could connect the link. Built like the
   * Pick-to-light screen: the secret field is masked, never filled back in, and blank keeps the secret
   * held; the server keeps it sealed, never returns it, and audits every save. */
  async function connectionCard() {
    var s = await api('/v1/bridge/config');
    var on = h('select', { class: 'fld', style: 'width:100%' }, [
      h('option', { value: 'on' }, ['On: send and receive updates']),
      h('option', { value: 'off' }, ['Off: nothing is sent; updates wait here']),
    ]);
    on.value = s.enabled ? 'on' : 'off';
    var url = h('input', { class: 'fld', style: 'width:100%', placeholder: 'The sales system\'s address for updates, starting https://', value: s.webhookUrl || '' });
    var secret = h('input', { class: 'fld', style: 'width:100%', type: 'password', autocomplete: 'new-password', placeholder: s.hasSecret ? 'set — leave blank to keep' : 'at least 16 characters, the same as in the sales system' });
    var err = h('div', { class: 'err', role: 'alert' });
    var save = h('button', { class: 'btn p', onclick: async function () {
      err.textContent = '';
      var body = { enabled: on.value === 'on' };
      if (url.value.trim()) body.webhookUrl = url.value.trim();
      if (secret.value) body.hmacSecret = secret.value;
      if (body.enabled && !body.webhookUrl) { err.textContent = 'Give the sales system\'s address before switching the link on.'; return; }
      if (body.enabled && !s.hasSecret && !body.hmacSecret) { err.textContent = 'Give the shared secret before switching the link on.'; return; }
      save.disabled = true;
      try { await api('/v1/bridge/config', { method: 'PUT', body: body }); secret.value = ''; toast('Sales system link saved: ' + (body.enabled ? 'on' : 'off')); screenBridge(); }
      catch (e) { err.textContent = e.message; save.disabled = false; }
    } }, ['Save']);
    var row = function (k, el) { return h('label', { style: 'display:flex;flex-direction:column;gap:5px;margin-bottom:12px' }, [h('span', { style: 'font:var(--w-med) var(--t-cap)/1 var(--font-ui);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-3)' }, [k]), el]); };
    return h('div', { class: 'card' }, [
      h('div', { class: 'card-hd' }, [h('h2', {}, ['Connection']), h('span', { class: 'n' }, [(s.enabled ? 'On' : 'Off') + ' · secret ' + (s.hasSecret ? 'held' : 'not set')])]),
      h('div', { style: 'padding:0 var(--pad-card) var(--pad-card-btm);max-width:560px' }, [
        h('p', { class: 't-cap' }, ['Every update between the factory and the sales system is signed with the shared secret. Set the same secret in the sales system\'s connector for RawProd.']),
        row('Link', on), row('Sales system address (https)', url), row('Shared secret', secret), err,
        h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [save]),
        h('p', { class: 't-cap', style: 'margin-top:10px' }, ['Last set up ' + fmtDt(s.configuredAt) + '. The secret is stored locked and never shown again. Every change is kept in the audit log.']),
      ]),
    ]);
  }

  /* PL-1: updates FROM the sales system that were held back (GET /v1/bridge/inbound/parked, no
   * payload). Each waits for an earlier update to the same order; when that lands it is applied on
   * its own (BR-1). Nothing to press here: the cure is the sales system sending the order again, so
   * the order and version are what the admin takes there. Ruh alerts every admin past
   * bridge.inboundParkedMinutes. */
  async function heldInCard() {
    var r = await api('/v1/bridge/inbound/parked');
    var items = (r && r.items) || [];
    var total = r && typeof r.total === 'number' ? r.total : items.length;
    var head = h('div', { class: 'card-hd' }, [h('h2', {}, ['Updates received, not yet used']),
      h('span', { class: 'n' }, [items.length < total ? 'oldest ' + items.length + ' of ' + total + ' shown' : total + ' held back'])]);
    if (!items.length) return h('div', { class: 'card' }, [head, h('div', { class: 'empty' }, [h('h3', {}, ['Nothing held back'])])]);
    return h('div', { class: 'card' }, [head,
      h('p', { style: 'padding:0 var(--pad-card);color:var(--ink-2)' }, ['Each waits for an earlier update to the same order. It is used as soon as that arrives. If it has not arrived, ask for the order to be sent again from the sales system.']),
      h('table', {}, [
        h('thead', {}, [h('tr', {}, [h('th', {}, ['Update']), h('th', {}, ['Order']), h('th', {}, ['Version']), h('th', {}, ['Why']), h('th', {}, ['Received'])])]),
        h('tbody', {}, items.map(function (it) {
          return h('tr', {}, [
            h('td', { 'data-label': 'Update' }, [words(it.type)]),
            h('td', { 'data-label': 'Order' }, [String(it.aggregateId)]),
            h('td', { 'data-label': 'Version' }, [String(it.version)]),
            h('td', { 'data-label': 'Why' }, [words(it.parkedReason)]),
            h('td', { 'data-label': 'Received' }, [fmtDt(it.receivedAt)]),
          ]);
        })),
      ])]);
  }

  /* Updates to the sales system that stopped: replay or discard, each behind a confirm. The server
   * guards and audits both (bridge/outbox-admin.service.ts: a repeat is 409, never a second effect). */
  async function heldBackCard() {
    var r = await api('/v1/bridge/outbox/parked');
    var items = (r && r.items) || [];
    var head = h('div', { class: 'card-hd' }, [h('h2', {}, ['Updates not sent']), h('span', { class: 'n' }, [heldBackCount(items.length)])]);
    if (!items.length) return h('div', { class: 'card' }, [head, h('div', { class: 'empty' }, [h('h3', {}, ['Nothing held back'])])]);
    return h('div', { class: 'card' }, [head, h('table', {}, [
      h('thead', {}, [h('tr', {}, [h('th', {}, ['Update']), h('th', {}, ['Why']), h('th', {}, ['Held since']), h('th', {}, ['Tries']), h('th', {}, [''])])]),
      h('tbody', {}, items.map(function (it) {
        return h('tr', {}, [
          h('td', { 'data-label': 'Update' }, [words(it.type)]),
          h('td', { 'data-label': 'Why' }, [words(it.parkedReason) + (it.lastHttpStatus ? ' (answer ' + it.lastHttpStatus + ')' : '')]),
          h('td', { 'data-label': 'Held since' }, [fmtDt(it.parkedAt)]),
          h('td', { 'data-label': 'Tries' }, [String(it.attempts)]),
          h('td', { 'data-label': 'Action' }, [
            h('button', { type: 'button', class: 'btn', onclick: function () { confirmHeldBack(it, 'replay'); } }, ['Replay']), ' ',
            h('button', { type: 'button', class: 'btn', onclick: function () { confirmHeldBack(it, 'discard'); } }, ['Discard']),
          ]),
        ]);
      })),
    ])]);
  }
  // The route answers at most 200, oldest first (outbox-admin.service.ts listParked): a full page is
  // not the whole backlog, so it never headlines as the total.
  function heldBackCount(n) {
    return n >= 200 ? 'oldest ' + n + ' shown, more held back' : n + ' held back';
  }
  function confirmHeldBack(it, action) {
    var discard = action === 'discard';
    openDialog(discard ? 'Discard this update?' : 'Replay this update?', function (body, close) {
      body.appendChild(h('p', { style: 'margin-bottom:12px;color:var(--ink-2)' }, [words(it.type) + ': ' + (discard
        ? 'the sales system will never hear of it. This cannot be undone.'
        : 'it is sent again, followed by any updates held behind it. A copy that already arrived is ignored.')]));
      var reason = discard ? h('textarea', { class: 'fld', id: 'held-reason', rows: '3', maxlength: '500', style: 'width:100%', 'aria-label': 'Reason for discarding (required)', placeholder: 'Reason (required)' }) : null;
      if (reason) body.appendChild(reason);
      var err = h('div', { class: 'err', role: 'alert' });
      var go = h('button', { type: 'button', class: 'btn p', onclick: async function () {
        var why = reason ? reason.value.trim() : '';
        err.textContent = '';
        if (discard && !why) { err.textContent = 'Give a reason. It is kept in the audit log.'; return; }
        go.disabled = true;
        try {
          await api('/v1/bridge/outbox/' + encodeURIComponent(it.id) + '/' + action, discard ? { method: 'POST', body: { reason: why } } : { method: 'POST' });
          close(); toast(discard ? 'Update discarded' : 'Update queued to send again'); screenBridge();
        } catch (e) { err.textContent = e.message; go.disabled = false; }
      } }, [discard ? 'Discard update' : 'Replay update']);
      body.appendChild(err);
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [go, h('button', { type: 'button', class: 'btn', onclick: close }, ['Cancel'])]));
    });
  }

  var PL_WORD = { off: 'Off', simulator: 'On screen', http: 'Hardware controller' };
  /* ── pick-to-light connector (in-app: no .env, no redeploy) ─────────────────────────────── */
  async function screenPickLight() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('picklight', content);
    if (!hasPerm('platform:flag:write')) {
      content.innerHTML = ''; content.appendChild(notBuilt('Pick-to-light unavailable', NO_ACCESS));
      return;
    }
    try {
      var s = await api('/v1/shelf/pick-light');
      var mode = h('select', { class: 'fld', style: 'width:100%' }, [
        h('option', { value: 'off' }, ['Off: no lights (tasks are still listed)']),
        h('option', { value: 'simulator' }, ['On screen: the Shelf display shows which bin to use']),
        h('option', { value: 'http' }, ['Hardware controller: real lights on the shelves']),
      ]);
      mode.value = s.mode;
      var url = h('input', { class: 'fld', style: 'width:100%', placeholder: 'The controller\'s web address, starting https://', value: s.controllerUrl || '' });
      var secret = h('input', { class: 'fld', style: 'width:100%', type: 'password', autocomplete: 'new-password', placeholder: s.hasSecret ? 'set — leave blank to keep' : 'at least 16 characters' });
      var bin = h('input', { class: 'fld', style: 'flex:1 1 160px;min-width:0;max-width:220px', placeholder: 'Bin code (optional)', 'aria-label': 'Bin code for the test light (optional)' });
      var err = h('div', { class: 'err', role: 'alert' });
      var save = h('button', { class: 'btn p', onclick: async function () {
        err.textContent = '';
        var body = { mode: mode.value, controllerUrl: url.value.trim() || null };
        if (secret.value) body.hmacSecret = secret.value;
        try { await api('/v1/shelf/pick-light/config', { method: 'PUT', body: body }); toast('Pick-to-light saved: ' + (PL_WORD[mode.value] || mode.value)); screenPickLight(); }
        catch (e) { err.textContent = e.message; }
      } }, ['Save']);
      var test = h('button', { class: 'btn', onclick: async function () {
        try { var r = await api('/v1/shelf/pick-light/test', { method: 'POST', body: { binCode: bin.value.trim() || null } }); toast('Test light queued for ' + (r.queued.bin || r.queued.rack)); }
        catch (e) { toast(e.message, true); }
      } }, ['Send test light']);
      var row = function (k, el) { return h('label', { style: 'display:flex;flex-direction:column;gap:5px;margin-bottom:12px' }, [h('span', { style: 'font:var(--w-med) var(--t-cap)/1 var(--font-ui);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-3)' }, [k]), el]); };
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Pick-to-light']), h('span', { class: 'n' }, [s.pending + ' waiting · ' + s.parked + ' held back · last sent ' + fmtDt(s.lastSentAt)])]),
        h('div', { style: 'padding:0 var(--pad-card) var(--pad-card-btm);max-width:560px' }, [
          h('p', { class: 't-cap' }, ['Every put-away and pick lights its bin (blue = put away, green = pick) and turns it off when done. Choose On screen to try it without hardware.']),
          h('details', { style: 'margin:0 0 12px' }, [h('summary', { style: 'cursor:pointer;color:var(--ink-2)' }, ['For the person installing a hardware controller']),
            h('p', { class: 't-cap', style: 'margin-top:6px' }, ['Each command is sent as JSON {task_id, rack, shelf, bin, qty, colour} by HTTPS POST to the controller address, signed with the shared secret in the X-PickLight-Signature header (sha256=<HMAC of the raw body>).'])]),
          row('Mode', mode), row('Controller address (https)', url), row('Shared secret', secret), err,
          h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [save, bin, test]),
          h('p', { class: 't-cap', style: 'margin-top:10px' }, ['Last set up ' + fmtDt(s.configuredAt) + (s.configuredBy ? ' by ' + (s.configuredByName || 'a user no longer on file') : '') + '. The secret is stored locked and never shown again.']),
        ]),
      ]));
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Pick-to-light didn\'t load', e.message));
    }
  }

  async function screenDeploy() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('deploy', content);
    if (!hasPerm('platformops:console:read')) {
      content.innerHTML = ''; content.appendChild(notBuilt('Version unavailable', NO_ACCESS));
      return;
    }
    try {
      var b = await api('/v1/platform/build');
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Running version'])]),
        h('div', { class: 'health-grid' }, [
          h('div', { class: 'health-tile' }, [h('div', { class: 'k' }, ['Version code']), h('div', { class: 'v mono' }, [b.gitSha ? String(b.gitSha).slice(0, 12) : 'Not recorded'])]),
          h('div', { class: 'health-tile' }, [h('div', { class: 'k' }, ['Built on']), h('div', { class: 'v' }, [b.buildTime ? fmtDt(b.buildTime) : 'Not recorded'])]),
          h('div', { class: 'health-tile' }, [h('div', { class: 'k' }, ['System']), h('div', { class: 'v' }, [({ prod: 'Live (production)', staging: 'Test (staging)', dev: 'Development' })[b.appEnv] || words(b.appEnv)])]),
        ]),
      ]);
      content.innerHTML = ''; content.appendChild(card);
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Version didn\'t load', e.message));
    }
  }

  /* ── tutorials (G4): self-service, fetched from the tutorial engine's own registry ───────── */
  var TUTORIAL_TRACK = 'platform';
  var tutorialLessons = null, tutorialProgress = null;
  function tutorialLessonPerms(lesson) {
    var perms = [];
    (lesson.steps || []).forEach(function (s) { if (s.permission) perms.push(s.permission); });
    return perms;
  }
  // Hides a lesson ENTIRELY unless every permission its action/verify steps name is held — the
  // fine-grained gate ALEMBIC's own port lacked (ticket G4); this console's own `hasPerm` is its
  // `can()`-equivalent (see this file's own header comment).
  function tutorialVisibleLessons() {
    return (tutorialLessons || []).filter(function (l) {
      return l.track === TUTORIAL_TRACK && tutorialLessonPerms(l).every(hasPerm);
    });
  }
  function tutorialProgressFor(lessonId) {
    return (tutorialProgress || []).filter(function (p) { return p.lessonId === lessonId && p.role === TUTORIAL_TRACK; })[0] || null;
  }
  function tutorialUpsertProgress(row) {
    if (!row) return;
    tutorialProgress = tutorialProgress || [];
    for (var i = 0; i < tutorialProgress.length; i++) {
      if (tutorialProgress[i].lessonId === row.lessonId && tutorialProgress[i].role === row.role) { tutorialProgress[i] = row; return; }
    }
    tutorialProgress.push(row);
  }
  function tutorialPost(lessonId, event) {
    return api('/v1/tutorial/progress/' + encodeURIComponent(lessonId), { method: 'POST', body: { role: TUTORIAL_TRACK, event: event } });
  }
  var _tutHlEl = null;
  function tutorialClearHighlight() {
    if (_tutHlEl) { _tutHlEl.style.boxShadow = ''; _tutHlEl.style.zIndex = ''; _tutHlEl = null; }
  }
  // Same real spotlight trick as web/tutorial.js's tutorialHighlight — an oversized second
  // box-shadow dims the viewport while the targeted element stays a "hole."
  function tutorialHighlight(targetAttr) {
    tutorialClearHighlight();
    if (!targetAttr) return null;
    var el = document.querySelector('[data-tutorial-target="' + targetAttr + '"]');
    if (!el) return null;
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
    if (!el.style.position) el.style.position = 'relative';
    el.style.zIndex = '999';
    el.style.boxShadow = '0 0 0 3px var(--accent), 0 0 0 6000px rgba(20,20,19,.55)';
    _tutHlEl = el;
    return el;
  }
  function tutorialGetPath(obj, path) {
    if (!path) return obj;
    var cur = obj, parts = path.split('.');
    for (var i = 0; i < parts.length; i++) { if (cur === null || cur === undefined) return undefined; cur = cur[parts[i]]; }
    return cur;
  }
  function tutorialPollVerify(check, onDone) {
    var stopped = false, haveBaseline = false, baseline = null, startedAt = Date.now();
    var pollMs = check.pollMs || 1500, timeoutMs = check.timeoutMs || 30000;
    function passes(json) {
      var val = tutorialGetPath(json, check.assert.path);
      switch (check.assert.op) {
        case 'exists': return Array.isArray(val) ? val.length > 0 : (val !== undefined && val !== null && val !== '');
        case 'equals': return JSON.stringify(val) === JSON.stringify(check.assert.value);
        case 'matches': try { return new RegExp(check.assert.pattern).test(val === undefined ? '' : String(val)); } catch (e) { return false; }
        case 'changed':
          if (!haveBaseline) { baseline = JSON.stringify(val); haveBaseline = true; return false; }
          return JSON.stringify(val) !== baseline;
        default: return false;
      }
    }
    function tick() {
      if (stopped) return;
      if (Date.now() - startedAt > timeoutMs) { onDone(false); return; }
      tunnel(check.path, { method: check.method || 'GET' }).then(function (res) {
        if (stopped) return;
        var pass = res.status < 400 && passes(res.json || {});
        if (pass) { onDone(true); return; }
        setTimeout(tick, pollMs);
      }).catch(function () { if (!stopped) setTimeout(tick, pollMs); });
    }
    tick();
    return function stop() { stopped = true; };
  }
  var _tutRunnerStop = null;
  function tutorialOpenRunner(lesson, progressRow) {
    if (_tutRunnerStop) { _tutRunnerStop(); _tutRunnerStop = null; }
    var idx = Math.min(progressRow.stepIndex, lesson.steps.length - 1);
    var step = lesson.steps[idx];
    var target = (step.kind === 'target' || step.kind === 'action') ? step.target : null;
    tutorialHighlight(target);
    openDialog(step.title || lesson.title, function (body, close) {
      body.appendChild(h('div', { class: 'sub', style: 'margin-bottom:8px' }, ['Step ' + (idx + 1) + ' of ' + lesson.steps.length]));
      body.appendChild(h('p', { style: 'color:var(--ink-2)' }, [step.body]));
      if (step.kind === 'action' && step.safety === 'confirm-required') {
        body.appendChild(h('p', { class: 'err' }, ['This can\'t be undone. You\'ll be asked to confirm first.']));
      }
      var verifyNote = null;
      if (step.kind === 'verify') {
        verifyNote = h('div', { class: 'sub' }, ['Waiting for the change…']);
        body.appendChild(verifyNote);
      }
      var actions = h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [
        h('button', { class: 'btn', onclick: function () {
          close(); tutorialClearHighlight();
          if (_tutRunnerStop) { _tutRunnerStop(); _tutRunnerStop = null; }
          tutorialPost(lesson.id, { type: 'dismiss' }).then(function (row) { tutorialUpsertProgress(row); }).catch(function () {});
        } }, ['Close']),
      ]);
      if (step.kind !== 'verify') {
        actions.appendChild(h('button', { class: 'btn p', onclick: function () {
          close();
          tutorialPost(lesson.id, { type: 'advance', tutorialVersion: lesson.version }).then(function (row) {
            tutorialUpsertProgress(row);
            if (row.status === 'completed') { tutorialClearHighlight(); toast('Tutorial complete'); return; }
            tutorialOpenRunner(lesson, row);
          }).catch(function (e) { toast(e.message, true); });
        } }, [idx + 1 >= lesson.steps.length ? 'Finish' : 'Next']));
      }
      body.appendChild(actions);
      if (step.kind === 'verify') {
        _tutRunnerStop = tutorialPollVerify(step.check, function (passed) {
          if (!passed) { if (verifyNote) verifyNote.textContent = 'Still waiting. Close and resume any time from Tutorials.'; return; }
          if (verifyNote) verifyNote.textContent = 'Done';
          tutorialPost(lesson.id, { type: 'advance', tutorialVersion: lesson.version }).then(function (row) {
            tutorialUpsertProgress(row);
            close(); tutorialClearHighlight();
            if (row.status === 'completed') { toast('Tutorial complete'); return; }
            tutorialOpenRunner(lesson, row);
          }).catch(function (e) { toast(e.message, true); });
        });
      }
    });
  }
  function tutorialStartOrResume(lesson) {
    tutorialPost(lesson.id, { type: 'start' }).then(function (row) { tutorialUpsertProgress(row); tutorialOpenRunner(lesson, row); }).catch(function (e) { toast(e.message, true); });
  }
  async function screenTutorial() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('tutorial', content);
    try {
      tutorialLessons = await api('/v1/tutorial/lessons');
      tutorialProgress = await api('/v1/tutorial/progress');
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Tutorials didn\'t load', e.message));
      return;
    }
    content.innerHTML = '';
    var lessons = tutorialVisibleLessons();
    if (!lessons.length) {
      content.appendChild(notBuilt('No tutorials yet', 'None match your role.'));
    } else {
      lessons.forEach(function (l) {
        var prog = tutorialProgressFor(l.id);
        var status = prog ? prog.status : 'not_started';
        var label = status === 'completed' ? 'Replay' : (status === 'in_progress' ? 'Resume' : 'Start');
        content.appendChild(h('div', { class: 'card' }, [
          h('div', { class: 'card-hd' }, [h('h2', {}, [l.title]), h('span', { class: 'chip ' + (status === 'completed' ? 'g' : status === 'in_progress' ? 'b' : 'n') }, [status.replace(/_/g, ' ')])]),
          h('p', { class: 'card-note' }, [l.summary]),
          h('button', { class: 'btn p', onclick: function () { tutorialStartOrResume(l); } }, [label]),
        ]));
      });
    }
    content.appendChild(h('div', { class: 'card' }, [
      h('button', { class: 'btn', style: 'color:var(--red)', onclick: function () {
        openDialog('Reset progress?', function (body, close) {
          body.appendChild(h('p', { style: 'color:var(--ink-2)' }, ['Clears your tutorial progress in every workspace. This can\'t be undone.']));
          body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [
            h('button', { class: 'btn', onclick: close }, ['Cancel']),
            h('button', { class: 'btn p', onclick: function () {
              api('/v1/tutorial/reset', { method: 'POST' }).then(function () { close(); toast('Progress reset'); tutorialProgress = []; screenTutorial(); }).catch(function (e) { toast(e.message, true); });
            } }, ['Reset']),
          ]));
        });
      } }, ['Reset progress']),
    ]));
  }

  /* ---- Always-on Ruh (owner rulings 2026-10-06): ruh.js draws the badge, panel, urgent pop-up and
   * RuhConfirm; this console hands it the tunnel and opens a note's screen (`#/<section>`). ---- */
  var ruhOn = false;
  function ruhStart() {
    if (ruhOn || !window.RaRuh) return;
    ruhOn = true;
    RaRuh.start({
      console: 'platform',
      call: function (method, path, body) { return tunnel(path, body === undefined ? { method: method } : { method: method, body: body }); },
      open: function (i) {
        var m = /^#\/([a-z-]+)/.exec(String(i.deepLink || '')), id = m && idOfRoute(m[1]);
        if (!id || !visibleNav().some(function (n) { return n.id === id; })) return false;
        go(id); return true;
      },
      canSettings: function () { return hasPerm('platform:ruh_setting:write'); },
      toast: function (msg, bad) { toast(msg, bad); },
    });
  }

  async function render() {
    if (!session.token) {
      if (await tryConsumeAssertion()) { render(); return; }
      if (await tryRestoreSession()) { render(); return; }
      renderLogin();
      return;
    }
    ruhStart();
    var v = currentView();
    if (v === 'flags') return screenFlags();
    if (v === 'tutorial') return screenTutorial();
    if (v === 'tenants') return screenTenants();
    if (v === 'providers') return screenProviders();
    if (v === 'bridge') return screenBridge();
    if (v === 'picklight') return screenPickLight();
    if (v === 'deploy') return screenDeploy();
    if (v === 'support') return screenSupport();
    return screenHealth();
  }

  render();
})();
