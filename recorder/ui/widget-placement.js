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
  // Crossing between centred and pinned must not animate after the drag stops.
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
  const h = narrowDock ? place.dock : place.h;
  const inset = MARGIN + window.CallmdLayout.EDGE;
  const center = narrowDock ? (place.workLeft + place.workRight) / 2 + 'px' : '50%';
  barFrame.dataset.h = h;
  barFrame.style.left = h === 'center' ? center : h === 'left' ? (narrowDock ? place.workLeft + inset : place.barSide) + 'px' : 'auto';
  barFrame.style.right = h === 'right' ? (narrowDock ? innerWidth - place.workRight + inset : place.barSide) + 'px' : 'auto';
  for (const el of [barFrame, txBox, panel]) {
    const offset = el === barFrame ? `${MARGIN}px` : cardOffset;
    if (el === barFrame && place.barTop != null) {
      el.style.top = String(place.barTop) + 'px';
      el.style.bottom = 'auto';
      continue;
    }
    el.style.top = below ? offset : 'auto';
    el.style.bottom = below ? 'auto' : offset;
  }
  // A drag can skip render(), and a dock change may leave the row the same size.
  fitBar();
  placePopover();
  panel.classList.toggle('below', below);
  txBox.classList.toggle('below', below);
  if (flip) requestAnimationFrame(() => requestAnimationFrame(() => { for (const el of [panel, txBox]) el.classList.remove('no-slide'); }));
  // The room on this side of the bar (layout.js), less the transcript's: a taller panel, such as the ⋮ list near
  // the middle of a small screen, scrolls inside it. The panel sits beyond the transcript while it shows.
  if (typeof placeStack === 'function') placeStack();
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
  const motion = stopBtn.animate([{ width: layoutUnit(from.width) + 'px' }, { width: layoutUnit(to.width) + 'px' }], SETTLE);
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
    stopBtn.style.width = layoutUnit(heldStop.width) + 'px';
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

// Round intermediate measurements to Chromium's 1/64 DIP layout units.
// Otherwise subtracting a transform can accumulate floating point error.
function layoutUnit(value) {
  return Math.round(value * 64) / 64;
}

function layoutWidth(el) {
  return layoutUnit(parseFloat(getComputedStyle(el).width) || 0);
}

function screenGrowth() {
  return chScreen.classList.contains('live') ? Math.max(0, layoutWidth(chScreen) - 30) : 0;
}

function pixel(value) {
  return window.CallmdLayout.snapPixel(value, devicePixelRatio);
}

function setLength(el, key, value) {
  const css = value + 'px';
  if (el.style.getPropertyValue(key) !== css) el.style.setProperty(key, css);
}

// Text and gaps can put a glyph between pixels even inside a snapped frame.
// Measure relative to the row so a slide or reveal never gets counted twice.
const iconOffsets = new WeakMap();
function alignIcons(b, origin = b.left, top = b.top) {
  const changes = [];
  const scale = devicePixelRatio;
  // At half scales an even CSS pixel is also a whole device pixel.
  const grid = !Number.isInteger(scale) && Number.isInteger(2 * scale) ? 2 : 1;
  for (const icon of bar.querySelectorAll('svg:not(.levels svg), .levels, .dot')) {
    if (icon.classList.contains('levels') && bar.hasAttribute('data-changing')) continue;
    const r = icon.getBoundingClientRect();
    if (!r.width) continue;
    const old = iconOffsets.get(icon);
    const x = layoutUnit(r.left - b.left - (old?.x || 0));
    const y = layoutUnit(r.top - b.top - (old?.y || 0));
    // Chromium rounds the SVG viewport to CSS pixels before painting. Place
    // the viewport there, then compensate for its device-pixel phase inside.
    const fill = icon.matches('.ico-pause, .ico-sq, .levels');
    const snap = (n, start) => fill ? Math.round((start + n) / grid) * grid - start : pixel(n);
    const dx = layoutUnit(snap(x, origin) - x);
    const dy = layoutUnit(snap(y, top) - y);
    const left = fill ? Math.round(origin + x + dx) : null;
    const y0 = fill ? Math.round(top + y + dy) : null;
    if (!old || dx !== old.x || dy !== old.y || left !== old.left || y0 !== old.top || scale !== old.scale) {
      changes.push([icon, { x: dx, y: dy, left, top: y0, scale }]);
    }
  }
  for (const [icon, offset] of changes) {
    const { x, y, left, top } = offset;
    if (left !== null) alignFills(icon, left, top);
    iconOffsets.set(icon, offset);
    setLength(icon, '--snap-x', x);
    setLength(icon, '--snap-y', y);
  }
}

