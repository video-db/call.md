'use strict';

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
        readyState = 1;
        duration = 60;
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

module.exports = { harness };
