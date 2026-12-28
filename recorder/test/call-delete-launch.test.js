'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Gate = require('../lib/meeting-guard');
const store = require('../lib/store');
const { FOLDER } = require('../lib/delete-journal');
const { picture } = require('./delete-fixture.cjs');
const { A, B, HOST, status, child, until, ready, relaunch, deleted, untouched } = require('./delete-app.cjs');

test('a Delete that a launch cut short goes on, and one that asked for nothing is undone', async t => {
  let x = await ready(t);
  x.db.answers.asset = () => new Promise(() => {});
  const task = x.remove();
  await until(() => x.db.asked.length === 2);
  x = { ...await relaunch(t, x), beta: x.beta };
  await task.catch(() => {});
  delete x.db.answers.asset;
  x.rec.deletes.resume();
  assert.equal(x.rec.deletes.state(A), 'deleting');
  assert.deepEqual([(await x.row()).deletionHeld, (await x.row()).title], [true, x.entry().row.title]);
  await until(() => !x.left().length);
  await until(() => !x.rec.deletes.state(A));
  assert.deepEqual(x.db.asked, ['page-1', 'm-video', 'm-video']);
  deleted(x);

  const y = await ready(t);
  const step = y.rec.deletes.step.bind(y.rec.deletes);
  y.rec.deletes.step = (name, ...rest) => name === 'deleteSave' ? new Promise(() => {}) : step(name, ...rest);
  y.remove();
  await until(() => fs.existsSync(y.tomb));
  const z = await relaunch(t, y);
  z.rec.resumeExportPolls({ resumeDeletions: true });
  await until(() => !z.rec.deletes.state(A));
  assert.deepEqual([fs.existsSync(z.call.dir), fs.existsSync(z.tomb), z.left(), z.db.asked], [true, false, [], []]);
  assert.equal((await z.row()).deletion, undefined);
});

test('a Delete never holds an update back, and one that the update\'s restart cuts short goes on after it', async t => {
  let x = await ready(t);
  const open = [];
  x.db.answers.asset = () => new Promise(resolve => open.push(resolve));
  const free = () => assert.deepEqual([x.rec.holdsUpdate('quit'), x.rec.holdsUpdate('restart'), x.rec.stuckCalls()], [[], [], []]);
  x.remove();
  await until(() => x.db.asked.length === 2);
  free();
  x = { ...await relaunch(t, x, { version: '2' }), beta: x.beta };
  x.rec.resumeExportPolls({ resumeDeletions: true });
  free();
  await until(() => x.db.asked.length === 3);
  free();
  x = { ...await relaunch(t, x, { version: '3' }), beta: x.beta };
  free();
  delete x.db.answers.asset;
  for (const end of open) end(); // answers of apps that are gone
  x.rec.resumeExportPolls({ resumeDeletions: true });
  await until(() => !x.left().length && !x.rec.deletes.state(A));
  assert.deepEqual(x.db.asked, ['page-1', 'm-video', 'm-video', 'm-video']);
  deleted(x);
});

test('a state that a power cut brings back after the end asks VideoDB once more at most, and ends', async t => {
  const x = await ready(t), folder = path.join(x.data, FOLDER), states = new Map();
  x.db.seen = () => { try { for (const name of fs.readdirSync(folder)) states.set(name, fs.readFileSync(path.join(folder, name))); } catch { /* not there yet */ } };
  assert.equal((await x.remove()).ok, true);
  deleted(x);
  const [[name, bytes]] = [...states].filter(([, text]) => JSON.parse(text).phase === 'online');
  await x.rec.shutdown();
  fs.writeFileSync(path.join(folder, name), bytes, { mode: 0o600 });
  x.db.asked.length = 0;
  x.db.answers = { asset: () => { throw status(404); } };
  const others = picture(x.beta.dir);
  const y = await relaunch(t, x);
  y.rec.deletes.resume();
  await until(() => !y.left().length);
  deleted(y);
  assert.deepEqual(y.db.asked, ['page-1', 'm-video']);
  assert.deepEqual(picture(x.beta.dir), others);
});

