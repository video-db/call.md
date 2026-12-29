'use strict';

/**
 * Transcript events and their readable form.
 *
 * The recorder (never the model) owns events.jsonl, so a crashed or closed
 * Claude session cannot lose a word. Everything here is pure and is shared by
 * the recorder, the CLI and the monitor.
 *
 * Event lines (one JSON object per line, all carry t and ts in epoch ms):
 *   started    meeting_id, title, started_at
 *   transcript src ("me" | "them"), text, start, end (epoch ms)
 *   paused / resumed
 *   slept      from, to: the computer slept. slept_in_pause: the same during a pause, only for a place in the recording's file
 *              (play-time.js). Everything else goes by the pause
 *   nudge      kind, message
 *   alert      label, text, src
 *   notice     level, message
 *   account    status, console_url, message
 *   ended      reason, duration_sec
 *   exported   player_url, stream_url, and video_id (VideoDB's own export) or source "mix" (Call.md's mixed recording)
 *   export_failed reason
 */

const { CAPTURE_DOWN_NOTICE } = require('./mix');

const SPEAKER = { me: 'You', them: 'Them' };

/** VideoDB sends epoch milliseconds; accept seconds too, and fall back to arrival time. */
function toEpochMs(value, fallbackMs) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  if (n > 1e12) return Math.round(n);
  if (n > 1e9) return Math.round(n * 1000);
  return fallbackMs;
}

const isEpoch = (value) => Number.isFinite(Number(value)) && Number(value) > 1e9;

/** About how long it takes to say a line, at 150 words a minute (for lines that come without times). */
function spokenMs(text) {
  const n = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return Math.min(60_000, Math.max(500, Math.round((n / 2.5) * 1000)));
}

/**
 * Start and end in epoch ms. Lines without readable times, or with times
 * counted from the stream start, end when they arrived and keep their length
 * (or an estimate from the words), so talk time is not lost.
 */
function lineTimes(rawStart, rawEnd, text, nowMs) {
  if (isEpoch(rawEnd)) {
    const end = toEpochMs(rawEnd, nowMs);
    return { start: Math.min(toEpochMs(rawStart, end), end), end };
  }
  if (isEpoch(rawStart)) {
    const start = toEpochMs(rawStart, nowMs);
    return { start, end: Math.max(start, Math.min(nowMs, start + spokenMs(text))) };
  }
  const s = Number(rawStart);
  const e = Number(rawEnd);
  const given = Number.isFinite(s) && Number.isFinite(e) && e > s && e - s <= 600 ? Math.round((e - s) * 1000) : null;
  return { start: nowMs - (given ?? spokenMs(text)), end: nowMs };
}

