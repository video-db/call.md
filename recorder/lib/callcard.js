'use strict';

const { quietStopMsFor } = require('./schedule');
const { inviteeNames } = require('./invitees');
const { range } = require('../ui/coming-up-rules');

/*
 * The call card at the top right: what
 * it says for a call the capture program noticed, a calendar meeting, and a
 * call that ended while recording (a call app's call counts down on the bar
 * instead). Pure: main.js shows the cards (cardwin.js).
 *
 * A card: { id, kind: 'detected' | 'calendar' | 'ended', line: 'dashed' |
 * 'solid', title, sub, action: { id, label, note?, logo: 'callmd' | app },
 * menu: [{ id, label }], ttlMs, app?, eventId? }.
 */

const CARD_MS = 30_000; // how long a card stays (held while the pointer is on it)
const MATCH_MS = 15 * 60_000; // a call this close to an event's start is that meeting
const DISMISS_MS = 3 * 60 * 60_000; // "Not now" lasts until the call ends, or this long at most
const ENDING_MS = 10_000; // a recorded call app's call ended: the bar counts down this long, then the recording stops
const END_QUIET_MS = 20_000; // the countdown waits for their side to be quiet this long (a headset switch also lets go of the mic)
const END_WAIT_MS = 2 * 60_000; // still talking this long after the app let go: ask with the card instead

// The apps whose calls people make, by the id the capture program gives (macOS bundle ids; Windows package
// family or file names). kind: what Granola-style titles call it.
const APPS = [
  [['us.zoom.xos', 'zoom.exe', 'zoom'], { name: 'Zoom', kind: 'meeting', color: '#2d8cff' }],
  [['com.microsoft.teams2', 'com.microsoft.teams', 'ms-teams.exe', 'msteams_8wekyb3d8bbwe', 'teams.exe'], { name: 'Microsoft Teams', kind: 'meeting', color: '#5b5fc7' }],
  [['com.tinyspeck.slackmacgap', 'slack.exe', 'com.slack.slack'], { name: 'Slack', kind: 'huddle', color: '#4a154b' }],
  [['com.apple.facetime'], { name: 'FaceTime', kind: 'call', color: '#34c759' }],
  [['net.whatsapp.whatsapp', 'desktop.whatsapp', '5319275a.whatsappdesktop_cv1g1gvanyjgm', 'whatsapp.exe', 'whatsapp.root.exe'], { name: 'WhatsApp', kind: 'call', color: '#25d366' }],
  [['com.hnc.discord', 'discord.exe'], { name: 'Discord', kind: 'call', color: '#5865f2' }],
  [['com.skype.skype', 'skype.exe'], { name: 'Skype', kind: 'call', color: '#00aff0' }],
  [['com.cisco.webexmeetingsapp', 'cisco-systems.spark', 'webex.exe', 'ciscowebexstart.exe'], { name: 'Webex', kind: 'meeting', color: '#07c160' }],
  [['com.google.chrome', 'chrome.exe'], { name: 'Google Chrome', kind: 'meeting', color: '#1a73e8', browser: true }],
  [['com.apple.safari'], { name: 'Safari', kind: 'meeting', color: '#0a84ff', browser: true }],
  [['company.thebrowser.browser'], { name: 'Arc', kind: 'meeting', color: '#fc4c64', browser: true }],
  [['org.mozilla.firefox', 'firefox.exe'], { name: 'Firefox', kind: 'meeting', color: '#ff7139', browser: true }],
  [['com.microsoft.edgemac', 'msedge.exe'], { name: 'Microsoft Edge', kind: 'meeting', color: '#0c59a4', browser: true }],
  [['com.brave.browser', 'brave.exe'], { name: 'Brave', kind: 'meeting', color: '#fb542b', browser: true }],
];
// macOS bundle identifiers and Windows executable names, as reported by capture.
const DICTATION = new Set([
  'com.electron.wispr-flow',
  'wispr flow.exe',
  'com.superduper.superwhisper',
  'com.goodsnooze.macwhisper',
  'com.apple.inputmethod.ironwood', // DictationIM
]);

function dictationApp(appId) {
  return typeof appId === 'string' && DICTATION.has(appId.toLowerCase());
}

