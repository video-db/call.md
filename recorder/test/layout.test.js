'use strict';

// Where the floating controls sit: the bar never moves when a message or question opens.

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../ui/layout');

const area = { x: 0, y: 25, width: 1440, height: 850 }; // a laptop screen below the menu bar
const bar = { width: 238, height: 46 };
const panel = { width: 420, height: 62 };

const barAt = (anchor, p) => {
  const lay = L.place({ anchor, area, bar, panel: p });
  return { lay, rect: L.barRect(lay, bar) };
};
// The anchor of a bar from where it is on screen, as main.js works it out while the bar is dragged.
const anchorOf = (lay) => {
  const r = L.barRect(lay, bar);
  return { x: Math.round(r.left + r.width / 2), bottom: Math.round(r.top + r.height + L.MARGIN) };
};

test('in the middle of the screen the panel opens above and the bar stays put', () => {
  const anchor = { x: 720, bottom: 867 };
  const closed = barAt(anchor, null);
  const open = barAt(anchor, panel);
  assert.deepEqual(open.rect, closed.rect);
  assert.equal(open.lay.v, 'above');
  assert.equal(open.lay.h, 'center');
  assert.equal(open.lay.bounds.width, 452);
  assert.equal(open.lay.bounds.height, panel.height + 8 + bar.height + 32);
});

test('parked near the top: the panel opens below, the bar does not jump down', () => {
  const anchor = { x: 720, bottom: 25 + 16 + 46 + 16 };
  const closed = barAt(anchor, null);
  const open = barAt(anchor, panel);
  assert.equal(open.lay.v, 'below');
  assert.deepEqual(open.rect, closed.rect);
  assert.ok(open.lay.bounds.y >= area.y);
});

test('parked at the left or right edge: the panel slides sideways, the bar does not move', () => {
  for (const x of [0, 40, 1440, 1400]) {
    const anchor = { x, bottom: 867 };
    const closed = barAt(anchor, null);
    const open = barAt(anchor, panel);
    assert.deepEqual(open.rect, closed.rect, `x=${x}`);
    assert.ok(open.lay.bounds.x >= area.x && open.lay.bounds.x + open.lay.bounds.width <= area.x + area.width, `x=${x} window on screen`);
    assert.notEqual(open.lay.h, 'center', `x=${x}`);
  }
});

test('the bar is kept on screen, and the anchor saved after a drag is where the bar is', () => {
  const lay = L.place({ anchor: { x: -500, bottom: 5000 }, area, bar, panel: null });
  const rect = L.barRect(lay, bar);
  assert.ok(rect.left >= area.x + 16 && rect.top + rect.height <= area.y + area.height - 16);
  for (const p of [null, panel]) {
    for (const anchor of [{ x: 720, bottom: 867 }, { x: 30, bottom: 120 }, { x: 1430, bottom: 867 }]) {
      const placed = L.place({ anchor, area, bar, panel: p });
      assert.deepEqual(anchorOf(placed), placed.anchor, JSON.stringify({ anchor, p: Boolean(p) }));
    }
  }
});

test('a taller panel (a long coach tip) keeps the bar in place too', () => {
  const anchor = { x: 720, bottom: 867 };
  const short = barAt(anchor, panel);
  const tall = barAt(anchor, { width: 420, height: 160 });
  assert.deepEqual(tall.rect, short.rect);
});

