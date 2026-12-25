'use strict';

/**
 * A recording whose file never begins: a display that gives no picture. The capture program says it records and the
 * live transcript runs, but nothing is kept, not even sound (recorder.js followFile, recordAgain). The fake
 * capture keeps the recorder's own folders (helpers.js openRoom), in a temp folder.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const { recordingBegan, recordingBeganAt, recordingsRoot } = require('../lib/recording-file');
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
  fileBeginMs: 120, fileSecondMs: 80, captureGoneMs: 60, fileLookMs: 10, fileRestMs: 20,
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
    recordingsRoot: path.join(dataDir, 'rooms'), displayLayout: () => 'as it was',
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
const STAYS_OFF = 'Your microphone stays off. Stop and record again to use it.';
const OPENING = "The first seconds aren't in the recording.";
const KEPT = 'Recording stopped. The transcript so far is kept.';
const running = () => FakeCaptureClient.instances.filter((c) => c.recording && !c.ended);

/** second: the display is still to be tried once more; else that is behind it, and the sound alone comes next. */
async function start(ctx, title = 'Weekly sync', { second = false } = {}) {
  ctx.rec.start({ title });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  ctx.rec.m.displayTried = !second;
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
  for (const how of ['capture', 'blank']) {
    const ctx = setup(t);
    const m = await start(ctx);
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

test('VideoDB can\'t be reached during the switch: the first capture runs on, and its file is taken when it begins', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  ctx.state.createError = new Error('fetch failed');
  const tries = () => logged(ctx, 'starting again without the screen did not work').length;
  await until(() => tries() >= 4, 4000, 'the tries');
  assert.equal(ctx.rec.status, 'recording', 'a network fault alone stops nothing');
  assert.equal(said(ctx, KEPT), 0);
  assert.ok(clients()[0].recording && clients().length === 1);
  clients()[0].firstPicture();
  await until(() => logged(ctx, 'the recording file began').length, 2000, 'the first file');
  ctx.state.createError = null;
  await tick(200);
  assert.equal(clients().length, 1);
  assert.deepEqual([ctx.rec.m, m.video, m.captureSessionId], [m, 'display', startOf(clients()[0]).sessionId]);
});

test('VideoDB can\'t be reached for a while: the sound is recorded once it can', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  ctx.state.createError = new Error('fetch failed');
  await until(() => logged(ctx, 'starting again without the screen did not work').length >= 3, 4000, 'the tries');
  assert.ok(clients()[0].recording, 'not ended before the new session is there');
  ctx.state.createError = null;
  await recovered(m);
  assert.deepEqual(channels(clients()[1]), ['mic', 'system_audio']);
});

test('an outage right after a capture that could not start is not counted against it', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  FakeCaptureClient.startFailures = 2;
  const make = ctx.rec.startRequest;
  let sessions = 0;
  ctx.rec.startRequest = async function (p, what) {
    const answer = await make.call(this, p, what);
    if (what === 'The capture session' && (sessions += 1) === 2) throw new Error('fetch failed');
    return answer;
  };
  await until(() => clients().length === 2 && !m.captureDown, 4000, 'the recording');
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(said(ctx, KEPT), 0);
});