function panelAnimating() {
  if (!REDUCED.matches && (panel.classList.contains('morphing') || panel.classList.contains('fresh') ||
    panel.classList.contains('pop-more') || panel.classList.contains('pop-back'))) return true;
  return panel.getAnimations({ subtree: true }).some(a =>
    a.playState === 'running' &&
    !a.effect?.pseudoElement &&
    a.effect?.getTiming().iterations !== Infinity &&
    !a.effect?.target?.closest?.('.howto')
  );
}

const IDENTITY_TRANSFORM = new Set([
  'none',
  'matrix(1, 0, 0, 1, 0, 0)',
  'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)',
]);

function iconReady(svg, root) {
  for (let el = svg; el && el !== root; el = el.parentElement) {
    if (el.classList.contains('ghost')) return false;
    const st = getComputedStyle(el);
    if (!IDENTITY_TRANSFORM.has(st.transform) || parseFloat(st.opacity) === 0) return false;
  }
  return true;
}

function snapDisplayIcons(svgs) {
  const scale = devicePixelRatio;
  const changes = [];
  for (const svg of svgs) {
    const r = svg.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const old = iconOffsets.get(svg);
    const x = layoutUnit(r.left - (old?.x || 0));
    const y = layoutUnit(r.top - (old?.y || 0));
    const dx = layoutUnit(pixel(x) - x);
    const dy = layoutUnit(pixel(y) - y);
    if (!old || dx !== old.x || dy !== old.y || scale !== old.scale) {
      changes.push([svg, { x: dx, y: dy, scale }]);
    }
  }
  for (const [svg, offset] of changes) {
    iconOffsets.set(svg, offset);
    setLength(svg, '--snap-x', offset.x);
    setLength(svg, '--snap-y', offset.y);
  }
}

function alignPanelIcons() {
  if (panel.hidden || !panel.classList.contains('show') || panelAnimating()) return;
  snapDisplayIcons([...panel.querySelectorAll('svg[data-display-icon]')].filter(svg => iconReady(svg, panel)));
}

const alignSetupIcons = alignPanelIcons;

function txAnimating() {
  if (txBox.classList.contains('resizing')) return true;
  return txBox.getAnimations().some(a =>
    a.playState === 'running' && a instanceof CSSTransition && a.transitionProperty === 'transform'
  );
}

function alignTxIcons() {
  if (txBox.hidden || !txBox.classList.contains('show') || txAnimating()) return;
  snapDisplayIcons([...txBox.querySelectorAll('svg[data-display-icon]')].filter(svg => iconReady(svg, txBox)));
}

// fitBar runs on device-pixel changes even when the DIP viewport stays fixed.
// Keep each SVG and its control in place. Only redraw paths across the threshold.
let iconScale;
let pausePixels;
function fitBarIcons() {
  const scale = devicePixelRatio;
  if (scale === iconScale) return;
  refreshDisplayIcons();
  const weight = displayIconWeight(scale);
  if (!iconScale || weight !== displayIconWeight(iconScale)) {
    for (const svg of bar.querySelectorAll('svg[data-bar-icon]')) {
      icon(svg.dataset.barIcon, weight, svg);
      // Keep the SVG offsets but re-snap new paths, even after a hidden round trip.
      const old = iconOffsets.get(svg);
      if (old) old.scale = null;
    }
  }
  iconScale = scale;
  const stroke = bar.querySelector('.ico-pause path').getAttribute('stroke-width');
  pausePixels = Math.max(1, Math.round(Number(stroke) * 18 * scale / 256));
  // The slashes need the new weight even if Pause is hidden. Preserve the
  // original regular idle slash until the first recording on this display.
  if (weight === 'bold') setLength(barFrame, '--pause-width', pausePixels / scale);
  else barFrame.style.removeProperty('--pause-width');
  const levels = bar.querySelector('.levels');
  if (levels) {
    const old = iconOffsets.get(levels);
    if (old) old.scale = null;
    alignWaveBars(levels, old?.left ?? 0, old?.top ?? 0);
  }
}

