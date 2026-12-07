'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AudioCapture, friendlyStartError } = require('../lib/capture');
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
