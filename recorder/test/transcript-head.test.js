'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const T = require('../lib/transcript');
const store = require('../lib/store');
const Gate = require('../lib/meeting-guard');
const { CallWrites } = require('../lib/call-writes');
const { Recorder } = require('../lib/recorder');
const { atLaunch, useMeetingsDir } = require('./helpers');
const { CAPTURE_DOWN_NOTICE, CAPTURE_UP_NOTICE } = require('../lib/mix');

const START = Date.parse('2026-12-20T19:00:00Z');
const live = (startSec, endSec, text, src = 'them') => ({ t: 'transcript', ts: START + endSec * 1000, src, text, start: START + startSec * 1000, end: START + endSec * 1000 });
const words = (...rows) => rows.map(([word, start, end]) => ({ word, start, end }));
const text = (lines) => lines.map((l) => l.text);
/** I was muted from the start on: whatever the recording has is the other side's. */
const meMuted = { t: 'muted', src: 'me', muted: true, ts: START };

test('the words before the first live line become filled lines, in order, as epoch times', () => {
  const events = [meMuted, live(13, 18, 'Noted. Let me write that down.')];
  const lines = T.headLines(words(['Hi', 1, 1.3], ['there,', 1.4, 1.9], ['thanks', 2, 2.3], ['for', 2.3, 2.5], ['joining.', 2.5, 3], ['Sure,', 8, 8.4], ['before', 8.5, 8.9], ['we', 9, 9.1], ['start.', 9.2, 9.8]), events, START);
  assert.deepEqual(text(lines), ['Hi there, thanks for joining.', 'Sure, before we start.']);
  assert.deepEqual(lines.map((l) => [l.t, l.src, l.filled]), [['transcript', 'them', true], ['transcript', 'them', true]]);
  assert.equal(lines[0].start, START + 1000);
  assert.equal(lines[0].end, START + 3000);
  assert.ok(lines[0].start < lines[1].start);
  // Merged into the log they sort before the live line, and the live line is untouched.
  const segments = T.segmentsFrom([...events, ...lines], START);
  assert.deepEqual(segments.map((s) => s.text), ['Hi there, thanks for joining.', 'Sure, before we start.', 'Noted. Let me write that down.']);
  assert.equal(segments[0].filled, true);
  assert.equal(segments[2].filled, undefined);
});

test('words the first live lines already have are not said twice at the boundary', () => {
  const events = [live(13, 18, 'Noted. Let me write that down.'), live(18.5, 22, 'The first item is mine.')];
  // The recording's clock runs about three seconds behind the call's: its words 10 s on are the live line's.
  const lines = T.headLines(words(['Sure,', 6, 6.4], ['before', 6.5, 6.9], ['we', 7, 7.1], ['start.', 7.2, 7.8], ['Noted.', 10, 10.4], ['Let', 10.5, 10.7], ['me', 10.7, 10.8], ['write', 10.9, 11.2], ['that', 11.3, 11.5], ['down.', 11.6, 12.1]), events, START);
  assert.deepEqual(text(lines), ['Sure, before we start.']);
});

test('a single repeated word is not mistaken for the boundary', () => {
  const events = [live(10, 12, 'Right, then the plan.')];
  const lines = T.headLines(words(['That', 2, 2.2], ['is', 2.3, 2.4], ['right.', 2.5, 3], ['Right,', 9.4, 9.8]), events, START);
  assert.deepEqual(text(lines), ['That is right.', 'Right,']);
});

test('there is nothing to fill when the live transcript began at once, never began, or the call was paused first', () => {
  const w = words(['Hello', 0.2, 0.5], ['there.', 0.6, 0.9]);
  assert.deepEqual(T.headLines(w, [live(1, 3, 'Hello there.')], START), []);
  assert.equal(T.headGap([live(1, 3, 'Hello there.')], START), null);
  assert.deepEqual(T.headLines(w, [], START), []);
  assert.equal(T.headGap([], START), null);
  const paused = [{ t: 'paused', ts: START + 5000 }, { t: 'resumed', ts: START + 9000 }, live(14, 16, 'Back again.')];
  assert.deepEqual(T.headLines(words(['Hello', 1, 1.5]), paused, START), []);
  assert.deepEqual(T.headLines(null, [live(13, 16, 'x')], START), []);
  assert.deepEqual(T.headLines(words(['Hello', 14, 14.5], ['later.', 15, 15.5]), [live(13, 16, 'x')], START), [], 'words after the first live line are not head');
});

test('several words the index could not tell apart are left out, and no opening line runs over the live ones', () => {
  const events = [live(9, 12, 'Then we can start.')];
  const lines = T.headLines(words(['Hello', 1, 1.4], ['everyone.', 1.5, 2.1], ['103104105106', 5, 46], ['Ready?', 7, 7.5]), events, START);
  assert.deepEqual(text(lines), ['Hello everyone.', 'Ready?']);
  assert.ok(lines.every((l) => l.end <= START + 9000));
  // A slow word is still a word.
  assert.deepEqual(text(T.headLines(words(['Sooo', 1, 3.9], ['hello.', 4, 4.5]), events, START)), ['Sooo hello.']);
});

test('a long silence or a long run of words starts a new filled line', () => {
  const run = Array.from({ length: 35 }, (_, i) => [`w${i}`, 1 + i * 0.2, 1.15 + i * 0.2]);
  const lines = T.headLines(words(['One', 1, 1.2], ['two', 1.3, 1.5], ['three', 4, 4.3], ...run.map(([w, s, e]) => [w, s + 10, e + 10])), [meMuted, live(30, 33, 'x y')], START);
  assert.equal(lines[0].text, 'One two');
  assert.equal(lines[1].text.startsWith('three'), true);
  assert.ok(lines.length >= 3);
  assert.ok(lines.every((l) => l.text.split(' ').length <= 30));
});

// ---------------------------------------------------------------- whose the opening lines are

