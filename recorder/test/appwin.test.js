'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const windows = require('../windows');
const appData = require('../lib/app-data');

function contents() {
  const c = new EventEmitter();
  c.sent = []; c.destroyed = false; c.mainFrame = { frames: [] };
  c.send = (...args) => c.sent.push(args);
  c.setWindowOpenHandler = fn => { c.openHandler = fn; };
  c.loadFile = file => { c.file = file; };
  c.isDestroyed = () => c.destroyed;
  c.focus = () => { c.focused = true; };
  c.close = opts => { c.closedWith = opts; c.destroyed = true; c.emit('destroyed'); };
  return c;
}

function harness({ recording, select, summary, onSummary, platform, capturing, screenApi, env, taskbar, onView, onNavigate, onDismiss } = {}) {
  const created = [];
  const requests = [];
  function requestActivation(win, started) {
    const child = Object.assign(new EventEmitter(), { win, started, exitCode: null, killed: false,
      kill() { this.killed = true; } });
    requests.push(child);
    return child;
  }
  const views = [];
  const settingsEvents = [];
  const timers = new Set();
  const invokes = new Map();
  const listeners = new Map();
  const calls = [];
  const executions = [];
  const selections = [];
  const embed = 'https://console.videodb.io/embed?v=allowed-video';
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.visible = false; this.destroyed = false; this.minimized = false; this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = { frames: [] };
      this.webContents.focus = () => { this.webContents.focused = true; };
      this.webContents.send = (...args) => this.sent.push(args);
      this.webContents.setWindowOpenHandler = fn => { this.openHandler = fn; };
      this.children = [];
      this.contentView = { addChildView: v => this.children.push(v), removeChildView: v => { this.children = this.children.filter(x => x !== v); } };
      created.push(this);
    }
    setMenuBarVisibility() {}
    loadFile(file) { this.file = file; }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    minimize() { this.minimized = true; this.focused = false; this.emit('minimize'); }
    restore() { this.minimized = false; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; this.inactive = true; }
    hide() { this.visible = false; this.focused = false; this.emit('hide'); }
    focus() { this.focused = true; }
    setBackgroundColor(colour) { this.colour = colour; }
    isFocused() { return Boolean(this.focused); }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault: () => { prevented = true; } });
      if (!prevented) { this.destroyed = true; this.emit('closed'); }
    }
  }
  class View {
    constructor(options) { this.options = options; this.webContents = contents(); this.visible = true; views.push(this); }
    setBackgroundColor(colour) { this.colour = colour; }
    setVisible(on) { this.visible = on; }
    setBounds(rect) { this.bounds = rect; }
  }
  Window.getAllWindows = () => created.filter(w => !w.isDestroyed());
  const app = Object.assign(new EventEmitter(), { dock: { show() {}, hide() {} } });
  const electron = { app, BrowserWindow: Window, WebContentsView: View,
    ipcMain: { handle: (key, fn) => invokes.set(key, fn), on: (key, fn) => listeners.set(key, fn) },
    screen: screenApi || { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
  };
  const context = { module: { exports: {} }, __dirname: path.join(__dirname, '..'), process: platform || env ? Object.create(process, { ...(platform ? { platform: { value: platform } } : {}), ...(env ? { env: { value: env } } : {}) }) : process,
    require(id) {
      if (id === './lib/x11-activation') return { requestActivation };
      if (id === 'electron') return electron;
      if (id === './windows') return windows;
      if (id === './lib/app-data') return appData;
      if (id === './lib/play-time') return require('../lib/play-time');
      return require(id);
    },
    setTimeout, clearTimeout,
    setInterval(fn) { const timer = { fn, unref() {} }; timers.add(timer); return timer; }, clearInterval(timer) { timers.delete(timer); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'appwin.js'), 'utf8'), context);
  const controller = context.module.exports.createAppWindow({
    taskbar, onSummary,
    state: () => { calls.push('state'); return { calls: [] }; },
    detail: id => {
      calls.push(['detail', id]);
      if (id === 'sample') return require('../lib/sample-call').sampleDetail();
      return id === 'missing' ? { ok: false } : { durationSec: 60, embed, recording, summaryData: summary?.(id) };
    },
    action: msg => { calls.push(['action', msg]); return { ok: true }; },
    onSelect: id => { selections.push(id); return select ? select(id) : undefined; },
    ...(onView ? { onView } : {}),
    ...(onNavigate ? { onNavigate } : {}),
    ...(onDismiss ? { onDismiss } : {}),
    settings: { onContents: c => settingsEvents.push(['contents', c]), onClosed: () => settingsEvents.push(['closed']), capturing: capturing || (() => false) },
  });
  const current = () => created.at(-1);
  const event = () => ({ sender: current().webContents, senderFrame: current().webContents.mainFrame });
  return {
    controller, app, Window, requests, created, timers, calls, current, embed, executions, selections, views, settingsEvents,
    view: () => views.at(-1),
    invoke: (msg, sender = event()) => invokes.get('app:invoke')(sender, msg),
    send: (msg, sender = event()) => listeners.get('app')(sender, msg),
    event,
    addFrame(url = embed) { const frame = { url, executeJavaScript: async source => { executions.push(source); return true; } }; current().webContents.mainFrame.frames.push(frame); return frame; },
  };
}

