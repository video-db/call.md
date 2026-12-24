'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { drives, onDrive, detach } = require('./drives.cjs');

test.after(detach);
for (const drive of drives) {
  test('A call is saved and listed on ' + drive.name, () => {
    const run = onDrive(drive, 'save');
    assert.equal(run.status, 0, run.output);
  });
  test('A crash never leaves a call locked, and the stage it left is swept, on ' + drive.name, () => {
    const run = onDrive(drive, 'crash');
    assert.equal(run.status, 0, run.output);
  });
}
