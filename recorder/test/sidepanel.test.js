'use strict';

// The transcript's side panel window (sidepanel.js), with Electron stood in for: where it is put, and put again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function harness({ displays, area, session = 'x11', outer, client, python = true, reveal, ...callbacks }) {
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
    setSize(width, height) { Object.assign(this.bounds, { width, height }); }
    setMinimumSize(width, height) { this.options.minWidth = width; this.options.minHeight = height; }
    getBounds() { return { ...this.bounds }; }
    getContentBounds() { return client ? client(this.bounds) : this.getBounds(); }
    getNormalBounds() { return outer ? outer(this.bounds) : this.getBounds(); }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    isMinimized() { return !!this.minimized; }
    setMenuBarVisibility(on) { assert.equal(on, false); }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    show() { this.visible = true; }
    showInactive() { this.shows++; this.visible = true; }
    hide() { this.visible = false; this.emit('hide'); }
    minimize() { this.visible = false; this.minimized = true; this.emit('minimize'); }
    getNativeWindowHandle() { return Buffer.from([42, 0, 0, 0]); }
    destroy() { this.destroyed = true; this.emit('closed'); }
    loadFile() {}
    setContentProtection(on) { this.protected = on; }
    setAlwaysOnTop(on, level, above) { this.top = { on, level, above }; }
    setVisibleOnAllWorkspaces(on, options) { this.allWorkspaces = { on, options }; }
    setHiddenInMissionControl(on) { this.hiddenInMissionControl = on; }
    moveTop() { this.raised = (this.raised || 0) + 1; }
    focus() { this.focused = true; this.focusCalls = (this.focusCalls || 0) + 1; this.emit('focus'); }
  }
  const electron = { BrowserWindow: Window, screen, ipcMain: { on: (key, fn) => listeners.set(key, fn) } };
  const context = {
    module: { exports: {} },
    __dirname: path.join(__dirname, '..'),
    process,
    require(id) {
      if (id === 'electron') return electron;
      if (id === 'node:fs') return { existsSync: () => python };
      if (id === './lib/x11-transcript') return { revealTranscript: reveal || ((own, at) => reveals.push([own, at])) };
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
    assert.equal(w.options.minWidth, 400);
    assert.equal(w.options.minHeight, 440);
    for (const key of ['transparent', 'titleBarStyle', 'focusable']) assert.ok(!w.options[key], key);
    assert.equal(w.options.skipTaskbar, platform === 'win32' ? true : undefined);
    assert.equal(w.options.type, platform === 'darwin' ? 'panel' : undefined);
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

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`old transcript frames grow in place and shift only enough to fit on ${platform}`, () => {
    const second = { id: 2, workArea: { x: -910, y: -40, width: 910, height: 480 } };
    second.bounds = second.workArea;
    for (const [x, y, width, height, expected] of [
      [-800, -20, 360, 320, [-800, -20, 400, 440]],
      [-365, 100, 365, 340, [-400, 0, 400, 440]],
      [-720, 0, 520, 380, [-720, 0, 520, 440]],
    ]) {
      const frame = { id: 2, x, y, width, height };
      const h = harness({ platform, displays: [laptop, second], frame });
      h.panel.show();
      const b = h.win().getBounds();
      assert.deepEqual([b.x, b.y, b.width, b.height], expected);
    }
  });
}

for (const session of ['x11', 'wayland']) {
  test(`the transcript minimum follows the available work area on ${session}`, () => {
    const display = { ...laptop, workArea: { x: 0, y: 25, width: 380, height: 410 } };
    const h = harness({ platform: 'linux', session, displays: [display],
      frame: { id: 1, x: 0, y: 25, width: 360, height: 320 } });
    h.panel.show();
    const w = h.win();
    const position = session === 'wayland' ? { x: undefined, y: undefined } : { x: 0, y: 25 };
    const check = (width, height) => {
      assert.deepEqual([w.options.minWidth, w.options.minHeight], [width, height]);
      assert.deepEqual(w.getBounds(), { ...position, width, height });
    };
    check(380, 410);
    display.workArea = laptop.workArea;
    h.panel.displayChanged();
    check(400, 440);
    display.workArea = { x: 0, y: 25, width: 340, height: 300 };
    h.panel.displayChanged();
    check(340, 300);
  });
}

