'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Sizing the window to the bar and the panel, then the first render. */

// The main process sizes the window to the bar and the panel and keeps the bar in place.
let lastSize = '';
function reportSize() {
  if (place.held) return;
  const b = bar.getBoundingClientRect();
  const p = panel.hidden ? null : panel.getBoundingClientRect();
  // The ⋯ list hangs from the bar's right end, not its centre: a window centred on the bar needs
  // 2 × list − bar of width for a list wider than the bar to fit, or its left is cut off.
  const pw = p ? (panel.classList.contains('more-open') && p.width > b.width ? 2 * p.width - b.width : p.width) : 0;
  // With the transcript showing, the room beyond the bar holds it and the panel beyond it (its own size, not
  // its size mid-transition).
  // The transcript's wanted height, not the one the room allows now: a window too short for it then grows.
  const t = txOn ? { width: txBox.offsetWidth, height: Math.max(txBox.offsetHeight, txWant) } : null;
  const ph = (p ? Math.ceil(p.height) : 0) + (t ? Math.ceil(t.height) + (p ? GAP : 0) : 0);
  const size = { type: 'size', bar: { width: Math.ceil(b.width), height: Math.ceil(b.height) }, panel: p || t ? { width: Math.ceil(Math.max(pw, t ? t.width : 0)), height: ph } : null };
  const key = JSON.stringify(size);
  if (key === lastSize) return;
  lastSize = key;
  send(size);
}
const sizes = new ResizeObserver(() => {
  reportSize();
  if (tipOn) tipSync(); // the bar's buttons slide as others fold in and out: the tooltip stays on its own
});
sizes.observe(bar);
sizes.observe(panel);
sizes.observe(txBox);

render();
reportSize();
send({ type: 'ready' });

// X11 only. Position changes and transforms can move a card without resizing it.
// Electron clips drawing as well as input, so include the tooltip while it is visible.
function watchShape() {
  if (nativeHit) return;
  nativeHit = true;
  document.documentElement.classList.add('x11-shape');
  const elements = [bar, panel, txBox, tipEl];
  let frame = 0;
  let last = '';
  function schedule() {
    if (!frame) frame = requestAnimationFrame(report);
  }
  function report() {
    cancelAnimationFrame(frame);
    frame = 0;
    const parts = [];
    for (const el of elements) {
      if (el.hidden) continue;
      if (el.getAnimations().some((a) => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)) schedule();
      const style = getComputedStyle(el);
      if (style.opacity === '0') continue;
      const { x, y, width, height } = el.getBoundingClientRect();
      if (width && height) parts.push({ x, y, width, height, radius: parseFloat(style.borderTopLeftRadius) });
    }
    const key = JSON.stringify(parts);
    if (key === last) return;
    last = key;
    send({ type: 'shape', parts });
  }
  const moved = new MutationObserver(schedule);
  const resized = new ResizeObserver(report);
  for (const el of elements) {
    moved.observe(el, { attributes: true });
    resized.observe(el);
  }
  window.addEventListener('resize', () => {
    last = ''; // A new display can resize the native window even if the bar stays put.
    schedule();
  });
  report();
}
