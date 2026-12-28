'use strict';

const path = require('path');
const { app, BrowserWindow, WebContentsView, ipcMain, screen } = require('electron');
const windows = require('./windows');
const { requestActivation } = require('./lib/x11-activation');

const VIEWS = new Set(['calls', 'connect', 'settings', 'whats-new']);

/**
 * The app window: Calls, a call's page, Connect and Settings. Settings is its own page (ui/settings.html), loaded in a
 * WebContentsView over the window's main area, so it keeps its own isolated bridge and the `settings` channel's sender
 * check (main.js settingsSender) still names exactly one page. One view per window warms up at idle. Leaving Settings
 * flushes pending edits and releases shortcut capture while keeping the renderer ready for the next visit.
 * onShown runs whenever the window opens or comes to the front (main.js may put a tip in its sidebar then).
 */
function createAppWindow({ state, detail, action, onSelect = () => {}, onSummary = () => {}, onShown = () => {}, onView = () => {}, onNavigate = () => {}, onDismiss = () => {}, background = () => '#18191b', log = () => {}, settings = {}, taskbar = null }) {
  const { onContents = () => {}, onClosed = () => {}, capturing = () => false } = settings;
  let paneOpen = false;
  let openingTab = null, openingRows;
  let openingNotes = false;
  let openingSeeIt = null;
  let win = null;
  let selected = null;
  let focusRow = null;
  let view = 'calls'; // what the window shows, for a page that is still loading
  let ready = false;
  let loaded = null;
  let readySummary = null;
  let refreshTimer = null;
  const x11 = process.platform === 'linux' && windows.shapeWidget(process.platform, process.env);

  let pendingShow = null;
  let cancelActivation;

  // Start watching at open, before the first paint. A denied window may
  // never receive blur, so a newer choice in another window matters too.
  function watchActivation(own, started) {
    let child;
    const events = ['focus', 'blur', 'minimize', 'hide', 'closed'];
    // Non-focusable windows (for example a new call card) can take a
    // click without ever generating browser-window-focus.
    const pages = new Set();
    function observe(_event, window) {
      const page = window.webContents;
      if (!page || pages.has(page)) return;
      pages.add(page);
      page.on('before-mouse-event', input);
      page.on('before-input-event', input);
    }
    function input(_event, action) {
      if (action.type === 'mouseDown' || action.type === 'keyDown') cancel();
    }
    function cleanup() {
      if (cancelActivation !== cancel) return;
      cancelActivation = null;
      for (const event of events) own.removeListener(event, cancel);
      app.removeListener('browser-window-focus', cancel);
      app.removeListener('browser-window-created', observe);
      for (const page of pages) {
        page.removeListener('before-mouse-event', input);
        page.removeListener('before-input-event', input);
      }
      pages.clear();
    }
    function cancel() {
      cleanup();
      if (child && child.exitCode === null && !child.killed) child.kill();
    }
    cancelActivation = cancel;
    for (const event of events) own.on(event, cancel);
    app.on('browser-window-focus', cancel);
    app.on('browser-window-created', observe);
    for (const window of BrowserWindow.getAllWindows()) observe(null, window);
    return {
      current: () => cancelActivation === cancel,
      activateIfCurrent() {
        if (cancelActivation !== cancel) return;
        if (win !== own || own.isDestroyed() || own.isFocused() || !own.isVisible() || own.isMinimized()) return cleanup();
        try {
          child = requestActivation(own, started);
        } catch {
          log('warn', 'could not request desktop activation');
        }
        if (child) child.once('close', cleanup);
        else cleanup();
      },
    };
  }

  function bringForward(own, intent) {
    if (own.isMinimized()) own.restore();
    own.show();
    if (intent && !intent.current()) return;
    own.focus();
    if (intent) intent.activateIfCurrent();
  }

  function revealExisting(started) {
    // Consume the first show even if this window is hidden again before paint.
    pendingShow = null;
    cancelActivation?.();
    bringForward(win, x11 && watchActivation(win, started));
  }

  // Settings in the main area
  let pane = null;
  let paneContents = null; // its page; a WebContentsView forgets its webContents once that is destroyed
  let paneReady = false;
  let paneBounds = null;
  let paneQueue = [];
  let keysWithCard = false; // Get started points at a setting: its card, in the window's own page, keeps the keyboard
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
    if (!pane || !paneOpen) return;
    if (paneBounds) pane.setBounds(paneBounds);
    pane.setVisible(Boolean(paneReady && paneBounds));
  }
  const paneAlive = () => Boolean(pane && paneContents && !paneContents.isDestroyed());
  function settingsMessage(message) {
    if (paneAlive() && paneReady) paneContents.send('settings', message);
    else paneQueue.push(message);
  }
  function dropSettings(contents) {
    if (!pane || paneContents !== contents) return;
    const old = pane;
    pane = null; paneContents = null; paneReady = false; paneQueue = [];
    if (win && !win.isDestroyed()) { try { win.contentView.removeChildView(old); } catch {} }
    if (paneOpen) {
      paneOpen = false;
      send({ type: 'settings-closed' });
      onClosed();
    }
  }
  // Settings takes the keyboard when it shows, except when Get started opened it: then it stays with the guide's card
  // until the person goes into Settings or the step ends.
  function focusMainArea() {
    (keysWithCard ? win.webContents : paneContents).focus();
  }
  function createSettings() {
    pane = new WebContentsView({ webPreferences: windows.webPreferences({ additionalArguments: ['--settings-pane'] }) });
    pane.setBackgroundColor(background());
    pane.setVisible(false);
    const contents = paneContents = pane.webContents;
    windows.lockNavigation(pane);
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('before-input-event', shortcut);
    contents.on('dom-ready', () => {
      if (paneContents !== contents) return;
      paneReady = true;
      for (const message of paneQueue.splice(0)) contents.send('settings', message);
      placeSettings();
      if (paneOpen && win && !win.isDestroyed() && win.isFocused()) focusMainArea();
    });
    contents.on('focus', () => { if (paneReady && paneContents === contents) keysWithCard = false; });
    // A renderer crash or a page closing itself must not leave a dead view over Calls.
    contents.once('render-process-gone', () => { if (!contents.isDestroyed()) contents.close(); });
    contents.once('destroyed', () => dropSettings(contents));
    win.contentView.addChildView(pane);
    onContents(contents);
    contents.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  }
  function hideSettings() {
    if (!paneOpen) return;
    paneOpen = false;
    paneBounds = null;
    paneQueue = [];
    pane.setVisible(false);
    if (paneReady && paneAlive()) paneContents.send('settings', { type: 'hide' });
    onClosed();
  }
  function closeSettings() {
    hideSettings();
    if (paneAlive()) paneContents.close({ waitForBeforeUnload: true });
  }
  function sendOpen() {
    const target = view === 'settings' ? { ...(openingTab && { tab: openingTab }), ...(openingRows && { rows: openingRows }) } : {};
    send({ type: 'open', id: selected, view, ...target, ...(focusRow ? { row: focusRow } : {}), ...(view === 'whats-new' && openingNotes ? { notes: true } : {}), ...(view !== 'settings' && openingSeeIt ? openingSeeIt : {}) });
    if (ready) { focusRow = null; openingNotes = false; openingSeeIt = null; }
  }
  function open(id = null, { background: behind = false, minimised = false, view: wanted = null, row = null, notes = false, pulse = null, note = null } = {}) {
    const started = x11 && !behind && process.hrtime.bigint();
    focusRow = row;
    openingNotes = Boolean(wanted === 'whats-new' && notes);
    openingSeeIt = pulse || note ? { ...(pulse && { pulse }), ...(note && { note }) } : null;
    selected = id; loaded = null; readySummary = null;
    view = id ? 'calls' : VIEWS.has(wanted) ? wanted : 'calls';
    if (win && !win.isDestroyed()) {
      sendOpen();
      if (row) refresh();
      if (behind) cancelActivation?.();
      else revealExisting(started);
      return;
    }
    // On the display the pointer is on, sized and centred on that same display. Under Wayland the compositor places
    // it, so it is sized for the primary display and given no position. Roomier by default: 1344 x 880, but at most
    // 85% of the screen's width and height, so a laptop (a 1280 x 672 work area at 150% on Windows) still sees the
    // desktop around it; 90% left only ~34 px above and below and still read as full screen.
    const compositor = windows.placedByCompositor(process.platform, process.env);
    const area = compositor ? screen.getPrimaryDisplay().workArea : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    // The native minimum wins over the size we ask for, so on a screen smaller than 680 x 440 it is capped too.
    const minWidth = Math.min(680, area.width), minHeight = Math.min(440, area.height);
    win = new BrowserWindow({ ...windows.openBounds(area, 1344, 880, { position: !compositor, fill: 0.85, minWidth, minHeight }), minWidth, minHeight,
      ...(taskbar ? { icon: taskbar.icon } : {}),
      title: 'Call.md', backgroundColor: windowColour(), show: false, acceptFirstMouse: true, webPreferences: windows.webPreferences(),
      // Mac: no separate title bar; the window's controls sit in the sidebar's top row, which drags the window (app.css).
      // The sidebar is the system's translucent sidebar material: the window is clear and the page paints only its
      // main area (app.css .mac); the material follows the window's light or dark appearance by itself.
      ...(vibrant ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 }, vibrancy: 'sidebar', visualEffectState: 'followWindow' } : {}) });
    win.setMenuBarVisibility(false);
    windows.lockNavigation(win);
    win.webContents.on('will-attach-webview', event => event.preventDefault());
    win.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) ready = false; });
    win.webContents.on('did-finish-load', () => { ready = true; sendOpen(); refresh(); });
    const own = win;
    const intent = x11 && !behind && watchActivation(own, started);
    if (x11) {
      pendingShow = own;
      for (const event of ['hide', 'minimize', 'closed']) {
        own.on(event, () => { if (pendingShow === own) pendingShow = null; });
      }
    }
    own.on('hide', () => { if (win === own) onDismiss(); });
    own.on('minimize', () => { if (win === own) onDismiss(); });
    // The initial taskbar window must never steal focus, even if restored before its page loads.
    if (minimised) win.minimize();
    else own.once('ready-to-show', () => {
      if (win !== own || own.isDestroyed() || (x11 && pendingShow !== own)) return;
      pendingShow = null;
      // Paint can arrive long after the user switched apps. On X11 only
      // the helper can check desktop input immediately before activating.
      if (behind || x11) {
        own.showInactive();
        if (intent) intent.activateIfCurrent();
      } else bringForward(own);
      onShown();
    });
    win.on('focus', () => {
      if (paneAlive() && paneReady && view === 'settings') focusMainArea();
      onShown();
    });
    win.on('close', event => {
      if (win === own) onDismiss();
      if (taskbar && !taskbar.quitting()) {
        event.preventDefault();
        if (!win.isMinimized()) win.minimize();
        return;
      }
      closeSettings();
    });
    win.on('closed', () => {
      if (win === own) onDismiss();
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
    revealExisting(x11 && process.hrtime.bigint());
  }
  const SETTINGS_TAB_ALIASES = { coach: 'transcript', assistants: 'ai', ask: 'ai', about: 'account' };
  const SETTINGS_FIELD_TABS = {
    apikey: 'account',
    'detect-calls': 'recording',
    'minimise-bar': 'appearance',
    'key-record': 'shortcuts',
    'open-calls': 'general',
    'answer-here': 'ai',
    'summary-prompt': 'ai',
    'summary-language': 'ai',
    'meetings-sync': 'calendar',
    'meetings-setup': 'calendar',
  };
  /** Settings in the window's main area, at a section or a field: { tab: 'about' }, { focus: 'detect-calls' }, { point, pulse, note }. */
  function openSettings({ tab = null, focus = null, point = false, pulse = null, note = null } = {}) {
    openingRows = settings.rows?.();
    keysWithCard = point;
    openingTab = SETTINGS_FIELD_TABS[focus] || SETTINGS_TAB_ALIASES[tab] || tab || null;
    open(null, { view: 'settings' });
    if (!pane) createSettings();
    if (!paneOpen) {
      paneOpen = true;
      settingsMessage({ type: 'show', ...(openingRows && { rows: openingRows }) });
      placeSettings();
    }
    if (tab) settingsMessage({ type: 'focus', tab });
    if (focus) settingsMessage({ type: 'focus', field: focus, ...(point ? { point: true } : {}) });
    if (pulse || note) settingsMessage({ type: 'see-it', ...(openingTab && { tab: openingTab }), ...(pulse && { pulse }), ...(note && { note }) });
    if (paneReady && paneAlive() && win.isFocused()) focusMainArea();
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
      // The app can draw the same labels and icons before the isolated Settings page is ready.
      if (msg.type === 'settings-template') return await require('fs').promises.readFile(path.join(__dirname, 'ui', 'settings.html'), 'utf8');
      if (msg.type === 'call') {
        const model = detail(msg.id);
        if (model.ok !== false) {
          selected = msg.id;
          // The call can open while the summary is still being written. Ignore subsequent refreshes.
          const readyId = model.summaryData?.status === 'ready' && !model.sample ? msg.id : null;
          const arrived = readyId && readyId !== readySummary;
          readySummary = readyId;
          if (arrived) onSummary();
          if (loaded !== msg.id || msg.open === true) {
            loaded = msg.id;
            Promise.resolve(onSelect(msg.id)).then(refresh).catch(error => log('warn', 'call refresh failed', { error: String(error) }));
          }
        }
        return model;
      }
      if (msg.type === 'seek') {
        if (msg.id !== selected) return { ok: false, message: 'Open this call first.' };
        const model = detail(msg.id);
        const at = require('./lib/app-data').seekTime(msg.at, model.durationSec);
        if (at === null || !model.embed) return { ok: false, message: 'The recording is not ready to play at this moment.' };
        const frame = win.webContents.mainFrame.frames.find(frame => frame.url === model.embed);
        if (!frame) return { ok: false, message: 'The player is still loading. Try the time again.' };
        const place = require('./lib/play-time').playShown(model.recording, at);
        if (place.none) return { ok: false, message: place.none === 'unknown' ? "Can't find that moment in the recording." : 'That moment is outside the recording.' };
        // VideoDB's embedded player has no public seek-message API. Only its validated frame receives
        // this fixed media operation; no meeting text or renderer script is evaluated in that frame.
        const ok = await frame.executeJavaScript(`(() => { const v = document.querySelector('video'); if (!v || v.readyState < 1) return false; v.currentTime = ${place.at}; v.play().catch(() => {}); return true; })()`);
        return { ok, ...(!ok ? { message: 'The player is still loading. Try the time again.' } : {}) };
      }
      return await action(msg);
    } catch (error) { log('warn', 'app window action failed', { type: msg.type, error: String(error) }); return { ok: false, message: 'Could not open this call. Try again.' }; }
  });
  ipcMain.on('app', (event, msg) => {
    if (!sender(event) || !msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') { sendOpen(); refresh(); return; }
    // The page says where Settings goes (its main area, below the toolbar), and when it leaves Settings.
    if (msg.type === 'view' && (VIEWS.has(msg.view) || msg.view === 'call')) {
      view = msg.view === 'call' ? 'calls' : msg.view;
      if (msg.view !== 'call') readySummary = null;
      onNavigate(msg.view);
      // analytics: which page, from the fixed list above; never the Get started sample (lib/sample-call.js), which is made up
      if (msg.sample !== true) onView(msg.view);
      if (view !== 'settings') hideSettings();
      return;
    }
    if (msg.type === 'warm-settings') {
      if (!pane) createSettings();
      return;
    }
    if (msg.type === 'settings-bounds') {
      if (paneOpen) { paneBounds = bounds(msg.rect); placeSettings(); }
      return;
    }
    Promise.resolve(action(msg)).catch(error => log('warn', 'app window action failed', { error: String(error) }));
  });
  return {
    readySummary: () => readySummary,
    open, reveal, refresh, openSettings, settingsVisible: () => paneOpen,
    /** A message for the Settings pane (the Get started pointer's ring: lib/education.js). */
    settingsPost: (message) => {
      if (message.type === 'unpoint') keysWithCard = false; // the guide's step is over: Settings is an ordinary page again
      settingsMessage(message);
    },
    /** A message for the page (the streamed answer of Answer in Call.md: lib/answer-here.js). */
    post: (message) => send(message),
    /** The window, for dialogs that belong to it (updates, diagnostics), or null. */
    window: () => (win && !win.isDestroyed() ? win : null),
    /** The theme changed: the window and Settings repaint in its colour before their pages do (a Mac's clear window stays clear). */
    setBackground() { const colour = background(); if (win && !win.isDestroyed()) win.setBackgroundColor(windowColour()); if (pane) pane.setBackgroundColor(colour); },
  };
}
module.exports = { createAppWindow };
