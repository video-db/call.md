'use strict';


/**
 * The call review: after a meeting, the coach's take on the whole call as
 * coach-review.md, and a console page with that take, charts, the
 * recording link, moments to revisit and the transcript.
 *
 * Every time on the page leaves paused time out, so the times match the
 * player of VideoDB's own export and of Call.md's mixed recording (mix.js).
 * The capture program's file keeps pauses as silence and begins at a time of
 * its own: play-time.js finds a moment in it. Talk share counts only the time
 * both sides could be heard.
 *
 * A meeting that recorded a window at some point (info.screen.recorded)
 * offers to watch the recording when the link is VideoDB's own export;
 * otherwise it stays Listen, even when the export holds a gray video track,
 * and always for Call.md's mixed recording, which is the audio over a card.
 * The tape marks where the window showed a gray card (minimized, its app
 * hidden, or the screen off) and where the recording moved to another
 * window. Only app names are known here.
 *
 * A shared page (renderSharedHtml) is the same page on VideoDB. The owner
 * controls access in the console: it plays the stream itself, since the published page may
 * not embed the player, and leaves out what only works on this computer
 * (the Ask links and local files).
 *
 * Pure apart from loadMeeting and writeReview.
 */

const path = require('path');
const store = require('./store');
const T = require('./transcript');
const SUMMARY = require('./summary-ai');
const ProgressDisplay = require('./progress-display');
const { DEFAULTS, computeMetrics, longestTurn: longestStretch, mutedSpansFrom, shorten, words } = require('./coach');
const MIX = require('./mix');
const { fileClock } = require('./play-time');
const { SUMMARY_PLACEHOLDER, mdText, mutedNote } = require('./export-md');
const { SERVERS } = require('./release');
const { safeUrl, playerHosts, playerLink, pageStream } = require('./player');
const { appPath } = require('./assistants');

const COACH_MD = 'coach-review.md';
const COACH_JSON = 'coach.json';
const RECORDING_WAIT_MS = 60 * 60 * 1000; // as long as the recorder keeps asking VideoDB for the recording
const RENDER_WAIT_MS = 2 * 60 * 60 * 1000; // and for the mixed recording while VideoDB renders it
const COACH_WAIT_MS = 10 * 60 * 1000;
const VIDEO_WAIT_MS = 15 * 60 * 1000; // the page looks this long for the mixed recording to be saved as a video (for "Ask ChatGPT")
const DELIVERY_WAIT_MS = 26 * 60 * 60 * 1000; // a recording file sent from this computer: the capture program keeps trying for a day
const CLOCK_SKEW_MS = 60 * 1000;
const PART_SEC = 2; // a part of the call this short is not said to be missing
const MUTE_SLACK_SEC = 2; // a side unmuted for no longer than this in all counts as muted throughout: a mute chosen before the call lands just after its start

const SPEAKER = { me: 'You', them: 'Them' };
const clean = (s, max = 400) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
const clip = (s, max) => shorten(clean(s, 4000), max);
const pctOf = (x) => Math.round((Number(x) || 0) * 100);
/** One way to write a length everywhere: "45s", "1m 58s", "2h 10m". */
const dur = (sec) => T.formatDuration(sec);
/** A position in the recording, the way players show it: "0:42", "12:03", "1:02:05". */
const clockOf = (sec) => T.formatClock(sec).replace(/^0(\d)/, '$1');

// ----------------------------------------------------------------- data

/**
 * strict: a transcript that cannot be read throws, so it is never taken for a call without speech.
 * whole: so do the summary and the coach's take, for a page other people see. A file that is not there reads as none.
 * read: the same with a reader of its own, which answers null for a file that is really not there (call-files.js).
 * The error's file is the file's name.
 */
function loadMeeting(dir, info = store.readJson(path.join(dir, 'info.json'), null), { strict = false, whole = false, read: readFile } = {}) {
  const read = (name, how) => {
    try {
      return how(path.join(dir, name));
    } catch (error) {
      throw Object.assign(error, { file: name });
    }
  };
  const text = (name) => read(name, (file) => readFile ? readFile(file) ?? '' : store.readText(file, '', { strict: whole }));
  const json = (name) => {
    const saved = text(name);
    try {
      return JSON.parse(saved);
    } catch {
      return null;
    }
  };
  return {
    dir,
    info: info || {},
    events: readFile ? store.parseJsonLines(text('events.jsonl')) : read('events.jsonl', (file) => store.readJsonLines(file, { strict: strict || whole })),
    summary: text('summary.md'),
    summaryData: json(SUMMARY.SUMMARY_JSON),
    coach: json(COACH_JSON),
  };
}

/** Consecutive lines from one speaker, gaps under gapSec, no one else in between. A line whose speaker isn't known stays by itself. */
function mergeTurns(segments, gapSec = 2) {
  const turns = [];
  for (const s of segments) {
    const cur = turns[turns.length - 1];
    if (cur && !s.unnamed && cur.src === s.src && (cur.person || null) === (s.person || null) && s.start - cur.end < gapSec) {
      cur.end = Math.max(cur.end, s.end);
      cur.texts.push(s.text);
    } else {
      turns.push({ src: s.src, start: s.start, end: s.end, texts: [s.text], ...(s.unnamed ? { unnamed: true } : {}), ...(s.person ? { person: s.person, name: s.name, shade: s.shade } : {}) });
    }
  }
  return turns.map(({ texts, ...t }) => ({ ...t, text: texts.join(' ') }));
}

/** Time buckets for the charts: at most 20, a round length. */
function bucketize(segments, spanSec) {
  const sizes = [30, 60, 120, 180, 300, 600, 900, 1800];
  const size = sizes.find((b) => Math.ceil(spanSec / b) <= 20) || 1800;
  const n = Math.max(1, Math.ceil(spanSec / size));
  const buckets = Array.from({ length: n }, (_, i) => ({ from: i * size, to: Math.min((i + 1) * size, Math.max(spanSec, size)), me: 0, them: 0, meWords: 0 }));
  for (const s of segments) {
    const d = Math.max(0, s.end - s.start);
    const w = words(s.text);
    for (const b of buckets) {
      const ov = Math.max(0, Math.min(s.end, b.to) - Math.max(s.start, b.from));
      if (ov > 0) b[s.src] += ov;
      // Pace counts words with speaking time only; a line with no length has none to measure.
      if (s.src === 'me' && d > 0) b.meWords += (w * ov) / d;
    }
  }
  for (const b of buckets) b.wpm = b.me >= 15 ? Math.round(b.meWords / (b.me / 60)) : null;
  return { size, buckets };
}

