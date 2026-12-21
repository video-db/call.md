'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AudioCapture, friendlyStartError, isInterrupted, atLeast } = require('../lib/capture');
const { FakeCaptureClient, tick, until } = require('./helpers');

const keepAlive = () => setInterval(() => {}, 20);

function capture(extra = {}) {
  FakeCaptureClient.reset();
  const exits = [];
  const cap = new AudioCapture({ CaptureClient: FakeCaptureClient, apiUrl: 'https://api.videodb.io', platform: 'darwin', onExit: (info) => exits.push(info), commandTimeoutMs: 50, ...extra });
  return { cap, exits };
}

test("the capture runs without the SDK's own restart, which would bring the process back without the recording (REC-73)", async () => {
  const { cap } = capture();
  await cap.start('st', 'cap-1');
  assert.equal(FakeCaptureClient.instances[0].options.restartOnError, false);
  await cap.stop();
});

test('a capture command that gets no answer times out, so pause and mute cannot hang (REC-74)', async () => {
  const keep = keepAlive();
  try {
    const { cap } = capture();
    await cap.start('st', 'cap-1');
    FakeCaptureClient.hang.add('pause');
    const began = Date.now();
    await assert.rejects(cap.pauseSides(['me']), /did not answer/);
    assert.ok(Date.now() - began < 400);
    await cap.resumeSides(['me', 'them']);
    assert.deepEqual(FakeCaptureClient.instances[0].calls.slice(-1)[0], ['resume', ['mic', 'system_audio']]);
    await cap.stop();
  } finally {
    clearInterval(keep);
  }
});

test('stopping a hung capture gives up, and a capture that will not shut down is killed', async () => {
  const keep = keepAlive();
  try {
    const { cap } = capture();
    await cap.start('st', 'cap-1');
    FakeCaptureClient.hang.add('stop');
    FakeCaptureClient.hang.add('shutdown');
    const began = Date.now();
    await cap.stop();
    assert.ok(Date.now() - began < 4000);
    assert.deepEqual(FakeCaptureClient.instances[0].calls.slice(-3).map((c) => c[0]), ['stop', 'shutdown', 'kill']);
  } finally {
    clearInterval(keep);
  }
});

test('a capture start that never answers is given up after its deadline, and its process is ended at once', async () => {
  const keep = keepAlive();
  try {
    const { cap, exits } = capture({ startTimeoutMs: 120 });
    FakeCaptureClient.startHangs = 1;
    const began = Date.now();
    await assert.rejects(cap.start('st', 'cap-1'), (error) => error.code === 'timeout' && /did not start the recording in time/.test(error.message));
    assert.ok(Date.now() - began < 1000, 'given up after the deadline, not after the minute the capture program waits');
    const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
    assert.ok(calls.includes('start-hang') && calls.includes('kill'), 'the hung process is killed, without waiting for a polite shutdown');
    assert.ok(!calls.includes('start'), 'nothing recorded');
    assert.equal(cap.client, null);
    assert.equal(exits.length, 0, 'ending it is not reported as a crash');
  } finally {
    clearInterval(keep);
  }
});

test('the capture process ending is reported only when nobody asked it to stop', async () => {
  const { cap, exits } = capture();
  await cap.start('st', 'cap-1');
  FakeCaptureClient.instances[0].crash(3);
  assert.deepEqual(exits, [{ code: 3, signal: '' }]);
  const client = FakeCaptureClient.instances[0];
  await cap.stop();
  client.crash(0);
  assert.equal(exits.length, 1, 'a stop we asked for is not a crash');
});

test('restart starts a new capture process in the same session', async () => {
  const { cap, exits } = capture();
  await cap.start('st', 'cap-1');
  const first = FakeCaptureClient.instances[0];
  first.crash();
  await cap.restart();
  assert.equal(FakeCaptureClient.instances.length, 2);
  const second = FakeCaptureClient.instances[1];
  assert.equal(second.calls.find((c) => c[0] === 'start')[1].sessionId, 'cap-1');
  assert.ok(first.calls.some((c) => c[0] === 'shutdown'), 'the old process is shut down');
  first.crash();
  assert.equal(exits.length, 1, 'the old process no longer counts');
  await cap.stop();
  await assert.rejects(cap.restart(), /cancelled/);
});

test('a start called off during the permission prompt never starts recording (REC-22)', async () => {
  const keep = keepAlive();
  try {
    const { cap } = capture();
    let release;
    FakeCaptureClient.permissionGate = new Promise((r) => (release = r));
    let cancelled = false;
    const starting = cap.start('st', 'cap-1', { isCancelled: () => cancelled });
    await until(() => FakeCaptureClient.instances.length === 1, 500, 'the client');
    cancelled = true;
    release();
    await assert.rejects(starting, /cancelled/);
    const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
    assert.ok(!calls.includes('start'));
    assert.ok(calls.includes('shutdown'));
    await tick(10);
  } finally {
    clearInterval(keep);
  }
});

