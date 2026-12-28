'use strict';

/**
 * The writes of the call being recorded: its log, its record and transcript.md. They have one writer, a thread of their
 * own (call-thread.js), so a slow disk holds up neither a click nor the call thread. It gets one turn at a time
 * (call-log.js), and the recorder keeps every line until a turn has answered that it is in the file.
 *
 * Until the thread is ready, where none can start, and after one ended by itself, the main thread takes the same turns.
 * A slow thread is never given up: its call isn't finished, and nothing else is written into it, until it has answered.
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { shared } = require('./addon-gate');
const { turn } = require('./call-log');
const Gate = require('./meeting-guard');
const drive = require('./drive');
const lock = require('./meeting-lock');
const store = require('./store');

class LiveSaves {
  /** ended: told once the thread has really ended. */
  constructor({ dataDir, log = () => {}, test = null, ended = () => {} }) {
    Object.assign(this, { dataDir, log, test });
    this.worker = null; // until its thread has ended
    this.ready = false; // the thread takes the turns
    this.known = null; // the log the thread has
    this.turn = null; // what the thread is doing: { n, log, job, done }
    this.again = false; // a thread ended in the middle of a turn: some of its lines may be in the file
    this.number = 0;
    this.over = new Promise((resolve) => { this.exited = () => { ended(this); resolve(); }; });
  }

  /** The moment Record is pressed, so that the thread is ready when the call begins. */
  open() {
    try {
      this.worker = new Worker(path.join(__dirname, 'call-thread.js'), {
        workerData: { memory: shared(), dataDir: this.dataDir, addon: false, naming: store.writersRequired(), test: this.test,
          callmdHolder: lock.holder() },
      });
    } catch (error) {
      this.log('warn', 'the live thread did not start, the main thread does its work', { error: String(error) });
      this.exited();
      return this;
    }
    const { worker } = this, id = worker.threadId;
    worker.on('message', (message) => {
      if (message.ready) this.ready = !this.closed;
      else this.answered(message);
    });
    worker.on('error', (error) => this.log('warn', 'the live thread failed', { error: String(error) }));
    worker.on('exit', () => this.gone(id));
    worker.unref();
    return this;
  }

  /** One turn. done gets its answer: at once where the main thread takes it. */
  run(log, job, done) {
    if (!this.ready) {
      const out = turn(log, { ...job, again: this.again });
      this.again = Boolean(out.again);
      return done(out);
    }
    this.turn = { n: ++this.number, log, job, done };
    this.worker.postMessage({ n: this.number, name: 'live', job: { ...job, again: this.again, ...(this.known === log ? {} : { log: log.state() }) }, verdict: drive.handOver() });
    this.known = log;
    this.worker.ref();
  }

  answered({ n, value, error, notes }) {
    if (this.turn?.n !== n) return;
    const { log, job, done } = this.turn;
    this.turn = null;
    this.worker?.unref();
    for (const { text, detail } of notes) this.log('warn', text, detail);
    const out = value ?? { written: 0, part: job.afterPart, error };
    this.again = Boolean(out.again);
    log.took(job.lines.slice(0, out.written), out.size);
    done(out);
  }

  /** The thread has ended: closed, or by itself. Then what it was doing is taken up here, from what is in the file. */
  gone(id) {
    this.worker = null;
    this.ready = false;
    lock.threadEnded(id); // what it couldn't remove any more holds up nobody
    this.exited();
    if (this.closed) return;
    this.log('error', 'the live thread ended, the main thread does its work');
    const { turn: left } = this;
    this.turn = null;
    if (!left) return;
    this.again = true;
    try { Gate.clearThread(left.log.call.id, id); }
    catch (error) { this.log('warn', 'could not clear what the live thread left', { error: String(error.code || error) }); }
    this.run(left.log, left.job, left.done);
  }

  /** Nothing more comes from this call. Resolves once the thread has ended. */
  close() {
    this.closed = true;
    this.ready = false;
    if (!this.worker) this.exited();
    else this.worker.terminate();
    return this.over;
  }
}

module.exports = { LiveSaves };
