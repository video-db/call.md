'use strict';

// The compact toolbar uses the same protected window, placement and recording actions as the bar.
const RESTORE_MS = 2000;
const { MORPH, LEAVE } = window.CallmdPeek;
const expandBtn = $('expand');
let shrinkTimer = null;
let startDeadline = 0;
let shrinkAfter = 0;
let autoFolding = false;
let waitingForLeave = false;
let nativeMenuOpen = false;
let nativeMenuGeneration = 0;
let menuPeek = false;
let sizeMode = 'full';
let changing = false;
let reveal = null;
let frozenWidths = null;
let pendingClick = null; // a click made during a size change: the person's input, run first when it ends
let pendingSettle = false; // a size asked for during a size change: once it ends (after any click), the size follows the latest state
const pressedPointers = new Set();
let minuteLabel = '';
const peek = window.CallmdPeek.create(next => changeSize(next, next === 'small'));

const compactActive = () => sizeMode === 'small';
const inRecording = s => s.status === 'recording' || s.status === 'paused';
const canMinimise = () => inRecording(state) && !isPicker(pill);
// What holds the bar full while it shows: the window picker or the ⋮ list.
const holdsBar = () => isPicker(pill) || moreOpen;

function afterMorph(action, button = null) {
  if (changing) pendingClick = { action, button };
  else action();
}

function setMinimised(on) {
  cancelShrink();
  state.minimised = on;
  send({ type: 'minimise', on });
}

function chooseCompact(on) {
  if (!inRecording(state) || (on && !canMinimise())) return;
  if (on && txResize) {
    txResize.minimise = true;
    return;
  }
  if (txResize) txResize.minimise = false;
  setMinimised(on);
  const next = on ? 'small' : 'full';
  peek.reset(next);
  changeSize(next);
}

// Save the resize first. A pending fold then uses the ordinary peek leave delay,
// including when the grip was released outside both the transcript and the bar.
function settleTxResize(e, manual) {
  if (!manual || !canMinimise()) return;
  setMinimised(true);
  peek.reset('peek');
  changeSize('peek');
  peek.move(e.clientX, e.clientY, peekRect());
}

function toggleCompact() {
  if (!canMinimise()) return;
  afterMorph(() => {
    if (moreOpen) closeMore();
    chooseCompact(sizeMode === 'full');
  });
}

function compactState(before) {
  // A later Settings choice supersedes a shortcut queued during a resize.
  if (txResize && (before.minimised !== state.minimised || !inRecording(state))) txResize.minimise = false;
  if (!inRecording(state)) {
    // Stopping expands the bar for Saving and Saved. The next recording shrinks unless turned off in Settings › General.
    cancelShrink();
    peek.reset('full');
    // Saving replaces Stop immediately. Never finish a fold against the old Stop insets.
    if (reveal) {
      autoFolding = false;
      reveal.cancel();
      reveal = null;
      pendingSettle = false;
      pendingClick = null;
      if (sizeMode === 'full') return finishReveal();
      changing = false;
    }
    changeSize('full');
  } else if (!inRecording(before)) {
    // A recording starts on the full bar, so its start is seen, and becomes the pill a moment in.
    startDeadline = performance.now() + RESTORE_MS;
  } else if (before.minimised && !state.minimised) {
    // Shrink while recording, switched off in Settings during this recording: the full bar now, and no
    // shrink left pending from a time the bar was held full (a countdown, list or picker) or mid-reveal.
    cancelShrink();
    if (sizeMode !== 'full' || changing) {
      peek.reset('full');
      changeSize('full');
    }
  } else if (!before.minimised && state.minimised && inRecording(before)) {
    // The next render checks the current pointer and panels before applying Settings.
    if (changing) pendingSettle = true;
  }
}

function cancelShrink() {
  clearTimeout(shrinkTimer);
  shrinkTimer = null;
  shrinkAfter = 0;
  waitingForLeave = false;
}