/** Words a third of a second apart, said by one voice of the index. */
const saying = (speaker, from, sentence) => sentence.split(' ').map((word, i) => ({ word, start: from + i / 3, end: from + i / 3 + 0.3, ...(speaker ? { speaker } : {}) }));
const LATER = [
  ['A', 13, 'me', 'I will send the first draft of it to everyone tonight.'],
  ['B', 18, 'them', 'Good, then we can look at the numbers together tomorrow.'],
];
const laterLines = LATER.map(([, from, src, sentence]) => live(from, from + 3.7, sentence, src));
const laterWords = LATER.flatMap(([speaker, from, , sentence]) => saying(speaker, from, sentence));
const sides = (lines) => lines.map((l) => [l.t === 'unnamed' ? 'unnamed' : l.src, l.text]);

test('an opening line stands under the side whose voice it is in the rest of the call', () => {
  const head = [...saying('A', 1, 'Good morning, can you hear me?'), ...saying('B', 5, 'Yes, loud and clear.'), ...saying('A', 8, 'Then let us start.')];
  assert.deepEqual(sides(T.headLines([...head, ...laterWords], laterLines, START)), [
    ['me', 'Good morning, can you hear me?'], ['them', 'Yes, loud and clear.'], ['me', 'Then let us start.'],
  ]);
});

test('an opening line whose voice is not known stands under nobody', () => {
  const head = saying('A', 1, 'Good morning, can you hear me?');
  const none = (words, events, why) => assert.deepEqual(sides(T.headLines(words, events, START)), [['unnamed', 'Good morning, can you hear me?']], why);
  none([...head.map(({ speaker, ...w }) => w), ...laterWords], laterLines, 'the index gave it no voice');
  none([...head.map((w) => ({ ...w, speaker: 'C' })), ...laterWords], laterLines, 'a voice that is not heard again');
  none([...head, ...laterWords.map((w) => ({ ...w, speaker: 'A' }))], laterLines, 'one voice for both sides');
  none([...head, ...laterWords.slice(0, 5)], laterLines, 'too few words to know it');
  none(head, [live(13, 18, 'Something later.')], 'nothing to know it from');
});

test('a word without a voice belongs to the voice around it, and to nobody between two', () => {
  const [a, b] = [saying('A', 1, 'Can you all hear me well?'), saying('B', 3.2, 'Yes, I can.')];
  delete a[2].speaker;
  assert.deepEqual(sides(T.headLines([...a, ...b, ...laterWords], laterLines, START)), [['me', 'Can you all hear me well?'], ['them', 'Yes, I can.']]);
  delete b[0].speaker;
  assert.deepEqual(sides(T.headLines([...a, ...b, ...laterWords], laterLines, START)), [['me', 'Can you all hear me well?'], ['unnamed', 'Yes,'], ['them', 'I can.']]);
});

test('after a sleep the recording is behind the call: no opening line gets a name from words said then', () => {
  // I talk nearly all the time. The computer sleeps from 60 to 96 s, so later words stand 36 s earlier in the recording.
  const slept = { t: 'slept', ts: START + 96_000, from: START + 60_000, to: START + 96_000 };
  const turns = [];
  for (let t = 13; t < 300; t += 10) if (t < 50 || t > 96) turns.push(['A', t, 'me', `Point ${t} is about the plan that we have for the coming spring and the summer after it.`]);
  const answer = ['B', 199.1, 'them', 'That is fine with me and I will tell the others about it.'];
  const reply = ['B', 53.5, 'them', 'Yes, I can hear you very well over here.'];
  const fill = (...said) => {
    const events = [...said.map(([, from, src, sentence]) => live(from, from + sentence.split(' ').length / 3, sentence, src)), slept];
    const index = said.flatMap(([speaker, from, , sentence]) => saying(speaker, from > 96 ? from - 36 : from, sentence));
    return sides(T.headLines([...saying('B', 1, 'Good morning, can you hear me?'), ...index], events, START));
  };
  assert.deepEqual(fill(...turns, answer), [['unnamed', 'Good morning, can you hear me?']]);
  assert.deepEqual(fill(...turns, reply, answer), [['them', 'Good morning, can you hear me?']], 'known from before the sleep');
});

test('with one side muted or not recorded all the while, an opening line is the other side\'s without any voice', () => {
  const head = saying(null, 1, 'Good morning to you all.');
  const mute = (src, sec, muted = true, more = {}) => ({ t: 'muted', src, muted, ts: START + sec * 1000, ...more });
  const side = (...marks) => sides(T.headLines(head, [...marks, live(13, 18, 'Something later.')], START))[0][0];
  assert.equal(side(mute('me', 0)), 'them');
  assert.equal(side(mute('them', 0)), 'me');
  assert.equal(side(mute('me', 1.5, true, { reason: 'permission' })), 'them', 'not recorded at all: its mark can come a moment late');
  assert.equal(side(mute('me', 1.5)), 'unnamed', 'muted only after the first word');
  assert.equal(side(mute('me', 0), mute('me', 10, false)), 'unnamed', 'unmuted before the live transcript began');
  assert.equal(side(mute('me', 0), mute('me', 2, false), mute('me', 3)), 'unnamed', 'unmuted in between');
  assert.equal(side(mute('me', 0), mute('me', 14, false)), 'them', 'unmuted later');
});

// ---------------------------------------------------------------- the recorder fills it in once, at no request cost

