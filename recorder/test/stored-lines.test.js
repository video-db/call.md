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
const { loadSettings, patchSettings } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');
const { FakeTranscripts } = require('./fake-transcripts');

const FAST = {
  transcriptSettleMs: 5, finalLinesMs: 60, finalMinMs: 5, socketCloseMs: 50, wsConnectMs: 200, requestMs: 150, captureStartMs: 200,
  reconnectMs: [10, 20], reconnectEveryMs: 30, downNoticeMs: 20_000, pingEveryMs: 20, pingDeadMs: 2000, captureCommandMs: 100,
  captureStopWaitMs: 30, captureStopCapMs: 200, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 200, lateStreamPollMs: 10,
  lateStreamWaitMs: 100, exportFastMs: 50, exportSlowMs: 50, eventStopMs: [5], storedTriesMs: [1, 20, 20, 20], storedOfflineMs: 10,
  storedQuietMs: 40, storedAskMs: 40, storedSureMs: 15, storedEveryMs: 15, storedSlowMs: 60, storedErrorMaxMs: 60, storedSpreadMs: 2, transcriptStartWaitMs: 60_000,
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
  await until(() => ['me', 'them'].every((side) => m.transcribing[side]), 2000, 'the live transcripts');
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
  await until(() => c.m.sockets[side] !== ws && !c.m.socketDown[side], 1000, 'the new connection');
}

const starts = (c, side) => c.server.sides[side].starts;
const stops = (c, side) => c.server.sides[side].stops;

const count = (text, what) => text.split(what).length - 1;

// ------------------------------------------------------------------------------------------------- reading them

test('more than 1,000 stored lines are read by time, each once', async () => {
  const server = new FakeTranscripts({ transcripts: [], sockets: [], transcriptStops: [] });
  const from = Date.now() - 4000_000;
  for (let i = 0; i < 2500; i += 1) server.sides.me.lines.push({ text: `Line ${i}`, start: (from + i * 1000 + 0.4) / 1000, end: (from + i * 1000 + 800) / 1000 });
  const asked = [];
  const stream = { getTranscript: async (cfg) => { asked.push(cfg); return server.read('rts-mic', cfg); } };
  const lines = await VideoDB.prototype.transcriptBetween.call({}, stream, from - 5000, Date.now());
  assert.equal(lines.length, 2500);
  assert.deepEqual([lines[0].text, lines[999].text, lines[1000].text, lines[2499].text], ['Line 0', 'Line 999', 'Line 1000', 'Line 2499']);
  assert.equal(asked.length, 3);
  // 1,000 lines that all begin at one moment end it too.
  server.sides.me.lines = Array.from({ length: 1000 }, (_, i) => ({ text: `Same ${i}`, start: from / 1000, end: from / 1000 }));
  assert.equal((await VideoDB.prototype.transcriptBetween.call({}, stream, from - 5000, Date.now())).length, 1000);
});

// ------------------------------------------------------------------------------------------------- during the call

test('VideoDB stops sending a side and goes on writing: the lines are found and read during the call, each once, and nothing is stopped', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 500, 'the live line');
  c.server.gone('me');
  await tick(10);
  c.server.say('me', 'The first one that never came.');
  await ticking(c, () => c.texts('me').length === 2, 2000, 'the missing line');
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
  await until(() => c.shown.length === 1, 500, 'the live line');
  assert.ok(Number.isFinite(c.shown[0].said) && !c.shown[0].known);
  c.server.gone('me');
  c.server.say('me', 'Never sent.');
  await ticking(c, () => c.later.length === 1, 2000, 'the late line');
  await tick(60);
  const [line] = c.later;
  const stored = c.server.sides.me.lines.at(-1);
  assert.deepEqual([c.later.length, line.src, line.text], [1, 'me', 'Never sent.']);
  assert.ok(Math.abs(line.said - stored.start * 1000) < 2);
  assert.ok(line.at >= 0 && line.until >= line.at && line.until <= c.m.clock.elapsedMs());
  c.m.sockets.me.push({ channel: 'transcript', data: { text: 'Never sent.', is_final: true, start: stored.start * 1000, end: stored.end * 1000 } });
  await until(() => c.shown.length === 2, 500, 'the live copy');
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
  await until(() => c.texts().length === 1, 500, 'the live line');
  const asked = () => c.state.transcriptQueries.filter((q) => q.id === 'rts-mic').length;
  await ticking(c, () => asked() >= 4, 2000, 'a few questions');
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
  await ticking(c, () => c.m.stored.me.suspect.size === 1, 1000, 'the first look');
  assert.deepEqual(c.texts('me'), []);
  c.m.sockets.me.push({ channel: 'transcript', data: { text: 'On its way.', is_final: true, start: s.lines[0].start * 1000, end: s.lines[0].end * 1000 } });
  await until(() => c.texts('me').length === 1, 500, 'the line');
  await ticking(c, () => c.m.stored.me.suspect.size === 0, 1000, 'the second look');
  assert.equal(c.m.stored.me.fetching, false);
  assert.deepEqual(c.texts('me'), ['On its way.']);
});

