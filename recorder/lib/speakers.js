'use strict';

/*
 * The people on the other side of a call. VideoDB labels each final line from
 * the computer's audio with a letter (A, B, …), and the letters start again
 * whenever that side's transcript starts again (a pause, or muting the
 * computer's audio), so a person here is a run and a letter: "1A", "2B".
 * Each shows as "Speaker A" until named. Names come from you (the ⋮ list), or
 * from VideoDB's pro text model reading the call, and only when the model
 * quotes words that really are in the transcript. The basic model gives the
 * wrong people names, sure of itself; pro gets them right. The rules are worded
 * so that a person someone else names gets a name too: a stricter wording names
 * only the person who says their own name.
 *
 * Pure: the recorder keeps the state object and writes each name to
 * events.jsonl as { t: 'speaker', who, name, by, quote }.
 */

const NAME_MODEL = 'pro';
const NAME_EVERY_MS = 45_000; // at most one look this often, while someone is unnamed and new lines came in
const NAME_MAX_ASKS = 20; // per meeting
const NAME_TIMEOUT_MS = 90_000;
const PROMPT_LINES = 60;
const SHADES = 4;

const LETTER = /^[A-Z]{1,2}$/;

function create() {
  return { order: [], byKey: {}, asks: 0, lastAskAt: 0, linesAtAsk: 0, busy: false };
}

/** The person key for a run and a letter, or null. */
function keyOf(run, letter) {
  return Number.isInteger(run) && run > 0 && LETTER.test(String(letter || '')) ? `${run}${letter}` : null;
}

function letterOf(key) {
  const m = /^\d+([A-Z]{1,2})$/.exec(String(key || ''));
  return m ? m[1] : '?';
}

/** Note that a person spoke: true when they are new. */
function see(people, key) {
  if (!key || people.byKey[key]) return false;
  people.byKey[key] = { key, name: null, by: null, quote: null };
  people.order.push(key);
  return true;
}

const clean = (s, n) =>
  String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

/** A name someone could have: a few words, no digits-only, at most 40 characters. */
function okName(name) {
  const n = clean(name, 60);
  if (!n || n.length > 40 || n.split(' ').length > 4) return null;
  if (!/\p{L}/u.test(n)) return null;
  if (/^(speaker|them|you|unknown|n\/a|none)\b/i.test(n)) return null;
  return n;
}

/** What a person is called: their name, or "Speaker A". */
function displayName(people, key) {
  const p = people && people.byKey[key];
  return (p && p.name) || `Speaker ${letterOf(key)}`;
}

/**
 * The person's shade on the controls and the page, 0 to 3: in order of first
 * speaking, and the same for one name across runs (after a pause, Priya keeps
 * her shade once she is named again).
 */
function shadeOf(people, key) {
  const seen = [];
  for (const k of people.order) {
    const p = people.byKey[k];
    const id = p.name ? `n:${p.name.toLowerCase()}` : `k:${k}`;
    if (!seen.includes(id)) seen.push(id);
    if (k === key) return seen.indexOf(id) % SHADES;
  }
  return 0;
}

/** You named someone: kept over anything the model says. Empty clears your name. */
function rename(people, key, name) {
  const p = people.byKey[key];
  if (!p) return null;
  const n = okName(name);
  if (name && !n) return null;
  p.name = n;
  p.by = n ? 'you' : null;
  p.quote = null;
  return p;
}

/** The people still without a name who spoke in the lines given. */
function unnamed(people, segments) {
  const spoke = new Set(segments.filter((s) => s.who).map((s) => s.who));
  return people.order.filter((k) => !people.byKey[k].name && spoke.has(k));
}

/** Whether to ask the model now. */
function shouldAsk(people, { now, segments, on = true }) {
  if (!on || people.busy || people.asks >= NAME_MAX_ASKS) return false;
  if (now - people.lastAskAt < NAME_EVERY_MS) return false;
  if (segments.length <= people.linesAtAsk) return false; // nothing new since the last look
  return unnamed(people, segments.slice(-PROMPT_LINES)).length > 0;
}

const promptLabel = (people, s) => (s.src === 'me' ? 'You' : s.who ? `Speaker ${s.who}` : 'Them (unlabelled)');

/**
 * The prompt. Lines are "You: …" (the user's microphone) and "Speaker 1A: …"
 * (the other side, by run and letter). Known names go in, so a person who
 * spoke before a pause can be recognised by what they say.
 */
