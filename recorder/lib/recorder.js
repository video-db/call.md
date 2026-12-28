'use strict';

/**
 * The recording controller: start, pause, resume, stop, live agents, share
 * and clip. Electron-free; the UI, notifications, sign-in and the VideoDB
 * SDK are injected by main.js.
 *
 * The capture pipeline never depends on the live transcript or on the model:
 * if a websocket drops or transcription fails, the recording carries on.
 *
 * What the user asks for (paused, a side muted) counts at once. The capture
 * and the live transcript follow it one step at a time and read what is
 * wanted again after every step, so quick clicks end in the state asked for
 * last, and a side shown as muted is never captured.
 */

const fs = require('fs');
const { hash, randomUUID } = require('node:crypto');
const path = require('path');
const P = require('./paths');
const store = require('./store');
const { identity, pinWriting, sameWriting } = require('./writing-origin');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const Claim = require('./recording-owner');
const { CallLog, turn } = require('./call-log');
const { CallWrites } = require('./call-writes');
const Marks = require('./call-marks');
const { StateFile } = require('./state-file');
const { unfinished } = require('./call-files');
const { absent, readText } = require('./file-id');
const T = require('./transcript');
const S = require('./schedule');
const md = require('./export-md');
const credits = require('./credits');
const { NudgeEngine, computeMetrics, tipResolved, words } = require('./coach');
const AI = require('./coach-ai');
const SUMMARY = require('./summary-ai');
const { inviteeNames } = require('./invitees');
const summaryEngines = require('./summary-engines');
const claudeDirect = require('./claude-direct');
const SP = require('./speakers');
const { MeetingWatch } = require('./meeting-watch');
const R = require('./review');
const MIX = require('./mix');
const { ClipReceipt, SupersededClip, writeClipJson, activateClip, decideClip, reserveClip, clipHold, warnClip } = require('./clip-attempt');
const { MediaJob, MediaPaused, mediaOwner, savedAnswer } = require('./media-job');
const { VideoDB, closeSocket, terminate, watchSocket, isAuthError, isGoneError } = require('./videodb');
const { playable, playbackLinks } = require('./player');
const { AudioCapture, PermissionNeeded, MicUnavailable, CLIENT_NAME, SCREEN_OPTIONAL, platformSupport, windowSupport, WINDOW_RECORDING, withCapturePin } = require('./capture');
const { Delivery } = require('./delivery');
const ProgressDisplay = require('./progress-display'); // the number beside Processing: one rule for every surface
const { createCaptureLog } = require('./capture-log');
const { SERVERS } = require('./release');
const Pages = require('./pages');
const { CallDeletes, unknownMedia } = require('./call-delete');
const { callsOpenIn } = require('./settings');
const { LANGUAGES, toLanguageCode, transcriptOptions } = require('./languages');
const Picker = require('../ui/picker');
const { playerPlaceholder } = require('../ui/call-rail');
const { recordingsRoot, recordingBegan } = require('./recording-file');
const consent = require('./consent');
const { nonCallApp, knownCallApp } = require('./callcard');
const { deadline } = require('./deadline');

const SIDES = ['me', 'them'];
// A recorded window, while its video still runs: pause and resume include it ("screen"); mute never does.
const SCREEN_LIVE = new Set(['recording', 'minimized', 'hidden', 'away']); // away: minimized or hidden, the binary did not say which
const STALE_ASKS = 3; // a window gone between the pick and the switch: the picker asks again at most this often
const KINDS = ['session', 'me', 'them']; // one live connection for the capture session's events, one per side's transcript

const TICK_MS = 5_000;
const COACH_EVERY_MS = 15_000;
const EXPORT_STALE_MS = 24 * 60 * 60 * 1000;
const SILENT_SEC = 0.5; // a file with less recorded sound than this has none: a mute and the capture's end are never noted at the same instant
const MIX_PAST_MS = 7 * 24 * 60 * 60 * 1000; // at launch, meetings this recent without a recording link get the mixed recording
const MIX_TRACK_ERRORS = 5; // a stream whose export keeps failing is left out of the mix after this many tries
const MIX_RENDER_TRIES = 2; // a mix render that fails is tried once more
const STATUS_BACKOFF_MS = [30_000, 120_000, 600_000];
const SAVE_VIDEO_TRIES = 2; // saving the mixed recording as a video is tried once more when a step fails
const FOLLOW_NEXT_MS = 24 * 60 * 60 * 1000; // `follow` with no meeting running waits this long for the next one
const FOLLOW_START_MS = 10 * 60 * 1000; // a `start` entry that never got its meeting is dropped after this
const SILENCE_HINT_MS = 75_000; // no transcript at all this long into a recording: say so on the controls
const AI_TIP_EVERY_MS = 150_000; // the AI coach looks at the call at most every two and a half minutes
const AI_TIP_MIN_WORDS = 60; // and only when enough was said in the last five minutes
const AI_TIP_TIMEOUT_MS = 30_000; // a tip that takes longer is no longer timely
const AI_TIP_BACKOFF_MS = 300_000; // after a failed call, wait five minutes
const AI_REVIEW_TIMEOUT_MS = 180_000;
const SMALLER_MODEL = 'basic'; // writes when VideoDB refuses the larger one
/** The summary from the person's Claude Code (lib/claude-direct.js): { ok, text } or { ok: false, reason }. */
function claudeText(prompt, log, canSend) {
  const agent = claudeDirect.agentFor();
  return claudeDirect.complete({ agent, prompt, log, canSend, kill: (c) => require('./meetings-job').killTree(c) });
}
const COACH_PENDING_MAX_MS = 10 * 60 * 1000; // a review "being written" longer than this was interrupted
const LIVE_GAP_MIN_MS = 3000; // a side whose live lines were away for less than this missed nothing worth noting
const LIVE_LOST_MS = 10_000; // the capture says LIVE_UNAVAILABLE after this long without VideoDB's confirmation
const MISSED_WAIT_MS = 90 * 1000; // a summary waits this long after Stop, at most, for the lines the live transcript missed
const STORED_WAIT_MS = 10 * 1000; // and this long, at most, for the lines VideoDB stored (readStoredLines)
const HEAD_FILL_WAIT_MS = 60 * 1000; // a resumed summary waits this long, at most, for the call's first seconds to be filled in
const RESUME_WRITING_MAX_MS = 7 * 24 * 60 * 60 * 1000; // at launch, a summary or review cut short in a call this recent is written again
const OWED_MAX_MS = 30 * 24 * 60 * 60 * 1000; // what a call is still owed is forgotten after this
/** Seconds spoken by each side in transcript segments: { me, them }. */
/**
 * The Saved card's line after Stop: "<title>, <length> · <who was heard>". Who was heard is honest: a count of people
 * when speaker names give one ("3 people heard"), else "both sides heard", or the side that produced no words.
 */
function savedLine(m, durationSec) {
  const sec = Math.max(0, Number(durationSec) || 0);
  const length = sec < 60 ? `${Math.max(1, Math.round(sec))} s` : `${Math.round(sec / 60)} min`;
  const segs = m.segments || [];
  const me = segs.some((s) => s.src === 'me');
  const them = segs.some((s) => s.src === 'them');
  let heard = 'nothing heard';
  if (me && them) {
    heard = 'both sides heard';
    // Speaker letters start again with each run of their transcript: a count holds when every person is named, or
    // when they all come from one run.
    const people = (m.people && m.people.byKey) || {};
    const keys = [...new Set(segs.filter((s) => s.src === 'them' && s.who).map((s) => s.who))];
    const named = (k) => Boolean(people[k] && people[k].name);
    const oneRun = new Set(keys.map((k) => parseInt(k, 10))).size <= 1;
    if (keys.length && (oneRun || keys.every(named))) {
      const count = new Set(keys.map((k) => (named(k) ? `name:${people[k].name.trim().toLowerCase()}` : k))).size + 1;
      if (count >= 2) heard = `${count} people heard`;
    }
  } else if (me) heard = "their side wasn't heard";
  else if (them) heard = "your side wasn't heard";
  return `${clean(m.title, 60) || 'Your call'}, ${length} · ${heard}`;
}

function speechOf(segments) {
  const out = { me: 0, them: 0 };
  for (const s of segments || []) if (s && (s.src === 'me' || s.src === 'them')) out[s.src] += Math.max(0, s.end - s.start);
  return out;
}
const TRANSCRIPT_RETRIES = 3;
const CAPTURE_RESTARTS = 2; // a capture process that dies is started again at most this often per meeting
const CREDIT_CHECK_MS = 10_000;
const CREDIT_BALANCE_MS = 60_000; // the app window's balance is read at most once a minute
const REVIEW_EXPORT_CHECK_MS = 8_000;
const REVIEW_HELD_MS = 300; // opening a call never waits long for its events.jsonl or an open page file
const REVIEW_FIRST_READ_MS = 8_000; // opening a call whose info.json another program holds waits this long for it
// What the outcome of a recording is decided from: a save that found one of these changed is worked out again.
const OUTCOME = { writer: 'export', requires: ['status', 'export', 'media_owner', 'media_pending', 'page_removed'] };
// The same for what a recording file changes, with whether the call waits for one.
const FILE_CLAIM = { writer: 'delivery', requires: [...OUTCOME.requires, 'capture_local', 'capture_unsure'], tries: 1 };
// And what the video's name and label are decided from.
const LABEL = { writer: 'label', requires: ['title', 'title_revision', 'export', 'media_owner', 'label'] };
const QUIT_LOG_FLUSH_MS = 2_000;
const MARKS_SAY_MS = 1_000; // Stop's message waits this long at most to know whether the call's marks were kept
const FORGET_WAIT_MS = 5_000; // a Delete waits this long for state.json without the call
const FORGET_RETRY_MS = 250;
const QUIT_LAST_MS = 1_500; // kept at Quit for what comes after the calls' files
const OUTCOME_WAIT_MS = 60_000; // events.jsonl and summary.md held by another program when a recording is ready or failed
const SHARE_EXPORT_CHECK_MS = 20_000; // share and clip wait this long for a look at the recording, then say it is not ready
const DELIVERY_WAIT_MS = R.DELIVERY_WAIT_MS; // a recording file on its way to VideoDB is waited for this long (the capture program tries for a day)
const SENDER_START_MS = 30_000; // a capture process started only to send files must answer by then
const QUIT_FILE_WAIT_MS = 10_000; // at quit, a recording file that is being closed gets this long
const SESSION_SCAN = 60; // meetings looked through to find the one a capture session belongs to

/** Waits and limits; tests pass shorter ones as deps.timing. */
const TIMING = Object.freeze({
  transcriptSettleMs: 1500, // after unmuting or resuming, let the audio reach VideoDB before transcribing again
  finalLinesMs: 2500, // at stop, wait at most this long for the words VideoDB is still finishing
  finalMinMs: 600, // and at least this long, for a last line already on its way
  socketCloseMs: 3000,
  wsConnectMs: 15000,
  requestMs: 15000, // each VideoDB request a start makes; the SDK's own limit is a minute
  captureStartMs: 20000, // the capture program's start command (capture.js START_TIMEOUT_MS)
  warmKeepMs: 10000, // a warm-up the start did not take this long after the count-in reached zero is closed
  warmMaxMs: 30000, // and any warm-up this long after it began
  reconnectMs: [1000, 2000, 4000, 8000, 15000], // then every reconnectEveryMs, for as long as the meeting runs
  reconnectEveryMs: 30000,
  lateLiveMs: 30000, // recorded this long without a sign of the live transcript: said once
  downNoticeMs: 20000, // the user hears about a live transcript that stays down this long
  silentSocketMs: 4 * 60_000, // without ping support: no message at all this long while a side is heard means the connection is dead
  pingEveryMs: 15000,
  pingDeadMs: 45000,
  captureRestartMs: 1000,
  fileBeginMs: 6000, // a recording whose file has not begun by then is said not to be recorded (recording-file.js)
  fileLookMs: 250, // how often its folder is looked at until it has begun
  fileMissingLookMs: 1000, // and how often once that was said
  fileLastLookMs: 1000, // the last look, at Stop, holds it up no longer than this
  fileRestMs: 10_000, // and once a minute has passed with nothing to go by (paused, or a folder that can't be read)
  captureCommandMs: 10000,
  listerKeepMs: 90_000, // the capture process that listed windows and displays stays this long for the next click (as Record.md keeps one)
  captureStopWaitMs: 1500, // at stop, the transcript is finished once the capture stopped, or after this
  captureStopCapMs: 6000, // and a capture still not stopped after this is ended
  languageStartMs: 15000, // a transcript request with a language that takes longer is tried again
  transcriptStartWaitMs: 30000, // a started transcript that never says transcript_started is started again (the pro model has done this)
  transcriptRestarts: 3, // at most this many times per side and meeting
  summaryRetryMs: 5000, // a summary VideoDB couldn't write is asked for once more after this
  storedQuietMs: 60_000, // a side with no live words for this long: VideoDB is asked whether it has lines the app lacks
  storedAskMs: 120_000, // and again this often while it stays quiet
  storedSureMs: 10_000, // lines the app lacks may be just arriving: they count when they are still missing after this
  storedEveryMs: 12_000, // a side whose live lines stopped: its stored lines are read this often
  storedSlowAfterMs: 5 * 60_000, // one that said nothing for this long,
  storedSlowMs: 30_000, // only this often
  storedErrorMaxMs: 120_000, // after errors the wait doubles, up to this
  storedSpreadMs: 3000, // every wait is up to this much longer, so that many apps don't ask in step
  storedTriesMs: [1000, 5000, 15000, 45000], // after Stop, VideoDB's stored lines are asked for after these waits
  muteEdgeMs: 1500, // a stored line that begins and ends this soon after a mute or a pause may have been said before it (saidWhileMuted)
  storedOfflineMs: 30000, // without internet it is asked again after this, and that is no try
  storedHeldMs: [500, 1000, 2000, 3000], // a file of the call that another program holds is tried again after these waits, then every last one
  sessionCheckMs: 30000,
  oneSidedMs: 3 * 60_000,
  recoveredFlashMs: 3000, // the controls may still be loading when a recovered meeting is announced
  streamSettleMs: 30000, // with only one audio stream open, wait this long for the other before starting
  streamPollMs: 2000,
  livePollMs: 500, // while waiting for recording-live: how often to check the meeting is still on
  streamWaitMs: 5 * 60_000,
  streamAgainMs: [30_000, 60_000, 120_000, 240_000], // no streams came: they are asked for again after these waits, then every last one, until Stop
  lateStreamPollMs: 10000, // a stream that opens late is looked for this often, for lateStreamWaitMs
  lateStreamWaitMs: 5 * 60_000,
  exportFastMs: 5000, // the recording link: checked every 5 s for two minutes, then every 30 s up to an hour
  exportSlowMs: 30000,
  exportGiveUpMs: R.RECORDING_WAIT_MS, // as long as the review page waits for the recording
  mixRenderWaitMs: R.RENDER_WAIT_MS, // but never while the mixed recording renders, for up to two hours
  saveVideoWaitMs: R.RENDER_WAIT_MS, // and saving that recording as a video in the account is followed for as long
  clipWaitMs: 120_000, // a clip of a mixed recording is waited for this long, then the reply says it is still being made
  clipPollMs: 3000,
  sleepSettleMs: 30_000, // a tick this long after "going to sleep" means the wake was missed
  windowAnswerMs: 30_000, // "The window closed" unanswered this long: it goes, as Keep audio only (the slashed screen button says so)
  windowPickMs: 2 * 60_000, // the window picker unanswered this long: a start goes ahead with audio only, any other pick is left as it was
  labelRetryMs: [5000, 15000, 45000],
  quietLineMs: 10_000, // nothing happened for this long: a line says so (noteQuiet)
  eventRetryMs: 1000, // events.jsonl held by another program, or a full disk: the events kept in memory are tried again this often
  nameWaitMs: 3000, // a name given while the call's record is held is tried again for this long before it counts as failed
  eventStopMs: [100, 200, 400, 800], // and after these waits at Stop, before the call is finished
  tellWaitsMs: 15_000, // after Stop, the person hears that the drive doesn't answer
  quitRetryMs: 250, // and this often at Quit
  marksWaitMs: 300, // Stop's last lines wait longer than this: what the next launch has to know of them is kept (call-marks.js)
  finishWaitMs: 5000, // Stop waits this long for the call's files; after that they are finished in the background
  recoveredTogetherMs: 500, // recordings saved within this time of each other are said in one line
  heldAgainMs: 5 * 60_000, // a call somebody may still record is looked at again this often
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Waits are timed on a clock that never jumps, so a wall clock set back cannot stretch them.
const mono = () => performance.now();
const tickOver = () => new Promise((resolve) => setImmediate(resolve));
/** Lets a capture command just given go out before anything is written to a file. */
const commandOut = () => new Promise((resolve) => setImmediate(resolve));

/** Rejects when a promise takes longer than ms. */
// A local step that had to wait answers later; one that did not goes on at once.
const after = (value, next) => value instanceof Promise ? value.then(next) : next(value);
/** Runs a local step on the call origin was made for, again while its files are held. Null when the call was replaced. */
const commitTo = ({ file, read }, write, cancelled) => store.withInfo(file, info => {
  if (!info) return null;
  try {
    return write(info);
  } catch (error) {
    if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
    throw error;
  }
}, { read, cancelled });
/** The saved call, to write from. Throws while its transcript is held: read as empty, it would say nobody spoke. */
const savedCall = (dir, info) => R.buildReview(R.loadMeeting(dir, info, { strict: true }));
const withTimeout = (promise, ms, what) => deadline(promise, ms, `${what} took longer than ${Math.round(ms / 1000)} s.`);

const clean = (s, max = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const hhmm = (d) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const who = (side) => (side === 'me' ? 'your microphone' : "the computer's audio");
/** The line on the controls for a call recorded without one side, its macOS permission being off. */
const MIC_FAILED_TEXT = 'The microphone couldn’t start. Only their side is recording.';
const SIDE_MISSING_TEXT = Object.freeze({
  me: 'Only their side is recording.',
  them: 'Only your side is recording.',
});
const NOT_RECORDED_TEXT = "Picture and sound aren't being recorded. Stop and record again.";

/** What the app knows of a side's lines at VideoDB during a call (watchStored). */
const storedState = () => ({
  fetching: false, // live lines stopped: the stored ones are read instead
  last: false, // live lines come again: one more read, for what was stored in between
  since: 0, // when fetching began: live words said after it prove that lines come again
  heardAt: null, // the last sign of live lines, or since when the side is wanted
  wantedAt: null, // since the side was unmuted or the recording resumed, until live lines are proven
  lastEnd: 0, // the end of the newest line kept, live or stored (epoch ms)
  liveEnd: 0, // the end of the newest live line
  mark: 0, // fetching: everything stored up to here is known
  newAt: 0, // when a read last brought something
  suspect: new Set(), // lines missing at the last look
  leftOut: new Set(), // when lines said while muted or paused began: they are never added (withoutMuted)
  nextAt: 0,
  startAt: 0, // the next question about a transcript that never said it started
  asked: false, // that question got no answer once
  errors: 0,
  busy: false,
  noCredit: false, // a start was refused for lack of credit, or by the plan's limit ('plan')
  told: false, // the controls said that the transcript did not come back
});
/** Answers of a step that stay the same for this launch. */
const NOT_NOW = new Set(['ESTUCK', 'ECLOSED', 'EDAMAGED', 'EINVAL']);
/** Whether VideoDB's stored lines of a call are still to be read: until then nothing is taken from the recording. */
const storedOpen = (info) => info?.stored_lines?.status === 'pending';
/** Whether VideoDB answered at all, if only with an error. Without internet, or after a timeout, it did not. */
const answered = (error) => Boolean(error && (error.answered || (error.response && error.response.status) || error.status || error.data));
/** Lets everything else that waits have its turn. */
const breathe = () => new Promise((resolve) => setImmediate(resolve));
/** A call whose file failed, after the reason it stopped or its name. Only a call with a line has a transcript to keep. */
const failedText = (hasLines) => `Couldn't process the recording.${hasLines ? ' The transcript is kept.' : ''}`;
const sentence = (s) => {
  const t = clean(s, 300).replace(/[.!\s]+$/, '');
  return t ? `${t}.` : '';
};

/** "10:30 AM" today, "Oct 30, 10:30 AM" on another day. */
function whenLabel(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return 'earlier';
  const today = new Date().toDateString() === d.toDateString();
  return today ? hhmm(d) : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${hhmm(d)}`;
}

function labelFrom(prompt) {
  const words = clean(prompt, 80)
    .replace(/^(please\s+)?(flag|tell me|alert me|let me know|notify me|watch for|catch)\s+(when(ever)?\s+|every\s+|each\s+|any\s+|about\s+)?/i, '')
    .split(' ')
    .slice(0, 6)
    .join(' ');
  return words || 'Live agent';
}

const cancelledError = () => Object.assign(new Error('Recording cancelled.'), { code: 'cancelled' });

/**
 * A start that Stop, Quit or a failed capture session can call off. race()
 * settles with a promise, or rejects as soon as the start is cancelled.
 */
function startToken() {
  const listeners = new Set();
  const token = {
    cancelled: false,
    reason: null,
    error: null,
    cancel(reason, error = null) {
      if (token.cancelled) return;
      token.cancelled = true;
      token.reason = reason;
      token.error = error;
      for (const f of [...listeners]) f();
    },
    /** Calls f once when the start is called off; returns the way to stop listening. */
    onCancel(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    race(promise) {
      if (token.cancelled) return Promise.reject(cancelledError());
      let off;
      const stop = new Promise((_, reject) => {
        off = () => reject(cancelledError());
        listeners.add(off);
      });
      return Promise.race([promise, stop]).finally(() => listeners.delete(off));
    },
  };
  return token;
}

/** A start failure in words anyone can follow; the detail stays in the log. */
function plainStartError(error) {
  const message = String((error && error.message) || error || '').trim();
  const code = error && error.code;
  if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EDQUOT'].includes(code)) {
    const root = P.meetingsRoot();
    const where = typeof (error && error.path) === 'string' ? path.resolve(error.path) : '';
    if (where === root || where.startsWith(`${root}${path.sep}`)) {
      let isFile = false;
      try {
        isFile = !fs.statSync(root).isDirectory();
      } catch {
        // not there yet
      }
      if (isFile) return `Call.md saves meetings in a folder at ${root}, and a file has that name. Rename or move the file, then record again.`;
      return `Call.md could not save the meeting in ${root}. Check that the disk has free space and that the folder can be written to, then try again.`;
    }
    return 'Call.md could not save files in its data folder. Check that the disk has free space, then try again.';
  }
  if (isAuthError(error)) return 'VideoDB did not accept the sign-in. Sign in again, then try again.';
  if (code === 'timeout' || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|socket hang up|fetch failed|network|Request failed/i.test(message)) {
    return 'Could not reach VideoDB. Check the internet connection, then try again.';
  }
  // VideoDB's own refusal (the capture program passes the server's reply on: "Internal error: Server error:
  // Status: 403 …"): one plain sentence, never the server's text.
  // A device on this computer that failed is not VideoDB refusing: say which, in its own words.
  if (/microphone capture|failed to start microphone|no (audio )?input device/i.test(message)) {
    return 'Call.md could not start the microphone. Check that one is connected and allowed, then try again.';
  }
  // The computer's own sound could not start (no playback device, a driver): a device here, not VideoDB.
  if (/system audio capture|failed to start audio recording|no (audio )?output device/i.test(message)) {
    return "Call.md couldn't record the computer's sound. Check that a speaker or headset is connected, then try again.";
  }
  // A capture session started twice: Call.md's own retry, not VideoDB refusing the person.
  if (/session cannot be restarted/i.test(message)) return 'The recording could not start. Try again.';
  // "Internal error" alone is the capture program's own (a device, a driver); only with a server's reply is it VideoDB's.
  if (/Server error|Request timeout|Status: \d{3}|Error 4\d\d\b|Unauthorized access|Forbidden|"error_code"|token issuance/i.test(message)) {
    return 'VideoDB did not accept this recording. Try again; if it keeps happening, sign out and in again.';
  }
  return message || 'Recording could not start.';
}

/** Where a start came from, as the analytics catalogue names it (lib/analytics.js). */
function startSource(source) {
  return typeof source === 'string' ? source.replace(/-/g, '_') : 'other';
}

/** A start's failure as a code for analytics, never its message: the same cases as plainStartError above. */
function startErrorCode(error) {
  const message = String((error && error.message) || error || '');
  const code = error && error.code;
  if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EDQUOT'].includes(code)) return 'disk';
  if (isAuthError(error)) return 'auth';
  if (code === 'timeout' || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|socket hang up|fetch failed|network|Request failed/i.test(message)) return 'network';
  if (/microphone capture|failed to start microphone|no (audio )?input device/i.test(message)) return 'microphone';
  if (/system audio capture|failed to start audio recording|no (audio )?output device/i.test(message)) return 'system_audio';
  if (/session cannot be restarted/i.test(message)) return 'session_restart';
  if (/Server error|Request timeout|Status: \d{3}|Error 4\d\d\b|Unauthorized access|Forbidden|"error_code"|token issuance/i.test(message)) return 'videodb_refused';
  if (/not fully installed/i.test(message)) return 'not_installed';
  return 'other';
}

/**
 * A start failure that may pass by itself: a step that took too long, a network error, or a VideoDB server
 * error (5xx, or the capture program's "Request timeout" and "Status: 5xx"). VideoDB's refusals, the sign-in,
 * credits, permissions, the disk and another recorder are not: trying again would say the same.
 */
function passingStartError(error) {
  if (!error || isAuthError(error)) return false;
  if (error.code === 'timeout') return true;
  // A stop that reached the start is a Stop, never a failure to try again.
  if (error.code === 'cancelled' || error.code === 'CAPTURE_INTERRUPTED' || /CAPTURE_INTERRUPTED/.test(String(error.message || ''))) return false;
  if (typeof error.code === 'string' && /^(permission_needed|cancelled|insufficient_credit|usage_limit_reached)$/.test(error.code)) return false;
  const status = Number((error.response && error.response.status) || error.status) || 0;
  if (status) return status >= 500 && status < 600;
  const message = String(error.message || error);
  if (/INSUFFICIENT_STORAGE|INSUFFICIENT_BATTERY|RECORDING_STATE_ERROR|storage is full|disk space|battery is too low|NATIVE_START_FAILED|can't see that window|can't save to this disk|permission/i.test(message)) return false;
  return /NETWORK_ERROR|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed|network|request failed|request timeout|timed out|timeout of \d+ms|Status: 5\d\d|Error 5\d\d|live connection/i.test(message);
}

/** A window answered in the picker during a first try is used by the second, which does not ask again. */
function choiceKept(opts, m) {
  if (!m || !m.askedAtStart) return opts;
  if (!m.window) return { ...opts, window: false };
  return { ...opts, window: undefined, chosen: { app: m.window.app, bundleId: m.window.bundleId, title: m.window.title } };
}

/** Why a recording that was to include a window records audio only (meeting.screen.note), one sentence each. */
const AUDIO_ONLY_TEXT = Object.freeze({
  not_shipped: 'Audio only in this version.',
  platform: 'Recording a window is macOS only. Audio only.',
  old_binary: "This recorder can't record a window yet. Audio only.",
  error: "Couldn't list the windows. Audio only.",
  timeout: 'No window chosen. Audio only.',
  failed: "Couldn't record that window. Audio only.",
});

/**
 * The note for a recording with no video to put a window in (it started
 * without one, with a capture program that can't add one mid-call). The one
 * path that waits for the binary: canPickDuringCall() decides it.
 */
const ADD_LATER_TEXT = 'Turn on the screen before you start recording. Adding it during a call is coming.';
// What a recording records when nothing else was chosen (main.js passes screenDefault 'display'): the main display.
const DEFAULT_DISPLAY = Object.freeze({ app: 'Display 1', bundleId: '', title: '', display: Object.freeze({ id: null, name: 'Main display', index: 1, main: true }) });
// "Meeting at 7:38 PM" (as hhmm writes it, its space often a narrow one) or "Meeting at 19:38".
const MEETING_AT = /^Meeting at (\d{1,2}[:.]\d{2}(?:\s?[AaPp]\.?\s?[Mm]\.?)?)$/;
/** The day a call started, in the person's own date format (locale: undefined is this computer's), or null. */
function callDay(info, locale) {
  const started = info && info.started_at ? new Date(info.started_at) : null;
  if (!started || Number.isNaN(started.getTime())) return null;
  try {
    return started.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return started.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }
}
/**
 * The name a recording gets in VideoDB, with its date so that Claude, ChatGPT and the person can tell calls apart:
 * "Meeting at 7:38 PM" becomes "Meeting on 9 Dec 2026 at 7:38 PM", and a named call "Acme pricing · 9 Dec 2026".
 * At most 200 characters, the date always kept.
 */
function videoName(info, { locale } = {}) {
  const title = String((info && info.title) || '').replace(/\s+/g, ' ').trim();
  const day = callDay(info, locale);
  if (!title) return day ? `Meeting on ${day}` : 'Meeting';
  if (!day) return title.slice(0, 200);
  const m = MEETING_AT.exec(title);
  if (m) return `Meeting on ${day} at ${m[1]}`;
  if (title.includes(day)) return title.slice(0, 200);
  const tail = ` · ${day}`;
  return `${title.slice(0, 200 - tail.length).trimEnd()}${tail}`;
}
/** The names earlier versions gave a call's video, so a name still one of them is Call.md's, not the person's. */
function earlierVideoNames(info) {
  const out = new Set();
  const day = callDay(info, 'en-GB');
  for (const t of [info && info.title, info && info.title_was]) {
    const title = String(t || '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    out.add(title);
    const m = /^Meeting at (\d{1,2}:\d{2})$/.exec(title);
    if (m && day) out.add(`Meeting on ${day} at ${m[1]}`);
  }
  if (day) out.add(`Meeting on ${day}`);
  out.add('Meeting');
  if (info && info.label && typeof info.label.name === 'string') out.add(info.label.name);
  return out;
}
// Video names with dates (videoName): label.v below this has an older name, renamed once (renameOldVideos).
const VIDEO_NAMES_V = 2;

function videoMetadata(info) {
  if (!info || typeof info !== 'object') return null;
  const meta = {};
  if (typeof info.capture_session_id === 'string' && info.capture_session_id) meta.capture_session_id = info.capture_session_id;
  if (typeof info.started_at === 'string' && info.started_at) meta.recording_started_at = info.started_at;
  return Object.keys(meta).length ? meta : null;
}

function isRetryableRenameError(error) {
  if (!error || error instanceof MediaPaused || credits.asInsufficientCredit(error) || isGoneError(error)) return false;
  const status = Number((error.response && error.response.status) || error.status || error.statusCode);
  if (status >= 400 && status < 500 && ![401, 408, 409, 425, 429].includes(status)) return false;
  return true;
}

const STILL_SAVING = 'The last recording is still being saved. Try again in a few seconds.';
// Its time is up and nobody can say whether its file is closed: only a new capture process helps, and that ends the one closing it.
const STILL_SAVING_REOPEN = 'The last recording is still saving. To record now, quit and reopen Call.md. That may cut it short.';
const NEXT_BOTH_OFF = 'Turn on the microphone or the computer audio to record.';

const DISPLAY_FIXED_TEXT = 'The display stays until the call ends. Change it before the next one.';

/** What the controls say when the recorded window changes. app: the app's name; a window title never appears. */
function windowText(app, what) {
  const name = clean(app, 60) || 'that app';
  switch (what) {
    case 'now':
      return `Recording the ${name} window.`;
    case 'off':
      return 'The screen is off. Audio keeps recording.';
    case 'away':
      return `${name} is minimized or hidden. The video shows a gray card until it's back.`;
    case 'reattached':
      return `Back on the ${name} window. A few seconds may be missing.`;
    case 'minimized':
      return `${name} is minimized. The video shows a gray card until it's back.`;
    case 'hidden':
      return `${name} is hidden. The video shows a gray card until it's back.`;
    case 'back':
      return `${name} is back.`;
    case 'closed':
      return `The ${name} window closed. Audio keeps recording.`;
    case 'failed':
      return `Call.md could not record the ${name} window. Audio keeps recording.`;
    case 'lost':
      return `The capture stopped for a moment and is running again. The ${name} window closed, so the recording goes on with audio only.`;
    default:
      return '';
  }
}

/** True when VideoDB could not be reached at all (no network, a timeout), as opposed to an answer that says no. */
function unreachable(error) {
  if (!error || error.response) return false;
  const message = String(error.message || error);
  const cause = String((error.cause && (error.cause.message || error.cause)) || '');
  return error.code === 'timeout' || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|socket hang up|fetch failed|network|Request failed/i.test(`${message} ${cause}`);
}

function clipUnavailable(pending = false) {
  return pending
    ? { ok: false, status: 'pending', message: "The clip isn't ready yet. Ask again in a moment." }
    : { ok: false, status: 'failed', message: 'VideoDB could not make the clip. Try again.' };
}

// Only a refusal or failure before connecting establishes that a write
// did not run. A lost response can represent a completed, billable request.
function refusedMediaWrite(error) {
  if (error.unknownOutcome) return false;
  if (isAuthError(error) || [400, 402, 403, 404, 422, 429].includes(Number(error.response?.status))) return true;
  return /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED)\b/.test([error.code, error.cause?.code, error.cause].join(' '));
}

// Derive the gate from the meeting marker and export, independent of workers and polling intervals.
function pendingPhase(info) {
  if (info.status === 'recording') return 'saving';
  if (!info.media_owner || (info.export?.status_check && !playable(info.export))) return null;
  const exp = info.export;
  if (playable(exp)) return Pages.needsRecordingUpdate(info) ? 'page' : null;
  if (exp?.status === 'failed') return null;
  if (exp?.stage === 'delivering' && !exp.delivery?.uploaded) return 'delivery';
  if (exp?.status === 'pending' || (exp?.status === 'ready' && (exp.video_id || info.capture_session_id || exp.stream_url)) || info.status === 'processing') return 'export';
  return null;
}

/** Whether a recording was made, or is being made, from the call's streams at VideoDB. */
const madeFromStreams = (exp) => Boolean(exp && (exp.video_id || (exp.stage && exp.stage !== 'exporting') || exp.render || exp.result ||
  (exp.tracks || []).some((t) => t.job_url || t.asset_id || t.state === 'ready')));

/**
 * A call that failed on its streams alone: they had no sound, or did not come in time. A mix that ran out of time in an
 * earlier version left no word of what it had asked VideoDB for (no resume), so that one is not known to be alone.
 */
const streamsGaveUp = (exp) => exp?.status === 'failed' && exp.source !== 'file' &&
  (exp.reason === 'no_audio' || (exp.reason === 'timeout' && (exp.source !== 'mix' || Boolean(exp.resume))));

class Recorder {
  /**
   * deps: dataDir, sdk, CaptureClient, auth, getSettings, patchSettings, log,
   *       ui { state(snapshot), pill(pill|null), flash(text), caption(c), lateLines(lines) }, notify({title, body, onClick}),
   *       openExternal(url), openReview(url, { background }), fetch, platform, arch, timing
   */
  constructor(deps) {
    this.d = deps;
    this.t = { ...TIMING, ...(deps.timing || {}) };
    if (deps.transcriptSettleMs !== undefined) this.t.transcriptSettleMs = deps.transcriptSettleMs;
    this.paths = P.layout(deps.dataDir);
    this.callWrites = deps.callWrites; // main.js gives the one with a thread
    this.stateWrites = deps.stateFile; // the same
    this.savedLast = undefined; // the last call in state.json, once it has been read
    this.status = 'idle';
    this.m = null;
    this.account = null;
    this.lastError = null;
    this.startPromise = null;
    this.pending = null; // the start in progress, which Stop can call off
    this.picker = null; // the window picker on the controls, while it waits for an answer
    this.next = null; // the window picked with the screen icon before a recording: { app, bundleId, title }, in memory only
    this.unfinished = new Set(); // calls whose last events Stop could not write (finishLate)
    this.endings = new Set(); // Stop's last lines, while they are being written (lastLines)
    this.marksWorks = new Set(); // what is still to be kept beside a log (marksWork)
    this.nextMuted = { me: false, them: false }; // a side switched off before a recording, or while it starts: it records, then is muted right after the start
    this.listing = null; // that pick, while its capture process lists the windows
    this.screenLister = null; // { capture, timer }: the process that listed, kept a while for the next click
    this.screenLists = null; // { windows, displays }: the last lists, so the chooser opens at once
    this.listCancel = Promise.withResolvers();
    this.warming = null; // a fetch of the lists started by pointing at the screen button; a click waits for it, never for nothing
    this.warm = null; // the first steps of a start, begun while Record counts in (warmStart); the start takes them over
    this.warmEnds = 0; // count-ins ended: one that ends while its warm-up waits for the sign-in leaves nothing behind
    this.stopPromise = null;
    this.creditCheck = null;
    this.processingAuth = new Map(); // meeting id -> refused credential fingerprint, or null while signed out
    this.pendingRecordings = new Map(); // meeting id -> checking, saving, delivery, export or page
    this.exportPolls = new Map();
    this.exportChecks = new Map(); // meeting id -> the look at its recording under way: one at a time
    this.mediaAnswers = new Map();
    this.mediaWrites = new Set();
    this.clipChecks = new Map();
    this.ownerChecks = new Map();
    this.saveChecks = new Map();
    this.savePolls = new Map(); // meeting id -> the mixed recording being saved as a video in the account
    this.labelRetries = new Map();
    this.unindexed = new Set(); // calls whose recording got no word index and gets none until the next launch
    this.indexWrites = new Set(); // index.md rows still to be written
    this.heldCalls = new Map(); // calls somebody may still record -> when to look again
    this.recoveredCalls = []; // finished by the call thread and not said yet
    this.leftSaves = []; // calls in whose folder a crash left a save, for the sweep at launch
    this.pendingRenames = new Map();
    this.openWhenReady = new Set();
    this.deletes = new CallDeletes(this);
    this.pages = new Pages.PageQueue({
      deleting: id => this.deletes.state(id),
      quitting: () => this.quitting,
      verifyLegacy: async (id, info) => {
        const job = new MediaJob(this, id, info);
        await job.verifyOwner({ explicit: true });
        return () => job.guard();
      },
      dir: id => P.meetingDir(deps.dataDir, id),
      auth: deps.auth, fetch: deps.fetch, timing: this.t,
      changed: (id, result, info) => this.pageChanged(id, result, info),
      resuming: (id, info) => {
        if (info) this.indexRecording(id, info);
        else if (!this.pendingRecordings.has(id)) this.pendingRecordings.set(id, 'page');
      },
      warnUncertain: () => this.log('warn', 'Page publication interrupted. A page may already exist.'),
      warnHeld: (file, code) => this.log('warn', 'A shared page was not sent: one of the call\'s files could not be read', { file, code }),
    });
    this.resumedWriting = new Set(); // calls whose interrupted summary or review was started again this run
    this.resumeQueue = Promise.resolve(); // those restarts, one call at a time
    this.reviewJobs = new Map();
    this.summaryJobs = new Map();
    this.storedReads = new Map(); // calls whose stored lines are being read after Stop (readStoredLines)
    this.storedTried = new Set(); // calls whose stored lines could not be read in this launch
    this.planLimits = new Set(); // what the plan's limit refused in this launch, for the log (guardCredit)
    this.headFills = new Map(); // calls whose first seconds are being filled in from the recording's index (fillTranscriptHead)
    this.sessions = new Map(); // capture session id -> meeting id, for recording files that arrive later
    this.strangers = new Set(); // capture sessions that are not this app's meetings
    // Calls this launch said were saved, each with its notification ({ close, title, hasLines }) or null: taken back when
    // their file turns out to have failed.
    this.toldSaved = new Map();
    this.toldWaiting = new Set(); // calls the log said go on waiting without a file, this launch
    this.neverBegan = new Set(); // calls whose file had not begun at Stop
    this.recordingsRoot = deps.recordingsRoot === undefined ? recordingsRoot({ platform: this.d.platform }) : deps.recordingsRoot;
    // The recording file a newer capture program writes on a Mac and sends after the call (lib/delivery.js).
    this.delivery = new Delivery({
      log: deps.log,
      canSend: sessionId => this.ownsDelivery(sessionId),
      mayClaim: sessionId => this.mayClaimFile(sessionId),
      claim: (sessionId, file) => this.claimFile(sessionId, file),
      sound: sessionId => this.fileSound(sessionId),
      answering: sessionId => ['request_running', 'answer_saved'].includes(this.fileClaim(sessionId)),
      onLeft: (sessionId, reason) => this.leftWaiting(sessionId, reason),
      token: (sessionId, recordingId, current) => this.deliveryToken(sessionId, recordingId, current),
      knows: (sessionId) => Boolean(this.meetingOfSession(sessionId)),
      uploaded: (sessionId) => this.savedDeliveryUploaded(sessionId),
      onState: (sessionId, job) => this.deliveryState(sessionId, job),
      publish: () => this.publish(),
      onUnheard: () => this.d.ui.meetingUnheard?.(),
      onReady: (sessionId, record) => this.deliveryReady(sessionId, record),
      onFailed: (sessionId, reason) => this.deliveryFailed(sessionId, reason),
      open: () => this.openSender(),
      tokens: { read: (sessionId, recordingId) => this.readTokensHanded(sessionId, recordingId), write: (sessionId, recordingId, n) => this.keepTokensHanded(sessionId, recordingId, n) },
      onMeeting: (signal) => this.onMeetingSignal(null, signal),
      onHold: () => this.d.updateHoldChanged?.(),
      timing: deps.deliveryTiming,
    });
    this.ticker = setInterval(() => this.tick().catch((e) => this.log('error', 'tick failed', { error: String(e) })), TICK_MS);
    this.ticker.unref && this.ticker.unref();
    // Calls noticed between recordings (meeting-watch.js): main.js turns it on; tests that need it do too.
    this.meetingWatch = deps.meetingWatch
      ? new MeetingWatch({
          CaptureClient: this.d.CaptureClient,
          apiUrl: this.apiBase(),
          token: async () => {
            const vdb = await this.client().catch(() => null);
            return vdb ? vdb.clientToken() : null;
          },
          canRun: () => this.callWatchWanted(),
          onSignal: (signal) => this.onMeetingSignal(null, signal),
          log: this.d.log,
          timing: deps.meetingWatchTiming,
        })
      : null;
  }

  /** Whether the call watch may run: nothing else needs the capture program, and calls are to be noticed. */
  callWatchWanted() {
    if (this.closed || this.m || this.pending || this.startPromise || this.stopPromise) return false;
    if (this.listing || this.picker || this.screenLister || this.warming) return false;
    if (this.delivery.busy() || this.delivery.kept || this.delivery.opening) return false;
    if (!['darwin', 'win32'].includes(this.d.platform) || !this.d.CaptureClient) return false;
    if (!this.d.auth.status().signedIn) return false;
    return this.d.getSettings().detect_calls !== false;
  }

  /** Before another capture process starts: the call watch steps aside (only one may run). */
  async quietCallWatch() {
    if (this.meetingWatch) await this.meetingWatch.stop();
  }

  log(level, msg, extra) {
    this.d.log(level, msg, extra);
  }

  apiBase() {
    const s = this.d.getSettings();
    return (process.env.VIDEO_DB_BASE_URL || (s.auth && s.auth.api_base) || SERVERS.api).replace(/\/+$/, '');
  }

  billingUrl() {
    return this.d.auth.billingUrl() || credits.BILLING_URL;
  }

  newClient(key) {
    return new VideoDB({ sdk: this.d.sdk, apiKey: key, baseUrl: this.apiBase(), fetch: this.d.fetch, log: this.d.log });
  }

  credentialMessage(signedOut = 'Sign in to VideoDB again.') {
    return this.d.auth?.status().signedIn ? 'Could not renew your VideoDB sign-in. Try again in a moment.' : signedOut;
  }

  async client() {
    const key = await this.d.auth.credential();
    if (!key) return null;
    return this.newClient(key);
  }

  // Standalone reads (before a meeting and while processing) have no live
  // streams to rebind. A second refusal goes straight back to the caller.
  async readClient(vdb, read, beforeRefresh = () => {}) {
    try {
      return await read(vdb);
    } catch (error) {
      if (!isAuthError(error)) throw error;
      beforeRefresh(error);
      const key = await this.d.auth.credential({ refresh: true, used: vdb.apiKey });
      if (!key || key === vdb.apiKey) throw error;
      return read(this.newClient(key));
    }
  }

  // ---------------------------------------------------------------- status

  // At Stop the recording marker is already durable. After that, only committed changes count.
  indexRecording(id, info) {
    let phase = pendingPhase(info);
    const before = this.pendingRecordings.get(id);
    const issue = phase === 'page' && this.pages.recordingIssue(id, info);
    if (issue) phase = null;
    if (phase) this.pendingRecordings.set(id, phase);
    else this.pendingRecordings.delete(id);
    if (before !== (phase ?? undefined)) {
      this.d.recordingChanged?.(before && before !== 'checking' && info.export?.status === 'failed' ? id : null, issue ? { id, status: issue } : null);
    }
  }

  checkRecordingPage(id, result, committed) {
    if (this.pendingRecordings.get(id) !== 'page') return;
    const info = committed || store.readInfo(this.pages.file(id));
    if (info === store.READ_BUSY) return; // Keep the gate until the next Quit tick.
    if (!info) return this.indexRecording(id, {});
    if (pendingPhase(info) !== 'page') return this.indexRecording(id, info);
    const issue = this.pages.recordingIssue(id, info, result) || (!this.pages.hasWork(id) && 'deferred');
    if (!issue) return;
    // Keep page_pending for recovery. An unavailable page must not turn playable media into a failure.
    this.pendingRecordings.delete(id);
    this.d.recordingChanged?.(null, { id, status: issue });
  }

  checkRecordingPages() {
    for (const [id, phase] of this.pendingRecordings) {
      if (phase === 'page') this.checkRecordingPage(id);
    }
  }

  // Page sync is resumable. Only a requested Quit needs the page, and other gates
  // must respect that wait without preventing account changes during normal use.
  pendingWork({ forQuit = false } = {}) {
    if (forQuit || this.d.quitWaiting?.()) return this.pendingRecordings;
    return new Map([...this.pendingRecordings].filter(([, phase]) => phase !== 'page'));
  }

  /** Calls this launch could not finish saving; the next one does. An update waits for them, also asked after shutdown. */
  stuckCalls() {
    return this.callWrites?.stuckCalls() ?? [];
  }

  /** Those, and the ones whose last lines still wait to be written. */
  notSavedCalls() {
    return [...new Set([...this.stuckCalls(), ...[...(this.unfinished || [])].map((m) => m.id)])];
  }

  notReady(options) {
    const stuck = this.stuckCalls(); // waiting can't finish these
    return [...this.pendingWork(options).keys()].filter(id => !stuck.includes(id));
  }

  /** What a restart would cut short right now (S1 waits for an empty list before updating the recorder). */
  busyWith() {
    const out = [];
    if (this.m && this.m.live && !this.m.stopping) out.push('recording');
    if (this.startPromise || this.pending) out.push('starting');
    const work = new Set(this.pendingWork().values());
    if (work.delete('page')) work.add('export');
    if (work.delete('checking')) work.add('saving');
    if (this.stopPromise || this.m?.stopping) work.add('saving');
    out.push(...work);
    if (this.reviewJobs.size) out.push('coach_review');
    if (this.summaryJobs.size) out.push('summary');
    return out;
  }

  /**
   * What an update waits for: recording, starting, saving, the summary and the coach always. A call page and an export
   * go on at the next launch, so they never do. For a file on its way see delivery.holdsUpdate: mode 'quit' for an
   * update on Quit, 'restart' for Restart when done and Windows' installer. A restart also waits for the last lines of a
   * recording that is ready while another program holds its files (followUp). A call this launch could not finish saving
   * is finished by the next one, so an update waits for it in both modes: 'unfinished', also asked after shutdown.
   */
  holdsUpdate(mode) {
    const held = this.busyWith().filter((what) => what !== 'export' && what !== 'delivery');
    if (this.delivery.holdsUpdate(mode)) held.push('delivery');
    if (this.notSavedCalls().length) held.push('unfinished');
    if (mode === 'restart' && !held.includes('saving') && [...(this.outcomeWaits || [])].some(({ until }) => performance.now() < until)) held.push('saving');
    return held;
  }

  snapshot() {
    const m = this.m;
    const now = Date.now();
    const auth = this.d.auth.status();
    if (this.savedLast === undefined) this.savedLast = (store.readJson(this.paths.state, {}) || {}).last_meeting || null;
    const busyWith = this.busyWith();
    return {
      status: this.status,
      closing: this.fileClosing(), // the last recording's file: a start is refused meanwhile
      meeting: m
        ? {
            id: m.id,
            title: m.title,
            dir: m.dir,
            started_at: m.startedAt ? new Date(m.startedAt).toISOString() : null,
            elapsed_sec: m.clock ? Math.round(m.clock.elapsedMs(now) / 1000) : 0,
            paused: m.paused,
            stopping: Boolean(m.stopping), // being saved: not live any more
            muted: { ...m.muted },
            scheduled_end: m.scheduledEnd ? new Date(m.scheduledEnd).toISOString() : null,
            // The longest length (Settings plus every Keep going) and, once warned, when it stops, in recording seconds.
            limit_sec: Math.round(this.limitMs(m) / 1000),
            stops_at_sec: Number.isFinite(m.limit.warnedAt) ? Math.round(S.limitStopAt(this.limitMs(m), m.limit.warnedAt) / 1000) : null,
            lines: m.segments.length,
            live_transcript: m.transcriptLive,
            watchers: m.watchers.map((w) => ({ id: w.id, label: w.label, prompt: w.prompt })),
            // The window recorded with the audio: its app's name and state only, never its title.
            screen: m.screen ? { app: m.screen.app || null, state: m.screen.state, note: m.screen.note || null } : null,
          }
        : null,
      choosing_window: Boolean(this.picker),
      // The window picked with the screen icon for the next recording: its app's name only.
      screen_next: !m && this.next ? { app: this.next.app } : null,
      last_meeting: (!m && this.lastMeeting) || this.savedLast,
      // A recording file on its way to VideoDB: { state, percent, count }, or null.
      sending: this.delivery.summary(),
      signed_in: auth.signedIn,
      account_email: auth.email || null,
      account: this.account,
      last_error: this.lastError,
      busy: busyWith.length > 0,
      busy_with: busyWith,
      platform: platformSupport(this.d.platform, this.d.arch),
      meetings_dir: this.paths.meetings,
      updated_at: new Date(now).toISOString(),
    };
  }

  /** A meeting's longest length in recording time: the Settings choice plus every Keep going. */
  limitMs(m) {
    return S.limitMinutes(this.d.getSettings().max_recording_minutes) * 60_000 + ((m && m.limit && m.limit.extraMs) || 0);
  }

  publish() {
    const snap = this.snapshot();
    this.savedLast = snap.last_meeting;
    this.stateFile.save(snap);
    this.d.ui.state(snap);
    return snap;
  }

  /**
   * A deleted call leaves state.json. Resolves once the file without it is flushed to the drive: what remembers the Delete
   * ends after this. Throws EBUSY when that isn't so in time, or once Quit has closed the file; the Delete then stays
   * unfinished and asks again.
   */
  async forgetLast(id, { waitMs = FORGET_WAIT_MS } = {}) {
    const until = mono() + waitMs;
    const failed = () => Object.assign(new Error('state.json could not be written'), { code: 'EBUSY' });
    for (;;) {
      if (this.stateFile.closed) throw failed(); // save() would do nothing, and written() tell of an earlier one
      if (this.lastMeeting?.id === id) this.lastMeeting = null;
      const snap = this.snapshot();
      if (snap.last_meeting?.id === id) snap.last_meeting = null;
      this.savedLast = snap.last_meeting;
      this.stateFile.save(snap, { flush: true });
      if (await this.stateFile.written(Math.max(0, until - mono()))) return;
      if (mono() + FORGET_RETRY_MS >= until) throw failed();
      await sleep(FORGET_RETRY_MS);
    }
  }

  setStatus(status) {
    this.status = status;
    this.publish();
  }

  /** The answer for pause, resume and mute when nothing is recording. */
  notRecording() {
    const message = this.status === 'stopping' ? 'The recording is being saved.' : this.pending ? 'The recording is still starting.' : 'Nothing is recording.';
    return { ok: false, status: this.status, message };
  }

  // ------------------------------------------------------------ start/stop

  /** Starts in the background and returns at once; callers poll the status. */
  /** Product analytics (lib/analytics.js): an event from its catalogue, sent by main.js; a failure never reaches the caller. */
  track(name, props) {
    try {
      if (this.d && typeof this.d.track === 'function') this.d.track(name, props);
    } catch {
      // analytics never stops a recording
    }
  }

  /** The capture program is still closing the last recording's file, within its time: the bar and the menus say Saving. */
  fileClosing() {
    return this.delivery.finishing();
  }

  /**
   * Past that time, with no list to tell whether the file is closed (delivery.js startHeld): a start is still refused, and says
   * how to record now. The bar and the menus look ready, so that they never say Saving without end.
   */
  fileUnlisted() {
    return !this.quitting && !this.m && !this.pending && !this.startPromise && !this.stopPromise && !this.fileClosing() && this.delivery.startHeld();
  }

  stillSaving() {
    return this.fileUnlisted() ? STILL_SAVING_REOPEN : STILL_SAVING;
  }

  /** Whether a start would be accepted now, for the ones that wait for it (main.js startWaiting). */
  startable() {
    return !this.quitting && !this.m && !this.pending && !this.startPromise && !this.stopPromise && !this.delivery.startHeld();
  }

  start(opts = {}) {
    // A start that is refused says why in the log: fixed words only.
    const refuse = (status, message, why = status) => {
      this.log('warn', 'start refused', { why });
      return { ok: false, status, message };
    };
    // Quitting has begun (shutdown): nothing new starts, whoever asks (a call noticed just then, a late request).
    if (this.quitting) return refuse('quitting', 'Call.md is quitting.');
    // Both sides switched off before the recording: there would be nothing to record (as 1.1.0 and Record.md refuse it).
    if (this.nextMuted.me && this.nextMuted.them) return refuse('nothing', NEXT_BOTH_OFF, 'both sides off');
    const support = platformSupport(this.d.platform, this.d.arch);
    if (!support.supported) return refuse('unsupported', support.reason);
    if (this.stopPromise || (this.m && this.m.stopping) || this.delivery.startHeld()) {
      return refuse('stopping', this.stillSaving(), this.fileUnlisted() ? 'the last recording file is not listed' : this.fileClosing() ? 'closing the last recording file' : 'stopping');
    }
    if (this.startPromise || this.pending) {
      return this.status === 'signin'
        ? refuse('signin', 'Waiting for you to sign in to VideoDB in the browser. The recording starts after that.')
        : refuse('starting', 'A recording is already starting.');
    }
    if (this.m) return refuse(this.status, 'A recording is already running.', 'recording');
    this.track('callmd_recording_start_requested', { source: startSource(opts.source) });
    this.lastError = null;
    const pending = startToken();
    this.pending = pending;
    this.d.recordingStarted?.();
    this.diskQuiet = this.writes.recordingStarts();
    this.liveSaves = this.writes.forLive();
    const { liveSaves } = this;
    this.startPromise = this.runStart(opts, pending)
      .catch((error) => {
        if (pending.cancelled && pending.reason !== 'failed') return this.cancelledStart(pending);
        // The capture program ended the start itself (capture 0.3.10: a stop reached it first): a called-off start, not a failure.
        if (!pending.cancelled && error && (error.code === 'cancelled' || error.code === 'CAPTURE_INTERRUPTED' || /CAPTURE_INTERRUPTED/.test(String(error.message || '')))) {
          pending.cancel('user');
          return this.cancelledStart(pending);
        }
        // Failing at the sign-in step: the sign-in question on the controls already gives the reason.
        return this.failStart(pending.cancelled && pending.error ? pending.error : error, { quiet: pending.step === 'signin' });
      })
      .finally(() => {
        if (this.pending === pending) this.pending = null;
        this.startPromise = null;
        if (this.m?.saves !== liveSaves) liveSaves.close();
        this.recordingOver(); // when it didn't start
      });
    return { ok: true, status: 'starting' };
  }

  async runStart(opts, pending) {
    this.setStatus('starting');
    if (this.writes.addon.busy) await pending.race(this.diskQuiet); // a second at most
    // A permission question or a reminder from before no longer applies.
    this.d.ui.pill(null);
    // A window picker open before the recording closes, and the capture process that listed for it ends first.
    if (this.picker && !this.picker.m) this.picker.done({ cancel: true });
    this.cancelListing();
    if (this.warming) await this.warming.catch(() => {});
    if (this.listing) await this.listing.catch(() => {});
    let key = await pending.race(this.d.auth.credential());
    // A start that waited (main.js startWaited), and the person began, finished or called off a sign-in of their own just now.
    if (opts.signIns !== undefined && (this.d.auth.pending || this.d.auth.signIns !== opts.signIns)) {
      pending.cancel('signin');
      throw new Error('The person signed in by themselves.');
    }
    // A call recorded by itself, and its sign-in ended just now: no page opens unasked (as main.js recordActionNow).
    if (!key && opts.source === 'call-detected' && !this.d.auth.status().signedIn) {
      pending.cancel('signin');
      throw new Error('Signed out.');
    }
    if (!key) {
      if (this.d.auth.status().signedIn) throw new Error('Could not renew your VideoDB sign-in. Try recording again in a moment.');
      this.setStatus('signin');
      this.d.ui.pill({ kind: 'info', text: 'Sign in with VideoDB in your browser. Recording starts after that.', actions: [{ id: 'cancel', label: 'Cancel' }] });
      pending.step = 'signin';
      try {
        // A Stop meanwhile calls the start off; signing in later then does not start a recording.
        await pending.race(this.d.auth.signIn());
        this.signedIn(); // A start requested by the CLI can sign in without the menu's callback.
        key = await pending.race(this.d.auth.credential());
        if (!key) throw new Error('Sign-in did not finish, so the recording did not start.');
      } finally {
        this.d.ui.pill(null);
      }
      pending.step = null;
      this.setStatus('starting');
    }
    // A request that hangs, or a network or server failure on the way: the start goes once more from the beginning,
    // with new connections and a new capture session, and says it did not start only when that fails too.
    const run = { attempt: 1, meeting: null, began: Date.now(), warm: this.takeWarm(key) };
    try {
      return await this.startOnce(opts, pending, key, run);
    } catch (error) {
      if (pending.cancelled || this.quitting || !passingStartError(error)) throw error;
      this.log('warn', 'start failed, trying once more', { error: String((error && error.message) || error) });
    }
    const again = choiceKept(opts, run.meeting);
    run.attempt = 2;
    run.meeting = null;
    run.warm = null;
    return this.startOnce(again, pending, key, run);
  }

  /** A VideoDB request of a start, given up after requestMs (a hung one would hold the start for a minute). */
  startRequest(promise, what) {
    return withTimeout(promise, this.t.requestMs, what);
  }

  /** One try at a start, once signed in. Whatever it opened is closed again when it fails. */
  async startOnce(opts, pending, key, run) {
    const warm = run.warm;
    let vdb = warm ? warm.vdb : this.newClient(key);
    // How long each step of the start takes, logged once it records. Steps that do not need each other run together.
    const took = {};
    const lap = (name, promise) => {
      const since = Date.now();
      const p = Promise.resolve(promise).finally(() => {
        took[name] = Date.now() - since;
      });
      p.catch(() => {}); // awaited where it is used; an early failure there is the start's error
      return p;
    };
    const settings = this.d.getSettings();
    // The credit check and the collection together: neither needs the other. The session's live connection opens
    // at once too, in the collection Call.md used last (VideoDB takes a few seconds to give it its id). After a
    // count-in, the warm-up began all three already (and the token): the start takes them as they are.
    const adopted = [];
    const askCollection = () => {
      const lookup = this.readClient(vdb, (client) => {
        vdb = client;
        return client.collectionId(settings.collection_id, { create: false });
      });
      return this.startRequest(lookup.then((id) => id || vdb.createRecordingCollection()), 'The collection lookup');
    };
    const collectionAsked = lap(
      'collection',
      warm
        ? warm.collection.then((id) => {
            if (!id) return askCollection(); // the warm-up only looks: a first recording makes the collection here
            adopted.push('collection');
            return id;
          })
        : askCollection()
    );
    const earlySession = warm
      ? lap('socket_session', warm.socket)
      : settings.collection_id
        ? lap('socket_session', this.readClient(vdb, (client) => client.websocket(settings.collection_id, { timeoutMs: this.t.wsConnectMs })))
        : null;
    // The collection that early connection is in: the warm-up's is known once its collection is.
    const earlyCollection = () => (warm ? warm.socketFor : settings.collection_id || null);
    const dropEarly = () => {
      if (earlySession) earlySession.then((ws) => closeSocket(ws, this.t.socketCloseMs), () => {});
    };

    let usage = null;
    try {
      if (warm) adopted.push('usage');
      usage = await pending.race(lap('usage', warm ? warm.usage : this.startRequest(this.readClient(vdb, (client) => client.usage()), 'The credit check')));
    } catch (error) {
      if (pending.cancelled) {
        dropEarly();
        throw error;
      }
      const blocked = credits.asInsufficientCredit(error, this.billingUrl());
      if (blocked) {
        dropEarly();
        return this.blockAccount(blocked);
      }
      this.log('warn', 'usage check failed, continuing', { error: String(error) });
    }
    if (usage) this.noteBalance(usage);
    const blocked = usage ? credits.fromUsage(usage, this.billingUrl()) : null;
    if (blocked) {
      dropEarly();
      return this.blockAccount(blocked);
    }
    this.account = null;

    let collectionId;
    try {
      collectionId = await pending.race(collectionAsked);
    } catch (error) {
      dropEarly();
      throw error;
    }
    // Parallel startup reads may have rotated the credential.
    const currentKey = await pending.race(this.d.auth.credential());
    if (!currentKey) {
      dropEarly();
      throw new Error(this.credentialMessage());
    }
    if (currentKey !== vdb.apiKey) vdb = this.newClient(currentKey);
    if (collectionId !== settings.collection_id) this.d.patchSettings({ collection_id: collectionId });

    // Only meetings main allows (another engine's, a paused or a stopped list never names a call or its people).
    if (this.nextMuted.me && this.nextMuted.them) {
      dropEarly();
      throw new Error(NEXT_BOTH_OFF);
    }
    if (this.d.platform === 'darwin') {
      const perms = this.appPermissions();
      const refused = (v) => v === 'denied' || v === 'restricted';
      if (perms && !SCREEN_OPTIONAL && refused(perms['screen-capture'])) {
        dropEarly();
        throw new PermissionNeeded('screen-capture');
      }
      if (perms && refused(perms.microphone) && refused(perms['screen-capture'])) {
        dropEarly();
        throw new PermissionNeeded('both');
      }
    }
    const upcoming = this.d.upcomingEvents ? this.d.upcomingEvents() : S.normalizeUpcoming(store.readJson(this.paths.upcoming, {}));
    const event = (opts.eventId && upcoming.find((e) => e.id === opts.eventId)) || S.matchEvent(upcoming, Date.now());
    const givenTitle = clean(opts.title);
    const cardGeneric = (opts.source === 'call-card' || opts.source === 'call-detected') && /^meeting$/i.test(givenTitle);
    const effectiveGiven = cardGeneric ? '' : givenTitle;
    const title = effectiveGiven || (event && event.title) || `Meeting at ${hhmm(new Date())}`;
    const m = this.newMeeting({ title, event, source: opts.source || 'cli', vdb, collectionId });
    m.startedAtIso = new Date().toISOString();
    // Where the name came from: a call without a real one is named from its transcript when it ends (nameMeeting).
    m.titleSource = effectiveGiven ? (opts.source === 'call-card' || opts.source === 'call-detected' ? 'card' : 'given') : event ? 'calendar' : 'time';
    // The window: the one picked with the screen icon before this recording, or the picker now (`start --window`).
    // `--no-window` records audio only. Otherwise the screen icon is off. Only macOS records a window,
    // and only a release that records windows at all: otherwise the capture is never asked about them.
    const shipped = this.windowShipped();
    const darwin = shipped && this.d.platform === 'darwin';
    const ask = opts.window === true;
    const win32 = shipped && this.d.platform === 'win32';
    // The screen: what was chosen with the screen button for this recording; "Audio only" chosen there; or,
    // with nothing chosen, the main display when that is the default (as Record.md records a display by default).
    let wanted = opts.window === false || !shipped ? null : opts.chosen || this.next;
    if (wanted && wanted.audioOnly) wanted = null;
    else if (!wanted && opts.window !== false && !ask && this.defaultDisplayOn()) wanted = this.defaultDisplay();
    // Windows records a whole display (the main one by default); choosing a window is macOS only for now.
    const winDisplay = win32 && Boolean(wanted && wanted.display);
    if (darwin || winDisplay) m.screen = { app: wanted ? wanted.app : null, state: wanted ? 'starting' : ask ? 'choosing' : 'off', note: null, ...(wanted && wanted.display ? { display: wanted.display.index } : {}) };
    else if (ask || wanted) m.screen = { app: null, state: 'audio_only', note: shipped ? 'platform' : 'not_shipped' };
    m.wanted = wanted ? { ...wanted } : null;
    this.m = m;
    run.meeting = m;

    try {
      // Only one capture process may run: the one kept from the chooser ends, the idle call watch, and one kept to
      // send an earlier recording (the new one goes on sending). They end while the connections open.
      const cleared = lap('processes', (async () => {
        await this.dropLister();
        await this.quietCallWatch();
        await this.delivery.makeWay();
      })());
      if (warm) adopted.push('token');
      const tokenAsked = lap('token', warm ? warm.token : this.startRequest(vdb.clientToken(), 'The recording token'));
      // The two sides' connections are for the transcript, which waits for the live streams anyway: they open while
      // the capture starts, and the transcript waits for them (startTranscripts). Only the session's is needed now.
      const sameCollection = Boolean(earlySession && earlyCollection() && collectionId === earlyCollection());
      if (!sameCollection) dropEarly();
      else if (warm) adopted.push('socket_session');
      const sessionOpen = sameCollection ? this.adoptSocket(m, 'session', earlySession) : lap('socket_session', this.openSocket(m, 'session'));
      m.sidesOpen = Promise.allSettled(SIDES.map((kind) => lap(`socket_${kind}`, this.openSocket(m, kind))));
      await pending.race(sessionOpen);
      const chooseWindow = darwin || winDisplay ? (q) => this.chooseAtStart(m, pending, q, { ask }) : null;
      const quality = this.d.getSettings().video_quality === '1080p' ? '1080p' : null;
      // One capture session per start. noMic: the microphone could not start in the first (MicUnavailable), and a
      // session cannot be started twice, so a new one records without it.
      const startCapture = async (noMic) => {
        const makeSession = async () => {
          const s = await pending.race(
            lap(
              noMic ? 'session_again' : 'session',
              this.startRequest(
                m.vdb.createCaptureSession(collectionId, {
                  wsConnectionId: m.sockets.session.connectionId,
                  name: title,
                  metadata: { app: 'call-md', title, name: title, recording_started_at: m.startedAtIso },
                }),
                'The capture session'
              )
            )
          );
          m.captureSessionId = s.id;
          this.sessions.set(s.id, null); // this meeting's own session: known before its folder exists
          return s.id;
        };
        const deferSession = Boolean(ask && chooseWindow);
        const sessionAsked = deferSession ? null : makeSession();
        if (sessionAsked) sessionAsked.catch(() => {});
        // The session is asked for while the token and the clean-up finish, as before (except interactive window pick).
        const token = await pending.race(tokenAsked);
        await pending.race(cleared);
        const sessionId = deferSession ? null : await sessionAsked;
        m.capture = new AudioCapture({
          CaptureClient: this.d.CaptureClient,
          apiUrl: this.apiBase(),
          log: this.d.log,
          platform: this.d.platform,
          onExit: (info) => this.onCaptureExit(m, info),
          onWindow: (event, info) => this.onWindowEvent(m, event, info),
          onNotice: (notice) => this.onCaptureNotice(m, notice),
          onMeeting: (signal) => this.onMeetingSignal(m, signal),
          onLive: (e) => this.onLiveReady(m, e),
          commandTimeoutMs: this.t.captureCommandMs,
          startTimeoutMs: this.t.captureStartMs,
          delivery: this.delivery,
        });
        return pending.race(
          lap(
            noMic ? 'capture_again' : 'capture',
            m.capture.start(token, sessionId, {
              isCancelled: () => pending.cancelled,
              onCancel: (f) => pending.onCancel(f),
              appPermissions: () => this.appPermissions(),
              chooseWindow,
              windows: darwin,
              windowWanted: Boolean(ask || wanted),
              resolution: quality,
              noMic,
              ...(deferSession ? { createSession: makeSession } : {}),
            })
          )
        );
      };
      let outcome;
      try {
        outcome = await startCapture(false);
      } catch (error) {
        if (!(error instanceof MicUnavailable) || pending.cancelled) throw error;
        this.sessions.delete(m.captureSessionId); // never recorded
        outcome = await startCapture(true);
      }
      if (pending.cancelled) throw cancelledError();
      this.settleWindow(m, outcome);
      // The capture writes the call into a file on this computer and sends it afterwards: that file is the recording.
      // Null: it could not say. The call counts as one with a file until the capture program can be asked again.
      m.fileUnsure = Boolean(outcome && outcome.local === null);
      m.localFile = m.fileUnsure || Boolean(outcome && outcome.local);
      // Capture 0.3.6 on macOS: it records already; the live streams (and so the transcript) come a little later.
      m.instant = Boolean(outcome && outcome.instant);
      this.goLive(m);
      // A side switched off before the recording (or during the count-in or the start) is captured, then muted at once:
      // starting without it would leave nothing to turn back on.
      this.leaveOut(m, (outcome && outcome.missing) || {});
      const pre = { ...this.nextMuted };
      this.nextMuted = { me: false, them: false };
      for (const side of ['me', 'them']) if (pre[side] && !m.absent[side]) this.setMuted(side, true).catch((e) => this.log('warn', 'starting muted failed', { side, error: String(e) }));
    } catch (error) {
      // Whatever opened is closed again: connections, the capture, a half-written folder.
      await this.teardown(m);
      this.discardFolder(m);
      if (m.captureSessionId && !m.id) this.sessions.delete(m.captureSessionId);
      if (this.m === m) this.m = null;
      throw error;
    }
    this.setStatus('recording');
    this.d.recordingBegan?.(); // capture is running: a recording has really begun (not just a start that was accepted)
    this.log('info', 'recording started', { meeting: m.id, source: m.source, window: Boolean(m.info.screen) });
    this.track('callmd_recording_started', {
      source: startSource(m.source),
      mic: !m.absent.me && !m.muted.me,
      system_audio: !m.absent.them && !m.muted.them,
      screen: this.screenRecorded(m) ? (m.video === 'window' ? 'window' : 'display') : 'none',
      from_calendar: Boolean(m.info.calendar_event),
    });
    // warm: the count-in began the first steps; warm_ms: how long before the start that was; adopted: the steps taken over.
    const warmed = warm ? { warm: true, warm_ms: run.began - warm.since, adopted: adopted.sort().join(',') } : { warm: false };
    this.log('info', 'start timing', { ms: Date.now() - run.began, ...took, instant: Boolean(m.instant), ...warmed, ...(run.attempt > 1 ? { attempt: run.attempt } : {}) });
    // "Let people know you're recording", with Copy for a line in the meeting chat: first in line, before any coach tip.
    // While a window is recorded the line says "and my screen" (main.js copies what is true when Copy is clicked).
    if (consent.noticeOn(this.d.getSettings())) this.d.ui.flash(consent.noticeMessage({ screen: this.screenRecorded(m) }));
    if (m.screen?.state === 'audio_only') {
      const display = m.wanted?.display;
      let text = AUDIO_ONLY_TEXT[m.screen.note];
      if (display && m.screen.displayError) {
        const label = display.name || `Display ${display.index}`;
        text = m.screen.displayError === 'TARGET_NOT_FOUND'
          ? `${label} isn't connected. Recording audio only.`
          : `Couldn't record ${label}. Recording audio only.`;
      }
      if (text) {
        this.notice(m, 'info', text);
        this.d.ui.flash({ kind: 'hint', tag: display ? 'Screen' : 'Window', text, ms: 9000 });
      }
    }
    if (m.sidePrompt) this.renderAsk(m);
    this.startTranscripts(m).catch((e) => this.log('error', 'transcript start failed', { error: String(e) }));
    this.watchFile(m);
    return { ok: true, status: 'recording' };
  }

  // ------------------------------------------------------- warming up
  //
  // Record counts in 3, 2, 1 before it starts. Meanwhile the steps of a
  // start that make nothing at VideoDB begin: the collection (looked up, not
  // made), the credit check, the recording token and the session's live
  // connection, which takes VideoDB a few seconds. The start takes them over
  // at zero. The capture session is made only by the start. A count-in
  // called off closes the connection; one the start does not take is closed
  // after warmKeepMs, and any after warmMaxMs.

  /** Whether a warm-up may begin: nothing starts, records or is being saved, and Call.md is not quitting. */
  canWarm() {
    return !this.quitting && !this.closed && !this.m && !this.pending && !this.startPromise && !this.stopPromise;
  }

  /** Record was clicked and counts in. Resolves to whether a warm-up runs. */
  async warmStart() {
    if (this.warm) {
      this.warmFor(this.t.warmMaxMs);
      return true;
    }
    if (!this.canWarm()) return false;
    const ends = this.warmEnds;
    const key = await this.d.auth.credential().catch(() => null);
    if (this.warm) return true;
    if (!key || !this.canWarm() || ends !== this.warmEnds) return false;
    const vdb = this.newClient(key);
    const cached = this.d.getSettings().collection_id || null;
    const step = (promise, what) => {
      const p = this.startRequest(promise, what);
      p.catch(() => {}); // the start sees the failure when it takes the step over
      return p;
    };
    const warm = { key, vdb, since: Date.now(), socketFor: cached, timer: null };
    warm.collection = step(this.readClient(vdb, (client) => client.collectionId(cached, { create: false })), 'The collection lookup');
    warm.usage = step(this.readClient(vdb, (client) => client.usage()), 'The credit check');
    warm.token = step(vdb.clientToken(), 'The recording token');
    // In the collection used last, at once; for a first recording, once the collection is found (none: no connection).
    warm.socket = (cached ? Promise.resolve(cached) : warm.collection).then((id) => {
      if (!cached) warm.socketFor = id || null;
      return id ? this.readClient(vdb, (client) => client.websocket(id, { timeoutMs: this.t.wsConnectMs })) : null;
    });
    warm.socket.catch(() => {});
    this.warm = warm;
    this.warmFor(this.t.warmMaxMs);
    this.log('info', 'warming up the start');
    return true;
  }

  /** The warm-up is closed after ms unless a start takes it first. */
  warmFor(ms) {
    const warm = this.warm;
    if (!warm) return;
    clearTimeout(warm.timer);
    warm.timer = setTimeout(() => {
      if (this.warm === warm) this.coolStart();
    }, ms);
    if (warm.timer.unref) warm.timer.unref();
  }

  /**
   * The count-in ended. go: it reached zero, and the start follows (it takes the warm-up over, or it is closed after
   * warmKeepMs). Otherwise (called off, signed out, quitting) the warm-up is closed now.
   */
  coolStart({ go = false } = {}) {
    if (!go) this.warmEnds += 1;
    const warm = this.warm;
    if (!warm) return;
    if (go) return this.warmFor(this.t.warmKeepMs);
    this.warm = null;
    clearTimeout(warm.timer);
    warm.socket.then((ws) => closeSocket(ws, this.t.socketCloseMs), () => {});
    this.log('info', 'warm-up closed', { ms: Date.now() - warm.since });
  }

  /** The start takes the warm-up over when it was begun with the same sign-in; any other is closed. */
  takeWarm(key) {
    const warm = this.warm;
    if (!warm) return null;
    if (warm.key !== key) {
      this.coolStart();
      return null;
    }
    this.warm = null;
    clearTimeout(warm.timer);
    return warm;
  }

  // ------------------------------------------------------- the window
  //
  // The screen icon on the floating controls records one window with the
  // audio. It is off at the start of every recording, unless a window was
  // picked with it before the recording (this.next). A window is remembered
  // in memory only, by its app's bundle id, app name and title (m.window,
  // this.next), so it can be found again in a new capture process: tokens
  // die with the process that listed them. Titles never reach the state,
  // the log, the meeting's files or VideoDB; the app's name may.

  /**
   * At the start, once the capture process runs and listed its windows
   * (found): the window picked before the recording, found again in this
   * process; the picker, for `start --window` or when that window is gone;
   * otherwise none (the capture then starts with the gray card when it can).
   * Resolves to { token, app } or null.
   */
  async chooseAtStart(m, pending, { found, list, stale = false }, { ask = false } = {}) {
    // A whole display picked before the recording: the capture finds it again by its id (capture.js start).
    if (m.wanted && m.wanted.display && !stale) return { display: { ...m.wanted.display } };
    const listed = found || (await pending.race(list()));
    this.noteWindowSupport(listed);
    if (!listed || !listed.supported) {
      // A window was wanted: say why it is audio only. Otherwise there is simply no screen icon.
      m.screen = m.screen && m.screen.state !== 'off' ? { app: null, state: 'audio_only', note: (listed && listed.reason) || 'error' } : null;
      m.window = null;
      return null;
    }
    const windows = Picker.cleanWindows(listed.windows);
    if (m.wanted && !stale) {
      const hit = Picker.matchWindow(windows, m.wanted);
      if (hit.window) return this.useWindow(m, hit.window);
      // Gone, or not clear which one it is: the picker asks, with the note.
      return this.askWindow(m, pending, { windows, list, stale: true });
    }
    if (stale || ask || m.screen.state === 'choosing') return this.askWindow(m, pending, { windows, list, stale });
    return null;
  }

  /** The window the video shows from now on, in memory only. */
  useWindow(m, w) {
    m.window = { token: w.token, app: w.app, bundleId: w.bundleId || '', title: w.title || '' };
    m.screen = { app: w.app, state: 'starting', note: null };
    return { token: w.token, app: w.app };
  }

  /**
   * The window picker while a recording starts, before anything records:
   * Cancel calls the start off, Audio only records without a window.
   * Unanswered for two minutes, the recording goes ahead with audio only.
   */
  async askWindow(m, pending, { windows = null, list, stale = false }) {
    let shown = windows;
    if (!shown) {
      const found = await pending.race(list());
      this.noteWindowSupport(found);
      if (!found || !found.supported) {
        m.screen = { app: null, state: 'audio_only', note: (found && found.reason) || 'error' };
        return null;
      }
      shown = Picker.cleanWindows(found.windows);
    }
    m.screen = { app: null, state: 'choosing', note: null };
    const choice = await this.openPicker({ m, mode: 'start', windows: shown, list, stale, pending });
    m.askedAtStart = true;
    if (!choice.window) {
      m.window = null;
      m.screen = choice.timeout ? { app: null, state: 'audio_only', note: 'timeout' } : { app: null, state: 'off', note: null };
      return null;
    }
    this.rememberApp(choice.window.app);
    this.log('info', 'a window was chosen', { stale });
    return this.useWindow(m, choice.window);
  }

  /**
   * The window picker on the floating controls. Resolves to the answer:
   * { window } (one it listed), { off: true } (Audio only, or Stop recording
   * the screen), { cancel: true } or { timeout: true }. One at a time. The
   * list, titles included, goes to the controls only.
   *   m: the meeting (null before a recording); mode: 'start', 'next' or 'call';
   *   current: the token of the window on now (or paused); on: a window is on, so Stop recording the screen shows;
   *   during a call, paused: the window recorded is paused, so Record this window again shows (answer { on: true }),
   *   and canSwitch: false when the capture program cannot switch, so only the current window is listed.
   */
  async openPicker({ m = null, mode, windows, list, stale = false, current = null, on = false, paused = false, canSwitch = true, pending = null, displays = [], currentDisplay = null, loading = false, tab = null, missing = null }) {
    if (this.picker) this.picker.done({ cancel: true });
    const picker = { id: randomUUID(), m, mode, windows, list, stale, current, on, paused, canSwitch, displays: Array.isArray(displays) ? displays : [], currentDisplay, loading, tab, missing, refreshing: false, answered: false, done: null };
    const answer = new Promise((resolve) => {
      picker.done = (a) => {
        if (picker.answered) return;
        if (mode === 'next') {
          this.cancelListing();
          this.listClosing = true;
        }
        picker.answered = true;
        resolve(a || { cancel: true });
      };
    });
    const timer = setTimeout(() => picker.done(mode === 'start' ? { timeout: true } : { cancel: true }), this.t.windowPickMs);
    if (timer.unref) timer.unref();
    this.picker = picker;
    this.showPicker();
    this.publish();
    try {
      return await (pending ? pending.race(answer) : answer);
    } finally {
      clearTimeout(timer);
      picker.answered = true;
      // An older chooser can finish after its replacement has already opened.
      if (this.picker === picker) {
        this.picker = null;
        if (m && m.live) {
          m.shownAsk = undefined;
          this.renderAsk(m);
        } else this.d.ui.pill(null);
        this.publish();
      }
    }
  }

  pickerPill(p) {
    const last = this.d.getSettings().window_last_app;
    return {
      kind: 'window',
      pickerId: p.id,
      mode: p.mode,
      ...(this.displaysOnly() ? { displaysOnly: true } : {}),
      text: Picker.TEXT.heading,
      note: p.stale ? (p.mode === 'start' ? Picker.TEXT.stale : Picker.TEXT.staleCall) : null,
      windows: p.windows,
      lastApp: typeof last === 'string' ? last : null,
      current: p.current || null,
      currentLabel: p.current ? (p.m ? (p.paused ? Picker.TEXT.paused : Picker.TEXT.current) : Picker.TEXT.chosen) : null,
      // During a call the list's foot pauses the window or records it again (ui/picker.js callList), not this button.
      offLabel: p.mode === 'start' ? Picker.TEXT.audioOnly : p.mode !== 'call' && p.on ? Picker.TEXT.off : null,
      ...(p.mode === 'call' ? { paused: Boolean(p.paused), canSwitch: p.canSwitch !== false } : {}),
      // Before a recording, a whole display can be chosen too (the chooser's Display tab).
      displays: p.mode === 'next' ? p.displays.map((d) => ({ id: d.id, name: d.name, index: d.index })) : [],
      loading: Boolean(p.loading), // opened at once with the last lists while the capture process lists again
      tab: p.mode === 'next' ? p.tab || null : null,
      currentDisplay: p.mode === 'next' ? p.currentDisplay || null : null,
      // A macOS permission off ('screen-capture': Display and Window are greyed; 'microphone': Audio only is their side).
      missing: p.mode === 'next' && p.missing ? p.missing : null,
      closable: false,
      actions: [],
    };
  }

  /** macOS's answers as Call.md reads them, in the capture program's words: { microphone, 'screen-capture' }, or null. */
  appPermissions() {
    if (this.d.platform !== 'darwin' || typeof this.d.permissions !== 'function') return null;
    const p = this.d.permissions();
    return p ? { microphone: p.mic, 'screen-capture': p.screen } : null;
  }

  /** Whether, without Screen & System Audio Recording, the microphone alone records (capture 0.3.8 and an allowed microphone). */
  micOnly() {
    if (!SCREEN_OPTIONAL || this.d.platform !== 'darwin' || typeof this.d.permissions !== 'function') return false;
    try {
      const p = this.d.permissions();
      return Boolean(p && p.mic === 'granted');
    } catch {
      return false;
    }
  }

  /** The macOS permission that is off now ('microphone', 'screen-capture'), or null; elsewhere nothing is asked. */
  permissionOff() {
    if (this.d.platform !== 'darwin' || typeof this.d.permissions !== 'function') return null;
    let p = null;
    try {
      p = this.d.permissions();
    } catch {
      return null;
    }
    if (!p) return null;
    if (p.screen && p.screen !== 'granted') return 'screen-capture';
    if (p.mic && p.mic !== 'granted') return 'microphone';
    return null;
  }

  /** The picker on the controls: during a call through the recorder's questions (it comes first), otherwise on its own. */
  showPicker() {
    const p = this.picker;
    if (!p) return;
    if (p.m && p.m.live) this.renderAsk(p.m);
    else this.d.ui.pill(this.pickerPill(p));
  }

  pickerOpen(id) {
    return Boolean(this.picker && !this.picker.answered && this.picker.id === id);
  }

  /**
   * The answer from the picker: { token } of a window it listed,
   * { audioOnly: true } (Audio only, Stop recording the screen, or Pause recording the window),
   * { on: true } (Record this window again, during a call while it is paused), or
   * { cancel: true } (which calls a start off, and leaves anything else as it was).
   */
  answerWindow(choice = {}) {
    const p = this.picker;
    if (!this.pickerOpen(choice?.pickerId ?? p?.id)) return { ok: false, message: 'No window is being chosen right now.' };
    if (choice && choice.cancel === true) {
      if (p.mode === 'start') {
        this.stop('user').catch((e) => this.log('warn', 'cancel failed', { error: String(e) }));
        return { ok: true };
      }
      p.done({ cancel: true });
      return { ok: true };
    }
    if (choice && (choice.audioOnly === true || choice.off === true)) {
      if (p.mode !== 'start' && !p.on) return { ok: false, message: 'No window is on.' };
      p.done({ off: true });
      return { ok: true };
    }
    if (choice && choice.on === true) {
      if (p.mode !== 'call' || !p.paused) return { ok: false, message: 'No window is paused.' };
      p.done({ on: true });
      return { ok: true };
    }
    if (choice && typeof choice.display === 'string') {
      const d = p.mode === 'next' ? p.displays.find((x) => x.id === choice.display) : null;
      if (!d) return { ok: false, message: 'That display is not connected any more. Choose again.' };
      p.done({ display: d });
      return { ok: true };
    }
    const w = choice && typeof choice.token === 'string' ? p.windows.find((x) => x.token === choice.token) : null;
    if (!w) return { ok: false, message: 'That window is not in the list any more. Refresh, then choose again.' };
    if (p.canSwitch === false && w.token !== p.current) return { ok: false, message: "This recorder can't switch windows during a call." };
    p.done({ window: w });
    return { ok: true };
  }

  /** Refresh on the picker: the list again, from the same capture process. */
  async refreshWindows() {
    const p = this.picker;
    if (!p || p.refreshing) return { ok: false };
    p.refreshing = true;
    try {
      const found = await p.list();
      if (this.picker !== p || p.answered) return { ok: false };
      if (found && found.supported) {
        p.windows = Picker.cleanWindows(found.windows);
        p.stale = false;
        if (p.current && !p.windows.some((w) => w.token === p.current)) p.current = null;
      }
      this.showPicker();
      return { ok: true, count: p.windows.length };
    } finally {
      p.refreshing = false;
    }
  }

  /** The app whose window was picked, by name only, so the picker selects it next time. */
  rememberApp(app) {
    try {
      this.d.patchSettings({ window_last_app: app });
    } catch (error) {
      this.log('warn', 'could not remember the app chosen', { error: String(error) });
    }
  }

  /** What the binary said about recording a window, kept for the controls and Settings (an older binary does not know getWindows). */
  noteWindowSupport(found) {
    const key = this.d.runtimeKey || null;
    const saved = this.d.getSettings().window_support || null;
    try {
      if (found && found.reason === 'old_binary') {
        if (!saved || saved.supported !== false || saved.key !== key) this.d.patchSettings({ window_support: { supported: false, key } });
      } else if (found && found.supported && saved) {
        this.d.patchSettings({ window_support: null });
      }
    } catch (error) {
      this.log('warn', 'could not save whether a window can be recorded', { error: String(error) });
    }
  }

  /** After the capture started: the window it records, the gray card, or why it records audio only. */
  settleWindow(m, outcome) {
    const o = outcome || {};
    m.video = o.window ? 'window' : o.placeholder ? 'placeholder' : null;
    if (!m.screen) return;
    if (o.display) {
      m.video = 'display';
      m.window = null;
      m.screen = { app: m.screen.app || `Display ${o.display.index}`, state: 'recording', note: null, display: o.display.index, name: o.display.name || null };
      m.captureOn.screen = true;
      return;
    }
    if (o.window) {
      // A window minimized, or one the binary could not capture, while it started keeps that state.
      if (m.screen.state === 'choosing' || m.screen.state === 'starting') m.screen = { app: o.window.app, state: 'recording', note: null };
      else m.screen = { ...m.screen, app: m.screen.app || o.window.app };
      m.captureOn.screen = SCREEN_LIVE.has(m.screen.state);
      return;
    }
    m.window = null;
    // No screen permission: audio only, which the side's own question explains.
    if (m.screen.state === 'choosing' || m.screen.state === 'starting') {
      const note = o.missing?.them ? 'permission' : o.displayError ? 'display_failed' : 'failed';
      m.screen = { app: null, state: 'audio_only', note };
      if (note === 'display_failed') m.screen.displayError = o.displayError;
    }
    if (m.video) m.captureOn.screen = true; // the gray card runs, and pauses and resumes with the audio
  }

  /**
   * Whether a window can be chosen during this call: the session has a video
   * (the gray card, or a window) and the binary can switch it. The one check
   * that turns on adding a window mid-call; without it the screen icon shows
   * ADD_LATER_TEXT instead of a picker that could not deliver.
   */
  canPickDuringCall(m = this.m) {
    const caps = (m && m.capture && m.capture.caps) || {};
    // A whole display stays until the call ends: switching it to a window is not known to work.
    if (m && m.video === 'display') return false;
    const video = Boolean(m && m.video) || caps.addWindowMidRecording === true; // no capture program says so today
    return Boolean(m && m.live && !m.stopping && !m.closed && video && caps.switchWindow && !m.captureDown && m.screen && m.screen.state !== 'reattaching');
  }

  /** Whether a window is being recorded now. The recording notice then says "and my screen" (consent.js; main.js copies it). */
  screenRecorded(m = this.m) {
    return Boolean(m && m.screen && (m.video === 'window' || m.video === 'display') && (SCREEN_LIVE.has(m.screen.state) || m.screen.state === 'reattaching'));
  }

  /** Whether this release records a window at all (lib/release.json; a test or a development run may turn it on). */
  windowShipped() {
    return this.d.windowRecording === undefined ? WINDOW_RECORDING : this.d.windowRecording === true;
  }

  /** Whether the screen icon and the menus offer windows on this computer (a release that records windows, macOS, and not an older capture program). */
  windowAvailable() {
    const s = this.d.getSettings();
    return windowSupport({ platform: this.d.platform, support: s.window_support, runtimeKey: this.d.runtimeKey || null, shipped: this.windowShipped() }).available;
  }

  /** What the screen icon and the menus show: the state and the app's name, never a title. */
  screenView() {
    const m = this.m;
    if (m) {
      const s = m.screen;
      // Windows with no display recorded: the screen icon still says Audio only, as on a Mac.
      if (!s) return this.displaysOnly() ? { available: true, live: Boolean(m.live), state: 'off', app: null, on: false, canOff: false, canPick: false, displaysOnly: true } : { available: false };
      const live = SCREEN_LIVE.has(s.state);
      const display = m.video === 'display' || s.display ? s.display || null : null;
      // A window paused by the user keeps its app's name for the screen icon (the meeting's screen says off).
      const paused = Boolean(m.window && (m.screenPaused || m.windowOff));
      const app = s.app || (paused ? m.window.app : null);
      // The screen icon's name for a display: as the screen button said it before the call.
      const named = display ? this.screenLabel({ display: { index: display, main: display === 1, name: s.name || null } }) : {};
      return { available: true, live: Boolean(m.live), state: s.state, app, ...(display ? { display } : {}), ...named, ...(paused ? { paused } : {}), on: live || s.state === 'reattaching', canOff: Boolean(m.live) && live && !display, canPick: Boolean(m.live) && this.canPickDuringCall(m), ...(this.displaysOnly() ? { displaysOnly: true } : {}) };
    }
    if (!this.displaysOnly() && !this.windowAvailable()) return { available: false };
    // No Screen & System Audio Recording: whatever was chosen, the next recording is audio only, and the button says so.
    // No Screen & System Audio Recording: the microphone alone records with capture 0.3.8 ("Mic only"), else nothing.
    if (this.permissionOff() === 'screen-capture') {
      const micOnly = this.micOnly();
      return { available: true, live: false, state: 'no_screen', micOnly, app: null, label: micOnly ? Picker.TEXT.micOnly : Picker.TEXT.noScreen, on: false, canOff: false, canPick: true };
    }
    const next = this.nextScreen();
    const nextDisplay = next && next.display ? next.display.index : null;
    return { available: true, live: false, state: next ? 'next' : 'off', app: next ? next.app : null, ...(nextDisplay ? { display: nextDisplay } : {}), ...this.screenLabel(next), on: Boolean(next), canOff: Boolean(next), canPick: true, ...(this.displaysOnly() ? { displaysOnly: true } : {}) };
  }

  /** The words on the screen button before a call: the display's name (the main one's from the system), or the window's app. */
  screenLabel(next) {
    if (!next) return {};
    if (!next.display) return next.app ? { label: next.app } : {};
    const name = next.display.main && this.d.mainDisplayName ? this.d.mainDisplayName() : next.display.name;
    return { label: Picker.displayLabel(name, next.display.index) };
  }

  /** Windows offers display channels but cannot list or record individual windows. */
  displaysOnly() {
    return this.d.platform === 'win32' && this.windowShipped();
  }

  /** Whether a recording records the main display when nothing else was chosen (macOS or Windows, a release that records the screen). */
  defaultDisplayOn() {
    if (this.d.screenDefault !== 'display' || !this.windowShipped()) return false;
    // Windows records a whole display without listing windows; macOS needs a capture program that can.
    if (this.d.platform === 'win32') return true;
    return this.d.platform === 'darwin' && this.windowAvailable();
  }

  /** What the next recording records on screen: the choice made with the screen button, else the default display, else nothing. */
  nextScreen() {
    if (this.next && this.next.audioOnly) return null;
    return this.next || (this.defaultDisplayOn() ? this.defaultDisplay() : null);
  }

  /**
   * The display recorded when nothing was chosen for this recording: the one chosen last (kept in settings,
   * so it holds across recordings and restarts), else the main display. A remembered display that is not
   * connected any more falls back to the main one (here when there are fewer displays than its place, and in
   * capture.js by its id or name).
   */
  defaultDisplay() {
    const d = this.d.getSettings().display_last;
    if (!d || typeof d.id !== 'string' || !Number.isInteger(d.index) || d.index < 2) return DEFAULT_DISPLAY;
    // Unplugged (fewer displays than its place): the main one, on the button and in the chooser, until it is back.
    const count = typeof this.d.displayCount === 'function' ? this.d.displayCount() : null;
    if (Number.isInteger(count) && count > 0 && count < d.index) return DEFAULT_DISPLAY;
    return { app: `Display ${d.index}`, bundleId: '', title: '', display: { id: d.id, name: typeof d.name === 'string' ? d.name : null, index: d.index, remembered: true } };
  }

  /** A display chosen with the screen button: remembered for the next recordings; the main one is the default. */
  rememberDisplay(d) {
    try {
      this.d.patchSettings({ display_last: d && d.index > 1 ? { id: d.id, name: d.name || null, index: d.index } : null });
    } catch (error) {
      this.log('warn', 'could not remember the display chosen', { error: String(error) });
    }
  }

  /** The newest finished calls, newest first, for Recent Calls in the menus. */
  recentCalls(n = 5) {
    const out = [];
    for (const id of P.listMeetingIds(this.d.dataDir).slice(0, n + 3)) {
      if (out.length >= n) break;
      if (this.m && this.m.id === id) continue;
      const info = store.readJson(path.join(P.meetingDir(this.d.dataDir, id), 'info.json'), null);
      if (!info || !info.ended_at || info.status === 'recording') continue;
      // A call still processing is listed as such, and opens its page all the same.
      const held = this.pages.held(id, info);
      const processing = Boolean(info.export && info.export.status === 'pending') || info.status === 'processing' || Boolean(!held && info.page_pending && !info.shared_page);
      const last = out.length === 0 ? { pageOffer: this.pages.copyOffer(id, info) } : {};
      out.push({ id, ...last, title: typeof info.title === 'string' ? info.title : null, started_at: info.started_at || null, ended_at: info.ended_at, ...(processing ? { processing: true } : {}), ...(Pages.hasPage(info) ? { shared: true } : {}) });
    }
    return out;
  }

  /** The screen icon (or Record a window… in the menus): the picker, before or during a call. */
  async screenClick() {
    if (this.picker && !this.picker.answered) {
      // The screen button again closes the chooser, as Cancel does. While a recording starts, Cancel
      // would call the start off, so there the chooser stays and shows again.
      if (this.picker.mode !== 'start') {
        this.picker.done({ cancel: true });
        return { ok: true, closed: true };
      }
      this.showPicker();
      return { ok: true };
    }
    const m = this.m;
    if (!m) return this.pickNext();
    if (this.displaysOnly()) return { ok: true }; // Ignore a late pre-call click. The display has its own pause action.
    if (!m.live || m.stopping) return { ok: false, message: m.stopping ? 'The recording is being saved.' : 'The recording is still starting.' };
    return this.pickDuringCall(m);
  }

  /** A button on the recorder's question about the window: Pick another window, or Keep audio only. */
  screenAction(id) {
    const m = this.m;
    if (!m || !m.live || m.stopping) return Promise.resolve({ ok: false });
    m.windowPrompt = null;
    if (id === 'pick') return this.pickDuringCall(m);
    this.renderAsk(m);
    return Promise.resolve({ ok: true });
  }

  cancelListing() {
    this.listCancel.resolve(null);
    this.listCancel = Promise.withResolvers();
  }

  /**
   * Before a recording: a capture process lists the windows for the picker
   * (nothing records), and the window picked is remembered in memory, by its
   * app and title, until the next recording starts. That recording finds it
   * again in its own capture process.
   */
  pickNext() {
    if (!this.windowShipped()) return Promise.resolve({ ok: false, message: AUDIO_ONLY_TEXT.not_shipped });
    if (this.d.platform !== 'darwin' && !this.displaysOnly()) return Promise.resolve({ ok: false, message: 'Recording a window works on macOS only for now.' });
    if (this.listing) return this.listClosing ? this.listing.then(() => this.pickNext()) : this.listing;
    this.listClosing = false;
    this.listing = this.runPickNext().finally(() => {
      this.listing = null;
    });
    return this.listing;
  }

  async runPickNext() {
    // Said on the controls here, so the answer carries it as a note (main.js shows a message only once).
    const say = (text) => {
      this.d.ui.flash({ kind: 'hint', tag: 'Screen', text, ms: 8000 });
      return { ok: false, note: text };
    };
    let key = null;
    try {
      key = await this.d.auth.credential();
    } catch {
      key = null;
    }
    if (this.quitting || this.closed || this.d.quitWaiting?.() || this.m || this.pending) return { ok: false };
    if (!key) return say(this.credentialMessage('Sign in with VideoDB first, then choose a window.'));
    // Only one capture process may run: one closing a recording file is waited for.
    if (this.delivery.startHeld()) return say(this.stillSaving());
    // Open at once with the last lists, as Record.md draws its picker from what it already has; the capture
    // process lists again meanwhile, and the chooser follows.
    const displaysOnly = this.displaysOnly();
    // Do not offer an unplugged Windows display while the channel list refreshes.
    const cached = (!displaysOnly && this.screenLists) || { windows: [], displays: [] };
    const currentOf = (windows) => {
      const hit = this.next && !this.next.display ? Picker.matchWindow(windows, this.next) : null;
      return hit && hit.window ? hit.window.token : null;
    };
    const displayOf = (displays) => {
      const next = this.nextScreen();
      if (!next || !next.display) return null;
      if (next.display.main) return displays.length ? displays[0].id : null; // the default: the first display the capture program lists
      if (displays.some((d) => d.id === next.display.id)) return next.display.id;
      // A remembered display: by its name when its id changed, else the main one, as the recording would.
      if (next.display.remembered) {
        const byName = next.display.name && displays.find((d) => d.name === next.display.name);
        return byName ? byName.id : displays.length ? displays[0].id : null;
      }
      return null;
    };
    const off = this.permissionOff();
    if (off === 'screen-capture') {
      // Nothing on screen can be recorded without Screen & System Audio Recording: the button asks for it. With the
      // microphone alone recording (capture 0.3.8), the card says so; otherwise nothing records at all.
      if (!this.micOnly()) return { ok: false, status: this.needPermission(new PermissionNeeded('screen-capture')).status };
      this.d.ui.pill({ kind: 'permission', permission: 'screen-capture', text: 'Only your microphone records.', actions: [{ id: 'settings', label: 'Allow', primary: true }] });
      return { ok: false, status: 'permission_needed' };
    }
    let lister = null;
    const answer = this.openPicker({
      mode: 'next',
      missing: off,
      windows: cached.windows,
      list: () => (lister ? lister.relist(() => picker.answered || picker !== this.picker) : Promise.resolve(null)),
      current: currentOf(cached.windows),
      on: Boolean(this.nextScreen()),
      displays: cached.displays,
      currentDisplay: displayOf(cached.displays),
      loading: true,
      // The default display (or one chosen): the chooser opens on its display tab, before the list has come.
      tab: (this.nextScreen() || {}).display ? 'display' : displaysOnly ? 'audio' : 'window',
    });
    const picker = this.picker;
    const close = () => picker && !picker.answered && picker.done({ cancel: true });
    try {
      // A choice from the cache wins even if a refresh is slow or fails after the click.
      const got = await Promise.race([this.ensureLister(key, picker, answer), answer.then(() => null)]);
      if (got && !picker.answered) {
        lister = got.capture;
        const found = got.found;
        if (!displaysOnly) this.noteWindowSupport(found);
        if (!found.supported) {
          close();
          await answer;
          this.publish();
          return say(found.reason === 'old_binary' ? "This version of Call.md's recorder can't record a window yet." : found.reason === 'platform' ? 'Recording a window works on macOS only for now.' : "Couldn't list the windows. Try again.");
        }
        const windows = Picker.cleanWindows(found.windows);
        const displays = Array.isArray(found.displays) ? found.displays : [];
        this.screenLists = { windows, displays };
        if (picker && !picker.answered && this.picker === picker) {
          picker.windows = windows;
          picker.displays = displays;
          picker.current = currentOf(windows);
          picker.currentDisplay = displayOf(displays);
          picker.loading = false;
          this.showPicker();
        }
      }
    } catch (error) {
      if (!picker.answered) {
        close();
        await answer.catch(() => {});
        await this.dropLister();
        if (error && error.code === 'permission_needed') return { ok: false, status: this.needPermission(error).status };
        if (error && error.say) return say(error.say);
        this.log('warn', 'listing the windows before a recording failed', { error: String((error && error.message) || error) });
        return say("Couldn't list the windows. Try again.");
      }
    }
    const choice = await answer;
    const result = this.applyScreenChoice(choice);
    if (this.screenLister?.peeking && !this.delivery.busy()) await this.dropLister();
    else this.keepLister();
    return result;
  }

  applyScreenChoice(choice) {
    if (choice.off) {
      // Audio only: for the next recording; with a default display it is remembered as a choice of its own.
      this.next = this.defaultDisplayOn() ? { audioOnly: true } : null;
      this.publish();
      return { ok: true, on: false };
    }
    if (choice.display) {
      const d = choice.display;
      // Remembered by its id, its name and its number; the next recording records the whole display.
      this.next = { app: `Display ${d.index}`, bundleId: '', title: '', display: { id: d.id, name: d.name, index: d.index } };
      this.rememberDisplay(d);
      this.log('info', 'a display was chosen for the next recording', { display: d.index });
      this.publish();
      return { ok: true, on: true, display: d.index };
    }
    if (choice.window) {
      const w = choice.window;
      this.next = { app: w.app, bundleId: w.bundleId || '', title: w.title || '' };
      this.rememberApp(w.app);
      this.log('info', 'a window was chosen for the next recording');
      this.publish();
      return { ok: true, on: true, app: w.app };
    }
    return { ok: true, on: Boolean(this.next) };
  }

  /**
   * The capture process that lists windows and displays before a recording: the one kept from
   * the last click when it still runs (no new token, process or permission question), otherwise
   * a new one. Resolves to { capture, found }.
   */
  async ensureLister(key, picker, answer) {
    const current = () => picker && !picker.answered && this.picker === picker;
    // Pointing at the button started a fetch: its process is the one to use.
    if (this.warming) await this.warming.catch(() => {});
    if (!current()) return null;
    const kept = this.screenLister;
    if (kept && this.delivery.busy()) {
      while (current() && kept.capture.client && this.delivery.busy()) await Promise.race([answer, sleep(500)]);
      if (!current()) return null;
    }
    if (kept && !kept.peeking && kept.capture.client && !kept.capture.closed) {
      clearTimeout(kept.timer);
      kept.timer = null;
      try {
        const found = await kept.capture.relist(() => !current());
        if (!current()) return null;
        if (found) return { capture: kept.capture, found };
      } catch (error) {
        if (!current() || kept !== this.screenLister) return null;
        this.log('info', 'the kept capture process could not list again, starting another', { error: String((error && error.message) || error) });
        await this.dropLister();
      }
    }
    if (this.screenLister || this.listerClosing) await this.dropLister();
    // Keep cached choices usable. A waiting sender must be able to restart even with the picker open.
    while (current()) {
      const result = await this.startLister(key);
      if (result || !current() || this.pending || this.quitting) return result;
      await Promise.race([answer, sleep(500)]);
    }
    return null;
  }

  /** A new capture process that lists windows and displays (nothing records). Resolves to { capture, found }. */
  async startLister(key) {
    const cancel = this.listCancel;
    const available = () => cancel === this.listCancel && !this.quitting && !this.m && !this.pending &&
      !this.screenLister && !this.listerClosing && !this.delivery.busy() && !this.delivery.kept && !this.delivery.opening && !this.delivery.releasing;
    if (!available()) return null;
    const token = await Promise.race([this.newClient(key).clientToken(), cancel.promise]);
    if (!available()) return null;
    await Promise.race([this.quietCallWatch(), cancel.promise]);
    if (!available()) return null;
    const capture = new AudioCapture({ delivery: this.delivery, CaptureClient: this.d.CaptureClient, apiUrl: this.apiBase(), log: this.d.log, platform: this.d.platform, commandTimeoutMs: this.t.captureCommandMs, onMeeting: (signal) => this.onMeetingSignal(null, signal) });
    const kept = { capture, timer: null, peeking: true };
    this.screenLister = kept;
    const found = await Promise.race([capture.peek(token, () => cancel !== this.listCancel), cancel.promise]);
    if (cancel !== this.listCancel) {
      if (this.screenLister === kept && !this.delivery.busy()) await this.dropLister();
      return null;
    }
    kept.peeking = false;
    if (!found || !capture.client) {
      if (this.screenLister === kept) this.screenLister = null;
      // Only contention with an active sender warrants deferral. Never loop on a broken startup.
      if (!this.delivery.busy()) throw new Error('The capture process that listed has ended.');
      return null;
    }
    return { capture, found };
  }

  /** The chooser closed: its capture process stays a while for the next click, then ends. */
  keepLister() {
    const kept = this.screenLister;
    if (!kept) return;
    clearTimeout(kept.timer);
    kept.timer = setTimeout(() => {
      if (this.screenLister !== kept) return;
      if (this.delivery.busy() && kept.capture.client) this.keepLister();
      else this.dropLister().catch(() => {});
    }, this.t.listerKeepMs);
    if (kept.timer.unref) kept.timer.unref();
  }

  /** Ends the kept capture process (a recording starts, Call.md quits, or nobody clicked again). */
  async dropLister() {
    const kept = this.screenLister;
    if (!kept) return this.listerClosing;
    this.screenLister = null;
    clearTimeout(kept.timer);
    this.listerClosing = kept.capture.shutdown().catch(() => {});
    await this.listerClosing;
    this.listerClosing = null;
  }

  /** Pointing at the screen button: the lists are fetched ahead of the click, when nothing else runs. */
  async warmScreen() {
    const cancel = this.listCancel;
    if (this.m || this.pending || this.listing || this.warming || this.picker || this.screenLister || !this.windowAvailable()) return;
    if (this.permissionOff() === 'screen-capture') return; // nothing to list without it, and no question to raise
    let key = null;
    try {
      key = await this.d.auth.credential();
    } catch {
      key = null;
    }
    if (!key || cancel !== this.listCancel || this.listing || this.warming || this.delivery.busy()) return;
    // Its own promise, not this.listing: a click meanwhile opens the chooser at once and waits for this fetch inside.
    this.warming = (async () => {
      try {
        const result = await this.startLister(key);
        if (!result) return;
        const { found } = result;
        if (found && found.supported) this.screenLists = { windows: Picker.cleanWindows(found.windows), displays: Array.isArray(found.displays) ? found.displays : [] };
        this.keepLister();
      } catch {
        await this.dropLister();
      }
    })().finally(() => {
      this.warming = null;
    });
    return this.warming;
  }

  /**
   * The screen icon during a call, on a window: the list of open windows,
   * the one recorded (or paused) on top, with Pause recording the window or
   * Record this window again at its foot. A capture program that can't
   * switch lists only that window. With no window at all but a video to put
   * one in: the same list, to pick one. Otherwise ADD_LATER_TEXT.
   */
  async pickDuringCall(m, { stale = false, asked = 0 } = {}) {
    const s = m.screen;
    if (!s) return { ok: false, message: 'Recording a window works on macOS only for now.' };
    if (m.video === 'display') {
      this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: DISPLAY_FIXED_TEXT, ms: 9000 });
      return { ok: false, note: DISPLAY_FIXED_TEXT };
    }
    const live = SCREEN_LIVE.has(s.state);
    const paused = Boolean(m.window && (m.screenPaused || m.windowOff));
    // The window recorded now, or paused: listed first, even when the capture program's list leaves it out.
    const mine = m.video === 'window' && m.window && (live || paused || s.state === 'reattaching') ? m.window : null;
    const canSwitch = this.canPickDuringCall(m);
    if (!canSwitch && !mine) {
      this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: ADD_LATER_TEXT, ms: 9000 });
      return { ok: false, note: ADD_LATER_TEXT };
    }
    m.windowPrompt = null;
    let windows = [];
    if (canSwitch) {
      const found = await m.capture.listWindows();
      if (this.m !== m || m.stopping || m.closed) return { ok: false };
      if (!found || !found.supported) {
        this.renderAsk(m);
        this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: "Couldn't list the windows. Try again.", ms: 8000 });
        return { ok: false };
      }
      windows = Picker.cleanWindows(found.windows);
    }
    if (mine && !windows.some((w) => w.token === mine.token)) windows = [...Picker.cleanWindows([mine]), ...windows];
    const current = mine ? mine.token : null;
    const choice = await this.openPicker({ m, mode: 'call', windows, list: () => m.capture.listWindows(), stale, current, on: live, paused, canSwitch });
    if (this.m !== m || m.stopping || m.closed) return { ok: false };
    if (choice.off) return this.screenOff(m);
    if (choice.on) return this.screenOnAgain(m);
    if (!choice.window) return { ok: true, changed: false };
    // The window paused, picked again: it records again.
    if (choice.window.token === current) return paused ? this.screenOnAgain(m) : { ok: true, changed: false };
    return this.switchTo(m, choice.window, { asked });
  }

  /**
   * Moves the video to another window during the call: switchWindow, or,
   * while the window's video is off, setWindowEnabled on with that window
   * (a switch alone would keep it off). What was recorded stays recorded if it fails.
   */
  async switchTo(m, w, { asked = 0 } = {}) {
    const was = { ...m.screen };
    m.switching = true;
    m.switchEvents = [];
    m.switchPending = null;
    let r;
    try {
      r = m.windowOff ? await m.capture.setWindowEnabled(true, w.token) : await m.capture.switchWindow(w.token);
    } finally {
      m.switching = false;
    }
    if (this.m !== m || m.stopping || m.closed) return { ok: false };
    if (r.ok) {
      this.adoptWindow(m, w, { suspended: r.suspended === true });
      return { ok: true, app: w.app };
    }
    m.switchEvents = [];
    if (r.code === 'TARGET_NOT_FOUND' && asked < STALE_ASKS) return this.pickDuringCall(m, { stale: true, asked: asked + 1 });
    if (r.code === 'timeout') m.switchPending = { ...w }; // a window-switched that comes later still counts
    const kept = SCREEN_LIVE.has(was.state) && was.app ? `It keeps recording the ${clean(was.app, 60)} window.` : 'Audio keeps recording.';
    const text =
      r.code === 'SWITCH_FAILED'
        ? `Could not switch to ${clean(w.app, 60) || 'that window'}. Try again.` // the binary keeps the previous picture
        : r.code === 'UNKNOWN_COMMAND'
          ? `This version of Call.md's recorder can't switch windows during a call yet. ${kept}`
          : r.code === 'NOT_RECORDING' || r.code === 'no_capture'
            ? `Call.md could not change the window right now. ${kept}`
            : r.code === 'WINDOW_CAPTURE_UNSUPPORTED'
              ? `Call.md could not record that window. ${kept}`
              : `Call.md could not change the window. ${kept}`;
    this.publish();
    this.renderAsk(m);
    this.d.ui.flash({ kind: 'hint', tag: 'Screen', text, ms: 9000 });
    return { ok: false, code: r.code };
  }

  /**
   * The video shows this window now: the meeting's files get its app's name,
   * and the controls say so. suspended: the binary said it is minimized or
   * hidden, so the gray card shows until it is back.
   */
  adoptWindow(m, w, { suspended = false } = {}) {
    m.window = { token: w.token, app: w.app, bundleId: w.bundleId || '', title: w.title || '' };
    m.screen = { app: w.app, state: suspended ? 'away' : 'recording', note: null };
    m.video = 'window';
    m.screenPaused = false;
    m.windowOff = false;
    m.windowPrompt = null;
    m.switchPending = null;
    m.switched = true;
    // Whether the new source starts paused is the binary's business: the track is set to what is wanted below, either way.
    m.captureOn.screen = !this.captureWanted(m, 'screen');
    if (m.info) {
      const had = m.info.screen && typeof m.info.screen === 'object' ? m.info.screen : null;
      const apps = had && Array.isArray(had.apps) ? had.apps : [];
      m.info.screen = { app: had && had.recorded ? had.app : w.app, recorded: true, apps: apps.includes(w.app) ? apps : [...apps, w.app] };
      this.saveInfo(m, 'switched');
    }
    this.append(m, { t: 'window_switched', app: w.app });
    if (suspended) this.append(m, { t: 'window', state: 'suspended', reason: 'away' });
    this.rememberApp(w.app);
    this.log('info', 'the window was switched');
    // What the binary said about this window before the switch answered (for example, that it is minimized).
    const early = m.switchEvents;
    m.switchEvents = [];
    this.publish();
    this.renderAsk(m);
    this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: windowText(w.app, suspended ? 'away' : 'now'), ms: 6000 });
    for (const [event, info] of early) this.onWindowEvent(m, event, { ...info, pending: false });
    this.syncCapture(m);
  }

  /**
   * Stop recording the screen during a call: the window's video goes to the
   * gray card (setWindowEnabled off; the window stays chosen, so turning it
   * on is immediate). A capture program without setWindowEnabled pauses the
   * window's track instead, which freezes the last picture, until it is
   * turned on again.
   */
  async screenOff(m) {
    if (!m.screen || !m.video) return { ok: false };
    const caps = (m.capture && m.capture.caps) || {};
    let gray = false;
    if (caps.setWindowEnabled) {
      m.switching = true;
      let r;
      try {
        r = await m.capture.setWindowEnabled(false);
      } finally {
        m.switching = false;
      }
      if (this.m !== m || m.stopping || m.closed) return { ok: false };
      if (r.ok) gray = true;
      else if (r.code !== 'UNKNOWN_COMMAND') {
        this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: "Couldn't turn the screen off. Try again.", ms: 8000 });
        return { ok: false, code: r.code };
      }
    }
    if (gray) m.windowOff = true; // the binary sends no window events while it is off
    else m.screenPaused = true; // the window stays the session's video, paused; syncCapture pauses it
    m.screen = { app: null, state: 'off', note: null };
    m.windowPrompt = null;
    m.switchPending = null;
    const synced = this.syncCapture(m);
    this.keepEvent(m, gray ? { t: 'window', state: 'off' } : { t: 'window', state: 'off', frozen: true });
    this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: windowText(null, 'off'), ms: 6000 });
    await commandOut();
    this.save(m);
    this.log('info', 'the screen was turned off', { gray });
    this.publish();
    this.renderAsk(m);
    await synced;
    return { ok: true };
  }

  /**
   * The screen icon on a recorded display: paused (true) holds its picture
   * by pausing the video track, and false records it again. The microphone
   * and the computer's audio keep recording and the time runs on, so the
   * transcript and the recording's length are as they were. events.jsonl
   * gets the screen off (the last picture) and on, as for a window, so the
   * review says where the screen was off. Every platform that records a display.
   */
  async pauseDisplay(paused) {
    const m = this.m;
    if (!m || !m.live || m.stopping || m.closed) return this.notRecording();
    if (m.video !== 'display' || !m.screen || !m.screen.display) return { ok: false, message: 'No display is being recorded.' };
    if (m.screenPaused === paused) return { ok: true, paused };
    m.lastCaptureAction = paused ? 'screen-pause' : 'screen-resume';
    m.screenPaused = paused;
    m.screen = { ...m.screen, state: paused ? 'paused' : 'recording' };
    const synced = this.syncCapture(m);
    this.keepEvent(m, paused ? { t: 'window', state: 'off', frozen: true } : { t: 'window', state: 'on' });
    // One slot: a second click's notice takes the first one's place at once, rather than waiting behind it.
    this.d.ui.flash({ kind: 'hint', tag: 'Screen', slot: 'display-pause', text: paused ? Picker.TEXT.displayPausedSaid : Picker.TEXT.displayAgainSaid, ms: 6000 });
    await commandOut();
    this.save(m);
    this.log('info', paused ? 'the display was paused' : 'the display records again');
    this.publish();
    await synced;
    // A command that failed or timed out was rolled back by captureFailed: the display is as it was.
    if (this.m === m && m.screenPaused !== paused) return { ok: false, paused: m.screenPaused };
    return { ok: true, paused };
  }

  /** The window paused or turned off before records again: Record this window again, or the same window picked in the list. */
  async screenOnAgain(m) {
    if (!m.window || !(m.screenPaused || m.windowOff)) return { ok: false };
    const w = m.window;
    let suspended = false;
    if (m.windowOff) {
      const r = await m.capture.setWindowEnabled(true);
      if (this.m !== m || m.stopping || m.closed) return { ok: false };
      if (!r.ok) {
        // TARGET_NOT_FOUND: it closed while it was off, and the binary said nothing then.
        const text = r.code === 'TARGET_NOT_FOUND' ? windowText(w.app, 'closed') : `Could not switch to ${clean(w.app, 60)}. Try again.`;
        if (r.code === 'TARGET_NOT_FOUND') m.window = null;
        this.d.ui.flash({ kind: 'hint', tag: 'Screen', text, ms: 8000 });
        return { ok: false, code: r.code };
      }
      suspended = r.suspended === true;
    }
    m.screenPaused = false;
    m.windowOff = false;
    m.screen = { app: w.app, state: suspended ? 'away' : 'recording', note: null };
    this.append(m, { t: 'window', state: 'on' });
    if (suspended) this.append(m, { t: 'window', state: 'suspended', reason: 'away' });
    this.publish();
    this.renderAsk(m);
    this.d.ui.flash({ kind: 'hint', tag: 'Screen', text: windowText(w.app, suspended ? 'away' : 'now'), ms: 6000 });
    await this.syncCapture(m);
    return { ok: true };
  }

  /**
   * After a capture restart: the window recorded before, found again in the
   * new process's list by its app and title (memory only), without asking.
   * miss(reason) hears why when it is not found ('ambiguous' or 'none').
   */
  async reattachWindow(m, keep, { found, list }, miss) {
    const listed = found || (await list());
    if (!listed || !listed.supported) {
      miss('none');
      return null;
    }
    const hit = Picker.matchWindow(Picker.cleanWindows(listed.windows), keep);
    if (!hit.window) {
      miss(hit.reason);
      return null;
    }
    m.window = { token: hit.window.token, app: hit.window.app, bundleId: hit.window.bundleId || '', title: hit.window.title || '' };
    return { token: hit.window.token, app: hit.window.app };
  }

  /** The recorder's question about the window, under the others: closed, not found again, or (older capture programs) off and on. */
  /** "The window closed" (or could not be found again) left unanswered: after a while it goes, as Keep audio only. */
  expireWindowPrompt(m, now = Date.now()) {
    const p = m.windowPrompt;
    if (!p || !['closed', 'ambiguous', 'lost'].includes(p.kind) || !Number.isFinite(p.at)) return;
    if (this.picker && this.picker.m === m) return; // being answered in the chooser
    if (now - p.at < this.t.windowAnswerMs) return;
    m.windowPrompt = null;
    this.log('info', 'the window question went unanswered: audio only');
    this.renderAsk(m);
  }

  windowPromptPill(m) {
    const p = m.windowPrompt;
    const name = clean(p.app, 60) || 'that app';
    const pick = { id: 'pick-window', label: 'Pick another window', primary: true };
    const keep = { id: 'keep-audio', label: 'Keep audio only' };
    switch (p.kind) {
      case 'closed':
        return { kind: 'window-gone', text: `The ${name} window closed.`, actions: [pick, keep], closable: true };
      case 'ambiguous':
        return { kind: 'window-gone', text: `Call.md could not tell which ${name} window to record. Pick one, or keep audio only.`, actions: [{ ...pick, label: 'Pick a window' }, keep], closable: true };
      default:
        return { kind: 'window-gone', text: `The ${name} window closed. Pick another window, or keep audio only.`, actions: [pick, keep], closable: true };
    }
  }

  /**
   * The binary says the recorded window changed: minimized or its app hidden
   * (the video shows a gray card), back, or closed (a capture program that can switch: the gray card on the same track; an
   * older one: the video stops; the audio goes on). events.jsonl gets the state, never a title.
   */
  onWindowEvent(m, event, { reason = null, pending = false, late = false, token = null } = {}) {
    if (this.m !== m || m.closed || m.stopping) return;
    if (event === 'window-switched') {
      // A switch that gave up waiting, done after all.
      if (late && m.switchPending && token === m.switchPending.token) this.adoptWindow(m, m.switchPending);
      return;
    }
    if (pending) {
      // About the window a switch is moving to: it counts once the switch is done.
      m.switchEvents.push([event, { reason }]);
      return;
    }
    const s = m.screen;
    // 'starting' and 'reattaching': the binary may speak before it has answered the start (a minimized window, one it could not capture).
    if (!s || !(SCREEN_LIVE.has(s.state) || s.state === 'starting' || s.state === 'reattaching')) return;
    let say = null;
    if (m.windowOff) return; // the binary sends nothing while the window's video is off; this is old news
    if (event === 'window-suspended') {
      const why = reason === 'app_hidden' ? 'app_hidden' : 'minimized';
      const state = why === 'app_hidden' ? 'hidden' : 'minimized';
      if (s.state === state) return;
      m.screen = { ...s, state };
      this.append(m, { t: 'window', state: 'suspended', reason: why });
      say = windowText(s.app, state);
    } else if (event === 'window-resumed') {
      if (s.state === 'recording' || s.state === 'starting' || s.state === 'reattaching') return;
      m.screen = { ...s, state: 'recording' };
      this.append(m, { t: 'window', state: 'resumed' });
      say = windowText(s.app, 'back');
    } else if (event === 'window-closed') {
      const caps = (m.capture && m.capture.caps) || {};
      const failed = reason === 'start_failed' || s.state === 'starting' || s.state === 'reattaching';
      // A window that could not be captured at the start has no video track: like an audio-only recording.
      // One that closed keeps its track on the gray card when the capture program can switch, so another window can go there; an older one stopped it.
      if (failed || !(caps.switchWindow || caps.placeholder || caps.setWindowEnabled)) {
        m.captureOn.screen = false;
        m.video = null;
      }
      m.window = null;
      if (s.state === 'reattaching') {
        // Found again after a restart, but it could not be captured: the restart says what happens next.
        m.screen = { ...s, state: 'lost' };
        this.append(m, { t: 'window', state: 'closed', reason: 'start_failed' });
        return;
      }
      m.screen = { ...s, state: failed ? 'failed' : 'closed' };
      this.append(m, { t: 'window', state: 'closed', reason: failed ? 'start_failed' : 'closed' });
      if (failed && !m.switched && m.info && m.info.screen) {
        // Nothing of the window was recorded: the review offers to listen, not to watch.
        m.info.screen = { app: s.app, recorded: false, apps: [] };
        this.saveInfo(m, 'screen_failed');
      }
      if (!failed && this.canPickDuringCall(m)) {
        // A window can go in its place: the controls ask, under any other question.
        m.windowPrompt = { kind: 'closed', app: s.app, at: Date.now() };
        this.publish();
        this.renderAsk(m);
        return;
      }
      say = windowText(s.app, failed ? 'failed' : 'closed');
    } else {
      return;
    }
    this.publish();
    if (say) this.d.ui.flash({ kind: 'hint', tag: 'Window', text: say, ms: 9000 });
  }

  /**
   * The capture sides that follow pause and resume: the two audio sides, and
   * the video while its track runs (a window, or the gray card). Nothing mutes it.
   */
  captureSides(m) {
    const sides = SIDES.filter((s) => !m.absent[s]); // a side left out at the start has no track to pause or resume
    if (!m.video || m.captureOn.screen === undefined || !m.screen) return sides;
    // The track runs whatever it shows: a window, the gray card (none chosen, turned off, or closed), or a picture paused by the user.
    const runs = m.screen.state !== 'failed' && m.screen.state !== 'reattaching';
    return runs ? [...sides, 'screen'] : sides;
  }

  newMeeting({ title, event, source, vdb, collectionId }) {
    return {
      id: null,
      dir: null,
      title,
      event,
      scheduledEnd: event ? Date.parse(event.end) : null,
      // Names only, never addresses or the person themselves, from the moment of capture (lib/invitees.js).
      attendees: event ? inviteeNames(event.attendees, this.d.selfNames ? this.d.selfNames() : [], { limit: Infinity }) : [], // all of them: only windows cap
      source,
      vdb,
      // Export and summary jobs may finish under a different login.
      pageOwner: vdb.apiKey ? this.pages.owner(vdb.apiKey) : null,
      collectionId,
      captureSessionId: null,
      capture: null,
      sockets: {},
      streams: {},
      liveIndexes: {},
      watchers: [],
      segments: [],
      people: SP.create(), // the other side's speakers and their names (speakers.js)
      lines: new T.LineSet(), // final lines kept so far, to drop a line sent twice
      clock: new S.RecordingClock(),
      coach: new NudgeEngine(),
      tips: [], // the coach's tips in this call, numbered from 1 for the transcript (rules and AI alike)
      ai: { busy: false, lastAt: 0, off: false, tips: [] },
      live: false, // the capture runs and the meeting folder exists
      stopping: false,
      closed: false, // torn down: loops and late connections stop
      paused: false,
      muted: { me: false, them: false }, // what the user chose
      everMuted: { me: false, them: false },
      captureOn: { me: true, them: true }, // what the capture is doing, which can lag the user's choice
      absent: { me: false, them: false }, // a side not recorded at all: its macOS permission is off (shown as muted)
      sidePrompt: false, // the question that says which side is missing, until dismissed
      unwritten: [], // events not known to be in events.jsonl yet, oldest first: { line, at }
      eventTimer: null, // the next try to write them
      slowTimer: null, // says in the log that a turn takes long
      eventsHeld: 0, // since when they can't be written (mono), or 0
      eventPart: false, // a failed write may have left part of a line
      lastLineAt: 0, // when the last event came (mono), for a quiet line
      eventError: null, // what stopped the last turn
      finished: false, // "ended" is in the log: nothing of the recording is written any more
      commits: { causes: {}, longest: 0 }, // of its record while it is live, and the longest in ms
      waits: [], // how long each line waited until it was in the file, in ms
      saves: null, // who writes the call while it is recorded (live-saves.js); the main thread until the call has begun
      saving: null, // the turn under way: { infoAt, info }
      savers: [], // who waits until nothing waits to be written (allSaved)
      infoAt: 0, // counts the changes to the record that are to be saved
      infoSavedAt: 0, // the change up to which it is
      infoSavers: [], // who waits for one of them: { at, resolve }
      infoHeld: false,
      pageDue: false, // transcript.md is written with the next turn
      log: null, // events.jsonl, from Start until "ended" is in it
      claim: null, // says that this process records the call
      job: null, // which call its later steps are for
      ending: null, // what the call is finished with, from Stop on
      finishLate: false, // Stop could not write the last events: the call is finished when they are written
      captureQueue: Promise.resolve(), // pause, resume and mute reach the capture one command at a time
      captureFailures: 0,
      captureDown: false, // the capture process ended; a restart is under way
      captureRestarts: 0,
      fileBegun: false, // its file was seen to begin
      fileAgain: () => {}, // a pause or a sleep ended: look for the file now, and count from now (followFile)
      fileMissing: false, // the capture says it records, and nothing of the call is kept in a file (followFile)
      screen: null, // the window recorded with the audio: { app, state, note }, no title (see the window section)
      window: null, // the window the video shows, in memory only: { token, app, bundleId, title }; never written anywhere
      wanted: null, // a window picked before the recording, to find again in its capture process (memory only)
      video: null, // what this capture process's session has as video: 'window', 'placeholder' (the gray card) or null
      screenPaused: false, // the screen turned off by pausing its track (a capture program without setWindowEnabled): the last picture freezes
      windowOff: false, // the screen turned off with setWindowEnabled: the gray card, and no window events until it is on
      windowPrompt: null, // { kind, app }: the question about the window on the controls
      switching: false,
      switched: false, // a window was switched to during the call
      switchPending: null, // a switch that gave up waiting, adopted if the binary does it after all
      switchEvents: [], // what the binary said about the window a switch moves to, before the switch answered
      lastCaptureAction: null,
      lastCaptureSide: null,
      mutedSpans: [], // [{from, to}] seconds from the start when a side was muted or the meeting paused; to is null while open
      transcribing: { me: false, them: false }, // live transcription is on for this side
      transcriptRun: { me: 0, them: 0 }, // counts a side's transcript starts: speaker letters start again with each
      labelled: { me: false, them: false }, // the side's running transcript has speaker labels
      transcriptDrop: {}, // options VideoDB refused in this meeting: { labels, model }
      startWait: { me: null, them: null }, // since when a started transcript has not said transcript_started
      instant: false, // capture 0.3.6: recording at once, the live streams later (recording-live)
      liveWait: null, // while the transcript waits for recording-live: call it with 'live' or 'unavailable'
      liveGaveUp: false, // no streams came (LIVE_UNAVAILABLE, or none in time): askStreamsAgain goes on, and recording-live starts the transcript at once
      askingStreams: false, // askStreamsAgain runs
      transcriptRestarts: { me: 0, them: 0 },
      stored: { me: storedState(), them: storedState() }, // the lines VideoDB wrote down and may not have sent (watchStored)
      halts: [], // the mute, pause and resume events of the call (withoutMuted)
      marks: [], // those that went to the log, as call-marks.js keeps them
      ended: null, // the event, from Stop on
      marksFile: null, // where they are kept if the log can't get them
      marksIn: null, // the folder that file is for, from the moment it is written
      marksKept: false, // it is
      marksWork: Promise.resolve(), // one after the other
      transcriptOps: {}, // one start or stop at a time per side
      transcriptLive: false,
      transcriptDirty: false,
      languageFallback: false,
      interim: { me: false, them: false }, // words still being spoken (not final yet)
      socketDown: { session: null, me: null, them: null }, // since when a live connection is down
      reconnecting: {},
      heartbeats: {},
      lastMessageAt: {},
      gaps: [], // stretches a side's connection was down, filled in from VideoDB afterwards
      heard: { me: [], them: [] }, // when a side was known to be transcribed: [{ from, to }], to is null while it is (heardAgain, notHeard)
      away: { me: null, them: null }, // a side whose live lines stopped coming: { from, noticed }, until they really come again
      lostSince: {}, // the last sign of life of a connection found dead, until its drop is handled
      awayTold: false, // the controls said that the live transcript is paused
      liveBegan: false, // VideoDB said that a side's transcript started, or sent words
      late: { from: 0, over: false }, // the recording's time since when a side is wanted and nothing came yet (lateLive)
      startSaid: { me: false, them: false }, // a side whose transcript did not start, which was said in its own words
      wakers: new Set(),
      sessionWatch: { dropped: false, lastCheck: 0, checking: false },
      silenceHinted: false,
      notices: {}, // the capture program's notices now active, by code (onCaptureNotice)
      oneSidedHinted: false,
      creditsTold: false,
      lastCoachAt: 0,
      // A recording nobody stops (schedule.js endRules): the question open on the controls, and what it needs to know.
      ask: null, // { kind, at }
      ends: {
        idleSince: null, // paused or both sides muted since
        endedAt: null, // receipt of the latest trusted meeting-ended, cleared when the call returns
        micDetection: null, // latest live mic detection, even when capture could not name the app
        kept: { quiet: null, idle: null },
        asked: { scheduled: false, overtime: false },
      },
      limit: { extraMs: 0, warnedAt: null, asking: false }, // the longest length: Keep going adds to it
      shownAsk: null, // what the controls show now, so a question is sent once
      lastTickAt: null,
      sleptAt: null,
      wokeAt: null,
      startedAt: null,
    };
  }

  /** Opens one live connection for a starting meeting; one that opens after the start was called off is closed. */
  /** A live connection opened before the meeting existed (at the click): it becomes this meeting's. */
  async adoptSocket(m, kind, opening) {
    const ws = await opening;
    if (m.closed || this.m !== m) {
      closeSocket(ws, this.t.socketCloseMs);
      throw cancelledError();
    }
    m.sockets[kind] = ws;
    this.listen(m, kind, ws);
    return ws;
  }

  async openSocket(m, kind) {
    const ws = await this.vdbRead(m, () => m.vdb.websocket(m.collectionId, { timeoutMs: this.t.wsConnectMs }));
    if (m.closed || this.m !== m) {
      closeSocket(ws, this.t.socketCloseMs);
      throw cancelledError();
    }
    m.sockets[kind] = ws;
    this.listen(m, kind, ws);
    return ws;
  }

  /** A folder name that is free for this call. */
  newName(m) {
    // A deleted call can still own an aborted summary or coach promise.
    // Reserve its name until both writers have released their jobs.
    // So does a call that is being deleted. A name nobody can look up now counts as taken.
    const taken = id => {
      if (this.writing?.has(id) || this.deletes.state(id)) return true;
      try { return ['', '.finish', '.rollback'].some(end => !absent(this.deletes.file(id) + end)) || !absent(Gate.tombstonePath(id)); }
      catch (error) { return error.code !== 'ENOENT'; } // no folder of deletions yet
    };
    store.ensureDir(this.paths.meetings);
    const id = P.newMeetingId(m.title, new Date(m.startedAt), candidate =>
      taken(candidate) || fs.existsSync(P.meetingDir(this.d.dataDir, candidate)));
    return { id, taken };
  }

  /** Makes the call's folder with its claim, its record and its log. lines: what the log starts with. */
  claimFolder(m, taken, lines) {
    Gate.claimNew(m.id, c => {
      m.dir = P.meetingDir(this.d.dataDir, m.id);
      try { Claim.begin(c, m.info); } finally { m.claim = c.claim; }
      m.log = new CallLog(c, () => m.info, lines);
      m.job = { id: m.id, source: c.source, ...Gate.whoIs(m.info) };
    }, taken);
    this.writes.hold(m.id); // until Stop, nothing else is written into it
  }

  noteCurrent(m) {
    store.writeJson(this.paths.current, { meeting_id: m.id, dir: m.dir, title: m.title, started_at: m.info.started_at, source: m.source });
  }

  /**
   * Another call is in the live call's folder, or the folder is gone. Nothing there is touched any more: the call goes on
   * in a new one with everything it has so far. The new record is written first, then everything that leads to the call.
   */
  moveCall(m, why) {
    const { id: was } = m, { id, taken } = this.newName(m);
    // Its first line names the folder. In what somebody said, these quotes would be escaped.
    const renamed = line => line.includes('"t":"started"') ? JSON.stringify({ ...JSON.parse(line), meeting_id: id }) : line;
    const next = { id, title: m.title, info: { ...m.info, meeting_id: id }, unwritten: m.unwritten.map(({ line, at }) => ({ line: renamed(line), at })) };
    try {
      this.claimFolder(next, taken, m.log.lines.map(renamed));
    } catch (error) {
      this.discardFolder(next);
      throw error;
    }
    next.log.record = () => m.info;
    Object.assign(m, next, { eventPart: false, transcriptDirty: true });
    this.infoSaved(m, m.infoAt, null); // the new folder began with it
    if (m.marksIn) this.keepMarks(m);
    this.writes.moved(was, m.job);
    if (m.captureSessionId) this.sessions.set(m.captureSessionId, id);
    if (was !== id && this.toldSaved.has(was)) { // what was said of it is taken back under its new name
      this.toldSaved.set(id, this.toldSaved.get(was));
      this.toldSaved.delete(was);
    }
    this.log('warn', 'the live call goes on in a new folder', { reason: why === 'gone' ? 'the old one is gone' : 'another call is in the old one' });
    if (this.m !== m) { // after Stop: what follows may belong to the next recording
      if (this.lastMeeting?.id === was) this.lastMeeting = { ...this.lastMeeting, id, dir: m.dir };
      return;
    }
    this.bindFollowers(id, was);
    try {
      this.noteCurrent(m);
      this.publish();
    } catch (error) {
      this.log('warn', 'current.json write failed', { error: String(error) });
    }
  }

  /** The capture runs: the meeting folder and its first files. Throws if they cannot be written. */
  goLive(m) {
    m.startedAt = Date.now();
    m.clock.start(m.startedAt);
    this.writes.tryDrive();
    const { id, taken } = this.newName(m);
    m.id = id;
    const event = m.event;
    m.info = {
      meeting_id: m.id,
      page_owner: m.pageOwner,
      media_owner: m.pageOwner,
      title: m.title,
      status: 'recording',
      started_at: new Date(m.startedAt).toISOString(),
      ended_at: null,
      source: m.source,
      calendar_event: event ? { id: event.id, start: event.start, end: event.end, link: event.link || null } : null,
      title_source: m.titleSource || 'given', // 'time' ("Meeting at 11:02"), 'card' ("Zoom call"), 'calendar', 'given', later 'ai'
      attendees: m.attendees,
      collection_id: m.collectionId,
      capture_session_id: m.captureSessionId,
      rtstreams: {},
      watchers: [],
      clips: [],
      export: null,
    };
    // The recording is a file the capture program sends after the call; VideoDB keeps no audio during it.
    if (m.localFile) m.info.capture_local = true;
    if (m.fileUnsure) m.info.capture_unsure = true;
    if (m.captureSessionId) this.sessions.set(m.captureSessionId, m.id);
    // The window recorded with the audio: its app's name only, never its title.
    const screen = m.screen && m.screen.app && (SCREEN_LIVE.has(m.screen.state) || m.screen.state === 'failed') ? m.screen : null;
    if (screen) m.info.screen = { app: screen.app, recorded: screen.state !== 'failed', apps: screen.state === 'failed' ? [] : [screen.app] };
    // The screen icon is off again after every recording, so a window is never recorded by surprise in the next one.
    this.next = null;
    this.claimFolder(m, taken);
    this.append(m, { t: 'started', meeting_id: m.id, title: m.title, started_at: m.info.started_at, calendar_event_id: event ? event.id : null }, { must: true });
    if (screen) {
      // What the binary said while it started, now that there is a folder for it.
      if (screen.state !== 'failed') this.append(m, { t: 'window', state: 'recording' });
      if (screen.state === 'minimized' || screen.state === 'hidden') this.append(m, { t: 'window', state: 'suspended', reason: screen.state === 'hidden' ? 'app_hidden' : 'minimized' });
      if (screen.state === 'failed') this.append(m, { t: 'window', state: 'closed', reason: 'start_failed' });
    } else if (m.video === 'placeholder') {
      this.append(m, { t: 'window', state: 'off' }); // the video starts as the gray card
    }
    this.noteCurrent(m);
    this.bindFollowers(m.id);
    this.writeTranscript(m);
    m.saves = this.liveSaves; // from here on a slow disk holds up nothing
    this.reserveMarks(m);
    for (const side of SIDES) m.lastMessageAt[side] = m.startedAt;
    m.live = true;
  }

  /** A meeting folder that a failed start made is removed. The meetings folder (~/Call.md) and what holds it always stay. */
  discardFolder(m) {
    if (!m.dir) return;
    this.dropMarks(m);
    const dir = m.dir;
    m.dir = null;
    this.writes.letGo(m.id);
    try {
      Gate.withRepair(m.id, c => {
        if (m.claim) Claim.verify(c, m.claim);
        const there = store.readJson(path.join(dir, 'info.json'), null);
        if (there && Gate.compare(m.id, Gate.whoIs(m.info), there) === 'another') throw Object.assign(new Error('Another call is in the folder'), { code: 'EANOTHER' });
        fs.rmSync(P.userPath(dir), { recursive: true, force: true });
      }, Gate.whoIs(m.info));
    } catch (error) {
      if (error.code === 'EANOTHER') this.log('warn', 'an unfinished meeting folder was kept', { reason: 'another call is in it' });
      else this.log('warn', 'could not remove the unfinished meeting folder', { error: String(error) });
    }
    // Folders it left empty between it and the meetings folder (none today: meetings sit right in it).
    const root = path.resolve(this.paths.meetings);
    for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
      const rel = path.relative(root, parent);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) break;
      try {
        fs.rmdirSync(P.userPath(parent));
      } catch {
        break;
      }
    }
    try {
      const cur = store.readJson(this.paths.current, {});
      if (cur && cur.meeting_id === m.id) store.writeJson(this.paths.current, {});
    } catch {
      // nothing to undo
    }
  }

  /**
   * Sessions that asked to follow "the next meeting" are bound to this one,
   * so they do not also follow later meetings. A `follow` request (next:
   * true) waits up to a day for that meeting; a `start` entry that never got
   * its meeting is dropped after ten minutes.
   */
  bindFollowers(meetingId, was = null) {
    const file = path.join(this.d.dataDir, 'follow.json');
    try {
      const data = store.readJson(file, null);
      if (!data || !Array.isArray(data.entries)) return;
      const now = Date.now();
      const entries = data.entries
        .filter((e) => e.mode === 'always' || e.meeting_id || now - e.at < (e.next ? FOLLOW_NEXT_MS : FOLLOW_START_MS))
        .map((e) => ((was ? e.meeting_id === was : e.mode === 'meeting' && !e.meeting_id) ? { ...e, meeting_id: meetingId } : e));
      store.writeJson(file, { entries });
    } catch (error) {
      this.log('warn', 'could not bind the sessions that follow this meeting', { error: String(error) });
    }
  }

  /** quiet: the reason is on the controls already (the sign-in question), so only the notification says it. */
  failStart(error, { quiet = false } = {}) {
    const blocked = credits.asInsufficientCredit(error, this.billingUrl());
    if (blocked) return this.blockAccount(blocked);
    if (error && error.code === 'permission_needed') return this.needPermission(error);
    this.track('callmd_recording_start_failed', { error_code: startErrorCode(error) });
    this.lastError = plainStartError(error);
    this.log('error', 'start failed', { error: String((error && error.message) || error), shown: this.lastError });
    this.d.ui.pill(null);
    this.setStatus('idle');
    if (!quiet) this.d.ui.flash({ kind: 'hint', tag: 'Recording', text: `Recording did not start. ${this.lastError}`, ms: 12000 });
    this.d.notify({ title: 'Call.md', body: `Recording did not start. ${this.lastError}` });
    return { ok: false, status: 'idle', message: this.lastError };
  }

  /** reason 'signin': the sign-in was cancelled, and the controls say so with the ways forward. */
  cancelledStart(pending) {
    this.lastError = null;
    this.d.ui.pill(null);
    this.setStatus('idle');
    this.log('info', 'start cancelled', { reason: pending.reason });
    this.track('callmd_recording_start_cancelled', { reason: ['signin', 'quit'].includes(pending.reason) ? pending.reason : 'user' });
    if (pending.reason !== 'quit' && pending.reason !== 'signin') this.d.ui.flash({ kind: 'hint', tag: 'Recording', text: 'Recording cancelled.', ms: 5000 });
    return { ok: false, status: 'idle', cancelled: true, message: 'Recording cancelled.' };
  }

  /** Stop or Quit while starting: the start is called off and everything it opened is closed. */
  async cancelStart(reason = 'user') {
    const pending = this.pending;
    const waiting = this.startPromise;
    if (!pending || !waiting) return { ok: false, status: this.status, message: 'Nothing is recording.' };
    pending.cancel(reason);
    await waiting;
    return { ok: true, status: this.status, cancelled: true, message: 'Recording cancelled.' };
  }

  /** A macOS permission is missing, or was granted but needs a restart: say so on the controls, with the way out. */
  needPermission(error) {
    this.track('callmd_recording_start_failed', { error_code: 'permission_needed' });
    this.lastError = error.message;
    this.log('warn', 'start needs a macOS permission', { permission: error.permission });
    this.setStatus('idle');
    this.d.ui.pill({
      kind: 'permission',
      permission: error.permission,
      text: error.message,
      // The standard card: Allow does the step, the corner × skips it. For Screen & System Audio Recording the card
      // then asks to reopen (main.js), as macOS applies it at the next launch; the microphone counts at the next Record.
      actions: [{ id: 'settings', label: 'Allow', primary: true }],
    });
    this.d.notify({ title: 'Call.md', body: error.message });
    return { ok: false, status: 'permission_needed', permission: error.permission, message: error.message };
  }

  blockAccount(info) {
    const { plan } = info;
    // The Free plan's limit on something other than recordings, or met during one: nothing here stops recording.
    if (plan && (this.m || plan.action !== 'capture_session')) return { ok: false, ...info };
    this.account = { ...info, at: new Date().toISOString() };
    const m = this.m;
    if (!m) this.track('callmd_recording_start_failed', { error_code: plan ? 'free_limit' : 'insufficient_credit' });
    if (plan) this.track('callmd_upgrade_prompt_shown', { place: 'recordings' }); // the card, the notification and the bar: one refused start
    if (m && m.dir) this.append(m, { t: 'account', status: info.status, console_url: info.console_url, message: info.message });
    if (!m) this.status = 'idle';
    this.publish();
    if (m && m.live && !m.creditsTold) {
      m.creditsTold = true;
      this.d.ui.flash({ kind: 'hint', tag: 'Credits', text: 'Out of credits. Still recording; add credits for the live transcript.', ms: 12000 });
    }
    this.d.notify({
      title: 'Call.md',
      body: plan ? credits.planLimitText(plan) : 'Out of VideoDB credits. Add credits to keep recording. No subscription needed.',
      onClick: () => {
        if (plan) this.d.upgradeClicked?.();
        this.d.openExternal(info.console_url);
      },
    });
    return { ok: false, ...this.account };
  }

  /**
   * After the user adds credits: { ok: true } when the balance is above zero
   * again (the "Add credits" state is cleared), or { ok: false, console_url }.
   * When the balance cannot be checked, the start tries and says what is wrong.
   */
  /**
   * The signed-in account changed (signed in, or out): what was known about the last account's credits no
   * longer holds. Clears it, and with someone signed in checks the new account's balance in the background.
   */
  forgetCredits(signedIn) {
    this.balance = null;
    this.balanceTried = 0;
    this.creditCheck = null;
    this.balanceAccount = (this.balanceAccount || 0) + 1; // a read still on its way was for the last account
    if (this.account) {
      this.account = null;
      this.publish();
    }
    if (signedIn) this.recheckCredits().catch(() => {});
  }

  recheckCredits() {
    if (this.creditCheck) return this.creditCheck;
    const account = this.balanceAccount;
    this.creditCheck = (async () => {
      const vdb = await this.client();
      if (!vdb) return { ok: true };
      try {
        const used = this.account?.plan;
        if (used) {
          // The balance says nothing about this one. A plan that can't be read lets the start ask VideoDB itself.
          const plan = await this.readPlan(vdb).catch(() => null);
          if (account !== this.balanceAccount) return { ok: true, checked: false };
          if (plan?.limited && plan.recordings?.remaining === 0) return { ok: false, console_url: this.billingUrl(), plan: used };
        }
        const usage = await withTimeout(this.readClient(vdb, (client) => client.usage()), CREDIT_CHECK_MS, 'The credit check');
        if (account !== this.balanceAccount) return { ok: true, checked: false };
        this.noteBalance(usage);
        const blocked = credits.fromUsage(usage, this.billingUrl());
        if (blocked) {
          this.account = { ...blocked, at: new Date().toISOString() };
          this.publish();
          return { ok: false, console_url: blocked.console_url };
        }
        this.account = null;
        this.publish();
        return { ok: true };
      } catch (error) {
        const blocked = credits.asInsufficientCredit(error, this.billingUrl());
        if (blocked) return { ok: false, console_url: blocked.console_url };
        this.log('warn', 'credit check failed', { error: String(error) });
        return { ok: true, checked: false };
      }
    })().finally(() => {
      if (account === this.balanceAccount) this.creditCheck = null;
    });
    return this.creditCheck;
  }

  /**
   * The app window's credit balance, { balance, currency }, or null while it is not known. Never waits: it gives
   * what was last read, and when that is a minute old reads GET /billing/usage again in the background, then
   * calls onRead. A read that fails leaves it unknown and is not tried again for a minute.
   */
  creditBalance(onRead) {
    if (!this.balanceRead && Date.now() - (this.balanceTried || 0) >= CREDIT_BALANCE_MS) {
      this.balanceTried = Date.now();
      const account = this.balanceAccount;
      this.balanceRead = (async () => {
        const vdb = await this.client();
        if (!vdb) return;
        const usage = await withTimeout(this.readClient(vdb, (client) => client.usage()), CREDIT_CHECK_MS, 'The credit balance');
        if (account === this.balanceAccount) this.noteBalance(usage);
      })()
        .catch((error) => this.log('warn', 'credit balance not read', { error: String(error) }))
        .finally(() => {
          this.balanceRead = null;
          if (onRead) onRead();
        });
    }
    return this.balance ? { ...this.balance } : null;
  }

  /** Every read of GET /billing/usage (the credit check, a recording's start) also keeps the balance for the window. */
  noteBalance(usage) {
    const balance = credits.balanceOf(usage);
    this.balance = Number.isFinite(balance) ? { balance, currency: credits.currencyOf(usage) } : null;
    this.balanceTried = Date.now();
  }

  /** The account's plan from VideoDB, or null when signed out. */
  async readPlan(client) {
    const vdb = client || await this.client();
    if (!vdb) return null;
    return withTimeout(this.readClient(vdb, (c) => c.plan()), CREDIT_CHECK_MS, 'The plan check');
  }

  /**
   * The summary's and the coach's text. A free account may not use the larger model, so when VideoDB refuses the model
   * itself, the same prompt goes once to the smaller one. Every other failure is the caller's, as it is. The larger one is
   * asked first every time: a refusal costs nothing, and someone who has just paid gets it with the next text.
   * A sign-in renewed meanwhile gets each request one more try with the new token. A reply lost while waiting for it
   * is written, and paid for, a second time; never a third.
   * No maxTokens: VideoDB's model thinks before it writes, and a limit counts both. Used up by the thinking, it leaves an
   * empty answer ("Failed to generate text response"). AI_REVIEW_TIMEOUT_MS ends only our wait for one that goes on for too
   * long: VideoDB writes on, and may charge for it.
   * goOn: whether the text is still wanted before another request. Resolves { raw, model, refused }, or null when it isn't.
   */
  async writeText(vdb, collectionId, prompt, { model, ...options }, goOn, what) {
    const unwanted = Symbol('unwanted');
    const account = this.balanceAccount;
    const ask = (name) => {
      let expired = null;
      return this.readClient(vdb, async (client) => {
        if (expired && !await goOn()) return unwanted;
        // Signed in as someone else meanwhile: this call's text is not sent to that account.
        if (expired && account !== this.balanceAccount) throw expired;
        vdb = client;
        return withTimeout(client.generateText(collectionId, prompt, { ...options, model: name }), AI_REVIEW_TIMEOUT_MS, what);
      }, (error) => { expired = error; });
    };
    let refused = null;
    try {
      const raw = await ask(model);
      return raw === unwanted ? null : { raw, model, refused };
    } catch (error) {
      refused = credits.asModelRefusal(error);
      if (!refused) throw error;
      this.log('info', 'VideoDB refused the larger model; the smaller one writes', { free: refused.free });
    }
    if (!await goOn()) return null;
    const raw = await ask(SMALLER_MODEL);
    return raw === unwanted ? null : { raw, model: SMALLER_MODEL, refused };
  }

  /**
   * reason: 'user', 'ended', 'quit', and for a stop nobody asked for (auto)
   * 'limit', 'idle', 'slept' or 'failed'. text: { flash, body } for the
   * announcement, or message (a reason in one sentence) for 'failed'.
   * While starting, 'signin' calls the start off because the sign-in was cancelled.
   */
  async stop(reason = 'user', { auto = false, message = null, text = null } = {}) {
    if (this.pending && !(this.m && this.m.live)) return this.cancelStart(reason === 'quit' || reason === 'signin' ? reason : 'user');
    if (this.stopPromise) return this.stopPromise; // a second Stop gets the first one's result
    const m = this.m;
    if (!m || !m.live) return { ok: false, status: this.status, message: 'Nothing is recording.' };
    this.indexRecording(m.id, m.info);
    this.stopPromise = this.runStop(m, reason === 'signin' ? 'user' : reason, { auto, message, text }).finally(() => {
      this.stopPromise = null;
      this.d.recordingChanged?.();
    });
    return this.stopPromise;
  }

  async runStop(m, reason, { auto, message, text }) {
    m.stopping = true;
    // Observe only the stop that won, before its question is cleared. A
    // diagnostic must never hold up or prevent saving the recording.
    if (auto) {
      try {
        this.d.ui.autoStop?.(reason);
      } catch {}
    }
    if (this.picker && this.picker.m === m) this.picker.done({ cancel: true });
    m.windowPrompt = null;
    this.status = 'stopping';
    this.d.ui.pill(null);
    const endedAt = Date.now();
    const durationSec = Math.round(m.clock.elapsedMs(endedAt) / 1000);
    this.updateMutedSpans(m, endedAt, true);
    this.settleHeard(m);
    const torn = this.teardown(m, { graceful: true }).catch((error) => this.log('warn', 'teardown failed', { error: String(error) })); // first, as in pause()
    await commandOut();
    this.publish();
    await torn;
    await this.lastFileLook(m);
    for (const side of SIDES) this.endAway(m, side, endedAt);

    // Also what a late finish uses, when the last events can't be written now.
    // With what the call learned about itself: a save during the recording may have met a held file.
    const { screen, capture_local, capture_unsure, rtstreams, stored_lines } = m.info;
    m.ending = {
      ended: { ended_at: new Date(endedAt).toISOString(), duration_sec: durationSec, watchers: m.watchers, muted_spans: m.mutedSpans, screen, capture_local, capture_unsure, rtstreams, stored_lines },
      exported: m.localFile ? this.deliveringRecord(m.captureSessionId, endedAt) : { status: 'pending' },
      page: true,
    };
    let saved = false; // null while the call thread is still at it
    let finishing = null;
    // The disk says no, and not because a file is held. The save is tried on, but the person hears it now.
    const refused = new Promise((resolve) => { m.onRefused = () => { m.refused = true; resolve(null); }; });
    try {
      // Until info.json says "processing", the next launch finishes this meeting from its events.
      finishing = this.endCall(m, { reason, duration_sec: durationSec });
      let timer;
      saved = await Promise.race([finishing.then(() => true), refused, new Promise((resolve) => { timer = setTimeout(resolve, this.t.finishWaitMs, null); })]).finally(() => clearTimeout(timer));
    } catch (error) {
      this.log('error', 'saving the meeting files failed', { meeting: m.id, error: String(error) });
    } finally {
      try {
        store.writeJson(this.paths.current, {});
      } catch (error) {
        this.log('warn', 'current.json write failed', { error: String(error) });
      }
      this.lastMeeting = { id: m.id, title: m.title, dir: m.dir, ended_at: new Date(endedAt).toISOString() };
      this.m = null;
      this.status = 'idle';
      try {
        this.publish();
      } catch (error) {
        this.log('warn', 'publish failed', { error: String(error) });
      }
    }
    this.log('info', 'recording stopped', { meeting: m.id, reason, durationSec, saved });
    if (saved === null) finishing.catch(() => {}).then(() => { if (!m.finishLate) this.recordingOver(); });
    else if (!m.finishLate) this.recordingOver(); // or once they are written (turnOver)

    let review = null;
    const card = !auto && reason !== 'quit';
    if (saved) review = this.afterSaved(m, { open: card, quit: reason === 'quit' });
    else if (saved === null) {
      // The call shows as processing and Record works again. What comes after the save, comes then.
      this.log('info', 'the files of the call are still being saved', { meeting: m.id });
      const told = setTimeout(() => {
        if ((this.unfinished.has(m) || m.filesHeld) && !this.quitting && !m.refused) this.sayInterrupted(m, { waits: true });
      }, Math.max(0, this.t.tellWaitsMs - this.t.finishWaitMs));
      told.unref?.();
      finishing.then(() => {
        clearTimeout(told);
        this.afterSaved(m, { quit: this.quitting, late: true });
        if (card && !this.quitting && !this.m && !this.pending) this.savedCard(m, durationSec);
      }, (error) => { clearTimeout(told); this.notSaved(m, error); });
      refused.then(() => { if (!this.closed) this.sayInterrupted(m); });
    } else this.sayInterrupted(m);
    // Nothing here may say that a recording is saved when its file failed.
    const failed = saved !== false && this.recordingFailed(m);
    if (saved !== false && reason !== 'quit') this.toldSaved.set(m.id, null); // one that fails later takes this back (deliveryFailed)
    if (auto) {
      const close = this.announceStop(m, reason, { message, text, failed }, review);
      if (saved !== false && !failed) this.toldSaved.set(m.id, { close, title: clean(m.title, 80), hasLines: m.segments.length > 0 });
    }
    // A stop the person made (or the call ending): the Saved card, saying honestly what was heard, with Open for the call's page.
    else if (card && saved) this.savedCard(m, durationSec);
    this.track('callmd_recording_stopped', { reason, auto: Boolean(auto), seconds: durationSec, saved: Boolean(saved) });
    return { ok: true, status: 'idle', meeting_id: m.id, title: m.title, dir: m.dir, duration_sec: durationSec, reason, saved: Boolean(saved) };
  }

  /** Its file never began, or failed already. */
  recordingFailed(m) {
    return m.fileMissing || this.fileFailed(m.id);
  }

  savedCard(m, durationSec) {
    if (this.recordingFailed(m)) return this.failedCard(m.id);
    this.d.ui.flash({ kind: 'saved', slot: 'saved', tag: 'Saved', text: savedLine(m, durationSec), actions: [{ id: 'open-review', label: 'Open', primary: true }], meeting: m.id });
  }

  /** The call is saved: its recording, page, review and name follow. Answers what afterMeeting says of the review. */
  afterSaved(m, { open = false, quit = false, late = false } = {}) {
    try {
      // A file can arrive, or move on, while the meeting is still being saved.
      if (late || this.delivery.job(m.captureSessionId)?.terminal) this.delivery.save(m.captureSessionId);
      this.pages.update(m.id, { immediate: true });
      this.pollExport(m.id);
      const review = this.afterMeeting(m, { open, quit });
      if (!quit) this.nameMeeting(m.id).catch(() => this.log('warn', 'naming the meeting failed'));
      return review;
    } catch (error) {
      this.log('warn', 'after-meeting work failed', { error: String(error) });
      return null;
    }
  }

  /** The call thread could not save the call after Stop had settled. */
  notSaved(m, error) {
    this.log('error', 'saving the meeting files failed', { meeting: m.id, error: error.code || error.name });
    if (!this.closed && !m.refused) this.sayInterrupted(m);
  }

  /** The files of a stopped call could not be saved now. waits: nothing refused them, the drive just doesn't answer. */
  sayInterrupted(m, { waits = false } = {}) {
    if (m.told) return;
    const say = () => {
      if (m.told || m.infoSaved) return;
      m.told = true;
      const lost = `The recording stopped, but its files couldn't be saved. Make sure the drive has free space and is connected. ${m.unwritten.length && !m.marksKept
        ? 'Call.md finishes the call the next time it starts, but the end of the transcript may be missing.' : 'Call.md finishes them the next time it starts.'}`;
      this.d.ui.flash({ kind: 'hint', slot: 'not-saved', tag: 'Recording', text: lost, ms: 15000 });
      if (!waits) this.d.saveInterrupted?.();
      const close = this.d.notify({ title: 'Call.md', body: lost });
      m.takeBack = () => {
        this.d.ui.flash({ slot: 'not-saved', clear: true });
        if (typeof close === 'function') close();
      };
    };
    if (!m.unwritten.length || m.marksKept) return say();
    this.keepMarks(m); // which of the two is true is known in a moment
    Promise.race([m.marksWork, sleep(MARKS_SAY_MS)]).then(say);
  }

  /**
   * A stop nobody asked for (the length limit, a quiet or idle meeting, a
   * long sleep, a failure): the controls and a notification say why, and the
   * notification opens the call review when there is one. failed: its file failed, so only the reason is said
   * (text.why, for a stop with words of its own) and nothing about saving. Returns what removes the notification.
   */
  announceStop(m, reason, { message = null, text = null, failed = false } = {}, review = null) {
    const title = clean(m.title, 80);
    let said =
      text ||
      (reason === 'limit'
        ? {
            flash: `Stopped at the ${S.limitName(this.limitMs(m))}. Everything up to now is saved.`,
            body: `"${title}" reached the ${S.limitName(this.limitMs(m))}, so Call.md stopped recording. Everything up to then is saved.`,
          }
        : reason === 'ended'
          ? { flash: 'Stopped because the meeting went quiet. Everything is saved.', body: `"${title}" went quiet, so Call.md stopped recording.` }
          : {
              flash: `${sentence(message) || 'The recording stopped.'} What was recorded until then is saved.`,
              body: `${sentence(message) || 'The recording stopped.'} What was recorded until then is saved.`,
            });
    if (failed) {
      const why =
        (text && text.why) ||
        (reason === 'limit' ? `Stopped at the ${S.limitName(this.limitMs(m))}.` : reason === 'ended' ? 'Stopped because the meeting went quiet.' : sentence(message) || 'The recording stopped.');
      const flash = `${why} ${failedText(m.segments.length > 0)}`;
      said = { flash, body: `"${title}": ${flash}` };
    }
    this.d.ui.flash({ kind: 'hint', tag: 'Recording stopped', text: said.flash, ms: 15000 });
    const ready = review && review.ready;
    return this.d.notify({
      title: 'Call.md',
      body: ready ? `${said.body} Click to open your call.` : said.body,
      ...(ready ? { onClick: () => this.openReviewPage(m.id) } : {}),
    });
  }

  /**
   * Closes what a meeting opened. graceful (a real stop): the capture stops
   * first, then VideoDB is asked to finish the last words and gets a moment
   * to send them, then the connections close in parallel, each cut after a
   * few seconds. On a dead network this still ends within about eight seconds.
   */
  async teardown(m, { graceful = false } = {}) {
    m.closed = true;
    for (const hb of Object.values(m.heartbeats)) if (hb) hb.stop();
    for (const wake of [...m.wakers]) wake();
    const capture = m.capture
      ? m.captureQueue.then(() => m.capture.stop()).catch((e) => this.log('warn', 'capture stop failed', { error: String(e) }))
      : Promise.resolve();
    if (graceful) {
      await Promise.race([capture, sleep(this.t.captureStopWaitMs)]);
      try {
        await this.finishTranscripts(m);
      } catch (error) {
        this.log('warn', 'finishing the transcript failed', { error: String(error) });
      }
    }
    await Promise.all(Object.values(m.sockets).map((ws) => closeSocket(ws, this.t.socketCloseMs)));
    // A capture that is hung does not hold up saving the meeting: after a few seconds its process is ended.
    const stopped = await Promise.race([capture.then(() => true), sleep(this.t.captureStopCapMs).then(() => false)]);
    if (!stopped && m.capture) {
      this.log('warn', 'the capture did not stop in time, ending it');
      m.capture.kill();
    }
  }

  /** At stop: VideoDB finishes the words it has, and stretches the live connection missed are filled in, all within a few seconds. */
  async finishTranscripts(m) {
    const deadline = mono() + this.t.finalLinesMs;
    const left = () => Math.max(0, deadline - mono());
    const stops = SIDES.filter((side) => m.streams[side] && m.transcribing[side] && !m.socketDown[side]).map((side) => {
      m.transcribing[side] = false;
      this.notHeard(m, side);
      return withTimeout(this.vdbCall(m, () => m.vdb.stopTranscript(m.streams[side])), this.t.finalLinesMs, 'The transcript stop').catch((error) =>
        this.log('info', 'transcript stop at the end failed', { side, error: String(error) })
      );
    });
    for (const side of SIDES) if (m.socketDown[side]) this.closeGap(m, side, Date.now());
    const fills = m.gaps.filter((g) => !g.filled && g.to !== null).map((g) => this.backfill(m, g));
    if (!stops.length && !fills.length) return;
    await Promise.race([Promise.all(stops), sleep(left())]);
    const minUntil = mono() + Math.min(this.t.finalMinMs, left());
    while (mono() < deadline && (mono() < minUntil || SIDES.some((side) => m.interim[side] && !m.socketDown[side]))) await sleep(50);
    await Promise.race([Promise.all(fills), sleep(left())]);
  }

  // ------------------------------------------------------------- live data

  listen(m, kind, ws) {
    m.lastMessageAt[kind] = Date.now();
    if (m.heartbeats[kind]) m.heartbeats[kind].stop();
    m.heartbeats[kind] = watchSocket(ws, {
      everyMs: this.t.pingEveryMs,
      deadAfterMs: this.t.pingDeadMs,
      onDead: (lastSeen) => {
        m.lostSince[kind] = lastSeen;
        this.log('warn', 'a live connection stopped answering, reconnecting', { kind });
      },
    });
    (async () => {
      try {
        for await (const msg of ws.receive()) {
          if (this.m !== m) break;
          m.lastMessageAt[kind] = Date.now();
          try {
            this.onMessage(m, kind, msg);
          } catch (error) {
            this.log('warn', 'a live message could not be handled', { kind, error: String(error) });
          }
        }
      } catch (e) {
        if (this.m === m && !m.stopping && !m.closed) this.log('warn', 'websocket ended', { kind, error: String(e) });
      }
      if (m.heartbeats[kind] && m.sockets[kind] === ws) m.heartbeats[kind].stop();
      if (this.m === m && !m.stopping && !m.closed) this.socketDropped(m, kind, ws);
    })();
  }

  onMessage(m, kind, msg) {
    if (!msg || typeof msg !== 'object') return;
    const event = String(msg.event || '');
    if (event.startsWith('capture_session.')) {
      if (event === 'capture_session.failed') this.captureSessionFailed(m, msg.data && msg.data.error && msg.data.error.message);
      return;
    }
    const channel = msg.channel || msg.type || msg.event_type;
    if (channel === 'alert') return this.onAlert(m, kind, msg);
    if (kind === 'session' || !m.dir) return;
    const caption = T.captionFromMessage(msg, kind);
    const line = T.transcriptEventFromMessage(msg, kind);
    const status = channel === 'rtstream' && msg.data ? msg.data.type : null;
    const began = status === 'transcript_started';
    // It started again without being asked to: the speakers' letters begin again too, so nobody keeps one from before.
    if (began && m.transcribing[kind] && m.startWait[kind] === null) m.transcriptRun[kind] += 1;
    if (channel === 'transcript' || began) m.startWait[kind] = null;
    if (caption || began) m.liveBegan = true;
    if (caption || began) this.liveHeard(m, kind, line, began);
    // Not asked for: its status says whether it is so, at the next look.
    if (status === 'transcript_stopped' && m.transcribing[kind]) m.stored[kind].nextAt = Date.now();
    if (caption || began) this.liveAgain(m, kind, line);
    if (line || began) this.heardAgain(m, kind, line);
    // A labelled line belongs to a person: the run of this side's transcript and the letter ("2B").
    if (line && line.spk) line.who = SP.keyOf(m.transcriptRun[kind], line.spk);
    if (caption) {
      m.interim[kind] = !caption.final;
      // With labels on, the controls say who: a final line's person, or "···" while a line is still being spoken.
      if (kind === 'them' && m.labelled.them) {
        caption.labelled = true;
        if (caption.final && line && line.who) caption.who = line.who;
      }
    }
    if (line && line.who && SP.see(m.people, line.who)) this.publish();
    const isNew = line ? this.addLine(m, line) : false;
    if (caption && line) {
      caption.said = line.start; // where a line that comes late goes (lateLines)
      if (!isNew && m.startedAt) caption.known = true; // read from VideoDB's stored lines before it came live: it shows already
    }
    if (caption && !m.paused && this.d.ui.caption) this.d.ui.caption(caption);
  }

  /**
   * Keeps one final transcript line, with times from the meeting start
   * (never below zero, for a server clock a little behind). False when it
   * repeats a line already kept: slackSec is how far apart two copies may start.
   */
  addLine(m, line, slackSec = 0.05) {
    if (!m.dir || !m.startedAt) return false;
    const start = Math.max(0, (line.start - m.startedAt) / 1000);
    const end = Math.max(start, (line.end - m.startedAt) / 1000);
    if (m.lines.has(line.src, line.text, start, slackSec)) return false;
    m.lines.add(line.src, line.text, start);
    m.stored[line.src].lastEnd = Math.max(m.stored[line.src].lastEnd, line.end);
    this.append(m, line);
    const segment = { src: line.src, ...(line.who ? { who: line.who } : {}), text: line.text, start, end };
    m.segments.push(segment);
    m.transcriptDirty = true;
    if (m.tips && m.tips.length) this.resolveTips(m, segment);
    return true;
  }

  onAlert(m, kind, msg) {
    if (!m.dir) return;
    const data = (msg.data && typeof msg.data === 'object' ? msg.data : {}) || {};
    const eventId = msg.event_id || data.event_id || data.eventId || null;
    const watcher = m.watchers.find((w) => w.event_id === eventId) || m.watchers.find((w) => w.label === (msg.label || data.label));
    const label = watcher ? watcher.label : clean(msg.label || data.label || 'Live agent', 60);
    const text = clean(data.text || data.explanation || data.summary || msg.text || '', 400);
    this.append(m, { t: 'alert', label, text, src: kind, watcher_id: watcher ? watcher.id : null });
    this.d.ui.flash({ kind: 'alert', tag: label, text: text || `${kind === 'me' ? 'You' : 'They'} triggered it.` });
  }

  /** VideoDB stopped the capture session: a starting recording is called off, a running one stops and says why. */
  captureSessionFailed(m, reason) {
    if (this.m !== m || m.stopping || m.closed) return;
    const why = clean(reason, 200) || 'VideoDB stopped the capture session.';
    if (!m.live) {
      if (this.pending) this.pending.cancel('failed', new Error(`VideoDB stopped the recording before it started. ${sentence(why)}`));
      return;
    }
    this.notice(m, 'error', `Recording failed: ${why}`);
    this.track('callmd_recording_failed', { stage: 'capture', error_code: 'capture_stopped' });
    this.stop('failed', { auto: true, message: `VideoDB stopped the recording. ${sentence(why)}` }).catch((e) => this.log('error', 'stop failed', { error: String(e) }));
  }

  /** A live connection ended while the meeting runs: note the gap and keep trying to reconnect. */
  socketDropped(m, kind, ws) {
    if (m.sockets[kind] !== ws || m.closed || m.stopping || this.m !== m) return;
    const now = Date.now();
    // A dead connection is noticed up to a minute late: what it missed counts from its last sign of life.
    const beat = m.heartbeats[kind];
    const from = Math.min(now, m.lostSince[kind] ?? (beat && beat.pongs > 0 ? beat.lastSeen : now));
    m.lostSince[kind] = null;
    if (!m.socketDown[kind]) m.socketDown[kind] = now;
    if (kind === 'session') {
      m.sessionWatch.dropped = true;
    } else {
      const wasOn = m.transcribing[kind];
      m.transcribing[kind] = false; // the transcript went with the connection
      this.notHeard(m, kind, from);
      m.interim[kind] = false;
      if (m.live && wasOn) this.liveAway(m, kind, from, now);
      if (m.live && wasOn && !m.gaps.some((g) => g.side === kind && g.to === null)) m.gaps.push({ side: kind, from, to: null, filled: false });
    }
    this.log('warn', 'live connection dropped', { kind });
    this.reconnect(m, kind);
  }

  /** Reconnects every time a connection drops, waiting 1, 2, 4, 8 and 15 s between tries, then 30 s, for as long as the meeting runs. */
  async reconnect(m, kind) {
    if (m.reconnecting[kind]) return;
    m.reconnecting[kind] = true;
    try {
      for (let attempt = 0; ; attempt += 1) {
        await this.pauseFor(m, this.t.reconnectMs[attempt] ?? this.t.reconnectEveryMs);
        if (this.m !== m || m.closed || m.stopping) return;
        let ws;
        try {
          ws = await this.vdbRead(m, () => m.vdb.websocket(m.collectionId, { timeoutMs: this.t.wsConnectMs }));
        } catch (error) {
          if (attempt < 3 || attempt % 10 === 0) this.log('warn', 'live connection not back yet', { kind, attempt, error: String(error) });
          continue;
        }
        if (this.m !== m || m.closed || m.stopping) {
          closeSocket(ws, this.t.socketCloseMs);
          return;
        }
        this.socketBack(m, kind, ws);
        return;
      }
    } finally {
      m.reconnecting[kind] = false;
    }
  }

  socketBack(m, kind, ws) {
    const old = m.sockets[kind];
    m.sockets[kind] = ws;
    m.socketDown[kind] = null;
    if (old && old !== ws) closeSocket(old, this.t.socketCloseMs);
    this.listen(m, kind, ws);
    this.log('info', 'live connection back', { kind });
    if (kind === 'session') return;
    const gap = this.closeGap(m, kind, Date.now());
    // VideoDB may take the transcript for running and leave the new connection out: its stored lines are read until lines come.
    if (gap || m.away[kind]) this.fetchStored(m, kind, gap ? gap.from : m.away[kind].from);
    // The transcript starts again on the new connection, then the words it missed are fetched from VideoDB.
    this.syncTranscript(m, kind).then(() => (gap ? this.backfill(m, gap) : null));
    this.rebindAlerts(m, kind).catch((e) => this.log('warn', 'live agents did not follow the new connection', { error: String(e) }));
  }

  /** A side's live lines stopped coming, as far as is known since `from`. */
  liveAway(m, side, from, now = Date.now()) {
    const since = Math.max(from, m.startedAt);
    this.notHeard(m, side, since);
    const away = m.away[side];
    if (away) {
      away.from = Math.min(away.from, since);
      return;
    }
    m.away[side] = { from: since, noticed: now };
    this.log('info', 'live lines stopped', { side, away_ms: now - since });
  }

  /**
   * A side's lines come again: VideoDB said its transcript started, or sent words. Only words spoken after the loss was
   * noticed count: older ones were still on their way, up to a minute late. While the capture still says that its live
   * streams are lost, only such words do.
   */
  liveAgain(m, side, line = null) {
    const away = m.away[side];
    if (!away || m.socketDown[side]) return;
    if (line ? line.end <= away.noticed : m.notices.LIVE_UNAVAILABLE) return;
    this.endAway(m, side, Date.now());
    // Said only to take the first message back, and only once every side that can speak is heard again.
    if (!m.awayTold || SIDES.some((s) => m.away[s] && !m.muted[s])) return;
    m.awayTold = false;
    this.notice(m, 'info', 'The live transcript is back.');
    this.d.ui.flash({ kind: 'hint', tag: 'Live transcript', text: 'The live transcript is back.', ms: 6000 });
  }

  /** A side is wanted again (unmuted, or the recording resumed): what it says from now on is missed while live is still lost. */
  liveWanted(m, sides = SIDES, now = Date.now()) {
    if (m.paused) return;
    for (const side of sides) {
      if (m.muted[side] || !m.streams[side]) continue;
      Object.assign(m.stored[side], { heardAt: now, wantedAt: now, noCredit: false, told: false });
      if (!m.stored[side].fetching) m.stored[side].nextAt = 0;
      if (m.away[side]) Object.assign(m.away[side], { noticed: now, gaveUp: false });
      else if (m.socketDown[side] || m.notices.LIVE_UNAVAILABLE) this.liveAway(m, side, now, now);
    }
  }

  /** Notes the stretch in events.jsonl: after the call it is filled in from the finished recording. */
  endAway(m, side, to) {
    const away = m.away[side];
    if (!away) return;
    m.away[side] = null;
    this.log('info', 'live lines come again', { side, away_ms: to - away.from });
    if (to - away.from < LIVE_GAP_MIN_MS) return;
    const other = side === 'me' ? 'them' : 'me';
    this.append(m, { t: 'live_gap', src: side, from: away.from, to, other_on: this.heardFrom(m, other, away.from - T.GAP_TURN_SEC * 1000, to), ...(m.absent[other] ? { other_absent: true } : {}) });
  }

  /** A side is certainly transcribed from now on: VideoDB said it began, or sent a line, which is proof from the line's own start. */
  heardAgain(m, side, line = null) {
    if (m.away[side] || (line && !m.transcribing[side])) return;
    const last = m.heard[side][m.heard[side].length - 1];
    if (last && last.to === null) return;
    const from = Math.max(line ? line.start : Date.now(), m.startedAt);
    if (line && last && line.end <= last.to) return; // spoken before it stopped, and only now here
    m.heard[side].push({ from: Math.max(from, last ? last.to : 0), to: null });
  }

  /** From this time on nothing says that a side is transcribed, until heardAgain. */
  notHeard(m, side, at = Date.now()) {
    const list = m.heard[side];
    while (list.length && list[list.length - 1].from >= at) list.pop();
    const last = list[list.length - 1];
    if (last) last.to = Math.min(last.to ?? at, at);
  }

  /**
   * When a side was certainly transcribed between two times, noted with the other side's loss: only there can a word of the
   * recording be given to the side that was lost. A side that isn't recorded says nothing, which is as certain.
   */
  heardFrom(m, side, from, to) {
    if (m.absent[side]) return [[from, to]];
    return m.heard[side].map((x) => [Math.max(x.from, from), Math.min(x.to ?? to, to)]).filter(([a, b]) => b > a);
  }

  /**
   * At Stop: a connection can be dead without having been noticed yet. One that missed an answer counts as lost since its
   * last sign of life; and with a loss on the other side open, no side is known to be heard after its last one.
   */
  settleHeard(m) {
    const now = Date.now();
    const open = SIDES.some((side) => m.away[side]);
    for (const side of SIDES) {
      const beat = m.heartbeats[side];
      if (m.away[side] || !m.transcribing[side] || !beat || !(beat.pongs > 0)) continue;
      if (now - beat.lastSeen > this.t.pingEveryMs * 1.5) this.liveAway(m, side, beat.lastSeen, now);
      else if (open) this.notHeard(m, side, beat.lastSeen);
    }
  }

  closeGap(m, side, at) {
    const gap = m.gaps.find((g) => g.side === side && g.to === null);
    if (gap) gap.to = at;
    return gap || null;
  }

  /** Fills in the lines a side's connection missed while it was down, from VideoDB's stored transcript. */
  backfill(m, gap) {
    if (gap.filled) return Promise.resolve();
    if (gap.filling) return gap.filling;
    gap.filling = (async () => {
      try {
        const lines = await this.vdbRead(m, () => m.vdb.transcriptBetween(m.streams[gap.side], gap.from - 5000, (gap.to || Date.now()) + 5000));
        const added = this.withoutMuted(m, gap.side, lines).filter((l) => this.addLine(m, { t: 'transcript', ts: Date.now(), src: gap.side, text: l.text, start: l.start, end: l.end, backfill: true }, 1.5));
        gap.filled = true;
        this.lateLines(m, gap.side, added);
        if (added.length) this.log('info', 'filled in the lines the live connection missed', { side: gap.side, added: added.length });
      } catch (error) {
        this.log('warn', 'could not fetch the lines the live connection missed', { side: gap.side, error: String(error) });
      } finally {
        gap.filling = null;
      }
    })();
    return gap.filling;
  }

  // ------------------------------------------- lines VideoDB wrote down and did not send

  /*
   * VideoDB can take an open connection for gone and never send on it again, while it goes on transcribing the side and
   * storing its lines. A start is then answered "already running", and the new connection is not used. So the app doesn't
   * count on being sent everything: a side that is quiet is asked about, and one whose lines VideoDB has and the app lacks
   * is read every few seconds (fetchStored) until live words come again. Nothing that runs at VideoDB is stopped for this.
   * A line read this way has no speaker letter: nothing says that VideoDB's letters are still the ones from before.
   */

  /** Live words, or VideoDB's word that the transcript started, came for a side. */
  liveHeard(m, side, line, began, now = Date.now()) {
    const s = m.stored[side];
    s.heardAt = now;
    s.wantedAt = null;
    if (line) s.liveEnd = Math.max(s.liveEnd, line.end);
    if (!s.fetching) {
      if (!s.suspect.size) s.nextAt = 0; // the quiet begins anew
      return;
    }
    // Older words can still be on their way: only ones said since then prove that lines come again.
    if (s.last || !(began || (line && line.end > s.since))) return;
    s.last = true;
    s.nextAt = now + this.spread(this.t.storedSureMs);
  }

  spread(ms) {
    return ms + Math.random() * this.t.storedSpreadMs;
  }

  /** From now on a side's stored lines are read, from a minute before `from` on. */
  fetchStored(m, side, from, now = Date.now()) {
    const s = m.stored[side];
    const mark = Math.min(from, s.lastEnd || from);
    s.mark = s.fetching ? Math.min(s.mark, mark) : mark;
    if (!s.fetching) this.log('info', "reading the lines VideoDB stored, as live ones don't come", { side });
    Object.assign(s, { fetching: true, last: false, since: now, newAt: now, errors: 0, suspect: new Set(), nextAt: now + this.spread(this.t.storedEveryMs) });
  }

  /** A tick: asks about a side that is quiet, or reads the lines of one whose live lines stopped. */
  watchStored(m, side, now) {
    const s = m.stored[side];
    if (s.busy || !m.streams[side] || m.paused || m.muted[side] || m.socketDown[side] || !(s.fetching || m.transcribing[side])) return;
    if (now < (s.nextAt || (s.heardAt ?? now) + this.t.storedQuietMs)) return;
    this.lookAtStored(m, side).catch((e) => this.log('warn', 'reading stored lines failed', { side, error: String(e) }));
  }

  /**
   * What VideoDB has of a side from a time on, and whether it still transcribes it: { missing, all, status }, or null when it
   * did not say or the call moved on meanwhile. The status is asked for whenever nothing new was said.
   */
  async askStored(m, side, from, { always = false } = {}) {
    const s = m.stored[side];
    const run = m.transcriptRun[side];
    s.busy = true;
    try {
      const all = await withTimeout(this.vdbRead(m, () => m.vdb.transcriptBetween(m.streams[side], Math.max(from - 60_000, m.startedAt - 60_000), Infinity, { quick: true })), this.t.requestMs, 'The stored lines');
      const missing = this.withoutMuted(m, side, all.filter((l) => !m.lines.has(side, l.text, Math.max(0, (l.start - m.startedAt) / 1000))));
      let status = null;
      if (always || !missing.length) {
        status = await withTimeout(this.vdbRead(m, () => m.vdb.transcriptStatus(m.streams[side])), this.t.requestMs, 'The transcript status').catch((e) => {
          this.log('info', 'the transcript status could not be read', { side, error: String(e) });
          return null;
        });
      }
      s.errors = 0;
      if (this.m !== m || m.closed || m.stopping) return null;
      // Muted, paused or started again meanwhile: the status is that of before.
      const same = run === m.transcriptRun[side] && !m.paused && !m.muted[side] && !m.socketDown[side];
      return { all, missing, status: same ? status : null };
    } catch (error) {
      s.errors += 1;
      const said = Number(error?.response?.headers?.['retry-after']) * 1000;
      const wait = Math.min(this.t.storedErrorMaxMs, this.t.storedEveryMs * 2 ** (s.errors - 1));
      s.nextAt = Date.now() + this.spread(Math.max(s.fetching ? wait : this.t.storedAskMs, said > 0 ? said : 0));
      if (s.errors === 1) this.log('info', 'the stored lines could not be read', { side, error: String(error) });
      return null;
    } finally {
      s.busy = false;
    }
  }

  async lookAtStored(m, side) {
    const s = m.stored[side];
    const was = s.fetching;
    const last = s.last;
    const r = await this.askStored(m, side, was ? s.mark : s.lastEnd || m.startedAt, { always: !was });
    if (!r) return;
    const now = Date.now();
    if (was) {
      if (this.keepStored(m, side, r.missing)) s.newAt = now;
      for (const l of r.all) s.mark = Math.max(s.mark, l.end);
      s.nextAt = now + this.spread(now - s.newAt >= this.t.storedSlowAfterMs ? this.t.storedSlowMs : this.t.storedEveryMs);
      if (last && s.last) {
        Object.assign(s, { fetching: false, last: false, nextAt: 0 });
        this.log('info', 'live lines are here again, and the stored ones are read', { side });
      }
    } else {
      const keyOf = (l) => `${l.start}|${l.text}`;
      const sure = r.missing.filter((l) => s.suspect.has(keyOf(l)));
      if (sure.length) {
        const off = sure.some((l) => l.end > s.liveEnd);
        this.keepStored(m, side, r.missing);
        s.suspect = new Set();
        // Older than the newest live line: that one was lost on its way, and lines do come.
        if (off) this.fetchStored(m, side, s.lastEnd, now);
        else s.nextAt = now + this.spread(this.t.storedAskMs);
      } else {
        s.suspect = new Set(r.missing.map(keyOf));
        s.nextAt = now + this.spread(r.missing.length ? this.t.storedSureMs : this.t.storedAskMs);
      }
    }
    if (r.status?.status === 'stopped') this.transcriptHalted(m, side, r.status);
  }

  /** Stored lines without the ones said while the side was muted or the call paused. The log has their number, never a word. */
  withoutMuted(m, side, lines) {
    const muted = T.saidWhileMuted(m.halts, side, this.t.muteEdgeMs);
    const { leftOut } = m.stored[side];
    const before = leftOut.size;
    const kept = [];
    for (const l of lines) {
      if (muted(l)) leftOut.add(l.start);
      else kept.push(l);
    }
    if (leftOut.size > before) this.log('info', 'stored lines from a muted or paused time were left out', { side, lines: leftOut.size - before });
    return kept;
  }

  /** Keeps stored lines the app lacks, as lines that came. How many were new. */
  keepStored(m, side, lines) {
    const kept = [];
    for (const l of lines) {
      const line = { t: 'transcript', ts: Date.now(), src: side, text: l.text, start: l.start, end: l.end, backfill: true };
      this.liveAgain(m, side, line);
      this.heardAgain(m, side, line);
      if (this.addLine(m, line)) kept.push(l);
    }
    this.lateLines(m, side, kept);
    if (kept.length) this.log('info', 'lines VideoDB stored and did not send', { side, added: kept.length });
    return kept.length;
  }

  /** Lines read later go to the live transcript too, at their place: when each was said, and its times in the recording. */
  lateLines(m, side, lines) {
    if (!lines.length || !this.d.ui.lateLines || this.m !== m || m.closed || m.stopping || !m.clock) return;
    this.d.ui.lateLines(lines.map((l) => ({ src: side, text: l.text, said: l.start, at: m.clock.atMs(l.start), until: m.clock.atMs(l.end) })));
  }

  /**
   * VideoDB doesn't transcribe a side that is wanted: a stop took effect late, or a start after one failed. It is started
   * again, without a stop, now and at each later look until it works; not for lack of credit. What is said meanwhile is lost.
   */
  transcriptHalted(m, side, { at, reason }) {
    const s = m.stored[side];
    const now = Date.now();
    const from = Math.min(now, Math.max(at ?? s.lastEnd, s.lastEnd, m.startedAt));
    this.log('warn', 'VideoDB stopped transcribing a side', { side, reason: clean(reason, 60) || null });
    if (!m.away[side]) this.liveAway(m, side, from, now);
    m.transcribing[side] = false;
    m.startWait[side] = null;
    this.fetchStored(m, side, from, now);
    s.nextAt = now + this.spread(this.t.storedAskMs);
    if (s.noCredit || /credit|balance/i.test(reason || '')) return;
    this.syncTranscript(m, side).then(() => {
      if (m.transcribing[side]) s.nextAt = Math.min(s.nextAt, Date.now() + this.spread(this.t.storedEveryMs));
    });
  }

  /**
   * A started transcript never said that it started. If VideoDB has lines said since then, it runs and only sends nothing:
   * they are read. If it has none, the transcript is stopped and started, at most transcriptRestarts times for a side.
   */
  async neverStarted(m, side, now) {
    const s = m.stored[side];
    if (s.busy || now < s.startAt) return;
    const since = m.startWait[side];
    const r = await this.askStored(m, side, Math.min(since, s.lastEnd || since), { always: true });
    if (this.m !== m || m.closed || m.stopping || m.startWait[side] !== since || !m.transcribing[side] || m.paused || m.muted[side] || m.socketDown[side]) return;
    if (!r && !s.asked) {
      s.asked = true;
      s.startAt = Date.now() + this.spread(this.t.storedEveryMs); // one more question before anything is stopped
      return;
    }
    Object.assign(s, { startAt: 0, asked: false });
    if (r) this.keepStored(m, side, r.missing);
    if (r?.status?.status === 'stopped') return this.transcriptHalted(m, side, r.status);
    const runs = r && r.all.some((l) => l.end > since);
    if (!runs && m.transcriptRestarts[side] < this.t.transcriptRestarts) return this.restartTranscript(m, side);
    m.startWait[side] = null;
    this.fetchStored(m, side, s.lastEnd || since);
  }

  /** Live agents' alerts are tied to a connection: after a reconnect they are made again on the new one. */
  async rebindAlerts(m, side) {
    const ws = m.sockets[side];
    if (!m.liveIndexes[side] || !ws || !m.watchers.length) return;
    for (const watcher of m.watchers) {
      const alert = watcher.alerts.find((a) => a.src === side);
      if (!alert) continue;
      try {
        const alertId = await this.vdbCall(m, () => m.vdb.createAlert(m.liveIndexes[side], watcher.event_id, ws.connectionId));
        const old = alert.alert_id;
        alert.alert_id = alertId;
        if (old && old !== alertId) Promise.resolve(m.liveIndexes[side].disableAlert(old)).catch(() => {});
      } catch (error) {
        this.log('warn', 'a live agent did not follow the new connection', { watcher: watcher.id, error: String(error) });
      }
    }
    if (m.info) {
      m.info.watchers = m.watchers;
      this.saveInfo(m, 'reconnected');
    }
  }

  /** Drops a connection on purpose (it went silent, or the computer slept); the usual reconnect follows. */
  dropSocket(m, kind, why, since = null) {
    const ws = m.sockets[kind];
    if (!ws || m.socketDown[kind] || m.closed) return;
    m.lostSince[kind] = since;
    this.log('info', 'dropping a live connection', { kind, why });
    terminate(ws);
  }

  /** Waits ms, or less when the computer wakes up or the meeting ends. hold: gets what ends this wait alone. */
  pauseFor(m, ms, hold = null) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        m.wakers.delete(done);
        resolve();
      };
      timer = setTimeout(done, ms);
      if (timer.unref) timer.unref();
      m.wakers.add(done);
      if (hold) hold(done);
    });
  }

  // Writes may already have taken effect. Only explicit reads can run twice.
  vdbRead(m, fn) {
    return this.vdbCall(m, fn, { read: true });
  }

  async vdbCall(m, fn, { read = false } = {}) {
    const key = await this.d.auth.credential();
    if (!key) throw Object.assign(new Error(this.credentialMessage()), { status: 401 });
    if (key !== m.vdb.apiKey) await this.renewClient(m, key);
    const used = m.vdb;
    try {
      return await fn();
    } catch (error) {
      if (!isAuthError(error) || this.m !== m || m.closed) throw error;
      // A slower 401 may belong to a client another request already replaced.
      if (m.vdb === used) await this.renewClient(m).catch(() => false);
      if (!read || m.vdb === used || this.m !== m || m.closed) throw error;
      return fn();
    }
  }

  renewClient(m, currentKey) {
    if (!m.renewing) {
      m.renewing = (async () => {
        const key = currentKey || (await this.d.auth.credential({ refresh: true, used: m.vdb.apiKey }));
        if (!key || key === m.vdb.apiKey) return false;
        const vdb = this.newClient(key);
        // Streams and indexes carry the credential they were fetched with: fetch them again.
        try {
          if (m.captureSessionId) {
            const found = await vdb.sessionStreams(m.captureSessionId, m.collectionId);
            for (const side of SIDES) {
              if (found[side] && m.streams[side] && found[side].id === m.streams[side].id) m.streams[side] = found[side];
              const index = m.liveIndexes[side];
              if (index && index.rtstreamIndexId && m.streams[side] && typeof m.streams[side].getSceneIndex === 'function') {
                m.liveIndexes[side] = await m.streams[side].getSceneIndex(index.rtstreamIndexId).catch(() => index);
              }
            }
          }
        } catch (error) {
          // Leave the old client in place so the next operation tries to
          // acquire fresh stream handles again instead of using stale ones.
          this.log('warn', 'could not refresh the streams after signing in again');
          throw error;
        }
        m.vdb = vdb;
        this.log('info', 'the meeting continues with a fresh sign-in');
        return true;
      })().finally(() => {
        m.renewing = null;
      });
    }
    return m.renewing;
  }

  notice(m, level, message, more = {}) {
    this.log(level, message);
    if (m && m.dir) this.append(m, { t: 'notice', level, message, ...more });
  }

  /** A warning the user must see: on the controls, and in events.jsonl for Claude. */
  warn(m, text, tag = 'Live transcript', ms = 12000) {
    this.notice(m, 'warn', text);
    this.d.ui.flash({ kind: 'hint', tag, text, ms });
  }

  /**
   * Adds an event to events.jsonl. It waits in memory with its own time, in order, until it is known to be in the file, so
   * neither a slow disk nor a file held by another program gets in the way of what the person asked for.
   * must: throws when it cannot be written now (the first event of a recording, which the main thread writes).
   */
  append(m, event, { must = false } = {}) {
    this.keepEvent(m, event);
    this.save(m);
    if (must && m.eventError) throw m.eventError;
  }

  /** The event with its time, in memory only until save. The order here is the order in the file. */
  keepEvent(m, event) {
    const e = { ts: Date.now(), ...event };
    if (['muted', 'paused', 'resumed'].includes(e.t)) m.halts.push(e);
    if (!m.dir || m.finished) return null;
    m.lastLineAt = mono();
    m.unwritten.push({ line: JSON.stringify(e), at: m.lastLineAt });
    const mark = Marks.markOf(e);
    if (mark) m.marks.push(mark);
    return e;
  }

  /**
   * After some quiet a small line says that nothing happened: no mute or pause was lost before it. So a crash hides only
   * the words since then (transcript.js unsureFrom), also while the live transcript is away.
   */
  noteQuiet(m) {
    if (!m.paused && !m.stopping && !m.unwritten.length && mono() - m.lastLineAt >= this.t.quietLineMs) this.append(m, { t: 'quiet' });
  }

  /** Writes what waits for the live call, all of it in one turn (live-saves.js). What comes meanwhile goes with the next one. */
  save(m) {
    if (!m.dir) m.unwritten = []; // a start that failed: its folder is gone
    if (!m.dir || m.saving || m.finished) return; // the finish has written it, and it could be deleted by now
    clearTimeout(m.eventTimer);
    m.eventTimer = null;
    if (m.finishLate && this.closed) return;
    const { infoAt, pageDue } = m;
    const save = !m.finishLate && infoAt > m.infoSavedAt; // a late finish has it all
    if (!m.unwritten.length && !save && !pageDue && !m.finishLate) return;
    const info = JSON.parse(JSON.stringify(m.info));
    const lines = m.unwritten.map(({ line }) => line);
    m.saving = { infoAt: save ? infoAt : null, info };
    m.pageDue = false;
    if (pageDue) m.transcriptDirty = false;
    m.slowTimer = setTimeout(() => this.eventsWait(m, 'the disk is slow'), this.t.finishWaitMs);
    m.slowTimer.unref?.();
    const job = { info, lines, afterPart: m.eventPart, late: m.finishLate, last: m.stopping,
      ...(save ? { save: { base: Info.base(m.info), source: Info.witness(m.info) } } : {}),
      ...(pageDue ? { page: { title: m.title, startedAt: m.startedAt, durationSec: m.clock.elapsedMs(Date.now()) / 1000 } } : {}) };
    const done = (out) => this.turnOver(m, job, out);
    if (m.saves) m.saves.run(m.log, job, done);
    else done(turn(m.log, job));
  }

  /** Said once until they are written. */
  eventsWait(m, error) {
    if (!m.eventsHeld) this.log('warn', 'events of the recording wait to be written', { error });
    m.eventsHeld ||= m.unwritten[0]?.at ?? mono();
  }

  /** What a turn has done. An error leaves the rest in memory, for the next try. */
  turnOver(m, job, out) {
    const { infoAt, info } = m.saving;
    m.saving = null;
    clearTimeout(m.slowTimer);
    const now = mono();
    for (const { at } of m.unwritten.splice(0, out.written)) m.waits.push(now - at);
    m.eventPart = out.part;
    m.eventError = out.error ? Object.assign(new Error(out.error.message), out.error) : null;
    if (out.over) { // the call was finished without its last lines
      m.unwritten = [];
      m.finishLate = false;
      this.lastSaved(m);
      this.dropMarks(m);
      return this.recordingOver();
    }
    if (out.record) {
      Info.adopt(m.info, info, out.record, job.save.source);
      m.commits.longest = Math.max(m.commits.longest, out.recordMs);
    }
    // Another call is in the folder, or it is gone: on in a new one, with all that waits. Not for a call that Call.md deletes.
    let error = out.error || out.recordError;
    m.replaced = !error && out.lost === 'replaced';
    if ((error || out.pageError) && out.lost && !m.moved && !this.deletes.state(m.id)) {
      m.moved = true; // once for a turn: when that fails too, it is tried again later
      try {
        this.moveCall(m, out.lost);
        m.pageDue = true;
        this.save(m);
        if (!m.saving) m.moved = false;
        return;
      } catch (failed) {
        error = m.eventError = failed;
      }
    }
    m.moved = false;
    if (infoAt !== null && infoAt > m.infoSavedAt) this.infoSaved(m, infoAt, out.recordError || (error && !out.record ? error : null));
    if (job.page && !out.page) {
      m.transcriptDirty = true; // written with the next tick
      if (!store.TRANSIENT_IO.has(out.pageError?.code)) this.log('warn', 'the live transcript could not be written', { error: out.pageError?.code || out.pageError?.name });
    }
    if (m.eventError) {
      this.eventsWait(m, m.eventError.code || m.eventError.name);
      if (m.finished) m.unwritten = [];
    } else if (m.eventsHeld) {
      this.log('info', 'the waiting events of the recording were written', { seconds: Math.round((now - m.eventsHeld) / 1000) });
      m.eventsHeld = 0;
    }
    if (error) {
      for (const resolve of m.savers.splice(0)) resolve(m.eventError);
      if (!m.finished) {
        m.eventTimer = setTimeout(() => this.save(m), this.t.eventRetryMs);
        m.eventTimer.unref?.();
      }
      return;
    }
    if (m.unwritten.length || (!m.finishLate && (m.infoAt > m.infoSavedAt || m.pageDue))) return this.save(m);
    if (m.finishLate) {
      m.finishLate = false;
      this.lastSaved(m);
      // At Quit the next launch does it, from the whole log.
      if (!this.quitting) {
        this.finishCall(m).then(() => this.callRecovered(m.id, m.info, m.speech), error => this.notSaved(m, error))
          .catch(error => this.log('warn', 'after-meeting work failed', { error: String(error) }))
          .finally(() => this.recordingOver());
      }
      return;
    }
    for (const resolve of m.savers.splice(0)) resolve(null);
  }

  /** Nothing of the recording is written any more: "ended" is in the log, or the call was finished without it. */
  lastSaved(m) {
    m.finished = true;
    clearTimeout(m.eventTimer);
    this.unfinished.delete(m);
    m.saves?.close();
    if (m.infoSavers.length) this.infoSaved(m, m.infoAt, { code: 'EBUSY' }); // a name given at the end: the call thread saves it (renameCall)
    for (const resolve of m.savers.splice(0)) resolve(null);
  }

  /** Tries to write what waits, now. Null once nothing does, else what stopped it: at once where the main thread writes. */
  allSaved(m) {
    this.save(m);
    return m.saving ? new Promise((resolve) => m.savers.push(resolve)) : m.eventError;
  }

  /**
   * The record of the call being recorded is saved with the next turn, and again until it is. cause: only counted, for one
   * line in the log at Stop. Answers null once this change is saved, or what stops it: a file that is only held is tried again
   * for a while first.
   */
  saveInfo(m, cause) {
    if (!m.dir || m.finished) return null;
    m.commits.causes[cause] = (m.commits.causes[cause] || 0) + 1;
    const at = m.infoAt += 1;
    let answer;
    const saved = new Promise((resolve) => m.infoSavers.push({ at, resolve: (error) => resolve(answer = error), since: mono() }));
    this.save(m);
    return answer === undefined ? saved : answer;
  }

  /** The record is saved up to a change, or its save failed and is tried again. */
  infoSaved(m, at, error) {
    if (!error) m.infoSavedAt = at;
    else if (!m.infoHeld) this.log('warn', 'the call record waits to be written', { error: error.code || error.name });
    m.infoHeld = Boolean(error);
    const waits = (saver) => saver.at > at || (error && !m.finished && store.TRANSIENT_IO.has(error.code) && mono() - saver.since < this.t.nameWaitMs);
    const told = m.infoSavers.filter((saver) => !waits(saver));
    m.infoSavers = m.infoSavers.filter(waits);
    for (const { resolve } of told) resolve(error);
  }

  /** transcript.md, from the lines that are in the log. One that can't be written now is written at the next tick. */
  writeTranscript(m) {
    m.pageDue = true;
    this.save(m);
  }

  /** The last lines of a recording and "ended" after all of them. Then its files are made. */
  async endCall(m, ended) {
    const last = this.lastLines(m, ended);
    this.endings.add(last); // Quit waits for it
    try { await last; } finally { this.endings.delete(last); }
    return this.finishCall(m);
  }

  /** What was muted or paused is written before the call is finished. */
  async lastLines(m, ended) {
    this.unfinished.add(m);
    m.ended = this.keepEvent(m, { t: 'ended', ...ended }); // at once, so that whoever writes last writes it too
    const late = setTimeout(() => this.keepMarks(m), this.t.marksWaitMs);
    let error;
    try {
      for (const wait of [...this.t.eventStopMs, 0]) {
        error = await this.allSaved(m);
        if (!error) break;
        this.keepMarks(m);
        if (wait) await sleep(wait);
      }
    } finally { clearTimeout(late); }
    const waits = m.waits.sort((a, b) => a - b), at = (part) => Math.round(waits[Math.floor((waits.length - 1) * part)] ?? 0);
    // A count, causes and times.
    this.log('info', 'saves of the call record while recording', { ...m.commits, lines: waits.length, waited_ms: { median: at(0.5), p99: at(0.99), longest: at(1) } });
    if (error) {
      // Their retries go on. Once they are written the call is finished from its events, as a launch would.
      m.finishLate = true;
      // How many and of which kinds. Never what they say.
      const kinds = {};
      for (const { line } of m.unwritten) {
        const { t } = JSON.parse(line);
        kinds[t] = (kinds[t] || 0) + 1;
      }
      this.log('warn', 'events of the recording could not be written', { count: m.unwritten.length, kinds });
      throw error;
    }
    this.lastSaved(m);
  }

  // Beside the log, for the next launch (call-marks.js). In the background, one after the other: nothing waits for a slow disk.
  marksWork(m, run) {
    m.marksWork = m.marksWork.then(run).then(() => true, (error) => {
      this.log('info', 'the marks of the call could not be kept', { error: error.code || error.name }); // no path
      return false;
    });
    this.marksWorks.add(m.marksWork);
    const work = m.marksWork;
    work.then(() => this.marksWorks.delete(work));
    return work;
  }

  /** Record: the room for them. */
  reserveMarks(m) {
    m.marksFile = Marks.fileOf(this.d.dataDir, m.captureSessionId);
    if (m.marksFile) this.marksWork(m, () => Marks.reserve(m.marksFile));
  }

  /** The call has ended and its log isn't whole yet: all its marks and "ended", for the folder it is in now. */
  keepMarks(m) {
    if (!m.marksFile || !m.ended || m.finished || m.marksIn === m.id) return;
    const { id } = m;
    m.marksIn = id;
    m.marksKept = false;
    this.marksWork(m, () => Marks.write(m.marksFile, { info: m.info, id, marks: m.marks, ended: m.ended })).then((kept) => {
      if (m.marksIn !== id) return;
      if (kept) m.marksKept = true;
      else m.marksIn = null; // tried again at Quit
    });
  }

  /** The call is finished, or never began. Nothing is kept of it after this, once its log is on the drive. */
  dropMarks(m) {
    const { marksFile: file, marksIn } = m, log = marksIn && m.dir && path.join(m.dir, 'events.jsonl');
    m.marksFile = null;
    if (file) this.marksWork(m, () => Marks.clear(file, log));
  }

  /**
   * At launch: the files of calls that aren't waiting to be finished any more. A call that says it is recording keeps its
   * own, also when another Call.md records it. Where one record can't be read now, or the calls folder is missing, all stay.
   */
  sweepMarks(ids, found) {
    if (!found.length || !fs.existsSync(this.paths.meetings)) return;
    const wanted = new Set(), logs = new Map();
    for (const id of ids) {
      const dir = P.meetingDir(this.d.dataDir, id), info = store.readInfo(path.join(dir, 'info.json'));
      if (info === store.READ_BUSY) return;
      const name = Marks.nameOf(info?.capture_session_id);
      if (info?.status === 'recording') wanted.add(name);
      else if (fs.existsSync(path.join(dir, 'events.jsonl'))) logs.set(name, path.join(dir, 'events.jsonl'));
    }
    void Marks.sweep(this.d.dataDir, found.filter((name) => !wanted.has(name)), logs);
  }

  /** Every event is written: the call thread makes the files, and last the record that says the call has ended. */
  async finishCall(m) {
    // A held file is waited for as long as Call.md runs. The next launch finishes what is left.
    const onHeld = (error) => {
      const code = error.system || error.code;
      m.filesHeld = true;
      if (m.refused || store.TRANSIENT_IO.has(code) || ['ENOENT', store.NOT_OURS].includes(code)) return;
      this.log('error', 'saving the meeting files failed', { meeting: m.id, error: code });
      m.onRefused?.();
    };
    let done, another = m.replaced; // as the last turn has seen it
    do {
      while (another) {
        try {
          this.moveCall(m, 'replaced');
          another = false;
        } catch (error) {
          if (this.closed) throw error;
          await sleep(this.t.eventRetryMs);
        }
      }
      done = await this.writes.run('finish', { ...m.job, ...m.ending, claim: m.claim, tell: true }, { first: true, waitMs: Infinity, onHeld });
      another = done?.another;
    } while (another);
    if (!done) throw new Error('the call is gone');
    m.info = done.info;
    m.title = done.info.title;
    m.titleSource = done.info.title_source;
    m.speech = done.speech;
    m.infoSaved = true;
    m.takeBack?.(); // it isn't so any more
    this.dropMarks(m);
    this.indexRecording(m.id, m.info);
    this.addRow(m.job);
    return done;
  }

  /** The meeting's row in index.md, which only lists the meetings: one that can't be written now waits for the next launch. */
  addRow(job) {
    const row = Promise.resolve().then(() => this.writes.run('row', job))
      .catch(error => this.log('warn', `index row skipped: ${error.code || error.name}`)) // no name and no path
      .finally(() => this.indexWrites.delete(row));
    this.indexWrites.add(row);
  }

  // ---------------------------------------------------- pause, resume, mute

  async pause() {
    const m = this.m;
    if (!m || !m.live || m.stopping) return this.notRecording();
    if (m.paused) return { ok: false, status: 'paused', message: 'Already paused.' };
    m.paused = true;
    m.clock.pause();
    m.lastCaptureAction = 'pause';
    this.status = 'paused';
    const failures = m.captureFailures;
    const synced = this.syncCapture(m); // first: nothing below, and no file, can keep the capture running
    // In the same step as the command, with no wait between them: no later line may come before the mark. What is left out
    // after a crash rests on that (transcript.js unsureFrom).
    this.keepEvent(m, { t: 'paused' });
    if (m.limit.asking) this.renderAsk(m);
    this.updateMutedSpans(m);
    this.noteListening(m);
    for (const side of SIDES) this.syncTranscript(m, side);
    await commandOut();
    this.save(m);
    this.publish();
    await synced;
    if (m.captureFailures > failures && !m.paused) return { ok: false, status: this.status, message: 'Could not pause the recording. Try again.' };
    return { ok: true, status: this.status };
  }

  async resume() {
    const m = this.m;
    if (!m || !m.live || m.stopping) return this.notRecording();
    if (!m.paused) return { ok: false, status: this.status, message: 'Already recording.' };
    m.paused = false;
    m.fileAgain();
    m.clock.resume();
    if (m.limit.asking) this.renderAsk(m);
    m.lastCaptureAction = 'resume';
    this.updateMutedSpans(m);
    this.noteListening(m);
    this.append(m, { t: 'resumed' });
    this.liveWanted(m);
    this.setStatus('recording');
    if (m.muted.me && m.muted.them) this.flashBothMuted();
    const failures = m.captureFailures;
    await this.syncCapture(m);
    for (const side of SIDES) this.syncTranscript(m, side);
    if (m.captureFailures > failures && m.paused) return { ok: false, status: this.status, message: 'Could not resume the recording. Try again.' };
    return { ok: true, status: this.status };
  }

  /**
   * Mute or unmute one side while recording: "me" is the microphone, "them"
   * the computer's audio. While paused only the choice is saved; resuming
   * leaves muted sides muted.
   */
  async setMuted(side, muted) {
    const m = this.m;
    if (side !== 'me' && side !== 'them') return { ok: false, message: 'Choose the microphone or the computer audio.' };
    // Before a recording, or while one starts (the count-in, the seconds the capture takes): the choice waits for the start,
    // which records the side and mutes it right after. The click is never refused, so the button never seems stuck.
    if (!m || (!m.live && !m.stopping)) {
      this.nextMuted = { ...this.nextMuted, [side]: Boolean(muted) };
      this.publish();
      return { ok: true, next: true, muted: { ...this.nextMuted } };
    }
    if (!m || !m.live || m.stopping) return this.notRecording();
    const want = Boolean(muted);
    // Left out at the start (its permission is off): it cannot come on during this call. The question says why again.
    if (m.absent[side]) {
      if (!want) {
        m.sidePrompt = true;
        m.shownAsk = undefined;
        this.renderAsk(m);
      }
      return want ? { ok: true, muted: { ...m.muted } } : { ok: false, muted: { ...m.muted }, message: SIDE_MISSING_TEXT[side] };
    }
    if (m.muted[side] === want) return { ok: true, muted: { ...m.muted } };
    // The choice counts at once, so two quick clicks mute and unmute in order.
    m.muted[side] = want;
    if (want) m.everMuted[side] = true;
    m.lastCaptureAction = want ? 'mute' : 'unmute';
    m.lastCaptureSide = side;
    const failures = m.captureFailures;
    const synced = this.syncCapture(m); // first, as in pause()
    // As in pause(): never a wait between the two.
    this.keepEvent(m, { t: 'muted', src: side, muted: want });
    this.updateMutedSpans(m);
    this.noteListening(m);
    if (want) this.syncTranscript(m, side);
    else this.liveWanted(m, [side]);
    if (want && m.muted.me && m.muted.them && !m.paused) this.flashBothMuted();
    await commandOut();
    this.save(m);
    this.publish();
    await synced;
    this.syncTranscript(m, side);
    if (m.captureFailures > failures && m.muted[side] !== want) {
      return { ok: false, muted: { ...m.muted }, message: `Could not ${want ? 'mute' : 'unmute'} ${who(side)}. Try again.` };
    }
    return { ok: true, muted: { ...m.muted } };
  }

  toggleMute(side) {
    const m = this.m;
    if (!m || (!m.live && !m.stopping)) return this.setMuted(side, !this.nextMuted[side]);
    return this.setMuted(side, !(m.muted && m.muted[side]));
  }

  flashBothMuted() {
    this.d.ui.flash({ kind: 'hint', tag: 'Muted', text: 'Both sides muted. Nothing is recorded.', ms: 8000 });
  }

  // A changed set of tracks invalidates the aggregate idle interval. Wait for capture to raise it again.
  resetEndSignals(m) {
    m.ends.micDetection = null;
    m.ends.endedAt = null;
    m.notices.AUDIO_IDLE = null;
    if (m.ask?.kind === 'quiet' || m.ask?.kind === 'scheduled') {
      m.ask = null;
      this.renderAsk(m);
    }
  }

  noteListening(m, now = Date.now()) {
    this.resetEndSignals(m);
    const idle = m.paused || (m.muted.me && m.muted.them);
    m.ends.idleSince = idle ? m.ends.idleSince ?? now : null;
    if ((!idle && m.ask?.kind === 'idle') || (idle && m.ask?.kind === 'overtime')) {
      m.ask = null;
      this.renderAsk(m);
    }
  }

  /**
   * A side the capture left out because its macOS permission is off: it counts as muted from the start (so the
   * coach leaves it out of talk share), it cannot be turned on during this call, and a question says which side
   * is missing, with Open Settings.
   */
  leaveOut(m, missing) {
    const sides = SIDES.filter((s) => missing[s] === true);
    if (!sides.length) return;
    // device: the microphone could not start (none connected, a driver): no permission to allow.
    const device = missing.device === true;
    for (const side of sides) {
      m.absent[side] = true;
      m.muted[side] = true;
      m.captureOn[side] = false;
      this.append(m, { t: 'muted', src: side, muted: true, reason: device ? 'device' : 'permission' });
    }
    if (device) m.sideDevice = true;
    this.updateMutedSpans(m);
    this.notice(m, 'warn', SIDE_MISSING_TEXT[m.absent.me ? 'me' : 'them']);
    m.sidePrompt = true;
  }

  sidePromptPill(m) {
    const side = m.absent.me ? 'me' : 'them';
    // The microphone could not start: Allow would open a privacy page that cannot help (and none exists on Linux).
    if (m.sideDevice && side === 'me') return { kind: 'side', text: MIC_FAILED_TEXT, actions: [] };
    return {
      kind: 'side',
      permission: side === 'me' ? 'microphone' : 'screen-capture',
      text: SIDE_MISSING_TEXT[side],
      actions: [{ id: 'settings', label: 'Allow', primary: true }], // the corner × is Not now
    };
  }

  updateMutedSpans(m, now = Date.now(), ending = false) {
    if (!m.startedAt) return;
    const at = Math.max(0, Math.round((now - m.startedAt) / 100) / 10);
    const last = m.mutedSpans[m.mutedSpans.length - 1];
    const open = last && last.to === null ? last : null;
    const quiet = !ending && (m.paused || m.muted.me || m.muted.them);
    if (quiet && !open) m.mutedSpans.push({ from: at, to: null });
    else if (!quiet && open) open.to = Math.max(open.from, at);
  }

  captureWanted(m, side) {
    if (side === 'screen') return !m.paused && !m.screenPaused;
    return !m.paused && !m.muted[side];
  }

  /**
   * Brings the capture in line with what the user chose, one command at a
   * time on one queue for pause, resume and mute. What is wanted is read
   * again after every command. Tracks are turned off before any is turned
   * on, so a side shown as muted is never captured in between.
   */
  syncCapture(m) {
    const run = async () => {
      for (let round = 0; round < 8; round += 1) {
        if (this.m !== m || m.closed || m.stopping || !m.capture || m.captureDown) return;
        const all = this.captureSides(m); // the window follows pause and resume; nothing mutes it
        const off = all.filter((s) => !this.captureWanted(m, s) && m.captureOn[s]);
        const on = all.filter((s) => this.captureWanted(m, s) && !m.captureOn[s]);
        if (!off.length && !on.length) return;
        const turnOn = off.length === 0;
        const sides = turnOn ? on : off;
        try {
          await (turnOn ? m.capture.resumeSides(sides) : m.capture.pauseSides(sides));
        } catch (error) {
          this.captureFailed(m, error);
          if (turnOn) await this.keepOff(m, sides);
          return;
        }
        // Distinguish a track change from a full pause in capture diagnostics.
        this.log('info', turnOn ? 'capture tracks resumed' : 'capture tracks paused', { sides, paused: m.paused });
        for (const s of sides) m.captureOn[s] = turnOn;
      }
    };
    const job = m.captureQueue.then(run);
    m.captureQueue = job.catch(() => {});
    return job.catch((e) => this.log('warn', 'capture sync failed', { error: String(e) }));
  }

  /**
   * After an unmute or resume that failed: it can have turned a track on without an answer. The sides the controls
   * now show as off are stopped again. If that fails too they count as captured, and the controls say so.
   */
  async keepOff(m, sides) {
    const off = sides.filter((s) => !this.captureWanted(m, s));
    if (!off.length || this.m !== m || m.closed || m.stopping || !m.capture || m.captureDown) return;
    try {
      await m.capture.pauseSides(off);
    } catch (error) {
      for (const s of off) m.captureOn[s] = true;
      m.lastCaptureAction = { resume: 'pause', unmute: 'mute', 'screen-resume': 'screen-pause' }[m.lastCaptureAction] || m.lastCaptureAction;
      this.captureFailed(m, error);
    }
  }

  /**
   * A capture command failed or timed out, so the capture is taken to be as
   * it was. The controls go back to what is really captured, and say so.
   */
  captureFailed(m, error) {
    m.captureFailures += 1;
    this.log('warn', 'capture command failed', { action: m.lastCaptureAction, error: String((error && error.message) || error) });
    if (this.m !== m || m.stopping || m.closed || m.captureDown) return; // a capture that died is restarted, with the choices kept
    const action = m.lastCaptureAction;
    const now = Date.now();
    if (m.paused && SIDES.some((s) => m.captureOn[s])) {
      // The pause did not take: still recording.
      m.paused = false;
      m.fileAgain();
      m.clock.resume(now);
      this.append(m, { t: 'resumed', reason: 'capture' });
      this.status = 'recording';
    } else if (!m.paused && action === 'resume' && SIDES.every((s) => !m.captureOn[s])) {
      // The resume did not take: still paused.
      m.paused = true;
      m.clock.pause(now);
      this.append(m, { t: 'paused', reason: 'capture' });
      this.status = 'paused';
    }
    if (!m.paused) {
      for (const side of SIDES) {
        const off = !m.captureOn[side];
        if (m.muted[side] !== off) {
          m.muted[side] = off;
          this.append(m, { t: 'muted', src: side, muted: off, reason: 'capture' });
        }
      }
    }
    // A display pause or resume that did not take: the screen is as the capture still has it.
    if ((action === 'screen-pause' || action === 'screen-resume') && m.video === 'display' && m.screen && m.screen.display && !m.paused) {
      const pausedNow = !m.captureOn.screen;
      if (m.screenPaused !== pausedNow) {
        m.screenPaused = pausedNow;
        m.screen = { ...m.screen, state: pausedNow ? 'paused' : 'recording' };
        this.append(m, pausedNow ? { t: 'window', state: 'off', frozen: true, reason: 'capture' } : { t: 'window', state: 'on', reason: 'capture' });
      }
    }
    if (m.limit.asking) this.renderAsk(m);
    this.updateMutedSpans(m, now);
    this.noteListening(m, now);
    const text =
      action === 'screen-pause'
        ? 'Could not pause the display. Try again.'
        : action === 'screen-resume'
          ? 'Could not record the display again. Try again.'
          : action === 'pause'
        ? 'Could not pause the recording. Try again.'
        : action === 'resume'
          ? 'Could not resume the recording. Try again.'
          : action === 'mute' || action === 'unmute'
            ? `Could not ${action} ${who(m.lastCaptureSide)}. Try again.`
            : 'The audio capture did not answer. Try again.';
    this.d.ui.flash({ kind: 'hint', tag: 'Recording', text, ms: 8000 });
    this.publish();
    for (const side of SIDES) this.syncTranscript(m, side);
  }

  /** What the capture program calls the file it writes now: each time the capture runs it writes another one. */
  fileNamed(m) {
    const id = m.capture && m.capture.recordingId;
    return id ? { recording: id } : {};
  }

  /**
   * Which of a call's files have sound: Map of recording id to true, or to false for a file in which nothing was
   * recorded: the call was paused for as long as it ran, or both sides were muted and no window or display was recorded.
   * A file that is neither, or that the log doesn't name, is left out. Null: the log can't settle it. Undefined: it
   * can't be read now, or isn't complete yet.
   */
  fileSound(sessionId) {
    const id = this.folderOfSession(sessionId);
    if (!id) return null;
    const dir = P.meetingDir(this.d.dataDir, id);
    const info = store.readInfo(path.join(dir, 'info.json'));
    if (info === store.READ_BUSY) return undefined;
    if (!info) return null;
    let events;
    try {
      events = store.readJsonLines(path.join(dir, 'events.jsonl'), { strict: true });
    } catch {
      return undefined;
    }
    // Written last: what was unmuted or shown before is in the log too. Not after Call.md itself was closed in the call.
    const ended = events.find((e) => e.t === 'ended');
    if (!ended) return info.status === 'recording' ? undefined : null;
    if (ended.reason === 'interrupted') return null;
    const { startedAt, endedAt } = MIX.clockFor({ info, events });
    const says = (r) => (r.sec >= SILENT_SEC ? true : r.on < SILENT_SEC || !r.screen ? false : null);
    return new Map(MIX.soundByRun(events, startedAt, endedAt).filter((r) => r.recording).map((r) => [r.recording, says(r)]));
  }

  /** The capture process ended mid-meeting: start it again in the same session, at most twice; otherwise stop and say why. */
  onCaptureExit(m, info) {
    if (this.m !== m || !m.live || m.stopping || m.closed || m.captureDown) return;
    m.captureDown = true;
    this.resetEndSignals(m);
    this.notice(m, 'error', MIX.CAPTURE_DOWN_NOTICE, this.fileNamed(m));
    this.log('error', 'capture process ended', { code: info && info.code, signal: info && info.signal });
    this.restartCapture(m).catch((error) => this.log('error', 'capture restart failed', { error: String(error) }));
  }

  async restartCapture(m) {
    const gone = () => this.m !== m || m.stopping || m.closed;
    // The window recorded now comes back by itself: found again in the new process by its app and title (in memory only).
    const keep = m.screen && m.window && (SCREEN_LIVE.has(m.screen.state) || m.screen.state === 'reattaching') ? { ...m.window } : null;
    const hadDisplay = m.video === 'display';
    if (keep && m.screen.state !== 'reattaching') {
      m.screen = { ...m.screen, state: 'reattaching' };
      this.append(m, { t: 'window', state: 'interrupted' });
    }
    // A window the user turned off is never brought back; the picker's list belonged to the process that ended.
    if (!keep && (m.screenPaused || m.windowOff)) {
      m.screenPaused = false;
      m.windowOff = false;
      m.window = null;
    }
    if (this.picker && this.picker.m === m) this.picker.done({ cancel: true });
    m.switchPending = null;
    m.switchEvents = [];
    this.publish();
    let miss = 'none';
    const reattach = keep ? (q) => this.reattachWindow(m, keep, q, (reason) => (miss = reason)) : null;
    while (m.captureRestarts < CAPTURE_RESTARTS) {
      m.captureRestarts += 1;
      await sleep(this.t.captureRestartMs);
      if (gone()) return;
      let outcome = null;
      try {
        outcome = await m.capture.restart({ isCancelled: gone, chooseWindow: reattach });
      } catch (error) {
        if (gone()) return;
        this.log('warn', 'capture restart did not work', { attempt: m.captureRestarts, error: String((error && error.message) || error) });
        continue;
      }
      if (gone()) return;
      // A new capture records every track until told otherwise; the user's pause and mutes are applied again.
      // The notice comes first: it marks when the new capture began, which the mixed recording lines its audio up with.
      m.captureDown = false;
      m.captureOn = { me: true, them: true };
      this.log('info', MIX.CAPTURE_UP_NOTICE);
      this.keepEvent(m, { t: 'notice', level: 'info', message: MIX.CAPTURE_UP_NOTICE, ...this.fileNamed(m) });
      this.syncCapture(m); // before any file is written; the screen follows below
      await commandOut();
      if (gone() || m.captureDown) return; // ended again already: that has its own restart
      this.save(m);
      if (outcome) this.fileAnswer(m, outcome.local);
      m.video = outcome && outcome.window ? 'window' : outcome && outcome.placeholder ? 'placeholder' : null;
      let text = 'The audio capture stopped for a moment and is running again. A few seconds may be missing.';
      if (hadDisplay && m.video !== 'display') {
        // A whole display is not recorded again by a new capture: the screen icon says so (Audio only), not paused or recording.
        m.screenPaused = false;
        m.screen = { app: null, state: 'off', note: null };
        this.append(m, { t: 'window', state: 'lost', reason: 'capture' });
        text = 'The capture stopped for a moment and is running again, without the display. A few seconds may be missing.';
      }
      if (keep) {
        if (outcome && outcome.window && m.screen.state !== 'lost') {
          if (m.screen.state === 'reattaching') m.screen = { ...m.screen, state: 'recording' };
          m.captureOn.screen = SCREEN_LIVE.has(m.screen.state);
          this.append(m, { t: 'window', state: 'reattached' });
          this.log('info', 'the window was found again after the restart');
          text = windowText(keep.app, 'reattached');
        } else {
          m.window = null;
          m.screen = { app: keep.app, state: 'lost', note: null };
          if (m.video === 'window') m.video = null; // the window could not be captured: nothing runs there
          this.append(m, { t: 'window', state: 'lost' });
          this.log('info', 'the window was not found again after the restart', { reason: miss });
          if (m.video) m.captureOn.screen = true;
          // With a video to put a window in, the controls ask; otherwise they say what happened.
          if (this.canPickDuringCall(m)) m.windowPrompt = { kind: miss === 'ambiguous' ? 'ambiguous' : 'lost', app: keep.app, at: Date.now() };
          else text = windowText(keep.app, 'lost');
        }
      } else if (m.video) {
        m.captureOn.screen = true; // the gray card again
      }
      // A question about the window that the new capture can't act on goes.
      if (m.windowPrompt && !this.canPickDuringCall(m)) m.windowPrompt = null;
      this.publish();
      m.shownAsk = undefined;
      this.renderAsk(m);
      await this.syncCapture(m);
      this.d.ui.flash({ kind: 'hint', tag: 'Recording', text, ms: keep ? 12000 : 9000 });
      this.followNewStreams(m).catch((e) => this.log('warn', 'stream check after the restart failed', { error: String(e) }));
      return;
    }
    if (gone()) return;
    const message = 'The recording stopped because the audio capture stopped and could not be restarted.';
    this.notice(m, 'error', message);
    this.track('callmd_recording_failed', { stage: 'capture', error_code: 'capture_stopped' });
    this.stop('failed', { auto: true, message }).catch((e) => this.log('error', 'stop failed', { error: String(e) }));
  }

  // ------------------------------------------- a recording that never begins

  /**
   * Follows a capture until its file has begun (recording-file.js) and logs how long that took. On Windows a display can
   * give no picture at all: the capture then says it records while neither picture nor sound is kept, for the whole
   * call. The controls and a notification say so (fileMissing), for as long as it is so. A sign that can't be read is no
   * reason to say anything. On a Mac the same is only logged: it has not been seen there.
   */
  watchFile(m) {
    this.followFile(m).catch((error) => this.log('warn', 'following the recording file failed', { error: String(error) }));
  }

  async followFile(m) {
    const capture = m.capture;
    const mine = () => this.m === m && m.live && !m.stopping && !m.closed && m.capture === capture && !m.captureDown;
    const screen = m.video === 'display' || m.video === 'window';
    const since = Date.now();
    let waited = 0; // how long the capture ran with nothing begun, without a break
    let last = since;
    let pace = this.t.fileLookMs;
    let again = false; // a pause or a sleep ended since the last look, or that look could tell nothing
    let look = () => {};
    m.fileAgain = () => {
      again = true;
      look();
    };
    while (mine()) {
      const state = await recordingBegan(this.recordingsRoot, capture.recordingId);
      if (!mine()) break;
      const now = Date.now();
      if (state === 'begun') {
        this.log('info', 'the recording file began', { ms: now - since, video: m.video || 'none' });
        m.fileBegun = true;
        break;
      }
      const step = now - last;
      last = now;
      // Nothing has to begin while paused, and a computer that slept starts the count again. The first look after that, or
      // after a folder that couldn't be read, only restarts it: the time before it doesn't count, up to fileRestMs of it.
      const rests = state !== 'waiting' || m.paused || Boolean(m.sleptAt);
      if (rests || again || step < 0 || step > pace + 3000) waited = 0;
      else waited += step;
      again = rests;
      if (waited >= this.t.fileBeginMs && !m.fileMissing) {
        this.log('warn', 'the recording file has not begun', { ms: waited, video: m.video || 'none' });
        if (this.d.platform !== 'win32' || !screen) return;
        m.fileMissing = true;
        this.notice(m, 'warn', NOT_RECORDED_TEXT);
        this.d.notify({ title: 'Call.md', body: m.segments.length ? `${NOT_RECORDED_TEXT} The transcript so far is kept.` : NOT_RECORDED_TEXT });
        this.publish();
      }
      pace = m.fileMissing ? this.t.fileMissingLookMs : rests && now - since > 60_000 ? this.t.fileRestMs : this.t.fileLookMs;
      await this.pauseFor(m, pace, (done) => { look = done; });
    }
    // It began after all, or the capture ended and starts again. At Stop it stays so, until the last look.
    if (!m.fileMissing || this.m !== m || m.stopping || m.closed) return;
    m.fileMissing = false;
    this.publish();
  }

  /**
   * Once the capture stopped, before the call is saved: a file that began just before Stop makes this a good recording
   * after all, and one that never began is remembered. After a restart an earlier file may hold the call's start.
   */
  async lastFileLook(m) {
    if (m.fileBegun || !m.capture) return;
    const look = recordingBegan(this.recordingsRoot, m.capture.recordingId);
    const state = await withTimeout(look, this.t.fileLastLookMs, 'The last look at the recording file').catch(() => 'unknown');
    if (state === 'begun') m.fileMissing = false;
    else if (state === 'waiting' && !m.captureRestarts) this.neverBegan.add(m.id);
  }

  /** What the controls say for as long as it is so (ui/captions.js holdMessage), or null. */
  heldMessage(m = this.m) {
    return m && m.live && !m.stopping && m.fileMissing ? { slot: 'not-recorded', tag: 'Recording', text: NOT_RECORDED_TEXT } : null;
  }

  /** After a capture restart VideoDB may open new streams for the session: the live transcript follows them. */
  async followNewStreams(m) {
    for (const wait of [5000, 20000]) {
      await this.pauseFor(m, wait);
      if (this.m !== m || m.closed || m.stopping || !m.captureSessionId) return;
      const found = await this.vdbRead(m, () => m.vdb.sessionStreams(m.captureSessionId, m.collectionId));
      let changed = false;
      for (const side of SIDES) {
        if (found[side] && (!m.streams[side] || found[side].id !== m.streams[side].id)) {
          m.streams[side] = found[side];
          m.transcribing[side] = false;
          this.notHeard(m, side);
          changed = true;
          this.syncTranscript(m, side);
        }
      }
      if (changed) this.adoptStreams(m, m.streams);
    }
  }

  // ------------------------------------------------------------------ tick

  /** Every few seconds while recording. now: tests pass a time to see what a later tick does. */
  async tick(now = Date.now()) {
    if (this.meetingWatch) this.meetingWatch.tick(now).catch((e) => this.log('warn', 'call watch failed', { error: String(e) }));
    const m = this.m;
    if (!m || !m.live || m.stopping) return;
    const gap = m.lastTickAt ? now - m.lastTickAt : 0;
    m.lastTickAt = Math.max(m.lastTickAt || 0, now); // a clock set back a little is not a gap later

    if (m.sleptAt) {
      // Going to sleep: nothing to do. Long after it: the computer woke without saying so.
      if (now - m.sleptAt >= this.t.sleepSettleMs) await this.onWake(now);
      return;
    }
    if (gap >= S.SLEEP_STOP_MS) {
      // No tick for this long: the computer slept and nothing said so. Recording time leaves the gap out.
      m.sleptAt = now - gap;
      m.clock.pause(m.sleptAt);
      await this.onWake(now);
      return;
    }
    if (await this.checkLimit(m, now)) return;
    if (await this.checkEnd(m, now)) return;

    const oneSideMuted = m.muted.me || m.muted.them; // talk ratios mean nothing then
    if (this.d.getSettings().coaching !== false && !m.paused && !oneSideMuted && now - m.lastCoachAt >= COACH_EVERY_MS) {
      m.lastCoachAt = now;
      const spoken = [...m.segments].sort((a, b) => a.start - b.start);
      const nudge = m.coach.evaluate(spoken, {
        now,
        nowSec: (now - m.startedAt) / 1000,
        scheduledEndSec: m.scheduledEnd ? (m.scheduledEnd - m.startedAt) / 1000 : null,
        mutedSpans: m.mutedSpans,
      });
      if (nudge) {
        this.append(m, { t: 'nudge', kind: nudge.kind, message: nudge.message });
        // Its kind and source, never its words: the log goes into Export Diagnostics.
        this.log('info', 'coach tip', { source: 'rules', kind: nudge.kind });
        this.d.ui.flash({ kind: 'nudge', tag: 'Coach', text: nudge.message, ms: 12000, tip: this.coachTip(m, nudge.kind, (now - m.startedAt) / 1000, nudge.question) });
      } else {
        this.maybeAiTip(m, now);
      }
    }
    if (!m.paused) this.maybeNameSpeakers(m, now);

    const darwin = this.d.platform === 'darwin';
    // On a Mac the capture program said which permissions it has: a missing one is named, since allowing it is the
    // fix. With both allowed the hints are the same as on Windows and Linux (the design's Nothing heard row).
    const perms = (m.capture && m.capture.permissions) || {};
    // A side left out at the start was said already by its own question.
    const missing = (kind) => typeof perms[kind] === 'string' && perms[kind] !== 'granted' && !m.absent[kind === 'microphone' ? 'me' : 'them'];
    const missingNames = [missing('microphone') ? 'Microphone' : null, missing('screen-capture') ? 'Screen & System Audio Recording' : null].filter(Boolean);
    if (!m.silenceHinted && !m.paused && !oneSideMuted && m.segments.length === 0 && m.clock.elapsedMs(now) >= SILENCE_HINT_MS) {
      m.silenceHinted = true;
      if (darwin && missingNames.length) {
        this.notice(m, 'warn', 'No speech transcribed yet, and a permission is missing.');
        this.d.ui.flash({ kind: 'hint', tag: 'No speech yet', text: `Nothing heard yet. Allow Call.md under ${missingNames.join(' and ')} in Privacy & Security.`, ms: 15000 });
      } else {
        this.notice(m, 'warn', 'No speech transcribed yet.');
        this.d.ui.flash({ kind: 'hint', tag: 'No speech yet', text: 'Nothing heard yet. Check the microphone, and that the call plays on this computer.', ms: 15000 });
      }
    }
    // Your words come through but nothing from the other side: their audio is likely not reaching the recorder.
    if (
      !m.oneSidedHinted &&
      !m.paused &&
      !m.everMuted.them &&
      m.streams.them &&
      m.clock.elapsedMs(now) >= this.t.oneSidedMs &&
      m.segments.some((s) => s.src === 'me') &&
      !m.segments.some((s) => s.src === 'them')
    ) {
      m.oneSidedHinted = true;
      if (darwin && missing('screen-capture')) {
        this.notice(m, 'warn', 'Nothing heard from the other side yet, and Screen & System Audio Recording is not allowed.');
        this.d.ui.flash({ kind: 'hint', tag: 'Other side', text: 'Nothing heard from them. Allow Screen & System Audio Recording, then restart Call.md.', ms: 15000 });
      } else {
        this.notice(m, 'warn', 'Nothing heard from the other side yet.');
        this.d.ui.flash({ kind: 'hint', tag: 'Other side', text: 'Nothing heard from them yet. Is the call playing on this computer?', ms: 15000 });
      }
    }

    this.watchConnections(m, now);
    this.expireWindowPrompt(m, now);
    if (m.transcriptDirty) this.writeTranscript(m);
    this.noteQuiet(m);
    this.publish();
  }

  /**
   * The live transcript is late: said once in a call, after lateLiveMs of recording without a sign of it from any side. It
   * counts while a side is wanted, from the start or from when it goes on again. A transcript that runs is not late, however
   * quiet the call. The lines themselves show that it came: nothing is said then.
   */
  lateLive(m, now) {
    if (m.late.over) return;
    if (m.liveBegan || m.segments.length) {
      m.late.over = true;
      return;
    }
    if (m.paused || !SIDES.some((side) => !m.muted[side] && !m.absent[side] && !m.startSaid[side])) {
      m.late.from = null;
      return;
    }
    const at = m.clock.elapsedMs(now);
    m.late.from ??= at;
    if (at - m.late.from < this.t.lateLiveMs) return;
    m.late.over = true;
    this.warn(m, 'Live transcript is starting late. Still recording.', 'Live transcript', 10000);
  }

  /** Live connections: tell the user about a live transcript that stays down, and notice ones that went silent. */
  watchConnections(m, now) {
    this.lateLive(m, now);
    for (const side of SIDES) {
      const down = m.socketDown[side];
      const away = m.away[side];
      if (m.liveBegan && away && !away.gaveUp && now - away.noticed >= this.t.downNoticeMs && !m.paused && !m.muted[side] && !m.awayTold) {
        m.awayTold = true;
        this.warn(m, 'Live transcript paused, reconnecting…', 'Live transcript', 10000);
      }
      // Without pings that come back, a connection that says nothing for long while its side is heard is taken as dead.
      const waited = m.startWait[side] ? now - m.startWait[side] : 0;
      if (waited >= this.t.transcriptStartWaitMs && m.transcribing[side] && !m.paused && !m.muted[side] && !down) this.neverStarted(m, side, now);
      else this.watchStored(m, side, now);
      const hb = m.heartbeats[side];
      const quietFor = now - (m.lastMessageAt[side] || now);
      if (!down && !(hb && hb.pongs > 0) && m.transcribing[side] && !m.paused && !m.muted[side] && quietFor >= this.t.silentSocketMs) {
        const since = m.lastMessageAt[side];
        m.lastMessageAt[side] = now;
        this.dropSocket(m, side, 'no messages', since);
      }
    }
    // Once the session connection dropped, VideoDB may not reach the new one: check the session now and then.
    const w = m.sessionWatch;
    if (w.dropped && !w.checking && m.captureSessionId && now - w.lastCheck >= this.t.sessionCheckMs) {
      w.checking = true;
      w.lastCheck = now;
      this.vdbRead(m, () => m.vdb.captureStatus(m.captureSessionId, m.collectionId))
        .then((status) => {
          if (status === 'failed') this.captureSessionFailed(m, null);
        })
        .catch((e) => this.log('info', 'capture session check failed', { error: String(e) }))
        .finally(() => {
          w.checking = false;
        });
    }
  }

  // ------------------------------------------- recordings nobody stops

  /**
   * Rule 6: the longest length (schedule.js). Five minutes before, a
   * question with Keep going; at the limit, the recording stops. True when it stopped.
   */
  async checkLimit(m, now) {
    const limitMs = this.limitMs(m);
    const elapsed = m.clock.elapsedMs(now);
    const what = S.limitCheck({ elapsedMs: elapsed, limitMs, warnedAt: m.limit.warnedAt });
    if (what === 'warn') {
      m.limit.warnedAt = elapsed;
      m.limit.asking = true;
      this.notice(m, 'warn', `This recording stops in five minutes, at the ${S.limitName(limitMs)}.`);
      this.renderAsk(m);
      this.d.notify({
        title: 'Call.md',
        body: `"${clean(m.title, 80)}" stops recording in five minutes, at the ${S.limitName(limitMs)}. Choose Keep going for 30 more minutes.`,
        actions: ['Keep going'],
        onAction: () => this.m === m && m.limit.asking && this.extendLimit(),
        onClick: () => this.showAsk(m, 'limit'),
      });
    } else if (what === 'clear') {
      m.limit.warnedAt = null;
      if (m.limit.asking) {
        m.limit.asking = false;
        this.renderAsk(m);
      }
    } else if (what === 'stop') {
      this.notice(m, 'warn', `Stopped at the ${S.limitName(limitMs)}.`);
      await this.stop('limit', { auto: true });
      return true;
    }
    return false;
  }

  /** "Keep going" on the limit question (or its notification): 30 more minutes, as often as wanted. */
  extendLimit() {
    const m = this.m;
    if (!m || !m.live || m.stopping) return this.notRecording();
    m.limit.extraMs += S.EXTEND_MS;
    m.limit.warnedAt = null;
    m.limit.asking = false;
    const limitMs = this.limitMs(m);
    this.append(m, { t: 'limit', limit_sec: Math.round(limitMs / 1000) });
    this.log('info', 'recording limit extended', { meeting: m.id, limit_sec: Math.round(limitMs / 1000) });
    this.renderAsk(m);
    this.d.ui.flash({ kind: 'hint', tag: 'Recording', text: `30 more minutes. It stops at ${S.lengthText(limitMs)}.`, ms: 7000 });
    this.publish();
    return { ok: true, limit_sec: Math.round(limitMs / 1000) };
  }

  // Capture excludes paused tracks from AUDIO_IDLE. A one-sided interval may ask but cannot stop.
  endSignals(m) {
    const audioIdle = Boolean(m.notices.AUDIO_IDLE && !m.paused && !m.captureDown && !m.sleptAt);
    const both = SIDES.every((side) => !m.absent[side] && !m.muted[side] && m.captureOn[side]);
    return {
      audioIdle,
      endedAt: both ? m.ends.endedAt : null,
      quietStopMs: S.quietStopMsFor(this.d.getSettings().quiet_stop_minutes),
    };
  }

  // Run on binary transitions and every tick. The pill and the final check use the same live signals.
  async checkEnd(m, now) {
    if (this.m !== m || !m.live || m.stopping) return false;
    const signals = this.endSignals(m);
    // Time spent on Never cannot spend a timer selected while the question is already open.
    if (m.ask?.kind === 'quiet' && m.ask.delay !== signals.quietStopMs) {
      m.ask.delay = signals.quietStopMs;
      m.ask.timerSince = now;
    }
    const decision = S.endRules({
      now, scheduledEnd: m.scheduledEnd, ask: m.ask, kept: m.ends.kept, asked: m.ends.asked,
      idleSince: m.ends.idleSince ?? (m.paused ? now : null),
      ...signals,
    });
    if (!decision) {
      if (m.ask?.kind === 'quiet') this.renderAsk(m);
      return false;
    }
    if (decision.close) {
      m.ask = null;
      this.renderAsk(m);
      return false;
    }
    if (decision.remind) {
      m.ends.asked.overtime = true;
      const ask = m.ask;
      this.d.notify({ title: 'Call.md', body: this.askNotice(m, { kind: 'overtime' }), onClick: () => this.showAsk(m, ask) });
      this.renderAsk(m);
      return false;
    }
    if (decision.ask) {
      this.openAsk(m, decision.ask, now, signals.quietStopMs);
      return false;
    }
    if (decision.stop === 'ended') {
      this.notice(m, 'info', 'Stopped after the meeting went quiet.');
      await this.stop('ended', { auto: true });
      return true;
    }
    if (decision.stop === 'idle') {
      const text = this.idleStopText(m, now);
      this.notice(m, 'info', text.flash);
      await this.stop('idle', { auto: true, text });
      return true;
    }
    return false;
  }

  /**
   * Capture 0.3.5's meeting signals (capture.js meetingSignal): another app's call started or ended. Kept and
   * logged, with the app's id (never a window title); in a recording, also in events.jsonl; and passed to the
   * call card (main.js), which handles the explicit stop-on-end setting.
   */
  onMeetingSignal(m, signal) {
    if (!signal || (signal.kind !== 'detected' && signal.kind !== 'ended')) return;
    // Events from the idle watcher or a previous recording cannot arm a live recording.
    if (m !== this.m && (m || (this.m?.live && !this.m.stopping))) return;
    // Capture omits the app on end. Pair it with the latest detection before touching the recorded call.
    if (signal.kind === 'detected') this.dictating = nonCallApp(signal.app);
    if (this.dictating) {
      if (m) m.ends.micDetection = null;
      if (signal.kind === 'ended') this.dictating = false;
      return;
    }
    this.meeting = signal.kind === 'detected' ? { ...signal, active: true } : { ...(this.meeting || {}), ...signal, active: false };
    this.log('info', signal.kind === 'detected' ? 'meeting detected' : 'meeting ended', signal.kind === 'detected' ? { app: signal.app, camera: signal.camera, microphone: signal.microphone } : {});
    // One noticed while a recording is saved is not that recording's.
    const rec = this.m && this.m.dir && !this.m.stopping ? this.m : null;
    // A call noticed before a recording: that recording is most likely of it (the card's Record), so its app names it.
    if (!rec && signal.kind === 'detected' && signal.app) this.idleCall = { app: signal.app, at: Date.now() };
    if (!rec && signal.kind === 'ended') this.idleCall = null;
    if (rec && !rec.callApp && this.idleCall && Date.now() - this.idleCall.at < 10 * 60_000) rec.callApp = this.idleCall.app;
    if (rec) {
      this.append(rec, { t: 'meeting', kind: signal.kind, ...(signal.app ? { app: signal.app } : {}), ...(signal.kind === 'detected' ? { camera: signal.camera, microphone: signal.microphone } : {}) });
      // The app whose call this recording is. A call app stays it when dictation or a voice note takes the microphone.
      if (signal.kind === 'detected' && signal.app && (knownCallApp(signal.app) || !knownCallApp(rec.callApp))) rec.callApp = signal.app;
    }
    const recording = Boolean(rec && rec.live && !rec.stopping);
    let micApp = null;
    const now = Date.now();
    if (recording) {
      const listening = !rec.paused && !rec.sleptAt && !rec.captureDown;
      if (signal.kind === 'detected') {
        rec.ends.endedAt = null;
        rec.ends.micDetection = listening && signal.microphone === true ? signal : null;
      } else {
        // An end names no app. Only a live mic detection can authorize it, and only once.
        const paired = rec.ends.micDetection;
        rec.ends.micDetection = null;
        if (!paired || !listening || (this.d.platform === 'darwin' && !(this.d.macMajor >= 14))) return;
        // The recording label can outlive its call. Only the app that held the mic can arm a stop.
        micApp = paired.app || null;
        rec.ends.endedAt = knownCallApp(micApp) ? now : null;
      }
    }
    const busy = Boolean(this.m || this.pending || this.startPromise || this.stopPromise);
    const shown = this.d.ui.meeting?.(signal, {
      busy, recording, title: rec?.title || null, startedAt: rec?.startedAt || null,
      app: rec?.callApp || null, micApp, askOnly: Boolean(rec?.absent.them || rec?.absent.me),
    });
    if (recording) {
      // An end card after the calendar end is already the first question.
      if (shown && signal.kind === 'ended' && Number.isFinite(rec.scheduledEnd) && now >= rec.scheduledEnd) rec.ends.asked.scheduled = true;
      this.checkEnd(rec, now).catch((error) => this.log('warn', 'meeting end check failed', { error: String(error) }));
    }
  }

  /**
   * A notice from the capture program (capture 0.3.4), by code: MIC_SILENT
   * (the microphone sends silence: a card, and a dot on the mic button while
   * it lasts), AUDIO_IDLE (the quiet question), LOW_STORAGE (a card and
   * the minutes left on the bar), STORAGE_STOPPED (the disk is full: the
   * capture program stopped, so the recording stops and what was recorded is
   * sent), and from capture 0.3.10 LOW_BATTERY (a card) and BATTERY_STOPPED
   * (the battery ran down: stopped, saved and sent the same way). active false clears one. Unknown codes are left alone.
   */
  onCaptureNotice(m, n) {
    if (this.m !== m || !m.live || m.stopping || !n || typeof n.code !== 'string') return;
    const active = n.active !== false;
    const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    const was = Boolean(m.notices[n.code]);
    const now = Date.now();
    switch (n.code) {
      case 'MIC_SILENT':
        m.notices.MIC_SILENT = active ? { at: now } : null;
        // Muted or paused, silence is expected.
        if (active && !was && !m.muted.me && !m.paused) {
          const where = this.d.platform === 'darwin' ? 'System Settings, Sound' : 'your sound settings';
          this.warn(m, `Silent. Check the input in ${where}.`, 'Microphone', 15000);
        }
        break;
      case 'AUDIO_IDLE':
        if (active && (m.paused || m.sleptAt || m.captureDown)) break;
        m.notices.AUDIO_IDLE = active ? { at: now } : null;
        this.checkEnd(m, now).catch((error) => this.log('warn', 'audio idle check failed', { error: String(error) }));
        break;
      case 'LOW_STORAGE': {
        const minutes = num(n.minutesLeft);
        m.notices.LOW_STORAGE = active ? { at: now, minutes } : null;
        if (active && !was) {
          this.warn(m, minutes !== null ? `Disk almost full: about ${S.lengthText(Math.max(1, Math.round(minutes)) * 60_000)} left. Free some space.` : 'Disk almost full. Free some space.', 'Disk space', 15000);
        }
        break;
      }
      case 'LOW_BATTERY': {
        // Capture 0.3.10: the battery is low (a computer without one never says it). Said once per low-battery edge.
        const percent = num(n.batteryPercent);
        // Any inactive notice ends the edge, whatever else it carries; only an active one with no battery is ignored.
        if (!active) {
          m.notices.LOW_BATTERY = null;
          break;
        }
        if ('batteryPercent' in n && n.batteryPercent === null) break;
        m.notices.LOW_BATTERY = { at: now, percent };
        if (!was) this.warn(m, 'Battery low. Plug in to keep recording.', 'Battery', 15000);
        break;
      }
      case 'BATTERY_STOPPED': {
        // Capture 0.3.10 stopped, saved and is sending what was recorded at 5% or less: the recording ends like a full disk,
        // and the file is followed as usual (no failure to show).
        if (!active) break;
        m.notices.BATTERY_STOPPED = { at: now, percent: num(n.batteryPercent) };
        this.log('warn', 'the battery ran low, the capture program stopped and saved the recording', { percent: num(n.batteryPercent) });
        this.stop('battery', {
          auto: true,
          text: { why: 'Recording stopped: battery low.', flash: 'Recording stopped: battery low. The call so far is saved.', body: `“${clean(m.title, 80)}” stopped: battery low. The call so far is saved.` },
        }).catch((e) => this.log('error', 'stop failed', { error: String(e) }));
        return;
      }
      case 'SYSTEM_OVERLOADED':
        // Capture 0.3.10: this computer cannot keep up. Nothing the person can do mid-call, and the recording carries on:
        // the log only, at the edges.
        m.notices.SYSTEM_OVERLOADED = active ? { at: now } : null;
        // One line per transition, and nothing else: no generic notice entry, and nothing published (nothing shown changed).
        if (active !== was) this.log('warn', active ? 'this computer is overloaded, the capture program says it may drop frames' : 'the overload is over');
        return;
      case 'LIVE_UNAVAILABLE':
        // Capture 0.3.6: the live streams will not come; the recording on this computer carries on and is sent.
        m.notices.LIVE_UNAVAILABLE = active ? { at: now } : null;
        if (active && m.liveWait) m.liveWait('unavailable');
        // Capture 0.3.10: live lost during the recording (the streams had come): it can come back (watchConnections says what is so).
        else if (active) for (const side of SIDES) if (m.transcribing[side]) this.liveAway(m, side, now - LIVE_LOST_MS, now);
        break;
      case 'STORAGE_STOPPED':
        if (!active) break;
        m.notices.STORAGE_STOPPED = { at: now };
        this.notice(m, 'error', 'The capture program stopped: the disk is full.');
        this.stop('storage', {
          auto: true,
          text: { why: 'Recording stopped: the disk is full.', flash: 'Recording stopped: the disk is full. What was recorded is kept.', body: `"${clean(m.title, 80)}" stopped: the disk is full. What was recorded is kept.` },
        }).catch((e) => this.log('error', 'stop failed', { error: String(e) }));
        return;
      default:
        return;
    }
    this.log('info', 'recorder notice', { code: n.code, active, ...(n.severity ? { severity: String(n.severity).slice(0, 12) } : {}) });
    this.publish();
  }

  /** The bar's "N min left": the disk's estimate while it is nearly full, else null. */
  storageLeftMs(m) {
    const low = m && m.notices && m.notices.LOW_STORAGE;
    if (!low || !Number.isFinite(low.minutes)) return null;
    return Math.max(0, low.minutes * 60_000 - (Date.now() - low.at));
  }

  /** Opens one of the end rules' questions, and says it in a notification too. */
  openAsk(m, kind, now, delay) {
    const before = m.ask;
    m.ask = { kind, at: now };
    if (kind === 'quiet') m.ask.delay = delay;
    this.log('info', 'recording end question', { kind, previous: before?.kind || null, paused: m.paused });
    if (kind === 'scheduled' || kind === 'overtime') m.ends.asked[kind] = true;
    if (kind === 'quiet' && Number.isFinite(m.scheduledEnd) && now >= m.scheduledEnd) m.ends.asked.scheduled = true;
    this.append(m, { t: 'notice', level: 'info', message: `Asked: ${this.askText(m, m.ask)}`, ask: kind });
    this.renderAsk(m);
    if (before && this.askText(m, before) === this.askText(m, m.ask)) return;
    const ask = m.ask;
    // A click on the notification, maybe much later, only shows the question again while it is open; it never stops anything.
    this.d.notify({ title: 'Call.md', body: this.askNotice(m, ask), onClick: () => this.showAsk(m, ask) });
  }

  askText(m, ask) {
    switch (ask.kind) {
      case 'scheduled':
      case 'overtime':
        return `This meeting was scheduled to end at ${hhmm(new Date(m.scheduledEnd))}. Keep recording?`;
      case 'idle': {
        const minutes = Math.max(1, Math.round((ask.at - (m.ends.idleSince || ask.at)) / 60_000));
        return `${m.paused ? 'Paused' : 'Both sides muted'} for ${S.lengthText(minutes * 60_000)}. Still need this recording?`;
      }
      default:
        return 'Meeting over?';
    }
  }

  askNotice(m, ask) {
    const title = clean(m.title, 80);
    switch (ask.kind) {
      case 'scheduled':
      case 'overtime':
        return `"${title}" was scheduled to end at ${hhmm(new Date(m.scheduledEnd))} and is still recording.`;
      case 'idle':
        return `"${title}": ${this.askText(m, ask)} It stops in 10 minutes unless you choose Keep.`;
      default:
        return `"${title}" looks over. Stop recording?`;
    }
  }

  /** The words for a stop after rule 4. */
  idleStopText(m, now) {
    const title = clean(m.title, 80);
    const long = S.lengthText(now - (m.ends.idleSince || now));
    return m.paused
      ? { why: `Stopped after ${long} paused.`, flash: `Stopped after ${long} paused. Everything up to then is saved.`, body: `"${title}" was paused for ${long}, so Call.md stopped recording. Everything up to then is saved.` }
      : {
          why: `Stopped after ${long} with both sides muted.`,
          flash: `Stopped after ${long} with both sides muted. Everything up to then is saved.`,
          body: `"${title}" had both sides muted for ${long}, so Call.md stopped recording. Everything up to then is saved.`,
        };
  }

  /** The question on the controls for a meeting: the length limit first, then the end rules'. Sent only when it changes. */
  renderAsk(m) {
    if (this.m !== m || !m.live || m.stopping) return;
    // The window picker first (the user is choosing), then the length limit, the end rules' question, and the window's own question.
    const picker = this.picker && this.picker.m === m ? this.picker : null;
    const pill = picker
      ? this.pickerPill(picker)
      : m.limit.asking
        ? this.limitPill(m)
        : m.ask
          ? this.askPill(m, m.ask)
          : m.windowPrompt
            ? this.windowPromptPill(m)
            : m.sidePrompt
              ? this.sidePromptPill(m)
              : null;
    const key = pill ? JSON.stringify(pill) : null;
    if (key === m.shownAsk) return;
    m.shownAsk = key;
    this.d.ui.pill(pill);
  }

  askPill(m, ask) {
    // A question that stops the recording if nobody answers says when (the controls count down).
    const stopsAt = S.askStopsAt(ask, this.endSignals(m));
    return {
      kind: 'end',
      ask: ask.kind,
      text: this.askText(m, ask),
      ...(stopsAt ? { stopsAt } : {}),
      actions: [
        { id: 'stop', label: 'Stop' },
        { id: 'keep', label: ask.kind === 'idle' ? 'Keep' : 'Keep recording' },
      ],
    };
  }

  limitPill(m) {
    const limitMs = this.limitMs(m);
    const stopAfter = Number.isFinite(m.limit.warnedAt) ? S.limitStopAt(limitMs, m.limit.warnedAt) : null;
    const stopsAt = stopAfter === null ? null : m.clock.deadline(stopAfter);
    return {
      kind: 'limit',
      text: `This recording stops at the ${S.limitName(limitMs)}.`,
      ...(stopsAt ? { stopsAt } : {}),
      ...(!stopsAt && m.paused && stopAfter !== null ? { remainingMs: Math.max(0, stopAfter - m.clock.elapsedMs()) } : {}),
      actions: [{ id: 'extend', label: 'Keep going', primary: true }],
      closable: true,
    };
  }

  /** Brings a question back on the controls (a click on its notification), only while it is still open for that meeting. */
  showAsk(m, ask) {
    if (this.m !== m || !m.live || m.stopping) return false;
    const open = ask === 'limit' ? m.limit.asking : m.ask === ask;
    if (!open) return false;
    m.shownAsk = null;
    this.renderAsk(m);
    return true;
  }

  /**
   * Keep recording (or Keep) on the open question. Keep recording: no new
   * question for ten minutes. Keep, while paused or muted: the next one in
   * twenty minutes.
   */
  keepGoing(now = Date.now()) {
    const m = this.m;
    if (!m || !m.live || m.stopping) return;
    m.ends.endedAt = null;
    if (!m.ask) m.ends.kept.quiet = now;
    if (m.ask) {
      if (m.ask.kind === 'idle') m.ends.kept.idle = now;
      else m.ends.kept.quiet = now;
      this.append(m, { t: 'notice', level: 'info', message: 'Kept recording.', ask: m.ask.kind });
    }
    m.ask = null;
    this.renderAsk(m);
  }

  /** The x on the recorder's question: the limit warning goes (the stop still comes); an end question stays answerable by its buttons. */
  dismissAsk() {
    const m = this.m;
    if (!m || !m.live) return;
    if (m.limit.asking) {
      m.limit.asking = false;
      m.shownAsk = undefined; // the controls closed it already: say what shows now, even if that is nothing
      this.renderAsk(m);
    } else if (m.windowPrompt && !m.ask) {
      m.windowPrompt = null; // the x on the window's question keeps audio only
      m.shownAsk = undefined;
      this.renderAsk(m);
    } else if (m.sidePrompt && !m.ask) {
      m.sidePrompt = false; // Not now: the call goes on with one side
      m.shownAsk = undefined;
      this.renderAsk(m);
    }
  }

  // ------------------------------------------------------- sleep and wake

  /** The computer goes to sleep: the clock stops (main.js calls this on suspend). */
  onSleep(now = Date.now()) {
    const m = this.m;
    if (!m || !m.live || m.stopping || m.sleptAt) return;
    m.sleptAt = now;
    m.clock.pause(now);
    if (m.limit.asking) this.renderAsk(m);
    this.log('info', 'the computer went to sleep during a recording');
  }

  /**
   * The computer woke up (main.js calls this on resume, and a tick does
   * when nothing said so). After 15 minutes or more asleep the recording
   * stops and is saved, and the controls and a notification say why.
   * Otherwise the clock runs again unless paused, and the live connections,
   * which rarely survive a sleep, are opened again now instead of after the
   * next missed ping.
   */
  async onWake(now = Date.now()) {
    const m = this.m;
    if (!m || !m.live || m.stopping) return null;
    const slept = m.sleptAt ? now - m.sleptAt : null;
    // The same wake, told twice (the system, then a tick): once is enough.
    if (slept === null && m.wokeAt && now - m.wokeAt < this.t.sleepSettleMs) return null;
    m.wokeAt = now;
    this.resetEndSignals(m);
    // Nothing is captured while the computer sleeps: clip times leave the stretch out, as they do a pause.
    if (slept !== null && !m.paused) this.append(m, { t: 'slept', from: m.sleptAt, to: now });
    m.sleptAt = null;
    m.fileAgain();
    m.lastTickAt = now;
    if (!m.paused) m.clock.resume(now);
    this.log('info', 'the computer woke up during a recording', { slept_ms: slept });
    if (slept !== null && slept >= S.SLEEP_STOP_MS) {
      const long = S.lengthText(slept);
      const title = clean(m.title, 80);
      this.notice(m, 'warn', `Stopped because the computer was asleep for ${long}.`);
      return this.stop('slept', {
        auto: true,
        text: {
          why: `Stopped because the computer was asleep for ${long}.`,
          flash: `Stopped because the computer was asleep for ${long}. Everything before that is saved.`,
          body: `The computer was asleep for ${long}, so Call.md stopped recording "${title}". Everything before that is saved.`,
        },
      });
    }
    if (m.limit.asking) this.renderAsk(m);
    if (slept === null || slept > 10_000) for (const kind of KINDS) this.dropSocket(m, kind, 'after sleep');
    for (const wake of [...m.wakers]) wake();
    return null;
  }

  // ---------------------------------------------------------------- export

  // Keep the job at its current stage until a usable credential is back.
  // A refused write must not run again on every poll with the same credential.
  async processingClient(job) {
    const meetingId = job.id;
    job.guard();
    const key = await this.d.auth.credential();
    if (!key) throw new MediaPaused();
    job.guard(key);
    const refused = this.processingAuth.get(meetingId);
    if (refused && refused === hash('sha256', key)) throw new MediaPaused();
    if (this.processingAuth.delete(meetingId)) {
      const poll = this.savePolls.get(meetingId) || this.exportPolls.get(meetingId);
      if (poll) poll.began = Date.now();
    }
    return this.newClient(key);
  }

  async processingRequest(job, operation, { statusRead = false, read = statusRead } = {}) {
    const client = await this.processingClient(job);
    let used = client;
    // Until another GET actually starts, a blocked renewal or a stale
    // credential cannot replace the original status response.
    let refusal;
    const beforeRefresh = error => {
      if (statusRead) refusal = error;
      job.guard();
    };
    const request = (vdb) => {
      const guard = () => job.guard(vdb.apiKey);
      if (read) guard();
      else {
        if (this.deletes.state(job.id)) throw new MediaPaused();
        job.begin(vdb.apiKey);
        this.mediaWrites.add(job);
      }
      used = vdb;
      refusal = null;
      return operation(vdb, guard);
    };
    try {
      return await (read ? this.readClient(client, request, beforeRefresh) : request(client));
    } catch (cause) {
      const error = refusal || cause;
      if (error instanceof MediaPaused) throw error;
      if (!read) {
        if (!refusedMediaWrite(error)) {
          this.log('warn', 'a request about a recording got no answer', { meetingId: job.id, status: Number(error.response?.status || error.status) || null, code: typeof error.code === 'string' ? error.code : null });
          throw new MediaPaused();
        }
        await job.commit(job.info.export);
      }
      // A status refusal still needs its local checkpoint when the
      // meeting is unreadable. commit validates the revision on each try.
      try {
        job.guard();
      } catch (paused) {
        const status = Number(error.response?.status || error.status);
        if (statusRead && status >= 400 && status < 500 && !error.terminalJob) throw error;
        throw paused;
      }
      if (isAuthError(error)) {
        this.processingAuth.set(job.id, hash('sha256', used.apiKey));
        if (!read) this.d.auth.credential({ refresh: true, used: used.apiKey }).catch(() => {});
      }
      throw error;
    }
  }

  // An HTTP refusal to read a job tells us nothing about its outcome.
  // Persist the schedule so relaunch and manual refresh cannot reset it.
  async mediaStatus(job, url, request) {
    const exp = job.info.export;
    const previous = exp.status_check?.url === url ? exp.status_check : null;
    let result;
    try {
      result = await this.processingRequest(job, request, { statusRead: true });
    } catch (error) {
      // The caller checkpoints the terminal transition. Remove its wait
      // in that same write, before a replacement can inherit the budget.
      if (error.terminalJob) {
        delete exp.status_check;
        throw error;
      }
      const status = Number(error.response?.status || error.status);
      if (error instanceof MediaPaused || error.unknownOutcome || !(status >= 400 && status < 500)) throw error;
      // A new sign-in may resume a 401 sooner. The refused credential
      // remains blocked by processingClient, even while the timer runs.
      const attempt = previous?.attempt || 0;
      const wait = STATUS_BACKOFF_MS[attempt];
      const next = { ...exp, status_check: { url, auth: status === 401, attempt: attempt + 1, next_at: wait ? Date.now() + wait : null } };
      if (!wait) {
        const stopped = { status: 'failed', reason: 'status_unavailable', at: new Date().toISOString() };
        if (exp.status === 'ready') next.save = { ...exp.save, ...stopped };
        else Object.assign(next, stopped, { source: 'mix' });
      }
      await job.commit(next);
      if (!wait) {
        this.log('warn', 'could not confirm recording progress', { meetingId: job.id, status });
        job.guard();
        if (next.status === 'failed') this.rerenderReview(job.id);
      }
      throw new MediaPaused();
    }
    if (previous) {
      delete exp.status_check;
      await job.commit(exp);
    }
    return result;
  }

  async mediaStep(id, saving, run, origin) {
    let job;
    const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
    try {
      const info = store.readJson(file);
      if (!info) throw new MediaPaused();
      if (!saving && info.export?.status === 'ready') {
        if (!playable(info.export) && info.status !== 'recording') this.repairPlayer(id, info);
        if (playable(info.export)) return info.export;
      }
      job = new MediaJob(this, id, info, { origin });
      await job.recover();
      const check = job.info.export?.status_check;
      if (check && !check.next_at) return saving ? 'failed' : job.info.export;
      if (check?.next_at > Date.now() && !(check.auth && this.processingAuth.get(id))) throw new MediaPaused();
      await job.verifyOwner();
      job.guard();
      return await run(job);
    } catch (error) {
      if (!(error instanceof MediaPaused)) throw error;
      if (!this.closed && !this.processingAuth.has(id)) this.processingAuth.set(id, null);
      const exp = this.exportNow(id);
      if (saving) return exp?.save?.status === 'failed' ? 'failed' : 'pending';
      return exp?.status === 'failed' || exp?.status === 'ready' ? exp : null;
    } finally {
      this.mediaWrites.delete(job);
    }
  }

  pollExport(meetingId, { giveUpMs = this.t.exportGiveUpMs, mix = true } = {}) {
    if (this.closed || this.exportPolls.has(meetingId)) return;
    const poll = { began: Date.now(), timer: null, checking: false, mix };
    this.exportPolls.set(meetingId, poll);
    // The wait can end hours later, when another call is in the folder. A drive that is away can still come back.
    const file = path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json');
    let origin = null;
    const pin = () => origin ||= store.readInfo(file) && pinWriting(this, meetingId);
    pin();
    const schedule = (delay) => {
      if (this.closed) return this.exportPolls.delete(meetingId);
      poll.timer = setTimeout(run, delay);
      if (poll.timer.unref) poll.timer.unref();
      return null;
    };
    const run = async () => {
      poll.checking = true;
      pin();
      const result = await this.checkExport(meetingId, { mix }).catch((e) => {
        this.log('warn', 'export check failed', { meetingId, error: String(e) });
        return null;
      });
      poll.checking = false;
      if (this.quitting || this.closed) return this.exportPolls.delete(meetingId);
      if (result && (result.status === 'ready' || result.status === 'failed')) return this.exportPolls.delete(meetingId);
      const wake = this.exportNow(meetingId)?.status_check?.next_at;
      if (wake > Date.now() && !this.processingAuth.get(meetingId)) return schedule(wake - Date.now());
      // Unavailable credentials or an unsuccessful read tell us nothing about the recording.
      // Keep the same poll (including the no-mix rule for old calls) until the server answers.
      if (!result || this.processingAuth.has(meetingId)) return schedule(this.t.exportSlowMs);
      if (Date.now() - poll.began > giveUpMs) {
        // A video already exists. A late player link cannot turn it into a failed export.
        if (result.video_id) return schedule(this.t.exportSlowMs);
        // A recording file on its way from this computer is waited for as long as the capture program keeps trying.
        if (this.delivering(meetingId) !== false) return schedule(this.t.exportSlowMs);
        if (!origin?.current()) {
          // The call that is there now gets a wait of its own.
          origin = null;
          poll.began = Date.now();
          return schedule(this.t.exportSlowMs);
        }
        const terminal = this.exportFailed(meetingId, 'timeout', origin);
        if (!terminal) return schedule(this.t.exportSlowMs);
        this.exportPolls.delete(meetingId);
        return null;
      }
      return schedule(Date.now() - poll.began < 2 * 60 * 1000 ? this.t.exportFastMs : this.t.exportSlowMs);
    };
    schedule(this.t.exportFastMs);
  }

  /** True while a meeting's mixed recording is rendering and its job is younger than the render wait. */
  mixRendering(info) {
    const exp = info.export;
    if (!exp || exp.status !== 'pending' || exp.stage !== 'mixing' || !exp.render) return false;
    const age = Date.now() - Number(exp.render.started_at);
    return age >= 0 && age < this.t.mixRenderWaitMs;
  }

  /**
   * Looks at a meeting's recording once and takes the next step towards its
   * link; writes info.json, events.jsonl and summary.md when it is ready.
   * One look at a time per meeting: the poll, the review page, share and
   * clip all ask, and a second ask gets the first one's answer.
   * mix false: only VideoDB's own export is looked at (an old meeting).
   */
  checkExport(meetingId, opts = {}) {
    if (this.deletes.state(meetingId)) return Promise.resolve(null);
    const running = this.exportChecks.get(meetingId);
    if (running) return running;
    const job = this.mediaStep(meetingId, false, job => this.runCheckExport(job, opts), opts.origin).finally(() => this.exportChecks.delete(meetingId));
    this.exportChecks.set(meetingId, job);
    return job;
  }

  /**
   * VideoDB's own export of the capture comes first, every time: it makes
   * one for a capture with a screen, and that one wins. For audio only it
   * never does, so once the meeting has ended Call.md makes the recording
   * itself (mixStep).
   */
  async runCheckExport(job, { mix = this.exportPolls.get(job.id)?.mix ?? true } = {}) {
    const { id: meetingId, info } = job;
    if (info.export?.stage === 'rendered') return this.finishMedia(job);
    if (playable(info.export) || (info.export?.status === 'failed' && this.exportPolls.has(meetingId))) return info.export;
    if (!info.capture_session_id && !info.export?.video_id) return null;
    // Capture already has a video. Ask for its links without starting another delivery.
    if (info.export?.video_id) {
      const { stage, ...record } = info.export;
      const links = await this.processingRequest(job, (client, guard) => client.videoLinks(info.collection_id, record.video_id, guard), { read: true });
      job.guard();
      if (!links) return { status: 'pending', video_id: record.video_id };
      return this.recordingReady(meetingId, { ...record, status: 'ready', stream_url: links.streamUrl, player_url: links.playerUrl, length_sec: links.lengthSec || record.length_sec }, { job });
    }
    let rec;
    try {
      rec = await this.processingRequest(job, (client, guard) =>
        client.exportedRecording(info.capture_session_id, info.collection_id, guard), { read: true });
    } catch (error) {
      if (error instanceof MediaPaused) throw error;
      if (isAuthError(error) || this.guardCredit(error)) return null;
      throw error;
    }
    // A delivery event can commit while the server check is in flight.
    const latest = this.exportNow(meetingId);
    if (playable(latest) || latest?.video_id || (latest?.status === 'failed' && info.export?.status !== 'failed')) return latest;
    job.guard();
    if (rec.ready) {
      return this.recordingReady(meetingId, { status: 'ready', video_id: rec.videoId, stream_url: rec.streamUrl, player_url: rec.playerUrl, length_sec: rec.lengthSec }, { job });
    }
    const exp = info.export && typeof info.export === 'object' ? info.export : null;
    const live = info.status === 'recording' || Boolean(this.m && this.m.id === meetingId);
    // The recording is a file the capture program sends: there is nothing to mix, VideoDB kept no audio of the call.
    if (info.capture_local) return live || !exp || exp.status !== 'pending' ? { status: 'pending' } : this.deliveryStep(meetingId, info);
    // For an old server export only a successful lookup can establish that there is no result.
    if (!mix) return this.exportFailed(meetingId, rec.status === 'failed' ? 'failed' : 'timeout', job.origin);
    if (live || !exp || exp.status !== 'pending') return { status: 'pending' };
    return this.mixStep(job, rec.streams || []);
  }

  // ------------------------------------------------------- the mixed recording

  /**
   * One step towards the mixed recording (mix.js), from where info.json's
   * export record says it is, so a restart picks it up there:
   *   { status: 'pending' }                                   nothing asked yet
   *   { status: 'pending', stage: 'exporting', since, tracks } each audio stream exported, or still being finished
   *   { ..., stage: 'mixing', renders, render: { job_url, started_at, length_sec } } VideoDB's editor renders the mix
   *   { ..., stage: 'rendered', result }                  the mix is ready to publish
   *   { status: 'ready', source: 'mix', stream_url, player_url, length_sec, tracks }
   * A step never waits on VideoDB: it asks, writes down the answer and returns.
   */
  mixStep(job, streams) {
    const exp = job.info.export;
    if (exp.stage === 'mixing' && !exp.render?.job_url) throw new MediaPaused();
    if (exp.stage === 'mixing') return this.mixRenderCheck(job, exp);
    return this.mixExports(job, streams);
  }

  /**
   * Asks VideoDB to export each audio stream of the session that is not
   * exported yet. "Still finalizing" is asked again on the next check; a
   * stream that recorded nothing is left out. When every stream has an
   * answer, the mix is started; with no audio at all there is nothing to make.
   */
  async mixExports(job, streams) {
    const { id: meetingId, info } = job;
    const exp = info.export;
    const tracks = Array.isArray(exp.tracks) ? exp.tracks.map((t) => ({ ...t })) : [];
    const known = new Set(tracks.map((t) => t.rtstream_id));
    const add = (id, side, createdAt) => {
      if (!id || !SIDES.includes(side) || known.has(id)) return;
      known.add(id);
      tracks.push({ rtstream_id: id, side, created_at: createdAt ?? null, state: 'pending' });
    };
    for (const s of streams) add(s.id, s.side, s.createdAt);
    // The session lists no audio stream: the meeting kept the ids it used.
    if (!streams.length && info.rtstreams) for (const side of SIDES) add(info.rtstreams[side], side, null);
    const first = !exp.stage;
    const since = Number(exp.since) > 0 ? Number(exp.since) : Date.now();
    const checkpoint = () => job.commit({ ...exp, status: 'pending', stage: 'exporting', since, tracks: tracks.map(t => ({ ...t })) });
    for (const t of tracks) {
      if (t.state !== 'pending') continue;
      if (exp.status_check && t.job_url !== exp.status_check.url) continue;
      try {
        if (!t.asset_id) {
          const r = t.job_url
            ? await this.mediaStatus(job, t.job_url, client => client.exportStatus(t.job_url))
            : await this.processingRequest(job, client => client.exportStream(t.rtstream_id));
          if (r?.state === 'processing') {
            if (t.job_url) continue;
            if (!r.jobUrl) throw new MediaPaused();
            t.job_url = r.jobUrl;
            await checkpoint();
            job.guard();
            continue;
          }
          if (!r || !['pending', 'none', 'ready'].includes(r.state) || (r.state === 'ready' && !r.assetId)) throw new MediaPaused();
          if (r.state !== 'pending') delete t.job_url;
          if (r.state === 'none') t.state = 'none';
          if (r.state === 'ready') {
            Object.assign(t, { asset_id: r.assetId, duration: r.duration, start_ms: r.startMs ?? null, fields: r.fields || [] });
            if (t.duration) t.state = 'ready';
          }
          await checkpoint();
          job.guard();
          if (r.state !== 'ready') continue;
        }
        // A failed length lookup must not export an already completed track again.
        if (!t.duration) {
          t.duration = await this.processingRequest(job, (client, guard) => client.assetLength(info.collection_id, t.asset_id, guard), { read: true });
          if (!t.duration) throw new Error('VideoDB did not say how long the exported recording is.');
        }
        t.state = 'ready';
      } catch (error) {
        if (error instanceof MediaPaused) throw error;
        if (isAuthError(error) || this.guardCredit(error)) {
          await checkpoint();
          return null;
        }
        if (t.job_url && !error.terminalJob) continue;
        delete t.job_url;
        t.errors = (Number(t.errors) || 0) + 1;
        this.log('warn', 'a recording export failed', { meetingId, rtstream: t.rtstream_id, attempt: t.errors, error: String(error) });
        if (t.errors >= MIX_TRACK_ERRORS) t.state = 'none';
      }
    }
    await checkpoint();
    job.guard();
    if (first) {
      this.log('info', 'making the recording from both sides of the call', { meetingId, streams: tracks.length });
      // A meeting from before this version waits from now: its page says the recording is on its way.
      this.rerenderReview(meetingId);
    }
    if (tracks.some((t) => t.state === 'pending')) return { status: 'pending', stage: 'exporting' };
    if (!tracks.some((t) => t.state === 'ready')) return this.exportFailed(meetingId, 'no_audio', job.origin);
    return this.startMix(job);
  }

  /** Has VideoDB's editor render the mix (mix.composition), and keeps the job's address in info.json. */
  async startMix(job) {
    const meetingId = job.id;
    let raw;
    try {
      raw = R.loadMeeting(P.meetingDir(this.d.dataDir, meetingId), undefined, { strict: true });
    } catch (error) {
      // The events say what was muted or paused, so the next check tries again.
      const poll = this.exportPolls.get(meetingId);
      if (!poll?.unread) this.log('warn', 'the recording waits for its events', { meetingId, error: error.code || error.name });
      if (poll) poll.unread = true;
      return { status: 'pending', stage: 'exporting' };
    }
    job.guard();
    if (!raw.info.export) throw new MediaPaused();
    const exp = job.info.export;
    const tries = (Number(exp.renders) || 0) + 1;
    const plan = MIX.planMix(raw, exp.tracks);
    for (const line of plan.log) this.log(line.level, line.msg, { meetingId, ...line.extra });
    if (!plan.audible) return this.exportFailed(meetingId, 'no_audio', job.origin);
    let started;
    try {
      started = await this.processingRequest(job, vdb => vdb.startRender(MIX.composition(plan)));
      if (started?.status === 'done' ? !started.streamUrl : !started?.jobUrl) throw new MediaPaused();
    } catch (error) {
      if (error instanceof MediaPaused) throw error;
      if (this.guardCredit(error)) return null;
      // Not reachable: every stream is exported, so the next check starts the mix again.
      if (unreachable(error)) return { status: 'pending', stage: 'exporting' };
      return this.mixFailed(job, { ...exp, renders: tries }, error);
    }
    if (started.status === 'done') return this.mediaReady(job, this.mixRecord(exp, started, plan.lengthSec));
    const render = { job_url: started.jobUrl, started_at: Date.now(), length_sec: plan.lengthSec };
    await job.commit({ ...exp, stage: 'mixing', renders: tries, render });
    job.guard();
    this.log('info', 'the recording is being mixed', { meetingId, attempt: tries, tracks: plan.tracks.length, length_sec: plan.lengthSec });
    return { status: 'pending', stage: 'mixing' };
  }

  /** Asks about the mix being rendered: done, still going, or failed. A network blip only means asking again. */
  async mixRenderCheck(job, exp) {
    let r;
    try {
      r = await this.mediaStatus(job, exp.render.job_url, client => client.renderStatus(exp.render.job_url));
    } catch (error) {
      if (error instanceof MediaPaused) throw error;
      if (this.guardCredit(error)) return null;
      if (!error.terminalJob) return { status: 'pending', stage: 'mixing' };
      return this.mixFailed(job, exp, error);
    }
    if (r.status === 'done') return this.mediaReady(job, this.mixRecord(exp, r, Number(exp.render.length_sec) || null));
    job.guard();
    return { status: 'pending', stage: 'mixing' };
  }

  /** A mix render failed: tried once more, then the recording could not be made. */
  async mixFailed(job, exp, error) {
    if (error instanceof MediaPaused) throw error;
    const meetingId = job.id;
    job.guard();
    if (isAuthError(error)) return this.exportNow(meetingId);
    const tries = Number(exp.renders) || 1;
    this.log('warn', 'the recording mix failed', { meetingId, attempt: tries, error: String(error) });
    if (tries >= MIX_RENDER_TRIES) return this.exportFailed(meetingId, 'mix_failed', job.origin);
    const { render, ...rest } = exp;
    await job.commit({ ...rest, stage: 'exporting', renders: tries });
    return this.startMix(job);
  }

  /**
   * info.json's export record for a finished mix: what everything that reads
   * the recording link reads. save: the recording is still to be kept as a
   * video in the account (saveVideo), counted from now.
   */
  mixRecord(exp, r, lengthSec) {
    // A new render may reuse all the same assets. Save its identity once,
    // alongside the result, so refreshing a signed link preserves it.
    return { status: 'ready', source: 'mix', render_id: randomUUID(), stream_url: r.streamUrl, player_url: r.playerUrl, length_sec: lengthSec, tracks: exp.tracks || [], save: { since: Date.now(), tries: 0 } };
  }

  async mediaReady(job, record) {
    // Make a synchronous render answer recoverable before publishing the link.
    await job.commit({ status: 'pending', stage: 'rendered', result: record });
    return this.finishMedia(job);
  }

  async finishMedia(job) {
    const record = job.info.export.result;
    if (!record?.stream_url) throw new MediaPaused();
    for (const delay of [0, 25, 100, 400]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      job.guard();
      try {
        const ready = await this.recordingReady(job.id, record, { job });
        if (!ready) throw new MediaPaused();
        this.saveVideo(job.id, { origin: job.origin });
        return ready;
      } catch (error) {
        if (!(error instanceof MediaPaused) && !store.TRANSIENT_IO.has(error.code)) throw error;
      }
    }
    throw new MediaPaused();
  }

  // ------------------------------------------ the recording as a video in the account

  /**
   * Keeps Call.md's mixed recording as a video in the person's VideoDB
   * account, so it has a video id like a recording VideoDB made itself. The
   * VideoDB apps in ChatGPT and Claude can open it then, and the review page
   * offers "Ask ChatGPT". The recording link people already have does not
   * wait for this and never changes because of it.
   *
   * Two jobs at VideoDB, kept in info.json's export.save so a restart goes on
   * from where it was and nothing is saved twice:
   *   { since, tries }                                  to be saved
   *   { since, tries, stage: 'file', job_url }          VideoDB makes an MP4 of the render
   *   { ..., stage: 'file', download_url }              the file is ready to save
   *   { ..., stage: 'video', download_url, job_url }    VideoDB takes that file in as a video
   *   { status: 'done', at } with export.video_id set   saved
   *   { status: 'failed', reason, at }                  not saved: the recording stays as it was
   * Only a recording that carries save is saved, so meetings from before this
   * are left alone.
   */
  saveVideo(meetingId, { origin } = {}) {
    if (this.closed || this.quitting) return;
    const gone = () => Boolean(origin && !origin.current());
    const running = this.savePolls.get(meetingId);
    if (running && !running.gone()) return;
    if (running) clearTimeout(running.timer); // it followed a call this folder no longer holds
    const poll = { began: Date.now(), timer: null, gone };
    const end = () => { if (this.savePolls.get(meetingId) === poll) this.savePolls.delete(meetingId); };
    this.savePolls.set(meetingId, poll);
    const later = (delay) => {
      if (this.closed || gone()) return end();
      poll.timer = setTimeout(run, delay);
      if (poll.timer.unref) poll.timer.unref();
      return null;
    };
    const run = async () => {
      if (gone()) return end();
      const state = await this.saveStep(meetingId, origin).catch((error) => {
        this.log('warn', 'saving the recording as a video: a step failed', { meetingId, error: String(error) });
        return 'pending';
      });
      if (state !== 'pending' || this.closed || this.quitting || gone()) return end();
      const wake = this.exportNow(meetingId)?.status_check?.next_at;
      if (wake > Date.now() && !this.processingAuth.get(meetingId)) return later(wake - Date.now());
      if (this.processingAuth.has(meetingId)) return later(this.t.exportSlowMs);
      if (Date.now() - poll.began > this.t.saveVideoWaitMs) {
        end();
        return this.saveFailed(meetingId, 'timeout', origin);
      }
      return later(Date.now() - poll.began < 2 * 60 * 1000 ? this.t.exportFastMs : this.t.exportSlowMs);
    };
    later(0);
  }

  /** The export record of a mixed recording that is still to be saved as a video, or null. */
  saveRecord(meetingId, info = store.readJson(path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json'))) {
    const exp = info && info.export;
    if (this.deletes.state(meetingId)) return null;
    if (!exp || exp.status !== 'ready' || exp.source !== 'mix' || exp.video_id) return null;
    if (!exp.save || exp.save.status || !exp.stream_url || !info.collection_id) return null;
    return { info, exp, save: exp.save };
  }

  /** Writes where the saving stands, unless the record moved on meanwhile (saved, failed, or no longer this recording). */
  writeSave(meetingId, save, extra = {}, origin) {
    const file = path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json');
    const now = this.saveRecord(meetingId);
    if (!now) return false;
    if (save.reason === 'timeout') {
      if (now.info.media_pending) return false;
      save = now.save.job_url || now.save.stage === 'video' ? { ...now.save, ...save } : { ...save, no_job: true };
    }
    now.info.export = { ...now.exp, ...extra, save };
    delete now.info.export.status_check;
    return store.writeJson(file, now.info, undefined, { ...OUTCOME, capture: origin?.read }) !== false;
  }

  /** One step of saving: 'pending' (ask again), 'done', 'failed', or null when there is nothing to save. */
  saveStep(meetingId, origin) {
    if (this.deletes.state(meetingId)) return Promise.resolve(null);
    if (!this.saveChecks.has(meetingId)) {
      const step = this.mediaStep(meetingId, true, job => this.runSaveStep(job), origin)
        .finally(() => this.saveChecks.delete(meetingId));
      this.saveChecks.set(meetingId, step);
    }
    return this.saveChecks.get(meetingId);
  }

  async runSaveStep(job) {
    const meetingId = job.id;
    const rec = this.saveRecord(meetingId, job.info);
    if (!rec) return null;
    const { info, exp, save } = rec;
    let checking = Boolean(save.job_url);
    let url = save.download_url;
    try {
      if (save.stage === 'video') {
        if (!save.job_url) throw new MediaPaused();
        const upload = await this.mediaStatus(job, save.job_url, client => client.uploadStatus(save.job_url));
        return this.saveUploaded(job, upload);
      }
      if (!url) {
        if (save.stage && (save.stage !== 'file' || !save.job_url)) throw new MediaPaused();
        const file = save.job_url
          ? await this.mediaStatus(job, save.job_url, client => client.downloadStatus(save.job_url))
          : await this.processingRequest(job, client => client.startDownload(exp.stream_url));
        if (!file || (file.status === 'done' && !file.downloadUrl)) throw new MediaPaused();
        if (file.status !== 'done') {
          if (!save.job_url) {
            if (!file.jobUrl) throw new MediaPaused();
            await job.commit({ ...exp, save: { ...save, stage: 'file', job_url: file.jobUrl } });
          }
          job.guard();
          return 'pending';
        }
        url = file.downloadUrl;
        await job.commit({ ...exp, save: { since: save.since, tries: save.tries, stage: 'file', download_url: url } });
      }
      if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) throw new MediaPaused();
      const name = clean(info.title, 120) || 'Meeting';
      checking = false;
      const started = await this.processingRequest(job, client =>
        client.startUpload(info.collection_id, { url, name, description: `Recorded with Call.md. Meeting ${meetingId}.`, metadata: videoMetadata(info) })
      );
      if (started?.status === 'done' ? !started.videoId : !started?.jobUrl) throw new MediaPaused();
      if (started.status === 'done') return this.saveUploaded(job, started);
      await job.commit({ ...exp, save: { since: save.since, tries: save.tries, stage: 'video', download_url: url, job_url: started.jobUrl } });
      job.guard();
      return 'pending';
    } catch (error) {
      if (error instanceof MediaPaused) throw error;
      if (isAuthError(error)) return 'pending';
      const blocked = this.guardCredit(error);
      if (blocked && credits.asPlanLimit(error)) return this.saveFailed(meetingId, 'plan_limit', job.origin); // the plan says no: waiting for hours is no use
      if (blocked || unreachable(error)) return 'pending';
      if (checking && !error.terminalJob) return 'pending';
      const tries = (Number(save.tries) || 0) + 1;
      this.log('warn', 'saving the recording as a video failed', { meetingId, attempt: tries, stage: save.stage || 'start', error: String(error) });
      if (tries >= SAVE_VIDEO_TRIES) return this.saveFailed(meetingId, 'failed', job.origin);
      // A refused save or failed video job says nothing about the MP4.
      // Keep its confirmed address when replacing only the failed step.
      const next = url ? { stage: 'file', download_url: url } : {};
      await job.commit({ ...exp, save: { since: save.since, tries, ...next } });
      return 'pending';
    }
  }

  async saveUploaded(job, r) {
    if (r.status !== 'done') {
      job.guard();
      return 'pending';
    }
    if (!r.videoId) throw new MediaPaused();
    const meetingId = job.id;
    await job.commit({ ...job.info.export, video_id: r.videoId, save: { status: 'done', at: new Date().toISOString() } });
    job.guard();
    this.log('info', 'the recording is saved as a video', { meetingId, video_id: r.videoId });
    this.rerenderReview(meetingId, job.origin);
    this.labelVideo(meetingId, r.videoId, { origin: job.origin });
    return 'done';
  }

  /** The recording could not be saved as a video. The recording link is untouched; the review page stops waiting for it. */
  saveFailed(meetingId, reason, origin) {
    if (this.writeSave(meetingId, { status: 'failed', reason, at: new Date().toISOString() }, {}, origin)) {
      // The plan's refusal is no failure: the recording is ready. So it's not in the usage events.
      if (reason !== 'plan_limit') this.track('callmd_recording_failed', { stage: 'save', error_code: reason });
      this.log('warn', 'the recording was not saved as a video', { meetingId, reason });
      this.rerenderReview(meetingId, origin);
    }
    return 'failed';
  }

  /** info.json's export record as it is now (a step that found it moved on hands it back, so the poll stops). */
  exportNow(meetingId) {
    const info = store.readJson(path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json'), null);
    return (info && info.export) || null;
  }

  /**
   * Writes a step of the mixed recording into info.json, reading the file
   * again first. A record that moved on meanwhile (ready, or failed) is
   * never overwritten: false then, and the step stops.
   */
  writeExport(meetingId, next) {
    const file = path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json');
    const info = store.readJson(file, null);
    if (!info || !info.export || info.export.status !== 'pending') return false;
    info.export = next;
    store.writeJson(file, info, undefined, OUTCOME);
    this.indexRecording(meetingId, info);
    return true;
  }

  // ------------------------------------------- the recording as a file from this computer
  //
  // A newer capture program on macOS writes the call into one video file on
  // this Mac and sends it to VideoDB after the call (lib/delivery.js). That
  // file is the meeting's recording, with a video id from the start, so there
  // is nothing to mix and nothing to save as a video afterwards. info.json:
  //   capture_local: true                                       set at the start
  //   capture_unsure: true                                      with it, when the capture program could not say so
  //   export: { status: 'pending', stage: 'delivering', since, delivery: { state, percent, ends_at } }
  //   export: { status: 'ready', source: 'file', video_id, stream_url, player_url, length_sec, partial? }
  //   export: { status: 'failed', source: 'file', reason }       'file_failed', 'file_missing' or 'delivery_failed'

  /** info.json's export record while the file is on its way. */
  deliveringRecord(sessionId, since, state = 'finishing') {
    const job = sessionId ? this.delivery.job(sessionId) : null;
    return { status: 'pending', stage: 'delivering', since, delivery: { run: ProgressDisplay.RUN, ...(job?.uploaded ? { uploaded: true } : {}), state: job ? job.state : state, percent: job ? job.percent : null, ends_at: job && Number.isFinite(job.endsAt) ? new Date(job.endsAt).toISOString() : null } };
  }

  /** The meeting a capture session belongs to (its id), or null: this app's meetings only. */
  /** How many upload tokens the capture program took for each file of a meeting (delivery.js caps them), kept beside the meeting. */
  tokensHanded(sessionId) {
    const id = this.meetingOfSession(sessionId);
    if (!id) return {};
    const file = path.join(P.meetingDir(this.d.dataDir, id), 'delivery-tokens.json');
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return {}; // never written: nothing was handed over yet
      throw error; // busy or unreadable: the count is not known, and must not be taken for zero
    }
    let kept;
    try {
      kept = JSON.parse(text);
    } catch {
      kept = null;
    }
    if (!kept || typeof kept !== 'object' || Array.isArray(kept)) throw Object.assign(new Error('The kept token counts are damaged.'), { code: 'CORRUPT' });
    return kept;
  }

  /** What delivery.js asks: the count, 0 when never written, and a damaged file counts as every token spent. */
  readTokensHanded(sessionId, recordingId) {
    try {
      return this.tokensHanded(sessionId)[recordingId];
    } catch (error) {
      if (error && error.code === 'CORRUPT') return 99;
      throw error;
    }
  }

  keepTokensHanded(sessionId, recordingId, n) {
    const id = this.meetingOfSession(sessionId);
    if (!id) return;
    let kept;
    try {
      kept = this.tokensHanded(sessionId); // an unreadable file is not overwritten from a guess: this throws and the count waits
    } catch (error) {
      if (!error || error.code !== 'CORRUPT') throw error;
      kept = {}; // damaged beyond reading: started again from what is known now
    }
    // It has to be on the disk before the token is handed over, in this very turn.
    const file = this.pages.file(id);
    const info = store.readInfo(file);
    if (!info || info === store.READ_BUSY) throw Object.assign(new Error('Meeting busy'), { code: 'EBUSY' });
    store.writeJson(path.join(path.dirname(file), 'delivery-tokens.json'), { ...kept, [recordingId]: n }, undefined, { writer: 'delivery', info });
  }

  meetingOfSession(sessionId) {
    if (!sessionId) return null;
    if (this.m && this.m.captureSessionId === sessionId) return this.m.id || sessionId;
    if (this.sessions.has(sessionId)) return this.sessions.get(sessionId) || sessionId;
    if (this.strangers.has(sessionId)) return null;
    // A folder somebody renamed, or copied, names another one. It only counts when it is the one folder left of the call,
    // and that takes a look at every call.
    const renamed = [];
    let unread = false;
    for (const [at, id] of P.listMeetingIds(this.d.dataDir).entries()) {
      if (at >= SESSION_SCAN && !renamed.length) break;
      const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
      const info = store.readJson(file, null);
      if (!info) unread ||= fs.existsSync(file);
      if (info?.capture_session_id !== sessionId) continue;
      if ((info.meeting_id ?? id) === id) {
        this.sessions.set(sessionId, id);
        return id;
      }
      renamed.push(id);
    }
    if (renamed.length === 1 && !unread) {
      this.sessions.set(sessionId, renamed[0]);
      return renamed[0];
    }
    if (renamed.length) return null; // asked again
    // Another app's recording (the capture program is shared): not looked up again.
    if (this.strangers.size < 500) this.strangers.add(sessionId);
    return null;
  }

  /** Whether the recording of this session is for this folder, not for the one its record names. */
  ownsSession(id, info) {
    return (info.meeting_id ?? id) === id || this.meetingOfSession(info.capture_session_id) === id;
  }

  /** The meeting's id for a capture session once its folder exists, or null (still starting, or not ours). */
  folderOfSession(sessionId) {
    const id = this.meetingOfSession(sessionId);
    return id && id !== sessionId ? id : null;
  }

  /** A locked meeting gives no evidence that delivery has ended. */
  delivering(meetingId) {
    const info = store.readInfo(this.pages.file(meetingId));
    if (info === store.READ_BUSY) return null;
    if (info?.capture_session_id && this.delivery.waitsFor(info.capture_session_id)) return true;
    const exp = info?.export;
    if (!exp || exp.status !== 'pending' || exp.stage !== 'delivering') return false;
    const since = Number(exp.since) || Date.parse(info.ended_at) || 0;
    return Date.now() - since < DELIVERY_WAIT_MS;
  }

  savedDeliveryUploaded(sessionId) {
    const id = this.folderOfSession(sessionId);
    const info = id && store.readJson(this.pages.file(id), null);
    return Boolean(info?.export?.status === 'pending' && info.export.stage === 'delivering' && info.export.delivery?.uploaded === true);
  }

  /**
   * A look at a meeting whose recording is a file: nothing to ask VideoDB
   * for. The delivery is told to wait for it, which also starts a capture
   * process to send it when none runs (after a launch).
   */
  deliveryStep(meetingId, info) {
    const exp = info.export;
    if (!this.ownsSession(meetingId, info)) return { status: 'pending' };
    if (exp.stage !== 'delivering') {
      // A meeting an earlier look took for one to mix: from here on it waits for its file.
      if (!this.writeExport(meetingId, this.deliveringRecord(info.capture_session_id, Number(exp.since) > 0 ? Number(exp.since) : Date.now(), 'waiting'))) return this.exportNow(meetingId);
      this.rerenderReview(meetingId);
    }
    if (info.capture_session_id) {
      this.sessions.set(info.capture_session_id, meetingId);
      this.delivery.expect(info.capture_session_id, { uploaded: exp.delivery?.uploaded === true, unsure: info.capture_unsure === true });
    }
    return { status: 'pending', stage: 'delivering' };
  }

  /** The file moved on (being closed, waiting, being sent and how far): info.json, the review page and the menu follow. */
  deliveryState(sessionId, job) {
    const meetingId = this.folderOfSession(sessionId);
    if (meetingId && !(this.m && this.m.id === meetingId && !this.m.infoSaved)) {
      const file = path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json');
      const info = store.readInfo(file);
      if (info === store.READ_BUSY) return false;
      if (info?.capture_session_id !== sessionId) return;
      const exp = info && info.export;
      if (exp && exp.status === 'pending' && exp.stage === 'delivering') {
        const uploaded = Boolean(job.uploaded || exp.delivery?.uploaded);
        if (uploaded && !job.uploaded && this.delivery.job(sessionId)) {
          this.delivery.setJob(sessionId, { uploaded: true }, { quiet: true });
        }
        info.export = { ...exp, delivery: { run: ProgressDisplay.RUN, ...(uploaded ? { uploaded: true } : {}), state: job.state, percent: job.percent, ends_at: Number.isFinite(job.endsAt) ? new Date(job.endsAt).toISOString() : null } };
        const moved = uploaded && !exp.delivery?.uploaded;
        if (moved && !info.page_removed && !Pages.readOnlyPage(info)) info.page_pending ||= {};
        store.writeJson(file, info, undefined, { ...OUTCOME, writer: 'delivery', tries: 1 });
        this.indexRecording(meetingId, info);
        if (moved) this.pages.update(meetingId);
      }
    }
  }

  /**
   * VideoDB has the file: it is the meeting's recording. A record without
   * links (only a video id) gets them from VideoDB first.
   */
  deliveryReady(sessionId, record) {
    const m = this.m;
    if (m?.captureSessionId === sessionId && !m.infoSaved) return false; // Stop is still saving the meeting
    const meetingId = this.folderOfSession(sessionId);
    if (!meetingId) return null;
    const ready = this.recordingReady(meetingId, {
      status: 'ready',
      source: 'file',
      video_id: record.video_id,
      stream_url: record.stream_url || null,
      player_url: record.player_url || null,
      length_sec: Number(record.length_sec) || null,
      ...(record.partial ? { partial: record.partial } : {}),
      ...(record.recording_id ? { recording_id: record.recording_id } : {}), // which of the call's files it is (lib/review.js partMissing)
    }, { sessionId });
    if (record.partial) this.log('warn', record.partial === 'missing_audio_sources' ? "a side's sound is not in the delivered recording" : 'the delivered recording stopped early', { meetingId, reason: record.partial });
    return ready;
  }

  /**
   * A capture that began during the call says whether it writes the call into a file (AudioCapture.writesFile): yes,
   * no, or null when it could not say. "No" and null never take back an earlier yes.
   */
  fileAnswer(m, local) {
    if (local ? m.localFile && !m.info.capture_unsure : local !== null || m.localFile) return;
    m.localFile = m.info.capture_local = true;
    if (local) delete m.info.capture_unsure;
    else m.info.capture_unsure = true;
    this.saveInfo(m, 'capture');
  }

  fileFailed(meetingId) {
    const info = store.readInfo(this.pages.file(meetingId));
    return info !== store.READ_BUSY && info?.export?.status === 'failed' && info.export.reason === 'file_failed';
  }

  /** In place of the Saved card: the same words the call's page uses. */
  failedCard(meetingId) {
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const hasSpeech = store.readJsonLines(path.join(dir, 'events.jsonl')).some((e) => e && e.t === 'transcript');
    const summary = store.readJson(path.join(dir, SUMMARY.SUMMARY_JSON), null);
    const said = playerPlaceholder({ hasSpeech, recording: { status: 'failed' } }, { summaryReady: summary?.status === 'ready' });
    this.d.ui.flash({ kind: 'saved', slot: 'saved', failed: true, tag: said.title, text: said.note || said.title, actions: [{ id: 'open-review', label: 'Open', primary: true }], meeting: meetingId });
  }

  /** A notification said that a call which stopped by itself was saved, and its file failed after that: a true one takes its place. */
  correctNotice(meetingId) {
    const told = this.toldSaved.get(meetingId);
    if (!told) return;
    this.toldSaved.set(meetingId, null);
    if (typeof told.close === 'function') told.close();
    this.d.notify({ title: 'Call.md', body: `"${told.title}": ${failedText(told.hasLines)}`, onClick: () => this.openReviewPage(meetingId) });
  }

  /** The file will not come: it could not be closed, or VideoDB did not take it. The transcript and the notes stay. */
  deliveryFailed(sessionId, reason) {
    const m = this.m;
    if (m?.captureSessionId === sessionId && !m.infoSaved) return false; // Stop is still saving the meeting
    const meetingId = this.folderOfSession(sessionId);
    if (!meetingId) return null;
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const infoFile = path.join(dir, 'info.json');
    const info = store.readInfo(infoFile);
    if (info === store.READ_BUSY) return false;
    if (info?.capture_session_id !== sessionId) return null;
    if (info.status === 'recording') return false;
    if (playable(info.export)) return info.export;
    if (info.export?.video_id) return info.export; // a late file failure cannot undo server acceptance
    if (!info.capture_local && info.export?.stage !== 'delivering') return null; // it waits for no file: its recording comes another way
    const unknown = unknownMedia(info.export) ? { media_unknown: true } : {};
    if (reason === 'no_file') {
      // The capture program could not say whether it wrote a file, and there is none: the recording comes from VideoDB, as without one.
      delete info.capture_local;
      delete info.capture_unsure;
      info.export = { status: 'pending', since: Date.now(), ...unknown };
      store.writeJson(infoFile, info, undefined, FILE_CLAIM);
      this.indexRecording(meetingId, info);
      this.rerenderReview(meetingId);
      this.pollExport(meetingId);
      return info.export;
    }
    const already = info.export && info.export.status === 'failed';
    info.export = { status: 'failed', reason, at: new Date().toISOString(), source: 'file', ...unknown };
    // Nothing of the screen was recorded, so the call doesn't name it.
    if (reason === 'file_failed' && info.screen && this.neverBegan.has(meetingId)) info.screen = { app: null, recorded: false, apps: [] };
    if (info.status === 'processing') info.status = 'complete';
    store.writeJson(infoFile, info, undefined, FILE_CLAIM);
    this.indexRecording(meetingId, info);
    // Not when the recording came after all, while the file was held.
    this.followUp('event', meetingId, info, { event: { ts: Date.now(), t: 'export_failed', reason }, onlyIf: 'failed', once: already });
    if (!already) this.track('callmd_recording_failed', { stage: 'delivery', error_code: reason });
    this.rerenderReview(meetingId);
    this.log('warn', 'the recording file did not reach VideoDB', { meetingId, reason });
    // Also when an earlier try saved the failure and got no further: what was said is still to be taken back.
    if (reason === 'file_failed' && (already ? this.toldSaved.get(meetingId) : this.toldSaved.has(meetingId))) {
      if (!this.m) this.failedCard(meetingId);
      this.correctNotice(meetingId);
    }
    return info.export;
  }

  // A process can discover files from several logins, including when the
  // picker starts it. A known session alone never authorizes a relay.
  ownsDelivery(sessionId, key) {
    if (this.closed || this.quitting) return false;
    const id = this.folderOfSession(sessionId);
    const info = id && store.readJson(this.pages.file(id));
    return info?.capture_session_id === sessionId && info.capture_local &&
      info.export?.status === 'pending' && info.export.stage === 'delivering' && Boolean(mediaOwner(info)) && mediaOwner(info) === this.pages.owner(key);
  }

  /** A call that waits for its file already. One saved without knowing whether it has a file: it has one. Null: not saved now. */
  sureOfFile(sessionId) {
    const id = this.folderOfSession(sessionId);
    const file = id && this.pages.file(id);
    const info = file && store.readInfo(file);
    if (info === store.READ_BUSY) return null;
    if (!info || info.capture_session_id !== sessionId || !info.capture_local) return false;
    if (!info.capture_unsure) return true;
    delete info.capture_unsure;
    try {
      store.writeJson(file, info, undefined, FILE_CLAIM);
      return true;
    } catch {
      return null; // asked again with the next word about the file
    }
  }

  /**
   * Whether a call that waits for VideoDB's streams may wait for its file instead: the capture program has one for its
   * session, and nothing was made from the streams yet, so the call can't get two recordings. Null: not known now.
   * The same for a call that gave up on the streams: they had no sound, or never came (streamsGaveUp).
   */
  mayClaimFile(sessionId, key) {
    const claim = this.fileClaim(sessionId, key);
    return claim === 'yes' ? true : claim === 'no' ? false : null;
  }

  /** The same with the reason: 'yes', 'no', or why it can't be told now. */
  fileClaim(sessionId, key) {
    const id = this.folderOfSession(sessionId);
    if (!id || this.closed || this.quitting) return 'closing';
    const info = store.readInfo(this.pages.file(id));
    if (info === store.READ_BUSY) return 'details_busy';
    if (info?.status === 'recording' || info?.capture_local) return 'has_file';
    const exp = info?.export;
    if (info?.capture_session_id !== sessionId || !(exp?.status === 'pending' || streamsGaveUp(exp)) || !mediaOwner(info) ||
      madeFromStreams(exp) || madeFromStreams(exp.resume)) return 'no';
    if (mediaOwner(info) !== this.pages.owner(key)) return 'other_account';
    if (!Object.hasOwn(info, 'media_pending')) return 'yes';
    // A request to VideoDB began: its answer comes first, while it runs in this process or once it is saved. Otherwise no
    // answer will ever come. It asked for one audio stream (the checks above leave no other), so the file is the recording.
    if (this.exportChecks.has(id) || [...this.mediaWrites].some((job) => job.id === id)) return 'request_running';
    return savedAnswer(this, info) || 'yes';
  }

  /**
   * A call is no longer asked about its file: said once per launch, with the reason, when it waits for its recording.
   * reason: 'no_file' (the list has none) or 'no' (none that can be sent, or its recording comes another way).
   */
  leftWaiting(sessionId, reason) {
    const id = this.folderOfSession(sessionId);
    if (id && reason && this.retryStreams(id)) return;
    const claim = reason || this.fileClaim(sessionId);
    if (!id || claim === 'no' || claim === 'has_file' || this.toldWaiting.has(id)) return;
    if (this.exportNow(id)?.status === 'failed') return; // it waits for nothing
    this.toldWaiting.add(id);
    this.log('info', 'a call goes on waiting for its recording', { meetingId: id, reason: claim === 'yes' ? 'no_list' : claim });
  }

  /**
   * A recent call that waited in vain for VideoDB's own export, which never comes for audio only: Call.md makes its
   * recording from the streams now. Any other failed call stays as it is.
   */
  retryStreams(id, info = store.readInfo(this.pages.file(id))) {
    if (this.closed || this.quitting || !info || info === store.READ_BUSY || this.deletes.state(id)) return false;
    const exp = info.export;
    const recent = Boolean(info.capture_session_id) && Date.now() - Date.parse(info.ended_at || info.started_at) < MIX_PAST_MS;
    if (!recent || exp?.status !== 'failed' || exp.reason !== 'timeout' || exp.source === 'mix' || exp.source === 'file') return false;
    const next = { ...info, export: { status: 'pending', since: Date.now() }, ...(info.status === 'complete' ? { status: 'processing' } : {}) };
    try {
      store.writeJson(this.pages.file(id), next, undefined, { ...OUTCOME, base: info });
    } catch (error) {
      this.log('warn', 'could not start making a recording from the streams', { meetingId: id, error: String(error.code || error) });
      return false; // the next launch tries again
    }
    this.indexRecording(id, next);
    this.log('info', 'making the recording link for an earlier meeting', { meetingId: id });
    this.rerenderReview(id);
    this.pollExport(id);
    return true;
  }

  /**
   * The capture program named a file for this session: the call waits for it from now on. Answers like mayClaimFile.
   * file, by the list: 'ready' (closed, and it can be sent), 'open' or 'lost'; 'named' by an event only. A call that already
   * failed is taken up only for a ready one: null while the list can still say so.
   */
  claimFile(sessionId, file = 'named') {
    const m = this.m;
    if (m?.captureSessionId === sessionId && !m.infoSaved) {
      if (m.info) delete m.info.capture_unsure; // Stop saves it
      return null;
    }
    const sure = this.sureOfFile(sessionId);
    if (sure !== false) return sure;
    const may = this.mayClaimFile(sessionId);
    if (!may) return may;
    const id = this.folderOfSession(sessionId);
    const infoFile = this.pages.file(id);
    const info = store.readInfo(infoFile);
    if (!info || info === store.READ_BUSY) return null;
    const failed = info.export?.status === 'failed';
    if (failed && file !== 'ready') return file === 'lost' ? false : null;
    // One write: an answer that still comes finds another state of the call, and is refused.
    const unknown = Object.hasOwn(info, 'media_pending') || unknownMedia(info.export);
    delete info.media_pending;
    info.capture_local = true;
    info.export = this.deliveringRecord(sessionId, (!failed && (Number(info.export.since) || Date.parse(info.ended_at))) || Date.now(), 'waiting');
    if (failed && info.status === 'complete') info.status = 'processing';
    if (unknown) info.export.media_unknown = true; // that request may have left something in the account
    try {
      store.writeJson(infoFile, info, undefined, FILE_CLAIM);
    } catch (error) {
      this.log('warn', 'could not take up a recording file', { meetingId: id, error: String(error.code || error) });
      return null;
    }
    this.log('info', failed ? 'a recording file was found for a call that failed without one' : 'a recording file was found for a call that waited without one', { meetingId: id });
    this.indexRecording(id, info);
    this.rerenderReview(id);
    this.pollExport(id);
    return true;
  }

  async deliveryToken(sessionId, recordingId, current) {
    const generation = this.balanceAccount;
    const valid = key => generation === this.balanceAccount && current() &&
      this.delivery.job(sessionId)?.recordingId === recordingId && this.ownsDelivery(sessionId, key);
    if (!valid()) return null;
    const vdb = await this.client();
    if (!vdb || !valid(vdb.apiKey)) return null;
    const token = await vdb.clientToken();
    // Check again in the caller's turn, immediately before handing it over.
    if (!token || !valid(vdb.apiKey)) return null;
    return () => valid(vdb.apiKey) ? token : null;
  }

  /**
   * A capture process only for sending files that wait (after a launch, or
   * when the kept one ended): it asks for no permission and records nothing.
   * Null while a recording runs or starts, while the window picker lists, or
   * while signed out: the delivery asks again later.
   */
  async openSender() {
    const taken = () => this.closed || this.quitting || this.m || this.pending || this.startPromise || this.stopPromise || this.screenLister?.capture.client;
    const generation = this.balanceAccount;
    const allowed = key => !taken() && generation === this.balanceAccount &&
      [...this.delivery.jobs.keys()].some(id => this.ownsDelivery(id, key) || this.mayClaimFile(id, key));
    if (!allowed() || !this.d.CaptureClient) return null;
    await this.quietCallWatch();
    if (!allowed()) return null;
    let token = null;
    let vdb;
    try {
      vdb = await this.client();
      if (!vdb || !allowed(vdb.apiKey)) return null;
      token = await vdb.clientToken();
    } catch (error) {
      // VideoDB cannot be reached, or the sign-in ran out: asked again later, for as long as it takes.
      this.log('info', 'no token to send the waiting recording yet', { error: String((error && error.message) || error) });
    }
    if (!token || !allowed(vdb.apiKey)) return null;
    const client = withCapturePin(new this.d.CaptureClient({ sessionToken: token, apiUrl: this.apiBase(), restartOnError: false, clientName: CLIENT_NAME }));
    createCaptureLog(this.d.log).attach(client);
    client.on('error', (e) => this.log('error', 'capture client error', { error: String((e && e.message) || e) }));
    // Heard from the first moment: the capture program asks for tokens as soon as it runs.
    this.delivery.watch(client);
    const begin = typeof client.ensureInitialized === 'function' ? () => client.ensureInitialized() : () => client.binaryManager.start({ sessionToken: token, apiUrl: this.apiBase(), clientName: CLIENT_NAME });
    try {
      await withTimeout(begin(), SENDER_START_MS, 'Starting the capture');
    } catch (error) {
      try {
        if (client.binaryManager && typeof client.binaryManager.kill === 'function') client.binaryManager.kill();
      } catch {
        // already gone
      }
      throw error;
    }
    return client;
  }

  signedIn() {
    this.pages.signedIn();
    this.delivery.signedIn();
    for (const [id, video] of this.pendingRenames) this.labelVideo(id, video, { renameOnly: true });
  }

  clearLabelRetry(meetingId) {
    const entry = this.labelRetries.get(meetingId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.labelRetries.delete(meetingId);
  }

  scheduleLabelRetry(meetingId, videoId, { renameOnly = false, origin } = {}) {
    if (this.closed || this.quitting || !meetingId || !videoId) return;
    const prev = this.labelRetries.get(meetingId);
    if (prev) clearTimeout(prev.timer);
    const attempt = prev && prev.videoId === videoId ? prev.attempt : 0;
    const delays = Array.isArray(this.t.labelRetryMs) ? this.t.labelRetryMs : [];
    if (attempt >= delays.length) {
      this.labelRetries.delete(meetingId);
      return;
    }
    const entry = { videoId, attempt: attempt + 1, timer: null };
    entry.timer = setTimeout(() => {
      if (this.labelRetries.get(meetingId) === entry) entry.timer = null;
      if (this.closed || this.quitting) return this.labelRetries.delete(meetingId);
      // By identity, whatever the clocks say: a retry runs only while this is still the call's video and no label names another one.
      // Otherwise it would index this video again and replace the call's label.
      const now = store.readJson(path.join(P.meetingDir(this.d.dataDir, meetingId), 'info.json'), null);
      const other = (id) => Boolean(id) && id !== videoId;
      if ((origin && !origin.current()) || !now || other(now.label?.video_id) || other(now.export?.video_id)) return this.labelRetries.delete(meetingId);
      this.labelVideo(meetingId, videoId, { renameOnly, origin });
    }, delays[attempt]);
    if (entry.timer.unref) entry.timer.unref();
    this.labelRetries.set(meetingId, entry);
  }

  /**
   * The video in the account carries the meeting's name, its start time and
   * capture session metadata, and its spoken words are indexed, so Claude,
   * ChatGPT and MCP apps reading the account can tell meetings apart and
   * search them. Transient rename errors are retried without re-indexing.
   * Returns the promise, for tests.
   */
  labelVideo(meetingId, videoId, { renameOnly = false, origin } = {}) {
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const infoFile = path.join(dir, 'info.json');
    const info = store.readJson(infoFile, null);
    if (this.deletes?.state(meetingId) || !info || !videoId || !info.collection_id) return Promise.resolve(null);
    let name = videoName(info);
    if (renameOnly && videoId !== (info.export?.video_id || info.label?.video_id)) return Promise.resolve(null);
    if (!info.video_title_pending && info.label && info.label.video_id === videoId && info.label.named && info.label.indexed !== false && info.label.name === name) {
      return Promise.resolve(info.label);
    }
    // Whether this video's spoken words are indexed already, as the label said when this began: only a real true counts, and
    // only a real false asks for indexing. Anything else is left as it is: it neither counts as indexed nor starts an index.
    const prior = info.label && info.label.video_id === videoId ? info.label.indexed : undefined;
    const alreadyIndexed = prior === true;
    const askIndex = !renameOnly && (prior === undefined || prior === false);
    const language = this.d.getSettings().language;
    const job = new MediaJob(this, meetingId, info, { origin });
    if (!renameOnly) this.unindexed?.delete(meetingId);
    // This run ended without an index. With no other try on its way, a summary has no missed lines to wait for.
    const noIndex = () => {
      if (!renameOnly && !this.labelRetries?.get(meetingId)?.timer) this.unindexed?.add(meetingId);
    };
    let vdb;
    const saveLabel = (read, label) => store.patiently(() => {
      const fresh = read();
      const next = { ...fresh, label };
      const synced = next.video_title_pending === videoId && label.named && label.name === videoName(next);
      if (synced) delete next.video_title_pending;
      if (store.writeJson(infoFile, next, undefined, { ...LABEL, base: fresh, capture: origin?.read }) === false) throw new MediaPaused();
      if (synced) this.pendingRenames.delete(meetingId);
    });
    const run = async () => {
      if (renameOnly && !info.media_owner) {
        await job.verifyOwner({ explicit: true });
        const verified = job.guard();
        if (verified.page_pending && !Pages.uncertainPage(verified) && !this.deletes?.state(meetingId)) {
          this.pages.update(meetingId, { resumed: true });
        }
      }
      job.guard();
      vdb = await this.client();
      if (!vdb) return null;
      const guard = () => {
        if (this.deletes?.state(meetingId)) throw new MediaPaused();
        return job.guard(vdb.apiKey);
      };
      const desiredName = () => {
        name = videoName(guard());
        return name;
      };
      const r = await vdb.labelVideo(info.collection_id, videoId, {
        name: desiredName(), desiredName, metadata: videoMetadata(info), index: askIndex, languageCode: language && language !== 'auto' ? language : null, guard,
      });
      const now = guard();
      // Naming may have finished during the initial update or indexing.
      // Save the index first so a later rename can never repeat it.
      const changed = r.named && name !== videoName(now);
      // A label another run wrote for another video while this one worked is newer: it stays, with its own index state.
      if (now.label && now.label.video_id !== videoId && (now.label.video_id !== info.label?.video_id || now.label.at !== info.label?.at)) {
        this.log('info', 'kept the newer label of another video', { meetingId });
        if (this.labelRetries.get(meetingId)?.videoId === videoId) this.clearLabelRetry(meetingId); // a retry of this video is superseded too
        return null;
      }
      // Indexed is true only from this run's own index or from the label, as it is now, still saying true for this video.
      // A real false stays false; a value that is neither is evidence of nothing and is kept as it was found, never turned into
      // a false that the next rename would answer with a new, paid index.
      const unknownValue = (v) => v !== undefined && typeof v !== 'boolean';
      const current = now.label?.video_id === videoId ? now.label.indexed : undefined;
      let indexedNow = false;
      // A rename never requested an index. Only the latest label knows its outcome.
      if (renameOnly) indexedNow = current;
      else if (r.indexed === true) indexedNow = true;
      else if (unknownValue(prior)) indexedNow = prior;
      else if (alreadyIndexed) indexedNow = current === true ? true : unknownValue(current) ? current : false;
      const label = { video_id: videoId, named: r.named, indexed: indexedNow, at: new Date().toISOString() };
      if (r.named) label.name = name;
      if (r.named && !changed) label.v = VIDEO_NAMES_V;
      await saveLabel(guard, label);
      if (r.named && label.indexed !== true) noIndex(); // named, so only its name can be tried again
      if (changed) {
        const sameLabel = () => {
          const fresh = guard();
          if (fresh.label?.video_id !== videoId || fresh.label.at !== label.at || videoName(fresh) !== name) throw new MediaPaused();
          return fresh;
        };
        const renamed = await vdb.labelVideo(info.collection_id, videoId, { name: desiredName(), metadata: videoMetadata(now), index: false, guard: sameLabel });
        const later = sameLabel();
        if (renamed.named) {
          await saveLabel(sameLabel, { ...later.label, named: true, name, v: VIDEO_NAMES_V });
          this.clearLabelRetry(meetingId);
        } else this.scheduleLabelRetry(meetingId, videoId, { renameOnly: true, origin });
      } else if (r.named) {
        this.clearLabelRetry(meetingId);
      } else {
        this.scheduleLabelRetry(meetingId, videoId, { renameOnly, origin });
        if (label.indexed !== true) noIndex();
      }
      this.log('info', 'the video is named and indexed in VideoDB', { meetingId, named: r.named, indexed: label.indexed });
      if (label.indexed === true) this.fillTranscriptHead(meetingId, { origin });
      return { ...r, indexed: label.indexed };
    };
    return run().catch((error) => {
      if (error instanceof MediaPaused) return null;
      try { job.guard(vdb?.apiKey); } catch { return null; }
      const credit = this.guardCredit(error);
      if (!credit && isRetryableRenameError(error)) this.scheduleLabelRetry(meetingId, videoId, { renameOnly, origin });
      noIndex();
      this.log('warn', 'could not name or index the video in VideoDB', { meetingId });
      return null;
    });
  }

  /**
   * After Stop: the lines VideoDB stored and the app never got. VideoDB can stop sending a side's lines while it goes on
   * writing them down, so each side's stored transcript is read once, whole, and what is missing is added to events.jsonl
   * (backfill: true), transcript.md and the page. It costs nothing, and holds up nothing but the summary (waitForStoredLines).
   *
   * Tried after storedTriesMs. When that fails there is one more round of tries (last): as soon as the recording's words
   * are ready to be read (fillTranscriptHead), or at the next launch. Then it is over: the missed lines are taken from the
   * recording, and a stored line is never added after that, or it could be there twice. A try without internet is no try:
   * it is made again until there is an answer, as long as the app runs. Nor is a file of the call that another program
   * holds: that step is made again until the file is free, and VideoDB is not asked again for it.
   */
  readStoredLines(id, { origin = pinWriting(this, id), last = false } = {}) {
    const running = this.storedReads?.get(id);
    if (running) return running;
    if (!origin?.current() || !this.storedReads || (!last && this.storedTried.has(id))) return Promise.resolve(null);
    const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
    const wanted = (info) => storedOpen(info) && info.capture_session_id && info.collection_id;
    const now = store.readInfo(file);
    if (now !== store.READ_BUSY && !wanted(now)) return Promise.resolve(null);
    const over = () => this.closed || this.quitting || !origin.current();
    let held = false; // said once
    const free = (step) => this.onceFree(origin, step, over, (error) => {
      if (!held) this.log('info', 'the stored lines wait for a file that another program holds', { meetingId: id, error: String(error.code) });
      held = true;
    });
    const run = (async () => {
      const first = now === store.READ_BUSY ? await free((fresh) => fresh) : now;
      if (!wanted(first)) return null;
      const waits = [...(last ? [0] : []), ...this.t.storedTriesMs.slice(last ? 1 : 0)];
      let offline = false; // said once, not at every look
      while (waits.length) {
        if (waits[0]) await this.quietly(waits[0]);
        if (over()) return null;
        try {
          const lines = await this.storedLinesOnce(id, first, origin, free);
          this.log('info', 'the lines VideoDB stored were read after the call', { meetingId: id, added: lines });
          return lines;
        } catch (error) {
          if (over() || error instanceof MediaPaused) return null;
          if (NOT_NOW.has(error.code)) throw error; // the call's own files: VideoDB isn't asked again for them in this launch
          const counts = answered(error);
          if (counts || !offline) this.log('info', 'the lines VideoDB stored could not be read', { meetingId: id, answered: counts, error: String(error) });
          offline = !counts;
          if (counts) waits.shift();
          else waits[0] = this.t.storedOfflineMs;
        }
      }
      this.storedTried.add(id);
      if (last) await free(() => this.writes.run('stored', { ...this.jobOf(id, first), status: 'failed' }, { waitMs: 0, cancelled: over }));
      return null;
    })()
      .catch((error) => {
        if (error instanceof MediaPaused) return null;
        this.log('warn', 'reading the stored lines ended early', { meetingId: id, error: String(error) });
        return null;
      })
      .finally(() => { if (this.storedReads.get(id) === run) this.storedReads.delete(id); });
    this.storedReads.set(id, run);
    return run;
  }

  /**
   * A step that only uses the call's files, given what info.json holds now. One of them may be held by another program
   * (a scan, a backup): then the step is made again, whole, after storedHeldMs. A single look each time, so that the app
   * never stands still for it. waiting: told of each failure.
   */
  async onceFree(origin, step, over, waiting) {
    for (let n = 0; ; n += 1) {
      try {
        const info = origin.read();
        if (info === store.READ_BUSY) throw Object.assign(new Error('Meeting busy'), { code: 'EBUSY' });
        return await step(info);
      } catch (error) {
        if (!store.TRANSIENT_IO.has(error.code) && error.code !== store.NOT_OURS) throw error;
        waiting(error);
        await this.quietly(this.t.storedHeldMs[Math.min(n, this.t.storedHeldMs.length - 1)]);
        if (over()) throw new MediaPaused();
      }
    }
  }

  /**
   * One try: every line stored for the call, and those not in events.jsonl added to it. How many were added. free: onceFree,
   * which makes a step again while a file is held. So a call whose log is held never keeps its summary waiting in the queue.
   */
  async storedLinesOnce(id, info, origin, free) {
    const vdb = await this.client();
    if (!vdb) throw new Error('signed out');
    const account = new MediaJob(this, id, info, { origin });
    const own = () => {
      account.guardAccount(vdb.apiKey, mediaOwner(info));
      if (this.deletes?.state(id) || !origin.current()) throw new MediaPaused();
    };
    own();
    const streams = await vdb.everyStream(info.capture_session_id, info.collection_id);
    let added = 0;
    let show = false;
    let failed = null;
    for (const side of SIDES) {
      const lines = [];
      let whole = true;
      try {
        for (const stream of streams[side]) lines.push(...await vdb.transcriptBetween(stream));
      } catch (error) {
        failed = error;
        whole = false;
        lines.push(...(error.lines || [])); // what came counts, and the side is read whole the next time
      }
      let tries = 0;
      const done = await free(() => {
        own();
        tries += 1;
        // The last side marks the call as read, once both were read whole.
        const read = side === SIDES.at(-1) && !failed ? { status: 'read', before: added } : {};
        return this.writes.run('stored', { ...this.jobOf(id, info), side, lines, whole, edgeMs: this.t.muteEdgeMs, ...read }, { waitMs: 0, cancelled: () => !origin.current() });
      });
      if (!done) throw new MediaPaused();
      added += done.added;
      show ||= done.added > 0 || tries > 1; // an earlier try can have added them
      if (done.leftOut) this.log('info', 'stored lines from a muted or paused time were left out', { meetingId: id, side, lines: done.leftOut });
      // VideoDB answers with no lines, not with an error, when its own store fails.
      if (done.none) failed = Object.assign(new Error(`VideoDB has none of the lines it sent for ${side}`), { answered: true });
    }
    if (show) this.renderReview(id, true, undefined, origin);
    if (failed) throw failed;
    return added;
  }

  /** Waits ms without keeping the app open; Quit is seen by the caller after it. */
  quietly(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  /** A summary or coach review waits for the stored lines, at most STORED_WAIT_MS. Never throws. */
  async waitForStoredLines(id) {
    const read = this.storedReads?.get(id);
    if (!read) return;
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, this.t?.storedWaitMs ?? STORED_WAIT_MS); });
    try {
      await Promise.race([read, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The live transcript begins some seconds after the recording does, so a call's first words are missing from it.
   * Once the recording is a video whose spoken words VideoDB has indexed (labelVideo), those words are read back,
   * the ones before the first live line are added to events.jsonl as filled in (filled: true, as backfill's lines
   * are) and transcript.md and the call page follow. So are the lines a side missed during the call while its live
   * transcript was away (live_gap), without a speaker where both sides were missing, when the recording is the file from
   * this computer, which has what the live streams lost. Nothing is asked of VideoDB to be made, so it costs nothing: only a video whose label says indexed === true is read, with getTranscript and no force, index or generate.
   * It runs once per call, one at a time per call, in the background; a summary already written is not written again.
   * A step that fails leaves the call as it was and is tried at the next launch; a half-written fill is finished
   * without adding its lines twice. this.headFills holds the run, so a summary or review that was cut short can wait for it.
   */
  fillTranscriptHead(meetingId, { origin } = {}) {
    if (this.deletes?.state(meetingId)) return Promise.resolve(null);
    const running = this.headFills.get(meetingId);
    if (running && running.origin?.current() !== false) return running;
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const infoFile = path.join(dir, 'info.json');
    const eventsFile = path.join(dir, 'events.jsonl');
    const info = store.readJson(infoFile, null);
    const videoId = info?.label?.video_id;
    const indexed = (now) => now?.label?.indexed === true && now.label.video_id === videoId;
    if (!info || info.transcript_head || !videoId || !indexed(info) || !info.collection_id || this.m?.id === meetingId) return Promise.resolve(null);
    const startedAt = Date.parse(info.started_at);
    if (!Number.isFinite(startedAt)) return Promise.resolve(null);
    // The words are private to this call: every write below belongs to its folder and session.
    origin ||= pinWriting(this, meetingId, info);
    if (!origin?.current()) return Promise.resolve(null);
    const own = (result) => { if (result === false) throw new MediaPaused(); return result; };
    const mark = (lines) => {
      const fresh = origin.read();
      if (!fresh) throw new MediaPaused();
      if (fresh !== store.READ_BUSY) own(store.writeJson(infoFile, { ...fresh, transcript_head: { at: new Date().toISOString(), lines } }, undefined, { writer: 'label', base: fresh, capture: origin.read }));
      return lines;
    };
    try {
      // The live transcript began at once, or never: nothing to fill, and nothing to ask. Unreadable events fail closed.
      // Nor from a recording that may begin later than the call.
      const events = store.readJsonLines(eventsFile, { strict: true });
      // Which lines were missed takes a while to tell in a long call: that comes first in the run below.
      if (!T.beginsWithCall(events, info) || (T.headGap(events, startedAt) === null && !T.noted(events))) return Promise.resolve(mark(0));
    } catch {
      this.log('warn', 'could not check the first seconds of the transcript', { meetingId });
      return Promise.resolve(null);
    }
    const job = new MediaJob(this, meetingId, info, { origin });
    let vdb;
    // The call as it stands now: the same recording, still indexed, and not being recorded again.
    const current = () => {
      const now = job.guard(vdb?.apiKey);
      if (this.deletes?.state(meetingId) || this.m?.id === meetingId || now.status === 'recording' || !indexed(now)) throw new MediaPaused();
      return now;
    };
    const run = (async () => {
      job.guard();
      // VideoDB's stored lines come first: what is taken from the recording is only what they don't have, and no line is
      // there twice. While they can still be read, nothing is taken.
      if (storedOpen(info)) {
        await this.readStoredLines(meetingId, { origin });
        // VideoDB answered every try with an error: one more round now, and then on without them, not at the next launch.
        if (storedOpen(current())) await this.readStoredLines(meetingId, { origin, last: true });
        if (storedOpen(current())) return null;
      }
      await breathe();
      const before = store.readJsonLines(eventsFile, { strict: true });
      if (T.headGap(before, startedAt) === null && !T.missedLines(before, info, startedAt)) return mark(0);
      vdb = await this.client();
      if (!vdb) return null;
      current();
      const words = await vdb.videoWords(info.collection_id, videoId, current);
      const now = current();
      // The call thread works out which lines are missing, adds the ones that aren't there yet, reads them back, and then marks the call done.
      const filled = await this.writes.run('fill', { ...this.jobOf(meetingId, now), words }, { cancelled: () => !origin.current() });
      own(Boolean(filled));
      if (filled.lines) this.renderReview(meetingId, true, undefined, origin);
      const { missed } = filled;
      this.log('info', 'the first seconds of the call are in the transcript', { meetingId, lines: filled.lines - (missed?.lines ?? 0) });
      if (missed) this.log('info', 'lines the live transcript missed were looked for in the recording', { meetingId, lines: missed.lines, unplaced: missed.unplaced, ...(missed.why.length ? { why: missed.why.join('; ') } : {}) });
      return filled.lines;
    })().catch((error) => {
      if (!(error instanceof MediaPaused)) this.log('warn', 'could not fill in the first seconds of the transcript', { meetingId });
      return null;
    }).finally(() => { if (this.headFills.get(meetingId) === run) this.headFills.delete(meetingId); });
    run.origin = origin;
    this.headFills.set(meetingId, run);
    return run;
  }

  // ------------------------------------------------------- the recording link

  /** The recording is ready (VideoDB's own export, or the mix): info.json, events.jsonl, summary.md and the review page say so. */
  recordingReady(meetingId, record, { job, sessionId } = {}) {
    const file = this.pages.file(meetingId);
    const commit = info => {
      // A busy read can yield to sign-out or a replacement capture.
      // Check the exact snapshot about to be committed on every attempt.
      if (sessionId && info?.capture_session_id !== sessionId) return null;
      if (sessionId && info.status === 'recording') return false;
      if (job) {
        job.guardAccount(undefined, job.info.media_owner);
        job.current(info);
      }
      return this.commitRecording(meetingId, record, info, sessionId ? { tries: 1 } : undefined, job?.origin);
    };
    if (!sessionId) return store.withInfo(file, commit, { cancelled: () => this.closed });
    // Delivery retries the whole local commit, including the read, while keeping its job.
    const info = store.readInfo(file);
    return info === store.READ_BUSY ? false : commit(info);
  }

  commitRecording(meetingId, record, info, renameOptions, origin) {
    if (!info || info.status === 'recording') return null;
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const infoFile = path.join(dir, 'info.json');
    // The export revision changes at commit. The capture identity must still
    // match at the rename and through each derived write.
    const save = () => store.writeJson(infoFile, info, undefined, { ...(origin ? { capture: origin.read } : renameOptions), ...OUTCOME }) !== false &&
      (!origin || origin.current());
    const was = info.export;
    if (playable(was)) {
      if (record.source === 'file' && was.video_id && was.video_id !== record.video_id) this.log('info', 'another recording file of this meeting arrived', { meetingId, video_id: record.video_id });
      return was;
    }
    // A server recording can win after local mixing has already exported audio.
    const mix = was?.resume || was;
    if (unknownMedia(mix)) record = { ...record, media_unknown: true };
    if (!record.tracks && mix?.tracks) record = { ...record, tracks: mix.tracks };
    if (!record.render && mix?.render?.job_url) record = { ...record, render: mix.render };
    if (record.source === 'file' && !record.length_sec) record = { ...record, length_sec: Number(info.duration_sec) || null };
    if (was?.stage === 'linking' && was.video_id && was.video_id !== record.video_id) return was;
    const { streamUrl, playerUrl } = playbackLinks({ streamUrl: record.stream_url, playerUrl: record.player_url });
    record = { ...record, stream_url: streamUrl, player_url: playerUrl };
    if (!playable(record)) {
      if (!record.video_id) return { status: 'pending' };
      info.status = 'processing';
      info.export = { ...record, status: 'pending', stage: 'linking' };
      if (!save()) return null;
      this.indexRecording(meetingId, info);
      this.pollExport(meetingId);
      return info.export;
    }
    info.export = record;
    // Commit the need to publish with the recording, even if the app quits before rendering.
    if (!info.page_removed && !Pages.readOnlyPage(info)) info.page_pending ||= {};
    info.status = 'complete';
    // Record.md's "Recording ready to play": once per meeting, the first time it can be played.
    const firstReady = Boolean(record.player_url || record.stream_url) && !info.ready_notified;
    if (firstReady) info.ready_notified = new Date().toISOString();
    // The link may be saved, and then nothing asks for the rest again.
    const oweFiles = () => {
      for (const what of ['event', 'link']) this.owe(meetingId, what, origin, info);
      return null;
    };
    if (!save()) return oweFiles();
    const announce = () => this.announceRecording(meetingId, record, info, firstReady, origin);
    if (!origin) return announce();
    // The saved link is final, so nothing asks again. Wait out a busy read
    // here, or this call would never get its event, link, page and notice.
    let announced = false;
    const done = store.withInfo(infoFile, now => {
      if (!now) return null;
      announced = true;
      return announce();
    }, { read: origin.read, cancelled: () => this.closed });
    if (!announced) oweFiles();
    return done;
  }

  /** Which call a step of the call thread is for: the one this record was read from. */
  jobOf(id, info) {
    return { id, ...Info.caller(info) };
  }

  // Once info.json holds the outcome nothing asks for these files again, so the call thread waits for each of
  // them. One held past outcomeWaitMs, or refused for another reason, costs only that file. It never holds up Quit.
  // True, or a promise of it, unless the call was replaced or Call.md closed.
  // step: 'event' or 'link', noted as owed until it is written: a wait can end with Quit, a crash or a drive that is taken out.
  followUp(step, meetingId, info, more) {
    const waitMs = this.t?.outcomeWaitMs ?? OUTCOME_WAIT_MS;
    const waits = this.outcomeWaits ||= new Set();
    const owe = (still) => this.owe(meetingId, step, null, info, still);
    const written = (done) => {
      // Another line of this call may still wait for the same file.
      if (!done) owe(true);
      else if (![...waits].some(other => other.meetingId === meetingId && other.step === step)) owe(false);
      return Boolean(done);
    };
    const failed = (error) => {
      owe(true);
      if (this.closed) return false;
      this.log('warn', 'a file of the recording could not be written', { meetingId, error: String(error.code || error.name) });
      return true;
    };
    try {
      const done = this.writes.run(step, { ...this.jobOf(meetingId, info), ...more }, { waitMs, past: step === 'link', cancelled: () => this.closed });
      if (!done?.then) return written(done);
      const wait = { meetingId, step, until: performance.now() + waitMs };
      waits.add(wait);
      owe(true);
      const over = (settle) => (result) => {
        waits.delete(wait);
        this.d?.updateHoldChanged?.();
        return settle(result);
      };
      return done.then(over(written), over(failed));
    } catch (error) {
      return failed(error);
    }
  }

  // ------------------------------------------------ what a call is still owed
  //
  // Its recording's event, the link in its summary, or its summary and page, when its files stayed held or its drive
  // was away. Kept with the app's data until it is done, at the latest at the next launch. A note is found only with
  // the call's own record (origin, or info where there is none), so another recording in the folder never gets it.

  owedKey(id, origin, info) {
    const call = origin?.capture() || identity(info);
    return call && hash('sha256', JSON.stringify(['owed', id, call]));
  }

  owed(id, info) {
    return store.readJson(path.join(this.d.dataDir, 'owed.json'), null)?.[this.owedKey(id, null, info)] || null;
  }

  /** what: 'event', 'link' or 'writing'. still: false once it is done. */
  owe(id, what, origin, info, still = true) {
    if (this.deletes?.state(id)) return;
    const file = path.join(this.d.dataDir, 'owed.json');
    this.owing ??= new Set(); // what this launch noted, and may still be waiting to write
    try {
      const key = this.owedKey(id, origin, info);
      if (!key) return;
      if (still) {
        // A call that is missing or held is owed its files. One that was replaced is not.
        const now = store.readInfo(path.join(P.meetingDir(this.d.dataDir, id), 'info.json'));
        if (now && now !== store.READ_BUSY && this.owedKey(id, null, now) !== key) return;
        this.owing.add(key + what);
      } else this.owing.delete(key + what);
      const all = store.readJson(file, null) || {};
      if (Boolean(all[key]?.[what]) === still) return;
      for (const [other, { at }] of Object.entries(all)) if (!(Date.now() - at < OWED_MAX_MS)) delete all[other];
      all[key] = { ...all[key], [what]: still || undefined, at: Date.now() };
      if (!all[key].event && !all[key].link && !all[key].writing) delete all[key];
      store.writeJson(file, all);
    } catch (error) {
      this.log('warn', 'could not note what a call is still owed', { error: String(error.code || error) });
    }
  }

  /** At launch: the event and the link of a recording, where they are still missing. What this launch waits for itself is left alone. */
  repairFiles(id, info) {
    const owed = this.owed(id, info), event = owed && this.outcomeEvent(info.export);
    if (!event) return;
    const due = what => owed[what] && !this.owing?.has(this.owedKey(id, null, info) + what);
    if (due('event')) this.followUp('event', id, info, { event, once: true });
    if (due('link') && info.export.player_url) this.followUp('link', id, info, { url: info.export.player_url, repair: true });
  }

  /** The line in events.jsonl for how a recording ended, or null while it hasn't. */
  outcomeEvent(record) {
    if (record?.status === 'failed') return { ts: Date.now(), t: 'export_failed', reason: record.reason };
    if (!playable(record)) return null;
    return {
      ts: Date.now(),
      t: 'exported',
      ...(record.video_id ? { video_id: record.video_id } : {}),
      ...(record.source ? { source: record.source } : {}),
      player_url: record.player_url,
      stream_url: record.stream_url,
    };
  }

  // Everything that follows from a recording link just saved in info.json.
  // origin: the caller waits for its files. Without one they wait on their own, and the page and the notice do not.
  announceRecording(meetingId, record, info, firstReady, origin) {
    this.indexRecording(meetingId, info);
    if (firstReady) {
      const ended = Date.parse(info.ended_at || '');
      this.track('callmd_recording_ready', {
        delivery: record.source === 'file' ? 'file' : record.source === 'mix' ? 'mix' : 'export',
        ...(Number.isFinite(ended) ? { minutes_to_ready: Math.max(0, (Date.now() - ended) / 60_000) } : {}),
        seconds: info.duration_sec,
      });
    }
    const event = this.outcomeEvent(record);
    const appended = this.followUp('event', meetingId, info, { event });
    const link = () => !record.player_url || this.followUp('link', meetingId, info, { url: record.player_url });
    if (!origin) {
      link();
      return this.showRecording(meetingId, record, info, firstReady);
    }
    if (appended !== true && record.player_url) this.owe(meetingId, 'link', origin, info); // it waits behind the event
    const linked = after(appended, ok => ok && link());
    return after(linked, ok => ok ? this.showRecording(meetingId, record, info, firstReady, origin) : null);
  }

  // The page, the notice and the video's name, once the files say the recording is ready.
  showRecording(meetingId, record, info, firstReady, origin) {
    // The title can change while a file was held. A busy read leaves the exact snapshot committed above.
    const now = origin?.read();
    if (now && now !== store.READ_BUSY) info = now;
    this.renderReview(meetingId, true, info, origin);
    if (origin && !origin.current()) return null;
    this.log('info', 'recording ready', { meetingId, ...(record.source ? { source: record.source } : {}) });
    // A waiting Quit has its own notice. Don't announce the player while its page is still stale.
    if (firstReady && !this.d.quitWaiting?.()) {
      // On the controls too, with Watch: the notification may be missed.
      this.d.ui.flash({ kind: 'hint', text: `${clean(info.title, 60) || 'Your recording'} is ready`, actions: [{ id: 'open-review', label: 'Watch' }], meeting: meetingId });
      this.d.notify({
        title: 'Call.md',
        body: `Recording ready to play: ${clean(info.title, 80) || 'your meeting'}`,
        onClick: () => this.review(meetingId, { open: true, onDemand: false }).catch((e) => this.log('warn', 'could not open the review page', { error: String(e) })),
      });
    }
    if (record.video_id) this.labelVideo(meetingId, record.video_id, { origin });
    return info.export;
  }

  /**
   * The recording will not come: VideoDB's export failed, the mix could not
   * be made, there was no audio, or it never finished in the time allowed.
   * info.json says so (export.status "failed"), so the review page stops
   * waiting for it. source "mix": Call.md tried the mix, so the next launch
   * does not try it again.
   */
  exportFailed(meetingId, reason, origin) {
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const infoFile = path.join(dir, 'info.json');
    const info = store.readJson(infoFile);
    if (!info) return null;
    if (playable(info.export)) return info.export;
    if (info.export?.video_id) return info.export;
    // The stale server check can also time out a call outside the regular
    // poll. Recheck the job against the very snapshot we would overwrite.
    if (reason === 'timeout' && (this.delivery.waitsFor(info.capture_session_id) || this.mixRendering(info))) return null;
    const already = info.export && info.export.status === 'failed';
    // A recording that was to come as a file from this computer is told apart: there was never a mix to try.
    const file = Boolean(info.capture_local || (info.export && info.export.stage === 'delivering'));
    const mixed = !file && (Boolean(info.export && (info.export.stage || info.export.source === 'mix')) || reason === 'mix_failed' || reason === 'no_audio');
    // A wait expiring does not cancel any accepted track or render.
    // Opening the call later must resume the same work.
    const prior = info.export;
    const resume = mixed && reason === 'timeout' && prior?.status === 'pending' ? prior : prior?.resume;
    info.export = { status: 'failed', reason, at: new Date().toISOString(), ...(resume ? { resume } : {}), ...(file ? { source: 'file' } : mixed ? { source: 'mix' } : {}) };
    if (unknownMedia(prior)) info.export.media_unknown = true;
    if (!resume && prior?.tracks) info.export.tracks = prior.tracks;
    if (!resume && prior?.result) info.export.result = prior.result;
    if (info.status === 'processing') info.status = 'complete';
    try {
      if (store.writeJson(infoFile, info, undefined, { ...OUTCOME, capture: origin?.read }) === false) return null;
    } catch (error) {
      if (reason === 'timeout' && store.TRANSIENT_IO.has(error.code)) return null;
      throw error;
    }
    if (origin && !origin.current()) {
      this.owe(meetingId, 'event', origin, info);
      return null;
    }
    this.indexRecording(meetingId, info);
    const appended = already || this.followUp('event', meetingId, info, { event: { ts: Date.now(), t: 'export_failed', reason } });
    return after(appended, ok => {
      if (!ok) return null;
      if (!already) this.track('callmd_recording_failed', { stage: 'export', error_code: reason });
      this.rerenderReview(meetingId, origin);
      if (this.openWhenReady.delete(meetingId)) this.openReviewPage(meetingId);
      this.log('warn', 'the recording could not be prepared', { meetingId, reason });
      return info.export;
    });
  }

  // Older exports can have just a stream. Persist a player that Calls can open before releasing Quit.
  repairPlayer(id, info) {
    this.pages.markLegacyPlayback(id, info);
    const { playerUrl } = playbackLinks({ streamUrl: info.export.stream_url });
    if (playerUrl) {
      info.export.player_url = playerUrl;
    } else {
      info.status = 'processing';
      info.export = { ...info.export, player_url: null, status: 'pending', stage: 'linking' };
    }
    store.writeJson(path.join(P.meetingDir(this.d.dataDir, id), 'info.json'), info, undefined, OUTCOME);
    this.indexRecording(id, info);
  }

  /**
   * On launch: finish meetings the recorder was recording when it closed,
   * and keep waiting for recordings that finished while it was closed. A
   * meeting from the last week that never got its recording link (still
   * pending, or given up on before Call.md mixed recordings itself) gets the
   * mixed recording, once: one whose mix already failed is left as it is.
   */
  resumeExportPolls({ resumeDeletions = false } = {}) {
    const marks = Marks.names(this.d.dataDir); // before the calls are looked at: a recording has its record first
    const ids = P.listMeetingIds(this.d.dataDir);
    this.sweepMarks(ids, marks);
    if (resumeDeletions) this.deletes.resume(ids);
    const recovered = [];
    for (const [index, id] of ids.entries()) {
      const resume = () => this.resumeCall(id, index);
      const check = resumeDeletions && this.deletes.checking.get(id);
      const result = check ? check.then(resume) : resume();
      if (result === true) recovered.push(id);
      else if (result) this.resumedLater(id, result);
    }
    if (recovered.length) this.announceRecovered(recovered);
    this.writes.tidy(ids, this.leftSaves.splice(0));
    return recovered;
  }

  /** The calls recovered by the call thread, said together: they come within moments of each other. */
  resumedLater(id, result) {
    result.then(saved => {
      if (saved !== true || this.closed) return;
      this.recoveredCalls.push(id);
      clearTimeout(this.recoveredTimer);
      this.recoveredTimer = setTimeout(() => this.announceRecovered(this.recoveredCalls.splice(0)), this.t.recoveredTogetherMs);
      this.recoveredTimer.unref?.();
    }).catch(error => this.log('warn', 'could not resume a meeting', { id, error: String(error) }));
  }

  /** Goes on with one call as its record says. True, or a promise of it, when a recording cut short was finished. */
  resumeCall(id, index) {
    if (this.closed || this.m?.id === id || this.deletes.state(id)) return;
    const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
    return store.withInfo(file, info => {
      if (!info) {
        if (this.pendingRecordings.get(id) === 'checking') this.indexRecording(id, {});
        return;
      }
      return this.resumeMeeting(id, index, info);
    }, {
      read: () => this.pages.readForResume(id),
      waiting: () => this.pendingRecordings.set(id, 'checking'),
      cancelled: () => this.closed,
    });
  }

  resumeMeeting(id, index, info) {
    if (this.deletes.state(id)) return;
    if (store.sweepTemps(P.meetingDir(this.d.dataDir, id), () => pinWriting(this, id, info)?.read)) this.leftSaves.push(id);
    this.indexRecording(id, info);
    // Registration must survive a signed-out launch, even when legacy page
    // recovery has to wait for evidence of capture ownership.
    const labelVideoId = info.export?.video_id || info.label?.video_id;
    const rename = labelVideoId && info.video_title_pending === labelVideoId;
    if (rename) this.pendingRenames.set(id, labelVideoId);
    if (!info.media_owner && info.status !== 'recording' &&
        (info.page_pending || Pages.needsRecordingUpdate(info, { legacy: true }) || info.export?.status === 'pending' || this.saveRecord(id, info))) {
      const job = new MediaJob(this, id, info);
      job.verifyOwner().then(() => this.resumeMeeting(id, index, job.guard())).catch(() => {});
      return;
    }
    const age = Date.now() - Date.parse(info.ended_at || info.started_at);
    const recent = Boolean(info.capture_session_id) && age < MIX_PAST_MS;
    const mix = age < EXPORT_STALE_MS || recent;
    let retryRepair = false;
    if (info.export?.status === 'ready' && this.pendingRecordings.get(id) === 'export') {
      try {
        this.repairPlayer(id, info);
      } catch (error) {
        this.log('warn', 'could not save pending recording links', { id, error: String(error) });
        retryRepair = true;
      }
    }
    if (info.page_pending || Pages.needsRecordingUpdate(info)) {
      if (Pages.uncertainPage(info)) this.pages.warnUncertain();
      else this.pages.update(id, { resumed: true });
    }
    if (rename) this.labelVideo(id, labelVideoId, { renameOnly: true });
    if (info.status !== 'recording') this.repairFiles(id, info);
    if (index >= 30 && !this.pendingRecordings.has(id)) return;
    if (info.status === 'recording') {
      const failed = (error) => { this.log('warn', 'could not finish an interrupted meeting', { id, error: String(error) }); };
      try {
        const result = this.recoverInterrupted(id, index, info);
        return result?.then ? result.catch(failed) : result;
      } catch (error) {
        return failed(error);
      }
    }
    const ask = () => {
      if (!recent || info.capture_local || this.mayClaimFile(info.capture_session_id) === false) return false;
      this.delivery.expect(info.capture_session_id, { unsure: true, asked: true });
      return true;
    };
    if (retryRepair || info.export?.status === 'pending') {
      // Only the capture journal can tell us if an old local file still exists.
      if (!retryRepair && info.capture_local && info.capture_session_id && !info.export.video_id) this.deliveryStep(id, info);
      // Its capture program may have had a file it could not list when the call began.
      else if (!retryRepair) ask();
      // The first poll owns every retry. A failed repair must never enable a new mix.
      this.pollExport(id, { mix });
    } else if (info.export?.status === 'failed' && !ask()) this.retryStreams(id, info); // its file first: see leftWaiting
    // A mixed recording that was being saved as a video when Call.md closed goes on from where it was.
    if (index >= 30) return; // preserve the previous limit for non-recording recovery
    const saving = recent && this.saveRecord(id) && pinWriting(this, id, info);
    if (saving) this.saveVideo(id, { origin: saving });
    if (recent && !rename && labelVideoId && (!info.label || info.label.video_id !== labelVideoId || !info.label.named || info.label.name !== videoName(info))) {
      this.labelVideo(id, labelVideoId);
    }
    if (storedOpen(info)) this.readStoredLines(id, { last: true });
    if (recent && info.label?.indexed === true && !info.transcript_head) this.fillTranscriptHead(id);
    const origin = pinWriting(this, id, info);
    if (origin?.current()) {
      const settled = after(this.settleInterruptedSummary(id, origin), () => this.settleInterruptedReview(id, origin));
      const resumed = after(settled, () => this.owed(id, info)?.writing && age < RESUME_WRITING_MAX_MS
        ? this.writeRecovered(id, info, origin, { owed: true }) : this.resumeInterruptedWriting(id, info, origin));
      if (resumed instanceof Promise) resumed.catch((error) => this.log('warn', 'could not go on with an interrupted call', { meetingId: id, error: String(error) }));
    }
  }

  /**
   * At launch: a summary or coach review that Quit, a crash or a shutdown cut short is written again, quietly in the
   * background, one call at a time. Once per interruption: it needs the call's "interrupted" mark, which the new
   * attempt replaces at once, so a summary that is running, ready, or failed for any other reason is left alone.
   * What is wanted is worked out again when the call's turn comes, and again before the coach starts: a try from the
   * call page, a setting turned off, a sign-out or a new recording in between all cancel what is no longer wanted.
   * A call whose first seconds are being filled in from the recording (fillTranscriptHead) waits for that, for a
   * bounded time, so the summary reads the whole transcript.
   */
  resumeInterruptedWriting(id, info, origin = pinWriting(this, id, info)) {
    if (!origin || this.closed || this.quitting || this.m?.id === id || this.resumedWriting.has(origin.key)) return;
    const ended = Date.parse(info.ended_at || info.started_at);
    if (!Number.isFinite(ended) || Date.now() - ended > RESUME_WRITING_MAX_MS) return;
    const dir = P.meetingDir(this.d.dataDir, id);
    const interrupted = (file) => {
      const state = store.readJson(file, null);
      return state?.status === 'failed' && state.reason === 'interrupted';
    };
    const wanted = () => {
      if (this.closed || this.quitting || !origin.current() || this.m?.id === id) return { summary: false, coach: false };
      const settings = this.d.getSettings();
      const signedIn = Boolean(this.d.auth?.status().signedIn);
      // Without a VideoDB sign-in only the person's own Claude Code or Codex can write; otherwise leave it for the Call page.
      const canWrite = summaryEngines.engineOf(settings) !== 'videodb' || signedIn;
      return {
        summary: settings.summary !== false && canWrite && !this.summaryJobs.has(id) && interrupted(path.join(dir, SUMMARY.SUMMARY_JSON)),
        coach: settings.review !== false && signedIn && !this.reviewJobs.has(id) && interrupted(path.join(dir, R.COACH_JSON)),
      };
    };
    const first = wanted();
    if (!first.summary && !first.coach) return;
    this.resumedWriting.add(origin.key);
    this.log('info', 'writing an interrupted call again', { meetingId: id, summary: first.summary, coach: first.coach });
    this.resumeQueue = this.resumeQueue.then(async () => {
      await this.waitForHeadFill(id);
      if (wanted().summary) await this.summarizeMeeting(id, origin, { repair: true });
      // The summary can take a while: ask again before the coach starts, and write "pending" only for a coach that will run.
      const call = wanted().coach ? await commitTo(origin, info => savedCall(dir, info), () => this.closed) : null;
      if (call && wanted().coach && R.coachable(call.metrics.speechSec)) {
        if (await this.markCoachPending(origin)) await this.coachReview(id, origin, { repair: true });
      }
    }).catch((error) => this.log('warn', 'could not write an interrupted call again', { meetingId: id, error: String(error) }));
  }

  /** Waits for a call's first seconds to be filled in from the recording (fillTranscriptHead), at most headFillWaitMs. Never throws. */
  async waitForHeadFill(id) {
    const fill = this.headFills?.get(id);
    if (!fill) return;
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, this.t?.headFillWaitMs ?? HEAD_FILL_WAIT_MS); });
    try {
      await Promise.race([Promise.resolve(fill).catch(() => {}), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether the lines a call's live transcript missed can still be filled in. */
  missesLines(id, info) {
    if (!info || info.transcript_head) return false;
    return T.missedLines(store.readJsonLines(path.join(P.meetingDir(this.d.dataDir, id), 'events.jsonl')), info, Date.parse(info.started_at));
  }

  /**
   * A summary or coach review of a call whose live transcript was away waits for the missed lines (fillTranscriptHead),
   * so it is written once and from the whole transcript: at most MISSED_WAIT_MS after Stop, then it is written with what
   * is there. Any other call goes on at once, and so does one whose recording gets no word index (unindexed): its lines
   * cannot come. It holds up nothing else, and ends with Quit: the summary is marked
   * pending meanwhile, so the next launch writes it, and waits for what is left of the time.
   */
  async waitForMissedLines(id, guard) {
    const dir = P.meetingDir(this.d.dataDir, id);
    const infoFile = path.join(dir, 'info.json');
    const wait = this.t?.missedWaitMs ?? MISSED_WAIT_MS;
    const giveUp = mono() + wait;
    let misses = null; // whether lines are missing: worked out once for a recording's source, since the call is over
    let source;
    while (!this.closed && !this.quitting && guard.current()) {
      const info = store.readInfo(infoFile);
      if (!info) return;
      if (info !== store.READ_BUSY) {
        const endedAt = Date.parse(info.ended_at);
        if (info.transcript_head || info.export?.status === 'failed' || this.unindexed?.has(id)) return;
        if (misses === null || source !== info.export?.source) misses = T.missedLines(store.readJsonLines(path.join(dir, 'events.jsonl')), info, Date.parse(info.started_at));
        source = info.export?.source;
        if (!misses) return;
        if (!(Date.now() - endedAt < wait)) return;
      }
      if (mono() >= giveUp) return;
      await sleep(Math.min(500, wait / 10));
    }
  }

  rerenderReview(id, origin) {
    const dir = P.meetingDir(this.d.dataDir, id);
    return store.withInfo(path.join(dir, 'info.json'), info => {
      if (!info) return origin ? null : this.callGone(id);
      if (info?.export?.status === 'ready' || info?.shared_page || info?.page_pending || fs.existsSync(P.userPath(path.join(dir, R.COACH_MD)))) return this.renderReview(id, true, info, origin);
      return null;
    }, { read: origin?.read, cancelled: () => this.closed });
  }

  /** A review the recorder was writing when it quit: say so on the page. True when it did. */
  settleInterruptedReview(id, origin = pinWriting(this, id)) {
    if (!origin?.current()) return false;
    const dir = P.meetingDir(this.d.dataDir, id);
    const file = path.join(dir, R.COACH_JSON);
    const coach = store.readJson(file, null);
    if (!coach || coach.status !== 'pending' || this.reviewJobs.has(id)) return false;
    const saved = this.writeState(origin, R.COACH_JSON, { status: 'failed', at: Date.now(), reason: 'interrupted', message: 'Call.md closed before the coach finished.' });
    return after(saved, (ok) => {
      if (!ok) return false;
      this.rerenderReview(id, origin);
      return true;
    });
  }

  /**
   * The recorder quit mid-meeting (crash, reboot, force quit). VideoDB still
   * has what it captured, so the files are finished from events.jsonl,
   * the review page is written (not opened), the coach review runs when
   * enough was said, and the recording link is fetched, however old.
   */
  recoverInterrupted(id, index, info) {
    const job = {
      ...this.jobOf(id, info), ...(this.ownsSession(id, info) ? {} : { called: undefined }),
      // A recording written to a file: the capture program kept what it had, and sends it once it runs again.
      exported: info.capture_local ? this.deliveringRecord(info.capture_session_id, Date.now(), 'waiting') : { status: 'pending' },
      page: !info.page_removed && !Pages.readOnlyPage(info),
    };
    const settled = (done) => {
      if (this.closed) return;
      if (done?.held) return this.lookAgain(id, index, done.again);
      if (!done) return this.indexRecording(id, {}); // gone, or another call has its name
      this.addRow(job);
      if (done.already) return this.resumeMeeting(id, index, done.info);
      this.callRecovered(id, done.info, done.speech);
      return true;
    };
    const result = this.writes.run('recover', job, { cancelled: () => this.closed });
    return result?.then ? result.then(settled) : settled(result);
  }

  /** Somebody may still record this call. Until nobody does it is left alone, and never counts as one of ours. */
  lookAgain(id, index, again = Infinity) {
    this.pendingRecordings.delete(id);
    clearTimeout(this.heldCalls.get(id));
    const timer = setTimeout(() => {
      this.heldCalls.delete(id);
      const result = this.resumeCall(id, index);
      if (result) this.resumedLater(id, Promise.resolve(result));
    }, Math.min(again, this.t.heldAgainMs));
    timer.unref?.();
    this.heldCalls.set(id, timer);
  }

  /** What follows once an interrupted call is saved, at launch or late after Stop. */
  callRecovered(id, info, speech) {
    this.indexRecording(id, info);
    this.pages.update(id, { resumed: true });
    if (info.capture_local && info.capture_session_id) {
      this.sessions.set(info.capture_session_id, id);
      this.delivery.expect(info.capture_session_id, { unsure: info.capture_unsure === true });
    }
    this.log('info', 'recovered an interrupted meeting', { id });
    this.readStoredLines(id, { last: true });
    this.writeRecovered(id, info, pinWriting(this, id, info), { speech });
    this.pollExport(id);
  }

  /**
   * The summary, the coach's review and the page of a call that Stop didn't get to. What can't be done now is owed.
   * Only what is missing or was cut short is asked for: the person may have opened the call since. Once per launch:
   * signing in looks at the calls again, and a request whose outcome could not be saved must not be paid for twice.
   * owed: it was noted earlier. speech: who spoke for how long, when the caller knows.
   */
  writeRecovered(id, info, origin, { owed = false, speech } = {}) {
    if (!origin?.current()) return this.owe(id, 'writing', origin, info);
    if (this.resumedWriting.has(origin.key)) return;
    let left = false; // something held can't be looked at now: it stays owed
    const wanted = (name, jobs) => {
      const state = store.readJson(path.join(origin.dir, name), null, store.READ_BUSY);
      left ||= state === store.READ_BUSY;
      return unfinished(state) && !(state && jobs.has(id));
    };
    if (wanted(SUMMARY.SUMMARY_JSON, this.summaryJobs)) {
      this.resumedWriting.add(origin.key);
      this.startSummary(id, { origin, repair: true });
    }
    let page = true;
    if (this.d.getSettings().review !== false) {
      try {
        speech ??= speechOf(T.segmentsFrom(store.readJsonLines(path.join(origin.dir, 'events.jsonl'), { strict: true }), Date.parse(info.started_at)));
      } catch {
        return this.owe(id, 'writing', origin, info); // nobody can tell yet what was said
      }
      const enough = R.coachable(speech) && this.d.auth.status().signedIn;
      const writeAi = enough && wanted(R.COACH_JSON, this.reviewJobs);
      const pending = writeAi && this.markCoachPending(origin);
      if (pending) this.resumedWriting.add(origin.key);
      page = this.renderReview(id, false, undefined, origin);
      after(pending, ok => ok && this.coachReview(id, origin, { repair: true }).catch((e) => this.log('warn', 'coach review failed', { error: String(e) })));
    }
    after(page, written => {
      if (left || !written) return this.owe(id, 'writing', origin, info);
      if (!owed) return;
      // Kept until the summary has an outcome: a held call can wait past Quit.
      const done = () => { if (!this.closed && !this.quitting) this.owe(id, 'writing', origin, info, false); };
      Promise.resolve(this.summaryJobs.get(id)).then(done, done);
    });
  }

  /** How the call's page links its assistants: the Claude app as Ask opens it (main.js), else the page finds it itself. */
  reviewOptions() {
    try {
      return typeof this.d.claudeApp === 'function' ? { claudeApp: Boolean(this.d.claudeApp()) } : {};
    } catch {
      return {};
    }
  }

  /** Once per launch: the user hears that a meeting cut short by a crash was saved. */
  announceRecovered(ids) {
    const first = store.readJson(path.join(P.meetingDir(this.d.dataDir, ids[0]), 'info.json'), {}) || {};
    const text = ids.length === 1 ? `Your recording from ${whenLabel(Date.parse(first.started_at))} is saved.` : `${ids.length} recordings are saved.`;
    const canOpen = ids.length === 1 && this.d.getSettings().review !== false;
    const body = `${text} Call.md closed while recording.${canOpen ? ' Click to see the call review.' : ''}`;
    this.d.notify({ title: 'Call.md', body, ...(canOpen ? { onClick: () => this.openReviewPage(ids[0]) } : {}) });
    const timer = setTimeout(() => this.d.ui.flash({ kind: 'hint', tag: 'Recording', text, ms: 10000 }), this.t.recoveredFlashMs);
    if (timer.unref) timer.unref();
  }

  guardCredit(error) {
    const blocked = credits.asInsufficientCredit(error, this.billingUrl());
    if (!blocked) return false;
    const { plan } = blocked;
    const step = plan && (plan.action || credits.paidFeature(error));
    if (plan && !this.planLimits.has(step)) { // once: a step that waits asks again and again
      this.planLimits.add(step);
      this.log('info', "VideoDB refused a step: the plan's limit", { action: step, limit: plan.limit });
    }
    this.blockAccount(blocked);
    return true;
  }

  // ------------------------------------------------------------ live agents

  async watch({ prompt, label }) {
    const m = this.m;
    if (!m || !m.live || m.stopping) return { ok: false, message: 'Live agents run during a recording. Start one first.' };
    const text = clean(prompt, 500);
    if (!text) return { ok: false, message: 'Describe what to watch for, for example "flag every competitor mention".' };
    if ((!m.streams.me && !m.streams.them) || SIDES.some((side) => m.streams[side] && !m.sockets[side])) return { ok: false, message: 'The live transcript is still starting. Try again in a few seconds.' };
    const name = clean(label, 60) || labelFrom(text);
    try {
      for (const kind of SIDES) {
        if (m.streams[kind] && !m.liveIndexes[kind]) {
          // A muted or paused side must not start transcribing because an agent was added.
          const autoStartTranscript = !(m.paused || m.muted[kind]);
          m.liveIndexes[kind] = await this.vdbCall(m, () => m.vdb.liveIndex(m.streams[kind], m.sockets[kind].connectionId, { autoStartTranscript }));
        }
      }
      const eventId = await this.vdbCall(m, () => m.vdb.createEvent(text, name));
      const alerts = [];
      for (const kind of SIDES) {
        const index = m.liveIndexes[kind];
        if (!index) continue;
        const alertId = await this.vdbCall(m, () => m.vdb.createAlert(m.liveIndexes[kind], eventId, m.sockets[kind].connectionId));
        alerts.push({ src: kind, alert_id: alertId, index_id: index.rtstreamIndexId || null });
      }
      const watcher = { id: `w${m.watchers.length + 1}`, label: name, prompt: text, event_id: eventId, alerts, created_at: new Date().toISOString() };
      m.watchers.push(watcher);
      m.info.watchers = m.watchers;
      this.saveInfo(m, 'watcher_added');
      this.append(m, { t: 'watcher', action: 'added', id: watcher.id, label: name, prompt: text });
      this.publish();
      return { ok: true, watcher };
    } catch (error) {
      const blocked = credits.asInsufficientCredit(error, this.billingUrl());
      if (blocked) return this.blockAccount(blocked);
      throw error;
    }
  }

  async unwatch({ id }) {
    const m = this.m;
    if (!m || !m.live) return { ok: false, message: 'No recording is running.' };
    const watcher = m.watchers.find((w) => w.id === id || w.label === id);
    if (!watcher) return { ok: false, message: `No live agent called ${id}.` };
    for (const a of watcher.alerts) {
      if (!m.liveIndexes[a.src] || !a.alert_id) continue;
      await this.vdbCall(m, () => m.liveIndexes[a.src].disableAlert(a.alert_id)).catch((e) => this.log('warn', 'disableAlert failed', { error: String(e) }));
    }
    m.watchers = m.watchers.filter((w) => w !== watcher);
    m.info.watchers = m.watchers;
    this.saveInfo(m, 'watcher_removed');
    this.append(m, { t: 'watcher', action: 'removed', id: watcher.id, label: watcher.label });
    this.publish();
    return { ok: true, removed: watcher.id };
  }

  // ------------------------------------------------- live transcription

  /** The first live transcript of a meeting, once VideoDB opens the audio streams. */
  async startTranscripts(m) {
    const isCancelled = () => this.m !== m || m.stopping || m.closed;
    // The two sides' live connections, opened while the capture started.
    if (m.sidesOpen) {
      const opened = await m.sidesOpen;
      if (isCancelled()) return;
      // One that did not open is tried again like one that dropped; its transcript starts when it is there (socketBack).
      opened.forEach((r, i) => {
        const side = SIDES[i];
        if (r.status !== 'rejected' || m.sockets[side] || m.reconnecting[side]) return; // seen to already, when this runs a second time
        this.log('warn', 'a live connection for the transcript did not open', { side, error: String(r.reason) });
        m.socketDown[side] = Date.now();
        this.reconnect(m, side);
      });
    }
    // An instant start (capture 0.3.6): the streams are not live yet. Wait for recording-live, as the SDK asks;
    // LIVE_UNAVAILABLE means they will not come, and the recording on this computer carries on without a transcript.
    if (m.instant && m.capture && m.capture.liveState !== 'live') {
      const ready = m.capture.liveUnavailable ? 'unavailable' : await this.waitForLive(m);
      if (ready === 'cancelled' || isCancelled()) return;
      if (ready === 'unavailable') return this.liveUnavailable(m);
      // 'live', or no word for streamWaitMs: look for the streams as before.
    }
    const found = await this.findStreams(m, { timeoutMs: this.t.streamWaitMs, everyMs: this.t.streamPollMs, isCancelled });
    if (found === null) {
      m.liveGaveUp = true;
      this.askStreamsAgain(m);
    } else if (found) this.beginTranscripts(m, found);
  }

  /** The call's audio streams at VideoDB: { me, them }, null when there are none so far, or false when nobody needs to look any more. */
  async findStreams(m, { timeoutMs, everyMs, isCancelled }) {
    try {
      const streams = await this.vdbRead(m, () =>
        m.vdb.audioStreams(m.captureSessionId, m.collectionId, { timeoutMs, settleMs: m.absent.me || m.absent.them ? 0 : this.t.streamSettleMs, everyMs, isCancelled })
      );
      return isCancelled() ? false : streams;
    } catch (error) {
      const noCredit = this.guardCredit(error);
      if (noCredit && !credits.asPlanLimit(error)) m.late.over = true; // said in its own words; a plan's limit is only in the log
      if (noCredit || isCancelled()) return false;
      this.log('warn', 'the audio streams did not open', { error: String(error) });
      return null;
    }
  }

  /**
   * No streams came: they are asked for again until they are there or the recording stops, with growing waits (streamAgainMs).
   * One series at a time. recording-live ends it: the capture says that they are there, and startTranscripts looks for them.
   */
  async askStreamsAgain(m) {
    if (m.askingStreams) return;
    m.askingStreams = true;
    const isCancelled = () => this.m !== m || m.stopping || m.closed || !m.liveGaveUp;
    const waits = this.t.streamAgainMs;
    try {
      for (let attempt = 0; ; attempt += 1) {
        await this.pauseFor(m, waits[Math.min(attempt, waits.length - 1)]);
        if (isCancelled()) return;
        // Long enough for the second side to follow the first.
        const found = await this.findStreams(m, { timeoutMs: this.t.streamSettleMs + 2 * this.t.lateStreamPollMs, everyMs: this.t.lateStreamPollMs, isCancelled });
        if (found === null) continue;
        if (found) this.beginTranscripts(m, found);
        return;
      }
    } catch (error) {
      this.log('error', 'transcript start failed', { error: String(error) });
    } finally {
      m.askingStreams = false;
    }
  }

  /** The streams are there: each side's transcript starts, and a side without one is said. */
  beginTranscripts(m, streams) {
    m.liveGaveUp = false;
    this.adoptStreams(m, streams);
    for (const side of SIDES) if (streams[side]) this.syncTranscript(m, side, { initial: true });
    const darwin = this.d.platform === 'darwin';
    // A side left out for its permission was said already (sidePromptPill): no stream comes for it.
    if (!streams.them && !m.absent.them) {
      this.warn(
        m,
        darwin
          ? 'Only you are transcribed. To hear them, allow Screen & System Audio Recording, then restart Call.md.'
          : 'Only you are transcribed. Is the call playing on this computer?'
      );
    }
    if (!streams.me && !m.absent.me) {
      this.warn(
        m,
        darwin
          ? 'Only they are transcribed. Allow the Microphone for Call.md, then restart it.'
          : 'Only they are transcribed. Check the microphone privacy settings.'
      );
    }
    if ((!streams.me && !m.absent.me) || (!streams.them && !m.absent.them)) this.awaitOtherStream(m);
    this.publish();
  }

  /** Resolves 'live' at recording-live, 'unavailable' at LIVE_UNAVAILABLE, 'cancelled' when the meeting ends, else 'timeout'. */
  waitForLive(m) {
    return new Promise((resolve) => {
      const since = Date.now();
      const timer = setInterval(() => {
        if (this.m !== m || m.stopping || m.closed) done('cancelled');
        else if (Date.now() - since >= this.t.streamWaitMs) done('timeout');
      }, this.t.livePollMs);
      const done = (r) => {
        clearInterval(timer);
        if (m.liveWait === done) m.liveWait = null;
        resolve(r);
      };
      m.liveWait = done;
    });
  }

  /** The capture says its live streams are ready (recording-live, capture 0.3.6). */
  onLiveReady(m, e) {
    if (this.m !== m || m.stopping || m.closed) return;
    this.log('info', 'live streams ready', { streams: Array.isArray(e && e.streams) ? e.streams.length : null });
    if (m.liveWait) return m.liveWait('live');
    // Live came back after LIVE_UNAVAILABLE: the transcript starts now.
    if (m.liveGaveUp && !(m.streams && (m.streams.me || m.streams.them))) {
      m.liveGaveUp = false;
      this.startTranscripts(m).catch((error) => this.log('error', 'transcript start failed', { error: String(error) }));
    }
  }

  /** No live streams for now (LIVE_UNAVAILABLE): the recording goes on and is sent as usual, and lateLive says it if it lasts. */
  liveUnavailable(m) {
    if (m.liveGaveUp) return;
    m.liveGaveUp = true;
    this.log('warn', 'the live streams are not available; recording on this computer only');
    this.askStreamsAgain(m);
  }

  adoptStreams(m, streams) {
    m.streams = { ...(streams.me ? { me: streams.me } : {}), ...(streams.them ? { them: streams.them } : {}) };
    m.info.rtstreams = { me: streams.me ? streams.me.id : null, them: streams.them ? streams.them.id : null };
    m.info.stored_lines = { status: 'pending' }; // read after the call, or at the next launch if this one is cut short
    this.saveInfo(m, 'streams');
  }

  /** A stream VideoDB opens late is still picked up, for up to five more minutes. */
  async awaitOtherStream(m) {
    const done = () => this.m !== m || m.stopping || m.closed || Boolean(m.streams.me && m.streams.them);
    let streams;
    try {
      streams = await this.vdbRead(m, () => m.vdb.audioStreams(m.captureSessionId, m.collectionId, {
        timeoutMs: this.t.lateStreamWaitMs,
        settleMs: Infinity,
        everyMs: this.t.lateStreamPollMs,
        isCancelled: done,
      }));
    } catch {
      return; // still one stream after five minutes: the warning already said so
    }
    if (this.m !== m || m.stopping || m.closed) return;
    const added = SIDES.filter((side) => streams[side] && !m.streams[side]);
    if (!added.length) return;
    this.adoptStreams(m, { ...m.streams, ...Object.fromEntries(added.map((side) => [side, streams[side]])) });
    for (const side of added) this.syncTranscript(m, side, { initial: true });
    this.warn(m, 'Both sides are transcribed now.', 'Live transcript', 6000);
    this.publish();
  }

  /**
   * Keeps one side's live transcription in step with what is captured: off
   * while that side is muted, the recording paused or its connection down,
   * on again after. VideoDB transcribes a stream only while audio reaches
   * it, so starting again waits a moment and retries. What is wanted is read
   * again after every call, and every start and stop goes through here, one
   * at a time per side. Never touches the recording itself.
   */
  syncTranscript(m, side, { initial = false } = {}) {
    const wanted = () =>
      this.m === m && m.live && !m.closed && !m.stopping && !m.paused && !m.muted[side] && Boolean(m.streams[side]) && Boolean(m.sockets[side]) && !m.socketDown[side];
    const run = async () => {
      let first = initial;
      for (let round = 0; round < 4; round += 1) {
        if (this.m !== m || m.closed || m.stopping || !m.streams[side]) return;
        const want = wanted();
        if (want === m.transcribing[side]) return;
        if (!want) {
          m.transcribing[side] = false;
          this.notHeard(m, side);
          if (m.socketDown[side]) return; // the transcript went with the connection
          try {
            await withTimeout(this.vdbCall(m, () => m.vdb.stopTranscript(m.streams[side])), this.t.captureCommandMs, 'The transcript stop');
          } catch (error) {
            this.log('info', 'transcript stop failed', { side, error: String(error) });
          }
          continue;
        }
        const on = await this.startTranscript(m, side, { initial: first, wanted });
        first = false;
        if (!on) {
          this.notStarted(m, side);
          return;
        }
      }
    };
    const next = (m.transcriptOps[side] || Promise.resolve()).then(run).catch((error) => this.log('warn', 'transcript sync failed', { side, error: String(error) }));
    m.transcriptOps[side] = next;
    return next;
  }

  /**
   * All tries to start a side's transcript failed. What it says since the unmute or the resume is lost and noted, and its
   * stored lines are asked for: they show whether VideoDB transcribes it after all, and its status starts it again
   * (transcriptHalted). Without credit nothing is tried again.
   */
  notStarted(m, side) {
    const s = m.stored[side];
    m.startSaid[side] = s.noCredit !== 'plan'; // a plan's limit is only in the log: lateLive speaks
    if (!m.away[side] && s.wantedAt !== null) this.liveAway(m, side, s.wantedAt);
    const away = m.away[side];
    if (!away) return;
    away.gaveUp = true; // said in its own words
    if (!s.noCredit && !s.fetching) this.fetchStored(m, side, away.from);
  }

  /**
   * Starts one side's live transcript, with retries. With a language chosen
   * in Settings, three tries in that language come first; only then the
   * default language, once, and the controls say so. False when it gave up.
   */
  async startTranscript(m, side, { initial, wanted }) {
    const settleMs = this.t.transcriptSettleMs;
    const language = this.d.getSettings().language;
    const code = m.languageFallback ? undefined : toLanguageCode(language);
    for (let attempt = 0, refusals = 0; attempt < TRANSCRIPT_RETRIES; attempt += 1) {
      if (!(initial && attempt === 0)) await sleep(settleMs * (attempt === 0 ? 1 : 2 * attempt));
      if (!wanted()) return true;
      const r = await this.tryTranscript(m, side, code);
      if (r === 'ok') return true;
      if (r === 'credits') return false;
      if (r === 'auth') {
        this.warn(m, 'Live transcript unavailable. Still recording.');
        return false;
      }
      // VideoDB refused an option (speaker labels or the model) for this language: try again at once without it.
      if (r === 'options' && refusals < 2) {
        refusals += 1;
        attempt -= 1;
      }
    }
    if (!wanted()) return true;
    if (code) {
      const r = await this.tryTranscript(m, side, undefined);
      if (r === 'credits') return false;
      if (r === 'ok') {
        m.languageFallback = true;
        const name = (LANGUAGES.find((l) => l.code === language) || {}).label || 'the chosen language';
        this.warn(m, `Couldn't start in ${name}; using Automatic.`);
        return true;
      }
    }
    if (m.stored[side].told) return false; // said once: it is tried again without a word (transcriptHalted)
    m.stored[side].told = true;
    const verb = initial ? 'did not start' : 'did not come back';
    this.notice(m, 'warn', `The live transcript for ${side === 'me' ? 'your microphone' : 'the other side'} ${verb}. The recording continues.`);
    this.d.ui.flash({
      kind: 'hint',
      tag: 'Live transcript',
      text: `No live transcript for ${side === 'me' ? 'you' : 'them'}. Still recording; mute and unmute to try again.`,
      ms: 10000,
    });
    return false;
  }

  /**
   * One start of a side's live transcript: 'ok', 'failed', 'credits', or 'options' when VideoDB refused
   * speaker labels or the model for this language (that option is then left out for the rest of the meeting).
   */
  async tryTranscript(m, side, languageCode) {
    const ws = m.sockets[side];
    const opts = transcriptOptions(side, languageCode, { names: this.d.getSettings().speaker_names !== false, drop: m.transcriptDrop });
    // Armed before the request: VideoDB's transcript_started can arrive before its answer does.
    m.startWait[side] = Date.now();
    try {
      await this.vdbCall(m, () => m.vdb.startTranscript(m.streams[side], { wsConnectionId: ws.connectionId, ...opts, timeoutMs: this.t.languageStartMs }));
    } catch (error) {
      m.startWait[side] = null;
      if (this.guardCredit(error)) {
        m.stored[side].noCredit = credits.asPlanLimit(error) ? 'plan' : true;
        return 'credits';
      }
      if (isAuthError(error)) return 'auth';
      const said = String((error && error.response && error.response.data && error.response.data.message) || (error && error.message) || '');
      const status = Number(error && error.response && error.response.status);
      const refused = status === 400 && opts.speakerLabels && /speaker_labels/.test(said) ? 'labels' : status === 400 && opts.model && /model_name/.test(said) ? 'model' : null;
      this.log('warn', 'live transcript start failed', { side, language: languageCode || 'auto', model: opts.model || 'standard', labels: opts.speakerLabels, error: String(error) });
      if (refused) {
        m.transcriptDrop = { ...m.transcriptDrop, [refused]: true };
        return 'options';
      }
      return 'failed';
    }
    m.transcribing[side] = true;
    m.transcriptLive = true;
    m.lastMessageAt[side] = Date.now();
    Object.assign(m.stored[side], { heardAt: Date.now(), noCredit: false, told: false });
    m.transcriptRun[side] += 1; // "already running" too: nothing says that the speakers' letters go on
    m.labelled[side] = opts.speakerLabels;
    this.log('info', 'live transcript on', { side, model: opts.model || 'standard', labels: opts.speakerLabels });
    this.publish();
    return 'ok';
  }

  /** A side's transcript that VideoDB said was running but never started: stop it and start it again. */
  restartTranscript(m, side) {
    m.startWait[side] = null;
    m.transcriptRestarts[side] += 1;
    // What was said since the unmute or the resume was not written down. A loss before that is noted already.
    if (m.stored[side].wantedAt !== null) this.liveAway(m, side, m.stored[side].wantedAt);
    this.log('warn', 'live transcript never started, starting it again', { side, restarts: m.transcriptRestarts[side] });
    const next = (m.transcriptOps[side] || Promise.resolve())
      .then(async () => {
        if (!m.transcribing[side] || !m.streams[side]) return;
        try {
          await withTimeout(this.vdbCall(m, () => m.vdb.stopTranscript(m.streams[side])), this.t.captureCommandMs, 'The transcript stop');
        } catch (error) {
          this.log('info', 'transcript stop failed', { side, error: String(error) });
        }
        m.transcribing[side] = false;
        this.notHeard(m, side);
      })
      .catch(() => {});
    m.transcriptOps[side] = next;
    return this.syncTranscript(m, side);
  }

  // ------------------------------------------------------- speaker names

  /** The other side's people for the controls: [{ key, name, label, shade, by, quote }]. */
  peopleView(m = this.m) {
    if (!m || !m.people) return [];
    // Each person's talk time so far, from the transcript's timings (the People panel's share).
    const sec = new Map();
    for (const s of m.segments || []) if (s.who) sec.set(s.who, (sec.get(s.who) || 0) + Math.max(0, (s.end || 0) - (s.start || 0)));
    return SP.view(m.people).map((p) => ({ ...p, sec: Math.round((sec.get(p.key) || 0) * 10) / 10 }));
  }

  /** Your own talk time so far, in seconds (the People panel's You row). */
  myTalkSec(m = this.m) {
    if (!m) return 0;
    return Math.round((m.segments || []).filter((s) => s.src === 'me').reduce((n, s) => n + Math.max(0, (s.end || 0) - (s.start || 0)), 0) * 10) / 10;
  }

  /**
   * A moment pinned from the live transcript (a click on a line): kept in events.jsonl as { t: 'pin', at_sec, src,
   * who, text }, the line's time in the recording and its words, for the call's page and Claude. The log says only
   * that a moment was pinned, never the words.
   */
  pin({ atMs, src, who, text } = {}) {
    const m = this.m;
    if (!m || !m.dir || !m.live || m.stopping) return { ok: false };
    const words = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!words || !Number.isFinite(atMs) || atMs < 0) return { ok: false };
    const atSec = Math.round(atMs / 100) / 10;
    this.append(m, { t: 'pin', at_sec: atSec, src: src === 'me' ? 'me' : 'them', ...(src !== 'me' && typeof who === 'string' && who ? { who: who.slice(0, 8) } : {}), text: words });
    this.log('info', 'moment pinned', { at_sec: atSec });
    return { ok: true, atSec };
  }

  /**
   * A pinned moment unpinned (a second click on its line in the popped-out transcript): { t: 'unpin', at_sec, src,
   * text } in events.jsonl, so whatever reads the pins drops the one before it with the same time and words.
   */
  unpin({ atMs, src, text } = {}) {
    const m = this.m;
    if (!m || !m.dir || !m.live || m.stopping) return { ok: false };
    const words = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!words || !Number.isFinite(atMs) || atMs < 0) return { ok: false };
    const atSec = Math.round(atMs / 100) / 10;
    this.append(m, { t: 'unpin', at_sec: atSec, src: src === 'me' ? 'me' : 'them', text: words });
    this.log('info', 'moment unpinned', { at_sec: atSec });
    return { ok: true, atSec };
  }

  /** You named (or cleared) a person on the other side; your name is kept over the AI's. */
  renameSpeaker(key, name) {
    const m = this.m;
    if (!m || !m.dir) return { ok: false };
    const p = SP.rename(m.people, String(key || ''), String(name || ''));
    if (!p) return { ok: false };
    this.append(m, { t: 'speaker', who: p.key, name: p.name, by: 'you' });
    m.transcriptDirty = true;
    this.log('info', 'speaker named', { who: p.key, by: 'you' }); // never the name: the log goes into Export Diagnostics
    this.publish();
    return { ok: true };
  }

  /**
   * Every 45 s or so, while someone on the other side has no name: VideoDB's pro text model reads the call.
   * No maxTokens (see writeText).
   */
  maybeNameSpeakers(m, now) {
    const people = m.people;
    const segments = [...m.segments].sort((a, b) => a.start - b.start);
    if (!SP.shouldAsk(people, { now, segments, on: this.d.getSettings().speaker_names !== false && !(m.ai && m.ai.off) })) return false;
    people.busy = true;
    people.lastAskAt = now;
    people.linesAtAsk = segments.length;
    people.asks += 1;
    const myNames = SP.myNamesFrom(this.d.auth.status().email);
    const prompt = SP.namingPrompt({ people, segments, title: m.title, attendees: m.attendees || [], myNames });
    const job = withTimeout(
      this.vdbCall(m, () => m.vdb.generateText(m.collectionId, prompt, { model: SP.NAME_MODEL, json: true, temperature: 0 })),
      SP.NAME_TIMEOUT_MS,
      'Speaker names'
    )
      .then((raw) => {
        if (this.m !== m || m.closed) return [];
        const done = SP.applyNames(people, SP.parseNames(raw, { people, segments, myNames }));
        for (const p of done) this.append(m, { t: 'speaker', who: p.key, name: p.name, by: 'ai', quote: p.quote });
        this.log('info', 'speaker names', { named: done.length, unnamed: SP.unnamed(people, segments).length });
        if (done.length) {
          m.transcriptDirty = true;
          this.publish();
        }
        return done;
      })
      .catch((error) => {
        // A refused model stays refused for this call. The smaller one gets names wrong, and "Speaker A" is better than a wrong name.
        if (credits.asInsufficientCredit(error) || credits.asModelRefusal(error)) people.asks = SP.NAME_MAX_ASKS;
        this.log('warn', 'speaker names failed', { error: String(error) });
        return [];
      })
      .finally(() => {
        people.busy = false;
      });
    people.job = job;
    return true;
  }

  // ------------------------------------------------------------ the coach

  /**
   * A tip's number in this call and its kind, for the live transcript (main.js coachTip), with the question it is
   * about for an unanswered one. atSec: when it showed, in seconds since the start, to tell when it is acted on.
   */
  coachTip(m, kind, atSec, question = null) {
    const tip = { id: m.tips.length + 1, kind, atSec, nice: false };
    m.tips.push(tip);
    this.track('callmd_coach_tip_shown', { kind });
    return { id: tip.id, kind, ...(question ? { question } : {}) };
  }

  /** A line just kept: a tip it acts on (they speak after "Check in with them") says "Nice" (coach.js tipResolved). */
  resolveTips(m, segment) {
    for (const tip of m.tips) {
      if (tip.nice || !tipResolved(tip, [segment])) continue;
      tip.nice = true;
      this.log('info', 'coach tip acted on', { kind: tip.kind });
      this.track('callmd_coach_tip_acted', { kind: tip.kind });
      if (this.d.ui.tipNice) this.d.ui.tipNice(tip.id);
    }
  }

  /**
   * One AI tip, when the rules had nothing to say: at most every two and a
   * half minutes, never within the nudge cooldown, and only if the reply is
   * still timely. Failures never touch the recording.
   */
  maybeAiTip(m, now) {
    const ai = m.ai;
    if (!ai || ai.off || ai.busy || !m.vdb || !m.collectionId) return false;
    if (!ai.lastAt) ai.lastAt = m.startedAt;
    if (now - ai.lastAt < AI_TIP_EVERY_MS) return false;
    if (now - m.coach.lastAt < m.coach.o.cooldownMs) return false;
    const nowSec = (now - m.startedAt) / 1000;
    const spoken = [...m.segments].sort((a, b) => a.start - b.start);
    // Words as coach.js counts them, so Chinese and Japanese, written without spaces, reach the minimum too.
    const recentWords = spoken.filter((s) => s.end >= nowSec - 300).reduce((n, s) => n + words(s.text), 0);
    if (recentWords < AI_TIP_MIN_WORDS) return false;
    const before = ai.lastAt;
    ai.busy = true;
    ai.lastAt = now;
    const prompt = AI.liveTipPrompt({
      segments: spoken.map((x) => (x.who ? { ...x, name: SP.displayName(m.people, x.who) } : x)),
      nowSec,
      metrics: computeMetrics(spoken, nowSec, { mutedSpans: m.mutedSpans }),
      userPrompt: AI.coachPromptFrom(this.d.getSettings()),
      shown: [...ai.tips, ...m.coach.shownMessages()],
    });
    const asked = Date.now();
    // A tip that arrives too late to show does not hold up the next look.
    const drop = () => {
      ai.lastAt = before;
      return null;
    };
    const job = withTimeout(
      this.vdbCall(m, () => m.vdb.generateText(m.collectionId, prompt, { model: AI.TIP_MODEL, json: true, maxTokens: AI.TIP_MAX_TOKENS, temperature: 0.3 })),
      AI_TIP_TIMEOUT_MS,
      'The coach'
    )
      .then((raw) => {
        const tip = AI.parseLiveTip(raw, [...ai.tips, ...m.coach.shownMessages()]);
        if (!tip) {
          this.log('info', 'coach: the AI had no tip this time');
          return null;
        }
        if (this.m !== m || m.paused || m.stopping || m.muted.me || m.muted.them) {
          this.log('info', 'coach tip dropped', { source: 'ai', why: 'the call changed while it was asked' });
          return drop();
        }
        if (this.d.getSettings().coaching === false) return null;
        const at = Date.now();
        if (at - asked > AI_TIP_TIMEOUT_MS || at - m.coach.lastAt < m.coach.o.cooldownMs) {
          this.log('info', 'coach tip dropped', { source: 'ai', why: at - asked > AI_TIP_TIMEOUT_MS ? 'too late' : 'another tip just showed' });
          return drop();
        }
        m.coach.lastAt = at;
        ai.tips.push(tip);
        this.append(m, { t: 'nudge', kind: 'ai', source: 'ai', message: tip });
        this.log('info', 'coach tip', { source: 'ai' });
        this.d.ui.flash({ kind: 'nudge', tag: 'Coach', text: tip, ms: 12000, tip: this.coachTip(m, 'ai', (at - m.startedAt) / 1000) });
        return tip;
      })
      .catch((error) => {
        const blocked = credits.asInsufficientCredit(error);
        if (blocked) {
          ai.off = true;
          if (!blocked.plan && !ai.creditsTold && this.m === m && !m.stopping) {
            ai.creditsTold = true;
            this.notice(m, 'warn', 'AI coach tips are off: the VideoDB credits ran out.');
            this.d.ui.flash({ kind: 'hint', tag: 'Coach', text: 'Coach tips are off: out of credits.', ms: 9000 });
          }
        } else {
          ai.lastAt = Date.now() + AI_TIP_BACKOFF_MS - AI_TIP_EVERY_MS;
        }
        this.log('warn', 'coach tip failed', { error: String(error) });
        return null;
      })
      .finally(() => {
        ai.busy = false;
      });
    ai.job = job;
    return true;
  }

  pageChanged(id, result, committed) {
    const waiting = this.d.quitWaiting?.() && this.pendingRecordings.get(id) === 'page';
    this.checkRecordingPage(id, result, committed);
    this.d.pageChanged?.();
    if (result.status === 'conflict') {
      this.openWhenReady.delete(id);
      if (!waiting && !result.repeated) {
        this.d.ui.flash({ kind: 'hint', slot: 'call-page', meeting: id, text: result.message, ms: 10000 });
      }
      return;
    }
    if (this.openWhenReady.has(id)) {
      if (result.status === 'uncertain') {
        this.openWhenReady.delete(id);
        this.d.ui.flash({ kind: 'hint', slot: 'call-page', meeting: id, pageOffer: this.pages.copyOffer(id), text: result.message, actions: [{ id: 'copy-page', label: 'Copy link', quiet: true }], ms: 7000 });
        return;
      }
      if (result.ok || result.status === 'removed') {
        this.openWhenReady.delete(id);
        this.d.ui.flash({ slot: 'call-page', clear: true });
      }
      this.openReviewPage(id);
    }
    if (result.ok && !result.updated) {
      const notice = path.join(this.d.dataDir, 'private-page-notice.json');
      if (!fs.existsSync(P.userPath(notice))) {
        this.d.ui.flash({ kind: 'notice', text: "Your call page is private. Open Share in VideoDB to give others access.", ms: 10000 });
        store.writeJson(notice, { shown: true });
      }
    }
  }

  openReviewPage(id) {
    const background = Boolean(this.m);
    if (callsOpenIn(this.d.getSettings()) === 'app') {
      this.openWhenReady.delete(id);
      return this.d.openNativeCall?.(id, { background });
    }
    const state = this.pages.state(id);
    if (state.status === 'conflict') return; // The queue reports it once.
    if (state.url) {
      this.openWhenReady.delete(id);
      return this.d.openReview?.(state.url, { background });
    }
    const removed = state.status === 'removed';
    if (removed || state.status === 'uncertain' || state.status === 'recording_failed') this.openWhenReady.delete(id);
    else this.openWhenReady.add(id);
    this.d.ui.flash({ kind: 'hint', slot: 'call-page', meeting: id, pageOffer: this.pages.copyOffer(id), text: state.message,
      actions: removed || state.status === 'uncertain' ? [{ id: 'copy-page', label: 'Copy link', quiet: true }] : [], ms: 7000 });
  }

  /** Automatic opening and coaching follow Settings. Publishing starts at Stop. */
  afterMeeting(m, { open = false, quit = false } = {}) {
    const origin = pinWriting(this, m.id, m.info);
    const owe = () => {
      if (!origin?.current()) this.owe(m.id, 'writing', origin, m.info);
      return null;
    };
    if (!origin?.current()) return owe();
    if (!quit) this.readStoredLines(m.id, { origin });
    this.startSummary(m.id, { quit, origin });
    if (this.d.getSettings().review === false) return null;
    const enough = R.coachable(speechOf(m.segments));
    // On Quit the coach could not finish before the app closes; Review last call asks it later.
    const canWrite = !quit && this.d.auth.status().signedIn;
    if (enough && canWrite && !this.markCoachPending(origin)) return owe();
    const files = this.renderReview(m.id, false, undefined, origin);
    if (!files) return owe();
    after(files, written => written || owe());
    if (open) this.openReviewPage(m.id);
    // Too little speech so far: the lines that are still missing may bring it.
    if (canWrite) this.coachReview(m.id, origin, { ifEnough: !enough }).catch((e) => this.log('warn', 'coach review failed', { error: String(e) }));
    return { ready: enough };
  }

  /** Every write of state.json goes through here. Without a thread it is written at once. */
  get stateFile() {
    return this.stateWrites ??= new StateFile({ dataDir: this.d.dataDir, file: this.paths.state, log: (...args) => this.log(...args) });
  }

  /** Every write into a call that has ended goes through here. Without a thread the steps run at once. */
  get writes() {
    return this.callWrites ??= new CallWrites({ dataDir: this.d.dataDir, log: (...args) => this.log(...args), inline: true });
  }

  /** The call is finished, or no recording came of a start: the disk module may be used again (addon-gate.js). */
  recordingOver() {
    if (!this.m && !this.pending && !this.startPromise) this.writes.recordingFinished();
  }

  /** Which call a step is for, as this pin has it. Null while its record hasn't been read yet. */
  originJob(origin) {
    const capture = origin.capture();
    if (!capture) return null;
    const { meeting: called, session, start } = JSON.parse(capture);
    return { id: path.basename(origin.dir), called, source: origin.source(), ...Gate.whoIs({ capture_session_id: session, started_at: start }) };
  }

  // A mark that a later step or launch writes again. True once saved, false
  // when the call was replaced, null when its disk stayed busy. A promise of
  // it while the call thread is at work: its writes to one call keep their order.
  writeState(origin, name, value) {
    const busy = (error) => {
      if (!store.TRANSIENT_IO.has(error.code) && !['ESTUCK', 'ECLOSED'].includes(error.code)) throw error;
      this.log('warn', 'the call was busy', { name, error: String(error.code) });
      return null;
    };
    if (!origin.current()) return false;
    const job = this.originJob(origin);
    if (!job) return busy({ code: 'EBUSY' });
    try {
      const done = this.writes.run('state', { ...job, name, value }, { cancelled: () => !origin.current() });
      return done?.then ? done.then(Boolean, busy) : Boolean(done);
    } catch (error) {
      return busy(error);
    }
  }

  /** A step for a summary or coach review in progress. It waits as long as that work may go on. Null when the call was replaced or the work was called off. */
  async guardedStep(guard, step, more) {
    if (!await guard.waitForCapture()) return null;
    return await this.writes.run(step, { ...this.originJob(guard), ...more }, { waitMs: Infinity, cancelled: () => this.closed || !guard.current() }) || null;
  }

  // coachReview writes the same mark itself, so a busy disk must not stop it.
  markCoachPending(origin) {
    const marked = after(this.writeState(origin, R.COACH_JSON, { status: 'pending', at: Date.now() }), (saved) => saved !== false);
    if (marked instanceof Promise) marked.catch(() => {}); // for a caller that doesn't wait: coachReview meets the same error and logs it
    return marked;
  }

  // A local delete aborts the controller. Another process can replace the
  // folder without going through Delete, so also keep the initiating identity.
  writingGuard(id, origin) {
    this.writing ??= new Map();
    const previous = this.writing.get(id);
    if (previous && sameWriting(previous, origin)) return previous;
    if (previous) {
      previous.end(previous.dir === origin.dir ? 'another call is in its folder' : 'the calls folder was changed');
      previous.abort();
      this.summaryJobs.delete(id);
      this.reviewJobs.delete(id);
    }
    const controller = new AbortController();
    const read = () => controller.signal.aborted ? null : origin.read();
    const writable = () => !controller.signal.aborted && origin.current();
    const commit = write => commitTo({ file: origin.file, read }, write, () => controller.signal.aborted || this.closed);
    const waitForCapture = () => commit(() => true);
    const guard = { ...origin, read, current: writable, waitForCapture, commit, abort: () => controller.abort() };
    this.writing.set(id, guard);
    return guard;
  }

  /** Work without a pin found no record. One with a pin says so itself (writing-origin.js). */
  callGone(id) {
    if (!this.deletes?.state(id)) this.log('warn', 'work on a call ended early', { reason: 'its record is missing or cannot be read' });
    return null;
  }

  // The page is built from the meeting itself. Its update must survive a failed local coach write, and never waits for it.
  // Answers { md, title }, null when it could not be written, or a promise of that. It never rejects.
  // soonMs: a person waits for the answer, no longer than this for a held file.
  renderReview(meetingId, publish = true, info, origin, soonMs) {
    origin ||= pinWriting(this, meetingId, info);
    if (this.deletes?.state(meetingId)) return null;
    if (!origin?.current()) return null;
    const failed = (error) => {
      this.log('warn', 'review write failed', { meetingId, error: String(error.code || error.name) });
      return null;
    };
    let files = null;
    try {
      const job = this.originJob(origin);
      if (!job) throw Object.assign(new Error('Meeting busy'), { code: 'EBUSY' });
      files = this.writes.run('review', { ...job, info, options: this.reviewOptions() }, { ...(soonMs ? { waitMs: soonMs, past: true } : {}), cancelled: () => this.closed || !origin.current() });
      if (files?.then) files = files.then((done) => done || null, failed);
    } catch (error) {
      failed(error);
    }
    if (!origin.current() || files === false) return null;
    if (publish) {
      try {
        this.pages.update(meetingId);
      } catch (error) {
        this.log('warn', 'could not queue page update', { meetingId, error: String(error) });
      }
    }
    return files || null;
  }

  /** A summary is independent of coaching and whether the call page opens. */
  startSummary(meetingId, { quit = false, retryOnly = false, repair = false, origin = pinWriting(this, meetingId) } = {}) {
    if (!origin?.current()) return;
    if (this.d.getSettings().summary === false) return;
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    // Opening a call (the app window, Review last call) only finishes a summary that was started for it and failed or
    // was interrupted: browsing older calls, recorded before summaries existed, never spends credit by itself.
    if (retryOnly && !['failed', 'pending'].includes((store.readJson(path.join(dir, SUMMARY.SUMMARY_JSON), null) || {}).status)) return;
    if (quit) {
      if (SUMMARY.hasSummaryPlaceholder(store.readText(path.join(dir, 'summary.md')))) {
        this.writeState(origin, SUMMARY.SUMMARY_JSON, { status: 'pending', at: Date.now() });
      }
      return;
    }
    this.summarizeMeeting(meetingId, origin, { retryOnly, repair }).catch(error => this.log('warn', 'summary failed', { meetingId, error: String(error) }));
  }

  /** A generation interrupted by quitting must never stay “Writing summary…” forever. */
  settleInterruptedSummary(meetingId, origin = pinWriting(this, meetingId)) {
    if (!origin?.current()) return false;
    const file = path.join(P.meetingDir(this.d.dataDir, meetingId), SUMMARY.SUMMARY_JSON);
    const summary = store.readJson(file, null);
    if (summary?.status !== 'pending' || this.summaryJobs.has(meetingId)) return false;
    const saved = this.writeState(origin, SUMMARY.SUMMARY_JSON, { status: 'failed', at: Date.now(), reason: 'interrupted', message: 'Call.md closed before the summary finished.' });
    return after(saved, (ok) => ok === true);
  }

  // A retry can start while idle, and writing can outlast delivery. Publish both transitions.
  trackWritingJob(jobs, meetingId, work, guard) {
    const wasIdle = !this.closed && !this.quitting && !this.busyWith().length;
    const job = work.finally(() => {
      if (jobs.get(meetingId) !== job || this.writing.get(meetingId) !== guard) return;
      jobs.delete(meetingId);
      if (!this.reviewJobs.has(meetingId) && !this.summaryJobs.has(meetingId)) this.writing.delete(meetingId);
      if (!this.closed && !this.quitting && !this.busyWith().length) this.publish();
    });
    jobs.set(meetingId, job);
    if (wasIdle) this.publish();
    return job;
  }

  /**
   * One generation per call, with timestamps and quotes resolved from its saved transcript.
   * repair: asked for by a launch, not by the person. It writes only over what is missing or was cut short.
   */
  summarizeMeeting(meetingId, origin = pinWriting(this, meetingId), { retryOnly = false, repair = false } = {}) {
    if (!origin?.current()) return Promise.resolve(null);
    const guard = this.writingGuard(meetingId, origin);
    if (this.summaryJobs.has(meetingId)) return this.summaryJobs.get(meetingId);
    const { current: writable, commit, dir } = guard;
    const file = path.join(dir, SUMMARY.SUMMARY_JSON);
    const markdownFile = path.join(dir, 'summary.md');
    const work = Promise.resolve().then(async () => {
      const settings = this.d.getSettings();
      if (settings.summary === false || this.closed || this.quitting) return null;
      if (!await guard.waitForCapture()) return null;
      const previous = await commit(() => store.readJson(file, null, store.READ_BUSY));
      if (previous?.status === 'ready') return previous;
      // The record was held when this was asked for: another call may be in the folder by its first read.
      if (retryOnly && !['failed', 'pending'].includes(previous?.status)) return null;
      const info = await commit(current => current);
      if (!info || ['recording', 'starting'].includes(info.status)) return null;
      // A finished summary can arrive while this one waits or is written: it is kept, whatever became of this one.
      const keep = repair ? 'repair' : 'ready';
      // For analytics only (callmd_summary_finished in lib/analytics.js).
      const asked = { engine: undefined, fellBack: false, smallerModel: false, refused: false };
      const saveState = async (state) => {
        const next = { ...state, at: Date.now() };
        const done = await this.guardedStep(guard, 'state', { name: SUMMARY.SUMMARY_JSON, value: next, keep });
        if (!done || done.kept) return done?.kept || null;
        if (['ready', 'skipped', 'failed'].includes(state.status)) {
          this.track('callmd_summary_finished', {
            status: state.status, error_code: asked.refused ? 'requires_pro' : state.reason,
            custom_prompt: Boolean(SUMMARY.summaryPromptFrom(this.d.getSettings())), engine: asked.engine, fell_back: asked.fellBack, smaller_model: asked.smallerModel,
          });
        }
        if (!this.closed) this.rerenderReview(meetingId, guard);
        return next;
      };
      if (!SUMMARY.hasSummaryPlaceholder(store.readText(markdownFile))) return saveState({ status: 'skipped', reason: 'existing', message: 'Your saved summary is kept.' });
      if (this.storedReads?.has(meetingId) || this.missesLines(meetingId, info)) {
        const waiting = await saveState({ status: 'pending' });
        if (waiting?.status !== 'pending') return waiting;
        await this.waitForStoredLines(meetingId);
        await this.waitForMissedLines(meetingId, guard);
        if (this.closed || this.quitting || !await guard.waitForCapture()) return null;
      }
      let model;
      try {
        // Still held: say the summary is on its way, so that one cut short by Quit is written at the next launch.
        const reading = commit(current => savedCall(dir, current));
        [model] = await Promise.all([reading, reading instanceof Promise && saveState({ status: 'pending' })]);
      } catch (error) {
        this.log('warn', 'summary failed', { meetingId, reason: 'transcript', error: error?.code });
        return saveState({ status: 'failed', reason: 'error', message: 'The summary could not be written.' });
      }
      if (!model) return null;
      const sources = SUMMARY.summarySources(model.lines);
      if (!sources.length) return saveState({ status: 'skipped', reason: 'no_speech', message: 'No speech was transcribed to summarize.' });
      const pending = await saveState({ status: 'pending' });
      if (pending?.status !== 'pending') return pending;
      if (!await guard.waitForCapture()) return null;
      const stopped = () => {
        if (this.closed || this.quitting) return { status: 'failed', reason: 'interrupted', message: 'Call.md closed before the summary finished.' };
        if (this.d.getSettings().summary === false) return { status: 'skipped', reason: 'disabled', message: 'Summaries are off in Settings.' };
        return null;
      };
      let fallback = {};
      try {
        // The calendar meeting's title only, as untrusted data; never its invitees.
        const promptText = SUMMARY.summaryPrompt(sources, SUMMARY.summaryPromptFrom(settings), { title: SUMMARY.summaryTitleFrom(info), language: settings.summary_language });
        let summary = null;
        let written = null;
        let engine = 'videodb';
        const chosen = summaryEngines.engineOf(settings);
        if (chosen === 'claude' || chosen === 'codex') {
          // The person's own Claude Code or Codex writes it; whenever it can't, VideoDB does, as before.
          const canSend = () => writable() && !stopped() && summaryEngines.engineOf(this.d.getSettings()) === chosen;
          let reason = 'failed';
          asked.engine = chosen;
          try {
            const log = (level, msg, fields) => this.log(level, msg, { meetingId, ...fields });
            const write = chosen === 'claude' ? this.d.claudeText || claudeText : this.d.codexText;
            const r = write && canSend() ? await write(promptText, log, canSend) : { ok: false, reason: 'not found' };
            if (r?.ok === true) {
              summary = SUMMARY.parseSummary(r.text, sources);
              reason = 'unreadable';
            } else if (['not found', 'signed out', 'limit', 'offline', 'timeout'].includes(r?.reason)) {
              reason = r.reason;
            }
          } catch {
            // A launcher or parser failure must not expose the prompt or prevent VideoDB from trying.
          }
          if (!await guard.waitForCapture()) return null;
          const stop = stopped();
          if (stop) return saveState(stop);
          if (summary) engine = chosen;
          else {
            fallback = { fell_back_from: chosen, fallback_reason: reason };
            asked.fellBack = true;
          }
        }
        if (!summary) {
          const vdb = info.collection_id ? await this.client() : null;
          if (!await guard.waitForCapture()) return null;
          const stop = stopped();
          if (stop) return saveState(stop);
          if (!vdb) return saveState({ status: 'failed', ...fallback, reason: 'signin', message: this.credentialMessage('Sign in to VideoDB to write the summary.') });
          asked.engine = 'videodb';
          const write = () => this.writeText(vdb, info.collection_id, promptText, {
            guard: () => { if (!writable()) throw new MediaPaused(); },
            model: SUMMARY.SUMMARY_MODEL, json: true, temperature: 0.2,
          }, async () => await guard.waitForCapture() && !stopped(), 'The summary');
          const account = this.balanceAccount;
          try {
            written = await write();
          } catch (error) {
            // VideoDB's model wrote nothing: once more after a moment, the summary still pending meanwhile. Never a third time.
            const { cause, again } = credits.textFailure(error);
            if (!again) throw error;
            const wait = this.t?.summaryRetryMs ?? TIMING.summaryRetryMs;
            const until = mono() + wait;
            while (mono() < until && writable() && !stopped()) await sleep(Math.min(250, wait / 10));
            if (!await guard.waitForCapture()) return null;
            const ended = stopped();
            if (ended) return saveState(ended);
            // Signed in as someone else meanwhile: this call's text is not sent to that account.
            if (account !== this.balanceAccount) throw error;
            this.log('info', 'summary tried again', { meetingId, cause });
            written = await write();
          }
          if (!await guard.waitForCapture()) return null;
          const after = stopped();
          if (after) return saveState(after);
          summary = SUMMARY.parseSummary(written?.raw, sources);
        }
        if (!summary) throw Object.assign(new Error('The summary reply had no supported transcript references.'), { unusable: true });
        const placed = await this.guardedStep(guard, 'summary', { summary, keep });
        if (!placed) return null;
        if (placed.saved) return placed.saved;
        if (placed.kept) return await saveState({ status: 'skipped', reason: 'existing', message: 'Your saved summary is kept.' });
        // Once Markdown is committed only its JSON state needs retrying.
        const model = engine === 'claude' ? 'claude-code' : engine === 'codex' ? 'codex' : written.model;
        // On the Free plan when it was written: the smaller model, and what a top-up takes when VideoDB said.
        const free = written?.refused?.free ? { plan: 'free', ...(written.refused.minTopup ? { min_topup: written.refused.minTopup } : {}) } : {};
        asked.smallerModel = Boolean(written?.refused?.free);
        return await saveState({ status: 'ready', engine, ...fallback, model, ...free, prompt_custom: Boolean(SUMMARY.summaryPromptFrom(settings)), markdown_hash: placed.hash, summary });
      } catch (error) {
        const blocked = credits.asInsufficientCredit(error, this.billingUrl());
        const credit = blocked && !blocked.plan;
        asked.refused = Boolean(credits.asModelRefusal(error)); // the smaller model's: writeText deals with the larger one's
        this.log('warn', 'summary failed', { meetingId, reason: credit ? 'credits' : 'error', cause: error?.unusable ? 'unusable reply' : credits.textFailure(error).cause });
        return saveState({ status: 'failed', ...fallback, reason: credit ? 'credits' : 'error', message: credit ? 'Not enough VideoDB credits to write the summary.' : 'The summary could not be written.' });
      }
    });
    return this.trackWritingJob(this.summaryJobs, meetingId, work, guard);
  }

  /**
   * The AI coach's review of a whole meeting, saved in coach.json. One at a time per meeting. repair: as in summarizeMeeting.
   * ifEnough: only when the call has enough speech once its missing lines are there; otherwise nothing is written.
   */
  coachReview(meetingId, origin = pinWriting(this, meetingId), { repair = false, ifEnough = false } = {}) {
    if (!origin?.current()) return Promise.resolve(null);
    const guard = this.writingGuard(meetingId, origin);
    if (this.reviewJobs.has(meetingId)) return this.reviewJobs.get(meetingId);
    const { current: writable, commit, dir } = guard;
    // The wait for the summary, and for the coach, takes minutes: a review finished meanwhile is kept.
    const saveState = async (state) => {
      const done = await this.guardedStep(guard, 'state', { name: R.COACH_JSON, value: state, keep: repair ? 'repair' : 'ready' });
      return done ? done.kept || state : null;
    };
    const work = (async () => {
      // The summary arrives first; a failed summary still allows the coach to run.
      const summaryJob = this.summaryJobs.get(meetingId);
      if (summaryJob) await summaryJob.catch(() => {});
      await this.waitForStoredLines(meetingId);
      await this.waitForMissedLines(meetingId, guard);
      if (!await guard.waitForCapture()) return null;
      if (this.closed || this.quitting) {
        if (!ifEnough) await saveState({ status: 'failed', at: Date.now(), reason: 'interrupted', message: 'Call.md closed before the coach finished.' });
        return null;
      }
      const info = await commit(current => current);
      if (!info) return null;
      // A file that is held is waited for: it is never taken for a call with too little speech.
      const call = ifEnough ? await commit(current => savedCall(dir, current)) : null;
      if (ifEnough && !(call && R.coachable(call.metrics.speechSec))) return null;
      const vdb = info && info.collection_id ? await this.client() : null;
      if (!await guard.waitForCapture()) return null;
      if (!vdb) {
        await saveState({ status: 'failed', at: Date.now(), reason: 'signin', message: this.credentialMessage('Sign in to VideoDB for the AI coach.') });
        return await guard.waitForCapture() ? this.renderReview(meetingId, true, undefined, guard) : null;
      }
      const pending = await saveState({ status: 'pending', at: Date.now() });
      if (pending?.status !== 'pending' || !await guard.waitForCapture()) return null;
      const settings = this.d.getSettings();
      try {
        const model = await commit(current => savedCall(dir, current));
        if (!model) return null;
        const prompt = AI.reviewPrompt(model, AI.coachPromptFrom(settings));
        if (!await guard.waitForCapture()) return null;
        const written = await this.writeText(vdb, info.collection_id, prompt, {
          guard: () => { if (!writable()) throw new MediaPaused(); },
          model: AI.REVIEW_MODEL, json: true, temperature: 0.4,
        }, async () => await guard.waitForCapture() && !this.closed && !this.quitting, 'The coach');
        if (!await guard.waitForCapture()) return null;
        if (!written) {
          await saveState({ status: 'failed', at: Date.now(), reason: 'interrupted', message: 'Call.md closed before the coach finished.' });
          return null;
        }
        const review = AI.parseCoachReview(written.raw);
        if (!review) throw new Error('The coach replied in a shape Call.md could not read.');
        const saved = await saveState({ status: 'ready', at: Date.now(), model: written.model, prompt_custom: Boolean(settings.coach_prompt && settings.coach_prompt.trim()), review });
        if (saved?.review !== review) return null;
        if (review.partial) this.log('warn', 'the coach review was cut off at the length limit; what arrived whole is kept', { meetingId });
        this.log('info', 'coach review written', { meetingId, partial: Boolean(review.partial) });
      } catch (error) {
        if (!await guard.waitForCapture()) return null;
        const blocked = credits.asInsufficientCredit(error, this.billingUrl());
        const credit = blocked && !blocked.plan ? blocked : null;
        await saveState({
          status: 'failed',
          at: Date.now(),
          reason: credit ? 'credits' : 'error',
          message: credit ? 'Not enough VideoDB credits.' : clean(error && error.message, 300),
          console_url: credit ? credit.console_url : null,
        });
        this.log('warn', 'coach review failed', { meetingId, error: String(error) });
      }
      return await guard.waitForCapture() ? this.renderReview(meetingId, true, undefined, guard) : null;
    })();
    return this.trackWritingJob(this.reviewJobs, meetingId, work, guard);
  }

  // A recording may finish saving while a title or clip is in flight.
  // Pin the capture and account without freezing unrelated progress.
  async recordingGuard(id, info) {
    if (this.deletes?.state(id)) throw new MediaPaused();
    const job = new MediaJob(this, id, info);
    await job.verifyOwner();
    const owner = mediaOwner(job.info);
    return (key) => {
      if (this.deletes?.state(id)) throw new MediaPaused();
      job.guardAccount(key, owner);
      const now = store.readJson(job.file);
      if (!now || mediaOwner(now) !== owner || now.meeting_id !== info.meeting_id ||
          now.started_at !== info.started_at || now.capture_session_id !== info.capture_session_id ||
          now.collection_id !== info.collection_id) throw new MediaPaused();
      return now;
    };
  }

  renameCall(id, value) {
    if (this.deletes.checking.has(id)) return { ok: false };
    const title = typeof value === 'string' && value.trim();
    const call = require('./app-data').callInfo(this.d.dataDir, id);
    if (!title || /[\r\n]/.test(title) || !call || call.info.meeting_id !== id) return { ok: false };
    const { info } = call;
    const m = this.m?.id === id ? this.m : null;
    if (!m && !info.ended_at && info.status !== 'recording') return { ok: false };
    const titleRevision = randomUUID();
    if (m && !m.ending) {
      // The recording's own record, saved as its other details are.
      const was = { title: m.info.title, title_source: m.info.title_source, title_revision: m.info.title_revision };
      Object.assign(m.info, { title, title_source: 'given', title_revision: titleRevision });
      const done = (error) => {
        if (error) {
          if (m.info.title_revision === titleRevision) for (const [key, old] of Object.entries(was)) if (old === undefined) delete m.info[key]; else m.info[key] = old;
          return m.ending ? this.renameSaved(m.id, m.info, title, titleRevision) : this.notRenamed(error); // Stop came first
        }
        if (m.info.title_revision !== titleRevision) return { ok: true }; // named again meanwhile
        m.title = title;
        m.titleSource = 'given';
        m.renamed = true;
        const current = store.readJson(this.paths.current);
        if (current?.meeting_id === m.id) store.writeJson(this.paths.current, { ...current, title });
        this.publish();
        return { ok: true };
      };
      const saved = this.saveInfo(m, 'renamed');
      return saved instanceof Promise ? saved.then(done) : done(saved);
    }
    return this.renameSaved(id, info, title, titleRevision);
  }

  /** Once Stop finishes the call, or later: the call thread, after what waits for this call already. */
  renameSaved(id, info, title, titleRevision) {
    const deleting = Boolean(this.deletes.state(id));
    const renamed = (done) => {
      if (!done) return { ok: false };
      id = this.sessions.get(info.capture_session_id) || id; // it may have moved while this waited (moveCall)
      if (this.lastMeeting?.id === id) this.lastMeeting = { ...this.lastMeeting, title };
      if (!this.deletes.state(id)) {
        if (done.page) this.pages.update(id);
        if (done.video) {
          this.pendingRenames.set(id, done.video);
          this.labelVideo(id, done.video, { renameOnly: true });
        }
      }
      this.publish();
      return { ok: true };
    };
    try {
      const done = this.writes.run('rename', { ...this.jobOf(id, info), called: undefined, title, titleRevision, pageEdit: randomUUID(), deleting });
      return done?.then ? done.then(renamed).catch((error) => this.notRenamed(error)) : renamed(done);
    } catch (error) {
      return this.notRenamed(error);
    }
  }

  notRenamed(error) {
    this.log('warn', 'could not rename the call', { error: error.code || error.name });
    return { ok: false };
  }

  /**
   * A call without a real name ("Meeting at 11:02", or the call card's "Zoom call") is named from its transcript
   * when it ends, in a few words. A name from the calendar or
   * one given to the recording stays. The call's page, transcript.md, Recent Calls and the video in VideoDB follow.
   * Returns the new name, or null.
   */
  async nameMeeting(meetingId) {
    try {
      return await this.nameFromTranscript(meetingId);
    } catch (error) {
      // The service may echo transcript text in an error.
      if (error instanceof MediaPaused) this.log('info', 'kept the original title because the recording or account changed');
      else this.log('warn', 'naming the meeting failed');
      return null;
    }
  }

  async nameFromTranscript(meetingId) {
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const infoFile = path.join(dir, 'info.json');
    const info = store.readJson(infoFile, null);
    if (!info || !['time', 'card'].includes(info.title_source) || !info.collection_id) return null;
    const events = store.readJsonLines(path.join(dir, 'events.jsonl'));
    const startedAt = Date.parse(info.started_at);
    const segments = T.linesFrom(events, startedAt);
    const words = segments.reduce((n, x) => n + String(x.text || '').split(/\s+/).filter(Boolean).length, 0);
    if (segments.length < 4 || words < 40) return null; // too little said to name it
    const current = await this.recordingGuard(meetingId, info);
    current();
    const vdb = await this.client();
    current(vdb?.apiKey);
    if (!vdb) return null;
    const guard = () => {
      const fresh = current(vdb.apiKey);
      if (fresh.title !== info.title || fresh.title_source !== info.title_source) throw new MediaPaused();
      return fresh;
    };
    guard();
    const prompt = AI.titlePrompt({ segments, app: info.title_source === 'card' ? info.title : null });
    // Timing out does not cancel the SDK's collection lookup.
    let active = true;
    const dispatch = () => {
      if (!active) throw new MediaPaused();
      guard();
    };
    let raw, now;
    try {
      raw = await withTimeout(vdb.generateText(info.collection_id, prompt, { model: AI.TITLE_MODEL, json: true, temperature: 0.2, guard: dispatch }), 60_000, 'Naming the call');
    } finally {
      active = false;
      now = guard();
    }
    const name = AI.parseTitle(raw);
    if (!name) return null;
    // The call thread writes the transcript with the new title first, and the record last.
    const titled = await this.writes.run('autoTitle', { ...this.jobOf(meetingId, now), title: name, was: now.title, wasSource: now.title_source, titleRevision: randomUUID() },
      { cancelled: () => this.closed || Boolean(this.deletes?.state(meetingId)) });
    if (!titled) throw new MediaPaused();
    const next = titled.info;
    this.log('info', 'meeting named from its transcript', { meetingId }); // never the name: the log goes into Export Diagnostics
    if (this.lastMeeting && this.lastMeeting.id === meetingId) this.lastMeeting = { ...this.lastMeeting, title: name };
    this.renderReview(meetingId);
    // A video VideoDB already named takes the new name too (the spoken words are indexed already).
    if (next.label && next.label.video_id) {
      const sameVideo = () => {
        const fresh = current(vdb.apiKey);
        if (fresh.label?.video_id !== next.label.video_id || fresh.title !== next.title) throw new MediaPaused();
        return fresh;
      };
      try {
        const name = videoName(next);
        sameVideo();
        let r;
        try {
          r = await vdb.labelVideo(next.collection_id, next.label.video_id, { name, metadata: videoMetadata(next), index: false, guard: sameVideo });
        } finally {
          sameVideo();
        }
        if (r?.named) {
          await store.patiently(() => {
            const later = sameVideo();
            store.writeJson(infoFile, { ...later, label: { ...later.label, named: true, name, v: VIDEO_NAMES_V } }, undefined, { ...LABEL, base: later });
          });
          this.clearLabelRetry(meetingId);
        } else {
          this.scheduleLabelRetry(meetingId, next.label.video_id);
        }
      } catch (error) {
        if (error instanceof MediaPaused) {
          this.log('info', 'skipped the video name because the recording or account changed');
          return name;
        }
        if (!this.guardCredit(error) && isRetryableRenameError(error)) this.scheduleLabelRetry(meetingId, next.label.video_id);
        this.log('warn', 'renaming the video failed');
      }
    }
    this.publish();
    return name;
  }

  /** The recordings collection describes itself to assistants (lib/videodb.js describeCollection); true when changed. */
  async describeCollection() {
    const vdb = await this.client();
    const id = vdb ? await this.readClient(vdb, (client) => client.collectionId(this.d.getSettings().collection_id || null, { create: false })) : null;
    if (!id) return false;
    try {
      const changed = await vdb.describeCollection(id);
      if (changed) this.log('info', 'the recordings collection describes itself to assistants');
      return changed;
    } catch (error) {
      this.log('warn', 'could not describe the recordings collection', { error: String((error && error.message) || error).slice(0, 200) });
      return false;
    }
  }

  /**
   * Once, in the background: videos named by an earlier version get a name with their date (videoName). A video
   * whose name in VideoDB isn't one Call.md gave it was renamed by the person and keeps that name. One at a time,
   * never while recording; a failure is tried again at the next launch. The log counts, never a title.
   */
  async renameOldVideos({ pauseMs = 500 } = {}) {
    if (this.renaming) return this.renaming;
    this.renaming = (async () => {
      const counts = { renamed: 0, kept: 0, gone: 0, failed: 0 };
      for (const id of P.listMeetingIds(this.d.dataDir)) {
        if (this.m) break; // a recording started: the rest waits for the next launch
        const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
        const info = store.readJson(file, null);
        const label = info && info.label;
        if (info?.video_title_pending || this.deletes?.state(id) || !label || !label.video_id || !label.named || !info.collection_id || label.v >= VIDEO_NAMES_V) continue;
        const job = new MediaJob(this, id, info);
        let client;
        const guard = () => {
          const now = job.guard(client?.apiKey);
          if (this.deletes?.state(id) || this.m || now.label?.video_id !== label.video_id || now.label.v >= VIDEO_NAMES_V) throw new MediaPaused();
          return now;
        };
        try {
          await job.verifyOwner();
          guard();
          client = await this.client();
          if (!client) break;
          const name = videoName(info);
          const current = await this.readClient(client, fresh => {
            client = fresh;
            guard();
            return client.videoName(info.collection_id, label.video_id, guard);
          }, guard);
          const ours = current !== null && earlierVideoNames(info).has(current);
          guard();
          if (ours && current !== name) {
            await client.labelVideo(info.collection_id, label.video_id, { name, index: false, guard });
            counts.renamed++;
          } else counts.kept++;
          await store.patiently(() => {
            const now = guard();
            store.writeJson(file, { ...now, label: { ...now.label, v: VIDEO_NAMES_V, ...(ours ? { name } : { kept_name: true }) } }, undefined, { ...LABEL, base: now });
          });
        } catch (error) {
          if (error instanceof MediaPaused) continue;
          if (isGoneError(error)) {
            let now;
            try { now = guard(); } catch { continue; }
            counts.gone++;
            store.writeJson(file, { ...now, label: { ...now.label, v: VIDEO_NAMES_V, gone: true } }, undefined, { ...LABEL, base: now });
          } else {
            counts.failed++; // a network failure or a 5xx: the next launch tries again
            this.guardCredit(error);
          }
        }
        if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      }
      if (counts.renamed || counts.kept || counts.gone || counts.failed) this.log('info', 'video names with their dates', counts);
      return counts;
    })().finally(() => {
      this.renaming = null;
    });
    return this.renaming;
  }

  /** The newest meeting that is not being recorded right now. */
  latestFinishedMeetingId() {
    return P.listMeetingIds(this.d.dataDir).find((id) => !(this.m && this.m.id === id)) || null;
  }

  /**
   * "Review last call" asks about a recording that is not ready yet: it may
   * have come in after the poll gave up. A wait that ran out is taken up
   * again (the mixed recording included); a recording that failed for
   * another reason (a mix that could not be made, no audio) only gets a look
   * at VideoDB's own export.
   */
  async recheckExport(id, origin) {
    if (origin && !origin.current()) return;
    const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
    const info = store.readJson(file, null);
    if (!info || !info.capture_session_id || (info.export && info.export.status === 'ready')) return;
    // undefined: the look took too long and goes on by itself; null: not signed in, or out of credits.
    const r = await withTimeout(this.checkExport(id, { origin }), REVIEW_EXPORT_CHECK_MS, 'The recording check').catch(() => undefined);
    if (r === null || this.deletes.state(id) || (origin && !origin.current())) return;
    const now = store.readJson(file, null);
    if (!now || !now.export) return;
    if (now.export.status === 'failed' && now.export.reason === 'timeout' && r && r.status === 'pending') {
      // Still not there: wait for it again, from now.
      now.export = now.export.resume || { status: 'pending', since: Date.now() };
      if (now.status === 'complete') now.status = 'processing';
      if (store.writeJson(file, now, undefined, { ...OUTCOME, capture: origin?.read }) === false) return;
      this.indexRecording(id, now);
    }
    if (now.export.status === 'pending' && !this.exportPolls.has(id) && (!origin || origin.current())) this.pollExport(id);
  }

  /**
   * Builds the review for a meeting (the last finished one by default) and
   * opens it. Asks the AI coach again when it never ran, failed or was cut off.
   */
  /** spend: false (the app window opening a call) only re-renders and rechecks the recording: no summary or coach is started. */
  /** onDemand: false (opening a call from the Saved card, Recent calls or a notification) asks the coach only when it is on (Settings, review); Review last call and the skills' POST /review ask on demand. */
  async review(meeting, { open = true, refreshOnly = false, spend = true, onDemand = true } = {}) {
    const id = meeting ? this.resolveMeetingId(meeting) : this.latestFinishedMeetingId();
    if (!id) return { ok: false, message: meeting ? this.notFound(meeting) : 'No recorded meetings yet.' };
    const origin = pinWriting(this, id);
    const until = performance.now() + REVIEW_FIRST_READ_MS;
    const first = origin && store.withInfo(origin.file, info => Boolean(info), { read: origin.read, cancelled: () => this.closed, deadline: () => until });
    const found = first instanceof Promise ? await first : first;
    if (found === undefined) {
      this.log('warn', 'the call stayed busy', { meetingId: id });
      return { ok: false, message: 'Could not write the review page. See the Call.md log.' };
    }
    if (!found) return { ok: false, message: `No meeting ${id}.` };
    const { dir } = origin;
    if (refreshOnly) {
      const info = store.readJson(path.join(dir, 'info.json'));
      if (!info?.shared_page && !info?.page_pending) return { ok: true, meeting_id: id, skipped: true, message: 'This meeting has no review page.' };
      const files = await this.renderReview(id, true, undefined, origin);
      return files ? this.reviewReply(id, files, { refreshed: true }) : { ok: false, message: 'Could not update the review page.' };
    }
    const live = Boolean(this.m && this.m.id === id);
    // Its files are written after Stop. Nobody who opens it waits for that.
    if (this.writes.holds.has(id)) return this.reviewReply(id, { title: store.readJson(origin.file)?.title, md: null }, { coach: 'none', live });
    if (!live && spend) this.startSummary(id, { retryOnly: true, origin }); // opening a call never starts a first summary for an older call
    if (!live) await this.recheckExport(id, origin);
    if (!origin.current()) return { ok: false };
    const file = path.join(dir, R.COACH_JSON);
    const coach = store.readJson(file, null);
    const cutOff = coach && coach.status === 'pending' && !this.reviewJobs.has(id) && Date.now() - (Number(coach.at) || 0) > COACH_PENDING_MAX_MS;
    let ask = spend && !live && (onDemand || this.d.getSettings().review !== false) && this.d.auth.status().signedIn && (!coach || coach.status === 'failed' || cutOff);
    if (ask) {
      const model = R.buildReview(R.loadMeeting(dir));
      ask = R.coachable(model.metrics.speechSec);
    }
    if (ask && !await this.markCoachPending(origin)) return { ok: false };
    const files = await this.renderReview(id, spend && !live, undefined, origin, REVIEW_HELD_MS);
    if (!origin.current()) return { ok: false };
    if (!files) return { ok: false, message: 'Could not write the review page. See the Call.md log.' };
    if (open && !live) this.openReviewPage(id);
    if (ask) this.coachReview(id, origin).catch((e) => this.log('warn', 'coach review failed', { error: String(e) }));
    const status = ask ? 'writing' : coach ? coach.status : 'none';
    return origin.current() ? this.reviewReply(id, files, { coach: status, live }) : { ok: false };
  }

  reviewReply(id, files, extra) {
    const state = this.pages.state(id);
    return { ok: true, meeting_id: id, title: files.title, coach_review: files.md, ...extra,
      ...(state.url ? { url: state.url } : { status: state.status, message: state.message }) };
  }

  // ---------------------------------------------------------- share & clip

  /** The meeting a request names (an id, "latest", or words from its title), newest first; null when none matches. */
  resolveMeetingId(meeting) {
    return P.findMeetingId(this.d.dataDir, typeof meeting === 'string' ? meeting : null);
  }

  /** "No meeting matches ..." with the newest titles, so the right words are easy to pick. */
  notFound(meeting) {
    const recent = P.recentMeetings(this.d.dataDir, 3);
    if (!recent.length) return 'No meetings recorded yet.';
    if (typeof meeting !== 'string' || !meeting.trim()) return 'No recorded meetings yet.';
    const names = recent.map((r) => `"${clean(r.title || r.id, 60)}"`).join(', ');
    return `No meeting matches "${clean(meeting, 80)}". Recent meetings: ${names}.`;
  }

  async readyRecording(meetingId) {
    const dir = P.meetingDir(this.d.dataDir, meetingId);
    const info = store.readJson(path.join(dir, 'info.json'));
    if (!info) return { info: null };
    if (info.export && info.export.status === 'ready') return { info, rec: info.export };
    if (this.m && this.m.id === meetingId) return { info, rec: null, live: true };
    // A look that takes long (VideoDB slow to answer) goes on by itself; the reply says the recording is not ready yet.
    const rec = await withTimeout(this.checkExport(meetingId), SHARE_EXPORT_CHECK_MS, 'The recording check').catch((error) => {
      if (error && error.code === 'timeout') return null;
      throw error;
    });
    return { info: store.readJson(path.join(dir, 'info.json')), rec: rec && rec.status === 'ready' ? rec : null };
  }

  /** Why there is no recording link yet, in one sentence. */
  noLinkMessage(info, live, clip = false) {
    if (live) return clip ? 'Clips can be made a few minutes after the meeting ends.' : 'The meeting is still recording. The link is ready a few minutes after it ends.';
    if (info && info.export && info.export.status === 'failed') {
      return info.export.source === 'file'
        ? 'The recording of this meeting could not be processed. Its transcript and summary are saved.'
        : 'VideoDB could not prepare the recording of this meeting. Its transcript and summary are saved.';
    }
    if (info && info.export && info.export.stage === 'delivering') return 'The recording is still processing. Keep Call.md open, and try again in a few minutes.';
    return 'The recording is still being prepared. It takes a few minutes after the meeting ends. Try again shortly.';
  }

  // Only an explicit copy can replace a missing page or resolve a lost reply.
  copyCallPage(id, expectedPage) {
    return this.share({ meeting: id, what: 'page', retryUncertain: true, expectedPage });
  }

  async share({ meeting, what = 'recording', retryUncertain = false, expectedPage }) {
    const id = this.resolveMeetingId(meeting);
    if (!id) return { ok: false, message: this.notFound(meeting) };
    const dir = P.meetingDir(this.d.dataDir, id);
    const base = { meeting_id: id, transcript_file: path.join(dir, 'transcript.md'), summary_file: path.join(dir, 'summary.md') };
    if (what === 'transcript') return { ok: true, ...base, title: (store.readJson(path.join(dir, 'info.json')) || {}).title };
    if (what === 'page') {
      const { page, title, restored, source } = await this.pages.copy(id, retryUncertain, expectedPage) || {};
      if (!page) return { ok: false, message: 'Could not copy the link. Try again later.' };
      if (!page.ok) return page;
      return { ok: true, ...base, title, ...(retryUncertain ? { source } : {}), page: { url: page.url, restored: Boolean(restored) },
        access: "Open Share in VideoDB to check or change who can open this page. New pages start private; pages made by earlier versions keep the access they had. Viewers can see the recording, transcript, summary and coach's take." };
    }
    const { info, rec, live } = await this.readyRecording(id);
    if (!info) return { ok: false, message: `No meeting ${id}.` };
    if (!rec) {
      const failed = Boolean(info.export && info.export.status === 'failed') && !live;
      return { ok: false, status: failed ? 'failed' : 'pending', ...base, title: info.title, message: this.noLinkMessage(info, live) };
    }
    return {
      ok: true,
      ...base,
      title: info.title,
      recording: { player_url: rec.player_url, stream_url: rec.stream_url },
      access: 'Anyone with the link can play it. VideoDB links are unlisted, not password protected.',
    };
  }

  async unsharePage({ meeting }) {
    const id = this.resolveMeetingId(meeting);
    if (!id) return { ok: false, message: this.notFound(meeting) };
    return this.pages.remove(id);
  }

  async clip({ meeting, start, end, title, makeAgain }) {
    const id = this.resolveMeetingId(meeting);
    if (!id) return { ok: false, message: this.notFound(meeting) };
    const s = T.parseClock(start);
    const e = T.parseClock(end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return { ok: false, message: 'Give a start and an end, like --start 12:30 --end 14:10.' };
    const info = store.readJson(path.join(P.meetingDir(this.d.dataDir, id), 'info.json'));
    if (!info) return { ok: false, message: `No meeting ${id}.` };
    try {
      const current = await this.recordingGuard(id, info);
      current();
      const { live } = info.export?.status === 'ready' ? {} : await this.readyRecording(id);
      const fresh = current();
      const source = info.export?.status === 'ready' ? info.export : fresh.export;
      const rec = source?.status === 'ready' ? source : null;
      if (!rec) {
        const failed = fresh.export?.status === 'failed' && !live;
        return { ok: false, status: failed ? 'failed' : 'pending', message: this.noLinkMessage(fresh, live, true) };
      }
      const guard = key => {
        const now = current(key);
        const latest = now.export;
        if (latest?.status !== 'ready' || latest.source !== rec.source || latest.stream_url !== rec.stream_url ||
            (rec.source === 'mix' ? JSON.stringify(latest.tracks) !== JSON.stringify(rec.tracks) : latest.video_id !== rec.video_id)) throw new MediaPaused();
        return now;
      };
      if (makeAgain !== undefined && rec.source !== 'mix') return clipUnavailable();
      return await this.makeClip(id, rec, { s, e, title, guard, makeAgain });
    } catch (error) {
      if (!(error instanceof MediaPaused)) throw error;
      return { ok: false, status: 'invalid', message: 'Sign in with the account that recorded this call to make a clip.' };
    }
  }

  async makeClip(id, rec, { s, e, title, guard, makeAgain }) {
    if (rec.source === 'mix') return this.mixClip(id, rec, { s, e, title, guard, makeAgain });
    const info = guard();
    const dir = P.meetingDir(this.d.dataDir, id);
    const events = store.readJsonLines(path.join(dir, 'events.jsonl'));
    const startedAt = Date.parse(info.started_at);
    let rs = T.recordingOffset(events, startedAt, s);
    let re = T.recordingOffset(events, startedAt, e);
    if (rec.length_sec) {
      rs = Math.min(rs, Math.max(0, rec.length_sec - 1));
      re = Math.min(re, rec.length_sec);
    }
    if (re - rs < 1) return { ok: false, message: 'That moment is outside the recording.' };
    guard();
    const vdb = await this.client();
    guard(vdb?.apiKey);
    if (!vdb) return { ok: false, message: this.credentialMessage('Sign in first.') };
    let made;
    try {
      made = await vdb.clip(info.collection_id, rec.video_id, rs, re, () => guard(vdb.apiKey));
    } catch (error) {
      guard();
      const blocked = credits.asInsufficientCredit(error, this.billingUrl());
      if (blocked) return this.blockAccount(blocked);
      throw error;
    }
    guard();
    const { playerUrl, streamUrl } = playbackLinks(made);
    if (!playerUrl) return clipUnavailable();
    const clipInfo = { title: clean(title, 120) || null, start: T.formatClock(s), end: T.formatClock(e), player_url: playerUrl, stream_url: streamUrl, created_at: new Date().toISOString() };
    // Publishing and other clips can finish while VideoDB cuts this clip.
    const file = path.join(dir, 'info.json');
    const fresh = guard();
    writeClipJson(file, { ...fresh, clips: [...(fresh.clips || []), clipInfo] }, fresh);
    return { ok: true, meeting_id: id, ...clipInfo, access: 'Anyone with the link can play it.' };
  }

  /**
   * A clip of a mixed recording. There is no single video to cut, so
   * VideoDB's editor renders the same tracks trimmed to the moment, under
   * the same card. The reply waits up to two minutes for it. A clip still
   * being made then is kept in info.json with its job, and asking for the
   * same clip again picks that job up instead of making another.
   * s, e: transcript times (seconds from the meeting start).
   */
  async mixClip(id, rec, { s, e, title, guard, makeAgain }) {
    const dir = P.meetingDir(this.d.dataDir, id);
    let raw;
    try {
      raw = R.loadMeeting(dir, undefined, { strict: true });
    } catch (error) {
      this.log('warn', 'a clip waits for the events of its call', { meetingId: id, error: error.code || error.name });
      return clipUnavailable(true); // never without them: they say what was muted or paused
    }
    const plan = MIX.planMix(raw, rec.tracks);
    const clock = MIX.clockFor(raw);
    const length = Number(rec.length_sec) || plan.lengthSec;
    const rs = Math.min(clock.rec(s), Math.max(0, length - 1));
    const re = Math.min(clock.rec(e), length);
    if (re - rs < 1) return { ok: false, message: 'That moment is outside the recording.' };
    const keyFor = info => hash('sha256', JSON.stringify(['clip', id, mediaOwner(info), info.capture_session_id,
      info.started_at, info.collection_id, info.export.stream_url, info.export.tracks, s, e, rs, re]));
    const info = guard();
    const key = keyFor(info);
    if (this.clipChecks.has(key)) {
      const result = await this.clipChecks.get(key);
      guard();
      return result;
    }
    const when = { start: T.formatClock(s), end: T.formatClock(e) };
    const run = this.renderClip(id, key, keyFor, when, title, guard, makeAgain, () => MIX.composition(plan, { from: rs, to: re }))
      .catch(error => {
        if (!(error instanceof SupersededClip)) throw error;
        guard();
        return clipUnavailable(true);
      });
    this.clipChecks.set(key, run);
    try {
      return await run;
    } finally {
      this.clipChecks.delete(key);
    }
  }

  // Both an acknowledgement and a definitive refusal must survive a
  // locked receipt. A later request must never depend on unlink succeeding.
  async checkpointClip({ receipt, backup, answer, retire }) {
    let backedUp = false, staged = false;
    for (const delay of [0, 25, 100, 400]) {
      if (delay) await sleep(delay);
      // Save the reply before either shared location needs to be read.
      if (receipt && !retire && !staged) staged = receipt.stage(answer);
      // If the intent could not be written, try retiring the exact
      // reservation in the meeting first. The receipt may still be busy.
      if (retire) {
        try {
          retire();
          return 'meeting';
        } catch { /* persist the known outcome independently below */ }
      }
      // A replacement that never dispatched must preserve the original
      // receipt. Its reservation already consumed the confirmation.
      if (!receipt) continue;
      try {
        receipt.write(answer, writeClipJson);
        return 'primary';
      } catch (error) {
        if (error instanceof SupersededClip) {
          receipt.discard(answer);
          return null;
        }
        if (!backedUp) backedUp = backup(answer);
      }
    }
    return backedUp ? 'meeting' : null;
  }

  async startClip(receipt, vdb, composition, backup, attempt, reject, confirmed) {
    const ack = Promise.withResolvers();
    this.mediaWrites.add(ack);
    try {
      // Only this catch can prove that the request never went out.
      try {
        receipt.write({ status: 'starting', attempt, dispatched_at: Date.now() });
      } catch (error) {
        const rejected = { status: 'rejected', attempt, beforeDispatch: true };
        await this.checkpointClip({ receipt: confirmed ? null : receipt, backup, answer: rejected, retire: () => reject(true) });
        throw error;
      }
      let started;
      try {
        started = await vdb.startRender(composition);
      } catch (error) {
        if (!refusedMediaWrite(error) && !error.terminalJob) return { status: 'unknown' };
        const saved = await this.checkpointClip({ receipt, backup, answer: { status: 'rejected', attempt } });
        if (saved) reject();
        throw error;
      }
      if (started?.status !== 'done' && !started?.jobUrl) return { status: 'unknown' };
      const saved = await this.checkpointClip({ receipt, backup, answer: { ...started, attempt } });
      return saved === 'primary' && !receipt.interrupted ? started : null;
    } finally {
      ack.resolve();
      this.mediaWrites.delete(ack);
    }
  }

  async renderClip(id, key, keyFor, when, title, guard, makeAgain, composition) {
    const file = path.join(P.meetingDir(this.d.dataDir, id), 'info.json');
    const receipt = new ClipReceipt(this, key, file, now => now?.meeting_id === id && now.export?.status === 'ready' &&
      now.export.source === 'mix' && keyFor(now) === key);
    // Check again after credential acquisition. A late acknowledgement
    // takes precedence even when the person has already said yes.
    const initial = guard();
    let vdb = await this.client();
    let current = guard(vdb?.apiKey);
    const changed = current.clip_attempts?.[key]?.id !== initial.clip_attempts?.[key]?.id;
    let decision = decideClip(current, key, when, receipt, makeAgain);
    if (changed && !decision?.completed) return clipUnavailable(true);
    // A switch or shutdown may have interrupted retirement after the
    // terminal reply was checkpointed. Restore the unresolved predecessor.
    if (decision?.restore) {
      const { attempt, rejectedJob, legacy } = decision.restore;
      receipt.commit(guard, { attempt, jobUrl: rejectedJob, legacy });
      current = guard(vdb?.apiKey);
      decision = decideClip(current, key, when, receipt, makeAgain);
    }
    if (!decision || decision.restore) return clipUnavailable(true);
    if (decision.reply) return decision.reply;
    if (decision.warn) return warnClip(file, current, key);
    if (makeAgain !== undefined && decision.start && !decision.confirmed) return clipUnavailable();
    const { completed: complete, legacy } = decision;
    if (complete) {
      const { playerUrl, streamUrl } = playbackLinks({ playerUrl: complete.player_url, streamUrl: complete.stream_url });
      if (!playerUrl) return clipUnavailable();
      const { title, start, end, created_at } = complete;
      return { ok: true, meeting_id: id, title, start, end, created_at, player_url: playerUrl, stream_url: streamUrl, access: 'Anyone with the link can play it.' };
    }
    let { jobUrl, made } = decision;
    if (!vdb) return { ok: false, message: this.credentialMessage('Sign in first.') };
    const { attempt, error } = reserveClip(file, current, key, decision);
    if (error) {
      // The reservation itself may have landed. Re-read under the owner
      // guard and retire it only if this exact ID made it to the meeting.
      if (decision.start) {
        const retire = () => {
          const fresh = guard();
          const active = fresh.clip_attempts?.[key];
          if (active?.id === attempt || active?.reserved === attempt) {
            receipt.commit(guard, { attempt, beforeDispatch: true });
          } else if (decision.confirmed && active?.confirmation === makeAgain) {
            delete active.confirmation;
            writeClipJson(file, fresh);
          }
        };
        await this.checkpointClip({ retire });
      }
      guard();
      return clipUnavailable(true);
    }
    const save = (clip, beforeDispatch) => {
      receipt.commit(guard, { attempt, jobUrl, legacy, clip, beforeDispatch });
    };
    const backup = answer => {
      try {
        const { info: now } = receipt.snapshot(answer);
        if (!activateClip(now, key, attempt)) return false;
        writeClipJson(file, { ...now, clip_receipts: { ...now.clip_receipts, [key]: { ...answer, key } } }, now);
        return true;
      } catch {
        return false;
      }
    };
    try {
      if (decision.start) {
        const started = await this.startClip(receipt, vdb, composition(), backup, attempt, beforeDispatch => save(null, beforeDispatch), decision.confirmed);
        guard();
        if (!started) return clipUnavailable(true);
        if (started.status === 'unknown') return clipHold();
        if (started.status === 'done') made = started;
        else if (started.jobUrl) jobUrl = started.jobUrl;
        else return clipUnavailable(true);
      }
      const until = mono() + this.t.clipWaitMs;
      while (!made && mono() < until) {
        await sleep(this.t.clipPollMs);
        const r = await this.readClient(vdb, client => {
          guard(client.apiKey);
          vdb = client;
          return client.renderStatus(jobUrl);
        }, () => guard());
        if (r?.status === 'done') {
          const saved = await this.checkpointClip({ receipt, backup, answer: { ...r, attempt, checkedJob: jobUrl, legacy } });
          if (!saved) {
            guard();
            return clipUnavailable(true);
          }
          made = r;
        }
        guard();
      }
    } catch (error) {
      if (error instanceof MediaPaused) throw error;
      if (jobUrl && error.terminalJob) {
        const resolved = await this.checkpointClip({ receipt, backup, answer: { status: 'rejected', attempt, rejectedJob: jobUrl, legacy } });
        guard();
        if (!resolved) return clipUnavailable(true);
        save(null);
      }
      guard();
      if (jobUrl && !error.terminalJob) return clipUnavailable(true);
      const blocked = credits.asInsufficientCredit(error, this.billingUrl());
      if (blocked) return this.blockAccount(blocked);
      return clipUnavailable();
    }
    const base = { title: clean(title, 120) || decision.title || null, ...when, created_at: new Date().toISOString() };
    if (!made) {
      save({ ...base, status: 'rendering', job_url: jobUrl, player_url: null, stream_url: null });
      return { ok: false, status: 'pending', meeting_id: id, message: 'The clip is still being made on VideoDB. Ask for the same clip again in a minute to get its link.' };
    }
    const { playerUrl, streamUrl } = playbackLinks(made);
    if (!playerUrl) return clipUnavailable();
    const clipInfo = { ...base, player_url: playerUrl, stream_url: streamUrl };
    save(clipInfo);
    return { ok: true, meeting_id: id, ...clipInfo, access: 'Anyone with the link can play it.' };
  }

  async shutdown({ deadline } = {}) {
    const mediaDeadline = deadline ?? mono() + 1500;
    this.quitting = true; // from here on start() refuses
    clearInterval(this.ticker);
    this.coolStart();
    if (this.meetingWatch) {
      this.meetingWatch.canRun = () => false;
      await this.meetingWatch.stop({ reason: 'Call.md quits' });
    }
    if (this.picker && !this.picker.m) this.picker.done({ cancel: true });
    this.cancelListing();
    if (this.warming) await this.warming.catch(() => {});
    if (this.listing) await this.listing.catch(() => {});
    await this.dropLister();
    if (this.pending) await this.cancelStart('quit').catch((e) => this.log('warn', 'cancel on quit failed', { error: String(e) }));
    if (this.m && this.m.live) await this.stop('quit');
    else if (this.stopPromise) await this.stopPromise.catch(() => {});
    // A recording file that is being closed gets a moment; what is not sent yet goes out at the next launch.
    await this.delivery.shutdown({ waitMs: QUIT_FILE_WAIT_MS }).catch((e) => this.log('warn', 'ending the capture kept for a recording file failed', { error: String(e) }));
    // What the call thread still has to do for other calls. One that is stuck is given up within this time.
    const until = deadline === undefined ? mediaDeadline : deadline - QUIT_LAST_MS;
    // Events still waiting after Stop get one last try, and one that is under way gets its time.
    for (const m of this.unfinished) this.keepMarks(m); // before anything here can take its time
    await withTimeout(this.lastTries(until), Math.max(0, until - mono()), 'Saving the last events').catch(() => {});
    for (const m of this.unfinished) {
      clearTimeout(m.eventTimer);
      this.keepMarks(m); // once more, if that failed
    }
    await tickOver(); // what comes after a call's last line, and after its save, is asked for in the turns after it
    await this.writes.settled(Math.max(0, until - mono()), { quit: true });
    await this.flushLogs();
    this.closed = true;
    for (const timer of this.heldCalls.values()) clearTimeout(timer);
    this.heldCalls.clear();
    clearTimeout(this.recoveredTimer);
    for (const poll of this.exportPolls.values()) clearTimeout(poll.timer);
    this.exportPolls.clear();
    for (const poll of this.savePolls.values()) clearTimeout(poll.timer);
    this.savePolls.clear();
    for (const retry of this.labelRetries.values()) clearTimeout(retry.timer);
    this.labelRetries.clear();
    this.processingAuth.clear();
    // Already-dispatched replies can finish their local commits while pages
    // close. An unresolved write retains its durable intent at the deadline.
    const media = Promise.allSettled([...this.mediaWrites].flatMap(({ id, promise }) => promise || [this.exportChecks.get(id), this.saveChecks.get(id)]));
    await Promise.all([
      this.pages.close({ deadline }),
      withTimeout(media, Math.max(0, mediaDeadline - mono()), 'Saving recording progress').catch(() => {}),
    ]);
    await this.writes.close();
  }

  /** At Quit: a log that another program holds, or a full disk, is tried again and again until shortly before the end. */
  async lastTries(until) {
    await Promise.allSettled(this.endings);
    while (this.unfinished.size && !this.closed) {
      await Promise.all([...this.unfinished].map((m) => this.allSaved(m)));
      if (!this.unfinished.size || mono() + this.t.quitRetryMs >= until) return;
      await sleep(this.t.quitRetryMs);
    }
  }

  /** The words of a call that isn't saved survive a power cut too: the next launch finishes it from its log. */
  async flushLogs() {
    const ids = this.notSavedCalls();
    const flush = async id => {
      const log = await fs.promises.open(path.join(P.meetingDir(this.d.dataDir, id), 'events.jsonl'), 'r+');
      try { await log.sync(); } finally { await log.close(); }
    };
    const left = [...ids.map(flush), ...this.marksWorks];
    if (left.length) await Promise.race([Promise.allSettled(left), sleep(QUIT_LOG_FLUSH_MS)]);
  }
}

module.exports = { Recorder, videoName, earlierVideoNames, VIDEO_NAMES_V, labelFrom, plainStartError, passingStartError, savedLine, startErrorCode, startSource, TIMING };
