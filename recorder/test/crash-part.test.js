'use strict';

/**
 * The recorder ends during a call and runs again: two files, and one of them is sent. The call's log says which file
 * ran when, so one in which nothing was recorded is not sent in place of one with sound.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const MIX = require('../lib/mix');
const R = require('../lib/review');
const store = require('../lib/store');
const { loadSettings, patchSettings } = require('../lib/settings');
const { atLaunch, beganEarlier, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const TIMING = {
  transcriptSettleMs: 5, finalLinesMs: 50, finalMinMs: 20, socketCloseMs: 50, wsConnectMs: 200, reconnectMs: [10, 20, 40], reconnectEveryMs: 50,
  captureRestartMs: 10, captureCommandMs: 500, captureStopWaitMs: 50, captureStopCapMs: 300, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200,
  lateStreamPollMs: 10, lateStreamWaitMs: 400, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, exportGiveUpMs: 3_600_000,
};
const SEND = { commandMs: 500, finishWaitMs: 5000, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20, logWaitMs: 60_000 };

function setup(t, { dataDir: reuse, sending = {} } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-crash-part-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settings = path.join(dataDir, 'settings.json');
  const { sdk } = fakeSdk({ freshTokens: true });
  if (!reuse) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  FakeCaptureClient.rooms = path.join(dataDir, 'rooms');
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settings), patchSettings: (p) => patchSettings(settings, p),
    log() {}, ui: { state() {}, pill() {}, flash() {}, caption() {} }, notify() {}, openExternal() {}, openReview() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform: 'darwin', arch: 'arm64', windowRecording: true, recordingsRoot: path.join(dataDir, 'rooms'),
    timing: TIMING, deliveryTiming: { ...SEND, ...sending },
  });
  clearInterval(rec.ticker);
  atLaunch(rec);
  t.after(() => rec.shutdown());
  return { rec, dataDir };
}

const client = () => FakeCaptureClient.instances.at(-1);
const files = () => FakeCaptureClient.files;
const sent = () => [...new Set(FakeCaptureClient.instances.flatMap((c) => c.calls.filter((x) => x[1] === 'relayRecording').map((x) => x[2].recordingId)))];
const infoOf = (dir) => store.readJson(path.join(dir, 'info.json'));
const eventsOf = (dir) => store.readJsonLines(path.join(dir, 'events.jsonl'));
/** Moves everything the call logged so far back in time, so that a run lasts seconds without waiting for them. */
function longAgo(m, ms) {
  const file = path.join(m.dir, 'events.jsonl');
  fs.writeFileSync(file, eventsOf(m.dir).map((e) => `${JSON.stringify({ ...e, ts: e.ts - ms })}\n`).join(''));
  beganEarlier(m, ms);
}

/** A call that records, stops recording as `quiet` says, and loses its recorder. Both runs last long enough to count. */
async function crashed(ctx, quiet) {
  ctx.rec.start({ title: 'Pricing call' });
  await ctx.rec.startPromise;
  const m = ctx.rec.m;
  await tick(20);
  longAgo(m, 10_000);
  await quiet(ctx.rec);
  client().crash();
  await until(() => FakeCaptureClient.instances.length === 2 && !m.captureDown, 3000, 'the restart');
  await tick(20);
  longAgo(m, 10_000);
  await ctx.rec.stop('user');
  assert.equal(files().length, 2);
  return m;
}
const QUIET = {
  'both sides are muted': async (rec) => { await rec.setMuted('me', true); await rec.setMuted('them', true); },
  'the call is paused': (rec) => rec.pause(),
};
/** The first file lasts 10 s, the second one 22 s. */
function close() {
  Object.assign(files()[0], { stage: 'awaiting_token', durationSeconds: 10, partial: true, partialReason: 'interrupted' });
  client().fileReady({ durationSeconds: 22 });
}
async function delivered(m, file) {
  const f = files()[file];
  Object.assign(f, { stage: 'complete', result: { videoId: 'm-1', playerUrl: 'https://player.videodb.io/watch?v=m-1', streamUrl: null } });
  client().binaryManager.emit('processing-complete', { recordingId: f.recordingId, sessionId: f.sessionId, result: f.result });
  await until(() => infoOf(m.dir).export.status === 'ready', 3000, 'the recording');
}
const page = (m) => R.buildReview({ info: infoOf(m.dir), events: eventsOf(m.dir) }, { claudeApp: false }).recording;

