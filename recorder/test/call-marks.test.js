'use strict';

/**
 * A call that ended with a Stop or a Quit keeps the lines VideoDB stored, also when its drive had failed before that and its
 * last lines never reached the log (lib/call-marks.js). Nothing said while muted comes back with them.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setup, events, said, settled, stick } = require('./live-fixture.cjs');
const { tick, until, recorderDied, useMeetingsDir } = require('./helpers');
const { T0, folders, line, record, jobOf, tryNow } = require('./call-fixture.cjs');
const { CAPTURE_DOWN_NOTICE } = require('../lib/mix');
const F = require('../lib/call-files');
const Marks = require('../lib/call-marks');
const T = require('../lib/transcript');
const store = require('../lib/store');

const page = { exported: { status: 'pending' }, page: true };
const DRIVE = { full: (flags, on) => Atomics.store(flags, 5, on ? 1 : 0), held: (flags, on) => Atomics.store(flags, 5, on ? 2 : 0), stuck: stick };
const left = (dataDir) => Marks.names(dataDir);
const kinds = (log) => log.map((e) => e.t);
const texts = (log) => log.filter((e) => e.t === 'transcript').map((e) => e.text);

/** The next launch, with a good drive. The call is finished, and the stand-ins give back what VideoDB and the recording have. */
function nextLaunch({ m, dataDir, root }, { stored = {}, words = [] } = {}) {
  F.useData(dataDir);
  useMeetingsDir(root);
  tryNow(root);
  assert.equal(F.step('recover', { ...jobOf(m.id), ...page }).info.status, 'processing');
  const file = path.join(m.dir, 'info.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), stored_lines: { status: 'pending' }, export: { status: 'ready', source: 'file', length_sec: 60 } }));
  for (const side of ['me', 'them']) F.step('stored', { ...jobOf(m.id), side, lines: stored[side] || [], whole: true, edgeMs: 1500, ...(side === 'them' ? { status: 'read' } : {}) });
  F.step('fill', { ...jobOf(m.id), words });
  return events(m);
}

for (const [how, end] of [['full', 'Stop'], ['stuck', 'Stop'], ['held', 'Stop'], ['held', 'Quit'], ['stuck', 'Quit']]) {
  test(`The drive is ${how} before ${end}: the next launch brings back what was said, and nothing from a muted time`, async (t) => {
    const ctx = await setup(t, { timing: { finishWaitMs: 300, eventRetryMs: 200 } });
    const { rec, m, flags, dataDir } = ctx;
    const stored = { me: [], them: [] }, say = (side, text) => {
      const now = Date.now();
      stored[side].push({ text, start: now - 400, end: now - 100 });
      said(rec, m, side, text, now - 400, now - 100);
    };
    await tick(500);
    say('them', 'Before one.');
    await settled(m);
    DRIVE[how](flags, true);
    await tick(500);
    say('them', 'Later one.');
    rec.notice(m, 'error', CAPTURE_DOWN_NOTICE); // lost too: words from the recording can be from its middle
    await rec.setMuted('me', true);
    await tick(100);
    const at = Date.now();
    stored.me.push({ text: 'Secret words.', start: at, end: at + 4000 });
    say('them', 'Later two.');
    if (end === 'Stop') assert.equal((await rec.stop('user')).saved, false);
    await rec.shutdown({ deadline: performance.now() + 3500 });
    assert.ok(!kinds(events(m)).includes('ended'), 'it never reached the log');
    assert.equal(left(dataDir).length, 1);
    const kept = path.join(dataDir, 'call-marks', left(dataDir)[0]), text = fs.readFileSync(kept, 'utf8');
    assert.doesNotMatch(text, /Later|Before|Price|price-talk/, 'no words, no title');
    DRIVE[how](flags, false);
    recorderDied(m.dir);
    const claim = path.join(m.dir, '.callmd-recording'), claimed = fs.readFileSync(claim);

    const sec = (ms) => (ms - m.startedAt) / 1000;
    const words = ['Opening.', 'Recorded.'].map((word, i) => ({ word, start: i ? sec(at) + 1 : 0.1, end: i ? sec(at) + 1.5 : 0.4 }));
    const log = nextLaunch(ctx, { stored, words });
    assert.deepEqual(texts(log).sort(), ['Before one.', 'Later one.', 'Later two.']);
    assert.deepEqual(kinds(log).filter((kind) => ['muted', 'ended'].includes(kind)), ['muted', 'ended']);
    assert.ok(log.find((e) => e.t === 'ended').kept);
    assert.match(fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'), /Later two/);
    assert.deepEqual(left(dataDir), [], 'nothing stays outside the call');

    // Cut off right after the marks were added: the same steps again add nothing twice.
    fs.writeFileSync(kept, text);
    fs.writeFileSync(claim, claimed);
    const file = path.join(m.dir, 'info.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), status: 'recording' }));
    assert.deepEqual(kinds(nextLaunch(ctx, { stored, words })), kinds(log));
    assert.deepEqual(left(dataDir), []);
  });
}

test('A log that comes free during Quit gets everything, and Quit is over then', async (t) => {
  const { rec, m, flags, dataDir, root } = await setup(t, { timing: { finishWaitMs: 5000 } });
  DRIVE.held(flags, true);
  for (let n = 0; n < 7; n += 1) said(rec, m, 'them', `Line ${n}.`);
  await rec.setMuted('me', true);
  const began = performance.now();
  setTimeout(() => DRIVE.held(flags, false), 7000);
  await rec.shutdown({ deadline: began + 20_000 });
  assert.ok(performance.now() - began < 12_000);
  const log = events(m);
  assert.equal(texts(log).length, 7);
  assert.deepEqual(kinds(log).slice(-2), ['muted', 'ended']);
  assert.ok(!log.at(-1).kept);
  recorderDied(m.dir);
  assert.deepEqual(kinds(nextLaunch({ m, dataDir, root })), kinds(log), 'the next launch finishes it from its log alone');
  assert.deepEqual(left(dataDir), []);
});

test('A drive that stands still for 7 seconds at Quit: the call is finished before Call.md closes', async (t) => {
  const { rec, m, flags, dataDir } = await setup(t, { timing: { finishWaitMs: 5000 } });
  stick(flags, true);
  said(rec, m, 'them', 'The last line.');
  await rec.setMuted('me', true);
  const began = performance.now();
  setTimeout(() => stick(flags, false), 7000);
  await rec.shutdown({ deadline: began + 20_000 });
  assert.deepEqual(kinds(events(m)).slice(-3), ['transcript', 'muted', 'ended']);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'processing');
  assert.deepEqual(left(dataDir), []);
});

test('A slow drive at Quit, with 120 and with 200 ms for every operation: every line, the mute and "ended" are in the log', async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CALL_MD_') || name === 'CALL_MD_ANALYTICS'));
  await Promise.all(['120', '200'].map((ms) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'live-crash.cjs'), 'slow', ms], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    child.on('close', () => {
      try {
        const { log } = JSON.parse(out);
        assert.deepEqual(texts(log), [0, 1, 2, 3].map((n) => `Line ${n}.`), ms);
        assert.deepEqual(kinds(log).slice(-2), ['muted', 'ended'], ms);
        resolve();
      } catch (error) { reject(error); }
    });
  })));
});

