'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const G = require('../lib/meeting-guard');
const lock = require('../lib/meeting-lock');
const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta';
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  process.env.CALL_MD_MEETINGS_DIR = root;
  const a = G.claimNew(A, c => c);
  const b = G.claimNew(B, c => c);
  return { root, a, b, index: path.join(root, 'index.md') };
}
function child(script) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'other-'));
  const prefix = "const G=require('./meeting-guard'), fs=require('fs'), path=require('path');";
  return spawnSync(process.execPath, ['-e', prefix + script], { cwd: path.dirname(require.resolve('../lib/meeting-guard')),
    env: { ...process.env, CALL_MD_DEV: '1', HOME: home, CALL_MD_DATA: home }, encoding: 'utf8', timeout: 10000 });
}

test('late page reservation cannot change prepared S even on crash', () => {
  const { a } = setup();
  fs.writeFileSync(a.marker, '');
  const result = child(`try { G.withMutation('${A}', c=>fs.mkdirSync(path.join(c.dir,'.page-post.lock'))) }
    catch (e) { if (e.code==='EBUSY') process.exit(42); throw e; }`);
  assert.equal(result.status, 42, result.stderr);
  assert.deepEqual(fs.readdirSync(a.dir), [G.MARKER]);
  G.withDelete(A, c => fs.renameSync(c.dir, c.tombstone));
  assert.throws(() => G.withMutation(A, assert.fail), { code: 'EBUSY' });
  assert.throws(() => G.claimNew(A, assert.fail), { code: 'EEXIST' });
  fs.mkdirSync(a.dir);
  assert.throws(() => G.withMutation(A, assert.fail), { code: 'EBUSY' });
  fs.rmSync(a.tombstone, { recursive: true });
  assert.throws(() => G.withMutation(A, assert.fail, a.source), { code: 'ESTALE' });
});

test('Delete A and Stop B preserve B and never resurrect A', () => {
  const { index } = setup();
  const old = '\ufeffnotes\r\nA\r\nlegacy\r\n';
  fs.writeFileSync(index, old);
  const stop = () => G.withIndex(B, c => G.updateIndexLocked(c, text => text + 'B\r\n'));
  G.withIndex(A, c => {
    G.updateIndexLocked(c, text => {
      const result = child(`try { G.withIndex('${B}', c=>G.updateIndexLocked(c,t=>t+'B')) }
        catch (e) { if (e.code==='EBUSY') process.exit(42); throw e; }`);
      assert.equal(result.status, 42, result.stderr);
      return text.replace('A\r\n', '');
    });
    c.releaseIndex();
    assert.throws(() => G.updateIndexLocked(c, String), { code: 'EBUSY' });
  });
  stop();
  assert.equal(fs.readFileSync(index, 'utf8'), '\ufeffnotes\r\nlegacy\r\nB\r\n');
});

test('a failed unlock retries the exact token and never replays a commit', async t => {
  const { root } = setup();
  let failed = false, calls = 0;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (!failed && path.basename(path.dirname(file)).startsWith('.callmd-lock-')) {
      failed = true;
      throw Object.assign(new Error(), { code: 'EPERM' });
    }
    return unlink(file);
  });
  G.withMutation(A, () => calls++);
  assert.equal(failed, true);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls, 1);
  assert.deepEqual(fs.readdirSync(root).filter(n => n !== '.callmd-writes').sort(), [A, B]);
  const holder = lock.token();
  assert.equal(lock.abandoned(holder), false);
  assert.equal(lock.abandoned(holder, () => '123'), true);
  assert.equal(lock.abandoned(holder, () => { throw Error(); }), false);
});