// Snap each wave bar width, equal gap, and integer vertical bounds in device pixels.
// The bars have no viewBox (one user unit is one CSS pixel) and each is its own compositor layer, which lands on a
// whole device pixel: measure from the rounded origin so every bar edge is a whole device pixel while the bar scales on Y.
function alignWaveBars(svg, left, top) {
  const scale = devicePixelRatio;
  const barPx = Math.max(1, Math.round(2.5 * scale));
  const gapPx = Math.max(1, Math.round(2 * scale));
  const totalPx = 3 * barPx + 2 * gapPx;
  const heights = [6, 12, 8];
  const boxes = svg.querySelectorAll('svg');
  // At rest the bars are plain vectors, snapped from the fractional device origin. While they move each is its own
  // compositor layer, which lands on a whole device pixel, so the moving set ('m' variables) measures from the rounded origin.
  for (const [prefix, x, y] of [['', Math.fround(left * scale), Math.fround(top * scale)], ['m', Math.round(left * scale), Math.round(top * scale)]]) {
    const startPx = Math.round(x + 7 * scale - totalPx / 2) - x;
    for (let i = 0; i < boxes.length; i++) {
      const rect = boxes[i];
      const h0Px = Math.max(barPx + 1, Math.round(heights[i] * scale));
      const h1Px = Math.max(barPx + 1, Math.round(heights[i] * 0.45 * scale));
      const h2Px = Math.max(barPx + 1, Math.round(heights[i] * 0.74 * scale));
      setLength(rect, `--${prefix}x`, (startPx + i * (barPx + gapPx)) / scale);
      const y0Px = Math.round(y + 7 * scale - h0Px / 2) - y, y1Px = Math.round(y + 7 * scale - h1Px / 2) - y;
      const y2Px = Math.round(y + 7 * scale - h2Px / 2) - y;
      setLength(rect, `--${prefix}y0`, y0Px / scale);
      setLength(rect, `--${prefix}cy`, (y0Px + h0Px / 2) / scale);
      // Scaling about the centre puts the top at y0 + (h0 - h1) / 2; the translate lands it on the snapped y1.
      setLength(rect, `--${prefix}d1`, (y1Px - y0Px - (h0Px - h1Px) / 2) / scale);
      setLength(rect, `--${prefix}d2`, (y2Px - y0Px - (h0Px - h2Px) / 2) / scale);
      if (!prefix) {
        setLength(rect, '--w', barPx / scale);
        setLength(rect, '--rx', (barPx / 2) / scale);
        setLength(rect, '--h0', h0Px / scale);
        rect.style.setProperty('--s1', String(h1Px / h0Px));
        rect.style.setProperty('--s2', String(h2Px / h0Px));
      }
    }
  }
}

// Snap the painted edges inside the viewport without changing the button or its slot.
function alignFills(icon, left, top) {
  if (icon.classList.contains('levels')) return alignWaveBars(icon, left, top);
  const scale = devicePixelRatio;
  const x = Math.fround(left * scale), y = Math.fround(top * scale);
  const path = icon.firstElementChild;
  if (icon.classList.contains('ico-pause')) {
    // The 256-unit drawing has stems at 96 and 160. Snap their outside edges
    // together so odd pixel strokes centre on half pixels, even ones on whole pixels.
    const unit = 18 * scale / 256;
    const width = pausePixels;
    const gap = Math.round(64 * unit);
    const start = Math.round(x + 9 * scale - (gap + width) / 2) - x;
    const sx = gap / (64 * unit);
    path.setAttribute('transform', `translate(${(start + width / 2) / unit - 96 * sx} 0) scale(${sx} 1)`);
    path.style.strokeWidth = String(width / (unit * sx));
    // The recording dot finishes its morph on those same stems.
    setLength(barFrame, '--pause-width', width / scale);
    setLength(mainBtn, '--pause-gap', gap / scale);
    setLength(mainBtn, '--pause-x', start / scale - 2.5);
    setLength(mainBtn, '--pause-y', (13 - 10.125 - width / scale) / 2);
  } else {
    // Phosphor Stop occupies 40..216 of the 256-unit viewBox, or 11 DIP at 16.
    const unit = 16 * scale / 256;
    const side = Math.round(176 * unit);
    const size = side / (176 * unit);
    const offset = start => (Math.round(start + 8 * scale - side / 2) - start) / unit - 40 * size;
    path.setAttribute('transform', `translate(${offset(x)} ${offset(y)}) scale(${size})`);
  }
}

let stopOffset = 0;