test('the network goes once the first capture has ended: Stop, Pause and Quit work at once while it keeps trying', async (t) => {
  for (const network of ['fails', 'hangs']) {
    for (const what of ['stop', 'pause', 'quit']) {
      const name = `${what}, the network ${network}`;
      const ctx = setup(t, { timing: { requestMs: 20_000, fileRestMs: 10_000 } });
      const m = await start(ctx);
      FakeCaptureClient.startFailures = 1;
      const make = ctx.rec.startRequest;
      let asked = 0;
      let back = false;
      ctx.rec.startRequest = function (p, of) {
        if (of !== 'The capture session' || (asked += 1) === 1 || back) return make.call(this, p, of);
        Promise.resolve(p).catch(() => {});
        return network === 'hangs' ? new Promise(() => {}) : Promise.reject(new Error('fetch failed'));
      };
      await until(() => asked >= (network === 'hangs' ? 2 : 5), 4000, `${name}: the tries`);
      assert.deepEqual([running().length, ctx.rec.status, m.captureDown], [0, 'recording', true], name);
      const since = Date.now();
      if (what === 'pause') {
        assert.equal((await ctx.rec.pause()).ok, true, name);
        assert.equal(ctx.rec.status, 'paused');
        assert.ok(Date.now() - since < 1000, `${name}: ${Date.now() - since} ms`);
        const tries = asked;
        await tick(400);
        assert.ok(asked <= tries + 1 && !running().length, `${name}: nothing starts while paused`);
        if (network === 'fails') {
          back = true;
          await ctx.rec.resume();
          await until(() => !m.captureDown && running().length === 1, 2000, `${name}: the recording`);
        }
        continue;
      }
      if (what === 'stop') assert.equal((await ctx.rec.stop('user')).saved, true, name);
      else await ctx.rec.shutdown();
      assert.ok(Date.now() - since < 1000, `${name}: ${Date.now() - since} ms`);
      const tries = asked;
      await tick(400);
      assert.equal(asked, tries, `${name}: it stopped trying`);
      assert.deepEqual([infoOf(m).status, infoOf(m).export.status, ctx.flashes.filter((f) => f && f.tag === 'Saved').length], ['complete', 'failed', 0], name);
      assert.equal(running().length, 0, name);
    }
  }
});

test('a side unmuted while the capture is replaced is recorded', async (t) => {
  for (const when of ['closing', 'starting']) {
    const ctx = setup(t);
    const m = await start(ctx);
    await ctx.rec.setMuted('me', true);
    if (when === 'closing') clients()[0].shutdown = async function () { await tick(80); this.recording = false; this.ended = true; };
    else FakeCaptureClient.startDelayMs = 80;
    await until(() => m.captureDown && (when === 'closing' || clients().length === 2), 2000, 'the switch');
    assert.equal((await ctx.rec.setMuted('me', false)).ok, true);
    await until(() => !m.captureDown, 2000, when);
    assert.deepEqual(channels(running()[0]), ['mic', 'system_audio'], when);
    assert.equal(running().length, 1, when);
    assert.deepEqual([m.muted.me, m.absent.me, ctx.rec.snapshot().meeting.off.me], [false, false, false], when);
  }
});

test('past the limit a side unmuted during the start is shown as off, never as on', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await ctx.rec.setMuted('me', true);
  FakeCaptureClient.startDelayMs = 50;
  // Unmuted during each new start, and muted again right after, but for the last one.
  const began = new Set();
  const poll = setInterval(() => {
    const c = clients().slice(1).pop();
    if (!c || began.has(c)) return;
    began.add(c);
    ctx.rec.setMuted('me', false);
    if (began.size < 4) setTimeout(() => ctx.rec.setMuted('me', true), 1);
  }, 2);
  t.after(() => clearInterval(poll));
  await until(() => m.leftMuted.me, 4000, 'the side given up');
  clearInterval(poll);
  assert.equal(clients().length, 5, 'three more starts at most');
  assert.deepEqual(channels(running()[0]), ['system_audio']);
  assert.deepEqual([m.muted.me, ctx.rec.snapshot().meeting.off.me], [true, true]);
  assert.equal(said(ctx, STAYS_OFF), 1);
  assert.equal(eventsOf(m).filter((e) => e.t === 'muted' && e.src === 'me').pop().muted, true);
});

test('muted or paused while the first capture closes: the new one never starts with that side', async (t) => {
  for (const what of ['mute', 'pause']) {
    const ctx = setup(t);
    const m = await start(ctx);
    clients()[0].shutdown = async function () { await tick(100); this.recording = false; this.ended = true; };
    await until(() => m.captureDown, 2000, 'the switch');
    if (what === 'mute') await ctx.rec.setMuted('me', true);
    else {
      await ctx.rec.pause();
      await tick(300);
      assert.equal(clients().length, 1, 'nothing starts while paused');
      await ctx.rec.resume();
    }
    await recovered(m);
    assert.deepEqual(clients().slice(1).map(channels), [what === 'mute' ? ['system_audio'] : ['mic', 'system_audio']], what);
  }
});