const BY_ID = new Map(APPS.flatMap(([ids, info]) => ids.map((id) => [id, info])));

/**
 * The app an id belongs to: for a known app's own id, or a helper of it ("<id>.helper", "<id>.helper.renderer"),
 * that app's id as APPS has it; any other id as it is. The card names, mutes and puts off a call by this.
 */
function baseApp(appId) {
  if (typeof appId !== 'string' || !appId) return null;
  const id = appId.toLowerCase();
  if (BY_ID.has(id)) return id;
  for (let i = id.lastIndexOf('.'); i > 0; i = id.lastIndexOf('.', i - 1)) if (BY_ID.has(id.slice(0, i))) return id.slice(0, i);
  return appId;
}

/** What a call app is called, from its id: a known app's name (a helper is named as its app), else a readable form of the id. */
function appInfo(appId) {
  const id = String(baseApp(appId) || '').toLowerCase();
  const known = BY_ID.get(id);
  if (known) return known;
  if (!id) return { name: 'An app', kind: 'meeting', color: '#6e6e78' };
  const base = id.replace(/\.exe$/, '').split(/[._]/).filter(Boolean);
  const word = (base.length > 1 && /^(com|net|org|io|app|us|co|desktop)$/.test(base[0]) ? base[base.length - 1] : base[0]) || id;
  const name = word.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 40);
  return { name, kind: 'meeting', color: '#6e6e78' };
}

/** "Meeting detected", "Huddle detected" (Slack), "Call detected" (FaceTime, WhatsApp and the like). */
function detectedTitle(appId) {
  const kind = appInfo(appId).kind;
  return kind === 'huddle' ? 'Huddle detected' : kind === 'call' ? 'Call detected' : 'Meeting detected';
}

/** The calendar event a call that starts now belongs to: the closest whose start is within 15 minutes. */
function matchEvent(events, now) {
  let best = null;
  for (const e of events || []) {
    const start = Date.parse(e.start);
    const end = Date.parse(e.end);
    if (!Number.isFinite(start) || !(end > now)) continue;
    const off = Math.abs(start - now);
    if (off <= MATCH_MS && (!best || off < best.off)) best = { event: e, off };
  }
  return best ? best.event : null;
}

/** The meeting app a link opens: "Zoom", "Meet", "Teams", "Webex", or null. */
function linkApp(link) {
  try {
    const host = new URL(link).hostname.toLowerCase();
    if (/(^|\.)zoom\.(us|com)$/.test(host)) return 'Zoom';
    if (host === 'meet.google.com') return 'Meet';
    if (/(^|\.)teams\.(microsoft|live)\.com$/.test(host)) return 'Teams';
    if (/(^|\.)webex\.com$/.test(host)) return 'Webex';
    return null;
  } catch {
    return null;
  }
}

const SETTINGS_ITEM = { id: 'settings', label: 'Notification settings…' };

/**
 * The card for a call the capture program noticed, or null when none should show: something records, calls
 * are not asked about, the app is muted, or "Not now" was said for it.
 *   ctx: { recording, detectCalls, muted: [ids], dismissed: Map(app -> until), events, now }
 */
function detectedCard(signal, ctx) {
  if (!signal || signal.kind !== 'detected' || ctx.recording || ctx.detectCalls === false) return null;
  // The capture program names the app only for the microphone; for the camera alone, main.js adds the app that was
  // in front then (guess), which is named on the card but never muted by (it may be wrong).
  const app = baseApp(signal.app);
  const guess = app ? null : baseApp(signal.guess);
  const named = app || guess;
  if (dictationApp(named)) return null;
  const key = named || 'unknown';
  if (named && (ctx.muted || []).some((id) => baseApp(id) === named)) return null;
  const until = ctx.dismissed && ctx.dismissed.get(key);
  if (until && until > ctx.now) return null;
  const info = named ? appInfo(named) : null;
  // One line saying what happened, as a macOS notification would.
  const device = app ? (signal.microphone ? 'microphone' : 'camera') : signal.camera ? 'camera' : 'microphone';
  const what = info ? `${info.name} is using your ${device}` : signal.camera ? 'Your camera is on' : 'Your microphone is in use';
  const event = matchEvent(ctx.events, ctx.now);
  const menu = [{ id: 'not-now', label: 'Not now' }, ...(app ? [{ id: 'mute', label: `Don't ask for ${info.name}` }] : []), SETTINGS_ITEM];
  const base = { id: `detected:${key}`, kind: 'detected', app: named, ttlMs: CARD_MS, at: ctx.now, close: 'not-now', action: { id: 'record', label: 'Record', logo: 'callmd' }, menu };
  if (event) {
    return { ...base, line: 'solid', title: event.title, sub: `${info ? info.name : 'Started'} · ${range(Date.parse(event.start))}`, eventId: event.id, recordTitle: event.title };
  }
  return { ...base, line: 'dashed', title: detectedTitle(named), sub: what, recordTitle: !info || info.browser || !BY_ID.has(String(named).toLowerCase()) ? 'Meeting' : `${info.name} call` };
}

