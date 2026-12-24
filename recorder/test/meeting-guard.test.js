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
  assert.deepEqual(fs.readdirSync(root).sort(), [A, B]);
  const holder = lock.token();
  assert.equal(lock.abandoned(holder), false);
  assert.equal(lock.abandoned(holder, () => '123'), true);
  assert.equal(lock.abandoned(holder, () => { throw Error(); }), false);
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
    const unbound = fs.readdirSync(root).filter(n => /callmd-(init|retired)/.test(n));
    const unrelated = path.join(root, 'unrelated.tmp');
    fs.writeFileSync(unrelated, 'leave');
    G.withDelete(A, c => {
      assert.equal(G.sweepStages(A, c.source), true);
      fs.renameSync(c.dir, c.tombstone);
      fs.rmSync(c.tombstone, { recursive: true });
    });
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'leave');
    assert.equal(unbound.length, exit === 'writing' ? 0 : 1);
    for (const name of unbound) assert.ok(fs.existsSync(path.join(root, name)));
    assert.equal(fs.readdirSync(root).some(n => n.startsWith('.callmd-stage-')), false);
    assert.equal(fs.existsSync(a.dir), false);
  });
}
