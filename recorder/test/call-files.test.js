'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const F = require('../lib/call-files');
const store = require('../lib/store');
const Gate = require('../lib/meeting-guard');
const Info = require('../lib/meeting-info');
const L = require('../lib/meeting-lock');
const Claim = require('../lib/recording-owner');
const { T0, line, ending, folders, record, jobOf, finishing, other } = require('./call-fixture.cjs');

const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta', C = '2026-01-01-1014-gamma';
const jsonl = text => text.split('\n').filter(Boolean).map(x => JSON.parse(x));
function setup() {
  const at = folders();
  F.useData(at.data);
  return { ...at, index: () => fs.readFileSync(path.join(at.root, 'index.md'), 'utf8'), hints: () => F.waiting() };
}
/** Start in a process that then dies, as a crash does. */
function crashed(id, more = '') {
  const run = other(`const { record, finishing, line } = require(${JSON.stringify(path.join(__dirname, 'call-fixture.cjs'))});
    const call = record(${JSON.stringify(id)}); ${more}; process.exit(42);`);
  assert.equal(run.status, 42, run.stderr);
  const dir = path.join(process.env.CALL_MD_MEETINGS_DIR, id);
  return { id, dir, job: jobOf(id), read: () => Info.read(path.join(dir, 'info.json')),
    text: name => fs.readFileSync(path.join(dir, name), 'utf8') };
}
/** fs answers with an error for one file, until released. */
function held(t, method, match, code = 'EBUSY') {
  const real = fs[method];
  let on = true;
  t.mock.method(fs, method, (file, ...args) => {
    if (on && typeof file === 'string' && match(file, ...args)) throw Object.assign(new Error('held'), { code });
    return real.call(fs, file, ...args);
  });
  return () => { on = false; };
}

test('Stop finishes the call from its log in one step, and lists it', () => {
  const at = setup();
  const call = record(A);
  const done = F.step('finish', finishing(call));
  assert.equal(done.info.status, 'processing');
  assert.equal(done.info.index_pending, true);
  assert.ok(done.speech.me > 0 && done.speech.them > 0);
  assert.match(call.text('transcript.md'), /What does it cost/);
  assert.match(call.text('metrics.md'), /Talk|talk/);
  assert.ok(fs.existsSync(call.file('summary.md')));
  assert.equal(fs.existsSync(call.file(Gate.RECORDING)), false);
  assert.deepEqual(at.hints(), [A]);
  assert.equal(F.step('row', call.job), true);
  assert.equal(at.index().split('](' + A + ')').length, 2);
  assert.equal(call.read().index_pending, undefined);
  assert.deepEqual(at.hints(), []);
  // Asked twice, it changes nothing.
  assert.equal(F.step('finish', { ...finishing(call) }).already, true);
});

test('An interrupted call whose log is held at launch stays unfinished and is finished later', t => {
  setup();
  const call = crashed(A);
  const release = held(t, 'readFileSync', file => path.basename(file) === 'events.jsonl');
  assert.throws(() => F.step('recover', { ...call.job, exported: { status: 'pending' }, page: true }), { code: 'EBUSY' });
  assert.equal(call.read().status, 'recording');
  assert.deepEqual(fs.readdirSync(call.dir).sort(), [Gate.RECORDING, 'events.jsonl', 'info.json']);
  release();
  const done = F.step('recover', { ...call.job, exported: { status: 'pending' }, page: true });
  assert.equal(done.info.status, 'processing');
  assert.equal(done.info.duration_sec, 21);
  assert.match(call.text('transcript.md'), /What does it cost/);
  const events = jsonl(call.text('events.jsonl'));
  assert.deepEqual(events.filter(e => e.t === 'ended').map(e => [e.reason, e.duration_sec]), [['interrupted', 21]]);
});

test('A crash at any point of finishing leaves the call to be finished once', () => {
  for (const at of ['transcript.md', 'metrics.md', 'summary.md', 'info.json']) {
    setup();
    const call = crashed(A, `const job = finishing(call), rename = fs.renameSync;
      fs.renameSync = (from, to) => { rename(from, to); if (path.basename(to) === ${JSON.stringify(at)}) process.exit(42); }; F.step('finish', job)`);
    const done = F.step('recover', { ...call.job, exported: { status: 'pending' }, page: true });
    assert.equal(done.info.status, 'processing', at);
    assert.equal(done.info.duration_sec, 60, at);
    assert.equal(jsonl(call.text('events.jsonl')).filter(e => e.t === 'ended').length, 1);
    assert.equal(fs.existsSync(path.join(call.dir, Gate.RECORDING)), false);
    assert.deepEqual(fs.readdirSync(path.dirname(call.dir)).filter(n => n.startsWith('.callmd-stage')), []);
  }
});