/**
 * The card for a calendar meeting at its reminder time. busy: another
 * recording runs, so the card offers to stop it and record this one.
 */
/**
 * The card for a calendar meeting at its reminder time. people: whether its window is hidden from screen shares; only
 * then are the invitees named (main decides, so the names never reach a window others can see).
 */
function calendarCard(event, now, { busy = false, people = false, self = [] } = {}) {
  const start = Date.parse(event.start);
  const end = Date.parse(event.end);
  const link = typeof event.link === 'string' ? event.link : null;
  const via = link ? linkApp(link) : null;
  const action = busy
    ? { id: 'switch', label: 'Stop and record', logo: 'callmd' }
    : link
      ? { id: 'join', label: 'Join and record', note: '& record', logo: via ? via.toLowerCase() : 'callmd' }
      : { id: 'record', label: 'Record', logo: 'callmd' };
  return {
    id: `calendar:${event.id}`,
    kind: 'calendar',
    line: 'solid',
    title: event.title,
    sub: [range(start, end), via].filter(Boolean).join(' · '),
    when: '', // the card shows only near the start, so its time range says when; no countdown
    close: 'skip',
    action,
    menu: [{ id: 'skip', label: start > now ? 'Not this one' : 'Skip' }, SETTINGS_ITEM],
    eventId: event.id,
    ...(people ? { attendees: inviteeNames(event.attendees, self) } : {}),
    ttlMs: null, // stays until the reminder's own time is up (main.js)
  };
}

/** While recording, the call app let go of the mic and camera: offer to stop. */
function endedCard(signal, { recording, title, startedAt, app, now }) {
  if (!signal || signal.kind !== 'ended' || !recording) return null;
  const name = app ? appInfo(app).name : null;
  const mins = Number.isFinite(startedAt) ? Math.max(1, Math.round((now - startedAt) / 60_000)) : null;
  return {
    id: 'ended',
    kind: 'ended',
    line: 'dashed',
    title: name && name !== 'An app' ? `The ${name} call ended` : 'The call ended',
    sub: [title || 'This recording', mins ? `${mins} min` : null].filter(Boolean).join(' · '),
    action: { id: 'stop', label: 'Stop', logo: 'stop' },
    menu: [{ id: 'keep', label: 'Keep going' }, SETTINGS_ITEM],
    ttlMs: 60_000,
    at: now,
    close: 'keep',
    app,
  };
}

/**
 * True for a call app or browser in APPS, by the id the capture program gives (a macOS helper such as "<id>.helper"
 * counts as its app). The capture program takes any app on the microphone for a meeting; only these are asked about
 * at once (holdMs).
 */
function knownCallApp(appId) {
  const base = baseApp(appId);
  return Boolean(base) && BY_ID.has(base);
}

// Other unknown apps must hold the microphone this long before the card appears.
const HOLD_MS = 30_000;

/** How long a detected call waits before its card: none for a known call app or the camera, else HOLD_MS. */
function holdMs(signal) {
  if (!signal || signal.kind !== 'detected' || signal.camera || dictationApp(signal.app) || knownCallApp(signal.app)) return 0;
  return HOLD_MS;
}

/**
 * A detected card for an app that is not a known call app: unanswered or Not now, it stays quiet for DISMISS_MS.
 * Never a card that names no app (the camera alone; always so on Windows): it would silence every such call.
 */
function quietsApp(card) {
  return Boolean(card && card.kind === 'detected' && card.app && !knownCallApp(card.app));
}

