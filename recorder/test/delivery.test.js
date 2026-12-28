'use strict';

/**
 * The recording file a newer capture program writes on a Mac and sends to
 * VideoDB after the call (lib/delivery.js), with the fake capture from
 * helpers.js standing for the capture program. Cases from the team's case catalogue
 * are named in brackets.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { Delivery, resultOf, codeOf, STAGE_STATE } = require('../lib/delivery');
const { FakeCaptureClient, binaryError, tick, until } = require('./helpers');

const FAST = { commandMs: 100, finishWaitMs: 200, lookEveryMs: 20, tokenEveryMs: 40, shutdownMs: 50, resumeMs: 5, restartMs: 20 };

/** A delivery with its listeners written down. ours: the capture sessions that are this app's meetings. */
function setup({ ours = ['cap-1'], token = () => 'tok', open = null, timing, kept = null, relaunch = false, cap = true, sound = null } = {}) {
  if (!relaunch) FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const seen = { states: [], ready: [], failed: [], logs: [], tokens: 0 };
  const known = new Set(ours);
  const d = new Delivery({
    log: (level, msg, extra) => seen.logs.push({ level, msg, ...(extra || {}) }),
    canSend: () => true,
    token: async () => {
      seen.tokens += 1;
      const t = await token(seen.tokens);
      const value = t === 'tok' ? `tok-${seen.tokens}` : t;
      return () => value;
    },
    knows: (sessionId) => known.has(sessionId),
    ...(sound ? { sound } : {}),
    onState: (sessionId, job) => seen.states.push([sessionId, job.state, job.percent]),
    onReady: (sessionId, record) => seen.ready.push([sessionId, record]),
    onFailed: (sessionId, reason) => seen.failed.push([sessionId, reason]),
    cap, // the token cap and what goes with it: capture 0.3.10 (cap false is the 0.3.9 pin)
    ...(open ? { open } : {}),
    ...(kept ? { tokens: { read: (sessionId, recordingId) => kept.get(recordingId), write: (sessionId, recordingId, n) => kept.set(recordingId, n) } } : {}),
    timing: { ...FAST, ...(timing || {}) },
  });
  return { d, seen, known };
}

/** A capture process that recorded a session and stopped: its file is being closed. */
async function recorded(d, sessionId = 'cap-1') {
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.recordingIn(client, sessionId);
  await client.startSession({ sessionId, channels: [{ channelId: 'mic', type: 'audio' }] });
  await client.stopSession();
  return client;
}

const relays = (client) => client.calls.filter((c) => c[0] === 'command' && c[1] === 'relayRecording').map((c) => c[2]);
const lists = (client) => client.calls.filter((c) => c[0] === 'command' && c[1] === 'listLocalRecordings').length;

test('the whole way: the kept process closes the file, gets a fresh token when it asks, says how far it is, and is ended once VideoDB has the video [FILE-01]', async () => {
  const { d, seen } = setup();
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  assert.equal(d.finishing(), true, 'the file is being closed: no other capture process may start');
  assert.deepEqual(d.summary(), { state: 'finishing', percent: null, count: 1 });
  assert.equal(d.busy(), true);

  const file = client.fileReady({ durationSeconds: 612 });
  await until(() => relays(client).length === 1, 500, 'the token');
  assert.deepEqual(relays(client), [{ recordingId: file.recordingId, uploadToken: 'tok-1' }], 'asked for once, answered once, with a token made for it');
  assert.equal(d.finishing(), false);
  await until(() => d.job('cap-1').state === 'sending');

  client.progress(3);
  client.progress(4);
  client.progress(4.2);
  client.progress(41);
  client.progress(42);
  client.progress(44);
  assert.deepEqual(d.summary(), { state: 'sending', percent: 44, count: 1 });
  assert.deepEqual(seen.states.filter((s) => s[1] === 'sending').map((s) => s[2]), [null, 3, 4, 41, 42, 44], 'told whenever the shown whole percent changes, including 42 -> 44');

  client.delivered({ videoId: 'm-9', playerUrl: 'https://console.videodb.io/player?url=x', streamUrl: 'https://stream.example/x.m3u8' });
  assert.deepEqual(seen.ready, [['cap-1', { video_id: 'm-9', player_url: 'https://console.videodb.io/player?url=x', stream_url: 'https://stream.example/x.m3u8', length_sec: 612, partial: null, recording_id: file.recordingId }]]);
  assert.equal(d.busy(), false);
  assert.equal(d.summary(), null);
  await until(() => client.calls.some((c) => c[0] === 'shutdown'), 500, 'the kept process to end');
  assert.equal(d.kept, null);
  assert.deepEqual(seen.failed, []);
  // No token and nothing about the file's place or size ever reaches the log.
  assert.ok(!JSON.stringify(seen.logs).includes('tok-1'));
});

test('a file that stopped early is still the recording, flagged so the review page can say its end may be missing [FILE-02]', async () => {
  const { d, seen } = setup();
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  client.fileReady({ durationSeconds: 90, partial: true, partialReason: 'salvaged' });
  await until(() => relays(client).length === 1);
  client.delivered({ videoId: 'm-2' });
  assert.equal(seen.ready[0][1].partial, 'salvaged');
  assert.equal(seen.ready[0][1].length_sec, 90);
  await d.shutdown();
});

test('files of another app that uses the same capture program are left alone: no token, no listener told [FILE-03]', async () => {
  const { d, seen } = setup();
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.recordingIn(client, 'cap-1');
  for (const name of ['recording-token-needed', 'local-recording-ready', 'processing-progress', 'processing-complete', 'recording-relay-failed', 'local-recording-failed']) {
    client.binaryManager.emit(name, { recordingId: 'live-other-1', sessionId: 'someone-elses', percent: 50, result: { videoId: 'm-x' } });
  }
  await tick(30);
  assert.equal(seen.tokens, 0);
  assert.deepEqual([seen.states, seen.ready, seen.failed, relays(client)], [[], [], [], []]);
  assert.equal(d.busy(), false);
  // Junk from the capture program is as harmless.
  for (const junk of [null, 'x', 7, {}, { sessionId: 5 }]) client.binaryManager.emit('recording-token-needed', junk);
  assert.equal(d.busy(), false);
  await d.shutdown();
});

test('no token for the call that is recording now: a file an earlier process of this call left waits until the call has stopped [FILE-04]', async () => {
  const { d, seen } = setup();
  // The first capture process of the call died; its file is closed by the next one, which asks for a token for it.
  const first = new FakeCaptureClient({ sessionToken: 'st' });
  d.recordingIn(first, 'cap-1');
  await first.startSession({ sessionId: 'cap-1', channels: [] });
  d.recordingOver(first);
  const second = new FakeCaptureClient({ sessionToken: 'st' });
  d.recordingIn(second, 'cap-1');
  await second.ensureInitialized(); // asks for a token for the first file
  await second.startSession({ sessionId: 'cap-1', channels: [] });
  await tick(40);
  assert.equal(seen.tokens, 0, 'sending a file ends its capture session at VideoDB, which would end the live call');
  assert.deepEqual(relays(second), []);
  assert.equal(d.busy(), false);

  // The call stops: two files for one meeting. VideoDB takes one per capture session, so the longest is sent.
  await second.stopSession();
  FakeCaptureClient.files[0].durationSeconds = 1500; // 25 minutes before the capture died
  d.keep(second, 'cap-1', { several: true });
  second.fileReady({ durationSeconds: 300 });
  await until(() => relays(second).length === 1, 500, 'one token');
  assert.equal(relays(second)[0].recordingId, FakeCaptureClient.files[0].recordingId, 'the longer file');
  assert.equal(relays(second).length, 1, 'and only that one');
  assert.ok(seen.logs.some((l) => /several files/.test(l.msg)));
  await d.shutdown();
});

test('a token that cannot be made now (signed out, VideoDB not reachable) is tried again, and never sent empty [FILE-05]', async () => {
  let plan = [null, 'throw'];
  const { d, seen } = setup({
    token: () => {
      const next = plan.shift();
      if (next === 'throw') throw new Error('getaddrinfo ENOTFOUND api.videodb.io');
      return next === undefined ? 'tok' : next;
    },
  });
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  client.fileReady();
  await until(() => relays(client).length === 1, 1000, 'the third try');
  assert.equal(seen.tokens, 3);
  assert.equal(relays(client)[0].uploadToken, 'tok-3');
  assert.ok(relays(client).every((r) => r.uploadToken));
  await d.shutdown();
});

