'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Checks = require('../lib/delete-checks');
const Steps = require('../lib/delete-steps');
const F = require('../lib/call-files');
const Gate = require('../lib/meeting-guard');
const { DeleteDisk } = require('../lib/delete-disk');
const { FOLDER, DeleteJournal } = require('../lib/delete-journal');
const { record, other } = require('./call-fixture.cjs');
const { OWNER, READY, setup, finished, change, rested, picture } = require('./delete-fixture.cjs');

const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta';
const HOUR = 60 * 60_000;

async function ready({ info } = {}) {
  const at = setup();
  await Checks.prepare(at.data);
  const call = finished(A, { info });
  F.step('row', call.job);
  const beta = finished(B, { info: { export: { ...READY, video_id: 'm-other' } } });
  F.step('row', beta.job);
  rested(call.dir, 5 * HOUR);
  const job = { id: A, account: OWNER };
  const looked = Checks.check(job, at.tools);
  assert.equal(looked.refused, undefined, looked.why);
  return { ...at, call, beta, job, looked, tomb: Gate.tombstonePath(A), index: () => fs.readFileSync(path.join(at.root, 'index.md'), 'utf8'),
    aside: () => Steps.setAside(job, looked, looked.assets, at.tools), left: () => { try { return fs.readdirSync(path.join(at.data, FOLDER)); } catch { return []; } } };
}
/** The call's files, as names and bytes. */
const bytes = dir => Object.fromEntries(fs.readdirSync(dir).filter(name => name !== Gate.MARKER).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
/**
 * What a Delete puts beside the calls. A lock that a crash cut short is an empty folder of the locks' own, and so is a
 * save of the list that was cut short before it had any words, or after they were gone (meeting-guard.js replace, retire).
 */
const ours = (name, i, all, root = process.env.CALL_MD_MEETINGS_DIR) => name.startsWith('.callmd-') && !/^\.callmd-(lock-|index\.lock)/.test(name) &&
  !(/^\.callmd-(init|retired)-/.test(name) && fs.readdirSync(path.join(root, name)).every(inside => ['payload', 'control'].includes(inside)) &&
    (fs.statSync(path.join(root, name, 'payload'), { throwIfNoEntry: false })?.size ?? 0) === 0);
/** Nothing of a Delete is left, and the call is what it was. */
function untouched(at, was) {
  assert.deepEqual(bytes(at.call.dir), was);
  assert.equal(fs.existsSync(path.join(at.call.dir, Gate.MARKER)), false);
  assert.deepEqual(fs.readdirSync(at.root).filter(ours), []);
  assert.deepEqual(at.left(), []);
  assert.match(at.index(), /\(2026-01-01-1010-alpha\)/);
}
/** The journal as it is when VideoDB has answered that everything is gone. */
function online(at, entry) {
  const targets = [...(entry.page ? ['page'] : []), ...entry.assets];
  return at.journal.save(at.journal.save(entry, { phase: 'online', asked: targets }), { phase: 'files', gone: targets });
}
function deleted(at) {
  assert.deepEqual([fs.existsSync(at.call.dir), fs.existsSync(at.tomb)], [false, false]);
  assert.deepEqual(at.left(), []);
  assert.doesNotMatch(at.index(), /alpha/);
  assert.match(at.index(), /\(2026-01-01-1012-beta\)/);
  assert.deepEqual(fs.readdirSync(at.root).filter(ours), []);
}

test('a call is set aside, and put back as it was', async () => {
  const at = await ready(), was = bytes(at.call.dir);
  const entry = at.aside();
  assert.equal(fs.existsSync(at.call.dir), false);
  assert.deepEqual(bytes(at.tomb), was);
  assert.throws(() => F.step('row', at.call.job), 'no writer gets at it');
  assert.throws(() => record(A), 'its name is taken');
  assert.equal(at.journal.read(Gate.digest(A)).generation, entry.generation);
  assert.equal(Steps.undo(A, at.tools), true);
  untouched(at, was);
  assert.equal(F.step('row', at.call.job), true);
  assert.equal(Steps.undo(A, at.tools), true, 'nothing to undo');
});

test('the files go, then the row, and other calls stay', async () => {
  const at = await ready(), beta = bytes(at.beta.dir);
  const entry = online(at, at.aside()), dropped = [];
  assert.equal(Steps.removeFiles(A, at.tools, e => dropped.push(e.id)), true);
  assert.deepEqual(dropped, [entry.id]);
  deleted(at);
  assert.deepEqual(bytes(at.beta.dir), beta);
  assert.equal(Steps.removeFiles(A, at.tools), true, 'nothing to do');
});

test('after the first request a call is never put back, and before it no file is removed', async () => {
  const at = await ready();
  const entry = at.aside();
  assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'EINVAL' });
  at.journal.save(entry, { phase: 'online', asked: ['m-video'] });
  assert.throws(() => Steps.undo(A, at.tools), { code: 'EINVAL' });
  assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'EINVAL' });
  assert.equal(fs.existsSync(path.join(at.tomb, 'info.json')), true);
});

