'use strict';

// Exercise main's actual creation, tray, setup, IPC and display callbacks with a
// native-window stand-in. Deliver first paint and renderer messages independently.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const windows = require('../windows');
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const bar = { surface: true, x: 40, y: 110, width: 200, height: 40, radius: 20 };
const panel = { x: 10, y: 10, width: 260, height: 90, radius: 14 };

function section(from, end) {
  const i = main.indexOf(from);
  const j = main.indexOf(end, i);
  assert.ok(i >= 0 && j > i, from);
  return main.slice(i, j);
}

function boot(show = 'always', platform = 'win32') {
  const ipcMain = new EventEmitter();
  const screen = new EventEmitter();
  const settings = { widget: { show, visible: true } };
  const timers = new Map();
  const logs = [];
  const calls = [];
  let pill = null;
  let now = 0;
  class Window extends EventEmitter {
    constructor(opts) {
      super();
      assert.equal(opts.show, false);
      this.visible = false;
      this.webContents = new EventEmitter();
      this.webContents.send = (_, m) => calls.push(m.type === 'shape' ? 'request' : m.type);
      this.webContents.reload = () => { calls.push('reload'); this.loadFile(); };
    }
    loadFile() { this.webContents.emit('did-start-loading'); }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    getContentBounds() { return { width: 280, height: 170 }; }
    setShape(rects) {
      if (typeof this.rejectShape === 'function' ? this.rejectShape(rects) : this.rejectShape) throw new Error('no region');
      this.rects = rects;
      calls.push('apply');
    }
    showInactive() { calls.push('show'); this.visible = true; this.emit('show'); }
    hide() { calls.push('hide'); this.visible = false; }
    send(type, parts, extra) { ipcMain.emit('widget', { sender: this.webContents }, { type, parts, ...extra }); }
    crash() { this.webContents.emit('render-process-gone', {}, { reason: 'crashed' }); }
  }
  const ctx = {
    app: new EventEmitter(), appWindow: null, Startup: require('../lib/startup'), process: { env: {} },
    callOffQuit() {}, ensureRecorderJson() {}, settingsChanged() {}, track() {},
    notifications: new Set(), NAME: 'Call.md', trayImages: null,
    Notification: class extends EventEmitter { static isSupported() { return true; } show() {} },
    BrowserWindow: Window, path, __dirname, ipcMain, screen, widget: null, sidePanel: null, cardWin: null,
    IS_WIN: platform === 'win32', IS_MAC: platform === 'darwin', Date: { now: () => now },
    windows: {
      ...windows, shapeWidget: () => windows.shapeWidget(platform, { XDG_SESSION_TYPE: 'x11' }),
      widgetRects: (parts, bounds) => windows.widgetRects(parts, bounds, platform),
      floatingPreferences: () => windows.floatingPreferences(platform),
      lockNavigation() {}, widgetHit() {}, floatOnTop() {},
    },
    setTimeout(fn, ms) { timers.set(fn, now + ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    log(level, name, info) { logs.push({ level, name, info }); },
    getSettings: () => settings, setSettings: patch => Object.assign(settings.widget, patch.widget),
    savedAnchor: () => null, defaultAnchor: () => ({}), computeLayout: () => ({ bounds: {} }),
    recorder: { status: 'idle', snapshot: () => ({}), latestFinishedMeetingId() {}, recentCalls() {} },
    auth: { status: () => ({}) }, chosenAssistant() {}, askTopic() {}, activeKeys: {}, BILLING_URL: '', SERVERS: {}, updater: null,
    CAP: { snapshot() {} }, txModel: {}, setup: { welcome: true }, setupFlow: {},
    setupStepNow: () => 0, setupShowing: () => false, setupPillSeen: () => ({ kind: 'setup' }),
    questions: { current: () => pill, set: (_, p) => { pill = p; } },
    applyContentProtection() {}, placeWidget() {}, Layout: { forPage: () => ({}) },
    tipSoon() {}, trackControl() {}, refreshTray() {}, syncCalendarCard() {}, previewsFor() {},
    allowTyping() {}, watchPermissions() {}, pushState() { calls.push(ctx.widget.visible ? 'visible' : 'hidden'); },
  };
  vm.runInNewContext([
    section('let widgetReady =', 'function defaultAnchor('),
    section('const live = (status)', '// ---'),
    section('function sendLayout()', 'function placeWidget()'),
    section('function rearmClickThrough(', '// --------------------------------------------------------- questions'),
    section('let lastPillKind', '/**\n * The controls never take'),
    section('function setPill(', '/** Refreshes an open question'),
    section('function showSetup()', '/** Something changed'),
    section('function showControls(', '/**'),
    section('function routes()', 'const BUSY_WORDS'),
    section("  app.on('second-instance'", "  app.on('window-all-closed'"),
    section('function notify(', '/**'),
    section('function setOption(', 'function optionAction('),
    section('function setWidgetVisible(', '// ----'),
    section('let hideWhenIdleTimer', 'function setCaptions('),
    section('function menuState()', '// Where Claude'),
    section('const menuAction =', '// macOS draws'),
    section("ipcMain.on('widget'", '// The controls\' requests'),
    section('  const replaceWidget =', "  if (IS_WIN) {"),
    "createWidget(); actions = menuAction('tray'); appActions = menuAction('app');",
  ].join('\n'), ctx);
  return {
    ctx, win: ctx.widget, calls, logs, timers, screen, settings,
    tick(ms) {
      const end = now + ms;
      // A retry can cancel its watchdog in the same tick.
      while (timers.size) {
        const [fn, at] = [...timers].sort((a, b) => a[1] - b[1])[0];
        if (at > end) break;
        now = at;
        timers.delete(fn);
        fn();
      }
      now = end;
    },
  };
}

test('Windows first paint waits for a nonempty region, then shows immediately and publishes visibility', () => {
  const { win, calls, timers, logs, tick } = boot();
  tick(23);
  win.emit('ready-to-show');
  win.send('ready');
  assert.ok(calls.includes('request'));
  win.send('shape', []);
  win.send('shape', [{ ...bar, x: 999 }]);
  tick(125);
  assert.equal(calls.includes('show'), false);
  win.send('shape', [bar]);
  assert.deepEqual(calls.slice(-3), ['apply', 'show', 'visible']);
  const native = logs.find(l => l.name === 'first native controls show');
  assert.equal(native.level, 'warn');
  assert.equal(native.info.createdToShowMs, 148);
  assert.equal(native.info.readyToShowMs, 125);
  assert.equal(timers.size, 0);
});

test('Windows shape before paint adds no delay or timer, including a later tray Show', () => {
  const { ctx, win, calls, timers, logs } = boot();
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(win.visible, false);
  win.emit('ready-to-show');
  ctx.actions['hide-widget']();
  ctx.actions['show-widget']();
  assert.deepEqual(calls.filter(c => ['apply', 'show', 'hide'].includes(c)), ['apply', 'show', 'hide', 'show']);
  assert.equal(logs.find(l => l.name === 'first native controls show')?.info.readyToShowMs, 0);
  assert.equal(timers.size, 0);
});

test('early setup overrides While recording but still needs the first Windows region', () => {
  const { ctx, win, calls } = boot('recording');
  ctx.showSetup();
  win.send('ready');
  win.emit('ready-to-show');
  assert.ok(calls.includes('pill'));
  assert.equal(calls.includes('show'), false);
  win.send('shape', [bar, panel]);
  assert.equal(win.visible, true);
  assert.ok(win.rects.some(r => r.y < bar.y));
});

test('tray Hide cancels a pending Show across paint and a delayed region', () => {
  const { ctx, win, calls, tick, timers } = boot();
  ctx.actions['show-widget']();
  ctx.actions['toggle-widget']({ checked: false });
  win.emit('ready-to-show');
  tick(15000);
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(calls.includes('show'), false);
  assert.equal(calls.includes('reload'), false);
  assert.equal(timers.size, 0);
  ctx.actions['show-widget']();
  assert.equal(win.visible, true);
});

test('While recording stays hidden without a watchdog and its idle timer cancels a pending Show', () => {
  const { ctx, win, calls, tick, timers, settings } = boot('recording');
  win.emit('ready-to-show');
  tick(30000);
  assert.equal(timers.size, 0);
  ctx.showControls();
  ctx.hideWhenIdle({ delayMs: 1500 });
  tick(1500);
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(settings.widget.visible, true);
  assert.equal(calls.includes('show'), false);
  assert.equal(calls.includes('reload'), false);
});

for (const failure of ['hang', 'empty', 'throw', 'crash']) {
  test('Windows first region retries once and stays hidden on repeated ' + failure, () => {
    const { ctx, win, calls, logs, tick, timers } = boot();
    for (let i = 0; i < 2; i++) {
      if (failure !== 'hang') {
        win.emit('ready-to-show');
        win.send('ready');
        win.rejectShape = failure === 'throw';
        win.send('shape', failure === 'throw' ? [bar] : []);
      }
      if (failure === 'crash') win.crash();
      tick(5000);
    }
    ctx.showControls(); // An automatic request cannot renew the retry budget.
    tick(30000);
    assert.equal(calls.filter(c => c === 'reload').length, 1);
    assert.equal(calls.includes('show'), false);
    assert.equal(logs.filter(l => l.level === 'error').length, 1);
    assert.equal(timers.size, 0);
  });
}

function timedOut() {
  const f = boot();
  f.win.emit('ready-to-show');
  f.tick(5000);
  f.win.send('ready');
  f.tick(5000);
  assert.equal(f.ctx.menuState().widgetVisible, false);
  return f;
}

test('a late Windows region after both deadlines honours the latest visibility intent', () => {
  for (const hide of [false, true]) {
    const { win, ctx, calls, timers } = timedOut();
    if (hide) ctx.actions['hide-widget']();
    win.send('shape', [bar]);
    assert.equal(calls.filter(c => c === 'apply').length, 1);
    assert.equal(win.visible, !hide);
    assert.equal(ctx.menuState().widgetVisible, !hide);
    if (hide) ctx.actions['toggle-widget']({ checked: true });
    assert.equal(win.visible, true);
    assert.equal(calls.filter(c => c === 'reload').length, 1);
    assert.equal(timers.size, 0);
  }
});

test('explicit tray Show can request a single new Windows reload after both deadlines', () => {
  const { win, ctx, tick, timers, calls, logs } = timedOut();
  ctx.showControls();
  tick(30000);
  assert.equal(calls.filter(c => c === 'reload').length, 1);
  ctx.actions['toggle-widget']({ checked: true });
  assert.equal(calls.filter(c => c === 'reload').length, 2);
  assert.equal(logs.filter(l => l.info.reason === 'user').length, 1);
  assert.equal(win.visible, false);
  win.send('ready');
  tick(5000);
  tick(30000);
  assert.equal(ctx.menuState().widgetVisible, false);
  assert.equal(calls.filter(c => c === 'reload').length, 2);
  assert.equal(timers.size, 0);
  ctx.actions['show-widget']();
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(calls.filter(c => c === 'reload').length, 3);
  assert.deepEqual(calls.slice(-3), ['apply', 'show', 'visible']);
  assert.equal(timers.size, 0);
});

test('person-initiated Show paths recover after failure, automatic setup and background launches do not', () => {
  for (const show of [
    c => c.appActions['show-widget'](),
    c => c.appActions.setup(),
    c => c.setOption('show', 'always'),
    c => c.routes()['POST /show'](),
    c => c.app.emit('second-instance', {}, ['Call.md.exe']),
    c => { c.notify({ body: 'Test' }); [...c.notifications][0].emit('click'); },
  ]) {
    const { win, ctx, calls, tick } = timedOut();
    ctx.showSetup();
    ctx.app.emit('second-instance', {}, ['Call.md.exe', '--runtime=test']);
    tick(10000);
    assert.equal(calls.filter(c => c === 'reload').length, 1);
    show(ctx);
    assert.equal(calls.filter(c => c === 'reload').length, 2);
    assert.equal(calls.includes('show'), false);
    win.send('ready');
    win.send('shape', [bar]);
    assert.deepEqual(calls.slice(-3), ['apply', 'show', 'visible']);
  }
});

test('Windows retries can succeed and a new document cannot inherit a previous region', () => {
  const { win, calls, tick, timers } = boot();
  win.emit('ready-to-show');
  tick(5000);
  win.send('shape', [bar]);
  assert.equal(win.visible, false);
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(win.visible, true);
  win.loadFile();
  assert.equal(win.visible, false);
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(win.visible, true);
  assert.equal(calls.filter(c => c === 'reload').length, 1);
  assert.equal(timers.size, 0);
});

test('Windows Hide and close cancel crash recovery and stale events cannot show a replacement', () => {
  const { ctx, win, calls, tick, timers } = boot();
  win.crash();
  ctx.actions['hide-widget']();
  tick(5000);
  assert.equal(timers.size, 0);
  ctx.actions['show-widget']();
  win.emit('closed');
  ctx.createWidget();
  tick(500);
  win.emit('ready-to-show');
  win.send('shape', [bar]);
  assert.equal(calls.includes('reload'), false);
  assert.equal(ctx.widget.visible, false);
  ctx.actions['show-widget']();
  assert.equal(ctx.widget.visible, false);
  ctx.widget.send('ready');
  ctx.widget.send('shape', [bar]);
  assert.equal(ctx.widget.visible, true);
});

test('a Windows scale change reapplies the latest DIP region without renderer resize or revealing a hidden bar', () => {
  const { ctx, win, calls, screen } = boot();
  win.emit('ready-to-show');
  screen.emit('display-metrics-changed');
  assert.equal(calls.includes('show'), false);
  win.send('ready');
  win.send('shape', [bar]);
  win.send('shape', [bar, panel]);
  const latest = win.rects;
  ctx.actions['hide-widget']();
  screen.emit('display-metrics-changed', {}, { scaleFactor: 1.5 }, ['scaleFactor']);
  assert.equal(calls.at(-1), 'apply');
  assert.deepEqual(win.rects, latest);
  assert.equal(win.visible, false);
});

for (const platform of ['darwin', 'linux']) {
  test(platform + ' retains first-paint visibility without waiting for shape IPC', () => {
    const { win, timers } = boot('always', platform);
    win.emit('ready-to-show');
    assert.equal(win.visible, true);
    assert.equal(timers.size, 0);
  });
}

for (const paint of [false, true]) {
  test('Windows bounds the crash burst ' + (paint ? 'immediately after Show' : 'before first paint'), () => {
    const { win, ctx, tick, timers, calls } = boot();
    if (paint) win.emit('ready-to-show');
    for (let i = 0; i < 6; i++) {
      win.send('ready');
      win.send('shape', [bar]);
      win.crash();
      tick(500);
    }
    assert.equal(calls.filter(c => c === 'reload').length, 1);
    if (!paint) assert.equal(calls.includes('show'), false);
    assert.equal(win.visible, false);
    assert.equal(ctx.menuState().widgetVisible, false);
    assert.equal(timers.size, 0);
    ctx.actions['show-widget']();
    win.crash();
    tick(500);
    assert.equal(calls.filter(c => c === 'reload').length, 2);
    assert.equal(ctx.menuState().widgetVisible, false);
  });
}

function shown(parts = [bar]) {
  const f = boot();
  f.win.emit('ready-to-show');
  f.win.send('ready');
  f.win.send('shape', parts);
  return f;
}

const compact = { ...bar, x: 137, width: 96 };
const regionFor = (...parts) => windows.widgetRects(parts, { width: 280, height: 170 }, 'win32');

test('only sustained visible recovery earns a new crash retry, without a running timer', () => {
  const { win, ctx, tick, timers, calls } = shown();
  win.crash();
  tick(499);
  assert.equal(calls.includes('reload'), false);
  tick(1);
  win.send('ready');
  win.send('shape', [bar]);
  assert.equal(timers.size, 0);
  tick(5000);
  win.crash();
  tick(500);
  assert.equal(calls.filter(c => c === 'reload').length, 2);
  ctx.actions['hide-widget']();
  win.send('ready');
  win.send('shape', [bar]);
  tick(30000);
  ctx.actions['show-widget']();
  win.crash();
  tick(500);
  assert.equal(calls.filter(c => c === 'reload').length, 2);
});

test('a rejected panel removal while hidden cannot show or reapply the obsolete panel', () => {
  const { win, ctx, screen, calls, tick } = shown([bar, panel]);
  ctx.actions['hide-widget']();
  win.rejectShape = true;
  win.send('shape', [bar]);
  win.rejectShape = false;
  ctx.actions['show-widget']();
  assert.equal(win.visible, true);
  assert.deepEqual(win.rects, regionFor(bar));
  assert.deepEqual(calls.filter(c => ['apply', 'show'].includes(c)), ['apply', 'show', 'apply', 'show']);
  screen.emit('display-metrics-changed', {}, { scaleFactor: 1.5 }, ['scaleFactor']);
  tick(10000);
  assert.deepEqual(win.rects, regionFor(bar));
  assert.equal(calls.includes('reload'), false);
});

test('a rejected same-DIP scale reapply is retried without a renderer update', () => {
  const { win, screen, calls, tick, timers } = shown();
  win.rejectShape = true;
  screen.emit('display-metrics-changed', {}, { scaleFactor: 1.5 }, ['scaleFactor']);
  win.rejectShape = false;
  tick(100);
  assert.equal(calls.filter(c => c === 'apply').length, 2);
  assert.equal(calls.includes('hide'), false);
  assert.equal(timers.size, 0);
});

test('a transient reveal or screen-name change never hides or replays an older region', () => {
  const { win, tick, calls, timers } = shown();
  win.rejectShape = true;
  for (const width of [210, 220, 230]) {
    win.send('shape', [{ ...bar, width }], { moving: true });
    tick(200);
  }
  win.send('shape', [compact]);
  win.rejectShape = false;
  tick(100);
  assert.deepEqual(win.rects, regionFor(compact));
  assert.equal(calls.includes('hide'), false);
  assert.equal(timers.size, 0);
});

test('a settled idle failure unchecks Show, retries the newest shape and respects Hide', () => {
  for (const hide of [false, true]) {
    const { win, ctx, tick, timers, calls } = shown([bar, panel]);
    win.rejectShape = true;
    win.send('shape', [bar]);
    tick(100);
    assert.equal(win.visible, false);
    assert.equal(ctx.menuState().widgetVisible, false);
    if (hide) ctx.actions['hide-widget']();
    win.send('shape', [compact]);
    win.rejectShape = false;
    tick(500);
    assert.equal(win.visible, !hide);
    if (hide) ctx.actions['show-widget']();
    assert.deepEqual(win.rects, regionFor(compact));
    assert.equal(calls.includes('reload'), false);
    assert.equal(timers.size, 0);
  }
});

for (const status of ['recording', 'paused']) {
  test(status + ' keeps the current rounded bar on repeated rejection and restores the pending question', () => {
    const { win, ctx, calls, tick, logs } = shown();
    ctx.recorder.status = status;
    const question = { text: 'private text', actions: [{ id: 'stop' }] };
    ctx.setPill('recorder', question);
    win.rejectShape = rects => rects.some(r => r.y < bar.y - 2);
    win.send('shape', [compact, panel]);
    tick(100);
    assert.deepEqual(win.rects, regionFor(compact));
    assert.equal(ctx.questions.current(), question);
    assert.ok(logs.some(l => l.info?.questionClipped === true));
    assert.equal(JSON.stringify(logs).includes(question.text), false);
    win.rejectShape = false;
    ctx.sendLayout(); // Identical geometry, so the renderer deduplicates it.
    assert.deepEqual(win.rects, regionFor(compact, panel));
    assert.equal(ctx.questions.current(), question);
    tick(10000);
    assert.equal(calls.includes('hide') || calls.includes('reload'), false);
  });
}

test('even rejection of the recording fallback leaves the last good region and never reloads', () => {
  const { win, ctx, calls, tick } = shown();
  ctx.recorder.status = 'recording';
  win.rejectShape = true;
  win.send('shape', [compact, panel]);
  tick(100);
  tick(10000);
  assert.deepEqual(win.rects, regionFor(bar));
  assert.equal(calls.includes('hide') || calls.includes('reload'), false);
  win.rejectShape = false;
  ctx.sendLayout();
  assert.deepEqual(win.rects, regionFor(compact, panel));
});

test('an old document cannot install its shape after the new ready on the same window', () => {
  const { win, calls } = boot();
  win.emit('ready-to-show');
  win.send('ready', null, { shapeId: 'first' });
  win.loadFile();
  win.send('ready', null, { shapeId: 'second' });
  win.send('shape', [bar, panel], { shapeId: 'first' });
  assert.equal(calls.includes('show'), false);
  win.send('shape', [bar], { shapeId: 'second' });
  assert.deepEqual(win.rects, regionFor(bar));
  assert.equal(win.visible, true);
});
