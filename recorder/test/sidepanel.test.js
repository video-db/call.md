'use strict';

// The transcript's side panel window (sidepanel.js), with Electron stood in for: where it is put, and put again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const L = require('../ui/layout');

function harness({ displays, area, avoid = () => ({}), session = 'x11', clock, ...callbacks }) {
  const platformOf = () => callbacks.platform || 'darwin';
  const listeners = new Map();
  const created = [];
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
      this.focusable = false;
      this.focused = false;
      this.skipTaskbar = options.skipTaskbar === true;
      this.webContents.setWindowOpenHandler = () => {};
      created.push(this);
    }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    setPosition() { assert.fail('reading rounded size back during drag'); }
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
  const electron = { BrowserWindow: Window, screen, systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: !clock }) }, ipcMain: { on: (key, fn) => listeners.set(key, fn) } };
  const context = {
    module: { exports: {} },
    __dirname: path.join(__dirname, '..'),
    process,
    require(id) {
      if (id === 'electron') return electron;
      if (id === './windows') {
        const windows = require('../windows');
        return { ...windows, placedByCompositor: platform => windows.placedByCompositor(platform, { XDG_SESSION_TYPE: session }) };
      }
      if (id === './ui/layout') return L;
      return require(id);
    },
    setTimeout, clearTimeout,
    ...clock,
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
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: laptop.workArea, edge: 'left' }), 'moving the bar away does not move the panel');
  // Hidden, it is left alone; shown again, it is put where the bar allows.
  h.panel.hide();
  controls = controlsAt({ h: 'right', v: 'top' });
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: laptop.workArea, edge: 'left' }));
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
  assert.deepEqual(h.win().getBounds(), { x: 3520, y: 290, width: 420, height: 778 });
  // That display's work area changes (its Dock or taskbar moved): the panel follows it, on that display.
  big.workArea = { x: 3360, y: 0, width: 1920, height: 1000 };
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), { x: 3520, y: 220, width: 420, height: 778 });
  // That display is unplugged: beside the controls again, on their display (not the one nearest), at its edge.
  displays.splice(2, 1);
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: lap.workArea, edge: 'right' }));
  // The laptop's own work area changes: it follows.
  lap.workArea = { x: 0, y: 25, width: 1440, height: 800 };
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), L.sidePanel({ area: lap.workArea, edge: 'right' }));
});

for (const platform of ['win32', 'darwin', 'linux']) {
  test(`dragging on ${platform} keeps the original logical size and remembers a free drop`, () => {
    let saved;
    let controls = {};
    const h = harness({ platform, displays: [laptop], area: () => laptop.workArea, avoid: () => controls, onPlace: p => { saved = p; } });
    h.panel.show('right');
    const win = h.win();
    const start = win.getBounds();
    h.send({ type: 'drag', phase: 'start', offsetX: 180, offsetY: 30 });
    for (let i = 0; i < 80; i++) {
      // At fractional DPI native bounds can read a pixel larger than the last request.
      win.bounds.width++;
      win.bounds.height++;
      h.send({ type: 'drag', phase: 'move', screenX: 640 + i, screenY: 90 });
      assert.deepEqual(win.getBounds(), { ...start, x: 460 + i, y: 60 });
    }
    h.send({ type: 'drag', phase: 'end', screenX: 720, screenY: 90 });
    const dropped = { ...start, x: 540, y: 60 };
    assert.deepEqual(win.getBounds(), dropped);
    assert.deepEqual(saved[0], L.panelPlacement(laptop, dropped));
    h.panel.destroy();
    h.panel.show();
    assert.deepEqual(h.win().getBounds(), dropped);
    controls = { bar: { x: 840, y: 400, width: 238, height: 46 } };
    h.panel.replace();
    const nudged = h.win().getBounds();
    assert.equal(nudged.x + nudged.width + 8, controls.bar.x);
    controls = {};
    h.panel.replace();
    assert.deepEqual(h.win().getBounds(), nudged);
  });
}