test('300 lines that wait are written at once, also at Quit with 20 ms for every operation', async (t) => {
  const { rec, m, flags } = await setup(t, { timing: { finishWaitMs: 5000 } });
  stick(flags, true);
  for (let n = 0; n < 300; n += 1) said(rec, m, n % 2 ? 'me' : 'them', `Line ${n}.`);
  await rec.setMuted('me', true);
  Atomics.store(flags, 0, 20);
  stick(flags, false);
  await rec.shutdown({ deadline: performance.now() + 8000 });
  const log = events(m);
  assert.deepEqual(texts(log), Array.from({ length: 300 }, (_, n) => `Line ${n}.`));
  assert.deepEqual(kinds(log).slice(-2), ['muted', 'ended']);
});

// ------------------------------------------------------------ what the next launch believes

const A = '2026-01-01-1010-alpha';
const mark = (sec, muted) => ({ ts: T0 + sec * 1000, t: 'muted', src: 'me', muted });
const ended = { ts: T0 + 60_000, t: 'ended', reason: 'user', duration_sec: 60 };
const back = { start: T0 + 40_000, end: T0 + 42_000, text: 'Said later.' };

/** A call that is left as recording, with one mute in its log, and a file with that and two more marks. */
async function leftCall({ id = A, change = {}, marks = [mark(5, true), mark(10, false), mark(30, true)], log = [mark(5, true)] } = {}) {
  const at = folders();
  F.useData(at.data);
  const call = record(id, { events: [...log, line(20, 'them', 'In the log.')] });
  recorderDied(call.dir);
  const info = call.read();
  const file = Marks.fileOf(at.data, info.capture_session_id);
  await Marks.reserve(file);
  const write = () => Marks.write(file, { info: { ...info, ...change.info }, id: change.id || id, marks, ended });
  return { call, file, data: at.data, write };
}
/** Whether a line VideoDB stored after the last one in the log comes back. */
function comesBack(call) {
  F.step('recover', { ...jobOf(call.id), ...page });
  const info = call.read();
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...info, stored_lines: { status: 'pending' } }));
  F.step('stored', { ...jobOf(call.id), side: 'them', lines: [back], whole: true, edgeMs: 1500, status: 'read' });
  const log = store.readJsonLines(call.file('events.jsonl'));
  assert.equal(log.filter((e) => e.t === 'ended').length, 1);
  return texts(log).includes(back.text);
}

