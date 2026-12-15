'use strict';

// The compact toolbar uses the same protected window, placement and recording actions as the bar.
const RESTORE_MS = 2000;
const { MORPH, FADE_MS } = window.CallmdPeek;
const quickStop = $('quick-stop');
const quickTime = $('quick-time');
const compact = $('compact');
const expandBtn = $('expand');
let suppressCompactClick = false;
let restoreTimer = null;
let sizeMode = 'full';
let changing = false;
let pendingClick = null; // a click made during a size change: the person's input, run first when it ends
let pendingSettle = false; // a size asked for during a size change: once it ends (after any click), the size follows the latest state
let pressing = false;
let minuteLabel = '';
let resumeSmall = false;
const peek = window.CallmdPeek.create(changeSize);

const compactActive = () => sizeMode === 'small';
const inRecording = s => s.status === 'recording' || s.status === 'paused';
const canMinimise = () => inRecording(state) && !isPicker(pill);
// What holds the bar full while it shows: the window picker or the ⋮ list.
const holdsBar = () => isPicker(pill) || moreOpen;

function afterMorph(action) {
  if (changing) pendingClick = action;
  else action();
}

function chooseCompact(on) {
  if (!inRecording(state) || (on && !canMinimise())) return;
  clearTimeout(restoreTimer);
  resumeSmall = false;
  state.minimised = on;
  send({ type: 'minimise', on });
  const next = on ? 'small' : 'full';
  peek.reset(next);
  changeSize(next);
}

function toggleCompact() {
  if (!canMinimise()) return;
  afterMorph(() => {
    if (moreOpen) closeMore();
    chooseCompact(sizeMode === 'full');
  });
}

function compactState(before) {
  if (!inRecording(state)) {
    // Stopping expands the bar for Saving and Saved. The next recording shrinks to the pill again (main.js barSmall).
    clearTimeout(restoreTimer);
    resumeSmall = false;
    peek.reset('full');
    changeSize('full');
  } else if (!inRecording(before) && state.minimised) {
    // A recording starts on the full bar, so its start is seen, and becomes the pill a moment in.
    restoreTimer = setTimeout(() => {
      if (!state.minimised || !inRecording(state)) return;
      resumeSmall = true;
      render();
    }, RESTORE_MS);
  } else if (before.minimised && !state.minimised) {
    // Minimise the bar while recording, switched off in Settings during this recording: the full bar now, and no
    // shrink left pending from a time the bar was held full (a countdown, list or picker) or mid-fade.
    clearTimeout(restoreTimer);
    resumeSmall = false;
    if (sizeMode !== 'full' || changing) {
      peek.reset('full');
      changeSize('full');
    }
  } else if (!before.minimised && state.minimised && inRecording(before)) {
    // Minimise the bar while recording, switched on in Settings during this recording: the pill now, as a recording
    // that started with it on becomes the pill (renderCompact waits while a list or picker needs the bar). During a
    // size change it settles from the latest state when the change ends, replacing any full restore queued before.
    clearTimeout(restoreTimer);
    if (changing) pendingSettle = true;
    else if (sizeMode === 'full') {
      resumeSmall = true;
      render();
    }
  } else if (state.captions && (!before.captions || (before.txPopped && !state.txPopped))) {
    // An explicit request for the transcript also reveals its controls.
    if (state.minimised) chooseCompact(false);
  }
}

function holdPeek() {
  const busy = sizeMode === 'peek' && (moreOpen || Boolean(panelMode));
  peek.hold(changing || pressing || Boolean(press) || busy || !state.visible);
}

function renderCompact(now) {
  const needsBar = holdsBar();
  if (needsBar && sizeMode !== 'full' && !changing) {
    resumeSmall = state.minimised;
    peek.reset('full');
    changeSize('full');
  } else if (resumeSmall && state.minimised && !needsBar && canMinimise() && !changing) {
    resumeSmall = false;
    peek.reset('small');
    changeSize('small');
  }
  if (sizeMode !== 'small') return;
  const ms = state.elapsedMs + (state.running ? now - state.sentAt : 0);
  const time = clock(ms);
  if (quickTime.textContent !== time) quickTime.textContent = time;
  quickStop.dataset.tip = `Stop · ${time}`;
  compact.querySelector('.levels').classList.toggle('live', state.status === 'recording' && !state.micSilent && CAP.speaking(caps, state, 'me', now));
  const minute = [sizeMode, view(), Math.floor(ms / 60000)].join('/');
  if (minuteLabel !== minute) {
    minuteLabel = minute;
    const description = `${view()} ${time}`;
    bar.setAttribute('aria-label', `Call.md controls, ${compactActive() ? 'minimised, ' : ''}${description}`);
  }
}

