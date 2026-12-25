'use strict';

// Deliver renderer IPC, first paint and native failures independently.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const windows = require('../windows');
const card = { id: 'a', action: { id: 'record' } };
const body = { x: 24, y: 10, width: 344, height: 52, radius: 18 };

function boot(t, platform = 'win32') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ipcMain = new EventEmitter();
  const screen = {
    getCursorScreenPoint: () => ({ x: 950, y: 740 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }),
  };
  const calls = [], sent = [];
  let win;
  class Window extends EventEmitter {
    constructor(options) {
      super();
      win = this;
      this.options = options;
      this.visible = options.show;
      this.bounds = { ...options };
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = (_, msg) => sent.push(msg);
    }
    loadFile() { this.webContents.emit('did-start-loading'); }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = b; this.emit('resize'); }
    getContentBounds() { return this.bounds; }
    showInactive() { this.visible = true; calls.push('show'); this.emit('show'); }
    hide() { this.visible = false; calls.push('hide'); }
    setShape(rects) {
      calls.push('shape');
      if (this.reject) throw Error('rejected');
      this.rects = rects;
    }
  }
  const context = {
    module: {}, __dirname: path.join(__dirname, '..'), setTimeout,
    require(id) {
      if (id === 'electron') return { BrowserWindow: Window, screen, ipcMain };
      if (id === './windows') return windows;
      return require(id);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(context.__dirname, 'cardwin.js'), 'utf8'), context);
  const controller = context.module.exports.createCardWindow({ platform, onAction: (_, id) => calls.push(id), onMenu: (_, id) => calls.push(id) });
  controller.show([card]);
  const revision = () => sent.findLast(m => m.type === 'cards')?.revision;
  const send = (type, extra) => ipcMain.emit('card', { sender: win.webContents }, { type, revision: revision(), ...extra });
  return { win, controller, send, calls, sent, revision, tick: ms => t.mock.timers.tick(ms) };
}

for (const paintFirst of [true, false]) {
  test('Windows cards wait for paint and the current region, ' + (paintFirst ? 'paint first' : 'shape first'), t => {
    const { win, send, calls, sent } = boot(t);
    assert.equal(win.options.focusable, false);
    assert.equal(win.options.webPreferences.backgroundThrottling, true);
    assert.equal(win.visible, false);
    if (paintFirst) win.emit('ready-to-show');
    send('shape', { parts: [body] });
    send('ready');
    send('size', { height: 86 });
    send('shape', { parts: [] });
    send('shape', { parts: [{ ...body, x: 400 }] });
    assert.deepEqual(calls, []);
    send('shape', { parts: [body] });
    assert.equal(win.visible, paintFirst);
    win.emit('ready-to-show');
    assert.deepEqual(calls, ['shape', 'show']);
    assert.deepEqual(win.rects, windows.widgetRects([body], win.bounds, 'win32'));
    assert.equal(sent.at(-1).type, 'pointer');
    assert.equal(sent.at(-1).y, 26);
    send('action', { card: 'a', id: 'record' });
    assert.equal(calls.at(-1), 'record');
  });
}

test('a rejected newer shape blocks Show despite a previous install and retries at the latest bounds', t => {
  const { win, send, calls, tick } = boot(t);
  send('ready');
  send('shape', { parts: [body] });
  win.reject = true;
  const lower = { ...body, y: 90 };
  send('shape', { parts: [lower] });
  win.emit('ready-to-show');
  assert.equal(win.visible, false);
  win.bounds.height = 190;
  win.reject = false;
  tick(100);
  assert.deepEqual(calls, ['shape', 'shape', 'shape', 'show']);
  assert.deepEqual(win.rects, windows.widgetRects([lower], win.bounds, 'win32'));
});

test('a resize or empty report invalidates the previous install before first paint', t => {
  const { win, send, calls, controller } = boot(t);
  send('ready');
  send('shape', { parts: [body] });
  send('size', { height: 180 });
  controller.reapplyShape();
  win.emit('ready-to-show');
  assert.deepEqual(calls, ['shape']);
  send('shape', { parts: [body] });
  assert.equal(win.visible, true);
  win.loadFile();
  send('ready');
  send('shape', { parts: [] });
  assert.equal(win.visible, false);
});

