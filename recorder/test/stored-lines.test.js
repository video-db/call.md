'use strict';

// VideoDB can stop sending a side's live lines while it goes on writing them down. How its stored lines are read during
// the call and after it (lib/recorder.js), against a VideoDB that behaves like today's (fake-transcripts.js).
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder } = require('../lib/recorder');
const { VideoDB } = require('../lib/videodb');
const store = require('../lib/store');
const { saidWhileMuted } = require('../lib/transcript');
const { buildReview, loadMeeting } = require('../lib/review');
const { summarySources } = require('../lib/summary-ai');
const { loadSettings, patchSettings } = require('../lib/settings');
const { holdLog, fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');
const { FakeTranscripts } = require('./fake-transcripts');

// The app's waits after Stop don't keep a program open. A test that waits only for one of them would end the whole file.
const awake = setInterval(() => {}, 1000);
test.after(() => clearInterval(awake));

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 60, finalMinMs: 5, socketCloseMs: 50, wsConnectMs: 200, requestMs: 150, captureStartMs: 200,
  reconnectMs: [10, 20], reconnectEveryMs: 30, downNoticeMs: 20_000, pingEveryMs: 20, pingDeadMs: 2000, captureCommandMs: 100,
  captureStopWaitMs: 30, captureStopCapMs: 200, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200, lateStreamPollMs: 10,
  lateStreamWaitMs: 100, exportFastMs: 50, exportSlowMs: 50, eventStopMs: [5], storedTriesMs: [1, 20, 20, 20], storedOfflineMs: 10,
  storedQuietMs: 40, storedAskMs: 40, storedSureMs: 15, storedEveryMs: 15, storedSlowMs: 60, storedErrorMaxMs: 60, storedSpreadMs: 2, transcriptStartWaitMs: 60_000,
  muteEdgeMs: 10,
};

async function call(t, { timing, prepare = () => {}, settings: patch = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-stored-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const { sdk, state } = fakeSdk({ pingable: true });
  const server = new FakeTranscripts(state);
  prepare(server, state);
  const settings = path.join(dataDir, 'settings.json');
  patchSettings(settings, { review: false, summary: false, ...patch });
  const flashes = [];
  const shown = [];
  const later = [];
  const logs = [];
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient, platform: 'linux', arch: 'x64',
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null },
    getSettings: () => loadSettings(settings), patchSettings: (p) => patchSettings(settings, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state() {}, pill() {}, flash: (f) => flashes.push(f), caption: (c) => shown.push(c), lateLines: (l) => later.push(...l), tipNice() {} },
    notify() {}, openExternal() {}, openReview() {},
    fetch: async (url, init) => {
      const tr = /\/rtstream\/([^/]+)\/transcription$/.exec(String(url));
      const body = init && init.body ? JSON.parse(init.body) : {};
      try {
        const data = tr && body.action === 'start' ? server.start(decodeURIComponent(tr[1]), body) : {};
        return { ok: true, status: 200, json: async () => ({ success: true, data }) };
      } catch (error) {
        if (!error.response) throw error;
        return { ok: false, status: error.response.status, json: async () => error.response.data };
      }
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
  await until(() => ['me', 'them'].every((side) => m.transcribing[side]), 10_000, 'the live transcripts');
  await tick(10);
  const events = () => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
  return {
    rec, m, state, server, logs, shown, later, events, dataDir,
    flashed: () => flashes.map((f) => f && f.text),
    texts: (side) => events().filter((e) => e.t === 'transcript' && (!side || e.src === side)).map((e) => e.text),
    info: () => store.readJson(path.join(m.dir, 'info.json')),
    transcript: () => fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'),
    logged: (what) => logs.filter((l) => what.test(l.msg)),
  };
}

/** Ticks as the app does, only faster, until something is so. */
async function ticking(c, so, ms, what) {
  const beat = setInterval(() => c.rec.tick().catch(() => {}), 5);
  try {
    await until(so, ms, what);
  } finally {
    clearInterval(beat);
  }
}

/** The connection of a side breaks and comes back at once; VideoDB goes on transcribing. */
async function reconnect(c, side) {
  const ws = c.m.sockets[side];
  ws._connection.terminate();
  await until(() => c.m.sockets[side] !== ws && !c.m.socketDown[side], 10_000, 'the new connection');
}

const starts = (c, side) => c.server.sides[side].starts;
const stops = (c, side) => c.server.sides[side].stops;

const count = (text, what) => text.split(what).length - 1;

// ------------------------------------------------------------------------------------------------- reading them

/** A store with n lines a second apart, and a stream that reads it, noting what was asked. */
function shelf(n, set = {}) {
  const server = Object.assign(new FakeTranscripts({ transcripts: [], sockets: [], transcriptStops: [] }), set);
  const from = Date.now() - 4000_000;
  for (let i = 0; i < n; i += 1) server.sides.me.lines.push({ text: `Line ${i}`, start: (from + i * 1000 + 0.4) / 1000, end: (from + i * 1000 + 800) / 1000 });
  const asked = [];
  const stream = { getTranscript: async (cfg) => { asked.push(cfg); return server.read('rts-mic', cfg); } };
  return { server, from, asked, stream, read: (...args) => VideoDB.prototype.transcriptBetween.call({}, stream, ...args) };
}

test('stored lines are read by time to the last one, each once, however few come in an answer', async () => {
  for (const [name, set, n = 1300] of [
    ['as VideoDB does', {}],
    ['as many lines as fill the answers exactly', {}, 200],
    ['short answers in between', { sizes: [150, 7, 200, 4] }],
    ['answers that do not say whether there is more', { more: 'none', sizes: [150, 4] }],
    ['answers that say there is no more, and there is', { more: 'never', cap: 50 }],
  ]) {
    const s = shelf(n, set);
    assert.deepEqual((await s.read()).map((l) => l.text), Array.from({ length: n }, (_, i) => `Line ${i}`), name);
    assert.ok(s.asked.every((x) => x.pageSize < 500), 'below any cap');
    const some = shelf(n, set);
    assert.equal((await some.read(some.from - 5000, Date.now())).length, n, `${name}, between two times`);
  }
  // A side read again and again during a call: one question, when VideoDB says that there are no more lines.
  const few = shelf(20);
  assert.equal((await few.read(few.from, Infinity, { quick: true })).length, 20);
  assert.equal(few.asked.length, 1);
  const many = shelf(450);
  assert.equal((await many.read(many.from, Infinity, { quick: true })).length, 450);
  assert.deepEqual(await shelf(0).read(), [], 'nobody spoke');
});

test('lines that all begin at one moment never make the reading go round for ever', async () => {
  for (const more of ['full', 'none', 'never']) {
    const s = shelf(0, { more });
    const line = (text, at) => ({ text, start: (s.from + at) / 1000, end: (s.from + at) / 1000 });
    s.server.sides.me.lines = [...Array.from({ length: 700 }, (_, i) => line(`Same ${i}`, 0)), line('After them.', 300), line('Much later.', 60_000)];
    const lines = await s.read();
    assert.ok(s.asked.length < 10, `${s.asked.length} questions`);
    if (more === 'full') assert.deepEqual(lines.slice(-2).map((l) => l.text), ['After them.', 'Much later.'], 'and those after them are read');
  }
});

test('an empty answer where the last line should have come again is an error, with the lines that came', async () => {
  const s = shelf(1300);
  const get = s.stream.getTranscript;
  s.stream.getTranscript = async (cfg) => { s.server.emptyStore = s.asked.length === 2; return get(cfg); };
  await assert.rejects(s.read(), (e) => e.answered === true && e.lines.length > 390 && e.lines.length <= 400 && /empty answer/.test(e.message));
  // Also when all lines had come, as nothing says so.
  const all = shelf(20);
  const read = all.stream.getTranscript;
  all.stream.getTranscript = async (cfg) => { all.server.emptyStore = all.asked.length === 1; return read(cfg); };
  await assert.rejects(all.read(), (e) => e.lines.length === 20);
  // One that always has something new ends too.
  const endless = shelf(0);
  let n = 0;
  endless.stream.getTranscript = async () => ({ transcriptionRecords: [{ text: `L${n}`, start: (endless.from + (n += 1) * 5000) / 1000, end: (endless.from + n * 5000) / 1000 }], nextPage: true });
  await assert.rejects(endless.read(), /too many answers/);
});

test('VideoDB stops sending a side and goes on writing: the lines are found and read during the call, each once, and nothing is stopped', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  await tick(10);
  c.server.say('me', 'The first one that never came.');
  await ticking(c, () => c.texts('me').length === 2, 10_000, 'the missing line');
  assert.ok(c.m.stored.me.fetching);
  for (const text of ['A second one.', 'And a third.']) {
    c.server.say('me', text);
    await ticking(c, () => c.texts('me').includes(text), 1000, text);
  }
  assert.deepEqual(c.texts('me'), ['Hello there.', 'The first one that never came.', 'A second one.', 'And a third.']);
  assert.deepEqual([starts(c, 'me'), stops(c, 'me')], [1, 0]);
  assert.deepEqual(c.flashed().filter((x) => /transcript/i.test(x)), [], 'nothing is said');
  assert.equal(c.m.stored.them.fetching, false);
});

