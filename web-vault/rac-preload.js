/* rac-preload.js — the RAW welcome, shared by every RawProd console (UX-D; RP-NEW-UI).
 *
 * RP-NEW-UI: a port of RAC OS's Console Entry preloader (alembic packages/ui/src/console/Entry.jsx `Pre`,
 * from RAC Console Entry.dc.html), so a person crossing from RAC OS into the Factory, Vault or Platform
 * sees the same welcome on the same Ink, not the old grey one with its old lockup line:
 *   First visit  the Ink atmosphere → "Raw Aroma Chem" → nine hellos with their languages → the mark's two
 *                halves meet, "RAC" rises, "BECAUSE EVERY GREAT FRAGRANCE / STARTS RAW." → the line
 *                "Because every great fragrance starts RAW." with its sheen and blue rule → the curtain.
 *   Returning    the lockup and the line, quicker (sessionStorage 'rac.preload.seen').
 * The timings are Entry's (first visit: lockup at 4.9 s, curtain at 9.8 s; returning: 0.1 s and 2.9 s),
 * and its keyframes (pl*) are @alembic/ui's motion.css, vendored at /new-ui/motion.css by the page.
 *
 * What it keeps from the old welcome, and why:
 *   - The curtain lifts only once the page is ready as well as the timeline is done, so it never opens
 *     onto a blank page; a 10 s failsafe makes it ready anyway, and at 18 s it is gone whatever happens.
 *   - The page is never hidden behind it (no `opacity:0` on the mount): LCP ignores invisible elements.
 *   - It lives in its own <rac-welcome> element, so nothing the app renders is touched.
 *   - prefers-reduced-motion: no choreography; a still lockup and line, lifted the moment the page is ready.
 *   - `data-wait`: readiness also needs `racPreload.ready()` from the app.
 *   - Fonts are same-origin (`data-fonts`), declared only where the page has not declared them.
 *
 * Usage, first element in <body>:
 *   <script src="/rac-preload.js" data-mount="#app" data-logo="/logo/rac-icon-shell-fluke-white.png"
 *           data-fonts="/fonts/" data-wait="1" data-surfaces="/store /admin"></script>
 * `data-logo` is the white mark the lockup draws. `data-surfaces` limits it to those path prefixes.
 * API: racPreload.ready() · racPreload.replay({full}).
 */
