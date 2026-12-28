'use strict';

/**
 * What a call already has is never lost: when its log is missing or cut short, when its claim is damaged,
 * when a backup tool gave its files a second name, or when the person edits its summary meanwhile.
 */
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../lib/call-files');
const Claim = require('../lib/recording-owner');
const Gate = require('../lib/meeting-guard');
const Info = require('../lib/meeting-info');
const { T0, line, folders, record, finishing, other } = require('./call-fixture.cjs');

const A = '2026-01-01-1010-alpha';
const LOG = 'events.jsonl';
const HOUR = 60 * 60 * 1000;
const page = { exported: { status: 'pending' }, page: true };
const OVERVIEW = { overview: [{ text: 'We talked about the price.', at: 10 }], keyPoints: [], decisions: [], actionItems: [] };

/** waitMs: how long a missing log is looked for before a call is finished without it. */
function setup(waitMs = 0) {
  const at = folders();
  F.useData(at.data, waitMs);
  F.takeNotes();
  return at;
}
/** n spoken lines, the two sides in turn. */
const talk = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => line(from + i, i % 2 ? 'them' : 'me', `Line number ${from + i}.`));
const spoken = text => [...text.matchAll(/Line number (\d+)\./g)].map(found => Number(found[1]));
const upTo = n => Array.from({ length: n }, (_, i) => i + 1);
const MADE = ['transcript.md', 'metrics.md', 'coach-review.md', 'summary.md'];
const made = call => Object.fromEntries(MADE.map(name => [name, fs.existsSync(call.file(name)) ? fs.readFileSync(call.file(name)) : null]));

/** A call that has ended, with a coach review. */
function ended(events) {
  const call = record(A, { events, info: { stored_lines: { status: 'pending' } } });
  F.step('finish', finishing(call));
  F.step('review', { ...call.job, options: { now: T0 + HOUR } });
  assert.ok(made(call)['coach-review.md']);
  return call;
}
function abandon(call) {
  const file = call.file(Gate.RECORDING), claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  const parts = claim.owner.split('.');
  parts[4] = 'e'.repeat(12); // another run of our own process id
  fs.writeFileSync(file, JSON.stringify({ ...claim, owner: parts.join('.') }));
}
/** Asks again while the answer is "held for a moment". Returns the answer and how often it was asked. */
function patiently(run, tries = 20) {
  for (let n = 1; ; n++) {
    try { return { value: run(), n }; } catch (error) { if (error.code !== 'EBUSY' || n === tries) throw error; }
  }
}
/** fs answers with an error for the files that match, until released. */
function held(t, method, match, code = 'EBUSY') {
  const real = fs[method];
  const mock = t.mock.method(fs, method, (file, ...args) => {
    if (typeof file === 'string' && match(file, ...args)) throw Object.assign(new Error('held'), { code, syscall: method });
    return real.call(fs, file, ...args);
  });
  return () => mock.mock.restore();
}

for (const [what, name, args] of [
  ['a late line', 'event', { event: line(55, 'me', 'A late line.') }],
  ['another late event', 'event', { event: { t: 'exported', ts: T0 } }],
  ['the first words, read back', 'fill', { words: [{ word: 'Hello', start: 0.2, end: 0.5 }] }],
  ['the lines VideoDB stored', 'stored', { side: 'them', lines: [line(20, 'them', 'Said early, and never sent.')], whole: true, edgeMs: 1500, status: 'read' }],
  ['a new title', 'autoTitle', { title: 'Price talk', was: 'alpha', wasSource: 'time', titleRevision: 'r' }],
  ['the coach review', 'review', { options: { now: T0 + 2 * HOUR } }],
]) test(`Without its log a finished call keeps its files byte for byte: ${what}`, () => {
  setup();
  const call = ended(talk(1, 6));
  const before = made(call), info = call.text('info.json');
  fs.unlinkSync(call.file(LOG));
  if (name === 'review') assert.equal(F.step(name, { ...call.job, ...args }).written, false, 'the call still opens');
  else assert.throws(() => F.step(name, { ...call.job, ...args }), { code: 'EBUSY' }, 'it waits');
  assert.deepEqual(made(call), before);
  assert.equal(call.text('info.json'), info);
  assert.equal(fs.existsSync(call.file(LOG)), false, 'no new log is started');
});

