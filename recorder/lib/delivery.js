'use strict';

const { meetingSignal } = require('./meeting');
const { deadline } = require('./deadline');
const { capturePin, pinFor } = require('./release');

/** Whether version a is b or later ("0.3.10"); false for anything that is not a version. */
function atLeast(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  if (pa.length !== 3 || pa.some((n) => !Number.isInteger(n))) return false;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return true;
}
// Only capture 0.3.10 gives a final verdict on a file (its three-failure stop, retryable false), so only from there can a
// capped file be left processing until that verdict comes. Earlier programs keep handing tokens exactly as before.
const CAP_DEFAULT = atLeast((pinFor(capturePin()) || {}).version, '0.3.10');

/**
 * The recording file of a call, from the capture program to VideoDB.
 *
 * A newer capture program on macOS writes the whole call into one video file
 * on this Mac while it records, and sends that file to VideoDB after the call
 * ends. That file is the meeting's recording: during the call VideoDB only
 * transcribes the audio and keeps none of it. The capture program does the
 * sending itself, keeps trying for a day, and deletes the file once VideoDB
 * has it. What it needs from Call.md is small:
 *
 *   - Stay alive. The capture process must keep running after Stop until the
 *     file is delivered, so Call.md keeps it (keep) instead of ending it.
 *   - A fresh token when it asks ("recording-token-needed"), handed back with
 *     the relayRecording command.
 *   - Someone to tell: the file is ready, how far the sending is, the video
 *     it became ("processing-complete"), or that it could not be delivered.
 *
 * Only one capture process may run per person on a computer. So the kept
 * process is ended before a new recording starts (a picker waits), and the
 * sending goes on in the new process: every capture process
 * asks for a token for each file that is still waiting.
 *
 * Nothing here knows where the file is or how big it is. The capture program
 * never says, and Call.md never touches it.
 *
 * Two rules keep a call safe:
 *   - No token for the session that is recording now. Sending a file ends
 *     its capture session at VideoDB first, which would end the live call. A
 *     file an earlier capture process of this call left behind (it died and
 *     was started again) waits until the call has stopped.
 *   - One file per meeting. VideoDB takes one file for a capture session, so
 *     when a call left several, the longest one is sent.
 *
 * A job is one file on its way: { sessionId, recordingId, state, percent, endsAt,
 * lengthSec, partial }. state:
 *   'finishing'  the capture program is closing the file
 *   'waiting'    closed, waiting for a token or for a capture process
 *   'sending'    on its way to VideoDB, or being taken in there
 *   'retrying'   VideoDB could not be reached or is slow; the capture program keeps trying
 */

const EVENTS = ['local-recording-ready', 'local-recording-failed', 'recording-token-needed', 'processing-progress', 'processing-complete', 'recording-relay-failed', 'recording-token-error'];

const TIMING = Object.freeze({
  commandMs: 10_000, // a capture process that does not answer a command by then is asked again later
  finishWaitMs: 150_000, // closing the file: as long as the capture program gives itself for a short call
  finishPerSecMs: 250, // and a quarter of the call's length on top, as the SDK allows a long recording to close (captureClient stopRecording)
  askMoreMs: 60_000, // a call that is only asked about gets this much longer than finishWaitMs while its request to VideoDB runs (as long as one may)
  lookEveryMs: 30_000, // while a file is on its way, the capture process is asked where it stands this often
  tokenEveryMs: 20_000, // the same file gets a new token at most this often, unless the capture program asks
  shutdownMs: 3_000, // then the kept process is killed
  resumeMs: 2_000, // after a launch, files that wait are taken up this soon
  logWaitMs: 60_000, // a call's log that can't be read is waited for this long before a file is chosen without it
  restartMs: 60_000, // a kept process that ended by itself is started again after this
  healthyMs: 10 * 60_000, // one that ran this long before it ended was not failing: the count of tries starts over
  stallMs: 10 * 60_000, // Restart when done stops waiting for a file that made no progress for this long
  stallEveryMs: 5_000, // counted this often, at most twice this per count: a sleep adds almost nothing
});
const RESTARTS = 3; // at most this often per launch
// One cap for every way a file gets a token again (it asks, VideoDB rejects the token, a new capture process asks, a look finds it
// waiting): the first token plus this many replacements. It is kept on disk, so a relaunch does not start the count again.
const TOKEN_REPLACEMENTS = 3;

/** Stages the capture program lists for a file, as job states. */
const STAGE_STATE = Object.freeze({ recording: 'finishing', finalizing: 'finishing', awaiting_token: 'waiting', uploading: 'sending', uploaded: 'sending', processing: 'sending' });

const SENDING = new Set(Object.keys(STAGE_STATE).filter((stage) => STAGE_STATE[stage] === 'sending'));

const { shownPercent, shownEndsAt } = require('./progress-display');
const withTimeout = (promise, ms, what) => deadline(promise, ms, `${what} timed out`);

/** The error code in a capture program's answer (the SDK hands it over as JSON in the message). */
function codeOf(error) {
  const message = String((error && error.message) || error || '');
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed.code === 'string') return parsed.code;
  } catch {
    // not JSON
  }
  return /unknown command/i.test(message) ? 'UNKNOWN_COMMAND' : error && error.code === 'timeout' ? 'timeout' : null;
}

const str = (v) => (typeof v === 'string' && v ? v : null);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

/** Whether the capture program still writes or closes a file it lists. */
const isOpen = (e) => e.stage === 'recording' || e.stage === 'finalizing';

/** What a file became at VideoDB, from the capture program's result: { video_id, player_url, stream_url }, or null without a video. */
function resultOf(result) {
  const r = result && typeof result === 'object' ? result : {};
  const videoId = str(r.videoId) || str(r.video_id);
  if (!videoId) return null;
  return { video_id: videoId, player_url: str(r.playerUrl) || str(r.player_url), stream_url: str(r.streamUrl) || str(r.stream_url) };
}

/** A closed file that is with VideoDB, or that the capture program still sends. */
const canGo = (e) => (e.stage === 'complete' ? Boolean(resultOf(e.result)) : !isOpen(e) && num(e.durationSeconds) !== null && !(e.stage === 'failed' && e.retryable === false));

