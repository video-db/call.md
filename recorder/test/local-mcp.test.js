'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { useMeetingsDir } = require('./helpers');
const { startControlServer, unknownEndpoint } = require('../lib/control');
const LM = require('../lib/local-mcp');

const ID = '2026-12-01-1030-pricing-review';
const OTHER = '2026-12-02-0900-hiring-sync';
const STREAM = 'https://cdn.example.net/hls/abc/index.m3u8';
const SECRETS = ['coll-SECRET-1', 'cs-SECRET-2', 'rts-SECRET-3', 'vid-SECRET-4', 'https://console.videodb.io/player/abc', 'priya@example.com'];

/** A meeting folder with ids, a link and an address in the places they really are. */
function makeMeeting(root, id = ID, { lines = 3, started = Date.parse('2026-12-01T10:30:00Z') } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ title: 'Pricing review', started_at: new Date(started).toISOString(), duration_sec: 1800, collection_id: SECRETS[0], capture_session_id: SECRETS[1], rtstreams: { mic: SECRETS[2] }, video_id: SECRETS[3], player_url: SECRETS[4], export: { stream_url: `${STREAM}?token=t0k`, shared_page: { url: 'https://console.videodb.io/artifact/a1' } } }));
  const events = [];
  for (let i = 0; i < lines; i++) events.push({ t: 'transcript', src: i % 2 ? 'them' : 'me', text: `line ${i}`, start: started + i * 1000, end: started + i * 1000 + 900, ts: started + i * 1000 });
  events.push({ t: 'ended', ts: started + 1800 * 1000, duration_sec: 1800 });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'summary.md'), [
    '# Pricing review', '', '**Date:** 1 December 2026', `**Attendees:** Priya (${SECRETS[5]})`, `**Recording:** [Watch the recording](${SECRETS[4]})`,
    '', '## Overview', '', 'We agreed the new price. See [the doc](https://docs.example.com/x) and www.example.com/y.', '', '## Decisions', '', '- Ship in January',
  ].join('\n'));
  return dir;
}

function clock(start = Date.parse('2026-12-21T09:00:00Z')) {
  let t = start;
  const now = () => t;
  now.add = (ms) => (t += ms);
  return now;
}

function noLeaks(value) {
  const s = JSON.stringify(value);
  for (const secret of SECRETS) assert.ok(!s.includes(secret), `leaked ${secret}`);
  assert.ok(!/videodb\.io/i.test(s), 'no VideoDB address');
  assert.ok(!s.includes(STREAM), 'no stream link');
  const tmp = require('os').tmpdir();
  assert.ok(!s.includes(tmp) && !s.includes(fs.realpathSync(tmp)) && !s.includes('events.jsonl') && !s.includes('.md"'), 'no paths');
  assert.ok(!s.includes(ID), 'no meeting id');
}

// ---------------------------------------------------------------- pin

test('each assistant\'s grant: 15 minutes on its own timer, one call each, and only for that assistant', () => {
  const now = clock();
  const pin = LM.createPin({ now });
  assert.equal(pin.get('claude'), null);
  assert.equal(pin.set('../etc', 'claude'), false, 'only a meeting id');
  assert.equal(pin.set(ID, 'someone'), false, 'only an assistant Call.md knows');
  assert.equal(pin.set(ID, 'claude'), true);
  assert.equal(pin.get('codex'), null, 'Claude\'s grant is not Codex\'s');
  now.add(5 * 60_000);
  pin.set(ID, 'codex');
  now.add(LM.PIN_MS - 5 * 60_000 - 1);
  assert.equal(pin.get('claude'), ID);
  now.add(1);
  assert.equal(pin.get('claude'), null, 'Claude\'s ends at its 15 minutes');
  assert.equal(pin.get('codex'), ID, 'Codex\'s runs on its own timer');
  assert.deepEqual(Object.keys(pin.held()), ['codex']);
  pin.set(OTHER, 'codex');
  assert.equal(pin.get('codex'), OTHER, 'one call at a time for each');
  pin.revoke('codex');
  assert.equal(pin.get('codex'), null, 'turned off: its grant is gone');
});

test('tokens: one per assistant, saved only where this account can read, revoked for good; a request is whose token it carries', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callmd-tokens-'));
  const file = path.join(dir, 'local-mcp.json');
  const t = LM.createTokens({ file });
  const claude = t.issue('claude');
  assert.match(claude, /^[0-9a-f]{48}$/);
  assert.equal(t.issue('claude'), claude, 'the same token until it is revoked');
  const codex = t.issue('codex');
  assert.notEqual(codex, claude);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(t.who(claude), 'claude');
  assert.equal(t.who(codex), 'codex');
  for (const bad of [undefined, '', 'claude', claude.toUpperCase(), `${claude}0`, codex.replace(/.$/, (c) => (c === '0' ? '1' : '0'))]) assert.equal(t.who(bad), null, String(bad));
  t.revoke('claude');
  assert.equal(t.who(claude), null);
  assert.notEqual(t.issue('claude'), claude, 'a new one after Turn off');
  assert.throws(() => LM.createTokens({ file, write: () => {} }).issue('codex') && LM.createTokens({ file, write: () => {} }).revoke('codex'), /not saved/, 'a save that didn\'t happen is never reported as done');
});

// ---------------------------------------------------------------- data scope

test('call_context returns title, time, summary and transcript text, never ids, paths, links or addresses', () => {
  const root = useMeetingsDir();
  makeMeeting(root);
  const r = LM.callContext(ID);
  assert.equal(r.ok, true);
  assert.equal(r.title, 'Pricing review');
  assert.equal(r.start, '2026-12-01T10:30:00.000Z');
  assert.equal(r.end, '2026-12-01T11:00:00.000Z');
  assert.match(r.summary, /We agreed the new price\. See \[the doc\]\(https:\/\/docs\.example\.com\/x\) and www\.example\.com\/y\./, 'other links stay as written');
  assert.match(r.summary, /Ship in January/);
  assert.ok(!/Recording/.test(r.summary));
  assert.deepEqual(r.transcript.lines, ['[00:00] You: line 0', '[00:01] Them: line 1', '[00:02] You: line 2']);
  assert.deepEqual(Object.keys(r).sort(), ['end', 'ok', 'start', 'summary', 'title', 'transcript']);
  noLeaks(r);
});

test('the call\'s own links never come back, in the title, summary or transcript; what people said otherwise does', () => {
  const root = useMeetingsDir();
  const dir = makeMeeting(root);
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'));
  info.title = 'Review https://player.videodb.io/watch/v1 today';
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(info));
  const started = Date.parse(info.started_at);
  const said = [
    `the stream is ${STREAM}?token=t0k, ok`,
    'the page is console.videodb.io/artifact/a1.',
    'see https://acme.example.com/pricing for the numbers',
    `[watch](https://stream.videodb.io/x/y.m3u8) or [docs](https://docs.example.com/z)`,
  ];
  fs.appendFileSync(path.join(dir, 'events.jsonl'), said.map((text, i) => JSON.stringify({ t: 'transcript', src: 'them', text, start: started + (10 + i) * 1000, end: started + (10 + i) * 1000 + 900 })).join('\n') + '\n');
  fs.appendFileSync(path.join(dir, 'summary.md'), '\n- Shared https://console.videodb.io/artifact/a1 and <https://player.videodb.io/p/2>\n');
  const r = LM.callContext(ID);
  noLeaks(r);
  assert.equal(r.title, 'Review  today');
  const lines = r.transcript.lines.slice(3);
  assert.deepEqual(lines, ['[00:10] Them: the stream is , ok', '[00:11] Them: the page is .', '[00:12] Them: see https://acme.example.com/pricing for the numbers', '[00:13] Them: watch or [docs](https://docs.example.com/z)']);
  assert.match(r.summary, /- Shared  and <>/);
});

