'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): The panel's motion (morphing between what it shows) and the render loop. */

// -------------------------------------------------------- the panel's motion

/*
 * When what the panel shows changes while it is on screen (a toast, a second toast, a question, setup, the
 * chooser), the panel changes size smoothly and the words cross-fade: a copy of what was there fades out over
 * it while the new content fades in. The ⋮ list grows from the ⋮ button instead (it sits at the bar's right
 * end, not the centre). The window already has room for all of it (main.js PANEL_ROOM), so nothing resizes
 * it. Reduce Motion: plain cuts.
 */
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)');
const MORPH_MS = 260;
let contentKey = null;
let morphTimer2 = null;
let popTimer = null;
let popUntil = 0;

function hasPopClass() {
  return panel.classList.contains('pop-more') || panel.classList.contains('pop-back');
}

function runningPop() {
  return panel.getAnimations().find(a => a.animationName === 'pop-in' && a.playState === 'running') || null;
}

function cancelPopClear() {
  clearTimeout(popTimer);
  popTimer = null;
  popUntil = 0;
}

function finishPop() {
  cancelPopClear();
  if (!hasPopClass()) return;
  panel.classList.remove('pop-more', 'pop-back');
  settlePanel();
  if (typeof whatsNewCardSync === 'function') whatsNewCardSync();
}

function rearmPopClear() {
  clearTimeout(popTimer);
  popTimer = null;
  if (!hasPopClass()) {
    popUntil = 0;
    return;
  }
  const now = performance.now();
  const anim = runningPop();
  if (anim) {
    const rem = Number(anim.effect?.getComputedTiming().activeDuration) - Number(anim.currentTime || 0);
    if (Number.isFinite(rem) && rem > 0) popUntil = Math.max(popUntil, now + rem + 20);
  }
  if (!popUntil) popUntil = now + MORPH_MS;
  popTimer = setTimeout(() => {
    const active = runningPop();
    const rem = active ? Number(active.effect?.getComputedTiming().activeDuration) - Number(active.currentTime || 0) : 0;
    if (Number.isFinite(rem) && rem > 1 && rem <= MORPH_MS) {
      popTimer = setTimeout(finishPop, Math.ceil(rem) + 16);
      return;
    }
    finishPop();
  }, Math.max(0, popUntil - now));
}

panel.addEventListener('animationend', e => {
  if (e.target === panel && e.animationName === 'pop-in' && !runningPop()) finishPop();
  if ((e.animationName === 'words-in' || e.animationName === 'pop-in') && typeof whatsNewCardSync === 'function') whatsNewCardSync();
});

panel.addEventListener('transitionend', e => {
  if (e.propertyName === 'opacity' && typeof whatsNewCardSync === 'function') whatsNewCardSync();
});

function panelSize() {
  const cs = getComputedStyle(panel);
  return { width: parseFloat(cs.width) || 0, height: parseFloat(cs.height) || 0 };
}

function keyFor(mode) {
  // A question is the same question while its words count down; a toast is a new one when its words change.
  if (mode === 'msg') return `msg|${pill.kind || ''}|${pill.slot || ''}|${pill.tag || ''}`;
  if (mode === 'flash') return `flash|${flash.kind || ''}|${flash.version || ''}|${flash.tag || ''}|${flash.text || ''}`;
  if (mode === 'setup') return `setup|${pill && pill.step}`;
  return mode;
}

/** Before the panel changes: what to animate from, or null. */
function startMorph(mode) {
  const key = mode ? keyFor(mode) : null;
  const was = contentKey;
  contentKey = key;
  if (!mode || !was || key === was || REDUCED.matches || panel.hidden || !panel.classList.contains('show')) return null;
  if (mode === 'more' || was === 'more') {
    // A list over another card (or back): the old one fades where it was while the new one rises at its place,
    // rather than the panel jumping across.
    fadeCopy(panel);
    return { pop: mode === 'more' ? 'pop-more' : 'pop-back' };
  }
  const from = panel.getBoundingClientRect();
  const cs = getComputedStyle(panel);
  const ghost = document.createElement('div');
  ghost.className = 'ghost';
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.width = `${from.width}px`;
  ghost.style.height = `${from.height}px`;
  ghost.style.padding = cs.padding;
  for (const c of panel.children) if (!c.hidden && !c.classList.contains('ghost')) ghost.appendChild(c.cloneNode(true));
  for (const el of ghost.querySelectorAll('[id]')) el.removeAttribute('id');
  return { from, ghost };
}

/** A change to what the panel shows within one mode (a tab, a page, pictures): its size eases instead of jumping. */
function resizeSmoothly(change) {
  if (REDUCED.matches || panel.hidden || !panel.classList.contains('show') || panel.classList.contains('morphing')) return change();
  const from = panelSize();
  change();
  easePanelSize(from);
}

