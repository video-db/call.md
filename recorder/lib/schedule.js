'use strict';

/**
 * Pure timing rules: which reminders are due, and when a recording that may
 * have been forgotten asks a question or stops. Kept free of Electron and
 * I/O, so every rule can be tested with plain numbers.
 *
 *   1. AUDIO_IDLE asks "Meeting over?" until capture reports sound again.
 *      Never by default. A selected timer requires a trusted meeting-ended
 *      from this recording as well, checked again when the timer expires.
 *      Keep recording suppresses another question for ten minutes.
 *   3. After the calendar end, the call-ended card or AUDIO_IDLE asks.
 *      Ask again 30 minutes after the scheduled end, even with sound.
 *   4. Paused, or both sides muted, for 20 minutes: "Still need this
 *      recording?" (Stop / Keep). No answer 10 minutes later: it stops.
 *   5. The computer was asleep for 15 minutes or more: it stops on waking.
 *   6. A longest length, chosen in Settings (default 90 minutes). Five
 *      minutes before, a warning with Keep going, which adds 30 minutes, as
 *      often as wanted. It counts recording time: pauses are left out.
 */

const REMINDER_LEAD_MS = 2 * 60 * 1000; // spec: two minutes before the start
const LATE_REMINDER_MS = 5 * 60 * 1000; // still offer to record a meeting that began up to 5 min ago

const DEFAULT_QUIET_STOP_MIN = 0; // Never: ask only
const QUIET_STOP_MS = DEFAULT_QUIET_STOP_MIN * 60_000;
const QUIET_STOP_CHOICES_MIN = Object.freeze([1, 2, 5, 10, 0]); // 1: Settings' choices for QUIET_STOP_MS; 0: never (it only asks)
const KEEP_QUIET_MS = 10 * 60_000; // 1 and 3: after Keep recording, no new "Meeting over?" this long
const OVERTIME_MS = 30 * 60_000; // 3: this long after the scheduled end, ask once anyway
const IDLE_ASK_MS = 20 * 60_000; // 4: paused or both sides muted this long
const IDLE_STOP_MS = 10 * 60_000; // 4: unanswered this much longer: stop
const SLEEP_STOP_MS = 15 * 60_000; // 5: asleep this long: stop on waking
const INFO_ASK_MS = 2 * 60_000; // a question that never stops anything goes away after this, so the live transcript shows again

const RECORDING_LIMITS_MIN = Object.freeze([60, 90, 120, 180]); // 6: the choices in Settings
const DEFAULT_RECORDING_LIMIT_MIN = 90; // 6: the one default
const LIMIT_WARNING_MS = 5 * 60_000; // 6: warn this long before
const EXTEND_MS = 30 * 60_000; // 6: what Keep going adds

// Control and invisible formatting characters (bidi overrides, zero-width marks), as lib/answer-here.js strips from a
// question: a calendar's titles become call and video names.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
/** One clean line of at most max characters ('' for anything but text). */
function cleanText(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const chars = Array.from(String(value).replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim());
  return chars.slice(0, max).join('').trim();
}

/**
 * Normalise upcoming.json. Accepts {events:[...]} or a bare array.
 * Keeps events with a start, an end after it, and a title. Drops all-day events.
 */
