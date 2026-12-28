'use strict';

/**
 * What an update waits for. A call that never finishes processing must not keep Call.md on an old version: Quit, Quit
 * now and the end of Quit's wait put the update in, and Restart when done stops waiting. A recording that is still being
 * saved, and an upload that could not go on after a restart, are waited for. The real recorder, delivery and functions of
 * main.js, with the fake capture program from helpers.js.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { Recorder } = require('../lib/recorder');
const { Delivery } = require('../lib/delivery');
const { withCapturePin, captureEnded } = require('../lib/capture');
const { captureLeft, SCRIPT } = require('../lib/capture-left');
const { loadSettings, patchSettings } = require('../lib/settings');
const store = require('../lib/store');
const CallFiles = require('../lib/call-files');
const Q = require('../lib/prompts');
const CC = require('../lib/callcard');
const { fakeSdk, FakeCaptureClient, holdLog, tick, until, useMeetingsDir } = require('./helpers');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const MIN = 60_000;
const LOOK = 5000; // delivery.js counts a stall this often
const SEND = { commandMs: 100, finishWaitMs: 150_000, lookEveryMs: 20, tokenEveryMs: 40, shutdownMs: 50, resumeMs: 5, restartMs: 20 };

// ---------------------------------------------------------------- one file on its way

/** One file. taken: how many tokens it had before. */
function sending(t, { taken = 0, timing = {}, tokens } = {}) {
  FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const kept = new Map([['live-cap-1-1', taken]]);
  const saves = { ok: true };
  const d = new Delivery({
    log() {}, canSend: () => true, knows: (id) => id === 'cap-1', cap: true, token: async () => () => 'tok',
    onState() {}, onReady: () => saves.ok, onFailed: () => saves.ok,
    tokens: tokens || { read: (_, id) => kept.get(id), write: (_, id, n) => kept.set(id, n) },
    timing: { ...SEND, ...timing },
  });
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  client.sessionId = 'cap-1';
  const file = { recordingId: 'live-cap-1-1', sessionId: 'cap-1', stage: 'recording', durationSeconds: null, partial: false, partialReason: null, error: null, result: null, owner: client };
  FakeCaptureClient.files.push(file);
  d.watch(client);
  t.after(() => d.shutdown());
  const wait = (ms) => { for (let left = ms; left > 0; left -= LOOK) d.stalled(LOOK); };
  /** Time passes since the call ended. */
  const pass = (ms) => {
    wait(ms);
    for (const entry of [...d.jobs.values(), ...d.closing.values()]) entry.since -= ms;
  };
  return { d, client, file, kept, saves, wait, pass, keep: (extra) => d.keep(client, 'cap-1', extra), close: () => client.fileReady(), state: () => d.job('cap-1')?.state };
}

const holds = (d) => [d.holdsUpdate('quit'), d.holdsUpdate('restart')];

test('a file being closed holds Quit and Restart for as long as closing it may take, and no longer', async (t) => {
  const s = sending(t);
  s.keep({ lengthSec: 4 * 3600 });
  const allowed = SEND.finishWaitMs + 4 * 3600 * 250;
  s.pass(allowed - LOOK);
  await tick(60);
  assert.deepEqual(holds(s.d), [true, true]);
  s.pass(LOOK);
  await until(() => !s.d.holdsUpdate('restart'), 1000, 'the limit');
  assert.deepEqual(holds(s.d), [false, false]);
});

/** A call whose capture program started again half way: two files, both still open when it stops. */
function twoFiles(t, { lengthSec = 4 * 3600 } = {}) {
  const s = sending(t);
  const second = { ...s.file, recordingId: 'live-cap-1-2' };
  FakeCaptureClient.files.push(second);
  s.keep({ several: true, lengthSec });
  const says = {
    ready: (file) => { Object.assign(file, { stage: 'awaiting_token', durationSeconds: 600 }); s.client.binaryManager.emit('local-recording-ready', { recordingId: file.recordingId, sessionId: 'cap-1', durationSeconds: 600 }); },
    failed: (file) => { Object.assign(file, { stage: 'failed', error: 'no file' }); s.client.binaryManager.emit('local-recording-failed', { recordingId: file.recordingId, sessionId: 'cap-1' }); },
    complete: (file) => { Object.assign(file, { stage: 'complete', durationSeconds: 600, result: { videoId: 'm-1' } }); s.client.binaryManager.emit('processing-complete', { recordingId: file.recordingId, sessionId: 'cap-1', result: file.result }); },
  };
  return { ...s, files: [s.file, second], says };
}

for (const how of ['ready', 'failed', 'complete']) {
  for (const [first, last] of [[0, 1], [1, 0]]) {
    test(`file ${first + 1} of two is ${how} while the other is still being closed: Quit's update, Restart and the installer wait`, async (t) => {
      const s = twoFiles(t);
      s.says[how](s.files[first]);
      assert.deepEqual(holds(s.d), [true, true], 'before the list is read');
      await tick(60);
      assert.deepEqual(holds(s.d), [true, true], 'the list shows the other one open');
      s.pass(20 * MIN);
      await tick(60);
      assert.deepEqual(holds(s.d), [true, true], 'within the limit, however long ago the first one was');
      s.says.ready(s.files[last]);
      await until(() => !s.d.holdsUpdate('quit'), 1000, 'every file to be closed');
    });
  }
}

test('one file of two is ready and the list cannot be read: both wait, up to the limit', async (t) => {
  const s = twoFiles(t);
  s.client.binaryManager.sendCommand = async () => { throw new Error('no answer'); };
  s.says.ready(s.files[0]);
  s.pass(20 * MIN);
  await tick(60);
  assert.deepEqual(holds(s.d), [true, true]);
  s.pass(50 * MIN);
  await until(() => !s.d.holdsUpdate('restart'), 1000, 'the limit');
  assert.deepEqual(holds(s.d), [false, false]);
});

test('past the limit Restart goes ahead although a file is still open: counted once, from the end of the call', async (t) => {
  const s = twoFiles(t, { lengthSec: 600 }); // 5 minutes in all
  s.pass(4 * MIN);
  await tick(60);
  assert.deepEqual(holds(s.d), [true, true]);
  s.says.ready(s.files[0]); // does not start it again
  await tick(60);
  assert.deepEqual(holds(s.d), [true, true]);
  s.pass(MIN + LOOK);
  await until(() => !s.d.holdsUpdate('restart'), 1000, 'the limit');
  assert.deepEqual(holds(s.d), [false, false]);
});

test('an upload with tokens left: Quit goes ahead, Restart waits until ten minutes without progress', async (t) => {
  const s = sending(t);
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  s.client.progress(12.1);
  s.wait(9 * MIN);
  assert.deepEqual(holds(s.d), [false, true]);
  s.client.progress(12.3); // less than a whole percent more is progress too
  s.wait(9 * MIN);
  assert.deepEqual(holds(s.d), [false, true]);
  s.client.progress(12.3);
  s.wait(MIN);
  assert.deepEqual(holds(s.d), [false, false]);
});

test('a sleep adds almost nothing to the ten minutes', async (t) => {
  const s = sending(t);
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  s.wait(9 * MIN);
  s.d.stalled(60 * MIN); // the first count after an hour asleep
  assert.equal(s.d.holdsUpdate('restart'), true);
});

test('an upload that starts again from nothing is counted from there', async (t) => {
  const s = sending(t);
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  s.client.progress(60);
  s.client.progress(0);
  s.wait(9 * MIN);
  s.client.progress(1);
  s.wait(9 * MIN);
  assert.equal(s.d.holdsUpdate('restart'), true);
});

test('going round between sending, retrying and waiting is no progress', async (t) => {
  const s = sending(t);
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  for (let round = 0; round < 4; round += 1) {
    s.wait(3 * MIN);
    s.client.relayFailed({ retrying: true });
    s.d.setJob('cap-1', { state: 'waiting' }, { quiet: true });
    s.d.setJob('cap-1', { state: 'sending' }, { quiet: true });
  }
  assert.equal(s.d.holdsUpdate('restart'), false);
});