test('trouble on the way: "still trying" is shown and waited out; "gave up for now" gets a new token; a final no ends it [FILE-06]', async () => {
  const { d, seen } = setup();
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  client.fileReady();
  await until(() => relays(client).length === 1);

  client.relayFailed({ retrying: true, retryable: true });
  assert.equal(d.job('cap-1').state, 'retrying');
  assert.deepEqual(seen.failed, [], 'the capture program keeps trying, and so nothing has failed');
  client.progress(10);
  assert.equal(d.job('cap-1').state, 'sending', 'and it got through after all');

  // It gave up for now (its tries are spent): the file waits, and the next look hands it a new token.
  client.relayFailed({ retrying: false, retryable: true });
  assert.equal(d.job('cap-1').state, 'waiting');
  FakeCaptureClient.files[0].stage = 'awaiting_token';
  await until(() => relays(client).length === 2, 1000, 'a new token');
  assert.deepEqual(seen.failed, []);

  client.relayFailed({ retrying: false, retryable: false });
  assert.deepEqual(seen.failed, [['cap-1', 'delivery_failed']]);
  assert.equal(d.busy(), false);
  await until(() => client.calls.some((c) => c[0] === 'shutdown'), 500, 'the kept process to end');
});

const accepted = () => FakeCaptureClient.files.map((f) => (f.tokens || []).length);

test('capture 0.3.10: a token VideoDB rejected twice gets a fresh one at once; the first token and three replacements are the most a file gets, by any path, and the call stays processing [FILE-06b]', async () => {
  const { d, seen } = setup();
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  client.fileReady();
  await until(() => accepted()[0] === 1, 500, 'the first token');
  for (let i = 2; i <= 4; i += 1) {
    client.tokenError(); // the file is waiting for a token again, as the capture program says
    await until(() => accepted()[0] === i, 500, `accepted token ${i}`);
  }
  assert.equal(new Set(FakeCaptureClient.files[0].tokens).size, 4, 'every hand-over is a new token');
  // The capture program waits again, and asks (and the look finds it waiting): neither gets a fifth token.
  FakeCaptureClient.files[0].stage = 'awaiting_token';
  client.binaryManager.emit('recording-token-needed', { recordingId: FakeCaptureClient.files[0].recordingId, sessionId: 'cap-1', stage: 'awaiting_token' });
  client.tokenError();
  await until(() => seen.logs.some((l) => /no more tokens for it/.test(l.msg)), 1000, 'the cap');
  await tick(120);
  assert.deepEqual(accepted(), [4], 'no fifth accepted token, not from the asking nor from the polling');
  assert.deepEqual(seen.failed, [], 'the call is not failed by us: it stays processing');
  assert.ok(d.job('cap-1'), 'the file is still followed');
  assert.equal(seen.logs.filter((l) => /no more tokens for it/.test(l.msg)).length, 1, 'said once');
  assert.ok(!JSON.stringify(seen.logs).includes('tok-'), 'no token is logged');
  // It ends only when the capture program itself says the file is final.
  client.relayFailed({ retrying: false, retryable: false });
  assert.deepEqual(seen.failed, [['cap-1', 'delivery_failed']]);
  await d.shutdown();
});

test('capture 0.3.10: the cap on a file\'s tokens survives a relaunch, which does not start the count again [FILE-06d]', async () => {
  const kept = new Map();
  const first = setup({ kept });
  const client = await recorded(first.d);
  first.d.keep(client, 'cap-1');
  client.fileReady();
  await until(() => accepted()[0] === 1, 500);
  for (let i = 2; i <= 4; i += 1) {
    client.tokenError();
    await until(() => accepted()[0] === i, 500);
  }
  assert.equal([...kept.values()][0], 4, 'kept for the next launch');
  await first.d.shutdown();

  // The app starts again: a new delivery, a new capture process, the same file still waiting for a token.
  const again = setup({ kept, relaunch: true });
  const sender = new FakeCaptureClient({ sessionToken: 'st' });
  again.d.watch(sender);
  FakeCaptureClient.files[0].stage = 'awaiting_token';
  again.d.keep(sender, 'cap-1', { several: true });
  await until(() => again.seen.logs.some((l) => /no more tokens for it/.test(l.msg)), 1000, 'the kept cap is honoured');
  await tick(120);
  assert.deepEqual(accepted(), [4], 'no fresh count after the relaunch');
  assert.deepEqual(again.seen.failed, [], 'and the call stays processing');
  assert.ok(again.d.job('cap-1'));
  assert.equal(again.seen.logs.filter((l) => /no more tokens for it/.test(l.msg)).length, 1, 'said once, however often the capture program asks');
  await again.d.shutdown();
});

test('capture 0.3.10: after a launch (several files to choose from) a token-error still gets the selected file its replacement token [FILE-06e]', async () => {
  const { d } = setup();
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-1', sessionId: 'cap-1', stage: 'awaiting_token', durationSeconds: 300, partial: false, partialReason: null, error: null, result: null, owner: client });
  d.keep(client, 'cap-1', { several: true }); // what a launch makes of a meeting whose file is still to come
  await until(() => accepted()[0] === 1, 1000, 'the first token, after the list chose the file');
  assert.equal(d.job('cap-1').recordingId, 'live-cap-1-1');
  client.tokenError({ sessionId: 'cap-1', staleListing: true }); // the list still says uploading: only the event tells
  await until(() => accepted()[0] === 2, 1000, 'the replacement token');
  assert.equal(new Set(FakeCaptureClient.files[0].tokens).size, 2);
  await d.shutdown();
});

test('capture 0.3.10: a file the capture program stopped sending for good does not hide a sibling that can still go; only when none is left does the call fail [FILE-06f]', async () => {
  const { d, seen } = setup();
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const file = (recordingId, extra) => ({ recordingId, sessionId: 'cap-1', durationSeconds: 60, partial: false, partialReason: null, error: null, result: null, owner: client, ...extra });
  FakeCaptureClient.files.push(file('live-cap-1-1', { stage: 'failed', durationSeconds: 600, retryable: false, error: 'Server rejected media' }));
  FakeCaptureClient.files.push(file('live-cap-1-2', { stage: 'awaiting_token', durationSeconds: 120 }));
  d.keep(client, 'cap-1', { several: true });
  await until(() => accepted()[1] === 1, 1000, 'the token for the file that can still go');
  assert.equal(accepted()[0] || 0, 0, 'none for the one that is final');
  assert.deepEqual(seen.failed, [], 'the call is not over');
  await d.shutdown();

  const none = setup();
  const c2 = new FakeCaptureClient({ sessionToken: 'st' });
  none.d.watch(c2);
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-1', sessionId: 'cap-1', stage: 'failed', durationSeconds: 600, retryable: false, partial: false, partialReason: null, error: 'x', result: null, owner: c2 });
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-2', sessionId: 'cap-1', stage: 'failed', durationSeconds: 120, retryable: false, partial: false, partialReason: null, error: 'x', result: null, owner: c2 });
  none.d.keep(c2, 'cap-1', { several: true });
  await until(() => none.seen.failed.length === 1, 1000, 'no usable file left');
  assert.deepEqual(none.seen.failed, [['cap-1', 'delivery_failed']]);
  assert.deepEqual(accepted(), [0, 0]);
  await none.d.shutdown();
});

const addFile = (client, recordingId, extra = {}) => {
  FakeCaptureClient.files.push({ recordingId, sessionId: 'cap-1', stage: 'awaiting_token', durationSeconds: 300, partial: false, partialReason: null, error: null, result: null, owner: client, ...extra });
  return FakeCaptureClient.files[FakeCaptureClient.files.length - 1];
};