test('a mute or a pause during the start reaches the capture program at once', async (t) => {
  for (const what of ['mute', 'pause']) {
    const ctx = setup(t);
    const m = await start(ctx);
    FakeCaptureClient.startUntilStop = true; // the start waits, and ends only with a stop (0.3.10)
    const waiting = () => FakeCaptureClient.instances.find((c) => c.calls.some((x) => x[0] === 'start-wait'));
    await until(waiting, 2000, 'the new start');
    const c = waiting();
    if (what === 'mute') ctx.rec.setMuted('me', true);
    else ctx.rec.pause();
    await tick(0);
    assert.ok(c.calls.some((x) => x[0] === 'stop'), `${what}: at once`);
    FakeCaptureClient.startUntilStop = false;
    if (what === 'pause') {
      await until(() => c.ended, 1000, 'its end');
      await ctx.rec.resume();
    }
    await until(() => !m.captureDown, 2000, 'the recording');
    assert.equal(channels(running()[0]).includes('mic'), what === 'pause');
  }
});

test('the microphone can\'t start the second time: the controls show it off and say why', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  FakeCaptureClient.micFails = true;
  await until(() => !m.captureDown && m.video === null, 3000, 'the recording without it');
  assert.deepEqual(channels(running()[0]), ['system_audio']);
  assert.deepEqual([m.absent.me, m.muted.me, m.captureOn.me, m.sideDevice, m.leftMuted.me], [true, true, false, true, false]);
  assert.equal(ctx.rec.sidePromptPill(m).text, 'The microphone couldn’t start. Only their side is recording.');
  assert.equal(ctx.rec.status, 'recording');
});

test('nothing the left session said, or left behind, is taken for the new one', async (t) => {
  const ctx = setup(t);
  FakeCaptureClient.listFails = true; // nobody can say whether the first capture writes a file
  const m = await start(ctx);
  const first = clients()[0];
  const kept = [];
  const keep = ctx.rec.delivery.keep;
  ctx.rec.delivery.keep = function (client, ...rest) { kept.push(client); return keep.call(this, client, ...rest); };
  first.binaryManager.emit('recording-token-needed', { recordingId: first.recordingId, sessionId: m.captureSessionId, stage: 'awaiting_token' });
  assert.equal(ctx.rec.delivery.early.size, 1);
  assert.equal(m.capture.local, null);
  const left = m.captureSessionId;
  await recovered(m);
  assert.equal(ctx.rec.delivery.early.size, 0);
  assert.deepEqual(kept, [], 'the capture that ended is not handed over');
  assert.ok(first.ended);
  await ctx.rec.stop('user');
  assert.deepEqual(kept, [clients()[1]]);
  assert.ok(!ctx.rec.delivery.job(left));
});

test('a file that begins late and is left alone: the page\'s times and the length are the recording\'s', async (t) => {
  for (const [late, cut] of [[1300, true], [300, false]]) {
    const ctx = setup(t, { timing: { fileBeginMs: 5000 } });
    const m = await start(ctx);
    await tick(late);
    clients()[0].firstPicture();
    const began = Date.now();
    await until(() => logged(ctx, 'the recording file began').length, 1000, 'the file');
    const events = eventsOf(m);
    const rec = recordingClock(events, m.startedAt, began + 60_000);
    const lead = (began - m.startedAt) / 1000;
    if (cut) {
      assert.ok(Math.abs(rec(lead + 10) - 10) < 0.1, `ten seconds into the file: ${rec(lead + 10)}`);
      assert.ok(Math.abs(T.recordingOffset(events, m.startedAt, lead + 10) - 10) < 0.1);
      assert.ok(Math.abs(m.openingMs - (began - m.startedAt)) < 100);
    } else {
      assert.equal(events.filter((e) => e.t === 'unrecorded').length, 0);
      assert.equal(m.openingMs, 0);
    }
    assert.equal(clients().length, 1);
  }
});

