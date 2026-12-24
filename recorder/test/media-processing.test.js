'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Recorder } = require('../lib/recorder');
const V = require('../lib/videodb');
const P = require('../lib/paths');
const store = require('../lib/store');
const { useMeetingsDir, tick, until } = require('./helpers');

const id = '2026-11-03-1000-sync';
const stream = 'https://example.invalid/mix.m3u8';
const mp4 = 'https://example.invalid/mix.mp4';
const mix = { status: 'ready', source: 'mix', stream_url: stream, save: { since: 1, tries: 0 } };
const asset = { state: 'ready', assetId: 'asset-a', duration: 120 };
const video = { status: 'done', videoId: 'video-a' };
const file = { status: 'done', downloadUrl: mp4 };
const pending = name => ({ status: 'processing', jobUrl: 'https://example.invalid/' + name });

function fixture(t, saving = false) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  useMeetingsDir(path.join(dataDir, 'meetings'));
  const info = path.join(P.meetingDir(dataDir, id), 'info.json');
  assert.equal(info, path.join(dataDir, 'meetings', id, 'info.json'));
  store.writeJson(info, {
    meeting_id: id, page_owner: 'a', media_owner: 'a', collection_id: 'collection-a', capture_session_id: 'session-a',
    status: saving ? 'complete' : 'processing', duration_sec: 120, rtstreams: { me: 'mic' },
    started_at: new Date(Date.now() - 120000).toISOString(), ended_at: new Date().toISOString(),
    export: saving ? mix : { status: 'pending' },
  });
  const requests = [];
  let key = 'a1';
  const auth = {
    billingUrl: () => null, status: () => ({ signedIn: !!key, userId: key?.[0] }), credential: async () => key,
    pageOwner: (used = key) => used && used === key ? key[0] : null,
  };
  const replies = {
    lookup: { ready: false, streams: [] }, export: asset, render: pending('render'),
    download: file, upload: pending('upload'), renderStatus: pending('render'), downloadStatus: file, uploadStatus: video,
  };
  function make() {
    const rec = new Recorder({ dataDir, auth, getSettings: () => ({}), ui: { state() {}, flash() {} }, notify() {}, log() {} });
    clearInterval(rec.ticker);
    t.after(() => rec.shutdown());
    rec.saveVideo = rec.rerenderReview = () => {};
    rec.newClient = apiKey => {
      const call = (name, ...args) => {
        requests.push([name, apiKey, ...args]);
        return typeof replies[name] === 'function' ? replies[name]() : replies[name];
      };
      return {
        apiKey, deleteAsset: (collection, asset) => call('deleteAsset', asset),
        ownsCapture: (session, collection, user) => call('owner', session, collection, user),
        videoName: (collection, video) => call('name', collection, video),
        videoLinks: (collection, video) => call('links', collection, video),
        exportedRecording: (session, collection) => call('lookup', session, collection),
        exportStream: track => call('export', track), exportStatus: url => call('exportStatus', url), startRender: () => call('render'),
        startDownload: url => call('download', url), startUpload: (collection, data) => call('upload', collection, data.url),
        renderStatus: url => call('renderStatus', url), downloadStatus: url => call('downloadStatus', url),
        uploadStatus: url => call('uploadStatus', url), labelVideo: (collection, videoId) => call('label', collection, videoId),
      };
    };
    return rec;
  }
  return {
    rec: make(), make, info, replies, requests, sign: next => { key = next; },
    read: () => store.readJson(info), step: rec => saving ? rec.saveStep(id) : rec.checkExport(id),
    writes: () => requests.filter(([name]) => ['export', 'render', 'download', 'upload'].includes(name)),
  };
}

const signInForClip = 'Sign in with the account that recorded this call to make a clip.';

function actionFixture(t, op) {
  const f = fixture(t);
  const recording = op === 'mixed clip'
    ? { ...mix, tracks: [{ side: 'me', rtstream_id: 'mic', state: 'ready', asset_id: asset.assetId, duration: 120 }] }
    : { status: 'ready', video_id: video.videoId, stream_url: stream };
  store.writeJson(f.info, { ...f.read(), status: 'complete', title: 'Meeting', title_source: 'time', export: { ...recording, length_sec: 120 } });
  for (let i = 0; i < 5; i++) {
    store.appendJsonLine(path.join(path.dirname(f.info), 'events.jsonl'), {
      t: 'transcript', src: 'me', ts: Date.now() + 1000 * i, text: 'This call covers the upcoming release and the work planned for this week ' + i,
    });
  }
  f.rec.t.clipPollMs = 1;
  f.rec.renderReview = f.rec.publish = () => {};
  const run = () => op === 'title' ? f.rec.nameMeeting(id) : f.rec.clip({ meeting: id, start: '00:01', end: '00:10' });
  return { ...f, run };
}

for (const op of ['clip', 'mixed clip', 'title']) {
  for (const change of ['before', 'during', 'replacement']) {
    const reason = { before: 'another account at launch', during: 'an account switch during the request', replacement: 'a replacement capture' };
    test(op + ' stops for ' + reason[change], async t => {
      const f = actionFixture(t, op);
      const calls = [];
      const flash = t.mock.method(f.rec.d.ui, 'flash');
      const log = t.mock.method(f.rec, 'log');
      const credential = t.mock.method(f.rec.d.auth, 'credential');
      f.rec.newClient = apiKey => {
        const answer = async (...args) => {
          calls.push([apiKey, ...args]);
          if (change === 'during') f.sign('b1');
          if (change === 'replacement') store.writeJson(f.info, { ...f.read(), capture_session_id: 'other' });
          return { status: 'done', streamUrl: stream, playerUrl: 'https://example.invalid/player', title: 'Release planning' };
        };
        return {
          apiKey, startRender: () => answer(), generateText: collection => answer(collection),
          clip: (collection, video) => answer(collection, video),
        };
      };
      if (change === 'before') f.sign('b1');
      const result = await f.run();
      const args = op === 'mixed clip' ? [] : op === 'title' ? ['collection-a'] : ['collection-a', video.videoId];
      assert.deepEqual(calls, change === 'before' ? [] : [['a1', ...args]]);
      if (change === 'before') assert.equal(credential.mock.callCount(), 0);
      assert.equal(f.read().title, 'Meeting');
      assert.equal(f.read().clips, undefined);
      if (op === 'title') {
        assert.equal(result, null);
        assert.equal(flash.mock.callCount(), 0);
        assert.ok(log.mock.calls.some(({ arguments: [, message] }) => /kept the original title/.test(message)));
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.message, signInForClip);
      }
    });
  }
}

for (const [op, boundary] of [['title', 'collection'], ['clip', 'collection'], ['clip', 'video']]) {
  test(op + ' stops when the account changes during the ' + boundary + ' lookup', async t => {
    const f = actionFixture(t, op);
    const calls = [];
    const sdk = { connect: ({ apiKey }) => ({
      async getCollection(collection) {
        calls.push([apiKey, collection]);
        if (boundary === 'collection') f.sign('b1');
        return {
          generateText() { calls.push('title'); },
          async getVideo(id) {
            calls.push([apiKey, id]);
            f.sign('b1');
            return { generateStream() { calls.push('clip'); } };
          },
        };
      },
    }) };
    f.rec.newClient = apiKey => new V.VideoDB({ sdk, apiKey });
    const result = await f.run();
    assert.deepEqual(calls, [['a1', 'collection-a'], ...(boundary === 'video' ? [['a1', video.videoId]] : [])]);
    if (op === 'clip') assert.equal(result.message, signInForClip);
    assert.equal(f.read().title, 'Meeting');
    assert.equal(f.read().clips, undefined);
  });
}

test('a mixed clip refuses renewal after an account switch and keeps the pending clip', async t => {
  const f = actionFixture(t, 'mixed clip');
  const clips = [{ start: '00:01', end: '00:10', status: 'rendering', job_url: pending('clip').jobUrl }];
  store.writeJson(f.info, { ...f.read(), clips });
  const credential = t.mock.method(f.rec.d.auth, 'credential');
  f.replies.renderStatus = () => {
    f.sign('b1');
    throw Object.assign(new Error('expired'), { status: 401 });
  };
  const result = await f.run();
  assert.equal(result.message, signInForClip);
  assert.equal(credential.mock.callCount(), 1);
  assert.deepEqual(f.requests, [['renderStatus', 'a1', clips[0].job_url]]);
  assert.deepEqual(f.read().clips, clips);
});

test('a video name received after an account switch cannot update the saved label', async t => {
  const f = actionFixture(t, 'title');
  const label = { video_id: video.videoId, name: 'Meeting' };
  store.writeJson(f.info, { ...f.read(), label });
  f.rec.newClient = apiKey => ({
    apiKey,
    generateText: async () => ({ title: 'Release planning' }),
    labelVideo: async (collection, id) => {
      f.requests.push(['label', apiKey, collection, id]);
      f.sign('b1');
      return { named: true };
    },
  });
  await f.run();
  assert.deepEqual(f.requests, [['label', 'a1', 'collection-a', video.videoId]]);
  assert.deepEqual(f.read().label, label);
});

const lookup = ['lookup', 'a1', 'session-a', 'collection-a'];
const exportsAndRender = [['export', 'a1', 'mic'], ['render', 'a1']];
const downloadAndSave = [['download', 'a1', stream], ['upload', 'a1', 'collection-a', mp4]];

for (const boundary of ['lookup', 'download']) {
  for (const change of ['shutdown', 'switch', 'supersede']) {
    test(change + ' during ' + boundary + ' stops the next media request', async t => {
      const saving = boundary === 'download';
      const f = fixture(t, saving);
      const entered = Promise.withResolvers(), reply = Promise.withResolvers();
      const result = f.replies[boundary];
      f.replies[boundary] = () => { entered.resolve(); return reply.promise; };
      const step = f.step(f.rec);
      await entered.promise;
      if (change === 'shutdown') await f.rec.shutdown();
      if (change === 'switch') f.sign('b1');
      if (change === 'supersede') store.writeJson(f.info, { ...f.read(), capture_session_id: 'replacement' });
      reply.resolve(result);
      await step;
      if (change === 'switch') await f.step(f.make());
      assert.deepEqual(f.requests, [saving ? downloadAndSave[0] : lookup]);
      if (change === 'supersede') return;
      f.sign('a2');
      f.replies[boundary] = result;
      await f.step(f.make());
      assert.deepEqual(f.writes(), saving
        ? [downloadAndSave[0], ['upload', 'a2', 'collection-a', mp4]]
        : [['export', 'a2', 'mic'], ['render', 'a2']]);
    });
  }
}

test('credential renewal cannot repeat the session lookup on another account', async t => {
  const f = fixture(t);
  f.replies.lookup = () => { f.sign('b1'); throw Object.assign(new Error('refused'), { status: 401 }); };
  await f.step(f.rec);
  assert.deepEqual(f.requests, [lookup]);
});

for (const [name, saving, reply, accepted] of [
  ['export', false, asset, exp => exp.tracks?.[0]?.asset_id],
  ['render', false, pending('render'), exp => exp.render?.job_url],
  ['render', false, { status: 'done', streamUrl: stream }, exp => exp.status === 'ready'],
  ['download', true, pending('download'), exp => exp.save?.job_url],
  ['download', true, file, exp => exp.save?.stage === 'file'],
  ['upload', true, pending('upload'), exp => exp.save?.stage === 'video'],
  ['upload', true, video, exp => exp.video_id],
]) {
  test(name + ' ' + (reply.status || reply.state) + ' survives a busy checkpoint and relaunch', async t => {
    const f = fixture(t, saving);
    f.replies[name] = reply;
    let faults = 0;
    const write = store.writeJson;
    t.mock.method(store, 'writeJson', (target, value, ...args) => {
      if (target === f.info && accepted(value.export) && faults < 2) {
        throw Object.assign(new Error('busy'), { code: ++faults === 1 ? 'EBUSY' : 'EAGAIN' });
      }
      return write(target, value, ...args);
    });
    await f.step(f.rec).catch(() => {});
    await f.rec.shutdown();
    const next = f.make();
    for (let i = 0; i < 3; i++) await f.step(next);
    assert.deepEqual(f.writes(), saving ? downloadAndSave : exportsAndRender);
    assert.equal(faults, 2);
    assert.ok(saving ? f.read().export.video_id : accepted(f.read().export));
    for (const [op, key, arg, collection] of f.requests) {
      assert.equal(key, 'a1');
      if (op === 'lookup') assert.equal(collection, 'collection-a');
      if (op === 'label') assert.equal(arg, 'collection-a');
    }
  });
}

test('an unreadable save checkpoint blocks new work until the accepted job can be recovered', async t => {
  const f = fixture(t, true);
  let busy = true;
  const write = store.writeJson;
  t.mock.method(store, 'writeJson', (target, value, ...args) => {
    if (busy && target === f.info && value.export.save.stage === 'video') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return write(target, value, ...args);
  });
  await f.step(f.rec);
  await f.rec.shutdown();
  busy = false;
  const next = f.make();
  const read = store.readJson;
  const fault = t.mock.method(store, 'readJson', (target, fallback) =>
    target !== f.info && path.basename(path.dirname(target)) === 'media' ? fallback : read(target, fallback));
  await f.step(next);
  assert.deepEqual(f.requests, downloadAndSave);
  fault.mock.restore();
  await f.step(next);
  assert.deepEqual(f.writes(), downloadAndSave);
  assert.equal(f.read().export.video_id, video.videoId);
});

test('switching accounts after an accepted track pauses the remaining tracks and render', async t => {
  const f = fixture(t);
  store.writeJson(f.info, { ...f.read(), rtstreams: { me: 'mic', them: 'speaker' } });
  f.replies.export = () => { f.sign('b1'); return asset; };
  await f.step(f.rec);
  assert.deepEqual(f.requests, [lookup, exportsAndRender[0]]);
  assert.equal(f.read().export.tracks[0].asset_id, asset.assetId);
  f.sign('a2');
  f.replies.export = { ...asset, assetId: 'other' };
  await f.step(f.make());
  assert.deepEqual(f.writes(), [exportsAndRender[0], ['export', 'a2', 'speaker'], ['render', 'a2']]);
});

test('a video name migration waits for the owner before lookup and mutation', async t => {
  const f = fixture(t, true);
  const label = { named: true, video_id: video.videoId };
  store.writeJson(f.info, { ...f.read(), title: 'Sync', label, export: { ...mix, video_id: video.videoId } });
  const calls = [];
  f.rec.newClient = key => ({
    videoName: async (collection, id) => { calls.push(['read', key, collection, id]); f.sign('b1'); return 'Sync'; },
    labelVideo: async (collection, id) => calls.push(['write', key, collection, id]),
  });
  f.sign('b1');
  await f.rec.renameOldVideos({ pauseMs: 0 });
  assert.deepEqual(calls, []);
  f.sign('a2');
  await f.rec.renameOldVideos({ pauseMs: 0 });
  assert.deepEqual(calls, [['read', 'a2', 'collection-a', video.videoId]]);
  assert.deepEqual(f.read().label, label);
});

for (const step of ['export', 'render', 'download', 'upload']) {
  for (const fault of ['lost', 'malformed']) {
    test(step + ' with a ' + fault + ' reply stays held across relaunch', async t => {
      const saving = step === 'download' || step === 'upload';
      const f = fixture(t, saving);
      f.replies[step] = () => {
        if (fault === 'lost') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return { status: 'done' };
      };
      await f.step(f.rec);
      await f.rec.shutdown();
      await f.step(f.make());
      const expected = saving ? downloadAndSave : exportsAndRender;
      assert.deepEqual(f.writes(), expected.slice(0, expected.findIndex(([op]) => op === step) + 1));
      assert.ok(f.read().media_pending);
    });
  }
}

for (const op of ['render', 'download', 'upload']) {
  for (const status of [403, 404, 429, 503]) {
    test(op + ' status ' + status + ' keeps the accepted job across relaunch', async t => {
      const f = fixture(t, op !== 'render');
      f.replies[op] = pending(op);
      const check = op + 'Status';
      f.replies[check] = () => { throw Object.assign(new Error('temporary'), { response: { status, data: { status: 'error', message: 'Forbidden' } } }); };
      await f.step(f.rec);
      await f.step(f.rec);
      await f.rec.shutdown();
      if (status < 500) {
        const due = f.read().export.status_check.next_at;
        t.mock.method(Date, 'now', () => due);
      }
      f.replies[check] = op === 'render' ? { status: 'done', streamUrl: stream } : op === 'download' ? file : video;
      await f.step(f.make());
      assert.deepEqual(f.writes(), op === 'render' ? exportsAndRender : downloadAndSave);
      const read = [check, 'a1', pending(op).jobUrl];
      assert.deepEqual(f.requests.filter(([name]) => name === check), [read, read]);
    });
  }
}

test('quit waits for a dispatched save and its local receipt before exit', async t => {
  const f = fixture(t, true);
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  f.replies.upload = () => { entered.resolve(); return reply.promise; };
  const step = f.step(f.rec);
  await entered.promise;
  const exit = f.rec.shutdown({ deadline: performance.now() + 1500 });
  setTimeout(() => reply.resolve(pending('upload')), 25);
  await exit;
  assert.equal(f.read().export.save.job_url, pending('upload').jobUrl);
  await step;
  await f.step(f.make());
  assert.deepEqual(f.writes(), downloadAndSave);
});

test('quit deadline leaves an unanswered save held on the next launch', async t => {
  const f = fixture(t, true);
  const entered = Promise.withResolvers();
  f.replies.upload = () => { entered.resolve(); return new Promise(() => {}); };
  f.step(f.rec);
  await entered.promise;
  await f.rec.shutdown({ deadline: performance.now() + 25 });
  f.replies.upload = video;
  await f.step(f.make());
  assert.deepEqual(f.writes(), downloadAndSave);
  assert.ok(f.read().media_pending);
});

for (const adopt of [false, true]) {
  test('an ownerless recording requires verified capture ownership' + (adopt ? ' after page adoption' : ''), async t => {
    const f = fixture(t, true);
    const { page_owner, media_owner, ...legacy } = f.read();
    store.writeJson(f.info, legacy);
    f.sign('b1');
    if (adopt) store.writeJson(f.info, { ...legacy, page_owner: 'b' });
    await f.rec.shutdown();
    f.rec = f.make();
    const make = f.rec.newClient;
    const checks = [];
    let user = 'b';
    f.rec.d.auth.status = () => ({ signedIn: true, userId: user });
    f.rec.newClient = key => ({
      ...make(key),
      ownsCapture: async (session, collection, account) => {
        checks.push([key, session, collection, account]);
        return account === 'a';
      },
    });
    await f.step(f.rec);
    assert.deepEqual(f.writes(), []);
    user = 'a';
    f.sign('a1');
    await f.step(f.rec);
    assert.deepEqual(checks, [['b1', 'session-a', 'collection-a', 'b'], ['a1', 'session-a', 'collection-a', 'a']]);
    assert.deepEqual(f.writes(), downloadAndSave);
    assert.equal(f.read().media_owner, 'a');
  });
}