test('capture 0.3.9 (the current pin): no cap, no kept count, and the older policies stay exactly as they were [FILE-06g]', async () => {
  const kept = new Map();
  const { d, seen } = setup({ cap: false, kept });
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  client.fileReady();
  await until(() => accepted()[0] === 1, 500);
  // A 0.3.9 program does not say a token was rejected, and Call.md does not act on the event if one comes.
  client.tokenError({ staleListing: true }); // the list still says uploading: only the event could tell
  await tick(100);
  assert.equal(accepted()[0], 1, 'a token-error is ignored with the gate off');
  // What it does say is that it asks again: every ask gets a token, with no budget.
  for (let i = 2; i <= 6; i += 1) {
    FakeCaptureClient.files[0].wantsToken = true;
    FakeCaptureClient.files[0].stage = 'awaiting_token';
    client.binaryManager.emit('recording-token-needed', { recordingId: FakeCaptureClient.files[0].recordingId, sessionId: 'cap-1', stage: 'awaiting_token' });
    await until(() => accepted()[0] === i, 500, `token ${i}`);
  }
  assert.equal(accepted()[0], 6, 'tokens keep being handed over, as before');
  assert.equal(kept.size, 0, 'no count is read or kept');
  assert.ok(!seen.logs.some((l) => /no more tokens/.test(l.msg)));
  await d.shutdown();

  // A failed listing without a word on whether it may go on: one more token, then the call is given up (as before).
  const old = setup({ cap: false });
  const c2 = new FakeCaptureClient({ sessionToken: 'st' });
  old.d.watch(c2);
  const f = addFile(c2, 'live-cap-1-1', { stage: 'failed', durationSeconds: 300 });
  old.d.keep(c2, 'cap-1');
  await until(() => (f.tokens || []).length === 1, 1000, 'the one more token');
  f.stage = 'failed';
  await until(() => old.seen.failed.length === 1, 1000, 'given up after the second failed listing');
  assert.deepEqual(old.seen.failed, [['cap-1', 'delivery_failed']]);
  await old.d.shutdown();

  // A final answer for the selected file of several ends the call at once, as before.
  const sev = setup({ cap: false });
  const c3 = new FakeCaptureClient({ sessionToken: 'st' });
  sev.d.watch(c3);
  addFile(c3, 'live-cap-1-1', { durationSeconds: 600 });
  addFile(c3, 'live-cap-1-2', { durationSeconds: 120 });
  sev.d.keep(c3, 'cap-1', { several: true });
  await until(() => sev.d.job('cap-1')?.recordingId === 'live-cap-1-1', 1000, 'the longest is followed');
  c3.binaryManager.emit('recording-relay-failed', { recordingId: 'live-cap-1-1', sessionId: 'cap-1', retryable: false, retrying: false });
  assert.deepEqual(sev.seen.failed, [['cap-1', 'delivery_failed']]);
  await sev.d.shutdown();
});

test('capture 0.3.10: two hand-overs for one file are never both on their way: the budget is checked again once the first has settled [FILE-06h]', async () => {
  const kept = new Map([['live-cap-1-1', 3]]);
  const { d, seen } = setup({ kept });
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const f = addFile(client, 'live-cap-1-1', { durationSeconds: 600 });
  FakeCaptureClient.relayAckMs = 160; // the token is taken at once, the answer comes after the 100 ms the command is given
  d.keep(client, 'cap-1');
  await until(() => (f.tokens || []).length === 1, 1000, 'the 4th token, taken');
  await tick(130); // the command has timed out by now; its answer is still to come
  assert.equal(kept.get('live-cap-1-1'), 4, 'the budget was reserved before the command went');
  client.tokenError({ sessionId: 'cap-1' });
  await tick(300);
  assert.equal((f.tokens || []).length, 1, 'only one command was accepted, whatever the late answer');
  assert.equal(kept.get('live-cap-1-1'), 4, 'and the count is 4, not 3 and not 5');
  assert.deepEqual(seen.failed, []);
  await d.shutdown();
});

test('capture 0.3.10: a reservation is given back only for a definite refusal, early or late; an answer that never comes keeps it [FILE-06l]', async () => {
  const kept = new Map([['live-cap-1-1', 1]]);
  const { d } = setup({ kept });
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const f = addFile(client, 'live-cap-1-1', { durationSeconds: 600 });
  // Refused at once by the capture program: nothing was taken, nothing is spent.
  FakeCaptureClient.relayErrors.push('RECORDING_BUSY');
  d.keep(client, 'cap-1');
  await until(() => d.dirty.size === 0 && kept.get('live-cap-1-1') === 1 && client.calls.some((c) => c[1] === 'relayRecording'), 1000, 'the refusal');
  await until(() => (f.tokens || []).length === 1, 1500, 'the next hand-over, which is taken');
  assert.equal(kept.get('live-cap-1-1'), 2, 'only the taken token is counted');
  await d.shutdown();

  // Refused late (after the command's time): the reservation comes back when the refusal does.
  const lateKept = new Map([['live-cap-1-1', 1]]);
  const late = setup({ kept: lateKept });
  FakeCaptureClient.relayAckMs = 160;
  FakeCaptureClient.relayLateRefusal = 'RECORDING_BUSY';
  const c2 = new FakeCaptureClient({ sessionToken: 'st' });
  late.d.watch(c2);
  addFile(c2, 'live-cap-1-1', { durationSeconds: 600 });
  late.d.keep(c2, 'cap-1');
  await until(() => lateKept.get('live-cap-1-1') === 2, 1000, 'the budget reserved before the command goes');
  await until(() => lateKept.get('live-cap-1-1') === 1, 1000, 'and given back when the refusal comes after all');
  FakeCaptureClient.relayLateRefusal = null;
  FakeCaptureClient.relayAckMs = 0;
  await late.d.shutdown();

  // An answer that never comes keeps the reservation: the token may have been taken.
  const none = new Map([['live-cap-1-1', 1]]);
  const n = setup({ kept: none });
  FakeCaptureClient.relayAckMs = 400;
  const c3 = new FakeCaptureClient({ sessionToken: 'st' });
  n.d.watch(c3);
  addFile(c3, 'live-cap-1-1', { durationSeconds: 600 });
  n.d.keep(c3, 'cap-1');
  await tick(250);
  assert.equal(none.get('live-cap-1-1'), 2, 'kept after the time ran out');
  FakeCaptureClient.relayAckMs = 0;
  await n.d.shutdown();
});

test('capture 0.3.10: only a count that was never written is zero; anything that is not a count is damage and counts as spent [FILE-06m]', async () => {
  const cases = [
    ['never written (absent)', undefined, 1],
    ['a word', 'bad', 0],
    ['a negative number', -5, 0],
    ['a fraction', 1.5, 0],
    ['null', null, 0],
    ['an object', { n: 1 }, 0],
    ['a count that is spent', 4, 0],
    ['a count with room', 2, 1],
  ];
  for (const [what, value, expected] of cases) {
    const { d } = setup();
    d.d.tokens = { read: () => value, write: () => {} };
    const client = new FakeCaptureClient({ sessionToken: 'st' });
    d.watch(client);
    const f = addFile(client, 'live-cap-1-1', { durationSeconds: 600 });
    d.keep(client, 'cap-1');
    await tick(200);
    assert.equal((f.tokens || []).length, expected, what);
    await d.shutdown();
  }
});

test('capture 0.3.10: a kept count that cannot be read is not taken for zero [FILE-06i]', async () => {
  // Busy at first, then readable: nothing is handed over meanwhile, and then the saved 4 holds.
  let reads = 0;
  const { d, seen } = setup();
  d.d.tokens = { read: () => { reads += 1; if (reads <= 3) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }); return 4; }, write: () => { throw new Error('must not be written'); } };
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const f = addFile(client, 'live-cap-1-1', { durationSeconds: 600 });
  d.keep(client, 'cap-1');
  await until(() => reads >= 4, 2000, 'read again');
  await tick(80);
  assert.equal((f.tokens || []).length, 0, 'nothing handed over, before or after: the saved 4 is the cap');
  assert.equal(seen.logs.filter((l) => /could not read how many tokens/.test(l.msg)).length, 1, 'said once');
  await d.shutdown();
});

