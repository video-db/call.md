'use strict';

// When a recording that may have been forgotten asks, and when it stops (schedule.js), with plain numbers.
// Times are minutes from the start of the recording.

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/schedule');

const MIN = 60_000;
const at = (minutes) => minutes * MIN;
function rules(o) {
  const ms = (v) => Number.isFinite(v) ? at(v) : null;
  return S.endRules({
    now: at(o.now), scheduledEnd: ms(o.scheduledEnd), idleSince: ms(o.idleSince),
    audioIdle: o.audioIdle, endedAt: ms(o.endedAt), quietStopMs: ms(o.timer),
    ask: o.ask ? { kind: o.ask[0], at: at(o.ask[1]) } : null,
    kept: { quiet: ms(o.kept), idle: ms(o.keptIdle) }, asked: o.asked,
  });
}

test('only active capture silence asks, even at the first sample and after long gaps', () => {
  assert.equal(rules({ now: 60 }), null);
  assert.deepEqual(rules({ now: 5, audioIdle: true }), { ask: 'quiet' });
  assert.deepEqual(rules({ now: 6, ask: ['quiet', 5] }), { close: true });
  assert.equal(rules({ now: 15, audioIdle: true, kept: 6 }), null);
  assert.deepEqual(rules({ now: 16, audioIdle: true, kept: 6 }), { ask: 'quiet' });
});

test('a selected timer starts with the later signal and requires both through zero', () => {
  const both = { now: 10, audioIdle: true, endedAt: 8, timer: 2, ask: ['quiet', 5] };
  assert.equal(rules({ ...both, now: 9.99 }), null);
  assert.deepEqual(rules(both), { stop: 'ended' });
  assert.equal(rules({ ...both, endedAt: null }), null);
  assert.deepEqual(rules({ ...both, audioIdle: false }), { close: true });
  assert.equal(rules({ ...both, timer: 0 }), null);
  assert.equal(rules({ ...both, timer: 10 }), null);
  assert.equal(rules({ ...both, endedAt: 4, now: 6.99 }), null);
  assert.deepEqual(rules({ ...both, endedAt: 4, now: 7 }), { stop: 'ended' });
});

test('a calendar end is not enough until a capture signal or the 30-minute follow-up', () => {
  const past = { scheduledEnd: 30, now: 31 };
  assert.equal(rules(past), null);
  assert.equal(rules({ ...past, endedAt: 29 }), null);
  assert.deepEqual(rules({ ...past, endedAt: 31 }), { ask: 'scheduled' });
  assert.deepEqual(rules({ ...past, audioIdle: true }), { ask: 'quiet' });
  assert.deepEqual(rules({ ...past, endedAt: 31, now: 33, ask: ['scheduled', 31] }), { close: true });
  assert.equal(rules({ ...past, endedAt: 31, asked: { scheduled: true } }), null);
  assert.equal(rules({ ...past, now: 59.9 }), null);
  assert.deepEqual(rules({ ...past, now: 60 }), { ask: 'overtime' });
  assert.equal(rules({ ...past, now: 61, asked: { overtime: true } }), null);
  assert.deepEqual(rules({ ...past, now: 62, ask: ['overtime', 60] }), { close: true });
});

test('rule 4: paused or both sides muted for 20 minutes asks "Still need this recording?"; unanswered 10 minutes later, it stops', () => {
  assert.equal(rules({ now: 29.9, idleSince: 10 }), null);
  assert.deepEqual(rules({ now: 30, idleSince: 10 }), { ask: 'idle' });
  assert.equal(rules({ now: 39.9, idleSince: 10, ask: ['idle', 30] }), null);
  assert.deepEqual(rules({ now: 40, idleSince: 10, ask: ['idle', 30] }), { stop: 'idle' });
  assert.deepEqual(rules({ now: 35, idleSince: null, ask: ['idle', 30] }), { close: true }, 'resumed or unmuted: answered');
  // Keep: twenty more minutes.
  assert.equal(rules({ now: 54.9, idleSince: 10, keptIdle: 35 }), null);
  assert.deepEqual(rules({ now: 55, idleSince: 10, keptIdle: 35 }), { ask: 'idle' });
  // While nothing is recorded, nothing else asks, and an open question that only asks goes.
  assert.equal(rules({ now: 25, idleSince: 10, me: 1, them: 1, scheduledEnd: 5 }), null);
  assert.deepEqual(rules({ now: 12, idleSince: 10, ask: ['quiet', 6] }), { close: true });
  assert.deepEqual(rules({ now: 12, idleSince: 10, ask: ['overtime', 6] }), { close: true });
});

