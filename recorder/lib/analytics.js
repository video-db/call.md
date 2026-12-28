'use strict';

/**
 * Product analytics: which parts of Call.md people use and where they get stuck, sent to Amplitude through
 * VideoDB's proxy. Never what was said: every event and property is in the catalogue below, every string is a value
 * from a fixed list, and anything else is dropped before it is queued. Sent from the main process only.
 *
 * Off (every call a no-op) unless resolveConfig finds a key and a server address, outside development and tests, and
 * the person has not turned off Share usage data (Settings, About). Turning it off deletes what is waiting and the
 * install's random ID.
 *
 * Events wait in analytics/queue.json in the data folder (owner-only, at most MAX_QUEUE and MAX_AGE_MS), so nothing
 * is lost offline or at quit, and go in batches to Amplitude's HTTP V2 API format at the proxy.
 */

const crypto = require('crypto');
const fs = require('fs');
const P = require('./paths');
const path = require('path');
const store = require('./store');

const LIBRARY = 'callmd-desktop';
const MAX_QUEUE = 2000; // events kept while they cannot be sent; the oldest go first
const MAX_AGE_MS = 7 * 86_400_000;
const BATCH = 500; // events per request (Amplitude accepts up to 2,000)
const SEND_EVERY_MS = 30_000;
const SEND_AT = 50; // queued events that send at once
const BACKOFF_MAX_MS = 30 * 60_000;
const QUIT_WAIT_MS = 2000;
const REQUEST_TIMEOUT_MS = 15_000; // a request that has not answered by then is aborted and tried again later
const SAVE_AFTER_MS = 1000; // queue writes are gathered for this long

// ------------------------------------------------------------------ the catalogue

const bool = { type: 'bool' };
const count = { type: 'int' };
const version = { type: 'version' };
const oneOf = (...values) => ({ type: 'enum', values });

const TIP_IDS = (() => {
  try {
    return require('./tips').TIPS.map((t) => t.id);
  } catch {
    return [];
  }
})();
const COACH_KINDS = ['unanswered', 'monologue', 'talk_ratio_hard', 'talk_ratio_soft', 'next_steps', 'questions', 'pace', 'ai'];
const ASSISTANTS = ['claude', 'chatgpt', 'codex', 'claude_code'];
const SECTIONS = ['controls', 'setup', 'settings', 'app', 'call_page', 'assistants', 'transcript', 'menu', 'shortcut'];
// The tabs of ui/settings.js (TABS), in its order.
const SETTINGS_PAGES = ['settings_general', 'settings_appearance', 'settings_recording', 'settings_transcript', 'settings_ai', 'settings_calendar', 'settings_shortcuts', 'settings_account'];
const SETUP_PAGES = ['setup_welcome', 'setup_connect', 'setup_permissions', 'setup_reopen', 'setup_ai', 'setup_ready', 'setup_almost_ready'];
const APP_PAGES = ['calls', 'call', 'connect', 'settings', 'home', 'whats-new'];
const START_SOURCES = ['widget', 'hotkey', 'app', 'menu', 'tray', 'dock', 'call_card', 'call_detected', 'reminder', 'coming_up', 'setup', 'cli', 'codex', 'other'];
const START_ERRORS = ['permission_needed', 'insufficient_credit', 'free_limit', 'disk', 'auth', 'network', 'microphone', 'system_audio', 'session_restart', 'videodb_refused', 'not_installed', 'other'];
// 'recordings' is clicked where the button says Upgrade; Record pressed again opens billing too, without a click.
const UPGRADE_PLACES = ['summary', 'recordings']; // above a summary, or where a free account's recordings are used up
const STOP_REASONS = ['user', 'ended', 'call_ended', 'quit', 'limit', 'idle', 'slept', 'failed', 'other'];
const FAIL_REASONS = ['capture_stopped', 'timeout', 'failed', 'no_audio', 'mix_failed', 'file_failed', 'file_missing', 'delivery_failed', 'interrupted', 'other'];
const SETUP_ACTIONS = ['welcome_sign_in', 'sign_in', 'open_again', 'cancel', 'allow_mic', 'allow_screen', 'open_mic_settings', 'open_screen_settings', 'reopen', 'record', 'ai_connect', 'ai_skip', 'ai_done', 'done', 'close'];
const CONTROL_ACTIONS = [
  'pause', 'resume', 'mute_me', 'unmute_me', 'mute_them', 'unmute_them', 'screen_open', 'screen_window', 'screen_display', 'screen_audio_only',
  'screen_cancel', 'screen_on', 'screen_pause', 'screen_resume', 'keep_recording', 'keep_going', 'extend_limit', 'pin', 'unpin', 'transcript_pop_out', 'transcript_dock', 'transcript_copy',
  'captions_on', 'captions_off', 'hide', 'menu_open', 'recent_calls', 'settings', 'stop', 'copy_notice', 'open_saved',
];
const CALL_PAGE_ACTIONS = ['copy_summary', 'copy_link', 'open_player', 'open_folder', 'tick', 'untick', 'ask', 'retry_summary', 'seek', 'answer_here', 'share_assistant', 'stop_sharing'];
const ASSISTANT_ACTIONS = ['check_connection', 'other_apps', 'get_app', 'skill_add', 'skill_remove', 'copy_address', 'local_mcp_add', 'local_mcp_off'];
// Settings whose value may be sent: switches (on or off) and choices from a fixed list. Prompts send only that they changed.
const SETTING_KEYS = [
  'coaching', 'summary', 'speaker_names', 'detect_calls', 'captions', 'review', 'controls_in_screen_share', 'recording_notice', 'update_on_quit',
  'stop_on_call_end', 'sounds', 'show_tips', 'share_usage', 'language', 'call_action', 'appearance', 'open_calls', 'video_quality', 'screen_default',
  'quiet_stop_minutes', 'max_recording_minutes', 'coach_prompt', 'summary_prompt', 'hotkeys', 'reminders', 'invite_note', 'controls_show', 'login',
  'open_during', 'assistant_default', 'assistant_surface', 'summary_engine', 'dnd',
];
const SETTING_VALUES = ['on', 'off', 'custom', 'default', 'ask', 'record', 'system', 'light', 'dark', 'browser', 'app', 'web', '720p', '1080p', 'display', 'always', 'recording', 'claude', 'chatgpt', 'codex', 'auto', 'changed'];