test('capture 0.3.10: a token is not sent until its reservation is on disk, and a restart during failed writes never gets past the budget [FILE-06n]', async () => {
  const kept = new Map([['live-cap-1-1', 3]]);
  let broken = true;
  let attempts = 0;
  const store = { read: (s, r) => kept.get(r), write: (s, r, n) => { attempts += 1; if (broken) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }); kept.set(r, n); } };

  const first = setup({ kept: null });
  first.d.d.tokens = store;
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  first.d.watch(client);
  const f = addFile(client, 'live-cap-1-1', { durationSeconds: 600 });
  first.d.keep(client, 'cap-1');
  await until(() => attempts >= 3, 1000, 'tries to reserve the 4th token');
  assert.equal((f.tokens || []).length, 0, 'nothing is sent while the reservation cannot be written');
  assert.equal(kept.get('live-cap-1-1'), 3);
  await first.d.shutdown();

  // The app starts again with the disk still busy: still nothing is sent.
  const again = setup({ relaunch: true });
  again.d.d.tokens = store;
  const sender = new FakeCaptureClient({ sessionToken: 'st' });
  again.d.watch(sender);
  again.d.keep(sender, 'cap-1', { several: true });
  await tick(150);
  assert.equal((f.tokens || []).length, 0);
  assert.equal(kept.get('live-cap-1-1'), 3);

  // The disk recovers: exactly one more token, and the count on disk says so (never 5 accepted for 4 kept).
  broken = false;
  await until(() => (f.tokens || []).length === 1, 1500, 'the 4th token, once it is on disk');
  await tick(150);
  assert.equal((f.tokens || []).length, 1, 'the budget holds');
  assert.equal(kept.get('live-cap-1-1'), 4, 'accepted and kept agree');
  await again.d.shutdown();
});

test('capture 0.3.10: one file final (retryable false) next to one that can still go: the call stays pending whichever is listed first, and right after the other\'s last token [FILE-06y]', async () => {
  for (const order of ['final first', 'waiting first']) {
    const kept = new Map([['live-cap-1-2', 3]]); // B has had three tokens: the next is its 4th
    const { d, seen } = setup({ kept });
    const client = new FakeCaptureClient({ sessionToken: 'st' });
    d.watch(client);
    const file = (recordingId, extra) => ({ recordingId, sessionId: 'cap-1', durationSeconds: 120, partial: false, partialReason: null, error: null, result: null, owner: client, ...extra });
    const finalFile = file('live-cap-1-1', { stage: 'failed', retryable: false, durationSeconds: 600, error: 'Server rejected media' });
    const waiting = file('live-cap-1-2', { stage: 'awaiting_token' });
    FakeCaptureClient.files.push(...(order === 'final first' ? [finalFile, waiting] : [waiting, finalFile]));
    d.keep(client, 'cap-1', { several: true });
    await until(() => (waiting.tokens || []).length === 1, 1500, `${order}: the file that can still go gets its token`);
    assert.equal(kept.get('live-cap-1-2'), 4, `${order}: that was its 4th`);
    await tick(250); // right after the 4th token, B uploading and A final: nothing is told
    assert.deepEqual(seen.failed, [], `${order}: the call stays pending`);
    assert.ok(d.job('cap-1'), `${order}: and is still followed`);
    // And with the 4th spent and the file waiting again, there are no more tokens but still no verdict of ours.
    waiting.stage = 'awaiting_token';
    await tick(250);
    assert.equal((waiting.tokens || []).length, 1, `${order}: no fifth token`);
    assert.deepEqual(seen.failed, [], `${order}: still pending until the capture program itself says final`);
    await d.shutdown();
  }

  // The same with B's tokens already spent when the call is first looked at: still pending, either order, and no token.
  for (const order of ['final first', 'waiting first']) {
    const kept = new Map([['live-cap-1-2', 4]]);
    const { d, seen } = setup({ kept });
    const client = new FakeCaptureClient({ sessionToken: 'st' });
    d.watch(client);
    const file = (recordingId, extra) => ({ recordingId, sessionId: 'cap-1', durationSeconds: 120, partial: false, partialReason: null, error: null, result: null, owner: client, ...extra });
    const finalFile = file('live-cap-1-1', { stage: 'failed', retryable: false, durationSeconds: 600, error: 'Server rejected media' });
    const spent = file('live-cap-1-2', { stage: 'awaiting_token' });
    FakeCaptureClient.files.push(...(order === 'final first' ? [finalFile, spent] : [spent, finalFile]));
    d.keep(client, 'cap-1', { several: true });
    await tick(300);
    assert.deepEqual(seen.failed, [], `${order} (spent): the call stays pending`);
    assert.equal((spent.tokens || []).length, 0, `${order} (spent): no token beyond the budget`);
    assert.ok(d.job('cap-1'));
    await d.shutdown();
  }
});

test('capture 0.3.10: a final answer for the selected file of several lets the next file go before the call is given up [FILE-06j]', async () => {
  const { d, seen } = setup();
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const a = addFile(client, 'live-cap-1-1', { durationSeconds: 600, stage: 'uploading' });
  const b = addFile(client, 'live-cap-1-2', { durationSeconds: 120 });
  d.keep(client, 'cap-1', { several: true });
  await until(() => d.job('cap-1')?.recordingId === 'live-cap-1-1', 1000, 'the longest is followed');
  Object.assign(a, { stage: 'failed', retryable: false });
  client.binaryManager.emit('recording-relay-failed', { recordingId: 'live-cap-1-1', sessionId: 'cap-1', retryable: false, retrying: false });
  await until(() => (b.tokens || []).length === 1, 1000, 'the sibling gets its token');
  assert.deepEqual(seen.failed, [], 'the call is not given up while a file can still go');
  // The sibling is final too: now it is.
  Object.assign(b, { stage: 'failed', retryable: false });
  client.binaryManager.emit('recording-relay-failed', { recordingId: 'live-cap-1-2', sessionId: 'cap-1', retryable: false, retrying: false });
  await until(() => seen.failed.length === 1, 1000, 'no file left');
  assert.deepEqual(seen.failed, [['cap-1', 'delivery_failed']]);
  await d.shutdown();
});

test('capture 0.3.10: a failed listing that may still go (retryable true) keeps being watched within the budget, and only a final answer fails it [FILE-06k]', async () => {
  const kept = new Map([['live-cap-1-1', 3]]);
  const { d, seen } = setup({ kept });
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const f = addFile(client, 'live-cap-1-1', { stage: 'failed', retryable: true, durationSeconds: 300 });
  d.keep(client, 'cap-1');
  await until(() => (f.tokens || []).length === 1, 1000, 'the last token of the budget');
  for (let i = 0; i < 4; i += 1) {
    Object.assign(f, { stage: 'failed', retryable: true }); // listed as failed again, still retryable
    await tick(70);
  }
  assert.equal((f.tokens || []).length, 1, 'no more tokens past the budget');
  assert.deepEqual(seen.failed, [], 'and the call is not failed by us');
  assert.ok(d.job('cap-1'));
  Object.assign(f, { stage: 'failed', retryable: false });
  await until(() => seen.failed.length === 1, 1000, 'its own final answer');
  assert.deepEqual(seen.failed, [['cap-1', 'delivery_failed']]);
  await d.shutdown();
});

test('capture 0.3.10: a file the capture program stopped sending for good (retryable false) is not handed another token after a restart [FILE-06c]', async () => {
  const { d, seen } = setup();
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  d.keep(client, 'cap-1');
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-9', sessionId: 'cap-1', stage: 'failed', durationSeconds: 300, partial: false, partialReason: null, error: 'Server rejected media', result: null, retryable: false, fileRetained: true, owner: client });
  await until(() => seen.failed.length === 1, 1000, 'the failure');
  assert.deepEqual(seen.failed, [['cap-1', 'delivery_failed']]);
  assert.deepEqual(relays(client), [], 'no further token');
  assert.equal(d.busy(), false);
  await d.shutdown();
});

