'use strict';

// When a recording that may have been forgotten asks, and when it stops (schedule.js), with plain numbers.
// Times are minutes from the start of the recording.

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/schedule');

const MIN = 60_000;
const at = (minutes) => minutes * MIN;
/** endRules with times in minutes. */
function rules(o) {
  const ms = (v) => (v === null || v === undefined ? v : at(v));
  return S.endRules({
    now: at(o.now),
    quietStopMs: o.quietStopMs,
    startedAt: 0,
    scheduledEnd: ms(o.scheduledEnd ?? null),
    idleSince: ms(o.idleSince ?? null),
    lines: { me: ms(o.me ?? null), them: ms(o.them ?? null) },
    opened: { any: ms(o.opened ?? null), them: ms(o.openedThem ?? null) },
    deaf: { me: ms(o.deafMe ?? null), them: ms(o.deafThem ?? null) },
    mutedAt: ms(o.themMuted ?? null),
    ask: o.ask ? { kind: o.ask[0], at: at(o.ask[1]) } : null,
    kept: { quiet: ms(o.kept ?? null), scheduled: ms(o.keptScheduled ?? null), idle: ms(o.keptIdle ?? null) },
    asked: { them: Boolean(o.askedThem), overtime: Boolean(o.askedOvertime) },
  });
}

test('rule 1: nobody heard for 5 minutes asks "Meeting over?"; unanswered and still quiet 2 minutes later, it stops', () => {
  assert.equal(rules({ now: 4.9, me: 0, them: 0 }), null);
  assert.deepEqual(rules({ now: 5, me: 0, them: 0 }), { ask: 'quiet' });
  assert.deepEqual(rules({ now: 12, me: 7, them: 3 }), { ask: 'quiet' }, 'from the last line of either side');
  assert.equal(rules({ now: 6.9, me: 0, ask: ['quiet', 5], quietStopMs: at(2) }), null);
  assert.deepEqual(rules({ now: 7, me: 0, ask: ['quiet', 5], quietStopMs: at(2) }), { stop: 'ended' });
  assert.deepEqual(rules({ now: 6, me: 0, them: 5.5, ask: ['quiet', 5] }), { close: true }, 'someone spoke: the meeting is not over');
  assert.deepEqual(rules({ now: 5, me: 0, opened: 5, ask: ['quiet', 5] }), { close: true }, 'an unmute or a resume answers it too');
});

test('rule 1 before anyone is heard: 15 quiet minutes ask "Meeting over?"; unanswered and still quiet 5 minutes later, it stops; waiting for people to join never stops it at 7 minutes', () => {
  assert.equal(rules({ now: 5 }), null, 'people may still be joining');
  assert.equal(rules({ now: 7 }), null);
  assert.equal(rules({ now: 14.9 }), null);
  assert.deepEqual(rules({ now: 15 }), { ask: 'quiet' });
  assert.equal(rules({ now: 19.9, ask: ['quiet', 15], quietStopMs: at(2) }), null);
  assert.deepEqual(rules({ now: 20, ask: ['quiet', 15], quietStopMs: at(2) }), { stop: 'ended', waiting: true });
  assert.deepEqual(rules({ now: 16, them: 15.5, ask: ['quiet', 15] }), { close: true }, 'someone spoke: the meeting started');
  assert.deepEqual(rules({ now: 16, opened: 16, ask: ['quiet', 15] }), { close: true }, 'an unmute or a resume answers it too');
  // Once anyone is heard, the five-minute rule applies from their last line.
  assert.equal(rules({ now: 11.9, them: 7 }), null);
  assert.deepEqual(rules({ now: 12, them: 7 }), { ask: 'quiet' });
  assert.deepEqual(rules({ now: 14, them: 7, ask: ['quiet', 12], quietStopMs: at(2) }), { stop: 'ended' });
  // Keep recording while waiting: no question for ten minutes, then fifteen quiet minutes from the Keep.
  assert.equal(rules({ now: 20.9, kept: 6 }), null);
  assert.deepEqual(rules({ now: 21, kept: 6 }), { ask: 'quiet' });
});

test('rule 1: Keep recording means no new question for 10 minutes', () => {
  assert.equal(rules({ now: 10, kept: 6, me: 1 }), null);
  assert.equal(rules({ now: 15.9, kept: 6, me: 1 }), null);
  assert.deepEqual(rules({ now: 16, kept: 6, me: 1 }), { ask: 'quiet' });
  assert.equal(rules({ now: 16, kept: 6, me: 12 }), null, 'someone spoke since: five quiet minutes from then');
  assert.deepEqual(rules({ now: 17, kept: 6, me: 12 }), { ask: 'quiet' });
  // Keep recording holds back every question that only asks, for those ten minutes.
  assert.equal(rules({ now: 40, kept: 35, me: 39.5, them: 10 }), null);
  assert.deepEqual(rules({ now: 45, kept: 35, me: 44.5, them: 10 }), { ask: 'them' });
});