test('anywhere on the screen: the bar stays where it is put, even with room kept for a tall panel; the panel opens on the side with room and scrolls past it', () => {
  const room = { width: 560, height: 700 }; // what main.js keeps for the largest panel
  for (const bottom of [200, 330, 470, 620, 760]) {
    const anchor = { x: 720, bottom };
    const closed = L.place({ anchor, area, bar, panel: null });
    const open = L.place({ anchor, area, bar, panel: room, content: { width: 520, height: 106 } });
    assert.deepEqual(L.barRect(open, bar), L.barRect(closed, bar), `bottom=${bottom}: the bar is not pushed`);
    assert.ok(open.bounds.y >= area.y && open.bounds.y + open.bounds.height <= area.y + area.height, `bottom=${bottom}: the window is on screen`);
    assert.ok(open.room >= 106, `bottom=${bottom}: the transcript fits (${open.room})`);
  }
  // The ⋮ list (about 600 high) near the top: it opens below, where it fits.
  const high = L.place({ anchor: { x: 720, bottom: 200 }, area, bar, panel: room, content: { width: 300, height: 600 } });
  assert.equal(high.v, 'below');
  // In the middle, where neither side holds it: the side with more room, and the list scrolls in that room.
  const mid = L.place({ anchor: { x: 720, bottom: 470 }, area, bar, panel: room, content: { width: 300, height: 600 } });
  assert.ok(mid.room < 600 && mid.room > 300, `room ${mid.room}`);
  // Near the bottom the list opens above, as always.
  assert.equal(L.place({ anchor: { x: 720, bottom: 867 }, area, bar, panel: room, content: { width: 300, height: 600 } }).v, 'above');
});

test('everywhere, on every screen: the bar never moves for a panel, the window stays on screen, the panel opens towards the middle and keeps its side', () => {
  const screens = [
    { x: 0, y: 25, width: 1440, height: 850 }, // laptop
    { x: 0, y: 33, width: 1470, height: 872 }, // MacBook Air 13"
    { x: 0, y: 0, width: 800, height: 600 }, // small
    { x: 1470, y: -400, width: 1080, height: 1880 }, // portrait display above and to the right
    { x: -1920, y: 0, width: 1920, height: 1040 }, // Windows display on the left, taskbar below
  ];
  const room = { width: 560, height: 700 };
  const contents = [null, { width: 520, height: 110 }, { width: 520, height: 160 }, { width: 420, height: 430 }, { width: 300, height: 640 }];
  for (const a of screens) {
    for (let fx = 0; fx <= 1; fx += 0.25) {
      for (let fy = 0; fy <= 1; fy += 0.05) {
        const anchor = { x: a.x + fx * a.width, bottom: a.y + fy * a.height };
        const closed = L.place({ anchor, area: a, bar, panel: null });
        const sides = new Set();
        for (const content of contents) {
          const lay = L.place({ anchor, area: a, bar, panel: content ? room : null, content });
          const where = JSON.stringify({ a, fx, fy, content });
          const b = lay.bounds;
          assert.deepEqual(L.barRect(lay, bar), L.barRect(closed, bar), `${where}: the bar did not move`);
          assert.ok(b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height, `${where}: window on screen`);
          assert.deepEqual(anchorOf(lay), lay.anchor, `${where}: the saved place is where the bar is`);
          if (!content) continue;
          const r = L.barRect(lay, bar);
          const above = r.top - 16 - 8 - a.y;
          const below = a.y + a.height - (r.top + r.height + 16) - 8;
          const upper = r.top + r.height / 2 < a.y + a.height / 2;
          // Towards the middle, unless only the other side holds it.
          const expected = upper ? (below >= content.height || above < content.height ? 'below' : 'above') : above >= content.height || below < content.height ? 'above' : 'below';
          assert.equal(lay.v, expected, `${where}: side`);
          assert.ok(lay.room >= Math.min(content.height, lay.v === 'above' ? above : below) - 1, `${where}: room ${lay.room}`);
          if (content.height <= Math.max(above, below)) assert.ok(lay.room >= Math.min(content.height, room.height), `${where}: it fits on the side it fits`);
          sides.add(lay.v);
        }
        // What shows (transcript, a question, the ⋮ list) opens on one side while one side holds them all.
        const fitsMiddleSide = contents.filter(Boolean).every((c) => {
          const lay = L.place({ anchor, area: a, bar, panel: room, content: c });
          return lay.room >= c.height;
        });
        if (fitsMiddleSide) assert.ok(sides.size <= 1, `${JSON.stringify({ a, fx, fy })}: one side, got ${[...sides]}`);
      }
    }
  }
});

