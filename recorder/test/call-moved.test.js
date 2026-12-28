'use strict';

/**
 * Another call takes the folder of the call being recorded, or the folder vanishes: moved by hand, or by a program that
 * syncs the calls folder. Neither call may lose anything. The live one goes on in a new folder of its own, and the other one's files
 * are never written. When nobody can tell whose folder it is, the live call is written as always.
 */
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Recorder } = require('../lib/recorder');
const { loadSettings, patchSettings } = require('../lib/settings');
const store = require('../lib/store');
const P = require('../lib/paths');
const D = require('../lib/app-data');
const drive = require('../lib/drive');
const Info = require('../lib/meeting-info');
const { step } = require('../lib/call-files');
const { summaryBodyHash } = require('../lib/summary-ai');
const { CAPTURE_DOWN_NOTICE } = require('../lib/mix');
const { fakeSdk, FakeCaptureClient, holdLog, recorderDied, restedLong, tick, until, useMeetingsDir } = require('./helpers');

const LOG = 'events.jsonl';
const MOVED = 'the live call goes on in a new folder';

function app(reuse) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-moved-'));
  const calls = useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settings = path.join(dataDir, 'settings.json');
  const { sdk } = fakeSdk();
  const logs = [];
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir, sdk, CaptureClient: FakeCaptureClient,
    log: (level, msg, extra) => logs.push({ level, msg, ...extra }),
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    getSettings: () => loadSettings(settings), patchSettings: patch => patchSettings(settings, patch),
    ui: { state() {}, pill() {}, flash() {}, caption() {} }, notify() {}, openExternal() {}, openReview() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }), platform: 'darwin', arch: 'arm64',
    timing: { transcriptSettleMs: 5, finalLinesMs: 50, finalMinMs: 20, socketCloseMs: 50, streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 100, pageDebounceMs: 15, exportFastMs: 10, exportSlowMs: 20, captureStopWaitMs: 50, captureStopCapMs: 300, eventStopMs: [10, 20], eventRetryMs: 20 },
  });
  clearInterval(rec.ticker);
  return { rec, dataDir, calls, logs, moves: () => logs.filter(line => line.msg === MOVED) };
}

async function recording(a) {
  assert.equal(a.rec.start({ title: 'Pricing call' }).ok, true);
  await a.rec.startPromise;
  await tick(30);
  return a.rec.m;
}
async function say(m, src, text, sec) {
  const start = m.startedAt + sec * 1000;
  m.sockets[src].push({ channel: 'transcript', data: { text, is_final: true, start, end: start + 4000 } });
  await tick(20);
}

const shot = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
/** Puts another call, finished long ago, where the live one's folder is. Answers its files and where the live one's went. */
function takeOver(m) {
  const aside = path.join(path.dirname(path.dirname(m.dir)), 'moved-away');
  fs.renameSync(m.dir, aside);
  fs.mkdirSync(m.dir);
  const info = { meeting_id: m.id, title: 'Another call', status: 'complete', started_at: '2026-01-01T10:10:00.000Z', ended_at: '2026-01-01T10:20:00.000Z', capture_session_id: 'cap-of-another', export: { status: 'failed', reason: 'no_audio' } };
  for (const [name, text] of [['info.json', JSON.stringify(info)], [LOG, '{"t":"started"}\n{"t":"ended"}\n'], ['transcript.md', '# Transcript: Another call\n'], ['summary.md', 'Finished.\n']]) fs.writeFileSync(path.join(m.dir, name), text);
  return { dir: m.dir, id: m.id, files: shot(m.dir), aside };
}
const events = dir => store.readJsonLines(path.join(dir, LOG));
const words = dir => events(dir).filter(event => event.t === 'transcript').map(event => event.text);
const info = dir => store.readJson(path.join(dir, 'info.json'));

