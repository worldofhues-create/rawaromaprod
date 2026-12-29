/* Formula Vault console — a separate, NON-offline client for the existing formula backend
 * routes only (backend/cluster-formula). No service worker (any stray SW for this
 * origin/scope is unregistered on load) and nothing cached; since 2026-09-29 a web app
 * manifest only, so it can open in its own app window (focus.js, owner requirement "consoles
 * open full screen"). No localStorage/IndexedDB/sessionStorage for
 * formula (or session) data — the access token lives in a JS closure variable only and is
 * lost on reload by design (§109.4 "short idle session"). No analytics. No formula payload
 * ever appears in a URL, query string, or console.log.
 *
 * Transport: the SAME encrypted /crypto/handshake + /rpc tunnel every RawProd client uses
 * (backend/api/src/crypto) — an ECDH-derived AES-256-GCM session wraps the whole request
 * (method/path/body/bearer token) into one opaque blob, so the browser network tab never
 * shows a readable path, token, or payload for any Vault call either. PB-03 remainder (V4
 * §109.1): this console talks to TWO backends over TWO independent instances of that tunnel —
 * `VAULT_API` (the standalone Vault EC2, every formula/vault route) and `MAIN_API` (the main
 * app box, `/auth/alembic-assertion` + `/me` only — see section 1's header below for why).
 *
 * Visual language (RP-NEW-UI part 3): RAC OS's new UI, as the design prototype "RAC Console Vault" draws
 * the Vault and RAC OS's own Vault desk (/studio/vault) builds it. The colours, faces and motion are
 * @alembic/ui's, copied into new-ui/ (tokens.css, motion.css; VENDORED.json says from where), and
 * new-ui/rp-vault.css is this console's own sheet over them. The old contract's sheets
 * (rac-console.css, alembic-tokens.css, vault.css) still load underneath for the panels every RawProd
 * console shares (Ruh, Ask Ruh, the import panel, focus mode); rp-vault.css points their colour names
 * at the brand's. The secure-zone strip and the reveal panel stay: SECURITY CONTEXT, not a separate brand.
 * Only the drawing changed: every call, address, id and step-up rule below is as it was
 * (e2e/specs/vault/rp-vault-ui.spec.ts holds the rebuild to the calls recorded from the old console).
 */