test('the first seconds are not filled in from a recording that began later than the call', async (t) => {
  // What VideoDB indexed from the sent file: its first word was said when the file began, not when the call did.
  const words = [{ word: 'Later', start: 0.2, end: 0.5 }, { word: 'words', start: 0.6, end: 0.9 }, { word: 'here', start: 1, end: 1.2 }];
  for (const how of ['a switch', 'a late file']) {
    const ctx = setup(t, how === 'a switch' ? {} : { timing: { fileBeginMs: 5000 } });
    const m = await start(ctx);
    if (how === 'a switch') await recovered(m);
    else {
      await tick(1200);
      clients()[0].firstPicture();
      await until(() => logged(ctx, 'the recording file began').length, 1000, 'the file');
    }
    const line = { t: 'transcript', src: 'me', text: 'Quite another sentence', start: m.startedAt + 9000, end: m.startedAt + 11_000, ts: m.startedAt + 11_000 };
    const events = [...eventsOf(m), line];
    assert.ok(events.some((e) => e.t === 'unrecorded'), how);
    assert.equal(T.headGap(events, m.startedAt), null, how);
    assert.deepEqual(T.headLines(words, events, m.startedAt), [], how);
    const steady = events.filter((e) => e.t !== 'unrecorded');
    assert.ok(T.headLines(words, steady, m.startedAt).length, 'the same call with a file from its start is filled in');
  }
});

test('when a file began is its own time, also when it was looked at late', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rooms-'));
  const dir = path.join(root, 'aaaa', 'live-1');
  fs.mkdirSync(dir, { recursive: true });
  const from = Date.now() - 500;
  fs.writeFileSync(path.join(dir, 'recording.vdbpart'), '');
  const made = fs.statSync(path.join(dir, 'recording.vdbpart')).birthtimeMs;
  assert.ok(Math.abs((await recordingBeganAt(root, 'live-1', { from, to: Date.now() + 9000 })) - made) <= 1);
  assert.equal(await recordingBeganAt(root, 'live-1', { from: Math.round(made) + 5000, to: Math.round(made) + 9000 }), Math.round(made) + 5000, 'never before the recording');
  assert.equal(await recordingBeganAt(root, 'live-2', { from, to: 42 + from }), 42 + from);
  // A room that can't be read hides nothing in the next one.
  fs.writeFileSync(path.join(root, 'a-file'), '');
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    fs.mkdirSync(path.join(root, 'Locked'));
    fs.chmodSync(path.join(root, 'Locked'), 0);
  }
  assert.equal(await recordingBegan(root, 'live-1'), 'begun');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the last look can\'t read the folder: it is followed on, and still switched when nothing begins', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  const rooms = ctx.rec.recordingsRoot;
  const make = ctx.rec.startRequest;
  let hidden = 0;
  ctx.rec.startRequest = async function (p, what) {
    const r = await make.call(this, p, what);
    if (what === 'The capture session' && !hidden) {
      hidden = 1;
      ctx.rec.recordingsRoot = path.join(rooms, 'nowhere');
      setTimeout(() => (ctx.rec.recordingsRoot = rooms), 60);
    }
    return r;
  };
  await until(() => logged(ctx, 'the recording goes on as it is').length, 2000, 'the last look');
  assert.equal(clients().length, 1);
  await recovered(m);
  assert.equal(said(ctx, SOUND_ONLY), 1);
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

// ---------------------------------------------------------------- the second try with the display

const withDisplay = (c) => channels(c).includes('display');
const begin = (ctx) => start(ctx, 'Weekly sync', { second: true });
const cutsOf = (m) => eventsOf(m).filter((e) => e.t === 'unrecorded');
/** The opening is one stretch without a gap or an overlap, from the call's start to `to`. */
function cutOnce(m, to) {
  const cuts = cutsOf(m);
  assert.equal(cuts[0].from, m.startedAt);
  for (let i = 1; i < cuts.length; i += 1) assert.equal(cuts[i].from, cuts[i - 1].to, 'no second is left out twice');
  assert.equal(cuts[cuts.length - 1].to, to);
  assert.equal(m.openingMs, to - m.startedAt);
}