test('Another call takes the live call\'s folder, then Stop: both have everything', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a), session = m.captureSessionId;
  await say(m, 'me', 'Before the folder was taken.', 1);
  const other = takeOver(m), follow = path.join(a.dataDir, 'follow.json');
  store.writeJson(follow, { entries: [{ mode: 'meeting', meeting_id: other.id, at: Date.now() }, { mode: 'off', meeting_id: other.id, at: Date.now() }, { mode: 'meeting', meeting_id: 'an-earlier-one', at: Date.now() }] });
  await say(m, 'them', 'After it was taken.', 6);
  assert.notEqual(m.id, other.id);
  assert.equal(path.dirname(m.dir), a.calls);
  assert.deepEqual(words(m.dir), ['Before the folder was taken.', 'After it was taken.']);
  assert.deepEqual(events(m.dir).filter(event => event.t === 'started').map(event => event.meeting_id), [m.id]);
  assert.equal(info(m.dir).meeting_id, m.id);
  assert.equal(store.readJson(a.rec.paths.current).meeting_id, m.id);
  assert.equal(a.rec.snapshot().meeting.dir, m.dir);
  assert.deepEqual(store.readJson(follow).entries.map(entry => entry.meeting_id), [m.id, m.id, 'an-earlier-one']);
  await say(m, 'me', 'And once more.', 12);
  assert.equal((await a.rec.stop()).meeting_id, m.id);
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  assert.deepEqual(words(m.dir), ['Before the folder was taken.', 'After it was taken.', 'And once more.']);
  assert.match(fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'), /Before the folder[^]*After it was[^]*And once more/);
  assert.deepEqual([info(m.dir).status, info(m.dir).capture_session_id], ['processing', session]);
  assert.equal(a.rec.folderOfSession(session), m.id);
  assert.deepEqual(shot(other.dir), other.files, 'the other call has every byte it had');
  assert.equal(a.moves().length, 1);
  assert.doesNotMatch(JSON.stringify(a.moves()).replaceAll(m.id, ''), /Pricing|Another/);
});

test('The folder is taken after the last line: Stop alone moves the call', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a);
  await say(m, 'me', 'The only line.', 1);
  const other = takeOver(m);
  assert.equal((await a.rec.stop()).saved, true);
  assert.notEqual(m.id, other.id);
  assert.deepEqual([words(m.dir), info(m.dir).status, events(m.dir).at(-1).t !== undefined], [['The only line.'], 'processing', true]);
  assert.deepEqual(shot(other.dir), other.files);
});

test('Mute, unmute, the folder is taken, Stop: what was muted is still known', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a);
  await a.rec.setMuted('me', true);
  await tick(30);
  await a.rec.setMuted('me', false);
  await a.rec.pause();
  await a.rec.resume();
  const before = events(m.dir).map(event => event.t);
  const other = takeOver(m);
  await a.rec.stop();
  const after = events(m.dir).map(event => event.t);
  assert.deepEqual(after.slice(0, before.length), before);
  for (const what of ['muted', 'paused', 'resumed']) assert.ok(after.includes(what), `${what} in ${after}`);
  assert.ok(info(m.dir).muted_spans.length > 0);
  assert.deepEqual(shot(other.dir), other.files);
});

test('The capture ended and ran again before the folder was taken: the log in the new folder still names the file of each run', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a), notices = dir => events(dir).filter(event => event.t === 'notice').map(event => [event.message, event.recording]);
  m.capture.recordingId = 'file-1';
  FakeCaptureClient.instances.at(-1).crash();
  await until(() => !m.captureDown, 3000, 'the restart');
  const before = notices(m.dir);
  assert.deepEqual(before.filter(([message]) => message === CAPTURE_DOWN_NOTICE), [[CAPTURE_DOWN_NOTICE, 'file-1']]);
  const other = takeOver(m);
  await a.rec.stop();
  assert.notEqual(m.id, other.id);
  assert.deepEqual(notices(m.dir).slice(0, before.length), before);
  assert.deepEqual(shot(other.dir), other.files);
});

test('The folder is taken, then a crash: the next launch finishes the live call, and nothing leads back to the other one', async t => {
  const a = app();
  const m = await recording(a);
  await say(m, 'me', 'Before the crash.', 1);
  const other = takeOver(m);
  await say(m, 'them', 'Still before it.', 6);
  const { id, dir } = m;
  assert.equal(store.readJson(a.rec.paths.current).meeting_id, id);
  recorderDied(dir);
  clearTimeout(m.eventTimer);
  a.rec.closed = true;
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  b.rec.resumeExportPolls();
  await until(() => info(dir).status !== 'recording', 3000, 'the call to be finished');
  assert.deepEqual(words(dir), ['Before the crash.', 'Still before it.']);
  assert.equal(b.rec.folderOfSession(m.captureSessionId), id);
  assert.deepEqual(shot(other.dir), other.files);
  assert.deepEqual(P.listMeetingIds(a.dataDir).sort(), [other.id, id].sort());
});

