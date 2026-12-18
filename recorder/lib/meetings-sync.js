'use strict';

/**
 * When Upcoming meetings reads the calendar again (2.1.0): pure, so every trigger, limit and backoff is testable.
 *
 * Triggers (automatic, each through the same gates):
 *   launch           FIRST_MS after launch or turning meetings on, once
 *   cadence          every CADENCE_MS during working hours (WORK_*), local time, in the background too
 *   baseline         every BASELINE_MS outside them
 *   pre-meeting      PRE_MEETING_MS before each known meeting, once per meeting
 *   window | wake | network | after-recording   on that event, when the last good read is older than STALE_MS[event]
 *   manual           Check now: its own MANUAL_DEBOUNCE_MS, outside the budget and the cooldown
 * Gates: on, not recording, not running, not in setup, not paused or blocked, COOLDOWN_MS since the last try, and the
 * budget (PER_HOUR and PER_DAY automatic runs, rolling).
 * Holds (a stop, a backoff, a usage limit) are each provider's own (holds[agent]): one agent's never holds, lifts or
 * clears another's. The budget is shared: it counts paid reads, whoever makes them.
 * Backoff by the run's reason (patch 6's categories), so a limit or an outage costs nothing more.
 * Every run spends the person's own Claude Code or Codex usage, hence the cooldown and the budget.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const SYNC = Object.freeze({
  FIRST_MS: MIN,
  COOLDOWN_MS: 15 * MIN,
  MANUAL_DEBOUNCE_MS: MIN,
  CADENCE_MS: 30 * MIN,
  BASELINE_MS: 4 * HOUR,
  PRE_MEETING_MS: 10 * MIN,
  WORK_START: 8, // local hour, inclusive
  WORK_END: 20, // local hour, exclusive
  WORK_DAYS: Object.freeze([1, 2, 3, 4, 5]), // Monday to Friday
  PER_HOUR: 4,
  PER_DAY: 24,
  MANUAL_PER_HOUR: 10, // Check now, setup and turning meetings on: user-driven, but they spend usage too
  MANUAL_PER_DAY: 20, // so at most 44 paid reads a day in all (24 automatic and 20 asked for)
  BLOCKED_RETRY_MS: MIN, // due but held (recording, setup, a run under way): looked at again, never spun
  STALE_MS: Object.freeze({ window: 15 * MIN, 'after-recording': 15 * MIN, wake: 30 * MIN, network: 30 * MIN }),
  LIMIT_PAUSE_MS: HOUR,
});

const BACKOFF = Object.freeze({
  'rate limit': { first: 15 * MIN, max: 2 * HOUR, pause: true },
  offline: { first: 15 * MIN, max: 2 * HOUR },
  'took too long': { first: 15 * MIN, max: 2 * HOUR },
  timeout: { first: 15 * MIN, max: 2 * HOUR },
  'calendar unavailable': { first: 15 * MIN, max: 2 * HOUR },
});
const RETRY = { first: 30 * MIN, max: 4 * HOUR }; // an unreadable reply, or any other failure
// Until something changes (a sign-in, Check now, Set up again): trying again would say the same.
const STOP = new Set(['signed out', 'not found', 'no-calendar']);

const isWork = (d) => SYNC.WORK_DAYS.includes(d.getDay()) && d.getHours() >= SYNC.WORK_START && d.getHours() < SYNC.WORK_END;

/** The next moment working hours begin, from t (local time). */
function nextWorkStart(t) {
  const d = new Date(t);
  for (let i = 0; i < 8; i++) {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, SYNC.WORK_START, 0, 0, 0);
    if (start.getTime() > t && SYNC.WORK_DAYS.includes(start.getDay())) return start.getTime();
  }
  return t + SYNC.BASELINE_MS;
}

/**
 * The sync's whole state, every field present: settings deep-merge objects, so a write that left one out would keep
 * an old value (a block, a pause) forever. Always written whole (main.js writeSync).
 */
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const text = (v) => (typeof v === 'string' ? v : null);
/** One provider's holds, every field present (migrating legacy non-STOP blocks to backoff). */
const fullHold = (h = {}, lastTry = 0) => {
  const rawBlocked = text(h.blocked);
  if (rawBlocked && !STOP.has(rawBlocked)) {
    const rule = BACKOFF[rawBlocked] || RETRY;
    const ms = num(h.backoffMs) || rule.first;
    const until = lastTry > 0 ? lastTry + ms : 0;
    return {
      blocked: null,
      reason: text(h.reason) || rawBlocked,
      pausedUntil: num(h.pausedUntil) || (rule.pause ? until : 0),
      backoffUntil: rule.pause ? num(h.backoffUntil) : (num(h.backoffUntil) || until),
      backoffMs: ms,
    };
  }
  return {
    blocked: rawBlocked,
    reason: text(h.reason),
    pausedUntil: num(h.pausedUntil),
    backoffUntil: num(h.backoffUntil),
    backoffMs: num(h.backoffMs),
  };
};
// Each agent's holds stay under its own key, always written (a key left out would keep an old hold through the merge).
const AGENTS = ['claude', 'codex'];
const key = (agent) => (typeof agent === 'string' && /^[a-z][a-z_-]{0,19}$/.test(agent) ? agent : 'unknown');

