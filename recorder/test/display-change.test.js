'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// main.js's display-change handler, run with stand-ins: placeWidget replaces the side panel itself unless the bar is
// being dragged (main.js placeWidget), so a display change must move the side panel exactly once either way.
function handler() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = src.indexOf('const replaceWidget = () => {');
  const end = src.indexOf('\n  };', start) + 5;
  assert.ok(start > 0 && end > start, 'replaceWidget found in main.js');
  return src.slice(start, end);
}

for (const [label, dragging, widgetGone] of [['at rest', false, false], ['while the bar is dragged', true, false], ['with the bar gone', false, true]]) {
  test(`a display change moves the side panel once, ${label}`, () => {
    let replaced = 0;
    const ctx = {
      dragging, anchor: null, widget: widgetGone ? null : { isDestroyed: () => false },
      sidePanel: { replace: () => { replaced += 1; } },
      savedAnchor: () => null, defaultAnchor: () => ({}), rearmClickThrough: () => {},
    };
    ctx.placeWidget = () => { if (!ctx.widget || ctx.dragging) return; ctx.sidePanel.replace(); };
    vm.runInNewContext(handler() + '\nreplaceWidget();', ctx);
    assert.equal(replaced, 1);
  });
}