for (const url of ['https://example.invalid/track-status', null]) {
  test('an accepted track export ' + (url ? 'resumes its job' : 'without a job address stays held') + ' on relaunch', async t => {
    const f = fixture(t);
    f.replies.export = V.exportAnswer({ success: true, status: 'processing', data: { outputUrl: url } });
    await f.step(f.rec);
    await f.rec.shutdown();
    f.replies.exportStatus = V.exportAnswer({ status: 'done', response: { success: true, data: { audioId: asset.assetId, duration: 120 } } });
    await f.step(f.make());
    assert.deepEqual(f.writes(), url ? exportsAndRender : exportsAndRender.slice(0, 1));
    assert.deepEqual(f.requests.filter(([op]) => op === 'exportStatus'), url ? [['exportStatus', 'a1', url]] : []);
    if (!url) assert.ok(f.read().media_pending);
  });
}

for (const failure of ['refusal', 'terminal job failure']) {
  test('a save ' + failure + ' reuses the confirmed MP4 on relaunch', async t => {
    const f = fixture(t, true);
    if (failure === 'refusal') {
      f.replies.upload = () => { throw Object.assign(new Error('busy'), { response: { status: 429 } }); };
    } else {
      f.replies.uploadStatus = () => V.uploadAnswer({ status: 'failed', message: 'Failed' });
    }
    await f.step(f.rec);
    if (failure !== 'refusal') await f.step(f.rec);
    await f.rec.shutdown();
    f.replies.upload = video;
    await f.step(f.make());
    assert.deepEqual(f.writes(), [...downloadAndSave, downloadAndSave[1]]);
    assert.equal(f.read().export.video_id, video.videoId);
  });
}

function legacyPage(t) {
  const f = fixture(t, true);
  const { media_owner, ...info } = f.read();
  const page = { ...info, shared_page: { id: 'original' }, page_pending: {}, export: { status: 'ready', stream_url: stream } };
  store.writeJson(f.info, page);
  return { ...f, page };
}

test('Quit has no pending page while legacy proof is unavailable', async t => {
  const f = legacyPage(t);
  const delayed = Promise.withResolvers();
  f.replies.owner = () => delayed.promise;
  f.rec.resumeExportPolls();
  await tick(10);
  assert.equal(f.rec.pages.jobs.size, 0);
  assert.deepEqual(f.rec.notReady({ forQuit: true }), []);
  await f.rec.shutdown();
  delayed.resolve(true);
  await tick(5);
  assert.deepEqual(f.read(), f.page);
  assert.deepEqual(f.requests, [['owner', 'a1', 'session-a', 'collection-a', 'a']]);
});

test('an unverified legacy page stays visible and openable without replacement or removal', async t => {
  const f = legacyPage(t);
  const sent = [];
  f.rec.pages.fetch = async (...args) => { sent.push(args); return Response.json({ id: 'replacement' }); };
  f.rec.resumeExportPolls();
  await tick(5);
  const copy = await f.rec.share({ meeting: id, what: 'page' });
  assert.match(copy.page.url, /\/original$/);
  assert.equal((await f.rec.pages.update(id, { immediate: true })).ok, false);
  assert.equal((await f.rec.pages.remove(id)).ok, false);
  assert.deepEqual(f.read(), f.page);
  assert.deepEqual(sent, []);
});

test('legacy proof on the next launch adopts the existing page once', async t => {
  const f = legacyPage(t);
  f.rec.resumeExportPolls();
  await tick(10);
  assert.deepEqual(f.read(), f.page);
  await f.rec.shutdown();
  f.replies.owner = true;
  const rec = f.make();
  const resumed = [];
  rec.pages.update = meeting => resumed.push(meeting);
  rec.resumeExportPolls();
  await until(() => resumed.length);
  assert.deepEqual(resumed, [id]);
  assert.equal(f.read().media_owner, 'a');
  assert.equal(f.read().shared_page.id, 'original');
  await rec.shutdown();
  const last = f.make();
  last.pages.update = () => {};
  last.resumeExportPolls();
  await tick(5);
  assert.deepEqual(f.requests.map(([op]) => op), ['owner', 'owner']);
});

test('a bounded legacy check ignores late proof and a settled denial survives relaunch', async t => {
  const f = fixture(t, true);
  const { media_owner, ...info } = f.read();
  store.writeJson(f.info, info);
  const delayed = Promise.withResolvers();
  f.rec.t.ownerCheckMs = 20;
  f.replies.owner = () => delayed.promise;
  await f.step(f.rec);
  delayed.resolve(true);
  await f.step(f.rec);
  assert.deepEqual(f.read(), info);
  await f.rec.shutdown();
  f.replies.owner = false;
  await f.step(f.make());
  await f.step(f.make());
  assert.deepEqual(f.requests, Array(2).fill(['owner', 'a1', 'session-a', 'collection-a', 'a']));
});

test('pre-upgrade page adoption cannot authorize a library rename', async t => {
  const f = fixture(t, true);
  const { media_owner, ...info } = f.read();
  const label = { named: true, video_id: video.videoId };
  store.writeJson(f.info, { ...info, page_owner: 'b', label });
  f.sign('b1');
  f.replies.owner = false;
  await f.make().renameOldVideos({ pauseMs: 0 });
  assert.deepEqual(f.requests, [['owner', 'b1', 'session-a', 'collection-a', 'b']]);
  assert.deepEqual(f.read().label, label);
});

test('pre-upgrade page adoption cannot authorize a native relay', async t => {
  const f = fixture(t);
  const { media_owner, ...info } = f.read();
  store.writeJson(f.info, { ...info, page_owner: 'b', capture_local: true, export: { status: 'pending', stage: 'delivering' } });
  f.sign('b1');
  f.replies.owner = false;
  const rec = f.make();
  const sent = [];
  const capture = { binaryManager: { sendCommand: async (...args) => sent.push(args) } };
  rec.delivery.setJob('session-a', { recordingId: 'recording-a', state: 'waiting' });
  rec.resumeExportPolls();
  await tick(5);
  await rec.delivery.relay(capture, 'session-a', { asked: true });
  assert.deepEqual(f.requests, [['owner', 'b1', 'session-a', 'collection-a', 'b']]);
  assert.deepEqual(sent, []);
});

test('an exact legacy session with a video but no user recovers playback only', async t => {
  const f = fixture(t);
  const { media_owner, page_owner, ...legacy } = f.read();
  store.writeJson(f.info, legacy);
  const data = { id: legacy.capture_session_id, collectionId: legacy.collection_id, exportedVideoId: video.videoId };
  const client = new V.VideoDB({ sdk: { connect: () => ({ vhttp: { get: async () => ({ success: true, data }) } }) } });
  assert.equal(await client.ownsCapture('other', data.collectionId, 'a'), null);
  assert.equal(await client.ownsCapture(data.id, 'other', 'a'), null);
  f.replies.owner = await client.ownsCapture(data.id, data.collectionId, 'a');
  f.replies.links = { streamUrl: stream };
  await f.step(f.rec);
  assert.deepEqual(f.requests, [['owner', 'a1', 'session-a', 'collection-a', 'a'], ['links', 'a1', 'collection-a', video.videoId]]);
  assert.equal(f.read().export.stream_url, stream);
  assert.equal(f.read().media_owner, undefined);
  assert.equal(f.read().page_pending, undefined);
});

test('opening a timed-out mix resumes the accepted render instead of starting over', async t => {
  const f = fixture(t);
  await f.step(f.rec);
  f.rec.t.mixRenderWaitMs = 0;
  f.rec.exportFailed(id, 'timeout');
  assert.equal(f.read().export.status, 'failed');
  await f.rec.shutdown();
  const next = f.make();
  await next.recheckExport(id);
  await f.step(next);
  assert.deepEqual(f.writes(), exportsAndRender);
  assert.deepEqual(f.requests.at(-1), ['renderStatus', 'a1', pending('render').jobUrl]);
});

for (const action of ['take down', 'restore', 'offline', 'wrong account', 'changed target']) {
  test('explicit legacy page action verifies ownership on demand for ' + action, async t => {
    const f = legacyPage(t);
    const info = f.read();
    delete info.page_pending;
    if (action === 'restore') {
      info.page_removed = true;
      delete info.shared_page;
    }
    store.writeJson(f.info, info);
    const sent = [];
    f.rec.pages.fetch = async (url, init) => {
      sent.push([init.method, init.headers['x-access-token']]);
      return Response.json({ id: 'restored' });
    };
    f.rec.resumeExportPolls();
    await tick(5);
    assert.deepEqual(f.requests, []);
    f.replies.owner = () => {
      if (action === 'offline') throw new Error('offline');
      if (action === 'changed target') store.writeJson(f.info, { ...info, shared_page: { id: 'new' } });
      return action !== 'wrong account';
    };
    const takeDown = () => f.rec.unsharePage({ meeting: id });
    const result = action === 'restore' ? await f.rec.share({ meeting: id, what: 'page' }) : await takeDown();
    assert.deepEqual(f.requests, [['owner', 'a1', 'session-a', 'collection-a', 'a']]);
    if (action === 'restore') {
      assert.equal(result.ok, true);
      assert.deepEqual(sent, [['POST', 'a1']]);
      assert.equal(f.read().shared_page.id, 'restored');
    } else if (action === 'take down') {
      assert.equal(result.message, 'Page taken down');
      assert.deepEqual(sent, [['DELETE', 'a1']]);
    } else {
      assert.equal(result.ok, false);
      assert.equal(result.message, action === 'wrong account'
        ? 'This page belongs to another account. Sign in with that account to take it down.'
        : "Couldn't take down this page right now. Try again later.");
      assert.deepEqual(sent, []);
      assert.equal(f.read().shared_page.id, action === 'changed target' ? 'new' : 'original');
      if (action === 'offline') {
        f.replies.owner = true;
        assert.equal((await takeDown()).message, 'Page taken down');
        assert.deepEqual(sent, [['DELETE', 'a1']]);
      }
    }
  });
}

for (const saving of [false, true]) {
  test('verified legacy recovery respects the age limit for ' + (saving ? 'saving' : 'mixing'), async t => {
    const f = fixture(t, saving);
    const { media_owner, ...info } = f.read();
    const ended = Date.now() - 8 * 86400000;
    store.writeJson(f.info, { ...info, ended_at: new Date(ended).toISOString(), started_at: new Date(ended - 120000).toISOString() });
    f.replies.owner = true;
    f.rec.t.exportFastMs = 5;
    f.rec.saveVideo = Recorder.prototype.saveVideo.bind(f.rec);
    f.rec.resumeExportPolls();
    await tick(80);
    assert.equal(f.read().media_owner, 'a');
    assert.deepEqual(f.writes(), []);
    if (!saving) assert.ok(f.requests.some(([op]) => op === 'lookup'));
  });
}

for (const op of ['export', 'render', 'download', 'upload']) {
  test(op + ' status refusals back off across launches, release Quit and stop without replay', async t => {
    const saving = ['download', 'upload'].includes(op);
    const f = fixture(t, saving);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.replies[op] = op === 'export' ? { state: 'processing', jobUrl: pending(op).jobUrl } : pending(op);
    const read = op + 'Status';
    f.replies[read] = () => { throw Object.assign(new Error('unavailable'), { response: { status: 403 } }); };
    let rec = f.rec;
    await f.step(rec);
    const expected = [...f.writes()];
    if (!saving) {
      rec.indexRecording(id, f.read());
      assert.deepEqual(rec.notReady({ forQuit: true }), [id]);
    }
    const checks = () => f.requests.filter(([name]) => name === read);
    for (const [i, delay] of [30000, 120000, 600000, null].entries()) {
      await f.step(rec);
      assert.equal(checks().length, i + 1);
      const info = f.read();
      assert.equal(info.export.status_check.next_at, delay ? now + delay : null);
      assert.deepEqual(rec.notReady({ forQuit: true }), []);
      await rec.shutdown();
      rec = f.make();
      rec.indexRecording(id, f.read());
      assert.deepEqual(rec.notReady({ forQuit: true }), []);
      await f.step(rec);
      assert.equal(checks().length, i + 1);
      if (delay) now += delay;
    }
    assert.deepEqual(checks(), Array(4).fill([read, 'a1', pending(op).jobUrl]));
    assert.deepEqual(f.writes(), expected);
    const exp = f.read().export;
    if (saving) {
      assert.equal(exp.save.status, 'failed');
      assert.equal(exp.status, 'ready');
      assert.equal(exp.stream_url, stream);
    } else {
      const R = require('../lib/review');
      const html = require('./review-fixture')(R.buildReview(R.loadMeeting(path.dirname(f.info))));
      assert.match(html, /The recording could not be prepared\./);
    }
  });
}

test('generic gateway advice after an accepted track keeps the intent on relaunch', async t => {
  const f = fixture(t);
  const client = new V.VideoDB({ sdk: { connect: () => ({ vhttp: { post: async () => {
    throw Object.assign(new Error('Service unavailable'), { response: { status: 503, data: { message: 'Try again shortly.' } } });
  } } }) } });
  f.replies.export = () => client.exportStream('mic');
  await f.step(f.rec);
  await f.rec.shutdown();
  await f.step(f.make());
  assert.deepEqual(f.writes(), [exportsAndRender[0]]);
  assert.ok(f.read().media_pending);
});

test('a legacy session with an unusable player and no stream stays pending', async t => {
  const f = fixture(t);
  const { media_owner, ...legacy } = f.read();
  store.writeJson(f.info, legacy);
  f.replies.owner = { videoId: video.videoId };
  f.replies.links = { playerUrl: 'http://player.videodb.io/watch?v=legacy' };
  await f.step(f.rec);
  assert.equal(f.read().export.status, 'pending');
  assert.deepEqual(f.requests.map(([op]) => op), ['owner', 'links']);
});

test('a busy ownership checkpoint saves the verified answer without a second lookup', async t => {
  const f = fixture(t, true);
  const { media_owner, ...legacy } = f.read();
  store.writeJson(f.info, legacy);
  f.replies.owner = true;
  const write = store.writeJson;
  let faults = 0;
  t.mock.method(store, 'writeJson', (target, value, ...args) => {
    if (target === f.info && value.media_owner && faults < 4) {
      faults++;
      throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
    }
    return write(target, value, ...args);
  });
  await f.step(f.rec);
  assert.deepEqual(f.writes(), []);
  await f.step(f.rec);
  assert.equal(faults, 4);
  assert.equal(f.read().media_owner, 'a');
  assert.deepEqual(f.requests, [['owner', 'a1', 'session-a', 'collection-a', 'a'], ...downloadAndSave]);
});

for (const op of ['export', 'render', 'download', 'upload']) {
  test(op + ' replacement after a refused read and terminal result starts with its own status budget', async t => {
    const saving = op === 'download' || op === 'upload';
    const f = fixture(t, saving);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const queued = name => op === 'export' ? { state: 'processing', jobUrl: pending(name).jobUrl } : pending(name);
    const check = op + 'Status';
    const refused = () => { throw Object.assign(new Error('bad request'), { response: { status: 400, data: { status: 'failed' } } }); };
    f.replies[op] = queued(op);
    f.replies[check] = refused;
    await f.step(f.rec);
    const original = f.writes();
    await f.step(f.rec);
    await f.rec.shutdown();
    now = f.read().export.status_check.next_at;
    const next = f.make();
    f.replies[check] = () => V[op + 'Answer']({ status: 'failed' });
    f.replies[op] = queued('replacement');
    await f.step(next);
    assert.equal(f.read().export.status_check, undefined);
    if (!saving) assert.deepEqual(next.notReady({ forQuit: true }), [id]);
    if (op !== 'render') await f.step(next);
    assert.deepEqual(f.writes(), [...original, original.at(-1)]);
    f.replies[check] = refused;
    await f.step(next);
    const budget = f.read().export.status_check;
    assert.equal(budget.url, pending('replacement').jobUrl);
    assert.equal(budget.attempt, 1);
    assert.equal(budget.next_at, now + 30000);
    assert.deepEqual(next.notReady({ forQuit: true }), []);
  });
}

for (const change of ['switch', 'supersede', 'switch and supersede']) {
  test('a busy native link commit resumes only the original job after ' + change, async t => {
    const f = fixture(t);
    const original = { ...f.read(), capture_local: true, export: { status: 'pending', stage: 'linking', video_id: 'm-aaa', source: 'file' } };
    const replacement = { ...original, capture_session_id: 'session-b', collection_id: 'collection-b',
      media_owner: change.includes('switch') ? 'b' : 'a', page_owner: change.includes('switch') ? 'b' : 'a',
      export: { status: 'pending', stage: 'delivering' } };
    store.writeJson(f.info, original);
    f.replies.links = { streamUrl: stream };
    let busy = true;
    let resume = false;
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
      if (target === f.info && busy && new Error().stack.includes('Recorder.recordingReady')) {
        busy = false;
        if (!resume) queueMicrotask(() => {
          if (change.includes('switch')) f.sign('b1');
          if (change.includes('supersede')) store.writeJson(f.info, replacement);
        });
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return read(target, ...args);
    });
    await f.step(f.rec);
    assert.equal(busy, false);
    assert.deepEqual(f.read(), change.includes('supersede') ? replacement : original);
    assert.deepEqual(f.requests, [['links', 'a1', 'collection-a', 'm-aaa']]);
    store.writeJson(f.info, original);
    f.sign('a2');
    const next = f.make();
    resume = true;
    busy = true;
    await f.step(next);
    assert.equal(busy, false);
    assert.equal(f.read().export.status, 'ready');
    assert.equal(f.read().export.video_id, 'm-aaa');
    assert.deepEqual(f.requests.slice(1), [['links', 'a2', 'collection-a', 'm-aaa'], ['label', 'a2', 'collection-a', 'm-aaa']]);
  });
}

for (const source of ['server export', 'finished mix']) {
  test('a busy ' + source + ' commit discards a result for a superseded capture', async t => {
    const f = fixture(t);
    const record = { status: 'ready', source: 'mix', stream_url: stream };
    if (source === 'server export') f.replies.lookup = { ready: true, videoId: 'm-aaa', streamUrl: stream };
    else store.writeJson(f.info, { ...f.read(), export: { status: 'pending', stage: 'rendered', result: record } });
    const replacement = { ...f.read(), capture_session_id: 'session-b', export: { status: 'pending' } };
    const read = fs.readFileSync;
    let busy = true;
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
      if (target === f.info && busy && new Error().stack.includes('Recorder.recordingReady')) {
        busy = false;
        queueMicrotask(() => store.writeJson(f.info, replacement));
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return read(target, ...args);
    });
    await f.step(f.rec);
    assert.equal(busy, false);
    assert.deepEqual(f.read(), replacement);
    assert.deepEqual(f.requests, source === 'server export' ? [lookup] : []);
  });
}