test('the display works the second time: picture and sound are recorded, and the person is told once', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  const left = m.captureSessionId;
  FakeCaptureClient.blankDisplay = false;
  await until(() => said(ctx, OPENING), 3000, 'the line');
  await tick(200);
  assert.equal(clients().length, 2);
  assert.deepEqual(startOf(clients()[1]).channels, startOf(clients()[0]).channels, 'the same display and both sides');
  assert.equal(running().length, 1);
  assert.notEqual(m.captureSessionId, left);
  assert.equal(infoOf(m).capture_session_id, startOf(clients()[1]).sessionId);
  assert.deepEqual([m.video, m.screen.state, m.captureOn.screen, m.noFile], ['display', 'recording', true, false]);
  assert.deepEqual([said(ctx, OPENING), said(ctx, SOUND_ONLY)], [1, 0]);
  const line = ctx.flashes.find((f) => f.text === OPENING);
  assert.deepEqual([line.kind, line.tag, line.warn], ['hint', 'Recording', false]);
  assert.equal(eventsOf(m).filter((e) => e.t === 'window' && e.state === 'closed').length, 0);
  cutOnce(m, m.capture.recordingAt);
  await ctx.rec.stop('user');
  const fresh = clients()[1];
  fresh.fileReady({ durationSeconds: 1 });
  await until(() => fresh.calls.some((c) => c[1] === 'relayRecording'), 1000, 'the token');
  fresh.delivered();
  await until(() => infoOf(m).export.status === 'ready', 1000, 'the recording');
});

test('the display gives nothing the second time either: the sound alone, the opening left out once, and no third try', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  await recovered(m, 3);
  await tick(300);
  assert.deepEqual(clients().map(withDisplay), [true, true, false]);
  assert.equal(running().length, 1);
  assert.deepEqual([said(ctx, SOUND_ONLY), said(ctx, OPENING)], [1, 0]);
  cutOnce(m, m.capture.recordingAt);
  assert.equal(new Set(clients().map((c) => startOf(c).sessionId)).size, 3, 'a session of its own each');
});

test('one try with the display and one with the sound alone, never more', async (t) => {
  const ctx = setup(t);
  await begin(ctx);
  FakeCaptureClient.blankSound = true;
  await until(() => ctx.rec.status === 'idle', 4000, 'the stop');
  await tick(200);
  assert.deepEqual(clients().map(withDisplay), [true, true, false]);
  assert.equal(said(ctx, KEPT), 1);
  assert.equal(running().length, 0);
});

test('a screen turned off meanwhile is not recorded again', async (t) => {
  for (const when of ['before', 'closing', 'starting']) {
    const ctx = setup(t);
    const m = await begin(ctx);
    FakeCaptureClient.blankDisplay = false;
    if (when === 'closing') clients()[0].shutdown = async function () { await tick(80); this.recording = false; this.ended = true; };
    if (when === 'starting') FakeCaptureClient.startDelayMs = 80;
    if (when !== 'before') await until(() => m.captureDown && (when === 'closing' || clients().length === 2), 2000, when);
    assert.equal((await ctx.rec.pauseDisplay(true)).ok, true, when);
    FakeCaptureClient.startDelayMs = 0;
    await until(() => !m.captureDown && m.video === null, 3000, `${when}: the sound alone`);
    assert.equal(withDisplay(running()[0]), false, when);
    assert.equal(running().length, 1, when);
    const starts = clients().slice(1).map(withDisplay);
    assert.deepEqual(starts, when === 'starting' ? [true, false] : [false], when);
    if (when === 'starting') assert.ok(clients()[1].ended, 'the one with the display was ended');
    assert.deepEqual([said(ctx, OPENING), said(ctx, SOUND_ONLY)], [0, 0], `${when}: they turned it off themselves`);
    assert.deepEqual([m.screen.state, m.screenPaused], ['off', false], when);
  }
});

test('a screen turned off while the second try waits for its file: the button shows off, and nothing is said', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  await until(() => clients().length === 2 && !m.captureDown, 3000, 'the second try');
  assert.equal((await ctx.rec.pauseDisplay(true)).ok, true);
  await recovered(m, 3);
  await tick(100);
  assert.deepEqual([said(ctx, SOUND_ONLY), said(ctx, OPENING)], [0, 0]);
  assert.deepEqual([ctx.rec.screenView().state, ctx.rec.screenView().on, m.captureOn.screen], ['off', false, undefined]);
  assert.equal(withDisplay(running()[0]), false);
});

