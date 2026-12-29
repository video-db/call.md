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
const Gate = require('../lib/meeting-guard');
const P = require('../lib/paths');
const { loadSettings, patchSettings } = require('../lib/settings');
const { recorderDied, atLaunch, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const TIMING = {
  transcriptSettleMs: 5, finalLinesMs: 150, finalMinMs: 20, socketCloseMs: 100, wsConnectMs: 200, reconnectMs: [10, 20, 40], reconnectEveryMs: 50,
  captureRestartMs: 10, captureCommandMs: 150, captureStopWaitMs: 50, captureStopCapMs: 300, recoveredFlashMs: 10, streamSettleMs: 40, streamPollMs: 10,
  streamWaitMs: 200, lateStreamPollMs: 10, lateStreamWaitMs: 400, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, exportGiveUpMs: 3_600_000,
  clipWaitMs: 300, clipPollMs: 10,
};
const SEND = { commandMs: 150, finishWaitMs: 400, lookEveryMs: 25, askMoreMs: 300, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

function setup(t, { dataDir: reuse, listFails = false, keepCapture = false, platform = 'darwin', sending = {}, timing = {} } = {}) {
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
    platform, arch: platform === 'win32' ? 'x64' : 'arm64', windowRecording: true,
    timing: { ...TIMING, ...timing }, deliveryTiming: { ...SEND, ...sending },
  });
  clearInterval(rec.ticker);
  atLaunch(rec);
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
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"t":"ended"}\n');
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

test('what the call learned about its file while info.json was held is saved by Stop', async (t) => {
  const ctx = setup(t, { listFails: true });
  const { m } = await record(ctx);
  assert.equal(infoOf(m.dir).capture_unsure, true);
  const save = Gate.replace;
  const held = t.mock.method(Gate, 'replace', (c, file, ...rest) => {
    if (path.basename(file) === 'info.json') throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return save(c, file, ...rest);
  });
  ctx.rec.fileAnswer(m, true);
  assert.ok(held.mock.callCount() > 0);
  held.mock.restore();
  assert.equal(infoOf(m.dir).capture_unsure, true, 'not saved yet');
  await ctx.rec.stop('user');
  assert.deepEqual([infoOf(m.dir).capture_local, infoOf(m.dir).capture_unsure], [true, undefined]);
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
    recorderDied(m.dir);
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

// ---- a request to VideoDB that nobody will ever answer (media_pending)

const { MediaJob, MediaReceipt } = require('../lib/media-job');
const { unknownMedia } = require('../lib/call-delete');
const MARK = 'c0a80101-0000-4000-8000-000000000001';
const JOB = 'https://api.example/async-response/export-1';
/** As found on a computer: the first look at both sides was answered "still finalizing", a later one never. */
const unanswered = (ctx, more = {}) => stuck(ctx, {
  ...more,
  exp: { tracks: [{ rtstream_id: 'rts-mic', side: 'me', created_at: null, state: 'pending' }, { rtstream_id: 'rts-sys', side: 'them', created_at: null, state: 'pending' }], ...more.exp },
  info: { media_pending: MARK, page_step: 'ready', ...more.info },
});
const waitingLines = (ctx) => ctx.logs.filter((l) => l.msg === 'a call goes on waiting for its recording').map((l) => l.reason);
const settled = (ctx, ms = 2000) => until(() => !ctx.rec.delivery.jobs.size && !ctx.rec.delivery.kept && !ctx.rec.delivery.releasing, ms, 'the asking to end');
const OTHER = { media_owner: 'owner-b', page_owner: 'owner-b' };
/** The mark as a request of this process leaves it, and that request. */
function begun(ctx, id, dir) {
  const job = new MediaJob(ctx.rec, id, infoOf(dir));
  job.begin('key-123');
  return job;
}

test('a call whose request was never answered is sent from its file, once, and asks VideoDB for nothing more', async (t) => {
  const ctx = setup(t);
  const { dir } = unanswered(ctx);
  ctx.rec.resumeExportPolls();
  await until(() => relays().length === 1, 1000, 'the token');
  const { capture_local: local, media_pending: mark, export: exp } = infoOf(dir);
  assert.deepEqual([local, mark, exp.stage, exp.media_unknown], [true, undefined, 'delivering', true]);
  client().progress(40, 'cap-old');
  assert.equal(infoOf(dir).export.media_unknown, true, 'kept while it is sent');
  client().delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.status === 'ready');
  await settled(ctx);
  assert.deepEqual([infoOf(dir).export.source, infoOf(dir).export.video_id, unknownMedia(infoOf(dir).export)], ['file', 'm-old', true]);
  assert.deepEqual([relays(), exported(dir).length], [['live-old'], 1]);
  assert.deepEqual([ctx.state.exportCalls.length, ctx.state.renders.length, ctx.state.uploads.length], [0, 0, 0]);
  assert.deepEqual(waitingLines(ctx), []);
});

for (const [what, answer, taken] of [
  ['VideoDB makes the export: the streams go on', () => ({ success: true, status: 'processing', data: { outputUrl: JOB } }), false],
  ['still finalizing: the file is taken', () => { throw Object.assign(new Error('Stream is still finalizing'), { status: 400, response: { status: 400, data: { message: 'Stream is still finalizing' } } }); }, true],
  ['the connection breaks: the file is taken, without a relaunch', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }, true],
]) {
  test(`a request that runs is waited for, also past the time for asking. ${what}`, async (t) => {
    const ctx = setup(t, { sending: { finishWaitMs: 60, askMoreMs: 2000 } });
    const { dir } = stuck(ctx);
    const reply = Promise.withResolvers();
    ctx.state.streamExport = () => reply.promise.then(answer);
    const poll = ctx.rec.checkExport(path.basename(dir));
    await until(() => ctx.state.exportCalls.length === 1);
    ctx.rec.resumeExportPolls();
    await tick(200);
    assert.ok(infoOf(dir).media_pending);
    assert.deepEqual([infoOf(dir).capture_local, relays(), ctx.rec.delivery.jobs.get('cap-old')?.asked], [undefined, [], true]);
    reply.resolve();
    await poll;
    if (taken) await until(() => relays().length === 1, 1500, 'the token');
    else await settled(ctx);
    assert.deepEqual([infoOf(dir).capture_local, infoOf(dir).media_pending, infoOf(dir).export.tracks?.[0].job_url], taken ? [true, undefined, undefined] : [undefined, undefined, JOB]);
  });
}