test('an upload on its last token is never cut off by Restart, only by Quit', async (t) => {
  const s = sending(t, { taken: 3 });
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  assert.equal(s.kept.get('live-cap-1-1'), 4);
  s.wait(120 * MIN);
  assert.deepEqual(holds(s.d), [false, true]);
  s.client.relayFailed({ retrying: true });
  assert.deepEqual(holds(s.d), [false, true], 'the capture program keeps trying');
  s.d.setJob('cap-1', { uploaded: true, state: 'sending' });
  s.wait(120 * MIN);
  assert.deepEqual(holds(s.d), [false, true], 'arrived, but a new capture program could not learn the result');
  s.saves.ok = false; // info.json is held
  s.client.delivered();
  s.wait(120 * MIN);
  assert.deepEqual(holds(s.d), [false, true], 'the result is not saved yet');
  s.saves.ok = true;
  await until(() => !s.d.busy(), 3000);
  assert.deepEqual(holds(s.d), [false, false]);
});

test('a token count that cannot be read counts as the last token', async (t) => {
  let held = false;
  const kept = new Map();
  const s = sending(t, { tokens: { read: (_, id) => { if (held) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return kept.get(id); }, write: (_, id, n) => kept.set(id, n) } });
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  s.d.handed.clear(); // as after a relaunch
  held = true;
  s.wait(60 * MIN);
  assert.equal(s.d.holdsUpdate('restart'), true);
  held = false;
  assert.equal(s.d.holdsUpdate('restart'), false);
});

test('a call out of tokens with nothing being sent holds nothing, as soon as one was refused', async (t) => {
  const s = sending(t, { taken: 4 });
  s.keep();
  s.close();
  await until(() => s.d.exhausted.size);
  assert.equal(s.state(), 'waiting');
  assert.deepEqual(holds(s.d), [false, false]);
});

test('a token refused while the file is still being sent does not end the wait', async (t) => {
  const s = sending(t, { taken: 3 });
  s.keep();
  s.close();
  await until(() => s.state() === 'sending');
  s.client.askToken(s.file);
  await until(() => s.d.exhausted.size);
  s.wait(60 * MIN);
  assert.equal(s.d.holdsUpdate('restart'), true);
  s.file.stage = 'awaiting_token'; // the capture program has stopped sending it
  await until(() => s.state() === 'waiting');
  assert.equal(s.d.holdsUpdate('restart'), false);
});

test('a hand-over that was never answered counts as sending until a list asked for later says otherwise', async (t) => {
  const s = sending(t, { taken: 3, timing: { commandMs: 60_000, lookEveryMs: 60_000 } });
  FakeCaptureClient.relayAckMs = 1000;
  t.after(() => { FakeCaptureClient.relayAckMs = 0; });
  // A list asked for before the token, answered after it.
  let answer;
  const send = s.client.binaryManager.sendCommand.bind(s.client.binaryManager);
  s.client.binaryManager.sendCommand = (command, params) => command === 'listLocalRecordings' ? new Promise((resolve) => { answer = resolve; }) : send(command, params);
  s.keep();
  s.d.setJob('cap-1', { recordingId: 'live-cap-1-1', state: 'waiting' }, { quiet: true });
  s.file.stage = 'awaiting_token';
  const old = s.d.look();
  const stale = { recordings: [{ ...s.file, owner: undefined, durationSeconds: 600 }] };
  s.d.t.commandMs = 30; // only the hand-over goes unanswered
  await s.d.relay(s.client, 'cap-1', { asked: true });
  assert.equal(s.state(), 'waiting', 'the token was taken, but nobody said so');
  assert.equal(s.file.stage, 'uploading');
  answer(stale);
  await old;
  assert.ok(s.d.exhausted.size, 'the old list asked for one more token, and there is none');
  s.wait(60 * MIN);
  assert.equal(s.d.holdsUpdate('restart'), true, 'it is still being sent');
  const now = s.d.look();
  answer({ recordings: [{ ...stale.recordings[0], stage: 'awaiting_token' }] });
  await now;
  assert.equal(s.d.holdsUpdate('restart'), false, 'a later list says that it is not');
});

test('a refusal belongs to the token before it: a new token starts the wait again', async (t) => {
  const s = sending(t, { taken: 4 });
  s.keep();
  s.close();
  await until(() => s.d.exhausted.size);
  assert.equal(s.d.holdsUpdate('restart'), false);
  s.d.handed.set('live-cap-1-1', 3); // one is given back: the capture program refused it late
  await until(() => s.state() === 'sending');
  assert.equal(s.d.exhausted.size, 0);
  s.wait(60 * MIN);
  assert.equal(s.d.holdsUpdate('restart'), true);
});

test('the stall is counted while a file is on its way, and what waits hears of it', async (t) => {
  const s = sending(t, { timing: { stallEveryMs: 5, stallMs: 40, lookEveryMs: 60_000 } });
  let told = 0;
  s.d.d.onHold = () => { told += 1; };
  s.keep();
  s.client.binaryManager.emit('local-recording-ready', { recordingId: 'live-cap-1-1', sessionId: 'cap-1', durationSeconds: 600 });
  await until(() => !s.d.holdsUpdate('restart'), 3000);
  assert.ok(told > 0);
  s.d.finish('cap-1', 'onFailed', 'delivery_failed');
  assert.equal(s.d.stallTimer, null);
});

// ---------------------------------------------------------------- the capture program has ended

test('an update waits for every capture program this launch started, and ends none', async (t) => {
  const binaryManager = new EventEmitter();
  binaryManager.process = null;
  withCapturePin({ binaryManager });
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  binaryManager.process = child;
  await new Promise((resolve) => child.stdout.once('data', resolve));
  binaryManager.process = null; // the SDK forgets it
  assert.equal(await captureEnded(100), false);
  assert.equal(child.exitCode === null && child.signalCode === null, true, 'still running');
  setTimeout(() => child.kill('SIGKILL'), 50);
  assert.equal(await captureEnded(5000), true);
});

test('Windows: a capture program left from an earlier launch is looked for by its whole path and its owner, within a limit', async () => {
  const program = 'C:\\Users\\José\\AppData\\Local\\Programs\\call-md\\resources\\app\\runtime\\node_modules\\videodb\\bin\\capture.exe';
  const calls = [];
  const says = (error, stdout) => (file, args, options, done) => { calls.push({ file, args, options }); done(error, stdout); };
  assert.equal(await captureLeft(program, { exec: says(null, 'none\r\n') }), false);
  assert.equal(await captureLeft(program, { exec: says(null, 'left\r\n') }), true);
  await assert.rejects(captureLeft(program, { exec: says(new Error('timed out'), '') }));
  await assert.rejects(captureLeft(program, { exec: says(null, '') }), /no answer/);
  assert.equal(calls[0].options.env.CALL_MD_CAPTURE, program);
  assert.ok(calls[0].options.timeout > 0);
  assert.ok(!calls[0].args.join(' ').includes('José'), 'the path is never part of the script');
  assert.match(SCRIPT, /\$_\.Path -eq \$env:CALL_MD_CAPTURE/);
  assert.match(SCRIPT, /\$sid = \(Invoke-CimMethod [^)]*GetOwnerSid\)\.Sid; if \(!\$sid -or \$sid -eq \$me\) \{ 'left'/);
});

// ---------------------------------------------------------------- the app

