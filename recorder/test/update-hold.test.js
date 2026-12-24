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
const Q = require('../lib/prompts');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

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
  return { d, client, file, kept, saves, wait, keep: (extra) => d.keep(client, 'cap-1', extra), close: () => client.fileReady(), state: () => d.job('cap-1')?.state };
}

const holds = (d) => [d.holdsUpdate('quit'), d.holdsUpdate('restart')];

test('a file being closed holds Quit and Restart for as long as closing it may take, and no longer', async (t) => {
  const s = sending(t);
  s.keep({ lengthSec: 4 * 3600 });
  const allowed = SEND.finishWaitMs + 4 * 3600 * 250;
  s.wait(allowed - LOOK);
  assert.deepEqual(holds(s.d), [true, true]);
  s.wait(LOOK);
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
  s.d.setJob('cap-1', { recordingId: 'live-cap-1-1', state: 'waiting' }, { quiet: true });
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
function app(t, { reuse, settings = {} } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-hold-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  patchSettings(settingsFile, settings);
  if (!reuse) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const seen = { did: [], shown: [], logs: [], gone: true };
  const log = (level, msg, extra) => seen.logs.push({ level, msg, ...(extra || {}) });
  const { sdk } = fakeSdk({ freshTokens: true });
  let now = 0;
  let check = null;
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient, log,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settingsFile), patchSettings: (p) => patchSettings(settingsFile, p),
    ui: { state: () => ctx.syncUpdateBusy(), pill() {}, flash() {}, caption() {} }, notify() {}, openExternal() {}, openReview() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }), platform: 'darwin', arch: 'arm64', windowRecording: false,
    quitWaiting: () => Boolean(ctx.quitWaits()), updateHoldChanged: () => ctx.syncUpdateBusy(), recordingChanged: (...a) => ctx.recordingChanged(...a),
    timing: { transcriptSettleMs: 5, finalLinesMs: 50, finalMinMs: 20, socketCloseMs: 50, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 100, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, captureStopWaitMs: 50, captureStopCapMs: 300 },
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
      if (await held()) return false;
      seen.did.push(reopen ? 'install, reopen' : 'install');
      return true;
    },
  };
  const questions = new Q.Questions();
  const ctx = vm.createContext({
    recorder: rec, updater, Q, questions, path, DATA: dataDir, NAME: 'Call.md', log, report(error) { throw error; }, track: noop, store: { writeJson: noop },
    auth: { pending: false, shutdown: async () => {} }, analytics: { shutdown: async () => {} }, getSettings: () => loadSettings(settingsFile),
    app: { relaunch: () => seen.did.push('reopen') }, notify: noop, setPill: (slot, card) => questions.set(slot, card), setWidgetVisible: noop,
    ask: async (kind, { card }) => questions.set(kind, card), stopAgentRuns: noop, removeRecorderJson: noop,
    exitNow: () => seen.did.push('exit'), captureEnded: async () => seen.gone, IS_WIN: false, captureLeft: async () => false, process: { env: {}, execPath: '/x/Call.md' },
    appWindow: { post: (m) => seen.shown.push(m.updates.busy) }, settingsOpen: () => false, queueMicrotask, performance,
    updateTimers: [], updateRestartTimer: null, updateBusyShown: false, updateRestart: false, CAPTURE_EXIT_MS: 1,
    heldCall: null, waitingCall: null, waitingStart: null,
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 1000 ? ms / 200 : ms), clearTimeout,
    setInterval(fn, ms) { return fn.name === 'checkQuit' ? check = fn : setInterval(fn, ms / 50); },
    clearInterval(id) { if (id === check) check = null; else clearInterval(id); },
  });
  const quit = main.slice(main.indexOf('const QUIT_WAIT_MS'), main.indexOf('function exitNow'));
  const blocks = ['beginQuit', 'dropHeldCall', 'dropWaitingCall', 'dropWaitingStart', 'updateHeld', 'updatesBusy', 'captureGone', 'updateOnQuit', 'updateView', 'publishUpdate', 'syncUpdateBusy', 'restartForUpdate', 'installerHeld']
    .map((name) => main.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))?.[0] || '');
  vm.runInContext([quit, ...blocks, 'function quitWaits() { return quitPending; }'].join('\n'), ctx);
  t.after(() => { clearInterval(ctx.updateRestartTimer); return rec.shutdown(); });
  return {
    rec, ctx, seen, updater, dataDir,
    did: () => seen.did.filter((what) => what !== 'exit'),
    exited: () => until(() => seen.did.includes('exit'), 5000, 'the app to exit'),
    quit: () => ctx.requestQuit({ fromMenu: true }),
    quitNow: () => ctx.answerQuitNow('quit-now', questions.get('quit-now').intent),
    later(ms) { now += ms; check?.(); },
  };
}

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
});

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

test('a recording that is ready while its files are held: Restart waits for the last lines, for no longer than they do', async () => {
  const rec = Object.create(Recorder.prototype);
  Object.assign(rec, { busyWith: () => [], delivery: { holdsUpdate: () => false }, t: { outcomeWaitMs: 150 }, d: {}, log() {}, owe() {}, closed: false });
  let held = true;
  const origin = { file: 'info.json', read: () => ({}) };
  const written = rec.whenFree('m', origin, 'event', () => { if (held) throw Object.assign(new Error('held'), { code: 'EBUSY' }); });
  assert.deepEqual([rec.holdsUpdate('quit'), rec.holdsUpdate('restart')], [[], ['saving']]);
  held = false;
  await written;
  assert.deepEqual(rec.holdsUpdate('restart'), []);
});

test('a last line that waits for its file is noted as owed until it is written, and stays noted when Quit ends the wait', async () => {
  for (const quit of [false, true]) {
    const rec = Object.create(Recorder.prototype);
    const owed = new Set();
    Object.assign(rec, { busyWith: () => [], delivery: { holdsUpdate: () => false }, d: {}, log() {}, closed: false });
    rec.owe = (id, what, origin, info, still = true) => { if (still) owed.add(what); else owed.delete(what); };
    let held = true;
    const origin = { file: 'info.json', read: () => ({}) };
    const written = rec.whenFree('m', origin, 'event', () => { if (held) throw Object.assign(new Error('held'), { code: 'EBUSY' }); });
    assert.deepEqual([[...owed], rec.holdsUpdate('restart')], [['event'], ['saving']], 'noted, and Restart waits');
    if (quit) rec.closed = true; else held = false;
    await written;
    assert.deepEqual([[...owed], rec.holdsUpdate('restart')], [quit ? ['event'] : [], []]);
  }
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
