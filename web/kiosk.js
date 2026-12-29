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
      leftover: 'Leftover back to stock', hVerify: 'Put only this item on the scale. Tap Read the scale. Then tap Save weight. If you type the weight, a verifier or supervisor who did not type it signs it on Floor devices, under Typed weights.',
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
      srcTyped: 'typed', srcScale: 'from scale · stable', srcWait: 'typed · waiting for a verifier or supervisor to sign it',
      askSign: 'Ask a verifier or supervisor who did not type it to sign this weight. Then tap Save weight again.',
      noScale: 'No stable reading from the scale in the last minute.', typeNumber: 'Type the weight as a number, like 125.5.',
      labelOk: 'Label checked', inMachine: 'In {x}', illustration: 'Illustration', more: 'More', reprint: 'Reprint', weighed: 'Weighed', open: 'Open', later: 'Later', heldSup: 'held for a supervisor',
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
      leftover: 'बचा हुआ माल वापस रखो', hVerify: 'सिर्फ़ यही सामान तराज़ू पर रखो। वज़न पढ़ो दबाओ। फिर वज़न सेव करो दबाओ। हाथ से लिखा वज़न दूसरा आदमी साइन करेगा: Floor devices में, Typed weights के नीचे।',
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
      labelOk: 'लेबल सही है', inMachine: '{x} में', illustration: 'बनाया हुआ चित्र', more: 'और', reprint: 'फिर से छापो', weighed: 'तौल लिया', open: 'बाकी', later: 'बाद में', heldSup: 'सुपरवाइज़र के लिए रोका गया',
      scanFirst: 'शुरू करने से पहले लेबल स्कैन करो', nothing: 'यहाँ कुछ बाकी नहीं है', scanTote: 'टोट स्कैन करो', openJob: 'खोलो', startJob: 'शुरू करो',
      choose: 'काम चुनो', hChoose: 'सूची के पहले काम पर शुरू करो दबाओ।', hChooseTote: 'टोट का लेबल स्कैन करो। या सूची में काम दबाओ।'
    }
  };
  /* Round 2: the kiosk's own menu, Verify's weight in words, QC rack, Packing, Dispatch, the stopped line.
   * A key that starts with h and a capital is help text (longer); every other one is a step sentence. */
  var MORE_WORDS = {
    en: {
      exit: 'Exit', need: 'Need', onScale: 'On the scale', tooMuch: 'Too much', tooLittle: 'Too little', pickHere: 'I am at the rack', weigh: 'Weigh', blending: 'Blending',
      menu: 'Menu', signOut: 'Sign out', fullConsole: 'Full console', kioskView: 'Kiosk view', screens: 'Other screens',
      weighX: 'Weigh {w}', okRange: 'OK from {a} to {b}',
      cNew: 'New', cDelayed: 'Delayed {n}d', cWaiting: 'Waiting', cHeld: 'Held', cStopped: 'Line stopped', cDone: 'Done', cLater: 'Later', cOpen: 'Open',
      cFree: 'Free', cOut: 'Out of use', cHolding: 'Holding {x}', tote: 'tote', job: 'Job', line: 'line', takesUpTo: 'takes up to {x}',
      scannedW: 'Scanned', resume: 'Resume the line', callASup: 'Call a supervisor.', at: 'at',
      hStopped: 'Nothing on this job moves until a supervisor checks the lot and resumes the line with a reason. Put the scanned lot back where it came from.',
      rackDone: 'On the rack', rackNone: 'Not on a rack yet', rackNow: 'On rack {x}', hRack: 'Scan the label on the batch. Then scan the label on the rack you put it on.',
      hRackRole: 'Only quality control puts a batch on the QC rack.',
      pkStation: 'Packing station', pkChoose: 'Choose the order', pkNone: 'No order is ready to pack', pkUnit: 'Fill one unit and weigh it', pkOpen: 'Open a carton',
      pkScan: 'Scan the unit into the carton', pkClose: 'Weigh the carton', pkFinish: 'All packed. Finish.', pkShelf: 'Put it on the despatch shelf',
      pkOnShelf: 'It is on the shelf', pkAnother: 'Fill another unit', pkBeing: 'Being packed', pkSealed: 'Sealed and capped',
      hPkUnit: 'Fill the unit. Put it on the scale. Tap Read scale. Close and seal it, tick Sealed, then tap the big button. Stick the label on it.',
      hPkScan: 'Scan the label on each filled unit as you put it in the carton.', hPkClose: 'Put the full carton on the scale. Tap Read scale. Then tap the big button.',
      hPkFinish: 'Every unit must be in a closed carton. Tap the big button. Stick the labels on the cartons.', hPkShelf: 'Carry the cartons to the despatch shelf. Scan the label on the shelf.',
      hPkChoose: 'Choose the order. Tick the lots it ships from. Tap Start packing.',
      lgStation: 'Logistics station', lgChoose: 'Choose a shipment', lgNone: 'Nothing is waiting to ship', lgCartons: 'Scan each carton', lgDocs: 'Print the documents',
      lgAwb: 'Scan the courier slip', lgHand: 'Who took it?', lgHeld: 'This shipment is held', lgNoShelf: 'Not on the despatch shelf yet', lgShipped: 'Shipped',
      hLgCartons: 'Scan the label on every carton of this shipment.', hLgDocs: 'Tap the big button. Put the printed papers with the cartons.',
      hLgAwb: 'Choose the courier. Scan the number on the courier slip. Tap the big button and stick the courier label on.',
      hLgHand: 'Write the name of the courier person who took the cartons. Then tap Handed over.', hLgChoose: 'Tap Work on it on the first shipment in the list.'
    },
    hi: {
      exit: 'बाहर जाओ', need: 'चाहिए', onScale: 'तराज़ू पर', tooMuch: 'ज़्यादा है', tooLittle: 'कम है', pickHere: 'मैं रैक पर हूँ', weigh: 'तौलो', blending: 'ब्लेंड हो रहा है',
      menu: 'मेनू', signOut: 'साइन आउट', fullConsole: 'पूरा कंसोल', kioskView: 'कियोस्क', screens: 'दूसरी स्क्रीन',
      weighX: '{w} तौलो', okRange: '{a} से {b} तक ठीक है',
      cNew: 'नया', cDelayed: '{n} दिन देर', cWaiting: 'इंतज़ार में', cHeld: 'रोका गया', cStopped: 'लाइन रुकी है', cDone: 'हो गया', cLater: 'बाद में', cOpen: 'बाकी',
      cFree: 'खाली', cOut: 'बंद है', cHolding: '{x} भरा है', tote: 'टोट', job: 'काम', line: 'सामान', takesUpTo: '{x} तक आता है',
      scannedW: 'स्कैन किया', resume: 'लाइन फिर चालू करो', callASup: 'सुपरवाइज़र को बुलाओ।', at: 'समय',
      hStopped: 'जब तक सुपरवाइज़र लॉट जाँचकर कारण के साथ लाइन चालू न करे, इस काम में कुछ नहीं होगा। स्कैन किया हुआ लॉट वापस उसी जगह रखो।',
      rackDone: 'रैक पर रख दिया', rackNone: 'अभी रैक पर नहीं है', rackNow: 'रैक {x} पर है', hRack: 'बैच का लेबल स्कैन करो। फिर जिस रैक पर रखा है, उसका लेबल स्कैन करो।',
      hRackRole: 'बैच को क्यूसी रैक पर सिर्फ़ क्वालिटी वाले रखते हैं।',
      pkStation: 'पैकिंग स्टेशन', pkChoose: 'ऑर्डर चुनो', pkNone: 'पैक करने के लिए कोई ऑर्डर तैयार नहीं', pkUnit: 'एक यूनिट भरो और तौलो', pkOpen: 'कार्टन खोलो',
      pkScan: 'यूनिट को स्कैन करके कार्टन में रखो', pkClose: 'कार्टन तौलो', pkFinish: 'सब पैक हो गया। पूरा करो।', pkShelf: 'इसे डिस्पैच शेल्फ़ पर रखो',
      pkOnShelf: 'शेल्फ़ पर रख दिया', pkAnother: 'एक और यूनिट भरो', pkBeing: 'पैक हो रहे हैं', pkSealed: 'सील और ढक्कन लग गया',
      hPkUnit: 'यूनिट भरो। तराज़ू पर रखो। वज़न पढ़ो दबाओ। बंद करके सील लगाओ, सील पर निशान लगाओ, फिर बड़ा बटन दबाओ। लेबल यूनिट पर चिपकाओ।',
      hPkScan: 'हर भरी यूनिट को कार्टन में रखते समय उसका लेबल स्कैन करो।', hPkClose: 'भरा कार्टन तराज़ू पर रखो। वज़न पढ़ो दबाओ। फिर बड़ा बटन दबाओ।',
      hPkFinish: 'हर यूनिट बंद कार्टन में होनी चाहिए। बड़ा बटन दबाओ। लेबल कार्टन पर चिपकाओ।', hPkShelf: 'कार्टन डिस्पैच शेल्फ़ पर ले जाओ। शेल्फ़ का लेबल स्कैन करो।',
      hPkChoose: 'ऑर्डर चुनो। जिन लॉट से माल जाएगा उन पर निशान लगाओ। पैकिंग शुरू करो दबाओ।',
      lgStation: 'डिस्पैच स्टेशन', lgChoose: 'शिपमेंट चुनो', lgNone: 'भेजने के लिए कुछ बाकी नहीं', lgCartons: 'हर कार्टन स्कैन करो', lgDocs: 'काग़ज़ छापो',
      lgAwb: 'कूरियर की पर्ची स्कैन करो', lgHand: 'माल कौन ले गया?', lgHeld: 'यह शिपमेंट रोका गया है', lgNoShelf: 'अभी डिस्पैच शेल्फ़ पर नहीं है', lgShipped: 'भेज दिया',
      hLgCartons: 'इस शिपमेंट के हर कार्टन का लेबल स्कैन करो।', hLgDocs: 'बड़ा बटन दबाओ। छपे काग़ज़ कार्टन के साथ रखो।',
      hLgAwb: 'कूरियर चुनो। कूरियर की पर्ची का नंबर स्कैन करो। बड़ा बटन दबाओ और कूरियर का लेबल चिपकाओ।',
      hLgHand: 'जो कूरियर वाला कार्टन ले गया, उसका नाम लिखो। फिर सौंप दिया दबाओ।', hLgChoose: 'सूची के पहले शिपमेंट पर काम करो दबाओ।'
    }
  };
  Object.keys(MORE_WORDS).forEach(function (l) { Object.keys(MORE_WORDS[l]).forEach(function (k) { WORDS[l][k] = MORE_WORDS[l][k]; }); });

  /* ── what the server and the older screens say, in Hindi ─────────────────────────────────
   * The server's sentences and rules are not changed. A sentence it sends is turned into Hindi here only
   * when it is one we KNOW, word for word (PHRASES) or by its fixed shape (PATTERNS, the whole sentence).
   * Anything else is shown exactly as sent: never guessed, never half turned. English is never touched. */
  var PHRASES = {
    'Outside tolerance. Re-weigh, or call a supervisor.': 'वज़न सीमा से बाहर है। फिर से तौलो, या सुपरवाइज़र को बुलाओ।',
    'A typed weight needs a second person: ask a verifier or supervisor to sign it (Floor devices, Typed weights), then send it with its sign-off.': 'हाथ से लिखे वज़न पर दूसरे आदमी का साइन चाहिए। सुपरवाइज़र से साइन कराओ, फिर भेजो।',
    'Enter the weight on the scale.': 'तराज़ू का वज़न लिखो।',
    'Scan or type a tote or job number.': 'टोट या काम का नंबर स्कैन करो या लिखो।',
    'Scan the lot label.': 'लॉट का लेबल स्कैन करो।',
    'Scan the tote the materials are in.': 'जिस टोट में सामान है, उसे स्कैन करो।',
    'That lot is empty. Take the lot the screen names.': 'यह लॉट खाली है। स्क्रीन पर लिखा लॉट लो।',
    'That scale reading is too old. Put it on the scale again.': 'तराज़ू का यह वज़न पुराना है। सामान फिर से तराज़ू पर रखो।',
    'That scale reading was not found.': 'तराज़ू का यह वज़न नहीं मिला।',
    'The weight does not match the scale reading.': 'वज़न तराज़ू के वज़न से नहीं मिलता।',
    'The weight does not match the signed figure.': 'वज़न साइन किए हुए वज़न से नहीं मिलता।',
    'This typed weight is not signed yet: a verifier or supervisor signs it first.': 'इस वज़न पर अभी साइन नहीं हुआ। पहले सुपरवाइज़र साइन करेगा।',
    'That sign-off was already used. Ask for a new one.': 'यह साइन पहले काम आ चुका है। नया साइन माँगो।',
    'You picked this job, so someone else must verify it.': 'यह काम आपने पिक किया है, इसलिए तौल कोई और करेगा।',
    'You verified this job, so someone else must mix it.': 'यह काम आपने तौला है, इसलिए मिक्स कोई और करेगा।',
    'The person who picked or verified this job cannot mix it.': 'जिसने यह काम पिक किया या तौला, वह इसे मिक्स नहीं कर सकता।',
    'Your scan stopped this line, so someone else must resume it.': 'लाइन आपके स्कैन से रुकी है, इसलिए कोई और इसे चालू करेगा।',
    'Weigh the batch off the mixer and enter its weight: the batch is booked at what came out, not at what went in.': 'मिक्सर से निकला बैच तौलो और उसका वज़न लिखो।',
    'No connection to the factory server. Nothing was saved. Stop at the next safe point (Floor handbook: No internet).': 'फ़ैक्टरी सर्वर से कनेक्शन नहीं है। कुछ सेव नहीं हुआ। सुरक्षित जगह पर रुक जाओ।',
    'A typed code needs a reason.': 'हाथ से लिखे कोड का कारण लिखो।',
    'A typed code needs a reason (at least 8 characters): why could the label not be scanned?': 'हाथ से लिखे कोड का कारण लिखो (कम से कम 8 अक्षर): लेबल स्कैन क्यों नहीं हुआ?',
    'A typed machine code needs a reason (at least 8 characters): why could the label not be scanned?': 'हाथ से लिखे मशीन कोड का कारण लिखो (कम से कम 8 अक्षर): लेबल स्कैन क्यों नहीं हुआ?',
    'A typed rack location needs a reason (at least 8 characters): why could it not be scanned?': 'हाथ से लिखी रैक का कारण लिखो (कम से कम 8 अक्षर): स्कैन क्यों नहीं हुआ?',
    'A typed location needs a reason.': 'हाथ से लिखी जगह का कारण लिखो।',
    'Scan the MIXED label on the batch.': 'बैच का MIXED लेबल स्कैन करो।',
    'Scan the READY FOR QC label on the batch.': 'बैच का READY FOR QC लेबल स्कैन करो।',
    'Scan the batch label first.': 'पहले बैच का लेबल स्कैन करो।',
    'Scan the label on the blending machine.': 'ब्लेंडिंग मशीन का लेबल स्कैन करो।',
    'Now scan the label on the blending machine.': 'अब ब्लेंडिंग मशीन का लेबल स्कैन करो।',
    'Scan the rack location.': 'रैक का लेबल स्कैन करो।',
    'The blending time is a whole number of minutes, for example 15.': 'ब्लेंड का समय पूरे मिनट में लिखो, जैसे 15।',
    'This batch has not finished blending, so it has no READY FOR QC label.': 'इस बैच का ब्लेंड पूरा नहीं हुआ, इसलिए इसका READY FOR QC लेबल नहीं है।',
    'That label was not accepted.': 'यह लेबल नहीं माना गया।', 'That scan was refused.': 'यह स्कैन नहीं माना गया।', 'That weight was not recorded.': 'यह वज़न दर्ज नहीं हुआ।',
    'That step was not recorded.': 'यह काम दर्ज नहीं हुआ।', 'The pick was not finished.': 'पिक पूरा नहीं हुआ।', 'Verification was not finished.': 'तौल पूरी नहीं हुई।',
    'This job cannot be opened.': 'यह काम नहीं खुल सकता।', 'Blending was not started.': 'ब्लेंड शुरू नहीं हुआ।', 'The blend was not ended.': 'ब्लेंड बंद नहीं हुआ।',
    'That batch cannot go in that machine.': 'यह बैच इस मशीन में नहीं जा सकता।', 'The batch was not put on the rack.': 'बैच रैक पर दर्ज नहीं हुआ।',
    'Your role does not work this station.': 'यह स्टेशन आपके काम का नहीं है।', 'The floor queue is not available.': 'काम की सूची अभी नहीं खुल रही।',
    'Nothing answers to that tote.': 'इस टोट का कोई काम नहीं मिला।', 'The line was not resumed.': 'लाइन चालू नहीं हुई।',
    'Picked. The tote goes to the verifier.': 'पिक हो गया। टोट तौल वाले के पास जाएगा।', 'Verified. The tote goes to the mixer.': 'तौल हो गई। टोट मिक्सर के पास जाएगा।',
    'Resumed. The reason is on file.': 'लाइन चालू हो गई। कारण दर्ज है।',
    // the older station screens (Packing, Dispatch): their buttons, labels and what they say back
    'Sealed / capped / tamper seal': 'सील और ढक्कन लग गया', 'Order without a number': 'बिना नंबर का ऑर्डर',
    'Start packing': 'पैकिंग शुरू करो', 'Record unit + print label': 'यूनिट दर्ज करो, लेबल छापो', 'Add to carton': 'कार्टन में डालो', 'Weigh + close carton': 'कार्टन तौलो और बंद करो',
    'Open next carton': 'अगला कार्टन खोलो', 'Finish packing': 'पैकिंग पूरी करो', 'Prints the carton labels and the packing list.': 'कार्टन के लेबल और पैकिंग सूची छपेगी।',
    'Put on the despatch shelf': 'डिस्पैच शेल्फ़ पर रखो', 'Move on the shelf': 'शेल्फ़ पर जगह बदलो', 'Check carton': 'कार्टन जाँचो', 'Generate + print documents': 'काग़ज़ बनाओ और छापो',
    'Save AWB + print courier label': 'पर्ची नंबर सेव करो, कूरियर लेबल छापो', 'Handed over': 'सौंप दिया', 'Work on it': 'इस पर काम करो', 'Open': 'खोलो', 'Read scale': 'वज़न पढ़ो',
    'Courier did not come': 'कूरियर नहीं आया', 'Carton damaged': 'कार्टन टूटा है', 'Address does not match': 'पता नहीं मिलता', 'Release hold': 'रोक हटाओ',
    'Sales order': 'ऑर्डर', 'Station': 'स्टेशन', 'Lot': 'लॉट', 'Target (g)': 'कितना भरना है (g)', 'Tolerance ± (g)': 'कितना कम या ज़्यादा चलेगा (g)', 'Net weight (g)': 'माल का वज़न (g)',
    'Carton gross weight (g)': 'कार्टन का पूरा वज़न (g)', 'Scan unit label': 'यूनिट का लेबल स्कैन करो', 'Scan the shelf location label': 'शेल्फ़ का लेबल स्कैन करो',
    'Moved it? Scan the new shelf location': 'जगह बदली? नई शेल्फ़ का लेबल स्कैन करो', 'The label could not be scanned: why?': 'लेबल स्कैन नहीं हुआ: क्यों?',
    'Scan carton label': 'कार्टन का लेबल स्कैन करो', 'Courier': 'कूरियर', 'AWB (scan or type)': 'कूरियर पर्ची का नंबर (स्कैन करो या लिखो)', 'Handed to (courier person)': 'किसे सौंपा (कूरियर वाले का नाम)',
    'QC-approved lots it ships from': 'क्यूसी से पास लॉट, जिनसे माल जाएगा', 'No lot has passed packaging QC yet.': 'अभी कोई लॉट पैकिंग क्यूसी से पास नहीं हुआ।',
    'Choose an order…': 'ऑर्डर चुनो…', 'No confirmed orders': 'कोई पक्का ऑर्डर नहीं', 'typed': 'हाथ से लिखा', 'from scale': 'तराज़ू से', 'not in a carton': 'कार्टन में नहीं है',
    'Packed: put it on the despatch shelf': 'पैक हो गया: डिस्पैच शेल्फ़ पर रखो', 'Not on the shelf': 'शेल्फ़ पर नहीं है',
    'Packing': 'पैक हो रहा है', 'Packed': 'पैक हो गया', 'Documents ready': 'काग़ज़ तैयार', 'AWB assigned': 'कूरियर पर्ची लग गई', 'Held': 'रोका गया', 'Closed': 'बंद',
    'Choose the sales order.': 'ऑर्डर चुनो।', 'Tick at least one lot it ships from.': 'कम से कम एक लॉट पर निशान लगाओ।', 'Target and tolerance in grams.': 'कितना भरना है और कितना चलेगा, ग्राम में लिखो।',
    'Enter the weight in grams (at most 3 decimals).': 'वज़न ग्राम में लिखो।', 'No stable reading from a scale at this station in the last minute.': 'पिछले एक मिनट में तराज़ू से स्थिर वज़न नहीं मिला।',
    'Ask a verifier or supervisor to sign this typed weight, then press again.': 'सुपरवाइज़र से इस वज़न पर साइन कराओ, फिर दोबारा दबाओ।',
    'Packed. Put it on the despatch shelf: scan the shelf location.': 'पैक हो गया। डिस्पैच शेल्फ़ पर रखो: शेल्फ़ का लेबल स्कैन करो।',
    'Handed over. Tracking goes to RAW OS with the AWB.': 'सौंप दिया।', 'The logistics queue is not available.': 'डिस्पैच की सूची अभी नहीं खुल रही।',
    'Shipment': 'शिपमेंट', 'Order': 'ऑर्डर', 'Started': 'शुरू हुआ', 'Status': 'हाल', 'Shelf': 'शेल्फ़', 'Cartons': 'कार्टन', 'Carton': 'कार्टन', 'Units': 'यूनिट', 'Unit': 'यूनिट', 'Net': 'वज़न', 'Gross': 'पूरा वज़न', 'AWB': 'पर्ची',
    'Reprint PICKED': 'PICKED फिर से छापो', 'Reprint VERIFIED': 'VERIFIED फिर से छापो', 'Reprint label': 'लेबल फिर से छापो', 'Reprint': 'फिर से छापो',
    'Leftover back to stock': 'बचा हुआ माल वापस रखो', 'Return and print the lot label': 'वापस रखो और लॉट का लेबल छापो', 'Leftover weight (g)': 'बचे माल का वज़न (g)',
    'Scan the lot the leftover is in': 'जिस लॉट में बचा माल है, उसे स्कैन करो', 'Scan the bin it goes back to': 'जिस रैक पर वापस जाएगा, उसे स्कैन करो',
    "What is left in a picked lot goes back as a new lot with its own code and label. It keeps the lot's number, QC release and expiry.": 'पिक किए लॉट में जो बचा है, वह नए कोड और लेबल के साथ वापस जाता है।',
    'Leftover from a job that has moved on? Scan its lot.': 'पुराने काम का बचा माल है? उसका लॉट स्कैन करो।', 'Return leftover': 'बचा माल वापस रखो',
    'Reprint a MIXED label: scan it, the tote or the job': 'MIXED लेबल फिर से छापना है: उसे, टोट या काम को स्कैन करो', 'Reprint MIXED': 'MIXED फिर से छापो',
    'Start picking': 'पिक शुरू करो', 'Verify': 'तौल शुरू करो', 'Mix': 'मिक्स शुरू करो', 'Scan the tote': 'टोट स्कैन करो',
    'Pick': 'पिक', 'Blend': 'ब्लेंड', 'Floor queue': 'काम की सूची', 'Scan a lot': 'लॉट स्कैन करो', 'Labels owed': 'बाकी लेबल', 'Shift handover': 'शिफ़्ट सौंपना',
    'Tutorials': 'सीखो', 'Print queue': 'छपाई की सूची', 'Floor board': 'फ़्लोर बोर्ड', 'QC rack': 'क्यूसी रैक', 'Stations': 'स्टेशन', 'Temperatures': 'तापमान'
  };
  var PATTERNS = [
    [/^Add line (\d+): (.+), the verified weight, in this order\.?$/, 'सामान $1 डालो: $2, पूरा तौला हुआ, इसी क्रम में'],
    [/^Stir (\d+) minutes?\.?$/, '$1 मिनट चलाओ'],
    [/^Before you start, scan (.+)\.$/, 'शुरू करने से पहले स्कैन करो: $1'],
    [/^(\S+): the line is stopped \((.+)\)\. A supervisor must resume it, with a reason, before anything on this job moves\.$/, '$1: लाइन रुकी है ($2)। सुपरवाइज़र के चालू करने तक इस काम में कुछ नहीं होगा।'],
    [/^(\d+) line\(s\) not weighed yet: (.+)$/, '$1 सामान अभी तौलना बाकी है: $2'],
    [/^(\d+) line\(s\) still open: (.+)$/, '$1 सामान अभी बाकी है: $2'],
    [/^(\d+) step\(s\) still open: (.+)$/, '$1 काम अभी बाकी है: $2'],
    [/^Do step (\d+) first: steps run in order\.$/, 'पहले काम $1 करो: काम क्रम से होते हैं।'],
    [/^Line (\d+) is already picked\.$/, 'सामान $1 पहले ही ले लिया गया है।'],
    [/^Line (\d+) is already verified\.$/, 'सामान $1 पहले ही तौल लिया गया है।'],
    [/^Step (\d+) is already done\.$/, 'काम $1 पहले ही हो चुका है।'],
    [/^Tote (\S+) is already carrying (\S+)\.$/, 'टोट $1 में पहले से $2 है।'],
    [/^Wrong bin: that lot is in (\S+), you scanned (.+)\.$/, 'गलत रैक: यह लॉट $1 में है, आपने $2 स्कैन किया।'],
    [/^Nothing on the floor answers to (.+)\.$/, '$1 नाम का कुछ नहीं मिला।'],
    [/^(\S+) is assigned to another mixer\.$/, '$1 दूसरे मिक्सर को दिया गया है।'],
    [/^(\S+) is already blended\. It goes to QC 1\.$/, '$1 ब्लेंड हो चुका है। यह क्यूसी 1 में जाएगा।'],
    [/^(\S+) is already on the blending machine\. End the blend when it is done\.$/, '$1 पहले से ब्लेंडिंग मशीन में है। पूरा होने पर ब्लेंड बंद करो।'],
    [/^(\d+) of (\d+) minutes are left\. Ending now needs a reason \(at least 8 characters\)\.$/, '$2 में से $1 मिनट बाकी हैं। अभी बंद करना है तो कारण लिखो (कम से कम 8 अक्षर)।'],
    [/^No batch answers to (.+)\.$/, '$1 नाम का कोई बैच नहीं मिला।'],
    [/^No mixed batch answers to (.+)\.$/, '$1 नाम का कोई मिक्स बैच नहीं मिला।'],
    [/^No blending machine answers to (.+)\. Scan the label on the machine\.$/, '$1 नाम की कोई ब्लेंडिंग मशीन नहीं मिली। मशीन का लेबल स्कैन करो।'],
    [/^No rack or bin (.+) on file\. Scan a rack location label\.$/, 'रैक $1 दर्ज नहीं है। रैक का लेबल स्कैन करो।'],
    [/^Clean (.+) first, or scan another machine\.$/, 'पहले $1 साफ़ करो, या दूसरी मशीन स्कैन करो।'],
    [/^(\S+) blended\. READY FOR QC: it goes to QC 1\.$/, '$1 ब्लेंड हो गया। READY FOR QC: यह क्यूसी 1 में जाएगा।'],
    [/^Blending (\S+)( in (\S+))?\.$/, '$1 ब्लेंड हो रहा है।'],
    [/^Label (\S+) printed\.$/, 'लेबल $1 छप गया।'],
    [/^(\S+) on rack (.+)\.$/, '$1 रैक $2 पर है।'],
    [/^(\d+) of (\d+) cartons(: all here)?\.$/, '$2 में से $1 कार्टन।'],
    [/^(\d+) of (\d+) cartons scanned$/, '$2 में से $1 कार्टन स्कैन हुए'],
    [/^on shelf (.+)$/, 'शेल्फ़ $1 पर'],
    [/^in carton (\d+)$/, 'कार्टन $1 में'],
    [/^scan units into (.+)$/, 'यूनिट स्कैन करके $1 में रखो'],
    [/^Delayed (\d+)d$/, '$1 दिन देर']
  ];
  /** A known sentence in the kiosk's language; an unknown one exactly as it came. */
  function tr(msg) {
    var s = msg == null ? '' : String(msg);
    if (lang !== 'hi' || !s) return s;
    if (Object.prototype.hasOwnProperty.call(PHRASES, s)) return PHRASES[s];
    for (var i = 0; i < PATTERNS.length; i++) { if (PATTERNS[i][0].test(s)) return s.replace(PATTERNS[i][0], PATTERNS[i][1]); }
    return s;
  }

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
  // More colour names a family is likely to carry. NOT yet read by a native speaker (as the rest of the Hindi).
  var COLOUR_HI_MORE = { saffron: 'केसरिया', ochre: 'गेरुआ', gold: 'सुनहरा', golden: 'सुनहरा', honey: 'शहद', marigold: 'गेंदा', mustard: 'सरसों', lime: 'नींबू हरा', olive: 'जैतूनी', turquoise: 'फ़िरोज़ी',
    magenta: 'मैजेंटा', indigo: 'नील', lavender: 'लैवेंडर', peach: 'आड़ू', coral: 'मूंगा', ivory: 'हाथीदांत', rose: 'गुलाब', mint: 'पुदीना', sky: 'आसमानी', beige: 'बेज', khaki: 'खाकी', copper: 'तांबा',
    bronze: 'कांसा', lemon: 'नींबू पीला', plum: 'जामुनी', rust: 'जंग', sand: 'रेत', charcoal: 'कोयला', aqua: 'एक्वा', crimson: 'गहरा लाल', scarlet: 'सुर्ख़ लाल', emerald: 'पन्ना हरा' };
  Object.keys(COLOUR_HI_MORE).forEach(function (k) { if (!COLOUR_HI[k]) COLOUR_HI[k] = COLOUR_HI_MORE[k]; });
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
    var cls = 'kx-col' + (o.small ? ' sm' : '') + (o.fill ? ' fill' : '') + (o.block ? ' blk' : '') + (o.band ? ' band' : '') + (c ? (c.pale ? ' pale' : c.dark ? ' dark' : '') : ' none');
    var style = c ? ' style="background:' + c.bg + ';color:' + c.ink + '"' : '';
    return '<button type="button" id="' + esc(o.id || 'kx-col') + '" class="' + cls + '"' + style + ' data-colour="' + esc(c ? line.colourName : '') + '" data-ink="' + esc(c ? c.ink : '') + '">' +
      '<span class="kx-cn">' + esc(name) + (c && line.initial ? '<small>' + esc(line.initial) + '</small>' : '') + '</span>' +
      '<span class="kx-cc">' + esc((line && line.floorCode) || '') + '</span>' +
      (o.rack === false ? '' : rack ? '<span class="kx-cr"><small>' + esc(t('rack')) + '</small><b' + (o.block ? ' data-ks-fit="64"' : '') + '>' + esc(rack) + '</b></span>' : '<span class="kx-cr norack"><small>' + esc(t('noRack')) + '</small></span>') +
      (o.line ? '<span class="kx-cl">' + esc(o.line) + '</span>' : '') + '</button>';
  }

  var api = { WORDS: WORDS, PHRASES: PHRASES, PATTERNS: PATTERNS, tr: tr, t: t, lang: function () { return lang; }, setLang: setLang, readLang: readLang, inkOn: inkOn, colourBtn: colourBtn, colourWord: colourWord, esc: esc };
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
  /* Where the scene is drawn now: the room pane of a new step (.ks-clip), else the old strip (.kx-house). */
  function liveHost() { return document.querySelector('#ra-view .ks-clip') || document.querySelector('.kx-house:not(.ks-room)'); }
  function roomOf(el) { var r = el && el.closest ? el.closest('[data-room]') : null; return r ? r.getAttribute('data-room') : ''; }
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
        var live = liveHost(); if (!live) { sceneState = 'idle'; sceneHost = null; return; }
        live.appendChild(sceneHost);
        var still = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
        scene = root.RAWWorks(sceneHost, { tex: tex, names: NAMES, at: (ROOMS[roomOf(live)] || { at: 0 }).at, reduced: still, small: root.innerWidth < 860, tall: false,
          onReady: function () { sceneState = 'ready'; var w = liveHost(); if (w) adopt(w, roomOf(w)); },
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
    menu: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M4 6.5h16M4 12h16M4 17.5h16"/></svg>',
    x: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>',
    dots: '<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2.2"/><circle cx="12" cy="12" r="2.2"/><circle cx="19" cy="12" r="2.2"/></svg>',
    help: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M9.3 9.2a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.3-2.7 4.1M12 17.6h.01"/></svg>',
    tick: '<svg viewBox="0 0 120 120" fill="none" stroke="#fff" stroke-width="14" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M24 64l26 26 48-56"/></svg>',
    cross: '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>'
  };

  /* ── kiosk view: the station screen is the whole screen ─────────────────────────────────
   * The owner: the people at these stations are labourers; their console is a kiosk. So for a floor role
   * (picker, verifier, mixer, packing, logistics), on ANY device, the page is the station and nothing else:
   * no side rail, no dock, no top bar, no assistant button, no focus pill. html.ra-kx does that (kiosk.css).
   * One small Menu button in the kiosk's own top row opens the role's other screens and Sign out.
   * What a role may open, its permissions and its session are the shell's and the server's: untouched here.
   * A desk role (supervisor, admin, QC) keeps the full console; "Kiosk view" on a station screen, or in the
   * menu, switches this browser tab to the kiosk and "Full console" switches back. */
  var FLOOR_ROLES = { picker: 1, verifier: 1, mixer: 1, packing: 1, logistics: 1 }, VIEW_KEY = 'ra.kiosk.view';
  function role() { try { return (typeof session !== 'undefined' && session && typeof st !== 'undefined' && st && st.role) || null; } catch (e) { return null; } }
  function isFloorRole() { var r = role(); return !!(r && FLOOR_ROLES[r]); }
  function wantsKiosk() { try { return root.sessionStorage.getItem(VIEW_KEY) === 'on'; } catch (e) { return false; } }
  function kioskOn() { return document.documentElement.classList.contains('ra-kx'); }
  function setKioskView(on) {
    try { if (on) root.sessionStorage.setItem(VIEW_KEY, 'on'); else root.sessionStorage.removeItem(VIEW_KEY); } catch (e) { /* storage off: this page only */ }
    syncView(on); if (typeof loadView === 'function') loadView();
  }
  function navItems() { try { var R = ROLES[role()]; return (R && R.nav) || []; } catch (e) { return []; } }
  function syncView(force) {
    var r = role(), de = document.documentElement;
    // a tablet paired as a kiosk is a kiosk for whoever signs in on it
    var on = !!r && (isFloorRole() || de.classList.contains('ra-kiosk') || (force === undefined ? wantsKiosk() : !!force));
    if (de.classList.contains('ra-kx') !== on) de.classList.toggle('ra-kx', on);
    var staged = !!document.querySelector('#ra-view .ks');
    if (de.classList.contains('kx2') !== staged) de.classList.toggle('kx2', staged);
    var framed = on && !!document.querySelector('#ra-view .kx');
    if (de.classList.contains('kx-on') !== framed) de.classList.toggle('kx-on', framed);
    var top = document.getElementById('kx-top');
    // A screen that is not a step (Floor queue, Labels owed, Scan a lot) keeps a slim row: its name and Menu.
    if (on && !framed && !de.classList.contains('ra-kiosk')) {
      var main = document.querySelector('#app .main') || document.querySelector('.main');
      if (main) {
        if (!top) { top = document.createElement('div'); top.id = 'kx-top'; top.innerHTML = '<b id="kx-top-t"></b><button type="button" class="kx-b" id="kx-menu-top">' + ICON.menu + '<span></span></button>'; top.querySelector('button').onclick = openMenu; }
        if (top.parentNode !== main || main.firstChild !== top) main.insertBefore(top, main.firstChild);
        var ti = document.getElementById('ra-title'), tt = top.querySelector('#kx-top-t'), want = tr(ti ? ti.textContent : ''), mw = t('menu'), ms = top.querySelector('button span');
        if (tt.textContent !== want) tt.textContent = want;
        if (ms.textContent !== mw) { ms.textContent = mw; top.querySelector('button').setAttribute('aria-label', mw); }
      }
    } else if (top) top.remove();
    if (!on) closeMenu();
    if (staged) takeToasts();
  }
  setInterval(function () { syncView(); }, 400);

  function closeMenu() { var m = document.getElementById('kx-sheet'); if (m) m.remove(); }
  function openMenu() {
    closeMenu();
    var items = navItems(), cur = (typeof st !== 'undefined' && st && st.nav) || null, m = document.createElement('div');
    m.id = 'kx-sheet'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', t('menu')); m.lang = lang;
    m.innerHTML = '<div class="kx-sheet-in"><div class="kx-sheet-h"><b>' + esc(t('menu')) + '</b><button type="button" class="kx-b" id="kx-sheet-x">' + esc(t('close')) + '</button></div>' +
      '<div class="kx-sheet-l">' + items.map(function (n, i) { return '<button type="button" class="kx-tile' + (n[0] === cur ? ' cur' : '') + '" data-kx-nav="' + i + '" data-kx-label="' + esc(n[1]) + '"><span>' + esc(tr(n[1])) + '</span></button>'; }).join('') + '</div>' +
      '<div class="kx-sheet-f">' + (isFloorRole() ? '' : '<button type="button" class="kx-b wide" id="kx-full">' + esc(t('fullConsole')) + '</button>') +
      '<button type="button" class="kx-b wide" id="kx-out">' + esc(t('signOut')) + '</button></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m) closeMenu(); });
    m.querySelector('#kx-sheet-x').onclick = closeMenu;
    [].forEach.call(m.querySelectorAll('[data-kx-nav]'), function (b) { b.onclick = function () { var n = items[+b.getAttribute('data-kx-nav')]; closeMenu(); if (n && typeof navTo === 'function') (root.navTo || navTo)(n[0]); }; });
    var f = m.querySelector('#kx-full'); if (f) f.onclick = function () { closeMenu(); setKioskView(false); };
    // Sign out is the shell's own: its button is in the rail, which the kiosk does not draw.
    m.querySelector('#kx-out').onclick = function () { closeMenu(); var o = document.getElementById('ra-kiosk-out') || document.getElementById('ra-logout'); if (o) o.click(); };
    m.querySelector('#kx-sheet-x').focus();
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenu(); });

  /* ── nothing covered, nothing cut ───────────────────────────────────────────────────────
   * The step (.kx-fit) is exactly as tall as the screen has left under it, so the title, the picture, the
   * thing to do and the main button are all on screen with no scroll. When there is not enough room the
   * PICTURE gives way first (it is the only part that shrinks, and under a thumb's height it goes), never
   * the button. If a step is still taller than the screen (a wrong scan with its two panels, Help open, a
   * long list), it is let grow and the page scrolls: nothing is ever clipped. What is rarely needed ("More")
   * sits under the step, below the fold.
   * A fixed bar of the full console (its dock) is measured and kept clear of, and in the kiosk a message
   * that pops up (the shell's toast) is drawn on the picture, where it covers neither a button nor the clock. */
  function scrollTop0(el) { for (var n = el; n; n = n.parentElement) { if (n.scrollTop) n.scrollTop = 0; } try { root.scrollTo(0, 0); } catch (e) { /* no window scroll */ } }
  function bottomReserve() {
    var keep = 10, H = root.innerHeight;
    ['ra-dock', 'ra-dock-handle', 'fo-net'].forEach(function (id) {
      var d = document.getElementById(id); if (!d) return;
      var cs = root.getComputedStyle(d); if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position !== 'fixed') return;
      var r = d.getBoundingClientRect(); if (r.height < 8 || r.top < H / 2 || r.top >= H) return;
      keep = Math.max(keep, H - r.top + 8);
    });
    return keep;
  }
  function fitStep(el) {
    var fit = el && el.querySelector('.kx-fit'); if (!fit || !document.body.contains(fit)) return;
    var house = fit.querySelector('.kx-house');
    fit.classList.remove('tall'); fit.classList.remove('nohouse'); fit.style.height = '';
    if (!fit.classList.contains('list')) {
      var h = Math.floor(root.innerHeight - fit.getBoundingClientRect().top - bottomReserve());
      if (h >= 300) {
        fit.style.height = h + 'px';
        if (house && house.clientHeight < 60) fit.classList.add('nohouse');
        if (fit.scrollHeight > fit.clientHeight + 1) { fit.classList.add('tall'); fit.style.height = ''; }
      } else fit.classList.add('tall');
    }
    toastSpot(fit);
  }
  /* Where a message may sit: on the picture when it is drawn, else on the line that says where the worker is. */
  function toastSpot(fit) {
    var de = document.documentElement, house = fit.querySelector('.kx-house'), at = fit.querySelector('.kx-at');
    var box = house && house.clientHeight >= 60 ? house : at; if (!box) return;
    var r = box.getBoundingClientRect();
    de.style.setProperty('--kx-toast-top', Math.max(0, Math.round(r.top + 6)) + 'px'); de.style.setProperty('--kx-toast-left', Math.round(r.left + 6) + 'px');
    de.style.setProperty('--kx-toast-w', Math.max(120, Math.round(r.width - 12)) + 'px'); de.style.setProperty('--kx-toast-h', Math.max(40, Math.round(r.height - 12)) + 'px');
  }
  /* A message (the shell's toast) is not floated over a step: it is one calm line in the step, under the
   * instruction, the newest only, in the kiosk's language when it is a sentence we know. The shell still owns
   * it and takes it away when its time is up. */
  function takeToasts() {
    var note = document.querySelector('#ra-view .ks .ks-note'); if (!note) return;
    var all = document.querySelectorAll('body > .toast'); if (!all.length) return;
    var el = all[all.length - 1];
    for (var k = 0; k < all.length - 1; k++) all[k].classList.add('kx-old');
    [].forEach.call(note.querySelectorAll('.toast'), function (o2) { o2.remove(); });
    if (lang === 'hi' && !el.getAttribute('data-kx-tr')) { el.setAttribute('data-kx-tr', '1'); var tn = el.lastChild; if (tn && tn.nodeType === 3) { var w = tr(tn.nodeValue); if (w !== tn.nodeValue) tn.nodeValue = w; } }
    if (!el.__kxAt) el.__kxAt = Date.now();
    note.appendChild(el);
  }
  if (root.MutationObserver) new root.MutationObserver(function (ms) {
    for (var i = 0; i < ms.length; i++) for (var j = 0; j < ms[i].addedNodes.length; j++) { var n = ms[i].addedNodes[j]; if (n.nodeType === 1 && n.classList.contains('toast')) { takeToasts(); return; } }
  }).observe(document.body || document.documentElement, { childList: true });
  root.addEventListener('resize', function () { var el = document.querySelector('#ra-view .kx'); if (el && el.classList.contains('ks')) layStage(el); else if (el) fitStep(el); });

  /**
   * Draw one step in V. o:
   *   room      'pick' | 'verify' | 'mix' | 'blend' | 'qc' | 'pack' | 'ship'   (the room lit in the picture)
   *   rack      our record's rack / bin label, shown large on the picture; null shows none
   *   count     "Item 2 of 6" (already worded)       dots: { n, at }  small steps inside this item
   *   say       the sentence (already worded)        sub: a second, smaller line (optional)
   *   body      HTML of the one big thing            help: the help words for this step
   *   more      HTML of what is rarely needed: drawn under the step, below the fold, headed "More"
   *   list      true for a list of jobs: the step grows with its list and the page scrolls
   *   alarm     true paints the sentence red (the line is stopped)
   *   back      function, or null for no Back        redraw: function called after the language changes
   * Returns the .kx element. The frame keeps #fl-err out of it: each screen owns its own alert line.
   */
  function frame(V, o) {
    // Every step is the one step (stage, below): the old strip-and-cards frame is gone. `dots` are the small
    // steps inside an item, drawn as the top line's progress; the main button is found in the body (auto).
    return stage(V, { room: o.room, tint: o.tint, foot: o.foot, photo: o.photo, count: o.count, code: o.code, progress: o.dots && o.dots.n > 1 ? { a: o.dots.at + 1, b: o.dots.n } : null, say: o.say, sub: o.sub, body: o.body,
      help: o.help, more: o.more, back: o.back, redraw: o.redraw, spoken: o.spoken, alarm: o.alarm, list: o.list });
  }

  /* ── the new step (round 3): the kiosk owns the whole screen ─────────────────────────────
   * The owner looked at the first kiosk and said it was ugly: a thin strip of small dimmed rooms that taught
   * nothing, five colours competing, cards inside cards, everything centred at one weight, facts printed twice.
   * So a step is now two panes and nothing else on the screen:
   *   the ROOM   one room of the doll house, the station the worker is standing at, large and bright. The 3D
   *              room where the tablet can draw it, else a sharp still of that one room (web/dollhouse/rooms),
   *              never a crop of the strip. No frame, no ring, no neighbours.
   *   the PANE   a quiet top line (Back, where they are, language, speaker, More, Help: plain icons, 64 px),
   *              the instruction, the ONE thing, and ONE main button at the bottom, 96 px, always on screen.
   * A phone stacks them: the room on top, about a third of the height. No step scrolls.
   * Colour: white ground, ink #000B1A, silver #C9CCD1. The ingredient's colour is the only strong colour on a
   * normal screen; green is the "correct" moment, red is wrong and STOP, amber is slowing down. Text sits on
   * one left edge in two sizes plus the big figure. Each fact is said once.
   * Leaving is inside Help ("Exit"), with the role's other screens. What is rarely needed opens from More.
   * o: room, count, progress {a, b}, code (one short code, small), say, sub, body, foot (the main button),
   *    help, more (html), back, redraw, spoken, tint (hex: the ingredient's colour, carried into the room). */
  function sheetHtml(id, title, inner) {
    return '<div class="ks-sheet" id="' + id + '" hidden><div class="ks-sheet-h"><b>' + esc(title) + '</b><button type="button" class="ks-i" data-ks-close aria-label="' + esc(t('close')) + '">' + ICON.x + '</button></div><div class="ks-sheet-b">' + inner + '</div></div>';
  }
  /* A realistic picture of the station's own work, beside the room (owner, 27 Dec 2026; the same pictures as the
   * shop's factory tour). `drawn` ones were made for us, not photographed, and say so on themselves. It is shown
   * only on a station's first view (its list, or its first scan): a step that shows an ingredient's colour, a
   * weight or a clock keeps the room to itself, so the picture can never sit over what the worker must read.
   * It lies inside the room's pane, never over the words or a button. Not in the shell, not precached. */
  var PHOTOS = { pick: { at: '40% 55%', drawn: true }, verify: { at: '50% 45%', drawn: true }, mix: { at: '50% 80%' }, blend: { at: '50% 45%', drawn: true },
    qc: { at: '50% 60%', drawn: true }, pack: { at: '50% 50%' }, ship: { at: '50% 34%' } };
  function photoHtml(o) {
    var ph = PHOTOS[o.room]; if (!ph || o.tint || !(o.photo || o.list)) return '';
    return '<figure class="ks-photo"><img src="/dollhouse/photos/' + o.room + '.webp" alt="" loading="lazy" decoding="async" style="object-position:' + ph.at + '">' +
      (ph.drawn ? '<figcaption>' + esc(t('illustration')) + '</figcaption>' : '') + '</figure>';
  }
  var kept = null; // what was typed in the step, carried over a change of language (the step is drawn again)
  function stage(V, o) {
    var de = document.documentElement; syncView(); de.classList.add('kx2');
    // A note carries over a redraw of its own step. On a NEW step (the line at the top changed) only good news that
    // has just been raised is about the move; anything else (a request, a warning, an older note) was about the step
    // that is over, and goes: "ask a supervisor to sign" stood on the next packing step once it had been signed.
    var was = V.querySelector('#kx-say'), moved = !was || was.textContent !== String(o.say || '');
    var notes = [].slice.call(V.querySelectorAll('.ks-note > .toast')).filter(function (n) { return !moved || (n.classList.contains('good') && Date.now() - (n.__kxAt || 0) < 500); });
    var kx = kioskOn(), p = o.progress, pct = p && p.b ? Math.round(100 * Math.max(0, Math.min(p.b, p.a - 1)) / p.b) : 0;
    var c = o.tint ? inkOn(o.tint) : null, items = navItems(), cur = (typeof st !== 'undefined' && st && st.nav) || null;
    var helpInner = '<p class="ks-help-t">' + esc(o.help || '') + ' ' + esc(t('callSup')) + '</p>' +
      (items.length ? '<div class="ks-nav">' + items.map(function (n, i) { return '<button type="button" class="ks-quiet' + (n[0] === cur ? ' cur' : '') + '" data-kx-nav="' + i + '" data-kx-label="' + esc(n[1]) + '">' + esc(tr(n[1])) + '</button>'; }).join('') + '</div>' : '') +
      '<div class="ks-nav">' + (kx && !isFloorRole() && !de.classList.contains('ra-kiosk') ? '<button type="button" class="ks-quiet" id="kx-full">' + esc(t('fullConsole')) + '</button>' : '') +
      (!kx && role() ? '<button type="button" class="ks-quiet" id="kx-view">' + esc(t('kioskView')) + '</button>' : '') +
      (role() ? '<button type="button" class="ks-quiet" id="kx-out">' + esc(t('exit')) + '</button>' : '') + '</div>';
    V.innerHTML = '<div class="kx ks' + (o.list ? ' list' : '') + '" lang="' + lang + '" data-kx-lang="' + lang + '">' +
      '<div class="ks-room kx-house" data-room="' + esc(o.room || '') + '" role="img" aria-label="' + esc(o.room ? t('room_' + o.room) : '') + '">' +
        '<div class="ks-clip"><img class="ks-still" src="/dollhouse/rooms/' + esc(o.room || 'pick') + '.jpg" alt="" decoding="async" draggable="false">' + (c ? '<i class="ks-tint" style="--ks-c:' + c.bg + '"></i>' : '') + '</div>' +
        '<img class="ks-logo" src="/logo/raw-logo-abyss.svg" alt="">' +
        photoHtml(o) +
      '</div>' +
      '<div class="ks-pane">' +
        '<div class="ks-top">' +
          (o.back ? '<button type="button" class="ks-i" id="kx-back" aria-label="' + esc(t('back')) + '">' + ICON.back + '</button>' : '') +
          '<div class="ks-prog">' + (o.count ? '<span class="kx-count" id="kx-count">' + esc(o.count) + '</span>' : '') + (o.code ? '<span class="ks-code" id="kx-code">' + esc(o.code) + '</span>' : '') +
            (p ? '<i class="ks-bar" aria-hidden="true"><b style="width:' + pct + '%"></b></i>' : '') + '</div>' +
          '<button type="button" class="ks-i" id="kx-lang" lang="' + (lang === 'hi' ? 'en' : 'hi') + '">' + esc(t('lang')) + '</button>' +
          (canSpeak() ? '<button type="button" class="ks-i" id="kx-speak" aria-label="' + esc(t('speak')) + '">' + ICON.speak + '</button>' : '') +
          (o.more ? '<button type="button" class="ks-i" id="kx-more-b" aria-label="' + esc(t('more')) + '" aria-expanded="false">' + ICON.dots + '</button>' : '') +
          '<button type="button" class="ks-i" id="kx-help" aria-label="' + esc(t('help')) + '" aria-expanded="false">' + ICON.help + '</button>' +
        '</div>' +
        '<h2 class="kx-say' + (o.alarm ? ' alarm' : '') + '" id="kx-say">' + esc(o.say || '') + '</h2>' +
        (o.sub ? '<div class="kx-sub" id="kx-sub">' + esc(o.sub) + '</div>' : '') +
        '<div class="ks-note" id="kx-note"></div>' +
        '<div class="kx-main">' + (o.body || '') + '</div>' +
        '<div class="ks-foot">' + (o.foot || '') + '</div>' +
        sheetHtml('kx-helptext', t('help'), helpInner) + (o.more ? sheetHtml('kx-more', t('more'), o.more) : '') +
      '</div></div>';
    var el = V.firstChild, clip = el.querySelector('.ks-clip'), still = el.querySelector('.ks-still');
    /* ONE main button, at the bottom of the pane. A step that did not name its own (foot) has it found: the one
     * big button of its body is moved down there. A submit button keeps its form by the form's id. A list of
     * jobs, and a step with several big buttons, keep theirs where they are. */
    if (o.foot == null && !o.list) {
      var gos = [].filter.call(el.querySelectorAll('.kx-main button.kx-go, .kx-main button.btn.p'), function (b) { return !b.closest('[hidden]'); });
      if (gos.length === 1) {
        var go = gos[0], fm = go.closest('form');
        if (fm && go.type === 'submit') { if (!fm.id) fm.id = 'ks-form'; go.setAttribute('form', fm.id); }
        go.classList.add('ks-go'); el.querySelector('.ks-foot').appendChild(go);
      }
    }
    var note = el.querySelector('.ks-note'); notes.forEach(function (n) { note.appendChild(n); }); takeToasts();
    if (kept && Date.now() - kept.at < 6000) {
      Object.keys(kept.v).forEach(function (id) { var f = el.querySelector('#' + id); if (f && !f.value) { f.value = kept.v[id]; f.dispatchEvent(new Event('input', { bubbles: true })); } });
    }
    kept = null;
    if (root.RaScan && root.RaScan.enhanceAll) root.RaScan.enhanceAll(el);
    still.addEventListener('error', function () { still.style.visibility = 'hidden'; });
    scrollTop0(V); layStage(el);
    if (o.room) want3D(clip, o.room);
    var q = function (sel) { return el.querySelector(sel); };
    var bk = q('#kx-back'); if (bk) bk.onclick = function () { o.back(); };
    q('#kx-lang').onclick = function () {
      // what the worker has typed stays typed: the step is drawn again in the other language, with it
      var v = {}; [].forEach.call(el.querySelectorAll('.kx-main input[id], .kx-main textarea[id]'), function (f) { if (f.value && f.type !== 'checkbox' && f.type !== 'radio') v[f.id] = f.value; });
      kept = { at: Date.now(), v: v };
      setLang(lang === 'hi' ? 'en' : 'hi'); if (o.redraw) o.redraw();
    };
    var sp = q('#kx-speak'); if (sp) sp.onclick = function () { speak((o.say || '') + '. ' + (o.sub || '') + ' ' + (o.spoken || '')); };
    var sheet = function (btn, sh, onOpen) {
      if (!btn || !sh) return;
      var set = function (open) { sh.hidden = !open; btn.setAttribute('aria-expanded', open ? 'true' : 'false'); if (open) { var x = sh.querySelector('[data-ks-close]'); if (x) x.focus(); if (onOpen) onOpen(); } else btn.focus(); };
      btn.onclick = function () { [].forEach.call(el.querySelectorAll('.ks-sheet'), function (o2) { if (o2 !== sh) o2.hidden = true; }); set(sh.hidden); };
      sh.querySelector('[data-ks-close]').onclick = function () { set(false); };
    };
    var ht = q('#kx-helptext');
    sheet(q('#kx-help'), ht, function () { speak(ht.querySelector('.ks-help-t').textContent); });
    sheet(q('#kx-more-b'), q('#kx-more'));
    [].forEach.call(ht.querySelectorAll('[data-kx-nav]'), function (b) { b.onclick = function () {
      var n = items[+b.getAttribute('data-kx-nav')]; ht.hidden = true; if (!n) return;
      // the screen they are on: back to its first step
      if (n[0] === cur && typeof loadView === 'function') loadView(); else if (typeof navTo === 'function') (root.navTo || navTo)(n[0]);
    }; });
    var f = q('#kx-full'); if (f) f.onclick = function () { setKioskView(false); };
    var vw = q('#kx-view'); if (vw) vw.onclick = function () { setKioskView(true); };
    // Exit is the shell's own sign-out: its button is in the rail, which the kiosk does not draw.
    var out = q('#kx-out'); if (out) out.onclick = function () { var b = document.getElementById('ra-kiosk-out') || document.getElementById('ra-logout'); if (b) b.click(); };
    return el;
  }
  /* The step is exactly the screen it has; the room is laid in its pane: one room, as large as the pane takes
   * (it may lose a little of its side walls, never its middle), and the big words are brought down only if
   * they would not fit on their line. */
  var ROOM_W = 16, ROOM_H = 12.9, ROOM_TOP = 0.04, ROOM_BOT = 0.9;
  function layStage(el) {
    if (!el || !document.body.contains(el)) return;
    var h = Math.floor(root.innerHeight - el.getBoundingClientRect().top - (kioskOn() ? 0 : bottomReserve()));
    if (el.scrollTop) el.scrollTop = 0;
    el.style.height = Math.max(320, h) + 'px';
    el.classList.toggle('tall', root.innerWidth < 700 || root.innerWidth < root.innerHeight);
    /* The room FILLS its pane: it is scaled until it covers the pane (as a photograph is with "cover"), centred,
     * and what does not fit is cut at the pane's edge. So there is never a bar beside it or a band under it. */
    var pane = el.querySelector('.ks-room'), clip = el.querySelector('.ks-clip'), pw = pane.clientWidth, ph = pane.clientHeight;
    if (pw && ph) {
      // ROOM_TOP..ROOM_BOT is the part of the room's box that must be seen: under it is the strip that names the
      // station (the screen says that already) and over it the ceiling's edge.
      var k = Math.max(pw / ROOM_W, ph / (ROOM_H * (ROOM_BOT - ROOM_TOP))), cw = Math.ceil(ROOM_W * k), ch = Math.ceil(ROOM_H * k);
      clip.style.width = cw + 'px'; clip.style.height = ch + 'px'; clip.style.left = Math.round((pw - cw) / 2) + 'px';
      clip.style.top = Math.round((ph - ch * (ROOM_BOT - ROOM_TOP)) / 2 - ch * ROOM_TOP) + 'px';
    }
    [].forEach.call(el.querySelectorAll('[data-ks-fit]'), function (n) {
      n.style.fontSize = ''; var size = parseFloat(root.getComputedStyle(n).fontSize), min = +n.getAttribute('data-ks-fit') || 48, box = n.parentNode;
      while (size > min && n.scrollWidth > box.clientWidth + 1) { size = Math.max(min, Math.floor(size * 0.92)); n.style.fontSize = size + 'px'; }
    });
  }

  // a turned tablet or a resized window: the step is laid again for the screen it now has
  root.addEventListener('resize', function () { var el = document.querySelector('#ra-view .ks'); if (el) layStage(el); });

  /** A good scan: a big green tick and the success sound, then it moves on by itself. */
  function good(V, then, word) {
    var el = V.querySelector('.ks-pane') || V.querySelector('.kx-fit') || V.querySelector('.kx');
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
    var el = V.querySelector('.ks-pane') || V.querySelector('.kx-fit') || V.querySelector('.kx');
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

  api.stage = stage; api.layStage = layStage; api.frame = frame; api.fit = fitStep; api.openMenu = openMenu; api.kioskOn = kioskOn; api.setKioskView = setKioskView; api.isFloorRole = isFloorRole; api.syncView = syncView; api.good = good; api.flash = flash; api.badHtml = badHtml; api.badSound = badSound; api.speak = speak; api.houseHtml = houseHtml; api.placeStill = placeStill;
  api.ROOMS = ROOMS; api.sceneState = function () { return sceneState; };
  return api;
});
