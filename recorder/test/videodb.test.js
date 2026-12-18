'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const V = require('../lib/videodb');
const credits = require('../lib/credits');
const { FakeRaw, tick, until } = require('./helpers');

const keepAlive = () => setInterval(() => {}, 20);

/** A connection like the SDK's WebSocketConnection: connect() resolves when VideoDB sends the connection id. */
function sdkSocket({ connect = 'ok', closeHangs = false } = {}) {
  const ws = {
    closeHandlers: [],
    connectionId: null,
    onClose(f) {
      this.closeHandlers.push(f);
    },
    connect() {
      this._connection = new FakeRaw({ close: () => ws.closeHandlers.forEach((f) => f()) });
      if (connect === 'hang') return new Promise(() => {});
      if (connect === 'close') {
        setTimeout(() => ws.closeHandlers.forEach((f) => f()), 10);
        return new Promise(() => {});
      }
      ws.connectionId = 'conn-1';
      return Promise.resolve(ws);
    },
    close() {
      return closeHangs ? new Promise(() => {}) : Promise.resolve();
    },
  };
  return ws;
}

const client = (conn, extra = {}) => new V.VideoDB({ sdk: { connect: () => conn }, apiKey: 'k', baseUrl: 'https://api.videodb.io', log: () => {}, ...extra });

test('a live connection that never gets its id gives up in time and drops the half-open socket (REC-20)', async () => {
  const keep = keepAlive();
  try {
    const ws = sdkSocket({ connect: 'hang' });
    const vdb = client({ connectWebsocket: async () => ws });
    const began = Date.now();
    await assert.rejects(vdb.websocket('c-1', { timeoutMs: 60 }), /did not open the live connection in time/);
    assert.ok(Date.now() - began < 500);
    assert.equal(ws._connection.terminated, true);
  } finally {
    clearInterval(keep);
  }
});

test('a connection VideoDB closes before sending its id fails at once instead of waiting for ever', async () => {
  const keep = keepAlive();
  try {
    const vdb = client({ connectWebsocket: async () => sdkSocket({ connect: 'close' }) });
    const began = Date.now();
    await assert.rejects(vdb.websocket('c-1', { timeoutMs: 5000 }), /closed the live connection while it was opening/);
    assert.ok(Date.now() - began < 1000);
  } finally {
    clearInterval(keep);
  }
});

test('closing a connection whose other end is gone is cut after the limit (REC-99)', async () => {
  const keep = keepAlive();
  try {
    const ws = sdkSocket({ closeHangs: true });
    await ws.connect();
    const began = Date.now();
    await V.closeSocket(ws, 50);
    assert.ok(Date.now() - began < 300);
    assert.equal(ws._connection.terminated, true);
  } finally {
    clearInterval(keep);
  }
});

test('pings notice a half-open connection, but never cut one whose server does not answer pings (REC-50)', async () => {
  const keep = keepAlive();
  try {
    const ws = sdkSocket();
    await ws.connect();
    let dead = 0;
    const watch = V.watchSocket(ws, { everyMs: 10, deadAfterMs: 50, onDead: () => (dead += 1) });
    await until(() => watch.pongs > 0, 500, 'a pong');
    ws._connection.answerPings = false;
    await until(() => dead === 1, 1000, 'the dead connection');
    assert.equal(ws._connection.terminated, true);

    const quiet = sdkSocket();
    await quiet.connect();
    quiet._connection.answerPings = false;
    let cut = false;
    const w2 = V.watchSocket(quiet, { everyMs: 10, deadAfterMs: 30, onDead: () => (cut = true) });
    await tick(150);
    assert.equal(cut, false, 'no pong ever came: pings cannot judge this connection');
    assert.ok(quiet._connection.pings > 3);
    w2.stop();
    assert.equal(V.watchSocket({}, {}), null, 'no way to ping: null');
  } finally {
    clearInterval(keep);
  }
});

