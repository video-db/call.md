'use strict';

/** Fakes for the VideoDB SDK and the capture client, recording what the recorder asks for. */

const { assertFixturePaths } = require('./temp.cjs');
const T = require('../lib/transcript');
const P = require('../lib/paths');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const assert = require('node:assert/strict');

/**
 * No test ever writes to the real ~/Call.md: every test file that loads this
 * one gets a throwaway meetings folder, whatever the shell had set, and a test
 * can point the meetings folder at its own with useMeetingsDir.
 */
function useMeetingsDir(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-meetings-'))) {
  process.env.CALL_MD_MEETINGS_DIR = dir;
  assertFixturePaths();
  return dir;
}
useMeetingsDir();

/** Takes the next planned failure for a call, if any (state.fail[name] is a list of errors). */
function failure(state, name) {
  const list = state.fail && state.fail[name];
  return list && list.length ? list.shift() : null;
}

/** Stands for the ws socket inside the SDK's connection: answers pings unless told not to. */
class FakeRaw extends EventEmitter {
  constructor(owner) {
    super();
    this.owner = owner;
    this.readyState = 1;
    this.answerPings = true;
    this.pings = 0;
    this.terminated = false;
  }

  ping() {
    this.pings += 1;
    if (this.answerPings) setImmediate(() => this.emit('pong'));
  }

  terminate() {
    this.terminated = true;
    this.readyState = 3;
    this.owner.close();
  }
}

class FakeSocket {
  constructor(state) {
    this.connectionId = `ws-${state.sockets.length + 1}`;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.state = state;
    if (state.pingable) this._connection = new FakeRaw(this);
    state.sockets.push(this);
  }

  /** state.connectPlan: 'ok', 'fail' or 'hang' for each connection in turn (default 'ok'). */
  async connect() {
    const plan = (this.state.connectPlan && this.state.connectPlan.shift()) || 'ok';
    if (plan === 'hang') return new Promise(() => {});
    if (plan === 'fail') {
      this.closed = true;
      throw new Error('websocket url request failed');
    }
    return this;
  }

  push(msg) {
    this.state.keepLine(this, msg);
    if (this.waiters.length) this.waiters.shift()({ value: msg, done: false });
    else this.queue.push(msg);
  }

  async close() {
    this.closed = true;
    if (this._connection) this._connection.readyState = 3;
    while (this.waiters.length) this.waiters.shift()({ value: undefined, done: true });
  }

  receive() {
    const self = this;
    return {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (self.queue.length) return Promise.resolve({ value: self.queue.shift(), done: false });
            if (self.closed) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => self.waiters.push(resolve));
          },
          return() {
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  }
}

/** The error VideoDB's SDK throws for an HTTP error answer (InvalidRequestError), with the API's message as its cause. */
function httpError(status, message) {
  const error = new Error(`Error ${status}: Bad Request`);
  error.name = 'InvalidRequestError';
  error.response = { status, data: { success: false, message } };
  error.cause = message;
  return error;
}

/** The error VideoDB's SDK throws for a 401 (an expired credential). */
function authError() {
  const error = new Error('Authentication Error: ');
  error.name = 'AuthenticationError';
  return error;
}

