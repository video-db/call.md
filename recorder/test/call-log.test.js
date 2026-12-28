'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../lib/call-files');
const drive = require('../lib/drive');
const Gate = require('../lib/meeting-guard');
const { folders, record, jobOf, finishing, other } = require('./call-fixture.cjs');

const A = '2026-01-01-1010-alpha';
/** The log without the marks a repair leaves (log-lines.js). */
const logged = call => call.text('events.jsonl').replace(/^\{"repair":.*\n/gm, '');
const lines = call => logged(call).split('\n').filter(Boolean).map(x => JSON.parse(x).n);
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
  add(call, 1);
  assert.deepEqual([fs.readdirSync(call.dir), lines(call)], [['events.jsonl'], [1]], 'nobody can tell whose it is: the line is kept, and nothing else is made');
});

test('A log cut short while nobody can tell whose folder it is gets every line back once somebody can', () => {
  folders();
  const call = record(A, { events: [] });
  for (const n of [1, 2, 3]) add(call, n);
  const kept = [Gate.RECORDING, 'info.json'].map(name => [call.file(name), call.text(name)]);
  for (const [file] of kept) fs.unlinkSync(file);
  fs.writeFileSync(call.file('events.jsonl'), call.text('events.jsonl').split('\n')[0] + '\n');
  add(call, 4);
  assert.deepEqual(lines(call), [undefined, 4]);
  for (const [file, text] of kept) fs.writeFileSync(file, text);
  add(call, 5);
  assert.deepEqual(lines(call), [undefined, 1, 2, 3, 4, 5]);
});

for (const verdict of [true, false]) {
  test(`Another call's record is known by what it says, ${verdict ? 'with' : 'without'} an answer about the drive`, t => {
    folders();
    const call = record(A), before = call.text('events.jsonl'), info = JSON.parse(call.text('info.json'));
    if (!verdict) t.mock.method(drive, 'verdict', () => null);
    const says = (value, code) => {
      fs.writeFileSync(call.file('info.json'), JSON.stringify(value));
      if (code) {
        assert.throws(() => add(call, 1), { code });
        assert.equal(call.text('events.jsonl'), before);
        return;
      }
      add(call, 1);
      assert.equal(call.log.lost(), null);
      assert.equal(logged(call), before + '{"n":1}\n');
      fs.writeFileSync(call.file('events.jsonl'), before);
    };
    says({ ...info, capture_session_id: 'cap-of-another' }, 'EANOTHER');
    says({ ...info, started_at: '2026-02-02T10:10:00.000Z' }, 'EANOTHER');
    says({ ...info, meeting_id: '2026-02-02-1010-another' }, 'EANOTHER');
    // Damaged: it names nobody, so it isn't another call's.
    for (const damaged of [{}, { ...info, capture_session_id: '', started_at: null, meeting_id: undefined }]) says(damaged);
    // Being deleted: the line waits, whatever the record says.
    fs.writeFileSync(call.file(Gate.MARKER), '');
    for (const value of [info, {}, { ...info, capture_session_id: 'cap-of-another' }]) says(value, 'EBUSY');
    assert.equal(call.log.lost(), null);
  });
}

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
  assert.match(logged(call), /\{"n":\n\{"n":2\}\n$/);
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

test('With claim and record both gone a line is still added, but no file is made or replaced', () => {
  folders();
  const call = record(A), log = call.text('events.jsonl');
  const kept = [Gate.RECORDING, 'info.json'].map(name => [call.file(name), call.text(name)]);
  for (const [file] of kept) fs.unlinkSync(file);
  add(call, 1);
  assert.equal(call.text('events.jsonl'), log + '{"n":1}\n');
  fs.writeFileSync(call.file('events.jsonl'), '');
  add(call, 2); // no doubt costs a call its words
  assert.throws(() => call.log.put(call.file('transcript.md'), 'x'), { code: 'EBUSY' });
  assert.deepEqual([fs.readdirSync(call.dir), logged(call)], [['events.jsonl'], '{"n":2}\n']);
  for (const [file, text] of kept) fs.writeFileSync(file, text);
  add(call, 3);
  assert.deepEqual(lines(call).slice(-3), [1, 2, 3], 'what the file lost goes back once it is clear whose folder it is');
  assert.equal(call.text('events.jsonl'), log + '{"n":1}\n{"n":2}\n{"n":3}\n');
});

test('A claim or record that is only held is not written again, and the line is', t => {
  folders();
  const call = record(A), real = fs.readFileSync;
  for (const name of [Gate.RECORDING, 'info.json']) for (const code of ['EPERM', 'EBUSY']) {
    const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === call.file(name)) throw Object.assign(new Error('held'), { code, syscall: 'open' });
      return real(file, ...args);
    });
    const { ino } = fs.statSync(call.file(name));
    add(call, 1);
    mock.mock.restore();
    assert.equal(fs.statSync(call.file(name)).ino, ino);
  }
  assert.equal(lines(call).filter(n => n === 1).length, 4);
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
  const log = call.text('events.jsonl');
  assert.throws(() => add(call, 1), { code: 'EANOTHER' }, "another recording's record");
  assert.equal(call.text('events.jsonl'), log);
  fs.writeFileSync(call.file(Gate.RECORDING), '{"owner":"another"}');
  fs.unlinkSync(call.file('info.json'));
  add(call, 1); // nobody can tell now
  assert.deepEqual(fs.readdirSync(call.dir).sort(), [Gate.RECORDING, 'events.jsonl']);
  assert.equal(call.text(Gate.RECORDING), '{"owner":"another"}');
});