test('A last line cut short by a crash keeps its own line', () => {
  setup();
  const call = crashed(A, "fs.appendFileSync(call.file('events.jsonl'), '{\"t\":\"transc')");
  assert.equal(F.step('recover', { ...call.job, exported: {}, page: true }).info.status, 'processing');
  const lines = call.text('events.jsonl').trimEnd().split('\n');
  assert.equal(lines.at(-2), '{"t":"transc');
  assert.equal(JSON.parse(lines.at(-1)).t, 'ended');
  assert.equal(JSON.parse(lines.at(-1)).reason, 'interrupted');
  assert.equal(require('../lib/transcript').restarted(store.readJsonLines(path.join(call.dir, 'events.jsonl'))), true, 'the call still counts as interrupted');
});

test('A live call is never recovered, by this launch or another', () => {
  setup();
  const call = record(A);
  assert.deepEqual(F.step('recover', call.job), { held: true });
  const run = other(`const job = ${JSON.stringify({ ...call.job })};
    F.prepare(job).then(() => { console.log(JSON.stringify(F.step('recover', job))); });`);
  assert.deepEqual(JSON.parse(run.stdout), { held: true }, run.stderr);
  assert.equal(call.read().status, 'recording');
  assert.equal(jsonl(call.text('events.jsonl')).some(e => e.t === 'ended'), false);
});

/** A call as 2.2.0 leaves it in a crash: no claim, and its own current.json when it was this profile's. */
function crashedIn220(at, id, { current = {}, more = '' } = {}) {
  const call = crashed(id, "fs.unlinkSync(call.file('.callmd-recording'));" + more);
  const info = call.read();
  if (current) fs.writeFileSync(path.join(at.data, 'current.json'), JSON.stringify({ meeting_id: id, dir: call.dir, title: info.title, started_at: info.started_at, source: 'user', ...current }));
  return { ...call, job: { ...call.job, exported: { status: 'pending' }, page: true } };
}
/** What the app does with current.json when it starts. */
function starts(at) {
  Claim.keepProof(path.join(at.data, 'current.json'));
  fs.writeFileSync(path.join(at.data, 'current.json'), '{}');
}
const rested = (call, hours) => {
  const then = new Date(Date.now() - hours * 60 * 60 * 1000);
  for (const name of ['info.json', 'events.jsonl']) fs.utimesSync(path.join(call.dir, name), then, then);
};
const proofs = at => JSON.parse(fs.readFileSync(path.join(at.data, 'left-recording.json'), 'utf8')).calls.length;

test('A recording of this profile that 2.2.0 left in a crash is finished at the first start', () => {
  const at = setup();
  const call = crashedIn220(at, A);
  assert.equal(F.step('recover', call.job).held, true, 'nothing known yet');
  starts(at);
  const done = F.step('recover', call.job);
  assert.equal(done.info.status, 'processing');
  assert.deepEqual(done.info.export, { status: 'pending' }, 'its recording is fetched');
  assert.equal(proofs(at), 0);
  assert.equal(F.step('recover', call.job).already, true);
  assert.equal(jsonl(call.text('events.jsonl')).filter(e => e.t === 'ended').length, 1);
});

test('What current.json said is kept through a held file, a crash while finishing and more starts', t => {
  const at = setup();
  const call = crashedIn220(at, A);
  starts(at);
  const release = held(t, 'readFileSync', file => path.basename(file) === 'events.jsonl');
  assert.throws(() => F.step('recover', call.job), { code: 'EBUSY' });
  release();
  starts(at);
  const died = other(`const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (path.basename(to) === 'info.json') process.exit(42); rename(from, to); };
    F.step('recover', ${JSON.stringify(call.job)});`, { data: at.data });
  assert.equal(died.status, 42, died.stderr);
  assert.equal(call.read().status, 'recording');
  starts(at);
  assert.equal(proofs(at), 1);
  assert.equal(F.step('recover', call.job).info.status, 'processing');
  assert.equal(jsonl(call.text('events.jsonl')).filter(e => e.t === 'ended').length, 1);
  assert.equal(proofs(at), 0);
});

test('current.json proves nothing about another recording, another folder or another profile', () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
  for (const current of [{ started_at: '2026-01-01T09:00:00.000Z' }, { meeting_id: B }, { dir: elsewhere }, { dir: undefined }, null]) {
    const at = setup();
    const call = crashedIn220(at, A, { current });
    starts(at);
    assert.equal(F.step('recover', call.job).held, true, JSON.stringify(current));
    assert.equal(call.read().status, 'recording');
  }
  const at = setup();
  const call = crashedIn220(at, A);
  fs.writeFileSync(path.join(at.data, 'current.json'), '{"meeting_id": "2026');
  starts(at);
  assert.equal(F.step('recover', call.job).held, true, 'unreadable');
});