test('without a journal a launch never opens the disk module, and removes a first state that was cut short', async t => {
  const x = await ready(t, { run: () => assert.fail('the trial started') });
  fs.mkdirSync(path.join(x.data, FOLDER));
  for (const name of [`.${Gate.digest(A)}-${randomUUID()}.tmp`, 'notes.txt']) fs.writeFileSync(path.join(x.data, FOLDER, name), '{');
  x.rec.resumeExportPolls({ resumeDeletions: true });
  x.rec.deletes.retry();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(x.module.answer, null);
  assert.equal(fs.existsSync(path.join(x.data, 'disk-module.json')), false);
  assert.deepEqual(x.left(), ['notes.txt']);
  assert.equal((await x.row()).deletion, undefined);
});

test('a damaged journal deletes nothing, now or later', async t => {
  let x = await ready(t);
  x.db.answers.page = () => new Response(null, { status: 503 });
  await x.remove();
  const file = path.join(x.data, FOLDER, x.left()[0]);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -20));
  assert.deepEqual(await x.again(), { ok: false, accepted: true });
  assert.equal((await x.row()).deletion, 'unsure', 'the call stays in the list');
  x = await relaunch(t, x);
  x.rec.deletes.resume();
  await until(() => x.rec.deletes.damaged.size);
  const row = await x.row(), detail = x.rec.deletes.detail(A);
  assert.deepEqual([row.deletion, row.title, row.hasPage], ['unsure', 'alpha', undefined]);
  assert.deepEqual([detail.readOnly, detail.title], [true, 'alpha']);
  assert.ok(detail.segments.length || detail.transcript);
  assert.equal((await x.rec.deletes.start(A, { confirmed: true, proof: 'x' })).ok, false);
  x.rec.deletes.retry();
  assert.deepEqual(x.db.asked, ['page-1']);
  assert.equal(fs.existsSync(path.join(x.tomb, 'info.json')), true);
  assert.equal(x.left().length, 1);
});

test('a damaged journal: its call is shown where it is, only by its own record, and also while Delete is unavailable', async t => {
  let x = await ready(t);
  x.db.answers.page = () => new Response(null, { status: 503 });
  await x.remove();
  const file = path.join(x.data, FOLDER, x.left()[0]), record = path.join(x.tomb, 'info.json'), info = fs.readFileSync(record, 'utf8');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -20));
  const launch = async options => {
    x = await relaunch(t, x, options);
    x.rec.deletes.resume();
    await until(() => x.rec.deletes.damaged.size);
    x.rec.deletes.retry();
    assert.deepEqual([x.db.asked, x.left().length], [['page-1'], 1]);
    return (await x.rows()).map(row => [row.id, row.deletion]);
  };
  const others = [B, undefined];
  fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(info), meeting_id: '2026-01-01-1014-gamma' }));
  assert.deepEqual(await launch(), [others], 'a record of another call shows nothing');
  assert.ok(x.logs.some(([, more]) => more?.error_class === 'damaged'));
  fs.writeFileSync(record, info);
  assert.deepEqual(await launch({ run: () => { throw new Error('no process'); } }), [others, [A, 'unsure']]);
  fs.rmSync(path.join(x.tomb, '.callmd-deleting'));
  fs.renameSync(x.tomb, x.call.dir);
  assert.deepEqual(await launch(), [others, [A, 'unsure']], 'one that is in its place');
  assert.equal(x.rec.deletes.detail(A).title, 'alpha');
});

test('files that changed after the click stop the Delete, and Try again asks for them anew', async t => {
  const x = await ready(t);
  x.db.answers.asset = () => { fs.appendFileSync(path.join(x.tomb, 'summary.md'), 'mine'); };
  assert.deepEqual(await x.remove(), { ok: false, accepted: true });
  assert.equal((await x.row()).deletion, 'local');
  x.rec.deletes.retry();
  await until(() => !x.rec.deletes.running.has(A));
  assert.match(fs.readFileSync(path.join(x.tomb, 'summary.md'), 'utf8'), /mine/, 'never by itself');
  const later = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(x.tomb, 'summary.md'), later, later);
  assert.equal((await x.again()).ok, false, 'changed a moment ago');
  assert.equal(fs.existsSync(path.join(x.tomb, 'summary.md')), true);
});