function fixture(t, { eventsList, label = { video_id: 'm-1', indexed: true, named: true }, vdbWords = async () => [], extra = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-head-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-20-1900-head';
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const info = { meeting_id: id, title: 'Head', started_at: new Date(START).toISOString(), ended_at: new Date(START + 60000).toISOString(), duration_sec: 60, status: 'complete', collection_id: 'c-1', export: { status: 'ready' }, label, media_owner: 'owner-1', ...extra };
  store.writeJson(path.join(dir, 'info.json'), info);
  for (const e of eventsList) store.appendJsonLine(path.join(dir, 'events.jsonl'), e);
  const asked = [];
  const rec = Object.create(Recorder.prototype);
  Object.assign(rec, { headFills: new Map(), d: { dataDir: root, getSettings: () => ({}) }, closed: false, quitting: false, m: null, balanceAccount: 0, pages: { owner: () => 'owner-1' }, log() {}, renderReview: () => { rec.rendered = (rec.rendered || 0) + 1; return null; },
    client: async () => ({ apiKey: 'k', videoWords: async (c, v, guard) => { asked.push([c, v]); return vdbWords(guard, rec); } }) });
  atLaunch(rec);
  return { rec, id, dir, asked, info: () => store.readJson(path.join(dir, 'info.json')), events: () => store.readJsonLines(path.join(dir, 'events.jsonl')) };
}

test('an indexed call gets its first words from the index, once, and transcript.md follows', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Noted. Let me write that down.')], vdbWords: async () => words(['Hi', 1, 1.3], ['there.', 1.4, 2]) });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), 1);
  assert.deepEqual(ctx.asked, [['c-1', 'm-1']]);
  const filled = ctx.events().filter((e) => e.filled);
  assert.deepEqual(filled.map((e) => e.text), ['Hi there.']);
  assert.match(fs.readFileSync(path.join(ctx.dir, 'transcript.md'), 'utf8'), /Hi there\.[\s\S]*Noted\. Let me write that down\./);
  assert.equal(ctx.info().transcript_head.lines, 1);
  assert.equal(ctx.rec.rendered, 1);
  // Never again: no second read and no second copy of the lines.
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  assert.equal(ctx.asked.length, 1);
  assert.equal(ctx.events().filter((e) => e.filled).length, 1);
});

test('nothing is read when the live transcript began at once, or the video is not indexed', async (t) => {
  const instant = fixture(t, { eventsList: [live(1, 4, 'Hello there.')] });
  assert.equal(await instant.rec.fillTranscriptHead(instant.id), 0);
  assert.equal(instant.asked.length, 0);
  assert.equal(instant.info().transcript_head.lines, 0);
  const unindexed = fixture(t, { eventsList: [live(13, 18, 'Late.')], label: { video_id: 'm-1', indexed: false, named: true } });
  assert.equal(await unindexed.rec.fillTranscriptHead(unindexed.id), null);
  assert.equal(unindexed.asked.length, 0);
  assert.equal(unindexed.info().transcript_head, undefined);
  const recording = fixture(t, { eventsList: [live(13, 18, 'Late.')] });
  recording.rec.m = { id: recording.id };
  assert.equal(await recording.rec.fillTranscriptHead(recording.id), null);
  assert.equal(recording.asked.length, 0);
});

test('a read that fails leaves the call as it was, to be tried at the next launch', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => { throw new Error('offline'); } });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  assert.equal(ctx.info().transcript_head, undefined);
  assert.equal(ctx.events().filter((e) => e.filled).length, 0);
});

// ------------------------------------------------------------ review findings

const flipIndexed = (ctx, indexed) => store.writeJson(path.join(ctx.dir, 'info.json'), { ...ctx.info(), label: { ...ctx.info().label, indexed } });

test('only a video whose label says indexed is true is read, and one that stops being indexed during the read is not', async (t) => {
  for (const label of [{ video_id: 'm-1', indexed: 'false' }, { video_id: 'm-1', indexed: 1 }, { video_id: 'm-1', indexed: false }, { video_id: 'm-1' }]) {
    const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], label });
    assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null, JSON.stringify(label));
    assert.equal(ctx.asked.length, 0);
  }
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async (guard) => { guard(); flipIndexed(ctx, false); guard(); return words(['Hi', 1, 1.3]); } });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  assert.equal(ctx.events().filter((e) => e.filled).length, 0);
  assert.equal(ctx.info().transcript_head, undefined);
  // The same call, the same index, but another video now: also left alone.
  const other = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async (guard) => { store.writeJson(path.join(other.dir, 'info.json'), { ...other.info(), label: { video_id: 'm-2', indexed: true } }); guard(); return words(['Hi', 1, 1.3]); } });
  assert.equal(await other.rec.fillTranscriptHead(other.id), null);
  assert.equal(other.events().filter((e) => e.filled).length, 0);
});

test('the read asks for the stored words only: no force, no index, no generate, and not once a guard says stop', async () => {
  const { VideoDB } = require('../lib/videodb');
  const calls = [];
  const video = { getTranscript: async (...args) => { calls.push(['getTranscript', args]); return { wordTimestamps: [{ word: 'Hi', start: 1, end: 2 }] }; }, generateTranscript: async () => calls.push('generate'), indexSpokenWords: async () => calls.push('index') };
  const vdb = Object.create(VideoDB.prototype);
  vdb.conn = { getCollection: async () => ({ getVideo: async () => video }) };
  assert.deepEqual(await vdb.videoWords('c', 'v', () => {}), [{ word: 'Hi', start: 1, end: 2 }]);
  assert.deepEqual(calls, [['getTranscript', []]]);
  calls.length = 0;
  let n = 0;
  await assert.rejects(vdb.videoWords('c', 'v', () => { if (++n === 3) throw new Error('stop'); }), /stop/);
  assert.deepEqual(calls, [], 'the last guard comes before the read');
});

test('two fills of one call at once read once and add the lines once', async (t) => {
  let reads = 0;
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => { reads += 1; await new Promise((r) => setTimeout(r, 20)); return words(['Hi', 1, 1.3], ['there.', 1.4, 2]); } });
  const [a, b] = [ctx.rec.fillTranscriptHead(ctx.id), ctx.rec.fillTranscriptHead(ctx.id)];
  assert.equal(a, b);
  await Promise.all([a, b]);
  assert.equal(reads, 1);
  assert.equal(ctx.events().filter((e) => e.filled).length, 1);
  assert.equal(ctx.rec.headFills.size, 0);
});