test('any change after the click refuses, and nothing is set aside', async () => {
  for (const edit of [at => fs.writeFileSync(at.call.file('summary.md'), 'mine'), at => fs.writeFileSync(at.call.file('new.txt'), ''), at => fs.unlinkSync(at.call.file('metrics.md')),
    at => change(at.call, { export: { status: 'ready', video_id: 'm-other' } })]) {
    const at = await ready();
    edit(at);
    rested(at.call.dir, 5 * HOUR);
    const was = bytes(at.call.dir);
    assert.throws(at.aside, { code: 'EREFUSED' });
    untouched(at, was);
  }
});

test('a folder that was swapped after the click keeps every byte', async () => {
  const at = await ready();
  fs.renameSync(at.call.dir, path.join(at.data, 'old'));
  fs.cpSync(path.join(at.data, 'old'), at.call.dir, { recursive: true, preserveTimestamps: true });
  const was = bytes(at.call.dir);
  assert.throws(at.aside, { code: 'EREFUSED' });
  untouched(at, was);
});

test('leftovers of a crash go before the list counts', async () => {
  const at = setup();
  await Checks.prepare(at.data);
  const call = finished(A);
  const dead = other('console.log(process.pid)').stdout.trim() + '-01234567-89ab-cdef-0123-456789abcdef';
  fs.mkdirSync(call.file('.page-post.lock') + '/' + dead, { recursive: true });
  rested(call.file('.page-post.lock'), 5 * HOUR);
  fs.writeFileSync(call.file('.callmd-01234567-89ab-cdef-0123-456789abcdef.tmp'), 'words');
  fs.writeFileSync(call.file('.callmd-save-' + Gate.digest(A) + '-01234567-89ab-cdef-0123-456789abcdef'), 'words');
  rested(call.dir, 5 * HOUR);
  const job = { id: A, account: OWNER }, looked = Checks.check(job, at.tools);
  assert.equal(looked.left.length, 4, looked.why);
  Steps.setAside(job, looked, looked.assets, at.tools);
  assert.deepEqual(fs.readdirSync(Gate.tombstonePath(A)).filter(name => name.startsWith('.')), [Gate.MARKER]);
});

test('a file that was added, changed or swapped while the call was aside stays, and the Delete stops', async () => {
  for (const edit of [dir => fs.writeFileSync(path.join(dir, 'new.txt'), 'mine'), dir => fs.appendFileSync(path.join(dir, 'summary.md'), 'mine'),
    dir => { fs.writeFileSync(path.join(dir, 'x'), 'mine'); fs.renameSync(path.join(dir, 'x'), path.join(dir, 'metrics.md')); }]) {
    const at = await ready();
    online(at, at.aside());
    edit(at.tomb);
    const was = bytes(at.tomb);
    assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'EREFUSED' });
    assert.deepEqual(bytes(at.tomb), was);
    assert.equal(at.journal.has(A), true);
  }
});