test('Only a whole file of this recording, in this folder, whose marks go on from the log\'s is believed', async () => {
  const good = await leftCall();
  await good.write();
  assert.equal(comesBack(good.call), true);
  assert.deepEqual(store.readJsonLines(good.call.file('events.jsonl')).filter((e) => e.t === 'muted').map((e) => e.muted), [true, false, true], 'each mark once, in order');

  const refused = {
    'never written': async () => leftCall(),
    'cut short': async () => { const at = await leftCall(); await at.write(); fs.truncateSync(at.file, 150); return at; },
    'half of it is old': async () => { const at = await leftCall(); await at.write(); const b = fs.readFileSync(at.file); b.fill(' ', 120, 160); fs.writeFileSync(at.file, b); return at; },
    'another recording': async () => { const at = await leftCall({ change: { info: { capture_session_id: 'cap-other' } } }); await at.write(); return at; },
    'another start': async () => { const at = await leftCall({ change: { info: { started_at: '2026-01-01T09:00:00.000Z' } } }); await at.write(); return at; },
    'the recording went on in another folder': async () => { const at = await leftCall({ change: { id: '2026-01-01-1010-alpha-2' } }); await at.write(); return at; },
    'the log has a mark that it lacks': async () => { const at = await leftCall({ marks: [mark(10, false)] }); await at.write(); return at; },
    'a mark is missing in the log': async () => { const at = await leftCall({ log: [mark(5, true), mark(30, true)] }); await at.write(); return at; },
  };
  for (const [why, make] of Object.entries(refused)) {
    const { call } = await make();
    assert.equal(comesBack(call), false, why);
    assert.ok(!store.readJsonLines(call.file('events.jsonl')).some((e) => e.kept), why);
  }
});

test('More marks than the room holds are all there, or none', async (t) => {
  const marks = Array.from({ length: 1000 }, (_, i) => mark(i / 1000, i % 2 === 0));
  const at = await leftCall({ marks, log: [] });
  await at.write();
  assert.ok(fs.statSync(at.file).size > Marks.ROOM);
  assert.equal(comesBack(at.call), true);
  assert.equal(store.readJsonLines(at.call.file('events.jsonl')).filter((e) => e.t === 'muted').length, 1000);

  const full = await leftCall({ marks, log: [] });
  const { open } = fs.promises;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args), write = handle.write.bind(handle);
    handle.write = async (buffer) => { await write(buffer.subarray(0, Marks.ROOM), 0, undefined, 0); throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    return handle;
  });
  await assert.rejects(full.write(), { code: 'ENOSPC' });
  t.mock.restoreAll();
  assert.equal(comesBack(full.call), false);
});