for (const scale of [1.25, 1.5, 1.75]) {
  test(`the Windows pop-out keeps its viewport through five dock cycles at ${scale}x`, () => {
    // The Windows outer rect encloses fractional edges. The renderer gets the client size.
    const enclosing = dip => Math.ceil((Math.round(dip * scale) + 0.5) / scale);
    const outer = b => ({ ...b, width: enclosing(b.width), height: enclosing(b.height) });
    const target = { x: 85, y: 60, width: 510, height: 530 };
    assert.equal(outer(target).height, 531);
    let frame;
    const h = harness({ platform: 'win32', displays: [laptop], outer,
      onPlace(next) { frame = { ...next }; return { transcript: { frame } }; },
      onDock() { h.panel.destroy(); } });
    h.panel.show();
    h.win().setBounds(target);
    h.win().emit('resize');
    for (let n = 0; n < 5; n++) {
      if (n === 2) h.win().minimize();
      h.send({ type: 'dock' });
      assert.deepEqual(frame, { ...target, id: laptop.id });
      h.panel.show();
      assert.deepEqual(h.win().getContentBounds(), target);
    }
  });
}

// Electron 42 on Windows 11. Replay both sides of the fractional conversion.
// The same display can shrink or grow a window depending on its origin.
for (const [scale, x, y, clientWidth, clientHeight, outerWidth, outerHeight] of [
  [1,    84, 60, 510, 530, 510, 530],
  [1.25, 84, 60, 511, 531, 512, 531],
  [1.5,  84, 60, 510, 530, 511, 531],
  [1.75, 84, 60, 509, 530, 511, 530],
  [1.75, 85, 38, 509, 530, 512, 531],
]) {
  test(`Windows ${scale}x at x=${x} preserves content and saved size through five dock cycles`, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const client = b => {
      if (scale === 1.25) {
        const rounded = dip => dip + (dip % 4 >= 2 ? 1 : 0);
        return { ...b, width: rounded(b.width), height: rounded(b.height) };
      }
      if (scale === 1.75) {
        const width = b.x === 84 && b.width === 509 ? 509 : b.width - 1;
        return { ...b, x: b.x + 1, width };
      }
      if (scale === 1.5) return { ...b, x: b.x + 1 };
      return b;
    };
    const outer = b => ({ ...b, width: b.width + outerWidth - 510, height: b.height + outerHeight - 530 });
    const display = { ...laptop, scaleFactor: scale };
    const target = { x, y, width: 510, height: 530 };
    let frame;
    let writes = 0;
    const open = () => {
      const h = harness({ platform: 'win32', displays: [display], frame, outer, client,
        onPlace(next) {
          writes++;
          frame = { ...next };
          return { transcript: { frame } };
        },
        onDock() { h.panel.destroy(); } });
      h.panel.show();
      return h;
    };
    let h = open();
    h.win().setBounds(target);
    h.win().emit('resize');
    t.mock.timers.tick(201);
    assert.deepEqual(frame, { id: laptop.id, x, y, width: clientWidth, height: clientHeight });
    let first;
    for (let cycle = 1; cycle <= 5; cycle++) {
      if (cycle === 3) h.win().minimize();
      h.send({ type: 'dock' });
      assert.ok(h.win().isDestroyed());
      if (cycle === 4) h = open(); // Include a restart from the persisted frame.
      else h.panel.show();
      const w = h.win();
      w.emit('resize'); // Even a late programmatic notification must not update settings.
      t.mock.timers.tick(201);
      assert.deepEqual(w.getContentBounds(), client(target));
      const normal = w.getNormalBounds();
      assert.deepEqual([normal.x, normal.y], [x, y]);
      assert.ok(Math.abs(normal.width - outerWidth) <= 1);
      assert.equal(normal.height, outerHeight);
      first ??= normal;
      assert.deepEqual(normal, first);
      assert.equal(writes, 1);
    }
  });
}

