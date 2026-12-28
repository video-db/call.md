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

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { createHash } = require('node:crypto');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const store = require('../lib/store');
const Gate = require('../lib/meeting-guard');
const P = require('../lib/paths');
const R = require('../lib/review');
const renderFixture = require('./review-fixture');
const { loadSettings, patchSettings } = require('../lib/settings');
const { trayMenu, sendingLine, flatItems } = require('../lib/menus');
const { atLaunch, recorderDied, holdLog, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const MIN = 60_000;
const SLOW_MS = 10_000; // for a step that must come, however busy the computer is
const FAST = {
  transcriptSettleMs: 5, storedTriesMs: [1, 5, 5, 5],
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
  pageDebounceMs: 15,
  exportFastMs: 10,
  exportSlowMs: 20,
  exportGiveUpMs: 60 * MIN,
  clipWaitMs: 300,
  clipPollMs: 10,
};
const SEND_FAST = { commandMs: 150, finishWaitMs: 400, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

/** A recorder whose capture program writes the recording into a file (local), unless local is false. reuse: the data folder of an earlier run. */
function setup({ local = true, dataDir: reuse, signedIn = true, deliveryTiming, keepCapture = false, timing, recordingsRoot } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-file-'));
  const meetingsDir = useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  const { sdk, state } = fakeSdk({ freshTokens: true });
  const logs = [];
  const notes = [];
  const ui = { flashes: [] };
  const account = { signedIn, owner: 'owner-a', key: 'key-123' };
  if (!keepCapture) FakeCaptureClient.reset();
  FakeCaptureClient.local = local;
  const rec = new Recorder({
    dataDir,
    sdk,
    CaptureClient: FakeCaptureClient,
    auth: { pageOwner: (key = account.key) => account.signedIn && key === account.key ? account.owner : null, credential: async () => (account.signedIn ? account.key : null), status: () => ({ signedIn: account.signedIn, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settingsFile),
    patchSettings: (p) => patchSettings(settingsFile, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state: () => {}, pill: () => {}, flash: (f) => ui.flashes.push(f), caption: () => {} },
    notify: (n) => notes.push(n),
    openExternal: () => {},
    openReview: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform: 'darwin',
    arch: 'arm64',
    windowRecording: false,
    recordingsRoot,
    timing: { ...FAST, ...(timing || {}) },
    deliveryTiming: { ...SEND_FAST, ...(deliveryTiming || {}) },
  });
  assert.equal(rec.paths.meetings, meetingsDir, 'tests never write to the real ~/Call.md');
  clearInterval(rec.ticker);
  atLaunch(rec);
  return { rec, dataDir, settingsFile, state, logs, notes, account, ui };
}

const infoOf = (dir) => store.readJson(path.join(dir, 'info.json'));
const eventsIn = (dir) => store.readJsonLines(path.join(dir, 'events.jsonl'));
const pageOf = (dir) => renderFixture(R.buildReview(R.loadMeeting(dir)));
const client = (n = FakeCaptureClient.instances.length) => FakeCaptureClient.instances[n - 1];
const relays = (c) => c.calls.filter((x) => x[0] === 'command' && x[1] === 'relayRecording').map((x) => x[2]);
/**
 * The tokens a file took from a capture process. The app can hand one over twice, when the process asks for it just as the
 * app looks, or after tokenEveryMs: a process that is sending already refuses the second.
 */
const taken = (c) => relays(c).filter((r) => FakeCaptureClient.files.some((f) => f.recordingId === r.recordingId && (f.tokens || []).includes(r.uploadToken)));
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

test('capture 0.3.10: how many upload tokens a file got is kept beside its meeting, and a new launch reads it back (no token is kept)', async (t) => {
  const first = setup({ signedIn: false });
  t.after(() => first.rec.shutdown());
  const id = '2026-01-01-1000-call-tok';
  const dir = P.meetingDir(first.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  store.writeJson(path.join(dir, 'info.json'), { started_at: new Date().toISOString(), capture_session_id: 'session-tok', status: 'complete' });
  assert.deepEqual(first.rec.tokensHanded('session-tok'), {});
  first.rec.keepTokensHanded('session-tok', 'rec-a', 2);
  first.rec.keepTokensHanded('session-tok', 'rec-b', 4);
  assert.deepEqual(first.rec.tokensHanded('session-tok'), { 'rec-a': 2, 'rec-b': 4 });
  const again = setup({ signedIn: false, dataDir: first.dataDir });
  t.after(() => again.rec.shutdown());
  assert.deepEqual(again.rec.tokensHanded('session-tok'), { 'rec-a': 2, 'rec-b': 4 }, 'a relaunch does not start the count again');
  assert.deepEqual(again.rec.tokensHanded('someone-elses'), {}, 'a stranger\'s capture session keeps nothing');
  assert.match(fs.readFileSync(path.join(dir, 'delivery-tokens.json'), 'utf8'), /^\{\s*"rec-a": 2,\s*"rec-b": 4\s*\}\s*$/);

  // Never written is zero; unreadable is not zero: it is not read as such, and never overwritten from a guess.
  const file = path.join(dir, 'delivery-tokens.json');
  fs.rmSync(file);
  assert.deepEqual(again.rec.tokensHanded('session-tok'), {});
  assert.equal(again.rec.readTokensHanded('session-tok', 'rec-a'), undefined);
  fs.mkdirSync(file); // reading it fails with something other than "not there" (as a busy file does)
  assert.throws(() => again.rec.tokensHanded('session-tok'), (e) => e.code !== 'ENOENT' && e.code !== 'CORRUPT');
  assert.throws(() => again.rec.readTokensHanded('session-tok', 'rec-a'));
  assert.throws(() => again.rec.keepTokensHanded('session-tok', 'rec-a', 1), 'a failed read is not turned into a fresh count');
  assert.ok(fs.statSync(file).isDirectory(), 'and nothing was written over it');
  fs.rmdirSync(file);
  // Damaged beyond reading: every token counts as spent, and the next write starts the file afresh.
  fs.writeFileSync(file, '{"rec-a": 4');
  assert.equal(again.rec.readTokensHanded('session-tok', 'rec-a'), 99);
  again.rec.keepTokensHanded('session-tok', 'rec-c', 1);
  assert.deepEqual(again.rec.tokensHanded('session-tok'), { 'rec-c': 1 });
});

test('capture 0.3.10: what the host writes for a file\'s token count is a bare whole number, and the delivery reads back exactly that, across a relaunch and for a damaged file [FILE-34]', async (t) => {
  const { Delivery } = require('../lib/delivery');
  const first = setup({ signedIn: false });
  t.after(() => first.rec.shutdown());
  const id = '2026-01-01-1000-call-fmt';
  const dir = P.meetingDir(first.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  store.writeJson(path.join(dir, 'info.json'), { started_at: new Date().toISOString(), capture_session_id: 'session-fmt', status: 'complete' });
  const delivery = (host) => new Delivery({
    log: () => {},
    canSend: () => true,
    token: async () => () => 'tok',
    knows: () => true,
    onState: () => {},
    onReady: () => {},
    onFailed: () => {},
    tokens: { read: (sessionId, recordingId) => host.readTokensHanded(sessionId, recordingId), write: (sessionId, recordingId, n) => host.keepTokensHanded(sessionId, recordingId, n) },
    cap: true,
    timing: { commandMs: 100, lookEveryMs: 20 },
  });
  const a = delivery(first.rec);
  assert.equal(a.handedOf('session-fmt', 'rec-a'), 0, 'never written is zero');
  a.reserve('session-fmt', 'rec-a', +1);
  a.reserve('session-fmt', 'rec-a', +1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'delivery-tokens.json'), 'utf8')), { 'rec-a': 2 }, 'a bare whole number');
  assert.equal(first.rec.readTokensHanded('session-fmt', 'rec-a'), 2);
  const again = setup({ signedIn: false, dataDir: first.dataDir });
  t.after(() => again.rec.shutdown());
  assert.equal(delivery(again.rec).handedOf('session-fmt', 'rec-a'), 2, 'a relaunch reads what was written');
  // A bare number written by hand reads the same, and a damaged file counts as every token spent.
  fs.writeFileSync(path.join(dir, 'delivery-tokens.json'), '{"rec-a": 3}');
  assert.equal(delivery(again.rec).handedOf('session-fmt', 'rec-a'), 3);
  fs.writeFileSync(path.join(dir, 'delivery-tokens.json'), '{"rec-a": 3');
  assert.ok(delivery(again.rec).handedOf('session-fmt', 'rec-a') > 3, 'damage is every token spent');
});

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
  await until(() => taken(c).length === 1, 1000, 'the token');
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
  assert.deepEqual(info.export, { status: 'ready', source: 'file', video_id: 'm-file-1', stream_url: 'https://stream.example/file-1.m3u8', player_url: 'https://console.videodb.io/player?url=file-1', length_sec: 61, recording_id: FakeCaptureClient.files[0].recordingId, began_at: null });
  assert.equal(info.status, 'complete');
  assert.deepEqual(eventsIn(m.dir).filter((e) => e.t === 'exported').map((e) => [e.video_id, e.source, e.player_url]), [['m-file-1', 'file', 'https://console.videodb.io/player?url=file-1']]);
  assert.match(fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8'), /\*\*Recording:\*\* \[Watch the recording\]\(https:\/\/console\.videodb\.io\/player\?url=file-1\)/);
  const page = pageOf(m.dir);
  assert.match(page, /Listen to the recording/);
  assert.match(page, /ChatGPT/, 'a video in the account from the start: Ask ChatGPT needs no second step');
  assert.match(page, /Find all your recordings in Claude and ChatGPT/);
  assert.equal(ctx.rec.snapshot().sending, null);
  assert.ok(!ctx.rec.busyWith().includes('delivery'));
  await until(() => did(c, 'shutdown'), 1000, 'the kept process to end');
  assert.equal(ctx.state.uploads.length, 0, 'nothing is saved as a video a second time');
  // The Saved card at Stop, and "… is ready" with Watch for this call.
  const said = ctx.ui.flashes.filter((f) => f && f.text);
  assert.ok(said.some((f) => f.kind === 'saved' && f.tag === 'Saved'));
  const ready = said.find((f) => f.text === 'Pricing call is ready');
  assert.deepEqual([ready.actions.map((x) => [x.id, x.label]), ready.meeting], [[['open-review', 'Watch']], m.id]);
  // The video carries the meeting's name and its words are indexed, once.
  await until(() => infoOf(m.dir).label, 1000, 'the label');
  const { videoName } = require('../lib/recorder');
  const savedInfo = infoOf(m.dir);
  assert.deepEqual(ctx.state.videoUpdates, [{
    name: videoName(savedInfo),
    metadata: { capture_session_id: savedInfo.capture_session_id, recording_started_at: savedInfo.started_at },
  }]);
  assert.match(ctx.state.videoUpdates[0].name, /^Pricing call · \S/, 'the name carries the date');
  assert.deepEqual([infoOf(m.dir).label.name, infoOf(m.dir).label.v], [videoName(infoOf(m.dir)), 2], 'what Call.md named it, for a later rename');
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

test('a delivered recording is done at once while its event and summary link wait for held files', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { m, c } = await recordAndStop(ctx);
  c.fileReady({ durationSeconds: 61 });
  await until(() => taken(c).length === 1);
  let on = true;
  const targets = ['events.jsonl', 'summary.md'].flatMap((name) => [m.dir, fs.realpathSync(m.dir)].map((dir) => path.join(dir, name))); // the temp folder is a link on a Mac
  for (const [name, at] of [['openSync', 0], ['appendFileSync', 0], ['renameSync', 1]]) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      if (on && targets.includes(args[at])) throw Object.assign(new Error('held'), { code: 'EBUSY' });
      return real(...args);
    });
  }
  const url = 'https://console.videodb.io/player?url=file-1';
  const links = () => fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8').split(url).length - 1;
  const exported = () => eventsIn(m.dir).filter((e) => e.t === 'exported').length;
  c.delivered();
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready' && !ctx.rec.delivery.job(infoOf(m.dir).capture_session_id), 1000, 'the job to end');
  await until(() => !ctx.rec.notReady().length && did(c, 'shutdown'), 1000, 'nothing left to wait for');
  assert.deepEqual([exported(), links()], [0, 0], 'the files are still held');
  assert.equal(ctx.ui.flashes.filter((f) => f?.text === 'Pricing call is ready').length, 1);
  on = false;
  await until(() => exported() && links(), 2500, 'the event and the link');
  await tick(50);
  assert.deepEqual([exported(), links()], [1, 1]);
  assert.equal(ctx.notes.filter((n) => /ready to play/.test(n.body)).length, 1);
  assert.ok(!ctx.logs.some((entry) => entry.msg === 'a file of the recording could not be written'));
});

test('a second recording starts at once while the first call\'s files are held and its writing waits', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { m, c } = await recordAndStop(ctx);
  c.fileReady({ durationSeconds: 300 });
  await until(() => !ctx.rec.delivery.finishing());
  // Another program keeps everything in the first call's folder.
  const folders = [m.dir, fs.realpathSync(m.dir)]; // the temp folder is a link on a Mac
  const held = (file) => typeof file === 'string' && folders.some((dir) => file.startsWith(dir + path.sep));
  let on = true;
  for (const name of ['readFileSync', 'renameSync', 'unlinkSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (file, ...args) => {
      if (on && held(file)) throw Object.assign(new Error('held'), { code: 'EBUSY' });
      return real(file, ...args);
    });
  }
  const writing = ctx.rec.summarizeMeeting(m.id).catch(() => null);
  await tick(5);
  const began = performance.now();
  assert.deepEqual(ctx.rec.start({ title: 'Pricing call' }), { ok: true, status: 'starting' }, 'the same title in the same minute too');
  assert.ok(performance.now() - began < 100, 'the start is not held up');
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  assert.notEqual(ctx.rec.m.dir, m.dir);
  assert.ok(!ctx.logs.some((entry) => entry.msg === 'start refused'));
  on = false;
  await writing;
  assert.equal(ctx.rec.status, 'recording');
});

test("a file without a side's sound is still the recording: the page and the log say what is missing, not that it stopped early", async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { m, c } = await recordAndStop(ctx);
  c.fileReady({ durationSeconds: 300, partial: true, partialReason: 'missing_audio_sources' });
  await until(() => taken(c).length === 1, 1000, 'the token');
  c.delivered({ videoId: 'm-one-side' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  assert.equal(infoOf(m.dir).export.partial, 'missing_audio_sources');
  assert.match(pageOf(m.dir), /(Your microphone|One side&#39;s sound) isn&#39;t in this recording\./);
  assert.doesNotMatch(pageOf(m.dir), /stopped early/);
  const said = ctx.logs.filter((entry) => entry.reason === 'missing_audio_sources').map((entry) => entry.msg);
  assert.deepEqual(said, ["a side's sound is not in the delivered recording"]);
});

test('a start that is refused says why in the log, without a title', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  const why = () => ctx.logs.filter((entry) => entry.msg === 'start refused').map(({ level, msg, ...rest }) => rest);
  assert.equal(ctx.rec.start({ title: 'Too soon' }).status, 'stopping');
  c.fileReady({ durationSeconds: 300 });
  await until(() => !ctx.rec.delivery.finishing());
  assert.equal(ctx.rec.start({ title: 'Next' }).ok, true);
  assert.equal(ctx.rec.start({ title: 'Twice' }).status, 'starting');
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.start({ title: 'Again' }).status, 'recording');
  assert.deepEqual(why(), [{ why: 'closing the last recording file' }, { why: 'starting' }, { why: 'recording' }]);
});

test('the next recording waits while the file is being closed, then starts: the kept process makes way and the new one goes on sending [FILE-21]', async () => {
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  assert.deepEqual(ctx.rec.start({ title: 'Too soon' }), { ok: false, status: 'stopping', message: 'The last recording is still being saved. Try again in a few seconds.' });
  assert.equal(FakeCaptureClient.instances.length, 1);

  c.fileReady({ durationSeconds: 300 });
  await until(() => taken(c).length === 1);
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
  await until(() => taken(next).length === 1, 1000, 'the token from the new process');
  assert.equal(relays(next)[0].recordingId, FakeCaptureClient.files[0].recordingId);
  assert.equal(FakeCaptureClient.files[1].sessionId, 'cap-2');
  next.binaryManager.emit('recording-token-needed', { recordingId: FakeCaptureClient.files[1].recordingId, sessionId: 'cap-2' });
  await tick(40);
  assert.ok(relays(next).every((r) => r.recordingId === FakeCaptureClient.files[0].recordingId));
  assert.equal(taken(next).length, 1);
  next.delivered({ sessionId: 'cap-1', videoId: 'm-first' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the first recording, delivered during the second call');
  assert.ok(!did(next, 'shutdown'), 'the process that records is never ended for it');
  await ctx.rec.shutdown();
});

/**
 * Watches every state the recorder announces: whenever a start is offered it is accepted, and whenever it is accepted it is
 * offered. bad: the moments that was not so.
 */
function watchOffers(t, ctx) {
  let last = ctx.rec.snapshot();
  ctx.rec.d.ui.state = (snap) => { last = snap; };
  const offered = () => last.status === 'idle' && !last.closing;
  const accepted = () => !ctx.rec.m && !ctx.rec.startPromise && !ctx.rec.stopPromise && !ctx.rec.delivery.finishing();
  const bad = [];
  const timer = setInterval(() => {
    if (offered() !== accepted()) bad.push({ offered: offered(), accepted: accepted(), job: ctx.rec.delivery.summary() });
  }, 1);
  t.after(() => clearInterval(timer));
  return { offered, accepted, bad };
}

test('a start is offered exactly when it is accepted, while the file is closed as usual', async (t) => {
  const ctx = setup({ deliveryTiming: { finishWaitMs: MIN } }); // only the file's closing ends the wait, never the time limit
  const seen = watchOffers(t, ctx);
  const { c } = await recordAndStop(ctx);
  await tick(30);
  assert.equal(ctx.rec.status, 'idle', 'the recorder has saved the call');
  assert.equal(seen.offered(), false, 'and still says no start is possible');
  assert.equal(ctx.rec.start({ title: 'Too soon' }).status, 'stopping');
  c.fileReady();
  assert.equal(seen.offered(), true, 'said at once, not at the next look');
  ctx.rec.delivery.t.finishWaitMs = SEND_FAST.finishWaitMs; // the next call's file is never closed: shutdown waits only this long
  assert.equal(ctx.rec.start({ title: 'Next call' }).ok, true);
  await ctx.rec.startPromise;
  await tick(20);
  assert.deepEqual(seen.bad, []);
  await ctx.rec.shutdown();
});

for (const [what, change] of [
  ['the capture program ends while it closes the file', (c) => { c.dead = true; c.emit('shutdown'); }],
  ['the capture program never closes the file', () => {}],
]) {
  test(`a start is offered again exactly when it is accepted: ${what}`, async (t) => {
    const ctx = setup({ deliveryTiming: { finishWaitMs: 120 } });
    const seen = watchOffers(t, ctx);
    const { m, c } = await recordAndStop(ctx);
    assert.equal(seen.offered(), false);
    change(c, ctx);
    await until(seen.offered, 2000, 'a start to be offered');
    assert.equal(infoOf(m.dir).export.status, 'pending', 'the recording is not given up');
    ctx.account.signedIn = true;
    assert.equal(ctx.rec.start({ title: 'Next call' }).ok, true);
    await ctx.rec.startPromise;
    await tick(20);
    assert.equal(ctx.rec.status, 'recording');
    assert.notEqual(ctx.rec.m.dir, m.dir);
    assert.deepEqual(seen.bad, []);
    await ctx.rec.shutdown();
  });
}

for (const [what, change] of [
  ['the capture program answers but cannot list its files', (c) => { const list = c.listFiles.bind(c); c.listFiles = () => { throw new Error('busy'); }; return () => { c.listFiles = list; }; }],
  ['the person is signed out and the file is not listed', (c, ctx) => { const files = FakeCaptureClient.files.splice(0); ctx.account.signedIn = false; return () => { FakeCaptureClient.files.push(...files); }; }],
]) {
  test(`a new recording waits past the time limit while nobody can say the file is closed: ${what}`, async () => {
    const ctx = setup({ deliveryTiming: { finishWaitMs: 120 } });
    const { c } = await recordAndStop(ctx);
    const undo = change(c, ctx);
    assert.equal(ctx.rec.start({ title: 'Too soon' }).message, 'The last recording is still being saved. Try again in a few seconds.');
    await until(() => !ctx.rec.delivery.finishing(), 2000, 'the time to be up');
    await tick(100);
    assert.equal(ctx.rec.snapshot().closing, false, 'the bar and the menus no longer say Saving');
    assert.deepEqual(ctx.rec.start({ title: 'Too soon' }), { ok: false, status: 'stopping', message: 'The last recording is still saving. To record now, quit and reopen Call.md. That may cut it short.' });
    assert.ok(!did(c, 'shutdown'), 'the capture program goes on closing it');
    undo();
    ctx.account.signedIn = true;
    await until(() => ctx.rec.startable(), 2000, 'the list to be read');
    assert.equal(ctx.rec.start({ title: 'Next call' }).ok, true);
    await ctx.rec.startPromise;
    await ctx.rec.shutdown();
  });

  test(`past the time limit the answers differ: a new recording is refused, and a restart goes ahead: ${what}`, async () => {
    const ctx = setup({ deliveryTiming: { finishWaitMs: 120 } });
    const { m, c } = await recordAndStop(ctx);
    change(c, ctx);
    assert.equal(ctx.rec.delivery.finishing(), true, 'within the limit a restart waits too');
    await until(() => !ctx.rec.delivery.finishing(), 2000, 'the time to be up');
    assert.equal(ctx.rec.start({ title: 'Too soon' }).status, 'stopping');
    assert.ok(!did(c, 'shutdown'));
    let gone = false;
    ctx.rec.shutdown().then(() => { gone = true; });
    await until(() => gone, 1000, 'Call.md to close without waiting for the file');
    assert.ok(did(c, 'shutdown'));
    assert.equal(infoOf(m.dir).export.status, 'pending', 'the next launch takes the file up');
  });

  test(`the same wait ends when the capture program closes the file or ends: ${what}`, async () => {
    for (const how of ['closed', 'ended']) {
      const ctx = setup({ deliveryTiming: { finishWaitMs: 120 } });
      const { c } = await recordAndStop(ctx);
      const { recordingId } = FakeCaptureClient.files[0];
      change(c, ctx);
      await until(() => !ctx.rec.delivery.finishing(), 2000, 'the time to be up');
      assert.equal(ctx.rec.startable(), false);
      let told = 0;
      ctx.rec.d.ui.state = () => { told += 1; };
      if (how === 'closed') c.binaryManager.emit('local-recording-ready', { recordingId, sessionId: 'cap-1', durationSeconds: 60 });
      else c.crash();
      await until(() => ctx.rec.startable(), 1000, 'a start to be accepted');
      assert.ok(told > 0, 'and what waits for it hears so');
      await ctx.rec.shutdown();
    }
  });
}

test('signed out past the time limit, and the person signs in: the list is read at once, not at the next look', async () => {
  const ctx = setup({ deliveryTiming: { finishWaitMs: 120 } });
  const { c } = await recordAndStop(ctx);
  const files = FakeCaptureClient.files.splice(0);
  ctx.account.signedIn = false;
  await until(() => !ctx.rec.delivery.finishing(), 2000, 'the time to be up');
  ctx.rec.delivery.t.lookEveryMs = 60_000;
  await tick(100); // the looks already set are over
  FakeCaptureClient.files.push(...files);
  ctx.account.signedIn = true;
  await tick(100);
  assert.equal(ctx.rec.startable(), false, 'no look by itself');
  const looks = () => c.calls.filter((x) => x[0] === 'command' && x[1] === 'listLocalRecordings').length;
  const before = looks();
  ctx.rec.signedIn();
  await until(() => ctx.rec.startable(), 500, 'the list to be read');
  await tick(100);
  assert.equal(looks(), before + 1, 'once');
  assert.ok(!did(c, 'shutdown'));
  await ctx.rec.shutdown();
});

test('a file closed after its time was up is still delivered, with and without a new recording', async () => {
  for (const next of [false, true]) {
    const ctx = setup({ deliveryTiming: { finishWaitMs: 80 } });
    const { m, c } = await recordAndStop(ctx);
    await until(() => !ctx.rec.delivery.finishing(), 2000, 'the wait to run out');
    if (next) {
      assert.equal(ctx.rec.start({ title: 'Next call' }).ok, true);
      await ctx.rec.startPromise;
      assert.ok(did(c, 'shutdown'), 'the old process is asked to end first');
    } else c.fileReady({ durationSeconds: 300 });
    const sender = next ? client() : c;
    await until(() => taken(sender).length === 1, 2000, 'a token for the late file');
    if (next) await until(() => ctx.rec.delivery.job('cap-1').partial, 1000, 'a look at the file');
    sender.delivered({ sessionId: 'cap-1', videoId: 'm-late' });
    await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the late recording');
    assert.equal(infoOf(m.dir).export.video_id, 'm-late');
    if (next) assert.equal(infoOf(m.dir).export.partial, 'salvaged', 'marked: its end may be missing');
    assert.equal(taken(sender).length, 1, 'one token taken, however often it was handed over');
    assert.deepEqual(Object.values(ctx.rec.tokensHanded('cap-1')), [1], 'and one counted: a refused one costs nothing');
    await ctx.rec.shutdown();
  }
});

test('a file still being closed when its time was up and Call.md restarted: the next launch delivers it, marked', async () => {
  const first = setup({ deliveryTiming: { finishWaitMs: 80 } });
  const { m, c } = await recordAndStop(first);
  await until(() => !first.rec.delivery.finishing(), 2000, 'the wait to run out');
  await first.rec.shutdown();
  assert.ok(did(c, 'shutdown'));
  assert.equal(infoOf(m.dir).export.status, 'pending', 'nothing is given up');
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'a token for the late file');
  client().delivered({ sessionId: 'cap-1', videoId: 'm-late' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the late recording');
  assert.deepEqual([infoOf(m.dir).export.video_id, infoOf(m.dir).export.partial], ['m-late', 'salvaged']);
  await again.rec.shutdown();
});

test('a file whose capture process was ended while closing it, and which the next one reports as failed with no length: said so, and nothing on disk is deleted', async () => {
  const ctx = setup({ deliveryTiming: { finishWaitMs: 80 } });
  const { m, c } = await recordAndStop(ctx);
  const before = fs.readdirSync(m.dir).filter((name) => !/^\.page-.*\.lock$/.test(name)); // not the page's locks: they come and go
  await until(() => !ctx.rec.delivery.finishing(), 2000, 'the wait to run out');
  assert.equal(ctx.rec.start({ title: 'Next call' }).ok, true);
  Object.assign(FakeCaptureClient.files[0], { stage: 'failed', durationSeconds: null });
  await ctx.rec.startPromise;
  await until(() => infoOf(m.dir).export.status === 'failed', 2000, 'the failure');
  assert.equal(infoOf(m.dir).export.reason, 'file_failed');
  assert.ok(did(c, 'shutdown'));
  assert.deepEqual(before.filter((name) => !fs.existsSync(path.join(m.dir, name))), []);
  const commands = FakeCaptureClient.instances.flatMap((x) => x.calls.filter((call) => call[0] === 'command').map((call) => call[1]));
  assert.deepEqual([...new Set(commands)].filter((name) => !['listLocalRecordings', 'relayRecording', 'getWindows'].includes(name)), [], 'the capture program is told to delete nothing');
  await ctx.rec.shutdown();
});

test('a relaunch that finds a file still open: a start is offered exactly when it is accepted', async (t) => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady();
  await until(() => taken(c).length === 1);
  await first.rec.shutdown();
  // The new capture process says the file is still being closed.
  Object.defineProperty(FakeCaptureClient.files[0], 'owner', { get: () => client(), configurable: true });
  FakeCaptureClient.files[0].stage = 'finalizing';
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  const seen = watchOffers(t, again);
  again.rec.resumeExportPolls();
  await until(() => again.rec.delivery.finishing(), 2000, 'the file to be seen open');
  assert.equal(seen.offered(), false);
  client().fileReady({ sessionId: 'cap-1' });
  await until(seen.offered, 1000, 'the list to say that no other file is open');
  await tick(20);
  assert.deepEqual(seen.bad, []);
  assert.equal(infoOf(m.dir).export.status, 'pending');
  await again.rec.shutdown();
});

test('Call.md was closed before the file was delivered: the next launch starts a capture process only to send it [FILE-22]', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady({ durationSeconds: 1800 });
  await until(() => taken(c).length === 1);
  await first.rec.shutdown();
  assert.ok(did(c, 'shutdown'));
  assert.equal(infoOf(m.dir).export.status, 'pending', 'nothing is given up at quit');

  // The next launch. The capture program still has the file.
  FakeCaptureClient.files[0].stage = 'uploading';
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'the sender and its token');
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

test('a call whose only folder was renamed by hand: after a relaunch its token is counted there, and its recording is sent and kept', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady({ durationSeconds: 1800 });
  await until(() => taken(c).length === 1);
  await first.rec.shutdown();
  const renamed = `${m.dir}-with-alex`;
  fs.renameSync(m.dir, renamed);
  const counted = () => Object.values(store.readJson(path.join(renamed, 'delivery-tokens.json'), {}));
  assert.deepEqual(counted(), [1]);
  FakeCaptureClient.files[0].stage = 'uploading';
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'the sender and its token');
  assert.deepEqual(counted(), [2], 'counted before it was handed over');
  client().delivered({ sessionId: 'cap-1', videoId: 'm-late', streamUrl: 'https://stream.example/late.m3u8' });
  await until(() => infoOf(renamed).export.status === 'ready', 1000, 'the recording');
  assert.deepEqual([infoOf(renamed).export.source, infoOf(renamed).export.video_id], ['file', 'm-late']);
  await until(() => fs.readFileSync(path.join(renamed, 'summary.md'), 'utf8').includes('[Watch the recording]'), 1000, 'the link in the summary');
  assert.equal(fs.existsSync(m.dir), false, 'the old folder is not made again');
  await again.rec.shutdown();
});

test('at the next launch VideoDB cannot be asked about the meeting: the file is expected all the same, and sent as soon as a token can be had [FILE-31]', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady({ durationSeconds: 240 });
  await until(() => taken(c).length === 1);
  await first.rec.shutdown();
  FakeCaptureClient.files[0].stage = 'awaiting_token';

  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  const down = () => Object.assign(new Error('VideoDB Error: Request failed'), { cause: 'getaddrinfo ENOTFOUND api.videodb.io' });
  again.state.fail.getCaptureSession = Array.from({ length: 200 }, down);
  again.state.fail.clientToken = Array.from({ length: 6 }, down); // longer than a capture process that will not start is tried for
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 3000, 'the sender, once a token can be had');
  assert.equal(infoOf(m.dir).export.status, 'pending');
  client().delivered({ sessionId: 'cap-1', videoId: 'm-offline' });
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  await again.rec.shutdown();
});

test('signed out at the next launch: no capture process is started, and the file goes out after signing in [FILE-23]', async () => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady();
  await until(() => taken(c).length === 1);
  await first.rec.shutdown();
  FakeCaptureClient.files[0].stage = 'awaiting_token';

  const again = setup({ dataDir: first.dataDir, keepCapture: true, signedIn: false });
  again.rec.resumeExportPolls();
  await tick(150);
  assert.equal(FakeCaptureClient.instances.length, 1, 'nothing can be sent without an account');
  assert.equal(infoOf(m.dir).export.status, 'pending');
  again.account.signedIn = true;
  again.rec.resumeExportPolls();
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'the sender after signing in');
  await again.rec.shutdown();
});

for (const later of ['in the same session', 'in the same session, with its video reported before that', 'at the next launch', 'at the next launch, after a last try at Quit', 'with another call in its folder']) {
  test(`a call whose event log stays held through Stop: the capture stops, Stop is short, and the rest follows ${later}`, async (t) => {
    const atQuit = later.endsWith('Quit');
    const reported = later.endsWith('before that');
    const first = setup({ timing: { eventRetryMs: atQuit ? 60_000 : 20 } }); // Stop's own waits are the real ones
    t.after(() => first.rec.shutdown());
    first.rec.start({ title: 'Held log' });
    await first.rec.startPromise;
    await tick(30);
    const m = first.rec.m;
    const c = client();
    const held = holdLog(t, () => m.dir);
    await first.rec.setMuted('me', true);
    await tick(1100);
    const began = performance.now();
    const stop = await first.rec.stop('user');
    const took = performance.now() - began;
    assert.equal(stop.saved, false);
    assert.equal(first.rec.status, 'idle');
    assert.deepEqual(c.capturing(), { mic: false, system_audio: false });
    assert.ok(did(c, 'stop'), 'the capture was told to stop');
    assert.equal(FakeCaptureClient.files[0].stage, 'finalizing', 'and is closing its file');
    assert.ok(took < 3000, `Stop took ${Math.round(took)} ms, of which at most 1500 for the log`);
    c.fileReady({ durationSeconds: 600 });
    await tick(150);
    assert.equal(infoOf(m.dir).status, 'recording', 'not finished while the log is held');
    if (reported) {
      const before = Object.fromEntries(fs.readdirSync(m.dir).map((name) => [name, fs.readFileSync(path.join(m.dir, name), 'utf8')]));
      for (let i = 0; i < 2; i++) c.delivered({ sessionId: 'cap-1', videoId: 'm-held' });
      await tick(150);
      assert.deepEqual(Object.fromEntries(fs.readdirSync(m.dir).map((name) => [name, fs.readFileSync(path.join(m.dir, name), 'utf8')])), before, 'nothing is written yet');
      assert.ok(first.rec.delivery.job('cap-1'), 'and the video is not forgotten');
    }
    let rec = first.rec;
    let sender = c;
    if (later.startsWith('at the next launch')) {
      if (atQuit) held.mock.restore();
      const tries = held.mock.callCount();
      const closing = performance.now();
      await first.rec.shutdown();
      assert.ok(performance.now() - closing < 1000, 'Quit is not held up');
      if (!atQuit) assert.ok(held.mock.callCount() > tries, 'one more try');
      held.mock.restore();
      const kept = eventsIn(m.dir).filter((e) => ['muted', 'ended'].includes(e.t)).map((e) => e.t);
      assert.deepEqual(kept, atQuit ? ['muted', 'ended'] : []);
      assert.equal(infoOf(m.dir).status, 'recording', 'the next launch finishes it');
      recorderDied(m.dir);
      rec = setup({ dataDir: first.dataDir, keepCapture: true }).rec;
      t.after(() => rec.shutdown());
      assert.deepEqual(rec.resumeExportPolls(), [m.id]);
      await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'the sender and its token');
      sender = client();
      if (atQuit) assert.equal(infoOf(m.dir).duration_sec, stop.duration_sec);
    } else if (later === 'with another call in its folder') {
      const { dir } = m; // the held call goes on in a new one
      fs.renameSync(dir, `${dir}-moved`);
      fs.mkdirSync(dir);
      const other = JSON.stringify({ meeting_id: m.id, title: 'Another', status: 'recording', started_at: new Date().toISOString(), capture_session_id: 'cap-other' });
      fs.writeFileSync(path.join(dir, 'info.json'), other);
      held.mock.restore();
      await tick(100);
      assert.deepEqual(fs.readdirSync(dir), ['info.json']);
      assert.equal(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'), other);
      return;
    } else if (reported) {
      held.mock.restore();
      await until(() => infoOf(m.dir).export?.status === 'ready' && !first.rec.delivery.job('cap-1'), 3000, 'the recording');
      assert.equal(infoOf(m.dir).duration_sec, stop.duration_sec);
    } else {
      held.mock.restore();
      await until(() => taken(c).length === 1, 2000, 'the token for the file');
      const events = eventsIn(m.dir);
      assert.deepEqual(events.filter((e) => ['muted', 'ended'].includes(e.t)).map((e) => e.t), ['muted', 'ended'], 'with the mark, once');
      assert.equal(infoOf(m.dir).duration_sec, stop.duration_sec);
      assert.equal(first.notes.filter((n) => /closed while recording/.test(n.body)).length, 0);
    }
    assert.equal(infoOf(m.dir).status, reported ? 'complete' : 'processing');
    for (const file of ['transcript.md', 'metrics.md', 'summary.md']) assert.ok(fs.existsSync(path.join(m.dir, file)), file);
    if (!reported) sender.delivered({ sessionId: 'cap-1', videoId: 'm-held' });
    await until(() => infoOf(m.dir).export.status === 'ready', 2000, 'the recording');
    assert.equal(infoOf(m.dir).export.video_id, 'm-held');
    await tick(50);
    const order = eventsIn(m.dir).map((e) => e.t).filter((kind) => ['muted', 'ended', 'exported'].includes(kind));
    assert.deepEqual(order, [...(later === 'at the next launch' ? [] : ['muted']), 'ended', 'exported'], 'the recording comes last, each once');
  });
}

