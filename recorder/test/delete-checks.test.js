'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Checks = require('../lib/delete-checks');
const { matches, lasting, WRITTEN } = require('../lib/delete-files');
const { madeFor } = require('../lib/delete-media');
const Gate = require('../lib/meeting-guard');
const L = require('../lib/meeting-lock');
const { DeleteDisk } = require('../lib/delete-disk');
const F = require('../lib/call-files');
const { tryNow, record, line, jobOf, other } = require('./call-fixture.cjs');
const { OWNER, READY, setup, finished, change, rested, picture } = require('./delete-fixture.cjs');

const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta';
const MIN = 60_000, HOUR = 60 * MIN;

async function ready() {
  const at = setup();
  await Checks.prepare(at.data);
  return at;
}
const ask = (at, call, more = {}, tools = {}) => Checks.check({ id: call.id, account: OWNER, ...more }, { ...at.tools, ...tools });
/** Refused for this reason, with everything as it was. */
function refuses(at, call, reason, { job = {}, tools = {}, message } = {}) {
  const before = [picture(at.root), picture(at.data)];
  const answer = ask(at, call, job, tools);
  assert.equal(answer.refused, reason, message ?? answer.why);
  assert.ok(!answer.why.includes(call.id));
  assert.deepEqual([picture(at.root), picture(at.data)], before, message);
}

test('a finished call may be deleted, and the answer says exactly what that removes', async () => {
  const at = await ready();
  const call = finished(A, { info: { shared_page: { id: 'page-1' } } });
  const before = picture(at.root);
  const answer = ask(at, call);
  assert.equal(answer.refused, undefined, answer.why);
  assert.deepEqual(answer.files.map(([name]) => name).sort(), fs.readdirSync(call.dir).sort());
  assert.deepEqual([answer.owner, answer.confirm, answer.page, answer.assets, answer.jobs, answer.file, answer.left],
    [OWNER, false, 'page-1', ['m-video'], [], false, []]);
  assert.equal(answer.folder, lasting(Gate.fingerprint(call.dir)));
  assert.ok(matches(call.dir, answer.files));
  assert.deepEqual(picture(at.root), before);
  JSON.parse(JSON.stringify(answer)); // goes to the main thread and into the journal
});

test('a call that is live, stopping, processing or being recovered is busy', async () => {
  const at = await ready();
  refuses(at, record(A), 'busy');
  const call = finished(B);
  for (const info of [{ status: 'recording' }, { ended_at: null }, { export: { status: 'pending' } }, { export: { status: 'starting' } }, { status: 'processing', export: null },
    { media_pending: 'x' }]) {
    change(call, { status: 'ready', ended_at: '2026-01-01T10:11:00.000Z', export: READY, media_pending: undefined, ...info });
    rested(call.dir, 5 * HOUR);
    refuses(at, call, 'busy', { message: JSON.stringify(info) });
  }
});

test('requests nobody knows the end of hold up a Delete', async () => {
  const at = await ready();
  const call = finished(A), now = Date.now();
  const hour = ago => new Date(now - ago * HOUR).toISOString();
  for (const [info, reason] of [
    [{ page_pending: { post_in_flight: true, post_id: 'p' } }, 'busy'], [{ page_pending: { status: 'uncertain' } }, 'busy'], [{ page_pending: { patch_id: 'p' } }, 'busy'],
    [{ page_pending: {} }], [{ page_pending: undefined, label_attempts: { [READY.video_id]: { at: hour(100) } } }, 'busy'],
    [{ label_attempts: { 'm-before': { at: hour(1) } } }], [{ label_attempts: 'x' }, 'busy'], [{ label_attempts: {} }],
    [{ direct_clip_attempts: { one: { at: hour(23) } } }, 'busy'], [{ direct_clip_attempts: { one: { at: hour(25) } } }], [{ direct_clip_attempts: { one: {} } }, 'busy'],
    [{ direct_clip_attempts: 'x' }, 'busy'], [{ direct_clip_attempts: undefined, clips: [{ status: 'rendering' }] }, 'busy'], [{ clips: [{ stream_url: 'x' }] }],
    [{ clip_attempts: { k: { id: 'x' } } }, 'busy'], [{ clip_attempts: { k: { id: 'x', rejected: true } } }], [{ clip_receipts: { k: { attempt: 'x' } } }, 'busy'],
  ]) {
    change(call, info);
    rested(call.dir, 5 * HOUR);
    if (reason) refuses(at, call, reason, { message: JSON.stringify(info) });
    else assert.equal(ask(at, call).refused, undefined, JSON.stringify(info));
  }
});

