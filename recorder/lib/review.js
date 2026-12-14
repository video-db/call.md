'use strict';

/**
 * The call review: after a meeting, the coach's take on the whole call as
 * coach-review.md, and a page (review.html) with that take, charts, the
 * recording link, moments to revisit and the transcript.
 *
 * The page is one self-contained file with no scripts: a strict CSP, every
 * piece of meeting text escaped, charts drawn in HTML and CSS (an SVG path
 * only for the pace line), hover details in CSS. While the recording or the
 * AI coach's review is still on its way, the page refreshes itself every 15
 * seconds (browsers keep the scroll position). It stops once both are in,
 * when either one failed, and after the wait limits, whatever the files say.
 * A static page cannot stop on its own, so the recorder writes it again at
 * those moments.
 *
 * Every time on the page is a position in the recording: paused time is left
 * out, so the times match the VideoDB player (Call.md's mixed recording runs
 * on the same clock, mix.js). Talk share counts only the time both sides
 * could be heard.
 *
 * A meeting that recorded a window at some point (info.screen.recorded)
 * offers to watch the recording when the link is VideoDB's own export;
 * otherwise it stays Listen, even when the export holds a gray video track,
 * and always for Call.md's mixed recording, which is the audio over a card.
 * The tape marks where the window showed a gray card (minimized, its app
 * hidden, or the screen off) and where the recording moved to another
 * window. Only app names are known here.
 *
 * A shared page (renderSharedHtml) is the same page published for anyone
 * with the link: it plays the stream itself, since the published page may
 * not embed the player, and leaves out what only works on this computer
 * (the refresh, the Ask links, the local files).
 *
 * Pure apart from loadMeeting and writeReview.
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');
const T = require('./transcript');
const { DEFAULTS, computeMetrics, longestTurn: longestStretch, mutedSpansFrom, shorten, words } = require('./coach');
const { SUMMARY_PLACEHOLDER, mdText, mutedNote } = require('./export-md');
const { SERVERS, SERVER_SETS } = require('./release');
const { VIDEODB: V } = require('./theme');
const { timeLeft } = require('./menus'); // the same words as the menu's sending line
const { appPath } = require('./assistants');
const { MARKS } = require('../ui/marks'); // the assistants' marks, as on the controls

const REVIEW_HTML = 'review.html';
const COACH_MD = 'coach-review.md';
const COACH_JSON = 'coach.json';
const REFRESH_SEC = 15;
const RECORDING_WAIT_MS = 60 * 60 * 1000; // as long as the recorder keeps asking VideoDB for the recording
const RENDER_WAIT_MS = 2 * 60 * 60 * 1000; // and for the mixed recording while VideoDB renders it
const COACH_WAIT_MS = 10 * 60 * 1000;
const VIDEO_WAIT_MS = 15 * 60 * 1000; // the page looks this long for the mixed recording to be saved as a video (for "Ask ChatGPT")
const DELIVERY_WAIT_MS = 26 * 60 * 60 * 1000; // a recording file sent from this computer: the capture program keeps trying for a day
const CLOCK_SKEW_MS = 60 * 1000;

const SPEAKER = { me: 'You', them: 'Them' };
const clean = (s, max = 400) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
const clip = (s, max) => shorten(clean(s, 4000), max);
const pctOf = (x) => Math.round((Number(x) || 0) * 100);
/** One way to write a length everywhere: "45s", "1m 58s", "2h 10m". */
const dur = (sec) => T.formatDuration(sec);
/** A position in the recording, the way players show it: "0:42", "12:03", "1:02:05". */
const clockOf = (sec) => T.formatClock(sec).replace(/^0(\d)/, '$1');

// ----------------------------------------------------------------- data

function loadMeeting(dir) {
  return {
    dir,
    info: store.readJson(path.join(dir, 'info.json'), null) || {},
    events: store.readJsonLines(path.join(dir, 'events.jsonl')),
    summary: store.readText(path.join(dir, 'summary.md')) || '',
    coach: store.readJson(path.join(dir, COACH_JSON), null),
  };
}