class Delivery {
  /**
   * deps:
   *   log(level, msg, extra)
   *   token(sessionId, recordingId, current) -> a function releasing a token only while its login and job still match
   *   canSend(sessionId)   -> whether the active account owns the pending file
   *   mayClaim(sessionId)  -> whether a call that waits for another recording may take this file instead (null: not known now)
   *   answering(sessionId) -> whether that call's request to VideoDB still runs, or its answer is about to be used
   *   onLeft(sessionId, reason)  such a call is no longer asked about, and goes on without its file
   *   claim(sessionId, file) -> there is a file for that session: the call waits for it from now on; answers like mayClaim.
   *                           file: 'ready', 'open' or 'lost' by the list, 'named' by an event only
   *   knows(sessionId)     -> boolean: whether that capture session is one of this app's meetings. Files of other
   *                           apps that use the same capture program are left alone.
   *   The save callbacks below are synchronous. Return false or throw to retry with fresh data.
   *   onState(sessionId, job)      a file moved on: for the review page and the menu
   *   onReady(sessionId, record)   VideoDB has it: { video_id, player_url, stream_url, length_sec, partial }
   *   onFailed(sessionId, reason)  it will not come: 'file_failed' (the file could not be closed), 'file_missing' or
   *                               'delivery_failed'. 'no_file': nobody knew whether the call left one, and it did not
   *   publish()                   refresh the live display independently of the save
   *   onUnheard()                 the kept process ended or does not close its file: it may miss the end of a call
   *   open()               -> Promise<client|null>: a capture process only for sending (after a launch); null when it cannot start now
   *   onHold()             what an update waits for may have changed (holdsUpdate)
   *   timing
   */
  constructor(deps) {
    this.d = deps;
    this.t = { ...TIMING, ...(deps.timing || {}) };
    this.cap = deps.cap === undefined ? CAP_DEFAULT : Boolean(deps.cap); // the token cap and what goes with it (capture 0.3.10)
    this.jobs = new Map(); // session id -> job
    this.saves = new Map(); // session id -> retry timer for the latest progress or final result
    this.handing = new Map(); // recording id -> the hand-over under way: one at a time per file
    this.dead = new Map(); // session id -> recording ids the capture program said are final, while the meeting has several files
    this.dirty = new Map(); // recording id -> { sessionId, n }: a count that could not be written yet
    this.unsure = new Set(); // recording ids whose kept count could not be read (said once in the log)
    this.watched = new WeakSet();
    this.kept = null; // the capture process kept alive only for sending
    this.keptSince = 0;
    this.lister = null; // a picker can discover an earlier file when it starts
    this.recording = null; // the capture process of the recording that runs now
    this.live = null; // and its capture session: its files get no token until it stopped
    this.early = new Map(); // what was said about that session's files meanwhile (keep), by event and recording id
    this.asked = new Map(); // recording id -> { at, client }: when it last got a token, and from which capture process
    this.exhausted = new Set(); // recording ids refused a token since their last one, as they got every one they may (said once in the log): their asks are not answered
    this.given = new Map(); // recording id -> { client, at }: its last token, until a list asked for later says where the file stands
    this.turn = 0; // orders hand-overs and lists
    this.moves = new Map(); // session id -> { idle, files }: how long since its file made progress (holdsUpdate)
    this.stallTimer = null;
    this.handed = new Map(); // recording id -> how many tokens the capture program took for it (kept by d.tokens, when given)
    this.unread = new Map(); // session id -> since when its log could not be read (choose)
    this.looking = null; // the look under way: one at a time
    this.timer = null;
    this.restarts = 0;
    this.opening = null;
    this.releasing = null;
    this.closed = false;
    this.toldHold = 0; // what publish() last showed of finishing() and startHeld()
    this.closing = new Map(); // session id -> { since, ms }: a meeting with a file that is still being closed, and how long that may take
    this.unlisted = new Set(); // session ids whose time was up with no list to go by: a new recording still waits (startHeld)
    this.closingIn = null; // the capture process that closes them
    this.heard = 0; // how often a file was said to be closed or lost: a list asked for before that is old
  }

  log(level, msg, extra) {
    this.d.log(level, msg, extra);
  }

  /** How long the capture program may take to close a meeting's file: the call's own budget, or the short one. */
  finishBudget(job) {
    return (job && job.finishMs) || this.t.finishWaitMs;
  }

  /** True while a file is on its way: a restart of Call.md would put it off. */
  busy() {
    return [...this.jobs.values()].some((job) => !job.asked);
  }

  /** The same for one meeting. Not for a call that is only asked about (expect). */
  waitsFor(sessionId) {
    const job = this.jobs.get(sessionId);
    return Boolean(job && !job.asked);
  }

  /** Whether anything about this meeting's file isn't over. */
  holds(sessionId) {
    return this.jobs.has(sessionId) || this.closing.has(sessionId) || this.live === sessionId;
  }

  /**
   * How many recordings of a meeting the capture program still has that VideoDB didn't get, or null when it can't be
   * asked now. For Delete: it changes nothing, and a capture process that was started for it ends again.
   */
  async undelivered(sessionId) {
    if (this.opening) await this.opening.catch(() => {});
    if (this.releasing) await this.releasing;
    if (this.closed) return null;
    try {
      if (!this.sender()) {
        // As in resume: whoever needs the one capture process waits for it, and then finds it kept.
        this.opening = (async () => {
          const client = await this.d.open({ ask: true });
          if (!client) return false;
          if (this.closed || this.sender()) {
            await this.end(client);
            return false;
          }
          this.watch(client);
          this.kept = client;
          this.keptSince = Date.now();
          client.on('shutdown', () => this.onExit(client));
          return true;
        })().finally(() => { this.opening = null; });
        await this.opening;
      }
      const client = this.sender();
      if (!client) return null;
      const answer = await withTimeout(client.binaryManager.sendCommand('listLocalRecordings', {}), this.t.commandMs, 'listLocalRecordings');
      if (!answer || !Array.isArray(answer.recordings)) return null;
      // One that failed without a length never became a file.
      return answer.recordings.filter(e => str(e?.sessionId) === sessionId && e.stage !== 'complete' && !(e.stage === 'failed' && num(e.durationSeconds) === null)).length;
    } catch (error) {
      this.log('info', 'recording file: could not ask for a call\'s files', { code: codeOf(error) });
      return codeOf(error) === 'UNKNOWN_COMMAND' ? 0 : null; // a capture program that writes no files
    } finally {
      this.release().catch(() => {});
    }
  }

  /** True while the capture program is still closing a file: no other capture process may start yet. */
  finishing() {
    return Boolean(this.kept) && this.closingIn === this.kept && this.closing.size > 0;
  }

  /**
   * Whether a new recording has to wait: while a file is being closed, and also when its time is up but the capture program
   * could not list its files, or a signed-out person's file is not listed. Ending that process could then cut a file off
   * unseen. Restart, Quit and the installer go by finishing().
   */
  startHeld() {
    return this.finishing() || (Boolean(this.kept) && this.closingIn === this.kept && this.unlisted.size > 0);
  }

  /** Files are closed by one capture process: what an earlier one left open is for the list of the next to say. */
  closingBy(client) {
    if (this.closingIn !== client) {
      this.closing.clear();
      this.unlisted.clear();
    }
    this.closingIn = client;
  }

  /**
   * What the list says about the meetings' files: none of a meeting's files counts as closed while another is open, until
   * their time is up. That time counts once, from the end of the call (after a launch, from the launch): no second file,
   * new list or restarted capture process starts it again. Kept apart from the job, which may be done with its file before.
   */
  noteListed(client, bySession) {
    if (client !== this.sender()) return; // a process on its way out
    this.closingBy(client);
    const late = [];
    for (const [sessionId, files] of bySession) {
      this.unlisted.delete(sessionId);
      const job = this.jobs.get(sessionId);
      const entry = this.closing.get(sessionId) || (job && { since: job.since, ms: this.finishBudget(job) });
      if (!entry || !files.some(isOpen)) this.closing.delete(sessionId);
      else if (Date.now() - entry.since <= entry.ms) this.closing.set(sessionId, entry);
      else late.push(sessionId);
    }
    this.giveWay(client, late, { listed: true });
    this.tellFinishing();
  }

  /** The bar and the menus offer Record only when a start is accepted: they hear of the change at once, whatever caused it. */
  tellFinishing() {
    const now = this.finishing() ? 2 : this.startHeld() ? 1 : 0;
    if (now === this.toldHold) return;
    this.toldHold = now;
    this.tell('publish');
    if (!now) this.release().catch(() => {}); // the meeting's own file may have arrived before its last one was closed
  }

  /** Closed for longer than the capture program allows itself: this process will not close it, and a recording may start. */
  overdue(client, job) {
    if (client !== this.kept || Date.now() - job.since <= this.finishBudget(job)) return false;
    this.timeIsUp(job.sessionId);
    return true;
  }

  timeIsUp(sessionId) {
    if (!this.closing.delete(sessionId)) return;
    this.log('warn', 'recording file: still not closed, the next capture process takes it up');
    this.tell('onUnheard');
  }

