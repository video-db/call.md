'use strict';

/**
 * How a log is read in which something is unreadable or missing (lib/log-lines.js): a piece that a repair explains hides nothing,
 * and everything else leaves out what VideoDB stored after the last whole line before it, as a Mute can be what is lost.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { recorderDied } = require('./helpers');
const { T0, folders, line, record, jobOf } = require('./call-fixture.cjs');
const { turn } = require('../lib/call-log');
const { readLog, repair, isMark, endOf } = require('../lib/log-lines');
const F = require('../lib/call-files');
const Marks = require('../lib/call-marks');
const T = require('../lib/transcript');
const store = require('../lib/store');

const A = '2026-01-01-1010-alpha';
const text = (event) => JSON.stringify(event);
const at = (sec, event) => ({ ts: T0 + sec * 1000, ...event });
const START = text(at(0, { t: 'started' })), HEARD = text(line(10, 'them', 'Straße, 日本.'));
const MUTE = text(at(20, { t: 'muted', src: 'me', muted: true })), LATER = text(line(30, 'them', 'Later.'));
const END = text(at(60, { t: 'ended', reason: 'user', duration_sec: 60 })), CRASH = text(at(90, { t: 'ended', reason: 'interrupted', duration_sec: 60 }));
const CERTAIN = T0 + 10_000; // the last line before the Mute, on VideoDB's clock

const bytes = (...parts) => Buffer.concat(parts.map((part) => Buffer.from(part)));
const whole = (...lines) => lines.map((one) => one + '\n').join('');
const cut = (one, n) => Buffer.from(one).subarray(0, n);
/** A repair as the writer makes it: what stands before the line, and as much of both as gets in. */
const mended = (log, next, { before = 2, short, room = Infinity } = {}) => bytes(log, bytes(repair(Buffer.from(log), next, { before, short }), next + '\n').subarray(0, room));
const read = (log) => { const events = readLog(log.toString(), () => log); return { log: events.map(text), until: T.unsureFrom(events) }; };
const BASE = whole(START, HEARD);
const whole_ = (log, ...lines) => assert.deepEqual(read(log), { log: lines, until: Infinity });
const cutAt = (log, ...lines) => assert.deepEqual(read(log), { log: lines, until: CERTAIN });

test('A piece at any place in a line, and then its repair: everything is there once, and nothing is in doubt', () => {
  for (const next of [MUTE, HEARD.replace('10', '11')]) for (let n = 1; n < Buffer.byteLength(next); n += 1) whole_(bytes(mended(bytes(BASE, cut(next, n)), next), END, '\n'), START, HEARD, next, END);
});

test('A repair that breaks off anywhere, once or twice, and then a whole one: the same', () => {
  const first = bytes(BASE, cut(MUTE, 25)), all = mended(first, MUTE).length - first.length;
  for (let one = 1; one < all; one += 1) for (const two of [null, 1, 2, 60, 95, 118, 130, all - 1]) {
    let log = mended(first, MUTE, { room: one });
    if (two && endOf(log).pieces) log = mended(log, MUTE, { room: two });
    // Where the line got in whole, only its newline is missing, and the writer goes on with the next one.
    log = endOf(log).pieces ? mended(log, MUTE) : bytes(log, endOf(log).open ? '\n' : '');
    whole_(bytes(log, END, '\n'), START, HEARD, MUTE, END);
  }
});

test('A whole line that lacks only its newline gets that and no mark, and shows once if it is there again', () => {
  assert.equal(repair(bytes(BASE, MUTE), LATER, { before: 3 }), '\n');
  whole_(bytes(BASE, MUTE, '\n', whole(LATER, END)), START, HEARD, MUTE, LATER, END);
  const size = Buffer.byteLength(MUTE) + 1, mark = repair(bytes(BASE, cut(MUTE, 9)), MUTE, { before: 2 }).replace(/"repair":\d+/, `"repair":${size}`);
  whole_(bytes(BASE, MUTE, mark, whole(MUTE, END)), START, HEARD, MUTE, END);
});