/** main.js's Quit, Restart and update, whole, around a real recorder. */
function app(t, { reuse, settings = {}, timing = {} } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-hold-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  patchSettings(settingsFile, settings);
  if (!reuse) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const seen = { did: [], shown: [], logs: [], gone: true, begun: [] };
  const log = (level, msg, extra) => seen.logs.push({ level, msg, ...(extra || {}) });
  const { sdk } = fakeSdk({ freshTokens: true });
  const account = { signedIn: true };
  let now = 0;
  let check = null;
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient, log,
    auth: { pageOwner: () => (account.signedIn ? 'owner-a' : null), credential: async () => (account.signedIn ? 'key' : null), status: () => ({ signedIn: account.signedIn, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settingsFile), patchSettings: (p) => patchSettings(settingsFile, p),
    ui: { state: (snap) => {
      ctx.syncUpdateBusy();
      if ((ctx.waitingStart || ctx.waitingCall) && snap.status === 'idle' && !snap.closing) setImmediate(() => ctx.startWaiting()); // as onRecorderState
    }, pill() {}, flash() {}, caption() {} }, notify() {}, openExternal() {}, openReview() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }), platform: 'darwin', arch: 'arm64', windowRecording: false,
    quitWaiting: () => Boolean(ctx.quitWaits()), updateHoldChanged: () => ctx.syncUpdateBusy(), recordingChanged: (...a) => ctx.recordingChanged(...a),
    timing: { transcriptSettleMs: 5, storedTriesMs: [1, 5, 5, 5], finalLinesMs: 50, finalMinMs: 20, socketCloseMs: 50, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 100, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, captureStopWaitMs: 50, captureStopCapMs: 300, captureRestartMs: 10, ...timing },
    deliveryTiming: SEND,
  });
  clearInterval(rec.ticker);
  const noop = () => {};
  const updater = {
    ready: true, unpack: null,
    hasUpdate: () => updater.ready,
    shown: () => ({ state: 'ready', version: '9.9.9' }),
    async applyOnQuit({ reopen, held }) {
      await updater.unpack?.();
      if ((await held()).length) return false;
      seen.did.push(reopen ? 'install, reopen' : 'install');
      return true;
    },
  };
  const questions = new Q.Questions();
  const ctx = vm.createContext({
    recorder: rec, updater, Q, questions, path, DATA: dataDir, NAME: 'Call.md', log, report(error) { throw error; }, track: noop, isBlocked: require('../lib/credits').isBlocked, store: { writeJson: noop },
    auth: { pending: false, shutdown: async () => {}, status: () => ({ signedIn: account.signedIn }) }, analytics: { shutdown: async () => {}, saveWaiting: async () => seen.did.push('events saved') }, getSettings: () => loadSettings(settingsFile),
    app: { relaunch: () => seen.did.push('reopen') }, notify: noop, setPill: (slot, card) => questions.set(slot, card), setWidgetVisible: noop,
    ask: async (kind, { card }) => questions.set(kind, card), stopAgentRuns: noop, removeRecorderJson: noop,
    exitNow: () => seen.did.push('exit'), captureEnded: async () => seen.gone, IS_WIN: false, captureLeft: async () => false, process: { env: {}, execPath: '/x/Call.md' },
    appWindow: { post: (m) => seen.shown.push(m.updates.busy) }, settingsOpen: () => false, queueMicrotask, performance,
    updateTimers: [], updateRestartTimer: null, updateBusyShown: false, updateRestart: false, CAPTURE_EXIT_MS: 1,
    heldCall: null, waitingCall: null, waitingStart: null, counting: false, countedUntil: 0, heldError: null, canRecord: () => true, askMicrophoneFirst: async () => {}, trackPermissions: noop, CARD_WAIT_MS: 10_000,
    BUSY_WORDS: {}, widgetShown: () => false, widget: null, PLUGIN: {}, activeKeys: {}, hotkeysRegistered: noop, accelText: noop, contentProtected: false,
    CC, IS_MAC: true, frontApp: async () => null, callCards: [], notNow: new Map(), dndActive: () => false, upcomingMeetings: () => [], dropCard: noop, putCard: noop, showDetected: noop, whatsNewGone: noop,
    recordAction: (source) => seen.begun.push(source), startRecording: (opts) => seen.begun.push(opts.source),
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 1000 ? ms / 200 : ms), clearTimeout,
    setInterval(fn, ms) { return fn.name === 'checkQuit' ? check = fn : setInterval(fn, ms / 50); },
    clearInterval(id) { if (id === check) check = null; else clearInterval(id); },
  });
  const quit = main.slice(main.indexOf('const QUIT_WAIT_MS'), main.indexOf('function exitNow'));
  const saving = main.match(/\nconst (savingLast = .*)/)[1];
  const blocks = ['routes', 'busyWith', 'onMeeting', 'holdCall', 'startWaiting', 'startWaited', 'beginQuit', 'dropHeldCall', 'dropWaitingCall', 'dropWaitingStart', 'startComing', 'countIn', 'heldReasons', 'updateHeld', 'updatesBusy', 'captureGone', 'updateOnQuit', 'updateView', 'publishUpdate', 'syncUpdateBusy', 'restartForUpdate', 'installerHeld']
    .map((name) => main.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))?.[0] || '');
  vm.runInContext([quit, saving, ...blocks, 'function quitWaits() { return quitPending; }'].join('\n'), ctx);
  t.after(() => {
    clearInterval(ctx.updateRestartTimer);
    clearTimeout(ctx.heldCall);
    clearTimeout(ctx.waitingCall?.timer);
    for (const f of FakeCaptureClient.files) f.stage = 'complete'; // else quitting waits 10 s for one still being closed
    return rec.shutdown();
  });
  return {
    rec, ctx, seen, updater, dataDir, account, questions,
    did: () => seen.did.filter((what) => !['exit', 'events saved'].includes(what)),
    exited: () => until(() => seen.did.includes('exit'), 5000, 'the app to exit'),
    quit: () => ctx.requestQuit({ fromMenu: true }),
    quitNow: () => ctx.answerQuitNow('quit-now', questions.get('quit-now').intent),
    later(ms) { now += ms; check?.(); },
  };
}

/** The log lines that say it. As plain objects: main.js runs in its own context here. */
const said = (a, words) => JSON.parse(JSON.stringify(a.seen.logs.filter((l) => l.msg.includes(words))));

/** Records a call and stops it, with that many tokens already taken for its file. */
async function recorded(a, taken = 0) {
  a.rec.start({ title: 'Pricing call' });
  await a.rec.startPromise;
  await tick(30);
  const m = a.rec.m;
  const c = FakeCaptureClient.instances.at(-1);
  await a.rec.stop('user');
  await a.rec.summaryJobs.values().next().value;
  if (taken) store.writeJson(path.join(m.dir, 'delivery-tokens.json'), { [c.fileOf().recordingId]: taken });
  await until(() => !a.rec.holdsUpdate('quit').filter((what) => what !== 'delivery').length, 3000, 'the call to be saved');
  return { dir: m.dir, c };
}

/** The call from the bug: every token is taken, nothing is being sent, and it says processing for good. */
async function stuck(a) {
  const call = await recorded(a, 4);
  call.c.fileReady();
  await until(() => a.rec.delivery.exhausted.size, 3000, 'a token to be refused');
  assert.ok(a.rec.busyWith().includes('delivery'), 'still processing');
  return call;
}

test('a stuck call: Quit, once its wait is over or cut short, puts the update in', async (t) => {
  for (const how of ['quit now', 'thirty minutes']) {
    const a = app(t);
    const { dir } = await stuck(a);
    const files = fs.readdirSync(dir).sort();
    await a.quit();
    assert.deepEqual(a.seen.did, [], 'Quit still waits for the call first');
    if (how === 'quit now') {
      await a.quit();
      a.quitNow();
    } else a.later(31 * MIN);
    await a.exited();
    assert.deepEqual(a.did(), ['install'], how);
    assert.deepEqual(a.seen.did.slice(-2), ['events saved', 'exit'], 'what the update reported is saved last');
    assert.deepEqual(fs.readdirSync(dir).sort(), files, 'the call keeps its files');
    assert.equal(store.readJson(path.join(dir, 'info.json')).export.status, 'pending');
  }
});

test('a stuck call: Restart when done is not blocked, and the button already says so', async (t) => {
  const a = app(t);
  await stuck(a);
  assert.equal(a.ctx.updateView().busy, false);
  assert.equal(a.ctx.restartForUpdate().ok, true);
  await a.exited();
  assert.deepEqual(a.did(), ['install, reopen']);
});

test('a stuck call no longer holds Windows\' installer', async (t) => {
  const a = app(t);
  await stuck(a);
  assert.equal(a.ctx.installerHeld().length, 0);
  a.ctx.auth.pending = true;
  assert.equal(a.ctx.installerHeld().join(), 'signing_in');
});