test('0.3.10: a Stop while the start waits reaches the capture program once, and the start ends as cancelled', async () => {
  const keep = keepAlive();
  try {
    const { cap } = capture({ orderedStop: true });
    FakeCaptureClient.startUntilStop = true;
    let cancel = () => {};
    let cancelled = false;
    const starting = cap.start('st', 'cap-1', {
      isCancelled: () => cancelled,
      onCancel: (f) => {
        cancel = () => { cancelled = true; f(); f(); }; // a second call must not send a second stop
        return () => {};
      },
    });
    await until(() => FakeCaptureClient.instances.length === 1 && FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'start-wait'), 500, 'the start waits');
    cancel();
    await assert.rejects(starting, /cancelled/);
    const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
    assert.equal(calls.filter((c) => c === 'stop').length, 1, 'one stop');
    assert.ok(calls.indexOf('start-wait') < calls.indexOf('stop'), 'after the start, in input order');
    assert.ok(calls.includes('shutdown'));
    await tick(10);
  } finally {
    clearInterval(keep);
  }
});

test('before 0.3.10 a Stop while the start waits sends nothing; the start is ended after it answers', async () => {
  const keep = keepAlive();
  try {
    const { cap } = capture({ orderedStop: false });
    let cancelled = false;
    let heard = 0;
    FakeCaptureClient.startDelayMs = 300;
    const starting = cap.start('st', 'cap-1', { isCancelled: () => cancelled, onCancel: () => { heard += 1; return () => {}; } });
    await until(() => FakeCaptureClient.instances.length === 1 && FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'start'), 500, 'the start');
    cancelled = true;
    await assert.rejects(starting, /cancelled/);
    const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
    assert.equal(heard, 0, 'no stop is wired');
    assert.equal(calls.filter((c) => c === 'stop').length, 1, 'the one stop after the start');
    await tick(10);
  } finally {
    clearInterval(keep);
  }
});

test('capture 0.3.10: every path shares one stop and one shutdown; before it, each call is sent as before', async () => {
  const keep = keepAlive();
  try {
    for (const [orderedStop, stops, shutdowns] of [[true, 1, 1], [false, 2, 2]]) {
      const { cap } = capture({ orderedStop });
      await cap.start('st', 'cap-1');
      const client = cap.client;
      await Promise.all([cap.stopClient(client), cap.stopClient(client)]);
      await Promise.all([cap.quietShutdown(client), cap.quietShutdown(client)]);
      const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
      assert.equal(calls.filter((c) => c === 'stop').length, stops, `stops with orderedStop ${orderedStop}`);
      assert.equal(calls.filter((c) => c === 'shutdown').length, shutdowns, `shutdowns with orderedStop ${orderedStop}`);
    }
  } finally {
    clearInterval(keep);
  }
});

test('CAPTURE_INTERRUPTED without a Stop of ours still ends as a cancelled start, not a failed one', async () => {
  const keep = keepAlive();
  try {
    const { cap } = capture({ orderedStop: true });
    FakeCaptureClient.failWith = new Error(JSON.stringify({ code: 'CAPTURE_INTERRUPTED', message: 'stopped while starting' }));
    await assert.rejects(cap.start('st', 'cap-1'), (e) => e.code === 'cancelled');
    assert.ok(isInterrupted(FakeCaptureClient.failWith));
    assert.equal(isInterrupted(new Error('Request timeout')), false);
    assert.equal(atLeast('0.3.10', '0.3.10'), true);
    assert.equal(atLeast('0.3.9', '0.3.10'), false);
    await tick(10);
  } finally {
    clearInterval(keep);
  }
});

test('capture 0.3.10: a start refused for the battery reads plainly', () => {
  assert.equal(friendlyStartError(new Error('{"code":"INSUFFICIENT_BATTERY","message":"Battery too low to start"}')), 'The battery is too low. Plug in, then try again.');
});

test('capture 0.3.10: a window recording that wrote no frame, and the storage-full wording, read in Call.md\'s own words', () => {
  assert.equal(friendlyStartError(new Error('{"code":"NATIVE_START_FAILED","message":"No frame within 3 seconds"}')), "Call.md can't see that window. Wake the display or choose another window.");
  assert.equal(friendlyStartError(new Error('{"code":"INSUFFICIENT_STORAGE","message":"Storage is full. Free up space to start recording."}')), 'Not enough disk space to record. Free some space, then try again.');
  assert.equal(friendlyStartError(new Error('Storage is full. Free up space to start recording.')), 'Not enough disk space to record. Free some space, then try again.');
});


