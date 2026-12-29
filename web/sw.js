/* RAW AROMA portal — offline-first service worker.
 * The app shell (index.html) is fully self-contained (CSS, JS, fonts inlined), so caching the
 * navigation document gives complete offline rendering. Strategy:
 *   - navigations  → cache-first, fall back to network, then to the cached shell (offline).
 *   - same-origin static (manifest/icons) → stale-while-revalidate.
 *   - API calls (the backend origin) → network-only (never cached; data stays live + per-session).
 */
const CACHE = 'ra-shell-v192'; // v192: FLOOR-FAULTS nothing cut off: the waiting line on Weigh, the finish step and numbers at Packing, the row actions of a list (kiosk.js, kiosk.css, ws-floor-ops.js, shell.js, shell.css). v191: FLOOR-FAULTS the raw-lot label's floor code and colour, RAW OS, Rooh and the drawn RAW mark (shell.js, ruh.js, ws-*.js, brand.css, rp-new-ui.css, rac-preload.js). v190: VAULT-SHEET Draft formulas goes 200 at a time by itself, the gap under the Ruh card (ws-formula-setup.js). v189: VAULT-SHEET Download codes and colours on Materials, Download the recipe sheet on Formula setup (import-panel.js, ws-imports.js, ws-formula-setup.js). v188: WA-NUMBER +91 88270 55872 on printed documents (brand-marks.js). v184: KIOSK-LOOK every floor step in the two-pane look (room, one line, one button), Need and On the scale at Verify, the blend clock's quiet End early, colour names in Hindi, shipments as large buttons (kiosk.js, kiosk.css, ws-floor.js, ws-floor-ops.js; room stills under /dollhouse/rooms are NOT precached). v183: KIOSK the floor kiosk: one step a screen for Pick and Blend, the ingredient's colour button, Hindi, How much time? (kiosk.js, kiosk.css, ws-floor.js, ws-floor-ops.js; the 3D works under /dollhouse is NOT precached). v181: FLOOR-WALK the floor walk's fixes. v180: BLEND-MACHINE the blending machine on Blend and Devices, work queues on My work, our own select list (select.js, select.css). v179: GRADE-NUMBERS labels print Close 99, Alike 90, Resemble 70 (shell-fluke.js, rac-code.js). v178: MAP-FIXHREF a hand-off from RAW OS opens the packing list or quality spec it names (routes.js, shell.js). v177: MAP-RP-3/4 Packing lists, a product's quality spec opened by its code, and what new goods still lack (ws-product-setup.js, shell.js, ws-setup.js, routes.js, screen-guide.js). v176: RP-WRAP the approved pack label at each pack's own size, with the owner's hazard pictograms (shell-fluke.js, pack-art.js); documents carry rawaromaworks.com and the Indore address. v175: REBRAND-2 the RAW logo, QC status bands and the printed documents from one brand source (brand-marks.js), on every label and document. v174: RP-J the pack wrap takes a RAW pack code under the RAC product it belongs to, and still refuses another product's (rac-code.js same, shell-fluke.js); a RAW code on a label prints in JetBrains Mono like a RAC one (label-render.js). v173: FA-15c Write a handover note on Shift handover, and the last two days' notes at the top (ws-floor.js). v172: FA-15b Shift handover on the floor: running, held, waiting, labels owed and notes from the floor, for the next shift (ws-floor.js). v171: FA-14 Staffing today on Stations, each station's minimum people (Set minimum, or given when a station is added), and a warning when a stage is planned too thin (ws-floor.js). v170: RAW-NAME Research-led Aroma Works and RAW OS on the top bar, sign-in, welcome, prints and new labels; RAW product codes read beside issued RAC codes on the floor and the pack wrap (shell.js, ws-*.js, doc-format.js, rac-preload.js, rac-code.js, shell-fluke.js, manifest.webmanifest). v169: DV-3 a server out of reach on a live Wi-Fi turns the floor line red and greys the buttons, /health probed until it is back, the handbook page No internet (shell.js, ws-floor-ops.js, ws-floor.js). v168: REV-7 the dispatch date defaults to the day in India, not the UTC day (ws-mfg.js). v167: FA-9 Calibration and Check weight on a scale's row in Devices (ws-floor-ops.js). v166: FA-4 Retest and re-date a raw lot on the recall card, approved by a second person (ws-floorb.js). v165: FA-16 Post the count on Stock counts, by a second person with the reason (shell.js). v164: RP-DN-SEND Mark sent says RawProd does not send debit notes to vendors (ws-floorb.js). v163: DV-2 the devices list shows each print agent's version and its label renderer's (ws-floor-ops.js). v162: FA-11 Mix finish asks for the batch weight off the mixer and says when the batch is short of its order (ws-floor.js). v161: FA-8 opening a job names the lines that must be verified on a lab scale (ws-floor.js). v160: FA-3 CoA owed on the Test queue, Record the CoA received on the recall card, Ruh's setting (shell.js, ws-floorb.js, ruh.js). v159: RP-LBL-SUP the raw-lot label's browser-print fallback names the supplier lot when one is on file (ws-floorb.js). v158: NEW-RP-1 Debit notes screen for purchase and finance: list, mark sent, settle (ws-floorb.js). v157: NEW-RP-2 receiving history pages (Show older deliveries) (ws-floorb.js). v156: FA-1b/NEW-RP-3 receiving history on the PO, supplier lot + CoA (or why not) on the lot scan and the recall trace (ws-floorb.js, ws-floor.js). v155: PL-1 Ruh's settings name the held-back incoming updates threshold (ruh.js). v154: FA-2 a finished lot can be held on Lot hold & recall (ws-floorb.js). v153: FA-1 the receiving audit asks for the supplier lot and the CoA number per line, or why there is none (ws-floorb.js). v152: RB-FIX the top bar, the lockup and the tab title name RawProd and Raw Aroma Chem, not the old codename (shell.js, index.html, doc-format.js, ws-mfg.js, ws-produce.js, ws-floor-ops.js, ws-floord.js). v151: RP-NEW-UI the welcome, the sign-in, /pair.html (the pad and the TV board) and a paired kiosk on RAC OS's new UI (new-ui/: @alembic/ui tokens and motion, vendored, and rp-new-ui.css; rac-preload.js, pair.html, pair.js, shell.js, ws-floor-ops.js). v150: RP-NEW-UI the preloader lockup reads FROM MATTER TO ESSENCE (logo/rac-lockup-shell-fluke-ink.png, from RAC OS's brand: apps/web/public/brand/rac). v149: C31 one print confirm per label kind and code (ws-floor-ops.js). v148: COMPLIANCE-DOCS-IN the RAC OS compliance documents for a shipment on the Logistics card (ws-floor-ops.js). v147: C25d the Blend station, the READY FOR QC read and the QC 1 rack on Batch QC, a label per weighed portion at Verify, C31 the previous label read before Verify and Mix start, the rack on the Floor board (ws-floor.js, ws-floorb.js, ws-floor-ops.js). v146: FACTORY-DOCS round 2, the GC-MS PDF uploads as itself on its own authenticated route, outside the tunnel (shell.js uploadFile, ws-produce.js). v145: FACTORY-DOCS Attach GC-MS on the batch certificates screen (ws-produce.js). v144: release stage 2 (release/stage-2-rp), one number above every lane merged into it: stock-e2e-2-rp v142, ship-rp v139, imports-rp v143, promises-rp v139-v141; and its own: STK-38 Assign mixer on the Floor queue and the mixer's one-name reveal on Mix, a big floor button wraps on a narrow card (ws-floor.js), the FG label's net and lot quantity (ws-produce.js), Code 128 refuses what it cannot carry (label-render.js), a textarea's given value in the form sheet (shell.js). v143 (lane imports-rp): IMPORT-RP import-panel.js + ws-imports.js ("Import from a sheet" on Materials, Suppliers, Goods receipt, Batches, Adjustments, Packaging BOM; record a purchase price), precached. v142 (lane stock-e2e-rp; promises-rp holds v139-v141): STOCK-FIX-RP STK-27 the verify station asks for a second person's sign-off on a typed weight (ws-floor.js). v141 (lane promises-rp): PROM-4 the oil-batch and finished-goods forms no longer ask for a batch or lot number: the server assigns it (shell.js). v140: PROM-3 Batch QC names QC 1 / QC 2, scans the retained reference's sample code, and proposes / approves the reference (ws-floorb.js). v139 (lane promises-rp): PROM-2 the branch rest rule and the two-person early release on the Maceration screen (ws-floor-ops.js), select fields in the form sheet (shell.js). v139 (lane ship-rp): FAVICON-FLUKE the favicon and app icons are the Shell Fluke on a Kon Navy tile (nine precached icon files, index.html, pair.html). v138: FLOOR-QC-IN-1-LEGACY "Released before the sample rule" badge on Scan a lot and the QC Test queue (ws-floor.js, shell.js). v137: FLOOR-LOT-STOP-1 line-stopped screen, FLOOR-TEMP-1 Temperatures screen, FLOOR-QC-IN-1 hold and QC state on Scan a lot (ws-floor.js, shell.js thermo glyph). v136: BRAND-8 the RAC lockup (icon + wordmark images) in every header and the welcome. v135: BRAND-6 the RAC marks from the brand handoff on the pack wrap (brand-marks.js, fetched with the first wrap, not precached), Sand stock, tagline without a comma. v134: SHELL-FLUKE pack wrap (shell-fluke.js precached; label-render.js draws colour, shapes and JetBrains Mono in PDFs). v133: merge of lane fonts-rp (v131 FONT-RP-4/5 label text sized so lines never collide, label PDFs embed Manrope; label-pdf-font.js NOT precached) with lane rac-codes-rp. v132: RAC-CODES-RP-3 QC spec line named by RAC product code (ws-floorb.js, rac-code.js). v131: RAC-CODES-RP-2 rac-code.js (RAC code + grade on floor, produce, QC pickers). v130: RAC-CODES-RP-1 labels in Manrope, RAC codes in JetBrains Mono (label-render.js). v129: FLOOR-FIX-16 in-page typed-weight and pairing questions (ws-floor-ops.js). v128: FLOOR-FIX-16 scale-serial.js (kiosk Web Serial scale), typed weights signed by a second person (ws-floor-ops.js). v126: STOCK2 held readings and stock alerts on the floor, card padding on every plain card (shell.css), focus exit. v124: LEFTOVER-AFTER-FINISH return from Scan a lot (ws-floor.js). v123: PROD-REL5 merge of lane floor-gaps (v122) onto qc-gate v120 + PROD-REL4-1. v122: FLOOR-5 child label layout, Scan a lot wraps at 375, FG zones glyph (ws-floor.js, ws-produce.js, screen-guide.js). v121: FLOOR-1..3 lot split and leftover return with child-lot labels and genealogy, FG zones with colour name and initials, FG rack on the TV board, bin-label sheet logged with REPRINT (ws-floor.js, ws-produce.js, ws-floor-ops.js, shell.js, routes.js, screen-guide.js). v120: SCAN-14 row-button help (screen-guide.js). v119: SCAN-8..13 kiosk one-column at 1024+, Print/Reprint at every flow step, scan-to-pick at receiving and Batch QC, MIXED reprint by scan, multi-field wedge advance (ws-floor.js, ws-floorb.js, ws-floor-ops.js, shell.js, scan-input.js). v118: SCAN-6 label codes keep the sales order's case (label-render.js). v117: SCAN-1..n both codes on every label, the shared scan field with camera scanning (label-render.js, scan-input.js new, ws-floor.js, ws-floorb.js, ws-floor-ops.js, ws-produce.js, index.html). v116: WALK2-RP-23..35 progressive pickers, row-action size, stock-cover and print-queue words, offline freeze, unreachable-server failures, acronyms, en-IN dates (shell.js, shell.css, screen-guide.js, ruh.js, ws-floor*.js, ws-produce.js, ws-setup.js). v115: WALK2-RP-2..20 floor screens, labels, TV board, pairing board, kiosk sizes, lot and run pickers, field touch floor (shell.js, shell.css, ws-floor.js, ws-floorb.js, ws-floor-ops.js, pair.html, pair.js), on top of qc-gate v114. v114: PROD-D lane pf-d ws-floord.js (Stock cover, QC review) precached, and the floor queue's late prediction and planned list (ws-floor.js). v113: PROD-REL2 merge of lane pf-c onto pf-a+pf-b (ws-floor.js, ws-floorb.js, ws-floor-ops.js, label-render.js, pair.html/pair.js all precached). v111 (pf-c): PROD-C-10 success toasts in ws-floor-ops.js. v110 (pf-c): ws-floor-ops.js, label-render.js, weight.js, pair.html/pair.js. v112: PROD-REL merge of lanes pf-a and pf-b (ws-floor.js + ws-floorb.js both precached). v111 (pf-a): PROD-A-7 phone drawer closes on the open screen (shell.js), tolerance window rounds down (weight.js). v111 (pf-b): PROD-B-11 in-page reason sheets, product pickers QC can read, scrolling tables (ws-floorb.js). v110 (pf-b): PROD-B ws-floorb.js + weight.js (receiving audit, payments, QC checkpoints, batch QC, lot recall). v110 (pf-a): PROD-A-7 floor kiosks, Rules, Floor colours (ws-floor.js, weight.js). v109: WALK-RP-21 Go, Move and Add rack submit (ws-produce.js). v108: WALK-RP-20 stage names keep whole words (shell.js). v107: WALK-RP-12..17 line items, QC certificate results, pick list lines, role list, COA spec and /me failures read every page and say a failure (shell.js, ws-produce.js, ws-platform.js, ws-mfg.js). v106: WALK-RP My work says a failed feed, document form pickers read every page, codes no longer break mid-word, and SWEEP2-O6/O7/R1 (one write per press, status words, idempotency key) reach installed consoles (shell.js). v105: SWEEP2 rail drops screens the role cannot read, and SWEEP-FACTORY-8 produce counters (shell.js, ws-produce.js). v104: SWEEP lists read every page, say when capped, and show failures (shell.js, ws-mfg.js, ws-produce.js, ws-formula-setup.js). v103: material issue, CAPA and fill screens, one organizations table. v102: Open Vault only for an ALEMBIC admin. v101: Owner rail (procurement, receiving, test queue), plain wording, Ruh's name, Open Vault. v100: doc-format.js (house print layout for Documents). v99: tutorial.js (Training videos card linking to ALEMBIC Tutorial -> Videos). v98: routes.js + screen-guide.js (readable addresses, plain screen names, help lines). v97: ruh.js (always-on Ruh: badge, panel, urgent pop-up, RuhConfirm). v96: merge ws-setup.js (v95 catalogue lane: Factory setup checklist, Ruh's drafts, one-person approval) + ws-formula-setup.js (v95 vaultsetup lane: Ruh grant, formula shells, product -> formula link). v94: dock.js (compact quick-access dock, distinct section glyphs). v93: ws-produce.js (Produce next, shelves, labels, live produce alerts). v92: merge focus.js (v91 focus) + batch COA/QC spec screens (v91 compliance). v90: UX-H Aria answers via /v1/aria
const SHELL = [
  '/', '/index.html', '/sound.js', '/dock.js', '/ruh.js', '/routes.js', '/screen-guide.js', '/shell.js', '/ws-supply.js', '/ws-mfg.js', '/ws-platform.js', '/ws-produce.js', '/ws-setup.js', '/ws-formula-setup.js', '/ws-product-setup.js', '/weight.js', '/ws-floor.js', '/ws-floorb.js', '/brand-marks.js', '/label-render.js', '/pack-art.js', '/shell-fluke.js', '/rac-code.js', '/scan-input.js', '/scale-serial.js', '/ws-floor-ops.js', '/ws-floord.js', '/pair.html', '/pair.js', '/doc-format.js', '/import-panel.js', '/ws-imports.js',
  '/qrcode.js', '/focus.js', '/select.js', '/select.css', '/kiosk.js', '/kiosk.css', '/manifest.webmanifest', '/ui-contract/aria-panel.js', '/ui-contract/aria-panel.css',
  // UX-D: the RAW welcome and the logo. FAVICON-FLUKE: the icon family (tools/brand/favicon-fluke.py).
  '/rac-preload.js', '/logo/brand.css',
  // RP-NEW-UI: RAC OS's new UI (new-ui/VENDORED.json).
  '/new-ui/tokens.css', '/new-ui/motion.css', '/new-ui/rp-new-ui.css',
  '/logo/raw-logo-abyss.svg', '/logo/raw-logo-white.svg',
  '/favicon.ico', '/favicon-16.png', '/favicon-32.png', '/favicon-48.png', '/apple-touch-icon.png',
  '/icon-192.png', '/icon-512.png', '/icon-maskable-192.png', '/icon-maskable-512.png',
  // ALEMBIC visual contract (ui-contract/) — vendored tokens/fonts/shell CSS. Bumped past the old
  // /fonts/*.woff2 (Urbanist) precache entries, which index.html no longer references.
  '/ui-contract/rac-console.css', '/ui-contract/alembic-tokens.css', '/ui-contract/shell.css',
  '/ui-contract/fonts/type.css', '/ui-contract/fonts/manrope-latin.woff2', '/ui-contract/fonts/manrope-latin-ext.woff2', '/ui-contract/fonts/jetbrains-mono-latin.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      // Best-effort per URL so one failing cross-origin (CDN) fetch doesn't abort the whole install.
      Promise.all(SHELL.map((u) => c.add(u).catch(() => null))),
    ).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

