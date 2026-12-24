'use strict';

/**
 * A recording that is asked for, or a call that starts, while the last recording is still being saved: the capture
 * program closes the last file, and no recording can start until it has. The real recorder and the real functions of
 * main.js, with the fake capture program from helpers.js.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');

const { Recorder } = require('../lib/recorder');
const CC = require('../lib/callcard');
const Q = require('../lib/prompts');
const { Auth } = require('../lib/auth');
const { loadSettings, patchSettings } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 150, finalMinMs: 20, socketCloseMs: 100, wsConnectMs: 200, captureRestartMs: 10,
  captureCommandMs: 150, captureStopWaitMs: 50, captureStopCapMs: 300, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200,
  lateStreamPollMs: 10, lateStreamWaitMs: 400, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20,
};
const SEND_FAST = { commandMs: 150, finishWaitMs: 5000, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };
const REFUSED = 'The last recording is still being saved. Try again in a few seconds.';
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

const quitWaits = (context) => vm.runInContext('Boolean(quitPending)', context);

/** main.js with a real recorder: only its windows, menus and questions are left out. */
async function app(t, settings = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-after-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  patchSettings(settingsFile, settings);
  FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const seen = { exits: [], signIns: 0, signedIn: true, cards: [], flashes: [], logs: [], starts: [] };
  const log = (level, msg, extra) => seen.logs.push({ level, msg, ...(extra || {}) });
  const noop = () => {};
  const context = vm.createContext({
    setTimeout, clearTimeout, setImmediate, clearInterval, setInterval: () => ({ unref() {} }),
    CC, IS_MAC: true, counting: false, log, report(error) { throw error; }, track: noop,
    getSettings: () => loadSettings(settingsFile), callCards: seen.cards, notNow: new Map(), dndActive: () => false, upcomingMeetings: () => [],
    heldCall: null, waitingCall: null, waitingStart: null, idleWaiters: [], CARD_WAIT_MS: 150, showControls: noop, stopping: null, meetingsJobTick: noop,
    putCard: (card) => seen.cards.push(card), showDetected: (card) => seen.cards.push(card), dropCard: (which) => { if (typeof which === 'function') seen.cards.splice(0, seen.cards.length, ...seen.cards.filter((c) => !which(c))); },
    recordAction: (source, extra) => context.startRecording({ source, ...extra }),
    flash: (f) => seen.flashes.push(f.text), auth: { status: () => ({ signedIn: seen.signedIn }), pending: false }, startSignIn: () => { seen.signIns += 1; }, cancelSignIn: noop, sendWidget: noop,
    // onRecorderState
    lastStatus: 'idle', lastClosing: false, minimiseOn: () => false, minimiseWas: false, qaFullBar: false, barSmall: false, endDuring: noop, duringTicker: null, duringStep: noop,
    DURING_TICK_MS: 1000, stopAgentRuns: noop, setPill: (slot, card) => context.questions.set(slot, card), widget: null, setWidgetVisible: noop, tipCallTimes: noop, capturingKeys: false,
    registerHotkeys: noop, connectCard: null, setupShowing: () => false, setup: {}, questions: new Map(), BOTH_MUTED: '', guideSignIn: noop, openingTimer: null,
    hideWhenIdle: noop, tipSoon: noop, lastSignedIn: true, analytics: { identify: noop }, lastAccount: null, appWindow: { refresh: noop }, settingsChanged: noop,
    live: (status) => status === 'recording' || status === 'paused',
    // Quit, with its real functions: only the exit itself is written down.
    Q, path, DATA: dataDir, store: { writeJson: noop }, notify: noop, queueMicrotask, updateRestartTimer: null, publishUpdate: noop, updater: null,
    ask: async (kind, { card }) => { context.questions.set(kind, card); }, shutdownAndExit: (why) => seen.exits.push(why),
    frontApp: () => Promise.resolve(null), askGeneration: 0, refreshTray: noop,
  });
  vm.runInContext(`onExpired = ${main.match(/^    onExpired: (\(message[^]*?^    \}),$/m)[1]}`, context);
  vm.runInContext(main.slice(main.indexOf('const QUIT_WAIT_MS'), main.indexOf('/** Stops and saves a recording (waiting up to QUIT_WAIT_MS)')), context);
  for (const fn of ['onMeeting', 'cardAction', 'holdCall', 'dropHeldCall', 'dropWaitingCall', 'dropWaitingStart', 'onRecorderState', 'act', 'startRecording', 'startWhenIdle', 'startWaiting', 'stopAction', 'recordMeeting', 'beginQuit']) {
    const source = main.match(new RegExp(`(async )?function ${fn}\\([\\s\\S]*?\\n\\}`));
    if (source) vm.runInContext(source[0], context);
  }
  for (const fn of ['savingLast', 'closingShown']) {
    const source = main.match(new RegExp(`\nconst (${fn} = .*)`));
    if (source) vm.runInContext(source[1], context);
  }
  const { sdk } = fakeSdk({ freshTokens: true });
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient, log, platform: 'darwin', arch: 'arm64', windowRecording: false,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: seen.signedIn, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => { seen.signIns += 1; return {}; } },
    getSettings: () => loadSettings(settingsFile), patchSettings: (p) => patchSettings(settingsFile, p),
    ui: {
      state: (snap) => context.onRecorderState(snap), pill: noop, flash: noop, caption: noop,
      meeting: (signal, info) => context.onMeeting(signal, info),
      meetingUnheard: () => { if (context.waitingCall) context.waitingCall.unheard = true; },
    },
    quitWaiting: () => quitWaits(context), recordingChanged: (...args) => context.recordingChanged(...args),
    recordingStarted: () => context.callOffQuit('a recording started'), saveInterrupted: () => context.cancelFailedQuit('saving failed'),
    notify: noop, openExternal: noop, openReview: noop, fetch: async () => ({ ok: true, json: async () => ({}) }),
    timing: FAST, deliveryTiming: SEND_FAST,
  });
  clearInterval(rec.ticker);
  t.after(async () => {
    vm.runInContext('quitting = true', context);
    clearTimeout(context.waitingStart?.timer);
    clearTimeout(context.waitingCall?.timer);
    clearTimeout(context.heldCall);
    for (const c of FakeCaptureClient.instances) c.binaryManager.removeAllListeners();
    for (const f of FakeCaptureClient.files) f.stage = 'complete';
    await rec.shutdown();
  });
  context.recorder = rec;
  const start = rec.start.bind(rec);
  rec.start = (opts) => {
    const r = start(opts);
    seen.starts.push({ ok: r.ok, eventId: opts.eventId, source: opts.source });
    return r;
  };
  rec.start({ title: 'First call', source: 'widget' });
  await rec.startPromise;
  await until(() => rec.status === 'recording', 1000, 'the first recording');
  seen.starts.length = 0;
  const first = rec.m;
  const client = first.capture.client;
  const accepted = () => seen.starts.filter((s) => s.ok);
  return { context, rec, seen, first, client, accepted, settingsFile };
}