test('a recording that starts makes a Delete wait, and it goes on by itself after', async t => {
  const x = await ready(t);
  x.db.answers.page = async () => { await x.writes.recordingStarts(); return HOST(); };
  const task = x.remove();
  await until(() => x.rec.deletes.waiting.length === 1);
  assert.deepEqual(x.db.asked, ['page-1']);
  assert.equal((await x.row()).deletion, 'deleting');
  x.rec.recordingOver();
  assert.deepEqual(await task, { ok: true, accepted: true });
  deleted(x);
});

for (const known of [true, false]) test('a recording that starts while a call is set aside: it is put back by itself after' + (known ? '' : ', also when its journal could not be read'), async t => {
  const x = await ready(t), run = x.writes.run;
  x.writes.run = async (name, job) => {
    const answer = await run.call(x.writes, name, job);
    if (name !== 'deleteAside') return answer;
    x.writes.run = run;
    await x.writes.recordingStarts();
    return { pending: true, entry: known ? answer.entry : null };
  };
  assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'busy' });
  assert.deepEqual([x.rec.deletes.state(A), fs.existsSync(x.tomb)], [known ? 'untouched' : 'deleting', true]);
  x.rec.recordingOver();
  await until(() => !x.left().length && !x.rec.deletes.state(A));
  untouched(x);
  assert.equal((await x.row()).deletion, undefined);
});

test('nothing writes into a call that is deleted, and nothing late brings it back', async t => {
  const x = await ready(t);
  const own = store.readJson(x.call.file('info.json'));
  assert.equal((await x.remove()).ok, true);
  x.rec.owe(A, 'event', null, own);
  x.rec.indexRecording(A, {});
  await assert.rejects(async () => x.writes.run('row', x.call.job, { waitMs: 0 }));
  await x.rec.labelVideo(A, 'm-video', { renameOnly: true });
  x.rec.startSummary(A, { retryOnly: true });
  x.rec.renderReview(A, false);
  await x.rec.checkExport(A).catch(() => {});
  assert.equal(fs.existsSync(x.call.dir), false);
  assert.doesNotMatch(x.index(), /alpha/);
  assert.equal(x.rec.meetingOfSession('cap-' + A), null, 'its session is nobody\'s');
});

test('a name is taken as long as the journal is there', async t => {
  const x = await ready(t);
  x.db.answers.page = () => new Response(null, { status: 503 });
  await x.remove();
  assert.equal(x.rec.deletes.taken(A), true);
  assert.equal(x.rec.deletes.taken(B), false);
  delete x.db.answers.page;
  await x.again();
  assert.equal(x.rec.deletes.taken(A), false);
});

test('the module is tried once per launch; without a good answer Delete is unavailable and nothing changes', async t => {
  const x = await ready(t);
  let tries = 0;
  const other = (file, args) => { tries++; return child(file, args); };
  x.module.fork = other;
  assert.deepEqual(Object.keys(await x.module.open()), ['module']);
  await x.module.open();
  assert.equal(tries, 1);
  assert.deepEqual(fs.readdirSync(x.data).filter(name => name.startsWith('.disk-trial')), []);
  for (const run of [
    (file, [, ...rest]) => child(file, [path.join(x.data, 'nowhere'), ...rest]),
    () => child('-e', []),
    () => { const p = child(path.join(__dirname, 'hangs.cjs'), []); return p; },
  ]) {
    const y = await ready(t);
    y.module.fork = run;
    y.module.limitMs = 500;
    assert.deepEqual(await y.remove(), { ok: false, accepted: false, reason: 'unavailable' });
    untouched(y);
  }
});