test('fail closed: when info.json can\'t be read or checked, nothing of the call comes back, never unscrubbed text', () => {
  const root = useMeetingsDir();
  const dir = makeMeeting(root);
  fs.appendFileSync(path.join(dir, 'summary.md'), `\n- Stream: ${STREAM}?token=t0k\n`);
  const good = fs.readFileSync(path.join(dir, 'info.json'), 'utf8');
  const tooDeep = (() => { let v = { stream_url: STREAM }; for (let i = 0; i < LM.MAX_DEPTH + 2; i++) v = { d: v }; return JSON.stringify({ title: 'Pricing review', x: v }); })();
  for (const [name, write] of [
    ['missing', () => fs.rmSync(path.join(dir, 'info.json'))],
    ['empty (busy or half written)', () => fs.writeFileSync(path.join(dir, 'info.json'), '')],
    ['not JSON', () => fs.writeFileSync(path.join(dir, 'info.json'), good.slice(0, 40))],
    ['not an object', () => fs.writeFileSync(path.join(dir, 'info.json'), '["x"]')],
    ['nested past the limit', () => fs.writeFileSync(path.join(dir, 'info.json'), tooDeep)],
  ]) {
    write();
    const r = LM.callContext(ID);
    assert.deepEqual(r, { ok: false, message: LM.NOT_NOW }, name);
    fs.writeFileSync(path.join(dir, 'info.json'), good);
  }
  assert.equal(LM.callContext(ID).ok, true);
  noLeaks(LM.callContext(ID));
});

test('the call\'s own links are matched however their host is spelled, wherever info.json keeps them', () => {
  const root = useMeetingsDir();
  const dir = makeMeeting(root);
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'));
  // Seven levels down, and a host with non-ASCII letters (kept as written in info.json, said in its punycode form).
  let deep = { url: 'https://media.example.org/r/7/clip.mp4?sig=s3cr3t' };
  for (let i = 0; i < 7; i++) deep = { inner: deep };
  info.deep = deep;
  info.mirror = 'https://bücher.example/v/1.m3u8?sig=s3cr3t';
  // Fifty levels down, a host with non-ASCII letters; and a known address at a host's root.
  let deeper = { url: 'https://bücher.example/v/2.m3u8?sig=s3cr3t' };
  for (let i = 0; i < 50; i++) deeper = { inner: deeper };
  info.deeper = deeper;
  info.root = 'https://media.example/?sig=s3cr3t';
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(info));
  const started = Date.parse(info.started_at);
  const said = [
    'HTTPS://CDN.EXAMPLE.NET/hls/abc/index.m3u8?token=t0k',
    'https://cdn.example.net./hls/abc/index.m3u8?token=t0k',
    'cdn.example.net/hls/abc/index.m3u8?token=t0k',
    'https://media.example.org/r/7/clip.mp4?sig=s3cr3t',
    'https://xn--bcher-kva.example/v/1.m3u8?sig=s3cr3t',
    'https://PLAYER.VIDEODB.IO./watch/1',
    'bücher.example/v/2.m3u8?sig=s3cr3t',
    'MEDIA.EXAMPLE./?sig=s3cr3t',
    'player.videodb.io:443/watch/1?sig=s3cr3t',
    'https://acme.example.com/pricing',
  ];
  fs.appendFileSync(path.join(dir, 'events.jsonl'), said.map((text, i) => JSON.stringify({ t: 'transcript', src: 'them', text: `see ${text} now`, start: started + (10 + i) * 1000, end: started + (10 + i) * 1000 + 900 })).join('\n') + '\n');
  const r = LM.callContext(ID, { fields: ['transcript'] });
  const lines = r.transcript.lines.slice(3).map((l) => l.replace(/^\[\d\d:\d\d\] Them: /, ''));
  assert.deepEqual(lines, [...Array(9).fill('see  now'), 'see https://acme.example.com/pricing now'], 'each address goes whole: no port, path or ?sig= left over');
  assert.ok(!JSON.stringify(r).includes('s3cr3t') && !JSON.stringify(r).includes('t0k'));
});

test('dotted words stay; only real addresses and address fields are the call\'s own, compared in NFC with combining marks', () => {
  const root = useMeetingsDir();
  const dir = makeMeeting(root);
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'));
  info.title = 'Call.md 2.3.0 review of README.md';
  info.mirror_url = 'player.example.net/v/9?sig=s3cr3t'; // a field named for an address: its value, even without a scheme
  info.note = 'see https://bücher.example/v/3.m3u8?sig=s3cr3t';
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(info));
  const started = Date.parse(info.started_at);
  const said = ['Call.md 2.3.0 review of README.md, file.txt and notes.txt', 'player.example.net/v/9?sig=s3cr3t', 'bu\u0308cher.example/v/3.m3u8?sig=s3cr3t', 'https://bu\u0308cher.example/v/3.m3u8?sig=s3cr3t.', 'Zu\u0308rich stays as written'];
  fs.appendFileSync(path.join(dir, 'events.jsonl'), said.map((text, i) => JSON.stringify({ t: 'transcript', src: 'them', text, start: started + (20 + i) * 1000, end: started + (20 + i) * 1000 + 900 })).join('\n') + '\n');
  const r = LM.callContext(ID, { fields: ['title', 'transcript'] });
  assert.equal(r.title, 'Call.md 2.3.0 review of README.md', 'a title with dotted words is never taken for links');
  assert.deepEqual(r.transcript.lines.slice(3).map((l) => l.replace(/^\[\d\d:\d\d\] Them: /, '')), ['Call.md 2.3.0 review of README.md, file.txt and notes.txt', '', '', '.', 'Zu\u0308rich stays as written'], 'only the call\'s own address goes; the text around it keeps its own form');
  assert.ok(!JSON.stringify(r).includes('s3cr3t'));
});

test('address fields are named in snake_case or camelCase; their bare values go, dotted prose stays', () => {
  for (const k of ['url', 'stream_url', 'playerUrl', 'recordingURI', 'shareLink', 'streamUrls', 'streamURLs', 'recordingURIs', 'pageHREFs', 'stream_URLs', 'share_links', 'pageHREF']) assert.equal(LM.isUrlField(k), true, k);
  for (const k of ['unlink', 'title', 'curl', 'urlish', 'description']) assert.equal(LM.isUrlField(k), false, k);
  const root = useMeetingsDir();
  const dir = makeMeeting(root);
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'));
  Object.assign(info, { title: 'Call.md 2.3.0 review of README.md', playerUrl: 'media.example/p/1?sig=s3cr3t', recordingURI: 'media.example/r/2?sig=s3cr3t', shareLink: 'media.example/s/3?sig=s3cr3t', streamURLs: ['media.example/u/4?sig=s3cr3t'], recordingURIs: ['media.example/u/5?sig=s3cr3t'], pageHREFs: ['media.example/u/6?sig=s3cr3t'], stream_URLs: ['media.example/u/7?sig=s3cr3t'] });
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(info));
  const started = Date.parse(info.started_at);
  const said = ['media.example/p/1?sig=s3cr3t', 'media.example/r/2?sig=s3cr3t', 'media.example/s/3?sig=s3cr3t', 'media.example/u/4?sig=s3cr3t', 'media.example/u/5?sig=s3cr3t', 'media.example/u/6?sig=s3cr3t', 'media.example/u/7?sig=s3cr3t', 'Call.md 2.3.0 review of README.md and file.txt'];
  fs.appendFileSync(path.join(dir, 'events.jsonl'), said.map((text, i) => JSON.stringify({ t: 'transcript', src: 'them', text, start: started + (30 + i) * 1000, end: started + (30 + i) * 1000 + 900 })).join('\n') + '\n');
  const r = LM.callContext(ID, { fields: ['title', 'transcript'] });
  assert.equal(r.title, 'Call.md 2.3.0 review of README.md');
  assert.deepEqual(r.transcript.lines.slice(3).map((l) => l.replace(/^\[\d\d:\d\d\] Them: /, '')), [...Array(7).fill(''), 'Call.md 2.3.0 review of README.md and file.txt']);
});

