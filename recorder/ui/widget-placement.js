'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Where the bar, the transcript and the panel sit in the window (main.js works it out with layout.js). */

// ------------------------------------------------------------- placement

/** Where the bar, the transcript and the panel sit in the window (main.js works it out with layout.js). */
let lastH = null; // the bar's sideways mode last laid out
const FLIP_FADE = { duration: 160, easing: 'ease' };
const outgoing = new Map();

/**
 * The CSS offset (top below the bar, bottom above it) of a part `beyond` points past the bar's edge. Each part is
 * pinned to the window edge that stays still while the window resizes. Normally that is the edge on the part's side
 * (layout.js). After a drag (barTop), the window's top stays at the work area's top while its height follows the cards,
 * so above the bar the offset is from the top as well: a bottom offset in pixels would keep the old height until the next
 * layout, and a list that opened as the window grew showed below the bar for those frames before jumping above it.
 */
function stackOffset(barH, beyond) {
  if (place.barTop == null) return `${MARGIN + barH + beyond}px`;
  if (place.v === 'below') return `${place.barTop + barH + beyond}px`;
  const d = beyond - place.barTop;
  return `calc(100% ${d < 0 ? '-' : '+'} ${Math.abs(d)}px)`;
}

function applyLayout(l) {
  if (l.held && l.v !== place.v && !REDUCED.matches) {
    const top = bar.getBoundingClientRect().top;
    for (const el of [panel, txBox]) {
      if (el.hidden) continue;
      const copy = copyForFade(el);
      // The copy has no #panel, so ID-scoped rules no longer hide inactive cards.
      for (const child of copy.querySelectorAll(':scope > [hidden]')) child.remove();
      copy.inert = true;
      copy.style.overflow = 'clip';
      copy.style.transition = 'none';
      document.body.appendChild(copy);
      outgoing.set(copy, top);
      copy.animate([{ opacity: 1 }, { opacity: 0 }], { ...FLIP_FADE, fill: 'forwards' }).onfinish = () => {
        outgoing.delete(copy);
        copy.remove();
      };
      el.animate([{ opacity: 0 }, { opacity: 1 }], FLIP_FADE);
    }
  }
  place = { ...place, ...l };
  // Crossing between centred and pinned to an edge changes how the panel is positioned (left/right and its
  // translateX): that must not animate, or the cards slide sideways after the bar has stopped.
  const flip = lastH !== null && lastH !== place.h;
  if (flip) resetStopGrowth();
  lastH = place.h;
  if (flip) for (const el of [panel, txBox]) el.classList.add('no-slide');
  const barH = Math.ceil(bar.getBoundingClientRect().height) || window.CallmdLayout.BAR_HEIGHT;
  const below = place.v === 'below';
  // The old stack follows the same grip until it fades. A stationary copy would
  // cover the bar as soon as the pointer moved another gap towards the edge.
  for (const [copy, top] of outgoing) {
    if (place.barTop == null) {
      outgoing.delete(copy);
      copy.remove();
    } else copy.style.translate = '0 ' + (place.barTop - top) + 'px';
  }
  const cardOffset = stackOffset(barH, GAP);
  // A display narrower than the reserved panel pins the native window to one
  // side even at the opposite dock. Pin the bar itself to the requested dock.
  const narrowDock = place.dock && place.workRight - place.workLeft < innerWidth && !place.held;
  for (const [el, side, offset] of [
    [barFrame, place.barSide, `${MARGIN}px`],
    [txBox, panelSideFor(txBox), cardOffset],
    [panel, panelSideFor(panel), cardOffset],
  ]) {
    const pinned = el === barFrame && narrowDock;
    const h = pinned ? place.dock : place.h;
    const inset = MARGIN + window.CallmdLayout.EDGE;
    const center = pinned ? (place.workLeft + place.workRight) / 2 + 'px' : '50%';
    el.dataset.h = h;
    el.style.left = h === 'center' ? center : h === 'left' ? (pinned ? place.workLeft + inset : side) + 'px' : 'auto';
    el.style.right = h === 'right' ? (pinned ? innerWidth - place.workRight + inset : side) + 'px' : 'auto';
    if (el === barFrame && place.barTop != null) {
      el.style.top = String(place.barTop) + 'px';
      el.style.bottom = 'auto';
      continue;
    }
    el.style.top = below ? offset : 'auto';
    el.style.bottom = below ? 'auto' : offset;
  }
  panel.classList.toggle('below', below);
  txBox.classList.toggle('below', below);
  if (flip) requestAnimationFrame(() => requestAnimationFrame(() => { for (const el of [panel, txBox]) el.classList.remove('no-slide'); }));
  // The room on this side of the bar (layout.js), less the transcript's: a taller panel, such as the ⋮ list near
  // the middle of a small screen, scrolls inside it. The panel sits beyond the transcript while it shows.
  if (typeof placeStack === 'function') placeStack();
  // The ⋮ list keeps its place at the bar's right end through any new layout.
  if (panel.classList.contains('more-open')) alignMoreRight();
}