test('Without that proof a call of an earlier version is left alone while it changes, and finished once after four hours', () => {
  const at = setup();
  const call = crashedIn220(at, A, { current: null });
  rested(call, 3.9);
  const { held, again } = F.step('recover', call.job);
  assert.equal(held, true);
  assert.ok(again > 0 && again < 0.11 * 60 * 60 * 1000, String(again));
  rested(call, 5);
  fs.appendFileSync(path.join(call.dir, 'events.jsonl'), JSON.stringify(line(30, 'me', 'Still talking.')) + '\n');
  assert.equal(F.step('recover', call.job).held, true, 'the log grew');
  rested(call, 5);
  fs.utimesSync(path.join(call.dir, 'info.json'), new Date(), new Date());
  assert.equal(F.step('recover', call.job).held, true, 'the record changed');
  rested(call, 4.1);
  assert.equal(F.step('recover', call.job).info.status, 'processing');
  assert.equal(F.step('recover', call.job).already, true);
  assert.equal(jsonl(call.text('events.jsonl')).filter(e => e.t === 'ended').length, 1);
});

test('A finished call whose claim could not be removed loses it at the next launch', () => {
  setup();
  const call = crashed(A, `const unlink = fs.unlinkSync, job = finishing(call);
    fs.unlinkSync = file => { if (path.basename(file) === '.callmd-recording') throw Object.assign(new Error(), { code: 'EPERM' }); unlink(file); };
    F.step('finish', job)`);
  assert.equal(call.read().status, 'processing');
  assert.ok(fs.existsSync(path.join(call.dir, Gate.RECORDING)));
  assert.equal(F.step('recover', call.job).already, true);
  assert.equal(fs.existsSync(path.join(call.dir, Gate.RECORDING)), false);
});

test('index_pending: killed between save and row, and between row and clearing, the row is there once at the next launch', () => {
  for (const [where, stop] of [
    ['between save and row', 'process.exit(42)'],
    ['between row and clearing', `const rename = fs.renameSync; let row = false;
      fs.renameSync = (from, to) => { if (row && path.basename(to) === 'info.json') process.exit(42); rename(from, to); if (path.basename(to) === 'index.md') row = true; }; F.step('row', call.job)`],
  ]) {
    const at = setup();
    fs.writeFileSync(path.join(at.root, 'index.md'), '\ufeffmy notes\r\n');
    const run = other(`const { record, finishing } = require(${JSON.stringify(path.join(__dirname, 'call-fixture.cjs'))});
      const call = record('${A}'); F.step('finish', finishing(call)); ${stop};`, { data: at.data });
    assert.equal(run.status, 42, run.stderr);
    assert.deepEqual(F.waiting(), [A], where);
    assert.equal(F.step('waitingRow', { id: A }), true);
    assert.equal(at.index().split('](' + A + ')').length, 2, where);
    assert.ok(at.index().startsWith('\ufeffmy notes\r\n'));
    assert.equal(Info.read(path.join(at.root, A, 'info.json')).index_pending, undefined);
    assert.deepEqual(F.waiting(), []);
  }
});

test('index_pending: a call another profile deletes meanwhile never gets a row', t => {
  const at = setup();
  const call = record(A);
  F.step('finish', finishing(call));
  const run = other(`Gate.withDelete('${A}', c => { fs.writeFileSync(c.marker, ''); fs.renameSync(c.dir, c.tombstone); });`);
  assert.equal(run.status, 0, run.stderr);
  const steps = () => ['row', 'waitingRow'].map(name => { try { return F.step(name, name === 'row' ? call.job : { id: A }); } catch (error) { return error.code; } });
  assert.deepEqual(steps(), ['EBUSY', 'EBUSY'], 'still being deleted');
  fs.rmSync(Gate.tombstonePath(A), { recursive: true });
  fs.writeFileSync(path.join(at.root, 'index.md'), 'notes\n');
  assert.deepEqual(steps(), ['EBUSY', 'EBUSY'], 'one look is not enough');
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + 1100);
  assert.deepEqual(steps(), [false, false]);
  assert.equal(at.index(), 'notes\n');
  assert.equal(fs.existsSync(call.dir), false);
  assert.deepEqual(F.waiting(), []);
});

test('A list that cannot be read keeps the row waiting and is never written again as if it were empty', t => {
  const at = setup();
  const file = path.join(at.root, 'index.md');
  fs.writeFileSync(file, 'keep me\n');
  const call = record(A);
  F.step('finish', finishing(call));
  const release = held(t, 'readFileSync', name => name === file);
  assert.throws(() => F.step('row', call.job), { code: 'EBUSY' });
  assert.equal(call.read().index_pending, true);
  assert.deepEqual(F.waiting(), [A]);
  release();
  assert.equal(F.step('row', call.job), true);
  assert.match(at.index(), /^keep me\n/);
});

