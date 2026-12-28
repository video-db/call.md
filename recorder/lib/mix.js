'use strict';

/**
 * The mixed recording: one link that plays both sides of a call together.
 *
 * Call.md records audio only, the microphone ("me") and the computer's
 * audio ("them"), and VideoDB stores each as a stream of its own. VideoDB
 * builds its own export of a capture around the capture's screen, so a call
 * with audio only never gets one. After the call Call.md asks VideoDB to
 * export each audio stream, then has VideoDB's editor play both over a plain
 * dark card with the meeting title and date. That render's player link is
 * the recording link. This file works out what goes where; the recorder
 * does the asking (recorder.js, videodb.js).
 *
 * The timeline runs on recording time, as the review page does: wall time
 * from the meeting start with paused and asleep time left out
 * (recordingClock). So a time on the review page is the same moment in the
 * player.
 *
 * Alignment. For each side, Call.md's own records say when that side was
 * really sent: the capture ran (it can end and start again, see
 * captureRuns), the meeting was not paused, the computer was not asleep and
 * the side was not muted (soundingStretches). Each exported stream belongs
 * to one capture run (pairStreams). VideoDB says how long the export is (D)
 * but not where the silent stretches went, so two readings are tried:
 *   gaps kept     asset time t is wall time (anchor - D + t): stretches where
 *                 nothing was sent stay in the asset, as silence or a gap;
 *   concatenated  the asset is the side's sounding stretches back to back.
 * Both tracks of a capture stop together, so the anchor is the end: the end
 * of the side's last sounding stretch (the capture stop, unless the side was
 * muted or the meeting paused at the end; the capture stop itself is tried
 * too). The reading whose expected length is closer to D wins. When the
 * export gives the recording's own start time, the start is the anchor
 * instead. When neither reading is within max(3 s, 3 %) of D, the whole track
 * is placed end-aligned (start-aligned with a start time) and a warning is
 * logged. Whatever the reading, audio is placed only inside a sounding
 * stretch: nothing plays during a pause, and a muted side is silent.
 *
 * The helpers here (videoText, the font widths, fitText, textClip,
 * recordingClock, dateLine) follow VideoDB's editor text helpers, with the
 * same names. Its fonts have no "●", so the card's Call.md label has no dot.
 *
 * Pure.
 */

const { mutedSpansFrom } = require('./coach');

const W = 1280;
const H = 720;
const S = W / 1280; // video pixels per design pixel: the card is drawn at its design size
const RESOLUTION = `${W}x${H}`;
const BACKGROUND = '#0E1014';
const SIDES = ['me', 'them'];
const TOLERANCE_SEC = 3; // a reading fits when its expected length is within max(3 s, 3 %) of the export's
const TOLERANCE_SHARE = 0.03;
const START_SLACK_SEC = 120; // a start time from VideoDB may be this much before the capture started (clocks differ)
const MIN_CLIP_SEC = 0.05; // shorter pieces of audio are left out
const SAME_SEC = 0.5; // two anchors this close are one

// The recorder's notices when the capture process ends and when it runs again (recorder.js uses these).
const CAPTURE_DOWN_NOTICE = 'The audio capture stopped unexpectedly. Restarting it.';
const CAPTURE_UP_NOTICE = 'The audio capture is running again.';

// The fields an export answer might carry the recording's own start time in (camel-cased by the SDK).
const START_FIELDS = ['recordingStart', 'recordingStartTime', 'recordingStartedAt', 'recordingStartTs', 'startTime', 'startedAt', 'startTs', 'startTimestamp', 'start'];

/**
 * VideoDB's fonts that stand in for the design's (from placeholder.js).
 * ascent: where the first baseline sits below the top of the text, in em;
 * line: the font's own line height in em; scale: size against the design's
 * font; widths: advance widths of the characters 32 to 126, in 1/1000 em.
 */
