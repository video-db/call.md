'use strict';

const path = require('path');
const { BrowserWindow, screen, ipcMain } = require('electron');
const windows = require('./windows');

const QUESTION_LIMIT = 4000;
const minWidth = 360;
const minHeight = 320;

function fits(b, a) {
  return b.width >= minWidth && b.height >= minHeight && b.x >= a.x && b.y >= a.y
    && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height;
}

function createSidePanel({
  contentProtected = () => true, background = () => '#18191b', platform = process.platform,
  area = () => screen.getPrimaryDisplay().workArea, frame = null, onPlace = () => {},
  snapshot = () => null, onDock = () => {}, onPin = () => {}, onUnpin = () => {},
  onTipSeen = () => {}, onMenu = () => {}, onCopy = () => false, onStop = () => {}, onAsk = () => {},
}) {
  const compositor = windows.placedByCompositor(platform);
  let win = null;
  let last = null;
  let ready = false;
  let openings = 0;
  let saveTimer;
  let lastContent;

  function normalFrame(own) {
    const bounds = own.getNormalBounds();
    if (platform !== 'win32') return bounds;
    // At fractional scaling the outer rectangle can round out by a DIP.
    // Keep its origin, but never feed that rounding back into the viewport.
    if (!own.isMinimized() && !own.isMaximized() && !own.isFullScreen()) {
      const { width, height } = own.getContentBounds();
      lastContent = { width, height };
    }
    return { ...bounds, ...lastContent };
  }

  function restore() {
    const a = area();
    const width = Math.min(460, a.width);
    if (compositor) {
      if (frame && frame.width <= a.width && frame.height <= a.height) return { width: frame.width, height: frame.height };
      return { width, height: a.height };
    }
    if (frame) {
      const display = screen.getAllDisplays().find(d => d.id === frame.id);
      if (display && fits(frame, display.workArea)) {
        const { x, y, width, height } = frame;
        return { x, y, width, height };
      }
    }
    return { x: a.x + a.width - width, y: a.y, width, height: a.height };
  }

  function remember(own) {
    if (own !== win || own.isDestroyed()) return;
    const bounds = normalFrame(own);
    const { width, height } = bounds;
    if (width < minWidth || height < minHeight) return;
    let next = { width, height };
    if (!compositor) {
      const display = screen.getDisplayMatching(bounds);
      if (!fits(bounds, display.workArea)) return;
      next = { ...bounds, id: display.id };
    }
    // Wayland writes only size. A previous X11 position may still be present on disk.
    const matches = saved => saved && Object.keys(next).every(k => saved[k] === next[k]);
    if (matches(frame)) return;
    // A failed settings write returns the previous settings. Keep the flush retryable.
    if (matches(onPlace(next)?.transcript?.frame)) frame = next;
  }

  function make(popOutAt) {
    ready = false;
    openings += 1;
    const bounds = restore();
    // Only an explicit X11 pop-out needs the one-time restack. Without
    // the system helper, retain the ordinary inactive window from the start.
    const reveal = platform === 'linux' && !compositor && popOutAt !== undefined
      && require('node:fs').existsSync('/usr/bin/python3');
    const own = (win = new BrowserWindow({
      ...(reveal && { type: 'utility' }),
      ...bounds, minWidth, minHeight, resizable: true, frame: false, show: false,
      title: 'Call.md transcript', backgroundColor: background(), acceptFirstMouse: true,
      webPreferences: windows.webPreferences({ spellcheck: false }),
    }));
    own.setMenuBarVisibility(false);
    own.setContentProtection(contentProtected());
    windows.lockNavigation(own);
    if (platform === 'win32') {
      lastContent = null;
      own.setBounds(bounds);
      normalFrame(own);
    }
    function scheduleSave() {
      if (own !== win || (!own.isVisible() && !own.isMinimized())) return;
      // A minimise can beat the debounce. Capture the normal content size now.
      if (platform === 'win32') normalFrame(own);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => remember(own), 200);
    }
    own.on('move', scheduleSave);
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
        else win.showInactive();
      };
      const firstPaint = setTimeout(fallback, 5000);
      own.once('closed', () => clearTimeout(firstPaint));
      own.once('ready-to-show', () => {
        clearTimeout(firstPaint);
        for (const event of events) own.removeListener(event, cancel);
        if (win !== own || own.isDestroyed()) return;
        // Even a cancelled request needs its ordinary window type back.
        require('./lib/x11-transcript').revealTranscript(own, popOutAt, fallback);
      });
    }
    own.loadFile(path.join(__dirname, 'ui', 'sidepanel.html'));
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
    },
    hide() {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) return this.destroy();
      remember(win);
      win.hide();
    },
    destroy: retire,
    displayChanged() {
      if (compositor || !win || win.isDestroyed()) return;
      const bounds = normalFrame(win);
      if (!screen.getAllDisplays().some(d => fits(bounds, d.workArea))) win.setBounds(restore());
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
