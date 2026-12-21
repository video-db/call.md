'use strict';

/*
 * What every Call.md window shares, so a new one (the transcript's side panel, the app window) is set up the same
 * way: the one preload bridge with the renderer isolated and sandboxed, no navigation or new windows from its page,
 * and, for the floating ones, staying on top on every desktop and over full-screen apps.
 */

const path = require('path');
const { waylandSession } = require('./lib/session');

const PRELOAD = path.join(__dirname, 'ui', 'preload.js');

/** webPreferences for a Call.md page: the preload bridge only, isolated and sandboxed; `extra` adds to it. */
function webPreferences(extra = {}) {
  return { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, ...extra };
}

/** The page cannot open windows or navigate away from its own file. */
function lockNavigation(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

/**
 * A floating window (the controls, the call card): above other windows, on every desktop and over full-screen apps,
 * and not among the windows in Mission Control. The Mission Control setting comes after setVisibleOnAllWorkspaces,
 * which sets the window's other Spaces behaviour. above: how far over the others in the 'floating' layer (macOS keeps
 * the order by it: the pop-out transcript 0, the controls 1, the call cards 2; Windows and Linux order topmost windows
 * by the last raised, which raiseFloating does).
 */
function floatOnTop(win, platform = process.platform, above = 0) {
  win.setAlwaysOnTop(true, 'floating', above);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  if (platform === 'darwin' && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);
}

/** Bring a shown floating window above the others in its layer, without activating it. */
function raiseFloating(win) {
  if (win && !win.isDestroyed() && win.isVisible()) win.moveTop();
}

// On Windows Chromium needs the hidden → shown transition to restore the
// renderer's child HWND. Without it, the non-activating parent eats mouse-down.
function floatingPreferences(platform = process.platform) {
  return webPreferences({ spellcheck: false, backgroundThrottling: platform === 'win32' });
}

// A shaped window already passes clicks outside its controls through to the app underneath.
function widgetHit(win, over, platform = process.platform, env = process.env) {
  if (!shapeWidget(platform, env)) win.setIgnoreMouseEvents(!over, { forward: true });
}

// Set at start when Call.md asked for XWayland on a Wayland desktop (lib/startup.js ozonePlatform). The environment
// still says Wayland, but the windows are X11 ones: they place themselves and take the widget shape.
let xwayland = false;
const useXWayland = (on = true) => { xwayland = on === true; };

// DirectComposition can make a transparent Windows HWND hit-test as a rectangle even
// with software rendering. X11 also needs an explicit shape. XWayland keeps forwarding.
function shapeWidget(platform = process.platform, env = process.env) {
  if (platform === 'win32') return true;
  if (platform !== 'linux') return false;
  if (xwayland) return true;
  if (waylandSession(env)) return false;
  return env.XDG_SESSION_TYPE === 'x11' || (!env.XDG_SESSION_TYPE && Boolean(env.DISPLAY));
}

// Windows hit-tests the full transparent rectangle until setShape succeeds.
// First paint belongs to the window, but each new layout needs its own region.
function regionGate(win, timers = globalThis) {
  let installed = null;
  let retry = null;
  function cancelRetry() {
    timers.clearTimeout(retry);
    retry = null;
  }
  win.once('closed', cancelRetry);
  return {
    pending: false,
    paintAt: null,
    desired: null,
    get current() { return this.desired && this.desired === installed; },
    get canShow() { return this.paintAt !== null && this.current; },
    cancelRetry,
    reset() {
      cancelRetry();
      this.desired = installed = null;
    },
    keepInstalled() { this.desired = installed; },
    install(target) {
      if (!target.rects.length) return false; // An empty shape restores the full rectangle.
      try {
        win.setShape(target.rects);
        installed = target;
        return true;
      } catch {
        return false;
      }
    },
    showIfReady() {
      if (!this.canShow || !this.pending || win.isDestroyed()) return false;
      this.pending = false;
      win.showInactive();
      return true;
    },
    schedule(fn, delay) {
      cancelRetry();
      retry = timers.setTimeout(fn, delay);
    },
    retry(attempt, apply) {
      if (attempt >= 2 || !(win.isVisible() || this.pending)) return false;
      this.schedule(() => apply(attempt + 1), attempt ? 500 : 100);
      return true;
    },
  };
}

/** The union of the visible controls, in window coordinates. Never include the space between them. */
function widgetRects(parts, { width, height }, platform = process.platform) {
  // Keep the antialiased edge. Electron scales these DIPs once for the target monitor.
  const pad = platform === 'win32' ? 1 : 0;
  const rects = [];
  if (!Array.isArray(parts)) return rects;
  // Bar, panel, transcript, close chip, tooltip and up to six rows for its arrow.
  for (const part of parts.slice(0, 11)) {
    if (!part || ![part.x, part.y, part.width, part.height].every(Number.isFinite)) continue;
    if (part.width <= 0 || part.height <= 0) continue;
    const x = Math.max(0, Math.floor(part.x) - pad);
    const y = Math.max(0, Math.floor(part.y) - pad);
    const w = Math.min(width, Math.ceil(part.x + part.width) + pad) - x;
    const h = Math.min(height, Math.ceil(part.y + part.height) + pad) - y;
    if (w <= 0 || h <= 0) continue;
    // A rectangular region would catch clicks in the transparent corners. Only the
    // rounded ends need scan lines. Limit the number even for malformed renderer input.
    const radius = Number.isFinite(part.radius) ? Math.round(part.radius) + pad : 0;
    const r = Math.max(0, Math.min(radius, 64, Math.floor(w / 2), Math.floor(h / 2)));
    if (h > 2 * r) rects.push({ x, y: y + r, width: w, height: h - 2 * r });
    for (let row = 0; row < r; row++) {
      const inset = Math.floor(r - Math.sqrt(r * r - (r - row - 0.5) ** 2));
      for (const top of [y + row, y + h - 1 - row]) {
        rects.push({ x: x + inset, y: top, width: w - inset * 2, height: 1 });
      }
    }
  }
  return rects;
}

/**
 * Linux under native Wayland: a window can't place itself, so the compositor chooses where it opens. Some sessions don't
 * set XDG_SESSION_TYPE; then a Wayland display means Wayland (lib/session.js). Under XWayland, windows place themselves.
 */
const placedByCompositor = (platform = process.platform, env = process.env) => platform === 'linux' && !xwayland && waylandSession(env);

/**
 * Where a new window opens: its size capped to the work area of the display it's meant for, and centred on that same
 * display, so it never opens sized for one screen but placed on another. Without a position (Wayland), size only.
 * `fill` keeps a margin: at most that share of the work area, but never under the window's minimum size unless the work
 * area itself is smaller.
 */
function openBounds(area, width, height, { position = true, fill = 1, minWidth = 0, minHeight = 0 } = {}) {
  const fit = (max, room, min) => Math.min(room, Math.max(Math.min(max, Math.round(room * fill)), min));
  const w = fit(width, area.width, minWidth), h = fit(height, area.height, minHeight);
  if (!position) return { width: w, height: h };
  return { x: Math.round(area.x + (area.width - w) / 2), y: Math.round(area.y + (area.height - h) / 2), width: w, height: h };
}

module.exports = { regionGate, floatingPreferences, widgetHit, shapeWidget, widgetRects, webPreferences, lockNavigation, floatOnTop, raiseFloating, placedByCompositor, useXWayland, openBounds, PRELOAD };