test('the app window uses isolated sandboxed preferences and blocks navigation and new windows', () => {
  const h = harness(); h.controller.open(); const w = h.current();
  assert.equal(w.options.webPreferences.contextIsolation, true);
  assert.equal(w.options.webPreferences.sandbox, true);
  assert.equal(w.options.webPreferences.nodeIntegration, false);
  assert.equal(w.openHandler().action, 'deny');
  for (const event of ['will-navigate', 'will-attach-webview']) {
    let prevented = false;
    w.webContents.emit(event, { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
  }
});

test('IPC rejects another window and the embedded player even when it shares webContents', async () => {
  const h = harness(); h.controller.open();
  for (const sender of [{ sender: {}, senderFrame: {} }, { sender: h.current().webContents, senderFrame: {} }]) {
    assert.equal((await h.invoke({ type: 'state' }, sender)).ok, false);
    h.send({ type: 'record' }, sender);
  }
  assert.deepEqual(h.calls, []);
  await h.invoke({ type: 'state' });
  assert.deepEqual(h.calls, ['state']);
});

test('seeking is scoped to the selected call, valid recording time, and the exact approved frame', async () => {
  const h = harness(); h.controller.open('call-a');
  h.addFrame('https://example.com/embed?v=allowed-video');
  assert.equal((await h.invoke({ type: 'seek', id: 'call-b', at: 3 })).ok, false);
  for (const at of [-1, 60, Infinity, NaN, '3;globalThis.compromised=true']) assert.equal((await h.invoke({ type: 'seek', id: 'call-a', at })).ok, false);
  assert.equal((await h.invoke({ type: 'seek', id: 'call-a', at: 3 })).ok, false);
  assert.deepEqual(h.executions, []);
  h.addFrame();
  assert.equal((await h.invoke({ type: 'seek', id: 'call-a', at: 3.5 })).ok, true);
  assert.equal(h.executions.length, 1);
  assert.match(h.executions[0], /v\.currentTime = 3\.5;/);
});

test("a click plays the moment's own place in the file, and says why when there is none", async () => {
  const click = async (clock) => {
    const h = harness({ recording: { clock: { length: 70, sleeps: [], skips: [{ at: 20, sec: 15 }], ...clock } } }); h.controller.open('call-a'); h.addFrame();
    return { answer: await h.invoke({ type: 'seek', id: 'call-a', at: 30 }), executions: h.executions };
  };
  const found = await click({ began: -4.8 });
  assert.equal(found.answer.ok, true);
  assert.match(found.executions[0], /v\.currentTime = 49\.8;/);
  assert.match((await click({ began: -4.8, lostFrom: 46 })).executions[0], /v\.currentTime = 49\.8;/, 'before the place where the log lost a line');
  for (const [clock, message] of [[{ began: 50 }, 'That moment is outside the recording.'], [{ unknown: true }, "Can't find that moment in the recording."],
    [{ began: -4.8, lostFrom: 40 }, "Can't find that moment in the recording."]]) {
    const { answer, executions } = await click(clock);
    assert.deepEqual({ ...answer }, { ok: false, message });
    assert.deepEqual(executions, []);
  }
});

test('a ready summary is offered once per view, whether ready at open or after processing', async () => {
  const offered = [];
  let status = 'pending';
  const h = harness({ summary: () => ({ status }), onSummary: () => offered.push(h.controller.readySummary()) });
  h.controller.open('first');
  const load = id => h.invoke({ type: 'call', id });
  await load('first');
  assert.deepEqual(offered, []);
  status = 'ready';
  await load('first');
  await load('first');
  await load('second');
  await load('second');
  assert.deepEqual(offered, ['first', 'second']);
  h.send({ type: 'view', view: 'settings' });
  assert.equal(h.controller.readySummary(), null);
});

test('the sample summary never counts toward the Summary language tip', async () => {
  const offered = [];
  const h = harness({ summary: () => ({ status: 'ready' }), onSummary: () => offered.push(h.controller.readySummary()) });
  h.controller.open('first');
  await h.invoke({ type: 'call', id: 'first' });
  await h.invoke({ type: 'call', id: 'sample' });
  assert.equal(h.controller.readySummary(), null);
  await h.invoke({ type: 'call', id: 'second' });
  assert.deepEqual(offered, ['first', 'second']);
});

test('a missing call does not become the selected player target', async () => {
  const h = harness(); h.controller.open('call-a'); h.addFrame();
  assert.equal((await h.invoke({ type: 'call', id: 'missing' })).ok, false);
  assert.equal((await h.invoke({ type: 'seek', id: 'missing', at: 1 })).ok, false);
  assert.equal((await h.invoke({ type: 'seek', id: 'call-a', at: 1 })).ok, true);
});

test('refresh messages wait for load and only poll a visible, unminimized window', () => {
  const h = harness(); h.controller.open('call-a'); const w = h.current();
  h.controller.refresh(); assert.equal(w.sent.length, 0);
  w.webContents.emit('did-finish-load');
  assert.equal(w.sent[0][1].id, 'call-a');
  w.sent.length = 0;
  const timer = [...h.timers][0]; timer.fn(); assert.equal(w.sent.length, 0);
  w.show(); timer.fn(); assert.equal(w.sent.length, 1);
  w.minimized = true; timer.fn(); assert.equal(w.sent.length, 1);
  w.close(); assert.equal(h.timers.size, 0);
  h.controller.open(); assert.equal(h.created.length, 2);
});

const x11 = { platform: 'linux', env: { XDG_SESSION_TYPE: 'x11' } };

test('X11 first paint leaves activation to the input-checked helper, using the original open time', () => {
  for (const view of ['calls', 'settings', 'connect']) {
    const h = harness(x11);
    if (view === 'settings') h.controller.openSettings();
    else h.controller.open(null, { view });
    const beforePaint = process.hrtime.bigint();
    const w = h.current();
    const show = w.show.bind(w);
    w.show = w.focus = () => assert.fail('a delayed Electron activation can take focus before X input is checked');
    w.emit('ready-to-show');
    assert.equal(w.isVisible(), true);
    assert.equal(w.inactive, true);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].win, w);
    assert.ok(h.requests[0].started <= beforePaint);
    w.show = show;
    w.focus = () => {};
    h.controller.reveal();
    assert.equal(h.requests[0].killed, true);
    h.requests[0].emit('close');
    assert.equal(h.requests.length, 2);
    w.emit('focus');
    assert.equal(h.requests[1].killed, true, 'completion of the older request cannot disarm the newer one');
  }
});