test('near a screen edge the layout says where the bar\'s centre is, so a narrower panel centres on it', () => {
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  const bar = { width: 425, height: 50 };
  const panel = { width: 560, height: 700 };
  const left = L.place({ anchor: { x: 100, bottom: 120 }, area, bar, panel });
  assert.equal(left.h, 'left');
  assert.equal(left.panelCenter, Math.round(left.anchor.x - left.bounds.x));
  const right = L.place({ anchor: { x: 1400, bottom: 120 }, area, bar, panel });
  assert.equal(right.h, 'right');
  assert.equal(right.panelCenter, Math.round(right.bounds.x + right.bounds.width - right.anchor.x));
  const middle = L.place({ anchor: { x: 720, bottom: 120 }, area, bar, panel });
  assert.equal(middle.h, 'center');
  assert.equal(middle.panelCenter, 0);
});

// Where a card shows on screen, from the layout the page gets (forPage) and the card's width, as widget-placement.js
// places it: centred by CSS in the centre mode, from the pinned side otherwise.
const cardOnScreen = (lay, width) => {
  const sent = L.forPage(lay);
  const b = lay.bounds;
  const left = sent.h === 'center' ? b.x + (b.width - width) / 2 : sent.h === 'left' ? b.x + L.cardSide(sent, width, b.width) : b.x + b.width - L.cardSide(sent, width, b.width) - width;
  return { left, right: left + width, centre: left + width / 2 };
};

test('the page gets every field it places the cards by, the bar\'s centre among them', () => {
  const lay = L.place({ anchor: { x: 330, bottom: 150 }, area: { x: 0, y: 33, width: 1470, height: 872 }, bar: { width: 294, height: 50 }, panel: { width: 720, height: 700 } });
  assert.deepEqual(Object.keys(L.forPage(lay)), [...L.PAGE_KEYS]);
  assert.ok(L.PAGE_KEYS.includes('panelCenter'));
  assert.equal(L.forPage(lay).panelCenter, lay.panelCenter);
});

test('near the top, 330 points from either side, the Welcome card opens below the bar centred on it, not where a panel as wide as the room would', () => {
  // A 1470 × 905 laptop screen, its menu bar 33 high; the window keeps 720 wide for the widest panel (main.js).
  const scr = { x: 0, y: 33, width: 1470, height: 872 };
  const signedOut = { width: 294, height: 50 };
  const room = { width: 720, height: 700 };
  for (const x of [330, scr.width - 330]) {
    const lay = L.place({ anchor: { x, bottom: 150 }, area: scr, bar: signedOut, panel: room, content: { width: 420, height: 150 } });
    assert.equal(lay.v, 'below');
    assert.notEqual(lay.h, 'center', 'the window is pinned to the near edge');
    const card = cardOnScreen(lay, 420);
    assert.ok(Math.abs(card.centre - x) <= 1, `card centre ${card.centre}, bar centre ${x}`);
  }
});