test('one that changes between two removals stays too', async t => {
  const at = await ready();
  online(at, at.aside());
  const real = fs.unlinkSync;
  let removed = 0;
  t.mock.method(fs, 'unlinkSync', file => {
    real(file);
    if (path.dirname(file) === at.tomb && ++removed === 1) fs.appendFileSync(path.join(at.tomb, 'info.json'), ' ');
  });
  assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'EREFUSED' });
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(path.join(at.tomb, 'info.json')), true);
});

test('only a new click makes a new list, and then everything goes', async t => {
  const at = await ready();
  online(at, at.aside());
  fs.appendFileSync(path.join(at.tomb, 'summary.md'), 'mine');
  fs.writeFileSync(path.join(at.tomb, 'coach.json'), '{}');
  fs.writeFileSync(path.join(at.tomb, '.DS_Store'), 'x');
  const gone = { code: 'EREFUSED' };
  assert.throws(() => Steps.removeFiles(A, at.tools), gone);
  assert.throws(() => Steps.relist(A, at.tools), gone, 'changed a moment ago');
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  fs.writeFileSync(path.join(at.tomb, 'mine.txt'), 'mine');
  assert.throws(() => Steps.relist(A, at.tools), e => e.reason === 'files');
  fs.unlinkSync(path.join(at.tomb, 'mine.txt'));
  fs.mkdirSync(path.join(at.tomb, 'pictures'));
  assert.throws(() => Steps.relist(A, at.tools), gone);
  fs.rmdirSync(path.join(at.tomb, 'pictures'));
  const marker = fs.readFileSync(path.join(at.tomb, Gate.MARKER));
  fs.writeFileSync(path.join(at.tomb, Gate.MARKER), 'x');
  assert.throws(() => Steps.relist(A, at.tools), { code: 'ESTALE' });
  fs.writeFileSync(path.join(at.tomb, Gate.MARKER), marker);
  assert.equal(Steps.relist(A, at.tools), true);
  assert.equal(Steps.removeFiles(A, at.tools), true);
  deleted(at);
  assert.equal(Steps.relist(A, at.tools), true, 'nothing to do');
});

test('a file that came after the record was removed goes with a new list too', async t => {
  const at = await ready();
  online(at, at.aside());
  for (const name of fs.readdirSync(at.tomb)) if (name !== Gate.MARKER) fs.unlinkSync(path.join(at.tomb, name));
  fs.writeFileSync(path.join(at.tomb, 'summary.md'), 'late');
  assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'EREFUSED' });
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  Steps.relist(A, at.tools);
  Steps.removeFiles(A, at.tools);
  deleted(at);
});

test('there is no new list before everything online is gone', async () => {
  const at = await ready();
  const entry = at.aside();
  assert.throws(() => Steps.relist(A, at.tools), { code: 'EINVAL' });
  at.journal.save(entry, { phase: 'online', asked: ['m-video'] });
  assert.throws(() => Steps.relist(A, at.tools), { code: 'EINVAL' });
});

test('another folder in the place of the one that is aside is never touched', async () => {
  const at = await ready();
  online(at, at.aside());
  fs.renameSync(at.tomb, path.join(at.data, 'kept'));
  fs.cpSync(path.join(at.data, 'kept'), at.tomb, { recursive: true });
  const was = bytes(at.tomb);
  assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'ESTALE' });
  assert.deepEqual(bytes(at.tomb), was);
});

test('a drive that has another number after a restart is still the same one', async t => {
  const at = await ready(), was = bytes(at.call.dir);
  const dev = by => {
    const real = fs.lstatSync;
    return t.mock.method(fs, 'lstatSync', (...args) => { const s = real(...args); if (typeof s?.dev === 'bigint') s.dev += by; return s; });
  };
  at.aside();
  let mock = dev(5n);
  const disk = new DeleteDisk({ ...at.disk.native, moveExclusive: (from, to, id) => at.disk.native.moveExclusive(from, to, { ...id, dev: id.dev - 5n }) });
  const tools = { ...at.tools, disk, journal: new DeleteJournal(at.data, disk) };
  const drives = require('../lib/drive');
  const answer = drives.handOver();
  drives.take({ ...answer, id: String(BigInt(answer.id.split(':')[0]) + 5n) + answer.id.slice(answer.id.indexOf(':')) });
  assert.equal(Steps.undo(A, tools), true);
  mock.mock.restore();
  drives.take(answer);
  untouched(at, was);
});

