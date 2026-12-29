'use strict';

/**
 * The main thread's side of every write into a call that has ended. It keeps the queue and gives the
 * call thread one command at a time, so a slow disk never holds up a click. The commands of one call
 * run in order. One that meets a held file waits and is tried again, while other calls go on.
 *
 * A thread is stuck when one disk operation hasn't moved for a while. It can still wake up, so its
 * command is never given to anyone else in this launch and its call takes no writes until the thread
 * has really ended. One second thread then works for the other calls.
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { AddonGate, shared, OPERATION, RECORDING } = require('./addon-gate');
const F = require('./call-files');
const { LiveSaves } = require('./live-saves');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const drive = require('./drive');
const { realPath } = require('./file-id');
const lock = require('./meeting-lock');
const store = require('./store');
const P = require('./paths');

const TIMING = { checkMs: 1000, stuckChecks: 15, learnMs: 3000, readyMs: 10000, waitMs: 60000, retryMs: 20, clearMs: 1000 };
const FINISHING = new Set(['finish', 'recover']); // until one of these is done, the call isn't saved
const ASKED = new Set([...FINISHING, 'rename']); // Quit waits for these also while a file is held
const LISTING = new Set(['row', 'waitingRow']); // these hold the list's lock
const WAITS = 'waits'; // the answer for a row that is added at the next launch

const failed = (message, code) => Object.assign(new Error(message), { code });
/** Whatever the system answered may be over in a moment. Only a step itself says that a call is gone. */
const mayPass = (error, waitMs) => store.TRANSIENT_IO.has(error.code) || Boolean(error.syscall) ||
  (error.code === store.NOT_OURS && waitMs < Infinity); // work that waits as long as it takes ends when its files are taken away each time
const within = (promise, ms) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(); });
});

class CallWrites {
  /** inline: no thread, and an answer without a promise when the step succeeds at once (tests). */
  constructor({ dataDir, log = () => {}, inline = false, timing = {}, test = null }) {
    this.dataDir = dataDir;
    this.log = log;
    this.timing = { ...TIMING, ...timing };
    this.test = test;
    this.mode = inline ? 'inline' : null; // then 'thread' or 'main', for the whole launch
    this.queue = []; // every command not settled yet, the running one too
    this.current = null;
    this.holds = new Set(); // calls being recorded: only their first command may run
    this.thread = null;
    this.left = new Set(); // stuck threads that haven't ended
    this.stuck = new Map(); // call -> the thread that may still write it
    this.unfinished = new Set(); // for stuckCalls
    this.live = new Set(); // the threads of calls being recorded (forLive) that haven't ended
    this.addon = new AddonGate(shared());
    this.closed = false;
    this.number = 0;
    F.useData(dataDir);
  }

  // ---------------------------------------------------------------- start

  /** Once per launch, before anything is written. Where no thread can start, the main thread does its work. */
  start() {
    this.starting ??= (async () => {
      if (this.mode) return;
      await within(lock.learn(), this.timing.learnMs); // the thread gets the answers this process has by then
      await this.tryDrive();
      this.thread = await this.open(this.addon);
      this.mode = this.thread ? 'thread' : 'main';
      if (this.mode === 'main') this.log('warn', 'the call thread did not start, the main thread does its work');
      this.next();
    })();
    return this.starting;
  }

  /**
   * Finds out how calls are saved on this drive: at launch, and at Start before the call's folder is made and
   * hold() is called. Never while a step runs or a call is recorded, and an answer that comes then counts
   * for nothing.
   */
  async tryDrive() {
    const wanted = () => !this.current && !this.holds.size;
    if (!wanted()) return;
    try { await drive.ask(realPath(P.userPath(P.meetingsRoot())), { log: this.log, wanted }); }
    catch { /* no calls folder yet */ }
  }

  async open(addon) {
    let worker;
    try {
      worker = new Worker(path.join(__dirname, 'call-thread.js'), {
        workerData: { memory: addon.memory, dataDir: this.dataDir, addon: addon.allowed, naming: store.writersRequired(), test: this.test,
          callmdHolder: lock.holder() },
      });
    } catch (error) {
      this.log('warn', 'could not make the call thread', { error: String(error) });
      return null;
    }
    const thread = { worker, id: worker.threadId, addon, ended: false };
    const ready = new Promise(resolve => {
      worker.on('message', message => {
        if (!message.ready) return this.answered(thread, message);
        thread.naming = message.naming;
        resolve(true);
      });
      worker.on('error', error => this.log('warn', 'the call thread failed', { error: String(error) }));
      worker.on('exit', () => {
        thread.ended = true;
        resolve(false);
        this.exited(thread);
      });
    });
    if (await within(ready, this.timing.readyMs)) {
      worker.unref();
      return thread;
    }
    // It was never given a command, but the process can't exit normally before it ends.
    if (!thread.ended) this.left.add(thread);
    worker.unref();
    worker.terminate();
    return null;
  }