test('X11 opens inactive if another window takes focus or input before first paint', () => {
  for (const action of ['focus', 'click', 'key', 'background']) {
    const h = harness(x11);
    const other = new h.Window({});
    h.controller.openSettings();
    const w = h.current();
    w.focus = () => assert.fail('the newer choice owns the keyboard');
    if (action === 'focus') h.app.emit('browser-window-focus', {}, other);
    if (action === 'click') other.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
    if (action === 'key') other.webContents.emit('before-input-event', {}, { type: 'keyDown' });
    if (action === 'background') h.controller.open('call-a', { background: true });
    w.emit('ready-to-show');
    assert.equal(w.isVisible(), true);
    assert.equal(w.inactive, true);
    assert.equal(h.requests.length, 0);
    assert.equal(h.app.listenerCount('browser-window-focus'), 0);
  }
});

test('X11 foreground open supersedes a background first show even if another window then takes focus', () => {
  const h = harness(x11);
  h.controller.open('call-a', { background: true });
  const w = h.current();
  w.focus = () => {};
  const other = new h.Window({});
  h.controller.openSettings();
  assert.equal(h.requests.length, 1);
  h.app.emit('browser-window-focus', {}, other);
  assert.equal(h.requests[0].killed, true);
  w.emit('ready-to-show');
  assert.equal(w.inactive, undefined);
  assert.equal(h.requests.length, 1);
  assert.equal(h.app.listenerCount('browser-window-focus'), 0);
  assert.equal(other.webContents.listenerCount('before-input-event'), 0);
});

test('X11 first paint cannot restore, show or refocus a dismissed window', () => {
  for (const second of ['none', 'reveal', 'settings']) {
    for (const [event, visible] of [['hide', false], ['minimize', false], ['minimize', true]]) {
      const h = harness(x11);
      if (second === 'reveal') h.controller.openSettings();
      else h.controller.open();
      const w = h.current();
      let focuses = 0;
      w.focus = () => { focuses++; };
      if (second === 'reveal') h.controller.reveal();
      if (second === 'settings') h.controller.openSettings();
      const shown = second !== 'none';
      assert.equal(w.isVisible(), shown);
      w.visible = visible;
      w.minimized = event === 'minimize';
      w.emit(event);
      if (shown) assert.equal(h.requests[0].killed, true);
      w.restore = w.show = w.showInactive = () => assert.fail('the first show is no longer pending');
      w.emit('ready-to-show');
      assert.equal(focuses, shown ? 1 : 0);
      assert.equal(h.requests.length, focuses);
      assert.equal(h.app.listenerCount('browser-window-focus'), 0);
    }
  }
});

test('X11 never retries focus on a timer after input elsewhere or a failed helper launch', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(x11);
  h.controller.openSettings();
  const w = h.current();
  let requests = 0;
  w.focus = () => { requests++; };
  w.emit('ready-to-show');
  // The helper declines activation after input in another app. There is
  // no local event, and no fallback focus call should override that choice.
  h.requests[0].emit('close', 0);
  t.mock.timers.tick(1200);
  assert.equal(requests, 0);
  h.controller.reveal();
  assert.equal(requests, 1, 'a fresh reveal can focus directly');
  h.requests[1].emit('close', -2); // The activation helper could not start.
  t.mock.timers.tick(1200);
  assert.equal(requests, 1);
  assert.equal(h.requests.length, 2);
  assert.equal(h.app.listenerCount('browser-window-focus'), 0);
  assert.equal(w.webContents.listenerCount('before-mouse-event'), 0);
});

test('X11 cancels a denied activation on a newer choice even when the main window never had focus', () => {
  for (const action of ['focus', 'blur', 'hide', 'minimize', 'closed', 'other focus', 'click', 'key']) {
    const h = harness(x11);
    const other = new h.Window({});
    h.controller.openSettings();
    const main = h.current();
    main.focus = () => {};
    main.emit('ready-to-show');
    const [request] = h.requests;
    assert.equal(request.killed, false);
    if (action === 'other focus') h.app.emit('browser-window-focus', {}, other);
    else if (action === 'click') other.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
    else if (action === 'key') other.webContents.emit('before-input-event', {}, { type: 'keyDown' });
    else main.emit(action);
    assert.equal(request.killed, true, action);
    assert.equal(h.app.listenerCount('browser-window-focus'), 0);
    assert.equal(other.webContents.listenerCount('before-mouse-event'), 0);
    assert.equal(other.webContents.listenerCount('before-input-event'), 0);
  }
});