function fakeSdk(overrides = {}) {
  const state = {
    sockets: [],
    usage: { creditBalance: 25 }, // the SDK turns the API's credit_balance into creditBalance
    exported: false,
    events: [],
    alerts: [],
    disabledAlerts: [],
    transcripts: [],
    timeline: null,
    sessionConfig: null,
    sessions: [],
    generated: [],
    transcriptStops: [],
    transcriptQueries: [],
    statusQueries: [],
    storedTranscript: {}, // rtstream id -> what getTranscript returns
    kept: {}, // rtstream id -> the final lines sent live, which VideoDB stores too
    // Like VideoDB: a final line of a side is stored with the stream it was said on.
    keepLine: (socket, msg) => {
      const line = msg && msg.channel === 'transcript' && T.transcriptEventFromMessage(msg, 'me');
      const run = state.transcripts.findLast((x) => x.wsId === socket.connectionId);
      if (run && line) (state.kept[run.id] ||= []).push({ text: line.text, start: line.start / 1000, end: line.end / 1000 });
    },
    startTranscriptFailures: 0,
    generateReply: null,
    generateError: null,
    sessionStatus: null,
    rtstreams: null, // a list (or a function returning one) to replace the session's two streams
    connectKeys: [],
    connectPlan: [],
    fail: {},
    pingable: false,
    collections: [{ id: 'c-1', name: 'call.md Recordings' }],
    // The mixed recording (mix.js). streamExport: what POST rtstream/<id>/export answers, for every stream:
    // 'finalizing' (VideoDB is still finishing it, the default), 'ready', 'none' (nothing recorded), or a
    // function (id, n) returning an answer body or throwing. A stream id in exportPlan takes the next item of its
    // list first (a word as above, or a body). Ready answers carry exportDurations[id] (60 by default) and exportExtra[id].
    streamExport: 'finalizing',
    exportPlan: {},
    exportDurations: {},
    exportExtra: {},
    exportCalls: [],
    audioLengths: {},
    // renderStart: 'job' (a job to ask about, the default), 'done' (answered at once), or an error to throw, for each
    // render in turn (renderStarts, a list) or for all (renderStart). renderResult: what asking about a job answers:
    // 'done' (the default), 'processing', 'failed', or a function (jobUrl, n).
    renderStart: 'job',
    renderStarts: [],
    renderResult: 'done',
    renders: [],
    renderPolls: [],
    // Saving the mixed recording as a video (recorder.js saveVideo): VideoDB makes an MP4 of the render (downloads),
    // then takes that file in as a video (uploads). downloadStart / uploadStart: 'job' (the default), 'done'
    // (answered at once) or an error to throw; a list in downloadStarts / uploadStarts is used first, one per call.
    // downloadResult / uploadResult: what asking about a job answers: 'done' (the default), 'processing', 'failed',
    // an answer body, or a function (jobUrl, n). savedVideoId: the id of the video an upload makes.
    downloadStart: 'job',
    downloadStarts: [],
    downloadResult: 'done',
    downloads: [],
    downloadPolls: [],
    uploadStart: 'job',
    uploadStarts: [],
    uploadResult: 'done',
    uploads: [],
    uploadPolls: [],
    savedVideoId: 'm-mix-1',
    ...overrides,
  };
  const fileUrl = (n) => `https://files.example/mix-${n}.mp4`;
  const savedVideo = () => ({ id: state.savedVideoId, stream_url: 'https://stream.example/saved.m3u8', player_url: 'https://console.videodb.io/player?url=saved', length: '600.0' });
  const exportBody = (id, word) => {
    if (word && typeof word === 'object') return word;
    if (word === 'none') throw httpError(400, 'No recording found for this stream.');
    if (word === 'finalizing') throw httpError(400, 'Recording is still finalizing. Try again shortly.');
    if (word === 'ready') {
      return { success: true, data: { videoId: `a-${id}`, name: `${id} - Recording`, duration: state.exportDurations[id] ?? 60, ...(state.exportExtra[id] || {}) } };
    }
    throw new Error(`unexpected export plan ${word}`);
  };
  state.collectionPatches = [];
  const vhttp = {
    patch: async (urlSeries, body) => {
      state.collectionPatches.push({ path: urlSeries.join('/'), body });
      return { success: true };
    },
    post: async (urlSeries, body, options, poll) => {
      const [kind, id, action] = urlSeries;
      if (kind === 'rtstream' && action === 'export') {
        state.exportCalls.push({ id, poll });
        const planned = failure(state, 'exportStream');
        if (planned) throw planned;
        const list = state.exportPlan[id];
        if (list && list.length) return exportBody(id, list.shift());
        const n = state.exportCalls.filter((c) => c.id === id).length;
        return typeof state.streamExport === 'function' ? state.streamExport(id, n) : exportBody(id, state.streamExport);
      }
      if (kind === 'editor' && id === 'download') {
        state.downloads.push({ body, poll });
        const planned = failure(state, 'startDownload');
        if (planned) throw planned;
        const n = state.downloads.length;
        const plan = state.downloadStarts.length ? state.downloadStarts.shift() : state.downloadStart;
        if (plan instanceof Error) throw plan;
        if (plan === 'done') return { success: true, status: 'done', data: { downloadUrl: fileUrl(n) } };
        return { success: true, status: 'processing', data: { outputUrl: `https://api.example/async-response/download-${n}` } };
      }
      if (kind === 'collection' && action === 'upload') {
        state.uploads.push({ collectionId: id, body, poll });
        const planned = failure(state, 'startUpload');
        if (planned) throw planned;
        const n = state.uploads.length;
        const plan = state.uploadStarts.length ? state.uploadStarts.shift() : state.uploadStart;
        if (plan instanceof Error) throw plan;
        if (plan === 'done') return { success: true, status: 'done', data: { id: state.savedVideoId, streamUrl: 'https://stream.example/saved.m3u8', playerUrl: 'https://console.videodb.io/player?url=saved', length: '600.0' } };
        return { success: true, status: 'processing', data: { outputUrl: `https://api.example/async-response/upload-${n}` } };
      }
      if (kind === 'editor') {
        state.renders.push({ body, poll });
        const n = state.renders.length;
        const plan = state.renderStarts.length ? state.renderStarts.shift() : state.renderStart;
        if (plan instanceof Error) throw plan;
        if (plan === 'done') return { success: true, status: 'done', data: { streamUrl: `https://stream.example/mix-${n}.m3u8`, playerUrl: `https://console.videodb.io/player?url=mix-${n}` } };
        return { success: true, status: 'processing', data: { outputUrl: `https://api.example/async-response/render-${n}` } };
      }
      throw new Error(`unexpected POST ${urlSeries.join('/')}`);
    },
    get: async (urlSeries, options, poll) => {
      const [url] = urlSeries;
      if (url === 'rtstream' && urlSeries[3] === 'status') {
        state.statusQueries.push(urlSeries[1]);
        return { success: true, data: state.transcriptStatusOn ? await state.transcriptStatusOn(urlSeries[1]) : { status: 'running' } };
      }
      const saving = /\/(download|upload)-(\d+)$/.exec(String(url));
      if (saving) {
        const [, what, job] = saving;
        const polls = what === 'download' ? state.downloadPolls : state.uploadPolls;
        polls.push({ url, poll });
        const planned = failure(state, what === 'download' ? 'downloadStatus' : 'uploadStatus');
        if (planned) throw planned;
        const n = polls.filter((p) => p.url === url).length;
        const plan = what === 'download' ? state.downloadResult : state.uploadResult;
        const result = typeof plan === 'function' ? plan(url, n) : plan;
        if (result && typeof result === 'object') return result;
        if (result === 'processing') return { success: true, status: 'processing', data: { outputUrl: url } };
        if (result === 'failed') return { success: false, status: 'failed', message: what === 'download' ? 'Download failed.' : 'Upload failed.' };
        return { success: true, status: 'done', response: { success: true, data: what === 'download' ? { download_url: fileUrl(job) } : savedVideo() } };
      }
      state.renderPolls.push({ url, poll });
      const planned = failure(state, 'renderStatus');
      if (planned) throw planned;
      const n = state.renderPolls.filter((p) => p.url === url).length;
      const result = typeof state.renderResult === 'function' ? state.renderResult(url, n) : state.renderResult;
      if (result && typeof result === 'object') return result;
      if (result === 'processing') return { success: true, status: 'processing', data: { outputUrl: url } };
      if (result === 'failed') return { success: false, status: 'failed', message: 'Render failed.' };
      const job = url.split('-').pop();
      return { success: true, status: 'done', response: { success: true, data: { stream_url: `https://stream.example/mix-${job}.m3u8`, player_url: `https://console.videodb.io/player?url=mix-${job}` } } };
    },
  };
  // A transcript start, through the SDK or Call.md's own request (body: what VideoDB was sent). Like VideoDB,
  // a start that works says transcript_started on the connection it names.
  state.startTranscriptOn = async (id, body = {}) => {
    const planned = failure(state, 'startTranscript');
    if (planned) throw planned;
    if (state.startTranscriptFailures > 0) {
      state.startTranscriptFailures -= 1;
      throw new Error('The stream is not capturing audio yet.');
    }
    if (typeof state.refuseTranscript === 'function') {
      const said = state.refuseTranscript(body);
      if (said) throw Object.assign(new Error(said), { response: { status: 400, data: { success: false, message: said } } });
    }
    const wsId = body.ws_connection_id;
    state.transcripts.push({ id, wsId, ...(body.model_name ? { model: body.model_name } : {}), ...(body.speaker_labels ? { labels: true } : {}), ...(body.language_code ? { language: body.language_code } : {}) });
    const socket = state.sockets.find((w) => w.connectionId === wsId);
    if (socket && !state.silentStarts) socket.push({ channel: 'rtstream', rtstream_id: id, data: { type: 'transcript_started' } });
    return {};
  };
  const stream = (id, channelId, createdAt = 1) => ({
    id,
    channelId,
    createdAt,
    startTranscript: async (wsId) => state.startTranscriptOn(id, { ws_connection_id: wsId }),
    stopTranscript: async (mode) => {
      if (state.stopTranscriptOn) return state.stopTranscriptOn(id, mode);
      const planned = failure(state, 'stopTranscript');
      if (planned) throw planned;
      state.transcriptStops.push({ id, mode });
      return {};
    },
    getTranscript: async (cfg) => {
      state.transcriptQueries.push({ id, ...cfg });
      if (state.getTranscriptOn) return state.getTranscriptOn(id, cfg);
      if (state.storedTranscript[id]) return state.storedTranscript[id];
      const { start = 0, end = Infinity } = cfg || {};
      return { transcriptions: (state.kept[id] || []).filter((l) => l.start >= start && l.start <= end).sort((a, b) => a.start - b.start) };
    },
    indexAudio: async (cfg) => {
      state.indexConfigs = [...(state.indexConfigs || []), { id, ...cfg }];
      return index(id, cfg.socketId);
    },
    getSceneIndex: async (indexId) => index(id, null, indexId),
  });
  const index = (id, socketId, indexId = `idx-${id}`) => ({
    rtstreamIndexId: indexId,
    socketId,
    createAlert: async (eventId, callbackUrl, wsId) => {
      state.alerts.push({ id, eventId, callbackUrl, wsId });
      return `al-${state.alerts.length}`;
    },
    disableAlert: async (alertId) => {
      state.disabledAlerts.push(alertId);
    },
  });
  const mic = stream('rts-mic', 'mic:default');
  const sys = stream('rts-sys', 'system_audio:default');
  state.stream = stream;
  state.videoUpdates = [];
  state.indexed = [];
  const video = state.video = {
    id: 'm-video',
    name: 'm-video',
    update: async (o) => {
      if (state.updateError) throw state.updateError;
      state.videoUpdates.push(o);
      if (o && o.name) video.name = o.name;
    },
    indexSpokenWords: async (languageCode) => {
      state.indexed.push(languageCode === undefined ? 'auto' : languageCode);
      return { success: true };
    },
    streamUrl: 'https://stream.example/v.m3u8',
    playerUrl: 'https://console.videodb.io/player?url=https://stream.example/v.m3u8',
    length: '600',
    generateStream: async (timeline) => {
      state.timeline = timeline;
      return 'https://stream.example/clip.m3u8';
    },
  };
  const conn = {
    vhttp,
    checkUsage: async () => {
      if (state.usageError) throw state.usageError;
      return state.usage;
    },
    getCollections: async () => state.collections,
    createCollection: async (name) => ({ id: 'c-new', name }),
    getCollection: async (id) => ({
      id: id || 'c-1',
      description: state.collectionDescription === undefined ? 'Meeting recordings from Call.md' : state.collectionDescription,
      createCaptureSession: async (cfg) => {
        if (state.createError) throw state.createError;
        state.sessionConfig = cfg;
        // Every recording gets a capture session of its own: cap-1, cap-2, ...
        state.sessionCount = (state.sessionCount || 0) + 1;
        const id = `cap-${state.sessionCount}`;
        state.sessions.push({ id, ...cfg });
        return { id, ...cfg };
      },
      getVideo: async () => {
        if (state.getVideoError) throw state.getVideoError;
        return video;
      },
      getAudio: async (audioId) => ({ id: audioId, length: state.audioLengths[audioId] ?? 60 }),
      generateText: async (prompt, model, responseType, options) => {
        state.generated.push({ prompt, model, responseType, options });
        const planned = failure(state, 'generateText');
        if (planned) throw planned;
        if (state.generateError) throw state.generateError;
        const reply = typeof state.generateReply === 'function' ? state.generateReply(prompt, model) : state.generateReply;
        return { output: reply };
      },
    }),
    connectWebsocket: async () => {
      const planned = failure(state, 'connectWebsocket');
      if (planned) throw planned;
      return new FakeSocket(state);
    },
    // Every token asked for is counted; freshTokens: each one is new ('st-token-1', 'st-token-2', ...).
    generateClientToken: async (expiresIn, userId) => {
      state.tokenCalls = (state.tokenCalls || 0) + 1;
      state.tokenUsers = [...(state.tokenUsers || []), userId === undefined ? 'default' : userId];
      const planned = failure(state, 'clientToken');
      if (planned) throw planned;
      return state.freshTokens ? `st-token-${state.tokenCalls}` : 'st-token';
    },
    getCaptureSession: async () => {
      const planned = failure(state, 'getCaptureSession');
      if (planned) throw planned;
      const list = typeof state.rtstreams === 'function' ? state.rtstreams() : state.rtstreams;
      return {
        refresh: async () => {},
        rtstreams: list || [mic, sys],
        exportedVideoId: state.exported ? 'm-video' : undefined,
        status: state.sessionStatus || (state.exported ? 'exported' : 'active'),
      };
    },
    createEvent: async (prompt, label) => {
      state.events.push({ prompt, label });
      return `ev-${state.events.length}`;
    },
  };
  return {
    sdk: {
      connect: ({ apiKey } = {}) => {
        state.connectKeys.push(apiKey);
        return conn;
      },
    },
    state,
    conn,
  };
}