function normalizeUpcoming(input, now = Date.now()) {
  const list = Array.isArray(input) ? input : Array.isArray(input && input.events) ? input.events : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const start = Date.parse(raw.start ?? raw.start_time ?? raw.startTime);
    const end = Date.parse(raw.end ?? raw.end_time ?? raw.endTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (raw.all_day === true || raw.allDay === true || raw.isAllDay === true) continue;
    if (end - start >= 20 * 60 * 60 * 1000) continue; // all-day in disguise
    if (end < now - 60 * 60 * 1000) continue; // long over
    const title = cleanText(raw.title ?? raw.summary ?? 'Meeting', 200) || 'Meeting';
    const id = String(raw.id ?? `${title}@${new Date(start).toISOString()}`).slice(0, 300);
    if (seen.has(id)) continue;
    seen.add(id);
    const link = typeof raw.link === 'string' ? raw.link : typeof raw.meeting_link === 'string' ? raw.meeting_link : null;
    let attendees = raw.attendees;
    if (Array.isArray(attendees)) attendees = attendees.map((a) => cleanText(typeof a === 'string' ? a : a && (a.name || a.email), 120)).filter(Boolean).slice(0, 50);
    else if (typeof attendees === 'number') attendees = Math.max(0, Math.floor(attendees));
    else attendees = undefined;
    out.push({
      id,
      title,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      ...(link ? { link: safeLink(link) } : {}),
      ...(attendees !== undefined ? { attendees } : {}),
    });
  }
  return out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** The contents of upcoming.json for a list of meetings, cleaned (normalizeUpcoming), as `upcoming --set` saves Claude's list. */
function upcomingDoc(events, { source = 'calendar', now = Date.now() } = {}) {
  return { generated_at: new Date(now).toISOString(), source, events: normalizeUpcoming(events, now) };
}

/** Upcoming and in-progress events only (drops events once they have ended). */
function activeUpcoming(input, now = Date.now()) {
  return normalizeUpcoming(input, now).filter((e) => Date.parse(e.end) > now);
}

/** Keeps a recently started meeting through the late reminder window only when the new read did not cover it and no replacement superseded it. */
function mergeUpcoming(previous, events, { source, now = Date.now(), readFrom = now, lateMs = LATE_REMINDER_MS } = {}) {
  const next = normalizeUpcoming(events, now);
  if (!previous || previous.calendar === false || (source && previous.source !== source)) return next;
  const prev = normalizeUpcoming(previous, now);
  const prevIds = new Set(prev.map((e) => e.id));
  const seen = new Set(next.map((e) => e.id));
  const windowStart = Number.isFinite(readFrom) ? readFrom : now;
  const kept = prev.filter((e) => {
    if (seen.has(e.id)) return false;
    const start = Date.parse(e.start);
    const end = Date.parse(e.end);
    // If the read window covered e.start, its omission means the meeting was cancelled or moved away.
    if (start >= windowStart) return false;
    if (!(start <= now && now - start <= lateMs && end > now)) return false;
    const prevTitle = e.title.trim().toLowerCase();
    const replaced = next.some((n) => {
      if (prevIds.has(n.id)) return false;
      if (n.title.trim().toLowerCase() === prevTitle) return true;
      if (e.link && n.link && e.link === n.link) return true;
      return Date.parse(n.start) < end && Date.parse(n.end) > start;
    });
    return !replaced;
  });
  return [...kept, ...next].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** Only http(s) meeting links are kept; anything else is dropped. */
function safeLink(link) {
  try {
    const u = new URL(link);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

const REMINDER_ISO_TAIL_RE = /@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Occurrence key (`${id}@${start}`) so a moved meeting is tracked separately from an earlier start time. */
function reminderKey(eventOrId, start) {
  if (eventOrId && typeof eventOrId === 'object') return `${eventOrId.id}@${eventOrId.start}`;
  return start !== undefined ? `${eventOrId}@${start}` : String(eventOrId);
}

function isReminderKey(key) {
  return typeof key === 'string' && REMINDER_ISO_TAIL_RE.test(key);
}

/** Events to remind about now: starting within the lead time, or begun a few minutes ago. */
function dueReminders(events, now, { leadMs = REMINDER_LEAD_MS, handled = new Set() } = {}) {
  return events.filter((e) => {
    if (handled.has(e.id) || handled.has(reminderKey(e))) return false;
    const start = Date.parse(e.start);
    const end = Date.parse(e.end);
    const until = start - now;
    if (until > 0) return until <= leadMs;
    return -until <= LATE_REMINDER_MS && end > now;
  });
}

/** The upcoming event that best matches a recording started now (for its title and end time). */
function matchEvent(events, now, windowMs = 15 * 60 * 1000) {
  let best = null;
  for (const e of events) {
    const start = Date.parse(e.start);
    const end = Date.parse(e.end);
    const underway = start <= now && end > now;
    const soon = start > now && start - now <= windowMs;
    if (!underway && !soon) continue;
    const distance = Math.abs(start - now);
    if (!best || distance < best.distance) best = { event: e, distance };
  }
  return best ? best.event : null;
}

// ----------------------------------------------------- rules 1 to 4

// Start only once both signals are present. A late release must never cause an instant stop.
function askStopsAt(ask, { audioIdle, endedAt, quietStopMs = QUIET_STOP_MS } = {}) {
  if (!ask || !Number.isFinite(ask.at)) return null;
  if (ask.kind === 'idle') return ask.at + IDLE_STOP_MS;
  if (ask.kind !== 'quiet' || !audioIdle || !Number.isFinite(endedAt) || !(quietStopMs > 0)) return null;
  return Math.max(ask.at, endedAt, ask.timerSince ?? ask.at) + quietStopMs;
}

/** Settings' choice in minutes, as ms for endRules (0: never). */
function quietStopMsFor(minutes) {
  const m = Number(minutes);
  return QUIET_STOP_CHOICES_MIN.includes(m) ? m * 60_000 : DEFAULT_QUIET_STOP_MIN * 60_000;
}

// Capture supplies the five-minute silence interval and the 15-second release debounce.
function endRules({ now, idleSince, audioIdle, endedAt, quietStopMs, scheduledEnd, ask, kept = {}, asked = {} }) {
  const idle = Number.isFinite(idleSince);
  if (ask?.kind === 'idle') {
    if (!idle) return { close: true };
    return now >= askStopsAt(ask) ? { stop: 'idle' } : null;
  }
  if (idle) {
    if (ask) return { close: true };
    const since = Math.max(idleSince, kept.idle ?? idleSince);
    return now - since >= IDLE_ASK_MS ? { ask: 'idle' } : null;
  }
  const overtime = Number.isFinite(scheduledEnd) && !asked.overtime && now - scheduledEnd >= OVERTIME_MS;
  if (ask?.kind === 'quiet') {
    if (!audioIdle) return { close: true };
    const deadline = askStopsAt(ask, { audioIdle, endedAt, quietStopMs });
    if (deadline !== null && now >= deadline) return { stop: 'ended' };
    // Keep the active question and its deadline while sending the calendar reminder once.
    if (overtime) return { remind: 'overtime' };
    return null;
  }
  if (Number.isFinite(kept.quiet) && now - kept.quiet < KEEP_QUIET_MS) return null;
  if (audioIdle) return { ask: 'quiet' };
  if (ask) {
    if (ask.kind === 'scheduled' && !Number.isFinite(endedAt)) return { close: true };
    return now - ask.at >= INFO_ASK_MS ? { close: true } : null;
  }
  if (Number.isFinite(scheduledEnd) && now >= scheduledEnd) {
    if (overtime) return { ask: 'overtime' };
    if (!asked.scheduled && Number.isFinite(endedAt) && endedAt >= scheduledEnd) return { ask: 'scheduled' };
  }
  return null;
}

// ------------------------------------------------------------ rule 6

/** The longest-recording choice from Settings, in minutes: one of RECORDING_LIMITS_MIN, else the default. */
function limitMinutes(value) {
  const n = Number(value);
  return RECORDING_LIMITS_MIN.includes(n) ? n : DEFAULT_RECORDING_LIMIT_MIN;
}

/** A length the way people say it: "45 minutes", "90 minutes", "1 hour", "2 hours 30 minutes". */
function lengthText(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 120 && min % 60 !== 0) return `${min} minute${min === 1 ? '' : 's'}`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  const hours = `${h} hour${h === 1 ? '' : 's'}`;
  return m ? `${hours} ${m} minute${m === 1 ? '' : 's'}` : hours;
}

/** The limit by name: "90-minute limit", "2-hour limit", "limit of 2 hours 30 minutes". */
function limitName(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min % 60 === 0) return `${min / 60}-hour limit`;
  if (min < 120) return `${min}-minute limit`;
  return `limit of ${lengthText(ms)}`;
}

/** When a warned recording stops, in recording time: at the limit, never sooner than five minutes after the warning. */
function limitStopAt(limitMs, warnedAt, warningMs = LIMIT_WARNING_MS) {
  return Number.isFinite(warnedAt) ? Math.max(limitMs, warnedAt + warningMs) : limitMs;
}

/**
 * Rule 6, in recording time. limitMs: the Settings choice plus every Keep
 * going. warnedAt: the recording time of the warning, or null.
 *   'warn'   five minutes before the limit (at once, if a shorter choice in Settings already passed it)
 *   'stop'   at the limit, never sooner than five minutes after the warning
 *   'clear'  the limit moved out of the warning's reach (Keep going, or a longer choice in Settings)
 *   'ok'     nothing to do
 */
function limitCheck({ elapsedMs, limitMs, warnedAt = null, warningMs = LIMIT_WARNING_MS }) {
  if (!Number.isFinite(warnedAt)) return elapsedMs >= limitMs - warningMs ? 'warn' : 'ok';
  if (elapsedMs >= limitStopAt(limitMs, warnedAt, warningMs)) return 'stop';
  if (elapsedMs < limitMs - warningMs) return 'clear';
  return 'ok';
}

/**
 * Recording time: wall time less pauses and sleep (a port of Call.md's
 * recording-limit clock). The limit itself is checked by limitCheck.
 */
class RecordingClock {
  constructor() {
    this.accumulatedMs = 0;
    this.segmentStart = null;
    this.segments = []; // each stretch that ran: when it began, and the recording's time then
  }

  start(now = Date.now()) {
    this.accumulatedMs = 0;
    this.segmentStart = now;
    this.segments = [{ from: now, base: 0 }];
  }

  pause(now = Date.now()) {
    if (this.segmentStart === null) return;
    this.accumulatedMs += Math.max(0, now - this.segmentStart);
    this.segmentStart = null;
  }

  resume(now = Date.now()) {
    if (this.segmentStart !== null) return;
    this.segmentStart = now;
    this.segments.push({ from: now, base: this.accumulatedMs });
  }

  // A duration on the recording clock has no wall-clock deadline until capture resumes.
  deadline(elapsedMs) {
    return this.segmentStart === null ? null : this.segmentStart + elapsedMs - this.accumulatedMs;
  }

  elapsedMs(now = Date.now()) {
    return this.accumulatedMs + (this.segmentStart === null ? 0 : Math.max(0, now - this.segmentStart));
  }

  /** The recording's time at a moment that may lie before a pause (elapsedMs knows only the stretch that runs). */
  atMs(when) {
    let i = this.segments.length - 1;
    while (i > 0 && this.segments[i].from > when) i -= 1;
    if (i < 0) return 0;
    const { from, base } = this.segments[i];
    const end = i + 1 < this.segments.length ? this.segments[i + 1].base : this.elapsedMs(Math.max(when, from));
    return Math.min(end, base + Math.max(0, when - from));
  }
}

module.exports = {
  REMINDER_LEAD_MS,
  LATE_REMINDER_MS,
  QUIET_STOP_MS,
  KEEP_QUIET_MS,
  OVERTIME_MS,
  IDLE_ASK_MS,
  IDLE_STOP_MS,
  SLEEP_STOP_MS,
  INFO_ASK_MS,
  RECORDING_LIMITS_MIN,
  QUIET_STOP_CHOICES_MIN,
  DEFAULT_QUIET_STOP_MIN,
  askStopsAt,
  quietStopMsFor,
  DEFAULT_RECORDING_LIMIT_MIN,
  LIMIT_WARNING_MS,
  EXTEND_MS,
  normalizeUpcoming,
  activeUpcoming,
  mergeUpcoming,
  upcomingDoc,
  reminderKey,
  isReminderKey,
  dueReminders,
  matchEvent,
  endRules,
  limitMinutes,
  lengthText,
  limitName,
  limitStopAt,
  limitCheck,
  RecordingClock,
};