function full(sync = {}) {
  const list = (v) => (Array.isArray(v) ? v.filter((t) => Number.isFinite(t) && t > 0) : []);
  const saved = sync.holds && typeof sync.holds === 'object' ? sync.holds : {};
  const lastTry = num(sync.lastTry); // the last read reserved
  const holds = {};
  for (const agent of new Set([...AGENTS, ...Object.keys(saved).filter((k) => key(k) === k)])) holds[agent] = fullHold(saved[agent], lastTry);
  return {
    runs: list(sync.runs), // automatic reads reserved, for the budget
    manual: list(sync.manual), // user-driven reads reserved, for their own cap
    lastTry,
    lastAttempt: num(sync.lastAttempt), // the last automatic check begun (a configured job may check without reading)
    lastManual: num(sync.lastManual),
    holds, // { [agent]: { blocked, reason, pausedUntil, backoffUntil, backoffMs } }
  };
}
/** An agent's holds. */
const hold = (sync, agent) => full(sync).holds[key(agent)] || fullHold();
const withHold = (f, agent, h) => ({ ...f, holds: { ...f.holds, [key(agent)]: fullHold(h, f.lastTry) } });

// A clock moved back leaves the last try in the future: ignored here (0), so a cooldown never stalls on it. The budget
// still counts such reads (recent), and a clock moved forward is covered by this process's monotonic count (mono).
const clamp = (t, now) => (t > now ? 0 : t);

/** A run's outcome, as the sync's next state: the holds of the agent that ran (outcome.via), no other's. */
function afterRun(sync = {}, outcome = {}, now = Date.now()) {
  const f = full(sync);
  const was = hold(f, outcome.via);
  const set = (h) => withHold(f, outcome.via, h);
  if (outcome.ok && outcome.calendar !== false) return set({}); // a good read clears that agent's holds
  const reason = outcome.ok ? 'no-calendar' : outcome.reason || 'failed';
  if (STOP.has(reason)) return set({ blocked: reason, reason });
  if (reason === 'limit') {
    const at = Number(outcome.resetAt);
    // The reset instant as given (a day across a clock change can be 25 hours), never more than two days ahead.
    return set({ reason, pausedUntil: Number.isFinite(at) && at > now ? Math.min(at, now + 48 * HOUR) : now + SYNC.LIMIT_PAUSE_MS });
  }
  const rule = BACKOFF[reason] || RETRY;
  const ms = was.reason === reason && was.backoffMs ? Math.min(rule.max, was.backoffMs * 2) : rule.first;
  return set({ reason, backoffMs: ms, ...(rule.pause ? { pausedUntil: now + ms } : { backoffUntil: now + ms }) });
}

/**
 * Something that may have changed what held an agent (its sign-in, turning it on, Check now): its stops and backoff
 * go, counts stay. A usage limit is the provider's, not ours to lift: it stays until it resets (or a good read).
 * agent: that agent only (null: every agent). stopsOnly: the stop only (Check now).
 */
function unblock(sync = {}, now = Date.now(), agent = null, { stopsOnly = false } = {}) {
  let f = full(sync);
  for (const a of agent ? [key(agent)] : Object.keys(f.holds)) {
    const h = hold(f, a);
    const paused = h.pausedUntil > now;
    f = withHold(f, a, stopsOnly
      ? { ...h, blocked: null, reason: h.blocked ? null : h.reason }
      : { blocked: null, reason: paused ? h.reason : null, pausedUntil: paused ? h.pausedUntil : 0, backoffUntil: 0, backoffMs: 0 });
  }
  return f;
}

/**
 * The reads within the last day, oldest first. A time ahead of the clock (it was moved back, perhaps across a restart)
 * still counts as recent, so a rollback can't reopen the budget. A bounded safeguard, on purpose: a time a day or more
 * ahead is dropped (else one bad clock could stall reads for days), so a rollback of 24 h or more with a restart between
 * reopens the caps; within one run of the app the monotonic count (mono) still holds them.
 */
const recent = (list, now) => (list || []).filter((t) => t > 0 && Math.abs(now - t) < 24 * HOUR).sort((x, y) => x - y);
const recentRuns = (sync, now) => recent(full(sync).runs, now);