test('the Windows default and work-area clamp never become a user resize', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const display = { ...laptop, scaleFactor: 1.75 };
  const h = harness({ platform: 'win32', displays: [display],
    client: b => ({ ...b, width: b.width - 1 }),
    onPlace() { assert.fail('programmatic placement must not overwrite settings'); } });
  for (let i = 0; i < 2; i++) {
    h.panel.show();
    const w = h.win();
    assert.deepEqual(w.getBounds(), { x: 980, y: 25, width: 460, height: 850 });
    w.emit('resize');
    t.mock.timers.tick(201);
    display.workArea = { x: 0, y: 0, width: 380, height: 410 };
    h.panel.displayChanged();
    assert.deepEqual(w.getBounds(), display.workArea);
    w.emit('move');
    t.mock.timers.tick(201);
    h.panel.destroy();
    display.workArea = laptop.workArea;
  }
});

test('a Windows restore never saves an unreachable size back, but a real one-DIP resize counts', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frame = { id: 1, x: 85, y: 60, width: 510, height: 530 };
  const saved = [];
  const h = harness({ platform: 'win32', displays: [laptop], frame,
    client: b => ({ ...b, width: b.width === 510 ? 511 : b.width }),
    onPlace(next) { saved.push({ ...next }); return { transcript: { frame: next } }; } });
  h.panel.show();
  h.panel.destroy();
  assert.deepEqual(saved, []);
  h.panel.show();
  const w = h.win();
  w.setBounds({ ...w.getBounds(), x: 86 });
  w.emit('move');
  t.mock.timers.tick(201);
  assert.deepEqual(saved, [{ ...frame, x: 86 }]);
  w.setBounds({ ...w.getBounds(), height: 531 });
  w.emit('resize');
  h.panel.destroy();
  assert.deepEqual(saved[1], { ...frame, x: 86, height: 531 });
});

