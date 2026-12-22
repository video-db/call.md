'use strict';

/**
 * Capture 0.3.9 (the current pin) must behave exactly as before the 0.3.10 work in lib/delivery.js: the same events and
 * listings give the same tokens and the same endings. Each sequence below was run once against the delivery.js that
 * existed before that work (release/2.2.0 at c4f0279) and its observable result is written down as GOLDEN; with the gate
 * off (cap: false) the current code must give the same.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { Delivery } = require('../lib/delivery');
const { FakeCaptureClient, tick } = require('./helpers');

const FAST = { commandMs: 100, finishWaitMs: 200, lookEveryMs: 20, tokenEveryMs: 40, shutdownMs: 50, resumeMs: 5, restartMs: 20 };

function build({ onRelease = null } = {}) {
  FakeCaptureClient.reset();
  FakeCaptureClient.local = true;
  const seen = { ready: [], failed: [], tokens: 0 };
  const d = new Delivery({
    log: () => {},
    canSend: () => true,
    token: async () => {
      seen.tokens += 1;
      const value = `tok-${seen.tokens}`;
      return () => {
        if (onRelease) onRelease();
        return value;
      };
    },
    knows: (id) => id === 'cap-1',
    onState: () => {},
    onReady: (id, record) => seen.ready.push([id, record.video_id]),
    onFailed: (id, reason) => seen.failed.push([id, reason]),
    cap: false,
    timing: FAST,
  });
  const client = new FakeCaptureClient({ sessionToken: 'st' });
  d.watch(client);
  return { d, seen, client };
}

const file = (client, recordingId, extra = {}) => {
  FakeCaptureClient.files.push({ recordingId, sessionId: 'cap-1', stage: 'awaiting_token', durationSeconds: 300, partial: false, partialReason: null, error: null, result: null, owner: client, ...extra });
  return FakeCaptureClient.files[FakeCaptureClient.files.length - 1];
};

/** What can be seen from outside: the tokens each file took, how the call ended, and whether the job is still followed. */
const outcome = async (d, seen, files) => {
  await tick(350);
  const result = { tokens: files.map((f) => (f.tokens || []).length), failed: seen.failed, ready: seen.ready, followed: Boolean(d.job('cap-1')) };
  await d.shutdown();
  return result;
};

