'use strict';

/**
 * Words said while muted or paused never show up because a mark was lost or came late. The app is ended by force around
 * the click, and the stand-ins then give back words from after it. The words are looked for wherever a
 * person or a model reads a call.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const F = require('../lib/call-files');
const Info = require('../lib/meeting-info');
const { buildReview, loadMeeting, renderSharedHtml } = require('../lib/review');
const { summarySources, summaryPrompt } = require('../lib/summary-ai');
const appData = require('../lib/app-data');
const { recorderDied, useMeetingsDir } = require('./helpers');
const store = require('../lib/store');
const T = require('../lib/transcript');
const { mutedSpansFrom } = require('../lib/coach');
const { T0, ending, folders, line, record, jobOf, tryNow } = require('./call-fixture.cjs');

const EDGE = 1500;
const page = { exported: { status: 'pending' }, page: true };

function crash(click, when) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CALL_MD_') || name === 'CALL_MD_ANALYTICS'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'live-crash.cjs'), click, when], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { err += data; });
    child.on('close', (code, signal) => (signal === 'SIGKILL' || (process.platform === 'win32' && out) ? resolve(Object.assign({}, ...out.split('\n').filter(Boolean).map((text) => JSON.parse(text)))) : reject(new Error(`${code} ${signal} ${err}`))));
  });
}

/** Everything a person, the summary, the page and the search get of a call. */
function shown(dir) {
  const data = path.dirname(path.dirname(dir)), id = path.basename(dir);
  const call = loadMeeting(dir);
  return {
    log: fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'),
    'transcript.md': fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'),
    'the summary\'s input': summaryPrompt(summarySources(buildReview(call).lines)),
    'the published page': renderSharedHtml(buildReview(call)),
    'the call\'s page and its search': JSON.stringify(appData.callDetail(data, id)),
  };
}
const spoken = (from, to, text) => text.split(' ').map((word, i, all) => ({ word, start: from + ((to - from) * i) / all.length, end: from + ((to - from) * (i + 0.9)) / all.length }));