test('Without a proof that fits, nothing after the last whole line before the piece is certain, and what can be read stays', () => {
  for (const n of [1, 5, 25, MUTE.length - 1]) {
    cutAt(bytes(BASE, cut(MUTE, n), '\n', whole(LATER, END)), START, HEARD, LATER, END);
    cutAt(bytes(BASE, cut(MUTE, n), '\n', whole(MUTE, END)), START, HEARD, MUTE, END); // as an earlier version repaired it
    cutAt(bytes(BASE, cut(MUTE, n), '\n', whole(END)), START, HEARD, END);
  }
  const good = mended(bytes(BASE, cut(MUTE, 25)), MUTE).toString();
  for (const [what, log] of Object.entries({
    'the line is another one': good.replace(MUTE, LATER),
    'the line is another one, and the piece fits both': mended(bytes(BASE, cut(MUTE, 3)), MUTE).toString().replace(MUTE, LATER),
    'the mark counts fewer bytes': good.replace(/"repair":\d+/, '"repair":3'),
    'the mark counts more bytes': good.replace(/"repair":\d+/, '"repair":60'),
    'the mark counts more than there is': good.replace(/"repair":\d+/, '"repair":9999'),
    'the line never came': good.replace(MUTE + '\n', ''),
    'the piece is of another line': good.replace(MUTE.slice(0, 25), LATER.slice(0, 25)),
  })) {
    const { until, log: lines } = read(log + whole(LATER, END));
    assert.equal(until, CERTAIN, what);
    assert.ok(lines.includes(LATER), what);
  }
  // The first piece has to be of the line itself: this one could be of a lost Mute before a repair.
  const mark = repair(bytes(BASE, '{"re'), MUTE, { before: 2 });
  assert.equal(read(bytes(BASE, '{"re', mark, whole(MUTE, END))).until, CERTAIN);
});

test('Fewer lines than the mark names: nothing later moves the certain moment', () => {
  const log = mended(BASE, LATER, { before: 3, short: true });
  assert.ok(isMark(JSON.parse(log.toString().split('\n')[2])));
  cutAt(log, START, HEARD, LATER);
  const kept = [text(at(20, { t: 'muted', src: 'me', muted: true, kept: true })), text(at(60, { t: 'ended', reason: 'user', duration_sec: 60, kept: true }))];
  for (const more of [[END], kept]) cutAt(bytes(log, whole(...more)), START, HEARD, LATER, ...more);
  cutAt(bytes(mended(bytes(log, cut(END, 12)), END, { before: 4 })), START, HEARD, LATER, END);
  // Cut inside a Mute, whose piece is also the beginning of the next line: the bytes fit, and the number doesn't.
  cutAt(bytes(mended(bytes(BASE, cut(MUTE, 3)), LATER, { before: 3, short: true }), END, '\n'), START, HEARD, LATER, END);
});

test('The block from the marks file right after a piece brings the Mute back, and nothing is in doubt for VideoDB\'s lines', () => {
  const kept = [at(20, { t: 'muted', src: 'me', muted: true, kept: true }), at(60, { t: 'ended', reason: 'user', duration_sec: 60, kept: true })].map(text);
  whole_(bytes(BASE, cut(MUTE, 25), '\n', whole(...kept)), START, HEARD, ...kept);
  const half = mended(bytes(BASE, cut(MUTE, 25)), MUTE, { room: 110 });
  whole_(bytes(half, '\n', whole(...kept)), START, HEARD, ...kept);
  assert.equal(read(bytes(BASE, cut(MUTE, 25), '\n', whole(LATER, ...kept))).until, CERTAIN, 'not when something stands between them');
});

test('Pieces after "ended" say nothing about the call, and a log without a broken write is read as ever', () => {
  whole_(bytes(whole(START, HEARD, MUTE, END), cut(LATER, 30), '\n', whole(LATER)), START, HEARD, MUTE, END, LATER);
  const events = readLog(whole(START, HEARD, MUTE, END));
  assert.deepEqual(Object.getOwnPropertyNames(events), ['0', '1', '2', '3', 'length']);
  assert.deepEqual(readLog(''), []);
  assert.equal(T.restarted(readLog(bytes(BASE, cut(MUTE, 25), '\n', whole(LATER, END)).toString())), true, 'the restart of the capture can be the lost line');
  assert.equal(T.restarted(readLog(whole(START, HEARD, END))), false);
});

// ------------------------------------------------------------ whole calls