test('rule 1: a muted side counts as quiet; a side the live transcript cannot hear does not; unmuting starts the count again', () => {
  assert.deepEqual(rules({ now: 6, me: 1, them: null }), { ask: 'quiet' }, 'you spoke, then muted; the other side quiet: nobody heard');
  assert.equal(rules({ now: 9, me: 0, deafThem: 9 }), null, 'the other side cannot be heard: nobody knows whether they talk');
  assert.deepEqual(rules({ now: 14, me: 0, deafThem: 9 }), { ask: 'quiet' }, 'five minutes after it could hear again');
  assert.equal(rules({ now: 15, me: 0, opened: 11 }), null);
  assert.deepEqual(rules({ now: 16, me: 0, opened: 11 }), { ask: 'quiet' });
});

test('rule 2: the other side quiet for 15 minutes while you keep talking is asked once, and never stops anything', () => {
  const talking = { me: 29.5, them: 14 };
  assert.equal(rules({ now: 28.9, ...talking }), null);
  assert.deepEqual(rules({ now: 29, ...talking }), { ask: 'them' });
  assert.equal(rules({ now: 29, ...talking, askedThem: true }), null, 'once');
  assert.equal(rules({ now: 29, me: 29.5, them: null }), null, 'only when the other side was heard earlier in this recording');
  assert.equal(rules({ now: 29, ...talking, themMuted: 28.9 }), null, 'muted on purpose');
  assert.equal(rules({ now: 29, ...talking, deafThem: 20 }), null, 'their live transcript was down');
  assert.deepEqual(rules({ now: 29, me: 20, them: 14 }), { ask: 'quiet' }, 'when you are quiet too, rule 1 asks instead');
  // Open: it goes when they speak, or after two minutes; it never stops the recording.
  assert.deepEqual(rules({ now: 30, me: 29.9, them: 29.5, ask: ['them', 29] }), { close: true });
  assert.equal(rules({ now: 30.9, me: 30.8, them: 14, ask: ['them', 29] }), null);
  assert.deepEqual(rules({ now: 31, me: 30.9, them: 14, ask: ['them', 29] }), { close: true });
});

