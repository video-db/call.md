'use strict';

/** The call being recorded with its real live thread: a slow, a stuck and a missing disk, and what a crash leaves. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/store');
const { FakeCaptureClient, tick, until, useMeetingsDir } = require('./helpers');
const { setup, events, said, settled, stick } = require('./live-fixture.cjs');
const { slowDown, wait, counted } = require('./live-fakes.cjs');

test('A calls folder that takes half a second for every operation holds up neither Mute nor Pause nor the Stop click', async (t) => {
  const ctx = await setup(t, { timing: { finishWaitMs: 300 } }), { rec, m, root, flags } = ctx;
  Atomics.store(flags, 0, 500);
  const touched = [];
  const undo = slowDown(root, (name, args) => { // the main thread's own
    const { stack } = new Error();
    if (stack.includes('assertTempDir')) return; // tests only: that the folder is a temp one
    touched.push(name + ' ' + path.basename(String(args[0])) + stack);
    wait(500);
  });
  t.after(undo);
  let longest = 0, last = performance.now();
  const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  t.after(() => clearInterval(beat));
  const press = async (what, run) => {
    const at = performance.now();
    const answer = await run();
    assert.ok(performance.now() - at < 450, `${what} took ${Math.round(performance.now() - at)} ms, after ${touched}`);
    return answer;
  };
  assert.equal((await press('Mute', () => rec.setMuted('me', true))).ok, true);
  assert.equal(FakeCaptureClient.instances[0].capturing().mic, false);
  said(rec, m, 'them', 'While muted.');
  assert.equal((await press('Pause', () => rec.pause())).ok, true);
  assert.equal((await press('Resume', () => rec.resume())).ok, true);
  assert.equal((await press('Unmute', () => rec.setMuted('me', false))).ok, true);
  await tick(50);
  assert.deepEqual(touched, [], 'the main thread left the folder alone');
  assert.ok(longest < 400, `the main thread stood still for ${Math.round(longest)} ms`);
  const at = performance.now();
  const stopping = rec.stop('user');
  await until(() => rec.status === 'stopping' && !Object.values(FakeCaptureClient.instances[0].capturing()).some(Boolean), 450, 'the capture stops');
  assert.ok(performance.now() - at < 450);
  Atomics.store(flags, 0, 20); // the rest of this test needn't take minutes
  undo();
  await stopping;
  await until(() => store.readJson(path.join(m.dir, 'info.json')).status === 'processing', 20_000, 'the call is finished');
  assert.deepEqual(events(m).filter((e) => ['started', 'muted', 'transcript', 'paused', 'resumed', 'ended'].includes(e.t)).map((e) => e.t),
    ['started', 'muted', 'transcript', 'paused', 'resumed', 'muted', 'ended']);
});

test('Waiting saves are joined, and the newest state wins', async (t) => {
  const { rec, m, flags } = await setup(t);
  stick(flags, true);
  const names = ['First', 'Second', 'Third'].map((title) => rec.renameCall(m.id, title));
  for (let n = 0; n < 20; n += 1) said(rec, m, 'me', `Line ${n}.`);
  await tick(50);
  const turns = m.saves.number;
  stick(flags, false);
  assert.deepEqual(await Promise.all(names), [{ ok: true }, { ok: true }, { ok: true }]);
  await settled(m);
  assert.ok(m.saves.number - turns <= 2, 'one more turn has all of them');
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'Third');
  assert.equal(m.title, 'Third');
  assert.deepEqual(events(m).filter((e) => e.t === 'transcript').map((e) => e.text), Array.from({ length: 20 }, (_, n) => `Line ${n}.`));
  await rec.stop('user');
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'Third');
});

test('Stop writes what still waits before the call counts as saved, and Quit does too', async (t) => {
  for (const how of ['stop', 'quit']) {
    const { rec, m, flags, writes } = await setup(t);
    Atomics.store(flags, 0, 4);
    const saving = rec.renameCall(m.id, 'Named late');
    for (let n = 0; n < 10; n += 1) said(rec, m, 'me', `Line ${n}.`);
    await rec.setMuted('me', true);
    if (how === 'stop') assert.equal((await rec.stop('user')).saved, true);
    else await rec.shutdown({ deadline: performance.now() + 20_000 });
    assert.deepEqual(await saving, { ok: true });
    const info = store.readJson(path.join(m.dir, 'info.json')), kinds = events(m).map((e) => e.t);
    assert.deepEqual([info.status, info.title], ['processing', 'Named late']);
    assert.equal(kinds.filter((k) => k === 'transcript').length, 10);
    assert.deepEqual(kinds.slice(-2), ['muted', 'ended']);
    assert.match(fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'), /Line 9\./);
    assert.equal(fs.existsSync(path.join(m.dir, '.callmd-recording')), false);
    assert.equal(await writes.close(5000), true, 'every thread has ended');
    assert.equal(writes.ended, true);
  }
});

test('Stop answers after one lock, and no more waits for the drive than its files need', async (t) => {
  const counts = new Int32Array(new SharedArrayBuffer(12));
  const { rec, m } = await setup(t, { counts });
  for (let n = 0; n < 5; n += 1) said(rec, m, 'me', `Line ${n}.`);
  await settled(m);
  await until(() => m.job.placed, 5000, 'what Record wrote to be on the drive');
  const undo = counted(counts); // the main thread's own
  t.after(undo);
  counts.fill(0);
  assert.equal((await rec.stop('user')).saved, true);
  const [waits, locks, over] = counts;
  assert.equal(over, 1);
  // One for each of the four texts, one for the log, and one for the call's folder, which Windows doesn't have.
  assert.deepEqual({ waits, locks }, { waits: process.platform === 'win32' ? 5 : 6, locks: 1 });
});

/**
 * A calls folder where every wait for the drive takes ms, or fails while broken says so. main: those of the main thread;
 * begun and done: those in the background.
 */
