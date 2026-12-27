/* RAW AROMA: the floor kiosk step (web/kiosk.js), FLOOR-KIOSK, 27 Dec 2026.
 *
 * The owner: "Console of these guys working in factory should be like a kiosk mode as they are labours in
 * India ... simple in words and super step wise ... doll house based visual interaction. Color code and
 * code of ingredient to pick with rack number." And: "big colour-coded picking buttons, matching the color
 * code of ingredients to pick, always one at a time".
 *
 * This file is the shell a station screen draws ONE step in (ws-floor.js owns the steps and every call):
 *   frame()      the picture of the works with the room lit, where they are (2 of 6, dots), one short
 *                sentence, one big thing, Back and Help, the language button and the speaker.
 *   colourBtn()  the big button in the ingredient's own colour: colour name and its letters (colour is
 *                never the only signal), the floor code, the rack. Ink is chosen by contrast; a pale
 *                colour gets a border; no colour on file is a plain "No colour" button, never a made-up one.
 *   good() bad() a big green tick that moves on by itself; a big red panel, scanned against needed, that
 *                does not move on.
 *   house        the shop's own 3D works (web/dollhouse, see VENDORED.json), reused. The still picture is
 *                on screen at once with the room lit; the 3D is asked for only after the step is usable,
 *                only where the tablet can draw it, and a failure leaves the still. It never takes a tap.
 *
 * Words: English and simple spoken Hindi, written by hand, kept short. The choice stays on the tablet
 * (localStorage ra.kiosk.lang). What the SERVER says (a refusal, a reason rule) is shown as it comes: the
 * server's rules and words are not changed here. Never a material's real name, never a formula quantity:
 * floor codes hide the formula from the floor on purpose.
 *
 * UMD: the page (window.RaKiosk) and the unit tests (node:vm) load this one file; the DOM half needs a page.
 */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RaKiosk = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (root) {
  'use strict';

  /* ── words ─────────────────────────────────────────────────────────────────────────────
   * Each sentence is the whole step: about six words at most. {x} is filled by the screen. */
  var WORDS = {
    en: {
      back: 'Back', help: 'Help', next: 'Next', done: 'Done', start: 'Start', again: 'Try again', ok: 'OK', close: 'Close',
      of: '{a} of {b}', lang: 'हिंदी', speak: 'Read aloud', callSup: 'Call the supervisor.',
      rack: 'Rack', code: 'Code', colour: 'Colour', noColour: 'No colour', noRack: 'No rack on file', lot: 'Lot',
      wrong: 'Wrong', scanned: 'You scanned', needed: 'Needed', good: 'Good',
      room_pick: 'Pick', room_verify: 'Verify', room_mix: 'Mix', room_blend: 'Blend', room_qc: 'QC rack', room_pack: 'Pack', room_ship: 'Dispatch',
      pickGo: 'Go to this rack', pickRack: 'Scan the rack', pickBottle: 'Scan the bottle', pickWhy: 'Why this other lot?', pickTote: 'Scan the tote',
      pickToteSub: 'All picked. Put all in the tote.', pickNoLot: 'No lot is ready', pickTap: 'Tap when you are there', pickFinish: 'Finish', picked: 'Picked',
      pickOther: 'I am taking another lot', wrongRack: 'Wrong rack', item: 'Item {a} of {b}',
      hPickGo: 'Walk to the rack with this number. Match the colour and the code. Then tap the big button.',
      hPickRack: 'Point the scanner at the label on the rack. No scanner? Tap Camera, or type the rack number.',
      hPickBottle: 'Point the scanner at the label on the bottle. Take only the bottle from this rack.',
      hPickTote: 'Put every bottle in one tote. Scan the label on the tote.',
      verifyWeigh: 'Put it on the scale', readScale: 'Read the scale', saveWeight: 'Save weight', weight: 'Weight', verifyDone: 'All weighed. Finish.', verifyFinish: 'Finish',
      leftover: 'Leftover back to stock', hVerify: 'Put only this item on the scale. Tap Read the scale. Then tap Save weight.',
      mixDo: 'Do this step', mixDone: 'All steps done', mixFinish: 'Weigh the batch', showName: 'Show the name', hMix: 'Do what the step says. Then tap Done.', step: 'Step {a} of {b}',
      scanPrev: 'Scan the label', hPrev: 'Scan the label on the tote that came to you.',
      blendBatch: 'Scan the batch label', blendMachine: 'Scan the machine', blendClean: 'Is the machine clean?', blendTime: 'How much time?',
      minutes: 'minutes', min: 'min', whyTyped: 'Why was it not scanned?', yesClean: 'Yes, it is clean', notYet: 'Not yet',
      turnTo: 'Turn the machine to', high: 'High speed', slower: 'Slower', stop: 'Stop', stopNow: 'Stop the machine',
      endBlend: 'End blend', endEarly: 'End early', left: '{n} min left', noTime: 'No set time', another: 'Another batch', running: 'Running', waiting: 'Waiting',
      blendNone: 'Nothing is waiting', hBlendBatch: 'Scan the label on the mixed batch.', hBlendMachine: 'Scan the label on the blending machine.',
      hBlendTime: 'Choose the minutes. Tap plus or minus to change. Then tap Start.', hBlendRun: 'Turn the machine to the speed on the screen. The screen tells you when to slow it and when to stop.',
      lineStop: 'LINE STOPPED', lineNeeds: 'The line needs', stoppedBy: 'Stopped by', putBack: 'Put it back. Call the supervisor.',
      rackPut: 'Put the batch on the rack', scanBatch: 'Scan the batch', scanRack: 'Scan the rack',
      srcTyped: 'typed', srcScale: 'from scale · stable', srcWait: 'typed · waiting for a verifier or supervisor to sign it (Floor devices, Typed weights)',
      askSign: 'Ask a verifier or supervisor who did not type it to sign this weight. Then tap Save weight again.',
      noScale: 'No stable reading from the scale in the last minute.', typeNumber: 'Type the weight as a number, like 125.5.',
      labelOk: 'Label checked', more: 'More', reprint: 'Reprint', weighed: 'Weighed', open: 'Open', later: 'Later', heldSup: 'held for a supervisor',
      scanFirst: 'Before you start, scan the label', nothing: 'Nothing is waiting here', scanTote: 'Scan the tote', openJob: 'Open', startJob: 'Start',
      choose: 'Choose a job', hChoose: 'Tap Start on the first job in the list.', hChooseTote: 'Scan the label on the tote. Or tap the job in the list.'
    },
    hi: {
      back: 'पीछे', help: 'मदद', next: 'आगे', done: 'हो गया', start: 'शुरू करो', again: 'फिर से करो', ok: 'ठीक है', close: 'बंद करो',
      of: '{b} में से {a}', lang: 'English', speak: 'बोलकर सुनाओ', callSup: 'सुपरवाइज़र को बुलाओ।',
      rack: 'रैक', code: 'कोड', colour: 'रंग', noColour: 'रंग नहीं', noRack: 'रैक दर्ज नहीं', lot: 'लॉट',
      wrong: 'गलत', scanned: 'आपने स्कैन किया', needed: 'चाहिए', good: 'सही',
      room_pick: 'पिक', room_verify: 'तौल', room_mix: 'मिक्स', room_blend: 'ब्लेंड', room_qc: 'क्यूसी रैक', room_pack: 'पैक', room_ship: 'डिस्पैच',
      pickGo: 'इस रैक पर जाओ', pickRack: 'रैक स्कैन करो', pickBottle: 'बोतल स्कैन करो', pickWhy: 'दूसरा लॉट क्यों?', pickTote: 'टोट स्कैन करो',
      pickToteSub: 'सब ले लिया। सब टोट में रखो।', pickNoLot: 'लॉट तैयार नहीं है', pickTap: 'पहुँचकर यहाँ दबाओ', pickFinish: 'पूरा करो', picked: 'ले लिया',
      pickOther: 'मैं दूसरा लॉट ले रहा हूँ', wrongRack: 'गलत रैक', item: 'सामान {b} में से {a}',
      hPickGo: 'इस नंबर की रैक पर जाओ। रंग और कोड मिलाओ। फिर बड़ा बटन दबाओ।',
      hPickRack: 'स्कैनर रैक के लेबल पर रखो। स्कैनर नहीं है? कैमरा दबाओ, या रैक का नंबर लिखो।',
      hPickBottle: 'स्कैनर बोतल के लेबल पर रखो। इसी रैक की बोतल लो।',
      hPickTote: 'सारी बोतलें एक टोट में रखो। टोट का लेबल स्कैन करो।',
      verifyWeigh: 'इसे तराज़ू पर रखो', readScale: 'वज़न पढ़ो', saveWeight: 'वज़न सेव करो', weight: 'वज़न', verifyDone: 'सब तौल लिया। पूरा करो।', verifyFinish: 'पूरा करो',
      leftover: 'बचा हुआ माल वापस रखो', hVerify: 'सिर्फ़ यही सामान तराज़ू पर रखो। वज़न पढ़ो दबाओ। फिर वज़न सेव करो दबाओ।',
      mixDo: 'यह काम करो', mixDone: 'सब काम हो गए', mixFinish: 'बैच तौलो', showName: 'नाम दिखाओ', hMix: 'जो लिखा है वह करो। फिर हो गया दबाओ।', step: 'काम {b} में से {a}',
      scanPrev: 'लेबल स्कैन करो', hPrev: 'जो टोट आपके पास आया, उसका लेबल स्कैन करो।',
      blendBatch: 'बैच का लेबल स्कैन करो', blendMachine: 'मशीन स्कैन करो', blendClean: 'मशीन साफ़ है?', blendTime: 'कितना समय?',
      minutes: 'मिनट', min: 'मिनट', whyTyped: 'स्कैन क्यों नहीं हुआ?', yesClean: 'हाँ, साफ़ है', notYet: 'अभी नहीं',
      turnTo: 'मशीन को इस पर करो', high: 'तेज़ स्पीड', slower: 'धीमा करो', stop: 'बंद करो', stopNow: 'मशीन बंद करो',
      endBlend: 'ब्लेंड पूरा करो', endEarly: 'पहले बंद करो', left: '{n} मिनट बाकी', noTime: 'समय तय नहीं', another: 'दूसरा बैच', running: 'चल रहा है', waiting: 'इंतज़ार में',
      blendNone: 'कुछ बाकी नहीं है', hBlendBatch: 'मिक्स हुए बैच का लेबल स्कैन करो।', hBlendMachine: 'ब्लेंडिंग मशीन का लेबल स्कैन करो।',
      hBlendTime: 'मिनट चुनो। बदलने के लिए प्लस या माइनस दबाओ। फिर शुरू करो दबाओ।', hBlendRun: 'मशीन को स्क्रीन वाली स्पीड पर करो। कब धीमा करना है और कब बंद करना है, स्क्रीन बताएगी।',
      lineStop: 'लाइन रुकी है', lineNeeds: 'लाइन को चाहिए', stoppedBy: 'किसने रोका', putBack: 'इसे वापस रखो। सुपरवाइज़र को बुलाओ।',
      rackPut: 'बैच को रैक पर रखो', scanBatch: 'बैच स्कैन करो', scanRack: 'रैक स्कैन करो',
      srcTyped: 'हाथ से लिखा', srcScale: 'तराज़ू से · स्थिर', srcWait: 'हाथ से लिखा · सुपरवाइज़र के साइन का इंतज़ार',
      askSign: 'जिसने नहीं लिखा, उस सुपरवाइज़र से इस वज़न पर साइन कराओ। फिर वज़न सेव करो दबाओ।',
      noScale: 'पिछले एक मिनट में तराज़ू से स्थिर वज़न नहीं मिला।', typeNumber: 'वज़न नंबर में लिखो, जैसे 125.5।',
      labelOk: 'लेबल सही है', more: 'और', reprint: 'फिर से छापो', weighed: 'तौल लिया', open: 'बाकी', later: 'बाद में', heldSup: 'सुपरवाइज़र के लिए रोका गया',
      scanFirst: 'शुरू करने से पहले लेबल स्कैन करो', nothing: 'यहाँ कुछ बाकी नहीं है', scanTote: 'टोट स्कैन करो', openJob: 'खोलो', startJob: 'शुरू करो',
      choose: 'काम चुनो', hChoose: 'सूची के पहले काम पर शुरू करो दबाओ।', hChooseTote: 'टोट का लेबल स्कैन करो। या सूची में काम दबाओ।'
    }
  };
  /* The colour's name stays as it is printed on the label (English, with its letters): that is what the
   * worker matches by eye. In Hindi the common names are said in Hindi BESIDE it, never instead of it. */
  var COLOUR_HI = { red: 'लाल', blue: 'नीला', green: 'हरा', yellow: 'पीला', orange: 'नारंगी', purple: 'बैंगनी', violet: 'बैंगनी', pink: 'गुलाबी', brown: 'भूरा',
    black: 'काला', white: 'सफ़ेद', grey: 'स्लेटी', gray: 'स्लेटी', gold: 'सुनहरा', silver: 'चाँदी', amber: 'अंबर', teal: 'टील', cyan: 'आसमानी', maroon: 'मरून', navy: 'गहरा नीला', cream: 'क्रीम' };

  var LANG_KEY = 'ra.kiosk.lang';
  var lang = 'en';
  function readLang() { try { var v = root.localStorage && root.localStorage.getItem(LANG_KEY); if (v === 'hi' || v === 'en') lang = v; } catch (e) { /* storage off */ } return lang; }
  function setLang(l) { lang = l === 'hi' ? 'hi' : 'en'; try { root.localStorage.setItem(LANG_KEY, lang); } catch (e) { /* storage off */ } return lang; }
  function t(key, vars) {
    var s = (WORDS[lang] && WORDS[lang][key]); if (s == null) s = WORDS.en[key]; if (s == null) s = key;
    return String(s).replace(/\{(\w+)\}/g, function (m, k) { return vars && vars[k] != null ? String(vars[k]) : ''; });
  }
  function colourWord(name) {
    var n = String(name || '').trim(); if (!n) return '';
    var hi = lang === 'hi' ? COLOUR_HI[n.toLowerCase()] : null;
    return hi ? hi + ' · ' + n : n;
  }

  /* ── colour: readable ink on any ground ───────────────────────────────────────────────
   * WCAG relative luminance; the ink (near-black or white) with the larger contrast wins. A ground close
   * to white gets a border so the button has an edge on a white page. Not a hex colour: no colour. */
  function parseHex(hex) {
    var m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim()); if (!m) return null;
    var h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function luminance(rgb) {
    var c = rgb.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  var INK = '#0B0B0D';
  function inkOn(hex) {
    var rgb = parseHex(hex); if (!rgb) return null;
    var L = luminance(rgb), onDark = (1.05) / (L + 0.05), onLight = (L + 0.05) / (luminance([11, 11, 13]) + 0.05);
    return { bg: '#' + rgb.map(function (v) { return (v < 16 ? '0' : '') + v.toString(16); }).join('').toUpperCase(),
      ink: onLight >= onDark ? INK : '#FFFFFF', contrast: Math.max(onLight, onDark), pale: L > 0.8, dark: L < 0.04 };
  }

  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  /** The big colour button's HTML. line: { colourName, colourHex, initial, floorCode }. rack: our record, or null. */
  function colourBtn(line, rack, o) {
    o = o || {};
    var c = line && line.colourName ? inkOn(line.colourHex) : null;
    var name = c ? colourWord(line.colourName) : t('noColour');
    var cls = 'kx-col' + (o.small ? ' sm' : '') + (c ? (c.pale ? ' pale' : c.dark ? ' dark' : '') : ' none');
    var style = c ? ' style="background:' + c.bg + ';color:' + c.ink + '"' : '';
    return '<button type="button" id="' + esc(o.id || 'kx-col') + '" class="' + cls + '"' + style + ' data-colour="' + esc(c ? line.colourName : '') + '" data-ink="' + esc(c ? c.ink : '') + '">' +
      '<span class="kx-cn">' + esc(name) + (c && line.initial ? '<small>' + esc(line.initial) + '</small>' : '') + '</span>' +
      '<span class="kx-cc">' + esc((line && line.floorCode) || '') + '</span>' +
      (o.rack === false ? '' : rack ? '<span class="kx-cr"><small>' + esc(t('rack')) + '</small><b>' + esc(rack) + '</b></span>' : '<span class="kx-cr norack"><small>' + esc(t('noRack')) + '</small></span>') +
      (o.line ? '<span class="kx-cl">' + esc(o.line) + '</span>' : '') + '</button>';
  }

  var api = { WORDS: WORDS, t: t, lang: function () { return lang; }, setLang: setLang, readLang: readLang, inkOn: inkOn, colourBtn: colourBtn, colourWord: colourWord, esc: esc };
  if (typeof document === 'undefined') return api;
  readLang();

  /* ── the works: which room, where it is in the still picture ─────────────────────────────
   * The still is the shop's own (web/dollhouse/works.webp, 2172 x 830). Each box is that room's opening,
   * as fractions of the picture. `at` is the room's number in the 3D scene (works.js PLAN, from 0). */
  var STILL = { src: '/dollhouse/works.webp', w: 2172, h: 830 };
  var ROOMS = {
    pick:   { at: 2,  box: [0.224, 0.195, 0.353, 0.478] },
    verify: { at: 3,  box: [0.353, 0.195, 0.488, 0.486] },
    mix:    { at: 4,  box: [0.488, 0.195, 0.631, 0.494] },
    blend:  { at: 5,  box: [0.631, 0.195, 0.783, 0.502] },
    qc:     { at: 6,  box: [0.783, 0.195, 0.942, 0.512] },
    pack:   { at: 9,  box: [0.488, 0.520, 0.631, 0.800] },
    ship:   { at: 10, box: [0.353, 0.510, 0.488, 0.785] }
  };
  var NAMES = ['Receive', 'Test', 'Pick', 'Verify', 'Compound', 'Blend', 'QC 1', 'Macerate', 'QC 2', 'Pack', 'Ship'];
  var TEX_NAMES = ['band', 'beaker', 'book', 'book_in', 'butter', 'carton_b', 'carton_f_A', 'carton_f_C', 'carton_f_R', 'carton_l', 'carton_r', 'carton_top', 'folio_cover', 'folio_in', 'folio_pk',
    'label_A', 'label_C', 'label_R', 'p_batch', 'p_hand', 'p_story', 'p_trade', 'ship_b', 'ship_f', 'ship_l', 'ship_r', 'ship_top', 'sign', 'strip'];

  /** Place the still so the room is in the middle, as large as fits, and ring it. Pure layout: no network. */
  function placeStill(wrap, room) {
    var img = wrap.querySelector('img'), ring = wrap.querySelector('.kx-ring'), R = ROOMS[room];
    var W = wrap.clientWidth, H = wrap.clientHeight; if (!img || !W || !H) return;
    if (!R) { // no room: the whole works
      var s0 = Math.min(W / STILL.w, H / (STILL.h * 0.72));
      img.style.width = STILL.w * s0 + 'px'; img.style.left = (W - STILL.w * s0) / 2 + 'px'; img.style.top = (H - STILL.h * s0) / 2 + 'px';
      if (ring) ring.style.display = 'none';
      return;
    }
    var b = R.box, rw = (b[2] - b[0]) * STILL.w, rh = (b[3] - b[1]) * STILL.h;
    // the room fills about 86% of the height; never so large that it is wider than 62% of the frame
    var s = Math.min(H * 0.86 / rh, W * 0.62 / rw), cx = (b[0] + b[2]) / 2 * STILL.w * s, cy = (b[1] + b[3]) / 2 * STILL.h * s;
    var left = Math.min(0, Math.max(W - STILL.w * s, W / 2 - cx)), top = H / 2 - cy;
    img.style.width = STILL.w * s + 'px'; img.style.left = left + 'px'; img.style.top = top + 'px';
    if (ring) { ring.style.display = ''; ring.style.left = left + b[0] * STILL.w * s + 'px'; ring.style.top = top + b[1] * STILL.h * s + 'px'; ring.style.width = rw * s - 8 + 'px'; ring.style.height = rh * s - 8 + 'px'; }
  }

  /* ── the 3D works, asked for late and kept for the session ───────────────────────────────
   * One scene, one canvas, moved from step to step (a WebGL context per step would be lost on a tablet
   * within minutes). Loaded only when: the tablet says it can draw (WebGL 2 without a software fallback),
   * it is not on a data saver, it has not failed before on this tablet, and the step has been on screen
   * for a moment. Everything here may fail; the still picture is already there. */
  var scene = null, sceneHost = null, sceneState = 'idle', sceneRoom = null, OFF_KEY = 'ra.kiosk.3d';
  function can3D() {
    try {
      if (root.localStorage && root.localStorage.getItem(OFF_KEY) === 'off') return false;
      var nc = root.navigator && root.navigator.connection; if (nc && nc.saveData) return false;
      if (root.navigator && root.navigator.deviceMemory && root.navigator.deviceMemory < 4) return false;
      /* a phone: the picture is a strip a thumb high, and the still says as much as a moving scene would */
      if (root.innerWidth < 700) return false;
      var g = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true }); if (!g) return false;
      var x = g.getExtension('WEBGL_lose_context'); if (x) x.loseContext();
      return true;
    } catch (e) { return false; }
  }
  function loadScript(src) {
    return new Promise(function (ok, no) { var s = document.createElement('script'); s.src = src; s.async = true; s.onload = ok; s.onerror = function () { no(new Error('not loaded')); }; document.head.appendChild(s); });
  }
  function adopt(wrap, room) {
    if (!sceneHost || !wrap || !document.body.contains(wrap)) return;
    wrap.appendChild(sceneHost);
    var R = ROOMS[room];
    try { if (R) scene.go(R.at, true); else scene.go(0, false); sceneRoom = room; sceneHost.classList.add('on'); } catch (e) { sceneHost.classList.remove('on'); }
  }
  function want3D(wrap, room) {
    if (sceneState === 'ready') { adopt(wrap, room); return; }
    if (sceneState !== 'idle') return;
    sceneState = 'asked';
    var go = function () {
      if (!can3D()) { sceneState = 'off'; return; }
      loadScript('/dollhouse/lab.min.js').then(function () {
        if (typeof root.RAWWorks !== 'function') throw new Error('no scene');
        var tex = {}; TEX_NAMES.forEach(function (n) { tex[n] = '/dollhouse/tx/' + n + '.webp'; }); tex.label_S = tex.label_R;
        sceneHost = document.createElement('div'); sceneHost.className = 'kx-3d'; sceneHost.setAttribute('aria-hidden', 'true');
        var live = document.querySelector('.kx-house'); if (!live) { sceneState = 'idle'; sceneHost = null; return; }
        live.appendChild(sceneHost);
        var still = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
        scene = root.RAWWorks(sceneHost, { tex: tex, names: NAMES, at: (ROOMS[live.getAttribute('data-room')] || { at: 0 }).at, reduced: still, small: root.innerWidth < 860, tall: false,
          onReady: function () { sceneState = 'ready'; var w = document.querySelector('.kx-house'); if (w) adopt(w, w.getAttribute('data-room')); },
          onLost: function () { sceneState = 'off'; scene = null; if (sceneHost) sceneHost.remove(); sceneHost = null; } });
      }).catch(function () { sceneState = 'off'; });
    };
    /* Only in a quiet moment. Starting the scene compiles its shaders, which holds the page for a few hundred
     * milliseconds on a tablet: during a scan that would lose keys from a scanner. So it waits until nobody has
     * touched the screen or sent a key for QUIET_MS (the worker is walking to the rack, or the blender is
     * turning), and checks again each second. The still picture is on screen all the while. */
    var wait = setInterval(function () {
      if (Date.now() - lastInput < QUIET_MS) return;
      clearInterval(wait); go();
    }, 1000);
  }
  var QUIET_MS = 3500, lastInput = Date.now();
  ['keydown', 'pointerdown', 'input'].forEach(function (ev) { document.addEventListener(ev, function () { lastInput = Date.now(); }, true); });

  function houseHtml(room, rack) {
    return '<div class="kx-house" data-room="' + esc(room || '') + '" role="img" aria-label="' + esc(room ? t('room_' + room) : '') + '">' +
      '<img src="' + STILL.src + '" alt="" decoding="async" draggable="false"><div class="kx-ring"></div>' +
      (room ? '<div class="kx-room">' + esc(t('room_' + room)) + '</div>' : '') +
      (rack ? '<div class="kx-rack" id="kx-rack"><small>' + esc(t('rack')) + '</small><b>' + esc(rack) + '</b></div>' : '') + '</div>';
  }

  /* ── speech: the browser's own voice, when it has one ──────────────────────────────────── */
  function speak(text) {
    try {
      var sy = root.speechSynthesis; if (!sy || !root.SpeechSynthesisUtterance) return false;
      sy.cancel();
      var u = new root.SpeechSynthesisUtterance(String(text)); u.lang = lang === 'hi' ? 'hi-IN' : 'en-IN'; u.rate = 0.9;
      sy.speak(u); return true;
    } catch (e) { return false; }
  }
  function canSpeak() { return !!(root.speechSynthesis && root.SpeechSynthesisUtterance); }

  var ICON = {
    back: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
    speak: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3l4.5-3.6v12.2L7 14.5H4zM15.6 9a4.2 4.2 0 0 1 0 6M18.2 6.6a7.6 7.6 0 0 1 0 10.8"/></svg>',
    tick: '<svg viewBox="0 0 120 120" fill="none" stroke="#fff" stroke-width="14" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M24 64l26 26 48-56"/></svg>',
    cross: '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>'
  };

  /**
   * Draw one step in V. o:
   *   room      'pick' | 'verify' | 'mix' | 'blend' | 'qc' | 'pack' | 'ship'   (the room lit in the picture)
   *   rack      our record's rack / bin label, shown large on the picture; null shows none
   *   count     "Item 2 of 6" (already worded)       dots: { n, at }  small steps inside this item
   *   say       the sentence (already worded)        sub: a second, smaller line (optional)
   *   body      HTML of the one big thing            help: the help words for this step
   *   back      function, or null for no Back        redraw: function called after the language changes
   * Returns the .kx element. The frame keeps #fl-err out of it: each screen owns its own alert line.
   */
  function frame(V, o) {
    var dots = '';
    if (o.dots && o.dots.n > 1) { for (var i = 0; i < o.dots.n; i++) dots += '<i class="' + (i < o.dots.at ? 'done' : i === o.dots.at ? 'on' : '') + '"></i>'; dots = '<div class="kx-dots" aria-hidden="true">' + dots + '</div>'; }
    V.innerHTML = '<div class="kx" lang="' + lang + '" data-kx-lang="' + lang + '">' +
      '<div class="kx-bar">' +
        (o.back ? '<button type="button" class="kx-b" id="kx-back" aria-label="' + esc(t('back')) + '">' + ICON.back + '<span>' + esc(t('back')) + '</span></button>' : '') +
        '<div class="kx-at">' + (o.count ? '<div class="kx-count" id="kx-count">' + esc(o.count) + '</div>' : '') + dots + '</div>' +
        '<button type="button" class="kx-b" id="kx-lang" lang="' + (lang === 'hi' ? 'en' : 'hi') + '">' + esc(t('lang')) + '</button>' +
        (canSpeak() ? '<button type="button" class="kx-b" id="kx-speak" aria-label="' + esc(t('speak')) + '">' + ICON.speak + '</button>' : '') +
        '<button type="button" class="kx-b" id="kx-help" aria-expanded="false">' + esc(t('help')) + '</button>' +
      '</div>' +
      (o.picture === false ? '' : houseHtml(o.room, o.rack)) +
      '<h2 class="kx-say" id="kx-say">' + esc(o.say || '') + '</h2>' +
      (o.sub ? '<div class="kx-sub" id="kx-sub">' + esc(o.sub) + '</div>' : '') +
      '<div class="kx-help" id="kx-helptext" hidden>' + esc(o.help || '') + ' ' + esc(t('callSup')) + '</div>' +
      '<div class="kx-main">' + (o.body || '') + '</div></div>';
    var el = V.firstChild, house = el.querySelector('.kx-house');
    // The scan fields are made scan fields now, not a moment later: scan-input.js wraps each one (the camera
    // button), and a field moved in the page after it was focused loses the focus the step just gave it.
    if (root.RaScan && root.RaScan.enhanceAll) root.RaScan.enhanceAll(el);
    if (house) {
      var lay = function () { placeStill(house, o.room); };
      lay(); house.querySelector('img').addEventListener('load', lay);
      if (root.ResizeObserver) { var ro = new root.ResizeObserver(function () { if (!document.body.contains(house)) { ro.disconnect(); return; } lay(); }); ro.observe(house); }
      want3D(house, o.room);
    }
    var bk = el.querySelector('#kx-back'); if (bk) bk.onclick = function () { o.back(); };
    el.querySelector('#kx-lang').onclick = function () { setLang(lang === 'hi' ? 'en' : 'hi'); if (o.redraw) o.redraw(); };
    var sp = el.querySelector('#kx-speak'); if (sp) sp.onclick = function () { speak((o.say || '') + '. ' + (o.sub || '') + ' ' + (o.spoken || '')); };
    var hp = el.querySelector('#kx-help'), ht = el.querySelector('#kx-helptext');
    hp.onclick = function () { var open = ht.hidden; ht.hidden = !open; hp.setAttribute('aria-expanded', open ? 'true' : 'false'); hp.setAttribute('aria-pressed', open ? 'true' : 'false'); if (open) speak(ht.textContent); };
    return el;
  }

  /** A good scan: a big green tick and the success sound, then it moves on by itself. */
  function good(V, then, word) {
    var el = V.querySelector('.kx');
    if (root.RaSound) root.RaSound.play('success');
    if (!el) { then(); return; }
    var f = document.createElement('div');
    f.className = 'kx-flash'; f.id = 'kx-good'; f.setAttribute('role', 'status');
    f.innerHTML = ICON.tick + '<b>' + esc(word || t('good')) + '</b>';
    el.appendChild(f);
    setTimeout(then, 750);
  }

  /** The same tick, but over a step that is already on screen: it never holds a tap or a key. */
  function flash(V, word) {
    var el = V.querySelector('.kx');
    if (root.RaSound) root.RaSound.play('success');
    if (!el) return;
    var f = document.createElement('div');
    f.className = 'kx-flash thin'; f.id = 'kx-good'; f.setAttribute('role', 'status');
    f.innerHTML = ICON.tick + '<b>' + esc(word || t('good')) + '</b>';
    el.appendChild(f);
    setTimeout(function () { f.remove(); }, 750);
  }
  function side(cls, head, x) {
    x = x || {};
    var c = x.colourName ? inkOn(x.colourHex) : null;
    return '<div class="' + cls + '"><small>' + esc(head) + '</small>' +
      (x.rack != null ? '<small>' + esc(t('rack')) + '</small><b>' + esc(x.rack || t('noRack')) + '</b>' : '') +
      (x.code != null ? '<small style="margin-top:8px">' + esc(t('code')) + '</small><b>' + esc(x.code || '') + '</b>' : '') +
      (x.colourName !== undefined ? '<span class="kx-chip">' + (c ? '<i style="background:' + c.bg + '"></i>' : '') + esc(x.colourName ? colourWord(x.colourName) + (x.initial ? ' (' + x.initial + ')' : '') : t('noColour')) + '</span>' : '') + '</div>';
  }
  /**
   * A wrong scan: big and red, what was scanned beside what is needed, and it stays until a person presses.
   * o: { title, msg (the server's own words, if any), got: {rack, code, colourName, colourHex, initial}, need: {...}, buttons: html }
   */
  function badHtml(o) {
    return '<div class="kx-bad" id="kx-bad" role="alert"><h3>' + ICON.cross + '<span>' + esc(o.title || t('wrong')) + '</span></h3>' +
      (o.got || o.need ? '<div class="kx-vs">' + side('got', t('scanned'), o.got) + side('need', t('needed'), o.need) + '</div>' : '') +
      (o.msg ? '<div class="kx-err" style="display:block">' + esc(o.msg) + '</div>' : '') +
      (o.buttons || '') + '</div>';
  }
  function badSound() { if (root.RaSound) root.RaSound.play('alert'); }

  api.frame = frame; api.good = good; api.flash = flash; api.badHtml = badHtml; api.badSound = badSound; api.speak = speak; api.houseHtml = houseHtml; api.placeStill = placeStill;
  api.ROOMS = ROOMS; api.sceneState = function () { return sceneState; };
  return api;
});