test('Wayland leaves positioning to the compositor', () => {
  const saved = [];
  const h = harness({ platform: 'linux', session: 'wayland', displays: [laptop], onPlace(frame) { saved.push({ ...frame }); return { transcript: { frame } }; } });
  h.panel.show();
  assert.equal(h.win().options.x, undefined);
  assert.equal(h.win().options.y, undefined);
  assert.equal(h.win().shows, 0);
  h.win().setBounds({ x: 0, y: 0, width: 540, height: 470 });
  h.win().emit('resize');
  h.panel.destroy();
  assert.deepEqual(saved, [{ width: 540, height: 470 }]);
  h.panel.show();
  assert.deepEqual(h.win().getBounds(), { x: undefined, y: undefined, width: 540, height: 470 });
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
  const bounds = { x: 177, y: 140, width: 540, height: 470 };
  w.setBounds(bounds);
  w.emit('resize');
  w.minimized = true;
  w.visible = false;
  if (end === 'quit') {
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const context = { sidePanel: h.panel, recorder: null, exiting: false, stopAgentRuns() {}, globalShortcut: { unregisterAll() {} },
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

test('X11 timestamps the originating click, before IPC, tip handling and synchronous settings reads', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const widget = fs.readFileSync(path.join(__dirname, '..', 'ui', 'widget-panel.js'), 'utf8');
  const dispatch = main.slice(main.indexOf("case 'tip-action':"), main.indexOf("case 'tx-height':"));
  for (const tip of [false, true]) {
    let now = 1005, click;
    const settings = { transcript: { popped: false } };
    const shows = [];
    const context = {
      CAP: { txShown: () => true }, txModel: {}, live: () => true, quitting: false, exiting: false,
      process: { platform: 'linux', hrtime: { bigint: () => BigInt(now) * 1000000n } },
      performance: { timeOrigin: 0, now: () => now }, Date: { now: () => now },
      $: () => ({ addEventListener: (_, fn) => { click = fn; } }), tipHide() {},
      send: msg => { context.msg = msg; },
      sidePanel: { show: at => shows.push(at) },
      getSettings() { now += 45; return settings; },
      setSettings(next) { Object.assign(settings, next); },
      ui() {}, tipDone() {}, log() {},
      useTip(_, act, where, at) {
        assert.equal(where, 'bar');
        assert.equal(act, 'pop-out');
        now += 50;
        context.setTranscriptPopped(true, 'tip', at);
      },
      pushState(at) { context.syncSidePanel({ status: 'recording', captions: true }, at); },
    };
    vm.runInNewContext(main.slice(main.indexOf('function syncSidePanel('), main.indexOf('function pinMoment(')), context);
    vm.runInNewContext(widget.slice(widget.indexOf('function popOutIntent('), widget.indexOf('function renderTx(')), context);
    const event = { isTrusted: true, timeStamp: 1000, stopPropagation() {} };
    if (tip) {
      context.CAP.dismissMessage = () => {};
      context.messages = {};
      context.render = () => {};
      vm.runInNewContext(widget.slice(widget.indexOf('function messageAction('), widget.indexOf('const txView =')), context);
      context.messageAction({ kind: 'tip', id: 'pop-out' }, 'pop-out', event);
    } else click(event);
    now = 1050;
    vm.runInNewContext('switch (msg.type) {' + dispatch + '}', context);
    context.pushState();
    assert.deepEqual(shows, [1000000000n, undefined]);
    for (const at of [undefined, NaN, now + 1000, now - 3000]) {
      settings.transcript.popped = false;
      context.setTranscriptPopped(true, 'button', at);
      assert.equal(shows.at(-1), undefined);
    }
    for (const invalid of [{ ...event, isTrusted: false }, { ...event, timeStamp: now + 10 }]) {
      click(invalid);
      assert.equal(context.msg.clickAt, undefined);
    }
    context.Date.now = () => now + 30;
    settings.transcript.popped = false;
    context.setTranscriptPopped(true, 'button', now - 10);
    assert.equal(shows.at(-1), undefined);
  }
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
    assert.equal(own.options.type, session === 'x11' ? 'utility' : platform === 'darwin' ? 'panel' : undefined);
    assert.deepEqual(h.reveals, session === 'x11' ? [[own, 100n]] : []);
    h.panel.destroy();
    h.panel.show(); // The preference survived Stop. No new user request.
    h.win().emit('ready-to-show');
    assert.equal(h.win().options.type, platform === 'darwin' ? 'panel' : undefined);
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
    h.panel.destroy();
  }
  const h = harness({ platform: 'linux', displays: [laptop], python: false });
  h.panel.show(100n);
  h.win().emit('ready-to-show');
  assert.equal(h.win().options.type, undefined);
  assert.equal(h.win().shows, 1);
  assert.equal(h.reveals.length, 0);
});

test('X11 re-show after hide is inactive and never repeats an old restack', () => {
  for (const painted of [true, false]) {
    const h = harness({ platform: 'linux', displays: [laptop] });
    h.panel.show(100n);
    const own = h.win();
    if (painted) own.emit('ready-to-show');
    h.panel.hide();
    h.panel.show();
    own.emit('ready-to-show');
    assert.equal(h.win(), own);
    assert.equal(own.shows, 2);
    assert.deepEqual(h.reveals, [[own, painted ? 100n : null]]);
  }
});

test('X11 docking then reopening on a second display uses only the new click and window', () => {
  const other = { id: 2, bounds: { x: -1920, y: -124, width: 1920, height: 1080 },
    workArea: { x: -1920, y: -98, width: 1920, height: 1040 } };
  let display = laptop;
  const h = harness({ platform: 'linux', displays: [laptop, other], area: () => display.workArea,
    onDock(reason) { assert.equal(reason, 'button'); h.panel.destroy(); } });
  h.panel.show(100n);
  const old = h.win();
  h.send({ type: 'dock' });
  display = other;
  h.panel.show(200n);
  const next = h.win();
  old.emit('ready-to-show');
  next.emit('ready-to-show');
  assert.ok(old.isDestroyed());
  assert.equal(next.shows, 1);
  assert.deepEqual(next.getBounds(), { x: -460, y: -98, width: 460, height: 1040 });
  assert.deepEqual(h.reveals, [[next, 200n]]);
});

for (const code of ['EACCES', 'ETIMEDOUT']) {
  test('X11 helper ' + code + ' restores an ordinary inactive window only for the current opening', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const action of ['active', 'hide', 'minimize', 'retire', 'replace']) {
      let attempts = 0;
      const h = harness({ platform: 'linux', displays: [laptop],
        onDock: () => assert.fail('a failed reveal is not a dock request'),
        reveal: (win, at, failed, _run, restacked) => require('../lib/x11-transcript').revealTranscript(win, at, failed,
          (_, args, options, done) => {
            attempts++;
            setTimeout(() => done(Object.assign(new Error(code), { code })), code === 'EACCES' ? 0 : options.timeout);
          }, restacked),
      });
      h.panel.show(100n);
      const original = h.win();
      const bounds = { x: 180, y: 60, width: 500, height: 450 };
      original.setBounds(bounds);
      original.emit('ready-to-show');
      if (action === 'retire' || action === 'replace') h.panel.destroy();
      if (action === 'replace') h.panel.show();
      if (action === 'hide') h.panel.hide();
      if (action === 'minimize') original.minimize();
      const current = h.win();
      t.mock.timers.tick(6000);
      assert.equal(attempts, 1);
      assert.ok(original.isDestroyed());
      if (action === 'retire' || action === 'hide' || action === 'replace') {
        assert.equal(h.win(), current);
        continue;
      }
      assert.equal(h.win().options.type, undefined);
      assert.equal(h.win().shows, action === 'active' ? 1 : 0);
      assert.equal(h.win().isMinimized(), action === 'minimize');
      assert.deepEqual(h.win().getBounds(), bounds);
    }
  });
}