test('the second start with the display fails, whatever the cause: the sound alone, with its own tries', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  FakeCaptureClient.startFailures = 2; // the display's, and the first one of the sound
  await until(() => !m.captureDown && m.video === null, 4000, 'the sound');
  assert.equal(withDisplay(running()[0]), false);
  assert.deepEqual([ctx.rec.status, said(ctx, SOUND_ONLY), said(ctx, KEPT)], ['recording', 1, 0]);
});

test('the display is gone by then: the sound alone, never another display', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  FakeCaptureClient.blankDisplay = false;
  FakeCaptureClient.displays = [{ id: 'display:7', name: 'Other' }];
  await recovered(m);
  await tick(100);
  assert.deepEqual(clients().slice(1).map(withDisplay), [false]);
  assert.equal(said(ctx, SOUND_ONLY), 1);
});

test('surely the same display, or the sound alone: an id is only a place in the list', async (t) => {
  const main = { id: 'display:0', name: 'Main' };
  const twin = { id: 'display:1', name: 'Main' };
  const changes = {
    'another one in its place': [[main], [{ id: 'display:0', name: 'Other' }]],
    'one of two of the same name gone': [[main, twin], [main]],
    'one more': [[main], [main, twin]],
    'the other one changed': [[main, twin], [main, { id: 'display:1', name: 'Other' }]],
  };
  for (const [what, [before, after]] of Object.entries(changes)) {
    const ctx = setup(t, { before: () => (FakeCaptureClient.displays = before) });
    const m = await begin(ctx);
    FakeCaptureClient.blankDisplay = false;
    FakeCaptureClient.displays = after;
    await recovered(m);
    await tick(100);
    assert.deepEqual([clients().slice(1).map(withDisplay), said(ctx, SOUND_ONLY)], [[false], 1], what);
  }
  // The same list, but the system says a display moved, went or came, or can't say.
  for (const layout of ['another', null]) {
    const ctx = setup(t);
    const m = await begin(ctx);
    FakeCaptureClient.blankDisplay = false;
    ctx.rec.d.displayLayout = () => layout;
    await recovered(m);
    assert.deepEqual(clients().slice(1).map(withDisplay), [false], String(layout));
  }
  // It changes while the second try starts: that one is ended, and nothing of it is kept.
  const ctx = setup(t);
  const m = await begin(ctx);
  FakeCaptureClient.blankDisplay = false;
  FakeCaptureClient.startDelayMs = 80;
  await until(() => clients().length === 2, 2000, 'the second start');
  ctx.rec.d.displayLayout = () => 'another';
  await recovered(m, 3);
  assert.deepEqual(clients().map(withDisplay), [true, true, false]);
  assert.ok(clients()[1].ended);
  assert.equal(infoOf(m).capture_session_id, startOf(clients()[2]).sessionId);
});

test('the display is started again only once the first capture process is gone', async (t) => {
  for (const goes of [true, false]) {
    const ctx = setup(t);
    const m = await begin(ctx);
    FakeCaptureClient.blankDisplay = false;
    const first = clients()[0];
    let gone;
    first.shutdown = () => new Promise((resolve) => (gone = resolve)); // it hangs, and is killed after 3 s
    let killed = 0;
    first.binaryManager.kill = () => {
      killed += 1;
      first.recording = false;
      if (goes) setTimeout(() => { first.ended = true; gone(); }, 20);
    };
    const early = [];
    const watch = setInterval(() => { if (!first.ended && clients().some((c, i) => i && withDisplay(c))) early.push(1); }, 2);
    t.after(() => clearInterval(watch));
    await until(() => clients().length === 2 && !m.captureDown, 6000, 'the next capture');
    clearInterval(watch);
    assert.equal(killed, 1);
    assert.equal(withDisplay(clients()[1]), goes);
    assert.deepEqual(early, []);
  }
});