test('Two calls stopped together, and a recovery beside a new call, each keep their row in the list', async () => {
  const at = setup();
  const script = id => `const { record, finishing } = require(${JSON.stringify(path.join(__dirname, 'call-fixture.cjs'))});
    const call = record('${id}'); F.step('finish', finishing(call));
    const again = (n = 0) => { try { F.step('row', call.job); } catch (e) { if (e.code !== 'EBUSY' || n > 500) throw e; setTimeout(again, 5, n + 1); } };
    again();`;
  const { spawn } = require('node:child_process');
  const run = id => new Promise((resolve, reject) => {
    const code = `const fs = require('node:fs'), F = require('./call-files'); F.useData(${JSON.stringify(fs.mkdtempSync(path.join(os.tmpdir(), 'p-')))});
      require(${JSON.stringify(require.resolve('./call-fixture.cjs'))}).tryNow(process.env.CALL_MD_MEETINGS_DIR); ${script(id)}`;
    const child = spawn(process.execPath, ['-e', code], { cwd: path.join(__dirname, '../lib'), env: { ...process.env, CALL_MD_DEV: '1' }, stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('exit', status => status === 0 ? resolve() : reject(new Error('exit ' + status)));
  });
  await Promise.all([run(A), run(B), run('2026-01-01-1013-delta')]);
  const old = crashed(C);
  await Promise.all([run('2026-01-01-1016-epsilon'), (async () => {
    F.step('recover', { ...old.job, exported: {}, page: true });
    for (;;) {
      try { F.step('row', old.job); break; }
      catch (error) { if (error.code !== 'EBUSY') throw error; await new Promise(r => setTimeout(r, 5)); }
    }
  })()]);
  for (const id of [A, B, C, '2026-01-01-1013-delta', '2026-01-01-1016-epsilon']) assert.equal(at.index().split('](' + id + ')').length, 2, id);
});

test('Lines VideoDB stored are added once, without those said while muted, and never after the record says that they were read', () => {
  setup();
  const muted = (sec, on) => ({ t: 'muted', src: 'them', muted: on, ts: T0 + sec * 1000 });
  const call = record(A, { events: [line(10, 'me', 'First.'), muted(30, true), muted(40, false)], info: { stored_lines: { status: 'pending' } } });
  F.step('finish', finishing(call));
  const texts = () => jsonl(call.text('events.jsonl')).filter(e => e.t === 'transcript').map(e => e.text);
  const job = { ...call.job, side: 'them', whole: true, edgeMs: 1500, lines: [line(20, 'them', 'Second.'), line(38, 'them', 'Said while muted.'), line(50, 'them', 'Third.')] };
  assert.deepEqual(F.step('stored', job), { added: 2, leftOut: 1, none: false });
  assert.equal(call.read().stored_lines.status, 'pending');
  assert.deepEqual(F.step('stored', { ...job, side: 'me', lines: [], whole: true }), { added: 0, leftOut: 0, none: true }, 'VideoDB lost what it had sent');
  assert.deepEqual(F.step('stored', { ...job, status: 'read' }), { added: 2, leftOut: 1, none: false }, 'counted again by a second try, and not added again');
  assert.deepEqual([call.read().stored_lines.status, call.read().stored_lines.lines], ['read', 2]);
  assert.deepEqual(F.step('stored', { ...job, lines: [line(55, 'them', 'Too late.')] }), { added: 0 });
  assert.deepEqual(texts(), ['First.', 'Second.', 'Third.']);
  assert.deepEqual([...call.text('transcript.md').matchAll(/(First|Second|Third|Said|Too)/g)].map(m => m[0]), ['First', 'Second', 'Third']);
});

test('A call left pending by an earlier version, with late lines only in its log, gets them into transcript.md and metrics.md', () => {
  for (const last of [{ side: 'me', lines: [], status: 'read' }, { status: 'failed' }]) {
    folders();
    const call = record(A), at = T0 + 40_000;
    F.step('finish', finishing(call));
    store.writeJson(call.file('info.json'), { ...call.read(), stored_lines: { status: 'pending' } });
    const before = call.text('metrics.md');
    fs.appendFileSync(call.file('events.jsonl'), JSON.stringify({ t: 'transcript', ts: Date.now(), src: 'me', text: 'Only in the log.', start: at, end: at + 9000, backfill: true }) + '\n');
    F.step('stored', { ...call.job, edgeMs: 1000, ...last });
    assert.match(call.text('transcript.md'), /Only in the log\./);
    assert.notEqual(call.text('metrics.md').split('---')[1], before.split('---')[1]);
    assert.equal(call.read().stored_lines.status, last.status);
  }
});

test('Lines nobody can say who spoke stay in the transcript when a later step writes it again', () => {
  setup();
  const call = record(A, { events: [line(10, 'me', 'First.'), { ...line(20, null, 'Somebody said this.'), t: 'unnamed', filled: true }] });
  F.step('finish', finishing(call));
  assert.match(call.text('transcript.md'), /Unknown speaker:\*\* Somebody said this\./);
  F.step('event', { ...call.job, event: line(30, 'them', 'Late.') });
  assert.match(call.text('transcript.md'), /First\.[^]*Unknown speaker:\*\* Somebody said this\.[^]*Late\./);
  F.step('autoTitle', { ...call.job, title: 'Price talk', was: 'alpha', wasSource: 'time', titleRevision: 'r' });
  assert.match(call.text('transcript.md'), /# Transcript: Price talk[^]*Somebody said this\.[^]*Late\./);
  assert.deepEqual(F.takeNotes(), []);
});

const steps = call => ({
  finish: [{ claim: call.claim, ended: { ended_at: new Date(T0).toISOString(), duration_sec: 1 }, exported: {} }],
  recover: [{ exported: {} }],
  event: [{ event: { t: 'exported' } }, { event: line(30, 'me', 'late') }],
  fill: [{ words: [] }],
  stored: [{ side: 'me', lines: [line(30, 'me', 'late')], whole: true, edgeMs: 1500 }, { status: 'failed' }],
  change: [{ base: Info.base(call.read()), next: { ...call.read(), x: 1 } }],
  rename: [{ title: 'Other', titleRevision: 'r' }],
  autoTitle: [{ title: 'Other', was: 'alpha', wasSource: 'time' }],
  state: ['summary.json', 'coach.json', 'delivery-tokens.json'].map(name => ({ name, value: {} })),
  tick: [{ item: 'Send the deck', done: true }],
  link: [{ url: 'https://example.com/v' }],
  summary: [{ summary: { overview: 'x', topics: [], decisions: [], actionItems: [], questions: [] } }],
  recap: [{ text: '## Overview\n\nx' }],
  review: [{ options: {} }],
  row: [{}],
  sweep: [{}],
});
test('No step brings back a deleted call or writes into the one that took its place', () => {
  assert.deepEqual([...Object.keys(steps(record((setup(), A)))), 'waitingRow'].sort(), F.STEPS.toSorted(), 'every step has a case');
  for (const what of ['marked', 'moved away', 'deleted', 'replaced']) {
    const at = setup();
    const call = record(A);
    const cases = steps(call);
    call.log.append(JSON.stringify(ending));
    if (what === 'marked') fs.writeFileSync(call.file(Gate.MARKER), '');
    if (what === 'moved away') fs.renameSync(call.dir, Gate.tombstonePath(A));
    if (what === 'deleted') fs.rmSync(call.dir, { recursive: true });
    if (what === 'replaced') {
      fs.renameSync(call.dir, path.join(at.root, 'aside'));
      fs.cpSync(path.join(at.root, 'aside'), call.dir, { recursive: true });
      fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), capture_session_id: 'cap-other', started_at: new Date(T0 + 60000).toISOString() }));
    }
    const list = dir => fs.existsSync(dir) && fs.readdirSync(dir).sort().map(n => [n, fs.readFileSync(path.join(dir, n), 'utf8')]);
    const before = list(call.dir);
    for (const [name, jobs] of Object.entries(cases)) for (const args of jobs) {
      let answer;
      try { answer = F.step(name, { ...call.job, ...args }); } catch (error) { answer = error.code; }
      assert.ok([false, 'EBUSY', 'ENOENT'].includes(answer), `${name}, ${what}: ${JSON.stringify(answer)}`);
    }
    assert.deepEqual(list(call.dir), before, what);
    assert.equal(fs.existsSync(path.join(at.root, 'index.md')), false);
  }
});

