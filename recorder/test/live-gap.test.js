'use strict';

// The live transcript stops coming during a call (the internet drops, VideoDB's live streams are lost): what is noted
// about it, what the controls say, and how the missed lines are filled in from the finished recording.
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const T = require('../lib/transcript');
const { fileClock } = require('../lib/play-time');
const store = require('../lib/store');
const { loadSettings, patchSettings } = require('../lib/settings');
const { atLaunch, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');

const PAUSED = 'Live transcript paused, reconnecting…';
const BACK = 'The live transcript is back.';
const NEVER = /not available for this call/;
const LATE = 'Live transcript is starting late. Still recording.';

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 60, finalMinMs: 5, socketCloseMs: 50, wsConnectMs: 200, requestMs: 150, captureStartMs: 200,
  reconnectMs: [10, 20], reconnectEveryMs: 30, downNoticeMs: 20_000, pingEveryMs: 20, pingDeadMs: 80, captureCommandMs: 100,
  captureStopWaitMs: 30, captureStopCapMs: 200, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200, lateStreamPollMs: 10,
  lateStreamWaitMs: 100, exportFastMs: 50, exportSlowMs: 50, eventStopMs: [5],
};

async function call(t, { sdkOverrides, timing, prepare = () => {}, sides = ['me', 'them'], waitFor = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-gap-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const { sdk, state } = fakeSdk(sdkOverrides);
  prepare(state);
  const settings = path.join(dataDir, 'settings.json');
  const flashes = [];
  const logs = [];
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient, platform: 'linux', arch: 'x64',
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null },
    getSettings: () => loadSettings(settings), patchSettings: (p) => patchSettings(settings, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state() {}, pill() {}, flash: (f) => flashes.push(f), caption() {}, tipNice() {} },
    notify() {}, openExternal() {}, openReview() {},
    fetch: async (url, init) => {
      const tr = /\/rtstream\/([^/]+)\/transcription$/.exec(String(url));
      const body = init && init.body ? JSON.parse(init.body) : {};
      if (tr && body.action === 'start') await state.startTranscriptOn(decodeURIComponent(tr[1]), body);
      return { ok: true, status: 200, json: async () => ({ success: true, data: { status: 'running' } }) };
    },
    timing: { ...FAST, ...timing },
  });
  t.after(async () => {
    await rec.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  await rec.start({ title: 'Weekly sync' });
  await rec.startPromise;
  const m = rec.m;
  await until(() => (waitFor ? waitFor(m) : sides.every((side) => m.transcribing[side] && m.heard[side].length)), 2000, 'the live transcripts');
  const id = { me: 'rts-mic', them: 'rts-sys' };
  return {
    rec, m, state, logs, id,
    said: () => flashes.map((f) => f && f.text).filter((x) => [PAUSED, BACK, LATE].includes(x) || NEVER.test(x || '')),
    events: () => store.readJsonLines(path.join(m.dir, 'events.jsonl')),
    gaps: () => store.readJsonLines(path.join(m.dir, 'events.jsonl')).filter((e) => e.t === 'live_gap'),
    // A line spoken `ago` ms before now.
    say: (src, text, ago = 0) => m.sockets[src].push({ channel: 'transcript', data: { text, is_final: true, start: Date.now() - ago - 5, end: Date.now() - ago } }),
    lost: (active) => m.capture.client.emit('recording-notice', { code: 'LIVE_UNAVAILABLE', severity: 'warning', active, recordingId: 'r1' }),
    // Moves what is known about a lost side into the past, so no test has to wait for real seconds.
    age: (ms) => { for (const side of ['me', 'them']) if (m.away[side]) { m.away[side].noticed -= ms; m.away[side].from = Math.max(0, m.away[side].from - ms); } },
  };
}

/** A call whose live streams do not come, with the recording's time set by hand. */
async function lateCall(t, options = {}) {
  const c = await call(t, { sdkOverrides: { rtstreams: [] }, waitFor: (m) => m.live, ...options });
  let at = 0;
  c.m.clock.elapsedMs = () => at;
  c.at = async (sec) => { at = sec * 1000; await c.rec.tick(); };
  return c;
}

test('a live transcript that does not come: nothing for 30 s, then one line, never again and never "not available"', async (t) => {
  const c = await lateCall(t);
  await c.at(1);
  await c.at(29);
  assert.deepEqual(c.said(), []);
  await c.at(30);
  assert.deepEqual(c.said(), [LATE]);
  for (const sec of [31, 60, 600]) await c.at(sec);
  assert.deepEqual(c.said(), [LATE], 'once in a call');
});

test('a late transcript that comes says nothing more, and a later loss is said as always', async (t) => {
  const c = await lateCall(t);
  await c.at(30);
  c.rec.adoptStreams(c.m, { me: c.state.stream(c.id.me, 'mic:default'), them: c.state.stream(c.id.them, 'system_audio:default') });
  for (const side of ['me', 'them']) c.rec.syncTranscript(c.m, side, { initial: true });
  await until(() => c.m.transcribing.me && c.m.transcribing.them && c.m.liveBegan, 2000, 'the transcripts');
  c.say('me', 'Here we are.', -50);
  await c.at(35);
  assert.deepEqual(c.said(), [LATE], 'the lines simply appear');
  c.lost(true);
  c.age(21_000);
  await c.at(60);
  assert.deepEqual(c.said(), [LATE, PAUSED]);
});

test('a transcript that runs is not late, however quiet the call; before it runs no loss is told as a pause', async (t) => {
  const quiet = await call(t);
  quiet.m.clock.elapsedMs = () => 70_000;
  await quiet.rec.tick();
  assert.deepEqual(quiet.said(), []);
  const never = await lateCall(t);
  never.m.away.me = { from: Date.now() - 25_000, noticed: Date.now() - 25_000 };
  await never.at(25);
  assert.deepEqual(never.said(), [], 'nothing before 30 s');
  await never.at(30);
  assert.deepEqual(never.said(), [LATE]);
});

test('muted sides and a pause start nothing: the 30 s count from when a side is wanted again', async (t) => {
  const c = await lateCall(t);
  await c.at(10);
  c.m.muted.me = true;
  await c.at(20);
  c.m.muted.them = true;
  await c.at(25);
  await c.at(100);
  assert.deepEqual(c.said(), [], 'both sides muted');
  c.m.muted.them = false;
  await c.at(101);
  await c.at(130);
  assert.deepEqual(c.said(), []);
  c.m.paused = true;
  await c.at(131);
  c.m.paused = false;
  await c.at(132);
  await c.at(161);
  assert.deepEqual(c.said(), [], 'the pause began the count again');
  await c.at(162);
  assert.deepEqual(c.said(), [LATE]);
});

test("the plan's limit refuses the live transcript: it is in the log, and the controls say that it is late", async (t) => {
  const refused = () => Object.assign(new Error('Upgrade'), { code: 'feature_requires_pro', data: { error_code: 'feature_requires_pro', message: 'Upgrade', data: { feature: 'live_transcript' } } });
  const refuse = () => { throw refused(); };
  const looks = await lateCall(t, { sdkOverrides: { rtstreams: refuse } });
  const starts = await lateCall(t, { sdkOverrides: {}, prepare: (state) => { state.startTranscriptOn = async () => refuse(); }, waitFor: (m) => m.live && m.stored.me.noCredit && m.stored.them.noCredit });
  for (const [c, how] of [[looks, 'the streams'], [starts, 'the start']]) {
    await until(() => c.logs.some((l) => /plan's limit/.test(l.msg)), 2000, `${how}: the log`);
    await c.at(1);
    await c.at(31);
    assert.deepEqual(c.said(), [LATE], how);
    assert.equal(c.logs.filter((l) => /plan's limit/.test(l.msg)).length, 1, `${how}: one line`);
    assert.equal(c.rec.status, 'recording');
  }
});

test('a start that failed in its own words is not called late as well', async (t) => {
  const c = await lateCall(t);
  c.m.startSaid = { me: true, them: true };
  await c.at(1);
  await c.at(60);
  assert.deepEqual(c.said(), []);
});

test('live lost during a call: silence for 20 s, then one message for both sides, and "back" only when both are heard again', async (t) => {
  const c = await call(t);
  c.lost(true);
  await c.rec.tick();
  assert.deepEqual(c.said(), [], 'nothing in the first 20 s, and never that the call has no live transcript');
  c.age(21_000);
  await c.rec.tick();
  await c.rec.tick();
  assert.deepEqual(c.said(), [PAUSED], 'once, for both sides');
  c.lost(false);
  await tick(20);
  assert.deepEqual(c.said(), [PAUSED], 'the streams being up is not a line');
  c.say('me', 'Can you hear me?');
  await tick(20);
  assert.deepEqual(c.said(), [PAUSED], 'the other side is still missing');
  c.say('them', 'Yes, again.');
  await until(() => c.said().length === 2, 500, 'the second message');
  assert.deepEqual(c.said(), [PAUSED, BACK]);
  // A second cut runs the same cycle again.
  c.lost(true);
  c.age(21_000);
  await c.rec.tick();
  assert.deepEqual(c.said(), [PAUSED, BACK, PAUSED]);
});

test('a short loss says nothing at all, and is noted', async (t) => {
  const c = await call(t);
  c.lost(true);
  c.age(5000);
  c.lost(false);
  c.say('me', 'Hello.');
  c.say('them', 'Hello to you.');
  await until(() => c.gaps().length === 2, 500, 'the gaps');
  assert.deepEqual(c.said(), []);
  assert.deepEqual(c.gaps().map((g) => g.src).sort(), ['me', 'them']);
  assert.ok(c.gaps().every((g) => g.to - g.from >= 5000 && g.to <= Date.now()));
});

test('a late line from before the loss does not end it while the live streams are still lost', async (t) => {
  const c = await call(t);
  c.lost(true);
  c.age(-0);
  c.say('me', 'Said before the internet went.', 15_000);
  await tick(20);
  assert.ok(c.m.away.me, 'still away');
  c.say('me', 'Said just now.', -50);
  await until(() => !c.m.away.me, 500, 'heard again');
  assert.ok(c.m.away.them);
});

test('a dead connection: the gap counts from its last sign of life, and lasts until the transcript really started', async (t) => {
  // Long enough that a busy computer does not take the own side's connection for dead too.
  const pingDeadMs = 500;
  const c = await call(t, { sdkOverrides: { pingable: true }, timing: { pingDeadMs } });
  const ws = c.m.sockets.them;
  await until(() => c.m.heartbeats.them && c.m.heartbeats.them.pongs > 0, 1000, 'a pong');
  c.state.silentStarts = true; // VideoDB says the transcript runs, and it never starts
  ws._connection.answerPings = false;
  await until(() => c.m.sockets.them !== ws && !c.m.socketDown.them && c.m.transcribing.them, 2000, 'the new connection');
  assert.ok(c.m.away.them, 'a connection is not a line');
  const { from, noticed } = c.m.away.them;
  assert.ok(noticed - from >= pingDeadMs, 'from the last pong, not from when it was noticed');
  assert.equal(c.m.gaps[0].from, from);
  await until(() => c.state.transcriptQueries.length, 1000, 'the question for the missed words');
  assert.ok(c.state.transcriptQueries.at(-1).start <= (from - 5000) / 1000 + 1, 'and VideoDB is asked for the words from there on');
  c.age(21_000);
  await c.rec.tick();
  assert.deepEqual(c.said(), [PAUSED]);
  c.m.sockets.them.push({ channel: 'rtstream', data: { type: 'transcript_started' } });
  await until(() => c.gaps().length === 1, 500, 'the gap');
  assert.deepEqual(c.said(), [PAUSED, BACK]);
  assert.equal(c.gaps()[0].src, 'them');
  assert.equal(c.m.away.me, null);
});

test('a line from before the loss that comes late does not end it, whatever lost the live lines', async (t) => {
  const c = await call(t);
  // The connection went and is back, and VideoDB sends what it still had.
  c.rec.liveAway(c.m, 'me', Date.now());
  c.m.away.me.from -= 30_000;
  c.say('me', 'Said half a minute ago.', 28_000);
  await until(() => c.events().some((e) => e.t === 'transcript'), 500, 'the late line is kept');
  assert.ok(c.m.away.me, 'still away');
  assert.deepEqual(c.gaps(), []);
  await tick(5);
  c.say('me', 'Said just now.');
  await until(() => c.gaps().length === 1, 500, 'the gap');
  assert.ok(c.gaps()[0].to - c.gaps()[0].from >= 30_000);
});

test('a loss is noted with when the other side was surely transcribed: not before VideoDB said so, and not after its own loss', async (t) => {
  const c = await call(t);
  const began = c.m.heard.them[0].from;
  c.rec.liveAway(c.m, 'me', Date.now());
  c.m.away.me.from -= 5000;
  await tick(5);
  c.say('me', 'Here again.');
  await until(() => c.gaps().length === 1, 500, 'the first gap');
  const [first] = c.gaps();
  assert.deepEqual(first.other_on, [[began, first.to]], 'from when it began to the end of the gap');
  // Its transcript stops and starts: what lies between is not known.
  await c.rec.setMuted('them', true);
  await until(() => !c.m.transcribing.them, 500, 'off');
  const off = Date.now();
  await tick(10);
  await c.rec.setMuted('them', false);
  await until(() => c.m.transcribing.them && c.m.heard.them.length === 2, 500, 'on again');
  assert.ok(c.m.heard.them[0].to <= off && c.m.heard.them[1].from >= off + 5);
  // Both are lost, the other side a moment later.
  // Counted from when it was heard again, and surely past: taken from the clock, it could be the same moment.
  const at = c.m.heard.them[1].from + 5;
  await until(() => Date.now() > at, 500, 'a later moment');
  c.rec.liveAway(c.m, 'me', at);
  c.m.away.me.from -= 8000;
  c.rec.liveAway(c.m, 'them', at - 1);
  await tick(5);
  c.say('me', 'And again.');
  await until(() => c.gaps().length === 2, 500, 'the second gap');
  assert.equal(c.gaps()[1].other_on.at(-1)[1], at - 1);
});

test('a side that isn\'t recorded at all is noted as that with the other side\'s loss', async (t) => {
  const c = await call(t);
  c.lost(true);
  c.age(10_000);
  c.m.absent.them = true;
  await c.rec.stop();
  assert.deepEqual(c.gaps().map((g) => [g.src, g.other_absent]).filter(([src]) => src === 'me'), [['me', true]]);
});

test('the other side\'s transcript never began: a loss of mine says that nothing is known of it', async (t) => {
  const c = await call(t, { sides: ['me'], prepare: (state) => {
    const start = state.startTranscriptOn;
    state.startTranscriptOn = async (id, body) => { if (id === 'rts-sys') throw new Error('The stream is not capturing audio yet.'); return start(id, body); };
  } });
  await until(() => c.logs.some((l) => l.msg === 'live transcript start failed'), 1000, 'the refusal');
  c.lost(true);
  c.age(10_000);
  await c.rec.stop();
  assert.deepEqual(c.gaps().map((g) => [g.src, g.other_on]), [['me', []]]);
});

test('Stop before a dead connection was noticed: it counts as lost since its last sign of life', async (t) => {
  const c = await call(t, { sdkOverrides: { pingable: true }, timing: { pingDeadMs: 60_000 } });
  await until(() => c.m.heartbeats.them.pongs > 0 && c.m.heartbeats.me.pongs > 0, 1000, 'pongs');
  c.m.sockets.them._connection.answerPings = false;
  await tick(30);
  const seen = c.m.heartbeats.them.lastSeen;
  c.rec.t.pingEveryMs = 20;
  await until(() => Date.now() - seen > 3200, 5000, 'long enough to be a gap');
  assert.equal(c.m.away.them, null, 'not noticed yet');
  await c.rec.stop();
  const [g] = c.gaps().filter((x) => x.src === 'them');
  assert.ok(g, 'noted');
  assert.equal(g.from, seen);
});

test('a muted side starts no message; unmuted while live is still lost, it counts from then', async (t) => {
  const c = await call(t);
  await c.rec.setMuted('me', true);
  await until(() => !c.m.transcribing.me, 500, 'the mic transcript off');
  c.lost(true);
  assert.equal(c.m.away.me, null);
  await c.rec.setMuted('them', true);
  c.age(21_000);
  await c.rec.tick();
  assert.deepEqual(c.said(), [], 'both muted');
  const at = Date.now();
  await c.rec.setMuted('me', false);
  assert.ok(c.m.away.me.from >= at);
  await c.rec.tick();
  assert.deepEqual(c.said(), [], 'its own 20 s begin now');
});

test('a paused recording starts no message, and its 20 s begin again when it goes on', async (t) => {
  const c = await call(t);
  c.lost(true);
  await c.rec.pause();
  c.age(21_000);
  await c.rec.tick();
  assert.deepEqual(c.said(), []);
  await c.rec.resume();
  await c.rec.tick();
  assert.deepEqual(c.said(), []);
  c.age(21_000);
  await c.rec.tick();
  assert.deepEqual(c.said(), [PAUSED]);
});

test('Stop while a side is away notes the gap up to Stop, before the call ends', async (t) => {
  const c = await call(t);
  c.lost(true);
  c.age(30_000);
  await c.rec.stop();
  const events = c.events();
  assert.equal(c.gaps().length, 2);
  assert.ok(events.findIndex((e) => e.t === 'live_gap') < events.findIndex((e) => e.t === 'ended'));
  assert.ok(!c.said().includes(BACK));
});

test('a call without a loss has no gap, and says nothing', async (t) => {
  const c = await call(t);
  c.say('me', 'Hello.');
  c.say('them', 'Hi.');
  await tick(20);
  await c.rec.tick();
  await c.rec.pause();
  await c.rec.resume();
  await c.rec.setMuted('me', true);
  await c.rec.setMuted('me', false);
  await tick(30);
  await c.rec.stop();
  assert.deepEqual(c.gaps(), []);
  assert.deepEqual(c.said(), []);
  assert.equal(c.state.transcriptQueries.length, 0);
});

// ------------------------------------------------- where the missed lines go, and whose they are

const START = Date.parse('2026-12-20T19:00:00Z');
const at = (sec) => START + sec * 1000;
const line = (src, from, to, text) => ({ t: 'transcript', ts: at(to), src, text, start: at(from), end: at(to) });
// on: when the other side was known to be transcribed, as noted with a loss; all the time unless a test says otherwise.
const gap = (src, from, to, on = [[from - 20, to]]) => ({ t: 'live_gap', ts: at(to), src, from: at(from), to: at(to), other_on: on.map((x) => x.map(at)) });
/** The words of a sentence as the index gives them: evenly over its time, in seconds of the recording. */
const spoken = (from, to, text, speaker) => text.split(' ').map((word, i, all) => {
  const step = (to - from) / all.length;
  return { word, start: from + i * step, end: from + (i + 0.9) * step, ...(speaker ? { speaker } : {}) };
});
const placed = (r) => r.lines.map((l) => [l.src, Math.round((l.start - START) / 1000), l.text]);

// An ordinary call in turns: the other side's live transcript is away from 20 to 50 s.
const TURNS = [
  ['me', 1, 5, 'Shall we begin with the budget for next year'],
  ['them', 6, 11, 'Yes I sent the numbers around on Monday morning'],
  ['me', 12, 17, 'I read them and have two questions about travel'],
  ['them', 24, 29, 'Travel went up because of the Berlin office'],
  ['me', 31, 35, 'That makes sense to me thank you'],
  ['them', 37, 43, 'The second question was about the new laptops'],
  ['me', 52, 56, 'Exactly how many do we need this time'],
  ['them', 58, 63, 'Twelve of them before the end of March'],
];
const VOICE = { me: 'A', them: 'B' };
const indexOf = (turns, { voices = true, shift = () => 0 } = {}) => turns.flatMap(([src, a, b, text]) => spoken(a + shift(a), b + shift(a), text, voices ? VOICE[src] : undefined));
const liveOf = (turns, missing) => turns.filter(([src, a]) => !missing.some(([s, from, to]) => s === src && a >= from && a < to)).map((x) => line(...x));
const missing = (...gaps) => [...liveOf(TURNS, gaps), ...gaps.map((g) => gap(...g))];

test('one side away: its lines are filled in at their place, and the other side\'s are not said twice', () => {
  const r = T.gapLines(indexOf(TURNS, { voices: false }), missing(['them', 20, 50]), START);
  assert.deepEqual(placed(r), [['them', 24, TURNS[3][3]], ['them', 37, TURNS[5][3]]]);
  assert.ok(r.lines.every((l) => l.filled === true && l.t === 'transcript'));
  assert.equal(r.unplaced, 0);
  // In the transcript everything is in the order it was said, once.
  const events = missing(['them', 20, 50]);
  assert.deepEqual(T.segmentsFrom([...events, ...r.lines], START).map((s) => s.text), TURNS.map((x) => x[3]));
});

test('both sides away at once: the words come back without a speaker, however clear the voices look, and a new line begins at another voice', () => {
  const r = T.gapLines(indexOf(TURNS), missing(['me', 20, 50], ['them', 20, 50]), START);
  assert.deepEqual(r.lines.map((l) => [l.t, l.src, l.text, l.filled]), [3, 4, 5].map((i) => ['unnamed', undefined, TURNS[i][3], true]));
  assert.deepEqual(r.lines.map((l) => Math.round((l.start - START) / 1000)), [24, 31, 37]);
  // Without the index's voices the same words come back; only where a line breaks changes (here nothing ends a sentence).
  assert.deepEqual(T.gapLines(indexOf(TURNS, { voices: false }), missing(['me', 20, 50], ['them', 20, 50]), START).lines.map((l) => [l.t, l.text]), [['unnamed', [3, 4, 5].map((i) => TURNS[i][3]).join(' ')]]);
  // Where only one was away its lines have their side.
  const one = missing(['me', 20, 36], ['them', 20, 50]);
  assert.deepEqual(T.missedSpans(one, START), { me: [], them: [[36, 50]], both: [[17, 36]] });
  assert.deepEqual(T.gapLines(indexOf(TURNS), one, START).lines.map((l) => [l.src, l.text]), [[undefined, TURNS[3][3]], [undefined, TURNS[4][3]], ['them', TURNS[5][3]]]);
});

test('an unnamed line ends at another voice, at a silence of 2 s after a sentence, or when it is long', () => {
  const both = [['me', 20, 110], ['them', 20, 110]];
  const around = [TURNS[0], TURNS[1], TURNS[2], ['me', 112, 116, TURNS[6][3]], ['them', 118, 123, TURNS[7][3]]];
  const events = [...around.map((x) => line(...x)), ...both.map((g) => gap(...g))];
  const fill = (...said) => T.gapLines([...indexOf(around), ...said.flat()].sort((a, b) => a.start - b.start), events, START).lines.map((l) => l.text);
  const one = (from, to, text) => spoken(from, to, text, 'A');
  assert.deepEqual(fill(one(24, 26, 'We could move the'), one(30, 32, 'launch to May.')), ['We could move the launch to May.'], 'a pause inside a sentence');
  assert.deepEqual(fill(one(24, 26, 'Good news.'), one(27, 30, 'The launch is in May.')), ['Good news. The launch is in May.'], 'a short pause after one');
  assert.deepEqual(fill(one(24, 26, 'The launch is in May.'), one(29, 32, 'Who tells the press?')), ['The launch is in May.', 'Who tells the press?'], 'a long one');
  assert.deepEqual(fill(one(24, 26, 'We could move the'), spoken(26, 28, 'launch to May.', 'B')), ['We could move the', 'launch to May.'], 'another voice, sentence or not');
  assert.deepEqual(fill(one(24, 26, 'We could move'), spoken(26, 27, 'the launch'), spoken(27, 28, 'to May.', 'B')), ['We could move the launch', 'to May.'], 'also after words the index gives no voice');
  // The end of a sentence in other scripts, and with a quote after it.
  assert.deepEqual(fill(one(24, 26, 'बैठक सोमवार को है।'), one(29, 32, 'एजेंडा कौन भेजेगा?')), ['बैठक सोमवार को है।', 'एजेंडा कौन भेजेगा?']);
  assert.deepEqual(fill(one(24, 26, 'He said “maybe.”'), one(29, 32, 'Then he left.')), ['He said “maybe.”', 'Then he left.']);
  // Long: from 30 words at the end of the sentence, and at 45 without one.
  const count = (n, from = 1) => Array.from({ length: n }, (_, i) => `w${from + i}`).join(' ');
  assert.deepEqual(fill(one(24, 40, `${count(20)}. ${count(15, 21)}. ${count(5, 36)}.`)).map((x) => x.split(' ').length), [35, 5]);
  // 10 s of silence, whatever stands before it: the words after it get their own time.
  assert.deepEqual(fill(one(24, 26, 'we could move the'), one(36.5, 39, 'launch to may')), ['we could move the', 'launch to may']);
  assert.deepEqual(fill(one(24, 26, 'we could move the'), one(35, 38, 'launch to may')), ['we could move the launch to may'], 'a little under it');
  // No punctuation at all: a shorter silence says nothing, so another voice or 45 words.
  assert.deepEqual(fill(one(24, 50, count(60)), one(55, 75, count(40, 61))).map((x) => x.split(' ').length), [45, 45, 10]);
  // Lines with a side keep their rule: one a sentence, and a new one after a silence.
  const side = [...around.map((x) => line(...x)), gap('them', 20, 110)];
  assert.deepEqual(T.gapLines([...indexOf(around), ...spoken(24, 26, 'Good news.', 'B'), ...spoken(27, 30, 'The launch is in May.', 'B')].sort((a, b) => a.start - b.start), side, START).lines.map((l) => l.text), ['Good news.', 'The launch is in May.']);
});

test('a missed line never begins before the first live line: what is before it is on the recording\'s own clock', () => {
  const around = TURNS.filter((x) => x[1] > 11);
  const events = [line('me', 1, 1.3, 'Hi'), ...around.map((x) => line(...x)), gap('them', 0, 11, [[0, 11]])].sort((a, b) => a.ts - b.ts);
  // One long word, from before the first live line to after it.
  const words = [{ word: 'Welcome', start: 0.4, end: 3, speaker: 'B' }, ...spoken(3, 5, 'to the call', 'B'), ...indexOf(around)];
  const [first] = T.gapLines(words, events, START).lines;
  assert.deepEqual([first.text, first.start], ['Welcome to the call', at(1)]);
  // So a click on it plays by the call's time.
  const info = { started_at: new Date(START).toISOString(), ended_at: new Date(at(70)).toISOString(), export: { status: 'ready', source: 'file', length_sec: 74, began_at: new Date(at(-4)).toISOString() } };
  assert.equal(fileClock({ info, events: [...events, first] }).headTo, undefined);
});

test('an unnamed line is in what is read, and in nothing that counts or names the sides', () => {
  const events = missing(['me', 20, 50], ['them', 20, 50]);
  const all = [...events, ...T.gapLines(indexOf(TURNS), events, START).lines];
  const lines = T.linesFrom(all, START);
  assert.deepEqual(lines.map((s) => s.text), TURNS.map((x) => x[3]), 'in the order it was said');
  assert.deepEqual(lines.filter((s) => s.unnamed).map((s) => s.src), [null, null, null]);
  assert.deepEqual(T.segmentsFrom(all, START), T.segmentsFrom(events, START), 'who asks for the sides\' lines gets the same as before');
  const page = T.renderTranscriptMarkdown({ title: 'Budget', startedAt: START, durationSec: 65 }, lines);
  assert.match(page, /\*\*\[00:24\] Unknown speaker:\*\* Travel went up/);
  assert.equal((page.match(/Unknown speaker/g) || []).length, 3);
  assert.equal(T.renderPlainLines(lines)[3], `[00:24] Unknown speaker: ${TURNS[3][3]}`);
  // The model of the call: every number is the same as without them.
  const R = require('../lib/review');
  const info = { title: 'Budget', started_at: new Date(START).toISOString(), ended_at: new Date(START + 65_000).toISOString(), duration_sec: 65, status: 'complete' };
  const { lines: read, ...numbers } = R.buildReview({ info, events: all }, { now: START + 100_000 });
  const { lines: before, ...same } = R.buildReview({ info, events }, { now: START + 100_000 });
  assert.equal(read.length, before.length + 3);
  assert.deepEqual(numbers, same);
});

test('the summary and the coach read an unnamed line as one, and nobody is given what it says', () => {
  const S = require('../lib/summary-ai');
  const AI = require('../lib/coach-ai');
  const R = require('../lib/review');
  const events = missing(['me', 20, 50], ['them', 20, 50]);
  const all = [...events, ...T.gapLines(indexOf(TURNS), events, START).lines];
  const model = (list) => R.buildReview({ info: { title: 'Budget', started_at: new Date(START).toISOString(), duration_sec: 65, status: 'complete' }, events: list }, { now: START + 100_000 });
  const sources = S.summarySources(model(all).lines);
  assert.deepEqual(sources.slice(2, 7).map((x) => x.speaker), ['You', 'Unknown speaker', 'Unknown speaker', 'Unknown speaker', 'You']);
  assert.match(S.summaryPrompt(sources), /never give an owner to a task or a promise that comes from one/);
  assert.doesNotMatch(S.summaryPrompt(S.summarySources(model(events).lines)), /Unknown speaker/, 'any other call\'s prompt is as it was');
  const prompt = AI.reviewPrompt(model(all));
  assert.match(prompt, /\[00:24\] Unknown speaker: Travel went up/);
  assert.match(prompt, /never coach the person on them/);
  assert.doesNotMatch(AI.reviewPrompt(model(events)), /Unknown speaker/);
  // An earlier Call.md names a quote by its time, so an unnamed one has its time under another name.
  const summary = S.parseSummary({ overview: [{ text: 'Travel went up.', source: 3 }, { text: 'Twelve laptops.', source: 7 }] }, sources);
  assert.deepEqual(summary.overview.map((x) => [x.at, x.unnamed_at === undefined ? null : Math.round(x.unnamed_at)]), [[undefined, 24], [58, null]]);
  assert.match(S.summaryMarkdown({ title: 'Budget', startedAt: START, durationSec: 65 }, { ...summary, keyPoints: [], decisions: [], actionItems: [] }), /Travel went up\. \(00:24\)/);
});

test('everything a person or an assistant reads has the unnamed lines, each on its own, and one ⓘ per run', () => {
  const R = require('../lib/review');
  const { transcriptTurns } = require('../ui/call-transcript');
  const { renderTranscript } = require('../lib/review-page/sections');
  const events = missing(['me', 20, 50], ['them', 20, 50]);
  const all = [...events, ...T.gapLines(indexOf(TURNS), events, START).lines];
  const model = (list) => R.buildReview({ info: { title: 'Budget', started_at: new Date(START).toISOString(), duration_sec: 65, status: 'complete' }, events: list }, { now: START + 100_000 });
  // The call page.
  const turns = transcriptTurns(model(all).lines);
  assert.deepEqual(turns.map((x) => [x.name, x.lines.length, Boolean(x.first)]), [['You', 1, false], ['Them', 1, false], ['You', 1, false], ['Unknown speaker', 1, true], ['Unknown speaker', 1, false], ['Unknown speaker', 1, false], ['You', 1, false], ['Them', 1, false]]);
  assert.deepEqual(transcriptTurns(model(all).lines, 'berlin').map((x) => [x.name, x.first]), [['Unknown speaker', true]], 'a search finds them');
  // The browser page, and the public one, which is the same document.
  const html = renderTranscript(model(all));
  assert.equal((html.match(/<li class="tr-row l-unnamed">/g) || []).length, 3);
  assert.equal((html.match(/<\/i>Unknown speaker<\/span>/g) || []).length, 3);
  assert.equal((html.match(/title="These words were filled in after the call\./g) || []).length, 1);
  assert.match(html, />8 lines</);
  assert.doesNotMatch(renderTranscript(model(events)), /unnamed|Unknown speaker/, 'any other call\'s page is as it was');
  // What an assistant reads on this computer.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-gap-'));
  useMeetingsDir(root);
  const id = '2026-12-20-1900-budget';
  fs.mkdirSync(path.join(root, id));
  fs.writeFileSync(path.join(root, id, 'info.json'), JSON.stringify({ title: 'Budget', started_at: new Date(START).toISOString(), duration_sec: 65 }));
  fs.writeFileSync(path.join(root, id, 'events.jsonl'), `${all.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const read = require('../lib/local-mcp').callContext(id, { fields: ['transcript'] });
  assert.equal(read.transcript.total, 8);
  assert.equal(read.transcript.lines[3], `[00:24] Unknown speaker: ${TURNS[3][3]}`);
});

test('a line cut by the loss is not said twice at the edges', () => {
  const turns = [...TURNS.slice(0, 3), ['them', 24, 33, 'Travel went up because of the Berlin office and the summer fair']];
  const events = [...liveOf(TURNS.slice(0, 3), []), line('them', 24, 27, 'Travel went up because'), gap('them', 26, 50), line('them', 58, 63, TURNS[7][3])];
  const r = T.gapLines([...indexOf(turns), ...indexOf(TURNS.slice(7))], events, START);
  assert.deepEqual(placed(r).map((x) => x[2]), ['of the Berlin office and the summer fair']);
});

test('several words the index could not tell apart are left out', () => {
  const words = [...indexOf(TURNS.filter((_, i) => i !== 3)), { word: '104105106', start: 22, end: 30, speaker: 'B' }];
  assert.deepEqual(placed(T.gapLines(words, missing(['them', 20, 50]), START)).map((x) => x[2]), [TURNS[5][3]]);
});

test('lines before and after that give different clocks: nothing is guessed', () => {
  const words = indexOf(TURNS, { shift: (a) => (a > 50 ? 6 : 0) });
  const r = T.gapLines(words, missing(['them', 20, 50]), START);
  assert.deepEqual([r.lines.length, r.unplaced], [0, 1]);
});

test('a recording whose clock runs behind the call\'s is lined up by the lines around the gap', () => {
  const r = T.gapLines(indexOf(TURNS, { shift: () => -3 }), missing(['them', 20, 50]), START);
  assert.deepEqual(placed(r), [['them', 24, TURNS[3][3]], ['them', 37, TURNS[5][3]]]);
});

test('live lines that begin and end outside their words, and turns that open alike, still give the clock', () => {
  const turns = TURNS.map(([src, a, b, text], i) => [src, a, b, i % 2 ? `As far as I know ${text}` : `Just to confirm ${text}`]);
  const live = liveOf(turns, [['them', 20, 50]]).map((e) => ({ ...e, start: e.start - 600, end: e.end + 600 }));
  const r = T.gapLines(indexOf(turns), [...live, gap('them', 20, 50)], START);
  assert.equal(r.unplaced, 0);
  assert.deepEqual(placed(r).map((x) => x[2]), [turns[3][3], turns[5][3]]);
});

test('one side away, voices unclear: the first word of the other side\'s turn, just before its live line, is not taken for the missing side\'s', () => {
  const live = liveOf(TURNS, [['them', 20, 50]]).map((e) => (e.src === 'me' && e.start === at(31) ? { ...e, start: e.start + 800 } : e));
  const r = T.gapLines(indexOf(TURNS, { voices: false }), [...live, gap('them', 20, 50)], START);
  assert.deepEqual(placed(r).map((x) => x[2]), [TURNS[3][3], TURNS[5][3]]);
});

test('a voice of the index known as the other side\'s is not given to the missing side', () => {
  const extra = ['me', 44, 48, 'one more thing about the travel'];
  const words = [...indexOf(TURNS), ...spoken(44, 48, extra[3], 'A')];
  assert.deepEqual(placed(T.gapLines(words, missing(['them', 20, 50]), START)).map((x) => x[2]), [TURNS[3][3], TURNS[5][3]]);
  // A voice heard on both sides now and then says nothing, so what no live line of the other side has is the missing side's.
  const muddled = words.map((w, i) => (i % 9 ? w : { ...w, speaker: w.speaker === 'A' ? 'B' : 'A' }));
  assert.ok(placed(T.gapLines(muddled, missing(['them', 20, 50]), START)).some((x) => x[2].includes('one more thing')));
});

test('a pause: before the gap the lines are still placed; inside it nothing is put into the pause', () => {
  const pause = (a, b) => [{ t: 'paused', ts: at(a) }, { t: 'resumed', ts: at(b) }];
  const before = T.gapLines(indexOf(TURNS), [...missing(['them', 20, 50]), ...pause(17.5, 19)].sort((a, b) => a.ts - b.ts), START);
  assert.deepEqual(placed(before).map((x) => x[2]), [TURNS[3][3], TURNS[5][3]]);
  const spans = T.missedSpans([...missing(['them', 20, 50]), ...pause(30, 36)].sort((a, b) => a.ts - b.ts), START);
  assert.deepEqual(spans.them, [[11, 30], [36, 50]]);
  const within = T.gapLines(indexOf([...TURNS, ['them', 31, 35, 'words heard in the pause']]), [...missing(['them', 20, 50]), ...pause(30, 36)].sort((a, b) => a.ts - b.ts), START);
  assert.deepEqual(placed(within).map((x) => x[2]), [TURNS[3][3], TURNS[5][3]]);
  // After a pause with no line to check the clock by, nothing is guessed.
  const alone = [line('me', 1, 2, 'Hello'), ...pause(5, 15), gap('them', 20, 50)];
  assert.deepEqual(T.gapLines(indexOf(TURNS.slice(3, 6)), alone, START), { lines: [], unplaced: 1, why: ['no live line near it was found in the index'] });
});

test('after a sleep the recording is behind the call: no voice is taken for the wrong side from words said then', () => {
  // I talk nearly all the time. The computer sleeps from 60 to 66 s, so later words stand 6 s earlier in the recording.
  const mine = [];
  for (let t = 3; t < 300; t += 10) if ((t < 50 || t > 66) && t !== 253) mine.push(['me', t, t + 6, `Point ${t} is about the plan that we have for the coming spring and summer`]);
  const answer = ['them', 209.2, 212.8, 'That is fine with me and I will tell all the others'];
  const lost = ['them', 253, 257, 'We should ask the office in Berlin about the travel first'];
  const events = [...[...mine, answer].map((x) => line(...x)), { t: 'slept', ts: at(66), from: at(60), to: at(66) }, gap('them', 250, 262)].sort((a, b) => a.ts - b.ts);
  const index = [...mine, answer, lost].flatMap(([src, a, b, text]) => spoken(a - (a > 66 ? 6 : 0), b - (a > 66 ? 6 : 0), text, VOICE[src])).sort((a, b) => a.start - b.start);
  assert.deepEqual(placed(T.gapLines(index, events, START)), [['them', 253, lost[3]]]);
});

test('a muted side missed nothing while it was muted', () => {
  const events = [...missing(['me', 20, 50]), { t: 'muted', ts: at(19.5), src: 'me', muted: true }, { t: 'muted', ts: at(40), src: 'me', muted: false }].sort((a, b) => a.ts - b.ts);
  assert.deepEqual(T.missedSpans(events, START).me, [[17, 19.5], [40, 50]]);
});

test('both lost in the middle of an answer: their words are never given to me', () => {
  // I speak until 38 s; they last spoke at 11 s and answer from 39 s; live goes for both at 45 s.
  const turns = [['me', 1, 5, TURNS[0][3]], ['them', 6, 11, TURNS[1][3]], ['me', 30, 38, 'So could you do it for half the price we said before'], ['them', 39, 44, 'I cannot agree to that price'], ['me', 62, 66, TURNS[6][3]], ['them', 68, 73, TURNS[7][3]]];
  const live = turns.filter((x) => x[1] !== 39).map((x) => line(...x));
  for (const voices of [false, true]) for (const [mine, theirs] of [[[45, 60], [45, 60]], [[45, 60], [52, 60]], [[45, 55], [57, 60]], [[52, 60], [45, 60]]]) {
    const r = T.gapLines(indexOf(turns, { voices }), [...live, gap('me', ...mine), gap('them', ...theirs)], START);
    assert.deepEqual(r.lines.filter((l) => l.src === 'me'), [], `mine lost at ${mine}, theirs at ${theirs}`);
    assert.deepEqual(r.lines.map((l) => [l.t, l.text]), [['unnamed', turns[3][3]]], `mine lost at ${mine}, theirs at ${theirs}`);
  }
});

test('the other side lost for a moment in the middle of its answer, too short to be noted: the answer is not given to me', () => {
  // They answer from 39 s; live goes for both at 45 s and comes back for them at 47.5 s, for me only at 80 s.
  const turns = [['me', 1, 5, TURNS[0][3]], ['them', 6, 11, TURNS[1][3]], ['me', 30, 38, 'So could you do it for half the price we said before'], ['them', 39, 44, 'I cannot agree to that price'], ['me', 62, 66, TURNS[6][3]], ['me', 84, 88, TURNS[2][3]]];
  const live = [...turns.filter(([, a]) => a !== 39 && a !== 62).map((x) => line(...x)), line('them', 90, 95, TURNS[7][3])]; // heard to the end
  const fill = (on, extra = [], said = turns, voices = false) => T.gapLines(indexOf(said, { voices }), [...live, gap('me', 45, 80, on), ...extra].sort((a, b) => a.ts - b.ts), START).lines.map((l) => [l.src ?? null, l.text]);
  for (const voices of [false, true]) {
    for (const end of [45, 44.5, 46]) assert.deepEqual(fill([[25, end], [47.5, 80]], [], turns, voices), [[null, turns[3][3]], ['me', turns[4][3]]], `voices ${voices}, theirs lost at ${end}`);
  }
  // They are still speaking when their live transcript is back at 47 s: it does not have the word they were in.
  const long = [...turns.slice(0, 3), ['them', 39, 48, turns[3][3]], ...turns.slice(4)];
  assert.deepEqual(fill([[25, 45], [47, 80]], [], long), [[null, turns[3][3]], ['me', turns[4][3]]]);
  // Muted at 45 s, not lost: what they said before it came live, so what is missing is mine.
  const mute = [{ t: 'muted', ts: at(45), src: 'them', muted: true }, { t: 'muted', ts: at(47), src: 'them', muted: false }];
  const mine = [...turns.slice(0, 3), ['me', 39, 44, turns[3][3]], ...turns.slice(4)];
  assert.deepEqual(fill([[25, 45.2], [47.5, 80]], [...mute, line('them', 44.2, 45, 'Right')], mine), [['me', turns[3][3]], ['me', turns[4][3]]]);
});

test('two stretches side by side with slightly different clocks: the word at their edge is filled in once', () => {
  const turns = [['me', 1, 5, TURNS[0][3]], ['them', 6, 11, TURNS[1][3]], ['me', 30, 38, 'So could you do it for half the price we said before'], ['them', 39, 49.4, 'I cannot agree to that price'], ['them', 52, 57, TURNS[7][3]], ['me', 62, 66, TURNS[6][3]], ['me', 84, 88, TURNS[2][3]]];
  const live = [...turns.filter(([, a]) => a !== 39 && a !== 62).map((x) => line(...x)), line('them', 90, 95, TURNS[1][3])];
  const words = indexOf(turns, { voices: false, shift: (a) => (a === 52 ? 0.8 : 0) });
  const lines = T.gapLines(words, [...live, gap('me', 45, 80, [[25, 45], [47, 80]])], START).lines.map((l) => [l.src ?? null, l.text]);
  assert.deepEqual(lines, [[null, turns[3][3]], ['me', turns[5][3]]]);
});

test('a word gets a side only where the other side is known to have been transcribed, or was muted', () => {
  const events = (on, extra = []) => [...missing(['me', 20, 50]).filter((e) => e.t !== 'live_gap'), gap('me', 20, 50, on), ...extra].sort((a, b) => a.ts - b.ts);
  const sides = (list, voices = false) => T.gapLines(indexOf(TURNS, { voices }), list, START).lines.map((l) => [l.src ?? null, l.text]);
  const mine = TURNS[4][3];
  assert.deepEqual(sides(events([[0, 50]])), [['me', mine]]);
  // Its transcript never began: no line of theirs and nothing noted. Not mine, with or without voices.
  const theirs = [TURNS[3][3], TURNS[4][3], TURNS[5][3]];
  for (const voices of [false, true]) {
    const never = events([]).filter((e) => e.src !== 'them');
    const lines = sides(never, voices);
    assert.ok(lines.length && lines.every(([src]) => src === null), JSON.stringify(lines));
    assert.equal(lines.map((l) => l[1]).join(' '), theirs.join(' '));
  }
  // It began in the middle of my loss, after what I said.
  assert.deepEqual(sides(events([[36, 50]])), [[null, mine]]);
  // A note without it, or with something else in it, proves nothing.
  assert.deepEqual(sides(events([[0, 50]]).map((e) => { const { other_on: _, ...rest } = e; return rest; })), [[null, mine]]);
  assert.deepEqual(sides(events([[0, 50]]).map((e) => (e.t === 'live_gap' ? { ...e, other_on: ['x', null, [2]] } : e))), [[null, mine]]);
  // Muted, nothing of it is in the recording.
  const muted = [...events([]).filter((e) => e.src !== 'them' || e.end <= at(12)), { t: 'muted', ts: at(18), src: 'them', muted: true }].sort((a, b) => a.ts - b.ts);
  assert.deepEqual(T.gapLines(indexOf([...TURNS.slice(0, 3), TURNS[4], TURNS[6]], { voices: false }), muted, START).lines.map((l) => [l.src, l.text]), [['me', mine]]);
});

test('my lines stopped coming without a sign while the other side was lost: from my last line on, no word is given to a side', () => {
  // Live has my lines up to 17 s only. The other side's loss from 20 to 50 s says that I was heard all the time.
  const live = liveOf(TURNS, [['me', 20, 100], ['them', 20, 50]]);
  const fill = (more, note = gap('them', 20, 50), voices = false) => T.gapLines(indexOf(TURNS, { voices }), [...live, note, ...more].sort((a, b) => a.ts - b.ts), START).lines.map((l) => [l.src ?? null, l.text]);
  const nobody = (lines) => {
    assert.ok(lines.length && lines.every(([src]) => src === null), JSON.stringify(lines));
    assert.equal(lines.map(([, text]) => text).join(' '), [3, 4, 5].map((i) => TURNS[i][3]).join(' '));
  };
  for (const voices of [false, true]) nobody(fill([], undefined, voices));
  // Heard again only after a mute, a pause or a loss of my own: that says nothing about the time before it.
  const later = line('me', 70, 74, TURNS[6][3]);
  const mute = [{ t: 'muted', ts: at(60), src: 'me', muted: true }, { t: 'muted', ts: at(65), src: 'me', muted: false }];
  for (const halt of [mute, [{ t: 'paused', ts: at(60) }, { t: 'resumed', ts: at(65) }], [gap('me', 60, 65)]]) nobody(fill([...halt, later]).slice(0, 3));
  // A line of mine later in the same run shows that mine came all the time.
  const theirs = [['them', TURNS[3][3]], ['them', TURNS[5][3]]];
  assert.deepEqual(fill([line(...TURNS[4]), line(...TURNS[6])]), theirs);
  // So does one read from VideoDB afterwards, up to its end: what comes after it is not certain.
  assert.deepEqual(fill([{ ...line(...TURNS[4]), backfill: true }]), [theirs[0], [null, TURNS[5][3]]]);
  // A side that isn't recorded says nothing, and never has a line.
  assert.deepEqual(T.gapLines(indexOf(TURNS.filter(([src]) => src === 'them')), [...live.filter((e) => e.src === 'them'), { ...gap('them', 20, 50), other_absent: true }], START).lines.map((l) => [l.src, l.text]), theirs);
});

test('no live line is found in the index: the clocks are not taken to agree, and nothing is filled in', () => {
  // Live writes numbers in digits, the index in words.
  const live = [line('me', 1, 5, '104, 105, 106, 107'), line('them', 6, 11, '504, 505, 506, 507'), line('me', 52, 56, '108, 101, 102, 103')];
  const words = [...spoken(1, 5, 'one hundred and four'), ...indexOf(TURNS.slice(3, 6))];
  for (const gaps of [[gap('them', 20, 50)], [gap('me', 20, 50), gap('them', 20, 50)]]) {
    const r = T.gapLines(words, [...live, ...gaps], START);
    assert.deepEqual(r.lines, []);
    assert.ok(r.unplaced > 0);
    assert.deepEqual(r.why, ['no live line near it was found in the index']);
  }
  // The nearest ones can't be found, one further away can: it gives the clock.
  const near = ['ninety one', '92', '93, 94'].map((text, i) => line('me', 12 + 2 * i, 13 + 2 * i, text));
  const r = T.gapLines(indexOf(TURNS, { shift: () => 0.8 }), [...liveOf(TURNS.slice(0, 2), []), ...near, gap('them', 20, 50), line('me', 52, 53, '95')], START);
  assert.deepEqual(r.lines.map((l) => Math.round((l.start - START) / 1000)).slice(0, 1), [24]);
});

test('a call of three hours with short turns and five losses takes little time, in short steps', () => {
  const turns = [];
  for (let i = 0, a = 1; a < 3 * 3600; i += 1, a += 5) turns.push([i % 2 ? 'them' : 'me', a, a + 4.4, Array.from({ length: 11 }, (_, k) => `w${(i * 7919 + k * 104729) % 1999}`).join(' ')]);
  const cuts = [1, 2, 3, 4, 5].map((k) => [k * 1800, k * 1800 + 60]);
  const lost = cuts.flatMap(([a, b]) => [['me', a, b], ['them', a, b]]);
  const events = [...liveOf(turns, lost), ...lost.map((g) => gap(...g))];
  const words = indexOf(turns);
  const before = process.cpuUsage();
  const steps = T.gapSteps(words, events, START);
  let [count, last] = [0, null];
  do { last = steps.next(); count += 1; } while (!last.done);
  const { user, system } = process.cpuUsage(before);
  assert.ok(last.value.lines.length >= 50);
  assert.ok(count > 15, `${count} steps`);
  // The computer's own time for it, so a busy one does not fail this. It was 3 s and more when every word was held against every line.
  assert.ok((user + system) / 1000 < 1000, `${Math.round((user + system) / 1000)} ms`);
  assert.deepEqual(T.gapLines(words, events, START), last.value);
});

test('two gaps are both filled in', () => {
  const r = T.gapLines(indexOf(TURNS), missing(['them', 5.5, 11.5], ['them', 36, 50]), START);
  assert.deepEqual(placed(r).map((x) => x[2]), [TURNS[1][3], TURNS[5][3]]);
});

test('without a noted gap nothing is missed, however long nobody spoke', () => {
  const events = liveOf(TURNS, [['them', 20, 50]]);
  assert.deepEqual(T.missedSpans(events, START), { me: [], them: [], both: [] });
  assert.deepEqual(T.gapLines(indexOf(TURNS), events, START), { lines: [], unplaced: 0, why: [] });
});

// ------------------------------------------------- after the call: one read, and a summary that waits for it

const md = require('../lib/export-md');
const REPLY = { overview: [{ text: 'They spoke about travel.', source: 0 }], decisions: [], actionItems: [] };

function ended(t, { events = missing(['them', 20, 50]), endedAgo = 1000, info: patch = {}, wait = 400, words = indexOf(TURNS), settings = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-gap-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-20-1900-gap';
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'info.json');
  const info = {
    meeting_id: id, title: 'Budget', started_at: new Date(START).toISOString(), ended_at: new Date(Date.now() - endedAgo).toISOString(), duration_sec: 65,
    status: 'complete', collection_id: 'c-1', capture_local: true, export: { status: 'ready', source: 'file', length_sec: 65 }, media_owner: 'owner-1', ...patch,
  };
  store.writeJson(file, info);
  for (const e of events) store.appendJsonLine(path.join(dir, 'events.jsonl'), e);
  const meta = { title: 'Budget', startedAt: START, durationSec: 65 };
  store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown(meta));
  store.writeFileAtomic(path.join(dir, 'transcript.md'), T.renderTranscriptMarkdown({ ...meta, live: false }, T.segmentsFrom(events, START)));
  const reads = [];
  const prompts = [];
  const rec = Object.create(Recorder.prototype);
  Object.assign(rec, {
    d: { dataDir: root, getSettings: () => ({ summary: true, review: false, ...settings }), auth: { status: () => ({ signedIn: true }) }, ui: { state() {} } },
    headFills: new Map(), summaryJobs: new Map(), reviewJobs: new Map(), resumedWriting: new Set(), resumeQueue: Promise.resolve(), pendingRecordings: new Map(),
    t: { missedWaitMs: wait }, closed: false, quitting: false, m: null, balanceAccount: 0, pages: { owner: () => 'owner-1' },
    delivery: { summary: () => null, finishing: () => false, startHeld: () => false, holdsUpdate: () => false },
    paths: { state: path.join(root, 'state.json'), meetings: root },
    log() {}, billingUrl: () => null, renderReview: () => null, rerenderReview() {},
    client: async () => ({ apiKey: 'k', videoWords: async (c, v) => { reads.push([c, v]); return words; }, generateText: async (c, prompt) => { prompts.push(prompt); return REPLY; } }),
  });
  atLaunch(rec);
  return {
    rec, id, dir, reads, prompts,
    info: () => store.readJson(file),
    indexed: () => store.writeJson(file, { ...store.readJson(file), label: { video_id: 'v-1', indexed: true, named: true } }),
    state: () => store.readJson(path.join(dir, 'summary.json'), null),
    transcript: () => fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'),
    filled: () => store.readJsonLines(path.join(dir, 'events.jsonl')).filter((e) => e.filled).map((e) => e.text),
  };
}

test('the missed lines are added once, from the one read of the finished recording\'s words', async (t) => {
  const c = ended(t);
  assert.ok(!c.transcript().includes(TURNS[3][3]));
  c.indexed();
  assert.equal(await c.rec.fillTranscriptHead(c.id), 2);
  assert.deepEqual(c.filled(), [TURNS[3][3], TURNS[5][3]]);
  const text = c.transcript();
  const order = TURNS.map((x) => text.indexOf(x[3]));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order[0] >= 0);
  assert.equal(await c.rec.fillTranscriptHead(c.id), null);
  assert.deepEqual(c.reads, [['c-1', 'v-1']]);
  assert.equal(c.filled().length, 2);
});

test('no gap, a recording made from the live streams, or a capture that began again: nothing is asked and nothing changes', async (t) => {
  const { CAPTURE_DOWN_NOTICE } = require('../lib/mix');
  for (const [label, options] of [
    ['no gap', { events: liveOf(TURNS, [['them', 20, 50]]) }],
    ['from the live streams', { info: { export: { status: 'ready', source: 'mix' } } }],
    ['the capture began again', { events: [...missing(['them', 20, 50]), { t: 'notice', ts: at(30), message: CAPTURE_DOWN_NOTICE }] }],
  ]) {
    const c = ended(t, options);
    const before = c.transcript();
    c.indexed();
    assert.equal(await c.rec.fillTranscriptHead(c.id), 0, label);
    assert.equal(c.reads.length, 0, label);
    assert.equal(c.transcript(), before, label);
  }
});

test('both sides lost: the summary waits too, the lines are saved without a side, and the transcript names nobody', async (t) => {
  const c = ended(t, { wait: 5000, events: missing(['me', 20, 50], ['them', 20, 50]) });
  const job = c.rec.summarizeMeeting(c.id);
  await until(() => c.state()?.status === 'pending', 1000, 'the summary on its way');
  await tick(100);
  assert.equal(c.prompts.length, 0);
  c.indexed();
  assert.equal(await c.rec.fillTranscriptHead(c.id), 3);
  await job;
  assert.equal(c.prompts.length, 1);
  assert.ok(c.prompts[0].includes(`"speaker":"Unknown speaker"`));
  assert.equal((c.transcript().match(/Unknown speaker:/g) || []).length, 3);
  assert.equal(await c.rec.fillTranscriptHead(c.id), null, 'once');
  assert.deepEqual(c.reads, [['c-1', 'v-1']]);
});

test('a summary waits for the missed lines and is written once, with them', async (t) => {
  const c = ended(t, { wait: 5000 });
  const job = c.rec.summarizeMeeting(c.id);
  await until(() => c.state()?.status === 'pending', 1000, 'the summary on its way');
  await tick(100);
  assert.equal(c.prompts.length, 0, 'not before the lines are there');
  c.indexed();
  await c.rec.fillTranscriptHead(c.id);
  await job;
  assert.equal(c.state().status, 'ready');
  assert.equal(c.prompts.length, 1);
  assert.ok(c.prompts[0].includes(TURNS[3][3]) && c.prompts[0].includes(TURNS[5][3]));
});

test('after the longest wait the summary is written with what is there; lines that come later still go into the transcript, and it is not paid for twice', async (t) => {
  const c = ended(t, { endedAgo: 0, wait: 300 });
  await c.rec.summarizeMeeting(c.id);
  assert.equal(c.state().status, 'ready');
  assert.ok(Date.now() - Date.parse(c.info().ended_at) >= 290, 'it did wait');
  assert.ok(!c.prompts[0].includes(TURNS[3][3]));
  c.indexed();
  await c.rec.fillTranscriptHead(c.id);
  assert.ok(c.transcript().includes(TURNS[3][3]));
  await c.rec.summarizeMeeting(c.id);
  assert.equal(c.prompts.length, 1);
});

test('no wait: a call without a gap, a recording that failed, and a call that ended long ago', async (t) => {
  for (const [label, options] of [
    ['no gap', { events: liveOf(TURNS, []) }],
    ['failed', { info: { export: { status: 'failed', source: 'file' } } }],
    ['long ago', { endedAgo: 3600_000 }],
  ]) {
    const c = ended(t, { wait: 60_000, ...options });
    const job = c.rec.summarizeMeeting(c.id);
    await until(() => c.state()?.status === 'ready', 2000, label);
    await job;
    assert.equal(c.prompts.length, 1, label);
  }
});

test('Quit during the wait ends it at once; the next launch waits for the rest and writes the summary once', async (t) => {
  const c = ended(t, { wait: 60_000 });
  const job = c.rec.summarizeMeeting(c.id);
  await until(() => c.state()?.status === 'pending', 1000, 'the wait');
  c.rec.quitting = true;
  const asked = Date.now();
  await job;
  assert.ok(Date.now() - asked < 1500, 'Quit is not held');
  assert.equal(c.prompts.length, 0);
  assert.equal(c.state().status, 'pending', 'so the next launch knows it was cut short');
  // The next launch.
  Object.assign(c.rec, { quitting: false, summaryJobs: new Map(), writing: new Map(), resumedWriting: new Set() });
  c.rec.settleInterruptedSummary(c.id);
  c.rec.resumeInterruptedWriting(c.id, c.info());
  await until(() => c.state()?.status === 'pending', 1000, 'the summary is on its way again');
  await tick(100);
  assert.equal(c.prompts.length, 0, 'it waits for the missed lines again');
  c.indexed();
  await c.rec.fillTranscriptHead(c.id);
  await c.rec.resumeQueue;
  assert.equal(c.state().status, 'ready');
  assert.equal(c.prompts.length, 1);
  assert.ok(c.prompts[0].includes(TURNS[3][3]));
});

/** A call whose recording is named and indexed by the real labelVideo; label answers for VideoDB. */
function indexing(t, label, { retryMs = [], ...options } = {}) {
  const c = ended(t, { wait: 60_000, ...options });
  const asked = [];
  Object.assign(c.rec, { labelRetries: new Map(), unindexed: new Set(), pendingRenames: new Map(), guardCredit: () => null });
  c.rec.t.labelRetryMs = retryMs;
  const { client } = c.rec;
  c.rec.client = async () => ({ ...(await client()), labelVideo: async (collection, video, opts) => { asked.push(opts.index); return label(asked.length); } });
  t.after(() => { for (const r of c.rec.labelRetries.values()) clearTimeout(r.timer); });
  return Object.assign(c, { asked });
}
const refused = () => { throw Object.assign(new Error('Bad request'), { status: 400 }); };

test('the summary stops waiting as soon as the recording gets no word index: refused, answered with no, or out of tries', async (t) => {
  for (const [label, answer, options] of [
    ['refused', refused, {}],
    ['named, but not indexed', () => ({ named: true, indexed: false }), {}],
    ['out of tries', () => { throw new Error('socket hang up'); }, { retryMs: [] }],
  ]) {
    const c = indexing(t, answer, options);
    const job = c.rec.summarizeMeeting(c.id);
    await until(() => c.state()?.status === 'pending', 2000, label);
    await tick(100);
    assert.equal(c.prompts.length, 0, `${label}: it waits while the index may come`);
    await c.rec.labelVideo(c.id, 'v-1');
    await until(() => c.state()?.status === 'ready', 5000, `${label}: written with what is there`);
    await job;
    assert.equal(c.prompts.length, 1, label);
    assert.deepEqual(c.asked, [true], label);
  }
});

test('while another try for the word index is on its way the summary goes on waiting, and gets the missed lines', async (t) => {
  const keep = setInterval(() => {}, 1000); // the retry's own timer does not keep the test alive
  t.after(() => clearInterval(keep));
  const c = indexing(t, (n) => { if (n === 1) throw new Error('socket hang up'); return { named: true, indexed: true }; }, { retryMs: [700] });
  const job = c.rec.summarizeMeeting(c.id);
  await until(() => c.state()?.status === 'pending', 2000, 'the wait');
  await c.rec.labelVideo(c.id, 'v-1');
  assert.equal(c.rec.unindexed.has(c.id), false, 'a failed try with another to come');
  await until(() => c.state()?.status === 'ready', 10_000, 'the summary');
  await job;
  assert.deepEqual(c.asked, [true, true]);
  assert.equal(c.prompts.length, 1);
  assert.ok(c.prompts[0].includes(TURNS[3][3]) && c.prompts[0].includes(TURNS[5][3]));
});

test('a try that failed only at naming says nothing about the index, and a new try for the index opens the wait again', async (t) => {
  const c = indexing(t, refused, { info: { export: { status: 'ready', source: 'file', length_sec: 65, video_id: 'v-1' } } });
  await c.rec.labelVideo(c.id, 'v-1', { renameOnly: true });
  assert.deepEqual(c.asked, [false], 'the rename was asked for, without an index');
  assert.equal(c.rec.unindexed.has(c.id), false, 'a rename asks for no index');
  await c.rec.labelVideo(c.id, 'v-1');
  assert.equal(c.rec.unindexed.has(c.id), true);
  let answer;
  c.rec.client = async () => ({ apiKey: 'k', videoWords: async () => [], labelVideo: () => new Promise((resolve) => { answer = resolve; }) });
  const again = c.rec.labelVideo(c.id, 'v-1');
  assert.equal(c.rec.unindexed.has(c.id), false, 'asked again');
  await until(() => answer, 2000, 'the request');
  answer({ named: true, indexed: true });
  await again;
  assert.equal(c.rec.unindexed.has(c.id), false);
});

test('the coach waits for the missed lines too, with summaries off', async (t) => {
  const c = ended(t, { wait: 5000, settings: { summary: false, review: true } });
  const job = c.rec.coachReview(c.id);
  await tick(150);
  assert.equal(c.prompts.length, 0);
  c.indexed();
  await c.rec.fillTranscriptHead(c.id);
  await job;
  assert.equal(c.prompts.length, 1);
  assert.ok(c.prompts[0].includes(TURNS[3][3]));
});

test('lines filled in while the call gets its name stay in transcript.md', async (t) => {
  const c = ended(t, { info: { title_source: 'time' } });
  Object.assign(c.rec, { recordingGuard: async () => () => c.info(), labelRetries: new Map(), publish() {} });
  const { client } = c.rec;
  c.rec.client = async () => ({ ...(await client()), generateText: async () => {
    c.indexed();
    await c.rec.fillTranscriptHead(c.id);
    return { title: 'Travel and laptops' };
  }, labelVideo: async () => ({ named: true }) });
  await c.rec.nameFromTranscript(c.id);
  assert.equal(c.info().title, 'Travel and laptops');
  assert.ok(c.transcript().includes('Travel and laptops') && c.transcript().includes(TURNS[3][3]));
});
