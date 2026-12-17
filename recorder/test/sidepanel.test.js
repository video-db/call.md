'use strict';

// The transcript's side panel window (sidepanel.js), with Electron stood in for: where it is put, and put again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function harness({ displays, area, session = 'x11', python = true, ...callbacks }) {
  const listeners = new Map();
  const created = [];
  const reveals = [];
  // As Electron's: the display a rect is most on, or else the nearest one.
  const gap = (b, d) => Math.hypot(Math.max(0, d.bounds.x - (b.x + b.width / 2), b.x + b.width / 2 - (d.bounds.x + d.bounds.width)), Math.max(0, d.bounds.y - (b.y + b.height / 2), b.y + b.height / 2 - (d.bounds.y + d.bounds.height)));
  const screen = {
    getAllDisplays: () => displays,
    getDisplayNearestPoint: p => screen.getDisplayMatching({ ...p, width: 0, height: 0 }),
    getPrimaryDisplay: () => displays[0],
    getDisplayMatching: (b) => [...displays].sort((p, q) => gap(b, p) - gap(b, q))[0],
  };
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.visible = false;
      this.destroyed = false;
      this.webContents = new EventEmitter();
      this.sent = [];
      this.webContents.send = (channel, msg) => this.sent.push(msg);
      this.options = options;
      this.shows = 0;
      this.webContents.setWindowOpenHandler = () => {};
      created.push(this);
    }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    getNormalBounds() { return this.getBounds(); }
    isMinimized() { return !!this.minimized; }
    setMenuBarVisibility(on) { assert.equal(on, false); }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    show() { this.visible = true; }
    showInactive() { this.shows++; this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    loadFile() {}
    setContentProtection(on) { this.protected = on; }
  }
  const electron = { BrowserWindow: Window, screen, ipcMain: { on: (key, fn) => listeners.set(key, fn) } };
  const context = {
    module: { exports: {} },
    __dirname: path.join(__dirname, '..'),
    process,
    require(id) {
      if (id === 'electron') return electron;
      if (id === 'node:fs') return { existsSync: () => python };
      if (id === './lib/x11-transcript') return { revealTranscript: (own, at) => reveals.push([own, at]) };
      if (id === './windows') {
        const windows = require('../windows');
        return { ...windows, placedByCompositor: platform => windows.placedByCompositor(platform, { XDG_SESSION_TYPE: session }) };
      }
      return require(id);
    },
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'sidepanel.js'), 'utf8'), context);
  const panel = context.module.exports.createSidePanel({ area, platform: 'darwin', ...callbacks });
  const win = () => created.at(-1);
  const send = (msg) => listeners.get('transcript')({ sender: win().webContents }, msg);
  return { panel, win, send, reveals };
}