test("the call's log names the file of each run", async (t) => {
  const m = await crashed(setup(t), async () => {});
  const named = eventsOf(m.dir).filter((e) => [MIX.CAPTURE_DOWN_NOTICE, MIX.CAPTURE_UP_NOTICE].includes(e.message)).map((e) => e.recording);
  assert.deepEqual(named, files().map((f) => f.recordingId));
});

for (const [what, quiet] of Object.entries(QUIET)) {
  test(`${what} when the recorder ends, until Stop: the shorter file, with the sound, is the recording, and the page says nothing`, async (t) => {
    const ctx = setup(t);
    const m = await crashed(ctx, quiet);
    close();
    await until(() => sent().length === 1, 3000, 'the token');
    await tick(100);
    assert.deepEqual(sent(), [files()[0].recordingId]);
    await delivered(m, 0);
    assert.equal(infoOf(m.dir).export.recording_id, files()[0].recordingId);
    assert.equal(page(m).partMissing, undefined);
  });

  test(`the same, ${what}, after another launch`, async (t) => {
    const first = setup(t);
    const m = await crashed(first, quiet);
    const ctx = await relaunch(t, first);
    ctx.rec.resumeExportPolls();
    await until(() => sent().length === 1, 3000, 'the token');
    await tick(100);
    assert.deepEqual(sent(), [files()[0].recordingId]);
    await delivered(m, 0);
  });
}

test('both files have sound: the longest is the recording, and the page says that a part is missing', async (t) => {
  const m = await crashed(setup(t), async () => {});
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[1].recordingId]);
  await delivered(m, 1);
  assert.deepEqual([page(m).partial, page(m).partMissing], [true, true]);
});

test('only one side muted after the recorder ran again: the longest goes', async (t) => {
  await crashed(setup(t), (rec) => rec.setMuted('me', true));
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[1].recordingId]);
});

/** Something holds the call's log: it can't be read until the returned function is called. */
function hold(m) {
  const file = path.join(m.dir, 'events.jsonl');
  fs.renameSync(file, `${file}.away`);
  fs.mkdirSync(file);
  return () => {
    fs.rmdirSync(file);
    fs.renameSync(`${file}.away`, file);
  };
}
const MUTED = QUIET['both sides are muted'];
/** Another launch, with both files closed. */
async function relaunch(t, first, how) {
  await first.rec.shutdown();
  for (const [i, sec] of [[0, 10], [1, 22]]) Object.assign(files()[i], { stage: 'awaiting_token', durationSeconds: sec });
  return setup(t, { dataDir: first.dataDir, ...how });
}

for (const again of [false, true]) {
  test(`the call's log is held for a moment${again ? ', after another launch' : ''}: nothing is sent until it says which file has sound`, async (t) => {
    let ctx = setup(t);
    const m = await crashed(ctx, MUTED);
    if (again) ctx = await relaunch(t, ctx);
    const free = hold(m);
    if (again) ctx.rec.resumeExportPolls();
    else close();
    await until(() => ctx.rec.delivery.unread.size === 1, 3000, 'the look at the log');
    await tick(100);
    assert.deepEqual([ctx.rec.fileSound(m.captureSessionId), sent()], [undefined, []]);
    assert.equal(ctx.rec.delivery.startHeld(), false, 'both files are closed: a recording can start');
    free();
    await until(() => sent().length === 1, 3000, 'the token');
    await tick(100);
    assert.deepEqual(sent(), [files()[0].recordingId]);
  });

  test(`the call's log stays unreadable${again ? ', after another launch' : ''}: the longest goes, and stays the one`, async (t) => {
    let ctx = setup(t, { sending: { logWaitMs: 150 } });
    const m = await crashed(ctx, MUTED);
    if (again) ctx = await relaunch(t, ctx, { sending: { logWaitMs: 150 } });
    const free = hold(m);
    if (again) ctx.rec.resumeExportPolls();
    else close();
    await until(() => sent().length === 1, 3000, 'the token');
    free();
    assert.equal(ctx.rec.fileSound(m.captureSessionId).get(files()[1].recordingId), false);
    await tick(150);
    assert.deepEqual(sent(), [files()[1].recordingId], 'the choice does not change once the log can be read');
  });
}