  // ---------------------------------------------------------------- queue

  /**
   * Runs a step of call-files.js. job is plain data and names the call: { id, source, session, started, ... }.
   * waitMs: how long a held file is waited for. cancelled: asked before every try; the answer is then undefined.
   * first: it comes before what waits for this call, also while the call is held back. past: it doesn't
   * wait behind earlier steps of the call that meet a held file. fromNow: waitMs counts from now, not from the first
   * try, and the answer is undefined when its turn hasn't come by then. onHeld: told of every failed try.
   */
  run(name, job, { waitMs = this.timing.waitMs, cancelled, first = false, past = false, fromNow = false, onHeld } = {}) {
    const refusal = this.refusal(name, job.id);
    if (refusal === WAITS) return Promise.resolve(WAITS);
    if (refusal) return Promise.reject(refusal);
    let held = false;
    if (this.mode === 'inline' && !this.queue.some(task => task.job.id === job.id && !(past && task.held)) && (first || !this.holds.has(job.id))) {
      try {
        const value = F.step(name, job);
        if (first && !value?.another) this.holds.delete(job.id);
        return value;
      } catch (error) {
        if (!mayPass(error, waitMs)) throw error;
        held = true;
      } finally { this.tell(F.takeNotes()); }
    }
    return new Promise((resolve, reject) => {
      const task = { n: ++this.number, name, job, waitMs, cancelled, first, past, held, onHeld, resolve, reject, at: 0, delay: this.timing.retryMs };
      const at = first ? this.queue.findIndex(other => other !== this.current && other.job.id === job.id) : -1;
      this.queue.splice(at < 0 ? this.queue.length : at, 0, task);
      if (fromNow) {
        task.until = performance.now() + waitMs;
        setTimeout(() => { if (task !== this.current) this.settle(task, 'resolve', undefined); }, waitMs).unref();
      }
      this.next();
    });
  }

  /** Why a command can't be taken: an error, or WAITS for a row that is added at the next launch. */
  refusal(name, id) {
    if (this.closed) return failed('Call.md is closing', 'ECLOSED');
    if (this.stuck.has(id)) return failed('The call is held by a stuck disk operation', 'ESTUCK');
    if (LISTING.has(name) && [...this.left].some(thread => LISTING.has(thread.task?.name))) return WAITS;
    if (this.mode === 'thread' && this.over) return failed('No call thread is left in this launch', 'ESTUCK');
    return null;
  }

  /** A call that is being recorded: its commands wait for the one that finishes it. */
  hold(id) { this.holds.add(id); }
  letGo(id) {
    this.holds.delete(id);
    this.next();
  }
  /**
   * The call that was held under this name goes on in another folder (moveCall). job: its name and folder now. A new name
   * given between Stop and the save goes with it. Nothing else of the call waits then: it all comes after the save.
   */
  moved(id, job) {
    const same = other => other.id === id && other.session === job.session && other.started === job.started;
    for (const task of this.queue) if (task.name === 'rename' && same(task.job)) task.job = { ...task.job, ...job };
    if (job.id !== id) this.letGo(id);
  }

  next() {
    clearTimeout(this.timer);
    if (this.current || !this.mode || (this.mode === 'thread' && !this.thread)) return;
    const now = performance.now(), seen = new Map(); // call -> its first step here
    let soonest = Infinity;
    for (const task of [...this.queue]) {
      const { id } = task.job;
      if (this.holds.has(id) && !task.first) continue;
      if (seen.has(id) && !(task.past && seen.get(id).held)) continue;
      if (task.cancelled?.()) {
        this.settle(task, 'resolve', undefined);
        continue;
      }
      seen.set(id, task);
      if (task.at <= now) return this.give(task);
      soonest = Math.min(soonest, task.at);
    }
    if (soonest < Infinity) this.timer = setTimeout(() => this.next(), soonest - now);
  }

  give(task) {
    this.current = task;
    task.until ??= performance.now() + task.waitMs;
    const { n, name, job } = task;
    if (this.mode !== 'thread') {
      Promise.resolve(this.mode === 'main' && F.prepare(job)).then(() => F.step(name, job))
        .then(value => this.done(task, { value }), error => this.done(task, { error }));
      return;
    }
    const { thread } = this;
    thread.task = task;
    try { thread.worker.postMessage({ n, name, job, verdict: drive.handOver(), ended: lock.threadsEnded() }); }
    catch (error) { return this.done(task, { error }); }
    thread.worker.ref();
    this.watch(thread);
  }

