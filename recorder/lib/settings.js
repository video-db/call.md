'use strict';

/** settings.json with defaults. */

const fs = require('fs');
const { userPath } = require('./paths');
const path = require('path');
const { readJson, readJsonStrict, writeJson, sleepSync, TRANSIENT } = require('./store');
const { defaultHotkeys } = require('./keys');
const { DEFAULT_RECORDING_LIMIT_MIN, RECORDING_LIMITS_MIN, DEFAULT_QUIET_STOP_MIN, QUIET_STOP_CHOICES_MIN } = require('./schedule');
const { DEFAULT_INVITE_NOTE, INVITE_NOTE_CHOICES } = require('./consent');
const { cleanSeen, markTip } = require('./tips');
const { cleanEducation } = require('./education');
const { LANGUAGES } = require('./languages');
const { migrateAssistants } = require('./assistants');
const { cleanAsked } = require('./connect-card');

/**
 * Whether the floating controls (and the live transcript and coach tips on
 * them) show up in screen shares and screenshots. Off by default, so the other
 * side of a call never sees them; Settings has a switch. One constant, so the
 * default can be flipped in one place.
 */
const CONTROLS_IN_SCREEN_SHARE = false;

/** Shortcut defaults and why they were chosen: see keys.js. */
const DEFAULT_SETTINGS = Object.freeze({
  hotkeys: defaultHotkeys(process.platform),
  language: 'auto',
  reminders: { enabled: true, lead_minutes: 2 },
  coaching: true,
  speaker_names: true, // label the other side's speakers and match their names during the call
  detect_calls: true, // notice another app's call (capture 0.3.5); false is call_action 'off'
  call_action: 'ask', // a call another app starts: 'ask' (the call card), 'record' (records at once) or 'off'
  stop_on_call_end: false, // a recording of a detected call stops when the call app lets go
  sounds: true, // a short sound when a recording starts and stops (on by default since 2.0.5)
  sounds_chosen: false, // set once the person turns sounds on or off in Settings; until then the default applies
  hotkeys_chosen: false, // set once the person changes a shortcut in Settings; until then the defaults apply
  dnd_until: 0, // until when call cards and reminders are paused (ms since 1970); 0 is not paused
  appearance: 'system', // every window (the floating controls, Settings, the call card): 'system', 'light' or 'dark'
  muted_apps: [], // apps whose calls are never asked about (their ids, as the capture program names them)
  summary: true, // a summary after each call, independently of coaching and opening its page
  summary_language: 'auto', // independent of transcription
  summary_prompt: '', // optional focus for the summary
  summary_engine: 'videodb', // who writes it (lib/summary-engines.js); VideoDB is the only one in 2.0.8
  coach_prompt: '', // empty: the default prompt in coach-ai.js
  review: true, // the review page after each meeting
  answer_here: false, // "Answers in Call.md": a call's question answered here by the person's own agent (lib/answer-here.js)
  answer_here_agent: null, // which agent chats with the meeting (Inside Call.md › Chat): 'codex' or 'claude' (null: as local_agent)
  local_agent: null, // which agent on this computer answers and keeps the meetings: 'claude' or 'codex' (null: the first ready)
  answer_here_consent: null, // { codex, claude, claude_settings }: when the person agreed to what each agent's answers send (lib/answer-here.js agreed)
  meetings_consent: null, // { claude }: when the person agreed to what Claude Code's meetings runs read and send
  open_calls: 'browser', // where a call opens after Stop, from Recent Calls and notifications: 'browser' or 'app' (main.js openCall)
  meetings_job: { on: false, assistant: 'codex' }, // setup also saves configured and the confirmed account
  meetings_job_status: null, // { at, ok, calendar, count, reason, via, lastSuccess? }, without meeting content
  captions: true,
  controls_in_screen_share: CONTROLS_IN_SCREEN_SHARE,
  // The screen icon on the controls records a window, one recording at a time, so there is no setting for it.
  window_last_app: null, // the app whose window was recorded last, to preselect it; never a window title
  display_last: null, // the display chosen last ({ id, name, index }), recorded until another is chosen; null is the main display
  window_support: null, // { supported: false, key } when this runtime's recorder cannot record a window (an older binary)
  recording_notice: true, // "Let people know you're recording" with Copy, when a recording starts (consent.js)
  invite_note: DEFAULT_INVITE_NOTE, // a calendar meeting: Claude may offer a line for the invite, 'ask' each time or 'never'
  quiet_stop_minutes: DEFAULT_QUIET_STOP_MIN, // 0: ask only. A timer requires both capture silence and a call end.
  max_recording_minutes: DEFAULT_RECORDING_LIMIT_MIN, // a recording stops at this length (schedule.js), unless Keep going
  widget: { visible: true, anchor: null, show: 'always' }, // show: 'always', or 'recording' (the bar only while a recording runs)
  transcript: { height: null, popped: false, frame: null },
  show_tips: true, // Settings › General, Show tips: now and then a short tip (lib/tips.js); off, none anywhere
  minimise_bar: true, // on unless turned off in Settings › General
  minimise_bar_chosen: false,
  expand_nudges: 0, // times "Keep the bar full?" was said after Expand (main.js), at most twice
  // One-time notes already given ({ hidden_told }), and the tips' counts: seen { [id]: { shown, done, closed, last } },
  // idle_at when the last tip on the idle controls showed (lib/tips.js).
  tips: { seen: {}, idle_at: 0 },
  // First use and What's new (lib/education.js): the checklist's progress and each version's highlights. null until
  // 2.3.0 first runs, which is how an install set up before then is told apart from a new one.
  education: null,
  upgrade_prompt: { hidden_until: 0, plan: null, counted: { basic: [], prompt: [] } }, // the strip above a free account's summary (lib/upgrade.js)
  auth: {},
  collection_id: null,
  signin_prompted: false,
  // Setup (its cards on the floating controls, main.js): done once its last step was closed; screen_asked once macOS was asked for the screen.
  setup: { done: false, screen_asked: false },
  screen_default: 'display', // a recording records the main display unless a window or audio only is chosen ('display' or 'off')
  video_quality: '720p', // the screen's video: '720p' (the recorder's default) or '1080p', for slides and code that stay readable
  share_usage: true, // Settings › About, Share usage data: product analytics (lib/analytics.js); off, nothing is sent
  analytics_generation: null, // a random ID made again each time Share usage data is turned off: analytics keeps nothing across it
  update_on_quit: true, // a downloaded, checked update goes in when Call.md quits (lib/updates.js); Settings, About
  welcomed: false, // the Welcome card before setup was shown (once, on the first start)
  agent_skills: {}, // the hash of the Call.md skill written into each coding agent (lib/agent-skills.js), or null
  // Ask's routes: { default, claude: 'setup', chatgpt: …, claude_opens: 'app' | 'web', chatgpt_opens: …, asked: { count, last },
  // get_claude } (lib/assistants.js, lib/connect-card.js); open_during: a few minutes
  // into each call the chosen assistant opens on it (lib/during-call.js), off by default.
  assistants: { open_during: false },
  move_declined: null, // Mac: the app's path when Not Now was chosen for Move to Applications, so that copy is not asked again
  last_version: null, // the version that ran last: after an update, a Screen Recording entry that stopped working is cleared (lib/after-update.js)
  screen_reset_team: null, // Mac: the Developer ID team whose stale Screen Recording entry was cleared once, even with no last_version (lib/after-update.js)
  old_app_checked: false, // Call.md 1.x looked for once, and its permission entries cleared if it was there (lib/after-update.js)
  // Desktop assistants on this computer that may read the call you ask about (lib/local-mcp.js): Claude Desktop through
  // Call.md's extension, Codex and the ChatGPT app through Codex's MCP list. Each on only by Add on the Connect page.
  local_mcp: { claude: false, codex: false },
  local_mcp_reached: { claude: null, codex: null }, // when each first reached Call.md (its logo stops being faded)
  local_mcp_used: { claude: null, codex: null }, // when each last did (Connect's "Added · last used …"), saved at most once a minute
});