test('a request that never ends: the asking ends all the same, and the log says why, once', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 60, askMoreMs: 120 } });
  const { id, dir } = stuck(ctx);
  ctx.rec.mediaWrites.add(begun(ctx, id, dir));
  ctx.rec.resumeExportPolls();
  await settled(ctx);
  assert.deepEqual([infoOf(dir).capture_local, waitingLines(ctx)], [undefined, ['request_running']]);
  ctx.rec.mediaWrites.clear();
});

for (const where of ['in memory', 'on disk']) {
  for (const [what, next, taken] of [['a job', (exp) => ({ ...exp, tracks: exp.tracks.map((x, i) => (i ? x : { ...x, job_url: JOB })) }), false], ['still finalizing', (exp) => exp, true]]) {
    test(`an answer saved ${where} is used first: ${what}`, async (t) => {
      let ctx = setup(t);
      const { id, dir } = stuck(ctx);
      const job = begun(ctx, id, dir);
      new MediaReceipt(ctx.rec, job.expected).write(next(infoOf(dir).export));
      if (where === 'on disk') ctx = setup(t, { dataDir: ctx.dataDir, keepCapture: true });
      assert.equal(ctx.rec.claimFile('cap-old'), null, 'not before the answer is used');
      ctx.rec.resumeExportPolls();
      if (taken) await until(() => relays().length === 1, 1500, 'the token');
      else await settled(ctx);
      const info = infoOf(dir);
      assert.deepEqual([info.capture_local, info.media_pending, info.export.tracks?.[0].job_url], taken ? [true, undefined, undefined] : [undefined, undefined, JOB]);
    });
  }
}

test('a saved answer goes only once the drive has the record that took it over', async (t) => {
  const ctx = setup(t), { id, dir } = stuck(ctx), order = [], record = path.join(dir, 'info.json');
  const { open } = fs.promises, { rmSync } = fs;
  let broken = true;
  t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest), sync = handle.sync.bind(handle);
    handle.sync = async () => {
      if ([record, dir].includes(String(file))) order.push(path.basename(String(file)));
      if (broken) throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'fsync' });
      return sync();
    };
    return handle;
  });
  t.mock.method(fs, 'rmSync', (file, ...rest) => { if (path.dirname(String(file)).endsWith('media')) order.push('the answer goes'); return rmSync(file, ...rest); });
  const saved = async () => {
    const job = begun(ctx, id, dir), receipt = new MediaReceipt(ctx.rec, job.expected);
    const next = { ...infoOf(dir).export, tracks: [{ rtstream_id: 'rts-mic', side: 'me', state: 'pending', job_url: JOB }] };
    receipt.write(next);
    order.length = 0;
    await job.commit(next);
    assert.equal(infoOf(dir).export.tracks[0].job_url, JOB);
    return fs.existsSync(receipt.file);
  };
  assert.equal(await saved(), true, 'a drive that fails: both copies stay');
  assert.deepEqual(order, ['info.json']);
  broken = false;
  assert.equal(await saved(), false);
  assert.deepEqual(order, ['info.json', ...(process.platform === 'win32' ? [] : [path.basename(dir)]), 'the answer goes']);
});

test('a saved answer that cannot be read: the file is not taken, and the asking ends', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 100 } });
  const { id, dir } = stuck(ctx);
  const receipt = new MediaReceipt(ctx.rec, begun(ctx, id, dir).expected);
  fs.mkdirSync(path.dirname(receipt.file), { recursive: true });
  fs.writeFileSync(receipt.file, '{');
  ctx.rec.resumeExportPolls();
  await settled(ctx);
  assert.deepEqual([infoOf(dir).capture_local, relays(), waitingLines(ctx)], [undefined, [], ['answer_unreadable']]);
});

