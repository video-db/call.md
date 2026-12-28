#!/usr/bin/env node
// The Call.md CLI: what the skills run. Reads meeting files directly and talks to
// the running recorder for actions. Plain text output, --json for raw data.
//
//   status | start | stop | pause | resume | mute | unmute | extend | live | coach | recap | review | settings
//   watch | watchers | unwatch | share | unshare | clip | meetings | show | upcoming | invite-note | follow | unfollow
//   signin | signout | doctor | ensure | path | help
//
// Every command also takes --data <folder> (the plugin data folder; the skills
// pass the one Claude Code gives the plugin) and --json. Options are checked:
// an unknown option, a missing value or a value on a switch is an error, so a
// typo never does something else quietly.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_ROOT,
  PLUGIN_VERSION,
  WINDOW_RECORDING,
  resolveDataDir,
  store,
  paths,
  transcript as T,
  coach,
  schedule,
  platformSupport,
  nodeSupport,
  recorderEndpoint,
  liveRecorder,
  request,
  ensureRecorder,
  runtimeState,
  diskProblem,
  installStatus,
  installLogFile,
  quitByUser,
  lastLaunch,
  recorderRunsHere,
  macAppState,
  appIdentity,
  forgetMacAppFailure,
  standaloneApp,
  standaloneBehind,
  UPDATE_HOW,
  DOWNLOAD_PAGE,
  setFollow,
  dropFollow,
  followerHere,
  sleep,
  consent,
  calendarEventOf,
  inviteNoteChoice,
} from './lib/common.mjs';

const require = createRequire(import.meta.url);
const { pageBinding, uncertainPage, readOnlyPage } = require('../recorder/lib/pages.js');
const Gate = require('../recorder/lib/meeting-guard.js');
const Info = require('../recorder/lib/meeting-info.js');
const drive = require('../recorder/lib/drive.js');
const { realPath } = require('../recorder/lib/file-id.js');
const { quoteTitle, quoteText } = require('../recorder/lib/ask.js');
const { mutedNote } = require('../recorder/lib/export-md.js');

// ------------------------------------------------------------ arguments

/** Every command, its options ("switch" takes no value, "value" needs one) and what loose words mean. */
export const SPEC = {
  help: { words: 'ignored' },
  path: {},
  status: {},
  start: { options: { title: 'value', event: 'value', window: 'switch', 'no-window': 'switch', 'no-follow': 'switch' }, words: 'the title' },
  stop: {},
  pause: {},
  resume: {},
  mute: { words: 'mic or system' },
  unmute: { words: 'mic or system' },
  extend: {},
  live: { options: { last: 'value', since: 'value', meeting: 'value' }, words: 'the meeting' },
  coach: { options: { meeting: 'value' }, words: 'the meeting' },
  recap: { options: { meeting: 'value', from: 'value' }, words: 'the meeting' },
  review: { options: { meeting: 'value', 'no-open': 'switch', refresh: 'switch' }, words: 'the meeting' },
  settings: {},
  watch: { options: { prompt: 'value', label: 'value' }, words: 'what to watch for' },
  watchers: {},
  unwatch: { options: { id: 'value' }, words: 'the live agent id' },
  share: { options: { meeting: 'value', what: 'value' }, words: 'the meeting' },
  unshare: { options: { meeting: 'value' }, words: 'the meeting' },
  clip: { options: { meeting: 'value', start: 'value', end: 'value', title: 'value', 'make-again': 'value' }, words: 'the meeting' },
  meetings: { options: { limit: 'value' } },
  show: { options: { meeting: 'value' }, words: 'the meeting' },
  upcoming: { options: { set: 'value' } },
  'invite-note': {},
  follow: { options: { always: 'switch' } },
  unfollow: {},
  signin: { options: { key: 'value' } },
  signout: {},
  doctor: {},
  ensure: { options: { wait: 'switch' } },
};

const GLOBAL_OPTIONS = { json: 'switch', data: 'value' };

const EXAMPLES = {
  title: ' "Design review"',
  event: ' <calendar event id>',
  last: ' 20',
  since: ' 10m',
  meeting: ' "design review"',
  prompt: ' "someone mentions a competitor"',
  label: ' "Competitor mention"',
  id: ' w1',
  what: ' transcript',
  start: ' 12:30',
  end: ' 14:10',
  limit: ' 10',
  set: ' upcoming.json',
  from: ' recap-input.md',
  key: ' -',
  data: ' <folder>',
};

function optionList(command) {
  const options = Object.entries((SPEC[command] && SPEC[command].options) || {});
  return options.length ? options.map(([name, kind]) => `--${name}${kind === 'value' ? EXAMPLES[name] || ' <value>' : ''}`).join(', ') : 'no options besides --json and --data';
}

/**
 * Splits argv into { command, opts, words } or returns { error }. Global
 * options may come before the command; "--" ends the options.
 */
export function parseArgs(argv) {
  const opts = {};
  const words = [];
  let command = null;
  let ended = false;
  const known = () => ({ ...GLOBAL_OPTIONS, ...((command && SPEC[command].options) || {}) });
  const isOption = (token) => typeof token === 'string' && (token === '--' || (token.startsWith('--') && token.slice(2).split('=')[0] in known()));
  const error = (message) => ({ command: command || 'help', opts, words, error: message });
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (!ended && token === '--') {
      ended = true;
      continue;
    }
    if (!ended && token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=');
      const name = eq > 0 ? token.slice(2, eq) : token.slice(2);
      const kind = known()[name];
      if (!kind) {
        if (!command) return error(`Put the command first: --${name} is not an option that comes before it. Run help to see the commands.`);
        return error(`${command} has no option --${name}. It takes: ${optionList(command)}.`);
      }
      if (kind === 'switch') {
        if (eq > 0) return error(`--${name} is a switch and takes no value.`);
        opts[name] = true;
        continue;
      }
      let value = eq > 0 ? token.slice(eq + 1) : argv[i + 1];
      if (eq < 0) {
        if (value === undefined || isOption(value)) {
          // The shell can drop an empty --data value; the folder is then found the usual way.
          if (name === 'data') continue;
          return error(`--${name} needs a value, for example --${name}${EXAMPLES[name] || ' <value>'}.`);
        }
        i += 1;
      }
      opts[name] = String(value);
      continue;
    }
    if (!command) {
      if (!Object.prototype.hasOwnProperty.call(SPEC, token)) return { command: null, opts, words, error: `Unknown command "${token}". Run help to see the commands.` };
      command = token;
      continue;
    }
    words.push(token);
  }
  command = command || 'help';
  if (words.length && !SPEC[command].words) return error(`${command} takes nothing after it (it got "${words.join(' ')}"). Options: ${optionList(command)}.`);
  return { command, opts, words };
}

