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

function harness({ select, platform, capturing, recording } = {}) {
  const created = [];
  const views = [];
  const settingsEvents = [];
  const timers = new Set();
  const invokes = new Map();
  const listeners = new Map();
  const calls = [];
  const executions = [];
  const selections = [];
  const embed = 'https://player.videodb.io/embed?v=allowed-video';
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.visible = false; this.destroyed = false; this.minimized = false; this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = { frames: [] };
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
    restore() { this.minimized = false; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; this.inactive = true; }
    focus() { this.focused = true; }
    setBackgroundColor(colour) { this.colour = colour; }
    isFocused() { return Boolean(this.focused); }
    close() { this.emit('close'); this.destroyed = true; this.emit('closed'); }
  }
  class View {
    constructor(options) { this.options = options; this.webContents = contents(); this.visible = true; views.push(this); }
    setBackgroundColor(colour) { this.colour = colour; }
    setVisible(on) { this.visible = on; }
    setBounds(rect) { this.bounds = rect; }
  }
  const electron = { app: { dock: { show() {}, hide() {} } }, BrowserWindow: Window, WebContentsView: View,
    ipcMain: { handle: (key, fn) => invokes.set(key, fn), on: (key, fn) => listeners.set(key, fn) },
    screen: { getDisplayNearestPoint: () => ({ workArea: { width: 1440, height: 900 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
  };
  const context = { module: { exports: {} }, __dirname: path.join(__dirname, '..'), process: platform ? Object.create(process, { platform: { value: platform } }) : process,
    require(id) { if (id === 'electron') return electron; if (id === './windows') return windows; if (id === './lib/app-data') return appData; if (id === './ui/call-format') return require('../ui/call-format'); return require(id); },
    setInterval(fn) { const timer = { fn, unref() {} }; timers.add(timer); return timer; }, clearInterval(timer) { timers.delete(timer); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'appwin.js'), 'utf8'), context);
  const controller = context.module.exports.createAppWindow({
    state: () => { calls.push('state'); return { calls: [] }; },
    detail: id => { calls.push(['detail', id]); return id === 'missing' ? { ok: false } : { durationSec: 60, recording, embed }; },
    action: msg => { calls.push(['action', msg]); return { ok: true }; },
    onSelect: id => { selections.push(id); return select ? select(id) : undefined; },
    settings: { onContents: c => settingsEvents.push(['contents', c]), onClosed: () => settingsEvents.push(['closed']), capturing: capturing || (() => false) },
  });
  const current = () => created.at(-1);
  const event = () => ({ sender: current().webContents, senderFrame: current().webContents.mainFrame });
  return {
    controller, created, timers, calls, current, embed, executions, selections, views, settingsEvents,
    view: () => views.at(-1),
    invoke: (msg, sender = event()) => invokes.get('app:invoke')(sender, msg),
    send: (msg, sender = event()) => listeners.get('app')(sender, msg),
    event,
    addFrame(url = embed) {
      const events = new EventEmitter(), reports = [];
      class HTMLMediaElement {
        paused = true;
        readyState = 0;
        currentTime = 0;
        async play() { this.paused = false; events.emit('play', { target: this }); }
        pause() { this.paused = true; events.emit('pause', { target: this }); }
      }
      const frame = {
        url, events, reports, media: new HTMLMediaElement(),
        async executeJavaScript(source) {
          executions.push(url);
          return vm.runInNewContext(source, {
            HTMLMediaElement, parent: { postMessage: message => reports.push({ ...message }) },
            document: { querySelector: () => frame.media, addEventListener: (name, fn) => events.on(name, fn) },
          });
        },
      };
      current().webContents.mainFrame.frames.push(frame);
      return frame;
    },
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
  const frame = h.addFrame();
  assert.equal((await h.invoke({ type: 'seek', id: 'call-a', at: 3.5 })).ok, true);
  assert.equal(frame.media.currentTime, 3.5);
  assert.equal(frame.media.paused, false);
});

test('seeks stop at the playable export even with a longer transcript', async () => {
  const recording = { partial: true, lengthSec: 8 };
  const h = harness({ recording }); h.controller.open('call-a');
  const { media } = h.addFrame();
  const seek = async at => (await h.invoke({ type: 'seek', id: 'call-a', at })).ok;
  assert.equal(await seek(7.9), true);
  assert.equal(await seek(8), false);
  assert.equal(await seek(30), false);
  assert.equal(media.currentTime, 7.9);
  recording.lengthSec = 60;
  recording.partial = false;
  assert.equal(await seek(30), true);
  assert.equal(media.currentTime, 30);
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
  v.webContents.emit('did-finish-load');
  assert.equal(v.visible, true);
  same(v.bounds, { x: 212, y: 52, width: 900, height: 700 });
  for (const rect of [null, { x: 'a', y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: Infinity, height: 1 }]) {
    h.send({ type: 'settings-bounds', rect });
    assert.equal(v.visible, false, JSON.stringify(rect));
  }
  // A second Settings… reuses the same page.
  h.controller.openSettings();
  assert.equal(h.views.length, 1);
});

test('openSettings({ tab, focus }) routes to the tab or field, before and after the page has loaded', () => {
  const h = harness(); h.controller.openSettings({ tab: 'about' });
  const v = h.view();
  h.controller.openSettings({ focus: 'detect-calls' });
  same(v.webContents.sent, [], 'nothing is sent before the page can listen');
  v.webContents.emit('did-finish-load');
  same(v.webContents.sent, [['settings', { type: 'focus', tab: 'about' }], ['settings', { type: 'focus', field: 'detect-calls' }]]);
  h.controller.openSettings({ tab: 'coach', focus: 'apikey' });
  same(v.webContents.sent.slice(2), [['settings', { type: 'focus', tab: 'coach' }], ['settings', { type: 'focus', field: 'apikey' }]]);
  assert.equal(h.views.length, 1);
});

test('leaving Settings or closing the window closes its page with beforeunload; the next Settings… loads a new one', () => {
  const h = harness(); h.controller.openSettings();
  const w = h.current(), first = h.view();
  w.webContents.emit('did-finish-load'); w.sent.length = 0;
  h.send({ type: 'view', view: 'settings' });
  assert.equal(first.webContents.destroyed, false, 'staying on Settings keeps it');
  h.send({ type: 'view', view: 'calls' });
  same(first.webContents.closedWith, { waitForBeforeUnload: true });
  same(w.children, []);
  same(h.settingsEvents.at(-1), ['closed'], 'a shortcut being typed is let go');
  same(w.sent.at(-1), ['app', { type: 'settings-closed' }]);
  h.controller.openSettings();
  const second = h.view();
  assert.notEqual(second, first);
  assert.equal(h.settingsEvents.at(-1)[1], second.webContents);
  // The page closing itself (window.close()) is the same as leaving.
  second.webContents.close();
  same(w.children, []);
  h.controller.openSettings();
  const third = h.view();
  w.close();
  same(third.webContents.closedWith, { waitForBeforeUnload: true });
  h.controller.openSettings();
  assert.equal(h.created.length, 2, 'Settings… opens a new window after the last one closed');
  assert.equal(h.current().children[0], h.view());
});

test('reopening Settings while it is still closing keeps Settings open, and ⌘K is left alone while a shortcut is recorded', () => {
  let recording = false;
  const h = harness({ capturing: () => recording }); h.controller.openSettings();
  const w = h.current(), first = h.view();
  w.webContents.emit('did-finish-load'); first.webContents.emit('did-finish-load');
  // Closing waits for beforeunload: hold it open.
  first.webContents.close = (opts) => { first.webContents.closedWith = opts; };
  h.send({ type: 'view', view: 'calls' });
  h.controller.openSettings();
  const second = h.view();
  assert.notEqual(second, first, 'a new Settings page');
  w.sent.length = 0;
  first.webContents.destroyed = true; first.webContents.emit('destroyed'); // the old one finishes closing
  assert.ok(!w.sent.some((m) => m[1] && m[1].type === 'settings-closed'), 'its end does not send the window back to Calls');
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

test('compact playback controls are limited to the selected recording and its own frame', async () => {
  const h = harness(); h.controller.open('call-a');
  h.addFrame('https://example.com/embed?v=allowed-video');
  for (const type of ['toggle-playback', 'watch-playback']) {
    assert.equal((await h.invoke({ type, id: 'call-a' })).ok, false);
  }
  const frame = h.addFrame(), { media, reports } = frame;
  const run = async type => (await h.invoke({ type, id: 'call-a' })).ok;
  for (const type of ['toggle-playback', 'watch-playback']) {
    assert.equal((await h.invoke({ type, id: 'call-b' })).ok, false);
  }
  frame.media = null;
  assert.equal(await run('watch-playback'), false);
  frame.media = media;
  assert.equal(await run('watch-playback'), true);
  assert.deepEqual(reports, [{ type: 'playback', paused: true, position: 0, error: false, duration: null }]);
  assert.equal(await run('toggle-playback'), true, 'play can start before metadata arrives');
  assert.equal(reports.at(-1).paused, false);
  media.currentTime = 8;
  frame.events.emit('timeupdate', { target: media });
  assert.equal(reports.at(-1).position, 8);
  assert.equal(await run('toggle-playback'), true);
  assert.equal(reports.at(-1).paused, true);
  media.play = async () => { throw new Error('Unavailable'); };
  assert.equal(await run('toggle-playback'), false);
  media.error = {};
  frame.events.emit('error', { target: media });
  assert.equal(reports.at(-1).error, true);
});

test('the player rejects stale seeks against both the latest export and the frame duration', async () => {
  const recording = { lengthSec: 60 };
  const h = harness({ recording }); h.controller.open('call-a');
  const { media, reports, events } = h.addFrame();
  const seek = at => h.invoke({ type: 'seek', id: 'call-a', at });
  media.duration = 60;
  await h.invoke({ type: 'watch-playback', id: 'call-a' });
  assert.equal(reports.at(-1).duration, 60);
  recording.lengthSec = 8;
  assert.equal((await seek(30)).reason, 'stale-seek');
  assert.equal((await seek(3)).ok, true);
  assert.equal(media.currentTime, 3);
  media.duration = 8;
  events.emit('durationchange', { target: media });
  assert.equal(reports.at(-1).duration, 8);
  recording.lengthSec = 60;
  const rejected = await seek(30);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'stale-seek');
  assert.equal(rejected.duration, 8);
  assert.equal(media.currentTime, 3);
  assert.equal((await seek(8)).ok, false);
  assert.equal((await seek(7.9)).ok, true);
});
