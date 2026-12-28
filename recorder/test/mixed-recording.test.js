'use strict';

/**
 * The mixed recording in the recorder (recorder.js mixStep and the clip of a
 * mixed recording), with the fake VideoDB from helpers.js: each audio stream
 * exported, VideoDB's editor rendering them, and info.json's export record
 * as the contract the review page, the summary, share and the live feed read.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const store = require('../lib/store');
const P = require('../lib/paths');
const R = require('../lib/review');
const renderFixture = require('./review-fixture');
const MIX = require('../lib/mix');
const { loadSettings } = require('../lib/settings');
const { atLaunch, fakeSdk, FakeCaptureClient, httpError, mockClock, tick, until, useMeetingsDir } = require('./helpers');

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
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

function setup({ sdkOverrides, timing, dataDir: reuse } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-mix-'));
  const meetingsDir = useMeetingsDir(path.join(dataDir, 'Call.md'));
  const { sdk, state, conn } = fakeSdk(sdkOverrides);
  const logs = [];
  const notes = [];
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir,
    sdk,
    CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(path.join(dataDir, 'settings.json')),
    patchSettings: () => {},
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state: () => {}, pill: () => {}, flash: () => {}, caption: () => {} },
    notify: (n) => notes.push(n),
    openExternal: () => {},
    openReview: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform: 'darwin',
    arch: 'arm64',
    timing: { ...FAST, ...(timing || {}) },
  });
  assert.equal(rec.paths.meetings, meetingsDir, 'tests never write to the real ~/Call.md');
  clearInterval(rec.ticker);
  atLaunch(rec);
  return { rec, dataDir, state, conn, logs, notes };
}

const infoOf = (dir) => store.readJson(path.join(dir, 'info.json'));
const eventsIn = (dir) => store.readJsonLines(path.join(dir, 'events.jsonl'));
const audioTracks = (body) => body.timeline.tracks.filter((t) => t.clips[0].asset.type === 'audio');
const readyTrack = (side, id, duration) => ({ rtstream_id: id, side, created_at: 1, state: 'ready', asset_id: `a-${id}`, duration, start_ms: null, fields: ['duration', 'name', 'videoId'] });

/**
 * A finished meeting written straight into the meetings folder, as a stopped
 * recording leaves it: info.json, events.jsonl, summary.md and coach-review.md.
 * events: (t) => [...], where t(sec) is the epoch ms that far into the meeting.
 */
function pastMeeting(ctx, { id, endedAgoMs = 10 * MIN, lengthSec = 600, events = () => [], exp = { status: 'pending' }, info = {} }) {
  const dir = P.meetingDir(ctx.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const ended = Date.now() - endedAgoMs;
  const started = ended - lengthSec * 1000;
  const t = (sec) => started + sec * 1000;
  store.writeJson(path.join(dir, 'info.json'), {
    meeting_id: id,
    title: 'Weekly sync',
    status: exp.status === 'pending' ? 'processing' : 'complete',
    started_at: new Date(started).toISOString(),
    ended_at: new Date(ended).toISOString(),
    duration_sec: lengthSec,
    collection_id: 'c-1',
    page_owner: 'owner-a', media_owner: 'owner-a',
    capture_session_id: 'cap-1',
    rtstreams: { me: 'rts-mic', them: 'rts-sys' },
    watchers: [],
    clips: [],
    export: exp,
    ...info,
  });
  for (const e of [{ t: 'started', ts: started, started_at: new Date(started).toISOString() }, ...events(t), { t: 'ended', ts: ended + 30, reason: 'user', duration_sec: lengthSec }]) {
    store.appendJsonLine(path.join(dir, 'events.jsonl'), e);
  }
  fs.writeFileSync(path.join(dir, 'summary.md'), `# Weekly sync\n\n**Date:** 2026-11-03\n**Duration:** 10m\n\n## Overview\n\nNot written yet.\n`);
  R.writeReview(dir);
  return { id, dir, started, ended, t };
}

// ---------------------------------------------------------------- the whole way

test('an audio-only call gets one mixed recording link: both streams exported, rendered over the card, and the link reaches info.json, summary.md, the review page, share and the live feed (MIX-01, MIX-02, MIX-03)', async () => {
  const ctx = setup();
  ctx.rec.start({ title: 'Pricing call' });
  await ctx.rec.startPromise;
  await tick(30);
  const m = ctx.rec.m;
  m.sockets.me.push({ channel: 'transcript', data: { text: 'What does pricing look like for ten people?', is_final: true, start: Date.now() - 3000, end: Date.now() - 1000 } });
  await tick(30);
  await ctx.rec.stop();
  // VideoDB is still finishing the recordings for a while after the stop.
  await until(() => ctx.state.exportCalls.length >= 4, 1000, 'two looks at each stream');
  assert.equal(ctx.state.renders.length, 0, 'nothing is rendered before both streams are exported');
  assert.equal(infoOf(m.dir).export.stage, 'exporting');
  const info = infoOf(m.dir);
  const lengthSec = (Date.parse(info.ended_at) - Date.parse(info.started_at)) / 1000;
  ctx.state.exportDurations = { 'rts-mic': lengthSec, 'rts-sys': lengthSec };
  ctx.state.streamExport = 'ready';
  await until(() => infoOf(m.dir).export.status === 'ready', 2000, 'the mixed recording');

  assert.ok(ctx.state.exportCalls.every((c) => c.poll && c.poll.wait === false), "the SDK's own client, without its wait");
  assert.equal(ctx.state.renders.length, 1);
  assert.deepEqual(ctx.state.renders[0].poll, { wait: false });
  const body = ctx.state.renders[0].body;
  assert.equal(body.timeline.background, '#0E1014');
  assert.equal(body.timeline.resolution, '1280x720');
  assert.deepEqual(audioTracks(body).map((t) => t.clips[0].asset.id), ['a-rts-mic', 'a-rts-sys']);
  assert.deepEqual(MIX.textsOf(body).slice(0, 2), ['Call.md', 'Pricing call']);

  const exp = infoOf(m.dir).export;
  assert.equal(exp.source, 'mix');
  assert.match(exp.player_url, /^https:\/\/console\.videodb\.io\/player\?url=mix-1$/);
  assert.match(exp.stream_url, /mix-1\.m3u8$/);
  assert.ok(Math.abs(exp.length_sec - lengthSec) < 0.01);
  assert.deepEqual(exp.tracks.map((t) => [t.rtstream_id, t.side, t.state, t.asset_id]), [
    ['rts-mic', 'me', 'ready', 'a-rts-mic'],
    ['rts-sys', 'them', 'ready', 'a-rts-sys'],
  ]);
  assert.equal(infoOf(m.dir).status, 'complete');
  const exported = eventsIn(m.dir).filter((e) => e.t === 'exported');
  assert.equal(exported.length, 1);
  assert.deepEqual([exported[0].source, exported[0].player_url, exported[0].video_id], ['mix', exp.player_url, undefined]);
  assert.match(fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8'), /^\*\*Recording:\*\* \[Watch the recording\]\(https:\/\/console\.videodb\.io\/player\?url=mix-1\)$/m);
  const page = renderFixture(R.buildReview(R.loadMeeting(m.dir)));
  assert.match(page, /Listen to the recording/);
  assert.ok(page.includes(exp.player_url));
  const share = await ctx.rec.share({ meeting: m.id });
  assert.equal(share.ok, true);
  assert.equal(share.recording.player_url, exp.player_url);

  // One line per track in the log: ids, lengths, the reading chosen and the answer's field names. Never what was said.
  const lines = ctx.logs.filter((l) => l.msg === 'mix track');
  assert.deepEqual(lines.map((l) => [l.rtstream, l.asset, l.side]), [
    ['rts-mic', 'a-rts-mic', 'me'],
    ['rts-sys', 'a-rts-sys', 'them'],
  ]);
  for (const l of lines) {
    assert.deepEqual(Object.keys(l).sort(), ['anchor', 'asset', 'chosen', 'duration', 'expected_concat', 'expected_gaps', 'fields', 'level', 'meetingId', 'msg', 'pieces', 'rtstream', 'side']);
    assert.deepEqual(l.fields, ['duration', 'name', 'videoId']);
  }
  assert.ok(!JSON.stringify(ctx.logs).includes('pricing look like'), 'no transcript text in the log');
  assert.ok(ctx.logs.some((l) => l.msg === 'recording ready' && l.source === 'mix'));
  await ctx.rec.shutdown();
});

test("VideoDB's own export still wins when it comes, even while the mix is being rendered (MIX-16)", async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 }, renderResult: 'processing' } });
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  assert.deepEqual(await ctx.rec.checkExport(mt.id), { status: 'pending', stage: 'mixing' });
  assert.equal(infoOf(mt.dir).export.render.job_url, 'https://api.example/async-response/render-1');
  ctx.state.exported = true;
  const exp = await ctx.rec.checkExport(mt.id);
  assert.deepEqual([exp.status, exp.video_id, exp.source], ['ready', 'm-video', undefined]);
  assert.equal(eventsIn(mt.dir).filter((e) => e.t === 'exported')[0].video_id, 'm-video');
  await ctx.rec.shutdown();
});

