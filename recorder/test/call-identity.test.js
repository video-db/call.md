'use strict';

/**
 * A late write never reaches another call, whatever the drive says about file numbers: the call's own
 * record decides. Numbers only back up a record in which something is missing, where they mean something.
 */
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../lib/call-files');
const Gate = require('../lib/meeting-guard');
const Info = require('../lib/meeting-info');
const L = require('../lib/meeting-lock');
const P = require('../lib/paths');
const store = require('../lib/store');
const { T0, folders, tryNow, line, record, jobOf, finishing, other } = require('./call-fixture.cjs');

const BESIDE = process.platform === 'win32'; // every save goes beside the file there
const A = '2026-01-01-1010-alpha';
const SECOND = { capture_session_id: 'cap-second', started_at: '2026-01-01T11:11:00.000Z', title: 'Second' };
const page = { exported: { status: 'pending' }, page: true };
const SUMMARY = { overview: [{ text: 'We talked about the price.', at: 10 }], keyPoints: [], decisions: [], actionItems: [] };
const ALL_EQUAL = s => { s.dev = 1n; s.ino = 1n; s.birthtimeNs = 1n; };
const ALL_OTHERS = s => { s.dev += 1000n; s.ino += 1000000n; s.birthtimeNs += 1000000000n; };

/** Every number the system gives from now on, as another drive gives them. */
function numbers(t, change) {
  for (const name of ['lstatSync', 'fstatSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      const s = real.apply(fs, args);
      if (typeof s?.ino === 'bigint') change(s);
      return s;
    });
  }
}
function setup() {
  const at = folders();
  F.useData(at.data);
  F.takeNotes();
  return at;
}
const shot = dir => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
const left = root => fs.readdirSync(root).filter(name => name.startsWith('.callmd'));
const outcome = run => { try { return run(); } catch (error) { return error.code; } };

/** A call, and another recording that now has its name. */
function pair(steady) {
  const at = setup();
  if (steady !== undefined) tryNow(at.root, steady);
  const one = record(A), base = Info.base(one.read()), fin = finishing(one);
  const aside = one.dir + '-aside';
  fs.renameSync(one.dir, aside);
  const two = record(A, { events: [line(5, 'me', 'The second call.')], info: SECOND });
  /** Puts the first call in the place of the second, or back. */
  const swap = (inPlace, out) => { fs.renameSync(one.dir, out); fs.renameSync(inPlace, one.dir); };
  return { at, one, two, base, fin, aside, swap };
}
const jobs = ({ one, base, fin }) => ({
  event: { event: line(30, 'them', 'Late.') }, fill: { words: [] }, stored: { side: 'them', lines: [{ text: 'Late.', start: T0 + 26000, end: T0 + 30000 }], whole: true, edgeMs: 1500, status: 'read' }, change: { base, next: { ...JSON.parse(base), x: 1 } },
  rename: { title: 'Mine', titleRevision: 'r' }, autoTitle: { was: 'Second', wasSource: 'time', title: 'T', titleRevision: 'r' },
  state: { name: 'summary.json', value: { a: 1 } }, tick: { item: 'Send the deck', done: true }, link: { url: 'https://example.com/v' }, summary: { summary: SUMMARY }, recap: { text: '## Overview' }, review: { options: {} },
  finish: fin, recover: page, row: {}, sweep: {},
});

