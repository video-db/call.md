'use strict';

/**
 * Call.md recorder: a menu-bar app with small floating controls.
 *
 * It records meeting audio (your mic and the other side) through VideoDB,
 * writes the live transcript into the meeting's folder, reminds you before
 * calendar meetings, and takes commands from the call-md CLI over a local,
 * token-protected endpoint. It keeps running after the Claude session
 * closes, so reminders still fire and a recording runs to the end.
 *
 * Usage: electron main.js --data-dir=<plugin data folder> --runtime=<folder with node_modules>
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');
const { createRequire } = require('module');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  Notification,
  globalShortcut,
  ipcMain,
  screen,
  shell,
  safeStorage,
  net,
  powerMonitor,
  dialog,
  clipboard,
  systemPreferences,
  desktopCapturer,
  nativeTheme,
} = require('electron');

const P = require('./lib/paths');
const LogFiles = require('./lib/log-files');
const Diagnostics = require('./lib/diagnostics');
const store = require('./lib/store');
/**
 * The installed app (the disk image's, the Windows installer's, the Linux package's), not a run from the source.
 * Electron's app.isPackaged is false on a Mac, where the app keeps Electron's executable name ("Electron"), so the
 * callmd.json the release build writes into the app ({ standalone: true }) decides it too. Every check below uses this.
 */
const INSTALLED = app.isPackaged || (store.readJson(path.join(__dirname, '..', '..', 'callmd.json'), null) || {}).standalone === true;
// Which VideoDB servers this run talks to is settled before anything else loads. A development run that
// asks for servers this copy does not have stops here and says what to set, rather than starting on other ones.
try {
  void require('./lib/release').SERVERS;
} catch (e) {
  if (!e || e.code !== 'CALL_MD_SERVERS') throw e;
  process.stderr.write(`Call.md did not start: ${e.message}\n`);
  app.exit(1);
  process.exit(1);
}
const S = require('./lib/schedule');
const { loadSettings, patchSettings, sanitizePatch } = require('./lib/settings');
const { keyText, defaultHotkeys, SUGGESTED_RECORD_KEYS, sameShortcut, shortcutNote, changeWarning, captureTexts } = require('./lib/keys');
const { Auth, isWebUrl, looksLikeApiKey, MESSAGES: AUTH_MESSAGES } = require('./lib/auth');
const { savedSignIns } = require('./lib/credentials');
const { installedAssistants, afterSignIn, routes: askRoutes, askQuestion, checkQuestion, askLink, appPath: assistantAppPath } = require('./lib/assistants');
const { Recorder } = require('./lib/recorder');
const { windowSupport, WINDOW_RECORDING } = require('./lib/capture');
const { startControlServer } = require('./lib/control');
const { trayPngs, appIco } = require('./lib/icons');
const { LANGUAGES } = require('./lib/languages');
const { BILLING_URL } = require('./lib/credits');
const { SERVERS } = require('./lib/release');
const { afterUpdate, resetOldApp } = require('./lib/after-update');
const { createPreviews } = require('./lib/previews');
const { createUpdater } = require('./lib/updates');
const { DEFAULT_COACH_PROMPT, MAX_COACH_PROMPT } = require('./lib/coach-ai');
const { trayMenu, controlsMenu, recentCallsMenuItems, header: menuHeader, menuSymbolImage } = require('./lib/menus');
const Q = require('./lib/prompts');
const CC = require('./lib/callcard');
const { frontApp } = require('./lib/frontapp');
const { createCardWindow } = require('./cardwin');
const Startup = require('./lib/startup');
const Consent = require('./lib/consent');
const Layout = require('./ui/layout');
const W = require('./ui/wording');
const pkg = require('./package.json');

/** The plugin this recorder belongs to: its version decides when an update restarts it. */
const PLUGIN = (() => {
  const root = path.resolve(__dirname, '..');
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
    return { root, version: String(meta.version || pkg.version) };
  } catch {
    return { root, version: pkg.version };
  }
})();

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const NAME = 'Call.md'; // the one name people read: menus, notifications, dialogs, windows
const TRAY_NAME = W.trayName(process.platform); // where the Call.md icon lives, in the platform's words
const APP_ID = 'io.videodb.callmd';
const DATA = P.resolveDataDir(process.argv);
const L = P.layout(DATA);
const runtimeArg = process.argv.find((a) => a.startsWith('--runtime='));
const RUNTIME = runtimeArg ? path.resolve(runtimeArg.slice('--runtime='.length)) : L.runtime;

store.ensureDir(L.logs);
// One file per day, kept 7 days and at most 50 MB (lib/log-files.js); every line names the version and this launch.
const RUN_ID = LogFiles.newRunId();
const log = LogFiles.createLogger(L.log, { fields: { v: PLUGIN.version || null, run: RUN_ID } });

/**
 * The platform the recorder records for. Development only (CALL_MD_DEV=1):
 * CALL_MD_QA_PLATFORM=darwin lets the app check (test/app-check.mjs) start a
 * recording and drive the window picker on Linux, with a stand-in for the
 * capture program. The rest of the app keeps the real platform.
 */
const QA_PLATFORM = process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_PLATFORM === 'darwin' ? 'darwin' : null;
const RECORD_PLATFORM = QA_PLATFORM || process.platform;
const RECORD_ARCH = QA_PLATFORM ? 'arm64' : process.arch;

/**
 * Whether this recorder records a window (lib/release.json). Development only
 * (CALL_MD_DEV=1): CALL_MD_WINDOW_RECORDING=1 turns it on, for the app check
 * and for trying a capture program that can record one.
 */
const WINDOW_ON = WINDOW_RECORDING || (process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_WINDOW_RECORDING === '1');

// Windows has no starter that checks what the app may run (macOS has boot/boot.js and its fuses):
// a debugging port or the inspector would let another program drive the recorder. Development only.
const refused = Startup.refusedSwitch({ argv: process.argv, execArgv: process.execArgv, env: process.env, platform: process.platform });
if (refused) {
  log('warn', 'refused to start with a debugging switch (set CALL_MD_DEV=1 for development)', { switch: refused.split('=')[0] });
  app.exit(1);
  process.exit(1);
}

/**
 * The internal name, never shown: Electron names what protects safeStorage's
 * key after it when the app starts. Windows still keeps the sign-in with
 * safeStorage (lib/credentials.js), and earlier versions on macOS made a
 * keychain item with this name ("call-md Safe Storage"), which this version
 * never asks for. It stays the same whatever the app is called, for Windows'
 * storage and for existing installs. Set before the app is ready, as
 * Electron reads it then.
 */
const KEYCHAIN_NAME = 'call-md';
app.setName(KEYCHAIN_NAME);
app.setPath('userData', path.join(DATA, 'electron'));

/** The system's certificates join Node's, for company networks that inspect TLS (see lib/startup.js). */
function trustSystemCertificates() {
  try {
    return Startup.trustSystemCertificates();
  } catch (error) {
    log('warn', 'could not add the system certificates', { error: String(error) });
    return 0;
  }
}
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=128');

const getSettings = () => loadSettings(L.settings);
function setSettings(patch) {
  const next = patchSettings(L.settings, patch);
  settingsChanged();
  return next;
}

// ------------------------------------------------------------- the SDK

let sdk = null;
let CaptureClient = null;
try {
  const rq = createRequire(path.join(RUNTIME, 'package.json'));
  sdk = rq('videodb');
  ({ CaptureClient } = rq('videodb/capture'));
} catch (error) {
  log('error', 'videodb SDK not found in the runtime folder', { runtime: RUNTIME, error: String(error) });
}

/**
 * The SDK and capture program this runtime has. What a recording learns about
 * recording a window (an older capture program cannot) holds for this key only,
 * so an update that brings a newer one makes the screen icon available again.
 */
const RUNTIME_KEY = (() => {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'node_modules', 'videodb', 'package.json'), 'utf8'));
    return `videodb ${meta.version}, capture ${require('./lib/release').captureVersion(meta.binaryConfig)}`;
  } catch {
    return null;
  }
})();

// ------------------------------------------------------- credentials

// For the app check: --memory-credentials keeps a sign-in in memory only.
// Nothing is written to disk, and it is gone at quit.
const MEMORY_CREDENTIALS = process.argv.includes('--memory-credentials');

/**
 * The VideoDB sign-in (auth.enc): see lib/credentials.js. On macOS and Linux it is encrypted with
 * Call.md's own key file and safeStorage is never called, so the keychain is never asked; Windows
 * encrypts it itself. A saved one that cannot be read asks the person to sign in again (below, at launch).
 */
const { credentials } = savedSignIns({ platform: process.platform, safeStorage: process.platform === 'win32' ? safeStorage : null, dataDir: DATA, memory: MEMORY_CREDENTIALS, log });
const SIGNED_OUT_TEXT = 'Sign in again. Call.md could not read the sign-in it saved on this computer.';

// ------------------------------------------------------------ the app

let tray = null;
let widget = null;
let settingsWin = null;
let auth = null;
let recorder = null;
// The chooser's pictures of each display and window (lib/previews.js): taken while it is open, sent to the controls only.
const previews = createPreviews({
  capturer: desktopCapturer,
  screen: { getAllDisplays: () => screen.getAllDisplays() },
  allowed: () => IS_MAC && systemPreferences.getMediaAccessStatus('screen') === 'granted',
});
function previewsFor(pill) {
  if (!pill || pill.kind !== 'window') return previews.clear();
  previews
    .capture(Array.isArray(pill.displays) ? pill.displays : [], Array.isArray(pill.windows) ? pill.windows : [])
    .then((pics) => sendWidget({ type: 'previews', previews: pics }))
    .catch(() => {});
}
let trayKey = '';
let trayImages = null;
const notifications = new Set();

/**
 * Opens a web page in the browser. Only https pages (plain http on this
 * computer, for local testing): a server can never make the browser open a
 * file or an app. fallback: where to go instead when the link is not one.
 */
function openWeb(url, fallback = null) {
  const target = isWebUrl(url) ? url : fallback && isWebUrl(fallback) ? fallback : null;
  if (!target) {
    log('warn', 'refused to open a link that is not a web page', { scheme: String(url || '').split(':')[0].slice(0, 20) });
    return Promise.resolve(false);
  }
  // Development only (CALL_MD_DEV=1): the app check runs without opening a browser on the computer it runs on.
  if (process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_NO_BROWSER === '1') {
    log('info', 'a web page would open here', { host: new URL(target).host });
    return Promise.resolve(true);
  }
  return shell.openExternal(target).then(
    () => true,
    (error) => {
      log('warn', 'could not open the browser', { error: String(error) });
      return false;
    }
  );
}

function nativeIcon(pngs, template = false) {
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 1, buffer: pngs.x1 });
  if (pngs.x2) image.addRepresentation({ scaleFactor: 2, buffer: pngs.x2 });
  if (template) image.setTemplateImage(true);
  return image;
}

/**
 * A system notification, titled Call.md; the body says what happened. A
 * click on the notification itself only brings up the floating controls
 * (with the question it is about); it never starts or stops a recording.
 * Only its buttons act.
 */
function notify({ body, onClick, actions, onAction }) {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: NAME,
      body,
      ...(actions && IS_MAC ? { actions: actions.map((text) => ({ type: 'button', text })) } : {}),
      ...(!IS_MAC && trayImages ? { icon: nativeImage.createFromBuffer(trayImages.app.x1) } : {}),
    });
    n.on('click', () => {
      showControls();
      if (onClick) onClick();
    });
    if (onAction) n.on('action', (_e, index) => onAction(index));
    n.on('close', () => notifications.delete(n));
    notifications.add(n);
    n.show();
  } catch (error) {
    log('warn', 'notification failed', { error: String(error) });
  }
}

/**
 * The recorder's notifications (it says the same on the controls itself).
 * When one is about the recorder's own question ("Meeting over?", a
 * permission), a click on it shows that question and does nothing else.
 */
function recorderNotify(n) {
  const aboutQuestion = Date.now() - lastRecorderPillAt < 1000;
  notify({ ...n, onClick: aboutQuestion ? null : n.onClick });
}

/** "⌥⇧R (Option+Shift+R)": the symbols and the keys spelled out, for people who do not read the symbols. */
function accelText(accel) {
  return keyText(accel, process.platform);
}

// ------------------------------------------------------------- widget
//
// The controls start at the bottom centre of the screen and stay wherever
// they are dragged. The page reports the size of the bar and of the panel
// above it; ui/layout.js sizes the window to fit and keeps the bar exactly
// where it is while captions, messages and questions open and close.

const BOTTOM_GAP = 8; // between the window and the dock or taskbar
let anchor = null; // where the bar is: { x: centre, bottom: lower edge plus the margin } in screen points
let parts = { bar: { width: 240, height: 50 }, panel: null };
let layout = null;
let dragging = false;
let dragGrip = null; // during a drag: where the pointer holds the bar, from the bar's top left
let widgetTakesClicks = false; // whether the controls window takes clicks now (the pointer is over the bar or a panel)
let widgetReady = false;
let widgetQueue = []; // short messages sent before the page could take them
let contentProtected = true;

function widgetShown() {
  return Boolean(widget && !widget.isDestroyed() && widget.isVisible());
}

const sendWidget = (msg) => {
  if (!widget || widget.isDestroyed()) return;
  if (!widgetReady) {
    // State, the question and the layout are sent again once the page is ready; short messages wait for it.
    if (msg.type === 'flash') widgetQueue = [...widgetQueue, msg].slice(-20);
    return;
  }
  widget.webContents.send('widget', msg);
};

function defaultAnchor() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: Math.round(wa.x + wa.width / 2), bottom: wa.y + wa.height - BOTTOM_GAP };
}

/**
 * The saved place, while its display is connected. A Dock or taskbar that
 * now covers that spot does not send the controls to another display:
 * place() nudges them into the work area of the same one.
 */
function savedAnchor() {
  const a = (getSettings().widget || {}).anchor;
  if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.bottom)) return null;
  const y = a.bottom - Layout.MARGIN;
  const onDisplay = screen.getAllDisplays().some(({ bounds: b }) => a.x >= b.x && a.x <= b.x + b.width && y > b.y && y <= b.y + b.height + 1);
  return onDisplay ? a : null;
}

function workAreaFor(a) {
  return screen.getDisplayNearestPoint({ x: Math.round(a.x), y: Math.round(a.bottom - Layout.MARGIN - 1) }).workArea;
}

// The window keeps room for the largest panel from the start (the ⋮ list, about 505 high, and up to 150 more
// during a call with its People group of four; 520
// wide also holds the widest bar), and for anything larger once shown, so the window never resizes while
// the controls change: on macOS a resize draws the old frame at the new position for one frame, and the
// panel's and the bar's transitions would resize it on every frame. The room left empty lets clicks
// through to the app behind (setIgnoreMouseEvents, widget.js 'hit').
// 720 wide: the ⋮ list with Recent calls (560) hangs from the bar's right end, which takes 2 × 560 − the bar's width
// (widget.js reportSize; at most 720, see 'size').
const PANEL_ROOM = { width: 720, height: 700 };
let reservedPanel = { ...PANEL_ROOM };

function computeLayout() {
  if (parts.panel) {
    reservedPanel = reservedPanel
      ? { width: Math.max(reservedPanel.width, parts.panel.width), height: Math.max(reservedPanel.height, parts.panel.height) }
      : { ...parts.panel };
  }
  return Layout.place({ anchor, area: workAreaFor(anchor), bar: parts.bar, panel: reservedPanel || parts.panel, content: parts.panel });
}

function sendLayout() {
  if (layout) sendWidget({ type: 'layout', layout: { h: layout.h, v: layout.v, barSide: layout.barSide, panelSide: layout.panelSide, room: layout.room } });
}

function placeWidget() {
  if (!widget || widget.isDestroyed() || dragging) return;
  const before = widget.getBounds();
  layout = computeLayout();
  const b = layout.bounds;
  if (b.x === before.x && b.y === before.y && b.width === before.width && b.height === before.height) {
    sendLayout(); // the bar moved inside the window (a transition), the window did not
    return;
  }
  // Growing: move the parts first, then the window; shrinking: the other way round. The bar holds still either way.
  const growing = layout.bounds.width * layout.bounds.height >= before.width * before.height;
  if (growing) sendLayout();
  widget.setBounds(layout.bounds);
  if (!growing) sendLayout();
}

/** The controls stay out of screen shares and screenshots unless Settings says otherwise. */
function applyContentProtection() {
  contentProtected = getSettings().controls_in_screen_share !== true;
  if (widget && !widget.isDestroyed()) widget.setContentProtection(contentProtected);
  if (cardWin) cardWin.applyContentProtection();
}

/**
 * Windows: the controls let clicks through and hear the pointer through Electron's low-level mouse
 * hook (setIgnoreMouseEvents with forward). Windows drops such a hook without a word, as after a
 * Remote Desktop reconnect (seen on a test machine), and the controls then never take a click
 * again. Putting it back is harmless: the window lets clicks through all the while.
 */
const CLICK_HOOK_REARM_MS = 30_000;
function rearmClickThrough(why = 'timer') {
  if (!IS_WIN) return;
  // Electron keeps one hook for the whole app and removes it only when no window forwards the pointer,
  // so every forwarding window (the controls, the call card) goes off together, then on together.
  const windows = [];
  if (widget && !widget.isDestroyed()) windows.push(widget);
  const card = cardWin && cardWin.forwardingWindow();
  if (card) windows.push(card);
  if (!windows.length) return;
  for (const w of windows) w.setIgnoreMouseEvents(true); // forwarding off: the hook goes once none forwards
  for (const w of windows) w.setIgnoreMouseEvents(true, { forward: true }); // forwarding on: a new hook
  if (widget && !widget.isDestroyed() && widgetTakesClicks) widget.setIgnoreMouseEvents(false, { forward: true }); // the pointer is on the controls
  if (why !== 'timer') log('info', 'click hook re-armed', { why, windows: windows.length, displays: screen.getAllDisplays().map((d) => d.scaleFactor) });
}