// ---------------------------------------------------------------- what VideoDB answers

test('a stream that recorded nothing is left out of the mix; with no audio on either side the recording is failed and nothing is rendered (MIX-04, REC-105)', async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600 }, exportPlan: { 'rts-sys': ['none'] } } });
  const one = pastMeeting(ctx, { id: '2026-11-03-1000-one-side' });
  await ctx.rec.checkExport(one.id);
  await ctx.rec.checkExport(one.id);
  assert.equal(infoOf(one.dir).export.status, 'ready');
  assert.deepEqual(audioTracks(ctx.state.renders[0].body).map((t) => t.clips[0].asset.id), ['a-rts-mic']);
  assert.deepEqual(infoOf(one.dir).export.tracks.map((t) => t.state), ['ready', 'none']);

  ctx.state.streamExport = 'none';
  const none = pastMeeting(ctx, { id: '2026-11-03-1100-nothing' });
  const r = await ctx.rec.checkExport(none.id);
  assert.deepEqual([r.status, r.reason, r.source], ['failed', 'no_audio', 'mix']);
  assert.equal(ctx.state.renders.length, 1, 'nothing more rendered');
  assert.equal(eventsIn(none.dir).filter((e) => e.t === 'export_failed').length, 1);
  const share = await ctx.rec.share({ meeting: none.id });
  assert.deepEqual([share.ok, share.status], [false, 'failed']);
  assert.match(share.message, /could not prepare the recording/);
  assert.match(renderFixture(R.buildReview(R.loadMeeting(none.dir))), /The recording could not be prepared\./);
  await ctx.rec.shutdown();
});

test('an export answer without a length gets it from the asset, and a stream whose export keeps failing is left out after five tries', async () => {
  const ctx = setup({
    sdkOverrides: {
      exportPlan: { 'rts-mic': [{ success: true, data: { videoId: 'a-rts-mic', name: 'mic - Recording' } }] },
      audioLengths: { 'a-rts-mic': 600 },
      streamExport: (id) => {
        throw httpError(400, 'Invalid stream ' + id);
      },
    },
  });
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  for (let i = 0; i < 5; i += 1) await ctx.rec.checkExport(mt.id);
  const exp = infoOf(mt.dir).export;
  assert.deepEqual(exp.tracks.map((t) => [t.rtstream_id, t.state, t.duration || null]), [
    ['rts-mic', 'ready', 600],
    ['rts-sys', 'none', null],
  ]);
  assert.equal(exp.stage, 'mixing');
  assert.equal(ctx.logs.filter((l) => l.msg === 'a recording export failed').length, 5);
  await ctx.rec.shutdown();
});

test('a render that fails is tried once more; a second failure marks the mix failed, and the next launch does not try again (MIX-05)', async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 }, renderResult: (url) => (url.endsWith('render-1') ? 'failed' : 'done') } });
  const once = pastMeeting(ctx, { id: '2026-11-03-1000-once' });
  ctx.rec.pollExport(once.id);
  await until(() => infoOf(once.dir).export.status === 'ready', 2000, 'the second render');
  assert.equal(ctx.state.renders.length, 2);
  assert.match(infoOf(once.dir).export.player_url, /mix-2$/);

  ctx.state.renderResult = 'failed';
  const twice = pastMeeting(ctx, { id: '2026-11-03-1100-twice' });
  ctx.rec.pollExport(twice.id);
  await until(() => !ctx.rec.exportPolls.has(twice.id), 2000, 'the poll to stop');
  assert.deepEqual([infoOf(twice.dir).export.status, infoOf(twice.dir).export.reason, infoOf(twice.dir).export.source], ['failed', 'mix_failed', 'mix']);
  assert.equal(ctx.state.renders.length, 4);
  await ctx.rec.shutdown();

  const again = setup({ dataDir: ctx.dataDir });
  again.rec.resumeExportPolls();
  assert.equal(again.rec.exportPolls.has(twice.id), false);
  assert.equal(infoOf(twice.dir).export.reason, 'mix_failed');
  await again.rec.shutdown();
});

test('a render VideoDB refuses to start counts as a failed try; one it cannot be reached for is started again on the next check', async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 } } });
  ctx.state.renderStarts = [Object.assign(new Error('VideoDB Error: Request failed'), { cause: 'getaddrinfo ENOTFOUND api.videodb.io' }), httpError(400, 'Invalid timeline.'), 'job'];
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  assert.deepEqual(await ctx.rec.checkExport(mt.id), { status: 'pending', stage: 'exporting' });
  assert.equal(infoOf(mt.dir).export.renders, undefined, 'not reachable is not a failed try');
  assert.deepEqual(await ctx.rec.checkExport(mt.id), { status: 'pending', stage: 'mixing' });
  assert.equal(infoOf(mt.dir).export.renders, 2);
  assert.equal((await ctx.rec.checkExport(mt.id)).status, 'ready');
  await ctx.rec.shutdown();
});