test('after an update the stuck call is still there, and nothing is sent twice', async (t) => {
  const a = app(t);
  const { dir, c } = await stuck(a);
  a.ctx.restartForUpdate();
  await a.exited();
  const b = app(t, { reuse: a.dataDir });
  b.rec.resumeExportPolls();
  await until(() => b.rec.delivery.exhausted.size, 3000);
  assert.equal(b.ctx.updateView().busy, false, 'and the next update is not blocked either');
  assert.equal(store.readJson(path.join(dir, 'info.json')).export.status, 'pending');
  assert.equal((c.fileOf().tokens || []).length, 0);
});

test('a healthy upload: Restart when done waits for it, then restarts', async (t) => {
  for (const taken of [0, 3]) {
    const a = app(t);
    const { c } = await recorded(a, taken);
    c.fileReady();
    await until(() => a.rec.delivery.jobs.values().next().value.state === 'sending');
    c.progress(40);
    assert.equal(a.ctx.updateView().busy, true);
    a.ctx.restartForUpdate();
    await tick(60);
    assert.deepEqual(a.seen.did, []);
    c.delivered();
    await a.exited();
    assert.deepEqual(a.did(), ['install, reopen']);
  }
});

test('Quit now cuts an upload short. With a token left it goes on at the next launch, once; on its last it cannot (known limit)', async (t) => {
  for (const [taken, more] of [[0, 1], [3, 0]]) {
    const a = app(t);
    const { dir, c } = await recorded(a, taken);
    const file = c.fileReady();
    await until(() => file.tokens?.length === 1);
    await a.quit();
    await a.quit();
    a.quitNow();
    await a.exited();
    assert.deepEqual(a.did(), ['install']);
    file.stage = 'awaiting_token'; // what the capture program says of it at its next start
    const b = app(t, { reuse: a.dataDir });
    b.rec.resumeExportPolls();
    await until(() => (more ? file.tokens.length === 2 : b.rec.delivery.exhausted.size), 3000);
    await tick(80);
    assert.equal(file.tokens.length, 1 + more);
    assert.equal(store.readJson(path.join(dir, 'info.json')).export.status, 'pending');
    await b.rec.shutdown(); // the next round's file has the same name
  }
});

test('a file still being closed holds the update on Quit now; it stays for the next Quit', async (t) => {
  const a = app(t);
  await recorded(a);
  a.rec.delivery.shutdown = async () => {};
  await a.quit();
  await a.quit();
  a.quitNow();
  await a.exited();
  assert.deepEqual(a.did(), []);
  assert.equal(a.updater.hasUpdate(), true);
  assert.deepEqual(said(a, 'waits for the next quit'), [{ level: 'info', msg: 'updates: the update waits for the next quit', why: 'quit-now', held_by: ['delivery'] }]);
});

test('the log says once why Restart when done is queued, and why a restart did not put the update in', async (t) => {
  const a = app(t);
  await recorded(a);
  a.ctx.restartForUpdate();
  a.ctx.restartForUpdate(); // pressed again
  await tick(60);
  assert.deepEqual(said(a, 'queued').map((l) => l.held_by), [['delivery']]);
  assert.deepEqual(said(a, 'waits for the next quit'), []);
  a.ctx.updateRestart = true; // the menu's own Restart, which asks nothing first
  a.rec.delivery.shutdown = async () => {};
  a.ctx.beginQuit('update');
  await a.exited();
  assert.deepEqual([a.did(), said(a, 'waits for the next quit').map((l) => [l.why, l.held_by])], [['reopen'], [['update', ['delivery']]]]);
});

test('an update that waits because of an error says so once, by its code, with no path', async (t) => {
  const a = app(t);
  await stuck(a);
  const real = a.rec.holdsUpdate;
  a.rec.holdsUpdate = () => { throw Object.assign(new Error("EACCES: permission denied, open '/x/Pricing call/info.json'"), { code: 'EACCES' }); };
  for (let n = 0; n < 3; n += 1) assert.equal(a.ctx.updateHeld('restart'), true);
  await a.quit();
  await a.quit();
  a.quitNow();
  await a.exited();
  a.rec.holdsUpdate = real;
  assert.deepEqual(a.did(), []);
  assert.deepEqual(said(a, 'could not tell'), [{ level: 'warn', msg: 'updates: could not tell whether an update has to wait, so it waits', error: 'EACCES' }]);
  assert.deepEqual(said(a, 'waits for the next quit').map((l) => l.held_by), [['unknown']]);
});

/** A call whose capture program ended half way and started again. Stopped: the first file is closed, the second is not. */
async function twice(a) {
  a.rec.start({ title: 'Long call' });
  await a.rec.startPromise;
  await tick(30);
  const before = FakeCaptureClient.instances.at(-1);
  before.crash(1);
  await until(() => FakeCaptureClient.instances.at(-1) !== before && FakeCaptureClient.files.length === 2, 3000, 'the capture program to start again');
  await tick(60);
  const c = FakeCaptureClient.instances.at(-1);
  await a.rec.stop('user');
  await a.rec.summaryJobs.values().next().value;
  await until(() => !a.rec.holdsUpdate('quit').filter((what) => what !== 'delivery').length, 3000, 'the call to be saved');
  const [first, second] = FakeCaptureClient.files;
  c.binaryManager.emit('local-recording-ready', { recordingId: first.recordingId, sessionId: first.sessionId, durationSeconds: 60, partial: true, partialReason: 'salvaged' });
  return { c, first, second };
}

/** Another call's two files are being closed, and the first is ready: as twice, all at once. */
function reopened(a) {
  const c = new FakeCaptureClient({ sessionToken: 'st' });
  c.sessionId = 'cap-late';
  const files = [1, 2].map((n) => ({ recordingId: `live-cap-late-${n}`, sessionId: 'cap-late', stage: 'finalizing', durationSeconds: null, owner: c }));
  FakeCaptureClient.files.push(...files);
  a.rec.delivery.keep(c, 'cap-late', { several: true, lengthSec: 3600 });
  Object.assign(files[0], { stage: 'awaiting_token', durationSeconds: 60 });
  c.binaryManager.emit('local-recording-ready', { recordingId: files[0].recordingId, sessionId: 'cap-late', durationSeconds: 60 });
}
const INSTALLER = { when_idle: true, installer: true };

test('a second file is still being closed: Windows\' installer looks once more after its answer, and Call.md stays open', async (t) => {
  const a = app(t);
  await stuck(a);
  assert.equal(a.ctx.routes()['POST /quit'](INSTALLER).ok, true);
  reopened(a);
  await tick(200);
  assert.deepEqual(a.seen.did, []);
  assert.equal(a.ctx.quitting, undefined);
});

test('a second file is still being closed when the update is about to go in: it stays for the next time', async (t) => {
  const a = app(t);
  await stuck(a);
  a.rec.delivery.shutdown = async () => {};
  a.updater.unpack = async () => reopened(a);
  a.ctx.restartForUpdate();
  await a.exited();
  assert.deepEqual(a.did(), ['reopen']);
  assert.equal(a.updater.hasUpdate(), true);
});

test('past the limit a second file no longer holds Restart or the installer', async (t) => {
  const a = app(t);
  await twice(a);
  assert.equal(a.ctx.updateView().busy, true);
  for (const entry of [...a.rec.delivery.jobs.values(), ...a.rec.delivery.closing.values()]) entry.since -= 3 * 3600_000;
  await until(() => a.ctx.updateView().busy === false, 2000, 'the limit');
  assert.equal(a.ctx.routes()['GET /status']().update_held, false);
  a.ctx.restartForUpdate();
  await a.exited();
  assert.deepEqual(a.did(), ['install, reopen']);
});