test('the live transcript gets the lines read later, each once and with its times, and a line that then comes live is marked as known', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.shown.length === 1, 10_000, 'the live line');
  assert.ok(Number.isFinite(c.shown[0].said) && !c.shown[0].known);
  c.server.gone('me');
  c.server.say('me', 'Never sent.');
  await ticking(c, () => c.later.length === 1, 10_000, 'the late line');
  await tick(60);
  const [line] = c.later;
  const stored = c.server.sides.me.lines.at(-1);
  assert.deepEqual([c.later.length, line.src, line.text], [1, 'me', 'Never sent.']);
  assert.ok(Math.abs(line.said - stored.start * 1000) < 2);
  assert.ok(line.at >= 0 && line.until >= line.at && line.until <= c.m.clock.elapsedMs());
  c.m.sockets.me.push({ channel: 'transcript', data: { text: 'Never sent.', is_final: true, start: stored.start * 1000, end: stored.end * 1000 } });
  await until(() => c.shown.length === 2, 10_000, 'the live copy');
  assert.equal(c.shown[1].known, true);
  assert.equal(c.texts('me').filter((x) => x === 'Never sent.').length, 1);
  // Lines read after Stop are not sent to a transcript that is gone.
  c.server.say('me', 'The last words.');
  await c.rec.stop('user');
  assert.equal(c.later.some((l) => l.text === 'The last words.'), false);
});

