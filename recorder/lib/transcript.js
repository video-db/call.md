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
 *   muted      src, muted
 *   quiet      nothing happened for a while: it proves that no mute or pause before it was lost (unsureFrom). Shown nowhere
 *   nudge      kind, message
 *   alert      label, text, src
 *   notice     level, message
 *   account    status, console_url, message
 *   ended      reason, duration_sec
 *              A mark or ended with kept: true came into the log at the next launch, from call-marks.js: others can be missing
 *   exported   player_url, stream_url, and video_id (VideoDB's own export) or source "mix" (Call.md's mixed recording)
 *   export_failed reason
 */

const { CAPTURE_DOWN_NOTICE } = require('./mix');

const SPEAKER = { me: 'You', them: 'Them' };
/** The name on a line filled in after the call when nobody can say who spoke (event 'unnamed'). */
const UNNAMED = 'Unknown speaker';
/** Who a line is from, as a person or a model reads it. */
const speakerOf = (line) => (line.unnamed ? UNNAMED : line.name || SPEAKER[line.src]);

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

/**
 * Every line of the call to show or read, in order: segmentsFrom's, and the ones whose speaker isn't known, as
 * { src: null, unnamed: true, text, start, end, index, filled: true }. Those are an event of their own ('unnamed'), so
 * whatever does not ask for them (talk time, pace, the coach's numbers, speaker names, an earlier Call.md) leaves them
 * out, and never takes them for You or Them.
 */