function createWidget() {
  anchor = savedAnchor() || defaultAnchor();
  layout = computeLayout();
  widgetReady = false;
  typing = false;
  widget = new BrowserWindow({
    ...layout.bounds,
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
    focusable: false,
    // A native panel on macOS, as Record.md's floating windows: it shows on every desktop and over full-screen apps
    // without Electron switching Call.md's Dock icon off and on (Call.md is in the Dock since 2.0.2), which left the
    // controls behind on one desktop.
    ...(IS_MAC ? { type: 'panel' } : {}),
    // The window keeps room for the largest panel, so it is taller than the bar, and Electron on macOS stops a
    // window's top at the top of the screen: a drag once could not take the bar above about the bottom fifth.
    // Drags now place the window on screen at every step; this keeps any bounds placement asks for.
    enableLargerThanScreen: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'ui', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  applyContentProtection();
  // Clicks pass through the window's empty room to the app behind; the controls take them (see 'hit').
  widget.setIgnoreMouseEvents(true, { forward: true });
  widget.setAlwaysOnTop(true, 'floating');
  widget.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // Not among the windows in Mission Control: the controls are not a window to switch to. Set after the line above,
  // which sets the window's other Spaces behaviour.
  if (IS_MAC && typeof widget.setHiddenInMissionControl === 'function') widget.setHiddenInMissionControl(true);
  widget.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  widget.webContents.on('will-navigate', (e) => e.preventDefault());
  widget.webContents.on('did-start-loading', () => {
    widgetReady = false;
  });
  widget.webContents.on('render-process-gone', (_e, details) => {
    widgetReady = false;
    log('warn', 'the controls page stopped, reloading it', { reason: details && details.reason });
    setTimeout(() => widget && !widget.isDestroyed() && widget.webContents.reload(), 500);
  });
  widget.loadFile(path.join(__dirname, 'ui', 'widget.html'));
  widget.once('ready-to-show', () => {
    // "While recording" shows them only for a recording or a question (setup brings them up by itself).
    if (getSettings().widget.visible !== false && getSettings().widget.show !== 'recording') widget.showInactive();
    pushState();
  });
  // Windows: the session is ending (shut down, restart, sign out).
  widget.on('query-session-end', (e) => onSessionEnd(e, 'query'));
  widget.on('session-end', (e) => onSessionEnd(e, 'end'));
  widget.on('closed', () => {
    widget = null;
    widgetReady = false;
  });
}

// --------------------------------------------------------- questions
//
// Questions with buttons on the controls, each in its own slot (see
// lib/prompts.js): the recorder's (permission, "Meeting over?"), sign-in, a
// sign-in that failed, a meeting reminder, credits. The newest shows.

const questions = new Q.Questions();
let lastRecorderPillAt = 0; // when the recorder's own question last opened

let lastPillKind = null; // for the log: what the panel above the bar shows, when it changes

function renderPill(fresh) {
  // The calendar reminder shows in the call card at the top right, not here.
  const pill = questions.current(['reminder']);
  syncCalendarCard();
  // A card that closes and comes straight back is otherwise invisible in the log.
  const kind = pill ? `${pill.kind || 'question'}${pill.slot ? `:${pill.slot}` : ''}` : null;
  if (kind !== lastPillKind) {
    log('info', 'controls card', { shows: kind, was: lastPillKind });
    lastPillKind = kind;
  }
  sendWidget({ type: 'pill', pill });
  previewsFor(pill);
  if (!pill) hideWhenIdle();
  // A question with buttons needs the controls on screen.
  if (fresh && pill && widget && !widget.isDestroyed() && !widget.isVisible()) setWidgetVisible(true);
  // The keyboard is taken only once a text field is clicked (widget 'typing'), and let go when no card needs it:
  // switching it on macOS redraws the window, and doing it on every open and close flickered.
  if (!(pill && pill.kind === 'window')) allowTyping(false);
}

/**
 * The controls never take the keyboard, so typing stays in the meeting app.
 * The window picker has a search box: while it shows, a click there can take
 * the keyboard; once it closes, the controls let go of it again.
 */
let typing = false;
function allowTyping(on) {
  if (!widget || widget.isDestroyed() || on === typing) return;
  typing = on;
  try {
    widget.setFocusable(on);
    if (!on && widget.isFocused()) widget.blur();
  } catch (error) {
    log('warn', 'could not change whether the controls take the keyboard', { error: String(error) });
  }
}

function setPill(slot, pill) {
  questions.set(slot, pill);
  if (pill && slot === 'recorder') lastRecorderPillAt = Date.now();
  renderPill(Boolean(pill));
}

/** Rewords an open question in place (a reminder once the recording before it stops). */
function updatePill(slot, pill) {
  if (questions.update(slot, pill)) renderPill(false);
}

/** The recorder's questions arrive here (see Recorder deps.ui.pill). */
function onRecorderPill(p) {
  if (p && Q.isSignInPill(p, recorder ? recorder.status : null)) {
    askSignIn({ recording: true });
    return;
  }
  if (!p) {
    setPill('recorder', null);
    if (!auth || !auth.pending) setPill('signin', null);
    return;
  }
  setPill('recorder', Q.decoratePill(p, { platform: process.platform }));
}

/** The controls on screen, with whatever question is open. */
function showControls() {
  if (widget && !widget.isDestroyed()) setWidgetVisible(true);
  renderPill(false);
}

/**
 * When the floating controls show: every time call-md starts, when it is
 * opened again, when a recording starts, and with any question for the user.
 * Hiding them (the minus, or the menu) lasts until one of those.
 */
let lastStatus = 'idle';
let lastAccount = null;
let lastSignedIn = null;
let idleWaiters = [];
const live = (status) => status === 'recording' || status === 'paused';

// ------------------------------------------------------- the call card

/*
 * The call card at the top right (cardwin.js, lib/callcard.js): a call
 * another app started (capture 0.3.5's meeting-detected), a calendar meeting at its reminder time, and a call
 * that ended while recording. It only asks: nothing records until Record is pressed.
 */
let cardWin = null;
let callCards = []; // newest last
const notNow = new Map(); // app id -> until when "Not now" holds
let heldCall = null; // a detected call from an app that is not a known call app, waiting CC.holdMs before its card

function showCards() {
  if (cardWin) cardWin.show(callCards);
}

/** Forgets the detected call that waits for its card (signing out, quitting): it must not ask or record later. */
function dropHeldCall() {
  clearTimeout(heldCall);
  heldCall = null;
}

function putCard(card) {
  if (!card) return;
  callCards = [...callCards.filter((c) => c.id !== card.id), card];
  showCards();
}

function dropCard(match) {
  const before = callCards.length;
  callCards = callCards.filter((c) => !(typeof match === 'function' ? match(c) : c.id === match));
  if (callCards.length !== before) showCards();
}

/** The calendar reminder's card follows the reminder question (questions slot 'reminder'). */
function syncCalendarCard() {
  const r = questions.get('reminder');
  if (!r || !r.event || dndActive()) {
    dropCard((c) => c.kind === 'calendar');
    return;
  }
  const status = recorder ? recorder.status : 'idle';
  const card = CC.calendarCard(r.event, Date.now(), { busy: live(status) || status === 'stopping' });
  const was = callCards.find((c) => c.id === card.id);
  if (!was || JSON.stringify(was) !== JSON.stringify(card)) putCard(card);
  dropCard((c) => c.kind === 'calendar' && c.id !== card.id);
}

/** A meeting signal from the capture program (recorder.js onMeetingSignal). */
function onMeeting(signal, info) {
  if (quitting) return; // nothing is asked or recorded once Call.md is quitting
  // Noticed by the camera alone, the capture program names no app: the one in front then is most likely the call's.
  if (signal.kind === 'detected' && !signal.app && IS_MAC && !signal.guessed) {
    frontApp()
      .catch(() => null)
      .then((guess) => onMeeting({ ...signal, guess, guessed: true }, info));
    return;
  }
  // Not a known call app (dictation, a recorder…): the card waits until it has held the microphone a while.
  const hold = signal.held ? 0 : CC.holdMs(signal);
  if (hold) {
    clearTimeout(heldCall);
    heldCall = setTimeout(() => {
      heldCall = null;
      const status = recorder ? recorder.status : 'idle';
      onMeeting({ ...signal, held: true }, { ...(info || {}), busy: status !== 'idle' });
    }, hold);
    return;
  }
  if (signal.kind === 'ended' && heldCall) {
    clearTimeout(heldCall); // over before its card: nothing to ask, nothing to stop
    heldCall = null;
    return;
  }
  if (signal.kind === 'detected' && heldCall) {
    clearTimeout(heldCall); // a known call app took over
    heldCall = null;
  }
  const now = Date.now();
  // What the signal leads to is decided in lib/callcard.js (meetingStep); here it is carried out.
  const step = CC.meetingStep(signal, {
    settings: getSettings(),
    cards: callCards,
    dismissed: notNow,
    dnd: dndActive(now),
    status: recorder.status,
    info,
    events: signal.kind === 'detected' ? S.normalizeUpcoming(store.readJson(L.upcoming, {})) : [],
    now,
  });
  if (step.drop === 'ended') dropCard('ended');
  else if (step.drop === 'detected') dropCard((c) => c.kind === 'detected');
  for (const key of step.forget || []) notNow.delete(key);
  if (step.act === 'record') {
    log('info', 'recording a detected call automatically', { app: signal.app || null });
    recordAction('call-detected', { title: step.card.recordTitle, ...(step.card.eventId ? { eventId: step.card.eventId } : {}) });
  } else if (step.act === 'stop') {
    log('info', 'stopping: the call ended');
    recorder.stop('call_ended').catch(report);
  } else if (step.act === 'card') {
    putCard(step.card);
  }
}

function cardAction(card, id) {
  dropCard(card.id);
  if (card.kind === 'detected' && id === 'record') {
    if (recorder.status !== 'idle') return showControls();
    recordAction('call-card', { title: card.recordTitle, ...(card.eventId ? { eventId: card.eventId } : {}) });
  } else if (card.kind === 'calendar') {
    const r = questions.get('reminder');
    if (id === 'join' && r && r.event && r.event.link) openWeb(r.event.link); // checked as every link the app opens: a web page only
    answerReminder(card.eventId, 'go');
  } else if (card.kind === 'ended' && id === 'stop') {
    stopAction();
  }
}

function cardMenu(card, id) {
  if (id === 'settings') return openSettings({ tab: 'general', focus: 'detect-calls' });
  if (card.kind === 'calendar' && id === 'skip') return answerReminder(card.eventId, 'skip');
  dropCard(card.id);
  if (id === 'not-now') notNow.set(card.app || 'unknown', Date.now() + CC.DISMISS_MS);
  else if (id === 'mute' && card.app) saveFromSettings({ muted_apps: [...new Set([...(getSettings().muted_apps || []), card.app])] });
}

function cardExpired(card) {
  if (card.kind === 'calendar') return; // it stays for as long as the reminder does
  dropCard(card.id);
  if (CC.quietsApp(card)) notNow.set(card.app || 'unknown', Date.now() + CC.DISMISS_MS); // unanswered: not asked again soon
}
const BOTH_MUTED = 'Both sides are muted, so nothing is recorded or transcribed. Click either icon to unmute.';

function onRecorderState(snap) {
  const status = snap && snap.status;
  if (!status) return;
  const prev = lastStatus;
  lastStatus = status;
  if (status !== prev) {
    if (status === 'recording' && !live(prev) && widget && !widget.isVisible()) setWidgetVisible(true);
    // Starting a recording answers the reminder that was showing.
    if (prev === 'idle' && (status === 'starting' || status === 'signin')) setPill('reminder', null);
    // And a question about Claude and ChatGPT steps aside for the call. The menu has both.
    if (prev === 'idle' && status !== 'idle') setPill('connect', null);
    // So does setup, once a recording starts (a start that waits for sign-in keeps it: that is its Connect card).
    if (status !== 'idle' && status !== 'signin' && setupShowing()) setPill('setup', null);
    // Recording now: a permission question from an earlier try is out of date.
    if (status === 'recording' && !live(prev)) {
      const asked = questions.get('recorder');
      if (asked && asked.kind === 'permission') setPill('recorder', null);
    }
    // Resumed with both sides muted: nothing is being heard, say so again.
    const muted = snap.meeting && snap.meeting.muted;
    if (prev === 'paused' && status === 'recording' && muted && muted.me && muted.them) flash({ kind: 'hint', tag: 'Muted', text: BOTH_MUTED, ms: 8000 });
    // A recording start that waited for sign-in, and sign-in did not finish: why, and the ways forward.
    if (prev === 'signin' && status === 'idle' && !snap.signed_in && snap.last_error) guideSignIn(snap.last_error);
    // The recording was called off while the browser sign-in goes on: the question no longer promises a recording.
    if (prev === 'signin' && status === 'idle' && auth && auth.pending && !setupShowing()) updatePill('signin', Q.signInPill({ recording: false, viaConsole: auth.mode() === 'console' }));
    // A reminder that came during a recording asks the right question once it stops (and the other way round).
    const reminder = questions.get('reminder');
    if (reminder && live(prev) !== live(status) && reminder.event) updatePill('reminder', { ...Q.reminderPill(reminder.event, Date.now(), { busy: live(status) }), event: reminder.event });
    // "While recording": the controls go a few seconds after the recording is saved.
    if (status === 'idle' && prev !== 'idle') {
      hideWhenIdle();
      guideSignIn();
    }
    if (status === 'idle' && idleWaiters.length) {
      const waiting = idleWaiters;
      idleWaiters = [];
      setImmediate(() => waiting.forEach((go) => go())); // after this state change has been handled
    }
  }
  // Signed in or out (a recording start that signed in, a refused token): Settings shows it.
  if (Boolean(snap.signed_in) !== lastSignedIn) {
    const wasSignedIn = lastSignedIn === true;
    lastSignedIn = Boolean(snap.signed_in);
    // Signed out while running (a token refused, a sign-in that ran out): the Connect card says so at once.
    // (At launch, lastSignedIn is null: the launch itself shows setup.)
    if (lastSignedIn) setup.error = null;
    else if (wasSignedIn) setImmediate(() => guideSignIn());
    // Out of credits belonged to the account that was signed in: another account (or none) starts afresh.
    recorder.forgetCredits(lastSignedIn);
    settingsChanged();
  }
  // Out of credits before a recording: the question says why and opens billing. (During one, the recorder says so itself.)
  const account = (snap && snap.account) || null;
  if (account && !lastAccount && status === 'idle') setPill('credits', Q.creditsPill());
  if (!account && lastAccount) setPill('credits', null);
  lastAccount = account;
}

/** A short message on the controls: a live-agent alert, a coaching nudge or a hint. */
function flash(f) {
  const msg = typeof f === 'string' ? { kind: 'alert', tag: 'Live agent', text: f } : f;
  // { slot, clear: true }: the message in that slot goes (what it said is no longer so).
  if (msg && msg.clear && msg.slot) {
    sendWidget({ type: 'flash-clear', slot: msg.slot });
    return;
  }
  if (!msg || !msg.text) return;
  const route = Q.routeFlash(msg.kind || 'alert', widgetShown());
  if (route === 'drop') return;
  // Signed out, setup's card stays on the controls and a message would wait behind it unseen: it goes to a notification.
  if (auth && !auth.status().signedIn && setupShowing()) {
    notify({ body: msg.tag ? `${msg.tag}: ${msg.text}` : msg.text });
    return;
  }
  if (route === 'notify') {
    notify({ body: msg.tag ? `${msg.tag}: ${msg.text}` : msg.text });
    return;
  }
  sendWidget({ type: 'flash', flash: msg });
}

/** A live transcript line, final or still being spoken, for the caption strip. */
function caption(c) {
  if (c && c.text) sendWidget({ type: 'caption', caption: c });
}

function setWidgetVisible(visible) {
  setSettings({ widget: { visible } });
  if (!widget || widget.isDestroyed()) return;
  if (visible) widget.showInactive();
  else widget.hide();
  pushState();
  refreshTray(true);
}

// ------------------------------------------------------------ the ⋯ list

/** Open at Login works for the installed app only: a development copy would register Electron itself. */
function loginItem() {
  if (!INSTALLED) return { available: false, on: false };
  try {
    return { available: true, on: Boolean(app.getLoginItemSettings().openAtLogin) };
  } catch {
    return { available: false, on: false };
  }
}

/** What the ⋯ list shows. */
function optionsState() {
  const s = getSettings();
  const login = loginItem();
  return { show: s.widget.show === 'recording' ? 'recording' : 'always', captions: s.captions !== false, coaching: s.coaching !== false, names: s.speaker_names !== false, share: s.controls_in_screen_share === true, openAtLogin: login.on, loginAvailable: login.available };
}

function setOption(key, value) {
  if (key === 'show') {
    const show = value === 'recording' ? 'recording' : 'always';
    setSettings({ widget: { show } });
    log('info', 'controls show', { show });
    if (show === 'recording') hideWhenIdle({ delayMs: 1500 });
  } else if (key === 'captions') setCaptions(Boolean(value));
  else if (key === 'coaching' || key === 'share') saveFromSettings(key === 'coaching' ? { coaching: Boolean(value) } : { controls_in_screen_share: Boolean(value) });
  else if (key === 'names') saveFromSettings({ speaker_names: Boolean(value) });
  else if (key === 'login') {
    if (!loginItem().available) return;
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(value) });
    } catch (error) {
      report(error);
    }
  } else return;
  settingsChanged();
  pushState();
}

function optionAction(id) {
  if (id === 'recent') {
    const items = recentCallsMenuItems(menuState());
    buildMenu(items, 'widget').popup({ window: widget });
  } else if (id === 'settings') openSettings();
  else if (id === 'feedback') exportDiagnostics();
  else if (id === 'about') openSettings({ tab: 'about' });
  else if (id === 'coach') openSettings({ tab: 'coach' });
  else if (/^(ask|connect)-(claude|chatgpt)$/.test(id)) {
    const [verb, which] = id.split('-');
    if (verb === 'ask') askIn(which);
    else connectAssistant(which, { from: 'ask' });
  }
  else if (id === 'hide') {
    setWidgetVisible(false);
    // The first time only: where Call.md went.
    if (!(getSettings().tips || {}).hidden_told) {
      setSettings({ tips: { hidden_told: true } });
      notify({ body: `Call.md is still running. Open the controls from its ${IS_MAC ? 'menu bar' : 'tray'} icon.` });
    }
  }
  else if (id === 'quit') requestQuit({ fromMenu: true });
}

/**
 * "While recording" in the ⋯ list: when nothing is recording and no question needs the controls,
 * they go (without saving them as hidden: the next recording, question or Show brings them back).
 */
let hideWhenIdleTimer = null;
function hideWhenIdle({ delayMs = 5000 } = {}) {
  clearTimeout(hideWhenIdleTimer);
  if (getSettings().widget.show !== 'recording') return;
  hideWhenIdleTimer = setTimeout(() => {
    if (getSettings().widget.show !== 'recording') return;
    if (!recorder || recorder.status !== 'idle' || questions.current()) return;
    if (widget && !widget.isDestroyed() && widget.isVisible()) {
      widget.hide();
      pushState();
      refreshTray(true);
    }
  }, delayMs);
}

function setCaptions(on) {
  setSettings({ captions: Boolean(on) });
  pushState();
  refreshTray(true);
}

