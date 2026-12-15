'use strict';

// When Upcoming meetings reads the calendar again (lib/meetings-sync.js): every trigger, limit and backoff.

const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('../lib/meetings-sync');

const MIN = 60_000;
const HOUR = 60 * MIN;
// A Tuesday, local time, inside working hours; and a Saturday afternoon outside them.
const TUE = new Date(2026, 11, 15, 11, 0, 0).getTime();
const SAT = new Date(2026, 11, 19, 15, 0, 0).getTime();
const base = (o = {}) => ({ on: true, recording: false, running: false, setup: false, since: 0, lastTry: 0, lastSuccessAt: 0, events: [], sync: {}, ...o });

test('the constants: 30-minute cadence 08:00 to 20:00 Mon to Fri, 4 h otherwise, 24 a day and 4 an hour', () => {
  assert.equal(Y.SYNC.CADENCE_MS, 30 * MIN);
  assert.equal(Y.SYNC.BASELINE_MS, 4 * HOUR);
  assert.deepEqual([Y.SYNC.WORK_START, Y.SYNC.WORK_END, [...Y.SYNC.WORK_DAYS]], [8, 20, [1, 2, 3, 4, 5]]);
  assert.deepEqual([Y.SYNC.PER_DAY, Y.SYNC.PER_HOUR, Y.SYNC.COOLDOWN_MS, Y.SYNC.MANUAL_DEBOUNCE_MS], [24, 4, 15 * MIN, MIN]);
  assert.equal(Y.isWork(new Date(TUE)), true);
  assert.equal(Y.isWork(new Date(SAT)), false);
  assert.equal(Y.isWork(new Date(2026, 11, 15, 20, 0)), false, '20:00 is outside');
  assert.equal(Y.isWork(new Date(2026, 11, 15, 7, 59)), false);
});

test('launch: a minute after launch or turning on, then not again until the next launch', () => {
  assert.deepEqual(Y.nextRun(base({ since: TUE }), TUE + 30_000).due, false);
  assert.deepEqual(Y.nextRun(base({ since: TUE }), TUE + MIN).trigger, 'launch');
  // Relaunched after an earlier try: the launch check still comes once the cooldown allows it.
  const after = base({ since: TUE, lastTry: TUE - 20 * MIN });
  assert.equal(Y.nextRun(after, TUE + MIN).trigger, 'launch');
  assert.equal(Y.nextRun(base({ since: TUE, lastTry: TUE - 5 * MIN }), TUE + MIN).blockedBy, 'cooldown');
});

test('cadence in working hours, baseline outside them, and the next planned check', () => {
  const work = base({ since: TUE - 2 * HOUR, lastTry: TUE - 31 * MIN });
  assert.equal(Y.nextRun(work, TUE).trigger, 'cadence');
  const soon = Y.nextRun(base({ since: TUE - 2 * HOUR, lastTry: TUE - 10 * MIN }), TUE);
  assert.deepEqual([soon.due, soon.nextAt], [false, new Date(TUE + 20 * MIN).toISOString()]);
  const weekend = base({ since: SAT - 5 * HOUR, lastTry: SAT - HOUR });
  assert.equal(Y.nextRun(weekend, SAT).due, false, 'no 30-minute checks at the weekend');
  assert.equal(Y.nextRun({ ...weekend, lastTry: SAT - 4 * HOUR }, SAT).trigger, 'baseline');
  // Friday evening: the next cadence check waits for Monday 08:00, so the 4 h baseline comes first.
  const fri = new Date(2026, 11, 18, 19, 50).getTime();
  const plan = Y.nextRun(base({ since: fri - HOUR, lastTry: fri - 5 * MIN }), fri);
  assert.equal(plan.nextAt, new Date(fri - 5 * MIN + 4 * HOUR).toISOString());
});

test('pre-meeting: 10 minutes before each known meeting, once each', () => {
  const start = TUE + 30 * MIN;
  const ev = [{ id: 'e1', start: new Date(start).toISOString() }];
  const s = base({ since: TUE - 2 * HOUR, lastTry: start - 25 * MIN, events: ev });
  assert.equal(Y.nextRun(s, start - 11 * MIN).due, false);
  assert.equal(Y.nextRun(s, start - 10 * MIN).trigger, 'pre-meeting');
  assert.equal(Y.nextRun({ ...s, lastTry: start - 9 * MIN }, start - 5 * MIN).blockedBy, 'cooldown', 'tried after its moment');
  assert.equal(Y.nextRun({ ...s, events: [{ start: new Date(TUE - MIN).toISOString() }] }, TUE).trigger, null, 'a meeting already begun');
});

