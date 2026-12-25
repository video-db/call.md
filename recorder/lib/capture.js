'use strict';

/**
 * Capture through the VideoDB capture binary: the microphone ("me") and
 * system audio ("them"), and a single window as the video ("screen") when
 * the user picks one with the screen icon. The binary ships with the videodb
 * SDK for macOS (arm64, x64) and Windows x64; recording a window needs a
 * binary that knows getWindows (macOS only for now).
 *
 * Recording a window is switched off in this release (WINDOW_RECORDING,
 * lib/release.js): the capture program published with the videodb package
 * cannot record one. While it is off, Call.md records audio only, never asks
 * the binary about windows, and shows nothing about them.
 *
 * A binary whose getWindows says supportsPlaceholder and supportsSwitchWindow
 * starts every recording with the placeholder video channel "window:none" (a
 * gray card) and moves the video to a window with switchWindow; with
 * supportsSetWindowEnabled it turns the window's video off (the gray card)
 * and on again with setWindowEnabled. Older ones record a window only when
 * it is chosen before the start.
 *
 * Window titles stay on this computer: they come from getWindows for the
 * picker and are never logged, saved or sent anywhere from here. Channels
 * carry only the window's opaque token.
 *
 * A newer capture program on macOS also writes the call into one video file
 * on this Mac and sends it to VideoDB after the call; that file is then the
 * meeting's recording (lib/delivery.js). Its process is not ended at Stop: it
 * is handed to the delivery, which keeps it until the file has arrived. The
 * capture says whether it writes a file by listing it (listLocalRecordings)
 * right after the start; one that does not know the command records as before.
 */

const { createCaptureLog } = require('./capture-log');
const { meetingSignal } = require('./meeting');

/**
 * Whether this release records a window. One switch for the recorder, the
 * controls, Settings, the menus, the command line and the tools. Turn it on
 * only together with a published capture program that can record a window.
 */
const { WINDOW_RECORDING, captureConfig, capturePin, pinFor } = require('./release');

/**
 * The SDK checks its capture program at every start against its own pin and installs that one if it
 * differs, which undid Call.md's pin (recorder/lib/release.json, capture 0.3.6 on Windows): its
 * installer is told Call.md's choice instead. Returns the client.
 */
// The name the capture program sends VideoDB with every request (x-videodb-client), so VideoDB can tell
// which app recorded: capture 0.3.7 and later, SDK 0.4.3 with clientName. One place for every client Call.md makes.
const CLIENT_NAME = 'call-md';
function withCapturePin(client, platform = process.platform) {
  const installer = client && client.binaryManager && client.binaryManager.installer;
  if (installer && installer.binaryConfig && typeof installer.binaryConfig === 'object') installer.binaryConfig = captureConfig(installer.binaryConfig);
  if (client && client.binaryManager) followProcesses(client.binaryManager, platform === 'win32' ? realPixels(client.binaryManager) : undefined);
  return client;
}

const COMPAT_LAYER = '__COMPAT_LAYER'; // Windows gives a program it starts the compatibility settings named here

/**
 * Windows: the first time the capture program runs from a folder, Windows tells it a scaled display's size in scaled
 * pixels (1280 x 800 for 1920 x 1200 at 150%). Without hardware video encoding that size is used, and a recording of
 * the display never begins. HighDpiAware makes the program see the real size. The SDK gives it Call.md's own
 * environment, so the setting is in there only while the SDK starts it: no other program Call.md starts gets it.
 * An SDK that starts it in another way only leaves a line in the log. Returns what to call right after each start.
 */
function realPixels(binary) {
  const { getBinaryCommand, start } = binary;
  if (typeof getBinaryCommand !== 'function' || typeof start !== 'function') {
    queueMicrotask(noRealPixels); // the log hears a client only once it is made
    return undefined;
  }
  let back = null;
  const restore = () => {
    if (back) back();
    back = null;
  };
  // The program should have started by now: it did not, or this SDK starts it later.
  const missed = () => {
    if (back) noRealPixels();
    restore();
  };
  // The SDK asks for the command right before it starts the program, with nothing in between.
  binary.getBinaryCommand = function command(...args) {
    const found = getBinaryCommand.apply(this, args);
    const old = process.env[COMPAT_LAYER];
    if (!back && !/(^|\s)HighDpiAware(\s|$)/i.test(old || '')) {
      back = () => {
        if (old === undefined) delete process.env[COMPAT_LAYER];
        else process.env[COMPAT_LAYER] = old;
      };
      process.env[COMPAT_LAYER] = old ? `${old} HighDpiAware` : 'HighDpiAware';
      queueMicrotask(missed); // for a start that first had to install the program
    }
    return found;
  };
  binary.start = function begin(...args) {
    try {
      return start.apply(this, args);
    } finally {
      missed();
    }
  };
  return restore;
}

let saidNoRealPixels = false;
/** One line a launch. recorder.log copies what the console says in the SDK's name (capture-log.js). */
function noRealPixels() {
  if (saidNoRealPixels) return;
  saidNoRealPixels = true;
  console.warn('VideoDB Capture: the program did not get the setting for scaled displays');
}

// The capture programs this launch started that still run. They are inside the app, so an update waits for them.
const running = new Set();

/** Keeps each process the SDK starts: the SDK forgets its own as soon as it is told to end it. started: called right after each start. */
function followProcesses(binary, started = () => {}) {
  let current = binary.process;
  const follow = (child) => {
    if (!child || !child.pid || typeof child.once !== 'function') return;
    running.add(child);
    child.once('exit', () => running.delete(child));
  };
  follow(current);
  Object.defineProperty(binary, 'process', {
    configurable: true,
    enumerable: true,
    get: () => current,
    set(child) {
      started();
      current = child;
      follow(child);
    },
  });
}

