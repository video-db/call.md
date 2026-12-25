'use strict';

/**
 * Conversation metrics and live nudges, from final transcript lines only.
 *
 * Thresholds come from Call.md's nudge engine and metrics service where it
 * has them (talk ratio 65% / 75%, 60 s of speech before judging, 45 s
 * monologue, one question per two minutes after three minutes, 180 wpm,
 * one nudge per two minutes). Call.md has no rule for an unanswered question
 * or a five-minute window, so those use the v1 spec values.
 *
 * Pace is the words you spoke per minute of your own speaking time. Every
 * surface shows that same number: the live nudge, metrics.md, the CLI and the
 * review page.
 *
 * While a side is muted or the meeting is paused, the transcript misses
 * words. Those stretches ("spans": [{from, to}] in seconds since the start,
 * `to: null` while still muted) are left out of talk share, monologues, pace
 * and the unanswered-question check, as if the window were shorter.
 */

const DEFAULTS = Object.freeze({
  cooldownMs: 120_000, // Call.md: at most one nudge every two minutes
  sameKindCooldownMs: 600_000, // never repeat the same nudge within ten minutes
  windowSec: 300, // spec: talk ratio over the last five minutes
  minSpeechSec: 60, // Call.md: judge talk ratio only after 60 s of speech
  minAudibleSec: 60, // and only when the window holds at least a minute nobody was muted
  minPaceSpeechSec: 30, // measure pace only from 30 s of your own speech or more
  talkRatioSoft: 0.65, // Call.md
  talkRatioHard: 0.75, // Call.md
  monologueSec: 45, // Call.md MONOLOGUE_THRESHOLD
  monologueGapSec: 2, // Call.md: speech with gaps under 2 s is one stretch
  questionsAfterSec: 180, // Call.md: only after three minutes
  secondsPerQuestion: 120, // Call.md: expect one question every two minutes
  questionTolerance: 0.5, // Call.md: nudge below half the expected count
  paceWpm: 180, // Call.md, on words per minute of your own speaking time
  unansweredSec: 20, // spec rule; no reply from you this long after their question
  backchannelChars: 12, // "Mm-hmm", "Sí, claro", "はい": short enough to be a backchannel
  backchannelGapSec: 3, // ...when they carry on talking within three seconds
  nextStepsLeadSec: 300, // five minutes before the scheduled end
  nextStepsMarksSec: [1200, 1800], // Call.md: 20 and 30 minutes when no end is known
});

// ----------------------------------------------------------------- text

// Chinese and Japanese are written without spaces: about two characters make a word.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ーｰ]/gu;
const LETTER = /[\p{L}\p{N}]/u;

/** Words in a line, in any language. */
function words(text) {
  const t = String(text || '');
  const cjk = (t.match(CJK) || []).length;
  const spaced = t
    .replace(CJK, ' ')
    .split(/\s+/)
    .filter((w) => LETTER.test(w)).length;
  return spaced + Math.round(cjk / 2);
}

const letters = (text) => (String(text || '').match(/[\p{L}\p{N}]/gu) || []).length;