test('one crash in the module has it tried again, a second one keeps Delete off until the next version', async t => {
  let x = await ready(t);
  const crash = () => fs.writeFileSync(path.join(x.data, 'disk-module.json'), JSON.stringify({ ...store.readJson(path.join(x.data, 'disk-module.json')), open: true }));
  assert.ok((await x.module.open()).module);
  crash();
  x = await relaunch(t, x);
  assert.ok((await x.module.open()).module, 'it passed again');
  crash();
  x = await relaunch(t, x);
  assert.deepEqual(await x.module.open(), { refused: 'unavailable' });
  x = await relaunch(t, x);
  assert.deepEqual(await x.module.open(), { refused: 'unavailable' });
  x = await relaunch(t, x, { version: '2' });
  assert.ok((await x.module.open()).module);
});

const SECRETS = ['alpha', A, 'page-1', 'm-video', 'cap-' + A, 'c-1', 'user-1', 'private words'];
const steps = (x, attempt = 1) => x.logs.filter(([text, more]) => text.startsWith('call delete') && more.attempt === attempt)
  .map(([text, more]) => [text.replace('call delete ', ''), more.step, more.outcome, more.error_class].filter(Boolean).join(' '));

test('the log says one outcome per step, for two clicks too, and never a name or an error\'s own words', async t => {
  const x = await ready(t);
  const { deleteProof: proof } = await x.row();
  const task = x.rec.deletes.start(A, { confirmed: true, proof });
  assert.equal(x.rec.deletes.start(A, { confirmed: true, proof }), task);
  assert.equal((await task).ok, true);
  assert.deepEqual(steps(x), ['started', 'step page ok', 'step media ok', 'step local ok', 'finished ok']);
  for (const [fail, reason] of [[{ name: 'TimeoutError' }, 'timeout'], [{ response: { status: 403 } }, 'auth'], [{ cause: { code: 'ECONNRESET' } }, 'network'],
    [{ message: 'VideoDB Error: Request failed: timeout of 60000ms exceeded' }, 'timeout'], [{ code: 'private words' }, 'unknown']]) {
    const y = await ready(t);
    y.db.answers.asset = () => { throw Object.assign(new Error(SECRETS.join(' ')), fail); };
    assert.equal((await y.remove()).ok, false);
    assert.deepEqual(steps(y), ['started', 'step page ok', 'step media failed ' + reason, 'finished failed']);
    delete y.db.answers.asset;
    assert.equal((await y.again()).ok, true);
    assert.deepEqual(steps(y, 2), ['started', 'step media ok', 'step local ok', 'finished ok']);
    const said = JSON.stringify(y.logs.filter(([text]) => text.startsWith('call delete')));
    for (const secret of SECRETS) assert.equal(said.includes(secret), false, secret);
  }
});

test('an answer that comes too late sends no request', async t => {
  const x = await ready(t);
  const real = x.db.auth.credential, late = Promise.withResolvers();
  x.rec.t.deleteRequestMs = 100;
  const removeFor = x.rec.pages.removeFor.bind(x.rec.pages);
  x.rec.pages.removeFor = (...args) => { x.db.auth.credential = () => late.promise; return removeFor(...args); };
  assert.deepEqual(await x.remove(), { ok: false, accepted: true });
  assert.equal((await x.row()).deletion, 'page');
  late.resolve(await real());
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(x.db.asked, []);
});

test('while Delete is off a launch leaves a journal alone, and its call\'s name stays taken', async t => {
  let x = await ready(t);
  x.db.answers.page = () => new Response(null, { status: 503 });
  await x.remove();
  const was = x.left();
  x = await relaunch(t, x);
  x.rec.resumeExportPolls();
  assert.equal(x.rec.deletes.state(A), undefined);
  assert.deepEqual(x.left(), was);
  assert.equal(x.rec.deletes.taken(A), true);
  assert.deepEqual(x.db.asked, ['page-1']);
});

test('a new recording never takes the name of a call that is being deleted', async t => {
  const x = await ready(t);
  x.db.answers.page = () => new Response(null, { status: 503 });
  await x.remove();
  const m = { title: 'alpha', startedAt: new Date(2026, 0, 1, 10, 10).getTime() };
  assert.notEqual(x.rec.newName(m).id, A);
  delete x.db.answers.page;
  assert.equal((await x.again()).ok, true);
  assert.equal(x.rec.newName(m).id, A);
});
