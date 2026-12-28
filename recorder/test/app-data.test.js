'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../lib/paths');
const D = require('../lib/app-data');
const { CallWrites } = require('../lib/call-writes');
const { summaryBodyHash } = require('../lib/summary-ai');
const { holdReads } = require('./held-file');
const root = P.meetingsRoot();
const id = '2026-12-09-0900-design';
const dir = P.meetingDir('', id);
const { RUN } = require('../lib/progress-display');
const info = { meeting_id: id, title: 'Design <script>', started_at: '2026-12-09T09:00:00Z', ended_at: '2026-12-09T09:01:00Z', duration_sec: 45, status: 'ended', collection_id: 'c123', capture_session_id: 'session123', rtstreams: { me: 'm123', them: 't123' }, export: { status: 'pending', delivery: { run: RUN, state: 'sending', percent: 42 } } };
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(info));
fs.writeFileSync(path.join(dir, 'events.jsonl'), '');

test('list shows saved call facts, real progress and pause-adjusted duration', async () => {
  assert.deepEqual((await D.listCalls('')).find(c => c.id === id), { id, title: info.title, startedAt: Date.parse(info.started_at), durationSec: 45, state: 'processing', percent: 42, people: [], app: null });
});
test('unknown calls, path traversal and symlink folders cannot become app models', () => {
  for (const value of ['../secrets', '/etc', null, {}, '2026-12-09-0900-missing']) {
    assert.equal(D.callDir('', value), null);
    assert.equal(D.callDetail('', value).ok, false);
    assert.equal(D.askTarget('', value), null);
  }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-outside-'));
  const linked = '2026-12-09-1000-linked';
  fs.symlinkSync(outside, path.join(root, linked), 'dir');
  assert.equal(D.callDir('', linked), null);
  fs.rmSync(path.join(root, linked)); fs.rmSync(outside, { recursive: true });
});
test('selected-call Ask uses the selected session and refuses an unidentified call', () => {
  assert.equal(D.askTarget('', id).sessionId, 'session123');
  const other = '2026-12-09-1100-other'; const otherDir = P.meetingDir('', other);
  fs.mkdirSync(otherDir); fs.writeFileSync(path.join(otherDir, 'info.json'), JSON.stringify({ ...info, capture_session_id: null }));
  assert.equal(D.askTarget('', other), null);
});
test('structured summary is used only while the written summary still matches', () => {
  const markdown = '# Call\n\n## Overview\nAn agreed decision.\n';
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ status: 'ready', markdown_hash: summaryBodyHash(markdown), summary: { overview: [{ text: 'An agreed decision.', at: 1, quote: 'We agreed.' }] } }));
  const ready = D.callDetail('', id);
  assert.equal(ready.summaryData.status, 'ready');
  assert.equal('dir' in ready, false);
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown.replace('An agreed decision.', 'My correction.'));
  assert.equal(D.callDetail('', id).summaryData.reason, 'existing');
  assert.match(D.callDetail('', id).summary, /My correction/);
});
test('Copy summary copies summary.md as Markdown without its export line, and nothing while it has no summary', () => {
  const file = path.join(dir, 'summary.md');
  fs.writeFileSync(file, '# Call\n\n## Overview\n\n*Not written yet. Ask for a recap of this meeting and it will be filled in here.*\n\n---\n*Exported on 2026-12-09T09:02:00.000Z*\n');
  assert.equal(D.summaryMarkdown('', id), null, 'the placeholder is not a summary');
  fs.writeFileSync(file, '# Call\n\n## Overview\n\nWe ship the small version. (00:04)\n\n## Action Items\n\n- [ ] Dan sends the deck (01:10)\n\n---\n*Exported on 2026-12-09T09:02:00.000Z*\n');
  assert.equal(D.summaryMarkdown('', id), '# Call\n\n## Overview\n\nWe ship the small version. (00:04)\n\n## Action Items\n\n- [ ] Dan sends the deck (01:10)\n');
  fs.writeFileSync(file, 'My own notes, no headings.');
  assert.equal(D.summaryMarkdown('', id), 'My own notes, no headings.\n', 'a summary a person wrote is copied as it is');
  for (const value of ['../secrets', null, '2026-12-09-0900-missing']) assert.equal(D.summaryMarkdown('', value), null);
  fs.rmSync(file);
  assert.equal(D.summaryMarkdown('', id), null);
});
const writes = new CallWrites({ dataDir: '', log() {}, inline: true });
const setTick = (...click) => D.setTick(...click, (name, job) => writes.run(name, job, { waitMs: 100 }));
test('action item ticks are kept in the call’s folder, only for items of its own summary', async () => {
  const markdown = '# Call\n\n## Overview\nShip it.\n';
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  const items = [{ text: 'Dan sends the deck', at: 3 }, { text: 'Priya books the room', at: 9 }];
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ status: 'ready', markdown_hash: summaryBodyHash(markdown), summary: { overview: [{ text: 'Ship it.', at: 1 }], actionItems: items } }));
  const file = path.join(dir, 'actions.json');
  assert.deepEqual(D.callDetail('', id).ticks, []);
  assert.deepEqual(await setTick('', id, 'Dan sends the deck', true), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { done: ['Dan sends the deck'] });
  assert.deepEqual(D.callDetail('', id).ticks, ['Dan sends the deck'], 'the page reads it back');
  await setTick('', id, 'Priya books the room', true);
  await setTick('', id, 'Dan sends the deck', false);
  assert.deepEqual(D.callDetail('', id).ticks, ['Priya books the room']);
  // Only a real item of this call, with a real yes or no; never another folder.
  assert.equal((await setTick('', id, 'Not in the summary', true)).ok, false);
  for (const [call, item, done] of [[id, 42, true], [id, 'Priya books the room', 'yes'], ['../secrets', 'Priya books the room', true], [null, 'x', true]]) assert.equal((await setTick('', call, item, done)).ok, false);
  // A summary written again keeps ticks only for the items it still has; a hand-edited one has none.
  fs.writeFileSync(file, JSON.stringify({ done: ['Priya books the room', 'An item from before', 7] }));
  assert.deepEqual(D.callDetail('', id).ticks, ['Priya books the room']);
  fs.writeFileSync(path.join(dir, 'summary.md'), '# Call\n\nMy own notes.\n');
  assert.deepEqual(D.callDetail('', id).ticks, []);
  fs.rmSync(file); fs.rmSync(path.join(dir, 'summary.md')); fs.rmSync(path.join(dir, 'summary.json'));
});
test('a tick never erases the others while another program holds the file', async (t) => {
  const markdown = '# Call\n\n## Overview\nShip it.\n';
  const texts = ['one', 'two', 'three'];
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ status: 'ready', markdown_hash: summaryBodyHash(markdown), summary: { overview: [{ text: 'Ship it.', at: 1 }], actionItems: texts.map((text) => ({ text, at: 1 })) } }));
  const file = path.join(dir, 'actions.json');
  const read = fs.readFileSync;
  const saved = () => JSON.parse(read(file, 'utf8')).done;
  fs.writeFileSync(file, JSON.stringify({ done: ['one', 'two'] }));
  assert.deepEqual(D.callDetail('', id).ticks, ['one', 'two']);
  // Held for a moment: it is read again, and all are kept.
  let hold = holdReads(t, file, { times: 2 });
  assert.deepEqual(await setTick('', id, 'three', true), { ok: true });
  assert.equal(hold.refused(), 2);
  assert.deepEqual(saved(), ['one', 'two', 'three']);
  // Held longer: not saved, said so, and the file is as it was. Unticking too.
  const before = read(file, 'utf8');
  hold = holdReads(t, file, { code: 'UNKNOWN' }); // as Windows says at times
  assert.deepEqual(await setTick('', id, 'three', false), { ok: false });
  assert.equal(hold.refused(), 1, 'an error that repeating rarely mends: said at once');
  hold.release();
  hold = holdReads(t, file);
  assert.deepEqual(await setTick('', id, 'three', false), { ok: false });
  assert.equal(read(file, 'utf8'), before);
  // The page keeps the ticks it last showed, and reads the file again once it is free, though it hasn't changed.
  assert.deepEqual(D.callDetail('', id).ticks, ['one', 'two']);
  hold.release();
  assert.deepEqual(D.callDetail('', id).ticks, ['one', 'two', 'three']);
  // A held summary isn't one without that item.
  hold = holdReads(t, path.join(dir, 'summary.json'));
  assert.deepEqual(await setTick('', id, 'one', false), { ok: false });
  hold.release();
  // A damaged file still counts as none ticked.
  fs.writeFileSync(file, '{"done": ["on');
  assert.deepEqual(await setTick('', id, 'two', true), { ok: true });
  assert.deepEqual(saved(), ['two']);
  for (const name of ['actions.json', 'summary.md', 'summary.json']) fs.rmSync(path.join(dir, name));
});
test('seek rejects nonnumeric, nonfinite and out-of-recording offsets', () => {
  for (const at of [-1, Infinity, NaN, '2', null, 60, {}]) assert.equal(D.seekTime(at, 60), null);
  assert.equal(D.seekTime(0, 60), 0);
  assert.equal(D.seekTime(59.5, 60), 59.5);
  assert.equal(D.seekTime(1, 0), null);
});
test('player fallback accepts supported legacy HTTPS links, not arbitrary sites or credentials', () => {
  for (const url of ['https://console.videodb.io/player?url=legacy', 'https://player.videodb.io/watch?v=abc']) assert.equal(D.playerLink(url), url);
  for (const url of [
    'https://console.videodb.io/settings', 'https://console.videodb.io/settings?url=legacy',
    'https://console.videodb.io/player', 'https://console.videodb.io/player?url=',
    'https://console.videodb.io/player?url=javascript:alert(1)', 'https://player.videodb.io/watch?url=file',
    'https://player.videodb.io/watch?v=one&v=two', 'https://player.videodb.io/embed?v=../other',
  ]) assert.equal(D.playerLink(url), null);
  for (const url of ['https://evil.example/watch?v=abc', 'file:///tmp/test', 'javascript:alert(1)', 'https://user:pass@player.videodb.io/watch?v=abc']) assert.equal(D.playerLink(url), null);
});
test('the Calls list reads asynchronously, and rereads a call only when its files change', async () => {
  const read = fs.promises.readFile; let reads = 0;
  fs.promises.readFile = (...args) => { reads++; return read(...args); };
  try {
    fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ t: 'speaker', who: 'p1', name: 'Taylor', by: 'you' }));
    assert.ok((await D.listCalls('')).find(c => c.id === id).people.includes('Taylor'));
    const before = reads; await D.listCalls(''); assert.equal(reads, before, 'nothing reread when nothing changed');
    await new Promise((r) => setTimeout(r, 15));
    fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ t: 'speaker', who: 'p1', name: 'Jordan', by: 'you' }));
    assert.ok((await D.listCalls('')).find(c => c.id === id).people.includes('Jordan'));
  } finally { fs.promises.readFile = read; }
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the list row shows a number only from this run\'s live sending: never an earlier run\'s, never after upload', async (t) => {
  const { RUN } = require('../lib/progress-display');
  const row = async (delivery) => {
    fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ ...info, export: { status: 'pending', delivery }, note: Math.random() }));
    return (await D.listCalls('')).find((c) => c.id === id).percent;
  };
  t.after(() => fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(info)));
  assert.equal(await row({ run: RUN, state: 'sending', percent: 42 }), 42, 'sending now: the number');
  assert.equal(await row({ run: 'an-earlier-run', state: 'sending', percent: 42 }), null, 'quit at 42% and relaunched: none until a fresh update');
  assert.equal(await row({ run: RUN, state: 'sending', percent: 70, uploaded: true }), null, 'uploaded: none');
  assert.equal(await row({ run: RUN, state: 'sending', percent: 99.6 }), null, 'never a rounded 100');
  // The exact state the hidden check found after a relaunch (12 of 12 looks showed "Processing 73%"): none now.
  assert.equal(await row({ state: 'sending', percent: 73 }), null);
});