test('reading ends once live words prove that lines come again, with one last read for what was stored in between', async (t) => {
  const c = await call(t);
  c.server.gone('me');
  c.server.say('me', 'Never sent.');
  await ticking(c, () => c.m.stored.me.fetching, 2000, 'the reading');
  await tick(5);
  // An older line that comes now proves nothing.
  c.m.sockets.me.push({ channel: 'transcript', data: { text: 'Said a minute ago.', is_final: true, start: Date.now() - 60_000, end: Date.now() - 59_000 } });
  await until(() => c.texts('me').includes('Said a minute ago.'), 500, 'the old line');
  assert.equal(c.m.stored.me.last, false);
  c.server.say('me', 'Stored just before live came back.');
  c.server.sides.me.to = c.m.sockets.me.connectionId;
  c.server.say('me', 'Live again.', -20);
  await until(() => c.m.stored.me.last, 500, 'the proof');
  await ticking(c, () => !c.m.stored.me.fetching, 1000, 'the end of it');
  assert.ok(c.texts('me').includes('Stored just before live came back.'));
  assert.equal(new Set(c.texts('me')).size, c.texts('me').length);
});

test('a connection that comes back is left out by VideoDB ("already running"): the lines are read, and nothing is stopped', async (t) => {
  const c = await call(t, { timing: { transcriptStartWaitMs: 60 } });
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 500, 'the live line');
  await reconnect(c, 'me');
  await until(() => c.server.answers.some((a) => /already/.test(a.message || '')), 1000, 'the second start');
  await tick(5);
  c.server.say('me', 'Said after the reconnection.');
  await ticking(c, () => c.texts('me').length === 2, 2000, 'the line');
  await ticking(c, () => c.m.startWait.me === null, 1000, 'the check for a start that never was');
  c.server.say('me', 'And one more.');
  await ticking(c, () => c.texts('me').length === 3, 1000, 'the next line');
  assert.equal(stops(c, 'me'), 0);
  assert.equal(c.m.transcriptRestarts.me, 0);
});

test('a started transcript with no line and no word is stopped and started, at most three times; after that the lines are still read', async (t) => {
  const c = await call(t, { timing: { transcriptStartWaitMs: 30 } });
  c.server.deafStarts = true;
  await c.rec.setMuted('me', true);
  await until(() => stops(c, 'me') === 1, 500, 'the mute');
  await c.rec.setMuted('me', false);
  await ticking(c, () => c.m.transcriptRestarts.me === 3 && c.m.startWait.me === null && c.m.stored.me.fetching, 4000, 'three restarts');
  const n = stops(c, 'me');
  c.server.sides.me.deaf = false;
  c.server.gone('me');
  c.server.say('me', 'Heard after all.');
  await ticking(c, () => c.texts('me').includes('Heard after all.'), 1000, 'the line');
  assert.equal(stops(c, 'me'), n, 'no fourth');
});

test('that restart notes what was lost since an unmute, and since a resume', async (t) => {
  for (const how of ['unmute', 'resume']) {
    const c = await call(t, { timing: { transcriptStartWaitMs: 40 } });
    c.server.say('me', 'Hello there.');
    c.server.say('them', 'Good morning.');
    await until(() => c.texts().length === 2, 500, 'the live lines');
    if (how === 'unmute') await c.rec.setMuted('me', true);
    else await c.rec.pause();
    await until(() => stops(c, 'me') === 1, 500, 'the stop');
    await tick(10);
    c.server.deafStarts = true;
    const wanted = Date.now();
    if (how === 'unmute') await c.rec.setMuted('me', false);
    else await c.rec.resume();
    await until(() => starts(c, 'me') === 2, 500, 'the start');
    c.server.deafStarts = false;
    await ticking(c, () => c.m.transcriptRestarts.me === 1, 1000, 'the restart');
    assert.ok(Math.abs(c.m.away.me ? c.m.away.me.from - wanted : 0) < 30, `${how}: from then on`);
    assert.ok(c.m.away.me || c.logged(/live lines come again/).length, how);
    await c.rec.shutdown();
  }
});