/**
 * Windows the fake capture binary lists, as getWindows does: on-screen
 * first, one of Call.md's own, and titles that must never leave the computer.
 */
const FAKE_WINDOWS = Object.freeze([
  { channelId: 'window:tok-zoom', token: 'tok-zoom', title: 'Zoom Meeting', appName: 'zoom.us', bundleId: 'us.zoom.xos', width: 1280, height: 800, isOnScreen: true },
  { channelId: 'window:tok-meet', token: 'tok-meet', title: 'Weekly sync - Google Meet', appName: 'Google Chrome', bundleId: 'com.google.Chrome', width: 1440, height: 900, isOnScreen: true },
  { channelId: 'window:tok-mail', token: 'tok-mail', title: 'Inbox (3) - Gmail', appName: 'Google Chrome', bundleId: 'com.google.Chrome', width: 1440, height: 900, isOnScreen: true },
  { channelId: 'window:tok-self', token: 'tok-self', title: 'Call.md', appName: 'Call.md', bundleId: 'com.videodb.call-md', width: 420, height: 120, isOnScreen: true },
  { channelId: 'window:tok-notes', token: 'tok-notes', title: 'Réunion salaires 2027', appName: 'Notes', bundleId: 'com.apple.Notes', width: 900, height: 700, isOnScreen: false },
]);