test('out of credits while exporting or rendering: the Add credits state shows, nothing counts as failed, and the mix carries on after (MIX-14)', async () => {
  const credit = () => httpError(402, 'Insufficient credit balance.');
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 }, renderStarts: [credit()] } });
  ctx.state.fail.exportStream = [credit()];
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  assert.equal(await ctx.rec.checkExport(mt.id), null);
  assert.equal(ctx.rec.account.status, 'insufficient_credit');
  assert.ok(ctx.notes.some((n) => /^Out of VideoDB credits\./.test(n.body)));
  assert.equal(await ctx.rec.checkExport(mt.id), null, 'the render start is out of credit too');
  assert.equal(infoOf(mt.dir).export.stage, 'exporting');
  assert.deepEqual(await ctx.rec.checkExport(mt.id), { status: 'pending', stage: 'mixing' });
  assert.equal(infoOf(mt.dir).export.renders, 1);
  await ctx.rec.shutdown();
});

// ---------------------------------------------------------------- restarts and the poll

test('a restart mid-mix picks up the render job saved in info.json, without rendering again (MIX-06)', async () => {
  const ctx = setup();
  const job = 'https://api.example/async-response/render-7';
  const mt = pastMeeting(ctx, {
    id: '2026-11-03-1000-weekly-sync',
    exp: { status: 'pending', stage: 'mixing', since: Date.now() - 2 * MIN, tracks: [readyTrack('me', 'rts-mic', 600), readyTrack('them', 'rts-sys', 600)], renders: 1, render: { job_url: job, started_at: Date.now() - MIN, length_sec: 600 } },
  });
  ctx.rec.resumeExportPolls();
  await until(() => infoOf(mt.dir).export.status === 'ready', 2000, 'the render picked up');
  assert.equal(ctx.state.renders.length, 0);
  assert.equal(ctx.state.renderPolls[0].url, job);
  assert.deepEqual([infoOf(mt.dir).export.player_url, infoOf(mt.dir).export.length_sec], ['https://console.videodb.io/player?url=mix-7', 600]);
  await ctx.rec.shutdown();
});

test('one look at a time per meeting: the poll, the review page and share asking at once export each stream once (MIX-15)', async () => {
  const ctx = setup({ sdkOverrides: { exportDurations: { 'rts-mic': 600, 'rts-sys': 600 } } });
  ctx.state.streamExport = (id) => new Promise((resolve) => setTimeout(() => resolve({ success: true, data: { videoId: `a-${id}`, duration: 600 } }), 30));
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  const answers = await Promise.all([ctx.rec.checkExport(mt.id), ctx.rec.checkExport(mt.id), ctx.rec.recheckExport(mt.id), ctx.rec.share({ meeting: mt.id })]);
  assert.equal(ctx.state.exportCalls.length, 2);
  assert.equal(ctx.state.renders.length, 1);
  assert.equal(answers[0], answers[1]);
  await ctx.rec.shutdown();
});

test('a step that lands after the recording was marked failed does not undo it', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const ctx = setup({ sdkOverrides: { streamExport: async () => gate.then(() => ({ success: true, data: { videoId: 'a-x', duration: 600 } })) } });
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  const look = ctx.rec.checkExport(mt.id);
  await tick(10);
  ctx.rec.exportFailed(mt.id, 'failed');
  release();
  assert.equal((await look).status, 'failed', 'the record as it is now, so the poll stops');
  assert.deepEqual([infoOf(mt.dir).export.status, infoOf(mt.dir).export.reason], ['failed', 'failed']);
  assert.equal(ctx.state.renders.length, 0);
  await ctx.rec.shutdown();
});

test('the poll keeps waiting while VideoDB renders the mix, past its hour, and gives up on a render older than two hours (MIX-07)', async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 }, renderResult: 'processing' }, timing: { exportGiveUpMs: 30 } });
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync' });
  ctx.rec.pollExport(mt.id);
  await until(() => infoOf(mt.dir).export.stage === 'mixing', 1000, 'the render');
  await tick(150);
  assert.ok(ctx.rec.exportPolls.has(mt.id), 'still waiting for the render');
  assert.equal(infoOf(mt.dir).export.status, 'pending');
  ctx.state.renderResult = 'done';
  await until(() => infoOf(mt.dir).export.status === 'ready', 1000, 'the mixed recording');
  await ctx.rec.shutdown();

  const slow = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 }, renderResult: 'processing' }, timing: { exportGiveUpMs: 30, mixRenderWaitMs: 60 } });
  const st = pastMeeting(slow, { id: '2026-11-03-1100-slow' });
  slow.rec.pollExport(st.id);
  await until(() => !slow.rec.exportPolls.has(st.id), 2000, 'the poll to give up');
  assert.deepEqual([infoOf(st.dir).export.status, infoOf(st.dir).export.reason, infoOf(st.dir).export.source], ['failed', 'timeout', 'mix']);
  await slow.rec.shutdown();
});

test('meetings from the past week without a link get the mixed recording at launch, once; older ones and ones whose mix failed are left alone (MIX-08)', async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 } } });
  const timedOut = pastMeeting(ctx, { id: '2026-11-01-1000-gave-up', endedAgoMs: 2 * DAY, exp: { status: 'failed', reason: 'timeout', at: new Date().toISOString() } });
  const pending = pastMeeting(ctx, { id: '2026-10-31-1000-pending', endedAgoMs: 3 * DAY });
  const old = pastMeeting(ctx, { id: '2026-10-24-1000-old', endedAgoMs: 10 * DAY, exp: { status: 'failed', reason: 'timeout', at: new Date().toISOString() } });
  const oldPending = pastMeeting(ctx, { id: '2026-10-23-1000-old-pending', endedAgoMs: 11 * DAY });
  const mixFailed = pastMeeting(ctx, { id: '2026-11-02-1000-mix-failed', endedAgoMs: DAY, exp: { status: 'failed', reason: 'mix_failed', at: new Date().toISOString(), source: 'mix' } });
  const mixTimedOut = pastMeeting(ctx, { id: '2026-11-02-1100-mix-timeout', endedAgoMs: DAY, exp: { status: 'failed', reason: 'timeout', at: new Date().toISOString(), source: 'mix' } });
  const before = Date.now();
  ctx.rec.resumeExportPolls();
  const reopened = infoOf(timedOut.dir);
  assert.deepEqual([reopened.export.status, reopened.status], ['pending', 'processing']);
  assert.ok(reopened.export.since >= before);
  const page = renderFixture(R.buildReview(R.loadMeeting(timedOut.dir)));
  assert.match(page, /Processing the recording/, 'the page says the recording is on its way, two days later');
  assert.match(page, /http-equiv="refresh"/);
  assert.deepEqual([...ctx.rec.exportPolls.keys()].sort(), [pending.id, timedOut.id, oldPending.id].sort());
  assert.equal(ctx.rec.exportPolls.get(oldPending.id).mix, false, 'older meetings only look for an existing export');
  await until(() => infoOf(timedOut.dir).export.status === 'ready' && infoOf(pending.dir).export.status === 'ready', 2000, 'both links');
  await until(() => infoOf(oldPending.dir).export.status === 'failed', 1000, 'the old pending one given up');
  assert.equal(infoOf(oldPending.dir).export.reason, 'timeout');
  assert.equal(infoOf(oldPending.dir).export.source, undefined, 'an old meeting is not mixed');
  assert.equal(ctx.state.renders.length, 2);
  assert.deepEqual(infoOf(old.dir).export.reason, 'timeout');
  assert.deepEqual(infoOf(mixFailed.dir).export.reason, 'mix_failed');
  assert.deepEqual(infoOf(mixTimedOut.dir).export, { status: 'failed', reason: 'timeout', at: infoOf(mixTimedOut.dir).export.at, source: 'mix' });
  assert.match(renderFixture(R.buildReview(R.loadMeeting(timedOut.dir))), /Listen to the recording/);
  await ctx.rec.shutdown();
});