test('someone who only listens: VideoDB is asked for lines and status each time, and nothing else happens', async (t) => {
  const c = await call(t);
  c.server.say('them', 'I will talk for a while.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  const asked = () => c.state.transcriptQueries.filter((q) => q.id === 'rts-mic').length;
  await ticking(c, () => asked() >= 4, 10_000, 'a few questions');
  assert.ok(c.state.statusQueries.filter((id) => id === 'rts-mic').length >= 3, 'the status with each');
  assert.equal(c.m.stored.me.fetching, false);
  assert.deepEqual([starts(c, 'me'), stops(c, 'me'), c.texts('me')], [1, 0, []]);
  // Not while muted or paused.
  await c.rec.setMuted('me', true);
  await tick(20);
  const before = asked();
  for (let i = 0; i < 20; i += 1) {
    await c.rec.tick();
    await tick(5);
  }
  assert.equal(asked(), before);
});

test('a line that is only late is not a stopped side: it counts when it is still missing at the second look', async (t) => {
  const c = await call(t, { timing: { storedSureMs: 200 } });
  const s = c.server.sides.me;
  s.lines.push({ text: 'On its way.', start: Date.now() / 1000, end: Date.now() / 1000 });
  await ticking(c, () => c.m.stored.me.suspect.size === 1, 10_000, 'the first look');
  assert.deepEqual(c.texts('me'), []);
  c.m.sockets.me.push({ channel: 'transcript', data: { text: 'On its way.', is_final: true, start: s.lines[0].start * 1000, end: s.lines[0].end * 1000 } });
  await until(() => c.texts('me').length === 1, 10_000, 'the line');
  await ticking(c, () => c.m.stored.me.suspect.size === 0, 10_000, 'the second look');
  assert.equal(c.m.stored.me.fetching, false);
  assert.deepEqual(c.texts('me'), ['On its way.']);
});

test('reading ends once live words prove that lines come again, with one last read for what was stored in between', async (t) => {
  const c = await call(t);
  c.server.gone('me');
  c.server.say('me', 'Never sent.');
  await ticking(c, () => c.m.stored.me.fetching, 10_000, 'the reading');
  await tick(5);
  // An older line that comes now proves nothing.
  c.m.sockets.me.push({ channel: 'transcript', data: { text: 'Said a minute ago.', is_final: true, start: Date.now() - 60_000, end: Date.now() - 59_000 } });
  await until(() => c.texts('me').includes('Said a minute ago.'), 10_000, 'the old line');
  assert.equal(c.m.stored.me.last, false);
  c.server.say('me', 'Stored just before live came back.');
  c.server.sides.me.to = c.m.sockets.me.connectionId;
  c.server.say('me', 'Live again.', -20);
  await until(() => c.m.stored.me.last, 10_000, 'the proof');
  await ticking(c, () => !c.m.stored.me.fetching, 10_000, 'the end of it');
  assert.ok(c.texts('me').includes('Stored just before live came back.'));
  assert.equal(new Set(c.texts('me')).size, c.texts('me').length);
});

test('a connection that comes back is left out by VideoDB ("already running"): the lines are read, and nothing is stopped', async (t) => {
  const c = await call(t, { timing: { transcriptStartWaitMs: 60 } });
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  await reconnect(c, 'me');
  await until(() => c.server.answers.some((a) => /already/.test(a.message || '')), 10_000, 'the second start');
  await tick(5);
  c.server.say('me', 'Said after the reconnection.');
  await ticking(c, () => c.texts('me').length === 2, 10_000, 'the line');
  await ticking(c, () => c.m.startWait.me === null, 10_000, 'the check for a start that never was');
  c.server.say('me', 'And one more.');
  await ticking(c, () => c.texts('me').length === 3, 10_000, 'the next line');
  assert.equal(stops(c, 'me'), 0);
  assert.equal(c.m.transcriptRestarts.me, 0);
});

test('a started transcript with no line and no word is stopped and started, at most three times; after that the lines are still read', async (t) => {
  const c = await call(t, { timing: { transcriptStartWaitMs: 30 } });
  c.server.deafStarts = true;
  await c.rec.setMuted('me', true);
  await until(() => stops(c, 'me') === 1, 10_000, 'the mute');
  await c.rec.setMuted('me', false);
  await ticking(c, () => c.m.transcriptRestarts.me === 3 && c.m.startWait.me === null && c.m.stored.me.fetching, 4000, 'three restarts');
  const n = stops(c, 'me');
  c.server.sides.me.deaf = false;
  c.server.gone('me');
  c.server.say('me', 'Heard after all.');
  await ticking(c, () => c.texts('me').includes('Heard after all.'), 10_000, 'the line');
  assert.equal(stops(c, 'me'), n, 'no fourth');
});

test('that restart notes what was lost since an unmute, and since a resume', async (t) => {
  for (const how of ['unmute', 'resume']) {
    const c = await call(t, { timing: { transcriptStartWaitMs: 40 } });
    c.server.say('me', 'Hello there.');
    c.server.say('them', 'Good morning.');
    await until(() => c.texts().length === 2, 10_000, 'the live lines');
    if (how === 'unmute') await c.rec.setMuted('me', true);
    else await c.rec.pause();
    await until(() => stops(c, 'me') === 1, 10_000, 'the stop');
    await tick(10);
    c.server.deafStarts = true;
    const wanted = Date.now();
    const pressed = how === 'unmute' ? c.rec.setMuted('me', false) : c.rec.resume();
    const taken = Date.now();
    await pressed;
    await until(() => starts(c, 'me') === 2, 10_000, 'the start');
    c.server.deafStarts = false;
    await ticking(c, () => c.m.transcriptRestarts.me === 1, 10_000, 'the restart');
    assert.ok(!c.m.away.me || (c.m.away.me.from >= wanted && c.m.away.me.from <= taken), `${how}: from then on`);
    assert.ok(c.m.away.me || c.logged(/live lines come again/).length, how);
    await c.rec.shutdown();
  }
});

test('when every start after an unmute or a resume fails, the loss is noted from there and the transcript comes back by itself', async (t) => {
  for (const how of ['unmute', 'resume']) {
    const c = await call(t);
    c.server.say('me', 'Hello there.');
    c.server.say('them', 'Good morning.');
    await until(() => c.texts().length === 2, 10_000, 'the live lines');
    if (how === 'unmute') await c.rec.setMuted('me', true);
    else await c.rec.pause();
    await until(() => stops(c, 'me') === 1, 10_000, 'the stop');
    await tick(10);
    c.server.refuseAfterStop = true;
    const wanted = Date.now();
    const pressed = how === 'unmute' ? c.rec.setMuted('me', false) : c.rec.resume();
    const taken = Date.now();
    await pressed;
    await until(() => c.m.away.me && c.m.stored.me.fetching, 10_000, 'the last try');
    const { from } = c.m.away.me;
    assert.ok(from >= wanted && from <= taken, `${how}: from then on`);
    assert.equal(c.m.transcribing.me, false);
    await ticking(c, () => starts(c, 'me') >= 8, 4000, 'more tries');
    assert.equal(c.flashed().filter((x) => /No live transcript for you/.test(x)).length, 1, 'said once');
    c.server.refuseAfterStop = false;
    const works = Date.now();
    await ticking(c, () => c.m.transcribing.me && !c.m.away.me, 6000, 'the transcript');
    const back = c.logged(/live lines come again/).find((l) => l.side === 'me'); // after a pause the other side comes back too
    assert.ok(from + back.away_ms >= works && from + back.away_ms <= Date.now(), `${how}: noted up to here`);
    c.server.say('me', 'Here again.', -20);
    await until(() => c.texts('me').includes('Here again.'), 10_000, 'live again');
    assert.equal(stops(c, 'me'), 1, 'no other stop');
    await c.rec.shutdown();
  }
});

test('when that start is refused for lack of credit, the loss is noted and nothing is tried again', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  await c.rec.setMuted('me', true);
  await until(() => stops(c, 'me') === 1, 10_000, 'the stop');
  c.server.noCredit = true;
  const wanted = Date.now();
  await c.rec.setMuted('me', false);
  await until(() => c.m.away.me, 10_000, 'the loss');
  assert.ok(Math.abs(c.m.away.me.from - wanted) < 30);
  const n = starts(c, 'me');
  for (let i = 0; i < 20; i += 1) {
    await c.rec.tick();
    await tick(5);
  }
  assert.deepEqual([starts(c, 'me'), c.m.stored.me.fetching], [n, false]);
});