/** A call whose finishing was cut off after its transcript and metrics were saved. */
function cutOffWhileFinishing(events) {
  const call = record(A, { events });
  const job = finishing(call), real = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.basename(String(to)) === 'info.json') throw Object.assign(new Error('off'), { code: 'EIO', syscall: 'rename' });
    return real(from, to);
  };
  try { assert.throws(() => F.step('finish', job)); } finally { fs.renameSync = real; }
  assert.equal(call.read().status, 'recording');
  assert.deepEqual(spoken(call.text('transcript.md')), events.map((_, i) => i + 1));
  abandon(call);
  return call;
}

test('A call whose log is gone at launch is looked for again, then finished with the files it has', () => {
  setup();
  const call = cutOffWhileFinishing(talk(1, 40));
  const before = made(call);
  fs.unlinkSync(call.file(LOG));
  const { value, n } = patiently(() => F.step('recover', { ...call.job, ...page }));
  assert.ok(n >= 5, `asked ${n} times`);
  assert.equal(value.info.status, 'processing');
  assert.ok(value.info.duration_sec >= 36, `not shorter than what was said: ${value.info.duration_sec}`);
  assert.deepEqual(made(call), before);
  assert.equal(fs.existsSync(call.file(LOG)), false);
  assert.ok(F.takeNotes().some(note => note.text === 'a call is finished without its log'));
});

test('A log that comes back while it is looked for is used', () => {
  setup(60 * 1000);
  const call = cutOffWhileFinishing(talk(1, 8));
  const log = call.text(LOG);
  fs.unlinkSync(call.file(LOG));
  for (let i = 0; i < 10; i++) assert.throws(() => F.step('recover', { ...call.job, ...page }), { code: 'EBUSY' });
  assert.equal(call.read().status, 'recording');
  fs.writeFileSync(call.file(LOG), log);
  assert.equal(F.step('recover', { ...call.job, ...page }).info.duration_sec, 60, 'the length its own "ended" says');
});

/** Keeps the first half of the log's lines. */
function halve(call) {
  const lines = call.text(LOG).split('\n').filter(Boolean);
  fs.writeFileSync(call.file(LOG), lines.slice(0, lines.length / 2).join('\n') + '\n');
}
const FEWER = "a call's files were kept: its log has fewer lines than its transcript";

for (const [what, name, args] of [
  ['rename', 'rename', { title: 'Mine', titleRevision: 'r', pageEdit: 'p' }],
  ['the lines VideoDB stored', 'stored', { side: 'them', lines: [line(20, 'them', 'Said early, and never sent.')], whole: true, edgeMs: 1500, status: 'read' }],
  ['a new title', 'autoTitle', { title: 'Price talk', was: 'alpha', wasSource: 'time', titleRevision: 'r' }],
  ['a late line', 'event', { event: line(55, 'me', 'Line number 55.') }],
  ['the coach review', 'review', { options: { now: T0 + 2 * HOUR } }],
]) test(`A log cut to half never makes the files shorter, and the step still ends: ${what}`, () => {
  setup();
  const call = ended(talk(1, 50));
  const before = made(call);
  halve(call);
  assert.ok(F.step(name, { ...call.job, ...args }));
  assert.deepEqual(made(call), before);
  if (name === 'rename') assert.equal(call.read().title, 'Mine');
  if (name === 'autoTitle') assert.equal(call.read().title, 'Price talk');
  if (name === 'rename') return;
  const said = F.takeNotes().filter(note => note.text === FEWER);
  assert.equal(said.length, 1, 'said once');
  assert.deepEqual(Object.keys(said[0].detail).sort(), ['log', 'transcript'], 'counts only');
  assert.equal(said[0].detail.transcript, 50);
});

test('A log cut to half before a recovery leaves the transcript, and the call is finished', () => {
  setup();
  const call = cutOffWhileFinishing(talk(1, 50));
  const before = made(call);
  halve(call);
  const done = F.step('recover', { ...call.job, ...page });
  assert.equal(done.info.status, 'processing');
  assert.ok(done.info.duration_sec >= 46, String(done.info.duration_sec));
  assert.deepEqual(made(call), before);
});

test('A log deleted after 50 lines: with 5 more, Stop has all 55 and the right length', () => {
  setup();
  const call = record(A, { events: talk(1, 50) });
  fs.unlinkSync(call.file(LOG));
  for (const event of talk(51, 55)) call.log.append(JSON.stringify(event));
  const done = F.step('finish', finishing(call));
  assert.deepEqual(spoken(call.text('transcript.md')), upTo(55));
  assert.deepEqual(spoken(call.text(LOG)), upTo(55), 'the log too, in order');
  assert.equal(done.info.duration_sec, 60);
});