test('events: window and after-recording at 15 min stale, wake and network at 30', () => {
  const s = (o) => base({ since: TUE - 2 * HOUR, lastTry: TUE - 16 * MIN, ...o });
  assert.equal(Y.nextRun(s({ event: 'window', lastSuccessAt: TUE - 16 * MIN }), TUE).trigger, 'window');
  assert.equal(Y.nextRun(s({ event: 'window', lastSuccessAt: TUE - 14 * MIN, lastTry: TUE - 16 * MIN }), TUE).due, false, 'fresh enough');
  assert.equal(Y.nextRun(s({ event: 'after-recording', lastSuccessAt: TUE - 20 * MIN }), TUE).trigger, 'after-recording');
  assert.equal(Y.nextRun(s({ event: 'wake', lastSuccessAt: TUE - 20 * MIN, lastTry: TUE - 20 * MIN }), TUE).due, false, 'wake waits 30');
  assert.equal(Y.nextRun(s({ event: 'wake', lastSuccessAt: TUE - 31 * MIN, lastTry: TUE - 31 * MIN }), TUE).trigger, 'wake');
  assert.equal(Y.nextRun(s({ event: 'network', lastSuccessAt: 0, lastTry: TUE - 31 * MIN }), TUE).trigger, 'network');
});

test('gates: off, recording, running, setup, cooldown', () => {
  const due = base({ since: TUE - 2 * HOUR, lastTry: TUE - 40 * MIN });
  assert.equal(Y.nextRun(due, TUE).due, true);
  for (const [k, why] of [['on', 'off'], ['recording', 'recording'], ['running', 'running'], ['setup', 'setup']]) {
    const s = { ...due, [k]: k !== 'on' };
    assert.deepEqual([Y.nextRun(s, TUE).due, Y.nextRun(s, TUE).blockedBy], [false, why], k);
  }
  assert.equal(Y.nextRun({ ...due, lastTry: TUE - 14 * MIN }, TUE).blockedBy, 'cooldown');
  assert.equal(Y.nextRun({ ...due, on: false }, TUE).nextAt, null, 'off: nothing planned');
});

test('budget: at most 4 automatic runs an hour and 24 a day, and the next check waits for it', () => {
  const runs = (n, every) => Array.from({ length: n }, (_, i) => TUE - (n - i) * every);
  const hour = base({ since: TUE - 2 * HOUR, lastTry: TUE - 16 * MIN, sync: { runs: [TUE - 50 * MIN, TUE - 40 * MIN, TUE - 30 * MIN, TUE - 20 * MIN] } });
  assert.equal(Y.nextRun(hour, TUE).blockedBy, 'budget');
  const day = base({ since: TUE - 20 * HOUR, lastTry: TUE - 31 * MIN, sync: { runs: runs(24, 50 * MIN) } });
  assert.equal(Y.nextRun(day, TUE).blockedBy, 'budget');
  assert.ok(Date.parse(Y.nextRun(day, TUE).nextAt) > TUE);
  assert.deepEqual(Y.counted({ runs: [TUE - 25 * HOUR, TUE - HOUR] }, TUE).runs, [TUE - HOUR, TUE], 'older than a day drops off');
});

