'use strict';

/**
 * Pure timing rules: which reminders are due, and when a recording that may
 * have been forgotten asks a question or stops. Kept free of Electron and
 * I/O, so every rule can be tested with plain numbers.
 *
 * A recording nobody stops ends by these rules:
 *   1. Nobody heard for 5 minutes: "Meeting over?" (Stop / Keep recording).
 *      No answer and still quiet 2 minutes later: it stops and is saved.
 *      Before anyone has been heard in the recording (people still joining),
 *      it waits 15 minutes of silence to ask, and stops 5 minutes after that.
 *      Keep recording: no new question for 10 minutes.
 *   2. The other side was heard, then quiet for 15 minutes while you keep
 *      talking: asked once. This never stops anything by itself.
 *   3. A calendar meeting: after its scheduled end, the other side quiet for
 *      2 minutes asks "Meeting over?"; 30 minutes after the scheduled end it
 *      asks once even if people are talking. Neither stops by itself.
 *   4. Paused, or both sides muted, for 20 minutes: "Still need this
 *      recording?" (Stop / Keep). No answer 10 minutes later: it stops.
 *   5. The computer was asleep for 15 minutes or more: it stops on waking.
 *   6. A longest length, chosen in Settings (default 90 minutes). Five
 *      minutes before, a warning with Keep going, which adds 30 minutes, as
 *      often as wanted. It counts recording time: pauses are left out.
 * Silence only counts where the live transcript can hear: a side whose live
 * transcript is not running is never taken for a quiet side.
 */

const REMINDER_LEAD_MS = 2 * 60 * 1000; // spec: two minutes before the start
const LATE_REMINDER_MS = 5 * 60 * 1000; // still offer to record a meeting that began up to 5 min ago

const QUIET_ASK_MS = 5 * 60_000; // 1: nobody heard this long asks "Meeting over?"
const QUIET_STOP_MS = 2 * 60_000; // 1: unanswered and still quiet this much longer: stop
const WAITING_ASK_MS = 15 * 60_000; // 1, before anyone was heard in this recording: silence this long asks
const WAITING_STOP_MS = 5 * 60_000; // 1, before anyone was heard: unanswered and still quiet this much longer: stop
const QUIET_STOP_CHOICES_MIN = Object.freeze([1, 2, 5, 10, 0]); // 1: Settings' choices for QUIET_STOP_MS; 0: never (it only asks)
const DEFAULT_QUIET_STOP_MIN = 2;
const KEEP_QUIET_MS = 10 * 60_000; // 1 and 3: after Keep recording, no new "Meeting over?" this long
const THEM_QUIET_MS = 15 * 60_000; // 2: the other side quiet this long while you talk
const END_SILENCE_MS = 2 * 60_000; // 3: after the scheduled end, the other side quiet this long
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