test('a call that can be neither set aside nor put back now says so, and the next launch puts it back', async () => {
  const at = await ready(), was = bytes(at.call.dir);
  let held = false;
  const disk = new DeleteDisk({ ...at.disk.native, moveExclusive: (from, ...more) => {
    held ||= from === at.call.dir; // from here on another program holds everything
    if (held) throw Object.assign(new Error('held'), { code: 'EPERM' });
    return at.disk.native.moveExclusive(from, ...more);
  } });
  const tools = { ...at.tools, disk, journal: new DeleteJournal(at.data, disk) };
  assert.throws(() => Steps.setAside(at.job, at.looked, at.looked.assets, tools), { pending: true });
  assert.equal(held, true);
  assert.equal(at.journal.has(A), true, 'nobody else may use it until then');
  assert.equal(Steps.undo(A, at.tools), true);
  untouched(at, was);
});

test('undoing never gives up a call that it can\'t find aside', async () => {
  const at = await ready();
  at.aside();
  fs.renameSync(at.tomb, path.join(at.data, 'away'));
  fs.mkdirSync(at.tomb);
  assert.throws(() => Steps.undo(A, at.tools), { code: 'ESTALE' });
  assert.equal(at.journal.has(A), true);
  fs.rmdirSync(at.tomb);
  fs.renameSync(path.join(at.data, 'away'), at.tomb);
  fs.mkdirSync(at.call.dir); // the name is taken: both stay
  assert.throws(() => Steps.undo(A, at.tools));
  assert.equal(fs.existsSync(path.join(at.tomb, 'info.json')), true);
  assert.equal(at.journal.has(A), true);
  fs.rmdirSync(at.call.dir);
  assert.equal(Steps.undo(A, at.tools), true);
  assert.equal(fs.existsSync(at.call.file('info.json')), true);
});

test('an earlier state that a power cut brings back after the end touches no folder, and ends by itself', async () => {
  const at = await ready();
  const entry = at.aside(), dir = path.join(at.data, FOLDER), first = at.left()[0];
  const states = { undo: fs.readFileSync(path.join(dir, first)) };
  online(at, entry);
  const last = at.left()[0];
  states.removeFiles = fs.readFileSync(path.join(dir, last));
  Steps.removeFiles(A, at.tools);
  deleted(at);
  for (const [step, name] of [['undo', first], ['removeFiles', last]]) {
    fs.writeFileSync(path.join(dir, name), states[step], { mode: 0o600 });
    const others = picture(at.beta.dir);
    assert.equal(Steps[step](A, at.tools), true, step);
    deleted(at);
    // Another call that got this name, for example from an earlier version of the app.
    const later = finished(A);
    const was = picture(later.dir);
    fs.writeFileSync(path.join(dir, name), states[step], { mode: 0o600 });
    assert.equal(Steps[step](A, at.tools), true, step + ', with another call of this name');
    assert.deepEqual([picture(later.dir), picture(at.beta.dir), at.left()], [was, others, []]);
    fs.rmSync(later.dir, { recursive: true });
  }
});

test('a folder that is gone already takes its row along, unless a new call has the name', async () => {
  for (const later of [false, true]) {
    const at = await ready();
    online(at, at.aside());
    fs.rmSync(at.tomb, { recursive: true });
    assert.match(at.index(), /alpha/);
    if (later) finished(A);
    assert.equal(Steps.removeFiles(A, at.tools), true);
    assert.deepEqual([/alpha/.test(at.index()), fs.existsSync(at.call.dir), at.left()], [later, later, []]);
    assert.match(at.index(), /beta/);
  }
});