for (const op of ['links', 'lookup', 'name']) {
  for (const change of ['switch', 'generation', 'revision']) {
    test(op + ' 401 after ' + change + ' requests no renewal', async t => {
      const f = fixture(t);
      if (op === 'links') store.writeJson(f.info, { ...f.read(), capture_local: true, export: { status: 'pending', stage: 'linking', video_id: 'm-old' } });
      if (op === 'name') store.writeJson(f.info, { ...f.read(), label: { named: true, video_id: 'm-old' } });
      const requests = [];
      const credential = f.rec.d.auth.credential;
      f.rec.d.auth.credential = options => {
        requests.push(options?.refresh ? 'renew' : 'acquire');
        return credential();
      };
      f.replies[op] = () => {
        if (change === 'switch') f.sign('b1');
        if (change === 'generation') f.rec.forgetCredits(false);
        if (change === 'revision') store.writeJson(f.info, { ...f.read(), capture_session_id: 'new' });
        throw Object.assign(new Error('expired'), { response: { status: 401 } });
      };
      if (op === 'name') await f.rec.renameOldVideos({ pauseMs: 0 });
      else await f.step(f.rec);
      assert.deepEqual(requests, ['acquire']);
      assert.deepEqual(f.requests, [op === 'lookup' ? lookup : [op, 'a1', 'collection-a', 'm-old']]);
    });
  }
}

test('a library migration for another account never asks for a credential', async t => {
  const f = fixture(t);
  store.writeJson(f.info, { ...f.read(), label: { named: true, video_id: 'm-old' } });
  f.sign('b1');
  const credential = t.mock.method(f.rec.d.auth, 'credential');
  await f.rec.renameOldVideos({ pauseMs: 0 });
  assert.equal(credential.mock.callCount(), 0);
  assert.deepEqual(f.requests, []);
});

test('the sender rechecks the waiting file after pausing call detection and before requesting credentials', async t => {
  const f = fixture(t);
  store.writeJson(f.info, { ...f.read(), capture_local: true, export: { status: 'pending', stage: 'delivering' } });
  f.rec.d.CaptureClient = class {};
  f.rec.delivery.setJob('session-a', { recordingId: 'recording-a', state: 'waiting' });
  const credential = t.mock.method(f.rec.d.auth, 'credential');
  f.rec.quietCallWatch = async () => f.sign('b1');
  assert.equal(await f.rec.openSender(), null);
  assert.equal(credential.mock.callCount(), 0);
  assert.deepEqual(f.requests, []);
});

for (const [op, lockedAt] of [['export', 4], ['upload', 4], ['export', 1], ['upload', 2], ['render', 3]]) {
  test(op + ' refusal ' + lockedAt + ' survives a locked meeting through exit', async t => {
    const saving = op === 'upload';
    const f = fixture(t, saving);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.replies[op] = op === 'export' ? { state: 'processing', jobUrl: pending(op).jobUrl } : pending(op);
    const status = op + 'Status';
    f.replies[status] = () => { throw Object.assign(new Error('busy'), { response: { status: 429 } }); };
    await f.step(f.rec);
    const writes = f.writes();
    const delays = [30000, 120000, 600000, null];
    for (let i = 1; i < lockedAt; i++) {
      await f.step(f.rec);
      now += delays[i - 1];
    }
    const write = store.writeJson;
    let locked = true, faults = 0;
    t.mock.method(store, 'writeJson', (target, value, ...args) => {
      if (locked && target === f.info && value.export?.status_check?.attempt === lockedAt) {
        throw Object.assign(new Error('busy'), { code: ++faults % 2 ? 'EBUSY' : 'EAGAIN' });
      }
      return write(target, value, ...args);
    });
    await f.step(f.rec);
    await f.rec.shutdown();
    assert.equal(faults, 4);
    locked = false;
    const deadline = lockedAt === 4 ? null : now + delays[lockedAt - 1];
    now += 1000;
    const next = f.make();
    await f.step(next);
    assert.deepEqual(f.requests.filter(([name]) => name === status), Array(lockedAt).fill([status, 'a1', pending(op).jobUrl]));
    assert.deepEqual(f.writes(), writes);
    assert.equal(f.read().export.status_check.next_at, deadline);
    assert.deepEqual(next.notReady({ forQuit: true }), []);
  });
}

test('an unreadable meeting after a status refusal keeps the first deadline in memory', async t => {
  const f = fixture(t);
  let now = Date.now(), busy = false;
  t.mock.method(Date, 'now', () => now);
  f.replies.export = { state: 'processing', jobUrl: pending('export').jobUrl };
  await f.step(f.rec);
  const read = store.readJson;
  t.mock.method(store, 'readJson', (target, ...args) => busy && target === f.info ? null : read(target, ...args));
  f.replies.exportStatus = () => {
    busy = true;
    throw Object.assign(new Error('busy'), { response: { status: 429 } });
  };
  await f.step(f.rec);
  busy = false;
  now += 1000;
  await f.step(f.rec);
  assert.deepEqual(f.requests.filter(([name]) => name === 'exportStatus'), [['exportStatus', 'a1', pending('export').jobUrl]]);
  assert.equal(f.read().export.status_check.next_at, now + 29000);
});

for (const [op, change] of [['export', 'busy'], ['upload', 'busy'], ['upload', 'shutdown'], ['export', 'switch'], ['upload', 'switch during renewal']]) {
  test(op + ' keeps the original 401 after ' + change + ' blocks the next request', async t => {
    const f = fixture(t, op === 'upload');
    let now = Date.now(), busy = false;
    t.mock.method(Date, 'now', () => now);
    f.replies[op] = op === 'export' ? { state: 'processing', jobUrl: pending(op).jobUrl } : pending(op);
    await f.step(f.rec);
    const read = store.readJson;
    t.mock.method(store, 'readJson', (target, ...args) => busy && target === f.info ? null : read(target, ...args));
    const credential = f.rec.d.auth.credential;
    let renewals = 0;
    f.rec.d.auth.credential = async options => {
      if (options?.refresh) {
        renewals++;
        f.sign('b1');
      }
      return credential();
    };
    const status = op + 'Status';
    f.replies[status] = () => {
      if (change === 'busy') busy = true;
      if (change === 'switch') f.sign('b1');
      if (change === 'shutdown') f.rec.quitting = true;
      throw Object.assign(new Error('expired'), { response: { status: 401 } });
    };
    await f.step(f.rec);
    await f.rec.shutdown();
    busy = false;
    f.sign('a1');
    now += 1000;
    f.replies[status] = pending(op);
    await f.step(f.make());
    assert.equal(renewals, change === 'switch during renewal' ? 1 : 0);
    assert.deepEqual(f.requests.filter(([name]) => name === status), [[status, 'a1', pending(op).jobUrl]]);
    assert.equal(f.read().export.status_check.next_at, now + 29000);
  });
}

for (const reply of ['refusal', 'download', 'upload', 'video']) {
  test('launch preserves the ' + reply + ' receipt while repairing a stream-only mix', async t => {
    const f = fixture(t, true);
    let now = Date.now(), locked = false;
    t.mock.method(Date, 'now', () => now);
    const write = store.writeJson;
    t.mock.method(store, 'writeJson', (target, value, ...args) => {
      if (locked && target === f.info) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return write(target, value, ...args);
    });
    if (reply === 'refusal') await f.step(f.rec);
    const op = reply === 'refusal' ? 'uploadStatus' : reply === 'download' ? 'download' : 'upload';
    f.replies[op] = () => {
      locked = true;
      if (reply === 'refusal') throw Object.assign(new Error('busy'), { response: { status: 429 } });
      return reply === 'video' ? video : pending(reply);
    };
    await f.step(f.rec);
    await f.rec.shutdown();
    locked = false;
    now += 1000;
    Object.assign(f.replies, { download: file, upload: video, uploadStatus: video });
    const next = f.make();
    next.resumeExportPolls();
    for (let i = 0; i < 3; i++) await f.step(next);
    assert.deepEqual(f.writes(), downloadAndSave);
    assert.ok(f.read().export.player_url);
    assert.equal(f.read().media_pending, undefined);
    if (reply === 'refusal') {
      assert.deepEqual(f.requests.filter(([name]) => name === op), [[op, 'a1', pending('upload').jobUrl]]);
      assert.equal(f.read().export.status_check.next_at, now + 29000);
    } else assert.equal(f.read().export.video_id, video.videoId);
  });
}

const clipRange = { meeting: id, start: '00:01', end: '00:10' };
const clipReady = { status: 'done', streamUrl: stream };
for (const change of ['switch', 'shutdown', 'busy']) {
  test('an accepted mixed clip survives ' + change + ' before the first status read', async t => {
    const f = actionFixture(t, 'mixed clip');
    f.rec.t.clipWaitMs = 10;
    const started = Promise.withResolvers(), reply = Promise.withResolvers();
    let busy = false;
    const read = store.readJson;
    t.mock.method(store, 'readJson', (target, ...args) => {
      if (target === f.info && busy) { busy = false; return null; }
      return read(target, ...args);
    });
    f.replies.render = () => { started.resolve(); return reply.promise; };
    const first = f.run();
    await started.promise;
    if (change === 'switch') f.sign('b1');
    if (change === 'shutdown') f.rec.quitting = true;
    if (change === 'busy') busy = true;
    reply.resolve(pending('clip'));
    await first;
    await f.rec.shutdown();
    f.sign('b1');
    const other = f.make();
    other.t.clipWaitMs = 0;
    assert.equal((await other.clip(clipRange)).message, signInForClip);
    f.sign('a2');
    f.replies.renderStatus = f.replies.render = clipReady;
    const owner = f.make();
    owner.t.clipPollMs = 1;
    assert.ok((await owner.clip(clipRange)).ok);
    assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a2', pending('clip').jobUrl]]);
  });
}

test('a queued clip keeps its job when a status read is refused', async t => {
  const f = actionFixture(t, 'mixed clip');
  const clips = [{ start: '00:01', end: '00:10', status: 'rendering', job_url: pending('clip').jobUrl }];
  store.writeJson(f.info, { ...f.read(), clips });
  f.replies.renderStatus = () => { throw Object.assign(new Error('busy'), { response: { status: 429 } }); };
  assert.equal((await f.run()).message, "The clip isn't ready yet. Ask again in a moment.");
  assert.deepEqual(f.read().clips, clips);
  await f.rec.shutdown();
  f.replies.renderStatus = clipReady;
  const owner = f.make();
  owner.t.clipPollMs = 1;
  assert.ok((await owner.clip(clipRange)).ok);
  assert.deepEqual(f.requests, Array(2).fill(['renderStatus', 'a1', clips[0].job_url]));
});

test('two requests for one moment share the render and keep any newer job', async t => {
  const f = actionFixture(t, 'mixed clip');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.replies.render = () => { entered.resolve(); return release.promise; };
  const first = f.run();
  await entered.promise;
  const second = f.run();
  await tick(5);
  const clips = [{ start: '00:01', end: '00:10', status: 'rendering', job_url: pending('newer').jobUrl }];
  store.writeJson(f.info, { ...f.read(), clips });
  release.reject(Object.assign(new Error('refused'), { response: { status: 400 } }));
  await Promise.all([first, second]);
  assert.deepEqual(f.requests, [['render', 'a1']]);
  assert.deepEqual(f.read().clips, clips);
});

test('an empty stream does not make a playable clip', async t => {
  const f = actionFixture(t, 'clip');
  const sdk = { connect: () => ({ getCollection: async () => ({
    getVideo: async () => ({ generateStream: async () => null }),
  }) }) };
  f.rec.newClient = apiKey => new V.VideoDB({ apiKey, sdk });
  assert.deepEqual(await f.run(), { ok: false, status: 'failed', message: 'VideoDB could not make the clip. Try again.' });
  assert.equal(f.read().clips, undefined);
});

test('a manual title during collection lookup prevents sending the transcript', async t => {
  const f = actionFixture(t, 'title');
  let calls = 0;
  const sdk = { connect: () => ({ getCollection: async () => {
    store.writeJson(f.info, { ...f.read(), title: 'Manual', title_source: 'given' });
    return { generateText: async () => { calls++; } };
  } }) };
  f.rec.newClient = apiKey => new V.VideoDB({ apiKey, sdk });
  await f.run();
  assert.equal(calls, 0);
  assert.equal(f.read().title, 'Manual');
});

for (const step of ['title', 'label']) {
  test('rejected ' + step + ' after a switch never logs the transcript or title', async t => {
    const f = actionFixture(t, 'title');
    store.writeJson(f.info, { ...f.read(), label: { video_id: video.videoId, name: 'Meeting' } });
    const log = t.mock.method(f.rec, 'log');
    const reject = input => { f.sign('b1'); throw new Error('Rejected input ' + input); };
    f.rec.newClient = apiKey => ({
      apiKey, generateText: async (_, prompt) => step === 'title' ? reject(prompt) : { title: 'Release planning' },
      labelVideo: async (_, id, { name }) => reject(name),
    });
    await f.run().catch(error => f.rec.log('warn', String(error)));
    const logs = JSON.stringify(log.mock.calls.map(call => call.arguments));
    assert.doesNotMatch(logs, /work planned for this week|Release planning|Rejected input/);
    assert.match(logs, step === 'title' ? /kept the original title/ : /skipped the video name/);
  });
}

for (const state of ['done', 'processing']) {
  test('a ' + state + ' clip receipt takes precedence over an unrelated job for the same moment', async t => {
    const f = actionFixture(t, 'mixed clip');
    const started = Promise.withResolvers(), reply = Promise.withResolvers();
    f.replies.render = () => { started.resolve(); return reply.promise; };
    const first = f.run();
    await started.promise;
    const other = { start: '00:01', end: '00:10', status: 'rendering', job_url: pending('other').jobUrl, title: 'Other' };
    store.writeJson(f.info, { ...f.read(), clips: [other] });
    f.sign('b1');
    reply.resolve(state === 'done' ? clipReady : pending('original'));
    assert.equal((await first).message, signInForClip);
    await f.rec.shutdown();
    f.sign('a2');
    const next = f.make();
    next.t.clipPollMs = 1;
    f.replies.renderStatus = f.replies.render = clipReady;
    const result = await next.clip(clipRange);
    assert.ok(result.ok);
    assert.equal(result.title, null);
    assert.deepEqual(f.read().clips[0], other);
    const expected = [['render', 'a1']];
    if (state === 'processing') expected.push(['renderStatus', 'a2', pending('original').jobUrl]);
    assert.deepEqual(f.requests, expected);
    assert.deepEqual(await next.clip(clipRange), result);
    assert.deepEqual(f.read().clips[0], other);
    assert.deepEqual(f.requests, expected);
  });
}

for (const stage of ['rejection', 'switch on rejection', 'switch while indexing', 'switch on credit refusal']) {
  test('a video arriving after automatic naming keeps the title private on ' + stage, async t => {
    const f = actionFixture(t, 'title');
    const log = t.mock.method(f.rec, 'log');
    const credit = t.mock.method(f.rec, 'guardCredit', () => false);
    const sdk = { connect: () => ({ getCollection: async () => ({
      generateText: async () => ({ title: 'Release planning' }),
      getVideo: async () => ({
        async update({ name }) {
          f.requests.push(['update', name]);
          if (stage === 'switch while indexing') return;
          if (stage !== 'rejection') f.sign('b1');
          const status = stage === 'switch on credit refusal' ? 402 : 400;
          throw Object.assign(new Error('Invalid title ' + name), { response: { status } });
        },
        async indexSpokenWords() { f.sign('b1'); return { success: true }; },
      }),
    }) }) };
    f.rec.newClient = apiKey => new V.VideoDB({ sdk, apiKey });
    assert.equal(await f.run(), 'Release planning');
    await f.rec.labelVideo(id, video.videoId);
    assert.equal(f.requests.length, 1);
    assert.equal(f.read().label, undefined);
    assert.equal(credit.mock.callCount(), stage === 'rejection' ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /Invalid title|Release planning/);
  });
}

for (const change of ['busy receipt', 'switch', 'shutdown']) {
  test('the meeting keeps an accepted clip during a receipt lock and ' + change, async t => {
    const f = actionFixture(t, 'mixed clip');
    const write = store.writeJson;
    let faults = 0;
    t.mock.method(store, 'writeJson', (dest, value, ...args) => {
      if (path.basename(path.dirname(dest)) === 'media' && value.next?.jobUrl) {
        throw Object.assign(new Error('busy'), { code: ++faults % 2 ? 'EBUSY' : 'EAGAIN' });
      }
      return write(dest, value, ...args);
    });
    f.replies.render = () => {
      if (change === 'switch') f.sign('b1');
      if (change === 'shutdown') f.rec.quitting = true;
      return pending('accepted');
    };
    await f.run();
    await f.rec.shutdown();
    assert.ok(faults > 1);
    f.sign('a2');
    f.replies.renderStatus = clipReady;
    const next = f.make();
    next.t.clipPollMs = 1;
    assert.ok((await next.clip(clipRange)).ok);
    assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a2', pending('accepted').jobUrl]]);
    assert.equal(f.read().clip_receipts, undefined);
  });
}

test('a completed clip with an unusable stream does not repeat the render', async t => {
  const f = actionFixture(t, 'mixed clip');
  f.replies.render = () => V.renderAnswer({ status: 'done', data: { streamUrl: 'file:///unusable.m3u8' } });
  assert.equal((await f.run()).message, 'VideoDB could not make the clip. Try again.');
  await f.rec.shutdown();
  assert.equal((await f.make().clip(clipRange)).ok, false);
  assert.deepEqual(f.requests, [['render', 'a1']]);
  assert.equal(f.read().clips, undefined);
});

test('a collection lookup cannot send the transcript after the naming deadline', async t => {
  const f = actionFixture(t, 'title');
  const timer = setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 60000 ? 10 : ms, ...args));
  const lookup = Promise.withResolvers();
  let calls = 0;
  f.rec.newClient = apiKey => new V.VideoDB({ apiKey, sdk: { connect: () => ({ getCollection: () => lookup.promise }) } });
  assert.equal(await f.run(), null);
  lookup.resolve({ generateText: () => { calls++; } });
  await tick(1);
  assert.equal(calls, 0);
  assert.equal(f.read().title, 'Meeting');
});

