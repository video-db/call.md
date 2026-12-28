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
const P = require('../lib/paths');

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
    `token=mcp-${sample}&next=1`,
    `mcp-${sample} sent`,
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

// ------------------------------------------------- names of calls (an id holds the title)

const WHEN = new Date(2026, 9, 30, 10, 30);
const STAMP = '2026-10-30-1030-';
const CODE = /2026-10-30-1030-(call-[A-Z2-9]{6})(?![\w-])/g;
const codesIn = (text) => [...String(text).matchAll(CODE)].map((m) => m[1]);
const line = (extra) => `${JSON.stringify({ at: WHEN.toISOString(), level: 'warn', msg: 'saving failed', ...extra })}\n`;

/** A report from log lines, and from calls whose folders are there: { json, log, all }. */
function reportOf({ lines = [], ids = [], home = '/Users/someone' }) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'recorder.log'), lines.join(''));
  for (const id of ids) {
    fs.mkdirSync(path.join(dir, 'calls', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'calls', id, 'info.json'), '{"status":"done"}');
  }
  const recordings = D.recentRecordings((id) => path.join(dir, 'calls', id), () => ids);
  const files = D.collectReport('CM-261030-ABCD', { facts: { recordings }, callIds: ids, logDir: dir, home });
  const [json, log] = ['report.json', 'logs/recorder.log'].map((name) => files[name].toString());
  return { json, log, all: json + log };
}

test('a call\'s name is in no file of the report, and its lines can still be matched', () => {
  const id = P.newMeetingId('Salary review: Zoë Example', WHEN);
  assert.equal(id, `${STAMP}salary-review-zoe-example`);
  const { json, log, all } = reportOf({
    ids: [id],
    lines: [
      line({ meeting: id }),
      line({ meetingId: id, error: `Error: ENOENT: no such file or directory, open '/Users/someone/Call.md/${id}/info.json'\n    at open (node:fs:1:2)` }),
      line({ error: `EBUSY: rename 'C:\\Users\\someone\\Call.md\\${id}\\a.tmp' -> 'C:\\Users\\someone\\Call.md\\${id}'` }),
      line({ error: `file:///Users/someone/Call.md/${id}: gone, ${id}, (${id}).` }),
      `plain text ${id}\n`,
    ],
  });
  assert.doesNotMatch(all, /salary|review|zoe|example/i);
  assert.equal(JSON.parse(json).recordings[0].id, `${STAMP}${codesIn(json)[0]}`);
  assert.equal(codesIn(log).length, 9, log);
  assert.equal(new Set(codesIn(all)).size, 1, 'one call, one code, in every file');
  assert.match(log, /~\/Call\.md\/2026-10-30-1030-call-[A-Z2-9]{6}\/info\.json/, 'the rest of the path stays');
  for (const l of log.trim().split('\n').slice(0, 4)) JSON.parse(l);
});

test('names with accents, other scripts, symbols, key-like words or a number at the end are taken out whole', () => {
  const titles = ['Réunion budgétaire', 'Müller & Söhne', '给客户的电话', '고객 통화', 'مكالمة العميل', '“Acme” – offer…', 'Bell \u0007 ring', '🎉 Launch', `${'x'.repeat(59)}🎉`, 'mcp-integration-plan', 'sk-longenoughname', 'Token: budget'];
  for (const title of titles) {
    const id = P.newMeetingId(title, WHEN);
    const second = P.newMeetingId(title, WHEN, (c) => c === id);
    assert.equal(second, `${id}-2`);
    const { log } = reportOf({ lines: [id, second].flatMap((i) => [line({ meeting: i }), line({ error: `open '/x/${i}/info.json'` }), line({ error: `file:///x/${encodeURIComponent(i.toWellFormed())}/info.json` })]) });
    for (const l of log.trim().split('\n')) {
      const { meeting, error } = JSON.parse(l);
      assert.match(meeting || error, /^(open '\/x\/|file:\/\/\/x\/)?2026-10-30-1030-call-[A-Z2-9]{6}(\/info\.json'?)?$/, `${title}: ${l}`);
    }
    const codes = codesIn(log);
    assert.equal(codes.length, 6);
    assert.equal(new Set(codes).size, title.startsWith('x') ? 4 : 2, `${title}: a call and the second of that name have a code each`);
  }
});