test('an answer that comes after the take-up changes nothing, whatever it says', async (t) => {
  const ctx = setup(t);
  const { id, dir } = stuck(ctx);
  const late = begun(ctx, id, dir);
  assert.equal(ctx.rec.claimFile('cap-old'), true);
  const taken = infoOf(dir);
  await assert.rejects(late.commit({ ...late.info.export, tracks: [{ rtstream_id: 'rts-mic', side: 'me', state: 'pending', job_url: JOB }] }));
  await assert.rejects(async () => ctx.rec.recordingReady(id, { status: 'ready', source: 'mix', stream_url: 'https://stream.example/mix-1.m3u8' }, { job: late }));
  assert.throws(() => late.guard());
  assert.deepEqual(infoOf(dir), taken);
  const again = setup(t, { dataDir: ctx.dataDir, keepCapture: true });
  again.rec.resumeExportPolls();
  await until(() => relays().includes('live-old'), 1000, 'the token after a relaunch');
});

test('the taken file fails, or turns out to be none: the sign that something may be left in VideoDB stays', async (t) => {
  for (const reason of ['delivery_failed', 'no_file']) {
    const ctx = setup(t);
    const { dir } = unanswered(ctx);
    assert.equal(ctx.rec.claimFile('cap-old'), true);
    ctx.rec.deliveryFailed('cap-old', reason);
    assert.deepEqual([infoOf(dir).export.status, infoOf(dir).export.media_unknown], [reason === 'no_file' ? 'pending' : 'failed', true]);
  }
});

test('a call without a request gets no such sign', async (t) => {
  const ctx = setup(t);
  const { dir } = stuck(ctx);
  assert.equal(ctx.rec.claimFile('cap-old'), true);
  assert.equal(infoOf(dir).export.media_unknown, undefined);
});

for (const [what, exp] of [
  ['an export job', { tracks: [{ rtstream_id: 'rts-mic', side: 'me', state: 'pending', job_url: JOB }] }],
  ['an exported track', { tracks: [{ rtstream_id: 'rts-mic', side: 'me', state: 'ready', asset_id: 'a-1', duration: 10 }] }],
  ['a render', { stage: 'mixing', render: { job_url: JOB, started_at: Date.now() } }],
  ['a video', { stage: 'linking', video_id: 'm-1' }],
]) {
  test(`an unanswered request after ${what} is not one for a stream: the file is not taken`, async (t) => {
    const ctx = setup(t);
    const { dir } = unanswered(ctx, { exp });
    assert.equal(ctx.rec.claimFile('cap-old'), false);
    assert.equal(infoOf(dir).media_pending, MARK);
  });
}

test('another account\'s call with an unanswered request is left as it is, and no capture process starts for it', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 100 } });
  const { dir } = unanswered(ctx, { info: OTHER });
  const before = infoOf(dir);
  ctx.rec.resumeExportPolls();
  await until(() => ctx.rec.delivery.jobs.size === 1);
  await settled(ctx);
  assert.deepEqual([infoOf(dir), relays(), FakeCaptureClient.instances.length, waitingLines(ctx)], [before, [], 0, ['other_account']]);
});

// ---- a call that is only asked about holds nothing up

const ASKED = [
  ['an unanswered request and no file', { info: { media_pending: MARK }, noFile: true }],
  ['no file, and it belongs to another account', { info: OTHER, noFile: true }],
  ['a file, and it belongs to another account', { info: OTHER }],
];

for (const platform of ['darwin', 'win32']) {
  for (const [what, made, listFails] of [...ASKED, ['a list that keeps failing', { noFile: true }, true]]) {
    test(`after the next recording is delivered, the capture process ends and the chooser lists: ${platform}, ${what}`, async (t) => {
      const ctx = setup(t, { platform, listFails, sending: { finishWaitMs: 500 } });
      const { dir } = stuck(ctx, made);
      ctx.rec.resumeExportPolls();
      const { m, c } = await record(ctx);
      await ctx.rec.stop('user');
      c.fileReady();
      await until(() => relays().length === 1);
      c.delivered();
      await until(() => infoOf(m.dir).export.status === 'ready' && did(c, 'shutdown') && !ctx.rec.delivery.kept, 1000, 'the capture process to end');
      FakeCaptureClient.displays = [{ id: 'display:7', name: 'Main' }];
      const pick = ctx.rec.pickNext();
      await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the list of displays');
      assert.equal(ctx.rec.picker.displays.length, 1);
      ctx.rec.answerWindow({ cancel: true });
      await pick;
      await until(() => !ctx.rec.delivery.jobs.size, 2000, 'the asking to end');
      assert.equal(infoOf(dir).capture_local, undefined);
    });
  }
}

