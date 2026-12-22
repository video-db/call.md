'use strict';

/**
 * Tips: a short note about something Call.md can do, on the floating controls or at the foot of the Call.md window's
 * sidebar, one at a time, each only a few times. This file holds the tips and the rules, as data and pure functions;
 * main.js builds the context, shows the tip, runs its action and keeps the counts in settings (tips.seen).
 *
 * The rules: never with "Show tips" off or cards paused (do not disturb), never while another tip shows, never over a
 * question on the controls, never while the screen is shared, never in a call's first minute. At most one tip per call,
 * one on the idle controls a day, and two days before the same tip comes back. A tip is done once its action is used,
 * its feature is used some other way, it is closed twice, or it has shown MAX_SHOWS times. Among the tips that are due,
 * one is picked at random, so they take turns. Summary language takes priority on a ready summary, up to two
 * distinct calls instead of the usual time cooldown and six shows.
 */

const { waylandSession } = require('./session');

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const MAX_SHOWS = 6; // each tip at most this many times
const CLOSES_DONE = 2; // closed this many times: done
const COOLDOWN_MS = 2 * DAY_MS; // before the same tip comes back
const IDLE_GAP_MS = DAY_MS; // one tip a day on the idle controls
const CALL_QUIET_MS = MINUTE_MS; // never in a call's first minute
const LIVE_ASK_MS = 5 * MINUTE_MS; // "Ask Claude while the call happens": five minutes into a call

/**
 * Where a tip shows: 'idle' the controls while nothing records, 'call' the controls during a recording, 'window' the
 * Call.md window, 'after' the Call.md window soon after a call ended.
 */
const WHERE = Object.freeze(['idle', 'call', 'after', 'window']);

/**
 * The tips. title may be a function of the context (the shortcut as it is set). actions: { id, label, primary, quiet } for
 * main.js to run; none means × only. platforms: null for all, else process.platform values. when(ctx): whether it
 * applies now (see tipContext in main.js for the fields).
 */