function pushState() {
  if (!recorder || !auth) return;
  const m = recorder.m;
  sendWidget({
    type: 'state',
    state: {
      status: recorder.status,
      elapsedMs: m && m.clock ? m.clock.elapsedMs(Date.now()) : 0,
      // The recording's longest length (Settings plus every Keep going): the timer says how much is left near the end.
      limitMs: m && m.limit ? recorder.limitMs(m) : null,
      running: recorder.status === 'recording',
      blocked: Boolean(recorder.account),
      signedIn: auth.status().signedIn,
      captions: getSettings().captions !== false,
      sounds: getSettings().sounds === true, // a short sound as a recording starts and stops (widget.js)
      title: m ? m.title : null,
      askUntil: askableUntil(),
      askLive: Boolean(m && m.dir),
      assistants: assistantRoutes(), // Ask's two routes: Claude and ChatGPT, each with its state
      askDefault: (getSettings().assistants || {}).default || null, // chosen once: Ask opens it directly
      muted: m && m.muted ? { ...m.muted } : { me: false, them: false },
      nextMuted: recorder.nextMuted ? { ...recorder.nextMuted } : { me: false, them: false }, // switched off before a recording
      micSilent: Boolean(m && m.notices && m.notices.MIC_SILENT && !m.muted.me),
      options: optionsState(), // the ⋯ list on the controls // the recorder hears silence from the microphone: a dot on its button
      storageLeftMs: m ? recorder.storageLeftMs(m) : null, // the disk nearly full: the bar says the minutes left
      // The screen icon: whether it shows, on or off, the app's name and the window's state, never a title.
      screen: recorder.screenView(),
      transcript: Boolean(m && m.transcriptLive),
      // Speaker names: the other side's people, and whether the transcript names them (labels on and the switch on).
      people: recorder.peopleView(),
      talkMe: recorder.myTalkSec(), // your talk time, for the People panel's shares
      names: Boolean(m && m.labelled && m.labelled.them) && getSettings().speaker_names !== false,
      keys: { record: accelText(activeKeys.record), stop: accelText(activeKeys.stop) },
      visible: widgetShown(),
      platform: process.platform,
      trayName: TRAY_NAME,
    },
  });
}

// ---------------------------------------------------------------- ask

// Ask's routes (lib/assistants.js): which desktop apps are installed is looked up at most once a minute.
let installedCache = { at: 0, ids: [] };
function installedNow() {
  if (IS_LINUX) return []; // neither has a Linux app, and the protocol lookup there runs xdg-mime on the main thread
  if (Date.now() - installedCache.at > 60_000) {
    installedCache = { at: Date.now(), ids: installedAssistants({ platform: process.platform, home: os.homedir(), protocolApp: (url) => app.getApplicationNameForProtocol(url) }) };
  }
  return installedCache.ids;
}
/** Looked up again now (after a sign-in), not from the minute's cache. */
function installedFresh() {
  installedCache.at = 0;
  return installedNow();
}
function assistantRoutes() {
  const saved = getSettings().assistants || {};
  return askRoutes({ saved, installed: installedNow(), surface: saved.surface === 'web' ? 'web' : 'app' });
}
/**
 * The call Ask is about, as VideoDB names it: the one recording now, else the last one (this run's, or the newest
 * in the meetings folder). { collectionId, sessionId, streams: { me, them }, startedAt }, or null before any call.
 */
function askCall() {
  const m = recorder.m;
  let info = m && m.live ? m.info : null;
  if (!info) {
    const last = recorder.lastMeeting;
    const newest = !last ? (recorder.recentCalls(1) || [])[0] : null;
    const dir = last ? last.dir : newest ? P.meetingDir(DATA, newest.id) : null;
    info = dir ? store.readJson(path.join(dir, 'info.json'), null) : null;
  }
  if (!info) return null;
  return { collectionId: info.collection_id || null, sessionId: info.capture_session_id || null, streams: info.rtstreams || {}, startedAt: info.started_at || null };
}

/** Ask's assistant changed: the controls' Ask and ⋮ list, and the menus, follow at once. */
function aiChanged() {
  pushState();
  refreshTray(true);
}
/** The assistant connected through Call.md: Ask's default, once its Connect was clicked (opened) or confirmed (setup). */
function connectedAssistant() {
  const saved = getSettings().assistants || {};
  const use = saved.default === 'claude' || saved.default === 'chatgpt' ? saved.default : null;
  const state = use && (saved[use] === 'opened' || saved[use] === 'setup') ? saved[use] : null;
  if (!state) return { use: null };
  const other = use === 'claude' ? 'chatgpt' : 'claude';
  return { use, state, other, otherState: saved[other] === 'setup' || saved[other] === 'opened' ? saved[other] : 'none' };
}

/**
 * Ask in Claude or ChatGPT: a new chat about the meeting running now (or the last one), in the desktop app
 * when installed, else the web. The question names no ids; it says how to add VideoDB if it is missing there.
 */
function askIn(id, { check = false } = {}) {
  const route = assistantRoutes().find((r) => r.id === id);
  if (!route) return;
  // The one chosen stays the default: Ask opens it at once from now on (Settings, Ask changes it). Asked (or checked)
  // after Connect: taken as connected, the same from every place Ask is (the question says how to add VideoDB if missing).
  const promote = (getSettings().assistants || {})[id] === 'opened' ? { [id]: 'setup' } : {};
  setSettings({ assistants: { default: id, ...promote } });
  aiChanged();
  // The call's ids, so the chat can prove it sees the account Call.md records into; and where to connect if it can't.
  const call = askCall();
  const connectUrl = SERVERS[id] || null;
  const question = check ? checkQuestion({ call, connectUrl }) : askQuestion({ live: Boolean(recorder.m && recorder.m.live), call, connectUrl });
  // Settings, Ask: the app (when installed) or the web.
  const inApp = route.opens === 'app';
  const link = askLink({ id, question, app: inApp });
  if (link.copy) {
    try {
      clipboard.writeText(link.copy);
    } catch (error) {
      log('warn', 'could not copy the question', { error: String(error) });
    }
  }
  log('info', 'ask', { assistant: id, app: route.app, live: Boolean(recorder.m && recorder.m.live) });
  // ChatGPT's Mac app is opened itself (its link scheme changed); the question waits on the clipboard.
  const appFile = link.copy && inApp ? assistantAppPath({ id }) : null;
  if (appFile) shell.openPath(appFile).then((problem) => problem && openWeb(link.web));
  else shell.openExternal(link.url).catch(() => openWeb(link.web));
  const opening = check ? 'Asking which VideoDB account it sees.' : 'Opening a chat about this call.';
  flash({ kind: 'hint', tag: route.name, text: link.copy ? 'Question copied. Paste it in a new chat.' : opening, ms: 8000 });
}
// The bar's Ask shows during a call and for an hour after it (it opens Claude or ChatGPT, askIn).
const ASK_AFTER_MS = 60 * 60 * 1000;

/**
 * Recording (once its folder exists): always. Starting or waiting for
 * sign-in: no Ask yet. Idle: until an hour after the last meeting ended.
 * Milliseconds since the epoch.
 */
function askableUntil() {
  if (recorder.m && recorder.m.dir) return Number.MAX_SAFE_INTEGER;
  if (recorder.status === 'starting' || recorder.status === 'signin') return 0;
  const last = recorder.lastMeeting;
  return last && last.dir ? Date.parse(last.ended_at || 0) + ASK_AFTER_MS : 0;
}

// ------------------------------------------------------ record and stop

/** Runs a recorder action; a refusal or a failure reads on the controls. */
async function act(promise, what) {
  try {
    const r = await promise;
    // "Turn on the microphone or the computer audio" is about the next recording's switches: it shares their note's slot, so turning one on clears it.
    if (r && r.ok === false && r.message && !/^Nothing is recording/.test(r.message) && r.status !== 'insufficient_credit') flash({ kind: 'hint', text: r.message, ms: 8000, ...(r.status === 'nothing' ? { slot: 'next-recording' } : {}) });
    return r;
  } catch (error) {
    report(error);
    flash({ kind: 'hint', text: `Could not ${what}. Try again.`, ms: 8000 });
    return null;
  }
}

/** The microphone, asked by Call.md when macOS has never been asked (setup skipped). Never blocks a refusal: the recorder says what to do. */
async function askMicrophoneFirst() {
  if (!IS_MAC) return;
  try {
    if (systemPreferences.getMediaAccessStatus('microphone') !== 'not-determined') return;
    const allowed = await systemPreferences.askForMediaAccess('microphone');
    log('info', 'asked for the microphone before recording', { allowed });
  } catch (error) {
    log('warn', 'asking for the microphone failed', { error: String(error) });
  }
}

function startRecording(opts) {
  const r = recorder.start(opts);
  if (r && r.ok === false && r.message && r.status !== 'insufficient_credit') flash({ kind: 'hint', text: r.message, ms: 9000 });
  return r;
}

/** Starts once nothing is starting, recording or saving any more (at most 30 seconds from now). */
function startWhenIdle(opts, timeoutMs = 30_000) {
  if (recorder.status === 'idle' && !recorder.m && !recorder.startPromise) return Promise.resolve(startRecording(opts));
  return new Promise((resolve) => {
    const go = () => {
      clearTimeout(timer);
      resolve(startRecording(opts));
    };
    const timer = setTimeout(() => {
      idleWaiters = idleWaiters.filter((f) => f !== go);
      resolve(null);
    }, timeoutMs);
    idleWaiters.push(go);
  });
}

/**
 * Out of credits: the balance is checked again first (credits may have been
 * added since); the billing page opens only if it is still empty.
 */
async function creditsBack() {
  let r = null;
  if (typeof recorder.recheckCredits === 'function') {
    try {
      r = await recorder.recheckCredits();
    } catch (error) {
      report(error);
    }
  }
  if (r && r.ok) {
    setPill('credits', null);
    return true;
  }
  const url = (r && r.console_url) || (recorder.account && recorder.account.console_url) || BILLING_URL;
  openWeb(url, BILLING_URL);
  flash({ kind: 'hint', tag: 'Credits', text: 'Still out of credits. Add them on the billing page, then record.', ms: 10000 });
  return false;
}

/**
 * The round button, the record shortcut and Start recording in the menus:
 * record, pause or resume. One press at a time, in order, so two quick
 * presses pause and then resume. Returns what it did.
 */
let mainChain = Promise.resolve();
const CHAIN_WAIT_MS = 15_000; // a press that hangs never blocks the next one for longer than this
function recordAction(source, extra = {}) {
  const previous = Promise.race([mainChain, new Promise((resolve) => setTimeout(resolve, CHAIN_WAIT_MS).unref())]);
  const run = previous.then(() => recordActionNow(source, extra)).catch((error) => {
    report(error);
    return null;
  });
  mainChain = run;
  return run;
}

async function recordActionNow(source, extra = {}) {
  const status = recorder.status;
  const done = (r) => Boolean(r) && r.ok !== false;
  if (status === 'recording') return done(await act(recorder.pause(), 'pause the recording')) ? 'pause' : null;
  if (status === 'paused') return done(await act(recorder.resume(), 'resume the recording')) ? 'resume' : null;
  if (status === 'signin') {
    // The sign-in tab was closed: open the same page again.
    auth.signIn({ reopen: true }).catch(() => {});
    askSignIn({ recording: true });
    return 'signin';
  }
  if (status !== 'idle') return null; // starting or saving: one thing at a time
  if (!auth.status().signedIn) {
    startSignIn();
    return 'signin';
  }
  if (recorder.account && !recorder.m && !(await creditsBack())) return 'billing';
  // Recording while a reminder asks: it is that meeting.
  const reminder = questions.get('reminder');
  const eventId = extra.eventId || (reminder && Q.reminderLive(reminder, Date.now()) ? reminder.eventId : undefined);
  if (reminder) setPill('reminder', null);
  // macOS asks for the microphone on behalf of Call.md itself, before anything records, as Record.md does:
  // asked by the capture program instead, the question would come once the recording had begun.
  await askMicrophoneFirst();
  const r = startRecording({ source, ...(eventId ? { eventId } : {}), ...(extra.title && !eventId ? { title: extra.title } : {}) });
  return r && r.ok !== false ? 'start' : null;
}

/**
 * Record's count-in on the controls (widget.js). Asked before it starts: a missing permission on a Mac opens
 * the Permissions card instead of counting down to a start that would fail. Known while it runs, so Stop
 * (the shortcut, the menu) calls it off. While it counts, the start's first steps begin (Recorder.warmStart);
 * go: it reached zero and the start follows, which takes them over.
 */
let counting = false;
function countIn(phase, go = false) {
  if (phase === 'end') {
    counting = false;
    if (recorder) recorder.coolStart({ go: go === true });
    return { ok: true };
  }
  if (IS_MAC && auth && auth.status().signedIn && !permissionsReady()) {
    setup.step = 1;
    showControls();
    showSetup();
    return { ok: false };
  }
  counting = true;
  if (recorder && auth && auth.status().signedIn) recorder.warmStart().catch((error) => log('warn', 'warming up the start failed', { error: String(error) }));
  return { ok: true };
}

/** The square button, the stop shortcut and Stop recording or Cancel in the menus. */
function stopAction() {
  // A recording that started another way during the count (the shortcut, the call card) ends the count-in.
  if (counting && (recorder.m || recorder.startPromise)) counting = false;
  if (counting) {
    counting = false;
    sendWidget({ type: 'count-cancel' });
    return 'cancel';
  }
  if (recorder.status === 'signin') {
    cancelSignIn();
    return 'cancel';
  }
  if (recorder.m || recorder.startPromise) {
    act(recorder.stop('user'), 'stop the recording');
    return recorder.status === 'starting' ? 'cancel' : 'stop';
  }
  return null;
}

/**
 * Restart this recorder. macOS applies a newly granted Screen & System Audio
 * Recording permission only after the app restarts; there the starter inside
 * the app finds the recorder. Windows starts the copy launch.json names.
 */
function restartApp() {
  const status = recorder.status;
  if (status === 'idle' && recordingNotReady()) {
    flash({ kind: 'hint', tag: NAME, text: 'Your recording is still processing. Restart once it is ready.', ms: 6000 });
    return;
  }
  if (status !== 'idle') {
    const text =
      status === 'stopping'
        ? 'Wait until the recording is saved, then restart.'
        : status === 'starting' || status === 'signin'
          ? 'Wait until the recording starts, or cancel it, then restart.'
          : 'Stop the recording first, then restart.';
    flash({ kind: 'hint', tag: NAME, text, ms: 6000 });
    return;
  }
  log('info', 'restarting at the user\'s request');
  if (IS_WIN) app.relaunch({ execPath: process.execPath, args: Startup.relaunchArgs(DATA, { self: __filename, runtime: RUNTIME }) });
  else app.relaunch();
  quitApp();
}

const SETTINGS_PANES = {
  'screen-capture': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
};

function openPrivacySettings(kind) {
  if (IS_MAC) shell.openExternal(SETTINGS_PANES[kind] || SETTINGS_PANES['screen-capture']);
  else shell.openExternal('ms-settings:privacy-microphone');
}

/** A reminder answered from its question or its notification: record it, or skip it. */
function answerReminder(eventId, choice) {
  const pill = questions.get('reminder');
  const open = pill && pill.eventId === eventId ? pill : null;
  if (open) setPill('reminder', null);
  if (choice === 'skip') return;
  // A notification answered after its meeting's late window: just show the controls.
  if (!open || !Q.reminderLive(open, Date.now())) {
    showControls();
    return;
  }
  if (recorder.m || recorder.startPromise) {
    act(recorder.stop('user'), 'stop the recording').then(() => startWhenIdle({ eventId, source: 'reminder' }));
    return;
  }
  startWhenIdle({ eventId, source: 'reminder' });
}

function onPillAction(id, slot) {
  const pill = (slot && questions.get(slot)) || questions.current();
  if (!pill) return;
  if (id === 'dismiss' && pill.slot === 'setup') {
    // Welcome and Connect stay until the person signs in.
    if (auth.status().signedIn) closeSetup();
  } else if (id.startsWith('setup-')) {
    Promise.resolve(setupAction(id)).catch(report);
  } else if (id === 'dismiss') {
    setPill(pill.slot, null);
    // The recorder's own question (the length warning): it knows it was closed, and the stop still comes.
    if (pill.slot === 'recorder') recorder.dismissAsk();
  } else if (id === 'extend') {
    act(Promise.resolve(recorder.extendLimit()), 'keep recording');
  } else if (id === 'record' || id === 'switch') {
    answerReminder(pill.eventId, 'go');
  } else if (id === 'skip') {
    answerReminder(pill.eventId, 'skip');
  } else if (id === 'stop') {
    act(recorder.stop('ended'), 'stop the recording');
  } else if (id === 'keep') {
    recorder.keepGoing();
  } else if (id === 'settings') {
    openPrivacySettings(pill.permission);
  } else if (id === 'restart') {
    setPill('recorder', null);
    restartApp();
  } else if (id === 'billing') {
    openWeb((recorder.account && recorder.account.console_url) || BILLING_URL, BILLING_URL);
    setPill('credits', null);
  } else if (id === 'signin-reopen') {
    if (auth.pending) auth.signIn({ reopen: true }).catch(() => {});
    else startSignIn();
  } else if (id === 'signin-cancel') {
    cancelSignIn();
  } else if (id === 'signin-paste') {
    pasteApiKey({ from: 'controls' }).catch(report);
  } else if (id === 'cancel' && pill.kind === 'window' && pill.mode && pill.mode !== 'start') {
    recorder.answerWindow({ cancel: true }); // the window picker before or during a call: nothing changes
  } else if (id === 'cancel') {
    stopAction(); // a start (or the sign-in it waits for) is called off
  } else if (id === 'pick-window' || id === 'keep-audio' || id === 'screen-off' || id === 'screen-on') {
    // The recorder's question about the window: Pick another window, Keep audio only, or turn the screen off or on.
    act(recorder.screenAction({ 'pick-window': 'pick', 'keep-audio': 'keep', 'screen-off': 'off', 'screen-on': 'on' }[id]), 'change the window');
  } else if (id === 'connect-claude' || id === 'connect-chatgpt') {
    connectAssistant(id === 'connect-chatgpt' ? 'chatgpt' : 'claude', { from: pill.slot === 'setup' ? 'setup' : 'controls' });
  }
  // A card closed while signed out: setup's card comes back, so the controls never stand there with no way forward.
  guideSignIn();
}

/** What the menus need to know, in one place (see lib/menus.js). */
function menuState() {
  const snap = recorder.snapshot();
  const account = auth.status();
  const settings = getSettings();
  return {
    status: snap.status,
    title: snap.meeting ? snap.meeting.title : null,
    // During a recording what is muted; before one, what the next recording leaves out (the bar's switches).
    muted: snap.meeting && snap.meeting.muted ? { ...snap.meeting.muted } : { ...(recorder.nextMuted || { me: false, them: false }) },
    ai: connectedAssistant(), // Claude and ChatGPT first in the menus: Connect until one is, then Ask
    signedIn: Boolean(account.signedIn),
    signingIn: Boolean(auth.pending),
    email: account.email || null,
    outOfCredits: Boolean(snap.account),
    widgetVisible: settings.widget.visible !== false,
    captions: settings.captions !== false,
    hasFinishedMeeting: Boolean(recorder.latestFinishedMeetingId()),
    recentCalls: recorder.recentCalls(5), // Recent Calls ▸ (the menus say Today or a weekday against the time they are built)
    keys: { record: activeKeys.record, stop: activeKeys.stop },
    creditsUrl: (snap.account && snap.account.console_url) || BILLING_URL,
    sending: snap.sending || null, // a recording file on its way to VideoDB
    mcp: { url: SERVERS.connector, docs: SERVERS.mcpDocs || null }, // the menu's "VideoDB MCP server" section
    updates: Boolean(updater), // Help ▸ Check for Updates…
  };
}

