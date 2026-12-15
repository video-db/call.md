'use strict';

// The transcript's side panel window (sidepanel.js), with Electron stood in for: where it is put, and put again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const L = require('../ui/layout');

function harness({ displays, area, avoid = () => ({}), ...callbacks }) {
  const platformOf = () => callbacks.platform || 'darwin';
  const listeners = new Map();
  const created = [];
  // As Electron's: the display a rect is most on, or else the nearest one.
  const gap = (b, d) => Math.hypot(Math.max(0, d.bounds.x - (b.x + b.width / 2), b.x + b.width / 2 - (d.bounds.x + d.bounds.width)), Math.max(0, d.bounds.y - (b.y + b.height / 2), b.y + b.height / 2 - (d.bounds.y + d.bounds.height)));
  const screen = {
    getAllDisplays: () => displays,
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
      this.focusable = false;
      this.focused = false;
      this.skipTaskbar = options.skipTaskbar === true;
      this.webContents.setWindowOpenHandler = () => {};
      created.push(this);
    }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    loadFile() {}
    setContentProtection() {}
    setIgnoreMouseEvents() {}
    setAlwaysOnTop(...args) { this.level = args; }
    setVisibleOnAllWorkspaces() {}
    setHiddenInMissionControl() {}
    // As Electron on Windows: making a window focusable also brings its taskbar button back.
    setFocusable(on) { this.focusable = on; if (platformOf() === 'win32') this.skipTaskbar = false; }
    setSkipTaskbar(on) { this.skipTaskbar = on; }
    focus() { this.focused = this.focusable; }
    blur() { this.focused = false; }
    isFocused() { return this.focused; }
  }
  const electron = { BrowserWindow: Window, screen, ipcMain: { on: (key, fn) => listeners.set(key, fn) } };
  const context = {
    module: { exports: {} },
    __dirname: path.join(__dirname, '..'),
    process,
    require(id) {
      if (id === 'electron') return electron;
      if (id === './windows') return require('../windows');
      if (id === './ui/layout') return L;
      return require(id);
    },
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'sidepanel.js'), 'utf8'), context);
  const panel = context.module.exports.createSidePanel({ area, avoid, platform: 'darwin', ...callbacks });
  const win = () => created.at(-1);
  const send = (msg) => listeners.get('transcript')({ sender: win().webContents }, msg);
  return { panel, win, send };
}

const laptop = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 850 } };
const bar = { width: 238, height: 46 };
const controlsAt = (dock, on = laptop.workArea) => {
  const lay = L.place({ anchor: L.dockAnchor({ dock, area: on, bar }), area: on, bar, panel: { width: 720, height: 700 } });
  return L.controlsRects(lay, bar);
};

test('the side panel keeps clear of the controls, and is put again when the bar moves', () => {
  let controls = controlsAt({ h: 'right', v: 'bottom' });
  const h = harness({ displays: [laptop], area: () => laptop.workArea, avoid: () => controls });
  h.panel.show('right');
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: laptop.workArea, edge: 'left' }), 'the bar is bottom right: the left edge');
  controls = controlsAt({ h: 'center', v: 'bottom' });
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: laptop.workArea, edge: 'right' }), 'the bar moved to the centre: back on its own edge');
  // Hidden, it is left alone; shown again, it is put where the bar allows.
  h.panel.hide();
  controls = controlsAt({ h: 'right', v: 'top' });
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: laptop.workArea, edge: 'right' }));
  h.panel.show();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: laptop.workArea, edge: 'left' }));
});