// Use the visible surfaces, including their gaps between buttons. A shaped window
// receives real pointer events but never sends the Mac click-through "hit" messages.
function overRecordingControls() {
  if (!pointer) return false;
  if (pointerOnBar()) return true;
  // Match the painted region used by watchShape, even after the logical state changes.
  if (txBox.hidden || getComputedStyle(txBox).opacity === '0') return false;
  const r = txBox.getBoundingClientRect();
  return pointer.clientX >= r.left && pointer.clientX < r.right && pointer.clientY >= r.top && pointer.clientY < r.bottom;
}

function inputBusy() {
  return pressedPointers.size > 0 || Boolean(press || txResize) || !state.visible;
}

function blocksFold() {
  return inputBusy() || moreOpen || nativeMenuOpen || Boolean(panelMode);
}

// The initial two seconds are a minimum. Every interaction buys a fresh leave
// delay, even when the control or card disappears under a stationary pointer.
function autoShrink() {
  if (!state.minimised || !inRecording(state)) return;
  if (autoFolding && (overRecordingControls() || blocksFold())) {
    // Reverse the existing clip at its current position. Manual folds stay deliberate.
    autoFolding = false;
    peek.reset('full');
    setSizeMode('full');
    reveal.reverse();
    render();
    return;
  }
  if (sizeMode !== 'full') return;
  if (changing || blocksFold() || overRecordingControls()) {
    clearTimeout(shrinkTimer);
    shrinkTimer = null;
    waitingForLeave = true;
    return;
  }
  if (shrinkTimer !== null) return;
  if (waitingForLeave) {
    waitingForLeave = false;
    shrinkAfter = Math.max(shrinkAfter, performance.now() + LEAVE);
  }
  const delay = Math.max(startDeadline, shrinkAfter) - performance.now();
  if (delay > 0) {
    shrinkTimer = setTimeout(() => {
      shrinkTimer = null;
      autoShrink();
    }, delay);
    return;
  }
  cancelShrink();
  peek.reset('small');
  changeSize('small', true);
}

function holdPeek() {
  // Cards keep an open peek from folding, but must not prevent opening it.
  // The leave delay outlasts the reveal. Count it from dismissal even during opening.
  peek.hold(sizeMode === 'peek' ? blocksFold() : changing || inputBusy());
  autoShrink();
}

document.addEventListener('visibilitychange', () => renderCompact(Date.now()));

function renderCompact(now) {
  if (holdsBar() && sizeMode !== 'full' && !changing) {
    peek.reset('full');
    changeSize('full');
  }
  const levels = expandBtn.querySelector('.levels');
  // A hidden bar does not animate at all, whatever it is doing: no class means no animation and no layer.
  const shown = state.visible !== false && document.visibilityState !== 'hidden';
  if (!shown) levels.classList.remove('live', 'idle');
  if (sizeMode !== 'small') {
    if (!changing) levels.classList.remove('live', 'idle');
    return;
  }
  const ms = state.elapsedMs + (state.running ? now - state.sentAt : 0);
  const recording = state.status === 'recording' && shown;
  const live = recording && ((!state.micSilent && CAP.speaking(caps, state, 'me', now)) || CAP.speaking(caps, state, 'them', now));
  levels.classList.toggle('live', live);
  levels.classList.toggle('idle', recording && !live);
  const minute = [sizeMode, view(), Math.floor(ms / 60000)].join('/');
  if (minuteLabel !== minute) {
    minuteLabel = minute;
    const description = `${view()} ${clock(ms)}`;
    bar.setAttribute('aria-label', `Call.md controls, ${compactActive() ? 'minimised, ' : ''}${description}`);
  }
}

// Keep the full layout as the positioning reference even while only Stop and Expand are visible.
function updateReveal(width, start, stopWidth) {
  const insets = window.CallmdLayout.revealInsets(
    { left: 0, right: width }, { left: start, right: start + stopWidth }, devicePixelRatio);
  setLength(barFrame, '--small-left', layoutUnit(insets.left));
  setLength(barFrame, '--small-right', layoutUnit(insets.right));
}