const EVENTS = Object.freeze({
  callmd_app_installed: { install_kind: oneOf('standalone', 'plugin') },
  callmd_app_opened: { source: oneOf('manual', 'update'), signed_in: bool, setup_done: bool },
  callmd_app_active: {}, // once each UTC day while Call.md runs (trackActive in main.js)
  callmd_app_quit: { via: oneOf('menu', 'system', 'session_end', 'update', 'other'), recording: bool, waited_for_processing: bool },
  callmd_update_ready: { to_version: version },
  callmd_update_installed: { from_version: version },
  callmd_update_failed: { stage: oneOf('check', 'apply') }, // check: at every failed check, so count installs, not events
  callmd_page_viewed: { section: oneOf(...SECTIONS), page_name: oneOf(...SETTINGS_PAGES, ...SETUP_PAGES, ...APP_PAGES) },
  callmd_ui_interaction: {
    section: oneOf(...SECTIONS),
    action: oneOf(...new Set([...CONTROL_ACTIONS, ...CALL_PAGE_ACTIONS, ...ASSISTANT_ACTIONS, ...SETUP_ACTIONS])),
    assistant: oneOf(...ASSISTANTS),
  },
  callmd_flow_started: { flow_name: oneOf('setup', 'sign_in', 'connect_assistant'), from: oneOf('setup', 'settings', 'controls', 'app', 'menu', 'record_button', 'ask', 'tip', 'other'), assistant: oneOf(...ASSISTANTS), again: bool },
  callmd_flow_completed: {
    flow_name: oneOf('setup', 'sign_in', 'connect_assistant'),
    outcome: oneOf('success'),
    ending: oneOf('ready', 'record_with_one_permission', 'closed'),
    auth_method: oneOf('oauth', 'key'),
    how: oneOf('done', 'confirmed', 'first_ask'),
    assistant: oneOf(...ASSISTANTS),
    mic: bool,
    screen: bool,
    seconds: count,
  },
  callmd_flow_failed: { flow_name: oneOf('setup', 'sign_in', 'connect_assistant'), outcome: oneOf('failure'), error_code: oneOf('cancelled', 'expired', 'timeout', 'refused', 'network', 'other') },
  callmd_permission_changed: { kind: oneOf('microphone', 'screen'), state: oneOf('granted', 'denied', 'not_determined', 'restricted', 'unknown'), from_state: oneOf('granted', 'denied', 'not_determined', 'restricted', 'unknown', 'none'), mic_only: bool },
  callmd_user_logged_in: { auth_method: oneOf('oauth', 'key'), first: bool },
  callmd_user_logged_out: {},
  callmd_recording_start_requested: { source: oneOf(...START_SOURCES) },
  callmd_recording_started: { source: oneOf(...START_SOURCES), first: bool, mic: bool, system_audio: bool, screen: oneOf('none', 'display', 'window'), from_calendar: bool },
  callmd_recording_start_failed: { error_code: oneOf(...START_ERRORS) },
  callmd_recording_start_cancelled: { reason: oneOf('user', 'signin', 'quit', 'count_in') },
  callmd_recording_stopped: { reason: oneOf(...STOP_REASONS), auto: bool, seconds: count, saved: bool },
  callmd_recording_ready: { first: bool, delivery: oneOf('file', 'mix', 'export'), minutes_to_ready: count, seconds: count }, // seconds: the recording's length
  callmd_recording_failed: { stage: oneOf('capture', 'save', 'delivery', 'export'), error_code: oneOf(...FAIL_REASONS) },
  // engine: what wrote it, or was asked last (none: nothing was asked). fell_back: only that the person's own Claude or
  // Codex could not write it, so VideoDB was asked. smaller_model: a free account got a summary from the
  // smaller model. Both can be true. requires_pro: the smaller model was refused too, so there is no summary.
  callmd_summary_finished: { status: oneOf('ready', 'skipped', 'failed'), error_code: oneOf('no_speech', 'disabled', 'existing', 'credits', 'signin', 'interrupted', 'requires_pro', 'error'), custom_prompt: bool, engine: oneOf('videodb', 'claude', 'codex'), fell_back: bool, smaller_model: bool },
  callmd_summary_basic_shown: {},
  callmd_upgrade_prompt_shown: { place: oneOf(...UPGRADE_PLACES) },
  callmd_upgrade_clicked: { place: oneOf(...UPGRADE_PLACES) },
  callmd_tip_shown: { tip_id: oneOf(...TIP_IDS), surface: oneOf('idle', 'call', 'after', 'window', 'bar') },
  callmd_tip_used: { tip_id: oneOf(...TIP_IDS) },
  callmd_tip_closed: { tip_id: oneOf(...TIP_IDS) },
  callmd_coach_tip_shown: { kind: oneOf(...COACH_KINDS) },
  callmd_coach_tip_acted: { kind: oneOf(...COACH_KINDS) },
  callmd_ask_opened: { assistant: oneOf(...ASSISTANTS), opens: oneOf('app', 'web', 'clipboard', 'in_app'), topic: oneOf('call', 'calls', 'check'), from: oneOf('controls', 'call_page', 'transcript', 'settings', 'app', 'tip', 'during_call', 'other'), own_question: bool, live: bool },
  callmd_call_opened: { from: oneOf('saved_card', 'recent_calls', 'call_list', 'menu', 'other') },
  callmd_theme_toggled: { theme: oneOf('light', 'dark') },
  callmd_settings_changed: { setting: oneOf(...SETTING_KEYS), value: oneOf(...SETTING_VALUES) },
  callmd_diagnostics_exported: { from: oneOf('menu', 'settings', 'controls', 'other') },
});