test('The file goes only once the log is on the drive', async (t) => {
  const { call, file, write } = await leftCall();
  await write();
  const synced = [], { fsyncSync, rmSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd) => { synced.push(fs.fstatSync(fd).ino); return fsyncSync(fd); });
  t.mock.method(fs, 'rmSync', (at, ...rest) => {
    if (at === file) assert.ok(synced.includes(fs.statSync(call.file('events.jsonl')).ino));
    return rmSync(at, ...rest);
  });
  comesBack(call);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(file), false);
});

test('Delete: a file that is gone or never was is fine, and one that stays is said', async () => {
  Marks.remove(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-marks-')), 'cap-none'); // no recording was made with this version yet
  const { file, data, write } = await leftCall();
  await write();
  Marks.remove(data, 'cap-none');
  Marks.remove(data, undefined);
  Marks.remove(data, 'cap-' + A);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(path.join(Marks.fileOf(data, 'cap-stays'), 'in the way'), { recursive: true });
  assert.throws(() => Marks.remove(data, 'cap-stays'), { code: 'EBUSY' });
});

test('Words from the recording stay out as after a crash, before and after the last line of the log', () => {
  const words = [{ word: 'Opening.', start: 0.1, end: 0.5 }, { word: 'Late.', start: 40, end: 41 }];
  const log = [line(20, 'them', 'In the log.')], end = { ts: ended.ts, t: 'ended', reason: 'user', duration_sec: 60 };
  assert.equal(T.certainWords(words, [...log, end], T0).length, 2);
  assert.deepEqual(T.certainWords(words, [...log, { ...mark(50, true), kept: true }, { ...end, kept: true }], T0).map((w) => w.word), ['Opening.']);
  const info = { started_at: new Date(T0).toISOString(), duration_sec: 60, export: { status: 'ready', source: 'file', length_sec: 60 } };
  assert.equal(T.beginsWithCall([...log, end], info), true);
  assert.equal(T.beginsWithCall([...log, { ...end, kept: true }], info), false);
});

// ------------------------------------------------------------ what the person hears, and what stays behind

const saidOf = (ctx) => ctx.flashes.filter((f) => /files couldn't be saved/.test(f.text || ''));

test('A drive that never answers: the person hears it some seconds after Stop, once, and that Call.md finishes the call', async (t) => {
  const ctx = await setup(t, { timing: { finishWaitMs: 100, tellWaitsMs: 600 } });
  const { rec, m, flags, notes } = ctx;
  stick(flags, true);
  await rec.setMuted('me', true);
  await rec.stop('user');
  assert.equal(saidOf(ctx).length, 0);
  await until(() => saidOf(ctx).length, 3000, 'the message');
  assert.match(saidOf(ctx)[0].text, /Call\.md finishes them the next time it starts\.$/);
  await tick(800);
  assert.equal(saidOf(ctx).length, 1);
  assert.equal(notes.filter((n) => /couldn't be saved/.test(n.body)).length, 1);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'recording');
});

test('A drive that answers after that: the message is taken back, and the call is said to be saved', async (t) => {
  const ctx = await setup(t, { timing: { finishWaitMs: 100, tellWaitsMs: 400 } });
  const { rec, m, flags, notes, flashes, dataDir } = ctx;
  stick(flags, true);
  await rec.setMuted('me', true);
  await rec.stop('user');
  await until(() => saidOf(ctx).length, 3000, 'the message');
  stick(flags, false);
  const place = (match) => flashes.findIndex(match), taken = () => place((f) => f.clear && f.slot === saidOf(ctx)[0].slot);
  await until(() => place((f) => f.kind === 'saved') >= 0, 5000, 'the Saved card');
  assert.ok(taken() >= 0 && taken() < place((f) => f.kind === 'saved'), 'it leaves the controls first');
  assert.equal(notes.find((n) => /couldn't be saved/.test(n.body)).closed, true);
  assert.deepEqual(kinds(events(m)).slice(-2), ['muted', 'ended']);
  await until(() => !left(dataDir).length, 2000, 'nothing kept');
});

test('A file of the call that another program holds after Stop: the person hears it then too, and it is finished once it is free', async (t) => {
  const ctx = await setup(t, { hold: ['metrics.md'], timing: { finishWaitMs: 100, tellWaitsMs: 400 } });
  const { rec, m, held, flashes } = ctx;
  Atomics.store(held, 2, 1e6);
  Atomics.store(held, 1, 1);
  assert.equal((await rec.stop('user')).saved, false);
  await until(() => saidOf(ctx).length, 3000, 'the message');
  assert.match(saidOf(ctx)[0].text, /Call\.md finishes them the next time it starts\.$/);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'recording');
  Atomics.store(held, 1, 0);
  await until(() => flashes.some((f) => f.kind === 'saved'), 5000, 'the Saved card');
  assert.ok(flashes.some((f) => f.clear && f.slot === saidOf(ctx)[0].slot), 'the message goes');
});

test('Where not even the marks can be kept, the person hears that the end of the transcript may be missing', async (t) => {
  const ctx = await setup(t, { timing: { finishWaitMs: 5000, eventStopMs: [10, 20] } });
  const { rec, m, flags, dataDir } = ctx;
  await until(() => left(dataDir).length, 2000, 'the room');
  fs.rmSync(path.join(dataDir, 'call-marks'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'call-marks'), 'in the way');
  DRIVE.full(flags, true);
  said(rec, m, 'them', 'Later one.');
  assert.equal((await rec.stop('user')).saved, false);
  await until(() => saidOf(ctx).length, 3000, 'the message');
  assert.match(saidOf(ctx)[0].text, /finishes the call the next time it starts, but the end of the transcript may be missing\.$/);
});

test('A launch removes the files of finished and deleted calls, and never one that a recording still needs', async (t) => {
  const { rec, dataDir } = await setup(t);
  await until(() => left(dataDir).length === 1, 2000, 'the live call\'s own');
  const own = left(dataDir)[0];
  record('2026-01-01-1010-finished', { events: [], info: { status: 'processing' } });
  record('2026-01-01-1011-elsewhere', { events: [] }); // another Call.md records it
  const files = Object.fromEntries(['cap-2026-01-01-1010-finished', 'cap-2026-01-01-1011-elsewhere', 'cap-deleted'].map((session) => [session, Marks.fileOf(dataDir, session)]));
  for (const file of Object.values(files)) await Marks.reserve(file);
  const names = () => left(dataDir).sort();
  const P = require('../lib/paths');
  const { readInfo } = store;
  t.mock.method(store, 'readInfo', (file) => (file.includes('finished') ? store.READ_BUSY : readInfo(file)));
  rec.sweepMarks(P.listMeetingIds(dataDir), names());
  await tick(200);
  assert.equal(names().length, 4, 'one record can\'t be read: all stay');
  t.mock.restoreAll();
  rec.sweepMarks(P.listMeetingIds(dataDir), names());
  await until(() => names().length === 2, 2000, 'two are gone');
  assert.deepEqual(names(), [own, path.basename(files['cap-2026-01-01-1011-elsewhere'])].sort());
});

test('A file alone makes nothing: no call, no folder, no row', async () => {
  const { call, write } = await leftCall();
  await write();
  fs.rmSync(call.dir, { recursive: true });
  let done = null;
  try { done = F.step('recover', { ...call.job, ...page }); } catch { /* refused */ }
  assert.ok(!done?.info);
  assert.equal(fs.existsSync(call.dir), false);
});

test('A finished call is never saved again, also when its folder is gone', async (t) => {
  const { rec, m, root } = await setup(t);
  await rec.stop('user');
  await until(() => m.finished && store.readJson(path.join(m.dir, 'info.json')).status === 'processing', 5000, 'finished');
  m.infoAt += 1; // the last save of its record had failed
  fs.rmSync(m.dir, { recursive: true });
  rec.writeTranscript(m);
  await tick(1200);
  rec.writeTranscript(m);
  await tick(300);
  assert.deepEqual(fs.readdirSync(root).filter((name) => /price-talk/.test(name)), []);
});

test('A log that lost a Mute while nobody can tell whose folder it is doesn\'t get "ended": no word from the muted time comes in later', async () => {
  const { turn } = require('../lib/call-log');
  const at = folders();
  F.useData(at.data);
  const call = record(A, { events: [line(10, 'them', 'Before.')] }), info = call.read(), file = call.file('events.jsonl');
  const short = fs.statSync(file).size, held = [call.file('info.json'), call.file('.callmd-recording')];
  turn(call.log, { info, lines: [JSON.stringify(mark(20, true))] });
  fs.truncateSync(file, short);
  for (const name of held) fs.renameSync(name, name + '.aside');
  const spoken = JSON.stringify(line(30, 'them', 'Still said.')), end = JSON.stringify(ended);
  const out = turn(call.log, { info, lines: [spoken, end], last: true });
  assert.deepEqual([out.written, out.part, out.error.code], [1, false, 'EBUSY'], 'the words are saved, "ended" waits');
  assert.equal(turn(call.log, { info, lines: [end], last: true }).written, 0);
  for (const name of held) fs.renameSync(name + '.aside', name);
  recorderDied(call.dir);
  assert.equal(comesBack(call), false);
  assert.deepEqual(texts(store.readJsonLines(file)), ['Before.', 'Still said.']);
});

test('A disk that takes only a part of the marks without an error: the rest is written too, or the file doesn\'t count as kept', async (t) => {
  const { open } = fs.promises;
  let room = Infinity;
  const partly = () => t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args), write = handle.write.bind(handle);
    handle.write = async (buffer, from, length, place) => {
      const bytes = Math.min(300, length, room);
      room -= bytes;
      return bytes ? write(buffer, from, bytes, place) : { bytesWritten: 0, buffer };
    };
    return handle;
  });
  const slow = await leftCall();
  partly();
  await slow.write();
  t.mock.restoreAll();
  assert.equal(comesBack(slow.call), true);
  const full = await leftCall();
  partly();
  room = 300;
  await assert.rejects(full.write(), { code: 'ENOSPC' });
  t.mock.restoreAll();
  assert.equal(comesBack(full.call), false);
});

for (const how of ['the disk is full for some more tries', 'the live thread ends']) {
  test(`A Mute whose line was cut short, then ${how}: it is in the log once, and nothing from the muted time comes in later`, async (t) => {
    const { rec, m, flags, logs, writes } = await setup(t, { timing: { eventRetryMs: 30 } });
    const file = path.join(m.dir, 'events.jsonl'), before = fs.statSync(file).size;
    Atomics.store(flags, 5, 4);
    await rec.setMuted('me', true);
    const at = Date.now();
    await until(() => fs.statSync(file).size > before && !m.saving, 5000, 'a piece of the line');
    const tries = Atomics.load(flags, 2);
    if (how.startsWith('the disk')) await until(() => Atomics.load(flags, 2) > tries + 30, 5000, 'more tries');
    else {
      Atomics.store(flags, 3, 1);
      await until(() => logs.some((l) => /the live thread ended/.test(l.msg)), 5000, 'its end');
    }
    Atomics.store(flags, 5, 0);
    await settled(m);
    assert.equal(kinds(events(m)).filter((kind) => kind === 'muted').length, 1);
    assert.equal((await rec.stop('user')).saved, true);
    await until(() => !writes.busy, 5000, 'the work after Stop');
    const info = path.join(m.dir, 'info.json');
    fs.writeFileSync(info, JSON.stringify({ ...store.readJson(info), stored_lines: { status: 'pending' } }));
    await writes.run('stored', { ...jobOf(m.id), side: 'me', lines: [{ text: 'Secret words.', start: at + 100, end: at + 200 }], whole: true, edgeMs: 0, status: 'read' });
    assert.deepEqual(texts(events(m)), []);
  });
}