  /**
   * The same without a list to go by, or for a file it does not list. justUp: the next list to show a file open only notes
   * that the time is up, and the one after it chooses the file to send. The longest may close in between.
   */
  giveWay(client, sessionIds = [...this.closing.keys()], { listed = false } = {}) {
    for (const sessionId of sessionIds) {
      const entry = this.closing.get(sessionId);
      if (!entry || Date.now() - entry.since <= entry.ms) continue;
      if (client !== this.kept) {
        this.closing.delete(sessionId);
        continue;
      }
      const job = this.jobs.get(sessionId);
      if (!listed && job && !job.terminal) this.unlisted.add(sessionId);
      this.timeIsUp(sessionId);
      if (job && !job.terminal && job.state === 'finishing') this.setJob(sessionId, { state: 'waiting', stuck: true, justUp: true });
      else this.tellFinishing();
    }
  }

  /** Where one meeting's file stands, or null. */
  job(sessionId) {
    return this.jobs.get(sessionId) || null;
  }

  /** The file that is furthest along, for one line in the menu: { state, percent } or null. */
  summary() {
    const jobs = [...this.jobs.values()].filter((job) => !job.asked);
    if (!jobs.length) return null;
    const order = ['sending', 'retrying', 'waiting', 'finishing'];
    const first = jobs.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))[0];
    const shown = shownPercent(first);
    const endsAt = shownEndsAt(first, first.endsAt);
    return { state: first.state, percent: shown, ...(first.uploaded ? { uploaded: true } : {}), ...(endsAt ? { endsAt } : {}), count: jobs.length };
  }

  /** Listens to what a capture process says about files. Every capture process is watched: any of them may be asked for a token. */
  watch(client) {
    const binary = client && client.binaryManager;
    if (!binary || typeof binary.on !== 'function' || this.watched.has(client)) return;
    this.watched.add(client);
    for (const name of EVENTS) binary.on(name, (payload) => this.onEvent(client, name, payload));
    // A process kept for sending also notices calls (capture 0.3.5): the call watch does not run meanwhile.
    if (typeof this.d.onMeeting === 'function' && typeof client.on === 'function') {
      for (const [event, kind] of [['meeting-detected', 'detected'], ['meeting-ended', 'ended']]) {
        client.on(event, (e) => {
          if (this.kept === client) this.d.onMeeting(meetingSignal(kind, e));
        });
      }
    }
  }

  /**
   * A recording runs in this capture process now, in this capture session.
   * Files left from earlier calls are sent from it meanwhile; this call's own
   * files wait until it stopped.
   */
  recordingIn(client, sessionId = null) {
    if (this.live !== sessionId) this.early.clear();
    this.recording = client;
    this.live = sessionId;
    this.watch(client);
  }

  /** That recording is over (stopped, or it never started), and its capture process is not kept. */
  recordingOver(client) {
    if (this.recording !== client) return;
    this.recording = null;
    this.live = null;
  }

  /**
   * A recording that writes a file stopped: its capture process is kept until
   * the file is delivered. The file is being closed now; "local-recording-ready"
   * says when that is done. several: the capture started again during the
   * call, so more than one file may be there, and the longest is sent.
   * unsure: the capture program could not say whether it writes a file. It is
   * asked again at once, and what it said about one during the call counts.
   */
  keep(client, sessionId, { several = false, lengthSec = null, unsure = false } = {}) {
    if (this.closed || !client || !sessionId) return;
    this.watch(client);
    if (this.recording === client) {
      this.recording = null;
      this.live = null;
    }
    this.kept = client;
    this.keptSince = Date.now();
    this.restarts = 0;
    client.on('shutdown', () => this.onExit(client));
    // How long closing this file may take: longer for a longer call (finishBudget).
    const finishMs = this.t.finishWaitMs + (Number(lengthSec) > 0 ? Math.round(Number(lengthSec) * this.t.finishPerSecMs) : 0);
    const since = Date.now();
    this.closingBy(client);
    this.closing.set(sessionId, { since, ms: finishMs });
    this.setJob(sessionId, { state: 'finishing', since, several: Boolean(several), stuck: false, finishMs, ...(unsure ? { unsure: true, marked: true } : {}) });
    this.schedule(several || unsure ? this.t.resumeMs : this.t.lookEveryMs);
    const early = [...this.early.values()];
    this.early.clear();
    for (const { from, name, payload } of early) {
      // A file that this process lost whole is heard now, not at the next look: until then the call would be said to be saved.
      if (unsure || (name === 'local-recording-failed' && from === client)) this.onEvent(client, name, payload);
    }
  }

  /**
   * A meeting whose file is still to come (after a launch): it is waited for, and sent once a capture process runs.
   * known.unsure: nobody knows whether it left one. The first list that can be read says.
   * known.asked: and the call waits for another recording meanwhile, so it holds nothing up until a file is found.
   */
  expect(sessionId, known = {}) {
    if (this.closed || !sessionId) return;
    const job = this.jobs.get(sessionId);
    if (job) {
      // It was only asked about, and waits for its file now.
      if (job.asked && !known.asked) Object.assign(job, { asked: false, unsure: known.unsure === true, marked: known.unsure === true, since: Date.now() });
      if (known.uploaded && !job.uploaded) this.setJob(sessionId, { uploaded: true }, { quiet: true });
      return;
    }
    // After a launch nobody knows how many files a call left, so the capture process is asked first.
    this.setJob(sessionId, {
      state: 'waiting',
      recordingId: null,
      several: true,
      since: Date.now(),
      ...(known.lengthSec ? { lengthSec: known.lengthSec } : {}),
      ...(known.uploaded ? { uploaded: true } : {}),
      ...(known.unsure ? { unsure: true, marked: true } : {}),
      ...(known.asked ? { asked: true } : {}),
    }, { quiet: true });
    this.schedule(this.t.resumeMs);
  }

  setJob(sessionId, patch, { quiet = false } = {}) {
    const prev = this.jobs.get(sessionId) || null;
    if (prev?.terminal && !patch.terminal) return prev;
    const savedUploaded = !prev && patch.uploaded === undefined && typeof this.d.uploaded === 'function' && this.d.uploaded(sessionId) === true;
    const switched = Boolean(prev && prev.recordingId && Object.prototype.hasOwnProperty.call(patch, 'recordingId') && patch.recordingId !== prev.recordingId);
    const reset = switched ? { percent: null, endsAt: null } : null;
    const job = {
      sessionId, recordingId: null, state: 'waiting', percent: null, endsAt: null, lengthSec: null, partial: null, since: Date.now(),
      ...(savedUploaded ? { uploaded: true } : {}),
      ...(prev || {}),
      ...reset,
      ...patch,
    };
    this.jobs.set(sessionId, job);
    this.moved(job);
    if (!quiet || switched) this.save(sessionId);
    this.tellFinishing();
    return job;
  }

  // ---- what an update waits for

  /**
   * Notes a file's progress: a later stage than it had, once each, or a higher percent than the last report. A lower
   * percent is an upload that started again: counted from there. 'retrying' is no stage.
   */
  moved(job, percent = null) {
    let move = this.moves.get(job.sessionId);
    if (!move) {
      this.moves.set(job.sessionId, move = { idle: 0, files: new Map() });
      this.countStall();
    }
    const id = job.recordingId || '';
    if (id && !move.files.has(id) && move.files.has('')) {
      move.files.set(id, move.files.get('')); // the same file, named now
      move.files.delete('');
    }
    const file = move.files.get(id) || { stage: -1, percent: null };
    const stage = job.uploaded ? 3 : { finishing: 0, waiting: 1, sending: 2 }[job.state] ?? -1;
    if (stage > file.stage) {
      file.stage = stage;
      move.idle = 0;
    }
    if (percent !== null) {
      if (file.percent !== null && percent > file.percent) move.idle = 0;
      file.percent = percent;
    }
    move.files.set(id, file);
  }

  countStall() {
    if (this.stallTimer || this.closed) return;
    let last = performance.now();
    this.stallTimer = setInterval(() => {
      const now = performance.now();
      this.stalled(now - last);
      last = now;
    }, this.t.stallEveryMs);
    this.stallTimer.unref?.();
  }

  stalled(ms) {
    for (const move of this.moves.values()) move.idle += Math.min(ms, 2 * this.t.stallEveryMs);
    this.tell('onHold');
  }

  stopStall() {
    clearInterval(this.stallTimer);
    this.stallTimer = null;
  }

  /** Whether the capture program is sending this file, as far as Call.md knows: a token it may have taken counts. */
  isSending(job) {
    if (job.terminal) return false;
    if (job.state === 'sending' || job.state === 'retrying') return true;
    const given = this.given.get(job.recordingId);
    return Boolean(given && given.client === this.sender());
  }

  /** Whether a file cut off now could not go on after a relaunch: a new capture process needs another token. Not known counts as yes. */
  onLastToken(job) {
    if (!this.cap) return false;
    if (!job.recordingId) return true;
    let taken = this.handed.get(job.recordingId);
    if (taken === undefined) {
      try {
        taken = this.keptCount(job.sessionId, job.recordingId);
      } catch {
        return true;
      }
    }
    return taken > TOKEN_REPLACEMENTS;
  }

  /**
   * Whether a file on its way holds an update. mode 'quit': only one still being closed, within its
   * time (finishing; a new recording can wait longer, startHeld).
   * 'restart' (Restart when done, which nobody watches): also one being sent on its last token until its end is saved,
   * and any other until it made no progress for stallMs or was refused a token with nothing being sent.
   */
  holdsUpdate(mode) {
    if (this.finishing()) return true;
    if (mode !== 'restart') return false;
    return [...this.jobs.values()].some((job) => {
      if (job.asked) return false;
      const { idle } = this.moves.get(job.sessionId);
      const sending = this.isSending(job);
      const last = this.onLastToken(job);
      if (last && (sending || job.terminal)) return true;
      if (job.uploaded) return false; // VideoDB has it: what is left is an export
      if (job.stuck && !sending) return false; // not closed in its time
      if (last && !sending && this.exhausted.has(job.recordingId)) return false;
      return idle < this.t.stallMs;
    });
  }

  tell(name, ...args) {
    try {
      if (this.d[name]) this.d[name](...args);
    } catch (error) {
      this.log('warn', 'recording file: a listener failed', { name, error: String(error) });
    }
  }

  /** Attach before the picker asks for permission: capture can request a token on startup. */
  listingIn(client) {
    this.lister = client;
    this.watch(client);
    client.once('shutdown', () => this.listingOver(client));
    if (this.busy()) this.schedule(0);
  }

  listingOver(client) {
    if (this.lister !== client) return;
    this.lister = null;
    if (this.closed || !this.busy()) return;
    this.waitForSender();
    this.schedule(this.t.resumeMs);
  }

  /** The capture process that can send now. */
  sender() {
    return this.recording || this.kept || this.lister;
  }

  bySessionOrId(sessionId, recordingId) {
    if (sessionId && this.jobs.has(sessionId)) return this.jobs.get(sessionId);
    if (recordingId) for (const job of this.jobs.values()) if (job.recordingId === recordingId) return job;
    return null;
  }

  /** Whether a file is one of ours: a job we wait for, or a capture session of one of this app's meetings. */
  ours(sessionId, recordingId) {
    if (this.bySessionOrId(sessionId, recordingId)) return true;
    return Boolean(sessionId && this.d.knows && this.d.knows(sessionId));
  }

  onEvent(client, name, payload) {
    if (this.closed) return;
    if (name === 'recording-token-error' && !this.cap) return; // not something a 0.3.9 program says: not acted on
    const p = payload && typeof payload === 'object' ? payload : {};
    const sessionId = str(p.sessionId);
    const recordingId = str(p.recordingId);
    if (!this.ours(sessionId, recordingId)) return; // another app's file
    const known = this.bySessionOrId(sessionId, recordingId);
    const id = known ? known.sessionId : sessionId;
    if (name === 'local-recording-ready' || name === 'local-recording-failed') this.heard += 1;
    // The call's recording has arrived, and another of its files was still open: only whether that one is closed matters now.
    if (id && (!known || known.terminal) && this.closing.has(id) && name !== 'processing-complete') {
      this.lookAgain(client);
      return;
    }
    if (!id || (known?.terminal && name !== 'processing-complete')) return;
    // The call that is recording now: its files wait until it has stopped (see the rules above).
    const names = name === 'local-recording-ready' || name === 'recording-token-needed'; // there is a file for this session
    if (id === this.live) {
      const lost = name === 'local-recording-failed' && p.retained === false; // said as the capture stops, a moment before keep()
      if (names || lost) this.early.set(`${name} ${recordingId}`, { from: client, name, payload });
      return;
    }
    // Also a rejected token names a file. A call without a job, or only asked about, may take it (true), may never (false: no
    // job), or can't be told now (null: asked about for a while, which holds nothing up).
    if ((names || name === 'recording-token-error') && (!known || known.asked)) {
      const taken = this.found(id);
      if (taken === false && known) this.drop(id);
      if (taken === null && known) this.lookAgain(client);
      if (taken === null && !known) this.expect(id, { unsure: true, asked: true });
      if (!taken) return;
    } else if (names) this.found(id);
    // A file that got every token it may keeps asking, maybe: not answered, and not logged again.
    if (recordingId && this.exhausted.has(recordingId) && (name === 'recording-token-needed' || name === 'recording-token-error')) return;
    // A meeting with several files follows one of them (look chooses): the others say nothing here.
    const other = Boolean(known && known.several && known.recordingId && recordingId && known.recordingId !== recordingId);
    // A call's only file is closed once it is ready, lost or on its way. With several, one of them says nothing about the
    // others: only the list does (runLook).
    if (known && !known.several && name !== 'recording-token-needed' && name !== 'recording-token-error') {
      this.closing.delete(id);
      this.unlisted.delete(id);
    }
    const still = known && known.state === 'finishing' ? 'finishing' : 'waiting'; // for one of several, until the list was read
    switch (name) {
      case 'local-recording-ready': {
        const partial = p.partial === true ? str(p.partialReason) || 'stopped_early' : null;
        if (known && known.several) {
          // Which file to send is chosen from the list.
          this.setJob(id, { state: still, stuck: false });
          this.lookAgain(client);
        } else this.setJob(id, { recordingId, state: 'waiting', lengthSec: num(p.durationSeconds), partial });
        this.log('info', 'recording file: closed and ready to send', { partial: Boolean(partial) });
        break;
      }
      case 'recording-token-error':
        // Capture 0.3.10: VideoDB rejected the same token twice, so the capture program stopped refreshing it by itself
        // and waits for a fresh one: the same hand-over as when it asks, counted against the file's one cap (relay).
        if (other) break;
        if (known && known.recordingId && (!recordingId || recordingId === known.recordingId)) {
          // The file this meeting follows (also after a launch, when the list had to choose it): it gets the token itself.
          this.log('info', 'recording file: the token was rejected, handing over a new one');
          this.relay(client, id, { asked: true }).catch((error) => this.log('warn', 'recording file: could not hand over a token', { error: String(error) }));
          break;
        }
      // Not followed yet: the list says which file this meeting sends, as for a token the capture program asks for.
      case 'recording-token-needed':
        if (!known || known.several) {
          // Not followed yet, or one of several: the list says which file this meeting sends.
          if (!known) this.setJob(id, { several: true }, { quiet: true });
          this.look(client).catch(() => {});
          break;
        }
        if (recordingId && !known.recordingId) this.setJob(id, { recordingId }, { quiet: true });
        this.relay(client, id, { asked: true }).catch((error) => this.log('warn', 'recording file: could not hand over a token', { error: String(error) }));
        break;
      case 'processing-progress': {
        if (other) break;
        const percent = num(p.percent);
        // Capture 0.3.4's estimate of the time left, kept as the moment it should be done (null: no estimate).
        const eta = num(p.etaSeconds);
        const endsAt = eta !== null && eta >= 0 ? Date.now() + eta * 1000 : null;
        const shownBefore = known ? shownPercent(known) : null;
        const job = this.setJob(id, { recordingId: recordingId || (known && known.recordingId), state: 'sending', percent, endsAt }, { quiet: true });
        this.moved(job, percent);
        // Told whenever the job enters sending or what the surfaces show changes (42 -> 44, or 99.6 rounding to none).
        const shownNow = shownPercent(job);
        if (!known || known.state !== 'sending' || shownBefore !== shownNow) this.save(id);
        break;
      }
      case 'processing-complete': {
        const record = resultOf(p.result);
        if (!record) {
          this.log('warn', 'recording file: delivered, but VideoDB named no video');
          this.finish(id, 'onFailed', 'delivery_failed');
          break;
        }
        this.log('info', 'recording file: VideoDB has it');
        this.finish(id, 'onReady', { ...record, length_sec: known ? known.lengthSec : null, partial: known ? known.partial : null, recording_id: recordingId || (known && known.recordingId) || null });
        if (this.closing.has(id)) this.lookAgain(client); // another file of this meeting may still be open
        break;
      }
      case 'recording-relay-failed':
        if (other) break;
        if (p.retrying !== true) this.given.delete(recordingId || known?.recordingId); // it stopped sending
        if (p.retrying === true) {
          this.setJob(id, { state: 'retrying' });
          this.log('info', 'recording file: not delivered yet, the capture program keeps trying');
        } else if (p.retryable === true) {
          // It gave up for now. A new token starts it again (look).
          this.setJob(id, { state: 'waiting' });
          this.log('warn', 'recording file: the capture program stopped trying for now');
        } else if (this.cap && known && known.several) {
          // Final for this file, but the meeting left others: the list picks the next one before the call is given up.
          this.log('warn', 'recording file: could not be delivered, looking at the meeting\'s other files');
          const gone = this.dead.get(id) || new Set();
          gone.add(recordingId || known.recordingId);
          this.dead.set(id, gone);
          this.setJob(id, { recordingId: null, state: still });
          this.lookAgain(client);
        } else {
          this.log('warn', 'recording file: could not be delivered');
          this.finish(id, 'onFailed', 'delivery_failed');
        }
        break;
      case 'local-recording-failed':
        if (known && known.several) {
          // Another file of this meeting may still be fine: the list decides.
          this.setJob(id, { recordingId: null, state: still, stuck: false }, { quiet: true });
          this.lookAgain(client);
          break;
        }
        this.log('warn', 'recording file: could not be closed');
        this.finish(id, 'onFailed', 'file_failed');
        break;
      default:
        break;
    }
  }

  /** Keep the verdict and clear the meter until the host has committed it. A late success beats a failure. */
  finish(sessionId, name, value) {
    const job = this.jobs.get(sessionId);
    if (job?.terminal && (job.terminal.name === 'onReady' || name !== 'onReady')) return;
    this.unlisted.delete(sessionId);
    this.setJob(sessionId, { terminal: { name, value }, percent: null, endsAt: null }, { quiet: true });
    this.save(sessionId);
  }

  retrySave(sessionId, attempt) {
    if (this.closed) return;
    clearTimeout(this.saves.get(sessionId));
    const timer = setTimeout(() => this.save(sessionId, attempt + 1), Math.min(1000, 25 * 2 ** attempt));
    timer.unref?.();
    this.saves.set(sessionId, timer);
  }

  /** A newer update replaces the timer. Retry progress five times and final results until shutdown. */
  save(sessionId, attempt = 0) {
    clearTimeout(this.saves.get(sessionId));
    this.saves.delete(sessionId);
    const job = this.jobs.get(sessionId);
    if (!job || this.closed) return;
    let saved = false;
    try {
      const { name, value } = job.terminal || { name: 'onState', value: { ...job } };
      saved = this.d[name]?.(sessionId, value) !== false;
    } catch (error) {
      if (!attempt) this.log('warn', 'recording file: could not save delivery', { error: String(error) });
    }
    if (saved && job.terminal) this.drop(sessionId);
    else if (!saved && (job.terminal || attempt < 5)) this.retrySave(sessionId, attempt);
    if (!attempt || (saved && job.terminal)) this.tell('publish');
  }

  drop(sessionId) {
    const job = this.jobs.get(sessionId);
    if (job && job.recordingId) {
      this.asked.delete(job.recordingId);
      this.handed.delete(job.recordingId);
      this.given.delete(job.recordingId);
    }
    this.jobs.delete(sessionId);
    this.moves.delete(sessionId);
    if (!this.jobs.size) this.stopStall();
    this.dead.delete(sessionId);
    this.unread.delete(sessionId);
    this.unlisted.delete(sessionId);
    this.tellFinishing();
    this.release().catch(() => {});
  }

  /** A call is no longer asked about: until a capture process names its file, or the next launch. */
  stopAsking(sessionId, reason = null) {
    this.tell('onLeft', sessionId, reason);
    this.drop(sessionId);
  }

  /** The asking ends in time, whatever the answer: a little later while the call's own request to VideoDB runs. */
  endAsking() {
    for (const job of [...this.jobs.values()]) {
      const over = job.asked ? Date.now() - job.since - this.finishBudget(job) : -1;
      if (over < 0 || (over < this.t.askMoreMs && this.d.answering?.(job.sessionId))) continue;
      this.stopAsking(job.sessionId);
    }
  }

  /**
   * How many tokens the capture program took for this file, over every launch (kept on disk when the host gives d.tokens),
   * or null when the kept count could not be read just now: then nothing is handed over until it can be.
   */
  handedOf(sessionId, recordingId) {
    if (!this.handed.has(recordingId)) {
      let n = 0;
      try {
        n = this.keptCount(sessionId, recordingId);
      } catch (error) {
        if (!this.unsure.has(recordingId)) {
          this.unsure.add(recordingId);
          this.log('warn', 'recording file: could not read how many tokens it took, waiting', { error: String((error && error.message) || error) });
        }
        return null;
      }
      this.unsure.delete(recordingId);
      this.handed.set(recordingId, n);
    }
    return this.handed.get(recordingId);
  }

  /** The count on disk. Throws when it cannot be read just now. */
  keptCount(sessionId, recordingId) {
    const kept = this.d.tokens ? this.d.tokens.read(sessionId, recordingId) : undefined;
    // Only a key that was never written is zero. Anything else that is not a count (a word, a negative or fractional
    // number, null) is damage, and damage counts as every token spent: it can never extend the budget.
    return kept === undefined ? 0 : Number.isSafeInteger(kept) && kept >= 0 ? kept : TOKEN_REPLACEMENTS + 1;
  }

  /** Writes a count. Returns whether it is on disk; one that could not be written is kept to be written again later. */
  keepCount(sessionId, recordingId, n, { retry = true } = {}) {
    if (!this.d.tokens) return true;
    try {
      this.d.tokens.write(sessionId, recordingId, n);
      this.dirty.delete(recordingId);
      return true;
    } catch (error) {
      if (retry) this.dirty.set(recordingId, { sessionId, n });
      this.log('info', 'recording file: could not keep how many tokens it took, will try again', { error: String((error && error.message) || error) });
      return false;
    }
  }

  flushCounts() {
    for (const [recordingId, { sessionId, n }] of [...this.dirty]) this.keepCount(sessionId, recordingId, n);
  }

  /**
   * Hands the capture process a fresh token for one file. asked: the capture
   * program asked for it, so it gets one now; otherwise the same process gets
   * one for the same file at most every tokenEveryMs. Signed out, or VideoDB
   * not reachable: tried again later.
   */
  relay(client, sessionId, opts = {}) {
    const job = this.jobs.get(sessionId);
    if (!this.cap || !job || !job.recordingId) return this.relayNow(client, sessionId, opts);
    // One hand-over at a time per file (capture 0.3.10): the next one is decided only once this one has settled, so two
    // acknowledgements still on their way can never take the file past its budget.
    const key = job.recordingId;
    const run = (this.handing.get(key) || Promise.resolve()).catch(() => {}).then(() => this.relayNow(client, sessionId, opts));
    this.handing.set(key, run);
    run.finally(() => {
      if (this.handing.get(key) === run) this.handing.delete(key);
    }).catch(() => {});
    return run;
  }

  async relayNow(client, sessionId, { asked = false } = {}) {
    const job = this.jobs.get(sessionId);
    if (!job || job.terminal || !job.recordingId || !client || this.closed) return false;
    const handedBefore = this.cap ? this.handedOf(sessionId, job.recordingId) : 0;
    if (handedBefore === null) {
      // The kept count is not readable now (the disk is busy): not guessed at, so nothing is handed over until it is.
      this.schedule(this.t.lookEveryMs);
      return false;
    }
    if (this.cap && handedBefore > TOKEN_REPLACEMENTS) {
      // The capture program took this file's first token and every replacement. None is sent, whoever asks, and the call
      // stays as it is (processing): a file that was only slow is never failed here. It ends only when the capture program
      // itself says the file is final (recording-relay-failed with retryable false, or its failed listing).
      if (!this.exhausted.has(job.recordingId)) {
        this.exhausted.add(job.recordingId);
        this.log('warn', 'recording file: no more tokens for it, waiting for the capture program');
      }
      return false;
    }
    const last = this.asked.get(job.recordingId);
    if (!asked && last && last.client === client && Date.now() - last.at < this.t.tokenEveryMs) return false;
    const request = { at: Date.now(), client };
    this.asked.set(job.recordingId, request);
    const current = () => !this.closed && !this.job(sessionId)?.terminal && this.live !== sessionId && this.asked.get(job.recordingId) === request &&
      this.job(sessionId)?.recordingId === job.recordingId && this.sender() === client;
    let token = null;
    try {
      const release = await this.d.token(sessionId, job.recordingId, current);
      if (release && current()) token = release();
    } catch (error) {
      this.log('info', 'recording file: no token for now', { error: String((error && error.message) || error) });
    }
    if (!token) {
      if (this.asked.get(job.recordingId) === request) this.asked.delete(job.recordingId);
      this.schedule(this.t.lookEveryMs);
      return false;
    }
    // The budget is reserved before the command goes, and the command waits for the reservation to be on disk, so a restart
    // can not lose it: a slow answer, or none, can not let a second hand-over take the file past its budget. A write that
    // fails sends nothing and counts nothing (the next try reserves again, so nothing is counted twice). A definite refusal
    // gives the reservation back; a late refusal does too; an answer that never comes keeps it, as the token may have been taken.
    if (this.cap && !this.reserve(sessionId, job.recordingId, +1)) {
      if (this.asked.get(job.recordingId) === request) this.asked.delete(job.recordingId);
      this.schedule(this.t.lookEveryMs);
      return false;
    }
    let sent = null;
    const given = { client, at: ++this.turn };
    this.given.set(job.recordingId, given);
    this.exhausted.delete(job.recordingId); // a refusal belongs to the token before this one
    const notTaken = (answer) => {
      if (this.refused(answer) && this.given.get(job.recordingId) === given) this.given.delete(job.recordingId);
      if (this.cap) this.refundIfRefused(sessionId, job.recordingId, answer);
    };
    try {
      // The token goes to the capture program only, and is never logged. The command goes at once after the checks above
      // (nothing in between waits), as it always did.
      sent = client.binaryManager.sendCommand('relayRecording', { recordingId: job.recordingId, uploadToken: token });
      await withTimeout(sent, this.t.commandMs, 'relayRecording');
      if (current() && this.job(sessionId).state === 'waiting') this.setJob(sessionId, { state: 'sending' });
      this.schedule(this.t.lookEveryMs);
      return true;
    } catch (error) {
      const late = error && error.code === 'timeout';
      // "Already running" and "not finalized" are fine: the capture program is on it, or will ask.
      this.log('info', 'recording file: the token was not taken', { code: codeOf(error) });
      if (late && sent && typeof sent.then === 'function') sent.then(() => {}, notTaken); // the answer may still come
      else notTaken(error);
      this.schedule(this.t.lookEveryMs);
      return false;
    }
  }

  /** A binary's own answer that the token was not taken (as opposed to no answer, or a process that went away). */
  refused(error) {
    const code = codeOf(error);
    return code !== null && code !== 'timeout';
  }

  /**
   * Moves a file's count by one. A reservation (+1) is made only once it is on disk: it returns false, and nothing changes,
   * when it could not be written. A refund (-1) is made in memory at once and written when the disk lets it (the higher
   * count on disk meanwhile can only hold a file back, never give it more).
   */
  reserve(sessionId, recordingId, by) {
    const n = Math.max(0, (this.handed.get(recordingId) ?? 0) + by);
    if (by > 0) {
      if (!this.keepCount(sessionId, recordingId, n, { retry: false })) return false; // not written, so not made: nothing to write later
      this.handed.set(recordingId, n);
      return true;
    }
    this.handed.set(recordingId, n);
    this.keepCount(sessionId, recordingId, n);
    return true;
  }

  refundIfRefused(sessionId, recordingId, error) {
    if (!this.refused(error) || this.closed) return;
    this.reserve(sessionId, recordingId, -1);
  }

  /**
   * Asks the capture process where each file stands, and acts on it: a file
   * that waits gets a token, one VideoDB already has is done, one that failed
   * for good is given up. Events are the fast path; this catches what was
   * missed, what was left from an earlier run, and a call that left several
   * files (the longest is sent, once none of them is still being closed).
   */
  look(client = this.sender()) {
    if (this.looking) return this.looking;
    this.looking = this.runLook(client).finally(() => {
      this.looking = null;
      this.release().catch(() => {}); // a call that is only asked about keeps no process
    });
    return this.looking;
  }

  /** Signed in: a file that could not be listed may be now, and a start is held for it (startHeld). Not at the next look, but at once. */
  signedIn() {
    if (!this.closed && this.unlisted.size) this.lookAgain(this.sender());
  }

  /** After news of a file: a look already under way may go by an older list, so one more follows it. */
  lookAgain(client) {
    const before = this.looking;
    Promise.resolve(before ? before.catch(() => {}).then(() => this.look(client)) : this.look(client)).catch(() => {});
  }

  async runLook(client) {
    if (this.closed || !client || !this.waits()) return null;
    let list;
    let whole; // an answer without a list says nothing about a call that may have a file
    let asked;
    try {
      let heard;
      do {
        asked = ++this.turn;
        heard = this.heard; // a file closed while the list was on its way: that list may still call it open
        const answer = await withTimeout(client.binaryManager.sendCommand('listLocalRecordings', {}), this.t.commandMs, 'listLocalRecordings');
        whole = Boolean(answer && Array.isArray(answer.recordings));
        list = whole ? answer.recordings : [];
      } while (heard !== this.heard && !this.closed);
    } catch (error) {
      const code = codeOf(error);
      this.log('info', 'recording file: could not list', { code });
      this.giveWay(client);
      for (const job of [...this.jobs.values()]) {
        if (job.terminal) continue;
        if (code === 'UNKNOWN_COMMAND' && job.asked) this.stopAsking(job.sessionId, 'no_file');
        else if (code === 'UNKNOWN_COMMAND' && job.unsure) this.noFile(job); // a program that writes no files
        // A call's only file, closed: it needs no list to be sent.
        else if (!job.several && job.recordingId && job.state === 'waiting' && !job.stuck) await this.relay(client, job.sessionId);
      }
      return null;
    }
    const bySession = new Map();
    for (const entry of list) {
      const e = entry && typeof entry === 'object' ? entry : {};
      const sessionId = str(e.sessionId);
      if (!sessionId || !str(e.recordingId) || !(this.jobs.has(sessionId) || this.closing.has(sessionId)) || sessionId === this.live) continue;
      bySession.set(sessionId, [...(bySession.get(sessionId) || []), e]);
    }
    this.flushCounts();
    // Every meeting first: a start waits for all of them.
    this.noteListed(client, bySession);
    for (const [sessionId, listed] of bySession) {
      const job = this.jobs.get(sessionId);
      if (!job || job.terminal) continue;
      const found = this.found(sessionId, listed);
      if (job.asked) {
        if (found === false) this.stopAsking(sessionId, 'no'); // its recording comes another way, if at all
        continue;
      }
      for (const { recordingId } of listed) if (this.given.get(recordingId)?.at < asked) this.given.delete(recordingId); // this list is newer than its token
      let entries = listed;
      const gone = this.cap ? this.dead.get(sessionId) : null;
      if (gone && gone.size) {
        entries = listed.filter((x) => !gone.has(x.recordingId));
        if (!entries.length) {
          // Every file of the meeting is final: now the call is given up.
          this.log('warn', 'recording file: none of the meeting\'s files can be delivered');
          this.finish(sessionId, 'onFailed', 'delivery_failed');
          continue;
        }
      }
      let e = job.recordingId ? entries.find((x) => x.recordingId === job.recordingId) : null;
      if (!e || job.several) {
        // The file to follow: one VideoDB already has, else the longest, once every file of this meeting is closed.
        const done = entries.find((x) => x.stage === 'complete' && resultOf(x.result));
        const closing = entries.some(isOpen) && (!job.stuck || job.justUp);
        // A file the capture program stopped sending for good (0.3.10: retryable false) is no candidate while another can still go.
        const usable = entries.filter((x) => !isOpen(x) && num(x.durationSeconds) !== null && !(x.stage === 'failed' && (x.recordingId === job.gaveUp || (this.cap && x.retryable === false))));
        const chosen = closing || done ? null : this.choose(sessionId, usable.sort((a, b) => num(b.durationSeconds) - num(a.durationSeconds)));
        e = done || (closing ? entries.find(isOpen) : chosen) || entries.find((x) => !isOpen(x)) || entries[0];
        if (!done && closing) {
          if (this.overdue(client, job)) this.setJob(sessionId, { state: 'waiting', stuck: true, justUp: false });
          else if (job.state !== 'finishing') this.setJob(sessionId, { state: 'finishing' });
          continue;
        }
        if (chosen === undefined) {
          // Closed, but not to be told yet which one goes.
          if (job.state === 'finishing') this.setJob(sessionId, { state: 'waiting' });
          if (this.unread.has(sessionId)) this.schedule(this.t.resumeMs);
          continue;
        }
        if (entries.length > 1 && job.recordingId !== e.recordingId) this.log('info', 'recording file: this meeting left several files, following one', { files: entries.length, longest: !usable.some((x) => num(x.durationSeconds) > num(e.durationSeconds)) });
      }
      const recordingId = str(e.recordingId);
      const stage = String(e.stage || '');
      const partial = e.partial === true ? str(e.partialReason) || 'stopped_early' : null;
      const lengthSec = num(e.durationSeconds) ?? job.lengthSec;
      if (stage === 'complete') {
        const record = resultOf(e.result);
        if (record) this.finish(sessionId, 'onReady', { ...record, length_sec: lengthSec, partial, recording_id: recordingId });
        else this.finish(sessionId, 'onFailed', 'delivery_failed');
        continue;
      }
      if (stage === 'failed') {
        if (!this.d.canSend(sessionId)) {
          if (job.state === 'finishing') this.setJob(sessionId, { state: 'waiting' });
          continue;
        }
        // Capture 0.3.10 stops sending a file after three failures it confirmed, across restarts, and keeps the file:
        // that is final here too (retryable false), with no further token.
        if (this.cap && e.retryable === false && num(e.durationSeconds) !== null) {
          this.log('warn', 'recording file: the capture program stopped sending it for good');
          this.finish(sessionId, 'onFailed', 'delivery_failed');
          continue;
        }
        // Capture 0.3.10 says the file may still go (retryable true): it keeps being watched, token by token within the file's
        // budget, until the capture program itself says final. Never given up here.
        if (this.cap && e.retryable === true && num(e.durationSeconds) !== null) {
          this.setJob(sessionId, { recordingId, lengthSec, partial, state: 'waiting' }, { quiet: true });
          await this.relay(client, sessionId);
          continue;
        }
        // Failed with a file (no word on whether it may go on): a new token starts the sending again, once. Without a file, it is gone.
        if (num(e.durationSeconds) !== null && job.gaveUp !== recordingId) {
          this.setJob(sessionId, { recordingId, lengthSec, partial, state: 'waiting' }, { quiet: true });
          if (await this.relay(client, sessionId) && this.job(sessionId)?.recordingId === recordingId) {
            this.setJob(sessionId, { gaveUp: recordingId }, { quiet: true });
          }
        } else this.finish(sessionId, 'onFailed', num(e.durationSeconds) === null ? 'file_failed' : 'delivery_failed');
        continue;
      }
      if (isOpen(e)) {
        if (job.stuck && !job.justUp) continue; // given up on in this process (above)
        if (this.overdue(client, job)) this.setJob(sessionId, { recordingId, state: 'waiting', stuck: true, justUp: false });
        else if (job.state !== 'finishing') this.setJob(sessionId, { recordingId, state: 'finishing' });
        continue;
      }
      const state = STAGE_STATE[stage] || (job.state === 'finishing' ? 'waiting' : job.state);
      const moved = state !== job.state && !(job.state === 'retrying' && state === 'sending');
      // Both phases use the same native progress meter. Tell the page once when the file arrives.
      const uploaded = !job.uploaded && (stage === 'uploaded' || stage === 'processing');
      this.setJob(sessionId, { recordingId, lengthSec, partial, stuck: false, justUp: false, ...(moved ? { state } : {}), ...(uploaded ? { uploaded: true } : {}) }, { quiet: !moved && !uploaded });
      // A token when the file waits for one, and once for a capture process that never got one for it
      // (a new process takes a file up only when it is handed a token).
      const last = this.asked.get(recordingId);
      if (stage === 'awaiting_token' || !last || last.client !== client) await this.relay(client, sessionId);
    }
    // A meeting the capture program lists nothing for, long after its call: there is no file to wait for.
    for (const job of [...this.jobs.values()]) {
      if (job.terminal || bySession.has(job.sessionId) || job.sessionId === this.live) continue;
      if (job.asked) {
        if (whole) this.stopAsking(job.sessionId, 'no_file'); // nothing left to ask, whether it may take a file or not
        continue;
      }
      if (job.unsure) {
        if (!whole) continue;
        const may = this.d.canSend(job.sessionId) || (this.d.mayClaim ? this.d.mayClaim(job.sessionId) : null);
        if (may === false) this.drop(job.sessionId); // its recording comes another way
        else if (may) this.noFile(job);
        if (may !== null) continue;
      }
      if (!this.d.canSend(job.sessionId)) {
        this.giveWay(client, [job.sessionId]); // signed out: not given up, but it holds up no recording either
        continue;
      }
      if (Date.now() - job.since > this.finishBudget(job)) {
        this.log('warn', 'recording file: the capture program has no file for this meeting');
        this.closing.delete(job.sessionId);
        this.finish(job.sessionId, 'onFailed', 'file_missing');
      }
    }
    this.giveWay(client, [...this.closing.keys()].filter((id) => !this.jobs.has(id) && !bySession.has(id)));
    return list;
  }

  /**
   * Which of a call's files to send, from the longest to the shortest: the longest, unless nothing was recorded in it
   * (d.sound says false) and another one is known to have sound. A file that ever got a token is kept, also after a
   * relaunch: two would reach VideoDB otherwise. Undefined: it can't be told now, so the next look chooses.
   */
  choose(sessionId, files) {
    const longest = files[0] || null;
    if (files.length < 2) return longest;
    const counts = files.map((x) => this.handedOf(sessionId, x.recordingId));
    if (counts.includes(null)) return undefined;
    const kept = files.find((x, i) => counts[i] > 0 || this.asked.has(x.recordingId) || SENDING.has(x.stage));
    if (kept) return kept;
    const sound = this.d.sound ? this.d.sound(sessionId) : null;
    if (sound === undefined) {
      if (!this.unread.has(sessionId)) this.unread.set(sessionId, Date.now());
      if (Date.now() - this.unread.get(sessionId) < this.t.logWaitMs) return undefined;
      this.log('warn', "recording file: the call's log could not be read, sending the longest file");
    }
    this.unread.delete(sessionId);
    if (!sound || sound.get(longest.recordingId) !== false) return longest;
    return files.find((x) => sound.get(x.recordingId) === true) || longest;
  }

  /**
   * There is a file for this session: the capture program named it. No list without it counts against that any more.
   * files: what the list says of them. Without it an event named one, which says nothing about whether it can be sent.
   */
  found(sessionId, files = null) {
    const job = this.jobs.get(sessionId);
    if (job) job.unsure = false;
    if (!job?.marked && this.d.canSend(sessionId)) return true;
    const claimed = this.d.claim ? this.d.claim(sessionId, !files ? 'named' : files.some(canGo) ? 'ready' : files.some(isOpen) ? 'open' : 'lost') : null;
    if (claimed && job) job.marked = job.asked = false;
    return claimed;
  }

  /** Nobody knew whether this call left a file, and it did not. */
  noFile(job) {
    this.log('info', 'recording file: this call left none');
    this.closing.delete(job.sessionId);
    this.finish(job.sessionId, 'onFailed', 'no_file');
  }

  /** Something is left to ask the capture process about: a file on its way, or one still being closed. */
  waits() {
    return this.jobs.size > 0 || this.finishing();
  }

  schedule(ms) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.waits()) return;
      const go = this.sender() ? this.look() : this.resume();
      Promise.resolve(go)
        .catch((error) => this.log('warn', 'recording file: a look failed', { error: String(error) }))
        .finally(() => {
          this.endAsking();
          if (this.waits() && !this.timer) this.schedule(this.t.lookEveryMs);
        });
    }, ms);
    if (this.timer.unref) this.timer.unref();
  }

  /**
   * Files are waiting and no capture process runs (after a launch, or the
   * kept one ended): starts one only for sending. It asks for no permission
   * and records nothing.
   */
  async resume() {
    if (this.closed || !this.jobs.size || this.sender() || !this.d.open) return false;
    // It kept ending, or would not start: the next recording's process takes the files up, or the next launch.
    if (this.restarts > RESTARTS) return false;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      // Only one capture process at a time: the last one may still be ending.
      if (this.releasing) {
        await this.releasing;
        if (this.closed || this.sender()) return false;
      }
      let client = null;
      try {
        client = await this.d.open();
      } catch (error) {
        // Another VideoDB recorder may be running (only one may), or the capture program is not installed.
        this.restarts += 1;
        this.log('info', 'recording file: no capture process for sending now', { error: String((error && error.message) || error) });
      }
      if (!client) return false;
      if (this.closed || this.sender()) {
        await this.end(client);
        return false;
      }
      this.watch(client);
      this.kept = client;
      this.keptSince = Date.now();
      client.on('shutdown', () => this.onExit(client));
      this.log('info', 'recording file: a capture process runs to send what is waiting', { files: this.jobs.size });
      await this.look(client);
      return true;
    })().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  waitForSender() {
    for (const job of this.jobs.values()) if (job.state !== 'waiting') this.setJob(job.sessionId, { state: 'waiting' });
  }

  /** The kept process ended by itself: what waits is taken up again in a while, a few times per launch. */
  onExit(client) {
    if (this.kept !== client) return;
    this.kept = null;
    this.tell('onUnheard');
    if (!this.closed) this.tellFinishing();
    if (this.closed || !this.jobs.size) return;
    this.waitForSender();
    // The capture program ends itself after a long quiet time. That is not a failure, so the count starts over.
    if (Date.now() - this.keptSince >= this.t.healthyMs) this.restarts = 0;
    this.restarts += 1;
    if (this.restarts > RESTARTS) {
      this.log('warn', 'recording file: the capture process keeps ending; the next recording or launch takes it up');
      return;
    }
    this.log('info', 'recording file: the capture process ended, starting it again in a while');
    this.schedule(this.t.restartMs);
  }

  async end(client) {
    try {
      // The file is with VideoDB: nothing for the SDK to wait for (it would wait for every recording it knows of).
      await withTimeout(Promise.resolve().then(() => client.shutdown({ waitForProcessing: false })), this.t.shutdownMs, 'shutdown');
    } catch (error) {
      this.log('info', 'recording file: the capture process did not end by itself', { error: String((error && error.message) || error) });
      try {
        if (client.binaryManager && typeof client.binaryManager.kill === 'function') client.binaryManager.kill();
      } catch {
        // already gone
      }
    }
  }

  /** Ends the kept process when nothing is left to send or to close. Calls that are only asked about wait for the next one. */
  async release() {
    if (this.busy() || !this.kept || this.finishing()) return;
    if (this.looking && this.jobs.size) return; // it is being asked about them now
    const client = this.kept;
    this.kept = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.releasing = this.end(client);
    if (this.waits()) this.schedule(this.t.lookEveryMs);
    try {
      await this.releasing;
    } finally {
      this.releasing = null;
    }
  }

  /**
   * A recording is about to start: the kept one ends first, because only one may run. What it was
   * sending goes on in the new one. Never while a file is being closed:
   * finishing() says so, and the caller waits.
   */
  async makeWay() {
    if (this.releasing) await this.releasing;
    if (this.opening) await this.opening.catch(() => {});
    const client = this.kept;
    if (!client) return;
    this.kept = null;
    for (const job of this.jobs.values()) if (job.state !== 'waiting' && job.state !== 'finishing') this.setJob(job.sessionId, { state: 'waiting' }, { quiet: true });
    this.asked.clear();
    await this.end(client);
  }

  /**
   * Call.md closes. A file that is being closed gets a moment to finish
   * (waitMs); then the kept process ends. What was not delivered is sent the
   * next time Call.md opens: the capture program keeps the file until then.
   */
  async shutdown({ waitMs = 0 } = {}) {
    const until = Date.now() + waitMs;
    while (this.finishing() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
    this.closed = true;
    this.stopStall();
    for (const timer of this.saves.values()) clearTimeout(timer);
    this.saves.clear();
    clearTimeout(this.timer);
    this.timer = null;
    if (this.opening) await this.opening.catch(() => {});
    const client = this.kept;
    this.kept = null;
    if (client) await this.end(client);
  }
}

module.exports = { Delivery, EVENTS, TIMING, STAGE_STATE, resultOf, codeOf };