test('a file Call.md must read before changing it: missing is empty, anything else stops the change', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callmd-tokens-'));
  const file = path.join(dir, 'local-mcp.json');
  assert.equal(LM.readJsonStrict(file), null);
  fs.writeFileSync(file, '{"claude": "' + 'a'.repeat(48) + '",');
  assert.throws(() => LM.readJsonStrict(file));
  const t = LM.createTokens({ file });
  assert.throws(() => t.issue('codex'), 'a half-written file is never written over');
  assert.throws(() => t.revoke('claude'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"claude": "' + 'a'.repeat(48) + '",');
  assert.equal(t.who('a'.repeat(48)), null, 'and it grants nothing');
  assert.throws(() => t.current('claude'), 'a strict read says so, so a change can stop before it starts');
  assert.equal(t.get('claude'), null, 'get() alone can\'t tell unreadable from missing');
  fs.rmSync(file);
  fs.mkdirSync(file); // a folder where the file should be: not ENOENT
  assert.throws(() => LM.createTokens({ file }).issue('claude'));
});

test('save_upcoming_meetings changes nothing when the meeting list can\'t be read', async (t) => {
  const tokens = LM.createTokens({ file: path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'callmd-tokens-')), 'local-mcp.json') });
  let wrote = 0;
  const s = await startControlServer(LM.routes({ identify: (x) => tokens.who(x), notFound: (k) => { throw unknownEndpoint(k); }, pin: LM.createPin(), checks: LM.createChecks(), readUpcoming: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }, writeUpcoming: () => wrote++ }));
  s.tok = { claude: tokens.issue('claude') };
  t.after(() => s.server.close());
  const start = new Date(Date.now() + 3600_000).toISOString();
  const end = new Date(Date.now() + 5400_000).toISOString();
  const r = await call(s, '/mcp/upcoming', { events: [{ id: 'x', title: 'Design', start, end }] });
  assert.equal(r.body.ok, false);
  assert.equal(wrote, 0);
});

test('call_context gives only the fields asked for, and pages a long transcript', () => {
  const root = useMeetingsDir();
  makeMeeting(root, ID, { lines: LM.PAGE_LINES + 5 });
  assert.deepEqual(Object.keys(LM.callContext(ID, { fields: ['title'] })), ['ok', 'title']);
  assert.equal(LM.callContext(ID, { fields: ['audio'] }).ok, false);
  const first = LM.callContext(ID, { fields: ['transcript'] });
  assert.equal(first.transcript.lines.length, LM.PAGE_LINES);
  assert.equal(first.transcript.next_cursor, String(LM.PAGE_LINES));
  const second = LM.callContext(ID, { fields: ['transcript'], cursor: first.transcript.next_cursor });
  assert.equal(second.transcript.lines.length, 5);
  assert.equal(second.transcript.next_cursor, null);
  assert.equal(LM.callContext(ID, { cursor: '../1' }).ok, false);
});

test('call_context never reads through a link, and a call that is gone asks for a choice', { skip: process.platform === 'win32' && 'links need privileges on Windows' }, () => {
  const root = useMeetingsDir();
  const dir = makeMeeting(root);
  const outside = path.join(root, 'outside.md');
  fs.writeFileSync(outside, 'NOT THE SUMMARY');
  fs.rmSync(path.join(dir, 'summary.md'));
  fs.symlinkSync(outside, path.join(dir, 'summary.md'));
  assert.equal(LM.callContext(ID).summary, null);
  assert.equal(LM.callContext(OTHER).message, LM.CHOOSE_A_CALL);
});

// ---------------------------------------------------------------- check

test('a check challenge works once, within 5 minutes', () => {
  const now = clock();
  const checks = LM.createChecks({ now });
  const { challenge, expires_in_sec } = checks.begin();
  assert.equal(expires_in_sec, 300);
  assert.match(challenge, /^[0-9a-f]{32}$/);
  assert.equal(checks.finish('nope', 'read').ok, false);
  assert.equal(checks.finish(challenge, 'read').ok, true);
  assert.equal(checks.last().calendar, 'read');
  assert.equal(checks.finish(challenge, 'read').ok, false, 'used once');
  const late = checks.begin().challenge;
  now.add(LM.CHECK_MS);
  assert.equal(checks.finish(late, 'read').ok, false, 'expired');
});

// ---------------------------------------------------------------- upcoming

test('save_upcoming_meetings adds the next 24 hours only, keeps every listed meeting and the list\'s source', () => {
  const now = Date.parse('2026-12-21T09:00:00Z');
  const at = (h, m = 0) => new Date(now + h * 3600_000 + m * 60_000).toISOString();
  const previous = { source: 'codex', events: [{ id: 'a', title: 'Standup', start: at(1), end: at(1, 15) }] };
  const r = LM.addUpcoming(previous, [
    { id: 'a', title: 'Standup moved?', start: at(2), end: at(2, 15) }, // already listed: the scheduled read wins
    { id: 'b', title: 'Design', start: at(3), end: at(4), link: 'https://meet.example.com/x', attendees: ['x@example.com'] },
    { id: 'c', title: 'Too far', start: at(30), end: at(31) },
    { id: 'd', title: 'Over', start: at(-3), end: at(-2) },
  ], { now });
  assert.equal(r.ok, true);
  assert.equal(r.added, 1);
  assert.equal(r.left_out, 2);
  assert.equal(r.doc.source, 'codex');
  assert.deepEqual(r.doc.events.map((e) => [e.id, e.title]), [['a', 'Standup'], ['b', 'Design']]);
  assert.equal(r.doc.events[1].link, undefined, 'only id, title, start and end');
  assert.equal(r.doc.events[1].attendees, undefined);
  assert.equal(LM.addUpcoming({}, 'nope', { now }).ok, false);
});

// ---------------------------------------------------------------- routes over the control server

async function serve({ enabled = true, now = clock(Date.now()) } = {}) {
  const state = { on: enabled, upcoming: {}, off: new Set() };
  const pin = LM.createPin({ now });
  const tokens = LM.createTokens({ file: path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'callmd-tokens-')), 'local-mcp.json') });
  const tok = { claude: tokens.issue('claude'), codex: tokens.issue('codex') };
  const routes = LM.routes({
    identify: (t) => {
      const who = state.on ? tokens.who(t) : null;
      return who && !state.off.has(who) ? who : null;
    },
    notFound: (key) => {
      throw unknownEndpoint(key);
    },
    pin,
    checks: LM.createChecks({ now }),
    readUpcoming: () => state.upcoming,
    writeUpcoming: (doc) => (state.upcoming = doc),
    now,
  });
  const s = await startControlServer({ 'GET /status': () => ({ ok: true }), ...routes });
  return { ...s, state, pin, now, tokens, tok };
}

