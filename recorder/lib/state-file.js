'use strict';

/**
 * state.json: what Call.md is doing now, for the plugin and the command line while they can't ask it, and the last call
 * for the next launch. It is saved at every click, so a thread of its own (call-thread.js) writes it, and a slow disk
 * holds up neither Mute, Pause nor Stop. One save is under way at a time. The ones that come meanwhile become one, the newest.
 *
 * Until the thread is ready, where none can start, and after it ended by itself, the main thread writes. A slow thread
 * is never given up: a late write of its own could put an old state over a new one.
 */

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { shared } = require('./addon-gate');
const lock = require('./meeting-lock');
const store = require('./store');
const P = require('./paths');

const END_MS = 200; // how long the end of a thread that does nothing is waited for

/** One save, in the thread or here. flush: only done once a power cut can't undo it. */
function write({ file, text, flush }) {
  store.writeFileAtomic(file, text);
  if (!flush) return;
  for (const at of process.platform === 'win32' ? [file] : [file, path.dirname(file)]) {
    const fd = fs.openSync(P.userPath(at), at === file ? 'r+' : 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

const TEMP = /^state\.json\.([1-9]\d*)\.\d+\.tmp$/; // the names writeFileAtomic gives it, with the process that writes

/** Whether that process still runs, so the file may be in use. Before the first save, one with this process's number is an earlier one's. */
function writing(pid) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (error) { return error.code !== 'ESRCH'; }
  return true;
}

/** At launch: a write that was cut off (Quit with a stuck disk, a crash) leaves its temporary file, with the last call's title in it. */
function sweep(dir) {
  try {
    for (const name of fs.readdirSync(P.userPath(dir))) {
      const pid = Number(TEMP.exec(name)?.[1]), file = path.join(dir, name);
      try {
        if (pid && !writing(pid) && fs.lstatSync(P.userPath(file)).isFile()) fs.unlinkSync(P.userPath(file));
      } catch { /* held: the next launch tries again */ }
    }
  } catch { /* no folder yet, or it can't be read */ }
}

class StateFile {
  constructor({ dataDir, file = P.layout(dataDir).state, log = () => {}, test = null }) {
    Object.assign(this, { dataDir, file, log, test });
    this.worker = null; // until its thread has ended
    this.ready = false; // the thread writes
    this.number = 0; // of the newest save
    this.running = null; // { n, text, flush }
    this.waiting = null; // the newest one after it
    this.waiters = []; // { n, resolve }
    this.saved = true; // whether the last save worked
  }

  /** Once per launch. Resolves when it is known who writes. */
  start() {
    sweep(this.dataDir);
    return new Promise((resolve) => {
      try {
        this.worker = new Worker(path.join(__dirname, 'call-thread.js'), {
          workerData: { memory: shared(), dataDir: this.dataDir, addon: false, naming: store.writersRequired(), test: this.test,
            callmdHolder: lock.holder() },
        });
      } catch (error) {
        this.log('warn', 'the state thread did not start, the main thread writes state.json', { error: String(error) });
        return resolve();
      }
      const { worker } = this;
      worker.on('message', ({ ready, n, error }) => {
        if (ready) {
          this.ready = !this.closing;
          worker.unref(); // it never keeps the process open, except for a save
          return resolve();
        }
        if (n !== this.running?.n) return;
        worker.unref();
        this.done(error);
      });
      worker.on('error', (error) => this.log('warn', 'the state thread failed', { error: String(error) }));
      worker.on('exit', () => {
        this.gone();
        resolve();
      });
    });
  }

  /** Keeps the state as it is now. Returns at once, except where the main thread writes. */
  save(value, { flush = false } = {}) {
    if (this.closed) return;
    this.waiting = { n: ++this.number, text: `${JSON.stringify(value, null, 2)}\n`, flush: flush || Boolean(this.waiting?.flush) };
    this.next();
  }

  next() {
    if (this.running || !this.waiting) return;
    this.running = this.waiting;
    this.waiting = null;
    const { n, text, flush } = this.running, job = { file: this.file, text, flush };
    if (this.ready) {
      this.worker.postMessage({ n, name: 'state.json', job });
      this.worker.ref();
      return;
    }
    let failed;
    try { write(job); } catch (error) { failed = error; }
    this.done(failed);
  }

  done(error) {
    const { n } = this.running;
    this.running = null;
    this.saved = !error;
    if (error) this.log('warn', 'state write failed', { error: String(error.message || error) });
    this.waiters = this.waiters.filter((waiter) => waiter.n > n || waiter.resolve(this.saved));
    this.next();
  }

  /** The thread has ended: closed, or by itself. Then the main thread writes what it had, or what is newer. */
  gone() {
    this.worker = null;
    this.ready = false;
    if (this.closing) {
      if (this.busy) this.saved = false; // Quit's time was over
      this.running = this.waiting = null;
      for (const { resolve } of this.waiters.splice(0)) resolve(this.saved);
      return;
    }
    this.log('warn', 'the state thread ended, the main thread writes state.json');
    const left = this.running;
    this.running = null;
    if (left) this.waiting = this.waiting ? { ...this.waiting, flush: this.waiting.flush || left.flush } : left;
    this.next();
  }

  /** Whether a save is under way or waits. */
  get busy() { return Boolean(this.running || this.waiting); }

  /** Resolves once every save so far is on the disk: true. False when the last one failed, or after ms. */
  written(ms) {
    if (!this.busy) return Promise.resolve(this.saved);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms, false);
      this.waiters.push({ n: this.number, resolve: (saved) => { clearTimeout(timer); resolve(saved); } });
    });
  }

  /** Whether the thread has ended. While it hasn't, the process can't exit normally. */
  get ended() { return !this.worker; }

  /** Quit: writes what waits, for ms at most, and ends the thread. Whether all is written. */
  async close(ms = 1000) {
    this.closed = true; // no new saves
    const saved = await this.written(ms);
    this.closing = true;
    this.ready = false;
    const { worker } = this;
    if (worker) {
      const ended = new Promise((resolve) => worker.once('exit', resolve));
      worker.terminate();
      let timer;
      await Promise.race([ended, new Promise((resolve) => { timer = setTimeout(resolve, END_MS); })]);
      clearTimeout(timer);
    }
    return saved;
  }
}

module.exports = { StateFile, write };
