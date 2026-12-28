'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const P = require('../lib/paths');
const T = require('../lib/transcript');
const S = require('../lib/schedule');
const md = require('../lib/export-md');
const credits = require('../lib/credits');
const { encodePng, markPng, crc32 } = require('../lib/icons');
const { toLanguageCode } = require('../lib/languages');
const { friendlyStartError, platformSupport } = require('../lib/capture');
const { mergeDeep, loadSettings, patchSettings, DEFAULT_SETTINGS } = require('../lib/settings');
const { playerUrlFor, streamKind } = require('../lib/videodb');
const { useMeetingsDir } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-'));

// ---------------------------------------------------------------- paths

test('slugify keeps meeting names short and safe', () => {
  assert.equal(P.slugify('Weekly Design Review!'), 'weekly-design-review');
  assert.equal(P.slugify('  ../../etc/passwd '), 'etc-passwd');
  assert.equal(P.slugify(''), 'meeting');
  assert.equal(P.slugify('Café: Q3 / pricing'), 'cafe-q3-pricing');
  assert.ok(P.slugify('x'.repeat(200)).length <= 60);
});

test('meeting ids map to one folder per meeting in the meetings folder, and reject traversal', () => {
  const root = useMeetingsDir(tmp());
  const d = new Date(2026, 9, 30, 10, 30);
  const id = P.newMeetingId('Design review', d);
  assert.equal(id, '2026-10-30-1030-design-review');
  assert.equal(P.newMeetingId('Design review', d, (c) => c === id), `${id}-2`);
  assert.equal(P.meetingDir('/data', id), path.join(root, '2026-10-30-1030-design-review'));
  assert.equal(P.meetingRelPath(id), '2026-10-30-1030-design-review', 'index.md sits in the meetings folder');
  assert.equal(P.isMeetingId('2026-10-30-1030-x/../../y'), false);
  assert.throws(() => P.meetingDir('/data', 'not-an-id'));
  assert.throws(() => P.meetingDir('/data', '../2026-10-30-1030-x'));
});