test('a card above or below the bar centres on it when it fits, slides only as far as the screen edge needs, and stays in the window and on the screen', () => {
  const scr = { x: 0, y: 33, width: 1470, height: 872 };
  const room = { width: 720, height: 700 };
  for (const b of [{ width: 294, height: 50 }, { width: 427, height: 50 }]) {
    for (const bottom of [scr.y + 90, scr.y + 400, scr.y + scr.height - 8]) {
      for (let x = scr.x; x <= scr.x + scr.width; x += 15) {
        const lay = L.place({ anchor: { x, bottom }, area: scr, bar: b, panel: room, content: { width: 420, height: 150 } });
        const barMid = L.barRect(lay, b).left + b.width / 2;
        for (const w of [300, 420, 480, 520, 560, 720]) {
          const card = cardOnScreen(lay, w);
          const where = `bar at ${x},${bottom} (${lay.h}, ${lay.v}), card ${w}`;
          assert.ok(card.left >= lay.bounds.x + L.MARGIN - 0.5 && card.right <= lay.bounds.x + lay.bounds.width - L.MARGIN + 0.5, `${where}: in the window`);
          assert.ok(card.left >= scr.x + L.MARGIN - 0.5 && card.right <= scr.x + scr.width - L.MARGIN + 0.5, `${where}: on the screen`);
          const fits = barMid - w / 2 >= scr.x + L.MARGIN && barMid + w / 2 <= scr.x + scr.width - L.MARGIN;
          if (fits) assert.ok(Math.abs(card.centre - barMid) <= 1, `${where}: centred, ${card.centre} vs ${barMid}`);
          // Slid only as far as needed: against the near screen margin, no further.
          else assert.ok(Math.abs(card.left - (scr.x + L.MARGIN)) <= 0.5 || Math.abs(card.right - (scr.x + scr.width - L.MARGIN)) <= 0.5, `${where}: against the edge`);
        }
      }
    }
  }
});


test('the transcript side panel: about 400 wide against the left or right edge, tall, above the bar row', () => {
  const right = L.sidePanel({ area, edge: 'right' });
  const left = L.sidePanel({ area, edge: 'left' });
  const pad = L.SIDE.pad;
  assert.equal(right.width, 400 + 2 * pad);
  assert.equal(left.x + pad, area.x + L.SIDE.edge, 'the panel 12 from the left edge');
  assert.equal(right.x + right.width - pad, area.x + area.width - L.SIDE.edge, 'the panel 12 from the right edge');
  assert.equal(right.y + pad, area.y + L.SIDE.top);
  assert.equal(right.y + right.height - pad, area.y + area.height - L.SIDE.bottom, 'the bar row stays clear');
  assert.equal(left.height, right.height);
  // A second display to the left, with its own origin.
  const other = { x: -1920, y: 0, width: 1920, height: 1050 };
  assert.equal(L.sidePanel({ area: other, edge: 'left' }).x, -1920 + L.SIDE.edge - pad);
  // A very short screen still holds it.
  const tiny = L.sidePanel({ area: { x: 0, y: 0, width: 800, height: 300 }, edge: 'left' });
  assert.ok(tiny.height <= 300);
});