/**
 * A change from Settings, cleaned: only known fields, in range.
 * opts: { languages: [{code}], maxPrompt, defaultPrompt }
 */
function sanitizePatch(patch = {}, { languages = [], maxPrompt = 2000, defaultPrompt = '' } = {}) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  const accel = (v) => (typeof v === 'string' ? v.trim().slice(0, 60) : '');
  if (patch.hotkeys && typeof patch.hotkeys === 'object') out.hotkeys = { record: accel(patch.hotkeys.record), stop: accel(patch.hotkeys.stop) };
  if (out.hotkeys && 'minimise' in patch.hotkeys) out.hotkeys.minimise = accel(patch.hotkeys.minimise);
  if (typeof patch.language === 'string' && languages.some((l) => l.code === patch.language)) out.language = patch.language;
  if (patch.reminders && typeof patch.reminders === 'object') {
    const minutes = [1, 2, 5].includes(Number(patch.reminders.lead_minutes)) ? Number(patch.reminders.lead_minutes) : 2;
    out.reminders = { enabled: Boolean(patch.reminders.enabled), lead_minutes: minutes };
  }
  for (const field of ['coaching', 'summary', 'speaker_names', 'detect_calls', 'captions', 'review', 'controls_in_screen_share', 'recording_notice', 'update_on_quit', 'stop_on_call_end', 'sounds', 'show_tips', 'share_usage', 'minimise_bar']) {
    if (typeof patch[field] === 'boolean') out[field] = patch[field];
  }
  if (typeof patch.minimise_bar === 'boolean') out.minimise_bar_chosen = true;
  if (typeof patch.sounds === 'boolean') out.sounds_chosen = true; // the person's own choice from now on
  if (out.hotkeys) out.hotkeys_chosen = true; // shortcuts set in Settings are the person's own from now on
  if (Array.isArray(patch.muted_apps)) out.muted_apps = [...new Set(patch.muted_apps.filter((a) => typeof a === 'string' && /^[\w.\- ]{1,120}$/.test(a)))].slice(0, 40);
  if (INVITE_NOTE_CHOICES.includes(patch.invite_note)) out.invite_note = patch.invite_note;
  if (['ask', 'record', 'off'].includes(patch.call_action)) {
    out.call_action = patch.call_action;
    out.detect_calls = patch.call_action !== 'off'; // the call watch runs only while calls are noticed
  }
  if (['system', 'light', 'dark'].includes(patch.appearance)) out.appearance = patch.appearance;
  if (['browser', 'app'].includes(patch.open_calls)) out.open_calls = patch.open_calls;
  if (Number.isFinite(patch.dnd_until) && patch.dnd_until >= 0) out.dnd_until = Math.min(Math.round(patch.dnd_until), Date.now() + 7 * 86_400_000);
  if (['720p', '1080p'].includes(patch.video_quality)) out.video_quality = patch.video_quality;
  if (['display', 'off'].includes(patch.screen_default)) out.screen_default = patch.screen_default;
  if (patch.quiet_stop_minutes !== undefined && QUIET_STOP_CHOICES_MIN.includes(Number(patch.quiet_stop_minutes))) {
    out.quiet_stop_minutes = Number(patch.quiet_stop_minutes);
  }
  if (patch.max_recording_minutes !== undefined && RECORDING_LIMITS_MIN.includes(Number(patch.max_recording_minutes))) {
    out.max_recording_minutes = Number(patch.max_recording_minutes);
  }
  if (typeof patch.coach_prompt === 'string') {
    // The default prompt is stored as empty, so a better default reaches everyone who never changed it.
    const prompt = patch.coach_prompt.replace(/\r\n?/g, '\n').trim().slice(0, maxPrompt);
    out.coach_prompt = prompt === String(defaultPrompt).trim() ? '' : prompt;
  }
  if (LANGUAGES.some(l => l.code === patch.summary_language)) out.summary_language = patch.summary_language;
  if (typeof patch.summary_prompt === 'string') out.summary_prompt = patch.summary_prompt.replace(/\r\n?/g, '\n').trim().slice(0, 2000);
  if (patch.assistants && typeof patch.assistants.open_during === 'boolean') out.assistants = { open_during: patch.assistants.open_during };
  if (patch.widget && typeof patch.widget.visible === 'boolean') out.widget = { visible: patch.widget.visible };
  const transcript = sanitizeTranscript(patch.transcript);
  if (Object.keys(transcript).length) out.transcript = transcript;
  return out;
}