for (const failFirstWrite of [false, true]) {
  test(`repairing an eight-day-old player never starts media work${failFirstWrite ? ' after a failed write' : ''}`, async (t) => {
    const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 } } });
    const { rec, state } = ctx;
    t.after(() => rec.shutdown());
    const { id, dir } = pastMeeting(ctx, {
      id: '2026-10-23-1000-old-player',
      endedAgoMs: 8 * DAY,
      exp: { status: 'ready', player_url: 'http://console.videodb.io/player?url=legacy' },
    });
    const file = path.join(dir, 'info.json');
    const write = store.writeJson;
    let writes = 0;
    t.mock.method(store, 'writeJson', (dest, ...args) => {
      if (dest === file && ++writes === 1 && failFirstWrite) throw new Error('disk full');
      return write(dest, ...args);
    });
    const save = t.mock.method(rec, 'saveVideo');
    rec.resumeExportPolls();
    assert.equal(writes, 1);
    assert.deepEqual(rec.notReady(), [id]);
    await until(() => !rec.exportPolls.has(id) && !rec.savePolls.has(id), 1000, 'the last server check');
    assert.deepEqual([state.exportCalls.length, state.renders.length, save.mock.callCount()], [0, 0, 0]);
    assert.deepEqual([state.downloads.length, state.uploads.length], [0, 0]);
    assert.equal(infoOf(dir).export.reason, 'timeout');
    assert.deepEqual(rec.notReady(), []);
  });
}

test('Review last call takes up a mix that ran out of time, but never one that failed', async () => {
  const ctx = setup({ sdkOverrides: { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 } } });
  const timedOut = pastMeeting(ctx, { id: '2026-11-03-0900-timed-out', exp: { status: 'failed', reason: 'timeout', at: new Date().toISOString(), source: 'mix' } });
  const failed = pastMeeting(ctx, { id: '2026-11-03-1000-failed', exp: { status: 'failed', reason: 'mix_failed', at: new Date().toISOString(), source: 'mix' } });
  await ctx.rec.review(failed.id, { open: false });
  assert.equal(ctx.rec.exportPolls.has(failed.id), false);
  assert.equal(infoOf(failed.dir).export.reason, 'mix_failed');
  await ctx.rec.review(timedOut.id, { open: false });
  assert.ok(ctx.rec.exportPolls.has(timedOut.id));
  await until(() => infoOf(timedOut.dir).export.status === 'ready', 2000, 'the mixed recording');
  await ctx.rec.shutdown();
});

// ---------------------------------------------------------------- clips

test('a clip of a mixed recording is rendered from the same tracks, trimmed to the moment, with paused time left out (MIX-09)', async () => {
  const ctx = setup({ sdkOverrides: { renderStart: 'done' } });
  const mt = pastMeeting(ctx, {
    id: '2026-11-03-1000-weekly-sync',
    events: (t) => [
      { t: 'paused', ts: t(30) },
      { t: 'resumed', ts: t(40) },
    ],
    exp: { status: 'ready', source: 'mix', stream_url: 'https://stream.example/mix-0.m3u8', player_url: 'https://console.videodb.io/player?url=mix-0', length_sec: 590, tracks: [readyTrack('me', 'rts-mic', 600), readyTrack('them', 'rts-sys', 600)] },
  });
  const r = await ctx.rec.clip({ meeting: mt.id, start: '01:00', end: '02:00', title: 'Pricing' });
  assert.equal(r.ok, true);
  assert.deepEqual([r.start, r.end, r.title, r.player_url], ['01:00', '02:00', 'Pricing', 'https://console.videodb.io/player?url=mix-1']);
  const body = ctx.state.renders[0].body;
  for (const t of audioTracks(body)) assert.deepEqual(t.clips.map((c) => [c.start, c.duration, c.asset.start]), [[0, 60, 60]], 'wall 1:00 is 0:50 in the recording, and the asset keeps the pause as a gap');
  assert.ok(body.timeline.tracks.filter((t) => t.clips[0].asset.type === 'text').every((t) => t.clips[0].duration === 60));
  assert.deepEqual(infoOf(mt.dir).clips.map((c) => [c.start, c.end, c.player_url]), [['01:00', '02:00', 'https://console.videodb.io/player?url=mix-1']]);
  // Past the end, it is kept inside the recording, as clips of VideoDB's own export are (REC-156).
  const late = await ctx.rec.clip({ meeting: mt.id, start: '20:00', end: '21:00' });
  assert.equal(late.ok, true);
  for (const t of audioTracks(ctx.state.renders[1].body)) assert.deepEqual(t.clips.map((c) => [c.start, c.duration, c.asset.start]), [[0, 1, 599]]);
  await ctx.rec.shutdown();
});

