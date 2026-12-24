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
  test('Saving there is ' + (drive.kind || 'guarded or plain') + ' and Delete goes by it, on ' + drive.name, t => {
    const run = onDrive(drive, ['kind']);
    assert.equal(run.status, 0, run.output);
    if (drive.kind) assert.equal(run.output, drive.kind);
    else t.diagnostic(drive.name + ': ' + run.output);
  });
}

test('A disk where a scanner holds new files for a moment still counts as steady, and the answer is logged once', async t => {
  const fs = require('node:fs'), path = require('node:path'), drive = require('../lib/drive');
  const { renameSync } = fs;
  const until = performance.now() + 150;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (performance.now() < until) throw Object.assign(new Error('held'), { code: 'EPERM' });
    renameSync(from, to);
  });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'held-'))), logs = [];
  const ask = () => drive.find(root, (level, text, detail) => logs.push(detail));
  assert.deepEqual(await Promise.all([ask(), ask()]), [true, true]);
  assert.equal(await ask(), true);
  assert.deepEqual(logs, [{ saves: 'guarded' }]);
  assert.deepEqual(fs.readdirSync(root), []);
});