test('The folder is taken after Stop, with lines still waiting and the next recording running: only the first call changes', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a);
  await say(m, 'me', 'One.', 1);
  const held = holdLog(t, () => m.dir);
  await say(m, 'them', 'Two.', 6);
  assert.equal((await a.rec.stop()).saved, false);
  const next = await recording(a);
  await say(next, 'me', 'The second recording.', 1);
  const follow = path.join(a.dataDir, 'follow.json');
  const other = takeOver(m);
  store.writeJson(follow, { entries: [{ mode: 'meeting', meeting_id: other.id, at: Date.now() }] });
  const kept = [a.rec.paths.current, follow].map(file => fs.readFileSync(file, 'utf8'));
  held.mock.restore();
  await until(() => m.id !== other.id && info(m.dir)?.status === 'processing', 3000, 'the first call to be saved');
  assert.deepEqual(words(m.dir), ['One.', 'Two.']);
  assert.deepEqual([a.rec.paths.current, follow].map(file => fs.readFileSync(file, 'utf8')), kept);
  assert.equal(a.rec.m, next);
  assert.equal(a.rec.folderOfSession(m.captureSessionId), m.id);
  assert.equal(a.rec.folderOfSession(next.captureSessionId), next.id);
  assert.deepEqual([a.rec.lastMeeting.id, a.rec.lastMeeting.dir], [m.id, m.dir]);
  assert.deepEqual(shot(other.dir), other.files);
  await a.rec.stop();
  assert.deepEqual(words(next.dir), ['The second recording.']);
});

for (const first of [true, false]) {
  test(`The live call's folder vanishes${first ? ', in the first recording there is' : ''}: the call goes on with every line, and Stop saves it`, async t => {
    const a = app();
    t.after(() => a.rec.shutdown());
    if (!first) {
      await recording(a);
      await a.rec.stop();
      assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
    }
    assert.equal(fs.existsSync(path.join(a.calls, 'index.md')), !first);
    const m = await recording(a), session = m.captureSessionId;
    await say(m, 'me', 'One.', 1);
    fs.renameSync(m.dir, path.join(a.dataDir, 'moved-away'));
    await say(m, 'them', 'Two.', 6);
    await until(() => fs.existsSync(m.dir), 4000, 'the call to move');
    await say(m, 'me', 'Three.', 12);
    await a.rec.stop();
    await until(() => info(m.dir).status === 'processing', 2000, 'the call to be saved');
    assert.deepEqual(words(m.dir), ['One.', 'Two.', 'Three.']);
    assert.equal(info(m.dir).capture_session_id, session);
    assert.deepEqual(a.moves().map(line => line.reason), ['the old one is gone']);
  });
}

test('The live folder is renamed inside the calls folder: after the next launch the recording reaches the call, never the renamed folder', async t => {
  const a = app();
  const m = await recording(a), { id: was } = m, session = m.captureSessionId;
  await say(m, 'me', 'One.', 1);
  const renamed = path.join(a.calls, `${was}-old`);
  fs.renameSync(m.dir, renamed);
  const files = shot(renamed);
  await say(m, 'them', 'Two.', 6);
  await until(() => fs.existsSync(m.dir), 4000, 'the call to move');
  assert.equal(m.id, was, 'its name was free again');
  await a.rec.stop();
  await until(() => info(m.dir).status === 'processing', 2000, 'the call to be saved');
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  assert.equal(P.listMeetingIds(a.dataDir)[0], `${was}-old`, 'the renamed folder comes first');
  assert.equal(b.rec.meetingOfSession(session), was);
  b.rec.resumeExportPolls();
  await tick(100);
  assert.equal(b.rec.folderOfSession(session), was);
  assert.deepEqual(words(m.dir), ['One.', 'Two.']);
  assert.deepEqual(shot(renamed), files, 'the renamed folder keeps every byte');
});

