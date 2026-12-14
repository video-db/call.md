'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Peek = require('../ui/peek');

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes = [];
  const peek = Peek.create(mode => changes.push(mode), globalThis);
  peek.reset('small');
  return { changes, peek, tick: ms => t.mock.timers.tick(ms),
    move: x => peek.move(x, 15, { left: 0, right: 140, top: 0, bottom: 40 }) };
}

test('passing over does nothing and movement restarts the rest timer', t => {
  const { move, tick, changes } = fixture(t);
  move(20); tick(250); move(150); tick(900);
  move(50); tick(580); move(55); tick(599);
  assert.deepEqual(changes, []);
  move(56); tick(1);
  assert.deepEqual(changes, ['peek']);
});

test('a peek waits beyond the margin, resets while busy and ignores hover after shrinking', t => {
  const { move, tick, changes, peek } = fixture(t);
  move(20); tick(600);
  move(156); tick(3000);
  move(157); tick(2499); peek.hold(true); tick(5000); peek.hold(false); tick(2499);
  assert.deepEqual(changes, ['peek']);
  tick(1); tick(Peek.FADE_MS + Peek.MORPH); move(30); tick(999);
  assert.deepEqual(changes, ['peek', 'small']);
  tick(1); move(30); tick(600);
  assert.deepEqual(changes, ['peek', 'small', 'peek']);
  move(-40); peek.reset('full'); tick(5000);
  assert.equal(changes.length, 3);
});
