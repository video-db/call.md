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
const { header, sendingLine } = require('../lib/menus');
const { loadSettings, patchSettings } = require('../lib/settings');
const { atLaunch, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 150, finalMinMs: 20, socketCloseMs: 100, wsConnectMs: 200, captureRestartMs: 10,
  captureCommandMs: 150, captureStopWaitMs: 50, captureStopCapMs: 300, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200,
  lateStreamPollMs: 10, lateStreamWaitMs: 400, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20,
};
const SEND_FAST = { commandMs: 150, finishWaitMs: 5000, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };
const REFUSED = 'The last recording is still being saved. Try again in a few seconds.';
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

const quitWaits = (context) => vm.runInContext('Boolean(quitPending)', context);

/**
 * main.js with a real recorder: only its windows, menus and questions are left out.
 * from: Call.md opened again after that run, with the same data and the same capture program's files.
 */
async function app(t, settings = {}, { finishWaitMs = SEND_FAST.finishWaitMs, from = null } = {}) {
  const dataDir = from ? from.dataDir : fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-after-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  patchSettings(settingsFile, settings);
  if (!from) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const seen = { exits: [], signIns: 0, signedIn: true, cards: [], flashes: [], logs: [], starts: [] };
  const log = (level, msg, extra) => seen.logs.push({ level, msg, ...(extra || {}) });
  const noop = () => {};
  // As lib/auth.js: one sign-in at a time, pending until it ended, and counted then.
  const auth = {
    pending: null, signIns: 0, pageOwner: () => 'owner-a', billingUrl: () => null,
    status: () => ({ signedIn: seen.signedIn, email: 'alex@example.com' }),
    credential: async () => { await seen.gate; return seen.signedIn ? 'key-123' : null; },
    signIn: () => {
      if (auth.pending) return auth.pending;
      seen.signIns += 1;
      auth.pending = Promise.resolve(seen.page ? seen.page.promise : {}).finally(() => { auth.pending = null; auth.signIns += 1; });
      return auth.pending;
    },
    cancel: () => seen.page?.reject(Object.assign(new Error('cancelled'), { code: 'cancelled' })),
  };
  const context = vm.createContext({
    setTimeout, clearTimeout, setImmediate, clearInterval, setInterval: () => ({ unref() {} }),
    CC, IS_MAC: true, counting: false, log, report(error) { throw error; }, track: noop, isBlocked: require('../lib/credits').isBlocked,
    getSettings: () => loadSettings(settingsFile), callCards: seen.cards, notNow: new Map(), dndActive: () => false, upcomingMeetings: () => [],
    heldCall: null, waitingCall: null, waitingStart: null, idleWaiters: [], CARD_WAIT_MS: 150, showControls: noop, stopping: null, meetingsJobTick: noop,
    putCard: (card) => seen.cards.push(card), showDetected: (card) => seen.cards.push(card), dropCard: (which) => { if (typeof which === 'function') seen.cards.splice(0, seen.cards.length, ...seen.cards.filter((c) => !which(c))); },
    recordAction: (source, extra) => context.startRecording({ source, ...extra }),
    flash: (f) => { seen.flashes.push(f.text); seen.flash = f; }, widgetShown: () => seen.barShown !== false, auth, AUTH_MESSAGES: {}, startSignIn: () => { seen.signIns += 1; }, sendWidget: noop,
    // onRecorderState
    lastStatus: 'idle', lastClosing: false, minimiseOn: () => false, minimiseWas: false, qaFullBar: false, barSmall: false, endDuring: noop, duringTicker: null, duringStep: noop,
    DURING_TICK_MS: 1000, stopAgentRuns: noop, setPill: (slot, card) => context.questions.set(slot, card), widget: null, setWidgetVisible: noop, tipCallTimes: noop, capturingKeys: false,
    registerHotkeys: noop, connectCard: null, setupShowing: () => false, setup: {}, questions: new Map(), BOTH_MUTED: '', guideSignIn: noop, openingTimer: null,
    hideWhenIdle: noop, tipSoon: noop, whatsNewSoon: noop, lastSavedCardUntil: 0, lastSignedIn: true, analytics: { identify: noop }, lastAccount: null, appWindow: { refresh: noop }, settingsChanged: noop,
    live: (status) => status === 'recording' || status === 'paused',
    // Quit, with its real functions: only the exit itself is written down.
    Q, path, DATA: dataDir, store: { writeJson: noop }, notify: noop, queueMicrotask, updateRestartTimer: null, publishUpdate: noop, updater: null,
    ask: async (kind, { card }) => { context.questions.set(kind, card); }, removeRecorderJson: noop, QUIT_ASKS: main.match(/const QUIT_ASKS = '(.*)';/)[1], shutdownAndExit: (why) => seen.exits.push(why),
    frontApp: () => Promise.resolve(null), askGeneration: 0, refreshTray: noop,
  });
  vm.runInContext(`onExpired = ${main.match(/^    onExpired: (\(message[^]*?^    \}),$/m)[1]}`, context);
  vm.runInContext(main.slice(main.indexOf('const QUIT_WAIT_MS'), main.indexOf('/** Stops and saves a recording (waiting up to QUIT_WAIT_MS)')), context);
  for (const fn of ['onMeeting', 'cardAction', 'holdCall', 'dropHeldCall', 'dropWaitingCall', 'dropWaitingStart', 'onRecorderState', 'act', 'startRecording', 'startWhenIdle', 'startWaited', 'startWaiting', 'stopAction', 'recordMeeting', 'beginQuit', 'cancelSignIn', 'onPillAction']) {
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
    auth,
    getSettings: () => loadSettings(settingsFile), patchSettings: (p) => patchSettings(settingsFile, p),
    ui: {
      state: (snap) => context.onRecorderState(snap), pill: noop, flash: noop, caption: noop,
      meeting: (signal, info) => context.onMeeting(signal, info),
      meetingUnheard: () => { if (context.waitingCall) context.waitingCall.unheard = true; },
    },
    quitWaiting: () => quitWaits(context), recordingChanged: (...args) => context.recordingChanged(...args),
    recordingStarted: () => context.callOffQuit('a recording started'), saveInterrupted: () => context.cancelFailedQuit('saving failed'),
    notify: noop, openExternal: noop, openReview: noop, fetch: async () => ({ ok: true, json: async () => ({}) }),
    timing: FAST, deliveryTiming: { ...SEND_FAST, finishWaitMs },
  });
  clearInterval(rec.ticker);
  atLaunch(rec);
  const awake = setInterval(noop, 1000); // the app's own timers don't keep a test process alive
  t.after(async () => {
    clearInterval(awake);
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
  const accepted = () => seen.starts.filter((s) => s.ok);
  if (from) {
    rec.resumeExportPolls();
    return { context, rec, seen, accepted, settingsFile, dataDir };
  }
  rec.start({ title: 'First call', source: 'widget' });
  await rec.startPromise;
  await until(() => rec.status === 'recording', 1000, 'the first recording');
  seen.starts.length = 0;
  const first = rec.m;
  const client = first.capture.client;
  return { context, rec, seen, first, client, accepted, settingsFile, dataDir };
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

const LOST = ['VideoDB is temporarily unavailable. Sign in again.', { refused: false }];
const signedOutByDrop = (a) => { a.seen.signedIn = false; a.context.onExpired(...LOST); };

test('a held call that ends while the person is signed out is dropped', async (t) => {
  const a = await app(t, { call_action: 'record' });
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  signedOutByDrop(a);
  assert.ok(a.context.waitingCall, 'a short drop keeps it');
  a.client.emit('meeting-ended', {});
  assert.equal(a.context.waitingCall, null);
  a.client.fileReady({ sessionId: 'cap-1' });
  a.seen.signedIn = true;
  a.rec.publish();
  await tick(80);
  assert.deepEqual([a.seen.starts, a.seen.cards, a.seen.signIns], [[], [], 0]);
});

const failed = (code) => Object.assign(new Error(code), { code });
/** The person opens the sign-in page by themselves: the menu, the card or Settings. */
const openPage = (a) => { a.seen.page = Promise.withResolvers(); a.context.auth.signIn().catch(() => {}); };
const signInThere = (a) => { a.seen.signedIn = true; a.seen.page.resolve({}); };
const closeFile = (a) => a.client.fileReady({ sessionId: 'cap-1' });
/** A start that waits for the last recording, and a sign-in lost to a short drop. */
async function waitSignedOut(t) {
  const a = await app(t);
  await a.rec.stop('user');
  a.context.recordMeeting('e-next', 'reminder');
  signedOutByDrop(a);
  assert.ok(a.context.waitingStart, 'a short drop keeps it');
  return a;
}
async function nothingStarts(a, pages) {
  await until(() => a.rec.startable(), 2000, 'the start to be let go');
  a.seen.signedIn = true; // signed in some other time or way
  a.rec.publish();
  await tick(100);
  assert.deepEqual([a.rec.status, a.rec.m, a.context.waitingStart, a.seen.signIns], ['idle', null, null, pages]);
  assert.deepEqual(a.seen.flashes, [LOST[0]], 'and nothing more is said');
}

for (const [how, answer] of [
  ['signs in there', signInThere],
  ['cancels it', (a) => a.context.cancelSignIn()],
  ['closes it until it runs out', (a) => a.seen.page.reject(failed('signin_timeout'))],
  ['cannot finish it', (a) => a.seen.page.reject(failed('server'))],
]) {
  test(`the file closes with the person signed out: the start that waited opens the sign-in page once, and they ${how}`, async (t) => {
    const a = await waitSignedOut(t);
    a.seen.page = Promise.withResolvers();
    a.seen.page.promise.catch(() => {});
    closeFile(a);
    await until(() => a.rec.status === 'signin', 2000, 'the sign-in page');
    await tick(60);
    assert.equal(a.seen.signIns, 1);
    answer(a);
    if (how !== 'signs in there') return nothingStarts(a, 1);
    await until(() => a.rec.status === 'recording', 2000, 'the recording');
    assert.deepEqual([a.accepted().length, a.seen.signIns], [1, 1]);
  });
}

for (const [how, during, after = () => {}] of [
  ['signs in before the file closes', async (a) => { openPage(a); signInThere(a); await tick(20); closeFile(a); }],
  ['signs in the moment the file closes', (a) => { openPage(a); signInThere(a); closeFile(a); }],
  ['still has the page open when the file closes, and signs in then', (a) => { openPage(a); closeFile(a); }, signInThere],
  ['cancels that before the file closes', async (a) => { openPage(a); a.context.cancelSignIn(); assert.equal(a.context.waitingStart, null); await tick(20); closeFile(a); }],
  ['refuses it on the page before the file closes', async (a) => { openPage(a); a.seen.page.reject(failed('denied')); await tick(20); closeFile(a); }],
  ['lets it run out before the file closes', async (a) => { openPage(a); a.seen.page.reject(failed('signin_timeout')); await tick(20); closeFile(a); }],
]) {
  test(`a start waits, and the person opens the sign-in page by themselves and ${how}: nothing starts`, async (t) => {
    const a = await waitSignedOut(t);
    await during(a);
    await until(() => !a.context.waitingStart, 2000, 'the start to be let go');
    await tick(60);
    assert.deepEqual(a.seen.starts, []);
    after(a);
    await nothingStarts(a, 1);
  });
}

test('signed out, a call that would be recorded by itself opens no sign-in page, and Record on its card does', async (t) => {
  const a = await app(t, { call_action: 'record' });
  Object.assign(a.context, { ui: () => {}, sectionOf: () => '', creditsBack: async () => true, trackPermissions: () => {}, askMicrophoneFirst: async () => {}, tipStartFrom: null });
  vm.runInContext(main.match(/async function recordActionNow\([\s\S]*?\n\}/)[0], a.context);
  a.context.recordAction = a.context.recordActionNow;
  const nothing = () => assert.deepEqual([a.seen.signIns, a.seen.starts, a.seen.cards, a.seen.flashes, a.rec.status, barShows(a)], [0, [], [], [LOST[0]], 'idle', 'signedout']);
  await a.rec.stop('user');
  a.client.emit('meeting-detected', DETECTED);
  signedOutByDrop(a);
  closeFile(a);
  await until(() => !a.context.waitingCall, 2000, 'the held call');
  await tick(60);
  nothing();
  a.context.onMeeting({ kind: 'detected', ...DETECTED }, { busy: false }); // and one noticed after the save
  await tick(60);
  nothing();
  // The sign-in ends while such a call's recording begins.
  assert.equal(a.seen.logs.filter((l) => l.msg === 'a detected call was not recorded automatically: signed out').length, 2);
  assert.equal(a.context.startRecording({ source: 'call-detected' }).ok, true);
  await a.rec.startPromise;
  assert.deepEqual([a.seen.signIns, a.rec.status, a.rec.m], [0, 'idle', null]);
  patchSettings(a.settingsFile, { call_action: 'ask' });
  a.context.onMeeting({ kind: 'detected', ...DETECTED }, { busy: false });
  assert.equal(a.seen.cards.length, 1);
  a.context.cardAction(a.seen.cards[0], 'record');
  await until(() => a.seen.signIns === 1, 1000, 'the sign-in page');
});

for (const [what, account, stillBlocked, body] of [
  ['a free account has used its recordings', { status: 'free_limit_reached', plan: { action: 'capture_session', limit: 4 } },
    { plan: { limited: true, recordings: { limit: 4, remaining: 0 } } }, 'Free accounts include 4 recordings. Upgrade to record more.'],
  ['the credit has run out', { status: 'insufficient_credit' }, { usage: { credit_balance: 0 } }, 'Out of VideoDB credits. Add credits to keep recording. No subscription needed.'],
]) {
  test(`${what}: a call that would be recorded by itself opens no billing page, only a press does`, async (t) => {
    const a = await app(t, { call_action: 'record' });
    const opened = [];
    const notes = [];
    const events = [];
    Object.assign(a.context, { ui: () => {}, sectionOf: () => '', trackPermissions: () => {}, askMicrophoneFirst: async () => {}, tipStartFrom: null, BILLING_URL: 'https://console.example/billing', openWeb: (url) => opened.push(url), upgrade: { clicked: () => {} } });
    for (const fn of ['recordActionNow', 'creditsBack']) vm.runInContext(main.match(new RegExp(`async function ${fn}\\([\\s\\S]*?\\n\\}`))[0], a.context);
    a.context.recordAction = a.context.recordActionNow;
    a.rec.d.notify = (n) => notes.push(n);
    a.rec.d.openExternal = (url) => opened.push(url);
    a.rec.d.track = (name) => events.push(name);
    await a.rec.stop('user');
    closeFile(a);
    await until(() => a.rec.startable(), 2000, 'the first call to be saved');
    notes.length = events.length = a.seen.flashes.length = 0;
    // What VideoDB answers when it is asked again.
    let blocked = true;
    a.rec.readPlan = async () => (blocked ? stillBlocked.plan : { limited: false, recordings: null });
    const client = a.rec.client.bind(a.rec);
    a.rec.client = async () => { const vdb = await client(); const usage = vdb.usage.bind(vdb); vdb.usage = async () => (blocked && stillBlocked.usage) || usage(); return vdb; };
    a.rec.account = { ...account, console_url: 'https://console.example/billing' };

    for (let call = 1; call <= 2; call += 1) {
      a.context.onMeeting({ kind: 'detected', ...DETECTED }, { busy: false });
      await until(() => notes.length === call, 2000, 'the notification');
      await tick(20);
      assert.deepEqual([opened, a.seen.starts, a.seen.flashes, a.rec.status], [[], [], [], 'idle'], `call ${call}`);
    }
    assert.deepEqual(notes.map((n) => n.body), [body, body], 'one for each call');
    assert.equal(events.filter((e) => e === 'callmd_recording_start_failed').length, 2);
    assert.equal(events.filter((e) => e === 'callmd_upgrade_prompt_shown').length, account.plan ? 2 : 0);

    notes[0].onClick();
    assert.equal(opened.length, 1, 'pressed: the notification');
    assert.equal(await a.context.recordAction('widget'), 'billing');
    assert.equal(opened.length, 2, 'pressed: Record');
    assert.deepEqual(a.seen.starts, []);

    blocked = false; // upgraded or topped up meanwhile: the next detected call is recorded
    a.context.onMeeting({ kind: 'detected', ...DETECTED }, { busy: false });
    await until(() => a.rec.status === 'recording', 2000, 'the detected call to be recorded');
    assert.equal(opened.length, 2);
  });
}

test('a start that began while a detected call reads the account again is left alone', async (t) => {
  const a = await app(t, { call_action: 'record' });
  const notes = [];
  Object.assign(a.context, { ui: () => {}, sectionOf: () => '', trackPermissions: () => {}, askMicrophoneFirst: async () => {}, tipStartFrom: null, BILLING_URL: 'https://console.example/billing', openWeb: () => assert.fail('no page'), upgrade: { clicked: () => {} } });
  for (const fn of ['recordActionNow', 'creditsBack']) vm.runInContext(main.match(new RegExp(`async function ${fn}\\([\\s\\S]*?\\n\\}`))[0], a.context);
  await a.rec.stop('user');
  closeFile(a);
  await until(() => a.rec.startable(), 2000, 'the first call to be saved');
  a.rec.d.notify = (n) => notes.push(n);
  const account = { status: 'free_limit_reached', plan: { action: 'capture_session', limit: 4 }, console_url: 'https://console.example/billing' };
  a.rec.account = account;
  const read = Promise.withResolvers();
  a.rec.recheckCredits = () => read.promise;
  const detected = a.context.recordActionNow('call-detected');
  const gate = Promise.withResolvers();
  const startOnce = a.rec.startOnce.bind(a.rec);
  a.rec.startOnce = async (...args) => { await gate.promise; return startOnce(...args); };
  a.rec.start({ title: 'From the command line', source: 'cli' }); // credit has arrived, but the read was answered before it
  await tick(5);
  const status = a.rec.status;
  assert.notEqual(status, 'idle');
  assert.ok(!a.rec.m, 'only its status shows it');
  read.resolve({ ok: false, plan: account.plan, console_url: account.console_url });
  assert.equal(await detected, 'billing');
  assert.deepEqual([a.rec.status, notes], [status, []]);
  gate.resolve();
  await until(() => a.rec.status === 'recording', 2000, 'that recording');
});

for (const [how, then] of [['signs in', signInThere], ['opens the page', () => {}], ['cancels it', (a) => a.context.cancelSignIn()]]) {
  test(`the start that waited has begun, its own sign-in page is not open yet, and the person ${how} by themselves: nothing starts`, async (t) => {
    const a = await waitSignedOut(t);
    const gate = Promise.withResolvers();
    a.seen.gate = gate.promise;
    closeFile(a);
    await until(() => a.rec.status === 'starting', 2000, 'the start');
    openPage(a);
    then(a);
    gate.resolve();
    await nothingStarts(a, 1);
  });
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
  assert.match(step, /await askMicrophoneFirst\(\);\n  if \(source === 'call-detected' && \(quitting \|\| quitPending \|\| quitAsked\(\)\)\) return null;[^\n]*\n  const r = startRecording\(/, 'checked after the last wait, right before the start');
});

// ------------------------------------------------------------------ past the time limit, and the capture program can't list its files

const REOPEN = 'The last recording is still saving. To record now, quit and reopen Call.md. That may cut it short.';
const unlisted = (a) => { a.client.listFiles = () => { throw new Error('busy'); }; };

test('the capture program can not list its files: past the time limit the bar looks ready, Record says how to record now, and that works', async (t) => {
  const a = await app(t, {}, { finishWaitMs: 200 });
  unlisted(a);
  await a.rec.stop('user');
  assert.equal(barShows(a), 'stopping', 'Saving, within the limit');
  a.context.recordAction('hotkey', {});
  assert.equal(a.seen.flashes.at(-1), REFUSED);
  await until(() => !a.rec.fileClosing(), 2000, 'the time to be up');
  assert.equal(barShows(a), 'idle');
  const menu = { status: a.rec.status, signedIn: true, closing: a.context.closingShown(), sending: a.rec.snapshot().sending };
  assert.deepEqual([header(menu), sendingLine(menu)], ['Ready to record', 'Processing the last recording'], 'as in 2.2.0');
  for (const press of [() => a.context.recordAction('widget', {}), () => a.context.recordMeeting('e-next', 'coming_up')]) {
    a.seen.flashes.length = 0;
    press();
    assert.deepEqual(a.seen.flashes, [REOPEN], 'said at once');
    assert.deepEqual({ ...a.seen.flash }, { kind: 'hint', tag: 'Recording', text: REOPEN, ms: 12000 }, 'with no button');
  }
  a.seen.barShown = false;
  a.context.recordAction('hotkey', {});
  assert.deepEqual({ ...a.seen.flash }, { kind: 'hint', text: REOPEN, ms: 12000 }, 'a notification says the same words');
  a.seen.barShown = true;
  assert.equal(a.rec.start({ source: 'cli' }).message, REOPEN, 'and to the plugin');
  assert.deepEqual(a.accepted(), []);

  // What the line says, and nothing more: quit, and reopen.
  a.context.requestQuit({ fromMenu: true });
  asks(a);
  pressQuitCard(a, 'quit-now');
  assert.deepEqual(a.seen.exits, ['quit-now']);
  await a.rec.shutdown();
  const b = await app(t, {}, { from: a });
  b.context.recordAction('widget', {});
  await until(() => b.rec.status === 'recording', 2000, 'the recording');
  assert.equal(b.accepted().length, 1);
  const info = JSON.parse(fs.readFileSync(path.join(a.first.dir, 'info.json'), 'utf8'));
  assert.notEqual(info.export.status, 'failed', 'and the last recording is still expected');
});

/** Past the time limit with no list: Record says to quit and reopen Call.md. */
async function pastLimit(t, settings = {}) {
  const a = await app(t, settings, { finishWaitMs: 100 });
  const { listFiles } = a.client;
  a.listAgain = () => { a.client.listFiles = listFiles; };
  a.seen.bar = true;
  a.context.setWidgetVisible = (visible) => { a.seen.bar = visible; };
  unlisted(a);
  await a.rec.stop('user');
  await until(() => a.rec.fileUnlisted(), 2000, 'the time to be up');
  return a;
}
const quitCard = (a) => a.context.questions.get('quit-now') || null;
/** The card asks, and nothing waits to close behind it. */
function asks(a) {
  assert.deepEqual([quitCard(a).tag, quitCard(a).text], ['Your recording is still saving.', 'Quitting now may cut it short.']);
  assert.deepEqual(quitCard(a).actions.map((x) => x.label), ['Quit now', 'Keep processing']);
  assert.deepEqual([quitWaits(a.context), a.seen.exits], [false, []]);
}
/** As the controls send it (onPillAction). */
const pressQuitCard = (a, id) => a.context.onPillAction(id, 'quit-now', quitCard(a).intent);
/** A handler main.js gives to app, powerMonitor or the control server. */
const handler = (a, pattern) => vm.runInContext(`(${main.match(pattern)[1]})`, a.context);
const beforeQuit = (a) => handler(a, /app\.on\('before-quit', (\(event\) => \{[^]*?\n  \})\);/)({ preventDefault() {} });
const plugin = (a) => handler(a, /'POST \/quit': (\(b\) => \{[^]*?\n    \}),/)({});

for (const [how, quit] of [['menu, bar or taskbar', (a) => a.context.requestQuit({ fromMenu: true })], ['Dock or keyboard', beforeQuit], ['plugin', plugin]]) {
  test(`the same: one Quit from the ${how} asks at once, and Quit now quits`, async (t) => {
    const a = await pastLimit(t);
    const answer = quit(a);
    asks(a);
    if (how === 'plugin') assert.equal(answer.message, 'The last recording is still saving. To quit anyway, choose Quit now in Call.md. That may cut it short.');
    pressQuitCard(a, 'quit-now');
    assert.deepEqual([a.seen.exits, quitCard(a)], [['quit-now'], null]);
  });
}

for (const id of ['quit-keep', 'dismiss']) {
  test(`the same: ${id === 'dismiss' ? 'the × of that card' : 'Keep processing'} leaves Call.md open with its bar, nothing waits to close, and the next Quit asks again`, async (t) => {
    const a = await pastLimit(t);
    a.context.requestQuit({ fromMenu: true });
    a.client.emit('meeting-detected', DETECTED);
    pressQuitCard(a, id);
    assert.deepEqual([quitCard(a), quitWaits(a.context), a.seen.bar, a.seen.exits], [null, false, true, []]);
    await tick(60);
    assert.deepEqual([a.seen.cards, a.context.waitingCall], [[], null], 'a call noticed meanwhile is not offered');
    a.context.recordAction('widget', {});
    assert.equal(a.seen.flashes.at(-1), REOPEN);
    a.client.emit('meeting-detected', { ...DETECTED, app: 'com.microsoft.teams2' });
    await until(() => a.seen.cards.length === 1, 1000, 'the next call to be noticed');
    a.context.requestQuit({ fromMenu: true });
    asks(a);
  });
}

for (const [how, end] of [['the file closes', (a) => a.client.fileReady({ sessionId: 'cap-1' })], ['the list can be read again', (a) => a.listAgain()]]) {
  for (const call_action of ['ask', 'record']) {
    test(`the same: ${how} while the card is up, so it goes by itself, Call.md stays open and calls are noticed again (${call_action})`, async (t) => {
      const a = await pastLimit(t, { call_action });
      a.context.requestQuit({ fromMenu: true });
      a.client.emit('meeting-detected', DETECTED);
      end(a);
      await until(() => !quitCard(a), 2000, 'the card to go');
      await tick(60);
      assert.deepEqual([a.seen.cards, a.seen.starts, a.seen.exits, a.seen.bar, quitWaits(a.context)], [[], [], [], true, false], 'the call noticed meanwhile is left alone');
      a.context.onMeeting({ kind: 'detected', ...DETECTED, app: 'com.microsoft.teams2' }, { busy: false });
      if (call_action === 'ask') return assert.equal(a.seen.cards.length, 1);
      await until(() => a.rec.status === 'recording', 2000, 'the next call to be recorded');
      a.context.requestQuit({ fromMenu: true });
      assert.ok(a.context.questions.get('quit'), 'and Quit asks its usual question about it');
      assert.deepEqual([quitCard(a), a.seen.exits], [null, []]);
    });
  }
}

for (const [how, end] of [['the file closes', (a) => a.client.fileReady({ sessionId: 'cap-1' })], ['the list can be read again', (a) => a.listAgain()]]) {
  for (const began of [false, true]) {
    test(`the same: Quit now is pressed just as the card closes because ${how}${began ? ', and a recording has begun: nothing quits' : ': it still quits'}`, async (t) => {
      const a = await pastLimit(t);
      a.context.requestQuit({ fromMenu: true });
      const { intent } = quitCard(a);
      const press = () => a.context.onPillAction('quit-now', 'quit-now', intent);
      end(a);
      await until(() => !quitCard(a), 2000, 'the card to close');
      if (!began) {
        press();
        return assert.deepEqual(a.seen.exits, ['quit-now']);
      }
      a.context.recordAction('widget', {});
      assert.equal(a.accepted().length, 1);
      press(); // while it starts
      await until(() => a.rec.status === 'recording', 2000, 'the recording');
      press();
      assert.deepEqual([a.seen.exits, quitWaits(a.context), a.rec.status], [[], false, 'recording']);
      a.context.requestQuit({ fromMenu: true });
      assert.ok(a.context.questions.get('quit'), 'the next Quit asks its usual question');
      assert.deepEqual(a.seen.exits, []);
    });
  }
}

test('the same: a press of Quit now long after the card closed, or after Keep processing, does nothing', async (t) => {
  const a = await pastLimit(t);
  a.context.requestQuit({ fromMenu: true });
  pressQuitCard(a, 'quit-keep');
  a.context.onPillAction('quit-now', 'quit-now', undefined);
  assert.deepEqual(a.seen.exits, []);
  a.context.requestQuit({ fromMenu: true });
  a.listAgain();
  await until(() => !quitCard(a), 2000, 'the card to close');
  vm.runInContext('quitAskEndedAt -= QUIT_LATE_MS', a.context);
  a.context.onPillAction('quit-now', 'quit-now', undefined);
  assert.deepEqual(a.seen.exits, []);
});

test('the same: a recording that starts takes the card away', async (t) => {
  const a = await pastLimit(t);
  a.context.requestQuit({ fromMenu: true });
  a.listAgain();
  await until(() => a.rec.startable(), 2000, 'a start to be possible');
  a.context.recordAction('widget', {});
  assert.equal(quitCard(a), null, 'at once');
  await until(() => a.rec.status === 'recording', 2000, 'the recording');
  assert.deepEqual([quitCard(a), a.seen.exits], [null, []]);
});

for (const [how, why, end] of [
  ['the system shuts down', 'system-shutdown', (a) => handler(a, /powerMonitor\.on\('shutdown', (\(e\) => \{[^]*?\n  \})\);/)({ preventDefault() {} })],
  ['Windows ends the session', 'session-end', (a) => handler(a, /\n(function onSessionEnd\([^]*?\n\})/)(null, 'end')],
  ['a signal arrives', 'signal', (a) => { vm.runInContext('quitBySignal = true; quitDirect = true', a.context); beforeQuit(a); }],
]) {
  for (const up of [true, false]) {
    test(`the same: ${how} ${up ? 'with the card up' : 'and no card is up'}: Call.md closes and asks nothing`, async (t) => {
      const a = await pastLimit(t);
      if (up) a.context.requestQuit({ fromMenu: true });
      const card = quitCard(a);
      end(a);
      assert.deepEqual([a.seen.exits, quitWaits(a.context)], [[why], false]);
      assert.equal(quitCard(a), up ? card : null, 'nothing new is asked');
    });
  }
}

test('within the time limit one Quit shows no card and waits, as always', async (t) => {
  const a = await app(t);
  await a.rec.stop('user');
  a.context.requestQuit({ fromMenu: true });
  assert.deepEqual([quitCard(a), quitWaits(a.context), a.seen.exits], [null, true, []]);
});

const ASKED_NOT_RECORDED = 'a detected call is asked about, not recorded: its end may have been missed';
for (const call_action of ['record', 'ask']) {
  const how = call_action === 'record' ? 'with automatic recording' : 'when calls are asked about';
  /** One card and nothing else until Record on it is pressed; that says how to record now, and records nothing. */
  const onlyAsks = async (a) => {
    await until(() => a.seen.cards.length, 1000, 'the card');
    await tick(60);
    assert.deepEqual([a.seen.cards.map((c) => c.kind), a.seen.flashes, a.seen.starts, a.accepted(), a.context.waitingCall], [['detected'], [], [], [], null]);
    a.context.cardAction(a.seen.cards[0], 'record');
    await until(() => a.seen.flashes.length, 1000, 'the message');
    await tick(60);
    assert.deepEqual([a.seen.cards.length, a.seen.flashes, a.accepted(), a.context.waitingCall], [1, [REOPEN], [], null]);
  };

  test(`the same, and a call starts before the time is up, ${how}: its end may have been missed, so one card asks and nothing is recorded`, async (t) => {
    const a = await app(t, { call_action }, { finishWaitMs: 100 });
    unlisted(a);
    await a.rec.stop('user');
    a.client.emit('meeting-detected', DETECTED);
    assert.equal(a.rec.fileClosing(), true, 'before the time is up');
    await until(() => a.rec.fileUnlisted(), 2000, 'the time to be up');
    await onlyAsks(a);
    assert.equal(a.seen.logs.filter((l) => l.msg === ASKED_NOT_RECORDED).length, call_action === 'record' ? 1 : 0);
  });

  test(`the same, and a call starts after the time is up, ${how}: ${call_action === 'record' ? 'as in 2.2.0, a message says why it is not recorded, and no card shows' : 'one card asks'}`, async (t) => {
    const a = await app(t, { call_action }, { finishWaitMs: 100 });
    unlisted(a);
    await a.rec.stop('user');
    await until(() => a.rec.fileUnlisted(), 2000, 'the time to be up');
    a.client.emit('meeting-detected', DETECTED);
    if (call_action === 'ask') return onlyAsks(a);
    await until(() => a.seen.flashes.length, 1000, 'the message');
    await tick(60);
    assert.deepEqual([a.seen.cards, a.seen.flashes, a.accepted(), a.context.waitingCall], [[], [REOPEN], [], null]);
  });
}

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
