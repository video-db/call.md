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
  STALE_MS: Object.freeze({ window: 15 * MIN, 'after-recording': 15 * MIN, wake: 30 * MIN, network: 30 * MIN }),
  LIMIT_PAUSE_MS: HOUR,
});

const BACKOFF = Object.freeze({
  'rate limit': { first: 15 * MIN, max: 2 * HOUR, pause: true },
  offline: { first: 15 * MIN, max: 2 * HOUR },
  'took too long': { first: 15 * MIN, max: 2 * HOUR },
  timeout: { first: 15 * MIN, max: 2 * HOUR },
});
const RETRY = { first: 30 * MIN, max: 4 * HOUR }; // an unreadable reply, or any other failure
// Until something changes (a sign-in, Check now, Set up again): trying again would say the same.
const STOP = new Set(['signed out', 'not found', 'calendar unavailable', 'no-calendar']);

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

/** A run's outcome, as the sync's next state. sync: the state before; outcome: { ok, calendar, reason, resetAt }. */
function afterRun(sync = {}, outcome = {}, now = Date.now()) {
  const base = { runs: sync.runs || [], lastManual: sync.lastManual || 0, ...(sync.lastTry ? { lastTry: sync.lastTry } : {}) };
  if (outcome.ok && outcome.calendar !== false) return base; // any good read clears every backoff
  const reason = outcome.ok ? 'no-calendar' : outcome.reason || 'failed';
  if (STOP.has(reason)) return { ...base, blocked: reason, reason };
  if (reason === 'limit') {
    const at = Number(outcome.resetAt);
    const until = Number.isFinite(at) && at > now ? at : now + SYNC.LIMIT_PAUSE_MS;
    return { ...base, pausedUntil: until, reason, ...(outcome.resetTime ? { resetTime: outcome.resetTime } : {}) };
  }
  const rule = BACKOFF[reason] || RETRY;
  const ms = sync.reason === reason && sync.backoffMs ? Math.min(rule.max, sync.backoffMs * 2) : rule.first;
  return { ...base, reason, backoffMs: ms, [rule.pause ? 'pausedUntil' : 'backoffUntil']: now + ms };
}

/** Something the person did that may change what blocked it: a manual check, a sign-in, a set-up. */
const unblock = (sync = {}) => ({ runs: sync.runs || [], lastManual: sync.lastManual || 0, ...(sync.lastTry ? { lastTry: sync.lastTry } : {}) });

/** The automatic runs within the last day, oldest first. */
const recentRuns = (sync, now) => (sync.runs || []).filter((t) => now - t < 24 * HOUR);

/** Why an automatic run can't start now, or null. */
function gate(s, now) {
  if (!s.on) return 'off';
  if (s.recording) return 'recording';
  if (s.running) return 'running';
  if (s.setup) return 'setup';
  const sync = s.sync || {};
  if (sync.blocked) return 'blocked';
  if (sync.pausedUntil > now) return 'paused';
  if (sync.backoffUntil > now) return 'backoff';
  if (s.lastTry && now - s.lastTry < SYNC.COOLDOWN_MS) return 'cooldown';
  const runs = recentRuns(sync, now);
  if (runs.filter((t) => now - t < HOUR).length >= SYNC.PER_HOUR) return 'budget';
  if (runs.length >= SYNC.PER_DAY) return 'budget';
  return null;
}

/** The time the gates allow an automatic run again (ignoring off, recording, running, setup and blocked). */
function gateOpens(s, now) {
  const sync = s.sync || {};
  const runs = recentRuns(sync, now);
  const hour = runs.filter((t) => now - t < HOUR);
  return Math.max(
    now,
    sync.pausedUntil || 0,
    sync.backoffUntil || 0,
    s.lastTry ? s.lastTry + SYNC.COOLDOWN_MS : 0,
    hour.length >= SYNC.PER_HOUR ? hour[hour.length - SYNC.PER_HOUR] + HOUR : 0,
    runs.length >= SYNC.PER_DAY ? runs[runs.length - SYNC.PER_DAY] + 24 * HOUR : 0,
  );
}

/** The timed triggers' next due time from s (ignoring gates): { at, trigger }. */
function timed(s, now) {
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

/** Check now: 'started' | 'queued-recording' | 'paused' | 'cooldown' (or 'running' when one is under way). */
function manual(s, now = Date.now()) {
  if (s.recording) return 'queued-recording';
  const sync = s.sync || {};
  if (sync.pausedUntil > now) return 'paused';
  if (s.running || (sync.lastManual && now - sync.lastManual < SYNC.MANUAL_DEBOUNCE_MS)) return 'cooldown';
  return 'started';
}

/** An automatic run starts now: counted in the budget. */
const counted = (sync = {}, now = Date.now()) => ({ ...sync, runs: [...recentRuns(sync, now), now] });

module.exports = { SYNC, BACKOFF, STOP, isWork, nextWorkStart, afterRun, unblock, gate, nextRun, manual, counted };

/**
 * When a usage limit resets, from patch 6's reset clock ("3:30pm" or "3:30pm (Asia/Calcutta)"): the next such moment
 * after now, or null when it doesn't read.
 */
function resetAt(clock, now = Date.now()) {
  const m = String(clock || '').match(/^(1[0-2]|[1-9])(?::([0-5]\d))?(am|pm)(?: \(([A-Za-z_]+\/[A-Za-z_+-]+)\))?$/);
  if (!m) return null;
  const hour = (Number(m[1]) % 12) + (m[3] === 'pm' ? 12 : 0);
  const minute = Number(m[2] || 0);
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: m[4] || undefined, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(now)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  } catch {
    return null;
  }
  const wallNow = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
  const offset = wallNow - Math.floor(now / 1000) * 1000;
  let at = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute) - offset;
  if (at <= now) at += 24 * HOUR;
  return at;
}
module.exports.resetAt = resetAt;
