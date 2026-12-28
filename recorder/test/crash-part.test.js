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
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const TIMING = {
  transcriptSettleMs: 5, finalLinesMs: 50, finalMinMs: 20, socketCloseMs: 50, wsConnectMs: 200, reconnectMs: [10, 20, 40], reconnectEveryMs: 50,
  captureRestartMs: 10, captureCommandMs: 500, captureStopWaitMs: 50, captureStopCapMs: 300, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200,
  lateStreamPollMs: 10, lateStreamWaitMs: 400, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, exportGiveUpMs: 3_600_000,
};
const SEND = { commandMs: 500, finishWaitMs: 5000, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

function setup(t, { dataDir: reuse } = {}) {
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
    timing: TIMING, deliveryTiming: SEND,
  });
  clearInterval(rec.ticker);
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
  m.startedAt -= ms;
  m.info.started_at = new Date(m.startedAt).toISOString();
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
    await first.rec.shutdown();
    Object.assign(files()[0], { stage: 'awaiting_token', durationSeconds: 10 });
    Object.assign(files()[1], { stage: 'awaiting_token', durationSeconds: 22 });
    const ctx = setup(t, { dataDir: first.dataDir });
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

test("the call's log can't be read: the longest goes", async (t) => {
  const ctx = setup(t);
  const m = await crashed(ctx, QUIET['both sides are muted']);
  assert.equal(ctx.rec.fileSound(m.captureSessionId).get(files()[1].recordingId), false);
  const file = path.join(m.dir, 'events.jsonl');
  fs.renameSync(file, `${file}.away`);
  fs.mkdirSync(file);
  assert.equal(ctx.rec.fileSound(m.captureSessionId), null);
  close();
  await until(() => sent().length === 1, 3000, 'the token');
  assert.deepEqual(sent(), [files()[1].recordingId]);
  fs.rmdirSync(file);
  fs.renameSync(`${file}.away`, file);
});
