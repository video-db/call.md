'use strict';

/*
 * Notices calls between recordings. Capture 0.3.5 detects another app's call
 * (an app on the microphone for 10 s, or a camera in use) whenever the capture
 * program runs, and Call.md otherwise runs it only to record, list windows or
 * send a file. So while none of those runs, this keeps one capture process
 * that records nothing, only to hear meeting-detected and meeting-ended,
 * for as long as Call.md is open.
 *
 * Only one VideoDB recorder runs per user: it always steps aside first
 * (stop() before Call.md starts another), and when another app holds the
 * recorder (Record.md), it says so once and tries again only now and then, never
 * in a loop and never ending the other app's recorder.
 */

const { meetingSignal } = require('./meeting');
const { withCapturePin, CLIENT_NAME } = require('./capture');
const { deadline } = require('./deadline');

const BUSY_CODES = new Set(['INSTANCE_ALREADY_RUNNING', 'INSTANCE_LOCK_UNAVAILABLE']);

const DEFAULTS = {
  startMs: 30_000, // the capture program must answer this soon
  stopMs: 6_000,
  retryMs: [30_000, 60_000, 5 * 60_000], // after it ended or would not start, then every 5 min
  heldRetryMs: 10 * 60_000, // another app holds the recorder
  refreshMs: 12 * 60 * 60_000, // a fresh process (and token) twice a day
  settleMs: 5_000, // after another capture process ended, before this one starts
  stableMs: 10 * 60_000, // a process that ran this long and ended starts the retry waits afresh
};

const withTimeout = (promise, ms, what) => deadline(promise, ms, `${what} timed out`, { unref: true });

class MeetingWatch {
  /**
   * CaptureClient: the SDK's; apiUrl; token(): a fresh client token, or null; canRun(): whether nothing else
   * needs the capture program now and the person wants calls noticed; onSignal(signal): meeting.js shape.
   */
  constructor({ CaptureClient, apiUrl, token, canRun, onSignal, log = () => {}, timing = {} }) {
    this.CaptureClient = CaptureClient;
    this.apiUrl = apiUrl;
    this.token = token;
    this.canRun = canRun;
    this.onSignal = onSignal;
    this.log = log;
    this.t = { ...DEFAULTS, ...timing };
    this.client = null;
    this.state = 'off'; // off, starting, on, stopping
    this.nextTryAt = 0;
    this.failures = 0;
    this.held = false; // another app holds the recorder
    this.startedAt = 0;
    this.job = null;
  }

  /** Called every few seconds: starts, ends or refreshes the process as things stand. */
  async tick(now = Date.now()) {
    if (this.job) return this.job;
    const want = Boolean(this.canRun());
    if (!want) {
      if (this.client) await this.stop({ reason: 'not wanted now' });
      return;
    }
    if (this.state === 'on' && now - this.startedAt >= this.t.refreshMs) {
      await this.stop({ reason: 'refresh', soon: true });
      return;
    }
    if (this.state === 'off' && now >= this.nextTryAt) await this.start(now);
  }

  async start(now = Date.now()) {
    this.job = this.run(now).finally(() => {
      this.job = null;
    });
    return this.job;
  }

  async run(now) {
    this.state = 'starting';
    let client = null;
    let busy = false;
    try {
      const token = await this.token();
      if (!token || !this.canRun()) throw Object.assign(new Error(token ? 'no longer wanted' : 'no token'), { code: token ? 'unwanted' : 'no_token' });
      client = withCapturePin(new this.CaptureClient({ sessionToken: token, ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}), restartOnError: false, clientName: CLIENT_NAME }));
      this.client = client;
      client.on('error', (e) => {
        if (e && BUSY_CODES.has(e.code)) busy = true;
        else this.log('warn', 'call watch: capture error', { code: (e && e.code) || null });
      });
      client.on('shutdown', () => {
        if (this.client !== client || this.state === 'starting') return; // asked to stop, or the start sees it
        this.client = null;
        this.state = 'off';
        // A process that ran a good while starts the waits afresh; one that keeps ending soon waits longer each time.
        if (Date.now() - this.startedAt >= this.t.stableMs) this.failures = 0;
        if (busy) this.holdOff();
        else this.retryLater('ended by itself');
      });
      for (const [event, kind] of [['meeting-detected', 'detected'], ['meeting-ended', 'ended']]) {
        client.on(event, (e) => {
          if (this.client === client && this.onSignal) this.onSignal(meetingSignal(kind, e));
        });
      }
      const begin = typeof client.ensureInitialized === 'function' ? () => client.ensureInitialized() : () => client.getNotices();
      await withTimeout(Promise.resolve().then(begin), this.t.startMs, 'Starting the capture program');
      if (busy) throw Object.assign(new Error('another app holds the recorder'), { code: 'INSTANCE_ALREADY_RUNNING' });
      if (this.client !== client) return; // stopped while starting
      if (!this.canRun()) {
        await this.stop({ reason: 'no longer wanted' });
        return;
      }
      this.state = 'on';
      this.startedAt = Date.now();
      if (this.held) this.log('info', 'call watch: the recorder is free again');
      this.held = false;
      this.log('info', 'call watch: on');
    } catch (error) {
      const code = (error && error.code) || null;
      if (client) await this.end(client);
      if (this.client === client) this.client = null;
      this.state = 'off';
      if (code === 'unwanted') return;
      if (busy || (code && BUSY_CODES.has(code))) {
        this.holdOff();
        return;
      }
      this.retryLater(code || String((error && error.message) || error).slice(0, 120));
    }
  }

  /** Another app holds the recorder: said once, tried again only now and then. */
  holdOff() {
    if (!this.held) this.log('info', 'call watch: another app holds the VideoDB recorder; calls are not noticed until it lets go');
    this.held = true;
    this.nextTryAt = Date.now() + this.t.heldRetryMs;
  }

  retryLater(why) {
    const wait = this.t.retryMs[Math.min(this.failures, this.t.retryMs.length - 1)];
    this.failures += 1;
    this.nextTryAt = Date.now() + wait;
    this.log('info', 'call watch: off for now', { why, retryInSec: Math.round(wait / 1000) });
  }

  /** Steps aside: another capture process is about to start, Call.md quits, or calls are not wanted. */
  async stop({ reason = 'another capture starts', soon = false } = {}) {
    if (this.job && this.state === 'starting') {
      const starting = this.client;
      this.client = null; // the start sees it was stopped
      if (starting) await this.end(starting);
      await this.job.catch(() => {});
    }
    const client = this.client;
    this.client = null;
    if (!client) {
      // A stop already under way (the tick's, at the click to record): the next capture waits until its process is gone.
      if (this.ending) await this.ending;
      else this.state = 'off';
      return;
    }
    this.state = 'stopping';
    this.ending = this.end(client);
    try {
      await this.ending;
    } finally {
      this.ending = null;
    }
    this.state = 'off';
    this.nextTryAt = Date.now() + (soon ? 0 : this.t.settleMs);
    this.log('info', 'call watch: off', { reason });
  }

  async end(client) {
    try {
      await withTimeout(Promise.resolve().then(() => client.shutdown({ waitForProcessing: false })), this.t.stopMs, 'Ending the capture program');
    } catch {
      try {
        if (client.binaryManager && typeof client.binaryManager.kill === 'function') client.binaryManager.kill();
      } catch {
        // already gone
      }
    }
  }

  /** For Settings and the log: 'on', 'held' (another app has the recorder), or 'off'. */
  status() {
    if (this.state === 'on') return 'on';
    return this.held ? 'held' : 'off';
  }
}

module.exports = { MeetingWatch, DEFAULTS };
