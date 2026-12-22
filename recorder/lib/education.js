'use strict';

/**
 * First use and What's new: the "Get started" checklist (five steps, each pointing at a real control) and each
 * version's highlights (a one-time card above the bar after an update, and the What's new page in the Call.md
 * window). This file holds the steps, the targets the highlights may point at, and the rules, as data and pure
 * functions; main.js builds the context, shows the surfaces and keeps the state in settings (education).
 *
 * The rules: nothing automatic with "Show tips" off or cards paused, and never while recording, paused, stopping,
 * saving, sharing the screen or while setup, a question or a card is on the controls. Recording always wins: a start
 * from anywhere closes the pointer at once and leaves the checklist where it was. Replay works whenever idle.
 * Highlights come only from content bundled in this build, and only for targets this build has (TARGETS).
 */

/** The checklist, in order. target: a key of TARGETS. */
const STEPS = Object.freeze([
  { id: 'record', title: 'Record a call', target: 'window.record' },
  { id: 'find', title: 'Find a call', target: 'calls.search' },
  { id: 'transcript', title: 'Read the transcript', target: 'call.transcript' },
  { id: 'ask', title: 'Ask about a call', target: 'call.ask' },
  { id: 'open-calls', title: 'Choose where calls open', target: 'settings.general.openCalls' },
]);

/**
 * Where guidance and See it may point: surface 'bar' (the floating controls) or 'window' (the Call.md window, with a
 * view: calls, call or settings, and a section), a CSS selector for the control, the platforms that have it (null: all) and what it needs.
 * Content naming any other target is dropped when it loads.
 */
const TARGETS = Object.freeze({
  'window.record': { surface: 'window', view: 'calls', sel: '#record', platforms: null },
  'calls.search': { surface: 'window', view: 'calls', sel: '#search-label', platforms: null },
  'bar.record': { surface: 'bar', sel: '#main', platforms: null },
  'call.transcript': { surface: 'window', view: 'call', sel: '#tab-Transcript', platforms: null, sample: true },
  'call.ask': { surface: 'window', view: 'call', sel: '#ask-box', platforms: null, sample: true },
  'call.share': { surface: 'window', view: 'call', sel: '#share-call', platforms: null, sample: true },
  'calls.comingUp': { surface: 'window', view: 'calls', sel: '.cu', platforms: null },
  'calls.credit': { surface: 'window', view: 'calls', sel: '#credit', platforms: null, needs: 'signedIn' },
  'sidebar.help': { surface: 'window', view: 'calls', sel: '#nav-help', platforms: null },
  'settings.ai.summaryLanguage': { surface: 'window', view: 'settings', section: 'ai', field: 'summary-language', sel: '#summary-language-row', platforms: null },
  'settings.search': { surface: 'window', view: 'settings', section: 'general', sel: '#settings-search', platforms: null },
  'settings.general.openCalls': { surface: 'window', view: 'settings', section: 'general', field: 'open-calls', sel: '#open-calls-row', platforms: null },
  'settings.appearance.shrink': { surface: 'window', view: 'settings', section: 'appearance', sel: '#minimise-row', platforms: null },
  'settings.ai.chat': { surface: 'window', view: 'settings', section: 'ai', sel: '#answer-here', platforms: null, needs: 'signedIn' },
  'settings.recording.capture': { surface: 'window', view: 'settings', section: 'recording', sel: '#screen-row', platforms: ['darwin', 'win32'] },
});

/** Each step's pointer: what it says next to its control. */
const POINTERS = Object.freeze({
  record: { title: 'Record a call', body: 'Start here, or with your shortcut. Recording always comes first: this guide steps aside.' },
  find: { title: 'Find a call', body: 'Every call you record is listed here. Search finds any call by its title, people or words.' },
  transcript: { title: 'Read the transcript', body: 'Every turn of the call, with who said it and when. Click a time to play that moment.' },
  ask: { title: 'Ask about a call', body: 'Ask your AI app about this call, or chat with it right here. On this sample, try it on your own calls.' },
  'open-calls': { title: 'Choose where calls open', body: 'After you stop, a call opens in VideoDB or in this app. Pick whichever suits you.' },
});

const FIRST_RUN = Object.freeze(['none', 'offered', 'skipped', 'done']);
const RECEIPT = Object.freeze(['pending', 'shown', 'quiet']);
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** A version string, x.y.z. Only strings are tested: anything else (an object whose toString throws) is not a version. */
const isVersion = (v) => typeof v === 'string' && VERSION.test(v);
const ITEM_ID = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_ITEMS = 3;
const TEXT_MAX = 120;

const plain = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});

