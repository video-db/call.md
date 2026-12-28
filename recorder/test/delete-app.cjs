'use strict';

/** The app around a Delete: a real call thread, the real disk module, and a VideoDB that answers as the test wants. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const F = require('../lib/call-files');
const Gate = require('../lib/meeting-guard');
const appData = require('../lib/app-data');
const { CallWrites } = require('../lib/call-writes');
const { DeleteModule } = require('../lib/delete-module');
const { FOLDER } = require('../lib/delete-journal');
const { Recorder } = require('../lib/recorder');
const { OWNER, READY, runtime, setup, finished, picture } = require('./delete-fixture.cjs');

const A = '2026-01-01-1010-alpha', B = '2026-01-01-1012-beta';
const HOST = () => new Response(null, { status: 204 });
const PAGE = { shared_page: { id: 'page-1' } };
const status = code => Object.assign(new Error('VideoDB'), { status: code });
const child = (file, args) => fork(file, args, { stdio: 'ignore' });
async function until(ok, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, 'in time: ' + ok);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** VideoDB as the test wants it. asked: every request that changes something, in order. */
function videodb() {
  const db = { asked: [], reads: [], key: OWNER + ':1', answers: {}, seen: null };
  const say = (name, fallback, ...args) => {
    db.seen?.(name, ...args);
    const answer = db.answers[name];
    return typeof answer === 'function' ? answer(...args) : answer === undefined ? fallback : answer;
  };
  db.fetch = async (url, { method }) => {
    assert.equal(method, 'DELETE');
    const id = url.split('/').at(-1);
    db.asked.push(id);
    return say('page', HOST(), id);
  };
  db.client = apiKey => {
    const conn = { getCollection: async id => {
      db.reads.push('collection');
      const own = await say('collection', { id }, id);
      const remove = async asset => { db.asked.push(asset); return say('asset', undefined, asset); };
      return own && { ...own, deleteVideo: remove, deleteAudio: remove };
    }, vhttp: { get: async parts => say('session', { success: true, data: { id: parts.at(-1), collectionId: parts[1], exportedVideoId: null } }) } };
    const { VideoDB } = require('../lib/videodb');
    const client = Object.create(VideoDB.prototype);
    return Object.assign(client, { conn, apiKey, uploadStatus: async url => say('upload', { status: 'done', videoId: 'm-late' }, url), exportStatus: async url => say('export', { state: 'none' }, url) });
  };
  db.auth = { status: () => ({ signedIn: Boolean(db.key), userId: db.key?.split(':')[0] }), credential: async () => db.key,
    pageOwner: (used = db.key) => (used && used === db.key ? used.split(':')[0] : null) };
  return db;
}

/** The app with a real call thread, the real disk module and two finished calls. sender: the test has a capture program itself. */
async function app(t, { info = PAGE, sender = false, inside, call = finished(A, { info }), at = null, db = videodb(), run = child, version = '1' } = {}) {
  const logs = [];
  const log = (level, text, more) => logs.push([text, more]);
  const writes = new CallWrites({ dataDir: at.data, version, log, test: inside && { file: path.join(__dirname, 'thread-fakes.cjs'), flags: new Int32Array(new SharedArrayBuffer(16)), ...inside } });
  const module = new DeleteModule({ dataDir: at.data, version, runtimeDir: at.runtimeDir ??= runtime(), writes, log, fork: run });
  const rec = new Recorder({ dataDir: at.data, auth: db.auth, fetch: db.fetch, getSettings: () => ({}), ui: { state() {}, flash() {} }, notify() {}, log, callWrites: writes, deleteModule: module });
  clearInterval(rec.ticker);
  rec.newClient = db.client;
  if (!sender) rec.delivery.undelivered = async () => 0;
  t.after(() => rec.shutdown());
  await writes.start();
  const rows = async () => rec.deletes.rows(await appData.listCalls(at.data, rec.pages, rec.delivery, { proofs: true }));
  const row = async (id = A) => (await rows()).find(call => call.id === id);
  return { ...at, call, db, rec, writes, module, logs, rows, row, tomb: Gate.tombstonePath(A),
    remove: async (id = A) => rec.deletes.start(id, { confirmed: true, proof: (await row(id)).deleteProof }),
    again: async (id = A) => rec.deletes.start(id, { proof: (await row(id)).deleteProof }),
    left: () => { try { return fs.readdirSync(path.join(at.data, FOLDER)); } catch { return []; } },
    index: () => fs.readFileSync(path.join(at.root, 'index.md'), 'utf8'),
    entry: () => { const [name] = fs.readdirSync(path.join(at.data, FOLDER)); return JSON.parse(fs.readFileSync(path.join(at.data, FOLDER, name))); } };
}
async function ready(t, { info = PAGE, ...options } = {}) {
  const at = setup();
  const call = finished(A, { info }), beta = finished(B, { info: { export: { ...READY, video_id: 'm-beta' } } });
  for (const { job } of [call, beta]) F.step('row', job);
  const app1 = await app(t, { at, call, ...options });
  return { ...app1, beta, before: picture(call.dir) };
}
const relaunch = async (t, x, options = {}) => {
  await x.rec.shutdown();
  F.useData(x.data);
  return app(t, { at: { root: x.root, data: x.data, runtimeDir: x.runtimeDir }, call: x.call, db: x.db, ...options });
};
function deleted(x) {
  assert.deepEqual([fs.existsSync(x.call.dir), fs.existsSync(x.tomb)], [false, false]);
  assert.deepEqual(x.left(), []);
  assert.doesNotMatch(x.index(), /alpha/);
  assert.match(x.index(), /beta/);
}
function untouched(x) {
  assert.deepEqual(picture(x.call.dir), x.before);
  assert.deepEqual([fs.existsSync(x.tomb), x.left()], [false, []]);
  assert.deepEqual(x.db.asked, []);
}

module.exports = { A, B, HOST, status, child, until, app, ready, relaunch, deleted, untouched };
