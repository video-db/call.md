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

  const BAR_HEIGHT = 40;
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
   *   cardBounds                         space reserved for the controls, excluding spare drag room
   *   barTop                             offset from the work area top after a card drag
   *   held                               freeze size reports only until release
   *   h: 'center' | 'left' | 'right'     how the parts are pinned sideways
   *   v: 'above' | 'below'               where the panel opens
   *   nameShift                          settled name offset already included in the native anchor
   *   barSide, panelSide                 distance from the pinned side (left or right modes)
   *   panelCenter                        the bar's centre, from the pinned side: a narrower panel centres on it
   *   room                               the panel's height that fits on that side (a taller panel scrolls)
   *   anchor: { x, bottom }              the anchor kept on screen (save this)
   * }
   */
  function place({ anchor, area, bar, panel, content = null, hold = null, keepFrame = false, previous = null, margin = MARGIN, gap = GAP }) {
    const bw = Math.max(1, Number(bar && bar.width) || 1);
    const bh = Math.max(1, Number(bar && bar.height) || BAR_HEIGHT);
    const pw = panel ? Math.max(1, Number(panel.width) || 1) : 0;
    const want = panel ? Math.max(1, Number(panel.height) || 1) : 0;

    // Keep the host centred if the name would push it against a display
    // edge. The renderer takes up any remaining growth inside the frame.
    const width = Math.ceil((Math.max(bw, pw) + 2 * margin) / 2) * 2;
    const spare = area.x + area.width - width / 2 - anchor.x;
    const growth = anchor.nameShift || 0;
    const pinned = growth > 0 && (anchor.x - width / 2 < area.x || spare < 0);
    const nameShift = pinned && area.width >= width ? (spare < 0 ? -growth : growth) : clamp(growth, 0, spare);
    // The bar itself always stays on screen, wherever it is put.
    const cx = Math.round(clamp(anchor.x + nameShift, area.x + margin + bw / 2, area.x + area.width - margin - bw / 2));
    let barBottom = Math.round(clamp(anchor.bottom - margin, area.y + margin + bh, area.y + area.height - margin));

    // During a drag the native window spans both sides so the old card can fade
    // out in place. Freeze the visible stack, not the window's spare room.
    let side = hold?.side;
    const frozen = hold && Math.min(hold.height, area.height - bh - 2 * margin - gap);
    if (frozen > 0) {
      const minAbove = area.y + margin + bh + gap + frozen;
      const maxBelow = area.y + area.height - margin - gap - frozen;
      const fits = side === 'above' ? barBottom >= minAbove : barBottom <= maxBelow;
      if (!fits && !hold.flipped) side = side === 'above' ? 'below' : 'above';
      // A reversal all the way to the opposite edge stops the pair together.
      if (side === 'above') barBottom = Math.max(barBottom, minAbove);
      else barBottom = Math.min(barBottom, maxBelow);
    }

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
    // Keep the side while dragging. After release, cross a tenth of the work area
    // past its middle before switching, even when another size report comes in.
    const inBand = Math.abs(barBottom - bh / 2 - area.y - area.height / 2) <= area.height * 0.1;
    const preferred = firstRoom >= shown || secondRoom < shown ? first : second;
    const v = !panel ? 'above' : side || (inBand && previous) || preferred;
    const ph = frozen > 0 ? frozen : panel ? Math.max(1, Math.min(want, v === 'above' ? roomAbove : roomBelow)) : 0;
    // At the very edge even the gap can run out while the side is held.
    const available = v === 'above' ? barBottom - bh - margin - area.y : area.y + area.height - barBottom - margin;
    const height = Math.ceil(bh + 2 * margin + (panel ? Math.min(ph + gap, Math.max(0, available)) : 0));

    // Sideways: centred on the bar, or against the screen edge it would cross.
    // A freely placed bar near an edge keeps the same pin as it opens.
    let x = Math.round((pinned ? anchor.x : cx) - width / 2);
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
    // Keep the drag origin through release and dismissal. Shrink only from the bottom
    // so even a frame painted with the old bounds puts the bar at the same screen Y.
    const anchored = frozen > 0 || keepFrame;
    const frameHeight = frozen > 0 || content ? area.height : Math.max(height, barBottom + margin - area.y);
    const cardBounds = { x, y, width, height };
    return {
      bounds: anchored ? { x, y: area.y, width, height: frameHeight } : cardBounds,
      cardBounds,
      barTop: anchored ? barBottom - bh - area.y : null,
      held: frozen > 0,
      h,
      v,
      nameShift,
      barSide: Math.round(barSide),
      panelSide: Math.round(panelSide),
      panelCenter: h === 'left' ? Math.round(cx - x) : h === 'right' ? Math.round(x + width - cx) : 0,
      room: Math.floor(ph),
      anchor: { x: cx, bottom: barBottom + margin },
    };
  }

  /**
   * What the page needs of a layout to place the bar and the cards (widget-placement.js): main.js sends these. A
   * field left out is undefined on the page: without panelCenter, a card near an edge sits where a panel as wide
   * as the window's room would, well off to the edge's side.
   */
  const PAGE_KEYS = Object.freeze(['h', 'v', 'barSide', 'panelSide', 'panelCenter', 'room', 'barTop', 'held', 'nameShift']);
  function forPage(layout) {
    return Object.fromEntries(PAGE_KEYS.map((k) => [k, layout[k]]));
  }

  /**
   * Where a card `width` wide sits in a window `inner` wide, from the pinned side (left or right modes): centred on the
   * bar, sliding only as far as it must to keep `margin` from the window's edge, which is the screen's edge on the
   * pinned side. Centred, the window is centred on the bar and CSS centres the card.
   */
  function cardSide(layout, width, inner, margin = MARGIN) {
    if (layout.h === 'center' || !(Number(layout.panelCenter) > 0)) return layout.panelSide;
    const w = Math.max(0, Number(width) || 0);
    return Math.round(Math.min(Math.max(layout.panelCenter - w / 2, margin), Math.max(margin, inner - margin - w)));
  }

  /** Where the bar is on screen, in points: its left, top, width and height. For tests and checks. */
  function barRect(layout, bar, margin = MARGIN) {
    const { bounds, h, v, barSide } = layout;
    const left = h === 'left' ? bounds.x + barSide : h === 'right' ? bounds.x + bounds.width - barSide - bar.width : bounds.x + (bounds.width - bar.width) / 2;
    const top = bounds.y + (layout.barTop ?? (v === 'below' ? margin : bounds.height - margin - bar.height));
    return { left: Math.round(left), top: Math.round(top), width: bar.width, height: bar.height };
  }

  /*
   * Where the bar settles after a drag: where it was dropped, or, when let go near one, the nearest of bottom left,
   * bottom centre and bottom right, or top left, top centre and top right, of the screen it was dropped on. Each place keeps
   * the bar as far from the screen's edges as the bottom centre start does from the bottom (EDGE between the window
   * and the edge), and a bar that grows or narrows there keeps its corner.
   */
  const EDGE = 8; // between the window and the screen's edge, as main.js's start at the bottom centre
  const SETTLE_MS = 240; // the bar's glide into its place

  const DOCK_H = ['center', 'left', 'right']; // the centre first: it wins a tie
  const isDock = (d) => Boolean(d) && DOCK_H.includes(d.h) && (d.v === 'top' || d.v === 'bottom');

  function containsBar(rect, x, y) {
    const radius = rect.height / 2;
    const cx = clamp(x, rect.left + radius, rect.right - radius);
    return Math.hypot(x - cx, y - rect.top - radius) <= radius;
  }

  // The full layout stays still. Only the window around Stop changes.
  function revealInsets(bar, stop) {
    const z = bar.width / bar.layoutWidth || 1;
    return { left: Math.round((stop.left - bar.left) / z) - 31, right: Math.round((bar.right - stop.right) / z) - 4 };
  }

  // Side docks already track the outer edge through dockAnchor. Keep the saved centre untouched.
  function screenAnchor(anchor, area, bar) {
    const at = anchor.dock ? dockAnchor({ dock: anchor.dock, area, bar }) : anchor;
    if (anchor.dock && anchor.dock.h !== 'center') return at;
    // A pinned inset rounds distance - width/2 up at half points. Use
    // the difference of the two rounded halves so odd widths agree.
    const nameShift = Math.floor(bar.width / 2) - Math.floor((bar.width - (bar.nameWidth || 0)) / 2);
    return { ...at, nameShift };
  }

  /** The anchor that puts the bar at a dock ({ h: 'left' | 'center' | 'right', v: 'top' | 'bottom' }) on a work area. */
  function dockAnchor({ dock, area, bar, margin = MARGIN, edge = EDGE }) {
    const bw = Math.max(1, Number(bar && bar.width) || 1);
    const bh = Math.max(1, Number(bar && bar.height) || BAR_HEIGHT);
    const inset = margin + edge; // from the bar's side to the screen's
    const x = dock.h === 'left' ? area.x + inset + bw / 2 : dock.h === 'right' ? area.x + area.width - inset - bw / 2 : area.x + area.width / 2;
    const bottom = dock.v === 'top' ? area.y + inset + bh + margin : area.y + area.height - edge;
    // place rounds the side inset upwards at half points. Round odd widths towards the dock.
    return { x: dock.h === 'left' ? Math.floor(x) : Math.round(x), bottom: Math.round(bottom) };
  }

  /**
   * Where a bar dropped at anchor settles: { dock, anchor }. It stays where it was dropped (dock null) unless it was let
   * go within SNAP_RANGE of one of the six places (bottom or top left, centre, right), which then catches it. Free
   * placement anywhere is kept; the places only help line it up.
   */
  const SNAP_RANGE = 56;
  function snap({ anchor, area, bar, margin = MARGIN, edge = EDGE, range = SNAP_RANGE }) {
    let best = null;
    for (const v of ['bottom', 'top']) {
      for (const h of DOCK_H) {
        const at = dockAnchor({ dock: { h, v }, area, bar, margin, edge });
        const d = Math.hypot(at.x - anchor.x, at.bottom - anchor.bottom);
        if (!best || d < best.d) best = { d, dock: { h, v }, anchor: at };
      }
    }
    if (best.d > range) return { dock: null, anchor: { x: Math.round(anchor.x), bottom: Math.round(anchor.bottom) } };
    return { dock: best.dock, anchor: best.anchor };
  }

  /** The bar on its way from where it was dropped to its place: t from 0 to 1, easing out so it settles gently. */
  function glide(from, to, t) {
    const k = t >= 1 ? 1 : t <= 0 ? 0 : 1 - Math.pow(1 - t, 3);
    return { x: Math.round(from.x + (to.x - from.x) * k), bottom: Math.round(from.bottom + (to.bottom - from.bottom) * k) };
  }

  /*
   * The transcript's side panel (sidepanel.js): a tall panel about 400 wide against the left or right edge of a
   * screen, from just under its top to above the bar's row at the bottom. Its window has a little transparent room
   * round the panel for its shadow.
   */
  const SIDE = Object.freeze({ width: 400, edge: 12, top: 12, bottom: 80, pad: 10, min: 240, clear: 8, floor: 196 });

  /** The side panel's window on a display's work area, against its left or right edge. */
  function sidePanel({ area, edge }) {
    const width = SIDE.width + 2 * SIDE.pad;
    const left = edge === 'left';
    const x = left ? area.x + SIDE.edge - SIDE.pad : area.x + area.width - SIDE.edge - SIDE.width - SIDE.pad;
    const y = area.y + SIDE.top - SIDE.pad;
    const height = Math.max(SIDE.width, area.height - SIDE.top - SIDE.bottom + 2 * SIDE.pad);
    // Never past the work area's bottom: on a short screen the window's top inset would otherwise push it a few
    // pixels below.
    return { x: Math.round(x), y: Math.round(y), width, height: Math.round(Math.min(height, area.y + area.height - y)) };
  }

  /**
   * The tallest stretch of a window's column (its x and width, from y to y + height) that keeps `clear` away from
   * each of the rects beside it: { y, height }. Rects that do not reach into the column are no matter.
   */
  function clearStretch(column, rects, clear = SIDE.clear) {
    const blocked = rects
      .filter((r) => r && r.x < column.x + column.width && r.x + r.width > column.x)
      .map((r) => [r.y - clear, r.y + r.height + clear])
      .sort((a, b) => a[0] - b[0]);
    let best = { y: column.y, height: 0 };
    let from = column.y;
    const end = column.y + column.height;
    for (const [top, bottom] of [...blocked, [end, end]]) {
      const to = Math.min(top, end);
      if (to - from > best.height) best = { y: from, height: to - from };
      from = Math.max(from, bottom);
    }
    return best;
  }

  /**
   * Where the side panel goes when it keeps clear of the floating controls on the same screen: { bounds, edge }.
   * room: where the controls' cards and lists open, besides the bar (the controls' window less its margin); bar: the
   * bar itself (barRect). On its own edge the panel is shortened, or starts lower, to keep clear of the room; when
   * too little is left (SIDE.min) it goes to the other edge. Only when neither edge keeps clear of the whole room does
   * it settle for clear of the bar alone, and only on a screen too small even for that does it stay as it was.
   */
  function sidePanelPlace({ area, edge, room = null, bar = null }) {
    const own = edge === 'left' ? 'left' : 'right';
    const other = own === 'left' ? 'right' : 'left';
    const min = SIDE.min + 2 * SIDE.pad;
    for (const rects of [[room, bar], [bar]]) {
      if (!rects.some(Boolean)) continue;
      for (const e of [own, other]) {
        const column = sidePanel({ area, edge: e });
        const { y, height } = clearStretch(column, rects.filter(Boolean));
        if (height >= Math.min(min, column.height)) return { bounds: { ...column, y: Math.round(y), height: Math.round(height) }, edge: e };
      }
    }
    return { bounds: sidePanel({ area, edge: own }), edge: own };
  }

  /** What the side panel keeps clear of, from the controls' layout: the room their cards and lists open in, and the bar. */
  function controlsRects(layout, bar, margin = MARGIN) {
    const b = layout.cardBounds;
    const r = barRect(layout, bar, margin);
    return {
      room: { x: b.x + margin, y: b.y + margin, width: b.width - 2 * margin, height: b.height - 2 * margin },
      bar: { x: r.left, y: r.top, width: r.width, height: r.height },
    };
  }

  // A 12 px visible inset includes the window's transparent padding. Keep the entire header reachable.
  function fitPanel(area, proposed, bar) {
    const inset = SIDE.edge - SIDE.pad;
    const left = area.x + inset, top = area.y + inset;
    const right = area.x + area.width - inset, bottom = area.y + area.height - inset;
    const width = Math.min(Math.round(proposed.width), right - left);
    let height = Math.max(SIDE.floor, Math.min(Math.round(proposed.height), bottom - top));
    let x = clamp(Math.round(proposed.x), left, right - width);
    let y = clamp(Math.round(proposed.y), top, bottom - height);
    if (bar) {
      const before = Math.floor(bar.x - SIDE.clear - width);
      const after = Math.ceil(bar.x + bar.width + SIDE.clear);
      if (x > before && x < after && y < bar.y + bar.height + SIDE.clear && y + height > bar.y - SIDE.clear) {
        // Prefer the shortest sideways move. On narrow displays use the larger space above or below.
        const sides = [before, after].filter(v => v >= left && v + width <= right);
        if (sides.length) x = sides.sort((a, b) => Math.abs(x - a) - Math.abs(x - b))[0];
        else {
          const space = clearStretch({ x, y: top, width, height: bottom - top },
            [{ ...bar, x: bar.x - SIDE.clear, width: bar.width + 2 * SIDE.clear }]);
          const start = Math.ceil(space.y), end = Math.floor(space.y + space.height);
          height = Math.min(height, Math.max(SIDE.floor, end - start));
          y = clamp(clamp(y, start, end - height), top, bottom - height);
        }
      }
    }
    return { x, y, width, height };
  }

  function panelPlacement({ id, workArea: a }, b) {
    return { id, x: (b.x - a.x) / a.width, y: (b.y - a.y) / a.height, width: b.width, height: b.height };
  }

  // Newest placement first. A missing display falls back to the controls' display, not the nearest monitor.
  function restorePanel(displays, fallback, placements, edge, controls) {
    const display = displays.find(d => d.id === placements[0]?.id) || fallback;
    const a = display.workArea;
    const saved = placements.find(p => p.id === display.id);
    const bounds = saved ? {
      x: a.x + saved.x * a.width, y: a.y + saved.y * a.height,
      width: saved.width, height: saved.height,
    } : sidePanelPlace({ area: a, edge, ...controls }).bounds;
    const { width, height } = saved || sidePanel({ area: a, edge });
    return { display, bounds: fitPanel(a, bounds, controls.bar), preferred: { width, height } };
  }

  return { containsBar, revealInsets, screenAnchor, BAR_HEIGHT, MARGIN, GAP, EDGE, SETTLE_MS, SNAP_RANGE, place, PAGE_KEYS, forPage, cardSide, barRect, isDock, dockAnchor, snap, glide, SIDE, sidePanel, clearStretch, sidePanelPlace, controlsRects, fitPanel, panelPlacement, restorePanel };
});