test('the side panel keeps clear of the bar and the room its cards and lists open in, and goes to the other edge when too little is left', () => {
  const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  // The controls as main.js keeps them: room for the largest list (PANEL_ROOM) above or below the bar.
  const controls = (dock, room = { width: 720, height: 700 }, on = area) => {
    const lay = L.place({ anchor: L.dockAnchor({ dock, area: on, bar }), area: on, bar, panel: room });
    return L.controlsRects(lay, bar);
  };
  const clear = (placed, rects) => [rects.room, rects.bar].every((r) => !overlaps(placed.bounds, r));

  // The rects: the room is the controls' window less its margin, and holds the bar.
  const bottomCentre = controls({ h: 'center', v: 'bottom' });
  const lay = L.place({ anchor: L.dockAnchor({ dock: { h: 'center', v: 'bottom' }, area, bar }), area, bar, panel: { width: 720, height: 700 } });
  assert.deepEqual(bottomCentre.room, { x: lay.bounds.x + L.MARGIN, y: lay.bounds.y + L.MARGIN, width: lay.bounds.width - 2 * L.MARGIN, height: lay.bounds.height - 2 * L.MARGIN });
  const r = L.barRect(lay, bar);
  assert.deepEqual(bottomCentre.bar, { x: r.left, y: r.top, width: r.width, height: r.height });

  // Bottom centre (the start): the panel is as it always was, on its own edge.
  for (const edge of ['right', 'left']) assert.deepEqual(L.sidePanelPlace({ area, edge, ...bottomCentre }), { bounds: L.sidePanel({ area, edge }), edge });
  // Nothing to keep clear of: as it always was.
  assert.deepEqual(L.sidePanelPlace({ area, edge: 'right' }), { bounds: L.sidePanel({ area, edge: 'right' }), edge: 'right' });

  // Bottom right and top right, with room for the tallest list: no room left on the right, so the left edge, full height.
  for (const v of ['bottom', 'top']) {
    const rects = controls({ h: 'right', v });
    const placed = L.sidePanelPlace({ area, edge: 'right', ...rects });
    assert.equal(placed.edge, 'left', v);
    assert.deepEqual(placed.bounds, L.sidePanel({ area, edge: 'left' }), v);
    assert.ok(clear(placed, rects), v);
    // Saved on the left already: it stays there.
    assert.deepEqual(L.sidePanelPlace({ area, edge: 'left', ...rects }), placed, v);
  }

  // Bottom right with a short room: the panel stays on the right, ending above the room.
  const low = controls({ h: 'right', v: 'bottom' }, { width: 420, height: 200 });
  const shorter = L.sidePanelPlace({ area, edge: 'right', ...low });
  const full = L.sidePanel({ area, edge: 'right' });
  assert.equal(shorter.edge, 'right');
  assert.equal(shorter.bounds.y, full.y, 'it still starts at the top');
  assert.equal(shorter.bounds.y + shorter.bounds.height, low.room.y - L.SIDE.clear, 'and ends just above the room');
  assert.ok(clear(shorter, low));
  // Top right with a short room: it starts below the room instead.
  const high = controls({ h: 'right', v: 'top' }, { width: 420, height: 200 });
  const lower = L.sidePanelPlace({ area, edge: 'right', ...high });
  assert.equal(lower.edge, 'right');
  assert.equal(lower.bounds.y, high.room.y + high.room.height + L.SIDE.clear, 'it starts just below the room');
  assert.equal(lower.bounds.y + lower.bounds.height, full.y + full.height, 'and still ends where it did');
  assert.ok(clear(lower, high));

  // A narrow screen where the room reaches both columns: clear of the bar itself, on its own edge.
  const narrow = { x: 0, y: 25, width: 1100, height: 850 };
  const both = controls({ h: 'center', v: 'bottom' }, { width: 720, height: 700 }, narrow);
  const settled = L.sidePanelPlace({ area: narrow, edge: 'right', ...both });
  assert.equal(settled.edge, 'right');
  assert.ok(!overlaps(settled.bounds, both.bar));
  assert.ok(overlaps(settled.bounds, both.room), 'the room is too wide for either edge here');

  // The controls on another screen are no matter.
  const elsewhere = controls({ h: 'right', v: 'bottom' }, { width: 720, height: 700 }, { x: 1440, y: 0, width: 1920, height: 1080 });
  assert.deepEqual(L.sidePanelPlace({ area, edge: 'right', ...elsewhere }).bounds, full);
});

test('a stretch of a column clear of rects: the tallest gap, keeping clear of each rect', () => {
  const column = { x: 100, y: 0, width: 100, height: 1000 };
  assert.deepEqual(L.clearStretch(column, []), { y: 0, height: 1000 });
  assert.deepEqual(L.clearStretch(column, [{ x: 150, y: 600, width: 300, height: 100 }], 0), { y: 0, height: 600 });
  assert.deepEqual(L.clearStretch(column, [{ x: 150, y: 100, width: 300, height: 100 }], 10), { y: 210, height: 790 });
  assert.deepEqual(L.clearStretch(column, [{ x: 150, y: 300, width: 10, height: 100 }, { x: 0, y: 700, width: 120, height: 50 }], 0), { y: 0, height: 300 });
  assert.deepEqual(L.clearStretch(column, [{ x: 300, y: 0, width: 100, height: 1000 }], 0), { y: 0, height: 1000 }, 'beside the column: no matter');
  assert.deepEqual(L.clearStretch(column, [{ x: 0, y: -50, width: 400, height: 1100 }], 0).height, 0, 'covered whole');
});