  tell(notes) { for (const { text, detail } of notes) this.log('warn', text, detail); }

  answered(thread, { n, value, error, notes }) {
    if (this.closed || thread !== this.thread || thread.task?.n !== n) return; // too late: its call was given up
    this.tell(notes);
    clearInterval(thread.watching);
    thread.worker.unref();
    thread.task = null;
    this.done(this.current, error ? { error: Object.assign(failed(error.message, error.code), error) } : { value });
  }

  done(task, { value, error }) {
    this.current = null;
    if (this.mode !== 'thread') this.tell(F.takeNotes());
    const now = performance.now();
    if (!error) {
      if (FINISHING.has(task.name)) this.unfinished.delete(task.job.id);
      this.settle(task, 'resolve', value);
    } else if (mayPass(error, task.waitMs) && now < task.until) {
      task.at = Math.min(now + task.delay, task.until);
      task.delay = Math.min(1000, task.delay * 2);
      task.held = true;
      task.onHeld?.(error);
      this.answer();
    } else {
      // One that an earlier launch left and that can't be finished now may never be: it doesn't hold an update back.
      if (task.name === 'finish') this.unfinished.add(task.job.id);
      if (LISTING.has(task.name) && !this.toldList && Gate.listHeldElsewhere()) {
        this.toldList = true; // once per launch: the row waits, and the log is part of the diagnostics
        this.log('warn', "index lock held by a process that hasn't exited");
      }
      this.settle(task, 'reject', error);
    }
    this.next();
  }

  settle(task, how, value) {
    this.queue = this.queue.filter(other => other !== task);
    if (task.first && !value?.another) this.holds.delete(task.job.id); // another call's folder: this one moves first
    task[how](value);
    this.answer();
  }

  /** Whoever waits for the commands is told once there is nothing left that they wait for. */
  answer() {
    this.waiting = this.waiting?.filter(({ left, resolve }) => left() || resolve(true));
  }

  /**
   * At launch: the rows an earlier launch could not add, and what a crash left of a save. One try each: the next
   * launch goes on. ids: every call; inside: those with something left in their own folder; rows: those whose record says that
   * the row is missing, also when the hint of it (call-files.js) was lost.
   */
  tidy(ids, inside = [], rows = []) {
    const once = (name, job) => Promise.resolve().then(() => this.run(name, job, { waitMs: 0 }))
      .catch(error => this.log('info', 'something left of a save waits for the next launch', { step: name, error: error.code || error.name }));
    try {
      for (const id of new Set([...F.waiting(), ...rows])) once('waitingRow', { id });
      for (const id of new Set([...inside, ...Gate.leftovers(ids)])) {
        const info = store.readInfo(path.join(P.meetingsRoot(), id, 'info.json'));
        if (info && info !== store.READ_BUSY) once('sweep', { id, ...Info.caller(info), source: Gate.look(id) });
      }
    } catch (error) {
      this.log('info', 'what is left of earlier saves waits for the next launch', { error: error.code || error.name });
    }
  }

  // ---------------------------------------------------------------- a stuck thread

  watch(thread) {
    let last = null, same = 0;
    thread.watching = setInterval(() => {
      const now = Atomics.load(thread.addon.memory, OPERATION);
      same = now === last && now % 2 !== 0 ? same + 1 : 0;
      last = now;
      if (same < this.timing.stuckChecks) return;
      this.log('error', 'the call thread is stuck in one disk operation', { step: thread.task.name });
      this.giveUp(thread);
      thread.worker.terminate();
    }, this.timing.checkMs);
    thread.watching.unref();
  }

  /** The thread is stuck or has died. Its command stays with it; the others go to a second thread, once per launch. */
  giveUp(thread) {
    clearInterval(thread.watching);
    const { task } = thread;
    const insideAddon = thread.addon.busy;
    if (this.thread === thread) this.thread = null;
    if (!thread.ended) this.left.add(thread);
    if (task) {
      const { id } = task.job;
      Gate.refuse(id);
      this.stuck.set(id, thread);
      this.current = null;
      if (FINISHING.has(task.name)) this.unfinished.add(id);
      this.drop(other => other.job.id === id);
      if (LISTING.has(task.name)) this.drop(other => LISTING.has(other.name), WAITS);
    }
    thread.worker.unref();
    if (this.closed || this.over) return;
    if (this.second) {
      this.over = true;
      this.drop(() => true);
      return;
    }
    this.second = true;
    this.addon = new AddonGate(shared(), { allowed: thread.addon.allowed && !insideAddon });
    if (this.recording) Atomics.store(this.addon.memory, RECORDING, 1);
    this.open(this.addon).then(next => {
      if (next && this.closed) return void next.worker.terminate();
      this.thread = next;
      if (next) return this.next();
      this.over = true;
      this.drop(() => true);
    });
  }