const TIPS = Object.freeze([
  {
    id: 'live-ask',
    // Named for Ask's assistant (Claude or ChatGPT), as the during-call switch is.
    title: (c) => `Ask ${c.assistantName} while the call happens`,
    line: 'It follows the conversation and suggests what to ask next.',
    // Ask now asks once (main.js askIn); Every call turns "Open Claude during calls" on. The only tip with two.
    actions: [{ id: 'ask', label: 'Ask now', primary: true }, { id: 'every', label: 'Every call', quiet: true }],
    where: ['call'],
    platforms: null,
    when: (c) => Boolean(c.assistant && c.assistantName) && c.openDuring !== true && Number(c.elapsedMs) >= LIVE_ASK_MS && c.sharing !== true,
  },
  {
    id: 'shortcut',
    title: (c) => `Record from any app with ${c.recordKey}`,
    line: 'Press it again to pause or resume.',
    actions: [{ id: 'shortcut', label: 'Change shortcut' }],
    where: ['idle'],
    platforms: null,
    // The shortcut is registered, and the last recording was started from the bar. GNOME on Wayland lets no app
    // have a shortcut of its own, so there it would not work.
    when: (c) => Boolean(c.recordKey) && c.lastStart === 'bar' && !c.gnomeWayland,
  },
  {
    id: 'pop-out',
    title: 'Pop out the transcript',
    line: 'Keep it beside your call in its own window.',
    actions: [{ id: 'pop-out', label: 'Pop out' }],
    where: ['call'],
    platforms: null,
    when: (c) => c.txShown === true && c.txPopped !== true,
  },
  {
    id: 'pin',
    title: 'Mark a moment',
    line: 'Click any line in the transcript to pin it to the call.',
    actions: [{ id: 'transcript', label: 'Show transcript' }],
    where: ['call'],
    platforms: null,
    // No pin made in any call yet: a pin marks this tip done (main.js pinMoment). A live transcript to click.
    when: (c) => c.transcript === true,
  },
  {
    id: 'screen-pause',
    title: 'Showing something private?',
    line: 'Pause just the screen from its icon. Your audio keeps recording.',
    actions: [],
    where: ['call'],
    platforms: ['darwin', 'win32'], // Linux records no screen
    // The screen or a window is being recorded; pausing it once marks this tip done.
    when: (c) => c.screenOn === true,
  },
  {
    id: 'answer-here',
    title: 'Chat with the meeting in Call.md',
    line: 'Ask about a call and read the answer on its page.',
    actions: [{ id: 'answer-here', label: 'Try it' }],
    where: ['window'],
    platforms: null, // Windows too since #182; answerReady is false where Codex can't run (a path with spaces and no short path)
    when: (c) => c.answerReady === true && c.answerHere !== true,
  },
  {
    id: 'open-calls',
    title: 'Calls open in your browser',
    line: 'Prefer the Call.md app? You can switch.',
    actions: [{ id: 'open-calls', label: 'Change' }],
    where: ['after'],
    platforms: null,
    when: (c) => c.openCalls === 'browser' && c.calls >= 3,
  },
  {
    id: 'connect',
    title: 'Ask about any call',
    line: 'Connect Claude or ChatGPT to your calls.',
    actions: [{ id: 'connect', label: 'Connect' }],
    where: ['idle', 'window'],
    platforms: null,
    // The second and last unasked offer, a few days after the first Saved card's, until one is set up (main.js).
    when: (c) => c.connectDue === true,
  },
  {
    id: 'meetings',
    title: 'Keep your meetings up to date',
    line: 'Codex can fill in your meeting list for you.',
    actions: [{ id: 'meetings', label: 'Turn on' }],
    where: ['window'],
    platforms: null, // Codex only, wherever Codex is
    when: (c) => c.codex === true && c.meetingsSync !== true,
  },
  {
    id: 'summary-language',
    title: 'Summaries in one language',
    line: 'Choose the language for new summaries.',
    actions: [{ id: 'summary-language', label: 'Choose' }],
    where: ['window'],
    platforms: null,
    maxShows: 2,
    when: (c, seen) => !c.recording && c.summary && c.summaryLanguage === 'auto' && c.summaryCall && c.summaryCall !== seen?.lastCall,
  },
  {
    id: 'summary-focus',
    title: "Pick the summary's focus",
    line: 'Decisions, risks, next steps: tell Call.md what matters.',
    actions: [{ id: 'summary-focus', label: 'Set focus' }],
    where: ['window'],
    platforms: null,
    // The summary is on and its prompt is still the default (empty: lib/settings.js summary_prompt).
    when: (c) => c.summary !== false && !c.summaryPrompt && c.calls >= 3,
  },
]);

const byId = new Map(TIPS.map((t) => [t.id, t]));

/** A tip by its id, or null. */
function tipById(id) {
  return byId.get(id) || null;
}

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const count = (v) => (Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 999) : 0);

/**
 * tips.seen as saved in settings, cleaned: { [id]: { shown, done, closed, last } } with whole counts, a switch and a
 * time (ms since 1970, 0 never). Only summary language remembers the last call digest. Ids of tips this version doesn't have are kept (a later version may), at most 40.
 */
function cleanSeen(seen) {
  const out = {};
  if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return out;
  for (const [id, v] of Object.entries(seen).slice(0, 40)) {
    if (!ID.test(id) || !v || typeof v !== 'object') continue;
    out[id] = { shown: count(v.shown), done: v.done === true, closed: count(v.closed), last: Number.isFinite(v.last) && v.last > 0 ? v.last : 0 };
    if (id === 'summary-language' && typeof v.lastCall === 'string' && /^[a-f0-9]{64}$/.test(v.lastCall)) out[id].lastCall = v.lastCall;
  }
  return out;
}

/** Whether a tip is done: its action used, its feature used, closed twice, or shown its most. */
function isDone(entry, id) {
  return Boolean(entry) && (entry.done === true || count(entry.shown) >= (byId.get(id)?.maxShows ?? MAX_SHOWS) || count(entry.closed) >= CLOSES_DONE);
}

/** Whether a tip came long enough ago to come back. */
function cooled(entry, now) {
  return !entry || !(entry.last > 0) || now - entry.last >= COOLDOWN_MS;
}

/** The places a moment offers: the window soon after a call is 'after' too. */
function placesOf(c) {
  if (c.surface === 'window') return c.afterCall ? ['window', 'after'] : ['window'];
  return WHERE.includes(c.surface) ? [c.surface] : [];
}

