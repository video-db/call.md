'use strict';

// Logs kept by day (7 days, 50 MB) and Export Diagnostics, as Call.md 1.1.0 has them.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const LF = require('../lib/log-files');
const D = require('../lib/diagnostics');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-logs-'));

test('one log file per day: today is recorder.log, a new day files yesterday under its date, every line names the version and the launch', () => {
  const dir = tmp();
  const file = path.join(dir, 'recorder.log');
  let now = new Date(2026, 10, 23, 23, 59);
  const log = LF.createLogger(file, { fields: { v: '2.0.0', run: 'abcd1234' }, now: () => now });
  log('info', 'first');
  now = new Date(2026, 10, 24, 0, 1);
  log('info', 'second', { meeting: 'm1' });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['recorder-2026-11-23.log', 'recorder.log']);
  const line = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.deepEqual([line.msg, line.v, line.run, line.meeting], ['second', '2.0.0', 'abcd1234', 'm1']);
  assert.match(fs.readFileSync(path.join(dir, 'recorder-2026-11-23.log'), 'utf8'), /"first"/);
});

test('old logs go after 7 days, and the oldest go first past 50 MB; today stays', () => {
  const files = [
    { name: 'recorder.log', day: '2026-11-24', part: Infinity, size: 10 },
    { name: 'recorder-2026-11-23.log', day: '2026-11-23', part: 1, size: 30 * 1024 * 1024 },
    { name: 'recorder-2026-11-22.log', day: '2026-11-22', part: 1, size: 30 * 1024 * 1024 },
    { name: 'recorder-2026-11-17.log', day: '2026-11-17', part: 1, size: 10 },
  ];
  assert.deepEqual(LF.filesToPrune(files, '2026-11-24'), ['recorder-2026-11-22.log', 'recorder-2026-11-17.log']);
  const dir = tmp();
  for (const f of ['recorder.log', 'recorder-2026-11-18.log', 'recorder-2026-11-17.log', 'notes.txt']) fs.writeFileSync(path.join(dir, f), 'x');
  assert.deepEqual(LF.pruneLogs(dir, { today: '2026-11-24' }), ['recorder-2026-11-17.log']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['notes.txt', 'recorder-2026-11-18.log', 'recorder.log']);
});

test('the .1 file of earlier versions becomes a dated file, so it is pruned like the rest', () => {
  const dir = tmp();
  const file = path.join(dir, 'recorder.log');
  fs.writeFileSync(`${file}.1`, 'old\n');
  const when = new Date();
  LF.createLogger(file);
  assert.ok(fs.existsSync(path.join(dir, `recorder-${LF.logDay(when)}.log`)));
  assert.ok(!fs.existsSync(`${file}.1`));
});