/** Only http(s) meeting links are kept; anything else is dropped. */
function safeLink(link) {
  try {
    const u = new URL(link);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Events to remind about now: starting within the lead time, or begun a few minutes ago. */
function dueReminders(events, now, { leadMs = REMINDER_LEAD_MS, handled = new Set() } = {}) {
  return events.filter((e) => {
    if (handled.has(e.id)) return false;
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

/** Which question wins when two are due: one that can stop the recording comes before one that only asks. */
// 'audio': the capture program heard no sound at all (AUDIO_IDLE). It only asks; Call.md's own quiet rule may still replace it and stop.
const ASK_RANK = Object.freeze({ overtime: 1, them: 2, scheduled: 3, audio: 3.5, quiet: 4, idle: 5 });

const latest = (...times) => times.reduce((best, t) => (Number.isFinite(t) && t > best ? t : best), -Infinity);

/**
 * How long an unanswered "Meeting over?" waits before it stops the recording: the Settings choice (ms; 0 or
 * null: never, it only asks). Before anyone was heard it waits at least WAITING_STOP_MS: people may be joining.
 */
function quietStopFor(settingMs, waiting) {
  if (!(Number(settingMs) > 0)) return null;
  return waiting ? Math.max(Number(settingMs), WAITING_STOP_MS) : Number(settingMs);
}

/** When an open question stops the recording if nobody answers it (epoch ms), or null for one that only asks. */
function askStopsAt(ask, { lines = {}, quietStopMs = QUIET_STOP_MS } = {}) {
  if (!ask || !Number.isFinite(ask.at)) return null;
  if (ask.kind === 'idle') return ask.at + IDLE_STOP_MS;
  if (ask.kind !== 'quiet') return null;
  const ms = quietStopFor(quietStopMs, !Number.isFinite(lines.me) && !Number.isFinite(lines.them));
  return ms === null ? null : ask.at + ms;
}

/** Settings' choice in minutes, as ms for endRules (0: never). */
function quietStopMsFor(minutes) {
  const m = Number(minutes);
  return QUIET_STOP_CHOICES_MIN.includes(m) ? m * 60_000 : DEFAULT_QUIET_STOP_MIN * 60_000;
}

/**
 * Rules 1 to 4, checked every few seconds while a meeting records. Every
 * time is epoch ms. Returns one decision, or null:
 *   { ask: kind }               open this question (kind: quiet, scheduled, them, overtime, idle)
 *   { close: true, kept? }      the open question no longer applies; kept: 'scheduled' when it went unanswered
 *                               (rule 3 then waits 10 minutes before asking again)
 *   { stop: reason, waiting? }  stop and save (reason: 'ended' for rule 1, 'idle' for rule 4);
 *                               waiting: true when nobody was heard in the whole recording
 *
 *   now, startedAt, scheduledEnd   the calendar meeting's end, or null
 *   idleSince   paused or both sides muted since then, or null while a side can be heard
 *   lines       { me, them }: when the last line from each side came, or null
 *   opened      { any, them }: the last resume or unmute (of either side, of the other side)
 *   deaf        { me, them }: the last moment that side was unmuted but its live transcript was off, or null
 *   mutedAt     the last moment the other side was muted (quiet on purpose), or null
 *   ask         the question open now: { kind, at }, or null
 *   kept        { quiet, scheduled, idle }: when Keep recording was chosen (any question but rule 4's),
 *               when rule 3's question went unanswered, when Keep was chosen on rule 4's
 *   asked       { them, overtime }: the questions asked once already
 */
function endRules({ now, startedAt, scheduledEnd = null, idleSince = null, lines = {}, opened = {}, deaf = {}, mutedAt = null, ask = null, kept = {}, asked = {}, quietStopMs: quietSetting = QUIET_STOP_MS }) {
  const idle = Number.isFinite(idleSince);
  const scheduled = Number.isFinite(scheduledEnd);
  const recent = (t) => Number.isFinite(t) && now - t < KEEP_QUIET_MS;
  // Keep recording: no new question for ten minutes.
  const keptQuiet = recent(kept.quiet);
  // Rule 1 waits longer before the first words: people may still be joining.
  const waiting = !Number.isFinite(lines.me) && !Number.isFinite(lines.them);
  const quietAskMs = waiting ? WAITING_ASK_MS : QUIET_ASK_MS;
  const quietStopMs = quietStopFor(quietSetting, waiting);
  // Silence counts from the last line, resume, unmute or Keep, and from the last moment a side could not be heard.
  const nobodySince = latest(startedAt, lines.me, lines.them, opened.any, deaf.me, deaf.them, kept.quiet);
  // The other side muted is quiet on purpose, so it is "heard" while muted.
  const themSince = latest(startedAt, lines.them, opened.them, deaf.them, mutedAt);

  if (ask) {
    const age = now - ask.at;
    if (ask.kind === 'idle') {
      if (!idle) return { close: true };
      return age >= IDLE_STOP_MS ? { stop: 'idle' } : null;
    }
    if (idle) return { close: true };
    if (ask.kind === 'quiet') {
      if (nobodySince >= ask.at) return { close: true }; // someone spoke, or the transcript could not hear
      if (quietStopMs !== null && age >= quietStopMs) return waiting ? { stop: 'ended', waiting: true } : { stop: 'ended' };
    } else if (ask.kind === 'scheduled' || ask.kind === 'them') {
      if (themSince >= ask.at) return { close: true };
      if (age >= INFO_ASK_MS) return ask.kind === 'scheduled' ? { close: true, kept: 'scheduled' } : { close: true };
    } else if (ask.kind === 'overtime') {
      if (age >= INFO_ASK_MS) return { close: true };
    } else if (ask.kind === 'audio') {
      if (nobodySince >= ask.at) return { close: true }; // someone spoke
    } else {
      return { close: true };
    }
  }

  const can = (kind) => !ask || ASK_RANK[kind] > (ASK_RANK[ask.kind] || 0);
  if (idle) return can('idle') && now - latest(idleSince, kept.idle) >= IDLE_ASK_MS ? { ask: 'idle' } : null;
  if (keptQuiet) return null;
  if (can('quiet') && now - nobodySince >= quietAskMs) return { ask: 'quiet' };
  if (can('scheduled') && !recent(kept.scheduled) && scheduled && now >= scheduledEnd && now - themSince >= END_SILENCE_MS) return { ask: 'scheduled' };
  const youTalk = Number.isFinite(lines.me) && now - lines.me < QUIET_ASK_MS;
  if (can('them') && !asked.them && Number.isFinite(lines.them) && youTalk && now - themSince >= THEM_QUIET_MS) return { ask: 'them' };
  if (can('overtime') && !asked.overtime && scheduled && now >= scheduledEnd + OVERTIME_MS) return { ask: 'overtime' };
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
  }

  start(now = Date.now()) {
    this.accumulatedMs = 0;
    this.segmentStart = now;
  }

  pause(now = Date.now()) {
    if (this.segmentStart === null) return;
    this.accumulatedMs += Math.max(0, now - this.segmentStart);
    this.segmentStart = null;
  }

  resume(now = Date.now()) {
    if (this.segmentStart === null) this.segmentStart = now;
  }

  elapsedMs(now = Date.now()) {
    return this.accumulatedMs + (this.segmentStart === null ? 0 : Math.max(0, now - this.segmentStart));
  }
}

module.exports = {
  REMINDER_LEAD_MS,
  QUIET_ASK_MS,
  QUIET_STOP_MS,
  WAITING_ASK_MS,
  WAITING_STOP_MS,
  KEEP_QUIET_MS,
  THEM_QUIET_MS,
  END_SILENCE_MS,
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
  ASK_RANK,
  normalizeUpcoming,
  upcomingDoc,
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