test('while it is asked about, Record, Quit and an update wait for nothing', async (t) => {
  for (const [, made] of ASKED) {
    const ctx = setup(t);
    stuck(ctx, made);
    ctx.rec.resumeExportPolls();
    await until(() => ctx.rec.delivery.jobs.size === 1);
    assert.deepEqual([ctx.rec.delivery.busy(), ctx.rec.snapshot().sending, ctx.rec.fileUnlisted(), ctx.rec.startable(), ctx.rec.holdsUpdate('quit'), ctx.rec.holdsUpdate('restart')], [false, null, false, true, [], []]);
    const began = performance.now();
    await ctx.rec.shutdown();
    assert.ok(performance.now() - began < 1000);
  }
});

/** What the capture program says about a file of a call that nothing asked about yet. */
const SAYS = {
  'recording-token-needed': (c) => c.askToken(c.fileOf('cap-old')),
  'local-recording-ready': (c) => c.fileReady({ sessionId: 'cap-old', durationSeconds: 10.2 }),
  'recording-token-error': (c) => c.tokenError({ sessionId: 'cap-old' }),
};
function listening(ctx) {
  const c = new FakeCaptureClient({});
  ctx.rec.delivery.watch(c);
  ctx.rec.delivery.kept = c;
  c.begun = true;
  return c;
}
for (const [event, say] of Object.entries(SAYS)) {
  test(`${event} for a call without a job: taken, asked about for a while, or left alone`, async (t) => {
    for (const [made, jobs] of [
      [{ info: { media_pending: MARK } }, 'taken'],
      [{ info: OTHER }, 'asked'],
      [{ exp: { video_id: 'm-1', stage: 'linking' } }, 'none'],
    ]) {
      const ctx = setup(t, { sending: { finishWaitMs: 60_000 } }); // the asking ends below, not while a busy computer gets here
      const { dir } = stuck(ctx, made);
      const c = listening(ctx);
      say(c);
      await tick(10);
      const job = ctx.rec.delivery.jobs.get('cap-old');
      assert.deepEqual([job ? (job.asked ? 'asked' : 'taken') : 'none', ctx.rec.delivery.busy()], [jobs, jobs === 'taken']);
      if (jobs === 'taken') {
        await until(() => relays().length === 1, 10_000, 'the token');
        assert.equal(infoOf(dir).capture_local, true);
      } else {
        ctx.rec.delivery.t.finishWaitMs = 100;
        await ctx.rec.delivery.look(c);
        await settled(ctx);
        assert.deepEqual([infoOf(dir).capture_local, relays(), did(c, 'shutdown')], [undefined, [], true]);
      }
    }
  });
}

test('a file that failed, of a call that waits for its streams, says nothing about its recording', async (t) => {
  for (const say of [(c) => c.fileFailed({ sessionId: 'cap-old' }), (c) => c.relayFailed({ sessionId: 'cap-old' })]) {
    const ctx = setup(t);
    const { dir } = stuck(ctx);
    const before = infoOf(dir);
    const c = listening(ctx);
    say(c);
    await tick(60);
    assert.deepEqual([infoOf(dir), relays()], [before, []]);
    await settled(ctx);
  }
});

test('offline or signed out for longer than it is asked about: the next recording\'s capture process still names its file', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 60 } });
  ctx.account.signedIn = false;
  const { dir } = unanswered(ctx);
  ctx.rec.resumeExportPolls();
  await until(() => ctx.rec.delivery.jobs.size === 1);
  await settled(ctx);
  assert.equal(infoOf(dir).capture_local, undefined);
  ctx.account.signedIn = true;
  const { c } = await record(ctx);
  await until(() => relays().includes('live-old'), 1000, 'the token for the old call');
  c.delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.video_id === 'm-old');
});

test('one capture process at a time: the next waits until the last one has ended', async (t) => {
  const alive = new Set();
  let most = 0;
  const { ensureInitialized, shutdown } = FakeCaptureClient.prototype;
  t.mock.method(FakeCaptureClient.prototype, 'ensureInitialized', function () { alive.add(this); most = Math.max(most, alive.size); return ensureInitialized.call(this); });
  t.mock.method(FakeCaptureClient.prototype, 'shutdown', async function () { await tick(50); alive.delete(this); return shutdown.call(this); });
  const ctx = setup(t, { listFails: true, sending: { lookEveryMs: 10, shutdownMs: 1000, finishWaitMs: 500 } });
  stuck(ctx, { noFile: true });
  ctx.rec.resumeExportPolls();
  await until(() => Boolean(ctx.rec.delivery.releasing), 1000);
  ctx.rec.delivery.schedule(0); // a timer, or news of a file, just then
  await until(() => FakeCaptureClient.instances.length > 2, 2000, 'it is asked again');
  await settled(ctx);
  assert.deepEqual([most, alive.size], [1, 0]);
});