function slowWaits(t, ms, broken = () => false) {
  const { fsyncSync, writeFileSync } = fs, { open } = fs.promises, seen = { main: [], begun: [], done: [] };
  t.mock.method(fs, 'fsyncSync', (fd) => { seen.main.push(new Error('fsync').stack); wait(ms); return fsyncSync(fd); });
  t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    if (options?.flush) { seen.main.push(new Error(String(file)).stack); wait(ms); }
    return writeFileSync(file, data, options);
  });
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args), { sync } = handle;
    if (String(file).split(path.sep).includes('Call.md')) handle.sync = async () => {
      seen.begun.push(path.basename(file));
      await tick(ms);
      if (broken()) throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'fsync' });
      await sync.call(handle);
      seen.done.push(path.basename(file));
    };
    return handle;
  });
  return seen;
}

test('A drive that takes 5 seconds for a wait: Mute, Pause and Stop right after Record reach the capture at once, and the call is saved', async (t) => {
  const counts = new Int32Array(new SharedArrayBuffer(12)), seen = slowWaits(t, 5000);
  const { rec, m } = await setup(t, { counts }), capture = FakeCaptureClient.instances[0];
  assert.deepEqual([seen.main, seen.begun, seen.done], [[], ['.callmd-recording'], []], 'the first wait has begun');
  const press = async (run, there) => {
    const at = Date.now(), answer = run();
    await until(there, 500, 'the capture');
    assert.ok(Date.now() - at < 250, `the capture had it after ${Date.now() - at} ms`);
    assert.equal((await answer).ok, true);
    return at;
  };
  const pressed = [await press(() => rec.setMuted('me', true), () => !capture.capturing().mic),
    await press(() => rec.pause(), () => !Object.values(capture.capturing()).some(Boolean))];
  await settled(m);
  const marks = events(m).filter((e) => ['muted', 'paused'].includes(e.t));
  assert.deepEqual(marks.map((e) => e.t), ['muted', 'paused'], 'they are in the log while the drive still waits');
  marks.forEach((e, i) => assert.ok(e.ts >= pressed[i] && e.ts - pressed[i] < 250, `${e.t} has the time of the press`));
  counts.fill(0);
  const at = Date.now();
  assert.equal((await rec.stop('user')).saved, true);
  assert.ok(Date.now() - at < 3000, 'Stop does not wait for the background');
  assert.deepEqual([seen.main, seen.begun, seen.done], [[], ['.callmd-recording'], []]);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'processing');
  assert.equal(counts[0], process.platform === 'win32' ? 5 : 7, 'the finish has waited for the calls folder itself');
});

