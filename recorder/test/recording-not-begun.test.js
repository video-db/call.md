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

const { Recorder, TIMING } = require('../lib/recorder');
const { recordingBegan, recordingsRoot } = require('../lib/recording-file');
const store = require('../lib/store');
const { loadSettings, patchSettings } = require('../lib/settings');
const { atLaunch, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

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
    notify: (n) => {
      const shown = { ...n, up: true };
      notes.push(shown);
      return () => { shown.up = false; };
    },
    openExternal: () => {}, openReview: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform, arch: 'x64', windowRecording: true, screenDefault: 'display',
    recordingsRoot: path.join(dataDir, 'rooms'),
    timing: { ...FAST, ...(timing || {}) }, deliveryTiming: SEND,
    ...(deps || {}),
  });
  clearInterval(rec.ticker);
  atLaunch(rec);
  t.after(() => rec.shutdown());
  return { rec, logs, flashes, notes, held };
}

const NOT_RECORDED = "Picture and sound aren't being recorded. Stop and record again.";
const clients = () => FakeCaptureClient.instances.filter((c) => c.calls.some((x) => x[0] === 'start'));
const infoOf = (m) => store.readJson(path.join(m.dir, 'info.json'));
const eventsOf = (m) => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
const logged = (ctx, msg) => ctx.logs.filter((l) => l.msg === msg);
const told = (ctx) => ctx.notes.filter((n) => n.body.startsWith(NOT_RECORDED)).length;
const FAILED = "Couldn't process the recording.";
const KEPT = `${FAILED} The transcript is kept.`;
const stopped = (ctx) => ctx.flashes.filter((f) => f && f.tag === 'Recording stopped').map((f) => f.text);
/** One line of their side in the live transcript. */
const say = (ctx, m, text = 'Shall we start?') => ctx.rec.addLine(m, { t: 'transcript', ts: Date.now(), src: 'them', text, start: m.startedAt, end: m.startedAt + 20 });
const saved = (ctx) => ctx.flashes.filter((f) => f && f.tag === 'Saved').length;
const card = (ctx) => ctx.flashes.filter((f) => f && f.slot === 'saved').pop();

async function start(ctx, title = 'Weekly sync') {
  ctx.rec.start({ title });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  return ctx.rec.m;
}
const missing = (m) => until(() => m.fileMissing, 2000, 'the message');
/** Counts the looks at the recorder's folder. Its answer waits for so many more of them, however late they come. */
function countLooks(ctx) {
  const root = ctx.rec.recordingsRoot;
  let seen = 0;
  Object.defineProperty(ctx.rec, 'recordingsRoot', { get: () => { seen++; return root; } });
  return (more) => { const to = seen + more; return until(() => seen >= to, 5000, 'the looks'); };
}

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

test('a recording that stops by itself after the message says why it stopped, and is not called saved', async (t) => {
  const notice = (code) => (ctx, m) => { ctx.rec.onCaptureNotice(m, { code, active: true }); return ctx.rec.stopPromise; };
  const idle = (m, paused) => { m.paused = paused; m.ends.idleSince = Date.now() - 30 * 60_000; };
  const stops = [
    [/^Stopped at the 90-minute limit\.$/, (ctx) => ctx.rec.stop('limit', { auto: true })],
    [/^Stopped because the meeting went quiet\.$/, (ctx) => ctx.rec.stop('ended', { auto: true })],
    [/^Recording stopped: the disk is full\.$/, notice('STORAGE_STOPPED')],
    [/^Recording stopped: battery low\.$/, notice('BATTERY_STOPPED')],
    [/^Stopped after 30 minutes paused\.$/, (ctx, m) => { idle(m, true); return ctx.rec.stop('idle', { auto: true, text: ctx.rec.idleStopText(m, Date.now()) }); }],
    [/^Stopped after 30 minutes with both sides muted\.$/, (ctx, m) => { idle(m, false); return ctx.rec.stop('idle', { auto: true, text: ctx.rec.idleStopText(m, Date.now()) }); }],
    [/^Stopped because the computer was asleep for 16 minutes\.$/, (ctx, m) => { ctx.rec.onSleep(); m.sleptAt = Date.now() - 16 * 60_000; return ctx.rec.onWake(); }],
    [/^VideoDB stopped the recording\. Storage error\.$/, (ctx) => ctx.rec.stop('failed', { auto: true, message: 'VideoDB stopped the recording. Storage error.' })],
    [/^The recording stopped\.$/, (ctx) => ctx.rec.stop('failed', { auto: true })],
  ];
  for (const [i, [why, stop]] of stops.entries()) {
    const ctx = setup(t);
    const m = await start(ctx);
    await missing(m);
    const lines = i % 2 === 0;
    if (lines) say(ctx, m);
    await stop(ctx, m);
    const end = lines ? KEPT : FAILED;
    const [said, ...more] = stopped(ctx);
    assert.deepEqual(more, []);
    assert.ok(said.endsWith(` ${end}`), said);
    assert.match(said.slice(0, -end.length - 1), why);
    assert.ok(ctx.notes.some((n) => n.body.startsWith(`"Weekly sync": ${said}`)), JSON.stringify(ctx.notes));
    assert.ok(![...ctx.flashes.map((f) => `${f.tag} ${f.text}`), ...ctx.notes.map((n) => n.body)].some((s) => /saved|what was recorded/i.test(s)), String(why));
  }
});