function clearPanelSize() {
  clearTimeout(morphTimer2);
  rearmPopClear();
  panel.classList.remove('morphing');
  panel.style.width = '';
  panel.style.height = '';
  panel.style.removeProperty('--more-w');
}

function settlePanel() {
  if (!panel.hidden) placePopover();
}

function easePanelSize(from) {
  if (REDUCED.matches) return;
  const to = panelSize();
  if (Math.abs(to.width - from.width) < 1 && Math.abs(to.height - from.height) < 1) return undefined;
  clearTimeout(morphTimer2);
  rearmPopClear();
  // The ⋮ list hangs from its right edge: its rows keep their final width there while the panel grows or shrinks.
  if (panel.classList.contains('more-open')) {
    const cs = getComputedStyle(panel);
    panel.style.setProperty('--more-w', `${panel.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)}px`);
  }
  // The old size goes back before .morphing adds the width transition: set in the same style change, the browser
  // eases towards the old size, the new one then cancels that, and the panel jumps instead of easing.
  panel.style.width = `${from.width}px`;
  panel.style.height = `${from.height}px`;
  void panel.offsetWidth;
  panel.classList.add('morphing');
  panel.style.width = `${to.width}px`;
  panel.style.height = `${to.height}px`;
  morphTimer2 = setTimeout(() => {
    clearPanelSize();
    settlePanel();
    if (typeof whatsNewCardSync === 'function') whatsNewCardSync();
  }, MORPH_MS);
}

/**
 * An element's width eases from what it was to what a change makes it (the screen button's name, the screen icon
 * opening under the pointer). ms: how long its width's transition in widget.html runs, so the width set for it is
 * kept until it ends; let go earlier, the rest of the way is a jump. Starting mid-way, it eases on from where it is.
 */
function widenSmoothly(el, change, ms = MORPH_MS) {
  // The used width, fractional and unscaled (a press scales the button): offsetWidth rounds it, so the width set
  // would differ from the one left when it is let go, a small jump.
  const width = () => parseFloat(getComputedStyle(el).width) || 0;
  const from = width();
  change();
  if (REDUCED.matches || !from) return;
  el.style.width = '';
  const to = width();
  if (Math.abs(to - from) < 1) return;
  el.style.width = `${from}px`;
  void el.offsetWidth;
  el.style.width = `${to}px`;
  releaseWidthAfter(el, ms);
}

function releaseWidthAfter(el, ms) {
  clearTimeout(el.widenTimer);
  el.widenTimer = setTimeout(() => (el.style.width = ''), ms);
}

/** After the panel changed: from the old size to the new one. */
function finishMorph(m) {
  if (!m) return;
  clearTimeout(morphTimer2);
  cancelPopClear();
  panel.classList.remove('pop-more', 'pop-back');
  if (m.pop) {
    // A size easing in the list (resizeSmoothly) stops here, so it must not leave its size behind.
    clearPanelSize();
    void panel.offsetWidth; // restart the animation
    panel.classList.add(m.pop);
    popUntil = performance.now() + MORPH_MS;
    rearmPopClear();
    return;
  }
  for (const g of panel.querySelectorAll(':scope > .ghost')) g.remove();
  panel.classList.remove('morphing');
  panel.style.width = '';
  panel.style.height = '';
  const to = panel.getBoundingClientRect();
  panel.appendChild(m.ghost);
  panel.style.width = `${m.from.width}px`;
  panel.style.height = `${m.from.height}px`;
  panel.classList.add('morphing', 'fresh');
  void panel.offsetWidth;
  panel.style.width = `${to.width}px`;
  panel.style.height = `${to.height}px`;
  panel.classList.remove('fresh');
  m.ghost.classList.add('gone');
  morphTimer2 = setTimeout(() => {
    m.ghost.remove();
    panel.style.width = '';
    panel.style.height = '';
    panel.classList.remove('morphing');
    settlePanel();
    if (typeof whatsNewCardSync === 'function') whatsNewCardSync();
  }, MORPH_MS);
}