test('the asking ends while its file is still being closed: the capture process stays until it is closed, or its time is up', async (t) => {
  for (const closes of [true, false]) {
    const ctx = setup(t, { sending: { finishWaitMs: 200 } });
    stuck(ctx, { info: OTHER, file: { stage: 'finalizing' } });
    const c = listening(ctx);
    FakeCaptureClient.files[0].owner = c;
    ctx.rec.delivery.expect('cap-old', { unsure: true, asked: true });
    await ctx.rec.delivery.look(c);
    ctx.rec.delivery.stopAsking('cap-old');
    await tick(60);
    assert.deepEqual([ctx.rec.delivery.jobs.size, ctx.rec.delivery.finishing(), did(c, 'shutdown')], [0, true, false]);
    if (closes) FakeCaptureClient.files[0].stage = 'awaiting_token';
    const began = performance.now();
    await settled(ctx);
    assert.ok(did(c, 'shutdown'));
    if (closes) assert.ok(performance.now() - began < 120, 'at the next list');
  }
});

test('a call no longer asked about holds no recording back once the list works again, while another file waits', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 80, lookEveryMs: 20 } });
  stuck(ctx, { info: OTHER, file: { stage: 'finalizing' } });
  const c = listening(ctx);
  FakeCaptureClient.files[0].owner = c;
  const d = ctx.rec.delivery;
  d.setJob('cap-other', { recordingId: 'live-other', state: 'waiting' }); // another call's file, on its way
  d.expect('cap-old', { unsure: true, asked: true });
  await d.look(c);
  FakeCaptureClient.listFails = true;
  await until(() => !d.jobs.has('cap-old'), 1000, 'the asking to end');
  assert.ok(d.kept, 'the other file keeps it');
  FakeCaptureClient.listFails = false;
  FakeCaptureClient.files.length = 0;
  assert.deepEqual([d.unlisted.size, d.startHeld()], [0, false]);
});

test('a call that may have a file, signed out: a whole list without it ends nothing', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 60 } });
  const { dir } = stuck(ctx, { noFile: true, info: { capture_local: true, capture_unsure: true }, exp: { stage: 'delivering', tracks: undefined } });
  ctx.account.signedIn = false;
  const c = listening(ctx);
  ctx.rec.delivery.expect('cap-old', { unsure: true });
  const before = infoOf(dir);
  for (let i = 0; i < 5; i += 1) {
    await ctx.rec.delivery.look(c);
    await tick(30);
  }
  assert.deepEqual([infoOf(dir), ctx.rec.delivery.jobs.has('cap-old')], [before, true]);
});

test('a call that was asked about and waits for its file now is waited for like any other', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 60 } });
  const d = ctx.rec.delivery;
  d.expect('cap-old', { unsure: true, asked: true });
  d.expect('cap-old', { unsure: false });
  await tick(150);
  const { asked, unsure, marked } = d.jobs.get('cap-old');
  assert.deepEqual([asked, unsure, marked, d.busy()], [false, false, false, true]);
});

test('a request without an answer is logged by its status or code only', async (t) => {
  const ctx = setup(t);
  const { id } = stuck(ctx);
  ctx.state.streamExport = () => { throw Object.assign(new Error('a private word'), { code: 'ECONNRESET' }); };
  await ctx.rec.checkExport(id);
  const { msg, level, ...rest } = ctx.logs.find((l) => l.msg === 'a request about a recording got no answer');
  assert.deepEqual([level, rest], ['warn', { meetingId: id, status: null, code: 'ECONNRESET' }]);
});

// ---- a call that failed on its streams, whose file is still on this computer

const NONE = [{ rtstream_id: 'rts-mic', side: 'me', state: 'none' }, { rtstream_id: 'rts-sys', side: 'them', state: 'none' }];
const PENDING = [{ rtstream_id: 'rts-mic', side: 'me', state: 'pending' }];
const failed = (exp, info = {}) => ({ exp: { status: 'failed', stage: undefined, since: undefined, tracks: undefined, at: new Date().toISOString(), ...exp }, info: { status: 'complete', ...info } });
const SILENT = failed({ reason: 'no_audio', source: 'mix', tracks: NONE });
const LATE = failed({ reason: 'timeout', source: 'mix', resume: { status: 'pending', stage: 'exporting', since: 1, tracks: PENDING } });
/** The file is still being closed by the capture process that runs: it is not one that a process left open. */
const stillOpen = () => Object.defineProperty(FakeCaptureClient.files[0], 'owner', { configurable: true, get: client });
const failures = (dir) => store.readJsonLines(path.join(dir, 'events.jsonl')).filter((e) => e.t === 'export_failed').length;