test('X11 watches new non-focusable windows until activation ends, including before first paint', () => {
  for (const phase of ['loading', 'checking', 'complete']) {
    const h = harness(x11);
    h.controller.openSettings();
    const w = h.current();
    if (phase !== 'loading') w.emit('ready-to-show');
    const card = new h.Window({ focusable: false });
    const page = card.webContents;
    h.app.emit('browser-window-created', {}, card);
    assert.equal(page.listenerCount('before-mouse-event'), 1);
    assert.equal(page.listenerCount('before-input-event'), 1);
    if (phase === 'complete') h.requests[0].emit('close', 0);
    else page.emit('before-mouse-event', {}, { type: 'mouseDown' });
    if (phase === 'loading') {
      w.emit('ready-to-show');
      assert.equal(w.inactive, true);
      assert.equal(h.requests.length, 0);
    } else {
      assert.equal(h.requests[0].killed, phase === 'checking');
    }
    assert.equal(h.app.listenerCount('browser-window-created'), 0);
    assert.equal(h.app.listenerCount('browser-window-focus'), 0);
    for (const contents of [page, w.webContents]) {
      assert.equal(contents.listenerCount('before-mouse-event'), 0);
      assert.equal(contents.listenerCount('before-input-event'), 0);
    }
  }
});

test('X11 leaves background opens and successful foreground activation alone', () => {
  const h = harness(x11);
  h.controller.open('call-a', { background: true });
  const w = h.current();
  w.emit('ready-to-show');
  assert.equal(w.inactive, true);
  assert.equal(w.isFocused(), false);
  h.controller.open();
  assert.equal(w.isFocused(), true);
  assert.equal(h.requests.length, 0);
});

test('an X11 session with a stale Wayland display still uses the X11 helper', () => {
  const h = harness({ platform: 'linux', env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':7', WAYLAND_DISPLAY: 'wayland-0' } });
  h.controller.open();
  const w = h.current();
  w.emit('ready-to-show');
  assert.equal(w.inactive, true);
  assert.equal(h.requests.length, 1);
});

test('macOS, Windows and Wayland never use the X11 retry', () => {
  for (const [platform, env] of [['darwin', {}], ['win32', {}], ['linux', { XDG_SESSION_TYPE: 'wayland' }],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0' }]]) {
    const h = harness({ platform, env });
    h.controller.openSettings();
    const w = h.current();
    let requests = 0;
    w.focus = () => { requests++; };
    w.emit('ready-to-show');
    assert.equal(requests, 1);
    assert.equal(h.requests.length, 0);
  }
});

test('background open does not focus the window', () => {
  const h = harness(); h.controller.open('call-a', { background: true });
  h.current().emit('ready-to-show');
  assert.equal(h.current().inactive, true);
  assert.equal(h.current().focused, undefined);
  h.controller.open('call-b', { background: true });
  assert.equal(h.current().focused, undefined);
});


test('selection work runs once per call and never blocks the initial model on network work', async () => {
  const h = harness({ select: () => new Promise(() => {}) });
  h.controller.open('call-a');
  const first = await Promise.race([
    h.invoke({ type: 'call', id: 'call-a' }),
    new Promise(resolve => setImmediate(() => resolve('blocked'))),
  ]);
  assert.notEqual(first, 'blocked');
  assert.equal(first.durationSec, 60);
  await h.invoke({ type: 'call', id: 'call-a' });
  assert.deepEqual(h.selections, ['call-a']);
  await h.invoke({ type: 'call', id: 'call-b' });
  assert.deepEqual(h.selections, ['call-a', 'call-b']);
  await h.invoke({ type: 'call', id: 'call-b', open: true });
  assert.deepEqual(h.selections, ['call-a', 'call-b', 'call-b'], 'deliberately reopening retries; refresh alone does not');
});

test('an embedded player loading after the main page does not disable refreshes', () => {
  const h = harness(); h.controller.open('call-a'); const w = h.current();
  w.webContents.emit('did-finish-load');
  w.sent.length = 0;
  w.webContents.emit('did-start-loading');
  h.controller.refresh();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0][1].type, 'refresh');
});

// Objects made inside the vm context have that context's prototypes: compare their JSON.
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)), message);

test('Settings opens in the app window: its own isolated page over the main area, never a window of its own', () => {
  const h = harness(); h.controller.openSettings();
  assert.equal(h.created.length, 1, 'the app window opens when it was closed');
  const w = h.current(), v = h.view();
  assert.equal(w.children.length, 1); assert.equal(w.children[0], v);
  assert.match(v.webContents.file, /ui[\\/]settings\.html$/);
  assert.equal(v.options.webPreferences.contextIsolation, true);
  assert.equal(v.options.webPreferences.sandbox, true);
  assert.equal(v.options.webPreferences.nodeIntegration, false);
  assert.equal(v.webContents.openHandler().action, 'deny');
  let prevented = false; v.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(h.settingsEvents.length, 1); assert.equal(h.settingsEvents[0][1], v.webContents, 'main learns which page is Settings, for its sender check');
  w.webContents.emit('did-finish-load');
  same(w.sent[0], ['app', { type: 'open', id: null, view: 'settings' }]);
  // Hidden until it has loaded and the page has said where the main area is.
  assert.equal(v.visible, false);
  h.send({ type: 'settings-bounds', rect: { x: 212.4, y: 52, width: 900, height: 700 } });
  assert.equal(v.visible, false);
  v.webContents.emit('dom-ready');
  assert.equal(v.visible, true);
  same(v.bounds, { x: 212, y: 52, width: 900, height: 700 });
  for (const rect of [null, { x: 'a', y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: Infinity, height: 1 }]) {
    h.send({ type: 'settings-bounds', rect });
    assert.equal(v.visible, false, JSON.stringify(rect));
  }
  // A second Settings reuses the same page.
  h.controller.openSettings();
  assert.equal(h.views.length, 1);
});