test('VideoDB does not transcribe a quiet side any more: it is started again without a stop, and again until it works', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 500, 'the live line');
  c.server.halt(c.server.sides.me);
  c.server.refuseAfterStop = true;
  c.server.sides.me.stops = 1; // a stop of before, taking effect now
  await ticking(c, () => c.m.away.me && starts(c, 'me') >= 2, 2000, 'the first try');
  c.server.refuseAfterStop = false;
  await ticking(c, () => c.m.transcribing.me && c.server.sides.me.running, 6000, 'a start that works');
  assert.equal(c.state.transcriptStops.length, 0, 'no stop was sent');
  c.server.say('me', 'Here again.', -20);
  await until(() => c.texts('me').includes('Here again.'), 500, 'live again');
  assert.equal(c.events().filter((e) => e.t === 'live_gap' && e.src === 'me').length + (c.m.away.me ? 1 : 0) <= 1, true);
});

test('stopped for lack of credit: no start is tried', async (t) => {
  const c = await call(t);
  c.server.halt(c.server.sides.me, 'insufficient_credit');
  await ticking(c, () => c.m.away.me, 2000, 'the look');
  for (let i = 0; i < 20; i += 1) {
    await c.rec.tick();
    await tick(5);
  }
  assert.equal(starts(c, 'me'), 1);
});

test('a start refused for lack of credit after a reconnection: the transcript that still runs is read on', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 500, 'the live line');
  c.server.noCredit = true;
  await reconnect(c, 'me');
  await until(() => c.m.stored.me.noCredit, 1000, 'the refusal');
  assert.equal(c.m.transcribing.me, false);
  c.server.say('me', 'Said without credit for a new start.');
  await ticking(c, () => c.texts('me').length === 2, 2000, 'the line');
  assert.equal(stops(c, 'me'), 0);
});

test('a stop that is answered late and takes effect after the unmute is found by the status, and the side is started again', async (t) => {
  const c = await call(t, { timing: { captureCommandMs: 30 } });
  c.server.lateStops = 1;
  await c.rec.setMuted('me', true);
  await until(() => stops(c, 'me') === 1, 500, 'the stop');
  await tick(50);
  await c.rec.setMuted('me', false);
  await until(() => c.m.transcribing.me, 1000, 'the start, answered "already running"');
  c.server.settle();
  assert.equal(c.server.sides.me.running, false);
  await ticking(c, () => c.server.sides.me.running, 2000, 'the start again');
  assert.equal(stops(c, 'me'), 1);
});

test('speaker letters: none on a line read later, and none kept over a transcript that began again, asked for or not', async (t) => {
  const c = await call(t);
  const lines = () => c.events().filter((e) => e.t === 'transcript').map((e) => [e.text, e.who || null]);
  c.server.say('them', 'I am the first.', 0, 'A');
  await until(() => lines().length === 1, 500, 'the first line');
  c.server.beginAgain('them');
  c.server.say('them', 'I am somebody else.', 0, 'A');
  await until(() => lines().length === 2, 500, 'the second line');
  await reconnect(c, 'them');
  await until(() => c.server.answers.some((a) => /already/.test(a.message || '')), 1000, 'the second start');
  await tick(5);
  c.server.say('them', 'Nobody knows my letter.', 0, 'A');
  await ticking(c, () => lines().length === 3, 2000, 'the line read later');
  c.server.sides.them.to = c.m.sockets.them.connectionId;
  c.server.say('them', 'Live after "already running".', -20, 'A');
  await until(() => lines().length === 4, 500, 'the last line');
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
  await ticking(c, () => c.texts('me').length === 2, 2000, 'both');
  assert.deepEqual(c.texts('me'), ['Yes.', 'Yes.']);
});

// ------------------------------------------------------------------------------------------------- after Stop

