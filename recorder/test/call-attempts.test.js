'use strict';

/**
 * A new name for a video and a direct clip are noted in the call's record before they are sent, so a Delete waits for
 * an answer that was lost (lib/call-attempts.js, lib/delete-checks.js).
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Recorder } = require('../lib/recorder');
const V = require('../lib/videodb');
const P = require('../lib/paths');
const store = require('../lib/store');
const { madeFor } = require('../lib/delete-media');
const { useMeetingsDir, until } = require('./helpers');

const id = '2026-11-03-1000-sync', VIDEO = 'm-one';
const stream = 'https://example.invalid/clip.m3u8';
const answer = status => Object.assign(new Error('answer'), { response: { status } });
const lost = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

function fixture(t, info = {}, days = 0) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attempts-'));
  useMeetingsDir(path.join(dataDir, 'meetings'));
  const file = path.join(P.meetingDir(dataDir, id), 'info.json');
  const ended = Date.now() - days * 24 * 60 * 60 * 1000;
  store.writeJson(file, {
    meeting_id: id, title: 'Weekly', title_source: 'given', media_owner: 'a', collection_id: 'c-1', capture_session_id: 'session-a', status: 'ready',
    started_at: new Date(ended - 120_000).toISOString(), ended_at: new Date(ended).toISOString(), duration_sec: 120,
    export: { status: 'ready', video_id: VIDEO, stream_url: stream, length_sec: 120 }, transcript_head: { lines: 0 }, ...info,
  });
  fs.writeFileSync(path.join(path.dirname(file), 'events.jsonl'), '');
  const sent = [], read = () => store.readJson(file);
  const reply = { label: () => ({ named: true, indexed: true }) };
  const make = () => {
    const rec = new Recorder({ dataDir, getSettings: () => ({}), ui: { state() {}, flash() {} }, notify() {}, log() {},
      auth: { billingUrl: () => null, status: () => ({ signedIn: true, userId: 'a' }), credential: async () => 'a1', pageOwner: () => 'a' } });
    clearInterval(rec.ticker);
    t.after(() => rec.shutdown());
    rec.t = { ...rec.t, labelRetryMs: [] };
    rec.renderReview = rec.rerenderReview = rec.publish = () => {};
    rec.newClient = apiKey => ({ apiKey, labelVideo: async (collection, video, { name, index }) => {
      sent.push({ video, name, index, noted: read().label_attempts });
      return reply.label(rec);
    } });
    return rec;
  };
  return { rec: make(), make, file, read, sent, reply };
}

test('a name is in the record before it is sent, and the note goes with its label', async t => {
  const f = fixture(t);
  await f.rec.labelVideo(id, VIDEO);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(Object.keys(f.sent[0].noted), [VIDEO]);
  assert.ok(Date.parse(f.sent[0].noted[VIDEO].at));
  const { label, label_attempts } = f.read();
  assert.deepEqual([label.named, label_attempts], [true, undefined]);
});

test('a name that can\'t be noted is not sent', async t => {
  const f = fixture(t);
  const real = store.writeJson;
  t.mock.method(store, 'writeJson', (file, value, ...rest) => {
    if (value?.label_attempts) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return real(file, value, ...rest);
  });
  await f.rec.labelVideo(id, VIDEO);
  assert.deepEqual([f.sent.length, f.read().label], [0, undefined]);
});

test('a refused name settles the note, and one without an answer keeps it', async t => {
  for (const [error, stays] of [[answer(400), false], [answer(404), false], [answer(401), true], [answer(429), true], [answer(503), true], [lost(), true]]) {
    const f = fixture(t);
    f.reply.label = () => { throw error; };
    await f.rec.labelVideo(id, VIDEO);
    assert.equal(f.sent.length, 1);
    assert.equal(Boolean(f.read().label_attempts?.[VIDEO]), stays, String(error.response?.status || error.code));
  }
});

test('a lost name goes again at the next launch, also for an old call, and only then the note goes', async t => {
  const label = { video_id: VIDEO, named: true, indexed: true, name: 'before', v: 9 };
  for (const [days, info, index] of [[0, { label }, false], [400, { label }, false], [400, {}, false], [0, {}, true]]) {
    const f = fixture(t, { ...info, label_attempts: { [VIDEO]: { at: new Date().toISOString() } } }, days);
    f.rec.resumeMeeting(id, 0, f.read());
    await until(() => f.read().label_attempts === undefined, 5000, 'the note goes');
    assert.deepEqual(f.sent.map(one => [one.video, one.index]), [[VIDEO, index]], `${days} days, ${info.label ? 'named before' : 'never named'}`);
    assert.equal(f.read().label.named, true);
    await f.make().labelVideo(id, VIDEO, { renameOnly: true });
    assert.equal(f.sent.length, 1, 'nothing is left to send');
  }
});

test('a name that was on its way when Call.md closed goes again even when the label has it already', async t => {
  const f = fixture(t);
  await f.rec.labelVideo(id, VIDEO);
  store.writeJson(f.file, { ...f.read(), label_attempts: { [VIDEO]: { at: new Date().toISOString() } } });
  const next = f.make();
  next.resumeMeeting(id, 0, f.read());
  await until(() => f.sent.length === 2 && !f.read().label_attempts, 5000, 'sent again');
});

test('a call whose video was replaced while its name was sent still names both', async t => {
  const f = fixture(t);
  f.reply.label = () => {
    const now = f.read();
    store.writeJson(f.file, { ...now, export: { ...now.export, video_id: 'm-two' }, label: { video_id: 'm-two', named: true, at: 'later' } });
    return { named: true, indexed: true };
  };
  await f.rec.labelVideo(id, VIDEO);
  assert.equal(f.read().label.video_id, 'm-two');
  assert.deepEqual(madeFor(f.read()).assets.sort(), [VIDEO, 'm-two']);
});

// ------------------------------------------------------------------ clips

/** The real VideoDB client over a stand-in SDK, so the note's place right before the request is the app's own. */
function clipFixture(t, make, lookup = () => {}) {
  const f = fixture(t);
  const seen = [];
  f.rec.newClient = apiKey => new V.VideoDB({ apiKey, sdk: { connect: () => ({ getCollection: async () => ({ getVideo: async () => {
    lookup();
    return { playerUrl: null, generateStream: async () => { seen.push(Object.keys(f.read().direct_clip_attempts ?? {}).length); return make(); } };
  } }) }) } });
  return { ...f, seen, clip: () => f.rec.clip({ meeting: id, start: '00:01', end: '00:30' }) };
}