// The live transcript's height, as the controls send it: one line to 45% of the screen is the controls' own limit
// (ui/captions.js txHeight); these only keep a broken value out of settings.json.
const TRANSCRIPT_HEIGHT_PX = Object.freeze({ min: 40, max: 2400 });

/**
 * The live transcript's settings, cleaned: { height } in whole px or null for the default, { popped } a switch.
 * The last normal frame belongs to one display. Old edge and placement preferences are ignored.
 */
function sanitizeTranscript(t) {
  const out = {};
  if (!t || typeof t !== 'object') return out;
  if (t.height === null) out.height = null;
  else if (typeof t.height === 'number' && Number.isFinite(t.height)) out.height = Math.round(Math.min(Math.max(t.height, TRANSCRIPT_HEIGHT_PX.min), TRANSCRIPT_HEIGHT_PX.max));
  if (typeof t.popped === 'boolean') out.popped = t.popped;
  const f = t.frame;
  if (f && [f.width, f.height].every(Number.isSafeInteger) && f.width >= 360 && f.height >= 320) {
    const { id, x, y, width, height } = f;
    if ([id, x, y].every(Number.isSafeInteger)) out.frame = { id, x, y, width, height };
    else if ([id, x, y].every(n => n === undefined)) out.frame = { width, height }; // Wayland
  }
  return out;
}

