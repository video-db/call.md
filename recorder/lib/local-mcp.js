'use strict';

/**
 * The local MCP pilot's side in the app: what a desktop assistant (Claude Desktop through an MCPB extension, the
 * ChatGPT desktop app through Codex's MCP settings) may ask the running app, through the control server that is
 * already there (lib/control.js: 127.0.0.1 only, a token from recorder.json, no Origin). No listener of its own.
 *
 * Hidden: the routes exist only with CALL_MD_DEV=1, and answer exactly as an unknown endpoint does (404) unless
 * settings.local_mcp is true. Nothing in the interface turns it on yet.
 *
 * What it may return, and nothing else:
 *   - the one call the person chose in Call.md (a pin that ends after PIN_MS), never another: its title, start and
 *     end, its summary as text and its transcript as plain lines, page by page;
 *   - no audio or video, no file paths, no ids (meeting, collection, session, stream), no account, no token, and no
 *     recording, video, stream or share link (any VideoDB address, and any address the call's info.json holds) in any
 *     field. Other links stay as people wrote or said them.
 * The call is chosen in the app only (the person's own action); no route can choose or change it.
 * What it may change: Call.md's own list of upcoming meetings, adding the next 24 hours an assistant read from the
 * person's calendar. It never removes or replaces what the scheduled meetings refresh saved, and never writes to a
 * calendar.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const P = require('./paths');
const store = require('./store');
const T = require('./transcript');
const S = require('./schedule');

const PIN_MS = 15 * 60_000; // a chosen call stays shared this long
const CHECK_MS = 5 * 60_000; // a setup check's challenge is good this long, and once
const PAGE_LINES = 200; // transcript lines per page
const PAGE_CHARS = 60_000; // and at most this much text
const SUMMARY_CHARS = 40_000;
const AHEAD_MS = 24 * 60 * 60_000; // save_upcoming_meetings takes the next 24 hours
const MAX_EVENTS = 50;
const FIELDS = Object.freeze(['title', 'time', 'summary', 'transcript']);
const CALENDAR_RESULTS = Object.freeze(['read', 'not_connected', 'failed']);
const CHOOSE_A_CALL = 'Choose a call in Call.md first. It shares only the call you choose, for 15 minutes.';

/** The one chosen call. Choosing another replaces it; it ends by itself after PIN_MS. */
function createPin({ now = Date.now } = {}) {
  let held = null;
  return {
    set(meetingId) {
      if (!P.isMeetingId(meetingId)) return false;
      held = { id: meetingId, until: now() + PIN_MS };
      return true;
    },
    get() {
      if (held && now() >= held.until) held = null;
      return held ? held.id : null;
    },
    clear() {
      held = null;
    },
  };
}

/** Setup checks: a random challenge, used once, within CHECK_MS. */
function createChecks({ now = Date.now } = {}) {
  const open = new Map();
  let last = null;
  const sweep = () => {
    for (const [c, until] of open) if (now() >= until) open.delete(c);
  };
  return {
    begin() {
      sweep();
      if (open.size >= 8) open.delete(open.keys().next().value); // the oldest goes; a looping caller can't grow it
      const challenge = crypto.randomBytes(16).toString('hex');
      open.set(challenge, now() + CHECK_MS);
      return { challenge, expires_in_sec: CHECK_MS / 1000 };
    },
    finish(challenge, calendarResult) {
      sweep();
      if (typeof challenge !== 'string' || !open.has(challenge)) return { ok: false, message: 'That check has ended. Start it again with begin_check.' };
      open.delete(challenge);
      // What the assistant says about the calendar is its claim; only "the local tool was reached" is known here.
      last = { at: new Date(now()).toISOString(), local_tool: true, calendar: CALENDAR_RESULTS.includes(calendarResult) ? calendarResult : 'unknown' };
      return { ok: true, message: 'Call.md was reached on this computer.' };
    },
    last: () => last,
  };
}

/** A regular file inside dir, never through a link; '' when it isn't one. */
function readOwn(dir, name, read) {
  const file = path.join(dir, name);
  try {
    if (!fs.lstatSync(P.userPath(file)).isFile()) return '';
  } catch {
    return '';
  }
  return read(file);
}

const VIDEODB_HOST = /(^|\.)videodb\.io$/;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+|\b(?:[a-z0-9-]+\.)*videodb\.io\.?(?:[/?#][^\s<>"'`]*)?/gi;
const TRAILING = /[.,;:!?)\]}]+$/;
const MAX_DEPTH = 64; // deeper than any info.json Call.md writes: past it, nothing is returned
const NOT_NOW = 'Call.md can’t read that call right now. Try again in a moment.';

class Unreadable extends Error {}

/**
 * An address as compared: scheme, host and path, with the host as URL parsing gives it (lower case, punycode) and no
 * trailing dot, and the query and fragment left out (they carry the tokens). null when it isn't an address.
 */