function linesFrom(events, startedAtMs) {
  const started = Number.isFinite(startedAtMs) ? startedAtMs : firstStart(events);
  const unnamed = [];
  const seen = new Set();
  events.forEach((e, index) => {
    if (!e || e.t !== 'unnamed' || typeof e.text !== 'string' || !Number.isFinite(e.start)) return;
    const key = `${e.start}|${e.end}|${e.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    const start = Math.max(0, (e.start - started) / 1000);
    unnamed.push({ src: null, unnamed: true, text: e.text, start, end: Math.max(start, (e.end - started) / 1000 || 0), index, filled: true });
  });
  const segments = segmentsFrom(events, startedAtMs);
  return unnamed.length ? [...segments, ...unnamed].sort((a, b) => a.start - b.start || a.index - b.index) : segments;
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
      lines.push(`**[${formatClock(s.start)}] ${speakerOf(s)}:** ${s.text}`, '');
    }
  }
  lines.push('---');
  lines.push(live ? `*Updated ${now.toISOString()}*` : `*Exported on ${now.toISOString()}*`);
  lines.push('');
  return lines.join('\n');
}

/** Compact plain lines for the model: "[12:03] Them: ...". */
function renderPlainLines(segments) {
  return segments.map((s) => `[${formatClock(s.start)}] ${speakerOf(s)}: ${s.text}`);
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

/** The same stretches in seconds of the call: [[from, to]]. */
const silentSeconds = (events, startedAtMs) => silentSpans(events).map((x) => [(x.from - startedAtMs) / 1000, (x.to - startedAtMs) / 1000]);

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

/**
 * Whether a line VideoDB stored of a side was said while the side was muted or the call paused: a test for { start, end } in
 * epoch ms. Words said then must not come into the transcript, even if a moment of that sound did reach VideoDB.
 *
 * Only a line wholly inside counts. VideoDB times a line up to 1 s later than it was said, so one that seems to begin and
 * end within edgeMs of the mute may have been said before it, and is kept. A sleep doesn't count: times are not sure around it.
 */
function saidWhileMuted(events, side, edgeMs) {
  const spans = offSpans(events, side);
  return (line) => spans.some(([a, b]) => line.start >= a && line.end > a + edgeMs && line.end <= b);
}

/** When a side was muted or the call paused, by the marks in the log: [[from, to]] in epoch ms, an open one to Infinity. */
function offSpans(events, side) {
  const spans = [];
  let muted = false;
  let paused = false;
  let from = null;
  for (const e of events) {
    if (!e || !Number.isFinite(e.ts)) continue;
    if (e.t === 'muted' && e.src === side) muted = Boolean(e.muted);
    else if (e.t === 'paused' || e.t === 'resumed') paused = e.t === 'paused';
    else continue;
    if ((muted || paused) && from === null) from = e.ts;
    if (!muted && !paused && from !== null) {
      spans.push([from, e.ts]);
      from = null;
    }
  }
  if (from !== null) spans.push([from, Infinity]);
  return spans;
}

/**
 * From when on nobody can say whether a side was muted or the call paused (epoch ms), for a call that has ended. Infinity
 * when its log is whole: the recorder writes every line in the order it happened and "ended" last.
 *
 * A crash can lose the last lines, and a mute can be one of them. What is certain ends with the last line in the log, by its
 * place there: with a clock that was set back, an earlier line can have a later time. Whatever was said after it counts as
 * muted for both sides, without any tolerance, and is never added. Lines added after the call prove nothing.
 *
 * Words have VideoDB's times and the log has this computer's. No line comes before it was said, so the shortest way a live
 * line took says how far this clock can be ahead at most. The cut is earlier by that much.
 *
 * A Stop whose last lines never reached the log has all its marks from call-marks.js. That is enough for the lines VideoDB
 * stored. For words from the recording (recorded) it stays a crash: what says where they belong can be among the lost lines.
 *
 * A log in which something can't be read, or is missing, ends for this at the last whole line before that place, whatever
 * comes later (log-lines.js: events.unsure).
 *
 * Only for words that would be added. The call's length, its recording's clock and its muted stretches stay as they are.
 */
function unsureFrom(events, { recorded = false } = {}) {
  if (events.unsure === undefined && events.some((e) => e?.t === 'ended' && e.reason !== 'interrupted' && !(recorded && e.kept))) return Infinity;
  const end = events.findIndex((e) => e?.t === 'ended');
  const written = (end < 0 ? events : events.slice(0, end)).slice(0, events.unsure).filter((e) => !e?.kept && (end >= 0 || (!e?.backfill && !e?.filled)));
  const last = written.at(-1)?.ts;
  if (!Number.isFinite(last)) return -Infinity;
  const ahead = written.reduce((least, e) => (e?.t === 'transcript' && !e.backfill && Number.isFinite(e.ts - e.end) ? Math.min(least, e.ts - e.end) : least), Infinity);
  return last - (ahead < Infinity ? Math.max(0, ahead) : 0);
}

/**
 * For a call that has ended: whether a line VideoDB stored of a side must not come into it, as a test for { start, end } in
 * epoch ms. As saidWhileMuted, unless the call was cut off: then no line is added that reaches into a muted or paused time, or
 * past unsureFrom.
 */
function mustStayOut(events, side, edgeMs, source) {
  const until = unsureFrom(events, source);
  if (until === Infinity) return saidWhileMuted(events, side, edgeMs);
  const off = offSpans(events, side);
  return (line) => !(line.end <= until) || off.some(([a, b]) => line.end > a && line.start < b);
}

/** The words that may be filled in. They carry no side, so in a call that was cut off the marks of both sides count for each. */
function certainWords(words, events, startedAtMs) {
  const recorded = { recorded: true };
  if (unsureFrom(events, recorded) === Infinity || !Array.isArray(words)) return words;
  const out = ['me', 'them'].map((side) => mustStayOut(events, side, 0, recorded));
  return words.filter((w) => !out.some((stays) => stays({ start: startedAtMs + Number(w?.start) * 1000, end: startedAtMs + Number(w?.end) * 1000 })));
}

// ---------------------------------------------------------- the call's first seconds

const HEAD_MIN_SEC = 2; // a live transcript that began this soon after the start leaves nothing worth filling
const HEAD_CUT_SEC = 0.5; // the filled lines stop this far before the first live line (the two clocks differ by a moment)
const WORD_MAX_SEC = 3; // a longer "word" of the index is several it could not tell apart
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
 * that the recording's clock still reaches are dropped, so a line is never said twice. A "word" too long to be
 * one is left out: its text is a guess, and its line would run over the live ones.
 *
 * The recording is one mix of both sides. A line gets a side only on evidence: the other side was muted or not recorded all
 * that time, or the voice the index hears is known from the rest of the call (voiceSides). Any other line is unnamed.
 * A generator that yields between short pieces of work, as gapSteps does. headLines does it in one go.
 */
function* headSteps(words, events, startedAtMs) {
  const first = headGap(events, startedAtMs);
  if (first === null || !Array.isArray(words)) return [];
  let head = words
    .filter((w) => w && typeof w.word === 'string' && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end)))
    .map((w) => ({ word: w.word.trim(), start: Number(w.start), end: Number(w.end), ...(typeof w.speaker === 'string' && w.speaker ? { speaker: w.speaker } : {}) }))
    .filter((w) => plainWord(w.word) && w.start < first - HEAD_CUT_SEC && w.end - w.start <= WORD_MAX_SEC)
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
  if (!head.length) return [];
  const only = lonelySide(events, startedAtMs, head[0].start, first);
  if (only) return filledLines(head, only, startedAtMs);
  yield;
  const voices = yield* voiceSides(words.filter((w) => w && w.speaker && w.end - w.start <= WORD_MAX_SEC), live, missedSpans(events, startedAtMs), silentSeconds(events, startedAtMs));
  // A word the index gave no voice belongs to the voice it stands in the middle of.
  const voiceAt = (i) => {
    if (head[i].speaker) return head[i].speaker;
    const before = head.slice(0, i).reverse().find((w) => w.speaker)?.speaker;
    return before && before === head.slice(i + 1).find((w) => w.speaker)?.speaker ? before : null;
  };
  const lines = [];
  let run = [];
  let side = null;
  for (let i = 0; i < head.length; i += 1) {
    const now = voices[voiceAt(i)] || null;
    if (run.length && now !== side) {
      lines.push(...filledLines(run, side, startedAtMs));
      run = [];
    }
    side = now;
    run.push(head[i]);
  }
  return [...lines, ...filledLines(run, side, startedAtMs)];
}

const headLines = (...args) => inOneGo(headSteps(...args));

/** The side that alone can have been heard from one second of the call to another, the other one being muted or not recorded all that time. Or null. */
function lonelySide(events, startedAtMs, from, to) {
  const heard = ['me', 'them'].filter((side) => {
    let off = false;
    for (const e of events) {
      if (!e || e.t !== 'muted' || e.src !== side || !Number.isFinite(e.ts) || e.ts >= startedAtMs + to * 1000) continue;
      // A side left out at the start has its mark a moment after the first sound.
      off = e.muted === true && (off || e.ts <= startedAtMs + from * 1000 || e.reason === 'permission' || e.reason === 'device');
    }
    return !off;
  });
  return heard.length === 1 ? heard[0] : null;
}

const UNNAMED_GAP_SEC = 2; // a silence this long ends an unnamed line, once its sentence is over
const UNNAMED_BREAK_SEC = 10; // and this long in any case: a line has one time, and its later words would stand at the wrong one
const UNNAMED_LINE_WORDS = 30; // from here an unnamed line ends with its sentence
const UNNAMED_MAX_WORDS = 45; // and here in any case, as in a transcript without punctuation
/** The end of a sentence, in the scripts VideoDB transcribes: with a closing quote or bracket after it too. */
const SENTENCE_END = /[.?!…।॥؟۔。？！]["'”’»)\]]*$/;

/**
 * Words of one side as filled-in transcript events: a new line after a sentence, a silence or a long run, or when the
 * index says another voice speaks (the side stays the same). Without a side (src null) they are unnamed ones, each shown
 * by itself, so a break there reads as someone else: only another voice, or a silence or a long run after a sentence,
 * begins a new one. Without punctuation that leaves another voice, UNNAMED_BREAK_SEC and UNNAMED_MAX_WORDS.
 */
function filledLines(words, src, startedAtMs) {
  const lines = [];
  let line = [];
  let voice = null; // the last voice the index gave a word of this line: some words have none
  const close = () => {
    if (!line.length) return;
    const startMs = Math.round(startedAtMs + line[0].start * 1000);
    const endMs = Math.max(startMs, Math.round(startedAtMs + line[line.length - 1].end * 1000));
    lines.push({ ...(src ? { t: 'transcript', ts: endMs, src } : { t: 'unnamed', ts: endMs }), text: line.map((w) => w.word).join(' '), start: startMs, end: endMs, filled: true });
    line = [];
    voice = null;
  };
  const ends = (last, w) => {
    const silence = w.start - last.end;
    if (src) return silence >= HEAD_GAP_SEC || line.length >= HEAD_LINE_WORDS || (w.speaker && last.speaker && w.speaker !== last.speaker) || /[.?!]$/.test(last.word);
    if (w.speaker && voice && w.speaker !== voice) return true;
    return silence >= UNNAMED_BREAK_SEC || line.length >= UNNAMED_MAX_WORDS || (SENTENCE_END.test(last.word) && (silence >= UNNAMED_GAP_SEC || line.length >= UNNAMED_LINE_WORDS));
  };
  for (const w of words) {
    if (line.length && ends(line[line.length - 1], w)) close();
    line.push(w);
    voice = w.speaker || voice;
  }
  close();
  return lines;
}

// ------------------------------------------------- lines the live transcript missed

const GAP_TURN_SEC = 20; // the turn a side was in when live was lost is missing too: back to its last line, at most this far
const GAP_FREE_SEC = 2; // a stretch the other side's live lines fill but for this much has no room for a missed line
const GAP_EDGE_SEC = 1.5; // a live line this near the filled words can have some of them too
const GAP_PAD_SEC = 0.6; // a live line can begin this much after its first word in the index, or end before its last
const ANCHOR_WORDS = 3; // a live line is found again in the index by its first and its last words, this many of each
const ANCHOR_SLACK = 2; // and by as many words in all, give or take these
const ANCHOR_LINES = 3; // so many live lines before and after a gap give the clock
const ANCHOR_TRIES = 12; // looked for among this many, the nearest first: live and the index can write a line differently
const ANCHOR_SEC = 15; // this far around their time
const ANCHOR_AGREE_SEC = 1; // the lines before and after a gap must give the same clock
const STEP_WORDS = 2000; // so many words at a time, then others get their turn (gapSteps)
const VOICE_WORDS = 8; // a voice of the index is known to be a side by this many words
const VOICE_SHARE = 0.95; // this share of them on that side: a voice mixed up more often would put lines under the wrong name

/** Spans in order, those that touch as one. */
function merged(spans) {
  const all = [];
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    const last = all[all.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else all.push([a, b]);
  }
  return all;
}

/** A word of the index as it is compared, worked out when first needed: a long call has tens of thousands. */
const plainOf = (w) => (w.plain ??= plainWord(w.word));

/** The first place in a sorted list where at(item) is t or more. */
function firstFrom(list, t, at) {
  let [lo, hi] = [0, list.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at(list[mid]) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Whether a time is inside one of the spans, as a function: a long call asks it for every word, so the spans are not gone through each time. */
function insideOf(spans, pad = 0) {
  const all = merged(spans.map(([a, b]) => [a - pad, b + pad]));
  return (t) => {
    const next = all[firstFrom(all, t, (x) => x[1])];
    return Boolean(next && next[0] <= t);
  };
}

/** [[from, to]] without the stretches in cuts. */
function without(spans, cuts) {
  let left = spans;
  const [from, to] = [Math.min(...spans.map((x) => x[0])), Math.max(...spans.map((x) => x[1]))];
  for (const [c, d] of cuts) if (d > from && c < to) left = left.flatMap(([a, b]) => (d <= a || c >= b ? [[a, b]] : [[a, c], [d, b]].filter(([x, y]) => y > x)));
  return left;
}

/**
 * The seconds of the call the live transcript missed: { me: [[from, to]], them: [[from, to]], both: [[from, to]] }: where
 * only my side or only the other side was missing, and where that isn't certain. From the recorder's own notes (live_gap)
 * only, without what live lines cover after all, and without the time a side was muted or nothing was recorded. What comes
 * before the first live line is the head's (headLines).
 *
 * A stretch is one side's only where the other side was certainly not missing: it is noted as heard then (other_on) or was
 * muted. A loss of the other side counts from its last line or 20 s before, since a line it was in the middle of
 * never came; and where the two losses overlap, from the earlier one's beginning. One too short to be noted shows as an end
 * of other_on, and counts the same.
 *
 * VideoDB can stop sending a side's lines without a sign, so being heard is certain only up to that side's last line in the
 * same run of its transcript (a mute, a pause or a loss ends a run): what is said after it could be theirs, and lost too.
 */
function missedSpans(events, startedAtMs) {
  const spans = { me: [], them: [], both: [] };
  const gaps = events.filter((e) => e && e.t === 'live_gap' && (e.src === 'me' || e.src === 'them') && Number.isFinite(e.from) && Number.isFinite(e.to) && e.to > e.from);
  if (!gaps.length) return spans;
  const sec = (ms) => (ms - startedAtMs) / 1000;
  const live = segmentsFrom(events, startedAtMs).filter((x) => !x.filled);
  if (!live.length) return spans;
  const first = Math.min(...live.map((x) => x.start));
  const silent = silentSeconds(events, startedAtMs);
  const lines = { me: [], them: [] };
  for (const x of live) lines[x.src].push([x.start, x.end]);
  const muted = { me: [], them: [] };
  const lost = { me: [], them: [] };
  const heard = { me: [], them: [] };
  const short = { me: [], them: [] };
  const halts = events.filter((e) => e && (e.t === 'paused' || e.t === 'resumed') && Number.isFinite(e.ts)).map((e) => sec(e.ts));
  for (const side of ['me', 'them']) {
    const lastLine = (from) => lines[side].filter(([a]) => a < from).reduce((t, [, b]) => Math.max(t, b), -Infinity);
    let since = null;
    for (const e of events) {
      if (!e || e.t !== 'muted' || e.src !== side || !Number.isFinite(e.ts)) continue;
      if (e.muted && since === null) since = sec(e.ts);
      if (!e.muted && since !== null) {
        muted[side].push([since, sec(e.ts)]);
        since = null;
      }
    }
    if (since !== null) muted[side].push([since, Infinity]);
    const ends = [...halts, ...silent.map(([a]) => a), ...muted[side].map(([a]) => a), ...gaps.filter((g) => g.src === side).map((g) => sec(g.from))];
    /** The end of the last line this side said in the run that goes on at a time. */
    const lastOfRun = (t, over) => lastLine(over ? t : Math.min(...ends.filter((x) => x >= t), Infinity));
    for (const g of gaps) {
      if (g.src !== side) {
        for (const x of Array.isArray(g.other_on) ? g.other_on : []) {
          if (!Array.isArray(x) || !Number.isFinite(x[0]) || !(x[1] > x[0])) continue;
          const end = sec(x[1]);
          // Heard again in the middle of a word or two: live does not have them.
          const start = sec(x[0]) + (x[0] > g.from - GAP_TURN_SEC * 1000 ? GAP_EDGE_SEC : 0);
          const sure = g.other_absent === true ? end : Math.min(end, lastOfRun(end, x[1] < g.to)); // not recorded: it says nothing
          if (sure > start) heard[side].push([start, sure]);
          if (x[1] < g.to && !muted[side].some(([a, b]) => a <= end && end <= b)) short[side].push({ from: end, to: end, last: lastLine(end) });
        }
        continue;
      }
      const from = sec(g.from);
      const last = lastLine(from);
      lost[side].push({ from, to: sec(g.to), last, start: Math.max(first, last < from && from - last <= GAP_TURN_SEC ? last : from) });
    }
    const wanted = lost[side].filter((g) => g.to > g.start).map((g) => [g.start, g.to]);
    spans[side] = without(without(without(merged(wanted), lines[side]), muted[side]), silent);
  }
  const length = (list) => list.reduce((n, [a, b]) => n + b - a, 0);
  const named = {};
  const unsure = [];
  for (const [side, other] of [['me', 'them'], ['them', 'me']]) {
    const doubt = [...lost[other], ...short[other]].map((g) => {
      const early = g.from - GAP_TURN_SEC;
      return [Math.max(g.last, Math.min(early, ...lost[side].filter((o) => o.start < g.to && o.to > early).map((o) => o.start))), g.to];
    });
    const known = merged([...without(merged(heard[other]), doubt), ...muted[other]]);
    const rest = without(spans[side], known);
    unsure.push(...rest);
    named[side] = without(spans[side], rest).filter((span) => length(without([span], lines[other])) >= GAP_FREE_SEC);
  }
  const both = without(without(merged(unsure), lines.me), lines.them).filter(([a, b]) => b - a >= 1);
  return { ...named, both };
}

/** Whether a loss of the live transcript was noted during the call. */
const noted = (events) => events.some((e) => e && e.t === 'live_gap');

/**
 * Whether the live transcript missed lines that the finished recording can give back: only the file from this computer
 * has them (a recording made from VideoDB's live streams lost the same sound), and only if it is the whole call.
 */
function missedLines(events, info, startedAtMs) {
  const file = info?.export?.source ? info.export.source === 'file' : info?.capture_local === true;
  if (!file || !noted(events) || restarted(events)) return false;
  const spans = missedSpans(events, startedAtMs);
  return spans.me.length + spans.them.length + spans.both.length > 0;
}

/**
 * How far the index's clock is from the call's at a live line, or null when the line is not found there exactly once.
 * It is found by its first and last words with about as many words between them as it has. Compared at its middle:
 * a live line begins and ends up to a second outside its words, on both sides alike.
 */
function lineOffset(line, words) {
  const said = String(line.text).split(/\s+/).map(plainWord).filter(Boolean);
  if (said.length < ANCHOR_WORDS) return null;
  const near = [];
  for (let i = firstFrom(words, line.start - ANCHOR_SEC - WORD_MAX_SEC, (w) => w.start); i < words.length && words[i].start <= line.end + ANCHOR_SEC; i += 1) {
    if (words[i].end >= line.start - ANCHOR_SEC && plainOf(words[i])) near.push(words[i]);
  }
  const find = (part) => near.flatMap((_, i) => (part.every((w, k) => near[i + k]?.plain === w) ? [i] : []));
  const tails = find(said.slice(-ANCHOR_WORDS)).map((i) => i + ANCHOR_WORDS - 1);
  const found = find(said.slice(0, ANCHOR_WORDS)).flatMap((a) => tails.filter((b) => Math.abs(b - a + 1 - said.length) <= ANCHOR_SLACK).map((b) => [a, b]));
  if (found.length !== 1) return null;
  const [a, b] = found[0];
  return (near[a].start + near[b].end) / 2 - (line.start + line.end) / 2;
}

const NO_CLOCK = { none: 'no live line near it was found in the index', differ: 'the lines before and after it give different clocks', moved: 'the recording stood still on the way to the line found' };

/**
 * The index's clock against the call's in one missed stretch: { offset }, or { why } when it can't be told, and then
 * nothing is filled in there. The live lines before and after it are looked up in the index; when they give different
 * clocks nothing is guessed. With lines found on one side only, the clock counts as steady as long as nothing on the way (a
 * pause, sleep) can have moved it. With none found nothing says that the clocks agree.
 */
function clockAt([from, to], live, words, silent) {
  const found = (lines) => {
    const list = [];
    for (const line of lines) {
      const offset = lineOffset(line, words);
      if (offset !== null) list.push({ line, offset });
      if (list.length === ANCHOR_LINES) break;
    }
    return list;
  };
  const middle = (list) => list.map((x) => x.offset).sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const before = found(live.filter((x) => x.end <= from + 1).slice(-ANCHOR_TRIES).reverse());
  const after = found(live.filter((x) => x.start >= to - 1).slice(0, ANCHOR_TRIES));
  const steady = (a, b) => !silent.some(([c, d]) => c < b && d > a);
  if (before.length && after.length) return Math.abs(middle(before) - middle(after)) <= ANCHOR_AGREE_SEC ? { offset: (middle(before) + middle(after)) / 2 } : { why: 'differ' };
  if (before.length) return steady(before[before.length - 1].line.start, to) ? { offset: middle(before) } : { why: 'moved' };
  if (after.length) return steady(from, after[after.length - 1].line.end) ? { offset: middle(after) } : { why: 'moved' };
  return { why: 'none' };
}

/**
 * Which side each voice of the index is, from the words only one side's live line covers: { A: 'me' }. An unclear one is left out.
 * Only words from before the first stretch without sound count: after a sleep the recording is behind the call, so a word would be
 * compared with a line said at another time. A pause counts too, since a sleep during one is not noted. In steps, see gapSteps.
 */
function* voiceSides(words, live, spans, silent) {
  const until = Math.min(...silent.map(([from]) => from), Infinity);
  const lines = { me: [], them: [] };
  for (const x of live) lines[x.src].push([x.start, x.end]);
  const count = {};
  const missing = insideOf([...spans.me, ...spans.them, ...spans.both], 1);
  const mine = insideOf(lines.me);
  const theirs = insideOf(lines.them);
  for (let i = 0; i < words.length; i += 1) {
    if (i % STEP_WORDS === 0) yield;
    const w = words[i];
    const t = (w.start + w.end) / 2;
    if (t >= until) continue;
    if (!w.speaker || missing(t) || !/[\p{L}\p{N}]/u.test(w.word)) continue;
    const [me, them] = [mine(t), theirs(t)];
    if (me === them) continue;
    count[w.speaker] ??= { me: 0, them: 0 };
    count[w.speaker][me ? 'me' : 'them'] += 1;
  }
  const sides = {};
  for (const [voice, n] of Object.entries(count)) {
    const side = n.me > n.them ? 'me' : 'them';
    if (n.me + n.them >= VOICE_WORDS && n[side] / (n.me + n.them) >= VOICE_SHARE) sides[voice] = side;
  }
  return sides;
}

/** How many words at the end of a are the beginning of b. */
function overlap(a, b) {
  for (let k = Math.min(a.length, b.length); k > 0; k -= 1) if (a.slice(-k).every((w, i) => w === b[i])) return k;
  return 0;
}

/**
 * Transcript events for what the live transcript missed (missedSpans), from the words VideoDB indexed from the finished
 * recording: { lines, unplaced, why }. The recording is one mix of both sides, so a word belongs to the side that is missing
 * there, unless the other side's live line has it already or its voice is known as the other side's. Where both were
 * missing, or may have been, nobody can say who spoke, and a mistake of the index about the voices there could not be
 * seen: those lines are unnamed. unplaced: stretches left as they are because their place in the recording isn't
 * certain, with the reasons in why, for the log.
 *
 * A generator that yields between short pieces of work: a call of hours is long to go through, and the app is running,
 * perhaps recording the next one. gapLines does it in one go.
 */
function* gapSteps(words, events, startedAtMs) {
  const result = { lines: [], unplaced: 0, why: [] };
  const spans = missedSpans(events, startedAtMs);
  if (!spans.me.length && !spans.them.length && !spans.both.length) return result;
  if (!Array.isArray(words)) return result;
  yield;
  const said = [];
  for (let i = 0; i < words.length; i += 1) {
    if (i % STEP_WORDS === 0) yield;
    const w = words[i];
    if (!w || typeof w.word !== 'string') continue;
    const [start, end] = [Number(w.start), Number(w.end)];
    if (end >= start && end - start <= WORD_MAX_SEC) said.push({ word: w.word.trim(), start, end, ...(typeof w.speaker === 'string' && w.speaker ? { speaker: w.speaker } : {}) });
  }
  said.sort((a, b) => a.start - b.start);
  yield;
  const live = segmentsFrom(events, startedAtMs).filter((x) => !x.filled);
  const silent = silentSeconds(events, startedAtMs);
  yield;
  // Whose voice is whose matters only where a line gets a side.
  const voices = spans.me.length || spans.them.length ? yield* voiceSides(said, live, spans, silent) : {};
  const covered = { me: [], them: [] };
  for (const x of live) covered[x.src].push([x.start, x.end]);
  const sides = { both: null, me: 'them', them: 'me' };
  const used = new Set(); // stretches side by side can have slightly different clocks: a word at the edge is in one of them only
  const every = [...covered.me, ...covered.them];
  for (const [side, other] of Object.entries(sides)) {
    const own = live.filter((x) => side === 'both' || x.src === side);
    const taken = insideOf(other ? covered[other] : every);
    const nearly = other ? insideOf(covered[other], GAP_PAD_SEC) : taken;
    for (const span of spans[side]) {
      yield;
      const { offset, why } = clockAt(span, live, said, silent);
      if (why) {
        result.unplaced += 1;
        if (!result.why.includes(NO_CLOCK[why])) result.why.push(NO_CLOCK[why]);
        continue;
      }
      let run = [];
      for (let i = firstFrom(said, span[0] + offset - WORD_MAX_SEC, (w) => w.start); i < said.length && said[i].start - offset <= span[1]; i += 1) {
        const w = said[i];
        const t = (w.start + w.end) / 2 - offset;
        const voice = other ? voices[w.speaker] : null;
        if (t < span[0] || t > span[1] || (voice && voice === other) || (voice ? taken : nearly)(t) || !plainOf(w) || used.has(w)) continue;
        used.add(w);
        run.push({ ...w, start: w.start - offset, end: w.end - offset });
      }
      // Words at the edges that the live line just before or after has too; further away the same word is said again.
      const plain = (x) => (x ? String(x.text).split(/\s+/).map(plainWord).filter(Boolean) : []);
      const next = own.find((x) => x.start >= span[1] - 1);
      const last = [...own].reverse().find((x) => x.end <= span[0] + 1);
      if (last && run.length && run[0].start - last.end <= GAP_EDGE_SEC) run = run.slice(overlap(plain(last), run.map((w) => w.plain)));
      if (next && run.length && next.start - run[run.length - 1].end <= GAP_EDGE_SEC) run = run.slice(0, run.length - overlap(run.map((w) => w.plain), plain(next)));
      result.lines.push(...filledLines(run, side === 'both' ? null : side, startedAtMs));
    }
  }
  result.lines.sort((a, b) => a.start - b.start);
  return result;
}

const gapLines = (...args) => inOneGo(gapSteps(...args));

/** A generator of short steps, all at once. */
function inOneGo(steps) {
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
}

const LATE_FILE_SEC = 2; // a file this much shorter than its call may have begun after it

/** Whether the call's recording may be more than one file, or its events may not be whole. */
const restarted = (events) => events.unsure !== undefined || events.some((e) => e && (
  (e.t === 'notice' && e.message === CAPTURE_DOWN_NOTICE) || // the capture ended by itself, and was started again
  e.t === 'unrecorded' || // a stretch of the call its file does not have
  (e.t === 'ended' && (e.reason === 'interrupted' || e.kept)))); // Call.md was cut off: the last events can be missing

/**
 * Whether the recording begins with the call, as far as what is saved can say. A capture that began again during the
 * call began a new file, and the longest file is the one sent: its first words are from the middle of the call, and
 * can be from a side that was muted. Not known counts as no; only VideoDB's own export (no source) may come without a
 * length. info: the call's info.json.
 */
function beginsWithCall(events, info) {
  const exp = (info && info.export) || {};
  if (exp.source === 'mix') return true; // placed on the call's own clock (mix.js)
  if (restarted(events)) return false;
  // Pauses stay in the file as silence, so a whole one is never shorter than the call.
  const [file, call] = [exp.length_sec, info && info.duration_sec];
  if (!Number.isFinite(file) || !Number.isFinite(call)) return exp.source !== 'file'; // a file's are always saved
  return file + LATE_FILE_SEC >= call;
}

module.exports = {
  beginsWithCall,
  restarted,
  missedSpans,
  missedLines,
  noted,
  saidWhileMuted,
  unsureFrom,
  mustStayOut,
  certainWords,
  gapLines,
  gapSteps,
  headGap,
  headLines,
  headSteps,
  GAP_TURN_SEC,
  captionFromMessage,
  SPEAKER,
  UNNAMED,
  linesFrom,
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
