'use strict';

const { meetingSignal } = require('./meeting');
const { deadline } = require('./deadline');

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
  lookEveryMs: 30_000, // while a file is on its way, the capture process is asked where it stands this often
  tokenEveryMs: 20_000, // the same file gets a new token at most this often, unless the capture program asks
  shutdownMs: 3_000, // then the kept process is killed
  resumeMs: 2_000, // after a launch, files that wait are taken up this soon
  restartMs: 60_000, // a kept process that ended by itself is started again after this
  healthyMs: 10 * 60_000, // one that ran this long before it ended was not failing: the count of tries starts over
});
const RESTARTS = 3; // at most this often per launch
// One cap for every way a file gets a token again (it asks, VideoDB rejects the token, a new capture process asks, a look finds it
// waiting): the first token plus this many replacements. It is kept on disk, so a relaunch does not start the count again.
const TOKEN_REPLACEMENTS = 3;

/** Stages the capture program lists for a file, as job states. */
const STAGE_STATE = Object.freeze({ recording: 'finishing', finalizing: 'finishing', awaiting_token: 'waiting', uploading: 'sending', uploaded: 'sending', processing: 'sending' });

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

/** What a file became at VideoDB, from the capture program's result: { video_id, player_url, stream_url }, or null without a video. */
function resultOf(result) {
  const r = result && typeof result === 'object' ? result : {};
  const videoId = str(r.videoId) || str(r.video_id);
  if (!videoId) return null;
  return { video_id: videoId, player_url: str(r.playerUrl) || str(r.player_url), stream_url: str(r.streamUrl) || str(r.stream_url) };
}

class Delivery {
  /**
   * deps:
   *   log(level, msg, extra)
   *   token(sessionId, recordingId, current) -> a function releasing a token only while its login and job still match
   *   canSend(sessionId)   -> whether the active account owns the pending file
   *   knows(sessionId)     -> boolean: whether that capture session is one of this app's meetings. Files of other
   *                           apps that use the same capture program are left alone.
   *   onState(sessionId, job)      a file moved on: for the review page and the menu
   *   onReady(sessionId, record)   VideoDB has it: { video_id, player_url, stream_url, length_sec, partial }
   *   onFailed(sessionId, reason)  it will not come: 'file_failed' (the file could not be closed) or 'delivery_failed'
   *   open()               -> Promise<client|null>: a capture process only for sending (after a launch); null when it cannot start now
   *   timing
   */
  constructor(deps) {
    this.d = deps;
    this.t = { ...TIMING, ...(deps.timing || {}) };
    this.jobs = new Map(); // session id -> job
    this.watched = new WeakSet();
    this.kept = null; // the capture process kept alive only for sending
    this.keptSince = 0;
    this.lister = null; // a picker can discover an earlier file when it starts
    this.recording = null; // the capture process of the recording that runs now
    this.live = null; // and its capture session: its files get no token until it stopped
    this.asked = new Map(); // recording id -> { at, client }: when it last got a token, and from which capture process
    this.exhausted = new Set(); // recording ids that got every token they may: the capture program's asks for them are not answered
    this.handed = new Map(); // recording id -> how many tokens the capture program took for it (kept by d.tokens, when given)
    this.looking = null; // the look under way: one at a time
    this.timer = null;
    this.restarts = 0;
    this.opening = null;
    this.releasing = null;
    this.closed = false;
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
    return this.jobs.size > 0;
  }

  /** True while the capture program is still closing a file: no other capture process may start yet. */
  finishing() {
    return Boolean(this.kept) && [...this.jobs.values()].some((j) => j.state === 'finishing');
  }

  /** Where one meeting's file stands, or null. */
  job(sessionId) {
    return this.jobs.get(sessionId) || null;
  }

