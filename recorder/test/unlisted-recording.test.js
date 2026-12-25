'use strict';

/**
 * A call whose capture program could not say, as it began, whether it writes the recording into a file: a damaged file
 * of another call fails the whole list (listLocalRecordings). "Could not say" is not "no": the call is sent from its
 * file, once, also when it waited for VideoDB's streams since an earlier version.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const { AudioCapture } = require('../lib/capture');
const store = require('../lib/store');
const P = require('../lib/paths');
const { loadSettings, patchSettings } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const TIMING = {
  transcriptSettleMs: 5, finalLinesMs: 150, finalMinMs: 20, socketCloseMs: 100, wsConnectMs: 200, reconnectMs: [10, 20, 40], reconnectEveryMs: 50,
  captureRestartMs: 10, captureCommandMs: 150, captureStopWaitMs: 50, captureStopCapMs: 300, recoveredFlashMs: 10, streamSettleMs: 40, streamPollMs: 10,
  streamWaitMs: 200, lateStreamPollMs: 10, lateStreamWaitMs: 400, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, exportGiveUpMs: 3_600_000,
  clipWaitMs: 300, clipPollMs: 10,
};
const SEND = { commandMs: 150, finishWaitMs: 400, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

function setup(t, { dataDir: reuse, listFails = false, keepCapture = false, sending = {}, timing = {} } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-unlisted-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settings = path.join(dataDir, 'settings.json');
  const { sdk, state } = fakeSdk({ freshTokens: true });
  const logs = [];
  const flashes = [];
  const account = { signedIn: true, owner: 'owner-a', key: 'key-123' };
  if (!keepCapture) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  FakeCaptureClient.listFails = listFails;
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient,
    auth: { pageOwner: (key = account.key) => account.signedIn && key === account.key ? account.owner : null, credential: async () => (account.signedIn ? account.key : null), status: () => ({ signedIn: account.signedIn, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settings), patchSettings: (p) => patchSettings(settings, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state() {}, pill() {}, flash: (f) => flashes.push(f), caption() {} },
    notify() {}, openExternal() {}, openReview() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform: 'darwin', arch: 'arm64', windowRecording: false,
    timing: { ...TIMING, ...timing }, deliveryTiming: { ...SEND, ...sending },
  });
  clearInterval(rec.ticker);
  t.after(() => rec.shutdown());
  return { rec, dataDir, state, logs, flashes, account };
}

const infoOf = (dir) => store.readJson(path.join(dir, 'info.json'));
const client = () => FakeCaptureClient.instances.at(-1);
const relays = () => FakeCaptureClient.instances.flatMap((c) => c.calls.filter((x) => x[1] === 'relayRecording').map((x) => x[2].recordingId));
const did = (c, what) => c.calls.some((x) => x[0] === what);
const exported = (dir) => store.readJsonLines(path.join(dir, 'events.jsonl')).filter((e) => e.t === 'exported');

async function record(ctx) {
  ctx.rec.start({ title: 'Pricing call' });
  await ctx.rec.startPromise;
  await tick(30);
  assert.equal(ctx.rec.status, 'recording');
  return { m: ctx.rec.m, c: client() };
}

/** A call an earlier version left waiting for VideoDB's streams, and the file its capture program kept. */
function stuck(ctx, { exp = {}, info = {}, file = {}, noFile = false } = {}) {
  const id = '2026-12-25-0249-pricing-call';
  const dir = P.meetingDir(ctx.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const at = Date.now() - 60_000;
  store.writeJson(path.join(dir, 'info.json'), {
    meeting_id: id, title: 'Pricing call', status: 'processing', started_at: new Date(at - 10_000).toISOString(), ended_at: new Date(at).toISOString(), duration_sec: 10,
    page_owner: 'owner-a', media_owner: 'owner-a', collection_id: 'c-1', capture_session_id: 'cap-old', rtstreams: { me: 'rts-mic', them: 'rts-sys' },
    export: { status: 'pending', stage: 'exporting', since: at, tracks: [{ rtstream_id: 'rts-mic', side: 'me', created_at: 1, state: 'pending' }, { rtstream_id: 'rts-sys', side: 'them', created_at: 1, state: 'pending' }], ...exp },
    ...info,
  });
  if (!noFile) FakeCaptureClient.files.push({ recordingId: 'live-old', sessionId: 'cap-old', stage: 'awaiting_token', durationSeconds: 10.2, partial: false, partialReason: null, ...file });
  return { id, dir };
}

const capture = (answer) => {
  const kept = [];
  const cap = new AudioCapture({ CaptureClient: FakeCaptureClient, log() {}, delivery: { keep: (c, id, how) => kept.push(how) } });
  const c = { binaryManager: { sendCommand: async () => answer() } };
  return { cap, c, kept };
};

test('asking whether the recording is a file: yes, no, or not known', async () => {
  const says = (answer) => { const { cap, c } = capture(answer); return cap.writesFile(c, 'cap-1'); };
  assert.equal(await says(() => ({ recordings: [{ sessionId: 'cap-1', stage: 'recording' }] })), true);
  assert.equal(await says(() => ({ recordings: [{ sessionId: 'cap-2', stage: 'recording' }] })), false);
  assert.equal(await says(() => { throw new Error(JSON.stringify({ code: 'UNKNOWN_COMMAND' })); }), false);
  assert.equal(await says(() => { throw new Error('damaged'); }), null);
  assert.equal(await says(() => undefined), null, 'an answer without a list says nothing');
});

test('the list fails at the start and ever after, and the file is ready before Stop returns: sent once, from the file', async (t) => {
  const ctx = setup(t, { listFails: true });
  FakeCaptureClient.readyInStop = { durationSeconds: 10.2 };
  const { m, c } = await record(ctx);
  await ctx.rec.stop('user');
  assert.ok(!did(c, 'shutdown'), 'its process is kept: ending it could cut the file short');
  assert.equal(ctx.rec.delivery.startHeld(), false, 'the file is closed, so the next recording can start');
  await until(() => relays().length === 1, 1000, 'the token');
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  await tick(80);
  const info = infoOf(m.dir);
  assert.deepEqual([info.export.source, info.export.video_id, info.capture_unsure], ['file', 'm-file-1', undefined]);
  assert.deepEqual([relays().length, exported(m.dir).length], [1, 1]);
  assert.deepEqual([ctx.state.exportCalls.length, ctx.state.renders.length, ctx.state.uploads.length], [0, 0, 0], 'nothing is made from the streams');
});

test('an answer without a list, also after Stop, says nothing: the call keeps waiting for its file', async (t) => {
  const ctx = setup(t, { listFails: 'empty' });
  const { m, c } = await record(ctx);
  await ctx.rec.stop('user');
  await tick(120);
  assert.deepEqual([infoOf(m.dir).capture_local, infoOf(m.dir).capture_unsure, ctx.state.exportCalls.length], [true, true, 0]);
  c.fileReady();
  await until(() => relays().length === 1);
});

test('the list fails at the start only: it is asked again after Stop and the call is sent from its file', async (t) => {
  const ctx = setup(t, { listFails: true });
  const { m, c } = await record(ctx);
  FakeCaptureClient.listFails = false;
  await ctx.rec.stop('user');
  await until(() => !infoOf(m.dir).capture_unsure, 1000, 'the list names it');
  c.fileReady();
  await until(() => relays().length === 1);
  c.delivered();
  await until(() => infoOf(m.dir).export.status === 'ready');
  assert.equal(ctx.state.exportCalls.length, 0);
});

test('the list works again and has no file for the call: its recording comes from the streams, as without a file', async (t) => {
  const ctx = setup(t, { listFails: true });
  const { m, c } = await record(ctx);
  FakeCaptureClient.listFails = false;
  FakeCaptureClient.files.length = 0;
  ctx.state.streamExport = 'ready';
  ctx.state.exportDurations = { 'rts-mic': 0.4, 'rts-sys': 0.4 };
  await tick(400); // long enough to have something to mix
  await ctx.rec.stop('user');
  await until(() => infoOf(m.dir).export.status === 'ready', 2000, 'the mixed recording');
  const info = infoOf(m.dir);
  assert.deepEqual([info.export.source, info.capture_local, info.capture_unsure], ['mix', undefined, undefined]);
  await until(() => did(c, 'shutdown'));
  assert.equal(relays().length, 0);
});

test('an event that named the file beats a list without it: the call never goes back to the streams', async (t) => {
  const ctx = setup(t, { listFails: true, sending: { finishWaitMs: 150 } });
  FakeCaptureClient.readyInStop = {};
  const { m } = await record(ctx);
  await ctx.rec.stop('user');
  FakeCaptureClient.files.length = 0;
  FakeCaptureClient.listFails = false;
  await until(() => infoOf(m.dir).export.status === 'failed', 2000, 'the file is missing');
  assert.equal(infoOf(m.dir).export.reason, 'file_missing', 'as for any call whose file is gone');
  assert.equal(ctx.state.exportCalls.length, 0);
});

test('a call already stuck on its streams is sent from its file after a launch, once', async (t) => {
  const ctx = setup(t);
  const { dir } = stuck(ctx);
  ctx.rec.resumeExportPolls();
  await until(() => relays().length === 1, 1000, 'the token');
  assert.deepEqual([infoOf(dir).capture_local, infoOf(dir).export.stage], [true, 'delivering']);
  const asked = ctx.state.exportCalls.length;
  ctx.state.streamExport = 'ready'; // the streams answer late
  client().delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.status === 'ready');
  await tick(100);
  assert.deepEqual([infoOf(dir).export.video_id, exported(dir).length, relays()], ['m-old', 1, ['live-old']]);
  assert.deepEqual([ctx.state.exportCalls.length, ctx.state.renders.length, ctx.state.uploads.length], [asked, 0, 0]);
});

