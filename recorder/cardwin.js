'use strict';

/*
 * The call card's window: a small window of its own at the top right
 * of the screen the pointer is on, under the menu bar (the taskbar's corner on Windows), apart from the
 * floating controls. It never takes the keyboard from the call, shows over full-screen apps, and is kept out
 * of screen shares as the controls are. It only shows the cards main.js gives it (lib/callcard.js).
 */

const path = require('path');
const fs = require('fs');
const { BrowserWindow, screen, ipcMain, Menu } = require('electron');
const windows = require('./windows');

// Room round the card in its window (card.html #stack): 10 above (the ✕, and a shadow that falls downward), 12 on the
// right (the card's distance from the screen's edge), 24 on the left and below for the shadow. The window never
// reaches past the work area, so it never covers the menu bar.
const PAD = { top: 10, right: 12, bottom: 24, left: 24 };
const WIDTH = 344 + PAD.left + PAD.right;

function createCardWindow({ log = () => {}, onAction, onMenu, onExpired, contentProtected = () => true, platform = process.platform }) {
  let win = null;
  let ready = false;
  let region = null;
  let revision = 0;
  let rejected = false;
  let cards = [];
  let height = 0;
  let icon = '';
  try {
    icon = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'ui', 'callmd-icon.png')).toString('base64')}`;
  } catch {
    icon = '';
  }

  function where(h) {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const x = Math.round(area.x + area.width - WIDTH);
    const y = platform === 'win32' ? Math.round(area.y + area.height - h) : Math.round(area.y);
    return { x, y, width: WIDTH, height: Math.max(1, Math.round(h)) };
  }

  function make() {
    win = new BrowserWindow({
      ...where(120),
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false, // a click acts without taking the keyboard from the call
      show: false,
      backgroundColor: '#00000000',
      ...(platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: windows.floatingPreferences(platform),
    });
    // On top, on every desktop, and not among the windows in Mission Control, as the floating controls.
    windows.floatOnTop(win, platform, 2); // over the controls (1) and the pop-out transcript (0)
    win.setContentProtection(contentProtected());
    // Keep Windows' native hit testing. Toggling mouse forwarding on entry can swallow the leave.
    if (platform === 'win32') {
      const own = win;
      const gate = windows.regionGate(win);
      region = gate;
      win.once('ready-to-show', () => {
        gate.paintAt = Date.now();
        gate.showIfReady();
      });
      function resetPage() {
        if (win !== own) return;
        ready = false;
        gate.reset();
        rejected = false;
        gate.pending = cards.length > 0;
        if (win.isVisible()) win.hide();
      }
      win.webContents.on('did-start-loading', resetPage);
      win.webContents.on('render-process-gone', resetPage);
      for (const event of ['show', 'move', 'resize']) win.on(event, refreshHover);
    }
    windows.lockNavigation(win); // as every Call.md window: no navigating away, no new windows
    win.loadFile(path.join(__dirname, 'ui', 'card.html'));
    win.on('closed', () => {
      win = null;
      region = null;
      ready = false;
    });
  }

  function applyShape(attempt = 0) {
    if (!region || !cards.length || !win || win.isDestroyed()) return;
    if (!region.desired && !attempt) return;
    region.cancelRetry();
    // Reclip at each attempt. The stack can resize while a retry is waiting,
    // and a DPI change needs a fresh install even at identical DIP bounds.
    const parts = region.desired?.parts;
    const rects = windows.widgetRects(parts, win.getContentBounds(), platform);
    region.desired = { parts, rects };
    // An empty frame can invalidate a target, but cannot renew a failed budget.
    if (!rects.length && !attempt) return;
    rejected = !region.install(region.desired);
    if (!rejected) {
      region.showIfReady();
      return;
    }
    if (!attempt) log('warn', 'could not apply Windows call card region');
    if (attempt === 1 && win.isVisible()) {
      region.pending = true;
      win.hide();
    }
    region.retry(attempt, applyShape);
  }

  // A card can move under or away from a stationary pointer without a mouse event.
  function refreshHover() {
    if (platform !== 'win32' || !ready || !cards.length || !win || win.isDestroyed() || !win.isVisible()) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getContentBounds();
    win.webContents.send('card', { type: 'pointer', x: cursor.x - bounds.x, y: cursor.y - bounds.y });
  }

  function push() {
    if (!win || win.isDestroyed() || !ready) return;
    win.webContents.send('card', { type: 'cards', cards, icon, revision: ++revision });
    refreshHover();
  }

  ipcMain.on('card', (event, msg) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !msg || typeof msg !== 'object') return;
    const id = typeof msg.card === 'string' ? msg.card : null;
    const card = id ? cards.find((c) => c.id === id) : null;
    if (msg.type === 'ready') {
      if (region && (ready || event.senderFrame === null || event.senderFrame?.detached ||
          event.senderFrame?.frameToken !== win.webContents.mainFrame?.frameToken)) return;
      ready = true;
      push();
    } else if (region && (msg.type === 'size' || msg.type === 'shape') &&
        (!ready || !cards.length || msg.revision !== revision)) {
      return; // A previous stack or document can still have reports in flight.
    } else if (msg.type === 'size') {
      const h = Math.max(0, Math.min(600, Math.round(Number(msg.height) || 0)));
      if (h !== height) {
        height = h;
        // The next shape describes the resized stack. Never show its previous layout.
        if (region) region.desired = null;
        if (cards.length) win.setBounds(where(height));
      }
      refreshHover(); // The cards under a still pointer can change even at the same height.
    } else if (region && msg.type === 'shape') {
      // During a failure the slide can still send a report every frame. Update
      // the retry's target without delaying it or starting another retry budget.
      region.desired = Array.isArray(msg.parts) && msg.parts.length ? { parts: msg.parts } : null;
      if (region.desired && !rejected) applyShape();
    } else if (msg.type === 'action' && card && typeof msg.id === 'string' && card.action && card.action.id === msg.id) {
      onAction(card, msg.id);
    } else if (msg.type === 'choice' && card?.kind === 'detected' && card.menu.some(item => item.id === msg.id)) {
      onMenu(card, msg.id);
    } else if (msg.type === 'menu' && card) {
      const items = (card.menu || []).map((m) => ({ label: m.label, toolTip: m.toolTip, click: () => onMenu(card, m.id) }));
      Menu.buildFromTemplate(items).popup({ window: win, x: Math.round(Number(msg.x) || 0), y: Math.round(Number(msg.y) || 0) });
    } else if (msg.type === 'close' && card) {
      onMenu(card, card.close || 'not-now');
    } else if (msg.type === 'expired' && card) {
      onExpired(card);
    }
  });

  return {
    /** Shows these cards, newest last (an empty list hides the window). */
    show(next) {
      cards = Array.isArray(next) ? next.slice(-3) : [];
      if (region) {
        region.reset();
        rejected = false;
        region.pending = false;
      }
      if (!cards.length) {
        push();
        if (win && !win.isDestroyed()) setTimeout(() => !cards.length && win && !win.isDestroyed() && win.hide(), 220);
        return;
      }
      if (!win || win.isDestroyed()) make();
      if (region) region.pending = !win.isVisible();
      if (height) win.setBounds(where(height));
      push();
      if (!region && !win.isVisible()) win.showInactive();
      log('info', 'call card', { shows: cards.map((c) => c.kind) });
    },
    cards: () => cards,
    updateIcon(card) {
      if (ready && cards.includes(card) && win && !win.isDestroyed()) {
        win.webContents.send('card', { type: 'icon', card: card.id, url: card.appIcon });
      }
    },
    applyContentProtection() {
      if (win && !win.isDestroyed()) win.setContentProtection(contentProtected());
    },
    refreshHover,
    /** Over the pop-out transcript again after it was raised (a click on it), without taking focus. */
    raise() { windows.raiseFloating(win); },
    reapplyShape() { applyShape(); },
    destroy() {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}

module.exports = { createCardWindow };