// Centre and left docks add digits to the right. The right dock grows left.
function fitBar() {
  fitBarIcons();
  setLength(barFrame, '--pixel', 1 / devicePixelRatio);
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
  let b, width, growth, stopWidth, start, x, at, min, max, reserve, natural;
  const steps = fallback.values();
  for (;;) {
    b = bar.getBoundingClientRect();
    const stop = stopBtn.getBoundingClientRect();
    // DOMRect includes the previous transform. Don't feed its float error
    // back into a pinned edge or a half-pixel tie at the reveal boundary.
    width = layoutUnit(b.width);
    stopWidth = layoutUnit(stop.width);
    // Removing a control can move Stop by half a device pixel at 150%.
    // Align its origin before fitting the rest of the row around a held hit.
    natural = layoutUnit(stop.left - b.left - stopOffset);
    start = pixel(natural);
    // Keep centring on the folded width even after the name has opened.
    // Moving the window and undoing an offset cannot paint atomically.
    growth = screenGrowth();
    // Measure the natural row before its trailing inset absorbs rounding.
    const anchorWidth = layoutUnit(moreBtn.getBoundingClientRect().right - b.left) + 5 - growth;
    x = h === 'right' ? pixel(origin) - pixel(width) : h === 'center' ? pixel(origin + (stopGrowth - anchorWidth) / 2) : pixel(origin);
    const inset = Math.max(0, Math.min(edge, (right - left - width) / 2));
    min = left + inset;
    max = right - inset - width;
    let lo = min, hi = max;
    if (heldStop) {
      lo = hi = (h === 'right' ? heldStop.right - stopWidth : heldStop.left) - start;
    } else if (previous && stopWidth >= previous.width) {
      lo = Math.max(lo, previous.right - stopWidth - start);
      hi = Math.min(hi, previous.left - start);
    }
    // When there is nothing left to fold on the growing side, leave
    // enough space now to avoid moving a hovered Stop at rollover.
    if (live && !heldStop && !releasingStop && room >= width) {
      if (h === 'right' && !hideBtn.offsetWidth && !chScreen.offsetWidth) lo = Math.max(lo, min + (reserve ??= clockRoom()));
      if (h !== 'right' && !askBtn.offsetWidth && !peopleBtn.offsetWidth) hi = Math.min(hi, max - (reserve ??= clockRoom()));
    }
    // Reserve room on the opening side before hover, even when a
    // centred bar would otherwise run out of margin partway through.
    const opened = pixel(anchorWidth + layoutWidth(screenName) + 8);
    const extra = live && chScreen.classList.contains('live') ? Math.max(0, opened - width) : 0;
    const name = bar.hasAttribute('data-icon-screen') ? 0 : extra;
    // Do not move Stop to reserve space for a future hover. Once the
    // clock needs that space, the screen stays an icon at this dock.
    const clock = h === 'center' ? stopGrowth : 0;
    const reserveName = width + extra - clock <= room ? extra : 0;
    const resting = h === 'right' ? Math.max(x, min + reserveName) : Math.min(x, max - reserveName + clock);
    // Undo only the travel due to a temporary warning when it clears.
    const preferred = previous && previous.width > stopWidth ?
      previous.left + Math.min(previous.grewLeft, previous.width - stopWidth) - start : resting;
    at = Math.max(min, Math.min(max, Math.max(lo, Math.min(hi, preferred))));
    if (!live) break;
    const fits = clock <= 0 || !name || resting + name <= max + .02;
    if (fits && width + name <= room && at >= lo - .02 && at <= hi + .02) break;
    let step;
    do { step = steps.next().value; } while (step && bar.hasAttribute('data-' + step));
    if (!step) break;
    bar.toggleAttribute('data-' + step, true);
  }
  if (releasingStop) {
    const { from, to } = releasingStop;
    const remaining = Math.max(0, Math.min(1, (stopWidth - to.width) / (from.width - to.width)));
    at = to.left + (from.left - to.left) * remaining - start;
  }
  // A compaction can move the pad without resizing the bar. Publish the
  // clip with the layout so even a press before ResizeObserver hits Stop.
  const base = h === 'right' ? origin - width : origin;
  const top = parseFloat(style.top);
  at = pixel(at);
  const delta = at - x;
  // Round the absolute target once so separate margins cannot accumulate a layout unit.
  const offset = layoutUnit(at + start) - layoutUnit(at) - natural;
  if (stopWidth && stopOffset !== offset) {
    stopOffset = offset;
    stopBtn.style.left = stopOffset + 'px';
  }
  alignIcons(b, at, pixel(top));
  setLength(barFrame, '--origin-x', x - base);
  setLength(barFrame, '--origin-y', layoutUnit(pixel(top) - top));
  setLength(barFrame, '--slide', delta);
  fitStack(h, at, pixel(width), growth, left, right);
  alignPanelIcons();
  alignTxIcons();
  if (live) updateReveal(width, start, stopWidth);

  // The clip and the full layout travel together. The reveal itself never
  // interpolates between a previous clock position and a new one.
  lastTarget = null;
  if (!small) return;
  const next = { left: at + start, right: at + start + stopWidth, width: stopWidth };
  next.grewLeft = previous ? Math.max(0, previous.grewLeft + previous.left - next.left) : 0;
  lastTarget = next;
  if (!previous || heldStop || REDUCED.matches) return;
  const side = h === 'right' ? 'right' : 'left';
  if (Math.abs(previous[side] - next[side]) < .1) return;
  const travel = Math.max(min - at, Math.min(max - at, previous[side] - next[side]));
  settleBar?.cancel();
  settleBar = null;
  if (Math.abs(travel) < .1) return;
  settleBar = barFrame.animate([{ '--slide': pixel(delta + travel) + 'px' }, { '--slide': delta + 'px' }], SETTLE);
  settleBar.onfinish = e => { if (e.target === settleBar) settleBar = null; };
}

