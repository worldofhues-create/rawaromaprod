/* RAW AROMA — ws-product-setup module (MAP-RP-3, MAP-RP-4): the steps between "a product or an
 * ingredient is on file" and "a batch can use it", each opened by the product's own code.
 *
 *   Packing lists     one row per product, how many of its packs have a list. A product opens a sheet:
 *                     each pack with its bottle, cap, label and carton, the quantity per pack, and
 *                     whether the line is in use. Lines are added and changed through the routes the
 *                     Packaging materials list has always used.
 *   Quality spec      #/qc/product-test-specs/<code> opens that product's spec; when Ruh has drafted
 *                     one that nobody has decided, it says so first.
 *   What is missing   after a new ingredient or product is saved, and on Factory setup: what it still
 *                     lacks and the button that enters it. It stays saved; a batch waits for the rest.
 *
 * Plain classic script, loaded after ws-formula-setup.js: uses shell.js's globals and ws-mfg.js's
 * openCoaSpec. Nothing here decides a permission: the server re-checks every call.
 */
'use strict';
(function () {
  function err(res, fallback) { return (res && res.json && res.json.error && res.json.error.message) || fallback; }
  function data(res) { return (res && res.json && res.json.data) || null; }
  function chip(tone, text) { return '<span class="chip ' + tone + '"><i class="dot"></i>' + escHtml(text) + '</span>'; }
  function btn(attrs, label, cls) { return '<button type="button" class="btn ' + (cls || 'sm') + '" ' + attrs + '>' + label + '</button>'; }
  function hasScreen(key) { return !!ROLES[st.role] && ROLES[st.role].nav.some(function (n) { return n[0] === key; }); }
  var LIST = '/v1/factory-setup/packing-lists', WRITE = 'packaging:packaging_bom_master:write';
  var OFF = 'Can\'t connect. Try again.';

  ['superadmin', 'packaging'].forEach(function (role) {
    var R = ROLES[role]; if (!R || R.nav.some(function (n) { return n[0] === 'packlists'; })) return;
    R.nav.push(['packlists', 'Packing lists', 'tree', '__packinglists__']);
  });

  /* ── Packing lists: the screen ─────────────────────────────────────────────────────── */
  async function viewLists(item, V) {
    V.innerHTML = '<div class="loading">Loading…</div>';
    var asked = st.ref; st.ref = ''; // opened once: saving a line redraws this list, not the sheet over itself
    if (asked) openPackingList(asked);
    var res;
    try { res = await tunnel(LIST); } catch (e) { V.innerHTML = errBox(OFF); return; }
    if (st.nav !== 'packlists') return;
    if (res.status >= 400) { V.innerHTML = errBox(err(res, 'Packing lists are not available right now.')); return; }
    var all = data(res) || [], done = all.filter(function (p) { return p.packsListed >= p.packs; }).length;
    V.innerHTML = '<div class="stats">' + kpi('bottle', String(all.length), 'Products with packs') + kpi('tree', done + ' / ' + all.length, 'Every pack listed') + '</div>' +
      '<div class="card"><div class="card-hd"><h2>Packing lists</h2><span class="n" id="pl-count"></span><input id="pl-search" class="fld" placeholder="Search" aria-label="Search" style="max-width:220px;margin-left:auto"></div><div id="pl-rows"></div></div>';
    function paint() {
      var q = $('pl-search').value.trim().toLowerCase();
      var hit = all.filter(function (p) { return !q || ((p.productCode || '') + ' ' + (p.productName || '')).toLowerCase().indexOf(q) >= 0; }), shown = hit.slice(0, 200);
      $('pl-count').textContent = hit.length > shown.length ? 'first ' + shown.length + ' of ' + hit.length + ', search to find one' : hit.length + ' of ' + all.length;
      $('pl-rows').innerHTML = shown.length ? '<div style="overflow-x:auto"><table><thead><tr><th>Product</th><th>Name</th><th>Packs listed</th><th class="r">Open</th></tr></thead><tbody>' + shown.map(function (p) {
        return '<tr><td>' + escHtml(p.productCode || '') + '</td><td>' + escHtml(p.productName || '') + '</td><td>' + chip(p.packsListed >= p.packs ? 'g' : 'a', p.packsListed + ' of ' + p.packs) + '</td><td class="r">' + btn('data-open="' + escHtml(p.productCode || '') + '"', 'Packing list') + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '<div class="empty"><h3>Nothing found</h3><p>' + (all.length ? 'No product has that code or name.' : 'No product has a pack yet.') + '</p></div>';
      [].forEach.call($('pl-rows').querySelectorAll('[data-open]'), function (b) { b.onclick = function () { openPackingList(b.getAttribute('data-open')); }; });
    }
    $('pl-search').oninput = paint; paint();
  }

  /* ── one product's packing list ────────────────────────────────────────────────────── */
  async function openPackingList(code) {
    var res;
    try { res = await tunnel(LIST + '?code=' + encodeURIComponent(code)); } catch (e) { toast(OFF, 'bad'); return; }
    if (res.status >= 400) { toast(err(res, 'That packing list did not open. Try again.'), 'bad'); return; }
    var p = data(res), write = can(WRITE);
    var m = openSheet({ id: 'pl-sheet', style: 'max-width:640px', title: 'Packing list', meta: escHtml(p.productCode || '') + (p.productName ? ' · ' + escHtml(p.productName) : ''), body: '<div id="pl-body"></div>' });
    var changed = false;
    async function reload() {
      changed = true;
      try { var r = await tunnel(LIST + '?code=' + encodeURIComponent(code)); if (r.status < 400) { p = data(r); draw(); } else toast(err(r, OFF), 'bad'); } catch (e) { toast(OFF, 'bad'); }
      if (st.nav === 'packlists' || st.nav === 'factorysetup') loadView();
    }
    function save(path, method, body, ok) {
      return tunnel(path, { method: method, body: body }).then(function (r) {
        if (r.status >= 400) { toast(err(r, 'Not saved. Try again.'), 'bad'); return false; }
        toast(ok, 'good'); reload(); return true;
      }).catch(function () { toast(OFF, 'bad'); return false; });
    }
    function qtyOf(input) { var n = Number(input.value); return input.value.trim() !== '' && isFinite(n) && n > 0 ? n : null; }
    function draw() {
      var host = m.sheet.querySelector('#pl-body'); if (!host) return;
      host.innerHTML = (p.packs.length ? p.packs.map(function (k) {
        var live = k.lines.filter(function (l) { return String(l.status || 'ACTIVE').toUpperCase() === 'ACTIVE'; }).length;
        return '<section style="margin-bottom:var(--s-base)"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px"><strong>' + escHtml(k.packSize || 'Whole product') + '</strong><span class="t-cap">' + escHtml(k.skuCode || '') + '</span>' + (live ? '' : chip('a', 'No list yet')) + '</div>' +
          (k.lines.length ? '<div style="overflow-x:auto"><table><thead><tr><th>Item</th><th>Per pack</th><th>In use</th></tr></thead><tbody>' + k.lines.map(function (l) {
            var on = String(l.status || 'ACTIVE').toUpperCase() === 'ACTIVE', name = l.itemName || l.itemCode || 'An item no longer on file';
            return '<tr><td>' + escHtml(name) + '</td><td>' + (write ? '<input class="fld" type="number" min="0" step="any" style="width:90px" data-qty="' + escHtml(l.packagingBomId) + '" value="' + escHtml(l.requiredQty == null ? '' : l.requiredQty) + '" aria-label="' + escHtml(name) + ' per pack">' : escHtml(l.requiredQty == null ? 'Not set' : l.requiredQty)) + '</td>' +
              '<td>' + (write ? '<label style="display:inline-flex;gap:6px;align-items:center;min-height:44px"><input type="checkbox" data-use="' + escHtml(l.packagingBomId) + '"' + (on ? ' checked' : '') + '><span>' + (on ? 'Yes' : 'No') + '</span></label>' : chip(on ? 'g' : 'n', on ? 'Yes' : 'No')) + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '') + '</section>';
      }).join('') : '<p class="t-cap">This product has no pack in use yet. Add a pack size first (Packaging, Pack sizes).</p>') +
        (write && p.packs.length ? '<form id="pl-add" style="display:flex;flex-direction:column;gap:12px"><label style="display:flex;flex-direction:column;gap:5px">' + fLabel('Pack', true) + '<select id="pl-pack" class="fld">' + p.packs.map(function (k) { return '<option value="' + escHtml(k.productSkuId) + '">' + escHtml((k.packSize ? k.packSize + ' · ' : '') + k.skuCode) + '</option>'; }).join('') + '</select></label>' +
          '<label style="display:flex;flex-direction:column;gap:5px">' + fLabel('Bottle, cap, label or carton', true) + '<select id="pl-item" class="fld"><option value="">Loading…</option></select></label>' +
          '<label style="display:flex;flex-direction:column;gap:5px">' + fLabel('How many in one pack', true) + '<input id="pl-qty" class="fld" type="number" min="0" step="any" value="1"></label>' +
          '<div id="pl-err" role="alert" style="min-height:16px;color:var(--red);font-weight:var(--w-med)"></div><button type="submit" class="btn p" style="justify-content:center">Add to the list</button>' +
          '<div class="t-cap">Not in the list? Add it in Materials with the word NONE as its CAS number, so it can be bought and received.</div></form>' : '');
      if (!write) return;
      [].forEach.call(host.querySelectorAll('[data-qty]'), function (i) { i.onchange = function () { var n = qtyOf(i); if (n === null) { toast('The quantity must be more than zero.', 'bad'); return; } save('/v1/masters/packaging-boms/' + i.getAttribute('data-qty'), 'PATCH', { requiredQty: n }, 'Saved'); }; });
      [].forEach.call(host.querySelectorAll('[data-use]'), function (i) { i.onchange = function () { save('/v1/masters/packaging-boms/' + i.getAttribute('data-use'), 'PATCH', { status: i.checked ? 'ACTIVE' : 'INACTIVE' }, i.checked ? 'In use' : 'Switched off').then(function (ok) { if (!ok) i.checked = !i.checked; }); }; });
      var form = host.querySelector('#pl-add'); if (!form) return;
      // A packing item is on one of two lists: the packing items imported from a sheet, or the materials bought and received.
      Promise.all([fkRows('/v1/packaging-materials'), fkRows('/v1/materials')]).then(function (rs) {
        var sel = host.querySelector('#pl-item'); if (!sel) return;
        var opts = function (rows, id, name, code) { return rows.filter(function (r) { return String(r.status || 'ACTIVE').toUpperCase() !== 'INACTIVE'; }).map(function (r) { return '<option value="' + escHtml(r[id]) + '">' + escHtml((r[name] || '') + (r[code] ? ' · ' + r[code] : '')) + '</option>'; }).join(''); };
        var failed = rs[0].error || rs[1].error; if (failed) host.querySelector('#pl-err').textContent = failed;
        sel.innerHTML = '<option value="">Select…</option><optgroup label="Packing items">' + opts(rs[0].rows, 'packagingMaterialId', 'packagingMaterialName', 'packagingMaterialCode') + '</optgroup><optgroup label="Materials">' + opts(rs[1].rows, 'materialId', 'materialName', 'materialCode') + '</optgroup>';
      });
      form.onsubmit = function (e) {
        e.preventDefault();
        var say = host.querySelector('#pl-err'), item = host.querySelector('#pl-item').value, pack = host.querySelector('#pl-pack').value, n = qtyOf(host.querySelector('#pl-qty'));
        if (!item) { say.textContent = 'Pick the item.'; return; }
        if (n === null) { say.textContent = 'The quantity must be more than zero.'; return; }
        say.textContent = ''; save('/v1/packaging-boms', 'POST', { productSkuId: pack, packagingMaterialId: item, requiredQty: n }, 'Added to the list');
      };
    }
    draw();
  }

  /* ── one product's quality spec, by its code ───────────────────────────────────────── */
  async function openQualitySpec(code) {
    var res;
    try { res = await tunnel('/v1/product-qc-specs?code=' + encodeURIComponent(code)); } catch (e) { toast(OFF, 'bad'); return; }
    if (res.status >= 400) { toast(err(res, 'That spec did not open. Try again.'), 'bad'); return; }
    var row = (data(res) || [])[0];
    if (!row) { toast('The factory has no product with the code ' + code + '.', 'bad'); return; }
    if (!can('production:product_qc_spec:write')) {
      openSheet({ title: 'Quality spec', meta: escHtml(row.productCode || ''), body: '<p>' + (row.productQcSpecId ? 'Specific gravity ' + escHtml(row.sgMin) + ' to ' + escHtml(row.sgMax) + ', flash point ' + escHtml(row.flashPointMinC) + ' to ' + escHtml(row.flashPointMaxC) + ' °C, shelf life ' + escHtml(row.shelfLifeMonths) + ' months.' : 'No quality spec yet. Quality control adds it.') + '</p>' });
      return;
    }
    if (!row.productQcSpecId) {
      var dr = null; try { dr = await tunnel('/v1/factory-setup/qc-proposals'); } catch (e) { dr = null; }
      var draft = dr && dr.status < 400 && (data(dr) || []).filter(function (d) { return d.productId === row.productId; })[0];
      if (draft && hasScreen('factorysetup')) {
        var m = openSheet({ title: 'Quality spec', meta: escHtml(row.productCode || ''), body: '<p>Rooh has drafted this spec and it waits for a decision.</p><div style="display:flex;gap:8px;flex-wrap:wrap">' + btn('id="qs-draft"', 'See the draft', 'p') + btn('id="qs-own"', 'Enter it myself', '') + '</div>' });
        $('qs-draft').onclick = function () { m.close(); navTo('factorysetup', draft.setupProposalId); };
        $('qs-own').onclick = function () { m.close(); openCoaSpec(row); };
        return;
      }
    }
    openCoaSpec(row);
  }

  /* ── what a new ingredient or product still lacks ──────────────────────────────────── */
  var MATERIAL = { cas: 'CAS number (NONE for a blend or a packing item)', density: 'Density: it is kept in litres and a recipe is weighed' };
  var PRODUCT = {
    pack: ['A pack size', 'Add a pack size', 'packaging:product_sku:write', function (p) { openCreate('/v1/product-skus'); var s = document.querySelector('#ra-cform [data-name="skuCode"]'); if (s) s.value = p.productCode || ''; }],
    recipe: ['A recipe', 'Open Formula setup', 'packaging:product_formula_link:read', function () { navTo('formulasetup'); }, 'formulasetup'],
    recipe_approval: ['The recipe\'s approval, with every ingredient in use', null, null, null],
    spec: ['A quality spec', 'Enter the spec', 'production:product_qc_spec:write', function (p) { openQualitySpec(p.productCode); }],
    packing_list: ['A packing list for every pack', 'Open the packing list', 'packaging:packaging_bom_master:read', function (p) { openPackingList(p.productCode); }]
  };
  var WHO = { pack: 'Packaging adds it.', recipe: 'The owner or production links it.', recipe_approval: 'Approved in the Vault.', spec: 'Quality control enters it.', packing_list: 'Packaging writes it.' };
  function mayDo(k) { var s = PRODUCT[k]; return !!s[3] && can(s[2]) && (!s[4] || hasScreen(s[4])); }
  function productSteps(p) {
    return p.missing.map(function (k) {
      var s = PRODUCT[k]; if (!s) return '';
      return '<li style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0"><span style="flex:1;min-width:150px">' + escHtml(s[0]) + (k === 'packing_list' && p.packs ? ' (' + p.packsListed + ' of ' + p.packs + ' done)' : k === 'spec' && p.drafted ? ' (Rooh\'s draft waits)' : '') + '</span>' +
        (mayDo(k) ? btn('data-step="' + k + '" data-pid="' + escHtml(p.productId) + '"', escHtml(s[1])) : '<span class="t-cap">' + escHtml(WHO[k]) + '</span>') + '</li>';
    }).join('');
  }
  function wireSteps(host, products, before) {
    [].forEach.call(host.querySelectorAll('[data-step]'), function (b) {
      b.onclick = function () { var p = products.filter(function (x) { return x.productId === b.getAttribute('data-pid'); })[0]; if (before) before(); if (p) PRODUCT[b.getAttribute('data-step')][3](p); };
    });
  }
  function materialList(missing) { return missing.map(function (k) { return '<li>' + escHtml(MATERIAL[k] || k) + '</li>'; }).join(''); }
  async function finishMaterial(id) {
    try { var r = await tunnel('/v1/materials/' + id); if (r.status >= 400 || !data(r)) { toast(err(r, OFF), 'bad'); return; } openEdit('/v1/materials', data(r)); } catch (e) { toast(OFF, 'bad'); }
  }
  /** After a create or an edit: say what is still missing, and offer the step. */
  async function afterSave(endpoint, row) {
    if (!row) return;
    if (endpoint === '/v1/materials' && (row.missing || []).length) {
      var id = row.materialId || row.material_id, write = can('masterdata:material:write');
      var m = openSheet({ title: 'Saved, not finished', meta: escHtml(row.materialName || row.material_name || ''), body: '<p>No batch can use it until this is entered:</p><ul id="mg-list" style="margin:0;padding-left:18px">' + materialList(row.missing) + '</ul>' + (write ? '<div style="display:flex;gap:8px;flex-wrap:wrap">' + btn('id="mg-now"', 'Enter it now', 'p') + btn('id="mg-later"', 'Later', '') + '</div>' : '') });
      if (write) { $('mg-now').onclick = function () { m.close(); finishMaterial(id); }; $('mg-later').onclick = m.close; }
    }
    if (endpoint === '/v1/products' && row.productId) {
      var res; try { res = await tunnel('/v1/factory-setup/gaps?productId=' + row.productId); } catch (e) { return; }
      var p = res.status < 400 && data(res) && (data(res).products || [])[0];
      if (!p || !p.missing.length) return;
      var s = openSheet({ title: 'Saved, not finished', meta: escHtml(p.productCode || ''), body: '<p>It cannot be made and packed until it has:</p><ul id="pg-list" style="margin:0;padding:0;list-style:none">' + productSteps(p) + '</ul>' });
      wireSteps(s.sheet, [p], s.close);
    }
  }

  /** The same, for everything unfinished, on the Factory setup checklist. */
  async function renderGaps(host) {
    var res; try { res = await tunnel('/v1/factory-setup/gaps'); } catch (e) { return; }
    if (res.status >= 400 || !document.body.contains(host)) return; // a role that reads neither: the checklist stands without it
    var g = data(res) || {}, mats = g.materials || [], prods = g.products || [];
    if (!mats.length && !prods.length) { host.innerHTML = ''; return; }
    var more = function (shown, total) { return total > shown ? ' · the newest ' + shown + ' are shown' : ''; };
    host.innerHTML = (mats.length ? '<div class="card" id="sg-materials"><div class="card-hd"><h2>Ingredients saved unfinished</h2><span class="n">' + g.materialTotal + ' · no batch can use them yet' + more(mats.length, g.materialTotal) + '</span></div><div class="card-bd"><div style="overflow-x:auto"><table><thead><tr><th>Ingredient</th><th>Missing</th><th class="r">Finish</th></tr></thead><tbody>' + mats.map(function (r) {
      return '<tr><td>' + escHtml((r.materialName || '') + (r.materialCode ? ' · ' + r.materialCode : '')) + '</td><td><ul style="margin:0;padding-left:18px">' + materialList(r.missing) + '</ul></td><td class="r">' + (can('masterdata:material:write') ? btn('data-finish="' + escHtml(r.materialId) + '"', 'Enter it') : '') + '</td></tr>';
    }).join('') + '</tbody></table></div></div></div>' : '') +
      (prods.length ? '<div class="card" id="sg-products"><div class="card-hd"><h2>Products with steps left</h2><span class="n">' + g.productTotal + more(prods.length, g.productTotal) + '</span></div><div class="card-bd">' + prods.map(function (p) {
        return '<details style="border-top:1px solid var(--line);padding:8px 0"><summary style="cursor:pointer;min-height:32px"><strong>' + escHtml(p.productCode || '') + '</strong> ' + escHtml(p.productName || '') + ' <span class="t-cap">' + p.missing.length + ' to do</span></summary><ul style="margin:0;padding:0;list-style:none">' + productSteps(p) + '</ul>' + (p.vaultAnswered ? '' : '<p class="t-cap">The Vault did not say whether its recipe is approved.</p>') + '</details>';
      }).join('') + '</div></div>' : '');
    [].forEach.call(host.querySelectorAll('[data-finish]'), function (b) { b.onclick = function () { finishMaterial(b.getAttribute('data-finish')); }; });
    wireSteps(host, prods, null);
  }

  ACTIONS['/v1/materials'] = (ACTIONS['/v1/materials'] || []).concat([
    { label: 'Finish', perm: 'masterdata:material:write', tone: 'accent', when: function (r) { return r.status === 'UNFINISHED'; }, run: function (r) { finishMaterial(r.materialId); } }
  ]);
  window.RA.openRef = { '/v1/product-qc-specs': openQualitySpec };
  window.RA.afterSave = afterSave;
  window.RA.renderGaps = renderGaps;
  window.RA.registerViews({ __packinglists__: viewLists });
})();