/** The next launch: the call is finished, and the stand-ins give back what they have. */
function nextLaunch({ id, dir, startedAt }, { stored, words, sides }) {
  assert.equal(F.step('recover', { ...jobOf(id), ...page }).info.status, 'processing');
  const file = path.join(dir, 'info.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), stored_lines: { status: 'pending' }, export: { status: 'ready', source: 'mix' } }));
  for (const side of ['me', 'them']) F.step('stored', { ...jobOf(id), side, lines: sides.includes(side) ? stored : [], whole: sides.includes(side), edgeMs: EDGE, ...(side === 'them' ? { status: 'read' } : {}) });
  F.step('fill', { ...jobOf(id), words });
  assert.equal(Info.read(file).stored_lines.status, 'read');
  assert.ok(startedAt);
}

for (const click of ['mute', 'both', 'pause']) test(`The app is ended by force around ${click === 'pause' ? 'Pause' : click === 'both' ? 'muting both sides' : 'Mute'}: no word said after the click shows up anywhere`, async () => {
  const calls = await Promise.all(['waiting', 'late', 'stuck'].map((when) => crash(click, when).then((call) => ({ ...call, when }))));
  for (const call of calls) {
    const { when, dataDir, dir, at, startedAt, log } = call;
    const mark = click === 'pause' ? 'paused' : 'muted';
    assert.equal(log.includes(mark), when === 'late', `${when}: the mark in the log`);
    F.useData(dataDir);
    useMeetingsDir(path.join(dataDir, 'Call.md'));
    tryNow(path.dirname(dir));
    const sec = (ms) => (ms - startedAt) / 1000;
    // Said right after the click, over its edge, and long after it.
    const after = [[5, 400], [300, 2200], [10_000, 14_000]].map(([from, to]) => ({ start: at + from, end: at + to, text: `Secret number ${from}.` }));
    const crossing = { start: at - 300, end: at + 700, text: 'Halfway secret.' };
    const before = { start: startedAt + 300, end: startedAt + 900, text: 'Good morning everyone.' };
    nextLaunch(call, {
      stored: [before, ...after, crossing],
      sides: click === 'mute' && when === 'late' ? ['me'] : ['me', 'them'], // the other side's words after a mute that is known are no secret
      words: [...spoken(1, 1.8, 'Opening words heard.'), ...after.flatMap((l) => spoken(sec(l.start), sec(l.end), l.text)), ...spoken(sec(at) - 0.05, sec(at) + 0.3, 'Secret.')],
    });
    for (const [where, text] of Object.entries(shown(dir))) {
      assert.doesNotMatch(text, /secret/i, `${click}, ${when}: ${where}`);
      assert.match(text, /This is certain/, `${when}: ${where} has what is certain`);
    }
    assert.match(shown(dir)['transcript.md'], /Good morning everyone/, `${when}: a stored line from before is still added`);
  }
});

test('The process ends at any operation of a save, with another one waiting: all that was confirmed is there, once and in order', async () => {
  const every = Number(process.env.CALLMD_EVERY || 17); // 1: at each one
  let done = false;
  for (let n = 1; !done; n += every * 4) {
    const calls = await Promise.all([0, 1, 2, 3].map((k) => crash('at', String(n + k * every)).then((call) => ({ ...call, at: n + k * every }))));
    for (const { dataDir, id, dir, lines = 0, named, at, done: whole } of calls) {
      done ||= Boolean(whole);
      F.useData(dataDir);
      useMeetingsDir(path.join(dataDir, 'Call.md'));
      tryNow(path.dirname(dir));
      const { info } = F.step('recover', { ...jobOf(id), ...page });
      const log = store.readJsonLines(path.join(dir, 'events.jsonl')), there = log.filter((e) => e.t === 'transcript').map((e) => e.text);
      assert.ok(there.length >= lines, `operation ${at}: ${there.length} of ${lines} confirmed lines`);
      assert.deepEqual(there, Array.from({ length: there.length }, (_, i) => `Line ${i}.`), `operation ${at}`);
      assert.equal(log.filter((e) => e.t === 'ended').length, 1);
      assert.equal(info.status, 'processing');
      assert.ok(['Price talk', 'New name'].includes(info.title));
      if (named) assert.equal(info.title, 'New name', `operation ${at}`);
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.callmd')), [], `operation ${at}: nothing is left behind`);
    }
  }
});

/** A call from the fixture, with its log as it is: no recorder. */
function cutOff(events, { status } = {}) {
  const at = folders();
  F.useData(at.data);
  const call = record('2026-01-01-1010-alpha', { events });
  if (status) fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), status, ended_at: new Date(T0 + 60_000).toISOString(), duration_sec: 60, stored_lines: { status: 'pending' }, export: { status: 'ready', source: 'mix' } }));
  if (status) fs.rmSync(call.file('.callmd-recording')); else recorderDied(call.dir);
  return call;
}
const stored = (call, lines) => F.step('stored', { ...jobOf(call.id), side: 'me', lines, whole: true, edgeMs: EDGE });
const texts = (call) => store.readJsonLines(call.file('events.jsonl')).filter((e) => e.t === 'transcript').map((e) => e.text);
const back = (sec, text) => ({ start: T0 + (sec - 2) * 1000, end: T0 + sec * 1000, text });
const interrupted = { t: 'ended', ts: T0 + 3600_000, reason: 'interrupted', duration_sec: 60 };

test('What is certain ends with the last whole line by its place in the log: with a clock set back, not at the latest time', () => {
  const late = { ...line(50, 'them', 'By the clock from before.') }, set = { t: 'notice', ts: T0 + 20_000, level: 'info', message: 'After it was set back.' };
  const call = cutOff([late, set, interrupted], { status: 'processing' });
  stored(call, [back(10, 'Surely heard.'), back(21, 'Not certain.'), back(45, 'Nor this.')]);
  assert.deepEqual(texts(call), ['By the clock from before.', 'Surely heard.']);
  assert.ok(T.unsureFrom([late, set, interrupted]) <= T0 + 20_000);
});

test('There is no tolerance after the last line, and a clock ahead of VideoDB\'s moves the end of what is certain forward', () => {
  const events = [line(10, 'them', 'One.'), line(20, 'them', 'Two.')]; // each half a second on its way
  assert.equal(T.unsureFrom([...events, interrupted]), T0 + 20_000);
  const ahead = events.map((e) => ({ ...e, ts: e.ts + 60_000 }));
  assert.equal(T.unsureFrom([...ahead, interrupted]), T0 + 20_000, 'a minute ahead: the same moment for VideoDB');
  const call = cutOff([...events, interrupted], { status: 'processing' });
  stored(call, [back(20.1, 'A tenth of a second too late.')]);
  assert.deepEqual(texts(call), ['One.', 'Two.']);
});

