'use strict';

/**
 * The browser call page's one script, written into the page and allowed by its hash in the content policy, so no
 * other script can run there (meeting text is escaped, and an inline handler or a second script is refused). It
 * reads nothing of the call but the recording's link on Copy link and, for Copy transcript, the lines on the page.
 * Each part is a function of its own, written into the page as its source; a part finds nothing to do on a page
 * without its controls.
 */

const crypto = require('crypto');

/** Light or Dark from the header's menu is kept for every call's page (System needs nothing kept). */
function theme() {
  var key = 'callmd-theme';
  try {
    var saved = localStorage.getItem(key);
    var radio = saved && document.getElementById('theme-' + saved);
    if (radio) radio.checked = true;
  } catch (e) { /* storage refused: the menu still works for this page */ }
  document.addEventListener('change', function (e) {
    if (e.target && e.target.name === 'theme') {
      try { localStorage.setItem(key, e.target.value); } catch (x) { /* as above */ }
    }
  });
}

/** Copies text, with the old way for a browser that refuses the clipboard to a file page. */
function copier() {
  function fallback(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    area.remove();
    return ok;
  }
  window.callmdCopy = function (text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).catch(function () { if (!fallback(text)) throw new Error('copy'); });
    return fallback(text) ? Promise.resolve() : Promise.reject(new Error('copy'));
  };
  /** A copy button says Copied (or that it couldn't) for two seconds, out loud too. */
  window.callmdCopied = function (button, status, state, said) {
    button.dataset.state = state;
    if (status) status.textContent = said;
    clearTimeout(button.copiedTimer);
    button.copiedTimer = setTimeout(function () {
      delete button.dataset.state;
      if (status) status.textContent = '';
    }, 2000);
  };
}

/** Copy recording link: the recording's player link, written into the button by the page. */
function copyLink() {
  var button = document.querySelector('.top-open[data-copy]');
  if (!button) return;
  var status = document.getElementById('link-copy-status');
  // The tip lines up with the button's end; when the header wraps and the button sits at the start, with its start.
  var tip = document.getElementById('copy-tip');
  var wrap = button.parentElement;
  function placeTip() {
    if (!tip) return;
    tip.classList.remove('tip-start');
    if (tip.getBoundingClientRect().left < 8) tip.classList.add('tip-start');
  }
  if (wrap) { wrap.addEventListener('mouseenter', placeTip); wrap.addEventListener('focusin', placeTip); }
  // Shown while the window changes size (kept open by focus or the pointer): placed again.
  window.addEventListener('resize', function () { if (tip && getComputedStyle(tip).display !== 'none') placeTip(); });
  button.addEventListener('click', function () {
    window.callmdCopy(button.dataset.copy).then(
      function () { window.callmdCopied(button, status, 'done', 'Recording link copied'); },
      function () { window.callmdCopied(button, status, 'fail', 'Couldn’t copy the link'); }
    );
  });
}

/** Offline, the player has nothing to show: it says so, and loads again once the computer is back online. */
function offlinePlayer() {
  var note = document.getElementById('player-msg');
  var frame = document.querySelector('.player iframe');
  if (!note || !frame) return;
  var wasOff = false;
  function off() {
    wasOff = true;
    note.textContent = '';
    var head = document.createElement('b');
    head.textContent = 'You’re offline';
    note.appendChild(head);
    note.appendChild(document.createTextNode('The recording will load when you’re back online.'));
  }
  window.addEventListener('offline', off);
  window.addEventListener('online', function () {
    note.textContent = '';
    if (wasOff) {
      wasOff = false;
      frame.src = frame.src;
    }
  });
  if (navigator.onLine === false) off();
}