test('Call.md itself closed mid-call: the meeting is recovered, waits for its file instead of a mix, and says the recording stopped early [FILE-24]', async () => {
  const first = setup();
  first.rec.start({ title: 'Cut short' });
  await first.rec.startPromise;
  await tick(30);
  const m = first.rec.m;
  assert.equal(infoOf(m.dir).status, 'recording');
  // Call.md dies here: no stop, no shutdown. The capture program closes what it has when it next starts.
  recorderDied(m.dir);

  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  assert.deepEqual(again.rec.resumeExportPolls(), [m.id]);
  let info = infoOf(m.dir);
  assert.deepEqual([info.status, info.export.status, info.export.stage], ['processing', 'pending', 'delivering']);
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'the sender and its token');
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
  await until(() => taken(b.c).length === 1);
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

// Run the menu's Quit handler with a manually advanced quit timer. Capture and processing use the real recorder.
function quitMenu(recorder, updateReady = false) {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const quit = main.slice(main.indexOf('const QUIT_WAIT_MS'), main.indexOf('async function shutdownAndExit'));
  const events = [], notices = [], rows = [], exits = [], timers = [];
  const Q = require('../lib/prompts');
  const questions = new Q.Questions();
  let check, restartTick, restartCleared = false;
  let now = 0;
  const routes = main.match(/^function routes\([^]*?^}/m)[0];
  const busy = main.match(/^function busyWith\([^]*?^}/m)[0];
  const auth = { pending: false };
  const { EventEmitter } = require('node:events');
  const app = new EventEmitter();
  app.quit = () => app.emit('before-quit', { preventDefault() {} });
  const process = Object.assign(new EventEmitter(), { env: {} });
  const beforeQuit = main.slice(main.indexOf("  app.on('before-quit'"), main.indexOf('  // Coming to the front:', main.indexOf("  app.on('before-quit'")));
  const signals = main.slice(main.indexOf('  const onSignal ='), main.indexOf("  process.on('uncaughtException'"));
  const system = main.match(/^  powerMonitor.on\('shutdown'[^]*?^  }\);/m)[0];
  const powerMonitor = new EventEmitter();
  const gates = ['beginQuit', 'restartApp', 'signOut', 'updatesBusy', 'startComing', 'heldReasons', 'updateHeld', 'installerHeld', 'onSessionEnd', 'updateView', 'publishUpdate', 'restartForUpdate'].map((name) => main.match(new RegExp('^function ' + name + '\\([^]*?^}', 'm'))[0]);
  const menu = require('node:vm').runInNewContext([quit, routes, busy, ...gates, beforeQuit, signals, system, `({
    quitWaiting: () => Boolean(quitPending), restartForUpdate, updateView, requestQuit, answerQuit, answerQuitNow, recordingChanged, callOffQuit, cancelFailedQuit, checkQuit, post: routes()['POST /quit'], status: routes()['GET /status'], restartApp, signOut, updatesBusy, onSessionEnd
  })`].join('\n'), {
    recorder, Q, questions, auth, NAME: 'Call.md', path, DATA: recorder.d.dataDir,
    process, app, powerMonitor, BUSY_WORDS: {}, QUIT_ASKS: '', queueMicrotask,
    store: { writeJson() {} }, log() {}, notify: (notice) => notices.push(notice),
    appWindow: { open: (_, { row }) => rows.push(row), post() {} }, settingsOpen: () => false,
    updater: updateReady ? { hasUpdate: () => true, shown: () => ({ state: 'ready', version: '2.2.1' }) } : null,
    waitingStart: null, waitingCall: null, counting: false, countedUntil: 0, heldError: null, updateTimers: [], updateRestartTimer: null, updateBusyShown: false, updateRestart: false,
    setPill: (slot, card) => questions.set(slot, card), report: assert.fail,
    setWidgetVisible: (visible) => events.push(visible ? 'shown' : 'hidden'),
    ask: async (kind, { card }) => { events.push(kind); questions.set(kind, card); },
    widgetShown: () => false, widget: null, PLUGIN: {}, activeKeys: {}, hotkeysRegistered() {}, accelText() {}, contentProtected: false,
    flash() {}, stopAgentRuns() {}, dropHeldCall() {}, removeRecorderJson() {},
    shutdownAndExit: (why) => {
      assert.equal(recorder.quitting, true);
      exits.push(why);
      events.push('quit');
    },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn) => timers.push(fn),
    setInterval(fn) {
      if (fn.name === 'checkQuit') return check = fn;
      return restartTick = fn;
    },
    clearInterval(fn) {
      if (fn === restartTick) restartCleared = true;
      if (fn === check) check = null;
    },
  });
  recorder.d.quitWaiting = menu.quitWaiting;
  recorder.d.recordingChanged = menu.recordingChanged;
  recorder.d.recordingStarted = () => menu.callOffQuit('start');
  recorder.d.saveInterrupted = () => menu.cancelFailedQuit('save failed');
  return {
    events, notices, rows, exits, timers, auth, app, process, powerMonitor, ...menu,
    quit: () => menu.requestQuit({ fromMenu: true }),
    restartTick: () => restartTick(),
    restartCleared: () => restartCleared,
    intent: () => questions.get('quit-now')?.intent,
    quitNow: () => menu.answerQuitNow('quit-now', questions.get('quit-now')?.intent),
    advance(ms = 4000) {
      for (let elapsed = 0; elapsed < ms && check; elapsed += 2000) {
        now += 2000;
        check();
      }
    },
  };
}

for (const restart of [false, true]) {
  test(restart ? 'Quit while the capture process restarts during sending waits for Ready' : 'Quit during sending waits for Ready', async (t) => {
    const ctx = setup();
    t.after(() => ctx.rec.shutdown());
    const { m, c } = await recordAndStop(ctx);
    const file = c.fileReady();
    await until(() => relays(c).length > 0);
    c.progress(80);
    const menu = quitMenu(ctx.rec);
    if (restart) {
      c.crash(0);
      assert.equal(ctx.rec.snapshot().sending.state, 'waiting');
    }
    await menu.quit();
    menu.advance();
    assert.deepEqual(menu.events, ['hidden']);
    if (restart) {
      assert.deepEqual(ctx.rec.notReady(), [m.id]);
      menu.advance(100_000);
      assert.deepEqual(menu.events, ['hidden']);
      await until(() => client() !== c && relays(client()).length > 0, 2000, 'a new process sending the same file');
      assert.equal(relays(client())[0].recordingId, file.recordingId);
      menu.advance();
      assert.deepEqual(menu.events, ['hidden']);
    }
    client().progress(100, file.sessionId);
    menu.advance(18_000);
    assert.deepEqual(menu.events, ['hidden']);
    client().delivered({ sessionId: file.sessionId });
    assert.equal(infoOf(m.dir).export.status, 'ready');
    menu.advance();
    assert.deepEqual(menu.events, ['hidden', 'quit']);
  });
}

test('Quit waits through server processing even between checks of a long call', async (t) => {
  const ctx = setup({ local: false });
  t.after(() => ctx.rec.shutdown());
  const { m } = await recordAndStop(ctx);
  ctx.rec.exportPolls.get(m.id).began -= 11 * MIN;
  assert.ok(ctx.rec.busyWith().includes('export'), 'an old export still blocks updates');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  menu.advance();
  assert.deepEqual(menu.events, ['hidden']);
  ctx.state.exported = true;
  await until(() => infoOf(m.dir).export.status === 'ready');
  menu.advance();
  assert.deepEqual(menu.events, ['hidden', 'quit']);
});

test('Quit with nothing pending exits immediately', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  assert.deepEqual(menu.events, ['quit']);
});

test('Quit waits through a temporary failure but stops waiting on terminal failure', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  c.fileReady();
  await until(() => relays(c).length > 0);
  c.relayFailed({ retrying: true, retryable: true });
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  menu.advance();
  assert.deepEqual(menu.events, ['hidden']);
  c.relayFailed();
  menu.advance();
  assert.deepEqual(menu.events, ['hidden']);
  assert.equal(menu.notices[1].body, "Your recording couldn't be processed. Call.md is staying open.");
  assert.equal(menu.notices.length, 2);
  await menu.quit();
  assert.deepEqual(menu.events, ['hidden', 'quit']);
});

test('delivery failure cancels both Quit and a queued update restart, even on a late tick', async t => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  c.fileReady();
  await until(() => relays(c).length > 0);
  const menu = quitMenu(ctx.rec, true);
  menu.restartForUpdate();
  assert.equal(menu.updateView().queued, true);
  await menu.quit();
  c.relayFailed();
  assert.match(menu.notices.at(-1).body, /staying open/);
  assert.equal(menu.updatesBusy(), false);
  menu.restartTick();
  assert.deepEqual(menu.exits, []);
  assert.equal(menu.restartCleared(), true);
  assert.equal(menu.updateView().queued, false);
});

test('Quit while finishing still allows Quit now and caps the wait at 30 minutes', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  await menu.quit();
  assert.deepEqual(menu.events, ['hidden', 'quit-now']);
  menu.quitNow();
  assert.deepEqual(menu.events, ['hidden', 'quit-now', 'quit']);
  assert.deepEqual(menu.exits, ['quit-now']);
  const next = setup();
  t.after(() => next.rec.shutdown());
  const other = await recordAndStop(next);
  const capped = quitMenu(next.rec);
  await capped.quit();
  capped.advance(30 * MIN - 2000);
  assert.deepEqual(capped.events, ['hidden']);
  capped.advance(2000);
  assert.deepEqual(capped.events, ['hidden', 'quit']);
  assert.deepEqual(capped.exits, ['quit-timeout']);
  other.c.fileFailed();
  c.fileFailed();
});

for (const order of ['first', 'last', 'failure']) {
  test(`Quit follows both recordings independently, completing ${order} first`, async (t) => {
    const ctx = setup();
    t.after(() => ctx.rec.shutdown());
    const first = await recordAndStop(ctx);
    const file = first.c.fileReady();
    await until(() => relays(first.c).length);
    const { m, c } = await recordAndStop(ctx, 'Second call');
    await until(() => relays(c).length);
    c.relayFailed({ sessionId: file.sessionId, retrying: true });
    c.askToken({ sessionId: 'unmatched', recordingId: 'foreign' });
    const menu = quitMenu(ctx.rec);
    await menu.quit();
    assert.equal(menu.notices[0].body, 'Call.md closes once your recordings are ready.');
    assert.deepEqual(ctx.rec.notReady(), [first.m.id, m.id]);
    assert.equal(menu.post({ when_idle: true, installer: true }).busy, true);
    if (order === 'failure') {
      c.fileFailed();
      assert.equal(menu.notices[1].body, "One of your recordings couldn't be processed. Call.md is staying open.");
      menu.notices[1].onClick();
      assert.deepEqual(menu.rows, [m.id]);
      ctx.rec.deliveryFailed(m.captureSessionId, 'file_failed');
      assert.equal(menu.notices.length, 2);
    } else if (order === 'first') c.delivered({ sessionId: file.sessionId });
    else c.delivered();
    menu.advance();
    assert.deepEqual(menu.events, ['hidden']);
    assert.equal(ctx.rec.notReady().length, 1);
    if (order === 'first') c.delivered();
    else c.delivered({ sessionId: file.sessionId });
    await tick(10);
    assert.deepEqual(ctx.rec.notReady(), []);
    assert.deepEqual(menu.exits, order === 'failure' ? [] : ['quit']);
    assert.ok(relays(c).every((r) => r.recordingId !== 'foreign'));
  });
}

test('Quit waits for a usable link after processing completes, including across relaunch', async (t) => {
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  c.fileReady();
  await until(() => relays(c).length);
  ctx.state.video.playerUrl = ctx.state.video.streamUrl = null;
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.delivered({ playerUrl: null, streamUrl: null });
  await tick(60);
  assert.equal(ctx.rec.delivery.busy(), false);
  assert.equal(infoOf(m.dir).export.status, 'pending');
  assert.equal(infoOf(m.dir).export.video_id, 'm-file-1');
  menu.advance();
  assert.deepEqual(menu.exits, []);
  assert.equal(taken(c).length, 1);
  await ctx.rec.shutdown();
  const again = setup({ dataDir: ctx.dataDir, keepCapture: true });
  t.after(() => again.rec.shutdown());
  again.rec.resumeExportPolls();
  assert.deepEqual(again.rec.notReady(), [m.id]);
  const resumed = quitMenu(again.rec);
  await resumed.quit();
  await until(() => resumed.exits.length);
  assert.equal(infoOf(m.dir).export.status, 'ready');
  assert.ok(infoOf(m.dir).export.player_url);
  assert.equal(FakeCaptureClient.instances.length, 1, 'no new sender to fetch a link');
  again.rec.deliveryFailed(m.captureSessionId, 'delivery_failed');
  assert.equal(infoOf(m.dir).export.status, 'ready');
});

for (const local of [false, true]) {
  test(`an invalid stream cannot make a ${local ? 'delivered' : 'server'} recording ready`, async (t) => {
    const ctx = setup({ local });
    const { rec, state } = ctx;
    t.after(() => rec.shutdown());
    const { m, c } = await recordAndStop(ctx);
    const menu = quitMenu(rec);
    await menu.quit();
    state.video.playerUrl = null;
    state.video.streamUrl = 'not-a-url';
    if (local) {
      c.fileReady();
      c.delivered({ playerUrl: null, streamUrl: null });
    } else state.exported = true;
    await until(() => infoOf(m.dir).export.video_id);
    rec.exportPolls.get(m.id).began -= 2 * 60 * MIN;
    await tick(50);
    menu.advance();
    assert.equal(infoOf(m.dir).export.status, 'pending');
    assert.deepEqual(menu.events, ['hidden']);
    state.video.streamUrl = 'https://stream.example/valid.m3u8';
    await until(() => menu.exits.length);
    assert.equal(infoOf(m.dir).export.player_url, 'https://console.videodb.io/player?url=https%3A%2F%2Fstream.example%2Fvalid.m3u8');
    assert.deepEqual(menu.exits, ['quit']);
  });
}

const legacyPlayer = 'http://console.videodb.io/player?url=legacy';
const supportedPlayer = 'https://player.videodb.io/watch?v=playable';
const validStream = 'https://stream.example/valid.m3u8';
const fallbackPlayer = 'https://console.videodb.io/player?url=https%3A%2F%2Fstream.example%2Fvalid.m3u8';

function assertPlayable(dir, player) {
  const exp = infoOf(dir).export;
  assert.equal(exp.status, 'ready');
  assert.equal(exp.player_url, player);
  const { recording } = R.buildReview(R.loadMeeting(dir));
  assert.equal(recording.status, 'ready');
  assert.equal(R.playerLink(recording.playerUrl), player);
}

for (const source of ['delivery', 'videoLinks', 'exportedRecording']) {
  test(`Quit waits for a player that Calls can open after ${source} returns an HTTP player`, async (t) => {
    const ctx = setup({ local: source !== 'exportedRecording' });
    const { rec, state } = ctx;
    t.after(() => rec.shutdown());
    const { m, c } = await recordAndStop(ctx);
    const menu = quitMenu(rec);
    await menu.quit();
    state.video.playerUrl = legacyPlayer;
    state.video.streamUrl = null;
    if (source === 'exportedRecording') state.exported = true;
    else {
      c.fileReady();
      c.delivered({ streamUrl: null, playerUrl: source === 'delivery' ? legacyPlayer : null });
    }
    await until(() => infoOf(m.dir).export.video_id);
    await rec.checkExport(m.id);
    menu.advance();
    assert.deepEqual(menu.events, ['hidden']);
    assert.deepEqual(rec.notReady(), [m.id]);
    assert.equal(infoOf(m.dir).export.status, 'pending');
    state.video.playerUrl = supportedPlayer;
    await until(() => menu.exits.length);
    assertPlayable(m.dir, supportedPlayer);
    assert.deepEqual(menu.exits, ['quit']);
  });
}

test('an unsupported player with a valid stream gets a playable fallback before Quit', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { m, c } = await recordAndStop(ctx);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.fileReady();
  c.delivered({ streamUrl: validStream, playerUrl: 'https://unsupported.example/watch?v=video' });
  await until(() => menu.exits.length);
  assertPlayable(m.dir, fallbackPlayer);
});

test('relaunch keeps a saved HTTP player pending until the existing video gets a supported link', async (t) => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady();
  c.delivered();
  await first.rec.shutdown();
  const info = infoOf(m.dir);
  info.export.player_url = legacyPlayer;
  info.export.stream_url = null;
  store.writeJson(path.join(m.dir, 'info.json'), info);
  const { rec, state } = setup({ dataDir: first.dataDir });
  t.after(() => rec.shutdown());
  state.video.playerUrl = legacyPlayer;
  state.video.streamUrl = null;
  rec.resumeExportPolls();
  const menu = quitMenu(rec);
  await menu.quit();
  await rec.checkExport(m.id);
  assert.deepEqual(menu.events, ['hidden']);
  assert.deepEqual(rec.notReady(), [m.id]);
  state.video.streamUrl = validStream;
  await until(() => menu.exits.length);
  assertPlayable(m.dir, fallbackPlayer);
  assert.deepEqual(menu.exits, ['quit']);
  assert.equal(FakeCaptureClient.instances.length, 0);
});

for (const failWrite of [false, true]) {
  test(`relaunch persists a player from the saved stream before Quit${failWrite ? ' even after a failed write' : ''}`, async (t) => {
    const first = setup();
    const { m } = await recordAndStop(first, 'Stored stream');
    await first.rec.shutdown();
    const info = infoOf(m.dir);
    const file = path.join(m.dir, 'info.json');
    info.status = 'complete';
    info.export = { status: 'ready', video_id: 'saved', player_url: null, stream_url: validStream };
    store.writeJson(file, info);
    const { rec } = setup({ dataDir: first.dataDir, signedIn: false });
    t.after(() => rec.shutdown());
    const menu = quitMenu(rec);
    let blocked = failWrite;
    const write = store.writeJson;
    t.mock.method(store, 'writeJson', (dest, value) => {
      if (blocked && dest === file) throw new Error('disk full');
      return write(dest, value);
    });
    rec.resumeExportPolls();
    await menu.quit();
    if (failWrite) {
      assert.deepEqual(menu.events, ['hidden']);
      assert.deepEqual(rec.notReady(), [m.id]);
      assert.equal(infoOf(m.dir).export.player_url, null);
      blocked = false;
      await until(() => menu.exits.length);
    } else assert.equal(rec.exportPolls.size, 0);
    assertPlayable(m.dir, fallbackPlayer);
    assert.deepEqual(menu.exits, ['quit']);
    assert.equal(FakeCaptureClient.instances.length, 0);
  });
}

test('Quit, the plugin, restart and sign-out agree across old pending phases without a poll; an export never holds the installer', async (t) => {
  const ctx = setup({ signedIn: false });
  const { rec } = ctx;
  t.after(() => rec.shutdown());
  const add = (n, exp) => {
    const id = '2026-01-01-1000-call-' + n;
    const dir = P.meetingDir(ctx.dataDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const date = new Date(Date.now() - n * MIN).toISOString();
    store.writeJson(path.join(dir, 'info.json'), { started_at: date, ended_at: date, capture_session_id: 'session-' + n, media_owner: 'owner-a', status: 'complete', export: exp });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"t":"ended"}\n'); // one that is gone would be waited for
    return id;
  };
  for (let n = 0; n < 31; n++) add(n, { status: 'failed' });
  const ids = ['exporting', 'mixing', 'delivering', undefined].map((stage, n) => add(32 + n, { status: 'pending', stage }));
  const linking = add(36, { status: 'ready', video_id: 'waiting-for-links' });
  ids.push(linking);
  const menu = quitMenu(rec);
  assert.ok(menu.post({ when_idle: true }).ok);
  rec.resumeExportPolls();
  assert.deepEqual(rec.notReady(), ids);
  menu.timers.shift()();
  assert.deepEqual(menu.exits, []);
  for (const poll of rec.exportPolls.values()) clearTimeout(poll.timer);
  rec.exportPolls.clear();
  for (const id of ids) {
    assert.equal(menu.status().busy, true);
    assert.equal(menu.updatesBusy(), true);
    assert.equal(menu.signOut().ok, false);
    menu.restartApp();
    assert.equal(menu.post({ when_idle: true }).busy, true);
    assert.equal(menu.status().update_held, false);
    assert.equal(menu.post({ when_idle: true, installer: true }).ok, true);
    menu.timers.length = 0; // only the answer counts here
    rec.exportFailed(id, 'timeout');
    if (id === linking) {
      assert.deepEqual(rec.notReady(), [linking]);
      await rec.recordingReady(id, { status: 'ready', video_id: 'waiting-for-links', stream_url: 'https://stream.videodb.io/m/36.m3u8' });
    }
  }
  assert.deepEqual(rec.notReady(), []);
  menu.auth.pending = true;
  assert.ok(menu.post({ when_idle: true }).busy);
  assert.ok(menu.post({ when_idle: true, installer: true }).busy);
  menu.auth.pending = false;
  assert.ok(menu.post({ when_idle: true, installer: true }).ok);
  menu.timers.shift()();
  assert.deepEqual(menu.exits, ['installer']);
  assert.equal(rec.start().status, 'quitting');
});

async function oldPendingRecording(t, local) {
  const first = setup({ local });
  const { m, c } = await recordAndStop(first);
  if (local) {
    c.fileReady();
    await until(() => relays(c).length);
  }
  await first.rec.shutdown();
  const info = infoOf(m.dir);
  info.export.since = Date.now() - 8 * 24 * 60 * MIN;
  info.ended_at = new Date(info.export.since).toISOString();
  store.writeJson(path.join(m.dir, 'info.json'), info);
  const ctx = setup({ dataDir: first.dataDir, keepCapture: true, signedIn: local });
  t.after(() => ctx.rec.shutdown());
  return { ...ctx, m, menu: quitMenu(ctx.rec) };
}

test('an eight-day-old local file blocks Quit and installation until its sender finishes', async (t) => {
  const { m, rec, menu } = await oldPendingRecording(t, true);
  rec.t.exportGiveUpMs = 1;
  const faults = failMeetingRead(t, m.dir, stack => stack.includes('Recorder.delivering'), 'EBUSY');
  rec.resumeExportPolls();
  await until(() => client() !== client(1) && relays(client()).length);
  await until(() => faults() === 1);
  await tick(60);
  assert.equal(rec.delivery.summary().state, 'sending');
  assert.equal(infoOf(m.dir).export.status, 'pending');
  assert.deepEqual(rec.notReady(), [m.id]);
  assert.ok(menu.post({ when_idle: true, installer: true }).busy);
  await menu.quit();
  menu.advance(100_000);
  assert.deepEqual(menu.events, ['hidden']);
  client().delivered({ sessionId: m.captureSessionId });
  await until(() => menu.exits.length);
  assert.equal(infoOf(m.dir).export.status, 'ready');
  assert.deepEqual(menu.exits, ['quit']);
  assert.equal(menu.status().busy, false);
});

test('a timeout needs a readable meeting and a durable decision', async t => {
  const { m, rec } = await oldPendingRecording(t, false);
  const file = path.join(m.dir, 'info.json');
  let checks = 0, writes = 0;
  rec.checkExport = async () => {
    checks++;
    return { status: 'pending' };
  };
  const faults = failMeetingRead(t, m.dir, stack => stack.includes('Recorder.delivering'), 'EBUSY');
  const write = store.writeJson;
  t.mock.method(store, 'writeJson', (dest, data, ...args) => {
    if (dest === file && data.export?.reason === 'timeout' && ++writes === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return write(dest, data, ...args);
  });
  rec.indexRecording(m.id, infoOf(m.dir));
  rec.t.exportSlowMs = 100;
  rec.pollExport(m.id, { giveUpMs: 0 });
  await until(() => writes === 1);
  assert.equal(faults(), 1);
  assert.deepEqual(rec.notReady(), [m.id]);
  await until(() => infoOf(m.dir).export.reason === 'timeout');
  assert.equal(checks, 3);
  assert.deepEqual(rec.notReady(), []);
});

test('an eight-day-old server check resumes after sign-in and a failed read without starting a mix', async (t) => {
  const { m, rec, menu, account, state } = await oldPendingRecording(t, false);
  const attempts = [];
  const check = rec.checkExport.bind(rec);
  rec.checkExport = (id, options) => {
    attempts.push(options?.mix);
    return check(id, options);
  };
  rec.t.exportGiveUpMs = 1;
  rec.resumeExportPolls();
  await until(() => rec.processingAuth.has(m.id));
  await menu.quit();
  assert.ok(menu.post({ when_idle: true }).busy);
  assert.ok(menu.post({ when_idle: true, installer: true }).ok, 'it goes on at the next launch');
  state.fail.getCaptureSession = [new Error('offline')];
  state.exported = true;
  account.signedIn = true;
  await until(() => menu.exits.length, 1000, 'the recovered server result');
  assert.ok(attempts.length >= 3 && attempts.every(mix => mix === false));
  assert.equal(state.exportCalls.length, 0);
  assert.equal(infoOf(m.dir).export.status, 'ready');
  assert.deepEqual(rec.notReady(), []);
  assert.deepEqual(menu.exits, ['quit']);
});

test('Quit intent is cancelled on reopen and on an accepted start, including stale card answers', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  c.fileReady();
  await until(() => relays(c).length);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  await menu.quit();
  const old = menu.intent();
  menu.callOffQuit('reopened');
  await menu.quit();
  await menu.quit();
  menu.answerQuitNow('quit-now', old);
  assert.deepEqual(menu.exits, []);
  menu.answerQuitNow('quit-keep', menu.intent());
  assert.ok(ctx.rec.start({}).ok);
  menu.advance(31 * MIN);
  assert.deepEqual(menu.exits, []);
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
});

test('Stop and quit registers before saving and cancellation survives the Stop continuation', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const menu = quitMenu(ctx.rec);
  ctx.rec.start({});
  await ctx.rec.startPromise;
  await menu.quit();
  await menu.answerQuit('quit-cancel');
  assert.equal(ctx.rec.status, 'recording');
  await menu.quit();
  const id = ctx.rec.m.id;
  await menu.answerQuit('quit-stop');
  assert.deepEqual(ctx.rec.notReady(), [id]);
  assert.equal(menu.post({ when_idle: true }).busy, true);
  menu.callOffQuit('reopened');
  await ctx.rec.stopPromise;
  client().fileReady();
  client().delivered();
  await tick(20);
  assert.deepEqual(menu.exits, []);
});

test('plain control Quit waits for a live call and never overrides an existing wait', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const menu = quitMenu(ctx.rec);
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.ok(menu.post({}).waiting);
  await ctx.rec.stopPromise;
  assert.ok(menu.post({}).waiting);
  assert.deepEqual(menu.events, ['hidden']);
  client().fileReady();
  client().delivered();
  await until(() => menu.exits.length);
  assert.deepEqual(menu.exits, ['quit']);
});

test('an interrupted save retains its marker and cancels Quit', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const menu = quitMenu(ctx.rec);
  ctx.rec.start({});
  await ctx.rec.startPromise;
  const m = ctx.rec.m;
  const save = Gate.replace;
  const full = t.mock.method(Gate, 'replace', (c, file, ...rest) => {
    if (c.id === m.id && path.basename(file) === 'info.json') throw new Error('disk full');
    return save(c, file, ...rest);
  });
  await menu.quit();
  await menu.answerQuit('quit-stop');
  await ctx.rec.stopPromise;
  assert.ok(full.mock.callCount() > 0);
  assert.equal(infoOf(m.dir).status, 'recording');
  assert.deepEqual(ctx.rec.notReady(), [m.id]);
  menu.advance(31 * MIN);
  assert.deepEqual(menu.exits, []);
  client().fileFailed();
});

test('external Quit waits for processing and ignores unrelated background work', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  ctx.rec.summaryJobs.set('another', Promise.resolve());
  ctx.rec.reviewJobs.set('another', Promise.resolve());
  const menu = quitMenu(ctx.rec);
  menu.app.quit();
  await tick(5);
  assert.deepEqual(menu.events, ['hidden']);
  c.fileReady();
  c.delivered();
  await until(() => menu.exits.length);
  assert.deepEqual(menu.exits, ['quit']);
  assert.ok(menu.updatesBusy());
});

for (const why of ['SIGTERM', 'SIGINT', 'system-shutdown', 'session-end']) {
  test(why + ' keeps the bounded shutdown during processing', async (t) => {
    const ctx = setup();
    t.after(() => ctx.rec.shutdown());
    const { c } = await recordAndStop(ctx);
    c.fileReady();
    const menu = quitMenu(ctx.rec);
    if (why === 'session-end') {
      menu.onSessionEnd({}, 'query');
      assert.deepEqual(menu.exits, []);
      menu.onSessionEnd({}, 'end');
    } else if (why === 'system-shutdown') menu.powerMonitor.emit('shutdown');
    else menu.process.emit(why);
    assert.deepEqual(menu.exits, [why.startsWith('SIG') ? 'signal' : why]);
    assert.equal(menu.notices.length, 0);
  });
}

test('plain idle Quit does not stop a start accepted during the reply gap', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const menu = quitMenu(ctx.rec);
  assert.ok(menu.post({}).ok);
  ctx.rec.start({});
  menu.timers.shift()();
  assert.deepEqual(menu.exits, []);
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
});

for (const waiting of [false, true]) {
  test(`a delayed credential cannot open the chooser during ${waiting ? 'a Quit wait' : 'shutdown'}`, async (t) => {
    const ctx = setup();
    const { rec } = ctx;
    const previous = waiting ? await recordAndStop(ctx) : null;
    const menu = quitMenu(rec);
    const key = Promise.withResolvers();
    rec.d.windowRecording = true;
    rec.d.auth.credential = () => key.promise;
    rec.t.windowPickMs = 200;
    const pick = rec.screenClick();
    await menu.quit();
    const shutdown = waiting ? null : rec.shutdown();
    t.after(() => shutdown || rec.shutdown());
    key.resolve('test');
    await tick(10);
    assert.equal(Boolean(rec.picker), false);
    assert.equal((await pick).ok, false);
    if (previous) {
      previous.c.fileReady();
      previous.c.delivered();
      await until(() => menu.exits.length);
    }
    assert.deepEqual(menu.exits, ['quit']);
  });
}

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
  const ctx = setup({ deliveryTiming: { finishWaitMs: MIN } });
  ctx.rec.start({ title: 'Fast one' });
  await ctx.rec.startPromise;
  await tick(30);
  const m = ctx.rec.m;
  const c = client();
  const stopping = ctx.rec.stop('user');
  // Everything happens while the transcript is still being finished.
  await until(() => did(c, 'stop'), SLOW_MS, 'the capture to stop');
  await until(() => ctx.rec.delivery.job('cap-1'), SLOW_MS, 'the process to be kept');
  c.fileReady({ durationSeconds: 30 });
  await until(() => taken(c).length === 1, SLOW_MS, 'the token');
  c.delivered({ videoId: 'm-fast' });
  await stopping;
  await until(() => infoOf(m.dir).export.status === 'ready', SLOW_MS, 'the recording');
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
  await until(() => taken(second).length === 1, 1000, 'one token');
  assert.equal(relays(second)[0].recordingId, FakeCaptureClient.files[0].recordingId);
  second.delivered({ sessionId: 'cap-1', videoId: 'm-long' });
  // delivered() marks the newest file; the one that was sent is the first.
  await until(() => infoOf(m.dir).export.status === 'ready', 1000, 'the recording');
  assert.equal(infoOf(m.dir).export.video_id, 'm-long');
  await ctx.rec.shutdown();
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
  assert.deepEqual(labels({ ...base, sending: { state: 'sending', percent: 40, count: 1 } }).slice(0, 3), ['Open Call.md', 'Call.md · Ready to record', 'Processing the last recording: 40%']);
  const items = flatItems(trayMenu(base)).filter((i) => /^connect-/.test(i.action || ''));
  assert.deepEqual(items.map((i) => [i.label, i.enabled]), [['Connect Claude', undefined], ['Connect ChatGPT', undefined]], 'never greyed out');
  assert.ok(!labels({ ...base, testServers: true }).some((l) => /test/i.test(l)), 'no test build tag');
});