/** The error the SDK makes of a binary's error answer: its result as JSON. */
const binaryError = (code, message = code) => new Error(JSON.stringify({ code, message }));

/** The placeholder video channel: a gray card until a window is chosen. */
const PLACEHOLDER = 'window:none';

/**
 * The SDK's binaryManager: kill(), sendCommand() for commands the SDK has no
 * method for yet (getWindows, switchWindow, setWindowEnabled), and the binary's own events
 * (window-suspended, window-resumed, window-closed, window-switched), which
 * the CaptureClient does not pass on.
 */
class FakeBinaryManager extends EventEmitter {
  constructor(client) {
    super();
    this.client = client;
  }

  kill() {
    this.client.calls.push(['kill']);
  }

  async sendCommand(command, params = {}) {
    this.client.calls.push(['command', command, params]);
    if (command === 'getWindows') return this.client.getWindows();
    if (command === 'switchWindow') return this.client.switchWindow(params);
    if (command === 'setWindowEnabled') return this.client.setWindowEnabled(params);
    if (command === 'listLocalRecordings' && FakeCaptureClient.local) return this.client.listFiles();
    if (command === 'relayRecording' && FakeCaptureClient.local) {
      const answer = this.client.relay(params); // taken now ...
      if (FakeCaptureClient.relayAckMs) await new Promise((r) => setTimeout(r, FakeCaptureClient.relayAckMs)); // ... and acknowledged later
      if (FakeCaptureClient.relayLateRefusal) throw binaryError(FakeCaptureClient.relayLateRefusal, 'refused, late'); // or refused after all
      return answer;
    }
    throw binaryError('UNKNOWN_COMMAND', `Unknown command '${command}'`);
  }
}

/**
 * Stands for the SDK's CaptureClient. Statics steer every instance:
 * permissions, failWith (startSession throws), hang (commands that never
 * answer: 'pause', 'resume', 'stop', 'shutdown', 'permission'), delayMs
 * (pause and resume take this long), fail (command -> errors to throw in
 * turn), startFailures (startSession throws this many times) and startHangs
 * (startSession never answers this many times).
 *
 * For a window: windows (what getWindows lists, or a function of the client),
 * windowsMode ('ok', 'old' for a binary without getWindows, 'unsupported' as
 * on Windows, 'hang'), caps ({ placeholder, switchWindow, setWindowEnabled }:
 * what getWindows says the binary can do, the capability flags; all off, as in
 * a capture program that cannot switch, unless a test turns them on), windowStartErrors (binary error codes
 * a start with a window channel throws, in turn), switchErrors (codes
 * switchWindow or setWindowEnabled answers with, in turn), switchMode ('ok',
 * or 'hang' for a command that never answers), switchEvent ('before' the
 * answer, as the capture program sends it, 'after', or 'none') and suspendedWindows (tokens
 * of windows that are minimized, for setWindowEnabled's suspended).
 *
 * Like the real binary, a window's token is good only for the process that
 * listed it: the first process lists tok-zoom, the second tok-zoom-p2, and a
 * start or a switch with a token from another process is TARGET_NOT_FOUND.
 *
 * For a capture program that writes the call into a file on the computer and
 * sends it after the call: local (true), and files, the capture program's
 * own list of recording files, shared by every process like its folder on
 * disk. A start adds a file ("recording"), a stop makes it "finalizing", and
 * a test moves it on with fileReady(), progress(), delivered(), relayFailed()
 * and fileFailed(), which say what the binary says. relayErrors: binary
 * error codes relayRecording answers with, in turn. A process that starts
 * (ensureInitialized, or its first command) asks for a token for every file
 * that waits, as the binary does after init.
 */
