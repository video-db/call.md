'use strict';

/** The one time limit the capture, the delivery, the call watch, VideoDB and the recorder put on their waits (lib/deadline.js). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { deadline } = require('../lib/deadline');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const after = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

test('a promise that settles in time settles as it would have: its value, or its own error', async () => {
  assert.equal(await deadline(after(5, 'done'), 5000, 'too late'), 'done');
  const own = new Error('its own error');
  await assert.rejects(deadline(Promise.reject(own), 5000, 'too late'), (error) => error === own && error.code === undefined);
});

test('a promise that takes longer rejects with the message as given and the code "timeout"', async () => {
  const started = Date.now();
  await assert.rejects(deadline(new Promise(() => {}), 20, 'listChannels timed out'), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'listChannels timed out');
    assert.equal(error.code, 'timeout');
    return true;
  });
  assert.ok(Date.now() - started >= 15, 'not before its time');
  // What settles after the limit is not heard of again: no second answer, no unhandled rejection.
  const stray = [];
  const onStray = (error) => stray.push(error);
  process.on('unhandledRejection', onStray);
  try {
    let fail;
    const slow = new Promise((_, reject) => (fail = reject));
    await assert.rejects(deadline(slow, 5, 'slow timed out'), { code: 'timeout' });
    fail(new Error('too late to matter'));
    await sleep(20);
    assert.deepEqual(stray, []);
  } finally {
    process.off('unhandledRejection', onStray);
  }
});

test('the timer is cleared once the wait is over: nothing rejects later, and no timer is left behind', async (t) => {
  const set = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const cleared = () => clear.mock.calls.map((call) => call.arguments[0]);

  const waiting = deadline(Promise.resolve('done'), 30, 'too late');
  assert.equal(set.mock.callCount(), 1, 'one timer for one wait');
  const timer = set.mock.calls[0].result;
  assert.deepEqual(set.mock.calls[0].arguments.slice(1), [30]);
  assert.equal(await waiting, 'done');
  assert.ok(cleared().includes(timer), 'cleared when the promise resolved');

  const failing = deadline(Promise.reject(new Error('no')), 30, 'too late');
  const second = set.mock.calls[1].result;
  await assert.rejects(failing, { message: 'no' });
  assert.ok(cleared().includes(second), 'cleared when the promise rejected');

  const late = deadline(new Promise(() => {}), 5, 'too late');
  const third = set.mock.calls[2].result;
  await assert.rejects(late, { code: 'timeout' });
  assert.ok(cleared().includes(third), 'and after the limit');

  // Past the limit of the first two: neither rejects now.
  set.mock.restore();
  clear.mock.restore();
  const stray = [];
  const onStray = (error) => stray.push(error);
  process.on('unhandledRejection', onStray);
  await sleep(50);
  process.off('unhandledRejection', onStray);
  assert.deepEqual(stray, []);
  assert.equal(await waiting, 'done');
});

test('a plain value, or nothing at all, resolves at once', async () => {
  assert.equal(await deadline('ready', 5000, 'too late'), 'ready');
  assert.equal(await deadline(undefined, 5000, 'too late'), undefined);
  assert.equal(await deadline(null, 5000, 'too late'), null);
  assert.equal(await deadline({ then: (resolve) => resolve('thenable') }, 5000, 'too late'), 'thenable');
});

test('unref: the timer does not keep the process alive, only when asked', async (t) => {
  const set = t.mock.method(globalThis, 'setTimeout');
  let done;
  const held = deadline(new Promise((resolve) => (done = resolve)), 60_000, 'too late');
  assert.equal(set.mock.calls[0].result.hasRef(), true, 'a wait holds the process by default');
  let doneToo;
  const free = deadline(new Promise((resolve) => (doneToo = resolve)), 60_000, 'too late', { unref: true });
  assert.equal(set.mock.calls[1].result.hasRef(), false, 'with unref it does not');
  done('a');
  doneToo('b');
  assert.deepEqual(await Promise.all([held, free]), ['a', 'b']);
});