test('a file that could not be closed is given up, and one VideoDB took without naming a video counts as not delivered [FILE-07]', async () => {
  const a = setup();
  const client = await recorded(a.d);
  a.d.keep(client, 'cap-1');
  client.fileFailed();
  assert.deepEqual(a.seen.failed, [['cap-1', 'file_failed']]);
  assert.equal(a.d.finishing(), false);
  await a.d.shutdown();

  const b = setup();
  const c2 = await recorded(b.d);
  b.d.keep(c2, 'cap-1');
  c2.fileReady();
  c2.binaryManager.emit('processing-complete', { recordingId: FakeCaptureClient.files[0].recordingId, sessionId: 'cap-1', result: {} });
  assert.deepEqual(b.seen.failed, [['cap-1', 'delivery_failed']]);
  assert.deepEqual(b.seen.ready, []);
  await b.d.shutdown();
});

test('events that were missed are caught by asking the capture process: a closed file gets its token, a delivered one is done [FILE-08]', async () => {
  const { d, seen } = setup();
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  // The file was closed, and nothing was heard about it.
  Object.assign(FakeCaptureClient.files[0], { stage: 'awaiting_token', durationSeconds: 480, partial: false });
  await until(() => relays(client).length === 1, 1000, 'the token after a look');
  assert.ok(lists(client) >= 1);
  assert.equal(d.job('cap-1').lengthSec, 480);
  // It was delivered, and nothing was heard about that either.
  Object.assign(FakeCaptureClient.files[0], { stage: 'complete', result: { videoId: 'm-quiet', playerUrl: null, streamUrl: 'https://stream.example/q.m3u8' } });
  await until(() => seen.ready.length === 1, 1000, 'the look that finds it done');
  assert.deepEqual(seen.ready[0], ['cap-1', { video_id: 'm-quiet', player_url: null, stream_url: 'https://stream.example/q.m3u8', length_sec: 480, partial: null, recording_id: FakeCaptureClient.files[0].recordingId }]);
  assert.equal(relays(client).length, 1, 'a file on its way is not handed a token on every look');
});

test('a capture program that never closes the file does not block the next recording for ever, and one that lists no file ends the wait [FILE-09]', async () => {
  const stuck = setup({ timing: { finishWaitMs: 60 } });
  const client = await recorded(stuck.d);
  stuck.d.keep(client, 'cap-1');
  assert.equal(stuck.d.finishing(), true);
  await until(() => !stuck.d.finishing(), 1000, 'the wait to run out');
  assert.equal(stuck.d.job('cap-1').state, 'waiting');
  assert.deepEqual(stuck.seen.failed, [], 'the file is not given up: the next capture process takes it up');
  await stuck.d.shutdown();

  const gone = setup({ timing: { finishWaitMs: 60 } });
  const c2 = await recorded(gone.d);
  gone.d.keep(c2, 'cap-1');
  FakeCaptureClient.files.length = 0; // the capture program knows no file for this meeting
  await until(() => gone.seen.failed.length === 1, 1000, 'the wait to end');
  assert.deepEqual(gone.seen.failed, [['cap-1', 'file_missing']]);
  await gone.d.shutdown();
});

test('another capture process is about to start: the kept one ends first, and the new one goes on sending when it asks [FILE-10]', async () => {
  const { d, seen } = setup({ ours: ['cap-1', 'cap-2'] });
  const first = await recorded(d);
  d.keep(first, 'cap-1');
  first.fileReady();
  await until(() => relays(first).length === 1);
  first.progress(20);

  await d.makeWay();
  assert.ok(first.calls.some((c) => c[0] === 'shutdown'), 'only one capture process may run');
  assert.equal(d.kept, null);
  assert.equal(d.job('cap-1').state, 'waiting');
  assert.equal(d.busy(), true, 'the file is still expected');

  // The next recording's process: it asks for a token for the file that waits, and sends it during the new call.
  const second = new FakeCaptureClient({ sessionToken: 'st' });
  d.recordingIn(second, 'cap-2');
  await second.ensureInitialized();
  // Two hand-overs can meet here, when it asks and when a look finds the file waiting: the second is then refused ("already
  // running"), and only one token is taken.
  await until(() => relays(second).length > 0, 500, 'a token from the new process');
  assert.equal(relays(second)[0].recordingId, FakeCaptureClient.files[0].recordingId);
  assert.notEqual(relays(second)[0].uploadToken, relays(first)[0].uploadToken, 'a fresh token each time');
  second.delivered({ sessionId: 'cap-1', videoId: 'm-1' });
  assert.equal(seen.ready.length, 1);
  assert.equal(FakeCaptureClient.files[0].tokens.length, 2, 'one token taken by each process');
  assert.ok(!second.calls.some((c) => c[0] === 'shutdown'), 'the process that records is never ended by the delivery');
  await d.shutdown();
});

test('after a launch: files that wait get a capture process of their own, which is ended when the last one is delivered [FILE-11]', async () => {
  const opened = [];
  const { d, seen } = setup({
    open: async () => {
      const client = new FakeCaptureClient({ sessionToken: 'st' });
      opened.push(client);
      d.watch(client);
      await client.ensureInitialized();
      return client;
    },
  });
  // What an earlier run left: a closed file that never got its token.
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-old', sessionId: 'cap-1', stage: 'awaiting_token', durationSeconds: 900, partial: false, partialReason: null, error: null, result: null });
  d.expect('cap-1');
  d.expect('cap-1'); // asked twice by two looks at the meeting: still one job
  await until(() => opened.length === 1 && relays(opened[0]).length === 1, 1000, 'the sender and its token');
  assert.equal(opened.length, 1);
  assert.equal(relays(opened[0]).length, 1, 'one token, though the capture program asked and the list showed it waiting');
  assert.equal(d.kept, opened[0]);
  opened[0].delivered({ sessionId: 'cap-1', videoId: 'm-late' });
  assert.equal(seen.ready[0][1].video_id, 'm-late');
  assert.equal(seen.ready[0][1].length_sec, 900);
  await until(() => opened[0].calls.some((c) => c[0] === 'shutdown'), 500, 'the sender to end');
  await tick(60);
  assert.equal(opened.length, 1, 'nothing waits, so no other process is started');
});

test('no capture process can be had now (a recording is starting, signed out): asked again later, without piling up processes [FILE-12]', async () => {
  let allow = false;
  const opened = [];
  const { d } = setup({
    open: async () => {
      if (!allow) return null;
      const client = new FakeCaptureClient({ sessionToken: 'st' });
      opened.push(client);
      d.watch(client);
      await client.ensureInitialized();
      return client;
    },
  });
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-old', sessionId: 'cap-1', stage: 'awaiting_token', durationSeconds: 60, partial: false, partialReason: null, error: null, result: null });
  d.expect('cap-1');
  await tick(80);
  assert.equal(opened.length, 0);
  allow = true;
  await until(() => opened.length === 1 && relays(opened[0]).length === 1, 1000, 'the sender, once it may start');
  await d.shutdown();
  assert.ok(opened[0].calls.some((c) => c[0] === 'shutdown'));
});

test('the kept process ended by itself: what waits is taken up again a few times, then left to the next recording or launch [FILE-13]', async () => {
  const opened = [];
  const { d, seen } = setup({
    open: async () => {
      const client = new FakeCaptureClient({ sessionToken: 'st' });
      opened.push(client);
      d.watch(client);
      await client.ensureInitialized();
      return client;
    },
  });
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  client.fileReady();
  await until(() => relays(client).length === 1);
  client.crash(1);
  assert.equal(d.kept, null);
  assert.equal(d.job('cap-1').state, 'waiting');
  await until(() => opened.length === 1, 1000, 'a new sender');
  // Each sender dies in turn, for as long as a new one is started.
  for (let i = 0; i < 10; i += 1) {
    await tick(80);
    const last = opened[opened.length - 1];
    if (d.kept !== last) break;
    last.crash(1);
  }
  assert.equal(opened.length, 3, 'three more tries, and no more');
  assert.ok(seen.logs.some((l) => /keeps ending/.test(l.msg)));
  assert.equal(d.busy(), true, 'the file is still expected, by the next capture process');
  await d.shutdown();

  // A process that ran a good while before it ended was not failing (the capture program ends itself after a long
  // quiet time): it is started again every time, for as long as a file waits.
  const steady = [];
  const b = setup({
    timing: { healthyMs: 30, restartMs: 5 },
    open: async () => {
      const c = new FakeCaptureClient({ sessionToken: 'st' });
      steady.push(c);
      b.d.watch(c);
      await c.ensureInitialized();
      return c;
    },
  });
  FakeCaptureClient.files.push({ recordingId: 'live-cap-1-old', sessionId: 'cap-1', stage: 'uploading', durationSeconds: 60, partial: false, partialReason: null, error: null, result: null });
  b.d.expect('cap-1');
  for (let i = 0; i < 6; i += 1) {
    await until(() => steady.length === i + 1 && b.d.kept === steady[i], 1000, `sender ${i + 1}`);
    await tick(50);
    steady[i].crash(0);
  }
  await until(() => steady.length === 7, 1000, 'a seventh sender');
  await b.d.shutdown();
});