for (const [what, made] of [['had no sound', SILENT], ['ran out of time', LATE], ['ran out of time waiting for VideoDB\'s own export', failed({ reason: 'timeout' })]]) {
  test(`a call that failed because its streams ${what} is sent from its file after a launch, once`, async (t) => {
    const ctx = setup(t);
    const { dir } = stuck(ctx, made);
    ctx.rec.resumeExportPolls();
    await until(() => relays().length === 1, 1000, 'the token');
    assert.deepEqual([infoOf(dir).status, infoOf(dir).capture_local, infoOf(dir).export.status, infoOf(dir).export.stage], ['processing', true, 'pending', 'delivering']);
    client().delivered({ sessionId: 'cap-old', videoId: 'm-old' });
    await until(() => infoOf(dir).export.status === 'ready');
    await tick(100);
    assert.deepEqual([infoOf(dir).status, infoOf(dir).export.video_id, infoOf(dir).export.source, exported(dir).length, relays()], ['complete', 'm-old', 'file', 1, ['live-old']]);
    assert.deepEqual([ctx.state.renders.length, ctx.state.uploads.length], [0, 0], 'nothing is made from the streams');
  });
}

test('a failed call is taken up when another recording\'s capture process names its file', async (t) => {
  const ctx = setup(t);
  const { dir } = stuck(ctx, SILENT);
  const { c } = await record(ctx);
  await until(() => relays().includes('live-old'), 1000, 'the token for the old call');
  c.delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.video_id === 'm-old');
  assert.equal(ctx.rec.status, 'recording');
});

for (const [event, say] of Object.entries(SAYS)) {
  test(`${event} for a failed call only leads to a look at the list`, async (t) => {
    for (const [stage, taken] of [['awaiting_token', true], ['finalizing', false]]) {
      const ctx = setup(t, { listFails: true, sending: { finishWaitMs: 60_000 } });
      const { dir } = stuck(ctx, SILENT);
      const before = infoOf(dir);
      const c = listening(ctx);
      say(c);
      Object.assign(c.fileOf('cap-old'), { stage, durationSeconds: taken ? 10.2 : null });
      if (!taken) stillOpen();
      await tick(60);
      assert.deepEqual([infoOf(dir), relays(), ctx.rec.delivery.jobs.get('cap-old')?.asked], [before, [], true], 'the event alone takes nothing up');
      const lists = () => FakeCaptureClient.instances.flatMap((x) => x.calls.filter((y) => y[1] === 'listLocalRecordings')).length;
      const failed = lists();
      FakeCaptureClient.listFails = false;
      await until(() => lists() >= failed + 2, 5000, 'the list');
      await tick(20);
      assert.deepEqual([infoOf(dir).capture_local, relays().length, ctx.rec.delivery.jobs.has('cap-old')], taken ? [true, 1, true] : [undefined, 0, true]);
      FakeCaptureClient.files[0].stage = 'failed';
      await until(() => !ctx.rec.delivery.finishing(), 5000, 'its end: Quit waits for an open file'); // and so does the end of a test
    }
  });
}

test('a file that VideoDB has already is the recording of a failed call', async (t) => {
  const ctx = setup(t);
  const { dir } = stuck(ctx, { ...SILENT, file: { stage: 'complete', result: { videoId: 'm-old', playerUrl: 'https://console.videodb.io/player?url=old', streamUrl: 'https://stream.example/old.m3u8' } } });
  ctx.rec.resumeExportPolls();
  await until(() => infoOf(dir).export.status === 'ready');
  assert.deepEqual([infoOf(dir).export.video_id, infoOf(dir).export.source, relays()], ['m-old', 'file', []]);
});

const WAITED = failed({ reason: 'timeout' });
for (const [what, made] of [['no file', { noFile: true }], ['a file that was lost', { file: { stage: 'failed', durationSeconds: null } }], ['a file that failed for good', { file: { stage: 'failed', retryable: false } }]]) {
  test(`a call that waited for VideoDB's own export: its recording is made from the streams once the list has ${what}`, async (t) => {
    const ctx = setup(t);
    ctx.state.streamExport = 'ready';
    ctx.state.exportDurations = { 'rts-mic': 10, 'rts-sys': 10 };
    const { dir } = stuck(ctx, { ...WAITED, ...made });
    ctx.rec.resumeExportPolls();
    assert.deepEqual([infoOf(dir).export.status, ctx.state.exportCalls.length], ['failed', 0], 'its file is asked for first');
    await until(() => infoOf(dir).export.status === 'ready', 5000, 'the mixed recording');
    assert.deepEqual([infoOf(dir).export.source, infoOf(dir).capture_local, exported(dir).length, ctx.state.renders.length, relays()], ['mix', undefined, 1, 1, []]);
  });
}

test("a call that waited for VideoDB's own export stays failed while nobody can say whether it has a file", async (t) => {
  const ctx = setup(t, { listFails: true, sending: { finishWaitMs: 100 } });
  const { dir } = stuck(ctx, { ...WAITED, noFile: true });
  const before = infoOf(dir);
  ctx.rec.resumeExportPolls();
  await until(() => ctx.rec.delivery.jobs.size === 1);
  await until(() => !ctx.rec.delivery.jobs.size, 5000, 'the asking to end');
  assert.deepEqual([infoOf(dir), ctx.state.exportCalls.length], [before, 0]);
});