test('Mute and Pause hold through the second try', async (t) => {
  // Muted before: left out, and off for the call, with the display recorded.
  let ctx = setup(t);
  let m = await begin(ctx);
  FakeCaptureClient.blankDisplay = false;
  await ctx.rec.setMuted('me', true);
  await until(() => said(ctx, OPENING), 3000, 'the recording');
  assert.deepEqual(channels(running()[0]).includes('mic'), false);
  assert.equal(m.video, 'display');
  assert.equal((await ctx.rec.setMuted('me', false)).ok, false);
  assert.equal(said(ctx, STAYS_OFF), 1);
  // The same for their side: the display is recorded without it.
  ctx = setup(t);
  m = await begin(ctx);
  FakeCaptureClient.blankDisplay = false;
  await ctx.rec.setMuted('them', true);
  await until(() => said(ctx, OPENING), 3000, 'the recording');
  assert.deepEqual(channels(running()[0]), ['mic', 'display']);
  assert.deepEqual([m.video, m.leftMuted.them, m.screen.state], ['display', true, 'recording']);
  // Muted while it starts: that start ends, and the display is still tried.
  ctx = setup(t);
  m = await begin(ctx);
  FakeCaptureClient.blankDisplay = false;
  FakeCaptureClient.startDelayMs = 60;
  await until(() => clients().length === 2, 2000, 'the second start');
  await ctx.rec.setMuted('me', true);
  await until(() => said(ctx, OPENING), 3000, 'the recording');
  assert.deepEqual([channels(running()[0]).includes('mic'), withDisplay(running()[0]), running().length], [false, true, 1]);
  assert.ok(clients()[1].ended);
  // Paused while its file is waited for: that time does not count.
  ctx = setup(t);
  m = await begin(ctx);
  await until(() => clients().length === 2 && !m.captureDown, 3000, 'the second try');
  await ctx.rec.pause();
  await tick(300);
  assert.equal(clients().length, 2, 'nothing starts while paused');
  await ctx.rec.resume();
  await recovered(m, 3);
});

test('the microphone can\'t start the second time: the display is still tried, without it', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  FakeCaptureClient.blankDisplay = false;
  FakeCaptureClient.micFails = true;
  await until(() => said(ctx, OPENING), 3000, 'the recording');
  assert.deepEqual([channels(running()[0]).includes('mic'), withDisplay(running()[0])], [false, true]);
  assert.deepEqual([m.absent.me, m.muted.me, m.leftMuted.me], [true, true, false]);
});

test('the second try\'s file begins during the last look: it is the recording', async (t) => {
  const ctx = setup(t);
  const m = await begin(ctx);
  const make = ctx.rec.startRequest;
  let sessions = 0;
  ctx.rec.startRequest = async function (p, what) {
    const r = await make.call(this, p, what);
    if (what === 'The capture session' && (sessions += 1) === 2) clients()[1].firstPicture();
    return r;
  };
  await until(() => said(ctx, OPENING), 3000, 'the line');
  await tick(200);
  assert.equal(clients().length, 2);
  assert.deepEqual([m.video, said(ctx, SOUND_ONLY)], ['display', 0]);
});

test('Stop and Quit during the second try: nothing runs on, and never "Saved"', async (t) => {
  for (const what of ['stop', 'quit']) {
    for (const when of ['starting', 'waiting']) {
      const ctx = setup(t, { timing: { fileSecondMs: 5000 } });
      const m = await begin(ctx);
      if (when === 'starting') FakeCaptureClient.startDelayMs = 100;
      await until(() => clients().length === 2 && (when === 'starting' || !m.captureDown), 2000, 'the second try');
      if (what === 'stop') await ctx.rec.stop('user');
      else await ctx.rec.shutdown();
      await tick(250);
      assert.equal(running().length, 0, `${what}, ${when}`);
      assert.equal(clients().length, 2, `${what}, ${when}`);
      if (what === 'stop') {
        await until(() => infoOf(m).export.status === 'failed', 1000, `${what}, ${when}: the failure`);
        assert.equal(ctx.flashes.filter((f) => f && f.tag === 'Saved').length, 0, when);
      }
    }
  }
});