/** A request as an assistant makes it: the recorder.json bearer, and its own token (as: 'claude', 'codex' or null). */
function call(s, route, body, { token = s.token, headers = {}, as = 'claude' } = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({ ...(as && s.tok ? { assistant_token: s.tok[as] } : {}), ...(body || {}) }));
    const req = http.request({ host: '127.0.0.1', port: s.port, path: route, method: 'POST', headers: { host: `127.0.0.1:${s.port}`, ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', 'content-length': data.length, ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const ROUTES = ['/mcp/check/begin', '/mcp/check/finish', '/mcp/context', '/mcp/upcoming'];

test('every route needs the token and refuses a browser (Origin)', async (t) => {
  const s = await serve();
  t.after(() => s.server.close());
  for (const route of ROUTES) {
    assert.equal((await call(s, route, {}, { token: null })).status, 401, route);
    assert.equal((await call(s, route, {}, { token: 'f'.repeat(48) })).status, 401, route);
    assert.equal((await call(s, route, {}, { headers: { origin: 'https://evil.example' } })).status, 403, route);
  }
});

test('with local_mcp off every route answers exactly as an unknown endpoint does', async (t) => {
  const s = await serve({ enabled: false });
  t.after(() => s.server.close());
  const unknown = await call(s, '/nothing-here', {});
  for (const route of ROUTES) {
    const r = await call(s, route, { meeting: ID });
    assert.equal(r.status, 404, route);
    assert.deepEqual(r.body, { error: `unknown endpoint POST ${route}` }, route);
  }
  assert.equal(unknown.status, 404);
  assert.equal(s.pin.get('claude'), null, 'nothing was pinned while off');
});

test('on: context needs a chosen call, returns only it, and stops after 15 minutes', async (t) => {
  const root = useMeetingsDir();
  makeMeeting(root);
  makeMeeting(root, OTHER);
  const s = await serve();
  t.after(() => s.server.close());
  const none = await call(s, '/mcp/context', {});
  assert.equal(none.status, 200);
  assert.deepEqual(none.body, { ok: false, message: LM.CHOOSE_A_CALL });
  s.pin.set(ID, 'claude'); // the person's own action in the app
  const r = await call(s, '/mcp/context', {});
  assert.equal(r.body.ok, true);
  assert.equal(r.body.title, 'Pricing review');
  noLeaks(r.body);
  // No argument picks another call: the body's meeting is ignored.
  const other = await call(s, '/mcp/context', { meeting: OTHER, id: OTHER });
  assert.equal(other.status, 200);
  assert.equal(other.body.title, 'Pricing review');
  s.now.add(LM.PIN_MS);
  assert.deepEqual((await call(s, '/mcp/context', {})).body, { ok: false, message: LM.CHOOSE_A_CALL });
});

test('no route can choose or change the shared call, whatever it is sent, and there is no pin route', async (t) => {
  const root = useMeetingsDir();
  makeMeeting(root);
  makeMeeting(root, OTHER);
  const s = await serve();
  t.after(() => s.server.close());
  s.pin.set(ID, 'claude');
  for (const route of ['/mcp/pin', '/mcp/select', '/mcp/share']) assert.equal((await call(s, route, { meeting: OTHER })).status, 404, route);
  const tries = { meeting: OTHER, meeting_id: OTHER, id: OTHER, call: OTHER, pin: OTHER, challenge: OTHER, events: [], fields: ['title'] };
  for (const route of ROUTES) await call(s, route, tries);
  assert.equal(s.pin.get('claude'), ID);
  assert.equal((await call(s, '/mcp/context', { meeting: OTHER })).body.title, 'Pricing review');
  assert.ok(!/['"]POST \/mcp\/pin['"]/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'local-mcp.js'), 'utf8')));
  assert.ok(!/devPin|\/mcp\/pin/.test(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8')));
});

test('a request is from the assistant whose token it carries: no token, an unknown or a turned-off one gets 404, and each reads only its own grant', async (t) => {
  const root = useMeetingsDir();
  makeMeeting(root);
  const s = await serve();
  t.after(() => s.server.close());
  for (const route of ROUTES) {
    for (const [label, opts] of [['no token', { as: null }], ['unknown token', { as: null, body: { assistant_token: 'a'.repeat(48) } }]]) {
      const r = await call(s, route, opts.body || {}, { as: opts.as });
      assert.equal(r.status, 404, `${route}: ${label}`);
      assert.deepEqual(r.body, { error: `unknown endpoint POST ${route}` });
    }
  }
  s.pin.set(ID, 'claude');
  assert.equal((await call(s, '/mcp/context', {}, { as: 'claude' })).body.title, 'Pricing review');
  assert.deepEqual((await call(s, '/mcp/context', {}, { as: 'codex' })).body, { ok: false, message: LM.CHOOSE_A_CALL }, 'Codex can\'t read Claude\'s call');
  // A name in the body changes nothing: only the token says who is asking.
  assert.deepEqual((await call(s, '/mcp/context', { client: 'claude', assistant: 'claude' }, { as: 'codex' })).body, { ok: false, message: LM.CHOOSE_A_CALL });
  s.state.off.add('claude');
  assert.equal((await call(s, '/mcp/context', {}, { as: 'claude' })).status, 404, 'turned off: its token answers nothing');
  s.tokens.revoke('codex');
  assert.equal((await call(s, '/mcp/check/begin', {}, { as: 'codex' })).status, 404, 'a revoked token answers nothing');
});

test('on: the check and the meetings routes answer without secrets', async (t) => {
  const s = await serve();
  t.after(() => s.server.close());
  const begun = await call(s, '/mcp/check/begin', {});
  assert.deepEqual(Object.keys(begun.body).sort(), ['challenge', 'expires_in_sec']);
  assert.ok(!begun.body.challenge.includes(s.token));
  assert.equal((await call(s, '/mcp/check/finish', { challenge: begun.body.challenge, calendar_result: 'read' })).body.ok, true);
  const start = new Date(Date.now() + 3600_000).toISOString();
  const end = new Date(Date.now() + 5400_000).toISOString();
  const saved = await call(s, '/mcp/upcoming', { events: [{ id: 'x', title: 'Design', start, end }] });
  assert.deepEqual(saved.body, { ok: true, added: 1, left_out: 0 });
  assert.equal(s.state.upcoming.events.length, 1);
  for (const r of [begun, saved]) assert.ok(!JSON.stringify(r.body).includes(s.token));
});

test('the settings default keeps every desktop assistant off', () => {
  const D = require('../lib/settings').DEFAULT_SETTINGS;
  assert.deepEqual(D.local_mcp, { claude: false, codex: false });
  assert.deepEqual(D.local_mcp_reached, { claude: null, codex: null });
  assert.deepEqual(D.local_mcp_used, { claude: null, codex: null });
});

test('the routes answer only an added assistant\'s own token, and none can choose the call', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const block = main.slice(main.indexOf('function localMcpRoutes()'), main.indexOf('function routes()'));
  assert.match(block, /const who = localMcpTokens\.who\(token\);\s*return who && localMcpAdded\(\)\[who\] \? who : null;/);
  assert.match(block, /throw unknownEndpoint\(key\)/);
  assert.doesNotMatch(block, /devPin|\/mcp\/pin/);
  assert.match(main, /startControlServer\(\{ \.\.\.routes\(\), \.\.\.localMcpRoutes\(\) \}/);
});

/** Every top-level declaration of a function in main.js, in order, as text (a later one would win at run time). */
function declarations(main, name) {
  return [...main.matchAll(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'gm'))].map((m) => m[0]);
}

test('main.js declares each function once, so no later one shadows another', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const seen = {};
  for (const m of main.matchAll(/^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm)) seen[m[1]] = (seen[m[1]] || 0) + 1;
  assert.deepEqual(Object.entries(seen).filter(([, n]) => n > 1), []);
});



/**
 * Connect and the call page, run: main.js's own appAction and every declaration of what it uses for the desktop apps,
 * in a VM with the rest stood in for (a real token store in a temporary folder). A shadowing function would run
 * instead and fail these. failSettings: trySettings answers false, as when settings.json can't be written.
 */
function pageRun({ added = { claude: false, codex: false }, opens = 'app', exists = true, failSettings = false, failTokens = false, openPath = null, codex = {}, clipboardWorks = true } = {}) {
  const vm = require('vm');
  const A = require('../lib/assistants');
  const P = require('../lib/paths');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callmd-page-'));
  const mcpb = path.join(dir, 'call-md.mcpb');
  const D = require('../lib/diagnostics');
  fs.writeFileSync(mcpb, D.zip({ 'manifest.json': Buffer.from(JSON.stringify({ name: 'call-md', server: { mcp_config: { command: 'node', args: ['x'] } } })) }));
  const state = { added: { ...added }, saved: [] };
  const tokens = LM.createTokens({ file: path.join(dir, 'local-mcp.json'), ...(failTokens ? { write: () => {} } : {}) });
  const seen = { opened: [], openedPath: [], connect: [], copied: [], codex: [] };
  let board = '';
  const pin = LM.createPin();
  const context = vm.createContext({
    seen, Buffer, ui: () => {}, track: () => {}, log: () => {}, flash: () => {}, appWindow: null, P, fs: Object.create(fs), path, setTimeout, store: require('../lib/store'), Diagnostics: D,
    DATA: dir, LOCAL_MCPB: mcpb, QA_NO_BROWSER: false, recorder: { m: null },
    localMcpAdded: () => ({ ...state.added }), localMcpPin: pin, localMcpTokens: tokens, localMcp: LM, askLink: A.askLink, cleanQuestion: A.cleanQuestion,
    trySettings: (patch) => { if (failSettings) return false; state.saved.push(patch); if (patch.local_mcp) Object.assign(state.added, patch.local_mcp); return true; },
    assistantRoutes: () => ['claude', 'chatgpt'].map((id) => ({ id, name: id === 'claude' ? 'Claude' : 'ChatGPT', app: true, opens, state: 'none' })),
    appData: { callInfo: () => (exists ? { info: {} } : null), askTarget: () => ({ sessionId: 'cs-1' }) },
    askOrConnect: (assistant, opts) => seen.connect.push(`${assistant}:${opts.call && opts.call.sessionId}`),
    shell: { openExternal: (u) => (seen.opened.push(u), Promise.resolve()), openPath: (f) => (seen.openedPath.push(f), openPath ? openPath(f) : Promise.resolve('')) },
    openWeb: () => {}, IS_LINUX: false, launchProgram: () => {}, spawn: () => {},
    assistantAppPath: ({ id }) => `/Applications/${id}.app`,
    clipboard: { writeText: (t) => { seen.copied.push(t); if (clipboardWorks) board = t; else throw new Error('no clipboard'); }, readText: () => board },
    codexConnection: null,
    chatgptRestart: {
      afterAdd: () => { seen.offers = (seen.offers || 0) + 1; },
      restart: id => { seen.clicked = id; }, dismiss: id => { seen.dismissed = id; },
      clear: () => { seen.cleared = true; },
    },
  });
  const C = require('../lib/codex-mcp');
  const env = { CODEX_HOME: path.join(dir, 'codex'), CALL_MD_STANDALONE_DATA: dir };
  if (codex.add?.reason === 'other' || codex.add?.reason === 'uncertain' || codex.remove?.reason === 'other') {
    fs.mkdirSync(env.CODEX_HOME);
    fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), codex.add?.reason === 'uncertain' ? '[' : '[mcp_servers.call-md]\ncommand = "mine"\n');
  }
  context.codexConnection = C.createConnection({
    data: dir, kind: 'standalone', script: '/app/plugin/scripts/mcp-desktop.mjs', env, tokens,
    node: () => codex.node === null ? null : { file: '/n' },
    note: { write(v) { this.value = v; if (!v.cleanup) seen.codex.push(v.owner ? 'add' : 'remove'); }, read() { return this.value || {}; } },
    enabled: () => state.added.codex, save: (on) => context.trySettings({ local_mcp: { codex: on } }),
    revokeGrant: () => pin.revoke('codex'),
  });
  vm.runInContext([...['askDesktopAssistant', 'askUnsetIsStale', 'localMcpCopyPath', 'removeLocalMcpCopy', 'localMcpBundle', 'localMcpUndoAdd', 'changeCodexEntry', 'addCodexEntry', 'removeCodexEntry'].flatMap((n) => declarations(main, n)), 'const LOCAL_MCP_NOT_SAVED = "x"; const codexProblem = (r) => ["settings", "credential"].includes(r) ? "x" : `codex:${r}`;', ...declarations(main, 'appAction')].join('\n'), context);
  const act = async (msg) => JSON.parse(JSON.stringify(await context.appAction({ id: ID, ...msg }))); // across the VM's realm
  return { seen, pin, tokens, state, dir, act, env, context };
}

test('the call page, run: Ask alone never shares; Allow does, and then Ask opens the Claude app on that call', async () => {
  const r = pageRun({ added: { claude: true, codex: false } });
  assert.deepEqual(await r.act({ type: 'ask', assistant: 'claude', question: 'What did we decide?' }), { ok: true });
  assert.equal(r.pin.get('claude'), null, 'asking shares nothing');
  assert.deepEqual([...r.seen.connect], ['claude:cs-1'], 'Ask goes on as before');
  assert.deepEqual(await r.act({ type: 'local-share', apps: ['claude'] }), { ok: true });
  assert.equal(r.pin.get('claude'), ID);
  assert.equal(r.pin.get('codex'), null, 'only the app allowed');
  await r.act({ type: 'ask', assistant: 'claude', question: 'What did we decide?' });
  assert.match(decodeURIComponent(r.seen.opened[0]), /^claude:\/\/claude\.ai\/new\?q=Use Call\.md's call_context tool .*My question: "What did we decide\?"$/);
  assert.deepEqual(await r.act({ type: 'local-unshare' }), { ok: true });
  assert.equal(r.pin.get('claude'), null);
});

test('the call page, run: Allow names only added apps and an existing call; another call\'s Ask and Claude on the web go the usual way', async () => {
  const none = pageRun();
  assert.deepEqual(await none.act({ type: 'local-share', apps: ['claude'] }), { ok: false });
  assert.deepEqual(await pageRun({ added: { claude: true, codex: false } }).act({ type: 'local-share', apps: ['codex'] }), { ok: false }, 'not added: no grant');
  assert.deepEqual(await pageRun({ added: { claude: true, codex: false }, exists: false }).act({ type: 'local-share', apps: ['claude'] }), { ok: false });
  const r = pageRun({ added: { claude: true, codex: false } });
  await r.act({ type: 'local-share', apps: ['claude'] });
  await r.act({ type: 'ask', assistant: 'claude', id: OTHER, question: 'q' });
  assert.equal(r.seen.opened.length, 0);
  const web = pageRun({ added: { claude: true, codex: false }, opens: 'web' });
  await web.act({ type: 'local-share', apps: ['claude'] });
  await web.act({ type: 'ask', assistant: 'claude', question: 'q' });
  assert.equal(web.seen.opened.length, 0, 'Claude on the web can\'t reach this computer');
});

test('Connect, run: Add gives the Claude app its own token in its own copy of the extension; Turn off revokes it and its grant', async () => {
  const r = pageRun();
  assert.deepEqual(await r.act({ type: 'local-mcp-add', app: 'claude' }), { ok: true });
  const token = r.tokens.get('claude');
  assert.match(token, /^[0-9a-f]{48}$/);
  const copy = path.join(r.dir, 'extension', 'call-md.mcpb');
  assert.deepEqual(r.seen.openedPath, [copy], 'Claude opens the copy made for it, never the app\'s');
  const manifest = JSON.parse(require('../lib/diagnostics').unzip(fs.readFileSync(copy))['manifest.json']);
  assert.equal(manifest.server.mcp_config.env.CALL_MD_ASSISTANT_TOKEN, token);
  if (process.platform !== 'win32') assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  await r.act({ type: 'local-share', apps: ['claude'] });
  assert.deepEqual(await r.act({ type: 'local-mcp-off', app: 'claude' }), { ok: true, message: 'Claude can’t read your calls now.' });
  assert.equal(r.tokens.who(token), null, 'revoked');
  assert.equal(r.pin.get('claude'), null, 'its grant is gone');
  assert.equal(fs.existsSync(copy), false, 'the copy containing the revoked token is gone');
  assert.equal(fs.existsSync(path.join(r.dir, 'call-md.mcpb')), true, 'the bundled extension stays');
  assert.equal((await r.act({ type: 'local-mcp-off', app: 'claude' })).ok, true, 'already removed');
  assert.equal(r.state.added.claude, false);
});

async function addedClaude() {
  const r = pageRun();
  const { mcpbFiles } = await import('../../scripts/build-mcpb.mjs');
  const { files } = mcpbFiles(undefined, { version: '2.2.0' });
  fs.writeFileSync(r.context.LOCAL_MCPB, r.context.Diagnostics.zip(files));
  const add = () => r.act({ type: 'local-mcp-add', app: 'claude' });
  const off = () => r.act({ type: 'local-mcp-off', app: 'claude' });
  assert.equal((await add()).ok, true);
  const copy = r.seen.openedPath[0];
  const installedToken = () => JSON.parse(r.context.Diagnostics.unzip(fs.readFileSync(copy))['manifest.json']).server.mcp_config.env.CALL_MD_ASSISTANT_TOKEN;
  const token = r.tokens.get('claude');
  assert.ok(token && installedToken() === token);
  return { ...r, copy, add, off, token, installedToken };
}

for (const kind of ['no revocation', 'different token', 'unrelated file', 'modified archive', 'appended data', 'directory', 'hard link', 'file link', 'linked folder', 'bundle alias']) {
  test('Claude Turn off preserves a copy with ' + kind, async t => {
    const { context, copy, dir, tokens, off } = await addedClaude();
    const other = path.join(dir, 'other');
    const folder = path.dirname(copy);
    if (kind === 'no revocation') tokens.revoke('claude');
    if (kind === 'different token') {
      tokens.revoke('claude');
      tokens.issue('claude');
    }
    if (kind === 'unrelated file') fs.writeFileSync(copy, '');
    if (kind === 'modified archive') {
      const files = context.Diagnostics.unzip(fs.readFileSync(copy));
      files.LICENSE = Buffer.from('replacement');
      fs.writeFileSync(copy, context.Diagnostics.zip(files));
    }
    if (kind === 'appended data') fs.appendFileSync(copy, 'replacement');
    if (kind === 'directory') {
      fs.renameSync(copy, other);
      fs.mkdirSync(copy);
    }
    if (kind === 'hard link') fs.linkSync(copy, other);
    if (kind === 'file link') {
      fs.renameSync(copy, other);
      try { fs.symlinkSync(other, copy, 'file'); } catch (error) {
        if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('file symlinks unavailable');
        throw error;
      }
    }
    if (kind === 'linked folder') {
      fs.renameSync(folder, other);
      fs.symlinkSync(other, folder, 'junction');
    }
    if (kind === 'bundle alias') {
      fs.symlinkSync(dir, other, 'junction');
      context.DATA = other;
      context.LOCAL_MCPB = copy;
    }
    const before = fs.lstatSync(copy);
    assert.equal((await off()).ok, true);
    assert.equal(tokens.get('claude'), null);
    assert.equal(fs.lstatSync(copy).ino, before.ino);
  });
}

async function updateClaudeBundle(r) {
  const { mcpbFiles } = await import('../../scripts/build-mcpb.mjs');
  const { files } = mcpbFiles(undefined, { version: '2.2.1' });
  fs.writeFileSync(r.context.LOCAL_MCPB, r.context.Diagnostics.zip(files));
  r.context.localMcpTokens = LM.createTokens({ file: path.join(r.dir, 'local-mcp.json') });
}

test('Claude Turn off recognizes the generated copy after an app update', async () => {
  const r = await addedClaude();
  r.tokens.issue('codex');
  r.tokens.revoke('codex');
  await updateClaudeBundle(r);
  assert.equal((await r.off()).ok, true);
  assert.equal(fs.existsSync(r.copy), false);
});

test('Claude Add again replaces the previous archive digest after an app update', async () => {
  const r = await addedClaude();
  await updateClaudeBundle(r);
  assert.equal((await r.add()).ok, true);
  assert.ok(r.installedToken() === r.token);
  assert.equal((await r.off()).ok, true);
  assert.equal(fs.existsSync(r.copy), false);
});

test('Claude Turn off after an update revokes access but preserves an edited extension', async () => {
  const r = await addedClaude();
  r.pin.set(ID, 'claude');
  const files = r.context.Diagnostics.unzip(fs.readFileSync(r.copy));
  files.LICENSE = Buffer.from('replacement');
  const edited = r.context.Diagnostics.zip(files);
  fs.writeFileSync(r.copy, edited);
  await updateClaudeBundle(r);
  assert.equal((await r.off()).ok, true);
  assert.equal(r.tokens.who(r.token), null);
  assert.equal(r.pin.get('claude'), null);
  assert.equal(r.state.added.claude, false);
  assert.ok(fs.readFileSync(r.copy).equals(edited));
});

test('Claude Add rolls back when the saved digest cannot be read back', async () => {
  const r = pageRun();
  const file = path.join(r.dir, 'local-mcp.json');
  r.context.localMcpTokens = LM.createTokens({
    file, write: (path, value) => {
      const saved = { ...value };
      delete saved.claudeCopy;
      r.context.store.writeJson(path, saved);
    },
  });
  assert.equal((await r.act({ type: 'local-mcp-add', app: 'claude' })).ok, false);
  assert.equal(r.tokens.get('claude'), null);
  assert.equal(r.seen.openedPath.length, 0);
  assert.equal(fs.existsSync(path.join(r.dir, 'extension', 'call-md.mcpb')), false);
});

test('Claude Turn off preserves a legacy copy without a saved digest', async () => {
  const r = await addedClaude();
  fs.writeFileSync(path.join(r.dir, 'local-mcp.json'), JSON.stringify({ claude: r.token }));
  await updateClaudeBundle(r);
  assert.equal((await r.off()).ok, true);
  assert.equal(r.tokens.who(r.token), null);
  assert.ok(fs.existsSync(r.copy));
});

function busyCopy(r, onAttempt) {
  const waits = [];
  r.context.setTimeout = (fn, ms) => { waits.push(ms); setImmediate(fn); };
  let attempts = 0;
  r.context.fs.unlinkSync = file => {
    const code = onAttempt(++attempts, file);
    if (code) throw Object.assign(new Error('busy'), { code });
    fs.unlinkSync(file);
  };
  return { waits, attempts: () => attempts };
}

test('Claude Turn off retries a transient failure and removes the revoked copy', async () => {
  const r = await addedClaude();
  const { waits, attempts } = busyCopy(r, n => n === 1 && 'EPERM');
  assert.equal((await r.off()).ok, true);
  assert.equal(attempts(), 2);
  assert.ok(waits.length === 1 && waits[0] > 0);
  assert.equal(fs.existsSync(r.copy), false);
});

test('Claude Turn off bounds retries and leaves access revoked under persistent contention', async () => {
  const r = await addedClaude();
  r.pin.set(ID, 'claude');
  const { waits, attempts } = busyCopy(r, () => 'EBUSY');
  assert.equal((await r.off()).ok, true);
  assert.ok(attempts() > 1 && attempts() <= 5);
  assert.equal(waits.length, attempts() - 1);
  assert.ok(waits.every((ms, i) => ms > (waits[i - 1] || 0)));
  assert.ok(waits.reduce((a, b) => a + b, 0) < 2000);
  assert.equal(r.state.added.claude, false);
  assert.equal(r.pin.get('claude'), null);
  assert.equal(r.tokens.who(r.token), null);
  assert.ok(fs.existsSync(r.copy));
});

test('Claude Turn off rechecks file identity even when the replacement has identical bytes', async () => {
  const r = await addedClaude();
  const { attempts } = busyCopy(r, (n, file) => {
    if (n !== 1) return;
    const saved = path.join(r.dir, 'saved');
    fs.renameSync(file, saved);
    fs.copyFileSync(saved, file);
    return 'EBUSY';
  });
  assert.equal((await r.off()).ok, true);
  assert.equal(attempts(), 1);
  assert.ok(fs.existsSync(r.copy));
});

test('an immediate Claude Add waits for cleanup and keeps its new copy', async () => {
  const r = await addedClaude();
  const revoked = [];
  const { attempts } = busyCopy(r, n => {
    revoked.push(r.tokens.get('claude') === null);
    return n === 1 && 'EBUSY';
  });
  const [off, add] = await Promise.all([r.off(), r.add()]);
  assert.ok(off.ok && add.ok);
  assert.equal(attempts(), 2);
  assert.deepEqual(revoked, [true, true]);
  assert.ok(r.installedToken() !== r.token && r.installedToken() === r.tokens.get('claude'));
});

test('Connect, run: a save that fails is never reported as done, and Add leaves nothing half-added', async () => {
  const add = pageRun({ failSettings: true });
  assert.deepEqual(await add.act({ type: 'local-mcp-add', app: 'claude' }), { ok: false, message: 'x' });
  assert.equal(add.tokens.get('claude'), null, 'the new token is taken back');
  assert.equal(fs.existsSync(path.join(add.dir, 'extension', 'call-md.mcpb')), false);
  assert.equal(add.seen.openedPath.length, 0, 'Claude isn\'t opened');
  const tok = pageRun({ failTokens: true });
  assert.deepEqual(await tok.act({ type: 'local-mcp-add', app: 'claude' }), { ok: false, message: 'x' });
  assert.equal(tok.seen.openedPath.length, 0);
  // Turn off: the token goes first, so even when the settings save fails, Claude reads nothing more.
  const offFail = await addedClaude();
  const { copy, token } = offFail;
  offFail.pin.set(ID, 'claude');
  offFail.context.trySettings = () => false;
  assert.deepEqual(await offFail.act({ type: 'local-mcp-off', app: 'claude' }), { ok: false, message: 'x' });
  assert.equal(offFail.tokens.who(token), null, 'revoked even so');
  assert.equal(offFail.pin.get('claude'), null);
  assert.equal(fs.existsSync(copy), false);
});

test('Connect, run: when Claude can\'t be opened, a first Add is taken back whole; Add again leaves what works', async () => {
  for (const openPath of [() => Promise.resolve('No application knows how to open it'), () => Promise.reject(new Error('spawn failed'))]) {
    const r = pageRun({ openPath });
    assert.deepEqual(await r.act({ type: 'local-mcp-add', app: 'claude' }), { ok: false, message: 'Couldn’t open Claude. Open it, then try again.' });
    assert.equal(r.tokens.get('claude'), null, 'the new key is taken back');
    assert.equal(fs.existsSync(path.join(r.dir, 'extension', 'call-md.mcpb')), false, 'and the copy');
    assert.equal(r.state.added.claude, false, 'and the setting');
  }
  const again = pageRun({ added: { claude: true, codex: false }, openPath: () => Promise.resolve('busy') });
  const token = again.tokens.issue('claude');
  assert.equal((await again.act({ type: 'local-mcp-add', app: 'claude' })).ok, false);
  assert.equal(again.tokens.get('claude'), token, 'the working key stays');
  assert.equal(again.state.added.claude, true);
  assert.ok(fs.existsSync(path.join(again.dir, 'extension', 'call-md.mcpb')));
});

test('Connect, run: Add again with the key store unreadable stops before changing anything; the working setup stays', async () => {
  const r = pageRun({ added: { claude: true, codex: false }, openPath: () => Promise.resolve('busy') });
  const token = r.tokens.issue('claude');
  const copy = path.join(r.dir, 'extension', 'call-md.mcpb');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, 'the working copy');
  const file = path.join(r.dir, 'local-mcp.json');
  const good = fs.readFileSync(file);
  fs.rmSync(file);
  fs.mkdirSync(file); // not ENOENT: the store can't be read
  assert.deepEqual(await r.act({ type: 'local-mcp-add', app: 'claude' }), { ok: false, message: 'x' });
  assert.equal(r.seen.openedPath.length, 0, 'Claude isn\'t opened');
  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(file, good);
  assert.equal(r.tokens.get('claude'), token, 'the key is still there');
  assert.equal(fs.readFileSync(copy, 'utf8'), 'the working copy', 'and the copy');
  assert.equal(r.state.added.claude, true, 'and the setting');
});

test('ChatGPT and Codex, run: Add writes Codex\'s own token into its entry; Allow grants it on its own; Ask copies, then opens', async () => {
  const r = pageRun();
  assert.deepEqual(await r.act({ type: 'local-mcp-add', app: 'chatgpt' }), { ok: true });
  const token = r.tokens.get('codex');
  assert.deepEqual(r.seen.codex, ['add']);
  assert.equal(r.seen.offers, 1);
  assert.equal(r.seen.clicked, undefined);
  assert.ok(require('../lib/codex-mcp').parseToml(fs.readFileSync(path.join(r.env.CODEX_HOME, 'config.toml'), 'utf8')).mcp_servers['call-md'].env.CALL_MD_ASSISTANT_TOKEN === token);
  assert.notEqual(token, r.tokens.get('claude'));
  await r.act({ type: 'local-share', apps: ['codex'] });
  assert.equal(r.pin.get('codex'), ID);
  assert.equal(r.pin.get('claude'), null, 'a grant for Codex is not one for Claude');
  assert.deepEqual(await r.act({ type: 'ask', assistant: 'chatgpt', question: 'Who owns pricing?' }), { ok: true });
  assert.match(r.seen.copied[0], /call_context.*Who owns pricing\?/);
  assert.deepEqual([...r.seen.openedPath], ['/Applications/chatgpt.app']);
  assert.deepEqual(await r.act({ type: 'local-mcp-off', app: 'chatgpt' }), { ok: true, message: 'ChatGPT can’t read your calls now.' });
  assert.equal(r.tokens.who(token), null, 'revoked');
  assert.equal(r.pin.get('codex'), null, 'its grant is gone');
  assert.equal(r.seen.codex.at(-1), 'remove');
  assert.equal(r.seen.cleared, true);
});

test('ChatGPT and Codex, run: each failure is reported, and Add leaves nothing half-added', async () => {
  for (const [codex, message] of [[{ node: null, add: { ok: false, reason: 'node' } }, 'codex:node'], [{ add: { ok: false, reason: 'other' } }, 'codex:other'], [{ add: { ok: false, reason: 'uncertain' } }, 'codex:uncertain']]) {
    const r = pageRun({ codex });
    assert.deepEqual(await r.act({ type: 'local-mcp-add', app: 'chatgpt' }), { ok: false, message });
    assert.equal(r.tokens.get('codex'), null, 'the new token is taken back');
    assert.equal(r.state.added.codex, false);
  }
  const unsaved = pageRun({ failSettings: true });
  assert.deepEqual(await unsaved.act({ type: 'local-mcp-add', app: 'chatgpt' }), { ok: false, message: 'x' });
  assert.equal(unsaved.tokens.get('codex'), null);
  assert.equal(unsaved.seen.offers, undefined);
  assert.deepEqual(unsaved.seen.codex, ['add', 'remove'], 'the entry it wrote is taken out again');
  // Turn off: the token goes first, so ChatGPT reads nothing more even when the rest fails.
  const off = pageRun({ added: { claude: false, codex: true }, failSettings: true });
  const token = off.tokens.issue('codex');
  off.pin.set(ID, 'codex');
  assert.deepEqual(await off.act({ type: 'local-mcp-off', app: 'chatgpt' }), { ok: false, message: 'x' });
  assert.equal(off.tokens.who(token), null);
  assert.equal(off.pin.get('codex'), null);
  const linked = pageRun();
  await linked.act({ type: 'local-mcp-add', app: 'chatgpt' });
  const t2 = linked.tokens.get('codex');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === path.join(linked.env.CODEX_HOME, 'config.toml')) throw new Error('busy');
    return rename(from, to);
  };
  try {
    assert.deepEqual(await linked.act({ type: 'local-mcp-off', app: 'chatgpt' }), { ok: false, message: 'codex:cleanup' });
    assert.equal(linked.tokens.who(t2), null, 'revoked even so');
    assert.equal(linked.state.added.codex, false);
    assert.equal((await linked.act({ type: 'local-mcp-add', app: 'chatgpt' })).message, 'codex:cleanup');
  } finally {
    fs.renameSync = rename;
  }
  assert.equal((await linked.act({ type: 'local-mcp-off', app: 'chatgpt' })).ok, true);
  assert.ok(!fs.readFileSync(path.join(linked.env.CODEX_HOME, 'config.toml'), 'utf8'));
});

test('ChatGPT and Codex, run: Turn off with an entry that isn\'t Call.md\'s revokes and says where it is; Add again reads strictly first', async () => {
  const other = pageRun({ added: { claude: false, codex: true }, codex: { remove: { ok: false, reason: 'other' } } });
  const token = other.tokens.issue('codex');
  other.pin.set(ID, 'codex');
  assert.deepEqual(await other.act({ type: 'local-mcp-off', app: 'chatgpt' }), { ok: false, message: 'codex:other' });
  assert.equal(other.tokens.who(token), null, 'revoked');
  assert.equal(other.pin.get('codex'), null);
  assert.equal(other.state.added.codex, false, 'and turned off');
  const busy = pageRun({ added: { claude: false, codex: true } });
  const t2 = busy.tokens.issue('codex');
  const file = path.join(busy.dir, 'local-mcp.json');
  const good = fs.readFileSync(file);
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.deepEqual(await busy.act({ type: 'local-mcp-add', app: 'chatgpt' }), { ok: false, message: 'x' });
  assert.deepEqual(busy.seen.codex, [], 'Codex\'s config isn\'t touched');
  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(file, good);
  assert.equal(busy.tokens.get('codex'), t2, 'the working key stays');
  assert.equal(busy.state.added.codex, true);
});

test('ChatGPT, run: when the question can\'t be put on the clipboard, nothing opens and the window says so', async () => {
  const r = pageRun({ added: { claude: false, codex: true }, clipboardWorks: false });
  r.pin.set(ID, 'codex');
  assert.deepEqual(await r.act({ type: 'ask', assistant: 'chatgpt', question: 'q' }), { ok: false, message: 'Couldn’t copy the question. Try again.' });
  assert.equal(r.seen.openedPath.length + r.seen.opened.length, 0);
});

test('the question Claude opens with reads the shared call through call_context and carries the person\'s words only', () => {
  assert.match(LM.askText('What did we decide?'), /^Use Call\.md's call_context tool .* My question: "What did we decide\?"$/);
  assert.match(LM.askText(''), /Give me the decisions/);
  assert.doesNotMatch(LM.askText('x'), /collection|session|stream|https?:/);
});

test('a request from an assistant marks that its extension reached Call.md', async (t) => {
  const reached = [];
  const tokens = LM.createTokens({ file: path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'callmd-tokens-')), 'local-mcp.json') });
  const s = await startControlServer(LM.routes({ identify: (x) => tokens.who(x), onReach: (who) => reached.push(who), notFound: (k) => { throw unknownEndpoint(k); }, pin: LM.createPin(), checks: LM.createChecks(), readUpcoming: () => ({}), writeUpcoming: () => {} }));
  s.tok = { claude: tokens.issue('claude'), codex: tokens.issue('codex') };
  t.after(() => s.server.close());
  await call(s, '/mcp/check/begin', {}, { as: 'claude' });
  await call(s, '/mcp/check/begin', {}, { as: 'codex' });
  await call(s, '/mcp/check/begin', {}, { as: null });
  assert.deepEqual(reached, ['claude', 'codex'], 'by token, never by a name');
  assert.equal((await call(s, '/mcp/pin', {})).status, 404, 'no pin route');
});

