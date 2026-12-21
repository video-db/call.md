'use strict';

// Get started in main.js (lib/education.js): a recording start is never delayed by it, every start source closes the
// pointer, and a refused start doesn't count.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Education = require('../lib/education');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const recorderSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recorder.js'), 'utf8');

function interruptContext(pointer, { failSettings = false } = {}) {
  const calls = [];
  const context = vm.createContext({
    Education, setImmediate, educationPointer: pointer,
    getSettings: () => { calls.push('getSettings'); if (failSettings) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return { education: { firstRun: 'offered', steps: {} } }; },
    trySettings: (patch) => { calls.push(['trySettings', patch.education.steps, patch.education.interrupted]); },
    appWindow: { settingsPost: (m) => calls.push(['settingsPost', m.type]), refresh: () => calls.push('refresh') },
    log: (level, what) => calls.push(['log', what]),
  });
  vm.runInContext(main.match(/function educationInterrupt\(\) \{[\s\S]*?\n\}/)[0], context);
  vm.runInContext(main.match(/function educationRecorded\(\) \{[\s\S]*?\n\}/)[0], context);
  return { context, calls };
}

test('an accepted start closes the pointer at once and does no settings or window work until after it', async () => {
  const { context, calls } = interruptContext('record');
  context.educationInterrupt();
  assert.equal(context.educationPointer, null, 'the pointer is closed in memory at once');
  assert.deepEqual(calls, [], 'nothing fallible runs before the start goes ahead');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls[1], ['trySettings', {}, true], 'an accepted start only closes the pointer: nothing is ticked yet');
  assert.deepEqual(calls.slice(2), [['settingsPost', 'unpoint'], 'refresh']);
});

test('a slow or failing settings read after a start is logged, never thrown into the start', async () => {
  const { context, calls } = interruptContext('ask', { failSettings: true });
  assert.doesNotThrow(() => context.educationInterrupt());
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls.at(-1), ['log', 'could not close the Get started pointer']);
});

test('no pointer: an accepted start does nothing for Get started', async () => {
  const { context, calls } = interruptContext(null);
  context.educationInterrupt();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, []);
});

test('every start source shares one hook: recorder.start calls recordingStarted only once a start is accepted', () => {
  // main.js wires it into the recorder's own callback, which POST /start, the bar, the shortcut, reminders and the window all reach.
  assert.match(main, /recordingStarted: \(\) => \{ callOffQuit\('a recording started'\); educationInterrupt\(\); \}/);
  assert.equal((main.match(/educationInterrupt\(\)/g) || []).length, 2, 'defined once, called only from the shared callback');
  assert.match(main, /'POST \/start': \(b\) => recorder\.start\(/, 'POST /start goes through recorder.start');
  // In recorder.start every refusal returns before the callback.
  const start = recorderSource.slice(recorderSource.indexOf('  start(opts = {}) {'), recorderSource.indexOf('  async runStart('));
  const callback = start.indexOf('this.d.recordingStarted?.()');
  assert.ok(callback > 0);
  let at = -1;
  while ((at = start.indexOf('return { ok: false', at + 1)) !== -1) assert.ok(at < callback, 'a refused start never reaches the callback');
});

function recordedContext(education) {
  const calls = [];
  const context = vm.createContext({
    Education, setImmediate,
    getSettings: () => ({ education }),
    trySettings: (patch) => calls.push(patch.education.steps),
    appWindow: { refresh: () => calls.push('refresh') },
    log: (level, what) => calls.push(['log', what]),
  });
  vm.runInContext(main.match(/function educationRecorded\(\) \{[\s\S]*?\n\}/)[0], context);
  return { context, calls };
}

test('signed out, POST /start is accepted then stops at sign-in: the pointer closes, Record a call is not ticked', async () => {
  // recorder.start accepts it (status 'signin'), calling recordingStarted; capture never runs, so recordingBegan never comes.
  const { context, calls } = interruptContext('record');
  context.educationInterrupt();
  await new Promise((r) => setImmediate(r));
  assert.equal(context.educationPointer, null);
  assert.deepEqual(calls[1], ['trySettings', {}, true], 'not ticked');
});

test('a recording that really begins ticks Record a call once, only while the checklist shows', async () => {
  let { context, calls } = recordedContext({ firstRun: 'offered', steps: {} });
  context.educationRecorded();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [{ record: true }, 'refresh']);
  ({ context, calls } = recordedContext({ firstRun: 'offered', steps: { record: true } }));
  context.educationRecorded();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [], 'already ticked: nothing');
  for (const education of [null, { firstRun: 'done', steps: {} }, { firstRun: 'offered', dismissed: true, steps: {} }]) {
    ({ context, calls } = recordedContext(education));
    context.educationRecorded();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [], 'an existing profile or a closed checklist never gets one');
  }
});

