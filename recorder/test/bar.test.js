'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Layout = require('../ui/layout');
const { widgetRects } = require('../windows');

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