let listSent = null; // what main was told last (null: nothing yet, so a page that reloads tells it again)
let panelShowFrame = 0;
function renderPanel() {
  // The list shows over whatever the panel had (a question, setup, a toast) when it was opened; a new
  // question arriving closes it, and what was there comes back when it closes. The same question sent again (main
  // sends the newest on every change to any slot) is not a new one.
  if (moreOpen && pill && !sameQuestion(pill, moreOver)) moreOpen = false;
  const mode = moreOpen ? 'more' : isPicker(pill) ? 'picker' : isSetup(pill) ? 'setup' : wantedPanel();
  // Main holds "Open Claude during calls" while a list is open, so its card never goes over it.
  if ((mode === 'more') !== listSent) {
    listSent = mode === 'more';
    send({ type: 'list-open', open: listSent });
  }
  const morph = startMorph(mode);
  if (mode !== panelMode) {
    if (panelMode === 'picker') clearPickerTasks();
    panelMode = mode;
    clearTimeout(panelHideTimer);
    filledWith = null;
    // Only a short message is a toast; questions, setup and the chooser keep the card.
    if (mode !== 'flash') {
      panel.classList.remove('toast', 'running');
      panel.dataset.tone = '';
    }
    if (!mode) {
      if (panelShowFrame) { cancelAnimationFrame(panelShowFrame); panelShowFrame = 0; }
      panel.classList.remove('show');
      panelHideTimer = setTimeout(() => {
        panel.hidden = true;
        hovered = false;
        // Closing with × can leave the pointer still over what is now transparent.
        if (panel.classList.contains('pointer-in')) hitTest(null);
      }, 170);
      return;
    }
    // A list, setup or the chooser over a message: the message's look goes with it (a coach tip's teal edge and its
    // card, which its kind's own layout would otherwise show through the list).
    if (mode !== 'flash' && mode !== 'msg') delete panel.dataset.kind;
    msgBox.hidden = mode === 'picker' || mode === 'setup' || mode === 'more';
    moreBox.hidden = mode !== 'more';
    panel.classList.toggle('more-open', mode === 'more');
    panel.classList.remove('chosen');
    if (mode === 'more') moreKey = null;
    else panel.classList.remove('people-view', 'with-recent');
    picker.hidden = mode !== 'picker';
    setupBox.hidden = mode !== 'setup';
    panel.hidden = false;
    placeMore(mode === 'more'); // once it is on screen, so its width is known
    if (panelShowFrame) cancelAnimationFrame(panelShowFrame);
    panelShowFrame = requestAnimationFrame(() => {
      panelShowFrame = 0;
      if (!panelMode) return;
      panel.classList.add('show');
      whatsNewCardSync();
    });
  }
  if (mode === 'setup' && filledWith !== pill) {
    fillSetup(pill);
    filledWith = pill;
  } else if (mode === 'picker' && filledWith !== pill) {
    fillPicker(pill);
    filledWith = pill;
  } else if (mode === 'msg' && filledWith !== pill) {
    fillMessage(pill, { isPill: true });
    filledWith = pill;
  } else if (mode === 'more') {
    fillMore();
    alignMoreRight(); // the window may have changed size since it opened
  } else if (mode === 'flash' && filledWith !== flash) {
    fillMessage(flash, { isPill: false });
    filledWith = flash;
  }
  finishMorph(morph);
  if (!panel.hidden && typeof alignPanelIcons === 'function') {
    if (panel.classList.contains('show')) alignPanelIcons();
    else if (REDUCED.matches) requestAnimationFrame(() => alignPanelIcons());
  }
}

/**
 * The panel's place: beyond the transcript while it shows (the transcript's height and a gap further from the
 * bar), else next to the bar; its room is what is left on that side.
 */
function placeStack() {
  const barH = Math.ceil(bar.getBoundingClientRect().height) || window.CallmdLayout.BAR_HEIGHT;
  const txH = txOn ? Math.ceil(txBox.offsetHeight) : 0;
  const offset = stackOffset(barH, GAP + (txH ? txH + GAP : 0));
  if (place.v === 'below') panel.style.top = offset;
  else panel.style.bottom = offset;
  if (Number(place.room) > 0) panel.style.setProperty('--room', `${Math.max(60, place.room - (txH ? txH + GAP : 0))}px`);
}

/** A non-interactive copy at the element's current position. */
function copyForFade(el) {
  const r = el.getBoundingClientRect();
  const copy = el.cloneNode(true);
  for (const x of [copy, ...copy.querySelectorAll('[id]')]) x.removeAttribute('id');
  copy.classList.add('fade-copy');
  Object.assign(copy.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, bottom: 'auto', right: 'auto', transform: 'none' });
  return copy;
}

/** A copy of an element that fades out where it stands, while the original moves on. */
function fadeCopy(el) {
  if (REDUCED.matches) return;
  const copy = copyForFade(el);
  document.body.appendChild(copy);
  requestAnimationFrame(() => {
    copy.style.opacity = '0';
    copy.style.transform = 'translateY(-4px)';
  });
  setTimeout(() => copy.remove(), 220);
}

const sameQuestion = (a, b) => Boolean(a && b) && a.slot === b.slot && a.kind === b.kind && a.tag === b.tag && a.text === b.text;

function render() {
  const now = Date.now();
  // A message waits while a question covers it or the controls are hidden, and holds while the pointer is on it. The
  // open list owns the space above the bar: a message waits behind it with its time stopped, and shows when it closes.
  flash = CAP.tickMessages(messages, now, { held: moreOpen || (hovered && panelMode === 'flash'), covered: !moreOpen && (Boolean(pill) || state.visible === false) });
  renderBar(now);
  renderCompact(now);
  renderTx(now);
  renderPanel();
  holdPeek();
  tipCardSync();
  whatsNewCardSync();
  placeStack();
  tipSync();
}

setInterval(render, 250);