test('VideoDB does not transcribe a quiet side any more: it is started again without a stop, and again until it works', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.halt(c.server.sides.me);
  c.server.refuseAfterStop = true;
  c.server.sides.me.stops = 1; // a stop of before, taking effect now
  await ticking(c, () => c.m.away.me && starts(c, 'me') >= 2, 10_000, 'the first try');
  c.server.refuseAfterStop = false;
  await ticking(c, () => c.m.transcribing.me && c.server.sides.me.running, 6000, 'a start that works');
  assert.equal(c.state.transcriptStops.length, 0, 'no stop was sent');
  c.server.say('me', 'Here again.', -20);
  await until(() => c.texts('me').includes('Here again.'), 10_000, 'live again');
  assert.equal(c.events().filter((e) => e.t === 'live_gap' && e.src === 'me').length + (c.m.away.me ? 1 : 0) <= 1, true);
});

test('stopped for lack of credit: no start is tried', async (t) => {
  const c = await call(t);
  c.server.halt(c.server.sides.me, 'insufficient_credit');
  await ticking(c, () => c.m.away.me, 10_000, 'the look');
  for (let i = 0; i < 20; i += 1) {
    await c.rec.tick();
    await tick(5);
  }
  assert.equal(starts(c, 'me'), 1);
});

test('a start refused for lack of credit after a reconnection: the transcript that still runs is read on', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.noCredit = true;
  await reconnect(c, 'me');
  await until(() => c.m.stored.me.noCredit, 10_000, 'the refusal');
  assert.equal(c.m.transcribing.me, false);
  c.server.say('me', 'Said without credit for a new start.');
  await ticking(c, () => c.texts('me').length === 2, 10_000, 'the line');
  assert.equal(stops(c, 'me'), 0);
});

test('a stop that is answered late and takes effect after the unmute is found by the status, and the side is started again', async (t) => {
  const c = await call(t, { timing: { captureCommandMs: 30 } });
  c.server.lateStops = 1;
  await c.rec.setMuted('me', true);
  await until(() => stops(c, 'me') === 1, 10_000, 'the stop');
  await tick(50);
  await c.rec.setMuted('me', false);
  await until(() => c.m.transcribing.me, 10_000, 'the start, answered "already running"');
  c.server.settle();
  assert.equal(c.server.sides.me.running, false);
  await ticking(c, () => c.server.sides.me.running, 10_000, 'the start again');
  assert.equal(stops(c, 'me'), 1);
});

test('speaker letters: none on a line read later, and none kept over a transcript that began again, asked for or not', async (t) => {
  const c = await call(t);
  const lines = () => c.events().filter((e) => e.t === 'transcript').map((e) => [e.text, e.who || null]);
  c.server.say('them', 'I am the first.', 0, 'A');
  await until(() => lines().length === 1, 10_000, 'the first line');
  c.server.beginAgain('them');
  c.server.say('them', 'I am somebody else.', 0, 'A');
  await until(() => lines().length === 2, 10_000, 'the second line');
  await reconnect(c, 'them');
  await until(() => c.server.answers.some((a) => /already/.test(a.message || '')), 10_000, 'the second start');
  await tick(5);
  c.server.say('them', 'Nobody knows my letter.', 0, 'A');
  await ticking(c, () => lines().length === 3, 10_000, 'the line read later');
  c.server.sides.them.to = c.m.sockets.them.connectionId;
  c.server.say('them', 'Live after "already running".', -20, 'A');
  await until(() => lines().length === 4, 10_000, 'the last line');
  assert.deepEqual(lines().map((x) => x[1]), ['1A', '2A', null, '3A']);
});

test('reads are a few random seconds apart, and slower for a silent side and after errors', async (t) => {
  const c = await call(t, { timing: { storedEveryMs: 12_000, storedSpreadMs: 3000, storedSlowMs: 30_000, storedErrorMaxMs: 120_000 } });
  const s = c.m.stored.me;
  c.rec.fetchStored(c.m, 'me', Date.now());
  const wait = async () => {
    s.nextAt = 1;
    await c.rec.lookAtStored(c.m, 'me');
    return s.nextAt - Date.now();
  };
  const waits = [];
  for (let i = 0; i < 12; i += 1) waits.push(await wait());
  assert.ok(waits.every((w) => w > 11_900 && w <= 15_000), String(waits));
  assert.ok(Math.max(...waits) - Math.min(...waits) > 200, 'not all alike');
  s.newAt -= 6 * 60_000;
  const slow = await wait();
  assert.ok(slow > 29_900 && slow <= 33_000, String(slow));
  c.server.broken = true;
  const after = [];
  for (let i = 0; i < 6; i += 1) after.push(await wait());
  [12, 24, 48, 96, 120, 120].forEach((sec, i) => assert.ok(after[i] > sec * 1000 - 100 && after[i] <= sec * 1000 + 3000, `error ${i + 1}: ${after[i]}`));
  assert.equal(c.logged(/could not be read/).length, 1);
  c.server.broken = false;
  s.newAt = Date.now();
  assert.ok((await wait()) <= 15_000);
});

test('a second start of the same sentence, a "Yes." 0.4 s later, is a line of its own', async (t) => {
  const c = await call(t);
  const now = Date.now();
  c.server.gone('me');
  for (const at of [now + 100, now + 500]) c.server.sides.me.lines.push({ text: 'Yes.', start: at / 1000, end: (at + 50) / 1000 });
  await ticking(c, () => c.texts('me').length === 2, 10_000, 'both');
  assert.deepEqual(c.texts('me'), ['Yes.', 'Yes.']);
});

// ------------------------------------------------------------------------------------------------- muted and paused