test('a transcript start with a language: refusals and success:false throw, credits are recognised, a hang times out (REC-45, REC-46)', async () => {
  const keep = keepAlive();
  try {
    const stream = { id: 'rts-mic', startTranscript: async () => ({ via: 'sdk' }) };
    const mk = (fetch) => client({}, { fetch });
    await assert.rejects(mk(async () => ({ ok: true, status: 200, json: async () => ({ success: false, message: 'Transcription could not start' }) })).startTranscript(stream, { wsConnectionId: 'w', languageCode: 'hi' }), /Transcription could not start/);
    const refused = await mk(async () => ({ ok: false, status: 402, json: async () => ({ message: 'Insufficient credit' }) }))
      .startTranscript(stream, { wsConnectionId: 'w', languageCode: 'hi' })
      .catch((e) => e);
    assert.equal(credits.asInsufficientCredit(refused).status, 'insufficient_credit');
    const expired = await mk(async () => ({ ok: false, status: 401, json: async () => ({}) }))
      .startTranscript(stream, { wsConnectionId: 'w', languageCode: 'hi' })
      .catch((e) => e);
    assert.equal(V.isAuthError(expired), true);
    let signal = null;
    const hung = mk(async (url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    });
    await assert.rejects(hung.startTranscript(stream, { wsConnectionId: 'w', languageCode: 'hi', timeoutMs: 40 }), /did not answer the transcript request in time/);
    assert.equal(signal.aborted, true, 'the request is called off');
    const ok = await mk(async (url, init) => {
      assert.deepEqual(JSON.parse(init.body), { action: 'start', engine: 'assemblyai', language_code: 'hi', ws_connection_id: 'w' });
      return { ok: true, status: 200, json: async () => ({ success: true, data: { started: true } }) };
    }).startTranscript(stream, { wsConnectionId: 'w', languageCode: 'hi' });
    assert.deepEqual(ok, { started: true });
    assert.deepEqual(await mk(async () => assert.fail('no request without a language')).startTranscript(stream, { wsConnectionId: 'w' }), { via: 'sdk' });
    // Pro and speaker labels, with no language: Call.md's own request, since the SDK cannot send them.
    await mk(async (url, init) => {
      assert.deepEqual(JSON.parse(init.body), { action: 'start', engine: 'assemblyai', model_name: 'pro', speaker_labels: true, ws_connection_id: 'w' });
      return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
    }).startTranscript(stream, { wsConnectionId: 'w', model: 'pro', speakerLabels: true });
  } finally {
    clearInterval(keep);
  }
});

test('transcript lines are read from the transcription endpoint whatever list holds them (REC-51)', () => {
  const t = 1_800_000_000;
  assert.deepEqual(
    V.transcriptLines({ data: { segments: [{ text: ' b ', start: t + 5, end: t + 6 }, { text: 'a', start: t, end: t + 2 }, { text: '', start: t + 9 }, { text: 'no time' }, { text: 'interim', start: t, is_final: false }] } }),
    [
      { text: 'a', start: t * 1000, end: (t + 2) * 1000 },
      { text: 'b', start: (t + 5) * 1000, end: (t + 6) * 1000 },
    ]
  );
  assert.deepEqual(V.transcriptLines([{ transcript: 'x', startTime: t * 1000, endTime: t * 1000 + 500 }]), [{ text: 'x', start: t * 1000, end: t * 1000 + 500 }]);
  assert.deepEqual(V.transcriptLines({ total: 0 }), []);
  assert.deepEqual(V.transcriptLines(null), []);
});

test('VideoDB 401 answers are recognised in each shape the SDK uses (REC-82)', () => {
  assert.equal(V.isAuthError(Object.assign(new Error('Authentication Error: '), { name: 'AuthenticationError' })), true);
  assert.equal(V.isAuthError({ response: { status: 401 } }), true);
  assert.equal(V.isAuthError(new Error('Error 500: oops')), false);
  assert.equal(V.isAuthError(null), false);
});

test('after a capture restart the newest stream of each side is used', async () => {
  const conn = {
    getCaptureSession: async () => ({
      refresh: async () => {},
      rtstreams: [
        { id: 'old-mic', channelId: 'mic:default', createdAt: 1 },
        { id: 'new-mic', channelId: 'mic:default', createdAt: 5 },
        { id: 'sys', channelId: 'system_audio:default', createdAt: 2 },
      ],
    }),
  };
  const found = await client(conn).sessionStreams('cap-1', 'c-1');
  assert.deepEqual([found.me.id, found.them.id], ['new-mic', 'sys']);
});

