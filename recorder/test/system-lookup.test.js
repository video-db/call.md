'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const cp = require('node:child_process');

// The Mac's questions, answered here on every system. Replaced before the modules take them.
const real = { execFile: cp.execFile, platform: Object.getOwnPropertyDescriptor(process, 'platform') };
const asked = [];
let answer; // what ps prints, or the error it ends with
cp.execFile = (file, args, options, done) => {
  asked.push({ file, args, env: options.env });
  if (file === '/usr/sbin/sysctl') return setImmediate(done, null, 'this boot\n');
  assert.equal(file, '/bin/ps');
  setImmediate(done, answer instanceof Error ? answer : null, answer instanceof Error ? '' : answer);
};
Object.defineProperty(process, 'platform', { ...real.platform, value: 'darwin' });
const lookup = require('../lib/system-lookup');
const L = require('../lib/meeting-lock');
test.after(() => {
  cp.execFile = real.execFile;
  Object.defineProperty(process, 'platform', real.platform);
});

const START = 'Thu Dec 24 13:57:48 2026    \n', SECONDS = String(Date.UTC(2026, 11, 24, 13, 57, 48) / 1000);
const UNREADABLE = ['', '\n', '-', 'Do 24 Dez 13:57:48 2026', 'jeu. 24 d\u00e9c. 13:57:48 2026', 'Thu Dec 24 13:57:48', 'Fri Dec 24 13:57:48 2026',
  'Thu Dec 32 13:57:48 2026', 'Thu Dec 24 25:57:48 2026', START.trim() + '\n' + START.trim(), 'Thu Jan  1 00:00:00 1970'];

test('A start time is read the same whatever the language and time zone', async () => {
  answer = START;
  asked.length = 0;
  assert.equal(await lookup.birth(4242), SECONDS);
  assert.deepEqual(asked, [{ file: '/bin/ps', args: ['-o', 'lstart=', '-p', '4242'], env: { LC_ALL: 'C', TZ: 'UTC' } }]);
  answer = 'Wed Dec  9 03:08:07 2026\n';
  assert.equal(await lookup.birth(4242), String(Date.UTC(2026, 11, 9, 3, 8, 7) / 1000), 'a day with one digit');
});

test('A process that is not there, or an answer that cannot be read, has no start time', async () => {
  answer = Object.assign(new Error('Command failed'), { code: 1 });
  assert.equal(await lookup.birth(4242), null);
  for (answer of UNREADABLE) assert.equal(await lookup.birth(4242), null, JSON.stringify(answer));
});

test('Only another start time proves a holder dead, never an answer that cannot be read', async () => {
  answer = START;
  await L.learn();
  // Another launch on this computer, with the number of a process that runs.
  const holder = start => {
    const [host, boot, , , , ...rest] = L.token().split('.');
    return [host, boot, process.ppid, start, 'f'.repeat(12), ...rest].join('.');
  };
  assert.equal(await L.investigate(holder(SECONDS)), false, 'the same second counts as the same process');
  const timeout = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });
  for (answer of [new Error('no answer'), timeout, ...UNREADABLE]) assert.equal(await L.investigate(holder('5')), false, String(answer));
  answer = START;
  assert.equal(await L.investigate(holder('5')), true);
});

// ps prints local time unless it is told otherwise: after a journey a live holder would look like another process.
test('A live process keeps its start time and its lock when the time zone or language changes', () => {
  const look = (env, holder = '') => {
    const run = cp.spawnSync(process.execPath, ['-e', `
      const L = require(${JSON.stringify(path.join(__dirname, '../lib/meeting-lock'))}), lookup = require(${JSON.stringify(path.join(__dirname, '../lib/system-lookup'))});
      const [pid, holder] = process.argv.slice(1);
      (async () => {
        await L.learn();
        const start = await lookup.birth(Number(pid));
        const [host, boot, , , , ...rest] = L.token().split('.');
        const made = holder || [host, boot, pid, start, 'f'.repeat(12), ...rest].join('.');
        console.log(JSON.stringify({ offset: new Date().getTimezoneOffset(), start, made, dead: await L.investigate(made) }));
      })();`, String(process.pid), holder], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const home = look({ TZ: 'Pacific/Auckland', LC_ALL: 'de_DE.UTF-8' });
  const away = look({ TZ: 'America/Los_Angeles', LC_ALL: 'fr_FR.UTF-8' }, home.made);
  assert.notEqual(home.offset, away.offset, 'the two zones are really different');
  assert.match(home.start, /^[1-9]\d*$/);
  assert.equal(away.start, home.start);
  assert.equal(home.dead, false);
  assert.equal(away.dead, false, 'its lock stays alive');
});

test('The real answer for this process', { skip: real.platform.value !== 'darwin' }, async t => {
  const { ps } = await new Promise(resolve => real.execFile('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)],
    { env: { LC_ALL: 'C', TZ: 'UTC' } }, (error, out) => resolve({ ps: error ? '' : out })));
  answer = ps;
  const start = Number(await lookup.birth(process.pid)), now = Date.now() / 1000;
  t.diagnostic(`started ${Math.round(now - start)} s ago`);
  assert.ok(start <= now && now - start < process.uptime() + 5);
});
