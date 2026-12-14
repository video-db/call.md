'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recorderOwner, ownerOf, busyText } = require('../lib/recorder-owner');

const RECORD_MD = '/Applications/Record.md.app/Contents/Resources/app.asar.unpacked/node_modules/videodb-capture/bin/VideoDBCapture.app/Contents/MacOS/capture';
const MINE = '/Users/me/Applications/Call.md.app/Contents/Resources/app/runtime/node_modules/videodb/bin/VideoDBCapture.app/Contents/MacOS/capture';

test('the app holding the recorder is named from its capture program path; Call.md\'s own is left out', async () => {
  assert.equal(ownerOf(RECORD_MD), 'Record.md');
  assert.equal(ownerOf(RECORD_MD.replace('Record.md.app', 'Bloom.app')), 'Bloom', 'a copy from before the rename is named as it is on the Mac');
  assert.equal(ownerOf('/Users/me/dev/node_modules/videodb/bin/VideoDBCapture.app/Contents/MacOS/capture'), null, 'a development copy has no app around it');
  assert.equal(await recorderOwner({ own: MINE, list: async () => ['/usr/sbin/cfprefsd agent', MINE, RECORD_MD] }), 'Record.md');
  assert.equal(await recorderOwner({ own: MINE, list: async () => [MINE] }), null);
  assert.equal(await recorderOwner({ list: async () => { throw new Error('ps failed'); } }), null);
});

test('what the controls say names the app, or says it plainly', () => {
  assert.equal(busyText('Record.md'), 'Record.md is using the VideoDB recorder. Quit Record.md, then record.');
  assert.match(busyText(null), /^Another VideoDB recorder is already using the microphone\. Quit Record\.md, /);
});
