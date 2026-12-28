'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { CallWrites } = require('../lib/call-writes');
const { LiveSaves } = require('../lib/live-saves');
const L = require('../lib/meeting-lock');
const F = require('../lib/call-files');
const Gate = require('../lib/meeting-guard');
const Info = require('../lib/meeting-info');
const D = require('../lib/app-data');
const { folders, record, jobOf, finishing } = require('./call-fixture.cjs');
const { onlyHeld } = require('./helpers');

const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta', C = '2026-01-01-1014-gamma';
const FAST = { checkMs: 20, clearMs: 20 };
const soon = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(ok, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, 'in time: ' + ok);
    await soon(5);
  }
}
/** The app's side with a real thread. fakes: what thread-fakes.cjs replaces in it. */
async function app(t, { fakes, timing = FAST, ...options } = {}) {
  const at = folders();
  const flags = new Int32Array(new SharedArrayBuffer(12)), wakeFile = path.join(at.data, 'wake');
  const logs = [];
  const writes = new CallWrites({ dataDir: at.data, log: (level, text) => logs.push(text), timing,
    test: fakes ? { file: path.join(__dirname, 'thread-fakes.cjs'), flags, wake: wakeFile, ...fakes } : null, ...options });
  if (timing === FAST) onlyHeld(writes, flags);
  const wake = () => fs.writeFileSync(wakeFile, '');
  t.after(async () => { wake(); await writes.close(5000); });
  await writes.start();
  return { ...at, writes, flags, wake, logs, index: () => fs.readFileSync(path.join(at.root, 'index.md'), 'utf8') };
}
test('A disk operation made inside another one leaves the number odd until the outer one is over', () => {
  const { shared, noted, OPERATION } = require('../lib/addon-gate');
  const memory = shared(), seen = [];
  const see = () => seen.push(Atomics.load(memory, OPERATION));
  const inner = noted(memory, () => { see(); throw new Error('no'); });
  noted(memory, () => { see(); try { inner(); } catch {} see(); })();
  see();
  assert.deepEqual(seen.map(n => n % 2), [1, 1, 1, 0]);
  assert.equal(new Set(seen).size, 4, 'and different after every step');
});

const left = root => fs.readdirSync(root).filter(name => name.startsWith('.callmd'));

test('A call is finished, renamed and listed by the thread, in the order asked', async t => {
  const { writes, root, index } = await app(t);
  assert.equal(writes.mode, 'thread');
  const call = record(A);
  const ended = finishing(call);
  const write = t.mock.method(fs, 'writeFileSync'), rename = t.mock.method(fs, 'renameSync');
  const all = Promise.all([writes.run('finish', ended), writes.run('rename', { ...call.job, title: 'Mine', titleRevision: 'r' }), writes.run('row', call.job)]);
  assert.equal(writes.busy, true);
  const [done, renamed, listed] = await all;
  assert.deepEqual([done.info.status, renamed.info.title, listed], ['processing', 'Mine', true]);
  assert.match(index(), /Mine/);
  assert.equal(write.mock.callCount() + rename.mock.callCount(), 0, 'nothing written here after "ended"');
  assert.deepEqual([writes.busy, writes.stuckCalls(), left(root)], [false, [], []]);
});

test('A held call waits without holding up another, and its later commands keep their order', async t => {
  const { writes } = await app(t);
  const a = record(A), b = record(B);
  const order = [];
  Gate.withMutation(A, () => {}, a.job); // the lock is free
  const gate = path.join(path.dirname(a.dir), '.callmd-lock-' + require('../lib/paths').profileId(A));
  fs.mkdirSync(gate);
  fs.writeFileSync(path.join(gate, require('../lib/meeting-lock').token()), ''); // this launch holds it
  const first = writes.run('finish', finishing(a)).then(() => order.push('finish A'));
  const second = writes.run('rename', { ...a.job, title: 'Later' }).then(() => order.push('rename A'));
  await writes.run('finish', finishing(b)).then(() => order.push('finish B'));
  assert.deepEqual(order, ['finish B']);
  fs.rmSync(gate, { recursive: true });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['finish B', 'finish A', 'rename A']);
});