test('Windows moves never rename a file or directory with an open handle', t => {
  const { a } = setup();
  const index = path.join(a.root, 'index.md');
  const open = new Map(), moves = [];
  const { openSync, closeSync, renameSync } = fs;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    open.set(fd, path.resolve(file));
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    open.delete(fd);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    const busy = [...open.values()].some(file => [from, to].some(name =>
      file === path.resolve(name) || file.startsWith(path.resolve(name) + path.sep)));
    moves.push({ to, busy });
    if (busy) throw Object.assign(new Error('Open handle during rename'), { code: 'EPERM' });
    renameSync(from, to);
  });
  const file = path.join(a.dir, 'info.json');
  G.withMutation(A, c => G.replace(c, file, '{}', () => G.check(c)));
  G.withIndex(A, c => G.updateIndexLocked(c, () => 'row'));
  G.withDelete(A, c => {
    G.replace(c, c.marker, 'generation', () => G.check(c), c.source, true);
    fs.renameSync(c.dir, c.tombstone);
    fs.renameSync(c.tombstone, c.dir);
  });
  assert.equal(moves.some(m => m.busy), false); // Retirement errors can be deferred.
  for (const target of [file, index, a.marker]) assert.ok(moves.some(m => m.to === target));
  for (const prefix of ['.callmd-stage-', '.callmd-retired-']) {
    assert.equal(moves.filter(m => path.basename(m.to).startsWith(prefix)).length, 3);
  }
  assert.equal(open.size, 0);
});

test('a different handle after stage publication receives no private bytes', t => {
  const { a, root } = setup();
  const unrelated = path.join(root, 'unrelated');
  fs.writeFileSync(unrelated, '');
  const { openSync } = fs;
  let redirected = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (path.basename(file) === 'payload' && path.basename(path.dirname(file)).startsWith('.callmd-stage-')) {
      redirected = true;
      return openSync(unrelated, ...args);
    }
    return openSync(file, ...args);
  });
  const file = path.join(a.dir, 'info.json');
  assert.throws(() => G.withMutation(A, c => G.replace(c, file, 'private', () => G.check(c))), { code: 'EBUSY' });
  assert.equal(redirected, true);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), '');
  assert.equal(fs.existsSync(file), false);
});

for (const exit of ['mkdir','empty','retired','writing']) {
  test('Unbound empty stages cannot strand Delete after ' + exit, () => {
    const { a, root } = setup();
    const result = child(`
      const op = {mkdir:'mkdirSync',empty:'openSync',retired:'unlinkSync',writing:'writeFileSync'}['${exit}'];
      const original = fs[op];
      fs[op] = function(file,...args) {
        const result = original.call(fs,file,...args);
        if ((op==='mkdirSync' && file.includes('.callmd-init-')) ||
            (op==='openSync' && file.endsWith('payload')) ||
            (op==='unlinkSync' && file.endsWith('control')) ||
            (op==='writeFileSync' && typeof file==='number' && args[0]==='partial')) process.exit(42);
        return result;
      };
      G.withMutation('${A}', c=>G.replace(c,path.join(c.dir,'info.json'),'partial',()=>G.check(c)));
    `);
    assert.equal(result.status, 42, result.stderr);
    const unbound = fs.readdirSync(a.stageRoot).filter(n => /callmd-(init|retired)/.test(n));
    const unrelated = path.join(root, 'unrelated.tmp');
    fs.writeFileSync(unrelated, 'leave');
    G.withDelete(A, c => {
      assert.equal(G.sweepStages(A, c.source), true);
      fs.renameSync(c.dir, c.tombstone);
      fs.rmSync(c.tombstone, { recursive: true });
    });
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'leave');
    assert.equal(unbound.length, exit === 'writing' ? 0 : 1);
    for (const name of unbound) assert.ok(fs.existsSync(path.join(a.stageRoot, name)));
    assert.equal(fs.readdirSync(a.stageRoot).some(n => n.startsWith('.callmd-stage-')), false);
    assert.equal(fs.existsSync(a.dir), false);
  });
}

const store = require('../lib/store');
const Info = require('../lib/meeting-info');
const Recording = require('../lib/recording-owner');
const { attempt } = require('../lib/meeting-attempt');

