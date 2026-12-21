'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const T = require('../lib/transcript');
const store = require('../lib/store');
const { Recorder } = require('../lib/recorder');
const { useMeetingsDir } = require('./helpers');

const START = Date.parse('2026-12-20T19:00:00Z');
const live = (startSec, endSec, text, src = 'them') => ({ t: 'transcript', ts: START + endSec * 1000, src, text, start: START + startSec * 1000, end: START + endSec * 1000 });
const words = (...rows) => rows.map(([word, start, end]) => ({ word, start, end }));
const text = (lines) => lines.map((l) => l.text);

test('the words before the first live line become filled lines, in order, as epoch times', () => {
  const events = [live(13, 18, 'Noted. Let me write that down.')];
  const lines = T.headLines(words(['Hi', 1, 1.3], ['Daniel,', 1.4, 1.9], ['thanks', 2, 2.3], ['for', 2.3, 2.5], ['joining.', 2.5, 3], ['Sure,', 8, 8.4], ['before', 8.5, 8.9], ['we', 9, 9.1], ['start.', 9.2, 9.8]), events, START);
  assert.deepEqual(text(lines), ['Hi Daniel, thanks for joining.', 'Sure, before we start.']);
  assert.deepEqual(lines.map((l) => [l.t, l.src, l.filled]), [['transcript', 'them', true], ['transcript', 'them', true]]);
  assert.equal(lines[0].start, START + 1000);
  assert.equal(lines[0].end, START + 3000);
  assert.ok(lines[0].start < lines[1].start);
  // Merged into the log they sort before the live line, and the live line is untouched.
  const segments = T.segmentsFrom([...events, ...lines], START);
  assert.deepEqual(segments.map((s) => s.text), ['Hi Daniel, thanks for joining.', 'Sure, before we start.', 'Noted. Let me write that down.']);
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

test('a long silence or a long run of words starts a new filled line', () => {
  const run = Array.from({ length: 35 }, (_, i) => [`w${i}`, 1 + i * 0.2, 1.15 + i * 0.2]);
  const lines = T.headLines(words(['One', 1, 1.2], ['two', 1.3, 1.5], ['three', 4, 4.3], ...run.map(([w, s, e]) => [w, s + 10, e + 10])), [live(30, 33, 'x y')], START);
  assert.equal(lines[0].text, 'One two');
  assert.equal(lines[1].text.startsWith('three'), true);
  assert.ok(lines.length >= 3);
  assert.ok(lines.every((l) => l.text.split(' ').length <= 30));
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
  Object.assign(rec, { d: { dataDir: root, getSettings: () => ({}) }, closed: false, quitting: false, m: null, balanceAccount: 0, pages: { owner: () => 'owner-1' }, log() {}, renderReview: () => { rec.rendered = (rec.rendered || 0) + 1; return null; },
    client: async () => ({ apiKey: 'k', videoWords: async (...args) => { asked.push(args.slice(0, 2)); return vdbWords(); } }) });
  return { rec, id, dir, asked, info: () => store.readJson(path.join(dir, 'info.json')), events: () => store.readJsonLines(path.join(dir, 'events.jsonl')) };
}

test('an indexed call gets its first words from the index, once, and transcript.md follows', async (t) => {
  const ctx = fixture(t, { eventsList: [live(13, 18, 'Noted. Let me write that down.')], vdbWords: async () => words(['Hi', 1, 1.3], ['Daniel.', 1.4, 2]) });
  assert.equal(await ctx.rec.fillTranscriptHead(ctx.id), 1);
  assert.deepEqual(ctx.asked, [['c-1', 'm-1']]);
  const filled = ctx.events().filter((e) => e.filled);
  assert.deepEqual(filled.map((e) => e.text), ['Hi Daniel.']);
  assert.match(fs.readFileSync(path.join(ctx.dir, 'transcript.md'), 'utf8'), /Hi Daniel\.[\s\S]*Noted\. Let me write that down\./);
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