test('A renamed folder of a call that has one of its own is left alone, also long after', async t => {
  const a = app();
  const m = await recording(a), { id: was } = m, session = m.captureSessionId;
  await say(m, 'me', 'One.', 1);
  const renamed = path.join(a.calls, `${was}-old`);
  fs.renameSync(m.dir, renamed);
  await say(m, 'them', 'Two.', 6);
  await until(() => fs.existsSync(m.dir), 4000, 'the call to move');
  await a.rec.stop();
  await until(() => info(m.dir).status === 'processing', 2000, 'the call to be saved');
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  recorderDied(renamed);
  restedLong(renamed);
  const files = shot(renamed);
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  b.rec.resumeExportPolls();
  b.rec.deliveryStep(`${was}-old`, { ...info(renamed), export: { status: 'pending', stage: 'delivering' } });
  await tick(200);
  assert.equal(b.rec.folderOfSession(session), was);
  assert.deepEqual(shot(renamed), files);
});

test('A call whose only folder was renamed still gets its recording, but not while another record cannot be read', async t => {
  const a = app();
  const m = await recording(a), session = m.captureSessionId;
  await say(m, 'me', 'One.', 1);
  await a.rec.stop();
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  const renamed = `${m.id}-old`;
  fs.renameSync(m.dir, path.join(a.calls, renamed));
  const other = path.join(a.calls, '2026-01-05-0900-other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'info.json'), '{ cut');
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  assert.equal(b.rec.meetingOfSession(session), null);
  fs.writeFileSync(path.join(other, 'info.json'), '{}');
  assert.equal(b.rec.meetingOfSession(session), renamed);
});

test('A call that moves after Stop takes along the new name it was given meanwhile and what was said of its recording', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a);
  await say(m, 'me', 'One.', 1);
  const held = holdLog(t, () => m.dir);
  await say(m, 'them', 'Two.', 6);
  assert.equal((await a.rec.stop()).saved, false);
  const told = { close() {}, title: 'Pricing call', hasLines: true }, { id: was } = m;
  a.rec.toldSaved.set(was, told);
  const naming = a.rec.renameCall(was, 'The new name');
  assert.equal(typeof naming.then, 'function', 'it waits for the save');
  const other = takeOver(m);
  held.mock.restore();
  assert.deepEqual(await naming, { ok: true });
  assert.notEqual(m.id, was);
  await until(() => info(m.dir).status === 'processing', 3000, 'the call to be saved');
  assert.deepEqual([info(m.dir).title, a.rec.lastMeeting.title], ['The new name', 'The new name']);
  assert.deepEqual([a.rec.toldSaved.get(m.id), a.rec.toldSaved.has(was)], [told, false]);
  assert.deepEqual(shot(other.dir), other.files);
});

test('A new name for the other call, given while the live one still holds its folder\'s name, goes to the other call', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a);
  await say(m, 'me', 'One.', 1);
  const held = holdLog(t, () => m.dir);
  await say(m, 'them', 'Two.', 6);
  await a.rec.stop();
  const other = takeOver(m);
  const naming = a.rec.renameCall(other.id, 'For the other one');
  held.mock.restore();
  assert.deepEqual(await naming, { ok: true });
  await until(() => m.id !== other.id && info(m.dir)?.status === 'processing', 3000, 'the live call to be saved');
  assert.deepEqual([info(other.dir).title, info(m.dir).title], ['For the other one', 'Pricing call']);
});

test('A live call that is being deleted gets no new folder', async t => {
  const a = app();
  const m = await recording(a);
  await say(m, 'me', 'One.', 1);
  t.mock.method(a.rec.deletes, 'state', id => id === m.id ? 'deleting' : null);
  fs.rmSync(m.dir, { recursive: true });
  await say(m, 'them', 'Two.', 6);
  await tick(1300);
  assert.deepEqual([P.listMeetingIds(a.dataDir), a.moves().length], [[], 0]);
  await a.rec.shutdown();
  assert.deepEqual(P.listMeetingIds(a.dataDir), []);
});

test('A new folder that can\'t be made yet costs no line: the call moves once it can', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a);
  await say(m, 'me', 'Before.', 1);
  const other = takeOver(m), { mkdirSync } = fs;
  const full = t.mock.method(fs, 'mkdirSync', (dir, ...rest) => {
    if (path.dirname(String(dir)) === path.dirname(fs.realpathSync.native(other.dir)) && P.isMeetingId(path.basename(dir))) throw Object.assign(new Error('full'), { code: 'ENOSPC', syscall: 'mkdir' });
    return mkdirSync(dir, ...rest);
  });
  await say(m, 'them', 'While the drive is full.', 6);
  assert.ok(full.mock.callCount() > 0);
  assert.equal(m.id, other.id);
  full.mock.restore();
  await until(() => m.id !== other.id, 2000, 'the call to move');
  assert.deepEqual(words(m.dir), ['Before.', 'While the drive is full.']);
  assert.deepEqual(shot(other.dir), other.files);
});

