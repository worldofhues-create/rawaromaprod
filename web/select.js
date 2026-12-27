/* OWN-SELECT: the console draws its own list for every <select>.
 *
 * The browser's own dropdown looked different on each device: grey system text over the dark kiosk on the
 * desktop, a full-screen wheel on a tablet. The <select> itself stays in the page, so every screen keeps
 * reading `.value`, `change` still fires, labels still point at it and a screen reader still names it. Only
 * the list it opens is ours. The listeners sit on the document, so a select drawn later needs no set-up.
 *
 * Focus never leaves the <select>: a sheet's Tab trap and Escape go on working, and the list closes first. */
(function () {
  'use strict';
  var open = null, touch = null, seq = 0;

  function selectOf(e) {
    var t = e.target; t = t && t.closest ? t.closest('select') : null;
    return t && !t.disabled && !t.multiple && t.size < 2 ? t : null;
  }
  function rows() { return [].slice.call(open.box.querySelectorAll('[role="option"]')); }

  function mark(i) {
    var all = rows(); if (!all[i]) return;
    all.forEach(function (r, n) { r.classList.toggle('on', n === i); });
    open.at = i; open.sel.setAttribute('aria-activedescendant', all[i].id);
    all[i].scrollIntoView({ block: 'nearest' });
  }
  function move(step) {
    var all = rows(), i = open.at + step;
    while (all[i] && all[i].getAttribute('aria-disabled') === 'true') i += step;
    if (all[i]) mark(i);
  }
  function close() {
    if (!open) return;
    var s = open.sel; open.box.remove(); open = null;
    s.removeAttribute('aria-expanded'); s.removeAttribute('aria-controls'); s.removeAttribute('aria-activedescendant');
  }
  function choose(i) {
    var s = open.sel, o = s.options[i];
    if (!o || rows()[i].getAttribute('aria-disabled') === 'true') return;
    var changed = s.selectedIndex !== i;
    close(); s.focus();
    if (!changed) return;
    s.selectedIndex = i;
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function place() {
    var r = open.sel.getBoundingClientRect(), b = open.box, gap = 6, edge = 8;
    var below = innerHeight - r.bottom - gap - edge, above = r.top - gap - edge;
    var up = below < Math.min(b.scrollHeight, 220) && above > below;
    b.style.minWidth = r.width + 'px'; b.style.maxHeight = Math.min(360, up ? above : below) + 'px';
    b.style.left = Math.max(edge, Math.min(r.left, innerWidth - b.offsetWidth - edge)) + 'px';
    b.style.top = (up ? r.top - gap - b.offsetHeight : r.bottom + gap) + 'px';
  }
  function show(s) {
    if (open && open.sel === s) { close(); return; }
    close(); s.focus();
    var box = document.createElement('div'), id = 'ra-sel-' + (++seq), group = null;
    box.className = 'ra-sel'; box.id = id; box.setAttribute('role', 'listbox');
    var name = s.getAttribute('aria-label') || (s.labels && s.labels[0] && s.labels[0].textContent) || '';
    if (name) box.setAttribute('aria-label', name.trim());
    [].forEach.call(s.options, function (o, i) {
      var g = o.parentNode.tagName === 'OPTGROUP' ? o.parentNode : null;
      if (g && g !== group) {
        var h = document.createElement('div'); h.className = 'ra-sel-g'; h.setAttribute('role', 'presentation');
        h.textContent = g.label; box.appendChild(h);
      }
      group = g;
      var d = document.createElement('div');
      d.id = id + '-' + i; d.className = 'ra-sel-o'; d.setAttribute('role', 'option');
      d.setAttribute('aria-selected', String(i === s.selectedIndex));
      if (o.disabled || (g && g.disabled)) d.setAttribute('aria-disabled', 'true');
      if (o.hidden) d.hidden = true;
      d.textContent = o.text || '\u00a0';
      d.addEventListener('click', function () { choose(i); });
      d.addEventListener('mousemove', function () { if (open && open.at !== i && !o.disabled) mark(i); });
      box.appendChild(d);
    });
    // The list must not take focus from the select, or the sheet behind it would lose its place.
    box.addEventListener('mousedown', function (e) { e.preventDefault(); });
    document.body.appendChild(box);
    open = { sel: s, box: box, at: -1, typed: '', when: 0 };
    s.setAttribute('aria-expanded', 'true'); s.setAttribute('aria-controls', id);
    place(); if (s.selectedIndex >= 0) mark(s.selectedIndex);
  }
  function type(ch) {
    var now = Date.now(); open.typed = (now - open.when > 700 ? '' : open.typed) + ch.toLowerCase(); open.when = now;
    var i = rows().findIndex(function (r) { return r.textContent.trim().toLowerCase().indexOf(open.typed) === 0; });
    if (i >= 0) mark(i);
  }

  // Preventing the press is what keeps the browser's own list shut.
  document.addEventListener('mousedown', function (e) {
    var s = selectOf(e);
    if (s) { if (e.button === 0) { e.preventDefault(); show(s); } return; }
    if (open && !open.box.contains(e.target)) close();
  }, true);
  // A tap opens it; a swipe that starts on the field still scrolls the page.
  document.addEventListener('touchstart', function (e) {
    var p = e.touches[0]; touch = { x: p.clientX, y: p.clientY };
    if (open && !selectOf(e) && !open.box.contains(e.target)) close();
  }, { capture: true, passive: true });
  document.addEventListener('touchend', function (e) {
    var s = selectOf(e), p = e.changedTouches[0];
    if (!s || !touch || Math.abs(p.clientX - touch.x) > 10 || Math.abs(p.clientY - touch.y) > 10) return;
    e.preventDefault(); show(s);
  }, { capture: true, passive: false });
  // On window, so it runs before a sheet's own Escape (that one listens on the document).
  window.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.metaKey) return;
    if (!open) {
      var s = selectOf(e);
      if (s && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); e.stopPropagation(); show(s); }
      return;
    }
    if (e.key === 'Tab') { close(); return; }
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Home') { open.at = -1; move(1); }
    else if (e.key === 'End') { open.at = rows().length; move(-1); }
    else if (e.key === 'Enter' || (e.key === ' ' && !open.typed)) choose(open.at);
    else if (e.key === 'Escape') close();
    else if (e.key.length === 1) type(e.key);
    else return;
    e.preventDefault(); e.stopPropagation();
  }, true);
  window.addEventListener('scroll', function (e) { if (open && !open.box.contains(e.target)) close(); }, true);
  window.addEventListener('resize', close);
  window.addEventListener('hashchange', close); window.addEventListener('popstate', close);
})();