test('a failed transcript.md write is finished at the next try without adding the lines again', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => words(['Hi', 1, 1.3], ['there.', 1.4, 2]) });
  const save = Gate.replace;
  let refused = 0;
  Gate.replace = (c, file, ...rest) => {
    if (path.basename(file) !== 'transcript.md') return save(c, file, ...rest);
    refused += 1;
    throw new Error('disk');
  };
  try {
    assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  } finally {
    Gate.replace = save;
  }
  assert.ok(refused > 0, 'the write was reached');
  assert.equal(ctx.info().transcript_head, undefined, 'not marked done');
  assert.equal(ctx.events().filter((e) => e.filled).length, 1);
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), 1);
  assert.equal(ctx.events().filter((e) => e.filled).length, 1, 'the line is not added a second time');
  assert.match(fs.readFileSync(path.join(ctx.dir, 'transcript.md'), 'utf8'), /Hi there\./);
  assert.equal(ctx.info().transcript_head.lines, 1);
});

test('unreadable evidence leaves the transcript as it was, and a marker that cannot be written does not throw', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => words(['Hi', 1, 1.3]) });
  const md = path.join(ctx.dir, 'transcript.md');
  fs.writeFileSync(md, '# a valid transcript\n');
  fs.rmSync(path.join(ctx.dir, 'events.jsonl'));
  fs.mkdirSync(path.join(ctx.dir, 'events.jsonl')); // reading it fails with EISDIR, not ENOENT
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  assert.equal(fs.readFileSync(md, 'utf8'), '# a valid transcript\n');
  assert.equal(ctx.info().transcript_head, undefined);
  assert.equal(ctx.asked.length, 0);
  const instant = fixture(t, { eventsList: [live(1, 4, 'Hello there.')] });
  const writeJson = store.writeJson;
  store.writeJson = () => { throw new Error('disk'); };
  try {
    assert.equal(await instant.rec.fillTranscriptHead(instant.id), null);
  } finally {
    store.writeJson = writeJson;
  }
});

test('a call that becomes active during the read is not touched', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async (guard, rec) => { rec.m = { id: ctx.id }; return words(['Hi', 1, 1.3]); } });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  assert.equal(ctx.events().filter((e) => e.filled).length, 0);
  assert.equal(ctx.info().transcript_head, undefined);
  const again = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => { store.writeJson(path.join(again.dir, 'info.json'), { ...again.info(), status: 'recording' }); return words(['Hi', 1, 1.3]); } });
  assert.equal(await again.rec.fillTranscriptHead(again.id), null);
  assert.equal(again.events().filter((e) => e.filled).length, 0);
});

test('with both sides muted at once before the first live line the recording clock differs, so nothing is filled', () => {
  const muted = (src, on, sec) => ({ t: 'muted', src, muted: on, ts: START + sec * 1000 });
  const w = words(['Hi', 1, 1.3], ['there.', 12, 12.4]);
  const bothMuted = [muted('me', true, 1), muted('them', true, 1), muted('me', false, 11), muted('them', false, 11), live(13, 15, 'Something else.')];
  assert.equal(T.headGap(bothMuted, START), null);
  assert.deepEqual(T.headLines(w, bothMuted, START), []);
  // One side muted alone sends the other side's audio all the same.
  const oneMuted = [muted('me', true, 1), muted('me', false, 11), live(13, 15, 'Something else.')];
  assert.equal(T.headGap(oneMuted, START), 13);
  assert.equal(T.headLines(w, oneMuted, START).length > 0, true);
  // Both muted, but one was unmuted before the other: never at once.
  assert.equal(T.headGap([muted('me', true, 1), muted('me', false, 3), muted('them', true, 5), muted('them', false, 8), live(13, 15, 'x')], START), 13);
});

// ------------------------------------------------------------ the label carries indexed only on real evidence

function labelFixture(t, { label, during = () => {}, result = { named: true, indexed: false } }) {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], label });
  const asked = [];
  const filled = [];
  ctx.rec.fillTranscriptHead = (id) => { filled.push(id); return Promise.resolve(null); };
  ctx.rec.client = async () => ({ apiKey: 'k', labelVideo: async (collection, video, opts) => {
    asked.push({ video, index: opts.index });
    during(ctx);
    return { ...result, indexed: opts.index ? true : result.indexed };
  } });
  ctx.rec.scheduleLabelRetry = () => {};
  ctx.rec.labelRetries = new Map();
  ctx.rec.pendingRenames = new Map();
  ctx.rec.guardCredit = () => null;
  ctx.rec.clearLabelRetry = () => {};
  return { ...ctx, asked, filled };
}
const setLabel = (ctx, label) => store.writeJson(path.join(ctx.dir, 'info.json'), { ...ctx.info(), label });