test('a live index for a muted side asks VideoDB not to start its transcript (REC-54)', async () => {
  const seen = [];
  const stream = { indexAudio: async (cfg) => seen.push(cfg) };
  const vdb = client({});
  await vdb.liveIndex(stream, 'w1');
  await vdb.liveIndex(stream, 'w1', { autoStartTranscript: false });
  assert.equal('autoStartTranscript' in seen[0], false);
  assert.equal(seen[1].autoStartTranscript, false);
});

// ---------------------------------------------------------------- the mixed recording

test("without VideoDB's own export, the capture session's audio streams are listed, every one of them (MIX-01)", async () => {
  const conn = {
    getCaptureSession: async () => ({
      refresh: async () => {},
      status: 'stopped',
      rtstreams: [
        { id: 'mic-1', channelId: 'mic:default', createdAt: '2026-11-03T10:00:00Z', status: 'stopped' },
        { id: 'sys-1', channelId: 'system_audio:default', createdAt: '2026-11-03T10:00:00Z' },
        { id: 'mic-2', channelId: 'mic:default', createdAt: '2026-11-03T10:03:20Z' },
        { id: 'screen', channelId: 'display:1' },
      ],
    }),
  };
  assert.deepEqual(await client(conn).exportedRecording('cap-1', 'c-1'), {
    ready: false,
    status: 'stopped',
    streams: [
      { id: 'mic-1', side: 'me', createdAt: '2026-11-03T10:00:00Z', status: 'stopped' },
      { id: 'sys-1', side: 'them', createdAt: '2026-11-03T10:00:00Z', status: null },
      { id: 'mic-2', side: 'me', createdAt: '2026-11-03T10:03:20Z', status: null },
    ],
  });
});

test("a stream export goes through the SDK's own client without its wait, and keeps the whole answer", async () => {
  const calls = [];
  const answers = {
    'rts-a': () => ({ success: true, data: { videoId: 'a-1', name: 'mic - Recording', duration: 612.4, startTime: 1793700000, streamUrl: null } }),
    'rts-b': () => {
      throw Object.assign(new Error('Error 400: Bad Request'), { response: { status: 400, data: { success: false, message: 'Recording is still finalizing. Try again shortly.' } }, cause: 'Recording is still finalizing. Try again shortly.' });
    },
    'rts-c': () => {
      throw Object.assign(new Error('Error 400: Bad Request'), { response: { status: 400, data: { success: false, message: 'No recording found for this stream.' } }, cause: 'No recording found for this stream.' });
    },
    'rts-d': () => {
      throw Object.assign(new Error('Error 402: Payment Required'), { response: { status: 402, data: { message: 'Insufficient credit' } }, cause: 'Insufficient credit' });
    },
  };
  const vdb = client({
    vhttp: {
      post: async (urlSeries, body, options, poll) => {
        calls.push({ urlSeries, body, poll });
        return answers[urlSeries[1]]();
      },
    },
  });
  assert.deepEqual(await vdb.exportStream('rts-a'), { state: 'ready', assetId: 'a-1', duration: 612.4, startMs: 1793700000000, fields: ['duration', 'name', 'startTime', 'streamUrl', 'videoId'] });
  assert.deepEqual(calls[0], { urlSeries: ['rtstream', 'rts-a', 'export'], body: {}, poll: { wait: false } });
  assert.deepEqual(await vdb.exportStream('rts-b'), { state: 'pending' });
  assert.deepEqual(await vdb.exportStream('rts-c'), { state: 'none' });
  const error = await vdb.exportStream('rts-d').catch((e) => e);
  assert.ok(credits.asInsufficientCredit(error), 'an out-of-credit answer reaches the recorder as one');
  await assert.rejects(client({}).exportStream('rts-a'), /cannot export a recording/);
});

