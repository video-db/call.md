'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./meeting-handler.cjs');

test('a release offers Stop with no timer, even with a quiet timer selected', () => {
  for (const minutes of [0, 1, 2, 5, 10]) {
    const h = harness({ quiet_stop_minutes: minutes });
    h.signal('ended');
    assert.equal(h.cards[0].action.label, 'Stop');
    h.signal('detected');
    assert.deepEqual(h.cards, []);
    assert.deepEqual(h.stopped, []);
    h.signal('ended');
    h.stop();
    assert.deepEqual(h.stopped, ['manual']);
  }
});

test('only the explicit immediate stop setting can stop on release alone, never for one track', () => {
  const h = harness({ stop_on_call_end: true });
  h.signal('ended', { askOnly: true });
  assert.equal(h.cards.length, 1);
  assert.deepEqual(h.stopped, []);
  h.signal('ended');
  assert.deepEqual(h.stopped, ['call_ended']);
});
