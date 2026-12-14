'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const md = require('../lib/export-md');
const { computeMetrics, mutedSpansFrom } = require('../lib/coach');
const R = require('../lib/review');

const B = Date.parse('2026-10-30T10:30:00Z');
const W = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
const meta = { title: 'Sync', startedAt: B, durationSec: 600 };

/** A balanced ten-minute call: you speak 30 s at exactly 150 wpm, then they speak 30 s, ten times. */
function balanced() {
  const segs = [];
  for (let i = 0; i < 10; i += 1) {
    segs.push({ src: 'me', text: W(75), start: i * 60, end: i * 60 + 30 });
    segs.push({ src: 'them', text: W(60), start: i * 60 + 30, end: i * 60 + 60 });
  }
  return segs;
}

test('metrics.md, the review page and the CLI numbers agree on pace and talk share', () => {
  const segs = balanced();
  const metrics = computeMetrics(segs, 600);
  const out = md.renderMetricsMarkdown(meta, metrics);
  assert.match(out, /- \*\*Words per minute:\*\* 150\n- The words you spoke per minute of your own speaking time\./);
  assert.match(out, /- \*\*You:\*\* 50%/);
  const events = segs.map((s) => ({ t: 'transcript', ts: B + s.end * 1000, src: s.src, text: s.text, start: B + s.start * 1000, end: B + s.end * 1000 }));
  const review = R.buildReview({ info: { title: 'Sync', started_at: new Date(B).toISOString(), ended_at: new Date(B + 600000).toISOString(), duration_sec: 600 }, events, summary: '', coach: null }, { now: B + 600000 });
  assert.equal(review.pace, metrics.pace);
  assert.equal(review.metrics.talkRatio.me, metrics.talkRatio.me);
});

test('metrics.md says when there is too little to measure, and leaves muted time out of talk share', () => {
  const short = md.renderMetricsMarkdown(meta, computeMetrics([{ src: 'me', text: W(30), start: 0, end: 10 }, { src: 'them', text: W(5), start: 10, end: 12 }], 60));
  assert.match(short, /- \*\*Words per minute:\*\* not enough of your speech to measure/);
  assert.match(md.renderMetricsMarkdown(meta, computeMetrics([], 60)), /\*No speech was transcribed\.\*/);
  // The other side muted for four of the ten minutes, while you kept talking.
  const segs = balanced();
  const events = [{ t: 'muted', ts: B + 300000, src: 'them', muted: true }, { t: 'muted', ts: B + 540000, src: 'them', muted: false }];
  const metrics = computeMetrics(segs, 600, { mutedSpans: mutedSpansFrom(events, B, B + 600000) });
  const out = md.renderMetricsMarkdown(meta, metrics);
  assert.match(out, /- The other side was muted for 4m, so talk share leaves that time out\./);
  // Muted the whole time while only you spoke: no talk share at all.
  const whole = computeMetrics([{ src: 'me', text: W(80), start: 5, end: 60 }], 60, { mutedSpans: [{ from: 0, to: 60, kind: 'muted', src: 'them' }] });
  assert.match(md.renderMetricsMarkdown(meta, whole), /Not measured, because one side was muted while the other spoke\./);
});

test('titles and names in the markdown files never start HTML, and index.md stays stable', () => {
  const summary = md.renderSummaryMarkdown({ title: 'Sync <img src=x>', startedAt: B, durationSec: 60, attendees: ['<b>Priya</b>', { name: 'Sam Lee', email: 'sam@example.com' }] });
  assert.match(summary, /^# Sync \\<img src=x>/);
  assert.match(summary, /\*\*Attendees:\*\* \\<b>Priya\\<\/b>, Sam Lee/);
  let idx = md.updateIndex('', { date: '2026-10-30', name: 'Call <script>', path: 'meetings/2026/10/30/1030-call', duration: '5m' });
  idx = md.updateIndex(idx, { date: '2026-10-31', name: 'Next', path: 'meetings/2026/10/31/0900-next', duration: '9m' });
  idx = md.updateIndex(idx, { date: '2026-10-31', name: 'Again', path: 'meetings/2026/10/31/1000-again', duration: '1m' });
  assert.equal((idx.match(/Call \\<script>/g) || []).length, 1, 'escaped once, however often the index is rewritten');
  assert.deepEqual(md.parseIndex(idx).map((e) => e.name), ['Again', 'Next', 'Call <script>']);
});
