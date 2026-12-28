'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Words = require('../ui/delete-words');
const { whatIs } = require('../lib/delete-media');

const FILE = { page: true, video: true, sounds: false, links: true, session: true, file: true, late: false };
const MIXED = { ...FILE, sounds: true, file: false }, SOUND = { ...MIXED, video: false, late: true };
const lines = what => Object.fromEntries(Words.confirm('darwin', what).groups);
const LINKS = 'Recording and clip links you already shared may keep working';

test('the dialog says what is deleted and what stays, with this computer\'s own name for it', () => {
  for (const [platform, here] of [['darwin', 'this Mac'], ['win32', 'this computer'], ['linux', 'this computer']]) {
    assert.deepEqual(Words.confirm(platform, FILE), { title: 'Delete this call?', groups: [
      ['Deleted', ['The call page', 'The video, from your VideoDB account', `The meeting folder on ${here}`]],
      ['Stays', [LINKS, 'The live transcript in VideoDB']]] });
    assert.equal(Words.stopped('local', platform, FILE), `Page and video deleted. Some files are still on ${here}`);
  }
});

test('each line of the dialog is there only when it is true for the call', () => {
  const folder = 'The meeting folder on this Mac', stays = [LINKS, 'The live transcript in VideoDB, and maybe its sound'];
  assert.deepEqual(lines(MIXED), { Deleted: ['The call page', 'The video and its sound files, from your VideoDB account', folder], Stays: stays });
  assert.deepEqual(lines({ ...SOUND, late: false }), { Deleted: ['The call page', 'The sound recording, from your VideoDB account', folder], Stays: stays });
  // Its record names no video, and VideoDB is asked for one.
  assert.deepEqual(lines(SOUND), { Deleted: ['The call page', 'The sound recording and any video of this call, from your VideoDB account', folder], Stays: stays });
  assert.deepEqual(lines({ session: true, late: true }), { Deleted: ['Any video of this call, from your VideoDB account', folder], Stays: ['The live transcript in VideoDB, and maybe its sound'] });
  assert.deepEqual(lines({ ...FILE, page: false, links: false }), { Deleted: ['The video, from your VideoDB account', folder], Stays: ['The live transcript in VideoDB'] });
  assert.deepEqual(lines({ ...FILE, video: false }), { Deleted: ['The call page', folder], Stays: [LINKS, 'The live transcript in VideoDB'] }, 'links outlive the video');
  assert.deepEqual(lines({}), { Deleted: [folder] }, 'nothing was ever online');
});

test('what is left of a Delete that stopped, never said more surely than it is known', () => {
  const said = (step, what) => Words.stopped(step, 'darwin', what);
  const BARE = { page: true };
  assert.equal(said('untouched', FILE), 'Nothing deleted yet');
  assert.equal(said('unsure', FILE), 'Parts of this call may still be in VideoDB and on this Mac');
  assert.equal(said('page', MIXED), 'Page may be taken down. Video still in VideoDB');
  assert.equal(said('page', SOUND), 'Page may be taken down. Sound recording still in VideoDB');
  assert.equal(said('page', BARE), 'Page may be taken down');
  assert.equal(said('media', MIXED), 'Page taken down. Video may still be in VideoDB');
  assert.equal(said('media', { ...SOUND, page: false }), 'Sound recording may still be in VideoDB');
  assert.equal(said('local', SOUND), 'Page and sound recording deleted. Some files are still on this Mac');
  assert.equal(said('local', { ...FILE, page: false }), 'Video deleted. Some files are still on this Mac');
  assert.equal(said('local', BARE), 'Page deleted. Some files are still on this Mac');
  assert.equal(said('local', {}), 'Some files are still on this Mac');
});

test('what a call has is read from the ids in its record', () => {
  const NONE = { page: false, video: false, sounds: false, links: false, session: false, file: false, late: false };
  const file = { shared_page: { id: 'p' }, capture_session_id: 's', export: { status: 'ready', source: 'file', video_id: 'm-1', stream_url: 'https://stream.example/1' } };
  const tracks = [{ asset_id: 'z-1' }, { asset_id: 'z-2' }];
  assert.deepEqual(whatIs(file), FILE);
  assert.deepEqual(whatIs({ ...file, export: { ...file.export, source: 'mix', tracks } }), MIXED);
  assert.deepEqual(whatIs({ ...file, export: { ...file.export, source: 'mix', video_id: undefined, tracks } }), SOUND);
  assert.deepEqual(whatIs({}), NONE);
  for (const exp of [null, { status: 'failed', reason: 'timeout' }]) assert.deepEqual(whatIs({ capture_session_id: 's', export: exp }), { ...NONE, session: true, late: true });
  assert.equal(whatIs({ export: { status: 'failed', tracks } }).late, false, 'without a session nobody is asked');
  assert.deepEqual(whatIs({ clips: [{ stream_url: 'https://stream.example/2' }] }), { ...NONE, links: true });
  assert.deepEqual(whatIs({ capture_session_id: 's', capture_local: true, export: { status: 'failed' } }), { ...NONE, video: true, session: true, file: true });
  assert.equal(whatIs({ export: { status: 'failed', result: { video_id: 'm-1', tracks } } }).video, true, 'one that a failed second try has kept');
  for (const damaged of [{ tracks: 5 }, 'text', [], { result: 'text' }]) assert.equal(whatIs({ export: damaged }).video, false);
});

test('every reason the checks can give has a line, and none shows the reason itself', () => {
  const source = fs.readFileSync(path.join(__dirname, '../lib/delete-checks.js'), 'utf8');
  const reasons = [...source.slice(0, source.indexOf('*/')).matchAll(/^ \*   (\w+) {2,}\S/gm)].map(found => found[1]);
  assert.deepEqual(reasons, ['busy', 'other', 'waiting', 'drive', 'unmatched', 'signed_out', 'account', 'no_access', 'unavailable', 'files', 'gone', 'failed']);
  for (const reason of [...reasons, undefined, 'constructor', '/Users/name']) {
    const line = Words.refused(reason, 'darwin');
    assert.match(line, /^[A-Z].*\.$/);
    assert.ok(!line.includes('/Users'));
  }
  assert.deepEqual(reasons.filter(reason => Words.refused(reason) === Words.FAILED), ['gone', 'failed']);
  assert.equal(Words.refused('waiting', 'linux'), 'Part of this call’s recording is on this computer but not in VideoDB, so the call can’t be deleted.');
});

test('nothing says that everything is gone', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../ui/delete-words.js'), 'utf8'), /everywhere|permanent|for ever|forever/i);
});