test('a dropped bar stays where it is let go, and snaps only near one of the six places', () => {
  const inset = L.MARGIN + L.EDGE;
  const at = (x, bottom) => L.snap({ anchor: { x, bottom }, area, bar });
  const foot = area.y + area.height - L.EDGE;
  // Anywhere away from the places: it stays exactly there.
  assert.deepEqual(at(700, 500), { dock: null, anchor: { x: 700, bottom: 500 } });
  assert.deepEqual(at(300, 300), { dock: null, anchor: { x: 300, bottom: 300 } });
  // Near the bottom centre (where Call.md starts) or a corner: caught.
  assert.deepEqual(at(700, foot - 20), { dock: { h: 'center', v: 'bottom' }, anchor: { x: 720, bottom: foot } });
  assert.deepEqual(at(inset + bar.width / 2 + 10, foot - 10), { dock: { h: 'left', v: 'bottom' }, anchor: { x: inset + bar.width / 2, bottom: foot } });
  const top = L.dockAnchor({ dock: { h: 'right', v: 'top' }, area, bar });
  assert.deepEqual(at(top.x - 20, top.bottom + 20).dock, { h: 'right', v: 'top' });
  const rect = L.barRect(L.place({ anchor: L.dockAnchor({ dock: { h: 'left', v: 'top' }, area, bar }), area, bar, panel }), bar);
  assert.equal(rect.top, area.y + inset);
  assert.equal(rect.left, area.x + inset);
  // Just outside the range: free.
  assert.equal(at(720, foot - L.SNAP_RANGE - 1).dock, null);
  // A second display with its own origin.
  const other = { x: -1920, y: 0, width: 1920, height: 1050 };
  assert.deepEqual(L.snap({ anchor: { x: -1920 + inset + bar.width / 2 + 5, bottom: 1045 }, area: other, bar }).anchor, { x: -1920 + inset + bar.width / 2, bottom: 1050 - L.EDGE });
});

test('a snapped bar keeps its corner as it grows, and stays on screen', () => {
  const wide = { width: 420, height: 46 };
  for (const h of ['left', 'center', 'right']) {
    for (const v of ['top', 'bottom']) {
      const narrow = L.barRect(L.place({ anchor: L.dockAnchor({ dock: { h, v }, area, bar }), area, bar, panel }), bar);
      const grown = L.barRect(L.place({ anchor: L.dockAnchor({ dock: { h, v }, area, bar: wide }), area, bar: wide, panel }), wide);
      if (h === 'left') assert.equal(grown.left, narrow.left);
      if (h === 'right') assert.equal(grown.left + grown.width, narrow.left + narrow.width);
      if (h === 'center') assert.ok(Math.abs(grown.left + grown.width / 2 - (narrow.left + narrow.width / 2)) <= 1);
      assert.equal(grown.top, narrow.top);
      assert.ok(grown.left >= area.x && grown.left + grown.width <= area.x + area.width);
    }
  }
  assert.ok(L.isDock({ h: 'left', v: 'top' }));
  assert.ok(!L.isDock({ h: 'middle', v: 'top' }) && !L.isDock(null) && !L.isDock({ h: 'left' }));
});

test('the glide into place eases out: quick at first, settling gently, and exactly there at the end', () => {
  const from = { x: 500, bottom: 400 };
  const to = { x: 140, bottom: 867 };
  assert.deepEqual(L.glide(from, to, 0), from);
  assert.deepEqual(L.glide(from, to, 1), to);
  assert.deepEqual(L.glide(from, to, 1.5), to);
  const half = L.glide(from, to, 0.5);
  assert.ok(Math.abs(half.x - to.x) < Math.abs(from.x - to.x) / 4, 'most of the way by halfway');
  const late = [0.8, 0.9, 1].map((t) => L.glide(from, to, t).x);
  assert.ok(late[0] - late[1] > late[1] - late[2] - 1 && late[1] - late[2] <= 2, 'barely moving at the end');
  assert.ok(L.SETTLE_MS >= 150 && L.SETTLE_MS <= 400);
});

