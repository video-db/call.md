'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const { MeetingWatch } = require('../lib/meeting-watch');

/** A capture client that starts at once (or says another recorder runs), and records what it is asked. */
function fakeClients({ busy = false } = {}) {
  const made = [];
  class Client extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.shutdowns = [];
      made.push(this);
    }
    async ensureInitialized() {
      if (busy) {
        this.emit('error', { code: 'INSTANCE_ALREADY_RUNNING', message: 'Another VideoDB recorder is already running for this user' });
        this.emit('shutdown', { code: 1 });
        throw new Error('the capture program ended');
      }
    }
    async shutdown(options) {
      this.shutdowns.push(options);
      this.emit('shutdown', { code: 0 });
    }
  }
  return { Client, made };
}

function watch({ busy = false, wanted = true, timing = {} } = {}) {
  const { Client, made } = fakeClients({ busy });
  const signals = [];
  const logs = [];
  const state = { wanted, tokens: 0 };
  const w = new MeetingWatch({
    CaptureClient: Client,
    apiUrl: 'https://api.example',
    token: async () => `tok-${++state.tokens}`,
    canRun: () => state.wanted,
    onSignal: (s) => signals.push(s),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    timing: { settleMs: 0, retryMs: [1000, 2000], heldRetryMs: 60_000, ...timing },
  });
  return { w, made, signals, logs, state };
}

test('the call watch starts a capture process that records nothing, hears meeting signals, and steps aside when asked', async () => {
  const { w, made, signals } = watch();
  await w.tick();
  assert.equal(w.status(), 'on');
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].opts, { sessionToken: 'tok-1', apiUrl: 'https://api.example', restartOnError: false, clientName: 'call-md' }); // named to VideoDB
  made[0].emit('meeting-detected', { event: 'meeting-detected', timestamp: '2026-11-26T10:00:00Z', camera: false, microphone: true, app: 'us.zoom.xos' });
  made[0].emit('meeting-ended', { event: 'meeting-ended', timestamp: '2026-11-26T10:30:15Z', lastActiveAt: '2026-11-26T10:30:00Z' });
  assert.deepEqual(signals.map((s) => [s.kind, s.app || null]), [['detected', 'us.zoom.xos'], ['ended', null]]);
  await w.stop();
  assert.deepEqual(made[0].shutdowns, [{ waitForProcessing: false }], 'never waits on deliveries: it sends nothing');
  assert.equal(w.status(), 'off');
  made[0].emit('meeting-detected', { app: 'us.zoom.xos' });
  assert.equal(signals.length, 2, 'a stopped process is no longer heard');
});

test('the call watch does not run while something else needs the capture program, and ends when that starts', async () => {
  const { w, made, state } = watch({ wanted: false });
  await w.tick();
  assert.equal(made.length, 0);
  state.wanted = true;
  await w.tick();
  assert.equal(made.length, 1);
  state.wanted = false;
  await w.tick();
  assert.equal(w.status(), 'off');
  assert.equal(made[0].shutdowns.length, 1);
});

test('another app holds the recorder: said once, tried again only after a while, never ended', async () => {
  const { w, made, logs } = watch({ busy: true });
  await w.tick();
  assert.equal(w.status(), 'held');
  await w.tick();
  await w.tick();
  assert.equal(made.length, 1, 'no loop of restarts');
  assert.equal(logs.filter((l) => /another app holds/.test(l.msg)).length, 1);
  await w.tick(Date.now() + 61_000);
  assert.equal(made.length, 2, 'tried again after the wait');
});

test('a process that ends by itself is started again after a pause, longer each time', async () => {
  const { w, made } = watch();
  await w.tick();
  made[0].emit('shutdown', { code: 9 });
  assert.equal(w.status(), 'off');
  await w.tick();
  assert.equal(made.length, 1, 'not at once');
  await w.tick(Date.now() + 1500);
  assert.equal(made.length, 2);
  made[1].emit('shutdown', { code: 9 });
  await w.tick(Date.now() + 1500);
  assert.equal(made.length, 2, 'the second wait is longer');
  await w.tick(Date.now() + 2500);
  assert.equal(made.length, 3);
});

test('the process is refreshed twice a day, with a new token', async () => {
  const { w, made } = watch({ timing: { refreshMs: 1000 } });
  await w.tick();
  await w.tick(Date.now() + 2000);
  assert.equal(made[0].shutdowns.length, 1);
  await w.tick(Date.now() + 2000);
  assert.equal(made.length, 2);
  assert.equal(made[1].opts.sessionToken, 'tok-2');
});

test('a second stop while one is under way waits until the process has ended, so the next capture never starts beside it', async () => {
  const { w, made } = watch();
  await w.tick();
  assert.equal(w.status(), 'on');
  let release;
  made[0].shutdown = (options) => {
    made[0].shutdowns.push(options);
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const first = w.stop({ reason: 'not wanted now' });
  let secondDone = false;
  const second = w.stop().then(() => {
    secondDone = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(secondDone, false, 'still waiting for the process to end');
  release();
  await Promise.all([first, second]);
  assert.equal(secondDone, true);
  assert.equal(w.status(), 'off');
});
