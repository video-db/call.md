'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/store');
const { MediaReceipt, revision } = require('../lib/media-job');
const Words = require('../ui/delete-words');
const { OWNER, READY, change, picture } = require('./delete-fixture.cjs');
const { A, HOST, status, until, ready, deleted, untouched } = require('./delete-app.cjs');

test('page, recording, files and row go in this order, and nothing speaks of the call any more', async t => {
  const x = await ready(t);
  const own = store.readJson(x.call.file('info.json'));
  store.writeJson(path.join(x.data, 'owed.json'), { [x.rec.owedKey(A, null, own)]: { event: true, at: Date.now() }, other: { event: true, at: Date.now() } });
  const receipt = new MediaReceipt(x.rec, revision(own));
  receipt.write({ status: 'ready' });
  store.writeJson(x.rec.paths.state, { last_meeting: { id: A, title: 'alpha' } });
  const follow = path.join(x.data, 'follow.json'), others = [{ dir: '/work/one', mode: 'always' }, { dir: '/work/two', mode: 'meeting', meeting_id: x.beta.id }];
  store.writeJson(follow, { entries: [{ dir: '/work/three', mode: 'meeting', meeting_id: A }, ...others] });
  const states = [];
  x.db.seen = () => states.push([x.entry().phase, x.entry().asked.length, x.entry().gone.length, fs.existsSync(x.tomb)]);
  x.db.answers.collection = id => ({ id });
  const seen = x.db.seen;
  x.db.seen = name => { if (['page', 'asset'].includes(name)) seen(); };
  const task = x.remove();
  await until(() => x.rec.deletes.running.has(A));
  assert.equal((await x.row()).deletion, 'deleting');
  assert.deepEqual(await task, { ok: true, accepted: true });
  assert.deepEqual(x.db.asked, ['page-1', 'm-video']);
  assert.deepEqual(states, [['online', 1, 0, true], ['online', 2, 1, true]], 'every intent is on the disk before its request');
  deleted(x);
  assert.deepEqual(Object.keys(store.readJson(path.join(x.data, 'owed.json'))), ['other']);
  assert.equal(fs.existsSync(receipt.file), false);
  assert.equal(store.readJson(x.rec.paths.state).last_meeting, null);
  assert.deepEqual(store.readJson(follow), { entries: others });
  assert.equal(await x.row(), undefined);
  assert.equal(x.rec.deletes.state(A), undefined);
});

test('a call that never was online needs no account and asks for nothing', async t => {
  const x = await ready(t, { info: { capture_session_id: null, collection_id: null, media_owner: undefined, page_owner: undefined, export: { status: 'failed', reason: 'no_session' } } });
  x.db.key = null;
  assert.deepEqual(await x.remove(), { ok: true, accepted: true });
  assert.deepEqual([x.db.asked, x.db.reads], [[], []]);
  deleted(x);
});

test('finished work is asked what it made, and that goes too', async t => {
  const x = await ready(t, { info: { export: { status: 'ready', source: 'mix', stream_url: 'https://s.example/1', tracks: [{ asset_id: 'a-one' }], save: { stage: 'video', job_url: 'https://j.example/1' } } } });
  assert.deepEqual(await x.remove(), { ok: true, accepted: true });
  assert.deepEqual(x.db.asked, ['a-one', 'm-late']);
});

for (const [what, answers, reason, prepare, info] of [
  ['another account is signed in', {}, 'account', x => { x.db.key = 'user-2:1'; }],
  ['nobody is signed in', {}, 'signed_out', x => { x.db.key = null; }],
  ['the collection is not found', { collection: () => { throw status(404); } }, 'failed'],
  ['the call\'s own account is signed in, and its collection is gone', { collection: () => { throw status(403); } }, 'unmatched'],
  ['the call names no account, and this one may not read the collection', { collection: () => { throw status(403); } }, 'no_access', null, { media_owner: undefined }],
  ['VideoDB doesn\'t know the key any more', { collection: () => { throw status(401); } }, 'no_access'],
  ['VideoDB has an error', { collection: () => { throw status(500); } }, 'failed'],
  ['another collection answers', { collection: () => ({ id: 'c-2' }) }, 'unmatched'],
  ['VideoDB does not answer', { collection: () => new Promise(() => {}) }, 'failed', x => { x.rec.t.deleteRequestMs = 50; }],
  ['there is no internet', { collection: () => { throw new Error('fetch failed'); } }, 'failed'],
  ['the account changes while VideoDB is asked', {}, 'no_access', x => { x.db.answers.collection = id => { x.db.key = 'user-2:1'; return { id }; }; }],
  ['the call is being worked on', {}, 'busy', x => { x.rec.summaryJobs.set(A, {}); }],
  ['a recording runs', {}, 'busy', x => { x.writes.recordingStarts(); }],
  ['another call names the same recording', {}, 'failed', x => { change(x.beta, { export: { ...READY } }); }],
]) test('refused, and nothing changes: ' + what, async t => {
  const x = await ready(t, info && { info: { shared_page: { id: 'page-1' }, ...info } });
  Object.assign(x.db.answers, answers);
  prepare?.(x);
  assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason });
  untouched(x);
  assert.equal((await x.row()).deletion, undefined);
});

