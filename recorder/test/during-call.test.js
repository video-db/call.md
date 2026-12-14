'use strict';

// "During each call · Open Claude": when the assistant opens on the live call, waits, asks first, or never opens, and why.

const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../lib/during-call');

const ready = { on: true, assistant: 'claude', elapsedMs: D.DUE_MS, lines: 12, sharing: false };
const MIN = 60000;

test('off by default: nothing waits and nothing opens', () => {
  assert.deepEqual(D.duringCall(), { act: 'skip', reason: 'off' });
  assert.deepEqual(D.duringCall({ ...ready, on: false }), { act: 'skip', reason: 'off' });
  assert.deepEqual(D.duringCall({ ...ready, on: 'yes' }), { act: 'skip', reason: 'off' }, 'only a real switch value');
});

test('due at 3 minutes with 12 final lines from either side, or at 5 minutes with 4: then the countdown, then the chat', () => {
  assert.equal(D.DUE_MS, 3 * MIN);
  assert.equal(D.DUE_LINES, 12);
  assert.equal(D.SLOW_MS, 5 * MIN);
  assert.equal(D.SLOW_LINES, 4);
  assert.equal(D.COUNT_MS, 4000);
  assert.deepEqual(D.duringCall({ ...ready, elapsedMs: D.DUE_MS - 1 }), { act: 'wait', reason: 'early' }, 'lines enough, too early');
  assert.deepEqual(D.duringCall({ ...ready, elapsedMs: D.DUE_MS - 1, lines: 200 }), { act: 'wait', reason: 'early' }, 'never before 3 minutes');
  assert.deepEqual(D.duringCall(ready), { act: 'count', reason: 'ready' }, '12 lines at 3 minutes, whoever said them');
  assert.deepEqual(D.duringCall({ ...ready, due: true }), { act: 'open', reason: 'ready' });
  assert.deepEqual(D.duringCall({ ...ready, lines: 11 }), { act: 'wait', reason: 'lines' }, 'at 3 minutes, 11 lines are too few');
  assert.deepEqual(D.duringCall({ ...ready, lines: 11, elapsedMs: D.SLOW_MS - 1 }), { act: 'wait', reason: 'lines' }, 'and still before 5');
  assert.deepEqual(D.duringCall({ ...ready, lines: 4, elapsedMs: D.SLOW_MS }), { act: 'count', reason: 'ready' }, 'a slow call: 4 lines at 5 minutes');
  assert.deepEqual(D.duringCall({ ...ready, lines: 3, elapsedMs: 60 * MIN }), { act: 'wait', reason: 'lines' }, 'never on silence: fewer than 4 lines, however long');
  assert.deepEqual(D.duringCall({ ...ready, lines: 0, elapsedMs: 60 * MIN }), { act: 'wait', reason: 'lines' }, 'a waiting room');
  // The app check's shorter 3 minutes: the 5 minutes shorten in step.
  assert.deepEqual(D.duringCall({ ...ready, elapsedMs: 4000, dueMs: 4000 }), { act: 'count', reason: 'ready' });
  assert.deepEqual(D.duringCall({ ...ready, lines: 4, elapsedMs: 6000, dueMs: 4000 }), { act: 'wait', reason: 'lines' });
  assert.deepEqual(D.duringCall({ ...ready, lines: 4, elapsedMs: 6667, dueMs: 4000 }), { act: 'count', reason: 'ready' });
});

test('the calls it was made for: they talk from the start and you speak late; you present; a slow start; a waiting room', () => {
  // Minute by minute, how many lines there are, and the first minute it is due.
  const firstDue = (linesAt) => {
    for (let min = 0; min <= 15; min += 1) if (D.duringCall({ ...ready, elapsedMs: min * MIN, lines: linesAt(min) }).act === 'count') return min;
    return null;
  };
  assert.equal(firstDue((m) => m * 8), 3, 'only their side for 10 minutes: due at 3');
  assert.equal(firstDue((m) => m * 6), 3, 'both talk from the start');
  assert.equal(firstDue((m) => Math.round(m * 1.2)), 5, 'a slow start: 6 lines by 5 minutes');
  assert.equal(firstDue(() => 0), null, 'nobody talks: never');
});