const laptop = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 850 } };

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`the transcript opens inactive, opaque, resizable and protected on ${platform}`, () => {
    let protect = true;
    const other = { id: 2, bounds: { x: -1920, y: -124, width: 1920, height: 1080 },
      workArea: { x: -1920, y: -98, width: 1920, height: 1040 } };
    const displays = [laptop, other];
    const h = harness({ platform, displays, area: () => other.workArea, contentProtected: () => protect });
    h.panel.show();
    const w = h.win();
    assert.deepEqual(w.getBounds(), { x: -460, y: -98, width: 460, height: 1040 });
    assert.equal(w.shows, 1);
    assert.equal(w.options.frame, false);
    assert.equal(w.options.resizable, true);
    assert.equal(w.options.minWidth, 360);
    assert.equal(w.options.minHeight, 320);
    for (const key of ['alwaysOnTop', 'skipTaskbar', 'transparent', 'type', 'titleBarStyle']) assert.ok(!w.options[key], key);
    assert.equal(w.options.webPreferences.sandbox, true);
    assert.equal(w.options.webPreferences.contextIsolation, true);
    assert.equal(w.protected, true);
    protect = false;
    h.panel.applyContentProtection();
    assert.equal(w.protected, false);
    h.panel.show();
    w.minimized = true;
    w.visible = false;
    h.panel.show();
    assert.equal(w.shows, 1);
  });

  test(`one free frame survives closing, resizing, re-opening and changing displays on ${platform}`, () => {
    const saved = [];
    const dock = [];
    const h = harness({ platform, displays: [laptop], onPlace(frame) { saved.push({ ...frame }); return { transcript: { frame } }; }, onDock: why => dock.push(why) });
    h.panel.show();
    const b = { x: 196, y: 220, width: 580, height: 500 };
    h.win().setBounds(b);
    h.win().emit('resize');
    h.win().emit('move');
    h.panel.destroy();
    assert.deepEqual(saved, [{ ...b, id: laptop.id }]);
    assert.deepEqual(dock, []);
    h.panel.show();
    assert.deepEqual(h.win().getBounds(), b);
    h.win().emit('close');
    h.win().emit('closed');
    assert.deepEqual(dock, ['closed']);
    for (const frame of [saved[0], { ...saved[0], id: 99 }, { ...saved[0], y: -10 }]) {
      const other = harness({ platform, displays: [laptop], frame });
      other.panel.show();
      assert.deepEqual(other.win().getBounds(), frame === saved[0] ? b : { x: 980, y: 25, width: 460, height: 850 });
      other.win().setBounds({ ...b, x: -1000 });
      other.panel.displayChanged();
      assert.ok(other.win().getBounds().x >= 0);
    }
  });
}

test('Wayland leaves positioning to the compositor', () => {
  const saved = [];
  const h = harness({ platform: 'linux', session: 'wayland', displays: [laptop], onPlace(frame) { saved.push({ ...frame }); return { transcript: { frame } }; } });
  h.panel.show();
  assert.equal(h.win().options.x, undefined);
  assert.equal(h.win().options.y, undefined);
  assert.equal(h.win().shows, 0);
  h.win().setBounds({ x: 0, y: 0, width: 540, height: 420 });
  h.win().emit('resize');
  h.panel.destroy();
  assert.deepEqual(saved, [{ width: 540, height: 420 }]);
  h.panel.show();
  assert.deepEqual(h.win().getBounds(), { x: undefined, y: undefined, width: 540, height: 420 });
});

test('the side panel: pins, Copy, Stop and Ask go to main.js, an Ask only with a question of a sane length', () => {
  const asked = [];
  const pins = [];
  let stops = 0;
  let copyOk = true;
  const h = harness({ displays: [laptop], area: () => laptop.workArea, onAsk: (q) => asked.push(q), onStop: () => (stops += 1), onCopy: () => copyOk, onPin: (u) => pins.push(['pin', u]), onUnpin: (u) => pins.push(['unpin', u]) });
  h.panel.show();
  h.send({ type: 'ready' });
  const sent = () => JSON.parse(JSON.stringify(h.win().sent)); // made in another context: compared as data
  assert.equal(sent()[0].opening, 1, 'the first opening: its notice line shows the first tip');
  h.send({ type: 'pin', uid: 4 });
  h.send({ type: 'unpin', uid: 4 });
  h.send({ type: 'unpin', uid: '4' });
  assert.deepEqual(JSON.parse(JSON.stringify(pins)), [['pin', 4], ['unpin', 4]], 'a line by its number only');
  h.send({ type: 'copy' });
  assert.deepEqual(sent().at(-1), { type: 'copied', ok: true });
  copyOk = false;
  h.send({ type: 'copy' });
  assert.deepEqual(sent().at(-1), { type: 'copied', ok: false }, 'nothing to copy yet');
  h.send({ type: 'stop' });
  assert.equal(stops, 1);
  h.send({ type: 'ask', question: 'What did I miss?' });
  for (const question of [undefined, 42, '', '   ', 'x'.repeat(4001), { text: 'hi' }]) h.send({ type: 'ask', question });
  assert.deepEqual(asked, ['What did I miss?'], 'only a question, as text, of a sane length');
});