test('once, videos named by an earlier version get their date; a name the person chose stays; a deleted video or another account\'s is not asked again', async () => {
  const { videoName } = require('../lib/recorder');
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  c.fileReady();
  await until(() => taken(c).length === 1);
  c.delivered({ videoId: 'm-file-1' });
  await until(() => infoOf(m.dir).label, 1000, 'the label');
  // As 2.0.8 left it: named "Pricing call", no version.
  const file = path.join(m.dir, 'info.json');
  const asBefore = (videoNameNow) => {
    const info = infoOf(m.dir);
    fs.writeFileSync(file, JSON.stringify({ ...info, label: { video_id: info.label.video_id, named: true, indexed: true, at: info.label.at } }));
    ctx.state.videoUpdates.length = 0;
    return videoNameNow;
  };
  const video = ctx.state.video;
  video.name = asBefore('Pricing call');
  let r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
  assert.deepEqual(r, { renamed: 1, kept: 0, gone: 0, failed: 0 });
  assert.deepEqual(ctx.state.videoUpdates, [{ name: videoName(infoOf(m.dir)) }]);
  assert.equal(infoOf(m.dir).label.v, 2);
  r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
  assert.deepEqual(r, { renamed: 0, kept: 0, gone: 0, failed: 0 }, 'once: nothing the second time');
  // The person renamed it in VideoDB: kept.
  video.name = asBefore('Board review with Sam');
  r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
  assert.deepEqual([r, ctx.state.videoUpdates, video.name], [{ renamed: 0, kept: 1, gone: 0, failed: 0 }, [], 'Board review with Sam']);
  assert.equal(infoOf(m.dir).label.kept_name, true);
  // A failure is tried again at the next launch.
  video.name = asBefore('Pricing call');
  ctx.state.updateError = new Error('network');
  r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
  assert.deepEqual(r, { renamed: 0, kept: 0, gone: 0, failed: 1 });
  assert.equal(infoOf(m.dir).label.v, undefined);
  ctx.state.updateError = null;
  // Deleted from VideoDB (404), or in another account after signing in as someone else (403): marked done, never asked again.
  const { isGoneError } = require('../lib/videodb');
  const httpError = (status, message) => Object.assign(new Error(`Error ${status}: ${message}`), { response: { status }, status });
  for (const [what, error] of [['deleted', httpError(404, 'Video not found')], ['another account', httpError(403, 'Given collection id not found in your account')]]) {
    video.name = asBefore('Pricing call');
    ctx.state.getVideoError = error;
    r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
    assert.deepEqual(r, { renamed: 0, kept: 0, gone: 1, failed: 0 }, what);
    assert.deepEqual([infoOf(m.dir).label.v, infoOf(m.dir).label.gone], [2, true], what);
    r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
    assert.deepEqual(r, { renamed: 0, kept: 0, gone: 0, failed: 0 }, `${what}: not asked again`);
  }
  // A network failure or a 5xx: tried again at the next launch.
  for (const [what, error] of [['network', Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' })], ['5xx', httpError(503, 'Service Unavailable')]]) {
    video.name = asBefore('Pricing call');
    ctx.state.getVideoError = error;
    r = await ctx.rec.renameOldVideos({ pauseMs: 0 });
    assert.deepEqual(r, { renamed: 0, kept: 0, gone: 0, failed: 1 }, what);
    assert.equal(infoOf(m.dir).label.v, undefined, `${what}: not marked`);
  }
  ctx.state.getVideoError = null;
  assert.equal(isGoneError(httpError(401, 'Unauthorized')), false, 'signed out is not gone');
  assert.equal(isGoneError(new Error('VideoDB rejected the request (HTTP 403): Given collection id not found in your account')), true, 'a 403 known only from its message');
  assert.equal(isGoneError(httpError(403, 'Insufficient credit')), false, 'a credit refusal is not gone');
  // The log counts, never a title.
  assert.ok(!JSON.stringify(ctx.logs.filter((l) => /video names/.test(l.msg))).includes('Pricing'));
  await ctx.rec.shutdown();
});

test('the recordings collection describes itself to assistants, unless the person wrote their own description', async () => {
  const { COLLECTION_DESCRIPTION, describeNeeded } = require('../lib/videodb');
  assert.match(COLLECTION_DESCRIPTION, /Use this collection when the person asks about their calls or meetings\.$/);
  for (const d of ['Meeting recordings from Call.md', 'Meeting recordings from Call.md app', ' Meeting recordings from Call.md ']) assert.equal(describeNeeded(d), true, String(d));
  for (const d of [COLLECTION_DESCRIPTION, 'My team calls', '', ' ', null]) assert.equal(describeNeeded(d), false, `${d}: the person's own, cleared ones too`);
  const ctx = setup();
  assert.equal(await ctx.rec.describeCollection(), true);
  assert.deepEqual(ctx.state.collectionPatches.map((p) => [p.path.startsWith('collection/'), p.body]), [[true, { description: COLLECTION_DESCRIPTION }]]);
  ctx.state.collectionDescription = 'My team calls';
  assert.equal(await ctx.rec.describeCollection(), false);
  assert.equal(ctx.state.collectionPatches.length, 1, 'the person\'s own stays');
  await ctx.rec.shutdown();
});

// Exercise Stop through capture's actual file events and stage reconciliation.
function pageCall(t, respond = () => Response.json({ id: 'one' })) {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  patchSettings(ctx.settingsFile, { summary: false });
  const requests = [], opened = [];
  ctx.account.owner = 'A';
  ctx.rec.d.auth.pageOwner = () => ctx.account.owner;
  ctx.rec.d.openReview = url => opened.push(url);
  ctx.rec.pages.fetch = async (url, init) => {
    requests.push({ method: init.method, url, owner: ctx.account.owner, type: JSON.parse(init.body || '{}').type, html: JSON.parse(init.body || '{}').content });
    return respond(requests.length);
  };
  return { ...ctx, requests, opened };
}

test('Quit waits for the durable ready page step, not later summary or coach updates', async t => {
  const patch = Promise.withResolvers();
  t.after(() => patch.resolve(Response.json({})));
  const ctx = pageCall(t, n => n === 2 ? patch.promise : Response.json({ id: 'one' }));
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  c.fileReady();
  await until(() => relays(c).length);
  await menu.quit();
  c.delivered();
  await until(() => ctx.requests.length === 2);
  assert.equal(infoOf(m.dir).export.status, 'ready');
  assert.match(ctx.requests[1].html, /<video/);
  assert.deepEqual(menu.exits, []);
  menu.advance(120_000);
  assert.equal(infoOf(m.dir).page_step, 'uploading');
  assert.deepEqual(menu.events, ['hidden']);
  assert.deepEqual(ctx.rec.notReady(), [m.id]);
  assert.ok(menu.post({ when_idle: true }).busy);
  assert.ok(menu.post({ when_idle: true, installer: true }).ok, 'it goes on at the next launch');
  ctx.rec.summaryJobs.set(m.id, Promise.resolve());
  ctx.rec.reviewJobs.set(m.id, Promise.resolve());
  ctx.rec.rerenderReview(m.id);
  patch.resolve(Response.json({}));
  await until(() => menu.exits.length);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.deepEqual(menu.exits, ['quit']);
  assert.equal(menu.notices.length, 1);
  assert.equal(taken(c).length, 1);
});

for (const limited of [false, true]) {
  test(`a locked ${limited ? '429' : 'ready'} acknowledgement retries only the local page commit`, async t => {
    const times = [];
    const ctx = pageCall(t, n => {
      times.push(Date.now());
      return limited && n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' });
    });
    ctx.rec.pages.rateLimit = 350;
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    const file = path.join(m.dir, 'info.json');
    const write = store.writeJson;
    const attempts = [];
    let locked = true;
    t.mock.method(store, 'writeJson', (dest, data, ...args) => {
      if (dest === file && locked && (limited ? data.page_pending?.status === 'rate_limited' : /^ready:/.test(data.page_step))) {
        attempts.push(data.page_pending?.retryAt);
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(dest, data, ...args);
    });
    c.fileReady();
    await until(() => relays(c).length);
    c.delivered();
    const menu = quitMenu(ctx.rec);
    await menu.quit();
    await until(() => attempts.length);
    menu.advance();
    assert.deepEqual(menu.exits, []);
    assert.deepEqual(ctx.rec.notReady({ forQuit: true }), [m.id]);
    await until(() => attempts.length >= 2);
    locked = false;
    if (limited) {
      await ctx.rec.shutdown();
      assert.equal(taken(c).length, 1); // before the next launch's capture, which knows no file of this one
      const deadline = infoOf(m.dir).page_pending.retryAt;
      assert.equal(deadline, attempts[0]);
      const { rec } = setup({ dataDir: ctx.dataDir });
      t.after(() => rec.shutdown());
      rec.d.auth.pageOwner = () => 'A';
      rec.pages.fetch = ctx.rec.pages.fetch;
      rec.resumeExportPolls();
      await until(() => /^ready:/.test(infoOf(m.dir).page_step));
      assert.ok(times[2] >= deadline);
    } else {
      await until(() => menu.exits.length);
      assert.match(infoOf(m.dir).page_step, /^ready:/);
      assert.equal(menu.notices.length, 1);
      assert.equal(taken(c).length, 1);
    }
    assert.deepEqual(ctx.requests.map(r => r.method), limited ? ['POST', 'PATCH', 'PATCH'] : ['POST', 'PATCH']);
  });
}

for (const limited of [false, true]) {
  test(`a ${limited ? '429' : 'ready PATCH'} acknowledgement survives a meeting lock through exit`, async t => {
    const ctx = pageCall(t, n => limited && n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.rateLimit = 5000;
    const file = path.join(m.dir, 'info.json');
    const write = store.writeJson;
    let locked = true, blocked = 0, deadline;
    t.mock.method(store, 'writeJson', (dest, info, ...args) => {
      if (locked && dest === file && (limited ? info.page_pending?.status === 'rate_limited' : /^ready:/.test(info.page_step))) {
        deadline ??= info.page_pending?.retryAt;
        blocked++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(dest, info, ...args);
    });
    c.fileReady();
    c.delivered();
    await until(() => blocked > 0);
    await ctx.rec.shutdown();
    locked = false;
    const { rec } = setup({ dataDir: ctx.dataDir });
    t.after(() => rec.shutdown());
    rec.d.auth.pageOwner = () => 'A';
    rec.pages.fetch = ctx.rec.pages.fetch;
    const original = infoOf(m.dir);
    const ack = store.readJson(path.join(m.dir, 'page-ack.json'));
    assert.equal(ack.page_id, 'one');
    assert.equal(ack.method, 'PATCH');
    if (limited) assert.equal(ack.retryAt, deadline);
    else assert.ok(ack.playback);
    for (const change of [{ page_owner: 'B' }, { shared_page: { id: 'different' } }]) {
      store.writeJson(file, { ...original, ...change });
      assert.deepEqual(rec.pages.readForResume(m.id), { ...original, ...change });
    }
    store.writeJson(file, original);
    await rec.pages.update(m.id, { immediate: true });
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
    if (limited) {
      assert.ok(deadline > Date.now());
      assert.equal(infoOf(m.dir).page_pending.retryAt, deadline);
    } else assert.match(infoOf(m.dir).page_step, /^ready:/);
  });
}

test('a legacy ready step without a stream needs a confirmed playback link once', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  ctx.rec.pages.delay = 60_000;
  c.fileReady();
  c.delivered({ streamUrl: null, playerUrl: supportedPlayer });
  await ctx.rec.shutdown();
  const legacy = infoOf(m.dir);
  legacy.page_step = 'ready:none:none';
  delete legacy.page_pending;
  delete legacy.page_playback_version;
  store.writeJson(path.join(m.dir, 'info.json'), legacy);
  const write = store.writeJson;
  let faults = 0;
  t.mock.method(store, 'writeJson', (file, info, ...args) => {
    if (faults < 2 && file === path.join(m.dir, 'info.json') && info.page_playback_version === 0) {
      faults++;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return write(file, info, ...args);
  });
  t.mock.method(R, 'renderSharedHtml', () => `<a href="${supportedPlayer}" data-player="listen">Listen to the recording</a>`);
  for (let launch = 0; launch < 2; launch++) {
    const { rec } = setup({ dataDir: ctx.dataDir });
    rec.d.auth.pageOwner = () => 'A';
    rec.pages.fetch = ctx.rec.pages.fetch;
    rec.resumeExportPolls();
    try {
      assert.deepEqual(rec.notReady({ forQuit: true }), launch ? [] : [m.id]);
      await until(() => !rec.notReady({ forQuit: true }).length);
      assert.equal(faults, 2);
      assert.ok(infoOf(m.dir).page_playback_version);
      await rec.pages.update(m.id, { immediate: true });
      assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
    } finally {
      await rec.shutdown();
    }
  }
});

for (const repair of [true, false]) {
  test(`Quit requires one confirmed page update for legacy playback (${repair ? 'settings link repaired' : 'stream already present'})`, async t => {
    const patch = Promise.withResolvers();
    t.after(() => patch.resolve(Response.json({})));
    const ctx = pageCall(t, n => n === 2 ? patch.promise : Response.json({ id: 'one' }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.delay = 60_000;
    c.fileReady();
    await until(() => relays(c).length);
    c.delivered({ streamUrl: repair ? null : validStream, playerUrl: supportedPlayer });
    await ctx.rec.shutdown();
    const legacy = infoOf(m.dir);
    assert.ok(legacy.export.video_id);
    legacy.page_step = 'ready:none:none';
    if (repair) legacy.export.player_url = 'https://console.videodb.io/settings';
    delete legacy.page_pending;
    delete legacy.page_playback_version;
    const file = path.join(m.dir, 'info.json');
    store.writeJson(file, legacy);
    const write = store.writeJson;
    let faults = 0;
    t.mock.method(store, 'writeJson', (dest, info, ...args) => {
      if (dest === file && info.page_playback_version === 0 && faults < 2) {
        throw Object.assign(new Error('busy'), { code: ++faults === 1 ? 'EAGAIN' : 'EBUSY' });
      }
      return write(dest, info, ...args);
    });
    for (let launch = 0; launch < 2; launch++) {
      const { rec, state } = setup({ dataDir: ctx.dataDir });
      t.after(() => rec.shutdown());
      rec.d.auth.pageOwner = () => 'A';
      rec.pages.fetch = ctx.rec.pages.fetch;
      state.video.playerUrl = supportedPlayer;
      state.video.streamUrl = validStream;
      rec.resumeExportPolls();
      const menu = quitMenu(rec);
      await menu.quit();
      if (!launch) {
        if (repair) assert.equal(infoOf(m.dir).export.player_url, legacy.export.player_url);
        await until(() => ctx.requests.length === 2 || menu.exits.length);
        menu.advance();
        assert.deepEqual(menu.exits, []);
        assert.equal(faults, 2);
        assert.equal(infoOf(m.dir).page_playback_version, 0);
        assertPlayable(m.dir, supportedPlayer);
        assert.match(ctx.requests[1].html, /<video/);
        assert.match(ctx.requests[1].url, /\/one$/);
        patch.resolve(Response.json({}));
        await until(() => menu.exits.length);
      } else {
        assert.deepEqual(menu.events, ['quit']);
        await rec.pages.update(m.id, { immediate: true });
      }
      assert.deepEqual(menu.exits, ['quit']);
      assert.equal(infoOf(m.dir).page_playback_version, 1);
      assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
      await rec.shutdown();
    }
  });
}

test('console settings cannot finish a recording or become its page playback link', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  ctx.state.video.playerUrl = 'https://console.videodb.io/settings';
  ctx.state.video.streamUrl = null;
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered({ playerUrl: ctx.state.video.playerUrl, streamUrl: null });
  await ctx.rec.checkExport(m.id);
  assert.equal(infoOf(m.dir).export.stage, 'linking');
  assert.deepEqual(menu.exits, []);
  ctx.state.video.playerUrl = supportedPlayer;
  ctx.state.video.streamUrl = validStream;
  await until(() => menu.exits.length);
  assertPlayable(m.dir, supportedPlayer);
  assert.ok(ctx.requests.every(r => !r.html.includes('href="https://console.videodb.io/settings"')));
  assert.equal(taken(c).length, 1);
});

for (const delayed of [false, true]) {
  test(`shutdown retains an accepted page across faults on both local writes (${delayed ? 'late reply' : 'immediate reply'})`, async t => {
    const create = Promise.withResolvers();
    const ctx = pageCall(t, n => n === 1 ? create.promise : Response.json({ id: 'duplicate' }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_pending?.post_in_flight);
    c.fileReady();
    c.delivered();
    const write = store.writeJson, append = store.appendJsonLine;
    let writes = 0, acknowledgements = 0, receipts = 0, lockedUntil = 0;
    // The disk is busy for 55 ms from the first write, however long the reply took to get there.
    const locked = () => performance.now() < (lockedUntil ||= performance.now() + 55);
    const busy = code => Object.assign(new Error('busy'), { code });
    t.mock.method(store, 'writeJson', (file, data, ...args) => {
      if (file === path.join(m.dir, 'page-ack.json')) {
        acknowledgements++;
        if (delayed ? locked() : acknowledgements === 1) throw busy('EAGAIN');
      }
      if (file === path.join(m.dir, 'info.json') && data.shared_page) {
        writes++;
        if (delayed ? locked() : writes === 1) throw busy(delayed ? 'EAGAIN' : 'EBUSY');
      }
      return write(file, data, ...args);
    });
    t.mock.method(store, 'appendJsonLine', (file, data) => {
      if (data.t === 'page_created') {
        receipts++;
        if (delayed ? locked() : receipts === 1) throw busy('EAGAIN');
      }
      return append(file, data);
    });
    const closing = ctx.rec.shutdown();
    await until(() => ctx.rec.pages.closed);
    if (delayed) await tick(1150); // The initial close grace elapsed while the server held the request.
    create.resolve(Response.json({ id: 'accepted' }));
    await closing;
    assert.ok(writes && receipts);
    assert.ok(acknowledgements >= 2);
    assert.equal(store.readJson(path.join(m.dir, 'page-ack.json')).page_id, 'accepted');
    if (delayed) await tick(60); // Relaunch with the disk available even if shutdown returned early.
    const { rec } = setup({ dataDir: ctx.dataDir });
    t.after(() => rec.shutdown());
    rec.d.auth.pageOwner = () => 'A';
    rec.pages.fetch = ctx.rec.pages.fetch;
    rec.resumeExportPolls();
    const copy = await rec.copyCallPage(m.id);
    assert.equal(ctx.requests.filter(r => r.method === 'POST').length, 1);
    assert.match(copy.page.url, /\/accepted$/);
    assert.equal(infoOf(m.dir).shared_page.id, 'accepted');
    await until(() => /^ready:/.test(infoOf(m.dir).page_step));
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
    assert.match(ctx.requests[1].url, /\/accepted$/);
  });
}

test('a page acknowledgement cannot extend the remaining teardown budget', async t => {
  const create = Promise.withResolvers();
  const ctx = pageCall(t, () => create.promise);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.post_in_flight);
  c.fileReady();
  c.delivered();
  const write = store.writeJson;
  t.mock.method(store, 'writeJson', (file, data, ...args) => {
    if (file === path.join(m.dir, 'info.json') && data.shared_page) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return write(file, data, ...args);
  });
  const deadline = performance.now() + 250;
  const closing = ctx.rec.shutdown({ deadline });
  await until(() => ctx.rec.pages.closed);
  await tick(75);
  create.resolve(Response.json({ id: 'accepted' }));
  await closing;
  assert.ok(performance.now() < deadline + 350, 'no fresh second beyond the teardown deadline');
  assert.equal(eventsIn(m.dir).find(e => e.t === 'page_created')?.page_id, 'accepted');
  assert.equal(ctx.requests.length, 1);
});

test('a stream on disk cannot acknowledge a page with no rendered playback', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  const render = t.mock.method(R, 'renderSharedHtml', () => '<div></div>');
  ctx.rec.pages.retry = 100;
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered({ streamUrl: validStream, playerUrl: supportedPlayer });
  await until(() => ctx.rec.pages.jobs.get(m.id)?.retryAt || menu.exits.length);
  assert.deepEqual(menu.exits, []);
  assert.equal(ctx.requests.length, 1);
  render.mock.restore();
  await until(() => menu.exits.length);
  assert.equal(infoOf(m.dir).page_playback_version, 1);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
});

test('a player-only page holds Quit until the shared renderer provides playback', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  let fallback = false;
  const player = 'https://player.videodb.io/watch?v=one';
  t.mock.method(R, 'renderSharedHtml', model => {
    assert.equal(model.recording.playerUrl, player);
    return fallback ? `<a href="${player}" data-player="listen">Listen to the recording</a>` : '<div></div>';
  });
  ctx.rec.pages.retry = 100;
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered({ streamUrl: null, playerUrl: player });
  await until(() => ctx.rec.pages.jobs.get(m.id)?.retryAt || ctx.requests.length > 1);
  menu.advance();
  assert.deepEqual(menu.exits, []);
  assert.equal(ctx.requests.length, 1);
  assert.equal(infoOf(m.dir).page_step, 'uploading');
  fallback = true;
  await until(() => menu.exits.length);
  assert.match(ctx.requests[1].html, /data-player="listen"/);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.equal(taken(c).length, 1);
});

test('Quit after local readiness waits through a rate limit and updates the same page', async t => {
  const ctx = pageCall(t, n => n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' }));
  ctx.rec.pages.rateLimit = 200;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  c.delivered();
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  await until(() => infoOf(m.dir).page_pending?.status === 'rate_limited');
  menu.advance();
  assert.deepEqual(menu.events, ['hidden']);
  await until(() => menu.exits.length);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
  assert.equal(ctx.requests[1].url, ctx.requests[2].url);
  assert.equal(menu.notices.length, 1);
});

for (const [reason, message] of [
  ['missing', 'Your recording is ready. Call.md will check its call page again next time it opens.'],
  ['invalid', 'Your recording is ready. Its call page will finish when you next open Call.md.'],
  ['signed_out', 'Your recording is ready. Sign in to Call.md to finish its call page.'],
  ['uncertain', 'Your recording is ready. Choose Copy page link in Calls to finish its call page.'],
]) {
  test(`Quit releases once and preserves page work when the page is ${reason}`, async t => {
    const ctx = pageCall(t, n => {
      if (reason === 'uncertain') throw new Error('reply lost');
      return n === 1 ? Response.json({ id: 'one' }) : new Response(null, { status: reason === 'invalid' ? 400 : 404 });
    });
    const { m, c } = await recordAndStop(ctx);
    await until(() => reason === 'uncertain' ? infoOf(m.dir).page_pending?.status === 'uncertain' : infoOf(m.dir).page_step === 'uploading');
    const menu = quitMenu(ctx.rec);
    c.fileReady();
    await until(() => relays(c).length);
    await menu.quit();
    if (reason === 'signed_out') ctx.account.signedIn = false;
    c.delivered();
    await until(() => menu.exits.length);
    menu.checkQuit();
    assert.deepEqual(menu.exits, ['quit']);
    assert.deepEqual(menu.notices.map(n => n.body), ['Call.md closes once your recording is ready.', message]);
    assert.ok(!ctx.notes.some(n => n.body.startsWith('Recording ready to play')));
    assert.equal(menu.notices[1].row, m.id);
    menu.notices[1].onClick();
    assert.deepEqual(menu.rows, [m.id]);
    assert.ok(infoOf(m.dir).page_pending);
    assert.equal(infoOf(m.dir).export.status, 'ready');
    assert.equal(ctx.requests.length, ['missing', 'invalid'].includes(reason) ? 2 : 1);
  });
}

for (const playerOnly of [false, true]) {
  test(`relaunch updates a waiting page without new media work (${playerOnly ? 'player only' : 'stream'})`, async t => {
    const ctx = pageCall(t);
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.delay = 60_000;
    c.fileReady();
    c.delivered(playerOnly ? { streamUrl: null } : {});
    await ctx.rec.shutdown();
    const before = infoOf(m.dir);
    assert.equal(before.page_step, 'uploading');
    assert.ok(before.page_pending);
    assert.equal(before.export.status, 'ready');
    // A pending page alone must never trigger player repair or recreate the media.
    const again = setup({ dataDir: ctx.dataDir });
    t.after(() => again.rec.shutdown());
    again.rec.d.auth.pageOwner = () => 'A';
    again.rec.pages.fetch = ctx.rec.pages.fetch;
    again.rec.pages.retry = 100;
    again.rec.pages.resumeGap = 0;
    again.rec.resumeExportPolls();
    const menu = quitMenu(again.rec);
    await menu.quit();
    assert.deepEqual(menu.events, ['hidden']);
    // Without a rendered player link the page must remain pending. A later
    // stream can satisfy it without another export or capture.
    let expectedExport = before.export;
    if (playerOnly) {
      await until(() => menu.exits.length || again.rec.pages.jobs.get(m.id)?.retryAt);
      if (!menu.exits.length) {
        assert.equal(ctx.requests.length, 1);
        assert.equal(infoOf(m.dir).page_step, 'uploading');
        assert.deepEqual(again.rec.notReady({ forQuit: true }), [m.id]);
        const saved = infoOf(m.dir);
        expectedExport = { ...before.export, stream_url: 'https://stream.example/late.m3u8' };
        saved.export = expectedExport;
        store.writeJson(path.join(m.dir, 'info.json'), saved);
      }
    }
    await until(() => menu.exits.length);
    const after = infoOf(m.dir);
    assert.match(after.page_step, /^ready:/);
    assert.ok(!after.page_pending);
    assert.equal(after.shared_page.id, before.shared_page.id);
    assert.deepEqual(after.export, expectedExport);
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
    assert.match(ctx.requests[1].html, after.export.stream_url ? /<video/ : /<a [^>]*data-player=/);
    assert.deepEqual([FakeCaptureClient.instances.length, again.state.exportCalls.length, again.state.renders.length, again.state.uploads.length], [0, 0, 0, 0]);
  });
}

for (const when of ['before dispatch', 'during backoff', 'before the signed-out attempt']) {
  test(`Quit after signing back in waits for the recording page ${when}`, async t => {
    const patch = Promise.withResolvers();
    const limited = when === 'during backoff';
    const ctx = pageCall(t, n => {
      if (n === 1) return Response.json({ id: 'one' });
      if (limited && n === 2) return new Response(null, { status: 429 });
      return patch.promise;
    });
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.delay = 60_000;
    c.fileReady();
    c.delivered();
    await ctx.rec.shutdown();
    const { rec, account } = setup({ dataDir: ctx.dataDir, signedIn: false });
    t.after(async () => { patch.resolve(Response.json({})); await rec.shutdown(); });
    rec.d.auth.pageOwner = () => account.signedIn ? 'A' : null;
    rec.pages.fetch = ctx.rec.pages.fetch;
    rec.pages.rateLimit = 200;
    rec.pages.resumeGap = 0;
    rec.resumeExportPolls();
    if (when !== 'before the signed-out attempt') await until(() => infoOf(m.dir).page_pending?.status === 'signed_out');
    assert.deepEqual(rec.notReady({ forQuit: true }), []);
    const menu = quitMenu(rec);
    account.signedIn = true;
    rec.pages.signedIn();
    if (limited) await until(() => infoOf(m.dir).page_pending?.status === 'rate_limited');
    assert.equal(ctx.requests.length, limited ? 2 : 1);
    await menu.quit();
    assert.deepEqual(menu.events, ['hidden']);
    assert.deepEqual(rec.notReady({ forQuit: true }), [m.id]);
    await until(() => ctx.requests.length === (limited ? 3 : 2));
    menu.advance();
    assert.deepEqual(menu.exits, []);
    assert.equal(infoOf(m.dir).page_step, 'uploading');
    patch.resolve(Response.json({}));
    await until(() => menu.exits.length);
    assert.deepEqual(menu.exits, ['quit']);
    assert.match(infoOf(m.dir).page_step, /^ready:/);
    assert.ok(!infoOf(m.dir).page_pending);
    assert.ok(ctx.requests.slice(1).every(r => r.method === 'PATCH' && r.url === ctx.requests[1].url));
  });
}

// Inject at a particular transition, without depending on source line numbers or counting test reads.
function failMeetingRead(t, dir, match, code = 'EAGAIN', times = 1) {
  const read = fs.readFileSync;
  const file = path.join(dir, 'info.json');
  let failures = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file && failures < times && match(new Error().stack)) {
      failures++;
      throw Object.assign(new Error('temporary read error'), { code });
    }
    return read(name, ...args);
  });
  return () => failures;
}

for (const site of ['boot', 'update', 'sign-in during update', 'sign-in', 'state', 'dispatch', 'credential', 'rate limit', 'success', 'Quit tick']) {
  test(`a temporary meeting read failure at ${site} cannot drop the resumed page`, async t => {
    const ctx = pageCall(t, n => n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.delay = 60_000;
    c.fileReady();
    c.delivered();
    await ctx.rec.shutdown();

    const login = ['sign-in during update', 'sign-in', 'state'].includes(site);
    const { rec, account } = setup({ dataDir: ctx.dataDir, signedIn: !login });
    t.after(() => rec.shutdown());
    rec.d.auth.pageOwner = () => account.signedIn ? 'A' : null;
    rec.pages.fetch = ctx.rec.pages.fetch;
    rec.pages.rateLimit = 100;
    rec.pages.resumeGap = 0;
    let dispatched = false;
    const failures = failMeetingRead(t, m.dir, stack => {
      const n = ctx.requests.length;
      if (site === 'boot') return stack.includes('Recorder.resumeCall');
      if (site === 'update' || site === 'sign-in during update') return stack.includes('PageQueue.update');
      if (site === 'sign-in') return stack.includes('PageQueue.signedIn');
      if (site === 'state') return stack.includes('PageQueue.state') && account.signedIn;
      if (site === 'Quit tick') return stack.includes('Recorder.checkRecordingPage') && !stack.includes('pageChanged');
      if (site === 'dispatch') return n === 2 && stack.includes('PageQueue.run');
      if (site === 'credential') return n === 2 && stack.includes('PageQueue.send');
      if (site === 'rate limit') return n === 2 && stack.includes('pages.js') && !dispatched;
      return n === 3 && stack.includes('pages.js');
    });
    rec.resumeExportPolls();
    if (login) {
      if (site !== 'sign-in during update') await until(() => infoOf(m.dir).page_pending?.status === 'signed_out');
      assert.deepEqual(rec.notReady({ forQuit: true }), []);
      account.signedIn = true;
      rec.pages.signedIn();
    }
    const menu = quitMenu(rec);
    assert.deepEqual(rec.notReady({ forQuit: true }), [m.id]);
    await menu.quit();
    assert.deepEqual(menu.events, ['hidden']);
    await until(() => infoOf(m.dir).page_pending?.status === 'rate_limited', 1000, 'rate limit saved');
    dispatched = true;
    menu.advance();
    assert.deepEqual(menu.exits, []);
    await until(() => menu.exits.length, 1500, 'ready update');
    assert.equal(failures(), 1);
    assert.match(infoOf(m.dir).page_step, /^ready:/);
    assert.ok(!infoOf(m.dir).page_pending);
    assert.deepEqual(menu.exits, ['quit']);
    assert.equal(menu.notices.length, 1);
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
    assert.equal(ctx.requests[1].url, ctx.requests[2].url);
    assert.match(ctx.requests[2].html, /<video/);
  });
}

for (const permanent of [false, true]) {
  test(`an accepted page survives a lock ${permanent ? 'through shutdown' : 'cleared before shutdown'}`, async t => {
    const create = Promise.withResolvers();
    const ctx = pageCall(t, n => n === 1 ? create.promise : Response.json({}));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_pending?.post_in_flight);
    c.fileReady();
    c.delivered();
    await until(() => infoOf(m.dir).export.status === 'ready');
    let locked = true;
    const since = Date.now();
    const failures = failMeetingRead(t, m.dir, () => locked && (permanent || Date.now() - since < 1450), 'EBUSY', Infinity);
    create.resolve(Response.json({ id: 'accepted' }));
    await tick(1530);
    assert.ok(failures() >= 8);
    if (!permanent) assert.ok(infoOf(m.dir).page_pending.post_in_flight);
    const closing = Date.now();
    await ctx.rec.shutdown();
    assert.ok(Date.now() - closing < 2000, 'shutdown is bounded even with a permanent lock');
    locked = false;
    if (!permanent) assert.equal(infoOf(m.dir).shared_page?.id, 'accepted');
    else {
      const file = path.join(m.dir, 'info.json');
      const saved = infoOf(m.dir);
      const receipt = eventsIn(m.dir).find(event => event.t === 'page_created');
      assert.equal(receipt?.page_id, 'accepted', 'the accepted ID survives a lock through exit');
      assert.ok(Date.now() - closing >= 950, 'grace starts at close even after a long preceding lock');
      // Even the same meeting cannot reuse a receipt for a different owner or attempt.
      for (const changed of [{ page_owner: 'B' }, { page_pending: { post_in_flight: true, post_id: 'later' } }]) {
        store.writeJson(file, { ...saved, ...changed });
        assert.equal(ctx.rec.pages.readForResume(m.id).shared_page, undefined);
      }
      store.writeJson(file, saved);
    }
    assert.equal(ctx.requests.length, 1);

    const { rec } = setup({ dataDir: ctx.dataDir });
    t.after(() => rec.shutdown());
    rec.d.auth.pageOwner = () => 'A';
    rec.pages.fetch = ctx.rec.pages.fetch;
    rec.resumeExportPolls();
    await until(() => /^ready:/.test(infoOf(m.dir).page_step), 2000, 'ready on the original page');
    assert.equal(infoOf(m.dir).shared_page.id, 'accepted');
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
    assert.match(ctx.requests[1].url, /\/accepted$/);
  });
}

for (const production of [false, true]) {
  test(`overlapping page reads respect the stored ${production ? '60 s' : '600 ms'} rate limit`, async t => {
    const attempts = [];
    const ctx = pageCall(t, n => {
      if (n > 1) attempts.push(Date.now());
      return n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' });
    });
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    const pages = ctx.rec.pages;
    pages.delay = production ? 500 : 15;
    pages.rateLimit = production ? 60_000 : 600;
    c.fileReady();
    c.delivered();
    await until(() => infoOf(m.dir).export.status === 'ready');
    // Drive real queue timers with a virtual clock, including the full production deadline.
    const advance = async ms => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    };
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    try {
      ctx.rec.rerenderReview(m.id);
      const start = Date.now() + pages.delay;
      const failures = failMeetingRead(t, m.dir, s => s.includes('at readInfo (') && Date.now() >= start &&
        Date.now() < start + (production ? 690 : 31), 'EBUSY', Infinity);
      await advance(pages.delay);
      for (const ms of production ? [10, 20, 40, 80, 160, 320, 80] : [10, 20, 1]) await advance(ms);
      assert.equal(failures(), production ? 7 : 3);
      assert.equal(Date.now() - start, production ? 710 : 31);
      ctx.rec.rerenderReview(m.id);
      await advance(pages.delay);
      const { retryAt } = infoOf(m.dir).page_pending;
      assert.equal(retryAt, attempts[0] + pages.rateLimit);
      await advance(start + (production ? 1270 : 70) - Date.now());
      await advance(retryAt - Date.now() - 1);
      assert.equal(attempts.length, 1, 'no stale dispatch before the persisted deadline');
      await advance(1);
      assert.deepEqual(attempts, [retryAt - pages.rateLimit, retryAt]);
      assert.match(infoOf(m.dir).page_step, /^ready:/);
    } finally {
      t.mock.timers.reset();
    }
  });
}

test('two clicks during a delayed manual recovery share one creation and the same URL', async t => {
  const recovery = Promise.withResolvers();
  const ctx = pageCall(t, n => {
    if (n === 1) throw new Error('lost reply');
    return n === 2 ? recovery.promise : Response.json({ id: 'duplicate' });
  });
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.status === 'uncertain');
  c.fileReady();
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  const failures = failMeetingRead(t, m.dir, s => s.includes('PageQueue.run') || s.includes('at readInfo (') && !s.includes('Object.withInfo'), 'EBUSY', 4);
  ctx.rec.pages.delay = 500;
  const first = ctx.rec.copyCallPage(m.id);
  await until(() => failures() === 4);
  const second = ctx.rec.copyCallPage(m.id);
  await until(() => ctx.requests.length === 2);
  ctx.rec.rerenderReview(m.id);
  recovery.resolve(Response.json({ id: 'accepted' }));
  const copies = await Promise.all([first, second]);
  await until(() => !infoOf(m.dir).page_pending);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'POST']);
  assert.equal(infoOf(m.dir).shared_page.id, 'accepted');
  assert.match(copies[0].page.url, /\/accepted$/);
  assert.equal(copies[1].page.url, copies[0].page.url);
});