test('a Delete that is under way, here or anywhere, holds up another', async () => {
  const at = await ready();
  const call = finished(A);
  const { files, folder } = ask(at, call);
  const marker = path.join(call.dir, Gate.MARKER);
  fs.writeFileSync(marker, '');
  refuses(at, call, 'busy');
  fs.unlinkSync(marker);
  fs.mkdirSync(Gate.tombstonePath(A));
  refuses(at, call, 'busy');
  fs.rmdirSync(Gate.tombstonePath(A));
  at.journal.begin({ id: A, root: 'r', folder, session: null, started: null, collection: null, owner: null, page: null, assets: [], files, row: {} });
  refuses(at, call, 'busy');
});

test('a call another process holds is busy', async () => {
  const at = await ready();
  const call = finished(A);
  const gate = path.join(at.root, '.callmd-lock-' + Gate.digest(A));
  fs.mkdirSync(gate);
  const holder = L.token().split('.'); // host, boot, process, its start (0: not known), launch, ...
  [holder[2], holder[3], holder[4]] = [process.ppid, '0', '0123456789ab'];
  fs.writeFileSync(path.join(gate, holder.join('.')), '');
  assert.equal(ask(at, call).refused, 'busy');
  assert.equal(fs.existsSync(gate), true);
});

test('any claim refuses, dead or not, and one of another computer says so', async () => {
  const at = await ready();
  const call = finished(A), claim = path.join(call.dir, Gate.RECORDING);
  const said = owner => { fs.writeFileSync(claim, JSON.stringify({ owner, id: A })); rested(call.dir, 5 * HOUR); };
  said(L.token());
  refuses(at, call, 'busy');
  said('0123456789ab.0123456789ab.4242.0.0123456789ab.0.0123456789ab.0123456789ab.' + randomUUID());
  refuses(at, call, 'other');
  fs.writeFileSync(claim, '{"owner":');
  rested(call.dir, 5 * HOUR);
  refuses(at, call, 'busy');
  const dead = other('console.log(require("./meeting-lock").token())').stdout.trim();
  await L.investigate(dead);
  said(dead);
  refuses(at, call, 'busy'); // the next launch removes it
});

test('somebody else\'s call has to rest: its log for 4 hours, its other files for 10 minutes', async () => {
  const at = await ready();
  const call = finished(A, { info: { made_by: undefined } }), now = Date.now() + 5 * HOUR; // nobody can set the time of a file's last change
  const asked = (more = {}) => Checks.check({ id: A, account: OWNER }, { ...at.tools, now, ...more });
  const touch = (name, ago) => fs.utimesSync(call.file(name), new Date(now - ago), new Date(now - ago));
  for (const [name, ago, reason] of [['events.jsonl', 4 * HOUR - MIN, 'busy'], ['events.jsonl', 4 * HOUR + MIN], ['info.json', 9 * MIN, 'busy'], ['info.json', 11 * MIN],
    ['summary.md', 0, 'busy'], ['summary.md', -HOUR, 'busy'], ['summary.md', 11 * MIN], ['events.jsonl', -24 * 365 * HOUR, 'busy']]) {
    touch(name, ago);
    assert.equal(asked().refused, reason, `${name} ${ago / MIN} min`);
  }
  // Content of long ago that got here just now, as a synced folder does it.
  rested(call.dir, 5 * HOUR);
  const said = now => { const { refused, why } = asked({ now }); return refused && why; };
  assert.equal(said(Date.now() + 9 * MIN), 'changed lately');
  assert.equal(said(Date.now() + 11 * MIN), undefined);
});

/** A launch finishes a call that Stop never did. */
const recover = () => F.step('recover', { ...jobOf(A), exported: { status: 'pending' }, page: true });
const settle = call => change(call, { status: 'ready', export: READY, media_owner: OWNER, page_owner: OWNER, page_pending: undefined, index_pending: undefined });