test('a click on a call that another one has replaced deletes neither', async t => {
  const x = await ready(t), proof = (await x.row()).deleteProof;
  fs.renameSync(x.call.dir, path.join(x.data, 'kept'));
  fs.cpSync(path.join(x.data, 'kept'), x.call.dir, { recursive: true });
  const was = picture(x.call.dir);
  assert.equal((await x.rec.deletes.start(A, { confirmed: true, proof })).accepted, false);
  assert.equal((await x.rec.deletes.start(A, { confirmed: true })).accepted, false, 'without a row');
  assert.equal((await x.rec.deletes.start(A, { proof })).accepted, false, 'without the confirmation');
  assert.deepEqual(picture(x.call.dir), was);
  assert.deepEqual(x.db.asked, []);
});

test('a call that names no account has to be the one its session names', async t => {
  const info = { media_owner: undefined, page_owner: undefined };
  for (const [data, ok] of [[{ exportedVideoId: 'm-video' }, true], [{ exportedVideoId: 'm-other' }, false], [{}, false], [{ exportedVideoId: 'm-video', id: 'other' }, false]]) {
    const x = await ready(t, { info });
    x.db.answers.session = () => ({ success: true, data: { id: 'cap-' + A, collectionId: 'c-1', ...data } });
    assert.equal((await x.remove()).ok, ok);
    if (ok) deleted(x);
    else untouched(x);
  }
});

test('a call that was mixed from its sound files and names no account can\'t be matched, with a saved video or without', async t => {
  const tracks = [{ asset_id: 'z-1' }, { asset_id: 'z-2' }];
  for (const video of [undefined, 'm-video']) {
    const x = await ready(t, { info: { media_owner: undefined, page_owner: undefined, export: { ...READY, source: 'mix', video_id: video, tracks } } });
    x.db.answers.session = () => ({ success: true, data: { id: 'cap-' + A, collectionId: 'c-1', exportedVideoId: null } });
    assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'unmatched' });
    untouched(x);
  }
});

/** The session of the call as VideoDB describes it. */
const session = video => () => ({ success: true, data: { id: 'cap-' + A, collectionId: 'c-1', exportedVideoId: video } });
const TRACKS = [{ asset_id: 'z-1' }, { asset_id: 'z-2' }];
const LATE = [['it took too long', { status: 'failed', reason: 'timeout' }, []], ['it failed', { status: 'failed', reason: 'failed' }, []],
  ['nobody could ask', { status: 'failed', reason: 'status_unavailable' }, []], ['none was asked for', null, []],
  ['it was mixed from its sound files', { status: 'ready', source: 'mix', video_id: 'm-video', tracks: TRACKS }, ['m-video', 'z-1', 'z-2']],
  ['only its sound files are named', { status: 'ready', source: 'mix', tracks: TRACKS }, ['z-1', 'z-2']]];
for (const [what, exp, named] of LATE) test('a video that the record doesn\'t name goes too: ' + what, async t => {
  const x = await ready(t, { info: { export: exp } });
  x.db.answers.session = session('m-late');
  assert.equal((await x.row()).deletes.late, !named.includes('m-video'), 'the dialog says so');
  assert.deepEqual(await x.remove(), { ok: true, accepted: true });
  assert.deepEqual(x.db.asked, [...named, 'm-late']);
  deleted(x);

  const none = await ready(t, { info: { export: exp } });
  assert.deepEqual(await none.remove(), { ok: true, accepted: true }, 'VideoDB made none');
  assert.deepEqual(none.db.asked, named);
  deleted(none);
});