for (const change of ['accepted', 'another attempt']) {
  test(`delayed manual recovery rechecks the original hold after a credential wait: ${change}`, async t => {
    const ctx = pageCall(t, n => {
      if (n === 1) throw new Error('lost reply');
      return Response.json({ id: 'duplicate' });
    });
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_pending?.status === 'uncertain');
    c.fileReady();
    c.delivered();
    await until(() => infoOf(m.dir).export.status === 'ready');
    const key = Promise.withResolvers();
    ctx.rec.d.auth.credential = () => key.promise;
    const copy = ctx.rec.copyCallPage(m.id);
    await until(() => Boolean(ctx.rec.pages.jobs.get(m.id)?.running));
    const latest = infoOf(m.dir);
    if (change === 'accepted') {
      latest.shared_page = { id: 'accepted' };
      latest.page_step = 'ready:none:none';
      delete latest.page_pending;
    } else {
      latest.page_pending = { status: 'uncertain', post_id: 'newer' };
    }
    store.writeJson(path.join(m.dir, 'info.json'), latest);
    key.resolve('key-123');
    const reply = await copy;
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST']);
    if (change === 'accepted') assert.match(reply.page.url, /\/accepted$/);
    else assert.equal(reply.status, 'uncertain');
    assert.deepEqual(infoOf(m.dir).page_pending, latest.page_pending);
    assert.deepEqual(infoOf(m.dir).shared_page, latest.shared_page);
  });
}

test('local contention after a successful creation preserves its reply without repeating the request', async t => {
  const create = Promise.withResolvers();
  const ctx = pageCall(t, n => n === 1 ? create.promise : Response.json({}));
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.post_in_flight);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.fileReady();
  c.delivered();
  const failures = failMeetingRead(t, m.dir, s => s.includes('pages.js'), 'EBUSY', 3);
  create.resolve(Response.json({ id: 'original' }));
  await until(() => failures() > 0);
  menu.advance();
  assert.deepEqual(menu.exits, []);
  await until(() => menu.exits.length);
  assert.equal(failures(), 3);
  assert.equal(menu.notices.length, 1);
  assert.equal(infoOf(m.dir).shared_page.id, 'original');
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
  assert.match(ctx.requests[1].url, /\/original$/);
});

test('a temporary meeting read failure at delivery preserves the result and the shared snapshot', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.fileReady();
  await until(() => relays(c).length);
  const failures = failMeetingRead(t, m.dir, stack => stack.includes('Recorder.recordingReady') || stack.includes('Recorder.deliveryReady'), 'EMFILE', 2);
  const load = R.loadMeeting;
  let verified = false;
  t.mock.method(R, 'loadMeeting', (dir, snapshot) => {
    if (dir === m.dir && snapshot?.export?.status === 'ready') verified = true;
    return load(dir, snapshot);
  });
  c.delivered();
  menu.advance();
  assert.deepEqual(menu.exits, []);
  await until(() => menu.exits.length);
  assert.equal(failures(), 2);
  assert.equal(verified, true);
  assert.equal(taken(c).length, 1);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
});

test('the page owner check for credential renewal waits for a busy meeting file', async t => {
  const ctx = pageCall(t, n => n === 2 ? new Response(null, { status: 401 }) : Response.json({ id: 'one' }));
  ctx.rec.pages.retry = 40;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  let renewals = 0;
  const credential = ctx.rec.d.auth.credential;
  ctx.rec.d.auth.credential = async options => {
    if (options?.refresh) renewals++;
    return credential(options);
  };
  const failures = failMeetingRead(t, m.dir, stack => ctx.requests.length === 2 && stack.includes('PageQueue.send'));
  c.fileReady();
  c.delivered();
  await until(() => menu.exits.length);
  assert.equal(failures(), 1);
  assert.equal(renewals, 1);
  assert.equal(menu.notices.length, 1);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
});

test('a delayed credential read rechecks the account before sending the page', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  const failures = failMeetingRead(t, m.dir, stack => {
    if (!stack.includes('PageQueue.send')) return false;
    ctx.account.owner = 'B';
    return true;
  });
  c.fileReady();
  c.delivered();
  await until(() => menu.exits.length);
  assert.equal(failures(), 1);
  assert.equal(ctx.requests.length, 1);
  assert.equal(infoOf(m.dir).page_step, 'uploading');
  assert.ok(infoOf(m.dir).page_pending);
  assert.equal(menu.notices[1].body, 'Your recording is ready. Sign in to Call.md to finish its call page.');
});

test('a local read error after a lost creation reply still forbids automatic creation', async t => {
  const create = Promise.withResolvers();
  const ctx = pageCall(t, () => create.promise);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.post_in_flight);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.fileReady();
  c.delivered();
  const failures = failMeetingRead(t, m.dir, s => s.includes('pages.js'));
  create.reject(new Error('lost reply'));
  await until(() => menu.exits.length);
  assert.equal(failures(), 1);
  assert.equal(infoOf(m.dir).page_pending.status, 'uncertain');
  assert.equal(menu.notices[1].body, 'Your recording is ready. Choose Copy page link in Calls to finish its call page.');
  ctx.rec.pages.signedIn();
  ctx.rec.rerenderReview(m.id);
  await tick(50);
  assert.equal(ctx.requests.length, 1);
});

for (const phase of ['initial', 'before request', 'after response']) {
  test(`a temporary meeting read failure during page removal (${phase}) never duplicates a request`, async t => {
    const ctx = pageCall(t);
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    c.fileReady();
    c.delivered();
    await until(() => /^ready:/.test(infoOf(m.dir).page_step));
    const failures = failMeetingRead(t, m.dir, stack => {
      if (phase === 'initial') return stack.includes('PageQueue.remove (');
      if (phase === 'before request') return stack.includes('PageQueue.removeOwned') && ctx.requests.length === 2;
      return ctx.requests.length === 3;
    });
    assert.equal((await ctx.rec.unsharePage({ meeting: m.id })).ok, true);
    assert.equal(failures(), 1);
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'DELETE']);
    assert.ok(infoOf(m.dir).page_removed);
  });
}

test('shutdown finishes a received page removal through local write contention', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => /^ready:/.test(infoOf(m.dir).page_step));
  let faults = 0;
  const write = store.writeJson;
  t.mock.method(store, 'writeJson', (dest, info, ...args) => {
    if (dest === ctx.rec.pages.file(m.id) && info.page_removed && faults < 3) {
      faults++;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return write(dest, info, ...args);
  });
  const removing = ctx.rec.unsharePage({ meeting: m.id });
  await until(() => faults);
  await ctx.rec.shutdown();
  assert.ok(infoOf(m.dir).page_removed);
  assert.equal((await removing).ok, true);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'DELETE']);
});

test('Quit keeps waiting after a transient page read error during backoff', async t => {
  const ctx = pageCall(t, n => n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' }));
  ctx.rec.pages.rateLimit = 200;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.fileReady();
  c.delivered();
  await until(() => infoOf(m.dir).page_pending?.status === 'rate_limited');
  const read = fs.readFileSync;
  let failed = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (!failed && file === path.join(m.dir, 'info.json')) {
      failed = true;
      throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
    }
    return read(file, ...args);
  });
  menu.advance(2000);
  assert.ok(failed);
  assert.deepEqual(menu.exits, []);
  menu.advance(2000);
  assert.deepEqual(ctx.rec.notReady(), [m.id]);
  await until(() => menu.exits.length);
  assert.equal(menu.notices.length, 1);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
});

test('Quit waits for a page held back by another program, then closes with the whole page sent', async t => {
  const ctx = pageCall(t);
  ctx.rec.pages.retry = 50;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading' && !ctx.rec.pages.hasWork(m.id));
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  const read = fs.readFileSync;
  let held = true;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (held && file === path.join(m.dir, 'events.jsonl')) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return read(file, ...args);
  });
  c.fileReady();
  c.delivered();
  await until(() => infoOf(m.dir).page_pending?.status === 'busy');
  menu.advance(4000);
  assert.deepEqual(menu.exits, []);
  assert.ok(!ctx.requests.some((r) => /<video/.test(r.html)));
  held = false;
  await until(() => /^ready:/.test(infoOf(m.dir).page_step), 2000, 'the page');
  menu.advance(4000);
  assert.equal(menu.exits.length, 1);
  assert.match(ctx.requests.at(-1).html, /<video/);
});

for (const scenario of ['delayed creation', 'existing page', 'relaunch']) {
  test(`a single failed coach write cannot lose the ready page update on ${scenario}`, async t => {
    const create = Promise.withResolvers();
    const delayed = scenario !== 'existing page';
    const ctx = pageCall(t, n => n === 1 ? create.promise : Response.json({}));
    if (!delayed) create.resolve(Response.json({ id: 'one' }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => delayed ? infoOf(m.dir).page_pending?.post_in_flight : infoOf(m.dir).page_step === 'uploading');
    let failures = 0;
    const save = Gate.replace;
    t.mock.method(Gate, 'replace', (c, file, ...args) => {
      if (c.id === m.id && path.basename(file) === R.COACH_MD && !failures) {
        failures++;
        throw new Error('coach write failed');
      }
      return save(c, file, ...args);
    });
    let menu = quitMenu(ctx.rec);
    await menu.quit();
    if (scenario === 'relaunch') ctx.rec.pages.delay = 60_000;
    c.fileReady();
    c.delivered();
    create.resolve(Response.json({ id: 'one' }));
    await until(() => infoOf(m.dir).shared_page);
    assert.equal(failures, 1);
    assert.deepEqual(menu.exits, []);
    if (scenario === 'relaunch') {
      await ctx.rec.shutdown();
      const saved = infoOf(m.dir);
      assert.equal(saved.page_step, 'uploading');
      assert.ok(saved.page_pending);
      // Also recover an older version's stale acknowledgement that cleared the marker.
      delete saved.page_pending;
      store.writeJson(path.join(m.dir, 'info.json'), saved);
      const { rec } = setup({ dataDir: ctx.dataDir });
      t.after(() => rec.shutdown());
      rec.d.auth.pageOwner = () => 'A';
      rec.pages.fetch = ctx.rec.pages.fetch;
      rec.resumeExportPolls();
      menu = quitMenu(rec);
      await menu.quit();
    }
    await until(() => menu.exits.length);
    assert.equal(menu.notices.length, 1);
    assert.match(infoOf(m.dir).page_step, /^ready:/);
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
    assert.match(ctx.requests[1].html, /<video/);
  });
}

test('real shutdown protects the pending creation reply and saves its page ID', async t => {
  const create = Promise.withResolvers();
  const ctx = pageCall(t, () => create.promise);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.post_in_flight);
  c.fileReady();
  c.delivered();
  let exited = false;
  const shutdown = ctx.rec.shutdown().then(() => { exited = true; });
  try {
    await until(() => ctx.rec.pages.closed);
    await tick(10);
    assert.equal(exited, false);
  } finally {
    create.resolve(Response.json({ id: 'one' }));
    await shutdown;
  }
  const saved = infoOf(m.dir);
  assert.equal(saved.shared_page.id, 'one');
  assert.ok(saved.page_pending && !saved.page_pending.post_in_flight);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST']);
});

test('a late optional PATCH preserves its 429 while another page keeps shutdown open', async t => {
  const patch = Promise.withResolvers(), create = Promise.withResolvers();
  const ctx = pageCall(t, n => n === 3 ? patch.promise : n === 4 ? create.promise : Response.json({ id: 'one' }));
  t.after(() => create.resolve(Response.json({ id: 'second' })));
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => infoOf(m.dir).page_step === 'ready:none:none');
  ctx.rec.pages.rateLimit = 5000;
  fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nFinal notes.');
  ctx.rec.rerenderReview(m.id);
  await until(() => ctx.requests.length === 3);
  const optional = ctx.rec.pages.jobs.get(m.id).running;
  const second = '2026-12-16-1001-another-call';
  const other = { ...infoOf(m.dir), meeting_id: second, page_pending: {} };
  delete other.shared_page;
  delete other.page_creation;
  delete other.page_step;
  delete other.page_playback_version;
  store.writeJson(ctx.rec.pages.file(second), other);
  ctx.rec.pages.update(second, { immediate: true });
  await until(() => ctx.requests.length === 4);
  const closing = ctx.rec.shutdown();
  await until(() => ctx.rec.pages.closed);
  const earliest = Date.now() + 5000;
  patch.resolve(new Response(null, { status: 429 }));
  await optional;
  create.resolve(Response.json({ id: 'second' }));
  await closing;
  const { rec } = setup({ dataDir: ctx.dataDir });
  t.after(() => rec.shutdown());
  rec.d.auth.pageOwner = () => 'A';
  rec.pages.fetch = ctx.rec.pages.fetch;
  await rec.pages.update(m.id, { immediate: true });
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'POST']);
  assert.ok(infoOf(m.dir).page_pending.retryAt >= earliest);
  assert.equal(infoOf(m.dir).page_pending.retryAt, store.readJson(rec.pages.acknowledgementFile(m.id)).retryAt);
});

test('real shutdown skips a held post-ready summary PATCH and preserves pending work', async t => {
  const patch = Promise.withResolvers();
  const ctx = pageCall(t, n => n === 3 ? patch.promise : Response.json({ id: 'one' }));
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  c.delivered();
  await until(() => infoOf(m.dir).page_step === 'ready:none:none');
  fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nFinal notes.');
  ctx.rec.rerenderReview(m.id);
  await until(() => ctx.requests.length === 3);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  assert.deepEqual(menu.exits, ['quit']);
  const running = ctx.rec.pages.jobs.get(m.id).running;
  try {
    const shutdown = ctx.rec.shutdown().then(() => true);
    assert.equal(await Promise.race([shutdown, tick(500).then(() => false)]), true);
    assert.equal(infoOf(m.dir).page_step, 'ready:none:none');
    assert.ok(infoOf(m.dir).page_pending);
  } finally {
    patch.resolve(Response.json({}));
    await running;
  }
  assert.equal(infoOf(m.dir).page_step, 'ready:ready:none');
  assert.ok(!infoOf(m.dir).page_pending);
});

test('Quit waits for the ready update after a delayed initial page creation', async t => {
  const create = Promise.withResolvers();
  t.after(() => create.resolve(Response.json({ id: 'one' })));
  const ctx = pageCall(t, n => n === 1 ? create.promise : Response.json({}));
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.post_in_flight);
  const menu = quitMenu(ctx.rec);
  await menu.quit();
  c.fileReady();
  c.delivered();
  menu.advance();
  assert.deepEqual(menu.exits, []);
  create.resolve(Response.json({ id: 'one' }));
  await until(() => infoOf(m.dir).shared_page);
  await until(() => menu.exits.length);
  assert.match(infoOf(m.dir).page_step, /^ready:/);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH']);
  assert.deepEqual(menu.exits, ['quit']);
});

for (const force of [false, true]) {
  test(`a waiting page keeps the original Quit deadline and supports ${force ? 'Quit now' : 'Keep processing'}`, async t => {
    const ctx = pageCall(t);
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.delay = 60_000;
    const menu = quitMenu(ctx.rec);
    await menu.quit();
    c.fileReady();
    c.delivered();
    await tick(5);
    menu.advance(30 * MIN - 2000);
    await menu.quit();
    assert.deepEqual(menu.events, ['hidden', 'quit-now']);
    if (force) menu.quitNow();
    else menu.answerQuitNow('keep', menu.intent());
    menu.advance(2000);
    assert.deepEqual(menu.exits, [force ? 'quit-now' : 'quit-timeout']);
    assert.ok(infoOf(m.dir).page_pending);
  });
}

test('Stop opens one waiting page, then only processing, playable video and notes change it', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  const { requests, opened } = ctx;
  const idle = () => !infoOf(m.dir).page_pending;
  await until(idle, 1000, 'initial page');
  const url = 'https://console.videodb.io/artifact/one';
  assert.deepEqual(opened, [url]);
  assert.match(requests[0].html, /Getting your recording ready…/);
  assert.equal((await ctx.rec.share({ meeting: m.id, what: 'page' })).page.url, url);
  const file = c.fileReady();
  await until(() => relays(c).length, 1000, 'relay');
  for (const percent of [5, 25, 42, 70]) c.progress(percent);
  await tick(50);
  assert.equal(requests.length, 1);
  file.stage = 'uploaded';
  await until(() => requests.length === 2 && idle(), 1000, 'processing');
  assert.match(requests[1].html, /Processing your recording…/);
  file.stage = 'processing';
  c.progress(92);
  const at = Date.now();
  store.writeJson(path.join(m.dir, 'summary.json'), { status: 'pending', at });
  store.writeJson(path.join(m.dir, 'coach.json'), { status: 'pending', at });
  ctx.rec.rerenderReview(m.id);
  await tick(50);
  assert.equal(requests.length, 2);
  c.delivered();
  await until(() => requests.length === 3 && idle(), 1000, 'player');
  assert.match(requests[2].html, /<video/);
  assert.match(requests[2].html, /location.reload/);
  fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nSome notes.');
  ctx.rec.rerenderReview(m.id);
  await until(idle, 1000, 'summary');
  assert.match(requests[3].html, /Some notes/);
  assert.match(requests[3].html, /location.reload/);
  store.writeJson(path.join(m.dir, 'coach.json'), { status: 'ready', review: { headline: 'Good call.' } });
  ctx.rec.rerenderReview(m.id);
  await until(idle, 1000, 'coach');
  assert.doesNotMatch(requests[4].html, /location.reload/);
  assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'PATCH', 'PATCH']);
  assert.ok(requests.slice(1).every(r => r.url === requests[0].url + '/one'));
  assert.deepEqual(opened, [url]);
});

test('a rate limit during processing retains the newest step and the same page', async t => {
  const ctx = pageCall(t, n => n === 2 ? new Response(null, { status: 429 }) : Response.json({ id: 'one' }));
  ctx.rec.pages.rateLimit = 250;
  const { m, c } = await recordAndStop(ctx);
  const file = c.fileReady();
  await until(() => relays(c).length);
  file.stage = 'processing';
  await until(() => infoOf(m.dir).page_pending?.status === 'rate_limited');
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nFinal notes.');
  ctx.rec.rerenderReview(m.id);
  assert.equal(infoOf(m.dir).page_pending.status, 'rate_limited');
  await until(() => !infoOf(m.dir).page_pending, 1500, 'backoff');
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
  assert.match(ctx.requests[2].html, /Final notes/);
  assert.match(ctx.requests[2].html, /<video/);
  assert.equal(ctx.requests[2].url, ctx.requests[1].url);
});

test('switching accounts during processing parks the PATCH until the recording account returns', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => ctx.opened.length);
  const file = c.fileReady();
  await until(() => relays(c).length);
  ctx.account.owner = 'B';
  file.stage = 'processing';
  await until(() => ctx.rec.pages.jobs.get(m.id)?.waitingForOwner);
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  assert.equal(ctx.requests.length, 1);
  ctx.account.owner = 'A';
  ctx.rec.pages.signedIn();
  await until(() => !infoOf(m.dir).page_pending);
  assert.deepEqual(ctx.requests.map(r => [r.method, r.owner]), [['POST', 'A'], ['PATCH', 'A']]);
  assert.match(ctx.requests[1].html, /<video/);
});

async function pageRow(rec, id) {
  const appData = require('../lib/app-data');
  const DATA = rec.d.dataDir;
  const copied = [], flashes = [], hints = [];
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const run = name => require('node:vm').runInNewContext(main.match(new RegExp('^async function ' + name + '\\([^]*?^}', 'm'))[0] + '\n' + name, {
    appData, DATA, recorder: rec, P, clipboard: { writeText: text => copied.push(text) },
    flash(item) { flashes.push(item.text); hints.push(item); },
  });
  const row = (await appData.listCalls(DATA, rec.pages)).find(r => r.id === id);
  // Recovery is explicit on the call page. The list never creates or restores a page.
  const copy = () => run('appAction')({ type: 'copy-call-page', id, pageOffer: row.pageOffer });
  return { recovery: Boolean(row.unresolvedPage), copy, tray: offer => run('copyCallPage')(id, offer),
    takeDown: () => run('unshareCallPage')(id), copied, flashes, hints };
}

function reopenPages(t, ctx) {
  const { rec } = setup({ dataDir: ctx.dataDir });
  t.after(() => rec.shutdown());
  rec.d.auth.pageOwner = () => ctx.account.owner;
  rec.pages.fetch = ctx.rec.pages.fetch;
  rec.pages.resumeGap = 0;
  rec.resumeExportPolls();
  return rec;
}

async function readyPageCall(t) {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => /^ready:/.test(infoOf(m.dir).page_step) && !ctx.rec.pages.hasWork(m.id));
  return { ...ctx, m };
}

for (const kind of ['first create', 'restore', 'update', 'lost reply', 'unrelated page']) {
  test(`Take Down during a dispatched page request targets only its accepted ID (${kind})`, async t => {
    const reply = Promise.withResolvers();
    t.after(() => reply.resolve(Response.json({ id: 'accepted' })));
    const first = !['restore', 'update'].includes(kind);
    const ctx = first ? pageCall(t, n => n === 1 ? reply.promise : Response.json({})) : await readyPageCall(t);
    const { rec, requests } = ctx;
    const m = first ? (await recordAndStop(ctx)).m : ctx.m;
    const remove = () => rec.unsharePage({ meeting: m.id });
    let action;
    if (!first) {
      if (kind === 'restore') assert.ok((await remove()).ok);
      rec.pages.fetch = async (url, init) => {
        requests.push({ url, method: init.method });
        return init.method === 'DELETE' ? Response.json({}) : reply.promise;
      };
      if (kind === 'restore') action = rec.copyCallPage(m.id);
      else {
        fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nNew notes.');
        action = rec.pages.update(m.id, { immediate: true });
      }
    }
    const count = first ? 1 : kind === 'restore' ? 4 : 3;
    await until(() => requests.length === count);
    const marker = infoOf(m.dir);
    assert.ok(!marker.page_removed);
    if (kind !== 'update') assert.ok(marker.page_pending.post_in_flight);
    if (kind === 'unrelated page') {
      // Delay the first removal read until the POST has committed and a
      // different page has replaced it. The click cannot target that page.
      const read = store.readInfo;
      let blocked = true;
      t.mock.method(store, 'readInfo', (file, ...args) =>
        file === rec.pages.file(m.id) && blocked ? store.READ_BUSY : read(file, ...args));
      const removing = remove();
      blocked = false;
      reply.resolve(Response.json({ id: 'accepted' }));
      await rec.pages.jobs.get(m.id).running;
      assert.equal(infoOf(m.dir).shared_page.id, 'accepted');
      store.writeJson(rec.pages.file(m.id), { ...infoOf(m.dir), shared_page: { id: 'unrelated' } });
      assert.equal((await removing).ok, false);
      assert.equal(infoOf(m.dir).shared_page.id, 'unrelated');
      assert.equal(requests.length, count);
      return;
    }
    const removing = remove();
    if (kind === 'lost reply') reply.reject(new Error('lost'));
    else reply.resolve(Response.json({ id: 'accepted' }));
    const result = await removing;
    const copied = await action;
    if (kind === 'lost reply') {
      assert.equal(result.status, 'uncertain');
      assert.equal(requests.length, count);
      return;
    }
    assert.ok(result.ok);
    if (kind === 'restore') assert.equal(copied.status, 'removed');
    assert.equal(requests.length, count + 1);
    assert.equal(requests.at(-1).method, 'DELETE');
    assert.ok(requests.at(-1).url.endsWith('/artifact/' + (kind === 'update' ? 'one' : 'accepted')));
    assert.ok(infoOf(m.dir).page_removed);
    assert.ok(!infoOf(m.dir).shared_page && !infoOf(m.dir).page_pending);
  });
}

test('Take Down during a rejected restore keeps the page down across backoff and relaunch', async t => {
  const ctx = await readyPageCall(t);
  const { rec, requests, m } = ctx;
  const remove = () => rec.unsharePage({ meeting: m.id });
  assert.ok((await remove()).ok);
  const reply = Promise.withResolvers();
  rec.pages.rateLimit = 30;
  rec.pages.fetch = async (url, init) => {
    requests.push({ url, method: init.method });
    return requests.length === 4 ? reply.promise : Response.json({ id: 'unexpected' });
  };
  const copy = rec.copyCallPage(m.id);
  await until(() => requests.length === 4);
  const removing = remove();
  reply.resolve(new Response(null, { status: 429 }));
  const result = await removing;
  const copied = await copy;
  await rec.shutdown();
  const next = reopenPages(t, ctx);
  await tick(180);
  assert.equal(requests.length, 4);
  assert.equal(next.pages.state(m.id).status, 'removed');
  assert.ok(result.ok);
  assert.equal(copied.status, 'removed');
  assert.ok(!infoOf(m.dir).page_pending);
});

test('Take Down cancels a restore waiting for its credential without leaving work at relaunch', async t => {
  const ctx = await readyPageCall(t);
  const { rec, m, requests } = ctx;
  const remove = () => rec.unsharePage({ meeting: m.id });
  assert.ok((await remove()).ok);
  const row = await pageRow(rec, m.id);
  const started = Promise.withResolvers(), credential = Promise.withResolvers();
  const original = rec.d.auth.credential;
  rec.d.auth.credential = () => { started.resolve(); return credential.promise; };
  const copying = row.tray();
  await started.promise;
  rec.d.auth.credential = original;
  const waiting = infoOf(m.dir);
  const removing = remove();
  await tick(10);
  credential.resolve(await original());
  const result = await removing;
  await copying;
  await rec.shutdown();
  const next = reopenPages(t, ctx);
  await tick(180);
  assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'DELETE']);
  assert.ok(waiting.page_removed && !waiting.page_pending);
  assert.ok(result.ok);
  assert.deepEqual(row.copied, []);
  assert.deepEqual(row.flashes, ["This call's page is taken down"]);
  assert.equal(next.pages.state(m.id).status, 'removed');
  assert.ok(infoOf(m.dir).page_removed && !infoOf(m.dir).page_pending);
});

for (const order of ['copy first', 'remove first', 'slow removal']) {
  test(`Take Down invalidates a delayed tray copy without touching the clipboard (${order})`, async t => {
    const { rec, requests, m } = await readyPageCall(t);
    const row = await pageRow(rec, m.id);
    const file = rec.pages.file(m.id);
    const read = store.readInfo, write = store.writeJson;
    let busy = order === 'copy first' ? 1 : 2, once = true;
    t.mock.method(store, 'readInfo', (dest, ...args) => {
      if (dest === file && busy > 0) {
        busy--;
        return store.READ_BUSY;
      }
      return read(dest, ...args);
    });
    t.mock.method(store, 'writeJson', (dest, info, ...args) => {
      if (dest === file && info.page_removed && once) {
        once = false;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(dest, info, ...args);
    });
    rec.pages.fetch = async (url, init) => {
      requests.push({ method: init.method, url });
      if (order === 'slow removal') await tick(35);
      return Response.json({ id: 'restored' });
    };
    const remove = () => rec.unsharePage({ meeting: m.id });
    const first = order === 'copy first';
    const actions = first ? [row.tray(), remove()] : [remove(), row.tray()];
    const results = await Promise.all(actions);
    assert.equal(results[first ? 1 : 0].ok, true);
    assert.equal(busy, 0);
    assert.equal(once, false);
    assert.deepEqual(row.copied, []);
    assert.deepEqual(row.flashes, ["This call's page is taken down"]);
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'DELETE']);
    assert.ok(infoOf(m.dir).page_removed);
    await row.tray();
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'DELETE', 'POST']);
    assert.equal(row.copied.length, 1);
    assert.match(row.copied[0], /\/artifact\/restored$/);
  });
}

test('an update waiting for its initial read cannot act on a freshly restored page', async t => {
  const ctx = pageCall(t, n => Response.json({ id: n > 3 ? 'fresh' : 'one' }));
  const { rec } = ctx;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => /^ready:/.test(infoOf(m.dir).page_step) && !rec.pages.hasWork(m.id));
  const failed = failMeetingRead(t, m.dir, stack => stack.includes('PageQueue.update'), 'EBUSY');
  const old = rec.pages.update(m.id, { immediate: true });
  assert.equal(failed(), 1);
  assert.ok((await rec.unsharePage({ meeting: m.id })).ok);
  assert.ok((await rec.copyCallPage(m.id)).ok);
  fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nLater notes.');
  await old;
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'DELETE', 'POST']);
  assert.equal(infoOf(m.dir).shared_page.id, 'fresh');
  assert.equal(rec.pages.reads.size, 0);
});

test('Take Down supersedes an update still waiting for its credential, even before that credential returns', async t => {
  const ctx = pageCall(t, n => Response.json({ id: n > 3 ? 'fresh' : 'one' }));
  const { rec } = ctx;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => /^ready:/.test(infoOf(m.dir).page_step) && !rec.pages.hasWork(m.id));
  const held = Promise.withResolvers();
  const original = rec.d.auth.credential;
  rec.d.auth.credential = () => held.promise;
  const old = rec.pages.update(m.id, { immediate: true });
  rec.d.auth.credential = original;
  try {
    const removal = rec.unsharePage({ meeting: m.id });
    await until(() => infoOf(m.dir).page_removed, 500);
    assert.ok((await removal).ok);
    assert.ok((await rec.copyCallPage(m.id)).ok);
    fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nLater notes.');
  } finally {
    held.resolve('key-123');
    await old;
  }
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'DELETE', 'POST']);
  assert.equal(infoOf(m.dir).shared_page.id, 'fresh');
});

for (const during of ['state', 'update', 'copy', 'already applied', 'replacement']) {
  test(`a live take-down owns its receipt through a busy metadata write (${during})`, async t => {
    const ctx = pageCall(t);
    const { rec, requests } = ctx;
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    c.fileReady();
    await until(() => relays(c).length);
    c.delivered();
    await until(() => /^ready:/.test(infoOf(m.dir).page_step));
    const file = rec.pages.file(m.id);
    const busy = Promise.withResolvers();
    const write = store.writeJson;
    const changes = t.mock.method(rec.pages, 'changed');
    let writes = 0;
    t.mock.method(store, 'writeJson', (dest, info, ...args) => {
      if (dest === file && info.page_removed && ++writes === 1) {
        if (during === 'already applied') write(dest, info, ...args);
        busy.resolve();
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(dest, info, ...args);
    });
    const removing = rec.unsharePage({ meeting: m.id });
    await busy.promise; // Enter the first backoff before the removal's next local attempt.
    let reader;
    if (during === 'state') reader = rec.pages.state(m.id);
    if (during === 'update') reader = rec.pages.update(m.id);
    if (during === 'copy') reader = rec.copyCallPage(m.id);
    if (during === 'replacement') {
      const newer = { ...infoOf(m.dir), shared_page: { id: 'replacement' } };
      write(file, newer);
      assert.equal((await removing).ok, false);
      assert.deepEqual(rec.pages.readForResume(m.id), newer);
      assert.equal(changes.mock.callCount(), 0);
      return;
    }
    if (during !== 'already applied') assert.equal(infoOf(m.dir).shared_page?.id, 'one');
    const result = await removing;
    assert.equal(result.ok, true);
    assert.equal(result.message, 'Page taken down');
    if (reader) assert.equal((await reader).ok, false);
    assert.deepEqual(changes.mock.calls.map(call => call.arguments[1].status), ['removed']);
    assert.equal(writes, during === 'already applied' ? 1 : 2);
    assert.equal(rec.pages.state(m.id).status, 'removed');
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'DELETE']);
  });
}