test("Live lines are saved while somebody holds the call's lock, and no other profile can delete a call that is recorded", () => {
  folders();
  const call = record(A, { events: [] });
  Gate.withMutation(A, () => { add(call, 1); add(call, 2); }, call.job);
  assert.deepEqual(lines(call).slice(1), [1, 2], 'after the line that says it started');
  const look = () => other(`Gate.withDelete('${A}', c => console.log(Gate.hasReservations(c.dir, Info.read(path.join(c.dir, 'info.json')))));`);
  let run = look();
  assert.equal(run.stdout.trim(), 'true', run.stderr);
  F.step('finish', finishing(call));
  run = look();
  assert.equal(run.stdout.trim(), 'false', 'once it is saved: ' + run.stderr);
});

test('A write of several lines that breaks off: the ones that are in the file count, and no line is there twice or cut', t => {
  const { turn } = require('../lib/call-log');
  folders();
  const call = record(A, { events: [] }), lines = [0, 1, 2, 3].map(n => JSON.stringify({ n, text: 'x'.repeat(20) }));
  const { writeFileSync } = fs;
  const cut = Buffer.byteLength(lines[0] + '\n' + lines[1] + '\n') + 5;
  let broken = false;
  t.mock.method(fs, 'writeFileSync', (at, data, ...rest) => {
    if (typeof at !== 'number' || broken) return writeFileSync(at, data, ...rest);
    broken = true;
    fs.writeSync(at, Buffer.from(data).subarray(0, cut));
    throw Object.assign(new Error('full'), { code: 'ENOSPC', syscall: 'write' });
  });
  const info = call.read(), first = turn(call.log, { info, lines });
  assert.deepEqual([first.written, first.part, first.error.code], [2, true, 'ENOSPC']);
  const second = turn(call.log, { info, lines: lines.slice(2), afterPart: first.part, again: first.again });
  assert.equal(second.written, 2);
  const there = fs.readFileSync(call.file('events.jsonl'), 'utf8').split('\n').filter(l => l.startsWith('{"n"') && l.endsWith('}'));
  assert.deepEqual(there, lines);
});

/** The first write leaves `piece` bytes in the file, and `more` tries after it none. unread: nobody can read the log after the last of them. */
function breaks(t, { piece = 12, more = 1, unread = false } = {}) {
  const { writeFileSync, readFileSync } = fs;
  let tries = 0, blind = false;
  t.mock.method(fs, 'writeFileSync', (at, data, ...rest) => {
    if (typeof at !== 'number' || tries > more) return writeFileSync(at, data, ...rest);
    if (!tries) fs.writeSync(at, Buffer.from(data).subarray(0, piece));
    tries += 1;
    blind = unread && tries > more;
    throw Object.assign(new Error('full'), { code: 'ENOSPC', syscall: 'write' });
  });
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (!blind || path.basename(String(file)) !== 'events.jsonl') return readFileSync(file, ...rest);
    blind = false;
    throw Object.assign(new Error('unread'), { code: 'EIO', syscall: 'read' });
  });
}
const waiting = [0, 1].map(n => JSON.stringify({ n, text: 'x'.repeat(20) }));
const whole = call => fs.readFileSync(call.file('events.jsonl'), 'utf8').split('\n').filter(l => l.startsWith('{"n"') && l.endsWith('}'));
/** Turns as the recorder takes them, until everything is written: what each one answered. between: before the turn of this number. */
function turns(call, { between = {}, run = require('../lib/call-log').turn } = {}) {
  const answers = [];
  let lines = waiting, part = false, again = false;
  while (lines.length && answers.length < 9) {
    between[answers.length]?.();
    const out = run(call.log, { info: call.read(), lines, afterPart: part, again });
    lines = lines.slice(out.written);
    ({ part, again } = out);
    answers.push([out.written, part, Boolean(again)]);
  }
  return answers;
}

for (const more of [1, 3]) test(`A line that was cut short stays known after ${more} more ${more > 1 ? 'tries' : 'try'} without a byte: the next one is not glued to the piece`, t => {
  folders();
  const call = record(A, { events: [] });
  breaks(t, { more });
  assert.deepEqual(turns(call), [...Array(more + 1).fill([0, true, false]), [2, false, false]]);
  assert.deepEqual(whole(call), waiting);
});