async function changeSize(next) {
  if (sizeMode === next && !changing) return;
  // During a change only the latest size waits, and never in place of a click the person made meanwhile (Stop).
  if (changing) { pendingSettle = true; return; }
  changing = true;
  holdPeek();
  tipHide(true);
  const old = bar.getBoundingClientRect();
  const reduce = REDUCED.matches;
  const fade = (el, from, to) => el.animate([{ opacity: from }, { opacity: to }], FADE_MS).finished;
  const extras = [...bar.children].filter(el => el !== compact);
  const shrinking = next === 'small';
  // Becoming the pill: the transcript fades with the bar's own controls while its window starts to open (main.js
  // pillTranscript), so the two cross over in one motion rather than one after the other.
  const popping = shrinking && sizeMode === 'full';
  if (popping) {
    send({ type: 'pill-tx', small: true });
    if (txOn) txBox.classList.remove('show');
  }
  if (reduce) await fade(bar, 1, 0);
  else if (shrinking) await Promise.all(extras.map(el => fade(el, 1, 0)));

  // Stop may have arrived during the fade, before the bar began to narrow.
  if (!inRecording(state)) next = 'full';
  // The pill has no room for the transcript: it moves to its own window (above), and back with the full bar, where
  // the window fades as the transcript fades in. A peek in between says nothing, so the window never flickers.
  if (next === 'full' && (sizeMode !== 'full' || popping)) send({ type: 'pill-tx', small: false });
  sizeMode = next;
  bar.dataset.size = next;
  bar.dataset.dock = place.dock || 'center';
  if (next === 'full') {
    minuteLabel = '';
    bar.setAttribute('aria-label', 'Call.md controls');
  }
  render();
  const target = bar.getBoundingClientRect();
  if (reduce) await fade(bar, 0, 1);
  else {
    bar.dataset.changing = '';
    const frame = r => ({ width: r.width + 'px', height: r.height + 'px' });
    if (!shrinking) {
      for (const el of extras) el.animate([{ opacity: 0 }, { opacity: 1 }], { delay: MORPH - FADE_MS, duration: FADE_MS, fill: 'backwards' });
    }
    await bar.animate([frame(old), frame(target)], { duration: MORPH, easing: 'cubic-bezier(.22,.8,.25,1)' }).finished;
    delete bar.dataset.changing;
  }
  changing = false;
  render();
  const click = pendingClick, settleNow = pendingSettle;
  pendingClick = null;
  pendingSettle = false;
  if (click) click();
  if (settleNow && !changing) settle(); // a click that began its own change wins; that change settles in turn
}

/**
 * The size the bar should have now, from the latest state rather than from whichever request came last during a
 * change: full when not recording or when Minimise is off; the pill when it's on, unless a list or picker holds the
 * bar full (then the pill once they go, through resumeSmall).
 */
function settle() {
  if (!inRecording(state) || !state.minimised) {
    resumeSmall = false;
    if (sizeMode !== 'full') { peek.reset('full'); changeSize('full'); }
    return;
  }
  const needsBar = holdsBar();
  if (needsBar || !canMinimise()) {
    resumeSmall = true;
    if (sizeMode !== 'full') { peek.reset('full'); changeSize('full'); }
    return;
  }
  resumeSmall = false;
  if (sizeMode !== 'small') { peek.reset('small'); changeSize('small'); }
}

// The bar and, while it shows, the transcript above it: reading the transcript keeps a peek open.
function peekRect() {
  const b = bar.getBoundingClientRect();
  if (!txOn || txBox.hidden) return b;
  const t = txBox.getBoundingClientRect();
  return { left: Math.min(b.left, t.left), right: Math.max(b.right, t.right), top: Math.min(b.top, t.top), bottom: Math.max(b.bottom, t.bottom) };
}
function trackPeek(e) {
  if (sizeMode === 'full') return;
  // On X11 the window stops receiving motion at its shape, before the usual 16 px margin.
  if (e.type === 'mouseleave' && document.documentElement.classList.contains('x11-shape')) return peek.leave();
  peek.move(e.clientX, e.clientY, peekRect());
}
document.addEventListener('mousemove', trackPeek);
document.addEventListener('mouseleave', trackPeek);
document.addEventListener('pointerdown', () => {
  suppressCompactClick = false;
  pressing = true;
  holdPeek();
}, true);
for (const event of ['pointerup', 'pointercancel']) document.addEventListener(event, () => {
  pressing = false;
  holdPeek();
});
bar.addEventListener('click', e => {
  if (!changing) return;
  e.stopImmediatePropagation();
  e.preventDefault();
  const button = e.target.closest('button');
  const action = view();
  if (button) afterMorph(() => {
    if (action !== view()) return;
    if (button === quickStop || button === stopBtn) button.click();
    else if (button === expandBtn) expandNow();
    else if (button.checkVisibility()) button.click();
  });
}, true);
bar.addEventListener('dblclick', e => {
  if (!e.target.closest('button, .flagged')) toggleCompact();
});
quickStop.addEventListener('click', () => {
  if (!suppressCompactClick && inRecording(state)) stopBtn.click();
});
quickStop.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    chooseCompact(false);
    afterMorph(() => stopBtn.focus());
  }
});
// Expand opens the full bar at once, for now: it becomes the pill again once the pointer leaves, as after a peek.
// Keeping it full is Settings › General › Minimise the bar while recording; the first Expands say so (main.js).
function expandNow() {
  if (!canMinimise()) return;
  afterMorph(() => {
    if (sizeMode !== 'small') return;
    peek.reset('peek');
    changeSize('peek');
    send({ type: 'expanded' });
  });
}
expandBtn.addEventListener('click', () => {
  const focused = document.activeElement === expandBtn;
  expandNow();
  if (focused) afterMorph(() => mainBtn.focus());
});
