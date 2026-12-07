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