test('a clip still being made after the wait is said plainly, kept with its job, and asking again picks that job up (MIX-10)', async () => {
  const ctx = setup({ sdkOverrides: { renderResult: 'processing' }, timing: { clipWaitMs: 40 } });
  const mt = pastMeeting(ctx, {
    id: '2026-11-03-1000-weekly-sync',
    exp: { status: 'ready', source: 'mix', stream_url: 'https://stream.example/mix-0.m3u8', player_url: 'https://console.videodb.io/player?url=mix-0', length_sec: 600, tracks: [readyTrack('me', 'rts-mic', 600), readyTrack('them', 'rts-sys', 600)] },
  });
  const first = await ctx.rec.clip({ meeting: mt.id, start: '00:10', end: '00:40', title: 'Intro' });
  assert.deepEqual([first.ok, first.status], [false, 'pending']);
  assert.equal(first.message, 'The clip is still being made on VideoDB. Ask for the same clip again in a minute to get its link.');
  assert.deepEqual(infoOf(mt.dir).clips.map((c) => [c.status, c.job_url, c.title]), [['rendering', 'https://api.example/async-response/render-1', 'Intro']]);
  ctx.state.renderResult = 'done';
  const second = await ctx.rec.clip({ meeting: mt.id, start: '00:10', end: '00:40' });
  assert.equal(second.ok, true);
  assert.equal(ctx.state.renders.length, 1, 'the same job, not a second render');
  assert.deepEqual(infoOf(mt.dir).clips.map((c) => [c.status, c.title, c.player_url]), [[undefined, 'Intro', 'https://console.videodb.io/player?url=mix-1']]);
  ctx.state.renderResult = 'failed';
  const broken = await ctx.rec.clip({ meeting: mt.id, start: '01:10', end: '01:40' });
  assert.deepEqual(broken, { ok: false, status: 'failed', message: 'VideoDB could not make the clip. Try again.' });
  assert.equal(infoOf(mt.dir).clips.length, 1);
  await ctx.rec.shutdown();
});

// ---------------------------------------------------------------- the recorder's own records

test("a capture restart during a call is written so the mix reads two capture runs, the second from when the new capture began (MIX-11)", async () => {
  const ctx = setup();
  ctx.rec.start({ title: 'Restart call' });
  await ctx.rec.startPromise;
  await tick(30);
  const m = ctx.rec.m;
  await ctx.rec.setMuted('me', true);
  FakeCaptureClient.instances[0].crash();
  await until(() => FakeCaptureClient.instances.length === 2 && !m.captureDown, 1000, 'the restarted capture');
  await tick(20);
  await ctx.rec.stop();
  const events = eventsIn(m.dir);
  const info = infoOf(m.dir);
  const runs = MIX.captureRuns(events, Date.parse(info.started_at), Date.parse(info.ended_at));
  assert.equal(runs.length, 2);
  assert.ok(runs[1].from > runs[0].to);
  const notices = events.filter((e) => e.t === 'notice').map((e) => e.message);
  assert.ok(notices.indexOf(MIX.CAPTURE_DOWN_NOTICE) < notices.indexOf(MIX.CAPTURE_UP_NOTICE));
  await ctx.rec.shutdown();
});

// ------------------------------------------- the recording as a video in the account (VID-01 to VID-14)

const BOTH_READY = { streamExport: 'ready', exportDurations: { 'rts-mic': 600, 'rts-sys': 600 } };
const saveOf = (mt) => infoOf(mt.dir).export.save || {};
const pageOf = (mt) => renderFixture(R.buildReview(R.loadMeeting(mt.dir)));

/** A past meeting taken to its mixed recording link: the streams are exported and the render started, then the render is asked about. */
async function mixed(ctx, opts = {}) {
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-weekly-sync', ...opts });
  await ctx.rec.checkExport(mt.id);
  assert.equal((await ctx.rec.checkExport(mt.id)).status, 'ready');
  return mt;
}

test('a mixed recording is saved as a video in the account: a file of the render, then that file taken in, and the review page gains Ask ChatGPT (VID-01, VID-02, VID-03)', async () => {
  const ctx = setup({ sdkOverrides: { ...BOTH_READY, downloadResult: 'processing' } });
  const mt = await mixed(ctx);
  // The link is ready at once and does not wait for the video.
  const link = infoOf(mt.dir).export.player_url;
  assert.equal(link, 'https://console.videodb.io/player?url=mix-1');
  await until(() => saveOf(mt).stage === 'file', 2000, 'the file job');
  assert.deepEqual(ctx.state.downloads.map((d) => [d.body, d.poll]), [[{ stream_url: 'https://stream.example/mix-1.m3u8' }, { wait: false }]]);
  assert.equal(saveOf(mt).job_url, 'https://api.example/async-response/download-1');
  assert.equal(infoOf(mt.dir).export.video_id, undefined);
  assert.doesNotMatch(pageOf(mt), /chatgpt\.com/);

  ctx.state.downloadResult = 'done';
  await until(() => saveOf(mt).status === 'done', 2000, 'the saved video');
  const mixedInfo = infoOf(mt.dir);
  assert.deepEqual(ctx.state.uploads.map((u) => [u.collectionId, u.body, u.poll]), [
    ['c-1', {
      url: 'https://files.example/mix-1.mp4',
      name: 'Weekly sync',
      description: 'Recorded with Call.md. Meeting 2026-11-03-1000-weekly-sync.',
      media_type: 'video',
      metadata: { capture_session_id: mixedInfo.capture_session_id, recording_started_at: mixedInfo.started_at },
    }, { wait: false }],
  ]);
  const exp = infoOf(mt.dir).export;
  // Still the mixed recording, with the same link; it only gained the video's id.
  assert.deepEqual([exp.status, exp.source, exp.player_url, exp.stream_url, exp.video_id], ['ready', 'mix', link, 'https://stream.example/mix-1.m3u8', 'm-mix-1']);
  assert.deepEqual(Object.keys(exp.save).sort(), ['at', 'status']);
  assert.equal(ctx.state.downloads.length, 1);
  assert.equal(ctx.state.uploads.length, 1);
  // The review page was written again: the same Listen link, and now Ask ChatGPT names the video.
  const page = pageOf(mt);
  assert.match(page, /href="https:\/\/console\.videodb\.io\/player\?url=mix-1"/);
  const ask = /<a class="btn btn-app" href="(https:\/\/chatgpt\.com\/\?q=[^"]+)"/.exec(page);
  assert.ok(ask, 'the page offers ChatGPT');
  assert.match(decodeURIComponent(ask[1]), /It is in my VideoDB account as video m-mix-1\./);
  // Share and clip go on using the mixed recording.
  const share = await ctx.rec.share({ meeting: mt.id });
  assert.deepEqual([share.ok, share.recording.player_url], [true, link]);
  assert.ok(ctx.logs.some((l) => l.msg === 'the recording is saved as a video' && l.video_id === 'm-mix-1'));
  await ctx.rec.shutdown();
});