test('naming a video carries indexed forward only from a real true that is still current, and never asks for an index it did not have', async (t) => {
  // A true label stays true, nothing is indexed again, and the fill runs.
  const kept = labelFixture(t, { label: { video_id: 'm-1', indexed: true, named: false } });
  await kept.rec.labelVideo(kept.id, 'm-1');
  assert.deepEqual(kept.asked, [{ video: 'm-1', index: false }]);
  assert.equal(kept.info().label.indexed, true);
  assert.deepEqual(kept.filled, [kept.id]);
  // The text "false" (or any other value) is not a true: not promoted, no new index, no fill.
  for (const indexed of ['false', 'true', 1, 'yes']) {
    const odd = labelFixture(t, { label: { video_id: 'm-1', indexed, named: false } });
    await odd.rec.labelVideo(odd.id, 'm-1');
    assert.deepEqual(odd.asked.map((a) => a.index), [false], String(indexed));
    assert.deepEqual(odd.info().label.indexed, indexed, 'kept as found, never turned into false');
    assert.deepEqual(odd.filled, [], String(indexed));
  }
  // A label revoked while the rename was running is not restored.
  const revoked = labelFixture(t, { label: { video_id: 'm-1', indexed: true, named: false }, during: (ctx) => setLabel(ctx, { video_id: 'm-1', indexed: false, named: false }) });
  await revoked.rec.labelVideo(revoked.id, 'm-1');
  assert.equal(revoked.info().label.indexed, false);
  assert.deepEqual(revoked.filled, []);
  // Nor one replaced by another video's.
  const replaced = labelFixture(t, { label: { video_id: 'm-1', indexed: true, named: false }, during: (ctx) => setLabel(ctx, { video_id: 'm-2', indexed: true, named: true }) });
  await replaced.rec.labelVideo(replaced.id, 'm-1');
  assert.equal(replaced.info().label.video_id, 'm-2', 'the newer label stays');
  assert.equal(replaced.info().label.indexed, true);
  assert.deepEqual(replaced.filled, []);
  // Naming the newer video again then asks for no index.
  replaced.asked.length = 0;
  setLabel(replaced, { video_id: 'm-2', indexed: true, named: false });
  await replaced.rec.labelVideo(replaced.id, 'm-2');
  assert.deepEqual(replaced.asked, [{ video: 'm-2', index: false }]);
  // A video the label says is not indexed (a real false) is indexed by naming, as before, and then filled.
  const fresh = labelFixture(t, { label: { video_id: 'm-1', indexed: false, named: false } });
  await fresh.rec.labelVideo(fresh.id, 'm-1');
  assert.deepEqual(fresh.asked.map((a) => a.index), [true]);
  assert.equal(fresh.info().label.indexed, true);
  assert.deepEqual(fresh.filled, [fresh.id]);
});

// ------------------------------------------------------------ the events file is added to only at a line's end

test('a file whose last line was cut short is not added to, and nothing is marked done', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => words(['Hi', 1, 1.3], ['there.', 1.4, 2]) });
  const file = path.join(ctx.dir, 'events.jsonl');
  fs.appendFileSync(file, '{"t":"transcript","text":"cut sh');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'not a byte added');
  assert.equal(ctx.info().transcript_head, undefined);
  assert.equal(fs.existsSync(path.join(ctx.dir, 'transcript.md')), false);
});

test('a call is marked done only when every filled line is read back from the file', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => words(['Hi', 1, 1.3], ['there.', 1.4, 2]) });
  ctx.rec.callWrites = new CallWrites({ dataDir: ctx.rec.d.dataDir, inline: true, timing: { waitMs: 100 } });
  const { openSync, writeFileSync } = fs;
  let log = null;
  let dropped = 0;
  const opened = t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
    const fd = openSync(file, flags, ...rest);
    log = path.basename(String(file)) === 'events.jsonl' && typeof flags === 'number' ? fd : null;
    return fd;
  });
  const written = t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (file !== log) return writeFileSync(file, ...rest);
    dropped += 1; // the write goes nowhere
  });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  opened.mock.restore();
  written.mock.restore();
  assert.ok(dropped > 0, 'a line was dropped');
  assert.equal(ctx.info().transcript_head, undefined, 'one line recorded, none saved: not marked');
  assert.equal(ctx.events().filter((e) => e.filled).length, 0);
  // The next try finds the lines missing and saves them.
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), 1);
  assert.equal(ctx.events().filter((e) => e.filled).length, 1);
  assert.equal(ctx.info().transcript_head.lines, 1);
});

test('a read error on the file\'s tail adds nothing, and the call is not marked', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Late.')], vdbWords: async () => words(['Hi', 1, 1.3], ['there.', 1.4, 2]) });
  const file = path.join(ctx.dir, 'events.jsonl');
  fs.appendFileSync(file, '{"t":"transcript","text":"cut sh'); // a torn tail, as in the other test
  const before = fs.readFileSync(file, 'utf8');
  const read = fs.readFileSync;
  let reads = 0;
  // The reads of events.jsonl: the check, the lines, then the tail. The tail's fails with EIO.
  fs.readFileSync = (target, ...rest) => {
    if (String(target).endsWith('events.jsonl') && (reads += 1) === 3) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return read(target, ...rest);
  };
  try {
    assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), null);
  } finally {
    fs.readFileSync = read;
  }
  assert.equal(reads >= 3, true, 'the tail read was reached');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'not a byte added');
  assert.equal(ctx.info().transcript_head, undefined);
});

// Across any sequence of renames, a video is never asked to be indexed more often than the parent's rule would have.
test('indexing requests per video never exceed the parent\'s, whatever the label says and however the index goes', async (t) => {
  const starts = [undefined, false, true, 'false', 'true', 1, 0, null, 'yes'];
  const sequences = [];
  for (let n = 1; n <= 4; n += 1) for (let bits = 0; bits < 2 ** n; bits += 1) sequences.push(Array.from({ length: n }, (_, i) => Boolean((bits >> i) & 1)));
  let compared = 0;
  for (const start of starts) {
    for (const outcomes of sequences) {
      // The parent's rule: indexed counts for any truthy value, a request is made when it is not, and success is kept.
      let was = start;
      let parent = 0;
      for (const ok of outcomes) {
        const already = Boolean(was);
        if (!already) parent += 1;
        was = Boolean((!already && ok) || already);
      }
      const label = start === undefined ? undefined : { video_id: 'm-1', indexed: start, named: false };
      const ctx = labelFixture(t, { label, result: { named: false, indexed: false } });
      let step = 0;
      ctx.rec.client = async () => ({ apiKey: 'k', labelVideo: async (collection, video, opts) => { ctx.asked.push({ video, index: opts.index }); return { named: false, indexed: opts.index && outcomes[step] }; } });
      if (label === undefined) store.writeJson(path.join(ctx.dir, 'info.json'), { ...ctx.info(), label: undefined });
      for (step = 0; step < outcomes.length; step += 1) {
        // The label as an earlier run left it is what the next rename reads; the rename's reply is seen once per run.
        await ctx.rec.labelVideo(ctx.id, 'm-1');
      }
      const requests = ctx.asked.filter((a) => a.index).length;
      assert.ok(requests <= parent, `start ${JSON.stringify(start)} outcomes ${outcomes}: ${requests} requests, parent ${parent}`);
      compared += 1;
    }
  }
  assert.equal(compared, starts.length * 30);
});