/** Ask Claude opens the Claude app: when nothing took the page's place within a moment, the card says how to get it. */
function askFallback() {
  var note = document.getElementById('ask-fallback');
  if (!note) return;
  document.addEventListener('click', function (e) {
    var link = e.target.closest && e.target.closest('a[href^="claude:"]');
    if (!link) return;
    var left = false;
    var away = function () { left = true; };
    window.addEventListener('blur', away);
    document.addEventListener('visibilitychange', away);
    setTimeout(function () {
      window.removeEventListener('blur', away);
      document.removeEventListener('visibilitychange', away);
      if (left) return;
      note.textContent = 'Claude didn’t open? It needs the Claude desktop app. ';
      var get = document.createElement('a');
      get.href = 'https://claude.ai/download';
      get.target = '_blank';
      get.rel = 'noopener noreferrer';
      get.textContent = 'Download Claude';
      note.appendChild(get);
    }, 1500);
  });
}

/** The Connect menu opens under its button (or above it, near the bottom of the window), and stays with it. */
function connectMenu() {
  var menu = document.getElementById('connect-menu');
  var button = document.querySelector('[popovertarget="connect-menu"]');
  if (!menu || !button) return;
  function place() {
    var r = button.getBoundingClientRect();
    var h = menu.offsetHeight;
    var w = menu.offsetWidth;
    var top = r.bottom + 6;
    if (top + h > innerHeight - 8 && r.top - 6 - h > 8) top = r.top - 6 - h;
    menu.style.inset = 'auto';
    menu.style.margin = '0';
    menu.style.top = top + 'px';
    menu.style.left = Math.min(Math.max(8, r.right - w), innerWidth - w - 8) + 'px';
  }
  menu.addEventListener('toggle', function (e) { if (e.newState === 'open') place(); });
  var again = function () { if (menu.matches(':popover-open')) place(); };
  window.addEventListener('scroll', again, { passive: true });
  window.addEventListener('resize', again);
}

/**
 * The tab bar follows the scroll: the tab of the section under the bar is raised, and kept in view on a narrow
 * window. A tab clicked stays raised until you scroll yourself; at the bottom of the page, the first section shown
 * under the bar wins, as the page can scroll no further to bring it up.
 */
function tabSpy() {
  var nav = document.querySelector('.jump');
  if (!nav) return;
  var links = [].slice.call(nav.querySelectorAll('a'));
  var list = nav.querySelector('ul');
  var targets = links.map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); });
  var current = -1;
  var pinned = -1;
  var FADE = 24;
  var queued = false;
  // Marks the tab being read. The row scrolls to it when the tab changes, or when asked to (a click on it, even the
  // same one); otherwise a sideways swipe of the row is left where the person put it.
  function raise(i, reveal) {
    var changed = i !== current;
    if (changed) {
      current = i;
      links.forEach(function (a, k) {
        if (k === i) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      });
    }
    if (changed || reveal) clear();
  }
  // The tab being read stays clear of the row's edges and their fade (FADE px), never half hidden under it.
  function clear() {
    if (current < 0) return fade();
    var lr = list.getBoundingClientRect();
    var ar = links[current].getBoundingClientRect();
    if (ar.left < lr.left + FADE) list.scrollLeft += ar.left - lr.left - FADE - 4;
    else if (ar.right > lr.right - FADE) list.scrollLeft += ar.right - lr.right + FADE + 4;
    fade();
  }
  // The row scrolls sideways when its tabs don't fit: a fade on the side that has more, none when they all show.
  function fade() {
    var max = list.scrollWidth - list.clientWidth;
    list.classList.toggle('fade-start', max > 1 && list.scrollLeft > 1);
    list.classList.toggle('fade-end', max > 1 && list.scrollLeft < max - 1);
  }
  function spy() {
    queued = false;
    if (pinned >= 0) { raise(pinned); return; }
    var below = nav.getBoundingClientRect().bottom;
    var i = 0;
    targets.forEach(function (t, k) { if (t && t.getBoundingClientRect().top <= below + 32) i = k; });
    var root = document.scrollingElement;
    if (root.scrollTop > 0 && root.scrollTop + innerHeight >= root.scrollHeight - 2) {
      for (var k = i + 1; k < targets.length; k += 1) {
        var top = targets[k] && targets[k].getBoundingClientRect().top;
        if (top > below && top < innerHeight) { i = k; break; }
      }
    }
    raise(i);
  }
  function soon() {
    if (!queued) { queued = true; requestAnimationFrame(spy); }
  }
  links.forEach(function (a, k) { a.addEventListener('click', function () { pinned = k; raise(k, true); }); });
  function unpin() {
    if (pinned >= 0) { pinned = -1; soon(); }
  }
  ['wheel', 'touchstart', 'mousedown'].forEach(function (type) { window.addEventListener(type, unpin, { passive: true }); });
  document.addEventListener('keydown', function (e) { if (/^(Arrow|Page|Home|End)/.test(e.key) || e.key === ' ') unpin(); });
  window.addEventListener('scroll', soon, { passive: true });
  window.addEventListener('resize', soon);
  list.addEventListener('scroll', fade, { passive: true });
  // A narrower window can push the tab being read under the fade or out of view: brought back clear.
  window.addEventListener('resize', clear, { passive: true });
  window.addEventListener('load', fade);
  spy();
  fade();
}

