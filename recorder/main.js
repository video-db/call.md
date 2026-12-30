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
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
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
  utilityProcess,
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
const { callsOpenIn, loadSettings, saveSettingsFile, sanitizePatch, sanitizeTranscript } = require('./lib/settings');
const { keyText, keyLabel, defaultHotkeys, SUGGESTED_RECORD_KEYS, sameShortcut, shortcutNote, changeWarning, captureTexts } = require('./lib/keys');
const { Auth, isWebUrl, looksLikeApiKey, MESSAGES: AUTH_MESSAGES } = require('./lib/auth');
const { savedSignIns } = require('./lib/credentials');
const Card = require('./lib/connect-card');
const ChatGPTDraft = require('./lib/chatgpt-draft');
const { createRestart } = require('./lib/chatgpt-restart');
const { processControl } = require('./lib/chatgpt-process');
const CodexConfig = require('./lib/codex-config');
const Clients = require('./lib/connected-clients');
const { SHOW_CONNECTED, firstChoice, installedAssistants, installedWatcher, packagesDue, launchProgram, downloadPage, routes: askRoutes, askAbout, askQuestion, cleanQuestion, callsQuestion, askLink, appPath: assistantAppPath, ASK_AFTER_MS } = require('./lib/assistants');
const { Recorder } = require('./lib/recorder');
const { windowSupport, WINDOW_RECORDING, SCREEN_OPTIONAL, captureEnded } = require('./lib/capture');
const { startControlServer, unknownEndpoint } = require('./lib/control');
const localMcp = require('./lib/local-mcp');
const codexMcp = require('./lib/codex-mcp');
const { trayPngs, appIco } = require('./lib/icons');
const { LANGUAGES } = require('./lib/languages');
const { BILLING_URL, creditFoot, isBlocked } = require('./lib/credits');
const { SERVERS } = require('./lib/release');
const CONSOLE_HOST = SERVERS.console ? new URL(SERVERS.console).host : null;
const { afterUpdate, resetEarlierBuild, resetOldApp } = require('./lib/after-update');
const Education = require('./lib/education');
const SampleCall = require('./lib/sample-call');
const WhatsNewPage = require('./lib/whats-new-page');
const { createPreviews } = require('./lib/previews');
const { createUpdater, DEVELOPER_ID_TEAM } = require('./lib/updates');
const { captureLeft } = require('./lib/capture-left');
const { offerMove } = require('./lib/mac-move');
const { DEFAULT_COACH_PROMPT, MAX_COACH_PROMPT } = require('./lib/coach-ai');
const { trayMenu, controlsMenu, appMenu, HELP_LINKS, recentCallsMenuItems, header: menuHeader, menuSymbolImage } = require('./lib/menus');
const Q = require('./lib/prompts');
const { createReminderMemory } = require('./lib/reminder-memory');
const CC = require('./lib/callcard');
const { frontApp } = require('./lib/frontapp');
const { createAppIcons } = require('./lib/app-icon');
const { createCardWindow } = require('./cardwin');
const { createSidePanel } = require('./sidepanel');
const Calendar = require('./ui/coming-up-rules');
const SideRules = require('./ui/sidepanel-rules');
const { createAppWindow } = require('./appwin');
const appData = require('./lib/app-data');
const { checkFolder } = require('./lib/agent-programs');
const acp = require('./lib/acp');
const claudeDirect = require('./lib/claude-direct');
const localAgents = require('./lib/local-agents');
const codexConnectors = require('./lib/codex-connectors');
const claudeConnectors = require('./lib/claude-connectors');
const answerHere = require('./lib/answer-here');
const DC = require('./lib/during-call');
const SS = require('./lib/screen-share');
const meetingsJob = require('./lib/meetings-job');
const Tips = require('./lib/tips');
const agentSkills = require('./lib/agent-skills');
const { createUpgrade } = require('./lib/upgrade');
const summaryEngines = require('./lib/summary-engines');
const features = require('./lib/features');
const meetingsSync = require('./lib/meetings-sync');
const SP = require('./lib/speakers');
const { invitees } = require('./lib/invitees');
const agentSignIn = require('./lib/agent-signin');
const windows = require('./windows'); // what every Call.md window shares
const Startup = require('./lib/startup');
// Ubuntu's default GNOME on Wayland ignores always-on-top for Wayland windows, so other windows would cover the
// floating controls. Through XWayland it holds (lib/startup.js ozonePlatform). Chromium picks its display backend
// before this file runs: appendSwitch and ELECTRON_OZONE_PLATFORM_HINT come too late (checked on Electron 42), so the
// first start runs again with the flag, before anything else here has run. A flag that was given is left as it is.
const OZONE_START = Startup.ozoneStart();
Startup.clearRelaunchMarker(); // read above; the flag in the arguments stops a third start, and the marker must not reach the updater's start
const OZONE = OZONE_START.want;
if (OZONE_START.relaunch) {
  process.env[Startup.RELAUNCHED] = '1'; // the second copy never starts a third
  app.relaunch({ args: OZONE_START.args });
  app.exit(0);
  process.exit(0); // as above: nothing below runs in this copy
}
// Electron fills in the switch itself (wayland, from its auto choice), so only an x11 value is the one asked for.
const XWAYLAND = Boolean(OZONE) && app.commandLine.getSwitchValue('ozone-platform') === OZONE;
if (XWAYLAND) windows.useXWayland();
const Taskbar = require('./lib/taskbar');
const { ensureStartMenuLink } = require('./lib/start-menu-link');
const PageNotice = require('./lib/page-notice');
const Consent = require('./lib/consent');
const Layout = require('./ui/layout');
const CAP = require('./ui/captions'); // the live transcript's rules, shared with the controls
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
codexMcp.useRuntime(RUNTIME); // its TOML parser is in the runtime folder, like the VideoDB SDK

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
app.setPath('userData', P.userPath(path.join(DATA, 'electron')));

/** The system's certificates join Node's, for company networks that inspect TLS (see lib/startup.js). */
function trustSystemCertificates() {
  try {
    return Startup.trustSystemCertificates();
  } catch (error) {
    log('warn', 'could not add the system certificates', { error: String(error) });
    return 0;
  }
}
// On a Mac, GPU drawing stays on: with it off, every page and tab change in the Call.md window froze for 60–90 ms
// (measured 10 Dec 2026). Windows and Linux keep it off until the see-through floating windows are checked there with it
// on: some graphics drivers draw a transparent window's background black.
if (process.platform !== 'darwin') app.disableHardwareAcceleration();
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=128');

const getSettings = () => loadSettings(L.settings);

/**
 * A change saved to settings.json: { ok, settings, error }. When it cannot be saved (the file could not be read, or not
 * written), nothing is written over it, the failure is logged, and ok is false, for callers that must not go on as if
 * it were saved (Settings, setup, the update clean-up). settings: what is saved now.
 */
function saveSettings(patch) {
  const r = saveSettingsFile(L.settings, patch);
  if (r.ok) return r;
  log('error', 'settings not saved', { error: String((r.error && r.error.message) || r.error), code: (r.error && r.error.code) || null, fields: Object.keys(patch || {}) });
  return { ...r, settings: getSettings() };
}

/** A change saved, with what follows from it (analytics' consent, the windows that show settings): saveSettings's answer. */
function applySettings(patch) {
  // Share usage data (lib/analytics.js createConsent): off stops analytics in memory before the save, with a new consent
  // generation, and the opt-out goes with every save until one is written; on counts only once saved; a save that
  // finds it off on disk (a damaged settings.json started again) turns it off here too, and saves the new generation.
  const toSave = consent.beforeSave(patch);
  const saved = saveSettings(toSave);
  const again = consent.afterSave(saved, toSave);
  if (again) saveSettings(again);
  if (!saved.ok) return saved;
  settingsChanged();
  return saved;
}

/** A change saved best-effort (preferences remembered on the way): a failure is logged; the settings as saved. */
function setSettings(patch) {
  return applySettings(patch).settings;
}

/** A change that must be saved before going on: true once saved; false (logged) when it could not be. */
function trySettings(patch) {
  return applySettings(patch).ok;
}

/*
 * Product analytics (lib/analytics.js): named events from its catalogue, sent from here only, never meeting content.
 * Off in development and tests, in a build without a key, and when Share usage data is off (Settings, About).
 */
const Analytics = require('./lib/analytics');
// Settings as they were when this run began, before setup or an update check changes them: a first install is told
// from an update by these (launchEvents).
const SETTINGS_AT_LAUNCH = Analytics.launchSettings(L.settings);
// Consent is checked for every event, write and request. Keep disk reads off that path.
const shareAtLaunch = SETTINGS_AT_LAUNCH !== null && SETTINGS_AT_LAUNCH.share_usage !== false;
// This consent's generation, from settings.json; a new one is made (and saved at boot) for a run that shares usage
// data and has none yet. Events and state are stamped with it, and anything from another generation is dropped.
const savedGeneration = SETTINGS_AT_LAUNCH && /^[0-9a-f-]{36}$/.test(String(SETTINGS_AT_LAUNCH.analytics_generation || '')) ? SETTINGS_AT_LAUNCH.analytics_generation : null;
let consent = null; // made just below, once analytics exists
const analytics = Analytics.createAnalytics({
  config: Analytics.resolveConfig({ installed: INSTALLED, callmd: store.readJson(path.join(__dirname, '..', '..', 'callmd.json'), null), release: require('./lib/release.json') }),
  dataDir: DATA,
  consent: () => consent.sharing(),
  generation: () => consent.generation(),
  version: PLUGIN.version || pkg.version,
  osVersion: (() => {
    try {
      return process.getSystemVersion().split('.').slice(0, 2).join('.');
    } catch {
      return null;
    }
  })(),
  log,
  post: Analytics.analyticsPost(net.fetch.bind(net)),
});
consent = Analytics.createConsent({ share: shareAtLaunch, generation: savedGeneration || (shareAtLaunch ? crypto.randomUUID() : null), analytics });
log('info', 'analytics', { on: analytics.enabled(), why: analytics.why() });
if (IS_LINUX) log('info', 'display backend', { backend: XWAYLAND ? 'x11 (XWayland)' : 'default', ...(OZONE_START.why && !XWAYLAND ? { staying: OZONE_START.why } : {}), session: process.env.XDG_SESSION_TYPE || null, display: Boolean(process.env.DISPLAY) });
/** One event; a failure here never reaches the caller. */
function track(name, props = {}) {
  try {
    analytics.track(name, props);
  } catch (error) {
    log('warn', 'analytics failed', { error: String(error) });
  }
}
/** A named control: where it is (section) and what it did (action). */
const ui = (section, action, extra = {}) => track('callmd_ui_interaction', { section, action, ...extra });
/** An analytics helper that can never throw into its caller (a recording start, setup, sign-in): it logs instead. */
const quietly = (name, fn) => (...args) => {
  try {
    return fn(...args);
  } catch (error) {
    log('warn', 'analytics failed', { where: name, error: String(error) });
    return undefined;
  }
};
const trackPermissions = quietly('permissions', trackPermissionsNow);
const trackFromRecorder = quietly('recorder', trackFromRecorderNow);
const setUserProperties = quietly('user properties', setUserPropertiesNow);
const signedInEvents = quietly('sign-in', signedInEventsNow);
const launchEvents = quietly('launch', launchEventsNow);
const trackActive = quietly('active', trackActiveNow);
const setupFinished = quietly('setup', setupFinishedNow);
const trackControl = quietly('controls', trackControlNow);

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
let appWindow = null;
let taskbar = null;
const pendingTasks = [];
let tasksReady = false;

function runTask(action) {
  if (!tasksReady) return pendingTasks.push(action);
  if (quitting || exiting || !Taskbar.eligible(action, recorder.status)) return;
  if (action === 'quit') return requestQuit({ fromMenu: true }).catch(report);
  callOffQuit(action === 'stop' ? 'taskbar stop' : 'reopened');
  if (action === 'start') return recordAction('taskbar');
  if (action === 'stop') return stopAction();
  if (action === 'settings') return openSettings();
}
let auth = null;
let recorder = null;
// The chooser's pictures of each display and window (lib/previews.js): taken while it is open, sent to the controls only.
const previews = createPreviews({
  capturer: desktopCapturer,
  screen: { getAllDisplays: () => screen.getAllDisplays() },
  allowed: () => IS_MAC && systemPreferences.getMediaAccessStatus('screen') === 'granted',
});
function previewsFor(pill) {
  if (!pill || pill.kind !== 'window' || pill.displaysOnly) return previews.clear();
  previews
    .capture(Array.isArray(pill.displays) ? pill.displays : [], Array.isArray(pill.windows) ? pill.windows : [])
    .then((pics) => {
      if (recorder?.pickerOpen(pill.pickerId)) sendWidget({ type: 'previews', previews: pics });
    })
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
// Development only (CALL_MD_DEV=1): the app check runs without opening a browser or an app on the computer it runs on.
const QA_NO_BROWSER = process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_NO_BROWSER === '1';

function openWeb(url, fallback = null) {
  const target = isWebUrl(url) ? url : fallback && isWebUrl(fallback) ? fallback : null;
  if (!target) {
    log('warn', 'refused to open a link that is not a web page', { scheme: String(url || '').split(':')[0].slice(0, 20) });
    return Promise.resolve(false);
  }
  if (QA_NO_BROWSER) {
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
 * A notification click can show the controls or open a call. It never starts or stops a recording.
 * Returns what takes it away again, or null when none was shown.
 */
function notify({ body, onClick, actions, onAction, row, silent = false, openControls = !row }) {
  try {
    if (!Notification.isSupported()) return null;
    const n = new Notification({
      title: NAME,
      body,
      ...PageNotice.options(process.platform, row, NAME, body),
      silent,
      ...(actions && IS_MAC ? { actions: actions.map((text) => ({ type: 'button', text })) } : {}),
      ...(!IS_MAC && trayImages ? { icon: nativeImage.createFromBuffer(trayImages.app.x1) } : {}),
    });
    n.on('click', () => {
      if (openControls) showControls({ byPerson: true });
      if (onClick) onClick();
    });
    if (onAction) n.on('action', (_e, index) => onAction(index));
    n.on('close', () => notifications.delete(n));
    notifications.add(n);
    n.show();
    return () => {
      try {
        n.close();
      } catch (error) {
        log('warn', 'notification not removed', { error: String(error) });
      }
    };
  } catch (error) {
    log('warn', 'notification failed', { error: String(error) });
    return null;
  }
}

/**
 * The recorder's notifications (it says the same on the controls itself).
 * When one is about the recorder's own question ("Meeting over?", a
 * permission), a click on it shows that question and does nothing else.
 */
function recorderNotify(n) {
  const aboutQuestion = Date.now() - lastRecorderPillAt < 1000;
  return notify({ ...n, onClick: aboutQuestion ? null : n.onClick });
}

/** "⌥⇧C (Option+Shift+C)": the symbols and the keys spelled out, for people who do not read the symbols. */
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
let parts = { bar: { width: 240, height: Layout.BAR_HEIGHT }, panel: null };
let layout = null;
let dragging = false;
let dragPanel = null;
let panelBeforeList = null;
let sideTimer = null;
const SIDE_FADE_MS = 160;
let dragGrip = null; // where the pointer holds the bar relative to its anchor
let widgetReady = false;
let widgetShapeId; // A reload reuses the same WebContents but replaces the document.
let widgetGate = null;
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
  if (!onDisplay) return null;
  return Layout.isDock(a.dock) ? { x: a.x, bottom: a.bottom, dock: { h: a.dock.h, v: a.dock.v } } : { x: a.x, bottom: a.bottom };
}

/** Where the bar goes now: a bar snapped to a place keeps that corner of its screen as it grows or narrows. */
function placedAnchor() {
  return anchor && Layout.screenAnchor(anchor, workAreaFor(anchor), parts.bar);
}

function workAreaFor(a) {
  return screen.getDisplayNearestPoint({ x: Math.round(a.x), y: Math.round(a.bottom - Layout.MARGIN - 1) }).workArea;
}

// The window keeps room for the largest panel from the start (the ⋮ list, about 505 high, and up to 150 more
// during a call with its People group of four), and for anything larger once shown, so the window never resizes while
// the controls change: on macOS a resize draws the old frame at the new position for one frame, and the
// panel's and the bar's transitions would resize it on every frame. The room left empty lets clicks
// through to the app behind (windows.widgetHit).
// The renderer fits the menu and Recent calls together within this fixed width.
const PANEL_ROOM = { width: 720, height: 700 };
let reservedPanel = { ...PANEL_ROOM };

function computeLayout(at = placedAnchor()) {
  if (parts.panel) {
    reservedPanel = reservedPanel
      ? { width: Math.max(reservedPanel.width, parts.panel.width), height: Math.max(reservedPanel.height, parts.panel.height) }
      : { ...parts.panel };
  }
  return Layout.place({ anchor: at, area: workAreaFor(at), bar: parts.bar, panel: reservedPanel || parts.panel, content: parts.panel, hold: dragPanel, keepFrame: layout?.barTop != null, previous: layout?.v });
}

/** Puts the bar at an anchor during a drag or its glide: the window moves, and the parts only when their places change. */
function moveWidgetTo(at) {
  const next = computeLayout(at);
  if (dragPanel && next.v !== dragPanel.side) {
    dragPanel.side = next.v;
    dragPanel.flipped = true;
  }
  const moved = !layout || Layout.PAGE_KEYS.some((k) => next[k] !== layout[k]);
  const before = layout?.bounds;
  layout = next;
  if (moved) sendLayout();
  const b = next.bounds;
  if (!before || b.x !== before.x || b.y !== before.y || b.width !== before.width || b.height !== before.height) widget.setBounds(b);
}

/*
 * A drop: the bar settles at the nearest of bottom left, centre or right of that screen (top left, centre or right
 * when dropped in the top half), gliding there on an ease-out (layout.js snap and glide), at once with Reduce
 * Motion. The window keeps still for anything else until it is there (dragging stays on).
 */
let settleTimer = null;
function stopSettling() {
  if (sideTimer) {
    clearTimeout(sideTimer);
    sideTimer = null;
    sendWidget({ type: 'panel-fade', out: false });
  }
  clearInterval(settleTimer);
  settleTimer = null;
}
function settleWidget(from, still) {
  stopSettling();
  const done = () => {
    stopSettling();
    dragging = false;
    placeWidget();
  };
  if (still || !widget || widget.isDestroyed()) return done();
  const t0 = Date.now();
  settleTimer = setInterval(() => {
    const t = (Date.now() - t0) / Layout.SETTLE_MS;
    if (t >= 1 || !widget || widget.isDestroyed()) return done();
    moveWidgetTo(Layout.glide(from, placedAnchor(), t));
  }, 16);
}

function sendLayout() {
  widgetGate?.retryLayout();
  if (!layout) return;
  // The transparent window reserves room for cards and can be wider than the display.
  const area = workAreaFor(layout.anchor);
  // The display edges in widget coordinates can lie outside the reserved window.
  const areaLeft = area.x - layout.bounds.x;
  const areaRight = areaLeft + area.width;
  const workLeft = Math.max(0, areaLeft);
  const workRight = Math.min(layout.bounds.width, areaRight);
  sendWidget({ type: 'layout', layout: { ...Layout.forPage(layout), dock: anchor?.dock?.h || null, workLeft, workRight, areaLeft, areaRight } });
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
  if (sidePanel) sidePanel.applyContentProtection(); // the transcript's side panel follows the controls
  syncCalendarCard(); // a reminder card showing is sent again, with or without its invitees
}
/** The person's own names and addresses, to leave out of invitee lists: their VideoDB account and calendar owner. */
function selfNames(s = getSettings()) {
  const a = auth ? auth.status() : {};
  const owner = s.meetings_job_status?.lastSuccess?.calendar_account || s.meetings_job_status?.calendarAccount || null;
  // The calendar can be another Google account than VideoDB's: its address gives a name the same way.
  return [a.email, a.name, owner, ...SP.myNamesFrom(a.email), ...SP.myNamesFrom(owner)].filter((v) => typeof v === 'string' && v.trim());
}

function refreshCardInput(why) {
  if (!IS_WIN) return;
  if (why === 'display') cardWin?.reapplyShape();
  cardWin?.refreshHover();
}

function windowsWidgetGate(win, createdAt, autoShow) {
  const deadline = 5000;
  const questionDelays = [1000, 2000, 4000];
  let clipped = null;
  let awaitingReady = false;
  const region = windows.regionGate(win);
  region.pending = autoShow;
  let shownAt = null;
  let timer = null;
  let retried = false;
  let failed = false;
  let crashed = false;
  let normalStart = autoShow;

  function cancelRetry() {
    region.cancelRetry();
    clipped = null;
  }

  function cancel() {
    clearTimeout(timer);
    timer = null;
    cancelRetry();
  }

  function hide() {
    // A region reply, or even a brief Show, can precede another crash. Only
    // continuous visible use earns a fresh retry. No timer runs to measure it.
    if (shownAt !== null && Date.now() - shownAt >= deadline) retried = false;
    shownAt = null;
    win.hide();
  }

  function recover(reason) {
    cancel();
    if (failed || win.isDestroyed()) return;
    if (retried) {
      failed = true;
      log('error', 'controls still unavailable on Windows, keeping them hidden', { reason });
      refreshTray(true); // Leave Show unchecked so one click can retry.
      return;
    }
    retried = true;
    log(reason === 'user' ? 'info' : 'warn', 'reloading Windows controls before show', { reason });
    widgetReady = false;
    region.reset();
    crashed = false;
    watch();
    win.webContents.reload();
  }

  function watch() {
    if (timer || region.canShow || failed || !region.pending) return;
    // Keep one deadline through both events, even if the region changes.
    timer = crashed ? setTimeout(() => recover('crash'), 500) : setTimeout(() => recover('timeout'), deadline);
  }

  function reset(gone) {
    widgetReady = false;
    region.reset();
    awaitingReady = !gone;
    cancelRetry();
    if (win.isVisible()) {
      region.pending = true;
      hide();
    }
    crashed = gone;
    if (gone) cancel();
    watch();
  }

  function keepBar() {
    // setShape clips paint too. Keep the complete live bar, including the
    // compact Stop, even if the larger region with panels was rejected.
    const rects = windows.widgetRects([region.desired.surface], win.getContentBounds());
    if (!region.install({ rects })) {
      log('warn', 'keeping the last Windows controls region');
      return;
    }
    const question = questions.current(['reminder']);
    if (question?.actions?.length || question?.skip) {
      clipped ??= { question, retries: 0 };
      clipped.confirmed = true;
    }
    log('warn', 'Windows region limited to the floating bar', {
      questionClipped: Boolean(clipped), quitClipped: clipped?.question.slot === 'quit',
    });
  }

  function showIfReady() {
    if (!region.canShow) {
      watch();
      return false;
    }
    failed = false;
    cancel();
    if (!region.showIfReady()) return false;
    shownAt = Date.now();
    return true;
  }

  function apply(attempt = 0) {
    region.cancelRetry();
    if (region.install(region.desired)) {
      if (showIfReady()) {
        pushState();
        refreshTray(true);
      }
      return;
    }

    // Reports are deduplicated. Retry the newest layout even without another
    // renderer message. Only a settled second rejection can interrupt idle use.
    if (!attempt) log('warn', 'could not apply Windows controls region');
    if (attempt === 1 && !region.desired.moving && win.isVisible()) {
      if (live(recorder?.status)) keepBar();
      else {
        region.pending = true;
        hide();
        refreshTray(true);
      }
    }
    const retrying = !failed && region.retry(attempt, apply);
    if (!retrying && clipped && win.isVisible() && live(recorder?.status)) {
      // A stationary question may never produce another layout. Spend a finite
      // budget per question, without touching the recorder's answer deadline.
      if (clipped.retries < questionDelays.length) {
        region.schedule(() => {
          if (!win.isVisible() || !live(recorder?.status)) return;
          clipped.retries++;
          apply(3);
        }, questionDelays[clipped.retries]);
      } else if (attempt === 3) {
        log('warn', 'Windows controls question still clipped', { quitClipped: clipped.question.slot === 'quit' });
      }
    }
    watch();
  }

  win.once('show', () => {
    if (!region.current) return;
    const now = Date.now();
    const readyMs = normalStart && region.paintAt !== null ? now - region.paintAt : null;
    log(readyMs > 100 ? 'warn' : 'info', 'first native controls show', {
      createdToShowMs: now - createdAt, readyToShowMs: readyMs, normalStart,
    });
  });
  win.once('closed', cancel);
  watch();
  return {
    get pending() { return region.pending; },
    get failed() { return failed || Boolean(region.desired && !region.current && !win.isVisible()); },
    reset,
    ready(frame, id) {
      // One ready per main-frame load. A late ready from the old page must
      // neither claim this load nor replace the accepted document's token.
      if (!awaitingReady || frame === null || frame?.detached || frame?.frameToken !== win.webContents.mainFrame?.frameToken) return false;
      if (id && id === widgetShapeId) return false;
      awaitingReady = false;
      return true;
    },
    questionChanged(pill) {
      if (!clipped || clipped.question === pill) return false;
      const previous = clipped.question;
      cancelRetry();
      // Rewording an existing card need not change a single pixel. Allow a
      // fresh layout to win first, then retry its settled bounds independently.
      if (pill && pill.slot === previous.slot && pill.kind === previous.kind &&
          (pill.actions?.length || pill.skip) && !region.desired.moving) {
        clipped = { question: pill, retries: 0, confirmed: false };
        region.schedule(() => apply(), 100);
      } else {
        // Never restore a different or departed panel using the old bounds.
        region.keepInstalled();
      }
      return true;
    },
    autoStop(reason) {
      const q = clipped?.question;
      if (!clipped?.confirmed || q.slot !== 'recorder' || q !== questions.current(['reminder']) || !win.isVisible()) return;
      if ((reason === 'limit' && q.kind === 'limit') ||
          (q.kind === 'end' && ((reason === 'idle' && q.ask === 'idle') || (reason === 'ended' && q.ask === 'quiet')))) {
        // Match before the recorder clears the question, but keep log I/O off the stop path.
        setImmediate(() => log('warn', 'automatic stop while Windows controls question clipped', { reason }));
      }
    },
    painted() {
      region.paintAt = Date.now();
      if (showIfReady()) refreshTray(true);
    },
    visible(on, byPerson = false) {
      region.pending = on && !win.isVisible();
      if (!on) {
        normalStart = false;
        cancel();
        hide();
      } else if (failed && byPerson) {
        // The person asked to try once more. Spend that retry immediately.
        failed = false;
        retried = false;
        recover('user');
      } else if (region.desired && !region.current && !failed) apply();
      else showIfReady();
    },
    apply(rects, msg) {
      // Exhausting retries stops reloads. A late reply can still restore input.
      if (!widgetReady || crashed || !rects.length) return;
      region.desired = { rects, surface: msg.parts.find(p => p?.surface), moving: msg.moving };
      apply();
    },
    retryLayout() {
      if (region.desired && !region.current && widgetReady) apply();
    },
    reapply() {
      if (!region.desired || !widgetReady) return;
      // Even identical DIPs represent a different native region at the new DPI.
      region.desired = { ...region.desired };
      apply();
    },
  };
}

function createWidget() {
  const createdAt = Date.now();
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
    webPreferences: windows.floatingPreferences(),
  });
  applyContentProtection();
  windows.widgetHit(widget, false);
  // On top, on every desktop, and not among the windows in Mission Control: the controls are not a window to switch to.
  windows.floatOnTop(widget, process.platform, 1); // over the pop-out transcript (0), under the call cards (2)
  windows.lockNavigation(widget);
  const win = widget;
  const autoShow = () => getSettings().widget.visible !== false && getSettings().widget.show !== 'recording';
  const gate = IS_WIN && windows.shapeWidget() ? windowsWidgetGate(win, createdAt, autoShow()) : null;
  widgetGate = gate;
  win.webContents.on('did-start-loading', () => {
    if (widget !== win) return;
    widgetReady = false;
    counting = false; // a count-in ends with its page
    gate?.reset(false);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (widget !== win) return;
    widgetReady = false;
    log('warn', 'the controls page stopped', { reason: details && details.reason });
    if (gate) gate.reset(true);
    else setTimeout(() => widget === win && !win.isDestroyed() && win.webContents.reload(), 500);
  });
  win.once('ready-to-show', () => {
    if (widget !== win || win.isDestroyed()) return;
    // "While recording" shows them only for a recording or a question (setup brings them up by itself).
    if (gate) gate.painted();
    else if (autoShow()) win.showInactive();
    pushState();
  });
  win.loadFile(path.join(__dirname, 'ui', 'widget.html'));
  // Windows: the session is ending (shut down, restart, sign out).
  widget.on('query-session-end', (e) => onSessionEnd(e, 'query'));
  widget.on('session-end', (e) => onSessionEnd(e, 'end'));
  win.on('closed', () => {
    if (widget !== win) return;
    counting = false;
    widgetGate = null;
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
  const refreshShape = widgetGate?.questionChanged(pill);
  syncCalendarCard();
  // A card that closes and comes straight back is otherwise invisible in the log.
  const kind = pill ? `${pill.kind || 'question'}${pill.slot ? `:${pill.slot}` : ''}` : null;
  if (kind !== lastPillKind) {
    log('info', 'controls card', { shows: kind, was: lastPillKind });
    lastPillKind = kind;
  }
  sendWidget({ type: 'pill', pill });
  if (refreshShape) sendWidget({ type: 'shape', refresh: true });
  previewsFor(pill);
  if (!pill) hideWhenIdle();
  // A question with buttons needs the controls on screen.
  if (fresh && pill && (!quitPending || pill.slot === 'quit-now') && widget && !widget.isDestroyed() && !widget.isVisible()) setWidgetVisible(true);
  // Keep the panel passive until a text field is clicked. Taking focus on open
  // can stop macOS forwarding pointer movement when the other app reactivates.
  if (pill?.kind !== 'window') allowTyping(false);
}

/**
 * Only explicit text input (window search or a name in People) needs the keyboard.
 */
let typing = false;
function allowTyping(on) {
  if (!widget || widget.isDestroyed() || on === typing) return;
  typing = on;
  try {
    widget.setFocusable(on);
    // On Windows, Electron's setFocusable also turns the taskbar button back on: keep it off while typing.
    if (IS_WIN) widget.setSkipTaskbar(true);
    // On macOS blur() briefly takes the entire visible panel off screen.
    if (!IS_MAC && !on && widget.isFocused()) widget.blur();
  } catch (error) {
    log('warn', 'could not change whether the controls take the keyboard', { error: String(error) });
  }
}

function focusWidget() {
  allowTyping(true);
  try {
    widget.focus();
  } catch {
    // The widget closed or could not take focus.
  }
}

function setPill(slot, pill) {
  questions.set(slot, pill);
  if (pill && slot === 'recorder') lastRecorderPillAt = Date.now();
  renderPill(Boolean(pill));
  if (!pill && !questions.current() && recorder && recorder.status === 'idle') whatsNewSoon(800);
}

/** Refreshes an open question in place without moving it to the front. */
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
  const pill = Q.decoratePill(p);
  const previous = questions.get('recorder');
  // A running or frozen limit countdown is the same question. Leave newer cards above it.
  if (pill.kind === 'limit' && previous?.kind === 'limit' && previous.text === pill.text &&
      (previous.stopsAt !== pill.stopsAt || previous.remainingMs !== pill.remainingMs)) {
    updatePill('recorder', pill);
    return;
  }
  setPill('recorder', pill);
}

/** The controls on screen, with whatever question is open. */
function showControls({ byPerson = false } = {}) {
  if (widget && !widget.isDestroyed()) setWidgetVisible(true, { byPerson });
  renderPill(false);
}

/**
 * When the floating controls show: every time call-md starts, when it is
 * opened again, when a recording starts, and with any question for the user.
 * Hiding them (the minus, or the menu) lasts until one of those.
 */
let lastStatus = 'idle';
let lastClosing = false;
// The bar during this recording: the pill unless Expand was chosen in it (widget-minimise.js). Not saved: the next
// recording starts small again. Development only: CALL_MD_QA_FULL_BAR keeps recordings on the full bar for the app
// check's older cases, and POST /qa-full-bar switches it for the minimise cases.
let qaFullBar = process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_FULL_BAR === '1';
let barSmall = !qaFullBar;
let minimiseWas = null; // Shrink while recording, as last seen (settingsChanged)
const EXPAND_NUDGES = 2;
const minimiseOn = () => getSettings().minimise_bar === true; // on unless turned off in Settings › General
let lastAccount = null;
let lastSignedIn = null;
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
// While the last recording is being saved, a start is refused. These two wait for it and begin once (startWaiting).
let waitingStart = null; // the one the person asked for: Stop and record, a reminder, Coming up
let waitingCall = null; // a call detected meanwhile: { signal, info, since, unheard, timer }
const CARD_WAIT_MS = 10_000; // the longest its card is held back for that

function showCards() {
  if (cardWin) cardWin.show(callCards);
}

/** Forgets the detected call that waits, and a start that does (signing out, quitting): they must not ask or record later. */
function dropHeldCall() {
  clearTimeout(heldCall);
  heldCall = null;
  dropWaitingCall();
  dropWaitingStart();
}

function dropWaitingCall() {
  clearTimeout(waitingCall?.timer);
  waitingCall = null;
}

/** The last recording is still being saved: Record would be refused. */
const savingLast = () => recorder.status === 'stopping' || (recorder.status === 'idle' && recorder.fileClosing());

/** The same for the bar, the menus and the window. Signed out they offer signing in instead, which nothing holds up. */
const closingShown = () => recorder.fileClosing() && Boolean(auth.status().signedIn);

/** A detected call waits until the last recording is saved. Its card waits CARD_WAIT_MS at most: its Record then waits instead. */
function holdCall(signal, info) {
  const was = waitingCall;
  if (was && !CC.knownCallApp(signal.app) && CC.knownCallApp(was.signal.app)) return;
  const wait = was || { since: Date.now(), timer: null };
  Object.assign(wait, { signal, info, unheard: false });
  waitingCall = wait;
  if (was) return;
  wait.timer = setTimeout(() => {
    // Recorded by itself, it waits for as long as it takes; with another start waiting, that one goes first.
    if (waitingCall !== wait || waitingStart || !savingLast() || getSettings().call_action === 'record') return;
    waitingCall = null;
    onMeeting({ ...wait.signal, held: true, waited: true }, { ...(wait.info || {}), busy: false });
  }, CARD_WAIT_MS);
}

/** Calls off the start that waits for the last recording to be saved. Whether there was one. */
function dropWaitingStart() {
  const wait = waitingStart;
  if (!wait) return false;
  waitingStart = null;
  clearTimeout(wait.timer);
  log('info', 'the start that waited was called off');
  wait.resolve(null);
  return true;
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
  // No invitee names on the card: it doesn't show them, and hiding a window from screen shares isn't reliable on Linux
  // or with the Mac's newer sharing (ScreenCaptureKit), so names never go to a window others might see.
  const card = CC.calendarCard(r.event, Date.now(), { busy: live(status) || status === 'stopping', people: false });
  const was = callCards.find((c) => c.id === card.id);
  if (!was || JSON.stringify(was) !== JSON.stringify(card)) putCard(card);
  dropCard((c) => c.kind === 'calendar' && c.id !== card.id);
}

const appIcons = createAppIcons({ getFileIcon: (file, options) => app.getFileIcon(file, options) });

// Only a matched meeting link identifies a service in a browser. Keep the browser as the
// actual app for accessibility, snoozing and muting. No link goes to the card window.
const serviceIcons = {
  darwin: { Zoom: 'us.zoom.xos', Teams: 'com.microsoft.teams2', Webex: 'cisco-systems.spark', Meet: 'com.google.Chrome.app.kjgfgldnnfoeklkmfkjfagphfepbbdan' },
  win32: { Zoom: 'zoom.exe', Teams: 'ms-teams.exe', Webex: 'webex.exe' },
  linux: { Zoom: 'zoom', Teams: 'teams', Webex: 'webex', Meet: 'chrome-kjgfgldnnfoeklkmfkjfagphfepbbdan-Default' },
};

// A service domain alone could be a support page or a link to the calendar itself.
function joinService(link) {
  const service = CC.linkApp(link);
  if (!service) return null;
  const { protocol, hostname, pathname } = new URL(link);
  if (protocol !== 'https:' || /^(?:support|help)\./.test(hostname)) return null;
  // Keep company vanity domains, but exclude Zoom's own non-meeting sites.
  if (service === 'Zoom' && /^(?:community|explore|blog|developers|marketplace|status|learn)\./.test(hostname)) return null;
  const path = pathname.replace(/\/$/, '');
  if (service === 'Zoom' && /^\/(?:j\/\d+|wc\/(?:join\/\d+|\d+\/join))$/.test(path)) return service;
  if (service === 'Meet' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(path)) return service;
  if (service === 'Teams' && /^\/l\/meetup-join\/[^/]+(?:\/0)?$/.test(path)) return service;
  if (service === 'Webex' && /^\/(?:meet|join)\/[\w.-]+$/.test(path)) return service;
  return null;
}

// The closest event supplies the text, but calendar order cannot identify a browser tab.
function browserService(event, events, now) {
  const service = joinService(event.link);
  if (!service) return null;
  for (const other of events) {
    if (other !== event && CC.matchEvent([other], now) && joinService(other.link) !== service) return null;
  }
  return service;
}

function showDetected(card, signal, { events, now }) {
  const event = CC.matchEvent(events, now);
  const info = CC.appInfo(card.app);
  const service = info.browser && event && browserService(event, events, now);
  const title = event?.title || 'Meeting detected';
  const device = signal.app ? (signal.microphone ? 'microphone' : 'camera') : signal.camera ? 'camera' : 'microphone';
  const what = card.app ? `${info.name} is using your ${device}` : signal.camera ? 'Your camera is on' : 'Your microphone is in use';
  const time = event && Calendar.range(Date.parse(event.start), Date.parse(event.end)).replace(/\s*–\s*/, '–');
  const view = {
    ...card, title, label: `${title}. ${what}.`, appName: info.name,
    sub: event ? `${service || (card.app ? info.name : 'Started')} · ${time}` : '',
  };
  putCard(view);
  // Never delay Record or revive a dismissed card while the OS looks up the icon.
  const preferred = service && serviceIcons[process.platform]?.[service];
  async function resolveIcon() {
    const url = (preferred && await appIcons.iconFor(preferred)) || await appIcons.iconFor(card.app);
    if (!url || !callCards.includes(view)) return;
    view.appIcon = url;
    cardWin?.updateIcon(view);
  }
  if (card.app) resolveIcon();
}

/** A meeting signal from the capture program (recorder.js onMeetingSignal). */
function onMeeting(signal, info) {
  if (quitting) return; // nothing is asked or recorded once Call.md is quitting
  // Nor once Quit was chosen and waits for a recording, or for an answer. Called off, calls are noticed again as usual.
  if ((quitPending || quitAsked()) && signal.kind === 'detected') return;
  // Noticed by the camera alone, the capture program names no app: the one in front then is most likely the call's.
  if (signal.kind === 'detected' && !signal.app && IS_MAC && !signal.guessed) {
    frontApp()
      .catch(() => null)
      .then((guess) => onMeeting({ ...signal, guess, guessed: true }, info));
    return;
  }
  // Not a known call app (a recorder, a voice assistant…): the card waits until it has held the microphone a while.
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
    if (waitingCall) waitingCall.unheard = true; // the end names no app: it may have been that one's
    return;
  }
  if (signal.kind === 'detected' && heldCall) {
    clearTimeout(heldCall); // a known call app took over
    heldCall = null;
  }
  if (signal.kind === 'ended') dropWaitingCall();
  else if (!signal.waited && savingLast()) return holdCall(signal, info);
  const now = Date.now();
  // What the signal leads to is decided in lib/callcard.js (meetingStep); here it is carried out.
  const context = {
    // Its end may have been missed while it waited: asked about, never recorded unasked.
    settings: signal.unheard ? { ...getSettings(), call_action: 'ask' } : getSettings(),
    cards: callCards,
    dismissed: notNow,
    dnd: dndActive(now),
    status: recorder.status,
    info,
    events: signal.kind === 'detected' ? upcomingMeetings() : [],
    now,
  };
  const step = CC.meetingStep(signal, context);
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
    if (step.card.kind === 'detected') showDetected(step.card, signal, context);
    else putCard(step.card);
    return true;
  }
}

function cardAction(card, id) {
  dropCard(card.id);
  if (card.kind === 'detected' && id === 'record') {
    if (savingLast()) {
      if (!auth.status().signedIn) return startSignIn({ from: 'record_button' });
      return startWhenIdle({ source: 'call-card', ...(card.eventId ? { eventId: card.eventId } : { title: card.recordTitle }) }, { stop: recorder.stopPromise });
    }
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
  if (id === 'mute' && card.app) {
    const saved = saveFromSettings({ muted_apps: [...new Set([...(getSettings().muted_apps || []), card.app])] });
    // Keep the card available for retry if Settings rejects or caps the list.
    if (!saved.ok || !getSettings().muted_apps.includes(card.app)) return;
    dropCard(card.id);
    const text = `Call.md won't ask about ${CC.appInfo(card.app).name} again.`;
    if (widgetShown()) flash({ kind: 'hint', text });
    else notify({ body: text, silent: true, openControls: false, onClick: () => appWindow?.open() });
    return;
  }
  dropCard(card.id);
  if (card.kind === 'ended' && id === 'keep') recorder.keepGoing();
  if (id === 'not-now') notNow.set(card.app || 'unknown', Date.now() + CC.DISMISS_MS);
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
  if (live(status) && !live(prev)) {
    minimiseWas = minimiseOn();
    barSmall = !qaFullBar && minimiseWas; // each recording becomes the pill, unless switched off in Settings
  }
  if (status !== prev) {
    if (!live(status)) endDuring('stopped');
    else if (!duringTicker) duringTicker = setInterval(duringStep, DURING_TICK_MS);
    if (prev === 'idle' && status !== 'idle') {
      stopAgentRuns('recording');
      if (typeof whatsNewGone === 'function') whatsNewGone();
    }
    if (status !== 'recording') dropCard('ended');
    if (!live(status) && confirmingQuit()) setPill('quit', null);
    if (status === 'recording' && !live(prev) && widget && !widget.isVisible()) setWidgetVisible(true);
    if (live(status) !== live(prev)) {
      tipCallTimes(live(status)); // a minute into the call, then every few minutes
      // Release the minimise keys to other apps between recordings.
      if (!capturingKeys && !quitting) registerHotkeys();
    }
    // Starting a recording answers the reminder that was showing.
    if (prev === 'idle' && (status === 'starting' || status === 'signin')) setPill('reminder', null);
    // And a question about Claude and ChatGPT steps aside for the call. The menu has both.
    if (prev === 'idle' && status !== 'idle' && connectCard && connectCard.where === 'controls') {
      connectCard = null;
      setPill('connect', null);
    }
    // So does setup, once a recording starts (a start that waits for sign-in keeps it: that is its Connect card).
    if (status !== 'idle' && status !== 'signin' && setupShowing()) {
      setup.card = null;
      setPill('setup', null);
    }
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
    if (prev === 'signin' && status === 'idle' && auth && auth.pending && !setupShowing()) updatePill('signin', Q.signInPill({ opening: Boolean(openingTimer) }));
    // A reminder that came during a recording asks the right question once it stops (and the other way round).
    const reminder = questions.get('reminder');
    if (reminder && live(prev) !== live(status) && reminder.event) updatePill('reminder', { ...Q.reminderPill(reminder.event, Date.now(), { busy: live(status) }), event: reminder.event });
    // "While recording": the controls go a few seconds after the recording is saved.
    if (status === 'idle' && prev !== 'idle') {
      setImmediate(() => meetingsJobTick('after-recording')); // the end of a recording, wired directly (not polled)
      hideWhenIdle();
      guideSignIn();
      tipSoon(15_000); // after the Saved card
      whatsNewSoon(Date.now() < lastSavedCardUntil ? 10_000 : 800);
    }
  }
  quitAskEnds();
  if ((waitingStart || waitingCall) && status === 'idle' && !snap.closing) setImmediate(startWaiting); // after this state change has been handled
  if (Boolean(snap.closing) !== lastClosing) {
    lastClosing = Boolean(snap.closing);
    appWindow?.refresh(); // Record in the window follows it
  }
  // Signed in or out (a recording start that signed in, a refused token): Settings shows it.
  if (Boolean(snap.signed_in) !== lastSignedIn) {
    analytics.identify(snap.signed_in && auth ? auth.status().userId || null : null);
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
  // forgetCredits can publish again before this older snapshot finishes.
  const account = lastSignedIn ? recorder.account : null;
  if (account && !lastAccount && status === 'idle') setPill('credits', Q.creditsPill({ plan: account.plan }));
  if ((!account && lastAccount) || (status !== 'idle' && questions.get('credits'))) setPill('credits', null);
  lastAccount = account;
}

/**
 * The Saved card after Stop: until the chosen assistant is set up, Ask (named once chosen) beside Open, which
 * opens the connect card about this call. The first one counts towards the two unasked offers (lib/connect-card.js).
 */
function savedWithAsk(msg) {
  const saved = getSettings().assistants || {};
  const id = Card.cardAssistant({ saved });
  const route = id && assistantRoutes().find((r) => r.id === id);
  const ask = Card.savedCardAsk({ signedIn: Boolean(auth && auth.status().signedIn), saved, setUp: Boolean(route && isSetUp(route.state)) });
  if (!ask) return msg;
  if (ask.offer) setSettings({ assistants: { asked: Card.offered(saved.asked) } });
  return { ...msg, actions: [{ id: 'saved-ask', label: ask.label }, ...(msg.actions || [])] };
}

/** A short message on the controls: a live-agent alert, a coaching nudge or a hint. */
function flash(f) {
  let msg = typeof f === 'string' ? { kind: 'alert', tag: 'Live agent', text: f } : f;
  // { slot, clear: true }: the message in that slot goes (what it said is no longer so).
  if (msg && msg.clear && msg.slot) {
    sendWidget({ type: 'flash-clear', slot: msg.slot });
    return;
  }
  const isWhatsNew = Boolean(msg && msg.kind === 'whatsnew' && Array.isArray(msg.items) && msg.items.length > 0);
  if (!msg || (!msg.text && !isWhatsNew)) return;
  if (msg.kind === 'saved') lastSavedCardUntil = Date.now() + 9000;
  if (msg.kind === 'nudge' && msg.tip && typeof msg.tip === 'object') msg = coachTip(msg);
  if (msg.kind === 'saved' && !msg.failed) msg = savedWithAsk(msg);
  const route = Q.routeFlash(msg.kind || 'alert', widgetShown());
  if (route === 'drop') return;
  // Signed out, setup's card stays on the controls and a message would wait behind it unseen: it goes to a notification.
  if (auth && !auth.status().signedIn && setupShowing()) {
    notify({ body: msg.tag && msg.tag !== msg.text ? `${msg.tag}: ${msg.text}` : msg.text });
    return;
  }
  if (route === 'notify') {
    notify({ body: msg.tag && msg.tag !== msg.text ? `${msg.tag}: ${msg.text}` : msg.text });
    return;
  }
  sendWidget({ type: 'flash', flash: msg });
}

/*
 * The live transcript as main keeps it (ui/captions.js, as the controls do): every utterance gets its number and the
 * time of its first words in the recording here, so the controls and the transcript's windows mean the same line by
 * the same number (a pin), and a window that opens or reloads during a recording gets the lines so far.
 */
const txModel = CAP.create({ maxLines: CAP.CALL_LINES }); // the whole call, for the popped-out transcript
let txState = null; // the state txModel last followed (pushState)

// Match the shrunk bar without sending captions or refreshing the whole Calls list on each word.
function callSpeaking(now) {
  return Boolean(recorder?.m?.live && !recorder.m.paused && txState &&
    ((!txState.micSilent && CAP.speaking(txModel, txState, 'me', now)) || CAP.speaking(txModel, txState, 'them', now)));
}
let speakingTimer, lastSpeaking = false;
function scheduleSpeaking() {
  if (speakingTimer) return;
  speakingTimer = setTimeout(() => {
    speakingTimer = null;
    const speaking = callSpeaking(Date.now());
    if (speaking !== lastSpeaking) appWindow?.post({ type: 'speaking', speaking });
    lastSpeaking = speaking;
    if (speaking) scheduleSpeaking(); // silence has no caption to trigger an update
  }, 250);
}

/** A live transcript line, final or still being spoken, for the transcript on the controls. */
function caption(c) {
  if (!c || !c.text) return;
  const m = recorder && recorder.m;
  const line = CAP.addCaption(txModel, c, Date.now(), m && m.clock ? m.clock.elapsedMs(Date.now()) : 0);
  scheduleSpeaking();
  const msg = { type: 'caption', caption: line ? { ...c, uid: line.uid, at: line.at } : c };
  sendWidget(msg);
  if (sidePanel) sidePanel.send(msg);
}

/** Lines read from VideoDB's stored transcript during the call, for their places in the live transcript (CAP.addLate). */
function lateLines(lines) {
  const kept = [];
  for (const l of lines) {
    const line = CAP.addLate(txModel, l);
    if (line) kept.push({ ...l, uid: line.uid });
  }
  if (!kept.length) return;
  const msg = { type: 'late-lines', lines: kept };
  sendWidget(msg);
  if (sidePanel) sidePanel.send(msg);
}

/**
 * A coach tip (lib/recorder.js: { id, kind, question }, beside its words): kept in the live transcript at its moment,
 * after the newest line, in every window, whether or not its card can show now. Its card carries the tip's number.
 */
function coachTip(msg) {
  const { tip: given, ...card } = msg;
  const m = recorder && recorder.m;
  const tip = CAP.addTip(txModel, { id: given.id, kind: given.kind, text: msg.text, at: m && m.clock ? m.clock.elapsedMs(Date.now()) : 0, question: given.question });
  if (!tip) return card;
  sendWidget({ type: 'tip', tip });
  if (sidePanel) sidePanel.send({ type: 'tip', tip });
  return { ...card, tip: tip.id };
}

// The transcript window follows the live session independently of the bar's visibility.
let sidePanel = null;

function syncSidePanel(state, popOutAt) {
  if (!sidePanel) return;
  const t = getSettings().transcript || {};
  if (!live(state.status) || !state.captions) sidePanel.destroy();
  else if (t.popped === true && CAP.txShown(state, txModel)) sidePanel.show(popOutAt);
  else sidePanel.hide();
}

/** The corner button pops the transcript out; the side panel's dock button, or its window closing, docks it back. */
function setTranscriptPopped(on, why = 'button', clickAt) {
  if (quitting || exiting) return;
  let popOutAt;
  if (on && process.platform === 'linux' && Number.isFinite(clickAt)) {
    // Translate the renderer's event into CLOCK_MONOTONIC. Never substitute
    // delivery time for missing, delayed or uncertain input.
    const mono = process.hrtime.bigint();
    const now = performance.timeOrigin + performance.now();
    const age = now - clickAt;
    if (age >= 0 && age < 2000 && Math.abs(now - Date.now()) <= 2) {
      popOutAt = mono - BigInt(Math.ceil(age * 1e6));
    }
  }
  if (Boolean((getSettings().transcript || {}).popped) === on) return;
  setSettings({ transcript: { popped: on } });
  ui(on ? 'controls' : 'transcript', on ? 'transcript_pop_out' : 'transcript_dock');
  if (on) tipDone('pop-out');
  else if (sidePanel) sidePanel.destroy();
  log('info', on ? 'transcript popped out' : 'transcript docked', { why });
  pushState(popOutAt);
}

/** A click on a line of the live transcript: its moment is pinned with the call, the line shows a pin, and a toast says when. */
function pinMoment(uid) {
  if (!Number.isInteger(uid) || !recorder) return;
  const line = CAP.lineOf(txModel, uid);
  if (!line) return;
  const already = txModel.pinned.includes(uid);
  if (!already && !recorder.pin({ atMs: line.at, src: line.src, who: line.who, text: line.text }).ok) return;
  if (!already) ui('controls', 'pin');
  CAP.pin(txModel, uid);
  tipDone('pin');
  sendWidget({ type: 'pinned', uid });
  if (sidePanel) sidePanel.send({ type: 'pinned', uid });
  flash({ kind: 'pin', slot: 'pin', text: CAP.pinnedText(line.at) });
}

/** The side panel's Copy: the transcript so far as plain text with names (ui/sidepanel-rules.js), from this copy of it. */
function copyTranscript() {
  const st = txState || {};
  const text = SideRules.copyText(CAP.groups(txModel, { names: Boolean(st.names), people: st.people || [] }));
  if (!text) return false;
  try {
    clipboard.writeText(text);
    ui('transcript', 'transcript_copy');
    return true;
  } catch (error) {
    log('warn', 'could not copy the transcript', { error: String(error) });
    return false;
  }
}

/** The side panel's Ask: a typed question or a suggestion, about this call, in the assistant its Ask field shows. */
function askFromSidePanel(question) {
  if (!recorder || askableUntil() <= Date.now()) return;
  askOrConnect(null, { where: 'window', call: askCall(), ask: question, from: 'transcript' });
}

/**
 * A second click on a pinned line in the popped-out transcript: the pin goes, in events.jsonl too, and in every window
 * (the controls take the transcript again, as after a reload), with a toast as for a pin.
 */
function unpinMoment(uid) {
  if (!Number.isInteger(uid) || !recorder || !txModel.pinned.includes(uid)) return;
  const line = CAP.lineOf(txModel, uid);
  if (!line || !recorder.unpin({ atMs: line.at, src: line.src, text: line.text }).ok) return;
  ui('transcript', 'unpin');
  CAP.unpin(txModel, uid);
  sendWidget({ type: 'transcript', snapshot: CAP.snapshot(txModel) });
  if (sidePanel) sidePanel.send({ type: 'unpinned', uid });
  flash({ kind: 'pin', slot: 'pin', text: 'Unpinned' });
}

/** A coach tip pointed at or clicked in one window: seen in every window, so it no longer counts on the coach button. */
function seeCoachTip(id) {
  if (!Number.isInteger(id) || !CAP.seeTip(txModel, id)) return;
  sendWidget({ type: 'tip-seen', id });
  if (sidePanel) sidePanel.send({ type: 'tip-seen', id });
}

/** A coach tip acted on (lib/recorder.js resolveTips): "Nice" on its row in every window, and its card goes. */
function niceCoachTip(id) {
  if (!Number.isInteger(id) || !CAP.niceTip(txModel, id)) return;
  sendWidget({ type: 'tip-nice', id });
  if (sidePanel) sidePanel.send({ type: 'tip-nice', id });
}

function setWidgetVisible(visible, { byPerson = false } = {}) {
  setSettings({ widget: { visible } });
  if (!widget || widget.isDestroyed()) return;
  if (visible && recorder && recorder.status === 'idle') {
    tipSoon(3000);
    whatsNewSoon(800);
  }
  if (widgetGate) widgetGate.visible(visible, byPerson);
  else if (visible) widget.showInactive();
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
  return { show: s.widget.show === 'recording' ? 'recording' : 'always', captions: s.captions !== false, coaching: s.coaching !== false, names: s.speaker_names !== false, share: s.controls_in_screen_share === true, openAtLogin: login.on, loginAvailable: login.available, duringCall: (s.assistants || {}).open_during === true };
}

function setOption(key, value) {
  if (key === 'show') {
    const show = value === 'recording' ? 'recording' : 'always';
    const was = (getSettings().widget || {}).show || 'always';
    setSettings({ widget: { show } });
    if (was !== show) track('callmd_settings_changed', { setting: 'controls_show', value: show });
    log('info', 'controls show', { show });
    if (show === 'recording') hideWhenIdle({ delayMs: 1500 });
    else if (widgetGate?.failed) setWidgetVisible(true, { byPerson: true });
  } else if (key === 'captions') setCaptions(Boolean(value));
  else if (key === 'coaching' || key === 'share') saveFromSettings(key === 'coaching' ? { coaching: Boolean(value) } : { controls_in_screen_share: Boolean(value) });
  else if (key === 'names') saveFromSettings({ speaker_names: Boolean(value) });
  else if (key === 'during') saveFromSettings({ assistants: { open_during: Boolean(value) } });
  else if (key === 'login') {
    if (!loginItem().available) return;
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(value) });
      track('callmd_settings_changed', { setting: 'login', value: value ? 'on' : 'off' });
    } catch (error) {
      report(error);
    }
  } else return;
  settingsChanged();
  pushState();
}

function optionAction(id) {
  const action = { recent: 'recent_calls', settings: 'settings', hide: 'hide' }[id];
  if (action) ui('controls', action);
  if (id === 'recent') {
    const items = recentCallsMenuItems(menuState());
    popupWidgetMenu(buildMenu(items, 'widget'));
  } else if (id === 'settings') openSettings();
  else if (id === 'feedback') exportDiagnostics({ from: 'controls' });
  else if (id === 'coach') openSettings({ tab: 'coach' });
  else if (id === 'assistants') openSettings({ tab: 'assistants' }); // Change in Settings on Ask's notice
  else if (id === 'minimise-settings') openSettings({ tab: 'general', focus: 'minimise-bar' }); // after Expand
  else if (/^(ask|connect)-(claude|chatgpt)$/.test(id)) {
    const [verb, which] = id.split('-');
    // The list can open over setup. Continue on its card instead of stacking a second one.
    if (setup.card && !setup.card.id) return connectCardAction('pick', which, setup.card);
    // Picked with none chosen yet: it becomes the default. With one chosen, the other is asked once, without switching.
    const first = firstChoice(getSettings().assistants, which);
    if (first.default) {
      setSettings({ assistants: first });
      aiChanged();
    }
    if (verb === 'ask') askOrConnect(which);
    else openConnectCard(which);
  }
  else if (id === 'ask') askOrConnect(null); // the bar's Ask before an assistant is chosen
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
    if (widgetShown() || widgetGate?.pending) {
      if (widgetGate) widgetGate.visible(false);
      else widget.hide();
      pushState();
      refreshTray(true);
    }
  }, delayMs);
}

function setCaptions(on) {
  if ((getSettings().captions !== false) !== Boolean(on)) ui('controls', on ? 'captions_on' : 'captions_off');
  setSettings({ captions: Boolean(on) });
  pushState();
  refreshTray(true);
}

function pushState(popOutAt) {
  if (!recorder || !auth) return;
  const m = recorder.m;
  const state = {
    status: recorder.status,
    closing: closingShown(), // the bar says Saving until a start is accepted
    elapsedMs: m && m.clock ? m.clock.elapsedMs(Date.now()) : 0,
    // The recording's longest length (Settings plus every Keep going): the timer says how much is left near the end.
    limitMs: m && m.limit ? recorder.limitMs(m) : null,
    running: recorder.status === 'recording',
    held: recorder.heldMessage(), // a message that stays for as long as it is so
    blocked: Boolean(recorder.account),
    freeUsed: Boolean(recorder.account?.plan), // blocked by the Free plan's recordings, not by the credit
    signedIn: auth.status().signedIn,
    captions: getSettings().captions !== false,
    txHeight: (getSettings().transcript || {}).height || null, // the live transcript's height, as last resized (widget.js)
    txPopped: (getSettings().transcript || {}).popped === true, // the transcript is in its side panel, not on the controls
    sounds: getSettings().sounds === true, // a short sound as a recording starts and stops (widget.js)
    title: m ? m.title : null,
    askUntil: askableUntil(),
    askLive: Boolean(m && m.dir),
    following: followingNow(), // the assistant opened on this call by "Open Claude during calls": a dot on Ask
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
    keys: { record: accelText(activeKeys.record), stop: accelText(activeKeys.stop), minimise: keyLabel(activeKeys.minimise, process.platform) },
    minimised: barSmall,
    visible: widgetShown(),
    platform: process.platform,
    trayName: TRAY_NAME,
  };
  CAP.applyState(txModel, txState, state, Date.now());
  txState = state;
  sendWidget({ type: 'state', state });
  if (sidePanel) {
    sidePanel.state(state);
    syncSidePanel(state, popOutAt);
  }
}

// ---------------------------------------------------------------- ask

// Ask's routes (lib/assistants.js): which desktop apps are installed is looked up at most once a minute.
let installedCache = { at: 0, ids: [] };
function installedNow() {
  // Development and the app checks only: CALL_MD_ASSISTANT_APPS=claude,chatgpt (or none) stands in for what is installed.
  if (process.env.CALL_MD_DEV === '1' && typeof process.env.CALL_MD_ASSISTANT_APPS === 'string') {
    return process.env.CALL_MD_ASSISTANT_APPS.split(',').map((x) => x.trim()).filter((x) => x === 'claude' || x === 'chatgpt');
  }
  if (Date.now() - installedCache.at > 60_000) {
    // On Linux only the files are looked at: the link lookup there runs xdg-mime on the main thread.
    const protocolApp = IS_LINUX ? null : (url) => app.getApplicationNameForProtocol(url);
    installedCache = { at: Date.now(), ids: installedAssistants({ platform: process.platform, home: P.userHome(), protocolApp, packages: windowsPackages, env: process.env }) };
  }
  return installedCache.ids;
}
/**
 * Windows: the Claude and ChatGPT packages (Microsoft Store and MSIX installs), which the link lookup may not
 * resolve. Looked up in the background with PowerShell at launch and when Call.md comes to the front, never on a
 * timer; a lookup that fails leaves the other signals.
 */
let windowsPackages = null;
let packagesRunning = false;
let packagesAt = -Infinity;
function lookUpWindowsPackages({ force = false } = {}) {
  if (process.platform !== 'win32' || packagesRunning) return;
  if (!packagesDue({ now: Date.now(), last: packagesAt, force, recording: Boolean(recorder && recorder.m && recorder.m.live) })) return;
  packagesRunning = true;
  packagesAt = Date.now();
  const names = "'Claude','OpenAI.Codex','OpenAI.ChatGPT-Desktop'";
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-AppxPackage | Where-Object { $_.Name -in @(${names}) } | ForEach-Object { $_.Name }`], { timeout: 15_000, windowsHide: true }, (error, stdout) => {
    packagesRunning = false;
    if (error) return log('warn', 'could not list the Claude and ChatGPT packages', { error: String(error.code || error.message || error) });
    const found = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
    if (JSON.stringify(found) === JSON.stringify(windowsPackages)) return;
    windowsPackages = found;
    installedRecheck({ force: true });
  });
}
/** Looked up again now (after a sign-in), not from the minute's cache. */
function installedFresh() {
  installedCache.at = 0;
  return installedNow();
}
/**
 * The Claude and ChatGPT apps, looked up again when Call.md comes to the front and when Settings opens: never on a
 * timer. When one was added or removed, every place that offers "in the app" follows at once.
 */
const installedRecheck = installedWatcher({
  lookup: () => installedFresh(),
  onChange: (installed) => {
    log('info', 'the Claude and ChatGPT apps on this computer changed', { installed });
    aiChanged();
    settingsChanged();
  },
});
function recheckInstalled({ force = false } = {}) {
  chatgptRestart.recheck();
  lookUpWindowsPackages({ force });
  installedRecheck({ force });
  chatgptFound({ fresh: true });
}

/*
 * What ChatGPT's own setup says about VideoDB: 'account' (connected in the person's ChatGPT account: set up without
 * I've done it, and Ask skips the card) or 'codex' (in Codex's config, which the ChatGPT app shares), else null. Only
 * Codex's config.toml can be read today (lib/codex-config.js, read only); the ChatGPT account comes from Codex's own
 * list of connectors once that is there. Looked up when Settings' Assistants shows and when Call.md comes to the
 * front, never during a recording; cached in between.
 */
let chatgptSeen = { value: null, at: 0 };
function chatgptFound({ fresh = false } = {}) {
  if ((fresh || !chatgptSeen.at) && !(recorder && recorder.m)) {
    const value = CodexConfig.videodbInCodex({ address: SERVERS.connector });
    const was = chatgptSeen;
    chatgptSeen = { value, at: Date.now() };
    if (value !== was.value) {
      log('info', 'VideoDB in Codex\'s config', { found: Boolean(value) });
      setImmediate(() => {
        aiChanged();
        settingsChanged();
      });
    }
  }
  return chatgptSeen.value;
}

/*
 * Connected, from VideoDB's connected clients (lib/connected-clients.js): off (SHOW_CONNECTED) until VideoDB has the
 * route, so nothing reads it. Development only: CALL_MD_QA_CONNECTED_CLIENTS names a file with a stand-in answer;
 * while it is there the words show, so the app check can see them.
 */
const QA_CLIENTS = process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_CONNECTED_CLIENTS ? process.env.CALL_MD_QA_CONNECTED_CLIENTS : null;
function connectedNow() {
  const answer = QA_CLIENTS ? store.readJson(QA_CLIENTS, null) : null;
  if (!answer) return { show: SHOW_CONNECTED, clients: {} };
  return { show: true, clients: Clients.readClients(answer) };
}
function assistantRoutes() {
  const c = connectedNow();
  return askRoutes({ saved: getSettings().assistants || {}, installed: installedNow(), found: { chatgpt: chatgptFoundNow(), claude: claudeFoundNow() }, connected: Object.keys(c.clients), showConnected: c.show });
}
/** ChatGPT's own setup, every source at once: in the ChatGPT account (Codex's app-server), else in Codex's config. */
function chatgptFoundNow() {
  return chatgptCheck.account ? 'account' : chatgptCheck.codex || chatgptFound() === 'codex' ? 'codex' : null;
}
/**
 * Claude's own setup, from Claude Code's `claude mcp list` (CLAUDE_MCP_CHECK): 'account' when VideoDB's connector in
 * the person's Claude account is ready, so Ask skips the connect card; signed out of it ('needs-auth'), or anything
 * else, leaves the flow's own states.
 */
function claudeFoundNow() {
  const m = claudeMcpCheck;
  return claudeDirect.claudeFlags().mcpCheck && m.account && m.accountHealth === 'ready' ? 'account' : null;
}
/** Each assistant's Connected words and its quiet hint, while Connected shows: { claude: { line, hint } }. */
function connectedWords() {
  const c = connectedNow();
  if (!c.show) return {};
  return Object.fromEntries(['claude', 'chatgpt'].filter((id) => c.clients[id]).map((id) => [id, { line: Clients.connectedLine(c.clients[id]), hint: Clients.staleHint(id, c.clients[id]) }]));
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

/**
 * Ask on a call's page while that app may read the call (Allow on its page, lib/local-mcp.js): the Claude app, or the
 * ChatGPT app through Codex's list, opens on a question that reads it with call_context. Asking never shares: only
 * Allow does. null when it doesn't apply (not added, not allowed for this call, its app isn't here or Ask opens it on
 * the web), and Ask goes on as before; else what to tell the window. ChatGPT gets the question on the clipboard: when
 * it can't be put there, nothing opens and the window says so.
 */
function askDesktopAssistant(id, meetingId, ask) {
  const who = id === 'claude' ? 'claude' : 'codex';
  const route = assistantRoutes().find((r) => r.id === id);
  if (!localMcpAdded()[who] || !route || route.opens !== 'app') return null;
  if (!P.isMeetingId(meetingId) || localMcpPin.get(who) !== meetingId) return null;
  const asked = cleanQuestion(typeof ask === 'string' ? ask : '');
  const link = askLink({ id, question: localMcp.askText(asked), app: true });
  if (link.copy) {
    let copied = false;
    try {
      clipboard.writeText(link.copy);
      copied = clipboard.readText() === link.copy;
    } catch (error) {
      log('warn', 'could not copy the question', { error: String(error) });
    }
    if (!copied) return { ok: false, message: 'Couldn’t copy the question. Try again.' };
  }
  log('info', 'ask', { assistant: id, app: true, opens: 'app', here: true, topic: 'call', ...(asked ? { own: true } : {}) });
  track('callmd_ask_opened', { assistant: id, opens: link.copy ? 'clipboard' : 'app', topic: 'call', from: 'call_page', own_question: Boolean(asked), live: Boolean(recorder.m && recorder.m.live) });
  // ChatGPT's app is opened itself, the question waiting on the clipboard, as askIn does.
  const appFile = link.copy ? assistantAppPath({ id }) : null;
  if (QA_NO_BROWSER) log('info', 'a chat would open here', { assistant: id, opens: 'app' });
  else if (appFile && IS_LINUX) launchProgram(appFile, { spawn, onFail: () => openWeb(link.web) });
  else if (appFile) shell.openPath(appFile).then((problem) => problem && openWeb(link.web));
  else shell.openExternal(link.url).catch(() => openWeb(link.web));
  flash({ kind: 'hint', tag: route.name, text: link.copy ? `Question copied. Paste it in ${route.name}` : `Asking ${route.name}`, actions: [{ id: 'ask-settings', label: 'Change in Settings', quiet: true }], inline: true, ms: 7000 });
  return { ok: true };
}

/** Ask's assistant changed: the controls' Ask and ⋮ list, and the menus, follow at once. */
function aiChanged() {
  pushState();
  refreshTray(true);
}
const isSetUp = (state) => state === 'setup' || state === 'connected';
/** Ask's default, chosen in Settings or by the first pick, with its state and the other one's; before one is chosen
 * { use: null, states: { claude, chatgpt } }. */
/** True when a page that showed no default asked, and a default has been chosen since (the draft is not for it). */
function askUnsetIsStale(msg) {
  return msg.unset === true && Boolean(chosenAssistant().use);
}
function chosenAssistant() {
  const saved = getSettings().assistants || {};
  const use = Card.cardAssistant({ saved });
  const all = assistantRoutes();
  const stateOf = (id) => (all.find((r) => r.id === id) || {}).state || 'none';
  if (!use) return { use: null, states: { claude: stateOf('claude'), chatgpt: stateOf('chatgpt') } };
  const other = use === 'claude' ? 'chatgpt' : 'claude';
  return { use, state: stateOf(use), other, otherState: stateOf(other) };
}
/** Ask's default once it is set up (During each call and the tips need one that works), else { use: null }. */
function connectedAssistant() {
  const chosen = chosenAssistant();
  return chosen.use && isSetUp(chosen.state) ? chosen : { use: null };
}

/** When the last call ended: this run's, else the newest saved one. null before any call. */
function lastCallEndedAt() {
  const last = recorder.lastMeeting;
  if (last && last.ended_at) return last.ended_at;
  const newest = (recorder.recentCalls(1) || [])[0];
  return newest ? newest.ended_at : null;
}
// A delayed desktop lookup or fallback must not overwrite a newer Ask or survive sign-out.
let askGeneration = 0;

function chatGPTDraftHint(outcome) {
  const text = outcome === 'copied' ? 'Question copied. Paste it in ChatGPT'
    : outcome === 'failed' ? "Couldn't copy the prompt" : 'Asking ChatGPT';
  flash({ kind: 'hint', tag: 'ChatGPT', text, actions: [{ id: 'ask-settings', label: 'Change in Settings', quiet: true }], inline: true, ms: 8000 });
}

function copyChatGPTDraft() {
  if (auth?.status().signedIn) chatGPTDraftHint(ChatGPTDraft.copyDraft(clipboard, SERVERS.chatgpt));
}

async function openChatGPTDraft(route, topic, from) {
  const generation = askGeneration;
  const current = () => generation === askGeneration && auth?.status().signedIn;
  const desktop = route.opens === 'app';
  const outcome = QA_NO_BROWSER ? (desktop ? 'app' : 'web') : await ChatGPTDraft.openDraft({
    desktop, current, connectUrl: SERVERS.chatgpt, shell, clipboard, protocolApp: url => app.getApplicationNameForProtocol(url),
  });
  if (!current() || !outcome) return;
  const opens = outcome === 'copied' ? 'clipboard' : outcome;
  log('info', 'ask', { assistant: 'chatgpt', app: route.app, opens, topic });
  if (outcome !== 'failed') track('callmd_ask_opened', { assistant: 'chatgpt', opens, topic, from, own_question: false, live: Boolean(recorder.m?.live) });
  chatGPTDraftHint(outcome);
}

/** What Ask opens now, from anywhere but the app window's call page (lib/assistants.js askAbout). */
function askTopic({ check = false, selected = false } = {}) {
  return askAbout({ check, selected, live: Boolean(recorder.m && (recorder.m.live || recorder.m.dir)), endedAt: lastCallEndedAt() });
}
/**
 * Ask in Claude or ChatGPT: a new chat in the desktop app when installed, else the web. About the call chosen in
 * the app window, the one running, or one that ended within the hour, with its ids so the chat can prove it sees
 * the account Call.md records into; else about finding my calls. Each question says how to add VideoDB if missing.
 * ask: the person's own question from the transcript side panel (typed, or a suggestion), asked about this call
 * in place of the usual one, with the same checks and ids (lib/assistants.js askQuestion).
 */
function askIn(id, { check = false, call: selectedCall = null, ask = '', quiet = false, background = false, paste = true, from = 'other' } = {}) {
  const route = assistantRoutes().find((r) => r.id === id);
  if (!route || !auth || !auth.status().signedIn) return null;
  if (!quiet) askGeneration++;
  // Asking (or checking) never changes the assistant's state: only the person's I've done it sets it up.
  const asked = check ? '' : cleanQuestion(ask);
  const topic = asked ? 'call' : askTopic({ check, selected: Boolean(selectedCall) });
  if (id === 'chatgpt' && topic !== 'call' && !quiet && paste) {
    return openChatGPTDraft(route, topic, from);
  }
  // The call's ids, so the chat can prove it sees the account Call.md records into; and where to connect if it can't.
  const call = topic === 'call' ? selectedCall || askCall() : null;
  // A transcript question can wait in the chooser while the recording ends.
  const liveCall = Boolean(recorder.m?.live && (!selectedCall || (call.sessionId && call.sessionId === recorder.m.info?.capture_session_id)));
  if (topic === 'call' && liveCall) {
    duringAsked();
    tipDone('live-ask'); // Claude asked about the live call another way: its tip is done
  }
  const connectUrl = SERVERS[id] || null;
  const question =
    topic === 'call' ? askQuestion({ live: liveCall, call, connectUrl, ask: asked }) : callsQuestion({ connectUrl });
  // Settings, Assistants: the app (when installed) or the web; without paste, never an app that needs the clipboard.
  const link = askLink({ id, question, app: route.opens === 'app', paste });
  const inApp = link.app;
  if (link.copy) {
    try {
      clipboard.writeText(link.copy);
    } catch (error) {
      log('warn', 'could not copy the question', { error: String(error) });
    }
  }
  // Whether the person asked their own question, never the question itself.
  log('info', 'ask', { assistant: id, app: route.app, opens: inApp ? 'app' : 'web', live: Boolean(recorder.m && recorder.m.live), topic, ...(asked ? { own: true } : {}) });
  track('callmd_ask_opened', { assistant: id, opens: link.copy ? 'clipboard' : inApp ? 'app' : 'web', topic, from, own_question: Boolean(asked), live: Boolean(recorder.m && recorder.m.live) });
  // ChatGPT's app is opened itself, the question waiting on the clipboard: on a Mac the app, on Linux its program,
  // on Windows its codex:// link.
  const appFile = link.copy && inApp ? assistantAppPath({ id }) : null;
  if (QA_NO_BROWSER) log('info', 'a chat would open here', { assistant: id, opens: inApp ? 'app' : 'web', ...(background ? { background: true } : {}) });
  else if (appFile && IS_LINUX) {
    // A program that can't start reports it on 'error' (ENOENT, EACCES), not by throwing: the web then.
    launchProgram(appFile, { spawn, onFail: () => openWeb(link.web) });
  } else if (appFile) shell.openPath(appFile).then((problem) => problem && openWeb(link.web));
  // background: on a Mac the chat opens without coming in front of the call (the card's Show brings it).
  else shell.openExternal(link.url, background && IS_MAC ? { activate: false } : undefined).catch(() => openWeb(link.web));
  // quiet: the during-call card says it itself (openDuring). Every Ask names the assistant and how to change it.
  if (!quiet) flash({ kind: 'hint', tag: route.name, text: link.copy ? `Question copied. Paste it in ${route.name}` : `Asking ${route.name}`, actions: [{ id: 'ask-settings', label: 'Change in Settings', quiet: true }], inline: true, ms: 7000 });
  return { id, name: route.name, inApp };
}

/*
 * "Open Claude during calls" (Settings, Assistants; the ⋮ list), off by default: a few minutes into a recording,
 * a card on the controls counts down (DC.COUNT_MS) with Don't open, then Ask opens the assistant on the live call,
 * once. Where screen sharing can't be told (Windows, Linux) the card asks instead. lib/during-call.js decides; this
 * keeps the call's state, the card and the timers.
 */
const DURING_TICK_MS = 1000;
// Development only: the app check (test/app-check.mjs) shortens the 3 minutes, and gives the windows on screen from a
// file (a list, or anything else for a list that can't be read).
const DURING_DUE_MS = process.env.CALL_MD_DEV === '1' && Number(process.env.CALL_MD_QA_DURING_MS) > 0 ? Number(process.env.CALL_MD_QA_DURING_MS) : DC.DUE_MS;
const QA_WINDOWS = process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_WINDOWS ? process.env.CALL_MD_QA_WINDOWS : null;
const DURING_LINE = 'It follows this call and tells you where it stands.';

let during = null; // the recording's: { meeting, asked, cancelled, opened, over, card, timer, sharing, lookedAt, looking, shown, said }
let duringTicker = null;
let listOpen = false; // a list is open above the bar (widget 'list-open'): no card goes over it

function duringFor(m) {
  if (!during || during.meeting !== m.id) {
    if (during && during.card) clearDuring(during);
    during = { meeting: m.id, asked: false, cancelled: null, opened: false, over: false, card: null, timer: null, sharing: null, lookedAt: 0, looking: null, shown: null, said: null };
  }
  return during;
}

/** Ask was used on the call being recorded: the chat that would open is there already. */
function duringAsked() {
  if (recorder.m.id) duringFor(recorder.m).asked = true;
}

function duringNow(s, { due = false } = {}) {
  const m = recorder.m;
  const { use } = connectedAssistant();
  const assistant = use && assistantRoutes().some((r) => r.id === use) ? use : null;
  const sharing = Date.now() - s.lookedAt < SS.LOOK_MS ? s.sharing : null;
  return {
    assistant,
    ...DC.duringCall({
      on: (getSettings().assistants || {}).open_during === true,
      assistant,
      elapsedMs: m.clock.elapsedMs(Date.now()),
      lines: DC.linesOf(m.segments),
      paused: recorder.status === 'paused',
      questionShowing: Boolean(questions.current(['reminder', 'during'])),
      listOpen,
      sharing,
      alreadyAsked: s.asked,
      cancelled: s.cancelled,
      opened: s.opened,
      due,
      dueMs: DURING_DUE_MS,
    }),
  };
}

/** The windows on screen (lib/screen-share.js), or null when they can't be read. Mac only. */
function screenWindows() {
  if (QA_WINDOWS) {
    const list = store.readJson(QA_WINDOWS, null);
    return Promise.resolve(Array.isArray(list) ? list : null);
  }
  if (!IS_MAC) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SS.LIST_SCRIPT], { timeout: 3000, windowsHide: true }, (error, out) => resolve(error ? null : SS.parseList(out)));
  });
}

function lookSharing(s) {
  if (!s.looking) {
    s.looking = screenWindows().then((windows) => {
      s.sharing = SS.sharingFrom({ platform: RECORD_PLATFORM, windows });
      s.lookedAt = Date.now();
      s.looking = null;
    });
  }
  return s.looking;
}

/**
 * Once a second during a recording, at the end of the countdown (due), and on Open: what the rule says now. The
 * windows are looked at only when nothing else holds it, so at most every SS.LOOK_MS while it waits on sharing.
 */
function duringStep({ due = false } = {}) {
  const m = recorder.m;
  if (!m || !m.live || !m.clock || !m.id) return;
  const s = duringFor(m);
  if (s.over) return;
  const d = duringNow(s, { due });
  const stale = Date.now() - s.lookedAt >= SS.LOOK_MS;
  if (d.reason === 'look' || (due && stale && d.act !== 'skip')) {
    lookSharing(s).then(() => during === s && duringStep({ due }));
    return;
  }
  if (s.said !== `${d.act}:${d.reason}`) {
    s.said = `${d.act}:${d.reason}`;
    log('info', 'assistant during the call', { act: d.act, reason: d.reason });
  }
  s.over = DC.endsForCall(d);
  if (d.act === 'open') openDuring(s, d);
  else if (d.act === 'count' && s.card !== 'count') countDuring(s, d.assistant);
  else if (d.act === 'ask' && s.card !== 'ask') askDuring(s, d.assistant);
  // Something holds it (paused, a question, sharing): the countdown goes, and starts again once all clear. The card
  // that asks stays until it is answered, unless the switch went off.
  else if ((d.act === 'wait' && s.card === 'count') || (d.act === 'skip' && (s.card === 'count' || s.card === 'ask'))) clearDuring(s);
}

function countDuring(s, id) {
  const at = Date.now() + DC.COUNT_MS;
  clearTimeout(s.timer);
  s.card = 'count';
  s.timer = setTimeout(() => during === s && s.card === 'count' && duringStep({ due: true }), DC.COUNT_MS);
  setPill('during', { kind: 'during', tag: `Opening ${ASSISTANTS[id]} in`, opensAt: at, endsAt: at, ms: DC.COUNT_MS, text: DURING_LINE, actions: [], skip: 'during-dont', skipLabel: "Don't open", closable: true });
}

function askDuring(s, id) {
  clearTimeout(s.timer);
  s.card = 'ask';
  setPill('during', { kind: 'during', tag: `Open ${ASSISTANTS[id]} on this call?`, text: DURING_LINE, actions: [{ id: 'during-open', label: 'Open', primary: true }], skip: 'during-not-now', skipLabel: 'Not now', closable: true });
}

function openDuring(s, d) {
  s.opened = true;
  s.over = true;
  // Never the clipboard mid-call: with ChatGPT chosen, its chat opens on chatgpt.com rather than in its app.
  const r = askIn(d.assistant, { quiet: true, background: true, paste: false, from: 'during_call' });
  if (!r) {
    clearDuring(s);
    return;
  }
  log('info', 'opened the assistant during the call', { assistant: d.assistant });
  clearDuring(s);
  s.shown = r;
  pushState(); // the green dot on Ask, and "Following this call" in the ⋮ list
  // A one-line notice; only a Mac opens the chat behind the call, so only there does it offer Show.
  flash({ kind: 'following', text: `${r.name} is following this call`, actions: IS_MAC ? [{ id: 'during-show', label: 'Show', primary: true }] : [] });
}

/** The assistant following the call being recorded, for the controls: { id, name }, or null. */
function followingNow() {
  const m = recorder && recorder.m;
  return during && during.shown && m && during.meeting === m.id ? { id: during.shown.id, name: during.shown.name } : null;
}

/** Show (the notice, the ⋮ list, and Ask on a Mac while it follows): the assistant's app, or the browser the chat opened in, comes in front. */
function showDuring(s) {
  const r = s.shown;
  if (!r) return;
  if (QA_NO_BROWSER) {
    log('info', 'the chat would come in front here', { assistant: r.id });
    return;
  }
  const file = r.inApp ? assistantAppPath({ id: r.id }) : null;
  const where = file ? Promise.resolve(file) : app.getApplicationInfoForProtocol('https://').then((info) => info.path);
  where.then((p) => p && shell.openPath(p)).catch((error) => log('warn', 'could not show the chat', { error: String(error) }));
}

function clearDuring(s) {
  clearTimeout(s.timer);
  s.timer = null;
  s.card = null;
  if (questions.get('during')) setPill('during', null);
}

/** The card's buttons and its ×: Don't open, × and Not now end it for the call; Open opens. */
function answerDuring(id) {
  const s = during;
  if (!s) return setPill('during', null);
  if (id === 'during-open') return duringStep({ due: true });
  s.cancelled = id === 'during-dont' ? 'declined' : id === 'during-not-now' ? 'not-now' : 'closed';
  clearDuring(s);
  duringStep();
}

/** The recording stopped (or another began): nothing opens, and its card goes. */
function endDuring(reason) {
  const s = during;
  during = null;
  clearInterval(duringTicker);
  duringTicker = null;
  if (!s) return;
  if (s.card === 'count' || s.card === 'ask') log('info', 'assistant during the call', { act: 'skip', reason });
  if (s.card) clearDuring(s);
  if (s.shown) pushState(); // the dot on Ask goes with the recording
}

/**
 * Signed out: never. Recording (once its folder exists): always. Starting or waiting for
 * sign-in: no Ask yet. Idle: until an hour after the last meeting ended.
 * Milliseconds since the epoch.
 */
function askableUntil() {
  // Signed out there is no account for Claude or ChatGPT to read: no Ask anywhere.
  if (!auth || !auth.status().signedIn) return 0;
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
    if (r && r.ok === false && r.message && !/^Nothing is recording/.test(r.message) && !isBlocked(r)) flash({ kind: 'hint', text: r.message, ms: 8000, ...(r.status === 'nothing' ? { slot: 'next-recording' } : {}) });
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
  if (r && r.ok === false && r.message && !isBlocked(r)) {
    // A longer line, so it stays longer. As a notification it is the same words, without the tag.
    const how = recorder.fileUnlisted() ? { ...(widgetShown() ? { tag: 'Recording' } : {}), ms: 12_000 } : { ms: 9000 };
    flash({ kind: 'hint', text: r.message, ...how });
  }
  return r;
}

/**
 * Starts once nothing is starting, recording or being saved any more: at most 30 seconds from now, or from the end of
 * stop. Then the recorder says why not. One start waits at a time (the newest), and Stop, Quit or signing out ends the wait.
 */
function startWhenIdle(opts, { stop = null, timeoutMs = 30_000 } = {}) {
  dropWaitingStart();
  if (recorder.startable() || recorder.fileUnlisted()) return Promise.resolve(startRecording(opts)); // the second: refused, and says how to record now
  return new Promise((resolve) => {
    const wait = { opts, signIns: auth.signIns, since: Date.now(), timer: null, resolve };
    waitingStart = wait;
    const arm = () => {
      if (waitingStart !== wait) return;
      wait.timer = setTimeout(() => {
        waitingStart = null;
        log('info', 'a start waited too long for the last recording to be saved', { ms: Date.now() - wait.since });
        resolve(recorder.status === 'idle' || recorder.status === 'stopping' ? startWaited(wait) : null);
      }, timeoutMs);
    };
    if (stop) stop.then(arm, arm);
    else arm();
  });
}

/**
 * Begins the start that waited, or lets it go: once the person signed in by themselves meanwhile, called that off, or still
 * has that page open, a recording would come unannounced. Signed out otherwise, the start opens its own sign-in page.
 */
function startWaited(wait) {
  if (auth.pending || auth.signIns !== wait.signIns) {
    log('info', 'the start that waited was let go: a sign-in of its own');
    return null;
  }
  return startRecording({ ...wait.opts, signIns: wait.signIns });
}

/**
 * The last recording is saved: the start that waited begins, and the detected call is asked about or recorded as if noticed now.
 * The same when nobody can say whether it is (recorder.fileUnlisted): the start is refused then, with how to record now.
 */
function startWaiting() {
  if (!recorder.startable() && !recorder.fileUnlisted()) return;
  const wait = waitingStart;
  const call = waitingCall;
  waitingStart = null;
  dropWaitingCall();
  if (wait) {
    clearTimeout(wait.timer);
    log('info', 'a start waited for the last recording to be saved', { ms: Date.now() - wait.since });
    wait.resolve(startWaited(wait));
  }
  if (call) {
    log('info', 'a detected call waited for the last recording to be saved', { ms: Date.now() - call.since });
    if (call.unheard && getSettings().call_action === 'record') log('info', 'a detected call is asked about, not recorded: its end may have been missed', { app: call.signal.app || null });
    onMeeting({ ...call.signal, held: true, unheard: call.unheard }, { ...(call.info || {}), busy: recorder.status !== 'idle' });
  }
}

/**
 * Out of credits: the balance is checked again first (credits may have been
 * added since); the billing page opens only if it is still empty, and only for a press: a call that would be
 * recorded by itself gets the notification alone, as when VideoDB refuses the start.
 */
async function creditsBack(source) {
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
  if (source === 'call-detected') {
    log('info', 'a detected call was not recorded automatically: it needs an upgrade or credit');
    if (recorder.account && !recorder.m && recorder.status === 'idle') recorder.blockAccount(recorder.account); // else a start began meanwhile: it is that one's to say
    return false;
  }
  const url = (r && r.console_url) || (recorder.account && recorder.account.console_url) || BILLING_URL;
  if (r?.plan && source === 'widget') upgrade.clicked('recordings'); // the bar's own button says Upgrade then
  openWeb(url, BILLING_URL);
  const text = r?.plan ? 'Still on a free account. Upgrade on the billing page, then record.' : 'Still out of credits. Add them on the billing page, then record.';
  flash({ kind: 'hint', tag: r?.plan ? 'Upgrade' : 'Credits', text, ms: 10000 });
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
  const run = previous.then(() => {
    if (extra.liveId && (recorder.m?.id !== extra.liveId || !['recording', 'paused'].includes(recorder.status))) return null;
    if (source === 'taskbar' && recorder.status !== 'idle') return null;
    return recordActionNow(source === 'taskbar' ? 'menu' : source, extra);
  }).catch((error) => {
    report(error);
    return null;
  });
  mainChain = run;
  return run;
}

async function recordActionNow(source, extra = {}) {
  const status = recorder.status;
  const done = (r) => Boolean(r) && r.ok !== false;
  if (status === 'recording' || status === 'paused') {
    const verb = status === 'recording' ? 'pause' : 'resume';
    const r = done(await act(verb === 'pause' ? recorder.pause() : recorder.resume(), `${verb} the recording`)) ? verb : null;
    if (r) ui(sectionOf(source), verb);
    return r;
  }
  if (source === 'call-detected' && !auth.status().signedIn) {
    log('info', 'a detected call was not recorded automatically: signed out');
    return null; // nobody pressed anything: no sign-in page opens by itself
  }
  if (status === 'signin') {
    // The sign-in tab was closed: open the same page again.
    startSignIn({ from: 'record_button' });
    return 'signin';
  }
  if (status !== 'idle') return null; // starting or saving: one thing at a time
  if (!auth.status().signedIn) {
    startSignIn({ from: 'record_button' });
    return 'signin';
  }
  if (recorder.account && !recorder.m && !(await creditsBack(source))) return 'billing';
  trackPermissions();
  // Recording while a reminder asks: it is that meeting.
  const reminder = questions.get('reminder');
  const eventId = extra.eventId || (reminder && Q.reminderLive(reminder, Date.now()) ? reminder.eventId : undefined);
  if (reminder) setPill('reminder', null);
  // macOS asks for the microphone on behalf of Call.md itself, before anything records, as Record.md does:
  // asked by the capture program instead, the question would come once the recording had begun.
  await askMicrophoneFirst();
  if (source === 'call-detected' && (quitting || quitPending || quitAsked())) return null; // Quit was chosen since the call was noticed
  const r = startRecording({ source, ...(eventId ? { eventId } : {}), ...(extra.title && !eventId ? { title: extra.title } : {}) });
  if (r && r.ok !== false) tipStartFrom = source; // the shortcut tip follows a start from the bar
  return r && r.ok !== false ? 'start' : null;
}

/**
 * Record's count-in on the controls (widget.js). Asked before it starts: a missing permission on a Mac opens
 * the Permissions card instead of counting down to a start that would fail. Known while it runs, so Stop
 * (the shortcut, the menu) calls it off. While it counts, the start's first steps begin (Recorder.warmStart);
 * go: it reached zero and the start follows, which takes them over.
 */
let counting = false;
let countedUntil = 0; // it reached zero: its start is on its way, for no longer than the bar says Starting…
function countIn(phase, go = false) {
  if (phase === 'end') {
    counting = false;
    if (go === true) countedUntil = Date.now() + 4000;
    if (recorder) recorder.coolStart({ go: go === true });
    return { ok: true };
  }
  if (IS_MAC && auth && auth.status().signedIn && !canRecord()) {
    setup.step = 1;
    showControls();
    showSetup();
    return { ok: false };
  }
  counting = true;
  whatsNewGone();
  if (recorder && auth && auth.status().signedIn) recorder.warmStart().catch((error) => log('warn', 'warming up the start failed', { error: String(error) }));
  return { ok: true };
}

/** Where a press came from, as analytics names the place (lib/analytics.js). */
function sectionOf(source) {
  return { widget: 'controls', hotkey: 'shortcut', app: 'app', tray: 'menu', dock: 'menu', menu: 'menu' }[source] || 'controls';
}

/** The square button, the stop shortcut and Stop recording or Cancel in the menus. */
function stopAction() {
  const waited = dropWaitingStart();
  // A recording that started another way during the count (the shortcut, the call card) ends the count-in.
  if (counting && (recorder.m || recorder.startPromise)) counting = false;
  if (counting) {
    counting = false;
    track('callmd_recording_start_cancelled', { reason: 'count_in' });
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
  return waited ? 'cancel' : null;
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
  // An update is waiting: it goes in and opens the new version (updateOnQuit), instead of a relaunch racing the swap.
  if (updater && updater.hasUpdate()) {
    updateRestart = true;
    beginQuit('update');
    return;
  }
  if (IS_WIN) app.relaunch({ execPath: process.execPath, args: Startup.relaunchArgs(DATA, { self: __filename, runtime: RUNTIME }) });
  else app.relaunch();
  quitApp();
}

const SETTINGS_PANES = {
  'screen-capture': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
};

/**
 * Every Open Settings for a permission. macOS lists an app under a privacy setting only once the app has asked for
 * it, so the pane never opens without Call.md in it: the microphone, when macOS has not asked yet, gets macOS's own
 * question instead of the pane; the screen is asked for first (nothing shows when Call.md is listed already, and an
 * entry cleared by an update or by hand comes back), then its pane opens. 'both': the microphone first, as above.
 */
async function openPrivacySettings(kind) {
  if (!IS_MAC) return shell.openExternal('ms-settings:privacy-microphone');
  const status = (k) => {
    try {
      return systemPreferences.getMediaAccessStatus(k);
    } catch {
      return 'unknown';
    }
  };
  const mic = kind === 'microphone' || (kind === 'both' && status('microphone') !== 'granted');
  if (mic && status('microphone') === 'not-determined') return askMicrophoneFirst();
  if (!mic) {
    setSettings({ setup: { ...(getSettings().setup || {}), screen_asked: true } });
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch((error) => log('warn', 'asking for the screen failed', { error: String(error) }));
  }
  return shell.openExternal(mic ? SETTINGS_PANES.microphone : SETTINGS_PANES['screen-capture']);
}

/** A reminder answered from its question or its notification: record it, or skip it. */
function answerReminder(eventId, choice, source = 'reminder') {
  const pill = questions.get('reminder');
  const open = pill && pill.eventId === eventId ? pill : null;
  if (open) setPill('reminder', null);
  if (choice === 'skip') {
    markHandled(eventId, true);
    appWindow?.refresh();
    return;
  }
  // A notification answered after its meeting's late window: just show the controls.
  if (!open || !Q.reminderLive(open, Date.now())) {
    showControls({ byPerson: true });
    return;
  }
  recordMeeting(eventId, source);
}

function recordMeeting(eventId, source = 'reminder') {
  if (!auth.status().signedIn) {
    startSignIn({ from: 'record_button' });
    return;
  }
  if (recorder.m || recorder.startPromise) {
    startWhenIdle({ eventId, source }, { stop: act(recorder.stop('user'), 'stop the recording') });
    return;
  }
  startWhenIdle({ eventId, source });
}

/** Resolve the id again here. The window supplies neither the link nor the recording title. */
function meetingAction(msg) {
  const event = upcomingMeetings().find(e => e.id === msg.id);
  const now = Date.now();
  if (!event || Date.parse(event.end) <= now) return { ok: false };
  if (msg.type === 'meeting-skip') {
    answerReminder(event.id, 'skip');
    return { ok: true };
  }
  if (msg.record === false) return event.link ? openWeb(event.link).then(ok => ({ ok })) : { ok: false };
  if (msg.record !== true || !Calendar.joinable(event, now, getSettings().reminders) || recorder.m?.event?.id === event.id) return { ok: false };
  // A start or a stop under way: a second click neither cancels it nor opens the link again.
  if (recorder.startPromise || recorder.pending || ['starting', 'stopping', 'signin'].includes(recorder.status)) return { ok: false, busy: true };
  // Stop and record (another recording runs) records only, as the reminder's switch does; Join and record opens it.
  if (event.link && !recorder.m) openWeb(event.link);
  const reminder = questions.get('reminder');
  // Counted as the surface clicked: Coming up, even with that meeting's reminder showing.
  if (reminder?.eventId === event.id && Q.reminderLive(reminder, now)) answerReminder(event.id, 'go', 'coming_up');
  else {
    if (reminder?.eventId === event.id) setPill('reminder', null);
    markHandled(event.id);
    recordMeeting(event.id, 'coming_up'); // from the Calls window's Coming up, not a reminder
  }
  return { ok: true };
}

function onPillAction(id, slot, intent) {
  if (slot === 'quit-now') return answerQuitNow(id, intent); // also when it has just closed: never an answer to the card behind it
  const pill = (slot && questions.get(slot)) || questions.current();
  if (!pill) return;
  if (pill.slot === 'quit') {
    answerQuit(id).catch(report);
  } else if (pill.slot === 'during') {
    answerDuring(id);
  } else if (pill.slot === 'quit-now') {
    answerQuitNow(id, intent);
  } else if (id === 'dismiss' && pill.slot === 'setup') {
    // Welcome and Connect stay until the person signs in.
    if (auth.status().signedIn) closeSetup();
  } else if (id.startsWith('setup-')) {
    Promise.resolve(setupAction(id)).catch(report);
  } else if (id === 'dismiss') {
    if (pill.slot === 'connect') connectCard = null;
    setPill(pill.slot, null);
    // The recorder's own question (the length warning): it knows it was closed, and the stop still comes.
    if (pill.slot === 'recorder') recorder.dismissAsk();
  } else if (id === 'extend') {
    ui('controls', 'extend_limit');
    act(Promise.resolve(recorder.extendLimit()), 'keep recording');
  } else if (id === 'record' || id === 'switch') {
    answerReminder(pill.eventId, 'go');
  } else if (id === 'skip') {
    answerReminder(pill.eventId, 'skip');
  } else if (id === 'stop') {
    act(recorder.stop('user'), 'stop the recording');
  } else if (id === 'keep') {
    ui('controls', 'keep_going');
    recorder.keepGoing();
  } else if (id === 'settings') {
    openPrivacySettings(pill.permission);
    // Outside a call, Screen & System Audio Recording counts once Call.md reopens: the same card now offers that.
    if (pill.kind === 'permission' && pill.permission !== 'microphone' && recorder.status === 'idle') {
      updatePill(pill.slot, { ...pill, text: 'Turn on Call.md, then reopen.', actions: [{ id: 'restart', label: 'Reopen', primary: true }] });
    }
  } else if (id === 'restart') {
    setPill('recorder', null);
    restartApp();
  } else if (id === 'switch-account' && pill.slot === 'credits' && recorder.account) {
    const result = signOut();
    if (result.ok) startSignIn({ from: 'controls' });
    else flash({ kind: 'hint', text: result.message });
  } else if (id === 'billing') {
    if (recorder.account?.plan) upgrade.clicked('recordings');
    openWeb((recorder.account && recorder.account.console_url) || BILLING_URL, BILLING_URL);
    setPill('credits', null);
  } else if (id === 'signin-reopen') {
    startSignIn({ from: 'controls' });
  } else if (id === 'signin-cancel') {
    cancelSignIn();
  } else if (id === 'signin-paste') {
    pasteApiKey({ from: 'controls' }).catch(report);
  } else if (id === 'cancel' && pill.kind === 'window' && pill.mode && pill.mode !== 'start') {
    recorder.answerWindow({ cancel: true }); // the window picker before or during a call: nothing changes
  } else if (id === 'cancel') {
    stopAction(); // a start (or the sign-in it waits for) is called off
  } else if (id === 'pick-window' || id === 'keep-audio') {
    // The recorder's question about the window: Pick another window, Keep audio only, or turn the screen off or on.
    act(recorder.screenAction({ 'pick-window': 'pick', 'keep-audio': 'keep' }[id]), 'change the window');
  } else if ((pill.slot === 'connect' || pill.slot === 'setup') && id.startsWith('cc-')) {
    // cc-pick-claude, cc-open, cc-done, cc-try, cc-get-claude, cc-not-now
    const pick = /^cc-pick-(claude|chatgpt)$/.exec(id);
    connectCardAction(pick ? 'pick' : id.slice(3), pick && pick[1], pill.slot === 'setup' ? setup.card : connectCard);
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
    closing: closingShown(),
    title: snap.meeting ? snap.meeting.title : null,
    // During a recording what is muted; before one, what the next recording leaves out (the bar's switches).
    muted: snap.meeting && snap.meeting.muted ? { ...snap.meeting.muted } : { ...(recorder.nextMuted || { me: false, them: false }) },
    ai: chosenAssistant(), // Claude and ChatGPT first in the menus: Ask or Connect until one is chosen
    askTopic: askTopic(), // what that Ask opens: 'call' (this or the last call) or 'calls' (find my calls)
    signedIn: Boolean(account.signedIn),
    signingIn: Boolean(auth.pending),
    email: account.email || null,
    outOfCredits: Boolean(snap.account),
    freeUsed: Boolean(snap.account?.plan), // the free account's recordings, not the credit
    widgetVisible: !widgetGate?.failed && settings.widget.visible !== false,
    captions: settings.captions !== false,
    hasFinishedMeeting: Boolean(recorder.latestFinishedMeetingId()),
    recentCalls: recorder.recentCalls(5), // Recent Calls ▸ (the menus say Today or a weekday against the time they are built)
    keys: { record: activeKeys.record, stop: activeKeys.stop },
    creditsUrl: (snap.account && snap.account.console_url) || BILLING_URL,
    sending: snap.sending || null, // a recording file on its way to VideoDB
    mcp: { url: SERVERS.connector, docs: SERVERS.mcpDocs || null }, // the menu's "VideoDB MCP server" section
    updates: Boolean(updater), // Help ▸ Check for Updates
  };
}

// Where Claude's own help sends people to add a connector by its address. Only a team test build needs it.
const CLAUDE_CONNECTORS_URL = 'https://claude.ai/customize/connectors';
const ASSISTANTS = { claude: 'Claude', chatgpt: 'ChatGPT' };

/**
 * Open on the connect card: the page where the person adds VideoDB to that assistant. Call.md has no plugin or
 * connector of its own. VideoDB's is how Claude and ChatGPT work with the recordings, under the account the person is
 * signed in with here. Nothing is sent anywhere: a web page opens. The first one chosen becomes Ask's default.
 *
 * A team test build keeps its recordings on VideoDB's test servers, which those pages do not reach. There the test
 * connector's address is copied, and for Claude the page where a connector is added by its address opens.
 */
function connectAssistant(which, { from = 'controls' } = {}) {
  if (!auth || !auth.status().signedIn) return Promise.resolve(false); // signed out, nothing offers it
  const id = which === 'chatgpt' ? 'chatgpt' : 'claude';
  track('callmd_flow_started', { flow_name: 'connect_assistant', assistant: id, from });
  log('info', 'connect VideoDB', { assistant: id, from, servers: SERVERS.name });
  const url = SERVERS[id];
  if (url) return openWeb(url);
  try {
    clipboard.writeText(SERVERS.connector);
  } catch (error) {
    log('warn', 'could not copy the connector address', { error: String(error) });
  }
  if (id === 'claude') {
    flash({ kind: 'hint', tag: 'Claude', text: 'Connector address copied. In Claude, add a custom connector and paste it.', ms: 20000 });
    return openWeb(CLAUDE_CONNECTORS_URL);
  }
  flash({ kind: 'hint', tag: 'ChatGPT', text: "ChatGPT can't reach these recordings yet. Connector address copied for Claude.", ms: 20000 });
  return Promise.resolve(false);
}

// ---------------------------------------------------------- the connect card

/*
 * The connect card (lib/connect-card.js): one model here, drawn on the floating controls (a card in the 'connect'
 * slot) or in the Call.md window (its Connect page, for a call's page and the transcript panel). Only one at a time.
 */
let connectCard = null; // { id, opened, done, topic, call, ask, where: 'controls' | 'window', nudge }

/** The one-time "Get Claude" nudge for this card, when Claude has no app here and it was never shown: { url } or null. */
function claimNudge(id) {
  if (id !== 'claude' || installedNow().includes('claude') || (getSettings().assistants || {}).get_claude) return null;
  setSettings({ assistants: { get_claude: true } });
  return { url: downloadPage('claude', process.platform) };
}

/**
 * Ask, from anywhere: the chat when the assistant is set up, else the connect card. asked: the assistant asked for,
 * or null for the default (or the card's choice).
 */
function askOrConnect(asked, { where = 'controls', call = null, ask = '', from = 'controls' } = {}) {
  const route = asked && assistantRoutes().find((r) => r.id === asked);
  if (route && isSetUp(route.state)) return askIn(asked, { call, ask, from });
  if (!asked) {
    const chosen = chosenAssistant();
    if (chosen.use && isSetUp(chosen.state)) return askIn(chosen.use, { call, ask, from });
  }
  askGeneration++; // The new Ask is waiting for setup.
  return openConnectCard(asked, { where, call, ask, from });
}

/** The connect card for an assistant (or the choice), on the controls or in the window. Signed out: none. */
function openConnectCard(asked, { where = 'controls', call = null, ask = '', from = 'controls', choose = false } = {}) {
  if (!auth || !auth.status().signedIn) return null;
  if (typeof educationSeeItEpoch === 'number') educationSeeItEpoch++;
  const id = Card.cardAssistant({ asked, saved: getSettings().assistants });
  const question = cleanQuestion(ask);
  connectCard = { id, choose, opened: false, done: false, topic: call || question ? 'call' : askTopic(), call, ask: question, from, where: where === 'window' ? 'window' : 'controls', nudge: id ? claimNudge(id) : null };
  log('info', 'connect card', { assistant: id, where: connectCard.where });
  showConnectCard();
  return connectCard;
}

/** What the card shows now (lib/connect-card.js cardView), for either surface. */
function connectCardView(c = connectCard) {
  return c ? Card.cardView({ card: c, email: auth.status().email || null, nudge: c.nudge }) : null;
}

/** The card on its surface: a card on the controls, or the window's Connect page. */
function showConnectCard() {
  const c = connectCard;
  if (!c || c.where === 'window') setPill('connect', null);
  if (c && c.where === 'window' && appWindow) appWindow.open(null, { view: 'connect' });
  if (appWindow) appWindow.refresh();
  if (!c || c.where !== 'controls') return;
  setPill('connect', connectPill(c));
  showControls();
}

/** The same buttons and steps in setup and when asked. Setup keeps its own progress dots and offers Skip. */
function connectPill(c, progress = null) {
  const v = connectCardView(c);
  const name = Card.NAMES[v.id] || 'Claude or ChatGPT';
  // The × is the only way to skip, put off or close this card: its word (Skip, Not now, Later) shows on hover.
  const base = { kind: 'setup', tag: name, dots: false, closable: true, skip: 'cc-not-now', skipLabel: progress ? 'Skip' : v.notNow, text: v.title, ...progress };
  if (progress && v.step === 'choice') base.text = 'Which AI app is your default?';
  let pill;
  if (v.step === 'choice') {
    const routes = assistantRoutes();
    const choices = v.choices.map(({ id }) => {
      const ready = isSetUp(routes.find((r) => r.id === id)?.state);
      const tip = ready ? (progress ? `Make ${Card.NAMES[id]} your default` : `Ask ${Card.NAMES[id]}`) : `Connect ${Card.NAMES[id]}`;
      return { id: `cc-pick-${id}`, title: Card.NAMES[id], mark: id, tip };
    });
    pill = { ...base, choices, actions: [] };
  } else if (v.step === 'done') pill = { ...base, skipLabel: 'Later', actions: [{ id: 'cc-try', label: v.tryIt, primary: true, push: true }] };
  else {
    pill = {
      ...base,
      numbered: v.steps.map((x) => ({ n: x.n, title: x.title, done: x.done, action: x.action && { id: `cc-${x.action.id}`, label: x.action.label, primary: x.n === 3 } })),
      info: v.info,
      actions: [],
      nudge: v.nudge && { text: v.nudge.text, label: v.nudge.label, id: 'cc-get-claude' },
    };
  }
  return pill;
}

/** A button on the card, from either surface: pick, open, done (I've done it), try, get-claude, not-now. */
function connectCardAction(act, value = null, c = connectCard) {
  if (!c) return;
  const inSetup = c === setup.card;
  if (act === 'pick' && (value === 'claude' || value === 'chatgpt')) {
    setSettings({ assistants: firstChoice(getSettings().assistants, value) });
    const route = assistantRoutes().find((r) => r.id === value);
    if (route && isSetUp(route.state)) {
      // It already reaches VideoDB: setup moves on, and elsewhere the question goes to it at once.
      log('info', 'assistant picked', { assistant: value, setUp: true });
      aiChanged();
      if (inSetup) {
        setup.card = null;
        refreshSetup();
        return;
      }
      connectCard = null;
      showConnectCard();
      askIn(value, { call: c.call, ask: c.ask, from: c.from });
      return;
    }
    if (c.id !== value) {
      c.id = value;
      c.opened = false;
      c.nudge = claimNudge(value);
    }
    aiChanged();
  } else if (act === 'open' && c.id) {
    connectAssistant(c.id, { from: c.where === 'window' ? 'app' : 'controls' });
    c.opened = true;
  } else if (act === 'done' && c.id) {
    // I've done it: the only thing that sets an assistant up. Try it then asks the call's question.
    const choice = c.choose ? { default: c.id } : firstChoice(getSettings().assistants, c.id);
    setSettings({ assistants: { [c.id]: 'setup', ...choice } });
    c.done = true;
    track('callmd_flow_completed', { flow_name: 'connect_assistant', outcome: 'success', how: 'confirmed', assistant: c.id });
    log('info', 'assistant set up', { assistant: c.id });
    tipDone('connect');
    aiChanged();
    settingsChanged();
  } else if (act === 'get-claude') {
    openWeb(downloadPage('claude', process.platform));
  } else if (act === 'not-now' || (act === 'try' && c.done)) {
    if (inSetup) setup.card = null;
    else connectCard = null;
  } else return;
  if (inSetup) refreshSetup();
  else showConnectCard();
  // Setup demonstrates history even after a recent call. A card opened by Ask resumes its question.
  if (act === 'try') askIn(c.id, { check: inSetup, call: c.call, ask: c.ask, from: c.from });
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
  // Said once: a notification from the menu, which has closed by then; the window and Settings say it themselves.
  if (from === 'app' || from === 'settings') return copied;
  const start = copied ? `Copied the VideoDB MCP server's address: ${SERVERS.connector}.` : `The VideoDB MCP server's address is ${SERVERS.connector}.`;
  notify({ body: `${start} Add it in your AI app as a remote MCP server, then sign in with the VideoDB account you use in Call.md.` });
  return copied;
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
 * In the background, once signed in: the recordings collection describes itself to assistants, and videos named by
 * an earlier version get their date (Recorder.renameOldVideos). Never waits on anything, and never while recording.
 */
function tidyLibrary() {
  if (!auth || !auth.status().signedIn || !recorder) return;
  setTimeout(() => {
    if (recorder.m) return;
    recorder.describeCollection().catch(() => {});
    recorder.renameOldVideos().catch((error) => log('warn', 'could not date the video names', { error: String(error) }));
  }, 30_000).unref();
}

/** Signed in: the library is tidied in the background. Only first-run setup offers the assistant choice. */
function connectAfterSignIn() {
  tidyLibrary();
}

const restoreComputerAudio = () => act(recorder.setMuted('them', false), "turn the computer's audio on");

const menuAction = (source) => ({
  'open-app': () => appWindow && appWindow.reveal(),
  start: () => recordAction(source),
  'toggle-pause': () => recordAction(source),
  stop: () => stopAction(),
  // Checked means on, as the bar's switches: unchecking mutes (or leaves it out of the next recording).
  microphone: (item) => act(recorder.setMuted('me', !item.checked), 'switch the microphone'),
  // Only "Turn Computer Audio On" now: there is no switch to turn it off.
  'computer-audio': restoreComputerAudio,
  'show-widget': () => setWidgetVisible(true, { byPerson: true }),
  'hide-widget': () => setWidgetVisible(false),
  'toggle-widget': (item) => setWidgetVisible(item.checked, { byPerson: true }),
  'toggle-captions': (item) => setCaptions(item.checked),
  review: () => reviewLastCall(),
  'copy-page': (item, it) => copyCallPage(it.id, it.pageOffer ?? null),
  'unshare-page': (item, it) => confirmTakeDown(it.id),
  'review-meeting': (item, it) => reviewCall(it.id, { onDemand: false, from: 'recent_calls' }), // opening a recent call: the coach only when it is on
  'ask-claude': () => optionAction('ask-claude'), // as the ⋮ list's: a new chat there about the call
  'ask-chatgpt': () => optionAction('ask-chatgpt'),
  'connect-claude': () => optionAction('connect-claude'), // as the ⋮ list's: the first pick becomes the default
  'connect-chatgpt': () => optionAction('connect-chatgpt'),
  'mcp-copy': () => copyMcpAddress({ from: source }),
  'mcp-steps': () => openMcpSteps({ from: source }),
  'all-calls': () => appWindow && appWindow.open(),
  'view-connect': () => appWindow && appWindow.open(null, { view: 'connect' }),
  settings: () => openSettings(),
  about: () => openSettings({ tab: 'about' }),
  // ⌘W: the window in front, never the floating controls (they take the keyboard while a card's field is typed in).
  'close-window': () => {
    const front = BrowserWindow.getFocusedWindow();
    if (front && front !== widget) front.close();
  },
  docs: () => openWeb(HELP_LINKS.docs),
  'report-issue': () => openWeb(HELP_LINKS.issues),
  setup: () => {
    setup.step = 0;
    showControls({ byPerson: true });
    showSetup();
  },
  restart: () => restartApp(),
  updates: () => { openSettings({ tab: 'account' }); return checkForUpdates(); },
  diagnostics: () => exportDiagnostics({ from: 'menu' }),
  credits: () => openWeb(menuState().creditsUrl, BILLING_URL),
  upgrade: () => { upgrade.clicked('recordings'); menuAction(source).credits(); },
  signin: () => startSignIn({ from: 'menu' }),
  'signin-reopen': () => startSignIn({ from: 'menu' }),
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
      // The system's own item (Services, Hide, Edit, Window…), with the words given if any.
      if (it.role) return { role: it.role, ...(it.label ? { label: it.label } : {}), ...(Array.isArray(it.submenu) ? { submenu: template(it.submenu) } : {}) };
      const out = { label: it.label, enabled: it.enabled !== false };
      if (it.type) out.type = it.type;
      if (it.type === 'checkbox') out.checked = Boolean(it.checked);
      const icon = menuIcon(it.icon);
      if (icon) out.icon = icon;
      if (it.accelerator) {
        out.accelerator = it.accelerator;
        if (!it.menuKey) out.registerAccelerator = false; // shown only: the recording shortcuts are global ones, registered elsewhere
      }
      if (it.action && actions[it.action]) out.click = (item) => actions[it.action](item, it);
      if (Array.isArray(it.submenu)) out.submenu = template(it.submenu);
      return out;
    });
  return Menu.buildFromTemplate(template(items));
}

// Native menus take the pointer outside the renderer until they close.
function popupWidgetMenu(menu) {
  const win = widget;
  const previous = win.controlsPopup;
  const generation = (previous?.generation || 0) + 1;
  // Invalidate the previous callback first. Closing a native popup may run it synchronously.
  const current = { menu, generation };
  win.controlsPopup = current;
  previous?.menu?.closePopup?.(win);
  sendWidget({ type: 'native-menu', generation, open: true });
  menu.popup({ window: win, callback: () => {
    if (win !== widget || win.isDestroyed() || win.controlsPopup !== current || !current.menu) return;
    current.menu = null;
    // Native menus capture pointer input. Both measurements are in screen DIP.
    const point = screen.getCursorScreenPoint();
    const bounds = win.getContentBounds();
    sendWidget({ type: 'native-menu', generation, open: false, cursor: { clientX: point.x - bounds.x, clientY: point.y - bounds.y } });
  } });
}

/** The right-click menu on the floating controls. */
function contextMenu() {
  return buildMenu(controlsMenu(menuState()), 'widget');
}

const clampInt = (v, lo, hi) => Math.round(Math.min(Math.max(Number(v) || lo, lo), hi));

/** The controls' clicks that analytics counts, by what the page asked for: the action only, nothing it sent with it. */
function trackControlNow(msg) {
  const m = recorder && recorder.m;
  const side = msg.side === 'me' || msg.side === 'them' ? msg.side : null;
  const action = {
    stop: 'stop',
    menu: 'menu_open',
    screen: 'screen_open',
    'screen-pause': msg.paused === true ? 'screen_pause' : 'screen_resume',
    mute: side ? `${m && m.muted && m.muted[side] ? 'unmute' : 'mute'}_${side}` : null,
    'window-pick': msg.cancel === true ? 'screen_cancel' : msg.audioOnly === true ? 'screen_audio_only' : msg.on === true ? 'screen_on' : typeof msg.display === 'string' ? 'screen_display' : 'screen_window',
  }[msg.type];
  if (action) ui('controls', action);
}

ipcMain.on('widget', (event, msg) => {
  if (!widget || event.sender !== widget.webContents || !msg) return;
  // A delayed highlight or close belongs only to the picker that sent it.
  if ((msg.type === 'window-pick' || msg.type === 'window-refresh') && !recorder?.pickerOpen(msg.pickerId)) return;
  trackControl(msg);
  switch (msg.type) {
    case 'ready':
      if (widgetGate && !widgetGate.ready(event.senderFrame, msg.shapeId)) return;
      widgetReady = true;
      widgetShapeId = msg.shapeId;
      if (windows.shapeWidget()) sendWidget({ type: 'shape' });
      tipSoon(8000); // the controls are up: a tip a little later, once setup or a question has had its say
      whatsNewSoon(800);
      // The transcript so far first (a page that reloaded during a recording), then the state it follows.
      sendWidget({ type: 'transcript', snapshot: CAP.snapshot(txModel) });
      pushState();
      renderPill(false);
      sendLayout();
      for (const queued of widgetQueue) widget.webContents.send('widget', queued);
      widgetQueue = [];
      break;
    case 'size': {
      const bar = { width: clampInt(msg.bar && msg.bar.width, 40, 720), height: clampInt(msg.bar && msg.bar.height, 20, 120) };
      if (msg.bar?.nameWidth) bar.nameWidth = clampInt(msg.bar.nameWidth, 0, Math.min(180, bar.width));
      // The live transcript (up to 45% of the screen, resized on the controls) and the panel beyond it (the ⋮ list
      // with its People group is about 640): up to 2400 px high, for the tallest screens. layout.js keeps the window
      // on the screen, uses the real height to choose the side the panel opens on, and a taller panel scrolls.
      const panel = msg.panel ? { width: clampInt(msg.panel.width, 40, 720), height: clampInt(msg.panel.height, 10, 2400) } : null;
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
    case 'pin':
      pinMoment(msg.uid);
      break;
    case 'tip-seen':
      seeCoachTip(msg.id);
      break;
    case 'tip-go':
      // A tip picked in the coach button's list while the transcript is in its side panel: it goes to the row there.
      if (sidePanel && Number.isInteger(msg.id)) sidePanel.send({ type: 'tip-go', id: msg.id });
      break;
    case 'whatsnew-shown':
      if (typeof msg.version === 'string' && msg.version && ((barWhatsNew && !barWhatsNew.shown && whatsNewOfferMatches(barWhatsNew, msg.version, msg.offerId)) || (whatsNewOfferMatches(whatsNewOffered, msg.version, msg.offerId) && !whatsNewSeen.has(msg.version)))) {
        if (barWhatsNew && whatsNewOfferMatches(barWhatsNew, msg.version, msg.offerId)) {
          barWhatsNew.shown = true;
          barWhatsNew.at = Date.now();
        }
        markWhatsNewCard(msg.version);
      }
      break;
    case 'whatsnew-gone':
      if (barWhatsNew && (!msg.version || whatsNewOfferMatches(barWhatsNew, msg.version, msg.offerId))) barWhatsNew = null;
      break;
    case 'whatsnew-action':
      useWhatsNewCard(typeof msg.act === 'string' ? msg.act : '', typeof msg.version === 'string' ? msg.version : '', typeof msg.target === 'string' ? msg.target : '');
      break;
    case 'tip-shown':
      // A tip about Call.md is on screen (ui/widget-panel.js tipCardSync): it counts now, once.
      if (barTip && barTip.id === msg.id && !barTip.shown) {
        barTip.shown = true;
        barTip.at = Date.now();
        tipShown(barTip.id, barTip.surface);
      }
      break;
    case 'tip-gone':
      if (barTip && barTip.id === msg.id) barTip = null;
      break;
    case 'tip-action':
      useTip(String(msg.id || ''), String(msg.act || ''), 'bar', msg.clickAt);
      break;
    case 'tip-close':
      closeTip(String(msg.id || ''));
      break;
    case 'tx-pop':
      setTranscriptPopped(true, 'button', msg.clickAt);
      break;
    case 'tx-height': {
      // The live transcript was resized by its handle: remembered for the next call (lib/settings.js cleans it).
      const transcript = sanitizeTranscript({ height: msg.height });
      if ('height' in transcript) {
        setSettings({ transcript });
        pushState();
      }
      break;
    }
    case 'mute':
      if (msg.side === 'me') act(recorder.toggleMute('me'), 'mute your microphone');
      else if (msg.side === 'them' && msg.muted === false && recorder.m?.muted?.them) restoreComputerAudio();
      break;
    case 'option':
      setOption(String(msg.key || ''), msg.value);
      break;
    case 'page-action':
      if (!P.isMeetingId(msg.meeting)) return;
      if (msg.id === 'copy-page') copyCallPage(msg.meeting, msg.pageOffer ?? null);
      if (msg.id === 'take-down') unshareCallPage(msg.meeting);
      return;
    case 'option-action':
      optionAction(String(msg.id || ''));
      break;
    case 'menu':
      popupWidgetMenu(contextMenu());
      break;
    case 'list-open':
      if (msg.open && !listOpen) panelBeforeList = parts.panel;
      listOpen = msg.open === true;
      if (!listOpen && recorder && recorder.status === 'idle') whatsNewSoon(800);
      break;
    case 'during-show':
      if (during) showDuring(during);
      break;
    case 'pill-action':
      onPillAction(String(msg.id || ''), typeof msg.slot === 'string' ? msg.slot : null, msg.intent);
      break;
    case 'expanded': {
      // Expand opens the bar only for now. The first times, one line says how to keep it full.
      const told = Number(getSettings().expand_nudges) || 0;
      if (told < EXPAND_NUDGES && minimiseOn() && live(recorder.status)) {
        setSettings({ expand_nudges: told + 1 });
        flash({ kind: 'hint', text: 'Keep the bar full?', actions: [{ id: 'minimise-settings', label: 'Change in Settings', quiet: true }], inline: true, ms: 7000 });
      }
      break;
    }
    case 'minimise':
      if (live(recorder.status) && typeof msg.on === 'boolean') {
        barSmall = msg.on;
        pushState();
      }
      break;
    case 'shape':
      if (windows.shapeWidget() && !widget.isDestroyed()) {
        const rects = windows.widgetRects(msg.parts, widget.getContentBounds());
        // An empty Electron shape restores the entire rectangular window.
        if (widgetGate) {
          if (msg.shapeId === widgetShapeId) widgetGate.apply(rects, msg);
        } else if (rects.length) widget.setShape(rects);
      }
      break;
    case 'hit':
      if (!widget.isDestroyed()) windows.widgetHit(widget, msg.over === true);
      break;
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
      if ((msg.for === 'people' && recorder?.m?.dir) || (card?.kind === 'window' && !card.displaysOnly)) {
        focusWidget();
        sendWidget({ type: 'typing-ready' });
      }
      break;
    }
    case 'screen-warm':
      // Pointing at the screen icon: the lists are fetched ahead of the click.
      if (recorder) recorder.warmScreen().catch(() => {});
      break;
    case 'screen':
      // The screen chooser before a call, or the window list during a call on macOS.
      screenPick();
      break;
    case 'screen-pause':
      // The screen icon on a recorded display, during a call: pauses its picture, or records it again (every platform).
      if (recorder) act(recorder.pauseDisplay(msg.paused === true), 'pause the display');
      if (msg.paused === true) tipDone('screen-pause');
      break;
    case 'window-pick': {
      // The picker's answer: a window it listed, Audio only (or Stop or Pause recording), Record this window again, or Cancel.
      if (msg.cancel === true) {
        recorder.answerWindow({ cancel: true });
        break;
      }
      const r = msg.audioOnly === true ? recorder.answerWindow({ audioOnly: true }) : msg.on === true ? recorder.answerWindow({ on: true }) : typeof msg.display === 'string' ? recorder.answerWindow({ display: msg.display.slice(0, 80) }) : recorder.answerWindow({ token: typeof msg.token === 'string' ? msg.token.slice(0, 200) : '' });
      // A window no longer listed: the picker gets a fresh list to choose from again.
      if (r && r.ok === false) recorder.refreshWindows().catch(report);
      break;
    }
    case 'window-refresh':
      recorder.refreshWindows().catch(report);
      break;
    case 'drag':
      if (msg.phase === 'start') {
        stopSettling(); // picked up again while it settles: it follows the pointer from where it is
        dragging = true;
        const card = listOpen ? panelBeforeList : parts.panel;
        dragPanel = card && layout ? { side: layout.v, height: Math.min(layout.room, card.height), flipped: false } : null;
        sendWidget({ type: 'drag-start' });
        dragGrip = null;
      } else if (msg.phase === 'move' && Number.isFinite(msg.screenX) && Number.isFinite(msg.offsetX) && layout) {
        if (!dragGrip) {
          // A transient label can close during a drag. Keep the initial
          // offset from the anchor independent of the painted width.
          const w = widget.getBounds();
          dragGrip = { x: msg.offsetX + w.x - layout.anchor.x, y: msg.offsetY + w.y - layout.anchor.bottom };
        }
        anchor = { x: Math.round(msg.screenX - dragGrip.x), bottom: Math.round(msg.screenY - dragGrip.y) };
        moveWidgetTo(anchor);
      } else if (msg.phase === 'end') {
        dragGrip = null;
        // From where the bar is (kept on screen), to its place; the place is saved, as the anchor always was.
        const from = layout ? layout.anchor : placedAnchor();
        const to = Layout.snap({ anchor: from, area: workAreaFor(from), bar: parts.bar });
        anchor = { ...to.anchor, dock: to.dock };
        setSettings({ widget: { anchor } });
        dragPanel = null;
        if (!msg.still && parts.panel && layout && computeLayout().v !== layout.v) {
          sendWidget({ type: 'panel-fade', out: true });
          sideTimer = setTimeout(() => {
            sideTimer = null;
            moveWidgetTo(from);
            sendWidget({ type: 'panel-fade', out: false });
            settleWidget(from, false);
          }, SIDE_FADE_MS);
        } else {
          settleWidget(from, msg.still === true);
        }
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
  // The ⋮ list's Recent Calls, drawn in the list itself: the same actions as the menu bar.
  if (msg.type === 'recent-calls') return recentCallsMenuItems(menuState()).filter((i) => i.type !== 'separator').map((i) => ({ label: i.label, action: i.action || null, id: i.id || null, pageOffer: i.pageOffer, enabled: i.enabled !== false }));
  if (msg.type === 'recent-run' && (msg.action === 'review-meeting' || msg.action === 'all-calls' || msg.action === 'copy-page' || msg.action === 'unshare-page')) {
    menuAction('widget')[msg.action](null, { id: typeof msg.id === 'string' ? msg.id : null, pageOffer: msg.pageOffer });
    return { ok: true };
  }
  if (msg.type === 'saved-ask' && typeof msg.meeting === 'string' && P.isMeetingId(msg.meeting)) {
    // The Saved card's Ask: the picked assistant's card about that call, or Claude and ChatGPT to pick from.
    const call = appData.askTarget(DATA, msg.meeting);
    if (!call) return { ok: false, message: 'This call has no VideoDB session to ask about.' };
    askOrConnect(null, { call });
    return { ok: true };
  }
  if (msg.type === 'open-review' && typeof msg.meeting === 'string' && P.isMeetingId(msg.meeting)) {
    reviewCall(msg.meeting, { onDemand: false, from: 'saved_card' }); // the Saved card's Open: the coach only when it is on
    return { ok: true };
  }
  if (msg.type === Consent.COPY_ACTION) {
    ui('controls', 'copy_notice');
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
  // Retry a rejected jump list even when the tray itself is unchanged.
  if (taskbar) {
    try { taskbar.update(state.status); } catch (error) { report(error); }
  }
  const key = JSON.stringify(state);
  if (!force && key === trayKey) return;
  trayKey = key;
  // The icon alone, no timer beside it: the menu bar shows in screen shares and recordings.
  tray.setImage(trayImageFor(state.status));
  tray.setToolTip(`Call.md: ${menuHeader(state)}`);
  tray.setContextMenu(buildMenu(trayMenu(state), 'tray'));
  if (IS_MAC && app.dock) app.dock.setMenu(buildMenu(dockMenuItems(trayMenu(state)), 'dock'));
  setAppMenu(state);
}

/** The menu bar menu without its Quit: macOS puts its own Quit at the end of a Dock menu. */
function dockMenuItems(items) {
  const out = items.filter((it) => it.action !== 'quit');
  while (out.length && out[out.length - 1].type === 'separator') out.pop();
  return out;
}

/**
 * The Mac app menu (lib/menus.js appMenu): Call.md, File, Edit, View, Window and Help, each item one of the menus'
 * actions. Built again when what it shows changes (New Recording and Restart follow the recorder, Check for Updates
 * the updater), with the menu bar menu (refreshTray). Reload and the developer tools only in a run from the source.
 */
let appMenuKey = null;
function setAppMenu(state = recorder && auth ? menuState() : { status: 'idle' }) { // before the recorder: nothing to record yet
  if (!IS_MAC) return;
  const items = appMenu(state, { dev: !INSTALLED });
  const key = JSON.stringify(items);
  if (key === appMenuKey) return;
  appMenuKey = key;
  Menu.setApplicationMenu(buildMenu(items, 'app'));
}

/**
 * Export Diagnostics (Help ▸, Send feedback in the ⋮ list, and Settings, About): writes the zip (lib/diagnostics.js)
 * and shows it in Finder or Explorer. Nothing is sent anywhere. From Settings it asks where to save, on the Call.md
 * window (parent), which holds up that window only. From a menu or the ⋮ list it asks nothing: a save panel with no
 * window of its own is modal to the whole app and can open out of sight, and during a recording the controls would
 * stop taking clicks. The zip goes to Downloads under a name no file there has, and the controls say so.
 */
async function exportDiagnostics({ parent = null, from = 'other' } = {}) {
  const downloads = P.isTestRun() ? path.join(P.userHome(), 'Downloads') : app.getPath('downloads');
  const named = (id) => P.userPath(path.join(downloads, `Call.md Diagnostics ${id}.zip`));
  let reportId = Diagnostics.newReportId();
  let filePath = null;
  if (parent) {
    const choice = await dialog.showSaveDialog(parent, { title: 'Save Diagnostics', defaultPath: named(reportId), filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
    if (choice.canceled || !choice.filePath) return { ok: false, cancelled: true };
    filePath = choice.filePath;
  } else {
    while (fs.existsSync(named(reportId))) reportId = Diagnostics.newReportId();
  }
  // Logged first, so the report carries its own line.
  log('info', 'exporting diagnostics', { reportId, asked: Boolean(parent) });
  try {
    const files = Diagnostics.collectReport(reportId, { facts: diagnosticFacts(), callIds: P.listMeetingIds(DATA), logDir: L.logs, extraLogs: [path.join(L.logs, 'boot.log'), path.join(L.logs, 'install.log'), path.join(L.logs, 'install.log.1')] });
    const data = Diagnostics.zip(files);
    if (filePath) fs.writeFileSync(P.userPath(filePath), data, { mode: 0o600 });
    else {
      filePath = named(reportId);
      fs.mkdirSync(P.userPath(downloads), { recursive: true });
      fs.writeFileSync(P.userPath(filePath), data, { mode: 0o600, flag: 'wx' }); // never over another file
    }
    log('info', 'diagnostics saved', { reportId, bytes: data.length });
    track('callmd_diagnostics_exported', { from });
    shell.showItemInFolder(filePath);
    if (!parent) flash({ kind: 'hint', tag: 'Diagnostics', text: `Saved in Downloads as ${path.basename(filePath)}.`, ms: 8000 });
    return { ok: true, reportId };
  } catch (error) {
    report(error);
    const message = parent ? 'Could not save the diagnostics. Try another folder.' : 'Could not save the diagnostics in Downloads.';
    flash({ kind: 'hint', tag: 'Diagnostics', text: message, ms: 8000 });
    return { ok: false, message };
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

async function copyCallPage(id, pageOffer) {
  if (!P.isMeetingId(id)) return;
  try {
    const result = await recorder.copyCallPage(id, pageOffer);
    if (result.status === 'conflict') return; // The queue reports it once.
    if (!result.ok) return flash({ kind: 'hint', text: result.message, ms: 7000 });
    if (!recorder.pages.commitCopy(id, result, url => clipboard.writeText(url))) {
      return flash({ kind: 'hint', text: 'Could not copy the link. Try again later.' });
    }
    flash({ kind: 'hint', text: result.page.restored ? 'Page link copied. The page is back up.' : 'Page link copied' });
  } catch {
    flash({ kind: 'hint', text: 'Could not copy the link. Try again later.' });
  }
}

function confirmTakeDown(id) {
  if (!P.isMeetingId(id)) return;
  flash({ kind: 'hint', meeting: id, tag: "Take down this call's page?", text: "Its link stops working, for you too.",
    actions: [{ id: 'take-down', label: 'Take down', quiet: true }], ms: 15000 });
}

async function unshareCallPage(id) {
  try {
    const result = await recorder.unsharePage({ meeting: id });
    flash({ kind: 'hint', text: result.message, ms: result.ok ? 7000 : 10000 });
  } catch {
    flash({ kind: 'hint', text: 'Could not take down the page. Try again later.' });
  }
}

/** A call's review page (the last finished one for null), made again if it has to be. */
let callOpened = { id: null, at: 0 }; // the last call opened from a card or a menu: the window's own open of it is not counted again
function reviewCall(id, { onDemand = true, from = 'other' } = {}) {
  callOpened = { id, at: Date.now() };
  track('callmd_call_opened', { from });
  recorder
    .review(id, { open: true, onDemand })
    .then((r) => {
      if (!r.ok) flash({ kind: 'hint', tag: 'Review', text: r.message, ms: 7000 });
    })
    .catch(report);
}

// The URL is constructed from the selected console and a validated page id.
// OS errors can contain the full link. Keep them out of diagnostics.
function openCall(url, { background = false } = {}) {
  if (QA_NO_BROWSER) return;
  shell.openExternal(url, { activate: !background }).catch(() => {
    flash({ kind: 'hint', text: 'Could not open the page. Try again later.' });
  });
}

// ------------------------------------------------------------ sign-in

/**
 * Browser sign-in from a click (the button, the menu, Settings, the CLI).
 * A click while one is waiting opens the same page again.
 */
function startSignIn({ from = 'other' } = {}) {
  const already = Boolean(auth.pending);
  const startedAt = Date.now();
  if (!already) track('callmd_flow_started', { flow_name: 'sign_in', from });
  const pending = auth.signIn({ reopen: true });
  askSignIn({ recording: recorder.status === 'signin' });
  refreshTray(true);
  settingsChanged();
  if (already) return pending;
  pending.then(
    (identity) => {
      setPill('signin', null);
      signedInEvents('oauth', startedAt);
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
      track('callmd_flow_failed', { flow_name: 'sign_in', outcome: 'failure', error_code: signInErrorCode(error) });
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

/** Signed in: the events say so, and from now on carry the VideoDB user ID (never the email). */
function signedInEventsNow(method, startedAt) {
  recorder?.signedIn();
  const first = !analytics.remember().signed_in_before;
  analytics.identify(auth.status().userId || null);
  track('callmd_flow_completed', { flow_name: 'sign_in', outcome: 'success', auth_method: method, ...(startedAt ? { seconds: (Date.now() - startedAt) / 1000 } : {}) });
  track('callmd_user_logged_in', { auth_method: method, first });
  if (first) analytics.remember({ signed_in_before: true });
  setUserProperties();
}

/** Why a sign-in did not finish, as a code: never its message. */
function signInErrorCode(error) {
  const code = String((error && error.code) || '');
  if (code === 'cancelled') return 'cancelled';
  if (/expired/i.test(code)) return 'expired';
  if (/timeout|timed_out/i.test(code)) return 'timeout';
  if (/ENOTFOUND|ECONN|EAI_AGAIN|ETIMEDOUT|network/i.test(code)) return 'network';
  if (/denied|refused|invalid|unauthor/i.test(code)) return 'refused';
  return 'other';
}

/**
 * Cancel on the sign-in question or in the menu. A recording start that was
 * waiting for this sign-in is called off too. Afterwards setup offers to
 * sign in again.
 */
function cancelSignIn() {
  dropWaitingStart(); // else it would open the page again, or record after another sign-in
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
    signedInEvents('key', null);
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
  askGeneration++;
  dropHeldCall(); // else it could open the sign-in page half a minute after signing out
  connectCard = null; // the connect card needs the account
  setPill('connect', null);
  track('callmd_user_logged_out');
  analytics.identify(null);
  setPill('credits', null);
  lastAccount = null;
  const result = auth.signOut();
  recorder.forgetCredits(false);
  recorder.coolStart();
  recorder.publish();
  refreshTray(true);
  settingsChanged();
  // Signed out: the controls show how to sign in again at once (setup's Connect card), not only after a restart.
  setup.step = 0;
  setup.error = null;
  showControls();
  showSetup();
  return result;
}

// --------------------------------------------------------- app window

// ------------------------------------------------ Answer in Call.md (preview)

// The agents on this computer (lib/local-agents.js): what each says of itself, asked in the background at most every
// 5 minutes (at once when Settings › Assistants shows), never during a recording. Codex: `codex login status` and
// `codex --version`; Claude Code: `claude auth status` and `claude --version` (lib/claude-direct.js check).
const LOCAL_EVERY_MS = 5 * 60 * 1000;
const localChecks = { codex: { signedIn: null, version: null, at: 0, file: null, running: false }, claude: { signedIn: null, version: null, at: 0, file: null, running: false } };
const signedOutByRun = { codex: false, claude: false }; // a run found it signed out: kept until a run answers or its sign-in changes
// The agents with a card (Claude Code when it's used for anything), and those that answer (Claude Code only with
// CLAUDE_ANSWERS); Claude Code first, the recommended assistant.
const localIds = () => (claudeDirect.claudeHere() ? ['claude', 'codex'] : ['codex']);
const answerIds = () => (claudeDirect.claudeFlags().answers ? ['claude', 'codex'] : ['codex']);
function localFile(id) {
  return id === 'claude' ? claudeDirect.agentFor().file || null : meetingsJob.findProgram('codex');
}
// A recording can start while the agent's home folder is being checked.
const canCheckLocal = () => !(recorder && (recorder.m || recorder.startPromise));
function checkLocal(id, { now = false } = {}) {
  const c = localChecks[id];
  const file = localFile(id);
  if (!file) return;
  if (c.running) return c.pending;
  if (!now && c.file === file && Date.now() - c.at < LOCAL_EVERY_MS) return;
  if (!canCheckLocal()) return;
  c.running = true;
  // The home lookup and both commands share 16 seconds.
  const limit = 16_000;
  const deadline = performance.now() + limit;
  const allowed = () => performance.now() < deadline && canCheckLocal();
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(resolve, limit, null); });
  const ask = (cwd, args) => new Promise((resolve) => {
    try {
      execFile(file, args, { cwd, timeout: 15_000, windowsHide: true }, (error, stdout, stderr) => resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    } catch (error) {
      resolve({ error, stdout: '', stderr: '' });
    }
  });
  const told = id === 'claude'
    ? claudeDirect.check(file, { allowed })
    : checkFolder().then(async (cwd) => {
      if (!cwd || !allowed()) return { signedIn: null, version: null };
      const [l, v] = await Promise.all([ask(cwd, ['login', 'status']), ask(cwd, ['--version'])]);
      return { signedIn: answerHere.loginFromStatus(l.error, l.stdout, l.stderr), version: v.error ? null : localAgents.parseVersion(v.stdout) };
    });
  c.pending = Promise.race([told, expired]).catch(() => null).then((result) => {
    clearTimeout(timer);
    if (!result || performance.now() >= deadline) {
      Object.assign(c, { version: null, at: Date.now(), file, running: false });
      return;
    }
    const { signedIn, version, account = null } = result;
    const was = { signedIn: c.signedIn, version: c.version, account: c.account };
    Object.assign(c, { signedIn, version, account, at: Date.now(), file, running: false });
    // Signed in by the agent's word only when that changed: a key that is configured but refused stays signed out
    // until a run answers or the sign-in changes.
    if (signedIn === 'in' && was.signedIn !== 'in') signedOutByRun[id] = false;
    if (signedIn !== was.signedIn || version !== was.version || account !== was.account) settingsChanged();
  });
  return c.pending;
}
/** An agent's card for Settings › Assistants › On this computer: { state, text, fix, fixText } (lib/local-agents.js). */
function localCard(id, { answers = false } = {}) {
  const c = localChecks[id];
  const found = Boolean(localFile(id));
  if (found) checkLocal(id);
  return localAgents.status({ agent: id, found, signedIn: signedOutByRun[id] ? 'out' : c.signedIn, version: c.version, answers });
}

// Whether VideoDB is set up for ChatGPT, from Codex's app-server (lib/codex-connectors.js): asked when Assistants or
// the Connect page shows, at most every 5 minutes, never during a recording; never "connected", only set up.
let chatgptCheck = { account: false, codex: false, checkedAt: null, running: false };
function checkChatGPT({ now = false } = {}) {
  const file = localFile('codex');
  if (!file) return;
  if (chatgptCheck.running) return chatgptCheck.pending;
  if (!now && chatgptCheck.checkedAt && Date.now() - Date.parse(chatgptCheck.checkedAt) < LOCAL_EVERY_MS) return;
  if (!canCheckLocal()) return;
  chatgptCheck = { ...chatgptCheck, running: true };
  chatgptCheck.pending = codexConnectors.check(file, { kill: meetingsJob.killTree, allowed: canCheckLocal }).then((r) => {
    const next = r ? { account: r.account, codex: r.codex, calendar: r.calendar, email: r.email || null, checkedAt: new Date().toISOString(), running: false } : { ...chatgptCheck, running: false };
    const changed = next.account !== chatgptCheck.account || next.codex !== chatgptCheck.codex || next.calendar !== chatgptCheck.calendar || next.email !== chatgptCheck.email;
    chatgptCheck = next;
    if (changed) {
      settingsChanged();
      if (appWindow) appWindow.refresh();
    }
  });
  return chatgptCheck.pending;
}
// Whether VideoDB is set up in the person's Claude, from Claude Code's own `claude mcp list` (lib/claude-connectors.js,
// CLAUDE_MCP_CHECK): asked when Assistants or the Connect page shows, at most every 5 minutes, never during a
// recording; never "connected", only set up (with Claude Code's own health for it).
let claudeMcpCheck = { account: false, code: false, accountHealth: null, codeHealth: null, calendar: null, checkedAt: null, running: false };
function checkClaudeMcp({ now = false } = {}) {
  const flags = claudeDirect.claudeFlags();
  if (!flags.mcpCheck && !flags.meetings) return; // VideoDB's connector, and the calendar the meetings job reads
  const file = localFile('claude');
  if (!file) return;
  if (claudeMcpCheck.running) return claudeMcpCheck.pending;
  if (!now && claudeMcpCheck.checkedAt && Date.now() - Date.parse(claudeMcpCheck.checkedAt) < LOCAL_EVERY_MS) return;
  if (!canCheckLocal()) return;
  claudeMcpCheck = { ...claudeMcpCheck, running: true };
  claudeMcpCheck.pending = claudeConnectors.check(file, { allowed: canCheckLocal }).then((r) => {
    const next = r ? { ...r, checkedAt: new Date().toISOString(), running: false } : { ...claudeMcpCheck, running: false };
    const changed = ['account', 'code', 'accountHealth', 'codeHealth', 'calendar'].some((k) => next[k] !== claudeMcpCheck[k]);
    claudeMcpCheck = next;
    if (changed) {
      settingsChanged();
      if (appWindow) appWindow.refresh();
    }
  });
  return claudeMcpCheck.pending;
}
/** Claude Code's card with what it's used for: when ready, its line names them (lib/local-agents.js readyLine). */
function withUses(card, uses) {
  return { ...card, uses, ...(card.state === 'ready' ? { text: localAgents.readyLine(uses) } : {}) };
}
/**
 * Settings' and the app window's assistants: { chatgpt: { found, account, codex, checkedAt }, codex, claude,
 * claudeMcp }. claude: its card with what it's used for (uses), or null when it isn't used; claudeMcp: { found:
 * 'account' | 'code' | null, account, code, accountHealth, codeHealth, checkedAt }, or null without CLAUDE_MCP_CHECK.
 */
/**
 * Inside Call.md's three features and their engines (lib/features.js), from what is known now: each agent's card, its
 * consent, its calendar (Claude Code's `claude mcp list`, Codex's app-server; or the meetings job's last run) and the
 * meetings job's last run. It reads what the checks found and starts none of the account checks itself: those run
 * when Settings or Connect shows (ask-recheck, engines-check), as before. Building app state must never ask this
 * computer's Codex or Claude Code about the person's accounts, which would change what Ask opens.
 */
/**
 * Upcoming meetings' verification, after it is turned on, its engine chosen, set up again or checked again: the engine
 * reads verifying while its sign-in, its account and its calendar are checked (no model call) and, with meetings on,
 * its first run is made; then it settles. One at a time; never during a recording (the run waits for its next turn).
 */
let meetingsVerifying = null; // the agent being verified, or null
let meetingsVerification = null;
let meetingsNextVerification = 0;
let meetingsSetup = null;
function cancelMeetingsSetup() {
  if (meetingsSetup?.stop) meetingsSetup.stop.abort('setup closed');
  const had = Boolean(meetingsSetup);
  meetingsSetup = null;
  if (had) armMeetingsTimer(); // a Check now queued meanwhile goes now
}

const meetingsAccount = (agent) => (agent === 'claude' ? localChecks.claude.account : chatgptCheck.email) || null;
function verifyMeetings(agent = meetingsAgent(), setup = null, fetch = true, trigger = null) {
  if (meetingsVerifying) return Promise.resolve(false);
  if (!localFile(agent)) return Promise.resolve(setup && fetch ? 'engine-not-ready' : false);
  meetingsVerifying = agent;
  if (!setup) meetingsNextVerification = Date.now() + meetingsJob.EVERY_MS;
  settingsChanged();
  const checks = [checkLocal(agent, { now: true }), agent === 'claude' ? checkClaudeMcp({ now: true }) : checkChatGPT({ now: true })];
  meetingsVerification = Promise.allSettled(checks)
    .then(() => {
      const s = getSettings();
      const recording = Boolean(recorder && (recorder.m || recorder.startPromise));
      if (!fetch) return null;
      if (setup) {
        if (meetingsSetup !== setup) return null;
        if (recording || !meetingsReady(agent)) return recording ? 'recording' : 'engine-not-ready';
        if (setup.account === meetingsAccount(agent)) return runMeetingsJob(agent, setup);
        return null;
      }
      const job = s.meetings_job;
      if (recording || meetingsSetup || !job?.on || job.needsSetup || !meetingsConsented(agent, s) || meetingsAgent(s) !== agent) return null;
      const account = meetingsAccount(agent);
      if (job.account && account && job.account !== account) {
        trySettings({ meetings_job: { ...job, needsSetup: true } });
        return null;
      }
      if ((!job.account || account === job.account) && meetingsReady(agent)) return runMeetingsJob(agent, null, trigger);
      return null;
    })
    .catch(() => null)
    .then((result) => {
      meetingsVerifying = null;
      meetingsVerification = null;
      settingsChanged();
      if (appWindow) appWindow.refresh();
      armMeetingsTimer(); // settled: what waited for it (a queued Check now, a due read) is looked at
      return result;
    });
  return meetingsVerification;
}

async function checkMeetingsSetup(agent, { fetch = false } = {}) {
  const prior = meetingsSetup;
  cancelMeetingsSetup();
  // Confirmed Continue authorizes this read. Save the consent and account only on success.
  const setup = { agent, account: prior?.account ?? null, consented: fetch };
  meetingsSetup = setup;
  await meetingsVerification;
  await meetingsJobRun;
  if (meetingsSetup !== setup) return settingsData();
  const outcome = await verifyMeetings(agent, setup, fetch);
  if (meetingsSetup !== setup) return settingsData();
  if (!fetch) {
    setup.account = meetingsAccount(agent);
    setup.checked = localChecks[agent].signedIn === 'in' && meetingsReady(agent);
    return { ...settingsData(), accountChecked: setup.checked };
  }
  if (outcome === 'recording' || outcome === 'engine-not-ready') {
    const data = settingsData();
    data.features.meetings.run = null;
    return { ...data, meetingsFetchDeferred: outcome };
  }
  if (setup.account !== meetingsAccount(agent)) {
    setup.consented = false;
    return { ...settingsData(), accountChanged: true };
  }
  if (setup.status?.ok && setup.status.calendar) {
    const s = getSettings();
    const consent = agent === 'claude' ? { meetings_consent: { ...s.meetings_consent, claude: new Date().toISOString() } } : {};
    const status = setup.status;
    const patch = { ...consent, meetings_job: { on: true, assistant: agent, configured: true, account: setup.account, needsSetup: false }, meetings_job_status: status };
    if (trySettings(patch)) {
      try {
        saveMeetings(setup.events, agent, { readFrom: setup.readFrom });
      } catch {
        // Keep the existing calendar and restore the settings if upcoming.json could not be written.
        setSettings({ meetings_job: { configured: null, account: null, needsSetup: false, ...s.meetings_job }, meetings_job_status: s.meetings_job_status, meetings_consent: s.meetings_consent });
        return { ...settingsData(), refused: true, refusedReason: "Call.md couldn't save that. Try again." };
      }
      meetingsSetup = null;
      noteMeetingsOutcome(status, 'setup'); // counts once it succeeds: that agent's holds clear, no other's
      armMeetingsTimer();
      tipDone('meetings');
      if (!s.meetings_job?.on) log('info', 'meetings from the assistant: on', { via: agent });
      return settingsData();
    }
    return { ...settingsData(), refused: true, refusedReason: "Call.md couldn't save that. Try again." };
  }
  const data = settingsData();
  data.features.meetings.run = features.lastRun(setup.status);
  // A reset time is for this attempt only. Keep it out of logs and saved settings.
  if (setup.resetTime && data.features.meetings.run?.reason === 'limit') data.features.meetings.run.resetTime = setup.resetTime;
  return data;
}

/** Runs ask(folder) with an empty folder of its own as the working folder, removed after. { ok, … } or { ok: false, reason }. */
function inEmptyFolder(ask) {
  let folder;
  try {
    folder = fs.mkdtempSync(P.userPath(path.join(P.workFolder(DATA), 'callmd-ask-')));
  } catch {
    return Promise.resolve({ ok: false, reason: 'failed' });
  }
  return ask(folder)
    .catch(() => ({ ok: false, reason: 'failed' }))
    .finally(() => {
      try {
        fs.rmSync(P.userPath(folder), { recursive: true, force: true });
      } catch {
        // a leftover empty folder: removed at a later launch (sweepMeetingsFolders)
      }
    });
}
/** One request to the person's Codex, through ACP (lib/acp.js ask, whose options these are, without folder). */
const askCodexApart = (options) => inEmptyFolder((folder) => acp.ask({ ...options, fork: acp.utilityFork(utilityProcess), folder, recording: () => Boolean(recorder && recorder.m) }));
/**
 * A summary from the person's Codex, read only: the prompt carries the transcript, so Codex gets no command tool
 * (noCommands). Busy with an answer, during a recording, or not installed, VideoDB writes it instead.
 */
function codexSummaryText(prompt, log) {
  return askCodexApart({ agent: acp.adapterFor('codex', { noCommands: true }), prompt, log, limitMs: 5 * 60 * 1000 });
}
/** A question about one call: Codex reads that call's folder (dir) by its real path. options: signal, onText, onReset, log. */
function askCodexAboutCall(dir, question, options) {
  let call;
  try {
    call = fs.realpathSync(dir);
  } catch {
    return Promise.resolve({ ok: false, reason: 'failed' });
  }
  return askCodexApart({ ...options, agent: acp.adapterFor('codex', { reads: call }), prompt: answerHere.prompt(question, call) });
}
/** The same for Claude Code. */
function askClaudeAboutCall(dir, question, options) {
  let call;
  try {
    call = fs.realpathSync(dir);
  } catch {
    return Promise.resolve({ ok: false, reason: 'failed' });
  }
  return inEmptyFolder(async (folder) => {
    const { agent, version } = options;
    const c = localChecks.claude;
    if (options.signal?.aborted) return { ok: false, reason: 'cancelled' };
    if (agent.file !== localFile('claude') || c.running || c.file !== agent.file || c.version !== version) return { ok: false, reason: 'failed' };
    return claudeDirect.ask({ ...options, folder, reads: call, prompt: answerHere.prompt(question, call), kill: meetingsJob.killTree });
  });
}

function featuresState(s = getSettings(), { forSettings = false } = {}) {
  const consent = answerConsent(s);
  const job = s.meetings_job_status || null;
  const ranCalendar = (agent) => (job && job.ok && job.via === agent && typeof job.calendar === 'boolean' ? job.calendar : null);
  const listed = { codex: chatgptCheck.checkedAt ? chatgptCheck.calendar ?? null : null, claude: claudeMcpCheck.checkedAt ? Boolean(claudeMcpCheck.calendar) : null };
  const calendarOf = (agent) => (listed[agent] === false ? false : ranCalendar(agent) ?? listed[agent]);
  const agent = (id) => {
    const found = Boolean(localFile(id));
    const c = localChecks[id];
    return { card: found ? localCard(id) : { state: 'not-found' }, chatCard: found ? localCard(id, { answers: true }) : null, checking: found && c.running && c.signedIn === null, consented: Boolean(consent[id]), account: meetingsAccount(id) };
  };
  const selected = meetingsAgent(s);
  const calendarDoc = forSettings && !meetingsSetup && !s.meetings_job?.needsSetup && job?.ok && job.calendar === true && job.via === selected ? store.readJson(L.upcoming) : null;
  const events = calendarDoc?.source === selected ? S.normalizeUpcoming(calendarDoc) : undefined;
  const meetingsLast = job && job.via ? { [features.engineId(job.via)]: { ok: job.ok !== false, at: job.at || null, reason: job.reason || null } } : {};
  const built = features.build({
    settings: s,
    agents: { codex: agent('codex'), 'claude-code': agent('claude') },
    calendar: { codex: calendarOf('codex'), 'claude-code': calendarOf('claude') },
    last: { meetings: meetingsLast },
    meetingsAgent: selected,
    flags: claudeDirect.claudeFlags(),
    verifying: meetingsVerifying ? features.engineId(meetingsVerifying) : null,
    run: features.lastRun(s.meetings_job_status, { listed: listed[s.meetings_job_status?.via] ?? null, running: Boolean(meetingsJobRun && !meetingsSetup), sync: { ...meetingsSync.hold(meetingsSyncState(s), selected), resetTime: meetingsResetTime[selected] || null }, trigger: meetingsRunTrigger, plannedAt: meetingsSync.nextRun(meetingsInputs(s)).nextAt, on: s.meetings_job?.on === true && !s.meetings_job.needsSetup, since: meetingsJobSince, everyMs: meetingsJob.EVERY_MS, firstMs: meetingsJob.FIRST_MS, selected: features.engineId(selected), events, now: events ? Date.now() : undefined }),
    urls: {
      update: { codex: localAgents.fixUrl('update', 'codex'), 'claude-code': localAgents.fixUrl('update', 'claude') },
      calendar: { codex: meetingsJob.CALENDAR_PAGES.codex, 'claude-code': meetingsJob.CALENDAR_PAGES.claude },
    },
  });
  // The meetings ahead, for the Calls window's Coming up: through upcomingMeetings (another engine's or a paused
  // calendar never shows), the app window's state only, never the floating controls or a card. Titles and names are data.
  if (!forSettings) {
    const self = selfNames(s);
    built.meetings.upcoming = upcomingMeetings(s).map(({ id, title, start, end, link, attendees }) =>
      ({ id, title, start, end, link: link || null, ...invitees(attendees, self) }));
  }
  return built;
}

function assistantsState() {
  const { account, codex, checkedAt } = chatgptCheck;
  const flags = claudeDirect.claudeFlags();
  const uses = [flags.meetings && 'meetings', flags.mcpCheck && 'mcp-check', flags.answers && 'answers'].filter(Boolean);
  const m = claudeMcpCheck;
  return {
    // In the ChatGPT account (Codex's app-server), else in Codex's own config (its app-server's list, or the config
    // file read at once: chatgptFound, which answers before the app-server has).
    chatgpt: { found: chatgptFoundNow(), account, codex: codex || chatgptFound() === 'codex', checkedAt },
    codex: localCard('codex'),
    claude: uses.length ? withUses(localCard('claude'), uses) : null,
    claudeMcp: flags.mcpCheck ? { found: m.account ? 'account' : m.code ? 'code' : null, account: m.account, code: m.code, accountHealth: m.accountHealth, codeHealth: m.codeHealth, checkedAt: m.checkedAt } : null,
  };
}

/** Each agent's consent to Answers in Call.md: { codex: date, claude: date } (2.0.10's single date was Codex's). */
function answerConsent(s = getSettings()) {
  const c = s.answer_here_consent;
  if (typeof c === 'string') return { codex: c };
  return c && typeof c === 'object' ? c : {};
}

const answersAgreed = (agent) => answerHere.agreed(agent, answerConsent(), claudeDirect.ownConnection);
/** What the person is asked to agree to, and then saves: with the line on their own Claude Code settings only if it showed. */
const consentShown = {};
function askConsent(agent) {
  consentShown[agent] = agent === 'claude' && claudeDirect.ownConnection() !== false;
  return answerHere.consentText(agent, { ownSettings: consentShown[agent] });
}
function saveConsent(agent) {
  const at = new Date().toISOString();
  return trySettings({ answer_here_consent: { ...answerConsent(), [agent]: at, ...(agent === 'claude' && consentShown.claude ? { claude_settings: at } : {}) } });
}

/**
 * Whether Answers in Call.md is on and can run, and with which agent: { on, ready, agent, agents, reason, note,
 * hidden } (Settings and the call page). One choice for answers and meetings (local_agent, #local-agent): the chosen
 * agent when it is ready, else the first ready (Claude Code, then Codex).
 */
function answerHereState(s = getSettings()) {
  const rows = answerIds().map((id) => {
    const card = localCard(id);
    const r = id === 'codex' ? answerHere.readiness(acp.adapterFor('codex'), 'codex') : answerHere.readiness(claudeDirect.agentFor(), 'claude');
    const signedOut = r.ready && card.state === 'signed-out';
    const stale = r.ready && card.state === 'needs-update';
    const ready = r.ready && !signedOut && !stale;
    const note = signedOut ? answerHere.signedOutNote(id) : stale ? `Update ${answerHere.AGENT_WORDS[id].program} to use this.` : r.note;
    // Only too old to answer (local-agents.js answersVersion): still offered, and a question says what to do.
    const old = ready && localAgents.answersNeedUpdate(id, localChecks[id].version);
    return { id, name: answerHere.AGENT_WORDS[id].name, ready, old, found: card.state !== 'not-found', reason: signedOut ? 'signed out' : stale ? 'needs update' : r.reason, note };
  });
  const chosen = answerIds().length > 1 ? s.answer_here_agent || s.local_agent : null;
  const asked = rows.find((r) => r.id === chosen);
  const pick = (asked && asked.ready ? asked : rows.find((r) => r.ready && !r.old) || rows.find((r) => r.ready)) || asked || rows[0];
  const onlySpaced = pick.id === 'codex' && (pick.reason === 'path has a space' || pick.reason === 'checking') && !rows.some((r) => r.ready);
  // With both offered and neither ready, the reason names both (#local-lede leads the section).
  const both = rows.length > 1 && !rows.some((r) => r.ready);
  const note = both ? (rows.some((r) => r.found) ? 'Needs Claude Code or Codex ready' : 'Needs Claude Code or Codex') : pick.note;
  return { on: s.answer_here === true && pick.ready, ready: pick.ready, agent: pick.id, agents: rows.map(({ id, name, ready }) => ({ id, name, ready })), reason: pick.ready ? null : pick.reason, note, hidden: onlySpaced };
}
/** Turns the meetings job on or off with an assistant (meetingsJob.assistants() row); the first run a minute later. */
function setMeetingsJob(want, a) {
  const on = want && a.found && a.allowed;
  const job = getSettings().meetings_job || {};
  if (!trySettings({ meetings_job: { ...features.withMeetingsAssistant(job, a.id), on }, ...(on && !job.configured && claudeDirect.claudeHere() ? { local_agent: a.id } : {}) })) return;
  if (on) {
    meetingsJobSince = Date.now(); // the first run a minute after turning it on, as Settings says
    writeSync(meetingsSync.unblock(meetingsSyncState(), Date.now(), a.id)); // its stops lift, not its usage limit
    armMeetingsTimer(meetingsSync.SYNC.FIRST_MS + 1000);
    tipDone('meetings');
  }
  log('info', on ? 'meetings from the assistant: on' : 'meetings from the assistant: off', { via: a.id });
}
/** VideoDB's page in Claude's directory (SERVERS.claude, release.js), in the browser; false where the set has none. */
function openClaudeConnector() {
  return SERVERS.claude ? openWeb(SERVERS.claude) : Promise.resolve(false);
}
/** Whether the person agreed to an agent keeping their meetings (only Claude Code asks: meetings_consent). */
function meetingsConsented(id, s = getSettings()) {
  return id !== 'claude' || Boolean((s.meetings_consent || {}).claude);
}
/**
 * The agent that keeps the meetings (meetingsJob.pickAgent): Settings' choice (local_agent), else the agent of the
 * assistant chosen at Welcome (assistants.default), else meetingsJob.DEFAULT_AGENT. Able: the meetings job can use
 * it (found, allowed) and its card is ready; while Claude Code isn't allowed for meetings, that is Codex.
 */
function meetingsAgent(s = getSettings()) {
  // A choice the person made stays theirs while that engine is on this computer, ready or not: a signed-out or
  // outdated engine shows its Sign in or Update, and its job waits (meetingsJobTick) until it is ready again.
  if (s.meetings_job?.configured) return s.meetings_job.assistant;
  if (s.local_agent && meetingsChoosableIds().includes(s.local_agent)) return s.local_agent;
  return meetingsJob.pickAgent({ able: meetingsAbleIds(), chosen: s.local_agent, welcome: (s.assistants || {}).default, current: (s.meetings_job || {}).assistant });
}
/**
 * The agents the person can choose for meetings: on this computer and allowed, whatever their sign-in or version
 * (choosing one that is signed out leads to its Sign in). Running the job needs it ready (meetingsAbleIds).
 */
function meetingsChoosableIds() {
  const list = meetingsJob.assistants();
  return localIds().filter((id) => list.some((a) => a.id === id && a.found && a.allowed) && localCard(id).state !== 'not-found');
}
/** Whether this agent can run the meetings job now: chosen or not, it is signed in and new enough. */
const meetingsReady = (agent) => meetingsAbleIds().includes(agent);
/** The agents that can keep the meetings, Claude Code first. */
function meetingsAbleIds() {
  const list = meetingsJob.assistants();
  return localIds().filter((id) => list.some((a) => a.id === id && a.found && a.allowed) && localCard(id).state === 'ready');
}

// The strip above a free account's summary on the call's page (lib/upgrade.js).
const upgrade = createUpgrade({
  settings: getSettings,
  save: (upgrade_prompt) => setSettings({ upgrade_prompt }),
  user: () => { const s = auth ? auth.status() : {}; return s.signedIn ? s.userId || '' : null; },
  readPlan: () => recorder.readPlan(),
  track,
});

/** Use the check in progress for this answer. Otherwise refresh a missing, changed or old version. */
async function checkedClaude(signal) {
  const c = localChecks.claude;
  let pending = c.running ? c.pending : null;
  if (!pending && (!c.version || c.file !== localFile('claude') || localAgents.answersNeedUpdate('claude', c.version))) {
    pending = checkLocal('claude', { now: true });
  }
  if (pending && !signal.aborted) {
    // The check is shared with Settings. Stop only ends this question's wait.
    let stop;
    const stopped = new Promise((resolve) => { stop = () => resolve(); });
    signal.addEventListener('abort', stop, { once: true });
    try {
      await Promise.race([pending, stopped]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  if (signal.aborted || c.running) return null;
  const agent = claudeDirect.agentFor();
  return agent.file && agent.file === c.file ? { agent, version: c.version } : null;
}

/**
 * One question about one call, answered by the person's Codex or Claude Code from that call's folder, read only. The
 * answer streams to the page as { type: 'ask-here', token, phase: 'start' | 'text' | 'reset' | 'end', text?, meta?, state? }
 * ('reset': what streamed was the agent's progress, not the answer).
 * Never during a recording, one at a time; nothing of the question or the answer is logged.
 */
let askHereRun = null;
let askHereDone = Promise.resolve();

function askHere(msg) {
  const state = answerHereState();
  if (!state.on) return { ok: false, message: 'Answer in Call.md is off.' };
  // The page names the agent it shows. If Settings changed before the page heard, nothing goes to either agent: the page refreshes.
  if (typeof msg.agent === 'string' && msg.agent !== state.agent) return { ok: false, mismatch: true };
  const dir = typeof msg.id === 'string' ? appData.callDir(DATA, msg.id) : null;
  // One clean line, at most 2,000 characters; nothing readable is no question.
  const question = answerHere.cleanQuestion(msg.question);
  if (!dir) return { ok: false };
  if (!question) return { ok: false, message: 'Type a question first.' };
  const agentId = state.agent;
  // Nothing goes to an agent's company before the person agreed, once per agent (#ask-here-consent, answersAgreed).
  if (!answersAgreed(agentId)) return { ok: false, needsConsent: true, agent: agentId, text: askConsent(agentId) };
  if (askHereRun) askHereRun.abort(); // a new question replaces the answer
  const run = new AbortController();
  askHereRun = run;
  const token = `${Date.now()}`;
  const post = (m) => appWindow && appWindow.post({ type: 'ask-here', token, id: msg.id, agent: agentId, ...m });
  post({ phase: 'start', question });
  const common = { signal: run.signal, recording: () => Boolean(recorder && recorder.m), onText: (text) => post({ phase: 'text', text }), onReset: () => post({ phase: 'reset' }), log };
  const askClaude = async () => {
    const checked = await checkedClaude(run.signal);
    if (run.signal.aborted) return { ok: false, reason: 'cancelled' };
    if (!checked) return { ok: false, reason: 'failed' };
    return askClaudeAboutCall(dir, question, { ...common, ...checked });
  };
  const go = () => (agentId === 'claude' ? askClaude() : askCodexAboutCall(dir, question, common))
    .then((result) => {
      // Stopped because a recording started: said as such.
      const r = run.signal.reason === 'recording' ? { ok: false, reason: 'recording' } : result;
      if (askHereRun === run) askHereRun = null;
      const out = r.reason === 'signed out';
      if (out !== signedOutByRun[agentId] && (out || r.ok)) {
        signedOutByRun[agentId] = out;
        settingsChanged();
      }
      const end = answerHere.ending(r, agentId);
      const state = r.ok ? 'done' : r.reason === 'cancelled' || r.reason === 'recording' ? 'stopped' : 'failed';
      // A failed answer offers Ask Claude/ChatGPT instead (features.chat.fallback 'ask'); a stopped one doesn't.
      post({ phase: 'end', meta: end.text, fix: end.fix, state, ...(state === 'failed' ? { fallback: 'ask' } : {}) });
    });
  // A question that replaces another waits for that one to end (one session at a time).
  askHereDone = askHereDone.then(() => (run.signal.aborted ? post({ phase: 'end', meta: 'Stopped', state: 'stopped' }) : go())).catch(() => {});
  return { ok: true, token, agent: agentId };
}

/**
 * First use (lib/education.js): the Get started checklist in the window's sidebar and the one pointer it shows at a
 * time. The pointer is kept here, not in settings, so a recording can close it at once from anywhere.
 */
let educationPointer = null; // the step whose pointer shows, or null
let educationSeeItEpoch = 0; // bumped whenever a recording starts, cancelling in-flight See it lookups
let educationSeeItActive = false; // true once What's new or a See it pulse/note may be showing
function educationContext() {
  const s = getSettings();
  const status = recorder ? recorder.status : 'idle';
  return { on: s.show_tips !== false, dnd: dndActive(), recording: Boolean(typeof counting !== 'undefined' && counting) || status !== 'idle' || Boolean(recorder?.m?.live) || Boolean(recorder?.startPromise), setupOpen: setupShowing(), setUp: Boolean((s.setup || {}).done) };
}
let whatsNewCache = null;
function whatsNewBundle(version) {
  if (typeof version !== 'string' || !version) return { content: { version: '', items: [], notes: [] }, changelog: [] };
  if (!whatsNewCache) whatsNewCache = new Map();
  if (whatsNewCache.has(version)) return whatsNewCache.get(version);
  const content = Education.loadContent(version);
  let changelog = [];
  try {
    changelog = WhatsNewPage.parseChangelogSection(fs.readFileSync(path.join(PLUGIN.root, 'CHANGELOG.md'), 'utf8'), version);
  } catch {
    changelog = [];
  }
  const bundle = { content, changelog };
  whatsNewCache.set(version, bundle);
  return bundle;
}
function educationView() {
  const e = getSettings().education;
  if (!Education.checklistVisible(e)) return null;
  const state = Education.cleanEducation(e);
  const step = educationPointer && Education.STEPS.find((st) => st.id === educationPointer);
  return {
    steps: Education.STEPS.map((st) => ({ id: st.id, title: st.title, done: Boolean(state.steps[st.id]) })),
    // A pointer is asked for (a click on a step): only a recording hides it. Show tips, paused cards and setup on the
    // controls are for guidance that comes by itself.
    pointer: step && !educationContext().recording ? { step: step.id, ...Education.TARGETS[step.target], ...Education.POINTERS[step.id] } : null,
    sample: SampleCall.SAMPLE_ID,
  };
}
function whatsNewView(signedIn = Boolean(auth && auth.status().signedIn)) {
  const e = getSettings().education;
  const version = PLUGIN.version || pkg.version;
  const { content, changelog } = whatsNewBundle(version);
  const ctx = { platform: process.platform, signedIn: Boolean(signedIn) };
  return {
    version,
    dot: !whatsNewPageSeen.has(version) && Education.pageDot(e, version, content, ctx),
    items: Education.highlightsFor(content, ctx),
    notes: content.notes,
    changelog,
  };
}
/** Offers the checklist once, after setup, when nothing else is going on: it simply appears in the sidebar. */
function offerGetStarted() {
  const e = getSettings().education;
  if (!Education.offerChecklist(e, educationContext())) return;
  trySettings({ education: Education.mark(e, 'offered') });
  appWindow && appWindow.refresh();
}
function educationPoint(step) {
  if (typeof educationSeeItEpoch === 'number') educationSeeItEpoch++;
  if (step === '') { educationPointer = null; appWindow?.settingsPost({ type: 'unpoint' }); appWindow && appWindow.refresh(); return { ok: true }; }
  if (!Education.STEPS.some((st) => st.id === step) || educationContext().recording) return { ok: false };
  educationPointer = step;
  const target = Education.TARGETS[Education.STEPS.find((st) => st.id === step).target];
  if (target.view === 'settings') openSettings({ tab: target.section, focus: target.field || null, point: true });
  appWindow && appWindow.refresh();
  return { ok: true };
}
let barWhatsNew = null; // { version, offerId, at, shown }: the one-time bar card sent, until shown/closed/gone
let whatsNewOffered = null; // { version, offerId } kept across interruption so a late whatsnew-shown receipt still lands
let whatsNewOfferSeq = 0;
function whatsNewOfferMatches(offer, version, offerId) {
  return Boolean(offer && offer.version === version && (!offer.offerId || !offerId || offer.offerId === offerId));
}
const whatsNewSeen = new Set(); // deduplicates shown/dismissed versions in memory when settings save fails
const whatsNewPageSeen = new Set(); // keeps seenPage cleared in memory for this session when save fails
const whatsNewUnsaved = new Map(); // version -> 'card' | 'page' waiting to persist via Education.mark
let whatsNewSaveTimer = null;
let whatsNewTimer = null;
let whatsNewLooking = false;
let lastSavedCardUntil = 0;
function barWhatsNewOn() {
  return Boolean(barWhatsNew) && Date.now() - barWhatsNew.at < (barWhatsNew.shown ? 600_000 : 25_000);
}
function queueWhatsNewReceipt(version, kind = 'card') {
  if (typeof version !== 'string' || !version) return;
  whatsNewSeen.add(version);
  if (kind === 'page') whatsNewPageSeen.add(version);
  if (whatsNewOffered && whatsNewOffered.version === version) whatsNewOffered = null;
  if (kind === 'page' || !whatsNewUnsaved.has(version)) {
    whatsNewUnsaved.set(version, kind === 'page' ? 'page' : 'card');
  }
}
function flushWhatsNewReceipts() {
  clearTimeout(whatsNewSaveTimer);
  whatsNewSaveTimer = null;
  if (!whatsNewUnsaved.size) return true;
  let e = getSettings().education;
  for (const [v, kind] of whatsNewUnsaved) e = Education.mark(e, kind, v);
  const ok = trySettings({ education: e }) !== false;
  if (ok) {
    whatsNewUnsaved.clear();
    appWindow && appWindow.refresh();
    return true;
  }
  whatsNewSaveTimer = setTimeout(() => { flushWhatsNewReceipts(); }, 5000);
  whatsNewSaveTimer.unref();
  return false;
}
function markWhatsNewCard(version) {
  if (typeof version !== 'string' || !version) return false;
  queueWhatsNewReceipt(version, 'card');
  return flushWhatsNewReceipts();
}
function whatsNewCardContext(sharing = false) {
  const s = getSettings();
  const status = recorder ? recorder.status : 'idle';
  return {
    platform: process.platform,
    signedIn: Boolean(auth && auth.status().signedIn),
    on: s.show_tips !== false,
    dnd: dndActive(),
    recording: counting || status !== 'idle' || Boolean(recorder?.m?.live) || Boolean(recorder?.startPromise),
    sharing: Boolean(sharing),
    setupOpen: setupShowing(),
    question: Boolean(questions.current()),
    cardOpen: listOpen || callCards.length > 0 || barTipOn() || Date.now() < lastSavedCardUntil,
  };
}
function whatsNewGone({ notify = true } = {}) {
  clearTimeout(whatsNewTimer);
  whatsNewTimer = null;
  const had = Boolean(barWhatsNew);
  barWhatsNew = null;
  widgetQueue = widgetQueue.filter((m) => !(m && m.type === 'flash' && m.flash && m.flash.slot === 'whatsnew'));
  if (had && notify) sendWidget({ type: 'flash-clear', slot: 'whatsnew' });
  return had;
}
async function considerWhatsNew() {
  flushWhatsNewReceipts();
  if (!recorder || !auth || quitting || exiting || !widgetShown() || whatsNewLooking || barWhatsNewOn()) return null;
  const version = PLUGIN.version || pkg.version;
  if (typeof version !== 'string' || !version || whatsNewSeen.has(version)) return null;
  const { content } = whatsNewBundle(version);
  const canShow = (sharing) => !whatsNewSeen.has(version) && Education.showCard(getSettings().education, version, content, whatsNewCardContext(sharing));
  if (!canShow(false)) return null;
  whatsNewLooking = true;
  let sharing;
  try {
    sharing = SS.sharingFrom({ platform: RECORD_PLATFORM, windows: await screenWindows() }) === true;
  } finally {
    whatsNewLooking = false;
  }
  if (!recorder || !auth || quitting || exiting || !widgetShown() || barWhatsNewOn() || !canShow(sharing)) return null;
  const items = Education.highlightsFor(content, { platform: process.platform, signedIn: Boolean(auth && auth.status().signedIn) });
  if (!items.length) return null;
  const offerId = `wn-${++whatsNewOfferSeq}`;
  barWhatsNew = { version, offerId, at: Date.now(), shown: false };
  whatsNewOffered = { version, offerId };
  flash({ kind: 'whatsnew', slot: 'whatsnew', version, offerId, tag: `What’s new in ${version}`, items });
  return version;
}
function whatsNewSoon(ms = 800) {
  clearTimeout(whatsNewTimer);
  whatsNewTimer = setTimeout(() => { considerWhatsNew().catch(report); }, ms);
  whatsNewTimer.unref();
}
function useWhatsNewCard(act, version, target) {
  const action = typeof act === 'string' ? act : '';
  const current = typeof version === 'string' && version ? version : ((barWhatsNew && barWhatsNew.version) || PLUGIN.version || pkg.version);
  const tgt = typeof target === 'string' ? target : '';
  whatsNewGone();
  if (current) markWhatsNewCard(current);
  if (educationContext().recording) return;
  if (action === 'notes') {
    if (typeof educationSeeItEpoch === 'number') educationSeeItEpoch++;
    if (appWindow) appWindow.open(null, { view: 'whats-new', notes: true });
    if (IS_MAC) app.focus({ steal: true });
    return;
  }
  if (action === 'see-it' && tgt) educationSeeIt(tgt, { open: true }).catch(report);
}
function educationMark(what, step) {
  if (what === 'replay' && educationContext().recording) return { ok: false, reason: 'recording' };
  if (typeof educationSeeItEpoch === 'number') educationSeeItEpoch++;
  if (what === 'card') {
    markWhatsNewCard(step);
    return { ok: true, next: null };
  }
  if (what === 'page') {
    whatsNewGone();
    if (typeof step === 'string' && step) queueWhatsNewReceipt(step, 'page');
    if (educationPointer) { educationPointer = null; appWindow?.settingsPost({ type: 'unpoint' }); }
    flushWhatsNewReceipts();
    appWindow && appWindow.refresh();
    return { ok: true, next: null };
  }
  const e = Education.mark(getSettings().education, what, step);
  if (what !== 'step' || educationPointer === step) { educationPointer = null; appWindow?.settingsPost({ type: 'unpoint' }); }
  trySettings({ education: e });
  appWindow && appWindow.refresh();
  return { ok: true, next: what === 'step' ? Education.nextStep(e, step)?.id || null : null };
}
/**
 * A recording start was accepted (recorder.js calls this for every source: the bar, the shortcut, a reminder, Join and
 * record, the window, a menu and POST /start). Recording always wins and is never delayed: only the in-memory pointer
 * closes here; saving and telling the windows happen after the start has gone ahead. Nothing is ticked yet: an accepted
 * start can still stop at sign-in or fail (educationRecorded ticks Record once capture is really running).
 */
function educationInterrupt() {
  const hadCard = typeof whatsNewGone === 'function' ? whatsNewGone({ notify: false }) : false;
  if (typeof educationSeeItEpoch === 'number') educationSeeItEpoch++;
  const was = educationPointer;
  educationPointer = null;
  const hadSeeIt = typeof educationSeeItActive !== 'undefined' && Boolean(educationSeeItActive);
  if (typeof educationSeeItActive !== 'undefined') educationSeeItActive = false;
  setImmediate(() => {
    try {
      appWindow?.post?.({ type: 'education-interrupt' });
      if (hadCard) sendWidget({ type: 'flash-clear', slot: 'whatsnew' });
      if (!was && !hadSeeIt) return;
      if (was) trySettings({ education: Education.mark(getSettings().education, 'interrupt') });
      appWindow?.settingsPost({ type: 'unpoint' });
      appWindow && appWindow.refresh();
    } catch (error) {
      log('warn', 'could not close the Get started pointer', { error: String(error) });
    }
  });
}
async function educationSeeIt(target, { open = false } = {}) {
  if (typeof target !== 'string') return { ok: false, reason: 'unknown' };
  if (educationContext().recording) return { ok: false, reason: 'recording' };
  const hasWindow = typeof appWindow?.window === 'function';
  const windowOpen = (w) => Boolean(w && appWindow.window() === w && !w.isDestroyed() && w.isVisible() && !w.isMinimized());
  const originWin = hasWindow ? appWindow.window() : null;
  if (!open && hasWindow && !windowOpen(originWin)) return { ok: false, reason: 'superseded' };
  const keepOrigin = hasWindow && (!open || windowOpen(originWin));
  const epoch = ++educationSeeItEpoch;
  if (educationPointer) { educationPointer = null; appWindow?.settingsPost({ type: 'unpoint' }); }
  const signed = auth ? auth.status() : {};
  const calls = await appData.listCalls(DATA, recorder?.pages);
  if (epoch !== educationSeeItEpoch || educationContext().recording || (keepOrigin && !windowOpen(originWin))) {
    return { ok: false, reason: educationContext().recording ? 'recording' : 'superseded' };
  }
  const res = WhatsNewPage.resolveSeeIt(target, { platform: process.platform, signedIn: Boolean(signed.signedIn), calls });
  if (epoch !== educationSeeItEpoch || educationContext().recording || (keepOrigin && !windowOpen(originWin))) {
    return { ok: false, reason: educationContext().recording ? 'recording' : 'superseded' };
  }
  educationSeeItActive = Boolean(res.pulse || res.note || res.view === 'settings');
  if (res.view === 'settings') openSettings({ tab: res.section, pulse: res.pulse, note: res.note });
  else if (open && appWindow) {
    appWindow.open(res.view === 'call' ? res.id : null, { view: 'calls', pulse: res.pulse, note: res.note });
    if (IS_MAC) app.focus({ steal: true });
  }
  return res;
}

/** A recording really began (capture running): Record a call is done, if the checklist is showing. */
function educationRecorded() {
  setImmediate(() => {
    try {
      const e = getSettings().education;
      if (!Education.checklistVisible(e) || Education.cleanEducation(e).steps.record) return;
      trySettings({ education: Education.mark(e, 'step', 'record') });
      appWindow && appWindow.refresh();
    } catch (error) {
      log('warn', 'could not tick Record a call', { error: String(error) });
    }
  });
}

// One switch for the Calls menu, IPC and automatic deletion recovery.
const DELETE_ENABLED = false;

async function appState() {
  const calls = await appData.listCalls(DATA, recorder?.pages, recorder?.delivery);
  for (const [i, call] of calls.entries()) {
    const deletion = DELETE_ENABLED && recorder?.deletes?.state(call.id);
    if (deletion) calls[i] = { ...call, deletion, deletionHeld: recorder.deletes.checking.has(call.id) };
  }
  const m = recorder && recorder.m;
  const signed = auth ? auth.status() : {};
  const reminders = getSettings().reminders;
  return {
    deleteEnabled: DELETE_ENABLED,
    calls, routes: assistantRoutes(), connected: connectedWords(), // each assistant's state, and Connected's words while they show
    account: { email: signed.email || null, signedIn: Boolean(signed.signedIn) },
    namesHidden: Boolean(m && m.live), // The Calls window is visible in screen shares.
    reminders: signed.signedIn ? { enabled: reminders?.enabled !== false, lead_minutes: reminders?.lead_minutes, paused: dndActive(), skipped: loadReminders().skipped } : null,
    recording: { id: m?.id, title: m?.renamed ? m.title : undefined, speaking: Boolean(m?.live && callSpeaking(Date.now())), calendar_event: m?.event ? { id: m.event.id } : null, active: Boolean(m && m.live), paused: Boolean(m && m.paused), status: recorder ? recorder.status : 'idle', closing: Boolean(recorder && closingShown()), elapsedSec: m && m.clock ? Math.round(m.clock.elapsedMs(Date.now()) / 1000) : 0 },
    platform: process.platform, others: Boolean(SERVERS.mcpDocs),
    askDefault: (getSettings().assistants || {}).default || null, // the assistant Ask on a call's page opens
    connectCard: connectCard && connectCard.where === 'window' ? connectCardView() : null, // the window's connect card (ui/app.js)
    agents: agentRows(),
    localMcp: localMcpState(), // Claude Desktop on the Connect page
    answerHere: answerHereState(), // Answers in Call.md: { on, ready, agent, agents } (ui/ask-here.js)
    features: featuresState(), // Inside Call.md (lib/features.js)
    assistants: assistantsState(), // ChatGPT set up (codex_apps), and the Codex and Claude Code cards
    // The sidebar foot's balance: the last one read, never waited for (lib/recorder.js creditBalance); null hides it.
    credit: signed.signedIn && recorder ? creditFoot(recorder.creditBalance(() => appWindow && appWindow.refresh())) : null,
    upgrade: Boolean(recorder) && upgrade.state(() => appWindow && appWindow.refresh()), // whether that strip may show
    speakerNames: getSettings().speaker_names !== false, // off: the strip promises none
    updates: updateView(),
    tip: windowTip, // the tip at the foot of the sidebar ({ id, title, line, actions }), or null
  };
}
/** Claude Code and Codex on this computer, for the Connect page's Developer tools: only those found; plugin, Claude Code with Call.md's plugin. */
function agentRows() {
  try {
    return agentSkills.status().filter((a) => a.found).map(({ id, name, added, other, plugin }) => ({ id, name, added, other, plugin: Boolean(plugin) }));
  } catch (error) {
    log('warn', 'could not look for Claude Code or Codex', { error: String(error) });
    return [];
  }
}
function callPageState(id) {
  const info = appData.callInfo(DATA, id)?.info;
  if (!info || !recorder?.pages) return { hasPage: false, pageUrl: null, pageOffer: null, pagePublishable: false };
  const state = recorder.pages.state(id);
  const pageUrl = state?.ok && typeof state.url === 'string' ? state.url : null;
  const pageOffer = recorder.pages.copyOffer(id, info);
  const expStatus = info.export?.status;
  const pagePublishable = Boolean(info.status !== 'recording' && typeof pageOffer === 'string' &&
    (expStatus === 'ready' || expStatus === 'pending' || (expStatus === 'failed' && (info.shared_page || info.page_pending || info.page_removed))));
  return { hasPage: Boolean(pageUrl), pageUrl, pageOffer, pagePublishable };
}
function appCall(id) {
  if (SampleCall.isSample(id)) return SampleCall.sampleDetail(recorder.reviewOptions());
  const model = appData.callDetail(DATA, id, recorder.reviewOptions(), recorder.delivery);
  if (!model || model.ok === false) return model;
  const { hasPage, pageOffer, pagePublishable } = callPageState(id);
  return { ...model, hasPage, pageOffer, pagePublishable };
}
async function appAction(msg) {
  // One setup change at a time for each desktop assistant (Add, Add again, Turn off): each waits for the one before
  // it, whatever that returned, so a late failure from an earlier attempt can't undo a later one. The mark is a
  // symbol, so nothing sent from a window can skip the queue.
  const queued = (appAction.queued ||= Symbol('queued'));
  if ((msg.type === 'local-mcp-add' || msg.type === 'local-mcp-off') && !msg[queued]) {
    const queues = (appAction.queues ||= new Map());
    const who = msg.app === 'chatgpt' ? 'codex' : 'claude';
    const change = () => appAction({ ...msg, [queued]: true });
    const run = (queues.get(who) || Promise.resolve()).then(change, change);
    queues.set(who, run.catch(() => {}));
    return run;
  }
  const assistant = msg.assistant;
  const callAction = { 'local-share': 'share_assistant', 'local-unshare': 'stop_sharing', 'copy-summary': 'copy_summary', 'copy-link': 'copy_link', 'share-call': 'copy_link', 'open-player': 'open_player', 'open-videodb': 'open_player', 'open-folder': 'open_folder', 'retry-summary': 'retry_summary', 'ask-here': 'answer_here', tick: msg.done === false ? 'untick' : 'tick' }[msg.type];
  if (callAction) ui('call_page', callAction);
  const appAct = { 'copy-address': 'copy_address', 'skill-add': 'skill_add', 'skill-remove': 'skill_remove', 'local-mcp-add': 'local_mcp_add', 'local-mcp-off': 'local_mcp_off', others: 'other_apps' }[msg.type];
  if (appAct) ui('app', appAct);
  switch (msg.type) {
    case 'signin': // Connect, signed out: the same browser sign-in and words as Settings
      startSignIn({ from: 'app' });
      return { ok: true, message: auth.mode() === 'console' ? 'Setup is on the floating controls.' : 'Opened the sign-in page in your browser.' };
    case 'meetings-refresh': {
      const { refresh } = refreshMeetings();
      return { refresh };
    }
    case 'meeting-join':
    case 'meeting-skip': return meetingAction(msg);
    case 'update-restart': return restartForUpdate();
    case 'toggle-theme': return toggleTheme();
    case 'rename-call': return recorder.renameCall(msg.id, msg.title);
    case 'delete-call': return DELETE_ENABLED ? recorder.deletes.start(msg.id, msg.confirmed === true) : { ok: false };
    case 'copy-existing-page': {
      if (DELETE_ENABLED && recorder.deletes.checking.has(msg.id)) return { ok: false };
      const { pageUrl } = callPageState(msg.id);
      if (!pageUrl) return { ok: false, message: 'No page yet' };
      clipboard.writeText(pageUrl);
      return { ok: true, message: 'Call page link copied' };
    }
    case 'live-control': {
      if (!recorder.m?.live || recorder.m.id !== msg.id) return { ok: false };
      if (msg.control === 'stop') stopAction();
      else if (msg.control === (recorder.m.paused ? 'resume' : 'pause')) await recordAction('app', { liveId: msg.id });
      return { ok: true };
    }
    case 'record': recordAction('app'); break;
    case 'stop': stopAction(); break;
    case 'settings':
      if (msg.focus === 'meetings-setup') openSettings({ tab: 'assistants', focus: 'meetings-setup' });
      else openSettings({ tab: ['assistants', 'account'].includes(msg.tab) ? msg.tab : null });
      break;
    case 'credits': menuAction('app').credits(); break; // Add credit in the sidebar foot
    case 'tip-action': return { ok: useTip(String(msg.id || ''), String(msg.act || ''), 'window') };
    case 'tip-close': closeTip(String(msg.id || '')); break;
    case 'education-point': return educationPoint(String(msg.step || ''));
    case 'education-done': return educationMark('step', String(msg.step || ''));
    case 'education-skip': return educationMark('skip');
    case 'education-dismiss': return educationMark('dismiss');
    case 'education-replay': return educationMark('replay');
    case 'education-page': {
      if (educationContext().recording) return { ok: false, reason: 'recording' };
      const out = educationMark('page', PLUGIN.version || pkg.version);
      educationSeeItActive = true;
      return out;
    }
    case 'education-see-it': return typeof msg.target === 'string' ? educationSeeIt(msg.target) : { ok: false, reason: 'unknown' };
    case 'connect':
      if (!['claude', 'chatgpt'].includes(assistant)) return { ok: false };
      openConnectCard(assistant, { where: 'window', from: 'app' }); break;
    case 'card':
      // The window's connect card: the same buttons as the card on the controls.
      if (!connectCard || connectCard.where !== 'window') return { ok: false };
      connectCardAction(String(msg.act || ''), typeof msg.value === 'string' ? msg.value : null); break;
    case 'copy-address': return copyMcpAddress({ from: 'app' }) ? { ok: true, message: 'MCP address copied.' } : { ok: false, message: `The MCP address is ${SERVERS.connector}` };
    case 'skill-add':
    case 'skill-remove': {
      // Only on the person's click on the Connect page: a Call.md skill in that app's skills folder (lib/agent-skills.js).
      const agent = agentRows().find((a) => a.id === msg.agent && !a.plugin);
      if (!agent) return { ok: false, message: 'That app isn’t on this computer.' };
      const adding = msg.type === 'skill-add';
      const r = adding ? agentSkills.add(agent.id, { meetingsDir: P.meetingsRoot(), inboxFile: path.join(DATA, 'upcoming-input.json'), appPath: standaloneAppPath() }) : agentSkills.remove(agent.id);
      log(r.ok ? 'info' : 'warn', adding ? 'add the Call.md skill' : 'remove the Call.md skill', { agent: agent.id, ok: r.ok, ...(r.code ? { code: r.code } : {}) });
      if (!r.ok) return { ok: false, message: r.message };
      // What Call.md wrote, so a newer text replaces it only while the person hasn't edited it.
      setSettings({ agent_skills: { [agent.id]: adding ? r.hash : null } });
      return { ok: true, message: adding ? `${agent.name} can find your calls now.` : `Removed from ${agent.name}.` };
    }
    case 'chatgpt-restart':
      await chatgptRestart.restart(msg.offer);
      return { ok: true };
    case 'chatgpt-later':
      chatgptRestart.dismiss(msg.offer);
      return { ok: true };
    case 'local-mcp-add': {
      if (msg.app === 'chatgpt') return addCodexEntry();
      // Only on the person's click: the Claude app's own token, in a copy of Call.md's extension made for it; Claude
      // shows its own install dialog. Each step is checked; a step that fails undoes the ones before it.
      if (!fs.existsSync(LOCAL_MCPB)) return { ok: false, message: 'This Call.md can’t add it. Update Call.md, then try again.' };
      // Read strictly first: with the key store unreadable nothing is changed, so a working setup is never lost.
      let had;
      try {
        had = Boolean(localMcpTokens.current('claude')); // Add again keeps the token the installed extension has
      } catch (error) {
        log('warn', 'could not read the desktop assistants\' keys', { reason: 'credential' });
        return { ok: false, message: LOCAL_MCP_NOT_SAVED };
      }
      const before = localMcpAdded().claude;
      let file;
      try {
        const token = localMcpTokens.issue('claude');
        const bundle = localMcpBundle(token);
        file = bundle.file;
        localMcpTokens.rememberClaudeCopy(token, bundle.bytes);
      } catch (error) {
        log('warn', 'could not make the Claude app\'s extension', { reason: 'credential' });
        if (!had) localMcpUndoAdd('claude', file);
        return { ok: false, message: LOCAL_MCP_NOT_SAVED };
      }
      if (!trySettings({ local_mcp: { claude: true } })) {
        if (!had) localMcpUndoAdd('claude', file);
        return { ok: false, message: LOCAL_MCP_NOT_SAVED };
      }
      let problem = '';
      try {
        problem = QA_NO_BROWSER ? '' : await shell.openPath(file);
      } catch (error) {
        problem = String((error && error.message) || error || 'failed');
      }
      if (problem) {
        // Claude never saw it: a first Add is taken back whole (setting, copy and key); Add again leaves what works.
        log('warn', 'could not open the Claude app\'s extension', { reason: 'open' });
        if (!had) {
          trySettings({ local_mcp: { claude: before } });
          localMcpUndoAdd('claude', file);
        }
        return { ok: false, message: 'Couldn’t open Claude. Open it, then try again.' };
      }
      return { ok: true };
    }
    case 'local-mcp-off': {
      if (msg.app === 'chatgpt') return removeCodexEntry();
      // Revoked first: its token answers nothing from now on, whatever else fails. Its grant goes with it.
      localMcpPin.revoke('claude');
      let matchesCopy;
      try {
        matchesCopy = localMcpTokens.revoke('claude');
      } catch (error) {
        log('warn', 'could not revoke the Claude app\'s token', { reason: 'credential' });
        return { ok: false, message: LOCAL_MCP_NOT_SAVED };
      }
      try {
        if (matchesCopy) await removeLocalMcpCopy(matchesCopy);
      } catch {
        log('warn', 'could not remove the revoked extension copy', { reason: 'cleanup' });
      }
      if (!trySettings({ local_mcp: { claude: false } })) return { ok: false, message: LOCAL_MCP_NOT_SAVED };
      if (appWindow) appWindow.refresh();
      return { ok: true, message: 'Claude can’t read your calls now.' };
    }
    case 'local-share': {
      // Allow on a call's page: the only way a call is shared, with the apps named, each for 15 minutes on its own.
      const added = localMcpAdded();
      const apps = (Array.isArray(msg.apps) ? msg.apps : []).filter((a) => added[a]);
      if (!apps.length || !appData.callInfo(DATA, msg.id)) return { ok: false };
      for (const a of apps) localMcpPin.set(msg.id, a);
      log('info', 'call allowed for the desktop assistants', { apps });
      if (appWindow) appWindow.refresh();
      return { ok: true };
    }
    case 'local-unshare': {
      // Stop on the call's page: every grant for this call ends.
      for (const [a, g] of Object.entries(localMcpPin.held())) if (g.id === msg.id) localMcpPin.revoke(a);
      if (appWindow) appWindow.refresh();
      return { ok: true };
    }
    case 'others': openMcpSteps({ from: 'app' }); break;
    case 'summary-shown': {
      const dir = appData.callDir(DATA, msg.id);
      if (dir && upgrade.shown(msg.id, store.readJson(path.join(dir, 'summary.json'), null), msg.prompt === true)) appWindow?.refresh();
      return { ok: true };
    }
    case 'upgrade': upgrade.clicked('summary'); menuAction('app').credits(); break;
    case 'upgrade-hide': upgrade.hide(); break;
    case 'retry-summary': {
      // Try again on a failed summary: the one place in the window that may spend credit, and only when asked.
      if (!appData.callDir(DATA, msg.id)) return { ok: false, message: 'This call is no longer on this computer.' };
      recorder.startSummary(msg.id, { retryOnly: true });
      return { ok: true };
    }
    case 'open-folder': {
      const dir = appData.callDir(DATA, msg.id);
      if (!dir) return { ok: false, message: 'This call is no longer on this computer.' };
      const error = await shell.openPath(dir);
      return { ok: !error, ...(error ? { message: 'Could not open the call folder.' } : {}) };
    }
    case 'copy-call-page': {
      // A stale row must never restore a page that has since been taken down.
      const failure = { ok: false, message: 'Could not copy the link. Try again later.' };
      const expectedPage = appData.callInfo(DATA, msg.id)?.info;
      if (!expectedPage || (!msg.create && !recorder.pages.held(msg.id, expectedPage)) || typeof msg.pageOffer !== 'string') return failure;
      try {
        const result = await recorder.copyCallPage(msg.id, msg.pageOffer);
        if (result.status === 'conflict') return { ok: false, message: result.message };
        if (!result.ok) return { ok: false, message: result.message };
        if (!recorder.pages.commitCopy(msg.id, result, url => clipboard.writeText(url))) return failure;
        return { ok: true, message: 'Call page link copied' };
      } catch {
        return failure;
      }
    }
    case 'share-call': {
      const model = appCall(msg.id);
      const player = appData.playerLink(model?.recording && model.recording.playerUrl, SERVERS);
      if (!player) return { ok: false, message: 'The recording has no link yet.' };
      const { pageUrl } = callPageState(msg.id);
      clipboard.writeText(pageUrl || player);
      return { ok: true, kind: pageUrl ? 'page' : 'recording' };
    }
    case 'open-videodb': {
      const model = appCall(msg.id);
      const player = appData.playerLink(model?.recording && model.recording.playerUrl, SERVERS);
      if (!player) return { ok: false, message: 'The recording is not ready to play.' };
      const { pageUrl } = callPageState(msg.id);
      const ok = await openWeb(pageUrl || player);
      return { ok, ...(!ok ? { message: 'Could not open VideoDB in your browser.' } : {}) };
    }
    case 'copy-link': {
      // Copy link on a call's page: the recording's own player link, checked as Open recording checks it.
      const model = appCall(msg.id);
      const link = appData.playerLink(model.recording && model.recording.playerUrl, SERVERS);
      if (!link) return { ok: false, message: 'The recording has no link yet.' };
      clipboard.writeText(link);
      return { ok: true, message: 'Recording link copied' };
    }
    case 'tick': {
      // An action item's tick box on a call's page, kept in the call's folder (lib/app-data.js setTick).
      const r = appData.setTick(DATA, msg.id, msg.item, msg.done);
      if (!r.ok) return { ok: false, message: r.message || 'That action couldn’t be completed. Please try again.' };
      return { ok: true };
    }
    case 'copy-summary': {
      // Copy summary: summary.md as Markdown, read here, so the page never chooses what goes on the clipboard.
      const markdown = appData.summaryMarkdown(DATA, msg.id);
      if (!markdown) return { ok: false, message: 'This call has no summary to copy yet.' };
      clipboard.writeText(markdown);
      return { ok: true, message: 'Summary copied as Markdown.' };
    }
    case 'open-player': {
      const model = appCall(msg.id);
      if (!appData.playerLink(model.recording && model.recording.playerUrl, SERVERS)) return { ok: false, message: 'The recording is not ready to play.' };
      return { ok: await openWeb(model.recording.playerUrl) };
    }
    case 'answer-here-consent': {
      // The person agreed, on the call's page, to what this agent's answers send (answerHere.consentText).
      const agent = answerHereState().agents.some((a) => a.id === msg.agent) ? msg.agent : null;
      return { ok: Boolean(agent) && saveConsent(agent) };
    }
    case 'assistants-check': checkChatGPT(); checkClaudeMcp(); return assistantsState(); // the Connect page shows
    case 'claude-connectors': return openClaudeConnector().then((opened) => ({ opened })); // Open Claude, on Connect
    case 'ask-here': return askHere(msg);
    case 'ask-here-stop': {
      if (askHereRun) askHereRun.abort();
      return { ok: true };
    }
    case 'ask': {
      // The page showed no default (unset), but Settings has set one since: nothing is asked, and the page's refresh follows (ok, so no notice).
      if (askUnsetIsStale(msg)) return { ok: true, stale: true };
      // assistant null: none picked yet, so the window's card offers Claude and ChatGPT with the question kept.
      if (assistant !== null && !['claude', 'chatgpt'].includes(assistant)) return { ok: false };
      if (msg.check === true && !assistant) return { ok: false };
      if (msg.check === true) { askIn(assistant, { check: true, from: 'app' }); break; }
      // Claude Desktop added on Connect: Ask shares this call, and only it, with Claude on this computer for 15 minutes.
      const here = assistant === 'claude' || assistant === 'chatgpt' ? askDesktopAssistant(assistant, msg.id, msg.question) : null;
      if (here) return here;
      const call = appData.askTarget(DATA, msg.id);
      if (!call) return { ok: false, message: 'This call has no VideoDB session to ask about. Open its saved files instead.' };
      // A question typed or picked in Ask's box on the call's page: asked about this call (askIn cleans it), or the
      // window's connect card while that assistant isn't set up.
      askOrConnect(assistant, { where: 'window', call, from: 'call_page', ask: typeof msg.question === 'string' ? msg.question : '' }); break;
    }
    default: return { ok: false };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- tips

/*
 * Tips (lib/tips.js): now and then a short tip about something Call.md can do, on the floating controls (a card that
 * goes after about 10 s) or at the foot of the Call.md window's sidebar (until it is used or closed). One at a time
 * across both. nextTip is asked at a few moments only: the idle controls showing, a minute into a call and every few
 * minutes after, and the window coming to the front. The counts are kept in settings (tips.seen).
 */
// How long "a minute" is for the tips' clock. Development only (CALL_MD_DEV=1): the app check shortens it, so a call's
// first minute and the checks every few minutes pass in seconds.
const TIP_MINUTE_MS = process.env.CALL_MD_DEV === '1' && Number(process.env.CALL_MD_QA_TIP_MINUTE_MS) > 0 ? Number(process.env.CALL_MD_QA_TIP_MINUTE_MS) : 60_000;
const tipMs = (ms) => (ms * TIP_MINUTE_MS) / 60_000; // a time on the tips' clock
const TIP_CALL_EVERY = 3; // during a call, nextTip is asked a minute in, then every three minutes
const TIP_AFTER_CALL_MS = 60 * 60_000; // the window is "after a call" for an hour after one ends
const TIP_WINDOW_GAP_MS = 30 * 60_000; // after a window tip goes, the window waits this long before another
let barTip = null; // { id, at, shown, surface }: the tip sent to the controls, until they say it went
let windowTip = null; // the tip in the window's sidebar ({ id, title, line, actions }), until it is used or closed
let windowTipEnded = 0; // when the last window tip was used or closed
let tipCall = null; // the recording a tip showed in: one per call
let tipStartFrom = null; // where this run's last recording started ('widget' is the bar), for the shortcut tip
let tipTimer = null; // the next idle moment
let tipCallTimer = null;

/** The one analytics hook for tips: a log line and an event with the tip's id and what happened, nothing else. */
function tipEvent(id, what, surface = null) {
  log('info', 'tip', { id, what });
  if (what === 'shown') track('callmd_tip_shown', { tip_id: id, surface });
  else if (what === 'used') track('callmd_tip_used', { tip_id: id });
  else if (what === 'closed') track('callmd_tip_closed', { tip_id: id });
}

/** A tip on the controls: sent and not yet gone (one never seen counts for 25 s at most). */
function barTipOn() {
  return Boolean(barTip) && Date.now() - barTip.at < (barTip.shown ? 120_000 : 25_000);
}

/** The Call.md window on screen: open, not minimised. */
function windowShows() {
  const win = appWindow && appWindow.window();
  return Boolean(win && win.isVisible() && !win.isMinimized());
}

/** Everything a tip's rules and conditions read (lib/tips.js nextTip). */
function tipContext(surface) {
  const assistant = connectedAssistant().use;
  const s = getSettings();
  const m = recorder.m;
  const recording = Boolean(m && m.live);
  const ended = Date.parse(lastCallEndedAt() || '');
  const screen = recording ? recorder.screenView() : null;
  const codex = meetingsJob.assistants().find((a) => a.id === 'codex');
  const answer = answerHereState(s);
  return {
    surface,
    platform: process.platform,
    on: s.show_tips !== false,
    dnd: dndActive(),
    signedIn: Boolean(auth && auth.status().signedIn),
    showing: barTipOn() || barWhatsNewOn() || (Boolean(windowTip) && windowShows()),
    question: Boolean(questions.current()),
    recording,
    elapsedMs: m && m.clock ? (m.clock.elapsedMs(Date.now()) * 60_000) / TIP_MINUTE_MS : 0, // on the tips' clock
    callTipped: Boolean(m && tipCall === m.id),
    idleAt: (s.tips || {}).idle_at || 0,
    afterCall: !recording && Number.isFinite(ended) && Date.now() - ended < TIP_AFTER_CALL_MS,
    calls: P.listMeetingIds(DATA).length,
    assistant,
    // The connect tip: the second and last unasked offer, a few days after the Saved card's (lib/connect-card.js).
    connectDue: Card.connectTipDue({ setUp: assistantRoutes().some((r) => isSetUp(r.state)), asked: (s.assistants || {}).asked, now: Date.now() }),
    assistantName: ASSISTANTS[assistant] || null,
    openDuring: (s.assistants || {}).open_during === true,
    recordKey: activeKeys.record ? keyLabel(activeKeys.record, process.platform) : '',
    gnomeWayland: IS_LINUX && Tips.gnomeWayland(process.env),
    lastStart: tipStartFrom === 'widget' ? 'bar' : tipStartFrom,
    transcript: Boolean(m && m.transcriptLive),
    txShown: Boolean(txState) && CAP.txShown(txState, txModel) && widgetShown(),
    txPopped: (s.transcript || {}).popped === true,
    screenOn: Boolean(screen && screen.available && screen.on && !screen.paused),
    answerReady: answer.ready && !answer.hidden,
    answerHere: answer.on,
    codex: Boolean(codex && codex.found),
    meetingsSync: (s.meetings_job || {}).on === true,
    openCalls: callsOpenIn(s),
    summary: s.summary !== false,
    summaryPrompt: s.summary_prompt || '',
    summaryLanguage: s.summary_language,
  };
}

/**
 * Asks for a tip for this place ('idle', 'call' or 'window') and shows it there. Only once a tip is otherwise due are
 * the windows on screen looked at for a share (lib/screen-share.js, a Mac only): sharing holds the tip, and where it
 * can't be told ('unknown') the tip shows.
 */
let tipLooking = false; // a look at the windows on screen is under way: no second tip meanwhile
async function considerTip(surface, summaryOnly = false) {
  const allowed = () => {
    if (!recorder || !auth || quitting || exiting) return false;
    if (surface === 'idle') return recorder.status === 'idle' && widgetShown();
    if (surface === 'call') return widgetShown();
    return !windowTip && (summaryOnly || Date.now() - windowTipEnded >= tipMs(TIP_WINDOW_GAP_MS)) && windowShows();
  };
  // Meeting ids can include titles. Only keep a digest locally to recognise a repeat visit.
  let summaryCall;
  const due = (sharing) => {
    const id = surface === 'window' && appWindow.readySummary();
    summaryCall = id ? crypto.createHash('sha256').update(id).digest('hex') : null;
    return Tips.nextTip({ ...tipContext(surface), sharing, summaryCall, summaryOnly }, (getSettings().tips || {}).seen, Date.now());
  };
  if (tipLooking || !allowed() || !due(false)) return null;
  tipLooking = true;
  let sharing;
  try {
    sharing = SS.sharingFrom({ platform: RECORD_PLATFORM, windows: await screenWindows() }) === true;
  } finally {
    tipLooking = false;
  }
  const tip = allowed() ? due(sharing) : null; // asked again: things may have changed while the windows were read
  if (!tip) return null;
  if (surface === 'window') {
    if (!tipShown(tip.id, surface, summaryCall)) return null;
    windowTip = tip;
    appWindow.refresh();
  } else {
    barTip = { id: tip.id, at: Date.now(), shown: false, surface };
    flash({ kind: 'tip', slot: 'tip', id: tip.id, tag: tip.title, text: tip.line, actions: tip.actions });
  }
  return tip;
}

/** An idle moment (the controls shown, a recording saved): a tip is asked for a little later, once things settle. */
function tipSoon(ms) {
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => considerTip('idle').catch(report), tipMs(ms));
  tipTimer.unref();
}

/** During a call: a minute in, then every few minutes, until a tip has shown in it. */
function tipCallTimes(on) {
  clearTimeout(tipCallTimer);
  tipCallTimer = null;
  if (!on) return;
  const next = (ms) => {
    tipCallTimer = setTimeout(() => {
      const m = recorder && recorder.m;
      if (!m || !m.live) return;
      Promise.resolve(tipCall !== m.id && considerTip('call')).then(() => {
        if (tipCall !== m.id) next(tipMs(TIP_CALL_EVERY * 60_000));
      }, report);
    }, ms);
    tipCallTimer.unref();
  };
  next(tipMs(62_000));
}

/** A tip is on screen: counted, and the day's idle tip or the call's tip is used up. */
function tipShown(id, surface, summaryCall = null) {
  const now = Date.now();
  const tips = getSettings().tips || {};
  const seen = Tips.markTip(tips.seen, id, 'shown', now, summaryCall);
  const saved = trySettings({ tips: { seen, ...(surface === 'idle' ? { idle_at: now } : {}) } });
  if (!saved && id === 'summary-language') return false;
  if (id === 'connect') setSettings({ assistants: { asked: Card.offered((getSettings().assistants || {}).asked, now) } }); // an unasked offer
  const m = recorder && recorder.m;
  if (m && m.live) tipCall = m.id;
  tipEvent(id, 'shown', surface);
  return true;
}

/** A tip went, used, closed or done: it no longer shows anywhere. */
function tipGone(id) {
  if (barTip && barTip.id === id) {
    barTip = null;
    sendWidget({ type: 'flash-clear', slot: 'tip' });
  }
  if (windowTip && windowTip.id === id) {
    windowTip = null;
    windowTipEnded = Date.now();
    if (appWindow) appWindow.refresh();
  }
}

/** Every tip goes at once: Show tips turned off, or cards paused. */
function tipsOff() {
  if (barTip) tipGone(barTip.id);
  if (windowTip) tipGone(windowTip.id);
  whatsNewGone();
}

/** A tip's button: it is done, and it opens what Call.md already has. where: 'bar' or 'window'. */
function useTip(id, act, where, clickAt) {
  const tip = Tips.tipById(id);
  if (!tip || !tip.actions.some((a) => a.id === act)) return false;
  setSettings({ tips: { seen: Tips.markTip((getSettings().tips || {}).seen, id, 'used', Date.now()) } });
  tipEvent(id, 'used');
  tipGone(id);
  if (act === 'ask') {
    // Ask now: Ask once, on this call. Every call: "Open Claude during calls" on, as the ⋮ list's switch does.
    const { use } = connectedAssistant();
    if (use) askIn(use, { from: 'tip' });
  } else if (act === 'every') setOption('during', true);
  else if (act === 'shortcut') openSettings({ tab: 'general', focus: 'key-record' });
  else if (act === 'pop-out') setTranscriptPopped(true, 'tip', clickAt);
  else if (act === 'transcript') {
    if (getSettings().captions === false) setCaptions(true);
  } else if (act === 'answer-here') openSettings({ tab: 'assistants', focus: 'answer-here' });
  else if (act === 'open-calls') openSettings({ tab: 'general', focus: 'open-calls' });
  else if (act === 'connect') openConnectCard(null, { where: where === 'window' ? 'window' : 'controls' }); // the connect card, where the tip was
  else if (act === 'meetings') openSettings({ tab: 'assistants', focus: 'meetings-sync' });
  else if (act === 'summary-language') openSettings({ tab: 'ai', focus: 'summary-language' });
  else if (act === 'summary-focus') openSettings({ tab: 'assistants', focus: 'summary-prompt' });
  return true;
}

/** A tip's ×: counted (closed twice, it is done), and it goes. */
function closeTip(id) {
  if (!Tips.tipById(id)) return;
  setSettings({ tips: { seen: Tips.markTip((getSettings().tips || {}).seen, id, 'closed', Date.now()) } });
  tipEvent(id, 'closed');
  tipGone(id);
}

/** A tip's feature was used some other way (a pin made, the transcript popped out, the shortcut pressed): it is done. */
function tipDone(id) {
  const seen = (getSettings().tips || {}).seen || {};
  if (Tips.isDone(seen[id], id)) return;
  setSettings({ tips: { seen: Tips.markTip(seen, id, 'done', Date.now()) } });
  tipGone(id);
}

// ----------------------------------------------------------- settings

let settingsPushTimer = null;
let settingsContents = null; // the Settings page, kept past its closing so its last message (save-now) still counts
// Only layout flags pass to the window. Account and preference values stay in the Settings pane.
let loginAvailable = INSTALLED;
let summaryChoice = false, summaryWidth = 0, promptHeight = null;
function settingsRows() {
  const s = getSettings();
  const job = s.meetings_job, status = s.meetings_job_status;
  // Four lines of placeholder text when empty. The pane measures wrapped text after a visit.
  const lines = s.summary_prompt ? String(s.summary_prompt).split('\n').length : 4;
  return {
    login: loginAvailable, credits: Boolean(auth.status().signedIn), updates: Boolean(updater), muted: Boolean(s.muted_apps?.length),
    summary: s.summary !== false, summaryChoice, summaryWidth: s.summary !== false && summaryChoice ? summaryWidth : 0,
    promptHeight: promptHeight ?? Math.min(220, Math.max(76, lines * 19 + 18)),
    configured: Boolean(job?.configured || job?.on || status?.ok), updated: Boolean(job?.needsSetup || status?.ok || status?.lastSuccess),
  };
}
const settingsPrograms = require('./lib/agent-programs').programCache();
const settingsOpen = () => Boolean(appWindow?.settingsVisible() && settingsContents && !settingsContents.isDestroyed());

/** Settings shows what changed elsewhere (the menu, a tip's x, sign-in) while it is open. */
function settingsChanged() {
  if (appWindow) appWindow.refresh();
  // Shrink while recording, changed during one: on shrinks the bar to the pill now, off brings it back full.
  const minimise = minimiseOn();
  if (minimiseWas !== null && minimise !== minimiseWas && live(lastStatus) && barSmall !== minimise) {
    barSmall = minimise && !qaFullBar;
    pushState();
  }
  minimiseWas = minimise;
  // After this turn: the setup card follows a sign-in or a setting (and never runs before the module has loaded).
  setImmediate(refreshSetup);
  if (!settingsOpen()) return;
  clearTimeout(settingsPushTimer);
  settingsPushTimer = setTimeout(() => {
    if (settingsOpen()) settingsContents.send('settings', { type: 'changed' });
  }, 150);
}

/** Display pause and resume use screen-pause. Only macOS can open a window list during a call. */
function screenPick() {
  return act(recorder.screenClick(), 'choose a screen source');
}

/**
 * Settings, in the app window's main area (appwin.js): every Settings entry, a card that opens a tab or a field,
 * and ⌘, come here. The window opens first when it is closed, so Settings works whether or not it was open.
 */
function openSettings({ focus = null, tab = null, point = false, pulse = null, note = null } = {}) {
  if (!appWindow) return;
  if (typeof educationSeeItEpoch === 'number') educationSeeItEpoch++;
  appWindow.openSettings({ tab, focus, point, pulse, note });
  if (IS_MAC) app.focus({ steal: true });
}

/** The page that was Settings closed (left, or its window closed): a shortcut being typed in it works again. */
function settingsClosed() {
  cancelMeetingsSetup();
  if (capturingKeys) {
    capturingKeys = false;
    registerHotkeys();
  }
}

/** The app window, for the save panel Settings opens (diagnostics). */
const settingsParent = () => (appWindow && appWindow.window()) || null;

const settingsSender = (event) => Boolean(settingsContents) && event.sender === settingsContents;
const sanitize = (patch) => sanitizePatch(patch, { languages: LANGUAGES, maxPrompt: MAX_COACH_PROMPT, defaultPrompt: DEFAULT_COACH_PROMPT });

/** Why each saved shortcut does not work right now, in words, or null. */
function keysNotes() {
  const saved = getSettings().hotkeys || {};
  const out = {};
  for (const name of ['record', 'stop', 'minimise']) out[name] = shortcutNote(name, { saved: saved[name], active: activeKeys[name], problem: keyProblems[name] }, process.platform);
  return out;
}

/** Everything Settings shows. */
function settingsData() {
  const s = getSettings();
  const account = auth.status();
  return {
    settings: s,
    ask: { routes: assistantRoutes(), default: (s.assistants || {}).default || null, address: SERVERS.connector },
    meetingsJob: meetingsJobState(s), // Settings › Assistants (ui/settings-ask.js)
    answerHere: answerHereState(s), // Settings › Assistants › Answers (ui/settings-ask.js)
    assistants: assistantsState(), // On this computer: the Codex and Claude Code cards, and ChatGPT set up (ui/settings-ask.js)
    summaryEngine: summaryEngines.engineChoice(s), // who writes the summary and whose credits it uses (ui/settings-ask.js)
    features: featuresState(s, { forSettings: true }), // Inside Call.md: Chat, Upcoming meetings, Summary and their engines (lib/features.js)
    languages: LANGUAGES,
    mutedApps: (s.muted_apps || []).map((id) => ({ id, name: CC.appInfo(id).name })), // Ignore this app on the call card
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
    options: optionsState(), // Open at login and Show the controls, shared with the ⋮ list
    version: PLUGIN.version || null, // About
    updates: updateView(), // About: the standalone app's updates
    window: windowSupport({ platform: RECORD_PLATFORM, support: s.window_support, runtimeKey: RUNTIME_KEY, shipped: WINDOW_ON }),
    // Which servers this build uses, and whether this is a team test build (VideoDB's test servers).
    servers: { test: SERVERS.name !== 'production', console_host: CONSOLE_HOST, sign_in: auth.mode(), build: `Call.md ${PLUGIN.version || '?'}${RUNTIME_KEY ? `, ${RUNTIME_KEY}` : ''}` },
  };
}

/**
 * A shortcut change from Settings. One that another app owns, that is not a
 * valid shortcut, or that is the other action's shortcut keeps the previous
 * one for that action; it never blocks the other. Returns the warning, or null.
 */
function changeHotkeys(asked, previous) {
  const problems = { record: null, stop: null, minimise: null };
  const wanted = { ...previous, ...asked };
  for (const [a, b] of [['record', 'stop'], ['record', 'minimise'], ['stop', 'minimise']]) {
    if (!sameShortcut(wanted[a], wanted[b], process.platform)) continue;
    const changed = wanted[b] !== previous[b] ? b : a;
    problems[changed] = 'same';
    wanted[changed] = previous[changed];
  }
  setSettings({ hotkeys: wanted });
  const result = registerHotkeys({ fallback: false });
  for (const name of ['record', 'stop', 'minimise']) {
    if (!problems[name] && result.problems[name] && wanted[name] !== previous[name]) problems[name] = result.problems[name];
  }
  if (!Object.values(problems).some(Boolean)) return null;
  const kept = { ...wanted };
  for (const name of Object.keys(problems)) if (problems[name]) kept[name] = previous[name];
  setSettings({ hotkeys: kept });
  registerHotkeys();
  return changeWarning(problems, asked, activeKeys, process.platform);
}

/** Saves a change from Settings and says what it means. */
/** The app window's background for the current theme (theme.css --win-bg), so it paints in its own colour before its pages do. */
function windowBackground() {
  return nativeTheme.shouldUseDarkColors ? '#18191b' : '#ffffff';
}

/** Settings and the call card follow the Appearance setting; the floating controls are drawn dark whatever it is. */
function applyAppearance() {
  const a = getSettings().appearance;
  nativeTheme.themeSource = a === 'light' || a === 'dark' ? a : 'system';
  if (appWindow) appWindow.setBackground();
  sidePanel?.setBackground();
}

/** Whether call cards and reminders are paused (Settings, Pause cards and reminders). */
function dndActive(now = Date.now()) {
  return Number(getSettings().dnd_until) > now;
}

function toggleTheme() {
  const theme = nativeTheme.shouldUseDarkColors ? 'light' : 'dark';
  const result = saveFromSettings({ appearance: theme }, { fromThemeToggle: true });
  if (result.ok) track('callmd_theme_toggled', { theme });
  return result;
}

function saveFromSettings(patch, { fromThemeToggle = false } = {}) {
  const before = getSettings();
  const { hotkeys, ...rest } = sanitize(patch);
  // Settings shows a change that could not be saved as not saved (ui/settings.js save), and nothing else follows from it.
  if (Object.keys(rest).length && !trySettings(rest)) return { ok: false };
  let warning = null;
  let note = null;
  if (hotkeys && Object.keys(hotkeys).some(name => hotkeys[name] !== before.hotkeys[name])) warning = changeHotkeys(hotkeys, before.hotkeys);
  if ('controls_in_screen_share' in rest) applyContentProtection();
  if ('appearance' in rest) applyAppearance();
  if ('speaker_names' in rest && rest.speaker_names !== before.speaker_names) appWindow?.refresh(); // the Upgrade strip's words
  if ('dnd_until' in rest && dndActive()) dropCard(() => true); // paused: the cards showing go too
  if (rest.show_tips === false || ('dnd_until' in rest && dndActive())) tipsOff(); // and the tips
  if ((rest.show_tips === true || ('dnd_until' in rest && !dndActive())) && recorder && recorder.status === 'idle') whatsNewSoon(800);
  // A tip's feature, used from Settings: that tip is done.
  if (hotkeys && hotkeys.record !== before.hotkeys.record) tipDone('shortcut');
  if (rest.open_calls && rest.open_calls !== callsOpenIn(before)) tipDone('open-calls');
  if (rest.summary_prompt) tipDone('summary-focus');
  if (rest.summary_language || rest.summary === false) tipGone('summary-language');
  if (rest.assistants && rest.assistants.open_during === true) tipDone('live-ask'); // the ⋮ list's switch and Settings'
  if (rest.detect_calls !== undefined && rest.detect_calls !== before.detect_calls && recorder) recorder.publish();
  if (rest.language && rest.language !== before.language && recorder.m) note = 'Saved. The live transcript switches to it after you pause and resume, or in your next recording.';
  if (rest.max_recording_minutes && rest.max_recording_minutes !== before.max_recording_minutes && recorder.m) {
    note = 'Saved. It applies to this recording too. If it is already longer, it stops five minutes after the warning.';
  }
  if (rest.video_quality && rest.video_quality !== before.video_quality && recorder.m) note = 'Saved. It applies from your next recording.';
  // The screen by default shows on the screen icon at once.
  if (rest.screen_default && rest.screen_default !== before.screen_default) recorder.publish();
  if (rest.widget) setWidgetVisible(rest.widget.visible, { byPerson: true });
  pushState();
  refreshTray(true);
  log('info', 'settings saved', { fields: Object.keys(patch || {}), warning: Boolean(warning) });
  for (const change of Analytics.settingChanges(before, getSettings())) {
    if (fromThemeToggle && change.setting === 'appearance') continue;
    track('callmd_settings_changed', change);
  }
  return { ok: true, warning, note };
}

ipcMain.handle('settings:invoke', (event, msg) => settingsInvoke(event, msg));
function refreshMeetings() {
  // Check now (↻): its own cap (one a minute, ten an hour) and the pause, at dispatch; queued during a recording.
  const s = getSettings();
  const job = s.meetings_job || {};
  const agent = meetingsAgent(s);
  if (!meetingsJob.allowed(agent)) return {};
  if (!meetingsConsented(agent)) return { needsConsent: { agent, text: meetingsJob.consentText(agent) } };
  if (!job.on || meetingsSetup || (job.configured ? job.needsSetup : !meetingsReady(agent))) return {};
  const i = meetingsInputs(s);
  const refresh = meetingsSync.manual(i);
  if (refresh === 'queued-recording') {
    meetingsQueuedManual = true;
    armMeetingsTimer();
  } else if (refresh === 'started') {
    // The person asked: a stop (a reason that may have changed) is lifted; the read itself is reserved at dispatch.
    writeSync(meetingsSync.unblock(i.sync, Date.now(), agent, { stopsOnly: true }));
    startMeetingsRun(agent, 'manual');
  }
  return { refresh };
}

async function settingsInvoke(event, msg) {
  if (!settingsSender(event) || !msg) return { ok: false };
  if (msg.type === 'load') {
    settingsPrograms.refresh(settingsChanged);
    const data = settingsPrograms.use(settingsData);
    loginAvailable = data.options.loginAvailable;
    summaryChoice = data.features.summary.engines.some(e => e.id !== 'videodb' && e.state !== 'off-by-terms');
    return data;
  }
  if (String(msg.type).startsWith('feature-') || String(msg.type).startsWith('engine') || msg.type === 'meetings-set-up-again' || msg.type === 'meetings-engine-confirm' || msg.type === 'install-copy' || msg.type === 'install-open') return featureMessage(event, msg);
  // Settings, Assistants: which assistant, each one's app or web, Connect, and the connection check.
  if (msg.type === 'ask-set') {
    const before = getSettings();
    setImmediate(() => Analytics.settingChanges(before, getSettings()).forEach((c) => track('callmd_settings_changed', c)));
    const patch = {};
    if (msg.default === 'claude' || msg.default === 'chatgpt') patch.default = msg.default;
    if ((msg.assistant === 'claude' || msg.assistant === 'chatgpt') && (msg.opens === 'app' || msg.opens === 'web')) patch[`${msg.assistant}_opens`] = msg.opens;
    setSettings({ assistants: patch });
    aiChanged();
    return settingsData();
  }
  if (msg.type === 'ask-check') ui('assistants', 'check_connection');
  if (msg.type === 'ask-connect' || msg.type === 'ask-check') {
    // Each assistant's own Connect (or Connect again) and Check; the default's when none is named.
    const id = Card.cardAssistant({ asked: msg.assistant, saved: getSettings().assistants });
    if (msg.type === 'ask-connect') openConnectCard(id, { where: 'window', from: 'settings', choose: msg.choose === true });
    else if (id) askIn(id, { check: true, from: 'settings' });
    return settingsData();
  }
  if (msg.type === 'ask-others') {
    ui('assistants', 'other_apps');
    openMcpSteps({ from: 'settings' });
    return settingsData();
  }
  if (msg.type === 'ask-copy') return { ...settingsData(), copied: copyMcpAddress({ from: 'settings' }) }; // Copy MCP Address
  // ui/settings-ask.js: the apps looked up again as Settings shows Ask; Get the app; the summary's engine.
  if (msg.type === 'ask-recheck') {
    // The Assistants tab is showing: the packages too, at once, recording or not; and Codex's sign-in, in the background.
    recheckInstalled({ force: true });
    for (const id of localIds()) checkLocal(id, { now: true });
    checkChatGPT({ now: true });
    checkClaudeMcp({ now: true });
    return settingsData();
  }
  if (msg.type === 'ask-get-app') {
    const url = downloadPage(msg.assistant, process.platform);
    if (url) openWeb(url);
    log('info', 'get the app', { assistant: msg.assistant, opened: Boolean(url) });
    ui('assistants', 'get_app', { assistant: msg.assistant });
    return settingsData();
  }
  if (msg.type === 'meetings-consent') {
    // The person agreed to what Claude Code's meetings runs read and send (meetingsJob.consentText); then it is on.
    if (msg.agent !== 'claude' || !meetingsJob.allowed(msg.agent)) return settingsData();
    if (!trySettings({ meetings_consent: { ...(getSettings().meetings_consent || {}), claude: new Date().toISOString() } })) return settingsData();
    log('info', 'meetings from the assistant: agreed', { via: 'claude' });
    const a = meetingsJob.assistants().find((x) => x.id === 'claude');
    if (a) setMeetingsJob(true, a);
    return settingsData();
  }
  if (msg.type === 'meetings-job') {
    const list = meetingsJob.assistants();
    const a = list.find((x) => x.id === (msg.assistant || meetingsAgent())) || list[0];
    // Claude Code keeps the meetings only after the person agreed once to what it reads and where that goes.
    if (msg.on === true && !a.allowed) return settingsData();
    if (msg.on === true && a.id === 'claude' && !meetingsConsented('claude')) return { ...settingsData(), needsConsent: { agent: 'claude', text: meetingsJob.consentText('claude') } };
    setMeetingsJob(msg.on === true, a);
    return settingsData();
  }
  if (msg.type === 'meetings-refresh' || msg.type === 'meetings-job-now') {
    const { refresh, needsConsent } = refreshMeetings();
    if (needsConsent) return { ...settingsData(), needsConsent };
    return { ...settingsData(), refresh };
  }
  if (msg.type === 'local-agent' || msg.type === 'answer-here-agent') {
    // Which agent keeps the meetings (and answers, with CLAUDE_ANSWERS) (#local-agent): one that can; kept for when
    // both can. Claude Code keeping meetings that are on asks for consent first.
    const ok = meetingsChoosableIds().includes(msg.agent);
    if (!ok) return settingsData();
    const job = getSettings().meetings_job || {};
    if (job.on && !meetingsConsented(msg.agent)) return { ...settingsData(), needsConsent: { agent: msg.agent, text: meetingsJob.consentText(msg.agent) } };
    setSettings({ local_agent: msg.agent, meetings_job: features.withMeetingsAssistant(job, msg.agent) });
    return settingsData();
  }
  if (msg.type === 'agent-fix' || msg.type === 'codex-fix' || msg.type === 'claude-fix') {
    // How to install, sign in or update, on the agent's own documentation.
    const agent = msg.type === 'claude-fix' ? 'claude' : msg.type === 'codex-fix' ? 'codex' : msg.agent;
    const url = localAgents.fixUrl(msg.fix, agent);
    if (url) openWeb(url);
    return settingsData();
  }
  if (msg.type === 'calendar-connect') {
    // "Connect your calendar in Claude (or Codex)": that agent's connectors page, in the browser.
    const url = meetingsJob.CALENDAR_PAGES[msg.agent];
    const opened = url && await openWeb(url);
    // Once the person visits the connector, let them turn sync back on to check again.
    const last = getSettings().meetings_job_status;
    if (opened && last?.via === msg.agent && last.calendar === false) setSettings({ meetings_job_status: { ...last, calendar: null } });
    return { ...settingsData(), opened: Boolean(opened) };
  }
  if (msg.type === 'claude-connectors') {
    // "Sign in to VideoDB in Claude" (claudeMcp needs-auth): VideoDB's own page in Claude's directory, always in the
    // browser (the Claude app has no link to a connector page), as Connect opens it.
    return openClaudeConnector().then((opened) => ({ ...settingsData(), opened }));
  }
  if (msg.type === 'answer-here') {
    const ready = answerHereState().ready;
    setSettings({ answer_here: msg.on === true && ready });
    if (msg.on === true && ready) tipDone('answer-here');
    log('info', msg.on === true && ready ? 'answer in Call.md: on' : 'answer in Call.md: off');
    if (appWindow) appWindow.refresh();
    return settingsData();
  }
  if (msg.type === 'summary-engine') {
    const patch = summaryEngines.chooseEngine(msg.engine);
    if (patch) setSettings(patch);
    if (patch) track('callmd_settings_changed', { setting: 'summary_engine', value: 'changed' });
    return { ...settingsData(), ...(patch ? {} : { refused: true }) };
  }
  if (msg.type === 'keys-capture') {
    // While a new shortcut is typed in Settings, the current ones must not fire.
    if (msg.on && !settingsOpen()) return { ok: false };
    capturingKeys = Boolean(msg.on);
    if (capturingKeys) globalShortcut.unregisterAll();
    else registerHotkeys();
    return { ok: true };
  }
  if (msg.type === 'save') return { ...saveFromSettings(msg.patch), ...settingsData() };
  if (msg.type === 'signin') {
    startSignIn({ from: 'settings' });
    return { ok: true, message: auth.mode() === 'console' ? 'Setup is on the floating controls.' : 'Opened the sign-in page in your browser.', ...settingsData() };
  }
  if (msg.type === 'apikey') return { ...(await signInWithKey(typeof msg.key === 'string' ? msg.key : '')), ...settingsData() };
  if (msg.type === 'signout') return { ...signOut(), ...settingsData() };
  if (msg.type === 'update-check') return checkForUpdates();
  if (msg.type === 'update-restart') return restartForUpdate();
  if (msg.type === 'diagnostics') return exportDiagnostics({ parent: settingsParent(), from: 'settings' });
  if (msg.type === 'credits') {
    openWeb(menuState().creditsUrl, BILLING_URL);
    return { ok: true };
  }
  if (msg.type === 'option' && typeof msg.key === 'string' && ['show', 'login', 'names'].includes(msg.key)) {
    setOption(msg.key, msg.value);
    return { ok: true, ...settingsData() };
  }
  return { ok: false };
}

/**
 * Inside Call.md's messages (lib/features.js): feature-engine, engine-consent, feature-on, engine-fix, engines-check.
 * Each answers with the whole settingsData(), plus needsConsent { feature, engine, text } when an engine must be agreed
 * to first, or chosen { feature, engine } once a choice is made (the interface's cue for its toast). They reuse the
 * older messages, so the settings and their rules stay one.
 */
async function featureMessage(event, msg) {
  const feature = ['chat', 'meetings', 'summary'].includes(msg.feature) ? msg.feature : null;
  const engine = typeof msg.engine === 'string' ? msg.engine : null;
  const agent = features.agentId(engine);
  const refused = () => ({ ...settingsData(), refused: true });
  if (msg.type === 'engines-check') {
    return settingsInvoke(event, { type: 'ask-recheck' });
  }
  if (msg.type === 'feature-meetings-cancel') {
    cancelMeetingsSetup();
    return settingsData();
  }
  if (msg.type === 'meetings-set-up-again') {
    if (msg.setup === 'open') {
      cancelMeetingsSetup();
      // The saved calendar stays in use until setup succeeds. A new preview needs a new read.
      meetingsSetup = {};
      claudeMcpCheck = { ...claudeMcpCheck, calendar: null, checkedAt: null };
      chatgptCheck = { ...chatgptCheck, calendar: null, checkedAt: null };
      return settingsData();
    }
    if (msg.setup === 'retry') {
      if (meetingsSetup?.agent !== agent || !meetingsSetup.consented) return refused();
      return checkMeetingsSetup(agent, { fetch: true });
    }
    const offered = featuresState().meetings.engines.find((e) => e.id === engine);
    if (!offered || offered.state === 'off-by-terms') return refused();
    return checkMeetingsSetup(agent);
  }
  if (msg.type === 'feature-on' && feature === 'meetings' && msg.on === true && msg.confirmed === true && engine) {
    const why = (reason) => ({ ...refused(), refusedReason: reason });
    const offered = featuresState().meetings.engines.find((e) => e.id === engine);
    if (!offered || (agent !== 'claude' && agent !== 'codex')) return why(`${features.NAMES[engine] || 'That app'} isn't on this computer.`);
    if (offered.state === 'off-by-terms') return why(`${offered.name} can't keep meetings in this version.`);
    if (msg.setup === 'fetch') {
      if (meetingsSetup?.agent !== agent || !meetingsSetup.checked) return why('Check your account again.');
      return checkMeetingsSetup(agent, { fetch: true });
    }
    const unsaved = why("Call.md couldn't save that. Try again.");
    if (agent === 'claude' && !meetingsConsented('claude') && !trySettings({ meetings_consent: { ...(getSettings().meetings_consent || {}), claude: new Date().toISOString() } })) return unsaved;
    const chose = await settingsInvoke(event, { type: 'local-agent', agent });
    if (chose.needsConsent || (getSettings().local_agent || null) !== agent) return unsaved;
    const r = await settingsInvoke(event, { type: 'meetings-job', on: true, assistant: agent });
    if (r.needsConsent || (getSettings().meetings_job || {}).on !== true) return unsaved;
    log('info', 'meetings on, in one step', { via: agent });
    verifyMeetings(agent);
    return { ...settingsData(), chosen: { feature, engine } };
  }
  if (msg.type === 'feature-on') {
    if (feature === 'chat') return settingsInvoke(event, { type: 'answer-here', on: msg.on === true });
    if (feature === 'meetings') {
      const r = await settingsInvoke(event, { type: 'meetings-job', on: msg.on === true });
      if (r.needsConsent) return { ...r, needsConsent: { feature, engine: features.engineId(r.needsConsent.agent), text: r.needsConsent.text } };
      if (msg.on === true) verifyMeetings();
      return { ...r, ...settingsData() };
    }
    if (feature === 'summary') {
      const saved = setSettings({ summary: msg.on === true });
      if (saved.summary === false) tipGone('summary-language');
      return settingsData();
    }
    return refused();
  }
  if (msg.type === 'install-copy' || msg.type === 'install-open') {
    // The install help: the command or page is Call.md's own (lib/features.js INSTALL), never text from the renderer.
    const install = Object.prototype.hasOwnProperty.call(features.INSTALL, engine) && engine !== 'videodb' ? features.INSTALL[engine](process.platform) : null;
    if (!install) return refused();
    if (msg.type === 'install-copy') {
      clipboard.writeText(install.command);
      return { ...settingsData(), copied: { engine } };
    }
    await openWeb(install.url);
    return settingsData();
  }
  if (msg.type === 'meetings-engine-confirm') return featureMessage(event, { type: 'feature-engine', feature: 'meetings', engine, confirmed: true });
  if (msg.type === 'feature-engine' || msg.type === 'engine-consent') {
    const offered = feature && (featuresState()[feature].engines || []).find((e) => e.id === engine);
    if (!offered || offered.state === 'off-by-terms') return refused();
    // Chat asks once before a call's text goes to OpenAI or Anthropic. The summary switches at once:
    // Settings says whose plan it now uses, and VideoDB writes it whenever that engine can't.
    const transcript = feature === 'chat';
    // Upcoming meetings never switches engine silently: a switch from the one in use is confirmed first.
    const current = feature === 'meetings' ? featuresState().meetings.selected : null;
    if (msg.type === 'feature-engine' && feature === 'meetings' && current && current !== engine && !msg.confirmed) {
      return { ...settingsData(), needsConfirm: { feature, from: current, to: engine, account: offered.account || null } };
    }
    if (msg.type === 'engine-consent') {
      // The person agreed once to what this engine reads and where it goes: a call's transcript (chat; the summary never asks), or
      // the calendar (meetings, Claude Code's own one-line consent).
      if (feature === 'meetings') {
        if (agent !== 'claude') return refused();
        if (!trySettings({ meetings_consent: { ...(getSettings().meetings_consent || {}), claude: new Date().toISOString() } })) return refused();
      } else if (engine !== 'videodb' && !saveConsent(agent)) return refused();
      log('info', 'engine agreed', { feature, engine });
    } else if (transcript && engine !== 'videodb' && !answersAgreed(agent)) {
      return { ...settingsData(), needsConsent: { feature, engine, text: askConsent(agent) } };
    }
    if (feature === 'meetings') {
      const r = await settingsInvoke(event, { type: 'local-agent', agent });
      if (r.needsConsent) return { ...r, needsConsent: { feature, engine, text: r.needsConsent.text } };
      if ((getSettings().local_agent || null) !== agent) return refused();
    } else if (feature === 'chat') {
      if (!trySettings({ answer_here_agent: agent })) return refused();
    } else {
      const patch = engine === 'videodb' ? { summary_engine: 'videodb' } : summaryEngines.chooseEngine(agent);
      if (!patch || !trySettings(patch)) return refused();
    }
    log('info', 'engine chosen', { feature, engine });
    if (feature === 'meetings') verifyMeetings(agent);
    return { ...settingsData(), chosen: { feature, engine } };
  }
  if (msg.type === 'engine-fix') {
    if (msg.action === 'check-again') return settingsInvoke(event, { type: 'ask-recheck' });
    if (msg.action === 'connect-calendar' && (agent === 'claude' || agent === 'codex')) return settingsInvoke(event, { type: 'calendar-connect', agent });
    if (msg.action === 'sign-in' && (agent === 'claude' || agent === 'codex') && localFile(agent)) {
      // The agent's own sign-in, in the browser (lib/agent-signin.js); checking until it ends, then checked again.
      const signIn = agentSignIn.start(agent, localFile(agent), { kill: meetingsJob.killTree }).then(async (r) => {
        if (r.reason === 'replaced') return false; // a newer sign-in took its place and reports for both
        log(r.ok ? 'info' : 'warn', 'agent sign-in ended', { agent, ok: r.ok, reason: r.reason || null });
        if (r.ok) {
          signedOutByRun[agent] = false;
          liftMeetingsHolds(agent); // its stop for 'signed out' no longer holds; no other agent's changes
        }
        await checkLocal(agent, { now: true });
        settingsChanged();
        if (appWindow) appWindow.refresh();
        return r.ok;
      });
      if (feature === 'meetings' && msg.setup === 'sign-in') {
        return (await signIn) ? settingsData() : { ...refused(), refusedReason: "Sign-in didn't finish. Try again." };
      }
      return { ...settingsData(), signingIn: { engine } };
    }
    if ((msg.action === 'update' || msg.action === 'sign-in') && (agent === 'claude' || agent === 'codex')) {
      const url = localAgents.fixUrl(msg.action === 'update' ? 'update' : 'signin', agent);
      const opened = url ? await openWeb(url) : false;
      return { ...settingsData(), opened: Boolean(opened) };
    }
    return refused();
  }
  return refused();
}

// The window is closing: the last edits arrive without waiting for an answer.
ipcMain.on('settings', (event, msg) => {
  if (!settingsSender(event) || !msg) return;
  if (msg.type === 'summary-width' && Number.isFinite(msg.width) && msg.width > 0 && msg.width <= 640) {
    summaryWidth = msg.width;
    return;
  }
  if (msg.type === 'prompt-height' && Number.isInteger(msg.height) && msg.height >= 76 && msg.height <= 220) {
    promptHeight = msg.height;
    return;
  }
  // A tab shown (ui/settings.js showTab): only its name from the fixed list, for analytics.
  if (msg.type === 'tab' && typeof msg.tab === 'string') return void track('callmd_page_viewed', { section: 'settings', page_name: `settings_${msg.tab}` });
  if (msg.type !== 'save-now' || !msg.patch) return;
  const patch = typeof msg.patch.coach_prompt === 'string' ? { coach_prompt: msg.patch.coach_prompt } : {};
  if (typeof msg.patch.summary_prompt === 'string') patch.summary_prompt = msg.patch.summary_prompt;
  if (Object.keys(patch).length) saveFromSettings(patch);
});

// ------------------------------------------------------------ setup
//
// Setup is a question on the controls (slot 'setup'), shown in the panel
// above the bar, so the controls are there from the first second. Sign in,
// allow permissions on a Mac, optionally connect an AI app, then Ready.
// It shows on the first run, whenever a console sign-in is asked for (the menu, Settings, the
// round button while signed out), and on a Mac that was never set up and
// lacks a permission. × closes it; the round button brings it back.

// welcome: the Welcome card shows before Connect (decided once per run: only a first start, never after setup was done).
const setup = { step: 0, card: null, includeAI: false, error: null, openedScreen: false, timer: null, welcome: undefined, welcomed: false };

function setupShowing() {
  return Boolean(questions.get('setup'));
}

const BROWSER_OPEN_MS = 5000;
let openingTimer = null;

function showBrowserWait(pending) {
  clearTimeout(openingTimer);
  openingTimer = setTimeout(() => {
    openingTimer = null;
    if (auth.pending !== pending) return;
    refreshSetup();
    updatePill('signin', Q.signInPill({ opening: false }));
  }, BROWSER_OPEN_MS);
}

/** The sign-in question: setup's Connect card for a console sign-in, else the question on the controls. */
function askSignIn({ recording = false } = {}) {
  // Both ways of signing in ask on setup's Connect card (the controls' own question stays in the code for neither).
  if (auth) {
    // A recording start asks just before it creates the pending sign-in.
    if (!auth.pending) {
      queueMicrotask(() => {
        if (auth.pending) askSignIn({ recording });
      });
      return;
    }
    showBrowserWait(auth.pending);
    setPill('signin', null);
    showSetup();
    return;
  }
  setPill('signin', Q.signInPill({ recording, viaConsole: false }));
}

/**
 * CALL_MD_QA_PERMISSIONS names a JSON file ({ "mic": "granted", "screen": "denied" }) that stands in for macOS's
 * answers, so the app check can show what Call.md does without a permission. Development only; no file: both granted.
 */
const QA_PERMISSIONS = process.env.CALL_MD_DEV === '1' && process.env.CALL_MD_QA_PERMISSIONS ? process.env.CALL_MD_QA_PERMISSIONS : null;

/** macOS's answers for the microphone and the screen ('granted', 'denied', 'not-determined', ...); elsewhere nothing to ask. */
function permissionState() {
  if (QA_PERMISSIONS) {
    const qa = store.readJson(QA_PERMISSIONS, {}) || {};
    return { mic: qa.mic || 'granted', screen: qa.screen || 'granted', screenAsked: true };
  }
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
/**
 * Whether Record can record. With capture 0.3.8 or later either permission is enough: the microphone alone records
 * your side ("Mic only"); Screen & System Audio Recording records their side and the screen. An earlier capture
 * program refused any start without the screen permission, so then that one is needed.
 */
const canRecord = (p = permissionState()) => p.screen === 'granted' || (SCREEN_OPTIONAL && p.mic === 'granted');

/** Whether setup shows at launch: signed out with a console sign-in, or a Mac that was never set up and lacks a permission. */
function needsSetup() {
  if (!auth || !recorder) return false;
  if (!auth.status().signedIn) return true;
  // Setup never finished (Reopen after Screen Recording, or signed in from Claude first): it goes on at the step that fits.
  if (!(getSettings().setup || {}).done) return true;
  // Signed in on a Mac that cannot record (canRecord: no permission at all, or no screen with an older capture program):
  // the Permissions card comes back. With one, Record records that side, and the call's own question says so.
  if (!IS_MAC) return false;
  return !canRecord();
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

/**
 * The saved sign-in was only held by another program at launch: once it can be read, everything follows as after signing
 * in (what waited for it is sent, the menu, the window, Settings and setup's card), but it is no new sign-in to report.
 */
function watchHeldSignIn() {
  if (!credentials.held()) return;
  const timer = setInterval(() => {
    const { signedIn } = auth.status(); // looks at the file again
    if (credentials.held()) return;
    clearInterval(timer);
    if (!signedIn) return;
    recorder.signedIn();
    recorder.publish();
    refreshTray(true);
    settingsChanged(); // the window, Settings and setup's card
    connectAfterSignIn();
    setUserProperties();
  }, 2000);
  timer.unref();
}

/** Keep the current card across settings refreshes. Count it on entry so a recording or restart cannot repeat it. */
function setupStepNow() {
  const signedIn = auth.status().signedIn;
  if (!signedIn || setup.step <= 1) {
    const { setup: progress, assistants } = getSettings();
    setup.card = null;
    // Asked once, until Claude or ChatGPT is picked; an app that already reaches VideoDB still needs picking.
    setup.includeAI = !progress?.done && !assistants.setup_offered && assistants.asked.count === 0 &&
      !Card.cardAssistant({ saved: assistants });
    if (!signedIn) return 0;
    if (IS_MAC && !permissionsReady()) return 1;
    if (setup.includeAI && recorder.status === 'idle' && !recorder.m && !counting) {
      setup.card = { id: null, topic: 'calls', from: 'controls' };
      setSettings({ assistants: { setup_offered: true, asked: Card.offered(assistants.asked) } });
    }
  }
  // A selection in Settings while setup is open resolves the pending choice too.
  if (setup.card && Card.cardAssistant({ saved: getSettings().assistants }) !== setup.card.id) setup.card = null;
  return setup.card ? 2 : 3;
}

let setupFlow = null; // setup shown in this run: { at }, for analytics (a flow started once, its length)
let setupPage = null; // the setup card last counted as a page view

/** The setup card, counted as a page view when its step changes (lib/analytics.js). */
function setupPillSeen() {
  const pill = setupPill();
  const page = pill.step === 'welcome' ? 'setup_welcome'
    : pill.step === 0 ? 'setup_connect'
      : pill.step === 1 ? (pill.howto ? 'setup_reopen' : 'setup_permissions')
        : pill.step === 'ai' ? 'setup_ai'
          : pill.text === "You're ready" ? 'setup_ready' : 'setup_almost_ready';
  if (page !== setupPage) {
    setupPage = page;
    track('callmd_page_viewed', { section: 'setup', page_name: page });
  }
  return pill;
}

/** Setup finished one way or another: how, which permissions it had, and how long it took. */
function setupFinishedNow(ending) {
  const p = permissionState();
  track('callmd_flow_completed', { flow_name: 'setup', outcome: 'success', ending, mic: p.mic === 'granted', screen: p.screen === 'granted', ...(setupFlow ? { seconds: (Date.now() - setupFlow.at) / 1000 } : {}) });
  setupPage = null;
}

/**
 * macOS's answers for the microphone and the screen, compared with the last ones analytics saw: each change is an event
 * (allowed, denied, mic only). Mac only; elsewhere there is nothing to ask.
 */
function trackPermissionsNow() {
  if (!IS_MAC || !analytics.enabled()) return;
  const p = permissionState();
  const seen = analytics.remember().permissions || {};
  const norm = (v) => (v ? String(v).replace('-', '_') : 'none');
  for (const [kind, key] of [['microphone', 'mic'], ['screen', 'screen']]) {
    if (p[key] !== seen[key]) track('callmd_permission_changed', { kind, state: norm(p[key]), from_state: norm(seen[key]), mic_only: p.mic === 'granted' && p.screen !== 'granted' });
  }
  if (p.mic !== seen.mic || p.screen !== seen.screen) analytics.remember({ permissions: { mic: p.mic, screen: p.screen } });
}

/**
 * The first card's line about usage data, or null: only while this run really shares it (not off, not in a build that
 * can't send), and only for a new install (an updated Call.md that was never signed in shows the card too).
 */
function usageNote() {
  const before = SETTINGS_AT_LAUNCH || {};
  if (!analytics.enabled() || before.welcomed || before.setup?.done || before.last_version) return null;
  return 'Call.md shares which features are used, never what you record. Change this in Settings.';
}

/** The card for the current step (lib/prompts.js draws nothing here: the widget renders kind 'setup'). */
function setupPill() {
  const step = setup.step;
  const name = INSTALLED ? 'Call.md' : 'Electron'; // the name macOS lists in System Settings (a development run is Electron)
  // Setup done before, and only a permission is missing (lost after an update): the card says Permissions.
  const again = Boolean((getSettings().setup || {}).done) && auth.status().signedIn;
  // One dot per card, including the optional assistant step only on first setup.
  const ai = setup.includeAI ? 1 : 0;
  const perms = IS_MAC ? 1 : 0;
  const base = { kind: 'setup', tag: again ? 'Permissions' : 'Set up Call.md', step, dot: step, steps: again ? 0 : 2 + perms + ai, closable: auth.status().signedIn }; // no × until signed in
  if (setup.welcome) {
    return {
      ...base,
      tag: 'Welcome to Call.md',
      step: 'welcome',
      dot: 0,
      // One line, and signing in straight away: the first card is the Connect step, with no × (nothing to skip to).
      text: 'Notes for every call, without taking them',
      actions: [{ id: 'setup-welcome', label: 'Sign in with VideoDB', primary: true, push: true }],
      fine: usageNote(),
    };
  }
  if (step === 0) {
    const expired = Boolean(auth.status().expired);
    // Onboarding signs in only with "Sign in with VideoDB" (the console's OAuth): one button, the browser does the rest.
    const waiting = auth.pending && Q.signInPill({ setup: true, opening: Boolean(openingTimer) });
    return {
      ...base,
      text: waiting ? waiting.text : expired ? 'Sign in to VideoDB again' : 'Connect your VideoDB account',
      sub: waiting
        ? 'Call.md carries on by itself once you approve it there.'
        : expired
          ? 'Your VideoDB sign-in has ended.'
          : SERVERS.name !== 'production' && CONSOLE_HOST
            ? `Sign in with your account on ${CONSOLE_HOST}.`
            : 'Your recordings and transcripts are kept there.',
      ...(setup.error ? { note: setup.error } : {}),
      actions: waiting
        ? waiting.actions
        : [{ id: 'setup-browser', label: 'Sign in with VideoDB', primary: true, push: true }],
    };
  }
  if (step === 1) {
    const p = permissionState();
    // After Allow for the screen, macOS applies it at the next launch: Reopen. While the microphone is not
    // allowed yet the rows stay, so it can be allowed (and recorded with) without reopening first.
    if (p.screen !== 'granted' && setup.openedScreen && p.mic === 'granted') {
      return {
        ...base,
        text: `macOS needs ${name} to reopen`,
        sub: `Turn on ${name}, then reopen.`,
        howto: true, // Show me: the switch to turn on, drawn
        actions: [
          { id: 'setup-open-screen', label: 'Allow', quiet: true },
          { id: 'setup-reopen', label: `Reopen ${name}`, primary: true },
        ],
      };
    }
    const firstMissing = p.mic !== 'granted' ? 'mic' : p.screen !== 'granted' ? 'screen' : null;
    const row = (id, title, sub, status, asked) => ({
      id,
      title,
      sub,
      done: status === 'granted',
      // Allow either way: macOS's own question when it has not asked yet, else Settings with Call.md listed (openPrivacySettings).
      // One primary button: the Allow of the first permission still missing (the other stays grey). The card has no Record
      // of its own: the bar's Record, right below it, starts the recording.
      action: status === 'granted' ? null : { id: status === 'not-determined' || (id === 'screen' && !asked) ? `setup-${id}` : `setup-open-${id}`, label: 'Allow', ...(id === firstMissing ? { primary: true } : {}) },
    });
    return {
      ...base,
      rows: [row('mic', 'Microphone', 'Your side of the call', p.mic, true), row('screen', 'Screen and system audio', 'Their side, and your screen', p.screen, p.screenAsked)],
      actions: [],
    };
  }
  if (setup.card) return connectPill(setup.card, { ...base, dots: true, step: 'ai', dot: 1 + perms });
  base.dot = 1 + perms + ai;
  // A permission still missing at this step (setup reached it another way): not ready yet, and Record will ask for it.
  if (IS_MAC && !permissionsReady()) {
    return { ...base, text: 'Almost ready', sub: 'Allow the microphone and the screen to record: Record asks for them when you start. After each call, its page opens in your browser.', actions: [], autoClose: SETUP_LAST_MS };
  }
  const record = activeKeys.record ? W.keyLabel(activeKeys.record, process.platform) : '';
  return {
    ...base,
    text: "You're ready",
    // Where recordings are, in the words every screen uses.
    sub: `Press Record${record ? ` or ${record}` : ''} to start. Each call's page opens when it ends.`,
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
  if (showing) updatePill('setup', setupPillSeen());
  else setPill('setup', setupPillSeen());
  watchPermissions();
  if (!showing) log('info', 'setup shown', { step: setup.step });
  if (!showing && !setupFlow) {
    setupFlow = { at: Date.now() };
    track('callmd_flow_started', { flow_name: 'setup', again: Boolean((getSettings().setup || {}).done) });
  }
}

/** Something changed (sign-in, a permission): the card follows, and moves on when its step is done. */
function refreshSetup() {
  if (!setupShowing() || !auth) return;
  // Signed in another way while the Welcome card shows (Claude, the API): setup moves on past it.
  if (setup.welcome && auth.status().signedIn) setup.welcome = false;
  const next = setupStepNow();
  if (setup.step === 1 && next > 1) pushState(); // Clear the bar's missing-permission label alongside the card.
  // A permission that was missing again is back: the card goes, with nothing more to set up.
  if (next === 3 && setup.step === 1 && (getSettings().setup || {}).done) {
    setup.step = 0;
    setPill('setup', null);
    flash({ kind: 'hint', tag: NAME, text: 'Permissions are back. Ready to record.', ms: 6000 });
    return;
  }
  if (next !== setup.step) {
    setup.step = next;
    setup.error = null;
    watchPermissions();
  }
  updatePill('setup', setupPillSeen());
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
      trackPermissions();
      refreshSetup();
      watchPermissions();
    }
  }, 1500);
  setup.timer.unref();
}

const SETUP_LAST_MS = 8000; // how long the last setup card stays

/**
 * Get started (lib/education.js) is offered half a second after setup is really done (the last card gone, closed by
 * itself or with ×), so a Call.md window already open shows it too. offerGetStarted checks it's wanted and quiet.
 */
const GET_STARTED_AFTER_SETUP_MS = 500;
function offerGetStartedSoon() {
  setTimeout(() => {
    try {
      offerGetStarted();
    } catch (error) {
      log('warn', 'could not offer Get started', { error: String(error) });
    }
  }, GET_STARTED_AFTER_SETUP_MS);
}

function finishSetup() {
  const saved = trySettings({ setup: { done: true } });
  if (saved) offerGetStartedSoon();
  setup.step = 0;
  setup.error = null;
  setPill('setup', null);
  // Done only once saved: otherwise setup comes back at the next launch, and is not counted as finished.
  if (!saved) return;
  log('info', 'setup done');
  setupFinished('ready');
}

/** × on the setup card: it goes; a sign-in that waited for it is called off, as Cancel did. */
function closeSetup() {
  setup.welcome = false;
  setup.card = null;
  // Closing Ready finishes setup, so it does not come back at every launch.
  ui('setup', 'close');
  if (auth.status().signedIn && setup.step === 3 && trySettings({ setup: { done: true } })) {
    setupFinished('closed');
    offerGetStartedSoon();
  }
  setPill('setup', null);
  clearInterval(setup.timer);
  if (auth.pending && !auth.status().signedIn) cancelSignIn();
}

/** The setup card's buttons (onPillAction). */
const SETUP_ACTIONS = {
  'setup-welcome': 'welcome_sign_in', 'setup-cancel': 'cancel', 'setup-mic': 'allow_mic', 'setup-screen': 'allow_screen', 'setup-open-mic': 'open_mic_settings',
  'setup-open-screen': 'open_screen_settings', 'setup-reopen': 'reopen', 'setup-record': 'record', 'setup-done': 'done', 'setup-ai-skip': 'ai_skip', 'setup-ai-continue': 'ai_done',
};
function setupAction(id) {
  const ai = /^setup-ai-connect-(claude|chatgpt)$/.exec(id);
  const action = id === 'setup-browser' ? (auth.pending ? 'open_again' : 'sign_in') : ai ? 'ai_connect' : SETUP_ACTIONS[id];
  if (action) ui('setup', action, ai ? { assistant: ai[1] } : {});
  if (id === 'setup-browser') {
    setup.error = null;
    startSignIn({ from: 'setup' });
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
  if (id === 'setup-record') {
    // Starting with one permission skips the remaining setup steps.
    setup.step = 0;
    const saved = trySettings({ setup: { done: true } });
    setPill('setup', null);
    if (saved) {
      log('info', 'setup done, recording with one permission');
      setupFinished('record_with_one_permission');
    }
    return recordAction('setup');
  }
  if (id === 'setup-done') return finishSetup();
  if (id === 'setup-welcome') {
    // Sign in with VideoDB on the Welcome card: the browser opens, and the card goes on to "Finish signing in".
    setup.welcome = false;
    setup.error = null;
    startSignIn({ from: 'setup' });
    return showSetup();
  }
  return null;
}

// ------------------------------------------------------------ hotkeys

/** The shortcuts that are registered right now (the saved ones, or the defaults when a saved one is taken). */
let activeKeys = { record: '', stop: '', minimise: '' };
/** Why a saved shortcut is not the one registered: 'taken', 'invalid', 'same' or null. */
let keyProblems = { record: null, stop: null, minimise: null };
let capturingKeys = false;

/** The record shortcut does what the round button does: record, pause or resume. */
function onRecordKey() {
  tipDone('shortcut');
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
  const problems = { record: null, stop: null, minimise: null };
  const next = { record: '', stop: '', minimise: '' };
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
    ['minimise', () => {
      if (widgetShown() && live(recorder.status)) sendWidget({ type: 'toggle-minimise' });
    }],
  ]) {
    if (name === 'minimise' && !live(lastStatus)) continue;
    const accel = saved[name];
    const problem = Object.values(next).some(key => sameShortcut(accel, key, process.platform)) ? 'same' : tryBind(accel, fn);
    if (!problem) {
      next[name] = accel;
      continue;
    }
    if (problem === 'empty') continue;
    problems[name] = problem;
    if (fallback && !sameShortcut(accel, defaults[name], process.platform) && !Object.values(next).some(key => sameShortcut(defaults[name], key, process.platform)) && !tryBind(defaults[name], fn)) {
      next[name] = defaults[name];
    }
  }
  activeKeys = next;
  keyProblems = problems;
  capturingKeys = false;
  if (Object.values(problems).some(Boolean)) log('warn', 'hotkeys', { problems, active: activeKeys });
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
    fs.rmSync(P.userPath(L.calendar), { force: true });
    const doc = store.readJson(L.upcoming, null);
    if (!doc || doc.source !== 'google') return;
    const kept = (Array.isArray(doc.events) ? doc.events : []).filter((e) => e && e.from !== 'google');
    if (kept.length) store.writeJson(L.upcoming, { ...S.upcomingDoc(kept), generated_at: doc.claude_at || doc.generated_at });
    else fs.rmSync(P.userPath(L.upcoming), { force: true });
    log('info', 'removed the Google Calendar list from an earlier build', { kept: kept.length });
  } catch (error) {
    log('warn', 'could not remove the Google Calendar connection from an earlier build', { error: String((error && error.message) || error).slice(0, 200) });
  }
}

// ------------------------------------------------- meetings from the assistant

/** Saves checked meetings as upcoming.json, which the reminders and call names read. source: 'codex', 'claude', 'skill'. */
/** The meetings list, from a good read; calendar: false (no calendar now) empties it until a good read replaces it. */
function saveMeetings(events, source, { calendar = true, readFrom } = {}) {
  if (!calendar) {
    store.writeJson(L.upcoming, { ...S.upcomingDoc([], { source }), calendar: false });
  } else {
    const now = Date.now();
    const previous = store.readJson(L.upcoming, {});
    const prevEvents = S.normalizeUpcoming(previous, 0);
    if (prevEvents.length && typeof loadReminders === 'function') loadReminders(prevEvents);
    const merged = S.mergeUpcoming(previous, events, { source, now, readFrom });
    store.writeJson(L.upcoming, S.upcomingDoc(merged, { source, now }));
    if (!prevEvents.length && typeof loadReminders === 'function') loadReminders(merged);
  }
  setTimeout(checkReminders, 300);
}

/**
 * The inbox a skill writes (upcoming-input.json): checked, saved, and removed whatever it held. Logged without titles.
 * Taken only once it has been still for a moment (a skill may still be writing it), by renaming it first, so it is read
 * once; a file Windows holds open is left for the next look. Never throws: it runs at launch.
 */
const INBOX_STILL_MS = 1500;
let inboxRetry = null;
function takeMeetingsInbox() {
  const inbox = path.join(DATA, 'upcoming-input.json');
  const taking = `${inbox}.taking`;
  let text;
  try {
    const st = fs.lstatSync(P.userPath(inbox));
    if (!st.isFile()) return void fs.rmSync(P.userPath(inbox), { force: true, recursive: true });
    const age = Date.now() - st.mtimeMs;
    if (age < INBOX_STILL_MS) {
      clearTimeout(inboxRetry);
      inboxRetry = setTimeout(takeMeetingsInbox, INBOX_STILL_MS - age + 100);
      return;
    }
    fs.renameSync(P.userPath(inbox), P.userPath(taking));
    text = fs.readFileSync(P.userPath(taking), 'utf8');
  } catch {
    return; // nothing there, or held: the next look takes it
  } finally {
    try {
      fs.rmSync(P.userPath(taking), { force: true });
    } catch {
      // held: removed with the next one
    }
  }
  const r = meetingsJob.checkAnswer(text);
  if (!r.ok) return void log('warn', 'the meetings a skill left could not be used', { reason: r.reason });
  saveMeetings(r.events, 'skill');
  setSettings({ meetings_job_status: { at: new Date().toISOString(), ok: true, calendar: r.calendar, count: r.events.length, via: 'skill' } });
  log('info', 'meetings from a skill', { count: r.events.length });
  settingsChanged();
}

let meetingsJobSince = 0;
let meetingsFirstTimer = null; // the first run, a minute after launch or turning it on
/** For Settings › Assistants: the switch, the assistants and the status line (ui/settings-ask.js). */
function meetingsJobState(s = getSettings()) {
  const job = { ...(s.meetings_job || {}), assistant: meetingsAgent(s), status: s.meetings_job_status || null, running: Boolean(meetingsJobRun), assistants: meetingsJob.assistants() };
  return { ...job, line: meetingsJob.statusLine(job), calendar: meetingsCalendar(job) };
}
/**
 * Whether the meetings agent has a calendar: for Claude Code, `claude mcp list` says so before any run (no calendar
 * server there is a no; one there defers to its last run); else that agent's last run. With none, Claude Code's
 * account (claude auth status) goes with it, for Settings' ⓘ only: the account the calendar must be connected in.
 */
function meetingsCalendar(job) {
  if (job.assistant === 'claude') checkClaudeMcp(); // at most every 5 minutes, never during a recording
  const ran = meetingsJob.calendarConnected(job);
  const listed = job.assistant === 'claude' && claudeMcpCheck.checkedAt ? Boolean(claudeMcpCheck.calendar) : null;
  const connected = listed === false ? false : ran !== null ? ran : listed;
  const account = job.assistant === 'claude' && connected === false ? localChecks.claude.account || null : null;
  return { connected, agent: job.assistant, ...(account ? { account } : {}) };
}
let meetingsJobRun = null;
/** Every few minutes: whether a run is due (lib/meetings-job.js due); never during a recording. */
// The sync's own state (lib/meetings-sync.js): backoff, pause, budget and the last manual check. Kept in settings so a
// limit or a budget survives a restart; it holds times and a reason only, never a title or an account.
let meetingsTimer = null;
let meetingsRunTrigger = null; // what started the run under way (logged and shown), or null
let meetingsQueuedManual = false; // Check now during a recording: it is tried when the recording ends
let meetingsWasOnline = true;
let meetingsResetTime = {}; // each agent's usage limit reset clock (patch 6), shown while paused; memory only
// This process's paid reads by a monotonic clock, so moving the wall clock forward can't age the budget out.
const meetingsMono = { auto: [], manual: [] };
const AUTO_TRIGGERS = new Set(['launch', 'cadence', 'baseline', 'pre-meeting', 'window', 'wake', 'network', 'after-recording']);
const meetingsSyncState = (s = getSettings()) => meetingsSync.full(s.meetings_sync || {});
/** The sync's state, written whole (settings deep-merge objects: a field left out would keep an old hold forever). */
const writeSync = (sync) => trySettings({ meetings_sync: meetingsSync.full(sync) });
function meetingsInputs(s = getSettings(), event = null) {
  const job = s.meetings_job || {};
  const agent = meetingsAgent(s);
  const st = s.meetings_job_status?.via === agent ? s.meetings_job_status : null;
  const at = st ? Date.parse(st.at) : NaN;
  const success = st?.lastSuccess?.at ? Date.parse(st.lastSuccess.at) : NaN;
  const sync = meetingsSyncState(s);
  return {
    agent,
    on: job.on === true && meetingsConsented(agent, s) && (job.configured ? !job.needsSetup : true),
    recording: Boolean(recorder && (recorder.m || recorder.startPromise)),
    running: Boolean(meetingsJobRun || meetingsVerifying), // a verification leads to a read: busy too
    setup: Boolean(meetingsSetup),
    since: meetingsJobSince,
    // The last try: a finished run, or a reserved read (a configured job may skip its read after checking).
    lastTry: Math.max(Number.isFinite(at) ? at : 0, sync.lastTry || 0, sync.lastAttempt || 0),
    lastSuccessAt: Number.isFinite(success) ? success : 0,
    events: upcomingMeetings(s),
    sync,
    event,
  };
}
/**
 * Every paid read is reserved here, when it is sent (timer, events, Check now, setup, turning meetings on): the sync's
 * gates and budget, and nothing goes unless the reservation was saved first (fail closed). kind: 'auto' for the
 * timer's and events' triggers, else 'manual' (its own cap: one a minute, ten an hour).
 */
function reserveMeetingsRead(kind, agent) {
  const r = meetingsSync.reserve(meetingsSyncState(), kind, Date.now(), { mono: meetingsMono, monoNow: performance.now(), agent });
  if (!r.ok) return r;
  if (!writeSync(r.sync)) return { ok: false, why: 'unsaved' };
  meetingsMono[kind].push(performance.now());
  return r;
}
/** A finished read, a setup's too: the sync's holds from its reason (lib/meetings-sync.js afterRun), the state whole. */
function noteMeetingsOutcome(st, trigger) {
  const reset = st.reason === 'limit' ? meetingsResetTime[st.via] : null;
  if (st.reason !== 'limit') delete meetingsResetTime[st.via];
  writeSync(meetingsSync.afterRun(meetingsSyncState(), { ok: st.ok !== false, calendar: st.calendar, reason: st.reason, resetAt: meetingsSync.resetAt(reset), via: st.via }));
  log('info', 'meetings sync', { trigger, outcome: st.ok === false ? st.reason || 'failed' : st.calendar === false ? 'no-calendar' : 'ok', count: st.ok !== false && st.calendar ? st.count : null });
}
/** An agent's stops lift when what caused them may have changed: its sign-in, turning it on. A usage limit stays. */
function liftMeetingsHolds(agent) {
  writeSync(meetingsSync.unblock(meetingsSyncState(), Date.now(), agent));
  armMeetingsTimer();
}
/**
 * Starts a run for a trigger; a configured job is verified first, as before. The trigger goes with it to dispatch,
 * where the read is reserved (automatic or asked-for budget); anything that calls the job directly is asked-for.
 */
function startMeetingsRun(agent, trigger) {
  const s = getSettings();
  // An automatic check begun counts for the cooldown even when it ends before reading (an account still unknown).
  if (AUTO_TRIGGERS.has(trigger) && !writeSync({ ...meetingsSyncState(s), lastAttempt: Date.now() })) return;
  meetingsRunTrigger = trigger; // shown while it runs
  const job = s.meetings_job || {};
  const run = job.configured ? verifyMeetings(agent, null, true, trigger) : meetingsReady(agent) ? runMeetingsJob(agent, null, trigger) : Promise.resolve(false);
  Promise.resolve(run).catch(() => {}).finally(() => {
    if (meetingsRunTrigger === trigger && !meetingsJobRun && !meetingsVerifying) meetingsRunTrigger = null;
    armMeetingsTimer();
  });
  settingsChanged();
}
/**
 * The sync's one timer: re-armed whenever any run settles (runMeetingsJob), on window open, wake, network change, the
 * end of a recording and a change of holds. Due but held (a recording, a setup, a run under way): looked at again in
 * a minute, never spun.
 */
function armMeetingsTimer(delay = null) {
  clearTimeout(meetingsTimer);
  let ms = delay;
  if (ms === null) {
    const plan = meetingsSync.nextRun(meetingsInputs());
    const at = plan.nextAt ? Date.parse(plan.nextAt) - Date.now() : 5 * 60 * 1000;
    ms = at > 1000 ? Math.min(at, 5 * 60 * 1000) : meetingsSync.SYNC.BLOCKED_RETRY_MS;
    const i = meetingsQueuedManual ? meetingsInputs() : null;
    if (i && !i.recording && !i.running && !i.setup) ms = 1000; // a queued Check now goes once what held it settles
  }
  meetingsTimer = setTimeout(() => meetingsJobTick(), ms);
  meetingsTimer.unref?.();
}
/** The timer, or an event ('window' | 'wake' | 'network' | 'after-recording'): runs what is due, then re-arms. */
function meetingsJobTick(event = null) {
  try {
    const i = meetingsInputs(getSettings(), event);
    // A check queued by Check now is tried once nothing holds it (reserve decides): before what else is due.
    if (meetingsQueuedManual && !i.recording && !i.running && !i.setup) {
      meetingsQueuedManual = false;
      if (i.on) return startMeetingsRun(i.agent, 'manual');
    }
    if (!meetingsJob.allowed(i.agent) || !meetingsReadyOrConfigured(i.agent)) return;
    const plan = meetingsSync.nextRun(i);
    if (plan.due) return startMeetingsRun(i.agent, plan.trigger);
  } finally {
    armMeetingsTimer();
  }
}
const meetingsReadyOrConfigured = (agent, s = getSettings()) => ((s.meetings_job || {}).configured ? true : meetingsReady(agent));
/** Network back: a cheap look at net.online every 15 s (no read), so an outage between checks is seen. */
function watchMeetingsNetwork() {
  setInterval(() => {
    const online = net.online !== false;
    if (online && !meetingsWasOnline) {
      meetingsJobTick('network');
      if (DELETE_ENABLED) recorder?.deletes?.retry();
    }
    meetingsWasOnline = online;
  }, 15 * 1000).unref();
}

/**
 * One run: the person's own assistant reads its connected calendar (read only) and answers in a fixed shape; the
 * answer is checked and saved. A failure is recorded quietly for Settings' "Last updated" line, never a card.
 */
const MEETINGS_FOLDER_PREFIX = meetingsJob.FOLDER_PREFIX;
let meetingsJobFolder = null; // the run under way's folder, which the launch sweep keeps
/** At launch: the assistants' working folders an earlier Call.md couldn't remove (lib/meetings-job.js sweepFolders). */
function sweepMeetingsFolders() {
  let work = null;
  try {
    work = P.workFolder(DATA);
  } catch {
    // no private folder: nothing in it to remove
  }
  let swept = 0;
  for (const tmp of new Set([os.tmpdir(), work])) if (tmp) swept += meetingsJob.sweepFolders({ tmp, keep: meetingsJobFolder });
  if (swept) log('info', 'old working folders removed', { count: swept });
}

let meetingsJobStop = null; // stops the run under way (stopAgentRuns)
const PROVIDER_LIMITS = new Set(['limit', 'rate limit']);
function runMeetingsJob(assistant, setup = null, trigger = null) {
  if (!meetingsJob.allowed(assistant)) return Promise.resolve(false);
  // A setup fetch needs its own result. The caller waits for the previous job before verifying.
  if (meetingsJobRun) return setup ? Promise.resolve('busy') : meetingsJobRun;
  const status = (fields) => {
    const next = { at: new Date().toISOString(), via: assistant, reason: null, calendar: null, count: null, calendarAccount: null, lastSuccess: null, ...fields };
    if (setup) {
      // Saved whole if it succeeds (checkMeetingsSetup): a good read, so no calendar is no longer missing, written out
      // (settings deep-merge: a field left out would keep the last status's), and it is the last success.
      next.calendarMissing = next.ok ? next.calendar === false : false;
      if (next.ok && next.calendar) next.lastSuccess = { at: next.at, count: next.count, calendar_account: next.calendarAccount || null };
      setup.status = next;
      // A usage or rate limit is the provider's fact: it holds that agent, a re-setup of the working one included.
      // Anything else a setup finds counts only once it succeeds, so a trial never changes the working calendar.
      if (PROVIDER_LIMITS.has(next.reason)) noteMeetingsOutcome(next, 'setup');
      return;
    }
    const prev = getSettings().meetings_job_status;
    // The last good read, always kept (Updated {time} is its age): this one when it read a calendar, else the one before.
    // No calendar stays known through later failures (an offline retry) until a good read: calendarMissing.
    next.calendarMissing = next.ok ? next.calendar === false : prev?.via === assistant && prev.calendarMissing === true;
    if (next.ok && next.calendar) next.lastSuccess = { at: next.at, count: next.count, calendar_account: next.calendarAccount || null };
    else if (prev?.via === assistant) next.lastSuccess = prev.lastSuccess ? { at: prev.lastSuccess.at || prev.lastSuccess.updatedAt, count: prev.lastSuccess.count ?? null, calendar_account: prev.lastSuccess.calendar_account || null } : prev.ok && prev.calendar ? { at: prev.at, count: prev.count, calendar_account: prev.calendarAccount || null } : null;
    setSettings({ meetings_job_status: next });
    noteMeetingsOutcome(next, trigger || 'manual');
  };
  if (!meetingsJob.findProgram(assistant)) {
    status({ ok: false, reason: 'not found' });
    return Promise.resolve(false);
  }
  // The paid read: reserved first, whoever asked (fail closed when it can't be saved).
  const kind = !setup && AUTO_TRIGGERS.has(trigger) ? 'auto' : 'manual';
  const held = reserveMeetingsRead(kind, assistant);
  if (!held.ok) {
    log('info', 'meetings read held', { trigger: setup ? 'setup' : trigger || 'manual', why: held.why });
    if (setup) setup.status = { at: new Date().toISOString(), via: assistant, ok: false, reason: held.why === 'paused' ? 'limit' : 'busy' };
    return Promise.resolve(false);
  }
  const stop = new AbortController();
  meetingsJobStop = stop;
  if (setup) setup.stop = stop;
  let folder = null;
  // Removed once nothing works in it (ask resolves after Codex has exited), with retries for a Windows that still
  // holds it a moment; what is left (a quit during a run, too) is swept at the next launch (sweepMeetingsFolders).
  const tidy = async () => {
    if (!folder) return;
    const gone = folder;
    folder = null;
    if (meetingsJobFolder === gone) meetingsJobFolder = null;
    try {
      await fs.promises.rm(P.userPath(gone), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      log('warn', 'the meetings run folder could not be removed', { error: String(error && error.code) });
    }
  };
  meetingsJobRun = new Promise((resolve) => {
    const askedAt = Date.now();
    const lookbackMs = typeof S !== 'undefined' && Number.isFinite(S.LATE_REMINDER_MS) ? S.LATE_REMINDER_MS : 5 * 60 * 1000;
    const readFrom = askedAt - lookbackMs;
    // Every way it ends saves a status (but a stop, which runs again later) and removes its folder.
    const failed = (reason) => {
      tidy();
      status({ ok: false, reason });
      log('warn', 'the meetings run did not finish', { via: assistant, reason });
      resolve(false);
    };
    const stopped = (why) => {
      tidy();
      log('info', 'the meetings run stopped', { via: assistant, why });
      resolve(setup && why === 'recording' ? 'recording' : false);
    };
    // The answer, however it came: checked, then saved.
    const useAnswer = (r) => {
      if (setup && r.resetTime) setup.resetTime = r.resetTime;
      if (!r.ok) {
        meetingsResetTime[assistant] = r.resetTime || null; // for the paused tooltip only: in memory, never saved or logged
        status({ ok: false, reason: r.reason });
        log('warn', 'the meetings run gave an answer that could not be used', { via: assistant, reason: r.reason });
        return resolve(false);
      }
      if (r.calendar) {
        if (setup) {
          setup.events = r.events;
          setup.readFrom = readFrom;
        } else {
          try {
            saveMeetings(r.events, assistant, { readFrom });
          } catch {
            return failed('failed');
          }
        }
      } else if (!setup) {
        // No calendar now: the list kept goes, and stays gone through later failures, until a good read.
        try {
          saveMeetings([], assistant, { calendar: false });
        } catch {
          log('warn', 'the meetings list could not be cleared'); // upcomingMeetings' status check still hides it
        }
      }
      status({ ok: true, calendar: r.calendar, count: r.events.length, calendarAccount: r.calendarAccount || null });
      log('info', 'meetings from the assistant', { via: assistant, calendar: r.calendar, count: r.events.length });
      resolve(true);
    };
    try {
      folder = fs.mkdtempSync(P.userPath(path.join(P.workFolder(DATA), MEETINGS_FOLDER_PREFIX)));
      meetingsJobFolder = folder;
      // Codex over ACP (lib/acp.js), as Answer in Call.md: read-only mode in an empty folder, every permission it asks
      // for refused, its own connectors kept (the calendar is read through one), stopped by a recording or a quit.
      if (assistant === 'codex' && meetingsJob.usesAcp()) {
        const agent = acp.adapterFor('codex', { ownTools: true });
        if (agent.reason) return failed(agent.reason === 'not found' ? 'not found' : 'failed');
        acp
          .ask({
            agent,
            folder,
            prompt: meetingsJob.prompt(askedAt, { jsonOnly: true }),
            signal: stop.signal,
            limitMs: meetingsJob.RUN_LIMIT_MS,
            recording: () => Boolean(recorder && (recorder.m || recorder.startPromise)),
            fork: acp.utilityFork(utilityProcess),
            // Provider error text can quote calendar results.
            log: (level, message, { ok, reason, stage, exitCode, refused } = {}) => log(level, message, { ok, reason, stage, exitCode, refused }),
          })
          .then((r) => {
            if (stop.signal.aborted) return stopped(String(stop.signal.reason || 'stopped'));
            if (!r.ok) {
              const reason = meetingsJob.acpReason(r.reason);
              return reason ? failed(reason) : stopped(r.reason); // busy, a recording: it runs again later
            }
            tidy();
            useAnswer(meetingsJob.checkAnswer(meetingsJob.answerFromText(r.text)));
          }, () => failed('failed'));
        return;
      }
      const file = meetingsJob.findProgram(assistant);
      if (!file) return failed('not found');
      const schemaFile = path.join(folder, 'answer-schema.json');
      const outFile = path.join(folder, 'answer.json');
      // The command starts in an empty folder. Keep its input and output beside it.
      const cwd = fs.mkdtempSync(P.userPath(path.join(folder, 'work-')));
      if (assistant === 'codex') fs.writeFileSync(P.userPath(schemaFile), JSON.stringify(meetingsJob.ANSWER_SCHEMA));
      const [cmd, args] = meetingsJob.command(assistant, file, { schemaFile, outFile, folder: cwd, now: askedAt });
      let ended = false;
      let limit;
      const child = meetingsJob.runProgram(cmd, args, { cwd }, (error, stdout, stderr) => {
        if (ended) return;
        ended = true;
        clearTimeout(limit);
        if (assistant === 'claude') {
          tidy();
          return useAnswer(meetingsJob.claudeAnswer(stdout, { error, stderr, calendarHealth: claudeMcpCheck.calendar }));
        }
        let answer = '';
        try {
          answer = fs.readFileSync(P.userPath(outFile), 'utf8');
        } catch {
          answer = '';
        }
        tidy();
        if (error && !answer) return failed(/login|auth|sign/i.test(String(error.message)) ? 'signed out' : 'failed');
        useAnswer(meetingsJob.checkAnswer(answer));
      });
      if (child && child.stdin) child.stdin.end();
      // An inherited pipe can delay close indefinitely. Settle once and ignore any late answer.
      const terminate = () => {
        if (ended) return;
        ended = true;
        clearTimeout(limit);
        meetingsJob.killTree(child);
        if (stop.signal.aborted) stopped(String(stop.signal.reason || 'stopped'));
        else failed('took too long');
      };
      limit = setTimeout(terminate, meetingsJob.RUN_LIMIT_MS);
      stop.signal.addEventListener('abort', terminate, { once: true });
    } catch (error) {
      failed(error && error.code === 'EINVAL' ? 'not runnable' : 'failed');
    }
  }).finally(() => {
    if (meetingsJobStop === stop) meetingsJobStop = null;
    meetingsJobRun = null;
    settingsChanged();
    armMeetingsTimer(); // every run, whoever started it (setup, Check now, turning on), re-arms the one timer
  });
  return meetingsJobRun;
}

/**
 * Stops what runs the person's own agent: an answer (Answer in Call.md) and the meetings job. When a recording starts
 * (Codex never competes with a call) and when Call.md quits (nothing of it outlives the app).
 */
function stopAgentRuns(why) {
  if (askHereRun) askHereRun.abort(why);
  if (meetingsJobStop) meetingsJobStop.abort(why);
}

const reminderMemory = createReminderMemory({ log });
// A reminder is handled per occurrence (id@start) as soon as it appears. Explicit skips stay keyed by event id.
function loadReminders(events, { tries = 1 } = {}) {
  const file = path.join(DATA, 'reminders.json');
  // One look only: this runs every few seconds, also during a call, and must not keep Mute, Pause or Stop waiting.
  const raw = store.readJsonHeld(file, { tries });
  // held: another program has the file just now. Nothing may be written over it, and no reminder shows on a guess.
  // Refused for minutes, it counts as missing.
  if (raw === store.READ_BUSY && !reminderMemory.refused()) return { handled: {}, skipped: [], skippedAt: {}, held: true };
  if (raw !== store.READ_BUSY) reminderMemory.answered();
  if (!raw || typeof raw !== 'object') {
    const kept = reminderMemory.withUnsaved({ handled: {}, skippedAt: {} });
    return { ...kept, skipped: Object.keys(kept.skippedAt) };
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let known = Array.isArray(events) ? events : null;
  let hasUpcoming = Array.isArray(events);
  if (!known && typeof L !== 'undefined' && L?.upcoming) {
    const doc = store.readJson(L.upcoming, null);
    if (doc && (Array.isArray(doc) || Array.isArray(doc.events))) {
      hasUpcoming = true;
      known = S.normalizeUpcoming(doc, 0);
    }
  }
  const byId = new Map((known || []).map((e) => [e.id, e]));
  const rawHandled = raw.handled && typeof raw.handled === 'object' ? raw.handled : {};
  const handled = {};
  let dirty = false;
  for (const [key, at] of Object.entries(rawHandled)) {
    if (!Number.isFinite(at) || at <= cutoff) {
      dirty = true;
      continue;
    }
    if (raw.version === 2 && S.isReminderKey(key)) {
      handled[key] = Math.max(handled[key] || 0, at);
    } else if (byId.has(key)) {
      const occ = S.reminderKey(byId.get(key));
      handled[occ] = Math.max(handled[occ] || 0, at);
      dirty = true;
    } else if (S.isReminderKey(key)) {
      handled[key] = Math.max(handled[key] || 0, at);
      if (raw.version !== 2) dirty = true;
    } else if (hasUpcoming) {
      dirty = true;
    } else {
      handled[key] = at;
    }
  }
  const skippedAt = {};
  if (raw.skippedAt && typeof raw.skippedAt === 'object') {
    for (const [id, at] of Object.entries(raw.skippedAt)) {
      if (id && Number.isFinite(at) && at > cutoff) skippedAt[id] = at;
      else dirty = true;
    }
  }
  if (Array.isArray(raw.skipped)) {
    for (const id of raw.skipped) {
      if (typeof id !== 'string' || !id || Object.hasOwn(skippedAt, id)) continue;
      let at = Number.isFinite(rawHandled[id]) ? rawHandled[id] : 0;
      if (!at) {
        for (const [k, v] of Object.entries(rawHandled)) {
          if (Number.isFinite(v) && k.startsWith(`${id}@`) && v > at) at = v;
        }
      }
      if (at > cutoff) {
        skippedAt[id] = at;
        if (!raw.skippedAt || !Object.hasOwn(raw.skippedAt, id)) dirty = true;
      } else {
        dirty = true;
      }
    }
  }
  if (hasUpcoming && raw.version !== 2) dirty = true;
  if (dirty && (hasUpcoming || raw.version === 2)) {
    try {
      store.writeJson(file, { version: 2, handled, skipped: Object.keys(skippedAt), skippedAt });
    } catch {
      // Keep the in-memory view if disk write fails during a read.
    }
  }
  const all = reminderMemory.withUnsaved({ handled, skippedAt }); // handled while the file couldn't be saved: with its next write
  return { ...all, skipped: Object.keys(all.skippedAt) };
}

function markHandled(target, skip = false) {
  const now = Date.now();
  const doc = typeof L !== 'undefined' && L?.upcoming ? store.readJson(L.upcoming, null) : null;
  const hasUpcoming = Boolean(doc && (Array.isArray(doc) || Array.isArray(doc.events)));
  const known = hasUpcoming ? S.normalizeUpcoming(doc, 0) : [];
  const byId = new Map(known.map((e) => [e.id, e]));
  const { handled, skippedAt, held } = loadReminders(hasUpcoming ? known : undefined, { tries: 5 }); // a click or a shown reminder: worth a moment
  if (held) return; // it may show once more; the ones handled before stay handled
  let id = null;
  let occ = null;
  if (target && typeof target === 'object') {
    id = target.id ? String(target.id) : null;
    if (id && target.start) occ = S.reminderKey(id, target.start);
  } else if (typeof target === 'string' && target) {
    if (byId.has(target)) {
      id = target;
      occ = S.reminderKey(byId.get(target));
    } else if (S.isReminderKey(target)) {
      occ = target;
      id = target.replace(/@[^@]+$/, '');
    } else {
      id = target;
      const openEvent = typeof questions !== 'undefined' ? questions.get('reminder')?.event : null;
      if (openEvent && openEvent.id === id && openEvent.start) occ = S.reminderKey(openEvent);
    }
  }
  const nextHandled = occ ? { ...handled, [occ]: now } : { ...handled };
  const nextSkippedAt = skip && id ? { ...skippedAt, [id]: now } : { ...skippedAt };
  const allMigrated = Object.keys(nextHandled).every((k) => S.isReminderKey(k));
  try {
    store.writeJson(path.join(DATA, 'reminders.json'), {
      ...(allMigrated ? { version: 2 } : {}),
      handled: nextHandled,
      skipped: Object.keys(nextSkippedAt),
      skippedAt: nextSkippedAt,
    });
    reminderMemory.saved();
  } catch {
    reminderMemory.keep({ handled: nextHandled, skippedAt: nextSkippedAt }); // a reminder still shows, and only once
  }
}

/**
 * The meetings list everything uses: reminder cards, call naming, the recorder, the Calls window. An engine's list only
 * while it is the one on. Once that engine reports no calendar the list is gone (saveMeetings writes it empty, marked
 * calendar: false) until a good read replaces it, whatever fails in between; the status check covers an older list.
 */
function upcomingMeetings(settings = getSettings()) {
  const doc = store.readJson(L.upcoming, {});
  if (['codex', 'claude'].includes(doc?.source)) {
    const job = settings.meetings_job;
    if (!job?.on || job.needsSetup || doc.source !== meetingsAgent(settings)) return [];
    const st = settings.meetings_job_status;
    if (doc.calendar === false || (st && st.via === doc.source && (st.calendarMissing === true || (st.ok !== false && st.calendar === false)))) return [];
  }
  return S.activeUpcoming(doc);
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
  if (open && !Q.reminderLive(open, now)) {
    log('info', 'reminder card', { shows: null, reason: 'expired' });
    setPill('reminder', null);
  }
  const settings = getSettings();
  const events = upcomingMeetings(settings); // a list gone stale (no calendar now) raises no reminder cards
  // and takes back one showing for a meeting no longer in it or moved to another start time
  const still = questions.get('reminder');
  if (still && still.eventId) {
    const stillKey = still.event ? S.reminderKey(still.event) : null;
    const match = events.find((e) => (stillKey ? S.reminderKey(e) === stillKey : e.id === still.eventId));
    if (!match) {
      const moved = events.some((e) => e.id === still.eventId);
      log('info', 'reminder card', { shows: null, reason: moved ? 'moved' : 'gone' });
      setPill('reminder', null);
    }
  }
  const rem = loadReminders(events);
  if (rem.held) return; // the next check reads it again
  if (still && still.eventId && Array.isArray(rem.skipped) && rem.skipped.includes(still.eventId) && questions.get('reminder')) {
    setPill('reminder', null);
  }
  if (settings.reminders.enabled === false || questions.get('reminder')) return;
  const handled = new Set([...Object.keys(rem.handled || {}), ...(rem.skipped || [])]);
  const due = S.dueReminders(events, now, { leadMs: (settings.reminders.lead_minutes || 2) * 60_000, handled });
  if (!due.length) return;
  const m = recorder.m;
  const pick = Q.pickReminder(due, { status: recorder.status, eventId: m && m.event ? m.event.id : null, startedAt: m ? m.startedAt : null, paused: dndActive(now) });
  pick.quiet.forEach((id) => {
    const quiet = due.find((e) => e.id === id);
    markHandled(quiet ? S.reminderKey(quiet) : id);
  });
  const event = pick.show;
  if (!event) return;
  markHandled(S.reminderKey(event));
  const { busy } = pick;
  log('info', 'reminder card', { shows: 'calendar', late: Date.parse(event.start) <= now, busy });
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
  return { record: is(activeKeys.record), stop: is(activeKeys.stop), minimise: is(activeKeys.minimise) };
}

// Desktop assistants on this computer (lib/local-mcp.js): off until one is added on the Connect page.
const localMcpPin = localMcp.createPin();
const localMcpChecks = localMcp.createChecks();
// Each assistant's own token, written into its own setup when it is added; never the name a request gives.
const localMcpTokens = localMcp.createTokens({ file: path.join(DATA, 'local-mcp.json') });
/** Which desktop assistants are added: { claude, codex }. */
function localMcpAdded(s = getSettings(), connection = codexConnection.status()) {
  const v = s.local_mcp && typeof s.local_mcp === 'object' ? s.local_mcp : {};
  return { claude: v.claude === true, codex: v.codex === true && connection.added };
}
/** Claude Desktop's extension inside the app (scripts/build-mcpb.mjs; not in a development checkout). */
const LOCAL_MCPB = path.join(PLUGIN.root, 'extension', 'call-md.mcpb');
/** For the Connect page: { claude: { shown, added, reached } }. Shown only when the Claude app is on this computer. */
function localMcpState() {
  const s = getSettings();
  const connection = codexConnection.status();
  const added = localMcpAdded(s, connection);
  const reached = s.local_mcp_reached && typeof s.local_mcp_reached === 'object' ? s.local_mcp_reached : {};
  const used = s.local_mcp_used && typeof s.local_mcp_used === 'object' ? s.local_mcp_used : {};
  const app = (id) => Boolean(assistantRoutes().find((r) => r.id === id)?.app);
  let codexHere = false;
  try {
    codexHere = fs.existsSync(agentSkills.agentDir('codex'));
  } catch {
    codexHere = false;
  }
  return {
    claude: { shown: app('claude'), added: added.claude, reached: Boolean(reached.claude), usedAt: used.claude || null },
    // ChatGPT and Codex: shown when the ChatGPT app or Codex's folder is here (both read Codex's list of MCP servers).
    chatgpt: {
      shown: app('chatgpt') || codexHere || connection.canTurnOff || Boolean(connection.owner),
      owner: connection.owner, cleanup: connection.state === 'cleanup', canTurnOff: connection.canTurnOff,
      restart: added.codex ? chatgptRestart.state() : null,
      added: added.codex, reached: Boolean(reached.codex), usedAt: used.codex || null,
    },
    grants: localMcpPin.held(), // { claude: { id, until }, codex: … }: who may read which call, for the call page's Allow row
  };
}
/** The server Codex and the ChatGPT app start, with the person's own Node.js (lib/codex-mcp.js). */
const LOCAL_MCP_SCRIPT = path.join(PLUGIN.root, 'scripts', 'mcp-desktop.mjs');
const codexReceipt = path.join(DATA, 'codex-entry.json');
const codexConnection = codexMcp.createConnection({
  data: DATA,
  kind: standaloneAppPath() ? 'standalone' : path.basename(path.dirname(DATA)) === 'data' ? 'plugin' : 'other',
  script: LOCAL_MCP_SCRIPT,
  note: { read: () => localMcp.readJsonStrict(codexReceipt) || {}, write: (v) => store.writeJson(codexReceipt, v) },
  tokens: localMcpTokens,
  enabled: () => getSettings().local_mcp?.codex === true,
  save: (codex) => trySettings({ local_mcp: { codex } }),
  revokeGrant: () => localMcpPin.revoke('codex'),
});
const chatgptRestart = createRestart({
  platform: process.platform,
  installed: () => installedFresh().includes('chatgpt'),
  connected: () => codexConnection.status().added,
  control: QA_NO_BROWSER || P.isTestRun() ? { inspect: async () => null } : processControl(),
  reopen: async file => !QA_NO_BROWSER && !P.isTestRun() && !(await shell.openPath(file)),
  changed: () => appWindow?.refresh(),
});
const CODEX_PROBLEM = {
  node: 'Needs Node.js 22.12 or newer on this computer.',
  other: 'Codex already has a different Call.md entry. Remove it in Codex, then try again.',
};
function codexProblem(reason, kind) {
  if (reason === 'foreign') {
    const app = kind === 'standalone' ? 'the standalone Call.md app' : kind === 'plugin' ? 'Call.md for Claude Code' : 'another copy of Call.md';
    return `ChatGPT and Codex are connected to ${app}. Turn off the connection there first.`;
  }
  if (reason === 'unverified') return 'Open the copy of Call.md you connected and turn it off there first.';
  if (reason === 'cleanup') return 'Access is off. The entry is still in Codex';
  if (reason === 'settings' || reason === 'credential') return LOCAL_MCP_NOT_SAVED;
  return CODEX_PROBLEM[reason] || 'Couldn’t change Codex’s settings.';
}

function changeCodexEntry(action) {
  if (action === 'off') chatgptRestart.clear();
  const r = codexConnection.change(action);
  if (!r.ok) {
    log('warn', 'Codex connection change failed', { action, reason: r.reason });
    return { ok: false, message: codexProblem(r.reason, r.kind) };
  }
  // Add is the only path that can issue or replace the active credential.
  // A startup path refresh keeps the credential and never prompts.
  if (action === 'add') chatgptRestart.afterAdd();
  if (appWindow && !r.skipped) appWindow.refresh();
  return action === 'off' ? { ok: true, message: 'ChatGPT can’t read your calls now.' } : { ok: true };
}

function addCodexEntry() {
  return changeCodexEntry('add');
}

function removeCodexEntry() {
  return changeCodexEntry('off');
}

function refreshCodexEntry() {
  if (getSettings().local_mcp?.codex) changeCodexEntry('refresh');
}
const LOCAL_MCP_NOT_SAVED = 'Couldn’t save that. Try again.';
function localMcpCopyPath(root = DATA) {
  return path.join(root, 'extension', 'call-md.mcpb');
}
/**
 * A copy of the extension made for one assistant: its token in the manifest's environment, in the data folder (this
 * account only). The extension in the app has no token, so it reaches nothing until Add makes this copy.
 */
function localMcpBundle(token) {
  const files = Diagnostics.unzip(fs.readFileSync(LOCAL_MCPB));
  const manifest = JSON.parse(files['manifest.json'].toString('utf8'));
  manifest.server.mcp_config.env = { ...(manifest.server.mcp_config.env || {}), CALL_MD_ASSISTANT_TOKEN: token };
  files['manifest.json'] = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const bytes = Diagnostics.zip(files);
  const file = localMcpCopyPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  store.writeFileAtomic(file, bytes);
  return { file, bytes };
}
// Turn off owns the Claude queue until the last attempt. A replacement never inherits a retry.
async function removeLocalMcpCopy(matchesCopy) {
  const delays = [50, 150, 350];
  const limit = 4 * 1024 * 1024;
  let file, original;
  for (let attempt = 0; ; attempt++) {
    try {
      const copy = localMcpCopyPath(fs.realpathSync(DATA));
      if (file && file !== copy) return;
      file = copy;
      if (!fs.lstatSync(path.dirname(file)).isDirectory()) return;
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit) return;
      if (fs.realpathSync(file) !== file) return;
      const bundle = fs.statSync(LOCAL_MCPB, { bigint: true });
      if (stat.dev === bundle.dev && stat.ino === bundle.ino) return;
      original ||= stat;
      const same = s => s.dev === original.dev && s.ino === original.ino && s.ctimeNs === original.ctimeNs;
      if (!same(stat)) return;
      if (!matchesCopy(fs.readFileSync(file))) return;
      if (!same(fs.lstatSync(file, { bigint: true }))) return;
      fs.unlinkSync(file);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      if (!['EPERM', 'EBUSY'].includes(error.code) || attempt === delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}
/** Add failed after the token was made: the token and the copy go again, so nothing half-added is left. */
function localMcpUndoAdd(who, file) {
  try {
    localMcpTokens.revoke(who);
  } catch {
    log('warn', 'could not undo a desktop assistant\'s token', { reason: 'credential' });
  }
  if (file) fs.rmSync(file, { force: true });
}
function localMcpRoutes() {
  return localMcp.routes({
    identify: (token) => {
      const who = localMcpTokens.who(token);
      return who && localMcpAdded()[who] ? who : null;
    },
    onReach: (who) => {
      if (who === 'codex') chatgptRestart.reached();
      const s = getSettings();
      const now = new Date().toISOString();
      const reached = (s.local_mcp_reached || {})[who];
      const used = Date.parse((s.local_mcp_used || {})[who]) || 0;
      if (!reached) setSettings({ local_mcp_reached: { [who]: now }, local_mcp_used: { [who]: now } });
      else if (Date.now() - used > 60_000) setSettings({ local_mcp_used: { [who]: now } });
    },
    notFound: (key) => {
      throw unknownEndpoint(key);
    },
    pin: localMcpPin,
    checks: localMcpChecks,
    readUpcoming: () => localMcp.readJsonStrict(L.upcoming) || {}, // unreadable: the route changes nothing
    writeUpcoming: (doc) => {
      store.writeJson(L.upcoming, doc); // only adds meetings, so every reminder already handled stays handled
      setTimeout(checkReminders, 300);
    },
    log,
  });
}

function routes() {
  return {
    ...(process.env.CALL_MD_DEV === '1' ? { 'POST /qa-full-bar': (b) => ({ ok: true, on: (qaFullBar = b.on === true) }) } : {}),
    'GET /status': () => ({
      ...recorder.publish(),
      atomic_idle_quit: true, // Older versions could quit even if a recording started after the reply.
      update_held: installerHeld().length > 0, // Windows' installer asks this; older versions only say busy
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
    'POST /stop': () => {
      dropWaitingStart();
      return recorder.stop('user');
    },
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
    'POST /clip': (b) => recorder.clip({ meeting: b.meeting, start: b.start, end: b.end, title: b.title, makeAgain: b.makeAgain }),
    'POST /review': (b) => recorder.review(b.meeting || null, { open: b.open !== false && !b.refresh, refreshOnly: Boolean(b.refresh) }),
    'POST /upcoming': () => {
      checkReminders();
      return { ok: true };
    },
    'POST /show': () => {
      showControls({ byPerson: true });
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
        const heldBy = b.installer ? installerHeld : busyWith;
        const busy = heldBy();
        if (busy.length) return { ok: false, busy: true, busy_with: busy, message: `Call.md is ${[...new Set(busy.map((k) => BUSY_WORDS[k] || k))].join(', ')}, so it keeps running for now.` };
        // Leave time for the HTTP reply. A recording can start in that gap.
        // Recheck and close the start gate in one turn, without going through app.quit().
        setTimeout(() => {
          if (!heldBy().length) beginQuit(b.installer ? 'installer' : 'quit');
        }, 100);
        return { ok: true };
      }
      // A plain control request may stop the current call, never one started during the reply gap.
      if (quitPending || recordingNotReady({ forQuit: true }) || recorder.m || recorder.pending) {
        const message = quitAsks() ? QUIT_ASKS : quitNotice();
        requestQuit().catch(report);
        return { ok: true, waiting: true, message };
      }
      const generation = quitGeneration;
      setTimeout(() => {
        if (generation === quitGeneration && !recorder.m && !recorder.pending) requestQuit().catch(report);
      }, 100);
      return { ok: true };
    },
  };
}

const QUIT_ASKS = 'The last recording is still saving. To quit anyway, choose Quit now in Call.md. That may cut it short.';
const BUSY_WORDS = {
  recording: 'recording',
  starting: 'starting a recording',
  saving: 'saving a recording',
  coach_review: 'writing a call review',
  export: 'processing a recording',
  delivery: 'processing a recording',
  signing_in: 'waiting for a sign-in',
};

/** What a restart would cut short: a recording starting, running or being saved, a sign-in, the work after a meeting. */
function busyWith() {
  const busy = [...recorder.busyWith()];
  if (auth && auth.pending && !busy.includes('signing_in')) busy.push('signing_in');
  return busy;
}

/**
 * A recording is about to start and the recorder doesn't know of it yet: Stop and record, a call recorded by itself that
 * waits for the last file, or Record's count-in. A restart waits for it, so that it never ends one half started. A press that
 * comes later is refused (Recorder.start): the last check and that refusal are one turn (restartForUpdate, beginQuit).
 */
function startComing() {
  return Boolean(waitingStart || counting || Date.now() < countedUntil || (waitingCall && getSettings().call_action === 'record'));
}

/** What Windows' installer waits for, run by hand: as Restart when done, so it never cuts off a file on its last token. */
function installerHeld() {
  return [...recorder.holdsUpdate('restart'), ...(startComing() ? ['starting'] : []), ...(auth && auth.pending ? ['signing_in'] : [])];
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
      fs.unlinkSync(P.userPath(L.recorderJson));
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
    const icon = P.userPath(path.join(DATA, 'electron', 'call-md.ico'));
    if (!fs.existsSync(icon)) store.writeFileAtomic(icon, appIco());
    const link = P.userPath(path.join(P.isTestRun() ? P.userHome() : app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Call.md.lnk'));
    const args = process.argv
      .slice(1)
      .filter((a) => !/^--(remote-debugging|inspect)/.test(a) && !a.startsWith(Taskbar.prefix))
      .map(quoteArg)
      .join(' ');
    const want = { target: process.execPath, args, appUserModelId: APP_ID, description: 'Call.md by VideoDB: meeting workflow for Claude', icon, iconIndex: 0 };
    ensureStartMenuLink({ shell, exists: fs.existsSync, link, want, log });
  } catch (error) {
    log('warn', 'start menu shortcut failed', { error: String(error) });
  }
}

// --------------------------------------------------------------- quit

const QUIT_WAIT_MS = 20_000; // how long quitting waits for a recording to finish saving
let quitting = false;
let exiting = false;
let quitDirect = false; // app.quit() from Call.md itself; any other Quit (the Dock, ⌘Q, Activity Monitor) asks first
let quitBySignal = false; // SIGTERM or SIGINT (a logout, an older copy's alert): quits without installing an update
/** The quit card is open (one question at a time: its own slot on the controls). */
const confirmingQuit = () => Boolean(questions.get('quit'));

function quitApp() {
  quitDirect = true;
  app.quit();
}

const QUIT_AFTER_PROCESSING_MS = 30 * 60_000;
const recordingNotReady = options => recorder.notReady(options).length > 0 || Boolean(recorder.stopPromise);
let quitPending = null;
let quitGeneration = 0;
let quitOnBoot = false;

function quitNotice() {
  return recorder.notReady().length > 1 ? 'Call.md closes once your recordings are ready.' : 'Call.md closes once your recording is ready.';
}

/** The card is up and nothing waits to close (quitAsks). */
const quitAsked = () => !quitPending && Boolean(questions.get('quit-now'));

/** Record says to quit and reopen Call.md: waiting for that recording could take without end, so Quit asks at once instead. */
const quitAsks = () => !quitPending && recordingNotReady({ forQuit: true }) && recorder.fileUnlisted();

const QUIT_LATE_MS = 2000;
let quitAskEndedAt = -Infinity;
/** The file is closed, or can be listed: the card goes, and Quit is the usual one again. A press of Quit now may still be on its way. */
function quitAskEnds() {
  if (!quitAsked() || recorder.fileUnlisted()) return;
  quitAskEndedAt = Date.now();
  setPill('quit-now', null);
}

async function showQuitNow(pill) {
  const card = questions.get('quit-now');
  if (card) setPill('quit-now', card); // to the front
  else await ask('quit-now', { card: pill });
}

// The menu, bar, Dock and keyboard all arrive here. Repeated control requests never override a wait.
async function requestQuit({ fromMenu = false } = {}) {
  if (quitting) return;
  if (quitPending) {
    if (fromMenu) await showQuitNow({ ...Q.quitNowPill(), intent: quitPending.id });
    return;
  }
  if (fromMenu && Q.quitNeedsConfirm(recorder.status)) {
    if (confirmingQuit()) setPill('quit', questions.get('quit'));
    else {
      log('info', 'quit asks first: a recording is running');
      await ask('quit', { card: Q.quitPill() });
    }
    return;
  }
  if (quitAsks()) {
    log('info', 'quit asks first: the last recording is still being saved');
    dropHeldCall();
    return showQuitNow(Q.quitNowPill({ waits: false }));
  }
  if (recorder.m || recorder.pending || recorder.startPromise || recordingNotReady({ forQuit: true })) return quitAfterProcessing();
  commitQuit('quit', fromMenu);
}

async function answerQuit(id) {
  setPill('quit', null);
  if (id !== 'quit-stop' || !Q.quitNeedsConfirm(recorder.status) || quitPending) return;
  log('info', 'stop and quit');
  quitAfterProcessing();
}

function quitAfterProcessing() {
  log('info', 'quit waits for a recording still processing');
  quitWaited = true;
  const wait = { id: ++quitGeneration, pageNotices: new Set(), deadline: Date.now() + QUIT_AFTER_PROCESSING_MS, stopping: true };
  quitPending = wait;
  dropHeldCall();
  wait.timer = setInterval(checkQuit, 2000);
  setWidgetVisible(false);
  // Register intent before Stop. Stop registers its recording before the first await.
  const stop = recorder.m || recorder.pending ? recorder.stop('quit') : recorder.startPromise;
  if (recordingNotReady()) notify({ body: quitNotice() });
  Promise.resolve(stop).then(() => {
    if (quitPending !== wait) return;
    wait.stopping = false;
    checkQuit();
  }, (error) => {
    if (quitPending === wait) cancelFailedQuit('stop failed');
    report(error);
  });
}

function recordingChanged(failedId, pageIssue) {
  if (!quitPending || quitting) return;
  if (pageIssue && !quitPending.pageNotices.has(pageIssue.id)) {
    const { id, status } = pageIssue;
    quitPending.pageNotices.add(id);
    const checkAgain = 'Your recording is ready. Call.md will check its call page again next time it opens.';
    const body = {
      uncertain: 'Your recording is ready. Choose Copy page link in Calls to finish its call page.',
      signed_out: 'Your recording is ready. Sign in to Call.md to finish its call page.',
      missing: checkAgain,
      conflict: checkAgain,
      deferred: 'Your recording is ready. Its call page will finish when you next open Call.md.',
    }[status];
    notify({ body, row: id, onClick: () => appWindow?.open(null, { row: id }) });
  }
  if (!failedId) {
    // Let the writer finish publishing the result before teardown.
    queueMicrotask(checkQuit);
    return;
  }
  cancelFailedQuit('processing failed');
  notify({
    body: recorder.notReady().length
      ? "One of your recordings couldn't be processed. Call.md is staying open."
      : "Your recording couldn't be processed. Call.md is staying open.",
    onClick: () => appWindow?.open(null, { row: failedId }),
  });
}

function checkQuit() {
  if (!quitPending || quitting) return;
  if (Date.now() >= quitPending.deadline) return commitQuit('quit-timeout');
  if (quitPending.stopping) return;
  recorder.checkRecordingPages();
  if (recorder.pending || recorder.startPromise || Q.quitNeedsConfirm(recorder.status)) return callOffQuit('a recording started');
  if (!recordingNotReady() && !recorder.m) commitQuit('quit');
}

function commitQuit(why, mark = true) {
  if (quitting) return;
  if (why === 'quit' && (recorder.m || recorder.pending || recorder.startPromise || recordingNotReady({ forQuit: true }))) return;
  recorder.quitting = true;
  quitDirect = true;
  if (quitPending) clearInterval(quitPending.timer);
  quitPending = null;
  if (mark) {
    try {
      store.writeJson(path.join(DATA, 'quit.json'), { at: new Date().toISOString() });
    } catch (error) {
      report(error);
    }
  }
  beginQuit(why);
}

function callOffQuit(why) {
  quitGeneration++;
  quitOnBoot = false;
  if (!quitPending) return;
  if (why === 'reopened') cancelQueuedRestart();
  clearInterval(quitPending.timer);
  quitPending = null;
  setPill('quit-now', null);
  log('info', `quit called off: ${why}`);
}

// A failed save promises to stay open, even if Restart when done was requested first.
function cancelFailedQuit(why) {
  const wasWaiting = Boolean(quitPending);
  callOffQuit(why);
  if (wasWaiting) cancelQueuedRestart();
}

function cancelQueuedRestart() {
  if (!updateRestartTimer) return;
  clearInterval(updateRestartTimer);
  updateRestartTimer = null;
  publishUpdate();
}

function answerQuitNow(id, intent) {
  // The card that asks with nothing waiting has no intent (requestQuit). Pressed just as it closed by itself, Quit now still quits.
  const late = id === 'quit-now' && intent === undefined && Date.now() - quitAskEndedAt < QUIT_LATE_MS;
  if (!late && (!questions.get('quit-now') || quitPending?.id !== intent)) return;
  // Never a recording that began since: Quit asks its own question about that one.
  if (!quitPending && (recorder.m || recorder.pending || recorder.startPromise || recorder.stopPromise || counting)) return;
  setPill('quit-now', null);
  if (id !== 'quit-now') {
    if (quitPending) setWidgetVisible(false);
    return;
  }
  commitQuit('quit-now');
}

/** Stops and saves a recording (waiting up to QUIT_WAIT_MS), then exits. */
let quitWaited = false; // Quit waited for a recording to finish processing (quitAfterProcessing)
async function shutdownAndExit(why) {
  log('info', 'quitting', { why, recording: Boolean(recorder && recorder.m) });
  const via = why.startsWith('quit') || why === 'signal' ? (quitDirect ? 'menu' : 'other') : why === 'update' ? 'update' : why === 'system-shutdown' ? 'system' : /^session-/.test(why) ? 'session_end' : 'other';
  track('callmd_app_quit', { via, recording: Boolean(recorder && recorder.m), waited_for_processing: quitWaited });
  // Decided before the recorder stops: an update never goes in over a recording or one still being saved.
  const held = heldReasons(why === 'update' ? 'restart' : 'quit');
  const rotation = auth?.shutdown().catch(report);
  const deadline = performance.now() + QUIT_WAIT_MS;
  const timer = setTimeout(async () => {
    log('warn', 'quitting: the recording took too long to save; the next launch finishes it', { why });
    // Bounded too (auth.shutdown), and never a reason not to exit.
    await Promise.race([rotation, new Promise((r) => setTimeout(r, 2000))]);
    if (updateRestart) app.relaunch(); // the update stays for the next time, and Call.md is not left closed
    exitNow();
  }, QUIT_WAIT_MS);
  try {
    if (recorder) await recorder.shutdown({ deadline });
  } catch (error) {
    report(error);
  }
  clearTimeout(timer);
  await rotation;
  // The last events (the recording stopped, the quit) go now if they can, within 2 s; else at the next launch.
  await analytics.shutdown().catch(() => {});
  await updateOnQuit(why, held);
  await analytics.saveWaiting(); // an update that could not start is only known now
  exitNow();
}

function exitNow() {
  if (exiting) return;
  exiting = true;
  sidePanel?.destroy(); // app.exit bypasses close, so save the last normal frame here.
  stopAgentRuns('quit');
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
  if (recorder) recorder.quitting = true; // Recorder.start refuses even a reentrant start during shutdown.
  stopAgentRuns('quit');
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
 * it in when Call.md quits, never over a recording or one still being saved. A development run and a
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

let updateRestartTimer = null; // Restart when done, for this run only
let updateBusyShown = false;
function startUpdates() {
  const appPath = standaloneAppPath();
  if (!appPath) return;
  updater = createUpdater({
    version: PLUGIN.version || '0.0.0',
    appPath,
    updatesDir: path.join(DATA, 'updates'),
    onState: (shown) => {
      publishUpdate();
      if (shown.state === 'ready') track('callmd_update_ready', { to_version: shown.version });
    },
    onFailed: (stage) => track('callmd_update_failed', { stage }),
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
      .then(() => {
        const shown = updater.shown();
        log('info', 'update check', { state: shown.state, version: shown.version || null });
      })
      .catch(report);
  // Development only: the first look sooner, for trying an update end to end.
  const first = process.env.CALL_MD_DEV === '1' && Number(process.env.CALL_MD_UPDATE_FIRST_MS) > 0 ? Number(process.env.CALL_MD_UPDATE_FIRST_MS) : 3 * 60_000;
  updateTimers = [setTimeout(check, first), setInterval(check, 4 * 3_600_000)];
  log('info', 'updates on', { app: appPath, first_check_s: Math.round(first / 1000) });
}

/**
 * Whether an update has to wait. mode: 'quit' as Call.md quits, 'restart' for Restart when done (recorder.holdsUpdate).
 * A restart also waits for a start the person asked for (Stop and record); Quit calls it off.
 */
function updateHeld(mode) {
  return heldReasons(mode).length > 0;
}

let heldError = null; // logged once, not at every look
/** What it waits for, in the recorder's words (saving, delivery…). An error counts: it may be a recording that can't be read. */
function heldReasons(mode) {
  try {
    const by = recorder ? [...recorder.holdsUpdate(mode), ...(mode === 'restart' && startComing() ? ['starting'] : [])] : [];
    heldError = null;
    return by;
  } catch (error) {
    const code = String(error?.code || error?.name || 'Error');
    if (code !== heldError) log('warn', 'updates: could not tell whether an update has to wait, so it waits', { error: code });
    heldError = code;
    return ['unknown'];
  }
}

const CAPTURE_EXIT_MS = 5000; // the capture program ends within this once Call.md has stopped it, or the update waits

/** Whether no capture program of this install runs any more: it is replaced with the app. Never ends one. */
async function captureGone() {
  if (!(await captureEnded(CAPTURE_EXIT_MS))) {
    log('warn', 'updates: the capture program still runs');
    return false;
  }
  if (!IS_WIN) return true; // elsewhere a program left running keeps the files it started from
  try {
    if (!(await captureLeft(path.join(path.dirname(process.execPath), 'resources', 'app', 'runtime', 'node_modules', 'videodb', 'bin', 'capture.exe')))) return true;
    log('warn', 'updates: a capture program left from an earlier launch still runs');
  } catch (error) {
    log('warn', 'updates: could not tell whether a capture program still runs', { error: String(error?.code || error?.name || 'Error') });
  }
  return false;
}

/** Whether the recorder works on anything at all, for questions and tidying. */
function updatesBusy() {
  try {
    return Boolean(recorder) && recorder.busyWith().length > 0;
  } catch {
    return true;
  }
}

/**
 * As Call.md quits from its menu (or to update), a call still processing or not: a checked update goes in once this
 * process has exited, and Call.md opens again when that was asked. Not at a system shutdown or sign-out, which
 * could stop the swap half way; then it goes in at the next quit.
 */
async function updateOnQuit(why, held) {
  for (const timer of updateTimers) clearTimeout(timer);
  clearInterval(updateRestartTimer);
  if (why === 'installer') await captureEnded(CAPTURE_EXIT_MS); // setup replaces the app as soon as Call.md has gone
  if (!updater || !updater.hasUpdate() || !['quit', 'quit-now', 'quit-timeout', 'update'].includes(why)) return false;
  if (!updateRestart && getSettings().update_on_quit === false) return false;
  let started = false;
  try {
    // Asked again as it goes in, by Quit's rule: the capture program has ended, so there is no upload left to wait for.
    if (held.length) log('info', 'updates: the update waits for the next quit', { why, held_by: held });
    else started = await updater.applyOnQuit({ reopen: updateRestart, held: async () => ((await captureGone()) ? heldReasons('quit') : ['capture program']) });
  } catch (error) {
    report(error);
  }
  // A restart Call.md asked for must not leave it closed: if the update did not start, the same version opens again.
  if (updateRestart && !started) app.relaunch();
  return started;
}

function updateView() {
  if (!updater) return null;
  const shown = updater.shown();
  return shown.state === 'ready' ? { ...shown, busy: updateHeld('restart'), queued: Boolean(updateRestartTimer) } : shown;
}

// Progress goes straight to the two rows, without reloading calls or resetting a Settings edit.
function publishUpdate() {
  const updates = updateView();
  const message = { type: 'update', updates };
  appWindow?.post(message);
  if (settingsOpen()) settingsContents.send('settings', message);
  updateBusyShown = Boolean(updates.busy);
}

function syncUpdateBusy() {
  if (updater?.hasUpdate() && updateHeld('restart') !== updateBusyShown) publishUpdate();
}

function restartForUpdate() {
  if (quitting || !updater?.hasUpdate()) return { ok: false };
  if (updateHeld('restart')) {
    if (updateRestartTimer) return { ok: true };
    // Keep waiting even when both windows close. A cancelled timer may already have a tick queued.
    const timer = setInterval(() => {
      if (updateRestartTimer === timer && !quitting && !updateHeld('restart')) restartForUpdate();
    }, 500);
    updateRestartTimer = timer;
    log('info', 'updates: Restart when done is queued', { held_by: heldReasons('restart') });
    publishUpdate();
  } else {
    updateRestart = true;
    beginQuit('update');
  }
  return { ok: true };
}

function checkForUpdates() {
  if (!updater) return { ok: false };
  updater.checkNow().catch(report);
  return { ok: true, ...updater.shown() };
}

/**
 * Asks something that waits for an answer, the way Q.askWay chooses for it. 'card': on the floating controls, in the
 * question's own slot (they show for it; the answer comes through onPillAction). 'sheet': a box on the Call.md window,
 * brought to the front (opened first if it was closed). 'notice': its words on the controls, answered as its cancel
 * button. 'box': a box of its own, only when there is no window and nothing is recording or processing.
 * A box or a notice resolves with dialog.showMessageBox's kind of answer, a card with null.
 */
async function ask(question, { card = null, box = null } = {}) {
  const busy = updatesBusy();
  let way = Q.askWay(question, { window: Boolean(appWindow), busy });
  if (way === 'card') {
    setPill(question, card);
    return null;
  }
  const options = { title: NAME, noLink: true, ...box };
  if (IS_MAC && way !== 'notice') app.focus({ steal: true });
  const parent = way === 'sheet' ? await windowForSheet() : null;
  if (way === 'sheet' && !parent) way = Q.askWay(question, { window: false, busy }); // the window did not show
  if (way === 'notice') {
    flash({ kind: 'hint', tag: NAME, text: [options.message, options.detail].filter(Boolean).join(' '), ms: 8000 });
    return { response: Number.isInteger(options.cancelId) ? options.cancelId : 0, checkboxChecked: false };
  }
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

/** The Call.md window in front, for a sheet: opened if it was closed, once it shows. Null if it does not show in time. */
async function windowForSheet() {
  appWindow.reveal();
  const win = appWindow.window();
  if (win && !win.isVisible()) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      win.once('show', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return win && !win.isDestroyed() && win.isVisible() ? win : null;
}

// --------------------------------------------------------------- boot

async function boot() {
  // Retry any cleanup left by a previous run, only in the instance holding the lock.
  if (SETTINGS_AT_LAUNCH?.share_usage === false) analytics.setConsent(false);
  // A run sharing usage data with no consent generation saved yet (a first launch, an update to 2.0.10) saves its own.
  if (consent.sharing() && !savedGeneration) setSettings({ analytics_generation: consent.generation() });
  // A Mac copy run from the disk image or Downloads cannot update itself or open at login: offer to move it. After a
  // successful move the copy in Applications opens once this process has exited, so this one exits for real here
  // (lib/mac-move.js): a quit Electron asks for would only be cancelled by the before-quit handler below.
  const moved = await offerMove({
    isMac: IS_MAC, installed: INSTALLED, app, dialog, getSettings, setSettings, log,
    exit: () => { exiting = true; app.exit(0); },
  });
  if (moved === 'moved') return;
  applyAppearance(); // Settings and the call card: System, Light or Dark
  nativeTheme.on('updated', () => {
    if (appWindow) appWindow.setBackground();
    sidePanel?.setBackground();
  });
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
    fs.unlinkSync(P.userPath(path.join(DATA, 'quit.json')));
  } catch {
    // not quit by the user
  }
  // For the starter inside the macOS app, and Restart on Windows: where this recorder is (see boot/boot.js).
  store.writeJson(path.join(DATA, 'launch.json'), { main: __filename, version: PLUGIN.version, runtime: RUNTIME, at: new Date().toISOString() });
  trayImages = trayPngs();

  // First use and What's new (lib/education.js): a new install is offered the Get started checklist once setup is
  // done; an update marks this version's bundled highlights pending until they show once.
  try {
    const before = SETTINGS_AT_LAUNCH || {};
    const fresh = !(before.welcomed || (before.setup || {}).done || before.last_version);
    const education = Education.atLaunch(getSettings().education, {
      version: PLUGIN.version || '0',
      fresh,
      prior: before.last_version || null,
      setUp: Boolean((before.setup || {}).done),
    });
    trySettings({ education });
  } catch (error) {
    log('warn', 'could not prepare first use and What\'s new', { error: String(error) });
  }

  // After an update, a Screen Recording entry made for an earlier build that no longer works is cleared,
  // so macOS asks again instead of showing Call.md switched on while it cannot record (lib/after-update.js).
  if (IS_MAC) {
    try {
      const previous = getSettings();
      const team = standaloneAppPath() ? DEVELOPER_ID_TEAM : null;
      const resets = await afterUpdate({
        version: PLUGIN.version || '0',
        lastVersion: previous.last_version || null,
        team,
        lastTeam: previous.screen_reset_team,
        packaged: INSTALLED,
        screenStatus: () => systemPreferences.getMediaAccessStatus('screen'),
        // Saved first: a permission is reset only once the version that asked for it is saved, so it is never reset at every launch.
        saveVersion: (version, askAgain) => trySettings({
          last_version: version,
          ...(team ? { screen_reset_team: team } : {}),
          ...(askAgain ? { setup: { screen_asked: false } } : {}),
        }),
      });
      for (const { id, cleared } of resets) {
        log(cleared ? 'info' : 'warn', 'Screen Recording reset at startup', { id, cleared });
      }
    } catch (error) {
      log('warn', 'could not check permissions after an update', { error: String(error) });
    }
    // Call.md 1.x on this Mac: its entries, switched on under the same name, are cleared once, without asking.
    // Call.md 2.0.0 to 2.0.5's entries, once, at a start without the screen permission (an uninstall may have taken the
    // data folder that afterUpdate reads), before the clean-up moves an old copy to the Trash.
    resetEarlierBuild({
      checked: getSettings().earlier_build_checked === true,
      packaged: INSTALLED,
      screenStatus: () => systemPreferences.getMediaAccessStatus('screen'),
      markChecked: () => trySettings({ earlier_build_checked: true }),
    })
      .then((cleared) => cleared && log(cleared.ScreenCapture ? 'info' : 'warn', cleared.ScreenCapture ? "cleared Call.md 2.0.0 to 2.0.5's permission entries" : "could not clear Call.md 2.0.0 to 2.0.5's permission entries (that app is no longer on this Mac)", cleared))
      .catch((error) => log('warn', "could not clear Call.md 2.0.0 to 2.0.5's permission entries", { error: String(error) }));
    resetOldApp({ checked: getSettings().old_app_checked === true, packaged: INSTALLED, markChecked: () => trySettings({ old_app_checked: true }) })
      .then((cleared) => cleared && log('info', "cleared Call.md 1.x's permission entries"))
      .catch((error) => log('warn', "could not clear Call.md 1.x's permission entries", { error: String(error) }));
  }

  auth = new Auth({
    fetch: (url, init) => net.fetch(url, init),
    openExternal: (url) => openWeb(url),
    // A console sign-in shows setup's Connect card, where the key is pasted; the console is a link there.
    showSignIn: () => showSetup(),
    load: () => credentials.load(),
    save: (value) => credentials.save(value),
    clear: () => credentials.clear(),
    onRevokeFailure: (text) => flash({ kind: 'hint', text, ms: 7000 }),
    onTemporaryFailure: (text) => flash({ kind: 'hint', text, ms: 7000 }),
    onExpired: (message, { refused } = {}) => {
      askGeneration++;
      // Refused, as after signing out: what waits for the last recording must not record, or open the sign-in page, later.
      // Not after a reply that was lost: a short drop must not cost a call.
      if (refused) dropHeldCall();
      recorder.publish();
      settingsChanged();
      refreshTray(true);
      flash({ kind: 'hint', text: message, ms: 7000 });
    },
    getSettings,
    patchSettings: setSettings,
    // Development only: CALL_MD_DEV=1 CALL_MD_SIGN_IN=browser tries "Sign in with VideoDB" without changing release.json.
    ...(process.env.CALL_MD_DEV === '1' && (process.env.CALL_MD_SIGN_IN === 'browser' || process.env.CALL_MD_SIGN_IN === 'console') ? { signInMode: process.env.CALL_MD_SIGN_IN } : {}),
    log,
  });
  dropGoogleCalendar();
  lookUpWindowsPackages(); // Windows: the Claude and ChatGPT packages, in the background
  // A Call.md skill the person added to Claude Code or Codex follows this version and the meetings folder, unless
  // they edited it; and Claude Code's copy goes once Call.md's plugin is there, which has skills of its own.
  try {
    const r = agentSkills.refresh({ meetingsDir: P.meetingsRoot(), inboxFile: path.join(DATA, 'upcoming-input.json'), appPath: standaloneAppPath(), hashes: getSettings().agent_skills || {} });
    if (Object.keys(r.hashes).length) setSettings({ agent_skills: r.hashes });
    if (r.updated.length || r.removed.length || r.kept.length) log('info', 'the Call.md skill at launch', { updated: r.updated, removed: r.removed, kept: r.kept });
  } catch (error) {
    log('warn', 'could not update the Call.md skill', { error: String(error) });
  }

  recorder = new Recorder({
    dataDir: DATA,
    callsChanged: () => appWindow?.refresh(),
    recordingChanged,
    quitWaiting: () => Boolean(quitPending),
    updateHoldChanged: syncUpdateBusy,
    recordingStarted: () => { callOffQuit('a recording started'); educationInterrupt(); },
    recordingBegan: () => educationRecorded(),
    saveInterrupted: () => cancelFailedQuit('saving failed'),
    // The calendar's meetings as main allows them (upcomingMeetings: no other engine's, paused or stopped list), and
    // the person's own names, so a call never copies stale or self entries and the call's page never names them.
    upcomingEvents: () => upcomingMeetings(),
    selfNames: () => selfNames(),
    codexText: codexSummaryText, // Summary › Codex (lib/recorder.js summarizeMeeting)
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
        syncUpdateBusy();
        pushState();
        refreshTray();
      },
      pill: onRecorderPill,
      autoStop: reason => widgetGate?.autoStop(reason),
      flash,
      caption,
      lateLines,
      tipNice: niceCoachTip,
      meeting: (signal, info) => onMeeting(signal, info),
      meetingUnheard: () => {
        if (waitingCall) waitingCall.unheard = true;
      },
    },
    notify: recorderNotify,
    track: trackFromRecorder,
    upgradeClicked: () => upgrade.clicked('recordings'), // in the notification
    openExternal: (url) => openWeb(url, BILLING_URL),
    openReview: openCall,
    openNativeCall: (id, opts) => appWindow?.open(id, opts),
    pageChanged: () => refreshTray(true),
    fetch: (url, init) => net.fetch(url, init),
    platform: RECORD_PLATFORM,
    macMajor: IS_MAC ? Number(process.getSystemVersion().split('.')[0]) : null,
    arch: RECORD_ARCH,
    runtimeKey: RUNTIME_KEY,
    windowRecording: WINDOW_ON,
    // macOS's answers now: the chooser greys Display and Window without Screen & System Audio Recording.
    permissions: () => permissionState(),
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

  // The window's state carries Get started (lib/education.js); the made-up sample call refuses every action on it:
  // nothing on it is shared, sent, exported, ticked or asked.
  const windowState = async () => {
    const state = await appState();
    return { ...state, education: educationView(), whatsNew: whatsNewView(Boolean(state.account && state.account.signedIn)) };
  };
  const windowAction = (msg) => (SampleCall.isSample(msg && msg.id) && !String(msg.type || '').startsWith('education-')
    ? { ok: false, message: 'This is a sample call. Try this on one of your own calls.' }
    : appAction(msg));
  appWindow = createAppWindow({ state: windowState, detail: appCall, onSelect: id => {
    educationSeeItEpoch++;
    if (SampleCall.isSample(id)) return null; // the Get started sample: nothing to load, count or send
    // A call picked in the window's list; one a card or menu just opened is not counted twice.
    if (!(callOpened.id === id && Date.now() - callOpened.at < 10_000)) track('callmd_call_opened', { from: 'call_list' });
    return recorder.review(id, { open: false, spend: false });
  }, onSummary: () => considerTip('window', true).catch(report), onNavigate: () => {
    educationSeeItEpoch++;
  }, onDismiss: () => {
    educationSeeItEpoch++;
  }, onView: view => {
    if (view === 'whats-new') educationSeeItActive = true;
    track('callmd_page_viewed', { section: 'app', page_name: view });
  }, onShown: () => {
    offerGetStarted();
    considerTip('window').catch(report);
    meetingsJobTick('window'); // a check when the list shown is over 15 minutes old (lib/meetings-sync.js)
  }, action: windowAction, background: windowBackground, log,
    taskbar: IS_WIN ? { icon: nativeIcon(trayImages.app), quitting: () => quitting || exiting } : null,
    settings: { rows: settingsRows, onContents: (contents) => { settingsContents = contents; }, onClosed: settingsClosed, capturing: () => capturingKeys } });
  if (IS_WIN) {
    appWindow.open(null, { minimised: true });
    // Packaged Windows builds start at their own entry point. Electron needs the script and profile.
    const args = standaloneAppPath() ? [] : [__filename, '--data-dir=' + DATA, '--runtime=' + RUNTIME].map(quoteArg);
    taskbar = Taskbar.createTaskbar({ app, win: appWindow.window(), program: process.execPath, args, log });
  }
  tray = new Tray(trayImageFor('idle'));
  if (!IS_MAC) tray.on('click', () => appWindow.reveal());
  // The controls show every time call-md starts, whatever was hidden last time.
  if (getSettings().widget.visible === false) setSettings({ widget: { visible: true } });
  createWidget();
  cardWin = createCardWindow({ log, onAction: cardAction, onMenu: cardMenu, onExpired: cardExpired, contentProtected: () => contentProtected, platform: process.platform });
  sidePanel = createSidePanel({
    background: windowBackground,
    contentProtected: () => contentProtected,
    platform: process.platform,
    area: () => workAreaFor(anchor || savedAnchor() || defaultAnchor()), // the screen the controls are on
    snapshot: () => CAP.snapshot(txModel),
    onDock: (why) => setTranscriptPopped(false, why),
    // The transcript is above Calls, Settings and other apps, but under the controls and the call cards: after it is
    // shown or clicked they go back over it (macOS keeps the order by level; Windows and Linux by the last raised).
    onRaised: () => { windows.raiseFloating(widget); cardWin?.raise(); },
    frame: getSettings().transcript.frame,
    onPlace: frame => setSettings({ transcript: { frame } }),
    onPin: pinMoment,
    onUnpin: unpinMoment,
    onTipSeen: seeCoachTip,
    onMenu: (win) => contextMenu().popup({ window: win }),
    onCopy: copyTranscript,
    onStop: () => stopAction(),
    onAsk: askFromSidePanel,
  });
  refreshTray(true);
  registerHotkeys(); // a shortcut that does not work is said in Settings, under Shortcuts
  // The menu follows the clock too: the Ask item goes an hour after a meeting.
  setInterval(() => refreshTray(), 20_000).unref();
  auth.startRenewal();
  setInterval(() => guideSignIn(), 60_000).unref(); // a sign-in that runs out while Call.md is open
  const replaceWidget = () => {
    anchor = savedAnchor() || defaultAnchor();
    placeWidget();
    sidePanel?.displayChanged();
    // A scale change can leave the DIP layout unchanged, without a renderer resize.
    widgetGate?.reapply();
    refreshCardInput('display'); // a Remote Desktop reconnect changes the display too
  };
  screen.on('display-added', replaceWidget); // back to the saved place when its display returns
  screen.on('display-removed', replaceWidget);
  // The screen button names the display a recording would use, which can change as displays come and go.
  screen.on('display-added', () => pushState());
  screen.on('display-removed', () => pushState());
  screen.on('display-metrics-changed', replaceWidget);
  if (IS_WIN) {
    for (const event of ['unlock-screen', 'resume']) powerMonitor.on(event, () => setTimeout(() => refreshCardInput(event), 1000));
  }

  recorder.resumeExportPolls({ resumeDeletions: DELETE_ENABLED });
  if (quitOnBoot) {
    quitOnBoot = false;
    await requestQuit({ fromMenu: true });
    if (quitting) return;
  }
  const { port, token } = await startControlServer({ ...routes(), ...localMcpRoutes() }, { log });
  endpoint = { port, token };
  writeRecorderJson(port, token);
  recorder.publish();
  tidyLibrary();

  setInterval(checkReminders, 15_000).unref();
  setTimeout(checkReminders, 2_000);
  fs.watch(DATA, (_type, name) => {
    if (name === 'upcoming-input.json') return void setTimeout(takeMeetingsInbox, 300);
    if (name !== 'upcoming.json') return;
    setTimeout(checkReminders, 300);
  });
  takeMeetingsInbox();
  acp.onPathChecked(() => settingsChanged()); // Windows: the short path of a Codex path with a space, once known
  meetingsJobSince = Date.now();
  armMeetingsTimer(meetingsSync.SYNC.FIRST_MS + 1000); // the sync's one timer (meetingsJobTick re-arms it)
  watchMeetingsNetwork();
  setTimeout(sweepMeetingsFolders, 30 * 1000).unref(); // after launch has settled
  setTimeout(refreshCodexEntry, 20 * 1000).unref(); // Codex's Call.md entry, if added: the app or Node.js may have moved

  // Sleep stops the clock; on waking the recorder reopens connections that rarely survive a sleep,
  // or, after 15 minutes or more asleep, stops and saves the recording and says why.
  powerMonitor.on('suspend', () => {
    Promise.resolve()
      .then(() => recorder.onSleep())
      .catch(report);
  });
  powerMonitor.on('resume', () => {
    checkQuit();
    Promise.resolve()
      .then(() => recorder.onWake())
      .catch(report);
    setTimeout(() => meetingsJobTick('wake'), 10 * 1000).unref(); // after the network is back, usually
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
    watchHeldSignIn();
  } else if (needsSetup()) {
    // (A permission that stopped working after an update was cleared above, so the card asks for it afresh.)
    // First run, or signed out: setup shows on the controls, which are there at once.
    showSetup();
  } else if (!auth.status().signedIn && !getSettings().signin_prompted && auth.mode() !== 'console') {
    setSettings({ signin_prompted: true });
    setTimeout(() => startSignIn(), 1500);
  }
  launchEvents(); // before the updates: what they report about the last install carries the user ID
  setInterval(trackActive, ACTIVE_CHECK_MS).unref();
  startUpdates();
  // Once per version, in the background and never during a recording: what older versions left behind goes, without asking (lib/tidy.js).
  // Opened again after an older copy was quit for this one: that copy goes to the Trash now, not in a while.
  if (process.argv.includes(TIDY_NOW)) require('./lib/tidy').tidyCopies({ exe: app.getPath('exe'), version: PLUGIN.version, trash: (p) => shell.trashItem(p), log }).catch(() => {});
  require('./lib/tidy').tidyLater({ installed: INSTALLED, version: PLUGIN.version, exe: app.getPath('exe'), dataDir: DATA, trash: (p) => shell.trashItem(p), busy: () => quitting || updatesBusy(), doneVersion: () => getSettings().tidied_version, markDone: (v) => setSettings({ tidied_version: v }), log });
  log('info', 'recorder ready', { version: PLUGIN.version, port, platform: `${process.platform}-${process.arch}`, servers: SERVERS.name });
  tasksReady = true;
  for (const task of pendingTasks.splice(0)) runTask(task);
}

/**
 * At launch: installed (the first launch of all), updated (another version ran last), opened, the user properties,
 * and any permission that changed while Call.md was closed. Nothing when analytics is off.
 */
function launchEventsNow() {
  if (!analytics.enabled()) return;
  const s = getSettings();
  const seen = analytics.remember();
  const version = PLUGIN.version || pkg.version;
  // Analytics' own memory is new, but Call.md ran before (an update to the first version with analytics): not an install.
  const before = SETTINGS_AT_LAUNCH || {};
  const usedBefore = Boolean(before.welcomed || (before.setup || {}).done || before.last_version);
  let updated = false;
  if (seen.fresh && !usedBefore) track('callmd_app_installed', { install_kind: INSTALLED ? 'standalone' : 'plugin' });
  else if (seen.last_version !== version) {
    updated = true;
    track('callmd_update_installed', { from_version: seen.last_version || before.last_version || undefined });
  }
  analytics.identify(auth && auth.status().signedIn ? auth.status().userId || null : null);
  track('callmd_app_opened', { source: updated ? 'update' : 'manual', signed_in: Boolean(auth && auth.status().signedIn), setup_done: Boolean((s.setup || {}).done) });
  analytics.remember({ last_version: version, ...(seen.install_day ? {} : { install_day: new Date().toISOString().slice(0, 10) }) });
  setUserProperties();
  trackPermissions();
  trackActive();
}

const ACTIVE_CHECK_MS = 10 * 60_000;
/** Once each UTC day while Call.md runs, the day it is opened included. */
function trackActiveNow() {
  if (!quitting && analytics.newDay()) track('callmd_app_active');
}

/** The user properties (lib/analytics.js USER_PROPERTIES): choices and counts, never content. */
function setUserPropertiesNow() {
  if (!analytics.enabled()) return;
  const s = getSettings();
  const seen = analytics.remember();
  analytics.setUserProperties({
    signed_in: Boolean(auth && auth.status().signedIn),
    setup_done: Boolean((s.setup || {}).done),
    assistant_default: (s.assistants || {}).default || undefined,
    coaching: s.coaching !== false,
    summary: s.summary !== false,
    detect_calls: s.detect_calls !== false,
    show_tips: s.show_tips !== false,
    open_calls: s.open_calls,
    screen_default: s.screen_default === 'off' ? 'off' : 'display',
    recordings: Analytics.recordingsBand(seen.recordings || 0),
    install_day: seen.install_day,
  });
}

/** The recorder's events (lib/recorder.js this.track): a recording's number is added here, from analytics' memory. */
function trackFromRecorderNow(name, props = {}) {
  if (!analytics.enabled()) return;
  if (name === 'callmd_recording_started') {
    const n = (analytics.remember().recordings || 0) + 1;
    analytics.remember({ recordings: n });
    track(name, { ...props, first: n === 1 });
    if ([1, 2, 6, 21].includes(n)) setUserProperties(); // the band changed
    return;
  }
  if (name === 'callmd_recording_ready') {
    const first = !analytics.remember().first_ready;
    if (first) analytics.remember({ first_ready: true });
    track(name, { ...props, first });
    return;
  }
  track(name, props);
}

/**
 * Another Call.md holds the lock. Every 2.x copy shares one data folder, so an older copy left open (call.md-v2.app
 * from the old install script, say) keeps this one from starting: a short alert asks to quit it, and Quit it asks
 * that copy to quit as Cmd+Q would (Electron turns SIGTERM into a normal quit), waits for it to close, then opens
 * this copy again, which moves the old one to the Trash at once. Anything else (the same copy opened twice, a newer
 * copy) quits quietly as before.
 *
 * Electron never finishes starting a copy that lost the lock (app.whenReady() does not resolve), so neither its
 * dialogs nor app.relaunch can be used here: macOS shows the alert (osascript) and open -n starts the new copy.
 */
async function askToQuitOlderCopy() {
  if (!IS_MAC || !INSTALLED) return;
  const Tidy = require('./lib/tidy');
  const bundle = Tidy.bundleOf(process.execPath);
  for (;;) {
    let older = null;
    try {
      older = await Tidy.runningOlderCopy({ exe: process.execPath, version: PLUGIN.version });
    } catch {
      older = null;
    }
    if (!older) return;
    if ((await olderCopyAlert(bundle)) !== 'quit') return;
    try {
      process.kill(older.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    // Its own quit may wait for a recording to finish: up to a minute, then the alert again if it still runs.
    const since = Date.now();
    while (Date.now() - since < 60_000) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        process.kill(older.pid, 0);
      } catch {
        // -n: a new copy, as this one (the same app) is still running for a moment.
        require('child_process').spawn('/usr/bin/open', ['-n', bundle, '--args', TIDY_NOW], { detached: true, stdio: 'ignore' }).unref();
        return;
      }
    }
  }
}
const TIDY_NOW = '--tidy-copies-now'; // opened again after an older copy quit: move it to the Trash at once

/** macOS's alert, with Call.md's icon: resolves to 'quit' or 'cancel' (also when it cannot be shown). */
function olderCopyAlert(bundle) {
  const icon = path.join(bundle || '', 'Contents', 'Resources', 'Call.md.icns');
  const script = [
    'on run argv',
    '  set iconFile to POSIX file (item 1 of argv)',
    '  activate',
    '  try',
    '    set r to display dialog "An older Call.md is open. Quit it to continue." with title "Call.md" buttons {"Cancel", "Quit it"} default button "Quit it" cancel button "Cancel" with icon iconFile',
    '  on error number -128',
    '    return "cancel"',
    '  end try',
    '  if button returned of r is "Quit it" then return "quit"',
    '  return "cancel"',
    'end run',
  ];
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', [...script.flatMap((line) => ['-e', line]), icon], (error, stdout) => resolve(!error && String(stdout).trim() === 'quit' ? 'quit' : 'cancel'));
  });
}

const taskbarAction = IS_WIN && Taskbar.command(process.argv);
if (taskbarAction) {
  // Tasks only address a running instance. A stale task must not boot another recorder.
  app.requestSingleInstanceLock({ taskbarAction });
  app.exit(0);
} else if (!app.requestSingleInstanceLock()) {
  askToQuitOlderCopy()
    .catch(() => {})
    .finally(() => app.exit(0));
} else {
  app.on('second-instance', (_event, argv, _cwd, data) => {
    const action = IS_WIN && (data?.taskbarAction || Taskbar.command(argv));
    if (action) return runTask(action);
    // Opened again from Finder, Spotlight, the Start Menu or a relaunch: show the controls. Opened again while it waits
    // to close for a recording still processing, by a person or by the plugin asking for it, Call.md stays open.
    callOffQuit('reopened');
    const byPerson = Startup.openedByPerson(argv);
    if (widget) showControls({ byPerson });
    // A person opening it (on Windows and Linux, a pinned taskbar icon too) also gets the window back; the plugin
    // starting the recorder in the background does not.
    if (appWindow && byPerson) appWindow.reveal();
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
    if (quitBySignal) beginQuit('signal');
    else if (quitDirect || quitting) beginQuit('quit');
    else if (!recorder) quitOnBoot = true;
    else {
      log('info', 'quit asked from outside Call.md (the Dock, ⌘Q or the system)');
      requestQuit({ fromMenu: true }).catch(report);
    }
  });
  // Coming to the front: the Claude and ChatGPT apps are looked up again (installed or removed meanwhile).
  app.on('browser-window-focus', () => recheckInstalled());
  // The Dock tile clicked: the controls come back, as when Call.md is opened again, and the app window opens.
  app.on('activate', () => {
    // The Dock icon: the controls, and the window as it was left; Call.md no longer closes once a recording is ready.
    callOffQuit('reopened');
    if (widget) showControls({ byPerson: true });
    if (appWindow) appWindow.reveal();
  });
  // A signal (a Linux logout, an older copy's "Quit it") saves a recording and quits, as a menu Quit does, but never
  // installs an update: that could ask for a password, or be cut off, half way.
  const onSignal = () => {
    quitBySignal = true;
    quitApp();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  process.on('uncaughtException', (error) => log('error', 'uncaught', { error: String(error && error.stack) }));
  process.on('unhandledRejection', (error) => log('error', 'unhandled rejection', { error: String((error && error.stack) || error) }));
  const restorePageNotices = PageNotice.listen({
    app, Notification, platform: process.platform, report,
    list: () => P.listMeetingIds(DATA),
    open: row => appWindow?.open(null, { row }),
  });
  app.whenReady().then(boot).then(restorePageNotices).catch((error) => {
    log('error', 'boot failed', { error: String(error && error.stack) });
    app.exit(1);
  });
}