const DETECTED = { app: 'us.zoom.xos', microphone: true, camera: false };

test('Stop and record: the next recording starts by itself, once, as soon as the last one is saved', async (t) => {
  const a = await app(t);
  a.context.recordMeeting('e-next', 'reminder');
  await until(() => a.rec.status === 'idle', 2000, 'the first call to be saved');
  await tick(60);
  assert.equal(a.rec.delivery.finishing(), true, 'its file is still being closed');
  assert.deepEqual(a.seen.starts, [], 'nothing is started, and refused, meanwhile');
  assert.deepEqual(a.seen.flashes, []);
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => a.rec.status === 'recording', 2000, 'the next recording');
  assert.deepEqual(a.accepted(), [{ ok: true, eventId: 'e-next', source: 'reminder' }]);
  assert.notEqual(a.rec.m.dir, a.first.dir, 'in a meeting folder of its own');
  const waited = a.seen.logs.filter((l) => l.msg === 'a start waited for the last recording to be saved');
  assert.equal(waited.length, 1);
  assert.ok(waited[0].ms >= 60);
});

for (const when of ['Stop is clicked', 'the capture program stops', 'the call is saved but its file is still being closed']) {
  test(`a call that starts while ${when} is recorded, when calls are recorded by themselves`, async (t) => {
    const a = await app(t, { call_action: 'record' });
    const stopping = a.rec.stop('user');
    if (when === 'the capture program stops') await until(() => a.client.calls.some((c) => c[0] === 'stop'), 1000, when);
    if (when.startsWith('the call is saved')) await stopping;
    a.client.emit('meeting-detected', DETECTED);
    await stopping;
    await tick(60);
    assert.deepEqual(a.seen.starts, [], 'not before a start is accepted');
    a.client.fileReady({ sessionId: 'cap-1' });
    await until(() => a.rec.status === 'recording', 2000, 'the second call to be recorded');
    assert.equal(a.accepted().length, 1);
    assert.notEqual(a.rec.m, a.first);
    assert.deepEqual(a.seen.cards, []);
    assert.equal(a.seen.logs.filter((l) => l.msg === 'a detected call waited for the last recording to be saved').length, 1);
  });
}

