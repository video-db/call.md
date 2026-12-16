'use strict';

/*
 * The live transcript's side panel: the transcript popped out of the floating controls into a small window of its
 * own. It opens at an edge clear of the controls, then remembers where its header was dragged on each display.
 * The dock button, or closing the window, puts the transcript back on the controls.
 *
 * As the controls: it never takes the keyboard from the call, floats over other windows on every desktop and over
 * full-screen apps, and is left out of screen shares unless Settings says otherwise. Its page (ui/sidepanel.html)
 * draws what main.js sends: the transcript so far, then each line, pin and state as they come.
 *
 * Its search and Ask fields take the keyboard only once one is clicked ('typing'), and give it back when left
 * ('typing-done'), as the controls' fields do. Copy, Stop and Ask are done in main.js (onCopy, onStop, onAsk): Copy
 * from main.js's own copy of the transcript, Ask with the question checked and cut to length there.
 */

const path = require('path');
const { BrowserWindow, screen, ipcMain, systemPreferences } = require('electron');
const windows = require('./windows');
const Layout = require('./ui/layout');

const QUESTION_LIMIT = 4000; // longer than this is not a question typed in the side panel (main.js cuts it to 500)

const LEAVE_MS = 140; // the side panel's fade out when the full bar takes the transcript back (ui/sidepanel.css)