test('a stuck call is taken up when another recording\'s capture process names its file', async (t) => {
  const ctx = setup(t);
  const { dir } = stuck(ctx);
  const { c } = await record(ctx); // it asks for a token for every file that waits
  await until(() => relays().includes('live-old'), 1000, 'the token for the old call');
  c.delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.video_id === 'm-old');
  assert.equal(ctx.rec.status, 'recording', 'and the call that records now is left alone');
});

for (const [what, made] of [
  ['an export job was accepted', { exp: { tracks: [{ rtstream_id: 'rts-mic', side: 'me', state: 'pending', job_url: 'https://api.example/async-response/export-1' }] } }],
  ['a track is exported', { exp: { tracks: [{ rtstream_id: 'rts-mic', side: 'me', state: 'ready', asset_id: 'a-1', duration: 10 }] } }],
  ['the mix renders', { exp: { stage: 'mixing', render: { job_url: 'https://api.example/async-response/render-1', started_at: Date.now() } } }],
  ['a video exists', { exp: { stage: 'linking', video_id: 'm-1' } }],
  ['it belongs to another account', { info: { media_owner: 'owner-b', page_owner: 'owner-b' } }],
  ['a request has no answer yet', { info: { media_pending: 'x' } }],
]) {
  test(`a stuck call is not taken up when ${what}: it can't get two recordings`, async (t) => {
    const ctx = setup(t, { sending: { finishWaitMs: 100 } });
    ctx.state.renderResult = 'processing';
    const { dir } = stuck(ctx, made);
    ctx.rec.resumeExportPolls();
    ctx.rec.openSender = async () => null;
    const c = new FakeCaptureClient({});
    ctx.rec.delivery.watch(c);
    ctx.rec.delivery.kept = c;
    c.begin();
    for (let i = 0; i < 4; i += 1) {
      c.askToken(FakeCaptureClient.files[0]);
      await ctx.rec.delivery.look(c);
      await tick(40);
    }
    assert.deepEqual([infoOf(dir).capture_local, relays()], [undefined, []]);
  });
}