/** "10m", "10 min", "10min", "90s", "1h", "1h 30m" -> seconds; NaN for anything else. */
export function parseSince(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ');
  const m = /^(?:(\d+(?:\.\d+)?) ?(?:h|hr|hrs|hour|hours))? ?(?:(\d+(?:\.\d+)?) ?(?:m|min|mins|minute|minutes))? ?(?:(\d+(?:\.\d+)?) ?(?:s|sec|secs|second|seconds))?$/.exec(text);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return NaN;
  const seconds = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return seconds > 0 ? seconds : NaN;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ------------------------------------------------------------- run state

let opts = {};
let words = [];
let dataDir = '';
let L = {};
let asJson = false;

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function print(text, data) {
  if (asJson) process.stdout.write(`${JSON.stringify(data === undefined ? { message: text } : data, null, 2)}\n`);
  else process.stdout.write(`${text}\n`);
}

function fail(text, data, code = 1) {
  print(text, { ok: false, message: text, ...(data || {}) });
  throw new Exit(code);
}

const q = (title) => quoteTitle(title);

// --------------------------------------------------------------- helpers

function currentMeeting() {
  const c = store.readJson(L.current, {}) || {};
  return c.meeting_id ? c : null;
}

function meetingExists(id) {
  return paths.isMeetingId(id) && fs.existsSync(paths.meetingDir(dataDir, id));
}

/** The meeting words a command got: --meeting, or the loose words after it. */
function meetingQuery() {
  if (typeof opts.meeting === 'string') return opts.meeting;
  return words.length ? words.join(' ') : undefined;
}

function noMeetings() {
  return 'No meetings recorded yet.';
}

function noMatch(text) {
  const recent = paths.recentMeetings(dataDir, 3);
  if (!recent.length) return noMeetings();
  return `No meeting matches ${JSON.stringify(text)}. Recent meetings: ${recent.map((m) => `${q(m.title || m.id)} (${m.id})`).join(', ')}.`;
}

/**
 * The meeting a command is about: an id, latest, or words from its title
 * (paths.findMeetingId). Without any, the meeting being recorded, else the
 * newest one. Fails when nothing matches.
 */
function pickMeeting(query) {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text || text === 'current') {
    const cur = currentMeeting();
    if (cur && meetingExists(cur.meeting_id)) return cur.meeting_id;
    const id = paths.findMeetingId(dataDir, 'latest');
    if (id) return id;
    return fail(noMeetings());
  }
  const id = paths.findMeetingId(dataDir, text);
  if (id && meetingExists(id)) return id;
  return fail(noMatch(text));
}

/** Before a write into a call, as the app does at launch: who holds it, and whether folder numbers mean something here. Without that, a record that names no recording can't be told from another call's. */
async function beforeWriting(id) {
  await Gate.investigate(id);
  try { await drive.ask(realPath(paths.userPath(paths.meetingsRoot()))); } catch { /* the write says what is wrong */ }
}

/** Leaves word for the next launch in the call's record. False while the call is held by another program. */
async function markPage(id, file, info, page_pending) {
  await beforeWriting(id);
  try {
    store.writeJson(file, { ...info, page_pending }, undefined, { writer: 'page', strict: true, base: info });
    return true;
  } catch (error) {
    if (store.TRANSIENT_IO.has(error.code)) return false;
    throw error;
  }
}

/** The newest meeting that is not being recorded right now. */
function latestFinished() {
  const cur = currentMeeting();
  return paths.listMeetingIds(dataDir).find((id) => !(cur && cur.meeting_id === id)) || null;
}

function loadMeeting(id) {
  const dir = paths.meetingDir(dataDir, id);
  const info = store.readJson(path.join(dir, 'info.json'), {}) || {};
  const events = store.readJsonLines(path.join(dir, 'events.jsonl'));
  const startedAt = Date.parse(info.started_at) || (events[0] && events[0].ts) || Date.now();
  return { id, dir, info, events, startedAt, segments: T.segmentsFrom(events, startedAt), lines: T.linesFrom(events, startedAt) }; // lines: with the ones whose speaker isn't known
}

/** The recorder waits for the person to add credit: none is left, or the Free plan's share is used up. */
const blocked = (r) => ['insufficient_credit', 'free_limit_reached'].includes(r?.status);

function creditMessage(r) {
  if (r.status === 'free_limit_reached') {
    return `${r.message} Upgrade: ${r.console_url} (no subscription needed). Wait until the user says they have upgraded before trying again.`;
  }
  return `There are not enough VideoDB credits to continue. Add credits: ${r.console_url} (no subscription needed). Nothing was charged. Wait until the user says they have added credits before trying again.`;
}

const SIGNIN_FALLBACK =
  'The user signs in with VideoDB in the browser and approves Call.md, and Call.md carries on by itself. If the page was closed, Sign in with VideoDB in Call.md opens the browser again. Never ask for an API key in the chat.';

/** Reminder settings as saved by the recorder's Settings window. */
function reminderSettings() {
  const saved = (store.readJson(L.settings, {}) || {}).reminders || {};
  const lead = Number(saved.lead_minutes);
  return { enabled: saved.enabled !== false, lead: Number.isFinite(lead) && lead > 0 ? lead : 2 };
}

/** Exit code 3: installing or still starting, so try again in a minute (ensure --wait waits for it). */
const WAIT_STATES = ['installing', 'starting'];

/**
 * The running recorder, opened first when needed. reopen: open it even after the user quit it
 * from its menu. Commands the user asks for whose job needs Call.md reopen it (start, share,
 * clip, settings, signin, signout, ensure, doctor). Commands about a live recording do not:
 * with Call.md quit nothing is recording, so they fail with quitMessage (exit 1).
 */
async function recorder({ reopen = true, quitMessage = null } = {}) {
  const r = await ensureRecorder(dataDir, { reopen });
  if (r.state === 'quit') fail(quitMessage || r.message, { state: r.state }, 1);
  if (r.state !== 'running') fail(r.message, { state: r.state }, WAIT_STATES.includes(r.state) ? 3 : 1);
  return r.endpoint;
}

/** For commands that only make sense during a recording: with Call.md quit, nothing is recording. */
const RECORDING_ONLY = { reopen: false, quitMessage: 'Nothing is recording: Call.md is not running, because it was quit from its menu.' };
/** For review: with Call.md quit, return its link and queue any update (see the review command). */
const LEAVE_QUIT = { reopen: false };

async function send(endpoint, method, route, body, timeoutMs) {
  try {
    return await request(endpoint, method, route, body, timeoutMs);
  } catch (error) {
    if (error.status === 404) {
      return fail('The recorder that is running is an older version that cannot do this yet. It moves to the new version by itself once nothing is recording; try again after the meeting.');
    }
    if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code)) return fail(`Could not reach the recorder (${error.code}). Run the doctor command.`);
    return fail(`The recorder returned an error: ${error.message}`);
  }
}

async function call(method, route, body, timeoutMs, options) {
  return send(await recorder(options), method, route, body, timeoutMs);
}

/** mute | unmute [mic|system]: "mic" is your side, "system" the computer's audio (the other side). */
async function setMute(muted) {
  const which = (words.join(' ') || 'mic').toLowerCase();
  const side = ['mic', 'microphone', 'me', 'you'].includes(which) ? 'me' : ['system', 'computer', 'audio', 'them', 'speaker'].includes(which) ? 'them' : null;
  if (!side) return fail('Say mic (your microphone) or system (the computer audio, which is everyone else).');
  const label = side === 'me' ? 'Your microphone' : "The computer's audio (the other side)";
  return result(await call('POST', '/mute', { side, muted }, undefined, RECORDING_ONLY), `${label} is ${muted ? 'muted. Nothing from it is recorded or transcribed until you unmute' : 'recorded again'}.`);
}

function result(r, okText) {
  if (blocked(r)) return fail(creditMessage(r), r);
  if (r && r.ok === false) return fail(r.message || 'That did not work.', r);
  return print(okText, r);
}

/**
 * What a recording does with a window, in one line, from the recorder's
 * state. It has the app's name at most: window titles never leave the
 * recorder. Nothing for the screen icon off (audio only, the default).
 */
const AUDIO_ONLY_WHY = {
  chosen: 'the user chose Audio only.',
  not_shipped: 'this version of Call.md records audio only.',
  platform: 'recording a window works on macOS only for now.',
  old_binary: "this version of Call.md's recorder can't record a window yet.",
  timeout: 'no window was chosen in time.',
  error: 'Call.md could not list the windows.',
  failed: 'Call.md could not record the chosen window.',
};
/**
 * A recording that is still processing, in one line for Claude, or null. Said as
 * Call.md says it to people: processing, never sending or where it is.
 */