test('export answers in every shape: still running, refused, without an asset yet, without a length, or failed', () => {
  assert.deepEqual(V.exportAnswer({ status: 'processing', data: { outputUrl: 'https://x' } }), { state: 'processing', jobUrl: 'https://x' });
  assert.deepEqual(V.exportAnswer({ success: false, message: 'Recording is still finalizing. Try again shortly.' }), { state: 'pending' });
  assert.deepEqual(V.exportAnswer({ success: false, message: 'No recording found for this stream.' }), { state: 'none' });
  assert.throws(() => V.exportAnswer({ success: true, data: {} }), /did not confirm/);
  assert.deepEqual(V.exportAnswer({ success: true, data: { audioId: 'a-9', name: 'x' } }), { state: 'ready', assetId: 'a-9', duration: null, startMs: null, fields: ['audioId', 'name'] });
  assert.throws(() => V.exportAnswer({ success: false, message: 'Something broke.' }), /Something broke/);
  assert.equal(V.exportRefusal('Error 400: Recording is still finalising'), 'pending');
  assert.equal(V.exportRefusal('Error 500: Internal error'), null);
});

test("a render goes through the SDK's own client without its wait: a job to ask about, then its links, wherever VideoDB puts them", async () => {
  const seen = [];
  const vdb = client({
    vhttp: {
      post: async (urlSeries, body, options, poll) => {
        seen.push({ urlSeries, poll });
        return { success: true, status: 'processing', data: { outputUrl: 'https://api.example/async-response/r1' } };
      },
      get: async (urlSeries, options, poll) => {
        seen.push({ urlSeries, poll });
        return { success: true, status: 'done', response: { success: true, data: { stream_url: 'https://s.example/v.m3u8', player_url: 'https://console.videodb.io/player?url=v' } } };
      },
    },
  });
  assert.deepEqual(await vdb.startRender({ timeline: {} }), { status: 'processing', jobUrl: 'https://api.example/async-response/r1' });
  assert.deepEqual(await vdb.renderStatus('https://api.example/async-response/r1'), { status: 'done', streamUrl: 'https://s.example/v.m3u8', playerUrl: 'https://console.videodb.io/player?url=v' });
  assert.deepEqual(seen.map((s) => [s.urlSeries[0], s.poll]), [
    ['editor', { wait: false }],
    ['https://api.example/async-response/r1', { wait: false }],
  ]);
  assert.deepEqual(V.renderAnswer({ status: 'done', data: { streamUrl: 'https://s.example/a.m3u8' } }).playerUrl, 'https://console.videodb.io/player?url=https%3A%2F%2Fs.example%2Fa.m3u8');
  assert.throws(() => V.renderAnswer({ success: false, status: 'failed', message: 'Render failed.' }), /Render failed/);
  assert.throws(() => V.renderAnswer({ success: true, status: 'done', data: {} }), /did not return the rendered video/);
});

test('an asset length comes from the audio, or the video for an m- id', async () => {
  const vdb = client({ getCollection: async () => ({ getAudio: async (id) => ({ id, length: '600.5' }), getVideo: async (id) => ({ id, length: 0 }) }) });
  assert.equal(await vdb.assetLength('c-1', 'a-1'), 600.5);
  assert.equal(await vdb.assetLength('c-1', 'm-1'), null);
});

test('the collection: found by its cached id or its name, made only when asked to (the count-in only looks)', async () => {
  const made = [];
  const conn = (collections) => ({
    getCollection: async (id) => {
      const c = collections.find((x) => x.id === id);
      if (!c) throw new Error('Collection not found');
      return c;
    },
    getCollections: async () => collections,
    createCollection: async (name) => {
      made.push(name);
      return { id: 'c-new', name };
    },
  });
  const client = (collections) => new V.VideoDB({ sdk: { connect: () => conn(collections) }, apiKey: 'k' });
  const named = [{ id: 'c-1', name: V.COLLECTION_NAME }];
  assert.equal(await client(named).collectionId('c-1', { create: false }), 'c-1');
  assert.equal(await client(named).collectionId('c-gone', { create: false }), 'c-1');
  assert.equal(await client([]).collectionId(null, { create: false }), null);
  assert.deepEqual(made, []);
  assert.equal(await client([]).collectionId(null), 'c-new');
  assert.deepEqual(made, [V.COLLECTION_NAME]);
});

