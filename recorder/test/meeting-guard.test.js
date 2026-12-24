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

test('Late page reservation cannot change prepared S even on crash: page reservation after prepared leaves S unchanged', t => {
  const { a } = setup();
  for (const name of ['.page-post.lock', '.clip-upload.lock']) {
    const file = path.join(a.dir, name);
    G.withMutation(A, () => fs.mkdirSync(file));
    G.withDelete(A, c => assert.equal(G.hasReservations(c.dir, {}), true));
    G.withMutation(A, () => fs.rmdirSync(file));
  }
  const { renameSync } = fs;
  const blocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === a.dir && to === a.tombstone) throw Object.assign(new Error(), { code: 'EPERM' });
    renameSync(from, to);
  });
  G.withDelete(A, c => {
    assert.equal(G.hasReservations(c.dir, {}), false);
    fs.writeFileSync(c.marker, '');
    assert.throws(() => fs.renameSync(c.dir, c.tombstone), { code: 'EPERM' });
  });
  blocked.mock.restore();
  const result = child(`
    for (const name of ['.page-post.lock', '.clip-upload.lock']) {
      try { G.withMutation('${A}', c=>fs.mkdirSync(path.join(c.dir,name))); process.exit(1); }
      catch (e) { if (e.code!=='EBUSY') throw e; }
    }
    process.exit(42);`);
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
  assert.equal(lock.abandoned(lock.token()), false);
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

for (const exit of ['mkdir','empty','bound','published','writing','synced','renamed','retiring','retired']) {
  test('Unbound empty stages cannot strand Delete after ' + exit, () => {
    const { a, root } = setup();
    const result = child(`
      const op = {mkdir:'mkdirSync',empty:'openSync',bound:'writeFileSync',published:'renameSync',
        writing:'writeFileSync',synced:'fsyncSync',renamed:'renameSync',retiring:'renameSync',retired:'unlinkSync'}['${exit}'];
      let payload;
      const open = fs.openSync;
      if (op==='fsyncSync') fs.openSync = function(file,...args) {
        const fd = open(file,...args);
        if (file.endsWith('payload') && args[0]==='r+') payload = fd;
        return fd;
      };
      const original = fs[op];
      fs[op] = function(file,...args) {
        if ('${exit}'==='writing' && typeof file==='number' && args[0]==='partial') {
          fs.writeSync(file, 'par');
          process.exit(42);
        }
        const result = original.call(fs,file,...args);
        if (('${exit}'==='bound' && typeof file==='string' && file.endsWith('control')) ||
            ('${exit}'==='published' && path.basename(file).startsWith('.callmd-init-')) ||
            ('${exit}'==='renamed' && file.endsWith('payload')) ||
            ('${exit}'==='retiring' && path.basename(args[0]).startsWith('.callmd-retired-')) ||
            (op==='fsyncSync' && file===payload) ||
            (op==='mkdirSync' && file.includes('.callmd-init-')) ||
            (op==='openSync' && file.endsWith('payload')) ||
            (op==='unlinkSync' && file.endsWith('control'))) process.exit(42);
        return result;
      };
      G.withMutation('${A}', c=>G.replace(c,path.join(c.dir,'info.json'),'partial',()=>G.check(c)));
    `);
    assert.equal(result.status, 42, result.stderr);
    const entries = fs.readdirSync(a.stageRoot);
    const unbound = entries.filter(n => /callmd-(init|retired)/.test(n));
    const staged = entries.filter(n => n.startsWith('.callmd-stage-'));
    const pending = ['published','writing','synced','renamed'].includes(exit);
    assert.equal(staged.length, pending ? 1 : 0);
    assert.equal(unbound.length, pending ? 0 : 1);
    const committed = path.join(a.dir, 'info.json');
    if (['renamed','retiring','retired'].includes(exit)) assert.equal(fs.readFileSync(committed, 'utf8'), 'partial');
    else assert.equal(fs.existsSync(committed), false);
    if (pending && exit !== 'renamed') {
      const payload = path.join(a.stageRoot, staged[0], 'payload');
      assert.equal(fs.readFileSync(payload, 'utf8'), { published: '', writing: 'par', synced: 'partial' }[exit]);
    }
    const scaffolding = () => unbound.map(name => {
      const dir = path.join(a.stageRoot, name);
      return fs.readdirSync(dir).map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]);
    });
    const before = scaffolding();
    for (const files of before) for (const [file, data] of files) if (file === 'payload') assert.equal(data, '');
    const unrelated = path.join(root, 'unrelated.tmp');
    fs.writeFileSync(unrelated, 'leave');
    G.withDelete(A, c => {
      assert.equal(G.sweepStages(A, c.source), true);
      fs.renameSync(c.dir, c.tombstone);
      fs.rmSync(c.tombstone, { recursive: true });
    });
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'leave');
    assert.deepEqual(scaffolding(), before);
    assert.equal(fs.readdirSync(a.stageRoot).some(n => n.startsWith('.callmd-stage-')), false);
    assert.equal(fs.existsSync(a.dir), false);
  });
}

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