/** Copy transcript: every line on the page as "[time] who: words", whether the transcript is open or not. */
function copyTranscript() {
  var button = document.querySelector('.tr-copy');
  if (!button) return;
  var status = document.getElementById('tr-copy-status');
  button.addEventListener('click', function () {
    var lines = [].map.call(document.querySelectorAll('#transcript .tr-row'), function (row) {
      var part = function (sel) { var n = row.querySelector(sel); return n ? n.textContent.trim() : ''; };
      return '[' + part('.l-at') + '] ' + part('.l-who') + ': ' + part('p');
    });
    window.callmdCopy(lines.join('\n')).then(
      function () { window.callmdCopied(button, status, 'done', 'Transcript copied'); },
      function () { window.callmdCopied(button, status, 'fail', 'Couldn’t copy the transcript'); }
    );
  });
}

/** The published page gets hls.js from the console. Safari also plays the stream directly. */
function sharedPlayer() {
  var video = document.querySelector('video[data-src]');
  if (!video) return;
  var src = video.getAttribute('data-src');
  if (window.Hls && window.Hls.isSupported()) {
    var hls = new window.Hls();
    hls.loadSource(src);
    hls.attachMedia(video);
  } else video.src = src;
}

// The last refresh can land on a completed page, which has no more reload timer.
function restoreReadingPosition() {
  let place;
  if (window.parent !== window) {
    // Best effort: a host may deny the frame's name, which only costs the reader's place.
    let name = '';
    try { name = String(window.name || ''); } catch { return; }
    if (!name.startsWith('call-position:')) return;
    try { place = JSON.parse(name.slice('call-position:'.length)); } catch { return; }
    try { window.name = ''; } catch {}
  } else {
    try {
      place = history.state?.callReadingPosition;
      if (!place) return;
      const state = { ...history.state };
      delete state.callReadingPosition;
      history.replaceState(state, '');
    } catch {
      return; // A page that denies history has no place to restore.
    }
  }
  if (!place || !Number.isFinite(place.y)) return;
  const details = document.querySelector('#transcript details');
  if (details && place.open) details.open = true;
  const restore = () => {
    const anchor = place.id && Number.isFinite(place.top) && document.getElementById(place.id);
    const top = anchor ? scrollY + anchor.getBoundingClientRect().top - place.top : place.y;
    window.scrollTo({ top, behavior: 'instant' });
  };
  restore();
  window.addEventListener('pageshow', () => {
    restore();
    if (window.parent === window && place.mode) requestAnimationFrame(() => { history.scrollRestoration = place.mode; });
  }, { once: true });
}