// Keep the controls in flow. Pause any width changes already underway and defer new
// layout changes until the full bar is back. The clock, warnings and audio levels stay live.
function freezeLayout() {
  fitBar();
  clearTimeout(chScreen.widenTimer);
  frozenWidths = widthTransitions();
  for (const a of frozenWidths) {
    const time = a.currentTime;
    a.pause();
    a.currentTime = time;
  }
  screenWidthHint();
  if (bar.contains(hoverEl)) hoverTo(null);
  coachHover(false, false);
}

// A vanished control can still reserve space, but it immediately loses its action.
function updateSpacer(button, available) {
  button.inert = compactActive() || !available;
  if (available) {
    button.removeAttribute('aria-hidden');
    return;
  }
  if (!frozenWidths && button.ariaHidden !== 'true') return;
  if (pendingClick?.button === button) pendingClick = null;
  if (hoverEl === button) hoverTo(null);
  if (tipOver === button || tipOn === button) {
    tipTo(null);
    tipHide(true);
  }
  button.ariaHidden = 'true';
  delete button.dataset.tip;
}

function releaseLayout() {
  for (const a of frozenWidths) if (a.playState === 'paused') a.play();
  frozenWidths = null;
  screenWidthHint();
  if (chScreen.style.width) releaseWidthAfter(chScreen, SCREEN_OPEN_MS);
  if (pointer && inRecording(state)) hitTest({ ...pointer, target: document.elementFromPoint(pointer.clientX, pointer.clientY) });
}

function setSizeMode(next) {
  const shrinking = next === 'small';
  if (next !== 'peek') menuPeek = false;
  sizeMode = next;
  bar.dataset.size = next;
  if (!shrinking) {
    minuteLabel = '';
    bar.setAttribute('aria-label', 'Call.md controls');
  }
  for (const el of bar.children) {
    if (el !== expandBtn && el !== stopBtn) el.inert = shrinking;
  }
}

function changeSize(next, automatic = false) {
  if (sizeMode === next && !changing) return;
  // During a change only the latest size waits, and never in place of a click the person made meanwhile (Stop).
  if (changing) { pendingSettle = true; return; }
  changing = true;
  holdPeek();
  tipHide(true);
  const shrinking = next === 'small';
  const animate = !REDUCED.matches && inRecording(state) && (compactActive() !== shrinking);
  if (shrinking && sizeMode === 'full') peek.coolDown();
  if (shrinking) freezeLayout();
  else if (compactActive() && inRecording(state)) holdStopPosition(true);
  if (animate) bar.dataset.changing = '';
  setSizeMode(next);
  if (!animate) return finishReveal();
  render();
  // Separate keyframes at the same offset give the clip its easing and the waves a linear clock.
  const from = shrinking ? '0' : '1', to = shrinking ? '1' : '0';
  reveal = barFrame.animate([
    { '--fold': from, offset: 0, easing: 'cubic-bezier(.2,.8,.2,1)' },
    { '--waves': from, offset: 0 },
    { '--waves': '0', offset: shrinking ? .5 : .35 },
    { '--waves': to, '--fold': to, offset: 1 },
  ], MORPH);
  autoFolding = automatic;
  reveal.onfinish = e => {
    if (e.target === reveal) finishReveal();
  };
}

function finishReveal() {
  autoFolding = false;
  reveal = null;
  delete bar.dataset.changing;
  changing = false;
  if (!compactActive() && frozenWidths) releaseLayout();
  // A shortcut can finish expanding with the pointer elsewhere. Release
  // its temporary hold before the name closes, but keep a peek anchored.
  const expanded = sizeMode === 'full' && heldStop;
  if ((expanded || stopBtn.style.width) && !pointerOnBar() && !press && inRecording(state)) holdStopPosition(false);
  render();
  const click = pendingClick, settleNow = pendingSettle;
  pendingClick = null;
  pendingSettle = false;
  if (click) click.action();
  if (settleNow && !changing) settle(); // a click that began its own change wins; that change settles in turn
}