test('quitting: a file that is being closed gets a moment, then the kept process ends; nothing is given up [FILE-14]', async () => {
  const { d, seen } = setup();
  const client = await recorded(d);
  d.keep(client, 'cap-1');
  setTimeout(() => client.fileReady(), 40);
  const began = Date.now();
  await d.shutdown({ waitMs: 2000 });
  assert.ok(Date.now() - began < 1000, 'it does not wait longer than the file needs');
  assert.ok(client.calls.some((c) => c[0] === 'shutdown'));
  assert.deepEqual([seen.ready, seen.failed], [[], []]);
  // Closed for good: later news changes nothing, and nothing is started.
  client.progress(50);
  d.keep(client, 'cap-1');
  d.expect('cap-9');
  assert.equal(d.kept, null);

  // A process that does not end by itself is killed, like any capture process.
  const hung = setup();
  const c2 = await recorded(hung.d);
  hung.d.keep(c2, 'cap-1');
  c2.fileReady();
  FakeCaptureClient.hang.add('shutdown');
  await hung.d.shutdown();
  assert.ok(c2.calls.some((c) => c[0] === 'kill'));
});

test('what the capture program says is read carefully: results, error codes and stages [FILE-15]', () => {
  assert.deepEqual(resultOf({ videoId: 'm-1', playerUrl: 'p', streamUrl: 's', indexStatus: 'x' }), { video_id: 'm-1', player_url: 'p', stream_url: 's' });
  assert.deepEqual(resultOf({ video_id: 'm-1' }), { video_id: 'm-1', player_url: null, stream_url: null });
  for (const bad of [null, undefined, 'm-1', {}, { videoId: '' }, { videoId: 7 }]) assert.equal(resultOf(bad), null);
  assert.equal(codeOf(binaryError('RELAY_REJECTED', 'Relay already running for this recording')), 'RELAY_REJECTED');
  assert.equal(codeOf(new Error("Unknown command 'relayRecording'")), 'UNKNOWN_COMMAND');
  assert.equal(codeOf(Object.assign(new Error('x timed out'), { code: 'timeout' })), 'timeout');
  assert.equal(codeOf(new Error('something else')), null);
  assert.deepEqual(STAGE_STATE, { recording: 'finishing', finalizing: 'finishing', awaiting_token: 'waiting', uploading: 'sending', uploaded: 'sending', processing: 'sending' });
});


test('a longer call gets longer to close its file before a new capture process may end it', () => {
  const d = new Delivery({ log: () => {}, token: async () => null, timing: { finishWaitMs: 1000, finishPerSecMs: 250, lookEveryMs: 60_000 } });
  const client = { binaryManager: { on() {} }, on() {} };
  d.keep(client, 'cap-short', {});
  d.keep(client, 'cap-hour', { lengthSec: 3600 });
  assert.equal(d.finishBudget(d.job('cap-short')), 1000);
  assert.equal(d.finishBudget(d.job('cap-hour')), 1000 + 900_000, 'a quarter of an hour on top of the short budget');
  d.closed = true;
  clearTimeout(d.timer);
});

test('the number beside Processing follows one rule from the recorder to every surface (lib/progress-display.js)', async () => {
  const { shownPercent, RUN } = require('../lib/progress-display');
  const { d, seen } = setup();
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.setJob('cap-1', { recordingId: 'r1', state: 'sending', percent: 70, endsAt: Date.now() + 60_000 });
  assert.deepEqual([d.summary().percent, Boolean(d.summary().endsAt)], [70, true], 'sending: the number and the time left');
  // 96 → 99.6 rounds to 100: the number goes, and that is told even within one 5% step.
  d.setJob('cap-1', { percent: 96 }, { quiet: true });
  const told = seen.states.length;
  d.onEvent(client, 'processing-progress', { sessionId: 'cap-1', recordingId: 'r1', percent: 99.6, etaSeconds: 3 });
  assert.equal(seen.states.length, told + 1, 'published when the number stops showing');
  assert.equal(d.summary().percent, null);
  assert.equal(d.summary().endsAt, undefined, 'no time left without a number');
  // Uploaded (VideoDB has the file): no number and no time left, including for later progress events.
  d.setJob('cap-1', { percent: 70, uploaded: true });
  assert.equal(d.summary().percent, null);
  d.onEvent(client, 'processing-progress', { sessionId: 'cap-1', recordingId: 'r1', percent: 92, etaSeconds: 30 });
  assert.deepEqual([d.summary().percent, d.summary().endsAt, d.summary().uploaded], [null, undefined, true]);
  // Saved progress counts only from this run: a quit at 42% shows nothing after a relaunch until a fresh update.
  assert.equal(shownPercent({ state: 'sending', percent: 42, run: RUN }, { saved: true }), 42);
  assert.equal(shownPercent({ state: 'sending', percent: 42, run: 'an-earlier-run' }, { saved: true }), null);
  assert.equal(shownPercent({ state: 'sending', percent: 42 }, { saved: true }), null, 'saved before runs were recorded');
  assert.equal(shownPercent({ state: 'sending', percent: 42, run: RUN, uploaded: true }, { saved: true }), null);
  for (const p of [0, 100, 99.6, -3, null, '42']) assert.equal(shownPercent({ state: 'sending', percent: p }), null, String(p));
  for (const state of ['finishing', 'waiting', 'retrying']) assert.equal(shownPercent({ state, percent: 42 }), null, state);
  d.close?.();
});

test('switching to another file after a failure clears the old percent and time left and publishes the reset', async () => {
  const { d, seen } = setup({ ours: ['cap-1', 'cap-2'] });
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  const a = addFile(client, 'live-cap-1-a', { durationSeconds: 600, stage: 'uploading' });
  const b = addFile(client, 'live-cap-1-b', { durationSeconds: 120, stage: 'awaiting_token' });
  d.keep(client, 'cap-1', { several: true });
  await until(() => d.job('cap-1')?.recordingId === 'live-cap-1-a', 1000, 'file A selected');
  client.binaryManager.emit('processing-progress', { sessionId: 'cap-1', recordingId: 'live-cap-1-a', percent: 92, etaSeconds: 20 });
  assert.equal(d.summary().percent, 92);
  assert.ok(Number.isFinite(d.summary().endsAt));

  const statesBeforeFail = seen.states.length;
  Object.assign(a, { stage: 'failed', retryable: false });
  client.binaryManager.emit('recording-relay-failed', { recordingId: 'live-cap-1-a', sessionId: 'cap-1', retryable: false, retrying: false });
  await until(() => (b.tokens || []).length === 1 && d.job('cap-1')?.recordingId === 'live-cap-1-b' && d.job('cap-1')?.state === 'sending', 1000, 'file B takes its first token');
  const jobB = d.job('cap-1');
  assert.deepEqual([jobB.recordingId, jobB.state, jobB.percent, jobB.endsAt], ['live-cap-1-b', 'sending', null, null]);
  assert.deepEqual(d.summary(), { state: 'sending', percent: null, count: 1 }, 'no stale 92% or time left before file B reports progress');
  assert.ok(seen.states.slice(statesBeforeFail).some((s) => s[0] === 'cap-1' && s[2] === null), 'reset published to listeners');

  // Direct runLook switch from a failed file A at 92% to an uploading file B also clears and publishes.
  const c2 = new FakeCaptureClient({ sessionToken: 'st' });
  const f1 = addFile(c2, 'live-cap-2-a', { sessionId: 'cap-2', durationSeconds: 600, stage: 'failed', retryable: false });
  addFile(c2, 'live-cap-2-b', { sessionId: 'cap-2', durationSeconds: 120, stage: 'uploading' });
  d.setJob('cap-2', { several: true, recordingId: f1.recordingId, state: 'sending', percent: 92, endsAt: Date.now() + 10_000 }, { quiet: true });
  const statesBeforeLook = seen.states.length;
  await d.runLook(c2);
  const job2 = d.job('cap-2');
  assert.deepEqual([job2.recordingId, job2.percent, job2.endsAt], ['live-cap-2-b', null, null]);
  assert.ok(seen.states.slice(statesBeforeLook).some((s) => s[0] === 'cap-2' && s[2] === null), 'direct runLook switch publishes reset');
  await d.shutdown();
});