// Where Claude's own help sends people to add a connector by its address. Only a team test build needs it.
const CLAUDE_CONNECTORS_URL = 'https://claude.ai/customize/connectors';
const ASSISTANTS = { claude: 'Claude', chatgpt: 'ChatGPT' };

/**
 * "Connect VideoDB to Claude…" and "Connect VideoDB to ChatGPT…" (the menus
 * and the question on the controls): opens the page where the person adds
 * VideoDB to that assistant. Call.md has no plugin or connector of its own.
 * VideoDB's is how Claude and ChatGPT work with the recordings, under the
 * account the person is signed in with here. Nothing is sent anywhere: a web
 * page opens.
 *
 * A team test build keeps its recordings on VideoDB's test servers, which
 * those pages do not reach. There the test connector's address is copied, and
 * for Claude the page where a connector is added by its address opens.
 */
function connectAssistant(which, { from = 'menu' } = {}) {
  const id = which === 'chatgpt' ? 'chatgpt' : 'claude';
  const name = ASSISTANTS[id];
  log('info', 'connect VideoDB', { assistant: id, from, servers: SERVERS.name });
  // A test build has no ChatGPT page that reaches its recordings: nothing is saved, so nothing offers Ask in ChatGPT.
  const reachable = Boolean(SERVERS[id]) || id === 'claude';
  // Ask's route: opened until the person says it is set up; the one chosen becomes Ask's default.
  if (reachable) {
    if ((getSettings().assistants || {})[id] !== 'setup') setSettings({ assistants: { [id]: 'opened' } });
    setSettings({ assistants: { default: id } });
    aiChanged();
  }
  setPill('connect', null);
  // Opened once: Call.md does not ask about it again by itself.
  const saved = getSettings().connect || {};
  if (!saved.opened) setSettings({ connect: { opened: true } });
  // From setup's Ready card the answer goes on the card itself: a message would wait behind it.
  const say = (f) => {
    if (from === 'setup' && setupShowing()) {
      setup.note = f.text;
      refreshSetup();
    } else flash(f);
  };
  const url = SERVERS[id];
  if (url) {
    say({ kind: 'hint', tag: name, text: `Connect VideoDB in ${name} with the account you use in Call.md.`, ms: 10000 });
    return openWeb(url);
  }
  try {
    clipboard.writeText(SERVERS.connector);
  } catch (error) {
    log('warn', 'could not copy the connector address', { error: String(error) });
  }
  if (id === 'claude') {
    say({
      kind: 'hint',
      tag: 'Claude',
      text: 'Connector address copied. In Claude, add a custom connector and paste it.',
      ms: 20000,
    });
    return openWeb(CLAUDE_CONNECTORS_URL);
  }
  say({
    kind: 'hint',
    tag: 'ChatGPT',
    text: "ChatGPT can't reach these recordings yet. Connector address copied for Claude.",
    ms: 20000,
  });
  return Promise.resolve(false);
}

/**
 * "1. Copy the address" in the menu's "VideoDB MCP server" section: for an AI
 * app other than Claude and ChatGPT. The address goes on the clipboard, and
 * one notification confirms it with the two steps that follow, since the menu
 * has closed by then. Nothing about the MCP server shows on the floating
 * controls. Nothing is sent anywhere.
 */
function copyMcpAddress({ from = 'menu' } = {}) {
  log('info', 'copied the MCP server address', { from, servers: SERVERS.name });
  let copied = true;
  try {
    clipboard.writeText(SERVERS.connector);
  } catch (error) {
    copied = false;
    log('warn', 'could not copy the MCP server address', { error: String(error) });
  }
  const start = copied ? `Copied the VideoDB MCP server's address: ${SERVERS.connector}.` : `The VideoDB MCP server's address is ${SERVERS.connector}.`;
  notify({ body: `${start} Add it in your AI app as a remote MCP server, then sign in with the VideoDB account you use in Call.md.` });
}

/** "Setup steps for each app…": VideoDB's page with the steps for Cursor, Claude Code and the others. A release only. */
function openMcpSteps({ from = 'menu' } = {}) {
  log('info', 'MCP setup steps', { from });
  if (!SERVERS.mcpDocs) return Promise.resolve(false);
  return openWeb(SERVERS.mcpDocs);
}

/**
 * "Paste key" on the sign-in question: the person signed in to VideoDB in the
 * browser and copied their API key there. One click hands it to Call.md, so
 * the key is never typed or shown. The clipboard is read only on this click.
 * A key that worked is taken off the clipboard again, so it does not stay
 * where the next paste would drop it.
 */
async function pasteApiKey({ from = 'controls' } = {}) {
  let text = '';
  try {
    text = String(clipboard.readText() || '').trim();
  } catch (error) {
    log('warn', 'could not read the clipboard', { error: String(error) });
  }
  // Why a paste did not work is said on the sign-in question itself, which stays with its buttons.
  const say = (note) => updatePill('signin', Q.signInPill({ recording: recorder.status === 'signin', viaConsole: true, note }));
  if (!looksLikeApiKey(text)) {
    log('info', 'paste key: nothing that looks like a key was copied', { from });
    say(AUTH_MESSAGES.noKeyCopied);
    return { ok: false, message: AUTH_MESSAGES.noKeyCopied };
  }
  const r = await signInWithKey(text);
  if (r.ok) {
    try {
      if (String(clipboard.readText() || '').trim() === text) clipboard.clear();
    } catch (error) {
      log('warn', 'could not clear the clipboard', { error: String(error) });
    }
  } else {
    say(r.message);
  }
  return r;
}

/**
 * Sign in once. Right after signing in, Call.md goes on to VideoDB in the
 * assistant this person uses (the Claude app or the ChatGPT app on the Mac,
 * lib/assistants.js): the browser has just signed in to the same VideoDB
 * account, so connecting there is one click. Call.md cannot add VideoDB
 * inside Claude or ChatGPT itself. With both apps or neither, and in a test
 * build, the controls ask instead, once. Never while a recording starts.
 */
function connectAfterSignIn() {
  if (!auth || !auth.status().signedIn || !recorder) return;
  // Setup's Ready card asks it.
  if (setupShowing()) return;
  const saved = getSettings().connect || {};
  if (saved.signin || saved.opened) return;
  const next = afterSignIn({ servers: SERVERS, installed: installedFresh() });
  if (next.auto && recorder.status === 'idle') {
    setSettings({ connect: Q.connectPageOffered(saved, next) });
    connectAssistant(next.auto, { from: 'signin' });
    return;
  }
  askConnect('signin');
}

/**
 * The page at the end of a browser sign-in offered VideoDB in Claude or
 * ChatGPT (auth.js callbackPage). That is the question after signing in, so
 * the controls do not ask it again a second later. When the page went on to
 * one of them by itself, that page counts as opened, like a click on the
 * menu item: Call.md does not ask about it again.
 */
function noteSignInPage(next) {
  const state = Q.connectPageOffered(getSettings().connect, next);
  if (!state) return;
  setSettings({ connect: state });
  log('info', 'the sign-in page offered VideoDB in an assistant', { auto: next.auto || null, offered: next.links.map((l) => l.id) });
}

/**
 * Asks, on the controls, to connect VideoDB to Claude or ChatGPT: once after
 * signing in, and once more when the first recording is in the account
 * (lib/prompts.js connectAsk). Only while signed in and nothing is recording:
 * a question about something else has no place during a call. moment
 * 'recording' also sends one notification, because the person may be in
 * another app by then; a click on it shows the controls with the question.
 */
function askConnect(moment) {
  if (!auth || !auth.status().signedIn || !recorder || recorder.status !== 'idle') return false;
  const { ask, next } = Q.connectAsk(getSettings().connect, moment);
  if (!ask) return false;
  setSettings({ connect: next });
  const pill = Q.connectPill({ first: moment === 'recording' });
  setPill('connect', pill);
  // The first recording's "Recording ready to play" notification comes at the same moment: this question shows on the controls only.
  log('info', 'asked to connect VideoDB', { moment });
  return true;
}

const menuAction = (source) => ({
  start: () => recordAction(source),
  'toggle-pause': () => recordAction(source),
  stop: () => stopAction(),
  // Checked means on, as the bar's switches: unchecking mutes (or leaves it out of the next recording).
  microphone: (item) => act(recorder.setMuted('me', !item.checked), 'switch the microphone'),
  // Only "Turn Computer Audio On" now: there is no switch to turn it off.
  'computer-audio': () => act(recorder.setMuted('them', false), "turn the computer's audio on"),
  'show-widget': () => setWidgetVisible(true),
  'hide-widget': () => setWidgetVisible(false),
  'toggle-widget': (item) => setWidgetVisible(item.checked),
  'toggle-captions': (item) => setCaptions(item.checked),
  review: () => reviewLastCall(),
  'review-meeting': (item, it) => reviewCall(it.id),
  'share-page': (item, it) => shareCallPage(it.id),
  'ask-claude': () => optionAction('ask-claude'), // as the ⋮ list's: a new chat there about the call
  'ask-chatgpt': () => optionAction('ask-chatgpt'),
  'connect-claude': () => connectAssistant('claude', { from: source }),
  'connect-chatgpt': () => connectAssistant('chatgpt', { from: source }),
  'mcp-copy': () => copyMcpAddress({ from: source }),
  'mcp-steps': () => openMcpSteps({ from: source }),
  'open-folder': () => openMeetingsFolder(),
  'all-calls': () => {
    try {
      recorder.openReviewPage(recorder.writeCallsPage());
    } catch (error) {
      report(error);
      flash({ kind: 'hint', tag: 'Calls', text: 'Could not open the list of calls. Try again.', ms: 8000 });
    }
  },
  settings: () => openSettings(),
  setup: () => {
    setup.step = 0;
    showControls();
    showSetup();
  },
  restart: () => restartApp(),
  updates: () => checkForUpdates(),
  diagnostics: () => exportDiagnostics(),
  credits: () => openWeb(menuState().creditsUrl, BILLING_URL),
  signin: () => startSignIn(),
  'signin-reopen': () => (auth.pending ? auth.signIn({ reopen: true }).catch(() => {}) : startSignIn()),
  'signin-cancel': () => cancelSignIn(),
  signout: () => {
    const r = signOut();
    if (!r.ok) flash({ kind: 'hint', text: r.message, ms: 7000 });
  },
  quit: () => requestQuit({ fromMenu: true }),
});

// macOS draws SF Symbols in menus; elsewhere menus have no icons.
const menuIcons = new Map();
function menuIcon(name) {
  if (!IS_MAC || !name) return undefined;
  // 'logo:<id>': the assistant's own mark (ui/marks, with @2x; ChatGPT's is a template the menu tints).
  const logo = /^logo:(claude|chatgpt)$/.exec(name);
  if (logo && !menuIcons.has(name)) menuIcons.set(name, nativeImage.createFromPath(path.join(__dirname, 'ui', 'marks', logo[1] === 'chatgpt' ? 'chatgptTemplate.png' : 'claude.png')));
  if (!menuIcons.has(name)) menuIcons.set(name, menuSymbolImage(nativeImage, name));
  return menuIcons.get(name);
}

function buildMenu(items, source) {
  const actions = menuAction(source);
  const template = (list) =>
    list.map((it) => {
      if (it.type === 'separator') return { type: 'separator' };
      const out = { label: it.label, enabled: it.enabled !== false };
      if (it.type) out.type = it.type;
      if (it.type === 'checkbox') out.checked = Boolean(it.checked);
      const icon = menuIcon(it.icon);
      if (icon) out.icon = icon;
      if (it.accelerator) {
        out.accelerator = it.accelerator;
        out.registerAccelerator = false; // shown only: the recording shortcuts are global ones, registered elsewhere
      }
      if (it.action && actions[it.action]) out.click = (item) => actions[it.action](item, it);
      if (Array.isArray(it.submenu)) out.submenu = template(it.submenu);
      return out;
    });
  return Menu.buildFromTemplate(template(items));
}

/** The right-click menu on the floating controls. */
function contextMenu() {
  return buildMenu(controlsMenu(menuState()), 'widget');
}

const clampInt = (v, lo, hi) => Math.round(Math.min(Math.max(Number(v) || lo, lo), hi));

ipcMain.on('widget', (event, msg) => {
  if (!widget || event.sender !== widget.webContents || !msg) return;
  switch (msg.type) {
    case 'ready':
      widgetReady = true;
      pushState();
      renderPill(false);
      sendLayout();
      for (const queued of widgetQueue) widget.webContents.send('widget', queued);
      widgetQueue = [];
      break;
    case 'size': {
      const bar = { width: clampInt(msg.bar && msg.bar.width, 40, 720), height: clampInt(msg.bar && msg.bar.height, 20, 120) };
      // Up to 900 px high: the ⋮ list with its People group is about 640, a message above the transcript about
      // 160; layout.js uses the real height to choose the side the panel opens on.
      const panel = msg.panel ? { width: clampInt(msg.panel.width, 40, 720), height: clampInt(msg.panel.height, 10, 900) } : null;
      if (JSON.stringify({ bar, panel }) !== JSON.stringify(parts)) {
        parts = { bar, panel };
        placeWidget();
      }
      break;
    }
    case 'main': {
      recordAction('widget');
      break;
    }
    case 'stop':
      stopAction();
      break;
    case 'mute':
      if (msg.side === 'me' || msg.side === 'them') act(recorder.toggleMute(msg.side), msg.side === 'me' ? 'mute your microphone' : "mute the computer's audio");
      break;
    case 'option':
      setOption(String(msg.key || ''), msg.value);
      break;
    case 'option-action':
      optionAction(String(msg.id || ''));
      break;
    case 'menu':
      contextMenu().popup({ window: widget });
      break;
    case 'pill-action':
      onPillAction(String(msg.id || ''), typeof msg.slot === 'string' ? msg.slot : null);
      break;
    case 'hit': {
      // The pointer is over the bar or an open panel: the window takes clicks; elsewhere they pass through.
      // Applied every time, never skipped as unchanged: after a Remote Desktop reconnect Windows put the window back
      // to letting clicks through while this still said it took them, and the controls never took a click again.
      const over = msg.over === true;
      if (widget && !widget.isDestroyed()) {
        widgetTakesClicks = over;
        widget.setIgnoreMouseEvents(!over, { forward: true });
      }
      break;
    }
    case 'typing-done':
      // A name typed in the ⋮ list's People group is done: the keyboard goes back, unless a card still needs it.
      {
        const card = questions.current();
        if (!(card && card.kind === 'window')) allowTyping(false);
      }
      break;
    case 'speaker-name':
      // A name typed for a person on the other side (speakers.js keeps it over the AI's).
      if (recorder && typeof msg.key === 'string') recorder.renameSpeaker(msg.key.slice(0, 8), String(msg.name || '').slice(0, 60));
      break;
    case 'typing': {
      // A text field on the card was clicked: the controls take the keyboard, then the field gets it.
      const card = questions.current();
      if (msg.for === 'people' && recorder && recorder.m && recorder.m.dir) {
        allowTyping(true);
        try {
          widget.focus();
        } catch {
          // not focusable after all
        }
        sendWidget({ type: 'typing-ready' });
      } else if (card && card.kind === 'window') {
        allowTyping(true);
        try {
          widget.focus();
        } catch {
          // not focusable after all
        }
        sendWidget({ type: 'typing-ready' });
      }
      break;
    }
    case 'screen-warm':
      // Pointing at the screen icon: the lists are fetched ahead of the click.
      if (recorder) recorder.warmScreen().catch(() => {});
      break;
    case 'screen':
      // The screen icon: the window picker, before or during a call (Windows: Settings, Recording).
      screenPick();
      break;
    case 'window-pick': {
      // The picker's answer: a window it listed, Audio only (or Stop recording the screen), or Cancel.
      if (msg.cancel === true) {
        recorder.answerWindow({ cancel: true });
        break;
      }
      const r = msg.audioOnly === true ? recorder.answerWindow({ audioOnly: true }) : typeof msg.display === 'string' ? recorder.answerWindow({ display: msg.display.slice(0, 80) }) : recorder.answerWindow({ token: typeof msg.token === 'string' ? msg.token.slice(0, 200) : '' });
      // A window no longer listed: the picker gets a fresh list to choose from again.
      if (r && r.ok === false) recorder.refreshWindows().catch(report);
      break;
    }
    case 'window-refresh':
      recorder.refreshWindows().catch(report);
      break;
    case 'drag':
      // A drag moves the bar, and the controls are placed afresh at every step (layout.js): the panel changes
      // side as the bar crosses the middle of the screen, the bar stops at the screen's edges, and the window
      // stays on screen. Before, the whole window slid and the panel could hang off the top until the drop.
      if (msg.phase === 'start') {
        dragging = true;
        dragGrip = null;
      } else if (msg.phase === 'move' && Number.isFinite(msg.screenX) && Number.isFinite(msg.offsetX) && layout) {
        if (!dragGrip) {
          // Where the pointer holds the bar, from where it pressed in the window before anything moved.
          const r = Layout.barRect(layout, parts.bar);
          const w = widget.getBounds();
          dragGrip = { x: msg.offsetX - (r.left - w.x), y: msg.offsetY - (r.top - w.y) };
        }
        const left = msg.screenX - dragGrip.x;
        const top = msg.screenY - dragGrip.y;
        anchor = { x: Math.round(left + parts.bar.width / 2), bottom: Math.round(top + parts.bar.height + Layout.MARGIN) };
        const next = computeLayout();
        const moved = ['h', 'v', 'barSide', 'panelSide', 'room'].some((k) => next[k] !== layout[k]);
        layout = next;
        if (moved) sendLayout();
        widget.setBounds(layout.bounds);
      } else if (msg.phase === 'end') {
        dragging = false;
        dragGrip = null;
        anchor = layout ? layout.anchor : anchor;
        placeWidget();
        anchor = layout.anchor;
        setSettings({ widget: { anchor } });
      }
      break;
    default:
      break;
  }
});

// The controls' requests that need an answer. Copy on the recording notice: the line goes on the
// clipboard from here, so the page never chooses what is copied. While a window is recorded it says
// "and my screen"; turning the screen on after the card showed changes nothing else.
ipcMain.handle('widget:invoke', (event, msg) => {
  if (!widget || event.sender !== widget.webContents || !msg) return { ok: false };
  if (msg.type === 'count-in') return countIn(msg.phase, msg.go);
  // The ⋮ list's Recent Calls, drawn in the list itself: the calls and All Calls…, and running one.
  if (msg.type === 'recent-calls') return recentCallsMenuItems(menuState()).filter((i) => i.type !== 'separator').map((i) => ({ label: i.label, action: i.action || null, id: i.id || null, enabled: i.enabled !== false }));
  if (msg.type === 'recent-run' && (msg.action === 'review-meeting' || msg.action === 'all-calls' || msg.action === 'share-page')) {
    menuAction('widget')[msg.action](null, { id: typeof msg.id === 'string' ? msg.id : null });
    return { ok: true };
  }
  if (msg.type === 'open-review' && typeof msg.meeting === 'string' && P.isMeetingId(msg.meeting)) {
    reviewCall(msg.meeting);
    return { ok: true };
  }
  if (msg.type === Consent.COPY_ACTION) {
    try {
      clipboard.writeText(Consent.recordingNotice({ screen: Boolean(recorder && recorder.screenRecorded()) }));
      return { ok: true };
    } catch (error) {
      log('warn', 'could not copy the recording notice', { error: String(error) });
      return { ok: false };
    }
  }
  return { ok: false };
});