for (const fault of ['read', 'remove pending', 'remove complete']) {
  test('a stale starting receipt cannot hide an exact clip after a busy ' + fault, async t => {
    const f = actionFixture(t, 'mixed clip');
    const write = store.writeJson;
    let file, hits = 0;
    const lock = t.mock.method(store, 'writeJson', (target, data, ...args) => {
      if (data.next?.status === 'starting') file = target;
      if (target === file && data.next?.jobUrl) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return write(target, data, ...args);
    });
    f.replies.render = pending('exact');
    assert.equal((await f.run()).status, 'pending');
    await f.rec.shutdown();
    lock.mock.restore();
    const read = store.readJson, remove = fs.rmSync;
    t.mock.method(store, 'readJson', (target, ...args) => {
      if (fault === 'read' && target === file && ++hits === 1) return null;
      return read(target, ...args);
    });
    t.mock.method(fs, 'rmSync', (target, ...args) => {
      if (fault !== 'read' && target === file && ++hits === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return remove(target, ...args);
    });
    const finish = fault === 'remove complete';
    const second = f.make();
    second.t.clipWaitMs = finish ? 100 : 0;
    second.t.clipPollMs = 1;
    f.replies.renderStatus = clipReady;
    assert.equal((await second.clip(clipRange)).ok, finish);
    assert.ok(hits);
    await second.shutdown();
    const third = f.make();
    third.t.clipPollMs = 1;
    assert.ok((await third.clip(clipRange)).ok);
    assert.equal(f.read().clips.length, 1);
    assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a1', pending('exact').jobUrl]]);
  });
}

for (const phase of ['lookup', 'update']) {
  test('automatic naming during video ' + phase + ' updates the name and indexes only once', async t => {
    const f = actionFixture(t, 'title');
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const pause = () => { entered.resolve(); return release.promise; };
    const names = [];
    let indexed = 0;
    const sdk = { connect: () => ({ getCollection: async () => {
      if (phase === 'lookup') await pause();
      return { getVideo: async () => ({
        async update({ name }) {
          names.push(name);
          if (phase === 'update') await pause();
        },
        async indexSpokenWords() { indexed++; return { success: true }; },
      }) };
    } }) };
    f.rec.newClient = apiKey => {
      const client = new V.VideoDB({ apiKey, sdk });
      client.generateText = async () => ({ title: 'Release planning' });
      return client;
    };
    const initial = f.rec.labelVideo(id, video.videoId);
    await entered.promise;
    assert.equal(await f.run(), 'Release planning');
    release.resolve();
    await initial;
    assert.equal(indexed, 1);
    assert.equal(names.length, phase === 'lookup' ? 1 : 2);
    assert.match(names.at(-1), /Release planning/);
    assert.equal(f.read().label.name, names.at(-1));
    assert.equal(f.read().label.indexed, true);
  });
}

test('an unreadable receipt cannot substitute another job with the same clip key', async t => {
  const f = actionFixture(t, 'mixed clip');
  const write = store.writeJson;
  let receipt, key;
  t.mock.method(store, 'writeJson', (target, value, ...args) => {
    if (value.next?.jobUrl) { receipt = target; key = value.revision; }
    return write(target, value, ...args);
  });
  f.replies.render = () => { f.sign('b1'); return pending('original'); };
  await f.run();
  await f.rec.shutdown();
  assert.ok(receipt && key);
  const other = { clip_key: key, start: '00:01', end: '00:10', status: 'rendering', job_url: pending('other').jobUrl };
  store.writeJson(f.info, { ...f.read(), clips: [other] });
  const read = fs.readFileSync;
  let locked = true;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === receipt && locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(target, ...args);
  });
  f.sign('a2');
  f.replies.renderStatus = clipReady;
  const next = f.make();
  next.t.clipPollMs = 1;
  assert.equal((await next.clip(clipRange)).status, 'pending');
  assert.deepEqual(f.requests, [['render', 'a1']]);
  locked = false;
  assert.ok((await next.clip(clipRange)).ok);
  assert.deepEqual(f.requests[1], ['renderStatus', 'a2', pending('original').jobUrl]);
  assert.deepEqual(f.read().clips[0], other);
});

for (const outcome of ['429', 'terminal start', 'terminal status', '503']) {
  for (const fault of ['read', 'unlink', 'write']) {
    test('clip ' + outcome + ' survives a busy receipt ' + fault + ' through relaunch', async t => {
      const f = actionFixture(t, 'mixed clip');
      const write = store.writeJson, read = store.readJson, remove = fs.rmSync;
      const media = target => path.basename(path.dirname(target)) === 'media';
      const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
      let locked = true, hits = 0;
      t.mock.method(store, 'writeJson', (target, data, ...args) => {
        if (locked && media(target) && data.next?.jobUrl) busy();
        if (locked && media(target) && fault === 'write' && data.next?.status === 'rejected') { hits++; busy(); }
        return write(target, data, ...args);
      });
      t.mock.method(store, 'readJson', (target, ...args) => {
        if (locked && fault === 'read' && media(target) && !hits++) return null;
        return read(target, ...args);
      });
      t.mock.method(fs, 'rmSync', (target, ...args) => {
        if (locked && fault === 'read' && media(target) && outcome !== 'terminal status') busy();
        if (locked && fault === 'unlink' && media(target) && !hits++) busy();
        return remove(target, ...args);
      });
      const terminal = () => V.renderAnswer({ status: 'failed' });
      const checking = outcome === 'terminal status';
      f.replies.render = checking ? pending('accepted') : () => {
        if (outcome === 'terminal start') return terminal();
        throw Object.assign(new Error('refused'), { response: { status: Number(outcome) } });
      };
      await f.run();
      await f.rec.shutdown();
      const next = f.make();
      next.t.clipPollMs = 1;
      if (checking) {
        f.replies.renderStatus = terminal;
        assert.equal((await next.clip(clipRange)).status, 'failed');
        await next.shutdown();
      }
      f.replies.render = clipReady;
      const fresh = checking ? f.make() : next;
      const first = await fresh.clip(clipRange);
      locked = false;
      await fresh.shutdown();
      const last = await f.make().clip(clipRange);
      if (outcome === '503') {
        assert.equal(first.status, 'pending');
        assert.equal(last.status, 'pending');
        assert.equal(f.writes().length, 1);
      } else {
        assert.ok(last.ok);
        assert.deepEqual(f.writes(), [['render', 'a1'], ['render', 'a1']]);
        assert.ok(hits > 0);
        if (fault === 'read' && !checking) assert.equal(first.status, 'pending');
      }
    });
  }
}

// The proposed outcome is never consumed when an accepted or unknown
// attempt already owns the range. Count every dispatch across cold starts.
for (const prior of ['none', 'accepted', 'rejected', 'unknown']) {
  for (const outcome of ['accepted', '429', '503', 'terminal']) {
    for (const fault of ['none', 'busy write', 'unreadable', 'switch']) {
      test(`clip matrix / ${prior} / ${outcome} / ${fault}`, async t => {
        const f = actionFixture(t, 'mixed clip');
        const old = pending('old'), next = pending('next');
        const expected = [];
        const write = store.writeJson, stat = fs.statSync;
        const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
        const refuse = status => { throw Object.assign(new Error('refused'), { response: { status } }); };
        const media = target => path.basename(path.dirname(target)) === 'media';
        const starts = [];
        let blockWrite = false, blockRead = false, oldBackup = prior === 'rejected' && outcome !== 'accepted';
        t.mock.method(store, 'writeJson', (target, data, ...args) => {
          if (media(target)) {
            if (oldBackup && data.next?.jobUrl === old.jobUrl) { oldBackup = false; busy(); }
            if (blockWrite === data.next?.status) { blockWrite = false; busy(); }
            if (data.next?.status === 'starting') starts.push([data.revision, data.next.attempt]);
          }
          return write(target, data, ...args);
        });
        t.mock.method(fs, 'statSync', (target, ...args) => {
          if (blockRead && media(target)) { blockRead = false; busy(); }
          return stat(target, ...args);
        });
        const run = async (rec, wait = false) => {
          rec.t.clipWaitMs = wait ? 500 : 0;
          rec.t.clipPollMs = 1;
          const result = await rec.clip(clipRange);
          await rec.shutdown();
          return result;
        };
        const replace = prior === 'none' || prior === 'rejected';
        const unknown = prior === 'unknown' || (replace && outcome === '503');
        const rejected = replace && (outcome === '429' || outcome === 'terminal');
        async function dispatch(rec, wait) {
          if (fault === 'busy write') {
            // An ambiguous response has no acknowledgement to write.
            blockWrite = unknown ? 'starting' : rejected ? 'rejected' : 'processing';
            if (unknown) {
              const before = f.requests.slice();
              await run(rec, wait);
              assert.deepEqual(f.requests, before);
              rec = f.make();
            }
          }
          const result = await run(rec, wait);
          assert.equal(blockWrite, false);
          return result;
        }
        if (prior !== 'none') {
          f.replies.render = () => {
            if (!replace && fault === 'switch') f.sign('b1');
            return prior === 'unknown' ? refuse(503) : old;
          };
          expected.push(['render', 'a1']);
          if (prior === 'rejected') {
            if (!oldBackup) assert.equal((await run(f.rec)).status, 'pending');
            f.replies.renderStatus = () => { f.sign('b1'); return V.renderAnswer({ status: 'failed' }); };
            const result = await run(oldBackup ? f.rec : f.make(), true);
            assert.equal(result.message, signInForClip);
            expected.push(['renderStatus', 'a1', old.jobUrl]);
          } else {
            const result = await dispatch(f.rec, false);
            if (fault === 'switch') assert.equal(result.message, signInForClip);
          }
        }
        f.sign('a2');
        f.replies.render = () => {
          if (fault === 'switch' && outcome !== 'terminal') f.sign('b1');
          return ['429', '503'].includes(outcome) ? refuse(Number(outcome)) : next;
        };
        f.replies.renderStatus = () => {
          if (fault === 'switch') f.sign('b1');
          return V.renderAnswer({ status: 'failed' });
        };
        if (replace) {
          const result = await dispatch(f.make(), outcome === 'terminal');
          if (fault === 'switch') assert.equal(result.message, signInForClip);
          expected.push(['render', 'a2']);
          if (outcome === 'terminal') expected.push(['renderStatus', 'a2', next.jobUrl]);
          assert.ok(!f.read().clips?.some(row => row.job_url === old.jobUrl));
          assert.ok(!JSON.stringify(f.read().clip_receipts || {}).includes(old.jobUrl));
        }
        assert.deepEqual(f.requests, expected);
        f.sign('a3');
        f.replies.render = f.replies.renderStatus = clipReady;
        if (fault === 'unreadable') {
          blockRead = true;
          assert.equal((await run(f.make(), true)).status, 'pending');
          assert.equal(blockRead, false);
          assert.deepEqual(f.requests, expected);
        }
        if (rejected) expected.push(['render', 'a3']);
        else if (!unknown) expected.push(['renderStatus', 'a3', replace ? next.jobUrl : old.jobUrl]);
        const final = await run(f.make(), true);
        assert.deepEqual(await run(f.make(), true), final);
        assert.deepEqual(f.requests, expected);
        assert.equal(starts.length, expected.filter(([method]) => method === 'render').length);
        assert.equal(new Set(starts.map(([, attempt]) => attempt)).size, starts.length);
        const [key, attempt] = starts.at(-1);
        const info = f.read();
        if (unknown) {
          assert.equal(final.status, 'pending');
          assert.deepEqual(info.clip_attempts[key], { id: attempt });
          assert.equal(info.clips?.length || 0, 0);
          const receipt = store.readJson(path.join(f.rec.d.dataDir, 'media', key + '.json'));
          assert.equal(receipt.next.status, 'starting');
          assert.equal(receipt.next.attempt, attempt);
          assert.ok(Number.isFinite(receipt.next.dispatched_at));
        } else {
          assert.ok(final.ok);
          assert.equal(info.clips.length, 1);
          assert.equal(info.clips[0].clip_attempt, attempt);
          assert.equal(info.clips[0].clip_key, key);
          assert.equal(info.clips[0].stream_url, stream);
          assert.equal(info.clip_receipts?.[key], undefined);
        }
      });
    }
  }
}