const SEQUENCES = {
  // A token-error event is not something the 0.3.9 program says, and is not acted on.
  tokenError: async () => {
    const { d, seen, client } = build();
    const f = file(client, 'r1', { stage: 'uploading', durationSeconds: 600 });
    f.sender = client;
    d.keep(client, 'cap-1');
    client.binaryManager.emit('recording-token-error', { recordingId: 'r1', sessionId: 'cap-1', error: 'x', fileRetained: true });
    return outcome(d, seen, [f]);
  },
  tokenErrorSeveral: async () => {
    const { d, seen, client } = build();
    const f = file(client, 'r1', { stage: 'uploading', durationSeconds: 600 });
    f.sender = client;
    d.keep(client, 'cap-1', { several: true });
    await tick(60);
    client.binaryManager.emit('recording-token-error', { recordingId: 'r1', sessionId: 'cap-1', error: 'x', fileRetained: true });
    return outcome(d, seen, [f]);
  },
  // A failed listing that says retryable false: 0.3.9 does not know the word.
  failedFinalListing: async () => {
    const { d, seen, client } = build();
    const f = file(client, 'r1', { stage: 'failed', retryable: false, durationSeconds: 300 });
    d.keep(client, 'cap-1');
    await tick(120);
    f.stage = 'failed';
    return outcome(d, seen, [f]);
  },
  failedFinalNextToUsable: async () => {
    const { d, seen, client } = build();
    const a = file(client, 'r1', { stage: 'failed', retryable: false, durationSeconds: 600 });
    const b = file(client, 'r2', { durationSeconds: 120 });
    d.keep(client, 'cap-1', { several: true });
    await tick(120);
    a.stage = 'failed';
    return outcome(d, seen, [a, b]);
  },
  failedMayGo: async () => {
    const { d, seen, client } = build();
    const f = file(client, 'r1', { stage: 'failed', retryable: true, durationSeconds: 300 });
    d.keep(client, 'cap-1');
    await tick(100);
    f.stage = 'failed';
    await tick(100);
    f.stage = 'failed';
    return outcome(d, seen, [f]);
  },
  failedNoWord: async () => {
    const { d, seen, client } = build();
    const f = file(client, 'r1', { stage: 'failed', durationSeconds: 300 });
    d.keep(client, 'cap-1');
    await tick(100);
    f.stage = 'failed';
    return outcome(d, seen, [f]);
  },
  relayFinalSeveral: async () => {
    const { d, seen, client } = build();
    const a = file(client, 'r1', { durationSeconds: 600 });
    const b = file(client, 'r2', { durationSeconds: 120 });
    d.keep(client, 'cap-1', { several: true });
    await tick(100);
    client.binaryManager.emit('recording-relay-failed', { recordingId: 'r1', sessionId: 'cap-1', retryable: false, retrying: false });
    return outcome(d, seen, [a, b]);
  },
  // Something queued at the moment the token is validated (a shutdown, say) still comes after the command went: the command
  // is sent in the same turn as the checks, not a turn later.
  orderAtValidation: async () => {
    const order = [];
    const { d, seen, client } = build({ onRelease: () => queueMicrotask(() => order.push('queued-at-validation')) });
    const orig = client.binaryManager.sendCommand.bind(client.binaryManager);
    client.binaryManager.sendCommand = (command, params) => {
      if (command === 'relayRecording') order.push('relay-sent');
      return orig(command, params);
    };
    const f = file(client, 'r1', { durationSeconds: 300 });
    d.keep(client, 'cap-1');
    await tick(200);
    const first = order.slice(0, 2);
    const result = await outcome(d, seen, [f]);
    return { ...result, first };
  },
  manyAsks: async () => {
    const { d, seen, client } = build();
    const f = file(client, 'r1', { durationSeconds: 300 });
    d.keep(client, 'cap-1');
    for (let i = 0; i < 6; i += 1) {
      await tick(60);
      f.wantsToken = true;
      f.stage = 'awaiting_token';
      client.binaryManager.emit('recording-token-needed', { recordingId: 'r1', sessionId: 'cap-1', stage: 'awaiting_token' });
    }
    return outcome(d, seen, [f]);
  },
};

const GOLDEN = {
  tokenError: { tokens: [0], failed: [], ready: [], followed: true },
  tokenErrorSeveral: { tokens: [0], failed: [], ready: [], followed: true },
  failedFinalListing: { tokens: [1], failed: [['cap-1', 'delivery_failed']], ready: [], followed: false },
  failedFinalNextToUsable: { tokens: [1, 1], failed: [], ready: [], followed: true },
  failedMayGo: { tokens: [1], failed: [['cap-1', 'delivery_failed']], ready: [], followed: false },
  failedNoWord: { tokens: [1], failed: [['cap-1', 'delivery_failed']], ready: [], followed: false },
  relayFinalSeveral: { tokens: [1, 0], failed: [['cap-1', 'delivery_failed']], ready: [], followed: false },
  orderAtValidation: { tokens: [1], failed: [], ready: [], followed: true, first: ['relay-sent', 'queued-at-validation'] },
  manyAsks: { tokens: [7], failed: [], ready: [], followed: true },
};

test('capture 0.3.9: with the gate off the delivery behaves as it did before the 0.3.10 work, sequence for sequence (the order of what happens included)', async () => {
  const got = {};
  for (const [name, run] of Object.entries(SEQUENCES)) got[name] = await run();
  assert.deepEqual(got, GOLDEN);
});