/**
 * The size the bar should have now, from the latest state rather than from whichever request came last during a
 * change: full when not recording or when Minimise is off; the pill when it's on, unless a list or picker holds the
 * bar full. Automatic folds always go through the same interaction check.
 */
function settle() {
  if (!inRecording(state) || !state.minimised) {
    cancelShrink();
    if (sizeMode !== 'full') { peek.reset('full'); changeSize('full'); }
  } else autoShrink();
}

// The bar and, while it shows, the transcript above it: reading the transcript keeps a peek open.
function peekRect() {
  const b = visibleBarRect();
  if (!txOn || txBox.hidden) return b;
  const t = txBox.getBoundingClientRect();
  return { left: Math.min(b.left, t.left), right: Math.max(b.right, t.right), top: Math.min(b.top, t.top), bottom: Math.max(b.bottom, t.bottom) };
}
function trackPeek(e) {
  if (nativeMenuOpen) return;
  const over = e.type !== 'mouseleave' && window.CallmdLayout.containsBar(visibleBarRect(), e.clientX, e.clientY);
  if (!changing && !press) {
    if (!over || compactActive() || releasingStop) holdStopPosition(over);
  }
  if (sizeMode === 'full' || autoFolding) return autoShrink();
  // Only a normal hover peek gets the margin around the combined rectangle.
  if (menuPeek && !overRecordingControls()) return peek.leave();
  // A shaped window stops receiving motion at its edge, before the usual 16 px margin.
  if (e.type === 'mouseleave' && document.documentElement.classList.contains('shaped')) return peek.leave();
  if (compactActive() && !over) return peek.leave();
  peek.move(e.clientX, e.clientY, peekRect());
}
// The window can close under a stationary pointer. Refresh both peek and pass-through.
new ResizeObserver(() => {
  if (!pointer || press) return;
  reportHit(document.elementFromPoint(pointer.clientX, pointer.clientY));
  if (compactActive()) trackPeek(pointer);
  else autoShrink();
}).observe(surface);
document.addEventListener('mousemove', trackPeek);
document.addEventListener('mouseleave', trackPeek);
document.addEventListener('pointerdown', e => {
  if (e.button === 0) pressedPointers.add(e.pointerId);
  holdPeek();
}, true);
for (const event of ['pointerup', 'pointercancel']) document.addEventListener(event, e => {
  pressedPointers.delete(e.pointerId);
  if (!pressedPointers.size && !changing && stopBtn.style.width && !pointerOnBar()) holdStopPosition(false);
  holdPeek();
});
bar.addEventListener('click', e => {
  // Stop always stays mounted. Its native click (including Enter and Space) runs immediately.
  if (!changing || stopBtn.contains(e.target)) return;
  e.stopImmediatePropagation();
  e.preventDefault();
  const button = e.target.closest('button');
  if (button === expandBtn && !compactActive()) return; // The opening pad shields Pause even after the waves fade.
  const action = view();
  if (button) afterMorph(() => {
    if (action !== view()) return;
    if (button === expandBtn) expandNow();
    else if (!button.inert && !button.hidden && button.checkVisibility({ visibilityProperty: true })) button.click();
  }, button);
}, true);
bar.addEventListener('dblclick', e => {
  if (!e.target.closest('button')) toggleCompact();
});
// Expand opens the full bar at once, for now: it becomes the pill again once the pointer leaves, as after a peek.
// Keeping it full is Settings › General › Shrink while recording; the first Expands say so (main.js).
function expandNow() {
  if (!canMinimise()) return;
  afterMorph(() => {
    if (sizeMode !== 'small') return;
    peek.reset('peek');
    changeSize('peek');
    send({ type: 'expanded' });
    afterMorph(() => {
      // Hiding Expand can blur it to the body. A newer keyboard selection takes precedence.
      const focus = document.activeElement;
      if (sizeMode === 'peek' && canMinimise() && (focus === expandBtn || focus === document.body)) mainBtn.focus();
    });
  });
}
expandBtn.addEventListener('click', expandNow);