/**
 * "Ask Claude" and "Ask ChatGPT" on the review page. Nothing is sent until a
 * link is clicked, and neither link carries a word of the transcript.
 *
 *   Claude   claude://claude.ai/new?q=…  opens a new chat in the Claude
 *            app with a question that names the recording's VideoDB video id,
 *            for VideoDB connected there to answer, as ChatGPT does. It works
 *            on every Claude plan, so it is the main Claude link once the
 *            recording is a video.
 *   Claude with your files  claude://cowork/new?q=…&folder=…  opens a
 *            Cowork session with this meeting's folder and a question typed
 *            in; Claude asks before it uses the folder. It works for every
 *            meeting (the answer comes from the Markdown files on this
 *            computer), but Cowork is only on paid Claude plans.
 *            Both formats are the ones Claude's help pages give.
 *   ChatGPT  https://chatgpt.com/?q=…  opens a chat with a question that
 *            names the recording's VideoDB video id, for the VideoDB app
 *            there to answer. ChatGPT cannot read a folder on this computer,
 *            so the link shows once the recording is a video in the person's
 *            VideoDB account: VideoDB's own recording of a call with a
 *            window, or Call.md's mixed recording once the recorder has saved
 *            it as a video (recorder.js saveVideo), a minute or two after
 *            the link is ready.
 */
const CLAUDE_CHAT = 'claude://claude.ai/new';
const CLAUDE_WEB = 'https://claude.ai/new';
const CLAUDE_COWORK = 'claude://cowork/new';
const CHATGPT_OPEN = 'https://chatgpt.com/';

/**
 * "Your recordings in Claude and ChatGPT": once a recording is a video in the
 * person's VideoDB account, VideoDB connected to Claude or ChatGPT can open it
 * from any chat, on any device, with every earlier recording beside it. The
 * page offers the two links that add VideoDB there. Call.md has no plugin of
 * its own. A team test build keeps its recordings on VideoDB's test servers,
 * which those pages do not reach, so it names the test connector's address
 * instead.
 */
function connectOffer(servers = SERVERS) {
  const links = [
    servers.claude ? { id: 'claude', label: 'Connect VideoDB to Claude', href: servers.claude } : null,
    servers.chatgpt ? { id: 'chatgpt', label: 'Connect VideoDB to ChatGPT', href: servers.chatgpt } : null,
  ].filter(Boolean);
  if (links.length) {
    return {
      links,
      note: 'This recording is in your VideoDB account. With VideoDB connected, Claude and ChatGPT find it in any chat, with all your other recordings.',
      account: 'Use the account you signed in to Call.md with.',
    };
  }
  return { links, note: `To find this recording in Claude, add a custom connector there with the address ${servers.connector}` };
}
const VIDEO_ID = /^m-[A-Za-z0-9][A-Za-z0-9-]{2,79}$/;
const ASK_FOR = 'give me the decisions, who owns each one and the next steps';

/** A VideoDB video id as the page may put it in a link, or null. */
function safeVideoId(id) {
  return typeof id === 'string' && VIDEO_ID.test(id) ? id : null;
}