  /** The file that is furthest along, for one line in the menu: { state, percent } or null. */
  summary() {
    const jobs = [...this.jobs.values()];
    if (!jobs.length) return null;
    const order = ['sending', 'retrying', 'waiting', 'finishing'];
    const first = jobs.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))[0];
    const endsAt = first.state === 'sending' && Number.isFinite(first.endsAt) ? first.endsAt : null;
    return { state: first.state, percent: first.percent, ...(endsAt ? { endsAt } : {}), count: jobs.length };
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
   */
  keep(client, sessionId, { several = false, lengthSec = null } = {}) {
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
    this.setJob(sessionId, { state: 'finishing', since: Date.now(), several: Boolean(several), stuck: false, finishMs });
    this.schedule(several ? this.t.resumeMs : this.t.lookEveryMs);
  }

  /** A meeting whose file is still to come (after a launch): it is waited for, and sent once a capture process runs. */
  expect(sessionId, known = {}) {
    if (this.closed || !sessionId || this.jobs.has(sessionId)) return;
    // After a launch nobody knows how many files a call left, so the capture process is asked first.
    this.setJob(sessionId, { state: 'waiting', recordingId: null, several: true, since: Date.now(), ...(known.lengthSec ? { lengthSec: known.lengthSec } : {}) }, { quiet: true });
    this.schedule(this.t.resumeMs);
  }

  setJob(sessionId, patch, { quiet = false } = {}) {
    const job = { sessionId, recordingId: null, state: 'waiting', percent: null, lengthSec: null, partial: null, since: Date.now(), ...(this.jobs.get(sessionId) || {}), ...patch };
    this.jobs.set(sessionId, job);
    if (!quiet) this.tell('onState', sessionId, { ...job });
    return job;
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
    const p = payload && typeof payload === 'object' ? payload : {};
    const sessionId = str(p.sessionId);
    const recordingId = str(p.recordingId);
    if (!this.ours(sessionId, recordingId)) return; // another app's file
    const known = this.bySessionOrId(sessionId, recordingId);
    const id = known ? known.sessionId : sessionId;
    if (!id) return;
    // The call that is recording now: its files wait until it has stopped (see the rules above).
    if (id === this.live) return;
    // A file that got every token it may keeps asking, maybe: said once, not again.
    if (recordingId && this.exhausted.has(recordingId) && (name === 'recording-token-needed' || name === 'recording-token-error')) return;
    // A meeting with several files follows one of them (look chooses): the others say nothing here.
    const other = Boolean(known && known.several && known.recordingId && recordingId && known.recordingId !== recordingId);
    switch (name) {
      case 'local-recording-ready': {
        const partial = p.partial === true ? str(p.partialReason) || 'stopped_early' : null;
        if (known && known.several) {
          // Which file to send is chosen from the list.
          this.setJob(id, { state: 'waiting', stuck: false });
          this.look(client).catch(() => {});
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
          this.relay(client, id, { asked: true, waiting: true }).catch((error) => this.log('warn', 'recording file: could not hand over a token', { error: String(error) }));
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
        const before = known ? known.percent : null;
        // Capture 0.3.4's estimate of the time left, kept as the moment it should be done (null: no estimate).
        const eta = num(p.etaSeconds);
        const endsAt = eta !== null && eta >= 0 ? Date.now() + eta * 1000 : null;
        const job = this.setJob(id, { recordingId: recordingId || (known && known.recordingId), state: 'sending', percent, endsAt }, { quiet: true });
        // Only the native progress display needs percentage changes.
        if (!known || known.state !== 'sending' || before === null || percent === null || Math.floor(percent / 5) !== Math.floor(before / 5)) this.tell('onState', id, { ...job });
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
        this.finish(id, 'onReady', { ...record, length_sec: known ? known.lengthSec : null, partial: known ? known.partial : null });
        break;
      }
      case 'recording-relay-failed':
        if (other) break;
        if (p.retrying === true) {
          this.setJob(id, { state: 'retrying' });
          this.log('info', 'recording file: not delivered yet, the capture program keeps trying');
        } else if (p.retryable === true) {
          // It gave up for now. A new token starts it again (look).
          this.setJob(id, { state: 'waiting' });
          this.log('warn', 'recording file: the capture program stopped trying for now');
        } else {
          this.log('warn', 'recording file: could not be delivered');
          this.finish(id, 'onFailed', 'delivery_failed');
        }
        break;
      case 'local-recording-failed':
        if (known && known.several) {
          // Another file of this meeting may still be fine: the list decides.
          this.setJob(id, { state: 'waiting', stuck: false }, { quiet: true });
          this.look(client).catch(() => {});
          break;
        }
        this.log('warn', 'recording file: could not be closed');
        this.finish(id, 'onFailed', 'file_failed');
        break;
      default:
        break;
    }
  }

  /** A file reached its end: the job goes, and the kept process too when it was the last one. */
  finish(sessionId, name, value) {
    const job = this.jobs.get(sessionId);
    if (job && job.recordingId) {
      this.asked.delete(job.recordingId);
      this.handed.delete(job.recordingId);
    }
    this.jobs.delete(sessionId);
    this.tell(name, sessionId, value);
    this.release().catch(() => {});
  }

  /** How many tokens the capture program took for this file, over every launch (kept on disk when the host gives d.tokens). */
  handedOf(sessionId, recordingId) {
    if (!this.handed.has(recordingId)) {
      let n = 0;
      try {
        n = Number(this.d.tokens && this.d.tokens.read(sessionId, recordingId)) || 0;
      } catch (error) {
        this.log('info', 'recording file: could not read how many tokens it took', { error: String((error && error.message) || error) });
      }
      this.handed.set(recordingId, n);
    }
    return this.handed.get(recordingId);
  }

  noteHanded(sessionId, recordingId) {
    const n = this.handedOf(sessionId, recordingId) + 1;
    this.handed.set(recordingId, n);
    try {
      if (this.d.tokens) this.d.tokens.write(sessionId, recordingId, n);
    } catch (error) {
      this.log('info', 'recording file: could not keep how many tokens it took', { error: String((error && error.message) || error) });
    }
  }

  /**
   * Hands the capture process a fresh token for one file. asked: the capture
   * program asked for it, so it gets one now; otherwise the same process gets
   * one for the same file at most every tokenEveryMs. Signed out, or VideoDB
   * not reachable: tried again later.
   */
  async relay(client, sessionId, { asked = false, waiting = false } = {}) {
    const job = this.jobs.get(sessionId);
    if (!job || !job.recordingId || !client || this.closed) return false;
    if (this.handedOf(sessionId, job.recordingId) > TOKEN_REPLACEMENTS) {
      // The capture program took this file's first token and every replacement. None is sent, whoever asks. When it is
      // waiting for one again (it said its token was rejected, or the list says the file waits) the file stays on this
      // computer and the call shows the existing could-not-be-processed state. A bare ask is not proof it still waits
      // (it may come just after a token was taken), so the list decides.
      if (waiting) {
        this.log('warn', 'recording file: no more tokens for it, the capture program could not take it in');
        this.exhausted.add(job.recordingId);
        this.finish(sessionId, 'onFailed', 'delivery_failed');
      } else if (asked) this.look(client).catch(() => {});
      return false;
    }
    const last = this.asked.get(job.recordingId);
    if (!asked && last && last.client === client && Date.now() - last.at < this.t.tokenEveryMs) return false;
    const request = { at: Date.now(), client };
    this.asked.set(job.recordingId, request);
    const current = () => !this.closed && this.live !== sessionId && this.asked.get(job.recordingId) === request &&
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
    try {
      // The token goes to the capture program only, and is never logged.
      await withTimeout(client.binaryManager.sendCommand('relayRecording', { recordingId: job.recordingId, uploadToken: token }), this.t.commandMs, 'relayRecording');
      this.noteHanded(sessionId, job.recordingId);
      if (current() && this.job(sessionId).state === 'waiting') this.setJob(sessionId, { state: 'sending' });
      this.schedule(this.t.lookEveryMs);
      return true;
    } catch (error) {
      // "Already running" and "not finalized" are fine: the capture program is on it, or will ask.
      this.log('info', 'recording file: the token was not taken', { code: codeOf(error) });
      this.schedule(this.t.lookEveryMs);
      return false;
    }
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
    });
    return this.looking;
  }

  async runLook(client) {
    if (this.closed || !client || !this.jobs.size) return null;
    let list;
    try {
      const answer = await withTimeout(client.binaryManager.sendCommand('listLocalRecordings', {}), this.t.commandMs, 'listLocalRecordings');
      list = answer && Array.isArray(answer.recordings) ? answer.recordings : [];
    } catch (error) {
      this.log('info', 'recording file: could not list', { code: codeOf(error) });
      return null;
    }
    const bySession = new Map();
    for (const entry of list) {
      const e = entry && typeof entry === 'object' ? entry : {};
      const sessionId = str(e.sessionId);
      if (!sessionId || !str(e.recordingId) || !this.jobs.has(sessionId) || sessionId === this.live) continue;
      bySession.set(sessionId, [...(bySession.get(sessionId) || []), e]);
    }
    for (const [sessionId, entries] of bySession) {
      const job = this.jobs.get(sessionId);
      if (!job) continue;
      const open = (e) => e.stage === 'recording' || e.stage === 'finalizing';
      let e = job.recordingId ? entries.find((x) => x.recordingId === job.recordingId) : null;
      if (!e || job.several) {
        // The file to follow: one VideoDB already has, else the longest, once every file of this meeting is closed.
        const done = entries.find((x) => x.stage === 'complete' && resultOf(x.result));
        const closing = entries.some(open) && !job.stuck;
        // A file the capture program stopped sending for good (0.3.10: retryable false) is no candidate while another can still go.
        const usable = entries.filter((x) => !open(x) && num(x.durationSeconds) !== null && !(x.stage === 'failed' && (x.recordingId === job.gaveUp || x.retryable === false)));
        const longest = usable.sort((a, b) => num(b.durationSeconds) - num(a.durationSeconds))[0] || null;
        e = done || (closing ? entries.find(open) : longest) || entries.find((x) => !open(x)) || entries[0];
        if (!done && closing) {
          // Being closed for longer than the capture program allows itself: this process will not close it.
          if (client === this.kept && Date.now() - job.since > this.finishBudget(job)) {
            this.log('warn', 'recording file: still not closed, the next capture process takes it up');
            this.setJob(sessionId, { state: 'waiting', stuck: true });
          } else if (job.state !== 'finishing') this.setJob(sessionId, { state: 'finishing' });
          continue;
        }
        if (entries.length > 1 && job.recordingId !== e.recordingId) this.log('info', 'recording file: this meeting left several files, following the longest', { files: entries.length });
      }
      const recordingId = str(e.recordingId);
      const stage = String(e.stage || '');
      const partial = e.partial === true ? str(e.partialReason) || 'stopped_early' : null;
      const lengthSec = num(e.durationSeconds) ?? job.lengthSec;
      if (stage === 'complete') {
        const record = resultOf(e.result);
        if (record) this.finish(sessionId, 'onReady', { ...record, length_sec: lengthSec, partial });
        else this.finish(sessionId, 'onFailed', 'delivery_failed');
        continue;
      }
      if (stage === 'failed') {
        if (!this.d.canSend(sessionId)) continue;
        // Capture 0.3.10 stops sending a file after three failures it confirmed, across restarts, and keeps the file:
        // that is final here too (retryable false), with no further token.
        if (e.retryable === false && num(e.durationSeconds) !== null) {
          this.log('warn', 'recording file: the capture program stopped sending it for good');
          this.finish(sessionId, 'onFailed', 'delivery_failed');
          continue;
        }
        // Failed with a file: a new token starts the sending again, once. Without a file, it is gone.
        if (num(e.durationSeconds) !== null && job.gaveUp !== recordingId) {
          this.setJob(sessionId, { recordingId, lengthSec, partial, state: 'waiting' }, { quiet: true });
          if (await this.relay(client, sessionId, { waiting: true }) && this.job(sessionId)?.recordingId === recordingId) {
            this.setJob(sessionId, { gaveUp: recordingId }, { quiet: true });
          }
        } else this.finish(sessionId, 'onFailed', num(e.durationSeconds) === null ? 'file_failed' : 'delivery_failed');
        continue;
      }
      if (open(e)) {
        if (job.stuck) continue; // given up on in this process (above)
        if (client === this.kept && Date.now() - job.since > this.finishBudget(job)) {
          this.log('warn', 'recording file: still not closed, the next capture process takes it up');
          this.setJob(sessionId, { recordingId, state: 'waiting', stuck: true });
        } else if (job.state !== 'finishing') this.setJob(sessionId, { recordingId, state: 'finishing' });
        continue;
      }
      const state = STAGE_STATE[stage] || job.state;
      const moved = state !== job.state && !(job.state === 'retrying' && state === 'sending');
      // Both phases use the same native progress meter. Tell the page once when the file arrives.
      const uploaded = !job.uploaded && (stage === 'uploaded' || stage === 'processing');
      this.setJob(sessionId, { recordingId, lengthSec, partial, stuck: false, ...(moved ? { state } : {}), ...(uploaded ? { uploaded: true } : {}) }, { quiet: !moved && !uploaded });
      // A token when the file waits for one, and once for a capture process that never got one for it
      // (a new process takes a file up only when it is handed a token).
      const last = this.asked.get(recordingId);
      if (stage === 'awaiting_token' || !last || last.client !== client) await this.relay(client, sessionId, { waiting: stage === 'awaiting_token' });
    }
    // A meeting the capture program lists nothing for, long after its call: there is no file to wait for.
    for (const job of [...this.jobs.values()]) {
      if (bySession.has(job.sessionId) || job.sessionId === this.live || !this.d.canSend(job.sessionId)) continue;
      if (Date.now() - job.since > this.finishBudget(job)) {
        this.log('warn', 'recording file: the capture program has no file for this meeting');
        this.finish(job.sessionId, 'onFailed', 'file_missing');
      }
    }
    return list;
  }

  schedule(ms) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.jobs.size) return;
      const go = this.sender() ? this.look() : this.resume();
      Promise.resolve(go)
        .catch((error) => this.log('warn', 'recording file: a look failed', { error: String(error) }))
        .finally(() => {
          if (this.jobs.size && !this.timer) this.schedule(this.t.lookEveryMs);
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

  /** Ends the kept process when nothing is left to send. */
  async release() {
    if (this.jobs.size || !this.kept) return;
    const client = this.kept;
    this.kept = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.releasing = this.end(client);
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
    clearTimeout(this.timer);
    this.timer = null;
    if (this.opening) await this.opening.catch(() => {});
    const client = this.kept;
    this.kept = null;
    if (client) await this.end(client);
  }
}

module.exports = { Delivery, EVENTS, TIMING, STAGE_STATE, resultOf, codeOf };
