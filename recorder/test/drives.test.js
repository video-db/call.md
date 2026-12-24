'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { drives, onDrive, detach } = require('./drives.cjs');

test.after(detach);
for (const drive of drives) {
  test('A call is saved and listed on ' + drive.name, () => {
    const run = onDrive(drive, ['save']);
    assert.equal(run.status, 0, run.output);
  });
  test('A crash never leaves a call locked, and the save it left unfinished is swept, on ' + drive.name, () => {
    const run = onDrive(drive, ['crash', 'sweep']);
    assert.equal(run.status, 0, run.output);
  });
  test('A call is recorded, finished, renamed and summed up on ' + drive.name, () => {
    const run = onDrive(drive, ['cycle']);
    assert.equal(run.status, 0, run.output);
  });
  test('Four processes that add to one call lose and double nothing on ' + drive.name, () => {
    const run = onDrive(drive, ['heavy']);
    assert.equal(run.status, 0, run.output);
  });
  test('Saving there is ' + (drive.kind || 'guarded or plain') + ' and Delete goes by it, on ' + drive.name, t => {
    const run = onDrive(drive, ['kind']);
    assert.equal(run.status, 0, run.output);
    if (drive.kind) assert.equal(run.output, drive.kind);
    else t.diagnostic(drive.name + ': ' + run.output);
  });
}

// ------------------------------------------------------------- the one answer

const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const drive = require('../lib/drive');
const Gate = require('../lib/meeting-guard');
const { CallWrites } = require('../lib/call-writes');
const { record, finishing } = require('./call-fixture.cjs');
const A = '2026-01-01-1010-alpha';

/** The app's side of a launch that has not asked anything yet. */
function launch(t, { calls = true } = {}) {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'))), 'calls');
  if (calls) fs.mkdirSync(root);
  process.env.CALL_MD_MEETINGS_DIR = root;
  drive.take(null);
  const logs = [];
  const writes = new CallWrites({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'data-')), inline: true, log: (level, text, detail) => logs.push(detail) });
  return { root, writes, logs, steady: () => drive.verdict(root)?.steady };
}
/** Another program holds every new file here until let go. */
function heldDrive(t) {
  const { renameSync } = fs;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from).startsWith('.callmd-test-')) throw Object.assign(new Error('held'), { code: 'EPERM' });
    renameSync(from, to);
  });
  return () => mock.mock.restore();
}

test('A disk where a scanner holds new files for a moment still counts as steady, and the answer is logged once', async t => {
  const { root, writes, logs, steady } = launch(t);
  const release = heldDrive(t);
  setTimeout(release, 150);
  await Promise.all([writes.tryDrive(), writes.tryDrive()]);
  await writes.tryDrive();
  assert.equal(steady(), true);
  assert.deepEqual(logs, [{ saves: 'guarded' }]);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('Without an answer calls are saved as before and Delete is refused; the next Start asks again', async t => {
  const { root, writes, logs, steady } = launch(t);
  const release = heldDrive(t);
  await writes.tryDrive();
  assert.equal(steady(), undefined);
  assert.deepEqual(logs, [{ saves: 'plain', error: 'EPERM' }]);
  const call = record(A);
  assert.equal(writes.run('finish', finishing(call)).info.status, 'processing');
  assert.throws(() => Gate.withDelete(A, assert.fail), { code: 'ENOTSUP' });
  release();
  await writes.tryDrive();
  assert.equal(steady(), true);
  Gate.withDelete(A, () => {});
  assert.deepEqual(fs.readdirSync(root).filter(name => name !== '.callmd-writes'), [A]);
});

test('An answer that comes after Start made the call is thrown away, and none is asked for during a recording or a step', async t => {
  const { root, writes, steady } = launch(t);
  setTimeout(heldDrive(t), 100);
  const asked = writes.tryDrive();
  const call = record(A);
  writes.hold(A);
  await asked;
  assert.equal(steady(), undefined);
  const mkdir = t.mock.method(fs, 'mkdirSync');
  await writes.tryDrive();
  assert.equal(mkdir.mock.callCount(), 0, 'during a recording');
  writes.holds.clear();
  writes.mode = 'main';
  const step = writes.run('finish', finishing(call));
  const before = mkdir.mock.callCount();
  const none = writes.tryDrive();
  assert.equal(mkdir.mock.callCount(), before, 'during a step');
  await Promise.all([step, none]);
  await writes.tryDrive();
  assert.equal(steady(), true);
  assert.ok(fs.existsSync(path.join(root, A)));
});

test('On a first run there is no calls folder to ask about, until Start has made it', async t => {
  const { root, writes, logs, steady } = launch(t, { calls: false });
  await writes.tryDrive();
  assert.deepEqual([fs.existsSync(root), logs], [false, []]);
  fs.mkdirSync(root);
  await writes.tryDrive();
  assert.equal(steady(), true);
});

test('The answer holds only for the very folder it was made for', async t => {
  const { root, writes, steady } = launch(t);
  await writes.tryDrive();
  fs.renameSync(root, root + '-out');
  fs.mkdirSync(root); // another drive in its place
  assert.equal(steady(), undefined);
  fs.rmdirSync(root);
  fs.renameSync(root + '-out', root);
  assert.equal(steady(), true, 'the drive is back');
});

test('A share on Windows is not steady, though a try there goes well', async t => {
  const { root, steady } = launch(t);
  assert.equal(drive.tryOut(root), true);
  const native = t.mock.method(fs.realpathSync, 'native', () => '\\\\server\\calls');
  assert.equal(drive.tryOut(root), false);
  await drive.ask(root);
  assert.ok(native.mock.callCount());
  assert.equal(steady(), false);
});

test('A drive that cannot say the real path of the calls folder is not steady', async t => {
  const { root, steady } = launch(t);
  t.mock.method(fs.realpathSync, 'native', () => { throw Object.assign(new Error('refused'), { code: 'EISDIR' }); });
  await drive.ask(root);
  assert.equal(steady(), false);
});

test('What a crash left of a try is removed by a later launch, and nothing else', async t => {
  const { root, writes } = launch(t);
  const nonce = require('node:crypto').randomUUID();
  const old = ['.callmd-test-' + nonce, '.callmd-drive-try-' + '0'.repeat(60) + '-' + nonce];
  const kept = ['.callmd-test-mine', '.callmd-test-' + nonce.replace(/^./, c => c === 'a' ? 'b' : 'a')];
  for (const name of [...old, ...kept]) fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, old[1], 'file'), 'try');
  fs.writeFileSync(path.join(root, old[0] + '.file'), 'try');
  const full = '.callmd-test-' + require('node:crypto').randomUUID();
  fs.mkdirSync(path.join(root, full));
  fs.writeFileSync(path.join(root, full, 'notes.txt'), 'mine');
  const hoursAgo = new Date(Date.now() - 2 * 3600_000);
  for (const name of [...old, old[0] + '.file', kept[0], full]) fs.utimesSync(path.join(root, name), hoursAgo, hoursAgo);
  await writes.tryDrive();
  assert.deepEqual(fs.readdirSync(root).sort(), [...kept, full].sort(), 'the last kept one is a try of a moment ago');
});