test('while the video is being saved the review page keeps looking for it, for fifteen minutes at most (VID-04)', async () => {
  const ctx = setup({ sdkOverrides: { ...BOTH_READY, uploadResult: 'processing' } });
  const mt = await mixed(ctx);
  await until(() => saveOf(mt).stage === 'video', 2000, 'the upload job');
  const raw = R.loadMeeting(mt.dir);
  const since = raw.info.export.save.since;
  const at = (ms) => R.buildReview(raw, { now: since + ms });
  assert.deepEqual([at(1000).pending.video, at(1000).refresh, at(1000).waitUntil.video], [true, true, since + R.VIDEO_WAIT_MS]);
  assert.equal(R.VIDEO_WAIT_MS, 15 * MIN);
  assert.deepEqual([at(16 * MIN).pending.video, at(16 * MIN).waitUntil.video], [false, null]);
  // Saved, failed, or a recording with nothing to save: the page does not wait.
  const done = R.loadMeeting(mt.dir);
  done.info.export = { ...done.info.export, video_id: 'm-mix-1', save: { status: 'done', at: 'x' } };
  assert.equal(R.buildReview(done, { now: since + 1000 }).pending.video, false);
  const failed = R.loadMeeting(mt.dir);
  failed.info.export = { ...failed.info.export, save: { status: 'failed', reason: 'failed', at: 'x' } };
  assert.equal(R.buildReview(failed, { now: since + 1000 }).pending.video, false);
  const old = R.loadMeeting(mt.dir);
  delete old.info.export.save;
  assert.equal(R.buildReview(old, { now: since + 1000 }).pending.video, false);
  await ctx.rec.shutdown();
});

test('a restart goes on from the job it was following and saves nothing twice (VID-05)', async () => {
  // Closed while VideoDB was taking the file in.
  const first = setup({ sdkOverrides: { ...BOTH_READY, uploadResult: 'processing' } });
  const mt = await mixed(first);
  await until(() => saveOf(mt).stage === 'video', 2000, 'the upload job');
  assert.equal(saveOf(mt).job_url, 'https://api.example/async-response/upload-1');
  await first.rec.shutdown();
  const second = setup({ dataDir: first.dataDir });
  second.rec.resumeExportPolls();
  await until(() => saveOf(mt).status === 'done', 2000, 'the saved video after a restart');
  assert.deepEqual([second.state.downloads.length, second.state.uploads.length], [0, 0], 'no second file and no second video');
  assert.deepEqual(second.state.uploadPolls.map((p) => p.url), ['https://api.example/async-response/upload-1']);
  assert.equal(infoOf(mt.dir).export.video_id, 'm-mix-1');
  await second.rec.shutdown();

  // Closed while VideoDB was still making the file: the same file job is asked about, then the file is taken in once.
  const third = setup({ sdkOverrides: { ...BOTH_READY, downloadResult: 'processing' } });
  const other = await mixed(third);
  await until(() => saveOf(other).stage === 'file', 2000, 'the file job');
  await third.rec.shutdown();
  const fourth = setup({ dataDir: third.dataDir });
  fourth.rec.resumeExportPolls();
  await until(() => saveOf(other).status === 'done', 2000, 'the saved video after a restart');
  assert.deepEqual([fourth.state.downloads.length, fourth.state.uploads.length], [0, 1]);
  assert.equal(fourth.state.uploads[0].body.url, 'https://files.example/mix-1.mp4');
  await fourth.rec.shutdown();
});

test('only the step that fails is tried once more; after the second failure it is given up and the recording link stays (VID-06, VID-07)', async () => {
  // The upload job fails once: a new file, a new upload, saved.
  let asked = 0;
  const once = setup({ sdkOverrides: { ...BOTH_READY, uploadResult: () => ((asked += 1) === 1 ? 'failed' : 'done') } });
  const mt = await mixed(once);
  await until(() => saveOf(mt).status === 'done', 2000, 'the saved video');
  assert.deepEqual([once.state.downloads.length, once.state.uploads.length], [1, 2]);
  assert.equal(infoOf(mt.dir).export.video_id, 'm-mix-1');
  assert.ok(once.logs.some((l) => l.msg === 'saving the recording as a video failed' && l.attempt === 1 && l.stage === 'video'));
  await once.rec.shutdown();

  // It fails twice: not saved, and nothing else changes.
  const twice = setup({ sdkOverrides: { ...BOTH_READY, downloadStarts: [httpError(400, 'Cannot download this stream.'), httpError(400, 'Cannot download this stream.')] } });
  const sent = [];
  twice.rec.d.track = (...event) => sent.push(event);
  const bad = await mixed(twice);
  await until(() => saveOf(bad).status === 'failed', 2000, 'the save to be given up');
  const exp = infoOf(bad.dir).export;
  assert.deepEqual([exp.status, exp.source, exp.player_url, exp.video_id, exp.save.reason], ['ready', 'mix', 'https://console.videodb.io/player?url=mix-1', undefined, 'failed']);
  assert.deepEqual([twice.state.downloads.length, twice.state.uploads.length], [2, 0]);
  assert.deepEqual(sent.filter(([name]) => name === 'callmd_recording_failed'), [['callmd_recording_failed', { stage: 'save', error_code: 'failed' }]]);
  await tick(60);
  assert.equal(twice.state.downloads.length, 2, 'not asked again');
  assert.doesNotMatch(pageOf(bad), /chatgpt\.com|http-equiv="refresh"/);
  assert.match(pageOf(bad), /href="https:\/\/console\.videodb\.io\/player\?url=mix-1"/);
  assert.equal(twice.notes.filter((n) => !/^Recording ready to play/.test(n.body)).length, 0, 'nobody is told of the failure: the recording itself is fine (only that it is ready)');
  // A later launch leaves it alone.
  await twice.rec.shutdown();
  const later = setup({ dataDir: twice.dataDir });
  later.rec.resumeExportPolls();
  await tick(60);
  assert.equal(later.state.downloads.length, 0);
  await later.rec.shutdown();
});

test('an answer without a video id or file link keeps the accepted job (VID-08)', async () => {
  const noVideo = setup({ sdkOverrides: { ...BOTH_READY, uploadResult: { success: true, status: 'done', response: { success: true, data: { id: 'a-123' } } } } });
  const mt = await mixed(noVideo);
  await until(() => noVideo.state.uploadPolls.length >= 2);
  assert.equal(saveOf(mt).stage, 'video');
  assert.equal(infoOf(mt.dir).export.video_id, undefined);
  assert.equal(noVideo.state.uploads.length, 1);
  await noVideo.rec.shutdown();
  const noFile = setup({ sdkOverrides: { ...BOTH_READY, downloadResult: { success: true, status: 'done', response: { success: true, data: { download_url: 'javascript:alert(1)' } } } } });
  const other = await mixed(noFile);
  await until(() => noFile.state.downloadPolls.length >= 2);
  assert.equal(noFile.state.downloads.length, 1);
  assert.equal(noFile.state.uploads.length, 0, 'nothing but an https file link is handed on');
  await noFile.rec.shutdown();
});