for (const [how, steady] of [['a drive without steady numbers', false], ['a wrong answer about the drive', true]]) {
  test('With every number the same, no step of one call reaches another recording in its place: ' + how, t => {
    numbers(t, ALL_EQUAL);
    const names = Object.keys(jobs(pair(steady)));
    assert.deepEqual([...names, 'waitingRow'].sort(), F.STEPS.toSorted(), 'every step has a case; waitingRow names no recording');
    for (const name of names) for (const ended of [false, true]) {
      const both = pair(steady), { one, two } = both;
      assert.equal(one.source, two.source);
      if (ended) F.step('finish', finishing(two));
      const before = shot(two.dir);
      assert.equal(F.step(name, { ...one.job, ...jobs(both)[name] }), false, name);
      assert.deepEqual(shot(two.dir), before, name);
    }
    const { one, two, base } = pair(steady);
    const before = shot(two.dir);
    assert.throws(() => one.log.append('{"t":"note","from":"the first call"}'), { code: 'EANOTHER' });
    assert.throws(() => Info.commit(two.file('info.json'), { ...JSON.parse(base), x: 1 }, { base: Info.restore(base, one.source) }), { code: 'EANOTHER' });
    assert.throws(() => F.step('state', { id: A, source: one.source, name: 'summary.json', value: {} }), { code: 'EINVAL' }, 'a job that does not say which recording');
    assert.deepEqual(shot(two.dir), before);
  });

  // Windows moves no folder with an open file in it, so there the swap comes once the file is closed.
  for (const when of ['written', 'closed']) test(`The folder is swapped inside a step, after its first check, its new file just ${when}: ${how}`,
    { skip: BESIDE && when === 'written' && 'an open file keeps its folder in place there' }, t => {
    numbers(t, ALL_EQUAL);
    const { at, one, two, aside, swap } = pair(steady), second = two.dir + '-two';
    swap(aside, second);
    const before = shot(second), real = fs.writeFileSync;
    let swapped = false, temp = null, tempFd = null, wrote = null;
    const { openSync, closeSync } = fs;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = openSync(file, ...args);
      if (/callmd-save/.test(String(file))) [temp, tempFd] = [file, fd];
      return fd;
    });
    const change = plain => {
      swapped = true;
      swap(second, aside);
      if (plain) fs.renameSync(path.join(aside, path.basename(temp)), temp); // it even has the unfinished file
    };
    t.mock.method(fs, 'writeFileSync', (file, ...args) => {
      real(file, ...args);
      const plain = tempFd !== null && file === tempFd;
      if (swapped || !(plain || (typeof file === 'number' && steady))) return;
      if (when === 'written') change(plain);
      else wrote = { fd: file, plain };
    });
    t.mock.method(fs, 'closeSync', fd => {
      closeSync(fd);
      if (!swapped && wrote?.fd === fd) change(wrote.plain);
    });
    assert.equal(F.step('state', { ...one.job, name: 'summary.json', value: { from: 'the first call' } }), false);
    assert.equal(swapped, true);
    assert.deepEqual(shot(two.dir), before);
    assert.deepEqual(left(at.root), []);
  });

}

test('A live line goes into the file that was opened first, never into the log of a call that came after',
  { skip: process.platform === 'win32' && 'an open file keeps its folder in place there' }, t => {
  const { one, two, aside, swap } = pair(), second = two.dir + '-two';
  const add = () => one.log.append('{"t":"note","from":"the first call"}');
  const has = dir => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').includes('the first call');
  const once = (name, match, act) => {
    const real = fs[name];
    let done = false;
    const mock = t.mock.method(fs, name, (...args) => {
      if (!done && match(...args)) { done = true; act(); }
      return real.apply(fs, args);
    });
    return () => { mock.mock.restore(); assert.equal(done, true); };
  };
  const claim = file => path.basename(String(file)) === Gate.RECORDING;
  swap(aside, second);
  // Swapped between opening and checking.
  let end = once('readFileSync', claim, () => swap(second, aside));
  assert.throws(add);
  end();
  assert.equal(has(one.dir), false);
  // The other way round: the second call's file was opened, and the first one's folder is checked.
  end = once('readFileSync', file => path.basename(String(file)) === 'info.json', () => swap(aside, second));
  assert.throws(add, { code: 'EBUSY' });
  end();
  assert.deepEqual([has(one.dir), has(second)], [false, false]);
  // Swapped between checking and writing.
  end = once('writeFileSync', file => typeof file === 'number', () => swap(second, aside));
  add();
  end();
  assert.deepEqual([has(one.dir), has(aside)], [false, true]);
});