test('A wait at Record that fails is tried again until it works, the call goes on, and nobody hears of it', async (t) => {
  let broken = true;
  const seen = slowWaits(t, 1, () => broken);
  const { rec, m, logs, flashes, notes } = await setup(t, { timing: { eventRetryMs: 20 } });
  await until(() => seen.begun.length > 3, 2000, 'more tries');
  said(rec, m, 'me', 'Hello.');
  await settled(m);
  const told = flashes.filter((f) => f.kind !== 'notice'); // the note to tell the others comes with every call
  assert.deepEqual([m.job.placed, seen.done, told, notes], [undefined, [], [], []]);
  assert.equal(logs.filter((l) => /not known to be on the drive/.test(l.msg)).length, 1);
  broken = false;
  await until(() => m.job.placed, 2000, 'the wait');
  assert.deepEqual(seen.done.slice(0, 3), ['.callmd-recording', 'events.jsonl', 'info.json']);
  assert.equal((await rec.stop('user')).saved, true);
  assert.equal(events(m).filter((e) => e.t === 'transcript').length, 1);
});

test('A call that goes on in a new folder waits for no drive on the main thread either, and its log is waited for too', async (t) => {
  const seen = slowWaits(t, 300);
  const { rec, m, dataDir } = await setup(t), { job } = m;
  said(rec, m, 'me', 'Before.');
  await settled(m);
  fs.renameSync(m.dir, path.join(dataDir, 'moved-away'));
  seen.begun.length = seen.done.length = 0;
  await until(() => { if (m.job === job) said(rec, m, 'me', 'Meanwhile.'); return m.job !== job; }, 8000, 'the call to move');
  assert.deepEqual(seen.main, []);
  await rec.setMuted('me', true);
  await settled(m);
  assert.equal(events(m).at(-1).t, 'muted');
  assert.equal(m.job.placed, undefined);
  await until(() => m.job.placed, 5000, 'the background');
  assert.ok(['.callmd-recording', 'events.jsonl', 'info.json'].every((name) => seen.done.includes(name)), String(seen.done));
  assert.deepEqual(seen.main, []);
  assert.equal((await rec.stop('user')).saved, true);
});

test('A name given while info.json is held for a moment is saved, and nobody hears that it failed', async (t) => {
  for (const [held, then] of [['a moment', 'on'], ['a moment', 'stop'], ['a moment', 'quit'], ['until after Stop', 'stop'], ['until after Stop', 'quit']]) {
    const { rec, m, flags, logs } = await setup(t, { timing: { eventRetryMs: then === 'on' ? 50 : 5000 } });
    Atomics.store(flags, 5, 3);
    const named = rec.renameCall(m.id, 'Named late');
    await until(() => logs.some((l) => l.msg === 'the call record waits to be written'), 2000, 'the first try');
    if (held === 'a moment') Atomics.store(flags, 5, 0);
    if (then === 'stop') assert.equal((await rec.stop('user')).saved, true);
    if (then === 'quit') await rec.shutdown({ deadline: performance.now() + 20_000 });
    assert.deepEqual(await named, { ok: true }, `held ${held}, then ${then}`);
    assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'Named late');
    assert.equal(rec.lastMeeting?.title ?? m.title, 'Named late');
    if (then === 'on') await rec.stop('user');
  }
});

test('A name right before Stop, while another program holds the lock that the live thread lets go: the call is saved, name and all', async (t) => {
  const { rec, m, flags, root } = await setup(t);
  said(rec, m, 'me', 'Hello.');
  await settled(m);
  Atomics.store(flags, 5, 5); // for longer than the live thread lives
  const named = rec.renameCall(m.id, 'New name');
  assert.equal((await rec.stop('user')).saved, true);
  assert.deepEqual(await named, { ok: true });
  assert.equal(await rec.writes.settled(5000), true, 'nothing waits any more');
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'New name');
  await until(() => !fs.readdirSync(root).some((name) => name.startsWith('.callmd-lock-')), 5000, 'every lock to be gone');
});

test('A name that info.json is held against for long: the person hears it, and the call keeps the name it had', async (t) => {
  const { rec, m, flags } = await setup(t, { timing: { eventRetryMs: 50, nameWaitMs: 200 } });
  Atomics.store(flags, 5, 3);
  const at = performance.now();
  assert.deepEqual(await rec.renameCall(m.id, 'Never'), { ok: false });
  assert.ok(performance.now() - at < 2000);
  Atomics.store(flags, 5, 0);
  await until(() => m.infoAt === m.infoSavedAt, 2000, 'the record');
  assert.equal(m.info.title, 'Price talk');
  await rec.stop('user');
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'Price talk');
});

