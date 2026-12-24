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