test('a direct clip is in the record before it is sent, and the note goes when the clip is saved', async t => {
  const f = clipFixture(t, () => stream);
  const result = await f.clip();
  assert.ok(result.ok, result.message);
  assert.deepEqual(f.seen, [1]);
  const { clips, direct_clip_attempts } = f.read();
  assert.deepEqual([clips.length, direct_clip_attempts], [1, undefined]);
});

test('a clip without an answer keeps its note and is not sent again by itself', async t => {
  const f = clipFixture(t, () => { throw lost(); });
  await assert.rejects(f.clip(), /socket hang up/);
  const [note] = Object.values(f.read().direct_clip_attempts);
  assert.ok(Date.now() - Date.parse(note.at) < 60_000);
  f.make().resumeMeeting(id, 0, f.read());
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.seen.length, 1);
});

test('a clip that VideoDB refused, or that never went out, leaves no note', async t => {
  const refused = clipFixture(t, () => { throw answer(422); });
  await assert.rejects(refused.clip());
  assert.deepEqual([refused.seen, refused.read().direct_clip_attempts], [[1], undefined]);

  const before = clipFixture(t, () => stream, () => { throw lost(); });
  await assert.rejects(before.clip());
  assert.deepEqual([before.seen, before.read().direct_clip_attempts], [[], undefined]);

  const held = clipFixture(t, () => stream);
  const real = store.writeJson;
  t.mock.method(store, 'writeJson', (file, value, ...rest) => {
    if (value?.direct_clip_attempts) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return real(file, value, ...rest);
  });
  assert.equal((await held.clip()).ok, false);
  assert.deepEqual([held.seen, held.read().direct_clip_attempts], [[], undefined]);
});