test('an answer that comes after a failed call was taken up changes nothing', async (t) => {
  const ctx = setup(t);
  const { id, dir } = stuck(ctx, LATE);
  const late = begun(ctx, id, dir);
  assert.equal(ctx.rec.claimFile('cap-old', 'ready'), true);
  const taken = infoOf(dir);
  await assert.rejects(late.commit({ status: 'pending', stage: 'exporting', since: 1, tracks: [{ ...PENDING[0], job_url: JOB }] }));
  await assert.rejects(async () => ctx.rec.recordingReady(id, { status: 'ready', source: 'mix', stream_url: 'https://stream.example/mix-1.m3u8' }, { job: late }));
  assert.throws(() => late.guard());
  assert.deepEqual(infoOf(dir), taken);
  assert.equal(taken.export.media_unknown, true);
});

for (const [what, answer, taken] of [
  ['VideoDB makes the export: the streams go on', () => ({ success: true, status: 'processing', data: { outputUrl: JOB } }), false],
  ['the connection breaks: the file is taken', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }, true],
]) {
  test(`a failed call opened, and its request runs while the list has its file: the answer comes first. ${what}`, async (t) => {
    const ctx = setup(t, { sending: { finishWaitMs: 60_000 } });
    const { id, dir } = stuck(ctx, LATE);
    const reply = Promise.withResolvers();
    ctx.state.streamExport = () => reply.promise.then(answer);
    await ctx.rec.recheckExport(id);
    await until(() => ctx.state.exportCalls.length === 1, 5000, 'the request');
    const c = listening(ctx);
    c.askToken(c.fileOf('cap-old'));
    await ctx.rec.delivery.look(c);
    assert.deepEqual([infoOf(dir).capture_local, relays()], [undefined, []]);
    reply.resolve();
    if (taken) await until(() => relays().length === 1, 5000, 'the token');
    else {
      await until(() => infoOf(dir).export.tracks?.[0].job_url === JOB, 5000, 'the job');
      await ctx.rec.delivery.look(c);
    }
    assert.deepEqual([infoOf(dir).capture_local, relays().length], taken ? [true, 1] : [undefined, 0]);
  });
}

for (const [what, made] of [
  ['there is no file', { noFile: true }],
  ['its file failed for good', { file: { stage: 'failed', retryable: false } }],
  ['its file was lost', { file: { stage: 'failed', durationSeconds: null } }],
  ['its file is still being closed', { file: { stage: 'finalizing', durationSeconds: null } }],
  ['it belongs to another account', OTHER],
]) {
  test(`a failed call stays exactly as it is when ${what}`, async (t) => {
    const ctx = setup(t, { sending: { finishWaitMs: 100 } });
    const { dir } = stuck(ctx, { ...SILENT, ...(made === OTHER ? { info: { ...SILENT.info, ...OTHER } } : made) });
    if (made.file?.stage === 'finalizing') stillOpen();
    const before = infoOf(dir);
    ctx.rec.resumeExportPolls();
    await until(() => ctx.rec.delivery.jobs.size === 1);
    await until(() => !ctx.rec.delivery.jobs.size, 2000, 'the asking to end');
    assert.deepEqual([infoOf(dir), relays(), failures(dir), waitingLines(ctx)], [before, [], 0, []]);
  });
}

test('a failed call whose file closes while it is asked about is taken up then', async (t) => {
  const ctx = setup(t, { sending: { finishWaitMs: 2000 } });
  const { dir } = stuck(ctx, { ...SILENT, file: { stage: 'finalizing', durationSeconds: null } });
  stillOpen();
  ctx.rec.resumeExportPolls();
  await until(() => client()?.calls.some((x) => x[1] === 'listLocalRecordings'), 1000, 'the list');
  await tick(60);
  assert.equal(infoOf(dir).export.status, 'failed');
  Object.assign(FakeCaptureClient.files[0], { stage: 'awaiting_token', durationSeconds: 10.2 });
  await until(() => relays().length === 1, 1000, 'the token');
  assert.equal(infoOf(dir).export.stage, 'delivering');
});

const resume = (exp) => failed({ reason: 'timeout', source: 'mix', resume: { status: 'pending', stage: 'exporting', since: 1, tracks: PENDING, ...exp } });
for (const [what, made] of [
  ['an export job may still answer', resume({ tracks: [{ ...PENDING[0], job_url: JOB }] })],
  ['a track was exported', resume({ tracks: [{ ...PENDING[0], state: 'ready', asset_id: 'a-1', duration: 10 }] })],
  ['the mix may still render', resume({ stage: 'mixing', render: { job_url: JOB, started_at: Date.now() } })],
  ['a video exists', failed({ reason: 'timeout', source: 'mix', video_id: 'm-1' })],
  ['its exported sound is in the account', failed({ reason: 'no_audio', source: 'mix', tracks: [{ ...PENDING[0], state: 'ready', asset_id: 'a-1', duration: 10 }] })],
  ['an earlier version kept no word of its mix', failed({ reason: 'timeout', source: 'mix' })],
  ['the mix failed', failed({ reason: 'mix_failed', source: 'mix', tracks: NONE })],
  ['its file was given up', failed({ reason: 'delivery_failed', source: 'file' })],
]) {
  test(`a failed call is not taken up when ${what}: it can't get two recordings`, async (t) => {
    const ctx = setup(t);
    const { dir } = stuck(ctx, made);
    const before = infoOf(dir);
    assert.equal(ctx.rec.claimFile('cap-old'), false);
    assert.deepEqual(infoOf(dir), before);
  });
}