test('the file that got a token stays the one after another launch, whatever the log says by then', async (t) => {
  const first = setup(t, { sending: { logWaitMs: 0 } });
  const m = await crashed(first, MUTED);
  const free = hold(m);
  close();
  await until(() => sent().length === 1 && first.rec.readTokensHanded(m.captureSessionId, files()[1].recordingId) > 0, 3000, 'the token');
  free();
  const ctx = await relaunch(t, first);
  assert.equal(ctx.rec.fileSound(m.captureSessionId).get(files()[1].recordingId), false);
  const before = FakeCaptureClient.instances.length;
  ctx.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.slice(before).some((c) => c.calls.some((x) => x[1] === 'relayRecording')), 3000, 'the token after the launch');
  await tick(100);
  assert.deepEqual(sent(), [files()[1].recordingId]);
});

for (const [what, event] of [['a window', { t: 'window', state: 'on' }], ['another window', { t: 'window_switched', app: 'Notes' }]]) {
  test(`both sides muted after the recorder ran again, and ${what} recorded: the longest goes, and the page says that a part is missing`, async (t) => {
    const ctx = setup(t);
    const m = await crashed(ctx, MUTED);
    const up = eventsOf(m.dir).find((e) => e.message === MIX.CAPTURE_UP_NOTICE).ts;
    store.appendJsonLine(path.join(m.dir, 'events.jsonl'), { ...event, ts: up + 1000 });
    assert.equal(ctx.rec.fileSound(m.captureSessionId).get(files()[1].recordingId), null);
    close();
    await until(() => sent().length === 1, 3000, 'the token');
    assert.deepEqual(sent(), [files()[1].recordingId]);
    await delivered(m, 1);
    assert.equal(page(m).partMissing, true);
  });
}

test('a window recorded, and the call paused for as long as the longest file ran: the shorter one goes', async (t) => {
  const ctx = setup(t);
  const m = await crashed(ctx, QUIET['the call is paused']);
  store.appendJsonLine(path.join(m.dir, 'events.jsonl'), { t: 'window', state: 'reattached', ts: eventsOf(m.dir).find((e) => e.message === MIX.CAPTURE_UP_NOTICE).ts + 1000 });
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[0].recordingId]);
});

test('Call.md was closed during the call: its log may lack an unmute, so the longest goes', async (t) => {
  const ctx = setup(t);
  const m = await crashed(ctx, MUTED);
  const file = path.join(m.dir, 'events.jsonl');
  fs.writeFileSync(file, eventsOf(m.dir).map((e) => `${JSON.stringify(e.t === 'ended' ? { ...e, reason: 'interrupted' } : e)}\n`).join(''));
  assert.equal(ctx.rec.fileSound(m.captureSessionId), null);
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[1].recordingId]);
});

test('"ended" came from outside the log after a drive that failed: a window can be missing there, so the longest goes', async (t) => {
  const ctx = setup(t);
  const m = await crashed(ctx, MUTED);
  const file = path.join(m.dir, 'events.jsonl');
  fs.writeFileSync(file, eventsOf(m.dir).map((e) => `${JSON.stringify(e.t === 'ended' ? { ...e, kept: true } : e)}\n`).join(''));
  assert.equal(ctx.rec.fileSound(m.captureSessionId), null);
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[1].recordingId]);
});

test("the new file's name isn't known yet when the recorder runs again: the mutes are applied at once, and the longest goes", async (t) => {
  const { emit } = FakeCaptureClient.prototype;
  t.mock.method(FakeCaptureClient.prototype, 'emit', function (name, ...args) {
    if (name === 'recording-started' && FakeCaptureClient.instances.length > 1) return false;
    return emit.call(this, name, ...args);
  });
  const ctx = setup(t);
  const m = await crashed(ctx, MUTED);
  const notices = eventsOf(m.dir).filter((e) => [MIX.CAPTURE_DOWN_NOTICE, MIX.CAPTURE_UP_NOTICE].includes(e.message));
  assert.deepEqual(notices.map((e) => e.recording), [files()[0].recordingId, undefined], 'never the name of the file before');
  assert.ok(client().calls.some((c) => c[0] === 'pause' && c[1].length), 'muted in the new process too');
  assert.equal(ctx.rec.fileSound(m.captureSessionId).has(files()[1].recordingId), false);
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[1].recordingId]);
});
