'use strict';

const path = require('path');
const { BrowserWindow, screen, ipcMain } = require('electron');
const windows = require('./windows');

const QUESTION_LIMIT = 4000;

function minimum(a) {
  return { minWidth: Math.min(400, a.width), minHeight: Math.min(440, a.height) };
}

function fits(b, a) {
  return b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height;
}

// Preserve a saved origin unless growing the old window would cross an edge.
function fit(b, a, compositor) {
  const { minWidth, minHeight } = minimum(a);
  const width = Math.min(a.width, Math.max(minWidth, b.width));
  const height = Math.min(a.height, Math.max(minHeight, b.height));
  if (compositor) return { width, height };
  const x = Math.max(a.x, Math.min(b.x, a.x + a.width - width));
  const y = Math.max(a.y, Math.min(b.y, a.y + a.height - height));
  return { x, y, width, height };
}

function createSidePanel({
  contentProtected = () => true, background = () => '#18191b', platform = process.platform,
  area = () => screen.getPrimaryDisplay().workArea, frame = null, onPlace = () => {},
  snapshot = () => null, onDock = () => {}, onPin = () => {}, onUnpin = () => {},
  onTipSeen = () => {}, onRaised = () => {}, onMenu = () => {}, onCopy = () => false, onStop = () => {}, onAsk = () => {},
}) {
  const compositor = windows.placedByCompositor(platform);
  let win = null;
  let last = null;
  let ready = false;
  let openings = 0;
  let saveTimer;
  let lastContent;
  let placement;
  let limits;

  function normalFrame(own) {
    const bounds = own.getNormalBounds();
    if (platform !== 'win32') return bounds;
    // Keep the normal origin. Windows can inset the content origin by a DIP.
    if (!own.isMinimized() && !own.isMaximized() && !own.isFullScreen()) {
      const { width, height } = own.getContentBounds();
      lastContent = { width, height };
    }
    return { ...bounds, ...lastContent };
  }

  function placeWindowsPanel(own, bounds, work, saved) {
    lastContent = { width: bounds.width, height: bounds.height };
    own.setBounds(bounds);
    // Windows rounds even the client size in either direction at fractional
    // scales. Check the adjacent DIP request before showing a restored frame.
    if (saved) {
      const measured = normalFrame(own);
      const adjacent = (key, min, max) => {
        const value = bounds[key] + Math.sign(bounds[key] - measured[key]);
        return value >= min && value <= max ? value : bounds[key];
      };
      const width = adjacent('width', limits.minWidth, work.x + work.width - bounds.x);
      const height = adjacent('height', limits.minHeight, work.y + work.height - bounds.y);
      if (width !== bounds.width || height !== bounds.height) {
        own.setBounds({ ...bounds, width, height });
        const actual = normalFrame(own);
        // Some sizes fall between two possible client sizes. Keep the original
        // request on each axis where the adjustment didn't improve the fit.
        const closer = key => Math.abs(actual[key] - bounds[key]) < Math.abs(measured[key] - bounds[key]);
        const bestWidth = closer('width') ? width : bounds.width;
        const bestHeight = closer('height') ? height : bounds.height;
        if (bestWidth !== width || bestHeight !== height) own.setBounds({ ...bounds, width: bestWidth, height: bestHeight });
      }
    }
    placement = { requested: bounds, actual: normalFrame(own), frame };
  }

  function restore() {
    // Check the old frame against its own display before applying the new minimum.
    if (frame && !compositor) {
      const work = screen.getAllDisplays().find(d => d.id === frame.id)?.workArea;
      if (work && fits(frame, work)) return { bounds: fit(frame, work, false), work, saved: true };
    }
    const work = area();
    const width = Math.min(460, work.width);
    const initial = { x: work.x + work.width - width, y: work.y, width, height: work.height };
    return { bounds: fit(compositor && frame ? frame : initial, work, compositor), work };
  }

  function updateMinimum(own, work) {
    const { minWidth, minHeight } = minimum(work);
    if (minWidth !== limits.minWidth || minHeight !== limits.minHeight) {
      limits = { minWidth, minHeight };
      own.setMinimumSize(minWidth, minHeight);
    }
  }

  function remember(own) {
    if (own !== win || own.isDestroyed()) return;
    const bounds = normalFrame(own);
    // A move must not turn an unrepresentable size into a new preference.
    // Compare exactly, so even a one-DIP manual resize still counts.
    if (placement) {
      const keys = ['x', 'y', 'width', 'height'];
      if (frame === placement.frame && keys.every(k => bounds[k] === placement.actual[k])) return;
      for (const k of keys) {
        if (bounds[k] === placement.actual[k]) bounds[k] = placement.requested[k];
      }
    }
    const { width, height } = bounds;
    const display = compositor ? null : screen.getDisplayMatching(bounds);
    const work = display ? display.workArea : area();
    if (display && !fits(bounds, work)) return;
    const { minWidth, minHeight } = minimum(work);
    if (width < minWidth || height < minHeight) return;
    const next = display ? { ...bounds, id: display.id } : { width, height };
    // Wayland writes only size. A previous X11 position may still be present on disk.
    const matches = saved => saved && Object.keys(next).every(k => saved[k] === next[k]);
    if (matches(frame)) return;
    // A failed settings write returns the previous settings. Keep the flush retryable.
    if (matches(onPlace(next)?.transcript?.frame)) frame = next;
  }

  function make(popOutAt) {
    ready = false;
    openings += 1;
    const { bounds, work, saved } = restore();
    limits = minimum(work);
    // Only an explicit X11 pop-out needs the one-time restack. Without
    // the system helper, retain the ordinary inactive window from the start.
    const reveal = platform === 'linux' && !compositor && popOutAt !== undefined
      && require('node:fs').existsSync('/usr/bin/python3');
    const own = (win = new BrowserWindow({
      // Above Calls, Settings and other apps while a call is recorded or paused, like the controls, and unlike them
      // focusable (Search and Ask take typing). A native panel on macOS, so a click or typing in it does not make
      // Call.md the active app; no taskbar button on Windows, as it belongs to the controls.
      alwaysOnTop: true,
      ...(platform === 'win32' && { skipTaskbar: true }),
      ...(platform === 'darwin' && { type: 'panel' }),
      ...(reveal && { type: 'utility' }),
      ...bounds, ...limits, resizable: true, frame: false, show: false,
      title: 'Call.md transcript', backgroundColor: background(), acceptFirstMouse: true,
      webPreferences: windows.webPreferences({ spellcheck: false }),
    }));
    own.setMenuBarVisibility(false);
    windows.floatOnTop(own, platform, 0); // under the controls (1) and the call cards (2)
    own.setContentProtection(contentProtected());
    // A click on it raises it over the controls; they go back over it, still without taking focus.
    own.on('focus', () => { if (own === win) onRaised(); });
    windows.lockNavigation(own);
    if (platform === 'win32') placeWindowsPanel(own, bounds, work, saved);
    function scheduleSave() {
      if (own !== win || (!own.isVisible() && !own.isMinimized())) return;
      // A minimise can beat the debounce. Capture the normal content size now.
      if (platform === 'win32') normalFrame(own);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => remember(own), 200);
    }
    own.on('move', () => {
      if (own === win && !compositor && !own.isDestroyed()) {
        updateMinimum(own, screen.getDisplayMatching(own.getNormalBounds()).workArea);
      }
      scheduleSave();
    });
    own.on('resize', scheduleSave);
    own.on('close', () => remember(own));
    own.webContents.on('did-start-loading', () => { if (win === own) ready = false; });
    own.webContents.on('render-process-gone', () => {
      if (win !== own) return;
      ready = false;
      setTimeout(() => win === own && !own.isDestroyed() && own.webContents.reload(), 500);
    });
    own.on('closed', () => {
      if (win !== own) return; // A late close must not clear its replacement.
      clearTimeout(saveTimer);
      win = null;
      ready = false;
      onDock('closed');
    });
    if (reveal) {
      const cancel = () => { popOutAt = null; };
      const events = ['hide', 'minimize', 'focus', 'blur'];
      for (const event of events) own.once(event, cancel);
      // Electron cannot change a utility back to a normal window. If
      // first paint or the optional helper fails, replace only this opening.
      const fallback = () => {
        if (win !== own || own.isDestroyed()) return;
        const visible = own.isVisible();
        const minimized = own.isMinimized();
        const bounds = own.getNormalBounds();
        retire();
        if (!visible && !minimized) return;
        make();
        win.setBounds(bounds);
        if (minimized) win.minimize();
        else {
          win.showInactive();
          backOver(win); // the replacement is a new window, on top of the controls until they are raised again
        }
      };
      // The helper restacks the transcript to the top after it was shown, so the controls and cards go back over it
      // then too. Never for a window that was stopped, hidden or replaced meanwhile.
      const restacked = () => backOver(own);
      const firstPaint = setTimeout(fallback, 5000);
      own.once('closed', () => clearTimeout(firstPaint));
      own.once('ready-to-show', () => {
        clearTimeout(firstPaint);
        for (const event of events) own.removeListener(event, cancel);
        if (win !== own || own.isDestroyed()) return;
        // Even a cancelled request needs its ordinary window type back.
        require('./lib/x11-transcript').revealTranscript(own, popOutAt, fallback, undefined, restacked);
      });
    }
    own.loadFile(path.join(__dirname, 'ui', 'sidepanel.html'));
  }

  /** The controls and call cards over the transcript again (without focus), if this window is still the shown one. */
  function backOver(own) {
    if (own === win && !own.isDestroyed() && own.isVisible()) onRaised();
  }

  function retire() {
    if (!win || win.isDestroyed()) return;
    const own = win;
    remember(own);
    clearTimeout(saveTimer);
    win = null;
    ready = false;
    own.destroy();
  }

  function send(msg) {
    if (win && !win.isDestroyed() && ready) win.webContents.send('transcript', msg);
  }

  ipcMain.on('transcript', (event, msg) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ready':
        ready = true;
        send({ type: 'snapshot', snapshot: snapshot(), opening: openings });
        if (last) send({ type: 'state', state: last });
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
    }
  });

  return {
    show(popOutAt) {
      if (!win || win.isDestroyed()) make(popOutAt);
      // State updates must never restore a minimised window or raise it over the call.
      if (win.isVisible() || win.isMinimized()) return;
      if (compositor) win.show(); // Wayland decides focus. showInactive is unsupported.
      else win.showInactive();
      onRaised(); // a window shown last is on top of the controls where they overlap
    },
    hide() {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) return this.destroy();
      remember(win);
      win.hide();
    },
    destroy: retire,
    displayChanged() {
      if (!win || win.isDestroyed()) return;
      const bounds = normalFrame(win);
      const work = compositor ? area() : screen.getDisplayMatching(bounds).workArea;
      const next = fit(bounds, work, compositor);
      updateMinimum(win, work);
      if (Object.keys(next).every(k => bounds[k] === next[k])) return;
      if (compositor) win.setSize(next.width, next.height);
      else if (platform === 'win32') placeWindowsPanel(win, next, work, false);
      else win.setBounds(next);
    },
    send,
    state(next) {
      last = next;
      send({ type: 'state', state: next });
    },
    setBackground() {
      if (win && !win.isDestroyed()) win.setBackgroundColor(background());
    },
    applyContentProtection() {
      if (win && !win.isDestroyed()) win.setContentProtection(contentProtected());
    },
  };
}

module.exports = { createSidePanel };