test('The same with a crash: the next launch has all 55', () => {
  setup();
  const call = record(A, { events: talk(1, 50) });
  fs.unlinkSync(call.file(LOG));
  for (const event of talk(51, 55)) call.log.append(JSON.stringify(event));
  abandon(call);
  assert.equal(F.step('recover', { ...call.job, ...page }).info.status, 'processing');
  assert.deepEqual(spoken(call.text('transcript.md')), upTo(55));
});

test('A log cut short during the call gets back everything the call has written', () => {
  setup();
  const call = record(A, { events: talk(1, 50) });
  halve(call);
  call.log.append(JSON.stringify(line(51, 'me', 'Line number 51.')));
  assert.deepEqual(spoken(call.text(LOG)), upTo(51));
});

test('A pause and a mute before the log was deleted count as in a call nobody disturbed', () => {
  const marks = [{ t: 'muted', ts: T0 + 11000, src: 'me', muted: true }, { t: 'muted', ts: T0 + 21000, src: 'me', muted: false },
    { t: 'paused', ts: T0 + 25000 }, { t: 'resumed', ts: T0 + 31000 }];
  const metrics = disturb => {
    setup();
    const call = record(A, { events: [...talk(1, 10), ...marks, ...talk(32, 40)] });
    if (disturb) fs.unlinkSync(call.file(LOG));
    for (const event of talk(41, 45)) call.log.append(JSON.stringify(event));
    F.step('finish', finishing(call));
    return call.text('metrics.md').replace(/\*Exported on .*/, '');
  };
  assert.equal(metrics(true), metrics(false));
});

for (const [name, args] of [['summary', { summary: OVERVIEW }], ['link', { url: 'https://example.com/v' }]]) {
  test(`What the person saves in summary.md while a step is writing it stays: ${name}`, t => {
    setup();
    const call = record(A);
    F.step('finish', finishing(call));
    const theirs = call.text('summary.md') + '\nMy own note.\n';
    const real = fs.fsyncSync;
    let once = true;
    // The new text is on the drive and not in place yet.
    const mock = t.mock.method(fs, 'fsyncSync', fd => {
      real(fd);
      if (once) { once = false; fs.writeFileSync(call.file('summary.md'), theirs); }
    });
    assert.throws(() => F.step(name, { ...call.job, ...args }), { code: 'EBUSY' });
    mock.mock.restore();
    assert.equal(once, false);
    assert.equal(call.text('summary.md'), theirs);
    assert.ok(F.step(name, { ...call.job, ...args }));
    assert.match(call.text('summary.md'), /My own note\./);
  });
}

// ------------------------------------------------------------- the claim

const rest = (call, hours, names = ['info.json', LOG, Gate.RECORDING]) => {
  const then = new Date(Date.now() - hours * HOUR);
  for (const name of names) fs.utimesSync(call.file(name), then, then);
};
const DAMAGED = { 'cut short': text => text.slice(0, 40), empty: () => '', 'not a claim': () => '{"owner":"somebody"}',
  "another recording's": text => JSON.stringify({ ...JSON.parse(text), session: 'cap-other' }) };

for (const [how, damage] of Object.entries(DAMAGED)) test(`A damaged claim (${how}) holds a call for four hours after its last change, then it is finished once`, () => {
  setup();
  const call = record(A);
  const claim = call.file(Gate.RECORDING);
  fs.writeFileSync(claim, damage(fs.readFileSync(claim, 'utf8')));
  for (const recent of ['info.json', LOG, Gate.RECORDING]) {
    rest(call, 5);
    rest(call, 1, [recent]);
    const { held: waits, again } = F.step('recover', { ...call.job, ...page });
    assert.equal(waits, true, recent);
    assert.ok(again > 2.9 * HOUR && again <= 3 * HOUR, `${recent}: ${again}`);
    assert.ok(fs.existsSync(claim));
  }
  rest(call, 4.1);
  assert.equal(F.step('recover', { ...call.job, ...page }).info.status, 'processing');
  assert.equal(fs.existsSync(claim), false);
  assert.equal(F.step('recover', { ...call.job, ...page }).already, true);
  assert.equal(call.text(LOG).split('"t":"ended"').length, 2);
});

test('A claim that is only held is not damaged: the call is not touched, however long it has rested', t => {
  setup();
  const call = record(A);
  rest(call, 9);
  for (const code of ['EBUSY', 'EPERM', 'EINVAL']) {
    const release = held(t, 'readFileSync', file => path.basename(file) === Gate.RECORDING, code);
    assert.throws(() => F.step('recover', { ...call.job, ...page }), { code: 'EBUSY' });
    release();
  }
  assert.equal(call.read().status, 'recording');
  assert.deepEqual(F.step('recover', { ...call.job, ...page }), { held: true }, 'its recorder lives');
});

