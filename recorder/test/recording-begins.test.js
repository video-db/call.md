'use strict';

/**
 * A recording whose file never begins: a display that gives no picture. The capture program says it records and the
 * live transcript runs, but nothing is kept, not even sound (recorder.js followFile, recordSoundOnly). The fake
 * capture keeps the recorder's own folders (helpers.js openRoom), in a temp folder.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const { recordingBegan, recordingsRoot } = require('../lib/recording-file');
const store = require('../lib/store');
const R = require('../lib/review');
const T = require('../lib/transcript');
const { recordingClock } = require('../lib/mix');
const { loadSettings, patchSettings } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 60, finalMinMs: 5, socketCloseMs: 100, wsConnectMs: 200, requestMs: 300, captureStartMs: 1000,
  reconnectMs: [10, 20, 40], reconnectEveryMs: 50, captureRestartMs: 20, captureCommandMs: 300, captureStopWaitMs: 50, captureStopCapMs: 300,
  recoveredFlashMs: 10, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200, livePollMs: 5, lateStreamPollMs: 10, lateStreamWaitMs: 400,
  pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, eventStopMs: [10, 20], indexReadMs: [10, 20],
  fileBeginMs: 120, fileLookMs: 10, fileRestMs: 20,
};
const SEND = { commandMs: 150, finishWaitMs: 400, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

function setup(t, { platform = 'win32', blankDisplay = true, dataDir: reuse, timing, deps, keep = false, before } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-begins-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  const { sdk, state } = fakeSdk({ freshTokens: true });
  const logs = [];
  const flashes = [];
  const notes = [];
  if (!keep) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  FakeCaptureClient.instant = true;
  FakeCaptureClient.liveAfterMs = 5;
  FakeCaptureClient.displays = [{ id: 'display:0', name: 'Main' }];
  FakeCaptureClient.rooms = path.join(dataDir, 'rooms');
  FakeCaptureClient.blankDisplay = blankDisplay;
  if (before) before(state);
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settingsFile),
    patchSettings: (p) => patchSettings(settingsFile, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state: () => {}, pill: () => {}, flash: (f) => flashes.push(f), caption: () => {} },
    notify: (n) => notes.push(n), openExternal: () => {}, openReview: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform, arch: 'x64', windowRecording: true, screenDefault: 'display',
    recordingsRoot: path.join(dataDir, 'rooms'),
    timing: { ...FAST, ...(timing || {}) }, deliveryTiming: SEND,
    ...(deps || {}),
  });
  clearInterval(rec.ticker);
  t.after(() => rec.shutdown());
  return { rec, dataDir, state, logs, flashes, notes };
}

const clients = () => FakeCaptureClient.instances.filter((c) => c.calls.some((x) => x[0] === 'start'));
const startOf = (c) => c.calls.find((x) => x[0] === 'start')[1];
const channels = (c) => startOf(c).channels.map((ch) => String(ch.channelId).split(':')[0]);
const infoOf = (m) => store.readJson(path.join(m.dir, 'info.json'));
const eventsOf = (m) => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
const said = (ctx, text) => ctx.flashes.filter((f) => f && f.text === text).length;
const logged = (ctx, msg) => ctx.logs.filter((l) => l.msg === msg);
const SOUND_ONLY = "Couldn't record the screen. Audio only.";
const KEPT = 'Recording stopped. The transcript so far is kept.';
const running = () => FakeCaptureClient.instances.filter((c) => c.recording && !c.ended);

async function start(ctx, title = 'Weekly sync') {
  ctx.rec.start({ title });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  return ctx.rec.m;
}
const recovered = (m, n = 2) => until(() => clients().length >= n && !m.captureDown && m.video === null, 3000, 'the recording without the screen');

test('the sign: a recording has begun once its folder holds a recording file; anything unreadable is unknown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rooms-'));
  const dir = path.join(root, '0123456789ab', 'live-1');
  assert.equal(await recordingBegan(root, 'live-1'), 'unknown', 'no folder of it');
  assert.equal(await recordingBegan(null, 'live-1'), 'unknown');
  assert.equal(await recordingBegan(path.join(root, 'none'), 'live-1'), 'unknown');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(await recordingBegan(root, 'live-1'), 'unknown', 'a folder without the recorder\'s own record says nothing');
  fs.writeFileSync(path.join(dir, 'relay.json'), '{}');
  fs.mkdirSync(path.join(root, 'ffffffffffff'));
  fs.writeFileSync(path.join(root, 'stray'), '');
  assert.equal(await recordingBegan(root, 'live-1'), 'waiting');
  fs.writeFileSync(path.join(dir, 'relay.json.tmp'), '');
  assert.equal(await recordingBegan(root, 'live-1'), 'waiting', 'a record being written is not a recording');
  fs.writeFileSync(path.join(dir, 'recording.vdbpart'), '');
  assert.equal(await recordingBegan(root, 'live-1'), 'begun', 'empty as Windows may show an open file');
  for (const id of ['../live-1', '', null, 'a/b']) assert.equal(await recordingBegan(root, id), 'unknown');
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    fs.chmodSync(dir, 0);
    assert.equal(await recordingBegan(root, 'live-1'), 'unknown', 'not readable');
    fs.chmodSync(dir, 0o700);
  }
  const at = (platform, env) => recordingsRoot({ platform, env, home: path.join('/', 'h') });
  assert.equal(at('win32', { LOCALAPPDATA: path.join('/', 'l') }), path.join('/', 'l', 'videodb-recorder', 'recordings-v2', 'rooms'));
  assert.equal(at('win32', {}), path.join('/', 'h', 'AppData', 'Local', 'videodb-recorder', 'recordings-v2', 'rooms'));
  assert.equal(at('darwin', {}), path.join('/', 'h', 'Library', 'Application Support', 'videodb-recorder', 'recordings-v2', 'rooms'));
  assert.equal(at('linux', { XDG_DATA_HOME: 'relative' }), path.join('/', 'h', '.local', 'share', 'videodb-recorder', 'recordings-v2', 'rooms'));
});

test('a good display recording is left alone, and how long its first picture took is logged', async (t) => {
  const ctx = setup(t, { blankDisplay: false });
  const m = await start(ctx);
  await tick(300);
  assert.equal(clients().length, 1);
  assert.equal(m.video, 'display');
  assert.equal(logged(ctx, 'the recording file began').length, 1);
  assert.equal(typeof logged(ctx, 'the recording file began')[0].ms, 'number');
});

test('a display that gives its first picture late, but in time, is left alone', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  setTimeout(() => clients()[0].firstPicture(), 40);
  await tick(300);
  assert.equal(clients().length, 1);
  assert.equal(m.video, 'display');
  assert.equal(logged(ctx, 'the recording file began').length, 1);
});

test('a display that gives no picture: the sound is recorded without it, in a new capture session, and the person is told', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  const first = m.captureSessionId;
  await recovered(m);
  const [old, fresh] = clients();
  assert.deepEqual(channels(old), ['mic', 'system_audio', 'display']);
  assert.deepEqual(channels(fresh), ['mic', 'system_audio']);
  assert.notEqual(startOf(fresh).sessionId, first, 'VideoDB starts no session twice');
  assert.ok(old.ended, 'only one capture runs');
  assert.equal(ctx.rec.m, m, 'the same call');
  assert.equal(infoOf(m).capture_session_id, startOf(fresh).sessionId);
  assert.equal(infoOf(m).screen.recorded, false);
  assert.equal(said(ctx, SOUND_ONLY), 1);
  assert.equal(ctx.rec.screenView().state, 'audio_only');
  await until(() => m.transcribing.me && m.transcribing.them, 2000, 'the live transcript');
  await tick(300);
  assert.equal(clients().length, 2, 'once, and it stays');

  // The file that comes is the call's recording, and what the first session still says counts for nothing.
  old.binaryManager.emit('local-recording-failed', { recordingId: old.recordingId, sessionId: first, error: 'x', retained: false });
  old.binaryManager.emit('recording-token-needed', { recordingId: old.recordingId, sessionId: first, stage: 'awaiting_token' });
  m.sockets.session.push({ event: 'capture_session.failed', capture_session_id: first, data: { error: { message: 'Nothing recorded.' } } });
  m.sockets.session.push({ event: 'capture_session.failed', data: { error: { message: 'Nothing recorded.' } } });
  await tick(40);
  assert.equal(ctx.rec.status, 'recording');
  assert.ok(!old.calls.some((c) => c[0] === 'command' && c[1] === 'relayRecording'));
  await ctx.rec.stop('user');
  fresh.fileReady({ durationSeconds: 9 });
  await until(() => fresh.calls.some((c) => c[1] === 'relayRecording'), 1000, 'the token');
  fresh.delivered();
  await until(() => infoOf(m).export.status === 'ready', 1000, 'the recording');
  assert.equal(ctx.flashes.filter((f) => f && f.kind === 'saved' && !f.failed).length, 1);
});

test('what the first capture said about a file is not taken for the new one', async (t) => {
  // The first said it writes one. The new one can't say: the call waits for its file, and asks again after Stop.
  const ctx = setup(t);
  const m = await start(ctx);
  assert.equal(infoOf(m).capture_local, true);
  FakeCaptureClient.listFails = true;
  await recovered(m);
  assert.equal(infoOf(m).capture_local, true);
  assert.equal(infoOf(m).capture_unsure, true);
  FakeCaptureClient.listFails = false;
  const fresh = clients()[1];
  await ctx.rec.stop('user');
  fresh.fileReady({ durationSeconds: 9 });
  await until(() => fresh.calls.some((c) => c[1] === 'relayRecording'), 1000, 'the token');
  fresh.delivered();
  await until(() => infoOf(m).export.status === 'ready', 1000, 'the recording');
  assert.equal(infoOf(m).capture_unsure, undefined);
});

test('nobody could say whether there is a file, and the recorder lost it: never "Saved"', async (t) => {
  const ctx = setup(t, { platform: 'darwin', before: () => { FakeCaptureClient.listFails = true; } });
  const m = await start(ctx);
  assert.equal(infoOf(m).capture_unsure, true);
  await ctx.rec.stop('user');
  assert.equal(infoOf(m).export.status, 'failed');
  assert.equal(ctx.flashes.filter((f) => f && f.kind === 'saved' && !f.failed).length, 0);
  assert.equal(ctx.flashes.filter((f) => f && f.failed).length, 1);
});

test('the first moments are left out of the recording\'s times, and the bar\'s clock never steps back', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  let last = 0;
  const clock = setInterval(() => {
    const now = m.clock.elapsedMs();
    if (now < last) last = Infinity;
    else last = now;
  }, 5);
  await recovered(m);
  clearInterval(clock);
  assert.notEqual(last, Infinity);
  const began = m.capture.recordingAt;
  const lead = (began - m.startedAt) / 1000;
  assert.ok(lead > 0.1);
  const events = eventsOf(m);
  assert.deepEqual(events.filter((e) => e.t === 'unrecorded').map((e) => [e.from, e.to]), [[m.startedAt, began]]);
  const rec = recordingClock(events, m.startedAt, began + 60_000);
  assert.ok(Math.abs(rec(lead + 10) - 10) < 0.01, 'ten seconds into the file is ten seconds on the page');
  assert.equal(rec(lead / 2), 0);
  assert.ok(Math.abs(T.recordingOffset(events, m.startedAt, lead + 10) - 10) < 0.01);
  await tick(1100);
  const { duration_sec: sec } = await ctx.rec.stop('user');
  assert.equal(sec, Math.round((Date.parse(infoOf(m).ended_at) - began) / 1000));
  R.buildReview(R.loadMeeting(m.dir));
});

test('a pause during the first moments is not counted out twice', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await tick(30);
  await ctx.rec.pause();
  await tick(250);
  assert.equal(clients().length, 1, 'nothing has to begin while paused');
  await ctx.rec.resume();
  await recovered(m);
  const events = eventsOf(m);
  const total = (m.capture.recordingAt - m.startedAt) / 1000;
  const rec = recordingClock(events, m.startedAt, Date.now());
  assert.ok(Math.abs(rec(total + 5) - 5) < 0.01);
  assert.equal(events.filter((e) => e.t === 'unrecorded').length, 2);
});

test('a muted side is never in the new recording: it is left out, and stays off for the call', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await ctx.rec.setMuted('me', true);
  await recovered(m);
  const fresh = clients()[1];
  assert.deepEqual(channels(fresh), ['system_audio']);
  const r = await ctx.rec.setMuted('me', false);
  assert.deepEqual([r.ok, r.message, m.muted.me], [false, 'Your microphone stays off. Stop and record again to use it.', true]);
  assert.equal(said(ctx, 'Your microphone stays off. Stop and record again to use it.'), 1);
  assert.deepEqual(ctx.rec.snapshot().meeting.off, { me: true, them: false });
  // A crash of the new capture brings neither the muted side nor the screen back.
  fresh.crash();
  await until(() => clients().length === 3 && !m.captureDown, 1000, 'the restarted capture');
  await tick(200);
  assert.deepEqual(channels(clients()[2]), ['system_audio']);
  assert.equal(clients().length, 3);
});

test('both sides muted: it waits until there is sound to record', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await ctx.rec.setMuted('me', true);
  await ctx.rec.setMuted('them', true);
  await tick(300);
  assert.equal(clients().length, 1);
  await ctx.rec.setMuted('them', false);
  await recovered(m);
  assert.deepEqual(channels(clients()[1]), ['system_audio']);
});

for (const what of ['pause', 'mute']) {
  test(`a ${what} while the new capture starts: that one is dropped, and none that runs has what must not be heard`, async (t) => {
    const ctx = setup(t);
    const m = await start(ctx);
    FakeCaptureClient.startDelayMs = 80;
    await until(() => m.captureDown && clients().length === 2, 2000, 'the switch');
    if (what === 'pause') {
      await ctx.rec.pause();
      await until(() => running().length === 0, 1000, 'nothing runs while paused');
      await tick(200);
      assert.equal(running().length, 0);
      assert.equal(clients().length, 2);
      await ctx.rec.resume();
    } else await ctx.rec.setMuted('me', true);
    await recovered(m, 3);
    assert.deepEqual(channels(clients()[2]), what === 'pause' ? ['mic', 'system_audio'] : ['system_audio']);
    assert.ok(clients()[1].ended);
    assert.equal(infoOf(m).capture_session_id, startOf(clients()[2]).sessionId);
    assert.equal(ctx.rec.meetingOfSession(startOf(clients()[1]).sessionId), null, 'the dropped file is nobody\'s');
  });
}

test('Stop during the wait: never "Saved" when the recorder says the file failed', async (t) => {
  for (const late of [0, 60]) {
    const ctx = setup(t, { timing: { fileBeginMs: 5000 } });
    FakeCaptureClient.failsAfterMs = late;
    const m = await start(ctx);
    await tick(30);
    await ctx.rec.stop('user');
    await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
    await tick(20);
    const card = ctx.flashes.filter((f) => f && f.slot === 'saved').pop();
    assert.deepEqual([card.failed, card.tag, card.actions.map((a) => a.id)], [true, 'Couldn’t process the recording', ['open-review']]);
    if (!late) assert.equal(ctx.flashes.filter((f) => f && f.tag === 'Saved').length, 0);
    assert.equal(clients().length, 1);
  }
});

test('Stop while the capture is being replaced: nothing runs on, and the call says its recording failed', async (t) => {
  for (const hold of ['shutdown', 'start']) {
    const ctx = setup(t);
    const m = await start(ctx);
    if (hold === 'start') FakeCaptureClient.startDelayMs = 100;
    else clients()[0].shutdown = async function () { await tick(80); this.recording = false; this.ended = true; };
    await until(() => m.captureDown, 2000, 'the switch');
    if (hold === 'start') await until(() => clients().length === 2, 1000, 'the new start');
    const r = await ctx.rec.stop('user');
    assert.equal(r.saved, true);
    await tick(250);
    assert.equal(running().length, 0, hold);
    assert.deepEqual([infoOf(m).status, infoOf(m).export.status, infoOf(m).export.reason], ['complete', 'failed', 'file_failed']);
    assert.equal(ctx.flashes.filter((f) => f && f.tag === 'Saved').length, 0);
    assert.equal(ctx.rec.status, 'idle');
  }
});

test('Stop right after it: the new file is the call\'s recording', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await recovered(m);
  await ctx.rec.stop('user');
  const fresh = clients()[1];
  fresh.fileReady({ durationSeconds: 1 });
  await until(() => fresh.calls.some((c) => c[1] === 'relayRecording'), 1000, 'the token');
  fresh.delivered();
  await until(() => infoOf(m).export.status === 'ready', 1000, 'the recording');
});

test('when starting again fails too, the recording stops and says that only the transcript is kept', async (t) => {
  for (const how of ['session', 'capture', 'blank']) {
    const ctx = setup(t);
    const m = await start(ctx);
    if (how === 'session') ctx.state.createError = new Error('Server error: 503');
    if (how === 'capture') FakeCaptureClient.startFailures = 9;
    if (how === 'blank') FakeCaptureClient.blankSound = true;
    await until(() => ctx.rec.status === 'idle', 4000, `the stop (${how})`);
    assert.equal(said(ctx, KEPT), 1, how);
    assert.ok(!ctx.flashes.some((f) => f && /saved/i.test(`${f.tag} ${f.text}`)), how);
    assert.ok(ctx.notes.some((n) => n.body === '"Weekly sync" stopped recording. The transcript so far is kept.' || n.body.startsWith('"Weekly sync" stopped recording. The transcript so far is kept.')));
    assert.deepEqual([infoOf(m).status, infoOf(m).export.status], ['complete', 'failed']);
    assert.equal(eventsOf(m).find((e) => e.t === 'ended').recorded, false);
    await tick(50);
    assert.equal(running().length, 0, how);
  }
});

test('a file that begins while the new session is asked for is a good recording, and is left alone', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  const make = ctx.rec.startRequest;
  ctx.rec.startRequest = async function (p, what) {
    const r = await make.call(this, p, what);
    if (what === 'The capture session') clients()[0].firstPicture();
    return r;
  };
  await until(() => logged(ctx, 'the recording goes on as it is').length, 2000, 'the last look');
  await tick(50);
  assert.equal(clients().length, 1);
  assert.equal(m.captureSessionId, startOf(clients()[0]).sessionId);
  assert.equal(m.video, 'display');
});

test('a folder that can\'t be found is unknown: the recording is never touched', async (t) => {
  const ctx = setup(t, { deps: { recordingsRoot: path.join(os.tmpdir(), 'callmd-no-such-folder') } });
  const m = await start(ctx);
  await tick(400);
  assert.equal(clients().length, 1);
  assert.equal(m.video, 'display');
  assert.equal(logged(ctx, 'the recording file has not begun').length, 0);
});

test('on a Mac it is one line in the log, and nothing else changes', async (t) => {
  const ctx = setup(t, { platform: 'darwin' });
  const m = await start(ctx);
  assert.equal(m.video, 'display');
  await tick(400);
  assert.equal(logged(ctx, 'the recording file has not begun').length, 1);
  assert.equal(clients().length, 1);
  assert.equal(said(ctx, SOUND_ONLY), 0);
});

test('the capture ends by itself at the same time: its own restart has it, and only one capture runs', async (t) => {
  for (const when of ['asking', 'switching']) {
    const ctx = setup(t);
    const m = await start(ctx);
    const first = clients()[0];
    if (when === 'asking') {
      const make = ctx.rec.startRequest;
      ctx.rec.startRequest = async function (p, what) {
        if (what === 'The capture session') first.crash();
        return make.call(this, p, what);
      };
    } else {
      first.shutdown = async function () { await tick(60); this.recording = false; this.ended = true; };
      await until(() => m.captureDown, 2000, 'the switch');
      first.crash();
    }
    await until(() => clients().length === 2 && !m.captureDown, 2000, when);
    await tick(300);
    assert.equal(clients().length, 2, when);
    assert.equal(running().length, 1, when);
    assert.deepEqual(channels(clients()[1]), ['mic', 'system_audio']);
    assert.equal(ctx.rec.status, 'recording');
  }
});

test('the computer sleeps during the wait: the count starts again after it', async (t) => {
  const ctx = setup(t, { timing: { fileBeginMs: 200 } });
  const m = await start(ctx);
  await tick(100);
  ctx.rec.onSleep();
  await tick(300);
  assert.equal(clients().length, 1);
  const woke = Date.now();
  await ctx.rec.onWake();
  await until(() => m.captureDown || clients().length > 1, 2000, 'the switch');
  assert.ok(Date.now() - woke >= 190);
  await recovered(m);
  assert.ok(eventsOf(m).some((e) => e.t === 'slept'));
});

test('Call.md is killed in the middle of the switch: the next launch goes by the new session, never the one it left', async (t) => {
  for (const at of ['before the new capture runs', 'after it runs']) {
    const ctx = setup(t);
    const m = await start(ctx);
    if (at.startsWith('before')) FakeCaptureClient.startDelayMs = 150;
    await until(() => clients().length === 2, 2000, 'the new start');
    if (at.startsWith('after')) await recovered(m);
    const [first, second] = clients().map((c) => startOf(c).sessionId);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-begins-killed-'));
    fs.cpSync(ctx.dataDir, copy, { recursive: true }); // what is on the disk at that moment is all the next launch has
    const kept = { ...infoOf(m) };
    assert.deepEqual([kept.status, kept.capture_session_id], ['recording', second], at);
    await ctx.rec.shutdown();
    const files = FakeCaptureClient.files.map((f) => ({ ...f, owner: null }));
    FakeCaptureClient.reset();
    FakeCaptureClient.files = files.filter((f) => at.startsWith('after') || f.sessionId !== second).map((f) => (f.sessionId === second ? { ...f, stage: 'awaiting_token', durationSeconds: 5 } : { ...f, stage: 'failed' }));
    const again = setup(t, { dataDir: copy, keep: true });
    again.rec.resumeExportPolls();
    const dir = path.join(copy, 'Call.md', m.id);
    const info = () => store.readJson(path.join(dir, 'info.json'));
    await until(() => info().status !== 'recording', 1000, 'the recovery');
    assert.equal(again.rec.meetingOfSession(second), m.id);
    assert.equal(again.rec.meetingOfSession(first), null);
    if (at.startsWith('after')) {
      const relays = () => FakeCaptureClient.instances.flatMap((c) => c.calls.filter((x) => x[1] === 'relayRecording').map((x) => x[2].recordingId));
      await until(() => relays().length, 2000, 'the file to be sent');
      assert.deepEqual([...new Set(relays())], [files.find((f) => f.sessionId === second).recordingId]);
    }
  }
});

test('the live transcript follows to the new session', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await until(() => m.streams.me, 1000, 'the first streams');
  const run = m.captureRun;
  await recovered(m);
  assert.equal(m.captureRun, run + 1);
  await until(() => m.transcribing.me && m.transcribing.them, 2000, 'both sides again');
  assert.deepEqual(infoOf(m).rtstreams, { me: m.streams.me.id, them: m.streams.them.id });
});