// A queued retry, an in-flight rename and a newer label of another video, in every order: no index is asked for.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const newerLabel = () => ({ video_id: 'm-2', indexed: true, named: false, at: new Date(Date.now() + 50).toISOString() });
const transient = () => Object.assign(new Error('busy'), { response: { status: 503 } });

function retryFixture(t, script) {
  const ctx = labelFixture(t, { label: { video_id: 'm-1', indexed: true, named: false } });
  delete ctx.rec.scheduleLabelRetry; // the real one, with a short delay
  delete ctx.rec.clearLabelRetry;
  Object.assign(ctx.rec, { labelRetries: new Map(), t: { labelRetryMs: [25, 25] } });
  let run = 0;
  ctx.rec.client = async () => ({ apiKey: 'k', labelVideo: async (collection, video, opts) => {
    ctx.asked.push({ video, index: opts.index });
    return script(ctx, run += 1, video);
  } });
  return ctx;
}
const indexRequests = (ctx) => ctx.asked.filter((a) => a.index).length;

test('a rename retry never asks for an index or replaces a newer label of another video', async (t) => {
  // A. The rename in flight fails after the newer label was written: its retry is dropped.
  const a = retryFixture(t, (ctx) => { setLabel(ctx, newerLabel()); throw transient(); });
  await a.rec.labelVideo(a.id, 'm-1');
  await wait(90);
  assert.equal(indexRequests(a), 0);
  assert.equal(a.info().label.video_id, 'm-2');
  assert.equal(a.rec.labelRetries.size, 0);
  // B. A retry is queued first, then the newer label arrives, then the timer fires.
  const b = retryFixture(t, () => { throw transient(); });
  await b.rec.labelVideo(b.id, 'm-1');
  assert.equal(b.rec.labelRetries.size, 1, 'a retry is queued');
  setLabel(b, newerLabel());
  await wait(90);
  assert.equal(indexRequests(b), 0);
  assert.equal(b.asked.length, 1, 'the retry was never sent');
  assert.equal(b.info().label.video_id, 'm-2');
  assert.equal(b.info().label.indexed, true);
  // C. A retry is queued, a second rename is in flight when the newer label arrives: the retry goes with it.
  const c = retryFixture(t, (ctx, run) => { if (run === 1) throw transient(); setLabel(ctx, newerLabel()); return { named: false, indexed: false }; });
  await c.rec.labelVideo(c.id, 'm-1');
  assert.equal(c.rec.labelRetries.size, 1);
  await c.rec.labelVideo(c.id, 'm-1');
  assert.equal(c.rec.labelRetries.size, 0, 'the superseded retry is cleared');
  await wait(90);
  assert.equal(indexRequests(c), 0);
  assert.deepEqual(c.asked.map((x) => x.video), ['m-1', 'm-1']);
  assert.equal(c.info().label.video_id, 'm-2');
  // E. Two renames of m-1 overlap; m-2 replaces it in the same millisecond the second began (a tie, or any clock); the first
  // succeeds and keeps m-2, the second fails. Identity decides, not time: the retry is dropped and m-2 stays.
  for (const at of [new Date(0).toISOString(), new Date(Date.now() + 3600_000).toISOString(), undefined]) {
    const e = retryFixture(t, (ctx, run) => {
      if (run === 1) { setLabel(ctx, { ...newerLabel(), at }); return { named: false, indexed: false }; }
      throw transient();
    });
    const first = e.rec.labelVideo(e.id, 'm-1');
    const second = e.rec.labelVideo(e.id, 'm-1');
    await Promise.all([first, second]);
    await wait(90);
    assert.equal(indexRequests(e), 0, `at ${at}`);
    assert.equal(e.asked.length, 2, `the retry was never sent (at ${at})`);
    assert.equal(e.info().label.video_id, 'm-2');
    assert.equal(e.rec.labelRetries.size, 0);
  }
  // F. The call's recording now names another video: a retry of the old one is dropped too.
  const f = retryFixture(t, () => { throw transient(); });
  await f.rec.labelVideo(f.id, 'm-1');
  store.writeJson(path.join(f.dir, 'info.json'), { ...f.info(), label: { video_id: 'm-1', indexed: true, named: false }, export: { status: 'ready', video_id: 'm-3' } });
  await wait(90);
  assert.equal(f.asked.length, 1);
  // D. Without a newer label the retry still goes out, with no index for an indexed video.
  const d = retryFixture(t, (ctx, run) => { if (run === 1) throw transient(); return { named: true, indexed: false }; });
  await d.rec.labelVideo(d.id, 'm-1');
  await wait(90);
  assert.deepEqual(d.asked, [{ video: 'm-1', index: false }, { video: 'm-1', index: false }]);
  assert.equal(d.info().label.named, true);
});

// ------------------------------------------------------------ the real shape of VideoDB's words