/** The tips object, cleaned: hidden_told kept, the counts as lib/tips.js cleanSeen leaves them, idle_at a time or 0. */
function sanitizeTips(t) {
  const tips = t && typeof t === 'object' && !Array.isArray(t) ? t : {};
  return { ...tips, seen: cleanSeen(tips.seen), idle_at: Number.isFinite(tips.idle_at) && tips.idle_at > 0 ? tips.idle_at : 0 };
}

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? mergeDeep(out[k], v) : v;
  }
  return out;
}

/** Where a call's page opens: 'browser' (the default) or 'app'. */
function callsOpenIn(settings) {
  return settings && settings.open_calls === 'app' ? 'app' : 'browser';
}

function loadSettings(file) {
  return fromSaved(readJson(file, {}) || {});
}

/**
 * The settings for the many places that ask during one click. The file is read once and the answer is shared until the
 * code that runs now has ended (the next microtask), so what another program saves is seen from the next step on, also
 * within one click. Everyone gets a copy of their own. A read that failed is never shared. A save starts from the file
 * itself, and what was read before it is dropped.
 */
function sharedSettings(file) {
  let shared = null;
  const drop = () => { shared = null; };
  return {
    get() {
      if (shared) return structuredClone(shared);
      let saved = null;
      try {
        saved = readJsonStrict(file);
      } catch {
        return fromSaved({}); // missing, held or damaged: the defaults this time, as loadSettings
      }
      shared = fromSaved(saved || {});
      queueMicrotask(drop);
      return structuredClone(shared);
    },
    save(patch, opts) {
      drop();
      try {
        return saveSettingsFile(file, patch, opts);
      } finally {
        drop();
      }
    },
  };
}

/**
 * settings.json as saved, for a change to it: { ok: true, saved }, a missing file being an empty one; or { ok: false,
 * error } when it could not be read (tried again a few times when the system refuses it for a moment) or is not a JSON
 * object. A change is never built on a read that failed: that would save the defaults over every choice made.
 */
function readSaved(file, { read = (f) => fs.readFileSync(userPath(f), 'utf8'), tries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const saved = JSON.parse(read(file));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ok: false, error: Object.assign(new Error('settings.json is not an object'), { code: 'EBADSETTINGS' }) };
      return { ok: true, saved };
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, saved: {} };
      if (attempt < tries && TRANSIENT.has(error && error.code)) {
        sleepSync(25 * attempt);
        continue;
      }
      return { ok: false, error: error instanceof SyntaxError ? Object.assign(error, { code: 'EBADSETTINGS' }) : error };
    }
  }
}