test('animated reports cannot defer or renew the two retries, and a new stack can recover', t => {
  const { win, send, calls, tick, controller } = boot(t);
  send('ready');
  win.emit('ready-to-show');
  win.reject = true;
  send('shape', { parts: [body] });
  for (let i = 1; i <= 100; i++) {
    send('shape', { parts: [{ ...body, x: i }] });
    tick(10);
    if (i === 10) assert.equal(calls.length, 2);
    if (i === 60) assert.equal(calls.length, 3);
  }
  tick(30000);
  assert.deepEqual(calls, ['shape', 'shape', 'shape']);
  win.reject = false;
  controller.show([{ ...card, id: 'next' }]);
  send('shape', { parts: [body] });
  assert.equal(win.visible, true);
});

test('an empty frame during a retry never reinstalls stale bounds or restarts the budget', t => {
  const { win, send, calls, tick } = boot(t);
  send('ready');
  win.emit('ready-to-show');
  win.reject = true;
  send('shape', { parts: [body] });
  send('shape', { parts: [] });
  tick(100);
  assert.deepEqual(calls, ['shape']);
  send('shape', { parts: [body] });
  tick(500);
  send('shape', { parts: [body] });
  tick(2000);
  assert.deepEqual(calls, ['shape', 'shape']);
});

test('dismissal after installation cancels Show before paint, including on reuse', t => {
  const { controller, win, send, calls, tick } = boot(t);
  send('ready');
  send('shape', { parts: [body] });
  controller.show([]);
  win.emit('ready-to-show');
  tick(220);
  controller.show([card]);
  assert.equal(calls.includes('show'), false);
  send('shape', { parts: [body] });
  assert.equal(win.visible, true);
});

test('a rejected DPI update hides on the second failure and dismissal cancels recovery', t => {
  const { controller, win, send, calls, tick } = boot(t);
  send('ready');
  win.emit('ready-to-show');
  send('shape', { parts: [body] });
  win.reject = true;
  controller.reapplyShape();
  tick(100);
  assert.equal(win.visible, false);
  controller.show([]);
  win.reject = false;
  tick(1000);
  assert.equal(calls.filter(c => c === 'show').length, 1);
  assert.equal(calls.filter(c => c === 'shape').length, 3);
});

for (const cancel of ['dismiss', 'destroy', 'reload', 'replace']) {
  test('Windows cards cancel pending Show and retry on ' + cancel, t => {
    const { controller, win, send, revision, tick, calls } = boot(t);
    send('ready');
    const old = revision();
    win.reject = true;
    send('shape', { parts: [body] });
    if (cancel === 'dismiss') controller.show([]);
    if (cancel === 'destroy') controller.destroy();
    if (cancel === 'reload') { win.loadFile(); send('ready'); }
    if (cancel === 'replace') controller.show([{ ...card, id: 'b' }]);
    win.reject = false;
    win.emit('ready-to-show');
    send('size', { revision: old, height: 300 });
    send('shape', { revision: old, parts: [body] });
    controller.reapplyShape();
    tick(2000);
    assert.equal(win.bounds.height, 120);
    assert.deepEqual(calls.filter(c => c !== 'hide'), ['shape']);
    if (cancel === 'destroy') return;
    if (cancel === 'dismiss') controller.show([card]);
    send('shape', { parts: [body] });
    assert.equal(win.visible, true);
  });
}

test('DPI alone reinstalls the region and a newer report supersedes its failed retry', t => {
  const { controller, win, send, calls, tick } = boot(t);
  send('ready');
  win.emit('ready-to-show');
  send('shape', { parts: [body] });
  controller.reapplyShape();
  win.reject = true;
  controller.reapplyShape();
  win.reject = false;
  const next = { ...body, width: 300 };
  send('shape', { parts: [next] });
  tick(1000);
  assert.deepEqual(calls, ['shape', 'show', 'shape', 'shape', 'shape']);
  assert.deepEqual(win.rects, windows.widgetRects([next], win.bounds, 'win32'));
});