for (const [width, height, short] of [[911, 464, 197], [853, 632, 281]]) {
  test(`a bar crossing ${width}×${height} only shortens the panel temporarily, including across a drop and Dock`, () => {
    const workArea = { x: 0, y: 0, width, height };
    const display = { id: 1, bounds: workArea, workArea };
    const centre = { x: (width - 389) / 2, y: (height - 50) / 2, width: 389, height: 50 };
    const corner = { ...centre, x: 12, y: height - 62 };
    let bar = corner;
    let saved;
    const h = harness({ displays: [display], area: () => workArea, avoid: () => ({ bar }), onPlace: p => { saved = p; } });
    const full = L.sidePanel({ area: workArea, edge: 'right' }).height;
    const size = () => h.win().getBounds().height;
    h.panel.show('right');
    assert.equal(size(), full);
    bar = centre;
    h.panel.replace();
    assert.equal(size(), short);
    bar = corner;
    h.panel.replace();
    assert.equal(size(), full, 'the original height returns as soon as there is space');
    bar = centre;
    h.panel.replace();
    h.send({ type: 'drag', phase: 'start', offsetX: 100, offsetY: 22 });
    h.send({ type: 'drag', phase: 'move', screenX: 410, screenY: 33 });
    h.send({ type: 'drag', phase: 'end' });
    assert.equal(size(), short);
    assert.equal(saved[0].height, full);
    h.panel.destroy();
    bar = corner;
    h.panel.show();
    assert.equal(size(), full, 'Dock and reopen use the preferred size');
    const b = h.win().getBounds();
    assert.ok(b.x >= corner.x + corner.width + L.SIDE.clear || b.y + b.height <= corner.y - L.SIDE.clear);
  });
}

test('when even the floor cannot clear the bar, keep the controls above it and ease back when clear', () => {
  const workArea = { x: 0, y: 0, width: 800, height: 420 };
  const display = { id: 1, bounds: workArea, workArea };
  const middle = { x: 206, y: 185, width: 389, height: 50 };
  let bar = middle;
  let raised = 0;
  let now = 0;
  let tick = null;
  const clock = {
    Date: { now: () => now },
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { tick = null; },
  };
  const h = harness({ displays: [display], area: () => workArea, avoid: () => ({ bar }), clock, raiseBar: () => raised++ });
  h.panel.show();
  const size = () => h.win().getBounds().height;
  assert.equal(size(), 196);
  assert.equal(raised, 1);
  bar = null;
  h.panel.replace();
  assert.equal(size(), 196);
  now = 80;
  tick();
  assert.ok(size() > 196 && size() < 400);
  now = 160;
  tick();
  assert.equal(size(), 400);
  assert.equal(tick, null);
  bar = middle;
  h.panel.replace();
  assert.equal(size(), 196);
  bar = null;
  h.panel.replace();
  assert.ok(tick);
  h.panel.hide();
  assert.equal(tick, null);
  h.panel.show();
  assert.equal(size(), 400);
});

test('Wayland delegates placement to the compositor without reading or saving a position', () => {
  const h = harness({
    displays: [laptop], area: () => laptop.workArea, platform: 'linux', session: 'wayland',
    placements: [{ id: 1, x: 0.3, y: 0.2, width: 420, height: 450 }],
    onPlace: () => assert.fail('saved a compositor position'),
  });
  h.panel.show();
  const original = h.win().getBounds();
  assert.equal(original.x, undefined);
  assert.equal(original.y, undefined);
  h.send({ type: 'ready' });
  assert.equal(h.win().sent[0].compositor, true);
  for (const phase of ['start', 'move', 'end']) h.send({ type: 'drag', phase, screenX: 200, screenY: 150 });
  h.panel.replace();
  assert.deepEqual(h.win().getBounds(), original);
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

test('losing capture over the transcript settles ordering and allows Settings to regain focus', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ platform: 'win32', displays: [laptop], area: () => laptop.workArea });
  const main = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, moveTop() {}, getBounds: () => laptop.workArea,
  });
  h.panel.show('left');
  h.send({ type: 'drag', phase: 'start', offsetX: 100, offsetY: 20 });
  h.send({ type: 'drag', phase: 'move', screenX: 420, screenY: 70 });
  const dropped = h.win().getBounds();
  h.panel.setActiveWindow(main);
  assert.deepEqual(h.win().level, [true, 'floating']);
  h.send({ type: 'drag', phase: 'end' }); // Capture loss has no final screen coordinates.
  t.mock.timers.tick(17);
  assert.deepEqual(h.win().level, [false]);
  h.panel.setActiveWindow(null);
  assert.deepEqual(h.win().level, [true, 'floating']);
  h.panel.setActiveWindow(main);
  assert.deepEqual(h.win().level, [false]);
  assert.deepEqual(h.win().getBounds(), dropped);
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