/** Waits up to ms until every capture program this launch started has ended. It never ends one itself. */
async function captureEnded(ms) {
  const until = performance.now() + ms;
  const left = () => [...running].some((child) => child.exitCode === null && child.signalCode === null);
  while (left() && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  return !left();
}
const { deadline } = require('./deadline');

const SUPPORTED_TARGETS = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']);
const LIST_CHANNELS_TIMEOUT_MS = 30_000;
const LIST_WINDOWS_TIMEOUT_MS = 10_000;
const LIST_FILES_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 10_000; // a capture that does not answer a pause, resume or stop by then is hung
const SHUTDOWN_TIMEOUT_MS = 3_000; // then the capture process is killed
// The capture program's start asks VideoDB a few things and answers in a second or two; one that took a minute
// and then said "Request timeout" was waited for in full. By this time it is given up, and the start can go again.
const START_TIMEOUT_MS = 20_000;
const STALE_ASKS = 3; // a window that keeps going between the pick and the start: asked again at most this often
const TRACK_OF = { me: 'mic', them: 'system_audio', screen: 'screen' };
/** What the binary sends about the recorded window. The SDK's CaptureClient does not pass these on, so they are read from its binaryManager. */
const WINDOW_EVENTS = ['window-suspended', 'window-resumed', 'window-closed', 'window-switched'];
const WINDOW_CODES = ['TARGET_NOT_FOUND', 'WINDOW_CAPTURE_UNSUPPORTED', 'INVALID_CHANNELS', 'INVALID_REQUEST', 'NOT_RECORDING', 'SWITCH_FAILED', 'UNKNOWN_COMMAND'];
/** The video channel that streams a gray card until a window is chosen (a binary with supportsPlaceholder). */
const PLACEHOLDER = 'window:none';

function platformSupport(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  if (SUPPORTED_TARGETS.has(target)) return { supported: true, target };
  return {
    supported: false,
    target,
    reason: `Recording needs macOS 13 or later (Apple silicon or Intel), Windows x64 or Linux x64. This computer is ${target}.`,
  };
}

const withTimeout = (promise, ms, message) => deadline(promise, ms, message);

/** Thrown when a start is called off (Stop, Quit) before the capture runs. */
class CaptureCancelled extends Error {
  constructor() {
    super('The recording was cancelled before it started.');
    this.code = 'cancelled';
  }
}

const STORAGE_START_TEXT = 'Not enough disk space to record. Free some space, then try again.';
const BATTERY_START_TEXT = 'The battery is too low. Plug in, then try again.';
const WINDOW_START_TEXT = "Call.md can't see that window. Wake the display or choose another window.";
const STATE_START_TEXT = "Call.md can't save to this disk. Check the disk, then try again.";

/** A start failure in words anyone can follow. */
function friendlyStartError(error) {
  const message = String((error && error.message) || error || 'Recording could not start.');
  const lowered = message.toLowerCase();
  // Capture 0.3.10 could not use its local storage at startup (it says RECORDING_STATE_ERROR and ends): nothing was recorded.
  if (message.includes('RECORDING_STATE_ERROR')) return STATE_START_TEXT;
  // Capture 0.3.10 checks the battery before every start: nothing was recorded.
  if (message.includes('INSUFFICIENT_BATTERY')) return BATTERY_START_TEXT;
  // Capture 0.3.4 checks the disk before it starts: nothing was recorded. (Capture 0.3.10 says "Storage is full. Free up space to start recording."; Call.md keeps its own words for it.)
  if (message.includes('INSUFFICIENT_STORAGE') || /insufficient storage|not enough (disk )?space|storage is full/.test(lowered)) return STORAGE_START_TEXT;
  // Capture 0.3.10 on macOS starts a window recording only once a frame is written: none within 3 s (the display asleep).
  if (message.includes('NATIVE_START_FAILED')) return WINDOW_START_TEXT;
  if (lowered.includes('permission') || lowered.includes('denied') || lowered.includes('not authorized')) return PERMISSION_TEXT.both;
  if (lowered.includes('process is not running') || lowered.includes('process exited') || lowered.includes('not initialized')) {
    return 'The audio capture stopped while the recording was starting. Try again.';
  }
  return message;
}

/**
 * What a missing macOS permission costs, in one short line for the controls, the notification and a failed start:
 * the button beside it (Allow) does the step, so the words never explain where to click.
 */
const PERMISSION_TEXT = Object.freeze({
  microphone: 'Call.md needs the microphone to record your side.',
  'screen-capture': 'Call.md needs screen permission to record.',
  both: 'Call.md needs microphone or screen permission to record.',
});

/** A macOS permission the recorder needs and does not have yet ('microphone', 'screen-capture', or 'both'). */
/**
 * The microphone could not start (none connected, a driver): the capture session it was asked in cannot be started
 * again ("A local recording session cannot be restarted"), so the recorder starts a new one without the microphone.
 */
class MicUnavailable extends Error {
  constructor(said) {
    super('The microphone could not start.');
    this.name = 'MicUnavailable';
    this.said = said;
  }
}

class PermissionNeeded extends Error {
  constructor(permission) {
    super(PERMISSION_TEXT[permission] || PERMISSION_TEXT.both);
    this.code = 'permission_needed';
    this.permission = permission;
  }
}

const isRefused = (status) => status === 'denied' || status === 'restricted';
/** Whether version a is b or later ("0.3.8" and so on); false for anything that is not a version. */
function atLeast(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  if (pa.length !== 3 || pa.some((n) => !Number.isInteger(n))) return false;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return true;
}
// Whether the capture program records without Screen & System Audio Recording (the microphone alone): from 0.3.8,
// which checks the screen permission only when a screen is recorded; 0.3.6 and 0.3.7 checked it at every start.
// Read from the pinned version for this computer (lib/release.json), which the installer puts in place.
const SCREEN_OPTIONAL = atLeast((pinFor(capturePin()) || {}).version, '0.3.8');
// From 0.3.10 the capture program runs a start and a stop in the order they arrive, so a stop sent while the start is
// still waiting ends it at once (the start answers CAPTURE_INTERRUPTED and nothing is left behind). Earlier programs
// finish the start first, so the stop waits for it there.
const ORDERED_STOP = atLeast((pinFor(capturePin()) || {}).version, '0.3.10');

/**
 * Asks for a macOS permission and says what macOS answered. The SDK (0.4.3) returns "granted" whenever the
 * capture program only reports that it asked ({ requested: true }), so a refused Screen & System Audio Recording
 * read as granted; the capture program's own permission-status event, which comes first, says the real status.
 */
async function askPermission(client, kind, { lateMs = 1500 } = {}) {
  let reported = null;
  let heard = null;
  const manager = client && client.binaryManager;
  const hear = (e) => {
    if (e && e.permission === kind && typeof e.status === 'string') {
      reported = e.status;
      if (heard) heard();
    }
  };
  const listening = Boolean(manager && typeof manager.on === 'function');
  if (listening) manager.on('permission-status', hear);
  try {
    const answer = await client.requestPermission(kind);
    return reported || answer;
  } catch (error) {
    // The request can time out while macOS's question waits for the person; the program's report of their answer
    // may come just after (seen: "denied" 37 ms after the timeout). Wait a moment for it before giving up.
    if (!reported && listening && /timed out|timeout/i.test(String((error && error.message) || error))) {
      await new Promise((resolve) => {
        heard = resolve;
        setTimeout(resolve, lateMs);
      });
    }
    if (reported) return reported;
    throw error;
  } finally {
    if (listening && typeof manager.removeListener === 'function') manager.removeListener('permission-status', hear);
  }
}

/** The capture program ended the start because the host's stop reached it first (0.3.10): a Stop, not a failure. */
function isInterrupted(error) {
  if (!error) return false;
  if (error.code === 'CAPTURE_INTERRUPTED') return true;
  const message = String(error.message || error);
  try {
    const parsed = JSON.parse(message);
    if (parsed && parsed.code === 'CAPTURE_INTERRUPTED') return true;
  } catch {
    // not JSON
  }
  return message.includes('CAPTURE_INTERRUPTED');
}

/**
 * The error code the binary answered with. The SDK turns an error answer
 * into an Error whose message is the answer as JSON ({"code": ..., "message": ...}).
 */
function binaryErrorCode(error) {
  if (!error) return null;
  if (typeof error.code === 'string' && WINDOW_CODES.includes(error.code)) return error.code;
  const message = String(error.message || error);
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed.code === 'string') return parsed.code;
  } catch {
    // not JSON
  }
  const found = WINDOW_CODES.find((code) => message.includes(code));
  if (found) return found;
  return /unknown command/i.test(message) ? 'UNKNOWN_COMMAND' : null;
}