test('a call that stopped by itself was said to be saved, and its file fails after that: a true notification takes its place', async (t) => {
  for (const lines of [true, false]) {
    const ctx = setup(t, { timing: { fileBeginMs: 5000 } });
    FakeCaptureClient.failsAfterMs = 200;
    const m = await start(ctx);
    if (lines) say(ctx, m);
    await ctx.rec.stop('limit', { auto: true });
    const first = ctx.notes.find((n) => /is saved/.test(n.body));
    assert.equal(first.up, true);
    await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
    await tick(30);
    assert.equal(first.up, false, 'taken away');
    const after = ctx.notes.slice(ctx.notes.indexOf(first) + 1).filter((n) => n.body.includes(FAILED));
    assert.deepEqual(after.map((n) => n.body), [`"Weekly sync": ${lines ? KEPT : FAILED}`], 'once');
    assert.equal(typeof after[0].onClick, 'function');
    assert.equal(card(ctx).failed, true);
  }
  // A Stop the person made was never in a notification: the card is enough.
  const ctx = setup(t, { timing: { fileBeginMs: 5000 } });
  FakeCaptureClient.failsAfterMs = 60;
  const m = await start(ctx);
  await ctx.rec.stop('user');
  await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
  await tick(30);
  assert.deepEqual(ctx.notes.filter((n) => n.body.includes(FAILED)), []);
});

test('the failure of a file is saved, and the work after it breaks off: the next try still takes back what was said', async (t) => {
  const ctx = setup(t, { timing: { fileBeginMs: 5000 } });
  FakeCaptureClient.failsAfterMs = 200;
  const m = await start(ctx);
  say(ctx, m);
  await ctx.rec.stop('limit', { auto: true });
  const first = ctx.notes.find((n) => /is saved/.test(n.body));
  const index = ctx.rec.indexRecording;
  let broke = 0;
  ctx.rec.indexRecording = function (id, info) {
    if (info.export?.status === 'failed' && !broke++) throw new Error('broken off');
    return index.call(this, id, info);
  };
  await until(() => infoOf(m).export.status === 'failed' && !first.up, 1000, 'the correction');
  await tick(60);
  assert.ok(broke > 0);
  assert.equal(ctx.notes.filter((n) => n.body.includes(KEPT)).length, 1);
  assert.equal(store.readJsonLines(path.join(m.dir, 'events.jsonl')).filter((e) => e.t === 'export_failed').length, 1);
});

test('the file begins just before Stop, after the last regular look: a good recording, and called saved', async (t) => {
  for (const auto of [false, true]) {
    const ctx = setup(t, { timing: { fileMissingLookMs: 60_000 } });
    const m = await start(ctx);
    await missing(m);
    clients()[0].firstPicture();
    await ctx.rec.stop(auto ? 'limit' : 'user', { auto });
    assert.equal(infoOf(m).screen.recorded, true);
    if (auto) assert.match(stopped(ctx)[0], /Everything up to now is saved\.$/);
    else assert.deepEqual([card(ctx).tag, card(ctx).failed], ['Saved', undefined]);
  }
});

test('a look at the folder that never answers does not hold up Stop', async (t) => {
  const ctx = setup(t, { timing: { fileLastLookMs: 50 } });
  const m = await start(ctx);
  await missing(m);
  const real = fs.promises.readdir;
  t.after(() => { fs.promises.readdir = real; });
  fs.promises.readdir = (dir, ...rest) => (String(dir).startsWith(ctx.rec.recordingsRoot) ? new Promise(() => {}) : real(dir, ...rest));
  const from = Date.now();
  await ctx.rec.stop('user');
  assert.ok(Date.now() - from < 1500);
  assert.equal(card(ctx).failed, true, 'not known to have begun');
});

test('a call whose file never began does not name the screen; one whose file began and then failed does', async (t) => {
  for (const [platform, wait] of [['win32', true], ['win32', false], ['darwin', false]]) {
    const ctx = setup(t, { platform, timing: { fileBeginMs: wait ? 120 : 5000 } });
    const m = await start(ctx);
    assert.deepEqual(infoOf(m).screen, { app: 'Display 1', recorded: true, apps: ['Display 1'] });
    if (wait) await missing(m);
    await ctx.rec.stop('user');
    await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
    assert.deepEqual(infoOf(m).screen, { app: null, recorded: false, apps: [] }, `${platform} ${wait}`);
  }
  const ctx = setup(t, { blankDisplay: false });
  const m = await start(ctx);
  await ctx.rec.stop('user');
  clients()[0].fileFailed();
  await until(() => infoOf(m).export.status === 'failed', 1000, 'the failure');
  assert.equal(infoOf(m).screen.app, 'Display 1');
});

