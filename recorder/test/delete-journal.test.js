'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { digest } = require('../lib/meeting-guard');
const { DeleteJournal, FOLDER } = require('../lib/delete-journal');
const { setup, disk, OWNER } = require('./delete-fixture.cjs');

const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta';
const facts = (id = A, more = {}) => ({ id, root: '1:2:3', folder: '1:4:5', session: 'cap-1', started: '2026-01-01T10:10:00.000Z', collection: 'c-1', owner: OWNER,
  page: 'page-1', assets: ['m-1', 'z-1'], files: [['events.jsonl', 's1'], ['info.json', 's2']], row: { title: 'Alpha', startedAt: null, durationSec: 60, app: null }, ...more });
const dirOf = at => path.join(at.data, FOLDER);
const states = at => fs.readdirSync(dirOf(at)).sort();
const damaged = { code: 'EDAMAGED' };

test('a Delete goes through its states, one file each, and leaves nothing', () => {
  const at = setup(), { journal } = at;
  assert.equal(journal.has(A), false);
  assert.equal(journal.read(digest(A)), null);
  let entry = journal.begin(facts());
  assert.equal(journal.has(A), true);
  assert.deepEqual(journal.keys(), [digest(A)]);
  assert.deepEqual(journal.read(digest(A)), entry);
  for (const change of [{ phase: 'online', asked: ['page'] }, { gone: ['page'] }, { asked: ['page', 'm-1'] }, { gone: ['page', 'm-1'] },
    { asked: ['page', 'm-1', 'z-1'] }, { gone: ['page', 'm-1', 'z-1'], phase: 'files' }]) {
    entry = journal.save(entry, change);
    assert.deepEqual(states(at), [`${digest(A)}.${entry.number}.json`]);
    assert.deepEqual(journal.read(digest(A)), entry);
  }
  journal.end(entry);
  assert.deepEqual(states(at), []);
  assert.equal(journal.has(A), false);
});

test('the end makes the removal of earlier states last before the last one goes', { skip: process.platform === 'win32' }, t => {
  const at = setup(), key = digest(A);
  const first = at.journal.begin(facts());
  const old = fs.readFileSync(path.join(dirOf(at), `${key}.1.json`));
  const second = at.journal.save(first, { phase: 'online', asked: ['page'] });
  fs.writeFileSync(path.join(dirOf(at), `${key}.1.json`), old, { mode: 0o600 }); // it was held before
  const seen = [];
  for (const name of ['unlinkSync', 'fsyncSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => { seen.push(name === 'unlinkSync' ? path.basename(args[0]) : 'flush'); return real(...args); });
  }
  at.journal.end(second);
  assert.deepEqual(seen, [`${key}.1.json`, 'flush', `${key}.2.json`, 'flush']);
});

test('only this person can read the journal', { skip: process.platform === 'win32' }, () => {
  const at = setup();
  at.journal.begin(facts());
  assert.equal(fs.statSync(dirOf(at)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dirOf(at), states(at)[0])).mode & 0o777, 0o600);
  fs.chmodSync(path.join(dirOf(at), states(at)[0]), 0o644);
  assert.throws(() => at.journal.read(digest(A)), damaged);
});

test('no state goes back, forgets a request or changes what the Delete is about', () => {
  const { journal } = setup();
  const first = journal.begin(facts());
  const bad = { code: 'EINVAL' };
  assert.throws(() => journal.save(first, { assets: ['m-2'] }), bad);
  assert.throws(() => journal.save(first, { asked: ['page'] }), bad, 'a request before the state that says there is no way back');
  assert.throws(() => journal.save(first, { phase: 'files' }), bad, 'files before the recording is gone');
  assert.throws(() => journal.save(first, { phase: 'online', asked: ['m-other'] }), bad);
  const online = journal.save(first, { phase: 'online', asked: ['page'] });
  assert.throws(() => journal.save(online, { phase: 'undoing', asked: [] }), bad);
  assert.throws(() => journal.save(online, { phase: 'prepared' }), bad);
  assert.throws(() => journal.save(online, { asked: [] }), bad);
  assert.throws(() => journal.save(online, { gone: ['m-1'] }), bad, 'gone without having been asked');
  assert.throws(() => journal.save(online, { files: [['info.json', 's3']] }), bad, 'a new list of files before everything online is gone');
  assert.throws(() => journal.save(first, { phase: 'undoing' }), { code: 'ESTALE' }, 'an older state is no base');
  assert.deepEqual(journal.read(digest(A)), online);
});

test('a second Delete of the same call can\'t begin, also beside a damaged journal', () => {
  const at = setup();
  at.journal.begin(facts());
  assert.throws(() => at.journal.begin(facts()), { code: 'EEXIST' });
  fs.writeFileSync(path.join(dirOf(at), states(at)[0]), '');
  assert.throws(() => at.journal.begin(facts()), { code: 'EEXIST' });
  assert.ok(at.journal.begin(facts(B)));
});