test('after Stop the stored lines that never came are added once, at their time, and the call is marked as read', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  c.server.say('them', 'Good morning to you.');
  await until(() => c.texts().length === 2, 500, 'the live lines');
  c.server.gone('me');
  await tick(10);
  c.server.say('me', 'Nobody sent this one.');
  await tick(10);
  c.server.say('them', 'And this one came live.');
  await until(() => c.texts().length === 3, 500, 'the last live line');
  assert.equal(c.info().stored_lines.status, 'pending');
  const said = c.server.sides.me.lines.at(-1);
  await c.rec.stop('user');
  await until(() => c.info().stored_lines.status === 'read', 1000, 'the stored lines');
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
  await until(() => c.texts().length === 1, 500, 'the live line');
  const old = c.server.side('rts-mic-old');
  c.server.sides.old = old;
  old.lines.push({ text: 'From the first stream.', start: Date.now() / 1000, end: Date.now() / 1000 });
  c.state.rtstreams = () => [c.state.stream('rts-mic-old', 'mic:default', 1), c.state.stream('rts-mic', 'mic:default', 2), c.state.stream('rts-sys', 'system_audio:default', 2)];
  await c.rec.stop('user');
  await until(() => c.info().stored_lines.status === 'read', 1000, 'the stored lines');
  assert.ok(c.texts('me').includes('From the first stream.'));
});

test('after Stop, no lines from VideoDB for a side that had some is a failed try: after the last one it waits for the next launch, which is the end of it', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  await until(() => c.texts().length === 1, 500, 'the live line');
  c.server.emptyStore = true;
  await c.rec.stop('user');
  await until(() => c.rec.storedTried.has(c.m.id), 1000, 'the tries');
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
  await until(() => c.texts().length === 1, 500, 'the live line');
  c.server.gone('me');
  c.server.say('me', 'Said with nobody listening.');
  await c.rec.stop('user');
  c.server.offline = true;
  const asked = c.state.transcriptQueries.length;
  await until(() => c.state.transcriptQueries.length > asked + 12, 2000, 'far more looks than there are tries');
  assert.equal(c.info().stored_lines.status, 'pending');
  assert.equal(c.rec.storedTried.has(c.m.id), false);
  assert.equal(c.logged(/stored could not be read/).length, 1);
  c.server.offline = false;
  await until(() => c.info().stored_lines.status === 'read', 1000, 'the stored lines');
  assert.ok(c.texts('me').includes('Said with nobody listening.'));
});

test('nothing is taken from the recording while the stored lines are still to be read, and afterwards no line is there twice', async (t) => {
  const c = await call(t);
  c.server.say('me', 'Hello there.');
  c.server.say('them', 'Good morning to you.');
  await until(() => c.texts().length === 2, 500, 'the live lines');
  c.server.emptyStore = true;
  await c.rec.stop('user');
  await until(() => c.rec.storedTried.has(c.m.id), 1000, 'the tries');
  const file = path.join(c.m.dir, 'info.json');
  // The recording has words before the first live line, which the fix for the call's first seconds would add.
  const started = Date.parse(c.info().started_at);
  const events = c.events().map((e) => (e.t === 'transcript' ? { ...e, start: e.start + 20_000, end: e.end + 20_000 } : e));
  store.writeFileAtomic(path.join(c.m.dir, 'events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  store.writeJson(file, { ...c.info(), label: { video_id: 'v-1', indexed: true, named: true } });
  let reads = 0;
  const client = await c.rec.client();
  client.videoWords = async () => { reads += 1; return []; };
  c.rec.client = async () => client;
  assert.equal(await c.rec.fillTranscriptHead(c.m.id), null);
  assert.equal(reads, 0, 'the recording was not asked');
  assert.equal(c.info().transcript_head, undefined, 'and the fix is still to come');
  c.rec.storedTried.clear(); // the next launch
  c.rec.readStoredLines(c.m.id, { last: true });
  assert.notEqual(await c.rec.fillTranscriptHead(c.m.id), null);
  assert.equal(c.info().stored_lines.status, 'failed');
  assert.ok(Number.isFinite(started) && c.info().transcript_head, 'now it ran');
});

test('Stop is not held up by a VideoDB that does not answer, and the summary goes on after the longest wait', async (t) => {
  const c = await call(t, { timing: { storedWaitMs: 120 }, settings: { summary: true } });
  c.server.say('me', 'Hello there, this is long enough to be a line.');
  await until(() => c.texts().length === 1, 500, 'the live line');
  let release;
  c.state.getTranscriptOn = () => new Promise((resolve) => { release = () => resolve({ transcriptions: [] }); });
  const began = Date.now();
  await c.rec.stop('user');
  const took = Date.now() - began;
  assert.ok(took < 1000, `Stop took ${took} ms`);
  await until(() => release, 1000, 'the read');
  await until(() => ['ready', 'failed'].includes(store.readJson(path.join(c.m.dir, 'summary.json'), {}).status), 2000, 'the summary, without the lines');
  assert.equal(c.info().stored_lines.status, 'pending');
  release();
});