/** Nobody can say whether the file is closed: a new recording waits past the limit for that, an update does not. */
const UNLISTED = {
  'the capture program cannot list its files': (a, c) => { c.listFiles = () => { throw new Error('busy'); }; },
  'signed out, and the file is not listed': (a) => { FakeCaptureClient.files.length = 0; a.account.signedIn = false; },
};
for (const [why, change] of Object.entries(UNLISTED)) {
  for (const [files, record] of [['one file', recorded], ['a second file', twice]]) {
    for (const pressed of ['before', 'after']) {
      test(`${why}, ${files}: past the limit a new recording is refused, and Restart pressed ${pressed} it goes ahead`, async (t) => {
        const a = app(t);
        const { c } = await record(a);
        change(a, c);
        await tick(60);
        const { delivery } = a.rec;
        assert.deepEqual([...holds(delivery), a.ctx.updateView().busy, a.ctx.routes()['GET /status']().update_held], [true, true, true, true], 'within the limit all wait');
        if (pressed === 'before') {
          a.ctx.restartForUpdate();
          await tick(60);
          assert.deepEqual(a.seen.did, []);
        }
        const over = { asked: null };
        const seeing = delivery.holdsUpdate.bind(delivery);
        delivery.holdsUpdate = (mode) => {
          const held = seeing(mode);
          if (mode === 'restart' && !held && !over.asked) over.asked = [delivery.finishing(), delivery.startHeld(), a.rec.start({ title: 'Too soon' }).status];
          return held;
        };
        for (const entry of [...delivery.jobs.values(), ...delivery.closing.values()]) entry.since -= 3 * 3600_000;
        if (pressed === 'after') {
          await until(() => a.ctx.updateView().busy === false, 2000, 'the limit');
          assert.equal(a.ctx.routes()['GET /status']().update_held, false);
          a.ctx.restartForUpdate();
        }
        await a.exited();
        assert.deepEqual(over.asked, [false, true, 'stopping'], 'the new recording still waits as Restart is let through');
        assert.deepEqual(a.did(), ['install, reopen']);
      });
    }
  }
}

/** A call whose file every launch finds still open. */
async function openForGood(t) {
  const a = app(t);
  const { c } = await recorded(a);
  const file = c.fileOf();
  const end = a.rec.delivery.shutdown.bind(a.rec.delivery);
  a.rec.delivery.shutdown = () => end(); // without its wait for the file
  await a.rec.shutdown();
  Object.assign(file, { stage: 'finalizing', durationSeconds: null });
  Object.defineProperty(file, 'owner', { get: () => FakeCaptureClient.instances.at(-1), configurable: true });
  const launch = async () => {
    const b = app(t, { reuse: a.dataDir });
    b.rec.resumeExportPolls();
    await until(() => b.rec.delivery.finishing(), 2000, 'the file to be seen open');
    return b;
  };
  return { file, launch };
}

test('three launches in a row with a file that never closes: each holds the update for 150 s from the launch, and then lets it in', async (t) => {
  const { launch } = await openForGood(t);
  for (let n = 1; n <= 3; n += 1) {
    const b = await launch();
    const [entry] = b.rec.delivery.closing.values();
    assert.equal(entry.ms, 150_000, 'the short limit, without the call\'s own length');
    entry.since -= 149_000;
    await tick(60);
    assert.deepEqual([b.ctx.updateHeld('quit'), b.ctx.updateHeld('restart'), b.ctx.installerHeld().join()], [true, true, 'delivery'], `launch ${n}, within it`);
    for (const x of [entry, ...b.rec.delivery.jobs.values()]) x.since -= 151_000;
    await until(() => !b.ctx.updateHeld('restart'), 2000, 'the limit');
    assert.deepEqual([b.ctx.updateHeld('quit'), b.ctx.installerHeld().length], [false, 0]);
    b.ctx.restartForUpdate();
    await b.exited();
    assert.deepEqual(b.did(), ['install, reopen'], `launch ${n}`);
  }
});

test('after a relaunch the file closes: Quit\'s hold ends at once, not at the limit', async (t) => {
  const { file, launch } = await openForGood(t);
  const b = await launch();
  assert.equal(b.ctx.updateHeld('quit'), true);
  FakeCaptureClient.instances.at(-1).fileReady({ sessionId: file.sessionId });
  await until(() => !b.ctx.updateHeld('quit'), 500, 'the hold to end');
  await b.quit();
  await b.quit();
  b.quitNow();
  await b.exited();
  assert.deepEqual(b.did(), ['install']);
});

/** The limit since this launch is over. */
async function overLimit(b) {
  for (const x of [...b.rec.delivery.closing.values(), ...b.rec.delivery.jobs.values()]) x.since -= 151_000;
  await until(() => !b.rec.delivery.finishing(), 2000, 'the limit');
}
async function pressQuitNow(b) {
  await b.quit();
  await b.quit();
  b.quitNow();
  await b.exited();
}
/** Each way to let the update in with a call that never finishes. Gives the launch it went in at. */
const ROUTES = {
  'Restart when done, by itself once the limit has passed': async (launch) => {
    const b = await launch();
    b.ctx.restartForUpdate();
    await tick(60);
    assert.deepEqual([b.seen.did, Boolean(b.ctx.updateRestartTimer)], [[], true]);
    await overLimit(b);
    await b.exited();
    return b;
  },
  'plain Quit, when its own wait ends, with no second press': async (launch) => {
    const b = await launch();
    await b.quit();
    await overLimit(b);
    b.later(29 * MIN);
    await tick(60);
    assert.deepEqual([b.seen.did, Boolean(b.ctx.quitWaits())], [[], true]);
    b.later(2 * MIN);
    await b.exited();
    return b;
  },
  'Quit now after the limit': async (launch) => {
    const b = await launch();
    await overLimit(b);
    await pressQuitNow(b);
    return b;
  },
  'Quit now inside the limit, then opened and quit again after it': async (launch) => {
    const first = await launch();
    first.rec.delivery.shutdown = async () => {};
    await pressQuitNow(first);
    assert.deepEqual([first.did(), first.updater.hasUpdate()], [[], true], 'Call.md closes, and the update stays ready');
    const b = await launch();
    await overLimit(b);
    await pressQuitNow(b);
    return b;
  },
};
for (const [how, go] of Object.entries(ROUTES)) {
  test(`a call that never finishes never keeps an update out for good: ${how}`, async (t) => {
    const { launch } = await openForGood(t);
    const b = await go(launch);
    assert.deepEqual(b.did(), [how.startsWith('Restart') ? 'install, reopen' : 'install']);
  });
}

/** Past the limit, and Record says to quit and reopen: Quit asks at once there (main.js quitAsks). asked: every card shown. */
async function unlisted(t, change) {
  const a = app(t);
  const { c } = await recorded(a);
  change(a, c);
  await tick(60);
  for (const entry of [...a.rec.delivery.jobs.values(), ...a.rec.delivery.closing.values()]) entry.since -= 3 * 3600_000;
  await until(() => a.rec.fileUnlisted(), 2000, 'the limit');
  const { ask } = a.ctx;
  a.asked = [];
  a.ctx.ask = (kind, what) => { a.asked.push([kind, what.card.text]); return ask(kind, what); };
  return a;
}
const CARD = ['quit-now', 'Quitting now may cut it short.'];
for (const [why, change] of Object.entries(UNLISTED)) {
  test(`${why}, past the limit: one Quit asks, and Quit now quits and puts the update in`, async (t) => {
    const a = await unlisted(t, change);
    await a.quit();
    await tick(60);
    assert.deepEqual([a.asked, Boolean(a.ctx.quitWaits()), a.seen.did], [[CARD], false, []]);
    a.ctx.answerQuitNow('quit-now');
    await a.exited();
    assert.deepEqual([a.did(), a.asked], [['install'], [CARD]], 'asked once');
  });

  test(`${why}, past the limit: Keep processing leaves Call.md open and the update ready`, async (t) => {
    const a = await unlisted(t, change);
    await a.quit();
    a.ctx.answerQuitNow('quit-keep');
    a.later(31 * MIN);
    await tick(60);
    assert.deepEqual([Boolean(a.ctx.quitWaits()), a.seen.did, a.updater.hasUpdate(), a.ctx.updateView().busy], [false, [], true, false]);
  });

  for (const up of [false, true]) {
    for (const [how, go, did] of [
      ['Restart', (a) => a.ctx.restartForUpdate(), ['install, reopen']],
      ['the installer', (a) => a.ctx.routes()['POST /quit'](INSTALLER), []],
    ]) {
      test(`${why}, past the limit: ${how} goes ahead ${up ? 'with that card up' : 'and asks nothing'}`, async (t) => {
        const a = await unlisted(t, change);
        if (up) await a.quit();
        assert.equal(go(a).ok, true);
        await a.exited();
        assert.deepEqual([a.did(), a.asked], [did, up ? [CARD] : []]);
      });
    }
  }
}