test('the report never carries a key, a token, a signed link, an email address or the home folder', () => {
  const home = '/Users/someone';
  const sample = 'a'.repeat(16);
  const apiKey = ['sk', 'fake', 'value'].join('-');
  const text = [
    `Authorization: Bearer ${sample}`,
    `{"apiKey":"${apiKey}","x":1}`,
    'token=mcp-abcdefghijklmnop&next=1',
    'mcp-abcdefghijklmnopqrst sent',
    'https://stream.videodb.io/v/abc.m3u8?Signature=xyz&Expires=1',
    'signed in as person@example.com',
    `code_verifier=${sample}`,
    `/Users/someone/Call.md/2026-11-24-1100-weekly/info.json`,
  ].join('\n');
  const out = D.redact(text, home);
  for (const secret of ['Signature=xyz', 'person@example.com', home, sample, apiKey]) assert.ok(!out.includes(secret), secret);
  assert.match(out, /https:\/\/stream\.videodb\.io\/v\/abc\.m3u8\?\[query redacted\]/);
  assert.match(out, /~\/Call\.md\//);
});

test('the report: a README, report.json and the last 7 days of logs, newest first within the budget; recordings by id and state, never a title', () => {
  const dir = tmp();
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'recorder.log'), '{"msg":"today","email":"a@b.io"}\n');
  fs.writeFileSync(path.join(logs, 'recorder-2026-11-23.log'), '{"msg":"yesterday"}\n');
  fs.writeFileSync(path.join(logs, 'recorder-2026-11-01.log'), '{"msg":"too old"}\n');
  fs.writeFileSync(path.join(logs, 'boot.log'), 'boot\n');
  const meetings = path.join(dir, 'meetings');
  fs.mkdirSync(path.join(meetings, 'm1'), { recursive: true });
  fs.writeFileSync(path.join(meetings, 'm1', 'info.json'), JSON.stringify({ title: 'Secret plan', attendees: ['x@y.io'], status: 'done', started_at: 's', ended_at: 'e', export: { status: 'ready', video_id: 'v1', partial: 'storage_stopped' } }));
  const recordings = D.recentRecordings((id) => path.join(meetings, id), () => ['m1', 'gone']);
  assert.deepEqual(recordings, [{ id: 'm1', status: 'done', startedAt: 's', endedAt: 'e', captureSessionId: null, recording: { status: 'ready', stage: null, source: null, hasVideo: true, partial: 'storage_stopped', lengthSec: null } }]);
  const files = D.collectReport('CM-261124-ABCD', { facts: { recordings }, logDir: logs, extraLogs: [path.join(logs, 'boot.log'), path.join(logs, 'missing.log')], now: new Date(2026, 10, 24, 12) });
  assert.deepEqual(Object.keys(files), ['README.txt', 'report.json', 'logs/recorder.log', 'logs/recorder-2026-11-23.log', 'logs/boot.log']);
  assert.ok(!files['report.json'].toString().includes('Secret plan'));
  assert.ok(!files['logs/recorder.log'].toString().includes('a@b.io'));
  // The zip opens again to the same files.
  const back = D.unzip(D.zip(files));
  assert.deepEqual(Object.keys(back), Object.keys(files));
  for (const k of Object.keys(files)) assert.equal(back[k].toString(), files[k].toString());
  assert.match(D.newReportId(new Date(2026, 10, 24)), /^CM-261124-[A-Z2-9]{4}$/);
  assert.equal(D.crc32(Buffer.from('123456789')), 0xcbf43926, 'the standard check value');
});

test('redaction catches every form a stored key or token takes in a log line, whatever it is named', () => {
  const api = ['sk', 'fake', 'value'].join('-');
  const control = 'ab'.repeat(24);
  const opaque = 'vdb_' + 'x'.repeat(36);
  const jwt = ['eyJ' + 'h'.repeat(12), 'p'.repeat(12), 's'.repeat(12)].join('.');
  const refresh = 'rt_' + 'r'.repeat(24);
  const secrets = [api, control, opaque, jwt, refresh];
  const lines = [
    `{"videodb_api_key":"${opaque}"}`, `{"videodbApiKey":"${opaque}"}`, `{"recorder_token":"${opaque}"}`,
    `{"api_key":"${api}","access_token":"${jwt}","refresh_token":"${refresh}"}`, `{"port":51234,"token":"${control}"}`,
    `control server token=${control}`, `x-access-token: ${opaque}`, `Authorization: Bearer ${opaque}`, `recorderToken=${opaque}`,
    `GET https://api.videodb.io/x?access_token=${opaque}`, `signed in with key ${api}`,
  ];
  for (const line of lines) {
    const out = D.redact(line, '/Users/alex');
    for (const s of secrets) assert.ok(!out.includes(s), `${line} -> ${out}`);
  }
  // Names that only contain a secret word are left alone.
  assert.equal(D.redact('{"token_count":3,"tokens":"few"}', '/Users/alex'), '{"token_count":3,"tokens":"few"}');
});

test('logging and diagnostics recheck a linked log leaf even after setup', (t) => {
  const root = tmp();
  const file = path.join(root, 'recorder.log');
  const target = path.join(tmp(), 'outside.log');
  fs.writeFileSync(target, 'unchanged');
  t.mock.method(os, 'tmpdir', () => root);
  const log = LF.createLogger(file);
  fs.symlinkSync(target, file, 'file');
  fs.symlinkSync(target, path.join(root, 'boot.log'), 'file');
  log('info', 'fixture');
  assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
  assert.deepEqual(LF.listLogFiles(root), []);
  const files = D.collectReport('test', { logDir: root, extraLogs: [path.join(root, 'boot.log')] });
  assert.equal(Object.keys(files).some((name) => name.startsWith('logs/')), false);
});