/** Normalise one VideoDB websocket transcript message into a transcript event, or null. */
function transcriptEventFromMessage(msg, src, nowMs = Date.now()) {
  if (!msg || typeof msg !== 'object') return null;
  const channel = msg.channel || msg.type || msg.event_type;
  const data = (msg.data && typeof msg.data === 'object' ? msg.data : {}) || {};
  if (channel !== 'transcript' && typeof data.text !== 'string' && typeof msg.text !== 'string') return null;
  const isFinal = data.is_final ?? msg.is_final ?? msg.isFinal ?? false;
  if (isFinal !== true) return null;
  const text = String(data.text ?? msg.text ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const { start, end } = lineTimes(data.start ?? msg.start, data.end ?? msg.end, text, nowMs);
  const side = src === 'me' ? 'me' : 'them';
  // VideoDB's speaker label ("A", "B", …) on a final line from the other side, when labels are on.
  const spk = side === 'them' && typeof data.speaker === 'string' && /^[A-Z]{1,2}$/.test(data.speaker) ? data.speaker : null;
  return { t: 'transcript', ts: nowMs, src: side, text, start, end, ...(spk ? { spk } : {}) };
}

/** The words of a line without case or punctuation, for spotting a line sent twice. */
function lineWords(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Remembers the lines kept so far, so the same final line sent twice (a
 * resend after a reconnect, or a line fetched again from VideoDB) is kept
 * once. slackSec: how far apart two copies may start.
 */
class LineSet {
  constructor() {
    this.starts = new Map();
  }

  has(src, text, startSec, slackSec = 0.05) {
    const list = this.starts.get(`${src}|${lineWords(text)}`);
    return Boolean(list && list.some((s) => Math.abs(s - startSec) <= slackSec));
  }

  add(src, text, startSec) {
    const key = `${src}|${lineWords(text)}`;
    if (!this.starts.has(key)) this.starts.set(key, []);
    this.starts.get(key).push(startSec);
  }
}

/**
 * A caption for the floating controls from any transcript message, final or
 * still being spoken: { src, text, final }, or null.
 */
function captionFromMessage(msg, src) {
  if (!msg || typeof msg !== 'object') return null;
  const channel = msg.channel || msg.type || msg.event_type;
  const data = (msg.data && typeof msg.data === 'object' ? msg.data : {}) || {};
  if (channel !== 'transcript' && typeof data.text !== 'string' && typeof msg.text !== 'string') return null;
  if (channel === 'alert') return null;
  const text = String(data.text ?? msg.text ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const final = (data.is_final ?? msg.is_final ?? msg.isFinal ?? false) === true;
  return { src: src === 'me' ? 'me' : 'them', text: text.slice(0, 600), final };
}

/** Transcript segments with times in seconds from the meeting start, in spoken order. A line stored twice counts once. */
function segmentsFrom(events, startedAtMs) {
  const started = Number.isFinite(startedAtMs) ? startedAtMs : firstStart(events);
  const segments = [];
  const seen = new Set();
  events.forEach((e, index) => {
    if (!e || e.t !== 'transcript' || typeof e.text !== 'string') return;
    const startMs = toEpochMs(e.start, toEpochMs(e.ts, started));
    const endMs = Math.max(startMs, toEpochMs(e.end, startMs));
    const key = `${e.src === 'me' ? 'me' : 'them'}|${startMs}|${endMs}|${e.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    segments.push({
      src: e.src === 'me' ? 'me' : 'them',
      ...(e.src !== 'me' && e.who ? { who: e.who } : {}),
      text: e.text,
      start: Math.max(0, (startMs - started) / 1000),
      end: Math.max(0, (endMs - started) / 1000),
      index,
      ...(e.filled ? { filled: true } : {}),
    });
  });
  segments.sort((a, b) => a.start - b.start || a.index - b.index);
  // Speaker names: a labelled line from the other side carries its person's name ("Priya", or "Speaker A").
  if (segments.some((x) => x.who)) {
    const SP = require('./speakers');
    const people = SP.fromEvents(events);
    for (const x of segments) {
      if (!x.who) continue;
      const p = people.byKey[x.who];
      // person: one id for a name across runs (Priya before and after a pause), else the run and letter.
      Object.assign(x, { name: SP.displayName(people, x.who), shade: SP.shadeOf(people, x.who), person: p && p.name ? `n:${p.name.toLowerCase()}` : `k:${x.who}` });
    }
  }
  return segments;
}

function firstStart(events) {
  const started = events.find((e) => e && e.t === 'started');
  if (started) {
    const ms = Date.parse(started.started_at);
    if (Number.isFinite(ms)) return ms;
    if (Number.isFinite(started.ts)) return started.ts;
  }
  const first = events.find((e) => e && e.t === 'transcript');
  return first ? toEpochMs(first.start, first.ts || Date.now()) : Date.now();
}

/** 75 -> "01:15"; 3725 -> "1:02:05". */
function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

/** Call.md's duration style: "42m 10s", "5m", "40s". */
function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m === 0) return `${s}s`;
  if (s === 0) return `${m}m`;
  return `${m}m ${s}s`;
}

/** Parse "12:30", "1:02:05", "90", "90s", "2m", "1m30s" into seconds. */
function parseClock(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  const text = String(value || '').trim().toLowerCase();
  if (!text) return NaN;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^\d+(:\d{1,2}){1,2}$/.test(text)) {
    return text.split(':').map(Number).reduce((acc, part) => acc * 60 + part, 0);
  }
  const units = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/.exec(text.replace(/\s+/g, ''));
  if (units && (units[1] || units[2] || units[3])) {
    return Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0);
  }
  return NaN;
}

/** One line per segment, the way Call.md writes transcript.md. */
function renderTranscriptMarkdown({ title, startedAt, durationSec, live = false }, segments, now = new Date()) {
  const date = startedAt ? new Date(startedAt) : now;
  const lines = [`# Transcript: ${title || 'Meeting'}`, ''];
  lines.push(`**Date:** ${isoDate(date)}`);
  lines.push(`**Duration:** ${formatDuration(durationSec || 0)}${live ? ' (recording)' : ''}`);
  if (live) lines.push('', '*Live: this file is rewritten every few seconds while the meeting is recorded.*');
  lines.push('', '---', '');
  if (segments.length === 0) {
    lines.push('*No transcript yet*', '');
  } else {
    for (const s of segments) {
      lines.push(`**[${formatClock(s.start)}] ${s.name || SPEAKER[s.src]}:** ${s.text}`, '');
    }
  }
  lines.push('---');
  lines.push(live ? `*Updated ${now.toISOString()}*` : `*Exported on ${now.toISOString()}*`);
  lines.push('');
  return lines.join('\n');
}

/** Compact plain lines for the model: "[12:03] Them: ...". */
function renderPlainLines(segments) {
  return segments.map((s) => `[${formatClock(s.start)}] ${s.name || SPEAKER[s.src]}: ${s.text}`);
}

function isoDate(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/**
 * Stretches (epoch ms) when nothing was captured: paused, both sides muted,
 * or the computer asleep ("slept" events). Pausing and muting both sides
 * send the same command to the capture (every track paused), so the
 * recording treats them alike. Read in file order, so a clock that stepped
 * back does not cut the scan short. An open stretch runs to endMs.
 */
function silentSpans(events, endMs = Infinity) {
  const spans = [];
  const slept = [];
  let paused = false;
  const muted = { me: false, them: false };
  let from = null;
  for (const e of events) {
    if (!e || !Number.isFinite(e.ts)) continue;
    if (e.t === 'slept' && Number.isFinite(e.from) && Number.isFinite(e.to) && e.to > e.from) {
      slept.push({ from: e.from, to: Math.min(e.to, endMs) });
      continue;
    }
    if (e.t === 'paused') paused = true;
    else if (e.t === 'resumed') paused = false;
    else if (e.t === 'muted' && (e.src === 'me' || e.src === 'them')) muted[e.src] = Boolean(e.muted);
    else if (e.t === 'ended') break;
    else continue;
    const silent = paused || (muted.me && muted.them);
    if (silent && from === null) from = e.ts;
    if (!silent && from !== null) {
      if (e.ts > from) spans.push({ from, to: e.ts });
      from = null;
    }
  }
  if (from !== null && endMs > from) spans.push({ from, to: endMs });
  // A sleep is silent too; merge it with any stretch it overlaps, so no second counts twice.
  const all = [...spans, ...slept.filter((x) => x.to > x.from)].sort((a, b) => a.from - b.from);
  const merged = [];
  for (const span of all) {
    const last = merged[merged.length - 1];
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push({ ...span });
  }
  return merged;
}

/**
 * Seconds of recording that fall before a wall-clock offset, leaving out
 * paused stretches and stretches with both sides muted (no audio is captured
 * then). Used to turn a transcript timestamp into a position in VideoDB's
 * own export of a recording. Call.md's mixed recording runs on the review
 * page's clock instead (mix.js recordingClock).
 */
function recordingOffset(events, startedAtMs, wallSeconds) {
  const target = startedAtMs + wallSeconds * 1000;
  let silent = 0;
  for (const span of silentSpans(events, target)) {
    silent += Math.max(0, Math.min(span.to, target) - Math.max(span.from, startedAtMs));
  }
  return Math.max(0, wallSeconds - silent / 1000);
}

// ---------------------------------------------------------- the call's first seconds

const HEAD_MIN_SEC = 2; // a live transcript that began this soon after the start leaves nothing worth filling
const HEAD_CUT_SEC = 0.5; // the filled lines stop this far before the first live line (the two clocks differ by a moment)
const HEAD_GAP_SEC = 1.2; // a silence this long ends a filled line
const HEAD_LINE_WORDS = 30;
const HEAD_MATCH_WORDS = 60; // how many opening words of the live transcript the boundary is compared with

/** Words as they are compared at the boundary: no case, no punctuation. */
const plainWord = (w) => String(w || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Seconds from the start to the first live line, when the live transcript began late enough to have missed the
 * first seconds of the call; null when there is nothing to fill (no live line at all, it began at once, or the
 * recording was paused or the computer asleep before it, which would shift the recording's clock against the wall's).
 */
function headGap(events, startedAtMs) {
  const live = segmentsFrom(events, startedAtMs).filter((x) => !x.filled);
  if (!live.length) return null;
  const first = Math.min(...live.map((x) => x.start));
  if (!(first >= HEAD_MIN_SEC)) return null;
  const firstMs = startedAtMs + first * 1000;
  const unsteady = events.some((e) => e && ((e.t === 'paused' && e.ts < firstMs) || (e.t === 'slept' && e.from < firstMs)));
  return unsteady || bothMutedBefore(events, firstMs) ? null : first;
}

/**
 * Whether both sides were muted at once before a time: nothing is sent then, and the recording leaves that stretch
 * out, so its clock no longer matches the call's. One side muted alone does not move it.
 */
function bothMutedBefore(events, beforeMs) {
  const muted = { me: false, them: false };
  const marks = events.filter((e) => e && e.t === 'muted' && (e.src === 'me' || e.src === 'them') && Number.isFinite(e.ts) && e.ts < beforeMs).sort((a, b) => a.ts - b.ts);
  for (const e of marks) {
    muted[e.src] = e.muted === true;
    if (muted.me && muted.them) return true;
  }
  return false;
}

/**
 * Transcript events for the seconds a call said before its live transcript began, from the words VideoDB indexed
 * from the recording (the same words, no new request): [{ t: 'transcript', src, text, start, end, ts, filled: true }],
 * times in epoch ms. words: [{ word, start, end }] in seconds of the recording. The words of the first live lines
 * that the recording's clock still reaches are dropped, so a line is never said twice. The recording does not say
 * who spoke, so a filled line belongs to the other side.
 */
function headLines(words, events, startedAtMs) {
  const first = headGap(events, startedAtMs);
  if (first === null || !Array.isArray(words)) return [];
  let head = words
    .filter((w) => w && typeof w.word === 'string' && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end)))
    .map((w) => ({ word: w.word.trim(), start: Number(w.start), end: Number(w.end), ...(typeof w.speaker === 'string' && w.speaker ? { speaker: w.speaker } : {}) }))
    .filter((w) => plainWord(w.word) && w.start < first - HEAD_CUT_SEC)
    .sort((a, b) => a.start - b.start);
  // Words the live transcript has too: the end of the head that is the start of the first live lines.
  const live = segmentsFrom(events, startedAtMs).filter((x) => !x.filled);
  const liveWords = live.flatMap((x) => String(x.text).split(/\s+/).map(plainWord).filter(Boolean)).slice(0, HEAD_MATCH_WORDS);
  const headWords = head.map((w) => plainWord(w.word));
  for (let k = Math.min(headWords.length, liveWords.length); k >= 2; k -= 1) {
    if (headWords.slice(-k).every((w, i) => w === liveWords[i])) {
      head = head.slice(0, head.length - k);
      break;
    }
  }
  const lines = [];
  let line = [];
  const close = () => {
    if (!line.length) return;
    const startMs = Math.round(startedAtMs + line[0].start * 1000);
    const endMs = Math.max(startMs, Math.round(startedAtMs + line[line.length - 1].end * 1000));
    lines.push({ t: 'transcript', ts: endMs, src: 'them', text: line.map((w) => w.word).join(' '), start: startMs, end: endMs, filled: true });
    line = [];
  };
  for (const w of head) {
    // A new line after a silence, a long run, or when the index says another voice speaks (the words stay "the other side's").
    const last = line[line.length - 1];
    if (last && (w.start - last.end >= HEAD_GAP_SEC || line.length >= HEAD_LINE_WORDS || (w.speaker && last.speaker && w.speaker !== last.speaker))) close();
    line.push(w);
    if (/[.?!]$/.test(w.word)) close();
  }
  close();
  return lines;
}

const LATE_FILE_SEC = 2; // a file this much shorter than its call may have begun after it

/**
 * Whether the recording begins with the call, as far as what is saved can say. A capture that began again during the
 * call began a new file, and the longest file is the one sent: its first words are from the middle of the call, and
 * can be from a side that was muted. Not known counts as no; only VideoDB's own export (no source) may come without a
 * length. info: the call's info.json.
 */
function beginsWithCall(events, info) {
  const exp = (info && info.export) || {};
  if (exp.source === 'mix') return true; // placed on the call's own clock (mix.js)
  const again = events.some((e) => e && (
    (e.t === 'notice' && e.message === CAPTURE_DOWN_NOTICE) || // the capture ended by itself, and was started again
    e.t === 'unrecorded' || // a stretch of the call its file does not have
    (e.t === 'ended' && e.reason === 'interrupted'))); // Call.md was cut off: the last events can be missing
  if (again) return false;
  // Pauses stay in the file as silence, so a whole one is never shorter than the call.
  const [file, call] = [exp.length_sec, info && info.duration_sec];
  if (!Number.isFinite(file) || !Number.isFinite(call)) return exp.source !== 'file'; // a file's are always saved
  return file + LATE_FILE_SEC >= call;
}

module.exports = {
  beginsWithCall,
  headGap,
  headLines,
  captionFromMessage,
  SPEAKER,
  toEpochMs,
  lineTimes,
  spokenMs,
  transcriptEventFromMessage,
  lineWords,
  LineSet,
  silentSpans,
  segmentsFrom,
  formatClock,
  formatDuration,
  parseClock,
  renderTranscriptMarkdown,
  renderPlainLines,
  isoDate,
  recordingOffset,
};