test('a confirmed removal survives a meeting lock through shutdown and belongs only to the original page', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => /^ready:/.test(infoOf(m.dir).page_step));
  const file = ctx.rec.pages.file(m.id);
  const write = store.writeJson;
  let locked = true, faults = 0, receipts = 0;
  t.mock.method(store, 'writeJson', (dest, info, ...args) => {
    if (dest === ctx.rec.pages.acknowledgementFile(m.id) && info.method === 'DELETE' && ++receipts === 1) {
      throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
    }
    if (locked && dest === file && info.page_removed) {
      faults++;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return write(dest, info, ...args);
  });
  const removing = ctx.rec.unsharePage({ meeting: m.id });
  await until(() => faults);
  await ctx.rec.shutdown({ deadline: performance.now() + 120 });
  await removing;
  locked = false;
  assert.equal(receipts, 2);
  const saved = infoOf(m.dir);
  assert.equal(saved.shared_page.id, 'one');
  const { rec } = setup({ dataDir: ctx.dataDir });
  t.after(() => rec.shutdown());
  rec.d.auth.pageOwner = () => 'A';
  rec.pages.fetch = ctx.rec.pages.fetch;
  const other = '2026-12-16-1001-other';
  const copy = { ...saved, meeting_id: other };
  store.writeJson(rec.pages.file(other), copy);
  store.writeJson(rec.pages.acknowledgementFile(other), store.readJson(rec.pages.acknowledgementFile(m.id)));
  assert.deepEqual(rec.pages.readForResume(other), copy);
  for (const change of [{ page_owner: 'B' }, { shared_page: { id: 'other' } },
    { page_creation: { ...saved.page_creation, attempt: 'different' } }, { page_pending: { post_in_flight: true, post_id: 'new' } }]) {
    store.writeJson(file, { ...saved, ...change });
    assert.deepEqual(rec.pages.readForResume(m.id), { ...saved, ...change });
  }
  store.writeJson(file, saved);
  rec.resumeExportPolls();
  assert.ok(infoOf(m.dir).page_removed);
  assert.equal(rec.pages.state(m.id).status, 'removed');
  assert.equal((await pageRow(rec, m.id)).recovery, false);
  rec.rerenderReview(m.id);
  await rec.pages.update(m.id, { immediate: true });
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'DELETE']);
});

test('two missing replies on different launches offer one explicit private replacement on the original row', async t => {
  const ctx = pageCall(t, n => n === 1 ? Response.json({ id: 'one' })
    : n <= 4 ? new Response(null, { status: 404 }) : Response.json({ id: 'new-page' }));
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_step === 'uploading');
  c.fileReady();
  await until(() => relays(c).length);
  const first = quitMenu(ctx.rec);
  await first.quit();
  c.delivered();
  await until(() => first.exits.length);
  assert.equal(first.notices.length, 2);
  assert.equal((await pageRow(ctx.rec, m.id)).recovery, false);
  await ctx.rec.pages.update(m.id, { immediate: true });
  assert.equal((await pageRow(ctx.rec, m.id)).recovery, false, 'two attempts in one launch are insufficient');
  await ctx.rec.shutdown();
  const rec = reopenPages(t, ctx);
  const menu = quitMenu(rec);
  await menu.quit();
  await until(() => menu.exits.length);
  assert.equal(menu.notices.length, 1, 'only the wait notice');
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'PATCH']);
  assert.ok(ctx.requests.slice(1).every(r => r.url.endsWith('/one')));
  await rec.shutdown();
  const next = reopenPages(t, ctx);
  next.rerenderReview(m.id);
  await next.pages.update(m.id, { immediate: true });
  assert.equal(next.pages.state(m.id).url, undefined);
  assert.equal((await next.share({ meeting: m.id, what: 'page' })).ok, false);
  assert.equal(ctx.requests.length, 4, 'no automatic create or further update');
  const row = await pageRow(next, m.id);
  assert.equal(row.recovery, true);
  ctx.account.owner = 'B';
  assert.equal((await row.copy()).ok, false);
  assert.equal(ctx.requests.length, 4);
  ctx.account.owner = 'A';
  const results = await Promise.all([row.copy(), row.copy()]);
  assert.ok(results.every(r => r.ok && r.message === 'Call page link copied'));
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'PATCH', 'POST']);
  assert.equal(ctx.requests.at(-1).type, 'private');
  assert.equal(infoOf(m.dir).shared_page.id, 'new-page');
  assert.equal((await pageRow(next, m.id)).recovery, false);
  assert.equal((await row.copy()).ok, false);
  await row.tray();
  assert.equal(row.copied.length, 3);
  assert.ok(row.copied.every(link => link.endsWith('/artifact/new-page')));
  assert.equal(next.pages.state(m.id).url, row.copied[0]);
  await next.shutdown();
  const final = reopenPages(t, ctx);
  assert.equal((await final.share({ meeting: m.id, what: 'page' })).page.url, row.copied[0]);
  assert.equal(ctx.requests.length, 5);
});

for (const lockedReply of [1, 2]) {
  test(`the missing-page check survives a lock through exit on reply ${lockedReply} and take-down cancels replacement`, async t => {
    const ctx = pageCall(t, n => n === 1 ? Response.json({ id: 'one' }) : new Response(null, { status: 404 }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    const file = ctx.rec.pages.file(m.id);
    const write = store.writeJson;
    let locked = true, faults = 0;
    t.mock.method(store, 'writeJson', (dest, info, ...args) => {
      if (locked && dest === file && info.page_pending?.status === 'invalid' && ctx.requests.length === lockedReply + 1) {
        faults++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(dest, info, ...args);
    });
    c.fileReady();
    await until(() => relays(c).length);
    c.delivered();
    for (let i = 1; i <= 2; i++) {
      const rec = i === 1 ? ctx.rec : reopenPages(t, ctx);
      if (i === lockedReply) await until(() => faults);
      else await until(() => ctx.requests.length === i + 1 && !rec.pages.hasWork(m.id));
      await rec.shutdown({ deadline: performance.now() + 120 });
      if (i === lockedReply) locked = false;
    }
    const rec = reopenPages(t, ctx);
    const row = await pageRow(rec, m.id);
    assert.equal(row.recovery, true);
    const prior = infoOf(m.dir);
    assert.equal((await rec.unsharePage({ meeting: m.id })).ok, true);
    assert.equal((await row.copy()).ok, false);
    assert.equal((await rec.copyCallPage(m.id, prior)).ok, false);
    assert.equal((await pageRow(rec, m.id)).recovery, false);
    assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'DELETE']);
    assert.ok(infoOf(m.dir).page_removed);
  });
}

for (const change of ['account', 'page owner', 'page', 'restored']) {
  test(`a missing reply does not combine across a changed ${change}`, async t => {
    const ctx = pageCall(t, n => n === 1 ? Response.json({ id: 'one' })
      : change === 'restored' && n === 3 ? Response.json({}) : new Response(null, { status: 404 }));
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    c.fileReady();
    await until(() => relays(c).length);
    c.delivered();
    await until(() => ctx.requests.length === 2 && !ctx.rec.pages.hasWork(m.id));
    await ctx.rec.shutdown();
    const saved = infoOf(m.dir);
    if (change === 'account') saved.media_owner = saved.page_owner = ctx.account.owner = 'B';
    if (change === 'page owner') saved.page_owner = ctx.account.owner = 'B';
    if (change === 'page') saved.shared_page.id = 'different';
    store.writeJson(ctx.rec.pages.file(m.id), saved);
    const rec = reopenPages(t, ctx);
    if (change === 'page owner') {
      // A mismatched recording owner cannot even check the page.
      assert.equal((await rec.pages.update(m.id, { immediate: true })).status, 'invalid');
      assert.equal((await rec.unsharePage({ meeting: m.id })).ok, false);
      assert.equal(ctx.requests.length, 2);
    } else if (change === 'account' || change === 'page') {
      assert.equal(rec.pages.state(m.id).status, 'conflict');
      assert.equal(ctx.requests.length, 2);
    } else {
      await until(() => ctx.requests.length === 3 && !rec.pages.hasWork(m.id));
    }
    if (change === 'restored') {
      assert.equal(infoOf(m.dir).page_pending, undefined);
      fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nFinal notes.');
      await rec.pages.update(m.id, { immediate: true });
    }
    assert.equal((await pageRow(rec, m.id)).recovery, false);
    assert.equal(ctx.requests.filter(r => r.method === 'POST').length, 1);
  });
}

test('a page taken down while processing stays down when the recording becomes ready', async t => {
  const ctx = pageCall(t);
  const { m, c } = await recordAndStop(ctx);
  await until(() => ctx.opened.length);
  assert.ok((await ctx.rec.unsharePage({ meeting: m.id })).ok);
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  await tick(50);
  assert.equal(infoOf(m.dir).page_removed, true);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'DELETE']);
});

test('a lost creation reply followed by another call can be resolved only for the original call', async t => {
  const appData = require('../lib/app-data');
  const firstReply = Promise.withResolvers();
  const ctx = pageCall(t, n => n === 1 ? firstReply.promise : Response.json({ id: n === 2 ? 'second' : 'first' }));
  const { rec, dataDir: DATA } = ctx;
  const copied = [];
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const route = main.match(/^async function appAction\([^]*?^}/m)[0];
  const invoke = require('node:vm').runInNewContext(route + '\nappAction', {
    appData, DATA, recorder: rec, P, clipboard: { writeText: text => copied.push(text) },
  });
  const row = async id => (await appData.listCalls(DATA, rec.pages)).find(r => r.id === id);
  const recovery = async id => Boolean((await row(id)).unresolvedPage);
  const first = await recordAndStop(ctx, 'First call');
  await until(() => infoOf(first.m.dir).page_pending?.post_in_flight);
  assert.equal(await recovery(first.m.id), false, 'a live create is not a lost reply');
  firstReply.reject(new Error('reply lost'));
  await until(() => infoOf(first.m.dir).page_pending?.status === 'uncertain');
  first.c.fileReady();
  first.c.delivered();
  const second = await recordAndStop(ctx, 'Second call');
  await until(() => infoOf(second.m.dir).shared_page);
  second.c.fileReady();
  second.c.delivered();
  await until(() => !infoOf(second.m.dir).page_pending);
  assert.equal(await recovery(second.m.id), false);
  assert.equal(await recovery(first.m.id), true);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'POST', 'PATCH']);
  const { pageOffer } = await row(first.m.id);
  const copy = () => invoke({ type: 'copy-call-page', id: first.m.id, pageOffer });
  ctx.account.owner = 'B';
  assert.equal((await copy()).ok, false, 'another account cannot claim the page');
  assert.equal(copied.length, 0);
  assert.equal(ctx.requests.length, 3);
  ctx.account.owner = 'A';
  const reply = await copy();
  assert.equal(reply.ok, true);
  assert.equal(reply.message, 'Call page link copied');
  assert.match(copied[0], /\/artifact\/first$/);
  assert.equal(infoOf(first.m.dir).shared_page.id, 'first');
  assert.equal(infoOf(second.m.dir).shared_page.id, 'second');
  assert.equal(await recovery(first.m.id), false);
  assert.equal((await copy()).ok, false, 'stale clicks are ignored');
  assert.equal(copied.length, 1);
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'POST', 'PATCH', 'POST']);
});

test('a lost Stop reply holds every later step, including Ready and a summary', async t => {
  const reply = Promise.withResolvers();
  const ctx = pageCall(t, () => reply.promise);
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.post_in_flight);
  const file = c.fileReady();
  await until(() => relays(c).length);
  file.stage = 'processing';
  await until(() => infoOf(m.dir).export.delivery.uploaded);
  reply.reject(new Error('lost response'));
  await until(() => infoOf(m.dir).page_pending?.status === 'uncertain');
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  fs.writeFileSync(path.join(m.dir, 'summary.md'), '## Overview\nLatest notes.');
  ctx.rec.rerenderReview(m.id);
  ctx.rec.resumeExportPolls();
  await tick(60);
  assert.equal(infoOf(m.dir).page_pending.status, 'uncertain');
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST']);
  assert.deepEqual(ctx.opened, []);
});

test('opening and closing the picker at 80% leaves the same sender running through Ready', async (t) => {
  const ctx = setup();
  const { rec } = ctx;
  t.after(() => rec.shutdown());
  const first = await recordAndStop(ctx);
  first.c.fileReady();
  await until(() => relays(first.c).length);
  first.c.delivered();
  const { m, c } = await recordAndStop(ctx);
  c.fileReady();
  await until(() => relays(c).length);
  c.progress(64);
  rec.d.windowRecording = true;
  rec.screenLists = { windows: [], displays: [{ id: 'display:1', name: 'Main', index: 1 }] };
  const pick = rec.pickNext();
  await until(() => rec.picker);
  c.progress(80);
  assert.equal(rec.picker.displays[0].id, 'display:1');
  rec.answerWindow({ cancel: true });
  await pick;
  assert.equal(rec.delivery.sender(), c);
  assert.equal(did(c, 'shutdown'), false);
  assert.equal(FakeCaptureClient.instances.length, 2);
  assert.equal(taken(c).length, 1);
  c.delivered();
  assert.equal(infoOf(m.dir).export.status, 'ready');
});

test('closing the picker while its token is in flight cancels the listing before it takes the slot', async (t) => {
  const { rec } = setup();
  t.after(() => rec.shutdown());
  rec.d.windowRecording = true;
  const token = Promise.withResolvers();
  rec.newClient = () => ({ clientToken: () => token.promise });
  const pick = rec.pickNext();
  await until(() => rec.picker);
  rec.answerWindow({ cancel: true });
  token.resolve('unused');
  await pick;
  assert.equal(FakeCaptureClient.instances.length, 0);
});

function expectFile(rec, sessionId) {
  const id = '2026-11-03-1000-picker';
  store.writeJson(rec.pages.file(id), {
    meeting_id: id, capture_session_id: sessionId, capture_local: true, page_owner: 'owner-a', media_owner: 'owner-a',
    export: { status: 'pending', stage: 'delivering' },
  });
  rec.delivery.expect(sessionId);
}

test('a picker already running supplies only the owned token and its keep timer cannot end delivery', async (t) => {
  const ctx = setup();
  const { rec } = ctx;
  t.after(() => rec.shutdown());
  rec.d.windowRecording = true;
  rec.t.listerKeepMs = 20;
  const pick = rec.pickNext();
  await until(() => rec.picker && !rec.picker.loading);
  const c = client();
  const file = { sessionId: 'ours', recordingId: 'known', stage: 'awaiting_token', durationSeconds: 20 };
  FakeCaptureClient.files.push(file);
  expectFile(rec, file.sessionId);
  c.askToken(file);
  c.askToken({ sessionId: 'foreign', recordingId: 'stranger' });
  rec.answerWindow({ cancel: true });
  await pick;
  await tick(80);
  assert.equal(rec.delivery.sender(), c);
  assert.equal(did(c, 'shutdown'), false);
  assert.deepEqual(relays(c).map((r) => r.recordingId), ['known']);
  c.delivered({ sessionId: file.sessionId });
  await until(() => did(c, 'shutdown'));
});

test('a cached picker defers refresh and never blocks a replacement sender', async (t) => {
  const ctx = setup();
  const { rec } = ctx;
  t.after(() => rec.shutdown());
  const { c } = await recordAndStop(ctx);
  const file = c.fileReady();
  await until(() => relays(c).length);
  rec.d.windowRecording = true;
  const pick = rec.pickNext();
  await until(() => rec.picker);
  c.crash(0);
  await until(() => client() !== c && relays(client()).length, 1000, 'replacement sender before the picker closes');
  assert.equal(rec.delivery.sender(), client());
  client().delivered({ sessionId: file.sessionId });
  await until(() => rec.picker && !rec.picker.loading && rec.picker.windows.length);
  rec.answerWindow({ cancel: true });
  await pick;
});

for (const closeFirst of [false, true]) {
  test(`a picker sender lost during permission is replaced ${closeFirst ? 'after the chooser closes' : 'before permission settles'}`, async (t) => {
    const { rec } = setup({ deliveryTiming: { resumeMs: closeFirst ? 100 : 5 } });
    const permission = Promise.withResolvers();
    FakeCaptureClient.permissionGate = permission.promise;
    t.after(async () => {
      permission.resolve();
      FakeCaptureClient.permissionGate = null;
      await rec.shutdown();
    });
    rec.d.windowRecording = true;
    rec.t.listerKeepMs = 10;
    const pick = rec.pickNext();
    await until(() => client() && did(client(), 'permission'));
    const original = client();
    const file = { sessionId: 'ours', recordingId: 'known', stage: 'awaiting_token', durationSeconds: 20 };
    FakeCaptureClient.files.push(file);
    expectFile(rec, file.sessionId);
    original.askToken(file);
    await until(() => relays(original).length);
    original.progress(40, file.sessionId);
    original.crash(0);
    assert.equal(rec.delivery.job(file.sessionId).state, 'waiting');
    const replacement = () => rec.delivery.sender() && client() !== original && relays(client()).length;
    if (!closeFirst) await until(replacement, 500, 'a sender while permission is unresolved');
    permission.resolve();
    rec.answerWindow({ cancel: true });
    await pick;
    await until(replacement, 500, 'a sender with the chooser closed');
    assert.equal(rec.delivery.sender(), client());
    assert.equal(relays(client())[0].recordingId, file.recordingId);
    assert.equal(original.calls.some((x) => x[1] === 'getWindows'), false);
    client().delivered({ sessionId: file.sessionId });
    assert.equal(rec.delivery.busy(), false);
  });
}

for (const audioOnly of [false, true]) {
  test(`a cached ${audioOnly ? 'Audio only' : 'second display'} choice takes effect before a late picker token`, async (t) => {
    const { rec, ui } = setup({ local: false });
    const token = Promise.withResolvers();
    t.after(() => { token.resolve(); return rec.shutdown(); });
    rec.d.windowRecording = true;
    rec.d.screenDefault = 'display';
    FakeCaptureClient.displays = [{ id: 'display:1', name: 'Main' }, { id: 'display:2', name: 'Second' }];
    rec.screenLists = { windows: [], displays: FakeCaptureClient.displays.map((d, i) => ({ ...d, index: i + 1 })) };
    const makeClient = rec.newClient;
    rec.newClient = () => ({ clientToken: () => token.promise });
    const pick = rec.screenClick();
    await until(() => rec.picker);
    rec.newClient = makeClient;
    assert.ok(rec.answerWindow(audioOnly ? { audioOnly } : { display: 'display:2' }).ok);
    rec.start({});
    await until(() => rec.status === 'recording', 1000, 'recording without the old picker token');
    const channels = client().calls.find(([name]) => name === 'start')[1].channels;
    assert.deepEqual(channels.filter((c) => c.type === 'video').map((c) => c.channelId), audioOnly ? [] : ['display:2']);
    if (audioOnly) token.reject(new Error('late token error'));
    else token.resolve('unused');
    assert.ok((await pick).ok);
    await tick(10);
    assert.equal(ui.flashes.some((f) => f.tag === 'Screen'), false);
    assert.equal(FakeCaptureClient.instances.length, 1);
  });
}

test('closing a picker during permission lets a fresh click list without waiting for the old answer', async (t) => {
  const { rec } = setup();
  const gate = Promise.withResolvers();
  t.after(() => { gate.resolve(); return rec.shutdown(); });
  rec.d.windowRecording = true;
  FakeCaptureClient.permissionGate = gate.promise;
  const first = rec.screenClick();
  await until(() => client() && did(client(), 'permission'));
  const old = client();
  rec.answerWindow({ cancel: true });
  FakeCaptureClient.permissionGate = null;
  const next = rec.pickNext();
  await until(() => client() !== old && rec.picker && !rec.picker.loading, 1000, 'fresh listing');
  assert.ok(did(old, 'shutdown'));
  rec.answerWindow({ cancel: true });
  gate.resolve();
  await Promise.all([first, next]);
});

test('Start cancels a hover refresh without waiting for its token or opening a second process', async (t) => {
  const { rec } = setup({ local: false });
  const token = Promise.withResolvers();
  t.after(() => { token.resolve(); return rec.shutdown(); });
  rec.d.windowRecording = true;
  const makeClient = rec.newClient;
  rec.newClient = () => ({ clientToken: () => token.promise });
  const warm = rec.warmScreen();
  await until(() => Boolean(rec.warming));
  rec.newClient = makeClient;
  rec.start({});
  await until(() => rec.status === 'recording');
  assert.equal(rec.warming, null);
  token.resolve('unused');
  await warm;
  assert.equal(FakeCaptureClient.instances.length, 1);
});

for (const manual of [false, true]) {
  test(`a cancelled ${manual ? 'manual' : 'automatic'} refresh issues no command after the picker shuts down`, async (t) => {
    const { rec } = setup({ local: false });
    t.after(() => rec.shutdown());
    rec.d.windowRecording = true;
    rec.d.screenDefault = 'display';
    const first = rec.screenClick();
    await until(() => rec.picker && !rec.picker.loading);
    const old = client();
    rec.answerWindow({ cancel: true });
    await first;
    const stalled = Promise.withResolvers();
    let waiting = false;
    const late = [];
    const shutdown = old.shutdown.bind(old);
    old.shutdown = async (...args) => {
      stalled.reject(new Error('process exited'));
      return shutdown(...args);
    };
    const pick = rec.screenClick();
    if (manual) await until(() => rec.picker && !rec.picker.loading);
    old.getWindows = () => { waiting = true; return stalled.promise; };
    old.listChannels = async () => { late.push('listChannels'); return {}; };
    const refresh = manual ? rec.refreshWindows() : null;
    await until(() => waiting);
    assert.ok(rec.answerWindow({ audioOnly: true }).ok);
    rec.start({});
    await rec.startPromise;
    await Promise.all([pick, refresh]);
    assert.equal(rec.status, 'recording');
    assert.ok(did(old, 'shutdown'));
    assert.deepEqual(late, []);
  });
}

test('relaunch: a legacy ready page whose stream the page cannot play gets one corrective player-link update, and Quit is released', async t => {
  for (const [label, stream] of [['a stream with no host', 'https://?missing-host'], ['an http stream', 'http://stream.example/record'], ['no stream', null]]) {
    const ctx = pageCall(t);
    const { m, c } = await recordAndStop(ctx);
    await until(() => infoOf(m.dir).page_step === 'uploading');
    ctx.rec.pages.delay = 60_000;
    c.fileReady();
    await until(() => relays(c).length);
    c.delivered({ streamUrl: null, playerUrl: supportedPlayer });
    await ctx.rec.shutdown();
    // A page published by an earlier version: ready, but never confirmed to carry playback.
    const legacy = infoOf(m.dir);
    Object.assign(legacy.export, { player_url: supportedPlayer, stream_url: stream });
    legacy.page_step = 'ready:none:none';
    delete legacy.page_pending;
    delete legacy.page_playback_version;
    store.writeJson(path.join(m.dir, 'info.json'), legacy);
    const { rec } = setup({ dataDir: ctx.dataDir });
    t.after(() => rec.shutdown());
    rec.d.auth.pageOwner = () => 'A';
    rec.pages.fetch = ctx.rec.pages.fetch;
    rec.resumeExportPolls();
    await until(() => !rec.notReady({ forQuit: true }).length, 3000, `${label}: Quit released`);
    assert.deepEqual(ctx.requests.map((r) => r.method), ['POST', 'PATCH'], `${label}: one corrective update`);
    const sent = ctx.requests[1].html;
    assert.ok(sent.includes(`data-player="`) && sent.includes(`href="${R.esc(supportedPlayer)}"`), `${label}: the player link, not a video it cannot play`);
    assert.doesNotMatch(sent, /<video\b/, label);
    assert.ok(infoOf(m.dir).page_playback_version, `${label}: playback confirmed`);
    await rec.pages.update(m.id, { immediate: true });
    assert.equal(ctx.requests.length, 2, `${label}: confirmed once, not again`);
  }
});

test('a waiting capture file on relaunch gets a token only from its original account', async t => {
  const first = setup();
  const { m, c } = await recordAndStop(first);
  const file = c.fileReady();
  await until(() => relays(c).length);
  await first.rec.shutdown();
  file.stage = 'awaiting_token';
  const next = setup({ dataDir: first.dataDir, keepCapture: true });
  t.after(() => next.rec.shutdown());
  const keys = [];
  const make = next.rec.newClient.bind(next.rec);
  next.rec.newClient = key => Object.assign(make(key), { clientToken: async () => { keys.push(key); return 'token-' + key; } });
  Object.assign(next.account, { key: 'b1', owner: 'owner-b' });
  next.rec.resumeExportPolls();
  await tick(120);
  assert.deepEqual(keys, []);
  assert.equal(FakeCaptureClient.instances.length, 1);
  assert.equal(infoOf(m.dir).export.status, 'pending');
  Object.assign(next.account, { key: 'a2', owner: 'owner-a' });
  await until(() => client() !== c && relays(client()).length);
  assert.deepEqual(relays(client()), [{ recordingId: file.recordingId, uploadToken: 'token-a2' }]);
  assert.deepEqual(keys, ['a2', 'a2']);
});

test('capture cannot use a late token after the recording account changes', async t => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const { c } = await recordAndStop(ctx);
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  const make = ctx.rec.newClient.bind(ctx.rec);
  ctx.rec.newClient = key => Object.assign(make(key), { clientToken: () => { entered.resolve(key); return reply.promise; } });
  const file = c.fileReady();
  assert.equal(await entered.promise, 'key-123');
  Object.assign(ctx.account, { key: 'b1', owner: 'owner-b' });
  reply.resolve('old');
  c.askToken(file);
  await tick(100);
  assert.deepEqual(relays(c), []);
  assert.equal(ctx.rec.delivery.job(file.sessionId).state, 'waiting');
  ctx.rec.newClient = key => Object.assign(make(key), { clientToken: async () => key });
  Object.assign(ctx.account, { key: 'a2', owner: 'owner-a' });
  await until(() => relays(c).length);
  assert.deepEqual(relays(c), [{ recordingId: file.recordingId, uploadToken: 'a2' }]);
});
// Expected operations after setup, including the exact DELETE target.
// Each column moves Take Down relative to a create, refresh or credential.
// Idle rows have no outbound request to wait for, even if a read stalls.
const takeDownTimings = ['before dispatch', 'in flight', 'after reply', 'delayed read', 'lost reply'];
const takeDownCases = {
  none:             ['none', 'none', 'none', 'none', 'none'],
  live:             ['deleteOne', 'updated', 'updated', 'updated', 'updated'],
  initial:          ['cancel', 'created', 'created', 'created', 'lost'],
  replacement:      ['deleteOne', 'created', 'created', 'created', 'lost'],
  'restore pending': ['cancel', 'cancel', 'cancel', 'cancel', 'cancel'],
  restore:          ['cancel', 'created', 'created', 'created', 'lost'],
  removed:          ['removed', 'removed', 'removed', 'removed', 'removed'],
};
const takeDownOutcomes = {
  none: [[], 'none', false],
  removed: [[], 'removed', false],
  cancel: [[], 'removed', true],
  deleteOne: [['DELETE one'], 'removed', true],
  updated: [['PATCH one', 'DELETE one'], 'removed', true],
  created: [['POST', 'DELETE two'], 'removed', true],
  lost: [['POST'], 'uncertain', false],
};

