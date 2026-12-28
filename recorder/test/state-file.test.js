'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { StateFile } = require('../lib/state-file');
const { harness } = require('./state-harness.cjs');

const soon = ms => new Promise(resolve => setTimeout(resolve, ms));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** state.json written by a real thread. fakes: what thread-fakes.cjs replaces in it. */
async function saver(t, { fakes, start = true, ...options } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-state-'));
  const file = path.join(dataDir, 'state.json'), wakeFile = path.join(dataDir, 'wake');
  const flags = new Int32Array(new SharedArrayBuffer(12)), logs = [];
  const state = new StateFile({ dataDir, log: (level, text) => logs.push(text),
    test: fakes ? { file: path.join(__dirname, 'thread-fakes.cjs'), flags, wake: wakeFile, ...fakes } : null, ...options });
  const wake = () => fs.writeFileSync(wakeFile, '');
  t.after(async () => { wake(); await state.close(5000); });
  if (start) await state.start();
  return { state, dataDir, file, flags, wake, logs };
}

test('The thread writes the file, and nothing is written on the main thread', async t => {
  const { state, file } = await saver(t);
  assert.equal(state.ready, true);
  const calls = ['writeFileSync', 'renameSync', 'readFileSync', 'mkdirSync', 'chmodSync'].map(name => t.mock.method(fs, name));
  state.save({ status: 'recording' });
  assert.equal(await state.written(5000), true);
  assert.deepEqual(calls.map(call => call.mock.callCount()), [0, 0, 0, 0, 0]);
  calls.forEach(call => call.mock.restore());
  assert.deepEqual(read(file), { status: 'recording' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('Saves keep their order: one is under way, the ones that wait become the newest', async t => {
  const { state, file } = await saver(t, { fakes: { every: 5 } });
  const seen = [];
  const watch = setInterval(() => { try { const { n } = read(file); if (seen.at(-1) !== n) seen.push(n); } catch { /* not there yet */ } }, 1);
  for (let n = 1; n <= 200; n++) state.save({ n });
  assert.equal(await state.written(10_000), true);
  assert.equal(read(file).n, 200);
  await soon(30);
  clearInterval(watch);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), 'never back to an older one');
  assert.ok(seen.length <= 3, `joined, not 200 writes: ${seen}`);
});

test('What is saved is the state at that moment, also when the object changes later', async t => {
  const { state, file } = await saver(t, { fakes: { every: 5 } });
  const value = { status: 'recording', meeting: { muted: { me: false } } };
  state.save({ first: true });
  state.save(value);
  value.meeting.muted.me = true;
  await state.written(5000);
  assert.equal(read(file).meeting.muted.me, false);
});

test('A reader in another thread never finds half a file or none', async t => {
  const { state, file } = await saver(t);
  state.save({ n: 0, pad: 'x'.repeat(200_000) });
  await state.written(5000);
  const reader = new Worker(`
    const fs = require('node:fs'), { workerData, parentPort } = require('node:worker_threads');
    let on = true, reads = 0; const bad = [];
    parentPort.on('message', () => { on = false; });
    (function look() {
      for (let i = 0; i < 20; i++) {
        try { const v = JSON.parse(fs.readFileSync(workerData, 'utf8')); if (v.pad.length !== 200000) bad.push('short'); reads++; }
        catch (error) { if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) bad.push(String(error)); } // Windows refuses a read during the rename
      }
      if (on) setImmediate(look); else { parentPort.postMessage({ reads, bad }); parentPort.close(); }
    })();`, { eval: true, workerData: file });
  for (let n = 1; n <= 100; n++) {
    state.save({ n, pad: 'x'.repeat(200_000) });
    if (n % 10 === 0) await state.written(5000);
    else await soon(1);
  }
  const answer = new Promise(resolve => reader.once('message', resolve));
  reader.postMessage('stop');
  const { reads, bad } = await answer;
  assert.deepEqual(bad, []);
  assert.ok(reads > 20, `${reads} reads`);
});

test('A slow disk, 500 ms for each operation, never holds up the main thread', async t => {
  const { state, file } = await saver(t, { fakes: { every: 500 } });
  let longest = 0;
  for (let n = 1; n <= 20; n++) {
    const from = performance.now();
    state.save({ n });
    longest = Math.max(longest, performance.now() - from);
    await soon(5);
  }
  assert.ok(longest < 50, `${longest} ms`);
  assert.equal(await state.written(100), false, 'still being written');
  assert.equal(fs.existsSync(file), false);
  await state.close(50);
});

test('Quit writes what still waits', async t => {
  const { state, file } = await saver(t, { fakes: { every: 10 } });
  state.save({ n: 1 });
  state.save({ n: 2, status: 'idle' });
  assert.equal(await state.close(5000), true);
  assert.deepEqual(read(file), { n: 2, status: 'idle' });
  assert.equal(state.ended, true);
  state.save({ n: 3 }); // after the end: nothing is written, and nothing throws
  await soon(30);
  assert.equal(read(file).n, 2);
});

test('With a stuck disk Quit goes on in its time, and the thread is known not to have ended', async t => {
  const { state, file, flags, wake } = await saver(t, { fakes: { block: 'state.json' } });
  state.save({ n: 1 });
  while (Atomics.load(flags, 0) !== 1) await soon(5);
  state.save({ n: 2 });
  const from = performance.now();
  assert.equal(await state.close(300), false);
  assert.ok(performance.now() - from < 1500);
  assert.equal(state.ended, false, 'exitNow ends the process itself then');
  assert.equal(fs.existsSync(file), false);
  wake();
});

test('Where no thread can start, the main thread writes at once and the log says so one time', async t => {
  const { state, file, logs } = await saver(t, { fakes: { file: path.join(__dirname, 'not-there.cjs') } });
  assert.equal(state.ready, false);
  state.save({ n: 1 });
  assert.equal(read(file).n, 1);
  state.save({ n: 2 });
  assert.equal(read(file).n, 2);
  assert.equal(await state.written(100), true);
  assert.equal(logs.filter(text => /main thread/.test(text)).length, 1);
});

test('Until the thread is ready the main thread writes, as before, and then the thread does', async t => {
  const { state, file } = await saver(t, { start: false });
  const started = state.start();
  state.save({ n: 1 });
  assert.equal(read(file).n, 1);
  await started;
  const write = t.mock.method(fs, 'writeFileSync');
  state.save({ n: 2 });
  assert.equal(await state.written(5000), true);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(read(file).n, 2);
});

test('A thread that ends by itself in the middle of a save: the main thread writes it, or the newer one', async t => {
  const { state, file, logs } = await saver(t, { fakes: { every: 100 } });
  state.save({ n: 1 });
  state.save({ n: 2 });
  state.worker.terminate();
  assert.equal(await state.written(5000), true);
  assert.equal(read(file).n, 2);
  state.save({ n: 3 });
  assert.equal(read(file).n, 3);
  assert.equal(logs.filter(text => /main thread/.test(text)).length, 1);
});

test('A file that is held for a moment is tried again, and a newer state goes first', async t => {
  const { state, file, flags, logs } = await saver(t, { fakes: { hold: ['state.json'] } });
  Atomics.store(flags, 2, 3);
  Atomics.store(flags, 1, 1);
  state.save({ n: 1 });
  await soon(20);
  state.save({ n: 2 });
  assert.equal(await state.written(10_000), true);
  assert.equal(read(file).n, 2);
  assert.deepEqual(logs, []);
});

test('A write that fails is logged without the state in it, and the next one works', async t => {
  const { state, dataDir, file, logs } = await saver(t);
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, 'x'), '');
  state.save({ last_meeting: { title: 'Secret plan' } });
  await state.written(3000);
  assert.ok(logs.some(text => /state/.test(text)));
  assert.ok(!JSON.stringify(logs).includes('Secret plan'));
  fs.rmSync(file, { recursive: true });
  state.save({ n: 2 });
  assert.equal(await state.written(5000), true);
  assert.equal(read(file).n, 2);
  assert.deepEqual(fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp')), []);
});

// ------------------------------------------------------------------ in the app

test('Mute, Pause, Resume and Stop answer without the write of state.json, and leave no disk call for it', async t => {
  const app = await harness(t, { fakes: { every: 500 } });
  await app.record();
  const calls = app.countCalls('state.json');
  for (const [name, click] of [['mute', () => app.rec.setMuted('me', true)], ['pause', () => app.rec.pause()], ['resume', () => app.rec.resume()]]) {
    const from = performance.now();
    assert.equal((await click()).ok, true, name);
    assert.ok(performance.now() - from < 400, `${name}: ${performance.now() - from} ms`);
  }
  assert.deepEqual(calls(), [], 'not written and not read on the main thread');
  await app.close(50);
});

test('GET /status answers after its state is on the disk, for doctor and the start of a session', async t => {
  const app = await harness(t, { fakes: { every: 10 } });
  await app.record();
  await app.rec.pause(); // a save is under way
  const asked = new Date().toISOString();
  const answer = await app.status();
  const saved = read(app.stateFile);
  assert.ok(saved.updated_at >= asked, 'the state at the question or a newer one');
  assert.deepEqual([saved.status, saved.meeting.id], ['paused', answer.meeting.id]);
  assert.equal(answer.status, 'paused');
});

test('GET /status answers within its limit with the newest state when the disk is stuck', async t => {
  const app = await harness(t, { fakes: { block: 'state.json' } });
  await app.record();
  const from = performance.now();
  const answer = await app.status();
  const took = performance.now() - from;
  assert.equal(answer.status, 'recording');
  assert.ok(took >= 900 && took < 1400, `${took} ms: the plugin's shortest wait is 1500`);
});

test('The last call is kept while another is recorded, and comes back at the next launch', async t => {
  const app = await harness(t);
  const first = await app.record('First');
  await app.rec.stop('user');
  await app.record('Second');
  await app.written();
  assert.equal(read(app.stateFile).last_meeting.id, first.id);
  await app.rec.shutdown();
  await app.close();
  const next = await harness(t, { dataDir: app.dataDir });
  next.rec.publish();
  await next.written();
  assert.equal(read(next.stateFile).last_meeting.title, 'Second');
});

test('A deleted call: its name is off the disk before the Delete goes on, and no waiting save brings it back', async t => {
  const app = await harness(t, { fakes: { every: 10, flushes: true } });
  const call = await app.record('Secret plan');
  await app.rec.stop('user');
  await app.written();
  assert.equal(app.flushes(), 0, 'an ordinary save is not flushed');
  app.rec.publish(); // under way
  app.rec.publish(); // waits, both with the name in them
  await app.rec.forgetLast(call.id);
  assert.ok(!fs.readFileSync(app.stateFile, 'utf8').includes('Secret plan'));
  assert.ok(app.flushes() > 0, 'on the drive, not only handed over: the journal of the Delete ends after this');
  app.rec.publish();
  await app.written();
  assert.equal(read(app.stateFile).last_meeting, null);
});

test('A Delete of an earlier call leaves the last one', async t => {
  const app = await harness(t);
  const first = await app.record('First');
  await app.rec.stop('user');
  const second = await app.record('Second');
  await app.rec.stop('user');
  await app.rec.forgetLast(first.id);
  await app.written();
  assert.equal(read(app.stateFile).last_meeting.id, second.id);
});

test('With a stuck disk the Delete is told so, a recording starts and pauses meanwhile, and the next launch finishes it', async t => {
  const app = await harness(t);
  const call = await app.record('Secret plan');
  await app.rec.stop('user');
  await app.rec.shutdown();
  await app.close();
  const stuck = await harness(t, { dataDir: app.dataDir, fakes: { block: 'state.json' } });
  stuck.rec.publish();
  let answer = null;
  const forgetting = stuck.rec.forgetLast(call.id, { waitMs: 1500 }).then(() => { answer = 'done'; }, error => { answer = error.code; });
  const from = performance.now();
  await stuck.record('Next');
  assert.equal((await stuck.rec.pause()).ok, true);
  assert.ok(performance.now() - from < 1000, 'not held up');
  assert.equal(answer, null, 'still waiting');
  await forgetting;
  assert.equal(answer, 'EBUSY');
  stuck.wake();
  await stuck.rec.shutdown();
  await stuck.close();
  const next = await harness(t, { dataDir: app.dataDir });
  next.rec.publish();
  await next.rec.forgetLast(call.id); // Delete does it again: its journal is still there
  assert.ok(!fs.readFileSync(next.stateFile, 'utf8').includes('Secret plan'));
});

for (const end of ['crash', 'quit']) {
  test(`After a Delete and a ${end} with saves waiting, the name is not back at the next launch`, async t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-state-'));
    const child = spawnSync(process.execPath, ['-e', `
      const { harness } = require(${JSON.stringify(path.join(__dirname, 'state-harness.cjs'))});
      process.env.TMPDIR = process.env.TEMP = process.env.TMP = ${JSON.stringify(os.tmpdir())}; // this test's own folder
      (async () => {
        const app = await harness({ after() {} }, { dataDir: ${JSON.stringify(dataDir)}, fakes: { every: 5 } });
        const call = await app.record('Secret plan');
        await app.rec.stop('user');
        for (let n = 0; n < 5; n++) app.rec.publish();
        await app.rec.forgetLast(call.id);
        for (let n = 0; n < 5; n++) app.rec.publish();
        if (${end === 'crash'}) process.kill(process.pid, 'SIGKILL');
        await app.rec.shutdown();
        await app.close();
        process.exit(0);
      })().catch(error => { console.error(error); process.exit(3); });`], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, CALL_MD_MEETINGS_DIR: '' } });
    if (end === 'quit') assert.equal(child.status, 0, child.stderr);
    else assert.ok(child.status !== 3 && child.status !== 0, child.stderr);
    assert.ok(fs.existsSync(path.join(dataDir, 'state.json')));
    const next = await harness(t, { dataDir });
    next.rec.publish();
    await next.written();
    assert.ok(!fs.readFileSync(next.stateFile, 'utf8').includes('Secret plan'));
    assert.equal(read(next.stateFile).last_meeting, null);
  });
}