test('waits while paused, while a question card shows, while the ⋮ list is open, and while the screen is shared; goes once all clear', () => {
  assert.deepEqual(D.duringCall({ ...ready, paused: true }), { act: 'wait', reason: 'paused' });
  assert.deepEqual(D.duringCall({ ...ready, questionShowing: true }), { act: 'wait', reason: 'question' });
  assert.deepEqual(D.duringCall({ ...ready, listOpen: true }), { act: 'wait', reason: 'list' });
  assert.deepEqual(D.duringCall({ ...ready, listOpen: true, due: true }), { act: 'wait', reason: 'list' }, 'opened at the end of the countdown: it waits again');
  assert.deepEqual(D.duringCall({ ...ready, sharing: true }), { act: 'wait', reason: 'sharing' });
  assert.deepEqual(D.duringCall({ ...ready, sharing: true, due: true }), { act: 'wait', reason: 'sharing' }, 'sharing at the end of the countdown: it waits again');
  assert.deepEqual(D.duringCall({ ...ready, sharing: null }), { act: 'wait', reason: 'look' }, 'the windows are looked at only once everything else is due');
  assert.deepEqual(D.duringCall({ ...ready, sharing: null, paused: true }), { act: 'wait', reason: 'paused' }, 'not looked at while paused');
  assert.deepEqual(D.duringCall({ ...ready, sharing: null, elapsedMs: 0 }), { act: 'wait', reason: 'early' }, 'nor before it is due');
});

test("where sharing can't be told (Windows, Linux), it asks first, and opens only on Open", () => {
  assert.deepEqual(D.duringCall({ ...ready, sharing: 'unknown' }), { act: 'ask', reason: 'unknown-sharing' });
  assert.deepEqual(D.duringCall({ ...ready, sharing: 'unknown', due: true }), { act: 'open', reason: 'chosen' });
  assert.deepEqual(D.duringCall({ ...ready, sharing: 'unknown', due: true, paused: true }), { act: 'open', reason: 'chosen' }, 'Open is the person’s choice');
  assert.deepEqual(D.duringCall({ ...ready, sharing: 'unknown', due: true, cancelled: 'not-now' }), { act: 'skip', reason: 'not-now' });
});

test("once a call: Don't open, × or Not now end it; it never opens twice; Ask already used skips it", () => {
  for (const by of ['declined', 'closed', 'not-now']) {
    assert.deepEqual(D.duringCall({ ...ready, cancelled: by, due: true }), { act: 'skip', reason: by });
    assert.equal(D.endsForCall(D.duringCall({ ...ready, cancelled: by })), true);
  }
  assert.deepEqual(D.duringCall({ ...ready, cancelled: 'later' }), { act: 'count', reason: 'ready' }, 'only those three');
  assert.deepEqual(D.duringCall({ ...ready, opened: true, due: true }), { act: 'skip', reason: 'opened' });
  assert.deepEqual(D.duringCall({ ...ready, alreadyAsked: true }), { act: 'skip', reason: 'asked' });
  assert.equal(D.endsForCall(D.duringCall({ ...ready, opened: true })), true);
});

test('skipped while no assistant is connected; that, and the switch, can still change during the call', () => {
  assert.deepEqual(D.duringCall({ ...ready, assistant: null }), { act: 'skip', reason: 'no-assistant' });
  assert.equal(D.endsForCall(D.duringCall({ ...ready, assistant: null })), false);
  assert.equal(D.endsForCall(D.duringCall({ ...ready, on: false })), false);
  assert.equal(D.endsForCall(D.duringCall(ready)), false);
});

test('lines: final ones from either side, with words', () => {
  assert.equal(D.linesOf(), 0);
  assert.equal(D.linesOf([{ src: 'me', text: 'Hi' }, { src: 'me', text: 'there' }]), 2);
  assert.equal(D.linesOf([{ src: 'me', text: 'Hi' }, { src: 'them', text: 'Hello' }, { src: 'them', text: '  ' }, null, { src: 'x', text: 'no' }]), 2);
});