test('each opening of the side panel is counted, so its notice line shows another tip', () => {
  const h = harness({ displays: [laptop], area: () => laptop.workArea, onDock: () => {} });
  h.panel.show();
  h.panel.destroy();
  h.panel.show();
  h.send({ type: 'ready' });
  assert.equal(JSON.parse(JSON.stringify(h.win().sent))[0].opening, 2);
});

test('a late close from a replaced transcript window leaves the new one live', () => {
  const docked = [];
  const h = harness({ displays: [laptop], area: () => laptop.workArea, onDock: reason => docked.push(reason) });
  h.panel.show();
  const old = h.win();
  old.destroyed = true;
  h.panel.show();
  assert.notEqual(h.win(), old);
  old.emit('closed');
  assert.deepEqual(docked, []);
  h.panel.hide();
  assert.equal(h.win().isVisible(), false);
});

test('Live transcript off closes the pop-out, pop-in restores inline, and a new session reopens a fresh window', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const changes = [];
  const settings = { transcript: { popped: true } };
  const CAP = require('../ui/captions');
  const context = {
    sidePanel: { show: () => changes.push('show'), hide: () => changes.push('hide'), destroy: () => changes.push('destroy') },
    live: status => status === 'recording' || status === 'paused', CAP, txModel: CAP.create(), getSettings: () => settings, setSettings: next => Object.assign(settings, next),
    ui() {}, tipDone() {}, log() {}, pushState() {}, quitting: false, exiting: false,
  };
  vm.runInNewContext(source.slice(source.indexOf('function syncSidePanel('), source.indexOf('function pinMoment(')), context);
  const live = { status: 'recording', transcript: true, captions: true };
  context.syncSidePanel(live);
  context.syncSidePanel({ ...live, captions: false });
  context.syncSidePanel(live);
  context.syncSidePanel({ ...live, status: 'idle' });
  assert.equal(settings.transcript.popped, true);
  context.syncSidePanel(live);
  context.setTranscriptPopped(false);
  assert.deepEqual(changes, ['show', 'destroy', 'show', 'destroy', 'show', 'destroy']);
  assert.equal(settings.transcript.popped, false);
});

for (const end of ['quit', 'stop', 'debounce']) test('a resize just before minimise survives ' + end, t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frames = [];
  const h = harness({ platform: 'win32', displays: [laptop], onPlace(frame) { frames.push({ ...frame }); return { transcript: { frame } }; } });
  h.panel.show();
  const w = h.win();
  const bounds = { x: 177, y: 140, width: 540, height: 420 };
  w.setBounds(bounds);
  w.emit('resize');
  w.minimized = true;
  w.visible = false;
  if (end === 'quit') {
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const context = { sidePanel: h.panel, exiting: false, stopAgentRuns() {}, globalShortcut: { unregisterAll() {} },
      removeRecorderJson() {}, app: { exit() { assert.equal(frames.length, 1); } } };
    vm.runInNewContext(source.slice(source.indexOf('function exitNow()'), source.indexOf('function beginQuit(')), context);
    context.exitNow();
  } else if (end === 'stop') {
    h.panel.hide();
    assert.ok(w.isDestroyed());
    h.panel.show();
    assert.notEqual(h.win(), w);
    assert.equal(h.win().shows, 1);
    assert.deepEqual(h.win().getBounds(), bounds);
  }
  t.mock.timers.tick(250);
  assert.deepEqual(frames, [{ ...bounds, id: laptop.id }]);
});