test('While the disk never answers, Stop and Quit still do, and nothing says that the call was saved', async (t) => {
  const { rec, m, flags, writes, logs } = await setup(t, { timing: { finishWaitMs: 100 } });
  stick(flags, true);
  await rec.setMuted('me', true);
  await until(() => logs.some((l) => l.msg === 'events of the recording wait to be written'), 1000, 'the log says so');
  const at = performance.now();
  const stopped = await rec.stop('user');
  assert.ok(performance.now() - at < 2000);
  assert.equal(stopped.saved, false);
  assert.ok(rec.holdsUpdate('quit').includes('unfinished'), 'an update waits');
  await rec.shutdown({ deadline: performance.now() + 2500 });
  assert.ok(performance.now() - at < 6000);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'recording', 'the next launch finishes it');
  assert.equal(events(m).filter((e) => e.t === 'ended').length, 0);
  assert.equal(fs.existsSync(path.join(m.dir, '.callmd-recording')), true);
  void writes;
});

test('A stop whose lines come late is finished then, once', async (t) => {
  const { rec, m, flags, logs } = await setup(t, { timing: { finishWaitMs: 60 } });
  stick(flags, true);
  await rec.setMuted('me', true);
  assert.equal((await rec.stop('user')).saved, false);
  stick(flags, false);
  await until(() => store.readJson(path.join(m.dir, 'info.json')).status === 'processing', 5000, 'finished');
  assert.deepEqual(events(m).slice(-2).map((e) => e.t), ['muted', 'ended']);
  assert.ok(logs.some((l) => l.msg === 'the waiting events of the recording were written'));
  await until(() => !rec.holdsUpdate('quit').includes('unfinished'), 2000, 'nothing holds an update');
});

test('The call\'s folder goes while saves are on their way: they all end in the new one, and nothing in another call', async (t) => {
  for (const what of ['gone', 'replaced']) {
    const { rec, m, flags, root, logs } = await setup(t);
    said(rec, m, 'me', 'Before.');
    await settled(m);
    const was = m.dir, before = m.id;
    stick(flags, true);
    const named = rec.renameCall(m.id, 'New name');
    said(rec, m, 'me', 'On its way.');
    fs.rmSync(was, { recursive: true });
    if (what === 'replaced') {
      fs.mkdirSync(was);
      fs.writeFileSync(path.join(was, 'info.json'), JSON.stringify({ meeting_id: before, title: 'Another', status: 'processing', started_at: '2026-01-01T10:00:00.000Z', capture_session_id: 'cap-other' }));
      fs.writeFileSync(path.join(was, 'events.jsonl'), '{"t":"started","ts":1}\n');
    } else fs.utimesSync(root, new Date(), new Date());
    const other = what === 'replaced' ? fs.readdirSync(was).map((name) => [name, fs.readFileSync(path.join(was, name), 'utf8')]) : null;
    stick(flags, false);
    await until(() => logs.some((l) => l.msg === 'the live call goes on in a new folder'), 15_000, 'the move');
    said(rec, m, 'me', 'After.');
    await settled(m);
    const { ok } = await named; // while nobody can tell yet that the folder is gone, the name isn't saved, and that is said
    assert.equal(ok || what === 'gone', true);
    assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, ok ? 'New name' : 'Price talk');
    assert.deepEqual(events(m).filter((e) => e.t === 'transcript').map((e) => e.text), ['Before.', 'On its way.', 'After.']);
    if (other) assert.deepEqual(fs.readdirSync(was).map((name) => [name, fs.readFileSync(path.join(was, name), 'utf8')]), other);
    assert.equal((await rec.stop('user')).saved, true);
  }
});

test('Where no live thread can start, the main thread writes, and the log says so', async (t) => {
  const { rec, m, logs } = await setup(t, { thread: false });
  await until(() => logs.some((l) => /live thread ended, the main thread does its work/.test(l.msg)), 5000, 'the log');
  assert.equal(m.saves.ready, false);
  said(rec, m, 'me', 'Hello.');
  assert.equal(m.unwritten.length, 0, 'written at once');
  await rec.setMuted('me', true);
  assert.equal((await rec.stop('user')).saved, true);
  assert.deepEqual(events(m).slice(-3).map((e) => e.t), ['transcript', 'muted', 'ended']);
});

test('A live thread that ends in the middle of its work: no line is lost, and none is there twice', async (t) => {
  // At every one of its disk operations in turn, until the lines are written without it ending.
  for (let n = 1, ended = true; ended; n += 11) {
    const { rec, m, flags, logs, writes } = await setup(t);
    Atomics.store(flags, 2, 0);
    Atomics.store(flags, 3, n);
    const named = rec.renameCall(m.id, 'New name');
    for (let i = 0; i < 4; i += 1) said(rec, m, 'me', `Line ${i}.`);
    await settled(m);
    assert.deepEqual(await named, { ok: true });
    Atomics.store(flags, 3, 0);
    ended = logs.some((l) => l.msg === 'the live thread ended, the main thread does its work');
    assert.equal(ended || n > 11, true);
    assert.deepEqual(events(m).filter((e) => e.t === 'transcript').map((e) => e.text), [0, 1, 2, 3].map((i) => `Line ${i}.`), `after operation ${n}`);
    assert.equal((await rec.stop('user')).saved, true);
    assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'New name');
    assert.equal(await writes.close(5000), true, 'every thread has ended');
  }
});