test('rule 3: after the scheduled end, the other side quiet 2 minutes asks; 30 minutes after it, asked once even while people talk; neither stops', () => {
  const meeting = { scheduledEnd: 30 };
  assert.equal(rules({ ...meeting, now: 29.5, me: 29.4, them: 20 }), null, 'not before the end');
  assert.deepEqual(rules({ ...meeting, now: 30, me: 29.9, them: 27 }), { ask: 'scheduled' });
  assert.equal(rules({ ...meeting, now: 31, me: 30.9, them: 29.5 }), null, 'two quiet minutes from their last line');
  assert.deepEqual(rules({ ...meeting, now: 31.5, me: 31.4, them: 29.5 }), { ask: 'scheduled' });
  assert.equal(rules({ ...meeting, now: 33, me: 32.9, them: 20, themMuted: 32.9 }), null, 'their side muted is quiet on purpose');
  // Open: they speak, or two minutes pass (then ten minutes before it asks again); it never stops.
  assert.deepEqual(rules({ ...meeting, now: 32, me: 31.9, them: 31.5, ask: ['scheduled', 31] }), { close: true });
  assert.deepEqual(rules({ ...meeting, now: 33, me: 32.9, them: 27, ask: ['scheduled', 31] }), { close: true, kept: 'scheduled' });
  assert.equal(rules({ ...meeting, now: 42.9, me: 42.8, them: 35, keptScheduled: 33 }), null);
  assert.deepEqual(rules({ ...meeting, now: 43, me: 42.9, them: 35, keptScheduled: 33 }), { ask: 'scheduled' });
  // Thirty minutes over, with everyone still talking: asked once, gone after two minutes.
  const talking = { me: 59.9, them: 59.9 };
  assert.equal(rules({ ...meeting, now: 59.9, ...talking }), null);
  assert.deepEqual(rules({ ...meeting, now: 60, ...talking }), { ask: 'overtime' });
  assert.equal(rules({ ...meeting, now: 60, ...talking, askedOvertime: true }), null);
  assert.equal(rules({ ...meeting, now: 61.9, me: 61.8, them: 61.8, ask: ['overtime', 60], askedOvertime: true }), null);
  assert.deepEqual(rules({ ...meeting, now: 62, me: 61.9, them: 61.9, ask: ['overtime', 60], askedOvertime: true }), { close: true });
  assert.equal(rules({ now: 90, me: 89.9, them: 89.9 }), null, 'no calendar meeting: no overtime question');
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

test('a question that can stop the recording takes the place of one that only asks', () => {
  assert.deepEqual(rules({ scheduledEnd: 30, now: 36, me: 31, them: 25, ask: ['scheduled', 34.5] }), { ask: 'quiet' });
  assert.deepEqual(rules({ now: 20, me: 19.9, them: 2, ask: ['overtime', 19], scheduledEnd: 0, keptScheduled: 19 }), { ask: 'them' });
  assert.equal(rules({ now: 7.5, me: 1, them: 1, ask: ['quiet', 6] }), null, 'the same question stays');
  assert.deepEqual(S.ASK_RANK, { overtime: 1, them: 2, scheduled: 3, audio: 3.5, quiet: 4, idle: 5 });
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
  assert.equal(S.QUIET_ASK_MS, at(5));
  assert.equal(S.QUIET_STOP_MS, 0);
  assert.equal(S.WAITING_ASK_MS, at(15));
  assert.equal(S.WAITING_STOP_MS, at(5));
  assert.equal(S.KEEP_QUIET_MS, at(10));
  assert.equal(S.THEM_QUIET_MS, at(15));
  assert.equal(S.END_SILENCE_MS, at(2));
  assert.equal(S.OVERTIME_MS, at(30));
  assert.equal(S.IDLE_ASK_MS, at(20));
  assert.equal(S.IDLE_STOP_MS, at(10));
  assert.equal(S.SLEEP_STOP_MS, at(15));
  assert.equal(S.LIMIT_WARNING_MS, at(5));
  assert.equal(S.EXTEND_MS, at(30));
});

test("the recorder's no-sound question only asks: it goes when someone speaks, a question that can stop takes its place, and it never stops by itself", () => {
  assert.equal(rules({ now: 4.9, me: 0, them: 0, ask: ['audio', 3] }), null, 'unanswered, it stays a question');
  assert.deepEqual(rules({ now: 4, me: 3.5, them: 1, ask: ['audio', 3] }), { close: true }, 'someone spoke');
  assert.deepEqual(rules({ now: 6, me: 0, them: 0, ask: ['audio', 3] }), { ask: 'quiet' }, "Call.md's own quiet rule takes over");
});

test('the quiet stop follows Settings: an unanswered "Meeting over?" stops after the chosen minutes, or never', () => {
  const at = 1_000_000;
  const base = { startedAt: 0, lines: { me: 10, them: 20 }, opened: {}, deaf: {}, kept: {}, asked: {} };
  const ask = { kind: 'quiet', at };
  assert.equal(S.endRules({ ...base, now: at + 3_600_000, ask }), null);
  assert.equal(S.endRules({ ...base, lines: {}, now: at + 3_600_000, ask }), null);
  assert.equal(S.askStopsAt(ask), null);
  // 2 minutes selected: not at 1:59, stopped at 2:00.
  assert.equal(S.endRules({ ...base, now: at + 119_000, ask, quietStopMs: S.quietStopMsFor(2) }), null);
  assert.deepEqual(S.endRules({ ...base, now: at + 120_000, ask, quietStopMs: S.quietStopMsFor(2) }), { stop: 'ended' });
  // 10 minutes.
  assert.equal(S.endRules({ ...base, now: at + 300_000, ask, quietStopMs: S.quietStopMsFor(10) }), null);
  // Never: it only asks.
  assert.equal(S.endRules({ ...base, now: at + 3_600_000, ask, quietStopMs: S.quietStopMsFor(0) }), null);
  // An unknown choice is the default.
  assert.equal(S.quietStopMsFor(7), 0);
  // When it stops, for the countdown: before anyone was heard it waits at least five minutes.
  assert.equal(S.askStopsAt(ask, { lines: { me: 10 }, quietStopMs: 120_000 }), at + 120_000);
  assert.equal(S.askStopsAt(ask, { lines: {}, quietStopMs: 120_000 }), at + 5 * 60_000);
  assert.equal(S.askStopsAt(ask, { lines: { me: 10 }, quietStopMs: 0 }), null);
  assert.equal(S.askStopsAt({ kind: 'idle', at }, {}), at + S.IDLE_STOP_MS);
  assert.equal(S.askStopsAt({ kind: 'them', at }, {}), null, 'a question that only asks has no countdown');
});


test('a calendar\'s titles and attendees are clean single lines: no control or bidi characters, capped (they name calls and videos)', () => {
  const now = Date.parse('2026-12-11T09:00:00Z');
  const [e] = S.normalizeUpcoming([{ id: 'x', title: 'Pricing‮ gnipeek​\n\tsync\u0007', start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z', attendees: ['Priya‮', { name: 'A'.repeat(500) }, '​​', 42, { email: 'dan@example.com' }] }], now);
  assert.equal(e.title, 'Pricing gnipeek sync');
  assert.deepEqual(e.attendees, ['Priya', 'A'.repeat(120), 'dan@example.com']);
  const [long] = S.normalizeUpcoming([{ id: 'y', title: 'x'.repeat(400), start: '2026-12-11T10:00:00Z', end: '2026-12-11T10:30:00Z' }], now);
  assert.equal(long.title.length, 200);
});