/** -1, 0 or 1 for two x.y.z versions; anything else sorts first. */
function compareVersions(a, b) {
  const pa = isVersion(a) ? a.split('.').map(Number) : [-1, -1, -1];
  const pb = isVersion(b) ? b.split('.').map(Number) : [-1, -1, -1];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/**
 * settings.education, cleaned: { firstRun, steps: { [id]: true }, dismissed (the checklist's ×), interrupted (a
 * pointer was closed by a recording), lastVersion, highlights: { [version]: receipt }, seenPage (the What's new page's
 * version last opened) }. At most 12 receipts, newest kept.
 */
function cleanEducation(e) {
  const x = plain(e);
  const steps = {};
  for (const s of STEPS) if (plain(x.steps)[s.id] === true) steps[s.id] = true;
  const receipts = Object.entries(plain(x.highlights))
    .filter(([v, r]) => isVersion(v) && RECEIPT.includes(r))
    .sort(([a], [b]) => compareVersions(b, a))
    .slice(0, 12);
  return {
    firstRun: FIRST_RUN.includes(x.firstRun) ? x.firstRun : 'none',
    steps,
    dismissed: x.dismissed === true,
    interrupted: x.interrupted === true,
    lastVersion: isVersion(x.lastVersion) ? x.lastVersion : null,
    highlights: Object.fromEntries(receipts),
    seenPage: isVersion(x.seenPage) ? x.seenPage : null,
  };
}

/**
 * The state at launch. fresh: no earlier install (no settings history); prior: the version that ran before, when known.
 * A fresh install offers the checklist and no highlights. A forward update marks this version's highlights pending; a
 * downgrade or a repeat launch stays quiet, and so does an unknown history unless no education was ever saved. An install that was already set up never gets the
 * checklist offered automatically (Replay stays).
 */
function atLaunch(e, { version, fresh, prior, setUp }) {
  const s = cleanEducation(e);
  if (!isVersion(version)) return s;
  // Education first shipped in 2.3.0: a set-up install with no education saved ran an earlier version, even where that
  // version wasn't recorded (Windows and Linux before 2.3.0).
  const earlier = !s.lastVersion && setUp && Object.keys(plain(e)).length === 0 ? '0.0.0' : null;
  const before = s.lastVersion || (isVersion(prior) ? prior : earlier);
  const next = { ...s, lastVersion: version, highlights: { ...s.highlights } };
  if (fresh) return { ...next, highlights: { ...next.highlights, [version]: 'quiet' } };
  if (s.firstRun === 'none' && setUp) next.firstRun = 'done'; // an existing install: no automatic checklist
  const order = before ? compareVersions(version, before) : 0;
  if (order > 0 && !next.highlights[version]) next.highlights[version] = 'pending';
  else if (order < 0 && next.highlights[version] === 'pending') next.highlights[version] = 'quiet'; // a downgrade never shows a card
  else if (!next.highlights[version]) next.highlights[version] = 'quiet';
  return cleanEducation(next);
}

/**
 * Whether guidance may appear on its own now. ctx: { on (Show tips), dnd, recording (starting, recording, paused,
 * stopping or saving), sharing, setupOpen, cardOpen (a question, reminder, call or Saved card on the controls),
 * question }. Replay and the What's new page skip this (they are asked for) except while recording.
 */
function quietNow(ctx) {
  const c = plain(ctx);
  return c.on === false || c.dnd === true || c.recording === true || c.sharing === true || c.setupOpen === true || c.cardOpen === true || c.question === true;
}

/** Whether the checklist shows in the sidebar: offered (or replayed), not closed, and not finished. */
function checklistVisible(e) {
  const s = cleanEducation(e);
  if (s.dismissed || s.firstRun !== 'offered') return false;
  return STEPS.some((st) => !s.steps[st.id]);
}

/** Offer the checklist now: once, after setup, when nothing else is going on. */
function offerChecklist(e, ctx) {
  const s = cleanEducation(e);
  return s.firstRun === 'none' && plain(ctx).setUp === true && !quietNow(ctx);
}

/** The next unfinished step after `after` (in order, then from the top), or the first unfinished one; null when all are done. */
function nextStep(e, after = null) {
  const s = cleanEducation(e);
  const from = STEPS.findIndex((st) => st.id === after) + 1;
  return [...STEPS.slice(from), ...STEPS.slice(0, from)].find((st) => !s.steps[st.id]) || null;
}

/**
 * education after an event: 'offered', 'step' (id done), 'skip' (the whole guide), 'dismiss' (the checklist's ×),
 * 'interrupt' (a recording closed the pointer), 'replay' (start again from the top), 'card' (version: the bar card was
 * seen), 'page' (version: the What's new page was opened). Returns a new object; unknown events change nothing.
 */
function mark(e, what, arg) {
  const s = cleanEducation(e);
  switch (what) {
    case 'offered':
      return s.firstRun === 'none' ? { ...s, firstRun: 'offered' } : s;
    case 'step': {
      if (!STEPS.some((st) => st.id === arg)) return s;
      const steps = { ...s.steps, [arg]: true };
      const done = STEPS.every((st) => steps[st.id]);
      return { ...s, steps, interrupted: false, firstRun: done ? 'done' : s.firstRun === 'none' ? 'offered' : s.firstRun };
    }
    case 'skip':
      return { ...s, firstRun: 'skipped', interrupted: false };
    case 'dismiss':
      return { ...s, dismissed: true, interrupted: false };
    case 'interrupt':
      return { ...s, interrupted: true };
    case 'replay':
      // Each step set false, not left out: settings merge patches, so a missing key would keep the old true.
      return { ...s, firstRun: 'offered', steps: Object.fromEntries(STEPS.map((st) => [st.id, false])), dismissed: false, interrupted: false };
    case 'card':
      return isVersion(arg) && s.highlights[arg] === 'pending' ? { ...s, highlights: { ...s.highlights, [arg]: 'shown' } } : s;
    case 'page':
      return isVersion(arg) ? { ...s, seenPage: arg, highlights: s.highlights[arg] === 'pending' ? { ...s.highlights, [arg]: 'shown' } : s.highlights } : s;
    default:
      return s;
  }
}

const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX) : '');