test('a stream export answered after the call was taken up changes nothing, and one still on its way is waited for', async (t) => {
  const ctx = setup(t);
  const { id, dir } = stuck(ctx, { exp: { stage: undefined, tracks: undefined } });
  const answer = Promise.withResolvers();
  ctx.state.streamExport = () => answer.promise;
  const poll = ctx.rec.checkExport(id);
  await until(() => ctx.state.exportCalls.length === 1);
  assert.equal(ctx.rec.claimFile('cap-old'), null, 'asked already: its answer comes first');
  answer.resolve({ success: true, status: 'processing', data: { outputUrl: 'https://api.example/async-response/export-1' } });
  await poll;
  assert.equal(ctx.rec.claimFile('cap-old'), false, 'VideoDB makes it from the streams now');
  assert.equal(infoOf(dir).capture_local, undefined);
});

test('a status read or a render check that answers after the take-up publishes nothing', async (t) => {
  const ctx = setup(t);
  const { id, dir } = stuck(ctx);
  const { MediaJob } = require('../lib/media-job');
  const late = new MediaJob(ctx.rec, id, infoOf(dir));
  assert.equal(ctx.rec.claimFile('cap-old'), true);
  const taken = infoOf(dir).export;
  await assert.rejects(late.commit({ status: 'ready', source: 'mix', stream_url: 'https://stream.example/mix-1.m3u8' }));
  await assert.rejects(async () => ctx.rec.recordingReady(id, { status: 'ready', source: 'mix', stream_url: 'https://stream.example/mix-1.m3u8' }, { job: late }));
  assert.deepEqual(infoOf(dir).export, taken);
});