test('a second cleaner publishing a successor cannot lose its lock to the first', t => {
  const { root } = setup();
  const dir = path.join(root, 'contended');
  const exited = child("require('./meeting-lock').acquire(path.join(process.env.CALL_MD_MEETINGS_DIR, 'contended'));");
  assert.equal(exited.status, 0, exited.stderr);
  const stale = fs.readdirSync(dir)[0];
  const { unlinkSync } = fs;
  let release;
  t.mock.method(fs, 'unlinkSync', file => {
    if (path.basename(file) === stale && !release) {
      unlinkSync(file);
      fs.rmdirSync(dir);
      release = lock.acquire(dir);
    }
    return unlinkSync(file);
  });
  lock.prepare(dir);
  const successor = fs.readdirSync(dir);
  assert.equal(successor.length, 1);
  assert.notEqual(successor[0], stale);
  assert.throws(() => lock.prepare(dir), { code: 'EBUSY' });
  assert.deepEqual(fs.readdirSync(dir), successor);
  release();
  assert.equal(fs.existsSync(dir), false);
});

test('a sweep preserves a live stage and refuses unexpected children before clearance', t => {
  const { a } = setup();
  const { renameSync } = fs;
  let stage;
  const block = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to).startsWith('.callmd-retired-')) {
      stage = from;
      throw Object.assign(new Error(), { code: 'EPERM' });
    }
    return renameSync(from, to);
  });
  G.withMutation(A, c => G.replace(c, path.join(c.dir, 'info.json'), '{}', () => G.check(c)));
  block.mock.restore();
  const other = child(`
    try { G.withDelete('${A}', c => G.sweepStages(c.id, c.source)); }
    catch (e) { if (e.code === 'EBUSY') process.exit(42); throw e; }
  `);
  assert.equal(other.status, 42, other.stderr);
  const unexpected = path.join(stage, 'other');
  fs.writeFileSync(unexpected, 'preserve');
  G.withDelete(A, c => {
    assert.throws(() => G.sweepStages(A, c.source), { code: 'EBUSY' });
    assert.equal(fs.readFileSync(unexpected, 'utf8'), 'preserve');
    fs.unlinkSync(unexpected);
    assert.equal(G.sweepStages(A, c.source), true);
  });
  assert.equal(fs.existsSync(stage), false);
});

for (const [what, field, ok] of [['another drive number, as after a restart', 0, true], ['another file number', 1, false], ['another creation time', 2, false]]) {
  test('A stage left by a crash is ' + (ok ? 'swept' : 'left alone') + ' when its record has ' + what, () => {
    const { a } = setup();
    const died = child(`G.withMutation('${A}', c => G.replace(c, path.join(c.dir, 'info.json'), 'half', () => process.exit(42)));`);
    assert.equal(died.status, 42, died.stderr);
    const [name] = fs.readdirSync(a.stageRoot).filter(n => n.startsWith('.callmd-stage-'));
    const record = path.join(a.stageRoot, name, 'control');
    const binding = JSON.parse(fs.readFileSync(record, 'utf8'));
    const other = id => id.split(':').map((part, i) => i === field ? String(BigInt(part) + 1n) : part).join(':');
    fs.writeFileSync(record, JSON.stringify({ ...binding, folder: other(binding.folder), capture: other(binding.capture), payload: other(binding.payload) }));
    G.withDelete(A, c => {
      if (ok) assert.equal(G.sweepStages(A, c.source), true);
      else assert.throws(() => G.sweepStages(A, c.source), { code: 'EBUSY' });
    });
    assert.equal(fs.existsSync(path.join(a.stageRoot, name)), !ok);
  });
}

test('Asking who holds a call is quiet before there is a calls folder', async () => {
  process.env.CALL_MD_MEETINGS_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-')), 'calls');
  await G.investigate(A);
  assert.equal(fs.existsSync(process.env.CALL_MD_MEETINGS_DIR), false);
});

test('A lock name fits the shortest limit in use, 143 characters', async () => {
  await lock.learn();
  lock.useProfile(os.tmpdir());
  const longest = lock.token().replace(/\.\d+\./, '.2147483647.');
  assert.ok(longest.length <= 143, String(longest.length));
});
