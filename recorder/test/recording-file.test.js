'use strict';

/**
 * The recording as a file from this computer, in the recorder: a newer
 * capture program on macOS writes the call into one video file and sends it
 * to VideoDB after the call, and that video is the meeting's recording
 * (recorder.js "the recording as a file from this computer", lib/delivery.js).
 * info.json's export record is the contract the review page, share, clip and
 * the menu read. The fake capture from helpers.js stands for the capture
 * program. Cases from the team's case catalogue are named in brackets.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const store = require('../lib/store');
const P = require('../lib/paths');
const R = require('../lib/review');
const { loadSettings, patchSettings } = require('../lib/settings');
const { trayMenu, sendingLine, flatItems } = require('../lib/menus');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const MIN = 60_000;
const FAST = {
  transcriptSettleMs: 5,
  finalLinesMs: 150,
  finalMinMs: 20,
  socketCloseMs: 100,
  wsConnectMs: 200,
  reconnectMs: [10, 20, 40],
  reconnectEveryMs: 50,
  captureRestartMs: 10,
  captureCommandMs: 150,
  captureStopWaitMs: 50,
  captureStopCapMs: 300,
  recoveredFlashMs: 10,
  streamSettleMs: 40,
  streamPollMs: 10,
  streamWaitMs: 200,
  lateStreamPollMs: 10,
  lateStreamWaitMs: 400,
  exportFastMs: 10,
  exportSlowMs: 20,
  exportGiveUpMs: 60 * MIN,
  clipWaitMs: 300,
  clipPollMs: 10,
};
const SEND_FAST = { commandMs: 150, finishWaitMs: 400, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

/** A recorder whose capture program writes the recording into a file (local), unless local is false. reuse: the data folder of an earlier run. */
function setup({ local = true, dataDir: reuse, signedIn = true, deliveryTiming, keepCapture = false } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-file-'));
  const meetingsDir = useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  const { sdk, state } = fakeSdk({ freshTokens: true });
  const logs = [];
  const notes = [];
  const connects = [];
  const ui = { flashes: [] };
  const account = { signedIn };
  if (!keepCapture) FakeCaptureClient.reset();
  FakeCaptureClient.local = local;
  const rec = new Recorder({
    dataDir,
    sdk,
    CaptureClient: FakeCaptureClient,
    auth: { credential: async () => (account.signedIn ? 'key-123' : null), status: () => ({ signedIn: account.signedIn, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settingsFile),
    patchSettings: (p) => patchSettings(settingsFile, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state: () => {}, pill: () => {}, flash: (f) => ui.flashes.push(f), caption: () => {} },
    notify: (n) => notes.push(n),
    openExternal: () => {},
    openReview: () => {},
    askConnect: (moment, info) => connects.push([moment, info]),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform: 'darwin',
    arch: 'arm64',
    windowRecording: false,
    timing: FAST,
    deliveryTiming: { ...SEND_FAST, ...(deliveryTiming || {}) },
  });
  assert.equal(rec.paths.meetings, meetingsDir, 'tests never write to the real ~/Call.md');
  clearInterval(rec.ticker);
  return { rec, dataDir, settingsFile, state, logs, notes, connects, account, ui };
}

const infoOf = (dir) => store.readJson(path.join(dir, 'info.json'));
const eventsIn = (dir) => store.readJsonLines(path.join(dir, 'events.jsonl'));
const pageOf = (dir) => fs.readFileSync(path.join(dir, R.REVIEW_HTML), 'utf8');
const client = (n = FakeCaptureClient.instances.length) => FakeCaptureClient.instances[n - 1];
const relays = (c) => c.calls.filter((x) => x[0] === 'command' && x[1] === 'relayRecording').map((x) => x[2]);
const did = (c, what) => c.calls.some((x) => x[0] === what);

/** Records a short meeting and stops it. Resolves to the meeting and its capture process. */
async function recordAndStop(ctx, title = 'Pricing call') {
  ctx.rec.start({ title });
  await ctx.rec.startPromise;
  await tick(30);
  assert.equal(ctx.rec.status, 'recording');
  const m = ctx.rec.m;
  const c = client();
  await ctx.rec.stop('user');
  return { m, c };
}

test('a call recorded into a file: its process is kept after Stop, gets a fresh token, and the video VideoDB makes of the file is the recording [FILE-20]', async () => {
  const ctx = setup();
  ctx.rec.start({ title: 'Pricing call' });
  await ctx.rec.startPromise;
  await tick(30);
  const m = ctx.rec.m;
  const c = client();
  assert.equal(infoOf(m.dir).capture_local, true, 'written at the start, so a crash later still knows what to wait for');
  assert.equal(ctx.rec.snapshot().sending, null);
  const started = c.calls.find((x) => x[0] === 'start')[1];
  assert.deepEqual(started.channels.map((ch) => ch.type), ['audio', 'audio'], 'audio only is a recording too');

  await ctx.rec.stop('user');
  assert.equal(ctx.rec.status, 'idle');
  assert.ok(did(c, 'stop'));
  assert.ok(!did(c, 'shutdown') && !did(c, 'kill'), 'ending the process now would cut the file short');
  let info = infoOf(m.dir);
  assert.equal(info.status, 'processing');
  assert.deepEqual([info.export.status, info.export.stage, info.export.delivery.state], ['pending', 'delivering', 'finishing']);
  assert.deepEqual(ctx.rec.snapshot().sending, { state: 'finishing', percent: null, count: 1 });
  assert.ok(ctx.rec.busyWith().includes('delivery'), 'an update of Call.md waits for the file');
  assert.match(pageOf(m.dir), /Processing the recording/);
  assert.match(pageOf(m.dir), /This usually takes a few minutes/);

  // The capture program closes the file and asks for a token.
  const before = ctx.state.tokenCalls;
  const file = c.fileReady({ durationSeconds: 61 });
  await until(() => relays(c).length === 1, 1000, 'the token');
  assert.equal(ctx.state.tokenCalls, before + 1, 'a token made for this, not the one the recording started with');
  assert.equal(relays(c)[0].recordingId, file.recordingId);
  assert.notEqual(relays(c)[0].uploadToken, c.options.sessionToken);
  c.progress(42);
  await until(() => infoOf(m.dir).export.delivery.percent === 42);
  assert.deepEqual(ctx.rec.snapshot().sending, { state: 'sending', percent: 42, count: 1 });
  assert.equal(sendingLine({ sending: ctx.rec.snapshot().sending }), 'Processing the last recording: 42%');
  assert.match(pageOf(m.dir), /Processing: 42%/);
  assert.match(pageOf(m.dir), /Keep Call\.md open until it&#39;s ready/);
  const share = await ctx.rec.share({ meeting: m.id });
  assert.equal(share.ok, false);
  assert.match(share.message, /still processing/);

  // Looks at the meeting meanwhile never try to mix it: VideoDB kept no audio of the call.
  await tick(80);
  assert.equal(ctx.state.exportCalls.length, 0);
  assert.equal(ctx.state.renders.length, 0);

  c.delivered({ videoId: 'm-file-1', streamUrl: 'https://stream.example/file-1.m3u8', playerUrl: 'https://console.videodb.io/player?url=file-1' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  info = infoOf(m.dir);
  assert.deepEqual(info.export, { status: 'ready', source: 'file', video_id: 'm-file-1', stream_url: 'https://stream.example/file-1.m3u8', player_url: 'https://console.videodb.io/player?url=file-1', length_sec: 61 });
  assert.equal(info.status, 'complete');
  assert.deepEqual(eventsIn(m.dir).filter((e) => e.t === 'exported').map((e) => [e.video_id, e.source, e.player_url]), [['m-file-1', 'file', 'https://console.videodb.io/player?url=file-1']]);
  assert.match(fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8'), /\*\*Recording:\*\* \[Watch the recording\]\(https:\/\/console\.videodb\.io\/player\?url=file-1\)/);
  const page = pageOf(m.dir);
  assert.match(page, /Listen to the recording/);
  assert.match(page, /ChatGPT/, 'a video in the account from the start: Ask ChatGPT needs no second step');
  assert.match(page, /All your recordings in Claude and ChatGPT/);
  assert.equal(ctx.rec.snapshot().sending, null);
  assert.ok(!ctx.rec.busyWith().includes('delivery'));
  await until(() => did(c, 'shutdown'), 1000, 'the kept process to end');
  assert.equal(ctx.state.uploads.length, 0, 'nothing is saved as a video a second time');
  // One toast at Stop, and "… is ready" with Watch for this call.
  const said = ctx.ui.flashes.filter((f) => f && f.text);
  assert.ok(said.some((f) => f.text === 'Processing your recording.'));
  const ready = said.find((f) => f.text === 'Pricing call is ready');
  assert.deepEqual([ready.actions.map((x) => [x.id, x.label]), ready.meeting], [[['open-review', 'Watch']], m.id]);
  // The video carries the meeting's name and its words are indexed, once.
  await until(() => infoOf(m.dir).label, 1000, 'the label');
  assert.deepEqual(ctx.state.videoUpdates, [{ name: 'Pricing call' }]);
  assert.deepEqual(ctx.state.indexed, ['auto']);
  assert.deepEqual([infoOf(m.dir).label.video_id, infoOf(m.dir).label.named, infoOf(m.dir).label.indexed], ['m-file-1', true, true]);
  await ctx.rec.labelVideo(m.id, 'm-file-1');
  assert.equal(ctx.state.videoUpdates.length, 1, 'not named twice');
  // VideoDB's own export check reports the same video a moment later: nothing changes, nothing is asked again.
  const firstRecord = infoOf(m.dir).export;
  ctx.rec.recordingReady(m.id, { status: 'ready', video_id: 'm-file-1', stream_url: 'https://stream.example/file-1.m3u8', player_url: 'https://console.videodb.io/player?url=file-1', length_sec: 61 });
  assert.deepEqual(infoOf(m.dir).export, firstRecord, 'the first record stays, with its source');
  assert.equal(eventsIn(m.dir).filter((e) => e.t === 'exported').length, 1);
  await tick(30);
  assert.deepEqual(ctx.state.indexed, ['auto'], 'indexed once');
  assert.ok((await ctx.rec.share({ meeting: m.id })).ok);
  // No token in the log.
  assert.ok(!JSON.stringify(ctx.logs).includes(relays(c)[0].uploadToken));
  await ctx.rec.shutdown();
});

test('each time a recording lands in the account as a video, the recorder tells the app, which asks about Claude and ChatGPT once [CONN-03]', async () => {
  const ctx = setup();
  const first = await recordAndStop(ctx);
  assert.deepEqual(ctx.connects, [], 'nothing to work with yet');
  first.c.fileReady();
  await until(() => relays(first.c).length === 1);
  first.c.delivered({ videoId: 'm-1' });
  await until(() => infoOf(first.m.dir).export.status === 'ready');
  assert.deepEqual(ctx.connects, [['recording', { meetingId: first.m.id }]]);
  assert.deepEqual(ctx.notes.map((n) => n.body), ['Recording ready to play: Pricing call'], 'the app words the Claude and ChatGPT question and its notification (main.js askConnect); the recorder only says it is ready, once');

  // A recording that could not be delivered is nothing to ask about.
  await until(() => did(first.c, 'shutdown'));
  const failed = await recordAndStop(ctx, 'Lost call');
  failed.c.fileFailed();
  await until(() => infoOf(failed.m.dir).export.status === 'failed');
  assert.equal(ctx.connects.length, 1);
  await ctx.rec.shutdown();

  // A recorder without the app around it (the tests, an older app) simply says nothing.
  const bare = setup();
  bare.rec.d.askConnect = undefined;
  const b = await recordAndStop(bare);
  b.c.fileReady();
  await until(() => relays(b.c).length === 1);
  b.c.delivered({ videoId: 'm-2' });
  await until(() => infoOf(b.m.dir).export.status === 'ready');
  await bare.rec.shutdown();
});

test('the next recording waits while the file is being closed, then starts: the kept process makes way and the new one goes on sending [FILE-21]', async () => {
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  assert.deepEqual(ctx.rec.start({ title: 'Too soon' }), { ok: false, status: 'stopping', message: 'The last recording is still being saved. Try again in a few seconds.' });
  assert.equal(FakeCaptureClient.instances.length, 1);

  c.fileReady({ durationSeconds: 300 });
  await until(() => relays(c).length === 1);
  c.progress(10);
  // A new call before the upload is done.
  assert.deepEqual(ctx.rec.start({ title: 'Next call' }), { ok: true, status: 'starting' });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  const next = client();
  assert.notEqual(next, c);
  assert.ok(did(c, 'shutdown'), 'only one capture process may run');
  assert.equal(infoOf(m.dir).export.status, 'pending', 'the first recording is still expected');

  // The new process asks for a token for the file that waits, and never gets one for the call it records.
  await until(() => relays(next).length === 1, 1000, 'the token from the new process');
  assert.equal(relays(next)[0].recordingId, FakeCaptureClient.files[0].recordingId);
  assert.equal(FakeCaptureClient.files[1].sessionId, 'cap-2');
  next.binaryManager.emit('recording-token-needed', { recordingId: FakeCaptureClient.files[1].recordingId, sessionId: 'cap-2' });
  await tick(40);
  assert.equal(relays(next).length, 1);
  next.delivered({ sessionId: 'cap-1', videoId: 'm-first' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the first recording, delivered during the second call');
  assert.ok(!did(next, 'shutdown'), 'the process that records is never ended for it');
  await ctx.rec.shutdown();
});

test('Call.md was closed before the file was delivered: the next launch starts a capture process only to send it [FILE-22]', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady({ durationSeconds: 1800 });
  await until(() => relays(c).length === 1);
  await first.rec.shutdown();
  assert.ok(did(c, 'shutdown'));
  assert.equal(infoOf(m.dir).export.status, 'pending', 'nothing is given up at quit');

  // The next launch. The capture program still has the file.
  FakeCaptureClient.files[0].stage = 'uploading';
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && relays(client()).length === 1, 2000, 'the sender and its token');
  const sender = client();
  assert.ok(did(sender, 'init'));
  assert.ok(!did(sender, 'permission') && !did(sender, 'start'), 'it asks for no permission and records nothing');
  assert.equal(again.rec.snapshot().sending.count, 1);
  assert.equal(again.state.exportCalls.length, 0, 'and nothing is mixed');
  sender.delivered({ sessionId: 'cap-1', videoId: 'm-late', playerUrl: null, streamUrl: 'https://stream.example/late.m3u8' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  const exp = infoOf(m.dir).export;
  assert.deepEqual([exp.source, exp.video_id, exp.length_sec], ['file', 'm-late', 1800]);
  assert.equal(exp.player_url, 'https://console.videodb.io/player?url=https%3A%2F%2Fstream.example%2Flate.m3u8', 'a result without a player link gets one from its stream');
  await until(() => did(sender, 'shutdown'), 1000, 'the sender to end');
  await again.rec.shutdown();
});

test('at the next launch VideoDB cannot be asked about the meeting: the file is expected all the same, and sent as soon as a token can be had [FILE-31]', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady({ durationSeconds: 240 });
  await until(() => relays(c).length === 1);
  await first.rec.shutdown();
  FakeCaptureClient.files[0].stage = 'awaiting_token';

  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  const down = () => Object.assign(new Error('VideoDB Error: Request failed'), { cause: 'getaddrinfo ENOTFOUND api.videodb.io' });
  again.state.fail.getCaptureSession = Array.from({ length: 200 }, down);
  again.state.fail.clientToken = Array.from({ length: 6 }, down); // longer than a capture process that will not start is tried for
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && relays(client()).length === 1, 3000, 'the sender, once a token can be had');
  assert.equal(infoOf(m.dir).export.status, 'pending');
  client().delivered({ sessionId: 'cap-1', videoId: 'm-offline' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  await again.rec.shutdown();
});

test('signed out at the next launch: no capture process is started, and the file goes out after signing in [FILE-23]', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady();
  await until(() => relays(c).length === 1);
  await first.rec.shutdown();
  FakeCaptureClient.files[0].stage = 'awaiting_token';

  const again = setup({ dataDir: first.dataDir, keepCapture: true, signedIn: false });
  again.rec.resumeExportPolls();
  await tick(150);
  assert.equal(FakeCaptureClient.instances.length, 1, 'nothing can be sent without an account');
  assert.equal(infoOf(m.dir).export.status, 'pending');
  again.account.signedIn = true;
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && relays(client()).length === 1, 2000, 'the sender after signing in');
  await again.rec.shutdown();
});

test('Call.md itself closed mid-call: the meeting is recovered, waits for its file instead of a mix, and says the recording stopped early [FILE-24]', async () => {
  const first = setup();
  first.rec.start({ title: 'Cut short' });
  await first.rec.startPromise;
  await tick(30);
  const m = first.rec.m;
  assert.equal(infoOf(m.dir).status, 'recording');
  // Call.md dies here: no stop, no shutdown. The capture program closes what it has when it next starts.

  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  assert.deepEqual(again.rec.resumeExportPolls(), [m.id]);
  let info = infoOf(m.dir);
  assert.deepEqual([info.status, info.export.status, info.export.stage], ['processing', 'pending', 'delivering']);
  await until(() => FakeCaptureClient.instances.length === 2 && relays(client()).length === 1, 2000, 'the sender and its token');
  assert.equal(again.state.exportCalls.length, 0, 'never mixed: VideoDB kept no audio of this call');
  client().delivered({ sessionId: 'cap-1', videoId: 'm-saved' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  info = infoOf(m.dir);
  assert.equal(info.export.partial, 'salvaged');
  assert.match(pageOf(m.dir), /It stopped early, so the end of the call may be missing\./);
  await again.rec.shutdown();
});

test('a file that cannot be closed or delivered: the meeting says so plainly, keeps its notes, and is not tried as a mix later [FILE-25]', async () => {
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  c.fileFailed();
  await until(() => infoOf(m.dir).export.status === 'failed', 1000, 'the failure');
  let info = infoOf(m.dir);
  assert.deepEqual([info.export.reason, info.export.source, info.status], ['file_failed', 'file', 'complete']);
  assert.deepEqual(eventsIn(m.dir).filter((e) => e.t === 'export_failed').map((e) => e.reason), ['file_failed']);
  assert.match(pageOf(m.dir), /The recording could not be processed\. The transcript and the notes are saved\./);
  const share = await ctx.rec.share({ meeting: m.id });
  assert.match(share.message, /could not be processed/);
  await until(() => did(c, 'shutdown'), 1000, 'the kept process to end');
  await ctx.rec.shutdown();

  // The next launch leaves it as it is.
  const again = setup({ dataDir: ctx.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  await tick(120);
  assert.equal(infoOf(m.dir).export.status, 'failed');
  assert.equal(again.state.exportCalls.length, 0);
  await again.rec.shutdown();

  // A delivery VideoDB refuses for good, after the file was fine.
  const other = setup();
  const b = await recordAndStop(other);
  b.c.fileReady();
  await until(() => relays(b.c).length === 1);
  b.c.relayFailed({ retrying: true, retryable: true });
  await until(() => infoOf(b.m.dir).export.delivery.state === 'retrying');
  assert.match(pageOf(b.m.dir), /Call\.md carries on by itself once VideoDB can be reached/);
  assert.equal(sendingLine({ sending: other.rec.snapshot().sending }), 'Waiting for a connection to process the last recording');
  b.c.relayFailed({ retrying: false, retryable: false });
  await until(() => infoOf(b.m.dir).export.status === 'failed');
  assert.equal(infoOf(b.m.dir).export.reason, 'delivery_failed');
  // It got through later after all (the capture program keeps the file): the recording is there.
  b.c.delivered({ videoId: 'm-after-all' });
  await until(() => infoOf(b.m.dir).export.status === 'ready', 1000, 'the late recording');
  assert.equal(infoOf(b.m.dir).export.video_id, 'm-after-all');
  await other.rec.shutdown();
});

test('a capture program that writes no file records as before: its process ends at Stop and Call.md mixes the recording [FILE-26]', async () => {
  const ctx = setup({ local: false });
  const { m, c } = await recordAndStop(ctx);
  assert.ok(c.calls.some((x) => x[0] === 'command' && x[1] === 'listLocalRecordings'), 'asked once, and it does not know the command');
  assert.equal(infoOf(m.dir).capture_local, undefined);
  assert.ok(did(c, 'shutdown'));
  assert.deepEqual(infoOf(m.dir).export.stage === 'delivering', false);
  assert.equal(ctx.rec.snapshot().sending, null);
  await until(() => ctx.state.exportCalls.length >= 2, 1000, 'the mix asking for both streams');
  await ctx.rec.shutdown();
});

test('quitting right after Stop: the file gets a moment to close, the process ends, and the meeting still waits for its recording [FILE-27]', async () => {
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  setTimeout(() => c.fileReady(), 60);
  await ctx.rec.shutdown();
  assert.ok(did(c, 'shutdown'));
  assert.ok(!did(c, 'kill'), 'it was not cut off while closing the file');
  assert.equal(FakeCaptureClient.files[0].stage !== 'finalizing', true);
  assert.deepEqual([infoOf(m.dir).export.status, infoOf(m.dir).export.stage], ['pending', 'delivering']);
});

test('the file arrives while the meeting is still being saved: it is taken in right after, never lost or overwritten [FILE-28]', async () => {
  const ctx = setup();
  ctx.rec.start({ title: 'Fast one' });
  await ctx.rec.startPromise;
  await tick(30);
  const m = ctx.rec.m;
  const c = client();
  const stopping = ctx.rec.stop('user');
  // Everything happens while the transcript is still being finished.
  await until(() => did(c, 'stop'), 500, 'the capture to stop');
  await until(() => ctx.rec.delivery.job('cap-1'), 500, 'the process to be kept');
  c.fileReady({ durationSeconds: 30 });
  await until(() => relays(c).length === 1, 500, 'the token');
  c.delivered({ videoId: 'm-fast' });
  await stopping;
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  assert.deepEqual([infoOf(m.dir).export.video_id, infoOf(m.dir).export.source, infoOf(m.dir).status], ['m-fast', 'file', 'complete']);
  assert.equal(eventsIn(m.dir).filter((e) => e.t === 'exported').length, 1);
  await ctx.rec.shutdown();
});

test('the capture started again during the call: two files for one meeting, and the longer one is sent [FILE-29]', async () => {
  const ctx = setup();
  ctx.rec.start({ title: 'Bumpy call' });
  await ctx.rec.startPromise;
  await tick(30);
  const m = ctx.rec.m;
  const firstProcess = client();
  firstProcess.crash(3);
  await until(() => FakeCaptureClient.instances.length === 2 && did(client(), 'start'), 2000, 'the capture to start again');
  await tick(60);
  const second = client();
  assert.equal(FakeCaptureClient.files.length, 2);
  assert.equal(relays(second).length, 0, 'nothing is sent for the call that is still recording');
  FakeCaptureClient.files[0].durationSeconds = 1200;
  await ctx.rec.stop('user');
  second.fileReady({ durationSeconds: 200 });
  await until(() => relays(second).length === 1, 1000, 'one token');
  assert.equal(relays(second)[0].recordingId, FakeCaptureClient.files[0].recordingId);
  second.delivered({ sessionId: 'cap-1', videoId: 'm-long' });
  // delivered() marks the newest file; the one that was sent is the first.
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  assert.equal(infoOf(m.dir).export.video_id, 'm-long');
  await ctx.rec.shutdown();
});

test('another VideoDB recorder is running: a start and the window picker say which apps to quit, and waiting files are not hammered [FILE-32]', async () => {
  const BUSY = 'Another VideoDB recorder is already using the microphone. Quit Record.md, Pair Programmer or any other VideoDB recorder, then try again.';
  const ctx = setup();
  FakeCaptureClient.busy = true;
  ctx.rec.start({ title: 'Blocked' });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.snapshot().last_error, BUSY, 'not "the audio capture stopped", which is only what the failed command said');
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0, 'no meeting folder is left behind');
  assert.ok(ctx.logs.some((l) => l.msg === 'capture client error' && l.code === 'INSTANCE_ALREADY_RUNNING'));
  await ctx.rec.shutdown();

  // The screen icon before a call, with recording a window on.
  const win = setup();
  win.rec.d.windowRecording = true;
  FakeCaptureClient.busy = true;
  assert.deepEqual(await win.rec.screenClick(), { ok: false, note: BUSY }, 'said on the controls');
  await win.rec.shutdown();

  // A file that waits from an earlier run: the sender cannot start, is tried a few times, and then left for later.
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady();
  await until(() => relays(c).length === 1);
  await first.rec.shutdown();
  FakeCaptureClient.files[0].stage = 'awaiting_token';
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  FakeCaptureClient.busy = true;
  const before = FakeCaptureClient.instances.length;
  again.rec.resumeExportPolls();
  await tick(400);
  const tries = FakeCaptureClient.instances.length - before;
  assert.ok(tries >= 1 && tries <= 4, `${tries} tries`);
  assert.equal(infoOf(m.dir).export.status, 'pending', 'the file is not given up');
  // The other recorder quits: the next recording starts, and its process sends the file that waited.
  FakeCaptureClient.busy = false;
  again.state.sessionCount = 1; // VideoDB gives the new call a capture session of its own, as it always does
  again.rec.start({ title: 'After Record.md' });
  await again.rec.startPromise;
  assert.equal(again.rec.status, 'recording');
  await until(() => relays(client()).length === 1, 1000, 'the token from the recording process');
  await again.rec.shutdown();
});

test('the menu says what is on its way, and offers VideoDB in Claude and in ChatGPT [CONN-01]', () => {
  const base = { status: 'idle', signedIn: true, widgetVisible: true, captions: true, keys: {}, muted: { me: false, them: false } };
  assert.equal(sendingLine(base), null);
  assert.equal(sendingLine({ sending: { state: 'finishing', percent: null, count: 1 } }), 'Processing the last recording');
  assert.equal(sendingLine({ sending: { state: 'waiting', percent: null, count: 1 } }), 'Processing the last recording');
  assert.equal(sendingLine({ sending: { state: 'sending', percent: null, count: 1 } }), 'Processing the last recording');
  assert.equal(sendingLine({ sending: { state: 'sending', percent: 100, count: 1 } }), 'Processing the last recording');
  assert.equal(sendingLine({ sending: { state: 'sending', percent: 7.6, count: 2 } }), 'Processing 2 recordings: 8%');
  const labels = (s) => trayMenu(s).filter((i) => i.label).map((i) => i.label);
  assert.deepEqual(labels({ ...base, sending: { state: 'sending', percent: 40, count: 1 } }).slice(0, 2), ['Call.md · Ready to record', 'Processing the last recording: 40%']);
  const items = flatItems(trayMenu(base)).filter((i) => /^connect-/.test(i.action || ''));
  assert.deepEqual(items.map((i) => [i.label, i.enabled]), [['Connect Claude…', undefined], ['Connect ChatGPT…', undefined]], 'never greyed out');
  assert.ok(!labels({ ...base, testServers: true }).some((l) => /test/i.test(l)), 'no test build tag');
});