test('A copy of the call put in its place gets the late writes, and Delete still refuses it', () => {
  setup();
  const call = record(A);
  F.step('finish', finishing(call));
  const swap = () => {
    fs.renameSync(call.dir, call.dir + '-aside');
    fs.cpSync(call.dir + '-aside', call.dir, { recursive: true });
    fs.rmSync(call.dir + '-aside', { recursive: true });
  };
  F.takeNotes();
  swap();
  assert.notEqual(Gate.fingerprint(call.dir), call.source);
  assert.equal(F.step('rename', { ...call.job, title: 'Mine', titleRevision: 'r' }).info.title, 'Mine');
  assert.ok(F.step('event', { ...call.job, event: line(30, 'me', 'late') }));
  assert.match(call.text('transcript.md'), /late/);
  assert.equal(F.step('recover', call.job).already, true);
  assert.equal(F.takeNotes().filter(note => /another number/.test(note.text)).length, 1, 'said once');
  assert.throws(() => Gate.withDelete(A, c => { swap(); Gate.check(c); }), { code: 'ESTALE' });
});

test('A step for another recording in the same folder writes nothing', () => {
  setup();
  const call = record(A);
  assert.equal(F.step('rename', { ...call.job, session: 'another', title: 'x' }), false);
  assert.equal(F.step('rename', { ...call.job, started: 'another', title: 'x' }), false);
  assert.throws(() => F.step('rename', { id: A, title: 'x' }), { code: 'EINVAL' });
  assert.throws(() => F.step('erase', call.job), { code: 'EINVAL' });
  assert.equal(call.read().title, 'alpha');
});