test('Connect, run: overlapping Adds run one at a time, so a late failure can\'t undo a later good setup', async () => {
  let release;
  const first = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const r = pageRun({ openPath: () => (++calls === 1 ? first : Promise.resolve('')) });
  const one = r.act({ type: 'local-mcp-add', app: 'claude' });
  const two = r.act({ type: 'local-mcp-add', app: 'claude' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, 'the second Add waits for the first');
  release('busy'); // the first Add's opening fails, late
  assert.deepEqual(await one, { ok: false, message: 'Couldn’t open Claude. Open it, then try again.' });
  assert.deepEqual(await two, { ok: true });
  assert.equal(calls, 2);
  assert.match(r.tokens.get('claude'), /^[0-9a-f]{48}$/, 'the second Add\'s key survives');
  assert.ok(fs.existsSync(path.join(r.dir, 'extension', 'call-md.mcpb')), 'and its copy');
  assert.equal(r.state.added.claude, true, 'and its setting');
  // Turn off, then Add: in that order, whatever each one waits on.
  const off = r.act({ type: 'local-mcp-off', app: 'claude' });
  const again = r.act({ type: 'local-mcp-add', app: 'claude' });
  assert.equal((await off).ok, true);
  assert.deepEqual(await again, { ok: true });
  assert.equal(r.state.added.claude, true);
  assert.ok(r.tokens.get('claude'));
});

test('a call\'s own address matches with or without one trailing slash, and with its path percent-encoded or not, both ways round', () => {
  for (const [known, said] of [
    ['https://player.example.net/w/abc', 'player.example.net/w/abc/'],
    ['https://player.example.net/w/abc/', 'player.example.net/w/abc'],
    ['https://cdn.example.com/s/abc.m3u8', 'cdn.example.com/s/%61bc.m3u8'],
    ['https://cdn.example.com/s/%61bc.m3u8', 'cdn.example.com/s/abc.m3u8'],
  ]) {
    const scrub = LM.ownLinkScrubber({ export: { player_url: known } });
    assert.equal(scrub(`see ${said} now`), 'see  now', `${known} vs ${said}`);
  }
  assert.equal(LM.addressKey('https://x.example/').path, '/', 'the root keeps its slash');
  assert.equal(LM.addressKey('https://x.example/a%E0%A4%A').path, '/a%E0%A4%A', 'bad percent-encoding is compared as written, never thrown');
  assert.equal(LM.ownLinkScrubber({ u: 'https://x.example/abc' })('see x.example/abd'), 'see x.example/abd', 'another path stays');
});

test('ChatGPT and Codex, run: its setup changes run one at a time in their own queue, apart from the Claude app\'s', async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const r = pageRun({ openPath: () => held });
  const claude = r.act({ type: 'local-mcp-add', app: 'claude' }); // waits on Claude's opening
  assert.deepEqual(await r.act({ type: 'local-mcp-add', app: 'chatgpt' }), { ok: true }, 'not held up by Claude\'s queue');
  const off = r.act({ type: 'local-mcp-off', app: 'chatgpt' });
  const again = r.act({ type: 'local-mcp-add', app: 'chatgpt' });
  assert.equal((await off).ok, true);
  assert.equal((await again).ok, true);
  assert.deepEqual(r.seen.codex, ['add', 'remove', 'add'], 'Turn off, then Add, in that order');
  assert.equal(r.state.added.codex, true);
  assert.ok(r.tokens.get('codex'));
  release('');
  assert.deepEqual(await claude, { ok: true });
});