test('a journal that is cut short, of another call, or of an older state is never acted on', () => {
  const at = setup(), { journal } = at, key = digest(A), dir = dirOf(at);
  const first = journal.begin(facts());
  const old = fs.readFileSync(path.join(dir, `${key}.1.json`));
  const second = journal.save(first, { phase: 'online', asked: ['page'] });
  const file = path.join(dir, `${key}.2.json`), whole = fs.readFileSync(file);
  // The older state is there again, as when its removal was lost: the newer one counts.
  fs.writeFileSync(path.join(dir, `${key}.1.json`), old, { mode: 0o600 });
  assert.deepEqual(journal.read(key), second);
  for (const bytes of ['', whole.subarray(0, whole.length - 1), whole.subarray(0, 40), old, 'null', '[]',
    JSON.stringify({ ...second, id: B }), JSON.stringify({ ...second, number: 3 }), JSON.stringify({ ...second, v: 2 }), JSON.stringify({ ...second, more: 1 }),
    JSON.stringify({ ...second, files: [['../x', 's'], ['info.json', 's']] }), JSON.stringify({ ...second, assets: ['a/b'] }), JSON.stringify({ ...second, owner: null })]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => journal.read(key), damaged, String(bytes).slice(0, 60));
    assert.throws(() => journal.save(second, { gone: ['page'] }), damaged);
    assert.throws(() => journal.end(second), damaged);
    assert.equal(journal.has(A), true, 'its name stays taken');
  }
  fs.writeFileSync(file, whole);
  // The journal of one call under the name of another.
  fs.writeFileSync(path.join(dir, `${digest(B)}.1.json`), old, { mode: 0o600 });
  assert.throws(() => journal.read(digest(B)), damaged);
});

test('a file with a second name, or a link, is no journal', { skip: process.platform === 'win32' }, () => {
  const at = setup(), dir = dirOf(at), key = digest(A);
  at.journal.begin(facts());
  const file = path.join(dir, `${key}.1.json`);
  fs.linkSync(file, path.join(at.data, 'second'));
  assert.throws(() => at.journal.read(key), damaged);
  fs.renameSync(file, path.join(at.data, 'moved'));
  fs.unlinkSync(path.join(at.data, 'second'));
  fs.symlinkSync(path.join(at.data, 'moved'), file);
  assert.throws(() => at.journal.read(key), damaged);
});

test('a journal that can\'t be listed or read now is not a missing one', t => {
  const at = setup();
  at.journal.begin(facts());
  const busy = Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
  for (const method of ['readdirSync', 'readFileSync']) {
    const mock = t.mock.method(fs, method, () => { throw busy; });
    assert.throws(() => at.journal.read(digest(A)), { code: 'EBUSY' });
    mock.mock.restore();
  }
});

test('a move that reports an error is judged by what is on the disk', () => {
  const at = setup(), real = disk();
  const says = (before, after) => new DeleteJournal(at.data, Object.assign(disk(), { native: { ...real.native, moveExclusive(...args) {
    if (before) throw before;
    real.native.moveExclusive(...args);
    if (after) throw after;
  } } }));
  const held = Object.assign(new Error('x'), { code: 'EBUSY' });
  assert.throws(() => says(held).begin(facts()), held);
  assert.equal(at.journal.has(A), false);
  assert.deepEqual(states(at), [], 'the stage is gone too');
  const entry = says(null, held).begin(facts());
  assert.deepEqual(at.journal.read(digest(A)), entry);
});

// Every place where the process can end, one after the other: before and after each write, flush, move and removal.
test('a crash at any point leaves the state before or the one after, never something between', () => {
  const run = (data, at, work) => spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const { DeleteJournal } = require(${JSON.stringify(path.join(__dirname, '../lib/delete-journal'))});
    const fixture = require(${JSON.stringify(path.join(__dirname, 'delete-fixture.cjs'))});
    const disk = fixture.disk(), data = ${JSON.stringify(data)}, facts = ${JSON.stringify(facts())};
    const journal = new DeleteJournal(data, disk), { digest } = require(${JSON.stringify(path.join(__dirname, '../lib/meeting-guard'))});
    const entry = journal.read(digest(facts.id));
    let n = 0;
    const cut = run => (...args) => {
      if (++n === ${at}) process.exit(42);
      const value = run(...args);
      if (++n === ${at}) process.exit(42);
      return value;
    };
    disk.native = Object.fromEntries(Object.entries(disk.native).map(([name, run]) => [name, cut(run)]));
    for (const name of ['writeFileSync', 'fsyncSync', 'unlinkSync', 'mkdirSync']) fs[name] = cut(fs[name]);
    ${work}`], { env: { ...process.env, CALL_MD_DEV: '1' }, encoding: 'utf8', timeout: 20000 });
  const steps = [
    { work: 'journal.begin(facts);', before: () => null, after: 1 },
    { work: "journal.save(entry, { phase: 'online', asked: ['page'] });", before: journal => journal.begin(facts()), after: 2 },
    { work: 'journal.end(entry);', before: journal => journal.begin(facts()), after: 0 },
  ];
  for (const { work, before, after } of steps) {
    const seen = new Set();
    let at = 1, status;
    do {
      const { data, journal } = setup();
      const old = before(journal);
      const done = run(data, at, work);
      status = done.status;
      assert.ok(status === 42 || status === 0, done.stderr);
      const now = journal.read(digest(A)); // never damaged
      const number = now?.number ?? 0;
      assert.ok([old?.number ?? 0, after].includes(number), `${work} cut at ${at}: ${number}`);
      seen.add(number);
      if (now) journal.end(now); // the next launch can always finish it
      else journal.sweep(digest(A));
      assert.deepEqual(fs.existsSync(path.join(data, FOLDER)) ? fs.readdirSync(path.join(data, FOLDER)) : [], []);
      at++;
    } while (status === 42);
    assert.ok(at > 4 && seen.size === 2, work);
  }
});
