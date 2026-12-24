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
  recorder.log = () => {};
  recorder.delivery = { holdsUpdate: () => false };
  const calls = [];
  const timers = [];
  const context = {
    process: { env: {} }, recorder, BUSY_WORDS: {}, auth: null, quitting: false,
    setTimeout: (fn) => timers.push(fn),
    recordingNotReady: () => false,
    quitApp: () => calls.push('unconditional'),
    stopAgentRuns: () => calls.push(recorder.start().status),
    dropHeldCall: () => {},
    waitingStart: null, waitingCall: null, counting: false, countedUntil: 0, heldError: null,
    shutdownAndExit: (why) => calls.push(why),
  };
  const block = (name) => main.match(new RegExp('function ' + name + '\\([^]*?\\n}'))[0];
  const post = vm.runInNewContext([block('routes'), block('busyWith'), block('startComing'), block('installerHeld'), block('beginQuit'), "routes()['POST /quit']"].join('\n'), context);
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
  h.setBusy('saving');
  assert.equal((await (await post('', { when_idle: true, installer: true })).json()).busy, true);
  h.setBusy('export');
  assert.equal((await (await post('', { when_idle: true })).json()).busy, true, 'the plugin waits for all of it, as before');
  assert.equal(h.timers.length, 0);
});

test('a manual check shows the result without a dialog and only a person\'s Quit or Restart installs an update', async () => {
  const functions = ['checkForUpdates', 'startComing', 'heldReasons', 'updateHeld', 'captureGone', 'updateOnQuit'].map((name) =>
    main.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?^}', 'm'))[0]);
  const actions = [];
  const said = [];
  const gates = vm.runInNewContext([...functions, '({ checkForUpdates, updateOnQuit })'].join('\n'), {
    updater: { async checkNow() {}, shown: () => ({ state: 'ready' }), hasUpdate: () => true, applyOnQuit: async ({ held }) => { if ((await held()).length) return false; actions.push('install'); return true; } },
    waitingStart: null, waitingCall: null, counting: false, countedUntil: 0, heldError: null, updateTimers: [], updateRestartTimer: null, clearInterval, updateRestart: false, getSettings: () => ({}),
    recorder: { holdsUpdate: () => [] }, captureEnded: async () => true, CAPTURE_EXIT_MS: 1, IS_WIN: false, beginQuit: (why) => actions.push(why),
    log: (level, msg, extra) => said.push([msg, [...extra.held_by]]), report: assert.fail, ask: () => assert.fail('manual checks must not open a dialog'),
  });
  assert.equal((await gates.checkForUpdates()).state, 'ready');
  for (const why of ['signal', 'system-shutdown', 'session-query', 'session-end', 'installer']) {
    assert.equal(await gates.updateOnQuit(why, []), false);
  }
  assert.equal(await gates.updateOnQuit('quit', ['saving']), false);
  assert.deepEqual(said, [['updates: the update waits for the next quit', ['saving']]]);
  assert.deepEqual(actions, []);
  for (const why of ['quit', 'quit-now', 'quit-timeout', 'update']) assert.equal(await gates.updateOnQuit(why, []), true, why);
  assert.deepEqual(actions, ['install', 'install', 'install', 'install']);
});

function restartQueue() {
  const functions = ['updateView', 'publishUpdate', 'restartForUpdate', 'startComing', 'heldReasons', 'updateHeld', 'callOffQuit', 'cancelQueuedRestart', 'runTask'].map(name =>
    main.match(new RegExp('^function ' + name + '[(][^]*?^}', 'm'))[0]);
  const quits = [], messages = [];
  let tick;
  const work = ['recording'];
  const ctx = vm.createContext({
    app: new (require('node:events').EventEmitter)(), IS_WIN: true, widget: null,
    Startup: { openedByPerson: () => true }, ensureRecorderJson() {}, openSettings() {}, report: assert.fail,
    updater: { hasUpdate: () => false, shown: () => ({ state: 'ready', version: '2.2.1' }) },
    Taskbar: require('../lib/taskbar'), tasksReady: true, exiting: false,
    stopAction() { work[0] = 'export'; }, setPill() {}, log() {},
    recorder: { status: 'recording', holdsUpdate: () => work }, beginQuit(why) { quits.push(why); ctx.quitting = true; },
    appWindow: { post: m => messages.push(m.updates), reveal() {} }, settingsOpen: () => false,
    waitingStart: null, waitingCall: null, counting: false, countedUntil: 0, heldError: null, updateTimers: [], updateRestart: false, updateRestartTimer: null, quitting: false, updateBusyShown: false,
    quitPending: null, quitOnBoot: false, quitGeneration: 0,
    clearInterval(fn) {
      if (fn === ctx.quitPending?.timer) return;
      assert.equal(fn, tick);
      tick = undefined;
    },
    setInterval(fn) { assert.equal(tick, undefined); tick = fn; return fn; },
  });
  for (const event of ['second-instance', 'activate']) {
    const start = main.indexOf(`app.on('${event}'`);
    functions.push(main.slice(start).match(/^app[.]on[(][^]*?^  [}][)];/m)[0]);
  }
  vm.runInContext(functions.join('\n'), ctx);
  assert.equal(ctx.restartForUpdate().ok, false);
  ctx.updater.hasUpdate = () => true;
  return { ctx, work, quits, messages };
}

for (const [name, open] of [
  ['Dock activate', ctx => ctx.app.emit('activate')],
  ['Second instance', ctx => ctx.app.emit('second-instance', {}, ['app'])],
  ['Taskbar Settings', ctx => ctx.app.emit('second-instance', {}, ['app'], '', { taskbarAction: 'settings' })],
]) {
  test(name + ' while recording keeps the queued restart', () => {
    const { ctx, work, quits } = restartQueue();
    ctx.restartForUpdate();
    open(ctx);
    assert.equal(ctx.updateView().queued, true);
    work.length = 0;
    ctx.updateRestartTimer();
    assert.deepEqual(quits, ['update']);
  });

  test(name + ' during the quit wait cancels the queued restart', () => {
    const { ctx, work, quits } = restartQueue();
    work[0] = 'export';
    ctx.recorder.status = 'idle';
    ctx.restartForUpdate();
    const late = ctx.updateRestartTimer;
    ctx.quitPending = { timer: 1 };
    open(ctx);
    assert.equal(ctx.quitPending, null);
    assert.equal(ctx.updateView().queued, false);
    work.length = 0;
    late();
    assert.deepEqual(quits, [], 'a stale tick cannot restart after reopen');
  });
}

test('Restart when done waits through recording and processing and rechecks before quitting', () => {
  const { ctx, work, quits, messages } = restartQueue();
  ctx.publishUpdate();
  assert.equal(messages.at(-1).busy, true);
  ctx.restartForUpdate();
  ctx.restartForUpdate();
  assert.equal(messages.at(-1).queued, true);
  const tick = ctx.updateRestartTimer;
  tick();
  ctx.quitPending = { timer: 1 };
  ctx.runTask('stop');
  assert.equal(ctx.quitPending, null, 'taskbar Stop cancels Quit');
  assert.equal(ctx.updateView().queued, true, 'taskbar Stop keeps Restart when done');
  assert.deepEqual(work, ['export']);
  tick();
  assert.deepEqual(quits, []);
  work.length = 0;
  tick();
  tick();
  assert.deepEqual(quits, ['update']);
  assert.equal(ctx.updateRestart, true);
});