for (const platform of ['darwin', 'linux']) {
  test(platform + ' cards still show immediately without Windows regions', t => {
    const { win, send, calls } = boot(t, platform);
    send('ready');
    send('shape', { parts: [body] });
    assert.deepEqual(calls, ['show']);
    assert.equal(win.bounds.y, 0);
  });
}

test('Ignore this app confirms once where visible, only after settings accept it', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const CC = require('../lib/callcard');
  for (const visible of [true, false]) for (const result of ['saved', 'failed', 'capped']) {
    const hints = [], notices = [], opened = [], dropped = [];
    const settings = { muted_apps: [] };
    class Notification extends EventEmitter {
      static isSupported() { return true; }
      constructor(options) { super(); this.options = options; }
      show() { notices.push(this); }
    }
    const menu = vm.runInNewContext([
      source.match(/^function notify\([^]*?^}/m)[0],
      source.match(/^function cardMenu\([^]*?^}/m)[0], 'cardMenu',
    ].join('\n'), {
      CC, dropCard: id => dropped.push(id), getSettings: () => settings, flash: hint => hints.push(hint.text),
      widgetShown: () => visible, showControls: () => opened.push('bar'), appWindow: { open: () => opened.push('app') },
      process, Notification, notifications: new Set(), NAME: 'Call.md', PageNotice: { options: () => ({}) },
      IS_MAC: false, trayImages: null,
      saveFromSettings(patch) {
        if (result === 'saved') Object.assign(settings, patch);
        return { ok: result !== 'failed' };
      },
    });
    menu({ id: 'meeting', kind: 'detected', app: 'ms-teams.exe' }, 'mute');
    assert.deepEqual(dropped, result === 'saved' ? ['meeting'] : []);
    const text = "Call.md won't ask about Microsoft Teams again.";
    assert.deepEqual(hints, visible && result === 'saved' ? [text] : []);
    assert.equal(notices.length, Number(!visible && result === 'saved'));
    assert.deepEqual(opened, []);
    if (notices.length) {
      assert.deepEqual({ ...notices[0].options }, { title: 'Call.md', body: text, silent: true });
      notices[0].emit('click');
      assert.deepEqual(opened, ['app']);
    }
  }
});

test('a notification can be taken away again, and one that cannot be shown or removed harms nothing', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const make = (Notification) => vm.runInNewContext(
    [source.match(/^function notify\([^]*?^}/m)[0], source.match(/^function recorderNotify\([^]*?^}/m)[0], 'recorderNotify'].join('\n'),
    { Notification, notifications: new Set(), NAME: 'Call.md', PageNotice: { options: () => ({}) }, process, IS_MAC: false, trayImages: null, lastRecorderPillAt: 0, log() {} },
  );
  let closed = 0;
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    show() {}
    close() { closed += 1; if (closed > 1) throw new Error('gone'); }
  }
  const close = make(Notification)({ body: 'Saved' });
  close();
  close();
  assert.equal(closed, 2);
  assert.equal(make(class extends Notification { static isSupported() { return false; } })({ body: 'Saved' }), null);
  assert.equal(make(class extends Notification { show() { throw new Error('no'); } })({ body: 'Saved' }), null);
});

test('detected choices must still be offered, and close uses the same Not now action', t => {
  const { controller, send, calls } = boot(t);
  const { detectedCard } = require('../lib/callcard');
  const guess = detectedCard({ kind: 'detected', camera: true, guess: 'chrome.exe' }, { now: 0 });
  controller.show([guess]);
  send('ready');
  const card = guess.id;
  send('choice', { card, id: 'mute' });
  send('choice', { card, id: 'record' });
  assert.deepEqual(calls, []);
  send('choice', { card, id: 'not-now' });
  send('close', { card });
  send('choice', { card, id: 'settings' });
  assert.deepEqual(calls, ['not-now', 'not-now', 'settings']);
});