test('a drag changes sides at the edge, then a drop must clear the middle by ten percent', () => {
  const at = (fraction, previous, hold) => L.place({
    area, bar, panel, previous, hold,
    anchor: { x: 720, bottom: area.y + area.height * fraction + bar.height / 2 + L.MARGIN },
  });
  for (const [side, other, edge, near, far] of [['above', 'below', 0, 0.4, 0.39], ['below', 'above', 1, 0.6, 0.61]]) {
    const hold = { side, height: panel.height, flipped: false };
    const held = at(edge, side, hold);
    assert.equal(held.v, other);
    assert.equal(held.room, panel.height);
    assert.equal(at(near, side, hold).v, side);
    assert.deepEqual(L.barRect(held, bar), L.barRect(at(edge), bar));
    assert.equal(at(near, side).v, side);
    assert.equal(at(far, side).v, other);
    assert.equal(at(0.5, other).v, other);
  }
});

test('a drag freezes the visible card through an edge crossing and a reversal', () => {
  const hold = { side: 'above', height: 126, flipped: false };
  const at = (top) => L.place({
    area, bar, hold, panel: { width: 720, height: 700 }, content: panel,
    anchor: { x: 720, bottom: top + bar.height + L.MARGIN },
  });
  const edge = area.y + L.MARGIN + L.GAP + hold.height;
  assert.equal(at(edge).v, 'above');
  assert.equal(at(edge - 1).v, 'below');
  hold.side = 'below';
  hold.flipped = true;
  for (const y of [edge - 2, area.y, edge, area.y + area.height]) {
    const next = at(y);
    assert.equal(next.v, 'below');
    assert.equal(next.room, hold.height);
    assert.ok(L.barRect(next, bar).top + bar.height + L.GAP + next.room <= area.y + area.height);
  }
});

test('a card flip and release use one window and one bar origin in either direction', () => {
  const screen = { ...area, y: -850 };
  const reserved = { width: 720, height: 700 };
  for (const side of ['above', 'below']) {
    const hold = { side, height: panel.height, flipped: false };
    const dy = side === 'above' ? -1 : 1;
    const gap = L.MARGIN + L.GAP + panel.height;
    const edge = screen.y + (dy < 0 ? gap : screen.height - gap - bar.height);
    const at = (top, opts) => L.place({
      area: screen, bar, panel: reserved, content: panel,
      anchor: { x: 720, bottom: top + bar.height + L.MARGIN }, ...opts,
    });
    const before = at(edge, { hold });
    const flip = at(edge + dy, { hold });
    const drop = at(edge + dy, { keepFrame: true });
    assert.notEqual(before.v, flip.v);
    assert.equal(flip.barTop - before.barTop, dy);
    assert.equal(flip.held, true);
    assert.equal(drop.held, false);
    assert.equal(drop.barTop, flip.barTop);
    assert.deepEqual(before.bounds, flip.bounds);
    assert.deepEqual(flip.bounds, drop.bounds);
    assert.deepEqual(L.controlsRects(drop, bar), L.controlsRects(at(edge + dy), bar));
    const closed = at(edge + dy, { keepFrame: true, content: null });
    assert.equal(closed.bounds.y, drop.bounds.y);
    assert.equal(closed.barTop, drop.barTop);
    assert.ok(closed.bounds.height < drop.bounds.height);
    assert.ok(closed.barTop + bar.height + L.MARGIN <= closed.bounds.height);
    assert.deepEqual(L.barRect(closed, bar), L.barRect(drop, bar));
  }
});