test("capture 0.3.10: storage the capture program cannot use at startup reads in Call.md's own words, whether it says so in the answer or in an event before it ends", async () => {
  const keep = keepAlive();
  try {
    assert.equal(friendlyStartError(new Error('{"code":"RECORDING_STATE_ERROR","message":"Cannot open the recording state"}')), "Call.md can't save to this disk. Check the disk, then try again.");
    const { cap } = capture();
    FakeCaptureClient.errorBeforeStart = { code: 'RECORDING_STATE_ERROR', message: 'Cannot open the recording state' };
    FakeCaptureClient.failWith = new Error('SDK not initialized or binary process is not running.');
    await assert.rejects(cap.start('st', 'cap-1'), { message: "Call.md can't save to this disk. Check the disk, then try again." });
    await tick(10);
    // The same when the start never answers at all: the reason it gave wins over the timeout.
    const hung = capture({ startTimeoutMs: 60 });
    FakeCaptureClient.errorBeforeStart = { code: 'RECORDING_STATE_ERROR', message: 'Cannot open the recording state' };
    FakeCaptureClient.startHangs = 1;
    FakeCaptureClient.failWith = null;
    await assert.rejects(hung.cap.start('st', 'cap-1'), { message: "Call.md can't save to this disk. Check the disk, then try again." });
    await tick(10);
  } finally {
    clearInterval(keep);
  }
});


test('a capture process that dies while starting reads plainly', () => {
  assert.equal(friendlyStartError(new Error('SDK not initialized or binary process is not running.')), 'The audio capture stopped while the recording was starting. Try again.');
  assert.equal(friendlyStartError(new Error('{"code":"INSUFFICIENT_STORAGE","message":"Not enough free space"}')), 'Not enough disk space to record. Free some space, then try again.');
});

// ------------------------------------------- the capture program's own messages

const { EventEmitter } = require('events');
const CL = require('../lib/capture-log');

test("the capture program's own lines go into recorder.log, with their level, without colour codes, cut to a sane length (LOG-01)", async () => {
  const lines = [];
  const { cap } = capture({ log: (level, msg, extra) => lines.push({ level, msg, ...extra }) });
  await cap.start('st', 'cap-1');
  console.error('[Capture Binary]: \x1b[31m2026-11-04T06:33:01Z ERROR system audio stream stopped by the system\x1b[0m');
  console.log('[Capture Binary Debug]: Audio check: DEAD (No frames for 10.2s)');
  console.warn('VideoDB Capture: Health check slow (6100ms)');
  console.log(`[Capture Binary Debug]: ${'x'.repeat(CL.LINE_MAX + 50)}`);
  console.log('an unrelated line');
  const got = lines.filter((l) => l.msg.startsWith('capture'));
  assert.deepEqual(got.slice(0, 3).map((l) => [l.level, l.msg, l.line]), [
    ['error', 'capture', '2026-11-04T06:33:01Z ERROR system audio stream stopped by the system'],
    ['info', 'capture output', 'Audio check: DEAD (No frames for 10.2s)'],
    ['info', 'capture sdk', 'Health check slow (6100ms)'],
  ]);
  assert.equal(got[3].line.length, CL.LINE_MAX + 1);
  assert.equal(got.length, 4);
  await cap.stop();
  CL.resetSink();
});

test('events the SDK does not pass on are logged by name, leaving out anything that could be meeting text or a window title (LOG-02)', async () => {
  FakeCaptureClient.reset();
  const lines = [];
  const manager = new EventEmitter();
  manager.kill = () => {};
  class WithManager extends FakeCaptureClient {
    constructor(options) {
      super(options);
      this.binaryManager = manager;
    }
  }
  const cap = new AudioCapture({ CaptureClient: WithManager, platform: 'darwin', log: (level, msg, extra) => lines.push({ level, msg, ...extra }), commandTimeoutMs: 50 });
  await cap.start('st', 'cap-1');
  manager.emit('audio-stalled', { channel: 'system_audio', silentSec: 12, title: 'Q4 plan - Google Meet', nested: { a: 1 } });
  manager.emit('transcript', { text: 'something said in the meeting' });
  manager.emit('recording:error', { error: 'x' });
  const events = lines.filter((l) => l.msg === 'capture event');
  assert.deepEqual(events, [{ level: 'info', msg: 'capture event', event: 'audio-stalled', channel: 'system_audio', silentSec: 12, title: '[left out]', nested: '[object]' }]);
  await cap.stop();
  CL.resetSink();
});

test('at most 120 capture messages a minute, then one line saying how many were skipped (LOG-03)', () => {
  const lines = [];
  let now = 0;
  const write = CL.limited((level, msg, extra) => lines.push({ level, msg, ...extra }), { now: () => now });
  for (let i = 0; i < 130; i += 1) write('info', 'capture', { line: String(i) });
  assert.equal(lines.length, 120);
  now = 60_000;
  write('info', 'capture', { line: 'next minute' });
  assert.deepEqual(lines.slice(-2), [
    { level: 'warn', msg: 'capture messages skipped', count: 10 },
    { level: 'info', msg: 'capture', line: 'next minute' },
  ]);
});