/**
 * Whether a paid read may start now, checked when it is sent (every path: timer, events, Check now, setup, turning on).
 *   kind: 'auto' | 'manual'; mono: reads this process made, by a monotonic clock ({ auto: [ms], manual: [ms] }, ms
 *   from performance.now), so a clock moved forward can't age the budget out within a run of the app.
 * Returns { ok: true, sync } (the state to save first: the read goes only once it is saved) or { ok: false, why }.
 */
function reserve(sync = {}, kind, now = Date.now(), { mono = null, monoNow = null, agent = null } = {}) {
  const f = full(sync);
  const h = hold(f, agent);
  if (h.pausedUntil > now) return { ok: false, why: 'paused' };
  const monoCount = (list, ms) => (mono && Number.isFinite(monoNow) ? (list || []).filter((t) => monoNow - t < ms).length : 0);
  if (kind === 'manual') {
    const lastHour = recent(f.manual, now).filter((t) => now - t < HOUR).length;
    if ((f.lastManual && now - clamp(f.lastManual, now) < SYNC.MANUAL_DEBOUNCE_MS) || monoCount(mono?.manual, SYNC.MANUAL_DEBOUNCE_MS) > 0) return { ok: false, why: 'cooldown' };
    if (Math.max(lastHour, monoCount(mono?.manual, HOUR)) >= SYNC.MANUAL_PER_HOUR) return { ok: false, why: 'budget' };
    if (Math.max(recent(f.manual, now).length, monoCount(mono?.manual, 24 * HOUR)) >= SYNC.MANUAL_PER_DAY) return { ok: false, why: 'budget' };
    return { ok: true, sync: { ...f, manual: [...recent(f.manual, now), now], lastManual: now, lastTry: now } };
  }
  if (h.blocked && STOP.has(h.blocked)) return { ok: false, why: 'blocked' };
  if (h.backoffUntil > now) return { ok: false, why: 'backoff' };
  if (f.lastTry && now - clamp(f.lastTry, now) < SYNC.COOLDOWN_MS) return { ok: false, why: 'cooldown' };
  const runs = recentRuns(f, now);
  if (Math.max(runs.filter((t) => now - t < HOUR).length, monoCount(mono?.auto, HOUR)) >= SYNC.PER_HOUR) return { ok: false, why: 'budget' };
  if (Math.max(runs.length, monoCount(mono?.auto, 24 * HOUR)) >= SYNC.PER_DAY) return { ok: false, why: 'budget' };
  return { ok: true, sync: { ...f, runs: [...runs, now], lastTry: now } };
}

/** Why an automatic run can't start now, or null (the plan; reserve decides at dispatch). */
function gate(s, now) {
  if (!s.on) return 'off';
  if (s.recording) return 'recording';
  if (s.running) return 'running';
  if (s.setup) return 'setup';
  const f = full({ ...(s.sync || {}), lastTry: num(s.sync?.lastTry) || num(s.lastTry) });
  const h = hold(f, s.agent);
  if (h.blocked && STOP.has(h.blocked)) return 'blocked';
  if (h.pausedUntil > now) return 'paused';
  if (h.backoffUntil > now) return 'backoff';
  const lastTry = clamp(s.lastTry || 0, now);
  if (lastTry && now - lastTry < SYNC.COOLDOWN_MS) return 'cooldown';
  const runs = recentRuns(f, now);
  if (runs.filter((t) => now - t < HOUR).length >= SYNC.PER_HOUR) return 'budget';
  if (runs.length >= SYNC.PER_DAY) return 'budget';
  return null;
}

/** The time the gates allow an automatic run again (ignoring off, recording, running, setup and blocked). */
function gateOpens(s, now) {
  const f = full({ ...(s.sync || {}), lastTry: num(s.sync?.lastTry) || num(s.lastTry) });
  const h = hold(f, s.agent); // this agent's holds only
  const runs = recentRuns(f, now);
  const hour = runs.filter((t) => now - t < HOUR);
  const lastTry = clamp(s.lastTry || 0, now);
  return Math.max(
    now,
    h.pausedUntil,
    h.backoffUntil,
    lastTry ? lastTry + SYNC.COOLDOWN_MS : 0,
    hour.length >= SYNC.PER_HOUR ? hour[hour.length - SYNC.PER_HOUR] + HOUR : 0,
    runs.length >= SYNC.PER_DAY ? runs[runs.length - SYNC.PER_DAY] + 24 * HOUR : 0,
  );
}

