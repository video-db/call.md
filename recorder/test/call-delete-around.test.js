'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const F = require('../lib/call-files');
const Info = require('../lib/meeting-info');
const { record, finishing } = require('./call-fixture.cjs');
const { READY, change, finished, rested } = require('./delete-fixture.cjs');
const { A, HOST, until, ready, relaunch, deleted, untouched } = require('./delete-app.cjs');
const { FakeCaptureClient } = require('./helpers');

const C = '2026-01-01-1014-gamma';

test('two calls that name the same recording or page: neither is deleted, and nothing is asked for', async t => {
  for (const info of [{ export: { ...READY, video_id: 'm-video' } }, { export: null, clips: [], shared_page: { id: 'page-1' } }, { export: { status: 'failed', tracks: [{ asset_id: 'm-video' }] } }]) {
    const x = await ready(t);
    finished(C, { info });
    assert.deepEqual(await x.remove(), { ok: false, accepted: false, reason: 'failed' });
    untouched(x);
  }
  const x = await ready(t);
  fs.writeFileSync(finished(C).file('info.json'), '{"meeting_id":"' + C + '","export":{"video_id":"m-video"'); // cut short
  assert.equal((await x.remove()).accepted, false);
  untouched(x);
});

test('a call that stops while another one is deleted keeps its row, and the deleted one never gets its row back', async t => {
  const x = await ready(t);
  const c = record(C);
  x.db.answers.page = async () => {
    await x.writes.run('finish', finishing(c));
    await x.writes.run('row', c.job);
    return HOST();
  };
  const [removed] = await Promise.all([x.remove(), x.writes.run('row', x.beta.job)]);
  assert.deepEqual(removed, { ok: true, accepted: true });
  await x.writes.run('row', c.job);
  deleted(x);
  assert.match(x.index(), /gamma/);
  assert.equal(c.read().status, 'processing');
});

test('a call whose file is still with the capture program is refused, and one that VideoDB has goes', async t => {
  t.after(() => FakeCaptureClient.reset());
  const failed = { status: 'failed', source: 'file', reason: 'no_file' };
  for (const [stage, exp, reply] of [
    ['awaiting_token', failed, { ok: false, accepted: false, reason: 'waiting' }],
    ['awaiting_token', READY, { ok: false, accepted: false, reason: 'waiting' }],
    ['complete', failed, { ok: true, accepted: true }],
  ]) {
    FakeCaptureClient.reset();
    FakeCaptureClient.local = true;
    FakeCaptureClient.files = [{ recordingId: 'r-1', sessionId: 'cap-' + A, stage, durationSeconds: 60 }];
    const x = await ready(t, { sender: true, info: { shared_page: null, capture_local: exp === failed || undefined, export: exp } });
    x.rec.d.CaptureClient = FakeCaptureClient;
    const client = x.rec.newClient;
    x.rec.newClient = key => Object.assign(client(key), { clientToken: async () => 'token' });
    x.db.answers.session = () => ({ success: true, data: { id: 'cap-' + A, collectionId: 'c-1', exportedVideoId: 'm-file' } });
    assert.deepEqual(await x.remove(), reply);
    if (reply.ok) assert.deepEqual(x.db.asked, ['m-file']);
    else untouched(x);
    assert.equal(FakeCaptureClient.instances.length, 1);
    assert.equal(FakeCaptureClient.instances[0].calls.some(([what]) => what === 'start'), false, 'it records nothing');
  }
});

test('only listing files: the capture program is started for it without a waiting file, never beside a recording', async t => {
  t.after(() => FakeCaptureClient.reset());
  FakeCaptureClient.reset();
  const x = await ready(t);
  x.rec.d.CaptureClient = FakeCaptureClient;
  const client = x.rec.newClient;
  x.rec.newClient = key => Object.assign(client(key), { clientToken: async () => 'token' });
  assert.equal(await x.rec.openSender(), null, 'to send there has to be a file');
  x.rec.pending = {};
  assert.equal(await x.rec.openSender({ ask: true }), null);
  x.rec.pending = null;
  assert.equal(FakeCaptureClient.instances.length, 0);
  assert.ok(await x.rec.openSender({ ask: true }));
  assert.equal(FakeCaptureClient.instances.length, 1);
});