// recorder/test/fixtures/video-word-timestamps.json is what VideoDB's getTranscript() returned for the words of a
// recorded synthetic call, through the Node SDK Call.md bundles: { text, wordTimestamps }, 42 of the call's 168 items.
// Each item is { end, speaker, start, text } (speaker "A" on spoken words), or { end, start, text } with no speaker on
// the "-" tokens (the first item among them, 0 to 0.24 s). There is no `word` key. The call's words were replaced with
// word1, word2...; keys, key order, types, "-" tokens, speaker labels and timings are as returned. (The fakes above use
// { word } because that is how a words array reaches headLines; this file is what arrives from VideoDB.)
const REAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'video-word-timestamps.json'), 'utf8'));
const SPOKEN = REAL.wordTimestamps.filter((w) => /[\p{L}\p{N}]/u.test(w.text));
const realVdb = (items = REAL.wordTimestamps) => {
  const { VideoDB } = require('../lib/videodb');
  const vdb = Object.create(VideoDB.prototype);
  vdb.conn = { getCollection: async () => ({ getVideo: async () => ({ getTranscript: async () => ({ text: REAL.text, wordTimestamps: items }) }) }) };
  return vdb;
};

test('the fixture has the real shape: text and an optional speaker, no word, "-" tokens without a speaker', () => {
  assert.deepEqual(Object.keys(REAL), ['text', 'wordTimestamps']);
  assert.equal(REAL.wordTimestamps.length, 42);
  const keySets = new Set(REAL.wordTimestamps.map((w) => Object.keys(w).join()));
  assert.deepEqual([...keySets].sort(), ['end,speaker,start,text', 'end,start,text']);
  assert.equal(REAL.wordTimestamps.some((w) => 'word' in w), false);
  assert.deepEqual(REAL.wordTimestamps[0], { end: 0.24, start: 0, text: '-' });
  const dashes = REAL.wordTimestamps.filter((w) => w.text === '-');
  assert.equal(dashes.length, 15);
  assert.ok(dashes.every((w) => !('speaker' in w)));
  assert.ok(SPOKEN.every((w) => w.speaker === 'A' && /^word\d+$/.test(w.text)));
});

test('VideoDB\'s real words become words: the text is read, "-" tokens are left out, the speaker goes along', async () => {
  const words = await realVdb().videoWords('c', 'v', () => {});
  assert.equal(words.length, SPOKEN.length);
  assert.deepEqual(words.map((w) => w.word), SPOKEN.map((w) => w.text));
  assert.ok(words.every((w) => w.speaker === 'A' && Number.isFinite(w.start) && Number.isFinite(w.end) && w.word !== '-'));
  assert.deepEqual(words[0], { word: 'word1', start: 0.24, end: 0.52, speaker: 'A' });
  // The older shape ({ word }) still reads, and an item with neither is left out.
  const old = realVdb([{ word: 'Hi', start: 1, end: 2 }, { start: 3, end: 4 }, { text: '-', start: 5, end: 6 }]);
  assert.deepEqual(await old.videoWords('c', 'v', () => {}), [{ word: 'Hi', start: 1, end: 2 }]);
});

test('a call whose words arrive in the real shape gets its first seconds filled in', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Something later.')], vdbWords: async (guard) => realVdb().videoWords('c-1', 'm-1', guard) });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), 1);
  const filled = ctx.events().filter((e) => e.filled);
  assert.equal(filled.length, 1);
  assert.equal(filled[0].text, SPOKEN.map((w) => w.text).join(' '), 'every spoken word in order, no "-"');
  assert.deepEqual([filled[0].t, filled[0].src], ['unnamed', undefined], 'one short live line does not say whose voice it is');
  assert.equal(filled[0].start, START + 240);
  assert.equal(filled[0].end, START + 8400);
  assert.match(fs.readFileSync(path.join(ctx.dir, 'transcript.md'), 'utf8'), /word1 word2[\s\S]*word27[\s\S]*Something later\./);
  assert.equal(ctx.info().transcript_head.lines, 1);
});

test('the real words stop where the live transcript begins, and a voice change or a silence starts a new line', async () => {
  const words = await realVdb().videoWords('c', 'v', () => {});
  // The live transcript began 5 s in: only the words before it.
  const early = T.headLines(words, [live(5, 9, 'Something later.')], START);
  assert.equal(early.length, 1);
  assert.deepEqual(early[0].text.split(' '), SPOKEN.filter((w) => w.start < 4.5).map((w) => w.text));
  // The same words with another voice from the 15th word on, and a 3 s silence before the 21st.
  const changed = SPOKEN.map((w, i) => ({ ...w, speaker: i >= 14 ? 'B' : 'A', start: w.start + (i >= 20 ? 3 : 0), end: w.end + (i >= 20 ? 3 : 0) }));
  const parts = T.headLines(await realVdb(changed).videoWords('c', 'v', () => {}), [live(20, 24, 'Something later.')], START);
  assert.deepEqual(parts.map((l) => l.text.split(' ').length), [14, 13], 'voice A, then voice B: nobody knows who, and a pause in the middle of a sentence is no new line');
  assert.ok(parts.every((l) => l.t === 'unnamed' && !/-/.test(l.text)));
  const theirs = T.headLines(await realVdb(changed).videoWords('c', 'v', () => {}), [meMuted, live(20, 24, 'Something later.')], START);
  assert.deepEqual(theirs.map((l) => l.text.split(' ').length), [14, 6, 7], 'voice A, voice B, then B again after the silence');
  assert.ok(theirs.every((l) => l.src === 'them'));
});

test('a rename finishing after the initial index preserves the completed index', async t => {
  const ctx = labelFixture(t, { label: { video_id: 'm-1', indexed: false, named: false } });
  const initial = Promise.withResolvers(), rename = Promise.withResolvers();
  const requests = [];
  ctx.rec.client = async () => ({
    labelVideo: async (_, video, { index }) => {
      requests.push(index);
      if (requests.length === 1) return initial.promise;
      if (requests.length === 2) return rename.promise;
      return { named: true, indexed: false };
    },
  });
  const indexing = ctx.rec.labelVideo(ctx.id, 'm-1');
  await Promise.resolve();
  store.writeJson(path.join(ctx.dir, 'info.json'), { ...ctx.info(), title: 'Updated' });
  const renaming = ctx.rec.labelVideo(ctx.id, 'm-1', { renameOnly: true });
  await Promise.resolve();
  assert.deepEqual(requests, [true, false]);
  initial.resolve({ named: true, indexed: true });
  await indexing;
  assert.equal(ctx.info().label.indexed, true);
  rename.resolve({ named: true, indexed: false });
  await renaming;
  assert.equal(ctx.info().label.indexed, true);
  assert.match(ctx.info().label.name, /^Updated/);
  assert.equal(requests.filter(Boolean).length, 1);
});