for (const [what, broken] of [['held', () => { throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' }); }], ['unreadable', () => '{"meeting_id": "2026']]) {
  test(`The record is ${what}: the live call is written as always, and stays where it is`, async t => {
    const a = app();
    t.after(() => a.rec.shutdown());
    const m = await recording(a), { id, dir } = m, { readFileSync } = fs;
    await say(m, 'me', 'One.', 1);
    const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => path.basename(String(file)) === 'info.json' ? broken() : readFileSync(file, ...rest));
    await say(m, 'them', 'Two.', 6);
    await a.rec.setMuted('me', true);
    const during = readFileSync(path.join(dir, LOG), 'utf8');
    mock.mock.restore();
    assert.ok(mock.mock.callCount() > 0);
    assert.match(during, /One\.[^]*Two\.[^]*"muted"/, 'nothing waited');
    await a.rec.stop();
    assert.deepEqual([m.id, a.moves().length, words(dir), info(dir).status], [id, 0, ['One.', 'Two.'], 'processing']);
  });
}

test('The folder is taken while its record is held: no file is replaced there, and the call moves with every line once it can be read', async t => {
  const a = app();
  t.after(() => a.rec.shutdown());
  const m = await recording(a), { readFileSync } = fs;
  await say(m, 'me', 'One.', 1);
  const other = takeOver(m);
  const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (path.basename(String(file)) === 'info.json') throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
    return readFileSync(file, ...rest);
  });
  await say(m, 'them', 'Two.', 6);
  mock.mock.restore();
  assert.equal(m.id, other.id);
  assert.deepEqual({ ...shot(other.dir), [LOG]: null }, { ...other.files, [LOG]: null });
  await say(m, 'me', 'Three.', 12);
  assert.notEqual(m.id, other.id);
  assert.deepEqual(words(m.dir), ['One.', 'Two.', 'Three.']);
  assert.ok(shot(other.dir)[LOG].startsWith(other.files[LOG]), 'what the other call has said is all there');
});

test('A recording mark that could not be removed from a finished call goes with its row, or else at the next launch', async t => {
  const a = app();
  const m = await recording(a);
  await say(m, 'me', 'One.', 1);
  const mark = path.join(m.dir, '.callmd-recording'), { unlinkSync } = fs;
  const mock = t.mock.method(fs, 'unlinkSync', file => {
    if (path.basename(String(file)) === '.callmd-recording') throw Object.assign(new Error('held'), { code: 'EPERM', syscall: 'unlink' });
    return unlinkSync(file);
  });
  assert.equal((await a.rec.stop()).saved, true, 'the call is saved all the same');
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  assert.ok(mock.mock.callCount() > 1, 'its row tried again');
  assert.ok(fs.existsSync(mark));
  mock.mock.restore();
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  b.rec.resumeExportPolls();
  await until(() => !fs.existsSync(mark), 2000, 'the mark to go');
  assert.deepEqual([info(m.dir).status, words(m.dir)], ['processing', ['One.']]);
});

test('A finished call that still waits for its row gets it at the next launch, also when nothing else says so', async t => {
  const a = app();
  const m = await recording(a);
  await a.rec.stop();
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  const list = path.join(a.calls, 'index.md'), file = path.join(m.dir, 'info.json');
  assert.ok(fs.readFileSync(list, 'utf8').includes(m.id));
  // What a power cut can leave: neither the row nor the hint of it (index-pending.json).
  fs.writeFileSync(list, 'notes\n');
  fs.writeFileSync(file, JSON.stringify({ ...info(m.dir), index_pending: true }));
  assert.deepEqual(store.readJson(path.join(a.dataDir, 'index-pending.json'), { ids: [] }).ids, []);
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  b.rec.resumeExportPolls();
  await until(() => fs.readFileSync(list, 'utf8').includes(m.id) && !info(m.dir).index_pending, 2000, 'the row');
  assert.equal(fs.readFileSync(list, 'utf8').split('](' + m.id + ')').length, 2);
});

test('What a small save left in a call when Call.md was cut off goes at the next launch', async t => {
  const a = app();
  const m = await recording(a);
  await a.rec.stop();
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  const left = path.join(m.dir, `.callmd-save-${P.profileId(m.id.normalize('NFC').toLowerCase())}-3f0c1f8e-6a7b-4c1d-9e2f-0a1b2c3d4e5f`);
  fs.writeFileSync(left, '{"half":');
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  b.rec.resumeExportPolls();
  await until(() => !fs.existsSync(left), 2000, 'the unfinished save to go');
  assert.equal(info(m.dir).status, 'processing');
});

/** An ended call whose folder got another name by hand, with a summary that has one action item. */
async function renamedCall() {
  const a = app();
  const m = await recording(a), session = m.captureSessionId;
  await say(m, 'me', 'One.', 1);
  await a.rec.stop();
  assert.equal(await a.rec.writes.settled(2000), true, 'nothing waits any more');
  await a.rec.shutdown();
  const id = `${m.id}-old`, dir = path.join(a.calls, id);
  fs.renameSync(m.dir, dir);
  const markdown = '# Pricing call\n\n## Overview\nShip it.\n';
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ status: 'ready', markdown_hash: summaryBodyHash(markdown), summary: { overview: [{ text: 'Ship it.', at: 1 }], actionItems: [{ text: 'Send the deck', at: 3 }] } }));
  return { ...a, id, dir, session };
}
const WRITES = {
  tick: async ({ rec, dataDir, id }) => (await D.setTick(dataDir, id, 'Send the deck', true, (...step) => rec.writes.run(...step))).ok,
  recap: ({ id, dir }) => {
    const info = store.readInfo(path.join(dir, 'info.json'));
    return step('recap', { id, ...Info.caller(info), text: '## Overview\n\nTen seats.\n' }) === true;
  },
  tokens: ({ rec, session }) => { rec.keepTokensHanded(session, 'rec-a', 1); return true; },
  row: ({ id, dir }) => {
    const info = store.readInfo(path.join(dir, 'info.json'));
    return step('row', { id, ...Info.caller(info) }) === true;
  },
};
const SAVED = { tick: ['actions.json', /Send the deck/], recap: ['summary.md', /Ten seats\./], tokens: ['delivery-tokens.json', /"rec-a": 1/], row: ['../index.md', /-old/] };
for (const [name, write] of Object.entries(WRITES)) test(`In a folder somebody renamed, this is saved, and refused once another call is in it: ${name}`, async t => {
  const a = await renamedCall();
  await drive.ask(a.calls);
  const b = app(a.dataDir);
  t.after(() => b.rec.shutdown());
  const call = { ...a, rec: b.rec }, [file, words] = SAVED[name];
  assert.equal(await write(call), true);
  assert.match(fs.readFileSync(path.join(a.dir, file), 'utf8'), words);

  // The same write again, and the folder is swapped right after its record was read.
  for (const change of [{ capture_session_id: 'cap-of-another' }, { started_at: '2026-01-01T10:10:00.000Z' }]) {
    const own = fs.readFileSync(path.join(a.dir, 'info.json'), 'utf8');
    if (name !== 'row') fs.rmSync(path.join(a.dir, file), { force: true });
    if (name === 'recap') fs.writeFileSync(path.join(a.dir, file), '# Another call\n');
    let swapped = null;
    const read = name === 'tick' ? 'readJsonHeld' : 'readInfo', real = store[read];
    const mock = t.mock.method(store, read, at => {
      const info = real(at);
      if (!swapped && path.basename(at) === 'info.json') {
        fs.writeFileSync(at, JSON.stringify({ ...JSON.parse(own), ...change }));
        swapped = shot(a.dir);
      }
      return info;
    });
    let saved = false;
    try { saved = await write(call); } catch (error) { assert.equal(error.code, 'EANOTHER'); }
    mock.mock.restore();
    assert.ok(swapped, 'the folder was swapped');
    assert.equal(saved, false);
    assert.deepEqual(shot(a.dir), swapped, 'the other call keeps every byte');
    fs.writeFileSync(path.join(a.dir, 'info.json'), own);
  }
});