// ------------------------------------------------------------------ a call with several files (capture started again during it)

/** Two files of one call, both still being closed by the kept process. */
function twoFiles(options) {
  const ctx = setup(options);
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  const open = { stage: 'finalizing', durationSeconds: null };
  const files = [addFile(client, 'live-cap-1-a', open), addFile(client, 'live-cap-1-b', open)];
  ctx.d.keep(client, 'cap-1', { several: true });
  return { ...ctx, client, files };
}
const said = (client, name, f, change = {}) => {
  const { result, ...rest } = change;
  Object.assign(f, change);
  client.binaryManager.emit(name, { recordingId: f.recordingId, sessionId: f.sessionId, ...rest, ...(result ? { result } : {}) });
};
const closes = (client, f, durationSeconds = 300) => said(client, 'local-recording-ready', f, { stage: 'awaiting_token', durationSeconds });
const ended = (client) => client.calls.some((c) => c[0] === 'shutdown');
const RESULT = { videoId: 'm-1', playerUrl: null, streamUrl: 'https://stream.example/1.m3u8' };

for (const [order, first] of [['the first', 0], ['the second', 1]]) {
  for (const [what, tell] of [
    ['is ready', (client, f) => closes(client, f)],
    ['fails to close', (client, f) => said(client, 'local-recording-failed', f, { stage: 'failed', durationSeconds: null })],
  ]) {
    test(`several files: ${order} ${what} while the other is still open: not closed until the list shows none open`, async () => {
      const { d, seen, client, files } = twoFiles({ timing: { finishWaitMs: 5000 } });
      assert.equal(d.finishing(), true);
      tell(client, files[first]);
      assert.equal(d.finishing(), true, 'one file says nothing about the other');
      await tick(80);
      assert.equal(d.finishing(), true, 'nor once the list was read');
      assert.equal(d.job('cap-1').state, 'finishing');
      assert.deepEqual([relays(client), ended(client), seen.failed], [[], false, []]);
      closes(client, files[1 - first], 120);
      await until(() => !d.finishing(), 1000, 'both files to be closed');
      await until(() => relays(client).length === 1, 1000, 'the token');
      const sent = what === 'is ready' ? files[first] : files[1 - first];
      assert.equal(relays(client)[0].recordingId, sent.recordingId, 'the longest is sent, as before');
      await d.shutdown();
    });
  }
}

// The first file is the shorter one; true: it has sound, false: nothing was recorded in it, undefined: not known.
for (const [what, sound, expected] of [
  ['the longest was muted or paused throughout, the shorter has sound', [true, false], 0],
  ['both have sound', [true, true], 1],
  ['neither has sound', [false, false], 1],
  ['nothing is known of the longest', [true, undefined], 1],
  ['nothing is known of the shorter one', [undefined, false], 1],
  ['the call says nothing about its files', null, 1],
]) {
  test(`several files, ${what}: ${expected ? 'the longest' : 'the shorter'} is sent, and never both`, async (t) => {
    let files;
    const ctx = twoFiles({ sound: () => sound && new Map(files.map((f, i) => [f.recordingId, sound[i]]).filter(([, has]) => has !== undefined)) });
    t.after(() => ctx.d.shutdown());
    files = ctx.files;
    closes(ctx.client, files[0], 3);
    closes(ctx.client, files[1], 22);
    await until(() => relays(ctx.client).length > 0, 1000, 'the token');
    await tick(100);
    assert.deepEqual([...new Set(relays(ctx.client).map((r) => r.recordingId))], [files[expected].recordingId]);
    said(ctx.client, 'processing-complete', files[expected], { stage: 'complete', result: RESULT });
    await until(() => ctx.seen.ready.length === 1);
    assert.equal(ctx.seen.ready[0][1].recording_id, files[expected].recordingId, 'the call remembers which one it was');
  });
}

test('several files: the longest is on its way before the call can say that nothing was recorded in it: it stays the one', async (t) => {
  let known = null;
  const ctx = twoFiles({ sound: () => known });
  t.after(() => ctx.d.shutdown());
  closes(ctx.client, ctx.files[0], 3);
  closes(ctx.client, ctx.files[1], 22);
  await until(() => relays(ctx.client).length > 0, 1000, 'the token');
  known = new Map([[ctx.files[0].recordingId, true], [ctx.files[1].recordingId, false]]);
  await tick(120);
  assert.deepEqual([...new Set(relays(ctx.client).map((r) => r.recordingId))], [ctx.files[1].recordingId]);
});

for (const [what, count, expected] of [['got a token', 1, 1], ['has a damaged count', 'x', 1], ['never got one', 0, 0]]) {
  test(`several files, after a relaunch: the longest, without sound, ${what}: ${expected ? 'it stays the one' : 'the shorter is sent'}`, async (t) => {
    let files;
    const kept = new Map();
    const ctx = twoFiles({ kept, sound: () => new Map([[files[0].recordingId, true], [files[1].recordingId, false]]) });
    t.after(() => ctx.d.shutdown());
    files = ctx.files;
    if (count) kept.set(files[1].recordingId, count);
    closes(ctx.client, files[0], 3);
    closes(ctx.client, files[1], 22);
    await until(() => ctx.d.job('cap-1')?.recordingId, 1000, 'the choice');
    await tick(100);
    assert.equal(ctx.d.job('cap-1').recordingId, files[expected].recordingId);
    assert.ok(relays(ctx.client).every((r) => r.recordingId === files[expected].recordingId));
  });
}

test('several files: the one that got a token fails for good: the other one goes', async (t) => {
  let files;
  const kept = new Map();
  const ctx = twoFiles({ kept, sound: () => new Map([[files[0].recordingId, true], [files[1].recordingId, false]]) });
  t.after(() => ctx.d.shutdown());
  files = ctx.files;
  kept.set(files[1].recordingId, 1);
  closes(ctx.client, files[0], 3);
  said(ctx.client, 'local-recording-failed', files[1], { stage: 'failed', durationSeconds: 22, retryable: false });
  await until(() => relays(ctx.client).length > 0, 1000, 'the token');
  assert.equal(relays(ctx.client)[0].recordingId, files[0].recordingId);
});

test('several files: the one with sound can not be sent any more: the other one goes', async (t) => {
  let files;
  const ctx = twoFiles({ sound: () => new Map([[files[0].recordingId, true], [files[1].recordingId, false]]) });
  t.after(() => ctx.d.shutdown());
  files = ctx.files;
  said(ctx.client, 'local-recording-failed', files[0], { stage: 'failed', durationSeconds: 3, retryable: false });
  closes(ctx.client, files[1], 22);
  await until(() => relays(ctx.client).length > 0, 1000, 'the token');
  assert.equal(relays(ctx.client)[0].recordingId, files[1].recordingId);
});

test('several files: VideoDB already has the one without sound: it is the recording', async (t) => {
  let files;
  const ctx = twoFiles({ sound: () => new Map([[files[0].recordingId, true], [files[1].recordingId, false]]) });
  t.after(() => ctx.d.shutdown());
  files = ctx.files;
  said(ctx.client, 'processing-complete', files[1], { stage: 'complete', durationSeconds: 22, result: RESULT });
  await until(() => ctx.seen.ready.length === 1);
  assert.equal(ctx.seen.ready[0][1].recording_id, files[1].recordingId);
  assert.deepEqual(relays(ctx.client), []);
});