test('A held file is waited for only as long as asked, and not once the work is called off', async t => {
  const { writes } = await app(t);
  const call = record(A);
  const log = call.file('events.jsonl'), aside = log + '.aside';
  fs.renameSync(log, aside);
  fs.mkdirSync(log); // reading it fails
  await assert.rejects(writes.run('finish', finishing2(call), { waitMs: 100 }), error => ['EISDIR', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code));
  let off = false;
  Gate.refuse(A, false);
  const lockName = path.join(path.dirname(call.dir), '.callmd-lock-' + require('../lib/paths').profileId(A));
  fs.mkdirSync(lockName);
  fs.writeFileSync(path.join(lockName, require('../lib/meeting-lock').token()), '');
  const started = Date.now();
  await assert.rejects(writes.run('rename', { ...call.job, title: 'x' }, { waitMs: 100 }), { code: 'EBUSY' });
  assert.ok(Date.now() - started >= 95);
  const waiting = writes.run('rename', { ...call.job, title: 'x' }, { cancelled: () => off });
  await soon(50);
  off = true;
  assert.equal(await waiting, undefined);
});
// "ended" can't be added while its log is a folder.
const finishing2 = call => ({ ...call.job, claim: call.claim, ended: { ended_at: new Date().toISOString(), duration_sec: 1 }, exported: {}, page: false });

test('Commands for a call that is being recorded wait for the one that finishes it', async t => {
  const { writes } = await app(t);
  const call = record(A);
  writes.hold(A);
  let renamed = false;
  const later = writes.run('rename', { ...call.job, title: 'Mine' }).then(answer => { renamed = answer; });
  await soon(60);
  assert.equal(renamed, false);
  assert.equal((await writes.run('finish', finishing(call), { first: true })).info.title, 'alpha');
  await later;
  assert.equal(call.read().title, 'Mine');
});

test('A slow command made of many disk operations is never called stuck', async t => {
  // Not by the clock, as one operation can take long on a busy computer: the watch looks only when the test lets it, and
  // every read of the thread waits until it has looked as often as it may without calling one operation stuck.
  const { writes, logs, flags } = await app(t, { fakes: { paced: true }, timing: { checkMs: 1000, stuckChecks: 15, clearMs: 20 } });
  const call = record(A), job = finishing(call);
  t.mock.timers.enable({ apis: ['setInterval'] });
  Atomics.store(flags, 2, 1);
  let done = null, reads = 0;
  const work = writes.run('finish', job).then(answer => { done = answer; }, error => { done = { error }; });
  while (!done) {
    await new Promise(setImmediate);
    if (Atomics.load(flags, 0) === reads) continue;
    reads += 1;
    for (let looks = 0; looks < 15; looks += 1) t.mock.timers.tick(1000);
    Atomics.store(flags, 1, reads);
    Atomics.notify(flags, 1);
  }
  await work;
  t.mock.timers.reset();
  assert.equal(done.error, undefined);
  assert.equal(done.info.status, 'processing');
  assert.ok(reads > 5, 'it looked far more often than it may for one operation');
  assert.deepEqual(logs.filter(text => /thread/.test(text)), []);
});

test('A thread that answers after it was called stuck changes nothing more, and its gate is cleared only after it has ended', async t => {
  const { writes, flags, wake, root } = await app(t, { fakes: { block: 'metrics.md' } });
  const a = record(A), b = record(B);
  const failure = assert.rejects(writes.run('finish', finishing(a)), { code: 'ESTUCK' });
  const queued = assert.rejects(writes.run('rename', { ...a.job, title: 'Queued' }), { code: 'ESTUCK' });
  await until(() => Atomics.load(flags, 0) === 1);
  const done = await writes.run('finish', finishing(b)); // by the second thread
  await Promise.all([failure, queued]);
  assert.equal(done.info.status, 'processing');
  assert.deepEqual(writes.stuckCalls(), [A]);
  await assert.rejects(writes.run('rename', { ...a.job, title: 'New' }), { code: 'ESTUCK' });
  assert.throws(() => Gate.withMutation(A, assert.fail, a.job), { code: 'EBUSY' });
  assert.ok(left(root).some(name => name.startsWith('.callmd-lock-')), 'its gate stays');
  const files = fs.readdirSync(a.dir);
  wake();
  await until(() => !writes.stuck.has(A));
  assert.deepEqual(left(root), []);
  // At most the one operation it was in has completed.
  assert.ok(fs.readdirSync(a.dir).filter(name => !files.includes(name)).every(name => name === 'metrics.md'));
  assert.equal(a.read().status, 'recording');
  assert.deepEqual(writes.stuckCalls(), [A], 'still for the next launch');
  assert.ok(await writes.run('rename', { ...a.job, title: 'New' }), 'the call takes changes again');
});