/**
 * What a meeting signal leads to, for main.js onMeeting to carry out: the decision only, nothing is done here.
 *   ctx: { settings, cards (those showing), dismissed: Map(app -> until), dnd, status (the recorder's), info (from
 *   recorder.js onMeetingSignal: { busy, recording, title, startedAt, app }), events, now }
 *   -> { act: 'none' | 'record' | 'card' | 'stop' | 'countdown', card?, ms? (the countdown's length), drop?: 'ended' | 'detected',
 *        forget?: [keys of dismissed] }
 */
function meetingStep(signal, ctx) {
  const settings = ctx.settings || {};
  const info = ctx.info || {};
  const now = ctx.now;
  if (!signal) return { act: 'none' };
  if (signal.kind === 'detected') {
    // Paused: no card, no recording; but the call being back still ends a countdown about its end (a headset switch).
    if (ctx.dnd) return { act: 'none', drop: 'ended' };
    const card = detectedCard(signal, {
      recording: Boolean(info.busy),
      detectCalls: settings.detect_calls !== false,
      muted: settings.muted_apps || [],
      dismissed: ctx.dismissed,
      events: ctx.events,
      now,
    });
    const step = { drop: 'ended' }; // the call is back
    // Record automatically (Settings, When a call starts): what Record on the card would do, without the card.
    // Decided first: a calendar reminder showing for the same meeting does not stand in its way.
    if (card && settings.call_action === 'record' && ctx.status === 'idle') return { ...step, act: 'record', card };
    // A calendar reminder already asks about this meeting: one card for it.
    if (card && card.eventId && (ctx.cards || []).some((c) => c.kind === 'calendar' && c.eventId === card.eventId)) return { ...step, act: 'none' };
    return card ? { ...step, act: 'card', card } : { ...step, act: 'none' };
  }
  if (signal.kind === 'ended') {
    const step = { drop: 'detected', forget: [] };
    // "Not now" was for that call; for an app that is not a call app it holds its full time.
    // So does one for a card that named no app ('unknown': the camera alone), which is about that call only.
    for (const [app, until] of ctx.dismissed || []) if (app === 'unknown' || knownCallApp(app) || until <= now) step.forget.push(app);
    // Stop when the call ends (Settings): the recording stops at once instead of the card asking. Only a recording
    // of a call app's call: the signal names no app, so for any other recording (started by hand, then a voice note
    // or dictation came and went) it may not be this recording's call that ended, and the card asks.
    if (info.recording && settings.stop_on_call_end === true && knownCallApp(info.app)) return { ...step, act: 'stop' };
    // A call app's call ended: no card; the bar counts down "Stopping in 9…" with Keep recording beside it (main.js).
    // "Meeting over?" set to Never (quiet_stop_minutes 0): never stopped by itself; the card asks instead.
    if (info.recording && settings.detect_calls !== false && knownCallApp(info.app) && quietStopMsFor(settings.quiet_stop_minutes) > 0) return { ...step, act: 'countdown', ms: ENDING_MS };
    if (info.recording && settings.detect_calls !== false) return { ...step, act: 'card', card: endedCard(signal, { ...info, now }) };
    return { ...step, act: 'none' };
  }
  return { act: 'none' };
}

/**
 * After a call app let go of the microphone (meetingStep's countdown), what to do now: 'countdown' once their side has
 * been quiet END_QUIET_MS (at once if they were never heard), 'ask' if they kept talking for END_WAIT_MS, else 'wait'.
 */
function endReadiness({ now, since, lastThemAt }) {
  const lastThem = Number(lastThemAt) || 0;
  if (now - Math.max(lastThem, since - END_QUIET_MS) >= END_QUIET_MS) return 'countdown';
  if (now - since >= END_WAIT_MS) return 'ask';
  return 'wait';
}

module.exports = { dictationApp, endReadiness, END_QUIET_MS, END_WAIT_MS, meetingStep, baseApp, knownCallApp, holdMs, quietsApp, HOLD_MS, CARD_MS, MATCH_MS, DISMISS_MS, ENDING_MS, APPS, appInfo, detectedTitle, matchEvent, linkApp, detectedCard, calendarCard, endedCard };