const FONTS = Object.freeze({
  sans: {
    family: 'Roboto',
    ascent: 0.75,
    line: 1.172,
    scale: 1.05,
    widths: [248,258,320,616,562,732,622,175,342,348,431,567,197,276,264,413,562,562,562,562,562,562,562,562,562,562,242,211,508,549,523,473,898,652,623,651,656,568,553,681,713,272,552,627,539,873,713,688,631,688,616,594,597,648,637,887,627,601,599,265,411,265,418,451,309,544,562,523,564,530,348,562,551,243,239,507,243,877,552,570,562,568,339,516,327,551,484,751,496,473,496,338,244,338,680], // prettier-ignore
  },
  medium: {
    family: 'Roboto Medium',
    ascent: 0.75,
    line: 1.172,
    scale: 1.05,
    widths: [249,265,319,603,568,736,641,167,346,350,443,555,224,340,278,390,568,568,568,568,568,568,568,568,568,568,264,240,509,563,520,486,897,663,631,653,653,565,551,681,709,283,556,632,540,875,709,689,638,689,629,605,609,654,646,880,631,611,603,271,417,271,429,448,320,539,562,522,563,536,353,567,556,255,251,521,255,871,557,567,562,566,354,515,333,556,496,742,503,490,503,333,249,333,663], // prettier-ignore
  },
  // VideoDB's default font, the one with Devanagari: for Hindi and other text in that script.
  deva: {
    family: 'Clear Sans',
    ascent: 0.77,
    line: 1.35,
    scale: 1,
    widths: [260,270,400,640,580,860,720,220,330,330,520,580,260,330,270,400,580,580,580,580,580,580,580,580,580,580,270,270,580,580,580,470,900,660,640,650,720,560,530,710,730,280,280,620,530,880,750,770,610,770,630,560,560,720,630,930,600,580,580,330,400,330,560,450,560,550,610,500,610,560,340,550,610,260,260,540,260,920,610,600,610,610,410,480,350,610,520,780,520,520,480,380,560,380,580], // prettier-ignore
  },
});

// Inter's metrics, to find the baselines the design (CSS) puts its lines on.
const INTER_ASCENT = 0.969;
const INTER_CONTENT = 1.21;
/** The first baseline of a CSS line box: top + half the leading + the ascent. */
const cssBaseline = (top, size, lineHeight) => top + (lineHeight - INTER_CONTENT * size) / 2 + INTER_ASCENT * size;

/**
 * What VideoDB's fonts can draw (measured on renders): Roboto has Latin,
 * Greek and Cyrillic, Vietnamese too, and its default font has Devanagari.
 * It has no font for Chinese, Japanese, Korean, Arabic, Hebrew, Thai or the
 * other Indian scripts, nor for emoji: they come out as boxes, so they are
 * left out.
 */
const DRAWABLE = /[\u0020-\u007E\u00A0-\u036F\u0370-\u03FF\u0400-\u052F\u0900-\u097F\u1E00-\u1EFF\u2000-\u206F\u20A0-\u20BF\u2100-\u214F]/;
const DEVANAGARI = /[\u0900-\u097F]/;
const MARK = /\p{M}/u;

const clean = (s, max = 600) =>
  String(s == null ? '' : s)
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
const round = (n, d = 2) => Number(Number(n).toFixed(d));

/**
 * Text as VideoDB's editor can draw it. It drops straight quotes, %, $ and
 * backslashes (measured on renders), so apostrophes and quotes become curly
 * ones, which it keeps, a percent sign becomes the word, a dollar sign USD
 * and a backslash a slash. Characters no font of its draws are left out.
 */