/**
 * The channels to record: the microphone and the computer's audio, and the
 * chosen window (or the gray-card placeholder) as the primary video. The SDK
 * sends this one to the binary as { channel_id: "window:<token>", type:
 * "video", store: true, is_primary: true }, and VideoDB files it as the
 * session's screen. No name: a title never goes into a channel.
 */
function buildChannels({ mic = null, system = null, window = null, placeholder = false, display = null, withMic = true, withSystem = true } = {}) {
  // A side whose macOS permission is off is left out: the other side records on its own.
  const channels = [
    ...(withMic ? [{ channelId: mic ? mic.id : 'mic', type: 'audio', record: true, store: true }] : []),
    ...(withSystem ? [{ channelId: system ? system.id : 'system_audio', type: 'audio', record: true, store: true }] : []),
  ];
  // A whole display instead of a window: its channel id as the capture program lists it ("display:1").
  const shown = display && typeof display.id === 'string' && DISPLAY_ID.test(display.id) ? display.id : null;
  const video = shown || (window && typeof window.token === 'string' && window.token ? `window:${window.token}` : placeholder ? PLACEHOLDER : null);
  if (video) channels.push({ channelId: video, type: 'video', record: true, store: true, isPrimary: true });
  return channels;
}

const DISPLAY_ID = /^display:[A-Za-z0-9_-]{1,64}$/;

/**
 * The displays a capture program lists (listChannels), numbered as macOS
 * does: [{ id: "display:1", name, index }]. Names are the display's own
 * ("Built-in Retina Display"), never anything on screen.
 */
