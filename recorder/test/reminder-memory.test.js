'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createReminderMemory, REFUSED_MS, LOOK_MS } = require('../lib/reminder-memory');

function setup() {
  let at = 1000;
  const logs = [];
  const memory = createReminderMemory({ now: () => at, log: (level, message) => logs.push([level, message]) });
  return { memory, logs, look: (ms) => ((at += ms), memory.refused()), pass: (ms) => { at += ms; } };
}

test('refused for minutes, seen at every look: it counts as missing, logged once', () => {
  const { logs, look } = setup();
  assert.equal(look(0), false, 'the first refusal starts the count');
  for (let ms = 15_000; ms < REFUSED_MS; ms += 15_000) assert.equal(look(15_000), false, `${ms} ms`);
  for (let i = 0; i < 20; i++) assert.equal(look(15_000), true);
  assert.equal(logs.length, 1);
});

test('a sleep does not count: one look before it and a short hold after it are seconds, not minutes', () => {
  const { memory, look, pass } = setup();
  look(0);
  assert.equal(look(8 * 60 * 60_000), false, 'refused before and after a night');
  assert.equal(look(15_000), false);
  assert.ok(2 * LOOK_MS < REFUSED_MS);
  memory.answered();
  pass(60 * 60_000);
  assert.equal(look(0), false, 'read in between: a new count');
  assert.equal(look(15_000), false);
});

test('what could not be saved is kept for a day, and for the same reminder the file wins', () => {
  const { memory } = setup();
  const now = Date.now();
  const empty = { handled: {}, skippedAt: {} };
  assert.deepEqual(memory.withUnsaved(empty), empty);
  memory.keep({ handled: { a: now, b: now, old: now - 25 * 60 * 60_000 }, skippedAt: { s: now } });
  assert.deepEqual(memory.withUnsaved({ handled: { b: now - 5 }, skippedAt: {} }), { handled: { a: now, b: now - 5 }, skippedAt: { s: now } });
  memory.saved();
  assert.deepEqual(memory.withUnsaved(empty), empty);
});