/** The words of the Windows installer's busy box, followed one by one. Every way Call.md can be busy with nothing recording. */
const BUSY = {
  'a file is still being closed': async (t) => {
    const a = app(t);
    await recorded(a);
    a.rec.delivery.shutdown = ((end) => () => end())(a.rec.delivery.shutdown.bind(a.rec.delivery)); // without its wait for the file
    return a;
  },
  'an upload on its last token is tried again and again': async (t) => {
    const a = app(t);
    const { c } = await recorded(a, 3);
    const file = c.fileReady();
    await until(() => file.tokens?.length === 1);
    c.relayFailed({ retrying: true });
    for (let ms = 0; ms < 60 * MIN; ms += LOOK) a.rec.delivery.stalled(LOOK);
    return a;
  },
  'a call\'s details file can not be read': async (t) => {
    const first = app(t);
    const { dir } = await recorded(first);
    first.rec.delivery.shutdown = ((end) => () => end())(first.rec.delivery.shutdown.bind(first.rec.delivery));
    await first.rec.shutdown();
    const file = path.join(dir, 'info.json');
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (name, ...rest) => {
      if (String(name).endsWith(file)) throw Object.assign(new Error('held'), { code: 'EBUSY' });
      return read(name, ...rest);
    });
    const a = app(t, { reuse: first.dataDir });
    a.rec.resumeExportPolls();
    await tick(60);
    return a;
  },
};
for (const [why, busy] of Object.entries(BUSY)) {
  test(`the installer's busy box, word for word, while ${why}: it is let through in the end`, async (t) => {
    const box = 'Wait for Call.md to finish, or quit it. If it stays open, quit again and choose Quit now when asked. Then try again.';
    assert.ok(fs.readFileSync(path.join(__dirname, '../../build/windows/setup.nsh'), 'utf8').includes(`"Call.md is busy" "${box}" "OK" 0`));
    const a = await busy(t);
    const { questions } = a;
    assert.equal(a.ctx.routes()['GET /status']().update_held, true, 'the box shows');
    await a.quit(); // "or quit it"
    a.later(60_000);
    await tick(60);
    assert.deepEqual([a.seen.did, Boolean(questions.get('quit-now'))], [[], false], 'it stays open');
    await a.quit(); // "quit again"
    assert.deepEqual(questions.get('quit-now').actions.map((x) => x.label), ['Quit now', 'Keep processing']); // "when asked"
    a.quitNow(); // "choose Quit now"
    await a.exited();
    // "Then try again": close.ps1 goes on once neither Call.md nor its capture program runs.
    assert.ok(FakeCaptureClient.instances.every((c) => c.calls.some(([what]) => what === 'shutdown')), 'no capture program is left');
  });
}

test('Stop\'s last events are still in memory: Quit and Restart both wait until they are written', async (t) => {
  const a = app(t, { timing: { eventRetryMs: 20, eventStopMs: [5, 5] } });
  a.rec.start({ title: 'Pricing call' });
  await a.rec.startPromise;
  await tick(30);
  const { dir } = a.rec.m;
  const real = fs.appendFileSync;
  const held = t.mock.method(fs, 'appendFileSync', (file, ...rest) => {
    if (String(file).endsWith('events.jsonl')) throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
    return real(file, ...rest);
  });
  await a.rec.stop('user');
  FakeCaptureClient.instances.at(-1).fileReady();
  await tick(60);
  assert.equal(a.rec.unfinished.size, 1);
  for (const mode of ['quit', 'restart']) assert.ok(a.rec.holdsUpdate(mode).includes('saving'), mode);
  assert.equal(a.ctx.updateHeld('quit'), true);
  assert.ok(a.ctx.installerHeld().includes('saving'));
  held.mock.restore();
  await until(() => !a.rec.holdsUpdate('quit').length, 3000, 'the events to be written');
  assert.match(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), /"t":"ended"/);
});

test('Stop and record waits for the last file: Restart and the installer wait for that start too, Quit calls it off', async (t) => {
  const a = app(t);
  await stuck(a);
  a.ctx.startWaiting = () => {}; // it begins when this test says so
  a.ctx.waitingStart = { timer: null, resolve() {}, opts: {}, since: 0 };
  assert.equal(a.ctx.updateView().busy, true);
  assert.equal(a.ctx.updateHeld('quit'), false);
  assert.equal(a.ctx.routes()['GET /status']().update_held, true);
  assert.equal(a.ctx.routes()['POST /quit'](INSTALLER).busy, true);
  a.ctx.restartForUpdate();
  await tick(60);
  assert.deepEqual(a.seen.did, []);
  a.ctx.waitingStart = null; // it began, or was called off
  await a.exited();
  assert.deepEqual(a.did(), ['install, reopen']);
});

test('Restart is queued and Stop and record waits: when the last file closes the recording begins, and the restart stays queued', async (t) => {
  const a = app(t);
  a.ctx.startRecording = (opts) => { a.seen.begun.push(opts.source); return a.rec.start(opts); };
  const { c } = await recorded(a);
  a.ctx.waitingStart = { timer: null, resolve() {}, opts: { source: 'stop-and-record' }, signIns: undefined, since: 0 };
  a.ctx.restartForUpdate();
  await tick(60);
  assert.deepEqual([a.seen.begun, a.seen.did], [[], []]);
  c.fileReady();
  await until(() => a.rec.status === 'recording', 3000, 'the next recording');
  await tick(60);
  assert.deepEqual([a.seen.begun, a.seen.did, a.ctx.waitingStart], [['stop-and-record'], [], null]);
  assert.ok(a.ctx.updateRestartTimer, 'the restart is still queued for when it is done');
});

/** Record's real way to the recorder, whose press is answered by the test. */
function pressable(a) {
  const real = ['recordAction', 'recordActionNow', 'startRecording'].map((name) => main.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0]);
  Object.assign(a.ctx, { mainChain: Promise.resolve(), CHAIN_WAIT_MS: 15_000, flash: (what) => a.seen.flashed.push(what.text), tipStartFrom: null });
  a.seen.flashed = [];
  vm.runInContext(real.join('\n'), a.ctx);
}
const none = (a) => [a.rec.m, a.rec.pending, a.rec.startPromise].every((x) => !x);

for (const source of ['widget', 'call-detected']) {
  const what = source === 'widget' ? 'Record is pressed' : 'a call is recorded by itself';
  test(`${what} just before the restart begins: it is recorded, and the restart waits for its end`, async (t) => {
    const a = app(t);
    await stuck(a);
    pressable(a);
    assert.equal(await a.ctx.recordAction(source), 'start');
    a.ctx.restartForUpdate(); // the recording is still starting
    assert.equal(a.ctx.quitting, undefined);
    await a.rec.startPromise;
    await tick(60);
    assert.deepEqual([a.rec.status, a.seen.did], ['recording', []]);
    await a.rec.stop('user');
    FakeCaptureClient.instances.at(-1).fileReady();
    FakeCaptureClient.instances.at(-1).delivered();
    await a.exited();
    assert.deepEqual(a.did(), ['install, reopen']);
  });

  test(`${what} as the restart begins, or right after: nothing of it starts`, async (t) => {
    for (const when of ['its press is still under way', 'right after']) {
      const a = app(t);
      await stuck(a);
      pressable(a);
      const captures = FakeCaptureClient.instances.length;
      const starts = a.rec.runStart = t.mock.fn(a.rec.runStart);
      let answer;
      if (when === 'right after') a.ctx.restartForUpdate();
      else a.ctx.askMicrophoneFirst = () => new Promise((resolve) => { answer = resolve; });
      const press = a.ctx.recordAction(source);
      if (when !== 'right after') {
        await until(() => answer, 1000, 'the press to be under way');
        a.ctx.restartForUpdate();
        answer();
      }
      assert.equal(await press, null);
      assert.ok(none(a));
      await a.exited();
      assert.deepEqual([starts.mock.callCount(), FakeCaptureClient.instances.length - captures, a.did()], [0, 0, ['install, reopen']], when);
    }
  });
}

