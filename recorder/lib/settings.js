'use strict';

/** settings.json with defaults. */

const fs = require('fs');
const path = require('path');
const { readJson, writeJson } = require('./store');
const { defaultHotkeys } = require('./keys');
const { DEFAULT_RECORDING_LIMIT_MIN, RECORDING_LIMITS_MIN, DEFAULT_QUIET_STOP_MIN, QUIET_STOP_CHOICES_MIN } = require('./schedule');
const { DEFAULT_INVITE_NOTE, INVITE_NOTE_CHOICES } = require('./consent');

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
  dnd_until: 0, // until when call cards and reminders are paused (ms since 1970); 0 is not paused
  appearance: 'system', // Settings and the call card: 'system', 'light' or 'dark'; the floating controls stay dark
  muted_apps: [], // apps whose calls are never asked about (their ids, as the capture program names them)
  coach_prompt: '', // empty: the default prompt in coach-ai.js
  review: true, // the review page after each meeting
  captions: true,
  controls_in_screen_share: CONTROLS_IN_SCREEN_SHARE,
  // The screen icon on the controls records a window, one recording at a time, so there is no setting for it.
  window_last_app: null, // the app whose window was recorded last, to preselect it; never a window title
  display_last: null, // the display chosen last ({ id, name, index }), recorded until another is chosen; null is the main display
  window_support: null, // { supported: false, key } when this runtime's recorder cannot record a window (an older binary)
  recording_notice: true, // "Let people know you're recording" with Copy, when a recording starts (consent.js)
  invite_note: DEFAULT_INVITE_NOTE, // a calendar meeting: Claude may offer a line for the invite, 'ask' each time or 'never'
  quiet_stop_minutes: DEFAULT_QUIET_STOP_MIN, // an unanswered "Meeting over?" stops the recording this much later (schedule.js); 0: never
  max_recording_minutes: DEFAULT_RECORDING_LIMIT_MIN, // a recording stops at this length (schedule.js), unless Keep going
  widget: { visible: true, anchor: null, show: 'always' }, // show: 'always', or 'recording' (the bar only while a recording runs)
  tips: {}, // one-time notes already given: { hidden_told }
  auth: {},
  collection_id: null,
  signin_prompted: false,
  // "Connect VideoDB to Claude or ChatGPT", asked on the controls (prompts.js connectAsk): how often it was asked by
  // itself, at which moments, and whether the person opened one of the two pages.
  connect: { asked: 0, opened: false, signin: false, recording: false },
  // Setup (its cards on the floating controls, main.js): done once its last step was closed; screen_asked once macOS was asked for the screen.
  setup: { done: false, screen_asked: false },
  screen_default: 'display', // a recording records the main display unless a window or audio only is chosen ('display' or 'off')
  video_quality: '720p', // the screen's video: '720p' (the recorder's default) or '1080p', for slides and code that stay readable
  update_on_quit: true, // a downloaded, checked update goes in when Call.md quits (lib/updates.js); Settings, About
  welcomed: false, // the Welcome card before setup was shown (once, on the first start)
  assistants: {}, // Ask's routes: { offered, claude: 'opened' | 'setup', chatgpt: … } (lib/assistants.js)
  move_declined: null, // Mac: the app's path when Not Now was chosen for Move to Applications, so that copy is not asked again
  last_version: null, // the version that ran last: after an update, a Screen Recording entry that stopped working is cleared (lib/after-update.js)
  old_app_checked: false, // Call.md 1.x looked for once, and its permission entries cleared if it was there (lib/after-update.js)
});

/**
 * A change from the Settings window, cleaned: only known fields, in range.
 * opts: { languages: [{code}], maxPrompt, defaultPrompt }
 */
function sanitizePatch(patch = {}, { languages = [], maxPrompt = 2000, defaultPrompt = '' } = {}) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  const accel = (v) => (typeof v === 'string' ? v.trim().slice(0, 60) : '');
  if (patch.hotkeys && typeof patch.hotkeys === 'object') out.hotkeys = { record: accel(patch.hotkeys.record), stop: accel(patch.hotkeys.stop) };
  if (typeof patch.language === 'string' && languages.some((l) => l.code === patch.language)) out.language = patch.language;
  if (patch.reminders && typeof patch.reminders === 'object') {
    const minutes = [1, 2, 5].includes(Number(patch.reminders.lead_minutes)) ? Number(patch.reminders.lead_minutes) : 2;
    out.reminders = { enabled: Boolean(patch.reminders.enabled), lead_minutes: minutes };
  }
  for (const field of ['coaching', 'speaker_names', 'detect_calls', 'captions', 'review', 'controls_in_screen_share', 'recording_notice', 'update_on_quit', 'stop_on_call_end', 'sounds']) {
    if (typeof patch[field] === 'boolean') out[field] = patch[field];
  }
  if (typeof patch.sounds === 'boolean') out.sounds_chosen = true; // the person's own choice from now on
  if (Array.isArray(patch.muted_apps)) out.muted_apps = [...new Set(patch.muted_apps.filter((a) => typeof a === 'string' && /^[\w.\- ]{1,120}$/.test(a)))].slice(0, 40);
  if (INVITE_NOTE_CHOICES.includes(patch.invite_note)) out.invite_note = patch.invite_note;
  if (['ask', 'record', 'off'].includes(patch.call_action)) {
    out.call_action = patch.call_action;
    out.detect_calls = patch.call_action !== 'off'; // the call watch runs only while calls are noticed
  }
  if (['system', 'light', 'dark'].includes(patch.appearance)) out.appearance = patch.appearance;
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
  if (patch.widget && typeof patch.widget.visible === 'boolean') out.widget = { visible: patch.widget.visible };
  return out;
}

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? mergeDeep(out[k], v) : v;
  }
  return out;
}

function loadSettings(file) {
  const saved = readJson(file, {}) || {};
  const merged = mergeDeep(DEFAULT_SETTINGS, saved);
  // Every save writes the whole settings, so a sounds value saved before 2.0.5 is the old default, not a choice:
  // only a choice made in Settings (sounds_chosen) overrides the default.
  if (saved.sounds_chosen !== true) merged.sounds = DEFAULT_SETTINGS.sounds;
  delete merged.calendar; // an earlier build's Google Calendar connection: no longer used, and gone at the next save
  return merged;
}

function patchSettings(file, patch) {
  const next = mergeDeep(loadSettings(file), patch);
  writeJson(file, next);
  return next;
}

module.exports = {
  CONTROLS_IN_SCREEN_SHARE,
  DEFAULT_SETTINGS,
  mergeDeep,
  loadSettings,
  patchSettings,
  sanitizePatch,
};