/** Backend and tunnel paths: network-only, never cached, never answered from cache, whatever the
 *  method. /rpc and /crypto/ are the encrypted tunnel every console call travels through; /main/ is
 *  the Vault host's channel to the main API (not served here today, excluded all the same). */
function isNetworkOnly(url) {
  const p = url.pathname;
  return url.origin !== self.location.origin && url.hostname !== 'unpkg.com'
    || url.port === '3000'
    || p === '/rpc' || p.startsWith('/rpc/') || p.startsWith('/main/') || p === '/main'
    || p.startsWith('/crypto/') || p.startsWith('/v1/') || p.startsWith('/auth/') || p === '/health'
    || p === '/console-config.js';
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // API (backend) and tunnel — never cache; let it fail offline (the app handles it).
  if (isNetworkOnly(url)) return; // default network handling
  if (req.method !== 'GET') return;

  // Navigations → NETWORK-FIRST so a fresh deploy is picked up on the next reload; fall back to
  // the cached shell only when offline. (Was cache-first, which stranded users on an old shell
  // until the SW quietly updated — the recurring "I don't see the new module" problem.)
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html')),
    );
    return;
  }

  // shell.js + ws-*.js — NETWORK-FIRST (it IS the application; must be fresh), cache fallback offline.
  if (url.origin === self.location.origin && /^\/(shell|ws-supply|ws-mfg|ws-platform)\.js$/.test(url.pathname)) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req)),
    );
    return;
  }

  // CDN (unpkg) — cache-first so the app renders offline.
  if (url.hostname === 'unpkg.com') {
    e.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
        return res;
      }).catch(() => cached)),
    );
    return;
  }

  // Other same-origin GETs → stale-while-revalidate.
  if (url.origin === self.location.origin) {
    e.respondWith(
      caches.match(req).then((cached) => {
        const net = fetch(req).then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }).catch(() => cached);
        return cached || net;
      }),
    );
  }
});