test('Half a line at the end, a log without any line, and one that lost "ended": only what is certain is added', () => {
  assert.equal(T.unsureFrom([interrupted]), -Infinity);
  assert.equal(T.unsureFrom([]), -Infinity);
  const call = cutOff([line(20, 'them', 'Two.')]);
  fs.appendFileSync(call.file('events.jsonl'), '{"ts":' + (T0 + 30_000) + ',"t":"mut');
  assert.equal(F.step('recover', { ...jobOf(call.id), ...page }).info.status, 'processing');
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), stored_lines: { status: 'pending' } }));
  stored(call, [back(10, 'Before.'), back(35, 'After.')]);
  assert.deepEqual(texts(call), ['Two.', 'Before.']);
  // No "ended" at all, in a call that counts as finished: lines that were read later prove nothing.
  const added = { ...line(50, 'me', 'Read later.'), backfill: true };
  assert.equal(T.unsureFrom([line(20, 'them', 'Two.'), added]), T0 + 20_000);
  const gone = cutOff([], { status: 'processing' });
  fs.rmSync(gone.file('events.jsonl'));
  assert.throws(() => stored(gone, [back(10, 'Before.')]), { code: 'EBUSY' });
  assert.equal(fs.existsSync(gone.file('events.jsonl')), false);
});

test('transcript.md is no proof: with a log that lost lines, what is certain ends with the log', () => {
  const call = cutOff([line(20, 'them', 'Two.')]);
  fs.writeFileSync(call.file('transcript.md'), '# Transcript: x\n\n**[00:16] Them:** Two.\n\n**[00:50] You:** Lost.\n');
  const { info } = F.step('recover', { ...jobOf(call.id), ...page });
  assert.ok(info.duration_sec >= 50, 'the length is as before');
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), stored_lines: { status: 'pending' } }));
  stored(call, [back(40, 'Not certain.')]);
  assert.deepEqual(texts(call), ['Two.']);
});

test('A call that ended with a Stop loses nothing, also when Quit or a limit stopped it, and neither does its fill', () => {
  for (const reason of ['user', 'quit', 'limit']) {
    const call = cutOff([line(20, 'them', 'Two.'), { ...ending, reason }], { status: 'processing' });
    stored(call, [back(10, 'Before.'), back(58, 'The last words.')]);
    assert.deepEqual(texts(call), ['Two.', 'Before.', 'The last words.'], reason);
    const words = spoken(1, 5, 'Good morning to you all');
    assert.equal(T.certainWords(words, store.readJsonLines(call.file('events.jsonl')), T0), words);
  }
});

test('A call of an earlier version that was cut off and is ready reads exactly as before', () => {
  const events = [line(20, 'them', 'Two.'), interrupted, { ...line(40, 'me', 'Read back then.'), backfill: true }, { ...line(55, 'them', 'Filled in then.'), filled: true }];
  const call = cutOff(events, { status: 'processing' });
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), stored_lines: { status: 'read', lines: 1 }, transcript_head: { lines: 1 } }));
  const model = buildReview(loadMeeting(call.dir));
  assert.deepEqual(model.lines.map((l) => l.text), ['Two.', 'Read back then.', 'Filled in then.']);
  F.step('rename', { ...jobOf(call.id), title: 'Mine', titleRevision: 'r', pageEdit: 'p' });
  F.step('autoTitle', { ...jobOf(call.id), title: 'Price', was: 'Mine', wasSource: 'given', titleRevision: 's' });
  assert.match(call.text('transcript.md'), /Two\.[^]*Read back then\.[^]*Filled in then\./);
  const spans = mutedSpansFrom(events, T0, T0 + 60_000);
  assert.deepEqual(spans, [], 'no made-up mute for the recording\'s clock');
});

test('A crash while still paused after a sleep: the call ends at the pause, without the sleep', () => {
  const call = cutOff([line(20, 'them', 'Two.'), { t: 'paused', ts: T0 + 30_000 }, { t: 'slept_in_pause', ts: T0 + 330_000, from: T0 + 40_000, to: T0 + 330_000 }]);
  const { info } = F.step('recover', { ...jobOf(call.id), ...page });
  assert.equal(info.duration_sec, 30);
  assert.equal(Date.parse(info.ended_at), T0 + 30_000);
});

test('A quiet line is shown nowhere and changes neither the length nor the numbers of a call', () => {
  const quiet = { t: 'quiet', ts: T0 + 45_000 }, call = cutOff([line(20, 'them', 'Two.'), quiet]);
  const { info } = F.step('recover', { ...jobOf(call.id), ...page });
  assert.equal(info.duration_sec, 21, 'as without it');
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...call.read(), stored_lines: { status: 'pending' } }));
  stored(call, [back(40, 'While the live transcript was away.'), back(50, 'After it.')]);
  assert.deepEqual(texts(call), ['Two.', 'While the live transcript was away.'], 'what it proves');
  for (const [where, text] of Object.entries(shown(call.dir))) if (where !== 'log') assert.doesNotMatch(text, /"quiet"|\bquiet\b.{0,20}17/, where);
});
