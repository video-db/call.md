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
  assert.equal(Y.nextRun({ ...s, events: [{ start: new Date(start - MIN).toISOString() }] }, start).trigger, null, 'a meeting already begun');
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
  const r = Y.reserve({ runs: [TUE - 25 * HOUR, TUE - HOUR] }, 'auto', TUE);
  assert.deepEqual([r.ok, r.sync.runs], [true, [TUE - HOUR, TUE]], 'older than a day drops off');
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
  assert.deepEqual([cleared.runs, cleared.lastTry, cleared.blocked, cleared.reason, cleared.pausedUntil, cleared.backoffUntil, cleared.backoffMs], [[now - MIN], now - MIN, null, null, 0, 0, 0], 'a good read clears every hold, keeps the budget');
  // The gates follow them.
  const s = base({ since: now - 2 * HOUR, lastTry: now - HOUR });
  assert.equal(Y.nextRun({ ...s, sync: limit }, now).blockedBy, 'paused');
  assert.equal(Y.nextRun({ ...s, sync: off }, now).blockedBy, 'backoff');
  assert.equal(Y.nextRun({ ...s, sync: { blocked: 'signed out' } }, now).blockedBy, 'blocked');
  assert.equal(Y.nextRun({ ...s, sync: limit }, now).nextAt, new Date(now + 3 * HOUR).toISOString());
  const u = Y.unblock({ blocked: 'signed out', runs: [1], lastManual: 2, backoffUntil: now + HOUR, backoffMs: HOUR }, now);
  assert.deepEqual([u.blocked, u.backoffUntil, u.runs, u.lastManual], [null, 0, [1], 2]);
});