// The full bar is the only layout. Its clip changes during the reveal, never
// its position. Keep a control under the pointer even when content changes.
let heldStop = null;
let settleBar = null;
let releasingStop = null;
const SETTLE = { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' };
let lastTarget = null; // updated at every small layout, discarded before opening
let fitArea = '';
const fallback = ['icon-screen', 'icon-ask', 'menu-people', 'menu-hide', 'menu-ask', 'menu-screen', 'dot'];

function pointerOnBar() {
  return pointer && window.CallmdLayout.containsBar(visibleBarRect(), pointer.clientX, pointer.clientY);
}

function cancelStopRelease() {
  releasingStop?.motion.cancel();
  releasingStop = null;
  stopBtn.style.width = '';
}

function releaseStopWidth() {
  const from = stopBtn.getBoundingClientRect();
  stopBtn.style.width = '';
  const width = stopBtn.getBoundingClientRect().width;
  adjustStopGrowth(width - from.width);
  lastTarget = null;
  if (REDUCED.matches || from.width <= width) return;
  // Measure the resting position once. Release the padding and the margin
  // adjustment on the same clock, even when the bar is centred.
  fitBar();
  const to = stopBtn.getBoundingClientRect();
  const motion = stopBtn.animate([{ width: from.width + 'px' }, { width: to.width + 'px' }], SETTLE);
  releasingStop = { from, to, motion };
  motion.onfinish = () => {
    if (releasingStop?.motion !== motion) return;
    releasingStop = null;
    fitBar();
  };
}

function holdStopPosition(on) {
  if (on === Boolean(heldStop) && (on || !stopBtn.style.width)) return;
  heldStop = on ? stopBtn.getBoundingClientRect() : null;
  if (on && releasingStop) {
    adjustStopGrowth(heldStop.width - releasingStop.to.width);
    cancelStopRelease();
    stopBtn.style.width = heldStop.width + 'px';
  }
  settleBar?.cancel();
  settleBar = null;
  if (!on && stopBtn.style.width) releaseStopWidth();
  fitBar();
}

// At the limit of compaction the clock still needs an hour digit, a
// colon and the warning dot. Measure the tabular figures in the active font.
function clockRoom() {
  let room = leftEl.hidden ? parseFloat(getComputedStyle(stopBtn).columnGap) + 6 : 0;
  const colon = timeEl.textContent.indexOf(':');
  if (colon > 0 && timeEl.textContent.length === 5) {
    const range = document.createRange();
    range.setStart(timeEl.firstChild, colon - 1);
    range.setEnd(timeEl.firstChild, colon + 1);
    room += range.getBoundingClientRect().width;
  }
  return room;
}

function widthTransitions() {
  return bar.getAnimations({ subtree: true }).filter(a =>
    a instanceof CSSTransition && /^(width|max-width|margin-|padding-)/.test(a.transitionProperty));
}

// Measure before the press and label transforms. Keep fractional layout
// units until the final native size report.
function layoutWidth(el) {
  return Math.round((parseFloat(getComputedStyle(el).width) || 0) * 64) / 64;
}

function screenGrowth() {
  return chScreen.classList.contains('live') ? Math.max(0, layoutWidth(chScreen) - 30) : 0;
}

// Centre and left docks add digits to the right. The right dock grows left.
function fitBar() {
  const left = place.workLeft || 0;
  const right = Math.min(innerWidth, place.workRight || innerWidth);
  const h = barFrame.dataset.h;
  const area = [left, right, h, place.dock, place.dock ? '' : place.barSide].join('/');
  const live = inRecording(state);
  const moved = fitArea !== area && sizeMode !== 'peek';
  if (!live || moved) {
    for (const step of fallback) bar.removeAttribute('data-' + step);
    fitArea = area;
    heldStop = lastTarget = null;
    cancelStopRelease();
    settleBar?.cancel();
    settleBar = null;
  }
  const edge = window.CallmdLayout.EDGE;
  const room = right - left - 2 * edge;
  const style = getComputedStyle(barFrame);
  const origin = h === 'right' ? innerWidth - parseFloat(style.right) : parseFloat(style.left);
  const small = compactActive() && !changing && live;
  const previous = small && !releasingStop ? lastTarget : null;
  // A narrower layout persists until a move or a change of display.
  // Intersect the on-screen positions with those that keep Stop under
  // the pointer. If they do not overlap, try the next optional control.
  let b, stop, start, x, at, min, max, reserve, anchorWidth;
  const steps = fallback.values();
  for (;;) {
    b = bar.getBoundingClientRect();
    stop = stopBtn.getBoundingClientRect();
    start = stop.left - b.left;
    // Centre on the folded width throughout the ease, including on displays
    // narrower than the window. Subtract only the shift main has committed.
    const growth = screenGrowth();
    anchorWidth = b.width - growth + 2 * (place.nameShift || 0);
    x = h === 'right' ? origin - b.width : h === 'center' ? origin + (stopGrowth - anchorWidth) / 2 : origin;
    const inset = Math.max(0, Math.min(edge, (right - left - b.width) / 2));
    min = left + inset;
    max = right - inset - b.width;
    let lo = min, hi = max;
    if (heldStop) {
      lo = hi = (h === 'right' ? heldStop.right - stop.width : heldStop.left) - start;
    } else if (previous && stop.width >= previous.width) {
      lo = Math.max(lo, previous.right - stop.width - start);
      hi = Math.min(hi, previous.left - start);
    }
    // When there is nothing left to fold on the growing side, leave
    // enough space now to avoid moving a hovered Stop at rollover.
    if (live && !heldStop && !releasingStop && room >= b.width) {
      if (h === 'right' && !hideBtn.offsetWidth && !chScreen.offsetWidth) lo = Math.max(lo, min + (reserve ??= clockRoom()));
      if (h !== 'right' && !askBtn.offsetWidth && !peopleBtn.offsetWidth) hi = Math.min(hi, max - (reserve ??= clockRoom()));
    }
    // Reserve room on the opening side before hover, even when a
    // centred bar would otherwise run out of margin partway through.
    const extra = live && chScreen.classList.contains('live') ? Math.max(0, layoutWidth(screenName) + 8 - growth) : 0;
    const name = bar.hasAttribute('data-icon-screen') ? 0 : extra;
    // Do not move Stop to reserve space for a future hover. Once the
    // clock needs that space, the screen stays an icon at this dock.
    const clock = h === 'center' ? stopGrowth : 0;
    const reserveName = b.width + extra - clock <= room ? extra : 0;
    const resting = h === 'right' ? Math.max(x, min + reserveName) : Math.min(x, max - reserveName + clock);
    // Undo only the travel due to a temporary warning when it clears.
    const preferred = previous && previous.width > stop.width ?
      previous.left + Math.min(previous.grewLeft, previous.width - stop.width) - start : resting;
    at = Math.max(min, Math.min(max, Math.max(lo, Math.min(hi, preferred))));
    if (!live) break;
    const fits = clock <= 0 || !name || resting + name <= max + .02;
    if (fits && b.width + name <= room && at >= lo - .02 && at <= hi + .02) break;
    let step;
    do { step = steps.next().value; } while (step && bar.hasAttribute('data-' + step));
    if (!step) break;
    bar.toggleAttribute('data-' + step, true);
  }
  if (releasingStop) {
    const { from, to } = releasingStop;
    const remaining = Math.max(0, Math.min(1, (stop.width - to.width) / (from.width - to.width)));
    at = to.left + (from.left - to.left) * remaining - start;
  }
  // A compaction can move the pad without resizing the bar. Publish the
  // clip with the layout so even a press before ResizeObserver hits Stop.
  if (h === 'center' && barFrame.style.getPropertyValue('--anchor-width') !== anchorWidth + 'px') {
    barFrame.style.setProperty('--anchor-width', anchorWidth + 'px');
  }
  if (live) updateReveal(b, stop);
  const delta = Math.round((at - x) * 64) / 64;
  if (barFrame.style.getPropertyValue('--slide') !== delta + 'px') barFrame.style.setProperty('--slide', delta + 'px');

  // The clip and the full layout travel together. The reveal itself never
  // interpolates between a previous clock position and a new one.
  lastTarget = null;
  if (!small) return;
  const next = { left: at + start, right: at + start + stop.width, width: stop.width };
  next.grewLeft = previous ? Math.max(0, previous.grewLeft + previous.left - next.left) : 0;
  lastTarget = next;
  if (!previous || heldStop || REDUCED.matches) return;
  const side = h === 'right' ? 'right' : 'left';
  if (Math.abs(previous[side] - next[side]) < .1) return;
  const travel = Math.max(min - at, Math.min(max - at, previous[side] - next[side]));
  settleBar?.cancel();
  settleBar = null;
  if (Math.abs(travel) < .1) return;
  settleBar = barFrame.animate([{ translate: delta + travel + 'px' }, { translate: delta + 'px' }], SETTLE);
  settleBar.onfinish = e => { if (e.target === settleBar) settleBar = null; };
}

/**
 * Near a screen edge the window is pinned to that edge and the room kept for the panel is the transcript card's
 * width. A narrower panel (setup, a message) centres on the bar instead, sliding only as far as the window's edge needs.
 */
function panelSideFor(el) {
  return window.CallmdLayout.cardSide(place, el.offsetWidth, window.innerWidth, MARGIN);
}
applyLayout(place);
// Its width changes with what it shows: keep it centred on the bar near an edge (the ⋮ list keeps its own place).
const sideways = new ResizeObserver(() => {
  if (place.h === 'center') return;
  for (const el of [panel, txBox]) {
    if (el === panel && panel.classList.contains('more-open')) continue;
    const side = `${panelSideFor(el)}px`;
    if (place.h === 'left') el.style.left = side;
    else el.style.right = side;
  }
});
sideways.observe(panel);
sideways.observe(txBox);
