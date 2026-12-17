'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Call.md's own tooltips. */

// ------------------------------------------------------------- tooltips

/*
 * Call.md's own tooltips, in place of the system's `title` ones, which came late, in the
 * system's grey, and not always over a window that does not take the keyboard. One label for the whole window:
 * it shows what the control under the pointer carries in data-tip (setTip), the shortcut in a key chip, and
 * follows the pointer the way the hover highlight above does, so it works while clicks pass through and on
 * Windows, where the pointer's moves are forwarded. When it shows and where it goes are ui/tooltip.js's rules.
 * The connect pair and bar controls moved into ⋮ use these tooltips. Other rows keep the system tooltip.
 */
const TIP = window.CallmdTooltip;
const tipEl = $('tip');
const tipTextEl = $('tip-text');
const tipKeysEl = $('tip-keys');
let tipOver = null; // the control with a tooltip that the pointer is on
let tipOn = null; // the control the tooltip shows for
let tipSaid = ''; // what it says, to draw it again only when that changes
let tipTimer = null;
let tipGoneAt = 0; // when the pointer left a showing tooltip: the next control's shows at once for a moment

/** What a control's tooltip says now: its name, and its shortcut when it has one. */
function tipFor(el) {
  const tip = TIP.split(el.dataset.tip || '', Object.values(state.keys || {}));
  if (el === stopBtn) tip.keys = tip.keys.replace(/\+Period$/, '+.');
  return tip;
}

/**
 * No tooltip behind a list, while the bar is dragged, or once the controls hide; and
 * none on the screen icon while the list of windows it opened shows above it.
 */
const tipBlocked = (el) => (moreOpen && !el.closest('.more .su-choices, .more .mi.bar-help')) || Boolean(press && press.moved) || state.visible === false || (el === chScreen && screenListOpen());

/** The control is there to point at: on the page, and not folded away or in a panel that closed. */
const tipCanShow = (el) => Boolean(el && el.isConnected && el.dataset.tip && el.checkVisibility({ visibilityProperty: true }));

function tipPlace() {
  const { text, keys } = tipFor(tipOn);
  const said = `${text}|${keys}`;
  if (said !== tipSaid) {
    tipSaid = said;
    tipTextEl.textContent = text;
    tipKeysEl.textContent = keys;
    tipKeysEl.hidden = !keys;
  }
  // One line, as long as the window holds it; a longer sentence breaks into lines inside the window.
  const room = window.innerWidth - 2 * TIP.EDGE;
  tipEl.classList.remove('wrap');
  tipEl.style.width = '';
  if (tipEl.offsetWidth > room) {
    tipEl.classList.add('wrap');
    tipEl.style.width = `${room}px`;
  }
  const b = tipOn.getBoundingClientRect();
  const at = TIP.place({
    button: { left: b.left, top: b.top, width: b.width, height: b.height },
    tip: { width: tipEl.offsetWidth, height: tipEl.offsetHeight },
    win: { width: window.innerWidth, height: window.innerHeight },
    below: place.v === 'below',
  });
  tipEl.classList.toggle('below', at.side === 'below');
  tipEl.style.left = `${at.left}px`;
  tipEl.style.top = `${at.top}px`;
  tipEl.style.setProperty('--ax', `${at.arrow}px`);
}

/** atOnce: from one control to the next, it is simply there, with no second fade and rise. */
function tipShow(el, atOnce = false) {
  clearTimeout(tipTimer);
  if (tipBlocked(el) || !tipCanShow(el) || !tipFor(el).text) {
    tipHide(true);
    return;
  }
  tipOn = el;
  tipEl.classList.add('cut');
  tipPlace();
  if (!atOnce) {
    tipEl.classList.remove('show');
    void tipEl.offsetWidth; // it rises from its new place
    tipEl.classList.remove('cut');
  }
  tipEl.classList.add('show');
}

/** The tooltip goes: fading as the pointer leaves, or at once (a click, a drag, a list opening, the controls hiding). */
function tipHide(atOnce = false) {
  clearTimeout(tipTimer);
  if (atOnce) tipGoneAt = 0;
  else if (tipOn) tipGoneAt = Date.now();
  tipOn = null;
  tipEl.classList.toggle('cut', atOnce);
  tipEl.classList.remove('show');
}

/** The pointer is on another control, or on none. */
function tipTo(el) {
  if (el === tipOver) return;
  tipOver = el;
  clearTimeout(tipTimer);
  if (!el) {
    tipHide();
    return;
  }
  const wait = TIP.delay({ now: Date.now(), showing: Boolean(tipOn), goneAt: tipGoneAt, settle: Number(el.dataset.tipSettle) || 0 });
  if (wait === 0) tipShow(el, true);
  else {
    tipHide();
    tipTimer = setTimeout(() => tipOver === el && tipShow(el), wait);
  }
}

/** After every redraw: the tooltip follows its control (new words, a new place), and goes when it may not show. */
function tipSync() {
  if (state.visible === false) tipOver = null; // hidden with the pointer on them: no leave is heard
  if (!tipOn) return;
  if (tipBlocked(tipOn) || !tipCanShow(tipOn) || !tipFor(tipOn).text) tipHide(true);
  else tipPlace();
}

// A press on the controls: the tooltip goes at once, and stays away until the pointer comes back to the control.
for (const type of ['pointerdown', 'click']) document.addEventListener(type, () => tipHide(true), true);