test('a stored line counts as said while muted only when all of it was, and not when it may be from just before', () => {
  const mute = (ts, src, muted) => ({ t: 'muted', ts, src, muted });
  const line = (start, end) => ({ start, end });
  const events = [mute(20_000, 'me', true), mute(40_000, 'me', false), { t: 'paused', ts: 60_000 }, { t: 'resumed', ts: 80_000 }];
  const me = saidWhileMuted(events, 'me', 1500);
  assert.equal(me(line(25_000, 28_000)), true);
  assert.equal(me(line(21_500, 40_000)), true, 'from edge to edge');
  assert.equal(me(line(18_000, 25_000)), false, 'begins before the mute');
  assert.equal(me(line(20_800, 21_400)), false, 'a word said just before it, timed 0.8 s late');
  assert.equal(me(line(20_800, 27_000)), true, 'begins as soon after it, and goes on for seconds');
  assert.equal(me(line(38_000, 40_100)), false, 'goes on after the unmute');
  assert.equal(me(line(40_000, 41_000)), false, 'just after it');
  assert.equal(me(line(65_000, 70_000)), true, 'paused');
  const them = saidWhileMuted(events, 'them', 1500);
  assert.deepEqual([them(line(25_000, 28_000)), them(line(65_000, 70_000))], [false, true], 'the other side: only the pause');
  // Muted, then paused, then unmuted while paused: one stretch, with no line falling between.
  const both = saidWhileMuted([mute(20_000, 'me', true), { t: 'paused', ts: 30_000 }, mute(35_000, 'me', false), { t: 'resumed', ts: 50_000 }], 'me', 1500);
  assert.deepEqual([both(line(28_000, 33_000)), both(line(34_000, 37_000)), both(line(48_000, 51_000))], [true, true, false]);
  const still = saidWhileMuted([mute(20_000, 'me', true), { t: 'slept', ts: 90_000, from: 50_000, to: 90_000 }, { t: 'ended', ts: 100_000 }], 'me', 1500);
  assert.deepEqual([still(line(95_000, 100_600)), still(line(10_000, 12_000))], [true, false], 'still muted at Stop');
  assert.equal(saidWhileMuted([{ t: 'slept', ts: 90_000, from: 50_000, to: 90_000 }], 'me', 1500)(line(60_000, 61_000)), false, 'a sleep is no mute');
});

/** A side muted, or the call paused, for a moment, while VideoDB stores words of it: before, inside, across the end and after. */
async function mutedWords(c, how) {
  const store = (text, start, end) => c.server.sides.me.lines.push({ text, start: start / 1000, end: end / 1000 });
  const off = () => (how === 'mute' ? c.rec.setMuted('me', true) : c.rec.pause());
  const on = () => (how === 'mute' ? c.rec.setMuted('me', false) : c.rec.resume());
  await tick(30);
  const muted = Date.now();
  store('Said before it.', muted - 20, muted - 5);
  await off();
  await tick(60);
  store('A private remark.', muted + 25, muted + 40);
  await on();
  const back = Date.now();
  store('Goes on after it.', back - 10, back + 5);
  return () => assert.doesNotMatch(JSON.stringify([c.logs, c.shown, c.later, c.events()]) + c.transcript(), /private remark/i, how);
}

test('words stored while the side was muted or the call paused never come in during the call, and the ones around them do', async (t) => {
  for (const how of ['mute', 'pause']) {
    const c = await call(t);
    c.server.say('me', 'Hello there.');
    await until(() => c.texts().length === 1, 10_000, 'the live line');
    const nowhere = await mutedWords(c, how);
    await ticking(c, () => c.texts('me').includes('Said before it.') && c.texts('me').includes('Goes on after it.'), 10_000, `${how}: the lines around it`);
    await ticking(c, () => c.logged(/muted or paused time were left out/).length === 1, 10_000, 'the note in the log');
    assert.deepEqual(c.logged(/left out/).map((l) => [l.side, l.lines]), [['me', 1]], 'a number only, once');
    await c.rec.stop('user');
    await until(() => c.info().stored_lines.status === 'read', 10_000, 'the read after Stop');
    nowhere();
    await c.rec.shutdown();
  }
});

test('nor after Stop, nor when a lost connection is filled in', async (t) => {
  for (const how of ['mute', 'pause']) {
    const c = await call(t, { timing: { storedQuietMs: 60_000 } }); // nothing is asked during the call
    c.server.say('me', 'Hello there.');
    await until(() => c.texts().length === 1, 10_000, 'the live line');
    const nowhere = await mutedWords(c, how);
    if (how === 'mute') {
      await c.rec.backfill(c.m, { side: 'me', from: c.m.startedAt, to: Date.now() });
      assert.ok(c.texts('me').includes('Said before it.'), 'filled in');
      nowhere();
    }
    await c.rec.stop('user');
    await until(() => c.info().stored_lines.status === 'read', 10_000, 'the read after Stop');
    assert.deepEqual(c.texts('me').sort(), ['Goes on after it.', 'Hello there.', 'Said before it.'], how);
    const left = c.logged(/left out/).filter((l) => l.meetingId);
    assert.deepEqual(left.map((l) => [l.side, l.lines]), [['me', 1]]);
    nowhere();
    await c.rec.shutdown();
  }
});

// ------------------------------------------------------------------------------------------------- after Stop

test('after Stop the stored lines that never came are added once, at their time, and the call is marked as read', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  c.server.say('them', 'Good morning to you.');
  await until(() => c.texts().length === 2, 10_000, 'the live lines');
  c.server.gone('me');
  await tick(10);
  c.server.say('me', 'Nobody sent this one.');
  await tick(10);
  c.server.say('them', 'And this one came live.');
  await until(() => c.texts().length === 3, 10_000, 'the last live line');
  assert.equal(c.info().stored_lines.status, 'pending');
  const said = c.server.sides.me.lines.at(-1);
  await c.rec.stop('user');
  await until(() => c.info().stored_lines.status === 'read', 10_000, 'the stored lines');
  assert.equal(c.info().stored_lines.lines, 1);
  assert.deepEqual(c.texts().sort(), ['And this one came live.', 'Good morning to you.', 'Hello there.', 'Nobody sent this one.']);
  const added = c.events().find((e) => e.text === 'Nobody sent this one.');
  assert.deepEqual([added.src, added.backfill, added.start], ['me', true, Math.round(said.start * 1000)]);
  const text = c.transcript();
  for (const x of c.texts()) assert.equal(count(text, x), 1, x);
  assert.ok(text.indexOf('Nobody sent') < text.indexOf('And this one'), 'in the order it was said');
  assert.equal(await c.rec.readStoredLines(c.m.id), null, 'once');
});