test('after a drag, the ⋮ list opening keeps its side, the bar and the window top at every height; only the window grows', () => {
  const reserved = { width: 720, height: 700 };
  const list = { width: 300, height: 505 };
  let grew = 0;
  for (const shown of [null, panel]) {
    for (let top = area.y + L.MARGIN; top + bar.height <= area.y + area.height - L.MARGIN; top += 5) {
      for (const previous of ['above', 'below']) {
        const at = (content, prev) => L.place({ area, bar, panel: reserved, content, keepFrame: true, previous: prev, anchor: { x: 720, bottom: top + bar.height + L.MARGIN } });
        const closed = at(shown, previous);
        const open = at(list, closed.v);
        const where = JSON.stringify({ top, previous, shown: Boolean(shown) });
        assert.equal(open.v, closed.v, where);
        assert.equal(open.barTop, closed.barTop, where);
        assert.equal(open.bounds.y, area.y, where);
        assert.equal(closed.bounds.y, area.y, where);
        assert.deepEqual(L.barRect(open, bar), L.barRect(closed, bar), where);
        // The page pins the list to this still top edge (widget-placement.js stackOffset), whichever side it is on.
        if (open.bounds.height !== closed.bounds.height) grew += 1;
      }
    }
  }
  // Opening from nothing does grow the window downwards, so a list pinned to its bottom would show at the old height.
  assert.ok(grew > 0);
});

test('the side panel never extends below the work area, even on a short screen', () => {
  for (const h of [300, 380, 400, 440, 472, 600, 900]) {
    const area = { x: 0, y: 25, width: 1280, height: h };
    for (const edge of ['left', 'right']) {
      const b = L.sidePanel({ area, edge });
      assert.ok(b.y + b.height <= area.y + area.height, `height ${h}, ${edge}: bottom ${b.y + b.height} within ${area.y + area.height}`);
      assert.ok(b.y >= area.y);
    }
  }
});

test('a free panel stays inside the work area and takes the shortest clear route around the bar', () => {
  const a = { x: -1600, y: 25, width: 1600, height: 900 };
  const b = { x: -810, y: 225, width: 420, height: 650 };
  assert.deepEqual(L.fitPanel(a, b), b);
  assert.deepEqual(L.fitPanel(a, { ...b, x: 0, y: -50 }), { ...b, x: -422, y: 27 });
  const bar = { x: -830, y: 480, width: 200, height: 48 };
  assert.deepEqual(L.fitPanel(a, b, bar), { ...b, x: -622 });
  assert.deepEqual(L.fitPanel(a, { ...b, x: -1080 }, bar), { ...b, x: -1258 });
  const small = { x: 0, y: 0, width: 800, height: 600 };
  const middle = { x: 250, y: 180, width: 300, height: 45 };
  const below = L.fitPanel(small, { ...b, x: 50 }, middle);
  assert.deepEqual(below, { x: 50, y: 233, width: 420, height: 365 });
  const above = L.fitPanel(small, { ...b, x: 50 }, { ...middle, y: 501 });
  assert.deepEqual(above, { x: 50, y: 2, width: 420, height: 491 });
});

test('restore panel fractions on each display or fall back to the controls when unplugged', () => {
  const main = { id: 1, workArea: { x: 0, y: 0, width: 1200, height: 800 } };
  const other = { id: 2, workArea: { x: -1600, y: 0, width: 1600, height: 1000 } };
  const position = { x: -1200, y: 200, width: 640, height: 600 };
  const saved = L.panelPlacement(other, position);
  const placements = [saved, { id: 1, x: 0.25, y: 0.25, width: 600, height: 400 }];
  const restore = ds => L.restorePanel(ds, main, placements, 'right', {}).bounds;
  assert.deepEqual(restore([main, other]), position);
  assert.deepEqual(restore([main]), { x: 300, y: 200, width: 600, height: 400 });
  assert.deepEqual(restore([main, { id: 2, workArea: { x: 1200, y: 0, width: 1200, height: 800 } }]),
    { x: 1500, y: 160, width: 640, height: 600 });
  assert.deepEqual(restore([main, { id: 2, workArea: { x: 1200, y: 0, width: 2400, height: 1500 } }]),
    { x: 1800, y: 300, width: 640, height: 600 }, 'a larger display does not inflate the panel');
});