export function sendingLine(v) {
  if (!v || typeof v !== 'object' || typeof v.state !== 'string') return null;
  const which = Number(v.count) > 1 ? `${Number(v.count)} recordings are` : 'The last recording is';
  const percent = Number.isFinite(Number(v.percent)) && v.percent !== null ? Math.round(Number(v.percent)) : null;
  const how =
    v.state === 'retrying'
      ? 'waiting for a connection to VideoDB; Call.md carries on by itself'
      : `processing${v.state === 'sending' && percent !== null && percent > 0 && percent < 100 ? ` (${percent}%)` : ''}`;
  return `Recording file: ${which} ${how}. Its link is ready once it is done; Call.md has to stay open until then.`;
}

export function windowLine(screen) {
  if (!screen || typeof screen !== 'object') return '';
  const app = typeof screen.app === 'string' && screen.app ? q(screen.app) : 'the window';
  switch (screen.state) {
    case 'choosing':
      return 'Window: the floating controls ask which one to record.';
    case 'starting':
      return 'Window: starting.';
    case 'recording':
      return `Window: ${app} is recorded with the audio.`;
    case 'minimized':
    case 'hidden':
      return `Window: ${app} is ${screen.state}, so the recording shows a gray card until it is back.`;
    case 'away':
      return `Window: ${app} is minimized or hidden, so the recording shows a gray card until it is back.`;
    case 'closed':
      return `Window: ${app} closed. The audio keeps recording.`;
    case 'failed':
      return `Window: ${app} could not be recorded. The audio keeps recording.`;
    case 'reattaching':
      return `Window: the capture is restarting, and ${app} comes back by itself.`;
    case 'lost':
      return `Window: ${app} could not be found again after the capture restarted. The audio keeps recording.`;
    case 'audio_only':
      return `Audio only: ${AUDIO_ONLY_WHY[screen.note] || AUDIO_ONLY_WHY.failed}`;
    default:
      return '';
  }
}

function elapsedLabel(sec) {
  return T.formatClock(sec || 0);
}

// ------------------------------------------------------------- commands

