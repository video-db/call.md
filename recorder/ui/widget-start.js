'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Sizing the window to the bar and the panel, then the first render. */

// The main process sizes the window to the bar and the panel and keeps the bar in place.
let lastSize = '';
let lastBar;
let pendingWidth;
function reportSize() {
  if (place.held) return;
  // Paint and shape every frame locally. Moving the native window to match
  // intermediate widths would chase the renderer a frame behind.
  const motion = [releasingStop?.motion, settleBar, ...widthTransitions()].find(a => a?.playState === 'running');
  if (motion !== pendingWidth) {
    pendingWidth = motion;
    if (motion) {
      const retry = () => requestAnimationFrame(reportSize);
      motion.finished.then(retry, retry);
    }
  }
  // Cards can open or close mid-transition. Report them immediately against
  // the last stable bar. A width frozen during a fold is already at rest.
  if (!motion || !lastBar) {
    const { width, height } = bar.getBoundingClientRect();
    lastBar = { width, height: Math.ceil(height), nameWidth: Math.ceil(width) - Math.ceil(width - screenGrowth()) };
  }
  const p = panel.hidden ? null : panel.getBoundingClientRect();
  // The ⋯ list hangs from the bar's right end, not its centre: a window centred on the bar needs
  // 2 × list − bar of width for a list wider than the bar to fit, or its left is cut off.
  const pw = p ? (panel.classList.contains('more-open') && p.width > lastBar.width ? 2 * p.width - lastBar.width : p.width) : 0;
  // With the transcript showing, the room beyond the bar holds it and the panel beyond it (its own size, not
  // its size mid-transition).
  // The transcript's wanted height, not the one the room allows now: a window too short for it then grows.
  const t = txOn ? { width: txBox.offsetWidth, height: Math.max(txBox.offsetHeight, txWant) } : null;
  const ph = (p ? Math.ceil(p.height) : 0) + (t ? Math.ceil(t.height) + (p ? GAP : 0) : 0);
  const size = { type: 'size', bar: { ...lastBar, width: Math.ceil(lastBar.width) }, panel: p || t ? { width: Math.ceil(Math.max(pw, t ? t.width : 0)), height: ph } : null };
  const key = JSON.stringify(size);
  if (key === lastSize) return;
  lastSize = key;
  send(size);
}
const sizes = new ResizeObserver(() => {
  fitBar();
  reportSize();
  if (tipOn) tipSync(); // the bar's buttons slide as others fold in and out: the tooltip stays on its own
});
sizes.observe(bar);
sizes.observe(stopBtn);
sizes.observe(chScreen);
sizes.observe(panel);
sizes.observe(txBox);
window.addEventListener('resize', fitBar);
// Moving between displays need not change the window's DIP dimensions.
new ResizeObserver(fitBar).observe(document.documentElement, { box: 'device-pixel-content-box' });
// Width transitions can be interrupted or held at their current value by a fold.
function screenWidthHint() {
  const running = chScreen.getAnimations().some(a => a.transitionProperty === 'width' && a.playState === 'running');
  chScreen.style.willChange = running ? 'width' : '';
}
for (const event of ['transitionrun', 'transitionend', 'transitioncancel']) {
  chScreen.addEventListener(event, e => {
    if (e.target === chScreen && e.propertyName === 'width') screenWidthHint();
  });
}
bar.addEventListener('transitionend', e => {
  if (e.propertyName === 'transform' || e.propertyName === 'left') alignIcons(bar.getBoundingClientRect());
});

applyLayout(place);
render();
reportSize();
let refreshShape = null;
const shapeId = document.documentElement.classList.contains('win') ? crypto.randomUUID() : undefined;
send({ type: 'ready', shapeId });

// Shaped windows. Position changes and transforms can move a card without resizing it.
// Electron clips drawing as well as input, so include the tooltip while it is visible.
function watchShape() {
  if (document.documentElement.classList.contains('shaped')) return;
  nativeHit = true;
  document.documentElement.classList.add('shaped');
  // The banner's round close button straddles the panel's top-left corner.
  const elements = [surface, panel, txBox, msgClose, tipEl];
  // Crossing the shape's edge can leave the window without another mousemove.
  document.addEventListener('mouseenter', e => {
    pointer = { clientX: e.clientX, clientY: e.clientY };
    trackPeek(e);
  });
  panel.addEventListener('pointerleave', () => panel.classList.remove('pointer-in'));
  let frame = 0;
  let last = '';
  function schedule() {
    if (!frame) frame = requestAnimationFrame(report);
  }
  function report() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (releasingStop) fitBar();
    const inMotion = Boolean(changing || settleBar || releasingStop);
    if (inMotion) schedule();
    const parts = [];
    for (const el of elements) {
      if (el.hidden) continue;
      if (el === msgClose && (!panel.matches('.banner.pointer-in:not(.morphing)') || panel.hidden)) continue;
      if (el.getAnimations().some((a) => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)) schedule();
      const style = getComputedStyle(el);
      if (style.opacity === '0') continue;
      const { x, y, width, height } = el === surface ? visibleBarRect() : el.getBoundingClientRect();
      if (!width || !height) continue;
      const r = style.borderTopLeftRadius;
      const radius = r.endsWith('%') ? Math.min(width, height) * parseFloat(r) / 100 : parseFloat(r);
      // A subpixel error at the pinned edge can add a whole DIP when the
      // native region rounds outward. Keep the moving reveal clip exact.
      const pinned = el === surface && barFrame.dataset.h === 'right' && !changing && !compactActive();
      const span = pinned ? pixel(x + width) - x : width;
      const part = { x, y, width: span, height, radius };
      if (shapeId && el === surface) part.surface = true;
      parts.push(part);
      if (el === tipEl) {
        // Only half of the tooltip's rotated 8 px square extends beyond its box.
        const center = x + parseFloat(style.getPropertyValue('--ax'));
        const below = el.classList.contains('below');
        for (let row = 0; row < 6; row++) {
          const half = 6 - row;
          parts.push({ x: center - half, y: below ? y - row - 1 : y + height + row, width: 2 * half, height: 1 });
        }
      }
    }
    // Send the settled frame even if its geometry matches the last moving one.
    const moving = shapeId && (inMotion || Boolean(frame) || chScreen.getAnimations().some(a => a.transitionProperty === 'width' && a.playState === 'running'));
    if (moving) schedule();
    const key = JSON.stringify([parts, moving]);
    if (key === last) return;
    last = key;
    send({ type: 'shape', parts, moving, shapeId });
  }
  const moved = new MutationObserver(schedule);
  const resized = new ResizeObserver(schedule);
  for (const el of elements) {
    moved.observe(el, { attributes: true });
    resized.observe(el);
  }
  // Schedule before paint. ResizeObserver alone can trail a clock or badge
  // update by one frame if the new state arrived between animation frames.
  moved.observe(timeEl, { childList: true });
  moved.observe(leftEl, { childList: true, attributes: true, attributeFilter: ['hidden'] });
  moved.observe(barFrame, { attributes: true, subtree: true, attributeFilter: ['style', 'data-changing', 'data-size'] });
  // Both a new display and a replacement question can keep the same DIP bounds.
  refreshShape = () => {
    last = '';
    schedule();
  };
  window.addEventListener('resize', refreshShape);
  report();
}