(function () {
  'use strict';

  /* ---------------------------------------------------------------------------------------
   * 0. kill any stray service worker for this origin (defence in depth — none is registered
   *    by this app, but a prior local-dev experiment or a misconfigured deploy might have
   *    left one behind; §109.4 requires this console never run offline/cached).
   * --------------------------------------------------------------------------------------- */
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then(function (regs) {
      regs.forEach(function (r) { r.unregister(); });
    }).catch(function () {});
  }

  /* ---------------------------------------------------------------------------------------
   * 1. backend base(s) + encrypted tunnel (own implementation — this console shares no code
   *    with web/app.js, per the lane boundary; the WIRE PROTOCOL is the same because it's
   *    the backend's existing contract, not a copy of that file).
   *
   *    PB-03 remainder (V4 §109.1): TWO separate backends, TWO separate encrypted channels.
   *    `VAULT_API` is the standalone Vault EC2 (`vault-main.ts`/`VaultAppModule`) — every
   *    formula/vault route (`/v1/formulas`, `/v1/vault/materials`, …). It does NOT run
   *    `cluster-org`'s `AuthController` (no main-DB credential on that box at all — see
   *    `vault-app.module.ts`'s header), so `/auth/alembic-assertion` and `/me` are NOT
   *    reachable there. `MAIN_API` is the main app box (the SAME one every other RawProd
   *    console signs in against) — used ONLY for those two auth calls. Each backend runs its
   *    OWN `SessionKeysService` (in-memory per process — `backend/api/src/crypto`), so each
   *    needs its OWN independent ECDH handshake/AES session; `makeChannel` below is that
   *    per-backend state, instantiated twice.
   *
   *    Defaulting `MAIN_API` to `API` (this console's own `VAULT_API`/dev-fallback value) when
   *    unset keeps this a no-op today wherever the interim topology still runs the Vault box
   *    on the full AppModule (both consoles the same origin) — a deploy only needs to set
   *    `window.MAIN_API` once vault-api is actually cut over to `vault-main.ts`.
   * --------------------------------------------------------------------------------------- */
  // Backend base: same-origin '' always, unless overridden with window.VAULT_API — see
  // web/shell.js's own header comment for why a localhost-only :3000 guess here is wrong for
  // this codebase's actual (nginx reverse-proxy, same origin) local and deployed topology.
  var API = (typeof window.VAULT_API === 'string') ? window.VAULT_API : '';
  var MAIN_API = (typeof window.MAIN_API === 'string') ? window.MAIN_API : API;

  function te(s) { return new TextEncoder().encode(s); }
  function b64(bytes) {
    var s = '', CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    return btoa(s);
  }
  function ub64(s) {
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function VaultError(code, message, status) {
    this.code = code; this.message = message; this.status = status;
  }
  VaultError.prototype = Object.create(Error.prototype);

  /** One independent encrypted channel (handshake + /rpc) bound to `base`. Returns a `call(path,
   * opts)` that mirrors the old module-level `tunnel()`. Each backend (Vault box, main app box)
   * gets its own instance — the AES session key from one is meaningless to the other's
   * `SessionKeysService`. */
  function makeChannel(base) {
    var aesKey = null, keyId = null, handshakePromise = null;

    function handshake() {
      if (aesKey) return Promise.resolve();
      if (handshakePromise) return handshakePromise;
      handshakePromise = (async function () {
        var kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        var pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
        var res = await fetch(base + '/crypto/handshake', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientPub: b64(pub) }),
        });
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
    async function seal(plaintext) {
      var iv = crypto.getRandomValues(new Uint8Array(12));
      var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, aesKey, te(plaintext)));
      var out = new Uint8Array(12 + ct.length);
      out.set(iv, 0); out.set(ct, 12);
      return b64(out);
    }
    async function open(blob) {
      var raw = ub64(blob);
      var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, aesKey, raw.slice(12));
      return new TextDecoder().decode(pt);
    }

    /** POST any REST call through this channel's single opaque /rpc envelope. Never call
     * fetch() directly for a formula/vault/auth route elsewhere in this file — these two
     * channels are the only chokepoints, so "no formula payload in the network tab" is true
     * by construction, not by convention. */
    return async function tunnel(path, opts) {
      opts = opts || {};
      try { await handshake(); } catch (e) { handshakePromise = null; throw new VaultError('NETWORK', 'Can\'t connect to the Vault. Check the network and try again.', 0); }
      var payload = { method: (opts.method || 'GET').toUpperCase(), path: path };
      if (opts.body !== undefined) payload.body = opts.body;
      if (opts.idemKey) payload.idempotencyKey = opts.idemKey; // SWEEP2-R1: the Vault API honours it (formula.idempotency_key)
      if (session.token) payload.token = session.token;
      // WALK2-RP-34: an unreachable Vault API surfaced the browser's 'Failed to fetch' on every screen.
      var res, envelope;
      try {
        res = await fetch(base + '/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-ra-key': keyId },
          body: JSON.stringify({ enc: await seal(JSON.stringify(payload)) }),
        });
        envelope = await res.json();
      } catch (netErr) { aesKey = null; handshakePromise = null; throw new VaultError('NETWORK', 'Can\'t connect to the Vault. Check the network and try again.', 0); }
      if (!envelope || !envelope.data || !envelope.data.enc) {
        // Transient failure (cold start / dropped connection) — reset and let the caller retry.
        aesKey = null; handshakePromise = null;
        throw new VaultError('NETWORK', 'Can\'t connect. Try again.', 0);
      }
      var inner = JSON.parse(await open(envelope.data.enc));
      var body = inner.body ? JSON.parse(inner.body) : null;
      return { status: inner.status, json: body };
    };
  }

  var vaultTunnel = makeChannel(API);
  var mainTunnel = makeChannel(MAIN_API);

  /** Call the tunnel and throw a VaultError on any >=400, carrying the server's error code
   * (AUTH_STEP_UP_REQUIRED, AUTH_FORBIDDEN, VALIDATION_FAILED, …) so callers can react —
   * e.g. the fresh-auth prompt fires specifically on AUTH_STEP_UP_REQUIRED, never on a
   * generic catch-all. */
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
  async function callTunnel(tunnel, path, opts) {
    if (!(opts && (opts.ruhConfirmed || opts.raOnced))) { var once = raOnce(path, opts, function (key) { return callTunnel(tunnel, path, Object.assign({}, opts, { raOnced: true, idemKey: key })); }); if (once) return once; }
    var r = await tunnel(path, opts);
    // Always-on Ruh (owner rulings 2026-10-06): a guarded action answered RUH_CONFIRM_REQUIRED —
    // RuhConfirm (ruh.js) shows the risks, and with a typed reason the same call goes again on the
    // same channel. A warning never blocks; every rule the Vault enforces still applies.
    if (window.RaRuh && RaRuh.needsConfirm(r) && !(opts && opts.ruhConfirmed)) r = await RaRuh.guard(r, opts || {}, function (o) { return tunnel(path, o); });
    if (r.status >= 400) {
      var err = (r.json && r.json.error) || {};
      throw new VaultError(err.code || 'UNKNOWN', err.message || (r.status === 403 ? 'Your role does not allow this. Ask the owner if you need it.' : 'That did not go through. Try again in a minute.'), r.status);
    }
    return r.json ? r.json.data : null;
  }
  /** Every formula/vault route — the Vault EC2 (`VAULT_API`). */
  function api(path, opts) { return callTunnel(vaultTunnel, path, opts); }
  /** A list route's rows. The server's envelope lifts a `{ items, nextCursor }` page into `data`
   * (the rows array) + `meta.cursor`, so `api()` already returns the array — reading `.items` off it
   * was always undefined and every list/audit screen rendered empty. */
  function pageItems(page) { return Array.isArray(page) ? page : ((page && page.items) || []); }
  /** Every row of a list route, following `meta.cursor` page by page. `api()` returns only `data`
   * and drops the cursor, so a screen reading one page stopped at 100 rows with nothing saying so —
   * the formula screen filtered the newest 100 versions of ALL formulas down to one, showed an older
   * formula as "No versions yet" and offered v1 again. A failed page throws (never a short list). */
  async function apiAll(path) {
    var out = [], cursor = null, guard = 0;
    do {
      var r = await vaultTunnel(path + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      if (r.status >= 400) { var err = (r.json && r.json.error) || {}; throw new VaultError(err.code || 'UNKNOWN', err.message || 'That did not go through. Try again in a minute.', r.status); }
      var d = r.json && r.json.data; out = out.concat(Array.isArray(d) ? d : ((d && d.items) || []));
      cursor = (r.json && r.json.meta && r.json.meta.cursor) || (d && d.nextCursor) || null;
    } while (cursor && ++guard < 200);
    return out;
  }
  /** The main app box (`MAIN_API`): `/auth/alembic-assertion` and `/me` (it holds
   * `iam.user_master`), and — lane produce, 2026-09-29 — `GET /v1/produce/formula-needs`, the
   * factory's list of products blocked for want of an approved formula (product code, SKU, how
   * much is waiting; nothing from the Vault). The browser asks the main box; the Vault box still
   * never calls it. */
  function mainApi(path, opts) { return callTunnel(mainTunnel, path, opts); }

  /* ---------------------------------------------------------------------------------------
   * 2. session (in-memory ONLY — never persisted; a reload always returns to the login
   *    screen, which is the correct behaviour for a short-idle-session secure console, §109.4).
   *    Unlike Factory and Platform, this console never asks the tunnel to keep its session in
   *    the saved-session cookie (backend/api/src/crypto/session-cookie.ts): a reload means a
   *    fresh ALEMBIC step-up, by design. "Sign in via ALEMBIC" carries ?open=vault, so that
   *    step-up returns here in the same tab (docs/bridge/CONSOLE_SIGN_IN.md).
   * --------------------------------------------------------------------------------------- */
  var session = { token: null, iat: 0, email: null, userId: null, roles: [], permissions: [] };
  var FRESH_WINDOW_S = 300; // must match backend/backend-kernel FreshAuth default

  function hasPerm(p) { return session.permissions.indexOf(p) >= 0; }
  function isFresh() { return session.token && (Date.now() / 1000 - session.iat) < (FRESH_WINDOW_S - 15); }

  /* PB-04 / SB-02: password sign-in is retired for launch (FINAL_OS §2.4/§9). ALEMBIC's
   * email-OTP session is the only online staff identity rail; this exchanges a short-lived
   * signed assertion (minted there, on "Open Vault") for a session here, the same shape
   * `POST /auth/login` used to mint. `backend/cluster-org/src/auth/auth.service.ts` refuses
   * `/auth/login` unconditionally once APP_ENV=prod. */
  async function loginWithAssertion(assertion) {
    var data = await mainApi('/auth/alembic-assertion', { method: 'POST', body: { assertion: assertion } });
    session.token = data.accessToken;
    session.iat = Math.floor(Date.now() / 1000); // token was just minted — this IS its iat
    session.email = (data.user && data.user.email) || null;
    var me = await mainApi('/me');
    session.userId = me.userId;
    session.roles = me.roles || [];
    session.permissions = me.permissions || [];
  }

  /* The reload still ends the session (§109.4); these only tell the person before and after.
   * The marker lives in this tab's history entry, not in storage: it is one flag, no session data.
   * It is stamped by render() while signed in, not on pagehide: Chromium drops a replaceState made
   * during a reload's unload, so the message never showed (found by running it in a browser). */
  var leavingForSignIn = false, sessionEndedNote = !!(history.state && history.state.vaultEnded);
  if (sessionEndedNote) history.replaceState(null, '', location.href);
  window.addEventListener('beforeunload', function (e) {
    if (session.token && !leavingForSignIn) { e.preventDefault(); e.returnValue = ''; }
  });

  function logout() {
    if (window.RaRuh) RaRuh.stop();
    ruhOn = false;
    session.token = null; session.iat = 0; session.email = null; session.userId = null; session.roles = []; session.permissions = []; peopleDir = null;
    history.replaceState(null, '', location.href);
    location.hash = '';
    render();
  }

  /* Where "Open ALEMBIC" sends the browser to confirm a fresh code — same deploy-time
   * convention as `VAULT_API`/`PLATFORM_API`. Unset is an honest "not configured", never a
   * guessed URL. */
  var ALEMBIC_CONSOLE_URL = (typeof window.ALEMBIC_CONSOLE_URL === 'string') ? window.ALEMBIC_CONSOLE_URL : '';
  // ?open=vault: once the person has confirmed a fresh code, ALEMBIC hands this console an
  // assertion in the same tab (docs/bridge/CONSOLE_SIGN_IN.md). Built from the configured URL.
  function alembicSignInUrl(target) {
    if (!ALEMBIC_CONSOLE_URL) return '';
    try { var u = new URL(ALEMBIC_CONSOLE_URL, location.href); u.searchParams.set('open', target); return u.toString(); }
    catch (e) { return ALEMBIC_CONSOLE_URL; }
  }

  /* Consumes `#assertion=...` left in the URL by an ALEMBIC redirect. `history.replaceState`
   * does not fire `hashchange`, so this cannot loop back into itself — see the identical
   * mechanism (and the fragment-not-query-string reasoning) in web-platform/platform.js. */
  var consumingAssertion = false;
  /* RELAY-W4 (LD-261, LD-272): RAC OS's "New version" never types a recipe line; it hands the person
   * here, at the formula, with `&to=` beside the assertion in the same fragment. Only this console's
   * own three screens are honoured (one formula, one version, the needed list); anything else lands
   * on the formula list, as every hand-off did before. Read BEFORE the scrub below. */
  function handoffDestination(hash) {
    var m = /(?:^|[#&])to=(?:((?:formula|version)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|(needed))(?:&|$)/.exec(hash || '');
    return m ? '#/' + (m[1] || m[2]) : '#/formulas';
  }
  async function tryConsumeAssertion() {
    var m = /(?:^|[#&])assertion=([^&]+)/.exec(location.hash);
    if (!m || consumingAssertion) return false;
    consumingAssertion = true;
    var token = decodeURIComponent(m[1]);
    var landing = handoffDestination(location.hash);
    // Scrub the fragment BEFORE the exchange, not after — a single-use token must not sit in
    // the address bar even for the duration of one network round trip, and this also means a
    // later `location.hash = '#/formulas'` below cannot be clobbered by a stale scrub.
    history.replaceState(null, '', location.pathname + location.search);
    try {
      await loginWithAssertion(token);
      if (!hasPerm('formula:actual:read') && !session.permissions.some(function (p) { return p.indexOf('formula:') === 0; }) && !hasPerm('platform:flag:write')) {
        toast('This account has no Vault access. Ask an admin for a formulator or approver role.', true);
        logout();
      } else {
        location.hash = landing;
      }
    } catch (e) {
      toast('Sign-in didn\'t complete. ' + ((e instanceof VaultError) ? e.message : 'Try again.'), true);
    }
    consumingAssertion = false;
    return true;
  }

  /** Offer to re-authenticate on ALEMBIC. Password re-entry is retired, so there is no way
   *  to mint a fresh token IN PLACE any more — ALEMBIC is a separate, sole identity provider
   *  (FINAL_OS §2.4/§9) and this console holds no credential of its own to re-present.
   *
   *  THE TRADE-OFF, WRITTEN DOWN rather than pretended away: the old inline password prompt
   *  could retry the caller's pending action after re-auth, in place. A trip to ALEMBIC
   *  cannot — this console keeps nothing in storage by design (§109.4, "short idle
   *  session"), so coming back from ALEMBIC (same tab, via ?open=vault) is a NEW session,
   *  not a resumed one.
   *  `withFreshAuth` below ends this tab's session rather than leave it holding a stale
   *  token, and the operator is told to repeat the action once signed in again — an honest
   *  extra step, not a silent "resume" this app cannot actually do. */
  function offerReauthViaAlembic() {
    return new Promise(function (resolve) {
      openDialog('Confirm it\'s you', function (body, close) {
        body.appendChild(h('p', { style: 'margin-bottom:12px;color:var(--ink-2)' }, [
          'Confirm a new code in RAW OS sign-in. You\'ll come straight back here; then repeat the action.',
        ]));
        var actions = h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [
          // data-focus-skip: this click leaves for ALEMBIC, so focus.js must not go full screen on it.
          h('button', { class: 'btn p', 'data-focus-skip': '', onclick: function () {
            close(); resolve(); leavingForSignIn = !!ALEMBIC_CONSOLE_URL;
            if (ALEMBIC_CONSOLE_URL) location.assign(alembicSignInUrl('vault'));
          } }, ['Open RAW OS sign-in →']),
          h('button', { class: 'btn', onclick: function () { close(); resolve(); } }, ['Cancel']),
        ]);
        body.appendChild(actions);
        if (!ALEMBIC_CONSOLE_URL) {
          body.appendChild(h('div', { class: 'err' }, ['Sign-in is not switched on here yet. Ask your administrator.']));
        }
      });
    });
  }

  /** Run `fn` (an async function making one or more `api()` calls). If it fails with
   * AUTH_STEP_UP_REQUIRED — or the client already knows the token is stale — this console can
   * no longer re-prove freshness itself (see `offerReauthViaAlembic`): it ends the session and
   * refuses, naming the one door that remains. */
  async function withFreshAuth(fn) {
    if (isFresh()) {
      try { return await fn(); }
      catch (e) {
        if (!(e instanceof VaultError) || e.code !== 'AUTH_STEP_UP_REQUIRED') throw e;
      }
    }
    await offerReauthViaAlembic();
    sessionEndedNote = true;
    logout();
    throw new VaultError('REAUTH_REQUIRED', 'Confirm a new code in RAW OS sign-in, then open Vault again.', 0);
  }

  /* ---------------------------------------------------------------------------------------
   * 3. tiny DOM helpers
   * --------------------------------------------------------------------------------------- */
  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    attrs = attrs || {};
    for (var k in attrs) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'html') el.innerHTML = attrs[k];
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined) el.setAttribute(k, attrs[k]);
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return el;
  }
  function icon(path, size) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', size || 14); svg.setAttribute('height', size || 14);
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('class', 'ic');
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', path);
    svg.appendChild(p);
    return svg;
  }
  var ICONS = {
    lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
    layers: 'M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
    shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
    clipboard: 'M9 4h6v3H9zM8 5H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2',
    activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
    logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
    menu: 'M3 6h18M3 12h18M3 18h18',
    panel: 'M4 4h16v16H4zM10 4v16',
    alert: 'M12 9v4M12 17h.01M10.3 3.3 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.3a2 2 0 0 0-3.4 0z',
    plus: 'M12 5v14M5 12h14',
    help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.5 9a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 3.5M12 17h.01',
  };
  // The dock's glyph set (dock.js) gives every section its own artwork.
  if (window.RaDock) Object.keys(RaDock.GLYPHS).forEach(function (k) { if (!ICONS[k]) ICONS[k] = RaDock.GLYPHS[k]; });

  function toast(msg, bad) {
    var t = h('div', { class: 'toast' + (bad ? ' bad' : ''), role: bad ? 'alert' : 'status', 'aria-live': bad ? 'assertive' : 'polite' }, [h('span', { class: 'd' }), msg]);
    document.body.appendChild(t);
    if (window.RaSound) { if (bad) RaSound.play('alert'); else RaSound.cue(msg); }
    setTimeout(function () { t.remove(); }, bad ? 6000 : 3400);
  }

  var dialogRoot = null;
  function closeDialog() {
    if (dialogRoot) { dialogRoot.remove(); dialogRoot = null; }
  }
  /** A true modal (.xp-scrim/.xp-sheet), Escape closes it, per PORTING_GUIDE's ExpandSheet
   * recipe. `bodyFn(container, close)` builds the body and gets a close() callback. */
  function openDialog(title, bodyFn) {
    closeDialog();
    var scrim = h('div', { class: 'xp-scrim open', onclick: function () { closeDialog(); } });
    var body = h('div', { class: 'xp-sheet-bd' });
    var sheet = h('div', { class: 'glass glass-deep xp-sheet open', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, style: 'max-width:520px' },
      [h('div', { class: 'xp-sheet-hd' }, [h('h2', { class: 't-h1' }, [title]), h('button', { class: 'xp', 'aria-label': 'Close', onclick: function () { closeDialog(); } }, [raw(CI.x)])]), body]);
    sheet.addEventListener('click', function (e) { e.stopPropagation(); });
    dialogRoot = h('div', {}, [scrim, sheet]);
    document.body.appendChild(dialogRoot);
    bodyFn(body, closeDialog);
    document.addEventListener('keydown', function onKey(e) {
      if (e.key === 'Escape') { closeDialog(); document.removeEventListener('keydown', onKey); }
    });
    // Focus starts inside the dialog (its first field or button), for the keyboard and screen readers.
    var first = sheet.querySelector('input,select,textarea,button:not(.xp)'); if (first) first.focus();
  }

  function promptReason(label) {
    return new Promise(function (resolve) {
      openDialog(label || 'Reason required', function (body, close) {
        var err = h('div', { class: 'err' });
        var reason = h('textarea', { placeholder: 'e.g. QA investigation, batch mismatch' });
        body.appendChild(h('p', { style: 'margin-bottom:12px;color:var(--ink-2)' },
          ['Your name, reason and the time are logged.']));
        body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Reason']), reason]));
        body.appendChild(err);
        var submit = h('button', { class: 'btn r' }, ['Reveal']);
        submit.addEventListener('click', function () {
          if (reason.value.trim().length < 3) { err.textContent = 'A reason is required.'; return; }
          resolve(reason.value.trim()); close();
        });
        body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [
          submit,
          h('button', { class: 'btn', onclick: function () { resolve(null); close(); } }, ['Cancel']),
        ]));
        setTimeout(function () { reason.focus(); }, 0);
      });
    });
  }

  // §109.8 lifecycle: DRAFT → VERSIONED → REVIEW → APPROVED → LOCKED → SUPERSEDED, plus the
  // pre-existing terminal REJECTED/ARCHIVED.
  /* RAC-CODES-RP-2: a formula keyed to a RAC product + grade (RAC 27 / 1150 / ALIKE)
     names its versions F{n}: 'RAC 27 / 1150 / ALIKE / F3'. Any other formula keeps 'v{n}'.
     Same rule as web/rac-code.js `version`, asserted equal by contract-guard-rac-codes.test.ts. */
  function racVersion(formulaCode, n) {
    var c = String(formulaCode || '').trim();
    return /^RA[CW] \d{2} \/ \d{4} \/ (RESEMBLE|ALIKE|CLOSE)$/.test(c) ? c + ' / F' + n : 'v' + n; // RAW-NAME: new codes RAW, issued RAC
  }
  function statusChip(status) {
    var tone = { DRAFT: 'n', VERSIONED: 'n', REVIEW: 'a', APPROVED: 'g', LOCKED: 'g', SUPERSEDED: 'a', REJECTED: 'r', ARCHIVED: 'a' }[status] || 'n';
    var word = { DRAFT: 'Draft', VERSIONED: 'Finalized', REVIEW: 'In review', APPROVED: 'Approved', LOCKED: 'Locked', SUPERSEDED: 'Replaced by newer', REJECTED: 'Rejected', ARCHIVED: 'Archived' }[status];
    return h('span', { class: 'chip ' + tone }, [word || (status ? String(status).charAt(0) + String(status).slice(1).toLowerCase().replace(/_/g, ' ') : 'Unknown')]);
  }
  function fmtDt(v) { if (!v) return '—'; var d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }

  /* ---------------------------------------------------------------------------------------
   * 3b. "How to use the Vault" — ticket G4's how-to for this console. Deliberately the ONLY
   * tutorial-related thing this console gets: a STATIC, read-only help panel. No lesson
   * runner, no ACTION dispatch, no VERIFY polling (which would mean an automated script
   * touching real formula data), no progress persistence, no fetch, no localStorage/
   * sessionStorage/IndexedDB — every word below is a hardcoded string built with the same
   * `h()` DOM builder every other screen in this file uses (never innerHTML), reusing the
   * existing `openDialog` true-modal primitive. This keeps every constraint in this file's own
   * header (§109.4: no manifest/SW/caching, formula data never leaves this page, no analytics)
   * intact — a how-to panel has nothing to do with any of those, so it changes none of them.
   * --------------------------------------------------------------------------------------- */
  function howToSection(title, lines) {
    return h('div', { style: 'margin-bottom:16px' }, [
      h('h3', { style: 'margin:0 0 6px;font:var(--w-med) var(--t-h3)/1.3 var(--font-ui)' }, [title]),
      h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
        lines.map(function (line) { return h('p', { style: 'margin:0;color:var(--ink-2);font:var(--w-reg) var(--t-body)/var(--lh-body) var(--font-ui)' }, [line]); })),
    ]);
  }
  function openVaultHowTo() {
    openDialog('Help', function (body) {
      body.appendChild(howToSection('Sessions', [
        'Vault is separate from Factory. Reloading ends your session; open Vault from RAW OS sign-in to sign in again.',
        'You see only the formulas your role and grants allow.',
      ]));
      body.appendChild(howToSection('Versions', [
        'Draft → Versioned → Review → Approved → Locked. Rejected, archived and superseded versions stay read-only.',
      ]));
      body.appendChild(howToSection('Reveals', [
        'Revealing a formula asks for a reason. Who, why and when are logged and can\'t be edited.',
        'You are responsible for any screenshot or copy of revealed content.',
      ]));
      body.appendChild(howToSection('Recipes', [
        'Recipes needed lists every factory product\'s formula. Rooh (automation) drafted each one; single chemicals are already sealed at 100 % and only need approving.',
        'Import from a sheet gives you an Excel file with your products and ingredients to choose from. Fill in the recipes, upload it, read the preview, then import.',
        'A formulator enters a blend\'s recipe, or uploads many at once as CSV (Product code, Material code or Material name, Percentage, and if you want Stage and Sequence). The file is read here in the Vault — nothing leaves it.',
        'Check shows every line: unmatched materials are named, a total that is not 100 % is a warning, a percentage of 0 or less stops the upload. Seal writes every recipe or none.',
      ]));
      body.appendChild(howToSection('Approvals', [
        'Approvers can approve, reject or lock a submitted version. Authors can\'t approve their own work.',
      ]));
      body.appendChild(howToSection('Audit', [
        'Access audit lists every reveal and decision. Production audit lists coded instructions resolved for the floor.',
      ]));
    });
  }

  /* ---------------------------------------------------------------------------------------
   * 4. router — ids only in the hash, never formula content.
   * --------------------------------------------------------------------------------------- */
  window.addEventListener('hashchange', render);

  function currentRoute() {
    var raw = location.hash.replace(/^#\/?/, '');
    var parts = raw.split('/').filter(Boolean);
    return { view: parts[0] || 'formulas', id: parts[1] || null };
  }

  /* ---------------------------------------------------------------------------------------
   * 5. shell + screens
   * --------------------------------------------------------------------------------------- */
  var root = document.getElementById('root');

  /* PB-04 / SB-02: no password form. The only door is ALEMBIC — a formulator/vault_approver
   * (or an admin, per the eligibility gate) signs in there and clicks "Open Vault", which is
   * itself gated behind a FRESH ALEMBIC step-up (see `rawprod-eligibility.ts` /
   * `rawprod-assertion.ts` in that repository) — this console's own FreshAuth window then
   * starts from that same moment. This screen renders only when there is no session AND no
   * assertion in the URL to consume (`tryConsumeAssertion`, above). */
  // UX-C: the one sign-in card all three RawProd consoles share (web/shell.js showLogin,
  // web-platform/platform.js renderLogin) — console name, one line, one button.
  function renderLogin() {
    root.innerHTML = '';
    var err = h('div', { class: 'err', role: 'alert' });
    var goBtn = h('a', { class: 'btn p', href: alembicSignInUrl('vault') || '#' }, ['RAW OS sign-in →']);
    if (!ALEMBIC_CONSOLE_URL) {
      goBtn.setAttribute('aria-disabled', 'true');
      err.textContent = 'Sign-in is not switched on here yet. Ask your administrator.';
    }
    var ended = sessionEndedNote ? h('p', { class: 'sub', role: 'status', id: 'vault-ended' }, ['Your session ended for security; sign in again.']) : null;
    sessionEndedNote = false;
    var card = h('div', { class: 'login-card' }, [
      raw('<span class="brand-lockup brand-lockup--login"><img class="brand-logo brand-logo--login" src="/logo/raw-logo-white.svg" alt="Research-led Aroma Works"></span>'),
      h('h1', { class: 'mark' }, ['Vault']),
      h('p', { class: 'sub' }, ['Research-led Aroma Works formula access.']),
      ended,
      goBtn, err,
    ]);
    root.appendChild(h('div', { class: 'login-wrap' }, [card]));
  }

  var NAV = [
    { id: 'formulas', label: 'Formulas', icon: 'lock', need: null },
    { id: 'audit-access', label: 'Access audit', icon: 'eye', need: 'formula:actual:read' },
    { id: 'audit-mfg', label: 'Production audit', icon: 'factory', need: 'formula:actual:read' },
    // Owner ruling 2026-09-28: raw-material compliance data and the IFRA/allergen certificates the
    // Vault calculates from it (formulator / vault_approver only — `vault:*` permissions).
    { id: 'compliance', label: 'Compliance data', icon: 'shield', need: 'vault:rm_compliance:read' },
    { id: 'certificates', label: 'Certificates', icon: 'award', need: 'vault:rm_compliance:read' },
    { id: 'missing', label: 'Missing data', icon: 'alert', need: 'vault:compliance_calc:read' },
    // Lane produce (owner requirement 2026-09-29): products the factory cannot make because no
    // approved formula exists for them — the formulators' and approvers' alert.
    { id: 'needed', label: 'Formula needed', icon: 'filePlus', need: 'formula:formula_version:read' },
    // Lane vaultsetup (owner decisions 2026-10-05, "Ruh drafts, one person approves"): every
    // factory product's formula shell and its recipe state; the recipe form and the CSV upload
    // (parsed here in the Vault — no AI); and the one-person bulk approval of submitted recipes.
    { id: 'recipes', label: 'Recipes needed', icon: 'testtube', need: 'formula:formula_version:read' },
    { id: 'review', label: 'Approve recipes', icon: 'clipCheck', need: 'formula:formula_approval:write' },
  ];
  var formulaNeeded = { count: null };
  // The ⌘1–9 order (dock.js's model: RaDock.pick caps and orders it). The Vault draws no dock now: the
  // navigation column lists every screen, and these are the same destinations by keyboard.
  // The day's work first; audits last.
  var DOCK_ORDER = ['formulas', 'needed', 'recipes', 'review', 'compliance', 'certificates', 'missing', 'audit-access', 'audit-mfg'];
  function dockNav() {
    var v = visibleNav(), keys = RaDock.pick(v.map(function (n) { return n.id; }), DOCK_ORDER, null);
    return keys.map(function (k) { return v.filter(function (n) { return n.id === k; })[0]; });
  }

  /* ---- shell kit: the few glyphs the shell draws itself (menu, close, search). This console shares
   * no code with web/shell.js, so they are repeated here. Styling is new-ui/rp-vault.css. */
  var CI = {
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15zM16 16l4.5 4.5"/></svg>',
  };
  function raw(html) { var t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; }
  /* Navigation column, as the prototype's: the whole list from 1180 up, icons only from 760, and under
   * 760 a drawer the top bar's menu button opens (body.rail-open). Nothing is docked to the bottom edge:
   * on a phone the old dock was a tab bar pinned there (native-app rule: no pinned footer). */
  var railOpen = false, prevView = null;
  function isPhone() { return window.innerWidth < 760; }
  function applyRail() {
    var phone = isPhone();
    document.body.classList.remove('rail-off', 'dock-away'); // the old shell's states; never set now
    document.body.classList.toggle('rail-open', !!session.token && phone && railOpen);
    document.body.classList.toggle('vx-rail-min', !!session.token && !phone && railOpen);
    var r = document.getElementById('pv-rail');
    // Off screen on a phone until opened: out of the tab order and the accessibility tree meanwhile.
    if (r) { if (!phone || railOpen) { r.removeAttribute('inert'); r.removeAttribute('aria-hidden'); } else { r.setAttribute('inert', ''); r.setAttribute('aria-hidden', 'true'); } }
    var t = document.getElementById('pv-nav-toggle');
    if (t) { t.setAttribute('aria-expanded', String(phone && railOpen)); t.setAttribute('aria-label', phone && railOpen ? 'Close the menu' : 'Open the menu'); }
  }
  function setRail(v) { railOpen = v; applyRail(); }
  function go(id) { if (isPhone()) railOpen = false; if (location.hash === '#/' + id) { render(); return; } location.hash = '#/' + id; }
  function visibleNav() { return NAV.filter(function (n) { return !n.need || hasPerm(n.need); }); }
  window.addEventListener('resize', applyRail);
  /* ---- Ask Aria (UX-E panel, UX-H answers): ALEMBIC's own panel (aria-panel.js,
   * AlembicAria.mount), fetched the first time it opens and opened from the top bar and the
   * dock's "Ask Aria · ⌘K", as in ALEMBIC.
   * Answers (UX-H): this console asks its own server's POST /v1/aria/ask through the encrypted
   * /rpc tunnel (so connect-src 'self' holds), and RawProd forwards it to ALEMBIC over the signed
   * rawprod_bridge channel; ALEMBIC answers as the ALEMBIC staff member this sign-in is bound to,
   * with that person's own permissions (same reasoning as web/shell.js's Ask Aria block).
   * THE VAULT SENDS LESS. Only the question and the console name: never the view (which Vault
   * screen someone is on is Vault context), never a formula, and no thread is kept in ALEMBIC
   * (persist is off here) — the server drops the view again on both sides regardless. The call
   * goes over the MAIN_API channel, the same one this console already signs in through: the
   * bridge secret lives on the main app box, never on the Vault box.
   * When GET /v1/aria/status says the bridge is not configured or this sign-in is not linked, the
   * panel keeps its honest "Aria answers in ALEMBIC" state and invents nothing. */
  var ARIA_HERE = 'I answer from the sales system\'s records, and this console has no connection to them yet. Ask me in the sales admin console.';
  var ariaApi = null, ariaLoading = null, ariaCtx = 'Vault', ariaMode = null, ariaMsg = '';
  function ariaView() { var i = ariaCtx.indexOf(' · '); return i < 0 ? 'Vault' : ariaCtx.slice(i + 3); }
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
    return mainTunnel('/v1/aria/status').then(function (r) {
      var d = r && r.status < 400 && r.json ? r.json.data : null;
      return d && d.available ? { live: true } : { live: false, message: (d && d.message) || ARIA_HERE };
    }).catch(function () { return { live: false, message: ARIA_HERE }; });
  }
  function ariaAsk(question, extra) {
    var body = { question: question, console: 'vault', persist: false };
    if (extra && extra.conversationId) body.conversationId = extra.conversationId;
    return mainTunnel('/v1/aria/ask', { method: 'POST', body: body }).then(function (r) {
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
    var msg = ariaMsg, panel = AlembicAria.mount({ context: ariaCtx, prompts: ['Where can I ask Rooh?'], parent: document.body,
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
    }).catch(function () { toast('Rooh didn\'t load. Try again.', true); });
  }
  // QuickDock keys: ⌘K Ask Aria (as ALEMBIC Admin/Agent), ⌘\ rail, ⌘1–8 dock destinations, ⌘/ the
  // go-to palette; Escape closes.
  document.addEventListener('keydown', function (e) {
    if (!session.token) return;
    if (e.key === 'Escape' && ariaApi && ariaApi.isOpen()) { ariaApi.close(); return; }
    if (e.key === 'Escape' && railOpen && isPhone()) { setRail(false); return; }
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
  // The prototype's shell ("RAC Console Vault", nav P:36-43, top bar P:48-56, page head P:61-64):
  // navigation column · top bar (menu on a phone, the screen's title, Ruh, Ask Ruh, go-to) · the page.
  // What each screen is for, said under its headline.
  var HELP = {
    formulas: 'Every formula you may see. Open one to see its versions and who can read it.',
    'audit-access': 'Every time someone revealed a formula or decided on a version: who, why and when.',
    'audit-mfg': 'Every time production asked for a recipe as coded floor instructions.',
    compliance: 'The safety data for each raw material (IFRA limits, allergens) that certificates are worked out from.',
    certificates: 'IFRA and allergen certificates worked out from each approved formula.',
    missing: 'Materials still missing safety data, so a certificate cannot be worked out yet.',
    needed: 'Products the factory cannot make yet because no approved formula exists for them.',
    recipes: 'Every factory product\'s formula and whether its recipe is entered. Enter one, or upload many from a spreadsheet.',
    review: 'Recipes waiting for approval. Tick the ones that are right and approve them together.'
  };
  // The navigation's sections, as the prototype groups them (FORMULAS · MATERIALS · CONTROL).
  var SECTIONS = [
    ['FORMULAS', ['formulas', 'review', 'needed', 'recipes']],
    ['MATERIALS', ['compliance', 'certificates', 'missing']],
    ['CONTROL', ['audit-access', 'audit-mfg']],
  ];
  // The signed-in person's roles in words (formulator → Formulator), as /me gave them; nothing invented.
  function roleWords() {
    var r = (session.roles || []).filter(function (x) { return typeof x === 'string' && x; }).map(function (x) { var t = x.replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); });
    return r.length ? r.join(' · ') : 'Vault';
  }
  function sectionOf(id) { var hit = SECTIONS.filter(function (g) { return g[1].indexOf(id) >= 0; })[0]; return hit ? hit[0] : 'FORMULAS'; }
  // The trail above the headline on record screens (Formulas › code › Version 2), each step a link back.
  function setPlace(steps) {
    var el = document.getElementById('vault-place'); if (!el) return;
    el.innerHTML = '';
    var ol = h('ol', { class: 'vx-trail' });
    steps.forEach(function (st) {
      ol.appendChild(h('li', {}, [st.hash ? h('a', { href: st.hash }, [st.label]) : h('span', { 'aria-current': 'page' }, [st.label])]));
    });
    el.appendChild(h('nav', { 'aria-label': 'You are here' }, [ol]));
    var last = steps[steps.length - 1]; var t = document.getElementById('vault-title'); if (t && last) t.textContent = last.label;
    var hd = document.getElementById('vault-headline'); if (hd && last) hd.textContent = last.label;
    document.title = (last ? last.label + ' · ' : '') + 'Vault · RAW OS';
  }
  function renderShell(activeView, contentEl, trail) {
    root.innerHTML = '';
    var visible = visibleNav();
    function navButton(n) {
      var on = n.id === activeView;
      var badge = n.id === 'needed' && formulaNeeded.count ? h('span', { class: 'vx-badge', 'aria-label': formulaNeeded.count + ' products need a formula' }, [String(formulaNeeded.count)]) : null;
      return h('button', { type: 'button', class: 'ri' + (on ? ' on' : ''), 'aria-current': on ? 'page' : null, title: n.label,
         onclick: function () { go(n.id); } }, [icon(ICONS[n.icon], 18), h('span', { class: 'nm' }, [n.label]), badge]);
    }
    var groups = [];
    SECTIONS.forEach(function (g) {
      var items = g[1].map(function (id) { return visible.filter(function (n) { return n.id === id; })[0]; }).filter(Boolean);
      if (items.length) groups.push(h('div', { class: 'vx-sec' }, [h('div', { class: 'rs' }, [g[0]])].concat(items.map(navButton))));
    });
    // A screen added to NAV and to no section still shows: under the first heading, never lost.
    var loose = visible.filter(function (n) { return !SECTIONS.some(function (g) { return g[1].indexOf(n.id) >= 0; }); });
    if (loose.length) groups.push(h('div', { class: 'vx-sec' }, loose.map(navButton)));
    var who = session.email || '';
    var tools = h('div', { class: 'vx-tools' }, [
      h('button', { type: 'button', class: 'vx-tool', onclick: openVaultHowTo, 'aria-label': 'Help', title: 'Help' }, [icon(ICONS.help, 16)]),
      h('button', { type: 'button', class: 'vx-tool', onclick: function () { railOpen = false; ariaReset(); document.body.classList.remove('rail-open', 'vx-rail-min'); logout(); }, 'aria-label': 'Sign out', title: 'Sign out' }, [icon(ICONS.logout, 16)]),
    ]);
    /* UX-F: the sound on/off switch, and the focus-mode switch (focus.js), sit between Help and Sign out.
     * UI switches only: each stores on/off, never formula or session data. */
    if (window.RaSound) RaSound.mountToggle(tools, tools.lastChild, 'vx-tool', '');
    if (window.RaFocus) RaFocus.mountToggle(tools, tools.lastChild, 'vx-tool', '');
    var rail = h('nav', { class: 'vx-nav', id: 'pv-rail', 'aria-label': 'Vault navigation' }, [
      h('div', { class: 'vx-brand' }, [
        h('button', { type: 'button', class: 'vx-home', 'aria-label': 'Vault home', onclick: function () { go(visible[0].id); } }, [
          raw('<img class="vx-mark" src="/logo/raw-logo-abyss.svg" alt="RAW">'),
          h('span', { class: 'vx-brand-t' }, ['Vault']),
          h('span', { class: 'vx-brand-site' }, ['INDORE']),
        ]),
        h('button', { type: 'button', class: 'vx-tool vx-close', 'aria-label': 'Close the menu', onclick: function () { setRail(false); } }, [raw(CI.x)]),
      ]),
      h('div', { class: 'vx-find' }, [h('button', { type: 'button', class: 'vx-search', 'aria-label': 'Go to a screen', title: 'Go to a screen', onclick: openPalette },
        [raw(CI.search), h('span', { class: 'nm' }, ['Go to']), h('span', { class: 'vx-kbd' }, ['⌘/'])])]),
      h('div', { class: 'vx-items' }, groups),
      tools,
      h('div', { class: 'vx-me' }, [
        h('span', { class: 'av' }, [(who || '?').slice(0, 2).toUpperCase()]),
        h('span', { class: 'who' }, [h('b', {}, [who]), h('small', {}, [roleWords()])]),
      ]),
    ]);
    var label = (NAV.filter(function (n) { return n.id === activeView; })[0] || {}).label || 'Vault';
    document.title = label + ' · Vault · RAW OS';
    ariaCtx = 'Vault · ' + label; if (ariaApi) ariaApi.setContext(ariaCtx);
    var bar = h('header', { class: 'vx-top' }, [
      h('button', { type: 'button', id: 'pv-nav-toggle', class: 'vx-menu', 'aria-label': 'Open the menu', 'aria-expanded': 'false', 'aria-controls': 'pv-rail', onclick: function () { setRail(!railOpen); } }, [raw(CI.menu)]),
      h('h1', { id: 'vault-title' }, [label]),
      h('span', { class: 'vx-grow' }),
      // Always-on Ruh: a quiet badge in the top bar. In the Vault it shows
      // the Vault's own notes only — counts, never formula content.
      window.RaRuh ? RaRuh.badge('gbtn') : null,
      h('button', { type: 'button', class: 'gbtn acc', 'aria-label': 'Ask Rooh', onclick: toggleAria }, [h('span', { class: 'vx-orb', 'aria-hidden': 'true' }), h('span', { class: 'nm' }, ['Ask Rooh'])]),
      h('button', { type: 'button', class: 'gbtn vx-round', 'aria-label': 'Go to a screen', title: 'Go to a screen · ⌘/', onclick: openPalette }, [raw(CI.search)]),
    ]);
    // The page head: the section in the code face, the screen's name as the headline, what it is for.
    var head = h('div', { class: 'vx-head' }, [
      h('span', { class: 'vx-eyebrow' }, ['Vault · ' + sectionOf(activeView)]),
      h('div', { id: 'vault-place' }),
      h('h2', { class: 'vx-h', id: 'vault-headline' }, [label]),
      !trail && HELP[activeView] ? h('p', { class: 'screen-help' }, [HELP[activeView]]) : null,
    ]);
    var view = h('section', { class: 'pageview vx-content' }, [head, contentEl]);
    var secure = h('div', { class: 'secure-banner' }, [h('span', { class: 'dot' }), h('span', {}, ['Secure zone · every reveal is logged']), h('span', { class: 'who-when' }, [session.email + ' · ' + new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })])]);
    var main = h('div', { class: 'vx-main' }, [secure, bar, h('div', { class: 'vx-scroll' }, [view])]);
    root.appendChild(h('div', { class: 'vx-app' }, [rail, h('div', { class: 'vx-scrim', onclick: function () { setRail(false); } }), main]));
    applyRail();
    // The page arrives once per screen (the prototype's acIn on the content), not on a repaint of the same one.
    if (prevView !== activeView) view.setAttribute('data-enter', '');
    prevView = activeView;
    if (trail) setPlace(trail);
  }


  function skeletonCard() {
    return h('div', { class: 'card' }, [h('div', { class: 'skl' }), h('div', { class: 'skl', style: 'margin-top:8px;width:80px' })]);
  }
  function notBuilt(title, why) {
    return h('div', { class: 'card notbuilt' }, [h('h2', {}, [title]), h('p', {}, [why])]);
  }

  /** A table row that opens a screen: clickable, and reachable and openable from the keyboard. */
  function rowLink(tr, hash, label) {
    tr.setAttribute('tabindex', '0'); tr.setAttribute('role', 'link'); tr.classList.add('go');
    if (label) tr.setAttribute('aria-label', label);
    tr.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = hash; } });
    return tr;
  }
  /** In place of the browser's prompt()/confirm(): a sentence saying what happens, an optional
   *  text box, one button. Resolves the text ('' when the box is optional and left empty), or null. */
  function askText(o) {
    return new Promise(function (resolve) {
      var done = false;
      openDialog(o.title, function (body, close) {
        var err = h('div', { class: 'err', role: 'alert' });
        var box = o.field ? h('textarea', { placeholder: o.placeholder || '', 'aria-label': o.field }) : null;
        if (o.intro) body.appendChild(h('p', { style: 'margin-bottom:12px;color:var(--ink-2)' }, [o.intro]));
        if (box) body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, [o.field + (o.required ? ' (needed)' : ' (optional)')]), box]));
        body.appendChild(err);
        var submit = h('button', { class: 'btn ' + (o.tone || 'p') }, [o.submit || 'OK']);
        submit.addEventListener('click', function () {
          var v = box ? box.value.trim() : '';
          if (o.required && v.length < 3) { err.textContent = 'Write a few words: ' + o.field.toLowerCase() + '.'; return; }
          done = true; resolve(v); close();
        });
        body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [submit, h('button', { class: 'btn', onclick: function () { done = true; resolve(null); close(); } }, ['Cancel'])]));
        if (box) setTimeout(function () { box.focus(); }, 0);
      });
      // Closed with Escape or the ×: treated as Cancel.
      var watch = setInterval(function () { if (!dialogRoot) { clearInterval(watch); if (!done) resolve(null); } }, 300);
    });
  }
  /* ── formulas list ──────────────────────────────────────────────────────────────────── */
  /** VAULT-SHEET: "Import from a sheet", the button the factory's lists have. It takes the person to the
   *  import card on Recipes needed: one panel, one place. It stays hidden until the Vault says this person
   *  may import recipes, and the Vault checks every call again. */
  var importWanted = false;
  function showImport() {
    var card = document.querySelector('.ra-imp-card');
    if (card) { importWanted = false; card.scrollIntoView({ block: 'start' }); }
  }
  /** What an import did, said over the screen: the list is drawn again with the new states, and the card that
   *  showed the result goes with it. */
  function importedWords(job) {
    var w = (job && (job.written || job.counts)) || {}, n = (w.create || 0) + (w.update || 0);
    return n ? n + (n === 1 ? ' row' : ' rows') + ' imported. Waiting for approval.' : 'Nothing new to import.';
  }
  function importButton() {
    var b = h('button', { type: 'button', class: 'btn', id: 'recipe-import', style: 'display:none', onclick: function () {
      importWanted = true;
      if (currentRoute().view === 'recipes') showImport(); else location.hash = '#/recipes';
    } }, ['Import from a sheet']);
    api('/v1/imports/kinds').then(function (kinds) {
      if (pageItems(kinds).some(function (k) { return k.kind === 'formulas'; })) b.style.display = '';
    }).catch(function () { /* not theirs: the button stays hidden */ });
    return b;
  }

  async function screenFormulas() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('formulas', content);
    try {
      var page = await apiAll('/v1/formulas?limit=100');
      var canCreate = hasPerm('formula:formula_master:write');
      var rows = pageItems(page).map(function (f) {
        var tr = rowLink(h('tr', { onclick: function () { location.hash = '#/formula/' + f.formulaId; } }, [
          h('td', { class: 'mono', 'data-label': 'Code' }, [f.formulaCode]),
          h('td', { 'data-label': 'Name' }, [f.formulaName]),
          h('td', { 'data-label': 'Status' }, [statusChip(f.status)]),
        ]), '#/formula/' + f.formulaId, 'Open formula ' + f.formulaCode);
        return tr;
      });
      var table = rows.length
        ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Code']), h('th', {}, ['Name']), h('th', {}, ['Status'])])]), h('tbody', {}, rows)])
        : h('div', { class: 'empty' }, [h('h3', {}, ['No formulas yet']), h('p', {}, [canCreate ? 'Create one to get started.' : 'A formulator can create one.'])]);
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Formulas']), h('span', { class: 'n' }, [pageItems(page).length + ' shown']), h('span', { class: 'spacer' }), importButton(),
          canCreate ? h('button', { class: 'btn p', onclick: newFormulaDialog }, [icon(ICONS.plus, 14), 'New formula']) : null]),
        table,
      ]);
      content.innerHTML = ''; content.appendChild(card);
    } catch (e) {
      content.innerHTML = '';
      content.appendChild(notBuilt('Formulas didn\'t load', e.message));
    }
  }

  function newFormulaDialog() {
    openDialog('New formula', function (body, close) {
      var err = h('div', { class: 'err' });
      var code = h('input', { class: 'fld', style: 'width:100%' });
      var name = h('input', { class: 'fld', style: 'width:100%' });
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Formula code']), code]));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Formula name']), name]));
      body.appendChild(err);
      var submit = h('button', { class: 'btn p' }, ['Create']);
      submit.addEventListener('click', async function () {
        if (!code.value.trim() || !name.value.trim()) { err.textContent = 'Enter a code and a name.'; return; }
        try {
          var f = await api('/v1/formulas', { method: 'POST', body: { formulaCode: code.value.trim(), formulaName: name.value.trim() } });
          close(); toast('Formula created'); location.hash = '#/formula/' + f.formulaId; render();
        } catch (e) { err.textContent = e.message; }
      });
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [submit, h('button', { class: 'btn', onclick: close }, ['Cancel'])]));
    });
  }

  /* ── formula detail: meta + version history + access grants ───────────────────────────── */
  async function screenFormula(formulaId) {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('formulas', content, [{ label: 'Formulas', hash: '#/formulas' }, { label: 'Formula' }]);
    try {
      var formula = await api('/v1/formulas/' + encodeURIComponent(formulaId));
      setPlace([{ label: 'Formulas', hash: '#/formulas' }, { label: formula.formulaCode || 'Formula' }]);
      var versionsPage = await apiAll('/v1/formula-versions?limit=100'); // the route's max (listQuery), every page
      var versions = pageItems(versionsPage).filter(function (v) { return v.formulaId === formulaId; })
        .sort(function (a, b) { return (b.versionNumber || 0) - (a.versionNumber || 0); });
      var maxVersion = versions.reduce(function (m, v) { return Math.max(m, v.versionNumber || 0); }, 0);
      var canDraft = hasPerm('formula:formula_version:write');

      var rows = versions.map(function (v) {
        return rowLink(h('tr', { onclick: function () { location.hash = '#/version/' + v.formulaVersionId; } }, [
          h('td', { class: 'mono', 'data-label': 'Version' }, [racVersion(formula.formulaCode, v.versionNumber)]),
          h('td', { 'data-label': 'Status' }, [statusChip(v.status)]),
          h('td', { 'data-label': 'Approved' }, [fmtDt(v.approvedDt)]),
        ]), '#/version/' + v.formulaVersionId, 'Open version ' + v.versionNumber);
      });
      var versionsCard = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Version history']), h('span', { class: 'spacer' }),
          canDraft ? h('button', { class: 'btn p sm', onclick: function () { createVersion(formulaId, maxVersion + 1); } }, ['New version']) : null]),
        rows.length ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Version']), h('th', {}, ['Status']), h('th', {}, ['Approved'])])]), h('tbody', {}, rows)])
          : h('div', { class: 'empty' }, [h('h3', {}, ['No versions yet']), h('p', {}, [canDraft ? 'Use New version to start the first recipe.' : 'A formulator starts the first version.'])]),
      ]);

      var metaCard = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, [formula.formulaName]), statusChip(formula.status)]),
        h('p', { class: 'mono', style: 'color:var(--ink-3)' }, [formula.formulaCode]),
      ]);

      var wrap = h('div', {}, [metaCard, versionsCard, await accessPolicyPanel(formulaId)]);
      content.innerHTML = ''; content.appendChild(wrap);
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Formula didn\'t load', e.message));
    }
  }

  async function createVersion(formulaId, versionNumber) {
    try {
      var v = await api('/v1/formula-versions', { method: 'POST', body: { formulaId: formulaId, versionNumber: versionNumber } });
      toast('Version v' + versionNumber + ' created');
      location.hash = '#/version/' + v.formulaVersionId; render();
    } catch (e) { toast(e.message, true); }
  }

  /** Access grants (FORMULA_ACCESS_POLICY) — who besides the formula owner may read this
   * formula's plaintext. Only rendered for a caller holding read access to the policy table;
   * the add-grant form only for a caller holding write (vault_approver, per ra-roles.ts). */
  async function accessPolicyPanel(formulaId) {
    if (!hasPerm('formula:formula_access_policy:read')) return h('div', {});
    var body = h('div', {});
    try {
      var page = await apiAll('/v1/formula-access-policies?limit=100');
      var grants = pageItems(page).filter(function (g) { return g.formulaId === formulaId; });
      // SWEEP2-O4: people and roles by name, from the main box's narrow directory; an id is shown
      // only when the directory cannot say (unreachable, or a user since removed), and says so.
      var dir = { users: [], roles: [] };
      try { var dr = await mainApi('/v1/formula-grantees'); if (dr && dr.users) dir = dr; } catch (x) { dir = null; }
      var userName = {}, roleName = {};
      (dir ? dir.users : []).forEach(function (u) { userName[u.userId] = u.userName || u.email || 'Unnamed user'; });
      (dir ? dir.roles : []).forEach(function (r) { roleName[r.roleId] = r.roleName || r.roleCode || 'Unnamed role'; });
      var who = function (map, id) { return !id ? '—' : map[id] || (dir ? 'Unknown (' + String(id).slice(0, 8) + ')' : 'Names unavailable'); };
      var rows = grants.map(function (g) {
        return h('tr', {}, [h('td', { 'data-label': 'User' }, [who(userName, g.userId)]), h('td', { 'data-label': 'Role' }, [who(roleName, g.roleId)]), h('td', { 'data-label': 'Level' }, [String(g.accessLevel != null ? g.accessLevel : '—')])]);
      });
      body.appendChild(rows.length
        ? h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['User']), h('th', {}, ['Role']), h('th', {}, ['Level'])])]), h('tbody', {}, rows)])
        : h('div', { class: 'empty' }, [h('h3', {}, ['No grants']), h('p', {}, ['Only the owner can read this formula.'])]));
      if (hasPerm('formula:formula_access_policy:write')) {
        var me = session && session.userId; // never yourself: createAccessPolicy refuses a self-grant
        var choices = (dir ? dir.users : []).filter(function (u) { return u.userId !== me && !grants.some(function (g) { return g.userId === u.userId; }); });
        var uid = h('select', { class: 'fld', 'aria-label': 'Person to grant access', style: 'flex:1' },
          [h('option', { value: '' }, [dir ? (choices.length ? 'Choose a person…' : 'Everyone already has access') : 'Names unavailable — try again'])].concat(
            choices.map(function (u) { return h('option', { value: u.userId }, [u.userName ? u.userName + (u.email ? ' · ' + u.email : '') : (u.email || 'Unnamed user')]); })));
        var add = h('button', { class: 'btn sm', onclick: async function () {
          if (!uid.value) return;
          try { await api('/v1/formula-access-policies', { method: 'POST', body: { formulaId: formulaId, userId: uid.value } }); toast('Access granted'); location.hash = location.hash; render(); }
          catch (e) { toast(e.message, true); }
        } }, ['Grant']);
        body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [uid, add]));
      }
    } catch (e) {
      body.appendChild(h('p', { class: 'card-note' }, ['Grants unavailable. ' + e.message]));
    }
    return h('div', { class: 'card' }, [h('div', { class: 'card-hd' }, [h('h2', {}, ['Access grants'])]), body]);
  }

  /* ── version detail: review / seal / approve / reject / reveal / supersede ────────────── */
  async function screenVersion(versionId) {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('formulas', content, [{ label: 'Formulas', hash: '#/formulas' }, { label: 'Version' }]);
    try {
      var version = await api('/v1/formula-versions/' + encodeURIComponent(versionId));
      var ingredients = await api('/v1/formula-versions/' + encodeURIComponent(versionId) + '/ingredients');
      var isAuthor = version.createdBy && session.userId && version.createdBy === session.userId;
      var parent = null; try { parent = await api('/v1/formulas/' + encodeURIComponent(version.formulaId)); } catch (x) { parent = null; }
      setPlace([{ label: 'Formulas', hash: '#/formulas' }, { label: (parent && parent.formulaCode) || 'Formula', hash: '#/formula/' + version.formulaId }, { label: 'Version ' + version.versionNumber }]);

      var header = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Version ' + version.versionNumber + (parent && parent.formulaName ? ' of ' + parent.formulaName : '')]), statusChip(version.status)]),
        h('p', { style: 'color:var(--ink-3)' }, [h('a', { href: '#/formula/' + version.formulaId, style: 'color:var(--ink-2)' }, ['Back to ' + ((parent && parent.formulaCode) || 'the formula')])]),
        h('p', { style: 'color:var(--ink-3)' }, [(ingredients || []).length + ' sealed ingredient' + ((ingredients || []).length === 1 ? '' : 's')]),
      ]);

      var PRE_DECISION = ['DRAFT', 'VERSIONED', 'REVIEW'];
      var actions = h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
      var reasons = []; // plain-language reasons no (or fewer) actions are offered here

      if (version.status === 'DRAFT' && hasPerm('formula:formula_ingredients:write')) {
        actions.appendChild(h('button', { class: 'btn', onclick: function () { sealIngredientDialog(versionId); } }, ['Seal ingredient']));
      } else if (hasPerm('formula:formula_ingredients:write') && version.status !== 'DRAFT') {
        reasons.push('Ingredients can only be sealed while the version is a draft.');
      }

      if (PRE_DECISION.indexOf(version.status) >= 0 && hasPerm('formula:formula_version:write')) {
        if (version.status === 'DRAFT') {
          var finalizeBtn = h('button', { class: 'btn', title: 'Close the draft: no more ingredients can be added. It stays editable as a new version.', onclick: function () { finalize(versionId); } }, ['Finalize']);
          if (!(ingredients || []).length) {
            finalizeBtn.disabled = true; finalizeBtn.title = 'Seal an ingredient first.';
          }
          actions.appendChild(finalizeBtn);
        }
        actions.appendChild(h('button', { class: 'btn', title: 'Send it to an approver. Someone other than the author must approve.', onclick: function () { submitForReview(versionId); } }, ['Submit for review']));
        reasons.push('Finalize closes the draft to new ingredients. Submit for review sends it to an approver.');
      }

      if (PRE_DECISION.indexOf(version.status) >= 0 && hasPerm('formula:formula_approval:write')) {
        var approveBtn = h('button', { class: 'btn g', onclick: function () { decide(versionId, 'approve'); } }, ['Approve']);
        if (isAuthor) {
          approveBtn.disabled = true; approveBtn.title = 'You wrote this version, so someone else must approve it.';
        }
        actions.appendChild(approveBtn);
        actions.appendChild(h('button', { class: 'btn r', onclick: function () { decide(versionId, 'reject'); } }, ['Reject']));
      }

      if (version.status === 'APPROVED' || version.status === 'LOCKED') {
        if (hasPerm('formula:actual:read')) {
          actions.appendChild(h('button', { class: 'btn r', onclick: function () { revealPlaintext(versionId, content); } }, ['Reveal formula']));
        }
        if (hasPerm('formula:formula_version:write')) {
          actions.appendChild(h('button', { class: 'btn', onclick: function () { createVersion(version.formulaId, (version.versionNumber || 0) + 1); } }, ['New version']));
        }
      }
      if (version.status === 'APPROVED' && hasPerm('formula:formula_approval:write')) {
        actions.appendChild(h('button', { class: 'btn g', onclick: function () { lockVersion(versionId); } }, ['Lock']));
      } else if (version.status === 'LOCKED') {
        reasons.push('Locked. To change the recipe, create a new version.');
      }
      if (version.status === 'SUPERSEDED') {
        reasons.push('Superseded by a newer version. Read-only.');
      }
      if (version.status === 'REJECTED') {
        reasons.push('Rejected. Create a new version to try again.');
      }

      var actionsCard = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Actions'])]),
        actions.children.length ? actions : null,
        reasons.length ? h('div', { style: 'color:var(--ink-3);font:var(--w-reg) var(--t-cap)/var(--lh-cap) var(--font-ui);margin-top:' + (actions.children.length ? '10px' : '0') }, reasons.map(function (r) { return h('p', {}, [r]); })) : null,
        (!actions.children.length && !reasons.length) ? h('p', { style: 'color:var(--ink-3)' }, ['Nothing to do here for your role.']) : null,
      ]);

      async function finalize(id) {
        try {
          await api('/v1/formula-versions/' + encodeURIComponent(id) + '/finalize', { method: 'POST' });
          toast('Version finalized');
          location.hash = location.hash; render();
        } catch (e) { toast(e.message, true); }
      }

      async function submitForReview(id) {
        try {
          await api('/v1/formula-versions/' + encodeURIComponent(id) + '/submit-for-review', { method: 'POST', body: {} });
          toast('Submitted for review');
          location.hash = location.hash; render();
        } catch (e) { toast(e.message, true); }
      }

      async function lockVersion(id) {
        if ((await askText({ title: 'Lock this version?', intro: 'After this, the recipe cannot change. Any change needs a new version.', submit: 'Lock', tone: 'g' })) === null) return;
        try {
          await withFreshAuth(function () {
            return api('/v1/formula-versions/' + encodeURIComponent(id) + '/lock', { method: 'POST', body: {} });
          });
          toast('Version locked');
          location.hash = location.hash; render();
        } catch (e) { toast(e.message, true); }
      }

      async function decide(id, kind) {
        // Gather remarks BEFORE the fresh-auth check — withFreshAuth's callback can run
        // twice (once optimistically, once after re-auth on a race), and window.prompt()
        // must only ever ask the user once.
        var remarks = await askText(kind === 'approve'
          ? { title: 'Approve this version?', intro: 'Once approved, the factory can make products with this recipe.', field: 'Remarks', submit: 'Approve', tone: 'g' }
          : { title: 'Reject this version?', intro: 'The author sees your reason and can start a new version.', field: 'Reason for rejecting', required: true, submit: 'Reject', tone: 'r' });
        if (remarks === null) return; // cancelled
        try {
          await withFreshAuth(function () {
            return api('/v1/formula-versions/' + encodeURIComponent(id) + '/' + kind, { method: 'POST', body: kind === 'approve' ? { remarks: remarks || undefined } : { remarks: remarks } });
          });
          toast(kind === 'approve' ? 'Version approved' : 'Version rejected');
          location.hash = location.hash; render();
        } catch (e) { toast(e.message, true); }
      }

      var wrap = h('div', {}, [header, actionsCard]);
      content.innerHTML = ''; content.appendChild(wrap);
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Version didn\'t load', e.message));
    }
  }

  // Material picker — searches GET /v1/vault/materials?q=... (vault:material_search:read;
  // minimal fields, no raw-UUID typing). Debounced live search into a <select> of matches;
  // picking a row sets `selected` to its {materialId, label}. Replaces the old plain
  // "Material UUID" text field.
  function materialPicker(onChange) {
    var selected = null;
    var searchInput = h('input', { class: 'fld', style: 'width:100%', placeholder: 'Search materials', autocomplete: 'off' });
    var results = h('select', { class: 'fld', style: 'width:100%;margin-top:6px', size: '5' });
    var picked = h('div', { style: 'font:var(--w-reg) var(--t-cap)/1.3 var(--font-ui);color:var(--ink-2);margin-top:6px;min-height:16px' }, ['None selected']);
    var timer = null;
    function renderResults(mats) {
      results.innerHTML = '';
      (mats || []).forEach(function (m) {
        var label = (m.materialCode || '—') + ' — ' + (m.materialName || m.materialId);
        results.appendChild(h('option', { value: m.materialId }, [label]));
      });
      results.style.display = (mats && mats.length) ? '' : 'none';
    }
    searchInput.addEventListener('input', function () {
      var q = searchInput.value.trim();
      if (timer) clearTimeout(timer);
      if (q.length < 2) { renderResults([]); return; }
      timer = setTimeout(function () {
        api('/v1/vault/materials?q=' + encodeURIComponent(q) + '&limit=20').then(function (mats) {
          renderResults(mats);
        }).catch(function () { renderResults([]); });
      }, 220);
    });
    results.addEventListener('change', function () {
      var opt = results.options[results.selectedIndex];
      if (!opt) return;
      selected = { materialId: opt.value, label: opt.textContent };
      picked.textContent = 'Selected: ' + selected.label;
      onChange && onChange(selected);
    });
    renderResults([]);
    return {
      el: h('div', {}, [searchInput, results, picked]),
      get: function () { return selected; },
    };
  }

  function sealIngredientDialog(versionId) {
    openDialog('Seal ingredient', function (body, close) {
      var err = h('div', { class: 'err' });
      var picker = materialPicker();
      var pct = h('input', { class: 'fld', style: 'width:100%', type: 'number', step: '0.01', placeholder: 'Percentage' });
      var seq = h('input', { class: 'fld', style: 'width:100%', type: 'number', placeholder: 'Sequence (optional)' });
      body.appendChild(h('p', { style: 'color:var(--ink-2);margin-bottom:10px' }, ['Stored encrypted. Shown again only in a logged reveal.']));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Material']), picker.el]));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Percentage']), pct]));
      body.appendChild(h('label', { class: 'field' }, [h('span', { class: 'lbl' }, ['Sequence']), seq]));
      body.appendChild(err);
      var submit = h('button', { class: 'btn p' }, ['Seal']);
      submit.addEventListener('click', async function () {
        var mat = picker.get();
        if (!mat || !pct.value) { err.textContent = 'Pick a material and enter a percentage.'; return; }
        try {
          var ing = { materialId: mat.materialId, percentage: Number(pct.value) };
          if (seq.value) ing.sequenceNo = Number(seq.value);
          await api('/v1/formula-versions/' + encodeURIComponent(versionId) + '/ingredients', { method: 'POST', body: { ingredients: [ing] } });
          close(); toast('Ingredient sealed'); location.hash = location.hash; render();
        } catch (e) { err.textContent = e.message; }
      });
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [submit, h('button', { class: 'btn', onclick: close }, ['Cancel'])]));
    });
  }

  async function revealPlaintext(versionId, contentEl) {
    var reason;
    try { reason = await promptReason('Reveal formula'); } catch (e) { return; }
    if (!reason) return;
    try {
      var result = await withFreshAuth(function () {
        // Reason travels in the POST body, never the query string (security review item 9) —
        // it must never land in an access log or browser history.
        return api('/v1/formula-versions/' + encodeURIComponent(versionId) + '/actual', { method: 'POST', body: { reason: reason } });
      });
      var rows = (result.ingredients || []).map(function (i) {
        return h('tr', {}, [h('td', { class: 'mono' }, [i.materialId]), h('td', { class: 'r' }, [String(i.percentage) + '%']), h('td', {}, [String(i.sequenceNo != null ? i.sequenceNo : '—')])]);
      });
      var panel = h('div', { class: 'reveal-panel' }, [
        h('div', { class: 'hd' }, [icon(ICONS.alert, 14), 'Revealed · logged with your reason']),
        h('table', {}, [h('thead', {}, [h('tr', {}, [h('th', {}, ['Material']), h('th', { class: 'r' }, ['%']), h('th', {}, ['Seq'])])]), h('tbody', {}, rows)]),
        h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: function () { panel.remove(); } }, ['Hide']),
      ]);
      contentEl.appendChild(panel);
    } catch (e) { toast(e.message, true); }
  }

  /* ── access audit / manufacturing-resolution audit ─────────────────────────────────────
   * Both screens read the SAME GET /v1/formula-access-audit (the one existing route over
   * formula.audit_events), each with its ?kind=, and the server splits by action prefix: `formula.actual.read` /
   * `formula.version.approve*` / `formula.version.reject*` / `formula.copy.*` are HUMAN
   * access decisions; `formula.floor.read` / `formula.picklist.read` are the server-resolved
   * manufacturing reads (FormulaLookupService, §109.7) that never leave the backend as
   * plaintext but ARE audited the same way. */
  // The split itself lives on the server (formula-directory.service.ts AUDIT_KIND_PREFIXES), which
  // filters and counts it: ?kind=access | production.

  /** People by name, from the main box's narrow directory (the one Access grants reads, SWEEP2-O4),
   * under the caller's own formula:formula_access_policy:read. Without it, or when the main box does
   * not answer, ids stay unnamed, and say they are a user rather than standing bare. */
  var peopleDir = null;
  async function peopleNames() {
    if (peopleDir) return peopleDir;
    if (!hasPerm('formula:formula_access_policy:read')) return {};
    try {
      var dr = await mainApi('/v1/formula-grantees'); var m = {};
      ((dr && dr.users) || []).forEach(function (u) { m[u.userId] = u.userName || u.email || 'Unnamed user'; });
      peopleDir = m; return m;
    } catch (e) { return {}; }
  }
  function personName(names, id) {
    if (!id) return 'system';
    if (id === session.userId) return 'You';
    return (names && names[id]) || ('User ' + String(id).slice(0, 8));
  }

  function auditTable(rows, names) {
    if (!rows.length) return h('div', { class: 'empty' }, [h('h3', {}, ['Nothing recorded yet'])]);
    var trs = rows.map(function (r) {
      var resultChip = h('span', { class: 'chip ' + (r.result === 'refuse' ? 'r' : 'g') }, [r.result || 'allow']);
      return h('tr', {}, [
        h('td', { 'data-label': 'When' }, [fmtDt(r.occurredAt)]),
        h('td', { 'data-label': 'Actor' }, [r.actor || personName(names, r.actorId)]),
        h('td', { class: 'mono', 'data-label': 'Action' }, [r.action]),
        h('td', { class: 'mono', 'data-label': 'Entity' }, [(r.entityId || '').slice(0, 8) + '…']),
        h('td', { 'data-label': 'Reason' }, [r.reason || '—']),
        h('td', { 'data-label': 'Result' }, [resultChip]),
        h('td', { 'data-label': 'IP' }, [r.ip || '—']),
      ]);
    });
    return h('table', {}, [
      h('thead', {}, [h('tr', {}, ['When', 'Actor', 'Action', 'Entity', 'Reason', 'Result', 'IP'].map(function (c) { return h('th', {}, [c]); }))]),
      h('tbody', {}, trs),
    ]);
  }

  /** One page of one kind of audit event, newest first. The server filters by kind and counts it
   * (SWEEP-VAULT-3), so a busy floor's picklist reads cannot push the human reads off a page and
   * the headline is the log's true total. A refused page throws, never a short list. */
  async function auditPage(kind, cursor) {
    var r = await vaultTunnel('/v1/formula-access-audit?limit=100&kind=' + kind + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    if (r.status >= 400) { var err = (r.json && r.json.error) || {}; throw new VaultError(err.code || 'UNKNOWN', err.message || 'That did not go through. Try again in a minute.', r.status); }
    var meta = (r.json && r.json.meta) || {};
    return { rows: pageItems(r.json && r.json.data), cursor: meta.cursor || null, total: typeof meta.total === 'number' ? meta.total : null };
  }
  /** The server's total, and how many are on screen when that is fewer. */
  function auditCountText(total, shown) {
    return shown < total ? total + ' events · ' + shown + ' shown' : total + ' events';
  }
  async function screenAudit(kind) {
    var content = h('div', {}, [skeletonCard()]);
    renderShell(kind === 'mfg' ? 'audit-mfg' : 'audit-access', content);
    if (!hasPerm('formula:actual:read')) {
      content.innerHTML = '';
      content.appendChild(notBuilt('Audit unavailable', 'Your role doesn\'t include this.'));
      return;
    }
    var serverKind = kind === 'mfg' ? 'production' : 'access';
    var rows = [], cursor = null, total = 0;
    try {
      var first = await auditPage(serverKind, null); rows = first.rows; cursor = first.cursor; total = first.total == null ? rows.length : first.total;
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Audit didn\'t load', e.message)); return;
    }
    var names = await peopleNames();
    var verify = h('button', { class: 'btn sm', onclick: async function () {
      try { var v = await api('/v1/formula-audit-verify'); toast(v.ok ? ('Verified · ' + v.rows + ' rows intact') : ('Broken at row ' + v.firstBadSeq + ': ' + v.reason), !v.ok); }
      catch (e) { toast(e.message, true); }
    } }, ['Verify']);
    function paint() {
      var more = cursor ? h('button', { class: 'btn sm', onclick: async function (ev) {
        var b = ev.currentTarget; b.disabled = true; b.textContent = 'Loading…';
        try { var nx = await auditPage(serverKind, cursor); rows = rows.concat(nx.rows); cursor = nx.cursor; if (nx.total != null) total = nx.total; paint(); }
        catch (e) { b.disabled = false; b.textContent = 'Load older'; toast(e.message, true); }
      } }, ['Load older']) : null;
      var card = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, [kind === 'mfg' ? 'Production audit' : 'Access audit']), h('span', { class: 'n' }, [auditCountText(total, rows.length)]), h('span', { class: 'spacer' }), verify]),
        kind === 'mfg' ? h('p', { class: 'card-note' }, ['Coded instructions resolved for production. No formula left the server.']) : null,
        auditTable(rows, names),
        more ? h('div', { style: 'display:flex;justify-content:center;margin-top:12px' }, [more]) : null,
      ]);
      content.innerHTML = ''; content.appendChild(card);
    }
    paint();
  }

  /* ---------------------------------------------------------------------------------------
   * 5b. compliance — owner ruling 2026-09-28. Raw-material compliance data (allergen
   * composition, IFRA restrictions) entered or CSV-imported by the regulatory team, and the
   * IFRA / allergen certificates this box calculates from each formula's current approved
   * version. The certificates that leave the Vault carry numbers only; the preview and the
   * missing-data report below name ingredients, so they stay on this console (fresh sign-in).
   * Nothing here is fabricated: an empty list means the data has not been supplied yet.
   * --------------------------------------------------------------------------------------- */
  var IFRA_CATS = ['1', '2', '3', '4', '5A', '5B', '5C', '5D', '6', '7A', '7B', '8', '9', '10A', '10B', '11A', '11B', '12'];
  var IFRA_TYPES = ['RESTRICTED', 'PROHIBITED', 'SPECIFICATION'];
  function outcomeChip(o) {
    var tone = { CERTIFIED: 'g', UNCHANGED: 'g', MISSING_DATA: 'a', NOT_CONFIGURED: 'a', NO_APPROVED_VERSION: 'n' }[o] || 'n';
    return h('span', { class: 'chip ' + tone }, [String(o || '—').replace(/_/g, ' ')]);
  }
  function yesNo(v) { return h('span', { class: 'chip ' + (v ? 'g' : 'a') }, [v ? 'Complete' : 'Not complete']); }
  function simpleTable(headers, rows) {
    if (!rows.length) return h('div', { class: 'empty' }, [h('h3', {}, ['Nothing here yet'])]);
    return h('table', {}, [h('thead', {}, [h('tr', {}, headers.map(function (t) { return h('th', {}, [t]); }))]), h('tbody', {}, rows)]);
  }
  function td(label, value, cls) { return h('td', { 'data-label': label, class: cls || null }, [value == null || value === '' ? '—' : (typeof value === 'object' ? value : String(value))]); }
  function field(label, input) { return h('label', { class: 'field' }, [h('span', { class: 'lbl' }, [label]), input]); }

  async function screenCompliance() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('compliance', content);
    var canWrite = hasPerm('vault:rm_compliance:write');
    try {
      var settings = await api('/v1/compliance/settings');
      var refs = await api('/v1/compliance/allergen-refs');
      var materials = await api('/v1/compliance/materials');
      var settingsCard = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Settings']), h('span', { class: 'spacer' }),
          canWrite ? h('button', { class: 'btn sm', onclick: function () { settingsDialog(settings); } }, ['Edit']) : null]),
        simpleTable(['Setting', 'Value'], [
          h('tr', {}, [td('Setting', 'IFRA amendment in force'), td('Value', settings.ifraAmendment || 'Not set — no IFRA certificate until it is')]),
          h('tr', {}, [td('Setting', 'Allergen reporting threshold'), td('Value', settings.reportingThresholdPct + ' % (at or below → A)')]),
          h('tr', {}, [td('Setting', 'Regulated allergen list'), td('Value', (settings.allergenListRef || 'No reference set') + ' · ' + refs.length + ' allergen(s)')]),
        ]),
      ]);
      var materialRows = materials.map(function (m) {
        return h('tr', { onclick: function () { materialDialog(m.materialId, refs, canWrite); } }, [
          td('Code', m.materialCode, 'mono'), td('Material', m.materialName),
          td('Allergens', h('span', {}, [yesNo(m.allergenComplete), ' ' + m.allergenRows + ' row(s)'])),
          td('IFRA', h('span', {}, [yesNo(m.ifraComplete), ' ' + (m.ifraAmendment ? 'amendment ' + m.ifraAmendment + ' · ' : '') + m.ifraRows + ' row(s)'])),
          td('Updated', fmtDt(m.updatedDt)),
        ]);
      });
      var materialsCard = h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Raw materials']), h('span', { class: 'n' }, [materials.length + ' with data']), h('span', { class: 'spacer' }),
          canWrite ? h('button', { class: 'btn sm', onclick: function () { pickMaterial(refs); } }, [icon(ICONS.plus, 14), 'Add material']) : null]),
        simpleTable(['Code', 'Material', 'Allergens', 'IFRA', 'Updated'], materialRows),
      ]);
      var importCard = canWrite ? importCardEl() : null;
      content.innerHTML = '';
      [settingsCard, materialsCard, importCard].forEach(function (c) { if (c) content.appendChild(c); });
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Compliance data didn\'t load', e.message));
    }
  }

  function settingsDialog(settings) {
    openDialog('Compliance settings', function (body, close) {
      var err = h('div', { class: 'err' });
      var amend = h('input', { class: 'fld', style: 'width:100%', value: settings.ifraAmendment || '' });
      var thr = h('input', { class: 'fld', style: 'width:100%', type: 'number', step: 'any', min: '0', value: String(settings.reportingThresholdPct) });
      var listRef = h('input', { class: 'fld', style: 'width:100%', value: settings.allergenListRef || '' });
      body.appendChild(field('IFRA amendment in force (e.g. 51)', amend));
      body.appendChild(field('Allergen reporting threshold, % of the fragrance', thr));
      body.appendChild(field('Regulated allergen list reference', listRef));
      body.appendChild(h('p', { class: 'card-note' }, ['Changing a setting recalculates every certificate.']));
      body.appendChild(err);
      var save = h('button', { class: 'btn p' }, ['Save']);
      save.addEventListener('click', async function () {
        try {
          await api('/v1/compliance/settings', { method: 'PUT', body: { ifraAmendment: amend.value.trim() || null, reportingThresholdPct: Number(thr.value || 0), allergenListRef: listRef.value.trim() || null } });
          close(); toast('Settings saved'); render();
        } catch (e) { err.textContent = e.message; }
      });
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [save, h('button', { class: 'btn', onclick: close }, ['Cancel'])]));
    });
  }

  function pickMaterial(refs) {
    openDialog('Add material', function (body, close) {
      var q = h('input', { class: 'fld', style: 'width:100%', placeholder: 'Code or name' });
      var list = h('div', {});
      var t;
      q.addEventListener('input', function () {
        clearTimeout(t);
        t = setTimeout(async function () {
          if (!q.value.trim()) { list.innerHTML = ''; return; }
          try {
            var hits = await api('/v1/vault/materials?q=' + encodeURIComponent(q.value.trim()) + '&limit=20');
            list.innerHTML = '';
            (hits || []).forEach(function (m) {
              list.appendChild(h('button', { class: 'btn sm', style: 'display:block;width:100%;text-align:left;margin-top:6px', onclick: function () { close(); materialDialog(m.materialId, refs, true); } },
                [(m.materialCode || '') + ' · ' + (m.materialName || '')]));
            });
          } catch (e) { list.textContent = e.message; }
        }, 250);
      });
      body.appendChild(field('Search the material master', q));
      body.appendChild(list);
    });
  }

  async function materialDialog(materialId, refs, canWrite) {
    var m;
    try { m = await api('/v1/compliance/materials/' + encodeURIComponent(materialId)); }
    catch (e) { toast(e.message, true); return; }
    openDialog((m.materialCode || 'Material') + ' · compliance data', function (body, close) {
      var err = h('div', { class: 'err' });
      var casOptions = refs.map(function (r) { return { v: r.cas, l: r.name + ' (' + r.cas + ')' }; });
      function sel(options, value) {
        var s = h('select', { class: 'fld' }, options.map(function (o) { return h('option', { value: o.v }, [o.l]); }));
        if (value != null) s.value = value; return s;
      }
      function num(value) { return h('input', { class: 'fld', type: 'number', step: 'any', min: '0', max: '100', style: 'width:7em', value: value == null ? '' : String(value) }); }
      var aRows = h('div', {});
      function addA(a) {
        var row = h('div', { class: 'row-a', style: 'display:flex;gap:6px;align-items:center;margin-top:6px' });
        var cas = sel(casOptions, a && a.cas), nat = num(a ? a.naturalPct : 0), syn = num(a ? a.syntheticPct : 0);
        row.appendChild(cas); row.appendChild(h('span', {}, ['nat %'])); row.appendChild(nat); row.appendChild(h('span', {}, ['syn %'])); row.appendChild(syn);
        row.appendChild(h('button', { class: 'xp', 'aria-label': 'Remove', onclick: function () { row.remove(); } }, [raw(CI.x)]));
        row._get = function () { return { cas: cas.value, naturalPct: Number(nat.value || 0), syntheticPct: Number(syn.value || 0) }; };
        aRows.appendChild(row);
      }
      var iRows = h('div', {});
      function addI(r) {
        var row = h('div', { class: 'row-i', style: 'display:flex;gap:6px;align-items:center;margin-top:6px' });
        var cat = sel(IFRA_CATS.map(function (c) { return { v: c, l: 'Category ' + c }; }), r && r.category);
        var type = sel(IFRA_TYPES.map(function (x) { return { v: x, l: x }; }), r && r.restrictionType);
        var max = num(r ? r.maxPct : null);
        row.appendChild(cat); row.appendChild(type); row.appendChild(h('span', {}, ['max %'])); row.appendChild(max);
        row.appendChild(h('button', { class: 'xp', 'aria-label': 'Remove', onclick: function () { row.remove(); } }, [raw(CI.x)]));
        row._get = function () { return { category: cat.value, restrictionType: type.value, maxPct: type.value === 'RESTRICTED' && max.value !== '' ? Number(max.value) : null }; };
        iRows.appendChild(row);
      }
      (m.allergens || []).forEach(addA);
      (m.ifra || []).forEach(addI);
      var aDone = h('input', { type: 'checkbox' }); aDone.checked = !!m.allergenComplete;
      var iDone = h('input', { type: 'checkbox' }); iDone.checked = !!m.ifraComplete;
      var amend = h('input', { class: 'fld', style: 'width:8em', value: m.ifraAmendment || '' });
      var src = h('input', { class: 'fld', style: 'width:100%', value: m.sourceRef || '', placeholder: 'Required to mark data complete: e.g. supplier IFRA certificate / allergen declaration ref and date' });
      body.appendChild(h('h3', {}, ['Regulated allergens in this material']));
      body.appendChild(aRows);
      if (canWrite) body.appendChild(h('button', { class: 'btn sm', style: 'margin-top:6px', onclick: function () { if (!refs.length) { toast('Import the regulated allergen list first.', true); return; } addA(null); } }, ['+ Allergen']));
      body.appendChild(h('label', { style: 'display:flex;gap:8px;align-items:center;margin-top:8px' }, [aDone, 'Allergen data complete (no rows = contains none of the listed allergens)']));
      body.appendChild(h('h3', { style: 'margin-top:14px' }, ['IFRA restrictions']));
      body.appendChild(iRows);
      if (canWrite) body.appendChild(h('button', { class: 'btn sm', style: 'margin-top:6px', onclick: function () { addI(null); } }, ['+ Restriction']));
      body.appendChild(h('label', { style: 'display:flex;gap:8px;align-items:center;margin-top:8px' }, [iDone, 'IFRA data complete for amendment ', amend]));
      body.appendChild(field('Source', src));
      body.appendChild(err);
      if (!canWrite) return;
      var save = h('button', { class: 'btn p' }, ['Save']);
      save.addEventListener('click', async function () {
        var amendment = amend.value.trim();
        var payload = {
          allergenComplete: aDone.checked, ifraComplete: iDone.checked, ifraAmendment: amendment || null, sourceRef: src.value.trim() || null,
          allergens: [].map.call(aRows.querySelectorAll('.row-a'), function (r) { return r._get(); }),
          ifra: [].map.call(iRows.querySelectorAll('.row-i'), function (r) { var x = r._get(); x.amendment = amendment; return x; }),
        };
        if (payload.ifra.length && !amendment) { err.textContent = 'Name the IFRA amendment these restrictions are for.'; return; }
        try { await api('/v1/compliance/materials/' + encodeURIComponent(materialId), { method: 'PUT', body: payload }); close(); toast('Saved — certificates are being recalculated'); render(); }
        catch (e) { err.textContent = e.message; }
      });
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [save, h('button', { class: 'btn', onclick: close }, ['Cancel'])]));
    });
  }

  var IMPORT_HELP = {
    allergen: 'Columns: Material code, CAS, Natural pct, Synthetic pct, Source ref. One row for each allergen in each material. A row with an empty CAS says the material contains none of the listed allergens. Source ref is the document the row was read from (the supplier\'s allergen statement and its date): a row without one is refused. This replaces the allergen data of each material in the sheet.',
    ifra: 'Columns: Material code, Amendment, Category, Restriction type, Max pct, Source ref. Restriction type is Restricted (then Max pct is needed), Prohibited or Specification. A row with an empty category says the material is not restricted. Source ref is the document the row was read from (the supplier\'s IFRA certificate and its date): a row without one is refused. This replaces the IFRA data of each material in the sheet.',
    allergen_ref: 'Columns: CAS, Name, Sort order. This is the list of regulated allergens that certificates report against. It adds or renames; it never deletes.',
  };
  function importCardEl() {
    var kind = h('select', { class: 'fld' }, [
      h('option', { value: 'allergen' }, ['Allergen composition']), h('option', { value: 'ifra' }, ['IFRA restrictions']), h('option', { value: 'allergen_ref' }, ['Regulated allergen list'])]);
    var help = h('p', { class: 'card-note' }, [IMPORT_HELP.allergen]);
    kind.addEventListener('change', function () { help.textContent = IMPORT_HELP[kind.value]; });
    var file = h('input', { type: 'file', accept: '.csv,text/csv' });
    var text = h('textarea', { class: 'fld', rows: '6', placeholder: 'Paste CSV here, or choose a file' });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0]; if (!f) return;
      var rd = new FileReader(); rd.onload = function () { text.value = String(rd.result || ''); }; rd.readAsText(f);
    });
    var out = h('div', {});
    async function run(commit) {
      out.innerHTML = '';
      if (!text.value.trim()) { out.appendChild(h('div', { class: 'err' }, ['Paste or choose a CSV first.'])); return; }
      try {
        var r = await api('/v1/compliance/import', { method: 'POST', body: { kind: kind.value, csv: text.value, commit: commit } });
        var rows = r.rows.map(function (x) {
          return h('tr', {}, [td('Line', x.line, 'mono'), td('Material', x.materialCode ? x.materialCode + (x.materialName ? ' · ' + x.materialName : '') : ''), td('Row', x.summary), td('Problem', x.error ? h('span', { class: 'chip r' }, [x.error]) : h('span', { class: 'chip g' }, ['OK']))]);
        });
        out.appendChild(h('p', { class: 'card-note' }, [r.committed ? ('Imported ' + r.rows.length + ' row(s) for ' + r.materialCount + ' material(s). Certificates are being recalculated.')
          : r.errorCount ? (r.errorCount + ' row(s) need fixing — nothing was imported.') : ('Preview: ' + r.rows.length + ' row(s), no problems. Import to apply.')]));
        out.appendChild(simpleTable(['Line', 'Material', 'Row', 'Problem'], rows));
        if (!r.committed && !r.errorCount) out.appendChild(h('button', { class: 'btn p', style: 'margin-top:10px', onclick: function () { run(true); } }, ['Import']));
        if (r.committed) toast('Imported');
      } catch (e) { out.appendChild(h('div', { class: 'err' }, [e.message])); }
    }
    return h('div', { class: 'card' }, [
      h('div', { class: 'card-hd' }, [h('h2', {}, ['Import CSV'])]),
      field('What the file holds', kind), help, file, text,
      h('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [h('button', { class: 'btn', onclick: function () { run(false); } }, ['Preview'])]),
      out,
    ]);
  }

  async function screenCertificates() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('certificates', content);
    try {
      var statuses = await api('/v1/compliance/status');
      var formulas = pageItems(await apiAll('/v1/formulas?limit=100'));
      var byFormula = {};
      statuses.forEach(function (s) { (byFormula[s.formulaId] = byFormula[s.formulaId] || {})[s.kind] = s; });
      var canCalc = hasPerm('vault:compliance_calc:read');
      var rows = formulas.map(function (f) {
        var st = byFormula[f.formulaId] || {};
        var cell = function (k) { var s = st[k]; return s ? h('span', {}, [outcomeChip(s.outcome), s.missingCount ? ' ' + s.missingCount + ' missing' : '']) : '—'; };
        return h('tr', {}, [td('Code', f.formulaCode, 'mono'), td('IFRA', cell('ifra')), td('Allergens', cell('allergen')),
          td('Calculated', fmtDt((st.ifra || st.allergen || {}).calculatedAt)),
          td('', canCalc ? h('button', { class: 'btn sm', onclick: function () { previewDialog(f); } }, ['Preview']) : '')]);
      });
      var recalc = hasPerm('vault:rm_compliance:write') ? h('button', { class: 'btn sm', onclick: async function () {
        try { var r = await api('/v1/compliance/recalculate', { method: 'POST', body: {} }); toast('Recalculated ' + r.length + ' formula(s)'); render(); }
        catch (e) { toast(e.message, true); }
      } }, ['Recalculate all']) : null;
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Certificates']), h('span', { class: 'spacer' }), recalc]),
        h('p', { class: 'card-note' }, ['Calculated for each formula\'s current approved version. Only the numbers leave the Vault, for the sales system to issue the IFRA and allergen certificates.']),
        simpleTable(['Code', 'IFRA', 'Allergens', 'Calculated', ''], rows),
      ]));
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Certificates didn\'t load', e.message));
    }
  }

  async function previewDialog(f) {
    var p;
    try { p = await withFreshAuth(function () { return api('/v1/compliance/preview/' + encodeURIComponent(f.formulaId)); }); }
    catch (e) { toast(e.message, true); return; }
    openDialog(f.formulaCode + ' · v' + (p.versionNumber || '?') + ' · calculation preview', function (body) {
      function part(title, res, renderValues) {
        body.appendChild(h('h3', { style: 'margin-top:12px' }, [title]));
        if (!res.ok) {
          body.appendChild(h('p', { class: 'card-note' }, [res.reason === 'missing_data' ? 'No certificate: these materials lack data.' : res.reason === 'not_configured' ? 'No certificate: ' + (res.notes[0] || 'not configured') + '.' : 'No certificate: the version has no ingredients.']));
          if (res.missingMaterials && res.missingMaterials.length) {
            body.appendChild(simpleTable(['Code', 'Material'], res.missingMaterials.map(function (m) { return h('tr', {}, [td('Code', m.materialCode, 'mono'), td('Material', m.materialName)]); })));
          }
          return;
        }
        renderValues(res.values);
        (res.notes || []).forEach(function (n) { body.appendChild(h('p', { class: 'card-note' }, [n])); });
      }
      part('IFRA (amendment ' + (p.settings.ifraAmendment || '—') + ')', p.ifra, function (values) {
        body.appendChild(simpleTable(['Category', 'Max use level'], values.map(function (v) { return h('tr', {}, [td('Category', v.category, 'mono'), td('Max use level', v.limitPct + ' %')]); })));
      });
      part('Allergens (% in the fragrance; A = absent)', p.allergen, function (values) {
        body.appendChild(simpleTable(['Allergen', 'CAS', 'Natural', 'Synthetic', 'Total'], values.map(function (v) {
          return h('tr', {}, [td('Allergen', v.name), td('CAS', v.cas, 'mono'), td('Natural', v.natural), td('Synthetic', v.synthetic), td('Total', v.total)]);
        })));
      });
    });
  }

  async function screenMissing() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('missing', content);
    try {
      var r = await withFreshAuth(function () { return api('/v1/compliance/missing'); });
      var mRows = r.materials.map(function (m) {
        return h('tr', {}, [td('Code', m.materialCode, 'mono'), td('Material', m.materialName),
          td('Missing', [m.missingAllergen ? 'allergen' : null, m.missingIfra ? 'IFRA' : null].filter(Boolean).join(' + ')),
          td('Used in', m.formulas.join(', '))]);
      });
      var fRows = r.formulas.map(function (f) {
        return h('tr', {}, [td('Code', f.formulaCode, 'mono'), td('IFRA', f.ifra), td('Allergens', f.allergen), td('Materials missing', f.missingCount)]);
      });
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Materials lacking compliance data']), h('span', { class: 'n' }, [r.materials.length + ' material(s)'])]),
        h('p', { class: 'card-note' }, ['Raw materials used by an approved formula with no complete allergen or IFRA data (IFRA amendment in force: ' + (r.settings.ifraAmendment || 'not set') + '). Their formulas get no certificate until the data is supplied.']),
        simpleTable(['Code', 'Material', 'Missing', 'Used in'], mRows),
      ]));
      content.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-hd' }, [h('h2', {}, ['By formula'])]), simpleTable(['Code', 'IFRA', 'Allergens', 'Materials missing'], fRows)]));
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Missing-data report didn\'t load', e.message));
    }
  }

  /* ── Recipes needed + recipe entry/upload (lane vaultsetup) ───────────────────────────── */
  var RECIPE_STATE = {
    recipe_needed: ['r', 'Recipe needed'], draft: ['n', 'Draft (sealed)'], in_review: ['a', 'Waiting for approval'],
    approved: ['g', 'Approved'], archived: ['n', 'Archived'],
  };
  var recipesFilter = 'recipe_needed';

  async function screenRecipes() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('recipes', content);
    var canSeal = hasPerm('formula:formula_ingredients:write');
    try {
      var all = await api('/v1/formula-setup/recipes');
      var counts = {};
      all.forEach(function (r) { counts[r.state] = (counts[r.state] || 0) + 1; });
      var shown = recipesFilter === 'all' ? all : all.filter(function (r) { return r.state === recipesFilter; });
      var tabs = h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, [['recipe_needed', 'Recipe needed'], ['in_review', 'Waiting for approval'], ['approved', 'Approved'], ['all', 'All']].map(function (t) {
        return h('button', { type: 'button', class: 'btn sm' + (recipesFilter === t[0] ? ' p' : ''), onclick: function () { recipesFilter = t[0]; screenRecipes(); } },
          [t[1] + ' (' + (t[0] === 'all' ? all.length : (counts[t[0]] || 0)) + ')']);
      }));
      var rows = shown.map(function (r) {
        var sg = RECIPE_STATE[r.state] || ['n', r.state];
        var v = r.latestVersion;
        var acts = [];
        if (canSeal && r.state === 'recipe_needed') acts.push(h('button', { class: 'btn sm p', 'data-recipe': r.formulaId, onclick: function () { recipeDialog(r); } }, ['Enter recipe']));
        if (v) acts.push(h('button', { class: 'btn sm', onclick: function () { location.hash = '#/version/' + v.formulaVersionId; } }, ['Open']));
        return h('tr', {}, [
          td('Product', h('span', {}, [h('span', { class: 'mono' }, [r.productCode]), h('div', { style: 'color:var(--ink-3)' }, [r.productName || ''])])),
          td('Kind', r.kind === 'single_chemical' ? 'Single chemical' : 'Blend'),
          td('Formula', r.formulaCode, 'mono'),
          td('Version', v ? racVersion(r.formulaCode, v.versionNumber) + ' · ' + v.sealedCount + ' line(s)' : '—'), /* RAC-CODES-RP-3 */
          td('State', h('span', { class: 'chip ' + sg[0] }, [sg[1]])),
          td('', h('div', { style: 'display:flex;gap:6px;justify-content:flex-end' }, acts)),
        ]);
      });
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Recipes needed']), h('span', { class: 'n' }, [all.length + ' product formula(s)']), h('span', { class: 'spacer' }), importButton()]),
        h('p', { class: 'card-note' }, ['Rooh (automation) drafted one formula per factory product. Single chemicals are sealed at 100 % and wait for approval; blends need their recipe. ' +
          (canSeal ? 'Enter one here, or upload many below.' : 'A formulator enters the recipes; an approver approves them.')]),
        tabs,
        h('div', { style: 'margin-top:10px' }, [simpleTable(['Product', 'Kind', 'Formula', 'Version', 'State', ''], rows)]),
      ]));
      // IMPORT-RP: the spreadsheet template for recipes (VAULT-SHEET: product and ingredient chosen from
      // lists, version, line, parts by weight). Drawn only when the Vault says this person may run it; sealed through the
      // same recipe import as the card below, and nothing of the file is kept with the import.
      if (window.RaImportPanel) content.appendChild(RaImportPanel.card({ api: api, kinds: ['formulas'], title: 'Upload recipes from a spreadsheet', onCommitted: function (job) { toast(importedWords(job)); screenRecipes(); } }));
      if (canSeal) content.appendChild(recipeUploadCard());
      if (importWanted) showImport();
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('Recipes didn\'t load', e.message));
    }
  }

  /** One CSV cell, quoted when it needs to be (RFC-4180). */
  function csvCell(v) { var t = String(v == null ? '' : v); return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; }

  /** A material search that keeps the whole row (code AND name), for the recipe form. */
  function recipeMaterialField(onPick) {
    var input = h('input', { class: 'fld', placeholder: 'Search material', autocomplete: 'off', style: 'width:100%' });
    var list = h('select', { class: 'fld', size: '4', style: 'width:100%;display:none;margin-top:4px' });
    var found = [], timer = null;
    input.addEventListener('input', function () {
      var q = input.value.trim(); if (timer) clearTimeout(timer);
      if (q.length < 2) { list.style.display = 'none'; return; }
      timer = setTimeout(function () {
        api('/v1/vault/materials?q=' + encodeURIComponent(q) + '&limit=20').then(function (mats) {
          found = mats || []; list.innerHTML = '';
          found.forEach(function (m, i) { list.appendChild(h('option', { value: String(i) }, [(m.materialCode || '—') + ' — ' + (m.materialName || '')])); });
          list.style.display = found.length ? '' : 'none';
        }).catch(function () { list.style.display = 'none'; });
      }, 220);
    });
    list.addEventListener('change', function () {
      var m = found[Number(list.value)]; if (!m) return;
      input.value = (m.materialCode || '') + (m.materialName ? ' — ' + m.materialName : '');
      list.style.display = 'none'; onPick(m);
    });
    return h('div', {}, [input, list]);
  }

  /** The recipe form for one product: lines of material + % (+ stage), a live total, then the same
   *  server-side check and seal as the upload (it is sent as a one-recipe CSV). */
  function recipeDialog(r) {
    openDialog('Recipe — ' + r.productCode, function (body, close) {
      var lines = [];
      var rowsEl = h('div', { style: 'display:flex;flex-direction:column;gap:8px' });
      var total = h('p', { style: 'margin:8px 0 0;font-weight:var(--w-med)' });
      var err = h('div', { class: 'err' });
      var out = h('div', {});
      function recount() {
        var sum = lines.reduce(function (s, l) { var n = Number(l.pct.value); return s + (isFinite(n) ? Math.round(n * 1e6) : 0); }, 0) / 1e6;
        total.textContent = 'Total: ' + sum + ' %' + (Math.round(sum * 1e6) === 1e8 ? '' : ' — not 100 %');
        total.style.color = Math.round(sum * 1e6) === 1e8 ? 'var(--ink-2)' : 'var(--amber)';
      }
      function addLine() {
        var line = { mat: null };
        line.pct = h('input', { class: 'fld', type: 'number', step: 'any', min: '0', placeholder: '%', style: 'width:90px' });
        line.stage = h('input', { class: 'fld', placeholder: 'Stage (optional)', style: 'width:140px' });
        line.pct.addEventListener('input', recount);
        var row = h('div', { style: 'display:grid;grid-template-columns:1fr auto auto auto;gap:6px;align-items:start' }, [
          recipeMaterialField(function (m) { line.mat = m; }), line.pct, line.stage,
          h('button', { class: 'btn sm', 'aria-label': 'Remove line', onclick: function () { lines.splice(lines.indexOf(line), 1); row.remove(); recount(); } }, ['×']),
        ]);
        lines.push(line); rowsEl.appendChild(row); recount();
      }
      body.appendChild(h('p', { style: 'color:var(--ink-2);margin-bottom:10px' }, ['Sealed as you, then sent for approval. Someone other than you approves it.']));
      body.appendChild(rowsEl);
      body.appendChild(h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: addLine }, ['+ Line']));
      body.appendChild(total); body.appendChild(err); body.appendChild(out);
      function csv() {
        var head = 'formula_code,material_code,material_name,percentage,stage,sequence';
        return [head].concat(lines.map(function (l, i) {
          return [r.formulaCode, l.mat && l.mat.materialCode || '', l.mat && !l.mat.materialCode ? l.mat.materialName : '', l.pct.value, l.stage.value.trim(), i + 1].map(csvCell).join(',');
        })).join('\n');
      }
      var check = h('button', { class: 'btn p' }, ['Check']);
      check.addEventListener('click', function () {
        err.textContent = '';
        if (!lines.length) { err.textContent = 'Add at least one line.'; return; }
        if (lines.some(function (l) { return !l.mat; })) { err.textContent = 'Pick a material on every line.'; return; }
        runImport(csv(), out, function () { close(); screenRecipes(); });
      });
      body.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:14px' }, [check, h('button', { class: 'btn', onclick: close }, ['Cancel'])]));
      addLine();
    });
  }

  // FLOOR-FAULTS: the columns as the sheet shows them ("Product code"), never as the database names them. The reader takes both.
  var RECIPE_HELP = 'The first row names the columns: Product code (or Formula code), Material code (or Material name) and Percentage. Stage and Sequence can be added. ' +
    'Copy it from a spreadsheet, or use commas or semicolons between the cells. An empty product cell repeats the line above. Floor codes are not accepted here.';

  function recipeUploadCard() {
    var file = h('input', { type: 'file', accept: '.csv,.tsv,.txt,text/csv,text/plain' });
    var text = h('textarea', { class: 'fld', rows: '8', style: 'min-height:150px;margin-top:8px;font-family:var(--font-mono)', placeholder: 'Product code,Material code,Percentage\nOUD-01,RM-001,12.5\n,RM-014,87.5' });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0]; if (!f) return;
      var rd = new FileReader(); rd.onload = function () { text.value = String(rd.result || ''); }; rd.readAsText(f);
    });
    var out = h('div', {});
    var check = h('button', { class: 'btn' }, ['Check']);
    check.addEventListener('click', function () {
      if (!text.value.trim()) { out.innerHTML = ''; out.appendChild(h('div', { class: 'err' }, ['Paste or choose a file first.'])); return; }
      runImport(text.value, out, function () { text.value = ''; screenRecipes(); });
    });
    return h('div', { class: 'card', id: 'recipe-upload' }, [
      h('div', { class: 'card-hd' }, [h('h2', {}, ['Upload recipes']), h('span', { class: 'chip n' }, ['Read in the Vault'])]),
      h('p', { class: 'card-note' }, [RECIPE_HELP]),
      file, text,
      h('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [check]),
      out,
    ]);
  }

  /** Check (preview) a recipe CSV, show the review, and seal on confirmation — always the same
   *  server path: POST /v1/formula-recipes/import (commit false, then true). */
  async function runImport(csvText, out, onSealed) {
    out.innerHTML = '';
    var submit = h('input', { type: 'checkbox', checked: 'checked' });
    try {
      var r = await api('/v1/formula-recipes/import', { method: 'POST', body: { csv: csvText, commit: false, submit: true } });
      if (r.fileErrors && r.fileErrors.length) {
        r.fileErrors.forEach(function (m) { out.appendChild(h('div', { class: 'err' }, [m])); });
        return;
      }
      var lineRows = r.rows.map(function (x) {
        var mat = x.materialId ? (x.materialCode || '') + (x.materialName ? ' · ' + x.materialName : '') : x.material;
        var problem = x.error ? h('span', {}, [h('span', { class: 'chip r' }, [x.error]),
          x.suggestions && x.suggestions.length ? h('div', { style: 'color:var(--ink-3);margin-top:4px' }, ['Did you mean: ' + x.suggestions.map(function (s) { return (s.materialCode || '') + ' ' + (s.materialName || ''); }).join(' · ')]) : null])
          : h('span', { class: 'chip g' }, ['OK']);
        return h('tr', { class: x.error ? 'bad' : null }, [td('Line', x.line, 'mono'), td('Formula', x.productCode || x.formulaCode || x.target, 'mono'), td('Material', mat),
          td('%', x.percentage), td('Stage', x.stage), td('Check', problem)]);
      });
      var recipeRows = r.recipes.map(function (x) {
        var notes = x.errors.map(function (m) { return h('div', { class: 'chip r', style: 'margin:2px 0' }, [m]); })
          .concat(x.warnings.map(function (m) { return h('div', { class: 'chip a', style: 'margin:2px 0' }, [m]); }));
        return h('tr', {}, [td('Formula', (x.productCode ? x.productCode + ' · ' : '') + (x.formulaCode || ''), 'mono'), td('Lines', x.lineCount), td('Total %', x.total),
          td('Into', racVersion(x.formulaCode, x.version.versionNumber) + (x.version.create ? ' (new)' : '')) /* RAC-CODES-RP-3 */, td('Notes', notes.length ? h('div', {}, notes) : h('span', { class: 'chip g' }, ['OK']))]);
      });
      out.appendChild(h('p', { class: 'card-note' }, [r.errorCount ? (r.errorCount + ' problem(s) to fix — nothing will be sealed until the file is clean.')
        : ('Ready: ' + r.recipes.length + ' recipe(s), ' + r.rows.length + ' line(s)' + (r.warningCount ? ', ' + r.warningCount + ' warning(s) — check them before sealing.' : '.'))]));
      out.appendChild(simpleTable(['Formula', 'Lines', 'Total %', 'Into', 'Notes'], recipeRows));
      out.appendChild(h('div', { style: 'margin-top:10px' }, [simpleTable(['Line', 'Formula', 'Material', '%', 'Stage', 'Check'], lineRows)]));
      if (!r.errorCount) {
        var seal = h('button', { class: 'btn p', id: 'recipe-seal' }, [r.warningCount ? 'Seal anyway' : 'Seal ' + r.recipes.length + ' recipe(s)']);
        seal.addEventListener('click', async function () {
          seal.disabled = true;
          try {
            var done = await api('/v1/formula-recipes/import', { method: 'POST', body: { csv: csvText, commit: true, submit: submit.checked } });
            if (!done.committed) { seal.disabled = false; toast((done.errorCount || 0) + ' problem(s) — nothing sealed. Check again.', true); return; }
            toast(done.recipes.length + ' recipe(s) sealed' + (submit.checked ? ' and sent for approval' : ''));
            onSealed && onSealed();
          } catch (e) { seal.disabled = false; toast(e.message, true); }
        });
        out.appendChild(h('div', { style: 'display:flex;gap:12px;align-items:center;margin-top:12px' }, [seal, h('label', { style: 'display:flex;gap:6px;align-items:center' }, [submit, 'Send for approval'])]));
      }
    } catch (e) {
      out.appendChild(h('div', { class: 'err' }, [e.message]));
    }
  }

  /* ── Approve recipes: one person, one fresh sign-in, many approvals (lane vaultsetup) ─────── */
  async function screenReview() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('review', content);
    try {
      var items = await api('/v1/formula-review-queue');
      var names = await peopleNames();
      var picked = {};
      var countEl = h('span', { style: 'white-space:nowrap' });
      var approveBtn = h('button', { class: 'btn g', id: 'review-approve', style: 'white-space:nowrap' }, ['Approve selected']);
      function refreshCount() {
        var n = Object.keys(picked).filter(function (k) { return picked[k]; }).length;
        countEl.textContent = n + ' selected'; approveBtn.disabled = n === 0;
      }
      var eligible = items.filter(function (x) { return !x.blockedReason; });
      var all = h('input', { type: 'checkbox', 'aria-label': 'Select every version you may approve' });
      var boxes = [];
      all.addEventListener('change', function () { boxes.forEach(function (b) { b.box.checked = all.checked; picked[b.id] = all.checked; }); refreshCount(); });
      var rows = items.map(function (x) {
        var box = h('input', { type: 'checkbox', 'aria-label': 'Approve ' + (x.productCode || x.formulaCode) });
        if (x.blockedReason) { box.disabled = true; box.title = x.blockedReason; }
        else { boxes.push({ id: x.formulaVersionId, box: box }); box.addEventListener('change', function () { picked[x.formulaVersionId] = box.checked; refreshCount(); }); }
        var by = function (id) { return id ? personName(names, id) : '—'; };
        return h('tr', { 'data-version': x.formulaVersionId }, [
          td('', box),
          td('Product', x.productCode || '—', 'mono'),
          td('Formula', (x.formulaCode || '') + ' v' + x.versionNumber, 'mono'),
          td('Kind', x.kind === 'single_chemical' ? 'Single chemical' : x.kind === 'blend' ? 'Blend' : '—'),
          td('Recipe', x.sealedCount + ' line(s)' + (x.note ? ' · ' + x.note : '')),
          td('Drafted by', by(x.authorId)),
          td('Sealed by', (x.sealedBy || []).map(by).join(', ')),
          td('Status', x.blockedReason ? h('span', { class: 'chip a' }, [x.blockedReason]) : statusChip(x.status)),
          td('', h('button', { class: 'btn sm', onclick: function () { location.hash = '#/version/' + x.formulaVersionId; } }, ['Open'])),
        ]);
      });
      var out = h('div', {});
      approveBtn.addEventListener('click', async function () {
        var ids = Object.keys(picked).filter(function (k) { return picked[k]; });
        if (!ids.length) return;
        var remarks = await askText({ title: 'Approve ' + ids.length + ' recipe' + (ids.length === 1 ? '' : 's') + '?', intro: 'Each one is approved and recorded on its own, with the same rules as approving one at a time.', field: 'Remarks', submit: 'Approve ' + ids.length, tone: 'g' });
        if (remarks === null) return;
        approveBtn.disabled = true; out.innerHTML = '';
        try {
          // ONE fresh sign-in covers this one request; each version is then approved (and audited)
          // on its own by the server — the same rules as approving one at a time.
          var res = await withFreshAuth(function () {
            return api('/v1/formula-versions/approve-batch', { method: 'POST', body: { versionIds: ids, remarks: remarks.trim() || undefined } });
          });
          toast(res.approved + ' approved' + (res.refused ? ' · ' + res.refused + ' refused' : ''), !!res.refused);
          var bad = res.results.filter(function (x) { return !x.approved; });
          if (bad.length) {
            out.appendChild(simpleTable(['Version', 'Why not'], bad.map(function (x) { return h('tr', {}, [td('Version', String(x.formulaVersionId).slice(0, 8), 'mono'), td('Why not', x.error)]); })));
          } else { screenReview(); }
        } catch (e) { approveBtn.disabled = false; toast(e.message, true); }
      });
      refreshCount();
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Approve recipes']), h('span', { class: 'n' }, [items.length + ' waiting · ' + eligible.length + ' you may approve'])]),
        h('p', { class: 'card-note' }, ['Recipes sent for approval. You cannot approve one you drafted or sealed. Approving asks for a fresh sign-in once; every approval is recorded under your name.']),
        h('div', { style: 'display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px' }, [h('label', { style: 'display:flex;gap:6px;align-items:center;white-space:nowrap' }, [all, 'Select all']), countEl, approveBtn]),
        simpleTable(['', 'Product', 'Formula', 'Kind', 'Recipe', 'Drafted by', 'Sealed by', 'Status', ''], rows),
        out,
      ]));
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('The approval list didn\'t load', e.message));
    }
  }

  /* ── Formula needed (lane produce): what the factory cannot make yet ───────────────────── */
  async function screenNeeded() {
    var content = h('div', {}, [skeletonCard()]);
    renderShell('needed', content);
    try {
      var rows = await mainApi('/v1/produce/formula-needs');
      formulaNeeded.count = rows.length;
      var trs = rows.map(function (r) {
        return h('tr', {}, [td('Product', r.productCode, 'mono'), td('SKUs', (r.skuCodes || []).join(', '), 'mono'),
          td('Orders waiting', String(r.requirementCount)), td('kg waiting', String(Math.round(Number(r.qtyKg || 0) * 1000) / 1000)),
          td('Earliest need', r.earliestNeededBy ? String(r.earliestNeededBy).slice(0, 10) : '—'),
          td('Priority', r.highValue ? 'High value' : '—')]);
      });
      content.innerHTML = '';
      content.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-hd' }, [h('h2', {}, ['Formula needed']), h('span', { class: 'n' }, [rows.length + ' product(s)'])]),
        h('p', { class: 'card-note' }, ['Sales orders for these products are waiting: the factory tried to plan a run and found no approved formula in the Vault. A formulator seals one, a vault approver approves it (two people), and the product is linked to it — then the factory plans the run with one click.']),
        rows.length ? simpleTable(['Product', 'SKUs', 'Orders waiting', 'kg waiting', 'Earliest need', 'Priority'], trs)
          : h('div', { class: 'empty' }, [h('h3', {}, ['Nothing is waiting on a formula'])]),
      ]));
    } catch (e) {
      content.innerHTML = ''; content.appendChild(notBuilt('The formula-needed list didn\'t load', e.message));
    }
  }
  /* Poll it (60 s) for the badge; a new product on the list plays the alert and says so. */
  async function pollNeeded() {
    if (!session.token || document.hidden || !hasPerm('formula:formula_version:read')) return;
    try {
      var rows = await mainApi('/v1/produce/formula-needs');
      var before = formulaNeeded.count;
      formulaNeeded.count = rows.length;
      if (before !== null && rows.length > before) toast(rows.length + ' product(s) need an approved formula — the factory is waiting', true);
      // The rail badge shows the new count the next time a screen renders.
    } catch (e) { /* the main box is optional for this console; try again later */ }
  }
  setInterval(pollNeeded, 60000);

  /* ---------------------------------------------------------------------------------------
   * 6. bootstrap + route render
   * --------------------------------------------------------------------------------------- */
  /* ---- Always-on Ruh (owner rulings 2026-10-06): ruh.js draws the badge, panel, urgent pop-up and
   * RuhConfirm. Its notes come from the MAIN box (the channel this console already signs in
   * through), filtered to the Vault's own: counts of recipes waiting, needed or incomplete — never
   * a formula's name or content. A note opens its Vault screen (`#/<section>`). ---- */
  var ruhOn = false;
  function ruhStart() {
    if (ruhOn || !window.RaRuh) return;
    ruhOn = true;
    RaRuh.start({
      console: 'vault',
      call: function (method, path, body) { return mainTunnel(path, body === undefined ? { method: method } : { method: method, body: body }); },
      open: function (i) {
        var link = String(i.deepLink || ''), m = /^#\/([a-z-]+)(?:\/([0-9a-f-]{36}))?$/.exec(link);
        if (!m) return false;
        if ((m[1] === 'formula' || m[1] === 'version') && m[2]) { location.hash = link; return true; }
        if (!visibleNav().some(function (n) { return n.id === m[1]; })) return false;
        go(m[1]); return true;
      },
      canSettings: function () { return false; },
      toast: function (msg, bad) { toast(msg, bad); },
    });
  }

  async function render() {
    if (!session.token) {
      if (await tryConsumeAssertion()) { render(); return; }
      renderLogin();
      return;
    }
    if (!(history.state && history.state.vaultEnded)) history.replaceState({ vaultEnded: 1 }, '', location.href);
    ruhStart();
    var r = currentRoute();
    // A screen this role does not have says so (and who to ask), rather than a raw server refusal.
    var gate = NAV.filter(function (n) { return n.id === r.view; })[0];
    if (gate && gate.need && !hasPerm(gate.need)) {
      var c = h('div', {}, [notBuilt(gate.label + ' is not part of your role', 'If you need it, ask the owner to add it to your role.')]);
      renderShell(r.view, c); return;
    }
    // An address this console does not know settles on the formula list.
    if (!gate && ['formula', 'version'].indexOf(r.view) < 0 && location.hash && location.hash !== '#/formulas') { try { history.replaceState(null, '', location.pathname + location.search + '#/formulas'); } catch (e) {} }
    if (r.view === 'formula' && r.id) return screenFormula(r.id);
    if (r.view === 'version' && r.id) return screenVersion(r.id);
    if (r.view === 'audit-access') return screenAudit('access');
    if (r.view === 'audit-mfg') return screenAudit('mfg');
    if (r.view === 'compliance') return screenCompliance();
    if (r.view === 'certificates') return screenCertificates();
    if (r.view === 'missing') return screenMissing();
    if (r.view === 'needed') return screenNeeded();
    if (r.view === 'recipes') return screenRecipes();
    if (r.view === 'review') return screenReview();
    if (formulaNeeded.count === null) pollNeeded();
    return screenFormulas();
  }

  render();
})();