  /** Settles commands that nobody will run in this launch. */
  drop(match, answer) {
    for (const task of this.queue.filter(match)) {
      if (task.name === 'finish' || (task.name === 'recover' && !task.held)) this.unfinished.add(task.job.id);
      if (answer === undefined) this.settle(task, 'reject', failed('The call waits for the next launch', 'ESTUCK'));
      else this.settle(task, 'resolve', answer);
    }
  }

  exited(thread) {
    if (thread === this.thread && !this.closed) {
      this.log('error', 'the call thread ended', { step: thread.task?.name });
      this.giveUp(thread);
    }
    this.left.delete(thread);
    if (thread.task) this.clear(thread, this.timing.clearMs);
    for (const resolve of this.exits?.splice(0) || []) resolve();
  }

  /** What a thread that has ended still held is removed by its exact names. Another process may have the list's lock: then later. */
  clear(thread, delay) {
    const { id } = thread.task.job;
    try {
      Gate.clearThread(id, thread.id);
    } catch (error) {
      this.log('warn', 'could not clear what a stuck thread left', { error: String(error.code || error) });
      setTimeout(() => this.clear(thread, Math.min(30000, delay * 2)), delay).unref();
      return;
    }
    this.stuck.delete(id);
  }

  /** This launch's calls that couldn't be saved, and those a thread got stuck in. The next launch finishes them, so an update waits. */
  stuckCalls() { return [...this.unfinished]; }

  // ---------------------------------------------------------------- recording and Quit

  /** The writer of the call that is about to be recorded. Record was pressed. */
  forLive() {
    const saves = new LiveSaves({ dataDir: this.dataDir, log: this.log, test: this.test?.live, ended: one => this.live.delete(one) });
    if (this.mode === 'inline') return saves;
    this.live.add(saves);
    return saves.open();
  }

  /** Whether every thread of this launch has ended. While one hasn't, the process can't exit normally. */
  get ended() { return !this.live.size && !this.left.size && (!this.thread || this.thread.ended); }

  /** The moment Record is pressed. No operation of the disk module starts after this. */
  recordingStarts() {
    this.recording = true;
    return this.addon.recordingStarts();
  }
  recordingFinished() {
    this.recording = false;
    this.addon.recordingFinished();
  }

  /** Whether commands wait or run. A stuck one doesn't count: waiting can't finish it. */
  get busy() { return this.queue.length > 0; }

  /**
   * Waits until every command is settled. Whether that was in time. quit: a command that has met a held file, or waits
   * behind one, is waited for only when it finishes a call or is the name a person gave. The others get one more try now,
   * and Call.md can do without them.
   */
  async settled(ms, { quit = false } = {}) {
    if (quit) {
      for (const task of this.queue) if (task.held && (task.first || !this.holds.has(task.job.id))) Object.assign(task, { held: false, at: 0 });
      this.next();
    }
    const left = () => {
      const held = new Set();
      return this.queue.some(task => {
        if (!quit || ASKED.has(task.name) || !(task.held || (held.has(task.job.id) && !task.past))) return true;
        held.add(task.job.id);
        return false;
      });
    };
    if (!left()) return true;
    return Boolean(await within(new Promise(resolve => (this.waiting ??= []).push({ left, resolve })), ms));
  }

  /** The end of the launch: no new commands, and the threads end. Answers whether they all did. */
  async close(ms = 1000) {
    this.closed = true;
    clearTimeout(this.timer);
    this.current = null;
    const { thread } = this;
    clearInterval(thread?.watching);
    this.drop(() => true);
    if (thread && !thread.ended) {
      this.left.add(thread);
      thread.worker.terminate();
    }
    const until = performance.now() + ms;
    await within(Promise.all([...this.live].map(saves => saves.close())), ms);
    while (this.left.size && performance.now() < until) {
      await within(new Promise(resolve => (this.exits ??= []).push(resolve)), until - performance.now());
    }
    return this.ended;
  }
}

module.exports = { CallWrites, TIMING };