// ---------------------------------------------------------- incomplete records

for (const [has, lost] of [['session and start time', []], ['no session', ['capture_session_id']], ['no start time', ['started_at']], ['neither', ['capture_session_id', 'started_at']]]) {
  for (const steady of [true, false]) for (const equal of [true, false]) {
    test(`A record with ${has}, the number ${equal ? 'equal' : 'different'}, ${steady ? 'numbers count' : 'numbers mean nothing'}`, () => {
      const at = setup();
      tryNow(at.root, steady);
      const call = record(A);
      F.step('finish', finishing(call));
      const info = JSON.parse(call.text('info.json'));
      for (const key of lost) key === 'capture_session_id' ? info[key] = '' : delete info[key]; // empty counts as missing
      fs.writeFileSync(call.file('info.json'), JSON.stringify(info));
      const job = { ...jobOf(A), source: equal ? call.source : '1:2:3' };
      const save = outcome(() => F.step('state', { ...job, name: 'summary.json', value: {} }));
      const expected = lost.length === 0 ? true : lost.length === 2 ? 'EDAMAGED' : steady && equal ? true : 'EBUSY';
      assert.equal(save, expected);
      assert.equal(fs.existsSync(call.file('summary.json')), expected === true);
      assert.equal(F.step('rename', { ...job, title: 'Mine', titleRevision: 'r' }).info.title, 'Mine', 'the person can always rename it');
      if (lost.length) assert.equal(F.step('rename', { ...call.job, title: 'Late', titleRevision: 'l' }), false, 'a job that knows more than the record is for another call');
    });
  }
}

test('A call that says it is recording but not which recording it is stays as it is', () => {
  setup();
  const call = record(A);
  fs.unlinkSync(call.file(Gate.RECORDING));
  const { capture_session_id, started_at, ...rest } = JSON.parse(call.text('info.json'));
  fs.writeFileSync(call.file('info.json'), JSON.stringify(rest));
  const before = shot(call.dir);
  assert.throws(() => F.step('recover', { ...jobOf(A), ...page }), { code: 'EDAMAGED' });
  assert.deepEqual(shot(call.dir), before);
});

// ---------------------------------------------------------------- mounted again

test('A drive mounted again with other numbers during a call: live lines, Stop and a late step go on in the same try', t => {
  setup();
  const call = record(A), before = call.source;
  numbers(t, ALL_OTHERS);
  call.log.append(JSON.stringify(line(30, 'me', 'After that.')));
  assert.notEqual(Gate.look(A), before);
  assert.equal(F.step('finish', finishing(call)).info.status, 'processing');
  assert.ok(F.step('summary', { ...call.job, summary: SUMMARY }).hash, 'saved in this very step');
  assert.match(call.text('summary.md'), /We talked about the price/);
  assert.match(call.text('transcript.md'), /After that/);
  assert.equal(F.step('recover', { ...jobOf(A), ...page }).already, true);
  tryNow(process.env.CALL_MD_MEETINGS_DIR); // the next launch
  assert.ok(F.step('event', { ...call.job, event: line(40, 'me', 'late') }));
});

