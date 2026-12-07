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

// Room round the card in its window (card.html #stack): 10 above (the ✕, and a shadow that falls downward), 12 on the
// right (the card's distance from the screen's edge), 24 on the left and below for the shadow. The window never
// reaches past the work area, so it never covers the menu bar.
const PAD = { top: 10, right: 12, bottom: 24, left: 24 };
const WIDTH = 344 + PAD.left + PAD.right;

function createCardWindow({ log = () => {}, onAction, onMenu, onExpired, contentProtected = () => true, platform = process.platform }) {
  let win = null;
  let ready = false;
  let overCard = false; // Windows: the pointer is on a card, so the window takes clicks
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
      webPreferences: { preload: path.join(__dirname, 'ui', 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
    });
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Not among the windows in Mission Control, as the floating controls.
    if (platform === 'darwin' && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);
    win.setContentProtection(contentProtected());
    // Windows: as the floating controls, the card lets clicks through and takes them while the pointer is on it
    // (card.js 'hit'). A window that just takes clicks stopped taking them after a Remote Desktop reconnect or a
    // lock (seen on a test machine); the controls, which work this way, kept working.
    if (platform === 'win32') win.setIgnoreMouseEvents(true, { forward: true });
    win.loadFile(path.join(__dirname, 'ui', 'card.html'));
    win.on('closed', () => {
      win = null;
      ready = false;
      overCard = false;
    });
  }

  function push() {
    if (!win || win.isDestroyed() || !ready) return;
    win.webContents.send('card', { type: 'cards', cards, icon });
  }

  ipcMain.on('card', (event, msg) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !msg || typeof msg !== 'object') return;
    const id = typeof msg.card === 'string' ? msg.card : null;
    const card = id ? cards.find((c) => c.id === id) : null;
    if (msg.type === 'ready') {
      ready = true;
      push();
    } else if (msg.type === 'hit') {
      overCard = msg.over === true;
      if (platform === 'win32') win.setIgnoreMouseEvents(!overCard, { forward: true });
    } else if (msg.type === 'size') {
      const h = Math.max(0, Math.min(600, Math.round(Number(msg.height) || 0)));
      if (h !== height) {
        height = h;
        if (cards.length) win.setBounds(where(height));
      }
    } else if (msg.type === 'action' && card && typeof msg.id === 'string' && card.action && card.action.id === msg.id) {
      onAction(card, msg.id);
    } else if (msg.type === 'menu' && card) {
      const items = (card.menu || []).map((m) => ({ label: m.label, click: () => onMenu(card, m.id) }));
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
      if (!cards.length) {
        push();
        if (win && !win.isDestroyed()) setTimeout(() => !cards.length && win && !win.isDestroyed() && win.hide(), 220);
        return;
      }
      if (!win || win.isDestroyed()) make();
      if (height) win.setBounds(where(height));
      push();
      if (!win.isVisible()) win.showInactive();
      log('info', 'call card', { shows: cards.map((c) => c.kind) });
    },
    cards: () => cards,
    applyContentProtection() {
      if (win && !win.isDestroyed()) win.setContentProtection(contentProtected());
    },
    /** Windows: the card's window while it forwards the pointer (main.js rearmClickThrough re-arms it with the controls), else null. */
    forwardingWindow() {
      return platform === 'win32' && win && !win.isDestroyed() && !overCard ? win : null;
    },
    destroy() {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}

module.exports = { createCardWindow };
