'use strict';

const path = require('path');
const { BrowserWindow, WebContentsView, ipcMain, screen } = require('electron');
const windows = require('./windows');
const { playableDuration } = require('./ui/call-format');

const VIEWS = new Set(['calls', 'connect', 'settings']);

/**
 * The app window: Calls, a call's page, Connect and Settings. Settings is its own page (ui/settings.html), loaded in a
 * WebContentsView over the window's main area, so it keeps its own isolated bridge and the `settings` channel's sender
 * check (main.js settingsSender) still names exactly one page. The view exists only while Settings shows: leaving it
 * closes the page as closing the Settings window used to, so its last edits save and a shortcut being typed is let go.
 * onShown runs whenever the window opens or comes to the front (main.js may put a tip in its sidebar then).
 */
function createAppWindow({ state, detail, action, onSelect = () => {}, onShown = () => {}, onView = () => {}, background = () => '#18191b', log = () => {}, settings = {} }) {
  const { onContents = () => {}, onClosed = () => {}, capturing = () => false } = settings;
  let paneClosing = null; // the Settings page being closed (beforeunload still running)
  let win = null;
  let selected = null;
  let view = 'calls'; // what the window shows, for a page that is still loading
  let ready = false;
  let loaded = null;
  let refreshTimer = null;
  // Settings in the main area
  let pane = null;
  let paneContents = null; // its page; a WebContentsView forgets its webContents once that is destroyed
  let paneReady = false;
  let paneBounds = null;
  let paneQueue = [];
  const vibrant = process.platform === 'darwin';
  const windowColour = () => (vibrant ? '#00000000' : background());
  const sender = event => Boolean(win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame);
  const send = message => { if (ready && win && !win.isDestroyed()) win.webContents.send('app', message); };
  function refresh() { send({ type: 'refresh' }); }
  function shortcut(event, input) {
    // ⌘K (Ctrl+K) searches Calls from Settings too; the page itself handles it everywhere else. Never while Settings
    // is recording a new shortcut: then every key belongs to the shortcut box.
    if (capturing()) return;
    if (input.type !== 'keyDown' || input.alt || !(process.platform === 'darwin' ? input.meta : input.control) || String(input.key).toLowerCase() !== 'k') return;
    event.preventDefault();
    send({ type: 'open', view: 'calls', search: true });
  }
  function placeSettings() {
    if (!pane) return;
    if (paneBounds) pane.setBounds(paneBounds);
    pane.setVisible(Boolean(paneReady && paneBounds));
  }
  const paneAlive = () => Boolean(pane && paneContents && !paneContents.isDestroyed());
  function settingsMessage(message) {
    if (paneAlive() && paneReady) paneContents.send('settings', message);
    else paneQueue.push(message);
  }
  function dropSettings(contents) {
    if (paneClosing === contents) paneClosing = null;
    if (!pane || paneContents !== contents) return;
    const old = pane;
    pane = null; paneContents = null; paneReady = false; paneQueue = [];
    if (win && !win.isDestroyed()) { try { win.contentView.removeChildView(old); } catch {} }
    send({ type: 'settings-closed' });
    onClosed();
  }
  function createSettings() {
    pane = new WebContentsView({ webPreferences: windows.webPreferences() });
    pane.setBackgroundColor(background());
    pane.setVisible(false);
    const contents = paneContents = pane.webContents;
    windows.lockNavigation(pane);
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('before-input-event', shortcut);
    contents.on('did-finish-load', () => {
      if (paneContents !== contents) return;
      paneReady = true;
      for (const message of paneQueue.splice(0)) contents.send('settings', message);
      placeSettings();
      if (win && !win.isDestroyed() && win.isFocused()) contents.focus();
    });
    // The page closed itself (window.close()) or was closed when Settings was left.
    contents.once('destroyed', () => dropSettings(contents));
    win.contentView.addChildView(pane);
    onContents(contents);
    contents.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  }
  function closeSettings() {
    if (!pane) return;
    const contents = paneContents;
    pane.setVisible(false);
    paneClosing = contents;
    // Like closing the old Settings window: beforeunload runs, so a prompt typed a moment ago still saves.
    if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: true });
    else dropSettings(contents);
  }
  function open(id = null, { background: behind = false, view: wanted = null } = {}) {
    selected = id; loaded = null;
    view = id ? 'calls' : VIEWS.has(wanted) ? wanted : 'calls';
    if (win && !win.isDestroyed()) {
      send({ type: 'open', id, view });
      if (!behind) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
      return;
    }
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    // Roomier by default (was 1120 x 780): a call's page reads calmer with space around it. Never larger than the screen.
    win = new BrowserWindow({ width: Math.min(1344, area.width), height: Math.min(880, area.height), minWidth: 680, minHeight: 440,
      title: 'Call.md', backgroundColor: windowColour(), show: false, acceptFirstMouse: true, webPreferences: windows.webPreferences(),
      // Mac: no separate title bar; the window's controls sit in the sidebar's top row, which drags the window (app.css).
      // The sidebar is the system's translucent sidebar material: the window is clear and the page paints only its
      // main area (app.css .mac); the material follows the window's light or dark appearance by itself.
      ...(vibrant ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 }, vibrancy: 'sidebar', visualEffectState: 'followWindow' } : {}) });
    win.setMenuBarVisibility(false);
    windows.lockNavigation(win);
    win.webContents.on('will-attach-webview', event => event.preventDefault());
    win.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) ready = false; });
    win.webContents.on('did-finish-load', () => { ready = true; send({ type: 'open', id: selected, view }); refresh(); });
    win.once('ready-to-show', () => { if (behind) win.showInactive(); else { win.show(); win.focus(); } onShown(); });
    win.on('focus', () => { if (paneAlive() && paneReady && view === 'settings') paneContents.focus(); onShown(); });
    win.on('close', closeSettings);
    win.on('closed', () => {
      if (pane) dropSettings(paneContents); // still closing: a window opened next gets a Settings page of its own
      win = null; ready = false; selected = null; loaded = null; view = 'calls'; paneBounds = null;
      clearInterval(refreshTimer); refreshTimer = null;
    });
    win.loadFile(path.join(__dirname, 'ui', 'app.html'));
    // Disk exports may finish without a recorder state event. Refresh only an open, visible window.
    refreshTimer = setInterval(() => { if (win && win.isVisible() && !win.isMinimized()) refresh(); }, 3000);
    refreshTimer.unref();
  }
  /**
   * The Dock or taskbar icon, or Call.md opened again: the window comes back as it was left (the same call or page),
   * restored and in front. Without one, it opens fresh on Calls.
   */
  function reveal() {
    if (!win || win.isDestroyed()) return open();
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
  }
  /** Settings in the window's main area, at a tab or a field: { tab: 'about' }, { focus: 'detect-calls' }. */
  function openSettings({ tab = null, focus = null } = {}) {
    open(null, { view: 'settings' });
    if (pane && !paneAlive()) dropSettings(paneContents);
    // Reopened while the last one is still closing: let it finish on its own, out of the window, and start a new one,
    // so its end does not take the window back to Calls.
    if (pane && paneClosing && paneClosing === paneContents) {
      const old = pane;
      pane = null; paneContents = null; paneReady = false; paneQueue = [];
      if (win && !win.isDestroyed()) { try { win.contentView.removeChildView(old); } catch {} }
      onClosed(); // the old page's shortcut recording, if any, ends with it
    }
    if (!pane) createSettings();
    if (tab) settingsMessage({ type: 'focus', tab });
    if (focus) settingsMessage({ type: 'focus', field: focus });
    if (paneReady && paneAlive()) paneContents.focus();
  }
  function bounds(rect) {
    const n = key => (rect && typeof rect[key] === 'number' && Number.isFinite(rect[key]) ? Math.max(0, Math.round(rect[key])) : null);
    const out = { x: n('x'), y: n('y'), width: n('width'), height: n('height') };
    return Object.values(out).every(v => v !== null && v <= 20000) ? out : null;
  }
  ipcMain.handle('app:invoke', async (event, msg) => {
    if (!sender(event) || !msg || typeof msg !== 'object') return { ok: false };
    try {
      if (msg.type === 'state') return state();
      if (msg.type === 'call') {
        const model = detail(msg.id);
        if (model.ok !== false) {
          selected = msg.id;
          if (loaded !== msg.id || msg.open === true) {
            loaded = msg.id;
            Promise.resolve(onSelect(msg.id)).then(refresh).catch(error => log('warn', 'call refresh failed', { error: String(error) }));
          }
        }
        return model;
      }
      if (['seek', 'toggle-playback', 'watch-playback'].includes(msg.type)) {
        if (msg.id !== selected) return { ok: false, message: 'Open this call first.' };
        const model = detail(msg.id);
        const { seekTime } = require('./lib/app-data');
        const at = seekTime(msg.at, playableDuration(model));
        if (msg.type === 'seek' && (at === null || !model.embed)) return { ok: false, reason: 'stale-seek' };
        if (!model.embed) return { ok: false, message: 'The recording is not ready to play at this moment.' };
        const frame = win.webContents.mainFrame.frames.find(frame => frame.url === model.embed);
        if (!frame) return { ok: false, message: 'The player is still loading. Try the time again.' };
        // VideoDB's embedded player has no public seek-message API. Only its validated frame receives
        // this fixed media operation; no meeting text or renderer script is evaluated in that frame.
        if (msg.type === 'watch-playback') {
          // Listen on the document because the player can replace its media element after load.
          const attached = await frame.executeJavaScript(`(() => {
            const media = document.querySelector('video, audio');
            if (!media || media.error) return false;
            const report = ({ target }) => {
              if (target instanceof HTMLMediaElement) parent.postMessage({
                type: 'playback', paused: target.paused, position: target.currentTime, error: Boolean(target.error),
                duration: Number.isFinite(target.duration) ? target.duration : null
              }, '*');
            };
            for (const event of ['loadedmetadata', 'durationchange', 'play', 'pause', 'ended', 'timeupdate', 'error']) document.addEventListener(event, report, true);
            report({ target: media });
            return true;
          })()`);
          return { ok: Boolean(attached) };
        }
        if (msg.type === 'seek') {
          // Wait without moving the playhead. The export can change while metadata loads.
          const loaded = await frame.executeJavaScript(`(async () => {
            const v = document.querySelector('video, audio');
            if (!v || v.error) return false;
            if (v.readyState > 0) return true;
            const ready = await new Promise(resolve => {
              const finish = ok => {
                clearTimeout(timer);
                v.removeEventListener('loadedmetadata', loaded);
                v.removeEventListener('error', failed);
                resolve(ok);
              };
              const loaded = () => finish(true), failed = () => finish(false);
              const timer = setTimeout(failed, 5000);
              v.addEventListener('loadedmetadata', loaded);
              v.addEventListener('error', failed);
              if (v.preload === 'none') v.preload = 'metadata';
            });
            return ready && !v.error && v === document.querySelector('video, audio');
          })()`);
          if (msg.id !== selected || !sender(event) || !win.webContents.mainFrame.frames.includes(frame)) {
            return { ok: false, reason: 'stale-seek' };
          }
          const current = detail(msg.id);
          if (current.embed !== model.embed || frame.url !== current.embed || seekTime(at, playableDuration(current)) === null) {
            return { ok: false, reason: 'stale-seek' };
          }
          if (!loaded) return { ok: false, message: 'Recording unavailable' };
        }
        // The same URL can still be playing a shorter file than the latest export describes.
        const command = msg.type === 'seek' ? `
          if (v.readyState === 0 || Number.isNaN(v.duration)) return false;
          if (Number.isFinite(v.duration) && ${at} >= v.duration) return { duration: v.duration };
          v.currentTime = ${at};
        ` : 'if (!v.paused) { v.pause(); return true; }';
        const result = await frame.executeJavaScript(`(async () => {
          const v = document.querySelector('video, audio');
          if (!v || v.error) return false;
          ${command}
          return v.play().then(() => true, error => error.name === 'AbortError');
        })()`, true);
        if (Number.isFinite(result?.duration)) return { ok: false, reason: 'stale-seek', duration: result.duration };
        return result === true ? { ok: true } : { ok: false, message: 'Recording unavailable' };
      }
      return await action(msg);
    } catch (error) { log('warn', 'app window action failed', { type: msg.type, error: String(error) }); return { ok: false, message: 'Could not open this call. Try again.' }; }
  });
  ipcMain.on('app', (event, msg) => {
    if (!sender(event) || !msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') { send({ type: 'open', id: selected, view }); refresh(); return; }
    // The page says where Settings goes (its main area, below the toolbar), and when it leaves Settings.
    if (msg.type === 'view' && (VIEWS.has(msg.view) || msg.view === 'call')) {
      view = msg.view === 'call' ? 'calls' : msg.view;
      onView(msg.view); // analytics: which page, from the fixed list above
      if (view !== 'settings') closeSettings();
      return;
    }
    if (msg.type === 'settings-bounds') { paneBounds = bounds(msg.rect); placeSettings(); return; }
    Promise.resolve(action(msg)).catch(error => log('warn', 'app window action failed', { error: String(error) }));
  });
  return {
    open, reveal, refresh, openSettings,
    /** A message for the page (the streamed answer of Answer in Call.md: lib/answer-here.js). */
    post: (message) => send(message),
    /** The window, for dialogs that belong to it (updates, diagnostics), or null. */
    window: () => (win && !win.isDestroyed() ? win : null),
    /** The theme changed: the window and Settings repaint in its colour before their pages do (a Mac's clear window stays clear). */
    setBackground() { const colour = background(); if (win && !win.isDestroyed()) win.setBackgroundColor(windowColour()); if (pane) pane.setBackgroundColor(colour); },
  };
}
module.exports = { createAppWindow };
