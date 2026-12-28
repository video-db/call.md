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
  const logs = [];
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient, platform: 'linux', arch: 'x64',
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null },
    getSettings: () => loadSettings(settings), patchSettings: (p) => patchSettings(settings, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state() {}, pill() {}, flash: (f) => flashes.push(f), caption: (c) => shown.push(c), tipNice() {} },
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
    rec, m, state, server, logs, shown, events, dataDir,
    flashed: () => flashes.map((f) => f && f.text),
    texts: (side) => events().filter((e) => e.t === 'transcript' && (!side || e.src === side)).map((e) => e.text),
    info: () => store.readJson(path.join(m.dir, 'info.json')),
    transcript: () => fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'),
    logged: (what) => logs.filter((l) => what.test(l.msg)),
  };
}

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