test('a failed call from more than seven days ago is not asked about at a launch', async (t) => {
  const ctx = setup(t);
  const old = Date.now() - 8 * 86_400_000;
  stuck(ctx, { ...SILENT, info: { ...SILENT.info, started_at: new Date(old).toISOString(), ended_at: new Date(old + 10_000).toISOString() } });
  ctx.rec.resumeExportPolls();
  await tick(60);
  assert.deepEqual([ctx.rec.delivery.jobs.size, FakeCaptureClient.instances.length], [0, 0]);
});

test('while a failed call is asked about, Record, Quit and an update wait for nothing', async (t) => {
  const ctx = setup(t);
  stuck(ctx, { ...SILENT, noFile: true });
  ctx.rec.resumeExportPolls();
  await until(() => ctx.rec.delivery.jobs.size === 1);
  assert.deepEqual([ctx.rec.delivery.busy(), ctx.rec.snapshot().sending, ctx.rec.fileUnlisted(), ctx.rec.startable(), ctx.rec.holdsUpdate('quit'), ctx.rec.holdsUpdate('restart')], [false, null, false, true, [], []]);
});

test('a failed call that was taken up goes on after another launch: one recording', async (t) => {
  const first = setup(t);
  const { dir } = stuck(first, SILENT);
  first.rec.resumeExportPolls();
  await until(() => infoOf(dir).export.stage === 'delivering');
  await first.rec.shutdown();
  const ctx = setup(t, { dataDir: first.dataDir, keepCapture: true });
  ctx.rec.resumeExportPolls();
  await until(() => client().calls.some((x) => x[1] === 'relayRecording'), 1000, 'the token');
  client().delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.status === 'ready');
  await tick(60);
  assert.deepEqual([infoOf(dir).export.video_id, exported(dir).length], ['m-old', 1]);
});

test('a failed call opened while its file is found gets one recording', async (t) => {
  const ctx = setup(t);
  const { id, dir } = stuck(ctx, LATE);
  ctx.rec.resumeExportPolls();
  const opened = ctx.rec.recheckExport(id);
  await until(() => relays().length === 1, 2000, 'the token');
  await opened;
  client().delivered({ sessionId: 'cap-old', videoId: 'm-old' });
  await until(() => infoOf(dir).export.status === 'ready');
  await tick(100);
  assert.deepEqual([infoOf(dir).export.video_id, infoOf(dir).export.source, exported(dir).length, ctx.state.renders.length], ['m-old', 'file', 1, 0]);
});

for (const [name, exp, take] of [
  ['the file is taken up', {}, (rec) => rec.claimFile('cap-old')],
  ['the recording is made from the streams', { status: 'failed', reason: 'timeout', stage: undefined, tracks: undefined }, (rec, id) => rec.retryStreams(id)],
]) {
  test(`another call takes the folder just before ${name}: nothing of it is written there`, async (t) => {
    const ctx = setup(t);
    const { id, dir } = stuck(ctx, { exp });
    const other = `${JSON.stringify({ meeting_id: id, title: 'Another call', status: 'complete', started_at: '2026-01-01T10:10:00.000Z', capture_session_id: 'cap-of-another', export: { status: 'failed', reason: 'no_audio' } })}\n`;
    const locked = Gate.withMutation;
    let swapped = false;
    t.mock.method(Gate, 'withMutation', (at, ...rest) => {
      if (at === id && !swapped) {
        swapped = true;
        fs.renameSync(dir, path.join(ctx.dataDir, 'moved-away'));
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'info.json'), other);
      }
      return locked(at, ...rest);
    });
    assert.ok(!take(ctx.rec, id));
    assert.ok(swapped);
    assert.equal(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'), other);
    assert.deepEqual(fs.readdirSync(dir), ['info.json']);
  });

  test(`info.json is held when ${name}: the call stays as it was, and the next try does it`, async (t) => {
    const ctx = setup(t);
    const { id, dir } = stuck(ctx, { exp });
    const before = fs.readFileSync(path.join(dir, 'info.json'), 'utf8');
    const save = Gate.replace;
    const held = t.mock.method(Gate, 'replace', (c, file, ...rest) => {
      if (path.basename(file) === 'info.json') throw Object.assign(new Error('held'), { code: 'EBUSY' });
      return save(c, file, ...rest);
    });
    assert.ok(!take(ctx.rec, id));
    assert.ok(held.mock.callCount() > 0);
    assert.equal(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'), before);
    held.mock.restore();
    assert.equal(take(ctx.rec, id), true);
    assert.equal(infoOf(dir).export.status, 'pending');
  });
}
