'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Where the bar, the transcript and the panel sit in the window (main.js works it out with layout.js). */

// ------------------------------------------------------------- placement

/** Where the bar, the transcript and the panel sit in the window (main.js works it out with layout.js). */
let stopPosition = null;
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

// Stop may grow enough to compact the buttons to its right. Keep the area
// it occupied before the fold, even if those buttons now take less room.
function rememberStopPosition() {
  const r = stopBtn.getBoundingClientRect();
  stopPosition = { left: r.left, right: r.right, side: barFrame.dataset.h, width: innerWidth, inset: place.barSide };
}

// Both ends use the final layout. Interpolate the minimum slide with the clip
// so there is no last-frame correction when a narrow screen needs the margins.
function fitBar() {
  const left = place.workLeft || 0;
  const right = Math.min(innerWidth, place.workRight || innerWidth);
  const room = right - left;
  const live = inRecording(state);
  compactForRoom(room, live);
  const b = bar.getBoundingClientRect();
  const style = getComputedStyle(barFrame);
  const h = barFrame.dataset.h;
  const x = h === 'right' ? innerWidth - parseFloat(style.right) - b.width :
    parseFloat(style.left) + (h === 'center' ? (stopGrowth - b.width) / 2 : 0);
  // A drag or move to another display establishes a new anchor.
  if (stopPosition && (!live || stopPosition.side !== h || stopPosition.width !== innerWidth ||
      (place.dock !== h && stopPosition.inset !== place.barSide))) stopPosition = null;
  let folded = 0, full = 0;
  if (stopPosition && (frozenWidths || bar.hasAttribute('data-icon-screen'))) {
    const r = stopBtn.getBoundingClientRect();
    const start = x + (r.left - b.left);
    const alignLeft = stopPosition.left - start;
    const alignRight = stopPosition.right - start - r.width;
    folded = h === 'right' ? alignRight : alignLeft;
    // The full Stop contains the old one for any offset in this interval.
    if (alignRight <= alignLeft) full = Math.max(alignRight, Math.min(0, alignLeft));
    folded = Math.max(left - start + 31, Math.min(folded, right - start - r.width - 4));
  }
  full = Math.max(left - x, Math.min(full, right - x - b.width));
  for (const [key, delta] of [['--slide', full], ['--small-slide', folded]]) {
    const value = Math.round(delta * 64) / 64 + 'px';
    if (barFrame.style.getPropertyValue(key) !== value) barFrame.style.setProperty(key, value);
  }
}

// Measure the unabridged controls, including the space saved by any current
// compaction. A peek never adds controls back under the pointer.
function compactForRoom(room, live) {
  const keep = sizeMode === 'peek';
  const has = key => bar.hasAttribute(key);
  const screenWidth = chScreen.classList.contains('live') ? Math.max(0, chScreen.getBoundingClientRect().width - 30) : 0;
  const ask = bar.classList.contains('can-ask');
  // Normal Ask has 16 px padding, a 6 px gap and a 19 px bot or 16 px assistant mark.
  const askSaving = ask ? $('ask-label').getBoundingClientRect().width + 16 + 6 + (askMark.hidden ? 19 : 16) - 30 : 0;
  const people = !peopleBtn.hidden;
  const width = bar.getBoundingClientRect().width - screenWidth +
    (has('data-icon-ask') ? askSaving : 0) + (has('data-menu-people') && people ? 35 : 0);
  const name = chScreen.classList.contains('live') ? screenName.offsetWidth + 8 : 0;
  const compact = (key, needed) => bar.toggleAttribute(key, live && (needed || (keep && has(key))));
  compact('data-icon-screen', width + name > room);
  compact('data-icon-ask', ask && width > room);
  compact('data-menu-people', people && width - askSaving > room);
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