const page = { exported: { status: 'pending' }, page: true };
function call(events = [line(10, 'them', 'Before.')]) {
  const made = folders();
  F.useData(made.data);
  const one = record(A, { events });
  return Object.assign(one, { data: made.data, info: one.read() });
}
/** The next launch, and VideoDB's stored lines: one from before everything and one from 40 s on. */
function next(one, step = 'recover') {
  if (step === 'recover') recorderDied(one.dir);
  F.step(step, { ...jobOf(A), ...page, ...(step === 'finish' ? { claim: one.claim, ended: { ended_at: new Date(T0 + 60_000).toISOString(), duration_sec: 60 } } : {}) });
  fs.writeFileSync(one.file('info.json'), text({ ...one.read(), stored_lines: { status: 'pending' } }));
  const lines = [[4, 'Early.'], [40, 'Said later.']].map(([sec, words]) => ({ start: T0 + sec * 1000, end: T0 + (sec + 2) * 1000, text: words }));
  F.step('stored', { ...jobOf(A), side: 'me', lines, whole: true, edgeMs: 1500, status: 'read' });
  return store.readJsonLines(one.file('events.jsonl')).filter((e) => e.t === 'transcript').map((e) => e.text);
}

for (const how of ['a crash', 'Stop']) test(`The log loses a Mute while nobody can tell whose folder it is, one more line comes, and then ${how}: nothing from the muted time comes in`, () => {
  const one = call(), file = one.file('events.jsonl'), size = fs.statSync(file).size, held = ['info.json', '.callmd-recording'].map(one.file);
  turn(one.log, { info: one.info, lines: [MUTE] });
  fs.truncateSync(file, size);
  for (const name of held) fs.renameSync(name, name + '.aside');
  assert.equal(turn(one.log, { info: one.info, lines: [text(line(45, 'them', 'One more.'))] }).written, 1);
  if (how === 'Stop') fs.appendFileSync(file, END + '\n'); // whatever wrote it
  for (const name of held) fs.renameSync(name + '.aside', name);
  assert.deepEqual(next(one, how === 'Stop' ? 'finish' : 'recover'), ['Before.', 'One more.', 'Early.']);
});

test('A crash in the middle of a line: what the next launch adds stays, also at the launch after that', () => {
  const one = call();
  fs.appendFileSync(one.file('events.jsonl'), cut(MUTE, 25));
  assert.deepEqual(next(one), ['Before.', 'Early.']);
  F.step('event', { ...jobOf(A), event: { t: 'exported', ts: T0 + 100_000 } });
  const events = store.readJsonLines(one.file('events.jsonl'));
  assert.deepEqual(events.map((e) => e.t), ['started', 'transcript', 'ended', 'transcript', 'exported']);
  assert.match(one.text('transcript.md'), /Early\./);
});

test('A piece of a Mute, a crash, and the marks file: the Mute is back, and so is what was said by the other side', async () => {
  const one = call(), file = Marks.fileOf(one.data, one.info.capture_session_id);
  await Marks.reserve(file);
  await Marks.write(file, { info: one.info, id: A, marks: [JSON.parse(MUTE)], ended: JSON.parse(END) });
  fs.appendFileSync(one.file('events.jsonl'), cut(MUTE, 25));
  assert.deepEqual(next(one), ['Before.', 'Early.'], 'said while muted: out');
  assert.equal(T.unsureFrom(store.readJsonLines(one.file('events.jsonl'))), Infinity);
});