test('X11 first paint timeout falls back once and ignores a late paint', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ platform: 'linux', displays: [laptop] });
  h.panel.show(100n);
  const old = h.win();
  t.mock.timers.tick(6000);
  old.emit('ready-to-show');
  assert.ok(old.isDestroyed());
  assert.equal(h.win().options.type, undefined);
  assert.equal(h.win().shows, 1);
  assert.equal(h.reveals.length, 0);
});

// The pop-out stays above Calls, Settings and other apps while recording or paused, never takes focus, and keeps
// under the controls and the call cards.
for (const platform of ['darwin', 'win32', 'linux']) {
  test(`the transcript floats over other apps, under the controls and cards, and is never focused by Call.md on ${platform}`, () => {
    const raised = [];
    const h = harness({ platform, displays: [laptop], python: false, onRaised: () => raised.push('over') });
    h.panel.show();
    const w = h.win();
    assert.deepEqual(w.top, { on: true, level: 'floating', above: 0 }, 'the lowest of the floating layer');
    assert.equal(w.options.alwaysOnTop, true);
    assert.deepEqual(w.allWorkspaces, { on: true, options: { visibleOnFullScreen: true, skipTransformProcessType: true } });
    assert.equal(w.hiddenInMissionControl, platform === 'darwin' ? true : undefined);
    assert.equal(w.options.focusable !== false, true, 'Search and Ask take typing');
    assert.equal(w.options.acceptFirstMouse, true);
    assert.equal(w.options.skipTaskbar, platform === 'win32' ? true : undefined, 'no taskbar button on Windows');
    assert.equal(w.options.type, platform === 'darwin' ? 'panel' : undefined);
    assert.equal(w.shows, 1, 'shown inactive');
    assert.equal(w.focusCalls, undefined);
    assert.deepEqual(raised, ['over'], 'the controls and cards go over it once it is shown');
    // Updates, tips, state, display changes and a re-show never focus or re-raise the window over the call.
    h.panel.state({ status: 'recording' });
    h.panel.send({ type: 'tip', tip: { id: 1 } });
    h.panel.displayChanged();
    h.panel.show();
    assert.equal(w.focusCalls, undefined);
    assert.equal(w.raised, undefined, 'the transcript is never moved to the top by Call.md itself');
    // A click gives it focus: the controls and cards go back over it, nothing else changes.
    w.emit('focus');
    assert.deepEqual(raised, ['over', 'over'], 'once at show, once for the click; a re-show of a visible window does nothing');
  });

  test(`a paused call keeps the transcript on top, and stopping closes it on ${platform}`, () => {
    const h = harness({ platform, displays: [laptop], python: false });
    h.panel.show();
    const w = h.win();
    h.panel.state({ status: 'paused' });
    assert.equal(w.visible, true);
    assert.equal(w.top.on, true);
    h.panel.destroy();
    assert.equal(w.destroyed, true);
    h.panel.show();
    assert.notEqual(h.win(), w, 'the next call opens a fresh floating window');
    assert.equal(h.win().top.on, true);
  });
}