/** GNOME on Wayland, where no app can have a global shortcut (Electron's register succeeds, and nothing fires). */
function gnomeWayland(env = {}) {
  return waylandSession(env) && /gnome/i.test(String(env.XDG_CURRENT_DESKTOP || ''));
}

/** A tip as it shows: { id, title, line, actions }. */
function tipView(tip, c) {
  return { id: tip.id, title: typeof tip.title === 'function' ? tip.title(c) : tip.title, line: tip.line, actions: tip.actions.map((a) => ({ ...a })) };
}

/**
 * The tip to show now, or null.
 *   ctx: {
 *     surface: 'idle' | 'call' | 'window', on (Show tips), dnd (cards paused), signedIn, showing (a tip shows already,
 *     anywhere), question (a question is open on the controls), sharing (true while the screen is shared; null when
 *     that can't be told), recording, elapsedMs (of the recording), callTipped (a tip showed in this call), idleAt
 *     (when the last tip on the idle controls showed), afterCall (a call ended a little while ago), platform, and the
 *     fields the tips' conditions read }
 *   seen: settings tips.seen; now: ms; rand: () => [0, 1), which of the due tips
 */
function nextTip(ctx, seen, now = Date.now(), rand = Math.random) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  if (c.on === false || c.dnd === true || c.signedIn !== true || c.showing === true || c.sharing === true) return null;
  const places = placesOf(c);
  if (!places.length) return null;
  if (c.surface !== 'window' && c.question === true) return null; // a question on the controls always wins
  if (c.recording === true && (c.callTipped === true || !(Number(c.elapsedMs) >= CALL_QUIET_MS))) return null;
  if (c.surface === 'call' && c.recording !== true) return null;
  if (c.surface === 'idle' && (c.recording === true || now - (Number(c.idleAt) || 0) < IDLE_GAP_MS)) return null;
  const all = cleanSeen(seen);
  const due = TIPS.filter((t) => {
    if (!t.where.some((w) => places.includes(w))) return false;
    if (t.platforms && !t.platforms.includes(c.platform)) return false;
    const entry = all[t.id];
    if (isDone(entry, t.id)) return false;
    // A distinct ready summary replaces the time cooldown for this tip alone.
    if (t.id !== 'summary-language' && (c.summaryOnly || !cooled(entry, now))) return false;
    try {
      return t.when(c, entry) === true;
    } catch {
      return false;
    }
  });
  if (!due.length) return null;
  const language = due.find(t => t.id === 'summary-language');
  if (language) return tipView(language, c);
  const r = Number(rand());
  const at = Number.isFinite(r) ? Math.min(due.length - 1, Math.max(0, Math.floor(r * due.length))) : 0;
  return tipView(due[at], c);
}

/**
 * tips.seen after something happened to a tip: 'shown' counts a show and when; 'used' (its action) and 'done' (its
 * feature used some other way) finish it; 'closed' counts a ×, and the second finishes it. A tip shown MAX_SHOWS times
 * is done. Returns a new object; an unknown tip or event changes nothing.
 */
function markTip(seen, id, what, now = Date.now(), summaryCall = null) {
  const all = cleanSeen(seen);
  if (!byId.has(id)) return all;
  const was = all[id] || { shown: 0, done: false, closed: 0, last: 0 };
  const next = { ...was };
  if (what === 'shown') {
    if (id === 'summary-language') {
      if (!summaryCall || summaryCall === was.lastCall || isDone(was, id)) return all;
      next.lastCall = summaryCall;
    }
    next.shown = count(was.shown + 1);
    next.last = now;
  } else if (what === 'used' || what === 'done') next.done = true;
  else if (what === 'closed') next.closed = count(was.closed + 1);
  else return all;
  if (isDone(next, id)) next.done = true;
  return { ...all, [id]: next };
}

module.exports = {
  CALL_QUIET_MS,
  CLOSES_DONE,
  COOLDOWN_MS,
  IDLE_GAP_MS,
  LIVE_ASK_MS,
  MAX_SHOWS,
  TIPS,
  WHERE,
  cleanSeen,
  gnomeWayland,
  isDone,
  markTip,
  nextTip,
  tipById,
};
