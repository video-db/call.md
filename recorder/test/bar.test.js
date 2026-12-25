'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Layout = require('../ui/layout');
const { widgetRects } = require('../windows');

test('a frozen speaker becomes inert before losing its name and recovers when muted again', () => {
  const source = fs.readFileSync(path.join(__dirname, '../ui/widget.js'), 'utf8');
  const speaker = source.slice(source.indexOf('  const spkOff ='), source.indexOf("  expandBtn.classList.toggle('warning'"));
  const speakerBtn = {
    hidden: false, inert: false, dataset: { tip: 'Restore' },
    removeAttribute(name) {
      assert.equal(name, 'aria-label');
      assert.equal(this.inert, true, 'the unnamed spacer cannot keep focus');
    },
  };
  const render = them => require('node:vm').runInNewContext(speaker, {
    speakerBtn, isLive: true, frozenWidths: [], muted: { them }, speakerTip: 'Restore',
    setTip(button, text) { button.dataset.tip = text; },
  });
  render(false);
  assert.equal(speakerBtn.hidden, false, 'the spacer still occupies its width');
  assert.equal(speakerBtn.dataset.tip, undefined);
  render(true);
  assert.equal(speakerBtn.inert, false);
  assert.equal(speakerBtn.dataset.tip, 'Restore');
});

test('the floating bar has its own colour roles in both themes', () => {
  const css = fs.readFileSync(path.join(__dirname, '../ui/theme.css'), 'utf8');
  const themes = css.split('@media (prefers-color-scheme: light)');
  assert.equal(themes.length, 2);
  for (const theme of themes) {
    for (const role of ['primary', 'on-primary', 'pc', 'on-pc', 'sc', 'on-sc', 'surf', 'on-surf', 'on-surf-v', 'amber-c', 'on-amber-c', 'amber']) {
      assert.ok(theme.includes('--m3-' + role + ': #'), role);
    }
  }
});

test('X11 keeps the controls and excludes the rounded corners and margin', () => {
  assert.equal(Layout.BAR_HEIGHT, 40);
  const rows = widgetRects([{ x: 16, y: 16, width: 240, height: Layout.BAR_HEIGHT, radius: 20 }], { width: 272, height: 72 });
  const hits = (x, y) => rows.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  assert.ok(hits(16, 36) && hits(255, 36) && hits(136, 16));
  assert.ok(!hits(16, 16) && !hits(255, 55) && !hits(15, 36) && !hits(256, 36));
});

test('odd and even bars keep both dock insets with room reserved for cards', () => {
  const area = { x: -1440, y: 0, width: 1440, height: 900 };
  for (const width of [234, 235, 236]) for (const h of ['left', 'right']) {
    const bar = { width, height: Layout.BAR_HEIGHT };
    const anchor = Layout.dockAnchor({ dock: { h, v: 'bottom' }, area, bar });
    const layout = Layout.place({ anchor, area, bar, panel: { width: 500, height: 200 } });
    const r = Layout.barRect(layout, bar);
    assert.equal(h === 'left' ? r.left - area.x : area.x + area.width - r.left - width, 24);
    assert.equal(area.height - r.top - r.height, 24);
  }
});

test('the reveal leaves 31 px for Expand and 4 px after Stop, including scaled bounds', () => {
  for (const z of [1, 1.5]) {
    const bar = { left: 12, right: 12 + 350 * z, width: 350 * z, layoutWidth: 350 };
    assert.deepEqual(Layout.revealInsets(bar, { left: 12 + 180 * z, right: 12 + 260 * z }), { left: 149, right: 86 });
  }
  for (const scale of [1, 1.5, 2]) {
    const { left, right } = Layout.revealInsets({ left: 0, right: 350 }, { left: 180.4, right: 260.6 }, scale);
    assert.equal(left * scale, Math.round(149.4 * scale));
    assert.equal(right * scale, Math.round(85.4 * scale));
  }
  const rect = { left: 149, right: 264, height: 40, top: 0 };
  assert.equal(Layout.containsBar(rect, 150, 1), false);
  assert.equal(Layout.containsBar(rect, 150, 20), true);
  assert.equal(Layout.containsBar(rect, 265, 20), false);
});

test('opening and closing the display name keeps the same outside edge at every dock', () => {
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  for (const h of ['center', 'left', 'right']) {
    const anchor = { x: 720, bottom: 860, dock: { h, v: 'bottom' } };
    const edges = [0, 26, 58, 26, 0].map(nameWidth => {
      const bar = { width: 350 + nameWidth, height: 40, nameWidth };
      const at = Layout.screenAnchor(anchor, area, bar);
      const layout = Layout.place({ anchor: at, area, bar, panel: { width: 720, height: 700 } });
      const r = Layout.barRect(layout, bar);
      return h === 'right' ? r.left + r.width : r.left;
    });
    assert.equal(new Set(edges).size, 1);
  }
});

test('the reserved window stays put as the name, clock, warnings and optional controls change', () => {
  const panel = { width: 720, height: 700 };
  for (const width of [330, 440, 560, 751, 752, 780, 1470]) {
    const area = { x: -width, y: 33, width, height: 872 };
    for (const h of ['left', 'center', 'right']) {
      const dock = { h, v: 'bottom' };
      let initial;
      for (const [size, nameWidth] of [[370, 0], [429, 59], [370, 0], [382, 0], [429, 0], [330, 0], [307, 0]]) {
        const bar = { width: Math.min(width - 16, size), height: 40, nameWidth };
        const anchor = Layout.screenAnchor({ dock }, area, bar);
        const layout = Layout.place({ anchor, area, bar, panel });
        initial ??= layout.bounds;
        assert.deepEqual(layout.bounds, initial, JSON.stringify({ width, h, bar }));
      }
    }
  }
});

test('a free bar keeps its pin and inset when the name crosses a half point', () => {
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  for (const x of [230, 356, 1090, 1210]) for (const width of [369, 370]) {
    const edges = [0, 59, 58, 0].map(nameWidth => {
      const bar = { width: width + nameWidth, height: 40, nameWidth };
      const anchor = Layout.screenAnchor({ x, bottom: 860 }, area, bar);
      const { bounds, h, barSide } = Layout.place({ anchor, area, bar, panel: { width: 720, height: 700 } });
      return [bounds.x, h, barSide];
    });
    for (const edge of edges) assert.deepEqual(edge, edges[0]);
  }
});

test('a message that stays is read out once, and other messages are read as ever', () => {
  const src = fs.readFileSync(path.join(__dirname, '../ui/widget-panel.js'), 'utf8');
  const box = {};
  const timers = [];
  const page = require('node:vm').createContext({ msgBox: { setAttribute: (k, v) => (box[k] = v) }, filledWith: null, setTimeout: (f) => timers.push(f) });
  require('node:vm').runInContext(src.slice(src.indexOf('const READ_MS'), src.indexOf('function fillMessage')), page);
  const fill = (m) => {
    page.readOut(m);
    page.filledWith = m;
    return box['aria-live'];
  };
  const later = () => timers.splice(0).forEach((f) => f());
  const lasting = { stays: true };
  assert.equal(fill(lasting), 'polite');
  fill({}); // covered at once: it was not read
  later();
  assert.equal(fill(lasting), 'polite');
  later();
  assert.equal(box['aria-live'], 'off', 'opening and closing the list over it says nothing');
  assert.equal(fill({}), 'polite', 'an alert');
  assert.equal(fill(lasting), 'off', 'back after it');
  assert.equal(fill({ stays: true }), 'polite', 'another recording');
});
