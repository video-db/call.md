'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Clicks, the pointer, dragging and the context menu. */

// --------------------------------------------------------------- input

// Record counts in on its own button, as Record.md's: 3, 2, 1, then the recording starts, with the start tone
// when Settings, Sounds is on. A second click stops the countdown. The shortcut, Claude and the call card start at once.
const COUNT_MS = 800;
let countdown = 0;
let countTimer = null;
/** Main knows a count-in runs (Stop calls it off), so every way one ends tells it, also one that never counted. go: it reached zero. */
function endCountIn(go = false) {
  window.callmd.invoke('widget', { type: 'count-in', phase: 'end', ...(go ? { go: true } : {}) }).catch(() => {});
}
function stopCount() {
  clearTimeout(countTimer);
  countdown = 0;
  endCountIn();
  render();
}
function countIn() {
  CAP.dropMessages(messages, 'whatsnew');
  countdown = 3;
  const tick = () => {
    countdown -= 1;
    if (countdown > 0) countTimer = setTimeout(tick, COUNT_MS);
    else {
      // Sent: "Starting…" stays (no flash back to Record) until the recorder's state moves on.
      countdown = -1;
      endCountIn(true);
      send({ type: 'main' });
      countTimer = setTimeout(stopCount, 4000);
    }
    render();
  };
  countTimer = setTimeout(tick, COUNT_MS);
  render();
}
mainBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (countdown > 0) return stopCount();
  if (countdown < 0) return; // already sent
  if (view() === 'stopping') return; // nothing starts while saving
  // The main process says first whether it can start (a missing permission opens the Permissions card instead).
  if (view() === 'idle') {
    window.callmd
      .invoke('widget', { type: 'count-in' })
      .then((r) => {
        if (!r || !r.ok) return;
        if (view() === 'idle' && !countdown) return countIn();
        // A recording started meanwhile: no countdown runs. One that runs already (a second click) keeps going.
        if (countdown <= 0) endCountIn();
      })
      .catch(() => {});
    return;
  }
  send({ type: 'main' });
});
stopBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (inRecording(state) || state.status === 'starting') send({ type: 'stop' });
});
speakerBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (inRecording(state) && state.muted?.them) send({ type: 'mute', side: 'them', muted: false });
});

chMe.addEventListener('click', (e) => {
  e.stopPropagation();
  // During a recording: mute or unmute. Before one, the count-in or the start: off or on for it (never refused, so never stuck).
  if (view() !== 'stopping') send({ type: 'mute', side: 'me' });
});

peopleBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  togglePeople();
});
function togglePeople() {
  recentOpen = false; // the Recent calls pane belongs to the ⋮ list
  const switching = moreOpen; // from one list to another: its size eases
  const showing = moreOpen && moreView === 'people';
  moreOpen = !showing;
  moreView = 'people';
  if (moreOpen) sortPeopleNow();
  moreOver = pill;
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
}

aiBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  recentOpen = false; // the Recent calls pane belongs to the ⋮ list
  const switching = moreOpen; // from one list to another: its size eases
  moreOpen = !(moreOpen && moreView === 'ai');
  moreView = 'ai';
  moreOver = pill;
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
});
hideBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'option-action', id: 'hide' });
});

// Recent calls opens in a pane beside the ⋮ list on a click, and closes on a second click or with the list;
// the list itself stays open.
let recentList = [];
let recentOpen = false;
// The calls are asked for when the ⋮ list opens, so the pane opens with them: opening it on "Looking for calls…" and
// swapping the cards in while it widened made the first open flicker.
let recentFetch = null;
function loadRecent() {
  recentFetch = window.callmd
    .invoke('widget', { type: 'recent-calls' })
    .then((list) => {
      const next = Array.isArray(list) ? list : [];
      const changed = JSON.stringify(next) !== JSON.stringify(recentList);
      recentList = next;
      return changed;
    })
    .catch(() => false);
  return recentFetch;
}
function openRecent() {
  if (recentOpen) return;
  recentOpen = true;
  const ready = recentFetch || loadRecent();
  let shown = false;
  const show = () => {
    if (shown || !recentOpen) return;
    shown = true;
    moreKey = null;
    resizeSmoothly(render);
  };
  // At most a short wait: a slow answer opens the pane with what is known, and the cards follow.
  const timer = setTimeout(show, 400);
  ready.then((changed) => {
    clearTimeout(timer);
    if (!shown) return show();
    if (changed && recentOpen) {
      moreKey = null;
      resizeSmoothly(render);
    }
  });
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !recentOpen || panelMode !== 'more') return;
  e.preventDefault();
  e.stopPropagation();
  closeRecent();
});

function closeRecent() {
  if (!recentOpen) return;
  recentOpen = false;
  moreKey = null;
  resizeSmoothly(render);
}


moreBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  recentOpen = false; // the list opens without the Recent calls pane
  const switching = moreOpen; // from one list to another: its size eases
  moreOpen = !(moreOpen && moreView === 'menu');
  moreView = 'menu';
  if (moreOpen) loadRecent(); // ready before Recent calls is clicked
  moreOver = pill; // the card showing now stays behind the list
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
});
askBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  askNow();
});
function askNow() {
  // On a Mac the chat that follows the call opened behind it: Ask brings it forward rather than starting another.
  if (state.following && ON_MAC) {
    send({ type: 'during-show' });
    return;
  }
  // Ask opens the chosen assistant (Settings, Assistants changes which), or the connect card until it is set up; with
  // none chosen yet, the card offers both.
  const chosen = state.askDefault && (state.assistants || []).find((r) => r.id === state.askDefault);
  send({ type: 'option-action', id: chosen ? `ask-${chosen.id}` : 'ask' });
}
// The x: on a question it hides it; on a message it goes (a tip about Call.md counts it: main.js closeTip).
msgClose.addEventListener('click', (e) => {
  e.stopPropagation();
  if (panelMode === 'msg' && pill) {
    send({ type: 'pill-action', id: pill.skip || 'dismiss', slot: pill.slot || null, intent: pill.intent });
    return;
  }
  if (flash && flash.kind === 'whatsnew') send({ type: 'whatsnew-action', act: 'close', version: flash.version || null });
  if (flash && flash.kind === 'tip' && flash.id) send({ type: 'tip-close', id: flash.id });
  CAP.dismissMessage(messages);
  render();
});
panel.addEventListener('pointerenter', () => {
  hovered = true;
  panel.classList.add('held');
});
panel.addEventListener('pointerleave', () => {
  hovered = false;
  panel.classList.remove('held');
  screenListLeft();
  // The list goes a moment after the pointer leaves it (the window cannot see a click outside).
  if (moreOpen) {
    clearTimeout(moreLeaveTimer);
    moreLeaveTimer = setTimeout(() => {
      if (!hovered) closeMore();
    }, MORE_LEAVE_MS);
  }
});
panel.addEventListener('pointerenter', () => {
  clearTimeout(moreLeaveTimer);
  screenListBack();
});
// Opened from the bar and never entered: the same moment after the pointer leaves the bar.
bar.addEventListener('pointerleave', () => {
  screenListLeft();
  if (!moreOpen) return;
  clearTimeout(moreLeaveTimer);
  moreLeaveTimer = setTimeout(() => {
    if (!hovered) closeMore();
  }, MORE_LEAVE_MS);
});
bar.addEventListener('pointerenter', () => {
  clearTimeout(moreLeaveTimer);
  screenListBack();
});
// A click on a toast closes it (its buttons, such as Copy, do their own thing).
panel.addEventListener('click', (e) => {
  if (panelMode !== 'flash' || !panel.classList.contains('toast')) return;
  if (flash && flash.tip) seeTip(flash.tip);
  if (e.target.closest('button') || flash?.stays) return;
  CAP.dismissMessage(messages);
  render();
});

// Drag the bar or the panel with pointer capture; a press that barely moves is a click.
let press = null;
const cancelledPresses = new Map();
function clearDragClick(id) {
  clearTimeout(cancelledPresses.get(id));
  cancelledPresses.delete(id);
}
document.addEventListener('pointerdown', e => clearDragClick(e.pointerId), true);
document.addEventListener('pointercancel', e => clearDragClick(e.pointerId));
// Capture can be lost long before the finger or mouse lifts. Only its own release starts the grace period.
document.addEventListener('pointerup', ({ pointerId }) => {
  if (cancelledPresses.has(pointerId)) cancelledPresses.set(pointerId, setTimeout(clearDragClick, 400, pointerId));
});
// Ignore only the click generated on release, before the morph can queue it for replay.
document.addEventListener('click', e => {
  if (!e.detail || !cancelledPresses.has(e.pointerId)) return;
  clearDragClick(e.pointerId);
  e.stopImmediatePropagation();
}, true);

function onDown(e) {
  if (e.button !== 0 || press) return;
  const control = e.target.closest('#stop, #speaker');
  if (!control && e.target.closest('button, input, .pick-list')) return;
  const grip = control || e.currentTarget;
  const draggable = !control || (grip === stopBtn && compactActive());
  grip.setPointerCapture(e.pointerId);
  // Where the pointer is in the window, so the window follows it exactly.
  press = { el: grip, id: e.pointerId, draggable, x: e.screenX, y: e.screenY, offsetX: e.clientX, offsetY: e.clientY, moved: false };
}
function onMove(e) {
  if (!press || press.id !== e.pointerId) return;
  const dx = e.screenX - press.x;
  const dy = e.screenY - press.y;
  if (!press.moved && Math.hypot(dx, dy) < 4) return;
  if (press.draggable && !press.moved) send({ type: 'drag', phase: 'start' });
  press.moved = true;
  if (!press.draggable) return;
  tipHide(true);
  send({ type: 'drag', phase: 'move', screenX: e.screenX, screenY: e.screenY, offsetX: press.offsetX, offsetY: press.offsetY });
}
function onUp(e) {
  if (!press || press.id !== e.pointerId) return;
  if (e.type === 'pointerup' && !press.moved) onMove(e);
  const { el, moved, draggable } = press;
  press = null;
  try {
    el.releasePointerCapture(e.pointerId);
  } catch {
    // already released
  }
  // Let go, the bar settles into the nearest of its places (main.js), at once with Reduce Motion.
  if ((moved || e.type === 'lostpointercapture') && el !== bar && el !== panel) cancelledPresses.set(e.pointerId, null);
  if (moved && draggable) {
    send({ type: 'drag', phase: 'end', still: REDUCED.matches });
  }
}
for (const el of [bar, panel]) {
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  // A lost capture can leave the release outside the window. Normal releases already cleared press.
  el.addEventListener('lostpointercapture', e => {
    if (press?.el !== e.target || press.id !== e.pointerId) return;
    onUp(e);
    pressedPointers.delete(e.pointerId);
    holdPeek();
  });
}
for (const el of [bar, panel, txBox]) {
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (el !== txBox && compactActive()) chooseCompact(false);
    afterMorph(() => {
      // A transcript menu uses the visible edges even when hover already opened the bar.
      if (el === txBox && sizeMode !== 'full') {
        menuPeek = true;
        if (compactActive()) {
          peek.reset('peek');
          changeSize('peek');
        }
        if (!overRecordingControls()) peek.leave();
      }
      send({ type: 'menu' });
    });
  });
}

