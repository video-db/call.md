'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Recorder } = require('../lib/recorder');

// Exercise the real HTTP handler and shutdown gate without loading Electron.
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function harness() {
  const recorder = Object.create(Recorder.prototype);
  let busy = [];
  recorder.busyWith = () => busy;
  const calls = [];
  const timers = [];
  const context = {
    process: { env: {} }, recorder, BUSY_WORDS: {}, auth: null, quitting: false,
    setTimeout: (fn) => timers.push(fn),
    recordingNotReady: () => false,
    quitApp: () => calls.push('unconditional'),
    stopAgentRuns: () => calls.push(recorder.start().status),
    dropHeldCall: () => {},
    shutdownAndExit: (why) => calls.push(why),
  };
  const block = (name) => main.match(new RegExp('function ' + name + '\\([^]*?\\n}'))[0];
  const post = vm.runInNewContext([block('routes'), block('busyWith'), block('beginQuit'), "routes()['POST /quit']"].join('\n'), context);
  return { post, calls, timers, setBusy: (what) => { busy = [what]; } };
}

test('idle quit checks again after replying and leaves a new recording alone', () => {
  for (const activity of ['starting', 'recording', 'saving']) {
    const h = harness();
    assert.equal(h.post({ when_idle: true, installer: true }).ok, true);
    h.setBusy(activity);
    h.timers.shift()();
    assert.deepEqual(h.calls, []);
    assert.equal(h.post({ when_idle: true }).busy, true);
    assert.equal(h.timers.length, 0);
  }
});

test('idle quit closes the start gate before shutdown work and avoids a second installer', () => {
  for (const installer of [true, false]) {
    const h = harness();
    assert.equal(h.post({ when_idle: true, installer }).ok, true);
    assert.deepEqual(h.calls, []);
    h.timers.shift()();
    assert.deepEqual(h.calls, ['quitting', installer ? 'installer' : 'quit']);
  }
});

test('a query-only idle request never dispatches an ordinary Quit', async (t) => {
  const { startControlServer } = require('../lib/control');
  const h = harness();
  const { server, port, token } = await startControlServer({ 'POST /quit': h.post });
  t.after(() => server.close());
  const post = (query, body) => fetch(`http://127.0.0.1:${port}/quit${query}`, {
    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body),
  });
  assert.equal((await post('?when_idle=true', {})).status, 400);
  assert.equal(h.timers.length, 0);
  h.setBusy('export');
  assert.equal((await (await post('', { when_idle: true, installer: true })).json()).busy, true);
  assert.equal(h.timers.length, 0);
});

test('a manual check shows the result without a dialog and bounded exits never install an update', async () => {
  const functions = ['checkForUpdates', 'updatesBusy', 'updateOnQuit'].map((name) =>
    main.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?^}', 'm'))[0]);
  const actions = [];
  let busy = [];
  const gates = vm.runInNewContext([...functions, '({ checkForUpdates, updateOnQuit })'].join('\n'), {
    updater: { async checkNow() {}, shown: () => ({ state: 'ready' }), hasUpdate: () => true, applyOnQuit: () => { actions.push('install'); return true; } },
    updateTimers: [], updateRestartTimer: null, clearInterval, updateRestart: false, getSettings: () => ({}),
    recorder: { busyWith: () => busy }, beginQuit: (why) => actions.push(why),
    report: assert.fail, ask: () => assert.fail('manual checks must not open a dialog'),
  });
  assert.equal((await gates.checkForUpdates()).state, 'ready');
  for (const why of ['signal', 'system-shutdown', 'session-query', 'session-end', 'installer', 'quit-timeout', 'quit-now']) {
    assert.equal(await gates.updateOnQuit(why, false), false);
  }
  assert.equal(await gates.updateOnQuit('quit', true), false);
  assert.deepEqual(actions, []);
  assert.equal(await gates.updateOnQuit('quit', false), true);
  assert.deepEqual(actions, ['install']);
});

test('Restart when done waits through recording and processing and rechecks before quitting', () => {
  const functions = ['updateView', 'publishUpdate', 'restartForUpdate', 'updatesBusy', 'callOffQuit', 'cancelQueuedRestart', 'runTask'].map(name =>
    main.match(new RegExp('^function ' + name + '[(][^]*?^}', 'm'))[0]);
  const quits = [], messages = [];
  let work = ['recording'], tick, ready = false;
  const ctx = vm.createContext({
    updater: { hasUpdate: () => ready, shown: () => ({ state: 'ready', version: '2.2.1' }) },
    Taskbar: require('../lib/taskbar'), tasksReady: true, exiting: false,
    stopAction() { work = ['export']; }, setPill() {}, log() {},
    recorder: { status: 'recording', busyWith: () => work }, beginQuit(why) { quits.push(why); ctx.quitting = true; },
    appWindow: { post: m => messages.push(m.updates) }, settingsOpen: () => false,
    updateTimers: [], updateRestart: false, updateRestartTimer: null, quitting: false, updateBusyShown: false,
    quitPending: null, quitOnBoot: false, quitGeneration: 0,
    clearInterval(fn) {
      if (fn === ctx.quitPending?.timer) return;
      assert.equal(fn, tick);
      tick = undefined;
    },
    setInterval(fn) { assert.equal(tick, undefined); tick = fn; return fn; },
  });
  vm.runInContext(functions.join('\n'), ctx);
  assert.equal(ctx.restartForUpdate().ok, false);
  ready = true;
  ctx.publishUpdate();
  assert.equal(messages.at(-1).busy, true);
  ctx.restartForUpdate();
  ctx.restartForUpdate();
  assert.equal(messages.at(-1).queued, true);
  tick();
  work = ['export'];
  tick();
  assert.deepEqual(quits, []);
  const late = tick;
  ctx.callOffQuit('reopened');
  assert.equal(messages.at(-1).queued, false);
  work = [];
  late();
  assert.deepEqual(quits, [], 'a stale tick cannot restart after reopen');
  work = ['recording'];
  ctx.restartForUpdate();
  ctx.quitPending = { timer: 1 };
  ctx.runTask('stop');
  assert.equal(ctx.quitPending, null, 'taskbar Stop cancels Quit');
  assert.equal(ctx.updateView().queued, true, 'taskbar Stop keeps Restart when done');
  assert.deepEqual(work, ['export']);
  tick();
  assert.deepEqual(quits, []);
  work = [];
  tick();
  tick();
  assert.deepEqual(quits, ['update']);
  assert.equal(ctx.updateRestart, true);
});