test('A crash, then a drive with other numbers: the call is finished once and nothing is left over', async t => {
  const at = setup();
  const died = other(`const { record, line } = require(${JSON.stringify(require.resolve('./call-fixture.cjs'))});
    const call = record('${A}');
    Gate.withIndex('${A}', c => Gate.replace(c, path.join(c.dir, 'summary.md'), 'half', () => process.kill(process.pid, 'SIGKILL')), { ...call.job, claim: call.claim });`);
  assert.ok(died.signal === 'SIGKILL' || (process.platform === 'win32' && died.status), died.stderr);
  const held = [...left(at.root), ...left(path.join(at.root, A)).filter(name => name.startsWith('.callmd-save-'))];
  assert.equal(held.length, 3, 'both locks and an unfinished save: ' + held);
  numbers(t, ALL_OTHERS);
  tryNow(at.root);
  const job = { ...jobOf(A), ...page };
  await F.prepare(job);
  const done = F.step('recover', job);
  assert.equal(done.info.status, 'processing');
  assert.equal(F.step('row', job), true);
  assert.deepEqual(left(at.root), []);
  const dir = path.join(at.root, A);
  assert.equal(fs.existsSync(path.join(dir, Gate.RECORDING)), false);
  const before = shot(dir);
  await F.prepare(job);
  assert.equal(F.step('recover', job).already, true);
  assert.deepEqual(shot(dir), before);
  assert.equal(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('"t":"ended"').length, 2);
});

test('A data folder that cannot be tried out changes no identity in the calls folder', t => {
  const { one, two, at } = pair();
  const before = Gate.look(A), real = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).startsWith(fs.realpathSync(at.data))) throw Object.assign(new Error('held'), { code: 'EPERM' });
    real(from, to);
  });
  L.useProfile(at.data);
  assert.equal(L.parse(L.token()).folder, '0', 'unknown');
  assert.equal(Gate.look(A), before);
  const files = shot(two.dir);
  assert.equal(F.step('state', { ...one.job, name: 'summary.json', value: {} }), false);
  assert.deepEqual(shot(two.dir), files);
});

// ----------------------------------------------------- what a crash leaves

test('What a crash left before a save was bound stays, never shows as a call and stops nothing, a second time too', { skip: BESIDE && 'nothing is bound there' }, () => {
  const at = setup();
  const call = record(A);
  F.step('finish', finishing(call));
  const crash = () => { // in a save before a request goes out
    const died = other(`const write = fs.writeFileSync, G = require('../lib/meeting-guard');
      fs.writeFileSync = (file, ...args) => { write(file, ...args); if (String(file).endsWith('control')) process.exit(42); };
      G.withMutation('${A}', c => G.replace(c, path.join(c.dir, 'summary.json'), '{}', undefined, true), ${JSON.stringify(call.job)});`);
    assert.equal(died.status, 42, died.stderr);
  };
  const leftovers = () => fs.readdirSync(at.root).filter(name => name.startsWith('.callmd-init-'));
  for (const n of [1, 2]) {
    crash();
    assert.equal(leftovers().length, n);
    assert.ok(F.step('state', { ...call.job, name: 'summary.json', value: { n } }));
    assert.equal(F.step('rename', { ...call.job, title: 'Mine ' + n, titleRevision: 'r' + n }).info.title, 'Mine ' + n);
    assert.equal(F.step('recover', { ...call.job, ...page }).already, true);
    assert.equal(leftovers().length, n);
    assert.deepEqual(fs.readdirSync(at.root).filter(P.isMeetingId), [A]);
  }
});