test('while the list keeps failing after a launch, a stuck call holds up nothing it did not before', async (t) => {
  const ctx = setup(t, { listFails: true, sending: { finishWaitMs: 200 } });
  const { dir } = stuck(ctx, { noFile: true });
  const before = infoOf(dir);
  ctx.rec.resumeExportPolls();
  await until(() => ctx.logs.some((l) => l.msg === 'recording file: could not list'));
  assert.deepEqual([ctx.rec.delivery.busy(), ctx.rec.snapshot().sending, ctx.rec.fileUnlisted(), ctx.rec.startable(), ctx.rec.holdsUpdate('restart')], [false, null, false, true, []]);
  await until(() => !ctx.rec.delivery.jobs.size && did(client(), 'shutdown'), 2000, 'the asking to end');
  assert.deepEqual([infoOf(dir).capture_local, infoOf(dir).export.stage], [undefined, before.export.stage]);
  assert.equal(ctx.flashes.length, 0);
});

test('a new recording waits no longer for a file nobody could list than for any other file', async (t) => {
  const waits = [];
  for (const listFails of [false, true]) {
    const ctx = setup(t, { sending: { finishWaitMs: 200 } });
    FakeCaptureClient.listFails = listFails;
    const { c } = await record(ctx);
    FakeCaptureClient.listFails = true;
    await ctx.rec.stop('user');
    const seen = [[ctx.rec.delivery.finishing(), ctx.rec.startable()]];
    await until(() => !ctx.rec.delivery.finishing(), 2000);
    seen.push([ctx.rec.delivery.holdsUpdate('quit'), ctx.rec.fileUnlisted(), ctx.rec.startable()]);
    c.fileReady();
    seen.push([ctx.rec.fileUnlisted(), ctx.rec.startable()]);
    waits.push(seen);
    const began = performance.now();
    await ctx.rec.shutdown();
    assert.ok(performance.now() - began < 1000, 'Quit now ends it at once');
  }
  assert.deepEqual(waits[1], waits[0]);
});

test('a call saved without knowing reads as a call with a file to every version, and a crash keeps waiting for the file', async (t) => {
  const saved = [];
  for (const listFails of [false, true]) {
    const ctx = setup(t);
    FakeCaptureClient.listFails = listFails;
    const { m } = await record(ctx);
    const { capture_unsure: unsure, ...rest } = infoOf(m.dir);
    assert.equal(unsure, listFails ? true : undefined);
    saved.push([rest.capture_local, rest.status, Object.keys(rest).sort()]);
    if (!listFails) continue;
    // Call.md ends here. The next launch finishes the call and waits for its file.
    FakeCaptureClient.listFails = false;
    const again = setup(t, { dataDir: ctx.dataDir, keepCapture: true });
    again.rec.resumeExportPolls();
    assert.equal(infoOf(m.dir).export.stage, 'delivering');
    await until(() => relays().length === 1, 1000, 'the token after the relaunch');
    client().delivered({ sessionId: m.captureSessionId });
    await until(() => infoOf(m.dir).export.source === 'file');
    assert.equal(again.state.exportCalls.length, 0);
  }
  assert.deepEqual(saved[1], saved[0]);
});

test('the capture ends mid-call and starts again: a definite yes from either process settles it', async (t) => {
  for (const order of [[true, false], [false, true]]) {
    const ctx = setup(t, { listFails: order[0] });
    const { m, c } = await record(ctx);
    FakeCaptureClient.listFails = order[1];
    c.crash();
    await until(() => FakeCaptureClient.instances.length === 2 && !m.captureDown && did(client(), 'start'), 2000, 'the restart');
    await tick(60);
    assert.deepEqual([infoOf(m.dir).capture_local, infoOf(m.dir).capture_unsure], [true, undefined]);
    await ctx.rec.stop('user');
    assert.ok(!did(client(), 'shutdown'));
  }
});