// --------------------------------------------------------------- tray

function trayImageFor(status) {
  if (IS_MAC) {
    if (status === 'recording') return nativeIcon(trayImages.macRecording);
    if (status === 'paused') return nativeIcon(trayImages.macPaused);
    return nativeIcon(trayImages.macIdle, true);
  }
  if (status === 'recording') return nativeIcon(trayImages.winRecording);
  if (status === 'paused') return nativeIcon(trayImages.winPaused);
  return nativeIcon(trayImages.winIdle);
}

function refreshTray(force = false) {
  if (!tray || !recorder || !auth) return;
  const state = menuState();
  const key = JSON.stringify(state);
  if (!force && key === trayKey) return;
  trayKey = key;
  // The icon alone, no timer beside it: the menu bar shows in screen shares and recordings.
  tray.setImage(trayImageFor(state.status));
  tray.setToolTip(`Call.md: ${menuHeader(state)}`);
  tray.setContextMenu(buildMenu(trayMenu(state), 'tray'));
  if (IS_MAC && app.dock) app.dock.setMenu(buildMenu(dockMenuItems(trayMenu(state)), 'dock'));
}

/** The menu bar menu without its Quit: macOS puts its own Quit at the end of a Dock menu. */
function dockMenuItems(items) {
  const out = items.filter((it) => it.action !== 'quit');
  while (out.length && out[out.length - 1].type === 'separator') out.pop();
  return out;
}

/**
 * The app's own menu bar menus, now that Call.md is in the Dock: Electron's default has
 * View ▸ Reload and the developer tools. Edit stays, so copy and paste work in Settings' fields.
 */
function setAppMenu() {
  if (!IS_MAC) return;
  const actions = menuAction('app');
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: NAME,
        submenu: [
          { label: `About ${NAME}`, click: () => openSettings({ tab: 'about' }) },
          { type: 'separator' },
          { label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => actions.settings() },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide', label: `Hide ${NAME}` },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { label: `Quit ${NAME}`, accelerator: 'CommandOrControl+Q', click: () => actions.quit() },
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ])
  );
}

/**
 * Export Diagnostics… (Help ▸ and Settings, About), as Call.md 1.1.0 has it:
 * asks where to save, writes the zip (lib/diagnostics.js) and shows it in
 * Finder. Nothing is sent anywhere.
 */
async function exportDiagnostics({ parent = null } = {}) {
  const reportId = Diagnostics.newReportId();
  const options = { title: 'Save Diagnostics', defaultPath: path.join(app.getPath('downloads'), `Call.md Diagnostics ${reportId}.zip`), filters: [{ name: 'Zip archive', extensions: ['zip'] }] };
  const choice = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
  if (choice.canceled || !choice.filePath) return { ok: false, cancelled: true };
  // Logged first, so the report carries its own line.
  log('info', 'exporting diagnostics', { reportId });
  try {
    const files = Diagnostics.collectReport(reportId, { facts: diagnosticFacts(), logDir: L.logs, extraLogs: [path.join(L.logs, 'boot.log'), path.join(L.logs, 'install.log'), path.join(L.logs, 'install.log.1')] });
    const data = Diagnostics.zip(files);
    fs.writeFileSync(choice.filePath, data, { mode: 0o600 });
    log('info', 'diagnostics saved', { reportId, bytes: data.length });
    shell.showItemInFolder(choice.filePath);
    return { ok: true, reportId };
  } catch (error) {
    report(error);
    flash({ kind: 'hint', tag: 'Diagnostics', text: 'Could not save the diagnostics. Try another folder.', ms: 8000 });
    return { ok: false, message: 'Could not save the diagnostics. Try another folder.' };
  }
}

/** What the report says about Call.md and this computer: versions, permissions, choices, and recordings by id and state only. */
function diagnosticFacts() {
  const s = getSettings();
  const account = auth.status();
  let freeDiskGb = null;
  try {
    const st = fs.statfsSync(L.meetings);
    freeDiskGb = Math.round((st.bavail * st.bsize) / 1024 ** 3);
  } catch {
    freeDiskGb = null;
  }
  const perms = permissionState();
  return {
    app: { version: PLUGIN.version || null, run: RUN_ID, runtime: RUNTIME_KEY || null, packaged: INSTALLED, electron_packaged: app.isPackaged, electron: process.versions.electron, node: process.versions.node, servers: SERVERS.name },
    system: {
      platform: process.platform,
      osVersion: typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release(),
      arch: process.arch,
      underRosetta: Boolean(app.runningUnderARM64Translation),
      cpu: (os.cpus()[0] || {}).model || null,
      memoryGb: Math.round(os.totalmem() / 1024 ** 3),
      freeDiskGb,
      locale: app.getLocale(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    permissions: { microphone: perms.mic, screen: perms.screen },
    account: { signedIn: Boolean(account.signedIn), method: account.method || null, signIn: auth.mode() },
    settings: {
      language: s.language,
      videoQuality: s.video_quality,
      screenDefault: s.screen_default,
      longestRecordingMin: s.max_recording_minutes,
      captions: s.captions !== false,
      coaching: s.coaching !== false,
      review: s.review !== false,
      reminders: s.reminders,
      controlsInScreenShare: s.controls_in_screen_share === true,
      ownCoachPrompt: Boolean(s.coach_prompt),
    },
    recorder: { status: recorder.status, sending: recorder.delivery ? recorder.delivery.summary() : null, screen: recorder.screenView() },
    recordings: Diagnostics.recentRecordings((id) => P.meetingDir(recorder.d.dataDir, id), () => P.listMeetingIds(recorder.d.dataDir)),
  };
}

/** The review page of the newest finished meeting, in the browser. */
function reviewLastCall() {
  reviewCall(null);
}

/** A call's review page (the last finished one for null), made again if it has to be. */
/** Publishes a call's page for anyone with the link, copies the link and opens the page. */
function shareCallPage(id) {
  flash({ kind: 'hint', tag: 'Share', text: 'Sharing the call\'s page…', ms: 4000 });
  recorder
    .share({ meeting: id, what: 'page' })
    .then((r) => {
      if (!r.ok) return flash({ kind: 'hint', tag: 'Share', text: r.message, ms: 7000 });
      clipboard.writeText(r.page.url);
      shell.openExternal(r.page.url).catch(report);
      flash({ kind: 'hint', tag: 'Share', text: 'Link copied. Anyone with it can open the page and play the recording.', ms: 7000 });
    })
    .catch(report);
}

function reviewCall(id) {
  recorder
    .review(id, { open: true })
    .then((r) => {
      if (!r.ok) flash({ kind: 'hint', tag: 'Review', text: r.message, ms: 7000 });
    })
    .catch(report);
}

// macOS: the app that opens web links, looked up once. Opening the page with it
// keeps a .html file from landing in an editor that claimed the file type.
let macBrowser;
function macDefaultBrowser() {
  if (macBrowser) return macBrowser;
  const script =
    'ObjC.import("AppKit"); var u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://videodb.io")); u.isNil() ? "" : u.path.js';
  macBrowser = new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000 }, (error, stdout) => {
      const found = !error && String(stdout).trim();
      resolve(found && found.endsWith('.app') ? found : null);
    });
  });
  return macBrowser;
}

/**
 * Opens a local page in the default web browser. background: leave the user
 * where they are (a page opening by itself after a call must not jump in
 * front of a screen share); on macOS the browser opens behind.
 */
async function openInBrowser(file, { background = false } = {}) {
  const url = pathToFileURL(file).href;
  const fallback = () => shell.openExternal(url, { activate: !background }).catch(() => shell.openPath(file));
  if (!IS_MAC) return fallback();
  const browser = await macDefaultBrowser();
  if (!browser) return fallback();
  return new Promise((resolve) => {
    execFile('/usr/bin/open', [...(background ? ['-g'] : []), '-a', browser, file], (error) => resolve(error ? fallback() : null));
  });
}

// ------------------------------------------------------------ sign-in

/**
 * Browser sign-in from a click (the button, the menu, Settings, the CLI).
 * A click while one is waiting opens the same page again.
 */
function startSignIn() {
  const already = Boolean(auth.pending);
  const pending = auth.signIn({ reopen: true });
  askSignIn({ recording: recorder.status === 'signin' });
  refreshTray(true);
  settingsChanged();
  if (already) return pending;
  pending.then(
    (identity) => {
      setPill('signin', null);
      const record = accelText(activeKeys.record);
      const as = identity && identity.email ? ` as ${identity.email}` : '';
      // On a Mac without the microphone or the screen yet, it is not ready: say what is next.
      notify({ body: IS_MAC && !permissionsReady() ? `Signed in${as}. Next, allow the microphone and the screen.` : `Call.md is ready. Signed in${as}. Click the round button${record ? ` or press ${record}` : ''} to record.` });
      recorder.publish();
      refreshTray(true);
      settingsChanged();
      // Signed in: go on to VideoDB in the assistant this person uses, or ask about Claude and ChatGPT.
      connectAfterSignIn();
    },
    (error) => {
      setPill('signin', null);
      log('warn', 'sign-in failed', { error: String(error), code: (error && error.code) || null });
      refreshTray(true);
      settingsChanged();
      // Signed in another way meanwhile (an API key through the control server), or a recording start reports it (onRecorderState).
      if (auth.status().signedIn || recorder.status === 'signin') return;
      const cancelled = Boolean(error && error.code === 'cancelled');
      if (!cancelled) notify({ body: (error && error.message) || AUTH_MESSAGES.unfinished });
      // Setup's card says what went wrong, with Sign in with VideoDB to try again.
      guideSignIn((error && error.message) || AUTH_MESSAGES.unfinished);
    }
  );
  return pending;
}

/**
 * Cancel on the sign-in question or in the menu. A recording start that was
 * waiting for this sign-in is called off too. Afterwards setup offers to
 * sign in again.
 */
function cancelSignIn() {
  const waiting = auth.pending;
  // 'signin': the start it waited for is called off quietly, as the question below says what happened.
  if (recorder.status === 'signin' && (recorder.m || recorder.startPromise)) act(recorder.stop('signin'), 'cancel the recording');
  auth.cancel();
  if (waiting) waiting.catch(() => {});
  setPill('signin', null);
  guideSignIn(AUTH_MESSAGES.cancelled);
  refreshTray(true);
  settingsChanged();
}

/** The account can change only while nothing is starting, recording or saving. */
function accountLocked() {
  return ['starting', 'recording', 'paused', 'stopping'].includes(recorder.status) || Boolean(recorder.m);
}

/** An API key from the control server (for testing; people sign in with VideoDB). It completes a browser sign-in that is waiting. Never logged. */
async function signInWithKey(key) {
  if (accountLocked()) return { ok: false, message: 'Stop the recording before changing the account.' };
  const r = await auth.keySignIn(key);
  log('info', 'api key sign-in', { ok: r.ok });
  if (r.ok) {
    setPill('signin', null);
    recorder.publish();
    refreshTray(true);
    settingsChanged();
    // Signed in: go on to VideoDB in the assistant this person uses, or ask about Claude and ChatGPT.
    connectAfterSignIn();
  }
  return r;
}

function signOut() {
  const status = recorder.status;
  // Processing sends the recording with this sign-in: signing out waits until it is ready.
  if (status === 'idle' && !recorder.m && recordingNotReady()) return { ok: false, message: 'Your recording is still processing. Sign out once it is ready.' };
  if (status !== 'idle' || recorder.m) {
    return { ok: false, message: status === 'stopping' ? 'Wait until the recording is saved, then sign out.' : 'Stop the recording before signing out.' };
  }
  if (auth.pending) auth.cancel();
  dropHeldCall(); // else it could open the sign-in page half a minute after signing out
  auth.signOut();
  recorder.coolStart();
  recorder.publish();
  refreshTray(true);
  settingsChanged();
  // Signed out: the controls show how to sign in again at once (setup's Connect card), not only after a restart.
  setup.step = 0;
  setup.error = null;
  showControls();
  showSetup();
  return { ok: true, message: 'Signed out.' };
}

// ----------------------------------------------------------- settings

let settingsFocus = null;
let settingsTab = null; // a tab to open Settings at (About, from the ⋯ list)
let settingsPushTimer = null;
let settingsContents = null; // the Settings page, kept past its window so its last message on closing still counts

/** Settings shows what changed elsewhere (the menu, a tip's x, sign-in) while it is open. */
function settingsChanged() {
  // After this turn: the setup card follows a sign-in or a setting (and never runs before the module has loaded).
  setImmediate(refreshSetup);
  if (!settingsWin || settingsWin.isDestroyed()) return;
  clearTimeout(settingsPushTimer);
  settingsPushTimer = setTimeout(() => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings', { type: 'changed' });
  }, 150);
}

/** The screen button and Choose a Window…: the chooser, or on Windows Settings, Recording, where Screen by default is. */
function screenPick() {
  if (IS_WIN) return openSettings({ tab: 'recording' });
  return act(recorder.screenClick(), 'choose a window');
}

