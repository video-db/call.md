'use strict';

/**
 * The call thread: runs the steps of call-files.js away from the main thread, one at a time, as
 * call-writes.js sends them. It writes nothing on its own. The start and end of every disk
 * operation are noted in shared memory, so the main thread can tell a slow step from a stuck one.
 * The steps of a Delete are in delete-thread.js.
 */

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { AddonGate, noted } = require('./addon-gate');

const { memory, dataDir, addon, naming, version, test } = workerData;
const fakes = test ? require(test.file)(test) : {}; // tests replace disk operations and add steps
for (const name of Object.keys(fs)) {
  if (!name.endsWith('Sync') || typeof fs[name] !== 'function') continue;
  const run = fs[name];
  fs[name] = Object.assign(noted(memory, run), run);
  if (run.native) fs[name].native = noted(memory, run.native);
}

const F = require('./call-files');
const store = require('./store');
const drive = require('./drive');
const stage = require('./meeting-stage');
const gate = new AddonGate(memory, { allowed: addon });
F.useData(dataDir);
let deletes = null;
/** Delete's own steps, read only when one is asked for. */
const deleting = name => (/^delete[A-Z]/.test(name) ? (deletes ??= require('./delete-thread')(gate, { dataDir, version, load: fakes.load })) : null);
if (naming) store.requireWriters({ throws: naming === 'throw', log: F.note });

parentPort.on('message', async ({ n, name, job, verdict }) => {
  let reply;
  try {
    drive.take(verdict);
    await F.prepare(job);
    const own = deleting(name);
    await own?.prepare(name);
    const run = fakes.steps?.[name] ?? own?.steps[name];
    reply = { n, value: run ? run(job, gate) : F.step(name, job) };
  } catch (error) {
    reply = { n, error: { message: String(error?.message || error), code: error?.code, syscall: error?.syscall, system: error?.system, reason: error?.reason } };
  }
  parentPort.postMessage({ ...reply, stages: stage.checked(), notes: F.takeNotes() });
});
parentPort.postMessage({ ready: true, naming: store.writersRequired() });
