'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../lib/paths');
const D = require('../lib/app-data');
const { summaryBodyHash } = require('../lib/summary-ai');
const root = P.meetingsRoot();
const id = '2026-12-09-0900-design';
const dir = P.meetingDir('', id);
const info = { meeting_id: id, title: 'Design <script>', started_at: '2026-12-09T09:00:00Z', ended_at: '2026-12-09T09:01:00Z', duration_sec: 45, status: 'ended', collection_id: 'c123', capture_session_id: 'session123', rtstreams: { me: 'm123', them: 't123' }, export: { status: 'pending', delivery: { percent: 42 } } };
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
test('action item ticks are kept in the call’s folder, only for items of its own summary', () => {
  const markdown = '# Call\n\n## Overview\nShip it.\n';
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  const items = [{ text: 'Dan sends the deck', at: 3 }, { text: 'Priya books the room', at: 9 }];
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ status: 'ready', markdown_hash: summaryBodyHash(markdown), summary: { overview: [{ text: 'Ship it.', at: 1 }], actionItems: items } }));
  const file = path.join(dir, 'actions.json');
  assert.deepEqual(D.callDetail('', id).ticks, []);
  assert.deepEqual(D.setTick('', id, 'Dan sends the deck', true), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { done: ['Dan sends the deck'] });
  assert.deepEqual(D.callDetail('', id).ticks, ['Dan sends the deck'], 'the page reads it back');
  D.setTick('', id, 'Priya books the room', true);
  D.setTick('', id, 'Dan sends the deck', false);
  assert.deepEqual(D.callDetail('', id).ticks, ['Priya books the room']);
  // Only a real item of this call, with a real yes or no; never another folder.
  assert.equal(D.setTick('', id, 'Not in the summary', true).ok, false);
  for (const [call, item, done] of [[id, 42, true], [id, 'Priya books the room', 'yes'], ['../secrets', 'Priya books the room', true], [null, 'x', true]]) assert.equal(D.setTick('', call, item, done).ok, false);
  // A summary written again keeps ticks only for the items it still has; a hand-edited one has none.
  fs.writeFileSync(file, JSON.stringify({ done: ['Priya books the room', 'An item from before', 7] }));
  assert.deepEqual(D.callDetail('', id).ticks, ['Priya books the room']);
  fs.writeFileSync(path.join(dir, 'summary.md'), '# Call\n\nMy own notes.\n');
  assert.deepEqual(D.callDetail('', id).ticks, []);
  fs.rmSync(file); fs.rmSync(path.join(dir, 'summary.md')); fs.rmSync(path.join(dir, 'summary.json'));
});
test('seek rejects nonnumeric, nonfinite and out-of-recording offsets', () => {
  for (const at of [-1, Infinity, NaN, '2', null, 60, {}]) assert.equal(D.seekTime(at, 60), null);
  assert.equal(D.seekTime(0, 60), 0);
  assert.equal(D.seekTime(59.5, 60), 59.5);
  assert.equal(D.seekTime(1, 0), null);
});
test('player fallback accepts supported legacy HTTPS links, not arbitrary sites or credentials', () => {
  for (const url of ['https://console.videodb.io/player?url=legacy', 'https://player.videodb.io/watch?v=abc']) assert.equal(D.playerLink(url), url);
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

test('the reader wraps streams in the trusted player and leaves other player links external', () => {
  const key = '2026-12-09-1200-stream', folder = P.meetingDir('', key);
  fs.mkdirSync(folder);
  const stream = 'https://media.example/path/index.m3u8?part=2&signature=a%2Bb';
  const encoded = encodeURIComponent(stream);
  const consoleLink = 'https://console.videodb.io/player?url=' + encoded;
  const watch = 'https://player.videodb.io/watch?v=' + encoded;
  const detail = (player_url, stream_url) => {
    fs.writeFileSync(path.join(folder, 'info.json'), JSON.stringify({ ...info, meeting_id: key, export: { status: 'ready', player_url, stream_url } }));
    return D.callDetail('', key);
  };
  for (const model of [detail(consoleLink), detail(watch), detail(null, stream)]) {
    assert.equal(model.recording.status, 'ready');
    assert.ok([consoleLink, watch].includes(model.recording.playerUrl));
    assert.equal(model.embed, 'https://player.videodb.io/embed?v=' + encoded);
  }
  const opaque = detail(null, 'https://media.example/stream');
  assert.equal(opaque.embed, null);
  assert.equal(opaque.recording.playerUrl, 'https://console.videodb.io/player?url=https%3A%2F%2Fmedia.example%2Fstream');
  assert.equal(detail(null, 'http://media.example/stream').recording.playerUrl, null);
  const other = 'https://player.videodb.io/watch?v=unsupported.value';
  assert.equal(detail(other).recording.playerUrl, other);
  for (const url of [other, 'https://example.com/watch?v=abcd', 'https://user@player.videodb.io/watch?v=abcd',
    'https://console.videodb.io/player?url=http://example.com/a.m3u8']) assert.equal(detail(url).embed, null);
});