test('VideoDB not reachable, or out of credits: asked again, and not counted as a failed try (VID-09, VID-10)', async () => {
  const ctx = setup({ sdkOverrides: BOTH_READY });
  const offline = () => Object.assign(new Error('VideoDB Error: Request failed'), { cause: 'getaddrinfo ENOTFOUND api.videodb.io' });
  ctx.state.fail.startDownload = [offline(), httpError(402, 'Insufficient credit balance.')];
  ctx.state.fail.uploadStatus = [offline()];
  const mt = await mixed(ctx);
  await until(() => saveOf(mt).status === 'done', 3000, 'the saved video');
  assert.equal(ctx.state.downloads.length, 3);
  assert.equal(ctx.state.uploads.length, 1);
  assert.ok(ctx.notes.some((n) => /^Out of VideoDB credits\./.test(n.body)), 'the usual Add credits notice');
  assert.ok(!ctx.logs.some((l) => l.msg === 'saving the recording as a video failed'));
  await ctx.rec.shutdown();
});

test("a free account may not have the file: asked once, given up at VideoDB's answer, and nobody is told of credit", async () => {
  const refused = Object.assign(httpError(403, 'Downloading and exporting is available once you add credits (from $5)'), { code: 'feature_requires_pro' });
  refused.response.data = { ...refused.response.data, error_code: 'feature_requires_pro', data: { feature: 'download' } };
  const ctx = setup({ sdkOverrides: { ...BOTH_READY, downloadStarts: [refused] } });
  const sent = [];
  ctx.rec.d.track = (...event) => sent.push(event);
  const mt = await mixed(ctx);
  await until(() => saveOf(mt).status, 2000, 'the save to end');
  await tick(60);
  assert.deepEqual([saveOf(mt).status, saveOf(mt).reason, ctx.state.downloads.length, ctx.state.uploads.length], ['failed', 'plan_limit', 1, 0]);
  assert.deepEqual(sent.filter(([name]) => name === 'callmd_recording_failed'), [], 'a plan that says no is not a failed recording');
  assert.equal(sent.filter(([name]) => name === 'callmd_recording_ready').length, 1);
  assert.deepEqual([infoOf(mt.dir).export.status, infoOf(mt.dir).export.player_url], ['ready', 'https://console.videodb.io/player?url=mix-1']);
  assert.ok(!ctx.notes.some((n) => /credit/i.test(n.body)));
  assert.equal(ctx.rec.account, null, 'recording is not blocked');
  await ctx.rec.shutdown();
});