test('after Stop, lines of a capture that began again are read from every stream of the side', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Before it broke off.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  const old = c.server.side('rts-mic-old');
  c.server.sides.old = old;
  old.lines.push({ text: 'From the first stream.', start: Date.now() / 1000, end: Date.now() / 1000 });
  c.state.rtstreams = () => [c.state.stream('rts-mic-old', 'mic:default', 1), c.state.stream('rts-mic', 'mic:default', 2), c.state.stream('rts-sys', 'system_audio:default', 2)];
  await c.rec.stop('user');
  await until(() => c.info().stored_lines.status === 'read', 10_000, 'the stored lines');
  assert.ok(c.texts('me').includes('From the first stream.'));
});

test('after Stop, no lines from VideoDB for a side that had some is a failed try: after the last one it waits for the next launch, which is the end of it', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.emptyStore = true;
  await c.rec.stop('user');
  await until(() => c.rec.storedTried.has(c.m.id), 10_000, 'the tries');
  assert.equal(c.logged(/stored could not be read/).length, 4);
  assert.equal(c.info().stored_lines.status, 'pending');
  assert.equal(await c.rec.readStoredLines(c.m.id), null, 'not again in this launch');
  c.rec.storedTried.clear(); // the next launch
  await c.rec.readStoredLines(c.m.id, { last: true });
  assert.equal(c.info().stored_lines.status, 'failed');
  c.server.emptyStore = false;
  c.rec.storedTried.clear();
  assert.equal(await c.rec.readStoredLines(c.m.id, { last: true }), null, 'given up for good');
});

test('after Stop, a try without internet is no try, and is logged once', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Said with nobody listening.');
  await c.rec.stop('user');
  c.server.offline = true;
  const asked = c.state.transcriptQueries.length;
  await until(() => c.state.transcriptQueries.length > asked + 12, 10_000, 'far more looks than there are tries');
  assert.equal(c.info().stored_lines.status, 'pending');
  assert.equal(c.rec.storedTried.has(c.m.id), false);
  assert.equal(c.logged(/stored could not be read/).length, 1);
  c.server.offline = false;
  await until(() => c.info().stored_lines.status === 'read', 10_000, 'the stored lines');
  assert.ok(c.texts('me').includes('Said with nobody listening.'));
});

/** Another program holds a file of the call: every use of it that uses(name, how) names fails, until let() is called. */
function hold(t, c, uses) {
  const folders = [c.m.dir, fs.realpathSync(c.m.dir)]; // two paths where the temp folder is a link, as on a Mac
  let held = true;
  const tries = [];
  const wrap = (method, fileOf, how) => {
    const real = fs[method];
    t.mock.method(fs, method, function (...args) {
      const file = String(fileOf(args));
      const name = path.basename(file);
      if (held && folders.includes(path.dirname(file)) && uses(name, typeof how === 'function' ? how(args) : how)) {
        tries.push(name);
        throw Object.assign(new Error(`EBUSY: resource busy or locked, '${name}'`), { code: 'EBUSY' });
      }
      return real.apply(this, args);
    });
  };
  wrap('readFileSync', (args) => args[0], 'read');
  wrap('openSync', (args) => args[0], (args) => (typeof args[1] === 'number' && args[1] & fs.constants.O_APPEND ? 'append' : 'open'));
  wrap('renameSync', (args) => args[1], 'replace');
  return { tries, let: () => { held = false; } };
}

for (const [what, uses] of [
  ['its events can not be read', (name, how) => name === 'events.jsonl' && how === 'read'],
  ['its events can not be added to', (name, how) => name === 'events.jsonl' && how === 'append'],
  ['its transcript can not be replaced', (name, how) => name === 'transcript.md' && how === 'replace'],
  ['its details can not be read', (name, how) => name === 'info.json' && how === 'read'],
  ['its details can not be saved', (name, how) => name === 'info.json' && how === 'replace'],
]) {
  test(`after Stop another program holds the call: ${what}. The step is tried again soon, and VideoDB is asked once`, async (t) => {
    // One try for VideoDB, and no other in this test's time: whatever is counted as a failed read ends it.
    const c = await call(t, { timing: { storedTriesMs: [80], storedOfflineMs: 60_000, storedHeldMs: [5, 10] } });
    c.server.say('them', 'Good morning to you.');
    c.server.say('me', 'Hello there.');
    await until(() => c.texts().length === 2, 10_000, 'the live lines');
    c.server.gone('me');
    await tick(10);
    c.server.say('me', 'Nobody sent this one.');
    c.server.say('me', 'Nor this one.');
    await c.rec.stop('user');
    const asked = c.state.transcriptQueries.length;
    const reading = c.rec.storedReads.get(c.m.id);
    const held = hold(t, c, uses);
    await until(() => held.tries.length > 8, 10_000, 'far more looks at the file than there are tries');
    held.let();
    await reading;
    assert.equal(c.info().stored_lines.status, 'read');
    assert.equal(c.state.transcriptQueries.length - asked <= 4, true, 'both sides read once');
    assert.equal(c.logged(/could not be read|ended early/).length, 0);
    for (const x of ['Good morning to you.', 'Hello there.', 'Nobody sent this one.', 'Nor this one.']) {
      assert.equal(c.texts().filter((y) => y === x).length, 1, x);
      assert.equal(count(c.transcript(), x), 1, `${x} in transcript.md`);
    }
  });
}

test('after Stop, the file is held after the first of two missing lines was written: each is there once', async (t) => {
  const c = await call(t, { timing: { storedTriesMs: [80], storedOfflineMs: 60_000, storedHeldMs: [5, 10] } });
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  await tick(10);
  c.server.say('me', 'Nobody sent this one.');
  c.server.say('me', 'Nor this one.');
  await c.rec.stop('user');
  const reading = c.rec.storedReads.get(c.m.id);
  const held = holdLog(t, () => c.m.dir, { cut: 'line' });
  await until(() => held.mock.callCount() > 3, 10_000, 'the looks');
  assert.deepEqual(c.texts(), ['Hello there.', 'Nobody sent this one.'], 'held in the middle');
  held.mock.restore();
  assert.equal(await reading, 2);
  assert.deepEqual(c.texts(), ['Hello there.', 'Nobody sent this one.', 'Nor this one.']);
  for (const x of c.texts()) assert.equal(count(c.transcript(), x), 1, `${x} in transcript.md`);
});