function createSidePanel({ log = () => {}, contentProtected = () => true, platform = process.platform, area = () => screen.getPrimaryDisplay().workArea, avoid = () => ({}), snapshot = () => null, onDock = () => {}, placements = [], raiseBar = () => {}, onPlace = () => {}, onPin = () => {}, onUnpin = () => {}, onTipSeen = () => {}, onMenu = () => {}, onCopy = () => false, onStop = () => {}, onAsk = () => {} }) {
  let win = null;
  let ready = false;
  let activeWindow = null;
  let over = false; // Windows: the pointer is on the panel, so the window takes clicks
  let edge = 'right';
  let drag = null; // pointer offset and logical size for this drag
  let docking = false; // the window closes because the transcript docks (or Call.md quits), not by itself
  let last = null; // the state the page last got
  let typing = false; // a field on it has the keyboard
  let openings = 0; // how often it opened in this run: its notice line shows a different tip each time

  let orderTimer = null;
  let behind = null;
  // Keep the transcript floating beside the active window, including on another display.
  function orderPanel() {
    clearTimeout(orderTimer);
    orderTimer = null;
    if (!win || win.isDestroyed() || !win.isVisible() || (drag && activeWindow)) return;
    const app = activeWindow && !activeWindow.isDestroyed() && activeWindow.getBounds();
    const panel = win.getBounds();
    const overlap = Boolean(app && app.x < panel.x + panel.width && panel.x < app.x + app.width &&
      app.y < panel.y + panel.height && panel.y < app.y + app.height);
    if (behind === overlap) return;
    behind = overlap;
    if (!overlap) {
      win.setAlwaysOnTop(true, 'floating');
    } else if (platform === 'darwin') {
      // A newly shown macOS panel still covers the active window at the same level.
      win.setAlwaysOnTop(true, 'normal', -1);
    } else {
      win.setAlwaysOnTop(false);
      activeWindow.moveTop();
    }
  }

  // Wait for a quiet frame so native moves and resizes settle before changing levels.
  function scheduleOrder() {
    if (!activeWindow || drag) return;
    clearTimeout(orderTimer);
    orderTimer = setTimeout(orderPanel, 16);
  }

  /** Takes the keyboard for a field that was clicked, or gives it back to the app in front. */
  function allowTyping(on) {
    if (!win || win.isDestroyed() || on === typing) return;
    typing = on;
    try {
      win.setFocusable(on);
      // On Windows, Electron's setFocusable also turns the taskbar button back on: keep it off while typing.
      if (platform === 'win32') win.setSkipTaskbar(true);
      if (on) win.focus();
      else if (win.isFocused()) win.blur();
    } catch (error) {
      log('warn', 'could not change whether the transcript side panel takes the keyboard', { error: String(error) });
    }
  }

  const compositor = windows.placedByCompositor(platform);
  let placed = null;

  function remember(display, bounds, preferred) {
    placed = { display: { id: display.id, workArea: { ...display.workArea } }, bounds, preferred };
  }

  function restore() {
    const fallback = screen.getDisplayMatching(area());
    if (compositor) {
      const { width, height } = Layout.sidePanel({ area: fallback.workArea, edge });
      return { width, height };
    }
    const next = Layout.restorePanel(screen.getAllDisplays(), fallback, placements, edge, avoid());
    remember(next.display, next.bounds, next.preferred);
    return placed.bounds;
  }

  function movePanel(x, y) {
    const display = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) });
    const bounds = Layout.fitPanel(display.workArea, {
      ...drag.size, x: x - drag.offsetX, y: y - drag.offsetY,
    }, avoid().bar);
    applyBounds(display, bounds, drag.size);
  }

  // Very short work areas may have no clear space even at the compact floor. Stop on the bar stays above it.
  function keepBarAbove() {
    const b = placed.bounds;
    if (b.height > Layout.SIDE.floor) return;
    const bar = avoid().bar;
    if (bar && b.x < bar.x + bar.width && b.x + b.width > bar.x && b.y < bar.y + bar.height && b.y + b.height > bar.y) raiseBar();
  }

  let growth = null;
  function cancelGrowth() {
    if (growth) clearInterval(growth.timer);
    growth = null;
  }

  function applyBounds(display, bounds, preferred) {
    const previous = growth?.frame || placed.bounds;
    const same = ['x', 'y', 'width', 'height'].every(k => placed.bounds[k] === bounds[k]);
    remember(display, bounds, preferred);
    if (same) return keepBarAbove();
    cancelGrowth();
    // setPosition reuses a rounded native size. Always supply dimensions, including during a drag.
    if (!drag && bounds.height > previous.height && !systemPreferences.getAnimationSettings().prefersReducedMotion) {
      // Grow inside the final clear rectangle. Move out of the bar's way immediately.
      const started = Date.now();
      const y = Math.max(bounds.y, Math.min(previous.y, bounds.y + bounds.height - previous.height));
      const tick = () => {
        const t = Math.min(1, (Date.now() - started) / 160);
        const remaining = (1 - t) ** 3;
        growth.frame = { ...bounds, y: bounds.y + Math.round((y - bounds.y) * remaining),
          height: bounds.height - Math.round((bounds.height - previous.height) * remaining) };
        win.setBounds(growth.frame);
        if (t === 1) cancelGrowth();
      };
      growth = { timer: setInterval(tick, 16) };
      tick();
    } else win.setBounds(bounds);
    keepBarAbove();
  }

  function make() {
    openings += 1;
    const own = (win = new BrowserWindow({
      ...restore(),
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: compositor,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false, // a click pins or scrolls without taking the keyboard from the call
      show: false,
      backgroundColor: '#00000000',
      ...(platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: windows.floatingPreferences(platform),
    }));
    // The Windows constructor can add a few pixels at fractional DPI. Start at the same size as every move.
    if (platform === 'win32') win.setBounds(placed.bounds);
    windows.floatOnTop(win, platform);
    win.setContentProtection(contentProtected());
    // Windows: as the call card, it lets clicks through and takes them while the pointer is on it
    // (sidepanel.js 'hit'): a window that just takes clicks stopped taking them after a Remote Desktop reconnect.
    if (platform === 'win32') win.setIgnoreMouseEvents(true, { forward: true });
    windows.lockNavigation(win);
    // The old page cannot finish a header drag once it has been replaced.
    function resetPage() {
      if (win !== own) return;
      ready = false;
      drag = null;
      scheduleOrder();
    }
    win.webContents.on('render-process-gone', () => {
      resetPage();
      setTimeout(() => win === own && !own.isDestroyed() && own.webContents.reload(), 500);
    });
    win.webContents.on('did-start-loading', resetPage);
    win.loadFile(path.join(__dirname, 'ui', 'sidepanel.html'));
    // Clicked away from: the keyboard is back with the app in front, and the side panel no longer takes it.
    win.on('blur', () => allowTyping(false));
    win.on('hide', () => { if (win === own) drag = null; });
    for (const event of ['move', 'resize', 'show']) win.on(event, scheduleOrder);
    win.on('closed', () => {
      if (win !== own) return; // a window that faded out after docking: the panel may have a new one already
      cancelGrowth();
      const byItself = !docking;
      win = null;
      ready = false;
      over = false;
      typing = false;
      drag = null;
      docking = false;
      // Closed some other way than its dock button: the transcript goes back on the controls all the same.
      if (byItself) onDock('closed');
    });
  }

  function send(msg) {
    if (win && !win.isDestroyed() && ready) win.webContents.send('transcript', msg);
  }

  ipcMain.on('transcript', (event, msg) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ready':
        ready = true;
        send({ type: 'snapshot', snapshot: snapshot(), opening: openings, compositor });
        if (last) send({ type: 'state', state: last });
        break;
      case 'hit':
        over = msg.over === true;
        if (platform === 'win32') win.setIgnoreMouseEvents(!over, { forward: true });
        break;
      case 'pin':
        if (Number.isInteger(msg.uid)) onPin(msg.uid);
        break;
      case 'unpin':
        if (Number.isInteger(msg.uid)) onUnpin(msg.uid);
        break;
      case 'tip-seen':
        if (Number.isInteger(msg.id)) onTipSeen(msg.id);
        break;
      case 'dock':
        onDock('button');
        break;
      case 'typing':
        // Its search or Ask field was clicked: the side panel takes the keyboard, then the field gets it.
        allowTyping(true);
        send({ type: 'typing-ready' });
        break;
      case 'typing-done':
        allowTyping(false);
        break;
      case 'copy':
        send({ type: 'copied', ok: onCopy() === true });
        break;
      case 'stop':
        onStop();
        break;
      case 'ask':
        if (typeof msg.question === 'string' && msg.question.trim() && msg.question.length <= QUESTION_LIMIT) onAsk(msg.question);
        break;
      case 'menu':
        onMenu(win);
        break;
      case 'drag': {
        if (compositor) break;
        if (msg.phase === 'start') {
          // Capture the requested logical size once. Never feed native pixel rounding back into the drag.
          if (growth) {
            cancelGrowth();
            win.setBounds(placed.bounds);
          }
          const { width, height } = placed.preferred;
          drag = { offsetX: Number(msg.offsetX) || 0, offsetY: Number(msg.offsetY) || 0, size: { width, height } };
        } else if (drag && msg.phase === 'move' && Number.isFinite(msg.screenX) && Number.isFinite(msg.screenY)) {
          movePanel(msg.screenX, msg.screenY);
        } else if (drag && msg.phase === 'end') {
          if (Number.isFinite(msg.screenX) && Number.isFinite(msg.screenY)) movePanel(msg.screenX, msg.screenY);
          drag = null;
          const saved = Layout.panelPlacement(placed.display, { ...placed.bounds, ...placed.preferred });
          placements = [saved, ...placements.filter(p => p.id !== saved.id)].slice(0, 16);
          onPlace(placements);
          scheduleOrder();
        }
        break;
      }
      default:
        break;
    }
  });

  return {
    setActiveWindow(next) {
      if (activeWindow === next) return;
      for (const event of ['move', 'resize', 'show']) {
        activeWindow?.removeListener(event, scheduleOrder);
        next?.on(event, scheduleOrder);
      }
      activeWindow = next;
      orderPanel();
    },
    /** Show the last placement, or the original edge for a panel that has never moved. */
    show(at) {
      if (at === 'left' || at === 'right') edge = at;
      if (!win || win.isDestroyed()) make();
      else if (!win.isVisible() && !compositor) win.setBounds(restore());
      if (!win.isVisible()) {
        win.showInactive();
        behind = null;
        orderPanel();
        if (!compositor) keepBarAbove();
      }
    },
    /** Out of sight for now (no recording, or the controls hidden); it keeps the transcript. */
    hide() {
      cancelGrowth();
      drag = null;
      allowTyping(false);
      if (win && !win.isDestroyed() && win.isVisible()) win.hide();
    },
    /** Closed: the transcript is back on the controls. */
    destroy({ fade = false } = {}) {
      if (!win || win.isDestroyed()) return;
      cancelGrowth();
      docking = true;
      if (!fade || !ready || !win.isVisible()) return win.destroy();
      // Fades as the transcript comes back above the bar (the bar's FADE_MS), then goes; a new pop makes a new window.
      const old = win;
      win = null;
      ready = over = typing = false;
      drag = null;
      docking = false;
      old.webContents.send('transcript', { type: 'leave' });
      setTimeout(() => !old.isDestroyed() && old.destroy(), LEAVE_MS);
    },
    // A bar move only displaces an overlapping panel. Restore fractions when the work area changes.
    replace() {
      if (compositor || !win || win.isDestroyed() || !win.isVisible()) return;
      const displays = screen.getAllDisplays();
      const own = displays.find(d => d.id === placed.display.id);
      if (!own || ['x', 'y', 'width', 'height'].some(k => own.workArea[k] !== placed.display.workArea[k])) {
        const next = Layout.restorePanel(displays, screen.getDisplayMatching(area()), placements, edge, avoid());
        applyBounds(next.display, next.bounds, next.preferred);
      } else {
        const wanted = { ...placed.bounds, ...placed.preferred };
        applyBounds(own, Layout.fitPanel(own.workArea, wanted, avoid().bar), placed.preferred);
      }
    },
    visible: () => Boolean(win && !win.isDestroyed() && win.isVisible()),
    send,
    state(next) {
      last = next;
      send({ type: 'state', state: next });
    },
    applyContentProtection() {
      if (win && !win.isDestroyed()) win.setContentProtection(contentProtected());
    },
    /** Windows: its window while it forwards the pointer (main.js rearmClickThrough re-arms it), else null. */
    forwardingWindow() {
      return platform === 'win32' && win && !win.isDestroyed() && !over ? win : null;
    },
    bounds: () => (win && !win.isDestroyed() ? win.getBounds() : null),
  };
}

module.exports = { createSidePanel };