test('Late changes keep each other: a rename, a new title, a late line, an outcome and a change worked out earlier', () => {
  setup();
  const call = record(A);
  F.step('finish', finishing(call));
  const seen = call.read();
  const base = Info.base(seen);
  assert.ok(F.step('autoTitle', { ...call.job, title: 'Price talk', was: 'alpha', wasSource: 'time', titleRevision: 'a' }));
  assert.match(call.text('transcript.md'), /Price talk/);
  const renamed = F.step('rename', { ...call.job, title: 'Mine', titleRevision: 'b', pageEdit: 'p' });
  assert.equal(renamed.info.title_source, 'given');
  assert.equal(renamed.info.page_title_edit, 'p');
  assert.equal(F.step('autoTitle', { ...call.job, title: 'Too late', was: 'alpha', wasSource: 'time' }), false);
  assert.ok(F.step('event', { ...call.job, event: line(50, 'them', 'One more thing.') }));
  assert.match(call.text('transcript.md'), /One more thing/);
  assert.equal(F.step('event', { ...call.job, event: { t: 'export_failed' }, onlyIf: 'failed' }), true);
  assert.equal(jsonl(call.text('events.jsonl')).some(e => e.t === 'export_failed'), false);
  const next = { ...seen, label: { video_id: 'v' } };
  assert.equal(F.step('change', { ...call.job, base, next }).info.title, 'Mine');
  assert.throws(() => F.step('change', { ...call.job, base, next: { ...seen, title: 'Old writer' } }), { code: 'EBUSY' });
  assert.throws(() => F.step('change', { ...call.job, base, next, strict: true }), { code: 'EBUSY' });
  assert.deepEqual([call.read().title, call.read().label], ['Mine', { video_id: 'v' }]);
});

test('A lock from another run of our own pid is cleared; nobody waits for the system on the main thread', async t => {
  setup();
  const call = record(A);
  const cp = require('node:child_process');
  for (const name of ['execFileSync', 'spawnSync', 'execSync']) t.mock.method(cp, name, assert.fail);
  await F.prepare(call.job);
  const parts = L.token().split('.');
  parts[4] = 'e'.repeat(12);
  const gate = path.join(path.dirname(call.dir), '.callmd-lock-' + require('../lib/paths').profileId(A));
  fs.mkdirSync(gate);
  fs.writeFileSync(path.join(gate, parts.join('.')), '');
  assert.ok(F.step('rename', { ...call.job, title: 'Other' }));
});

// ------------------------------------------------------ what a power cut may take back

const NO_FOLDERS = process.platform === 'win32' && 'Windows has no wait for a folder';
/**
 * Watches the order: every save waits for its own text, and before the call is marked as done (the record, a line in the log,
 * the proof of a call left behind) or a step answers, the drive has the names of the files saved before. Gives what still waits.
 */
function watched(t, call) {
  const at = new Map(), waiting = new Set(), waits = [], bad = [];
  const { openSync, closeSync, writeFileSync, renameSync, fsyncSync } = fs, flushed = new Set(), root = path.dirname(call.dir);
  const live = to => JSON.parse(fs.readFileSync(to, 'utf8')).status === 'recording';
  let log = false; // whether the drive has all of it
  const rest = what => { if (waiting.size) bad.push(what + ' before ' + [...waiting]); };
  t.mock.method(fs, 'openSync', (file, ...args) => { const fd = openSync(file, ...args); at.set(fd, String(file)); return fd; });
  t.mock.method(fs, 'closeSync', fd => { at.delete(fd); return closeSync(fd); });
  t.mock.method(fs, 'writeFileSync', (file, text, options) => {
    const name = at.get(file) ?? String(file);
    if (path.basename(name) === 'events.jsonl') { rest('a line in the log'); log = false; }
    if (options?.flush) flushed.add(name);
    return writeFileSync(file, text, options);
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    const dir = at.get(fd);
    if (path.basename(dir) === 'events.jsonl') log = true;
    if (fs.fstatSync(fd).isDirectory()) waits.push(path.basename(dir));
    for (const file of waiting) if (path.dirname(file) === dir) waiting.delete(file);
    return fsyncSync(fd);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'info.json') {
      rest('the record');
      if (fs.existsSync(to) && live(to) && !log) bad.push('the end of the call before its log');
    }
    if (path.basename(to) === 'left-recording.json') rest('the proof');
    renameSync(from, to);
    if (path.dirname(to) !== call.dir && path.dirname(to) !== root || path.basename(from).startsWith('.callmd-lock-') || path.basename(to).startsWith('.callmd-')) return;
    if (!flushed.has(from)) bad.push(path.basename(to) + ' without its text');
    waiting.add(to);
  });
  return { waits, bad, waiting: () => [...waiting].map(file => path.basename(file)) };
}

