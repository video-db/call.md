'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Words = require('../ui/delete-words');

test('the dialog says what is deleted and what stays, with this computer\'s own name for it', () => {
  for (const [platform, here] of [['darwin', 'this Mac'], ['win32', 'this computer'], ['linux', 'this computer']]) {
    assert.deepEqual(Words.confirm(platform), { title: 'Delete this call?', detail: 'This deletes its recording, page and notes.', lines: [
      'The call page is taken down', 'Video and audio are deleted from your VideoDB account', `The meeting folder on ${here} is deleted`, 'The live transcript’s text stays in VideoDB'] });
  }
});

test('every reason the checks can give has a line, and none shows the reason itself', () => {
  const source = fs.readFileSync(path.join(__dirname, '../lib/delete-checks.js'), 'utf8');
  const reasons = [...source.slice(0, source.indexOf('*/')).matchAll(/^ \*   (\w+) {2,}\S/gm)].map(found => found[1]);
  assert.deepEqual(reasons, ['busy', 'other', 'drive', 'unmatched', 'account', 'unavailable', 'files', 'gone', 'failed']);
  for (const reason of [...reasons, 'restart', undefined, 'constructor', '/Users/name']) {
    const line = Words.refused(reason, 'darwin');
    assert.match(line, /^[A-Z].*\.$/);
    assert.ok(!line.includes('/Users'));
  }
  assert.equal(Words.refused('account'), Words.FAILED);
  assert.equal(Words.refused('restart', 'darwin'), 'Delete isn’t available. Restart your Mac.');
  assert.equal(Words.refused('restart', 'win32'), 'Delete isn’t available. Restart your computer.');
});