test('a rejected clip must retire durably before its replacement can start', async t => {
  const f = actionFixture(t, 'mixed clip');
  f.rec.t.clipWaitMs = 0;
  f.replies.render = pending('old');
  await f.run();
  const original = f.read().clips[0];
  const other = { ...original, clip_attempt: 'unrelated' };
  store.writeJson(f.info, { ...f.read(), clips: [other, original] });
  f.rec.t.clipWaitMs = 500;
  f.replies.renderStatus = () => { f.sign('b1'); return V.renderAnswer({ status: 'failed' }); };
  // The attempt ID separates two rows even when the URLs are identical.
  assert.equal((await f.run()).message, signInForClip);
  await f.rec.shutdown();
  f.sign('a2');
  const write = store.writeJson;
  let locked = true;
  t.mock.method(store, 'writeJson', (target, data, ...args) => {
    if (target === f.info && locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return write(target, data, ...args);
  });
  f.replies.render = clipReady;
  assert.equal((await f.make().clip(clipRange)).status, 'pending');
  assert.deepEqual(f.read().clips, [other, original]);
  assert.equal(f.writes().length, 1);
  locked = false;
  assert.ok((await f.make().clip(clipRange)).ok);
  assert.deepEqual(f.read().clips[0], other);
  assert.equal(f.read().clips.length, 2);
  assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a1', original.job_url], ['render', 'a2']]);
});

test('an old backup cannot authorize a poll when the current attempt is unknown', async t => {
  const f = actionFixture(t, 'mixed clip');
  f.replies.render = () => { throw Object.assign(new Error('unknown'), { response: { status: 503 } }); };
  await f.run();
  await f.rec.shutdown();
  const info = f.read();
  const key = Object.keys(info.clip_attempts)[0];
  const stale = { key, attempt: 'prior', ...pending('prior') };
  store.writeJson(f.info, { ...info, clip_receipts: { [key]: stale } });
  const read = store.readJson;
  let busy = true;
  t.mock.method(store, 'readJson', (file, ...args) => {
    if (busy && path.basename(path.dirname(file)) === 'media') { busy = false; return null; }
    return read(file, ...args);
  });
  f.replies.renderStatus = () => V.renderAnswer({ status: 'failed' });
  assert.equal((await f.make().clip(clipRange)).status, 'pending');
  assert.equal(busy, false);
  assert.equal((await f.make().clip(clipRange)).status, 'pending');
  assert.deepEqual(f.read().clip_attempts, info.clip_attempts);
  assert.deepEqual(f.requests, [['render', 'a1']]);
});

test('clip matrix / rejected / 503 / busy acceptance, retirement and reservation read', async t => {
  const f = actionFixture(t, 'mixed clip');
  const write = store.writeJson, read = store.readJson;
  let receipt, key, failCleanup = true, failRead = false;
  t.mock.method(store, 'writeJson', (target, data, ...args) => {
    if (data.next?.status === 'starting') { receipt = target; key = data.revision; }
    if (target === receipt && data.next?.jobUrl) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    if (target === f.info && key && failCleanup && !data.clip_receipts?.[key]) {
      failCleanup = false;
      throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
    }
    return write(target, data, ...args);
  });
  t.mock.method(store, 'readJson', (target, ...args) => {
    if (failRead && target === receipt) { failRead = false; return null; }
    return read(target, ...args);
  });
  f.replies.render = pending('original');
  assert.equal((await f.run()).status, 'pending');
  const backup = f.read().clip_receipts[key];
  assert.equal(backup.jobUrl, pending('original').jobUrl);
  await f.rec.shutdown();

  const second = f.make();
  second.t.clipPollMs = 1;
  f.replies.renderStatus = () => V.renderAnswer({ status: 'failed' });
  await second.clip(clipRange).catch(error => assert.equal(error.code, 'EAGAIN'));
  assert.equal(failCleanup, false);
  assert.equal(read(receipt).next.status, 'rejected');
  assert.deepEqual(f.read().clip_receipts[key], backup);
  f.replies.render = () => { throw Object.assign(new Error('unknown'), { response: { status: 503 } }); };
  await second.clip(clipRange);
  const active = read(receipt).next;
  assert.equal(active.status, 'starting');
  assert.notEqual(active.attempt, backup.attempt);
  await second.shutdown();

  failRead = true;
  const third = f.make();
  third.t.clipPollMs = 1;
  assert.equal((await third.clip(clipRange)).status, 'pending');
  assert.equal(failRead, false);
  assert.equal((await third.clip(clipRange)).status, 'pending');
  assert.deepEqual(read(receipt).next, active);
  assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a1', backup.jobUrl], ['render', 'a1']]);
  assert.deepEqual(f.read().clip_attempts[key], { id: active.attempt });
  assert.equal(f.read().clip_receipts?.[key], undefined);
});

test('clip matrix / older rejected receipt stuck / current pre-dispatch rejection', async t => {
  const f = actionFixture(t, 'mixed clip');
  const write = store.writeJson, remove = fs.rmSync;
  let receipt, key, busy = true;
  t.mock.method(store, 'writeJson', (target, data, ...args) => {
    if (data.next?.status === 'starting') {
      if (receipt && busy) throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
      receipt = target;
      key = data.revision;
    }
    return write(target, data, ...args);
  });
  t.mock.method(fs, 'rmSync', (target, ...args) => {
    if (busy && target === receipt) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return remove(target, ...args);
  });
  f.replies.render = () => { throw Object.assign(new Error('refused'), { response: { status: 429 } }); };
  await f.run();
  const first = f.read().clip_attempts[key];
  f.replies.render = clipReady;
  await f.run();
  const second = f.read().clip_attempts[key];
  assert.ok(first.rejected && second.rejected);
  assert.notEqual(second.id, first.id);
  assert.equal(store.readJson(receipt).next.attempt, first.id);
  assert.equal(f.requests.length, 1);
  await f.rec.shutdown();
  busy = false;
  assert.ok((await f.make().clip(clipRange)).ok);
  assert.deepEqual(f.requests, [['render', 'a1'], ['render', 'a1']]);
});

const holdLine = "Call.md couldn't confirm whether the clip was made. Ask again in two minutes to check.";
const warningLine = 'The clip may already exist. Making it again could use more credits. Make it again?';

function ambiguousClip(t) {
  const f = actionFixture(t, 'mixed clip');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.replies.render = () => { throw Object.assign(new Error('unknown'), { response: { status: 503 } }); };
  return { ...f, advance: ms => { now += ms; } };
}

for (const phase of ['before two minutes', 'after without confirmation', 'after with confirmation', 'relaunch during hold']) {
  test('clip matrix / 503 / ' + phase, async t => {
    const f = ambiguousClip(t);
    assert.equal((await f.run()).message, holdLine);
    let rec = f.rec;
    f.advance(60000);
    if (phase === 'relaunch during hold') {
      await rec.shutdown();
      rec = f.make();
    }
    f.advance(59999);
    const held = await rec.clip({ ...clipRange, makeAgain: 'yes' });
    assert.equal(held.message, holdLine);
    assert.equal(held.confirmation, undefined);
    assert.deepEqual(f.requests, [['render', 'a1']]);
    if (phase === 'before two minutes') return;
    f.advance(1);
    const prompt = await rec.clip(clipRange);
    assert.equal(prompt.status, 'confirmation_required');
    assert.equal(prompt.message, warningLine);
    assert.ok(prompt.confirmation);
    assert.deepEqual(await rec.clip(clipRange), prompt);
    assert.deepEqual(await rec.clip({ ...clipRange, makeAgain: 'yes' }), prompt);
    assert.deepEqual(f.requests, [['render', 'a1']]);
    if (phase === 'after without confirmation') return;
    const yes = { ...clipRange, makeAgain: prompt.confirmation };
    f.replies.render = clipReady;
    const results = await Promise.all([rec.clip(yes), rec.clip(yes)]);
    assert.ok(results.every(r => r.ok));
    assert.deepEqual(await f.make().clip(yes), results[0]);
    assert.deepEqual(f.requests, [['render', 'a1'], ['render', 'a1']]);
  });
}

test('a confirmation only spends once on the original account, recording, range and attempt', async t => {
  const f = ambiguousClip(t);
  await f.run();
  f.advance(120000);
  const prompt = await f.run();
  const yes = { ...clipRange, makeAgain: prompt.confirmation };
  f.sign('b1');
  assert.equal((await f.rec.clip(yes)).message, signInForClip);
  f.sign('a2');
  await f.rec.clip({ ...yes, end: '00:11' });
  const original = f.read();
  store.writeJson(f.info, { ...original, capture_session_id: 'replacement' });
  await f.rec.clip(yes);
  store.writeJson(f.info, original);
  assert.deepEqual(f.requests, [['render', 'a1']]);
  await f.rec.shutdown();
  const reopened = f.make();
  assert.equal((await reopened.clip(yes)).message, holdLine);
  f.advance(120000);
  const later = await reopened.clip(yes);
  assert.equal(later.message, warningLine);
  assert.notEqual(later.confirmation, prompt.confirmation);
  assert.deepEqual(f.requests, [['render', 'a1'], ['render', 'a2']]);
});

for (const late of ['job', 'result']) {
  test('a late ' + late + ' supersedes confirmation of an unknown clip', async t => {
    const f = ambiguousClip(t);
    await f.run();
    f.advance(120000);
    const { confirmation } = await f.run();
    const [key, { id: attempt }] = Object.entries(f.read().clip_attempts)[0];
    const file = path.join(f.rec.d.dataDir, 'media', key + '.json');
    const answer = late === 'job' ? pending('found') : clipReady;
    const credential = f.rec.d.auth.credential;
    f.rec.d.auth.credential = async () => {
      store.writeJson(file, { revision: key, next: { ...answer, attempt } });
      return credential();
    };
    f.replies.renderStatus = clipReady;
    assert.ok((await f.rec.clip({ ...clipRange, makeAgain: confirmation })).ok);
    const gets = late === 'job' ? [['renderStatus', 'a1', answer.jobUrl]] : [];
    assert.deepEqual(f.requests, [['render', 'a1'], ...gets]);
  });
}

for (const fault of ['read', 'write']) {
  test('clip matrix / pre-dispatch rejection / busy meeting ' + fault, async t => {
    const f = actionFixture(t, 'mixed clip');
    const write = store.writeJson, read = store.readJson;
    let receipt, busy = false;
    t.mock.method(store, 'writeJson', (target, data, ...args) => {
      if (!receipt && data.next?.status === 'starting') {
        receipt = target;
        busy = true;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      if (busy && target === f.info && fault === 'write') {
        busy = false;
        throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
      }
      return write(target, data, ...args);
    });
    t.mock.method(store, 'readJson', (target, ...args) => {
      if (busy && target === f.info && fault === 'read') { busy = false; return null; }
      return read(target, ...args);
    });
    await f.run();
    assert.equal(busy, false);
    assert.deepEqual(f.requests, []);
    const { revision, next } = read(receipt);
    assert.deepEqual(next, { status: 'rejected', beforeDispatch: true, attempt: f.read().clip_attempts[revision].id });
    await f.rec.shutdown();
    f.replies.render = clipReady;
    assert.ok((await f.make().clip(clipRange)).ok);
    assert.ok((await f.make().clip(clipRange)).ok);
    assert.deepEqual(f.requests, [['render', 'a1']]);
  });
}

test('a missing receipt alone never authorizes a new clip', async t => {
  const f = ambiguousClip(t);
  await f.run();
  const key = Object.keys(f.read().clip_attempts)[0];
  fs.rmSync(path.join(f.rec.d.dataDir, 'media', key + '.json'));
  await f.rec.shutdown();
  f.advance(120000);
  const result = await f.make().clip(clipRange);
  assert.equal(result.status, 'pending');
  assert.equal(result.confirmation, undefined);
  assert.deepEqual(f.requests, [['render', 'a1']]);
});

for (const failure of ['pre-dispatch', 'terminal POST', '429', 'terminal GET', 'interrupted rejection']) {
  test('clip matrix / confirmed replacement / ' + failure + ' still needs a fresh yes', async t => {
    const f = ambiguousClip(t);
    await f.run();
    f.advance(120000);
    const prompt = await f.run();
    const [key, original] = Object.entries(f.read().clip_attempts)[0];
    const receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
    const initial = store.readJson(receipt);
    const write = store.writeJson, remove = fs.rmSync;
    let locked = true, unlinks = 0;
    t.mock.method(store, 'writeJson', (file, data, ...args) => {
      if (locked && failure === 'pre-dispatch' && file === receipt && data.next.status === 'starting') {
        throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
      }
      return write(file, data, ...args);
    });
    t.mock.method(fs, 'rmSync', (file, ...args) => {
      if (locked && file === receipt) {
        unlinks++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return remove(file, ...args);
    });
    f.replies.render = () => {
      if (failure === '429') throw Object.assign(new Error('refused'), { response: { status: 429 } });
      if (failure === 'terminal POST') return V.renderAnswer({ status: 'failed' });
      return pending('second');
    };
    f.replies.renderStatus = () => {
      if (failure === 'interrupted rejection') f.sign('b1');
      return V.renderAnswer({ status: 'failed' });
    };
    const yes = { ...clipRange, makeAgain: prompt.confirmation };
    await f.rec.clip(yes);
    const expected = [['render', 'a1']];
    if (failure === 'pre-dispatch') {
      assert.equal(unlinks, 0);
      assert.deepEqual(store.readJson(receipt), initial);
      assert.equal(f.read().clip_attempts[key].id, original.id);
    } else {
      expected.push(['render', 'a1']);
      if (failure === 'terminal GET' || failure === 'interrupted rejection') {
        expected.push(['renderStatus', 'a1', pending('second').jobUrl]);
      }
    }
    await f.rec.shutdown();
    f.sign('a2');
    locked = false;
    const next = f.make();
    f.replies.render = clipReady;
    const warning = await next.clip(clipRange);
    assert.equal(warning.message, warningLine);
    assert.ok(warning.confirmation && warning.confirmation !== prompt.confirmation);
    assert.deepEqual(await next.clip(yes), warning);
    assert.deepEqual(f.requests, expected);
    const fresh = { ...clipRange, makeAgain: warning.confirmation };
    assert.ok((await next.clip(fresh)).ok);
    assert.ok((await f.make().clip(fresh)).ok);
    assert.deepEqual(f.requests, [...expected, ['render', 'a2']]);
  });
}

for (const reply of ['job', 'result']) {
  test('a late original ' + reply + ' survives a blocked replacement', async t => {
    const f = ambiguousClip(t);
    await f.run();
    f.advance(120000);
    const prompt = await f.run();
    const [key, { id: attempt }] = Object.entries(f.read().clip_attempts)[0];
    const receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
    const write = store.writeJson;
    const lock = t.mock.method(store, 'writeJson', (file, data, ...args) => {
      if (file === receipt) throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
      return write(file, data, ...args);
    });
    await f.rec.clip({ ...clipRange, makeAgain: prompt.confirmation });
    lock.mock.restore();
    await f.rec.shutdown();
    const late = reply === 'job' ? pending('original') : clipReady;
    store.writeJson(receipt, { revision: key, next: { ...late, attempt } });
    f.replies.renderStatus = clipReady;
    const next = f.make();
    next.t.clipPollMs = 1;
    assert.ok((await next.clip(clipRange)).ok);
    const gets = reply === 'job' ? [['renderStatus', 'a1', late.jobUrl]] : [];
    assert.deepEqual(f.requests, [['render', 'a1'], ...gets]);
  });
}

test('a later blocked confirmation preserves the previous rejected receipt until it can be retired', async t => {
  const f = ambiguousClip(t);
  await f.run();
  f.advance(120000);
  const first = await f.run();
  const key = Object.keys(f.read().clip_attempts)[0];
  const receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
  const remove = fs.rmSync, write = store.writeJson;
  t.mock.method(fs, 'rmSync', (target, ...args) => {
    if (target === receipt) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return remove(target, ...args);
  });
  f.replies.render = () => { throw Object.assign(new Error('refused'), { response: { status: 429 } }); };
  await f.rec.clip({ ...clipRange, makeAgain: first.confirmation });
  const second = await f.run();
  assert.equal(second.message, warningLine);
  const lock = t.mock.method(store, 'writeJson', (target, data, ...args) => {
    if (target === receipt) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return write(target, data, ...args);
  });
  await f.rec.clip({ ...clipRange, makeAgain: second.confirmation });
  await f.rec.shutdown();
  lock.mock.restore();
  const next = f.make();
  const third = await next.clip(clipRange);
  assert.equal(third.message, warningLine);
  assert.notEqual(third.confirmation, second.confirmation);
  assert.deepEqual(f.requests, [['render', 'a1'], ['render', 'a1']]);
  f.replies.render = clipReady;
  assert.ok((await next.clip({ ...clipRange, makeAgain: third.confirmation })).ok);
  assert.equal(f.writes().length, 3);
});

// A rename can report an error after replacing the destination. Inject it
// below the JSON writer so the original bytes really have been replaced.
function renameThenError(t, matches) {
  const rename = fs.renameSync;
  let hits = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (!hits && path.extname(to) === '.json' && matches(to, store.readJson(to))) {
      hits++;
      throw Object.assign(new Error('busy after rename'), { code: 'EAGAIN' });
    }
    return result;
  });
  return () => assert.equal(hits, 1);
}

for (const target of ['warning', 'replacement reservation', 'replacement receipt', 'rollback']) {
  test('clip matrix / rename reports failure after applying / ' + target, async t => {
    const f = ambiguousClip(t);
    await f.run();
    const key = Object.keys(f.read().clip_attempts)[0];
    const receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
    const original = store.readJson(receipt).next;
    const check = renameThenError(t, (file, value) => {
      const current = value.clip_attempts?.[key];
      if (target === 'warning') return !!current?.confirmation;
      if (target === 'replacement reservation') return !!current?.reserved;
      if (target === 'rollback') return !!current?.before_dispatch;
      return file === receipt && value.next?.status === 'starting';
    });
    f.advance(120000);
    const first = await f.run();
    assert.equal(first.message, warningLine);
    f.replies.render = clipReady;
    if (target !== 'warning') {
      if (target === 'rollback') {
        const write = store.writeJson;
        const lock = t.mock.method(store, 'writeJson', (file, data, ...args) => {
          if (file === receipt) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
          return write(file, data, ...args);
        });
        await f.rec.clip({ ...clipRange, makeAgain: first.confirmation });
        lock.mock.restore();
      } else {
        await f.rec.clip({ ...clipRange, makeAgain: first.confirmation });
      }
      const kept = f.read().clip_attempts[key];
      assert.equal(kept.id, original.attempt);
      assert.deepEqual(kept.original, original);
      if (target === 'replacement receipt') {
        const landed = store.readJson(receipt).next;
        assert.notEqual(landed.attempt, original.attempt);
        assert.equal(f.read().clip_retired[key][landed.attempt], 'unsent');
      }
    }
    check();
    await f.rec.shutdown();
    const next = f.make();
    const warning = await next.clip(clipRange);
    assert.equal(warning.message, warningLine);
    if (target !== 'warning') {
      assert.notEqual(warning.confirmation, first.confirmation);
      assert.deepEqual(await next.clip({ ...clipRange, makeAgain: first.confirmation }), warning);
    }
    assert.deepEqual(f.requests, [['render', 'a1']]);
    assert.ok((await next.clip({ ...clipRange, makeAgain: warning.confirmation })).ok);
    assert.deepEqual(f.requests, [['render', 'a1'], ['render', 'a1']]);
  });
}

for (const target of ['reservation', 'intent', 'acknowledgement', 'backup', 'pending row', 'completed row', 'native clip']) {
  test('clip matrix / rename reports failure after applying / ' + target, async t => {
    const f = actionFixture(t, target === 'native clip' ? 'clip' : 'mixed clip');
    const check = renameThenError(t, (file, value) => {
      if (target === 'reservation') return !!value.clip_attempts;
      if (target === 'intent') return value.next?.status === 'starting';
      if (target === 'acknowledgement') return value.next?.status === 'done';
      if (target === 'backup') return !!value.clip_receipts;
      return !!value.clips?.length;
    });
    if (target === 'native clip') {
      f.rec.newClient = apiKey => ({ apiKey, clip: () => clipReady });
      assert.ok((await f.run()).ok);
      check();
      assert.equal(f.read().clips.length, 1);
      return;
    }
    if (target === 'backup') {
      const write = store.writeJson;
      t.mock.method(store, 'writeJson', (file, data, ...args) => {
        if (data.next?.status === 'done') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return write(file, data, ...args);
      });
    }
    f.rec.t.clipWaitMs = 0;
    f.replies.render = target === 'pending row' ? pending('queued') : clipReady;
    const first = await f.run();
    check();
    if (['reservation', 'intent'].includes(target)) assert.deepEqual(f.requests, []);
    if (['completed row', 'acknowledgement'].includes(target)) assert.ok(first.ok);
    await f.rec.shutdown();
    f.replies.renderStatus = clipReady;
    const next = f.make();
    next.t.clipPollMs = 1;
    assert.ok((await next.clip(clipRange)).ok);
    const gets = target === 'pending row' ? [['renderStatus', 'a1', pending('queued').jobUrl]] : [];
    assert.deepEqual(f.requests, [['render', 'a1'], ...gets]);
    assert.equal(f.read().clips.length, 1);
  });
}

for (const fault of ['reservation landed', 'starting write blocked', 'unrelated intent']) {
  test('clip matrix / older starting marker after refusal / ' + fault, async t => {
    const f = actionFixture(t, 'mixed clip');
    const write = store.writeJson, remove = fs.rmSync;
    let receipt, key, busy = false;
    const locked = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    t.mock.method(store, 'writeJson', (file, value, ...args) => {
      if (value.next?.status === 'starting') { receipt = file; key = value.revision; }
      if (busy && file === receipt) locked();
      return write(file, value, ...args);
    });
    t.mock.method(fs, 'rmSync', (file, ...args) => {
      if (busy && file === receipt) locked();
      return remove(file, ...args);
    });
    f.replies.render = () => {
      busy = true;
      throw Object.assign(new Error('refused'), { response: { status: 429 } });
    };
    await f.run();
    await f.rec.shutdown();
    const first = f.read().clip_attempts[key];
    assert.ok(first.rejected);
    assert.equal(store.readJson(receipt).next.status, 'starting');
    f.replies.render = clipReady;
    for (let i = 0; i < 2; i++) {
      const land = i === 0 && fault === 'reservation landed';
      busy = !land;
      const check = land ? renameThenError(t, file => file === f.info) : null;
      const next = f.make();
      await next.clip(clipRange);
      check?.();
      await next.shutdown();
      assert.equal(f.requests.length, 1);
      const current = f.read().clip_attempts[key];
      assert.notEqual(current.id, first.id);
      assert.ok(current.rejected && current.before_dispatch);
      assert.equal(store.readJson(receipt).next.attempt, first.id);
    }
    busy = false;
    if (fault === 'unrelated intent') {
      const marker = store.readJson(receipt);
      marker.next.attempt = 'unrelated';
      store.writeJson(receipt, marker);
      assert.equal((await f.make().clip(clipRange)).status, 'pending');
      assert.deepEqual(f.requests, [['render', 'a1']]);
      return;
    }
    assert.ok((await f.make().clip(clipRange)).ok);
    assert.deepEqual(f.requests, [['render', 'a1'], ['render', 'a1']]);
    assert.equal(f.read().clip_retired?.[key], undefined);
  });
}

for (const newer of ['accepted replacement', 'reservation only', 'receipt only', 'recoverable stage']) {
  test('clip matrix / late checkpoint cannot replace a newer ' + newer, async t => {
    const f = ambiguousClip(t);
    const write = store.writeJson;
    const firstWrite = Promise.withResolvers();
    const oldJob = pending('old'), newJob = pending('new');
    let locked = true, receipt, key;
    t.mock.method(store, 'writeJson', (target, data, ...args) => {
      if (data.next?.status === 'starting') { receipt = target; key = data.revision; }
      // With a stage, the second recorder finds A. Lock both stage
      // locations too to keep exercising A's late retry against B.
      const blocked = newer !== 'recoverable stage' || target === receipt;
      if (locked && ((blocked && data.next?.jobUrl === oldJob.jobUrl) || data.clip_receipts?.[key]?.jobUrl === oldJob.jobUrl)) {
        if (target === receipt) firstWrite.resolve();
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return write(target, data, ...args);
    });
    f.replies.render = oldJob;
    const old = f.run();
    await firstWrite.promise;
    await f.rec.shutdown({ deadline: performance.now() + 5 });
    f.advance(120001);
    const expected = [['render', 'a1']];
    if (newer === 'recoverable stage') {
      const next = f.make();
      next.t.clipPollMs = 1;
      f.replies.renderStatus = () => { throw Object.assign(new Error('busy'), { response: { status: 503 } }); };
      const result = await next.clip(clipRange);
      assert.equal(result.status, 'pending');
      assert.equal(result.confirmation, undefined);
      assert.deepEqual(f.requests, [...expected, ['renderStatus', 'a1', oldJob.jobUrl]]);
      locked = false;
      await old;
      f.replies.renderStatus = clipReady;
      assert.ok((await next.clip(clipRange)).ok);
      assert.deepEqual(f.requests, [...expected, ['renderStatus', 'a1', oldJob.jobUrl], ['renderStatus', 'a1', oldJob.jobUrl]]);
      return;
    }
    if (newer === 'accepted replacement') {
      const replacement = f.make();
      replacement.t.clipPollMs = 1;
      const warning = await replacement.clip(clipRange);
      assert.equal(warning.status, 'confirmation_required');
      f.replies.render = newJob;
      f.replies.renderStatus = () => { throw Object.assign(new Error('busy'), { response: { status: 503 } }); };
      await replacement.clip({ ...clipRange, makeAgain: warning.confirmation });
      expected.push(['render', 'a1'], ['renderStatus', 'a1', newJob.jobUrl]);
      await replacement.shutdown();
    } else if (newer === 'reservation only') {
      const info = f.read();
      info.clip_attempts[key].reserved = 'new';
      write(f.info, info);
    } else {
      write(receipt, { revision: key, next: { ...newJob, attempt: 'new' } });
    }
    const stored = store.readJson(receipt);
    locked = false;
    await old;
    assert.deepEqual(store.readJson(receipt), stored);
    assert.equal(f.read().clip_receipts?.[key], undefined);
    if (newer === 'accepted replacement') {
      const next = f.make();
      next.t.clipPollMs = 1;
      f.replies.renderStatus = clipReady;
      assert.ok((await next.clip(clipRange)).ok);
      expected.push(['renderStatus', 'a1', newJob.jobUrl]);
    }
    assert.deepEqual(f.requests, expected);
  });
}

for (const locked of ['meeting', 'receipt', 'both writes', 'first stage and meeting']) {
  for (const reply of ['job', 'result']) {
    test('clip matrix / stage through busy ' + locked + ' / ' + reply, async t => {
      const f = ambiguousClip(t);
      const write = store.writeJson, read = fs.readFileSync;
      let busy = false, receipt, stage, hits = 0;
      const block = () => { hits++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
      t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (busy && ((locked.includes('meeting') && file === f.info) || (locked === 'receipt' && file === receipt))) block();
        return read(file, ...args);
      });
      t.mock.method(store, 'writeJson', (file, data, ...args) => {
        if (busy && locked === 'both writes' && (file === receipt || file === f.info)) block();
        if (busy && locked === 'first stage and meeting' && data.next && file !== receipt) {
          stage ??= file;
          if (stage === file) block();
        }
        return write(file, data, ...args);
      });
      const job = pending('accepted');
      f.replies.render = () => {
        const key = Object.keys(f.read().clip_attempts)[0];
        receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
        busy = true;
        return reply === 'job' ? job : clipReady;
      };
      await f.run();
      assert.ok(hits);
      if (locked.startsWith('first stage')) assert.ok(stage);
      await f.rec.shutdown();
      busy = false;
      f.advance(120001);
      const next = f.make();
      next.t.clipPollMs = 1;
      f.replies.renderStatus = clipReady;
      assert.ok((await next.clip(clipRange)).ok);
      assert.deepEqual(f.requests, [['render', 'a1'], ...(reply === 'job' ? [['renderStatus', 'a1', job.jobUrl]] : [])]);
    });
  }
}

for (const replace of [false, true]) {
  test('clip matrix / parent accepted at reservation / ' + (replace ? 'another reservation' : 'blocked replacement'), async t => {
    const f = ambiguousClip(t);
    await f.run();
    f.advance(120000);
    const { confirmation } = await f.run();
    const [key, { id: attempt }] = Object.entries(f.read().clip_attempts)[0];
    const receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
    const write = store.writeJson;
    const late = pending('late');
    let blocked;
    t.mock.method(store, 'writeJson', (file, data, ...args) => {
      write(file, data, ...args);
      if (!blocked && file === f.info && data.clip_attempts?.[key]?.reserved) {
        blocked = data.clip_attempts[key].reserved;
        write(receipt, { revision: key, next: { ...late, attempt } });
        if (replace) {
          const info = f.read();
          info.clip_attempts[key].reserved = 'other';
          write(file, info);
        }
      }
    });
    f.replies.render = clipReady;
    await f.rec.clip({ ...clipRange, makeAgain: confirmation });
    await f.rec.shutdown();
    assert.ok(blocked);
    assert.equal(store.readJson(receipt).next.jobUrl, late.jobUrl);
    assert.deepEqual(f.requests, [['render', 'a1']]);
    assert.equal(f.read().clip_attempts[key].reserved, replace ? 'other' : undefined);
    if (replace) return;
    assert.equal(f.read().clip_retired[key][blocked], 'unsent');
    const next = f.make();
    next.t.clipPollMs = 1;
    f.replies.renderStatus = () => V.renderAnswer({ status: 'failed' });
    assert.equal((await next.clip(clipRange)).status, 'failed');
    assert.ok((await next.clip(clipRange)).ok);
    assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a1', late.jobUrl], ['render', 'a1']]);
  });
}

for (const outcome of ['done', 'timeout', 'terminal']) {
  for (const newer of ['reservation', 'receipt', 'both', 'different job']) {
    test('clip matrix / delayed status ' + outcome + ' / ' + newer, async t => {
      const f = actionFixture(t, 'mixed clip');
      const old = pending('old');
      f.rec.t.clipWaitMs = 100;
      f.replies.render = old;
      let receipt, snapshot, info;
      f.replies.renderStatus = async () => {
        info = f.read();
        const [key, current] = Object.entries(info.clip_attempts)[0];
        receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
        if (newer === 'reservation' || newer === 'both') {
          current.reserved = 'other';
          store.writeJson(f.info, info);
        }
        if (newer !== 'reservation') {
          const attempt = newer === 'different job' ? current.id : 'other';
          store.writeJson(receipt, { revision: key, next: { ...pending('new'), attempt } });
        }
        snapshot = store.readJson(receipt);
        if (outcome === 'timeout') await new Promise(resolve => setTimeout(resolve, 115));
        if (outcome === 'terminal') return V.renderAnswer({ status: 'failed' });
        return outcome === 'done' ? clipReady : old;
      };
      assert.equal((await f.run()).ok, false);
      assert.deepEqual(store.readJson(receipt), snapshot);
      assert.deepEqual(f.read(), info);
      assert.deepEqual(f.requests, [['render', 'a1'], ['renderStatus', 'a1', old.jobUrl]]);
    });
  }
}

for (const change of ['reservation', 'receipt', 'job']) {
  test('clip matrix / replacement before unlink / ' + change, async t => {
    const f = actionFixture(t, 'mixed clip');
    const write = store.writeJson;
    let receipt, expected;
    t.mock.method(store, 'writeJson', (file, data, ...args) => {
      write(file, data, ...args);
      if (file !== f.info || !data.clips?.length) return;
      const [{ clip_key: key, clip_attempt: attempt }] = data.clips;
      receipt = path.join(f.rec.d.dataDir, 'media', key + '.json');
      if (change === 'reservation') {
        const now = f.read();
        now.clip_attempts[key].reserved = 'newer';
        write(file, now);
      } else {
        const next = { ...pending('newer'), attempt: change === 'job' ? attempt : 'newer' };
        write(receipt, { revision: key, next });
      }
      expected = store.readJson(receipt);
    });
    f.rec.t.clipWaitMs = 0;
    f.replies.render = pending('first');
    assert.equal((await f.run()).status, 'pending');
    assert.ok(expected);
    assert.deepEqual(store.readJson(receipt), expected);
    assert.deepEqual(f.requests, [['render', 'a1']]);
  });
}

for (const older of ['POST', 'timeout']) {
  for (const outcome of ['done', 'terminal']) {
    test('clip matrix / final ' + outcome + ' survives older ' + older, async t => {
      const f = actionFixture(t, 'mixed clip');
      const job = pending('accepted');
      const write = store.writeJson;
      const blocked = Promise.withResolvers(), staged = Promise.withResolvers(), release = Promise.withResolvers();
      let receipt, key, finalFile, busy = true;
      const lock = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
      t.mock.method(store, 'writeJson', (file, data, ...args) => {
        if (data.next?.status === 'starting') { receipt = file; key = data.revision; }
        const shared = file === receipt ? data.next : data.clip_receipts?.[key];
        if (older === 'POST' && !finalFile && shared?.jobUrl === job.jobUrl) {
          blocked.resolve();
          lock();
        }
        if (busy && (shared?.checkedJob || shared?.rejectedJob)) lock();
        write(file, data, ...args);
        if (file !== receipt && (data.next?.checkedJob || data.next?.rejectedJob)) {
          finalFile = file;
          staged.resolve();
        }
      });
      f.replies.render = job;
      f.rec.t.clipWaitMs = 50;
      f.replies.renderStatus = () => { blocked.resolve(); return release.promise; };
      const old = f.run();
      await blocked.promise;
      if (older === 'POST') await f.rec.shutdown({ deadline: performance.now() + 5 });
      const second = f.make();
      second.t.clipPollMs = 1;
      f.replies.renderStatus = () => outcome === 'done' ? clipReady : V.renderAnswer({ status: 'failed' });
      const finish = second.clip(clipRange);
      await staged.promise;
      if (older === 'timeout') {
        await new Promise(resolve => setTimeout(resolve, 60));
        release.resolve(job);
      }
      await Promise.all([old, finish]);
      await second.shutdown();
      await f.rec.shutdown();
      assert.equal(store.readJson(finalFile)?.next.status, outcome === 'done' ? 'done' : 'rejected');
      busy = false;
      f.replies.render = clipReady;
      f.replies.renderStatus = () => { throw Object.assign(new Error('gone'), { response: { status: 404 } }); };
      const last = f.make();
      last.t.clipPollMs = 1;
      assert.ok((await last.clip(clipRange)).ok);
      const get = ['renderStatus', 'a1', job.jobUrl];
      const expected = [['render', 'a1'], get];
      if (older === 'timeout') expected.push(get);
      if (outcome === 'terminal') expected.push(['render', 'a1']);
      assert.deepEqual(f.requests, expected);
    });
  }
}

function frozen(f) {
  return path.join(f.rec.deletes.tombstone(id), 'info.json');
}

function removed(f) {
  return f.requests.filter(([name]) => name === 'deleteAsset').map(([, , asset]) => asset);
}

test('Delete refuses an unbound resolved asset on retry and relaunch', async t => {
  for (const relaunch of [false, true]) for (const bound of [false, true]) {
    await t.test((relaunch ? 'relaunch' : 'retry') + (bound ? ' with a bound job' : ' without jobs'), async t => {
      const f = actionFixture(t, 'title');
      if (bound) {
        const info = f.read();
        const tracks = [{ state: 'pending', job_url: pending('track').jobUrl }];
        store.writeJson(f.info, { ...info, export: { ...info.export, tracks } });
        f.replies.exportStatus = asset;
      }
      f.replies.deleteAsset = () => { throw new Error('Offline'); };
      assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: true });
      assert.deepEqual(removed(f), [video.videoId]);
      const journal = f.rec.deletes.file(id);
      const entry = store.readJsonStrict(journal);
      assert.equal(entry.phase, 'media');
      assert.equal(entry.jobs.length, Number(bound));
      if (bound) assert.equal(entry.resolved[entry.jobs[0][0]], asset.assetId);
      const key = require('node:crypto').hash('sha256', 'upload:' + pending('other').jobUrl);
      entry.resolved[key] = 'video-b';
      store.writeJson(journal, entry);
      f.replies.deleteAsset = undefined;
      f.requests.length = 0;
      if (relaunch) {
        const next = f.make();
        next.deletes.resume();
        await Promise.all(next.deletes.checking.values());
        await Promise.all(next.deletes.running.values());
      } else {
        assert.equal((await f.rec.deletes.start(id)).ok, false);
      }
      assert.deepEqual(f.requests, []);
      assert.deepEqual(store.readJsonStrict(journal), entry);
      assert.ok(fs.existsSync(frozen(f)));
    });
  }
});