test('listMeetingIds returns newest first', () => {
  const dir = tmp();
  useMeetingsDir(path.join(dir, 'Call.md'));
  for (const id of ['2026-10-29-0900-a', '2026-10-30-1030-b', '2026-10-30-0800-c']) fs.mkdirSync(P.meetingDir(dir, id), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Call.md', '.moving-1-2026-10-31-0900-x')); // a hidden folder is not a meeting
  assert.deepEqual(P.listMeetingIds(dir), ['2026-10-30-1030-b', '2026-10-30-0800-c', '2026-10-29-0900-a']);
});

test('tests get a stable throwaway meetings folder even with a reduced environment', () => {
  assert.equal(P.meetingsRoot({ CALL_MD_MEETINGS_DIR: '  ' }), P.meetingsRoot({}), 'blank means unset');
  const forgot = P.meetingsRoot({ NODE_TEST_CONTEXT: 'child' });
  assert.notEqual(forgot, path.join(os.homedir(), 'Call.md'), 'a test that forgot to choose a folder gets a throwaway one');
  assert.ok(forgot.startsWith(os.tmpdir()));
  assert.equal(P.meetingsRoot({ NODE_TEST_CONTEXT: 'child' }), forgot, 'the same one for the whole run');
  // This file loaded the test helpers, so its meetings folder is a throwaway one too.
  assert.ok(P.meetingsRoot().startsWith(os.tmpdir()));
  const data = tmp();
  const L = P.layout(data);
  assert.equal(L.index, path.join(P.meetingsRoot(), 'index.md'));
  assert.equal(L.settings, path.join(data, 'settings.json'), 'settings stay in the data folder');
});

test('resolveDataDir prefers the flag, then CLAUDE_PLUGIN_DATA', () => {
  const flag = fs.realpathSync(tmp());
  const plugin = fs.realpathSync(tmp());
  const env = { CLAUDE_PLUGIN_DATA: plugin, CALL_MD_DATA: tmp() };
  assert.equal(P.resolveDataDir([`--data-dir=${flag}`], env), flag);
  assert.equal(P.resolveDataDir([], env), plugin);
});

// ----------------------------------------------------------- transcript

test('only final, non-empty transcript messages become lines', () => {
  const base = { channel: 'transcript', rtstream_id: 'rts-1' };
  assert.equal(T.transcriptEventFromMessage({ ...base, data: { text: 'hi', is_final: false } }, 'me'), null);
  assert.equal(T.transcriptEventFromMessage({ ...base, data: { text: '   ', is_final: true } }, 'me'), null);
  const line = T.transcriptEventFromMessage({ ...base, data: { text: ' Hello   there ', is_final: true, start: 1710000001234, end: 1710000002345 } }, 'them', 1710000003000);
  assert.deepEqual(line, { t: 'transcript', ts: 1710000003000, src: 'them', text: 'Hello there', start: 1710000001234, end: 1710000002345 });
  const seconds = T.transcriptEventFromMessage({ ...base, data: { text: 'x', is_final: true, start: 1710000001, end: 1710000002 } }, 'me', 1);
  assert.equal(seconds.start, 1710000001000);
});

test('segments are relative to the start and in spoken order', () => {
  const t0 = 1_800_000_000_000;
  const events = [
    { t: 'started', started_at: new Date(t0).toISOString(), ts: t0 },
    { t: 'transcript', src: 'them', text: 'second', start: t0 + 5000, end: t0 + 6000, ts: t0 + 7000 },
    { t: 'transcript', src: 'me', text: 'first', start: t0 + 1000, end: t0 + 2000, ts: t0 + 8000 },
  ];
  const segs = T.segmentsFrom(events, t0);
  assert.deepEqual(segs.map((s) => [s.src, s.text, s.start, s.end]), [['me', 'first', 1, 2], ['them', 'second', 5, 6]]);
  assert.deepEqual(T.renderPlainLines(segs), ['[00:01] You: first', '[00:05] Them: second']);
});

test('transcript.md uses the Call.md format', () => {
  const out = T.renderTranscriptMarkdown({ title: 'Sync', startedAt: new Date(2026, 9, 30, 10, 0).getTime(), durationSec: 125 }, [{ src: 'me', text: 'Hi', start: 3, end: 4 }], new Date('2026-10-30T05:00:00Z'));
  assert.match(out, /^# Transcript: Sync\n\n\*\*Date:\*\* 2026-10-30\n\*\*Duration:\*\* 2m 5s\n\n---\n\n\*\*\[00:03\] You:\*\* Hi\n/);
  assert.match(out, /\*Exported on 2026-10-30T05:00:00.000Z\*/);
});

test('clock helpers parse and format times', () => {
  assert.equal(T.parseClock('12:30'), 750);
  assert.equal(T.parseClock('1:02:05'), 3725);
  assert.equal(T.parseClock('90s'), 90);
  assert.equal(T.parseClock('1m30s'), 90);
  assert.equal(T.parseClock('5m'), 300);
  assert.ok(Number.isNaN(T.parseClock('soon')));
  assert.equal(T.formatClock(3725), '1:02:05');
  assert.equal(T.formatDuration(2530), '42m 10s');
  assert.equal(T.formatDuration(3600), '1h');
});

test('recording offsets leave out paused time', () => {
  const t0 = 1_000_000;
  const events = [
    { t: 'started', ts: t0 },
    { t: 'paused', ts: t0 + 60_000 },
    { t: 'resumed', ts: t0 + 90_000 },
  ];
  assert.equal(T.recordingOffset(events, t0, 30), 30);
  assert.equal(T.recordingOffset(events, t0, 120), 90);
});

// ------------------------------------------------------------- schedule

test('upcoming events are normalised and filtered', () => {
  const now = Date.parse('2026-10-30T04:00:00Z');
  const list = S.normalizeUpcoming(
    {
      events: [
        { id: 'a', title: 'Design review', start: '2026-10-30T05:00:00Z', end: '2026-10-30T05:30:00Z', link: 'https://meet.google.com/x', attendees: [{ name: 'Priya' }, 'Sam'] },
        { id: 'b', title: 'All day', start: '2026-10-30T00:00:00Z', end: '2026-10-31T00:00:00Z' },
        { id: 'c', title: 'Bad', start: 'nope', end: '2026-10-30T05:30:00Z' },
        { id: 'd', title: 'Danger', start: '2026-10-30T06:00:00Z', end: '2026-10-30T06:30:00Z', link: 'javascript:alert(1)' },
        { id: 'a', title: 'Duplicate', start: '2026-10-30T05:00:00Z', end: '2026-10-30T05:30:00Z' },
      ],
    },
    now
  );
  assert.deepEqual(list.map((e) => e.id), ['a', 'd']);
  assert.deepEqual(list[0].attendees, ['Priya', 'Sam']);
  assert.equal(list[1].link, undefined);
});

test('reminders fire two minutes before, or for a meeting that just began', () => {
  const start = Date.parse('2026-10-30T05:00:00Z');
  const events = [{ id: 'a', title: 'A', start: new Date(start).toISOString(), end: new Date(start + 1800e3).toISOString() }];
  assert.equal(S.dueReminders(events, start - 3 * 60e3).length, 0);
  assert.equal(S.dueReminders(events, start - 90e3).length, 1);
  assert.equal(S.dueReminders(events, start + 4 * 60e3).length, 1);
  assert.equal(S.dueReminders(events, start + 6 * 60e3).length, 0);
  assert.equal(S.dueReminders(events, start - 60e3, { handled: new Set(['a']) }).length, 0);
});

test('matchEvent finds the meeting underway or about to start', () => {
  const now = Date.parse('2026-10-30T05:02:00Z');
  const events = [
    { id: 'late', start: '2026-10-30T07:00:00Z', end: '2026-10-30T08:00:00Z' },
    { id: 'now', start: '2026-10-30T05:00:00Z', end: '2026-10-30T05:30:00Z' },
  ];
  assert.equal(S.matchEvent(events, now).id, 'now');
  assert.equal(S.matchEvent(events, Date.parse('2026-10-30T09:00:00Z')), null);
});

test('the recording clock leaves paused time out', () => {
  const c = new S.RecordingClock();
  c.start(0);
  c.pause(5_000);
  assert.equal(c.elapsedMs(50_000), 5_000);
  c.resume(50_000);
  assert.equal(c.elapsedMs(52_000), 7_000);
  c.pause(51_000); // a pause dated back (a sleep found late) never takes time away
  assert.equal(c.elapsedMs(60_000), 6_000);
});

test('the recording clock tells the recording time of a moment before a pause', () => {
  const c = new S.RecordingClock();
  assert.equal(c.atMs(5), 0);
  c.start(1000);
  c.pause(6_000);
  assert.deepEqual([500, 3_000, 6_000, 20_000].map((t) => c.atMs(t)), [0, 2_000, 5_000, 5_000]);
  c.resume(50_000);
  assert.deepEqual([3_000, 20_000, 50_000, 52_000].map((t) => c.atMs(t)), [2_000, 5_000, 5_000, 7_000]);
  c.start(100_000);
  assert.equal(c.atMs(101_000), 1_000);
});

// ---------------------------------------------------------------- export

test('summary.md carries the facts and a placeholder for the recap', () => {
  const out = md.renderSummaryMarkdown({ title: 'Sync', startedAt: Date.parse('2026-10-30T05:00:00Z'), durationSec: 600, attendees: ['Priya'], recordingPending: true });
  assert.match(out, /^# Sync\n/);
  assert.match(out, /\*\*Duration:\*\* 10m/);
  assert.match(out, /\*\*Attendees:\*\* Priya/);
  assert.match(out, /\*\*Recording:\*\* being prepared on VideoDB/);
  assert.ok(out.includes(md.SUMMARY_PLACEHOLDER));
  const full = md.renderSummaryMarkdown({ title: 'Sync', startedAt: 0, durationSec: 60 }, { overview: 'Done.', keyPoints: [{ topic: 'Pricing', points: ['$10'] }], decisions: ['Ship'], actionItems: ['Sam: send deck'] });
  assert.match(full, /## Key Discussion Points\n\n### Pricing\n\n- \$10/);
  assert.match(full, /## Action Items\n\n- \[ \] Sam: send deck/);
});

test('metrics.md shows talk ratio and pace', () => {
  const out = md.renderMetricsMarkdown({ title: 'Sync', startedAt: 0, durationSec: 60 }, { speechSec: { me: 30, them: 10 }, talkRatio: { me: 0.75, them: 0.25 }, pace: 150, questions: { me: 1, them: 2 }, longestMonologueSec: 20 });
  assert.match(out, /- \*\*You:\*\* 75%/);
  assert.match(out, /- \*\*Words per minute:\*\* 150/);
});

test('index.md keeps one row per meeting, newest first', () => {
  let idx = md.updateIndex('', { date: '2026-10-29', name: 'Old', path: '2026-10-29-0900-old', duration: '5m' });
  idx = md.updateIndex(idx, { date: '2026-10-30', name: 'New | one', path: '2026-10-30-1030-new', duration: '10m' });
  idx = md.updateIndex(idx, { date: '2026-10-29', name: 'Old renamed', path: '2026-10-29-0900-old', duration: '6m' });
  const rows = md.parseIndex(idx);
  assert.deepEqual(rows.map((r) => r.name), ['New one', 'Old renamed']);
});

// --------------------------------------------------------------- credits

test('the free plan is told apart from missing credit, with the number VideoDB names', () => {
  const answer = (error_code, data, message) => Object.assign(new Error(`Error 429: ${message}`), { status: 429, code: error_code, data: { success: false, error_code, message, data } });
  const used = 'Your free plan includes 3 recordings, and they are used up. Add credits (from $5) to keep going: https://console.example';
  const byCode = credits.asInsufficientCredit(answer('usage_limit_reached', { action: 'capture_session', limit: 3 }, used), 'https://pay.example');
  assert.deepEqual([byCode.status, byCode.plan, byCode.console_url], ['free_limit_reached', { action: 'capture_session', limit: 3 }, 'https://pay.example']);
  // The capture program hands the refusal over as words.
  assert.deepEqual(credits.asInsufficientCredit(new Error(`Server error: Status: 429 ${used}`)).plan, { action: 'capture_session', limit: 3 });
  // Another limit, or a paid-only feature: neither is about recordings, nor about credit.
  for (const error of [
    answer('usage_limit_reached', { action: 'clip_edit', limit: 5 }, 'Your free plan includes 5 clip edits, and they are used up. Add credits (from $5) to keep going'),
    answer('feature_requires_pro', { feature: 'download' }, 'Downloading and exporting is available once you add credits (from $5)'),
  ]) {
    const r = credits.asInsufficientCredit(error);
    assert.equal(r.status, 'free_limit_reached');
    assert.doesNotMatch(r.message, /recording|credit/i);
  }
  const plan = (limit) => credits.planLimitText({ action: 'capture_session', limit });
  assert.equal(plan(2), 'Free accounts include 2 recordings. Upgrade to record more.');
  assert.equal(plan(1), 'Free accounts include 1 recording. Upgrade to record more.');
  assert.equal(plan(null), 'Free recordings used. Upgrade to record more.');
  const clips = (limit) => credits.planLimitText({ action: 'clip_edit', limit });
  assert.equal(clips(5), 'Free accounts include 5 clip edits. Upgrade to make more.');
  assert.equal(clips(1), 'Free accounts include 1 clip edit. Upgrade to make more.');
  assert.equal(clips(null), 'Free clip edits used. Upgrade to make more.');
  assert.equal(credits.planLimitText({ action: null, limit: null }), 'This needs a paid account. Upgrade to use it.');
  assert.equal(credits.asPlanLimit(new Error('Insufficient credit balance')), null);
  assert.equal(credits.asPlanLimit(answer('429', {}, 'Too many requests')), null, 'a rate limit');
});

test('out-of-credit errors become an Add credits result', () => {
  const by402 = credits.asInsufficientCredit({ response: { status: 402, data: { message: 'Payment required' } } });
  assert.equal(by402.status, 'insufficient_credit');
  assert.equal(by402.action_required, 'add_credits');
  assert.equal(by402.console_url, credits.BILLING_URL);
  const byText = credits.asInsufficientCredit(Object.assign(new Error('x'), { cause: { cause: 'Insufficient credit balance' } }), 'https://pay.example/checkout');
  assert.equal(byText.console_url, 'https://pay.example/checkout');
  assert.equal(credits.asInsufficientCredit(new Error('Network down')), null);
  assert.equal(credits.fromUsage({ credit_balance: 12.5 }), null);
  assert.equal(credits.fromUsage({ credit_balance: 0 }).status, 'insufficient_credit');
  assert.equal(credits.fromUsage({}), null);
});

// -------------------------------------------------------------- the rest

test('tray icons are valid PNGs', () => {
  const png = markPng(16, { fg: [255, 0, 0] });
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 16);
  assert.equal(crc32(Buffer.from('IEND')), 0xae426082);
  assert.ok(encodePng(1, 1, Buffer.from([0, 0, 0, 255])).length > 40);
});

test('languages, platform and start errors', () => {
  assert.equal(toLanguageCode('auto'), undefined);
  assert.equal(toLanguageCode('hi'), 'hi');
  assert.equal(toLanguageCode('xx'), undefined);
  assert.equal(platformSupport('darwin', 'arm64').supported, true);
  assert.equal(platformSupport('linux', 'x64').supported, true);
  assert.equal(platformSupport('linux', 'arm64').supported, false);
  assert.match(platformSupport('linux', 'arm64').reason, /^Recording needs macOS 13 or later \(Apple silicon or Intel\), Windows x64 or Linux x64\. This computer is linux-arm64\.$/, 'the same minimum as the installer checks');
});

test('settings merge deeply and keep defaults', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  assert.deepEqual(loadSettings(file).hotkeys, DEFAULT_SETTINGS.hotkeys);
  patchSettings(file, { widget: { x: 10, y: 20 } });
  const s = loadSettings(file);
  assert.equal(s.widget.visible, true);
  assert.equal(s.widget.x, 10);
  assert.deepEqual(mergeDeep({ a: { b: 1, c: 2 } }, { a: { c: 3 } }), { a: { b: 1, c: 3 } });
});

test('player links follow the account player and streams map to sides', () => {
  assert.equal(playerUrlFor('https://s/x.m3u8', 'https://player.dev.example/watch?v=https://s/y.m3u8'), 'https://player.dev.example/watch?v=https%3A%2F%2Fs%2Fx.m3u8');
  assert.equal(playerUrlFor('https://s/x.m3u8'), 'https://console.videodb.io/player?url=https%3A%2F%2Fs%2Fx.m3u8');
  assert.equal(streamKind({ channelId: 'mic:default' }), 'me');
  assert.equal(streamKind({ name: 'system_audio:default' }), 'them');
  assert.equal(streamKind({ name: 'display:1' }), null);
});