test('Record counts in while a restart is queued: the restart waits for the count and for the recording, never ends it half way', async (t) => {
  const a = app(t);
  const { c } = await recorded(a);
  pressable(a);
  a.ctx.restartForUpdate(); // queued: the file is still being closed
  c.fileReady();
  c.delivered();
  a.ctx.countIn();
  await until(() => !a.rec.delivery.busy(), 3000, 'the last recording');
  await tick(60);
  assert.deepEqual([a.rec.holdsUpdate('restart'), a.seen.did, a.ctx.installerHeld().join()], [[], [], 'starting']);
  a.ctx.countIn('end', true);
  await tick(60); // between zero and the press that follows it
  assert.deepEqual(a.seen.did, []);
  assert.equal(await a.ctx.recordAction('widget'), 'start');
  await a.rec.startPromise;
  await tick(60);
  assert.deepEqual([a.rec.status, a.seen.did], ['recording', []]);
});

test('a count-in that is called off, or whose start never comes, lets the restart go', async (t) => {
  for (const go of [false, true]) {
    const a = app(t);
    await stuck(a);
    a.ctx.countIn();
    a.ctx.restartForUpdate();
    await tick(60);
    assert.deepEqual(a.seen.did, []);
    a.ctx.countIn('end', go);
    if (go) a.later(4000);
    await a.exited();
    assert.deepEqual(a.did(), ['install, reopen']);
  }
});

test('a call that starts while a restart is queued and the last file is being closed: it is recorded, and the restart waits', async (t) => {
  const a = app(t, { settings: { call_action: 'record' } });
  const { c } = await recorded(a);
  a.ctx.recordAction = (source) => { a.seen.begun.push(source); return a.rec.start({ source }); };
  a.ctx.restartForUpdate();
  a.ctx.onMeeting({ kind: 'detected', app: 'us.zoom.xos', microphone: true, camera: false }, {});
  assert.ok(a.ctx.waitingCall);
  a.rec.delivery.holdsUpdate = () => false; // the file no longer holds it, and the call has not begun
  a.ctx.restartForUpdate();
  assert.deepEqual([a.ctx.updateHeld('restart'), a.ctx.quitting], [true, undefined]);
  c.fileReady();
  await until(() => a.rec.status === 'recording', 3000, 'the call to be recorded');
  await tick(60);
  assert.deepEqual([a.seen.begun, a.seen.did], [['call-detected'], []]);
});

test('a second file is still being closed: the button, a queued Restart and the installer wait for it, then for the upload', async (t) => {
  const a = app(t);
  const { c } = await twice(a);
  assert.equal(a.ctx.installerHeld().join(), 'delivery');
  assert.equal(a.ctx.updateView().busy, true);
  assert.equal(a.ctx.routes()['GET /status']().update_held, true);
  assert.equal(a.ctx.routes()['POST /quit'](INSTALLER).busy, true);
  a.ctx.restartForUpdate();
  await tick(80);
  assert.equal(a.ctx.installerHeld().join(), 'delivery');
  assert.deepEqual(a.seen.did, []);
  c.fileReady();
  await until(() => FakeCaptureClient.files.some((f) => f.tokens?.length), 2000, 'the longer file to be sent');
  c.delivered();
  await a.exited();
  assert.deepEqual(a.did(), ['install, reopen']);
});

test('a second file is still being closed: Quit now leaves the update for the next time', async (t) => {
  const a = app(t);
  await twice(a);
  a.rec.delivery.shutdown = async () => {};
  await a.quit();
  await a.quit();
  a.quitNow();
  await a.exited();
  assert.deepEqual(a.did(), []);
  assert.equal(a.updater.hasUpdate(), true);
});

for (const restart of [false, true]) {
  test(`${restart ? 'Restart' : 'Quit now'} asks about files still being closed before the capture program is ended, not after`, async (t) => {
    const a = app(t);
    await twice(a);
    const end = a.rec.delivery.shutdown.bind(a.rec.delivery);
    a.rec.delivery.shutdown = () => end({ waitMs: 50 }); // the real one, which waits 10 s for the file
    a.ctx.setTimeout = setTimeout; // the 20 s limit is not what ends it
    for (let ms = 0; ms < 11 * MIN; ms += LOOK) a.rec.delivery.stalled(LOOK); // nor ten minutes without progress what holds it
    if (restart) {
      a.ctx.updateRestart = true;
      a.ctx.beginQuit('update');
    } else {
      await a.quit();
      await a.quit();
      a.quitNow();
    }
    await a.exited();
    assert.equal(a.rec.delivery.finishing(), false, 'afterwards nothing says that a file was open');
    assert.deepEqual(a.did(), restart ? ['reopen'] : []);
    assert.equal(a.updater.hasUpdate(), true);
  });
}

test('what still holds both: recording, starting, saving, the summary and the coach. A page and an export hold neither', () => {
  const rec = Object.create(Recorder.prototype);
  rec.delivery = { holdsUpdate: () => false };
  for (const what of ['recording', 'starting', 'saving', 'summary', 'coach_review']) {
    rec.busyWith = () => [what];
    for (const mode of ['quit', 'restart']) assert.deepEqual(rec.holdsUpdate(mode), [what]);
  }
  rec.busyWith = () => ['export', 'delivery']; // a page counts as an export while Quit waits
  for (const mode of ['quit', 'restart']) assert.deepEqual(rec.holdsUpdate(mode), []);
});

test('a capture program that does not end: the update waits, and Call.md quits or opens again as asked', async (t) => {
  for (const restart of [false, true]) {
    const a = app(t);
    await stuck(a);
    a.seen.gone = false;
    if (restart) a.ctx.restartForUpdate();
    else {
      await a.quit();
      await a.quit();
      a.quitNow();
    }
    await a.exited();
    assert.deepEqual(a.did(), restart ? ['reopen'] : []);
    assert.equal(a.updater.hasUpdate(), true);
  }
});

test('Windows: a capture program left behind, or no answer about one, keeps the update for later', async (t) => {
  for (const left of [async () => true, async () => { throw new Error('timed out'); }]) {
    const a = app(t);
    await stuck(a);
    Object.assign(a.ctx, { IS_WIN: true, captureLeft: left });
    a.ctx.restartForUpdate();
    await a.exited();
    assert.deepEqual(a.did(), ['reopen']);
  }
});

test('the update is looked at once more just before it goes in', async (t) => {
  const a = app(t);
  await stuck(a);
  a.updater.unpack = async () => { a.rec.summaryJobs.set('late', Promise.resolve()); };
  a.ctx.restartForUpdate();
  await a.exited();
  assert.deepEqual(a.did(), ['reopen']);
});

test('Restart never leaves Call.md closed when closing takes too long', async (t) => {
  const a = app(t);
  await stuck(a);
  const shutdown = a.rec.shutdown.bind(a.rec);
  a.rec.shutdown = () => new Promise(() => {}); // a request that never ends
  a.ctx.restartForUpdate();
  await a.exited();
  a.rec.shutdown = shutdown;
  assert.deepEqual(a.did(), ['reopen']);
  assert.equal(a.updater.hasUpdate(), true);
});

test('the button follows: Restart when done during the call, Restart once ten minutes pass without progress, each said once', async (t) => {
  const a = app(t);
  const { c } = await recorded(a);
  c.fileReady();
  await until(() => a.rec.delivery.jobs.values().next().value.state === 'sending');
  a.ctx.publishUpdate();
  a.seen.shown.length = 0;
  for (let ms = 0; ms < 10 * MIN; ms += LOOK) a.rec.delivery.stalled(LOOK);
  a.rec.publish();
  assert.deepEqual(a.seen.shown, [false]);
});