function displaysOf(channels) {
  const list = channels && channels.displays;
  const items = list && typeof list[Symbol.iterator] === 'function' ? Array.from(list) : [];
  const out = [];
  for (const d of items) {
    const id = d && typeof d.id === 'string' ? d.id : d && typeof d.channelId === 'string' ? d.channelId : '';
    if (!DISPLAY_ID.test(id) || out.some((x) => x.id === id)) continue;
    out.push({ id, name: String((d && d.name) || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || `Display ${out.length + 1}`, index: out.length + 1 });
  }
  return out;
}

/**
 * What a binary's getWindows answer says it can do: list windows,
 * start with the gray card (window:none), switch the window during a
 * recording, turn its video off and on, and add a window to a recording
 * that started without one (always false today).
 */
function capsOf(result) {
  const r = result && typeof result === 'object' ? result : {};
  const yes = (flag) => r.supported === true && r[flag] === true;
  return {
    windows: r.supported === true,
    placeholder: yes('supportsPlaceholder'),
    switchWindow: yes('supportsSwitchWindow'),
    setWindowEnabled: yes('supportsSetWindowEnabled'),
    addWindowMidRecording: yes('supportsAddWindowMidRecording'),
  };
}

/**
 * Whether the screen icon can record a window here, for the controls and
 * Settings. shipped: whether this release records a window at all; when it
 * does not, nothing is said about windows (text: null). Only macOS records a
 * window; there the binary decides, and what the last capture found out
 * about this runtime is kept (support: { supported, key }).
 */
function windowSupport({ platform = process.platform, support = null, runtimeKey = null, shipped = WINDOW_RECORDING } = {}) {
  if (!shipped) return { available: false, reason: 'not_shipped', text: null };
  if (platform !== 'darwin') return { available: false, reason: 'platform', text: 'Recording a window works on macOS only for now.' };
  if (support && support.supported === false && support.key && support.key === runtimeKey) {
    return { available: false, reason: 'old_binary', text: "This version of Call.md's recorder can't record a window yet." };
  }
  return { available: true, reason: null, text: null };
}

class AudioCapture {
  /**
   * onExit(info) runs when the capture process ends without being asked to
   * (a crash, or the SDK's health check ending a hung process): from then on
   * nothing is captured until restart() runs. The SDK's own restart is off,
   * because it brings the process back without the recording.
   */
  /**
   * onWindow(event, payload) gets the binary's window-suspended,
   * window-resumed and window-closed for the window being recorded (their
   * payloads carry no title). pending: true when the event is about the
   * window a switch is moving to, before the switch answered. A
   * window-switched that comes after its switch gave up arrives as
   * ('window-switched', { late: true, token }).
   */
  /**
   * delivery: the Delivery (lib/delivery.js) that looks after recording files.
   * It hears what every capture process of this capture says about files, and
   * gets the process at Stop when the recording wrote one.
   */
  constructor({ CaptureClient, apiUrl, log = () => {}, platform = process.platform, onExit = null, onWindow = null, onNotice = null, onMeeting = null, onLive = null, commandTimeoutMs = COMMAND_TIMEOUT_MS, startTimeoutMs = START_TIMEOUT_MS, delivery = null, orderedStop = ORDERED_STOP }) {
    this.CaptureClient = CaptureClient;
    this.orderedStop = orderedStop;
    this.stops = new WeakMap(); // client -> its one stop (capture 0.3.10: shared by every path)
    this.shutdowns = new WeakMap(); // client -> its one shutdown (the same)
    this.apiUrl = apiUrl;
    this.log = log;
    this.platform = platform;
    this.onExit = onExit;
    this.onWindow = onWindow;
    this.onNotice = onNotice; // the recorder's notices (capture 0.3.4): a silent microphone, no sound, the disk filling up
    this.onMeeting = onMeeting; // capture 0.3.5: another app's call starts or ends (meeting-detected, meeting-ended)
    // Capture 0.3.6 on macOS starts at once: the start means the file on this computer records, and recording-live says
    // when the live streams are there (or the LIVE_UNAVAILABLE notice that they will not be). instant: this binary does that.
    this.onLive = onLive;
    this.recordingId = null; // what the capture program calls the recording that runs
    this.absent = { me: false, them: false }; // a side left out because its macOS permission is off (set at each start)
    this.instant = false;
    this.liveState = null; // null, 'connecting' (started, streams to come) or 'live'
    this.commandTimeoutMs = commandTimeoutMs;
    this.startTimeoutMs = startTimeoutMs;
    this.delivery = delivery;
    this.local = false; // this capture process writes the recording into a file on this computer (null: it could not say)
    this.wroteFile = false; // one of this call's capture processes said it does
    this.starts = 0; // capture processes that recorded in this session: more than one leaves more than one file
    this.client = null;
    this.closed = false; // stopped for good: nothing may start again
    this.stopping = false; // and its process is being told so: it still notices calls
    this.token = null;
    this.sessionId = null;
    this.windowChannel = null; // the video channel the session records: "window:<token>", or the placeholder
    this.pendingChannel = null; // the channel a switch is moving the video to
    this.lateChannel = null; // a switch that gave up waiting: its window-switched still counts
    this.onSwitched = null;
    this.caps = { windows: null, placeholder: false, switchWindow: false, setWindowEnabled: false, addWindowMidRecording: false }; // from the last getWindows
    this.programLog = createCaptureLog(log); // what the capture program says about itself, in recorder.log
  }

  /**
   * isCancelled: checked between steps, so a Stop during a macOS permission
   * prompt never starts the capture.
   *
   * windows: list this process's windows once it runs (macOS), which says
   * whether the binary can record one and start with the gray card.
   *
   * chooseWindow({ found, list, stale }): when given, asked after that list,
   * before anything records, for the window to record. found is the first
   * list; list() asks this process again (tokens are good only for the
   * process that listed them). It resolves to a window from that list
   * ({ token, app }), or null for none. stale: the window chosen was gone at
   * the start, so it is asked again.
   *
   * Resolves to { window, windowError, placeholder, caps }: the window being
   * recorded (or null), why a chosen window could not be recorded (a binary
   * error code), whether the video is the gray-card placeholder, and what
   * the binary can do. windowWanted: a window was picked or is to be picked,
   * so a missing permission says it is for the window too.
   */
  async start(sessionToken, sessionId, { isCancelled = () => false, chooseWindow = null, windows = Boolean(chooseWindow), windowWanted = false, resolution = null, appPermissions = null, noMic = false, createSession = null, onCancel = null } = {}) {
    this.token = sessionToken;
    this.sessionId = sessionId;
    this.recordingId = null;
    this.absent = { me: false, them: false }; // a side left out because its macOS permission is off
    this.windowChannel = null;
    this.pendingChannel = null;
    this.lateChannel = null;
    if (this.closed) throw new CaptureCancelled();
    const client = withCapturePin(new this.CaptureClient({ sessionToken, ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}), restartOnError: false, clientName: CLIENT_NAME }));
    this.client = client;
    this.local = false;
    this.programLog.attach(client);
    // Before anything is sent: the capture program may ask about files of earlier calls as soon as it runs.
    if (this.delivery && sessionId) this.delivery.recordingIn(client, sessionId);
    const gone = () => this.closed || this.client !== client || isCancelled();
    // A stop sent while the start waits (capture 0.3.10 on). It shares the client's one stop with every other path
    // (stopClient), so the start's own end and the recorder's teardown add no second one.
    let toldStop = false;
    const stopWhileStarting = () => {
      if (!toldStop) this.log('info', 'a stop during the start, sent at once');
      toldStop = true;
      this.stopClient(client).catch(() => {});
    };
    const bail = async () => {
      if (this.client === client) this.client = null;
      await this.quietShutdown(client);
      throw new CaptureCancelled();
    };
    this.stateError = false;
    client.on('error', (e) => {
      if (e && e.code === 'RECORDING_STATE_ERROR' && this.client === client) this.stateError = true;
      this.log('error', 'capture client error', { error: String((e && e.message) || e), ...(e && typeof e.code === 'string' ? { code: e.code } : {}) });
    });
    client.on('recording:error', (e) => this.log('error', 'recording error', { error: String((e && e.error) || e) }));
    client.on('recording-notice', (notice) => {
      if (this.client !== client || this.closed || !this.onNotice) return;
      // Kept, as it may come before the recorder is live: the live streams will not come (capture 0.3.6).
      if (notice && notice.code === 'LIVE_UNAVAILABLE') this.liveUnavailable = notice.active !== false;
      this.onNotice(notice || {});
    });
    // Listened to before the start, as the SDK asks: the binary may say it before the start's reply.
    this.instant = false;
    this.liveState = null;
    this.liveUnavailable = false;
    client.on('recording-started', (e) => {
      if (this.client === client && !this.recordingId && e && typeof e.recordingId === 'string') this.recordingId = e.recordingId;
      if (this.client !== client || this.closed || this.liveState === 'live') return;
      if (e && e.live === 'connecting') this.liveState = 'connecting';
    });
    client.on('recording-live', (e) => {
      if (this.client !== client || this.closed) return;
      this.liveState = 'live';
      this.log('info', 'the live streams are ready');
      if (this.onLive) this.onLive(e || {});
    });
    this.hearMeetings(client);
    client.on('shutdown', (info) => {
      if (this.client !== client || this.closed) return; // asked to stop, or already replaced
      this.log('error', 'the capture process ended', { code: info && info.code, signal: info && info.signal });
      if (this.onExit) this.onExit(info || {});
    });
    const binary = client.binaryManager;
    if (binary && typeof binary.on === 'function') {
      for (const name of WINDOW_EVENTS) {
        binary.on(name, (payload) => this.windowEvent(client, name, payload));
      }
    }

    const statuses = {};
    if (this.platform === 'darwin') {
      // System audio on macOS comes through ScreenCaptureKit, which needs Screen Recording access.
      // A permission granted while the app runs counts only after a restart.
      for (const kind of ['microphone', 'screen-capture']) {
        try {
          statuses[kind] = await askPermission(client, kind);
          this.log('info', 'permission', { kind, status: statuses[kind] });
        } catch (e) {
          this.log('warn', 'permission request failed', { kind, error: String((e && e.message) || e) });
        }
        if (gone()) return bail();
      }
      // macOS's answers as Call.md itself reads them (systemPreferences) count too: the capture program's request can
      // time out before the person answers, and then a refused microphone would be asked for and refuse the start.
      let app = null;
      try {
        app = typeof appPermissions === 'function' ? appPermissions() : null;
      } catch {
        app = null;
      }
      for (const kind of ['microphone', 'screen-capture']) if (app && isRefused(app[kind])) statuses[kind] = app[kind];
      // Kept for the call: the recorder says a permission is missing only when it is (recorder.js tick).
      this.permissions = { ...statuses };
      // No microphone: the call records their side and the screen. No Screen & System Audio Recording: nothing, as the
      // capture program (0.3.6, 0.3.7) refuses every start without it, even the microphone alone. The code that leaves
      // the computer's audio out stays for when it checks the screen only when one is recorded.
      const refused = ['microphone', 'screen-capture'].filter((kind) => isRefused(statuses[kind]));
      if (refused.includes('screen-capture') && !SCREEN_OPTIONAL) {
        await this.shutdown();
        throw new PermissionNeeded('screen-capture');
      }
      if (refused.length === 2) {
        await this.shutdown();
        throw new PermissionNeeded('both');
      }
      this.absent = { me: refused.includes('microphone'), them: refused.includes('screen-capture') };
      if (refused.length) this.log('warn', 'recording without a side, its permission is off', { permission: refused[0] });
    }
    // A second start after the microphone could not start (MicUnavailable): without it, said as a device, not a permission.
    if (noMic) this.absent = { ...this.absent, me: true, device: true };
    const noScreen = this.absent.them;

    let mic = null;
    let system = null;
    let displays = [];
    let channelListFailed = false;
    try {
      const channels = await withTimeout(client.listChannels(), LIST_CHANNELS_TIMEOUT_MS, 'listChannels timed out');
      mic = channels.mics && channels.mics.default;
      system = channels.systemAudio && channels.systemAudio.default;
      displays = displaysOf(channels);
    } catch (e) {
      channelListFailed = true;
      this.log('warn', 'listChannels failed, using default channel ids', { error: String((e && e.message) || e) });
    }
    if (gone()) return bail();
    this.instant = await this.startsInstantly(client);
    if (gone()) return bail();

    // What the binary can do with windows, and the window to record, asked while nothing records yet. The picker waits for the user.
    let window = null;
    let windowError = null;
    let found = null;
    if (windows && this.platform === 'darwin' && !noScreen) {
      found = await this.listWindows(client);
      if (gone()) return bail();
    }
    const ask = async (stale) => {
      try {
        return await chooseWindow({ found: stale ? null : found, list: () => this.listWindows(client), stale });
      } catch (error) {
        if (gone()) return bail();
        await this.shutdown();
        throw error;
      }
    };
    if (chooseWindow && !noScreen) {
      window = await ask(false);
      if (gone()) return bail();
    }
    // A whole display chosen before the recording: found again by its id in this process's list.
    let display = null;
    let displayError = null;
    if (window && window.display) {
      // The default (main) display is the first the capture program lists; a chosen one is found by its id.
      display = window.display.main ? displays[0] || null : displays.find((d) => d.id === window.display.id) || null;
      // A display remembered from an earlier choice: by its name when its id changed, else the main one.
      if (!display && window.display.remembered) display = (window.display.name && displays.find((d) => d.name === window.display.name)) || displays[0] || null;
      // A failed query says nothing about whether the display is still connected.
      if (!display) displayError = channelListFailed ? 'LIST_CHANNELS_FAILED' : 'TARGET_NOT_FOUND';
      window = null;
    }
    // No window chosen: the gray card, when the binary can start with it and move it to a window later.
    let placeholder = !noScreen && !window && !display && !displayError && this.caps.placeholder && this.caps.switchWindow;

    if (!sessionId && typeof createSession === 'function') {
      if (gone()) return bail();
      try {
        sessionId = await createSession();
      } catch (error) {
        if (gone()) return bail();
        await this.shutdown();
        throw error;
      }
      this.sessionId = sessionId;
      if (gone()) return bail();
      if (this.delivery && sessionId) this.delivery.recordingIn(client, sessionId);
    }

    for (let asked = 0; ; ) {
      if (gone()) return bail();
      const channels = buildChannels({ mic, system, window, display, placeholder: !window && !display && placeholder, withMic: !this.absent.me, withSystem: !this.absent.them });
      this.log('info', 'starting capture', { channels: channels.map((c) => c.channelId) });
      // Set before the start: the binary may say the window is minimized, or could not be captured, before it answers.
      this.windowChannel = window ? `window:${window.token}` : placeholder ? PLACEHOLDER : null;
      // A Stop while the start waits reaches the capture program at once, after the start it ends (capture 0.3.10).
      // Heard only while the start waits: once it has answered, a Stop belongs to whatever comes next (a new picker,
      // the recording), not to this start.
      let offCancel = this.orderedStop && typeof onCancel === 'function' ? onCancel(stopWhileStarting) : null;
      const detach = () => {
        if (offCancel) offCancel();
        offCancel = null;
      };
      try {
        // Video quality from Settings (capture 0.3.4): 720p unless 1080p was chosen. Audio only is unaffected.
        await withTimeout(
          Promise.resolve().then(() => client.startSession({ sessionId, channels, ...(resolution ? { resolution } : {}) })),
          this.startTimeoutMs,
          'The capture did not start the recording in time.'
        );
        detach();
        break;
      } catch (error) {
        detach();
        this.windowChannel = null;
        // A stop that reached the start (CAPTURE_INTERRUPTED) is a Stop, never a failed start: nothing to say or retry.
        if (!(error && error.code === 'timeout') && (gone() || isInterrupted(error))) return bail();
        if (error && error.code === 'timeout') {
          const cancelled = gone();
          // Ended at once: a polite shutdown would wait behind the start that hangs. Nothing of it is kept.
          if (this.client === client) this.client = null;
          if (this.delivery) this.delivery.recordingOver(client);
          try {
            if (client.binaryManager && typeof client.binaryManager.kill === 'function') client.binaryManager.kill();
          } catch {
            // already gone
          }
          if (cancelled) throw new CaptureCancelled();
          // The capture program said it cannot use the disk and then never answered: that is the reason, not the silence.
          if (this.stateError) {
            this.log('warn', 'the capture program could not use its storage and did not answer the start');
            throw new Error(STATE_START_TEXT);
          }
          this.log('warn', 'the capture did not answer the start in time, ended it', { ms: this.startTimeoutMs });
          throw error;
        }
        if (gone()) return bail();
        // No working microphone (a PC without one, or a device that fails to open: "Failed to start microphone
        // capture" on Windows): the call records the computer's audio and the screen without it, once, as when its
        // permission is off, in a new capture session (MicUnavailable), and the recorder says so.
        const said = String((error && error.message) || error);
        if (!this.absent.me && !this.absent.them && /failed to start microphone|microphone capture|no (audio )?input device/i.test(said)) {
          // Not again in this session: VideoDB refuses to start a session twice. The recorder starts a new one.
          this.log('warn', 'the microphone could not start, starting again without it', { error: said.slice(0, 200) });
          await this.shutdown();
          throw new MicUnavailable(said.slice(0, 200));
        }
        if (resolution && resolution !== '720p' && String((error && error.message) || error).includes('INVALID_RESOLUTION')) {
          // This recorder will not record at that quality: nothing started, so start again at the default.
          this.log('warn', 'the recorder refused the video quality, recording in 720p', { resolution });
          resolution = null;
          continue;
        }
        const code = window || placeholder ? binaryErrorCode(error) : null;
        if (window && code === 'TARGET_NOT_FOUND' && asked < STALE_ASKS) {
          // The window went between the pick and the start: the binary checks it before anything records, so ask again.
          asked += 1;
          this.log('info', 'the chosen window is gone, asking again');
          window = await ask(true);
          if (gone()) return bail();
          continue;
        }
        if (window && (code === 'TARGET_NOT_FOUND' || code === 'WINDOW_CAPTURE_UNSUPPORTED' || code === 'INVALID_CHANNELS')) {
          // The audio matters most: it records without the window, and the recorder says why.
          this.log('warn', 'the window could not be recorded, recording without it', { code });
          windowError = code;
          window = null;
          if (code === 'WINDOW_CAPTURE_UNSUPPORTED') placeholder = false;
          continue;
        }
        const displayCode = display ? binaryErrorCode(error) : null;
        if (display && (displayCode === 'TARGET_NOT_FOUND' || displayCode === 'INVALID_CHANNELS' || displayCode === 'WINDOW_CAPTURE_UNSUPPORTED')) {
          // The display could not be recorded: the audio goes on without it, and the recorder says why.
          this.log('warn', 'the display could not be recorded, recording without it', { code: displayCode });
          displayError = displayCode;
          display = null;
          continue;
        }
        if (!window && placeholder && (code === 'TARGET_NOT_FOUND' || code === 'WINDOW_CAPTURE_UNSUPPORTED' || code === 'INVALID_CHANNELS')) {
          this.log('warn', 'the gray card could not start, recording audio only', { code });
          placeholder = false;
          continue;
        }
        await this.shutdown();
        // The capture program could not use its local storage and ended (capture 0.3.10): say that, not that it stopped.
        if (this.stateError) throw new Error(STATE_START_TEXT);
        const lowered = String((error && error.message) || error).toLowerCase();
        // What the capture program said, as it said it: the code and its own words (no meeting content is in them).
        this.log('warn', 'the capture refused to start', { code: binaryErrorCode(error), error: String((error && error.message) || error).slice(0, 300), channels: channels.map((c) => c.channelId) });
        if (this.platform === 'darwin' && /permission|denied|not authorized|not permitted|tcc/.test(lowered)) {
          throw new PermissionNeeded(lowered.includes('microphone') ? 'microphone' : 'screen-capture');
        }
        throw new Error(friendlyStartError(error));
      } finally {
        detach();
      }
    }
    if (gone()) {
      // Cancelled while the capture was starting: stop what just began (a stop already sent with the start is the same one).
      await this.stopClient(client).catch(() => {});
      return bail();
    }
    this.starts += 1;
    if (!this.startedAt) this.startedAt = Date.now(); // the call's first start: closing its file takes longer for a longer call
    this.local = await this.writesFile(client, sessionId);
    if (gone()) {
      // Called off right after it began: nothing of it is kept or sent.
      this.local = false;
      await this.stopClient(client).catch(() => {});
      return bail();
    }
    if (this.local) this.wroteFile = true;
    return { window, windowError, ...(display || displayError ? { display, displayError } : {}), placeholder: !window && !display && placeholder, caps: { ...this.caps }, local: this.local, instant: this.instant, missing: { ...this.absent } };
  }

  /**
   * Whether this binary starts at once and says recording-live later (capture 0.3.6 on macOS, getCapabilities'
   * instantStart). An SDK or binary that does not say so starts as before: the start waits for the streams.
   */
  async startsInstantly(client) {
    if (typeof client.getCapabilities !== 'function') return false;
    try {
      const caps = await withTimeout(Promise.resolve().then(() => client.getCapabilities()), LIST_CHANNELS_TIMEOUT_MS, 'getCapabilities timed out');
      const instant = Boolean(caps && caps.instantStart === true);
      if (instant) this.log('info', 'the capture starts at once; the live streams follow');
      return instant;
    } catch (e) {
      this.log('warn', 'asking the capture what it can do failed', { error: String((e && e.message) || e) });
      return false;
    }
  }

  /**
   * Whether this capture process writes the recording into a file on this
   * computer (a newer capture program on macOS): it lists one for this
   * session right after the start. One that does not know the command, or
   * lists none, records as before. Null when it could not say (a damaged file
   * of another call can fail the whole list): the delivery asks again after Stop.
   */
  async writesFile(client, sessionId) {
    if (!this.delivery || !client.binaryManager || typeof client.binaryManager.sendCommand !== 'function') return false;
    try {
      const answer = await withTimeout(Promise.resolve().then(() => client.binaryManager.sendCommand('listLocalRecordings', {})), LIST_FILES_TIMEOUT_MS, 'listLocalRecordings timed out');
      if (!answer || !Array.isArray(answer.recordings)) throw new Error('The answer has no list.');
      const mine = answer.recordings.some((r) => r && r.sessionId === sessionId && (r.stage === 'recording' || r.stage === 'finalizing'));
      if (mine) this.log('info', 'the capture writes the recording into a file on this computer');
      return mine;
    } catch (error) {
      const code = binaryErrorCode(error);
      if (code === 'UNKNOWN_COMMAND') return false;
      this.log('warn', 'asking the capture about its recording file failed', { code: code || null, timeout: Boolean(error && error.code === 'timeout') });
      return null;
    }
  }

  /** The windows and displays again, from the process peek started (kept for the next click): no new process or question. */
  async relist(cancelled = () => false) {
    const client = this.client;
    if (cancelled()) return null;
    if (!client || this.closed) throw new Error('The capture process that listed has ended.');
    // The Windows picker needs the same channel IDs as startSession, never window titles.
    const found = this.platform === 'win32' ? { supported: true, windows: [] } : await this.listWindows(client, cancelled);
    // Calling listChannels on a stopped SDK client can start its process again.
    if (this.client !== client || cancelled()) return null;
    try {
      found.displays = displaysOf(await withTimeout(client.listChannels(), LIST_CHANNELS_TIMEOUT_MS, 'listChannels timed out'));
    } catch (e) {
      found.displays = [];
      this.log('warn', 'listing the displays failed', { error: String((e && e.message) || e) });
    }
    return this.client === client && !cancelled() ? found : null;
  }

  /** The recording wrote a file, or may have: its process goes to the delivery, which keeps it until the file has arrived. */
  handOver(client) {
    if (this.client === client) this.client = null;
    const lengthSec = this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : null;
    this.delivery.keep(client, this.sessionId, { several: this.starts > 1, lengthSec, unsure: this.local === null && !this.wroteFile });
  }

  /**
   * A window event from the binary, only about the video this process
   * records (or the window a switch is moving to); one from an earlier
   * process is old news.
   */
  windowEvent(client, name, payload) {
    if (this.client !== client || this.closed) return;
    const p = payload && typeof payload === 'object' ? payload : {};
    const channel = typeof p.channelId === 'string' ? p.channelId : null;
    if (name === 'window-switched') {
      if (channel && channel === this.pendingChannel && this.onSwitched) this.onSwitched(channel);
      else if (channel && channel === this.lateChannel) {
        // The switch gave up waiting, and the binary did it after all.
        this.lateChannel = null;
        this.windowChannel = channel;
        if (this.onWindow) this.onWindow(name, { late: true, token: channel === PLACEHOLDER ? null : channel.slice('window:'.length) });
      }
      return;
    }
    if (!this.windowChannel && !this.pendingChannel) return;
    if (channel && channel !== this.windowChannel && channel !== this.pendingChannel) return;
    const pending = Boolean(channel && channel === this.pendingChannel && channel !== this.windowChannel);
    if (this.onWindow) this.onWindow(name, { reason: typeof p.reason === 'string' ? p.reason : null, pending });
  }

  /**
   * Moves the session's video to another window of this process (token)
   * during the recording (switchWindow). The binary says window-switched
   * before it answers; either counts. A window video that is off stays off.
   * Resolves to { ok: true, channelId } or { ok: false, code }: a binary
   * error code (INVALID_REQUEST, WINDOW_CAPTURE_UNSUPPORTED, NOT_RECORDING,
   * TARGET_NOT_FOUND, SWITCH_FAILED), 'timeout', or 'no_capture'. An older
   * binary answers UNKNOWN_COMMAND, and from then on this capture does not
   * offer to switch.
   */
  async switchWindow(token) {
    if (!token) return { ok: false, code: 'INVALID_REQUEST' };
    const r = await this.windowCommand('switchWindow', { channelId: `window:${token}` }, { race: true });
    if (!r.ok && r.code === 'UNKNOWN_COMMAND') this.caps.switchWindow = false;
    return r;
  }

  /**
   * Turns the window's video off (the gray card; the binary sends no window
   * events while it is off) or on again (setWindowEnabled). On with a token:
   * that window, switched to first if it is not the one shown. Resolves to
   * { ok: true, channelId, enabled, suspended } (suspended: the window is
   * minimized or hidden, so the gray card stays until window-resumed) or
   * { ok: false, code } like switchWindow.
   */
  async setWindowEnabled(enabled, token = null) {
    const params = { enabled: Boolean(enabled), ...(token ? { channelId: `window:${token}` } : {}) };
    const r = await this.windowCommand('setWindowEnabled', params, { race: false });
    if (!r.ok && r.code === 'UNKNOWN_COMMAND') this.caps.setWindowEnabled = false;
    return r;
  }

  /** switchWindow or setWindowEnabled, named by the channel the session shows now (sourceChannelId). */
  async windowCommand(name, params, { race = false } = {}) {
    const client = this.client;
    if (!client || this.closed) return { ok: false, code: 'no_capture' };
    const target = typeof params.channelId === 'string' ? params.channelId : null;
    const sent = { ...params, ...(this.windowChannel ? { sourceChannelId: this.windowChannel } : {}) };
    this.pendingChannel = target && target !== this.windowChannel ? target : null;
    this.lateChannel = null;
    let confirmed;
    const said = new Promise((resolve) => {
      confirmed = resolve;
    });
    this.onSwitched = (channel) => confirmed({ channelId: channel });
    try {
      const ask = Promise.resolve().then(() => client.binaryManager.sendCommand(name, sent));
      const reply = await withTimeout(race && this.pendingChannel ? Promise.race([ask, said]) : ask, this.commandTimeoutMs, `${name} timed out`);
      if (this.client !== client) return { ok: false, code: 'no_capture' };
      const shown = reply && typeof reply.channelId === 'string' && reply.channelId.startsWith('window:') ? reply.channelId : target || this.windowChannel;
      if (shown) this.windowChannel = shown;
      const out = { ok: true, channelId: this.windowChannel };
      if (name === 'setWindowEnabled') {
        out.enabled = reply && typeof reply.enabled === 'boolean' ? reply.enabled : Boolean(params.enabled);
        out.suspended = Boolean(reply && reply.suspended === true);
      }
      return out;
    } catch (error) {
      const code = error && error.code === 'timeout' ? 'timeout' : binaryErrorCode(error) || 'error';
      if (code === 'timeout' && this.pendingChannel) this.lateChannel = this.pendingChannel;
      this.log('warn', `${name} failed`, { code });
      return { ok: false, code };
    } finally {
      this.pendingChannel = null;
      this.onSwitched = null;
    }
  }

  /**
   * A capture process for the window picker before a recording: it asks for
   * Screen & System Audio Recording on macOS and lists the windows. Nothing
   * records. listWindows() lists again (Refresh); shutdown() ends it.
   */
  async peek(sessionToken, cancelled = () => false) {
    if (this.closed) throw new CaptureCancelled();
    const client = withCapturePin(new this.CaptureClient({ sessionToken, ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}), restartOnError: false, clientName: CLIENT_NAME }));
    this.client = client;
    // Permission can outlive the process. Free the slot before a replacement sender tries to open.
    client.once('shutdown', () => {
      if (this.client === client) this.client = null;
    });
    this.programLog.attach(client); // the lister says what it says about itself in recorder.log too; the list itself is a command's answer, never logged
    if (this.delivery) this.delivery.listingIn(client);
    client.on('error', (e) => {
      this.log('error', 'capture client error', { error: String((e && e.message) || e), ...(e && typeof e.code === 'string' ? { code: e.code } : {}) });
    });
    if (this.platform === 'darwin') {
      let status = null;
      try {
        status = await askPermission(client, 'screen-capture');
      } catch (e) {
        this.log('warn', 'permission request failed', { kind: 'screen-capture', error: String((e && e.message) || e) });
      }
      if (cancelled()) return null;
      if (this.client !== client) return null;
      if (isRefused(status)) {
        await this.shutdown();
        throw new PermissionNeeded('screen-capture');
      }
    }
    this.hearMeetings(client);
    const found = await this.relist(cancelled);
    return found;
  }

  /**
   * The windows this capture process can record: { supported, windows, reason }.
   * reason: 'platform' (the binary records no windows here), 'old_binary' (it
   * does not know getWindows) or 'error'. The list holds titles: it goes to
   * the picker only, never to the log.
   */
  async listWindows(client = this.client, cancelled = null) {
    if (!client) return { supported: false, windows: [], reason: 'error' };
    try {
      // A later SDK may add listWindows(); until then the command goes to the binary directly.
      const ask = typeof client.listWindows === 'function' ? () => client.listWindows() : () => client.binaryManager.sendCommand('getWindows', {});
      const result = await withTimeout(Promise.resolve().then(() => cancelled && (cancelled() || this.client !== client) ? null : ask()), LIST_WINDOWS_TIMEOUT_MS, 'getWindows timed out');
      const windows = result && Array.isArray(result.windows) ? result.windows : [];
      if (client === this.client) this.caps = capsOf(result);
      if (!result || result.supported !== true) return { supported: false, windows: [], reason: 'platform', caps: capsOf(null) };
      return { supported: true, windows, reason: null, caps: capsOf(result) };
    } catch (error) {
      const code = binaryErrorCode(error);
      if (client === this.client) this.caps = capsOf(null);
      if (code === 'UNKNOWN_COMMAND') return { supported: false, windows: [], reason: 'old_binary', caps: capsOf(null) };
      if (code === 'WINDOW_CAPTURE_UNSUPPORTED') return { supported: false, windows: [], reason: 'platform', caps: capsOf(null) };
      this.log('warn', 'listing windows failed', { code: code || null, timeout: Boolean(error && error.code === 'timeout') });
      return { supported: false, windows: [], reason: 'error', caps: capsOf(null) };
    }
  }

  /**
   * Starts the capture again in the same session after its process ended:
   * a new process, the same recording. Every track runs until told otherwise.
   * The old process's window tokens died with it: chooseWindow finds the
   * window again in the new one's list. Resolves like start().
   */
  async restart({ isCancelled = () => false, chooseWindow = null, windows = Boolean(chooseWindow) || this.caps.windows === true } = {}) {
    if (this.closed || !this.sessionId) throw new CaptureCancelled();
    const old = this.client;
    this.client = null;
    if (old) await this.quietShutdown(old);
    // A recording started without its microphone (it could not start) goes on without it.
    return this.start(this.token, this.sessionId, { isCancelled, chooseWindow, windows, noMic: Boolean(this.absent && this.absent.device) });
  }

  /** One capture command, given up after a while so a hung capture cannot hang a pause, resume or mute. */
  command(name, run) {
    const client = this.client;
    if (!client) return Promise.reject(Object.assign(new Error('The audio capture is not running.'), { code: 'no_capture' }));
    return withTimeout(Promise.resolve().then(() => run(client)), this.commandTimeoutMs, `The audio capture did not answer (${name}).`);
  }

  /** Stop capturing some sides: "me" is the microphone, "them" the computer's audio. */
  pauseSides(sides) {
    const tracks = sides.filter((s) => !this.absent[s]).map((s) => TRACK_OF[s]).filter(Boolean);
    return tracks.length ? this.command('pause', (c) => c.pauseTracks(tracks)) : Promise.resolve();
  }

  resumeSides(sides) {
    const tracks = sides.filter((s) => !this.absent[s]).map((s) => TRACK_OF[s]).filter(Boolean);
    return tracks.length ? this.command('resume', (c) => c.resumeTracks(tracks)) : Promise.resolve();
  }

  /**
   * Stops the recording. A capture that wrote a file is not ended: it is
   * closing that file now, and its process goes to the delivery (even when
   * the stop did not answer in time: ending it now would cut the file short).
   */
  async stop() {
    this.closed = true;
    this.stopping = true;
    const client = this.client;
    if (!client) return;
    const keep = this.local !== false && this.delivery;
    try {
      await this.stopClient(client);
    } catch (e) {
      this.log('warn', 'capture stop failed', { error: String((e && e.message) || e) });
    } finally {
      if (keep) {
        if (this.client === client) this.handOver(client);
      } else await this.shutdown();
    }
  }

  /**
   * Capture 0.3.5 detects another app's meeting while it runs: a camera in use, or an app on the microphone
   * for 10 s (macOS 14+, Windows); meeting-ended 15 s after both stop. The recorder and the host never count.
   * Signals only: nothing starts or stops because of them.
   */
  hearMeetings(client) {
    for (const [event, kind] of [['meeting-detected', 'detected'], ['meeting-ended', 'ended']]) {
      client.on(event, (e) => {
        if (this.client !== client || (this.closed && !this.stopping) || !this.onMeeting) return;
        this.onMeeting(meetingSignal(kind, e));
      });
    }
  }

  async shutdown() {
    const client = this.client;
    this.client = null;
    if (!client) return;
    this.ending = client;
    try {
      await this.quietShutdown(client);
    } finally {
      if (this.ending === client) this.ending = null;
    }
  }

  /**
   * Ends the capture process at once (it stopped answering), even one already
   * being shut down. One that wrote a file is handed to the delivery instead:
   * it gets the time the capture program needs to close the file.
   */
  kill() {
    this.closed = true;
    if (this.local !== false && this.delivery && this.client) {
      this.handOver(this.client);
      return;
    }
    const clients = [this.client, this.ending].filter(Boolean);
    this.client = null;
    this.ending = null;
    for (const client of clients) {
      try {
        if (client.binaryManager && typeof client.binaryManager.kill === 'function') client.binaryManager.kill();
      } catch {
        // already gone
      }
    }
  }

  /**
   * The stop of a capture process's session. From capture 0.3.10 every path (the Stop heard during the start, the
   * start's own end, the recorder's teardown) shares one, so it is sent at most once; earlier programs get each call as before.
   */
  stopClient(client) {
    const run = () => withTimeout(Promise.resolve().then(() => client.stopSession()), this.commandTimeoutMs, 'The audio capture did not stop in time.');
    if (!this.orderedStop) return run();
    if (!this.stops.has(client)) this.stops.set(client, run());
    return this.stops.get(client);
  }

  /** Ends a capture process; one that does not answer is killed. From capture 0.3.10 a process is shut down once, whoever asks. */
  quietShutdown(client) {
    if (!this.orderedStop) return this.shutdownClient(client);
    if (!this.shutdowns.has(client)) this.shutdowns.set(client, this.shutdownClient(client));
    return this.shutdowns.get(client);
  }

  async shutdownClient(client) {
    if (this.delivery) this.delivery.listingOver(client);
    if (this.delivery) this.delivery.recordingOver(client);
    try {
      // SDK 0.4.3's shutdown waits for every recording it knows of to finish processing unless told not to;
      // Call.md follows the processing itself (delivery.js), so the process only closes what it has and stops.
      await withTimeout(Promise.resolve().then(() => client.shutdown({ waitForProcessing: false })), SHUTDOWN_TIMEOUT_MS, 'shutdown timed out');
    } catch (e) {
      this.log('warn', 'capture shutdown failed', { error: String((e && e.message) || e) });
      try {
        if (client.binaryManager && typeof client.binaryManager.kill === 'function') client.binaryManager.kill();
      } catch {
        // already gone
      }
    }
  }
}

module.exports = { CLIENT_NAME,
  withCapturePin,
  captureEnded,
  meetingSignal,
  AudioCapture,
  platformSupport,
  friendlyStartError,
  STORAGE_START_TEXT,
  BATTERY_START_TEXT,
  WINDOW_START_TEXT,
  STATE_START_TEXT,
  binaryErrorCode,
  buildChannels,
  capsOf,
  windowSupport,
  PLACEHOLDER,
  WINDOW_RECORDING,
  SUPPORTED_TARGETS,
  PermissionNeeded, MicUnavailable,
  PERMISSION_TEXT,
  SCREEN_OPTIONAL,
  ORDERED_STOP,
  isInterrupted,
  atLeast,
  askPermission,
  CaptureCancelled,
  COMMAND_TIMEOUT_MS,
  START_TIMEOUT_MS,
  WINDOW_EVENTS,
  displaysOf,
};