test('only the old window\'s focus raises the controls: a replaced transcript is silent', () => {
  const raised = [];
  const h = harness({ platform: 'win32', displays: [laptop], onRaised: () => raised.push(1) });
  h.panel.show();
  const old = h.win();
  h.panel.destroy();
  raised.length = 0;
  old.emit('focus');
  assert.deepEqual(raised, []);
});

// X11 and XWayland: the helper restacks the transcript to the top after it was shown, and a failed or late first paint
// shows a replacement window. The controls and cards go back over the transcript after each, never for a window that
// was stopped, hidden or replaced meanwhile.
function x11Opening(extra = {}) {
  const raised = [];
  let restacked;
  const h = harness({ platform: 'linux', displays: [laptop], onRaised: () => raised.push('over'),
    reveal: (_own, _at, _failed, _run, done) => { restacked = done; }, ...extra });
  return { h, raised, restack: () => restacked() };
}

test('after the X11 helper restacks the transcript, the controls and cards go back over it', () => {
  const { h, raised, restack } = x11Opening();
  h.panel.show(100n);
  assert.deepEqual(raised, ['over'], 'once when shown');
  h.win().emit('ready-to-show');
  restack();
  assert.deepEqual(raised, ['over', 'over'], 'and again after the helper ran');
  assert.equal(h.win().focusCalls, undefined, 'without focus');
});

test('a click on the transcript before or after the helper finishes raises the controls each time', () => {
  for (const order of ['click-then-restack', 'restack-then-click']) {
    const { h, raised, restack } = x11Opening();
    h.panel.show(100n);
    const w = h.win();
    w.emit('ready-to-show');
    raised.length = 0;
    if (order === 'click-then-restack') { w.emit('focus'); restack(); } else { restack(); w.emit('focus'); }
    assert.equal(raised.length, 2, order);
  }
});

test('a restack that finishes after Stop, hide, minimise or a new window raises nothing', () => {
  for (const action of ['stop', 'hide', 'replace']) {
    const { h, raised, restack } = x11Opening();
    h.panel.show(100n);
    h.win().emit('ready-to-show');
    raised.length = 0;
    if (action === 'stop' || action === 'replace') h.panel.destroy();
    if (action === 'hide') h.panel.hide();
    if (action === 'replace') h.panel.show();
    const after = raised.length; // a replacement's own show is its own raise
    restack();
    assert.equal(raised.length, after, action);
  }
});

test('when the X11 helper fails, the replacement window is shown and the controls and cards go back over it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const raised = [];
  const h = harness({ platform: 'linux', displays: [laptop], onRaised: () => raised.push('over'),
    reveal: (win, at, failed, _run, restacked) => require('../lib/x11-transcript').revealTranscript(win, at, failed,
      (_, __, ___, done) => setTimeout(() => done(Object.assign(new Error('EACCES'), { code: 'EACCES' })), 0), restacked) });
  h.panel.show(100n);
  const original = h.win();
  raised.length = 0;
  original.emit('ready-to-show');
  t.mock.timers.tick(10);
  assert.ok(original.isDestroyed());
  assert.equal(h.win().shows, 1);
  assert.deepEqual(raised, ['over'], 'the fallback window, once, and the failed helper did not also raise');
  assert.equal(h.win().focusCalls, undefined);
});

test('a first paint that never comes shows the replacement window and raises the controls and cards over it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { h, raised } = x11Opening();
  h.panel.show(100n);
  raised.length = 0;
  t.mock.timers.tick(6000);
  assert.equal(h.win().shows, 1);
  assert.deepEqual(raised, ['over']);
});

test('Stop before first paint, or after the helper started, leaves nothing shown and raises nothing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of ['before-paint', 'helper-running']) {
    const { h, raised, restack } = x11Opening();
    h.panel.show(100n);
    const first = h.win();
    if (stage === 'helper-running') first.emit('ready-to-show');
    raised.length = 0;
    h.panel.destroy();
    t.mock.timers.tick(6000);
    if (stage === 'helper-running') restack();
    assert.ok(first.isDestroyed(), stage);
    assert.equal(h.win(), first, stage + ': no replacement opened');
    assert.deepEqual(raised, [], stage);
  }
});
