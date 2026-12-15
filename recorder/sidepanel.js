'use strict';

/*
 * The live transcript's side panel: the transcript popped out of the floating controls into a small window of its
 * own, about 400 wide and as tall as the screen allows, against the left or right edge of the screen the controls
 * are on. Dragged by its header it follows the pointer, and on release it snaps to the nearer edge of the screen it
 * was dropped on (ui/layout.js sidePanel). It keeps clear of the controls' bar and the room their cards and lists open
 * in (avoid; ui/layout.js sidePanelPlace): shorter or lower on its edge, or on the other edge when too little is left,
 * and it is put again whenever the bar moves or settles (replace). Its dock button, or the window closing, puts the
 * transcript back on the controls.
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
const { BrowserWindow, screen, ipcMain } = require('electron');
const windows = require('./windows');
const Layout = require('./ui/layout');

const QUESTION_LIMIT = 4000; // longer than this is not a question typed in the side panel (main.js cuts it to 500)

const LEAVE_MS = 140; // the side panel's fade out when the full bar takes the transcript back (ui/sidepanel.css)

function createSidePanel({ log = () => {}, contentProtected = () => true, platform = process.platform, area = () => screen.getPrimaryDisplay().workArea, avoid = () => ({}), snapshot = () => null, onDock = () => {}, onEdge = () => {}, onPin = () => {}, onUnpin = () => {}, onTipSeen = () => {}, onMenu = () => {}, onCopy = () => false, onStop = () => {}, onAsk = () => {} }) {
  let win = null;
  let ready = false;
  let activeWindow = null;
  let over = false; // Windows: the pointer is on the panel, so the window takes clicks
  let edge = 'right';
  let drag = null; // { offsetX, offsetY } while its header is dragged
  let docking = false; // the window closes because the transcript docks (or Call.md quits), not by itself
  let last = null; // the state the page last got
  let displayId = null; // the display it was last put on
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

  /** Its window on a work area: at its edge, clear of the controls (or at the other edge when it has to be). */
  const where = (a) => Layout.sidePanelPlace({ area: a, edge, ...avoid() }).bounds;

  function make() {
    openings += 1;
    const own = (win = new BrowserWindow({
      ...where(area()),
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false, // moved by its header (the page sends the drag), the same on every system
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false, // a click pins or scrolls without taking the keyboard from the call
      show: false,
      backgroundColor: '#00000000',
      ...(platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: windows.webPreferences({ spellcheck: false, backgroundThrottling: false }),
    }));
    displayId = screen.getDisplayMatching(win.getBounds()).id;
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

  /** At its edge of the screen the controls are on (or the one it was dropped on), clear of the controls. */
  function place(a = area()) {
    if (!win || win.isDestroyed()) return;
    const next = where(a);
    const now = win.getBounds();
    displayId = screen.getDisplayMatching(next).id;
    if (['x', 'y', 'width', 'height'].every((k) => next[k] === now[k])) return;
    win.setBounds(next, platform === 'darwin');
  }

  ipcMain.on('transcript', (event, msg) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ready':
        ready = true;
        send({ type: 'snapshot', snapshot: snapshot(), opening: openings });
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
        const x = Number(msg.screenX);
        const y = Number(msg.screenY);
        if (msg.phase === 'start') drag = { offsetX: Number(msg.offsetX) || 0, offsetY: Number(msg.offsetY) || 0 };
        else if (msg.phase === 'move' && drag && Number.isFinite(x) && Number.isFinite(y)) {
          win.setPosition(Math.round(x - drag.offsetX), Math.round(y - drag.offsetY));
        } else if (msg.phase === 'end' && drag) {
          drag = null;
          // Snaps to the nearer edge of the screen it was dropped on.
          const b = win.getBounds();
          const a = screen.getDisplayMatching(b).workArea;
          edge = Layout.nearestEdge(b, a);
          place(a);
          scheduleOrder();
          onEdge(edge);
          log('info', 'transcript side panel moved', { edge });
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
    /** Shows it at its edge (the one saved), with the transcript so far. */
    show(at) {
      const moved = (at === 'left' || at === 'right') && at !== edge;
      if (moved) edge = at;
      if (!win || win.isDestroyed()) make();
      else if (!win.isVisible()) place(); // coming back: beside the controls again
      else if (moved) place(screen.getDisplayMatching(win.getBounds()).workArea);
      if (!win.isVisible()) {
        win.showInactive();
        behind = null;
        orderPanel();
      }
    },
    /** Out of sight for now (no recording, or the controls hidden); it keeps the transcript. */
    hide() {
      drag = null;
      allowTyping(false);
      if (win && !win.isDestroyed() && win.isVisible()) win.hide();
    },
    /** Closed: the transcript is back on the controls. */
    destroy({ fade = false } = {}) {
      if (!win || win.isDestroyed()) return;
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
    /**
     * The bar moved or settled, or a display was added, removed or changed: put it again, on the display it is on
     * (its work area as it is now), or on the controls' display when its own is gone; clear of the controls.
     */
    replace() {
      if (!win || win.isDestroyed() || !win.isVisible() || drag) return;
      const own = displayId === null ? null : screen.getAllDisplays().find((d) => d.id === displayId);
      place(own ? own.workArea : area());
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