test('displays change: the side panel is put again on its display as it is now, or beside the controls when its display is gone', () => {
  // The laptop, a display to its right, and one further right.
  const lap = { ...laptop, workArea: { ...laptop.workArea } };
  const middle = { id: 3, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } };
  const big = { id: 2, bounds: { x: 3360, y: 0, width: 1920, height: 1080 }, workArea: { x: 3360, y: 0, width: 1920, height: 1080 } };
  const displays = [lap, middle, big];
  const h = harness({ displays, area: () => lap.workArea }); // the controls are on the laptop
  h.panel.show('right');
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: lap.workArea, edge: 'right' }));
  // Dragged by its header onto the display furthest right, near its left edge.
  h.send({ type: 'drag', phase: 'start', offsetX: 40, offsetY: 10 });
  h.send({ type: 'drag', phase: 'move', screenX: 3560, screenY: 300 });
  h.send({ type: 'drag', phase: 'end' });
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: big.workArea, edge: 'left' }));
  // That display's work area changes (its Dock or taskbar moved): the panel follows it, on that display.
  big.workArea = { x: 3360, y: 0, width: 1920, height: 1000 };
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: big.workArea, edge: 'left' }));
  // That display is unplugged: beside the controls again, on their display (not the one nearest), at its edge.
  displays.splice(2, 1);
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: lap.workArea, edge: 'left' }));
  // The laptop's own work area changes: it follows.
  lap.workArea = { x: 0, y: 25, width: 1440, height: 800 };
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: lap.workArea, edge: 'left' }));
});

test('the side panel: pins, Copy, Stop and Ask go to main.js, an Ask only with a question of a sane length; its fields take the keyboard only while used', () => {
  const asked = [];
  const pins = [];
  let stops = 0;
  let copyOk = true;
  const h = harness({ displays: [laptop], area: () => laptop.workArea, onAsk: (q) => asked.push(q), onStop: () => (stops += 1), onCopy: () => copyOk, onPin: (u) => pins.push(['pin', u]), onUnpin: (u) => pins.push(['unpin', u]) });
  h.panel.show('right');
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
  // A field clicked: the window takes the keyboard, and says so; left, it gives it back.
  assert.equal(h.win().focusable, false);
  h.send({ type: 'typing' });
  assert.equal(h.win().focusable, true);
  assert.equal(h.win().focused, true);
  assert.deepEqual(sent().at(-1), { type: 'typing-ready' });
  h.send({ type: 'typing-done' });
  assert.equal(h.win().focusable, false);
  assert.equal(h.win().focused, false);
  // Clicked away from (the window lost the keyboard), or hidden: it no longer takes it.
  h.send({ type: 'typing' });
  h.win().emit('blur');
  assert.equal(h.win().focusable, false);
  h.send({ type: 'typing' });
  h.panel.hide();
  assert.equal(h.win().focusable, false);
});

test('each opening of the side panel is counted, so its notice line shows another tip', () => {
  const h = harness({ displays: [laptop], area: () => laptop.workArea, onDock: () => {} });
  h.panel.show('right');
  h.panel.destroy();
  h.panel.show('right');
  h.send({ type: 'ready' });
  assert.equal(JSON.parse(JSON.stringify(h.win().sent))[0].opening, 2);
});