/** The settings from what was saved: the defaults under it, and earlier versions' values brought up to date. */
function fromSaved(saved) {
  const merged = mergeDeep(DEFAULT_SETTINGS, saved);
  // Before 2.1.0 every save wrote 2 even when the timer was never chosen.
  // A deliberate 2 looked identical. Preserve all other valid delays and new choices.
  const minutes = Number(saved.quiet_stop_minutes);
  if (!QUIET_STOP_CHOICES_MIN.includes(minutes) || (minutes === 2 && saved.quiet_stop_chosen !== true)) {
    merged.quiet_stop_minutes = DEFAULT_QUIET_STOP_MIN;
  }
  // Every save writes the whole settings, so a sounds value saved before 2.0.5 is the old default, not a choice:
  // only a choice made in Settings (sounds_chosen) overrides the default.
  if (saved.sounds_chosen !== true) merged.sounds = DEFAULT_SETTINGS.sounds;
  // Before 2.1.0 every save wrote the old default even if the switch had never been touched.
  if (saved.minimise_bar_chosen !== true) merged.minimise_bar = DEFAULT_SETTINGS.minimise_bar;
  // The record shortcut was Option+Shift+R (Ctrl+Alt+Shift+R) before 2.0.8. Saved as that and never chosen in
  // Settings, it is the old default, and the new one applies; any other saved shortcut was someone's choice and stays.
  const OLD_RECORD = ['Alt+Shift+R', 'Control+Alt+Shift+R'];
  if (saved.hotkeys_chosen !== true && saved.hotkeys && OLD_RECORD.includes(saved.hotkeys.record)) {
    merged.hotkeys = { ...merged.hotkeys, record: defaultHotkeys(process.platform).record };
  }
  // Each assistant's state, and app or web, in 2.0.10's form (lib/assistants.js migrateAssistants).
  merged.assistants = migrateAssistants(merged.assistants);
  // The unasked offers (lib/connect-card.js): before 2.0.10 settings.connect and the setup step's assistants.offered.
  merged.assistants.asked = cleanAsked(merged.assistants.asked, { connect: merged.connect, offered: merged.assistants.offered });
  delete merged.assistants.offered;
  delete merged.connect;
  // Before 2.0.9 the switch opened the assistant after each call (open_after): someone who turned it on keeps it on.
  if (merged.assistants && 'open_after' in merged.assistants) {
    if (merged.assistants.open_after === true) merged.assistants.open_during = true;
    delete merged.assistants.open_after;
  }
  delete merged.calendar; // an earlier build's Google Calendar connection: no longer used, and gone at the next save
  merged.transcript = { ...DEFAULT_SETTINGS.transcript, ...sanitizeTranscript(merged.transcript) }; // a broken value is the default
  if (!LANGUAGES.some(l => l.code === merged.summary_language)) merged.summary_language = 'auto';
  merged.tips = sanitizeTips(merged.tips);
  merged.education = merged.education == null ? null : cleanEducation(merged.education);
  return merged;
}

/**
 * A change saved over settings.json as it is on disk: { ok, settings, recovered, error }. When the file cannot be read,
 * or the save cannot be written, nothing is written over it and ok is false (error.code ESETTINGSREAD when it could not
 * be read): saving after a failed read would replace every choice with the defaults. A file that reads but is not JSON
 * (damaged) is kept beside it as settings.json.damaged-<time> and settings start again from the defaults, with Share
 * usage data off, as consent that cannot be read is not consent (recovered: true).
 */
function saveSettingsFile(file, patch, { read, write = writeJson } = {}) {
  const r = readSaved(file, read ? { read } : {});
  let saved = r.saved;
  let recovered = false;
  try {
    if (!r.ok && r.error.code === 'EBADSETTINGS') {
      fs.copyFileSync(userPath(file), userPath(`${file}.damaged-${Date.now()}`));
      saved = { share_usage: false };
      recovered = true;
    } else if (!r.ok) {
      const error = Object.assign(new Error(`settings.json could not be read, so nothing was saved (${r.error.code || r.error.message})`), { code: 'ESETTINGSREAD', cause: r.error });
      return { ok: false, settings: null, recovered: false, error };
    }
    const next = mergeDeep(fromSaved(saved), patch);
    // Save the choice and retire its tip together, including a return to Automatic.
    if (patch?.summary_language !== undefined) next.tips.seen = markTip(next.tips.seen, 'summary-language', 'used');
    if (patch?.quiet_stop_minutes !== undefined) next.quiet_stop_chosen = true;
    write(file, next);
    return { ok: true, settings: next, recovered, error: null };
  } catch (error) {
    return { ok: false, settings: null, recovered: false, error };
  }
}

/** saveSettingsFile, throwing when the change could not be saved. */
function patchSettings(file, patch, opts = {}) {
  const r = saveSettingsFile(file, patch, opts);
  if (!r.ok) throw r.error;
  return r.settings;
}

module.exports = {
  readSaved,
  saveSettingsFile,
  callsOpenIn,
  CONTROLS_IN_SCREEN_SHARE,
  DEFAULT_SETTINGS,
  mergeDeep,
  loadSettings,
  sharedSettings,
  patchSettings,
  sanitizePatch,
  sanitizeTranscript,
  TRANSCRIPT_HEIGHT_PX,
};
