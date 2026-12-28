'use strict';

/**
 * No step may lose, double or change anything because a file was held or could not be found for a moment.
 * Every step is run once undisturbed. Then it is run again with one disk operation refused, for every
 * operation it makes, in its locks and its queue too, and once more with each file held for a while. After
 * the retries the answer and the files must be the same.
 */
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CallWrites } = require('../lib/call-writes');
const Claim = require('../lib/recording-owner');
const Marks = require('../lib/call-marks');
const Gate = require('../lib/meeting-guard');
const Info = require('../lib/meeting-info');
const L = require('../lib/meeting-lock');
const { T0, TALK, line, folders, record, finishing } = require('./call-fixture.cjs');

const A = '2026-01-01-1010-alpha';
const OPS = ['lstatSync', 'readFileSync', 'readdirSync', 'openSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'rmdirSync', 'mkdirSync'];
const real = Object.fromEntries(OPS.map(name => [name, fs[name]]));
const LATE = new Set(['appendFileSync', 'renameSync', 'unlinkSync']); // also refused after the work was done

// Waiting for the drive itself takes most of the time here and changes nothing these tests look at.
fs.fsyncSync = () => {};
const quick = args => args.map(arg => arg && typeof arg === 'object' && arg.flush ? { ...arg, flush: false } : arg);

let watch = null; // sees every operation on a path of this test
for (const name of OPS) fs[name] = (...given) => {
  const args = quick(given);
  const file = args.slice(0, 2).findLast(at => typeof at === 'string' && path.isAbsolute(at));
  if (!watch || !file) return real[name](...args);
  const how = watch(name, file);
  const refuse = code => { throw Object.assign(new Error(code), { code, syscall: name }); };
  if (how && !how.late) refuse(how.code);
  const value = real[name](...args);
  if (how) refuse(how.code);
  return value;
};

const finished = (writes, call) => writes.run('finish', finishing(call));
/** The recorder of this call is dead: another run of our own process id. */
function abandon(call) {
  const file = call.file(Gate.RECORDING), claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  const parts = claim.owner.split('.');
  parts[4] = 'e'.repeat(12);
  fs.writeFileSync(file, JSON.stringify({ ...claim, owner: parts.join('.') }));
}
const page = { exported: { status: 'pending' }, page: true };
const STEPS = {
  finish: call => finishing(call),
  recover: { before: (writes, call) => abandon(call), job: () => page },
  'recover, end already written': { step: 'recover', before: (writes, call) => { finishing(call); abandon(call); }, job: () => page },
  'recover, from 2.2.0': { step: 'recover', job: () => page, before(writes, call, at) {
    fs.unlinkSync(call.file(Gate.RECORDING));
    fs.writeFileSync(path.join(at.data, 'current.json'), JSON.stringify({ meeting_id: A, dir: call.dir, started_at: call.read().started_at }));
    Claim.keepProof(path.join(at.data, 'current.json'));
  } },
  'recover, with an end its log lacks': { step: 'recover', job: () => page, async before(writes, call, at) {
    abandon(call);
    const info = call.read();
    await Marks.write(Marks.fileOf(at.data, info.capture_session_id), { info, id: A, marks: [{ ts: T0 + 25e3, t: 'muted', src: 'me', muted: true }], ended: { ts: T0 + 60e3, reason: 'user', duration_sec: 60 } });
  } },
  row: { before: finished, job: () => ({}) },
  waitingRow: { before: finished, job: () => ({}) },
  event: { before: finished, job: () => ({ event: line(30, 'me', 'A late line.') }) },
  'event, another kind': { step: 'event', before: finished, job: () => ({ event: { t: 'exported', ts: T0 } }) },
  fill: { events: [{ t: 'watching', ts: T0 }, line(40, 'me', 'So we start here.')], before: finished,
    job: () => ({ words: ['Hello', 'everyone.', 'Thanks', 'for', 'joining.'].map((word, i) => ({ word, start: 1 + i, end: 1.5 + i })) }) },
  stored: { info: { stored_lines: { status: 'pending' } }, before: finished,
    job: () => ({ side: 'them', whole: true, edgeMs: 1500, status: 'read', lines: [line(30, 'them', 'Ten people pay half.'), line(44, 'them', 'See you then.')] }) },
  change: { before: finished, job: call => ({ base: Info.base(call.read()), next: { ...call.read(), label: { video_id: 'v' } } }) },
  rename: { before: finished, job: () => ({ title: 'Mine', titleRevision: 'r', pageEdit: 'p' }) },
  autoTitle: { before: finished, job: () => ({ title: 'Price talk', was: 'alpha', wasSource: 'time', titleRevision: 'r' }) },
  state: { before: finished, job: () => ({ name: 'delivery-tokens.json', value: { a: 1 } }) },
  tick: { before: async (writes, call) => {
    await finished(writes, call);
    fs.writeFileSync(call.file('summary.json'), JSON.stringify({ status: 'ready', summary: { actionItems: [{ text: 'Send the deck' }, { text: 'Book the room' }] } }));
    fs.writeFileSync(call.file('actions.json'), '{"done":["Book the room"]}');
  }, job: () => ({ item: 'Send the deck', done: true }) },
  link: { before: finished, job: () => ({ url: 'https://example.com/v' }) },
  summary: { before: finished, job: () => ({ summary: { overview: [{ text: 'We talked about the price.', at: 10 }], keyPoints: [], decisions: [], actionItems: [] } }) },
  recap: { before: finished, job: () => ({ text: '## Overview\n\nWe talked about the price.' }) },
  review: { before: finished, job: () => ({ options: { now: T0 + 3600e3 } }) },
  sweep: { before: finished, job: () => ({}) },
};

// A file with a call's marks that stays goes at a later launch (call-marks.test.js). One that isn't there is no fault.
const MARKS = /^[0-9a-f]{64}\.json$/;
// left-recording.json: what was in current.json. It only counts while a call says that it is recording, so one that stays is harmless.
const NOTES = new Set(['current.json', 'left-recording.json']);
function files(dir) {
  return real.readdirSync(dir, { recursive: true }).map(String).sort()
    .filter(name => real.lstatSync(path.join(dir, name)).isFile())
    .map(name => [name, real.readFileSync(path.join(dir, name), 'utf8')]);
}
/** One run of a step in a new calls folder. */
async function once(name, watcher) {
  const plan = typeof STEPS[name] === 'function' ? { job: STEPS[name] } : STEPS[name];
  const at = folders();
  const writes = new CallWrites({ dataDir: at.data, inline: true, timing: { retryMs: 1, waitMs: 3000 } });
  const call = record(A, { events: plan.events || TALK, info: plan.info });
  await plan.before?.(writes, call, at);
  const job = { ...call.job, ...plan.job(call) };
  watch = watcher && ((op, file) => file.startsWith(at.root) || file.startsWith(at.data) ? watcher(op, path.basename(file), file) : null);
  let answer;
  try { answer = await writes.run(plan.step || name, job); } finally { watch = null; }
  await writes.run('sweep', call.job); // what the next launch, or the next step, does first
  // A lock whose release was refused goes with the next try to take it.
  for (let i = 0; i < 100; i++) try { Gate.withIndex(A, () => {}, call.job); break; } catch { await new Promise(resolve => setTimeout(resolve, 2)); }
  const text = JSON.stringify({ answer, files: files(at.root), kept: files(at.data).filter(([file]) => !NOTES.has(file) && !file.startsWith('call-marks')) }, null, 1);
  fs.rmSync(at.root, { recursive: true, force: true });
  const inJson = (value) => JSON.stringify(value).slice(1, -1); // on Windows a path's backslashes are doubled there
  return text.replaceAll(inJson(inJson(at.root)), 'ROOT').replaceAll(inJson(at.root), 'ROOT').replaceAll(L.token().split('.').slice(0, -1).join('.'), 'HOLDER')
    .replace(/[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, 'UUID').replace(/\d+:\d+:\d+/g, 'ID');
}

for (const name of Object.keys(STEPS)) test('Nothing is lost or doubled when a file is held: ' + name, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 + 3600e3 });
  const ops = [];
  const whole = await once(name);
  assert.equal(await once(name, (op, file) => void ops.push([op, file])), whole);
  assert.ok(ops.length > 5);
  const problems = [];
  const check = async (what, watcher, { code, file }) => {
    if (MARKS.test(file) && ['ENOENT', 'EINVAL'].includes(code)) return;
    let result;
    try { result = await once(name, watcher); } catch (error) { result = String(error.stack); }
    if (result !== whole) problems.push([what, result]);
  };
  for (const [k, [op, file]] of ops.entries()) for (const [code, late] of [['EBUSY'], ['ENOENT'], ...(LATE.has(op) ? [['EIO', true]] : [])]) {
    let n = 0;
    await check(`operation ${k}, ${op} ${file}: ${code}${late ? ' after it was done' : ''}`, () => n++ === k ? { code, late } : null, { code, file });
  }
  for (const file of new Set(ops.map(([, file]) => file).filter(file => !file.startsWith('.callmd-') && file.includes('.')))) {
    for (const code of ['EPERM', 'EINVAL', 'ENOENT']) {
      let left = 6;
      await check(`${file} held: ${code}`, (op, other) => other === file && left-- > 0 ? { code } : null, { code, file });
    }
  }
  t.diagnostic(ops.length + ' operations');
  if (problems.length) {
    const [, first] = problems[0];
    assert.equal(first, whole, problems.map(([what]) => what).join('\n'));
  }
});