// The window keeps room for its largest panel; where nothing shows, clicks pass through to the app behind.
// Outside Windows and X11 the main process makes the window take clicks only while the pointer is over the bar, the transcript or an open panel.
let nativeHit = document.documentElement.classList.contains('win');
let overControls = null;
let lastHitSent = 0;
let hoverEl = null;
let pointer = null;
// Hover, drawn from the pointer itself: while the window lets clicks through, :hover does not follow reliably.
function hoverTo(el) {
  if (el === hoverEl) return;
  if (hoverEl) hoverEl.classList.remove('is-hover');
  hoverEl = el;
  if (hoverEl) hoverEl.classList.add('is-hover');
  screenPointer(hoverEl === chScreen); // the screen icon opens to its name under the pointer (widget-screen.js)
}
function hitTest(e) {
  const t = e && e.target;
  hoverTo(t && t.closest ? t.closest('#bar button, #panel button, #panel .pick-row, #panel .pick-tile, #tx button, #tx .tx-grip, #tx .ut') : null);
  // Read back: the transcript holds still while the pointer is on it (ui/txview.js).
  txView.hover(Boolean(txOn && t && t.closest && t.closest('#tx')));
  // A banner's Skip chip shows while the pointer is anywhere on the card.
  const onPanel = Boolean(t && t.closest && t.closest('#panel'));
  const wasIn = panel.classList.contains('pointer-in');
  panel.classList.toggle('pointer-in', onPanel);
  if (onPanel && !wasIn && typeof alignPanelIcons === 'function') alignPanelIcons();
  // A coach tip's card pointed at: the tip is seen.
  if (onPanel && panelMode === 'flash' && flash && flash.tip) seeTip(flash.tip);
  // The coach button pointed at: its list of tips.
  coachHover(Boolean(t && t.closest && t.closest('#ai-btn')), onPanel);
  tipTo(t && t.closest && !txResize ? t.closest('#bar [data-tip], #panel [data-tip], #tx [data-tip]') : null);
  if (e) pointer = { clientX: e.clientX, clientY: e.clientY };
  reportHit(t);
}
function reportHit(t) {
  if (nativeHit || !pointer) return;
  const onBar = t?.closest('#bar') && window.CallmdLayout.containsBar(visibleBarRect(), pointer.clientX, pointer.clientY);
  const over = Boolean(t && t.closest && (onBar || (!panel.hidden && t.closest('#panel')) || (txOn && t.closest('#tx'))));
  const now = Date.now();
  if (over === overControls && !(over && now - lastHitSent > 500)) return;
  overControls = over;
  lastHitSent = now;
  send({ type: 'hit', over });
}
document.addEventListener('mousemove', hitTest, { passive: true });
document.addEventListener('mouseleave', () => {
  pointer = null;
  hoverTo(null);
  txView.hover(false);
  tipTo(null);
  coachHover(false, false);
  if (overControls === false || nativeHit) return;
  overControls = false;
  send({ type: 'hit', over: false });
});

// Keep the ink clipped to the button without clipping badges or focus outlines.
for (const button of bar.querySelectorAll('button')) {
  const layer = document.createElement('span');
  layer.className = 'layer';
  layer.ariaHidden = 'true';
  button.append(layer);
  button.addEventListener('pointerdown', e => {
    if (e.button !== 0 || REDUCED.matches) return;
    const { left, top, width, height } = button.getBoundingClientRect();
    const radius = Math.hypot(width, height);
    const ink = document.createElement('span');
    ink.className = 'ripple';
    ink.style.cssText = `width:${2 * radius}px;height:${2 * radius}px;left:${e.clientX - left - radius}px;top:${e.clientY - top - radius}px`;
    layer.append(ink);
    ink.animate([{ transform: 'scale(0)', opacity: .2 }, { transform: 'scale(1)', opacity: 0 }],
      { duration: 650, easing: 'ease-out' }).onfinish = () => ink.remove();
  });
}