test('A damaged claim of this profile\'s own recording is finished at once, and goes only after that', t => {
  const at = setup();
  const call = record(A);
  const claim = call.file(Gate.RECORDING);
  fs.writeFileSync(claim, '');
  fs.writeFileSync(path.join(at.data, 'current.json'), JSON.stringify({ meeting_id: A, dir: call.dir, started_at: call.read().started_at }));
  assert.equal(Claim.keepProof(path.join(at.data, 'current.json')), true);
  const release = held(t, 'readFileSync', file => path.basename(file) === LOG);
  assert.throws(() => F.step('recover', { ...call.job, ...page }), { code: 'EBUSY' });
  assert.ok(fs.existsSync(claim));
  release();
  assert.equal(F.step('recover', { ...call.job, ...page }).info.status, 'processing');
  assert.equal(fs.existsSync(claim), false);
});

test('What current.json says is not lost when it, or the place it is kept in, is held', t => {
  const at = setup();
  const call = record(A);
  const current = path.join(at.data, 'current.json'), kept = path.join(at.data, 'left-recording.json');
  fs.writeFileSync(current, JSON.stringify({ meeting_id: A, dir: call.dir, started_at: call.read().started_at }));
  for (const name of ['current.json', 'left-recording.json']) {
    if (name === 'left-recording.json') fs.writeFileSync(kept, '{"calls":[]}');
    const release = held(t, 'readFileSync', file => path.basename(file) === name);
    assert.throws(() => Claim.keepProof(current), { code: 'EBUSY' }, name);
    release();
  }
  assert.equal(Claim.keepProof(current), true);
  assert.equal(JSON.parse(fs.readFileSync(kept, 'utf8')).calls.length, 1);
});

test('The list of rows that wait is never read as empty while it is held, and nothing on it is dropped', t => {
  setup();
  const call = record(A);
  F.step('finish', finishing(call));
  const release = held(t, 'readFileSync', file => path.basename(file) === 'index-pending.json');
  assert.throws(() => F.waiting(), { code: 'EBUSY' });
  release();
  assert.deepEqual(F.waiting(), [A]);
});

// ---------------------------------------------------------- second names

test('A second name for info.json, made by a backup tool, changes nothing and keeps what it had', () => {
  const at = setup();
  const call = record(A);
  const copy = path.join(at.data, 'backup-info.json');
  fs.linkSync(call.file('info.json'), copy);
  const kept = fs.readFileSync(copy, 'utf8');
  call.log.append(JSON.stringify(line(30, 'me', 'Still recording.')));
  assert.equal(F.step('finish', finishing(call)).info.status, 'processing');
  fs.rmSync(copy);
  fs.linkSync(call.file('info.json'), copy);
  assert.equal(F.step('rename', { ...call.job, title: 'Mine', titleRevision: 'r', pageEdit: 'p' }).info.title, 'Mine');
  assert.equal(F.step('row', call.job), true);
  assert.notEqual(fs.readFileSync(copy, 'utf8'), kept);
  assert.equal(JSON.parse(fs.readFileSync(copy, 'utf8')).title, 'alpha', 'the copy is never written into');
});

test('A second name for the claim changes nothing, after Stop or after a crash', () => {
  for (const crash of [false, true]) {
    const at = setup();
    const call = record(A);
    if (crash) abandon(call);
    fs.linkSync(call.file(Gate.RECORDING), path.join(at.data, 'backup-claim'));
    const done = crash ? F.step('recover', { ...call.job, ...page }) : F.step('finish', finishing(call));
    assert.equal(done.info.status, 'processing');
    assert.equal(fs.existsSync(call.file(Gate.RECORDING)), false);
    assert.ok(fs.existsSync(path.join(at.data, 'backup-claim')));
  }
});

test('Another profile gives a call with a damaged claim the same four hours', () => {
  setup();
  const call = record(A);
  fs.writeFileSync(call.file(Gate.RECORDING), '');
  const run = other(`const job = ${JSON.stringify({ ...call.job, ...page })};
    F.prepare(job).then(() => console.log(JSON.stringify(F.step('recover', job))));`);
  const answer = JSON.parse(run.stdout || 'null');
  assert.equal(answer?.held, true, run.stderr);
  assert.ok(answer.again > 3.9 * HOUR);
  assert.equal(Info.read(call.file('info.json')).status, 'recording');
});
