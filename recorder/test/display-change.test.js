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

test('the displays as one text: the same while nothing changes, another when one moves, is resized or is replaced, none when unknown', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const body = /\n    displayLayout: (\(\) => \{[\s\S]*?\n    \}),\n/.exec(src);
  assert.ok(body, 'displayLayout found in main.js');
  let all = [];
  const layout = new Function('screen', `return ${body[1]};`)({ getAllDisplays: () => { if (!all) throw new Error('no answer'); return all; } });
  const d = (id, label, x, width = 1920) => ({ id, label, bounds: { x, y: 0, width, height: 1080 }, workArea: { x: Math.random() }, scaleFactor: 1 });
  all = [d(1, 'A', 0), d(2, 'B', 1920)];
  const first = layout();
  assert.equal(typeof first, 'string');
  all = [d(2, 'B', 1920), d(1, 'A', 0)];
  assert.equal(layout(), first, 'the order, and what is no place or size, say nothing');
  for (const other of [[d(1, 'A', 0)], [d(1, 'A', 0), d(2, 'B', -1920)], [d(1, 'A', 0), d(2, 'B', 1920, 1280)], [d(1, 'A', 0), d(3, 'B', 1920)], [d(1, 'A', 0), d(2, 'C', 1920)]]) {
    all = other;
    assert.notEqual(layout(), first);
  }
  for (const none of [[], null]) {
    all = none;
    assert.equal(layout(), null);
  }
});
