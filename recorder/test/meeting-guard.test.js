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
const { tryNow } = require('./call-fixture.cjs');
const BESIDE = process.platform === 'win32' && 'every save goes beside the file there';
const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta';
const RECORD = id => ({ meeting_id: id, capture_session_id: 'cap-' + id, started_at: '2026-01-01T10:10:00.000Z', status: 'processing' });
const who = id => ({ source: null, session: 'cap-' + id, started: RECORD(id).started_at });
const text = (id, more) => JSON.stringify({ ...RECORD(id), ...more });
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  process.env.CALL_MD_MEETINGS_DIR = root;
  tryNow(root);
  const made = c => { fs.writeFileSync(path.join(c.dir, 'info.json'), text(c.id)); return c; };
  const a = G.claimNew(A, made);
  const b = G.claimNew(B, made);
  return { root, a, b, index: path.join(root, 'index.md') };
}
function child(script) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'other-'));
  const prefix = `const G=require('./meeting-guard'), fs=require('fs'), path=require('path'), who=${JSON.stringify({ [A]: who(A), [B]: who(B) })};
    require(${JSON.stringify(require.resolve('./call-fixture.cjs'))}).tryNow(process.env.CALL_MD_MEETINGS_DIR);`;
  return spawnSync(process.execPath, ['-e', prefix + script], { cwd: path.dirname(require.resolve('../lib/meeting-guard')),
    env: { ...process.env, CALL_MD_DEV: '1', HOME: home, CALL_MD_DATA: home }, encoding: 'utf8', timeout: 10000 });
}

