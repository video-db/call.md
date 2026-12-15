'use strict';

/*
 * What every Call.md window shares, so a new one (the transcript's side panel, the app window) is set up the same
 * way: the one preload bridge with the renderer isolated and sandboxed, no navigation or new windows from its page,
 * and, for the floating ones, staying on top on every desktop and over full-screen apps.
 */

const path = require('path');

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
 * which sets the window's other Spaces behaviour.
 */
function floatOnTop(win, platform = process.platform) {
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  if (platform === 'darwin' && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);
}

// With software rendering, Windows hit-tests the layered window by pixel alpha. Ignoring the
// whole window until a mouse move would lose the first click when the bar appears under the pointer.
function widgetHit(win, over, platform = process.platform) {
  if (platform !== 'win32') win.setIgnoreMouseEvents(!over, { forward: true });
}

/** Linux under Wayland: a window can't place itself, so the compositor chooses where it opens. */
const placedByCompositor = (platform = process.platform, env = process.env) => platform === 'linux' && /wayland/i.test(String(env.XDG_SESSION_TYPE || ''));

/**
 * Where a new window opens: its size capped to the work area of the display it's meant for, and centred on that same
 * display, so it never opens sized for one screen but placed on another. Without a position (Wayland), size only.
 */
function openBounds(area, width, height, { position = true } = {}) {
  const w = Math.min(width, area.width), h = Math.min(height, area.height);
  if (!position) return { width: w, height: h };
  return { x: Math.round(area.x + (area.width - w) / 2), y: Math.round(area.y + (area.height - h) / 2), width: w, height: h };
}

module.exports = { widgetHit, webPreferences, lockNavigation, floatOnTop, placedByCompositor, openBounds, PRELOAD };