test('Delete resolves a timed-out track before removing any media and remembers its answer across restarts', async t => {
  const f = fixture(t);
  const tracks = [{ asset_id: 'audio-one' }, { state: 'pending', job_url: pending('track').jobUrl }];
  store.writeJson(f.info, { ...f.read(), export: { status: 'pending', stage: 'exporting', tracks } });
  f.rec.exportFailed(id, 'timeout');
  assert.deepEqual(f.read().export.resume.tracks, tracks);
  f.replies.exportStatus = { state: 'processing' };
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.ok(store.readJson(frozen(f)));
  assert.deepEqual(removed(f), []);
  f.replies.exportStatus = asset;
  f.replies.deleteAsset = () => { throw new Error('Offline'); };
  assert.equal((await f.rec.deletes.start(id)).ok, false);
  f.replies.deleteAsset = undefined;
  const next = f.make();
  next.deletes.resume();
  await until(() => !next.deletes.running.has(id));
  assert.equal(f.read(), null);
  assert.equal(f.requests.filter(([name]) => name === 'exportStatus').length, 2);
  assert.deepEqual(new Set(removed(f)), new Set(['audio-one', asset.assetId]));
  assert.deepEqual(f.writes(), []);
});

test('Delete retains failed mix audio even when a server video replaces the mix', async t => {
  const f = fixture(t);
  const tracks = [{ asset_id: 'audio-one' }, { asset_id: 'audio-two' }];
  store.writeJson(f.info, { ...f.read(), label: { video_id: 'old-video' }, export: { status: 'pending', stage: 'mixing', tracks } });
  f.rec.exportFailed(id, 'mix_failed');
  assert.deepEqual(f.read().export.tracks, tracks);
  f.rec.labelVideo = () => {};
  f.rec.commitRecording(id, { status: 'ready', video_id: video.videoId, stream_url: stream }, { ...f.read(), page_removed: true });
  assert.ok((await f.rec.deletes.start(id, true)).ok);
  assert.deepEqual(removed(f), [video.videoId, 'old-video', 'audio-one', 'audio-two']);
  assert.equal(f.read(), null);
});

test('Delete checks a timed-out upload without starting a second upload', async t => {
  const f = fixture(t, true);
  await f.step(f.rec);
  f.rec.saveFailed(id, 'timeout');
  f.replies.uploadStatus = pending('upload');
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.ok(store.readJson(frozen(f)));
  f.replies.uploadStatus = video;
  assert.ok((await f.rec.deletes.start(id)).ok);
  assert.deepEqual(removed(f), [video.videoId]);
  assert.deepEqual(f.writes().map(([name]) => name), ['download', 'upload']);
});

test('Delete recovers the accepted upload after a crash with the file stage still on disk', async t => {
  const { MediaJob, MediaReceipt } = require('../lib/media-job');
  const f = fixture(t, true);
  const exp = { ...mix, save: { stage: 'file', download_url: mp4 } };
  store.writeJson(f.info, { ...f.read(), export: exp });
  const job = new MediaJob(f.rec, id, f.read());
  job.begin(await f.rec.d.auth.credential());
  assert.equal((await f.rec.deletes.start(id, true)).ok, false, 'an unknown outcome keeps the folder');
  assert.ok(f.read().media_pending);
  new MediaReceipt(f.rec, job.expected).write({ ...exp, save: { stage: 'video', job_url: pending('upload').jobUrl } });
  const next = f.make();
  assert.equal(fs.existsSync(next.deletes.file(id)), false);
  assert.ok((await next.deletes.start(id, true)).ok);
  await until(() => !next.deletes.running.has(id));
  assert.deepEqual(f.requests.map(([name]) => name), ['uploadStatus', 'deleteAsset']);
  assert.deepEqual(removed(f), [video.videoId]);
  assert.equal(next.mediaWrites.size, 0);
  assert.equal(f.read(), null);
});

for (const method of ['summarizeMeeting', 'coachReview']) {
  for (const fail of [false, true]) {
    test('Delete discards a late ' + method + (fail ? ' failure' : ' reply') + ' without recreating the folder', async t => {
      const f = actionFixture(t, 'title');
      const dir = path.dirname(f.info);
      const { renderSummaryMarkdown } = require('../lib/export-md');
      store.writeFileAtomic(path.join(dir, 'summary.md'), renderSummaryMarkdown({ title: 'Meeting', startedAt: Date.now(), durationSec: 120 }));
      const reply = Promise.withResolvers();
      let requests = 0;
      const client = await f.rec.client();
      client.generateText = () => { requests++; return reply.promise; };
      f.rec.client = async () => client;
      const writing = f.rec[method](id);
      await until(() => requests === 1);
      const deleting = f.rec.deletes.start(id, true);
      assert.equal(await f.rec.summarizeMeeting(id), null);
      assert.equal(await f.rec.coachReview(id), null);
      assert.ok((await deleting).ok);
      assert.equal(fs.existsSync(dir), false);
      if (fail) reply.reject(new Error('Offline'));
      else reply.resolve(JSON.stringify({ headline: 'Private review', overview: [{ text: 'Private summary', source: 0 }] }));
      await writing;
      assert.equal(requests, 1);
      assert.equal(fs.existsSync(dir), false);
    });
  }
}

test('Delete ignores legacy journals on launch and reconnect and requires fresh confirmation', async t => {
  const f = actionFixture(t, 'title');
  const info = { ...f.read(), title: 'RC 2.2.1 test legacy journal' };
  store.writeJson(f.info, info);
  const legacy = path.join(f.rec.d.dataDir, 'deletions', require('node:crypto').hash('sha256', id) + '.json');
  store.writeJson(legacy, {
    id, identity: JSON.stringify([info.started_at, info.capture_session_id, info.collection_id]),
    owner: info.media_owner, step: 'media', removed: [],
  });
  const original = fs.readFileSync(legacy);
  const next = f.make();
  const resumed = [];
  next.resumeMeeting = call => { resumed.push(call); };
  next.resumeExportPolls({ resumeDeletions: true });
  next.deletes.retry();
  await Promise.all(next.deletes.running.values());
  assert.deepEqual(resumed, [id]);
  assert.deepEqual(f.requests, []);
  assert.equal(next.deletes.state(id), undefined);
  const rows = next.deletes.rows(await require('../lib/app-data').listCalls(next.d.dataDir));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].deletion, undefined);
  assert.equal(rows[0].title, info.title);
  assert.ok(!(await next.deletes.start(id, false)).accepted);
  assert.deepEqual(f.requests, []);
  assert.ok((await next.deletes.start(id, true, { proof: rows[0].deleteProof })).ok);
  assert.deepEqual(f.requests, [['deleteAsset', 'a1', video.videoId]]);
  assert.deepEqual(fs.readFileSync(legacy), original);
});

test('Launch skips deletion journals and still resumes saved calls by default', t => {
  const f = actionFixture(t, 'title');
  const resumed = [];
  const journal = f.rec.deletes.file(id);
  store.writeJson(journal, { id, step: 'media' });
  f.rec.deletes.resume = () => assert.fail('Deletion recovery started');
  f.rec.resumeMeeting = call => { resumed.push(call); };
  f.rec.resumeExportPolls();
  assert.deepEqual(resumed, [id]);
  assert.equal(f.rec.deletes.state(id), undefined);
  assert.deepEqual(store.readJson(journal), { id, step: 'media' });
  assert.deepEqual(f.requests, []);
});

for (const busyRecord of [true, false]) {
  test('launch isolates an unreadable deletion journal when the directory is busy and the record is ' + (busyRecord ? 'busy' : 'readable'), async t => {
    const f = actionFixture(t, 'title');
    f.replies.deleteAsset = () => { throw new Error('Offline'); };
    assert.equal((await f.rec.deletes.start(id, true)).ok, false);
    const next = f.make();
    const other = id + '-other';
    store.writeJson(path.join(P.meetingDir(next.d.dataDir, other), 'info.json'), { ...store.readJson(frozen(f)), meeting_id: other });
    const blocked = () => { throw Object.assign(new Error('Busy'), { code: 'EBUSY' }); };
    const list = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, ...args) => dir === next.deletes.dir ? blocked() : list(dir, ...args));
    const read = fs.readFileSync;
    let busy = busyRecord, attempts = 0;
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === next.deletes.file(id) && busy) {
        attempts++;
        blocked();
      }
      return read(file, ...args);
    });
    const resumed = [];
    next.resumeMeeting = call => { resumed.push(call); };
    next.resumeExportPolls({ resumeDeletions: true });
    assert.deepEqual(resumed, [other]);
    assert.equal(next.deletes.state(other), undefined);
    if (busy) {
      const check = next.deletes.probes.size;
      assert.equal(next.deletes.state(id), 'deleting');
      assert.equal(next.renameCall(id, 'Changed').ok, false);
      assert.equal((await next.deletes.start(id, true)).ok, false);
      next.deletes.retry();
      assert.equal(next.deletes.probes.size, check);
      await until(() => attempts >= 2);
      assert.deepEqual(resumed, [other]);
      busy = false;
      await until(() => !next.deletes.probes.has(next.deletes.file(id)));
    }
    await until(() => next.deletes.state(id) === 'media');
    assert.deepEqual(resumed, [other]);
    assert.deepEqual(f.requests.map(([name]) => name), ['deleteAsset', 'deleteAsset']);
    f.replies.deleteAsset = undefined;
    fs.readdirSync.mock.restore();
    next.deletes.retry();
    await until(() => !next.deletes.running.has(id));
    assert.equal(f.read(), null);
  });
}