test('a name cut off in a long message is taken out too', () => {
  const id = P.newMeetingId('Salary review Zoe Example', WHEN);
  for (let cut = STAMP.length + 1; cut <= id.length; cut += 1) {
    const { log } = reportOf({ lines: [line({ line: `open /x/${id.slice(0, cut)}…` }), line({ line: `open /x/${id.slice(0, cut)}` })] });
    assert.equal(codesIn(log).length, 2, log);
    assert.doesNotMatch(log, /1030-[a-z]+(?<!-call)[-…"]/, log);
  }
});

test('a folder renamed by hand is a call as well: spaces, quotes and punctuation in its name', () => {
  const ids = ['acme final offer', 'acme final', 'Jane\'s call, part 2', 'the "big" deal', 'a.b (c)'].map((name) => STAMP + name);
  for (const id of ids) assert.ok(P.isMeetingId(id));
  const lines = ids.flatMap((id) => [line({ meeting: id }), line({ error: `open '/x/${id}/info.json'` }), line({ error: `rmdir '/x/${id}'` })]);
  const left = /acme|final|offer|jane|part 2|big|deal|a\.b|\(c\)/i;
  const { json, log, all } = reportOf({ ids, lines });
  assert.doesNotMatch(all, left);
  assert.equal(new Set(codesIn(all)).size, ids.length);
  assert.equal(codesIn(log).length, lines.length);
  assert.equal(JSON.parse(json).recordings.length, ids.length);
  // Deleted since, so only the text around it says where the name ends.
  const gone = reportOf({ lines: ids.slice(0, 3).flatMap((id) => [line({ meeting: id }), line({ error: `open '/x/${id}/info.json'` })]) });
  assert.doesNotMatch(gone.log, left);
});

// Each [home, text, expected]: the forms a path takes in a log, whatever computer the tests run on.
// USERS keeps the made-up people out of this file as paths: release.test.mjs allows nobody's home folder in it.
const USERS = 'Users';
const HOMES = {
  'Windows, plain': [`C:\\${USERS}\\Example`, `path C:\\${USERS}\\Example\\x`, 'path ~\\x'],
  'Windows, in JSON': [`C:\\${USERS}\\Example`, JSON.stringify({ link: `C:\\${USERS}\\Example\\x.lnk` }), '{"link":"~\\\\x.lnk"}'],
  'Windows, in JSON inside JSON': [`C:\\${USERS}\\Example`, JSON.stringify({ line: JSON.stringify({ link: `C:\\${USERS}\\Example\\x` }) }), '{"line":"{\\"link\\":\\"~\\\\\\\\x\\"}"}'],
  'Windows, the folder alone in JSON': [`C:\\${USERS}\\Example`, JSON.stringify({ cwd: `C:\\${USERS}\\Example` }), '{"cwd":"~"}'],
  'Windows, forward slashes': [`C:\\${USERS}\\Example`, `C:/${USERS}/Example/x`, '~/x'],
  'Windows, a file link': [`C:\\${USERS}\\Example`, `at file:///C:/${USERS}/Example/x.js:1:2`, 'at file:///~/x.js:1:2'],
  'Windows, percent-encoded': [`C:\\${USERS}\\Example Person`, encodeURIComponent(`C:\\${USERS}\\Example Person\\x`), '~%5Cx'],
  'Windows, another case': [`C:\\${USERS}\\Example`, `c:\\${USERS.toLowerCase()}\\EXAMPLE\\x`, '~\\x'],
  'Windows, a space': [`C:\\${USERS}\\Example Person`, JSON.stringify({ a: `C:\\${USERS}\\Example Person\\x`, b: `file:///C:/${USERS}/Example%20Person/x` }), '{"a":"~\\\\x","b":"file:///~/x"}'],
  'Windows, an accent': [`C:\\${USERS}\\Zoé`, JSON.stringify({ a: `C:\\${USERS}\\Zoé\\x`, b: `C:\\${USERS.toUpperCase()}\\ZOÉ\\x`, c: `file:///C:/${USERS}/Zo%C3%A9/x`, d: `C:\\${USERS}\\Zoe\u0301\\x` }), '{"a":"~\\\\x","b":"~\\\\x","c":"file:///~/x","d":"~\\\\x"}'],
  'Windows, another script': [`C:\\${USERS}\\王小明`, JSON.stringify({ a: `C:\\${USERS}\\王小明\\x`, b: `file:///C:/${USERS}/${encodeURI('王小明')}/x` }), '{"a":"~\\\\x","b":"file:///~/x"}'],
  'Windows, the short name': [`C:\\${USERS}\\Example Person`, JSON.stringify({ tmp: `C:\\${USERS}\\EXAMPL~1\\AppData\\Local\\Temp` }), '{"tmp":"~\\\\AppData\\\\Local\\\\Temp"}'],
  'Windows, the short name of a name with a dot': [`C:\\${USERS}\\example.person`, JSON.stringify({ tmp: `C:\\${USERS}\\EXAMPL~1.PER\\AppData` }), '{"tmp":"~\\\\AppData"}'],
  'Windows, a network home': ['\\\\server\\homes\\Example', JSON.stringify({ a: '\\\\server\\homes\\Example\\x' }), '{"a":"~\\\\x"}'],
  'Windows, a longer name': [`C:\\${USERS}\\Ann`, JSON.stringify({ a: `C:\\${USERS}\\Ann\\x`, b: `C:\\${USERS}\\Anna\\x`, c: `C:\\${USERS}\\Ann.CORP\\x`, d: `C:/${USERS}/Ann%20B/x` }), `{"a":"~\\\\x","b":"C:\\\\${USERS}\\\\Anna\\\\x","c":"C:\\\\${USERS}\\\\Ann.CORP\\\\x","d":"C:/${USERS}/Ann%20B/x"}`],
  'macOS, a longer name': [`/${USERS}/ann`, `/${USERS}/ann/x /${USERS}/anna/x /${USERS}/ann-b/x '/${USERS}/ann'`, `~/x /${USERS}/anna/x /${USERS}/ann-b/x '~'`],
  'macOS, a file link with an accent': [`/${USERS}/zoé`, `file:///${USERS}/zo%C3%A9/x and /${USERS}/zoe\u0301/x`, 'file://~/x and ~/x'],
  'Linux, percent-encoded': ['/home/example', encodeURIComponent('/home/example/x'), '~%2Fx'],
};
for (const [name, [home, text, expected]] of Object.entries(HOMES)) {
  test(`the home folder is ~: ${name}`, () => assert.equal(D.redact(text, home), expected));
}

test('without a home folder nothing is taken for one, and a plain path on this computer still is', () => {
  for (const none of ['', '/', null]) assert.equal(D.redact('/usr/lib and C:\\x', none), '/usr/lib and C:\\x');
  assert.equal(D.redact(JSON.stringify({ file: path.join(os.homedir(), 'x') })).includes(JSON.stringify(os.homedir()).slice(1, -1)), false);
});

test('a display is in the report by its number, never by its own name', () => {
  const dir = tmp();
  const names = ['Zoe\'s TV', 'The "big" Zoe', 'Zoe. Recording'];
  const said = [...names, 'Display 2'].flatMap((name) => [`${name} isn't connected. Recording audio only.`, `Couldn't record ${name}. Recording audio only.`]);
  const others = ["Couldn't record that window. Audio only.", 'The live transcript is back.'];
  fs.writeFileSync(path.join(dir, 'recorder.log'), [...said, ...others].map((msg) => line({ msg })).join(''));
  const screen = { available: true, live: false, state: 'next', app: 'Display 2', display: 2, label: 'Zoe\'s TV', on: true };
  const facts = { recorder: { status: 'idle', sending: null, screen } };
  const files = D.collectReport('CM-261030-ABCD', { facts, logDir: dir });
  const { label, ...kept } = screen;
  assert.deepEqual(JSON.parse(files['report.json']).recorder, { status: 'idle', sending: null, screen: kept });
  assert.equal(screen.label, label, 'the app\'s own state is not changed');
  const messages = files['logs/recorder.log'].toString().trim().split('\n').map((l) => JSON.parse(l).msg);
  const nameless = names.flatMap(() => ["A display isn't connected. Recording audio only.", "Couldn't record a display. Recording audio only."]);
  assert.deepEqual(messages, [...nameless, ...said.slice(-2), ...others]);
});

test('two reports give the same call different codes, so a name can\'t be guessed and checked', () => {
  const id = P.newMeetingId('Weekly', WHEN);
  const codes = Array.from({ length: 5 }, () => codesIn(reportOf({ ids: [id], lines: [line({ meeting: id })] }).all)).map((found) => {
    assert.equal(found.length, 2);
    assert.equal(found[0], found[1]);
    return found[0];
  });
  assert.equal(new Set(codes).size, 5);
});

test('dates, days, log names and capture ids are left as they are', () => {
  const text = 'recorder-2026-10-30.log recorder-2026-10-30-2.log 2026-10-30T10:30:00.000Z cap-0f8fad5b-d9cb-469f-a165-70867728950e 2026-10-30';
  assert.equal(D.redact(text, '/Users/alex'), text);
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
