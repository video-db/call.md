'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { folders, record } = require('./call-fixture.cjs');

const A = '2026-01-01-1010-alpha';
const lines = call => call.text('events.jsonl').split('\n').filter(Boolean).map(x => JSON.parse(x).n);
const add = (call, n, options) => call.log.append(JSON.stringify({ n }), options);

test('A live event never makes the call folder', () => {
  folders();
  const call = record(A, { events: [] });
  fs.rmSync(call.dir, { recursive: true });
  assert.throws(() => add(call, 1), { code: 'ENOENT' });
  assert.equal(fs.existsSync(call.dir), false);
  fs.mkdirSync(call.dir);
  assert.throws(() => add(call, 1), { code: 'ESTALE' }, 'another folder with its name');
  assert.deepEqual(fs.readdirSync(call.dir), []);
  fs.writeFileSync(call.file('events.jsonl'), '');
  assert.throws(() => add(call, 1), { code: 'ESTALE' });
  assert.equal(call.text('events.jsonl'), '');
});

test('A log that vanishes during the call is made again, that one file, in the call\'s own folder', () => {
  folders();
  const call = record(A, { events: [] });
  fs.unlinkSync(call.file('events.jsonl'));
  add(call, 1);
  add(call, 2);
  assert.deepEqual(lines(call), [1, 2]);
  const { size } = fs.statSync(call.file('events.jsonl'));
  assert.ok(size > 0);
});

test('A log another program saved again goes on in the call\'s own folder, and a link is refused', { skip: process.platform === 'win32' && 'needs links' }, () => {
  const { root } = folders();
  const call = record(A, { events: [] });
  add(call, 1);
  const copy = call.text('events.jsonl');
  fs.unlinkSync(call.file('events.jsonl'));
  fs.writeFileSync(call.file('events.jsonl'), copy);
  add(call, 2);
  assert.deepEqual(lines(call).slice(-2), [1, 2]);
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, '');
  fs.unlinkSync(call.file('events.jsonl'));
  fs.symlinkSync(outside, call.file('events.jsonl'));
  assert.throws(() => add(call, 3));
  assert.equal(fs.readFileSync(outside, 'utf8'), '');
});

test('Part of a line left by a full disk stays on a line of its own', () => {
  folders();
  const call = record(A, { events: [] });
  fs.appendFileSync(call.file('events.jsonl'), '{"n":');
  add(call, 2, { afterPart: true });
  assert.match(call.text('events.jsonl'), /\{"n":\n\{"n":2\}\n$/);
});