function addressKey(raw) {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = u.hostname.replace(/\.+$/, '');
    if (!host) return null;
    return { host, path: u.pathname, key: `${u.protocol}//${host}${u.port ? `:${u.port}` : ''}${u.pathname}` };
  } catch {
    return null;
  }
}

/** Every address in info.json (player, stream, export, shared page...), at any depth. Throws Unreadable past MAX_DEPTH. */
function addressesIn(info) {
  const out = new Map();
  const stack = [[info, 0]];
  while (stack.length) {
    const [value, depth] = stack.pop();
    if (depth > MAX_DEPTH) throw new Unreadable('info.json is nested too deep');
    if (typeof value === 'string') {
      for (const m of value.match(URL_IN_TEXT) || []) {
        const k = addressKey(m.replace(TRAILING, ''));
        if (k) out.set(k.key, k);
      }
    } else if (value && typeof value === 'object') for (const v of Object.values(value)) stack.push([v, depth + 1]);
  }
  return out;
}

const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A function that takes the call's own links out of a text: any VideoDB address (the recording, its player, streams,
 * the shared page) and any address the call's info.json holds (a stream on another host), however its host is
 * spelled (case, a trailing dot, punycode) and with or without its scheme. Other links stay. Throws Unreadable when
 * info.json can't be checked.
 */
function ownLinkScrubber(info) {
  const known = addressesIn(info);
  const own = (raw) => {
    const k = addressKey(raw.replace(TRAILING, ''));
    return Boolean(k) && (known.has(k.key) || VIDEODB_HOST.test(k.host));
  };
  // A known address written without its scheme (host/path...), on any host: matched by host and path.
  const bare = [...known.values()].filter((k) => k.path.length > 1 && !VIDEODB_HOST.test(k.host)).map((k) => new RegExp(`(?:\\b[a-z][a-z0-9+.-]*:\\/\\/)?\\b${escape(k.host)}\\.?(?::\\d+)?${escape(k.path)}[^\\s<>"'\`]*`, 'gi'));
  return (text) => {
    let t = String(text || '')
      .replace(/(!?)\[([^\]]*)\]\(([^)\s]*)\)/g, (all, _bang, label, target) => (own(target) ? label : all)) // [text](own link) -> text
      .replace(URL_IN_TEXT, (m) => {
        const tail = (m.match(TRAILING) || [''])[0];
        return own(m) ? tail : m;
      });
    for (const re of bare) t = t.replace(re, (m) => (m.match(TRAILING) || [''])[0]);
    return t;
  };
}

/** Summary text without the recording line, email addresses or the call's own links. */
function cleanSummary(md, scrub = (t) => t) {
  return scrub(
    String(md || '')
      .split('\n')
      .filter((line) => !/^\*\*Recording:\*\*/.test(line))
      .join('\n'),
  )
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '') // addresses
    .trim()
    .slice(0, SUMMARY_CHARS);
}

function cleanFields(fields) {
  if (fields === undefined || fields === null) return [...FIELDS];
  const list = Array.isArray(fields) ? fields : [];
  const out = FIELDS.filter((f) => list.includes(f));
  return out.length ? out : null;
}

/**
 * The chosen call, as an assistant may see it. meetingId: the pin's call. fields: which of FIELDS (default all).
 * cursor: where the transcript page starts ("0", "200"...). Returns { ok, ... } and never an id, a path or the call's own links.
 */
function callContext(meetingId, { fields, cursor } = {}, { now = Date.now } = {}) {
  if (!P.isMeetingId(meetingId)) return { ok: false, message: CHOOSE_A_CALL };
  const want = cleanFields(fields);
  if (!want) return { ok: false, message: `fields must name some of: ${FIELDS.join(', ')}.` };
  const from = cursor === undefined || cursor === null || cursor === '' ? 0 : /^\d{1,7}$/.test(String(cursor)) ? Number(cursor) : NaN;
  if (!Number.isFinite(from)) return { ok: false, message: 'That cursor is not one Call.md gave.' };
  let dir;
  try {
    dir = P.meetingDir(null, meetingId);
    if (!fs.lstatSync(P.userPath(dir)).isDirectory()) throw new Error('not a folder');
  } catch {
    return { ok: false, message: CHOOSE_A_CALL };
  }
  // Fail closed: without info.json, read and checked, nothing is returned (its links couldn't be taken out).
  let info = null;
  try {
    info = JSON.parse(readOwn(dir, 'info.json', (f) => store.readText(f)));
  } catch {
    info = null;
  }
  if (!info || typeof info !== 'object' || Array.isArray(info)) return { ok: false, message: NOT_NOW };
  let scrub;
  try {
    scrub = ownLinkScrubber(info);
  } catch {
    return { ok: false, message: NOT_NOW };
  }
  const out = { ok: true };
  const needEvents = want.includes('time') || want.includes('transcript');
  const events = needEvents ? readOwn(dir, 'events.jsonl', (f) => store.readJsonLines(f)) || [] : [];
  const startedAt = Date.parse(info.started_at) || (events[0] && events[0].ts) || null;
  if (want.includes('title')) out.title = (typeof info.title === 'string' && scrub(info.title).trim().slice(0, 200)) || 'Meeting';
  if (want.includes('time') && startedAt) {
    const ended = Array.isArray(events) ? events.find((e) => e && e.t === 'ended') : null;
    const endMs = ended && Number.isFinite(ended.ts) ? ended.ts : Number.isFinite(info.duration_sec) ? startedAt + info.duration_sec * 1000 : null;
    out.start = new Date(startedAt).toISOString();
    out.end = endMs && endMs >= startedAt ? new Date(endMs).toISOString() : null;
  }
  if (want.includes('summary')) out.summary = cleanSummary(readOwn(dir, 'summary.md', (f) => store.readText(f)), scrub) || null;
  if (want.includes('transcript')) {
    const lines = T.renderPlainLines(T.segmentsFrom(Array.isArray(events) ? events : [], startedAt || now())).map(scrub);
    const page = [];
    let size = 0;
    let i = Math.min(from, lines.length);
    for (; i < lines.length && page.length < PAGE_LINES; i++) {
      if (page.length && size + lines[i].length > PAGE_CHARS) break;
      page.push(lines[i].slice(0, PAGE_CHARS));
      size += lines[i].length;
    }
    out.transcript = { lines: page, total: lines.length, next_cursor: i < lines.length ? String(i) : null };
  }
  return out;
}