/**
 * A version's bundled content, checked: { version, items: [{ id, title, body, target }], notes: [strings] }. Items with
 * an unknown target, a bad id or no title are dropped; at most MAX_ITEMS. No links or markup are read.
 */
function cleanContent(raw) {
  const r = plain(raw);
  if (!isVersion(r.version)) return null;
  const items = [];
  const ids = new Set();
  for (const it of Array.isArray(r.items) ? r.items : []) {
    const i = plain(it);
    const title = text(i.title);
    // Strings only: a key or id that isn't one is never coerced (its toString could throw).
    if (typeof i.id !== 'string' || !ITEM_ID.test(i.id) || ids.has(i.id) || !title || typeof i.target !== 'string' || !Object.hasOwn(TARGETS, i.target)) continue;
    ids.add(i.id);
    items.push({ id: i.id, title, body: text(i.body), target: i.target });
    if (items.length === MAX_ITEMS) break;
  }
  const notes = (Array.isArray(r.notes) ? r.notes : []).map(text).filter(Boolean).slice(0, 40);
  return { version: r.version, items, notes };
}

/**
 * Whether a target can be shown here: { ok, reason } where reason is 'platform' or 'signedIn' when it can't. See it
 * then opens the nearest page with one line instead of pointing at nothing, and never changes a setting.
 */
function targetState(id, ctx) {
  if (typeof id !== 'string' || !Object.hasOwn(TARGETS, id)) return { ok: false, reason: 'unknown' };
  const t = TARGETS[id];
  const c = plain(ctx);
  if (t.platforms && !t.platforms.includes(c.platform)) return { ok: false, reason: 'platform' };
  if (t.needs === 'signedIn' && c.signedIn !== true) return { ok: false, reason: 'signedIn' };
  return { ok: true, reason: null };
}

/** The highlights to show for a version on this platform: items whose targets exist here. */
function highlightsFor(content, ctx) {
  const c = cleanContent(content);
  if (!c) return [];
  return c.items.filter((i) => targetState(i.target, ctx).reason !== 'platform');
}

/**
 * The bundled content for a version (lib/whats-new/<version>.json), checked, or an empty quiet release when there is
 * none or it doesn't read. read: (path) => string, for tests.
 */
function loadContent(version, dir = require('path').join(__dirname, 'whats-new'), read = (p) => require('fs').readFileSync(p, 'utf8')) {
  const quiet = { version, items: [], notes: [] };
  if (!isVersion(version)) return quiet;
  try {
    const c = cleanContent(JSON.parse(read(require('path').join(dir, `${version}.json`))));
    return c && c.version === version ? c : quiet;
  } catch {
    return quiet;
  }
}

/** Whether the one-time bar card shows now: this version pending, items to show, and nothing else going on. */
function showCard(e, version, content, ctx) {
  const s = cleanEducation(e);
  return s.highlights[version] === 'pending' && highlightsFor(content, ctx).length > 0 && !quietNow(ctx);
}

/** The sidebar's dot: this version has highlights and its page hasn't been opened. */
function pageDot(e, version, content, ctx) {
  const s = cleanEducation(e);
  return s.seenPage !== version && highlightsFor(content, ctx).length > 0 && s.highlights[version] !== 'quiet';
}

module.exports = {
  MAX_ITEMS,
  POINTERS,
  STEPS,
  TARGETS,
  atLaunch,
  checklistVisible,
  cleanContent,
  cleanEducation,
  compareVersions,
  highlightsFor,
  loadContent,
  mark,
  nextStep,
  offerChecklist,
  pageDot,
  quietNow,
  showCard,
  targetState,
};