test('rule 6: the longest length is a Settings choice of 1 hour, 90 minutes, 2 hours or 3 hours, 90 minutes by default', () => {
  assert.deepEqual([...S.RECORDING_LIMITS_MIN], [60, 90, 120, 180]);
  assert.equal(S.DEFAULT_RECORDING_LIMIT_MIN, 90);
  for (const n of [60, 90, 120, 180]) assert.equal(S.limitMinutes(n), n);
  for (const bad of [undefined, null, 0, 45, 240, 'lots', '120']) assert.equal(S.limitMinutes(bad), bad === '120' ? 120 : 90, String(bad));
});

test('rule 6: a warning five minutes before, the stop at the limit, never sooner than five minutes after the warning', () => {
  const limitMs = at(90);
  assert.equal(S.limitCheck({ elapsedMs: at(84.9), limitMs }), 'ok');
  assert.equal(S.limitCheck({ elapsedMs: at(85), limitMs }), 'warn');
  assert.equal(S.limitCheck({ elapsedMs: at(89.9), limitMs, warnedAt: at(85) }), 'ok');
  assert.equal(S.limitCheck({ elapsedMs: at(90), limitMs, warnedAt: at(85) }), 'stop');
  // Keep going: 30 more minutes, and the warning goes.
  assert.equal(S.limitCheck({ elapsedMs: at(88), limitMs: limitMs + S.EXTEND_MS, warnedAt: at(85) }), 'clear');
  assert.equal(S.limitCheck({ elapsedMs: at(115), limitMs: limitMs + S.EXTEND_MS }), 'warn');
  // A shorter choice in Settings, already past: warned now, stopped five minutes later.
  assert.equal(S.limitCheck({ elapsedMs: at(70), limitMs: at(60) }), 'warn');
  assert.equal(S.limitCheck({ elapsedMs: at(74.9), limitMs: at(60), warnedAt: at(70) }), 'ok');
  assert.equal(S.limitCheck({ elapsedMs: at(75), limitMs: at(60), warnedAt: at(70) }), 'stop');
  assert.equal(S.limitStopAt(at(60), at(70)), at(75));
  assert.equal(S.limitStopAt(at(90), null), at(90));
});

test('lengths and limits read the way people say them', () => {
  assert.equal(S.lengthText(at(1)), '1 minute');
  assert.equal(S.lengthText(at(20)), '20 minutes');
  assert.equal(S.lengthText(at(60)), '1 hour');
  assert.equal(S.lengthText(at(90)), '90 minutes');
  assert.equal(S.lengthText(at(120)), '2 hours');
  assert.equal(S.lengthText(at(150)), '2 hours 30 minutes');
  assert.equal(S.lengthText(at(181)), '3 hours 1 minute');
  assert.equal(S.limitName(at(60)), '1-hour limit');
  assert.equal(S.limitName(at(90)), '90-minute limit');
  assert.equal(S.limitName(at(120)), '2-hour limit');
  assert.equal(S.limitName(at(180)), '3-hour limit');
  assert.equal(S.limitName(at(150)), 'limit of 2 hours 30 minutes');
  for (const ms of [at(60), at(90), at(150), at(210)]) assert.ok(!`${S.lengthText(ms)} ${S.limitName(ms)}`.includes(String.fromCharCode(0x2014)), 'no dashes in the wording');
});