// ---------------------------------------------------------------- a recording that begins later than the call

const at = (sec, event) => ({ ts: START + sec * 1000, ...event });
const ended = (sec, reason = 'user') => at(sec, { t: 'ended', reason, duration_sec: sec });
const opening = live(6, 9, 'Welcome, everybody.');
const crash = [at(600, { t: 'notice', level: 'error', message: CAPTURE_DOWN_NOTICE }), at(602, { t: 'notice', level: 'info', message: CAPTURE_UP_NOTICE })];
/** Its recording ends as the call does; length: what its file holds of the call. */
const saved = (sec, length, more = {}) => ({ duration_sec: sec, ended_at: new Date(START + (sec || 60) * 1000).toISOString(), export: { status: 'ready', source: 'file', video_id: 'm-1', length_sec: length }, ...more });

/** Fills in a call twice, as at the end of the call and at a later launch: what was asked and what the files say. */
async function fill(t, eventsList, extra, heard = [['side', 0.2, 0.5], ['remark', 0.6, 1]]) {
  const ctx = fixture(t, { eventsList, extra, vdbWords: async () => words(...heard) });
  const first = await ctx.rec.fillTranscriptHead(ctx.id);
  await ctx.rec.fillTranscriptHead(ctx.id);
  const file = path.join(ctx.dir, 'transcript.md');
  return { first, asked: ctx.asked.length, filled: ctx.events().filter((e) => e.filled).map((e) => [e.src, e.text]), page: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', head: ctx.info().transcript_head };
}
const nothing = (r, why) => {
  assert.deepEqual([r.first, r.asked, r.filled, r.head?.lines], [0, 0, [], 0], why);
  assert.doesNotMatch(r.page, /remark/);
};

test('words said while muted as the capture restarted after a crash never become the first words of the call', async (t) => {
  const muted = at(300, { t: 'muted', src: 'me', muted: true });
  nothing(await fill(t, [opening, muted, ...crash, live(700, 704, 'Next topic.'), ended(3600)], saved(3600, 2998)));
});

test('a crash without a mute: words from the middle of the call are not put at its start', async (t) => {
  nothing(await fill(t, [opening, ...crash, live(700, 704, 'Next topic.'), ended(3600)], saved(3600, 2998)));
  // The restart that never came up can have left a file too, and a length nobody knew is saved as the call's own.
  nothing(await fill(t, [opening, crash[0], ended(601)], saved(601, 601)));
});

test('the switch to sound only during a call: its recording begins at the switch', async (t) => {
  const mark = at(8, { t: 'unrecorded', from: START, to: START + 8000, reason: 'screen' });
  // The part it does not have is left out of the call's length, so the lengths match.
  nothing(await fill(t, [live(12, 15, 'Welcome, everybody.'), mark, ended(60)], saved(52, 52)));
  // Also when the first live line came before the stretch that is missing.
  nothing(await fill(t, [opening, at(30, { t: 'unrecorded', from: START + 20000, to: START + 30000, reason: 'screen' }), ended(60)], saved(50, 50)));
});

test('a recording shorter than its call with no word on why may begin late: nothing is filled in', async (t) => {
  nothing(await fill(t, [opening, ended(41)], saved(41, 29.206)));
  nothing(await fill(t, [opening, ended(60)], saved(60, 57.9)));
});

test('a recording file without its length, or a call without one, may begin late: nothing is filled in', async (t) => {
  nothing(await fill(t, [opening, ended(60)], saved(60, null)), 'no length of the file');
  nothing(await fill(t, [opening, ended(60)], saved(undefined, 60)), 'no length of the call');
});

test('VideoDB may not say how long its own export of a call is: the call keeps its first words', async (t) => {
  const heard = [['Hi', 1, 1.3], ['there.', 1.4, 2]];
  const own = { status: 'ready', video_id: 'm-1', length_sec: null };
  assert.equal((await fill(t, [opening, ended(60)], saved(60, null, { export: own }), heard)).first, 1);
  nothing(await fill(t, [opening, ...crash, ended(3600)], saved(3600, null, { export: own })), 'a restart still counts');
});

test('Call.md was cut off during the call: whether the capture restarted is not known, so nothing is filled in', async (t) => {
  nothing(await fill(t, [opening, ended(60, 'interrupted')], saved(60, 60)));
});

test('an ordinary call keeps its first words, with the lengths real files have, a pause, and a mute later on', async (t) => {
  const heard = [['Hi', 1, 1.3], ['there.', 1.4, 2]];
  const later = [at(20, { t: 'paused' }), at(26, { t: 'resumed' }), at(30, { t: 'muted', src: 'me', muted: true })];
  for (const [call, file] of [[10, 10.198], [48, 48.022], [92, 98.048], [60, 58.1], [60, 60]]) {
    const r = await fill(t, [opening, ...later, ended(call)], saved(call, file), heard);
    assert.deepEqual([r.first, r.asked, r.filled], [1, 1, [[undefined, 'Hi there.']]], `${file} s of a call of ${call} s`);
    assert.match(r.page, /Hi there\./);
  }
});

test('a mixed recording is placed on the clock of the call, so a crash later on does not take its first words', async (t) => {
  const mixed = { ...saved(3600, 3600), export: { status: 'ready', source: 'mix', video_id: 'm-1', length_sec: 3590 } };
  assert.equal((await fill(t, [opening, ...crash, ended(3600)], mixed, [['Hi', 1, 1.3], ['there.', 1.4, 2]])).first, 1);
});