test('The call a thread got stuck in is finished once at the next launch', async () => {
  const at = folders();
  F.useData(at.data);
  const run = spawnSync(process.execPath, ['-e', `
    const { CallWrites } = require('../lib/call-writes'), { record, finishing } = require('./call-fixture.cjs');
    const writes = new CallWrites({ dataDir: ${JSON.stringify(at.data)}, timing: ${JSON.stringify({ ...FAST, stuckChecks: 8 })},
      test: { file: require.resolve('./thread-fakes.cjs'), flags: new Int32Array(new SharedArrayBuffer(4)), wake: ${JSON.stringify(path.join(at.data, 'wake'))}, block: 'info.json' } });
    writes.start().then(() => writes.run('finish', finishing(record('${A}')))).catch(error => {
      console.log(error.code, writes.stuckCalls());
      process.kill(process.pid, 'SIGKILL');
    });`], { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: at.root }, encoding: 'utf8', timeout: 20000 });
  assert.match(run.stdout, /ESTUCK \[ '2026-01-01-1010-alpha' \]/, run.stderr);
  const dir = path.join(at.root, A), job = { ...jobOf(A), exported: { status: 'pending' }, page: true };
  assert.equal(Info.read(path.join(dir, 'info.json')).status, 'recording');
  await F.prepare(job);
  assert.equal(F.step('recover', job).info.duration_sec, 60);
  assert.equal(F.step('recover', job).already, true);
  assert.equal(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').match(/"t":"ended"/g).length, 1);
  assert.deepEqual(left(at.root), []);
});

test('A thread stuck while it takes the lock of a call: that call is refused, another one is saved', async t => {
  const lockOf = id => '.callmd-lock-' + require('../lib/paths').profileId(id);
  const { writes, wake } = await app(t, { fakes: { block: lockOf(A) } });
  const a = record(A), b = record(B);
  await assert.rejects(writes.run('finish', finishing(a)));
  assert.deepEqual(writes.stuckCalls(), [A]);
  assert.equal((await writes.run('finish', finishing(b))).info.status, 'processing');
  await assert.rejects(async () => writes.run('rename', { ...a.job, title: 'Mine', titleRevision: 'r' }));
  assert.equal(a.read().status, 'recording');
  wake();
});

test('A thread stuck in the list holds up no other call: its row waits for the next launch', async t => {
  const { writes, flags, root, wake } = await app(t, { fakes: { block: 'index.md' } });
  const a = record(A), b = record(B);
  await writes.run('finish', finishing(a));
  const failure = assert.rejects(writes.run('row', a.job), { code: 'ESTUCK' });
  await until(() => Atomics.load(flags, 0) === 1);
  const waits = writes.run('row', { id: B, source: b.source });
  await failure;
  assert.equal(await waits, 'waits');
  const done = await writes.run('finish', finishing(b));
  assert.equal(done.info.index_pending, true);
  assert.equal(await writes.run('row', b.job), 'waits', 'not asked while the list may be held');
  assert.deepEqual(writes.stuckCalls(), [], 'both calls are saved');
  assert.deepEqual(F.waiting().sort(), [A, B]);
  wake();
  await until(() => !writes.stuck.has(A));
  assert.deepEqual(left(root), []);
  assert.equal(await writes.run('row', b.job), true);
});