test('the real disk module gets stuck: a recording starts and is saved, Delete is off, and the next launch puts the call back', async t => {
  const flags = new Int32Array(new SharedArrayBuffer(16));
  const x = await ready(t, { inside: { disk: 'block', flags, wake: path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wake-')), 'wake') } });
  Object.assign(x.writes.timing, { checkMs: 20, stuckChecks: 25, clearMs: 20 });
  const wake = () => fs.writeFileSync(x.writes.test.wake, '');
  t.after(wake);
  const task = x.remove();
  await until(() => Atomics.load(flags, 0) === 4);
  const pressed = performance.now();
  await x.writes.recordingStarts();
  assert.ok(performance.now() - pressed < 1500);
  const c = record(C);
  assert.deepEqual(await task, { ok: false, accepted: false, reason: 'busy' });
  assert.equal((await x.writes.run('finish', finishing(c))).info.status, 'processing', 'a second thread saves it');
  x.writes.recordingFinished();
  assert.equal((await x.rec.deletes.start(x.beta.id, { confirmed: true, proof: (await x.row(x.beta.id)).deleteProof })).reason, 'unavailable');
  wake();
  await until(() => x.writes.left.size === 0);
  assert.deepEqual(x.db.asked, []);
  const y = await relaunch(t, x);
  y.rec.deletes.resume();
  await until(() => !y.left().length);
  assert.equal(fs.existsSync(y.tomb), false);
  assert.equal(Info.read(y.call.file('info.json')).meeting_id, A);
  assert.equal((await y.row()).deletion, undefined);
  assert.deepEqual(y.db.asked, []);
});

test('the real disk module gets stuck: Quit ends in its time, and the next launch puts the call back', async t => {
  const flags = new Int32Array(new SharedArrayBuffer(16));
  const x = await ready(t, { inside: { disk: 'block', flags, wake: path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wake-')), 'wake') } });
  const wake = () => fs.writeFileSync(x.writes.test.wake, '');
  t.after(wake);
  const task = x.remove();
  await until(() => Atomics.load(flags, 0) === 4);
  const pressed = performance.now();
  await x.rec.shutdown({ deadline: pressed + 4000 }); // main.js finishQuit
  assert.ok(performance.now() - pressed < 5000);
  assert.equal(x.writes.ended, false, 'so main.js ends its own process instead of waiting for the thread');
  assert.equal((await task).ok, false);
  wake();
  await until(() => x.writes.ended);
  const y = await relaunch(t, x);
  y.rec.deletes.resume();
  await until(() => !y.left().length);
  assert.equal(fs.existsSync(y.tomb), false);
  assert.equal(Info.read(y.call.file('info.json')).meeting_id, A);
  assert.deepEqual([(await y.row()).deletion, y.db.asked], [undefined, []]);
});

test('the real disk module crashes the app in the second after Record: the recording has every word, and the call is as it was', async t => {
  const x = await ready(t);
  await x.rec.shutdown();
  const run = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const { app, until } = require('./delete-app.cjs'), { record, line, tryNow } = require('./call-fixture.cjs');
    const F = require('../lib/call-files'), lock = require('../lib/meeting-lock');
    const at = { root: ${JSON.stringify(x.root)}, data: ${JSON.stringify(x.data)}, runtimeDir: ${JSON.stringify(x.runtimeDir)} };
    tryNow(at.root); F.useData(at.data); lock.useProfile(at.data);
    const flags = new Int32Array(new SharedArrayBuffer(16)), wake = path.join(at.data, 'wake');
    app({ after() {} }, { at, call: null, inside: { disk: 'crash', flags, wake } }).then(async y => {
      y.remove();
      await until(() => Atomics.load(flags, 0) === 4);
      await y.writes.recordingStarts();
      record('${C}').log.append(JSON.stringify(line(30, 'me', 'The last words before the crash.')));
      fs.writeFileSync(wake, '');
      setInterval(() => {}, 1000);
    });`], { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: x.root }, encoding: 'utf8', timeout: 30_000 });
  assert.ok(run.signal === 'SIGKILL' || (process.platform === 'win32' && run.status), run.stderr);
  const events = fs.readFileSync(path.join(x.root, C, 'events.jsonl'), 'utf8');
  assert.ok(events.includes('The last words before the crash') && events.endsWith('\n'));
  assert.equal(Info.read(path.join(x.root, C, 'info.json')).status, 'recording');
  const y = await relaunch(t, x);
  y.rec.deletes.resume();
  await until(() => !y.left().length && !y.rec.deletes.state(A));
  assert.equal(Info.read(y.call.file('info.json')).meeting_id, A);
  assert.deepEqual(y.db.asked, []);
});

/** Has the app make a call's page, and kills it right before the request's mark is saved, or right after the request went out. */
function killedPage(x, sent, before) {
  const run = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const { app } = require('./delete-app.cjs'), { tryNow } = require('./call-fixture.cjs');
    const F = require('../lib/call-files'), lock = require('../lib/meeting-lock'), store = require('../lib/store');
    const at = { root: ${JSON.stringify(x.root)}, data: ${JSON.stringify(x.data)}, runtimeDir: ${JSON.stringify(x.runtimeDir)} };
    tryNow(at.root); F.useData(at.data); lock.useProfile(at.data);
    const write = store.writeJson;
    store.writeJson = (file, value, ...more) => {
      if (${before} && value?.page_pending?.post_in_flight) process.kill(process.pid, 'SIGKILL');
      return write(file, value, ...more);
    };
    app({ after() {} }, { at, call: null }).then(async y => {
      y.rec.pages.fetch = async (url, { method }) => {
        fs.appendFileSync(${JSON.stringify(sent)}, method + ' ');
        if (!${before}) process.kill(process.pid, 'SIGKILL');
        return new Response(null, { status: 500 });
      };
      await y.rec.pages.update('${A}', { immediate: true });
      console.log('not killed');
      process.exit(0);
    });`], { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: x.root }, encoding: 'utf8', timeout: 30_000 });
  assert.ok(run.signal === 'SIGKILL' || (process.platform === 'win32' && run.status && !run.stdout.includes('not killed')), run.stdout + run.stderr);
}

test('killed between the lock of a page request and its mark: no request was sent, and Delete goes on after ten minutes', async t => {
  const x = await ready(t, { info: {} }), sent = path.join(x.data, 'sent');
  await x.rec.shutdown();
  killedPage(x, sent, true);
  const locks = fs.readdirSync(x.call.dir).filter(name => name.endsWith('.lock'));
  assert.ok(locks.includes('.page-post.lock'));
  assert.deepEqual([fs.existsSync(sent), Info.read(x.call.file('info.json')).page_pending?.post_in_flight], [false, undefined]);
  const y = await relaunch(t, x);
  assert.equal((await y.remove()).reason, 'busy');
  const old = new Date(Date.now() - 11 * 60_000);
  for (const lock of locks.map(name => x.call.file(name))) {
    rested(lock, 11 * 60_000);
    fs.utimesSync(lock, old, old);
  }
  assert.equal((await y.remove()).ok, true);
  deleted(y);
  assert.deepEqual(y.db.asked, ['m-video']);
});

test('killed right after a page request went out: its mark is on the disk, and Delete is refused', async t => {
  const x = await ready(t, { info: {} }), sent = path.join(x.data, 'sent');
  await x.rec.shutdown();
  killedPage(x, sent, false);
  assert.equal(fs.readFileSync(sent, 'utf8'), 'POST ');
  assert.equal(Info.read(x.call.file('info.json')).page_pending.post_in_flight, true);
  const y = await relaunch(t, x);
  assert.equal((await y.remove()).reason, 'busy');
  assert.deepEqual(y.db.asked, []);
});

test('with Delete on, main lists, opens, starts and resumes through the one place', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const part = pattern => main.match(pattern)[0];
  const seen = [], net = { online: true };
  let check;
  const { list, open, act, watch } = vm.runInNewContext([part(/^const DELETE_ENABLED = .*;$/m).replace('false', 'true'),
    part(/^function appCall\(id\) \{[^]*?^\}/m), part(/^async function appAction\(msg\)\s*\{[^]*?^\}/m), part(/^function watchMeetingsNetwork\(\)\s*\{[^]*?^\}/m),
    part(/^async function appState\(\) \{[^]*?rows\(calls\);$/m) + ' return { calls, deleteEnabled: DELETE_ENABLED }; }',
    '({ list: appState, open: appCall, act: appAction, watch: watchMeetingsNetwork })'].join('\n'), {
    DATA: 'data', SampleCall: { isSample: () => false }, net, meetingsWasOnline: false, meetingsJobTick() {}, setInterval(fn) { check = fn; return { unref() {} }; },
    appData: { listCalls: async (data, pages, delivery, options) => [options.proofs], callDetail: () => assert.fail('its folder is aside') },
    recorder: { deletes: { rows: calls => [...calls, 'row'], detail: id => ({ id, readOnly: true }), state: () => 'page', retry: () => seen.push('retry'),
      start: (...args) => { seen.push(args); return { ok: true }; } } },
    callPageState: () => assert.fail('no link to a page that is going'),
  });
  assert.deepEqual(JSON.parse(JSON.stringify([await list(), open('a')])), [{ calls: [true, 'row'], deleteEnabled: true }, { id: 'a', readOnly: true }]);
  await act({ type: 'delete-call', id: 'a', confirmed: 'yes', deleteProof: 'p' });
  await act({ type: 'delete-call', id: 'a', confirmed: true, deleteProof: 'p' });
  assert.equal((await act({ type: 'copy-existing-page', id: 'a' })).ok, false);
  watch();
  check();
  check();
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [['a', { confirmed: false, proof: 'p' }], ['a', { confirmed: true, proof: 'p' }], 'retry']);
});