test('on Windows, typing in the pop-out keeps it off the taskbar', () => {
  const h = harness({ displays: [laptop], area: () => laptop.workArea, platform: 'win32' });
  h.panel.show('right');
  assert.equal(h.win().skipTaskbar, true, 'no taskbar button when it opens');
  h.send({ type: 'ready' });
  h.send({ type: 'typing' });
  assert.equal(h.win().focusable, true, 'it takes the keyboard for the field');
  assert.equal(h.win().skipTaskbar, true, 'and still has no taskbar button while typing');
  h.send({ type: 'typing-done' });
  assert.equal(h.win().skipTaskbar, true, 'nor after');
});

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`the transcript yields to the active app window without moving on ${platform}`, () => {
    const h = harness({ platform, displays: [laptop], area: () => laptop.workArea });
    let raises = 0;
    const main = Object.assign(new EventEmitter(), { isDestroyed: () => false, moveTop: () => raises++, getBounds: () => laptop.workArea });
    h.panel.setActiveWindow(main);
    h.panel.show('left');
    const bounds = h.win().getBounds();
    const behind = platform === 'darwin' ? [true, 'normal', -1] : [false];
    assert.deepEqual(h.win().level, behind);
    h.panel.setActiveWindow(null);
    assert.deepEqual(h.win().level, [true, 'floating']);
    h.panel.setActiveWindow(main);
    assert.deepEqual(h.win().level, behind);
    h.panel.hide();
    h.panel.show('left');
    assert.deepEqual(h.win().level, behind);
    assert.equal(raises, platform === 'darwin' ? 0 : 3);
    assert.deepEqual(h.win().getBounds(), bounds);
    assert.equal(h.win().isFocused(), false);
  });

  test(`a floating transcript yields only at an intersection, then floats without a blur on ${platform}`, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness({ platform, displays: [laptop], area: () => laptop.workArea });
    const floating = [true, 'floating'];
    const behind = platform === 'darwin' ? [true, 'normal', -1] : [false];
    let area = { ...laptop.workArea, x: -1440 };
    let raises = 0;
    const main = Object.assign(new EventEmitter(), { isDestroyed: () => false, moveTop: () => raises++, getBounds: () => area });
    h.panel.setActiveWindow(main);
    h.panel.show('left');
    const pop = h.win();
    assert.deepEqual(pop.level, floating, 'app active on another display');
    const bounds = pop.getBounds();
    const flush = () => t.mock.timers.tick(17);
    area.x = bounds.x + bounds.width;
    main.emit('move');
    flush();
    assert.deepEqual(pop.level, floating, 'touching edges');
    area.x--;
    main.emit('move');
    main.emit('resize');
    assert.deepEqual(pop.level, floating, 'events coalesce');
    flush();
    assert.deepEqual(pop.level, behind, 'one pixel overlap');
    main.emit('move');
    flush();
    assert.equal(raises, platform === 'darwin' ? 0 : 1);
    area.x++;
    main.emit('move');
    flush();
    assert.deepEqual(pop.level, floating, 'moved clear while focused');
    area.x += 40;
    pop.setBounds({ ...bounds, width: bounds.width + 41 });
    pop.emit('resize');
    flush();
    assert.deepEqual(pop.level, behind);
    h.send({ type: 'drag', phase: 'start', offsetX: 0, offsetY: 0 });
    h.send({ type: 'drag', phase: 'move', screenX: 0, screenY: 40 });
    pop.emit('move');
    flush();
    assert.deepEqual(pop.level, behind, 'no change while dragging');
    h.send({ type: 'drag', phase: 'end', screenX: 0, screenY: 40 });
    flush();
    assert.deepEqual(pop.level, floating, 'settled on drop');
    area = laptop.workArea;
    main.emit('show');
    flush();
    assert.deepEqual(pop.level, behind);
    h.panel.setActiveWindow(null);
    assert.equal(main.listenerCount('move'), 0);
    assert.deepEqual(pop.level, floating);
  });

  for (const interruption of ['did-start-loading', 'render-process-gone', 'hide']) {
    test(`ordering recovers from a drag without an end after ${interruption} on ${platform}`, t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const h = harness({ platform, displays: [laptop], area: () => laptop.workArea });
      const main = Object.assign(new EventEmitter(), { isDestroyed: () => false, moveTop() {}, getBounds: () => laptop.workArea });
      const behind = platform === 'darwin' ? [true, 'normal', -1] : [false];
      h.panel.show('left');
      const pop = h.win();
      h.send({ type: 'ready' });
      h.send({ type: 'drag', phase: 'start' });
      h.panel.setActiveWindow(main);
      assert.deepEqual(pop.level, [true, 'floating'], 'defer while dragging');
      if (interruption === 'hide') {
        h.panel.hide();
        h.panel.show('left');
      } else {
        pop.webContents.emit(interruption);
        h.send({ type: 'ready' });
      }
      t.mock.timers.tick(17);
      assert.deepEqual(pop.level, behind, 'recovers without a move');
      h.panel.setActiveWindow(null);
      h.panel.setActiveWindow(main);
      assert.deepEqual(pop.level, behind, 'refocus still works');
    });
  }
}