/**
 * Links within the page (the logo, Skip to the call, the section tabs, Back to top). In VideoDB the page is a srcdoc
 * frame, whose base address is the console's: left alone, "#top" would load the console's own page inside the frame.
 * So each one scrolls to its target here, and moves focus there for keyboard and screen-reader users. It listens first
 * (capture, on the window), so a host's own fragment handler, which only scrolls, leaves the link to it.
 */
function localLinks() {
  window.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="#"]');
    if (!a || e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    var id = a.getAttribute('href').slice(1);
    try { id = decodeURIComponent(id); } catch (error) { return; }
    var target = id && document.getElementById(id);
    if (!target) return;
    if (id === 'top') window.scrollTo(0, 0);
    else target.scrollIntoView({ block: 'start' });
    if (!target.matches('a[href], button, input, select, textarea, summary, [tabindex]')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  }, true);
}

/**
 * A ready recording with no stream here but a VideoDB player link: shown with the script, opened in a new tab. A frame
 * that allows no new tab (VideoDB shows the page in one today) makes window.open return null: then the link is shown in
 * place, selected, to copy into a new tab, and copied for the person where the frame allows it.
 */
function sharedPlayerLink() {
  var link = document.querySelector('a[data-player]');
  if (!link) return;
  var note = document.querySelector('[data-player-note]');
  var box = document.getElementById('play-copy');
  var url = link.getAttribute('href');
  var verb = link.getAttribute('data-player') === 'listen' ? 'listen' : 'watch';
  link.hidden = false;
  if (note) note.hidden = false;
  var early = document.querySelector('[data-player-early]');
  if (early) early.hidden = false;
  var hint = box.querySelector('.play-hint');
  var text = box.querySelector('.play-url');
  var revealed = false;
  var attempt = 0;
  // Selects the shown link and tries the clipboard: on the first blocked click, and on every click after it.
  function offer() {
    var mine = ++attempt;
    // Each attempt starts from the instruction; only its own answer may say the link was copied.
    hint.textContent = 'Copy this link into a new tab to ' + verb + '.';
    try {
      var range = document.createRange();
      range.selectNodeContents(text);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) { /* selecting is a help, not a must */ }
    try {
      navigator.clipboard.writeText(url).then(function () {
        if (mine === attempt) hint.textContent = 'Link copied. Paste it into a new tab to ' + verb + '.';
      }, function () {});
    } catch (e) { /* no clipboard here: the selected link is enough */ }
  }
  function reveal() {
    revealed = true;
    text.textContent = url;
    if (note) note.hidden = true; // it no longer opens in the player from here
    box.hidden = false;
    offer();
  }
  link.addEventListener('click', function (e) {
    if (e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (revealed) return offer(); // blocked once: no new tab will open, so the link is offered again
    var w = null;
    try { w = window.open(url, '_blank'); } catch (err) { w = null; }
    if (w) {
      try { w.opener = null; } catch (err) { /* opened elsewhere already */ }
      return;
    }
    reveal();
  });
}

const PARTS = [theme, copier, copyLink, offlinePlayer, askFallback, connectMenu, tabSpy, copyTranscript];
const scriptOf = (parts) => parts.map((part) => `(${part.toString()})();`).join('\n');
const SCRIPT = scriptOf(PARTS);
const STATUS_SCRIPT = scriptOf([theme, localLinks, restoreReadingPosition]);
const SHARED_SCRIPT = scriptOf([sharedPlayer, sharedPlayerLink, theme, copier, localLinks, tabSpy, copyTranscript, restoreReadingPosition]);
/** The script's hash for the page's content policy: 'sha256-…'. */
const SCRIPT_HASH = `'sha256-${crypto.createHash('sha256').update(SCRIPT, 'utf8').digest('base64')}'`;

module.exports = { SCRIPT, SCRIPT_HASH, SHARED_SCRIPT, STATUS_SCRIPT };