class FakeCaptureClient extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.calls = [];
    this.binaryManager = new FakeBinaryManager(this);
    FakeCaptureClient.instances.push(this);
    this.n = FakeCaptureClient.instances.length;
    this.video = null; // the video channel the session records now ("window:<token>" or the placeholder); null: no video track
    this.enabled = true; // setWindowEnabled: false shows the gray card
    this.recording = false;
  }

  /** This process's token for a listed window. */
  tokenOf(w) {
    return this.n === 1 ? w.token : `${w.token}-p${this.n}`;
  }

  /** What getWindows lists for this process: the windows with this process's tokens. */
  listed() {
    const list = typeof FakeCaptureClient.windows === 'function' ? FakeCaptureClient.windows(this) : FakeCaptureClient.windows;
    return list.map((w) => ({ ...w, token: this.tokenOf(w), channelId: `window:${this.tokenOf(w)}` }));
  }

  /** Whether a window channel names a window this process listed and can record now. */
  knows(channelId) {
    if (channelId === PLACEHOLDER) return FakeCaptureClient.caps.placeholder === true;
    if (String(channelId).startsWith('display:')) return FakeCaptureClient.displays.some((d) => d.id === channelId);
    return this.listed().some((w) => w.channelId === channelId);
  }

  async getWindows() {
    this.begin();
    const mode = FakeCaptureClient.windowsMode;
    if (mode === 'old') throw binaryError('UNKNOWN_COMMAND', "Unknown command 'getWindows'"); // a binary that records no window
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'unsupported') return { supported: false, windows: [] }; // Windows
    const caps = FakeCaptureClient.caps;
    const flags = caps.placeholder || caps.switchWindow || caps.setWindowEnabled;
    return {
      supported: true,
      // The capability flags; a capture program that cannot switch has none.
      ...(flags
        ? { supportsSwitchWindow: Boolean(caps.switchWindow), supportsPlaceholder: Boolean(caps.placeholder), supportsSetWindowEnabled: Boolean(caps.setWindowEnabled), supportsAddWindowMidRecording: false }
        : {}),
      windows: this.listed(),
    };
  }

  /** The checks switchWindow and setWindowEnabled share, and the planned errors and hangs. */
  async windowGate(command) {
    const flag = command === 'switchWindow' ? 'switchWindow' : 'setWindowEnabled';
    if (!FakeCaptureClient.caps[flag]) throw binaryError('UNKNOWN_COMMAND', `Unknown command '${command}'`);
    if (FakeCaptureClient.switchMode === 'hang') await new Promise(() => {});
    const planned = FakeCaptureClient.switchErrors.shift();
    if (planned) throw binaryError(planned, `${planned} for ${command}`);
    if (!this.recording || !this.video) throw binaryError('NOT_RECORDING', 'No window source is recording.');
  }

  /** Shows another window on the source, saying window-switched before the answer; the same window is a quiet success. */
  showWindow(channelId) {
    if (channelId === this.video) return;
    if (!this.knows(channelId) || channelId === PLACEHOLDER) throw binaryError('TARGET_NOT_FOUND', `${channelId} is gone`);
    this.video = channelId;
    this.closedVideo = false;
    const event = () => this.binaryManager.emit('window-switched', { sourceId: 0, channel: 'screen', channelId });
    if (FakeCaptureClient.switchEvent === 'before') event();
    else if (FakeCaptureClient.switchEvent === 'after') setImmediate(event);
  }

  /** switchWindow: the session's video moves to another window on the same track; video that is off stays off. */
  async switchWindow(params = {}) {
    await this.windowGate('switchWindow');
    if (typeof params.channelId !== 'string' || !/^window:./.test(params.channelId)) throw binaryError('INVALID_REQUEST', 'channelId is missing.');
    this.calls.push(['switch', params]);
    this.showWindow(params.channelId);
    return { channelId: this.video };
  }

  /** setWindowEnabled: off shows the gray card; on shows the window again, switched first when channelId names another. */
  async setWindowEnabled(params = {}) {
    await this.windowGate('setWindowEnabled');
    if (typeof params.enabled !== 'boolean') throw binaryError('INVALID_REQUEST', 'enabled is missing.');
    this.calls.push(['enable', params]);
    if (params.enabled) {
      if (typeof params.channelId === 'string') this.showWindow(params.channelId);
      else if (this.video === PLACEHOLDER || this.closedVideo) throw binaryError('TARGET_NOT_FOUND', 'No window to show.');
    }
    this.enabled = params.enabled;
    const token = this.video && this.video !== PLACEHOLDER ? this.video.slice('window:'.length) : null;
    return { channelId: this.video, enabled: this.enabled, suspended: Boolean(params.enabled && token && FakeCaptureClient.suspendedWindows.has(token.replace(/-p\d+$/, ''))) };
  }

  /**
   * The binary says something about the recorded window: 'window-suspended', 'window-resumed' or 'window-closed'.
   * With a capture program that can switch, a closed window keeps the track on the gray card; one that failed at the start has no track.
   */
  emitWindow(event, payload = {}) {
    const channelId = this.video || 'window:none';
    if (event === 'window-closed' && this.enabled) {
      if (payload.reason === 'start_failed') this.video = null;
      else this.closedVideo = true;
    }
    // While the window's video is off the binary says nothing; after a close, nothing more about that window.
    if (!this.enabled && event !== 'window-switched') return;
    if (event === 'window-switched' || !this.closedVideo || event === 'window-closed') this.binaryManager.emit(event, { sourceId: 0, channel: 'screen', channelId, ...payload });
  }

  // ---- a capture program that writes the recording into a file

  /** The process starts: it asks for a token for every file left waiting (the binary does this after init). */
  begin() {
    if (this.dead) throw new Error('Process exited: 1');
    if (this.begun) return;
    this.begun = true;
    if (!FakeCaptureClient.local) return;
    for (const f of FakeCaptureClient.files) {
      if (f.stage === 'recording' || f.stage === 'finalizing') {
        // Left open by a process that died: closed now, flagged as stopped early.
        if (f.owner !== this) Object.assign(f, { stage: 'awaiting_token', durationSeconds: f.durationSeconds ?? 60, partial: true, partialReason: 'salvaged' });
      }
      if (f.owner !== this && !['complete', 'failed', 'recording', 'finalizing'].includes(f.stage)) this.askToken(f);
    }
  }

  async ensureInitialized() {
    this.calls.push(['init']);
    await this.gate('init');
    this.begin();
  }

  fileOf(sessionId = this.sessionId) {
    return [...FakeCaptureClient.files].reverse().find((f) => f.sessionId === sessionId) || null;
  }

  askToken(f) {
    setImmediate(() => this.binaryManager.emit('recording-token-needed', { recordingId: f.recordingId, sessionId: f.sessionId, stage: f.stage }));
  }

  listFiles() {
    this.begin();
    if (FakeCaptureClient.listFails === 'empty') return undefined;
    if (FakeCaptureClient.listFails) throw new Error('Local recordings could not be read');
    const host = ({ recordingId, sessionId, durationSeconds, partial, partialReason, stage, error, result, retryable }) => ({ recordingId, sessionId, durationSeconds, partial, partialReason, stage, error, result, ...(retryable === undefined ? {} : { retryable }) });
    return { recordings: FakeCaptureClient.files.map(host) };
  }

  relay(params = {}) {
    const planned = FakeCaptureClient.relayErrors.shift();
    if (planned) throw binaryError(planned, `${planned} for relayRecording`);
    const f = FakeCaptureClient.files.find((x) => x.recordingId === params.recordingId);
    if (!f) throw binaryError('RELAY_REJECTED', 'No such recording');
    if (typeof params.uploadToken !== 'string' || !params.uploadToken) throw binaryError('RELAY_REJECTED', 'Fresh uploadToken required');
    if (f.stage === 'recording' || f.stage === 'finalizing') throw binaryError('RELAY_REJECTED', 'Recording is not finalized');
    if (f.sender === this && f.stage === 'uploading' && !f.wantsToken) throw binaryError('RELAY_REJECTED', 'Relay already running for this recording');
    f.wantsToken = false;
    f.tokens = [...(f.tokens || []), params.uploadToken];
    if (f.stage !== 'complete') f.stage = 'uploading';
    f.sender = this;
    return { recordingId: f.recordingId, status: 'accepted' };
  }

  /** The file is closed: "local-recording-ready", then the binary asks for a token. */
  fileReady({ sessionId = this.sessionId, durationSeconds = 600, partial = false, partialReason = null } = {}) {
    const f = this.fileOf(sessionId);
    Object.assign(f, { stage: 'awaiting_token', durationSeconds, partial, partialReason });
    this.binaryManager.emit('local-recording-ready', { recordingId: f.recordingId, sessionId: f.sessionId, durationSeconds, partial, partialReason });
    this.binaryManager.emit('recording-token-needed', { recordingId: f.recordingId, sessionId: f.sessionId, stage: 'awaiting_token' });
    return f;
  }

  progress(percent, sessionId = this.sessionId) {
    const f = this.fileOf(sessionId);
    this.binaryManager.emit('processing-progress', { recordingId: f.recordingId, percent, etaSeconds: null });
  }

  /** VideoDB has the file: "processing-complete" with the video it became. */
  delivered({ sessionId = this.sessionId, videoId = 'm-file-1', streamUrl = 'https://stream.example/file-1.m3u8', playerUrl = 'https://console.videodb.io/player?url=file-1' } = {}) {
    const f = this.fileOf(sessionId);
    f.stage = 'complete';
    f.result = { videoId, playerUrl, streamUrl, indexStatus: null };
    this.binaryManager.emit('processing-complete', { recordingId: f.recordingId, sessionId: f.sessionId, result: f.result, fileRetained: false });
    return f;
  }

  relayFailed({ sessionId = this.sessionId, retrying = false, retryable = false, error = 'Storage upload interrupted' } = {}) {
    const f = this.fileOf(sessionId);
    if (!retrying && !retryable) f.stage = 'failed';
    f.error = error;
    this.binaryManager.emit('recording-relay-failed', { recordingId: f.recordingId, sessionId: f.sessionId, error, retryable, retrying, fileRetained: true });
  }

  /** Capture 0.3.10: VideoDB rejected the same token twice; the capture program waits for a fresh one. */
  tokenError({ sessionId = this.sessionId, error = 'Token rejected', staleListing = false } = {}) {
    const f = this.fileOf(sessionId);
    f.wantsToken = true; // the capture program waits for a fresh token, as it says
    if (f.stage === 'uploading' && !staleListing) f.stage = 'awaiting_token'; // (a listing may still say uploading for a moment)
    this.binaryManager.emit('recording-token-error', { recordingId: f.recordingId, sessionId: f.sessionId, error, fileRetained: true, stage: 'uploading' });
  }

  fileFailed({ sessionId = this.sessionId, error = 'Writer failed' } = {}) {
    const f = this.fileOf(sessionId);
    Object.assign(f, { stage: 'failed', error });
    this.binaryManager.emit('local-recording-failed', { recordingId: f.recordingId, sessionId: f.sessionId, error, retained: true });
  }

  async gate(kind) {
    if (FakeCaptureClient.hang.has(kind)) await new Promise(() => {});
    const planned = FakeCaptureClient.fail[kind] && FakeCaptureClient.fail[kind].shift();
    if (planned) throw planned;
  }

  async requestPermission(kind) {
    this.begin();
    this.calls.push(['permission', kind]);
    if (FakeCaptureClient.permissionGate) await FakeCaptureClient.permissionGate;
    await this.gate('permission');
    const status = FakeCaptureClient.permissions[kind] || 'granted';
    // As capture 0.3.6 does: the status as an event, then the answer, which the SDK may report as "granted" anyway.
    if (status !== 'granted' || FakeCaptureClient.sdkSaysGranted) this.binaryManager.emit('permission-status', { permission: kind, status });
    return FakeCaptureClient.sdkSaysGranted ? 'granted' : status;
  }

  async listChannels() {
    this.begin();
    return { mics: { default: { id: 'mic:default' } }, systemAudio: { default: { id: 'system_audio:default' } }, displays: FakeCaptureClient.displays.map((d) => ({ ...d })) };
  }

  async getCapabilities() {
    return { managedDeferredRecording: false, ...(FakeCaptureClient.instant ? { instantStart: true, recordingNotices: true, resolutions: ['720p', '1080p'] } : {}) };
  }

  async startSession(cfg) {
    this.begin();
    if (FakeCaptureClient.errorBeforeStart) this.emit('error', FakeCaptureClient.errorBeforeStart); // e.g. the program says why it ends
    if (FakeCaptureClient.startHangs > 0) {
      // A start the capture program never answers (it waited a minute on VideoDB, then said "Request timeout").
      FakeCaptureClient.startHangs -= 1;
      this.calls.push(['start-hang', cfg]);
      return new Promise(() => {});
    }
    if (FakeCaptureClient.startUntilStop) {
      // Capture 0.3.10: a start that waits (a window with no frame yet) ends with CAPTURE_INTERRUPTED when the stop arrives.
      this.calls.push(['start-wait', cfg]);
      await new Promise((resolve) => (this.stopWaiter = resolve));
      throw binaryError('CAPTURE_INTERRUPTED', 'The recording was stopped while it was starting.');
    }
    if (FakeCaptureClient.failWith) throw FakeCaptureClient.failWith;
    // A start that fails while the microphone is asked for (a PC without a working one), once per test.
    // As VideoDB does: a capture session whose start failed cannot be started again.
    if (cfg && FakeCaptureClient.failedSessions.has(cfg.sessionId)) {
      this.calls.push(['start-refused', cfg]);
      throw new Error('Internal error: Server error: 400 Bad Request {"success":false,"message":"A local recording session cannot be restarted"}');
    }
    if (FakeCaptureClient.micFails && cfg && Array.isArray(cfg.channels) && cfg.channels.some((c) => String(c.channelId).startsWith('mic'))) {
      this.calls.push(['start-failed', cfg]);
      FakeCaptureClient.failedSessions.add(cfg.sessionId);
      throw new Error('Internal error: Failed to start microphone capture');
    }
    if (FakeCaptureClient.startFailures > 0) {
      FakeCaptureClient.startFailures -= 1;
      throw new Error('The capture could not start again.');
    }
    const video = cfg.channels.find((c) => c.type === 'video');
    if (video) {
      this.calls.push(['start-attempt', cfg]);
      const code = FakeCaptureClient.windowStartErrors.shift();
      if (code) throw binaryError(code, `${code} for ${video.channelId}`);
      if (video.channelId === PLACEHOLDER && !FakeCaptureClient.caps.placeholder) throw binaryError('INVALID_CHANNELS', 'Unknown window channel.');
      if (!this.knows(video.channelId)) throw binaryError('TARGET_NOT_FOUND', `${video.channelId} is not a window of this process`);
    }
    this.calls.push(['start', cfg]);
    if (FakeCaptureClient.startDelayMs) await new Promise((r) => setTimeout(r, FakeCaptureClient.startDelayMs));
    this.recording = true;
    // Capture 0.3.6 on macOS (instant): started at once, recording-live (or LIVE_UNAVAILABLE) after liveAfterMs.
    if (FakeCaptureClient.instant) {
      this.emit('recording-started', { sessionId: cfg.sessionId, live: 'connecting' });
      const mode = FakeCaptureClient.liveMode;
      if (mode === 'live') setTimeout(() => this.emit('recording-live', { sessionId: cfg.sessionId, recordingId: 'rec-1', streams: [{}, {}] }), FakeCaptureClient.liveAfterMs);
      else if (mode === 'unavailable') setTimeout(() => this.emit('recording-notice', { code: 'LIVE_UNAVAILABLE', severity: 'warning', active: true, recordingId: 'rec-1' }), FakeCaptureClient.liveAfterMs);
    }
    this.video = video ? video.channelId : null;
    this.closedVideo = false;
    this.sessionId = cfg.sessionId;
    if (FakeCaptureClient.local) {
      FakeCaptureClient.fileCount += 1;
      if (FakeCaptureClient.rooms) this.openRoom(`live-${cfg.sessionId}-${FakeCaptureClient.fileCount}`, video);
      FakeCaptureClient.files.push({ recordingId: `live-${cfg.sessionId}-${FakeCaptureClient.fileCount}`, sessionId: cfg.sessionId, stage: 'recording', durationSeconds: null, partial: null, partialReason: null, error: null, result: null, owner: this });
    }
  }

  /**
   * The recorder's own folder of this recording, as 0.3.10 keeps it: relay.json at once, the file at the first picture.
   * A display gives none while blankDisplay is true. Without a video channel a black picture starts the file at once,
   * unless blankSound.
   */
  openRoom(recordingId, video) {
    this.recordingId = recordingId;
    this.folder = path.join(FakeCaptureClient.rooms, `00000000000${this.n % 10}`, recordingId);
    fs.mkdirSync(this.folder, { recursive: true });
    fs.writeFileSync(path.join(this.folder, 'relay.json'), '{}');
    this.emit('recording-started', { sessionId: this.sessionId, recordingId });
    if (video ? !FakeCaptureClient.blankDisplay : !FakeCaptureClient.blankSound) this.firstPicture();
  }

  firstPicture() {
    this.picture = true;
    for (const name of ['recording.vdbpart', 'recording.start.json']) fs.writeFileSync(path.join(this.folder, name), '');
  }

  async pauseTracks(tracks) {
    this.calls.push(['pause', tracks]);
    if (FakeCaptureClient.delayMs) await new Promise((r) => setTimeout(r, FakeCaptureClient.delayMs));
    await this.gate('pause');
  }

  async resumeTracks(tracks) {
    this.calls.push(['resume', tracks]);
    if (FakeCaptureClient.delayMs) await new Promise((r) => setTimeout(r, FakeCaptureClient.delayMs));
    await this.gate('resume');
  }

  async stopSession() {
    this.calls.push(['stop']);
    if (this.stopWaiter) this.stopWaiter();
    if (FakeCaptureClient.stopDelayMs) await new Promise((r) => setTimeout(r, FakeCaptureClient.stopDelayMs));
    this.recording = false;
    const f = FakeCaptureClient.local && this.sessionId ? this.fileOf() : null;
    if (f && f.stage === 'recording') f.stage = 'finalizing';
    if (f && FakeCaptureClient.readyInStop) this.fileReady(FakeCaptureClient.readyInStop);
    if (f && this.folder && !this.picture) {
      // As 0.3.10 says at Stop when no picture ever came.
      Object.assign(f, { stage: 'failed', error: 'Stopped before capture began' });
      const say = () => this.binaryManager.emit('local-recording-failed', { recordingId: f.recordingId, sessionId: f.sessionId, error: f.error, errorCode: 'CAPTURE_INTERRUPTED', retained: false });
      if (FakeCaptureClient.failsAfterMs) setTimeout(say, FakeCaptureClient.failsAfterMs);
      else say();
    }
    await this.gate('stop');
  }

  async shutdown() {
    this.calls.push(['shutdown']);
    this.recording = false;
    this.ended = true;
    await this.gate('shutdown');
  }

  /** The capture process dies (the SDK reports it as "shutdown" with the exit code). */
  crash(code = 3) {
    this.recording = false;
    this.emit('shutdown', { code, signal: '' });
  }

  /** Which tracks the capture is recording, replaying its commands in order ("screen" only with a video channel). */
  capturing() {
    const on = { mic: false, system_audio: false };
    for (const [kind, tracks] of this.calls) {
      if (kind === 'start') {
        on.mic = true;
        on.system_audio = true;
        if (tracks.channels.some((c) => c.type === 'video')) on.screen = true;
      }
      if (kind === 'pause') for (const t of tracks) on[t] = false;
      if (kind === 'resume') for (const t of tracks) on[t] = true;
      if (kind === 'stop') {
        for (const t of Object.keys(on)) on[t] = false;
      }
    }
    return on;
  }
}
FakeCaptureClient.reset = () => {
  FakeCaptureClient.instances = [];
  FakeCaptureClient.failWith = null;
  FakeCaptureClient.permissions = {};
  FakeCaptureClient.sdkSaysGranted = false;
  FakeCaptureClient.micFails = false; // the microphone cannot start (no device)
  FakeCaptureClient.failedSessions = new Set(); // capture sessions whose start failed: VideoDB refuses them again
  FakeCaptureClient.permissionGate = null;
  FakeCaptureClient.hang = new Set();
  FakeCaptureClient.fail = {};
  FakeCaptureClient.delayMs = 0;
  FakeCaptureClient.startFailures = 0;
  FakeCaptureClient.startHangs = 0; // startSession never answers this many times
  FakeCaptureClient.relayLateRefusal = null; // the late answer is this refusal code instead of an acknowledgement
  FakeCaptureClient.relayAckMs = 0; // relayRecording is acknowledged after this long (the token is taken at once)
  FakeCaptureClient.listFails = false; // listLocalRecordings fails (a damaged file of another call fails the whole list)
  FakeCaptureClient.readyInStop = null; // the file is closed before the stop answers: what fileReady says then
  FakeCaptureClient.stopDelayMs = 0; // stopSession answers after this long
  FakeCaptureClient.errorBeforeStart = null; // an 'error' event the program emits as the start is sent
  FakeCaptureClient.startDelayMs = 0; // startSession answers after this long
  FakeCaptureClient.startUntilStop = false; // startSession waits until stopSession, then says CAPTURE_INTERRUPTED (0.3.10)
  FakeCaptureClient.windows = FAKE_WINDOWS;
  FakeCaptureClient.displays = []; // the displays listChannels lists: [{ id: 'display:1', name }]
  FakeCaptureClient.windowsMode = 'ok';
  FakeCaptureClient.caps = { placeholder: false, switchWindow: false, setWindowEnabled: false };
  FakeCaptureClient.windowStartErrors = [];
  FakeCaptureClient.switchErrors = [];
  FakeCaptureClient.switchMode = 'ok';
  FakeCaptureClient.switchEvent = 'before';
  FakeCaptureClient.suspendedWindows = new Set();
  FakeCaptureClient.local = false;
  FakeCaptureClient.files = [];
  FakeCaptureClient.fileCount = 0;
  FakeCaptureClient.rooms = null; // where the recorder keeps its recordings' folders (openRoom); null: none are made
  FakeCaptureClient.blankDisplay = false; // a display gives no picture, so its file never begins
  FakeCaptureClient.blankSound = false; // nor does a recording without a video
  FakeCaptureClient.failsAfterMs = 0; // local-recording-failed comes this long after the stop
  FakeCaptureClient.relayErrors = [];
  FakeCaptureClient.instant = false; // getCapabilities says instantStart (capture 0.3.6 on macOS)
  FakeCaptureClient.liveMode = 'live'; // instant: 'live' (recording-live), 'unavailable' (LIVE_UNAVAILABLE) or 'never'
  FakeCaptureClient.liveAfterMs = 30;
};
FakeCaptureClient.reset();