test('the notification says the transcript is kept only when there is a line', async (t) => {
  for (const lines of [true, false]) {
    const ctx = setup(t);
    const m = await start(ctx);
    if (lines) say(ctx, m);
    await missing(m);
    assert.deepEqual(ctx.notes.map((n) => n.body), [lines ? `${NOT_RECORDED} The transcript so far is kept.` : NOT_RECORDED]);
  }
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
    const ctx = setup(t, { timing: { fileBeginMs: Infinity } });
    const looks = countLooks(ctx);
    const m = await start(ctx);
    await looks(3); // the time runs
    if (what === 'pause') await ctx.rec.pause();
    else ctx.rec.onSleep();
    await looks(2); // the first may have begun before it
    ctx.rec.t.fileBeginMs = 200;
    await tick(400);
    await looks(2);
    assert.equal(m.fileMissing, false, what);
    for (const end = Date.now() + 40; Date.now() < end;); // the next look comes late, and most of the time before it was paused
    const again = Date.now();
    if (what === 'pause') await ctx.rec.resume();
    else await ctx.rec.onWake();
    await missing(m);
    assert.ok(Date.now() - again >= 200, what);
  }
});

test('a resume or a wake looks for the file at once, not only at the next look', async (t) => {
  for (const what of ['pause', 'sleep']) {
    const ctx = setup(t, { timing: { fileLookMs: 600_000, fileBeginMs: Infinity } }); // no other look comes by itself, however slow the first is
    const { pauseFor } = ctx.rec;
    let looked = 0; // the wait after a look has begun
    ctx.rec.pauseFor = function (m, ms, hold) { if (ms === 600_000) looked++; return pauseFor.call(this, m, ms, hold); };
    await start(ctx);
    await until(() => looked === 1, 5000, 'the first look');
    if (what === 'pause') await ctx.rec.pause();
    else ctx.rec.onSleep();
    if (what === 'pause') await ctx.rec.resume();
    else await ctx.rec.onWake();
    await until(() => looked === 2, 5000, `a look after the ${what}`);
  }
});

test('after a long pause or sleep the message comes as soon after it as after the start, and never sooner', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-not-begun-rooms-'));
  fs.mkdirSync(path.join(root, '0123456789ab', 'live-1'), { recursive: true });
  fs.writeFileSync(path.join(root, '0123456789ab', 'live-1', 'relay.json'), '{}');
  let now = Date.now(); // the clock moves only while followFile waits, and the looks are far apart by the end of the pause
  t.mock.method(Date, 'now', () => now);
  for (const what of ['pause', 'sleep']) {
    const from = now;
    let resumed = 0;
    let said = 0;
    const m = { live: true, video: 'display', segments: [], capture: { recordingId: 'live-1' }, paused: false, sleptAt: null };
    const rest = (on) => { if (what === 'pause') m.paused = on; else m.sleptAt = on ? now : null; };
    await Recorder.prototype.followFile.call({
      m, recordingsRoot: root, t: TIMING,
      d: { platform: 'win32', notify() {} }, log() {}, publish() {},
      notice: () => { said = now; m.stopping = true; },
      pauseFor: async (_, ms, hold = () => {}) => {
        let woken = false;
        hold(() => { woken = true; });
        assert.ok(now - from < 300_000, 'the message comes');
        if (now - from >= 1000 && !m.paused && !m.sleptAt && !resumed) rest(true);
        if (now - from > 90_000 && !resumed) {
          assert.equal(ms, TIMING.fileRestMs, 'the looks are far apart by now');
          now += 3000;
          resumed = now;
          rest(false);
          m.fileAgain?.();
          if (woken) return;
          ms -= 3000;
        }
        now += ms;
      },
    }, m);
    assert.ok(said - resumed >= TIMING.fileBeginMs && said - resumed <= TIMING.fileBeginMs + TIMING.fileLookMs, `${what}: said ${said - resumed} ms after it`);
  }
});

test('a folder that can be read only after a minute: the time before that doesn\'t count', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-not-begun-rooms-'));
  const from = Date.now();
  let now = from; // the clock moves only while followFile waits
  t.mock.method(Date, 'now', () => now);
  let found = 0; // the first look that can read it
  let said = 0;
  const m = { live: true, video: 'display', segments: [], capture: { recordingId: 'live-1' }, paused: false, sleptAt: null };
  await Recorder.prototype.followFile.call({
    m, recordingsRoot: root, t: TIMING,
    d: { platform: 'win32', notify() {} }, log() {}, publish() {},
    notice: () => { said = now; m.stopping = true; },
    pauseFor: async (_, ms) => {
      assert.ok(now - from < 300_000, 'the message comes');
      if (now - from > 90_000 && !found) {
        assert.equal(ms, TIMING.fileRestMs, 'the looks are far apart by now');
        fs.mkdirSync(path.join(root, '0123456789ab', 'live-1'), { recursive: true });
        fs.writeFileSync(path.join(root, '0123456789ab', 'live-1', 'relay.json'), '{}');
        found = now + ms;
      }
      now += ms;
    },
  }, m);
  assert.ok(said - found >= TIMING.fileBeginMs && said - found <= TIMING.fileBeginMs + TIMING.fileLookMs, `said ${said - found} ms after it`);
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