/** Consecutive lines from one speaker, gaps under gapSec, no one else in between. */
function mergeTurns(segments, gapSec = 2) {
  const turns = [];
  for (const s of segments) {
    const cur = turns[turns.length - 1];
    if (cur && cur.src === s.src && (cur.person || null) === (s.person || null) && s.start - cur.end < gapSec) {
      cur.end = Math.max(cur.end, s.end);
      cur.texts.push(s.text);
    } else {
      turns.push({ src: s.src, start: s.start, end: s.end, texts: [s.text], ...(s.person ? { person: s.person, name: s.name, shade: s.shade } : {}) });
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

function safeUrl(u) {
  return typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : null;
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
    servers.claude ? { id: 'claude', label: 'Connect Claude', href: servers.claude } : null,
    servers.chatgpt ? { id: 'chatgpt', label: 'Connect ChatGPT', href: servers.chatgpt } : null,
  ].filter(Boolean);
  if (links.length) {
    return { links, note: 'This recording is in your VideoDB account. With VideoDB connected, Claude and ChatGPT find it in any chat, with all your other recordings. Use the account you signed in to Call.md with.' };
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
  // The Claude app when it is installed (and Settings, Ask says App), else claude.ai: as Ask on the controls opens it.
  if (videoId) links.push({ id: 'claude', name: 'Claude', href: `${m.claudeApp ? CLAUDE_CHAT : CLAUDE_WEB}?q=${encodeURIComponent(askPrompt.claudeChat(m.title, videoId, servers))}` });
  if (m.claudeApp && typeof m.dir === 'string' && isAbsolute(m.dir)) {
    links.push({ id: 'claude-files', name: 'Claude with your files', href: `${CLAUDE_COWORK}?q=${encodeURIComponent(askPrompt.claude(m.title))}&folder=${encodeURIComponent(m.dir)}` });
  }
  if (videoId) links.push({ id: 'chatgpt', name: 'ChatGPT', href: `${CHATGPT_OPEN}?q=${encodeURIComponent(askPrompt.chatgpt(m.title, videoId, servers))}` });
  return links;
}

/** What the page says beside the links. */
function askNote(links) {
  const has = (id) => links.some((l) => l.id === id);
  const parts = [];
  if (has('claude') || has('chatgpt')) parts.push(has('claude') && has('chatgpt') ? 'Claude and ChatGPT need VideoDB connected there.' : has('claude') ? 'Claude needs VideoDB connected there.' : 'ChatGPT needs the VideoDB app connected there.');
  if (has('claude-files')) parts.push('Claude with your files opens this meeting\u2019s folder in Claude Cowork, on paid Claude plans, and asks you first.');
  return parts.join(' ');
}

/** The written summary from summary.md (Overview onward), or null while it is the placeholder. */
function summaryBody(text) {
  if (!text || text.includes(SUMMARY_PLACEHOLDER)) return null;
  const at = text.search(/^## /m);
  if (at < 0) return null;
  let body = text.slice(at);
  const foot = body.search(/^---\s*$/m);
  if (foot >= 0) body = body.slice(0, foot);
  body = body.trim();
  return body.length > 20 ? body : null;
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

function buildReview(raw, { now = Date.now(), servers = SERVERS, claudeApp = claudeAppHere() } = {}) {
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
  const segments = T.segmentsFrom(events, startedAt).map((s) => ({ ...s, start: rec(s.start), end: rec(s.end) }));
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
    const percent = Number.isFinite(Number(d.percent)) && d.percent !== null ? Math.min(100, Math.max(0, Math.round(Number(d.percent)))) : null;
    const endsAt = typeof d.ends_at === 'string' ? Date.parse(d.ends_at) : NaN;
    recording.delivery = { state: ['finishing', 'waiting', 'sending', 'retrying'].includes(d.state) ? d.state : 'waiting', percent, ...(Number.isFinite(endsAt) ? { endsAt } : {}) };
  }
  // It stopped early (the capture ended by itself): the end of the call may be missing.
  if (recording.status === 'ready' && typeof exp.partial === 'string' && exp.partial) recording.partial = true;
  // The link opens a video of the window only in VideoDB's own export; Call.md's mixed recording (mix.js) is the audio over a card, so it is Listen.
  const video = windowRecorded && !(exp && exp.source === 'mix');

  const coachFile = raw.coach && typeof raw.coach === 'object' ? raw.coach : null;
  const coachStatus = coachFile ? String(coachFile.status || 'none') : 'none';
  const ai = coachStatus === 'ready' && coachFile.review && typeof coachFile.review === 'object' ? coachFile.review : null;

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
      ? `${pauses.length === 1 ? `Paused once, for ${dur(pausedSec)}` : `Paused ${pauses.length} times, ${dur(pausedSec)} in all`}. Times match the recording, so paused time is left out.`
      : null,
    nudges,
    alerts,
    recording,
    video,
    windowRecorded,
    windowApp: firstApp,
    windowAway: windowAwaySpans,
    windowChanges: windowMoves,
    summary: summaryBody(raw.summary),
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
    video: Boolean(savingSince) && waiting(savingSince, VIDEO_WAIT_MS),
  };
  // When each wait runs out (epoch ms): the recorder writes the page again then, so it stops refreshing.
  model.waitUntil = {
    recording: model.pending.recording ? recordingUntil : null,
    coach: model.pending.coach ? Number(coachFile.at) + COACH_WAIT_MS : null,
    video: model.pending.video ? savingSince + VIDEO_WAIT_MS : null,
  };
  model.coachTimedOut = coachStatus === 'pending' && !model.pending.coach;
  // The player on the page: VideoDB's own player, embedded.
  model.embedHosts = playerHosts(servers);
  model.embed = model.recording.status === 'ready' ? embedUrl(model.recording.playerUrl, servers) : null;
  // A page with the player never reloads by itself: that would stop the recording mid-play.
  model.refresh = !live && !model.embed && (model.pending.recording || model.pending.coach || model.pending.video);
  return model;
}

/**
 * The sites a call's page may embed a player from: VideoDB's own player, and the player of the
 * servers this copy runs against when those are another set (a development run). The page's
 * content policy lists the same hosts and no other, so a page written on the real servers can
 * frame nothing but VideoDB's player.
 */
function playerHosts(servers = SERVERS) {
  const hosts = [];
  for (const set of [SERVER_SETS.production, servers]) {
    try {
      const u = new URL(set && set.player);
      if (u.protocol === 'https:' && !hosts.includes(u.host)) hosts.push(u.host);
    } catch {
      // a set without a player adds nothing
    }
  }
  return hosts;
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
  lines.push('', '---', `*The review page is ${REVIEW_HTML} in this folder. Updated ${new Date(model.generatedAt).toISOString()}.*`, '');
  return lines.join('\n');
}

/** The AI coach's moments plus the call's own: every live tip and alert, and unanswered questions it did not cover. */
function momentsFor(model) {
  if (model.coachSource !== 'ai') return model.coach.moments;
  const ai = model.coach.moments;
  const extra = model.rules.moments.filter((r) => r.kind === 'coach' || r.kind === 'alert' || (r.kind === 'question' && !ai.some((a) => Math.abs(a.at - r.at) < 20)));
  return [...ai, ...extra].sort((a, b) => a.at - b.at).slice(0, 14);
}

// ----------------------------------------------------------------- HTML

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const pos = (sec, span) => Math.max(0, Math.min(100, (sec / span) * 100));
const fixed = (n) => Number(n.toFixed(3));

// Lucide icons (ISC, ui/Lucide-LICENSE.txt), as in the app: 24 px grid, drawn in the text's colour.
const icon = (body) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
const ICONS = {
  bulb: icon('<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>'),
  bell: icon('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>'),
  question: icon('<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>'),
  monologue: icon('<path d="M17 6.1H3"/><path d="M21 12.1H3"/><path d="M15.1 18H3"/>'),
  steps: icon('<path d="M20 6 9 17l-5-5"/>'),
  play: icon('<polygon points="6 3 20 12 6 21 6 3"/>'),
  flag: icon('<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>'),
  chevron: icon('<path d="m9 18 6-6-6-6"/>'),
};
// The summary's to-do boxes (Lucide square and square-check-big), drawn as CSS masks so the markdown keeps plain list items.
const svgUrl = (body) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`)}")`;
const BOX = svgUrl('<rect width="18" height="18" x="3" y="3" rx="2"/>');
const BOX_DONE = svgUrl('<path d="M21 10.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.5"/><path d="m9 11 3 3L22 4"/>');

/**
 * The app's font and icon, written into every page: a page opened from its folder (file://) may not load a
 * font file beside it, and it has to look the same when it is opened on its own, later or elsewhere.
 */
let embedded = null;
function embeddedAssets() {
  if (embedded) return embedded;
  const read = (file) => {
    try {
      return fs.readFileSync(path.join(__dirname, '..', 'ui', file)).toString('base64');
    } catch {
      return null; // without the file the page falls back to the system font, and the brand icon to an orange dot
    }
  };
  const font = read(path.join('fonts', 'FigtreeVariable.woff2'));
  const logo = read('callmd-icon.png');
  embedded = {
    // Figtree, SIL Open Font License (ui/fonts/Figtree-LICENSE.txt).
    fontFace: font ? `@font-face { font-family: "Figtree"; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 360 900; font-display: block; }` : '',
    // A background, not an <img>: the page has no image elements, so none can come from meeting text.
    logoCss: logo ? `.brand-icon { background: url(data:image/png;base64,${logo}) center / cover; }` : '.brand-icon { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }',
  };
  return embedded;
}

function tipSide(p) {
  if (p < 18) return 'tip-l';
  if (p > 82) return 'tip-r';
  return 'tip-c';
}

/** Axis labels: at most six, the ends kept inside the track. Long calls hide every other one on a phone. */
function axisLabels(items, span) {
  return items
    .map(({ at, label, left }) => {
      const p = left === undefined ? pos(at, span) : left;
      const edge = p > 92 ? ' class="end"' : p < 4 ? ' class="start"' : '';
      return `<span${edge} style="left:${fixed(p)}%">${esc(label)}</span>`;
    })
    .join('');
}

/** The hero: who spoke when, with the coach's tips pinned where they fired. */
/** A turn's person as the page names them ("Priya", "Speaker A (2)"), or null for You and unlabelled lines. */
function personLabel(model, t) {
  if (t.src === 'me' || !t.person) return null;
  const p = (model.people || []).find((x) => x.person === t.person);
  return p ? p.label : t.name || null;
}

function renderTape(model) {
  const span = model.spanSec;
  const tickStep = [10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600].find((t) => span / t <= 5) || 3600;
  const ticks = [];
  for (let t = 0; t <= span + 0.5; t += tickStep) ticks.push(t);
  // With speaker names, the other side has a lane per person (the first six; the rest share "Others").
  const shown = model.people.slice(0, model.people.length > 6 ? 5 : 6);
  const shownIds = new Set(shown.map((p) => p.person));
  const laneOf = (t) => (t.src === 'me' ? 'me' : !model.people.length ? 'them' : shownIds.has(t.person || 'them') ? t.person || 'them' : 'others');
  const lane = (src) =>
    model.turns
      .filter((t) => laneOf(t) === src)
      .map((t) => {
        const left = pos(t.start, span);
        const width = Math.max(0.3, pos(t.end, span) - left);
        return `<span class="turn ${t.src}${Number.isInteger(t.shade) ? ` s${t.shade}` : ''}" style="left:${fixed(left)}%;width:${fixed(width)}%"><span class="tip ${tipSide(left)}"><b>${esc(dur(t.end - t.start))}</b> ${esc(personLabel(model, t) || SPEAKER[t.src])}, from ${esc(clockOf(t.start))}<span class="tip-quote" dir="auto">${esc(clip(t.text, 120))}</span></span></span>`;
      })
      .join('');
  const muted = (src) =>
    model.muted
      .filter((s) => s.src === src)
      .map((s) => `<span class="muted" style="left:${fixed(pos(s.from, span))}%;width:${fixed(Math.max(0.3, pos(s.to, span) - pos(s.from, span)))}%" title="Muted for ${esc(dur(s.to - s.from))}"></span>`)
      .join('');
  // Paused time is not in the recording, so a pause is a mark where it happened.
  const gaps = model.pauses.map((p) => `<span class="gap" style="left:${fixed(pos(p.at, span))}%" title="Paused for ${esc(dur(p.sec))}"></span>`).join('');
  // The recorded window's gray-card stretches and its changes, on a lane of their own.
  const away = model.windowAway
    .map((s) => {
      const left = pos(s.from, span);
      const said =
        s.reason === 'off'
          ? `The screen was off for ${dur(s.to - s.from)}, from ${clockOf(s.from)}. The recording shows ${s.frozen ? 'the last picture' : 'a gray card'} here.`
          : `${s.app || model.windowApp || 'The window'} was ${s.reason === 'app_hidden' ? 'hidden' : s.reason === 'away' ? 'minimized or hidden' : 'minimized'} for ${dur(s.to - s.from)}, from ${clockOf(s.from)}. The recording shows a gray card here.`;
      return `<span class="away" style="left:${fixed(left)}%;width:${fixed(Math.max(0.3, pos(s.to, span) - left))}%" title="${esc(said)}"></span>`;
    })
    .join('');
  const moves = model.windowChanges
    .map((c) => `<span class="moved" style="left:${fixed(pos(c.at, span))}%" title="${esc(`At ${clockOf(c.at)} the recording moved to the ${c.app || 'next'} window.`)}"></span>`)
    .join('');
  const windowLane = model.windowAway.length > 0 || model.windowChanges.length > 0;
  const pins = [
    ...model.nudges.map((n) => ({ at: n.at, cls: 'pin-coach', label: 'Coach', text: n.message })),
    ...model.alerts.map((a) => ({ at: a.at, cls: 'pin-alert', label: a.label, text: a.text })),
  ]
    .map((p) => {
      const left = pos(p.at, span);
      return `<span class="pin ${p.cls}" style="left:${fixed(left)}%" tabindex="0"><span class="tip ${tipSide(left)}"><b>${esc(clockOf(p.at))}</b> ${esc(p.label)}<span class="tip-quote" dir="auto">${esc(clip(p.text, 160))}</span></span></span>`;
    })
    .join('');
  const legend = [
    '<li><i class="key key-me"></i>You</li>',
    model.people.length ? '' : '<li><i class="key key-them"></i>Them</li>',
    model.nudges.length ? '<li><i class="key key-coach"></i>Coach tip</li>' : '',
    model.alerts.length ? '<li><i class="key key-alert"></i>Live-agent alert</li>' : '',
    model.muted.length ? '<li><i class="key key-muted"></i>Muted</li>' : '',
    model.pauses.length ? '<li><i class="key key-gap"></i>Paused</li>' : '',
    model.windowAway.length ? '<li><i class="key key-away"></i>Window hidden</li>' : '',
    model.windowChanges.length ? '<li><i class="key key-moved"></i>Window changed</li>' : '',
  ].join('');
  const grid = ticks.map((t) => `<span class="vline" style="left:${fixed(pos(t, span))}%"></span>`).join('');
  const axis = axisLabels(ticks.map((t) => ({ at: t, label: clockOf(t) })), span);
  const long = span >= 3600 ? ' long' : '';
  return `<section class="tape-wrap" aria-labelledby="tape-h">
  <div class="section-head"><h2 id="tape-h">Who spoke when</h2><ul class="legend">${legend}</ul></div>
  <figure class="tape${model.people.length ? ' named' : ''}" aria-label="Timeline of who spoke when. The transcript below has every line.">
    <div class="track-row pins-row"><span class="lane-name"></span><div class="track">${grid}${pins}</div></div>
    <div class="track-row"><span class="lane-name">You</span><div class="track lane">${grid}${muted('me')}${gaps}${lane('me')}</div></div>
    ${
      model.people.length
        ? [...shown.map((p) => [p.person, p.label]), ...(model.people.length > 6 ? [['others', 'Others']] : [])]
            .map(([id, label]) => `<div class="track-row"><span class="lane-name" title="${esc(label)}">${esc(label)}</span><div class="track lane">${grid}${muted('them')}${gaps}${lane(id)}</div></div>`)
            .join('')
        : `<div class="track-row"><span class="lane-name">Them</span><div class="track lane">${grid}${muted('them')}${gaps}${lane('them')}</div></div>`
    }
    ${windowLane ? `<div class="track-row"><span class="lane-name">Window</span><div class="track lane">${grid}${gaps}${away}${moves}</div></div>` : ''}
    <div class="track-row axis-row"><span class="lane-name"></span><div class="track axis${long}">${axis}</div></div>
  </figure>
  ${model.pausedNote ? `<p class="tape-note">${esc(model.pausedNote)}</p>` : ''}
  ${windowAwayNote(model) ? `<p class="tape-note">${esc(windowAwayNote(model))}</p>` : ''}
  ${model.windowChanges.length ? `<p class="tape-note">${esc(windowChangesNote(model))}</p>` : ''}
</section>`;
}

/** One line under the tape: how long the window showed a gray card (minimized or hidden), and how long the screen was off. */
function windowAwayNote(model) {
  const lines = [];
  const hidden = model.windowAway.filter((s) => s.reason !== 'off');
  const off = model.windowAway.filter((s) => s.reason === 'off');
  const times = (list) => (list.length === 1 ? 'once' : `${list.length} times`);
  const total = (list) => dur(list.reduce((n, s) => n + (s.to - s.from), 0));
  if (hidden.length) {
    const apps = [...new Set(hidden.map((s) => s.app || model.windowApp).filter(Boolean))];
    const app = apps.length === 1 ? apps[0] : 'The window';
    lines.push(`${app} was minimized or hidden ${times(hidden)}, ${total(hidden)} in all. The recording shows a gray card there.`);
  }
  if (off.length) lines.push(`The screen was off ${times(off)}, ${total(off)} in all.`);
  return lines.join(' ');
}

/** One line under the tape: where the recording moved to another window, by app name. */
function windowChangesNote(model) {
  const list = model.windowChanges;
  const one = (c) => `the ${c.app || 'next'} window at ${clockOf(c.at)}`;
  if (list.length === 1) return `The recording moved to ${one(list[0])}.`;
  return `The recording moved to another window ${list.length} times: ${list.map(one).join(', ')}.`;
}

function renderTiles(model) {
  const m = model.metrics;
  const me = pctOf(m.talkRatio.me);
  const lt = model.longestTurn;
  // With speaker names, the other side's share splits by person.
  const total = model.people.reduce((n, p) => n + p.sec, 0);
  const split = model.people.length && total > 0 ? model.people.map((p) => ({ ...p, pct: Math.round(((100 - me) * p.sec) / total) })) : null;
  const themSegs = split
    ? split.map((p) => `<span class="seg-them${Number.isInteger(p.shade) ? ` s${p.shade}` : ''}" style="width:${p.pct}%"></span>`).join('')
    : `<span class="seg-them" style="width:${100 - me}%"></span>`;
  const themNote = split ? split.filter((p) => p.pct > 0).map((p) => `${esc(p.label)} ${p.pct}%`).join(' · ') : `Them ${100 - me}%`;
  const share = model.talkShareKnown
    ? `<p class="tile-value">${me}%</p><div class="seg" role="img" aria-label="You ${me}%, ${split ? esc(themNote) : `them ${100 - me}%`}"><span class="seg-me" style="width:${me}%"></span>${themSegs}</div><p class="tile-note">${themNote}${model.mutedNote ? `. ${esc(model.mutedNote)}` : ''}</p>`
    : `<p class="tile-value">–</p><p class="tile-note">${esc(model.mutedNote || 'Too little speech from both sides to measure')}</p>`;
  const tiles = [
    `<div class="tile"><p class="tile-label">You talked</p>${share}</div>`,
    `<div class="tile"><p class="tile-label">Questions you asked</p><p class="tile-value">${m.questions.me}</p><p class="tile-note">They asked ${m.questions.them}${m.unanswered.length ? `, ${m.unanswered.length} with no reply` : ''}</p></div>`,
    `<div class="tile"><p class="tile-label">Your longest stretch</p><p class="tile-value">${lt ? esc(dur(lt.end - lt.start)) : '0s'}</p><p class="tile-note">${lt ? `Without them speaking, at ${esc(clockOf(lt.start))}` : 'You did not speak'}</p></div>`,
    `<div class="tile"><p class="tile-label">Your pace</p><p class="tile-value">${model.pace || '–'}</p><p class="tile-note">${model.pace ? 'Words a minute while you spoke' : 'Too little speech to measure'}</p></div>`,
    `<div class="tile"><p class="tile-label">Coach tips</p><p class="tile-value">${model.nudges.length}</p><p class="tile-note">Shown on the controls during the call</p></div>`,
  ];
  return `<section class="tiles" aria-label="The call in numbers">${tiles.join('')}</section>`;
}

/** "every 30 seconds", "per minute", "every 2 minutes". */
function bucketPhrase(size) {
  if (size < 60) return `every ${size} seconds`;
  if (size === 60) return 'per minute';
  return `every ${Math.round(size / 60)} minutes`;
}

/** Labels under a chart at bucket starts, about six at most. Long calls hide every other one on a phone. */
function chartAxis(model) {
  const { buckets } = model.charts;
  const every = Math.ceil(buckets.length / 6);
  const items = buckets.map((b, i) => (i % every === 0 ? { left: ((i + 0.5) / buckets.length) * 100, label: clockOf(b.from) } : null)).filter(Boolean);
  return `<div class="xaxis${model.spanSec >= 3600 ? ' long' : ''}">${items.map((x) => `<span style="left:${fixed(x.left)}%">${esc(x.label)}</span>`).join('')}</div>`;
}

/** Talking time per bucket, You and Them stacked. */
function renderTalkChart(model) {
  const { size, buckets } = model.charts;
  const maxTotal = buckets.reduce((x, b) => Math.max(x, b.me + b.them), 0);
  const top = Math.max(size, Math.ceil(maxTotal / 30) * 30);
  const cols = buckets
    .map((b, i) => {
      const hMe = (b.me / top) * 100;
      const hThem = (b.them / top) * 100;
      const range = `${clockOf(b.from)} to ${clockOf(b.to)}`;
      const segs = `${b.them > 0 ? `<span class="s s-them" style="height:${fixed(hThem)}%"></span>` : ''}${b.me > 0 ? `<span class="s s-me" style="height:${fixed(hMe)}%"></span>` : ''}`;
      const side = tipSide(((i + 0.5) / buckets.length) * 100);
      return `<div class="col" tabindex="0"><span class="stack">${segs}</span><span class="tip ${side}"><span class="tip-row"><i class="lk lk-me"></i><b>${esc(dur(b.me))}</b> You</span><span class="tip-row"><i class="lk lk-them"></i><b>${esc(dur(b.them))}</b> Them</span><span class="tip-sub">${esc(range)}</span></span></div>`;
    })
    .join('');
  const rows = buckets.map((b) => `<tr><td>${esc(clockOf(b.from))} to ${esc(clockOf(b.to))}</td><td>${esc(dur(b.me))}</td><td>${esc(dur(b.them))}</td></tr>`).join('');
  return `<figure class="chart" aria-labelledby="talk-h">
  <figcaption><h3 id="talk-h">Talking time, ${esc(bucketPhrase(size))}</h3><ul class="legend"><li><i class="key key-me"></i>You</li><li><i class="key key-them"></i>Them</li></ul></figcaption>
  <div class="plot">
    <div class="yaxis"><span style="bottom:100%">${esc(dur(top))}</span><span style="bottom:50%">${esc(dur(top / 2))}</span><span style="bottom:0">0</span></div>
    <div class="area"><span class="hline" style="bottom:100%"></span><span class="hline" style="bottom:50%"></span><span class="hline base" style="bottom:0"></span><div class="cols">${cols}</div></div>
    ${chartAxis(model)}
  </div>
  <details class="table-view"><summary>${ICONS.chevron}Show as a table</summary><table><thead><tr><th>Time</th><th>You</th><th>Them</th></tr></thead><tbody>${rows}</tbody></table></details>
</figure>`;
}

/** Your words per minute per bucket, against an easy-to-follow band. */
function renderPaceChart(model) {
  const { size, buckets } = model.charts;
  const pts = buckets.map((b, i) => ({ i, x: ((i + 0.5) / buckets.length) * 100, wpm: b.wpm, b })).filter((p) => p.wpm);
  const head = `<figcaption><h3 id="pace-h">Your pace, words a minute</h3><p class="cap-note">The band is an easy pace to follow, 120 to 170.</p></figcaption>`;
  if (pts.length < 2) {
    return `<figure class="chart" aria-labelledby="pace-h">${head}<p class="empty">Not enough of your speech to chart your pace.</p></figure>`;
  }
  const vals = pts.map((p) => p.wpm);
  const lo = Math.min(100, Math.floor((Math.min(...vals) - 10) / 20) * 20);
  const hi = Math.max(200, Math.ceil((Math.max(...vals) + 10) / 20) * 20);
  const y = (v) => ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * 100;
  // Gaps where you did not speak enough break the line.
  const runs = [];
  let run = [];
  for (const b of buckets.map((b, i) => ({ i, wpm: b.wpm }))) {
    if (b.wpm) run.push(b);
    else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  const d = runs
    .filter((r) => r.length > 1)
    .map((r) => r.map((p, k) => `${k ? 'L' : 'M'}${fixed(((p.i + 0.5) / buckets.length) * 100)} ${fixed(100 - y(p.wpm))}`).join(' '))
    .join(' ');
  const dots = pts.map((p) => `<span class="dot" style="left:${fixed(p.x)}%;bottom:${fixed(y(p.wpm))}%"></span>`).join('');
  const hits = buckets
    .map((b, i) => {
      const left = (i / buckets.length) * 100;
      const w = 100 / buckets.length;
      const range = `${clockOf(b.from)} to ${clockOf(b.to)}`;
      const body = b.wpm ? `<b>${b.wpm}</b> words a minute` : 'You hardly spoke';
      return `<span class="hit" tabindex="0" style="left:${fixed(left)}%;width:${fixed(w)}%"><span class="cross"></span><span class="tip ${tipSide(left + w / 2)}"><span class="tip-row">${body}</span><span class="tip-sub">${esc(range)}</span></span></span>`;
    })
    .join('');
  const mid = Math.round((lo + hi) / 2 / 10) * 10;
  const rows = pts.map((p) => `<tr><td>${esc(clockOf(p.b.from))} to ${esc(clockOf(p.b.to))}</td><td>${p.wpm}</td></tr>`).join('');
  return `<figure class="chart" aria-labelledby="pace-h">${head}
  <div class="plot">
    <div class="yaxis"><span style="bottom:100%">${hi}</span><span style="bottom:${fixed(y(mid))}%">${mid}</span><span style="bottom:0">${lo}</span></div>
    <div class="area">
      <span class="band" style="bottom:${fixed(y(120))}%;height:${fixed(y(170) - y(120))}%"></span>
      <span class="hline" style="bottom:100%"></span><span class="hline" style="bottom:${fixed(y(mid))}%"></span><span class="hline base" style="bottom:0"></span>
      <svg class="pace-path" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>
      ${dots}${hits}
    </div>
    ${chartAxis(model)}
  </div>
  <details class="table-view"><summary>${ICONS.chevron}Show as a table</summary><table><thead><tr><th>Time</th><th>Words a minute</th></tr></thead><tbody>${rows}</tbody></table></details>
</figure>`;
}

function chip(at) {
  return at === null || at === undefined ? '' : ` <span class="at">${esc(clockOf(at))}</span>`;
}

function renderCoach(model) {
  // Too little of you to coach, and no review written before this rule: one line instead of a take.
  if (model.coachSource !== 'ai' && !coachable(model.metrics.speechSec)) return `<section class="coach-none"><p class="btn-note">${esc(model.hasSpeech ? NO_COACH : NO_SPEECH)}</p></section>`;
  const c = model.coach;
  let foot;
  if (model.coachSource === 'ai') foot = `Written by the AI coach, following ${model.coachCustom ? 'your' : 'the default'} coach prompt. You can change the prompt in Call.md Settings.`;
  else if (model.pending.coach) foot = "A quick take from the call's numbers. The AI coach is writing its full review, and this page updates by itself when it lands.";
  else if (model.coachFailure && model.coachFailure.reason === 'credits')
    foot = `A quick take from the call's numbers. The AI coach needs VideoDB credits to write its review.${model.coachFailure.consoleUrl ? ` <a href="${esc(model.coachFailure.consoleUrl)}" target="_blank" rel="noopener noreferrer">Add credits</a>. No subscription is needed.` : ''}`;
  else if (model.coachFailure) foot = "A quick take from the call's numbers. The AI coach could not write its review this time. Open this call from Recent Calls in the Call.md menu to try again.";
  else if (model.coachTimedOut) foot = "A quick take from the call's numbers. The AI coach did not finish its review. Open this call from Recent Calls in the Call.md menu to try again.";
  else foot = "A quick take from the call's numbers.";
  const li = (items, withTry) =>
    items
      .map((s) => `<li dir="auto"><span class="pt">${esc(s.point)}</span>${chip(s.at)}${withTry && s.try ? `<span class="try">Try this: ${esc(s.try)}</span>` : ''}</li>`)
      .join('');
  const cols = [];
  if (c.strengths.length) cols.push(`<div><h3>What went well</h3><ul>${li(c.strengths, false)}</ul></div>`);
  if (c.improvements.length) cols.push(`<div><h3>What to work on</h3><ul>${li(c.improvements, true)}</ul></div>`);
  return `<section class="coach${model.pending.coach ? ' is-pending' : ''}" aria-labelledby="coach-h">
  <div class="coach-head">${ICONS.bulb}<h2 id="coach-h">The coach's take</h2></div>
  <p class="coach-headline" dir="auto">${esc(c.headline)}</p>
  ${c.summary ? `<p class="coach-summary" dir="auto">${esc(c.summary)}</p>` : ''}
  ${cols.length ? `<div class="coach-cols">${cols.join('')}</div>` : ''}
  ${c.habits.length ? `<div class="coach-habits"><h3>For your next call</h3><ul>${c.habits.map((h) => `<li dir="auto">${esc(h)}</li>`).join('')}</ul></div>` : ''}
  <p class="coach-foot">${foot}</p>
</section>`;
}

function renderMoments(model) {
  const moments = momentsFor(model);
  if (!moments.length) return '';
  const icon = { coach: ICONS.bulb, note: ICONS.flag, question: ICONS.question, monologue: ICONS.monologue, alert: ICONS.bell, steps: ICONS.steps };
  const items = moments
    .map((mo) => `<li class="moment k-${esc(mo.kind)}"><span class="m-at">${esc(clockOf(mo.at))}</span><span class="m-icon">${icon[mo.kind] || ICONS.bulb}</span><div class="m-body"><p class="m-title" dir="auto">${esc(mo.title)}</p>${mo.note ? `<p class="m-note" dir="auto">${esc(mo.note)}</p>` : ''}</div></li>`)
    .join('');
  return `<section class="moments" aria-labelledby="moments-h"><h2 id="moments-h">Moments to revisit</h2><ol>${items}</ol></section>`;
}

const LINK = (href, text) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/**
 * A small, safe subset of markdown for summary.md: headings, lists, bold,
 * italics, code, https links. An image shows as a link to it (the page loads
 * nothing from the web). Everything is escaped first.
 */
function miniMarkdown(text) {
  const inline = (s) => {
    // Code spans first, so nothing inside them is read as formatting.
    const codes = [];
    const marked = String(s).replace(/`([^`]+)`/g, (_, code) => `\u0000${codes.push(code) - 1}\u0000`);
    return esc(marked)
      .replace(/!\[([^\]]*)\]\((https:\/\/[^\s)"'<>]+)\)/g, (_, alt, url) => LINK(url, alt.trim() || 'Image'))
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => alt)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)"'<>]+)\)/g, (_, label, url) => LINK(url, label))
      .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
  };
  const out = [];
  let list = null; // {tag, items}
  let fence = null; // lines of a fenced code block
  const flush = () => {
    if (list) out.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`);
    list = null;
  };
  const item = (tag, html) => {
    if (list && list.tag !== tag) flush();
    list = list || { tag, items: [] };
    list.items.push(html);
  };
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    let mt;
    if (fence) {
      if (/^\s*```/.test(line)) {
        out.push(`<pre dir="auto"><code>${esc(fence.join('\n'))}</code></pre>`);
        fence = null;
      } else {
        fence.push(raw);
      }
    } else if (/^\s*```/.test(line)) {
      flush();
      fence = [];
    } else if (!line.trim()) {
      flush();
    } else if ((mt = /^(#{1,4})\s+(.*)$/.exec(line))) {
      flush();
      const h = Math.max(3, mt[1].length + 1);
      out.push(`<h${h} dir="auto">${inline(mt[2])}</h${h}>`);
    } else if ((mt = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line))) {
      item('ul', `<li class="${mt[1] === ' ' ? 'todo' : 'done'}" dir="auto">${inline(mt[2])}</li>`);
    } else if ((mt = /^\s*[-*+]\s+(.*)$/.exec(line))) {
      item('ul', `<li dir="auto">${inline(mt[1])}</li>`);
    } else if ((mt = /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line))) {
      item('ol', `<li dir="auto">${inline(mt[1])}</li>`);
    } else if ((mt = /^\s*>\s?(.*)$/.exec(line))) {
      flush();
      out.push(`<blockquote dir="auto">${inline(mt[1])}</blockquote>`);
    } else {
      flush();
      out.push(`<p dir="auto">${inline(line)}</p>`);
    }
  }
  flush();
  if (fence) out.push(`<pre dir="auto"><code>${esc(fence.join('\n'))}</code></pre>`);
  return out.join('\n');
}

function renderSummary(model) {
  if (!model.summary) return '';
  return `<section class="summary" aria-labelledby="summary-h"><h2 id="summary-h">Summary</h2><div class="md">${miniMarkdown(model.summary)}</div></section>`;
}

function renderTranscript(model) {
  const rows = [];
  for (const t of mergeTurns(model.segments, Infinity)) rows.push({ at: t.start, kind: t.src, text: t.text, who: personLabel(model, t), shade: t.shade });
  for (const n of model.nudges) rows.push({ at: n.at, kind: 'coach', text: n.message });
  for (const a of model.alerts) rows.push({ at: a.at, kind: 'alert', text: `${a.label}: ${a.text}` });
  rows.sort((a, b) => a.at - b.at);
  // With no speech the coach's take already says so.
  if (!rows.length) return '';
  const name = { me: 'You', them: 'Them', coach: 'Coach', alert: 'Alert' };
  const items = rows
    .map((r) => `<li class="tr-row l-${r.kind}"><span class="l-at">${esc(clockOf(r.at))}</span><span class="l-who"><i class="key key-${r.kind}${Number.isInteger(r.shade) ? ` s${r.shade}` : ''}"></i>${esc(r.who || name[r.kind])}</span><p dir="auto">${esc(r.text)}</p></li>`)
    .join('');
  return `<section class="transcript${model.people && model.people.length ? ' named' : ''}" aria-labelledby="tr-h"><details open><summary>${ICONS.chevron}<h2 id="tr-h">Transcript</h2><span class="count">${model.segments.length} lines, with the coach's tips where they appeared</span></summary><ol>${items}</ol></details></section>`;
}

// The shared page's player: the published page adds hls.js; Safari plays HLS itself.
const SHARED_PLAYER_SCRIPT = `<script>
(function () {
  var v = document.querySelector('video[data-src]');
  if (!v) return;
  var src = v.getAttribute('data-src');
  if (window.Hls && window.Hls.isSupported()) { var h = new window.Hls(); h.loadSource(src); h.attachMedia(v); }
  else v.src = src;
})();
</script>`;

function renderHeader(model, { shared = false, streamUrl = null } = {}) {
  const who = model.attendees.length ? ` · with ${listNames(model.attendees)}` : '';
  const when = `${esc(longWhen(model.startedAt))} · ${esc(dur(model.durationSec))}${esc(who)}`;
  let action = '';
  let ask = '';
  if (shared) {
    if (streamUrl) action = `<div class="player"><video controls playsinline preload="metadata" data-src="${esc(streamUrl)}" title="Recording"></video></div>`;
  } else if (model.recording.status === 'ready') {
    const verb = model.video ? 'Watch the recording' : 'Listen to the recording';
    const early = model.recording.partial ? ' It stopped early, so the end of the call may be missing.' : '';
    if (model.embed) {
      const coachNote = model.pending.coach ? " The coach's take is still being written: reload this page in a minute to see it." : '';
      action = `<div class="player"><iframe src="${esc(model.embed)}" title="${esc(verb)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer"></iframe></div><span class="btn-note"><a href="${esc(model.recording.playerUrl)}" target="_blank" rel="noopener noreferrer">Open in the VideoDB player</a>.${early}${coachNote}</span>`;
    } else {
      action = `<a class="btn" href="${esc(model.recording.playerUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.play}<span>${verb}</span></a><span class="btn-note">Opens in the VideoDB player.${early}</span>`;
    }
  } else if (model.recording.status === 'pending' && model.pending.recording && model.recording.delivery) {
    // The player's place, while it processes: the page swaps the player in by itself.
    action = `<div class="player player-wait" role="status"><div><span class="ring" aria-hidden="true"></span><b>${esc(deliveryLabel(model.recording.delivery))}</b><span class="btn-note">${esc(deliveryNote(model.recording.delivery))}</span></div></div>`;
  } else if (model.recording.status === 'pending' && model.pending.recording) {
    action = `<div class="player player-wait" role="status"><div><span class="ring" aria-hidden="true"></span><b>Processing the recording</b><span class="btn-note">This usually takes a few minutes. This page updates by itself.</span></div></div>`;
  } else if (model.recording.status === 'pending' && model.recording.delivery) {
    action = '<span class="btn-note">The recording is still processing. It finishes while Call.md is open. Open this call from Recent Calls in the Call.md menu later to check again.</span>';
  } else if (model.recording.status === 'pending') {
    action = '<span class="btn-note">The recording link is not ready yet. Open this call from Recent Calls in the Call.md menu later to check again.</span>';
  } else if (model.recording.status === 'failed') {
    action = model.recording.file
      ? '<span class="btn-note">The recording could not be processed. The transcript and the notes are saved.</span>'
      : '<span class="btn-note">The recording could not be prepared.</span>';
  } else if (model.recording.status === 'live') {
    action = '<span class="btn btn-wait" aria-disabled="true"><span class="rec-dot"></span><span>Still recording</span></span>';
  }
  const asks = shared ? [] : askLinks(model);
  if (asks.length) {
    // The Claude link hands over to an app, so it opens in place: a new tab would stay behind, empty.
    const mark = (id) => MARKS[id === 'claude-files' ? 'claude' : id] || '';
    const links = asks.map((a) => `<a class="btn btn-ask" href="${esc(a.href)}"${a.href.startsWith('https://') ? ' target="_blank"' : ''} rel="noopener noreferrer">${mark(a.id)}${esc(a.name)}</a>`).join('');
    ask = `<div class="actions ask"><span class="ask-k">Ask about this call</span>${links}<span class="btn-note">${esc(askNote(asks))}</span></div>`;
  }
  if (model.connect && !shared) {
    const c = model.connect;
    const links = c.links.map((l) => `<a class="btn btn-ask" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer">${MARKS[l.id] || ''}${esc(l.label)}</a>`).join('');
    ask += `<div class="actions ask connect"><span class="ask-k">All your recordings in Claude and ChatGPT</span>${links}<span class="btn-note">${esc(c.note)}</span></div>`;
  }
  return `<header class="top">
  <p class="brand"><span class="brand-icon"></span>Call review</p>
  <h1 dir="auto">${esc(model.title)}</h1>
  <p class="when">${when}</p>
  ${action ? `<div class="actions">${action}</div>` : ''}
  ${ask}
</header>`;
}

/**
 * The waiting button after Stop. Call.md says processing, as Record.md and Call.md 1.1.0 do: never
 * sending, uploading or where the recording is.
 */
function deliveryLabel(d) {
  if (d.state === 'retrying') return 'Waiting for a connection';
  if (d.state === 'sending') {
    const line = d.percent !== null && d.percent > 0 && d.percent < 100 ? `Processing: ${d.percent}%` : 'Processing the recording';
    const left = timeLeft(d.endsAt, Number.isFinite(d.now) ? d.now : Date.now());
    return left ? `${line} · ${left}` : line;
  }
  return 'Processing the recording';
}

/** And the line beside it: how long, and that Call.md has to stay open for it. */
function deliveryNote(d) {
  if (d.state === 'retrying') return 'Call.md carries on by itself once VideoDB can be reached. This page updates by itself.';
  return "This usually takes a few minutes. Keep Call.md open until it's ready. This page updates by itself.";
}

function listNames(names) {
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} other${rest === 1 ? '' : 's'}`;
  if (shown.length <= 1) return shown.join('');
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

// The app's look (Settings, the controls, the call card): its greys, cards and controls, Figtree, Lucide icons and
// one orange. In the charts "You" is the orange and "Them" the controls' grey, so the page needs no second accent colour.
const CSS = `
:root {
  color-scheme: light;
  --bg: #f5f5f7; --card: #ffffff; --text: #1d1d1f; --muted: #6e6e73; --edge: #d2d2d7; --grid: #e8e8ed;
  --accent: #ff4f12; --accent-hover: #ff6a33; --accent-text: #c43400; --wash: rgba(255, 79, 18, 0.08); --band: rgba(255, 79, 18, 0.08);
  --fill: rgba(0, 0, 0, 0.06); --fill-hover: rgba(0, 0, 0, 0.1);
  --you: var(--accent); --them: #a3a3ae; --coach: var(--text); --alert: var(--muted); --paused: #e8e8ed;
  --tip-bg: rgba(28, 28, 30, 0.95); --tip-ink: #ffffff; --tip-2: rgba(255, 255, 255, 0.65); --icon-ring: transparent;
  --font: "Figtree", -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", sans-serif;
  --mono: ui-monospace, Menlo, Consolas, monospace;
  --ctl-h: 28px; --ctl-r: 10px; --card-r: 13px;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #161618; --card: #1f1f22; --text: #f2f2f2; --muted: #98989d; --edge: #38383c; --grid: #2c2c30;
    --accent-text: #ff6a33; --wash: rgba(255, 79, 18, 0.1); --band: rgba(255, 79, 18, 0.12); --icon-ring: rgba(255, 255, 255, 0.18);
    --fill: rgba(255, 255, 255, 0.1); --fill-hover: rgba(255, 255, 255, 0.16);
    --them: #8e8e96; --paused: #2c2c30;
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html { background: var(--bg); }
body { font: 480 14px/1.5 var(--font); color: var(--text); background: var(--bg); -webkit-font-smoothing: antialiased; overflow-wrap: anywhere; }
main { max-width: 1000px; margin: 0 auto; padding: 36px 32px 56px; }
a { color: inherit; }
b, strong { font-weight: 720; }
h2 { font-size: 17px; line-height: 1.3; font-weight: 720; }
h3 { font-size: 14px; line-height: 1.35; font-weight: 720; }
section { margin-top: 36px; }
.ic { fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
/* A label over a group, as Settings names its sections. */
.brand, .ask-k, .tile-label, .coach h3 { font-size: 11px; line-height: 1.4; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
.brand { display: flex; align-items: center; gap: 8px; }
.brand-icon { flex: none; width: 20px; height: 20px; border-radius: 5px; box-shadow: 0 0 0 1px var(--icon-ring); }
h1 { margin-top: 12px; font-size: 28px; line-height: 1.15; font-weight: 720; letter-spacing: -0.01em; max-width: 34ch; text-wrap: balance; }
.when { margin-top: 6px; color: var(--muted); font-size: 13px; }
.actions { margin-top: 20px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; }
/* One control style, as in Settings: 28 px high, filled, no outline; orange for the one main action. */
.btn { display: inline-flex; align-items: center; gap: 6px; height: var(--ctl-h); padding: 0 12px; border: 0; border-radius: var(--ctl-r); background: var(--accent); color: #ffffff; text-decoration: none; font: 600 13px/1 var(--font); white-space: nowrap; transition: background-color 0.15s ease; }
.btn .ic { width: 14px; height: 14px; fill: currentColor; }
.btn:hover { background: var(--accent-hover); }
a:focus-visible, .col:focus-visible, .hit:focus-visible, .pin:focus-visible, summary:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(255, 79, 18, 0.25); border-radius: 6px; }
.btn-wait { background: var(--fill); color: var(--muted); }
.btn-wait:hover { background: var(--fill); }
.btn-note { font-size: 13px; color: var(--muted); }
.btn-note a { color: inherit; }
/* The player, at the top: the recording plays on this page. */
.player { flex: 1 1 100%; max-width: 960px; aspect-ratio: 16 / 9; border-radius: var(--card-r); overflow: hidden; background: #111; }
.player iframe, .player video { display: block; width: 100%; height: 100%; border: 0; }
.player-wait { background: var(--card); display: grid; place-items: center; text-align: center; padding: 20px; }
.player-wait > div { display: flex; flex-direction: column; align-items: center; gap: 6px; max-width: 44ch; }
.player-wait b { font: 720 14px/1.3 var(--font); color: var(--text); }
.player-wait .ring { width: 26px; height: 26px; margin-bottom: 4px; border-radius: 50%; border: 2.5px solid var(--grid); border-top-color: var(--accent); animation: spin 0.9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .player-wait .ring { animation: none; } }
.ask { margin-top: 14px; gap: 8px; }
.ask-k { margin-right: 4px; }
.btn-ask { background: var(--fill); color: var(--text); }
.btn-ask svg { width: 14px; height: 14px; flex: none; }
.btn-ask:hover { background: var(--fill-hover); }
.ask .btn-note { flex-basis: 100%; }
.rec-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }

.section-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px 20px; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 14px; list-style: none; font-size: 12px; color: var(--muted); }
.legend li { display: inline-flex; align-items: center; gap: 6px; }
.key { display: inline-block; width: 9px; height: 9px; border-radius: 3px; background: var(--muted); }
.key-me { background: var(--you); } .key-them { background: var(--them); }
.key-coach { background: var(--coach); border-radius: 50%; } .key-alert { background: var(--alert); transform: rotate(45deg) scale(0.85); border-radius: 2px; }
.key-muted { background: repeating-linear-gradient(45deg, var(--paused) 0 3px, transparent 3px 6px); box-shadow: inset 0 0 0 1px var(--edge); }
.key-gap { width: 4px; height: 12px; border-radius: 1px; background: repeating-linear-gradient(0deg, var(--muted) 0 3px, transparent 3px 5px); }
.key-away { background: var(--paused); box-shadow: inset 0 0 0 1px var(--edge); }
.key-moved { width: 3px; height: 12px; border-radius: 1px; background: var(--muted); }

/* Cards, as in Settings: white (or the dark card) on the grey, no outline. */
.tape, .coach, .tile, .chart, .moments ol, .summary .md, .transcript ol { background: var(--card); border-radius: var(--card-r); }

/* The tape: who spoke when */
.tape { margin-top: 12px; padding: 16px 16px 8px; }
.track-row { display: grid; grid-template-columns: 58px minmax(0, 1fr); align-items: center; }
.lane-name { font-size: 12px; font-weight: 600; color: var(--muted); white-space: nowrap; }
.track { position: relative; height: 26px; }
.lane { height: 30px; }
.pins-row .track { height: 22px; }
.axis-row .track { height: 22px; }
.vline { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--grid); }
.turn { position: absolute; top: 7px; height: 16px; border-radius: 3px; min-width: 2px; }
.turn.me { background: var(--you); } .turn.them { background: var(--them); }
/* Speaker names: each person on the other side in their own shade, as on the controls. */
.turn.them.s0, .key.s0, .seg-them.s0 { background: #b9a48a; } .turn.them.s1, .key.s1, .seg-them.s1 { background: #8fa7b8; }
.turn.them.s2, .key.s2, .seg-them.s2 { background: #9db59a; } .turn.them.s3, .key.s3, .seg-them.s3 { background: #b79ab5; }
.tape.named .track-row { grid-template-columns: 96px minmax(0, 1fr); }
.tape.named .lane-name { overflow: hidden; text-overflow: ellipsis; padding-right: 8px; }
.turn:hover { filter: brightness(1.12); z-index: 3; }
.muted { position: absolute; top: 3px; bottom: 3px; border-radius: 3px; background: repeating-linear-gradient(45deg, var(--paused) 0 4px, transparent 4px 8px); box-shadow: inset 0 0 0 1px var(--grid); }
.away { position: absolute; top: 7px; height: 16px; border-radius: 3px; min-width: 2px; background: var(--paused); box-shadow: inset 0 0 0 1px var(--edge); }
.moved { position: absolute; top: 3px; bottom: 3px; width: 3px; margin-left: -1.5px; z-index: 2; border-radius: 1px; background: var(--muted); }
.gap { position: absolute; top: 0; bottom: 0; width: 4px; margin-left: -2px; z-index: 2; background: repeating-linear-gradient(0deg, var(--muted) 0 3px, transparent 3px 6px); }
.tape-note { margin-top: 8px; font-size: 13px; color: var(--muted); }
.pin { position: absolute; top: 5px; width: 24px; height: 24px; margin-left: -12px; display: grid; place-items: center; cursor: default; }
.pin::before { content: ""; width: 9px; height: 9px; border-radius: 50%; background: var(--coach); box-shadow: 0 0 0 2px var(--card); }
.pin-alert::before { border-radius: 2px; transform: rotate(45deg); background: var(--alert); }
.axis span { position: absolute; top: 4px; transform: translateX(-50%); font-size: 11px; line-height: 1.5; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.axis span.start { transform: none; } .axis span.end { transform: translateX(-100%); }

/* Hover details, CSS only: the controls' dark tooltip */
.tip { display: none; position: absolute; bottom: calc(100% + 8px); z-index: 10; width: max-content; max-width: 280px; padding: 7px 10px; border-radius: 8px; background: var(--tip-bg); box-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.12), 0 4px 14px rgba(0, 0, 0, 0.22); color: var(--tip-ink); font-size: 12px; line-height: 1.45; text-align: left; pointer-events: none; }
.tip b { font-weight: 720; }
.tip-c { left: 50%; transform: translateX(-50%); } .tip-l { left: 0; } .tip-r { right: 0; }
.tip-quote { display: block; margin-top: 3px; color: var(--tip-2); }
.tip-row { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
.tip-sub { display: block; margin-top: 2px; color: var(--tip-2); white-space: nowrap; }
.lk { display: inline-block; width: 12px; height: 2px; border-radius: 1px; } .lk-me { background: var(--you); } .lk-them { background: var(--them); }
.turn:hover .tip, .pin:hover .tip, .pin:focus .tip, .col:hover .tip, .col:focus .tip, .hit:hover .tip, .hit:focus .tip { display: block; }

/* The coach's take */
.coach { position: relative; padding: 20px 22px; }
.coach-head { display: flex; align-items: center; gap: 8px; }
.coach-head .ic { width: 18px; height: 18px; color: var(--accent); }
.coach-headline { margin-top: 12px; font-size: 21px; line-height: 1.25; font-weight: 720; letter-spacing: -0.01em; max-width: 40ch; text-wrap: balance; }
.coach-summary { margin-top: 8px; line-height: 1.55; color: var(--muted); max-width: 72ch; }
.coach-cols { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--grid); display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px 32px; }
.coach h3 { margin-bottom: 8px; }
.coach ul { list-style: none; display: grid; gap: 8px; }
.coach li { position: relative; padding-left: 15px; line-height: 1.5; }
.coach li::before { content: ""; position: absolute; left: 1px; top: 0.6em; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.coach .at, .m-at { display: inline-block; padding: 0 6px; border-radius: 6px; font-size: 12px; line-height: 20px; font-weight: 600; color: var(--accent-text); background: var(--wash); font-variant-numeric: tabular-nums; }
.coach .at { margin-left: 4px; }
.coach .try { display: block; margin-top: 2px; color: var(--muted); }
.coach-habits { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--grid); }
.coach-foot { margin-top: 18px; font-size: 12px; line-height: 1.5; color: var(--muted); }
.coach-foot a { color: var(--accent-text); }
.coach.is-pending .coach-head h2::after { content: "  writing…"; font-weight: 480; color: var(--muted); }

/* Numbers */
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
.tile { padding: 14px 16px; }
.tile-value { margin-top: 4px; font-size: 26px; line-height: 1.15; font-weight: 720; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
.tile-note { margin-top: 4px; font-size: 12px; color: var(--muted); line-height: 1.4; }
.seg { margin-top: 8px; display: flex; gap: 2px; height: 6px; }
.seg span { display: block; height: 100%; border-radius: 3px; min-width: 2px; }
.seg-me { background: var(--you); } .seg-them { background: var(--them); }

/* Charts */
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 10px; }
.chart { padding: 16px 16px 12px; }
.chart figcaption { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px; }
.cap-note { font-size: 12px; color: var(--muted); }
.plot { position: relative; display: grid; grid-template-columns: 40px minmax(0, 1fr); grid-template-rows: 170px 24px; margin-top: 14px; }
.yaxis { position: relative; }
.yaxis span { position: absolute; right: 8px; transform: translateY(50%); font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.area { position: relative; }
.hline { position: absolute; left: 0; right: 0; height: 1px; background: var(--grid); }
.hline.base { background: var(--edge); }
.xaxis { grid-column: 2; position: relative; }
.xaxis span { position: absolute; top: 6px; transform: translateX(-50%); font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cols { position: absolute; inset: 0; display: flex; }
.col { position: relative; flex: 1 1 0; display: flex; justify-content: center; height: 100%; outline: none; }
.stack { display: flex; flex-direction: column; justify-content: flex-end; gap: 2px; width: min(22px, 64%); height: 100%; }
.s { display: block; width: 100%; min-height: 1px; }
.stack .s:first-child { border-radius: 3px 3px 0 0; }
.col:hover .stack, .col:focus .stack { filter: brightness(1.1); }
.s-me { background: var(--you); } .s-them { background: var(--them); }
.band { position: absolute; left: 0; right: 0; background: var(--band); border-radius: 2px; }
.pace-path { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.pace-path path { fill: none; stroke: var(--you); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.dot { position: absolute; width: 7px; height: 7px; margin: 0 0 -3.5px -3.5px; border-radius: 50%; background: var(--you); box-shadow: 0 0 0 2px var(--card); }
.hit { position: absolute; top: 0; bottom: 0; outline: none; }
.cross { display: none; position: absolute; top: 0; bottom: 0; left: 50%; width: 1px; background: var(--edge); }
.hit:hover .cross, .hit:focus .cross { display: block; }
.hit .tip { bottom: auto; top: -6px; transform: translateY(-100%); }
.hit .tip-c { transform: translate(-50%, -100%); }
.empty { margin-top: 12px; color: var(--muted); font-size: 13px; }
.table-view { margin-top: 8px; font-size: 13px; color: var(--muted); }
.table-view summary { display: flex; align-items: center; gap: 4px; cursor: pointer; color: var(--muted); width: max-content; list-style: none; }
.table-view summary::-webkit-details-marker { display: none; }
.table-view summary .ic { width: 14px; height: 14px; transition: transform 0.15s ease; }
.table-view[open] summary .ic { transform: rotate(90deg); }
.table-view summary:hover { color: var(--text); }
.table-view table { margin-top: 8px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.table-view th, .table-view td { padding: 3px 16px 3px 0; text-align: left; border-bottom: 1px solid var(--grid); }
.table-view th { font-weight: 600; color: var(--text); }

/* Moments */
.moments ol { margin-top: 12px; list-style: none; padding: 0 16px; }
.moment { display: grid; grid-template-columns: 58px 24px minmax(0, 1fr); align-items: start; gap: 10px; padding: 12px 0; }
.moment + .moment { border-top: 1px solid var(--grid); }
.m-at { justify-self: start; margin-top: 1px; color: var(--text); background: var(--fill); }
.m-icon .ic { width: 18px; height: 18px; margin-top: 2px; color: var(--muted); }
.k-coach .m-icon .ic { color: var(--accent); }
.m-title { font-weight: 600; line-height: 22px; }
.m-note { color: var(--muted); margin-top: 1px; }
.k-coach .m-note { color: var(--text); }

/* Summary */
.summary .md { margin-top: 12px; padding: 14px 20px 16px; }
.md > :first-child { margin-top: 0; }
.md h3 { margin: 16px 0 4px; font-size: 14px; } .md h4 { margin: 12px 0 2px; font-size: 13px; font-weight: 720; color: var(--muted); }
.md p { margin: 6px 0; max-width: 72ch; } .md ul { margin: 4px 0 4px 20px; } .md li { margin: 3px 0; max-width: 72ch; }
.md li::marker { color: var(--muted); }
.md li.todo, .md li.done { position: relative; list-style: none; }
.md li.todo::before, .md li.done::before { content: ""; position: absolute; left: -21px; top: 0.2em; width: 15px; height: 15px; background: var(--muted); -webkit-mask: ${BOX} center / contain no-repeat; mask: ${BOX} center / contain no-repeat; }
.md li.done::before { background: var(--accent); -webkit-mask-image: ${BOX_DONE}; mask-image: ${BOX_DONE}; }
.md ol { margin: 4px 0 4px 22px; }
.md code, .md pre { font: 12.5px/1.5 var(--mono); background: var(--fill); border-radius: 6px; }
.md code { padding: 1px 5px; } .md pre { margin: 8px 0; padding: 10px 12px; white-space: pre-wrap; } .md pre code { padding: 0; background: none; }
.md blockquote { margin: 6px 0; padding-left: 12px; border-left: 3px solid var(--edge); color: var(--muted); }

/* Transcript */
.transcript summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; cursor: pointer; list-style: none; width: max-content; max-width: 100%; }
.transcript summary::-webkit-details-marker { display: none; }
.transcript summary .ic { width: 16px; height: 16px; margin-right: -4px; color: var(--muted); transition: transform 0.15s ease; }
.transcript details[open] summary .ic { transform: rotate(90deg); }
.count { font-size: 13px; color: var(--muted); }
.transcript ol { margin-top: 12px; list-style: none; padding: 0 16px; }
.tr-row { display: grid; grid-template-columns: 58px 76px minmax(0, 1fr); align-items: start; gap: 10px; padding: 9px 0; }
.tr-row + .tr-row { border-top: 1px solid var(--grid); }
.l-at { font-size: 12px; line-height: 21px; color: var(--muted); font-variant-numeric: tabular-nums; }
.l-who { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; line-height: 21px; color: var(--muted); }
.transcript.named .tr-row { grid-template-columns: 58px 104px minmax(0, 1fr); }
.transcript.named .l-who { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.transcript.named .l-who .key { flex: none; }
.tr-row p { max-width: 75ch; }
.l-coach p { color: var(--text); }
.l-coach { margin: 0 -16px; padding-left: 16px; padding-right: 16px; background: var(--wash); }
.l-alert p { color: var(--muted); }

footer { margin-top: 44px; padding-top: 16px; border-top: 1px solid var(--edge); font-size: 12px; color: var(--muted); display: grid; gap: 4px; }
footer a { color: var(--text); }

@media (max-width: 640px) {
  main { padding: 24px 16px 48px; }
  h1 { font-size: 24px; }
  .coach { padding: 18px 16px; }
  .coach-headline { font-size: 19px; }
  .charts { grid-template-columns: minmax(0, 1fr); }
  .tr-row, .transcript.named .tr-row { grid-template-columns: 50px minmax(0, 1fr); gap: 2px 10px; }
  .l-who { grid-column: 2; }
  .tr-row p { grid-column: 2; }
  .moment { grid-template-columns: 50px 22px minmax(0, 1fr); padding: 10px 0; }
  .track-row { grid-template-columns: 52px minmax(0, 1fr); }
}
@media (max-width: 420px) { .axis.long span:nth-child(even), .xaxis.long span:nth-child(even) { visibility: hidden; } }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
@media print { .tip, .table-view summary { display: none !important; } .table-view table { display: table; } body, html { background: #fff; } }
`;

/** review.html */
function renderReviewHtml(model) {
  return renderPage(model, {});
}

/**
 * The call's page for anyone with the link. It carries no CSP of its own: the
 * console that shows it adds one ahead of it, with VideoDB's stream hosts.
 * streamUrl: the recording's HLS stream; without one the page has no player.
 */
function renderSharedHtml(model, { streamUrl = null } = {}) {
  return renderPage(model, { shared: true, streamUrl: safeUrl(streamUrl) });
}

function renderPage(model, { shared = false, streamUrl = null }) {
  const refresh = model.refresh && !shared ? `<meta http-equiv="refresh" content="${REFRESH_SEC}">` : '';
  // The only frames the page allows are the players of the servers it was written on (playerHosts).
  const hosts = Array.isArray(model.embedHosts) && model.embedHosts.length ? model.embedHosts : playerHosts(SERVER_SETS.production);
  const frames = hosts.map((host) => `https://${esc(host)}`).join(' ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${shared ? '' : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; frame-src ${frames}; base-uri 'none'; form-action 'none'">\n`}${refresh}
<title>Call review: ${esc(model.title)}</title>
<style>${embeddedAssets().fontFace}${CSS}${embeddedAssets().logoCss}</style>
</head>
<body>
<main>
${renderHeader(model, { shared, streamUrl })}
${model.hasSpeech ? renderTape(model) : ''}
${renderCoach(model)}
${model.hasSpeech ? renderTiles(model) : ''}
${model.hasSpeech ? `<section class="charts" aria-label="Charts">${renderTalkChart(model)}${renderPaceChart(model)}</section>` : ''}
${renderMoments(model)}
${renderSummary(model)}
${renderTranscript(model)}
<footer>
  ${shared ? '' : `<p>Files for this call, in the same folder: <a href="${COACH_MD}">${COACH_MD}</a>, <a href="transcript.md">transcript.md</a> and <a href="summary.md">summary.md</a>.</p>`}
  <p>Made by Call.md by VideoDB. Updated ${esc(new Date(model.generatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}.</p>
</footer>
</main>${shared && streamUrl ? `\n${SHARED_PLAYER_SCRIPT}` : ''}
</body>
</html>
`;
}

/** Writes coach-review.md and review.html for one meeting folder. */
const CALLS_HTML = 'calls.html';

/**
 * All Calls… in the menu: one page in the browser listing every
 * call, newest first, each to its own page. calls: [{ id, title, startedAt, durationSec, state,
 * page }], state 'ready' | 'processing' | 'failed' | 'none', page a path relative to this page.
 */
function renderCallsHtml(calls, { now = Date.now() } = {}) {
  const status = { processing: 'Processing', failed: 'Recording could not be processed' };
  const rows = calls
    .map((c) => {
      const when = esc(longWhen(c.startedAt));
      const len = c.durationSec ? ` · ${esc(dur(c.durationSec))}` : '';
      const st = status[c.state] ? `<span class="st">${esc(status[c.state])}</span>` : '';
      return `<li><a href="${esc(c.page)}"><span class="t" dir="auto">${esc(c.title || 'Meeting')}</span><span class="w">${when}${len}</span>${st}</a></li>`;
    })
    .join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Your calls</title>
<style>
:root { color-scheme: light; }
body { margin: 0; background: ${V.paper}; color: ${V.ink}; font: 15px/1.5 ${V.sans}; }
main { max-width: 820px; margin: 0 auto; padding: 48px 28px 64px; }
.brand { display: flex; align-items: center; gap: 8px; margin: 0; font: 500 12px/1 ${V.label}; letter-spacing: 0.08em; text-transform: uppercase; color: ${V.graphite}; }
.brand::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: ${V.signal}; }
h1 { font-size: 34px; font-weight: 600; letter-spacing: -0.01em; margin: 10px 0 4px; }
.sub { color: ${V.ash}; margin: 0 0 24px; }
ul { list-style: none; margin: 0; padding: 0; border: 1px solid ${V.rule}; border-radius: ${V.radiusCard}; background: ${V.surface}; overflow: hidden; }
li + li { border-top: 1px solid ${V.rule}; }
a { display: grid; grid-template-columns: 1fr auto; column-gap: 16px; padding: 14px 18px; color: inherit; text-decoration: none; }
a:hover { background: ${V.mist}; }
.t { font-weight: 500; }
.w { color: ${V.ash}; font-size: 13px; grid-column: 1; }
.st { grid-column: 2; grid-row: 1 / span 2; align-self: center; font: 500 12px/1 ${V.label}; color: ${V.graphite}; background: ${V.mist}; border-radius: ${V.radiusChip}; padding: 5px 8px; }
.empty { color: ${V.ash}; }
footer { margin-top: 20px; color: ${V.ash}; font-size: 13px; }
</style>
</head>
<body>
<main>
<p class="brand">Call.md</p>
<h1>Your calls</h1>
<p class="sub">Each call's page plays its recording. The newest are also under Recent Calls in the Call.md menu.</p>
${calls.length ? `<ul>${rows}</ul>` : '<p class="empty">No calls yet. Your first one shows here after you record it.</p>'}
<footer>Made by Call.md by VideoDB. Updated ${esc(longWhen(now))}.</footer>
</main>
</body>
</html>
`;
}

function writeReview(dir, { now = Date.now(), claudeApp } = {}) {
  const model = buildReview(loadMeeting(dir), { now, ...(claudeApp === undefined ? {} : { claudeApp }) });
  const html = path.join(dir, REVIEW_HTML);
  const md = path.join(dir, COACH_MD);
  store.writeFileAtomic(md, renderCoachMarkdown(model));
  store.writeFileAtomic(html, renderReviewHtml(model));
  return { html, md, model };
}

module.exports = {
  CALLS_HTML,
  renderCallsHtml,
  coachable,
  REVIEW_HTML,
  COACH_MD,
  COACH_JSON,
  RECORDING_WAIT_MS,
  RENDER_WAIT_MS,
  DELIVERY_WAIT_MS,
  connectOffer,
  playerHosts,
  embedUrl,
  deliveryLabel,
  deliveryNote,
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
  renderReviewHtml,
  renderSharedHtml,
  askLinks,
  askPrompt,
  miniMarkdown,
  writeReview,
  esc,
};