async function removalFixture(t, state) {
  const ctx = pageCall(t, n => n === 1 ? Response.json({ id: 'one' }) : new Response(null, { status: 404 }));
  let rec = ctx.rec;
  const id = '2026-10-30-1000-call';
  const file = rec.pages.file(id);
  const read = () => store.readJson(file);
  const save = info => store.writeJson(file, info);
  save({ meeting_id: id, page_owner: 'A', media_owner: 'A', title: 'Call', status: 'complete',
    started_at: '2026-10-30T10:00:00Z', ended_at: '2026-10-30T10:02:00Z',
    export: { status: 'ready', stream_url: 'https://example.invalid/recording.m3u8' } });
  fs.writeFileSync(path.join(path.dirname(file), 'events.jsonl'), '');
  if (state.startsWith('legacy')) {
    const info = read();
    delete info.media_owner;
    save({ ...info, shared_page: { id: 'one' } });
  } else if (!['none', 'initial'].includes(state)) {
    assert.ok((await rec.pages.update(id, { immediate: true })).ok);
    if (state === 'live' || state === 'replacement') {
      fs.writeFileSync(path.join(path.dirname(file), 'summary.md'), '## Overview\nNew notes.');
      if (state === 'replacement') {
        await rec.pages.update(id, { immediate: true });
        await rec.shutdown();
        rec = reopenPages(t, ctx);
        await until(() => ctx.requests.length === 3 && !rec.pages.hasWork(id));
        assert.deepEqual(ctx.requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
      }
    } else assert.ok((await rec.pages.remove(id)).ok);
  }
  const row = await pageRow(rec, id);
  if (state === 'replacement') assert.ok(row.recovery);
  const reply = Promise.withResolvers();
  t.after(() => reply.resolve(Response.json({ id: 'unused' })));
  const requests = [];
  rec.pages.fetch = async (url, init) => {
    requests.push(init.method === 'POST' ? 'POST' : init.method + ' ' + url.split('/').pop());
    return init.method === 'DELETE' ? Response.json({}) : reply.promise;
  };
  ctx.rec = rec;
  return { ctx, rec, file, read, save, id, row, reply, requests, remove: () => rec.unsharePage({ meeting: id }) };
}

for (const [state, outcomes] of Object.entries(takeDownCases)) {
  for (const [column, timing] of takeDownTimings.entries()) {
    test(`Take Down matrix, ${state}, ${timing}`, async t => {
      const { rec, file, read, id, row, reply, requests, remove } = await removalFixture(t, state);
      const [expected, final, success] = takeDownOutcomes[outcomes[column]];
      const pending = state === 'restore pending';
      const idle = state === 'none' || state === 'removed';
      const waitForAuth = pending || timing === 'before dispatch';
      const credential = Promise.withResolvers();
      const original = rec.d.auth.credential;
      if (waitForAuth) rec.d.auth.credential = () => credential.promise;
      let action;
      if (state === 'replacement') action = row.copy();
      else if (state === 'restore' || pending) action = row.tray();
      else if (!idle) action = rec.pages.update(id, { immediate: true });
      rec.d.auth.credential = original;
      if (!idle && !waitForAuth) await until(() => requests.length === 1);
      if (pending) assert.ok(read().page_removed && !read().page_pending);
      if (timing === 'after reply') {
        if (pending) credential.resolve('key-123'); // Before the continuation can dispatch.
        else {
          reply.resolve(Response.json({ id: 'two' }));
          await action;
        }
      }
      if (timing === 'delayed read') {
        const readInfo = store.readInfo;
        let once = true;
        t.mock.method(store, 'readInfo', (name, ...args) => {
          if (once && name === file) { once = false; return store.READ_BUSY; }
          return readInfo(name, ...args);
        });
      }
      const removing = remove();
      credential.resolve(timing === 'lost reply' ? null : 'key-123');
      if (timing === 'lost reply' && !idle && !pending) reply.reject(new Error('reply lost'));
      else reply.resolve(Response.json({ id: 'two' }));
      const [result] = await Promise.all([removing, action]);
      assert.deepEqual(requests, expected);
      assert.equal(result.ok, success);
      const info = read();
      if (final === 'uncertain') {
        assert.equal(result.status, 'uncertain');
        assert.equal(result.message, unconfirmedRemoval);
        assert.equal(info.page_pending.status, 'uncertain');
        assert.equal(info.shared_page?.id, state === 'replacement' ? 'one' : undefined);
      } else {
        assert.equal(info.shared_page, undefined);
        assert.equal(info.page_pending, undefined);
      }
      assert.equal(Boolean(info.page_removed), final === 'removed');
      if (timing !== 'after reply' || pending) assert.deepEqual(row.copied, []);
    });
  }
}

const unconfirmedRemoval = "Call.md couldn't confirm the page was taken down. It may still be up.";
const refusedRemoval = 'The page is still up. Choose Take Down again to remove it.';

function assertRemovalHint(row, text) {
  const captions = require('../ui/captions');
  const queue = captions.createMessages();
  captions.pushMessage(queue, row.hints.at(-1), 0);
  assert.equal(captions.tickMessages(queue, 0).text, text);
  assert.equal(captions.tickMessages(queue, 12000, { held: true }).left, 10000);
  assert.equal(captions.tickMessages(queue, 22000), null);
}

for (const changed of ['page', 'owner', 'attempt']) {
  test(`Take Down matrix, replacement, delayed read with a different ${changed}`, async t => {
    const { rec, file, read, save, id, row, reply, requests, remove } = await removalFixture(t, 'replacement');
    const copy = row.copy();
    await until(() => requests.length === 1);
    const readInfo = store.readInfo;
    let busy = true;
    t.mock.method(store, 'readInfo', (name, ...args) => name === file && busy ? store.READ_BUSY : readInfo(name, ...args));
    const removing = row.takeDown();
    busy = false;
    reply.resolve(Response.json({ id: 'two' }));
    await rec.pages.jobs.get(id).running;
    const accepted = read();
    const info = read();
    assert.equal(info.shared_page.id, 'two');
    if (changed === 'page') info.shared_page.id = 'unrelated';
    if (changed === 'owner') info.media_owner = info.page_owner = 'B';
    if (changed === 'attempt') info.page_creation = { ...info.page_creation, attempt: 'unrelated' };
    save(info);
    await removing;
    assert.equal((await copy).message, refusedRemoval);
    assertRemovalHint(row, refusedRemoval);
    const failures = failMeetingRead(t, path.dirname(file), stack => stack.includes('PageQueue.remove ('), 'EBUSY');
    assert.equal((await remove()).message, unconfirmedRemoval);
    assert.equal(failures(), 1);
    await row.takeDown();
    assertRemovalHint(row, unconfirmedRemoval);
    assert.deepEqual(requests, ['POST']);
    assert.deepEqual(read(), info);
    assert.deepEqual(row.copied, []);
    // Reconciliation itself must never remove anything. Only a new click
    // with the exact, original binding may take down the replacement.
    save(accepted);
    assert.ok(rec.recentCalls()[0].shared);
    assert.deepEqual(requests, ['POST']);
    await row.takeDown();
    assert.equal(row.flashes.at(-1), 'Page taken down');
    assert.deepEqual(requests, ['POST', 'DELETE two']);
    assert.ok(read().page_removed);
  });
}

for (const event of ['account switch', 'lost reply during a delayed read']) {
  test(`Take Down matrix, replacement interrupted by ${event}`, async t => {
    const { ctx, rec, file, read, id, row, reply, requests, remove } = await removalFixture(t, 'replacement');
    const copy = row.copy();
    await until(() => requests.length === 1);
    const lost = event !== 'account switch';
    if (lost) {
      const original = store.readInfo;
      let busy = true;
      t.mock.method(store, 'readInfo', (name, ...args) => {
        if (busy && name === file) { busy = false; return store.READ_BUSY; }
        return original(name, ...args);
      });
    }
    const removing = row.takeDown();
    if (lost) reply.reject(new Error('reply lost'));
    else {
      ctx.account.owner = 'B';
      reply.resolve(Response.json({ id: 'two' }));
    }
    const [, result] = await Promise.all([removing, copy]);
    assert.equal(result.message, lost ? unconfirmedRemoval : refusedRemoval);
    assertRemovalHint(row, result.message);
    assert.deepEqual(requests, ['POST']);
    assert.deepEqual(row.copied, []);
    assert.equal(read().page_owner, 'A');
    assert.equal(read().shared_page.id, lost ? 'one' : 'two');
    assert.equal(read().page_pending?.status, lost ? 'uncertain' : undefined);
    assert.equal(rec.pages.hasWork(id), false);
    if (lost) {
      assert.equal((await remove()).message, unconfirmedRemoval);
      assert.deepEqual(requests, ['POST']);
    } else {
      ctx.account.owner = 'A';
      assert.deepEqual(requests, ['POST']);
      assert.ok((await remove()).ok);
      assert.deepEqual(requests, ['POST', 'DELETE two']);
    }
  });
}

const conflictHint = 'Call.md will check this page again next time it opens.';

for (const restore of [false, true]) {
  test(`Take Down matrix, summary edit during a conflict, original attempt restored ${restore}`, async t => {
    const { ctx, rec, file, read, save, id, row, reply, requests, remove } = await removalFixture(t, 'replacement');
    const copying = row.copy();
    await until(() => requests.length === 1);
    reply.resolve(Response.json({ id: 'two' }));
    assert.ok((await copying).ok);
    const receipt = () => store.readJson(rec.pages.acknowledgementFile(id));
    const original = receipt();
    const accepted = read();
    save({ ...accepted, page_creation: { ...accepted.page_creation, attempt: 'conflict' } });
    assert.equal((await remove()).message, unconfirmedRemoval);
    const hints = [];
    rec.d.ui.flash = hint => hints.push(hint);
    fs.unlinkSync(path.join(path.dirname(file), 'summary.md'));
    for (let i = 0; i < 2; i++) {
      const result = await rec.pages.update(id, { immediate: true });
      assert.equal(result.status, 'conflict');
      assert.equal(rec.pages.state(id).message, conflictHint);
      assert.deepEqual(receipt(), original);
      assert.deepEqual(requests, ['POST']);
      assert.ok(!rec.pages.hasWork(id));
      assert.deepEqual(rec.notReady({ forQuit: true }), []);
    }
    assert.equal(hints.length, 1);
    assertRemovalHint({ hints }, conflictHint);
    assert.ok(rec.recentCalls()[0].shared, 'Take Down remains available');
    assert.equal((await rec.copyCallPage(id)).status, 'conflict');
    const menu = quitMenu(rec);
    await menu.quit();
    assert.deepEqual(menu.exits, ['quit']);
    assert.deepEqual(menu.notices, []);
    await rec.shutdown();
    if (restore) save({ ...read(), page_creation: accepted.page_creation });
    const next = reopenPages(t, ctx);
    await until(() => !next.pages.hasWork(id));
    assert.deepEqual(requests, restore ? ['POST', 'PATCH two'] : ['POST']);
    assert.deepEqual(receipt().creation, original.creation);
    assert.deepEqual(next.notReady({ forQuit: true }), []);
    const result = await next.unsharePage({ meeting: id });
    assert.equal(result.ok, restore);
    if (restore) assert.deepEqual(requests, ['POST', 'PATCH two', 'DELETE two']);
    else {
      assert.equal(result.message, unconfirmedRemoval);
      assert.deepEqual(requests, ['POST']);
    }
  });
}

test('a page conflict during credential renewal releases a waiting Quit with one notice', async t => {
  const { ctx, rec, id, read, save, requests, reply } = await removalFixture(t, 'live');
  reply.resolve(Response.json({}));
  const info = read();
  info.export.player_url = 'https://console.videodb.io/player?url=recording';
  save({ ...info, page_step: 'processing', page_pending: {} });
  const auth = Promise.withResolvers();
  t.after(() => auth.resolve('key-123'));
  rec.d.auth.credential = () => auth.promise;
  const menu = quitMenu(rec);
  const patch = rec.pages.update(id, { immediate: true });
  await menu.quit();
  assert.deepEqual(rec.notReady({ forQuit: true }), [id]);
  assert.deepEqual(menu.exits, []);
  save({ ...read(), page_creation: { ...read().page_creation, attempt: 'changed' } });
  auth.resolve('key-123');
  assert.equal((await patch).status, 'conflict');
  await until(() => menu.exits.length);
  assert.deepEqual(requests, []);
  assert.deepEqual(rec.notReady({ forQuit: true }), []);
  assert.equal(menu.notices.length, 2);
  assert.equal(menu.notices[1].body, 'Your recording is ready. Call.md will check its call page again next time it opens.');
  assert.equal(ctx.ui.flashes.filter(f => f.text === conflictHint).length, 0);
});

for (const status of [200, 429]) {
  for (const method of ['POST', 'PATCH']) {
    test(`Take Down matrix, a newer ${method} supersedes a parked ${status} receipt`, async t => {
      const { rec, id, read, save, requests, reply } = await removalFixture(t, 'live');
      const original = read();
      const file = rec.pages.acknowledgementFile(id);
      const previous = store.readJson(file);
      const patch = rec.pages.update(id, { immediate: true });
      await until(() => requests.length);
      save({ ...read(), shared_page: { id: 'other' } });
      const write = store.writeJson;
      let busy = true, writes = 0;
      t.mock.method(store, 'writeJson', (dest, value, ...args) => {
        if (dest === file) {
          writes++;
          if (busy) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        return write(dest, value, ...args);
      });
      reply.resolve(new Response(null, { status }));
      await until(() => read().page_pending?.patch_reply);
      const parked = read().page_pending.patch_reply;
      const hash = (...parts) => createHash('sha256').update(JSON.stringify([id, original.page_owner, ...parts])).digest('hex');
      const attempt = method === 'POST' ? hash('next') : hash('one', 'next');
      const next = method === 'POST'
        ? { ...previous, attempt, page_id: 'newer', creation: { attempt, page: 'newer', target: hash('newer', 'page') } }
        : { ...parked, attempt, status: 'rate_limited', retryAt: Date.now() + 96000 };
      write(file, next);
      const latest = method === 'POST'
        ? { ...original, shared_page: { id: 'newer' }, page_creation: next.creation, page_pending: {} }
        : { ...original, page_pending: { patch_id: 'next' } };
      save(latest);
      const before = writes;
      busy = false;
      await patch;
      assert.equal(writes, before, 'no retry or final write after supersession');
      assert.deepEqual(store.readJson(file), next);
      assert.deepEqual(read(), latest);
      if (method === 'POST') assert.match((await rec.copyCallPage(id)).page.url, /\/newer$/);
      else assert.equal(rec.pages.readForResume(id).page_pending.retryAt, next.retryAt);
      assert.deepEqual(requests, ['PATCH one']);
    });
  }
}

for (const changed of ['marker', 'receipt']) {
  test(`a newer ${changed} alone stops a local PATCH receipt retry`, async t => {
    const { rec, id, read, save, requests, reply } = await removalFixture(t, 'live');
    const file = rec.pages.acknowledgementFile(id);
    const first = store.readJson(file);
    const patch = rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    save({ ...read(), shared_page: { id: 'other' } });
    const write = store.writeJson;
    let busy = true;
    t.mock.method(store, 'writeJson', (dest, value, ...args) => {
      if (busy && dest === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return write(dest, value, ...args);
    });
    reply.resolve(Response.json({}));
    await until(() => read().page_pending?.patch_reply);
    if (changed === 'marker') save({ ...read(), page_pending: { patch_id: 'next' } });
    const expected = changed === 'marker' ? first : { ...first, ts: first.ts + 1 };
    write(file, expected);
    busy = false;
    await patch;
    assert.deepEqual(store.readJson(file), expected);
    assert.deepEqual(requests, ['PATCH one']);
  });
}

for (const method of ['POST', 'PATCH', 'DELETE']) {
  test(`a ${method} reply cannot replace a receipt that advanced during the request`, async t => {
    const { rec, id, read, reply, remove } = await removalFixture(t, method === 'POST' ? 'initial' : 'live');
    const file = rec.pages.acknowledgementFile(id);
    const started = Promise.withResolvers();
    rec.pages.fetch = async (_, init) => {
      started.resolve(init.method);
      return reply.promise;
    };
    const running = method === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    assert.equal(await started.promise, method);
    const marker = read();
    const newer = { method: 'PATCH', status: 'rate_limited', page_id: 'one', attempt: 'later', retryAt: Date.now() + 96000 };
    store.writeJson(file, newer);
    reply.resolve(Response.json({ id: 'one' }));
    assert.equal((await running).ok, false);
    assert.deepEqual(store.readJson(file), newer);
    assert.deepEqual(read(), marker);
  });
}

for (const response of ['DELETE', 'PATCH 200', 'PATCH 429']) {
  test(`Take Down matrix, unreadable meeting through shutdown after ${response}`, async t => {
    const { ctx, rec, id, file, read, requests, reply, remove } = await removalFixture(t, 'live');
    rec.pages.rateLimit = 60000;
    rec.pages.fetch = async (_, init) => { requests.push(init.method); return reply.promise; };
    const running = response === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    const before = read();
    let busy = true;
    const failures = failMeetingRead(t, path.dirname(file), () => busy, 'EBUSY', Infinity);
    const start = Date.now();
    reply.resolve(new Response(null, { status: response === 'PATCH 429' ? 429 : 200 }));
    await until(() => failures() > 0);
    const received = Date.now();
    await rec.shutdown();
    await running;
    busy = false;
    assert.deepEqual(read(), before);
    if (response === 'DELETE') {
      const link = require('../lib/pages').pageBinding(path.dirname(file), id, read());
      assert.equal(link.url, undefined, 'offline lookup must not offer the dead link');
    }
    const next = reopenPages(t, ctx);
    await tick(125);
    const saved = read();
    const ack = store.readJson(next.pages.acknowledgementFile(id));
    if (response === 'DELETE') {
      assert.ok(saved.page_removed);
      assert.equal(next.pages.state(id).url, undefined);
    } else if (response === 'PATCH 429') {
      assert.ok(ack.retryAt >= start + 60000 && ack.retryAt <= received + 60000);
      assert.equal(saved.page_pending.retryAt, ack.retryAt);
    } else {
      assert.notEqual(saved.page_step, before.page_step);
      assert.equal(saved.page_step, ack.step);
    }
    assert.deepEqual(requests, [response.split(' ')[0]]);
  });
}

function pageStages(file) {
  const dir = path.dirname(file);
  return fs.readdirSync(dir).filter(name => name.startsWith('.page-reply-')).map(name => store.readJson(path.join(dir, name)));
}

for (const response of ['DELETE', 'PATCH 200', 'PATCH 429']) {
  test(`Take Down matrix, both regular writes locked through Quit after ${response}`, async t => {
    const { ctx, rec, id, file, read, requests, reply, remove } = await removalFixture(t, 'live');
    const receipt = rec.pages.acknowledgementFile(id);
    const prior = store.readJson(receipt);
    rec.pages.rateLimit = 60000;
    rec.pages.fetch = async (_, init) => { requests.push(init.method); return reply.promise; };
    const running = response === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    const before = read();
    let locked = true;
    const write = store.writeJson;
    const attempts = [];
    t.mock.method(store, 'writeJson', (dest, value, ...args) => {
      if (locked && (dest === file || dest === receipt)) {
        attempts.push({ dest, staged: pageStages(file), value });
        throw Object.assign(new Error('busy'), { code: dest === file ? 'EBUSY' : 'EAGAIN' });
      }
      return write(dest, value, ...args);
    });
    reply.resolve(new Response(null, { status: response === 'PATCH 429' ? 429 : 200 }));
    await until(() => attempts.some(a => a.dest === file));
    await rec.shutdown({ deadline: performance.now() + 130 });
    await running;
    locked = false;
    assert.deepEqual(read(), before);
    assert.deepEqual(store.readJson(receipt), prior);
    const [stage] = pageStages(file);
    assert.ok(stage, 'reply must survive both failed writes');
    assert.equal(attempts[0].dest, receipt);
    for (const attempt of attempts) assert.deepEqual(attempt.staged, [stage]);
    assert.deepEqual(stage.ack, JSON.parse(JSON.stringify(attempts[0].value)));
    const next = reopenPages(t, ctx);
    await tick(125);
    assert.deepEqual(store.readJson(receipt), stage.ack);
    assert.deepEqual(pageStages(file), []);
    if (response === 'DELETE') {
      assert.ok(read().page_removed);
      assert.equal(next.pages.state(id).url, undefined);
    } else if (response === 'PATCH 429') {
      assert.equal(read().page_pending.retryAt, stage.ack.ts + 60000);
    } else assert.equal(read().page_step, stage.ack.step);
    assert.deepEqual(requests, [response.split(' ')[0]]);
  });
}

for (const timing of ['before exit', 'after exit', 'full resume']) {
  test(`Take Down matrix, staged DELETE with a new marker ${timing}`, async t => {
    const { ctx, rec, id, file, read, save, requests, remove } = await removalFixture(t, 'live');
    const receipt = rec.pages.acknowledgementFile(id);
    const prior = store.readJson(receipt);
    const original = read();
    const newer = { ...original, page_pending: { patch_id: 'next' } };
    let busy = false;
    const failures = failMeetingRead(t, path.dirname(file), () => busy, 'EBUSY', Infinity);
    rec.pages.fetch = async (_, init) => {
      requests.push(init.method);
      if (init.method === 'DELETE') busy = true;
      return new Response(null, { status: init.method === 'DELETE' ? 204 : 404 });
    };
    const removing = remove();
    await until(() => failures() > 0);
    if (timing === 'before exit') save(newer);
    await rec.shutdown({ deadline: performance.now() + 120 });
    await removing;
    busy = false;
    if (timing !== 'before exit') save(newer);
    const offline = require('../lib/pages').pageBinding(path.dirname(file), id, read());
    const next = timing === 'full resume' ? reopenPages(t, ctx) : setup({ dataDir: ctx.dataDir }).rec;
    t.after(() => next.shutdown());
    next.d.auth.pageOwner = () => 'A';
    next.pages.fetch = rec.pages.fetch;
    if (timing === 'full resume') await tick(170);
    assert.deepEqual(requests, ['DELETE']);
    assert.equal(offline.url, undefined);
    assert.equal(offline.conflict?.status, 'conflict');
    assert.equal(next.pages.state(id).status, 'conflict');
    assert.equal((await next.copyCallPage(id)).status, 'conflict');
    assert.equal((await next.pages.update(id, { immediate: true })).status, 'conflict');
    assert.equal((await next.pages.remove(id)).status, 'conflict');
    assert.deepEqual(requests, ['DELETE']);
    assert.deepEqual(read().page_pending, newer.page_pending);
    assert.deepEqual(store.readJson(receipt), prior);
    save(original);
    assert.equal(next.pages.state(id).status, 'removed');
    assert.ok(read().page_removed);
    assert.deepEqual(pageStages(file), []);
  });
}

test('Take Down matrix, a busy old stage cannot hide a verified replacement', async t => {
  const { rec, id, file, read, save, requests, reply } = await removalFixture(t, 'live');
  const patch = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  const target = createHash('sha256').update(JSON.stringify([id, 'A', 'two', 'page'])).digest('hex');
  const creation = { attempt: 'replacement', page: 'two', target };
  const replacement = { ...read(), shared_page: { id: 'two' }, page_creation: creation, page_pending: {} };
  const receipt = rec.pages.acknowledgementFile(id);
  const accepted = { method: 'POST', status: 'accepted', page_id: 'two', attempt: creation.attempt, creation, ts: Date.now(), step: replacement.page_step };
  store.writeJson(receipt, accepted);
  save(replacement);
  reply.resolve(new Response(null, { status: 429 }));
  await patch;
  const stages = pageStages(file);
  assert.equal(stages[0].ack.page_id, 'one');
  const readInfo = store.readInfo;
  let reads = 0;
  t.mock.method(store, 'readInfo', dest => {
    if (path.basename(dest).startsWith('.page-reply-')) {
      reads++;
      return store.READ_BUSY;
    }
    return readInfo(dest);
  });
  assert.match(rec.pages.state(id).url || '', /\/two$/);
  assert.match((await rec.copyCallPage(id)).page.url, /\/two$/);
  assert.equal(reads, 0);
  assert.deepEqual(read(), replacement);
  assert.deepEqual(store.readJson(receipt), accepted);
  assert.deepEqual(pageStages(file), stages);
  assert.deepEqual(requests, ['PATCH one']);
});

test('Take Down matrix, two queues advance the same creation before DELETE returns', async t => {
  const { ctx, rec, id, file, read, save, requests, remove } = await removalFixture(t, 'live');
  const receipt = rec.pages.acknowledgementFile(id);
  const first = store.readJson(receipt);
  const deletion = Promise.withResolvers();
  rec.pages.fetch = async (_, init) => {
    requests.push(init.method);
    return init.method === 'DELETE' ? deletion.promise : Response.json({});
  };
  const removing = remove();
  await until(() => requests.length);
  const { rec: concurrent } = setup({ dataDir: ctx.dataDir });
  t.after(() => concurrent.shutdown());
  concurrent.d.auth.pageOwner = () => 'A';
  concurrent.pages.fetch = rec.pages.fetch;
  assert.ok((await concurrent.pages.update(id, { immediate: true })).ok);
  const revised = read();
  const updated = store.readJson(receipt);
  assert.equal(updated.method, 'PATCH');
  assert.deepEqual(updated.creation, first.creation);
  deletion.resolve(new Response(null, { status: 204 }));
  await removing;
  await rec.shutdown();
  const { rec: next } = setup({ dataDir: ctx.dataDir });
  t.after(() => next.shutdown());
  next.d.auth.pageOwner = () => 'A';
  next.pages.fetch = rec.pages.fetch;
  const readInfo = store.readInfo;
  let hits = 0;
  const locked = t.mock.method(store, 'readInfo', dest => {
    if (path.basename(dest).startsWith('.page-reply-')) {
      hits++;
      return store.READ_BUSY;
    }
    return readInfo(dest);
  });
  assert.equal(next.pages.state(id).url, undefined);
  assert.ok(hits, 'a matching busy deletion must still withhold the link');
  locked.mock.restore();
  const link = require('../lib/pages').pageBinding(path.dirname(file), id, read());
  assert.equal(link.url, undefined);
  assert.equal(next.pages.state(id).status, 'conflict');
  assert.equal((await next.copyCallPage(id)).ok, false);
  fs.writeFileSync(path.join(path.dirname(file), 'summary.md'), '## Overview\nAnother edit.');
  assert.equal((await next.pages.update(id, { immediate: true })).status, 'conflict');
  assert.deepEqual(store.readJson(receipt), updated);
  assert.deepEqual(read(), revised);
  assert.deepEqual(requests, ['DELETE', 'PATCH']);
  // Reuse of a page ID by another creation is outside the tombstone.
  const creation = { ...updated.creation, attempt: 'new-creation' };
  store.writeJson(receipt, { ...first, attempt: creation.attempt, creation });
  save({ ...revised, page_creation: creation });
  assert.match(next.pages.state(id).url, /\/one$/);
});

function blockReceiptVerification(t, file, once = false) {
  const write = store.writeJson;
  const read = fs.readFileSync;
  const hit = Promise.withResolvers();
  let busy = false, first = true;
  t.mock.method(store, 'writeJson', (dest, value, ...args) => {
    const result = write(dest, value, ...args);
    if (first && dest === file) {
      first = false;
      busy = true;
    }
    return result;
  });
  t.mock.method(fs, 'readFileSync', (source, ...args) => {
    if (busy && source === file) {
      hit.resolve();
      if (once) busy = false;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return read(source, ...args);
  });
  return { hit: hit.promise, unlock: () => { busy = false; } };
}

for (const timing of ['one read', 'through exit']) {
  test(`Take Down matrix, cancel a restore after the 429 verification misses ${timing}`, async t => {
    const { ctx, rec, id, file, read, requests, remove, row, reply } = await removalFixture(t, 'restore');
    rec.pages.rateLimit = 50;
    const receipt = rec.pages.acknowledgementFile(id);
    const lock = blockReceiptVerification(t, receipt, timing === 'one read');
    const copy = row.tray();
    await until(() => requests.length);
    reply.resolve(new Response(null, { status: 429 }));
    await lock.hit;
    const removal = remove();
    await rec.shutdown({ deadline: performance.now() + 150 });
    await Promise.all([removal, copy]);
    lock.unlock();
    if (timing === 'through exit') {
      const rejected = store.readJson(receipt);
      const newer = { ...rejected, attempt: 'unrelated' };
      const original = read();
      store.writeJson(receipt, newer);
      assert.deepEqual(rec.pages.readForResume(id), original);
      assert.deepEqual(store.readJson(receipt), newer);
      store.writeJson(receipt, rejected);
    }
    const next = reopenPages(t, ctx);
    await tick(200);
    assert.deepEqual(requests, ['POST']);
    assert.equal(next.pages.state(id).status, 'removed');
    assert.equal(store.readJson(receipt).status, 'cancelled');
    assert.deepEqual(pageStages(file), []);
    assert.ok(read().page_removed && !read().page_pending && !read().shared_page);
    assert.deepEqual(row.copied, []);
  });
}

for (const response of ['DELETE', 'PATCH 200', 'PATCH 429']) {
  test(`Take Down matrix, retire only verified stages after an unreadable ${response} receipt`, async t => {
    const { ctx, rec, id, file, read, requests, remove, reply } = await removalFixture(t, 'live');
    const receipt = rec.pages.acknowledgementFile(id);
    const lock = blockReceiptVerification(t, receipt);
    rec.pages.rateLimit = 60000;
    reply.resolve(new Response(null, { status: response === 'PATCH 429' ? 429 : 200 }));
    const task = response === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    await lock.hit;
    await rec.shutdown({ deadline: performance.now() + 130 });
    await task;
    lock.unlock();
    const saved = store.readJson(receipt);
    const [stage] = pageStages(file);
    assert.deepEqual(stage.ack, saved);
    const unrelated = { ...stage, identity: 'unrelated', binding: 'other' };
    store.writeJson(path.join(path.dirname(file), '.page-reply-unrelated.json'), unrelated);
    const next = reopenPages(t, ctx);
    await tick(125);
    if (response === 'DELETE') {
      assert.equal(next.pages.state(id).status, 'removed');
      assert.ok(read().page_removed);
    } else if (response === 'PATCH 429') assert.equal(read().page_pending.retryAt, saved.retryAt);
    else assert.equal(read().page_step, saved.step);
    assert.deepEqual(pageStages(file), [unrelated]);
    assert.deepEqual(requests, [response.split(' ')[0] + ' one']);
  });
}

test('a verified tombstone survives a later same-creation receipt without removing newer edits', async t => {
  const { rec, id, file, read, save, requests, remove } = await removalFixture(t, 'live');
  const receipt = rec.pages.acknowledgementFile(id);
  const earlier = store.readJson(receipt);
  const original = read();
  assert.ok((await remove()).ok);
  assert.deepEqual(pageStages(file), []);
  const newer = { ...original, title: 'New notes', page_pending: { patch_id: 'later' } };
  const updated = { ...earlier, method: 'PATCH', attempt: 'later' };
  store.writeJson(receipt, updated);
  save(newer);
  assert.equal(rec.pages.state(id).status, 'conflict');
  assert.equal((await rec.copyCallPage(id)).ok, false);
  assert.equal((await rec.pages.update(id, { immediate: true })).status, 'conflict');
  assert.deepEqual(read(), newer);
  assert.deepEqual(store.readJson(receipt), updated);
  assert.deepEqual(requests, ['DELETE one']);
});

test('a late 404 cannot move the receipt past a write-ahead deletion', async t => {
  const { ctx, rec, id, file, read, requests, reply } = await removalFixture(t, 'live');
  const { rec: other } = setup({ dataDir: ctx.dataDir });
  t.after(() => other.shutdown());
  other.d.auth.pageOwner = () => 'A';
  const removed = Promise.withResolvers();
  other.pages.fetch = async (_, init) => { requests.push(init.method); return removed.promise; };
  const removing = other.pages.remove(id);
  await until(() => requests.length);
  const patch = rec.pages.update(id, { immediate: true });
  await until(() => requests.length === 2);
  const marker = read().page_pending;
  const receipt = rec.pages.acknowledgementFile(id);
  const prior = store.readJson(receipt);
  let busy = true;
  const failures = failMeetingRead(t, path.dirname(file), () => busy, 'EBUSY', Infinity);
  removed.resolve(new Response(null, { status: 204 }));
  await until(() => failures() > 0);
  await other.shutdown({ deadline: performance.now() + 100 });
  await removing;
  busy = false;
  reply.resolve(new Response(null, { status: 404 }));
  assert.equal((await patch).status, 'conflict');
  assert.deepEqual(store.readJson(receipt), prior);
  assert.deepEqual(read().page_pending, marker);
  assert.equal(rec.pages.state(id).url, undefined);
  assert.deepEqual(requests, ['DELETE', 'PATCH one']);
});

test('a write-ahead receipt stays staged through a busy verification read', async t => {
  const { rec, id, file, requests, reply } = await removalFixture(t, 'live');
  const receipt = rec.pages.acknowledgementFile(id);
  const read = store.readInfo;
  const fault = Promise.withResolvers();
  let blocked = false;
  t.mock.method(store, 'readInfo', dest => {
    const value = read(dest);
    if (!blocked && dest === receipt && value?.method === 'PATCH') {
      blocked = true;
      fault.resolve();
      return store.READ_BUSY;
    }
    return value;
  });
  reply.resolve(Response.json({}));
  const running = rec.pages.update(id, { immediate: true });
  await Promise.race([fault.promise, running]);
  assert.ok(blocked);
  assert.equal(pageStages(file).length, 1);
  assert.ok((await running).ok);
  assert.deepEqual(pageStages(file), []);
  assert.deepEqual(requests, ['PATCH one']);
});

test('a write-ahead creation survives a busy receipt with writable meeting metadata', async t => {
  const { ctx, rec, id, file, requests, reply } = await removalFixture(t, 'initial');
  const receipt = rec.pages.acknowledgementFile(id);
  const write = store.writeJson;
  let locked = true, faults = 0;
  t.mock.method(store, 'writeJson', (dest, value, ...args) => {
    if (locked && dest === receipt) {
      faults++;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return write(dest, value, ...args);
  });
  reply.resolve(Response.json({ id: 'one' }));
  const running = rec.pages.update(id, { immediate: true });
  await until(() => faults);
  await rec.shutdown({ deadline: performance.now() + 100 });
  await running;
  locked = false;
  const next = reopenPages(t, ctx);
  assert.match(next.pages.state(id).url, /\/one$/);
  assert.equal(store.readJson(receipt).creation.page, 'one');
  assert.deepEqual(pageStages(file), []);
  assert.deepEqual(requests, ['POST']);
});

test('a staged page reply requires the original marker, page, owner and receipt on relaunch', async t => {
  const { ctx, rec, id, file, read, save, requests, reply } = await removalFixture(t, 'live');
  const receipt = rec.pages.acknowledgementFile(id);
  const prior = store.readJson(receipt);
  const running = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  const original = read();
  let busy = true;
  const failures = failMeetingRead(t, path.dirname(file), () => busy, 'EBUSY', Infinity);
  reply.resolve(new Response(null, { status: 429 }));
  await until(() => failures() > 0);
  await rec.shutdown({ deadline: performance.now() + 100 });
  await running;
  busy = false;
  const { rec: next } = setup({ dataDir: ctx.dataDir });
  t.after(() => next.shutdown());
  for (const change of [
    { page_pending: { patch_id: 'newer' } },
    { shared_page: { id: 'different' } },
    { page_owner: 'B' },
    { page_creation: { ...original.page_creation, attempt: 'different' } },
  ]) {
    const newer = { ...original, ...change };
    save(newer);
    assert.deepEqual(next.pages.readForResume(id), newer);
    assert.deepEqual(store.readJson(receipt), prior);
  }
  save(original);
  const advanced = { ...prior, ts: prior.ts + 1 };
  store.writeJson(receipt, advanced);
  assert.deepEqual(next.pages.readForResume(id), original);
  assert.deepEqual(store.readJson(receipt), advanced);
  store.writeJson(receipt, prior);
  const recovered = next.pages.readForResume(id);
  assert.equal(recovered.page_pending.status, 'rate_limited');
  assert.equal(recovered.page_pending.retryAt, store.readJson(receipt).retryAt);
  assert.deepEqual(requests, ['PATCH one']);
});

for (const phase of ['acquire', 'release']) {
  test(`Take Down matrix, busy holder during lock ${phase}`, async t => {
    const { rec, id, file, read, requests, reply, remove } = await removalFixture(t, 'live');
    const lock = path.join(path.dirname(file), '.page-ack.lock');
    const method = phase === 'acquire' ? 'mkdirSync' : 'rmdirSync';
    const original = fs[method];
    let faults = 0;
    t.mock.method(fs, method, (dest, ...args) => {
      if (path.dirname(dest) === lock && !faults) {
        faults++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return original(dest, ...args);
    });
    reply.resolve(Response.json({}));
    const patch = rec.pages.update(id, { immediate: true });
    await until(() => faults);
    if (phase === 'acquire') await rec.shutdown({ deadline: performance.now() + 200 });
    assert.ok((await patch)?.ok);
    if (phase === 'release') {
      const removing = remove();
      await until(() => requests.includes('DELETE one'));
      await rec.shutdown({ deadline: performance.now() + 200 });
      assert.ok((await removing)?.ok);
      assert.ok(read().page_removed);
    } else assert.equal(store.readJson(rec.pages.acknowledgementFile(id)).method, 'PATCH');
    assert.equal(fs.existsSync(lock), false);
  });
}

test('Take Down matrix, a saved DELETE cannot clear a newer PATCH during retry or relaunch', async t => {
  const { ctx, rec, id, file, read, requests, remove } = await removalFixture(t, 'live');
  const blocked = Promise.withResolvers();
  const write = store.writeJson;
  let busy = true;
  t.mock.method(store, 'writeJson', (dest, value, ...args) => {
    if (busy && dest === file && value.page_removed) {
      blocked.resolve();
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return write(dest, value, ...args);
  });
  const removing = remove();
  await blocked.promise;
  const newer = { ...read(), page_pending: { patch_id: 'next' } };
  // Keep the unrelated player-link migration out of the relaunch diff.
  newer.export.player_url = 'https://console.videodb.io/player?url=https%3A%2F%2Fexample.invalid%2Frecording.m3u8';
  write(file, newer);
  busy = false;
  assert.equal((await removing).ok, false);
  assert.deepEqual(read(), newer);
  await rec.shutdown();
  const next = reopenPages(t, ctx);
  assert.deepEqual(next.pages.readForResume(id), newer);
  assert.equal(next.pages.state(id).url, undefined);
  assert.deepEqual(read(), newer);
  assert.deepEqual(requests, ['DELETE one']);
});

test('a busy receipt lock delays comparison and a dead holder is reclaimed', async t => {
  const { rec, id, read, reply } = await removalFixture(t, 'live');
  const file = rec.pages.acknowledgementFile(id);
  const before = store.readJson(file);
  const lock = path.join(path.dirname(file), '.page-ack.lock');
  const holder = path.join(lock, '1234-abc');
  fs.mkdirSync(holder, { recursive: true });
  let alive = true;
  const probe = t.mock.method(process, 'kill', () => {
    if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  reply.resolve(Response.json({}));
  const patch = rec.pages.update(id, { immediate: true });
  await until(() => probe.mock.callCount());
  assert.deepEqual(store.readJson(file), before);
  assert.ok(read().page_pending.patch_id);
  alive = false;
  assert.ok((await patch).ok);
  assert.equal(store.readJson(file).method, 'PATCH');
  assert.equal(fs.existsSync(lock), false);
});

test('a create receipt retries against its committed creation marker', async t => {
  const { rec, id, read, requests, reply } = await removalFixture(t, 'initial');
  const file = rec.pages.acknowledgementFile(id);
  let writes = 0;
  const write = store.writeJson;
  t.mock.method(store, 'writeJson', (dest, value, ...args) => {
    if (dest === file && ++writes <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return write(dest, value, ...args);
  });
  reply.resolve(Response.json({ id: 'one' }));
  assert.match((await rec.copyCallPage(id)).page.url, /\/one$/);
  assert.deepEqual(store.readJson(file).creation, read().page_creation);
  assert.deepEqual(requests, ['POST']);
});

for (const changed of ['page', 'owner']) {
  test(`Take Down matrix, legacy PATCH with changed ${changed} and busy receipt writes`, async t => {
    const { ctx, rec, id, read, save, requests, reply } = await removalFixture(t, 'legacy');
    const original = { ...read(), media_owner: 'A' };
    save(original);
    assert.match(rec.pages.state(id).url, /\/one$/);
    const patch = rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    const pending = read();
    save(changed === 'page' ? { ...pending, shared_page: { id: 'other' } } : { ...pending, page_owner: 'B' });
    const file = rec.pages.acknowledgementFile(id);
    const write = store.writeJson;
    let writes = 0;
    t.mock.method(store, 'writeJson', (dest, value, ...args) => {
      if (dest === file && ++writes <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return write(dest, value, ...args);
    });
    const state = rec.pages.state(id);
    reply.resolve(Response.json({}));
    assert.equal((await patch).status, 'conflict');
    assert.equal(state.url, undefined);
    assert.equal((await rec.copyCallPage(id)).status, 'conflict');
    assert.equal((await rec.unsharePage({ meeting: id })).ok, false);
    assert.ok(writes >= 3);
    await rec.shutdown();
    const next = reopenPages(t, ctx);
    assert.equal(next.pages.state(id).url, undefined);
    save({ ...read(), shared_page: original.shared_page, page_owner: original.page_owner });
    await next.pages.update(id, { immediate: true });
    assert.match(next.pages.state(id).url, /\/one$/);
    assert.deepEqual(requests, ['PATCH one']);
  });
}

for (const status of [200, 429]) {
  for (const throughClose of [false, true]) {
    const scenario = throughClose ? 'receipt locked through close' : 'Take Down matrix, both receipt writes busy';
    test(`${scenario} while parking a ${status} PATCH`, async t => {
      const { ctx, rec, id, read, save, requests, reply } = await removalFixture(t, 'live');
      const original = read();
      rec.pages.rateLimit = 60000;
      const patch = rec.pages.update(id, { immediate: true });
      await until(() => requests.length);
      const pending = read();
      save({ ...pending, shared_page: { id: 'other' } });
      // A reader can already have parked the edit before the reply arrives.
      if (!throughClose) assert.equal(rec.pages.state(id).status, 'conflict');
      const file = rec.pages.acknowledgementFile(id);
      const write = store.writeJson;
      const attempts = [];
      let locked = true;
      t.mock.method(store, 'writeJson', (dest, value, ...args) => {
        if (dest === file && value.method === 'PATCH') {
          attempts.push(structuredClone(value));
          if (locked && (throughClose || attempts.length <= 2)) {
            throw Object.assign(new Error('busy'), { code: attempts.length === 1 ? 'EAGAIN' : 'EBUSY' });
          }
        }
        return write(dest, value, ...args);
      });
      reply.resolve(new Response(null, { status }));
      await until(() => attempts.length);
      if (throughClose) await rec.shutdown({ deadline: performance.now() + 100 });
      assert.equal((await patch).status, 'conflict');
      if (!throughClose) await rec.shutdown();
      locked = false;
      assert.ok(attempts.length >= 3);
      const [ack] = attempts;
      for (const attempt of attempts) assert.deepEqual(attempt, ack);
      assert.deepEqual(ack.creation, original.page_creation);
      assert.equal(ack.page_id, 'one');
      assert.equal(ack.status, status === 200 ? 'accepted' : 'rate_limited');
      if (throughClose) assert.equal(store.readJson(file).method, 'POST');
      else assert.deepEqual(store.readJson(file), ack);
      assert.equal(read().page_pending.patch_id, pending.page_pending.patch_id);
      assert.ok(read().page_pending.conflict);
      assert.equal(ctx.ui.flashes.filter(h => h.text === conflictHint).length, 1);
      assert.deepEqual(rec.notReady({ forQuit: true }), []);
      const next = reopenPages(t, ctx);
      assert.equal(next.pages.state(id).status, 'conflict');
      const restored = { ...read(), shared_page: original.shared_page };
      for (const change of [
        { page_pending: { ...restored.page_pending, patch_id: 'newer' } },
        { page_creation: { ...restored.page_creation, attempt: 'other' } },
        { page_owner: 'other' },
      ]) {
        const newer = { ...restored, ...change };
        save(newer);
        assert.deepEqual(next.pages.readForResume(id), newer);
      }
      save(restored);
      await next.pages.update(id, { immediate: true });
      assert.deepEqual(requests, ['PATCH one']);
      if (status === 200) {
        assert.equal(read().page_step, ack.step);
        assert.equal(read().page_pending, undefined);
      } else {
        assert.ok(ack.retryAt > Date.now());
        assert.equal(read().page_pending.retryAt, ack.retryAt);
        assert.equal(read().page_pending.status, 'rate_limited');
      }
    });
  }
}

test('Take Down matrix, a page ID changed during PATCH cannot redirect a link or consume the reply', async t => {
  const { ctx, rec, id, read, save, requests, reply, remove, row } = await removalFixture(t, 'live');
  const original = read();
  const patch = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  const current = read();
  current.shared_page.id = 'another';
  save(current);
  reply.resolve(Response.json({}));
  assert.equal((await patch).status, 'conflict');
  assert.equal(read().page_pending.patch_id, current.page_pending.patch_id);
  const ack = store.readJson(rec.pages.acknowledgementFile(id));
  assert.equal(ack.page_id, 'one');
  assert.deepEqual(ack.creation, original.page_creation);
  assert.equal(rec.pages.state(id).url, undefined);
  assert.equal((await rec.copyCallPage(id)).status, 'conflict');
  await row.tray();
  assert.deepEqual(row.copied, []);
  assert.equal(ctx.ui.flashes.filter(h => h.text === conflictHint).length, 1);
  assert.equal((await remove()).message, unconfirmedRemoval);
  assert.deepEqual(rec.notReady({ forQuit: true }), []);
  assert.deepEqual(requests, ['PATCH one']);
  save({ ...read(), shared_page: original.shared_page });
  assert.ok((await rec.pages.update(id, { immediate: true })).ok);
  assert.match((await rec.copyCallPage(id)).page.url, /\/one$/);
  assert.ok((await remove()).ok);
  assert.deepEqual(requests, ['PATCH one', 'DELETE one']);
});

for (const source of ['open', 'tray', 'share', 'review']) {
  test(`page receipt is checked before ${source} can return a link without an update`, async t => {
    const { ctx, rec, id, read, save, requests, row } = await removalFixture(t, 'live');
    save({ ...read(), shared_page: { id: 'another' } });
    if (source === 'open') rec.openReviewPage(id);
    if (source === 'tray') await row.tray();
    if (source === 'share') assert.equal((await rec.share({ meeting: id, what: 'page' })).status, 'conflict');
    if (source === 'review') assert.equal(rec.reviewReply(id, { model: {} }, {}).status, 'conflict');
    assert.deepEqual(ctx.opened, []);
    assert.deepEqual(row.copied, []);
    assert.ok(read().page_pending?.conflict);
    const hints = [...ctx.ui.flashes, ...row.hints].filter(h => h.text === conflictHint);
    assert.equal(hints.length, 1);
    assertRemovalHint({ hints }, conflictHint);
    assert.deepEqual(requests, []);
  });
}

test('a later pending PATCH keeps its own marker and verified link', async t => {
  const { rec, id, read, save, requests, reply } = await removalFixture(t, 'live');
  const earlier = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  const newer = { ...read(), page_pending: { patch_id: 'newer' } };
  save(newer);
  reply.resolve(Response.json({}));
  assert.equal((await earlier).status, 'invalid');
  assert.match((await rec.copyCallPage(id)).page.url, /\/one$/);
  assert.deepEqual(read(), newer);
  assert.deepEqual(requests, ['PATCH one']);
});

test('Take Down matrix, a conflict arriving during PATCH cannot change the accepted create', async t => {
  const { rec, id, read, save, requests, reply, remove } = await removalFixture(t, 'live');
  const original = read().page_creation;
  const patch = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  save({ ...read(), page_creation: { ...original, attempt: 'changed' } });
  reply.resolve(Response.json({}));
  assert.equal((await patch).status, 'conflict');
  const ack = store.readJson(rec.pages.acknowledgementFile(id));
  assert.equal(ack.method, 'PATCH');
  assert.deepEqual(ack.creation, original);
  assert.equal((await remove()).message, unconfirmedRemoval);
  assert.deepEqual(rec.notReady({ forQuit: true }), []);
  assert.deepEqual(requests, ['PATCH one']);
  save({ ...read(), page_creation: original });
  assert.ok((await rec.pages.update(id, { immediate: true })).ok);
  assert.ok((await remove()).ok);
  assert.deepEqual(requests, ['PATCH one', 'DELETE one']);
});

test('Take Down matrix, the meeting copy alone cannot replace a missing creation receipt', async t => {
  const { rec, id, requests, remove, reply } = await removalFixture(t, 'live');
  reply.resolve(Response.json({}));
  fs.unlinkSync(rec.pages.acknowledgementFile(id));
  assert.equal((await rec.pages.update(id, { immediate: true })).status, 'conflict');
  assert.equal((await remove()).message, unconfirmedRemoval);
  assert.deepEqual(rec.notReady({ forQuit: true }), []);
  assert.deepEqual(requests, []);
});

for (const proof of ['verified', 'unverified', 'page changed', 'owner changed']) {
  test(`Take Down matrix, legacy page, ${proof}`, async t => {
    const { rec, read, save, requests, remove } = await removalFixture(t, 'legacy');
    const gate = Promise.withResolvers();
    rec.pages.verifyLegacy = async () => {
      await gate.promise;
      if (proof === 'unverified') throw new Error('unverified');
      save({ ...read(), media_owner: 'A' });
      return read;
    };
    const removing = remove();
    if (proof === 'page changed') save({ ...read(), shared_page: { id: 'unrelated' } });
    if (proof === 'owner changed') save({ ...read(), page_owner: 'B' });
    gate.resolve();
    const removed = proof === 'verified';
    assert.equal((await removing).ok, removed);
    assert.deepEqual(requests, removed ? ['DELETE one'] : []);
    assert.equal(Boolean(read().page_removed), removed);
    if (!removed) assert.equal(read().shared_page.id, proof === 'page changed' ? 'unrelated' : 'one');
  });
}

for (const order of ['before 429', 'after durable 429']) {
  test(`Take Down matrix, restore ${order}, locked through exit`, async t => {
    const { ctx, rec, file, read, id, row, reply, requests, remove } = await removalFixture(t, 'restore');
    rec.pages.rateLimit = 30;
    const write = store.writeJson;
    let locked = true, failures = 0;
    t.mock.method(store, 'writeJson', (name, info, ...args) => {
      if (name === file && locked && (info.page_removed || info.page_pending?.status === 'rate_limited')) {
        failures++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(name, info, ...args);
    });
    const copy = row.tray();
    await until(() => requests.length === 1);
    const receipt = () => store.readJson(rec.pages.acknowledgementFile(id));
    let removing;
    if (order === 'before 429') removing = remove();
    reply.resolve(new Response(null, { status: 429 }));
    await until(() => failures);
    if (!removing) {
      assert.equal(receipt().status, 'rate_limited');
      removing = remove();
    }
    await rec.shutdown({ deadline: performance.now() + 160 });
    await Promise.all([removing, copy]);
    assert.ok(failures > 1);
    assert.equal(receipt().status, 'cancelled');
    assert.equal(receipt().method, 'POST');
    locked = false;
    const next = reopenPages(t, ctx);
    await tick(100);
    assert.equal(next.pages.state(id).status, 'removed');
    assert.deepEqual(requests, ['POST']);
    assert.ok(read().page_removed && !read().page_pending && !read().shared_page);
    assert.deepEqual(row.copied, []);
  });
}

// Real row and last-call handlers with isolated recorders and a synthetic clipboard.
test('Page Copy reserves a live create across queues until its receipt lands', async t => {
  const { ctx, id, row, requests, reply, read } = await removalFixture(t, 'replacement');
  const other = reopenPages(t, ctx);
  const old = await pageRow(other, id);
  other.pages.fetch = async (_, init) => {
    requests.push(init.method);
    return Response.json({ id: 'duplicate' });
  };
  const first = row.copy();
  await until(() => requests.length === 1);
  const marker = read().page_pending;
  assert.ok(marker.post_in_flight);
  const fresh = await pageRow(other, id);
  const stale = await old.copy();
  await fresh.tray();
  reply.resolve(Response.json({ id: 'accepted' }));
  assert.ok((await first).ok);
  assert.deepEqual(requests, ['POST']);
  assert.equal(stale.ok, false);
  assert.equal(fresh.recovery, false);
  assert.deepEqual([...old.copied, ...fresh.copied], []);
  assert.equal(read().shared_page.id, 'accepted');
  assert.match(row.copied[0], /\/accepted$/);
});

for (const change of ['hold', 'receipt', 'account', 'shutdown']) {
  test(`Page Copy refuses a changed ${change} before dispatch`, async t => {
    const { rec, ctx, id, row, read, save, requests, reply } = await removalFixture(t, 'replacement');
    const credential = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const teardown = Promise.withResolvers();
    t.after(() => teardown.resolve());
    rec.d.auth.credential = () => { entered.resolve(); return credential.promise; };
    if (change === 'hold') {
      save({ ...read(), page_creation: null, page_pending: { status: 'uncertain', post_id: 'later' } });
    }
    const before = read();
    const action = row.copy();
    let closing;
    if (change !== 'hold') {
      await entered.promise;
      if (change === 'receipt') {
        const file = rec.pages.acknowledgementFile(id);
        const ack = store.readJson(file);
        store.writeJson(file, { ...ack, ts: ack.ts + 1 });
      }
      if (change === 'account') ctx.account.owner = 'B';
      if (change === 'shutdown') {
        rec.dropLister = () => teardown.promise;
        closing = rec.shutdown();
        assert.ok(rec.quitting && !rec.pages.closed);
      }
    }
    credential.resolve('key-123');
    reply.resolve(Response.json({ id: 'unexpected' }));
    const result = await action;
    teardown.resolve();
    await closing;
    assert.deepEqual(requests, []);
    assert.equal(result.ok, false);
    assert.deepEqual(row.copied, []);
    assert.deepEqual(read(), before);
  });
}

for (const fault of ['absent', 'accepted', 'no step', 'other page', 'truncated', 'empty']) {
  test(`Page Copy checks legacy evidence: ${fault}`, async t => {
    const { rec, id, row, requests } = await removalFixture(t, 'legacy');
    const file = rec.pages.acknowledgementFile(id);
    const ack = { method: 'PATCH', status: 'accepted', attempt: 'old', ts: 1, page_id: 'one', step: 'ready:none:none', playback: 1 };
    if (fault === 'no step') delete ack.step;
    if (fault === 'other page') ack.page_id = 'another';
    if (fault !== 'absent') store.writeJson(file, fault === 'empty' ? {} : ack);
    if (fault === 'truncated') fs.writeFileSync(file, '{');
    await row.tray();
    assert.deepEqual(requests, []);
    if (fault === 'absent' || fault === 'accepted') assert.match(row.copied[0], /\/one$/);
    else assert.deepEqual(row.copied, []);
  });
}

for (const change of ['owner', 'creation', 'shutdown']) {
  test(`Page Copy checks ${change} between accepted recovery and clipboard`, async t => {
    const { rec, ctx, id, row, requests, reply, read, save } = await removalFixture(t, 'replacement');
    const copy = rec.copyCallPage.bind(rec);
    let accepted;
    rec.copyCallPage = async (...args) => {
      const result = await copy(...args);
      accepted = result.ok;
      if (change === 'owner') ctx.account.owner = 'B';
      if (change === 'shutdown') await rec.shutdown();
      if (change === 'creation') {
        const file = rec.pages.acknowledgementFile(id);
        const ack = store.readJson(file);
        const creation = { ...ack.creation, attempt: 'another' };
        store.writeJson(file, { ...ack, creation, attempt: creation.attempt });
        save({ ...read(), page_creation: creation });
      }
      return result;
    };
    reply.resolve(Response.json({ id: 'two' }));
    const result = await row.copy();
    assert.ok(accepted);
    assert.deepEqual(requests, ['POST']);
    assert.equal(read().shared_page.id, 'two');
    assert.deepEqual(row.copied, []);
    assert.equal(result.ok, false);
  });
}

test('Page Copy drains an already dispatched recovery through shutdown without copying', async t => {
  const { rec, id, row, requests, reply, read } = await removalFixture(t, 'replacement');
  const copy = row.copy();
  await until(() => requests.length);
  const closing = rec.shutdown();
  reply.resolve(Response.json({ id: 'accepted' }));
  await closing;
  assert.equal((await copy).ok, false);
  assert.deepEqual(requests, ['POST']);
  assert.equal(read().shared_page.id, 'accepted');
  assert.equal(store.readJson(rec.pages.acknowledgementFile(id)).page_id, 'accepted');
  assert.deepEqual(row.copied, []);
});

for (const timing of ['before commit', 'after enumeration']) {
  test(`Page Copy withholds a second missing-page reply staged ${timing}`, async t => {
    const { rec, id, row, read, save, file, requests, reply } = await removalFixture(t, 'live');
    const info = read();
    const target = info.page_creation.target;
    save({ ...info, page_pending: { missing: { target, launch: 'previous', confirmed: false } } });
    const patch = rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    const copy = rec.copyCallPage.bind(rec);
    let staged = false;
    rec.copyCallPage = async (...args) => {
      const result = await copy(...args);
      const write = store.writeJson;
      const ack = rec.pages.acknowledgementFile(id);
      const busy = t.mock.method(store, 'writeJson', (dest, ...rest) => {
        if (dest === ack || dest === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return write(dest, ...rest);
      });
      reply.resolve(new Response(null, { status: 404 }));
      await until(() => pageStages(file).length);
      staged = result.ok && pageStages(file)[0].ack.missing.confirmed;
      busy.mock.restore();
      return result;
    };
    let injected = false;
    if (timing === 'after enumeration') {
      const list = fs.readdirSync;
      const dir = path.dirname(file);
      t.mock.method(fs, 'readdirSync', (name, ...args) => {
        const names = list(name, ...args);
        if (!injected && staged && name === dir && names.includes('.page-ack.lock') &&
            names.some(entry => entry.startsWith('.page-stage-'))) {
          // Model a writer from an older build publishing after the first listing.
          injected = true;
          return names.filter(entry => !entry.startsWith('.page-reply-'));
        }
        return names;
      });
    }
    await row.tray();
    await patch;
    assert.equal(injected, timing === 'after enumeration');
    assert.ok(staged);
    assert.deepEqual(requests, ['PATCH one']);
    assert.deepEqual(row.copied, []);
  });
}

test('Page Copy excludes a concurrent stage writer but never blocks write-ahead behind the receipt lock', async t => {
  const { rec, id, read, file, requests, reply } = await removalFixture(t, 'live');
  const patch = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  const identity = createHash('sha256').update(JSON.stringify([id, 'A', 'one', read().page_creation.attempt])).digest('hex');
  const dir = path.dirname(file);
  const stage = path.join(dir, '.page-stage-' + identity + '.lock');
  const receipt = path.join(dir, '.page-ack.lock');
  const mkdir = fs.mkdirSync;
  let publishing = false;
  t.mock.method(fs, 'mkdirSync', (name, ...args) => {
    if (name === stage) publishing = true;
    return mkdir(name, ...args);
  });
  const result = await rec.copyCallPage(id);
  let protectedWrite = false;
  assert.ok(rec.pages.commitCopy(id, result, () => {
    protectedWrite = fs.existsSync(receipt) && fs.existsSync(stage);
  }));
  assert.ok(protectedWrite);
  publishing = false;
  mkdir(receipt);
  mkdir(stage);
  reply.resolve(new Response(null, { status: 429 }));
  await until(() => publishing);
  assert.deepEqual(pageStages(file), []);
  fs.rmdirSync(stage);
  await until(() => pageStages(file).length);
  assert.equal(pageStages(file)[0].ack.status, 'rate_limited');
  fs.rmdirSync(receipt);
  await patch;
  assert.deepEqual(requests, ['PATCH one']);
});

test('Page Copy pins the last-call menu to the offered recovery', async t => {
  const { rec, id, row, read, save, requests, reply } = await removalFixture(t, 'replacement');
  const menu = () => require('../lib/menus').recentCallsMenuItems({ recentCalls: rec.recentCalls() })
    .find(item => item.action === 'copy-page');
  const old = menu();
  assert.equal(old.id, id);
  assert.ok(old.pageOffer);
  save({ ...read(), page_creation: null, page_pending: { status: 'uncertain', post_id: 'later' } });
  reply.resolve(Response.json({ id: 'accepted' }));
  await row.tray(old.pageOffer);
  assert.deepEqual(requests, []);
  assert.deepEqual(row.copied, []);
  const fresh = menu();
  assert.ok(fresh.pageOffer && fresh.pageOffer !== old.pageOffer);
  await row.tray(fresh.pageOffer);
  assert.deepEqual(requests, ['POST']);
  assert.match(row.copied[0], /\/accepted$/);
});

test('Page Copy refuses the link while another queue is taking it down', async t => {
  const { rec, ctx, id, row, reply } = await removalFixture(t, 'live');
  const other = reopenPages(t, ctx);
  const entered = Promise.withResolvers();
  other.pages.fetch = async (url, init) => {
    entered.resolve(init.method);
    return reply.promise;
  };
  const removing = other.pages.remove(id);
  assert.equal(await entered.promise, 'DELETE');
  await row.tray(rec.pages.copyOffer(id));
  assert.deepEqual(row.copied, []);
  reply.resolve(Response.json({}));
  assert.ok((await removing).ok);
});

test('Page Copy offers an abandoned POST without acquiring its lease while building Calls', async t => {
  const { rec, id, file, read, save, requests, reply } = await removalFixture(t, 'none');
  save({ ...read(), page_pending: { post_id: 'abandoned', post_in_flight: true } });
  const lock = path.join(path.dirname(file), '.page-post.lock');
  const token = path.join(lock, '12345-dead');
  fs.mkdirSync(token, { recursive: true });
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === 12345 && signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return kill(pid, signal);
  });
  const row = await pageRow(rec, id);
  assert.ok(fs.existsSync(token));
  assert.ok(row.recovery);
  reply.resolve(Response.json({ id: 'accepted' }));
  assert.ok((await row.copy()).ok);
  assert.deepEqual(requests, ['POST']);
  assert.equal(fs.existsSync(lock), false);
});

for (const change of ['receipt', 'hold']) {
  test(`Page Copy rechecks the ${change} inside the dispatch locks`, async t => {
    const { rec, id, file, read, save, row, requests, reply } = await removalFixture(t, 'replacement');
    const dir = path.dirname(file);
    const mkdir = fs.mkdirSync;
    let changed = false;
    t.mock.method(fs, 'mkdirSync', (name, ...args) => {
      const result = mkdir(name, ...args);
      if (!changed && path.dirname(name) === dir && path.basename(name).startsWith('.page-stage-')) {
        assert.ok(fs.existsSync(path.join(dir, '.page-post.lock')));
        assert.ok(fs.existsSync(path.join(dir, '.page-ack.lock')));
        changed = true;
        if (change === 'hold') save({ ...read(), page_pending: { status: 'uncertain', post_id: 'newer' } });
        else {
          const receipt = rec.pages.acknowledgementFile(id);
          const ack = store.readJson(receipt);
          store.writeJson(receipt, { ...ack, ts: ack.ts + 1 });
        }
      }
      return result;
    });
    reply.resolve(Response.json({ id: 'unexpected' }));
    const result = await row.copy();
    assert.ok(changed);
    assert.equal(result.ok, false);
    assert.deepEqual(requests, []);
    assert.deepEqual(row.copied, []);
    assert.equal(read().shared_page.id, 'one');
  });
}

for (const method of ['POST', 'PATCH', 'DELETE']) {
  test(`Page Copy keeps a ${method} reply when the receipt lock stays busy through Quit`, async t => {
    const { ctx, rec, file, id, requests, remove, reply } = await removalFixture(t, method === 'POST' ? 'initial' : 'live');
    rec.pages.fetch = async (_, init) => { requests.push(init.method); return reply.promise; };
    const action = method === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    const lock = path.join(path.dirname(file), '.page-ack.lock');
    fs.mkdirSync(lock);
    reply.resolve(method === 'PATCH' ? new Response(null, { status: 429 }) : Response.json({ id: 'accepted' }));
    await until(() => pageStages(file).length);
    await rec.shutdown({ deadline: performance.now() + 100 });
    await action;
    const [stage] = pageStages(file);
    assert.equal(stage.ack.method, method);
    fs.rmdirSync(lock);
    const next = reopenPages(t, ctx);
    const info = next.pages.readForResume(id);
    assert.deepEqual(store.readJson(next.pages.acknowledgementFile(id)), stage.ack);
    if (method === 'DELETE') assert.ok(info.page_removed);
    if (method === 'POST') assert.equal(info.shared_page.id, 'accepted');
    if (method === 'PATCH') assert.equal(info.page_pending.retryAt, stage.ack.retryAt);
    assert.deepEqual(requests, [method]);
  });
}

// Every read of the call's record is refused, by whatever path, from the moment the reply arrives until Call.md has closed.
for (const method of ['POST', 'PATCH', 'DELETE']) {
  test(`a ${method} reply that arrives while the call's record is held through Quit is kept, and the next launch has one right page`, async t => {
    const { ctx, rec, file, id, requests, remove, reply } = await removalFixture(t, method === 'POST' ? 'initial' : 'live');
    rec.pages.fetch = async (_, init) => { requests.push(init.method); return reply.promise; };
    const action = method === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    let held = true, refused = 0;
    for (const name of ['readFileSync', 'openSync']) {
      const real = fs[name];
      t.mock.method(fs, name, (at, ...args) => {
        if (held && typeof at === 'string' && path.basename(at) === 'info.json' && path.basename(path.dirname(at)) === id) {
          refused++;
          throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
        }
        return real(at, ...args);
      });
    }
    reply.resolve(method === 'POST' ? Response.json({ id: 'accepted' }) : Response.json({}));
    await until(() => pageStages(file).length, 2000, 'the reply is on disk while the record is held');
    await rec.shutdown({ deadline: performance.now() + 130 });
    await action;
    assert.ok(refused > 1);
    held = false;
    const [stage, ...more] = pageStages(file);
    assert.equal(stage.ack.method, method);
    assert.deepEqual(more, []);
    if (method === 'POST') assert.equal(eventsIn(path.dirname(file)).filter(e => e.t === 'page_created').length, 1, 'for older versions too');
    const next = reopenPages(t, ctx);
    const { url, status } = next.pages.state(id);
    if (method === 'DELETE') assert.deepEqual([url, status], [undefined, 'removed']);
    else assert.match(url, method === 'POST' ? /\/accepted$/ : /\/one$/);
    await tick(50);
    assert.deepEqual(requests, [method], 'never sent twice');
    assert.deepEqual(pageStages(file), []);
  });
}

test('Page Copy guards preserve automatic creation after a busy final meeting read', async t => {
  const { rec, id, file, read, reply, requests } = await removalFixture(t, 'initial');
  const lock = path.join(path.dirname(file), '.page-ack.lock');
  const failures = failMeetingRead(t, path.dirname(file), () => fs.existsSync(lock), 'EBUSY');
  rec.pages.delay = 5;
  reply.resolve(Response.json({ id: 'accepted' }));
  await rec.pages.update(id, { immediate: true });
  await until(() => !rec.pages.hasWork(id));
  assert.equal(failures(), 1);
  assert.deepEqual(requests, ['POST']);
  assert.equal(read().shared_page.id, 'accepted');
});

test('Page Copy ignores a late second 404 superseded by another queue’s successful PATCH', async t => {
  const { ctx, rec, id, read, save, file, requests, reply } = await removalFixture(t, 'live');
  const info = read();
  save({ ...info, page_pending: { missing: { target: info.page_creation.target, launch: 'previous', confirmed: false } } });
  const older = rec.pages.update(id, { immediate: true });
  await until(() => requests.length);
  const other = setup({ dataDir: ctx.dataDir }).rec;
  t.after(() => other.shutdown());
  other.d.auth.pageOwner = () => 'A';
  other.pages.fetch = async (_, init) => { requests.push(init.method); return Response.json({}); };
  assert.ok((await other.pages.update(id, { immediate: true })).ok);
  const current = store.readJson(other.pages.acknowledgementFile(id));
  reply.resolve(new Response(null, { status: 404 }));
  await older;
  await other.shutdown();
  const [stage] = pageStages(file);
  assert.equal(stage.ack.missing.confirmed, true);
  assert.notEqual(stage.ack.attempt, current.attempt);
  const next = reopenPages(t, ctx);
  const fresh = await pageRow(next, id);
  await fresh.tray();
  assert.deepEqual(requests, ['PATCH one', 'PATCH']);
  assert.deepEqual(fresh.copied, [next.pages.state(id).url]);
  assert.match(fresh.copied[0], /\/one$/);
  assert.deepEqual(store.readJson(next.pages.acknowledgementFile(id)), current);
  assert.deepEqual(pageStages(file), [stage]);

  // An unreadable request identity cannot prove that this reply was superseded.
  const dir = path.dirname(file);
  const staged = fs.readdirSync(dir).find(name => name.startsWith('.page-reply-'));
  store.writeJson(path.join(dir, staged), { ...stage, binding: 'truncated' });
  await fresh.tray();
  assert.equal(fresh.copied.length, 1);
});

for (const change of ['clipboard account', 'POST account', 'POST credential']) {
  test(`Page Copy refuses a changed ${change} during the final evidence read`, async t => {
    const posting = change.startsWith('POST');
    const { rec, ctx, id, row, requests, reply, read } = await removalFixture(t, posting ? 'replacement' : 'live');
    const before = read();
    const dir = rec.pages.dir(id);
    const stat = fs.lstatSync;
    let switched = false;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (!switched && file === dir && fs.existsSync(path.join(dir, '.page-ack.lock'))) {
        switched = true;
        if (change === 'POST credential') rec.d.auth.pageOwner = key => key === undefined ? 'A' : null;
        else ctx.account.owner = 'B';
      }
      return stat(file, ...args);
    });
    reply.resolve(Response.json({ id: 'unexpected' }));
    if (posting) await row.copy();
    else await row.tray();
    assert.ok(switched);
    assert.deepEqual(requests, []);
    assert.deepEqual(row.copied, []);
    assert.deepEqual(read(), before);
  });
}

for (const method of ['POST', 'PATCH', 'DELETE']) {
  test(`Page Copy keeps the exact ${method} reply when the stage lock is busy through Quit`, async t => {
    const { ctx, rec, file, id, requests, remove, reply } = await removalFixture(t, method === 'POST' ? 'initial' : 'live');
    rec.pages.fetch = async (_, init) => { requests.push(init.method); return reply.promise; };
    const action = method === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true });
    await until(() => requests.length);
    const mkdir = fs.mkdirSync;
    const write = store.writeJson;
    const lock = path.join(path.dirname(file), '.page-ack.lock');
    let failures = 0, staged;
    const busy = t.mock.method(fs, 'mkdirSync', (name, ...args) => {
      if (path.basename(name).startsWith('.page-stage-')) {
        failures++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return mkdir(name, ...args);
    });
    t.mock.method(store, 'writeJson', (dest, value, ...args) => {
      if (path.basename(dest).startsWith('.page-reply-')) {
        staged = { ack: value.ack, protected: fs.existsSync(lock) };
      }
      return write(dest, value, ...args);
    });
    reply.resolve(method === 'PATCH' ? new Response(null, { status: 429 }) : Response.json({ id: 'accepted' }));
    await until(() => failures);
    await rec.shutdown({ deadline: performance.now() + 120 });
    await action;
    busy.mock.restore();
    const next = reopenPages(t, ctx);
    const info = next.pages.readForResume(id);
    const saved = store.readJson(next.pages.acknowledgementFile(id));
    assert.equal(saved.method, method);
    assert.ok(staged?.protected);
    assert.deepEqual(saved, JSON.parse(JSON.stringify(staged.ack)));
    if (method === 'DELETE') {
      assert.ok(info.page_removed);
      assert.equal(next.pages.state(id).url, undefined);
    } else if (method === 'POST') assert.equal(info.shared_page.id, 'accepted');
    else {
      assert.equal(saved.status, 'rate_limited');
      assert.equal(info.page_pending.retryAt, saved.retryAt);
    }
    assert.deepEqual(requests, [method]);
  });
}

for (const method of ['PATCH', 'DELETE']) {
  test(`Page Copy checks the exact credential at ${method} dispatch`, async t => {
    const { rec, id, read, requests, reply, remove } = await removalFixture(t, 'live');
    const dir = rec.pages.dir(id);
    const original = rec.d.auth.pageOwner;
    let rotated = false;
    rec.d.auth.pageOwner = key => {
      if (key === undefined) return original();
      const ready = method === 'PATCH' ? read().page_pending?.patch_id :
        fs.readdirSync(dir).some(name => name.startsWith('.page-delete-'));
      if (ready) rotated = true;
      return rotated ? null : original(key);
    };
    reply.resolve(Response.json({}));
    const result = await (method === 'DELETE' ? remove() : rec.pages.update(id, { immediate: true }));
    assert.ok(rotated);
    assert.equal(result.ok, false);
    assert.deepEqual(requests, []);
    assert.equal(read().shared_page.id, 'one');
  });
}

for (const route of ['Calls', 'Recent', 'live']) {
  const recovery = route !== 'live';
  const phases = ['menu', 'commit', 'owner removed', 'link refreshed'];
  if (recovery) phases.push('credential', 'after dispatch');
  for (const phase of phases) {
    test(`Page Copy pins the recording and owner from ${route} through ${phase}`, async t => {
      const { rec, id, read, save, requests, reply } = await removalFixture(t, recovery ? 'replacement' : 'live');
      const video = (name, revision = 1) => save({ ...read(), export: {
        status: 'ready', source: 'file', video_id: name, stream_url: `https://example.invalid/${name}.m3u8?v=${revision}`,
      } });
      video('first');
      const row = await pageRow(rec, id);
      const last = require('../lib/menus').recentCallsMenuItems({ recentCalls: rec.recentCalls() })
        .find(item => item.action === 'copy-page');
      const copy = rec.copyCallPage.bind(rec);
      rec.copyCallPage = async (...args) => {
        const result = await copy(...args);
        if (phase === 'commit') video('second');
        if (phase === 'owner removed') {
          const info = read();
          delete info.media_owner;
          save(info);
        }
        return result;
      };
      const entered = Promise.withResolvers();
      const credential = Promise.withResolvers();
      if (phase === 'credential') rec.d.auth.credential = () => { entered.resolve(); return credential.promise; };
      if (phase === 'menu') video('second');
      if (phase === 'link refreshed') video('first', 2);
      const action = route === 'Calls' ? row.copy() : row.tray(last.pageOffer);
      if (phase === 'credential') {
        await entered.promise;
        video('second');
        credential.resolve('key-123');
      }
      if (phase === 'after dispatch') {
        await until(() => requests.length);
        video('second');
      }
      reply.resolve(Response.json({ id: 'accepted' }));
      await action;
      const sent = recovery && !['menu', 'credential'].includes(phase);
      assert.deepEqual(requests, sent ? ['POST'] : []);
      assert.equal(row.copied.length, phase === 'link refreshed' ? 1 : 0);
      if (sent) {
        assert.equal(store.readJson(rec.pages.acknowledgementFile(id)).page_id, 'accepted');
        if (phase === 'after dispatch') assert.equal(read().export.video_id, 'second');
      }
    });
  }
}

for (const where of ['receipt', 'staged', 'archived']) {
  for (const complete of [true, false]) {
    test(`Page Copy refuses a stale link with a ${complete ? 'complete' : 'partial'} ${where} deletion`, async t => {
      const { rec, id, row, remove, read, save, reply, requests } = await removalFixture(t, 'live');
      const dir = rec.pages.dir(id);
      const before = read();
      const offered = rec.pages.copyOffer(id);
      const receipt = rec.pages.acknowledgementFile(id);
      const previous = store.readJson(receipt);
      assert.ok((await remove()).ok);
      const tombstone = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('.page-removed-')));
      const record = store.readJson(tombstone);
      assert.equal(record.ack.creationAttempt, before.page_creation.attempt);
      if (!complete) delete record.ack.creationAttempt;
      save(before);
      fs.unlinkSync(tombstone);
      if (where === 'receipt') store.writeJson(receipt, record.ack);
      else {
        store.writeJson(receipt, previous);
        const stage = path.join(dir, `.page-reply-${record.identity}-test.json`);
        store.writeJson(where === 'staged' ? stage : tombstone, record);
      }
      reply.resolve(Response.json({ id: 'unexpected' }));
      assert.equal(rec.pages.copyOffer(id), null);
      await row.tray(offered);
      await row.tray();
      assert.deepEqual(row.copied, []);
      assert.deepEqual(requests, ['DELETE one']);
    });
  }
}

for (const place of ['primary', 'staged', 'archived']) {
  for (const damage of ['timestamp', 'binding', 'creation', 'truncated']) {
    test(`Page Copy and Review preserve the meeting on a damaged ${place} DELETE (${damage})`, async t => {
      const { rec, id, file, read, save, requests, remove, row } = await removalFixture(t, 'live');
      const dir = path.dirname(file);
      const receipt = rec.pages.acknowledgementFile(id);
      const original = read();
      const prior = store.readJson(receipt);
      assert.ok((await remove()).ok);
      const archived = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('.page-removed-')));
      const record = store.readJson(archived);
      fs.unlinkSync(archived);
      save(original);
      store.writeJson(receipt, prior);
      if (damage === 'timestamp') delete record.ack.ts;
      if (damage === 'binding') delete record.ack.binding;
      if (damage === 'creation') delete record.ack.creationAttempt;
      const dest = place === 'primary' ? receipt : place === 'archived' ? archived :
        path.join(dir, `.page-reply-${record.identity}-probe.json`);
      if (damage === 'truncated') fs.writeFileSync(dest, '{');
      else store.writeJson(dest, place === 'primary' ? record.ack : record);
      const before = fs.readFileSync(file, 'utf8');
      const saved = fs.readFileSync(receipt, 'utf8');
      const offline = require('../lib/pages').pageBinding(dir, id, read());
      assert.equal(offline.url, undefined);
      assert.equal(offline.removed, undefined);
      await row.tray(null);
      assert.deepEqual(row.copied, []);
      assert.equal(rec.pages.state(id).url, undefined);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(fs.readFileSync(receipt, 'utf8'), saved);
      assert.equal((await rec.pages.update(id, { immediate: true })).ok, false);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.deepEqual(requests, ['DELETE one']);
    });
  }
}

test('Page Copy renders and records a refreshed link from the same guarded snapshot', async t => {
  const { rec, id, read, save, file, requests } = await removalFixture(t, 'replacement');
  const old = 'https://example.invalid/old.m3u8';
  const fresh = 'https://example.invalid/fresh.m3u8';
  save({ ...read(), export: { status: 'ready', source: 'file', video_id: 'same', stream_url: old } });
  const row = await pageRow(rec, id);
  const mkdir = fs.mkdirSync;
  let swapped = false;
  t.mock.method(fs, 'mkdirSync', (name, ...args) => {
    const result = mkdir(name, ...args);
    if (!swapped && path.dirname(name) === path.dirname(file) && path.basename(name).startsWith('.page-stage-')) {
      swapped = true;
      save({ ...read(), title: 'Updated title', export: { ...read().export, stream_url: fresh } });
    }
    return result;
  });
  let posted, marker;
  rec.pages.fetch = async (_, init) => {
    requests.push(init.method);
    posted = JSON.parse(init.body);
    marker = read();
    return Response.json({ id: 'replacement' });
  };
  assert.ok((await row.copy()).ok);
  assert.ok(swapped);
  assert.deepEqual(requests, ['POST']);
  assert.equal(marker.page_pending.post_in_flight, true);
  assert.equal(marker.export.stream_url, fresh);
  assert.equal(read().export.stream_url, fresh);
  assert.equal(posted.name, 'Updated title');
  assert.ok(posted.content.includes(fresh));
  assert.ok(!posted.content.includes(old));
  assert.equal(row.copied.length, 1);
});

for (const change of ['output', 'start', 'duration', 'length', 'signature']) {
  test(`Page Copy checks the rendered mix at clipboard commit when its ${change} changes`, async t => {
    const { rec, id, read, save, requests } = await removalFixture(t, 'live');
    const track = { rtstream_id: 'mic', asset_id: 'asset', side: 'me', state: 'ready', duration: 32, start_ms: 1000 };
    const exp = { status: 'ready', source: 'mix', tracks: [track], stream_url: 'https://example.invalid/mix.m3u8?sig=old', length_sec: 34 };
    save({ ...read(), export: exp });
    const result = await rec.copyCallPage(id, rec.pages.copyOffer(id));
    assert.ok(result.ok);
    if (change === 'output') exp.stream_url = 'https://example.invalid/other.m3u8?sig=new';
    if (change === 'signature') exp.stream_url = 'https://example.invalid/mix.m3u8?sig=new';
    if (change === 'start') track.start_ms += 4000;
    if (change === 'duration') track.duration++;
    if (change === 'length') exp.length_sec++;
    save({ ...read(), export: exp });
    const copied = [];
    rec.pages.commitCopy(id, result, url => copied.push(url));
    assert.equal(copied.length, change === 'signature' ? 1 : 0);
    assert.deepEqual(requests, []);
  });
}

test('Page Copy distinguishes two identical renders and accepts a refreshed link for the same render', async t => {
  const { rec, id, read, save, row, requests } = await removalFixture(t, 'live');
  const render = () => rec.mixRecord({ tracks: [{ asset_id: 'asset', start_ms: 0, duration: 30 }] },
    { streamUrl: 'https://example.invalid/render.m3u8' }, 30);
  const first = render();
  const second = render();
  assert.ok(first.render_id && second.render_id);
  assert.notEqual(first.render_id, second.render_id);
  save({ ...read(), export: first });
  const offer = rec.pages.copyOffer(id);
  save({ ...read(), export: second });
  await row.tray(offer);
  assert.deepEqual(row.copied, []);
  const fresh = rec.pages.copyOffer(id);
  save({ ...read(), export: { ...second, stream_url: 'https://example.invalid/refreshed.m3u8' } });
  await row.tray(fresh);
  assert.equal(row.copied.length, 1);
  assert.deepEqual(requests, []);
});

for (const evidence of ['receipt', 'stage']) {
  for (const code of ['ENOSPC', 'EBUSY']) {
    test(`Page Copy in Recent Calls reconciles a DELETE from the ${evidence} after ${code} before offering restore`, async t => {
      const { ctx, rec, id, read, file, row, reply, requests } = await removalFixture(t, 'live');
      const offer = () => require('../lib/menus').recentCallsMenuItems({ recentCalls: rec.recentCalls() })
        .find(item => item.action === 'copy-page').pageOffer;
      const old = offer();
      assert.ok(old);
      const other = setup({ dataDir: ctx.dataDir }).rec;
      other.d.auth.pageOwner = () => ctx.account.owner;
      other.pages.fetch = rec.pages.fetch;
      const receipt = rec.pages.acknowledgementFile(id);
      const write = store.writeJson;
      let blocked = false;
      const fault = t.mock.method(store, 'writeJson', (dest, ...args) => {
        if (dest === file || (evidence === 'stage' && dest === receipt)) {
          blocked = true;
          throw Object.assign(new Error(code), { code });
        }
        return write(dest, ...args);
      });
      const action = other.unsharePage({ meeting: id }).catch(error => assert.equal(error.code, code));
      await until(() => blocked);
      await other.shutdown({ deadline: performance.now() + 90 });
      await action;
      fault.mock.restore();
      assert.equal(read().shared_page.id, 'one');
      assert.equal(evidence === 'receipt' ? store.readJson(receipt).method : pageStages(file)[0].ack.method, 'DELETE');
      reply.resolve(Response.json({ id: 'restored' }));
      await row.tray(old);
      const discovery = offer();
      assert.equal(discovery, null);
      await row.tray(discovery);
      assert.ok(read().page_removed);
      assert.deepEqual(requests, ['DELETE one']);
      assert.deepEqual(row.copied, []);
      const fresh = offer();
      assert.ok(fresh);
      await row.tray(fresh);
      assert.deepEqual(requests, ['DELETE one', 'POST']);
      assert.equal(row.copied.length, 1);
      assert.match(row.copied[0], /\/artifact\/restored$/);
    });
  }
}

for (const change of ['restore', 'receipt', 'title']) {
  test(`Page Copy rechecks a discovered deletion under the creation guards after a newer ${change}`, async t => {
    const { rec, id, file, read, save, row, remove, requests } = await removalFixture(t, 'live');
    const before = read();
    assert.ok((await remove()).ok);
    const dir = path.dirname(file);
    const receipt = rec.pages.acknowledgementFile(id);
    const deletion = store.readJson(receipt);
    const restored = { ...read(), page_pending: { post_in_flight: true, post_id: 'next' } };
    delete restored.page_removed;
    fs.unlinkSync(path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('.page-removed-'))));
    save(before);
    const readFile = fs.readFileSync;
    let advanced = false;
    t.mock.method(fs, 'readFileSync', (name, ...args) => {
      const bytes = readFile(name, ...args);
      if (name === receipt && !advanced) {
        advanced = true;
        if (change === 'restore') save(restored);
        if (change === 'receipt') store.writeJson(receipt, { ...deletion, ts: deletion.ts + 1 });
        if (change === 'title') save({ ...before, title: 'New title' });
      }
      return bytes;
    });
    const write = store.writeJson;
    let locks;
    t.mock.method(store, 'writeJson', (dest, info, ...args) => {
      if (dest === file && info.page_removed) locks = fs.readdirSync(dir);
      return write(dest, info, ...args);
    });
    await row.tray(null);
    assert.ok(advanced);
    if (change === 'title') {
      assert.equal(read().title, 'New title');
      assert.ok(read().page_removed);
      for (const name of ['.page-ack.lock', '.page-delete-', '.page-stage-']) {
        assert.ok(locks.some(entry => entry.startsWith(name)));
      }
    } else {
      assert.equal(locks, undefined);
      assert.deepEqual(read(), change === 'restore' ? restored : before);
    }
    assert.equal(store.readJson(receipt).ts, deletion.ts + (change === 'receipt' ? 1 : 0));
    assert.deepEqual(requests, ['DELETE one']);
    assert.deepEqual(row.copied, []);
  });
}

for (const [fault, damage] of [['truncated receipt', '{'], ['null receipt', 'null'], ['empty receipt', '{}'], ['truncated stage', '{']]) {
  test(`Page Copy preserves a legacy meeting on a ${fault} at staged DELETE commit`, async t => {
    const { rec, id, file, read, save, row, remove, requests } = await removalFixture(t, 'legacy');
    save({ ...read(), media_owner: 'A' });
    const before = read();
    assert.ok((await remove()).ok);
    const dir = path.dirname(file);
    const receipt = rec.pages.acknowledgementFile(id);
    const archived = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('.page-removed-')));
    const saved = store.readJson(archived);
    assert.equal(saved.version, null);
    const stage = path.join(dir, `.page-reply-${saved.identity}-review.json`);
    fs.renameSync(archived, stage);
    fs.unlinkSync(receipt);
    const corrupt = fault === 'truncated stage' ? stage : receipt;
    save(before);
    const mkdir = fs.mkdirSync;
    let damaged = false;
    t.mock.method(fs, 'mkdirSync', (dest, ...args) => {
      const result = mkdir(dest, ...args);
      if (dest === path.join(dir, '.page-ack.lock') && !damaged) {
        damaged = true;
        fs.writeFileSync(corrupt, damage);
      }
      return result;
    });
    await row.tray(null);
    assert.ok(damaged);
    assert.deepEqual(read(), before);
    assert.equal(fs.readFileSync(corrupt, 'utf8'), damage);
    if (corrupt === stage) assert.ok(!fs.existsSync(receipt));
    else assert.deepEqual(store.readJson(stage), saved);
    assert.deepEqual(requests, ['DELETE one']);
    assert.deepEqual(row.copied, []);
  });
}