function openSettings({ focus = null, tab = null } = {}) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    if (IS_MAC) app.focus({ steal: true });
    if (focus) settingsWin.webContents.send('settings', { type: 'focus', field: focus });
    if (tab) settingsWin.webContents.send('settings', { type: 'focus', tab });
    return;
  }
  settingsFocus = focus;
  settingsTab = tab;
  // On the display the user is working on, as tall as every setting needs where that fits; the page scrolls on short screens.
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = 560; // room for six tabs at full size
  const height = Math.max(320, Math.min(980, wa.height - 80)); // the title bar comes on top of this
  settingsWin = new BrowserWindow({
    backgroundColor: settingsBackground(), // opaque, so text keeps its subpixel rendering
    acceptFirstMouse: true, // macOS: the first click on a control works even before the window is active
    width,
    height,
    x: Math.round(wa.x + (wa.width - width) / 2),
    y: Math.round(wa.y + Math.max(0, (wa.height - height - 40) / 2)),
    useContentSize: true,
    // Its height can be dragged (the width stays); it opens as tall as its tallest tab (settings.js 'fit').
    resizable: true,
    minWidth: width,
    maxWidth: width,
    minHeight: 360,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'Call.md Settings',
    show: false,
    webPreferences: { preload: path.join(__dirname, 'ui', 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  settingsWin.setMenuBarVisibility(false);
  settingsContents = settingsWin.webContents;
  settingsWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWin.webContents.on('will-navigate', (e) => e.preventDefault());
  settingsWin.webContents.on('did-finish-load', () => {
    if (settingsFocus && settingsWin) settingsWin.webContents.send('settings', { type: 'focus', field: settingsFocus });
    if (settingsTab && settingsWin) settingsWin.webContents.send('settings', { type: 'focus', tab: settingsTab });
    settingsFocus = null;
    settingsTab = null;
  });
  settingsWin.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  settingsWin.once('ready-to-show', () => {
    settingsWin.show();
    if (IS_MAC) app.focus({ steal: true });
  });
  settingsWin.on('closed', () => {
    settingsWin = null;
    // Closed while a new shortcut was being pressed: the shortcuts work again.
    if (capturingKeys) {
      capturingKeys = false;
      registerHotkeys();
    }
  });
}

const settingsSender = (event) => Boolean(settingsContents) && event.sender === settingsContents;
const sanitize = (patch) => sanitizePatch(patch, { languages: LANGUAGES, maxPrompt: MAX_COACH_PROMPT, defaultPrompt: DEFAULT_COACH_PROMPT });

/** Why each saved shortcut does not work right now, in words, or null. */
function keysNotes() {
  const saved = getSettings().hotkeys || {};
  const out = {};
  for (const name of ['record', 'stop']) out[name] = shortcutNote(name, { saved: saved[name], active: activeKeys[name], problem: keyProblems[name] }, process.platform);
  return out;
}

/** Everything the Settings window shows. */
function settingsData() {
  const s = getSettings();
  const account = auth.status();
  return {
    settings: s,
    ask: { routes: assistantRoutes(), default: (s.assistants || {}).default || null, surface: (s.assistants || {}).surface || 'app', others: Boolean(SERVERS.mcpDocs) },
    languages: LANGUAGES,
    mutedApps: (s.muted_apps || []).map((id) => ({ id, name: CC.appInfo(id).name })), // the call card's "Don't ask for
    account: {
      signedIn: Boolean(account.signedIn),
      email: account.email || null,
      method: account.method || null,
      pending: Boolean(auth.pending),
      failed: Boolean(setup.error) && !account.signedIn,
      via: auth.mode(), // 'console': sign-in opens the VideoDB console and waits for the API key copied there
    },
    platform: process.platform,
    tray: TRAY_NAME,
    defaults: defaultHotkeys(process.platform),
    suggested: IS_MAC ? SUGGESTED_RECORD_KEYS.darwin : SUGGESTED_RECORD_KEYS.other,
    active: { ...activeKeys },
    keys_notes: keysNotes(),
    capture_texts: captureTexts(process.platform),
    coach_prompt_default: DEFAULT_COACH_PROMPT,
    coach_prompt_max: MAX_COACH_PROMPT,
    recording: accountLocked(),
    limits: S.RECORDING_LIMITS_MIN,
    meetings_dir: W.shownPath(L.meetings, { home: os.homedir(), platform: process.platform }),
    options: optionsState(), // Open at login and Show the controls, shared with the ⋮ list
    version: PLUGIN.version || null, // About
    updates: updater ? { ...updater.shown(), on_quit: s.update_on_quit !== false } : null, // About: the standalone app's updates
    window: windowSupport({ platform: RECORD_PLATFORM, support: s.window_support, runtimeKey: RUNTIME_KEY, shipped: WINDOW_ON }),
    // Which servers this build uses, and whether this is a team test build (VideoDB's test servers).
    servers: { test: SERVERS.name !== 'production', console_host: new URL(SERVERS.console).host, sign_in: auth.mode(), build: `Call.md ${PLUGIN.version || '?'}${RUNTIME_KEY ? `, ${RUNTIME_KEY}` : ''}` },
  };
}

/** Opens the meetings folder (~/Call.md) in Finder or File Explorer. */
function openMeetingsFolder() {
  try {
    store.ensureDir(L.meetings);
  } catch (error) {
    report(error);
  }
  return shell.openPath(L.meetings).then((problem) => {
    if (problem) flash({ kind: 'hint', tag: NAME, text: `Could not open ${W.shownPath(L.meetings, { home: os.homedir(), platform: process.platform })}: ${problem}`, ms: 8000 });
  });
}

/**
 * A shortcut change from Settings. One that another app owns, that is not a
 * valid shortcut, or that is the other action's shortcut keeps the previous
 * one for that action; it never blocks the other. Returns the warning, or null.
 */
function changeHotkeys(asked, previous) {
  const problems = { record: null, stop: null };
  let wanted = { ...asked };
  if (sameShortcut(wanted.record, wanted.stop, process.platform)) {
    const changed = wanted.stop !== previous.stop ? 'stop' : 'record';
    problems[changed] = 'same';
    wanted = { ...wanted, [changed]: previous[changed] };
  }
  setSettings({ hotkeys: wanted });
  const result = registerHotkeys({ fallback: false });
  for (const name of ['record', 'stop']) {
    if (!problems[name] && result.problems[name] && wanted[name] !== previous[name]) problems[name] = result.problems[name];
  }
  if (!problems.record && !problems.stop) return null;
  const kept = { record: problems.record ? previous.record : wanted.record, stop: problems.stop ? previous.stop : wanted.stop };
  setSettings({ hotkeys: kept });
  registerHotkeys();
  return changeWarning(problems, asked, activeKeys, process.platform);
}

/** Saves a change from Settings and says what it means. */
/** The Settings page's background colour for the current theme (settings.html --bg), so the window is opaque. */
function settingsBackground() {
  return nativeTheme.shouldUseDarkColors ? '#161618' : '#f5f5f7';
}

/** Settings and the call card follow the Appearance setting; the floating controls are drawn dark whatever it is. */
function applyAppearance() {
  const a = getSettings().appearance;
  nativeTheme.themeSource = a === 'light' || a === 'dark' ? a : 'system';
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setBackgroundColor(settingsBackground());
}

/** Whether call cards and reminders are paused (Settings, Pause cards and reminders). */
function dndActive(now = Date.now()) {
  return Number(getSettings().dnd_until) > now;
}

function saveFromSettings(patch) {
  const before = getSettings();
  const { hotkeys, ...rest } = sanitize(patch);
  if (Object.keys(rest).length) setSettings(rest);
  let warning = null;
  let note = null;
  if (hotkeys && (hotkeys.record !== before.hotkeys.record || hotkeys.stop !== before.hotkeys.stop)) warning = changeHotkeys(hotkeys, before.hotkeys);
  if ('controls_in_screen_share' in rest) applyContentProtection();
  if ('appearance' in rest) applyAppearance();
  if ('dnd_until' in rest && dndActive()) dropCard(() => true); // paused: the cards showing go too
  if (rest.detect_calls !== undefined && rest.detect_calls !== before.detect_calls && recorder) recorder.publish();
  if (rest.language && rest.language !== before.language && recorder.m) note = 'Saved. The live transcript switches to it after you pause and resume, or in your next recording.';
  if (rest.max_recording_minutes && rest.max_recording_minutes !== before.max_recording_minutes && recorder.m) {
    note = 'Saved. It applies to this recording too. If it is already longer, it stops five minutes after the warning.';
  }
  if (rest.video_quality && rest.video_quality !== before.video_quality && recorder.m) note = 'Saved. It applies from your next recording.';
  // The screen by default shows on the screen icon at once.
  if (rest.screen_default && rest.screen_default !== before.screen_default) recorder.publish();
  if (rest.widget) setWidgetVisible(rest.widget.visible);
  pushState();
  refreshTray(true);
  log('info', 'settings saved', { fields: Object.keys(patch || {}), warning: Boolean(warning) });
  return { ok: true, warning, note };
}

ipcMain.handle('settings:invoke', async (event, msg) => {
  if (!settingsSender(event) || !msg) return { ok: false };
  if (msg.type === 'load') return settingsData();
  // The page measured its tallest tab: the window fits it, within the screen, so no tab scrolls needlessly.
  if (msg.type === 'fit' && Number.isFinite(msg.height) && settingsWin && !settingsWin.isDestroyed()) {
    const wa = screen.getDisplayMatching(settingsWin.getBounds()).workArea;
    const [w] = settingsWin.getContentSize();
    settingsWin.setContentSize(w, Math.round(Math.max(360, Math.min(msg.height, wa.height - 80))));
    return { ok: true };
  }
  // Settings, Ask: which assistant, app or web, Connect, and the connection check.
  if (msg.type === 'ask-set') {
    const patch = {};
    if (msg.default === 'claude' || msg.default === 'chatgpt') patch.default = msg.default;
    if (msg.surface === 'app' || msg.surface === 'web') patch.surface = msg.surface;
    setSettings({ assistants: patch });
    aiChanged();
    return settingsData();
  }
  if (msg.type === 'ask-connect' || msg.type === 'ask-check') {
    const id = (getSettings().assistants || {}).default || 'claude';
    if (msg.type === 'ask-connect') connectAssistant(id, { from: 'settings' });
    else askIn(id, { check: true });
    return settingsData();
  }
  if (msg.type === 'ask-others') {
    openMcpSteps({ from: 'settings' });
    return settingsData();
  }
  if (msg.type === 'keys-capture') {
    // While a new shortcut is typed in Settings, the current ones must not fire.
    capturingKeys = Boolean(msg.on);
    if (capturingKeys) globalShortcut.unregisterAll();
    else registerHotkeys();
    return { ok: true };
  }
  if (msg.type === 'save') return { ...saveFromSettings(msg.patch), ...settingsData() };
  if (msg.type === 'signin') {
    startSignIn();
    return { ok: true, message: auth.mode() === 'console' ? 'Setup is on the floating controls.' : 'Opened the sign-in page in your browser.', ...settingsData() };
  }
  if (msg.type === 'apikey') return { ...(await signInWithKey(typeof msg.key === 'string' ? msg.key : '')), ...settingsData() };
  if (msg.type === 'signout') return { ...signOut(), ...settingsData() };
  if (msg.type === 'update-check') return { ...(await checkForUpdates({ parent: settingsWin && !settingsWin.isDestroyed() ? settingsWin : null })), ...settingsData() };
  if (msg.type === 'diagnostics') return exportDiagnostics({ parent: settingsWin && !settingsWin.isDestroyed() ? settingsWin : null });
  if (msg.type === 'credits') {
    openWeb(menuState().creditsUrl, BILLING_URL);
    return { ok: true };
  }
  if (msg.type === 'open-folder') {
    await openMeetingsFolder();
    return { ok: true };
  }
  if (msg.type === 'option' && typeof msg.key === 'string' && ['show', 'login', 'names'].includes(msg.key)) {
    setOption(msg.key, msg.value);
    return { ok: true, ...settingsData() };
  }
  return { ok: false };
});

// The window is closing: the last edits arrive without waiting for an answer.
ipcMain.on('settings', (event, msg) => {
  if (!settingsSender(event) || !msg || msg.type !== 'save-now' || !msg.patch) return;
  const patch = typeof msg.patch.coach_prompt === 'string' ? { coach_prompt: msg.patch.coach_prompt } : {};
  if (Object.keys(patch).length) saveFromSettings(patch);
});

// ------------------------------------------------------------ setup
//
// Setup is a question on the controls (slot 'setup'), shown in the panel
// above the bar, so the controls are there from the first second. Three
// cards, ported from Record.md's onboarding steps: Connect (Sign in with
// VideoDB), Permissions (the microphone and the screen) and
// Ready (how to record, and VideoDB in Claude or ChatGPT). It shows on the
// first run, whenever a console sign-in is asked for (the menu, Settings, the
// round button while signed out), and on a Mac that was never set up and
// lacks a permission. × closes it; the round button brings it back.

// welcome: the Welcome card shows before Connect (decided once per run: only a first start, never after setup was done).
const setup = { step: 0, error: null, openedScreen: false, timer: null, note: null, welcome: undefined, welcomed: false };

function setupShowing() {
  return Boolean(questions.get('setup'));
}

/** The sign-in question: setup's Connect card for a console sign-in, else the question on the controls. */
function askSignIn({ recording = false } = {}) {
  // Both ways of signing in ask on setup's Connect card (the controls' own question stays in the code for neither).
  if (auth) {
    setPill('signin', null);
    showSetup();
    return;
  }
  setPill('signin', Q.signInPill({ recording, viaConsole: false }));
}

/** macOS's answers for the microphone and the screen ('granted', 'denied', 'not-determined', ...); elsewhere nothing to ask. */
function permissionState() {
  if (!IS_MAC) return { mic: 'granted', screen: 'granted', screenAsked: true };
  const status = (kind) => {
    try {
      return systemPreferences.getMediaAccessStatus(kind);
    } catch {
      return 'unknown';
    }
  };
  return { mic: status('microphone'), screen: status('screen'), screenAsked: Boolean((getSettings().setup || {}).screen_asked) };
}

const permissionsReady = (p = permissionState()) => p.mic === 'granted' && p.screen === 'granted';

/** Whether setup shows at launch: signed out with a console sign-in, or a Mac that was never set up and lacks a permission. */
function needsSetup() {
  if (!auth || !recorder) return false;
  if (!auth.status().signedIn) return true;
  // Setup never finished (Reopen after Screen Recording, or signed in from Claude first): it goes on at the step that fits.
  if (!(getSettings().setup || {}).done) return true;
  // Signed in on a Mac: a permission missing (never given, or lost after an update) brings the Permissions card back.
  if (!IS_MAC) return false;
  return !permissionsReady();
}

/**
 * Signed out with nothing starting or recording: setup's card (Welcome, then Connect) is on the controls, so
 * nobody is left with a bare bar. reason: why, on the card's note line (a sign-in cancelled, failed, run out,
 * or one that could not be read). Called wherever that can change; does nothing otherwise.
 */
function guideSignIn(reason = null) {
  if (!auth || !recorder || auth.status().signedIn) return;
  if (reason) setup.error = reason;
  // A sign-in under way shows the card's waiting state (Finish signing in in your browser, Cancel, Open again).
  if (recorder.status !== 'idle' || recorder.m) return;
  if (setupShowing()) return refreshSetup();
  if (widget && !widget.isDestroyed() && !widget.isVisible()) showControls(); // shown even when set to show only while recording
  showSetup();
}

/** The step to show: Connect while signed out, Permissions on a Mac that lacks one, else Ready. */
function setupStepNow() {
  if (!auth.status().signedIn) return 0;
  if (setup.step <= 1 && !permissionsReady()) return 1;
  return 2;
}

/** The card for the current step (lib/prompts.js draws nothing here: the widget renders kind 'setup'). */
function setupPill() {
  const step = setup.step;
  const name = INSTALLED ? 'Call.md' : 'Electron'; // the name macOS lists in System Settings (a development run is Electron)
  // Setup done before, and only a permission is missing (lost after an update): the card says Permissions.
  const again = Boolean((getSettings().setup || {}).done) && auth.status().signedIn;
  // One dot per card: Welcome (in this run), Connect, Permissions (Mac only), Your AI, Ready.
  const lead = setup.welcomed ? 1 : 0;
  const perms = IS_MAC ? 1 : 0;
  const base = { kind: 'setup', tag: again ? 'Permissions' : 'Set up Call.md', step, dot: step + lead, steps: again ? 0 : 3 + perms + lead, closable: auth.status().signedIn }; // no × until signed in
  if (setup.welcome) {
    return {
      ...base,
      tag: 'Welcome to Call.md',
      step: 'welcome',
      dot: 0,
      text: 'Notes for every call, without taking them',
      sub: 'It takes the notes, so you can stay in the conversation.',
      features: [
        { icon: 'record', text: IS_LINUX ? 'Records you and them' : 'Records you and them, and your screen if you like' }, // Linux records audio only
        { icon: 'transcript', text: 'Live transcript and coaching tips during the call' },
        { icon: 'assistant', text: 'A page per call, ready for Claude and ChatGPT' },
      ],
      actions: [{ id: 'setup-welcome', label: 'Get started', primary: true, push: true }],
    };
  }
  if (step === 0) {
    const host = new URL(SERVERS.console).host;
    const expired = Boolean(auth.status().expired);
    // Onboarding signs in only with "Sign in with VideoDB" (the console's OAuth): one button, the browser does the rest.
    const waiting = Boolean(auth.pending);
    return {
      ...base,
      text: waiting ? 'Finish signing in in your browser' : expired ? 'Sign in to VideoDB again' : 'Connect your VideoDB account',
      sub: waiting
        ? 'Call.md carries on by itself once you approve it there.'
        : expired
          ? 'Your VideoDB sign-in lasts 30 days, and it has ended.'
          : SERVERS.name !== 'production'
            ? `Sign in with your account on ${host}.`
            : 'Your recordings and transcripts are kept there.',
      ...(setup.error ? { note: setup.error } : {}),
      actions: waiting
        ? [
            { id: 'setup-cancel', label: 'Cancel', quiet: true },
            { id: 'setup-browser', label: 'Open again', primary: true, push: true },
          ]
        : [{ id: 'setup-browser', label: 'Sign in with VideoDB', primary: true, push: true }],
    };
  }
  if (step === 1) {
    const p = permissionState();
    const screenNote = INSTALLED && p.screen !== 'granted'
      ? 'Missing? Add Call.md from Applications with +. Already on but still blocked? Select the Call.md row, click −, then add it again and reopen.'
      : null;
    if (p.screen !== 'granted' && setup.openedScreen) {
      return {
        ...base,
        text: `macOS needs ${name} to reopen`,
        sub: `Turn on ${name} under Screen & System Audio Recording, then reopen.`,
        note: screenNote,
        actions: [
          { id: 'setup-open-screen', label: 'Open Settings', quiet: true },
          { id: 'setup-reopen', label: 'Reopen Call.md', primary: true },
        ],
      };
    }
    const row = (id, title, sub, status, asked) => ({
      id,
      title,
      sub,
      done: status === 'granted',
      action: status === 'granted' ? null : status === 'not-determined' || (id === 'screen' && !asked) ? { id: `setup-${id}`, label: 'Allow', primary: true } : { id: `setup-open-${id}`, label: 'Open Settings' },
    });
    return {
      ...base,
      note: p.screenAsked ? screenNote : null,
      rows: [row('mic', 'Microphone', 'Your side of the call', p.mic, true), row('screen', 'Screen and system audio', 'Their side, and your screen', p.screen, p.screenAsked)],
      actions: [{ id: 'setup-later', label: 'Set this up later', quiet: true }],
    };
  }
  // Ask's two routes, offered once: Claude and ChatGPT, each connected on its own (lib/assistants.js).
  if (!again && !(getSettings().assistants || {}).offered) {
    // Once one is chosen, the other goes: only the chosen assistant shows.
    const chosen = (getSettings().assistants || {}).default;
    const all = assistantRoutes().filter((r) => !chosen || r.id === chosen);
    const choices = all.map((r) => ({ id: `setup-ai-connect-${r.id}`, title: r.name, mark: r.id, sub: r.state === 'setup' ? 'Connected' : r.state === 'opened' ? 'Opened: finish there, then Done' : r.where, done: r.state === 'setup' }));
    const any = all.some((r) => r.state !== 'none');
    return {
      ...base,
      step: 'ai',
      dot: 1 + perms + lead,
      text: 'Ask about your calls in Claude or ChatGPT',
      // One chosen: what to do there, and where the other one is. None yet: pick one.
      sub: chosen
        ? `Connect VideoDB in ${all[0] ? all[0].name : 'it'} with the account you just signed in with. To use ${chosen === 'claude' ? 'ChatGPT' : 'Claude'} instead, switch in Settings, Ask.`
        : 'Pick one and connect VideoDB there, with the account you just signed in with. You can switch later in Settings, Ask.',
      choices,
      actionsInline: true, // Done beside the button, not on a row of its own
      // Skip is the × at the top; Done once either was opened.
      skip: 'setup-ai-skip',
      actions: any ? [{ id: 'setup-ai-continue', label: 'Done', primary: true, push: true }] : [],
    };
  }
  base.dot = 2 + perms + lead;
  // "Set this up later" with a permission still missing: not ready yet, and Record will ask for it.
  if (IS_MAC && !permissionsReady()) {
    return { ...base, text: 'Almost ready', sub: 'Allow the microphone and the screen to record: Record asks for them when you start. After each call, its page opens in your browser.', note: setup.note || null, actions: [], autoClose: SETUP_LAST_MS };
  }
  const record = activeKeys.record ? W.keyLabel(activeKeys.record, process.platform) : '';
  return {
    ...base,
    text: "You're ready",
    // Where recordings are, in the words every screen uses.
    sub: `Press Record${record ? ` or ${record}` : ''} to start. Each call's page opens when it ends.`,
    note: setup.note || null, // what Claude or ChatGPT just did
    // The last card has nothing to decide: it closes by itself (not while the pointer rests on it); × closes it now.
    actions: [],
    autoClose: SETUP_LAST_MS,
  };
}

/** Shows setup at the step that fits now (or keeps the one showing up to date). */
function showSetup() {
  // The first start of all: the Welcome card first, and only this once (remembered as soon as it shows).
  if (setup.welcome === undefined) {
    const s = getSettings();
    setup.welcome = !s.welcomed && !(s.setup || {}).done && !credentials.unreadable() && !auth.status().signedIn; // not for someone signed in before or elsewhere
    setup.welcomed = setup.welcome;
    if (setup.welcome) setSettings({ welcomed: true });
  }
  setup.step = setupStepNow();
  const showing = setupShowing();
  if (showing) updatePill('setup', setupPill());
  else setPill('setup', setupPill());
  watchPermissions();
  if (!showing) log('info', 'setup shown', { step: setup.step });
}

/** Something changed (sign-in, a permission): the card follows, and moves on when its step is done. */
function refreshSetup() {
  if (!setupShowing() || !auth) return;
  // Signed in another way while the Welcome card shows (Claude, the API): setup moves on past it.
  if (setup.welcome && auth.status().signedIn) {
    setup.welcome = false;
    updatePill('setup', setupPill());
  }
  const next = setupStepNow();
  // A permission that was missing again is back: the card goes, with nothing more to set up.
  if (next === 2 && setup.step === 1 && (getSettings().setup || {}).done) {
    setup.step = 0;
    setPill('setup', null);
    flash({ kind: 'hint', tag: NAME, text: 'Permissions are back. Ready to record.', ms: 6000 });
    return;
  }
  if (next > setup.step) {
    setup.step = next;
    setup.error = null;
  }
  updatePill('setup', setupPill());
}

/** macOS says nothing when a permission is turned on: look while the Permissions card shows. */
function watchPermissions() {
  clearInterval(setup.timer);
  setup.timer = null;
  if (!IS_MAC || setup.step !== 1 || !setupShowing()) return;
  let last = JSON.stringify(permissionState());
  setup.timer = setInterval(() => {
    if (!setupShowing() || setup.step !== 1) {
      clearInterval(setup.timer);
      setup.timer = null;
      return;
    }
    const now = JSON.stringify(permissionState());
    if (now !== last) {
      last = now;
      refreshSetup();
      watchPermissions();
    }
  }, 1500);
  setup.timer.unref();
}

const SETUP_LAST_MS = 8000; // how long the last setup card stays

function finishSetup() {
  // The Ready card asked about Claude and ChatGPT: the controls do not ask it again after sign-in.
  setSettings({ setup: { done: true }, connect: Q.connectAsk(getSettings().connect, 'signin').next });
  setup.step = 0;
  setup.error = null;
  setup.note = null;
  setPill('setup', null);
  log('info', 'setup done');
}

/** × on the setup card: it goes; a sign-in that waited for it is called off, as Cancel did. */
function closeSetup() {
  setup.welcome = false;
  // Closing Ready finishes setup, so it does not come back at every launch.
  if (auth.status().signedIn && setup.step === 2) setSettings({ setup: { done: true } });
  setPill('setup', null);
  clearInterval(setup.timer);
  if (auth.pending && !auth.status().signedIn) cancelSignIn();
}

/** The setup card's buttons (onPillAction). */
function setupAction(id) {
  if (id === 'setup-browser') {
    setup.error = null;
    if (auth.pending) auth.signIn({ reopen: true }).catch(() => {});
    else startSignIn();
    return refreshSetup();
  }
  if (id === 'setup-cancel') {
    cancelSignIn();
    setup.error = AUTH_MESSAGES.cancelled;
    return refreshSetup();
  }
  if (id === 'setup-mic') {
    if (!IS_MAC) return null;
    return systemPreferences
      .askForMediaAccess('microphone')
      .catch((error) => log('warn', 'asking for the microphone failed', { error: String(error) }))
      .finally(refreshSetup);
  }
  if (id === 'setup-screen') {
    // Asking for the screen once shows macOS's own question and lists the app in System Settings.
    setSettings({ setup: { screen_asked: true } });
    if (!IS_MAC) return null;
    // macOS's question sends people to System Settings, and the switch there works only after Call.md reopens:
    // the card says so and offers Reopen, as after its own Open Settings.
    setup.openedScreen = true;
    return desktopCapturer
      .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
      .catch((error) => log('warn', 'asking for the screen failed', { error: String(error) }))
      .finally(refreshSetup);
  }
  if (id === 'setup-open-mic') return openPrivacySettings('microphone');
  if (id === 'setup-open-screen') {
    setup.openedScreen = true;
    refreshSetup();
    return openPrivacySettings('screen-capture');
  }
  if (id === 'setup-reopen') return restartApp();
  if (id === 'setup-later') {
    setup.step = 2;
    return updatePill('setup', setupPill());
  }
  if (id === 'setup-done') return finishSetup();
  if (id === 'setup-ai-skip' || id === 'setup-ai-continue') {
    // Done: the ones opened from here count as set up.
    const saved = getSettings().assistants || {};
    const done = id === 'setup-ai-continue' ? Object.fromEntries(['claude', 'chatgpt'].filter((a) => saved[a] === 'opened').map((a) => [a, 'setup'])) : {};
    setSettings({ assistants: { ...done, offered: true } });
    aiChanged();
    setup.note = null;
    return refreshSetup();
  }
  const route = /^setup-ai-connect-(claude|chatgpt)$/.exec(id);
  if (route) {
    connectAssistant(route[1], { from: 'setup' });
    return refreshSetup();
  }
  if (id === 'setup-welcome') {
    setup.welcome = false;
    return showSetup();
  }
  return null;
}

// ------------------------------------------------------------ hotkeys

/** The shortcuts that are registered right now (the saved ones, or the defaults when a saved one is taken). */
let activeKeys = { record: '', stop: '' };
/** Why a saved shortcut is not the one registered: 'taken', 'invalid', 'same' or null. */
let keyProblems = { record: null, stop: null };
let capturingKeys = false;

/** The record shortcut does what the round button does: record, pause or resume. */
function onRecordKey() {
  recordAction('hotkey');
}

function onStopKey() {
  stopAction();
}

/**
 * Registers the saved shortcuts. When one is taken by another app (Option+Space
 * often is) or cannot be used, it falls back to the default so a shortcut
 * always works where it can. Returns the problems with the saved shortcuts.
 */
function registerHotkeys({ fallback = true } = {}) {
  globalShortcut.unregisterAll();
  const saved = getSettings().hotkeys || {};
  const defaults = defaultHotkeys(process.platform);
  const problems = { record: null, stop: null };
  const next = { record: '', stop: '' };
  const tryBind = (accel, fn) => {
    if (!accel) return 'empty';
    try {
      return globalShortcut.register(accel, fn) ? null : 'taken';
    } catch {
      return 'invalid';
    }
  };
  for (const [name, fn] of [
    ['record', onRecordKey],
    ['stop', onStopKey],
  ]) {
    const accel = saved[name];
    const problem = name === 'stop' && sameShortcut(accel, next.record, process.platform) ? 'same' : tryBind(accel, fn);
    if (!problem) {
      next[name] = accel;
      continue;
    }
    if (problem === 'empty') continue;
    problems[name] = problem;
    if (fallback && !sameShortcut(accel, defaults[name], process.platform) && !sameShortcut(defaults[name], next.record, process.platform) && !tryBind(defaults[name], fn)) {
      next[name] = defaults[name];
    }
  }
  activeKeys = next;
  keyProblems = problems;
  capturingKeys = false;
  if (problems.record || problems.stop) log('warn', 'hotkeys', { problems, active: activeKeys });
  settingsChanged();
  return { problems, active: next };
}

// ---------------------------------------------------------- reminders

/**
 * Earlier builds could connect Google Calendar in the app. At launch its saved access is removed,
 * and so are the meetings it read into upcoming.json, since nothing keeps them current now; the
 * meetings Claude saved stay.
 */
function dropGoogleCalendar() {
  try {
    fs.rmSync(L.calendar, { force: true });
    const doc = store.readJson(L.upcoming, null);
    if (!doc || doc.source !== 'google') return;
    const kept = (Array.isArray(doc.events) ? doc.events : []).filter((e) => e && e.from !== 'google');
    if (kept.length) store.writeJson(L.upcoming, { ...S.upcomingDoc(kept), generated_at: doc.claude_at || doc.generated_at });
    else fs.rmSync(L.upcoming, { force: true });
    log('info', 'removed the Google Calendar list from an earlier build', { kept: kept.length });
  } catch (error) {
    log('warn', 'could not remove the Google Calendar connection from an earlier build', { error: String((error && error.message) || error).slice(0, 200) });
  }
}

function loadHandled() {
  const raw = store.readJson(path.join(DATA, 'reminders.json'), {}) || {};
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  return Object.fromEntries(Object.entries(raw.handled || {}).filter(([, at]) => at > cutoff));
}

function markHandled(id) {
  const handled = loadHandled();
  handled[id] = Date.now();
  store.writeJson(path.join(DATA, 'reminders.json'), { handled });
}

/**
 * Meeting reminders. One at a time; the next due one shows once this one is
 * answered or expires. During a recording, the next meeting's reminder offers
 * to stop and record it; if nobody answers, it asks again (record it?) when
 * that recording stops, while the meeting is still in its late window.
 */
function checkReminders() {
  const now = Date.now();
  const open = questions.get('reminder');
  if (open && !Q.reminderLive(open, now)) setPill('reminder', null);
  const settings = getSettings();
  if (settings.reminders.enabled === false || questions.get('reminder')) return;
  const events = S.normalizeUpcoming(store.readJson(L.upcoming, {}));
  const handled = new Set(Object.keys(loadHandled()));
  const due = S.dueReminders(events, now, { leadMs: (settings.reminders.lead_minutes || 2) * 60_000, handled });
  if (!due.length) return;
  const m = recorder.m;
  const pick = Q.pickReminder(due, { status: recorder.status, eventId: m && m.event ? m.event.id : null, startedAt: m ? m.startedAt : null, paused: dndActive(now) });
  pick.quiet.forEach((id) => markHandled(id));
  const event = pick.show;
  if (!event) return;
  markHandled(event.id);
  const { busy } = pick;
  // The call card at the top right asks (it shows even with the controls hidden), in place of a notification.
  setPill('reminder', { ...Q.reminderPill(event, now, { busy }), event });
}

// ------------------------------------------------------ control routes

function report(error) {
  log('error', 'action failed', { error: String((error && error.stack) || error) });
}

function hotkeysRegistered() {
  const is = (accel) => {
    try {
      return Boolean(accel) && globalShortcut.isRegistered(accel);
    } catch {
      return false;
    }
  };
  return { record: is(activeKeys.record), stop: is(activeKeys.stop) };
}

function routes() {
  return {
    'GET /status': () => ({
      ...recorder.publish(),
      widget_visible: widgetShown(),
      widget_bounds: widget && !widget.isDestroyed() ? widget.getBounds() : null,
      content_protected: contentProtected,
      signing_in: Boolean(auth.pending),
      version: PLUGIN.version,
      hotkeys: { ...activeKeys },
      hotkeys_registered: hotkeysRegistered(),
      hotkey_labels: { record: accelText(activeKeys.record), stop: accelText(activeKeys.stop) },
    }),
    // window: true opens the window picker on the controls for this recording; false records audio only (start --window / --no-window).
    'POST /start': (b) => recorder.start({ title: b.title, eventId: b.event_id, source: 'cli', ...(typeof b.window === 'boolean' ? { window: b.window } : {}) }),
    'POST /stop': () => recorder.stop('user'),
    'POST /pause': () => recorder.pause(),
    'POST /resume': () => recorder.resume(),
    'POST /mute': (b) => recorder.setMuted(b.side, b.muted !== false),
    'POST /signin': async (b) => {
      if (b.api_key) return signInWithKey(String(b.api_key));
      if (auth.status().signedIn) return { ok: true, status: 'signed_in', email: auth.status().email };
      startSignIn();
      return { ok: true, status: 'signin_opened', message: 'The sign-in page is open in the browser.' };
    },
    'POST /signout': () => signOut(),
    'POST /watch': (b) => recorder.watch({ prompt: b.prompt, label: b.label }),
    'POST /unwatch': (b) => recorder.unwatch({ id: b.id }),
    'POST /share': (b) => recorder.share({ meeting: b.meeting, what: b.what }),
    'POST /unshare': (b) => recorder.unsharePage({ meeting: b.meeting }),
    'POST /clip': (b) => recorder.clip({ meeting: b.meeting, start: b.start, end: b.end, title: b.title }),
    'POST /review': (b) => recorder.review(b.meeting || null, { open: b.open !== false && !b.refresh, refreshOnly: Boolean(b.refresh) }),
    'POST /upcoming': () => {
      checkReminders();
      return { ok: true };
    },
    'POST /show': () => {
      showControls();
      return { ok: true };
    },
    'POST /settings': (b) => {
      // { focus: 'apikey' } from an older CLI: there is no key field, so the Account tab opens.
      openSettings(b.focus === 'apikey' ? { tab: 'account' } : {});
      return { ok: true };
    },
    // Keep going: 30 more minutes before the length limit stops the recording.
    'POST /extend': () => recorder.extendLimit(),
    'POST /quit': (b) => {
      // { when_idle: true } (an update): only when nothing would be cut short.
      if (b && b.when_idle) {
        const busy = busyWith();
        if (busy.length) return { ok: false, busy: true, busy_with: busy, message: `Call.md is ${busy.map((k) => BUSY_WORDS[k] || k).join(', ')}, so it keeps running for now.` };
      }
      // A recording still processing: Call.md closes once it is ready, as Quit in the menu does.
      if (!recorder.m && recordingNotReady()) {
        quitAfterProcessing();
        return { ok: true, waiting: true, message: `${NAME} closes once the recording is ready.` };
      }
      setTimeout(() => quitApp(), 100);
      return { ok: true };
    },
  };
}

const BUSY_WORDS = {
  recording: 'recording',
  starting: 'starting a recording',
  saving: 'saving a recording',
  coach_review: 'writing a call review',
  export: 'fetching a recording link',
  delivery: 'sending a recording to VideoDB',
  signing_in: 'waiting for a sign-in',
};

/** What a restart would cut short: a recording starting, running or being saved, a sign-in, the work after a meeting. */
function busyWith() {
  const busy = [...recorder.busyWith()];
  if (auth && auth.pending && !busy.includes('signing_in')) busy.push('signing_in');
  return busy;
}

let endpoint = null; // { port, token } of the control server, for recorder.json

function writeRecorderJson(port, token) {
  store.writeJson(L.recorderJson, {
    pid: process.pid,
    exe: process.execPath, // lets the CLI tell this recorder from another program that got the same process id after a reboot
    // The runtime folder this recorder runs from (an update installs a new one beside it). The CLI takes a
    // recorder.json naming a runtime that is gone for a stale one, so a folder that is not there is left out.
    ...(fs.existsSync(RUNTIME) ? { runtime: RUNTIME } : {}),
    port,
    token,
    version: PLUGIN.version,
    plugin_root: PLUGIN.root,
    started_at: new Date().toISOString(),
    data_dir: DATA,
    meetings_dir: L.meetings,
    platform: `${process.platform}-${process.arch}`,
  });
}

/** recorder.json is missing or names another process (removed as stale, or overwritten): this recorder writes it again. */
function ensureRecorderJson() {
  if (!endpoint) return;
  const current = store.readJson(L.recorderJson, null);
  if (current && current.pid === process.pid && current.port === endpoint.port) return;
  log('info', 'recorder.json was missing or named another process; writing it again', { had_pid: current ? current.pid || null : null });
  writeRecorderJson(endpoint.port, endpoint.token);
}

function removeRecorderJson() {
  const current = store.readJson(L.recorderJson);
  if (current && current.pid === process.pid) {
    try {
      fs.unlinkSync(L.recorderJson);
    } catch {
      // already gone
    }
  }
}

// ------------------------------------------------------------ Windows

/** Quotes one command-line argument for a Windows shortcut. */
function quoteArg(a) {
  if (!/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Windows shows an app's notifications only when a Start Menu shortcut
 * carries its AppUserModelID. Call.md writes one (it also opens the
 * controls), updated when the recorder moves to a new version.
 */
function windowsIdentity() {
  if (!IS_WIN) return;
  app.setAppUserModelId(APP_ID);
  // The installed app: its installer made the Start Menu shortcut, with this ID, and removes it on uninstall.
  if (standaloneAppPath()) return;
  try {
    const icon = path.join(DATA, 'electron', 'call-md.ico');
    if (!fs.existsSync(icon)) store.writeFileAtomic(icon, appIco());
    const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Call.md.lnk');
    const args = process.argv
      .slice(1)
      .filter((a) => !/^--(remote-debugging|inspect)/.test(a))
      .map(quoteArg)
      .join(' ');
    const want = { target: process.execPath, args, appUserModelId: APP_ID, description: 'Call.md by VideoDB: meeting recorder for Claude', icon, iconIndex: 0 };
    let have = null;
    try {
      have = shell.readShortcutLink(link);
    } catch {
      have = null;
    }
    if (have && have.target === want.target && have.args === want.args && have.appUserModelId === APP_ID && have.icon === icon) return;
    const ok = shell.writeShortcutLink(link, have ? 'replace' : 'create', want);
    log(ok ? 'info' : 'warn', ok ? 'start menu shortcut written' : 'could not write the start menu shortcut', { link });
  } catch (error) {
    log('warn', 'start menu shortcut failed', { error: String(error) });
  }
}

// --------------------------------------------------------------- quit

const QUIT_WAIT_MS = 20_000; // how long quitting waits for a recording to finish saving
let quitting = false;
let exiting = false;
let confirmingQuit = false;
let quitDirect = false; // app.quit() from Call.md itself; any other Quit (the Dock, ⌘Q, Activity Monitor) asks first

function quitApp() {
  quitDirect = true;
  app.quit();
}

/** Quit from the menu. During a recording it asks first; the recording is saved before Call.md closes. */
async function requestQuit({ fromMenu = false } = {}) {
  if (fromMenu && Q.quitNeedsConfirm(recorder.status)) {
    if (confirmingQuit) return;
    confirmingQuit = true;
    let response = 1;
    try {
      if (IS_MAC) app.focus({ steal: true });
      ({ response } = await dialog.showMessageBox({
        type: 'question',
        title: NAME,
        buttons: ['Stop and quit', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        message: 'Stop the recording and quit?',
        detail: 'The recording is saved first. Call.md then stays closed, and meeting reminders stop, until you record again.',
      }));
    } catch (error) {
      report(error);
    } finally {
      confirmingQuit = false;
    }
    if (response !== 0) return;
    // Stop and quit: stopped and saved here, then processed before Call.md closes, as a recording already stopped is.
    // (Quitting at once would leave the processing to the next start.)
    setWidgetVisible(false);
    await recorder.stop('quit').catch(report);
    quitAfterProcessing();
    return;
  } else if (fromMenu && recordingNotReady()) {
    // A recording still being saved or processing: no question. The controls go at once, and Call.md quits by itself once it is
    // ready (at most QUIT_AFTER_PROCESSING_MS; what is left goes on at the next start).
    quitAfterProcessing();
    return;
  }
  // Stay quit: new sessions do not relaunch it until the user records again.
  if (fromMenu) store.writeJson(path.join(DATA, 'quit.json'), { at: new Date().toISOString() });
  quitApp();
}

const QUIT_AFTER_PROCESSING_MS = 30 * 60_000; // a long call can take this long to process
/** A stopped recording still being saved, or processing: quitting waits for it rather than asking. */
const recordingNotReady = () => recorder.busyWith().some((b) => b === 'saving' || b === 'delivery');
let quitPending = null;
function quitAfterProcessing() {
  // A second Quit while waiting (the tray icon is still there) asks before it cuts the processing short.
  if (quitPending) {
    confirmQuitNow().catch(report);
    return;
  }
  log('info', 'quit waits for a recording still processing');
  setWidgetVisible(false);
  notify({ body: `${NAME} closes once your recording is ready.` });
  const startedAt = Date.now();
  let quiet = 0; // two quiet checks in a row: no gap between saving and processing ends it early
  quitPending = setInterval(() => {
    // A recording started while waiting (the shortcut, a call card) calls the quit off.
    if (Q.quitNeedsConfirm(recorder.status)) {
      clearInterval(quitPending);
      quitPending = null;
      log('info', 'quit called off: a recording started');
      return;
    }
    quiet = recordingNotReady() ? 0 : quiet + 1;
    if (quiet < 2 && Date.now() - startedAt < QUIT_AFTER_PROCESSING_MS) return;
    clearInterval(quitPending);
    quitPending = null;
    store.writeJson(path.join(DATA, 'quit.json'), { at: new Date().toISOString() });
    quitApp();
  }, 2000);
}

let askingQuitNow = false;
async function confirmQuitNow() {
  if (askingQuitNow) return;
  askingQuitNow = true;
  let response = 0;
  try {
    if (IS_MAC) app.focus({ steal: true });
    ({ response } = await dialog.showMessageBox({
      type: 'question',
      title: NAME,
      buttons: ['Keep processing', 'Quit now'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      message: 'Your recording is still processing.',
      detail: `${NAME} closes by itself once it is ready. Quit now, and it finishes the next time ${NAME} opens.`,
    }));
  } finally {
    askingQuitNow = false;
  }
  if (response !== 1 || !quitPending) return;
  clearInterval(quitPending);
  quitPending = null;
  log('info', 'quit now, with a recording still processing');
  store.writeJson(path.join(DATA, 'quit.json'), { at: new Date().toISOString() });
  quitApp();
}

/** Stops and saves a recording (waiting up to QUIT_WAIT_MS), then exits. */
async function shutdownAndExit(why) {
  log('info', 'quitting', { why, recording: Boolean(recorder && recorder.m) });
  // Decided before the recorder stops: an update never goes in over a recording or one still processing.
  const busyAtQuit = updatesBusy();
  const timer = setTimeout(() => {
    log('warn', 'quitting: the recording took too long to save; the next launch finishes it', { why });
    exitNow();
  }, QUIT_WAIT_MS);
  try {
    if (recorder) await recorder.shutdown();
  } catch (error) {
    report(error);
  }
  clearTimeout(timer);
  await updateOnQuit(why, busyAtQuit);
  exitNow();
}

function exitNow() {
  if (exiting) return;
  exiting = true;
  try {
    globalShortcut.unregisterAll();
  } catch {
    // shutting down
  }
  removeRecorderJson();
  app.exit(0);
}

function beginQuit(why) {
  if (quitting) return;
  quitting = true;
  dropHeldCall();
  shutdownAndExit(why);
}

/**
 * Windows is ending the session (shut down, restart, sign out). recorder.json
 * goes first, so a reboot never leaves a stale one behind. A recording asks
 * Windows to wait while it is stopped and saved; with nothing recording,
 * Call.md waits for the session to really end (the user may still cancel).
 */
function onSessionEnd(event, phase) {
  const recording = Boolean(recorder && (recorder.m || recorder.startPromise));
  if (phase === 'query' && !recording) return;
  removeRecorderJson();
  if (phase === 'query' && event && typeof event.preventDefault === 'function') event.preventDefault();
  beginQuit(`session-${phase}`);
}

// --------------------------------------------------------------- updates

/*
 * The standalone app (the disk image's Call.md.app, Windows' installed Call.md, or Linux's /opt/Call.md) updates itself from Call.md's signed feed at
 * artifacts.videodb.io/call.md-v2 (lib/updates.js), as Call.md 1.1.0 does: it looks 3 min
 * after launch and every 4 hours, downloads and checks a newer version in the background, and puts
 * it in when Call.md quits, never over a recording or one still processing. A development run and a
 * plugin's app (built on the person's Mac, updated with the plugin) have no updater.
 */
let updater = null;
let updateTimers = [];
let updateRestart = false; // quitting to put the update in, then open again

/** The installed Call.md.app (Windows and Linux: the folder holding Call.md's program) when this is the standalone app, else null. */
function standaloneAppPath() {
  if (!(IS_MAC || IS_WIN || IS_LINUX) || !INSTALLED) return null;
  const config = store.readJson(path.join(__dirname, '..', '..', 'callmd.json'), null); // Contents/Resources/app/callmd.json, or resources/app/callmd.json on Windows
  if (!config || config.standalone !== true) return null;
  return IS_WIN || IS_LINUX ? path.dirname(process.execPath) : path.resolve(process.execPath, '..', '..', '..');
}

function startUpdates() {
  const appPath = standaloneAppPath();
  if (!appPath) return;
  updater = createUpdater({
    version: PLUGIN.version || '0.0.0',
    appPath,
    updatesDir: path.join(DATA, 'updates'),
    // Development only (CALL_MD_DEV=1): another feed, for trying an update end to end; it must still be signed with Call.md's update key.
    ...(process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_UPDATE_FEED ? { feedUrl: process.env.CALL_MD_UPDATE_FEED } : {}),
    log: (message) => log('info', 'updates', { message }),
  });
  try {
    updater.tidy();
  } catch (error) {
    log('warn', 'could not tidy the updates folder', { error: String(error) });
  }
  // What each look found, in the log: the updater says nothing itself while Call.md is up to date.
  const check = () =>
    updater
      .check()
      .then(() => log('info', 'update check', { state: updater.shown().state, version: updater.shown().version || null }))
      .catch(report);
  // Development only: the first look sooner, for trying an update end to end.
  const first = process.env.CALL_MD_DEV === '1' && Number(process.env.CALL_MD_UPDATE_FIRST_MS) > 0 ? Number(process.env.CALL_MD_UPDATE_FIRST_MS) : 3 * 60_000;
  updateTimers = [setTimeout(check, first), setInterval(check, 4 * 3_600_000)];
  log('info', 'updates on', { app: appPath, first_check_s: Math.round(first / 1000) });
}

function updatesBusy() {
  try {
    return Boolean(recorder) && recorder.busyWith().length > 0;
  } catch {
    return true;
  }
}

/**
 * As Call.md quits from its menu (or to update): a checked update goes in once this process has
 * exited, and Call.md opens again when that was asked. Not at a system shutdown or sign-out, which
 * could stop the swap half way; then it goes in at the next quit.
 */
async function updateOnQuit(why, busy) {
  for (const timer of updateTimers) clearTimeout(timer);
  if (!updater || !updater.hasUpdate() || busy || !['quit', 'update'].includes(why)) return false;
  if (!updateRestart && getSettings().update_on_quit === false) return false;
  let started = false;
  try {
    started = await updater.applyOnQuit({ reopen: updateRestart });
  } catch (error) {
    report(error);
  }
  // A restart Call.md asked for must not leave it closed: if the update did not start, the same version opens again.
  if (updateRestart && !started) app.relaunch();
  return started;
}

/** What a check says, as Call.md 1.1.0 says it. */
function updateCheckMessage(state) {
  if (state === 'current') return 'Call.md is up to date.';
  if (state === 'unavailable') return IS_LINUX ? 'Install Call.md from its package to get updates.' : 'Move Call.md to your Applications folder to get updates.';
  return 'Could not check for updates. Try again later.';
}

/**
 * Help ▸ Check for Updates… (and Settings, About): looks now, then says how it went. An update that
 * is ready offers a restart, unless a recording is being made or processed: it then goes in later.
 */
async function checkForUpdates({ parent = null } = {}) {
  if (!updater) return { ok: false };
  try {
    await updater.checkNow();
  } catch (error) {
    report(error);
  }
  const state = updater.shown().state;
  const box = (options) => {
    if (IS_MAC) app.focus({ steal: true });
    return parent ? dialog.showMessageBox(parent, { title: NAME, noLink: true, ...options }) : dialog.showMessageBox({ title: NAME, noLink: true, ...options });
  };
  if (updater.hasUpdate()) {
    if (updatesBusy()) {
      await box({ message: 'A Call.md update is ready.', detail: 'It goes in once the recording has finished processing.', buttons: ['OK'] });
      return { ok: true, state };
    }
    const { response } = await box({ message: 'A Call.md update is ready.', buttons: ['Restart and Update', 'Later'], defaultId: 0, cancelId: 1 });
    if (response === 0 && !updatesBusy()) {
      updateRestart = true;
      beginQuit('update');
    }
    return { ok: true, state };
  }
  await box({ message: updateCheckMessage(state), buttons: ['OK'] });
  return { ok: true, state };
}

// --------------------------------------------------------------- boot

async function boot() {
  // A Mac copy run from the disk image or Downloads cannot update itself or open at login: offer to move it.
  const movePath = IS_MAC ? app.getPath('exe') : '';
  if (IS_MAC && INSTALLED && !app.isInApplicationsFolder() && getSettings().move_declined !== movePath) {
    app.focus({ steal: true });
    const { response } = await dialog.showMessageBox({
      type: 'question',
      message: 'Move Call.md to your Applications folder?',
      detail: 'Call.md updates itself and opens at login only from there.',
      buttons: ['Move to Applications', 'Not Now'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      try {
        if (app.moveToApplicationsFolder()) return; // it reopens from Applications
      } catch (error) {
        log('warn', 'could not move to Applications', { error: String(error) });
      }
    } else {
      setSettings({ move_declined: movePath }); // Not Now: not asked again for this copy
    }
  }
  applyAppearance(); // Settings and the call card: System, Light or Dark
  nativeTheme.on('updated', () => { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setBackgroundColor(settingsBackground()); });
  // Call.md is in the Dock. A source run shows Electron's icon there unless given Call.md's.
  if (IS_MAC && app.dock && !INSTALLED) {
    const icon = path.join(__dirname, '..', 'build', 'icon.icns');
    if (fs.existsSync(icon)) app.dock.setIcon(nativeImage.createFromPath(icon));
  }
  setAppMenu();
  const certificates = trustSystemCertificates();
  if (certificates) log('info', 'trusting the system certificates too', { count: certificates });
  windowsIdentity();
  store.writeJson(L.current, {});
  // Running again: the user's Quit from the menu no longer applies (scripts/lib/common.mjs quitByUser).
  try {
    fs.unlinkSync(path.join(DATA, 'quit.json'));
  } catch {
    // not quit by the user
  }
  // For the starter inside the macOS app, and Restart on Windows: where this recorder is (see boot/boot.js).
  store.writeJson(path.join(DATA, 'launch.json'), { main: __filename, version: PLUGIN.version, runtime: RUNTIME, at: new Date().toISOString() });
  trayImages = trayPngs();

  // After an update, a Screen Recording entry made for an earlier build that no longer works is cleared,
  // so macOS asks again instead of showing Call.md switched on while it cannot record (lib/after-update.js).
  if (IS_MAC) {
    try {
      const resets = await afterUpdate({
        version: PLUGIN.version || '0',
        lastVersion: getSettings().last_version || null,
        packaged: INSTALLED,
        screenStatus: () => systemPreferences.getMediaAccessStatus('screen'),
        saveVersion: (version, askAgain) => setSettings({ last_version: version, ...(askAgain ? { setup: { screen_asked: false } } : {}) }),
      });
      for (const { id, cleared } of resets) {
        log(cleared ? 'info' : 'warn', 'Screen Recording reset after update', { id, cleared });
      }
    } catch (error) {
      log('warn', 'could not check permissions after an update', { error: String(error) });
    }
    // Call.md 1.x on this Mac: its entries, switched on under the same name, are cleared once, without asking.
    resetOldApp({ checked: getSettings().old_app_checked === true, packaged: INSTALLED, markChecked: () => setSettings({ old_app_checked: true }) })
      .then((cleared) => cleared && log('info', "cleared Call.md 1.x's permission entries"))
      .catch((error) => log('warn', "could not clear Call.md 1.x's permission entries", { error: String(error) }));
  }

  auth = new Auth({
    fetch: (url, init) => net.fetch(url, init),
    openExternal: (url) => openWeb(url),
    // A console sign-in shows setup's Connect card, where the key is pasted; the console is a link there.
    showSignIn: () => showSetup(),
    // The page at the end of a browser sign-in goes on to VideoDB in the assistant this person uses.
    afterSignIn: () => afterSignIn({ servers: SERVERS, installed: installedFresh() }),
    onSignInPage: (next) => noteSignInPage(next),
    load: () => credentials.load(),
    save: (value) => credentials.save(value),
    clear: () => credentials.clear(),
    getSettings,
    patchSettings: setSettings,
    // Development only: CALL_MD_DEV=1 CALL_MD_SIGN_IN=browser tries "Sign in with VideoDB" without changing release.json.
    ...(process.env.CALL_MD_DEV === '1' && (process.env.CALL_MD_SIGN_IN === 'browser' || process.env.CALL_MD_SIGN_IN === 'console') ? { signInMode: process.env.CALL_MD_SIGN_IN } : {}),
    log,
  });
  dropGoogleCalendar();

  recorder = new Recorder({
    dataDir: DATA,
    // How many displays are connected: a remembered display beyond them is unplugged.
    displayCount: () => {
      try {
        return screen.getAllDisplays().length;
      } catch {
        return null;
      }
    },
    // The main display's name for the screen button ("Built-in Retina Display"); none when the system gives none.
    mainDisplayName: () => {
      try {
        return screen.getPrimaryDisplay().label || null;
      } catch {
        return null;
      }
    },
    meetingWatch: true, // calls noticed between recordings (lib/meeting-watch.js)
    claudeApp: () => (assistantRoutes().find((r) => r.id === 'claude') || {}).opens === 'app', // the call's page opens Claude where Ask does
    sdk: sdk || { connect: () => { throw new Error('Call.md is not fully installed. Ask Claude to run the Call.md doctor.'); } },
    CaptureClient,
    auth,
    getSettings,
    patchSettings: setSettings,
    log,
    ui: {
      state: (snap) => {
        onRecorderState(snap);
        pushState();
        refreshTray();
      },
      pill: onRecorderPill,
      flash,
      caption,
      meeting: (signal, info) => onMeeting(signal, info),
    },
    notify: recorderNotify,
    openExternal: (url) => openWeb(url, BILLING_URL),
    openReview: (file, opts = {}) => openInBrowser(file, { background: Boolean(opts && opts.background) }).catch((e) => log('warn', 'could not open the review', { error: String(e) })),
    fetch: (url, init) => net.fetch(url, init),
    platform: RECORD_PLATFORM,
    arch: RECORD_ARCH,
    runtimeKey: RUNTIME_KEY,
    windowRecording: WINDOW_ON,
    // A recording is a video in the account now: the moment to ask about Claude and ChatGPT, once.
    askConnect: (moment) => askConnect(moment),
    // What a recording records on screen when nothing was chosen: the main display, or nothing.
    get screenDefault() {
      return getSettings().screen_default === 'off' ? 'off' : 'display';
    },
  });

  if (!recorder.lastMeeting) {
    // The last meeting, for the Ask button: its folder found again from its id (meetings moved to ~/Call.md).
    const saved = store.readJson(L.state, {}) || {};
    const last = saved.last_meeting;
    if (last && P.isMeetingId(last.id) && fs.existsSync(P.meetingDir(DATA, last.id))) recorder.lastMeeting = { ...last, dir: P.meetingDir(DATA, last.id) };
  }

  tray = new Tray(trayImageFor('idle'));
  if (!IS_MAC) tray.on('click', () => tray.popUpContextMenu());
  // The controls show every time call-md starts, whatever was hidden last time.
  if (getSettings().widget.visible === false) setSettings({ widget: { visible: true } });
  createWidget();
  cardWin = createCardWindow({ log, onAction: cardAction, onMenu: cardMenu, onExpired: cardExpired, contentProtected: () => contentProtected, platform: process.platform });
  refreshTray(true);
  registerHotkeys(); // a shortcut that does not work is said in Settings, under Shortcuts
  // The menu follows the clock too: the Ask item goes an hour after a meeting.
  setInterval(() => refreshTray(), 20_000).unref();
  setInterval(() => guideSignIn(), 60_000).unref(); // a sign-in that runs out while Call.md is open
  const replaceWidget = () => {
    anchor = savedAnchor() || defaultAnchor();
    placeWidget();
    rearmClickThrough('display'); // a Remote Desktop reconnect changes the display too
  };
  screen.on('display-added', replaceWidget); // back to the saved place when its display returns
  screen.on('display-removed', replaceWidget);
  // The screen button names the display a recording would use, which can change as displays come and go.
  screen.on('display-added', () => pushState());
  screen.on('display-removed', () => pushState());
  screen.on('display-metrics-changed', replaceWidget);
  if (IS_WIN) {
    // A lock, a sleep or a Remote Desktop reconnect can drop the controls' mouse hook (rearmClickThrough).
    for (const event of ['unlock-screen', 'resume']) powerMonitor.on(event, () => setTimeout(() => rearmClickThrough(event), 1000));
    setInterval(() => rearmClickThrough('timer'), CLICK_HOOK_REARM_MS).unref();
  }

  const { port, token } = await startControlServer(routes(), { log });
  endpoint = { port, token };
  writeRecorderJson(port, token);
  recorder.publish();
  recorder.resumeExportPolls();

  setInterval(checkReminders, 15_000).unref();
  setTimeout(checkReminders, 2_000);
  fs.watch(DATA, (_type, name) => {
    if (name !== 'upcoming.json') return;
    setTimeout(checkReminders, 300);
  });

  // Sleep stops the clock; on waking the recorder reopens connections that rarely survive a sleep,
  // or, after 15 minutes or more asleep, stops and saves the recording and says why.
  powerMonitor.on('suspend', () => {
    Promise.resolve()
      .then(() => recorder.onSleep())
      .catch(report);
  });
  powerMonitor.on('resume', () => {
    Promise.resolve()
      .then(() => recorder.onWake())
      .catch(report);
  });
  // macOS and Linux: the system is shutting down. Save first (Electron asks the system to wait).
  powerMonitor.on('shutdown', (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    removeRecorderJson();
    beginQuit('system-shutdown');
  });

  if (!sdk || !CaptureClient) {
    const text = 'Call.md is not fully installed, so it cannot record yet. Ask Claude to run the Call.md doctor.';
    notify({ body: text });
    flash({ kind: 'hint', tag: NAME, text, ms: 15000 });
  } else if (!auth.status().signedIn && credentials.unreadable()) {
    // Signed in before, but the saved sign-in could not be read (an earlier version kept it with the keychain, or its key is gone): say so, and the ways back in.
    guideSignIn(SIGNED_OUT_TEXT);
    notify({ body: SIGNED_OUT_TEXT });
  } else if (needsSetup()) {
    // (A permission that stopped working after an update was cleared above, so the card asks for it afresh.)
    // First run, or signed out: setup shows on the controls, which are there at once.
    showSetup();
  } else if (!auth.status().signedIn && !getSettings().signin_prompted && auth.mode() !== 'console') {
    setSettings({ signin_prompted: true });
    setTimeout(() => startSignIn(), 1500);
  }
  startUpdates();
  // Once per version, in the background and never during a recording: what older versions left behind goes, without asking (lib/tidy.js).
  require('./lib/tidy').tidyLater({ installed: INSTALLED, version: PLUGIN.version, exe: app.getPath('exe'), dataDir: DATA, trash: (p) => shell.trashItem(p), busy: () => quitting || updatesBusy(), doneVersion: () => getSettings().tidied_version, markDone: (v) => setSettings({ tidied_version: v }), log });
  log('info', 'recorder ready', { version: PLUGIN.version, port, platform: `${process.platform}-${process.arch}`, servers: SERVERS.name });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Opened again from Finder, Spotlight, the Start Menu or a relaunch: show the controls.
    if (widget) showControls();
    // Something started a second copy because it could not find this one: make sure it can.
    try {
      ensureRecorderJson();
    } catch (error) {
      report(error);
    }
  });
  app.on('window-all-closed', () => {
    // a tray app keeps running without windows
  });
  app.on('before-quit', (event) => {
    if (exiting) return;
    event.preventDefault();
    // Quit from the Dock tile or ⌘Q asks what Quit in the menu asks (a recording, one still processing).
    if (quitDirect || quitting || !recorder) beginQuit('quit');
    else {
      log('info', 'quit asked from outside Call.md (the Dock, ⌘Q or the system)');
      requestQuit({ fromMenu: true }).catch(report);
    }
  });
  // The Dock tile clicked: the controls come back, as when Call.md is opened again.
  app.on('activate', () => {
    if (widget) showControls();
  });
  process.on('SIGTERM', () => quitApp());
  process.on('SIGINT', () => quitApp());
  process.on('uncaughtException', (error) => log('error', 'uncaught', { error: String(error && error.stack) }));
  process.on('unhandledRejection', (error) => log('error', 'unhandled rejection', { error: String((error && error.stack) || error) }));
  app.whenReady().then(boot).catch((error) => {
    log('error', 'boot failed', { error: String(error && error.stack) });
    app.exit(1);
  });
}