(function () {
  var W = window, D = document;
  var script = D.currentScript || {};
  var d = script.dataset || {};
  var DEF = { mount: d.mount || '.stage', logo: d.logo || '/logo/rac-icon-shell-fluke-white.png' };
  var FONTS = d.fonts == null ? '/fonts/' : d.fonts;
  var SEEN = 'rac.preload.seen';
  var appReady = d.wait !== '1';

  /* Entry's palette and curves. Ink, white, Sky Light, Chamois; E is Entry's ease, E2 its settle, EX its exit. */
  var INK = '#0B0B0D', WH = '#FFFFFF', SL = '#829EFF', CHM = '#EFE6D8';
  var E = 'cubic-bezier(.2,.7,.2,1)', E2 = 'cubic-bezier(.16,1,.3,1)', EX = 'cubic-bezier(.6,0,.2,1)';
  var NOISE = 'url("data:image/svg+xml;utf8,' + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='180' height='180'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .55 0'/></filter><rect width='100%' height='100%' filter='url(#n)'/></svg>") + '")';
  var HELLOS = [['Hello', 'ENGLISH'], ['नमस्ते', 'HINDI'], ['مرحبا', 'ARABIC'], ['Bonjour', 'FRENCH'], ['Hola', 'SPANISH'], ['Ciao', 'ITALIAN'], ['こんにちは', 'JAPANESE'], ['你好', 'MANDARIN'], ['Olá', 'PORTUGUESE']];

  var CSS = 'rac-welcome{display:contents}' +
    '#rac-pl{position:fixed;inset:0;z-index:9999;overflow:hidden;background:' + INK + ';color:' + CHM + '}' +
    '#rac-pl div{box-sizing:border-box}';

  /* ONLY A FAMILY THE PAGE HAS NOT ALREADY DECLARED. A second, identical @font-face for a family the page's
     own stylesheet registers is a second FontFace: WebKit renders with one and leaves the other `unloaded`
     for the life of the page. This script runs after the head's stylesheets, so their faces are already in
     document.fonts; where the page declares none at that weight, the welcome brings its own. */
  function declared(family, weight) {
    var found = false;
    try {
      D.fonts.forEach(function (f) {
        if (String(f.family).replace(/["']/g, '') === family && String(f.weight) === weight) found = true;
      });
    } catch (e) { /* no FontFaceSet: declare it, as before */ }
    return found;
  }
  function fontCss(dir) {
    if (!dir) return '';
    var tail = ') format("woff2");font-style:normal;font-display:swap}';
    return (declared('Manrope', '200 700') ? '' : '@font-face{font-family:Manrope;font-weight:200 700;src:url(' + dir + 'manrope-latin.woff2' + tail) +
      (declared('JetBrains Mono', '400 500') ? '' : '@font-face{font-family:\'JetBrains Mono\';font-weight:400 500;src:url(' + dir + 'jetbrains-mono-latin.woff2' + tail);
  }
  var faces = null;
  function css(logo) {
    var s = D.getElementById('rac-pl-css');
    if (!s) {
      s = D.createElement('style'); s.id = 'rac-pl-css'; D.head.appendChild(s);
      var p = D.createElement('link'); p.rel = 'preload'; p.as = 'image'; p.href = logo; D.head.appendChild(p);
    }
    if (faces === null) faces = fontCss(FONTS); // decided once: a replay would find the welcome's own faces
    s.textContent = faces + CSS;
  }

  function mounted(sel) {
    var m = D.querySelector(sel);
    if (!m) return D.readyState === 'complete';
    return m.textContent.trim().length > 0 || m.querySelector('img,svg,canvas,video') !== null;
  }
  function seen() { try { return W.sessionStorage.getItem(SEEN) === '1'; } catch (e) { return false; } }
  function markSeen() { try { W.sessionStorage.setItem(SEEN, '1'); } catch (e) { /* not stored: the next load is a first visit again */ } }
  function reducedMotion() { try { return !!(W.matchMedia && W.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; } }

  /* A div with inline style and either text or children, as Entry's D() builds one. */
  function el(style, text, kids) {
    var x = D.createElement('div');
    x.style.cssText = Object.keys(style).map(function (k) { return k.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); }).replace(/^webkit-/, '-webkit-') + ':' + style[k]; }).join(';');
    if (text != null) x.textContent = text;
    (kids || []).forEach(function (c) { x.appendChild(c); });
    return x;
  }
  function tx(fs, fw, o) { var s = { fontFamily: "'Manrope', sans-serif", fontSize: fs + 'px', lineHeight: Math.round(fs * 1.3) + 'px', fontWeight: String(fw || 400) }; for (var k in (o || {})) s[k] = o[k]; return s; }
  function mono(fs, o) { var s = { fontFamily: "'JetBrains Mono', monospace", fontSize: fs + 'px', lineHeight: Math.round(fs * 1.5) + 'px', letterSpacing: '0.1em' }; for (var k in (o || {})) s[k] = o[k]; return s; }
  function px(n) { return n + 'px'; }

  /* Entry's scene at this window size: ret = returning, red = reduced motion. Returns its outermost layer. */
  function scene(Wd, Ht, ret, red, logo) {
    var T = ret ? { lock: 100, lockOut: 1300, desc: 1500, sheen: 2200, out: 2900 } : { lock: 4900, lockOut: 6900, desc: 7300, sheen: 8500, out: 9800 };
    var A = [];
    A.push(el({ position: 'absolute', inset: '-20%', background: 'radial-gradient(60% 50% at 30% 35%, rgba(36,56,122,.55), transparent 70%), radial-gradient(50% 45% at 72% 70%, rgba(176,120,47,.22), transparent 70%), radial-gradient(80% 70% at 50% 50%, #17151A, ' + INK + ' 70%)', animation: red ? 'none' : 'plDrift 14s ease-in-out infinite' }));
    A.push(el({ position: 'absolute', top: '-20%', bottom: '-20%', left: '0', width: '28%', background: 'linear-gradient(90deg, transparent, rgba(239,230,216,.10), transparent)', filter: 'blur(18px)', animation: red ? 'none' : 'plSweep 5.5s cubic-bezier(.45,0,.2,1) .6s infinite' }));
    A.push(el({ position: 'absolute', inset: '0', opacity: '0.14', mixBlendMode: 'overlay', background: NOISE }));
    if (!ret && !red) {
      A.push(el(Object.assign({ position: 'absolute', left: '0', right: '0', top: '50%', marginTop: '-14px', textAlign: 'center' }, tx(Math.min(15, Wd * 0.02), 300, { letterSpacing: '0.34em' }), { color: CHM, whiteSpace: 'nowrap', opacity: '0', animation: 'plInA 1500ms ' + E + ' 200ms both, plOutA 500ms ' + E + ' 1700ms forwards' }), 'Research-led Aroma Works'));
      HELLOS.forEach(function (h, i) {
        A.push(el({ position: 'absolute', left: '0', right: '0', top: '50%', marginTop: '-38px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', opacity: '0', animation: 'plHelloA ' + (i === 8 ? 620 : 420) + 'ms ' + E + ' ' + (2200 + i * 300) + 'ms both' }, null, [
          el(Object.assign(tx(Math.min(48, Wd * 0.05), 200, { letterSpacing: '-0.02em', lineHeight: '1.05' }), { color: CHM }), h[0]),
          el(Object.assign(mono(10, { letterSpacing: '0.18em' }), { color: 'rgba(239,230,216,.5)' }), h[1])]));
      });
    } else {
      // Returning, or still: the name is said once, for a screen reader and for a person who never saw the first visit.
      A.push(el({ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)' }, 'Research-led Aroma Works'));
    }
    var mh = Wd < 560 ? (ret ? 22 : 28) : red ? 34 : ret ? 30 : 44, mw = Math.round(mh * 392 / 284), ws = mh, cw = Math.round(30 * mh * 0.246),
      tw = mw + 12 + ws * 2.05 + 14 + cw, lx = Wd / 2 - tw / 2, ly = Ht / 2 - mh / 2;
    var LOGO = 'url("' + logo + '") center / contain no-repeat';
    var half = function (clip, nm) { return el({ position: 'absolute', left: px(lx), top: px(ly), width: px(mw), height: px(mh), background: LOGO, clipPath: clip, opacity: red ? '1' : '0', animation: red ? 'none' : 'pl' + nm + 'A ' + (ret ? 900 : 1200) + 'ms ' + E2 + ' ' + T.lock + 'ms both, plLockOutA 500ms ' + E + ' ' + T.lockOut + 'ms forwards' }); };
    A.push(half('polygon(0 0, 71% 0, 29% 100%, 0 100%)', 'HalfL'), half('polygon(71% 0, 100% 0, 100% 100%, 29% 100%)', 'HalfR'));
    A.push(el({ position: 'absolute', left: px(lx + mw + 12), top: px(ly - ws * 0.05), height: px(ws * 1.1), overflow: 'hidden', display: 'flex', animation: red ? 'none' : 'plLockOutA 500ms ' + E + ' ' + T.lockOut + 'ms forwards' }, null,
      'RAC'.split('').map(function (ch, i) { return el(Object.assign({ display: 'inline-block' }, tx(ws, 700, { letterSpacing: '-0.03em', lineHeight: px(ws * 1.1) }), { color: WH, opacity: red ? '1' : '0', animation: red ? 'none' : 'plRiseA 700ms ' + E2 + ' ' + (T.lock + (ret ? 360 : 700) + i * 90) + 'ms both' }), ch); })));
    A.push(el({ position: 'absolute', left: px(lx + mw + 12 + ws * 2.05 + 14), top: px(ly + mh * 0.09), height: px(mh * 0.82), paddingLeft: '12px', borderLeft: '1px solid rgba(239,230,216,.6)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', opacity: red ? '1' : '0', animation: red ? 'none' : 'plWordA 600ms ' + E2 + ' ' + (T.lock + (ret ? 700 : 1100)) + 'ms both, plLockOutA 500ms ' + E + ' ' + T.lockOut + 'ms forwards' }, null,
      ['BECAUSE EVERY GREAT FRAGRANCE', 'STARTS RAW.'].map(function (t) { return el(Object.assign(tx(mh * 0.3, 600, { letterSpacing: '0.16em', lineHeight: '1' }), { color: CHM, whiteSpace: 'nowrap' }), t); })));
    var dy = red ? ly + mh + 52 : Ht / 2 - (ret ? 12 : 26), dsz = red ? 15 : ret ? Math.min(19, Wd * 0.024) : Math.min(28, Wd * 0.032),
      L1 = ['Because', 'every', 'great', 'fragrance'], L2 = ['starts', 'RAW.'];
    var word = function (w, d0, raw) {
      var s = Object.assign({ display: 'inline-block', marginRight: '0.28em' }, tx(dsz, raw ? 600 : red ? 300 : 200, { letterSpacing: red ? '0.01em' : '-0.015em', lineHeight: '1.2' }), { color: raw ? 'transparent' : CHM, opacity: red ? '1' : '0' });
      if (raw) { s.backgroundImage = 'linear-gradient(100deg, ' + CHM + ' 0%, ' + CHM + ' 40%, #FFFFFF 50%, ' + CHM + ' 60%, ' + CHM + ' 100%)'; s.backgroundSize = '250% 100%'; s.webkitBackgroundClip = 'text'; s.backgroundClip = 'text'; s.animation = red ? 'none' : 'plWordA 700ms ' + E2 + ' ' + d0 + 'ms both, plSheenA 1400ms ' + E + ' ' + T.sheen + 'ms both'; }
      else s.animation = red ? 'none' : 'plWordA 700ms ' + E2 + ' ' + d0 + 'ms both';
      return el(s, w);
    };
    var all = L1.concat(L2);
    if (red) A.push(el({ position: 'absolute', left: '24px', right: '24px', top: px(dy), textAlign: 'center' }, null, all.map(function (w) { return word(w, 0, w === 'RAW.'); })));
    else if (ret) A.push(el({ position: 'absolute', left: '24px', right: '24px', top: px(dy), textAlign: 'center' }, null, all.map(function (w, i) { return word(w, T.desc + i * 80, w === 'RAW.'); })));
    else {
      A.push(el({ position: 'absolute', left: '24px', right: '24px', top: px(dy - dsz * 0.6), textAlign: 'center' }, null, L1.map(function (w, i) { return word(w, T.desc + i * 140, false); })));
      A.push(el({ position: 'absolute', left: '24px', right: '24px', top: px(dy + dsz * 0.75), textAlign: 'center' }, null, L2.map(function (w, i) { return word(w, T.desc + 800 + i * 200, w === 'RAW.'); })));
      A.push(el({ position: 'absolute', left: '50%', top: px(dy + dsz * 2.4), width: '56px', height: '1px', marginLeft: '-28px', background: SL, transform: 'scaleX(0)', animation: 'plLineA 700ms ' + E + ' ' + (T.desc + 1300) + 'ms both' }));
    }
    return { layer: el({ position: 'absolute', inset: '0', overflow: 'hidden', background: INK }, null, A), out: T.out, curtain: ret ? 600 : 800 };
  }

  var active = null;

  function start(opts) {
    opts = opts || {};
    var sel = opts.mount || DEF.mount, logo = opts.logo || DEF.logo;
    var red = reducedMotion();
    var full = opts.full != null ? opts.full : !seen();
    if (active) active.kill();
    css(logo);

    var pl = D.createElement('div');
    pl.id = 'rac-pl';
    pl.setAttribute('role', 'status');
    pl.setAttribute('aria-label', 'Welcome to Research-led Aroma Works. Loading.');
    var sc = scene(W.innerWidth || 1280, W.innerHeight || 800, !full, red, logo);
    pl.appendChild(sc.layer);
    var host = D.createElement('rac-welcome');
    host.appendChild(pl);
    (D.body || D.documentElement).appendChild(host);

    var timers = [], ready = false, killed = false, lifting = false;
    var T = function (fn, ms) { timers.push(setTimeout(fn, ms)); };
    var check = function () { if (appReady && mounted(sel)) { ready = true; clearInterval(poll); } };
    var poll = setInterval(check, 90);
    T(function () { ready = true; }, 10000); // failsafe: never trap the page

    function finish() {
      timers.forEach(clearTimeout); timers = []; clearInterval(poll);
      host.remove(); active = null;
    }
    function kill() { killed = true; finish(); }
    /* The curtain: once the timeline has played AND the page is there. */
    function lift() {
      if (killed || lifting) return;
      if (!ready) { T(lift, 80); return; }
      lifting = true; markSeen();
      if (red) { finish(); return; }
      sc.layer.style.animation = 'plCurtainA ' + sc.curtain + 'ms ' + EX + ' 0ms both';
      T(finish, sc.curtain + 40);
    }
    T(kill, 18000); // absolute failsafe
    active = { kill: kill, check: check };
    T(lift, red ? 0 : sc.out);
  }

  function onSurface() {
    var s = (d.surfaces || '').split(/\s+/).filter(Boolean);
    if (!s.length) return true;
    var p = W.location.pathname;
    return s.some(function (x) { return p === x || p.indexOf(x + '/') === 0; });
  }

  W.racPreload = {
    replay: start,
    /* The app says it is there. Idempotent, and safe before or after start. */
    ready: function () { appReady = true; if (active) active.check(); },
  };

  if (W.__racPreloadRan || !onSurface()) return;
  W.__racPreloadRan = true;
  if (D.body) start(); else D.addEventListener('DOMContentLoaded', function () { start(); });
})();