test('openSettings({ tab, focus }) routes to the tab or field, before and after the page has loaded', () => {
  const h = harness(); h.controller.openSettings({ tab: 'about' });
  const v = h.view();
  h.controller.openSettings({ focus: 'detect-calls' });
  same(v.webContents.sent, [], 'nothing is sent before the page can listen');
  v.webContents.emit('dom-ready');
  same(v.webContents.sent, [['settings', { type: 'show' }], ['settings', { type: 'focus', tab: 'about' }], ['settings', { type: 'focus', field: 'detect-calls' }]]);
  h.controller.openSettings({ tab: 'coach', focus: 'apikey' });
  same(v.webContents.sent.slice(3), [['settings', { type: 'focus', tab: 'coach' }], ['settings', { type: 'focus', field: 'apikey' }]]);
  assert.equal(h.views.length, 1);
});

test('Get started points at a setting: the keyboard stays with its card until the person goes into Settings or the step ends', () => {
  for (const warmed of [true, false]) {
    const h = harness(); h.controller.open();
    const w = h.current(); let keys = null;
    w.webContents.focus = () => { keys = 'window'; };
    w.webContents.emit('did-finish-load');
    w.focus();
    if (warmed) { h.send({ type: 'warm-settings' }); h.view().webContents.emit('dom-ready'); }
    h.controller.openSettings({ tab: 'general', focus: 'open-calls', point: true });
    const pane = h.view().webContents;
    pane.focus = () => { keys = 'settings'; pane.emit('focus'); };
    if (!warmed) { pane.focus(); pane.emit('dom-ready'); } // a page can take the focus by itself while it loads
    assert.equal(keys, 'window', `the card keeps the keyboard, Settings ${warmed ? 'ready' : 'still loading'}`);
    keys = null; w.emit('focus');
    assert.equal(keys, 'window', 'also after another app was in front');
    pane.focus(); keys = null; w.emit('focus');
    assert.equal(keys, 'settings', 'once the person is in Settings, it keeps the keyboard');
    // The step ends (Done, Skip, Esc or a recording): nothing moves now, and Settings is an ordinary page again.
    h.controller.openSettings({ focus: 'open-calls', point: true });
    keys = null; h.controller.settingsPost({ type: 'unpoint' });
    assert.equal(keys, null);
    w.emit('focus');
    assert.equal(keys, 'settings');
    // Opened any other way, Settings takes it.
    for (const how of [{}, { tab: 'about' }, { focus: 'detect-calls' }, { tab: 'ai', pulse: 'summary-language' }]) {
      h.controller.openSettings({ focus: 'open-calls', point: true });
      assert.equal(keys, 'window');
      h.controller.openSettings(how);
      assert.equal(keys, 'settings', JSON.stringify(how));
    }
    w.close();
  }
});

test('only the app main frame can request the bundled Settings layout', async () => {
  const h = harness();
  h.controller.open();
  const message = { type: 'settings-template' };
  same(await h.invoke(message, { ...h.event(), senderFrame: {} }), { ok: false });
  assert.equal(await h.invoke(message), fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings.html'), 'utf8'));
});

test('idle warm-up keeps a single hidden page, never focuses it and defers loading values until open', () => {
  const h = harness();
  h.controller.open();
  const w = h.current();
  w.webContents.emit('did-finish-load');
  w.focus();
  h.send({ type: 'warm-settings' });
  h.send({ type: 'warm-settings' });
  const v = h.view();
  v.webContents.emit('dom-ready');
  assert.equal(h.views.length, 1);
  assert.equal(v.visible, false);
  assert.equal(v.webContents.focused, undefined);
  same(v.webContents.sent, []);
  h.controller.openSettings();
  same(v.webContents.sent, [['settings', { type: 'show' }]]);
  h.send({ type: 'settings-bounds', rect: { x: 20, y: 30, width: 500, height: 400 } });
  assert.equal(v.visible, true);
  h.send({ type: 'view', view: 'calls' });
  assert.equal(v.visible, false);
  same(v.webContents.sent.at(-1), ['settings', { type: 'hide' }]);
  same(h.settingsEvents.at(-1), ['closed'], 'a shortcut being typed is let go');
  h.send({ type: 'settings-bounds', rect: v.bounds });
  assert.equal(h.controller.settingsVisible(), false);
  assert.equal(v.visible, false, 'a late resize cannot reveal the hidden pane');
  h.controller.openSettings({ tab: 'about' });
  assert.equal(h.view(), v);
  assert.equal(h.controller.settingsVisible(), true);
  same(v.webContents.sent.slice(-2), [['settings', { type: 'show' }], ['settings', { type: 'focus', tab: 'about' }]]);
  w.close();
  same(v.webContents.closedWith, { waitForBeforeUnload: true });
  h.controller.openSettings();
  assert.equal(h.created.length, 2);
  assert.notEqual(h.view(), v);
});

test('leaving before DOM readiness cancels queued focus and an unexpected close returns to Calls', () => {
  const h = harness();
  h.controller.openSettings({ tab: 'coach' });
  const w = h.current(), v = h.view();
  w.webContents.emit('did-finish-load');
  h.send({ type: 'view', view: 'calls' });
  v.webContents.emit('dom-ready');
  same(v.webContents.sent, []);
  assert.equal(v.visible, false);
  h.controller.openSettings();
  same(v.webContents.sent, [['settings', { type: 'show' }]]);
  v.webContents.close();
  same(w.children, []);
  same(w.sent.at(-1), ['app', { type: 'settings-closed' }]);
});

test('reopening Settings reuses its shortcuts and leaves ⌘K alone during capture', () => {
  let recording = false;
  const h = harness({ capturing: () => recording }); h.controller.openSettings();
  const w = h.current(), first = h.view();
  w.webContents.emit('did-finish-load'); first.webContents.emit('dom-ready');
  h.send({ type: 'view', view: 'calls' });
  h.controller.openSettings();
  const second = h.view();
  assert.equal(second, first);
  // ⌘K from Settings searches Calls, unless a shortcut is being recorded there.
  const key = { type: 'keyDown', key: 'k', meta: process.platform === 'darwin', control: process.platform !== 'darwin', alt: false };
  let prevented = false;
  recording = true;
  second.webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, key);
  assert.equal(prevented, false, 'the shortcut box gets ⌘K');
  recording = false;
  second.webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, key);
  assert.equal(prevented, true);
});