test('the waits behind the rules', () => {
  assert.equal(S.QUIET_STOP_MS, 0);
  assert.equal(S.KEEP_QUIET_MS, at(10));
  assert.equal(S.OVERTIME_MS, at(30));
  assert.equal(S.IDLE_ASK_MS, at(20));
  assert.equal(S.IDLE_STOP_MS, at(10));
  assert.equal(S.SLEEP_STOP_MS, at(15));
  assert.equal(S.LIMIT_WARNING_MS, at(5));
  assert.equal(S.EXTEND_MS, at(30));
});

test('the displayed deadline requires a selected timer and the same evidence as the stop', () => {
  const ask = { kind: 'quiet', at: at(5) };
  const options = { endedAt: at(7), audioIdle: true, quietStopMs: S.quietStopMsFor(2) };
  assert.equal(S.askStopsAt(ask, options), at(9));
  for (const override of [{ endedAt: null }, { audioIdle: false }, { quietStopMs: 0 }]) {
    assert.equal(S.askStopsAt(ask, { ...options, ...override }), null);
  }
  assert.equal(S.quietStopMsFor(7), 0);
  assert.equal(S.askStopsAt({ kind: 'idle', at: 0 }), S.IDLE_STOP_MS);
});

test('a calendar\'s titles and attendees are clean single lines: no control or bidi characters, capped (they name calls and videos)', () => {
  const now = Date.parse('2026-12-11T09:00:00Z');
  const [e] = S.normalizeUpcoming([{ id: 'x', title: 'Pricing‮ gnipeek​\n\tsync\u0007', start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z', attendees: ['Priya‮', { name: 'A'.repeat(500) }, '​​', 42, { email: 'dan@example.com' }] }], now);
  assert.equal(e.title, 'Pricing gnipeek sync');
  assert.deepEqual(e.attendees, ['Priya', 'A'.repeat(120), 'dan@example.com']);
  const [long] = S.normalizeUpcoming([{ id: 'y', title: 'x'.repeat(400), start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z' }], now);
  assert.equal(long.title.length, 200);
});

test('activeUpcoming drops ended meetings and mergeUpcoming distinguishes uncovered vs covered omissions and replacements', () => {
  const start = Date.parse('2026-12-11T10:00:00Z');
  const m1 = { id: 'm1', title: 'Standup', start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z', link: 'https://meet.example.com/standup' };
  const m2 = { id: 'm2', title: 'Design Review', start: '2026-12-11T11:00:00Z', end: '2026-12-11T11:30:00Z' };
  const prev = S.upcomingDoc([m1, m2], { source: 'claude', now: start - 60_000 });

  // Uncovered omission (read window starts at now > m1.start, e.g. skill inbox): keeps started m1 for the 5-min late window.
  const now = start + 2 * 60_000;
  const keptUncovered = S.mergeUpcoming(prev, [m2], { source: 'claude', now, readFrom: now });
  assert.deepEqual(keptUncovered.map((e) => e.id), ['m1', 'm2']);
  assert.deepEqual(S.dueReminders(keptUncovered, now).map((e) => e.id), ['m1']);

  // Covered omission (read window asked from now - 5 min, covering m1.start): m1 was cancelled, so drop it.
  const covered = S.mergeUpcoming(prev, [m2], { source: 'claude', now, readFrom: now - S.LATE_REMINDER_MS });
  assert.deepEqual(covered.map((e) => e.id), ['m2']);
  assert.deepEqual(S.dueReminders(covered, now), []);

  // Replacement under a different ID (same title, same link, or brand-new overlapping slot) must never leave two reminders.
  const renamedSameLink = { id: 'm1-new', title: 'Daily Sync', start: '2026-12-11T10:01:00Z', end: '2026-12-11T10:31:00Z', link: m1.link };
  const sameTitleMoved = { id: 'm1-resched', title: 'Standup', start: '2026-12-11T14:00:00Z', end: '2026-12-11T14:30:00Z' };
  const newOverlapDiffTitle = { id: 'm1-copy', title: 'Quick Sync', start: '2026-12-11T10:02:00Z', end: '2026-12-11T10:30:00Z' };
  for (const [rep, expected] of [[renamedSameLink, ['m1-new', 'm2']], [sameTitleMoved, ['m2', 'm1-resched']], [newOverlapDiffTitle, ['m1-copy', 'm2']]]) {
    const merged = S.mergeUpcoming(prev, [rep, m2], { source: 'claude', now, readFrom: now });
    assert.deepEqual(merged.map((e) => e.id), expected);
    assert.equal(S.dueReminders(merged, now).length <= 1, true);
  }

  // A pre-existing recurring meeting sharing title and link (e.g. tomorrow's Standup) must not drop today's late reminder.
  const standupToday = { id: 'standup-today', title: 'Standup', start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z', link: 'https://meet.example.com/standup' };
  const standupTomorrow = { id: 'standup-tomorrow', title: 'Standup', start: '2026-12-12T10:00:00Z', end: '2026-12-12T10:30:00Z', link: 'https://meet.example.com/standup' };
  const recurringPrev = S.upcomingDoc([standupToday, standupTomorrow], { source: 'claude', now: start - 60_000 });
  const recurringMerged = S.mergeUpcoming(recurringPrev, [standupTomorrow], { source: 'claude', now, readFrom: now });
  assert.deepEqual(recurringMerged.map((e) => e.id), ['standup-today', 'standup-tomorrow']);
  assert.deepEqual(S.dueReminders(recurringMerged, now).map((e) => e.id), ['standup-today']);

  // Once the 5-minute late window expires, an uncovered read that omits m1 drops it.
  const pastLate = start + S.LATE_REMINDER_MS + 1000;
  assert.deepEqual(S.mergeUpcoming(prev, [m2], { source: 'claude', now: pastLate }).map((e) => e.id), ['m2']);

  // Switching source or a disconnected calendar does not carry over events.
  assert.deepEqual(S.mergeUpcoming(prev, [m2], { source: 'codex', now }).map((e) => e.id), ['m2']);
  assert.deepEqual(S.mergeUpcoming({ ...prev, calendar: false }, [m2], { source: 'claude', now }).map((e) => e.id), ['m2']);

  // activeUpcoming keeps an in-progress meeting until end, then drops it when ended.
  assert.deepEqual(S.activeUpcoming(prev, start + 10 * 60_000).map((e) => e.id), ['m1', 'm2']);
  assert.deepEqual(S.activeUpcoming(prev, Date.parse(m1.end)).map((e) => e.id), ['m2']);
});

test('dueReminders fires within the 2-minute lead window and the 5-minute late window until end', () => {
  const start = Date.parse('2026-12-11T10:00:00Z');
  const event = { id: 'lead', title: 'Sync', start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z' };
  assert.equal(S.dueReminders([event], start - S.REMINDER_LEAD_MS - 1).length, 0);
  assert.equal(S.dueReminders([event], start - S.REMINDER_LEAD_MS).length, 1);
  assert.equal(S.dueReminders([event], start + S.LATE_REMINDER_MS).length, 1);
  assert.equal(S.dueReminders([event], start + S.LATE_REMINDER_MS + 1).length, 0);
  const short = { id: 'short', title: 'Quick', start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:03:00Z' };
  assert.equal(S.dueReminders([short], Date.parse(short.end)).length, 0);

  const key = S.reminderKey(event);
  assert.equal(key, 'lead@2026-12-11T10:00:00Z');
  assert.equal(S.isReminderKey(key), true);
  assert.equal(S.isReminderKey('7a8b9c@google.com'), false);
  const moved = { ...event, start: '2026-12-11T10:01:00Z', end: '2026-12-11T10:31:00Z' };
  assert.equal(S.dueReminders([event], start - 60_000, { handled: new Set([key]) }).length, 0);
  assert.equal(S.dueReminders([moved], start - 60_000, { handled: new Set([key]) }).length, 1);
  assert.equal(S.dueReminders([event, moved], start - 60_000, { handled: new Set(['lead']) }).length, 0);
});