test('every call with a session needs a clear answer about its video, else nothing changes', async t => {
  const wrong = { success: true, data: { id: 'other', collectionId: 'c-1', exportedVideoId: 'm-late' } };
  for (const [answer, reason] of [[() => { throw status(404); }, 'unmatched'], [() => wrong, 'unmatched'], [() => undefined, 'unmatched'], [() => { throw status(500); }, 'failed'],
    [() => { throw status(401); }, 'no_access'], [() => new Promise(() => {}), 'failed']]) {
    for (const exp of [READY, { status: 'failed', reason: 'timeout' }]) {
      const x = await ready(t, { info: { export: exp } });
      x.rec.t.deleteRequestMs = 300;
      x.db.answers.session = answer;
      assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason }, String(answer));
      untouched(x);
    }
  }
});

test('while VideoDB is still making the video nothing is deleted, and any other state of it changes nothing', async t => {
  const timeout = { export: { status: 'failed', reason: 'timeout' } }, file = { capture_local: true, export: { status: 'failed', source: 'file', reason: 'delivery_failed' } };
  const refused = reason => ({ ok: false, accepted: false, reason }), gone = { ok: true, accepted: true };
  for (const [info, exportStatus, video, reply] of [[timeout, 'exporting', null, refused('busy')], [file, 'exporting', null, refused('busy')], [timeout, 'exporting', 'm-late', gone],
    [timeout, 'failed', null, gone], [file, 'failed', null, refused('other')]]) {
    const x = await ready(t, { info });
    x.db.answers.session = () => { const { data } = session(video)(); return { success: true, data: { ...data, exportStatus } }; };
    assert.deepEqual(await x.remove(), reply, JSON.stringify([exportStatus, video, info]));
    if (reply.ok) deleted(x);
    else untouched(x);
  }
});

test('a late video that another call names is not deleted', async t => {
  const x = await ready(t, { info: { export: { status: 'failed', reason: 'timeout' } } });
  x.db.answers.session = session('m-beta');
  assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'failed' });
  untouched(x);
});

test('a file without a session can\'t be matched, whatever else is named', async t => {
  const x = await ready(t, { info: { capture_session_id: null, capture_local: true, export: { status: 'failed', tracks: TRACKS } } });
  assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'unmatched' });
  untouched(x);
});

test('what is said of a Delete that stopped follows what VideoDB named, at each step', async t => {
  const x = await ready(t, { info: { shared_page: { id: 'page-1' }, export: { status: 'ready', source: 'mix', tracks: TRACKS } } });
  const said = async () => { const { deletion, deletes } = await x.row(); return Words.stopped(deletion, 'darwin', deletes); };
  x.db.answers.session = session('m-late');
  x.db.answers.page = () => new Response(null, { status: 503 });
  assert.equal((await x.remove()).ok, false);
  assert.equal(await said(), 'Page may be taken down. Video still in VideoDB');
  delete x.db.answers.page;
  x.db.answers.asset = () => { throw status(500); };
  assert.equal((await x.again()).ok, false);
  assert.equal(await said(), 'Page taken down. Video may still be in VideoDB');
  delete x.db.answers.asset;
  const step = x.rec.deletes.step;
  x.rec.deletes.step = function (name, ...rest) { if (name === 'deleteFiles') throw status(500); return step.call(this, name, ...rest); };
  assert.equal((await x.again()).ok, false);
  assert.equal(await said(), 'Page and video deleted. Some files are still on this Mac');
  x.rec.deletes.step = step;
  assert.equal((await x.again()).ok, true);
  deleted(x);
});

test('a recording that was sent as a file: its session names the video, and nothing of it waits on this computer', async t => {
  const info = { capture_local: true, export: { status: 'failed', source: 'file', reason: 'delivery_failed' } };
  for (const [files, video, reply] of [[0, 'm-file', { ok: true, accepted: true }], [1, 'm-file', { ok: false, accepted: false, reason: 'waiting' }],
    [null, 'm-file', { ok: false, accepted: false, reason: 'busy' }], [0, null, { ok: false, accepted: false, reason: 'other' }]]) {
    const x = await ready(t, { info });
    x.db.answers.session = () => ({ success: true, data: { id: 'cap-' + A, collectionId: 'c-1', userId: OWNER, exportedVideoId: video } });
    x.rec.delivery.undelivered = async () => files;
    assert.deepEqual(await x.remove(), reply);
    if (reply.ok) assert.deepEqual(x.db.asked, ['m-file']);
    else untouched(x);
  }
});

test('the capture program is asked for every call that was sent as a file, also one whose video is named', async t => {
  const mixed = { status: 'ready', source: 'mix', video_id: 'm-video', tracks: [{ asset_id: 'z-1' }] };
  for (const [exp, files, reason] of [[READY, 1, 'waiting'], [READY, null, 'busy'], [READY, 0], [{ ...mixed, resume: { source: 'file', status: 'failed' } }, 1, 'waiting'], [mixed, null]]) {
    const x = await ready(t, { info: { export: exp } }), asked = [];
    x.rec.delivery.undelivered = async session => { asked.push(session); return files; };
    assert.deepEqual(await x.remove(), reason ? { ok: false, accepted: false, reason } : { ok: true, accepted: true });
    assert.deepEqual(asked, exp === mixed ? [] : ['cap-' + A]);
    if (reason) untouched(x);
    else deleted(x);
  }
});

