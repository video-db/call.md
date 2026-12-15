'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CC = require('../lib/callcard');

// Exercise main's actual handlers with a clock and UI stand-ins, without starting Electron or capture.
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const endingHandlers = main.slice(main.indexOf('let callEnding = null;'), main.indexOf('function cardAction('));
const captionHandler = main.slice(main.indexOf('function caption(c) {'), main.indexOf('/**\n * A coach tip'));
function harness() {
  let now = 1_000_000;
  let nextTimer = 0;
  const timers = new Map();
  const stopped = [];
  const cards = [];
  const settings = { quiet_stop_minutes: 2 };
  const recorder = { status: 'recording', m: { id: 'call-a', lastThemAt: now - 30_000, interim: {} }, stop: async (reason) => stopped.push(reason) };
  const context = vm.createContext({
    quitting: false, heldCall: null, getSettings: () => settings, callCards: [], notNow: new Map(),
    dndActive: () => false, upcomingMeetings: () => [], dropCard() {},
    recorder, CC, S: require('../lib/schedule'), Date: { now: () => now },
    live: (status) => status === 'recording' || status === 'paused',
    setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    pushState() {}, showControls() {}, log() {}, report(error) { throw error; }, putCard: (card) => cards.push(card),
    CAP: { addCaption: () => null }, txModel: {}, sendWidget() {}, sidePanel: null,
  });
  vm.runInContext(`${endingHandlers}\n${captionHandler}`, context);
  return {
    recorder, stopped, cards, settings,
    signal: (kind) => context.onMeeting({ kind, ...(kind === 'detected' ? { app: 'com.google.Chrome', microphone: true } : {}) },
      { recording: true, busy: true, app: 'com.google.Chrome' }),
    start: () => context.startCallEnding(10_000),
    pending: () => context.awaitQuietEnd(10_000, { kind: 'ended' }, {}),
    caption: (caption) => context.caption(caption),
    kept: () => context.endCallEnding({ kept: true }),
    ending: () => vm.runInContext('Boolean(callEnding)', context),
    waiting: () => vm.runInContext('Boolean(endPending)', context),
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    },
    now: () => now,
  };
}

test('a call returning before the stop cancels even an immediate countdown with old or missing speech', () => {
  for (const age of [null, CC.END_QUIET_MS]) {
    const h = harness();
    h.recorder.m.lastThemAt = age === null ? null : h.now() - age;
    h.signal('ended');
    assert.equal(h.ending(), true);
    h.advance(10_000);
    h.signal('detected');
    assert.equal(h.ending(), false);
    h.advance(30_000);
    assert.deepEqual(h.stopped, []);
    h.signal('ended');
    h.advance(10_500);
    assert.deepEqual(h.stopped, ['call_ended']);
  }
});

test('a pause or changing to Never blocks a silence countdown at the start, while waiting and at zero', () => {
  for (const block of [
    (h) => { h.recorder.status = 'paused'; },
    (h) => { h.settings.quiet_stop_minutes = 0; },
  ]) {
    for (const phase of ['start', 'waiting', 'countdown']) {
      const h = harness();
      if (phase === 'waiting') h.recorder.m.lastThemAt = h.now();
      if (phase === 'start') block(h);
      h.pending();
      if (phase !== 'start') block(h);
      h.advance(30_000);
      assert.equal(h.waiting(), false);
      assert.equal(h.ending(), false);
      assert.deepEqual(h.stopped, []);
    }
  }
});

test('a quiet ended call stops once, just after zero', () => {
  const h = harness();
  h.start();
  h.advance(10_000);
  assert.deepEqual(h.stopped, [], 'the bar shows zero; the stop follows a moment later');
  h.advance(499);
  assert.deepEqual(h.stopped, []);
  h.advance(1);
  assert.deepEqual(h.stopped, ['call_ended']);
  assert.equal(h.ending(), false);
});

test('Keep recording clicked as the bar reaches zero still keeps the recording: the stop waits a moment past zero', () => {
  const h = harness();
  h.start();
  h.advance(10_000); // the bar's zero, where Keep recording goes from the bar
  h.kept(); // clicked just before, arriving now
  h.advance(10_000);
  assert.deepEqual(h.stopped, []);
  assert.equal(h.ending(), false);
});

test('their speech during the countdown sends it back to waiting; once quiet again it counts down and stops', () => {
  const h = harness();
  h.pending(); // they were last heard 30 s ago: the countdown starts at once
  assert.equal(h.ending(), true);
  h.advance(5_000);
  h.caption({ src: 'them', text: 'One more thing', final: false }); // or the call app's end chime, a video
  assert.equal(h.ending(), false);
  assert.equal(h.waiting(), true, 'back to waiting, not cancelled for good');
  h.advance(10_000);
  assert.deepEqual(h.stopped, [], 'not after the old countdown would have ended');
  h.advance(22_000); // quiet for 20 s: the countdown starts again
  assert.equal(h.ending(), true);
  h.advance(10_500);
  assert.deepEqual(h.stopped, ['call_ended']);
});

test('if they keep talking for 2 minutes after the app let go, the card asks instead', () => {
  const h = harness();
  h.recorder.m.lastThemAt = h.now();
  h.pending();
  assert.equal(h.waiting(), true);
  for (let t = 0; t < 13; t += 1) { h.caption({ src: 'them', text: 'Still here', final: false }); h.advance(10_000); }
  assert.equal(h.cards.length, 1, 'the ended card asks');
  assert.equal(h.waiting(), false);
  assert.equal(h.ending(), false);
  assert.deepEqual(h.stopped, []);
});

test('the timeout independently rechecks recent speech and unfinished speech', () => {
  for (const update of [
    (h) => { h.recorder.m.lastThemAt = h.now(); },
    (h) => { h.recorder.m.interim.them = true; },
  ]) {
    const h = harness();
    h.start();
    h.advance(9_000);
    update(h);
    h.advance(1_000);
    assert.deepEqual(h.stopped, []);
  }
});

test('own speech does not cancel the call-end countdown, and Keep recording does', () => {
  const h = harness();
  h.start();
  h.caption({ src: 'me', text: 'That is everything', final: true });
  assert.equal(h.ending(), true);
  h.kept();
  h.advance(10_000);
  h.start();
  assert.equal(h.ending(), false);
  assert.deepEqual(h.stopped, []);
});

test('a countdown never stops a different call or an idle recorder', () => {
  for (const update of [
    (h) => { h.recorder.m = { id: 'call-b' }; },
    (h) => { h.recorder.status = 'idle'; },
  ]) {
    const h = harness();
    h.start();
    update(h);
    h.advance(10_000);
    assert.deepEqual(h.stopped, []);
  }
});
