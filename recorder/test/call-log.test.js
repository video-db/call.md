'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../lib/call-files');
const Gate = require('../lib/meeting-guard');
const { folders, record, jobOf, finishing, other } = require('./call-fixture.cjs');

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
  assert.throws(() => add(call, 1), { code: 'EBUSY' }, 'another folder with its name');
  assert.deepEqual(fs.readdirSync(call.dir), []);
  fs.writeFileSync(call.file('events.jsonl'), '');
  assert.throws(() => add(call, 1), { code: 'EBUSY' });
  assert.equal(call.text('events.jsonl'), '');
});

test('A log that vanishes during the call is made again, that one file, in the call\'s own folder', () => {
  folders();
  const call = record(A, { events: [] });
  fs.unlinkSync(call.file('events.jsonl'));
  add(call, 1);
  add(call, 2);
  assert.deepEqual(lines(call), [undefined, 1, 2], 'with the start line that was written before');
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

// ------------------------------------------------------- a lost claim or record

const page = { exported: { status: 'pending' }, page: true };
/** The recorder of this call is dead: another run of our own process id. */
function abandon(call) {
  const claim = JSON.parse(call.text(Gate.RECORDING)), parts = claim.owner.split('.');
  parts[4] = 'e'.repeat(12);
  fs.writeFileSync(call.file(Gate.RECORDING), JSON.stringify({ ...claim, owner: parts.join('.') }));
}
for (const [what, name] of [['claim', Gate.RECORDING], ['record', 'info.json']]) for (const crash of [false, true]) {
  test(`A ${what} that vanishes during the call is written again with the next line, and the call ends ${crash ? 'after a crash' : 'at Stop'}`, () => {
    const at = folders();
    F.useData(at.data);
    const call = record(A), before = call.text(name);
    fs.unlinkSync(call.file(name));
    add(call, 1);
    assert.equal(call.text(name), before);
    if (crash) abandon(call);
    const done = crash ? F.step('recover', { ...jobOf(A), ...page }) : F.step('finish', finishing(call));
    assert.equal(done.info.status, 'processing');
    assert.match(call.text('transcript.md'), /What does it cost/);
    assert.equal(lines(call).filter(n => n === 1).length, 1);
  });
}

test('With claim and record both gone nothing is written, and the line goes in once they are back', () => {
  folders();
  const call = record(A), log = call.text('events.jsonl');
  const kept = [Gate.RECORDING, 'info.json'].map(name => [call.file(name), call.text(name)]);
  for (const [file] of kept) fs.unlinkSync(file);
  assert.throws(() => add(call, 1), { code: 'EBUSY' });
  assert.deepEqual(fs.readdirSync(call.dir), ['events.jsonl']);
  assert.equal(call.text('events.jsonl'), log);
  for (const [file, text] of kept) fs.writeFileSync(file, text);
  add(call, 1);
  assert.equal(lines(call).at(-1), 1);
});

test('A claim or record that is only held is not written again', t => {
  folders();
  const call = record(A), real = fs.readFileSync;
  for (const name of [Gate.RECORDING, 'info.json']) for (const code of ['EPERM', 'EBUSY']) {
    const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === call.file(name)) throw Object.assign(new Error('held'), { code, syscall: 'open' });
      return real(file, ...args);
    });
    const { ino } = fs.statSync(call.file(name));
    assert.throws(() => add(call, 1));
    mock.mock.restore();
    assert.equal(fs.statSync(call.file(name)).ino, ino);
  }
  assert.equal(lines(call).includes(1), false);
});

test('Nothing is written again for a call that is being deleted, or for one this process does not record', () => {
  const { root } = folders();
  const call = record(A);
  fs.unlinkSync(call.file(Gate.RECORDING));
  fs.writeFileSync(call.file(Gate.MARKER), '');
  assert.throws(() => add(call, 1), { code: 'EBUSY' });
  assert.equal(fs.existsSync(call.file(Gate.RECORDING)), false);
  fs.unlinkSync(call.file(Gate.MARKER));
  fs.renameSync(call.dir, Gate.tombstonePath(A));
  assert.throws(() => add(call, 1));
  assert.deepEqual(fs.readdirSync(root).filter(name => !name.startsWith('.')), []);
  fs.renameSync(Gate.tombstonePath(A), call.dir);
  const info = JSON.parse(call.text('info.json'));
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...info, capture_session_id: 'cap-other' }));
  assert.throws(() => add(call, 1), { code: 'EBUSY' }, "another recording's record");
  fs.writeFileSync(call.file(Gate.RECORDING), '{"owner":"another"}');
  fs.unlinkSync(call.file('info.json'));
  assert.throws(() => add(call, 1), { code: 'EBUSY' }, "another recording's claim");
  assert.deepEqual(fs.readdirSync(call.dir).sort(), [Gate.RECORDING, 'events.jsonl']);
});

test("Live lines are saved while somebody holds the call's lock, and no other profile can delete a call that is recorded", () => {
  folders();
  const call = record(A, { events: [] });
  Gate.withMutation(A, () => { add(call, 1); add(call, 2); }, call.job);
  assert.deepEqual(lines(call), [1, 2]);
  const look = () => other(`Gate.withDelete('${A}', c => console.log(Gate.hasReservations(c.dir, Info.read(path.join(c.dir, 'info.json')))));`);
  let run = look();
  assert.equal(run.stdout.trim(), 'true', run.stderr);
  F.step('finish', finishing(call));
  run = look();
  assert.equal(run.stdout.trim(), 'false', 'once it is saved: ' + run.stderr);
});