test('the page fails: the row says so, and only Try again or the network goes on', async t => {
  const x = await ready(t, { info: { shared_page: { id: 'page-1' }, attendees: ['Sam', { email: 'priya@example.com' }] } });
  const was = await x.row();
  x.db.answers.page = () => new Response(null, { status: 503 });
  assert.deepEqual(await x.remove(), { ok: false, accepted: true });
  const row = await x.row();
  assert.deepEqual([row.deletion, row.title, row.hasPage], ['page', 'alpha', undefined]);
  assert.deepEqual(row.people, ['Sam', 'priya@example.com']);
  for (const name of ['people', 'startedAt', 'durationSec', 'app', 'deletes']) assert.deepEqual(row[name], was[name], name + ' stays as it was');
  const detail = x.rec.deletes.detail(A);
  assert.equal(detail.readOnly, true);
  assert.ok(detail.segments.length || detail.transcript);
  assert.equal((await x.rec.deletes.start(A, { proof: 'other' })).accepted, false);
  assert.equal(fs.existsSync(x.tomb), true);
  delete x.db.answers.page;
  assert.deepEqual(await x.again(), { ok: true, accepted: true });
  assert.deepEqual(x.db.asked, ['page-1', 'page-1', 'm-video']);
  deleted(x);
});

test('a call that is aside and can\'t be put back now stays in the list, and Try again puts it back', async t => {
  const x = await ready(t), run = x.writes.run;
  x.writes.run = async (name, job) => {
    const answer = await run.call(x.writes, name, job);
    return name === 'deleteAside' ? { pending: true, entry: answer.entry } : answer;
  };
  assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'busy' });
  assert.equal((await x.row()).deletion, 'untouched');
  await x.again();
  assert.equal((await x.row()).deletion, undefined);
  assert.equal(fs.existsSync(x.call.file('info.json')), true);
  assert.deepEqual([x.db.asked, x.left()], [[], []]);
});

test('a recording that is gone already counts, after its collection answered', async t => {
  const x = await ready(t);
  x.db.answers.asset = () => { throw status(404); };
  assert.equal((await x.remove()).ok, true);
  deleted(x);
});

test('only an exact answer about the recording counts as deleted', async t => {
  for (const [name, code] of [['collection', 404], ['collection', 403], ['asset', 401], ['asset', 403], ['asset', 500]]) {
    const x = await ready(t);
    x.db.answers.page = () => { x.db.answers[name] = () => { throw status(code); }; return HOST(); };
    assert.deepEqual(await x.remove(), { ok: false, accepted: true }, name + code);
    assert.equal((await x.row()).deletion, 'media');
    assert.deepEqual(x.entry().gone, ['page']);
    assert.equal(fs.existsSync(path.join(x.tomb, 'info.json')), true);
  }
});

test('no request goes out for another account, wherever it changes', async t => {
  const tracks = { export: { ...READY, tracks: [{ asset_id: 'a-one' }] } };
  for (const after of ['page', 'asset']) {
    const x = await ready(t, { info: { shared_page: { id: 'page-1' }, ...tracks } });
    x.db.answers[after] = () => { x.db.key = 'user-2:1'; return after === 'page' ? HOST() : undefined; };
    assert.equal((await x.remove()).ok, false);
    assert.equal(x.db.asked.length, after === 'page' ? 1 : 2);
    assert.equal((await x.again()).ok, false);
    assert.equal(x.db.asked.length, after === 'page' ? 1 : 2, 'and none for Try again');
    x.db.key = OWNER + ':1';
    delete x.db.answers[after];
    assert.equal((await x.again()).ok, true);
    deleted(x);
  }
});

test('the account that changes before the first request puts the call back', async t => {
  const x = await ready(t);
  const real = x.rec.deletes.step.bind(x.rec.deletes);
  x.rec.deletes.step = async (name, ...rest) => {
    const answer = await real(name, ...rest);
    if (name === 'deleteAside') x.db.key = 'user-2:1';
    return answer;
  };
  assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'no_access' });
  assert.deepEqual([fs.existsSync(x.call.dir), fs.existsSync(x.tomb), x.left(), x.db.asked], [true, false, [], []]);
});