test('backoff by patch 6 category: limit, rate limit, offline and timeout, unreadable, and the stops', () => {
  const now = TUE;
  const limit = Y.afterRun({}, { ok: false, reason: 'limit', resetAt: now + 3 * HOUR }, now);
  assert.equal(limit.pausedUntil, now + 3 * HOUR);
  assert.equal(Y.afterRun({}, { ok: false, reason: 'limit' }, now).pausedUntil, now + HOUR, 'no reset time: an hour');
  let rate = Y.afterRun({}, { ok: false, reason: 'rate limit' }, now);
  assert.deepEqual([rate.pausedUntil, rate.backoffMs], [now + 15 * MIN, 15 * MIN]);
  rate = Y.afterRun(rate, { ok: false, reason: 'rate limit' }, now);
  assert.equal(rate.backoffMs, 30 * MIN, 'doubling');
  let off = { backoffMs: 2 * HOUR, reason: 'offline' };
  off = Y.afterRun(off, { ok: false, reason: 'offline' }, now);
  assert.deepEqual([off.backoffMs, off.backoffUntil], [2 * HOUR, now + 2 * HOUR], 'capped at 2 h');
  assert.equal(Y.afterRun({}, { ok: false, reason: 'took too long' }, now).backoffMs, 15 * MIN);
  let bad = Y.afterRun({}, { ok: false, reason: 'invalid output' }, now);
  assert.equal(bad.backoffMs, 30 * MIN);
  bad = Y.afterRun({ ...bad, backoffMs: 4 * HOUR }, { ok: false, reason: 'invalid output' }, now);
  assert.equal(bad.backoffMs, 4 * HOUR, 'capped at 4 h');
  for (const reason of ['signed out', 'not found', 'calendar unavailable']) assert.equal(Y.afterRun({}, { ok: false, reason }, now).blocked, reason);
  assert.equal(Y.afterRun({}, { ok: true, calendar: false }, now).blocked, 'no-calendar');
  const cleared = Y.afterRun({ ...rate, runs: [now - MIN], lastTry: now - MIN }, { ok: true, calendar: true }, now);
  assert.deepEqual(cleared, { runs: [now - MIN], lastManual: 0, lastTry: now - MIN }, 'a good read clears every backoff, keeps the budget');
  // The gates follow them.
  const s = base({ since: now - 2 * HOUR, lastTry: now - HOUR });
  assert.equal(Y.nextRun({ ...s, sync: limit }, now).blockedBy, 'paused');
  assert.equal(Y.nextRun({ ...s, sync: off }, now).blockedBy, 'backoff');
  assert.equal(Y.nextRun({ ...s, sync: { blocked: 'signed out' } }, now).blockedBy, 'blocked');
  assert.equal(Y.nextRun({ ...s, sync: limit }, now).nextAt, new Date(now + 3 * HOUR).toISOString());
  assert.deepEqual(Y.unblock({ blocked: 'signed out', runs: [1], lastManual: 2 }), { runs: [1], lastManual: 2 });
});

test('Check now: started, queued during a recording, paused, or a one-minute debounce', () => {
  const s = base();
  assert.equal(Y.manual(s, TUE), 'started');
  assert.equal(Y.manual({ ...s, recording: true }, TUE), 'queued-recording');
  assert.equal(Y.manual({ ...s, sync: { pausedUntil: TUE + MIN } }, TUE), 'paused');
  assert.equal(Y.manual({ ...s, sync: { lastManual: TUE - 30_000 } }, TUE), 'cooldown');
  assert.equal(Y.manual({ ...s, sync: { lastManual: TUE - 61_000 } }, TUE), 'started');
  assert.equal(Y.manual({ ...s, running: true }, TUE), 'cooldown');
  assert.equal(Y.manual({ ...s, sync: { blocked: 'no-calendar' } }, TUE), 'started', 'the person asked: a stop is tried again');
});

test('a usage limit reset clock becomes its next moment', () => {
  const now = Date.UTC(2026, 11, 15, 8, 0); // 13:30 in Kolkata
  assert.equal(Y.resetAt('3:30pm (Asia/Calcutta)', now), Date.UTC(2026, 11, 15, 10, 0));
  assert.equal(Y.resetAt('1pm (Asia/Calcutta)', now), Date.UTC(2026, 11, 16, 7, 30), 'already past today: tomorrow');
  assert.equal(Y.resetAt('nonsense', now), null);
  assert.equal(Y.resetAt('3:30pm (Not/AZone)', now), null);
});

test('main: one timer re-armed on window open, wake, network and after a recording; logs carry no names', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /meetingsJobTick\('window'\)/);
  assert.match(main, /meetingsJobTick\('wake'\)/);
  assert.match(main, /meetingsJobTick\('network'\)/);
  assert.match(main, /meetingsJobTick\('after-recording'\)/);
  assert.doesNotMatch(main, /setInterval\(meetingsJobTick/, 'one timer, not an interval');
  assert.match(main, /msg\.type === 'meetings-refresh' \|\| msg\.type === 'meetings-job-now'/);
  assert.match(main, /return \{ \.\.\.settingsData\(\), refresh \};/);
  const line = main.match(/log\('info', 'meetings sync', \{[^}]*\}/)[0];
  assert.doesNotMatch(line, /title|attendee|account|email|name/i);
  // No calendar: the kept list raises no reminder cards.
  assert.match(main, /const events = noCalendar \? \[\] : upcomingMeetings\(settings\);/);
  // The reset clock stays in memory, never in settings.
  assert.doesNotMatch(main, /status\(\{ ok: false, reason: r\.reason, [^}]*resetTime/);
});
