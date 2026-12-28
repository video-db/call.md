'use strict';

/**
 * The call thread, the live one (live-saves.js) and the one of state.json (state-file.js): runs the steps of call-files.js away from the main thread, one at a time, as
 * call-writes.js sends them. It writes nothing on its own. The start and end of every disk
 * operation are noted in shared memory, so the main thread can tell a slow step from a stuck one.
 */

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { AddonGate, noted } = require('./addon-gate');

const { memory, dataDir, addon, naming, test } = workerData;
const fakes = test ? require(test.file)(test) : {}; // tests replace disk operations and add steps
for (const name of Object.keys(fs)) {
  if (!name.endsWith('Sync') || typeof fs[name] !== 'function') continue;
  const run = fs[name];
  fs[name] = Object.assign(noted(memory, run), run);
  if (run.native) fs[name].native = noted(memory, run.native);
}

const F = require('./call-files');
const store = require('./store');
const StateFile = require('./state-file');
const drive = require('./drive');
const gate = new AddonGate(memory, { allowed: addon });
F.useData(dataDir);
if (naming) store.requireWriters({ throws: naming === 'throw', log: F.note });

parentPort.on('message', async ({ n, name, job, verdict }) => {
  let reply;
  try {
    if (name === 'state.json') return void parentPort.postMessage({ n, value: StateFile.write(job) });
    drive.take(verdict);
    if (name === 'live') reply = { n, value: F.live(job) }; // nothing is asked first that could hold up the lines of a call
    else {
      await F.prepare(job);
      reply = { n, value: fakes.steps?.[name] ? fakes.steps[name](job, gate) : F.step(name, job) };
    }
  } catch (error) {
    reply = { n, error: { message: String(error?.message || error), code: error?.code, syscall: error?.syscall, system: error?.system } };
  }
  parentPort.postMessage({ ...reply, notes: F.takeNotes() });
});
parentPort.postMessage({ ready: true, naming: store.writersRequired() });