/** User properties, set at launch and when they change: the same rules as event properties. */
const USER_PROPERTIES = Object.freeze({
  signed_in: bool,
  setup_done: bool,
  assistant_default: oneOf(...ASSISTANTS),
  coaching: bool,
  summary: bool,
  detect_calls: bool,
  show_tips: bool,
  open_calls: oneOf('browser', 'app'),
  screen_default: oneOf('display', 'off'),
  recordings: oneOf('0', '1', '2-5', '6-20', '21+'),
  install_day: { type: 'day' },
});

/** One value, checked against its rule: the value to send, or undefined to leave it out. */
function cleanValue(rule, value) {
  if (value === undefined || value === null) return undefined;
  switch (rule.type) {
    case 'bool':
      return typeof value === 'boolean' ? value : undefined;
    case 'int':
      return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), 0), 10_000_000) : undefined;
    case 'version':
      return typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,20})?$/.test(value) ? value : undefined;
    case 'day':
      return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
    case 'enum':
      // Anything outside the list becomes 'other' when the list has it, else it is left out: never free text.
      if (typeof value === 'string' && rule.values.includes(value)) return value;
      return rule.values.includes('other') ? 'other' : undefined;
    default:
      return undefined;
  }
}

/** An event's properties, cleaned: only the catalogue's, each by its rule. null for an event not in the catalogue. */
function cleanEvent(name, props = {}) {
  if (typeof name !== 'string' || !Object.hasOwn(EVENTS, name)) return null;
  const rules = EVENTS[name];
  const out = { app_area: 'callmd' };
  for (const [key, rule] of Object.entries(rules)) {
    const v = cleanValue(rule, props && props[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function cleanUserProperties(props = {}) {
  const out = {};
  for (const [key, rule] of Object.entries(USER_PROPERTIES)) {
    const v = cleanValue(rule, props && props[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** The VideoDB user ID (u-…), the only user ID sent; anything else (an email above all) is refused. */
function cleanUserId(id) {
  return typeof id === 'string' && /^u-[A-Za-z0-9-]{3,64}$/.test(id) ? id : null;
}

/** How many recordings, in a band, so the exact count is not sent. */
function recordingsBand(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n === 1) return '1';
  if (n <= 5) return '2-5';
  if (n <= 20) return '6-20';
  return '21+';
}

/**
 * What changed between two copies of settings.json, as callmd_settings_changed properties: switches as on or off,
 * choices from their fixed lists, prompts and shortcuts only as changed, never their text. [{ setting, value }].
 */
function settingChanges(before = {}, after = {}) {
  const b = before || {};
  const a = after || {};
  const out = [];
  const onOff = (v) => (v === false ? 'off' : 'on');
  const switches = ['coaching', 'summary', 'speaker_names', 'detect_calls', 'captions', 'review', 'controls_in_screen_share', 'recording_notice', 'update_on_quit', 'stop_on_call_end', 'sounds', 'show_tips', 'share_usage'];
  for (const key of switches) if ((b[key] !== false) !== (a[key] !== false)) out.push({ setting: key, value: onOff(a[key]) });
  for (const key of ['call_action', 'appearance', 'open_calls', 'video_quality', 'screen_default']) if (a[key] !== undefined && a[key] !== b[key]) out.push({ setting: key, value: String(a[key]) });
  for (const key of ['language', 'quiet_stop_minutes', 'max_recording_minutes', 'invite_note']) if (a[key] !== undefined && a[key] !== b[key]) out.push({ setting: key, value: 'changed' });
  for (const key of ['coach_prompt', 'summary_prompt']) if ((a[key] || '') !== (b[key] || '')) out.push({ setting: key, value: a[key] ? 'custom' : 'default' });
  if (JSON.stringify(a.hotkeys || null) !== JSON.stringify(b.hotkeys || null)) out.push({ setting: 'hotkeys', value: 'changed' });
  const rem = (x) => Boolean(x && x.reminders && x.reminders.enabled);
  if (rem(a) !== rem(b)) out.push({ setting: 'reminders', value: rem(a) ? 'on' : 'off' });
  const dnd = (x) => Number(x && x.dnd_until) > Date.now();
  if (dnd(a) !== dnd(b)) out.push({ setting: 'dnd', value: dnd(a) ? 'on' : 'off' });
  const show = (x) => (x && x.widget && x.widget.show) || 'always';
  if (show(a) !== show(b)) out.push({ setting: 'controls_show', value: show(a) });
  const as = (x) => (x && x.assistants) || {};
  if (Boolean(as(a).open_during) !== Boolean(as(b).open_during)) out.push({ setting: 'open_during', value: as(a).open_during ? 'on' : 'off' });
  if (as(a).default && as(a).default !== as(b).default) out.push({ setting: 'assistant_default', value: as(a).default });
  if (as(a).surface && as(a).surface !== as(b).surface) out.push({ setting: 'assistant_surface', value: as(a).surface });
  return out;
}

// ------------------------------------------------------------------ configuration

// The regular settings loader recovers from any read error with defaults. Only a missing
// file means first launch here. Unknown consent must neither enable sending nor erase data.
function launchSettings(file) {
  try {
    const saved = JSON.parse(fs.readFileSync(P.userPath(file), 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
    if (Object.hasOwn(saved, 'share_usage') && typeof saved.share_usage !== 'boolean') return null;
    return saved;
  } catch (error) {
    return error.code === 'ENOENT' ? {} : null;
  }
}

function analyticsPost(fetch) {
  return (url, body, { signal }) => fetch(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Accept: '*/*' }, body, signal });
}

const KEY_PATTERN = /^[A-Za-z0-9]{20,64}$/;

/** A server address Call.md may send to: https, or http on this computer in development. */
function validServerUrl(value, { dev = false } = {}) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const u = new URL(value);
    if (u.username || u.password || u.href.includes('#') || u.href.includes('?')) return null;
    if (u.protocol === 'https:') return u.href;
    if (dev && u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.href;
    return null;
  } catch {
    return null;
  }
}

/** A key file for development ({ api_key }): the test project's key. */
function readDevKeyFile(file, read = (f) => fs.readFileSync(f, 'utf8')) {
  try {
    const data = JSON.parse(read(file));
    if (!data || typeof data !== 'object' || Object.keys(data).length !== 1 || typeof data.api_key !== 'string' || !KEY_PATTERN.test(data.api_key)) return null;
    return { apiKey: data.api_key };
  } catch {
    return null;
  }
}

/** Where a release build's key lives on the release Mac (scripts/lib/analytics-key.mjs): never read by a development run. */
const PRODUCTION_KEY_FILE = path.join(P.userHome(), 'Library', 'Application Support', 'call-md-release', 'amplitude.json');

/**
 * Whether analytics runs, and with what. { on, dev, why, apiKey, serverUrl }. Off in tests and with CALL_MD_ANALYTICS=0.
 * A release has its key in callmd.json (added at build time) and the proxy's address in release.json. A development
 * run sends only when both are named for it: CALL_MD_AMPLITUDE_FILE (the test project's key; never the release
 * folder's amplitude.json) and CALL_MD_ANALYTICS_URL. It never falls back to release.json's address or a build's key.
 */
function resolveConfig(options = {}) {
  if (P.isTestRun(options.env)) return { on: false, why: 'test', apiKey: null, serverUrl: null };
  return configForBuild(options);
}

function configForBuild({ installed = false, env = process.env, callmd = null, release = null, readFile, productionKeyFile = PRODUCTION_KEY_FILE } = {}) {
  const off = (why) => ({ on: false, why, apiKey: null, serverUrl: null });
  if (env.CALL_MD_ANALYTICS === '0') return off('turned off by CALL_MD_ANALYTICS');
  const dev = env.CALL_MD_DEV === '1' || !installed;
  const releaseUrl = release && release.analytics && release.analytics.server_url;
  if (dev) {
    const file = env.CALL_MD_AMPLITUDE_FILE;
    if (!file || !env.CALL_MD_ANALYTICS_URL) return off('development');
    if (path.resolve(file) === path.resolve(productionKeyFile)) return off('development never uses the release key');
    // A symlink, hard link or case variant can name the same file.
    try {
      const candidate = fs.statSync(file, { bigint: true });
      const prod = fs.statSync(productionKeyFile, { bigint: true, throwIfNoEntry: false });
      if (!candidate.isFile() || (prod && prod.dev === candidate.dev && prod.ino === candidate.ino)) return off('development requires a separate test key file');
    } catch {
      return off('cannot verify the test key file');
    }
    const test = readDevKeyFile(file, readFile);
    if (!test || test.apiKey === callmd?.analytics_key) return off('a separate test key is required');
    const serverUrl = validServerUrl(env.CALL_MD_ANALYTICS_URL, { dev: true });
    const prodUrl = validServerUrl(releaseUrl);
    // URL normalizes case and escaped hostnames. DNS also ignores a final dot.
    const host = (url) => new URL(url).hostname.replace(/\.+$/, '');
    if (!serverUrl || (prodUrl && host(serverUrl) === host(prodUrl))) return off('a separate test server address is required');
    return { on: true, dev, why: 'development, test project', apiKey: test.apiKey, serverUrl };
  }
  const apiKey = callmd && typeof callmd.analytics_key === 'string' && KEY_PATTERN.test(callmd.analytics_key) ? callmd.analytics_key : null;
  if (!apiKey) return off('no key in this build');
  const serverUrl = validServerUrl(releaseUrl);
  if (!serverUrl) return off('no server address');
  return { on: true, dev, why: 'release', apiKey, serverUrl };
}

// ------------------------------------------------------------------ what is sent, checked again

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OS_NAMES = ['macos', 'windows', 'linux', 'other'];

/**
 * An event as it is sent, rebuilt field by field from one that was queued (in memory or read back from queue.json),
 * with its properties through the catalogue again: null when anything is wrong with it. A queue file changed by hand or
 * by an older version can only send what the catalogue allows.
 */
function sendable(e) {
  if (!e || typeof e !== 'object' || typeof e.device_id !== 'string' || !UUID.test(e.device_id)) return null;
  if (!Number.isFinite(e.time) || !Number.isFinite(e.session_id) || typeof e.insert_id !== 'string' || !UUID.test(e.insert_id)) return null;
  const out = {
    device_id: e.device_id,
    ...(cleanUserId(e.user_id) ? { user_id: e.user_id } : {}),
    session_id: Math.round(e.session_id),
    time: Math.round(e.time),
    insert_id: e.insert_id,
    event_type: e.event_type,
    platform: 'Desktop',
    os_name: OS_NAMES.includes(e.os_name) ? e.os_name : 'other',
    ...(typeof e.os_version === 'string' && /^\d{1,3}(\.\d{1,3})?$/.test(e.os_version) ? { os_version: e.os_version } : {}),
    ...(typeof e.device_model === 'string' && /^[a-z0-9_]{1,16}$/.test(e.device_model) ? { device_model: e.device_model } : {}),
  };
  const v = cleanValue(version, e.app_version);
  if (v) Object.assign(out, { app_version: v, library: `${LIBRARY}/${v}` });
  if (e.event_type === '$identify') {
    const props = cleanUserProperties(e.user_properties && e.user_properties.$set);
    if (!Object.keys(props).length) return null;
    out.user_properties = { $set: props };
    return out;
  }
  const props = cleanEvent(e.event_type, e.event_properties);
  if (!props) return null;
  out.event_properties = props;
  return out;
}

/** A consent generation: a random ID kept in settings.json, made again each time Share usage data is turned off. */
const GENERATION = UUID;

/**
 * The queue within its limits: events of this consent generation (g) that can still be sent, nothing older than
 * MAX_AGE_MS, at most MAX_QUEUE. An event without a generation, or from another one, is dropped: it was queued before
 * an opt-out, whatever the clock says.
 */
function trimQueue(q, nowMs, generation) {
  const oldest = nowMs - MAX_AGE_MS;
  const kept = [];
  for (const e of q) {
    if (!e || !generation || e.g !== generation) continue;
    const out = sendable(e);
    if (out && out.time >= oldest) kept.push({ ...out, g: generation });
  }
  return kept.slice(-MAX_QUEUE);
}

/** An event as it goes on the wire: its consent generation stays on this computer. */
const wire = ({ g, ...e }) => e;

const UNCONFIRMED = -1; // a 2xx without Amplitude's reply: not taken as delivered

/**
 * Whether a reply body is Amplitude's acceptance of a batch of `count` events: a JSON object with code 200 (or no code)
 * and, when it says how many it took (events_ingested), exactly that many; with at least one of the two, and nothing
 * that contradicts it (an error). { "code": 400, "events_ingested": 0 } is a refusal.
 */
function amplitudeAccepted(text, count) {
  let body;
  try {
    body = JSON.parse(String(text || ''));
  } catch {
    return false;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const hasCode = Object.hasOwn(body, 'code');
  const hasCount = Object.hasOwn(body, 'events_ingested');
  if (!hasCode && !hasCount) return false;
  if (hasCode && body.code !== 200) return false;
  if (hasCount && !(Number.isInteger(count) && body.events_ingested === count)) return false;
  if (Object.hasOwn(body, 'error') || Object.hasOwn(body, 'missing_field')) return false;
  return true;
}

/** JSON written beside the file, then renamed over it, owner-only, off the main path (fs.promises). */
async function writeJsonAsync(file, value) {
  P.userPath(file);
  await fs.promises.mkdir(P.userPath(path.dirname(file)), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(P.userPath(tmp), JSON.stringify(value), { mode: 0o600 });
    // Windows refuses a rename for a moment while another process has the file open: tried again before giving up.
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.promises.rename(P.userPath(tmp), P.userPath(file));
        break;
      } catch (error) {
        if (attempt >= 5 || !store.TRANSIENT.has(error && error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  } catch (error) {
    try {
      await fs.promises.rm(P.userPath(tmp), { force: true });
    } catch {
      // Keep the original write error if cleanup is unsafe or fails.
    }
    throw error;
  }
}

// ------------------------------------------------------------------ the sender

/**
 * createAnalytics({ config, dataDir, consent, version, platform, osVersion, arch, log, post, now, timers, requestTimeoutMs })
 *   config: resolveConfig's answer. consent(): Share usage data, read each time. post(url, body, { signal }): { status }
 *   (Electron's net.fetch in the app; a fake in tests). Every method is guarded: analytics never throws into its caller,
 *   and its files are written asynchronously, never on the path of a recording.
 */
function createAnalytics({
  config = { on: false },
  dataDir,
  consent = () => true,
  version: appVersion = '0.0.0',
  platform = process.platform,
  osVersion = null,
  arch = process.arch,
  log = () => {},
  post = null,
  now = () => Date.now(),
  timers = { setTimeout, clearTimeout },
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  generation = () => null,
} = {}) {
  const dir = dataDir ? path.join(dataDir, 'analytics') : null;
  const stateFile = dir && path.join(dir, 'state.json');
  const queueFile = dir && path.join(dir, 'queue.json');
  const sessionId = now(); // one launch is one Amplitude session
  const configured = Boolean(config && config.on && dir && post);
  // A profile can be reused across projects or modes. A consent UUID alone cannot prove
  // where an offline event belongs. Bind it to a snapshot of the destination, without saving the key.
  const { dev, apiKey, serverUrl } = config || {};
  const destination = configured
    ? crypto.createHash('sha256').update(JSON.stringify([dev, apiKey, serverUrl])).digest('hex')
    : null;
  const gen = () => {
    const g = generation();
    return destination && typeof g === 'string' && GENERATION.test(g) ? `${g}:${destination}` : null;
  };
  const on = () => configured && consent() !== false && Boolean(gen());

  let state = null;
  let queue = null;
  let userId = null;
  let sendTimer = null;
  let saveTimer = null;
  let stateTimer = null;
  let sending = null;
  let backoffMs = 0;
  let blockedUntil = 0;
  let epoch = 0; // turned off: every save and send begun before it is abandoned
  let writes = Promise.resolve(); // one write at a time, in order
  const inFlight = new Set(); // AbortControllers of requests under way

  const say = (level, message, fields) => {
    try {
      log(level, message, fields);
    } catch {
      // a log line never matters more than the caller
    }
  };
  const write = (file, value, when) => {
    writes = writes
      .then(() => (when === epoch && on() ? writeJsonAsync(file, value()) : null))
      .catch((error) => say('warn', 'analytics: could not save', { error: String((error && error.code) || error) }));
    return writes;
  };

  const loadState = () => {
    const g = gen();
    if (!state) {
      const saved = stateFile ? store.readJsonHeld(stateFile) : null; // read again while held: a new ID would count one install twice
      state = saved && saved !== store.READ_BUSY ? saved : {};
    }
    // From another consent generation, or none: a folder an opt-out could not delete keeps no install ID past it.
    if (!state || typeof state !== 'object' || state.g !== g) state = {};
    if (!state.device_id) {
      state = { g, device_id: crypto.randomUUID(), created_at: new Date(now()).toISOString(), fresh: true };
    }
    return state;
  };
  const stateValue = () => {
    const { fresh, ...keep } = state || {};
    return keep;
  };
  const saveStateSoon = () => {
    if (stateTimer || !stateFile) return;
    const when = epoch;
    stateTimer = timers.setTimeout(() => {
      stateTimer = null;
      write(stateFile, stateValue, when);
    }, SAVE_AFTER_MS);
    if (stateTimer && typeof stateTimer.unref === 'function') stateTimer.unref();
  };
  const loadQueue = () => {
    if (!queue) {
      const saved = (queueFile && store.readJson(queueFile, null)) || [];
      queue = trimQueue(Array.isArray(saved) ? saved : [], now(), gen());
    }
    return queue;
  };
  const saveQueueNow = () => {
    timers.clearTimeout(saveTimer);
    saveTimer = null;
    return queueFile && queue ? write(queueFile, () => queue, epoch) : writes;
  };
  const saveQueueSoon = () => {
    if (saveTimer) return;
    saveTimer = timers.setTimeout(() => saveQueueNow(), SAVE_AFTER_MS);
    if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref();
  };
  const scheduleSend = (ms = SEND_EVERY_MS) => {
    if (sendTimer && ms > 0) return;
    timers.clearTimeout(sendTimer);
    sendTimer = timers.setTimeout(() => {
      sendTimer = null;
      flush().catch(() => {});
    }, Math.max(ms, blockedUntil - now()));
    if (sendTimer && typeof sendTimer.unref === 'function') sendTimer.unref();
  };
  /** One event onto the queue, which keeps its limits on every add. */
  const enqueue = (event) => {
    const q = loadQueue();
    q.push(event);
    const oldest = now() - MAX_AGE_MS;
    while (q.length && (q.length > MAX_QUEUE || q[0].time < oldest)) q.shift();
    saveQueueSoon();
    scheduleSend(q.length >= SEND_AT ? 0 : SEND_EVERY_MS);
  };

  const common = () => {
    const s = loadState();
    return {
      g: s.g,
      device_id: s.device_id,
      ...(userId ? { user_id: userId } : {}),
      session_id: sessionId,
      app_version: appVersion,
      platform: 'Desktop',
      os_name: { darwin: 'macos', win32: 'windows', linux: 'linux' }[platform] || 'other',
      ...(osVersion ? { os_version: osVersion } : {}),
      device_model: arch,
      library: `${LIBRARY}/${appVersion}`,
    };
  };

  /** Queues one event from the catalogue. Returns whether it was queued. */
  function track(name, props = {}) {
    if (!on()) return false;
    const eventProps = cleanEvent(name, props);
    if (!eventProps) {
      say('warn', 'analytics: an event not in the catalogue was dropped', { event: String(name).slice(0, 60) });
      return false;
    }
    enqueue({ ...common(), event_type: name, time: now(), insert_id: crypto.randomUUID(), event_properties: eventProps });
    return true;
  }

  /** The user properties, as an $identify event, on the same queue and within its limits. */
  function setUserProperties(props = {}) {
    if (!on()) return false;
    const clean = cleanUserProperties(props);
    if (!Object.keys(clean).length) return false;
    enqueue({ ...common(), event_type: '$identify', time: now(), insert_id: crypto.randomUUID(), user_properties: { $set: clean } });
    return true;
  }

  /** Signed in (the VideoDB user ID) or out (null). Events from now on carry it; the device ID stays. */
  function identify(id) {
    userId = cleanUserId(id);
    return userId;
  }

  /**
   * Share usage data turned off: requests under way are aborted, nothing more is sent or saved, and what waits and the
   * install's ID are deleted (again once any write already under way has finished). On: a new ID at the next event.
   */
  function setConsent(allowed) {
    if (allowed) return;
    epoch += 1;
    for (const c of inFlight) c.abort();
    inFlight.clear();
    for (const t of [sendTimer, saveTimer, stateTimer]) timers.clearTimeout(t);
    sendTimer = null;
    saveTimer = null;
    stateTimer = null;
    queue = [];
    // A locked file can survive removal. Never read the old state again in this process.
    state = {};
    blockedUntil = backoffMs = 0;
    if (!dir) return;
    try {
      fs.rmSync(P.userPath(dir), { recursive: true, force: true });
    } catch (error) {
      say('warn', 'analytics: could not delete its folder', { error: String((error && error.code) || error) });
    }
    writes = writes.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.rm(P.userPath(dir), { recursive: true, force: true });
          return;
        } catch (error) {
          if (attempt >= 3 || !['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE'].includes(error.code)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        }
      }
    }).catch((error) => say('warn', 'analytics: could not finish deletion', { error: error.code }));
  }

  /** One request, aborted at requestTimeoutMs or when Share usage data is turned off. 0 for a network failure. */
  async function send(events) {
    const controller = new AbortController();
    inFlight.add(controller);
    const timer = timers.setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const r = await post(serverUrl, JSON.stringify({ api_key: apiKey, events: events.map(wire), options: { min_id_length: 1 } }), { signal: controller.signal });
      const status = controller.signal.aborted ? 0 : Number(r && r.status) || 0;
      if (status < 200 || status >= 300) return status;
      // A 2xx counts only with Amplitude's own reply ({ "code": 200, "events_ingested": n }), passed on by the proxy.
      // Anything else (a page from something in between, an empty reply) is not taken as delivered: the events wait.
      const text = typeof (r && r.text) === 'function' ? await r.text() : '';
      if (controller.signal.aborted) return 0;
      return amplitudeAccepted(text, events.length) ? status : UNCONFIRMED;
    } catch (error) {
      say('info', 'analytics: not sent, events wait', { error: String((error && (error.code || error.name)) || 'network') });
      return 0;
    } finally {
      timers.clearTimeout(timer);
      inFlight.delete(controller);
    }
  }

  /**
   * Sends events from the front of the queue: { done, later }. done: how many, from the front, are finished with (sent,
   * or a single event Amplitude refuses). A batch refused as malformed or too large (400, 413) is split in halves and
   * each tried, so one bad event costs only itself. later: stop and try again after a pause.
   */
  async function sendSplit(events, when, budget) {
    if (when !== epoch || !on()) return { done: 0, later: true };
    // One bad event in 500 needs at most 19 requests. A misconfigured proxy could otherwise trigger 999.
    if (budget.remaining <= 0) return retryLater(0);
    budget.remaining--;
    const status = await send(events);
    if (when !== epoch) return { done: 0, later: true };
    if (status >= 200 && status < 300) return { done: events.length, later: false };
    if (status === UNCONFIRMED) say('warn', 'analytics: the server answered without Amplitude\'s reply; events wait');
    if (status === 400 || status === 413) {
      if (events.length === 1) {
        say('warn', 'analytics: an event was refused and dropped', { status, event: events[0].event_type });
        return { done: 1, later: false };
      }
      const half = Math.ceil(events.length / 2);
      const first = await sendSplit(events.slice(0, half), when, budget);
      if (first.later) return first;
      const second = await sendSplit(events.slice(half), when, budget);
      return { done: first.done + second.done, later: second.later };
    }
    return retryLater(status);
  }

  function retryLater(status) {
    backoffMs = Math.min(backoffMs ? backoffMs * 2 : SEND_EVERY_MS, BACKOFF_MAX_MS);
    blockedUntil = now() + backoffMs;
    if (status) say('info', 'analytics: sending later', { status, in_s: Math.round(backoffMs / 1000) });
    return { done: 0, later: true };
  }

  /** Sends what waits, in batches, each event checked against the catalogue again on the way out. */
  function flush() {
    if (sending) return sending;
    if (!on()) return Promise.resolve(false);
    const when = epoch;
    sending = (async () => {
      queue = trimQueue(loadQueue(), now(), gen());
      let sentAny = false;
      const budget = { remaining: 20 };
      while (when === epoch && on() && queue.length && now() >= blockedUntil) {
        const batch = queue.slice(0, BATCH);
        const r = await sendSplit(batch, when, budget);
        if (when !== epoch) return false;
        if (r.done) {
          queue.splice(0, r.done);
          sentAny = true;
          if (!r.later) backoffMs = 0;
        }
        if (r.later) break;
      }
      if (when !== epoch || !on()) return sentAny;
      await saveQueueNow();
      if (queue.length) scheduleSend(backoffMs || SEND_EVERY_MS);
      return sentAny;
    })()
      .catch((error) => {
        say('warn', 'analytics: sending failed', { error: String((error && error.code) || error) });
        return false;
      })
      .finally(() => {
        sending = null;
      });
    return sending;
  }

  /** At quit: one last send, waiting at most QUIT_WAIT_MS; what is left is saved for the next launch. */
  async function shutdown() {
    timers.clearTimeout(sendTimer);
    sendTimer = null;
    if (!on()) return writes;
    let timer = null;
    await Promise.race([flush().catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, QUIT_WAIT_MS)))]);
    clearTimeout(timer);
    timers.clearTimeout(stateTimer);
    stateTimer = null;
    if (state) write(stateFile, stateValue, epoch);
    if (queue) await saveQueueNow();
    await writes;
  }

  /**
   * What analytics remembers between launches (state.json): the install's random ID, the last version and permission
   * states it saw, and firsts. Reading it makes the ID on the first launch. patch: fields to keep, saved a moment later.
   */
  function remember(patch = null) {
    if (!on()) return {};
    const s = loadState();
    if (patch) {
      Object.assign(s, patch);
      saveStateSoon();
    }
    return s;
  }

  /** Whether this is the first look on a UTC day: true once a day, kept between launches. */
  function newDay() {
    if (!on()) return false;
    const day = new Date(now()).toISOString().slice(0, 10);
    if (loadState().active_day === day) return false;
    remember({ active_day: day });
    return true;
  }

  /** After shutdown(): an event queued since then (an update that could not start) is written before Call.md exits. */
  function saveWaiting() {
    return saveTimer && on() ? saveQueueNow() : writes;
  }

  /** Every method guarded: a failure inside analytics is logged and answered with `fallback`, never thrown. */
  const guard = (name, fn, fallback) => (...args) => {
    try {
      const r = fn(...args);
      return r && typeof r.then === 'function' ? r.catch((error) => (say('warn', `analytics: ${name} failed`, { error: String(error) }), fallback)) : r;
    } catch (error) {
      say('warn', `analytics: ${name} failed`, { error: String(error) });
      return fallback;
    }
  };

  return {
    enabled: guard('enabled', on, false),
    track: guard('track', track, false),
    identify: guard('identify', identify, null),
    setUserProperties: guard('setUserProperties', setUserProperties, false),
    setConsent: guard('setConsent', setConsent, undefined),
    flush: guard('flush', flush, false),
    shutdown: guard('shutdown', shutdown, undefined),
    remember: guard('remember', remember, {}),
    newDay: guard('newDay', newDay, false),
    saveWaiting: guard('saveWaiting', saveWaiting, undefined),
    pending: guard('pending', () => (queue ? queue.length : on() ? loadQueue().length : 0), 0),
    settled: () => writes.then(() => {}),
    why: () => (config && config.why) || 'off',
  };
}

/**
 * Share usage data as main.js holds it between saves: whether to share, and this consent's generation. Off takes effect
 * in memory before the save, with a new generation; the opt-out goes with every later save until one is written; on
 * takes effect only once saved. A save that finds sharing off on disk while it is on here (a damaged settings.json
 * started again with it off) turns it off here too.
 *   initial: { share, generation } at launch; analytics: its setConsent(false) is called on every opt-out.
 */
function createConsent({ share = false, generation = null, analytics = null, uuid = () => crypto.randomUUID() } = {}) {
  let sharing = Boolean(share);
  let gen = generation;
  let pending = null; // an opt-out not saved yet: { share_usage: false, analytics_generation }
  const off = () => {
    sharing = false;
    gen = uuid();
    pending = { share_usage: false, analytics_generation: gen };
    if (analytics) analytics.setConsent(false);
  };
  return {
    sharing: () => sharing,
    generation: () => gen,
    pending: () => pending,
    /** The patch to save, with what consent needs written with it. */
    beforeSave(patch) {
      let out = patch || {};
      if (out.share_usage === false) off();
      else if (out.share_usage === true) {
        pending = null;
        out = { ...out, analytics_generation: gen || uuid() };
      }
      return pending ? { ...out, ...pending } : out;
    },
    /** After the save: { ok, settings }. Answers a patch to save again (the opt-out a recovery made), or null. */
    afterSave(result, patch) {
      if (!result || !result.ok) return null;
      pending = null;
      const saved = result.settings || {};
      if (patch && patch.share_usage === true) {
        gen = saved.analytics_generation || gen;
        sharing = saved.share_usage !== false;
      }
      if (saved.share_usage === false && sharing) {
        off();
        return { ...pending };
      }
      return null;
    },
  };
}

module.exports = {
  ASSISTANTS,
  EVENTS,
  SETTINGS_PAGES,
  KEY_PATTERN,
  MAX_QUEUE,
  USER_PROPERTIES,
  cleanEvent,
  cleanUserId,
  cleanUserProperties,
  createAnalytics,
  createConsent,
  amplitudeAccepted,
  analyticsPost,
  launchSettings,
  readDevKeyFile,
  recordingsBand,
  resolveConfig,
  configForBuild,
  sendable,
  settingChanges,
  validServerUrl,
};