test('a call that starts meanwhile gets its card when Record works, not before', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  await tick(60);
  assert.deepEqual(a.seen.cards, []);
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => a.seen.cards.length === 1, 1000, 'the card');
  await tick(40);
  assert.equal(a.seen.cards[0].kind, 'detected');
  assert.deepEqual(a.seen.starts, []);
});

for (const [why, change] of [
  ['it ended', (a) => a.client.emit('meeting-ended', {})],
  ['the setting was turned off', (a) => patchSettings(a.settingsFile, { call_action: 'ask', detect_calls: false })],
  ['it was dismissed', (a) => a.context.notNow.set(DETECTED.app, Date.now() + 60_000)],
  ['the person signed out or quit', (a) => a.context.dropHeldCall()],
]) {
  test(`a call that starts meanwhile is not recorded once ${why}`, async (t) => {
    const a = await app(t, { call_action: 'record' });
    await a.rec.stop('user');
    a.client.emit('meeting-detected', DETECTED);
    assert.ok(a.context.waitingCall, 'it waits');
    change(a);
    a.client.fileReady({ sessionId: 'cap-1' });
    await until(() => !a.rec.delivery.finishing(), 1000, 'the file to be closed');
    await tick(60);
    assert.deepEqual(a.seen.starts, []);
    assert.equal(a.rec.status, 'idle');
    assert.deepEqual(a.seen.cards, []);
  });
}

test('the capture program ends meanwhile, so the end of the call may have been missed: the card asks, nothing is recorded unasked', async (t) => {
  const a = await app(t, { call_action: 'record' });
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  a.client.dead = true;
  a.client.emit('shutdown');
  await until(() => a.seen.cards.length === 1, 1000, 'the card');
  assert.equal(a.seen.cards[0].kind, 'detected');
  assert.deepEqual(a.seen.starts, []);
  assert.equal(a.seen.logs.filter((l) => /its end may have been missed/.test(l.msg)).length, 1);
});