for (const session of ['x11', 'wayland']) for (const failOnce of [false, true]) {
  test(`the ${session} transcript restores a resized X11 frame after ${failOnce ? 'retry' : 'save'}`, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settings = require('../lib/settings');
    const store = require('../lib/store');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'frame-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'settings.json');
    const frame = { x: 120, y: 180, width: 460, height: 460, id: laptop.id };
    store.writeJson(file, { transcript: { frame } });
    let attempts = 0;
    const h = harness({ platform: 'linux', session, displays: [laptop], frame, onPlace(next) {
      const result = settings.saveSettingsFile(file, { transcript: { frame: next } }, {
        write(dest, data) {
          if (++attempts === 1 && failOnce) throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
          store.writeJson(dest, data);
        },
      });
      return result.ok ? result.settings : settings.loadSettings(file);
    } });
    h.panel.show();
    const bounds = { x: 245, y: 125, width: 520, height: 450 };
    h.win().setBounds(bounds);
    h.win().emit('resize');
    t.mock.timers.tick(201);
    assert.equal(attempts, 1);
    if (failOnce) assert.deepEqual(settings.loadSettings(file).transcript.frame, frame);
    h.panel.destroy();
    assert.equal(attempts, failOnce ? 2 : 1);
    h.panel.show();
    const { width, height } = h.win().getBounds();
    assert.deepEqual({ width, height }, { width: 520, height: 450 });
    const saved = settings.loadSettings(file).transcript.frame;
    assert.deepEqual([saved.width, saved.height], [width, height]);
    if (session === 'x11') assert.deepEqual(saved, { ...bounds, id: laptop.id });
  });
}

test('only the explicit pop-out carries the click time, even when saving takes time', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const settings = { transcript: { popped: false } };
  const state = { status: 'recording', transcript: true, captions: true };
  const shows = [];
  let now = 10n;
  const CAP = require('../ui/captions');
  const context = {
    CAP, txModel: CAP.create(), live: () => true, quitting: false, exiting: false,
    process: { hrtime: { bigint: () => now } },
    sidePanel: { show: at => shows.push(at) },
    getSettings: () => settings,
    setSettings(next) { now = 20n; Object.assign(settings, next); },
    ui() {}, tipDone() {}, log() {}, pushState(at) { context.syncSidePanel(state, at); },
  };
  vm.runInNewContext(source.slice(source.indexOf('function syncSidePanel('), source.indexOf('function pinMoment(')), context);
  context.setTranscriptPopped(true);
  context.pushState();
  assert.deepEqual(shows, [10n, undefined]);
});

for (const [platform, session] of [['linux', 'x11'], ['linux', 'wayland'], ['win32'], ['darwin']]) {
  test(`explicit transcript open on ${session || platform} requests at most one inactive reveal`, () => {
    const h = harness({ platform, session, displays: [laptop] });
    h.panel.show(100n);
    const own = h.win();
    h.panel.show();
    assert.equal(h.reveals.length, 0);
    own.emit('ready-to-show');
    own.emit('ready-to-show');
    h.panel.show();
    assert.equal(own.shows, session === 'wayland' ? 0 : 1);
    assert.equal(own.options.type, session === 'x11' ? 'utility' : undefined);
    assert.deepEqual(h.reveals, session === 'x11' ? [[own, 100n]] : []);
    h.panel.destroy();
    h.panel.show(); // The preference survived Stop. No new user request.
    h.win().emit('ready-to-show');
    assert.equal(h.win().options.type, undefined);
    assert.equal(h.reveals.length, session === 'x11' ? 1 : 0);
  });
}

test('an old X11 paint cannot raise a replacement or undo a newer choice', () => {
  for (const event of ['minimize', 'hide', 'focus', 'blur', 'closed']) {
    const h = harness({ platform: 'linux', displays: [laptop] });
    h.panel.show(200n);
    const old = h.win();
    old.emit(event);
    if (event === 'closed') h.panel.show(300n);
    old.emit('ready-to-show');
    assert.deepEqual(h.reveals, event === 'closed' ? [] : [[old, null]]);
  }
  const h = harness({ platform: 'linux', displays: [laptop], python: false });
  h.panel.show(100n);
  h.win().emit('ready-to-show');
  assert.equal(h.win().options.type, undefined);
  assert.equal(h.win().shows, 1);
  assert.equal(h.reveals.length, 0);
});