test('createCaptureSession names session, labelVideo preserves metadata via vhttp.patch on sdk.Video, startUpload forwards metadata, and closeEmptySession cleans up', async () => {
  class SdkVideo {
    constructor(id) {
      this.id = id;
      this.name = 'old';
    }
    async update() {
      throw new Error('sdk Video.update drops metadata and should be bypassed when vhttp.patch is available');
    }
    async indexSpokenWords() {
      return { success: true };
    }
  }
  class SdkCaptureSession {}
  const patched = [];
  const posted = [];
  const created = [];
  const fetches = [];
  const sdkVideo = new SdkVideo('m-sdk-1');
  const stubVideo = {
    async update(body) {
      patched.push(['stub', body]);
    },
    async indexSpokenWords() {
      return { success: true };
    },
  };
  let nextVideo = sdkVideo;
  const vdb = new V.VideoDB({
    apiKey: 'secret-key',
    baseUrl: 'https://api.example/',
    fetch: async (url, init) => {
      fetches.push({ url, init: { ...init, body: JSON.parse(init.body) } });
      return { ok: true };
    },
    sdk: {
      Video: SdkVideo,
      CaptureSession: SdkCaptureSession,
      connect: () => ({
        vhttp: {
          patch: async (urlSeries, body) => {
            patched.push([urlSeries.join('/'), body]);
            return { success: true };
          },
          post: async (urlSeries, body, opts, poll) => {
            posted.push({ urlSeries, body, poll });
            return { success: true, status: 'processing', data: { outputUrl: 'https://api.example/async-response/upload-1' } };
          },
        },
        getCollection: async () => ({
          createCaptureSession: async (cfg) => {
            created.push(cfg);
            return { id: 'cap-named', ...cfg };
          },
          getVideo: async () => nextVideo,
        }),
      }),
    },
  });

  await vdb.createCaptureSession('c-1', { wsConnectionId: 'ws-1', name: 'Weekly sync', metadata: { app: 'call-md', recording_started_at: '2026-12-18T10:00:00.000Z' } });
  assert.deepEqual(created, [{
    endUserId: 'call-md',
    wsConnectionId: 'ws-1',
    name: 'Weekly sync',
    metadata: { app: 'call-md', recording_started_at: '2026-12-18T10:00:00.000Z', title: 'Weekly sync', name: 'Weekly sync' },
  }]);

  const meta = { capture_session_id: 'cap-named', recording_started_at: '2026-12-18T10:00:00.000Z' };
  assert.deepEqual(await vdb.labelVideo('c-1', 'm-sdk-1', { name: 'Weekly sync · Dec 18', metadata: meta }), { named: true, indexed: true });
  nextVideo = stubVideo;
  assert.deepEqual(await vdb.labelVideo('c-1', 'm-stub-1', { name: 'Stub Call · Dec 18', metadata: meta, index: false }), { named: true, indexed: false });
  assert.deepEqual(patched, [
    ['video/m-sdk-1', { name: 'Weekly sync · Dec 18', metadata: meta }],
    ['stub', { name: 'Stub Call · Dec 18', metadata: meta }],
  ]);

  await vdb.startUpload('c-1', { url: 'https://files.example/a.mp4', name: 'Weekly sync', description: 'desc', metadata: meta });
  assert.equal(posted[0].urlSeries.join('/'), 'collection/c-1/upload');
  assert.deepEqual(posted[0].body.metadata, meta);

  let deleted = false;
  assert.equal(await vdb.closeEmptySession('c-1', { id: 'cap-1', delete: async () => { deleted = true; } }), true);
  assert.equal(deleted, true);
  assert.equal(await vdb.closeEmptySession('c-1', { id: 'cap-2' }), true);
  assert.deepEqual(fetches, [{
    url: 'https://api.example/capture/session/cap-2/stop',
    init: { method: 'POST', headers: { 'content-type': 'application/json', 'x-access-token': 'secret-key' }, body: { collection_id: 'c-1' } },
  }]);
  assert.equal(await vdb.closeEmptySession('c-1', null), false);
});