test('While a process that never exits holds the list, calls are saved, their rows wait, and the log says why once', async t => {
  const { writes, logs, root, index } = await app(t);
  const holder = spawn(process.execPath, ['-e', `const L = require(${JSON.stringify(require.resolve('../lib/meeting-lock'))});
    L.learn().then(() => { L.acquire(process.argv[1]); process.stdout.write('held'); }); setInterval(() => {}, 1000);`, path.join(root, '.callmd-index.lock')],
  { env: { ...process.env, CALL_MD_DEV: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  await once(holder.stdout, 'data');
  for (const id of [A, B]) {
    const call = record(id);
    assert.equal((await writes.run('finish', finishing(call))).info.index_pending, true);
    await assert.rejects(writes.run('row', call.job, { waitMs: 0 }));
    assert.equal((await writes.run('rename', { ...call.job, title: 'Mine', titleRevision: 'r' })).info?.title ?? call.read().title, 'Mine', 'only the list waits');
  }
  assert.deepEqual(logs.filter(text => /index lock/.test(text)), ["index lock held by a process that hasn't exited"]);
  assert.doesNotMatch(logs.join('\n'), /alpha|beta|callmd-index/, 'no name and no path');
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  writes.tidy([A, B]); // as the next launch does
  await until(() => !F.waiting().length && !writes.busy); // its commands are queued a moment later
  assert.match(index(), /alpha/);
  assert.match(index(), /beta/);
  assert.deepEqual(F.waiting(), []);
});

test('There is one second thread per launch: after it, everything waits for the next', async t => {
  const { writes } = await app(t, { fakes: { die: true } });
  const calls = [A, B, C].map(id => record(id));
  await assert.rejects(writes.run('dies', calls[0].job), { code: 'ESTUCK' });
  await assert.rejects(writes.run('dies', calls[1].job), { code: 'ESTUCK' });
  await assert.rejects(writes.run('finish', finishing(calls[2])), { code: 'ESTUCK' });
  assert.equal(calls[2].read().status, 'recording');
  assert.notEqual(writes.mode, 'main');
});

test('Where no thread can start, the main thread does its work for the whole launch', async t => {
  const { writes, index } = await app(t, { timing: { ...FAST, readyMs: 0 } });
  assert.equal(writes.mode, 'main');
  const call = record(A);
  await writes.run('finish', finishing(call));
  await writes.run('row', call.job);
  assert.match(index(), /alpha/);
});

test('A call that turns out to be in another call\'s folder keeps its commands back until it has moved, and its new name goes along', async t => {
  const { writes } = await app(t);
  const a = record(A), same = { capture_session_id: a.job.session, started_at: a.job.started };
  const b = record(B, { info: same });
  await writes.run('finish', finishing(b));
  const end = finishing(a);
  fs.writeFileSync(a.file('info.json'), JSON.stringify({ ...a.read(), title: 'Another', capture_session_id: 'somebody-else' }));
  writes.hold(A);
  const naming = writes.run('rename', { ...a.job, title: 'Mine', titleRevision: 'r' });
  assert.deepEqual(await writes.run('finish', { ...end, tell: true }, { first: true }), { another: true });
  await soon(50);
  assert.deepEqual([writes.holds.has(A), writes.busy], [true, true], 'the new name still waits');
  writes.moved(A, b.job);
  assert.equal((await naming).info.title, 'Mine');
  assert.deepEqual([b.read().title, a.read().title, writes.holds.has(A)], ['Mine', 'Another', false]);
});

test('Without a thread a test gets its answers at once, and a held file still waits', t => {
  const at = folders();
  const writes = new CallWrites({ dataDir: at.data, inline: true });
  const call = record(A);
  assert.equal(writes.run('finish', finishing(call)).info.status, 'processing');
  assert.equal(writes.run('row', call.job), true);
});

test('The calls folder goes away in the middle of a save, and comes back: the call is saved in this launch', async t => {
  const { writes, flags, wake, root } = await app(t, { fakes: { block: 'info.json' }, timing: {} });
  const a = record(A), finish = writes.run('finish', finishing(a));
  await until(() => Atomics.load(flags, 0) === 1);
  fs.renameSync(root, root + '-away');
  wake();
  await soon(300);
  fs.renameSync(root + '-away', root);
  assert.equal((await finish).info.status, 'processing');
  await until(() => !left(root).some(name => name.startsWith('.callmd-lock-')));
  assert.equal(Gate.withMutation(A, () => true, a.job), true, 'for the main thread too');
});

test('A live thread that was told to end, and is still inside a disk operation, keeps its lock until it has really ended', async t => {
  const { data, flags, wake } = await app(t), a = record(A), info = a.read();
  const saves = new LiveSaves({ dataDir: data, test: { file: path.join(__dirname, 'thread-fakes.cjs'), block: 'info.json', flags, wake: path.join(data, 'wake') } }).open();
  t.after(() => { wake(); return saves.over; });
  await until(() => saves.ready);
  const { threadId } = saves.worker;
  saves.run(a.log, { info: { ...info, title: 'Mine' }, lines: [], save: { base: Info.base(info), source: a.job.source } }, () => {});
  await until(() => Atomics.load(flags, 0) === 1);
  const over = saves.close();
  await soon(300);
  assert.ok(!L.threadsEnded().includes(threadId));
  assert.throws(() => Gate.withMutation(A, () => {}, a.job), { code: 'EBUSY' });
  wake();
  await over;
  assert.ok(L.threadsEnded().includes(threadId));
  assert.equal(Gate.withMutation(A, () => true, a.job), true);
});

test('Closing: a stuck thread is not waited for longer than asked, and says so', async t => {
  const { writes, flags, wake } = await app(t, { fakes: { block: 'metrics.md' } });
  const a = record(A), b = record(B);
  const failure = assert.rejects(writes.run('finish', finishing(a)), { code: 'ESTUCK' });
  await until(() => Atomics.load(flags, 0) === 1);
  await failure;
  await writes.run('finish', finishing(b));
  assert.equal(await writes.settled(1000), true, 'the stuck call is not waited for');
  const started = Date.now();
  assert.equal(await writes.close(100), false);
  assert.ok(Date.now() - started < 1000);
  await assert.rejects(writes.run('row', b.job), { code: 'ECLOSED' });
  wake();
  await until(() => writes.left.size === 0);
});

test('No addon call is made while a recording is starting, live or stopping', async t => {
  const trace = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trace-')), 'trace');
  const { writes } = await app(t, { fakes: { trace } });
  record(A);
  assert.equal(await writes.run('addon', { id: A }), true);
  assert.equal(await writes.recordingStarts(), true);
  await assert.rejects(writes.run('addon', { id: A }), { code: 'ERECORDING' });
  writes.recordingFinished();
  assert.equal(await writes.run('addon', { id: A }), true);
  assert.equal(fs.readFileSync(trace, 'utf8'), `addon ${A}\naddon ${A}\n`);
});

test('With Delete off the disk module is never loaded, on the main thread or the call thread', () => {
  // Who can load it at all: only a caller of disk-native.js, and none of them does.
  const lib = path.join(__dirname, '../lib'), scripts = path.join(__dirname, '../../scripts');
  const files = [path.join(__dirname, '../main.js'), path.join(scripts, 'callmd.mjs'), path.join(scripts, 'lib/common.mjs'), ...fs.readdirSync(lib).filter(name => name.endsWith('.js') && name !== 'disk-native.js').map(name => path.join(lib, name))];
  const users = files.filter(file => /disk-native(\.js)?['"]/.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(users.map(file => path.basename(file)).sort(), ['common.mjs', 'release.js']);
  for (const file of users) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /(diskNative|disk-native(\.js)?['"]\))\.load\b|\{[^}]*\bload\b[^}]*\} = require\([^)]*disk-native/, file);

  // And a whole call, with every native load of either thread written down.
  const at = folders(), trace = path.join(at.data, 'trace'), trap = path.join(at.data, 'trap.cjs');
  fs.writeFileSync(trace, '');
  fs.writeFileSync(trap, `const real = process.dlopen;
    process.dlopen = function (module, file, ...rest) { require('node:fs').appendFileSync(${JSON.stringify(trace)}, file + '\\n'); return real.call(process, module, file, ...rest); };`);
  const run = code => {
    const child = spawnSync(process.execPath, ['--require', trap, '-e', code], { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: at.root }, encoding: 'utf8', timeout: 20000 });
    assert.equal(child.status, 0, child.stderr);
    return fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(file => path.basename(file));
  };
  assert.deepEqual(run(`
    const { CallWrites } = require('../lib/call-writes'), { record, finishing, tryNow } = require('./call-fixture.cjs');
    require('../lib/recorder'); require('../lib/release');
    tryNow(process.env.CALL_MD_MEETINGS_DIR);
    const writes = new CallWrites({ dataDir: ${JSON.stringify(at.data)} });
    (async () => {
      await writes.start();
      if (writes.mode !== 'thread') throw new Error(writes.mode);
      const call = record('${A}');
      await writes.recordingStarts();
      await writes.run('finish', finishing(call));
      writes.recordingFinished();
      await writes.run('row', call.job);
      await writes.run('rename', { ...call.job, title: 'Mine', titleRevision: 'r' });
      await writes.close();
    })();`), []);
  // The trap itself works in both.
  assert.deepEqual(run(`
    const load = "try { process.dlopen({ exports: {} }, '/none/callmd_disk.node'); } catch {}";
    eval(load);
    new (require('node:worker_threads').Worker)(load, { eval: true });`), ['callmd_disk.node', 'callmd_disk.node']);
});

test('An addon call that never returns does not stop a recording, and is the last of this launch', async t => {
  const { writes, flags } = await app(t, { fakes: {} });
  record(A);
  const hangs = assert.rejects(writes.run('addonHangs', { id: A }), { code: 'ESTUCK' });
  await until(() => Atomics.load(flags, 0) === 2);
  const pressed = performance.now();
  assert.equal(await writes.recordingStarts(), false);
  const waited = performance.now() - pressed;
  assert.ok(waited < 1500, String(waited));
  const b = record(B);
  await hangs;
  assert.equal((await writes.run('finish', finishing(b))).info.status, 'processing');
  writes.recordingFinished();
  await assert.rejects(writes.run('addon', { id: B }), { code: 'ENOADDON' });
});

test("An addon crash in the second after Record leaves the recording's files intact", () => {
  const at = folders();
  const run = spawnSync(process.execPath, ['-e', `
    const { CallWrites } = require('../lib/call-writes'), { record, line } = require('./call-fixture.cjs');
    const flags = new Int32Array(new SharedArrayBuffer(4)), wake = ${JSON.stringify(path.join(at.data, 'wake'))};
    const writes = new CallWrites({ dataDir: ${JSON.stringify(at.data)}, test: { file: require.resolve('./thread-fakes.cjs'), flags, wake } });
    writes.start().then(async () => {
      record('${A}');
      writes.run('addonCrash', { id: '${A}' }).catch(() => {});
      while (Atomics.load(flags, 0) !== 3) await new Promise(resolve => setTimeout(resolve, 5));
      await writes.recordingStarts();
      const live = record('${B}');
      live.log.append(JSON.stringify(line(30, 'me', 'The last words before the crash.')));
      require('node:fs').writeFileSync(wake, '');
      setInterval(() => {}, 1000);
    });`], { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: at.root }, encoding: 'utf8', timeout: 20000 });
  assert.ok(run.signal === 'SIGKILL' || (process.platform === 'win32' && run.status), run.stderr);
  const events = fs.readFileSync(path.join(at.root, B, 'events.jsonl'), 'utf8');
  assert.match(events, /The last words before the crash/);
  assert.ok(events.endsWith('\n'));
  assert.equal(Info.read(path.join(at.root, B, 'info.json')).status, 'recording');
});

/** The recording app of this call is gone. */
function abandon(call) {
  const file = call.file(Gate.RECORDING), claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  const died = spawnSync(process.execPath, ['-e', "require('../lib/meeting-lock').learn().then(() => process.stdout.write(require('../lib/meeting-lock').token()))"], { cwd: __dirname, encoding: 'utf8' });
  fs.writeFileSync(file, JSON.stringify({ ...claim, owner: died.stdout }));
}

test('Action items ticked while the thread works on their call are all saved, in the order of the clicks', async t => {
  const { writes, data } = await app(t, { fakes: { slow: 5 } });
  const call = record(A);
  await writes.run('finish', finishing(call));
  fs.writeFileSync(call.file('summary.json'), JSON.stringify({ status: 'ready', summary: { actionItems: ['one', 'two', 'three'].map(text => ({ text })) } }));
  const opening = writes.run('review', { ...call.job, options: {} });
  await until(() => writes.current?.name === 'review');
  await soon(30); // it has the call's lock by now
  // Longer than a person would wait: the ticks come after the review, which can take long on a busy computer.
  const tick = (item, done) => D.setTick(data, A, item, done, (name, job, options) => writes.run(name, job, { ...options, waitMs: 60_000 }));
  const answers = await Promise.all([tick('one', true), tick('two', true), tick('three', true), tick('one', false)]);
  assert.deepEqual(answers, answers.map(() => ({ ok: true })));
  await opening;
  assert.deepEqual(JSON.parse(fs.readFileSync(call.file('actions.json'), 'utf8')), { done: ['two', 'three'] });
  assert.deepEqual(await tick('four', true), { ok: false, message: 'This action item is no longer in the summary.' });
});

test('A tick behind a step that waits for a held file is refused in its own time, and never saved after that', async t => {
  const { writes, data, flags } = await app(t, { fakes: { hold: ['events.jsonl'] } });
  const call = record(A);
  await writes.run('finish', finishing(call));
  fs.writeFileSync(call.file('summary.json'), JSON.stringify({ status: 'ready', summary: { actionItems: [{ text: 'one' }, { text: 'two' }] } }));
  const tick = (item, done, waitMs) => D.setTick(data, A, item, done, (name, job, options) => writes.run(name, job, { ...options, waitMs }));
  Atomics.store(flags, 2, 1e6);
  Atomics.store(flags, 1, 1);
  const event = writes.run('event', { ...call.job, event: { t: 'exported', ts: 1 } });
  await until(() => writes.queue[0]?.held);
  const began = performance.now();
  const second = tick('two', true, 5000);
  assert.deepEqual(await tick('one', true, 150), { ok: false });
  assert.ok(performance.now() - began < 1500, 'its turn never came');
  Atomics.store(flags, 1, 0);
  await event;
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(call.file('actions.json'), 'utf8')), { done: ['two'] });
});

test('An update waits for this launch\'s own call that cannot be saved, not for an old one that the disk or its record refuses: that one stays as it is, and the next launch tries it again', async t => {
  const { writes, flags, data } = await app(t, { fakes: { hold: ['info.json'] } });
  const old = record(A), own = record(B), broken = record(C);
  const refuse = () => { Atomics.store(flags, 2, 1e6); Atomics.store(flags, 1, 1); };
  const page = { exported: { status: 'pending' }, page: true };
  const onDisk = call => fs.readdirSync(call.dir).sort().map(name => [name, fs.readFileSync(call.file(name), 'utf8')]);
  abandon(old);
  abandon(broken);
  const before = onDisk(old);
  refuse();
  await assert.rejects(writes.run('recover', { ...old.job, ...page }, { waitMs: 60 }), { code: 'EBUSY' });
  assert.deepEqual(writes.stuckCalls(), []);
  await assert.rejects(writes.run('finish', finishing(own), { waitMs: 60 }), { code: 'EBUSY' });
  assert.deepEqual(writes.stuckCalls(), [B]);
  Atomics.store(flags, 1, 0);
  await writes.run('finish', finishing(own));
  assert.deepEqual(writes.stuckCalls(), []);
  const { capture_session_id, started_at, ...rest } = broken.read();
  fs.writeFileSync(broken.file('info.json'), JSON.stringify(rest));
  const damaged = { ...broken.job, session: null, started: null, ...page }, brokenBefore = onDisk(broken);
  await assert.rejects(writes.run('recover', damaged), { code: 'EDAMAGED' });
  assert.deepEqual(writes.stuckCalls(), []);
  // Still trying when Call.md quits: also not held.
  refuse();
  const trying = assert.rejects(writes.run('recover', { ...old.job, ...page }), { code: 'ESTUCK' });
  await until(() => writes.queue[0]?.held);
  await writes.close();
  await trying;
  assert.deepEqual(writes.stuckCalls(), []);
  assert.deepEqual(onDisk(old), before);

  const next = new CallWrites({ dataDir: data, log() {}, timing: { clearMs: FAST.clearMs } });
  t.after(() => next.close(5000));
  await next.start();
  assert.equal((await next.run('recover', { ...old.job, ...page })).info.status, 'processing');
  await assert.rejects(next.run('recover', damaged), { code: 'EDAMAGED' });
  assert.deepEqual(onDisk(broken), brokenBefore);
  assert.deepEqual(next.stuckCalls(), []);
});

test('An update waits for an old call whose recovery a thread got stuck in, after a try that was refused too', async t => {
  const { writes, flags, wake } = await app(t, { fakes: { block: 'info.json', hold: ['info.json'] } });
  const call = record(A);
  abandon(call);
  Atomics.store(flags, 2, 1e6);
  Atomics.store(flags, 1, 1);
  const stuck = assert.rejects(writes.run('recover', { ...call.job, exported: { status: 'pending' }, page: true }), { code: 'ESTUCK' });
  await until(() => writes.queue[0]?.held);
  assert.deepEqual(writes.stuckCalls(), []);
  Atomics.store(flags, 1, 0);
  await stuck;
  assert.deepEqual(writes.stuckCalls(), [A]);
  wake();
});