test("A page's reply is saved while the call's record is held, but never into another call, a deleted one or a new log", t => {
  const { root } = setup();
  tryNow(root, true);
  const call = record(A), second = record('2026-01-01-1012-beta');
  F.step('finish', finishing(call));
  F.step('finish', finishing(second));
  const info = call.read(), reply = { writer: 'page', info, reply: true };
  const side = call.file('.page-reply-x.json'), log = call.file('events.jsonl');
  const real = path.join(fs.realpathSync.native(call.dir), 'info.json'), read = fs.readFileSync;
  let held = true;
  t.mock.method(fs, 'readFileSync', (at, ...args) => {
    if (held && at === real) throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
    return read(at, ...args);
  });
  assert.throws(() => store.writeJson(side, { ack: 1 }, undefined, { writer: 'page', info }), { code: 'EBUSY' }, 'every other write waits for the record');
  store.writeJson(side, { ack: 1 }, undefined, reply);
  assert.deepEqual(store.readJson(side), { ack: 1 });
  fs.appendFileSync(log, '{"t":"cut');
  store.appendJsonLine(log, { t: 'page_created', n: 1 }, reply);
  assert.equal(store.readJsonLines(log).at(-1).n, 1, 'a line cut short stays on its own');
  fs.rmSync(side);

  fs.writeFileSync(call.file(Gate.MARKER), '');
  const refused = () => {
    assert.throws(() => store.writeJson(side, { ack: 2 }, undefined, reply));
    assert.throws(() => store.appendJsonLine(log, { t: 'page_created', n: 2 }, reply));
  };
  refused();
  fs.rmSync(call.file(Gate.MARKER));
  fs.renameSync(log, log + '.away');
  assert.throws(() => store.appendJsonLine(log, { n: 2 }, reply), { code: 'ENOENT' });
  assert.equal(fs.existsSync(log), false);
  fs.renameSync(log + '.away', log);

  // Another recording is in its place: refused with its record held, and with it readable.
  fs.renameSync(call.dir, path.join(root, 'elsewhere'));
  refused();
  assert.equal(fs.existsSync(call.dir), false);
  fs.renameSync(second.dir, call.dir);
  const before = fs.readFileSync(log, 'utf8');
  refused();
  held = false;
  refused();
  assert.equal(fs.readFileSync(log, 'utf8'), before);
  assert.equal(fs.existsSync(side), false);
});

test('A file made under a name that was just free is the one that was saved, whatever creation time the system gives it', t => {
  setup();
  const call = record(A), born = new Map(), { lstatSync, unlinkSync, renameSync } = fs;
  // As Windows does: the creation time stays with the name for 15 seconds.
  t.mock.method(fs, 'unlinkSync', file => { born.set(file, lstatSync(file, { bigint: true }).birthtimeNs - 5n); unlinkSync(file); });
  const given = new Set();
  t.mock.method(fs, 'renameSync', (from, to) => { renameSync(from, to); if (born.has(to)) given.add(to); });
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const s = lstatSync(file, options);
    if (options?.bigint && given.has(file)) s.birthtimeNs = born.get(file);
    return s;
  });
  for (const name of ['info.json', 'transcript.md']) {
    if (fs.existsSync(call.file(name))) fs.unlinkSync(call.file(name));
    else born.set(call.file(name), 1n);
  }
  assert.equal(F.step('finish', finishing(call)).info.status, 'processing');
  assert.equal(given.size, 2);
});

test('A file that another program changed or replaced right after the move is never taken for the saved one', t => {
  setup();
  const call = record(A), file = call.file('summary.json'), { renameSync } = fs;
  F.step('finish', finishing(call));
  const theirs = '{"from":"another program"}', save = () => F.step('state', { ...call.job, name: 'summary.json', value: { from: 'Call.md' } });
  for (const [what, change] of Object.entries({
    'its text': () => fs.writeFileSync(file, theirs),
    'the file, with other text': () => { fs.writeFileSync(file + '.theirs', theirs); renameSync(file + '.theirs', file); },
    'the file, with the same text': () => { fs.copyFileSync(file, file + '.theirs'); fs.chmodSync(file + '.theirs', 0o600); renameSync(file + '.theirs', file); },
  })) {
    let moves = 0;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      renameSync(from, to);
      if (to === file) { moves++; change(); }
    });
    assert.throws(save, { code: 'EBUSY' }, what);
    assert.ok(moves >= 1, what);
    const text = fs.readFileSync(file, 'utf8');
    mock.mock.restore();
    if (what !== 'the file, with the same text') assert.equal(text, theirs, what);
    assert.ok(save(), 'and it is saved once nobody does that');
  }
  assert.deepEqual(fs.readdirSync(call.dir).filter(name => name.startsWith('.callmd')), []);
});