test('a journal alone, or a folder aside alone, removes nothing', async () => {
  const at = await ready();
  const entry = online(at, at.aside());
  const file = path.join(at.data, FOLDER, at.left()[0]), whole = fs.readFileSync(file);
  fs.unlinkSync(file);
  Steps.removeFiles(A, at.tools);
  Steps.undo(A, at.tools);
  assert.equal(fs.existsSync(path.join(at.tomb, 'info.json')), true);
  // The journal of an earlier Delete of this folder.
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(whole), generation: '01234567-89ab-cdef-0123-456789abcdef' }), { mode: 0o600 });
  assert.throws(() => Steps.removeFiles(A, at.tools), { code: 'ESTALE' });
  assert.equal(fs.existsSync(path.join(at.tomb, 'info.json')), true);
  assert.equal(entry.phase, 'files');
});

test('only the call\'s own row goes', () => {
  const text = '# Mine\r\n| Date | Meeting | Duration | Path |\r\n|---|---|---|---|\r\n| d | [see (' + A + ')](' + B + ') | 1 | `' + B + '` |\r\n| d | [a](' + A + ') | 1 | `' + A + '` |\r\nabout [a](' + A + ')\n';
  assert.equal(Steps.withoutRow(text, A), text.replace('| d | [a](' + A + ') | 1 | `' + A + '` |\r\n', ''));
  assert.equal(Steps.withoutRow('', A), '');
});

// Every place where the process can end, one after the other: before and after each write, flush, move and removal.
// Every second point in each half, so they can run beside each other.
for (const kind of ['aside', 'files']) for (const first of [1, 2]) test(`a crash at any point ends in "untouched" or "deleted": ${kind} ${first}`, { timeout: 600_000 }, async () => {
  const run = (at, n, work) => spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), at = ${n};
    const { disk } = require(${JSON.stringify(path.join(__dirname, 'delete-fixture.cjs'))});
    const { DeleteJournal } = require('./delete-journal'), Steps = require('./delete-steps'), Checks = require('./delete-checks'), F = require('./call-files');
    require(${JSON.stringify(path.join(__dirname, 'call-fixture.cjs'))}).tryNow(process.env.CALL_MD_MEETINGS_DIR);
    F.useData(${JSON.stringify(at.data)});
    require('./meeting-lock').useProfile(${JSON.stringify(at.data)});
    const d = disk(), tools = { dataDir: ${JSON.stringify(at.data)}, disk: d, journal: new DeleteJournal(${JSON.stringify(at.data)}, d) };
    let n = 0;
    const cut = run => (...args) => {
      if (++n === at) process.exit(42);
      const value = run(...args);
      if (++n === at) process.exit(42);
      return value;
    };
    Checks.prepare(tools.dataDir).then(() => {
      d.native = Object.fromEntries(Object.entries(d.native).map(([name, run]) => [name, name === 'verifyVolume' ? run : cut(run)]));
      for (const name of ['writeFileSync', 'fsyncSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'mkdirSync', 'renameSync']) fs[name] = cut(fs[name]);
      ${work}
    }).catch(error => { console.error(error); process.exit(1); });`],
  { cwd: path.join(__dirname, '../lib'), env: { ...process.env, CALL_MD_DEV: '1' }, encoding: 'utf8', timeout: 30000 });
  let n = first, status;
  do {
    const at = await ready(), was = bytes(at.call.dir);
    if (kind === 'files') online(at, at.aside());
    const done = run(at, n, kind === 'aside' ? `Steps.setAside(${JSON.stringify(at.job)}, ${JSON.stringify(at.looked)}, ${JSON.stringify(at.looked.assets)}, tools);` : `Steps.removeFiles('${A}', tools);`);
    status = done.status;
    assert.ok(status === 42 || status === 0, `${kind} ${n}: ${done.stderr}`);
    // The next launch.
    await Gate.investigate(A);
    if (kind === 'aside') {
      Steps.undo(A, at.tools);
      at.journal.sweep(Gate.digest(A));
      Gate.withDelete(A, () => Gate.sweepStages(A), { index: true });
      untouched(at, was);
    } else {
      Steps.removeFiles(A, at.tools);
      at.journal.sweep(Gate.digest(A));
      Gate.withDelete(A, () => Gate.sweepStages(A), { index: true });
      deleted(at);
    }
    n += 2;
  } while (status === 42);
  assert.ok(n > 15, `${kind}: ${n}`);
});