test('Mute and Pause put their mark in line in the same step as the command, before any wait', async (t) => {
  const { rec, m } = await setup(t);
  for (const [press, mark] of [[() => rec.setMuted('me', true), 'muted'], [() => rec.pause(), 'paused']]) {
    const before = m.halts.length;
    const pressed = press();
    assert.equal(m.halts.length, before + 1, 'before anything else can run');
    assert.equal(m.halts.at(-1).t, mark);
    said(rec, m, 'them', `Right after ${mark}.`);
    await pressed;
  }
  await settled(m);
  assert.deepEqual(events(m).filter((e) => ['muted', 'paused', 'transcript'].includes(e.t)).map((e) => e.t), ['muted', 'transcript', 'paused', 'transcript']);
  await rec.stop('user');
});

test('A quiet call gets a small line after some seconds, and a click gets none more', async (t) => {
  const { rec, m } = await setup(t, { timing: { quietLineMs: 400 } });
  const quiet = () => events(m).filter((e) => e.t === 'quiet').length;
  m.lastLineAt = performance.now();
  rec.noteQuiet(m);
  assert.equal(quiet(), 0);
  await tick(420);
  rec.noteQuiet(m);
  await settled(m);
  assert.equal(quiet(), 1);
  await rec.pause();
  await tick(420);
  rec.noteQuiet(m);
  await settled(m);
  assert.equal(quiet(), 1, 'none while paused');
  await rec.stop('user');
  assert.doesNotMatch(fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'), /quiet/);
});

for (const what of ['the drive is unplugged', 'the drive is unplugged, and comes back', 'its folder is renamed', 'its folder is deleted', 'another calls folder is chosen']) {
  test(`After Stop, before its page's reply is saved, ${what}: Quit ends in its usual time, and with it every read that waits`, async (t) => {
    const open = new Set(), { withInfo } = store;
    t.mock.method(store, 'withInfo', (...args) => {
      const got = withInfo(...args);
      if (got?.then) { open.add(got); got.catch(() => {}).then(() => open.delete(got)); }
      return got;
    });
    let answer, asked = false;
    const reply = new Promise((resolve) => { answer = resolve; });
    const { rec, m, root } = await setup(t, { fetch: async (url) => {
      if (String(url).includes('/artifact')) { asked = true; await reply; }
      return { ok: true, json: async () => ({ id: 'example' }) };
    } });
    assert.equal((await rec.stop('user')).saved, true);
    await until(() => asked, 5000, 'the page is sent');
    assert.equal(await rec.writes.settled(5000), true, 'nothing waits any more');
    const away = root + ' away';
    // A next step may be writing in the folder by now, and Windows moves or removes none that is in use: then it is tried again.
    const once = (run) => until(() => { try { run(); return true; } catch (error) { if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(error.code)) throw error; return false; } }, 5000, what);
    if (what.startsWith('the drive')) await once(() => fs.renameSync(root, away));
    if (what === 'its folder is renamed') await once(() => fs.renameSync(m.dir, m.dir + ' mine'));
    if (what === 'its folder is deleted') await once(() => fs.rmSync(m.dir, { recursive: true, force: true }));
    if (what === 'another calls folder is chosen') useMeetingsDir();
    answer();
    await tick(600);
    assert.ok(open.size, 'the reply is kept for its call');
    if (what.endsWith('comes back')) {
      fs.renameSync(away, root);
      await until(() => JSON.stringify(store.readJson(path.join(m.dir, 'info.json'))).includes('example'), 5000, 'the page is saved in its call');
    }
    const at = performance.now();
    await rec.shutdown({ deadline: at + 5000 });
    assert.ok(performance.now() - at < 2500, `Quit took ${Math.round(performance.now() - at)} ms`);
    await until(() => !open.size, 1500, 'no read goes on');
    if (what !== 'the drive is unplugged, and comes back') assert.equal(fs.existsSync(m.dir), what === 'another calls folder is chosen', 'no folder is made again');
  });
}