test('Late page reservation cannot change prepared S even on crash: page reservation after prepared leaves S unchanged', t => {
  const { a } = setup();
  for (const name of ['.page-post.lock', '.clip-upload.lock']) {
    const file = path.join(a.dir, name);
    G.withMutation(A, () => fs.mkdirSync(file), who(A));
    G.withDelete(A, c => assert.equal(G.hasReservations(c.dir, {}), true));
    G.withMutation(A, () => fs.rmdirSync(file), who(A));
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
      try { G.withMutation('${A}', c=>fs.mkdirSync(path.join(c.dir,name)), who['${A}']); process.exit(1); }
      catch (e) { if (e.code!=='EBUSY') throw e; }
    }
    process.exit(42);`);
  assert.equal(result.status, 42, result.stderr);
  assert.deepEqual(fs.readdirSync(a.dir).sort(), [G.MARKER, 'info.json']);
  G.withDelete(A, c => fs.renameSync(c.dir, c.tombstone));
  assert.throws(() => G.withMutation(A, assert.fail, who(A)), { code: 'EBUSY' });
  assert.throws(() => G.claimNew(A, assert.fail), { code: 'EEXIST' });
  fs.mkdirSync(a.dir);
  assert.throws(() => G.withMutation(A, assert.fail, who(A)), { code: 'EBUSY' });
  fs.rmSync(a.tombstone, { recursive: true });
  assert.throws(() => G.withMutation(A, assert.fail, who(A)), { code: 'ENOENT' }, 'an empty folder with its name');
});

test('Delete A and Stop B preserve B and never resurrect A', () => {
  const { index } = setup();
  const old = '\ufeffnotes\r\nA\r\nlegacy\r\n';
  fs.writeFileSync(index, old);
  const stop = () => G.withIndex(B, c => G.updateIndexLocked(c, text => text + 'B\r\n'), who(B));
  G.withIndex(A, c => {
    G.updateIndexLocked(c, text => {
      const result = child(`try { G.withIndex('${B}', c=>G.updateIndexLocked(c,t=>t+'B'), who['${B}']) }
        catch (e) { if (e.code==='EBUSY') process.exit(42); throw e; }`);
      assert.equal(result.status, 42, result.stderr);
      return text.replace('A\r\n', '');
    });
    c.releaseIndex();
    assert.throws(() => G.updateIndexLocked(c, String), { code: 'EBUSY' });
  }, who(A));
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
  G.withMutation(A, () => calls++, who(A));
  assert.equal(failed, true);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls, 1);
  assert.deepEqual(fs.readdirSync(root).sort(), [A, B]);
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
  G.withMutation(A, c => G.replace(c, file, text(A, { x: 1 }), undefined, true), who(A));
  G.withIndex(A, c => G.updateIndexLocked(c, () => 'row'), who(A));
  G.withDelete(A, c => {
    G.replace(c, c.marker, 'generation', undefined, true);
    fs.renameSync(c.dir, c.tombstone);
    fs.renameSync(c.tombstone, c.dir);
  });
  assert.equal(moves.some(m => m.busy), false); // Retirement errors can be deferred.
  for (const target of [file, index, a.marker]) assert.ok(moves.some(m => m.to === target));
  for (const prefix of ['.callmd-stage-', '.callmd-retired-']) {
    assert.equal(moves.filter(m => path.basename(m.to).startsWith(prefix)).length, BESIDE ? 0 : 2); // the list goes beside its file
  }
  assert.equal(open.size, 0);
});

test('a different handle after stage publication receives no private bytes', { skip: BESIDE }, t => {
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
  const file = path.join(a.dir, 'summary.md');
  assert.throws(() => G.withMutation(A, c => G.replace(c, file, 'private', undefined, true), who(A)), { code: 'EBUSY' });
  assert.equal(redirected, true);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), '');
  assert.equal(fs.existsSync(file), false);
});

for (const exit of ['mkdir','empty','bound','published','writing','synced','renamed','retiring','retired']) {
  test('Unbound empty stages cannot strand Delete after ' + exit, { skip: BESIDE }, () => {
    const { a, root } = setup();
    const result = child(`
      const op = {mkdir:'mkdirSync',empty:'openSync',bound:'writeFileSync',published:'renameSync',
        writing:'writeFileSync',synced:'fsyncSync',renamed:'renameSync',retiring:'renameSync',retired:'rmSync'}['${exit}'];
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
            (op==='rmSync' && file.endsWith('control'))) process.exit(42);
        return result;
      };
      G.withMutation('${A}', c=>G.replace(c,path.join(c.dir,'summary.md'),'partial',undefined,true), who['${A}']);
    `);
    assert.equal(result.status, 42, result.stderr);
    const entries = fs.readdirSync(a.root);
    const unbound = entries.filter(n => /callmd-(init|retired)/.test(n));
    const staged = entries.filter(n => n.startsWith('.callmd-stage-'));
    const pending = ['published','writing','synced','renamed'].includes(exit);
    assert.equal(staged.length, pending ? 1 : 0);
    assert.equal(unbound.length, pending ? 0 : 1);
    const committed = path.join(a.dir, 'summary.md');
    if (['renamed','retiring','retired'].includes(exit)) assert.equal(fs.readFileSync(committed, 'utf8'), 'partial');
    else assert.equal(fs.existsSync(committed), false);
    if (pending && exit !== 'renamed') {
      const payload = path.join(a.root, staged[0], 'payload');
      assert.equal(fs.readFileSync(payload, 'utf8'), { published: '', writing: 'par', synced: 'partial' }[exit]);
    }
    const scaffolding = () => unbound.filter(name => fs.existsSync(path.join(a.root, name))).map(name => {
      const dir = path.join(a.root, name);
      return fs.readdirSync(dir).map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]);
    });
    const before = scaffolding();
    for (const files of before) for (const [file, data] of files) if (file === 'payload') assert.equal(data, '');
    const unrelated = path.join(root, 'unrelated.tmp');
    fs.writeFileSync(unrelated, 'leave');
    G.withDelete(A, c => {
      assert.equal(G.sweepStages(A), true);
      fs.renameSync(c.dir, c.tombstone);
      fs.rmSync(c.tombstone, { recursive: true });
    });
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'leave');
    assert.deepEqual(scaffolding(), before.filter(files => files.length), 'only an empty one is removed');
    assert.equal(fs.readdirSync(a.root).some(n => n.startsWith('.callmd-stage-')), false);
    assert.equal(fs.existsSync(a.dir), false);
  });
}

test('identical private Markdown can skip replacement and every changed file is synced', t => {
  const { a } = setup();
  let syncs = 0;
  const { fsyncSync, writeFileSync } = fs;
  t.mock.method(fs, 'fsyncSync', fd => { syncs++; return fsyncSync(fd); });
  t.mock.method(fs, 'writeFileSync', (file, data, options) => { if (options?.flush) syncs++; return writeFileSync(file, data, options); });
  const write = (name, data) => {
    syncs = 0;
    G.withMutation(A, c => G.replace(c, path.join(a.dir, name), data), who(A));
    return syncs;
  };
  const durable = write('info.json', text(A, { x: 1 }));
  assert.ok(durable >= 1);
  for (const file of [G.MARKER + '.stage', 'page-ack.json', 'summary.md']) assert.equal(write(file, '{}'), durable);
  for (const file of ['transcript.md', 'metrics.md', 'coach-review.md']) {
    assert.equal(write(file, 'first'), durable);
    assert.equal(write(file, 'first'), BESIDE ? durable : 0);
    assert.equal(write(file, 'changed'), durable);
  }
});

test('a record saved on the main thread never waits for the drive, except before a request goes out', t => {
  const { a } = setup();
  const Info = require('../lib/meeting-info'), file = path.join(a.dir, 'info.json');
  const sync = t.mock.method(fs, 'fsyncSync');
  const flushed = [], write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (to, data, options) => { if (options?.flush) flushed.push(to); return write(to, data, options); });
  const save = options => {
    const info = Info.read(file), before = sync.mock.callCount() + flushed.length;
    Info.commit(file, { ...info, n: (info.n || 0) + 1 }, { base: info, ...options });
    return sync.mock.callCount() + flushed.length - before;
  };
  assert.equal(save(), 0);
  assert.ok(save({ intent: true }) > 0);
  assert.equal(Info.read(file).n, 2);
  assert.deepEqual(fs.readdirSync(a.root).filter(name => name.startsWith('.callmd-')), []);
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

test('a sweep preserves a live stage and refuses unexpected children before clearance', { skip: BESIDE }, t => {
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
  G.withMutation(A, c => G.replace(c, path.join(c.dir, 'summary.md'), 'words', undefined, true), who(A));
  block.mock.restore();
  const other = child(`
    try { G.withDelete('${A}', c => G.sweepStages(c.id)); }
    catch (e) { if (e.code === 'EBUSY') process.exit(42); throw e; }
  `);
  assert.equal(other.status, 42, other.stderr);
  const unexpected = path.join(stage, 'other');
  fs.writeFileSync(unexpected, 'preserve');
  G.withDelete(A, c => {
    assert.throws(() => G.sweepStages(A), { code: 'EBUSY' });
    assert.equal(fs.readFileSync(unexpected, 'utf8'), 'preserve');
    fs.unlinkSync(unexpected);
    assert.equal(G.sweepStages(A), true);
  });
  assert.equal(fs.existsSync(stage), false);
});

/** A save that a crash left with its text in it. Gives its folder. */
function unfinished(a) {
  const died = child(`G.withMutation('${A}', c => G.replace(c, path.join(c.dir, 'summary.md'), 'half', () => process.exit(42), true), who['${A}']);`);
  assert.equal(died.status, 42, died.stderr);
  const [name] = fs.readdirSync(a.root).filter(n => n.startsWith('.callmd-stage-'));
  return path.join(a.root, name);
}

test('An unfinished save is swept by its name and its dead maker, whatever its numbers are now', { skip: BESIDE }, () => {
  const { a } = setup();
  const stage = unfinished(a), was = G.fingerprint(stage);
  fs.cpSync(stage, stage + '.copy', { recursive: true });
  fs.renameSync(stage, stage + '.first');
  fs.renameSync(stage + '.copy', stage);
  fs.rmSync(stage + '.first', { recursive: true });
  assert.notEqual(G.fingerprint(stage), was);
  assert.equal(G.withMutation(A, () => G.sweepStages(A), who(A)), true);
  assert.equal(fs.existsSync(stage), false);
});

for (const [what, damage] of Object.entries({
  'a record cut short': stage => fs.writeFileSync(path.join(stage, 'control'), '{"owner"'),
  "another save's record": stage => fs.writeFileSync(path.join(stage, 'control'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(stage, 'control'), 'utf8')), nonce: 'x' })),
  'no record': stage => fs.unlinkSync(path.join(stage, 'control')),
  'a strange file': stage => fs.writeFileSync(path.join(stage, 'other'), 'keep'),
  'a second name for its text': stage => fs.linkSync(path.join(stage, 'payload'), path.join(path.dirname(stage), 'backup')),
})) test(`An unfinished save with ${what} stays, stops nothing but Delete`, { skip: BESIDE }, () => {
  const { a } = setup();
  const stage = unfinished(a);
  damage(stage);
  const list = () => fs.readdirSync(stage).sort().map(name => [name, fs.readFileSync(path.join(stage, name), 'utf8')]);
  const before = list();
  assert.equal(G.withMutation(A, () => G.sweepStages(A), who(A)), false);
  G.withDelete(A, () => assert.throws(() => G.sweepStages(A), { code: 'EBUSY' }));
  assert.deepEqual(list(), before);
});

test('A save whose record is only held is not a damaged one: the sweep is tried again', { skip: BESIDE }, t => {
  const { a } = setup();
  const stage = unfinished(a), real = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(stage, 'control')) throw Object.assign(new Error('held'), { code: 'EPERM', syscall: 'open' });
    return real(file, ...args);
  });
  assert.throws(() => G.withMutation(A, () => G.sweepStages(A), who(A)), { code: 'EPERM' });
  mock.mock.restore();
  assert.equal(G.withMutation(A, () => G.sweepStages(A), who(A)), true);
});

test('A save that fails, or whose clean-up fails halfway, leaves nothing once files can be removed again', t => {
  for (const [method, match] of [['writeFileSync', file => String(file).endsWith('control')], ['rmSync', file => path.basename(path.dirname(file)).startsWith('.callmd-retired-')], ['rmdirSync', file => /callmd-(init|retired)/.test(file)]]) {
    const { a, root } = setup(), real = fs[method];
    const mock = t.mock.method(fs, method, (file, ...args) => {
      if (match(file)) throw Object.assign(new Error('held'), { code: 'EPERM', syscall: method });
      return real(file, ...args);
    });
    try { G.withMutation(A, c => G.replace(c, path.join(c.dir, 'summary.md'), 'words', undefined, true), who(A)); } catch (error) { assert.equal(error.code, 'EPERM'); }
    mock.mock.restore();
    G.withMutation(A, () => G.sweepStages(A), who(A));
    assert.deepEqual([...fs.readdirSync(root), ...fs.readdirSync(a.root)].filter(name => /callmd-(init|stage|retired)/.test(name)), [], method);
  }
});

test('A call is gone only after two looks a second apart, both listing index.md and not the call', t => {
  const { a, index } = setup();
  let skip = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + skip);
  fs.rmSync(a.dir, { recursive: true });
  assert.deepEqual([G.gone(A), (skip += 2000, G.gone(A))], [false, false], 'without index.md nobody can tell');
  fs.writeFileSync(index, 'notes');
  fs.mkdirSync(a.dir);
  assert.equal(G.gone(A), false, 'it is there');
  fs.rmdirSync(a.dir);
  assert.equal(G.gone(A), false, 'the first look');
  skip += 500;
  assert.equal(G.gone(A), false, 'too soon');
  skip += 600;
  assert.equal(G.gone(A), true);
});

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

// ---------------------------------------------- saves beside the file

/** A save beside the record, without a folder of its own: a small one as the main thread makes it, and one that waits for its text. */
const beside = (id, value, soon) => G.withMutation(id, c => G.replace(c, path.join(c.dir, 'info.json'), text(id, value), undefined, false, soon), who(id));
const SOON = { 'small save': true, 'save of the call thread': false };
const saves = dir => fs.readdirSync(dir).filter(name => name.startsWith('.callmd-save-'));

test('Every save goes beside the file, except one before a request and a page\'s reply: they use a folder of their own', { skip: BESIDE }, t => {
  const { a } = setup(), made = [];
  const { openSync } = fs;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const name = path.basename(String(file));
    if (name === 'payload') made.push('own folder');
    if (name.startsWith('.callmd-save-')) made.push('beside');
    return openSync(file, flags, ...args);
  });
  const kind = run => { made.length = 0; run(); return [...new Set(made)]; };
  const save = (options, caller = who(A)) => G.withMutation(A, c => G.replace(c, path.join(a.dir, 'info.json'), text(A, options), undefined, options.intent, options.soon), caller);
  assert.deepEqual(kind(() => beside(A, { x: 1 }, true)), ['beside']);
  assert.deepEqual(kind(() => save({ intent: true, soon: false })), ['own folder']);
  assert.deepEqual(kind(() => save({ x: 2, soon: false })), ['beside']);
  assert.deepEqual(kind(() => save({ x: 3, soon: true }, { ...who(A), reply: true })), ['own folder']);
  assert.deepEqual(saves(a.dir), []);
});

for (const [what, soon] of Object.entries(SOON)) for (const after of ['made', 'written']) test(`A ${what} cut off once its file is ${after}: the record is whole, and the next sweep and a Delete clear what is left`, () => {
  for (const clear of [sweep => G.withMutation(A, sweep, who(A)), sweep => G.withDelete(A, sweep)]) {
    const { a, root } = setup(), was = fs.readFileSync(path.join(a.dir, 'info.json'), 'utf8');
    const died = child(`
      const real = fs[${JSON.stringify(after === 'made' ? 'openSync' : 'renameSync')}];
      fs[${JSON.stringify(after === 'made' ? 'openSync' : 'renameSync')}] = (file, ...args) => {
        const ours = path.basename(String(file)).startsWith('.callmd-save-');
        if (ours && ${after === 'written'}) process.exit(42);
        const result = real(file, ...args);
        if (ours) process.exit(42);
        return result;
      };
      G.withMutation('${A}', c => G.replace(c, path.join(c.dir, 'info.json'), ${JSON.stringify(text(A, { x: 1 }))}, undefined, false, ${soon}), who['${A}']);`);
    assert.equal(died.status, 42, died.stderr);
    assert.equal(saves(a.dir).length, 1);
    assert.equal(fs.readFileSync(path.join(a.dir, 'info.json'), 'utf8'), was);
    assert.equal(clear(() => G.sweepStages(A)), true);
    assert.deepEqual(saves(a.dir), []);
    assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('.callmd-save-')), []);
  }
});

for (const [what, soon] of Object.entries(SOON)) test(`A ${what} whose file was swapped before the move is made again, and refused when that goes on`, t => {
  const { a } = setup(), file = path.join(a.dir, 'info.json'), was = fs.readFileSync(file, 'utf8');
  const { closeSync, openSync } = fs;
  let left = Infinity, swaps = 0, busy = false;
  const open = new Map();
  t.mock.method(fs, 'openSync', (name, ...args) => {
    const fd = openSync(name, ...args);
    open.set(fd, String(name));
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    const name = open.get(fd);
    open.delete(fd);
    if (!path.basename(name ?? '').startsWith('.callmd-save-') || busy || swaps >= left) return;
    swaps++;
    busy = true;
    const size = fs.statSync(name).size;
    fs.renameSync(name, path.join(path.dirname(a.dir), 'first-' + swaps)); // kept, so its number isn't given out again
    fs.writeFileSync(name, 'z'.repeat(size), { mode: 0o600 }); // the size says nothing
    busy = false;
  });
  assert.throws(() => beside(A, { x: 1 }, soon), { code: 'ECALLFILE' });
  assert.equal(swaps, 3);
  assert.equal(fs.readFileSync(file, 'utf8'), was);
  assert.deepEqual(saves(a.dir), []);
  [swaps, left] = [0, 1];
  for (const n of [1, 2, 3]) fs.unlinkSync(path.join(path.dirname(a.dir), 'first-' + n));
  beside(A, { x: 2 }, soon);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).x, 2);
  assert.deepEqual(saves(a.dir), []);
});

for (const [what, soon] of Object.entries(SOON)) for (const when of ['its text is written', 'the move']) test(`The folder is swapped right before ${when} of a ${what}: the other call keeps every byte`, t => {
  const { a, b, root } = setup(), aside = path.join(root, 'aside');
  const files = dir => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
  const [first, second] = [files(a.dir), files(b.dir)];
  const { openSync, renameSync, writeFileSync } = fs;
  let swapped = false, written = 0;
  t.mock.method(fs, 'writeFileSync', (to, ...args) => { if (swapped && typeof to === 'number') written++; return writeFileSync(to, ...args); });
  const swap = () => {
    swapped = true;
    renameSync(a.dir, aside);
    renameSync(b.dir, a.dir);
  };
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (!swapped && when !== 'the move' && path.basename(String(file)).startsWith('.callmd-save-')) swap();
    return openSync(file, ...args);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!swapped && path.basename(String(from)).startsWith('.callmd-save-')) swap();
    return renameSync(from, to);
  });
  assert.throws(() => beside(A, { x: 1 }, soon), { code: when === 'the move' ? 'ENOENT' : 'EANOTHER' });
  assert.equal(swapped, true);
  assert.equal(written, 0, 'not even for a moment');
  assert.deepEqual(files(a.dir), second);
  assert.deepEqual(files(aside).filter(([name]) => !name.startsWith('.callmd-save-')), first);
});

test('The folder is swapped right after the check of it and before the text is written: the other call gets no byte', { skip: BESIDE && 'an open file keeps its folder in place there' }, t => {
  const { a, b, root } = setup(), theirs = fs.readFileSync(path.join(b.dir, 'info.json'), 'utf8');
  const { openSync, readFileSync, renameSync, writeFileSync } = fs;
  let made = false, swapped = false, written = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => { made ||= path.basename(String(file)).startsWith('.callmd-save-'); return openSync(file, ...args); });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const data = readFileSync(file, ...args);
    if (made && !swapped && file === path.join(a.dir, 'info.json')) { // what the check reads last
      swapped = true;
      renameSync(a.dir, path.join(root, 'aside'));
      renameSync(b.dir, a.dir);
    }
    return data;
  });
  t.mock.method(fs, 'writeFileSync', (to, ...args) => { if (swapped && typeof to === 'number') written++; return writeFileSync(to, ...args); });
  assert.throws(() => beside(A, { x: 1 }, false));
  assert.deepEqual([swapped, written], [true, 0]);
  assert.equal(readFileSync(path.join(a.dir, 'info.json'), 'utf8'), theirs);
  assert.deepEqual(saves(a.dir), []);
});

for (const [what, soon] of Object.entries(SOON)) test(`A file that already has the name a ${what} chose gets nothing, also when it is a link to another one`, { skip: process.platform === 'win32' && 'links need a right there' }, t => {
  const { a, root } = setup(), file = path.join(a.dir, 'info.json'), was = fs.readFileSync(file, 'utf8'), theirs = path.join(path.dirname(root), 'theirs-' + path.basename(root));
  fs.writeFileSync(theirs, 'theirs', { mode: 0o600 });
  const { openSync } = fs;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (path.basename(String(name)).startsWith('.callmd-save-')) fs.symlinkSync(theirs, name);
    return openSync(name, ...args);
  });
  assert.throws(() => beside(A, { x: 1 }, soon), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'theirs');
  assert.equal(fs.readFileSync(file, 'utf8'), was);
});

test('One wait for a folder: a drive that has no such wait counts as done, a real error does not', { skip: BESIDE && 'folders are not waited for there' }, t => {
  const { a } = setup();
  let code = null;
  const asked = t.mock.method(fs, 'fsyncSync', () => { if (code) throw Object.assign(new Error(code), { code, syscall: 'fsync' }); });
  const settle = dir => G.withMutation(A, c => G.settle(c, dir), who(A));
  for (code of [null, 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) for (const dir of [undefined, a.root]) settle(dir);
  assert.equal(asked.mock.callCount(), 10);
  for (code of ['EIO', 'ENOSPC', 'ENXIO', 'EDQUOT']) assert.throws(() => settle(), { code });
});