test('after Stop, the details of the call are held from the start: the lines are still read once they are free', async (t) => {
  const c = await call(t, { timing: { storedTriesMs: [40], storedHeldMs: [5] } });
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Nobody sent this one.');
  const stored = t.mock.method(c.rec, 'readStoredLines', () => Promise.resolve(null));
  await c.rec.stop('user');
  stored.mock.restore();
  const held = hold(t, c, (name, how) => name === 'info.json' && how === 'read');
  const reading = c.rec.readStoredLines(c.m.id);
  assert.ok(c.rec.storedReads.has(c.m.id), 'a summary waits for it');
  await until(() => held.tries.length > 3, 10_000, 'the looks');
  held.let();
  assert.equal(await reading, 1);
  assert.equal(c.info().stored_lines.status, 'read');
});

test('after Stop, a file of the call is held for a moment: the summary has the stored lines', async (t) => {
  const c = await call(t, { timing: { storedTriesMs: [60], storedOfflineMs: 60_000, storedHeldMs: [5, 10] }, settings: { summary: true } });
  c.server.say('me', 'Hello there, this is long enough to be a line.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Nobody sent this one, and it matters.');
  let prompt;
  const client = await c.rec.client();
  t.mock.method(client, 'generateText', async (_, text) => { prompt = text; return {}; });
  t.mock.method(c.rec, 'client', async () => client);
  await c.rec.stop('user');
  const held = hold(t, c, (name, how) => name === 'events.jsonl' && how === 'append');
  await until(() => held.tries.length > 3, 10_000, 'the looks');
  assert.equal(prompt, undefined, 'the summary waits');
  held.let();
  await until(() => prompt, 10_000, 'the summary');
  assert.match(prompt, /Nobody sent this one, and it matters/);
});

test('after Stop, the coach is asked when only the lines added later make enough speech, and not when they do not', async (t) => {
  for (const enough of [true, false]) {
    const c = await call(t, { settings: { summary: false, review: true } });
    c.server.say('them', 'Hello.');
    await until(() => c.texts().length === 1, 10_000, 'the live line');
    c.server.gone('me');
    const from = Date.parse(c.info().started_at) / 1000;
    for (let i = 0; i < (enough ? 4 : 1); i += 1) c.server.sides.me.lines.push({ text: `Long talk number ${i} about the plan and the price`, start: from + i * 20, end: from + i * 20 + 15 });
    const coach = () => store.readJson(path.join(c.m.dir, 'coach.json'), null);
    let prompt = null;
    const client = await c.rec.client();
    t.mock.method(client, 'generateText', async (_, text) => { prompt = text; return {}; });
    t.mock.method(c.rec, 'client', async () => client);
    await c.rec.stop('user');
    assert.equal(coach(), null, 'nothing is promised at Stop');
    assert.ok(c.rec.reviewJobs.has(c.m.id), 'it is decided later');
    await c.rec.reviewJobs.get(c.m.id);
    assert.equal(c.info().stored_lines.status, 'read');
    if (enough) assert.match(prompt, /Long talk number 3/);
    else assert.deepEqual([prompt, coach()], [null, null]);
    await c.rec.shutdown();
  }
});