test('Nothing is deleted or marked as done before the drive has what it rests on, also when an earlier try saved it', { skip: NO_FOLDERS }, t => {
  const marks = { finish: ['info.json'], recover: [], fill: ['info.json'], stored: ['info.json'], autoTitle: ['info.json'], row: ['info.json'], event: [] };
  const summary = { overview: [{ text: 'Ten seats.', at: 1 }], keyPoints: [], decisions: [], actionItems: [] };
  const jobs = call => ({
    finish: finishing(call),
    row: {},
    event: { event: line(30, 'me', 'late') },
    stored: { side: 'me', lines: [line(40, 'me', 'stored')], whole: true, edgeMs: 1500, status: 'read' },
    fill: { words: [] },
    autoTitle: { title: 'Other', was: 'alpha', wasSource: 'time', titleRevision: 'r' },
    link: { url: 'https://example.com/v' },
    summary: { summary },
    state: { name: 'summary.json', value: { status: 'ready' }, keep: 'ready' },
    review: { options: {} },
    recap: { text: '## Overview\n\nTheirs.' },
  });
  const at = setup(), call = record(A), all = jobs(call);
  for (const [name, job] of Object.entries(all)) {
    if (name === 'stored') fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), stored_lines: { status: 'pending' } }));
    for (const again of ['link', 'summary', 'state', 'review', 'recap'].includes(name) ? [false, true] : [false]) {
      const look = watched(t, call);
      assert.ok(F.step(name, { ...call.job, ...job }), name);
      t.mock.restoreAll();
      assert.deepEqual([look.bad, look.waiting()], [[], marks[name] ?? []], name);
      if (again) assert.ok(look.waits.includes(A), `${name}, a second time`);
    }
  }
  // A call that a crash left, and what current.json had said about it.
  const left = crashed(B), proof = path.join(at.data, 'left-recording.json');
  fs.writeFileSync(proof, JSON.stringify({ calls: [{ meeting_id: B, dir: left.dir, started_at: left.read().started_at }] }));
  const look = watched(t, left);
  assert.equal(F.step('recover', { ...left.job, exported: { status: 'pending' }, page: true }).info.status, 'processing');
  t.mock.restoreAll();
  assert.deepEqual([look.bad, look.waiting(), JSON.parse(fs.readFileSync(proof, 'utf8')).calls], [[], [], []]);
});

test('Stop with a log that is not on the drive yet does not finish the call, and the next try does', t => {
  setup();
  const call = record(A), stop = finishing(call), real = fs.fsyncSync, log = fs.statSync(call.file('events.jsonl')).ino;
  let broken = true;
  t.mock.method(fs, 'fsyncSync', fd => { if (broken && fs.fstatSync(fd).ino === log) throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'fsync' }); return real(fd); });
  assert.throws(() => F.step('finish', stop), { code: 'EBUSY', system: 'EIO' });
  assert.equal(call.read().status, 'recording');
  assert.ok(fs.existsSync(call.file(Gate.RECORDING)));
  broken = false;
  const done = F.step('finish', stop);
  assert.deepEqual([done.info.status, done.already, done.speech.me > 0], ['processing', undefined, true]);
});

/** The waits in the background: what each was for, and an error for some of them. */
function inBackground(t, broken = () => null) {
  const { open } = fs.promises, waits = [];
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args), { sync } = handle;
    handle.sync = async () => {
      waits.push(path.basename(file));
      const code = broken(file);
      if (code) throw Object.assign(new Error(code), { code, syscall: 'fsync' });
      return sync.call(handle);
    };
    return handle;
  });
  return waits;
}
const placeOf = (at, call) => ({ dir: call.dir, root: at.root, who: { source: call.job.source } });
const FIRST = [Gate.RECORDING, 'events.jsonl', 'info.json'];