test('several files: one is ready before the list could be read: the time limit still ends the wait', async () => {
  const { d, client, files } = twoFiles({ timing: { finishWaitMs: 250 } });
  client.listFiles = () => { throw new Error('busy'); };
  closes(client, files[0]);
  await tick(80);
  assert.equal(d.finishing(), true);
  await until(() => !d.finishing(), 1000, 'the time to be up');
  assert.equal(d.job('cap-1').state, 'waiting');
  await d.shutdown();
});

// Which file is sent once the time is up is as in 2.2.0: these pass on its sources too.
for (const [what, longCloses] of [['the long file closes just after: it is sent', true], ['the long file stays open: the longest closed one is sent at a later look', false]]) {
  test(`several files, a short one closed when the time is up: ${what}`, async () => {
    const { d, seen, client, files: [short, long] } = twoFiles({ timing: { finishWaitMs: 200, lookEveryMs: 150 } });
    Object.assign(short, { stage: 'awaiting_token', durationSeconds: 300 });
    await until(() => d.job('cap-1').state === 'finishing', 1000, 'the long file to be seen open');
    await until(() => d.job('cap-1').state === 'waiting', 1000, 'the time to be up');
    await tick(20);
    assert.deepEqual(relays(client), [], 'the look that finds the time up sends nothing');
    if (longCloses) closes(client, long, 3600);
    await until(() => relays(client).length === 1, 1000, 'the token');
    assert.equal(relays(client)[0].recordingId, (longCloses ? long : short).recordingId);
    assert.deepEqual(seen.failed, []);
    await d.shutdown();
  });
}

test('several files, and the list can only be read once the time is up: that first list sends nothing, and the long file that closes after it is sent', async () => {
  const { d, client, files: [short, long] } = twoFiles({ timing: { finishWaitMs: 150, lookEveryMs: 100 } });
  Object.assign(short, { stage: 'awaiting_token', durationSeconds: 300 });
  const list = client.listFiles.bind(client);
  let read = 0;
  const since = Date.now();
  client.listFiles = () => {
    if (Date.now() - since < 280) throw new Error('busy');
    read += 1;
    return list();
  };
  await until(() => read === 1, 2000, 'the first list');
  await tick(20);
  assert.deepEqual(relays(client), []);
  closes(client, long, 3600);
  await until(() => relays(client).length === 1, 1000, 'the token');
  assert.equal(relays(client)[0].recordingId, long.recordingId);
  await d.shutdown();
});

for (const [route, complete] of [
  ['the event', (client, f) => said(client, 'processing-complete', f, { stage: 'complete', durationSeconds: 300, result: RESULT })],
  ['the list', (client, f) => Object.assign(f, { stage: 'complete', durationSeconds: 300, result: RESULT })],
]) {
  test(`several files: VideoDB has one (${route} says so) while the other is still open: ready at once, and the process is kept until that one is closed`, async () => {
    const { d, seen, client, files } = twoFiles({ timing: { finishWaitMs: 5000 } });
    await tick(20);
    complete(client, files[0]);
    await until(() => seen.ready.length === 1, 1000, 'the recording');
    assert.equal(seen.ready[0][1].video_id, 'm-1');
    assert.equal(d.job('cap-1'), null, 'the call has its recording');
    await tick(80);
    assert.equal(d.finishing(), true, 'the other file is still open');
    assert.deepEqual([d.kept === client, ended(client)], [true, false], 'its process is not ended');
    closes(client, files[1]);
    await until(() => !d.finishing(), 1000, 'the other file to be closed');
    await until(() => ended(client), 1000, 'the process to end');
    assert.deepEqual([seen.ready.length, relays(client).length, d.busy()], [1, 0, false], 'nothing more is sent for this call');
    await d.shutdown();
  });

  test(`several files: VideoDB has one (${route}) and the other never closes: the time limit ends the wait and the process`, async () => {
    const { d, seen, client, files } = twoFiles({ timing: { finishWaitMs: 200 } });
    complete(client, files[0]);
    await until(() => seen.ready.length === 1, 1000, 'the recording');
    assert.equal(d.finishing(), true);
    await until(() => !d.finishing(), 1000, 'the time to be up');
    await until(() => ended(client), 1000, 'the process to end');
    assert.equal(seen.logs.filter((l) => /still not closed/.test(l.msg)).length, 1);
    await d.shutdown();
  });
}

test('the time a call\'s files may take to close counts once: a second file, a new list or a new capture process does not start it again', async () => {
  const opened = [];
  const { d, seen, client, files } = twoFiles({
    timing: { finishWaitMs: 400 },
    open: async () => {
      const next = new FakeCaptureClient({ sessionToken: 'st' });
      for (const f of FakeCaptureClient.files) f.owner = next; // still closing it, as far as this one says
      opened.push(next);
      return next;
    },
  });
  const { since } = d.closing.get('cap-1');
  closes(client, files[0]);
  await tick(80);
  assert.equal(d.closing.get('cap-1').since, since, 'not by the second file or the list');
  client.crash();
  assert.equal(d.finishing(), false, 'no process closes anything now');
  await until(() => opened.length === 1 && d.finishing(), 1000, 'the next process to say it is open');
  assert.equal(d.closing.get('cap-1').since, since, 'nor by the next process');
  await until(() => !d.finishing(), 1000, 'the time to be up');
  assert.ok(Date.now() - since >= 400);
  await tick(80);
  assert.equal(d.finishing(), false, 'and a list that still shows it open does not start it again');
  assert.deepEqual(seen.failed, []);
  await d.shutdown();
});

test('a list that was on its way when the file closed does not hold up the next recording until the next look', async () => {
  for (const several of [false, true]) {
    const { d } = setup({ timing: { finishWaitMs: 60_000, commandMs: 1000, lookEveryMs: 60_000 } });
    const client = await recorded(d);
    const list = client.listFiles.bind(client);
    client.listFiles = async () => {
      const old = list();
      await tick(30);
      return old;
    };
    d.keep(client, 'cap-1', { several });
    d.look(client).catch(() => {});
    await tick(10);
    client.fileReady();
    await tick(200);
    assert.equal(d.finishing(), false);
    assert.notEqual(d.job('cap-1').state, 'finishing');
    await d.shutdown();
  }
});

test('how many files of a call VideoDB didn\'t get: asked of the process at hand or of one started for it, and "can\'t say" is never none', async () => {
  const senders = [], asked = [];
  const { d, seen } = setup({ open: async options => {
    asked.push(options);
    const client = new FakeCaptureClient({ sessionToken: 'st' });
    await client.ensureInitialized();
    senders.push(client);
    return client;
  } });
  assert.equal(await d.undelivered('cap-1'), 0);
  await until(() => senders[0].calls.some(([what]) => what === 'shutdown'), 1000, 'the process started for it to end');
  assert.deepEqual(asked, [{ ask: true }]);
  const file = (stage, more) => ({ recordingId: `rec-${stage}`, sessionId: 'cap-1', stage, durationSeconds: 60, ...more });
  FakeCaptureClient.files = [file('complete'), file('failed', { durationSeconds: null }), file('awaiting_token', { sessionId: 'cap-2' })];
  assert.equal(await d.undelivered('cap-1'), 0, 'delivered, never a file, and of another call');
  FakeCaptureClient.files.push(file('failed'), file('uploading'));
  assert.equal(await d.undelivered('cap-1'), 2);
  for (const fails of ['empty', true]) {
    FakeCaptureClient.listFails = fails;
    assert.equal(await d.undelivered('cap-1'), null);
  }
  FakeCaptureClient.listFails = false;
  FakeCaptureClient.local = false;
  assert.equal(await d.undelivered('cap-1'), 0, 'a capture program that writes no files');
  assert.deepEqual([seen.failed, seen.ready], [[], []], 'nobody hears of it');
  await d.shutdown();
  assert.equal(await d.undelivered('cap-1'), null);
  const none = setup({ open: async () => null });
  assert.equal(await none.d.undelivered('cap-1'), null, 'a recording has the capture program, or nobody is signed in');
  await none.d.shutdown();
});