test('a call that a launch finished gets no mark from it, so it has to rest from the last line of its log', async () => {
  const at = await ready();
  const call = record(A);
  fs.unlinkSync(path.join(call.dir, Gate.RECORDING)); // up to 2.2.0 there was none
  rested(call.dir, 5 * HOUR);
  assert.equal(recover().info.status, 'processing');
  assert.match(call.text('events.jsonl'), /"reason":"interrupted"/);
  assert.equal(call.read().made_by, undefined);
  settle(call);
  const now = Date.now() + 5 * HOUR; // nobody can set the time of a file's last change
  const asked = ago => {
    fs.utimesSync(call.file('events.jsonl'), new Date(now - ago), new Date(now - ago));
    return Checks.check({ id: A, account: OWNER }, { ...at.tools, now }).refused;
  };
  assert.equal(asked(4 * HOUR - MIN), 'busy');
  assert.equal(asked(4 * HOUR + MIN), undefined);
  fs.appendFileSync(call.file('events.jsonl'), JSON.stringify(line(30, 'me', 'One more line, from the computer that still records.')) + '\n');
  assert.equal(Checks.check({ id: A, account: OWNER }, { ...at.tools, now: Date.now() + 4 * HOUR - MIN }).refused, 'busy');
  assert.equal(Checks.check({ id: A, account: OWNER }, { ...at.tools, now: Date.now() + 4 * HOUR + MIN }).refused, undefined);
  change(call, { made_by: Checks.ownMark() });
  assert.equal(ask(at, call).refused, undefined, 'with the mark of this profile there is no waiting');
});