/**
 * Meetings an assistant read from the person's calendar, added to Call.md's upcoming list: only the next 24 hours,
 * only id, title, start and end. What is already listed stays as it is (the scheduled refresh is the authority);
 * the list keeps its source, so that refresh still replaces it as before. Returns { ok, doc, added, left_out }.
 */
function addUpcoming(previous, given, { now = Date.now() } = {}) {
  if (!Array.isArray(given)) return { ok: false, message: 'events must be a list of {id, title, start, end}.' };
  if (given.length > MAX_EVENTS) return { ok: false, message: `At most ${MAX_EVENTS} events at once.` };
  const picked = given
    .filter((e) => e && typeof e === 'object' && !Array.isArray(e))
    .map((e) => ({ id: typeof e.id === 'string' ? e.id : undefined, title: e.title, start: e.start, end: e.end }));
  const fresh = S.normalizeUpcoming(picked, now).filter((e) => Date.parse(e.end) > now && Date.parse(e.start) <= now + AHEAD_MS);
  const prev = previous && typeof previous === 'object' ? previous : {};
  const kept = prev.calendar === false ? [] : S.normalizeUpcoming(prev, now);
  const ids = new Set(kept.map((e) => e.id));
  const added = fresh.filter((e) => !ids.has(e.id));
  const events = [...kept, ...added].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const doc = S.upcomingDoc(events, { source: prev.source || 'assistant', now });
  return { ok: true, doc, added: added.length, left_out: given.length - fresh.length };
}

/**
 * The routes, for lib/control.js. deps:
 *   enabled()          settings.local_mcp, read on every request
 *   notFound(key)      throws what the control server answers for an unknown endpoint
 *   pin, checks        createPin(), createChecks()
 *   readUpcoming(), writeUpcoming(doc)   upcoming.json
 *   log(level, msg, data)   never given titles or text
 * No route chooses or changes the shared call: only the app does, from the person's own action (pin.set).
 */
function routes({ enabled, notFound, pin, checks, readUpcoming, writeUpcoming, log = () => {}, now = Date.now }) {
  const gate = (key, fn) => (body) => {
    if (!enabled()) return notFound(key);
    return fn(body || {});
  };
  const out = {
    'POST /mcp/check/begin': gate('POST /mcp/check/begin', () => checks.begin()),
    'POST /mcp/check/finish': gate('POST /mcp/check/finish', (b) => {
      const r = checks.finish(b.challenge, b.calendar_result);
      log('info', 'local MCP check', { ok: r.ok });
      return r;
    }),
    'POST /mcp/context': gate('POST /mcp/context', (b) => {
      const id = pin.get();
      if (!id) return { ok: false, message: CHOOSE_A_CALL };
      return callContext(id, { fields: b.fields, cursor: b.cursor }, { now });
    }),
    'POST /mcp/upcoming': gate('POST /mcp/upcoming', (b) => {
      const r = addUpcoming(readUpcoming(), b.events, { now: now() });
      if (!r.ok) return r;
      writeUpcoming(r.doc);
      log('info', 'local MCP meetings', { added: r.added, left_out: r.left_out });
      return { ok: true, added: r.added, left_out: r.left_out };
    }),
  };
  return out;
}

module.exports = { routes, createPin, createChecks, callContext, addUpcoming, cleanSummary, ownLinkScrubber, addressKey, NOT_NOW, MAX_DEPTH, PIN_MS, CHECK_MS, AHEAD_MS, PAGE_LINES, FIELDS, CHOOSE_A_CALL };
