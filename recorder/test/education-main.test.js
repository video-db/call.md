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
  return { context, calls };
}

test('an accepted start closes the pointer at once and does no settings or window work until after it', async () => {
  const { context, calls } = interruptContext('record');
  context.educationInterrupt();
  assert.equal(context.educationPointer, null, 'the pointer is closed in memory at once');
  assert.deepEqual(calls, [], 'nothing fallible runs before the start goes ahead');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls[1], ['trySettings', { record: true }, false], 'Record a call counts as done');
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
