'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const windows = require('../windows');

function fakeWindow() {
  const calls = [];
  const handlers = {};
  return {
    calls,
    handlers,
    setAlwaysOnTop: (...a) => calls.push(['setAlwaysOnTop', ...a]),
    setVisibleOnAllWorkspaces: (...a) => calls.push(['setVisibleOnAllWorkspaces', ...a]),
    setHiddenInMissionControl: (...a) => calls.push(['setHiddenInMissionControl', ...a]),
    webContents: {
      setWindowOpenHandler: (fn) => (handlers.open = fn),
      on: (name, fn) => (handlers[name] = fn),
    },
  };
}

test('every window gets the one preload, isolated and sandboxed, plus its own extras', () => {
  const p = windows.webPreferences({ spellcheck: false });
  assert.strictEqual(p.preload, path.join(__dirname, '..', 'ui', 'preload.js'));
  assert.strictEqual(p.contextIsolation, true);
  assert.strictEqual(p.sandbox, true);
  assert.strictEqual(p.nodeIntegration, false);
  assert.strictEqual(p.spellcheck, false);
  assert.deepStrictEqual(Object.keys(windows.webPreferences()).sort(), ['contextIsolation', 'nodeIntegration', 'preload', 'sandbox']);
});

test('a page can neither open windows nor navigate away', () => {
  const w = fakeWindow();
  windows.lockNavigation(w);
  assert.deepStrictEqual(w.handlers.open(), { action: 'deny' });
  let prevented = false;
  w.handlers['will-navigate']({ preventDefault: () => (prevented = true) });
  assert.strictEqual(prevented, true);
});

test('a floating window stays on top on every desktop, and on a Mac leaves Mission Control after the Spaces setting', () => {
  const mac = fakeWindow();
  windows.floatOnTop(mac, 'darwin');
  assert.deepStrictEqual(mac.calls.map((c) => c[0]), ['setAlwaysOnTop', 'setVisibleOnAllWorkspaces', 'setHiddenInMissionControl']);
  assert.deepStrictEqual(mac.calls[0], ['setAlwaysOnTop', true, 'floating']);
  assert.deepStrictEqual(mac.calls[1], ['setVisibleOnAllWorkspaces', true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
  const win = fakeWindow();
  windows.floatOnTop(win, 'win32');
  assert.deepStrictEqual(win.calls.map((c) => c[0]), ['setAlwaysOnTop', 'setVisibleOnAllWorkspaces']);
});

test('the Windows bar never waits for a pointer move to take clicks', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const calls = [];
    const win = { setIgnoreMouseEvents: (...args) => calls.push(args) };
    for (const over of [false, true, false]) windows.widgetHit(win, over, platform);
    assert.deepStrictEqual(calls, platform === 'win32' ? [] : [[true, { forward: true }], [false, { forward: true }], [true, { forward: true }]]);
  }
});