const DRIVES = ['gives no file numbers', 'gives another number at every look', 'gives other numbers during the work'];
/** Makes the disk answer like such a drive. change() is the moment its numbers change. */
function onDrive(t, how) {
  let more = 0n;
  for (const name of ['lstatSync', 'fstatSync', 'statSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      const stat = real(...args);
      if (!stat) return stat;
      const as = typeof stat.ino === 'bigint' ? BigInt : Number;
      if (how === DRIVES[1]) more++;
      stat.ino = how === DRIVES[0] ? as(0) : stat.ino + as(more);
      if (how === DRIVES[2]) stat.dev += as(more);
      return stat;
    });
  }
  return { change() { if (how === DRIVES[2]) more += 1000n; } };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// Let each timer's async work settle before advancing the next deadline.
function mockClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  return async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
}

/** Waits until check() is true, or fails after ms. */
async function until(check, ms = 2000, what = 'the condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await tick(10);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/**
 * Refuses what is written into one call's events.jsonl, through the very file Call.md has opened for it. No other file
 * is touched. dir: gives the call's folder once it is known. match: only these lines. cut: how much of the first
 * refused write still gets in ('line': its first line). restore() fails when nothing was ever refused, so a hold that misses can't pass.
 */
function holdLog(t, dir, { code = 'EBUSY', match = /./, cut = 0 } = {}) {
  const { openSync, closeSync, writeFileSync } = fs;
  const opened = new Set();
  let folder = null, refused = 0;
  const ours = (file) => typeof file === 'string' && path.basename(file) === 'events.jsonl' && Boolean(folder ??= dir()) &&
    fs.realpathSync.native(path.dirname(file)) === fs.realpathSync.native(folder);
  const mocks = [
    t.mock.method(fs, 'openSync', (file, ...rest) => {
      const fd = openSync(file, ...rest);
      if (ours(file)) opened.add(fd);
      return fd;
    }),
    t.mock.method(fs, 'closeSync', (fd) => {
      opened.delete(fd);
      return closeSync(fd);
    }),
    t.mock.method(fs, 'writeFileSync', (file, data, ...rest) => {
      if (!opened.has(file) || !match.test(String(data))) return writeFileSync(file, data, ...rest);
      if (cut && !refused) writeFileSync(file, String(data).slice(0, cut === 'line' ? String(data).indexOf('\n') + 1 : cut), ...rest);
      refused++;
      throw Object.assign(new Error('held'), { code, syscall: 'write' });
    }),
  ];
  return {
    mock: {
      callCount: () => refused,
      restore() {
        for (const { mock } of mocks) mock.restore();
        assert.ok(refused > 0, 'a write into the log was refused');
      },
    },
  };
}

/**
 * Only the disk operation that a test holds (thread-fakes.cjs) is called stuck, and soon. Any other one can take long on a
 * busy computer. writes: a CallWrites with a short checkMs.
 */
function onlyHeld(writes, flags) {
  Object.defineProperty(writes.timing, 'stuckChecks', { get: () => (Atomics.load(flags, 0) && !writes.second ? 8 : Infinity) });
}

/** What main.js does at launch, before anything is written: it finds out how calls are saved on the drive they are on. */
function atLaunch(rec) {
  // The steps run on the main thread here, and nothing is lost to a power cut: hundreds of waits for the drive would only make the tests slow.
  fs.fsyncSync = () => {};
  fs.mkdirSync(P.userPath(P.meetingsRoot()), { recursive: true });
  require('../lib/drive').take(null); // no answer from before
  rec.writes.tryDrive();
}

/** As if the call being recorded had begun ms earlier, in its record and in its files. */
function beganEarlier(m, ms) {
  m.startedAt -= ms;
  m.info.started_at = new Date(m.startedAt).toISOString();
  m.job.started = m.log.call.who.started = m.info.started_at;
  const file = path.join(m.dir, 'info.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), started_at: m.info.started_at }));
}

/** A call an earlier version was recording. Nothing has written into it for long, so a launch may finish it. */
function restedLong(dir) {
  const at = new Date(Date.now() - 24 * 3600_000);
  for (const name of ['events.jsonl', 'info.json']) fs.utimesSync(path.join(dir, name), at, at);
}

/** The process that recorded this call has ended without finishing it. In one test process its recording mark would still count. */
function recorderDied(dir) {
  const file = path.join(dir, '.callmd-recording'), claim = JSON.parse(fs.readFileSync(file, 'utf8')), owner = claim.owner.split('.');
  owner[4] = 'e'.repeat(12); // another run of our own process number
  fs.writeFileSync(file, JSON.stringify({ ...claim, owner: owner.join('.') }));
}

module.exports = { atLaunch, onlyHeld, beganEarlier, recorderDied, restedLong, holdLog, fakeSdk, FakeCaptureClient, FakeBinaryManager, FAKE_WINDOWS, PLACEHOLDER, binaryError, FakeSocket, FakeRaw, authError, httpError, mockClock, tick, until, useMeetingsDir, DRIVES, onDrive };