test('The writer: a mark only where something is unreadable or missing, none in what restore() makes, and a repaired call loses no word', (t) => {
  const one = call(), file = one.file('events.jsonl'), { writeFileSync } = fs;
  const info = one.info, plain = one.text('events.jsonl');
  turn(one.log, { info, lines: [text(line(12, 'me', 'Plain.'))] });
  assert.equal(one.text('events.jsonl'), plain + text(line(12, 'me', 'Plain.')) + '\n', 'an ordinary line is all that is added');
  let left = 1;
  const full = t.mock.method(fs, 'writeFileSync', (to, data, ...rest) => {
    if (typeof to !== 'number' || !left) return writeFileSync(to, data, ...rest);
    left -= 1;
    fs.writeSync(to, Buffer.from(data).subarray(0, 25));
    throw Object.assign(new Error('full'), { code: 'ENOSPC', syscall: 'write' });
  });
  const first = turn(one.log, { info, lines: [LATER] });
  assert.equal(turn(one.log, { info, lines: [LATER], afterPart: first.part }).written, 1);
  full.mock.restore();
  assert.equal(one.text('events.jsonl').match(/^\{"repair":/gm).length, 1);
  assert.ok(one.log.lines.every((l) => !l.startsWith('{"repair"')));
  fs.appendFileSync(file, END + '\n');
  assert.deepEqual(next(one, 'finish'), ['Before.', 'Plain.', 'Later.', 'Early.', 'Said later.']);
});

test('The thread ends anywhere in the middle of a repair, and the main thread goes on: every line is there once, and nothing is in doubt', () => {
  const whole = (log) => { const events = readLog(log.toString(), () => log); return [events.map(text), events.unsure]; };
  const one = call(), file = one.file('events.jsonl'), { info } = one, before = fs.readFileSync(file), state = structuredClone(one.log.state());
  const piece = bytes(before, cut(MUTE, 25)), tried = bytes(piece, repair(piece, MUTE, { before: one.log.lines.length }), MUTE + '\n');
  for (let n = piece.length; n <= tried.length; n += 1) {
    fs.writeFileSync(file, tried.subarray(0, n)); // what the thread left, without an answer
    const log = one.log.constructor.over(structuredClone(state));
    const out = turn(log, { info, lines: [MUTE, LATER], afterPart: true, again: true });
    assert.equal(out.written, 2, `after byte ${n}`);
    assert.deepEqual(whole(fs.readFileSync(file)), [[...state.lines, MUTE, LATER], undefined], `after byte ${n}`);
  }
});

test('A log with a repair in it that is cut short and made again has the lines and no mark, and the bytes of a mark are counted right before the write', () => {
  const one = call(), file = one.file('events.jsonl'), { info } = one, start = one.text('events.jsonl');
  fs.appendFileSync(file, cut(MUTE, 25));
  assert.equal(turn(one.log, { info, lines: [MUTE], afterPart: true }).written, 1);
  assert.match(one.text('events.jsonl'), /^\{"repair":/m);
  fs.truncateSync(file, start.length + 10); // and the next line finds that out
  assert.equal(turn(one.log, { info, lines: [LATER], afterPart: true }).written, 1);
  assert.equal(one.text('events.jsonl'), start + whole(MUTE, LATER), 'made again whole: no piece is left to be counted');
  fs.appendFileSync(file, cut(END, 9));
  fs.appendFileSync(file, '\n' + cut(END, 30)); // more than the last try could tell of
  assert.equal(turn(one.log, { info, lines: [END], afterPart: true }).written, 1);
  whole_(fs.readFileSync(file), ...start.split('\n').filter(Boolean), MUTE, LATER, END);
});

test('The Mute is lost, the Unmute after it is there, "ended" waits and the marks file doesn\'t fit the log: nothing from the muted time comes in', async () => {
  const one = call(), file = one.file('events.jsonl'), size = fs.statSync(file).size, held = ['info.json', '.callmd-recording'].map(one.file), { info } = one;
  const unmute = text(at(50, { t: 'muted', src: 'me', muted: false })), kept = Marks.fileOf(one.data, info.capture_session_id);
  turn(one.log, { info, lines: [MUTE] });
  fs.truncateSync(file, size);
  for (const name of held) fs.renameSync(name, name + '.aside');
  assert.equal(turn(one.log, { info, lines: [unmute] }).written, 1);
  assert.equal(turn(one.log, { info, lines: [END], last: true }).written, 0);
  await Marks.reserve(kept);
  await Marks.write(kept, { info, id: A, marks: [MUTE, unmute].map(JSON.parse), ended: JSON.parse(END) });
  for (const name of held) fs.renameSync(name + '.aside', name);
  assert.deepEqual(next(one), ['Before.', 'Early.']);
  assert.ok(!store.readJsonLines(file).some((e) => e.kept));
});

test('The lost line can be the restart of the capture: no word from the recording is placed by its beginning, and no file is chosen by the log', () => {
  const { CAPTURE_DOWN_NOTICE } = require('../lib/mix'), { Recorder } = require('../lib/recorder');
  const down = text(at(20, { t: 'notice', level: 'error', message: CAPTURE_DOWN_NOTICE, recording: 'file-A' }));
  const info = { export: { source: 'file', length_sec: 60 }, duration_sec: 60 };
  for (const [log, sure] of [
    [whole(START, HEARD, LATER, END), true],
    [bytes(BASE, cut(down, 40), '\n', whole(LATER, END)), false],
    [bytes(mended(BASE, LATER, { before: 3, short: true }), END, '\n'), false],
  ]) {
    assert.equal(T.beginsWithCall(readLog(log.toString()), info), sure);
    const one = call();
    fs.writeFileSync(one.file('events.jsonl'), log);
    F.step('finish', { ...jobOf(A), ...page, claim: one.claim, ended: { ended_at: new Date(T0 + 60_000).toISOString(), duration_sec: 60 } });
    const rec = Object.assign(Object.create(Recorder.prototype), { d: { dataDir: one.data }, folderOfSession: () => A });
    assert.equal(rec.fileSound(one.info.capture_session_id) !== null, sure);
  }
});