test('Record waits for no drive, and what it wrote is waited for in the background: first the texts, then the folders', async t => {
  const at = setup();
  const synced = t.mock.method(fs, 'fsyncSync'), written = t.mock.method(fs, 'writeFileSync');
  const call = record(A);
  assert.equal(synced.mock.callCount() + written.mock.calls.filter(({ arguments: [, , options] }) => options?.flush).length, 0);
  const waits = inBackground(t);
  await Claim.onDrive(placeOf(at, call));
  assert.deepEqual(waits, [...FIRST, ...(NO_FOLDERS ? [] : [A, path.basename(at.root)])]);
});

test('A wait in the background that fails is not taken for done, and one that a folder cannot have is', { skip: NO_FOLDERS }, async t => {
  const at = setup(), call = record(A), place = placeOf(at, call);
  let code, where;
  inBackground(t, file => file === where && code);
  for (where of [...FIRST.map(name => call.file(name)), call.dir, at.root]) {
    code = 'EIO';
    await assert.rejects(Claim.onDrive(place), { code }, path.basename(where));
  }
  for (where of [call.dir, at.root]) for (code of ['EINVAL', 'ENOTSUP']) await Claim.onDrive(place);
  where = call.file('info.json');
  await assert.rejects(Claim.onDrive(place), { code: 'ENOTSUP' }, 'a file has such a wait');
});

test('Another folder in the place of the call\'s is not the one that was waited for, whenever it came there', { skip: NO_FOLDERS }, async t => {
  const at = setup(), call = record(A), place = placeOf(at, call);
  let now = false;
  inBackground(t, file => {
    if (!now || file !== at.root) return;
    fs.renameSync(call.dir, call.dir + '-old');
    fs.cpSync(call.dir + '-old', call.dir, { recursive: true });
    now = false;
  });
  await Claim.onDrive(place);
  now = true;
  await assert.rejects(Claim.onDrive(place), { code: 'ESTALE' }, 'during the waits');
  await assert.rejects(Claim.onDrive(place), { code: 'ESTALE' }, 'before them');
});

test('Until the calls folder is known to be on the drive, the finish waits for it before the record says that the call has ended', { skip: NO_FOLDERS }, t => {
  for (const [placed, left, want] of [[true, false, false], [undefined, false, true], [undefined, true, true]]) {
    const at = setup(), call = left ? crashed(B) : record(A), root = fs.statSync(at.root).ino, real = fs.fsyncSync;
    const seen = [];
    const mock = t.mock.method(fs, 'fsyncSync', fd => { if (fs.fstatSync(fd).ino === root) seen.push(call.read().status); return real(fd); });
    if (left) F.step('recover', { ...call.job, exported: { status: 'pending' }, page: true });
    else F.step('finish', { ...finishing(call), placed });
    mock.mock.restore();
    assert.equal(call.read().status, 'processing');
    assert.deepEqual(seen, want ? ['recording'] : [], `placed ${placed}, left behind ${left}`);
  }
});

test('A drive that fails in the wait: the step has not worked, nothing is marked as done, and the next try goes on', { skip: NO_FOLDERS }, t => {
  const at = setup(), call = record(A), real = fs.fsyncSync, stop = finishing(call);
  let broken = true;
  t.mock.method(fs, 'fsyncSync', fd => { if (broken && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'fsync' }); return real(fd); });
  const twice = (name, job, undone) => {
    broken = true;
    assert.throws(() => F.step(name, { ...call.job, ...job }), { code: 'EBUSY', system: 'EIO' }, name);
    undone();
    broken = false;
    assert.ok(F.step(name, { ...call.job, ...job }), name);
  };
  twice('finish', stop, () => assert.equal(call.read().status, 'recording'));
  twice('row', {}, () => assert.deepEqual([call.read().index_pending, at.hints()], [true, [A]]));
  twice('link', { url: 'https://example.com/v' }, () => {});
  twice('recap', { text: '## Overview\n\nTheirs.' }, () => {});
  assert.equal(call.text('summary.md').match(/Theirs\./g).length, 1);
  assert.equal(at.index().split('](' + A + ')').length, 2);
});

test('A call left behind whose record was saved, and then the wait failed: the next try still answers as the one that finished it', { skip: NO_FOLDERS }, t => {
  setup();
  const left = crashed(B), folder = fs.statSync(left.dir).ino, real = fs.fsyncSync;
  let broken = true;
  t.mock.method(fs, 'fsyncSync', fd => {
    if (broken && fs.fstatSync(fd).ino === folder && left.read().status !== 'recording') throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'fsync' });
    return real(fd);
  });
  const recover = () => F.step('recover', { ...left.job, exported: { status: 'pending' }, page: true });
  for (const n of [1, 2]) { // the second try finds the record saved, and waits all the same
    assert.throws(recover, { code: 'EBUSY', system: 'EIO' }, `try ${n}`);
    assert.equal(left.read().status, 'processing');
  }
  broken = false;
  assert.ok(recover().speech.me > 0);
});