test('after Stop, another program holds the call as the coach is decided: it is decided once the file is free, not taken for a silent call', async (t) => {
  const c = await call(t, { settings: { summary: false, review: true } });
  c.server.say('them', 'Hello.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  const from = Date.parse(c.info().started_at) / 1000;
  for (let i = 0; i < 4; i += 1) c.server.sides.me.lines.push({ text: `Long talk number ${i} about the plan and the price`, start: from + i * 20, end: from + i * 20 + 15 });
  let prompt = null;
  const client = await c.rec.client();
  t.mock.method(client, 'generateText', async (_, text) => { prompt = text; return {}; });
  t.mock.method(c.rec, 'client', async () => client);
  const wait = c.rec.waitForMissedLines;
  let held;
  t.mock.method(c.rec, 'waitForMissedLines', async function (...args) {
    await wait.apply(this, args);
    held = hold(t, c, (name, how) => name === 'events.jsonl' && how === 'read');
  });
  await c.rec.stop('user');
  const job = c.rec.reviewJobs.get(c.m.id);
  let over = false;
  job.finally(() => { over = true; });
  await until(() => over || held?.tries.length > 3, 10_000, 'the looks');
  assert.equal(over, false, 'still to be decided');
  held.let();
  await job;
  assert.match(prompt, /Long talk number 3/);
});

test('after Stop, Quit ends the wait for a held file, and the next launch reads the lines', async (t) => {
  const c = await call(t, { timing: { storedTriesMs: [40], storedHeldMs: [5] } });
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Nobody sent this one.');
  await c.rec.stop('user');
  const reading = c.rec.storedReads.get(c.m.id);
  const held = hold(t, c, (name, how) => name === 'events.jsonl' && how === 'append');
  await until(() => held.tries.length > 3, 10_000, 'the looks');
  c.rec.quitting = true;
  assert.equal(await reading, null);
  held.let();
  assert.equal(c.info().stored_lines.status, 'pending');
  assert.equal(c.logged(/could not be read|ended early/).length, 0);
  c.rec.quitting = false;
  assert.equal(await c.rec.readStoredLines(c.m.id, { last: true }), 1);
});

const share = (c) => [...fs.readFileSync(path.join(c.m.dir, 'metrics.md'), 'utf8').matchAll(/^- \*\*(?:You|Them):\*\* (\d+)%/gm)].map((found) => Number(found[1]));

test('after Stop, metrics.md counts the lines that came late, with the same talk share as the page', async (t) => {
  const c = await call(t);
  c.server.say('them', 'Good morning to you.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Nobody sent this one.');
  await c.rec.stop('user');
  await until(() => c.info().stored_lines.status === 'read', 10_000, 'the stored lines');
  assert.ok(c.transcript().includes('Nobody sent this one.'));
  const { talkRatio } = buildReview(loadMeeting(c.m.dir, c.info())).metrics;
  assert.ok(talkRatio.me > 0);
  assert.deepEqual(share(c), [talkRatio.me, talkRatio.them].map((part) => Math.round(part * 100)));
});

test('after Stop, Quit between the two sides: transcript.md and metrics.md have the first side at once', async (t) => {
  const c = await call(t);
  c.server.say('them', 'Good morning to you.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Nobody sent this one.');
  const read = c.state.getTranscriptOn;
  let second;
  c.state.getTranscriptOn = async (id, config) => {
    if (id === 'rts-sys' && !second) await new Promise((resolve) => { second = resolve; });
    return read(id, config);
  };
  await c.rec.stop('user');
  const reading = c.rec.storedReads.get(c.m.id);
  await until(() => second, 10_000, 'the question for the second side');
  c.rec.quitting = true;
  second();
  await reading;
  assert.equal(c.info().stored_lines.status, 'pending');
  assert.ok(c.transcript().includes('Nobody sent this one.'));
  assert.ok(share(c)[0] > 0);
  c.rec.quitting = false;
  c.state.getTranscriptOn = read;
  await c.rec.readStoredLines(c.m.id, { last: true });
  assert.equal(count(c.transcript(), 'Nobody sent this one.'), 1);
});

/** A finished call whose first live line comes 20 s after its start, with a recording that has words before it. */
function withHead(c) {
  const events = c.events().map((e) => (e.t === 'transcript' ? { ...e, start: e.start + 20_000, end: e.end + 20_000 } : e));
  store.writeFileAtomic(path.join(c.m.dir, 'events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  store.writeJson(path.join(c.m.dir, 'info.json'), { ...c.info(), label: { video_id: 'v-1', indexed: true, named: true } });
  const seen = { reads: 0, open: null };
  return c.rec.client().then((client) => {
    client.videoWords = async () => {
      seen.reads += 1;
      seen.open = c.info().stored_lines.status;
      return ['Welcome', 'to', 'the', 'call.'].map((word, i) => ({ word, start: 2 + i / 2, end: 2.4 + i / 2 }));
    };
    c.rec.client = async () => client;
    return seen;
  });
}

test('after Stop, VideoDB answers with errors: one more round when the recording is ready, and then the first seconds are added in the same session', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  c.server.say('them', 'Good morning to you.');
  await until(() => c.texts().length === 2, 10_000, 'the live lines');
  c.server.broken = true;
  await c.rec.stop('user');
  await until(() => c.rec.storedTried.has(c.m.id), 10_000, 'the tries');
  const seen = await withHead(c);
  const tried = c.logged(/stored could not be read/).length;
  const filling = c.rec.fillTranscriptHead(c.m.id);
  await tick(10);
  assert.equal(seen.reads, 0, 'nothing is taken from the recording while the stored lines may still come');
  assert.equal(await filling, 1);
  assert.equal(c.logged(/stored could not be read/).length, tried + 4);
  assert.deepEqual([seen.reads, seen.open, c.info().stored_lines.status], [1, 'failed', 'failed']);
  // Nothing says whose words these are: they are saved without a side, and stand everywhere the call is read.
  const opening = 'Welcome to the call.';
  assert.deepEqual(c.events().filter((e) => e.t === 'unnamed').map((e) => [e.text, e.src]), [[opening, undefined]]);
  assert.ok(!c.texts().includes(opening));
  assert.match(c.transcript(), /Unknown speaker:\*\* Welcome to the call\./, 'transcript.md');
  const page = buildReview(loadMeeting(c.m.dir, c.info(), { strict: true }));
  assert.deepEqual(page.lines.filter((l) => l.text === opening).map((l) => l.unnamed), [true], "the call's page");
  assert.deepEqual(summarySources(page.lines).filter((l) => l.quote === opening).map((l) => l.speaker), ['Unknown speaker'], 'the summary');
  assert.ok(c.info().transcript_head);
  c.server.broken = false;
  assert.equal(await c.rec.readStoredLines(c.m.id, { last: true }), null, 'and no stored line is added after that');
});

test('when VideoDB answers again by then, its stored lines are added before anything from the recording', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  c.server.gone('me');
  await tick(10);
  c.server.say('me', 'Never sent.');
  c.server.broken = true;
  await c.rec.stop('user');
  await until(() => c.rec.storedTried.has(c.m.id), 10_000, 'the tries');
  const seen = await withHead(c);
  c.server.broken = false;
  await c.rec.fillTranscriptHead(c.m.id);
  assert.equal(c.info().stored_lines.status, 'read');
  assert.equal(seen.open === null || seen.open === 'read', true);
  assert.equal(c.texts('me').filter((x) => x === 'Never sent.').length, 1);
});

test('after Stop, a side with more lines than come in an answer is read to its end, and is not read while a part is missing', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  const from = Date.parse(c.info().started_at);
  const s = c.server.sides.me;
  s.lines = [...Array.from({ length: 1200 }, (_, i) => ({ text: `Line ${i}`, start: (from + 10_000 + i * 3000) / 1000, end: (from + 11_000 + i * 3000) / 1000 })), ...s.lines];
  let n = 0;
  c.state.getTranscriptOn = async (id, cfg) => {
    if (id !== 'rts-mic') return c.server.read(id, cfg);
    c.server.emptyStore = (n += 1) === 2; // the first try ends after one answer
    try {
      return c.server.read(id, cfg);
    } finally {
      c.server.emptyStore = false;
    }
  };
  await c.rec.stop('user');
  await until(() => c.info().stored_lines.status === 'read', 60_000, 'all of them');
  assert.equal(c.logged(/stored could not be read/).length, 1);
  assert.equal(c.texts('me').length, 1201);
  assert.equal(new Set(c.texts('me')).size, 1201);
});

test('Stop is not held up by a VideoDB that does not answer, and the summary goes on after the longest wait', async (t) => {
  const c = await call(t, { timing: { storedWaitMs: 120 }, settings: { summary: true } });
  c.server.say('me', 'Hello there, this is long enough to be a line.');
  await until(() => c.texts().length === 1, 10_000, 'the live line');
  let release;
  c.state.getTranscriptOn = () => new Promise((resolve) => { release = () => resolve({ transcriptionRecords: [] }); });
  const began = Date.now();
  await c.rec.stop('user');
  const took = Date.now() - began;
  assert.ok(took < 10_000, `Stop took ${took} ms`);
  await until(() => release, 10_000, 'the read');
  await until(() => ['ready', 'failed'].includes(store.readJson(path.join(c.m.dir, 'summary.json'), {}).status), 10_000, 'the summary, without the lines');
  assert.equal(c.info().stored_lines.status, 'pending');
  release();
});