test("a plan's limit that refuses a step is in the log, once for each kind", async () => {
  const ctx = setup();
  const refused = (code, data) => Object.assign(new Error('Add credits'), { code, data: { error_code: code, message: 'Add credits', data } });
  for (let n = 0; n < 3; n += 1) {
    assert.equal(ctx.rec.guardCredit(refused('usage_limit_reached', { action: 'clip_edit', limit: 5 })), true);
    assert.equal(ctx.rec.guardCredit(refused('feature_requires_pro', { feature: 'download' })), true);
    assert.equal(ctx.rec.guardCredit(refused('feature_requires_pro', { feature: 'Words of a call' })), true);
  }
  const said = ctx.logs.filter((l) => /plan's limit/.test(l.msg)).map((l) => [l.action, l.limit]);
  assert.deepEqual(said, [['clip_edit', 5], ['download', null], [null, null]]);
  await ctx.rec.shutdown();
});

test('saving is followed for a limited time, then given up (VID-11)', async () => {
  const ctx = setup({ sdkOverrides: { ...BOTH_READY, downloadResult: 'processing' }, timing: { saveVideoWaitMs: 60 } });
  const sent = [];
  ctx.rec.d.track = (...event) => sent.push(event);
  const mt = await mixed(ctx);
  await until(() => saveOf(mt).status === 'failed', 2000, 'the save to time out');
  assert.equal(saveOf(mt).reason, 'timeout');
  assert.deepEqual(sent.filter(([name]) => name === 'callmd_recording_failed'), [['callmd_recording_failed', { stage: 'save', error_code: 'timeout' }]]);
  assert.equal(infoOf(mt.dir).export.status, 'ready');
  await ctx.rec.shutdown();
});

test("only Call.md's own new recordings are saved: not VideoDB's recording, not an earlier meeting, not a failed mix (VID-12, VID-13, VID-14)", async () => {
  // VideoDB made the recording itself (a call with a window): it is a video already.
  const own = setup({ sdkOverrides: BOTH_READY });
  own.state.exported = true;
  const withWindow = pastMeeting(own, { id: '2026-11-03-1000-with-window' });
  const exp = await own.rec.checkExport(withWindow.id);
  assert.deepEqual([exp.status, exp.video_id, exp.save], ['ready', 'm-video', undefined]);
  // A mixed recording from before this version has no save mark: a launch does not start saving a week of meetings.
  const before = pastMeeting(own, {
    id: '2026-11-02-1000-earlier',
    exp: { status: 'ready', source: 'mix', stream_url: 'https://stream.example/old.m3u8', player_url: 'https://console.videodb.io/player?url=old', length_sec: 600, tracks: [] },
  });
  // A mix that could not be made.
  const failed = pastMeeting(own, { id: '2026-11-01-1000-failed', exp: { status: 'failed', reason: 'mix_failed', source: 'mix', at: new Date().toISOString() } });
  own.rec.resumeExportPolls();
  own.rec.saveVideo(before.id);
  own.rec.saveVideo(failed.id);
  await tick(80);
  assert.deepEqual([own.state.downloads.length, own.state.uploads.length], [0, 0]);
  assert.equal(infoOf(before.dir).export.save, undefined);
  await own.rec.shutdown();
});

test('what VideoDB answers to the two jobs, in every shape the SDK hands it over', () => {
  const V = require('../lib/videodb');
  const job = { success: true, status: 'processing', data: { outputUrl: 'https://api.example/async-response/x' } };
  assert.deepEqual(V.downloadAnswer(job), { status: 'processing', jobUrl: 'https://api.example/async-response/x' });
  assert.deepEqual(V.uploadAnswer({ status: 'in progress', data: { output_url: 'https://api.example/async-response/y' } }), { status: 'processing', jobUrl: 'https://api.example/async-response/y' });
  // Answered at once (camel-cased by the SDK), or from the job's address (as VideoDB sent it).
  assert.deepEqual(V.downloadAnswer({ success: true, data: { downloadUrl: 'https://files.example/a.mp4' } }), { status: 'done', downloadUrl: 'https://files.example/a.mp4' });
  assert.deepEqual(V.downloadAnswer({ status: 'done', response: { success: true, data: { download_url: 'https://files.example/a.mp4' } } }), { status: 'done', downloadUrl: 'https://files.example/a.mp4' });
  assert.deepEqual(V.uploadAnswer({ status: 'done', response: { success: true, data: { id: 'm-z-0123abcd', stream_url: 'https://s.example/x.m3u8', player_url: 'https://p.example/x', length: '412.5' } } }), {
    status: 'done',
    videoId: 'm-z-0123abcd',
    streamUrl: 'https://s.example/x.m3u8',
    playerUrl: 'https://p.example/x',
    lengthSec: 412.5,
  });
  // A failed job, in the shape of an SDK error: the credit guard reads it.
  for (const body of [{ success: false, message: 'Insufficient credit balance.', status_code: 402 }, { status: 'failed', message: 'Upload failed.' }, { status: 'done', response: { success: false, message: 'Bad file.' } }]) {
    assert.throws(() => V.uploadAnswer(body), (e) => Boolean(e.response && e.response.data === body));
  }
  assert.throws(() => V.uploadAnswer({ success: true, data: { id: 'a-123' } }), /did not return the saved video/);
  assert.throws(() => V.downloadAnswer({ success: true, data: { downloadUrl: 'http://files.example/a.mp4' } }), /did not return the file/);
});


test('export keeps completed tracks across sign-in and does not time out waiting for a new credential', async (t) => {
  const ctx = setup({ sdkOverrides: BOTH_READY, timing: { exportGiveUpMs: 60 } });
  t.after(() => ctx.rec.shutdown());
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-sync' });
  let key = 'initial';
  ctx.rec.d.auth.credential = async () => key;
  ctx.state.fail.exportStream = [null, httpError(401, 'Unauthorized')];
  ctx.rec.pollExport(mt.id);
  await until(() => ctx.state.exportCalls.length === 2);
  await tick(100);
  assert.equal(ctx.state.exportCalls.length, 2, 'no repeated write with the refused credential');
  assert.deepEqual(infoOf(mt.dir).export.tracks.map((track) => track.state), ['ready', 'pending']);
  key = null;
  await tick(80);
  assert.equal(infoOf(mt.dir).export.status, 'pending');
  key = 'signed-in-again';
  await until(() => saveOf(mt).status === 'done');
  assert.deepEqual(ctx.state.exportCalls.map((entry) => entry.id), ['rts-mic', 'rts-sys', 'rts-sys']);
  assert.equal(ctx.state.renders.length, 1);
});

test('a refused render start resumes on the next poll after rotation without exporting tracks again', async (t) => {
  const ctx = setup({ sdkOverrides: { ...BOTH_READY, renderStarts: [httpError(401, 'Unauthorized')] } });
  t.after(() => ctx.rec.shutdown());
  let rotations = 0;
  ctx.rec.d.auth.credential = async ({ refresh } = {}) => {
    if (refresh) rotations++;
    return rotations ? 'fresh' : 'initial';
  };
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-sync' });
  await ctx.rec.checkExport(mt.id);
  const exp = infoOf(mt.dir).export;
  assert.equal(exp.status, 'pending');
  assert.equal(exp.stage, 'exporting');
  assert.equal(exp.renders, undefined);
  assert.equal(ctx.state.renders.length, 1);
  assert.equal(rotations, 1);
  ctx.rec.pollExport(mt.id);
  await until(() => saveOf(mt).status === 'done');
  assert.equal(ctx.state.exportCalls.length, 2);
  assert.equal(ctx.state.renders.length, 2);
});

test('a render job and an upload job survive a 401 at each stage and resume after sign-in', async (t) => {
  const advance = mockClock(t);
  const ctx = setup({ sdkOverrides: BOTH_READY, timing: { saveVideoWaitMs: 60 } });
  t.after(() => ctx.rec.shutdown());
  let key = 'initial';
  ctx.rec.d.auth.credential = async ({ refresh } = {}) => {
    if (refresh) key = null;
    return key;
  };
  ctx.state.fail.renderStatus = [httpError(401, 'Unauthorized')];
  ctx.state.fail.uploadStatus = [httpError(401, 'Unauthorized')];
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-sync' });
  ctx.rec.pollExport(mt.id);
  await advance(FAST.exportFastMs); // Start the render.
  await advance(FAST.exportFastMs); // Its first status check gets a 401.
  assert.equal(key, null);
  assert.equal(ctx.state.renderPolls.length, 1);
  assert.equal(infoOf(mt.dir).export.stage, 'mixing');
  const render = infoOf(mt.dir).export.render.job_url;
  key = 'second';
  await advance(FAST.exportSlowMs); // Resume the render after sign-in.
  await advance(0); // Start the download.
  await advance(FAST.exportFastMs); // Start the upload.
  await advance(FAST.exportFastMs); // Its first status check also gets a 401.
  assert.equal(key, null);
  assert.equal(ctx.state.uploadPolls.length, 1);
  await advance(100); // Stay signed out past the 60 ms save deadline.
  assert.equal(ctx.state.uploadPolls.length, 1, 'no status request while signed out');
  assert.equal(saveOf(mt).stage, 'video');
  assert.equal(saveOf(mt).status, undefined);
  assert.equal(saveOf(mt).tries, 0);
  const upload = saveOf(mt).job_url;
  key = 'third';
  await advance(FAST.exportSlowMs);
  assert.equal(saveOf(mt).status, 'done');
  assert.deepEqual(ctx.state.renderPolls.map((p) => p.url), [render, render]);
  assert.deepEqual(ctx.state.uploadPolls.map((p) => p.url), [upload, upload]);
  assert.equal(ctx.state.renders.length, 1);
  assert.equal(ctx.state.downloads.length, 1);
  assert.equal(ctx.state.uploads.length, 1);
});

test('a refused upload keeps the existing file job until a new sign-in', async (t) => {
  const ctx = setup({ sdkOverrides: BOTH_READY });
  t.after(() => ctx.rec.shutdown());
  let key = 'initial';
  ctx.rec.d.auth.credential = async () => key;
  ctx.state.fail.startUpload = [httpError(401, 'Unauthorized')];
  const mt = await mixed(ctx);
  await until(() => ctx.state.uploads.length === 1);
  await tick(70);
  assert.equal(saveOf(mt).stage, 'file');
  assert.equal(ctx.state.uploads.length, 1);
  key = 'second';
  await until(() => saveOf(mt).status === 'done');
  assert.equal(ctx.state.downloads.length, 1);
  assert.equal(ctx.state.uploads.length, 2);
});

test('sign-in during a length lookup resumes from the exported asset', async (t) => {
  const ctx = setup({ sdkOverrides: {
    ...BOTH_READY, exportPlan: { 'rts-mic': [{ success: true, data: { videoId: 'a-mic' } }] },
  } });
  t.after(() => ctx.rec.shutdown());
  let key = 'initial';
  ctx.rec.d.auth.credential = async () => key;
  const get = ctx.conn.getCollection;
  ctx.conn.getCollection = async (id) => ({
    ...await get(id),
    getAudio: async () => {
      if (key === 'initial') throw httpError(401, 'Unauthorized');
      return { length: 600 };
    },
  });
  const mt = pastMeeting(ctx, { id: '2026-11-03-1000-sync' });
  await ctx.rec.checkExport(mt.id);
  assert.equal(infoOf(mt.dir).export.tracks[0].asset_id, 'a-mic');
  key = 'fresh';
  ctx.rec.pollExport(mt.id);
  await until(() => saveOf(mt).status === 'done');
  assert.equal(ctx.state.exportCalls.filter((entry) => entry.id === 'rts-mic').length, 1);
});