test('a transient journal read on an unaffected call defers only that call and resumes it once', async t => {
  const f = actionFixture(t, 'title');
  const journal = f.rec.deletes.file(id);
  const read = fs.lstatSync;
  let busy = true;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    // Fail the journal probe itself, leaving temporary path validation intact.
    if (file === journal && args[0]?.bigint && busy) throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    return read(file, ...args);
  });
  const resumed = [];
  f.rec.resumeMeeting = call => { resumed.push(call); };
  f.rec.resumeExportPolls({ resumeDeletions: true });
  assert.equal(f.rec.deletes.state(id), 'deleting');
  assert.deepEqual(resumed, []);
  busy = false;
  await until(() => resumed.length);
  assert.deepEqual(resumed, [id]);
  assert.equal(f.rec.deletes.state(id), undefined);
});

for (const restart of [false, true]) {
  test('Rename of an old labelled call while signed out syncs on ' + (restart ? 'restart beyond the first 30 calls' : 'sign-in'), async t => {
    const f = actionFixture(t, 'title');
    const old = new Date(Date.now() - 90 * 86400000).toISOString();
    const label = { video_id: video.videoId, name: 'Earlier', named: true, indexed: true, v: 2 };
    store.writeJson(f.info, { ...f.read(), started_at: old, ended_at: old, label, transcript_head: { lines: 0 } });
    f.sign(null);
    assert.ok(f.rec.renameCall(id, 'Edited').ok);
    await tick();
    assert.equal(f.read().title, 'Edited');
    assert.equal(f.read().video_title_pending, video.videoId);
    assert.deepEqual(f.requests, []);
    const rec = restart ? f.make() : f.rec;
    const sent = [];
    const client = rec.newClient;
    rec.newClient = key => ({
      ...client(key),
      labelVideo: async (_, target, { name, index }) => {
        sent.push({ target, name, index });
        return { named: true, indexed: false };
      },
    });
    f.sign('a1');
    if (restart) rec.resumeMeeting(id, 80, f.read());
    else rec.signedIn();
    await until(() => !f.read().video_title_pending);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].target, video.videoId);
    assert.equal(sent[0].index, false);
    assert.match(sent[0].name, /^Edited/);
    assert.equal(f.read().label.name, sent[0].name);
    assert.equal(f.read().label.indexed, true);
    assert.equal(rec.pendingRenames.size, 0);
  });
}

for (const [name, exp] of [
  ['failed mix without tracks', { status: 'failed', reason: 'mix_failed', source: 'mix' }],
  ['timed-out upload without a job URL', { ...mix, tracks: [{ asset_id: 'audio' }], save: { status: 'failed', reason: 'timeout' } }],
]) {
  test('Delete keeps the folder on an older ' + name + ' even on retry', async t => {
    const f = fixture(t, true);
    store.writeJson(f.info, { ...f.read(), shared_page: { id: 'original' }, export: exp });
    let sends = 0;
    f.rec.pages.fetch = () => { sends++; };
    assert.equal((await f.rec.deletes.start(id, true)).ok, false);
    assert.equal(f.rec.deletes.state(id), undefined);
    assert.equal((await f.rec.deletes.start(id)).ok, false);
    assert.deepEqual(f.read().export, exp);
    assert.equal(fs.existsSync(f.rec.deletes.file(id)), false);
    assert.equal(sends, 0);
    assert.deepEqual(f.requests, []);
  });
}

test('a later server recording does not erase uncertainty about a legacy failed mix', async t => {
  const f = fixture(t, true);
  const exp = { status: 'failed', reason: 'mix_failed', source: 'mix' };
  f.rec.labelVideo = f.rec.renderReview = () => {};
  f.rec.commitRecording(id, { status: 'ready', video_id: video.videoId, stream_url: stream }, { ...f.read(), export: exp, page_removed: true });
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.equal(f.rec.deletes.state(id), undefined);
  assert.equal(f.read().export.video_id, video.videoId);
});

test('a legacy shared rename survives a signed-out restart and waits for verified ownership', async t => {
  const f = legacyPage(t);
  const label = { video_id: video.videoId, name: 'Original', named: true, indexed: true, v: 2 };
  const old = new Date(Date.now() - 90 * 86400000).toISOString();
  store.writeJson(f.info, { ...f.page, label, started_at: old, ended_at: old, export: { ...f.page.export, video_id: video.videoId } });
  f.sign(null);
  f.rec.publish = f.rec.pages.update = () => {};
  assert.ok(f.rec.renameCall(id, 'Edited').ok);
  const next = f.make();
  const updates = [];
  next.pages.update = call => updates.push(call);
  next.resumeMeeting(id, 80, f.read());
  await tick();
  assert.deepEqual(f.requests, []);
  assert.equal(next.pendingRenames.get(id), video.videoId);
  f.sign('b1');
  f.replies.owner = false;
  next.signedIn();
  await until(() => f.read().media_denied?.length);
  assert.deepEqual(f.requests.map(([name]) => name), ['owner']);
  assert.deepEqual(updates, []);
  f.sign('a1');
  f.replies.owner = true;
  f.replies.label = { named: true, indexed: false };
  next.signedIn();
  await until(() => !f.read().video_title_pending);
  assert.deepEqual(f.requests.map(([name, key]) => [name, key]), [['owner', 'b1'], ['owner', 'a1'], ['label', 'a1']]);
  assert.equal(f.read().media_owner, 'a');
  assert.match(f.read().label.name, /^Edited/);
  assert.equal(f.read().label.indexed, true);
  assert.deepEqual(updates, [id]);
});

test('a same-minute recording gets its own writers while the deleted call is still settling', async t => {
  const f = actionFixture(t, 'title');
  const rec = f.rec;
  const { renderSummaryMarkdown } = require('../lib/export-md');
  const dir = path.dirname(f.info);
  store.writeFileAtomic(path.join(dir, 'summary.md'), renderSummaryMarkdown({ title: 'Sync', startedAt: Date.now(), durationSec: 120 }));
  const first = Promise.withResolvers();
  const client = await rec.client();
  let requests = 0;
  client.generateText = () => ++requests === 1 ? first.promise : JSON.stringify({ headline: 'Second call' });
  rec.client = async () => client;
  const writing = rec.summarizeMeeting(id);
  await until(() => requests === 1);
  const queued = rec.coachReview(id);
  assert.ok((await rec.deletes.start(id, true)).ok);
  const started = new Date(2026, 10, 3, 10, 0, 30).getTime();
  t.mock.method(Date, 'now', () => started);
  const second = rec.newMeeting({ title: 'Sync', source: 'cli', vdb: client, collectionId: 'collection-a' });
  rec.goLive(second);
  assert.equal(second.id, id + '-2');
  store.writeJson(path.join(second.dir, 'info.json'), { ...second.info, status: 'complete', ended_at: new Date(started + 1000).toISOString() });
  await rec.coachReview(second.id);
  assert.equal(requests, 2);
  first.resolve(JSON.stringify({ overview: [{ text: 'First call', source: 0 }] }));
  await Promise.all([writing, queued]);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(store.readJson(path.join(second.dir, 'coach.json')).review.headline, 'Second call');
  assert.equal(rec.writing.size, 0);
});

test('Delete refuses conflicting POST evidence on a legacy-looking link', async t => {
  const f = deleteLog(t);
  const dir = path.dirname(f.info);
  const ack = { method: 'POST', status: 'accepted', step: 'processing', attempt: 'original',
    page_id: 'page-a', ts: Date.now(), creation: { attempt: 'original', page: 'page-a', target: 'original-target' } };
  store.writeJson(path.join(dir, 'page-ack.json'), ack);
  let dispatched = 0;
  f.rec.pages.fetch = async () => { dispatched++; return new Response(null, { status: 204 }); };
  assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: false });
  assert.equal(dispatched, 0);
  assert.deepEqual(f.requests, []);
  assert.ok(!fs.existsSync(f.rec.deletes.file(id)));
  assert.ok(fs.existsSync(f.info));
});

test('Delete checks the journal and bound media again after waiting for page credentials', async t => {
  for (const change of ['receipt', 'journal', 'folder']) {
    const f = deleteLog(t);
    const waiting = Promise.withResolvers();
    const credential = Promise.withResolvers();
    f.rec.d.auth.credential = () => { waiting.resolve(); return credential.promise; };
    let sent = 0;
    f.rec.pages.fetch = async () => { sent++; return new Response(null, { status: 204 }); };
    const original = f.read();
    const task = f.rec.deletes.start(id, true);
    await waiting.promise;
    const file = f.rec.deletes.file(id);
    const entry = store.readJsonStrict(file);
    const dir = f.rec.deletes.tombstone(id);
    assert.equal(entry.page, original.shared_page.id);
    assert.deepEqual(entry.assets, [video.videoId, asset.assetId]);
    assert.equal(entry.directory, require('../lib/delete-journal').fingerprint(fs.lstatSync(dir, { bigint: true })));
    if (change === 'journal') store.writeJson(file, { ...entry, assets: ['replacement'] });
    if (change === 'receipt') {
      const { MediaReceipt, revision } = require('../lib/media-job');
      const key = revision(original);
      store.writeJson(MediaReceipt.path(f.rec.d.dataDir, key), { revision: key, next: { status: 'ready', video_id: 'replacement' } });
    }
    if (change === 'folder') {
      fs.renameSync(dir, dir + '-original');
      fs.cpSync(dir + '-original', dir, { recursive: true });
    }
    credential.resolve('a1');
    assert.deepEqual(await task, { ok: false, accepted: true }, change);
    assert.equal(sent, 0);
    assert.ok(fs.existsSync(file));
    assert.deepEqual(removed(f), []);
  }
});

test('Delete refuses a new asset after waiting for the media client', async t => {
  const f = actionFixture(t, 'title');
  const client = await f.rec.client();
  f.rec.client = async () => {
    const info = store.readJsonStrict(frozen(f));
    store.writeJson(frozen(f), { ...info, export: { ...info.export, video_id: 'replacement' } });
    return client;
  };
  assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: true });
  assert.deepEqual(removed(f), []);
  assert.ok(fs.existsSync(frozen(f)) && fs.existsSync(f.rec.deletes.file(id)));
});

test('Delete refuses uncertain page evidence before isolating any file', async t => {
  const f = actionFixture(t, 'title');
  store.writeJson(f.info, { ...f.read(), page_pending: { post_in_flight: true } });
  f.rec.t.deletePageMs = 60;
  let busy = true, attempts = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.info) {
      attempts++;
      if (busy) throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.equal(f.rec.deletes.state(id), undefined);
  assert.equal(attempts, 0);
  const stopped = attempts;
  busy = false;
  await tick(120);
  assert.equal(attempts, stopped, 'a late retry cannot acknowledge the unsent page');
  assert.equal(f.read().page_pending.post_in_flight, true);
  store.writeJson(f.info, { ...f.read(), page_pending: {} });
  assert.deepEqual(f.requests, []);
  assert.ok((await f.rec.deletes.start(id, true)).ok);
  assert.deepEqual(removed(f), [video.videoId]);
  assert.equal(f.read(), null);
});

test('a late page credential cannot dispatch a timed-out Delete', async t => {
  const f = actionFixture(t, 'title');
  store.writeJson(f.info, { ...f.read(), shared_page: { id: 'original' } });
  f.rec.t.deletePageMs = 60;
  const credential = Promise.withResolvers();
  let asked = false, sends = 0;
  f.rec.d.auth.credential = () => { asked = true; return credential.promise; };
  f.rec.pages.fetch = async () => { sends++; return Response.json({}); };
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.equal(asked, true);
  assert.equal(f.rec.deletes.state(id), 'page');
  credential.resolve('a1');
  await tick();
  assert.equal(sends, 0);
  assert.ok(store.readJson(frozen(f)).shared_page);
  assert.deepEqual(removed(f), []);
});

for (const method of ['summarizeMeeting', 'coachReview']) {
  test(method + ' retries a busy local completion without dropping or regenerating the reply', async t => {
    const f = actionFixture(t, 'title');
    const dir = path.dirname(f.info);
    const summary = method === 'summarizeMeeting';
    const state = path.join(dir, summary ? 'summary.json' : 'coach.json');
    const reply = Promise.withResolvers();
    const client = await f.rec.client();
    let requests = 0;
    client.generateText = () => { requests++; return reply.promise; };
    f.rec.client = async () => client;
    const job = f.rec[method](id);
    await until(() => requests === 1);
    assert.equal(store.readJson(state).status, 'pending');
    const exists = fs.existsSync, read = fs.readFileSync, write = store.writeJson;
    let busy = true, reads = 0, saves = 0;
    const locked = () => { throw Object.assign(new Error('Busy'), { code: 'EBUSY' }); };
    t.mock.method(fs, 'existsSync', file => file === f.info && busy ? false : exists(file));
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === f.info && busy) { reads++; locked(); }
      return read(file, ...args);
    });
    t.mock.method(store, 'writeJson', (file, value, ...args) => {
      if (file === state && ++saves === 1) locked();
      return write(file, value, ...args);
    });
    reply.resolve(JSON.stringify({ headline: 'Saved review', overview: [{ text: 'Saved summary', source: 0 }] }));
    await tick(30);
    busy = false;
    await job;
    assert.ok(reads >= 2);
    assert.equal(saves, 2);
    assert.equal(requests, 1);
    assert.equal(store.readJson(state).status, 'ready');
    if (summary) assert.match(store.readText(path.join(dir, 'summary.md')), /Saved summary/);
    else assert.equal(store.readJson(state).review.headline, 'Saved review');
  });
}

function deleteLog(t) {
  const f = actionFixture(t, 'title');
  const logDir = path.join(f.rec.d.dataDir, 'logs');
  const file = path.join(logDir, 'recorder.log');
  const title = 'Private discussion';
  const page = 'private-page';
  const info = f.read();
  store.writeJson(f.info, { ...info, title, shared_page: { id: page }, export: { ...info.export, tracks: [{ asset_id: asset.assetId }] } });
  const attach = rec => {
    rec.d.log = require('../lib/log-files').createLogger(file);
    rec.pages.fetch = async () => new Response(null, { status: 204 });
  };
  attach(f.rec);
  const privateValues = [title, page, id, stream, video.videoId, asset.assetId, info.capture_session_id, info.collection_id, f.info];
  const lines = () => {
    const raw = store.readText(file);
    for (const value of privateValues) assert.ok(!raw.includes(value));
    assert.doesNotMatch(raw, /https?:\/\//);
    const report = require('../lib/diagnostics').collectReport('test', { logDir });
    assert.equal(report['logs/recorder.log'].toString(), raw);
    return store.readJsonLines(file).map(({ at, ...line }) => line);
  };
  return { ...f, attach, lines, sensitive: privateValues.join(' ') };
}

const started = { level: 'info', msg: 'call delete started', attempt: 1 };
const finished = { level: 'info', msg: 'call delete finished', attempt: 1, outcome: 'ok' };
const stepOk = step => ({ level: 'info', msg: 'call delete step', attempt: 1, step, outcome: 'ok' });

test('diagnostics record one outcome per delete step, including multiple assets and duplicate clicks', async t => {
  const f = deleteLog(t);
  const task = f.rec.deletes.start(id, true);
  assert.equal(f.rec.deletes.start(id, true), task);
  assert.ok((await task).ok);
  assert.deepEqual(removed(f), [video.videoId, asset.assetId]);
  assert.deepEqual(f.lines(), [started, stepOk('page'), stepOk('media'), stepOk('local'), finished]);
});

for (const [step, reason, details] of [
  ['page', 'timeout', { name: 'TimeoutError' }],
  ['page', 'network', {}],
  ['page', 'auth', { status: 401 }],
  ['media', 'auth', { response: { status: 403 } }],
  ['media', 'network', { cause: { code: 'ECONNRESET' } }],
  ['media', 'unknown_media', null],
  ['media', 'unknown', {}],
  ['local', 'busy', { code: 'EBUSY' }],
  ['local', 'not_found', { code: 'ENOENT' }],
]) {
  test('delete diagnostics log only the failure class for ' + step + ' ' + reason, async t => {
    const f = deleteLog(t);
    const fail = () => { throw Object.assign(new Error(f.sensitive), { code: f.sensitive, ...details }); };
    if (step === 'page') f.rec.pages.fetch = async () => details.status ? new Response(null, details) : fail();
    else if (!details) store.writeJson(f.info, { ...f.read(), export: { status: 'failed', reason: 'mix_failed', source: 'mix' } });
    else if (step === 'media') f.replies.deleteAsset = fail;
    else {
      const unlink = fs.unlinkSync;
      t.mock.method(fs, 'unlinkSync', file => file === frozen(f) ? fail() : unlink(file));
    }
    assert.equal((await f.rec.deletes.start(id, true)).ok, false);
    if (!details) {
      assert.deepEqual(f.lines(), [{ level: 'warn', msg: 'call delete step', attempt: 1, step: 'confirm', outcome: 'failed', error_class: reason }]);
      return;
    }
    const steps = ['page', 'media', 'local'];
    const before = [started, ...steps.slice(0, steps.indexOf(step)).map(stepOk),
      { level: 'warn', msg: 'call delete step', attempt: 1, step, outcome: 'failed', error_class: reason },
      { ...finished, level: 'warn', outcome: 'failed' }];
    assert.deepEqual(f.lines(), before);
    if (reason === 'busy') {
      fs.unlinkSync.mock.restore();
      const next = f.make();
      f.attach(next);
      next.resumeExportPolls({ resumeDeletions: true });
      await until(() => !next.deletes.running.has(id));
      assert.deepEqual(f.lines(), [...before, { ...started, msg: 'call delete resumed' }, stepOk('local'), finished]);
    }
  });
}

test('a retry uses a new attempt number and skips the completed page step', async t => {
  const f = deleteLog(t);
  // The SDK wraps the Axios timeout without its code.
  f.replies.deleteAsset = () => { throw new Error('VideoDB Error: Request failed: timeout of 60000ms exceeded'); };
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.deepEqual(f.lines().filter(line => line.attempt === 1 && line.step === 'media'), [
    { level: 'warn', msg: 'call delete step', attempt: 1, step: 'media', outcome: 'failed', error_class: 'timeout' },
  ]);
  f.replies.deleteAsset = undefined;
  assert.ok((await f.rec.deletes.start(id)).ok);
  const retry = f.lines().filter(line => line.attempt === 2);
  assert.deepEqual(retry, [started, stepOk('media'), stepOk('local'), finished].map(line => ({ ...line, attempt: 2 })));
});

test('delete diagnostics classify a media resume under another account as auth', async t => {
  const f = deleteLog(t);
  f.replies.deleteAsset = () => { throw Object.assign(new Error(f.sensitive), { code: 'ECONNRESET' }); };
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  f.replies.deleteAsset = undefined;
  f.sign('b1');
  const next = f.make();
  f.attach(next);
  next.resumeExportPolls({ resumeDeletions: true });
  await until(() => !next.deletes.running.has(id));
  assert.equal(next.deletes.state(id), 'media');
  assert.equal(f.lines().at(-2).error_class, 'auth');
  assert.deepEqual(removed(f), [video.videoId], 'only the original account attempted deletion');
  assert.ok(store.readJson(frozen(f)));
});

test('delete diagnostics classify denied legacy page ownership as auth', async t => {
  const f = deleteLog(t);
  const { media_owner, ...legacy } = f.read();
  store.writeJson(f.info, legacy);
  f.replies.owner = false;
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  assert.equal(f.rec.deletes.state(id), undefined);
  assert.equal(f.lines().at(-1).error_class, 'auth');
  assert.ok(f.read().shared_page);
  assert.deepEqual(removed(f), []);
});

// Both the call identity check and the media revision check read the meeting.
for (const [code, reason, readNumber] of [
  ['EBUSY', 'busy', 1], ['ENOENT', 'not_found', 1],
  ['EBUSY', 'busy', 2], ['ENOENT', 'not_found', 2],
]) {
  test('delete diagnostics retain ' + reason + ' on meeting read ' + readNumber + ' after a media request', async t => {
    const f = deleteLog(t);
    const read = fs.readFileSync;
    let remaining = 0;
    f.replies.deleteAsset = () => { remaining = readNumber; };
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === frozen(f) && remaining && --remaining === 0) {
        throw Object.assign(new Error(f.sensitive), { code });
      }
      return read(file, ...args);
    });
    assert.equal((await f.rec.deletes.start(id, true)).ok, false);
    assert.deepEqual(f.lines().at(-2), {
      level: 'warn', msg: 'call delete step', attempt: 1, step: 'media', outcome: 'failed', error_class: reason,
    });
    assert.deepEqual(removed(f), [video.videoId]);
    assert.ok(store.readJson(frozen(f)));
  });
}