test("a usage limit is the provider's: off and on, a sign-in or a setup keep it, and it holds only its own agent", () => {
  const now = TUE;
  const paused = Y.afterRun({}, { ok: false, reason: 'limit', resetAt: now + 3 * HOUR, via: 'claude' }, now);
  assert.equal(paused.pausedVia, 'claude');
  const kept = Y.unblock(paused, now);
  assert.deepEqual([kept.pausedUntil, kept.pausedVia, kept.reason], [now + 3 * HOUR, 'claude', 'limit'], 'unblock keeps an active limit');
  const expired = Y.unblock(paused, now + 4 * HOUR);
  assert.deepEqual([expired.pausedUntil, expired.pausedVia], [0, null], 'a limit past its reset goes');
  assert.equal(Y.reserve(kept, 'manual', now + MIN, { agent: 'claude' }).why, 'paused');
  assert.equal(Y.reserve(kept, 'manual', now + MIN, { agent: 'codex' }).ok, true, "Claude's limit doesn't hold Codex");
  const s = base({ since: now - 2 * HOUR, lastTry: now - HOUR, sync: kept });
  assert.equal(Y.nextRun({ ...s, agent: 'claude' }, now).blockedBy, 'paused');
  assert.equal(Y.nextRun({ ...s, agent: 'codex' }, now).blockedBy, null);
  assert.equal(Y.manual({ ...s, agent: 'codex' }, now), 'started');
  assert.equal(Y.manual({ ...s, agent: 'claude' }, now), 'paused');
  assert.equal(Y.reserve({ pausedUntil: now + HOUR }, 'auto', now, { agent: 'codex' }).why, 'paused', 'a pause saved before, with no agent, holds every one');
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

test('reset clocks across a clock change: never early, and a skipped time rolls forward', () => {
  // New York falls back on 1 Nov 2026: 1:30am comes twice (05:30Z, then 06:30Z). The later one, never 55 minutes early.
  assert.equal(Y.resetAt('1:30am (America/New_York)', Date.UTC(2026, 10, 1, 4, 0)), Date.UTC(2026, 10, 1, 6, 30));
  // A day crossing it: 9am the next morning is EST, from a moment in EDT.
  assert.equal(Y.resetAt('9am (America/New_York)', Date.UTC(2026, 9, 31, 14, 0)), Date.UTC(2026, 10, 1, 14, 0));
  // Springs forward on 14 Mar 2027: 2:30am never happens; it rolls forward to 3:30am EDT, not back to 1:30am.
  assert.equal(Y.resetAt('2:30am (America/New_York)', Date.UTC(2027, 2, 14, 5, 0)), Date.UTC(2027, 2, 14, 7, 30));
  assert.equal(Y.resetAt('9am (America/New_York)', Date.UTC(2027, 2, 14, 1, 0)), Date.UTC(2027, 2, 14, 13, 0));
  // The pause runs to the reset instant itself, a 25-hour day included.
  const now = Date.UTC(2026, 9, 31, 13, 30);
  const at = Y.resetAt('9am (America/New_York)', now);
  assert.ok(at - now > 24 * HOUR);
  assert.equal(Y.afterRun({}, { ok: false, reason: 'limit', resetAt: at }, now).pausedUntil, at);
});


test('persisted through real settings: a hold clears after recovery, and nothing deep-merges an old hold back', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const S = require('../lib/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  const write = (sync) => assert.equal(S.saveSettingsFile(file, { meetings_sync: Y.full(sync) }).ok, true);
  const read = () => (fs.existsSync(file) ? Y.full(JSON.parse(fs.readFileSync(file, 'utf8')).meetings_sync) : Y.full({}));
  const now = TUE;
  const plan = () => Y.nextRun(base({ since: now - 2 * HOUR, lastTry: now - HOUR, sync: read() }), now);
  write(Y.afterRun(read(), { ok: true, calendar: false }, now)); // no calendar: stopped
  assert.equal(plan().blockedBy, 'blocked');
  write(Y.unblock(read())); // Check now, a sign-in or a set-up
  write(Y.afterRun(read(), { ok: true, calendar: true }, now)); // a good read
  assert.deepEqual([plan().blockedBy, typeof plan().nextAt], [null, 'string'], 'recovered: planned again');
  write(Y.afterRun(read(), { ok: false, reason: 'rate limit' }, now));
  assert.ok(read().pausedUntil > now);
  write(Y.afterRun(read(), { ok: true, calendar: true }, now));
  assert.deepEqual([read().pausedUntil, read().backoffMs, read().reason], [0, 0, null], 'the pause and its backoff are gone');
});

test('every paid read is reserved: the automatic budget, a manual cap of one a minute, ten an hour and twenty a day, and the pause', () => {
  let sync = {};
  const take = (kind, t, opts) => {
    const r = Y.reserve(sync, kind, t, opts);
    if (r.ok) sync = r.sync;
    return r.ok ? 'ok' : r.why;
  };
  assert.equal(take('manual', TUE), 'ok');
  assert.equal(take('manual', TUE + 30_000), 'cooldown', 'one a minute');
  let n = 1;
  for (let i = 1; i < 20; i++) if (take('manual', TUE + i * 61_000) === 'ok') n++;
  assert.equal(n, 10, 'ten an hour, however often asked');
  // And twenty a day: 44 paid reads a day at most, with the 24 automatic.
  assert.equal(Y.SYNC.MANUAL_PER_DAY, 20);
  sync = {};
  let day = 0;
  for (let i = 0; i < 40; i++) if (take('manual', TUE + i * 30 * MIN) === 'ok') day++;
  assert.equal(day, 20, 'twenty a day, however spread');
  assert.equal(take('manual', TUE + 24 * HOUR + MIN), 'ok', 'a day later, again');
  const mono = { auto: [], manual: Array.from({ length: 20 }, (_, i) => i * 1000) };
  assert.equal(Y.reserve({}, 'manual', TUE + 48 * HOUR, { mono, monoNow: 3 * HOUR }).why, 'budget', "a clock moved ahead can't age out today's checks");
  sync = {};
  assert.equal(take('auto', TUE), 'ok');
  assert.equal(take('auto', TUE + 10 * MIN), 'cooldown');
  sync = Y.afterRun(sync, { ok: false, reason: 'limit', resetAt: TUE + 3 * HOUR }, TUE);
  assert.equal(take('manual', TUE + 2 * HOUR), 'paused', 'Check now and setup wait for the limit too');
  assert.equal(take('auto', TUE + 2 * HOUR), 'paused');
});

test("clocks: a clock moved back never stalls checks, and one moved forward can't age out this run's budget", () => {
  const future = base({ since: TUE - 2 * HOUR, lastTry: TUE + 5 * HOUR });
  assert.equal(Y.gate(future, TUE), null, 'a try in the future is ignored: no five-hour stall');
  assert.equal(Y.nextRun({ ...future, sync: { runs: [TUE + HOUR, TUE + 2 * HOUR, TUE + 3 * HOUR, TUE + 4 * HOUR] } }, TUE).blockedBy, null, 'nor future reads in the budget');
  const mono = { auto: [1000, 2000, 3000, 4000], manual: [] };
  // The wall clock jumped two days ahead: the saved history ages out, the monotonic one doesn't.
  assert.equal(Y.reserve({ runs: [TUE, TUE + MIN, TUE + 2 * MIN, TUE + 3 * MIN] }, 'auto', TUE + 48 * HOUR, { mono, monoNow: 5000 }).why, 'budget');
});