/** The meeting's name inside a question: one line, cut short, without double quotes. */
function askName(title) {
  return shorten(clean(title, 400).replace(/["\u201C\u201D]/g, "'"), 80) || 'Meeting';
}

/** The question each link opens with. */
// Where to add VideoDB comes from the build's servers (none on a test build: no sentence then).
const addFirst = (url) => (url ? ` If VideoDB is not connected here, tell me to add it first: ${url}` : '');
const askPrompt = {
  claude: (title) => `This folder is my meeting "${askName(title)}", recorded with Call.md. Read transcript.md, then ${ASK_FOR}.`,
  claudeChat: (title, videoId, servers = SERVERS) =>
    `My meeting "${askName(title)}" was recorded with Call.md. It is in my VideoDB account as video ${videoId}. Use VideoDB to read its transcript, then ${ASK_FOR}.${addFirst(servers.claude)}`,
  chatgpt: (title, videoId, servers = SERVERS) =>
    `My meeting "${askName(title)}" was recorded with Call.md. It is in my VideoDB account as video ${videoId}. Use VideoDB to read its transcript, then ${ASK_FOR}.${addFirst(servers.chatgpt)}`,
};

/**
 * The links for a meeting: [{ id, name, href }]. Claude and ChatGPT need a video in VideoDB; Claude with your files
 * needs the meeting's folder and the Claude app, the only place Cowork opens.
 */
function askLinks(model, { isAbsolute = path.isAbsolute } = {}) {
  const m = model || {};
  const links = [];
  const videoId = m.recording && m.recording.status === 'ready' ? safeVideoId(m.recording.videoId) : null;
  const servers = m.servers || SERVERS;
  // The Claude app when it is installed (and Settings, Assistants says App), else claude.ai: as Ask on the controls opens it.
  if (videoId) links.push({ id: 'claude', name: 'Claude', href: `${m.claudeApp ? CLAUDE_CHAT : CLAUDE_WEB}?q=${encodeURIComponent(askPrompt.claudeChat(m.title, videoId, servers))}` });
  if (m.claudeApp && typeof m.dir === 'string' && isAbsolute(m.dir)) {
    links.push({ id: 'claude-files', name: 'Claude with your files', href: `${CLAUDE_COWORK}?q=${encodeURIComponent(askPrompt.claude(m.title))}&folder=${encodeURIComponent(m.dir)}` });
  }
  if (videoId) links.push({ id: 'chatgpt', name: 'ChatGPT', href: `${CHATGPT_OPEN}?q=${encodeURIComponent(askPrompt.chatgpt(m.title, videoId, servers))}` });
  return links;
}

// summary.md for a page. Call.md writes a metadata block at its top (lib/export-md.js renderSummaryMarkdown), whose
// Attendees line lists the calendar's invitees. Fail closed: the summary is the body from its first section (## ...) to
// the footer, however short; with no section, the text as written. Either way no Attendees line is ever kept, whatever
// else is or isn't around it, so an edited, re-saved or partial block can't bring invitees onto a page.
const ATTENDEES_LINE = (line) => /^attendees\s*:/i.test(line.replace(/[*_]/g, '').trim());
function summaryText(text) {
  if (!text) return null;
  let body = SUMMARY.normalizeSummaryText(text);
  if (SUMMARY.hasSummaryPlaceholder(body)) return null; // a placeholder saved with CRLF or a byte-order mark is one too
  const at = body.search(/^## /m);
  if (at >= 0) {
    body = body.slice(at);
    const foot = body.search(/^---\s*$/m);
    if (foot >= 0) body = body.slice(0, foot);
  }
  return body.split('\n').filter((line) => !ATTENDEES_LINE(line)).join('\n').trim() || null;
}

const NEXT_STEPS = /\b(next steps?|follow[- ]?up|action items?|by (?:monday|tuesday|wednesday|thursday|friday|tomorrow|next week|end of (?:the )?(?:day|week))|i'?ll send|we'?ll send|i will send|send (?:you|it|that|over)|set up (?:a |another )?(?:call|meeting|time)|schedule (?:a|another|the)|circle back|owner|deadline)\b/i;

// The next-steps check knows English phrases only, so a call in another language is not judged on it.
const ENGLISH = new Set(['the', 'and', 'to', 'of', 'a', 'is', 'it', 'that', 'you', 'we', 'i', 'in', 'for', 'this', 'on', 'with', 'what', 'be', 'are', 'can', 'do', 'have', 'so', 'just', 'will', 'yes', 'okay', 'not']);
function looksEnglish(segments) {
  let n = 0;
  let hits = 0;
  for (const s of segments) {
    for (const w of String(s.text).toLowerCase().split(/[^\p{L}']+/u)) {
      if (!w) continue;
      n += 1;
      if (ENGLISH.has(w)) hits += 1;
    }
    if (n > 5000) break;
  }
  return n >= 20 && hits / n >= 0.12;
}

/**
 * Where the recorded window showed a gray card: from window-suspended (or
 * the screen turned off) until it was back, closed, switched, interrupted
 * by a capture restart, lost, or the meeting ended. Each stretch has the app
 * whose window it was (app: the first one, from info.json). A screen turned
 * off by pausing its track (frozen) shows the last picture instead. Seconds since the start.
 */
function windowAway(events, startedAtMs, endMs = null, app = null) {
  const sec = (ts) => Math.max(0, (ts - startedAtMs) / 1000);
  const list = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(e.ts)).sort((a, b) => a.ts - b.ts);
  const out = [];
  let open = null;
  let current = app;
  const close = (ts) => {
    if (!open) return;
    out.push({ ...open, to: Math.max(open.from, sec(ts)) });
    open = null;
  };
  for (const e of list) {
    if (e.t === 'window' && e.state === 'suspended') {
      const reason = e.reason === 'app_hidden' || e.reason === 'away' ? e.reason : 'minimized';
      if (open && open.reason === 'off') close(e.ts);
      if (!open) open = { from: sec(e.ts), reason, app: current };
      else open.reason = reason;
    } else if (e.t === 'window' && e.state === 'off') {
      close(e.ts);
      open = { from: sec(e.ts), reason: 'off', app: null, ...(e.frozen === true ? { frozen: true } : {}) };
    } else if (e.t === 'window_switched') {
      close(e.ts);
      current = typeof e.app === 'string' ? e.app : current;
    } else if ((e.t === 'window' && ['resumed', 'closed', 'lost', 'interrupted', 'on'].includes(e.state)) || e.t === 'ended') {
      close(e.ts);
    }
  }
  if (open) close(Number.isFinite(endMs) ? endMs : startedAtMs + open.from * 1000);
  return out;
}

/** Where the recording moved to another window: { at, app }, seconds since the start. */
function windowChanges(events, startedAtMs) {
  return (Array.isArray(events) ? events : [])
    .filter((e) => e && e.t === 'window_switched' && Number.isFinite(e.ts))
    .sort((a, b) => a.ts - b.ts)
    .map((e) => ({ at: Math.max(0, (e.ts - startedAtMs) / 1000), app: typeof e.app === 'string' ? e.app : null }));
}

/** Builds everything the review shows. raw: loadMeeting() output. */
/**
 * The other side's people, in order of first speaking, with their talk time: [{ person, label, shade, sec }].
 * Lines from before labels were on (or when a name was not caught) are "Them". Empty without labels. Two
 * people with no name and the same letter (after a pause) read "Speaker A" and "Speaker A (2)".
 */
/**
 * The moments pinned from the live transcript (lib/recorder.js pin): { t: 'pin', at_sec, src, who, text }, at_sec
 * already a position in the recording; one past its end cannot be played, so it is dropped (as the AI coach's times
 * are). A later { t: 'unpin' } with the same time and words takes the pin back. Each pin says who said it: You, the
 * person's name when their speaker was named, else Them.
 */
function pinsFrom(events, segments, spanSec) {
  const pins = [];
  for (const e of events) {
    if (!e || (e.t !== 'pin' && e.t !== 'unpin')) continue;
    const at = Number(e.at_sec);
    const text = clean(e.text, 600);
    if (!Number.isFinite(at) || at < 0 || at > spanSec + 5 || !text) continue;
    const src = e.src === 'me' ? 'me' : 'them';
    if (e.t === 'unpin') {
      const i = pins.findLastIndex((p) => p.raw === at && p.src === src && p.text === text);
      if (i >= 0) pins.splice(i, 1);
      continue;
    }
    const named = src === 'them' && e.who ? (segments.find((s) => s.who === e.who) || {}).name : null;
    pins.push({ raw: at, at: Math.min(at, spanSec), src, name: src === 'me' ? 'You' : named || 'Them', text });
  }
  return pins.map(({ raw, ...pin }) => pin);
}

function peopleOf(segments) {
  if (!segments.some((s) => s.person)) return [];
  const byId = new Map();
  for (const s of segments) {
    if (s.src === 'me') continue;
    const id = s.person || 'them';
    if (!byId.has(id)) byId.set(id, { person: id, label: s.person ? s.name : 'Them', shade: s.person ? s.shade : null, sec: 0 });
    byId.get(id).sec += Math.max(0, s.end - s.start);
  }
  const list = [...byId.values()];
  const seen = new Map();
  for (const p of list) {
    const n = (seen.get(p.label) || 0) + 1;
    seen.set(p.label, n);
    if (n > 1) p.label = `${p.label} (${n})`;
  }
  return list;
}

/** Whether the page's Claude link opens the Claude app: on a Mac when it is installed; elsewhere claude.ai. */
function claudeAppHere() {
  return Boolean(appPath({ id: 'claude' }));
}

// The published page is read by everyone it is shared with, so it says the second one for either (review-page/header.js).
const NO_MICROPHONE = "Your microphone isn't in this recording.";
const NO_SIDE = "One side's sound isn't in this recording.";

/**
 * What to say when the capture program reports missing_audio_sources: a side it was to record has no sound in the file.
 * It reports a side that was muted all the way through too, and that is no fault: null. On Windows only the microphone
 * can be meant; elsewhere it doesn't say which side, so one muted side is enough to explain it. A side left out at the
 * start (its permission off, no microphone) is marked as muted too, but it was never to be recorded: it explains
 * nothing, and with the other side missing there is no sound at all.
 */
function missingSound(events, stretches, spanSec, platform) {
  const leftOut = (side) => events.some((e) => e && e.t === 'muted' && e.src === side && e.muted === true && (e.reason === 'permission' || e.reason === 'device'));
  const mutedThroughout = (side) => {
    let on = 0;
    let at = 0;
    for (const s of stretches) {
      if (s.kind === 'muted' && s.src !== side) continue;
      on += Math.max(0, s.from - at);
      at = Math.max(at, s.to);
    }
    on += Math.max(0, spanSec - at);
    return on <= MUTE_SLACK_SEC && on < spanSec / 2; // a call of a second or two was not muted just for being short
  };
  const recorded = ['me', 'them'].filter((side) => !leftOut(side));
  const meant = platform === 'win32' ? recorded.filter((side) => side === 'me') : recorded;
  if (!meant.length || meant.some(mutedThroughout)) return null;
  if (recorded.length === 1) return 'This recording has no sound.';
  return platform === 'win32' ? NO_MICROPHONE : NO_SIDE;
}

/**
 * Whether the recording lacks a part of the call: the capture ended during it and ran again, which leaves a file for
 * each run, and one of them is sent (delivery.js). A run in which nothing was recorded, muted or paused, is no loss;
 * a muted one with a window or display is.
 * sent: the run the recording is, null when that isn't known (calls from before 2.3.0).
 */
function runsOf(exp, events, startedAt, endedAt) {
  const runs = exp.source === 'file' ? MIX.soundByRun(events, startedAt, endedAt) : [];
  const sent = (exp.recording_id && runs.find((r) => r.recording === exp.recording_id)) || null;
  const heard = runs.filter((r) => (r.screen ? r.on : r.sec) >= PART_SEC);
  return { sent, partMissing: sent ? heard.some((r) => r !== sent) : heard.length > 1 };
}

function buildReview(raw, { now = Date.now(), servers = SERVERS, claudeApp = claudeAppHere(), platform = process.platform } = {}) {
  const info = raw.info || {};
  const events = Array.isArray(raw.events) ? raw.events : [];
  const startedEvent = events.find((e) => e && e.t === 'started');
  const endedEvents = events.filter((e) => e && e.t === 'ended');
  const ended = endedEvents[endedEvents.length - 1] || null;
  const lastTs = events.reduce((t, e) => (e && Number.isFinite(e.ts) ? Math.max(t, e.ts) : t), 0);
  const startedAt = Date.parse(info.started_at) || (startedEvent && (Date.parse(startedEvent.started_at) || startedEvent.ts)) || (events[0] && events[0].ts) || now;
  const live = info.status === 'recording' && !ended;
  const endedAt = Date.parse(info.ended_at) || (ended && ended.ts) || (live ? now : lastTs) || now;

  // Recording time: time since the start less the paused (and asleep) time before it, as in the VideoDB player.
  const stretches = mutedSpansFrom(events, startedAt, endedAt);
  const pausedWall = stretches.filter((s) => s.kind === 'paused');
  const notCaptured = stretches.filter((s) => s.kind === 'paused' || s.kind === 'slept');
  const rec = (wallSec) => {
    let cut = 0;
    for (const p of notCaptured) {
      if (wallSec <= p.from) break;
      cut += Math.min(wallSec, p.to) - p.from;
    }
    return Math.max(0, wallSec - cut);
  };
  const recordedSec = rec(Math.max(0, (endedAt - startedAt) / 1000));
  // lines: all there is to read. segments: the ones with a speaker, which every number is made from.
  const lines = T.linesFrom(events, startedAt).map((s) => ({ ...s, start: rec(s.start), end: rec(s.end) }));
  const segments = lines.filter((s) => !s.unnamed);
  const lastEnd = segments.reduce((n, s) => Math.max(n, s.end), 0);
  const spanSec = Math.max(1, recordedSec, lastEnd);
  const durationSec = Number(info.duration_sec) || (ended && Number(ended.duration_sec)) || recordedSec || spanSec;
  const rel = (ts) => Math.max(0, Math.min(spanSec, rec((Number(ts) - startedAt) / 1000)));

  const pauses = pausedWall.map((p) => ({ at: rec(p.from), sec: p.to - p.from })).filter((p) => p.sec >= 1);
  const muted = stretches
    .filter((s) => s.kind === 'muted')
    .map((s) => ({ from: rec(s.from), to: rec(s.to), kind: 'muted', src: s.src }))
    .filter((s) => s.to > s.from);
  // A pause or a sleep is a break too: a stretch of talk does not run across it, nor across a muted stretch.
  const sleeps = stretches.filter((s) => s.kind === 'slept').map((s) => ({ from: rec(s.from), to: rec(s.from) }));
  const breaks = [...muted, ...pauses.map((p) => ({ from: p.at, to: p.at })), ...sleeps];
  const metrics = computeMetrics(segments, spanSec, { mutedSpans: breaks });
  const turns = mergeTurns(segments, 2);
  const people = peopleOf(segments);
  const longestTurn = longestStretch(segments, 'me', { mutedSpans: breaks, nowSec: spanSec });
  const pausedSec = pauses.reduce((n, p) => n + p.sec, 0);

  // A window recorded at some point: the gray-card stretches and the window changes go on the tape.
  const screenInfo = info.screen && typeof info.screen === 'object' ? info.screen : null;
  const windowRecorded = Boolean(screenInfo && screenInfo.recorded === true);
  const firstApp = windowRecorded ? clip((Array.isArray(screenInfo.apps) && screenInfo.apps[0]) || screenInfo.app, 60) || null : null;
  const windowAwaySpans = windowRecorded
    ? windowAway(events, startedAt, endedAt, firstApp)
        .map((s) => ({ from: rec(s.from), to: rec(s.to), reason: s.reason, app: s.app ? clip(s.app, 60) : null, ...(s.frozen ? { frozen: true } : {}) }))
        .filter((s) => s.to - s.from >= 1)
    : [];
  const windowMoves = windowRecorded ? windowChanges(events, startedAt).map((c) => ({ at: rel(startedAt + c.at * 1000), app: c.app ? clip(c.app, 60) : null })) : [];

  const nudges = events
    .filter((e) => e && e.t === 'nudge' && e.message)
    .map((e) => ({ at: rel(e.ts), message: clean(e.message, 400), kind: e.kind || null, source: e.source === 'ai' || e.kind === 'ai' ? 'ai' : 'rules' }));
  const alerts = events.filter((e) => e && e.t === 'alert').map((e) => ({ at: rel(e.ts), label: clean(e.label, 60) || 'Live agent', text: clean(e.text, 400) }));
  const pins = pinsFrom(events, segments, spanSec);

  const exp = info.export && typeof info.export === 'object' ? info.export : null;
  const expStatus = exp ? String(exp.status || '') : '';
  const playerUrl = expStatus === 'ready' ? safeUrl(exp.player_url) : null;
  let recording;
  if (playerUrl) recording = { status: 'ready', playerUrl, lengthSec: Number(exp.length_sec) || null, videoId: safeVideoId(exp.video_id) };
  else if (live) recording = { status: 'live', playerUrl: null };
  else if (expStatus === 'failed') recording = { status: 'failed', playerUrl: null, ...(exp.source === 'file' ? { file: true } : {}) };
  else if (expStatus === 'ready') recording = { status: 'none', playerUrl: null }; // ready, but no link the page can open
  else recording = { status: info.capture_session_id ? 'pending' : 'none', playerUrl: null };
  // The recording is a file this computer sends to VideoDB after the call: where that stands.
  const delivering = expStatus === 'pending' && exp.stage === 'delivering';
  if (delivering && recording.status === 'pending') {
    const d = exp.delivery && typeof exp.delivery === 'object' ? exp.delivery : {};
    // The number beside Processing, decided once for every surface (lib/progress-display.js).
    const percent = ProgressDisplay.shownPercent(d, { saved: true });
    const endsAt = ProgressDisplay.shownEndsAt(d, typeof d.ends_at === 'string' ? Date.parse(d.ends_at) : NaN, { saved: true });
    recording.delivery = { state: ['finishing', 'waiting', 'sending', 'retrying'].includes(d.state) ? d.state : 'waiting', percent, ...(endsAt !== null ? { endsAt } : {}) };
  }
  const { sent, partMissing } = recording.status === 'ready' ? runsOf(exp, events, startedAt, endedAt) : {};
  if (partMissing) {
    recording.partial = true;
    recording.partMissing = true;
  }
  if (recording.status === 'ready' && typeof exp.partial === 'string' && exp.partial) {
    // What was muted counts for the part that was sent.
    const from = sent ? sent.from : 0;
    const span = Math.max(0, sent ? sent.to - from : (endedAt - startedAt) / 1000);
    const muted = sent ? stretches.filter((s) => s.to > from).map((s) => ({ ...s, from: Math.max(0, s.from - from), to: s.to - from })).filter((s) => s.from < span) : stretches;
    const missing = exp.partial === 'missing_audio_sources' ? missingSound(events, muted, span, platform) : undefined;
    if (missing !== null) {
      recording.partial = true;
      recording.partialReason = exp.partial;
      if (missing) recording.missingSound = missing;
    }
  }
  // The shown times leave pauses out, and the file keeps them: the player needs its own time for a moment (play-time.js).
  const clock = recording.status === 'ready' ? fileClock({ info, events }) : null;
  if (clock) recording.clock = { ...clock, skips: notCaptured.map((p) => ({ at: rec(p.from), sec: p.to - p.from })) };
  const fromFile = exp?.source === 'file' || (recording.status !== 'ready' && info.capture_local === true);
  // The link opens a video of the window only in VideoDB's own export; Call.md's mixed recording (mix.js) is the audio over a card, so it is Listen.
  const video = windowRecorded && !(exp && exp.source === 'mix');

  const coachFile = raw.coach && typeof raw.coach === 'object' ? raw.coach : null;
  const coachStatus = coachFile ? String(coachFile.status || 'none') : 'none';
  const ai = coachStatus === 'ready' && coachFile.review && typeof coachFile.review === 'object' ? coachFile.review : null;

  const summaryFile = raw.summaryData && typeof raw.summaryData === 'object' ? raw.summaryData : null;
  const summary = summaryText(raw.summary); // never summary.md's metadata block, which lists the invitees
  const summaryStatus = summary ? 'ready' : summaryFile?.status || 'none';
  const model = {
    title: clip(info.title, 200) || 'Meeting',
    meetingId: info.meeting_id || null,
    // The meeting's folder on this computer, for "Ask Claude". Only the page's own link uses it.
    dir: typeof raw.dir === 'string' && path.isAbsolute(raw.dir) ? raw.dir : null,
    startedAt,
    endedAt,
    live,
    spanSec,
    durationSec,
    attendees: (Array.isArray(info.attendees) ? info.attendees : []).map((a) => clean(typeof a === 'string' ? a : a && (a.name || a.email), 80)).filter(Boolean),
    segments,
    lines,
    turns,
    people, // the other side's people, when their speakers were labelled: [{ person, label, shade, sec }]
    metrics,
    longestTurn,
    pace: metrics.pace || null,
    hasSpeech: segments.length > 0,
    talkShareKnown: metrics.heardSec.me + metrics.heardSec.them > 0,
    mutedNote: mutedNote(metrics.mutedSec),
    muted,
    pauses,
    pausedNote: pauses.length
      ? `${pauses.length === 1 ? `Paused once, for ${dur(pausedSec)}` : `Paused ${pauses.length} times, ${dur(pausedSec)} in all`}. ${
        !fromFile ? 'Times match the recording, so paused time is left out.'
          : pauses.length === 1 ? 'Times skip the pause, and the recording keeps it as silence.' : 'Times skip the pauses, and the recording keeps them as silence.'}`
      : null,
    nudges,
    alerts,
    pins, // moments pinned from the live transcript: [{ at, src, name, text }]
    recording,
    pageStage: expStatus === 'pending' ? (delivering && !exp.delivery?.uploaded ? 'uploading' : 'processing') : expStatus,
    video,
    windowRecorded,
    windowApp: firstApp,
    windowAway: windowAwaySpans,
    windowChanges: windowMoves,
    summary,
    summaryStatus,
    summaryDetails: summaryFile?.status === 'ready' && summaryFile.markdown_hash === SUMMARY.summaryBodyHash(raw.summary) ? summaryFile.summary : null,
    summaryFailure: summaryStatus === 'failed' ? { reason: summaryFile.reason || 'error' } : null,
    charts: bucketize(segments, spanSec),
    coachStatus,
    coachFailure: coachStatus === 'failed' ? { reason: coachFile.reason || 'error', consoleUrl: safeUrl(coachFile.console_url) } : null,
    coachCustom: Boolean(coachFile && coachFile.prompt_custom),
    generatedAt: now,
  };
  // The recording is a video in the account: Claude can find it with VideoDB connected.
  model.connect = recording.status === 'ready' && recording.videoId ? connectOffer(servers) : null;
  model.servers = servers;
  model.claudeApp = Boolean(claudeApp);
  model.rules = ruleCoach(model);
  model.coach = ai ? normalizeAi(ai, spanSec) : model.rules;
  model.coachSource = ai ? 'ai' : 'rules';
  // Wait only within the limits, measured from times the files give; a time in the future does not stretch them.
  const waiting = (since, limit) => Number.isFinite(since) && since > 0 && now - since >= -CLOCK_SKEW_MS && now - since < limit;
  const endedKnown = Date.parse(info.ended_at) || (ended && ended.ts) || lastTs || Date.parse(info.started_at) || 0;
  // The mixed recording: one Call.md began later (a meeting from before an update) waits from then, and one VideoDB is rendering waits for its render.
  const known = (v) => (Number(v) > 0 && Number(v) - now <= CLOCK_SKEW_MS ? Number(v) : 0);
  const mixSince = expStatus === 'pending' ? known(exp.since) : 0;
  const renderAt = expStatus === 'pending' && exp.stage === 'mixing' && exp.render ? known(exp.render.started_at) : 0;
  // A file being sent from this computer: the page keeps looking as long as it does for a render.
  const sendAt = delivering ? mixSince || endedKnown : 0;
  const recordingUntil = Math.max(endedKnown + RECORDING_WAIT_MS, mixSince ? mixSince + RECORDING_WAIT_MS : 0, renderAt ? renderAt + RENDER_WAIT_MS : 0, sendAt ? sendAt + RENDER_WAIT_MS : 0);
  // The mixed recording is being saved as a video in the account: the page keeps looking for a while, so "Ask ChatGPT" appears by itself.
  const saving = recording.status === 'ready' && exp.source === 'mix' && !recording.videoId && exp.save && typeof exp.save === 'object' && !exp.save.status;
  const savingSince = saving ? known(exp.save.since) : 0;
  model.pending = {
    recording: recording.status === 'pending' && waiting(endedKnown, recordingUntil - endedKnown),
    coach: coachStatus === 'pending' && waiting(Number(coachFile.at), COACH_WAIT_MS),
    summary: summaryStatus === 'pending' && waiting(Number(summaryFile.at), COACH_WAIT_MS),
    video: Boolean(savingSince) && waiting(savingSince, VIDEO_WAIT_MS),
  };
  // When each wait runs out (epoch ms).
  model.waitUntil = {
    recording: model.pending.recording ? recordingUntil : null,
    coach: model.pending.coach ? Number(coachFile.at) + COACH_WAIT_MS : null,
    summary: model.pending.summary ? Number(summaryFile.at) + COACH_WAIT_MS : null,
    video: model.pending.video ? savingSince + VIDEO_WAIT_MS : null,
  };
  model.summaryTimedOut = summaryStatus === 'pending' && !model.pending.summary;
  model.coachTimedOut = coachStatus === 'pending' && !model.pending.coach;
  // The player on the page: VideoDB's own player, embedded.
  model.embedHosts = playerHosts(servers);
  model.embed = model.recording.status === 'ready' ? embedUrl(model.recording.playerUrl, servers) : null;
  // A page with the player never reloads by itself: that would stop the recording mid-play.
  model.refresh = !live && !model.embed && (model.pending.recording || model.pending.coach || model.pending.summary || model.pending.video);
  return model;
}

// Coaching needs a conversation you took part in: enough speech in all, and some of it yours.
// A webinar you only listened to gets its page, without a coach's take.
const MIN_COACH_TOTAL_SEC = 45;
const MIN_COACH_YOU_SEC = 20;
/** Whether a call has enough speech, and enough of yours, to coach: { me, them } in seconds. */
function coachable(speechSec = {}) {
  const me = Number(speechSec.me) || 0;
  const them = Number(speechSec.them) || 0;
  return me >= MIN_COACH_YOU_SEC && me + them >= MIN_COACH_TOTAL_SEC;
}
const NO_COACH = "No coach's take: you spoke too little in this call for one.";
const NO_SPEECH = 'No speech was transcribed in this call.';

/** The embeddable form of a VideoDB player link (…/watch?v=ID → …/embed?v=ID), or null for any other link. */
function embedUrl(playerUrl, servers = SERVERS) {
  try {
    const u = new URL(String(playerUrl || ''));
    if (u.protocol !== 'https:' || !playerHosts(servers).includes(u.host) || u.pathname !== '/watch') return null;
    const v = u.searchParams.get('v');
    if (!v || !/^[A-Za-z0-9_-]{4,64}$/.test(v)) return null;
    return `https://${u.host}/embed?v=${encodeURIComponent(v)}`;
  } catch {
    return null;
  }
}

function normalizeAi(ai, spanSec = Infinity) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  // A time outside the recording cannot be found in the player, so it is dropped.
  const at = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' && Number(v) >= 0 && Number(v) <= spanSec + 5 ? Number(v) : null);
  return {
    headline: clean(ai.headline, 240),
    summary: clean(ai.summary, 900),
    strengths: arr(ai.strengths).map((s) => ({ point: clean(s.point, 400), at: at(s.at) })).filter((s) => s.point),
    improvements: arr(ai.improvements).map((s) => ({ point: clean(s.point, 400), at: at(s.at), try: clean(s.try, 300) || null })).filter((s) => s.point),
    moments: arr(ai.moments)
      .map((s) => ({ at: at(s.at), kind: 'note', title: clean(s.title, 120), note: clean(s.note, 300) }))
      .filter((s) => s.at !== null && (s.title || s.note)),
    habits: arr(ai.habits).map((h) => clean(h, 200)).filter(Boolean),
  };
}

// ------------------------------------------------------- the rules coach

/**
 * The coach's take from the numbers alone: always available, no AI needed.
 * It is the whole review when the AI coach is off or failed, and the quick
 * take while the AI coach is still writing.
 */
function ruleCoach(model) {
  const m = model.metrics;
  const total = m.speechSec.me + m.speechSec.them;
  const moments = ruleMoments(model);
  const checkAudio = "If people were talking, check that Call.md can use your microphone and your computer's audio.";
  if (!model.hasSpeech) {
    return { headline: 'No speech was transcribed.', summary: checkAudio, strengths: [], improvements: [], moments, habits: [] };
  }
  if (total < 45) {
    return {
      headline: 'Too little was said for a review.',
      summary: `Call.md heard less than a minute of conversation. ${checkAudio}`,
      strengths: [],
      improvements: [],
      moments,
      habits: [],
    };
  }
  // With one side muted while the other spoke, there is no talk share to judge.
  const known = model.talkShareKnown !== false;
  const share = known ? m.talkRatio.me : 0.5;
  const P = pctOf(share);
  // Questions are expected per minute both sides could be heard.
  const heardSec = Number.isFinite(m.audibleSec) ? m.audibleSec : model.spanSec;
  const minutes = heardSec / 60;
  const qMe = m.questions.me;
  const qThem = m.questions.them;
  const unanswered = m.unanswered;
  const strengths = [];
  const improvements = [];

  if (unanswered.length) {
    const q = clip(unanswered[0].text, 140);
    improvements.push({
      title: 'answer every question they ask',
      point: unanswered.length === 1 ? `One of their questions got no reply: "${q}"` : `${unanswered.length} of their questions got no reply, for example "${q}"`,
      at: unanswered[0].at,
      try: 'Answer their question in a sentence or two, then check: "Did that answer it?"',
    });
  } else if (qThem >= 2) {
    strengths.push({ point: `You replied to every question they asked (${qThem}).`, at: null });
  }

  if (known && share > 0.75) {
    improvements.push({ title: 'talk less, ask more', point: `You did ${P}% of the talking.`, at: null, try: 'After each point, hand it back with a question, for example "How does that compare with what you do today?"' });
  } else if (known && share > 0.65) {
    improvements.push({ title: 'talk less, ask more', point: `You did ${P}% of the talking, a good deal more than them.`, at: null, try: 'Make your point in two or three sentences, then ask them something.' });
  } else if (known && share >= 0.3 && share <= 0.6) {
    strengths.push({ point: `A balanced conversation: you did ${P}% of the talking and they did ${100 - P}%.`, at: null });
  } else if (known && share < 0.3 && qMe >= 2) {
    strengths.push({ point: `You mostly listened: they did ${100 - P}% of the talking.`, at: null });
  }

  const lt = model.longestTurn;
  const ltSec = lt ? lt.end - lt.start : 0;
  if (ltSec > 90) {
    improvements.push({ title: 'shorter turns', point: `Your longest stretch ran ${dur(ltSec)} without them speaking.`, at: lt.start, try: 'Pause after about 45 seconds and check in: "Does that match what you need?"' });
  } else if (lt && ltSec <= 45 && m.speechSec.me >= 120) {
    strengths.push({ point: `You kept your turns short; the longest ran ${dur(ltSec)}.`, at: lt.start });
  }

  if (minutes >= 5) {
    if (qMe >= Math.max(3, minutes / 4)) {
      const every = Math.max(1, Math.round(minutes / qMe));
      strengths.push({ point: `You asked ${qMe} questions, about one ${every === 1 ? 'a minute' : `every ${every} minutes`}.`, at: null });
    } else if (qMe < minutes / 8) {
      const n = qMe === 0 ? 'no questions' : qMe === 1 ? 'one question' : `${qMe} questions`;
      const span = model.mutedNote ? `${dur(heardSec)} of unmuted time` : dur(model.durationSec);
      improvements.push({ title: 'more questions', point: `You asked ${n} in ${span}.`, at: null, try: 'Ask one open question in each part of the call, starting with what, how or why.' });
    }
  }

  // The same pace as the live coach measures, and the same line for "fast".
  if (model.pace && model.pace > DEFAULTS.paceWpm) {
    improvements.push({ title: 'slow down', point: `You spoke fast, about ${model.pace} words a minute while speaking.`, at: null, try: 'Slow down on numbers and names, and pause after each key point.' });
  } else if (model.pace && model.pace >= 120 && model.pace <= 170 && strengths.length < 2) {
    strengths.push({ point: `Your pace was easy to follow, about ${model.pace} words a minute.`, at: null });
  }

  if (minutes >= 8 && looksEnglish(model.segments)) {
    const close = closingSteps(model);
    if (close) strengths.push({ point: `You closed with next steps: "${clip(close.text, 100)}"`, at: close.at });
    else improvements.push({ title: 'close with next steps', point: "I didn't hear clear next steps in the last few minutes.", at: null, try: 'Before you hang up, agree who does what by when, and say it back.' });
  }

  let headline;
  if (known && share > 0.65) headline = `You carried most of this call, with ${P}% of the talking.`;
  else if (unanswered.length) headline = `A good conversation, but ${unanswered.length === 1 ? 'one of their questions' : `${unanswered.length} of their questions`} went unanswered.`;
  else if (!improvements.length && strengths.length >= 2) headline = 'A well-run call. Keep doing what you did here.';
  else if (improvements.length) headline = `A solid call. One thing to work on: ${improvements[0].title}.`;
  else if (known) headline = `A steady call: you did ${P}% of the talking.`;
  else headline = 'A steady call.';

  const asked = qMe === 0 ? 'asked no questions' : qMe === 1 ? 'asked one question' : `asked ${qMe} questions`;
  let theirs = '';
  if (qThem && unanswered.length) theirs = `, and ${unanswered.length} of their ${qThem} question${qThem === 1 ? '' : 's'} got no reply`;
  else if (qThem === 1) theirs = ', and replied to the one question they asked';
  else if (qThem > 1) theirs = `, and replied to all ${qThem} of theirs`;
  const lead = known ? `you did ${P}% of the talking${model.mutedNote ? ' while both sides could be heard' : ''}, ${asked}` : `you ${asked}`;
  const summary = `Over ${dur(model.durationSec)} ${lead}${theirs}.`;
  const habits = improvements.map((i) => i.try).filter(Boolean).slice(0, 3);
  if (!habits.length) habits.push('Open with a question about their goals, and close by agreeing on next steps.');
  return { headline, summary, strengths: strengths.slice(0, 4), improvements: improvements.slice(0, 4), moments, habits };
}

/** Next-step language near the end of the call, as the sentence that has it. */
function closingSteps(model) {
  const window = Math.min(360, Math.max(240, model.spanSec * 0.2));
  const from = model.spanSec - window;
  for (let i = model.segments.length - 1; i >= 0; i -= 1) {
    const s = model.segments[i];
    if (s.end < from) break;
    if (NEXT_STEPS.test(s.text)) {
      const sentence = (s.text.match(/[^.?!]+[.?!]?/g) || [s.text]).find((x) => NEXT_STEPS.test(x)) || s.text;
      return { at: s.start, text: sentence.trim() };
    }
  }
  return null;
}

function ruleMoments(model) {
  const out = [];
  for (const n of model.nudges) out.push({ at: n.at, kind: 'coach', title: 'Coach tip during the call', note: n.message });
  for (const q of model.metrics.unanswered) out.push({ at: q.at, kind: 'question', title: 'Their question went unanswered', note: `"${clip(q.text, 160)}"` });
  const lt = model.longestTurn;
  if (lt && lt.end - lt.start > 60) out.push({ at: lt.start, kind: 'monologue', title: `Your longest stretch, ${dur(lt.end - lt.start)}`, note: `"${clip(lt.text, 140)}"` });
  for (const a of model.alerts) out.push({ at: a.at, kind: 'alert', title: a.label, note: a.text });
  const close = model.spanSec >= 480 ? closingSteps(model) : null;
  if (close) out.push({ at: close.at, kind: 'steps', title: 'Next steps', note: `"${clip(close.text, 160)}"` });
  return out.sort((a, b) => a.at - b.at).slice(0, 10);
}

// ------------------------------------------------------------- markdown

/** The date and time in the reader's own format (system locale). */
function longWhen(ms) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' }).format(new Date(ms));
}

const stamp = (at) => (at === null || at === undefined ? '' : ` (${T.formatClock(at)})`);

/** coach-review.md: the coach's take, the moments and the numbers. Times are positions in the recording. */
function renderCoachMarkdown(model) {
  const c = model.coach;
  const m = model.metrics;
  const lines = [`# Coach's review: ${mdText(model.title)}`, ''];
  lines.push(`**Date:** ${longWhen(model.startedAt)}`);
  lines.push(`**Duration:** ${dur(model.durationSec)}`);
  if (model.recording.status === 'ready') lines.push(`**Recording:** [${model.video ? 'Watch' : 'Listen'} in the VideoDB player](${model.recording.playerUrl})`);
  else if (model.recording.status === 'pending') lines.push('**Recording:** processing');
  else if (model.recording.status === 'failed') lines.push(model.recording.file ? '**Recording:** could not be processed' : '**Recording:** could not be prepared');
  if (model.coachSource !== 'ai' && !coachable(m.speechSec)) {
    lines.push('', model.hasSpeech ? NO_COACH : NO_SPEECH, '');
    return `${lines.join('\n')}\n`;
  }
  lines.push(`**Written by:** ${model.coachSource === 'ai' ? 'the AI coach, following your coach prompt' : "a quick take from the call's numbers"}`);
  lines.push('', "## The coach's take", '', `**${mdText(c.headline)}**`, '');
  if (c.summary) lines.push(mdText(c.summary), '');
  if (c.strengths.length) {
    lines.push('## What went well', '');
    for (const s of c.strengths) lines.push(`- ${mdText(s.point)}${stamp(s.at)}`);
    lines.push('');
  }
  if (c.improvements.length) {
    lines.push('## What to work on', '');
    for (const s of c.improvements) lines.push(`- ${mdText(s.point)}${stamp(s.at)}${s.try ? ` Try: ${mdText(s.try)}` : ''}`);
    lines.push('');
  }
  if (c.habits.length) {
    lines.push('## For your next call', '');
    for (const h of c.habits) lines.push(`- ${mdText(h)}`);
    lines.push('');
  }
  const moments = momentsFor(model);
  if (moments.length) {
    lines.push('## Moments to revisit', '');
    for (const mo of moments) lines.push(`- **[${T.formatClock(mo.at)}] ${mdText(mo.title)}:** ${mdText(mo.note)}`);
    lines.push('');
  }
  lines.push('## The numbers', '');
  if (!model.hasSpeech) lines.push('- No speech was transcribed.');
  else if (model.talkShareKnown) lines.push(`- Talk share: You ${pctOf(m.talkRatio.me)}%, Them ${pctOf(m.talkRatio.them)}%`);
  else lines.push('- Talk share: not measured, because one side was muted while the other spoke');
  if (model.mutedNote) lines.push(`- ${model.mutedNote}`);
  if (model.pausedNote) lines.push(`- ${model.pausedNote}`);
  if (model.pace) lines.push(`- Your pace while speaking: ${model.pace} words per minute`);
  lines.push(`- Questions: you asked ${m.questions.me}, they asked ${m.questions.them}`);
  if (model.longestTurn) lines.push(`- Longest stretch without them speaking: ${dur(model.longestTurn.end - model.longestTurn.start)}, at ${T.formatClock(model.longestTurn.start)}`);
  lines.push(`- Their questions with no reply: ${m.unanswered.length}`);
  lines.push(`- Coach tips during the call: ${model.nudges.length}`);
  lines.push('', '---', `*Updated ${new Date(model.generatedAt).toISOString()}.*`, '');
  return lines.join('\n');
}

/** The AI coach's moments plus the call's own: every live tip and alert, and unanswered questions it did not cover. */
function momentsFor(model) {
  if (model.coachSource !== 'ai') return model.coach.moments;
  const ai = model.coach.moments;
  const extra = model.rules.moments.filter((r) => r.kind === 'coach' || r.kind === 'alert' || (r.kind === 'question' && !ai.some((a) => Math.abs(a.at - r.at) < 20)));
  return [...ai, ...extra].sort((a, b) => a.at - b.at).slice(0, 14);
}

// The pages are drawn by lib/review-page, which reads this module's model and helpers: loaded on first use, so
// either module can be required first.
const page = () => require('./review-page');

/** coach-review.md for one meeting folder, as it should be now: { name, text, model }. */
function reviewFile(dir, { now = Date.now(), claudeApp, info, read } = {}) {
  const model = buildReview(loadMeeting(dir, info, { read }), { now, ...(claudeApp === undefined ? {} : { claudeApp }) });
  return { name: COACH_MD, text: renderCoachMarkdown(model), model };
}

/** Writes coach-review.md for one meeting folder. */
function writeReview(dir, { capture, ...options } = {}) {
  const { name, text, model } = reviewFile(dir, options);
  const md = path.join(dir, name);
  if (store.writeFileAtomic(md, text, undefined, { capture }) === false) return false;
  return { md, model };
}

module.exports = {
  reviewFile,
  coachable,
  COACH_MD,
  COACH_JSON,
  RECORDING_WAIT_MS,
  RENDER_WAIT_MS,
  DELIVERY_WAIT_MS,
  connectOffer,
  playerHosts,
  playerLink,
  embedUrl,
  VIDEO_WAIT_MS,
  COACH_WAIT_MS,
  loadMeeting,
  mergeTurns,
  bucketize,
  buildReview,
  windowAway,
  windowChanges,
  ruleCoach,
  renderCoachMarkdown,
  // The page never names the calendar's invitees: its owner can share it with anyone. They stay on this computer
  // (the Call.md window's own view). Speaker names come from the transcript (Speaker names in Settings) and stay.
  // The page plays a stream only when lib/pages.js would count it as played (pageStream); else the player link shows.
  renderSharedHtml: (model, { streamUrl } = {}) => page().renderSharedHtml({ ...model, attendees: [] }, pageStream(streamUrl)),
  askLinks,
  askPrompt,
  miniMarkdown: (text) => page().miniMarkdown(text),
  writeReview,
  esc: (s) => page().esc(s),
  // For the page (lib/review-page).
  SPEAKER,
  NO_COACH,
  NO_SPEECH,
  NO_MICROPHONE,
  NO_SIDE,
  clip,
  clockOf,
  dur,
  pctOf,
  longWhen,
  momentsFor,
};