test('retry after EPERM re-reads an intervening process edit after unlock', async t => {
  const { a } = setup();
  const file = path.join(a.dir, 'info.json');
  store.writeJson(file, { meeting_id: A, title: 'first', status: 'processing', extra: 'old' });
  const original = store.readJsonStrict(file);
  const when = fs.statSync(file).mtime;
  let failed = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && !failed) {
      failed = true;
      throw Object.assign(new Error(), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  const change = { ...original, status: 'complete' };
  assert.throws(() => store.commitInfo(file, change, { base: original }), { code: 'EPERM' });
  const r = child(`const store=require('./store'); const file=path.join(process.env.CALL_MD_MEETINGS_DIR,'${A}','info.json');
    const row=store.readJsonStrict(file); row.title='other'; row.extra='new'; store.commitInfo(file,row);`);
  assert.equal(r.status, 0, r.stderr);
  fs.utimesSync(file, when, when);
  store.commitInfo(file, change, { base: original });
  assert.deepEqual(store.readJsonStrict(file), { meeting_id: A, title: 'other', status: 'complete', extra: 'new' });
});

test('live recording cannot be recovered and only one new owner can append ended after a crash', () => {
  const { a } = setup();
  const file = path.join(a.dir, 'info.json');
  const events = path.join(a.dir, 'events.jsonl');
  const row = { meeting_id: A, capture_session_id: 'capture', status: 'recording', started_at: new Date().toISOString() };
  fs.writeFileSync(events, '');
  G.withMutation(A, c => Recording.begin(c, row));
  const other = store.readJsonStrict(file);
  assert.equal(Recording.recover(A, other), false);
  assert.equal(fs.readFileSync(events, 'utf8'), '');
  const claim = store.readJsonStrict(path.join(a.dir, G.RECORDING));
  const parts = claim.owner.split('.');
  parts[3] = '1';
  store.writeJson(path.join(a.dir, G.RECORDING), { ...claim, owner: parts.join('.') });
  const recovery = Recording.recover(A, other);
  assert.equal(typeof recovery, 'string');
  assert.equal(Recording.recover(A, other), false);
  Recording.ended(A, recovery, { t: 'ended' });
  Recording.ended(A, recovery, { t: 'ended' });
  assert.deepEqual(store.readJsonLines(events), [{ t: 'ended' }]);
  fs.unlinkSync(path.join(a.dir, G.RECORDING));
  assert.equal(Recording.recover(A, other), false);
});

test('a stale writer cannot publish into a successor, a marked folder or a tombstone', () => {
  const { a } = setup();
  const file = path.join(a.dir, 'info.json');
  store.writeJson(file, { meeting_id: A, title: 'original' });
  const row = store.readJsonStrict(file);
  row.title = 'late';
  fs.writeFileSync(a.marker, '');
  assert.throws(() => store.commitInfo(file, row));
  assert.throws(() => store.writeJson(path.join(a.dir, 'coach.json'), {}));
  assert.throws(() => store.appendJsonLine(path.join(a.dir, 'events.jsonl'), {}));
  assert.deepEqual(fs.readdirSync(a.dir).sort(), [G.MARKER, 'info.json']);
  fs.renameSync(a.dir, a.tombstone);
  assert.throws(() => store.commitInfo(file, row));
  fs.renameSync(a.tombstone, a.dir + '-archived');
  fs.mkdirSync(a.dir);
  fs.copyFileSync(path.join(a.dir + '-archived', 'info.json'), file);
  assert.throws(() => store.commitInfo(file, row), { code: 'ESTALE' });
  assert.equal(Info.read(file).title, 'original');
});

test('direct clip, mixed clip and label attempts keep independent evidence through completion', () => {
  const { a } = setup();
  const file = path.join(a.dir, 'info.json');
  const read = () => store.readJsonStrict(file);
  store.writeJson(file, { meeting_id: A, media_owner: 'account', collection_id: 'collection',
    clip_attempts: { mix: { id: 'mixed' } }, export: { video_id: 'video' } });
  const first = attempt(file, read, 'video', 'direct_clip_attempts');
  const second = attempt(file, read, 'video', 'direct_clip_attempts');
  const initial = attempt(file, read, 'video', 'label_attempts', true);
  const edit = attempt(file, read, 'video', 'label_attempts');
  first.reserve('clip', [1, 5]);
  second.reserve('clip', [2, 8]);
  initial.reserve('name', { name: 'old' });
  initial.reserve('index', null);
  edit.reserve('name', { name: 'new' });
  const both = read();
  assert.equal(Object.keys(both.label_attempts).length, 2);
  assert.equal(G.hasReservations(a.dir, both), true);
  assert.throws(() => attempt(file, read, 'video', 'direct_clip_attempts').reserve('clip', [1, 5]));
  store.commitInfo(file, first.complete(both, { clips: [{ clip_attempt: first.id() }] }), { base: both });
  store.commitInfo(file, second.complete(both, { clips: [{ clip_attempt: second.id() }] }), { base: both });
  const after = read();
  assert.equal(after.clips.length, 2);
  assert.equal(after.direct_clip_attempts, undefined);
  assert.deepEqual(after.clip_attempts, both.clip_attempts);
  assert.equal(after.label_attempts[initial.id()].step, 'index');
  assert.equal(after.label_attempts[edit.id()].step, 'name');
  assert.equal(G.hasReservations(a.dir, after), true);
});

for (const change of ['delete', 'rename', 'exhaustion', 'lost reply', 'unconfirmed status', 'new title revision']) {
  test('name update backoff keeps Delete blocked during ' + change, async () => {
    const { a } = setup();
    const file = path.join(a.dir, 'info.json');
    store.writeJson(file, { meeting_id: A, title: 'Previous', media_owner: 'account', collection_id: 'collection',
      export: { video_id: 'video' } });
    const read = () => store.readJsonStrict(file);
    const edit = attempt(file, read, 'video', 'label_attempts', true, [10, 20]);
    const backoff = Promise.withResolvers();
    let calls = 0;
    const request = edit.sendName({ name: 'Previous' }, async () => {
      calls++;
      assert.ok(G.hasReservations(a.dir, read()));
      if (calls === 1) backoff.resolve();
      if (change === 'unconfirmed status') throw Object.assign(new Error('unconfirmed'), { status: 503 });
      if (change === 'lost reply') throw new Error('timeout');
      throw Object.assign(new Error('unavailable'), { response: { status: 503 } });
    });
    const rejected = assert.rejects(request);
    await backoff.promise;
    const before = read();
    const id = edit.id();
    assert.equal(before.label_attempts[id].step, 'name');
    G.withDelete(A, c => {
      assert.equal(G.hasReservations(c.dir, read()), true);
      // Even if a prior Delete was accepted, its marker vetoes the retry.
      if (change === 'delete') fs.writeFileSync(c.marker, '');
    });
    if (change === 'new title revision') store.commitInfo(file, { ...before, title_revision: 'later' }, { base: before });
    if (change === 'rename') store.commitInfo(file, { ...before, title: 'Newer' }, { base: before });
    await rejected;
    assert.equal(calls, change === 'exhaustion' ? 3 : 1);
    assert.deepEqual(read().label_attempts, before.label_attempts);
    assert.equal(read().title, change === 'rename' ? 'Newer' : 'Previous');
    assert.equal(G.hasReservations(a.dir, read()), true);
  });
}

test('metadata writers and the offline CLI use guarded commits, including mixed clip receipts', () => {
  const source = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
  for (const name of ['recorder', 'pages', 'clip-attempt', 'media-job', 'meeting-attempt', 'cli']) {
    const code = source(name === 'cli' ? '../../scripts/callmd.mjs' : '../lib/' + name + '.js');
    assert.match(code, /store\.commitInfo\(/, name);
    assert.doesNotMatch(code, /(?:writeJson|writeFileAtomic|writeFileSync)\((?:this\.file\(id\)|infoFile|[^\n]*['"]info\.json['"])/, name);
    if (name === 'clip-attempt') assert.match(code, /basename\(file\) === 'info\.json'\) store\.commitInfo/);
    if (name === 'cli') assert.deepEqual([...code.matchAll(/store\.writeJson\(([^,]+),/g)].map(m => m[1]), ['L.upcoming']);
  }
});

test('identical private Markdown can skip replacement and every changed file is synced', t => {
  const { a } = setup();
  const sync = t.mock.method(fs, 'fsyncSync');
  const write = (name, data) => {
    const start = sync.mock.callCount();
    G.withMutation(A, c => G.replace(c, path.join(a.dir, name), data, () => G.check(c)));
    return sync.mock.callCount() - start;
  };
  const durable = write('info.json', '{}');
  assert.equal(durable, process.platform === 'win32' ? 2 : 5);
  for (const file of [G.MARKER + '.stage', 'page-ack.json', 'summary.md']) assert.equal(write(file, '{}'), durable);
  for (const file of ['transcript.md', 'metrics.md', 'coach-review.md']) {
    assert.equal(write(file, 'first'), durable);
    // Windows rewrites to re-establish the private inherited ACL.
    assert.equal(write(file, 'first'), process.platform === 'win32' ? durable : 0);
    assert.equal(write(file, 'changed'), durable);
  }
});