/** The timed triggers' next due time from s (ignoring gates): { at, trigger }. */
function timed(s, now) {
  s = { ...s, lastTry: clamp(s.lastTry || 0, now) };
  const candidates = [];
  // A minute after launch or turning meetings on (since), whenever that came after the last try.
  if (!s.lastTry || (s.since && s.since > s.lastTry)) candidates.push({ at: (s.since || now) + SYNC.FIRST_MS, trigger: 'launch' });
  else {
    const cadenceAt = s.lastTry + SYNC.CADENCE_MS;
    const cadence = isWork(new Date(Math.max(cadenceAt, now))) ? cadenceAt : nextWorkStart(Math.max(cadenceAt, now) - 1);
    candidates.push({ at: cadence, trigger: 'cadence' });
    candidates.push({ at: s.lastTry + SYNC.BASELINE_MS, trigger: 'baseline' });
  }
  for (const e of s.events || []) {
    const start = Date.parse(e.start);
    if (!Number.isFinite(start) || start <= now) continue;
    const at = start - SYNC.PRE_MEETING_MS;
    // Once per meeting: a try after its moment already counts.
    if (!(s.lastTry && s.lastTry >= at)) candidates.push({ at, trigger: 'pre-meeting' });
  }
  return candidates.sort((a, b) => a.at - b.at)[0] || { at: now + SYNC.BASELINE_MS, trigger: 'baseline' };
}

/**
 * Whether an automatic run is due now, and when the next one is planned.
 *   s: { on, recording, running, setup, since, lastTry, lastSuccessAt, events, sync, event? }
 *   event: 'window' | 'wake' | 'network' | 'after-recording' (or none, for the timer)
 * Returns { due, trigger, nextAt, blockedBy }.
 */
function nextRun(s, now = Date.now()) {
  const blockedBy = gate(s, now);
  const next = timed(s, now);
  const stale = s.event && SYNC.STALE_MS[s.event] && (!s.lastSuccessAt || now - s.lastSuccessAt >= SYNC.STALE_MS[s.event]);
  const nextAt = ['off', 'blocked'].includes(blockedBy) ? null : new Date(Math.max(next.at, gateOpens(s, now))).toISOString();
  if (blockedBy) return { due: false, trigger: null, nextAt, blockedBy };
  if (stale) return { due: true, trigger: s.event, nextAt, blockedBy: null };
  if (next.at <= now) return { due: true, trigger: next.trigger, nextAt, blockedBy: null };
  return { due: false, trigger: null, nextAt, blockedBy: null };
}

/** Check now: 'started' | 'queued-recording' | 'paused' | 'cooldown' (the final word is reserve's, at dispatch). */
function manual(s, now = Date.now()) {
  if (s.recording) return 'queued-recording';
  const f = full(s.sync);
  if (hold(f, s.agent).pausedUntil > now) return 'paused';
  if (s.running) return 'cooldown';
  const r = reserve(f, 'manual', now, { agent: s.agent });
  return r.ok ? 'started' : r.why === 'paused' ? 'paused' : 'cooldown';
}


module.exports = { SYNC, BACKOFF, STOP, isWork, nextWorkStart, full, hold, afterRun, unblock, reserve, gate, nextRun, manual };

/**
 * When a usage limit resets, from patch 6's reset clock ("3:30pm" or "3:30pm (Asia/Calcutta)"): the next such moment
 * after now, or null when it doesn't read.
 */
function resetAt(clock, now = Date.now()) {
  const m = String(clock || '').match(/^(1[0-2]|[1-9])(?::([0-5]\d))?(am|pm)(?: \(([A-Za-z_]+\/[A-Za-z_+-]+)\))?$/);
  if (!m) return null;
  const hour = (Number(m[1]) % 12) + (m[3] === 'pm' ? 12 : 0);
  const minute = Number(m[2] || 0);
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: m[4] || undefined, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  } catch {
    return null;
  }
  const wall = (t) => Object.fromEntries(fmt.formatToParts(new Date(t)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  // The zone's offset at a moment, so a day across a clock change gets its own offset (never today's).
  const offsetAt = (t) => {
    const w = wall(t);
    return Date.UTC(w.year, w.month - 1, w.day, w.hour % 24, w.minute, w.second) - Math.floor(t / 1000) * 1000;
  };
  // The instant of that wall time: the offsets well before and after it give one instant, or two (a time that comes
  // twice as clocks go back: the later, never early) or none (a time skipped as clocks go forward: the later, so it
  // rolls forward past the gap, never back).
  const at = (y, mo, d) => {
    const wallUtc = Date.UTC(y, mo, d, hour, minute);
    // A day and more each side: a probe nearer can land past the change already (Auckland's 2am is 14:00Z the day before).
    const candidates = [wallUtc - offsetAt(wallUtc - 26 * HOUR), wallUtc - offsetAt(wallUtc + 26 * HOUR)];
    const real = candidates.filter((c) => c + offsetAt(c) === wallUtc); // instants that do show that wall time
    return Math.max(...(real.length ? real : candidates));
  };
  const today = wall(now);
  let t = at(today.year, today.month - 1, today.day);
  if (t <= now) t = at(today.year, today.month - 1, today.day + 1);
  return t;
}
module.exports.resetAt = resetAt;