/** A recorder with one finished call, whose log another program holds until release(). */
function heldCall(t, more) {
  const rec = Object.create(Recorder.prototype);
  const id = '2026-01-01-1010-held', dir = path.join(useMeetingsDir(), id), file = path.join(dir, 'info.json');
  fs.mkdirSync(dir);
  fs.writeFileSync(file, JSON.stringify({ meeting_id: id, title: 'Held', status: 'complete', started_at: '2026-01-01T10:10:00.000Z', capture_session_id: 'cap-held' }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"t":"ended"}\n');
  Object.assign(rec, { busyWith: () => [], delivery: { holdsUpdate: () => false }, d: { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-held-')) }, log() {}, closed: false }, more);
  const held = holdLog(t, () => dir);
  return {
    rec, release: () => held.mock.restore(), // fails when nothing was refused
    write: () => rec.followUp('event', id, store.readInfo(file), { event: { ts: Date.now(), t: 'exported' } }),
    lines: () => store.readJsonLines(path.join(dir, 'events.jsonl')).map((e) => e.t),
  };
}

test('a recording that is ready while its files are held: Restart waits for the last lines, for no longer than they do', async (t) => {
  const { rec, write, release, lines } = heldCall(t, { t: { outcomeWaitMs: 1000 }, owe() {} });
  const written = write();
  assert.deepEqual([rec.holdsUpdate('quit'), rec.holdsUpdate('restart')], [[], ['saving']]);
  release();
  await written;
  assert.deepEqual(rec.holdsUpdate('restart'), []);
  assert.deepEqual(lines(), ['ended', 'exported']);
});

test('a last line that waits for its file is noted as owed until it is written, and stays noted when Quit ends the wait', async (t) => {
  for (const quit of [false, true]) {
    const owed = new Set();
    const { rec, write, release, lines } = heldCall(t, { owe: (id, what, origin, info, still = true) => { if (still) owed.add(what); else owed.delete(what); } });
    const written = write();
    assert.deepEqual([[...owed], rec.holdsUpdate('restart')], [['event'], ['saving']], 'noted, and Restart waits');
    if (quit) rec.closed = true;
    release();
    await written;
    assert.deepEqual([[...owed], rec.holdsUpdate('restart')], [quit ? ['event'] : [], []]);
    assert.deepEqual(lines(), quit ? ['ended'] : ['ended', 'exported']);
  }
});

test('a call that this launch could not save holds both: the next one finishes it', () => {
  const rec = Object.create(Recorder.prototype);
  const left = ['a call'];
  Object.assign(rec, { busyWith: () => [], delivery: { holdsUpdate: () => false }, callWrites: { stuckCalls: () => left } });
  assert.deepEqual([rec.holdsUpdate('quit'), rec.holdsUpdate('restart')], [['unfinished'], ['unfinished']]);
  left.pop();
  assert.deepEqual([rec.holdsUpdate('quit'), rec.holdsUpdate('restart')], [[], []]);
});

test('a call whose files stay held until Call.md closes keeps the update for the next time, and the log says why', async (t) => {
  const a = app(t);
  await stuck(a);
  const { step } = CallFiles, shutdown = a.rec.shutdown.bind(a.rec);
  t.mock.method(CallFiles, 'step', (name, job) => { if (name === 'finish') throw Object.assign(new Error('held'), { code: 'EBUSY' }); return step(name, job); });
  a.rec.shutdown = async () => {
    a.rec.writes.run('finish', { id: '2026-01-01-1010-held' }).catch(() => {});
    a.rec.shutdown = shutdown;
    await shutdown({ deadline: performance.now() + 1510 }); // Quit's last seconds
  };
  a.ctx.restartForUpdate();
  await a.exited();
  assert.deepEqual([a.did(), said(a, 'waits for the next quit').map((l) => l.held_by)], [['reopen'], [['unfinished']]]);
  assert.equal(a.updater.hasUpdate(), true);
});

test('Quit calls off a recording that waits for the last one to be saved', async (t) => {
  const a = app(t);
  const { c } = await recorded(a);
  let begun = 0;
  a.ctx.waitingStart = { timer: null, resolve() {}, opts: {}, since: 0 };
  a.ctx.startWaiting = () => { if (a.ctx.waitingStart) begun += 1; };
  await a.quit();
  assert.equal(a.ctx.waitingStart, null);
  c.fileReady();
  c.delivered();
  a.ctx.startWaiting();
  assert.equal(begun, 0);
});

// ---------------------------------------------------------------- calls noticed around Quit and Restart

const CALL = { kind: 'detected', app: 'us.zoom.xos', microphone: true, camera: false };
const NOTICED = {
  'a call': (a) => a.ctx.onMeeting(CALL, {}),
  'an app that waits before its card': (a) => a.ctx.onMeeting({ ...CALL, app: 'com.example.unknown' }, {}),
  'a call whose app is still being looked up': (a) => {
    a.ctx.frontApp = () => tick(30).then(() => CALL.app);
    a.ctx.onMeeting({ kind: 'detected', app: null, microphone: true, camera: true }, {});
  },
};
/** Each way to quit that waits. Before it: a call that is recording, or one whose file is still being closed. */
const QUITS = {
  'Stop and quit': async (a, notice) => {
    a.rec.start({ title: 'Pricing call' });
    await a.rec.startPromise;
    await tick(30);
    await a.quit();
    a.rec.stop('user').catch(() => {}); // the call is noticed while the last one is being saved
    notice?.();
    a.ctx.quitAfterProcessing();
  },
  'Quit while processing': async (a, notice) => {
    a.updater.ready = false;
    await recorded(a);
    notice?.();
    await a.quit();
  },
  'Quit with an update waiting': async (a, notice) => {
    await recorded(a);
    notice?.();
    await a.quit();
  },
};

for (const [way, quit] of Object.entries(QUITS)) {
  for (const [what, notice] of Object.entries(NOTICED)) {
    for (const when of ['before', 'after']) {
      test(`${way}, ${what} noticed ${when} it: nothing is held or recorded, and Call.md quits`, async (t) => {
        const a = app(t, { settings: { call_action: 'record' } });
        await quit(a, when === 'before' ? () => notice(a) : null);
        if (when === 'after') notice(a);
        await tick(60);
        assert.equal(a.ctx.waitingCall, null);
        assert.equal(a.ctx.heldCall, null);
        const c = FakeCaptureClient.instances.at(-1);
        await until(() => a.rec.status === 'idle', 3000, 'the call to be saved');
        c.fileReady();
        await tick(200); // an app that waits is let through after 150 ms here
        c.delivered();
        a.later(2000);
        await until(() => { a.later(0); return a.seen.did.includes('exit'); }, 3000, 'the app to exit');
        assert.deepEqual(a.seen.begun, []);
        assert.deepEqual(a.did(), a.updater.ready ? ['install'] : []);
      });
    }
  }

  test(`${way}, then called off: calls are noticed again`, async (t) => {
    const a = app(t, { settings: { call_action: 'record' } });
    await quit(a);
    NOTICED['a call'](a);
    a.ctx.callOffQuit('reopened');
    await until(() => a.rec.status === 'idle', 3000, 'the call to be saved');
    NOTICED['a call'](a);
    assert.ok(a.ctx.waitingCall);
    FakeCaptureClient.instances.at(-1).fileReady();
    await until(() => a.seen.begun.length, 2000, 'the call to be recorded');
    assert.deepEqual(a.seen.begun, ['call-detected']);
  });
}

for (const [what, notice] of Object.entries(NOTICED)) {
  test(`Restart for an update, ${what} noticed before or after it: nothing is held or recorded`, async (t) => {
    const a = app(t);
    await stuck(a);
    patchSettings(path.join(a.dataDir, 'settings.json'), { call_action: 'record' });
    if (what !== 'a call') notice(a); // a call is recorded at once here, and the restart waits for it
    a.ctx.restartForUpdate();
    notice(a);
    assert.equal(a.ctx.heldCall, null);
    await a.exited();
    await tick(200);
    assert.deepEqual([a.seen.begun, a.ctx.heldCall, a.ctx.waitingCall], [[], null, null]);
    assert.deepEqual(a.did(), ['install, reopen']);
  });
}