test('transient labelVideo and transcript-rename failures retry automatically without re-indexing, while 400 stays non-retryable, and relaunch finishes incomplete labels', async (t) => {
  const ctx = setup({ timing: { labelRetryMs: [15, 30, 60] } });
  t.after(() => ctx.rec.shutdown());
  const { m, c } = await recordAndStop(ctx, '');

  // Inject enough transcript words for nameMeeting to rename to "Roadmap Review".
  const startedAt = Date.parse(infoOf(m.dir).started_at);
  for (const entry of [
    { t: 'transcript', src: 'me', ts: startedAt + 1000, text: 'Let us walk through all ten quarterly roadmap deliverables for engineering product design and security today cleanly.' },
    { t: 'transcript', src: 'them', ts: startedAt + 3000, text: 'Sure the primary milestones are capture stability export reliability calendar sync and video naming across platforms.' },
    { t: 'transcript', src: 'me', ts: startedAt + 5000, text: 'Great let us review each owner and confirm target dates for the twenty first release branch freeze window.' },
    { t: 'transcript', src: 'them', ts: startedAt + 7000, text: 'Sounds good everything is aligned for the roadmap review session and follow up action items today.' },
  ]) {
    store.appendJsonLine(path.join(m.dir, 'events.jsonl'), entry);
  }
  ctx.state.generateReply = { title: 'Roadmap Review' };

  // First labelVideo hits a transient 503 during video.update, then succeeds on scheduled retry cleanly.
  let failOnce = true;
  const v503 = Object.assign(new Error('Service Unavailable'), { response: { status: 503 } });
  const realUpdate = ctx.state.video.update;
  ctx.state.video.update = async (o) => {
    if (failOnce) {
      failOnce = false;
      throw v503;
    }
    return realUpdate(o);
  };

  c.fileReady();
  await until(() => taken(c).length === 1);
  c.delivered({ videoId: 'm-file-retry' });
  const { videoName } = require('../lib/recorder');
  await until(() => infoOf(m.dir).label?.named === true && infoOf(m.dir).label.name === videoName(infoOf(m.dir)), 2000, 'retried initial label');
  assert.deepEqual(ctx.state.indexed, ['auto'], 'spoken words indexed once');

  // Post-transcript rename fails with 503 once, then retries without re-indexing to "Roadmap Review · ...".
  let failTranscriptRename = true;
  ctx.state.video.update = async (o) => {
    if (failTranscriptRename) {
      failTranscriptRename = false;
      throw v503;
    }
    return realUpdate(o);
  };
  await ctx.rec.nameMeeting(m.id);
  await until(() => infoOf(m.dir).title === 'Roadmap Review', 1000, 'local title updated');
  await until(() => /Roadmap Review/.test(infoOf(m.dir).label?.name || ''), 2000, 'transcript video rename retried');
  assert.deepEqual(ctx.state.indexed, ['auto'], 'never re-indexed on rename retry');

  // A 400 rejection does NOT schedule a retry.
  const infoPath = path.join(m.dir, 'info.json');
  const before = infoOf(m.dir);
  store.writeJson(infoPath, { ...before, label: { video_id: 'm-400', named: true, indexed: true, name: 'Stale Name' } });
  let attempts400 = 0;
  ctx.state.video.update = async () => {
    attempts400 += 1;
    throw Object.assign(new Error('Bad request'), { response: { status: 400 } });
  };
  await ctx.rec.labelVideo(m.id, 'm-400');
  await tick(100);
  assert.equal(attempts400, 1, '400 client error is not retried');

  // Relaunch recovery picks up an incomplete label without re-indexing.
  ctx.state.video.update = realUpdate;
  store.writeJson(infoPath, { ...before, label: { video_id: 'm-file-retry', named: false, indexed: true } });
  ctx.rec.resumeMeeting(m.id, 0, infoOf(m.dir));
  await until(() => infoOf(m.dir).label?.named === true && /Roadmap Review/.test(infoOf(m.dir).label.name), 2000, 'relaunch completed rename');
  assert.deepEqual(ctx.state.indexed, ['auto']);
});

