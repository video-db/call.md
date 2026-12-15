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

module.exports = { widgetHit, webPreferences, lockNavigation, floatOnTop, PRELOAD };