for (const restart of [false, true]) for (const change of ['added', 'replaced']) {
  test('Delete keeps a file ' + change + ' during offline media retry on ' + (restart ? 'launch' : 'reconnect'), async t => {
    const f = actionFixture(t, 'title');
    const dir = f.rec.deletes.tombstone(id);
    const original = path.join(dir, 'events.jsonl');
    const added = path.join(dir, 'personal.pdf');
    const target = change === 'added' ? added : original;
    const keep = path.join(dir, 'summary.md');
    fs.writeFileSync(path.join(path.dirname(f.info), 'summary.md'), 'original');
    f.replies.deleteAsset = () => { throw new Error('Offline'); };
    assert.equal((await f.rec.deletes.start(id, true)).ok, false);
    assert.equal(f.rec.deletes.state(id), 'media');
    if (change === 'replaced') fs.unlinkSync(target);
    fs.writeFileSync(target, 'personal');
    f.replies.deleteAsset = undefined;
    const rec = restart ? f.make() : f.rec;
    if (restart) rec.resumeExportPolls({ resumeDeletions: true });
    else rec.deletes.retry();
    await until(() => !rec.deletes.running.has(id));
    assert.ok(rec.deletes.state(id));
    assert.equal(fs.readFileSync(target, 'utf8'), 'personal');
    assert.equal(fs.readFileSync(keep, 'utf8'), 'original');
    assert.equal(fs.existsSync(frozen(f)), true);
    assert.equal(fs.existsSync(rec.deletes.file(id)), true);
    assert.equal(removed(f).length, 1);
  });
}

test('Delete verifies the directory before suppressing or aborting a replacement call', async t => {
  const f = actionFixture(t, 'title');
  f.replies.deleteAsset = () => { throw new Error('Offline'); };
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  const dir = path.dirname(f.info);
  const old = path.join(f.rec.d.dataDir, 'old');
  fs.renameSync(f.rec.deletes.tombstone(id), old);
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(old, 'info.json'), f.info);
  const next = f.make();
  let aborted = false;
  next.writing = new Map();
  next.writing.set(id, { abort() { aborted = true; } });
  const resumed = [];
  next.resumeMeeting = call => { resumed.push(call); };
  next.resumeExportPolls({ resumeDeletions: true });
  assert.deepEqual(resumed, [id]);
  assert.equal(aborted, false);
  next.writing.delete(id);
  assert.equal(next.deletes.state(id), undefined);
  assert.equal(removed(f).length, 1);
  assert.ok(f.read());
});

test('Delete reserves an id after journal unlink fails even when listing is blocked', async t => {
  const f = actionFixture(t, 'title');
  const rec = f.rec;
  const file = rec.deletes.file(id) + '.finish';
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', target => {
    if (target === file) throw Object.assign(new Error(), { code: 'EBUSY' });
    unlink(target);
  });
  assert.equal((await rec.deletes.start(id, true)).ok, false);
  assert.equal(fs.existsSync(path.dirname(f.info)), false);
  assert.ok(fs.existsSync(file));
  const next = f.make();
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === next.deletes.dir) throw Object.assign(new Error(), { code: 'EBUSY' });
    return list(dir, ...args);
  });
  next.deletes.resume();
  t.mock.method(Date, 'now', () => new Date(2026, 10, 3, 10, 0, 30).getTime());
  const second = next.newMeeting({ title: 'Sync', source: 'cli', vdb: await next.client(), collectionId: 'collection-a' });
  next.goLive(second);
  assert.equal(second.id, id + '-2');
  fs.unlinkSync.mock.restore();
  fs.readdirSync.mock.restore();
  next.deletes.close();
  const last = f.make();
  last.deletes.resume();
  await Promise.all(last.deletes.running.values());
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(second.dir), true);
});

test('Delete journal access failure cannot multiply the allocation deadline by every suffix', async t => {
  const { rec } = actionFixture(t, 'title');
  const second = rec.newMeeting({ title: 'Unavailable', source: 'cli', vdb: await rec.client(), collectionId: 'collection-a' });
  let probes = 0;
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (path.dirname(file) === rec.deletes.dir) {
      probes++;
      throw Object.assign(new Error(), { code: 'EBUSY' });
    }
    return stat(file, ...args);
  });
  const start = performance.now();
  assert.throws(() => rec.goLive(second));
  assert.equal(probes, 1);
  assert.ok(performance.now() - start < 1000);
  assert.ok(!second.dir);
});

test('Delete never allows an unchecked timestamp fallback for a recording id', async t => {
  const { rec } = actionFixture(t, 'title');
  const second = rec.newMeeting({ title: 'Reserved', source: 'cli', vdb: await rec.client(), collectionId: 'collection-a' });
  // Real reservations keep the temporary root verifier and the allocator
  // looking at the same filesystem, including for the timestamp fallback.
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const journals = new Set();
  const fallback = P.newMeetingId(second.title, new Date(now), candidate => {
    journals.add(rec.deletes.file(candidate));
    return true;
  });
  journals.add(rec.deletes.file(fallback));
  assert.equal(journals.size, 100);
  fs.mkdirSync(rec.deletes.dir, { recursive: true, mode: 0o700 });
  for (const file of journals) fs.writeFileSync(file, '{}', { mode: 0o600 });
  const checked = new Set();
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (journals.has(file)) checked.add(file);
    return stat(file, ...args);
  });
  assert.throws(() => rec.goLive(second), /Meeting folder unavailable/);
  assert.deepEqual(checked, journals);
  assert.ok(!second.dir);
});

test('Delete releases a replacement after a delayed journal probe without delaying other calls', async t => {
  const f = actionFixture(t, 'title');
  f.replies.deleteAsset = () => { throw new Error('Offline'); };
  assert.equal((await f.rec.deletes.start(id, true)).ok, false);
  fs.mkdirSync(path.dirname(f.info));
  fs.copyFileSync(frozen(f), f.info);
  const next = f.make();
  const other = id + '-other';
  store.writeJson(path.join(P.meetingDir(next.d.dataDir, other), 'info.json'), { ...f.read(), meeting_id: other });
  const read = fs.readFileSync;
  const journal = next.deletes.file(id);
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === journal) throw Object.assign(new Error(), { code: 'EBUSY' });
    return read(file, ...args);
  });
  const resumed = [];
  next.resumeMeeting = call => { resumed.push(call); };
  next.resumeExportPolls({ resumeDeletions: true });
  assert.deepEqual(resumed, [other]);
  assert.equal(next.deletes.rowState(id), undefined);
  await until(() => next.deletes.delayed.has(journal));
  fs.readFileSync.mock.restore();

  await until(() => resumed.includes(id), 4000);
  assert.deepEqual(resumed, [other, id]);
  assert.equal(next.deletes.state(id), undefined);
  assert.equal(removed(f).length, 1);
});

test('Delete binds the video before a crash immediately after confirmation', async t => {
  const f = actionFixture(t, 'title');
  const journal = f.rec.deletes.file(id);
  const child = require('node:child_process').spawnSync(process.execPath, ['--test-name-pattern=crash', '-'], {
    cwd: __dirname, encoding: 'utf8', timeout: 5000,
    input: `
      const { CallDeletes } = require('../lib/call-delete');
      const store = require('../lib/delete-journal');
      const write = store.save;
      store.save = (file, ...args) => {
        write(file, ...args);
        if (file === ${JSON.stringify(journal)} && args[0].phase === 'prepared') process.exit(73);
      };
      const d = { dataDir: ${JSON.stringify(f.rec.d.dataDir)} };
      new CallDeletes({ d, mediaAnswers: new Map(), pages: { owner: () => 'a', deletionTarget: () => null } }).start(${JSON.stringify(id)}, true);
    `,
  });
  assert.equal(child.status, 73, child.stderr);
  const first = fs.readFileSync(journal, 'utf8');
  assert.equal(JSON.parse(first).step, 'page');
  const original = f.read();
  const replacement = { ...original, export: { ...original.export, video_id: 'other-video' } };
  store.writeJson(f.info, replacement);
  const next = f.make();
  next.resumeExportPolls({ resumeDeletions: true });
  await Promise.all(next.deletes.running.values());
  assert.deepEqual(removed(f), []);
  assert.deepEqual(f.read(), replacement);
  assert.equal(fs.readFileSync(journal, 'utf8'), first);
});

for (const restart of [false, true]) {
  test('Delete blocks Rename during media removal and after failure before ' + (restart ? 'relaunch' : 'retry'), async t => {
    const f = actionFixture(t, 'title');
    const before = fs.readFileSync(f.info, 'utf8');
    f.replies.deleteAsset = () => { throw new Error('Offline'); };
    const task = f.rec.deletes.start(id, true);
    assert.equal(f.rec.renameCall(id, 'Changed').ok, false);
    assert.equal((await task).ok, false);
    assert.equal(f.rec.deletes.state(id), 'media');
    assert.equal(f.rec.renameCall(id, 'Changed').ok, false);
    assert.equal(fs.readFileSync(frozen(f), 'utf8'), before);
    f.replies.deleteAsset = undefined;
    const rec = restart ? f.make() : f.rec;
    if (restart) rec.resumeExportPolls({ resumeDeletions: true });
    else await rec.deletes.start(id);
    await Promise.all(rec.deletes.running.values());
    assert.deepEqual(removed(f), [video.videoId, video.videoId]);
    assert.equal(f.read(), null);
  });
}

test('Delete rejects a ready mix during upload and a fresh confirmation removes the returned video', async t => {
  const f = fixture(t, true);
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  f.replies.upload = () => { entered.resolve(); return reply.promise; };
  const saving = f.step(f.rec);
  await entered.promise;
  const deletion = f.rec.deletes.start(id, true);
  const journal = f.rec.deletes.file(id);
  const queued = fs.existsSync(journal);
  reply.resolve(pending('upload'));
  await saving;
  assert.deepEqual(await deletion, { ok: false, accepted: false, reason: 'active_writer' });
  assert.equal(queued, false);
  assert.equal(f.rec.deletes.state(id), undefined);
  assert.equal(f.read().export.save.job_url, pending('upload').jobUrl);
  assert.deepEqual(removed(f), []);
  assert.ok((await f.rec.deletes.start(id, true)).ok);
  assert.deepEqual(removed(f), [video.videoId]);
});

test('Delete rejects an owned export even when the call already looks ready', async t => {
  const f = actionFixture(t, 'title');
  f.rec.exportChecks.set(id, Promise.resolve());
  assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: false, reason: 'active_writer' });
  assert.equal(fs.existsSync(f.rec.deletes.file(id)), false);
  f.rec.exportChecks.delete(id);
  assert.ok((await f.rec.deletes.start(id, true)).ok);
});

test('Delete verifies a legacy owner without changing the frozen metadata', async t => {
  const f = deleteLog(t);
  const { media_owner, ...legacy } = f.read();
  store.writeJson(f.info, legacy);
  f.replies.owner = true;
  f.replies.deleteAsset = () => { throw new Error('Offline'); };
  assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: true });
  assert.deepEqual(store.readJson(frozen(f)), legacy);
  assert.equal(f.rec.deletes.state(id), 'media');
  f.replies.deleteAsset = undefined;
  assert.ok((await f.rec.deletes.start(id)).ok);
  assert.deepEqual(f.requests.map(([name]) => name), ['owner', 'deleteAsset', 'deleteAsset', 'deleteAsset']);
});

test('Delete keeps verified notes read-only on permanent media failure and relaunch', async t => {
  const f = deleteLog(t);
  const original = f.read();
  const dir = path.dirname(f.info);
  fs.writeFileSync(path.join(dir, 'summary.md'), '## Summary\nA private note');
  let pages = 0;
  f.rec.pages.fetch = async () => { pages++; return new Response(null, { status: 204 }); };
  f.replies.deleteAsset = () => { throw Object.assign(new Error('Denied'), { status: 403 }); };
  assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: true });
  const next = f.make();
  next.pages.fetch = f.rec.pages.fetch;
  next.resumeExportPolls({ resumeDeletions: true });
  await Promise.all(next.deletes.running.values());
  const notes = next.deletes.detail(id);
  assert.equal(next.deletes.rows([])[0].deletion, 'media');
  assert.ok(notes.readOnly);
  assert.match(notes.summary, /private note/);
  assert.match(notes.segments[0].text, /upcoming release/);
  assert.equal(notes.dir, undefined);
  assert.equal(notes.recording, undefined);
  assert.equal(next.renameCall(id, 'Changed').ok, false);
  assert.equal(await next.summarizeMeeting(id), null);
  assert.equal(await next.coachReview(id), null);
  assert.equal(await next.labelVideo(id, video.videoId), null);
  assert.equal(next.commitRecording(id, {}, original), null);
  next.keepTokensHanded(original.capture_session_id, 'recording', 1);
  next.pages.update(id, { immediate: true });
  await tick();
  assert.equal(pages, 1);
  assert.ok(!fs.existsSync(dir));
  assert.deepEqual(store.readJson(frozen(f)), original);
  assert.deepEqual(next.deletes.detail(id), notes);
  assert.ok(!JSON.stringify(f.lines()).includes('private note'));
});

for (const exp of [
  { resume: { result: { reason: 'mix_failed' } } },
  { resume: { source: 'mix', reason: 'no_audio' } },
  { media_unknown: true }, { save: { reason: 'timeout' } },
  { tracks: [{ asset_id: 'bad/path' }] }, { render: { job_url: 'invalid' } },
]) {
  test('Delete refuses unresolved media before removing a verified page ' + JSON.stringify(exp), async t => {
    const f = deleteLog(t);
    const original = { ...f.read(), export: { status: 'failed', ...exp } };
    store.writeJson(f.info, original);
    let calls = 0;
    f.rec.pages.fetch = () => { calls++; };
    assert.deepEqual(await f.rec.deletes.start(id, true), { ok: false, accepted: false, reason: 'unknown_media' });
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(f.rec.deletes.file(id)), false);
    assert.deepEqual(f.read(), original);
    assert.deepEqual(f.requests, []);
  });
}

for (const boundary of ['page', 'media', 'asset', 'local']) {
  test('Delete skips durable remote receipts after process exit at ' + boundary, async t => {
    const f = deleteLog(t);
    const child = require('node:child_process').spawnSync(process.execPath, ['--test-name-pattern=crash', '-'], {
      cwd: __dirname, encoding: 'utf8', timeout: 30000,
      input: `
        const { Recorder } = require('../lib/recorder');
        const J = require('../lib/delete-journal');
        const auth = { status: () => ({ signedIn: true }), credential: async () => 'a1', pageOwner: () => 'a' };
        const rec = new Recorder({ dataDir: ${JSON.stringify(f.rec.d.dataDir)}, auth, getSettings: () => ({}),
          ui: { state() {}, flash() {} }, notify() {}, log() {} });
        clearInterval(rec.ticker);
        rec.pages.fetch = async () => new Response(null, { status: 204 });
        rec.client = async () => ({ apiKey: 'a1', deleteAsset: async () => {} });
        const save = J.save;
        J.save = (...args) => {
          save(...args);
          const entry = args[1];
          if ((entry.removed?.length === 1 ? 'asset' : entry.phase) === ${JSON.stringify(boundary)}) process.exit(73);
        };
        rec.deletes.start(${JSON.stringify(id)}, true);
      `,
    });
    assert.equal(child.status, 73, child.stderr);
    const next = f.make();
    let pages = 0;
    next.pages.fetch = async () => { pages++; return new Response(null, { status: 204 }); };
    next.resumeExportPolls({ resumeDeletions: true });
    await Promise.all(next.deletes.running.values());
    assert.equal(pages, boundary === 'page' ? 1 : 0);
    assert.deepEqual(removed(f), boundary === 'local' ? [] : boundary === 'asset' ? [asset.assetId] : [video.videoId, asset.assetId]);
    assert.equal(fs.existsSync(next.deletes.file(id)), false);
    assert.equal(fs.existsSync(next.deletes.tombstone(id)), false);
  });
}

test('Delete refuses stale meeting writes and appends after final clearance', async t => {
  const f = actionFixture(t, 'title');
  assert.ok((await f.rec.deletes.start(id, true)).ok);
  const dir = path.dirname(f.info);
  assert.throws(() => store.recorder.writeJson(f.info, {}));
  assert.throws(() => store.recorder.appendJsonLine(path.join(dir, 'events.jsonl'), {}));
  assert.throws(() => store.recorder.writeFileAtomic(path.join(dir, 'summary.md'), 'late'));
  assert.equal(fs.existsSync(dir), false);
});
