'use strict';

/**
 * A recording whose file never begins: a display that gives no picture. The capture program says it records and the
 * live transcript runs, but nothing is kept, not even sound. The controls and a notification say so (recorder.js
 * followFile), and nothing else about the call changes. The fake capture keeps the recorder's own folders
 * (helpers.js openRoom), in a temp folder.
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
const { loadSettings, patchSettings } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 60, finalMinMs: 5, socketCloseMs: 100, wsConnectMs: 200, requestMs: 300, captureStartMs: 1000,
  reconnectMs: [10, 20, 40], reconnectEveryMs: 50, captureRestartMs: 20, captureCommandMs: 300, captureStopWaitMs: 50, captureStopCapMs: 300,
  recoveredFlashMs: 10, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200, livePollMs: 5, lateStreamPollMs: 10, lateStreamWaitMs: 400,
  pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, eventStopMs: [10, 20], indexReadMs: [10, 20],
  fileBeginMs: 120, fileLookMs: 10, fileMissingLookMs: 10, fileRestMs: 20,
};
const SEND = { commandMs: 150, finishWaitMs: 400, lookEveryMs: 25, tokenEveryMs: 40, shutdownMs: 60, resumeMs: 5, restartMs: 20 };

function setup(t, { platform = 'win32', blankDisplay = true, timing, deps } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-not-begun-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  const { sdk } = fakeSdk({ freshTokens: true });
  const logs = [];
  const flashes = [];
  const notes = [];
  const held = []; // the lasting message as the controls get it, each time it changes
  FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  FakeCaptureClient.instant = true;
  FakeCaptureClient.liveAfterMs = 5;
  FakeCaptureClient.displays = [{ id: 'display:0', name: 'Main' }];
  FakeCaptureClient.rooms = path.join(dataDir, 'rooms');
  FakeCaptureClient.blankDisplay = blankDisplay;
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settingsFile),
    patchSettings: (p) => patchSettings(settingsFile, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: {
      state: () => {
        const now = rec.heldMessage()?.text || null;
        if (now !== (held.length ? held[held.length - 1] : null)) held.push(now);
      },
      pill: () => {}, flash: (f) => flashes.push(f), caption: () => {},
    },
    notify: (n) => notes.push(n), openExternal: () => {}, openReview: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform, arch: 'x64', windowRecording: true, screenDefault: 'display',
    recordingsRoot: path.join(dataDir, 'rooms'),
    timing: { ...FAST, ...(timing || {}) }, deliveryTiming: SEND,
    ...(deps || {}),
  });
  clearInterval(rec.ticker);
  t.after(() => rec.shutdown());
  return { rec, logs, flashes, notes, held };
}

const NOT_RECORDED = "Picture and sound aren't being recorded. Stop and record again.";
const clients = () => FakeCaptureClient.instances.filter((c) => c.calls.some((x) => x[0] === 'start'));
const infoOf = (m) => store.readJson(path.join(m.dir, 'info.json'));
const eventsOf = (m) => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
const logged = (ctx, msg) => ctx.logs.filter((l) => l.msg === msg);
const told = (ctx) => ctx.notes.filter((n) => n.body === `${NOT_RECORDED} The transcript so far is kept.`).length;
const saved = (ctx) => ctx.flashes.filter((f) => f && f.tag === 'Saved').length;
const card = (ctx) => ctx.flashes.filter((f) => f && f.slot === 'saved').pop();

async function start(ctx, title = 'Weekly sync') {
  ctx.rec.start({ title });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  return ctx.rec.m;
}
const missing = (m) => until(() => m.fileMissing, 2000, 'the message');

test('the sign: a recording has begun once its folder holds a recording file; anything unreadable is unknown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-not-begun-rooms-'));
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

test('a good display recording: nothing is said, and how long its file took is logged', async (t) => {
  const ctx = setup(t, { blankDisplay: false });
  const m = await start(ctx);
  await tick(300);
  assert.equal(logged(ctx, 'the recording file began').length, 1);
  assert.equal(m.fileMissing, false);
  assert.deepEqual([ctx.held, told(ctx)], [[], 0]);
});

test('a display that gives its first picture late, but in time: nothing is said', async (t) => {
  const ctx = setup(t);
  await start(ctx);
  setTimeout(() => clients()[0].firstPicture(), 40);
  await tick(300);
  assert.equal(logged(ctx, 'the recording file began').length, 1);
  assert.deepEqual([ctx.held, told(ctx)], [[], 0]);
});

test('a display that gives no picture: said on the controls until Stop, once in a notification, and nothing else changes', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  const session = m.captureSessionId;
  await missing(m);
  await tick(200);
  assert.deepEqual(ctx.held, [NOT_RECORDED]);
  assert.equal(ctx.rec.heldMessage().tag, 'Recording');
  assert.equal(told(ctx), 1);
  assert.equal(eventsOf(m).filter((e) => e.t === 'notice' && e.message === NOT_RECORDED).length, 1, 'for Claude, once');
  // The call goes on as it was: the same capture and session, the screen, both sides and the live transcript.
  assert.deepEqual([clients().length, m.captureSessionId, m.video, ctx.rec.status], [1, session, 'display', 'recording']);
  assert.deepEqual([m.muted, m.absent], [{ me: false, them: false }, { me: false, them: false }]);
  await until(() => m.transcribing.me && m.transcribing.them, 1000, 'the live transcript');
  assert.ok(!eventsOf(m).some((e) => ['muted', 'paused', 'unrecorded', 'window'].includes(e.t) && e.state !== 'recording'));
  // Mute and Pause work, and it stays.
  await ctx.rec.setMuted('me', true);
  await ctx.rec.pause();
  await tick(60);
  await ctx.rec.resume();
  await tick(200);
  assert.deepEqual([ctx.held, told(ctx)], [[NOT_RECORDED], 1]);
});

test('the file begins after all: the message goes at once, and the recording is a good one', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await missing(m);
  const c = clients()[0];
  c.firstPicture();
  await until(() => !m.fileMissing, 500, 'the message to go');
  assert.deepEqual(ctx.held, [NOT_RECORDED, null]);
  await tick(200);
  assert.deepEqual([ctx.held.length, told(ctx)], [2, 1]);
  await ctx.rec.stop('user');
  assert.equal(card(ctx).tag, 'Saved');
  c.fileReady({ durationSeconds: 1 });
  await until(() => c.calls.some((x) => x[1] === 'relayRecording'), 1000, 'the token');
  c.delivered();
  await until(() => infoOf(m).export.status === 'ready', 1000, 'the recording');
});

test('Stop after the message: never "Saved", also when the recorder says only later that the file failed', async (t) => {
  for (const late of [0, 60]) {
    const ctx = setup(t);
    FakeCaptureClient.failsAfterMs = late;
    const m = await start(ctx);
    await missing(m);
    await ctx.rec.stop('user');
    assert.equal(ctx.rec.heldMessage(m), null);
    assert.equal(ctx.held.pop(), null, 'gone with Stop');
    await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
    await tick(20);
    assert.equal(saved(ctx), 0, `${late} ms`);
    assert.deepEqual([card(ctx).failed, card(ctx).tag, card(ctx).actions.map((a) => a.id)], [true, 'Couldn’t process the recording', ['open-review']]);
  }
});

test('Stop before the message: "Saved" is never left standing when the recorder says the file failed, on any system', async (t) => {
  for (const platform of ['win32', 'darwin']) {
    for (const late of [0, 60]) {
      const ctx = setup(t, { platform, timing: { fileBeginMs: 5000 } });
      FakeCaptureClient.failsAfterMs = late;
      const m = await start(ctx);
      await tick(30);
      await ctx.rec.stop('user');
      await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
      await tick(20);
      assert.deepEqual([card(ctx).failed, card(ctx).tag], [true, 'Couldn’t process the recording'], `${platform} ${late}`);
      if (!late) assert.equal(saved(ctx), 0);
      assert.deepEqual([ctx.held, told(ctx)], [[], 0]);
    }
  }
});

test('a recording that stops by itself after the message is not called saved either', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await missing(m);
  await ctx.rec.stop('limit', { auto: true });
  assert.ok(ctx.flashes.some((f) => f && f.text === 'Recording stopped. The transcript so far is kept.'));
  assert.ok(ctx.notes.some((n) => n.body.startsWith('"Weekly sync" stopped recording. The transcript so far is kept.')));
  assert.ok(![...ctx.flashes.map((f) => `${f.tag} ${f.text}`), ...ctx.notes.map((n) => n.body)].some((s) => /saved/i.test(s)));
});

test('recording again after it: the next call is a good one, and nothing is said about it', async (t) => {
  const ctx = setup(t);
  await missing(await start(ctx));
  await ctx.rec.stop('user');
  FakeCaptureClient.blankDisplay = false;
  await until(() => ctx.rec.startable(), 2000, 'a start to be possible');
  const m = await start(ctx, 'Again');
  await tick(300);
  assert.equal(m.fileMissing, false);
  assert.deepEqual([ctx.held, told(ctx)], [[NOT_RECORDED, null], 1]);
  await ctx.rec.stop('user');
  assert.equal(card(ctx).tag, 'Saved');
});

test('a folder that can\'t be found is unknown: nothing is said', async (t) => {
  const ctx = setup(t, { deps: { recordingsRoot: path.join(os.tmpdir(), 'callmd-none-here') } });
  await start(ctx);
  await tick(400);
  assert.deepEqual([ctx.held, told(ctx), logged(ctx, 'the recording file has not begun').length], [[], 0, 0]);
});

test('paused or asleep, nothing has to begin: the time starts again after it', async (t) => {
  for (const what of ['pause', 'sleep']) {
    const ctx = setup(t, { timing: { fileBeginMs: 200 } });
    const m = await start(ctx);
    await tick(60);
    if (what === 'pause') await ctx.rec.pause();
    else ctx.rec.onSleep();
    await tick(400);
    assert.equal(m.fileMissing, false, what);
    const again = Date.now();
    if (what === 'pause') await ctx.rec.resume();
    else await ctx.rec.onWake();
    await missing(m);
    assert.ok(Date.now() - again >= 190, what);
  }
});

test('on a Mac it is one line in the log, and nothing is said', async (t) => {
  const ctx = setup(t, { platform: 'darwin' });
  const m = await start(ctx);
  assert.equal(m.video, 'display');
  await tick(400);
  assert.equal(logged(ctx, 'the recording file has not begun').length, 1);
  assert.deepEqual([ctx.held, told(ctx), m.fileMissing], [[], 0, false]);
});

test('the capture ends by itself after the message: its restart has the call, and the message goes', async (t) => {
  const ctx = setup(t);
  const m = await start(ctx);
  await missing(m);
  clients()[0].crash();
  await until(() => clients().length === 2 && !m.captureDown, 2000, 'the restart');
  await until(() => !m.fileMissing, 500, 'the message to go');
  await tick(200);
  assert.deepEqual([ctx.held, told(ctx), ctx.rec.status], [[NOT_RECORDED, null], 1, 'recording']);
});