function namingPrompt({ people, segments, title, attendees = [], myNames = [] }) {
  const recent = segments.slice(-PROMPT_LINES);
  const lines = recent.map((s) => `${promptLabel(people, s)}: ${clean(s.text, 400)}`);
  const asking = unnamed(people, recent);
  const known = people.order.filter((k) => people.byKey[k].name).map((k) => `Speaker ${k} is ${people.byKey[k].name}`);
  const invite = attendees.map((a) => clean(a, 80)).filter(Boolean).slice(0, 30);
  return [
    'You match speakers in a live call transcript to their names.',
    '"You" is the user, on their microphone. Each "Speaker <run><letter>" is one other person on the call; the same person can have another label after a pause.',
    `The call: "${clean(title || 'Meeting', 200)}".`,
    invite.length ? `People invited: ${invite.join(', ')}.` : 'Nobody is known from an invite.',
    myNames.length ? `The user's own name may be ${myNames.map((n) => clean(n, 60)).join(' or ')}; never give it to a speaker.` : '',
    known.length ? `Already known: ${known.join('; ')}.` : '',
    '',
    'Transcript, oldest first:',
    ...lines,
    '',
    `Name only these speakers: ${asking.map((k) => `Speaker ${k}`).join(', ')}.`,
    'Rules: name a speaker only when the transcript shows who they are: they say their own name ("Ada here", "this is Priya"), or someone says a name to them and they reply. A name someone says belongs to the person they are talking to, usually the one who spoke just before or just after them, never to the one saying it. A name from the invite helps spell it, but is not enough alone.',
    'Quote the exact words from the transcript that show it. Never give two speakers with the same run the same name. When unsure, leave the speaker out.',
    'Answer JSON only: {"names": [{"speaker": "1B", "name": "Priya", "quote": "thanks Priya", "sure": "high"}]} or {"names": []}.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

const norm = (s) =>
  String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * The names to apply from the model's answer: [{ key, name, quote }]. Only
 * "high", only for unnamed people asked about, only with a quote found in
 * the transcript, never the user's own name, never one name for two people
 * of the same run.
 */
function parseNames(raw, { people, segments, myNames = [] }) {
  let reply = raw;
  if (typeof reply === 'string') {
    try {
      reply = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      return [];
    }
  }
  const list = reply && Array.isArray(reply.names) ? reply.names : [];
  const recent = segments.slice(-PROMPT_LINES);
  const asking = new Set(unnamed(people, recent));
  const text = norm(recent.map((s) => s.text).join(' \n '));
  const mine = new Set(myNames.map(norm).filter(Boolean));
  const taken = new Map(); // run -> names given in that run
  for (const k of people.order) if (people.byKey[k].name) addTaken(taken, k, people.byKey[k].name);
  const out = [];
  for (const item of list.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.speaker || '').replace(/^speaker\s*/i, '').trim();
    const name = okName(item.name);
    const quote = clean(item.quote, 200);
    if (!asking.has(key) || !name || String(item.sure || '').toLowerCase() !== 'high') continue;
    if (!quote || !text.includes(norm(quote))) continue;
    if (mine.has(norm(name)) || [...mine].some((n) => norm(name).split(' ')[0] === n.split(' ')[0])) continue;
    const run = key.replace(/[A-Z]+$/, '');
    if ((taken.get(run) || new Set()).has(norm(name))) continue;
    addTaken(taken, key, name);
    asking.delete(key);
    out.push({ key, name, quote });
  }
  return out;
}

function addTaken(taken, key, name) {
  const run = key.replace(/[A-Z]+$/, '');
  if (!taken.has(run)) taken.set(run, new Set());
  taken.get(run).add(norm(name));
}

/** Applies the model's names; never over a name already set. Returns those applied. */
function applyNames(people, picks) {
  const done = [];
  for (const p of picks) {
    const person = people.byKey[p.key];
    if (!person || person.name) continue;
    person.name = p.name;
    person.by = 'ai';
    person.quote = p.quote;
    done.push(person);
  }
  return done;
}

/** People and names from a meeting's events (events.jsonl), for the page and transcript.md. */
function fromEvents(events) {
  const people = create();
  for (const e of events || []) {
    if (!e) continue;
    if (e.t === 'transcript' && e.who) see(people, e.who);
    if (e.t === 'speaker' && e.who) {
      see(people, e.who);
      const p = people.byKey[e.who];
      const n = e.name ? okName(e.name) : null;
      if (e.by === 'you') {
        p.name = n;
        p.by = n ? 'you' : null;
        p.quote = null;
      } else if (n && !p.name) {
        p.name = n;
        p.by = 'ai';
        p.quote = clean(e.quote, 200) || null;
      }
    }
  }
  return people;
}

/** What the controls need: [{ key, name, label, shade, by, quote }] in order of first speaking. */
function view(people) {
  return people.order.map((k) => {
    const p = people.byKey[k];
    return { key: k, name: p.name, label: displayName(people, k), shade: shadeOf(people, k), by: p.by, quote: p.quote };
  });
}

/** Possible spellings of the user's own name, from their sign-in email ("alex@example.com" -> "alex"). */
function myNamesFrom(email) {
  const local = String(email || '').split('@')[0];
  if (!local) return [];
  const parts = local.split(/[._-]+/).filter((p) => p.length > 1 && /\p{L}/u.test(p));
  return parts.length ? [parts.join(' ')] : [];
}

/** Everybody a finished call names, for its row in the Calls list: the voices heard, then who was invited. */
function everybody(info, events) {
  const invited = (Array.isArray(info.attendees) ? info.attendees : []).map(a => (typeof a === 'string' ? a : a && (a.name || a.email)));
  return [...new Set([...view(fromEvents(events)).map(p => p.label), ...invited.filter(Boolean)])];
}

module.exports = {
  NAME_MODEL,
  NAME_EVERY_MS,
  NAME_MAX_ASKS,
  NAME_TIMEOUT_MS,
  create,
  everybody,
  keyOf,
  letterOf,
  see,
  displayName,
  shadeOf,
  rename,
  unnamed,
  shouldAsk,
  namingPrompt,
  parseNames,
  applyNames,
  fromEvents,
  view,
  myNamesFrom,
  okName,
};
