'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CC = require('../lib/callcard');

// Exercise the real event handler without Electron. Any attempt to schedule a stop fails the test.
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const handlers = main.slice(main.indexOf('function onMeeting('), main.indexOf('function cardExpired('));

function harness(settings = {}) {
  const stopped = [];
  const cards = [];
  const recorder = { status: 'recording', stop: async (reason) => stopped.push(reason) };
  const context = vm.createContext({
    recorder, CC, quitting: false, heldCall: null, getSettings: () => settings, callCards: cards, notNow: new Map(),
    dndActive: () => false, upcomingMeetings: () => [], log() {}, report(error) { throw error; },
    putCard: (card) => cards.push(card), dropCard: (id) => { if (id === 'ended') cards.length = 0; },
    stopAction: () => stopped.push('manual'),
  });
  vm.runInContext(handlers, context);
  return {
    stopped, cards, stop: () => context.cardAction(cards[0], 'stop'),
    signal: (kind, extra = {}) => context.onMeeting({ kind, app: kind === 'detected' ? 'com.google.Chrome' : null },
      { busy: true, recording: true, app: 'com.google.Chrome', ...extra }),
  };
}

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
