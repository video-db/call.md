/*
 * Where the floating controls' window goes, and where the bar and the panel
 * (live transcript, messages, questions) sit inside it.
 *
 * The bar never moves when the panel opens or closes. The panel opens above
 * the bar in the bottom half of the screen and below it in the top half (or
 * the other side, when it does not fit). Near a side edge the panel slides sideways instead of pushing the
 * bar. Positions inside the window are pinned to the side that stays still
 * while the window resizes (the bottom when the panel is above, the top when
 * it is below; the centre, or the screen edge the window touches), so nothing
 * jumps for a frame either.
 *
 * main.js uses place() for the window bounds; widget.js applies the result.
 * Node tests require this file.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdLayout = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const MARGIN = 16; // transparent edge around the controls, for their shadow
  const GAP = 8; // between the panel and the bar

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

  /**
   * anchor: { x, bottom }  where the bar is: its centre, and its bottom edge plus MARGIN (screen points)
   * area:   the display's work area { x, y, width, height }
   * bar:    { width, height } of the bar; panel: { width, height }, or null when nothing shows above it
   *         (the room kept for the panel); content: { width, height } of what the panel shows now, if known
   *
   * Returns {
   *   bounds: { x, y, width, height }   the window
   *   h: 'center' | 'left' | 'right'     how the parts are pinned sideways
   *   v: 'above' | 'below'               where the panel opens
   *   barSide, panelSide                 distance from the pinned side (left or right modes)
   *   panelCenter                        the bar's centre, from the pinned side: a narrower panel centres on it
   *   room                               the panel's height that fits on that side (a taller panel scrolls)
   *   anchor: { x, bottom }              the anchor kept on screen (save this)
   * }
   */
  function place({ anchor, area, bar, panel, content = null, margin = MARGIN, gap = GAP }) {
    const bw = Math.max(1, Number(bar && bar.width) || 1);
    const bh = Math.max(1, Number(bar && bar.height) || 1);
    const pw = panel ? Math.max(1, Number(panel.width) || 1) : 0;
    const want = panel ? Math.max(1, Number(panel.height) || 1) : 0;

    // The bar itself always stays on screen, wherever it is put.
    const cx = Math.round(clamp(anchor.x, area.x + margin + bw / 2, area.x + area.width - margin - bw / 2));
    const barBottom = Math.round(clamp(anchor.bottom - margin, area.y + margin + bh, area.y + area.height - margin));

    // Towards the middle of the screen: below the bar in the top half, above it in the bottom half; the other side only when what
    // shows does not fit there and fits there. The room kept for the panel is then at
    // most what that side has: the bar is never pushed to make room, and a taller panel scrolls.
    const roomAbove = Math.max(0, barBottom - bh - margin - area.y - gap);
    const roomBelow = Math.max(0, area.y + area.height - (barBottom + margin) - gap);
    const shown = content && Number(content.height) > 0 ? Math.min(want, Number(content.height)) : want;
    const upper = barBottom - bh / 2 < area.y + area.height / 2;
    const [first, second, firstRoom, secondRoom] = upper ? ['below', 'above', roomBelow, roomAbove] : ['above', 'below', roomAbove, roomBelow];
    // In the top half there is always at least as much room below, and in the bottom half above, so the panel
    // keeps the middle side and scrolls unless only the other side holds it.
    const v = !panel ? 'above' : firstRoom >= shown || secondRoom < shown ? first : second;
    const ph = panel ? Math.max(1, Math.min(want, v === 'above' ? roomAbove : roomBelow)) : 0;
    // Even, so the centre of the window is a whole point and a centred bar sits exactly on its anchor.
    const width = Math.ceil((Math.max(bw, pw) + 2 * margin) / 2) * 2;
    const height = Math.ceil(bh + 2 * margin + (panel ? ph + gap : 0));

    // Sideways: centred on the bar, or against the screen edge it would cross.
    let x = Math.round(cx - width / 2);
    let h = 'center';
    if (x < area.x) {
      x = area.x;
      h = 'left';
    } else if (x + width > area.x + area.width) {
      x = area.x + area.width - width;
      h = 'right';
    }
    let y = v === 'below' ? barBottom - bh - margin : barBottom + margin - height;
    // A screen too short for both: the window stays on it (only then can the bar shift).
    y = Math.round(clamp(y, area.y, area.y + area.height - height));

    let barSide = 0;
    let panelSide = 0;
    if (h === 'left') {
      barSide = cx - bw / 2 - x;
      panelSide = panel ? clamp(cx - pw / 2 - x, margin, width - margin - pw) : 0;
    } else if (h === 'right') {
      barSide = x + width - (cx + bw / 2);
      panelSide = panel ? clamp(x + width - (cx + pw / 2), margin, width - margin - pw) : 0;
    }
    return {
      bounds: { x, y, width, height },
      h,
      v,
      barSide: Math.round(barSide),
      panelSide: Math.round(panelSide),
      panelCenter: h === 'left' ? Math.round(cx - x) : h === 'right' ? Math.round(x + width - cx) : 0,
      room: Math.floor(ph),
      anchor: { x: cx, bottom: barBottom + margin },
    };
  }

  /** Where the bar is on screen, in points: its left, top, width and height. For tests and checks. */
  function barRect(layout, bar, margin = MARGIN) {
    const { bounds, h, v, barSide } = layout;
    const left = h === 'left' ? bounds.x + barSide : h === 'right' ? bounds.x + bounds.width - barSide - bar.width : bounds.x + (bounds.width - bar.width) / 2;
    const top = v === 'below' ? bounds.y + margin : bounds.y + bounds.height - margin - bar.height;
    return { left: Math.round(left), top: Math.round(top), width: bar.width, height: bar.height };
  }

  return { MARGIN, GAP, place, barRect };
});
