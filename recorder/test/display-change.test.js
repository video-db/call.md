'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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
      dragging, anchor: null, widgetGate: null, widget: widgetGone ? null : { isDestroyed: () => false },
      sidePanel: { displayChanged: () => { replaced += 1; } },
      savedAnchor: () => null, defaultAnchor: () => ({}), refreshCardInput: () => {},
    };
    ctx.placeWidget = () => {};
    vm.runInNewContext(handler() + '\nreplaceWidget();', ctx);
    assert.equal(replaced, 1);
  });
}

test('reconnecting refreshes card hover without changing the transcript or bar', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = src.indexOf('function refreshCardInput(');
  const end = src.indexOf('\n}', start) + 2;
  assert.ok(start > 0 && end > start);
  const calls = [];
  for (const event of ['display', 'unlock-screen', 'resume']) {
    calls.length = 0;
    vm.runInNewContext(src.slice(start, end) + '\nrefreshCardInput(event);', {
      IS_WIN: true, event, widget: { isDestroyed: () => false, setIgnoreMouseEvents: () => assert.fail('changed the widget style') },
      cardWin: { reapplyShape: () => calls.push(['shape']), refreshHover: () => calls.push(['hover']) }, sidePanel: {}, log: () => {}, screen: { getAllDisplays: () => [] },
    });
    if (event === 'display') assert.deepEqual(calls.shift(), ['shape']);
    assert.deepEqual(calls, [['hover']]);
  }
});