// Question marks in any script: ? ？ ¿ ؟ ⸮ and others. Greek writes its question mark as ";".
const QMARK = /[¿;՞؟፧᥅‽⁇-⁉⳺⳻⸮꘏꛷︖﹖？]/u;
const LINKISH = /[A-Za-z0-9_=&%/#+-]/; // what follows the ? inside a link
const GREEK = /\p{Script=Greek}/u;

/** A line that asks something: a question mark that ends a sentence, in any script. */
function isQuestion(text) {
  const t = String(text || '');
  if (QMARK.test(t)) return true;
  for (let i = t.indexOf('?'); i >= 0; i = t.indexOf('?', i + 1)) {
    if (!LINKISH.test(t[i + 1] || '')) return true;
  }
  return GREEK.test(t) && /;(?!\S)/.test(t);
}

const SENTENCE_END = /[…。！？؟۔।॥;።፧᥅‽⁇-⁉⳺⳻⸮꘏꛷︖﹖！．？｡]/u;

/** A line split into sentences, in any script. */
function sentences(text) {
  const chars = Array.from(String(text || ''));
  const greek = GREEK.test(String(text || ''));
  const out = [];
  let cur = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const next = chars[i + 1] || '';
    cur += ch;
    let ends = false;
    if (ch === '?') ends = !LINKISH.test(next);
    else if (ch === '.' || ch === '!') ends = next === '' || /[\s"'”’)\]]/.test(next);
    else if (ch === ';') ends = greek && (next === '' || /\s/.test(next));
    else ends = SENTENCE_END.test(ch);
    if (ends) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Cut at a word (or anywhere, for scripts without spaces), with an ellipsis. */
function shorten(text, max) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The question sentence inside a longer line. */
function lastQuestion(text) {
  const qs = sentences(text).filter(isQuestion);
  return shorten(qs.length ? qs[qs.length - 1] : String(text || ''), 160);
}

// ---------------------------------------------------------------- spans

/** Muted or paused stretches, sorted and merged. One still going (to: null) runs to nowSec. */
function cleanSpans(spans, nowSec) {
  const list = (Array.isArray(spans) ? spans : [])
    .map((s) => {
      const open = !s || s.to === null || s.to === undefined;
      return { from: Number(s && s.from), to: open ? Number(nowSec) : Number(s.to), open };
    })
    .filter((s) => Number.isFinite(s.from) && Number.isFinite(s.to))
    .map((s) => ({ from: Math.max(0, s.from), to: Math.max(0, s.from, s.to), open: s.open }))
    .sort((a, b) => a.from - b.from);
  const out = [];
  for (const s of list) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to) {
      last.to = Math.max(last.to, s.to);
      last.open = last.open || s.open;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** Seconds of [from, to] that fall inside the spans. */
function spanOverlap(from, to, spans) {
  return spans.reduce((n, s) => n + Math.max(0, Math.min(to, s.to) - Math.max(from, s.from)), 0);
}

/** A span sits between (or on the edge of) two moments, so one stretch of talk cannot run across it. */
function crossesSpan(a, b, spans) {
  return spans.some((s) => s.from <= b && s.to >= a);
}

/** Each line cut down to the parts outside the spans, with its share of the words. */
function audibleParts(segments, spans) {
  const out = [];
  for (const s of segments) {
    const d = Math.max(0, s.end - s.start);
    const w = words(s.text);
    const part = (from, to) => ({ src: s.src, start: from, end: to, text: s.text, words: d > 0 ? (w * (to - from)) / d : 0 });
    if (!spans.length) {
      out.push(part(s.start, Math.max(s.start, s.end)));
      continue;
    }
    if (d === 0) {
      if (!spans.some((sp) => sp.from <= s.start && sp.to >= s.start)) out.push(part(s.start, s.start));
      continue;
    }
    let cur = s.start;
    for (const sp of spans) {
      if (sp.to <= cur) continue;
      if (sp.from >= s.end) break;
      if (sp.from > cur) out.push(part(cur, sp.from));
      cur = Math.max(cur, sp.to);
      if (cur >= s.end) break;
    }
    if (cur < s.end) out.push(part(cur, s.end));
  }
  return out;
}

/**
 * Muted, paused and asleep stretches from events.jsonl, in seconds since the
 * start: [{from, to, kind: 'muted' | 'paused' | 'slept', src}]. A stretch
 * still going runs to endMs, or stays open (to: null) when endMs is not
 * given. Nothing is captured while the computer sleeps, as in a pause; the
 * same goes for a stretch the recording turned out not to have ("unrecorded").
 */
function mutedSpansFrom(events, startedAtMs, endMs = null) {
  const sec = (ts) => Math.max(0, (ts - startedAtMs) / 1000);
  const open = new Map(); // 'paused', 'me', 'them' -> from
  const out = [];
  const close = (key, ts) => {
    if (!open.has(key)) return;
    const from = open.get(key);
    out.push({ from, to: Math.max(from, sec(ts)), kind: key === 'paused' ? 'paused' : 'muted', src: key === 'paused' ? null : key });
    open.delete(key);
  };
  const list = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(e.ts)).sort((a, b) => a.ts - b.ts);
  for (const e of list) {
    if (e.t === 'paused' && !open.has('paused')) open.set('paused', sec(e.ts));
    else if (e.t === 'resumed') close('paused', e.ts);
    else if (e.t === 'muted' && (e.src === 'me' || e.src === 'them')) {
      if (e.muted === true && !open.has(e.src)) open.set(e.src, sec(e.ts));
      else if (e.muted === false) close(e.src, e.ts);
    } else if ((e.t === 'slept' || e.t === 'unrecorded') && Number.isFinite(e.from) && Number.isFinite(e.to) && e.to > e.from) {
      out.push({ from: sec(e.from), to: sec(e.to), kind: 'slept', src: null });
    } else if (e.t === 'ended') {
      for (const key of [...open.keys()]) close(key, e.ts);
    }
  }
  for (const [key, from] of open) {
    out.push({ from, to: Number.isFinite(endMs) ? Math.max(from, sec(endMs)) : null, kind: key === 'paused' ? 'paused' : 'muted', src: key === 'paused' ? null : key });
  }
  return out.sort((a, b) => a.from - b.from);
}

// --------------------------------------------------------------- metrics

const dur = (s) => Math.max(0, s.end - s.start);

/** Seconds a segment overlaps [from, to]. */
function overlap(s, from, to) {
  return Math.max(0, Math.min(s.end, to) - Math.max(s.start, from));
}

/** Longest stretch of one speaker talking with gaps shorter than gapSec, no one else in between, and no muted stretch. */
function longestStretch(parts, src, gapSec, spans) {
  let best = 0;
  let runStart = null;
  let runEnd = null;
  for (const s of parts) {
    if (s.src !== src) {
      runStart = null;
      runEnd = null;
      continue;
    }
    if (runStart !== null && s.start - runEnd < gapSec && !crossesSpan(runEnd, s.start, spans)) {
      runEnd = Math.max(runEnd, s.end);
    } else {
      runStart = s.start;
      runEnd = s.end;
    }
    best = Math.max(best, runEnd - runStart);
  }
  return best;
}

/**
 * A speaker's longest stretch as {src, start, end, text}: gaps under gapSec,
 * no one else in between, never across a muted or paused stretch.
 * options: {mutedSpans, nowSec, monologueGapSec}.
 */
function longestTurn(segments, src, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const spans = cleanSpans(o.mutedSpans, o.nowSec);
  let best = null;
  let run = null;
  for (const s of audibleParts(segments, spans)) {
    if (s.src !== src) {
      run = null;
      continue;
    }
    if (run && s.start - run.end < o.monologueGapSec && !crossesSpan(run.end, s.start, spans)) {
      run.end = Math.max(run.end, s.end);
      if (run.texts[run.texts.length - 1] !== s.text) run.texts.push(s.text);
    } else {
      run = { start: s.start, end: s.end, texts: [s.text] };
    }
    if (!best || run.end - run.start > best.end - best.start) best = { start: run.start, end: run.end, texts: [...run.texts] };
  }
  return best ? { src, start: best.start, end: best.end, text: best.texts.join(' ') } : null;
}

/** The stretch the speaker is in right now, if the last thing heard was theirs. */
function currentStretch(parts, src, gapSec, spans, nowSec) {
  const last = parts[parts.length - 1];
  if (!last || last.src !== src) return 0;
  if (Number.isFinite(nowSec) && crossesSpan(last.end, nowSec, spans)) return 0; // muted since, so that stretch is over
  let start = last.start;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const s = parts[i];
    if (s.src !== src || start - s.end >= gapSec || crossesSpan(s.end, start, spans)) break;
    start = s.start;
  }
  return last.end - start;
}

/** Words per minute of the speaker's own speaking time in [from, to], or 0 with too little speech. */
function speakingPace(parts, src, from, to, minSec) {
  let w = 0;
  let sec = 0;
  for (const s of parts) {
    const d = s.end - s.start;
    if (s.src !== src || d <= 0) continue;
    const ov = overlap(s, from, to);
    if (ov <= 0) continue;
    w += (s.words * ov) / d;
    sec += ov;
  }
  return sec >= minSec && sec > 0 ? Math.round(w / (sec / 60)) : 0;
}

/**
 * Metrics for the whole meeting so far and for the last window.
 * Segments: [{src: 'me'|'them', text, start, end}] in seconds from the start.
 * options.mutedSpans: stretches to leave out (see the top of this file).
 */
function computeMetrics(segments, nowSec, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const rawSpans = Array.isArray(o.mutedSpans) ? o.mutedSpans : [];
  const spans = cleanSpans(rawSpans, nowSec);
  const parts = audibleParts(segments, spans);
  const me = segments.filter((s) => s.src === 'me');
  const them = segments.filter((s) => s.src === 'them');
  const sum = (list) => list.reduce((n, s) => n + dur(s), 0);
  const heardMe = sum(parts.filter((s) => s.src === 'me'));
  const heardThem = sum(parts.filter((s) => s.src === 'them'));
  const heard = heardMe + heardThem;

  const from = Math.max(0, nowSec - o.windowSec);
  const meWin = parts.filter((s) => s.src === 'me').reduce((n, s) => n + overlap(s, from, nowSec), 0);
  const themWin = parts.filter((s) => s.src === 'them').reduce((n, s) => n + overlap(s, from, nowSec), 0);
  const winTotal = meWin + themWin;

  const mutedSec = { me: 0, them: 0 };
  for (const s of cleanSpans(rawSpans.filter((x) => x && x.kind === 'muted' && x.src === 'me'), nowSec)) mutedSec.me += Math.max(0, Math.min(nowSec, s.to) - s.from);
  for (const s of cleanSpans(rawSpans.filter((x) => x && x.kind === 'muted' && x.src === 'them'), nowSec)) mutedSec.them += Math.max(0, Math.min(nowSec, s.to) - s.from);

  let interruptions = 0;
  for (let i = 1; i < segments.length; i += 1) {
    if (segments[i].src !== segments[i - 1].src && segments[i].start < segments[i - 1].end) interruptions += 1;
  }

  return {
    callSec: Math.max(nowSec, segments.length ? segments[segments.length - 1].end : 0),
    // Talk share counts only the time both sides could be heard.
    talkRatio: { me: heard ? heardMe / heard : 0.5, them: heard ? heardThem / heard : 0.5 },
    speechSec: { me: sum(me), them: sum(them) },
    heardSec: { me: heardMe, them: heardThem },
    mutedSec,
    audibleSec: Math.max(0, nowSec - spanOverlap(0, nowSec, spans)),
    window: {
      seconds: o.windowSec,
      audibleSec: Math.max(0, nowSec - from - spanOverlap(from, nowSec, spans)),
      speechSec: winTotal,
      meSpeechSec: meWin,
      talkRatioMe: winTotal ? meWin / winTotal : 0.5,
    },
    pace: speakingPace(parts, 'me', -Infinity, Infinity, o.minPaceSpeechSec),
    recentPace: speakingPace(parts, 'me', from, nowSec, o.minPaceSpeechSec),
    words: { me: me.reduce((n, s) => n + words(s.text), 0), them: them.reduce((n, s) => n + words(s.text), 0) },
    questions: { me: me.filter((s) => isQuestion(s.text)).length, them: them.filter((s) => isQuestion(s.text)).length },
    longestMonologueSec: longestStretch(parts, 'me', o.monologueGapSec, spans),
    currentMonologueSec: currentStretch(parts, 'me', o.monologueGapSec, spans, nowSec),
    interruptions,
    unanswered: unansweredQuestions(segments, nowSec, o.unansweredSec, spans, o),
  };
}

/**
 * Your short interjections ("Mm-hmm", "Sí", "はい") while they carry on
 * talking: they are not an answer, and they do not end their turn. Judged by
 * length, so it works in any language.
 */
function backchannels(segments, o) {
  const short = (s) => s.src === 'me' && letters(s.text) <= o.backchannelChars;
  const out = new Set();
  let k = 0;
  while (k < segments.length) {
    if (!short(segments[k])) {
      k += 1;
      continue;
    }
    let e = k;
    while (e + 1 < segments.length && short(segments[e + 1])) e += 1;
    const prev = segments[k - 1];
    const next = segments[e + 1];
    // They go on with more than a short "Thanks.": your line was a backchannel, not the answer.
    if (prev && next && prev.src === 'them' && next.src === 'them' && next.start - segments[e].end <= o.backchannelGapSec && letters(next.text) > o.backchannelChars) {
      for (let x = k; x <= e; x += 1) out.add(x);
    }
    k = e + 1;
  }
  return out;
}

/**
 * Questions from them with no reply from you within `afterSec` of the end of
 * their turn. While they keep talking the question is not yours to answer
 * yet, and when they ask another question in the same turn (one person
 * handing over to another, or a rephrase), only the last one counts. A
 * "Mm-hmm" from you while they talk is not a reply. Questions next to a muted
 * or paused stretch are not judged: the reply may be missing from the
 * transcript.
 */
function unansweredQuestions(segments, nowSec, afterSec, spans = [], options = {}) {
  const o = { ...DEFAULTS, ...options };
  const muted = cleanSpans(spans, nowSec);
  const quiet = backchannels(segments, o);
  const out = [];
  for (let i = 0; i < segments.length; i += 1) {
    const s = segments[i];
    if (s.src !== 'them' || !isQuestion(s.text)) continue;
    let turnEnd = s.end;
    let superseded = false;
    for (let k = i + 1; k < segments.length; k += 1) {
      const n = segments[k];
      if (quiet.has(k)) continue;
      if (n.src !== 'them' || n.start - turnEnd >= afterSec) break;
      turnEnd = Math.max(turnEnd, n.end);
      if (isQuestion(n.text)) {
        superseded = true;
        break;
      }
    }
    if (superseded || nowSec - turnEnd < afterSec) continue;
    if (crossesSpan(s.start, turnEnd + afterSec, muted)) continue;
    const replied = segments.some((n, k) => k > i && n.src === 'me' && !quiet.has(k) && n.start - turnEnd <= afterSec);
    if (!replied) out.push({ at: s.start, text: lastQuestion(s.text) });
  }
  return out;
}

const MESSAGES = {
  talk_ratio_soft: () => "You've done most of the talking in the last five minutes. Hand it over with a question.",
  talk_ratio_hard: (m) => `You've had about ${Math.round(m.window.talkRatioMe * 100)}% of the airtime in the last five minutes. Pause and ask them something.`,
  monologue: (m) => `You've been speaking for ${Math.round(m.currentMonologueSec)} seconds straight. Check in with them.`,
  unanswered: (m) => `They asked: "${m.unanswered[m.unanswered.length - 1].text}" Circle back to it.`,
  questions: () => 'Few questions from you so far. A discovery question helps them open up.',
  pace: () => "You're speaking quickly. Slowing down helps it land.",
  next_steps: () => 'Time is nearly up. Confirm next steps and owners.',
};

/**
 * Whether a tip was acted on, from the lines said after it: "Nice" beside it. Only kinds with a clear sign:
 *   monologue, talk_ratio_soft, talk_ratio_hard (hand it over): they speak, more than a short "Mm-hmm";
 *   unanswered (circle back to it): you speak, more than a short "Mm-hmm";
 *   questions (ask a discovery question): you ask a question.
 * pace, next_steps and the AI's tips have no clear sign in the transcript, so they never say "Nice".
 * tip: { kind, atSec } (seconds since the start, as segments); a line counts when it starts at or after the tip
 * and within withinSec of it, so a reply long after is not taken for the tip's doing.
 */
const RESOLVED_WITHIN_SEC = 120; // as long as the coach waits between tips
function tipResolved(tip, segments, { withinSec = RESOLVED_WITHIN_SEC, backchannelChars = DEFAULTS.backchannelChars } = {}) {
  if (!tip || !Number.isFinite(tip.atSec)) return false;
  const after = (Array.isArray(segments) ? segments : []).filter((s) => s && s.start >= tip.atSec && s.start - tip.atSec <= withinSec);
  const spoke = (src) => after.some((s) => s.src === src && letters(s.text) > backchannelChars);
  switch (tip.kind) {
    case 'monologue':
    case 'talk_ratio_soft':
    case 'talk_ratio_hard':
      return spoke('them');
    case 'unanswered':
      return spoke('me');
    case 'questions':
      return after.some((s) => s.src === 'me' && isQuestion(s.text));
    default:
      return false;
  }
}

/** Stateful, rate-limited nudge engine. One instance per meeting. */
class NudgeEngine {
  constructor(options = {}) {
    this.o = { ...DEFAULTS, ...options };
    this.lastAt = -Infinity;
    this.kindLastAt = new Map();
    this.handled = new Set(); // unanswered questions already nudged, keyed by start time
    this.nextStepsDone = new Set();
    this.shown = []; // what was said, so the AI coach does not repeat it
  }

  /** The last few nudges this engine showed. */
  shownMessages() {
    return this.shown.slice(-6);
  }

  /**
   * Returns a nudge {kind, message} (and question: their words, for an unanswered question) or null.
   * now: epoch ms; nowSec: seconds since start; scheduledEndSec: seconds since start or null;
   * mutedSpans: [{from, to}] in seconds since start, any time either side was muted or the
   * meeting paused (`to: null` while it still is). No rule nudges while one is still going.
   */
  evaluate(segments, { now = Date.now(), nowSec, scheduledEndSec = null, enabled = true, mutedSpans = [] } = {}) {
    if (!enabled) return null;
    const spans = cleanSpans(mutedSpans, nowSec);
    if (spans.some((s) => s.open || s.to >= nowSec)) return null;
    if (now - this.lastAt < this.o.cooldownMs) return null;
    const m = computeMetrics(segments, nowSec, { ...this.o, mutedSpans: spans });
    const kind = this.pick(m, nowSec, scheduledEndSec);
    if (!kind) return null;
    const lastKind = this.kindLastAt.get(kind) ?? -Infinity;
    if (kind !== 'unanswered' && now - lastKind < this.o.sameKindCooldownMs) return null;
    this.lastAt = now;
    this.kindLastAt.set(kind, now);
    const asked = kind === 'unanswered' ? m.unanswered[m.unanswered.length - 1] : null;
    if (asked) this.handled.add(asked.at);
    const message = MESSAGES[kind](m);
    this.shown.push(message);
    // An unanswered question says which, so the transcript can point back to their line.
    return { kind, message, ...(asked ? { question: asked.text } : {}) };
  }

  pick(m, nowSec, scheduledEndSec) {
    const o = this.o;
    const fresh = m.unanswered.filter((q) => !this.handled.has(q.at) && nowSec - q.at < 180);
    if (fresh.length) {
      m.unanswered = fresh;
      return 'unanswered';
    }
    if (m.currentMonologueSec > o.monologueSec) return 'monologue';
    const heardEnough = m.window.audibleSec >= o.minAudibleSec;
    if (heardEnough && m.window.speechSec >= o.minSpeechSec) {
      if (m.window.talkRatioMe > o.talkRatioHard) return 'talk_ratio_hard';
      if (m.window.talkRatioMe > o.talkRatioSoft) return 'talk_ratio_soft';
    }
    if (this.nextStepsDue(nowSec, scheduledEndSec)) return 'next_steps';
    // Questions are expected per minute both sides could be heard, so a pause or a mute does not count.
    if (m.audibleSec >= o.questionsAfterSec) {
      const expected = m.audibleSec / o.secondsPerQuestion;
      if (m.questions.me < expected * o.questionTolerance) return 'questions';
    }
    if (heardEnough && m.recentPace > o.paceWpm) return 'pace';
    return null;
  }

  nextStepsDue(nowSec, scheduledEndSec) {
    const o = this.o;
    if (Number.isFinite(scheduledEndSec) && scheduledEndSec > o.nextStepsLeadSec * 2) {
      const mark = scheduledEndSec - o.nextStepsLeadSec;
      if (nowSec >= mark && nowSec < scheduledEndSec && !this.nextStepsDone.has('end')) {
        this.nextStepsDone.add('end');
        return true;
      }
      return false;
    }
    for (const mark of o.nextStepsMarksSec) {
      if (nowSec >= mark && nowSec < mark + 60 && !this.nextStepsDone.has(mark)) {
        this.nextStepsDone.add(mark);
        return true;
      }
    }
    return false;
  }
}

module.exports = {
  DEFAULTS,
  computeMetrics,
  unansweredQuestions,
  longestTurn,
  mutedSpansFrom,
  NudgeEngine,
  tipResolved,
  RESOLVED_WITHIN_SEC,
  isQuestion,
  sentences,
  shorten,
  words,
};