// CSS can round a half-pixel tie differently from JS. Keep the measured
// full frame width while the screen name opens and closes.
let foldedWidth = 0;
function fitStack(h, at, width, growth, left, right) {
  // Wrap text once when a control finishes entering or leaving. The
  // display name's width is already excluded from the reference.
  const nameOnly = a => a.effect.target === chScreen && chScreen.classList.contains('live') && a.transitionProperty === 'width';
  // Only the reference width waits for the controls to settle. A display
  // change must still move and cap the stack, even during a frozen fold.
  const settling = releasingStop || widthTransitions().some(a => !nameOnly(a));
  if (!growth && !settling) foldedWidth = width;
  if (!foldedWidth) foldedWidth = pixel(width - growth);
  const span = Math.min(Math.max(360, foldedWidth), right - left);
  const start = h === 'right' ? at + width - foldedWidth : at;
  // A free placement near an edge can pin the host without docking the bar.
  const align = place.dock === 'right' ? 1 : place.dock === 'left' ? 0 : .5;
  const origin = start + (foldedWidth - span) * align;
  const x = pixel(Math.max(left, Math.min(origin, right - span)));
  // At a side dock, keep Welcome aligned with the bar and use all the room to the opposite edge.
  const margin = align === .5 ? MARGIN : 0;
  const welcomeLeft = place.dock === 'left' ? start : left + margin;
  const welcomeRight = place.dock === 'right' ? start + foldedWidth : right - margin;
  const welcomeWidth = Math.min(span, welcomeRight - welcomeLeft);
  setLength(panel, '--welcome-width', welcomeWidth);
  setLength(panel, '--welcome-x', pixel(Math.max(welcomeLeft, Math.min(origin, welcomeRight - welcomeWidth))));
  for (const el of [panel, txBox]) {
    setLength(el, '--stack-x', x);
    setLength(el, '--stack-width', span);
  }
}

// Toasts, feature lists and the in-call picker keep their own widths and
// centre on the bar as far as the edge of the window allows.
function placePopover() {
  if (panel.hidden) return;
  if (panel.classList.contains('more-open')) {
    alignMoreRight();
    alignPanelIcons();
    return;
  }
  const width = panel.offsetWidth;
  const side = window.CallmdLayout.cardSide(place, width, innerWidth, MARGIN);
  const x = place.h === 'center' ? (innerWidth - width) / 2 : place.h === 'right' ? innerWidth - side - width : side;
  setLength(panel, '--popover-x', pixel(x));
  alignPanelIcons();
}
new ResizeObserver(placePopover).observe(panel);
new ResizeObserver(alignTxIcons).observe(txBox);
for (const event of ['transitionend', 'transitioncancel', 'animationend', 'animationcancel']) {
  panel.addEventListener(event, () => alignPanelIcons());
}
for (const event of ['transitionend', 'transitioncancel']) {
  txBox.addEventListener(event, () => alignTxIcons());
}