test('a saved uploaded flag is restored onto the live job on relaunch before an uploading listing or late progress publishes', async () => {
  const appData = require('../lib/app-data');
  const first = setup();
  const { m, c } = await recordAndStop(first);
  c.fileReady({ durationSeconds: 600 });
  await until(() => taken(c).length === 1);
  // Save uploaded:true as happens when VideoDB already received the file before quit.
  const infoPath = path.join(m.dir, 'info.json');
  const beforeQuit = infoOf(m.dir);
  store.writeJson(infoPath, { ...beforeQuit, export: { ...beforeQuit.export, delivery: { ...(beforeQuit.export.delivery || {}), state: 'sending', percent: 92, uploaded: true } } });
  await first.rec.shutdown();

  // Relaunch with the capture listing still reporting 'uploading', followed by a 92% progress event.
  FakeCaptureClient.files[0].stage = 'uploading';
  const again = setup({ dataDir: first.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  assert.equal(again.rec.delivery.job('cap-1')?.uploaded, true, 'saved uploaded flag restored before any listing');
  await until(() => FakeCaptureClient.instances.length === 2 && taken(client()).length === 1, 2000, 'the sender and its token');
  const sender = client();
  sender.binaryManager.emit('processing-progress', { sessionId: 'cap-1', recordingId: FakeCaptureClient.files[0].recordingId, percent: 92, etaSeconds: 25 });
  await tick(40);
  const snap = again.rec.snapshot();
  assert.equal(snap.sending.percent, null, 'menu hides 92% once uploaded');
  assert.equal(snap.sending.uploaded, true);
  assert.equal(snap.sending.endsAt, undefined, 'menu hides time left once uploaded');
  assert.doesNotMatch(sendingLine(snap), /92%/);
  const row = (await appData.listCalls(again.dataDir)).find((r) => r.id === m.id);
  assert.equal(row.percent, null, 'Calls list row hides 92% once uploaded');
  const review = R.buildReview({ info: infoOf(m.dir) });
  assert.equal(review.recording.delivery.percent, null, 'call page player hides 92% once uploaded');
  assert.equal(again.rec.delivery.job('cap-1').uploaded, true);
  await again.rec.shutdown();
});

test('progress from 42 to 44 updates menu, list row and call page together', async () => {
  const appData = require('../lib/app-data');
  const ctx = setup();
  const { m, c } = await recordAndStop(ctx);
  c.fileReady({ durationSeconds: 600 });
  await until(() => taken(c).length === 1);
  c.progress(42);
  await until(() => ctx.rec.snapshot().sending?.percent === 42);
  assert.equal((await appData.listCalls(ctx.dataDir)).find((r) => r.id === m.id).percent, 42);
  assert.equal(R.buildReview({ info: infoOf(m.dir) }).recording.delivery.percent, 42);

  c.progress(44);
  await until(() => ctx.rec.snapshot().sending?.percent === 44);
  assert.equal((await appData.listCalls(ctx.dataDir)).find((r) => r.id === m.id).percent, 44, 'list row follows 42 -> 44');
  assert.equal(R.buildReview({ info: infoOf(m.dir) }).recording.delivery.percent, 44, 'call page player follows 42 -> 44');
  await ctx.rec.shutdown();
});

for (const outcome of ['progress', 'ready', 'failed']) {
  test(`a locked delivery rename clears cached progress and saves the latest ${outcome} without relaunch`, async t => {
    const appData = require('../lib/app-data');
    const ctx = setup({ deliveryTiming: { lookEveryMs: 60_000 } });
    const { rec, dataDir } = ctx;
    t.after(() => rec.shutdown());
    const { m, c } = await recordAndStop(ctx);
    c.fileReady();
    await until(() => relays(c).length);
    c.progress(91);
    const row = async () => (await appData.listCalls(dataDir, rec.pages, rec.delivery)).find(r => r.id === m.id);
    const detail = () => appData.callDetail(dataDir, m.id, rec.reviewOptions(), rec.delivery).recording;
    assert.equal((await row()).percent, 91);
    assert.equal(detail().delivery.percent, 91);

    const file = path.join(m.dir, 'info.json');
    const rename = fs.renameSync;
    let failures = 0;
    const limit = outcome === 'progress' ? 3 : 7;
    t.mock.method(fs, 'renameSync', (from, to) => {
      const exp = to === file && failures < limit && store.readJson(from)?.export;
      if (exp && (exp.delivery?.percent > 91 || exp.status === outcome)) {
        failures++;
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
    const published = [];
    rec.d.ui.state = snap => published.push(snap.sending?.percent);
    c.progress(95);
    assert.equal(failures, 1, 'no synchronous retry');
    assert.equal(published.at(-1), 95);
    assert.equal(detail().delivery.percent, 95);
    if (outcome === 'progress') c.progress(99.6);
    else if (outcome === 'ready') c.delivered();
    else c.relayFailed();
    assert.equal(published.at(-1), null);
    assert.equal(infoOf(m.dir).export.delivery.percent, 91);
    assert.ok(rec.delivery.job(m.captureSessionId));
    assert.equal(detail().delivery.percent, null);
    assert.equal((await row()).percent, null);
    store.writeJson(file, { ...infoOf(m.dir), title: 'Edited while locked' });
    await until(() => {
      const exp = infoOf(m.dir).export;
      return outcome === 'progress' ? exp.delivery?.percent === 99.6 : exp.status === outcome;
    }, 4000, 'delivery retry');
    assert.equal(failures, limit);
    assert.equal(infoOf(m.dir).title, 'Edited while locked');
    if (outcome !== 'progress') {
      assert.equal(rec.delivery.job(m.captureSessionId), null);
      assert.equal((await row()).state, outcome);
      assert.equal(detail().status, outcome);
    }
  });
}

for (const outcome of ['failed', 'ready']) {
  test(`a locked first Stop marker is repaired before the ${outcome} result without relaunch`, async t => {
    const { rec } = setup({ deliveryTiming: { lookEveryMs: 60_000 }, timing: { finishWaitMs: 100 } });
    t.after(() => rec.shutdown());
    rec.start({ title: 'Planning' });
    await rec.startPromise;
    const m = rec.m;
    const c = client();
    const file = path.join(m.dir, 'info.json');
    const rename = fs.renameSync;
    let failures = 0, locked = true;
    const committed = [];
    t.mock.method(fs, 'renameSync', (from, to) => {
      const info = to === file && store.readJson(from);
      if (info?.status === 'processing' && locked) {
        failures++;
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      rename(from, to);
      if (info && info.status !== 'recording') committed.push(info.export.status);
    });

    const stop = await rec.stop();
    assert.equal(stop.saved, false);
    assert.ok(failures > 0);
    assert.equal(infoOf(m.dir).status, 'recording');
    assert.deepEqual(rec.notReady(), [m.id]);
    store.writeJson(file, { ...infoOf(m.dir), title: 'Edited after Stop' });
    if (outcome === 'failed') c.fileFailed();
    else {
      c.delivered();
      assert.ok(rec.delivery.job(m.captureSessionId), 'the result waits for the Stop marker');
    }
    locked = false;
    await until(() => infoOf(m.dir).export?.status === outcome, 4000, 'terminal save after Stop');
    const info = infoOf(m.dir);
    assert.deepEqual(committed.filter((state, i) => state !== committed[i - 1]).slice(0, 2), ['pending', outcome]);
    assert.equal(info.status, 'complete');
    assert.equal(info.title, 'Edited after Stop');
    assert.equal(info.ended_at, m.info.ended_at);
    assert.equal(info.duration_sec, stop.duration_sec);
    assert.equal(eventsIn(m.dir).filter(e => e.t === 'ended').length, 1);
    assert.equal(rec.delivery.job(m.captureSessionId), null);
    assert.deepEqual(rec.notReady(), []);
  });
}

for (const failure of ['page', 'video', 'audio', 'local', 'missing']) {
  test(`Calls Delete checkpoints page, video and audio before local removal (${failure})`, async t => {
    const { m, rec } = await readyPageCall(t);
    const info = infoOf(m.dir);
    info.export.tracks = [{ asset_id: 'a-one' }, { asset_id: 'a-one' }];
    store.writeJson(rec.pages.file(m.id), info);
    const steps = [];
    let fail = failure;
    rec.pages.fetch = async (_, init) => {
      assert.equal(init.method, 'DELETE');
      steps.push('page');
      return new Response(null, { status: fail === 'page' ? 503 : fail === 'missing' ? 404 : 204 });
    };
    const client = await rec.client();
    const asset = kind => async id => {
      assert.equal(id, kind === 'video' ? info.export.video_id : 'a-one');
      assert.ok(fs.existsSync(m.dir));
      steps.push(kind);
      if (kind === fail || fail === 'missing') throw Object.assign(new Error('Unavailable'), { status: fail === 'missing' ? 404 : 403 });
    };
    client.conn.getCollection = async () => ({ deleteVideo: asset('video'), deleteAudio: asset('audio') });
    rec.client = async () => client;
    const remove = fs.rmSync;
    t.mock.method(fs, 'rmSync', (file, ...args) => {
      if (file === path.join(m.dir, 'info.json')) assert.fail('the retry record must go last');
      if (fail === 'local' && path.dirname(file) === m.dir && path.basename(file) === 'events.jsonl') throw new Error('Busy');
      return remove(file, ...args);
    });
    assert.equal((await rec.deletes.start(m.id)).ok, false, 'no confirmation');
    assert.deepEqual(steps, []);
    const request = rec.deletes.start(m.id, true);
    assert.equal(rec.deletes.state(m.id), 'deleting');
    assert.equal(rec.deletes.start(m.id, true), request);
    const result = await request;
    const order = ['page', 'video', 'audio'];
    if (failure === 'missing') assert.ok(result.ok);
    else {
      assert.equal(result.ok, false);
      assert.ok(infoOf(m.dir));
      const step = failure === 'local' ? 'local' : failure === 'page' ? 'page' : 'media';
      assert.equal(rec.deletes.state(m.id), step);
      if (failure !== 'local') assert.ok(fs.existsSync(path.join(m.dir, 'transcript.md')));
      const attempted = failure === 'local' ? order : order.slice(0, order.indexOf(failure) + 1);
      assert.deepEqual(steps, attempted);
      fail = null;
      if (failure === 'audio') {
        const { CallDeletes } = require('../lib/call-delete');
        rec.deletes = new CallDeletes(rec);
        rec.deletes.resume();
      } else rec.deletes.retry();
      assert.equal(rec.deletes.state(m.id), 'deleting');
      await until(() => !rec.deletes.running.has(m.id));
      if (failure !== 'local') order.splice(order.indexOf(failure), 0, failure);
    }
    assert.deepEqual(steps, order);
    assert.equal(fs.existsSync(m.dir), false);
    assert.equal(rec.deletes.state(m.id), undefined);
    assert.ok(!store.readText(rec.paths.index).includes(m.id));
  });
}

test('Calls Delete stops on an uncertain page, even after a restart', async t => {
  const ctx = pageCall(t, async () => { throw new Error('Lost reply'); });
  const { rec } = ctx;
  const { m, c } = await recordAndStop(ctx);
  await until(() => infoOf(m.dir).page_pending?.status === 'uncertain');
  assert.equal((await rec.deletes.start(m.id, true)).ok, false, 'cannot delete during processing');
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  assert.equal((await rec.deletes.start(m.id, true)).ok, false);
  assert.equal(rec.deletes.state(m.id), 'page');
  const next = reopenPages(t, ctx);
  next.resumeExportPolls({ resumeDeletions: true });
  await until(() => next.deletes.state(m.id) === 'page');
  assert.deepEqual(ctx.requests.map(r => r.method), ['POST']);
  assert.ok(fs.existsSync(path.join(m.dir, 'transcript.md')));
});

test('Calls Rename during recording, Stop and processing keeps files in place and retries the video and page', async t => {
  const { rec, state } = pageCall(t);
  rec.t.labelRetryMs = [25, 50];
  rec.start({ title: 'Original' });
  await rec.startPromise;
  const m = rec.m, c = client();
  const dir = m.dir;
  const titles = [];
  rec.pages.fetch = async (_, init) => {
    titles.push(JSON.parse(init.body).name);
    return Response.json({ id: 'page' });
  };
  assert.equal(rec.renameCall(m.id, '  ').ok, false);
  assert.ok(rec.renameCall(m.id, 'Live').ok);
  assert.equal(m.title, 'Live');
  assert.equal(infoOf(dir).title, 'Live');
  const stop = rec.stop('user');
  assert.ok(rec.renameCall(m.id, 'During stop').ok);
  await stop;
  await until(() => infoOf(dir).shared_page);
  assert.equal(infoOf(dir).title, 'During stop');
  assert.equal(titles[0], 'During stop');
  const files = () => fs.readdirSync(dir).filter(name => name.endsWith('.md'));
  const before = files();
  assert.ok(rec.renameCall(m.id, 'Processing edit').ok);
  await until(() => titles.at(-1) === 'Processing edit');
  assert.deepEqual(files(), before);
  c.fileReady();
  await until(() => relays(c).length);
  c.delivered();
  await until(() => infoOf(dir).label?.indexed && !rec.pages.hasWork(m.id));
  assert.match(state.video.name, /^Processing edit/);
  const indexed = state.indexed.length;
  state.updateError = Object.assign(new Error('Try later'), { status: 503 });
  assert.ok(rec.renameCall(m.id, 'Final title').ok);
  assert.equal(infoOf(dir).title, 'Final title');
  await until(() => rec.labelRetries.has(m.id));
  state.updateError = null;
  await until(() => state.video.name.startsWith('Final title') && titles.at(-1) === 'Final title');
  assert.equal(state.indexed.length, indexed);
  assert.equal(m.dir, dir);
  assert.ok(before.every(name => files().includes(name)));
});

// ------------------------------------------------ when the file began (lib/play-time.js)

/** A call of 105 s with a pause of 20 s, whose file of 110 s is delivered. relay(folder, startedAt) writes what the capture program's folder says. */
async function filed(t, relay, { before } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rooms-'));
  const ctx = setup({ recordingsRoot: root });
  t.after(() => { FakeCaptureClient.rooms = null; return ctx.rec.shutdown(); });
  FakeCaptureClient.rooms = root;
  ctx.rec.start({ title: 'Pricing call' });
  await ctx.rec.startPromise;
  await tick(30);
  const { dir, startedAt } = ctx.rec.m;
  const c = client();
  const at = (sec) => startedAt + sec * 1000;
  relay(c.folder, startedAt);
  await ctx.rec.stop('user');
  const file = path.join(dir, 'events.jsonl');
  const pause = [{ t: 'paused', ts: at(25) }, { t: 'resumed', ts: at(45) }]; // before the end, as a call logs it
  fs.writeFileSync(file, eventsIn(dir).flatMap((e) => (e.t === 'ended' ? [...pause, { ...e, ts: at(105) }] : [e])).map((e) => `${JSON.stringify(e)}\n`).join(''));
  store.writeJson(path.join(dir, 'info.json'), { ...infoOf(dir), ended_at: new Date(at(105)).toISOString() });
  c.fileReady({ durationSeconds: 110 });
  await until(() => relays(c).length === 1, 1000, 'the token');
  before?.(ctx);
  c.delivered();
  await until(() => infoOf(dir).export.status === 'ready', 2000, 'the recording');
  return { ctx, dir, startedAt, c, root };
}
const relaySays = (text) => (folder) => fs.writeFileSync(path.join(folder, 'relay.json'), text);
const beganAt = (ms) => JSON.stringify({ media: { media_start_time_unix_ms: ms } });

test('when the file began is saved with the recording, and a clip after a pause is cut where it was said', async (t) => {
  const { ctx, dir, startedAt } = await filed(t, (folder, start) => relaySays(beganAt(start - 4800))(folder));
  assert.equal(infoOf(dir).export.began_at, new Date(startedAt - 4800).toISOString());
  assert.equal((await ctx.rec.clip({ start: '00:56', end: '01:06' })).ok, true);
  assert.deepEqual(ctx.state.timeline.map((r) => r.map(Math.round)), [[61, 71]]);
  assert.deepEqual(await ctx.rec.clip({ start: '02:00', end: '02:10' }), { ok: false, message: 'That moment is outside the recording.' });
});

test('a start that cannot be read changes nothing about sending or finishing the call', async (t) => {
  const outcome = async (relay) => {
    const { ctx, dir, c } = await filed(t, relay);
    await tick(80);
    const { began_at, recording_id, ...rest } = infoOf(dir).export;
    const kinds = eventsIn(dir).map((e) => e.t);
    const warned = ctx.logs.filter((l) => l.level !== 'info').map((l) => l.msg);
    return { began_at, same: { rest, status: infoOf(dir).status, sent: relays(c).length, kinds, notes: ctx.notes.length, warned, left: ctx.rec.delivery.jobs.size } };
  };
  const read = await outcome((folder, start) => relaySays(beganAt(start - 4800))(folder));
  assert.ok(read.began_at);
  assert.equal(read.same.status, 'complete');
  const unreadable = {
    'an empty record': relaySays('{}'),
    'half a file': relaySays('{ "media": '),
    'no date': relaySays(beganAt(1e300)),
    'the file is gone': (folder) => fs.rmSync(path.join(folder, 'relay.json')),
    'the folder is gone': (folder) => fs.rmSync(path.dirname(path.dirname(folder)), { recursive: true }),
    'it cannot be opened': (folder) => { fs.rmSync(path.join(folder, 'relay.json')); fs.mkdirSync(path.join(folder, 'relay.json')); },
  };
  for (const [what, relay] of Object.entries(unreadable)) {
    const got = await outcome(relay);
    assert.equal(got.began_at, null, what);
    assert.deepEqual(got.same, read.same, what);
  }
});

test('the start is looked up once, also when the call\'s file is busy and the save is tried again', async (t) => {
  let [looks, busy] = [0, 0];
  const [readdir, readInfo] = [fs.readdirSync, store.readInfo];
  t.after(() => { fs.readdirSync = readdir; store.readInfo = readInfo; });
  const before = (ctx) => {
    fs.readdirSync = (dir, ...rest) => { if (dir === ctx.rec.recordingsRoot) looks += 1; return readdir(dir, ...rest); };
    store.readInfo = (...args) => (busy < 3 ? ((busy += 1), store.READ_BUSY) : readInfo(...args));
  };
  await filed(t, relaySays('{}'), { before });
  assert.deepEqual([busy, looks], [3, 1]);
});