test('the file takes long to close: the card shows anyway, once, and its Record waits like Stop and record', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  await tick(60);
  assert.deepEqual(a.seen.cards, [], 'held back first');
  await until(() => a.seen.cards.length === 1, 1000, 'the card');
  assert.equal(a.rec.delivery.finishing(), true, 'shown while the file is still being closed');
  a.context.cardAction(a.seen.cards[0], 'record');
  await tick(20);
  assert.deepEqual([a.seen.starts, a.seen.flashes], [[], []], 'not refused');
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => a.rec.status === 'recording', 2000, 'the recording');
  await tick(200);
  assert.deepEqual(a.accepted(), [{ ok: true, eventId: undefined, source: 'call-card' }]);
  assert.equal(a.seen.starts.length, 1);
  assert.equal(a.seen.cards.length, 1, 'the call is not asked about again');
});

test('the call ends before its card was shown: no card, then or later', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  a.client.emit('meeting-ended', {});
  await tick(250);
  assert.deepEqual(a.seen.cards, []);
  a.client.fileReady({ sessionId: 'cap-1' });
  await tick(60);
  assert.deepEqual([a.seen.cards, a.seen.starts], [[], []]);
});

test('with automatic recording no card shows meanwhile, however long it takes', async (t) => {
  const a = await app(t, { call_action: 'record' });
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  await tick(250);
  assert.deepEqual(a.seen.cards, []);
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => a.rec.status === 'recording', 2000, 'the recording');
  assert.equal(a.accepted().length, 1);
});

test('signed out while the file is being closed: Sign in stays, and Saving shows after signing in', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.seen.signedIn = false;
  assert.equal(a.context.closingShown(), false);
  a.seen.signedIn = true;
  assert.equal(a.context.closingShown(), true);
  a.client.fileReady({ sessionId: 'cap-1' });
  assert.equal(a.context.closingShown(), false);
  assert.equal((main.match(/closing: (?:Boolean\(recorder && )?closingShown\(\)/g) || []).length, 3, 'the bar, the menus and the window all ask it');
});

const WAITS = {
  'a detected call': { begin: async (a) => { await a.rec.stop('user'); a.client.emit('meeting-detected', DETECTED); }, waits: (a) => a.context.waitingCall },
  'Stop and record': { begin: async (a) => { a.context.recordMeeting('e-next', 'reminder'); }, waits: (a) => a.context.waitingStart },
};
/** What the bar shows (ui/widget.js view), from what main.js tells it. */
function barShows(a) {
  const widget = fs.readFileSync(path.join(__dirname, '..', 'ui', 'widget.js'), 'utf8');
  const state = { status: a.rec.status, closing: a.context.closingShown(), signedIn: a.seen.signedIn, blocked: false };
  return vm.runInNewContext(`${widget.match(/function view\(\) \{[^]*?\n\}/)[0]}; view()`, { state, countdown: 0 });
}
const REFUSAL = ['Your VideoDB sign-in has ended. Sign in again.', { refused: true }];