test('The same when nobody can read the log after the last of them, on the main thread', t => {
  const { LiveSaves } = require('../lib/live-saves');
  const { data } = folders();
  const call = record(A, { events: [] }), saves = new LiveSaves({ dataDir: data });
  breaks(t, { more: 2, unread: true });
  const seen = [];
  turns(call, { run(log, job) { let out; saves.run(log, { ...job, again: undefined }, answer => { out = answer; }); seen.push(saves.again); return out; } });
  assert.deepEqual(seen, [false, false, true, false]);
  assert.deepEqual(whole(call), waiting);
});

for (const [what, shorten] of [
  ['shorter', call => fs.truncateSync(call.file('events.jsonl'), 5)],
  ['shorter, and nobody can tell whose folder it is', call => { fs.truncateSync(call.file('events.jsonl'), 5); fs.renameSync(call.file('info.json'), call.file('aside')); fs.renameSync(call.file(Gate.RECORDING), call.file('aside2')); }],
]) test(`The log is ${what} between two tries of a line that was cut short: every line is there once, and none is glued to a piece`, t => {
  folders();
  const call = record(A), before = call.text('events.jsonl'), info = call.read();
  call.read = () => info;
  breaks(t, { more: 2 });
  turns(call, { between: { 1: () => shorten(call) } });
  assert.deepEqual(whole(call), waiting);
  for (const [from, to] of [['aside', 'info.json'], ['aside2', Gate.RECORDING]]) if (fs.existsSync(call.file(from))) fs.renameSync(call.file(from), call.file(to));
  add(call, 9); // somebody can tell again
  assert.ok(call.text('events.jsonl').startsWith(before), 'what it had lost is back');
  assert.deepEqual(whole(call), [...waiting, JSON.stringify({ n: 9 })]);
});

test('A log that is away for one try and comes back with the piece: the next line is not glued to it, and one that was written is not there twice', { skip: process.platform === 'win32' && 'a folder with an open file can\'t be moved there' }, t => {
  for (const piece of [12, Buffer.byteLength(waiting[0]) + 1]) {
    folders();
    const call = record(A, { events: [] }), file = call.file('events.jsonl'), { writeFileSync } = fs;
    let left = 1;
    const write = t.mock.method(fs, 'writeFileSync', (at, data, ...rest) => {
      if (typeof at !== 'number' || !left) return writeFileSync(at, data, ...rest);
      left = 0;
      fs.writeSync(at, Buffer.from(data).subarray(0, piece));
      fs.renameSync(call.dir, call.dir + '-away');
      throw Object.assign(new Error('gone'), { code: 'EIO', syscall: 'write' });
    });
    const info = call.read();
    call.read = () => info;
    turns(call, { between: { 2: () => fs.renameSync(call.dir + '-away', call.dir) } });
    write.mock.restore();
    assert.deepEqual(whole(call), waiting, `${piece} bytes`);
    assert.ok(fs.existsSync(file));
  }
});

test('A write that breaks off anywhere, also right before a newline: every line is there once, and the log ends with a newline', t => {
  const text = waiting.join('\n') + '\n';
  for (const piece of [1, Buffer.byteLength(waiting[0]), Buffer.byteLength(waiting[0]) + 1, Buffer.byteLength(text) - 1]) {
    folders();
    const call = record(A, { events: [] });
    breaks(t, { piece, more: 0 });
    turns(call);
    const last = require('../lib/call-log').turn(call.log, { info: call.read(), lines: [], afterPart: call.text('events.jsonl').at(-1) !== '\n' }); // as the recorder's next try
    assert.deepEqual([last.error, last.part], [undefined, false]);
    assert.deepEqual(whole(call), waiting, `${piece} bytes`);
    assert.ok(call.text('events.jsonl').endsWith('\n'));
    t.mock.restoreAll();
  }
});

test('A log that is away for two tries and comes back with a line that was written: it is there once', t => {
  folders();
  const call = record(A, { events: [] }), info = call.read(), { writeFileSync, readFileSync } = fs, file = call.file('events.jsonl');
  let left = 1;
  t.mock.method(fs, 'writeFileSync', (at, data, ...rest) => {
    if (typeof at !== 'number' || !left) return writeFileSync(at, data, ...rest);
    left = 0;
    writeFileSync(at, data, ...rest);
    throw Object.assign(new Error('no answer'), { code: 'EIO', syscall: 'write' });
  });
  t.mock.method(fs, 'readFileSync', (at, ...rest) => {
    if (at === file && !left && fs.existsSync(file) && !fs.existsSync(file + '.seen')) {
      writeFileSync(file + '.seen', '');
      throw Object.assign(new Error('no answer'), { code: 'EIO', syscall: 'read' });
    }
    return readFileSync(at, ...rest);
  });
  call.read = () => info;
  const held = ['info.json', Gate.RECORDING].map(call.file), away = names => names.forEach(name => fs.renameSync(name, name + '.away')), back = names => names.forEach(name => fs.renameSync(name + '.away', name));
  const answers = turns(call, { between: { 1: () => away([...held, file]), 3: () => back([...held, file]) } });
  assert.deepEqual(answers.map(([written, , again]) => [written, again]), [[0, true], [0, true], [0, true], [2, false]]);
  assert.deepEqual(whole(call), waiting);
});