function videoText(s) {
  return clean(s)
    .replace(/(^|[\s([{])"/g, '$1\u201C')
    .replace(/"/g, '\u201D')
    .replace(/(^|[\s([{])'/g, '$1\u2018')
    .replace(/'/g, '\u2019')
    .replace(/(\d)\s?%/g, '$1 percent')
    .replace(/%/g, 'percent')
    .replace(/\$\s?(?=\d)/g, 'USD ')
    .replace(/\$/g, 'USD')
    .replace(/\\/g, '/')
    .split('')
    .filter((ch) => DRAWABLE.test(ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]*$/u, ''); // nothing left to read: nothing at all
}

/** The font for a piece of text: the one asked for, or VideoDB's default one for Devanagari. */
function fontFor(text, key) {
  return DEVANAGARI.test(text) ? 'deva' : key;
}

// ------------------------------------------------------------ text layout

function charWidth(ch, font) {
  if (MARK.test(ch)) return 0; // accents and vowel signs sit on the letter before
  const code = ch.codePointAt(0);
  if (code >= 32 && code <= 126) return font.widths[code - 32];
  if (DEVANAGARI.test(ch)) return 620;
  const base = ch.normalize('NFD')[0];
  const b = base ? base.codePointAt(0) : 0;
  if (b >= 32 && b <= 126) return font.widths[b - 32];
  return 600;
}

/** Width of a string in video pixels, in a font at a size (video pixels). */
function textWidth(text, font, size) {
  let units = 0;
  for (const ch of String(text)) units += charWidth(ch, font);
  return (units / 1000) * size;
}

/** Breaks a word that is wider than a line on its own into pieces that fit. */
function breakWord(word, maxWidth, font, size) {
  const parts = [];
  let cur = '';
  for (const ch of word) {
    if (cur && textWidth(cur + ch, font, size) > maxWidth) {
      parts.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

/** Lines of text no wider than maxWidth (video pixels). */
function wrap(text, maxWidth, font, size) {
  const lines = [];
  let cur = '';
  for (const word of clean(text).split(' ')) {
    if (!word) continue;
    const pieces = textWidth(word, font, size) > maxWidth ? breakWord(word, maxWidth, font, size) : [word];
    pieces.forEach((piece, i) => {
      const next = cur ? `${cur}${i > 0 ? '' : ' '}${piece}` : piece;
      if (cur && (i > 0 || textWidth(next, font, size) > maxWidth)) {
        lines.push(cur);
        cur = piece;
      } else {
        cur = next;
      }
    });
  }
  if (cur) lines.push(cur);
  return lines;
}

/** At most max lines; the last one shortened with an ellipsis when there was more. */
function clampLines(lines, max, maxWidth, font, size) {
  if (lines.length <= max) return lines;
  const kept = lines.slice(0, max);
  let last = `${kept[max - 1]}…`;
  while (last.length > 1 && textWidth(last, font, size) > maxWidth) last = `${last.slice(0, -2).trimEnd()}…`;
  kept[max - 1] = last;
  return kept;
}

/** Design pixels to video pixels, and a design font size to the stand-in's size. */
const px = (n) => n * S;
const fontPx = (font, designSize) => designSize * S * FONTS[font].scale;

/** A title or a date in its box: at most maxLines lines, with its font and size. */
function fitText(text, key, designSize, maxWidth, maxLines) {
  const font = fontFor(text, key);
  const size = fontPx(font, designSize);
  const lines = clampLines(wrap(text, px(maxWidth), FONTS[font], size), maxLines, px(maxWidth), FONTS[font], size);
  return { lines, font, size };
}

/**
 * One line or block of text, left-aligned. x: its left edge; baseline:
 * where its first line sits; both in video pixels. The text box is the whole
 * frame, so VideoDB keeps the font size as given (a smaller box would be
 * scaled up to fill the frame), and fit "contain" makes it honour the box.
 */
function textClip({ start, end, lines, x, baseline, size: wanted, font, color, lineHeight = null }) {
  const f = FONTS[font];
  const size = Math.round(wanted); // VideoDB takes whole pixels for the size and the line spacing
  const top = baseline - f.ascent * size;
  const spacing = lineHeight ? Math.max(0, Math.round(lineHeight - f.line * size)) : 0;
  return {
    start: round(start),
    duration: round(end - start),
    fit: 'contain',
    position: 'center',
    offset: { x: round(x / W, 5), y: round(top / H, 5) },
    asset: {
      type: 'text',
      text: lines.join('\n'),
      width: W,
      height: H,
      alignment: { horizontal: 'left', vertical: 'top' },
      font: { family: f.family, size, color },
      ...(lines.length > 1 && spacing ? { line_spacing: spacing } : {}),
    },
  };
}

// --------------------------------------------------------- the meeting's time

/**
 * Wall time to a position in the recording: paused and asleep time is not in
 * the recording, so it is taken out, as on the review page.
 */
function recordingClock(events, startedAtMs, endMs) {
  const notCaptured = mutedSpansFrom(events, startedAtMs, endMs).filter((s) => (s.kind === 'paused' || s.kind === 'slept') && Number.isFinite(s.to));
  return (wallSec) => {
    let cut = 0;
    for (const p of notCaptured) {
      if (wallSec <= p.from) break;
      cut += Math.min(wallSec, p.to) - p.from;
    }
    return Math.max(0, wallSec - cut);
  };
}

/** "Sunday, 1 November · 10:00 AM" in the reader's own format; short: the day only. */
function dateLine(ms, { locale, timeZone, short = false } = {}) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const opts = timeZone ? { timeZone } : {};
  const day = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', ...opts }).format(d);
  if (short) return day;
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', ...opts }).format(d);
  return `${day} · ${time}`;
}

/** A meeting's start and end (epoch ms) and its recording clock, read the way the review page reads them. */
function clockFor(raw) {
  const info = (raw && raw.info) || {};
  const events = Array.isArray(raw && raw.events) ? raw.events : [];
  const startedEvent = events.find((e) => e && e.t === 'started');
  const ended = events.filter((e) => e && e.t === 'ended').pop();
  const lastTs = events.reduce((t, e) => (e && Number.isFinite(e.ts) ? Math.max(t, e.ts) : t), 0);
  const startedAt = Date.parse(info.started_at) || (startedEvent && (Date.parse(startedEvent.started_at) || startedEvent.ts)) || (events[0] && events[0].ts) || 0;
  const endedAt = Date.parse(info.ended_at) || (ended && ended.ts) || lastTs || startedAt;
  const rec = recordingClock(events, startedAt, endedAt);
  const endSec = Math.max(0, (endedAt - startedAt) / 1000);
  return { events, info, startedAt, endedAt, endSec, rec, lengthSec: rec(endSec) };
}

/**
 * When the capture process ran, in seconds since the start: from the start
 * until it ended by itself, and from each restart until it ended again or
 * the meeting ended. Read from the recorder's notices. recording: what the
 * capture program called that run's file, where the notices say it.
 */
function captureRuns(events, startedAtMs, endMs) {
  const sec = (ts) => Math.max(0, (ts - startedAtMs) / 1000);
  const end = sec(endMs);
  const list = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(e.ts)).sort((a, b) => a.ts - b.ts);
  const runs = [];
  let from = 0;
  let began = null;
  const add = (to, name) => runs.push({ from, to: Math.max(from, to), ...(name ? { recording: name } : {}) });
  const nameOf = (e) => (typeof e.recording === 'string' && e.recording) || null;
  for (const e of list) {
    if (e.t === 'ended') break;
    if (e.t !== 'notice') continue;
    const message = String(e.message || '');
    if (message === CAPTURE_DOWN_NOTICE && from !== null) {
      add(Math.min(end, sec(e.ts)), nameOf(e) || began);
      from = null;
    } else if (message === CAPTURE_UP_NOTICE && from === null) {
      from = Math.min(end, sec(e.ts));
      began = nameOf(e);
    }
  }
  if (from !== null) add(end, began);
  return runs.filter((r) => r.to > r.from);
}

/**
 * The stretches of a run (seconds since the start) when one side was really
 * sent: not paused, not asleep, not muted. spans: mutedSpansFrom's output.
 */
function soundingStretches(spans, side, run) {
  const quiet = (Array.isArray(spans) ? spans : [])
    .filter((s) => s.kind === 'paused' || s.kind === 'slept' || (s.kind === 'muted' && s.src === side))
    .map((s) => ({ from: s.from, to: Number.isFinite(s.to) ? s.to : Infinity }))
    .sort((a, b) => a.from - b.from);
  const out = [];
  let cur = run.from;
  for (const q of quiet) {
    if (q.to <= cur) continue;
    if (q.from >= run.to) break;
    if (q.from > cur) out.push({ from: cur, to: Math.min(q.from, run.to) });
    cur = Math.max(cur, q.to);
    if (cur >= run.to) break;
  }
  if (cur < run.to) out.push({ from: cur, to: run.to });
  return out.filter((s) => s.to - s.from > 1e-6);
}

// What the log says of the screen while none of it is recorded. Anything else it says shows a window or a display.
const NO_SCREEN = new Set(['off', 'suspended', 'closed', 'interrupted', 'lost']);

/**
 * The capture runs. Each left a file of its own. sec: the seconds in which
 * at least one side was really recorded; on: the seconds in which the call
 * was not paused, muted or not; screen: a window or display was recorded.
 */
function soundByRun(events, startedAtMs, endMs) {
  const spans = mutedSpansFrom(events, startedAtMs, endMs);
  const pauses = spans.filter((s) => s.kind !== 'muted');
  const shown = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(e.ts) && (e.t === 'window_switched' || (e.t === 'window' && !NO_SCREEN.has(e.state))))
    .map((e) => Math.max(0, (e.ts - startedAtMs) / 1000));
  const length = (stretches, from) => {
    let sec = 0;
    let at = from;
    for (const p of stretches.sort((a, b) => a.from - b.from)) {
      sec += Math.max(0, p.to - Math.max(at, p.from));
      at = Math.max(at, p.to);
    }
    return sec;
  };
  return captureRuns(events, startedAtMs, endMs).map((run) => ({
    ...run,
    sec: length(SIDES.flatMap((side) => soundingStretches(spans, side, run)), run.from),
    on: length(soundingStretches(pauses, null, run), run.from),
    screen: shown.some((at) => at >= run.from && at <= run.to),
  }));
}

/** Epoch ms from seconds, milliseconds or a date text (a date text without a zone is taken as UTC); null when it is none of those. */
function epochMs(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  if (Number.isFinite(n)) {
    if (n > 1e12) return Math.round(n);
    if (n > 1e9) return Math.round(n * 1000);
    return null;
  }
  const text = String(value).trim();
  const zoned = /(?:Z|[+-]\d\d:?\d\d)$/i.test(text) || !/\d\d:\d\d/.test(text) ? text : `${text}Z`;
  const parsed = Date.parse(zoned);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The recording's own start time (epoch ms) when an export answer gives one, or null. */
function recordingStartOf(data) {
  if (!data || typeof data !== 'object') return null;
  for (const key of START_FIELDS) {
    const ms = epochMs(data[key]);
    if (ms !== null) return ms;
  }
  return null;
}

/** The field names of an export answer, for the log (never their values). */
function exportFields(data) {
  if (!data || typeof data !== 'object') return [];
  return Object.keys(data)
    .map((k) => String(k).slice(0, 40))
    .sort();
}

/**
 * Which part of the meeting each of one side's exported streams covers:
 * [{ track, window: {from, to} | null }], seconds since the start. One
 * stream per capture run, in order, is the usual case. Otherwise, with
 * every stream's creation time readable, a stream covers from its creation
 * (within the run it falls in) to the next stream's creation or its run's
 * end; without them, the newest streams go with the newest runs, and a
 * stream left over has no window.
 */
function pairStreams(tracks, runs, startedAtMs) {
  const list = tracks.map((track, i) => ({ track, i, at: epochMs(track.created_at) }));
  const readable = list.length > 0 && list.every((x) => x.at !== null);
  if (readable) list.sort((a, b) => a.at - b.at || a.i - b.i);
  if (list.length === runs.length) return list.map((x, k) => ({ track: x.track, window: runs[k] }));
  if (readable) {
    const placed = list.map((x) => {
      const at = (x.at - startedAtMs) / 1000;
      const run = runs.find((r) => at < r.to) || null;
      return { x, run, from: run ? Math.max(run.from, at) : null };
    });
    return placed.map((p, k) => {
      if (!p.run) return { track: p.x.track, window: null };
      const next = placed.slice(k + 1).find((q) => q.run === p.run);
      const to = next ? Math.min(p.run.to, next.from) : p.run.to;
      return { track: p.x.track, window: to > p.from ? { from: p.from, to } : null };
    });
  }
  const out = list.map((x) => ({ track: x.track, window: null }));
  for (let k = 1; k <= Math.min(list.length, runs.length); k += 1) out[list.length - k].window = runs[runs.length - k];
  return out;
}

const sum = (stretches) => stretches.reduce((n, s) => n + (s.to - s.from), 0);
const closest = (target, values) => values.reduce((best, v) => (Math.abs(v - target) < Math.abs(best - target) ? v : best), values[0]);

/** Pieces of audio for "gaps kept": asset time t is wall time origin + t. */
function gapsPieces(sounding, origin, duration) {
  const out = [];
  for (const s of sounding) {
    const from = Math.max(s.from, origin);
    const to = Math.min(s.to, origin + duration);
    if (to - from >= MIN_CLIP_SEC) out.push({ from, to, start: from - origin });
  }
  return out;
}

/** Pieces of audio for "concatenated", the asset's end at the end of the last stretch; a shorter asset loses its start. */
function concatFromEnd(sounding, duration) {
  const out = [];
  let t = duration - sum(sounding); // asset time where the first stretch begins
  for (const s of sounding) {
    let from = s.from;
    let start = t;
    t += s.to - s.from;
    if (start < 0) {
      from -= start;
      start = 0;
    }
    if (s.to - from >= MIN_CLIP_SEC) out.push({ from, to: s.to, start });
  }
  return out;
}

/** Pieces of audio for "concatenated", the asset's start at origin; a shorter asset loses its end. */
function concatFromStart(sounding, origin, duration) {
  const out = [];
  let t = 0;
  for (const s of sounding) {
    const from = Math.max(s.from, origin);
    if (s.to <= from) continue;
    const to = Math.min(s.to, from + (duration - t));
    if (to - from >= MIN_CLIP_SEC) out.push({ from, to, start: t });
    t += s.to - from;
    if (t >= duration) break;
  }
  return out;
}

/**
 * Where one exported track's audio goes. duration: D, the export's length;
 * window: its capture run (seconds since the start); sounding: when its side
 * was sent in that window; startSec: the recording's own start (seconds
 * since the start) when the export gave one; rec: the recording clock;
 * lengthSec: the recording's length. Returns { hypothesis ('gaps',
 * 'concat', 'fallback' or 'silent'), anchor, expected: { gaps, concat },
 * clips: [{ at, start, duration }] } with at in recording time and start in
 * the asset, both in seconds.
 */
function alignTrack({ duration, window, sounding, startSec = null, rec, lengthSec }) {
  const D = duration;
  if (!sounding.length) return { hypothesis: 'silent', anchor: null, expected: { gaps: 0, concat: 0 }, clips: [] };
  const first = sounding[0].from;
  const last = sounding[sounding.length - 1].to;
  const tolerance = Math.max(TOLERANCE_SEC, TOLERANCE_SHARE * D);
  const startOk = Number.isFinite(startSec) && startSec >= window.from - START_SLACK_SEC && startSec < last;
  let candidates;
  if (startOk) {
    const after = sounding.map((s) => ({ from: Math.max(s.from, startSec), to: s.to })).filter((s) => s.to > s.from);
    candidates = [
      { hypothesis: 'gaps', anchor: 'start', expected: closest(D, [last - startSec, window.to - startSec]), pieces: () => gapsPieces(sounding, startSec, D) },
      { hypothesis: 'concat', anchor: 'start', expected: sum(after), pieces: () => concatFromStart(sounding, startSec, D) },
    ];
  } else {
    candidates = [
      { hypothesis: 'gaps', anchor: 'last_sound', expected: closest(D, [last - first, last - window.from]), pieces: () => gapsPieces(sounding, last - D, D) },
      { hypothesis: 'concat', anchor: 'last_sound', expected: sum(sounding), pieces: () => concatFromEnd(sounding, D) },
    ];
    // Muted or paused at the end: the export may still run to the capture stop.
    if (window.to - last > SAME_SEC) {
      candidates.push({ hypothesis: 'gaps', anchor: 'capture_stop', expected: closest(D, [window.to - first, window.to - window.from]), pieces: () => gapsPieces(sounding, window.to - D, D) });
    }
  }
  const best = candidates.reduce((a, b) => (Math.abs(b.expected - D) < Math.abs(a.expected - D) ? b : a));
  const expected = {
    gaps: round(closest(D, candidates.filter((c) => c.hypothesis === 'gaps').map((c) => c.expected)), 3),
    concat: round(candidates.find((c) => c.hypothesis === 'concat').expected, 3),
  };
  const toClip = (p) => ({ at: rec(p.from), start: p.start, duration: p.to - p.from });
  if (Math.abs(best.expected - D) <= tolerance) {
    return { hypothesis: best.hypothesis, anchor: best.anchor, expected, clips: best.pieces().map(toClip) };
  }
  // Neither reading fits: the whole track, end-aligned with the capture stop (start-aligned with a start time).
  let at = startOk ? rec(startSec) : rec(window.to) - D;
  let start = 0;
  let length = D;
  if (at < 0) {
    start = -at;
    length += at;
    at = 0;
  }
  length = Math.min(length, lengthSec - at);
  return { hypothesis: 'fallback', anchor: startOk ? 'start' : 'capture_stop', expected, clips: length >= MIN_CLIP_SEC ? [{ at, start, duration: length }] : [] };
}

/**
 * Everything the mixed recording needs, from a meeting folder
 * (review.loadMeeting output) and the exported tracks kept in info.json
 * (export.tracks: { rtstream_id, side, created_at, state, asset_id,
 * duration, start_ms, fields }). Times are seconds in recording time.
 * log: one line per track for the recorder's log (ids, lengths, the reading
 * chosen and the export answer's field names; never meeting text).
 * opts: { locale, timeZone } for the date on the card.
 */
function planMix(raw, tracks, { locale, timeZone } = {}) {
  const clock = clockFor(raw);
  const { events, info, startedAt, endedAt, endSec, rec } = clock;
  const lengthSec = round(clock.lengthSec, 3);
  const spans = mutedSpansFrom(events, startedAt, endedAt).map((s) => ({ ...s, from: Math.min(s.from, endSec), to: Number.isFinite(s.to) ? Math.min(s.to, endSec) : endSec }));
  const runs = captureRuns(events, startedAt, endedAt);
  const all = (Array.isArray(tracks) ? tracks : []).filter((t) => t && t.rtstream_id && SIDES.includes(t.side));
  const placed = [];
  const log = [];
  for (const side of SIDES) {
    for (const { track, window } of pairStreams(all.filter((t) => t.side === side), runs, startedAt)) {
      const D = Number(track.duration);
      if (track.state !== 'ready' || !track.asset_id || !(D > 0)) continue;
      const base = { rtstream: track.rtstream_id, asset: track.asset_id, side, duration: round(D, 3), fields: Array.isArray(track.fields) ? track.fields : [] };
      if (!window) {
        log.push({ level: 'warn', msg: 'a recorded stream did not match a stretch of the meeting, so the mix leaves it out', extra: base });
        continue;
      }
      const startSec = Number.isFinite(Number(track.start_ms)) && Number(track.start_ms) > 0 ? (Number(track.start_ms) - startedAt) / 1000 : null;
      const sounding = soundingStretches(spans, side, window);
      const a = alignTrack({ duration: D, window, sounding, startSec, rec, lengthSec });
      const clips = a.clips.map((c) => ({ at: Math.max(0, c.at), start: Math.max(0, c.start), duration: Math.min(c.duration, D - Math.max(0, c.start), lengthSec - Math.max(0, c.at)) })).filter((c) => c.duration >= MIN_CLIP_SEC);
      placed.push({ rtstream_id: track.rtstream_id, side, asset_id: track.asset_id, duration: D, hypothesis: a.hypothesis, anchor: a.anchor, clips });
      const extra = { ...base, expected_gaps: a.expected.gaps, expected_concat: a.expected.concat, chosen: a.hypothesis, anchor: a.anchor, pieces: clips.length };
      if (a.hypothesis === 'fallback') log.push({ level: 'warn', msg: 'mix track matched neither reading, so it is placed whole at the end', extra });
      else log.push({ level: 'info', msg: 'mix track', extra });
    }
  }
  return {
    title: videoText(clean(info.title, 200)) || 'Meeting',
    date: videoText(dateLine(startedAt, { locale, timeZone })),
    lengthSec,
    tracks: placed,
    audible: placed.some((t) => t.clips.length > 0),
    log,
  };
}

/** Video assets for an m- id (an export that came back as a video), audio otherwise. */
const assetType = (id) => (/^m-/.test(String(id)) ? 'video' : 'audio');

/**
 * The editor timeline VideoDB renders (its JSON, as placeholder.js sends
 * it): the card's text over the background colour, and each side's audio
 * on a track of its own. from/to (recording seconds) cut out a clip: the
 * audio inside the window, moved to start at 0, under the same card.
 */
function composition(plan, { from = 0, to = plan.lengthSec } = {}) {
  const length = Math.max(0, to - from);
  const ms = (n) => Math.floor(n * 1000) / 1000; // rounded down, so a piece never asks for more than its asset has
  const audio = SIDES.map((side) =>
    plan.tracks
      .filter((t) => t.side === side)
      .flatMap((t) =>
        t.clips.map((c) => {
          const s = Math.max(c.at, from);
          const e = Math.min(c.at + c.duration, to);
          if (e - s < MIN_CLIP_SEC) return null;
          const type = assetType(t.asset_id);
          return {
            start: round(s - from, 3),
            duration: ms(e - s),
            ...(type === 'video' ? { fit: 'contain' } : {}),
            asset: { type, id: t.asset_id, start: round(c.start + (s - c.at), 3), volume: 1 },
          };
        })
      )
      .filter(Boolean)
      .sort((a, b) => a.start - b.start)
  );
  const label = { lines: ['Call.md'], font: 'medium', size: fontPx('medium', 16) };
  const title = fitText(plan.title, 'medium', 46, 1136, 2);
  const date = plan.date ? fitText(plan.date, 'sans', 20, 1136, 1) : null;
  const text = length > 0
    ? [
        [textClip({ start: 0, end: length, ...label, x: px(72), baseline: px(cssBaseline(64, 16, 16 * INTER_CONTENT)), color: '#9AA3B2' })],
        [textClip({ start: 0, end: length, ...title, x: px(72), baseline: px(137), color: '#F3F4F6', lineHeight: px(52.9) })],
        date ? [textClip({ start: 0, end: length, ...date, x: px(72), baseline: px(175.9 + (title.lines.length - 1) * 52.9), color: '#9AA3B2' })] : [],
      ]
    : [];
  const tracks = [...audio, ...text].filter((clips) => clips.length).map((clips, z) => ({ clips, z_index: z }));
  return { timeline: { background: BACKGROUND, resolution: RESOLUTION, tracks } };
}

/** Every piece of text in a composition, in order: for tests and checks. */
function textsOf(body) {
  return body.timeline.tracks.flatMap((t) => t.clips).filter((c) => c.asset.type === 'text').map((c) => c.asset.text);
}

module.exports = {
  RESOLUTION,
  BACKGROUND,
  TOLERANCE_SEC,
  TOLERANCE_SHARE,
  CAPTURE_DOWN_NOTICE,
  CAPTURE_UP_NOTICE,
  FONTS,
  videoText,
  textWidth,
  wrap,
  fitText,
  recordingClock,
  dateLine,
  clockFor,
  captureRuns,
  soundByRun,
  soundingStretches,
  epochMs,
  recordingStartOf,
  exportFields,
  pairStreams,
  alignTrack,
  planMix,
  composition,
  textsOf,
};