for (const [what, { begin, waits }] of Object.entries(WAITS)) {
  for (const again of [false, true]) {
    test(`the sign-in is refused while ${what} waits${again ? ', and the person signs in before the file closes' : ''}: nothing records, no sign-in page opens, and the next call is noticed`, async (t) => {
      const a = await app(t, { call_action: 'record' });
      await begin(a);
      assert.ok(waits(a), 'it waits');
      a.seen.signedIn = false;
      a.context.onExpired(...REFUSAL);
      assert.equal(waits(a), null, 'dropped at once');
      await until(() => a.rec.status === 'idle', 2000, 'the call to be saved');
      assert.equal(barShows(a), 'signedout', 'nothing is recording: the usual signed-out look');
      if (again) {
        a.seen.signedIn = true;
        a.rec.publish();
      }
      a.client.fileReady({ sessionId: 'cap-1' });
      await until(() => !a.rec.delivery.finishing(), 1000, 'the file to be closed');
      await tick(80);
      assert.deepEqual([a.seen.starts, a.seen.cards, a.seen.signIns], [[], [], 0]);
      assert.equal(barShows(a), again ? 'idle' : 'signedout');
      if (!again) {
        a.seen.signedIn = true;
        a.rec.publish();
      }
      a.client.emit('meeting-detected', DETECTED);
      await until(() => a.rec.status === 'recording', 2000, 'the next call to be recorded');
      assert.equal(a.accepted().length, 1);
    });
  }

  // The real sign-in (lib/auth.js) with the app's own answer to its end.
  for (const [blip, reply, dropped] of [
    ['there is no network', { metadata: () => Promise.reject(new TypeError('fetch failed')) }, false],
    ['the renewal times out', { token: () => new Promise(() => {}) }, false],
    ['the sign-in is being renewed', { token: () => new Promise(() => {}), midway: true }, false],
    ['VideoDB refuses the renewal', { token: async () => Response.json({ error: 'invalid_grant' }, { status: 400 }) }, true],
  ]) {
    test(`${blip} while ${what} waits: it is ${dropped ? 'dropped' : 'kept'}`, async (t) => {
      const a = await app(t, { call_action: 'record' });
      const issuer = 'https://console.example';
      let saved = { issuer, client_id: 'desktop', access_token: 'initial', refresh_token: 'first', expires_at: 1 };
      const auth = new Auth({
        load: () => saved, save: (v) => { saved = v; }, clear: () => { saved = null; }, getSettings: () => ({ auth: { issuer } }), log() {},
        refreshLimitMs: reply.midway ? 5000 : 60, onTemporaryFailure() {},
        onExpired: (...args) => { a.seen.signedIn = auth.status().signedIn; a.context.onExpired(...args); },
        fetch: (url) => {
          if (!url.includes('/.well-known/')) return reply.token();
          return reply.metadata ? reply.metadata() : Promise.resolve(Response.json({ issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token` }));
        },
      });
      await begin(a);
      assert.ok(waits(a));
      const renewed = auth.credential({ refresh: true });
      if (reply.midway) await tick(30);
      else await renewed;
      a.seen.signedIn = auth.status().signedIn;
      a.rec.publish();
      if (reply.midway || reply.metadata) assert.equal(a.seen.signedIn, true, 'still signed in');
      assert.equal(Boolean(waits(a)), !dropped);
    });
  }
}

test('Stop and record with a detected call waiting too: one recording, the one asked for', async (t) => {
  const a = await app(t, { call_action: 'record' });
  a.context.recordMeeting('e-next', 'reminder');
  a.client.emit('meeting-detected', DETECTED);
  await until(() => a.rec.status === 'idle', 2000, 'the first call to be saved');
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => a.rec.status === 'recording', 2000, 'the next recording');
  await tick(60);
  assert.deepEqual(a.seen.starts, [{ ok: true, eventId: 'e-next', source: 'reminder' }]);
  assert.deepEqual(a.seen.cards, []);
});

test('two starts asked for meanwhile: the newest one, once', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.context.recordMeeting('e-1', 'reminder');
  a.context.recordMeeting('e-2', 'coming_up');
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => a.rec.status === 'recording', 2000, 'the recording');
  await tick(40);
  assert.deepEqual(a.seen.starts, [{ ok: true, eventId: 'e-2', source: 'coming_up' }]);
});

for (const [how, cancel] of [['Stop', (a) => assert.equal(a.context.stopAction(), 'cancel')], ['Quit or signing out', (a) => a.context.dropHeldCall()]]) {
  test(`${how} calls off a start that waits`, async (t) => {
    const a = await app(t);
    await a.rec.stop('user');
    a.context.recordMeeting('e-next', 'reminder');
    cancel(a);
    a.client.fileReady({ sessionId: 'cap-1' });
    await until(() => !a.rec.delivery.finishing(), 1000, 'the file to be closed');
    await tick(60);
    assert.deepEqual(a.seen.starts, []);
    assert.deepEqual(a.seen.flashes, []);
    assert.equal(a.context.stopAction(), null, 'nothing is left to stop');
  });
}

test('a start that waits too long says why, as Record does, and does not start later', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  const r = await a.context.startWhenIdle({ eventId: 'e-next', source: 'reminder' }, { timeoutMs: 40 });
  assert.equal(r.ok, false);
  assert.deepEqual(a.seen.flashes, [REFUSED]);
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => !a.rec.delivery.finishing(), 1000, 'the file to be closed');
  await tick(60);
  assert.equal(a.rec.status, 'idle');
  assert.deepEqual(a.accepted(), []);
});

// ------------------------------------------------------------------ Quit

/** Each way to choose Quit while a recording is still to be saved. Resolves with Quit waiting for it. */
const QUITS = {
  'Stop and quit': async (a, { noticed } = {}) => {
    a.context.requestQuit({ fromMenu: true });
    assert.ok(a.context.questions.get('quit'), 'it asks first');
    if (noticed) noticed();
    a.context.answerQuit('quit-stop');
  },
  'Quit while processing': async (a, { noticed } = {}) => {
    await a.rec.stop('user');
    if (noticed) noticed();
    a.context.requestQuit({ fromMenu: true });
  },
  'Quit with an update waiting': async (a, { noticed } = {}) => {
    a.context.updater = { hasUpdate: () => true };
    await a.rec.stop('user');
    if (noticed) noticed();
    a.context.requestQuit({ fromMenu: true });
  },
};

/** The file closes, and its recording arrives: Call.md closes, having started and asked nothing. */
async function quits(a) {
  await until(() => a.rec.status === 'idle', 2000, 'the call to be saved');
  assert.equal(a.rec.delivery.finishing(), true);
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => !a.rec.delivery.finishing(), 1000, 'the file to be closed');
  await tick(80);
  assert.deepEqual([a.seen.starts, a.seen.cards], [[], []], 'the call is neither recorded nor asked about');
  assert.equal(quitWaits(a.context), true, 'and Quit is not called off');
  a.client.delivered({ sessionId: 'cap-1' });
  await until(() => { a.context.checkQuit(); return a.seen.exits.length; }, 4000, 'Call.md to close');
  assert.deepEqual(a.seen.exits, ['quit']);
  assert.deepEqual(a.seen.starts, []);
}

for (const [way, choose] of Object.entries(QUITS)) {
  for (const call_action of ['record', 'ask']) {
    test(`${way}: a call noticed before that choice is dropped (${call_action})`, async (t) => {
      const a = await app(t, { call_action });
      // While the call is still being recorded only one that waits for its app's name can be under way.
      let named;
      if (way === 'Stop and quit') a.context.frontApp = () => new Promise((resolve) => { named = resolve; });
      await choose(a, { noticed: () => a.client.emit('meeting-detected', way === 'Stop and quit' ? { ...DETECTED, app: null, camera: true } : DETECTED) });
      assert.equal(quitWaits(a.context), true);
      if (named) named(DETECTED.app);
      await tick(5);
      assert.equal(a.context.waitingCall, null);
      await quits(a);
    });

    test(`${way}: a call noticed after that choice is left alone (${call_action})`, async (t) => {
      const a = await app(t, { call_action });
      await choose(a);
      assert.equal(quitWaits(a.context), true);
      if (way === 'Stop and quit') {
        assert.equal(a.rec.status, 'stopping');
        a.client.emit('meeting-detected', DETECTED); // while it stops
        assert.equal(a.context.waitingCall, null);
        a.client.emit('meeting-ended', {});
      }
      await until(() => a.rec.status === 'idle', 2000, 'the call to be saved');
      a.client.emit('meeting-detected', DETECTED); // while its file is being closed
      assert.equal(a.context.waitingCall, null);
      await quits(a);
    });
  }

  test(`${way}, then called off: calls are noticed again as usual`, async (t) => {
    const a = await app(t, { call_action: 'record' });
    await choose(a);
    await until(() => a.rec.status === 'idle', 2000, 'the call to be saved');
    a.context.callOffQuit('reopened');
    a.client.emit('meeting-detected', DETECTED);
    assert.ok(a.context.waitingCall, 'it waits, as ever');
    a.client.fileReady({ sessionId: 'cap-1' });
    await until(() => a.rec.status === 'recording', 2000, 'the second call to be recorded');
    assert.equal(a.accepted().length, 1);
    assert.deepEqual(a.seen.exits, []);
  });
}

test('a call that starts while Quit waits, and the quit is then called off: not offered, Record works at once, and the next call is noticed', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.client.fileReady({ sessionId: 'cap-1' });
  await until(() => !a.rec.delivery.finishing(), 1000, 'the file to be closed');
  a.context.requestQuit({ fromMenu: true });
  assert.equal(quitWaits(a.context), true, 'Quit waits for the recording to arrive');
  a.client.emit('meeting-detected', DETECTED);
  a.context.callOffQuit('reopened');
  await tick(200);
  assert.deepEqual([a.seen.cards, a.seen.starts, a.context.waitingCall], [[], [], null], 'that call is not offered');
  a.context.recordAction('widget', {});
  assert.equal(a.accepted().length, 1, 'Record is accepted at once');
  await until(() => a.rec.status === 'recording', 2000, 'the recording of that call');
  const next = FakeCaptureClient.instances.at(-1);
  await a.rec.stop('user');
  next.fileReady({ sessionId: FakeCaptureClient.files.at(-1).sessionId });
  await until(() => !a.rec.delivery.finishing(), 1000, 'its file to be closed');
  next.emit('meeting-detected', { ...DETECTED, app: 'com.microsoft.teams2' });
  await until(() => a.seen.cards.length === 1, 1000, 'the card of the next call');
  assert.equal(a.seen.cards[0].kind, 'detected');
  assert.deepEqual(a.seen.exits, []);
});

test('Quit was chosen while a detected call was about to be recorded: it is not', () => {
  const step = main.match(/async function recordActionNow\([\s\S]*?\n\}/)[0];
  assert.match(step, /await askMicrophoneFirst\(\);\n  if \(source === 'call-detected' && \(quitting \|\| quitPending\)\) return null;[^\n]*\n  const r = startRecording\(/, 'checked after the last wait, right before the start');
});

// ------------------------------------------------------------------ a call with several files

for (const last of ['ready', 'lost']) {
  test(`a start waits until every file of the last call is closed, and the old capture process is kept until then (the last one is ${last})`, async (t) => {
    const a = await app(t);
    a.first.capture.starts = 2; // capture started again during the call, so it left two files
    await a.rec.stop('user');
    const [one] = FakeCaptureClient.files;
    const two = { ...one, recordingId: `${one.recordingId}-2` };
    FakeCaptureClient.files.push(two);
    a.context.recordMeeting('e-next', 'reminder');
    const tell = (name, f, change) => {
      Object.assign(f, change);
      a.client.binaryManager.emit(name, { recordingId: f.recordingId, sessionId: f.sessionId });
    };
    tell('local-recording-ready', one, { stage: 'awaiting_token', durationSeconds: 300 });
    await tick(120);
    assert.deepEqual(a.seen.starts, [], 'the second file is still open');
    assert.equal(a.context.closingShown(), true, 'and the bar says so');
    assert.equal(a.client.calls.some((c) => c[0] === 'shutdown'), false, 'the old process is not told to end');
    if (last === 'ready') tell('local-recording-ready', two, { stage: 'awaiting_token', durationSeconds: 60 });
    else tell('local-recording-failed', two, { stage: 'failed', durationSeconds: null });
    await until(() => a.rec.status === 'recording', 2000, 'the next recording');
    assert.deepEqual(a.accepted(), [{ ok: true, eventId: 'e-next', source: 'reminder' }]);
    assert.equal(a.client.calls.some((c) => c[0] === 'shutdown'), true);
  });
}