test('recordingBegan comes only once capture is running: after the start succeeds, never on a refused, failed or signed-out start', () => {
  const run = recorderSource.slice(recorderSource.indexOf('  async runStart('));
  const began = run.indexOf('this.d.recordingBegan?.()');
  assert.ok(began > 0, 'runStart calls it');
  const failed = run.lastIndexOf('throw error;', began);
  const recording = run.lastIndexOf("this.setStatus('recording');", began);
  assert.ok(failed > 0 && failed < recording && recording < began, 'it follows the failure path and the switch to recording');
  assert.equal((recorderSource.match(/this\.d\.recordingBegan\?\.\(\)/g) || []).length, 1, 'only there: not on resume, not in start()');
  assert.match(main, /recordingBegan: \(\) => educationRecorded\(\),/);
});

test('setup done (by itself or with ×) offers Get started 500 ms later, only when wanted and quiet', () => {
  const src = (re) => main.match(re)[0];
  function run({ education, recording = false, signedIn = true, step = 3, via = 'finish' }) {
    const timers = [];
    const saved = [];
    const refreshed = [];
    let settings = { education, setup: {}, show_tips: true };
    const context = vm.createContext({
      Education, setImmediate,
      setTimeout: (fn, ms) => timers.push({ fn, ms }),
      clearInterval() {},
      getSettings: () => settings,
      trySettings: (patch) => { saved.push(patch); settings = { ...settings, ...patch, setup: { ...settings.setup, ...(patch.setup || {}) } }; return true; },
      setupShowing: () => false, dndActive: () => false,
      recorder: { status: recording ? 'recording' : 'idle', m: recording ? { live: true } : null },
      appWindow: { refresh: () => refreshed.push(true) },
      log() {}, ui() {}, setPill() {}, setupFinished() {}, cancelSignIn() {},
      setup: { step, welcome: true, card: 'ready', timer: null, error: null },
      auth: { status: () => ({ signedIn }), pending: false },
    });
    for (const re of [/const GET_STARTED_AFTER_SETUP_MS = \d+;/, /function offerGetStartedSoon\(\) \{[\s\S]*?\n\}/, /function finishSetup\(\) \{[\s\S]*?\n\}/, /function closeSetup\(\) \{[\s\S]*?\n\}/, /function educationContext\(\) \{[\s\S]*?\n\}/, /function offerGetStarted\(\) \{[\s\S]*?\n\}/]) vm.runInContext(src(re), context);
    context[via === 'close' ? 'closeSetup' : 'finishSetup']();
    return { timers, saved, refreshed, settings: () => settings };
  }
  for (const via of ['finish', 'close']) {
    const fresh = run({ education: { firstRun: 'none', steps: {} }, via });
    assert.deepEqual(fresh.timers.map((t) => t.ms), [500], `${via}: one offer, 500 ms after setup is done`);
    fresh.timers[0].fn();
    assert.equal(fresh.settings().education.firstRun, 'offered', `${via}: offered`);
    assert.equal(fresh.refreshed.length, 1, `${via}: an open window refreshes and shows it`);
    const busy = run({ education: { firstRun: 'none', steps: {} }, recording: true, via });
    busy.timers[0].fn();
    assert.equal(busy.settings().education.firstRun, 'none', `${via}: not while recording`);
    const existing = run({ education: { firstRun: 'done', steps: {} }, via });
    existing.timers[0].fn();
    assert.equal(existing.settings().education.firstRun, 'done', `${via}: never for an existing profile`);
  }
  assert.deepEqual(run({ education: null, via: 'close', signedIn: false }).timers, [], '× before setup is really done: nothing');
});