const commands = {
  help() {
    print(
      [
        'Call.md: record meetings through VideoDB and work with their transcripts.',
        '',
        'status                              recorder, account and meeting status',
        'start [--title T] [--event ID]      start recording now (this session follows it)',
        ...(WINDOW_RECORDING ? ['      [--window | --no-window]      open the window picker on the floating controls (macOS), or record audio only'] : []),
        'stop | pause | resume',
        'mute [mic|system] | unmute [mic|system]   mute one side; with no side, the microphone',
        'extend                              Keep going: 30 more minutes past the longest length set in Settings',
        'live [--last N] [--since 10m] [--meeting M]   transcript lines so far',
        'coach [--meeting M]                 talk ratio, pace, questions, monologues',
        'recap --from FILE|- [--meeting M]   save a recap into summary.md, under its header lines',
        'review [--meeting M] [--no-open] [--refresh]   the call review page; --refresh only updates a page that exists',
        'watch "what to flag" [--label L] | watchers | unwatch ID   live agents',
        'share [--meeting M] [--what recording|transcript|page]',
        'unshare [--meeting M]',
        'clip --start 12:30 --end 14:10 [--meeting M] [--title T] [--make-again CODE]',
        'meetings [--limit N] | show [M]',
        'upcoming [--set FILE|-]             show or replace upcoming meetings (JSON)',
        'invite-note                         the "Note in calendar invites" setting, and the calendar event being recorded',
        'follow [--always] | unfollow        the live transcript into this session, or stop it',
        'settings                            open Call.md Settings',
        'signin | signout | doctor | ensure [--wait] | path',
        '',
        'M is a meeting id, latest, or words from its title, such as "design review".',
        'Every command takes --data FOLDER (the plugin data folder) and --json for raw output.',
      ].join('\n')
    );
  },

  path() {
    print(dataDir, { data_dir: dataDir, meetings: L.meetings, plugin_root: PLUGIN_ROOT });
  },

  async status() {
    const support = platformSupport();
    // Checked with its token, so a recorder.json left after a crash never counts; never opens anything.
    const live = support.ok ? await liveRecorder(dataDir) : null;
    const endpoint = live ? live.endpoint : null;
    const s = live && live.status ? live.status : null;
    const saved = s || store.readJson(L.state, {}) || {};
    // The standalone app carries its own recorder: then nothing of the plugin's is installed or installing.
    const standalone = support.ok ? standaloneApp() : null;
    const rt = standalone ? { ready: true } : runtimeState(dataDir);
    const inst = standalone ? {} : installStatus(dataDir);
    const supported = support.ok;
    const lines = [];
    if (!supported) lines.push(`Recorder: not available here. ${support.message} Past meetings can still be read here.`);
    else if (endpoint) lines.push(`Recorder: running (version ${saved.version || endpoint.version || '?'})${live.slow ? ', but slow to answer right now' : ''}.`);
    else if (inst.running) lines.push('Recorder: installing (a few minutes on the first run).');
    else if (inst.failed) lines.push(`Recorder: the install failed: ${inst.error || 'unknown error'}. The doctor command tries again now.`);
    else if (!rt.ready) lines.push('Recorder: not installed yet. Run the ensure command.');
    else if (quitByUser(dataDir)) lines.push('Recorder: not running, because it was quit from its menu. Starting a recording opens it again.');
    else lines.push('Recorder: not running. Starting a recording opens it.');
    lines.push(`Account: ${saved.signed_in ? `signed in${saved.account_email ? ` as ${saved.account_email}` : ''}` : 'not signed in'}.`);
    if (blocked(saved.account)) lines.push(creditMessage(saved.account));
    const m = endpoint ? saved.meeting : null;
    if (m && !m.dir && (saved.status === 'starting' || saved.status === 'signin')) {
      // Not recording yet (sign-in, a permission prompt, the window picker): no folder, nothing live.
      lines.push(`Recording: ${q(m.title)} is starting${saved.status === 'signin' ? ', waiting for sign-in in the browser' : ''}.`);
      const shown = windowLine(m.screen);
      if (shown) lines.push(shown);
    } else if (m) {
      const state = saved.status === 'stopping' || m.stopping ? 'saving now' : m.paused ? 'paused' : 'live';
      lines.push(`Recording: ${q(m.title)}, ${state}, ${elapsedLabel(m.elapsed_sec)} so far, ${m.lines} transcript lines.`);
      lines.push(`Folder: ${m.dir}`);
      // The longest length (Settings plus every Keep going), in recording time.
      const limit = Number(m.limit_sec);
      const stopsAt = Number(m.stops_at_sec);
      if (Number.isFinite(stopsAt) && stopsAt > 0 && !m.stopping) {
        const left = Math.max(0, stopsAt - (Number(m.elapsed_sec) || 0));
        lines.push(`Stops in ${T.formatDuration(left)}, at the longest length of ${T.formatDuration(limit || stopsAt)}, unless Keep going (the extend command) adds 30 minutes.`);
      } else if (limit > 0) {
        lines.push(`Longest length: ${T.formatDuration(limit)} of recording (Settings); paused time does not count.`);
      }
      if (!m.live_transcript && saved.status !== 'stopping' && !m.stopping) lines.push('Live transcript: starting.');
      const shown = windowLine(m.screen);
      if (shown) lines.push(shown);
      if (m.watchers && m.watchers.length) lines.push(`Live agents: ${m.watchers.map((w) => `${w.id} ${q(w.label)}`).join(', ')}.`);
    } else {
      const doing = { signin: 'waiting for sign-in in the browser', starting: saved.choosing_window ? 'starting, waiting for the user to pick a window on the floating controls' : 'starting', stopping: 'saving the last meeting' }[saved.status];
      lines.push(`Recording: ${endpoint && doing ? doing : 'nothing is recording'}.`);
      // Picked with the screen icon before a recording: the app's name only.
      const next = endpoint && saved.screen_next && typeof saved.screen_next.app === 'string' ? saved.screen_next.app : null;
      if (next) lines.push(`Screen: the next recording records the ${q(next)} window with the audio (the user picked it on the floating controls).`);
      if (saved.last_error) lines.push(`Last error: ${saved.last_error}`);
    }
    // A recording file on its way from this computer to VideoDB (a Mac): quitting Call.md now puts it off.
    const sending = endpoint ? sendingLine(saved.sending) : null;
    if (sending) lines.push(sending);
    const keys = saved.hotkey_labels;
    if (keys && keys.record) lines.push(`Shortcuts: ${keys.record} records, pauses or resumes; ${keys.stop} stops.`);
    const next = schedule.normalizeUpcoming(store.readJson(L.upcoming, {})).find((e) => Date.parse(e.start) > Date.now());
    if (next) lines.push(`Next meeting: ${q(next.title)} at ${new Date(next.start).toLocaleString()}.`);
    const meetingsDir = (saved && typeof saved.meetings_dir === 'string' && saved.meetings_dir) || L.meetings;
    lines.push(`Meetings folder: ${meetingsDir}`);
    print(lines.join('\n'), {
      ...saved,
      supported,
      recorder_running: Boolean(endpoint),
      runtime_ready: rt.ready,
      installing: Boolean(inst.running),
      install_failed: Boolean(inst.failed),
      standalone_app: standalone ? standalone.app : null,
      quit_by_user: quitByUser(dataDir),
      data_dir: dataDir,
      meetings_dir: meetingsDir,
    });
  },

  async start() {
    const title = typeof opts.title === 'string' ? opts.title : words.join(' ');
    if (opts.window && opts['no-window']) return fail('Give --window or --no-window, not both.');
    const window = opts.window ? true : opts['no-window'] ? false : undefined;
    const body = { title: title.trim() ? title : undefined, event_id: typeof opts.event === 'string' ? opts.event : undefined, window };
    const endpoint = await recorder();
    // This session follows the meeting, and is the one asked to offer the recap when it ends.
    const followed = opts['no-follow'] || currentMeeting() ? null : setFollow(dataDir, followerHere(), 'meeting', null, { starter: true });
    const undo = () => dropFollow(dataDir, followed);
    let r;
    try {
      r = await send(endpoint, 'POST', '/start', body);
    } catch (error) {
      undo();
      throw error;
    }
    if (r.ok === false) {
      undo();
      if (blocked(r)) return fail(creditMessage(r), r);
      return fail(r.message || 'Could not start.', r);
    }
    let s = {};
    let choosing = 0; // polls while the window picker waits for the user
    for (let i = 0; i < 50; i += 1) {
      await sleep(500);
      try {
        s = await request(endpoint, 'GET', '/status', null, 5000);
      } catch {
        continue;
      }
      if (s.status === 'recording' || s.status === 'signin' || (s.status === 'idle' && i > 2)) break;
      // The user picks a window on the controls: give them a few seconds, then say so rather than keep Claude waiting.
      choosing = s.status === 'starting' && s.choosing_window ? choosing + 1 : 0;
      if (choosing >= 16) break;
    }
    if (blocked(s.account)) {
      undo();
      return fail(creditMessage(s.account), s.account);
    }
    if (s.status === 'recording' && s.meeting) {
      const keys = s.hotkey_labels || {};
      const shown = windowLine(s.meeting.screen);
      return print(
        `Recording ${q(s.meeting.title)}. Your mic is "You", the other side is "Them".${shown ? ` ${shown}` : ''} Transcript: ${path.join(s.meeting.dir, 'transcript.md')}.${
          followed ? ' This session follows it, so the live transcript arrives here where Claude Code runs plugin monitors.' : ''
        } The round button or ${keys.record || 'the shortcut'} pauses; the square button or ${keys.stop || 'the stop shortcut'} stops.`,
        s
      );
    }
    if (s.status === 'signin') return print(`VideoDB is open in the browser for sign-in. Recording starts by itself as soon as sign-in finishes. ${SIGNIN_FALLBACK}`, s);
    if (s.status === 'starting' && s.choosing_window) {
      return print('The floating controls ask which window to record with the audio. Recording starts once the user picks one or chooses Audio only. Check again with the status command in a few seconds.', s);
    }
    if (s.status === 'starting') return print('Recording is starting. Check again with the status command in a few seconds.', s);
    undo();
    return fail(s.last_error || 'Recording did not start. Run the doctor command.', s);
  },

  async stop() {
    const r = await call('POST', '/stop', {}, 60_000, RECORDING_ONLY);
    // A stop while the recording was still starting calls the start off: nothing was recorded.
    if (r.cancelled) return print(`${r.message || 'Recording cancelled.'} It was still starting, so nothing was recorded.`, r);
    if (r.ok === false) return fail(r.message || 'Nothing is recording.', r);
    if (r.status === 'stopping' || !r.meeting_id) {
      return print('The recording is already being saved. Its files are ready in a few seconds; the status command shows when it is done.', r);
    }
    const info = loadMeeting(r.meeting_id).info;
    if (r.saved === false) {
      return print(`The recording of ${q(info.title || r.title || r.meeting_id)} stopped, but its files could not be saved. Check that the disk has free space; Call.md finishes them the next time it starts. Folder: ${r.dir}.`, r);
    }
    return print(`Saved ${q(info.title || r.meeting_id)} (${T.formatDuration(r.duration_sec || 0)}). Files: ${r.dir}. The recording link is ready a minute or two after this.`, r);
  },

  async pause() {
    const r = await call('POST', '/pause', {}, undefined, RECORDING_ONLY);
    if (r && r.ok === false && r.status === 'paused') return print('The recording is already paused. The resume command starts it again.', r);
    return result(r, 'Paused. Nothing is recorded or transcribed until you resume.');
  },

  async resume() {
    const r = await call('POST', '/resume', {}, undefined, RECORDING_ONLY);
    if (r && r.ok === false && r.status === 'recording') return print('The recording is not paused; it is recording.', r);
    return result(r, 'Recording again.');
  },

  async mute() {
    await setMute(true);
  },

  async extend() {
    // Keep going, as on the controls: the longest length (set in Settings) grows by 30 minutes.
    const r = await call('POST', '/extend', {}, undefined, RECORDING_ONLY);
    const at = Number(r && r.limit_sec) > 0 ? ` It now stops at ${T.formatDuration(r.limit_sec)} of recording; paused time does not count.` : '';
    return result(r, `Recording for 30 more minutes.${at}`);
  },

  async unmute() {
    await setMute(false);
  },

  live() {
    const id = pickMeeting(meetingQuery());
    const m = loadMeeting(id);
    const cur = currentMeeting();
    const live = Boolean(cur && cur.meeting_id === id);
    const ended = m.events.find((e) => e.t === 'ended');
    const lastEnd = m.lines.reduce((t, s) => Math.max(t, s.end), 0);
    // "The last ten minutes" of an ended meeting are its last ten minutes, not the ten minutes before now.
    const endSec = live ? (Date.now() - m.startedAt) / 1000 : ended && Number.isFinite(ended.ts) ? Math.max(lastEnd, (ended.ts - m.startedAt) / 1000) : lastEnd;
    let segs = m.lines;
    let since = null;
    if (opts.since !== undefined) {
      since = parseSince(opts.since);
      if (!Number.isFinite(since)) return fail(`--since needs a length of time such as 10m, 10 min, 90s or 1h (it got ${JSON.stringify(opts.since)}).`);
      segs = segs.filter((s) => s.end >= endSec - since);
    }
    let last = since === null ? 60 : null;
    if (opts.last !== undefined) {
      last = positiveInt(opts.last);
      if (!last) return fail(`--last needs a number of lines, such as --last 20 (it got ${JSON.stringify(opts.last)}).`);
    }
    const shown = last ? segs.slice(-last) : segs;
    const durationSec = live ? (Date.now() - m.startedAt) / 1000 : ended ? ended.duration_sec : m.info.duration_sec || endSec;
    const showing =
      since !== null ? `, showing the last ${T.formatDuration(since)}${shown.length < segs.length ? ` (its last ${shown.length})` : ''}` : shown.length < segs.length ? `, showing the last ${shown.length}` : '';
    const header = `${q(m.info.title || id)} (${live ? 'recording now' : 'ended'}, ${T.formatDuration(durationSec || 0)}, ${m.lines.length} lines${showing})`;
    let body;
    if (shown.length) body = T.renderPlainLines(shown).join('\n');
    else if (m.lines.length) body = `Nothing was said in the last ${T.formatDuration(since || 0)}${live ? '' : ' of the meeting'}.`;
    else body = live ? 'No transcript lines yet. They appear a few seconds after people speak.' : 'No transcript was recorded for this meeting.';
    print(`${header}\nFull transcript: ${path.join(m.dir, 'transcript.md')}\n\n${body}`, { meeting_id: id, title: m.info.title, live, lines: shown, total: m.lines.length, dir: m.dir });
  },

  coach() {
    const id = pickMeeting(meetingQuery());
    const m = loadMeeting(id);
    const ended = m.events.find((e) => e.t === 'ended');
    const endMs = ended && Number.isFinite(ended.ts) ? ended.ts : Date.now();
    const nowSec = Math.max(0, (endMs - m.startedAt) / 1000);
    // Muted and paused stretches are left out, the same numbers as metrics.md and the review page.
    const x = coach.computeMetrics(m.segments, nowSec, { mutedSpans: coach.mutedSpansFrom(m.events, m.startedAt, endMs) });
    const pct = (v) => `${Math.round(v * 100)}%`;
    const nudges = m.events.filter((e) => e.t === 'nudge');
    const header = `${q(m.info.title || id)}: ${T.formatDuration(nowSec)}, ${m.segments.length} lines`;
    if (x.speechSec.me + x.speechSec.them <= 0) {
      const text = ended ? 'No speech was transcribed, so there is nothing to measure.' : 'No speech yet. The numbers start once people speak.';
      return print(`${header}\n${text}`, { meeting_id: id, metrics: x, nudges, speech: false });
    }
    const heard = x.heardSec.me + x.heardSec.them > 0;
    const muted = mutedNote(x.mutedSec);
    const lines = [
      header,
      heard
        ? `Talk share: you ${pct(x.talkRatio.me)}, them ${pct(x.talkRatio.them)}; last five minutes: you ${pct(x.window.talkRatioMe)}`
        : 'Talk share: not measured, because one side was muted while the other spoke',
      ...(muted ? [muted] : []),
      `Pace: ${x.pace ? `${x.pace} words a minute of your own speaking time` : 'not enough of your speech to measure'} (last five minutes: ${x.recentPace || 'not measured'})`,
      `Questions: you asked ${x.questions.me}, they asked ${x.questions.them}`,
      `Longest monologue: ${T.formatDuration(x.longestMonologueSec)}${x.currentMonologueSec > 20 && !ended ? `; you have been talking ${Math.round(x.currentMonologueSec)} s now` : ''}`,
      `Overlaps (possible interruptions): ${x.interruptions}`,
    ];
    if (x.unanswered.length) {
      lines.push('Questions from them with no reply from you:');
      for (const u of x.unanswered.slice(-5)) lines.push(`- [${T.formatClock(u.at)}] ${u.text}`);
    }
    if (nudges.length) {
      lines.push(`Nudges so far (${nudges.length}):`);
      for (const n of nudges.slice(-5)) lines.push(`- ${n.message}`);
    }
    print(lines.join('\n'), { meeting_id: id, metrics: x, nudges });
  },

  async settings() {
    return result(await call('POST', '/settings', {}), 'Opened Call.md Settings on the screen. Changes there save as they are made.');
  },

  /** The recap skill's text goes into summary.md through the same check as Call.md's own writes: never into another call, or one that is deleted. */
  async recap() {
    const { from } = opts;
    if (from === undefined) return fail('Say which file has the recap: recap --from recap-input.md');
    const input = from === '-' ? 0 : path.resolve(from);
    let text;
    try {
      text = fs.readFileSync(input, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    } catch (error) {
      return fail(`Could not read ${from === '-' ? 'the recap from standard input' : from} (${error.code || error.message}).`);
    }
    // Its own header lines, if it has any, are dropped: the ones in the file may have changed since.
    const at = text.search(/^## /m);
    if (at < 0) return fail('The recap has no sections. Start it with "## Overview".');
    const id = pickMeeting(meetingQuery());
    const info = store.readInfo(path.join(paths.meetingDir(dataDir, id), 'info.json'));
    if (info?.status === 'recording') return fail('That meeting is still being recorded.', { meeting_id: id });
    if (!info || (info !== store.READ_BUSY && !info.capture_session_id && !info.started_at)) return fail("The recap wasn't saved: that call has no whole info.json.", { meeting_id: id });
    const { step } = require('../recorder/lib/call-files.js');
    let saved = null; // held by another program
    try {
      await beforeWriting(id);
      if (Gate.deleted(id)) saved = false;
      else if (info !== store.READ_BUSY) saved = await store.patiently(() => step('recap', { id, ...Info.caller(info), source: Gate.look(id), text: text.slice(at) }));
    } catch (error) {
      if (!store.TRANSIENT_IO.has(error.code)) throw error;
    }
    // The file the recap skill writes has words of the call, and is of no use once it was saved or its call is gone. As with upcoming-input.json, no link decides what goes.
    if (saved !== null && input && path.basename(input) === 'recap-input.md' && paths.realFolder(path.dirname(input)) === dataDir) {
      fs.rmSync(paths.userPath(path.join(dataDir, 'recap-input.md')), { force: true });
    }
    if (saved === false) return fail("The recap wasn't saved: that call was deleted, or another call is in its folder now.", { meeting_id: id });
    if (!saved) return fail("The recap wasn't saved: another program is using the call's files. Try again in a moment.", { meeting_id: id });
    const file = path.join(paths.meetingDir(dataDir, id), 'summary.md');
    return print(`Saved: ${file}`, { ok: true, meeting_id: id, file });
  },

  async review() {
    const query = meetingQuery();
    const meeting = query ? pickMeeting(query) : null;
    const refresh = Boolean(opts.refresh);
    const open = !refresh && !opts['no-open'];
    if (!recorderRunsHere(dataDir) && (refresh || quitByUser(dataDir))) {
      // Respect Quit. Leave a durable refresh for the next recorder launch.
      const id = meeting || latestFinished();
      if (!id) return fail('No meetings recorded yet.');
      const file = path.join(paths.meetingDir(dataDir, id), 'info.json');
      const info = store.readJson(file);
      const held = uncertainPage(info);
      if (held) return fail(held.message, { ...held, meeting_id: id, opened: false });
      const link = pageBinding(path.dirname(file), id, info);
      if (link === store.READ_BUSY) return fail('Processing…', { meeting_id: id, opened: false });
      if (link.removed) return fail("This call's page is taken down", { meeting_id: id, opened: false });
      if (link.conflict) {
        if (!link.superseded && !link.invalid && !info.page_pending?.conflict && !(await markPage(id, file, info, { ...info.page_pending, conflict: true }))) {
          return fail('Processing…', { meeting_id: id, opened: false });
        }
        return fail(link.conflict.message, { ...link.conflict, meeting_id: id, opened: false });
      }
      const { url } = link;
      if (url && readOnlyPage(info)) return print(url, { ok: true, meeting_id: id, url, opened: false, skipped: true });
      if (refresh && !url && !info?.page_pending) return print('That meeting has no review page, so there was nothing to update.', { ok: true, skipped: true, meeting_id: id });
      if (info && !info.page_removed && info.export?.status === 'ready' && !info.page_pending && !(await markPage(id, file, info, {}))) {
        return fail('Processing…', { meeting_id: id, opened: false });
      }
      const message = info?.page_removed ? "This call's page is taken down" : 'The page will update when Call.md opens again.';
      return print([url, message].filter(Boolean).join('\n'), { ok: true, meeting_id: id, url, opened: false, message });
    }
    const r = await call('POST', '/review', { meeting, open, refresh }, 30_000, LEAVE_QUIT);
    if (r.ok === false) return fail(r.message || 'Could not open the page.', r);
    const line = r.url ? `Page of ${q(r.title)}: ${r.url}` : r.message || 'Processing…';
    return print([line, r.coach_review && `Coach: ${r.coach_review}`].filter(Boolean).join('\n'), r);
  },

  async watch() {
    const prompt = typeof opts.prompt === 'string' ? opts.prompt : words.join(' ');
    if (!prompt.trim()) return fail('Say what to watch for, for example: watch "flag every competitor mention".');
    const r = await call('POST', '/watch', { prompt, label: typeof opts.label === 'string' ? opts.label : undefined }, 60_000, RECORDING_ONLY);
    if (r.ok === false) return blocked(r) ? fail(creditMessage(r), r) : fail(r.message, r);
    return print(`Live agent ${r.watcher.id} ${q(r.watcher.label)} is watching both sides of the call. Alerts show on the floating controls and in this session.`, r);
  },

  async watchers() {
    const live = await liveRecorder(dataDir);
    const s = live ? live.status : null;
    const list = (s && s.meeting && s.meeting.watchers) || [];
    print(list.length ? list.map((w) => `${w.id}  ${q(w.label)}: ${q(w.prompt)}`).join('\n') : 'No live agents are running.', { watchers: list });
  },

  async unwatch() {
    const id = typeof opts.id === 'string' ? opts.id : words.join(' ');
    if (!id.trim()) return fail('Give the live agent id, for example: unwatch w1.');
    return result(await call('POST', '/unwatch', { id }, undefined, RECORDING_ONLY), `Stopped live agent ${id}.`);
  },

  async share() {
    const what = opts.what === undefined ? 'recording' : String(opts.what).toLowerCase();
    if (!['recording', 'transcript', 'page'].includes(what)) return fail('--what is recording, transcript or page.');
    const meeting = pickMeeting(meetingQuery());
    if (what === 'transcript') {
      // The files are on this computer: no recorder needed.
      const dir = paths.meetingDir(dataDir, meeting);
      const info = store.readJson(path.join(dir, 'info.json'), {}) || {};
      const files = { transcript_file: path.join(dir, 'transcript.md'), summary_file: path.join(dir, 'summary.md') };
      return print(`Transcript of ${q(info.title || meeting)}: ${files.transcript_file}\nSummary: ${files.summary_file}`, { ok: true, meeting_id: meeting, title: info.title, ...files });
    }
    const r = await call('POST', '/share', { meeting, what }, 60_000);
    if (blocked(r)) return fail(creditMessage(r), r);
    if (r.ok === false) return fail(r.message, r);
    if (what === 'page') return print(`Page of ${q(r.title)}: ${r.page.url}\n${r.access}`, r);
    return print(`Recording of ${q(r.title)}: ${r.recording.player_url}\n${r.access}\nTranscript file: ${r.transcript_file}`, r);
  },

  async unshare() {
    const meeting = pickMeeting(meetingQuery());
    const r = await call('POST', '/unshare', { meeting }, 60_000);
    if (r.ok === false) return fail(r.message, r);
    return print(`${r.message} (${q(r.title)})`, r);
  },

  async clip() {
    if (opts.start === undefined || opts.end === undefined) return fail('Give --start and --end as transcript times, for example --start 12:30 --end 14:10.');
    const s = T.parseClock(opts.start);
    const e = T.parseClock(opts.end);
    if (!Number.isFinite(s) || !Number.isFinite(e)) return fail('--start and --end are transcript times such as 12:30 or 1:02:05.');
    if (e <= s) return fail('--end must come after --start.');
    const meeting = pickMeeting(meetingQuery());
    // A clip of a mixed recording is rendered by VideoDB, and the recorder waits up to two minutes for it.
    const r = await call('POST', '/clip', { meeting, start: String(opts.start), end: String(opts.end), title: typeof opts.title === 'string' ? opts.title : undefined, makeAgain: opts['make-again'] }, 180_000);
    if (r.status === 'confirmation_required') return fail(`${r.message}\nTo confirm, add --make-again ${r.confirmation} to the same command.`, r);
    if (blocked(r)) return fail(creditMessage(r), r);
    if (r.ok === false) return fail(r.message, r);
    return print(`Clip ${r.start} to ${r.end}${r.title ? ` (${q(r.title)})` : ''}: ${r.player_url}\n${r.access}`, r);
  },

  meetings() {
    let limit = 20;
    if (opts.limit !== undefined) {
      limit = positiveInt(opts.limit);
      if (!limit) return fail(`--limit needs a number of meetings, such as --limit 10 (it got ${JSON.stringify(opts.limit)}).`);
    }
    const ids = paths.listMeetingIds(dataDir).slice(0, limit);
    if (!ids.length) return print(noMeetings(), { meetings: [] });
    const rows = ids.map((id) => {
      const dir = paths.meetingDir(dataDir, id);
      const info = store.readJson(path.join(dir, 'info.json'), {}) || {};
      const summary = store.readText(path.join(dir, 'summary.md'));
      return {
        id,
        title: info.title || id,
        started_at: info.started_at || null,
        duration: info.duration_sec ? T.formatDuration(info.duration_sec) : info.status === 'recording' ? 'recording' : '',
        recording: info.export && info.export.status === 'ready' ? info.export.player_url : null,
        recapped: Boolean(summary) && !summary.includes('Not written yet'),
        dir,
      };
    });
    const text = rows
      .map((r) => `${r.id}  ${q(r.title)}  ${r.started_at ? new Date(r.started_at).toLocaleString() : ''}  ${r.duration}${r.recording ? '  recording ready' : ''}${r.recapped ? '  recap written' : ''}`)
      .join('\n');
    print(`${text}\n\nIndex: ${L.index}`, { meetings: rows, index: L.index });
  },

  show() {
    const id = pickMeeting(meetingQuery());
    const dir = paths.meetingDir(dataDir, id);
    const files = ['transcript.md', 'summary.md', 'metrics.md', 'coach-review.md', 'events.jsonl', 'info.json'].filter((f) => fs.existsSync(paths.userPath(path.join(dir, f))));
    const info = store.readJson(path.join(dir, 'info.json'), {}) || {};
    // Showing a meeting is read-only. Sanitize only the returned snapshot.
    let message;
    if (info.shared_page) {
      const link = pageBinding(dir, id, info);
      message = link.conflict?.message;
      if (link.url) info.shared_page.url = link.url;
      else delete info.shared_page.url;
    }
    print(
      [`${q(info.title || id)} (${id})`, `Folder: ${dir}`, ...files.map((f) => `- ${path.join(dir, f)}`), info.export && info.export.player_url ? `Recording: ${info.export.player_url}` : '', message]
        .filter(Boolean)
        .join('\n'),
      { id, dir, files, info, message }
    );
  },

  async upcoming() {
    if (opts.set !== undefined) {
      const from = opts.set;
      const input = from === '-' ? null : path.resolve(from);
      let source;
      try {
        source = fs.readFileSync(input ?? 0, 'utf8');
      } catch (error) {
        return fail(`Could not read ${from === '-' ? 'the list from standard input' : from} (${error.code || error.message}).`);
      }
      let parsed;
      try {
        parsed = JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
      } catch {
        parsed = null;
      }
      const given = Array.isArray(parsed) ? parsed.length : parsed && Array.isArray(parsed.events) ? parsed.events.length : -1;
      if (given < 0) return fail('upcoming --set needs JSON: {"events":[{"id","title","start","end","link","attendees"}]} with ISO times.');
      const doc = schedule.upcomingDoc(parsed, { source: 'calendar' });
      const { events } = doc;
      store.writeJson(L.upcoming, doc);
      // The file the upcoming skill writes is used once, so the next refresh starts fresh.
      // Match the real data folder even through a link. Never follow a file link to decide what to delete.
      if (input && path.basename(input) === 'upcoming-input.json' && paths.realFolder(path.dirname(input)) === dataDir) {
        fs.rmSync(paths.userPath(path.join(dataDir, 'upcoming-input.json')), { force: true });
      }
      const endpoint = recorderEndpoint(dataDir);
      if (endpoint) await request(endpoint, 'POST', '/upcoming', {}, 5000).catch(() => null);
      const next = events.find((e) => Date.parse(e.start) > Date.now());
      const left = given - events.length;
      const reminders = reminderSettings();
      const lead = `${reminders.lead} minute${reminders.lead === 1 ? '' : 's'}`;
      return print(
        [
          events.length ? `Saved ${events.length} upcoming meeting${events.length === 1 ? '' : 's'}.` : 'Saved an empty list: there are no upcoming meetings to remind about.',
          left > 0 ? `Left out ${left}: all-day events, events that are already over, and events without a valid start and end.` : '',
          next ? `Next: ${q(next.title)} at ${new Date(next.start).toLocaleTimeString()}.` : '',
          events.length
            ? reminders.enabled
              ? `Call.md asks "Record it?" ${lead} before each one.`
              : 'Meeting reminders are off in Call.md Settings, so it will not ask before them.'
            : '',
        ]
          .filter(Boolean)
          .join(' '),
        { events, left_out: Math.max(0, left), reminders }
      );
    }
    const data = store.readJson(L.upcoming, null);
    const events = schedule.normalizeUpcoming(data || {});
    if (!events.length) return print(data ? 'No upcoming meetings saved.' : 'Upcoming meetings have not been loaded from the calendar yet.', { events: [], generated_at: data && data.generated_at });
    return print(events.map((e) => `${new Date(e.start).toLocaleString()}  ${q(e.title)}${e.link ? '  (video link)' : ''}`).join('\n'), { events, generated_at: data.generated_at });
  },

  /**
   * "Note in calendar invites" in Settings (Ask each time or Never), the line, and the calendar
   * event of the meeting being recorded, for the invite note rule in the call-md skill. Only reads
   * files: Claude makes the edit itself, with a calendar connector, after the user says yes.
   */
  'invite-note'() {
    const choice = inviteNoteChoice(dataDir);
    const line = consent.INVITE_NOTE;
    const setting = `Note in calendar invites: ${consent.INVITE_NOTE_LABELS[choice]} (Call.md Settings).`;
    const cur = currentMeeting();
    const event = cur ? calendarEventOf(cur) : null;
    const meeting = cur ? { meeting_id: cur.meeting_id, title: cur.title || null, calendar_event_id: event ? event.id : null } : null;
    const data = { invite_note: choice, line, meeting };
    if (choice === 'never') return print(`${setting} Do not offer to add a note to calendar invites.`, data);
    if (!cur) return print(`${setting} Nothing is recording, so there is no invite to add the line to.`, data);
    if (!event) return print(`${setting} The meeting being recorded, ${q(cur.title || cur.meeting_id)}, is not from the calendar, so there is no invite to add the line to.`, data);
    return print(
      `${setting} The meeting being recorded, ${q(cur.title || cur.meeting_id)}, is calendar event ${quoteText(event.id, 300)}. Ask the user first; with a yes, add this line to its invite once, with a calendar connector that is already connected: ${JSON.stringify(line)} Skip it if the description already has it, and change nothing else in the event.`,
      data
    );
  },

  follow() {
    const cur = currentMeeting();
    const who = followerHere();
    if (opts.always) {
      setFollow(dataDir, who, 'always');
      return print('This folder now follows every meeting: live transcript lines, nudges and alerts arrive in sessions started here. The unfollow command stops it.', { ok: true, mode: 'always', dir: who.dir });
    }
    setFollow(dataDir, who, 'meeting', cur ? cur.meeting_id : null, { next: !cur });
    return print(
      cur
        ? `This session now follows ${q(cur.title)}. New lines arrive about once a minute; the live command shows what was said so far.`
        : 'This session will follow the next meeting that starts.',
      { ok: true, mode: 'meeting', meeting_id: cur ? cur.meeting_id : null, dir: who.dir }
    );
  },

  unfollow() {
    const cur = currentMeeting();
    // An opt-out for the meeting being recorded (or the one that just ended) stops its feed here at once.
    const last = cur ? cur.meeting_id : paths.listMeetingIds(dataDir)[0] || null;
    setFollow(dataDir, followerHere(), null, last);
    return print(cur ? `This session stopped following ${q(cur.title)}. No more of its lines arrive here.` : 'This folder no longer follows meetings.', { ok: true, meeting_id: last });
  },

  async signin() {
    if (opts.key !== undefined) {
      // For testing only: a key read from standard input, so it never appears in a command line.
      if (opts.key !== '-') return fail('Never put a key on the command line. An API key is only for testing (signin --key - reads it from standard input); people sign in with VideoDB in Call.md, which opens the browser.');
      let key = '';
      try {
        key = fs.readFileSync(0, 'utf8').trim();
      } catch {
        key = '';
      }
      if (!key) return fail('No key arrived on standard input. An API key is only for testing; people sign in with VideoDB in Call.md, which opens the browser.');
      const r = await call('POST', '/signin', { api_key: key });
      if (r.ok === false) return fail(r.message, { ok: false });
      return print(`Signed in${r.email ? ` as ${r.email}` : ''}. The key is kept encrypted on this computer.`, { ok: true, email: r.email });
    }
    const r = await call('POST', '/signin', {});
    if (r.ok === false) return fail(`${r.message || 'Sign-in did not work.'} ${SIGNIN_FALLBACK}`, r);
    return print(
      r.status === 'signed_in' ? `Already signed in${r.email ? ` as ${r.email}` : ''}.` : `VideoDB is open in the browser for sign-in, with Google, GitHub or email. ${SIGNIN_FALLBACK}`,
      r
    );
  },

  async signout() {
    return result(await call('POST', '/signout', {}), 'Signed out of VideoDB on this computer.');
  },

  async ensure() {
    // --wait: until the install and the first start are done, up to about two minutes.
    const until = Date.now() + (opts.wait ? 110_000 : 0);
    for (let first = true; ; first = false) {
      const r = await ensureRecorder(dataDir, { retryInstall: first });
      if (r.state === 'running') return print('The recorder is running.', { state: r.state });
      if (!WAIT_STATES.includes(r.state)) return fail(r.message, { state: r.state }, 1);
      if (Date.now() >= until) {
        return fail(opts.wait ? `The recorder is still ${r.state === 'starting' ? 'starting' : 'installing'}. Run ensure --wait again in a minute.` : r.message, { state: r.state }, 3);
      }
      await sleep(5000);
    }
  },

  async doctor() {
    const checks = [];
    const add = (ok, label, detail) => checks.push({ ok, label, detail });
    const support = platformSupport();
    const node = nodeSupport();
    // The standalone app carries its own recorder, so the plugin installs and builds nothing, and
    // the Node.js that runs this command only has to run this command.
    const standalone = support.ok ? standaloneApp() : null;
    add(support.ok, 'Platform', `${process.platform}-${process.arch}${support.ok ? '' : `. ${support.message} Past meetings can still be read here.`}`);
    if (!standalone) add(node.ok, 'Node.js', node.ok ? node.version : node.message);
    const extra = {};
    if (standalone) {
      const started = await ensureRecorder(dataDir, {});
      add(true, 'Call.md app', `${standalone.app}${standalone.version ? `, version ${standalone.version}` : ''}, installed by the Call.md installer. It carries its own recorder, so this plugin installs nothing.`);
      const id = appIdentity(standalone.app);
      add(id.fixed, 'App identity', id.fixed ? 'fixed, so updates keep its permissions' : id.fingerprint ? `a fingerprint of this build, so macOS asks for its permissions again after each update. To get an app with a fixed identity, download it from ${DOWNLOAD_PAGE}` : `unknown: ${id.error || id.requirement}`);
      const live = started.state === 'running' ? started.endpoint : null;
      const behind = standaloneBehind(standalone, live && live.version);
      if (behind) add(false, 'Update', `the Call.md app (${behind}) is older than this plugin (${PLUGIN_VERSION}), so a newer command may not work yet. To update the app, ${UPDATE_HOW}.`);
      const quit = quitByUser(dataDir) && !live;
      add(Boolean(live), 'Recorder process', live ? `running, pid ${live.pid}${live.version ? `, version ${live.version}` : ''}` : quit ? 'not running, because it was quit from its menu' : started.message || 'not running');
      const launch = lastLaunch(dataDir);
      if (launch && launch.ok === false) add(false, 'Last start', launch.error || 'it did not open');
      const saved = store.readJson(L.state, {}) || {};
      add(Boolean(saved.signed_in), 'VideoDB account', saved.signed_in ? saved.account_email || 'signed in' : 'not signed in');
      if (saved.account) add(false, 'Credits', creditMessage(saved.account));
      if (saved.last_error) add(false, 'Last recording start', saved.last_error);
      Object.assign(extra, { standalone, identity: id, last_launch: launch, quit_by_user: quitByUser(dataDir), state: started.state });
    } else if (support.ok && node.ok) {
      // The rest can only be fixed where recording works. First the doctor tries to get the recorder
      // going: a failed install is tried again now, and a failed build of the macOS app at the next start.
      if (process.platform === 'darwin' && macAppState(dataDir).failed) forgetMacAppFailure(dataDir);
      const started = await ensureRecorder(dataDir, { retryInstall: true });
      const rt = runtimeState(dataDir);
      const inst = installStatus(dataDir);
      let install;
      // The capture program too: a release may pin its own (recorder/lib/release.json), and this is where to check it.
      if (rt.ready) install = `electron ${rt.marker.electron}, videodb ${rt.marker.videodb}${rt.marker.capture ? `, capture ${rt.marker.capture}` : ''}`;
      else if (inst.running || started.state === 'installing') install = `installing now${inst.step && inst.step !== 'starting' ? `, at the ${inst.step} step` : ''}. It takes a few minutes.`;
      else if (inst.failed) install = `failed${inst.step ? ` at the ${inst.step} step` : ''}: ${inst.error || 'unknown error'}${inst.hint ? `. ${inst.hint}` : ''}. Log: ${inst.log}`;
      else install = `not ready: ${rt.missing.join(', ')}`;
      add(rt.ready, 'Recorder install', install);
      if (!rt.ready && rt.missing.length && !rt.missing.includes('not installed')) add(false, 'Missing', rt.missing.join(', '));
      if (!rt.ready && inst.last_failure && inst.last_failure.error && !inst.failed) {
        add(false, 'Last failed try', `${inst.last_failure.error}${inst.last_failure.hint ? `. ${inst.last_failure.hint}` : ''}`);
      }
      if (process.platform === 'darwin') {
        const app = macAppState(dataDir, rt.dir);
        const fuses = Array.isArray(app.fuses) ? ` (fuses ${app.fuses.join(', ')})` : app.fuses ? ` (fuses ${app.fuses})` : '';
        let detail;
        if (app.usable && app.failed) detail = `${app.app}, an older build that stays, because updating it failed: ${app.error}.${app.hint ? ` ${app.hint}` : ''}${fuses}`;
        else if (app.usable) detail = `${app.app}${app.current ? '' : ', an older build that is rebuilt at the next start'}${fuses}`;
        else if (app.failed) detail = `could not be built: ${app.error}. ${app.hint || 'Until then Call.md runs from its older app, or as Electron.app.'}`;
        else if (app.exists && !app.ours) detail = `${app.app} belongs to another copy of Call.md (data in ${app.owner}). Uninstall one copy.`;
        else detail = `not built yet; it is built in ${path.dirname(app.app)} at the next start`;
        add(app.usable && !(typeof app.fuses === 'string'), 'Call.md app', detail);
        extra.app = app;
        if (app.usable) {
          const id = appIdentity(app.app);
          const identity = id.fixed
            ? 'fixed, so updates keep its permissions'
            : id.fingerprint
              ? 'a fingerprint of this build, so macOS asks for its permissions again after each update; the app is rebuilt with a fixed identity at the next start'
              : `unknown: ${id.error || id.requirement}`;
          add(id.fixed, 'App identity', identity);
          extra.identity = id;
        }
      }
      const live = started.state === 'running' ? started.endpoint : null;
      const quit = quitByUser(dataDir) && !live;
      add(Boolean(live), 'Recorder process', live ? `running, pid ${live.pid}${live.version ? `, version ${live.version}` : ''}` : quit ? 'not running, because it was quit from its menu' : started.message || 'not running');
      const launch = lastLaunch(dataDir);
      if (launch && launch.ok === false) add(false, 'Last start', launch.error || 'it did not open');
      else if (launch && process.platform === 'darwin' && launch.branded === false) add(false, 'Last start', `opened as ${launch.app ? path.basename(launch.app) : 'Electron.app'}${launch.brand_error ? `, because ${launch.brand_error}` : ''}`);
      const saved = store.readJson(L.state, {}) || {};
      add(Boolean(saved.signed_in), 'VideoDB account', saved.signed_in ? saved.account_email || 'signed in' : 'not signed in');
      if (saved.account) add(false, 'Credits', creditMessage(saved.account));
      if (saved.last_error) add(false, 'Last recording start', saved.last_error);
      Object.assign(extra, { install: inst, runtime: { ready: rt.ready, dir: rt.dir, missing: rt.missing, disk: rt.ready ? diskProblem(rt.dir) || 'ok' : null }, last_launch: launch, quit_by_user: quitByUser(dataDir), state: started.state });
    }
    add(true, 'Data folder', dataDir);
    add(true, 'Meetings folder', L.meetings);
    const lines = checks.map((c) => `${c.ok ? 'ok ' : 'fix'}  ${c.label}: ${c.detail}`);
    const logs = [installLogFile(dataDir), `${installLogFile(dataDir)}.1`, path.join(L.logs, 'boot.log'), L.log].filter((f) => fs.existsSync(paths.userPath(f)));
    if (logs.length) lines.push(`Logs: ${logs.join(', ')}`);
    print(lines.join('\n'), { checks, logs, supported: support.ok, platform: support, node, ...extra });
  },
};

// ------------------------------------------------------------------ main

export async function main(argv) {
  const parsed = parseArgs(argv);
  opts = parsed.opts || {};
  words = parsed.words || [];
  asJson = Boolean(opts.json);
  try {
    if (parsed.error) fail(parsed.error);
    dataDir = resolveDataDir(typeof opts.data === 'string' ? opts.data : undefined);
    L = paths.layout(dataDir);
    await commands[parsed.command]();
    return 0;
  } catch (error) {
    if (error instanceof Exit) return error.code;
    // Never a stack trace: one line that says what went wrong.
    print(`Call.md: ${error && error.message ? error.message : String(error)}`, { ok: false, message: String(error && error.message) });
    return 1;
  }
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