test('after a crash the claim refuses until a launch has cleared it', async () => {
  const at = await ready();
  const call = record(A, { info: { made_by: Checks.ownMark() } }), file = call.file(Gate.RECORDING), claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  const parts = claim.owner.split('.');
  parts[4] = 'e'.repeat(12); // another run of our own process id
  const left = JSON.stringify({ ...claim, owner: parts.join('.') });
  fs.writeFileSync(file, left);
  recover();
  settle(call);
  fs.writeFileSync(file, left); // the crash came before the claim went
  refuses(at, call, 'busy');
  assert.equal(recover().already, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(ask(at, call).refused, undefined);
});

test('another computer\'s claim on a finished call is a leftover for the launch, and refuses until then', async () => {
  // The record is saved as finished before its claim goes, so a claim beside a finished record holds nothing any more.
  const at = await ready();
  const call = finished(A), claim = call.file(Gate.RECORDING);
  fs.writeFileSync(claim, JSON.stringify({ owner: '0123456789ab.0123456789ab.4242.0.0123456789ab.0.0123456789ab.0123456789ab.' + randomUUID(), id: A }));
  refuses(at, call, 'other');
  assert.equal(recover().already, true);
  assert.equal(fs.existsSync(claim), false);
  assert.equal(ask(at, call).refused, undefined);
});

test('its own call doesn\'t have to rest, and the mark allows nothing else', async t => {
  const at = await ready();
  const call = finished(A, { ago: 0, info: { made_by: undefined } });
  refuses(at, call, 'busy');
  t.mock.method(L, 'holder', () => ({ profile: '0123456789ab', folder: 'ba9876543210' }));
  assert.equal(Checks.ownMark(), '0123456789ab.ba9876543210');
  change(call, { made_by: '0123456789ab.000000000000' }); // the same path on another computer
  refuses(at, call, 'busy');
  change(call, { made_by: Checks.ownMark() });
  assert.equal(ask(at, call).refused, undefined);
  refuses(at, call, 'account', { job: { account: 'user-2' } });
  change(call, { export: { status: 'pending' } });
  refuses(at, call, 'busy');
  L.holder.mock.restore();
  t.mock.method(L, 'holder', () => ({ profile: '0123456789ab', folder: '0' }));
  assert.equal(Checks.ownMark(), null, 'a profile that can\'t be told from another one has no mark');
});

test('the account has to be the call\'s, or VideoDB has to confirm the session', async () => {
  const at = await ready();
  const call = finished(A, { info: { shared_page: { id: 'page-1' } } });
  const now = fields => { change(call, fields); rested(call.dir, 5 * HOUR); };
  refuses(at, call, 'signed_out', { job: { account: null } });
  refuses(at, call, 'account', { job: { account: 'user-2' } });
  now({ page_owner: 'user-2' });
  refuses(at, call, 'account');
  now({ page_owner: OWNER, media_owner: undefined });
  assert.deepEqual([ask(at, call).owner, ask(at, call).confirm], [OWNER, true]);
  now({ collection_id: null });
  refuses(at, call, 'unmatched');
  now({ collection_id: 'c-1', capture_session_id: null });
  refuses(at, call, 'unmatched');
  // Nothing online and never a session: no account is needed.
  now({ export: { status: 'failed', reason: 'no_session' }, shared_page: undefined });
  const answer = ask(at, call, { account: null });
  assert.deepEqual([answer.refused, answer.owner, answer.confirm], [undefined, null, false]);
  // One that speaks of a file or a page and doesn't name it isn't that.
  const page = { page_creation: { post_id: 'post-1', at: new Date(Date.now() - 48 * HOUR).toISOString() } };
  for (const [fields, reason] of [[{ capture_local: true }, 'unmatched'], [{ capture_local: undefined, ...page }, 'unmatched'], [{ page_removed: true }, undefined]]) {
    now(fields);
    assert.equal(ask(at, call, { account: null }).refused, reason, JSON.stringify(fields));
  }
});

test('a record that doesn\'t name what was made is refused, never read as nothing', async () => {
  const at = await ready();
  const call = finished(A);
  for (const exp of [{ status: 'failed', reason: 'mix_failed' }, { status: 'failed', source: 'mix', reason: 'no_audio' }, { status: 'failed', media_unknown: true },
    { status: 'failed', save: { reason: 'timeout' } }, { ...READY, video_id: '../other' }, { status: 'failed', tracks: [{ state: 'pending' }] },
    { status: 'ready', resume: { status: 'failed', media_unknown: true } }, { status: 'failed', render: { job_url: 'http://not-secure.example/1' } }]) {
    change(call, { export: exp });
    rested(call.dir, 5 * HOUR);
    refuses(at, call, 'unmatched', { message: JSON.stringify(exp) });
  }
});

test('everything that was made is named: files of both sides, a second video, finished and lost work', () => {
  const url = n => 'https://api.example/job/' + n;
  assert.deepEqual(madeFor({ export: { status: 'ready', source: 'mix', video_id: 'm-1', tracks: [{ asset_id: 'z-1' }, { asset_id: 'z-2' }], render: { job_url: url(1) },
    resume: { tracks: [{ asset_id: 'z-1' }, { job_url: url(2) }] } }, label: { video_id: 'm-2' } }),
  { assets: ['m-1', 'z-1', 'z-2', 'm-2'], jobs: [{ kind: 'render', url: url(1) }, { kind: 'export', url: url(2) }], sent: false, file: false });
  assert.deepEqual(madeFor({ export: { status: 'failed', save: { reason: 'timeout', job_url: url(3) } } }), { assets: [], jobs: [{ kind: 'upload', url: url(3) }], sent: false, file: false });
  assert.deepEqual(madeFor({ export: null }), { assets: [], jobs: [], sent: false, file: false });
  for (const info of [{ capture_local: true, export: { status: 'failed' } }, { export: { status: 'failed', source: 'file', reason: 'file_missing' } }]) assert.equal(madeFor(info).file, true);
  for (const info of [{ capture_local: true, export: READY }, { export: READY }]) assert.deepEqual([madeFor(info).sent, madeFor(info).file], [true, false]);
});

test('leftovers of a crash are told from everything else', async () => {
  const at = await ready();
  const call = finished(A);
  const put = (name, folder, inside, ago = 5 * HOUR) => {
    const to = path.join(call.dir, name);
    if (folder) { fs.mkdirSync(to); if (inside) fs.mkdirSync(path.join(to, inside)); }
    else fs.writeFileSync(to, 'words of the call');
    if (inside) rested(to, ago);
    rested(call.dir, ago);
    return () => fs.rmSync(to, { recursive: true });
  };
  const dead = other('console.log(process.pid)').stdout.trim() + '-' + randomUUID();
  const live = process.pid + '-' + randomUUID();
  for (const [args, reason] of [
    [['.callmd-save-' + Gate.digest(A) + '-' + randomUUID()]], [['.callmd-' + randomUUID() + '.tmp']], [['.page-post.lock', true, dead]], [['.page-ack.lock', true]],
    [['.page-post.lock', true, live], 'busy'], [['.page-post.lock', true, 'other'], 'busy'], [['.page-post.lock', true, live, 25 * HOUR]],
    [['.page-post.lock', true, dead, 9 * MIN], 'busy'], [['.page-ack.lock', true, '', 9 * MIN], 'busy'], [['.page-ack.lock', true, dead, 11 * MIN]],
    [['.callmd-save-' + Gate.digest(B) + '-' + randomUUID()], 'failed'], [['.callmd-something'], 'failed'], [['pictures', true], 'failed'], [['.page-other.lock', true], 'failed'],
  ]) {
    const remove = put(...args);
    if (reason) refuses(at, call, reason, { message: args[0] });
    else {
      const answer = ask(at, call);
      assert.deepEqual([answer.refused, answer.left], [undefined, [...(args[2] ? [args[0] + '/' + args[2]] : []), args[0]]], args[0] + ' ' + answer.why);
      assert.ok(!answer.files.some(([name]) => name === args[0]));
    }
    remove();
  }
  fs.linkSync(call.file('metrics.md'), path.join(at.data, 'second'));
  refuses(at, call, 'failed');
});

test('the person\'s own file in the folder is refused, and what the system puts there is not looked at', async () => {
  const at = await ready();
  const call = finished(A);
  for (const name of ['.DS_Store', 'Thumbs.db', 'desktop.ini']) fs.writeFileSync(call.file(name), 'now');
  const answer = ask(at, call);
  assert.equal(answer.refused, undefined, answer.why);
  assert.ok(!answer.files.some(([name]) => /DS_Store|Thumbs|desktop/.test(name)));
  assert.equal(matches(call.dir, answer.files), true);
  for (const name of ['notes.txt', 'info.json.bak', '.hidden']) {
    fs.writeFileSync(call.file(name), 'mine');
    refuses(at, call, 'files', { message: name });
    fs.unlinkSync(call.file(name));
  }
  fs.rmSync(call.file('.DS_Store'));
  fs.symlinkSync(at.data, call.file('.DS_Store'));
  refuses(at, call, 'failed');
});

test('every file name the app uses is known: one it writes in a call, or one it keeps elsewhere', () => {
  const ELSEWHERE = new Set(['CHANGELOG.md', 'Call.md', 'README.md', 'README.txt', 'SKILL.md', 'amplitude.json', 'answer-schema.json', 'answer.json', 'app.html', 'boot.log',
    'call.md', 'callmd.json', 'card.html', 'codex-entry.json', 'current.json', 'dev-servers.json', 'disk-module.json', 'failures.json', 'follow.json', 'index-pending.json',
    'index.md', 'install.log', 'installed_plugins.json', 'latest-linux.json', 'latest-mac.json', 'latest-win.json', 'launch.json', 'left-recording.json', 'local-mcp.json',
    'manifest.json', 'owed.json', 'package.json', 'plugin.json', 'private-page-notice.json', 'queue.json', 'quit.json', 'recorder.json', 'recorder.log', 'relay.json',
    'release.json', 'reminders.json', 'report.json', 'settings.html', 'settings.json', 'sidepanel.html', 'state.json', 'upcoming-input.json', 'upcoming.json', 'widget.html']);
  const root = path.join(__dirname, '..'), used = new Map();
  const files = [...fs.readdirSync(root).filter(name => name.endsWith('.js')), ...fs.readdirSync(path.join(root, 'lib'), { recursive: true }).filter(name => name.endsWith('.js')).map(name => path.join('lib', name))];
  for (const file of files) for (const [, name] of fs.readFileSync(path.join(root, file), 'utf8').matchAll(/['"`/]([.\w-]+\.(?:jsonl?|md|html|txt|log))['"`]/g)) used.set(name, file);
  assert.ok(used.size > 50, 'the names are found');
  for (const [name, file] of used) {
    // A new name in a call's folder belongs in WRITTEN (delete-files.js), else Delete takes that file for the person's own and refuses.
    assert.ok(WRITTEN.has(name) !== ELSEWHERE.has(name), `${name} in ${file}: say where it is written`);
  }
});

test('an unfinished save of this process holds up a Delete', async () => {
  const at = await ready();
  const call = finished(A);
  for (const name of ['.callmd-' + randomUUID() + '.tmp', '.callmd-save-' + Gate.digest(A) + '-' + randomUUID()]) {
    rested(call.dir, 5 * HOUR);
    fs.writeFileSync(call.file(name), '');
    refuses(at, call, 'busy');
    fs.unlinkSync(call.file(name));
  }
});

test('the drives: FAT and network drives, an unknown one, and a disk module that is missing or stopped', async () => {
  const at = await ready();
  const call = finished(A);
  const native = at.disk.native;
  const says = code => ({ tools: { disk: new DeleteDisk({ ...native, verifyVolume() { throw Object.assign(new Error('x'), { code }); } }) } });
  refuses(at, call, 'drive', says('ENOTSUP'));
  refuses(at, call, 'unavailable', { tools: { disk: null } });
  for (const [code, reason] of [['ENOADDON', 'unavailable'], ['ERECORDING', 'busy']]) {
    refuses(at, call, reason, { tools: { disk: new DeleteDisk(native, () => { throw Object.assign(new Error('x'), { code }); }) } });
  }
  // A data folder on such a drive counts as much as the calls folder.
  const only = new DeleteDisk({ ...native, verifyVolume(dir) { if (dir === at.data) throw Object.assign(new Error('x'), { code: 'ENOTSUP' }); } });
  refuses(at, call, 'drive', { tools: { disk: only } });
  tryNow(at.root, false); // numbers mean nothing there
  refuses(at, call, 'drive');
});

test('macOS says which drives are its own', () => {
  const lines = ['/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)', '//me@server/calls on /Volumes/calls (smbfs, nodev, nosuid, mounted by me)',
    'server:/calls on /Volumes/nfs (nfs)', '/dev/disk5s1 on /Volumes/My (local) disk (hfs, local, nodev)'];
  for (const [at, is] of [['/System/Volumes/Data', true], ['/Volumes/calls', false], ['/Volumes/nfs', false], ['/Volumes/My (local) disk', true], ['/Volumes/none', false]]) {
    assert.equal(Checks.isLocal(lines, at), is, at);
  }
});

test('a drive nobody was asked about is refused', { skip: process.platform !== 'darwin' }, () => {
  const at = setup();
  refuses(at, finished(A), 'drive');
});

test('another folder, another call\'s record, a missing call and a damaged record', async () => {
  const at = await ready();
  const call = finished(A);
  refuses(at, call, 'failed', { job: { source: '1:2:3' } });
  assert.equal(ask(at, call, { source: call.source }).refused, undefined);
  change(call, { meeting_id: B });
  rested(call.dir, 5 * HOUR);
  refuses(at, call, 'failed');
  fs.writeFileSync(call.file('info.json'), '{"meeting_id":');
  refuses(at, call, 'busy');
  assert.equal(ask(at, { id: B }).refused, 'gone');
});

test('a list of files is held against every change after it', async () => {
  const at = await ready();
  const call = finished(A), { files } = ask(at, call);
  const kept = call.text('summary.md');
  const check = (fits, options) => assert.equal(matches(call.dir, files, options), fits);
  check(true);
  fs.writeFileSync(call.file(Gate.MARKER), 'x'); // Delete's own
  check(true);
  fs.writeFileSync(call.file('new.txt'), 'x');
  check(false);
  check(false, { partly: true });
  fs.unlinkSync(call.file('new.txt'));
  check(true);
  fs.unlinkSync(call.file('metrics.md'));
  check(false);
  check(true, { partly: true });
  // The same words in another file of that name.
  fs.writeFileSync(call.file('other'), kept);
  fs.renameSync(call.file('other'), call.file('summary.md'));
  check(false, { partly: true });
  fs.unlinkSync(call.file('summary.md'));
  fs.unlinkSync(call.file('info.json'));
  check(false, { partly: true }); // the record goes last
});