test('the app window repaints in the theme colour, Settings with it', () => {
  const h = harness({ platform: 'linux' }); h.controller.openSettings();
  assert.equal(h.current().options.backgroundColor, '#18191b');
  assert.equal(h.current().options.vibrancy, undefined);
  assert.equal(h.view().colour, '#18191b');
  h.controller.setBackground();
  assert.equal(h.current().colour, '#18191b');
  assert.equal(h.controller.window(), h.current());
  h.current().close();
  assert.equal(h.controller.window(), null);
});

test('on a Mac the window is clear with the sidebar material; Settings still repaints in the theme colour', () => {
  const h = harness({ platform: 'darwin' }); h.controller.openSettings();
  const w = h.current();
  assert.equal(w.options.vibrancy, 'sidebar');
  assert.equal(w.options.backgroundColor, '#00000000');
  assert.equal(w.options.titleBarStyle, 'hiddenInset');
  h.controller.setBackground();
  assert.equal(w.colour, '#00000000', 'a theme change keeps the window clear');
  assert.equal(h.view().colour, '#18191b');
});

test('the Dock or taskbar brings the window back as it was left, restored and in front', () => {
  const h = harness(); h.controller.reveal(); const w = h.current();
  assert.equal(h.created.length, 1);
  w.webContents.emit('did-finish-load');
  h.send({ type: 'view', view: 'call' });
  w.sent.length = 0; w.minimized = true; w.visible = false; w.focused = false;
  h.controller.reveal();
  assert.equal(h.created.length, 1, 'no new window');
  assert.deepEqual(w.sent, [], 'the page keeps its call or page');
  assert.equal(w.minimized, false); assert.equal(w.visible, true); assert.equal(w.focused, true);
  w.close(); h.controller.reveal();
  assert.equal(h.created.length, 2, 'a closed window opens fresh');
});

test('the app window opens sized and centred on the display the pointer is on, not on the primary', () => {
  // A small laptop is primary at the origin; a large external sits to its left, under the pointer.
  const laptop = { x: 0, y: 25, width: 1280, height: 775 }, external = { x: -2560, y: 0, width: 2560, height: 1415 };
  const screenApi = { getCursorScreenPoint: () => ({ x: -1200, y: 600 }), getDisplayNearestPoint: (p) => ({ workArea: p.x < 0 ? external : laptop }), getPrimaryDisplay: () => ({ workArea: laptop }) };
  const h = harness({ screenApi, platform: 'darwin' }); h.controller.open();
  const o = h.created[0].options;
  assert.deepEqual([o.x, o.y, o.width, o.height], [-2560 + (2560 - 1344) / 2, Math.round((1415 - 880) / 2), 1344, 880], 'centred on the external, at full size');
  assert.ok(o.x >= external.x && o.x + o.width <= external.x + external.width, 'inside the external display');
});

test('a small display gets a window that fits it with a margin, centred on it', () => {
  const small = { x: 1920, y: 0, width: 1024, height: 700 };
  const screenApi = { getCursorScreenPoint: () => ({ x: 2000, y: 100 }), getDisplayNearestPoint: () => ({ workArea: small }), getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1050 } }) };
  const h = harness({ screenApi, platform: 'win32' }); h.controller.open();
  const o = h.created[0].options;
  assert.deepEqual([o.x, o.y, o.width, o.height], [1997, 53, 870, 595]);
});

test('under Wayland the compositor places the window: sized for the primary display, with no position', () => {
  const screenApi = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => { throw new Error('not used on Wayland'); }, getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }) };
  const h = harness({ screenApi, platform: 'linux', env: { XDG_SESSION_TYPE: 'wayland' } }); h.controller.open();
  const o = h.created[0].options;
  assert.equal('x' in o, false); assert.equal('y' in o, false);
  assert.deepEqual([o.width, o.height], [1088, 612]);
});

test('with only WAYLAND_DISPLAY set, the window is sized for the primary display, with no position', () => {
  const screenApi = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => { throw new Error('not used on Wayland'); }, getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }) };
  const h = harness({ screenApi, platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }); h.controller.open();
  const o = h.created[0].options;
  assert.equal('x' in o, false); assert.equal('y' in o, false);
  assert.deepEqual([o.width, o.height], [1088, 612]);
});

