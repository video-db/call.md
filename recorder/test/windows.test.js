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
  assert.deepStrictEqual(mac.calls[0], ['setAlwaysOnTop', true, 'floating', 0]);
  assert.deepStrictEqual(mac.calls[1], ['setVisibleOnAllWorkspaces', true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
  const win = fakeWindow();
  windows.floatOnTop(win, 'win32');
  assert.deepStrictEqual(win.calls.map((c) => c[0]), ['setAlwaysOnTop', 'setVisibleOnAllWorkspaces']);
});

test('the Windows bar never waits for a pointer move to take clicks', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const calls = [];
    const win = { setIgnoreMouseEvents: (...args) => calls.push(args) };
    for (const over of [false, true, false]) windows.widgetHit(win, over, platform, { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' });
    assert.deepStrictEqual(calls, platform === 'win32' ? [] : [[true, { forward: true }], [false, { forward: true }], [true, { forward: true }]]);
  }
});

test('Windows and X11 use the widget shape from the first click, without toggling mouse forwarding', () => {
  const x11 = { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' };
  assert.equal(windows.shapeWidget('linux', x11), true);
  assert.equal(windows.shapeWidget('linux', { DISPLAY: ':0' }), true);
  assert.equal(windows.shapeWidget('darwin', x11), false);
  assert.equal(windows.shapeWidget('win32', {}), true);
  assert.equal(windows.shapeWidget('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }), false);
  assert.equal(windows.shapeWidget('linux', { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }), false);
  // An explicit X11 session wins over a stale Wayland display, as in lib/session.js: the shape, not forwarding.
  assert.equal(windows.shapeWidget('linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':7', WAYLAND_DISPLAY: 'wayland-0' }), true);
  assert.equal(windows.shapeWidget('linux', { XDG_SESSION_TYPE: 'tty', DISPLAY: ':7' }), false);
  for (const over of [false, true, false]) windows.widgetHit({ setIgnoreMouseEvents: assert.fail }, over, 'linux', x11);
  for (const over of [false, true, false]) windows.widgetHit({ setIgnoreMouseEvents: assert.fail }, over, 'linux', { ...x11, DISPLAY: ':7', WAYLAND_DISPLAY: 'wayland-0' });
});

test('X11 leaves the gaps, transparent corners and old positions out of the widget shape', () => {
  const bounds = { width: 720, height: 560 };
  const bar = { x: 210, y: 494, width: 300, height: 50, radius: 18 };
  const transcript = { x: 100, y: 330, width: 520, height: 156, radius: 16 };
  const menu = { x: 220, y: 100, width: 300, height: 222, radius: 12 };
  const tip = { x: 540, y: 200, width: 70, height: 25, radius: 8 };
  const hit = (rects, x, y) => rects.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  const full = windows.widgetRects([bar, transcript, menu, tip], bounds, 'linux');
  for (const { x, y, width, height } of [bar, transcript, menu, tip]) {
    assert.equal(hit(full, x, y), false);
    assert.equal(hit(full, x + width - 1, y + height - 1), false);
    assert.equal(hit(full, x + width / 2, y), true);
    assert.equal(hit(full, x, y + height / 2), true);
  }
  for (const y of [50, 325, 490, 550]) assert.equal(hit(full, 360, y), false);
  const pill = windows.widgetRects([{ ...bar, x: 315, width: 90, height: 40, radius: 20 }], bounds, 'linux');
  assert.equal(hit(pill, 360, 510), true);
  for (const [x, y] of [[225, 519], [360, 350], [320, 200], [540, 205]]) assert.equal(hit(pill, x, y), false);
});

test('X11 rounds fractional widget bounds outwards and clips invalid or offscreen parts', () => {
  const part = { x: -5.2, y: 20.4, width: 31.5, height: 25 };
  const bounds = { width: 80, height: 40 };
  assert.deepEqual(windows.widgetRects([null, { ...part, width: NaN }, { ...part, x: 90 }, part], bounds, 'linux'),
    [{ x: 0, y: 20, width: 27, height: 20 }]);
  assert.deepEqual(windows.widgetRects(null, bounds), []);
});

test('Windows leaves one DIP around rounded parts without bridging gaps or keeping a previous position', () => {
  const bounds = { width: 720, height: 560 };
  const pill = { x: 300.25, y: 480, width: 119.5, height: 40, radius: 20 };
  const chip = { x: 166, y: 424, width: 20, height: 20, radius: 10 };
  const hit = (x, y) => windows.widgetRects([pill, chip], bounds, 'win32')
    .some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  for (const [x, y] of [[299, 500], [420, 500], [360, 479], [360, 520], [165, 434], [176, 423]]) {
    assert.ok(hit(x, y));
  }
  for (const [x, y] of [[298, 500], [421, 500], [360, 478], [360, 521], [301, 481], [166, 424], [175, 450]]) {
    assert.ok(!hit(x, y));
  }
});

test('Windows floating windows restore the renderer on show, other platforms stay unthrottled', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.deepEqual(windows.floatingPreferences(platform), windows.webPreferences({
      spellcheck: false, backgroundThrottling: platform === 'win32',
    }));
  }
});

if (process.platform === 'win32') {
  test('Windows floating controls take a press without activation before and after hide/show', async (t) => {
    const fs = require('node:fs');
    const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'window-test-'));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
    const fixture = path.resolve(__dirname, '../../test/windows-input.cjs');
    await require('node:util').promisify(require('node:child_process').execFile)(
      require('electron'), [fixture, '--user-data-dir=' + profile],
      { timeout: 30000, env: { ...process.env, CALL_MD_ANALYTICS: '0' } }
    );
  });
}

test('under XWayland the windows place themselves and take the widget shape, as on X11', () => {
  const env = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };
  assert.equal(windows.placedByCompositor('linux', env), true);
  assert.equal(windows.shapeWidget('linux', env), false);
  try {
    windows.useXWayland();
    assert.equal(windows.placedByCompositor('linux', env), false);
    assert.equal(windows.shapeWidget('linux', env), true);
    assert.equal(windows.shapeWidget('darwin', env), false);
    assert.equal(windows.placedByCompositor('darwin', env), false);
  } finally {
    windows.useXWayland(false);
  }
  assert.equal(windows.placedByCompositor('linux', env), true);
});

test('the floating layer is ordered: the pop-out transcript 0, the controls 1, the call cards 2, and raising never activates', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const win = fakeWindow();
  windows.floatOnTop(win, 'darwin', 2);
  assert.deepStrictEqual(win.calls[0], ['setAlwaysOnTop', true, 'floating', 2]);
  const src = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  assert.match(src('main.js'), /windows\.floatOnTop\(widget, process\.platform, 1\)/);
  assert.match(src('cardwin.js'), /windows\.floatOnTop\(win, platform, 2\)/);
  assert.match(src('main.js'), /onRaised: \(\) => \{ windows\.raiseFloating\(widget\); cardWin\?\.raise\(\); \}/);
  const moved = [];
  const shown = { isDestroyed: () => false, isVisible: () => true, moveTop: () => moved.push('top') };
  windows.raiseFloating(shown);
  windows.raiseFloating({ ...shown, isVisible: () => false });
  windows.raiseFloating({ ...shown, isDestroyed: () => true });
  windows.raiseFloating(null);
  assert.deepStrictEqual(moved, ['top'], 'only a shown, live window is raised, with moveTop (no focus)');
});