test('a screen smaller than the window minimum gets a window and a minimum that fit it, on each axis', () => {
  const open = (width, height) => {
    const area = { x: 0, y: 0, width, height };
    const screenApi = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: area }), getPrimaryDisplay: () => ({ workArea: area }) };
    const h = harness({ screenApi, platform: 'win32' }); h.controller.open();
    const o = h.created[0].options;
    return [o.width, o.height, o.minWidth, o.minHeight];
  };
  assert.deepEqual(open(1280, 672), [1088, 571, 680, 440], 'room for the minimum: the usual 680 x 440');
  assert.deepEqual(open(760, 480), [680, 440, 680, 440], 'the minimum, not 85%');
  assert.deepEqual(open(600, 400), [600, 400, 600, 400], 'both axes small');
  assert.deepEqual(open(1024, 400), [870, 400, 680, 400], 'only the height small');
  assert.deepEqual(open(600, 720), [600, 612, 600, 440], 'only the width small');
});

test('openBounds and placedByCompositor', () => {
  assert.deepEqual(windows.openBounds({ x: 10, y: 20, width: 2000, height: 1000 }, 1344, 880), { x: 338, y: 80, width: 1344, height: 880 });
  assert.deepEqual(windows.openBounds({ x: 0, y: 0, width: 800, height: 600 }, 1344, 880, { position: false }), { width: 800, height: 600 });
  const app = (width, height) => { const b = windows.openBounds({ x: 0, y: 0, width, height }, 1344, 880, { fill: 0.85, minWidth: 680, minHeight: 440 }); return [b.width, b.height]; };
  assert.deepEqual(app(1280, 672), [1088, 571], 'Windows laptop at 150%: a visible margin, not the whole work area');
  assert.deepEqual(app(1366, 728), [1161, 619]);
  assert.deepEqual(app(1440, 860), [1224, 731]);
  assert.deepEqual(app(1512, 944), [1285, 802], 'MacBook');
  assert.deepEqual(app(1920, 1040), [1344, 880], 'large screens keep the full size');
  assert.deepEqual(app(2560, 1400), [1344, 880]);
  assert.deepEqual(app(760, 480), [680, 440], 'never under the minimum size while the screen has room');
  assert.deepEqual(app(600, 400), [600, 400], 'a screen smaller than the minimum gets the whole work area');
  assert.equal(windows.placedByCompositor('linux', { XDG_SESSION_TYPE: 'wayland' }), true);
  assert.equal(windows.placedByCompositor('linux', { XDG_SESSION_TYPE: 'x11' }), false);
  assert.equal(windows.placedByCompositor('darwin', { XDG_SESSION_TYPE: 'wayland' }), false);
  assert.equal(windows.placedByCompositor('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true, 'no session type, but a Wayland display');
  assert.equal(windows.placedByCompositor('linux', { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' }), false, 'the session type wins');
  assert.equal(windows.placedByCompositor('linux', {}), false);
});

test('a processing failure opens Calls on the requested row, including on first load', () => {
  const h = harness();
  h.controller.open(null, { row: 'failed-call' });
  const w = h.current();
  w.webContents.emit('did-finish-load');
  h.controller.open(null, { row: 'second-call' });
  const opened = w.sent.filter(([, m]) => m.type === 'open').map(([, m]) => [m.view, m.row, m.id]);
  assert.deepEqual(opened, [['calls', 'failed-call', null], ['calls', 'second-call', null]]);
  assert.deepEqual(h.selections, []);
});

test('a page notice opens the matching Calls row after relaunch without exposing a meeting title', async () => {
  const PageNotice = require('../lib/page-notice');
  const row = '2026-12-16-1215-private-call';
  const mac = PageNotice.options('darwin', row, 'Call.md', 'Ready');
  const windows = PageNotice.options('win32', row, 'Call.md', 'Ready');
  assert.ok(!mac.id.includes('private-call'));
  assert.ok(windows.toastXml.includes(`launch="${mac.id}"`));
  for (const platform of ['darwin', 'win32']) {
    const app = new EventEmitter();
    const opened = [];
    let ready = false;
    const restore = PageNotice.listen({
      app, platform, report: assert.fail, list: () => ['another', row],
      Notification: { handleActivation: activate => activate({ arguments: mac.id }) },
      open: id => ready && opened.push(id),
    });
    app.emit('ready', {}, { identifier: mac.id });
    assert.deepEqual(opened, []);
    ready = true;
    await restore();
    assert.deepEqual(opened, [row]);
  }
});

test('Windows starts Calls minimised, keeps its taskbar window on close and lets Quit finish', () => {
  let quitting = false;
  const h = harness({ platform: 'win32', taskbar: { icon: 'app', quitting: () => quitting } });
  h.controller.open(null, { minimised: true });
  const w = h.current();
  w.emit('ready-to-show');
  assert.equal(w.isMinimized(), true);
  assert.equal(w.isVisible(), false);
  assert.equal(w.isFocused(), false);
  assert.equal(w.options.icon, 'app');
  assert.ok(!w.options.skipTaskbar);
  h.controller.reveal();
  assert.ok(w.isFocused() && !w.isMinimized());
  w.close();
  assert.ok(w.isMinimized() && !w.isDestroyed() && !w.isFocused());
  h.controller.reveal();
  assert.equal(h.created.length, 1);
  assert.ok(w.isFocused() && !w.isMinimized());
  quitting = true;
  w.close();
  assert.ok(w.isDestroyed());
});

test('openSettings maps old tab names and field deep links to their new sections for the instant shell', () => {
  for (const [opts, expectedTab] of [
    [{ tab: 'coach' }, 'transcript'],
    [{ tab: 'assistants' }, 'ai'],
    [{ tab: 'ask' }, 'ai'],
    [{ tab: 'about' }, 'account'],
    [{ tab: 'general', focus: 'detect-calls' }, 'recording'],
    [{ tab: 'general', focus: 'minimise-bar' }, 'appearance'],
    [{ tab: 'general', focus: 'key-record' }, 'shortcuts'],
    [{ tab: 'general', focus: 'open-calls' }, 'general'],
    [{ tab: 'assistants', focus: 'answer-here' }, 'ai'],
    [{ tab: 'assistants', focus: 'summary-prompt' }, 'ai'],
    [{ focus: 'summary-language' }, 'ai'],
    [{ tab: 'assistants', focus: 'meetings-sync' }, 'calendar'],
    [{ tab: 'assistants', focus: 'meetings-setup' }, 'calendar'],
    [{ tab: 'coach', focus: 'apikey' }, 'account'],
  ]) {
    const h = harness();
    h.controller.openSettings(opts);
    const w = h.current();
    w.webContents.emit('did-finish-load');
    const openMsg = w.sent.find(([, m]) => m.type === 'open');
    assert.equal(openMsg[1].tab, expectedTab, JSON.stringify(opts));
  }
});

test('the Get started sample call is never counted as a page view; real views still are', () => {
  const views = [];
  const navigated = [];
  const h = harness({ onView: (v) => views.push(v), onNavigate: (v) => navigated.push(v) });
  h.controller.open();
  h.send({ type: 'view', view: 'call', sample: true });
  h.send({ type: 'view', view: 'calls' });
  h.send({ type: 'view', view: 'call' });
  assert.deepEqual(views, ['calls', 'call']);
  assert.deepEqual(navigated, ['call', 'calls', 'call']);
});

test('open({ view: whats-new, notes }) opens the What’s new view and hides Settings', () => {
  const h = harness();
  h.controller.openSettings({ tab: 'general' });
  const w = h.current(), v = h.view();
  w.webContents.emit('did-finish-load');
  v.webContents.emit('dom-ready');
  w.sent.length = 0;
  v.webContents.sent.length = 0;

  h.controller.open(null, { view: 'whats-new', notes: true });
  const openMsg = w.sent.find(([, m]) => m.type === 'open');
  same(openMsg, ['app', { type: 'open', id: null, view: 'whats-new', notes: true }]);

  h.send({ type: 'view', view: 'whats-new' });
  assert.equal(v.visible, false);
  same(v.webContents.sent.at(-1), ['settings', { type: 'hide' }]);
});

test('openSettings forwards see-it pulse, missing-target note and point flag cleanly', () => {
  const h = harness();
  h.controller.openSettings({ tab: 'general', pulse: '#open-calls-row' });
  const v = h.view();
  v.webContents.emit('dom-ready');
  same(v.webContents.sent, [
    ['settings', { type: 'show' }],
    ['settings', { type: 'focus', tab: 'general' }],
    ['settings', { type: 'see-it', tab: 'general', pulse: '#open-calls-row' }],
  ]);

  v.webContents.sent.length = 0;
  h.controller.openSettings({ tab: 'ai', note: 'Sign in to see this' });
  same(v.webContents.sent, [
    ['settings', { type: 'focus', tab: 'ai' }],
    ['settings', { type: 'see-it', tab: 'ai', note: 'Sign in to see this' }],
  ]);

  v.webContents.sent.length = 0;
  h.controller.openSettings({ tab: 'general', focus: 'open-calls', point: true });
  same(v.webContents.sent, [
    ['settings', { type: 'focus', tab: 'general' }],
    ['settings', { type: 'focus', field: 'open-calls', point: true }],
  ]);
});

test('onDismiss fires when the app window is hidden, minimised, closed or taskbar-minimised', () => {
  let dismissed = 0;
  const h = harness({ onDismiss: () => { dismissed++; } });
  h.controller.open();
  const w = h.current();
  w.emit('ready-to-show');
  w.hide();
  assert.equal(dismissed, 1, 'hide');
  w.show();
  w.minimize();
  assert.equal(dismissed, 2, 'minimize');
  w.restore();
  w.close();
  assert.ok(dismissed >= 3, 'close');

  let taskbarDismissed = 0;
  const th = harness({ taskbar: { quitting: () => false }, onDismiss: () => { taskbarDismissed++; } });
  th.controller.open();
  const tw = th.current();
  tw.emit('ready-to-show');
  tw.close();
  assert.equal(tw.isMinimized(), true);
  assert.ok(taskbarDismissed >= 1, 'taskbar close-to-minimise');
});

test('open forwards See it pulse and missing-target note once and clears openingSeeIt afterwards', () => {
  const h = harness();
  h.controller.open('call-1', { pulse: '#tab-Transcript' });
  const w = h.current();
  w.webContents.emit('did-finish-load');
  same(w.sent.find(([, m]) => m.type === 'open'), ['app', { type: 'open', id: 'call-1', view: 'calls', pulse: '#tab-Transcript' }]);

  w.sent.length = 0;
  h.controller.open(null, { view: 'calls' });
  same(w.sent.find(([, m]) => m.type === 'open'), ['app', { type: 'open', id: null, view: 'calls' }]);

  w.sent.length = 0;
  h.controller.open(null, { view: 'calls', note: 'Sign in to see this' });
  same(w.sent.find(([, m]) => m.type === 'open'), ['app', { type: 'open', id: null, view: 'calls', note: 'Sign in to see this' }]);
});
