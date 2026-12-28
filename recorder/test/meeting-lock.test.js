'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const lib = path.join(__dirname, '../lib');
const L = require('../lib/meeting-lock');

const mac = process.platform === 'darwin', win = process.platform === 'win32', linux = process.platform === 'linux';
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
const env = extra => ({ ...process.env, CALL_MD_DEV: '1', ...extra });

// Another profile or launch: a process of its own, with what the system tells it replaced first.
const FAKES = `
  const cp = require('node:child_process'), os = require('node:os'), real = cp.execFile;
  const say = JSON.parse(process.env.FAKE || '{}');
  if (say.host) os.hostname = () => say.host;
  cp.execFile = (file, args, options, done) => {
    if (say.blocked) return setImmediate(done, Object.assign(new Error('blocked'), { code: 'EPERM' }));
    if (say.boot && /sysctl/.test(file)) return setImmediate(done, null, say.boot);
    if (say.noStart && (file === '/bin/ps' || /powershell/.test(file)) && !args.join(' ').includes(String(process.pid))) return setImmediate(done, new Error('no answer'));
    return real(file, args, options, done);
  };
  const L = require(${JSON.stringify(path.join(lib, 'meeting-lock'))});
  if (process.env.PROFILE) L.useProfile(process.env.PROFILE);
`;
async function hold(fake = {}, extra = {}, dir) {
  const child = spawn(process.execPath, ['-e', FAKES + `L.learn().then(() => {
    ${dir ? `L.acquire(${JSON.stringify(dir)});` : ''}
    process.stdout.write(L.token() + '\\n');
  }); setInterval(() => {}, 1000);`], { env: env({ FAKE: JSON.stringify(fake), ...extra }), stdio: ['ignore', 'pipe', 'inherit'] });
  const [data] = await once(child.stdout, 'data');
  return { holder: String(data).trim(), kill: async () => { child.kill('SIGKILL'); await once(child, 'exit'); } };
}
function ask(holder, fake = {}, extra = {}) {
  const run = spawnSync(process.execPath, ['-e', FAKES + `L.investigate(process.argv[1]).then(dead => console.log(dead));`, holder],
    { env: env({ FAKE: JSON.stringify(fake), ...extra }), encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim() === 'true';
}
const change = (holder, values) => {
  const names = ['host', 'boot', 'pid', 'start', 'run', 'thread', 'profile', 'folder', 'id'];
  return holder.split('.').map((part, i) => values[names[i]] ?? part).join('.');
};
const F = 'f'.repeat(12);

test('A live holder stays alive when the boot value or the start time cannot be trusted, and a dead one is found', async () => {
  const other = await hold();
  try {
    assert.equal(ask(other.holder), false);
    if (mac) assert.equal(ask(other.holder, { boot: 'another boot' }), false);
    if (!linux) assert.equal(ask(change(other.holder, { boot: F })), false);
    if (!linux) assert.equal(ask(other.holder, { noStart: true }), false);
    assert.equal(ask(other.holder, { blocked: true }), false);
    const { start } = L.parse(other.holder);
    assert.equal(ask(change(other.holder, { start: String(BigInt(start) - 5n) })), true, 'the pid belongs to another process now');
    assert.equal(ask(change(other.holder, { start: '0' })), false);
    if (mac) assert.equal(ask(change(other.holder, { start: '0', boot: F })), true, 'without a start time, another boot proves it');
    if (win) assert.equal(L.parse(other.holder).boot, '0');
  } finally { await other.kill(); }
  assert.equal(ask(other.holder), true);
  if (mac) assert.equal(ask(other.holder, { boot: 'another boot' }), true);
});

test('A holder that is malformed or from another computer is never taken for dead', async () => {
  const other = await hold();
  await other.kill();
  assert.equal(ask(other.holder), true);
  assert.equal(ask(change(other.holder, { host: F, boot: F, profile: F, folder: F })), false);
  for (const text of ['', 'x', other.holder + 'x', other.holder.split('.').slice(1).join('.'), change(other.holder, { pid: '0' }), change(other.holder, { pid: '2147483648' })]) {
    assert.equal(ask(text), false, text);
  }
});

test('A changed computer name after a crash leaves no lock behind', async () => {
  const profile = folder(), dir = path.join(folder(), 'index.lock');
  const old = await hold({ host: 'old-name' }, { PROFILE: profile }, dir);
  // Only the profile can prove it here: no boot value.
  const renamed = change(old.holder, { boot: '0' });
  const now = { host: 'new-name' };
  assert.equal(ask(renamed, now, { PROFILE: profile }), false);
  await old.kill();
  assert.equal(ask(renamed, now, { PROFILE: folder() }), false);
  assert.equal(ask(renamed, now, { PROFILE: profile }), true);
  const run = spawnSync(process.execPath, ['-e', FAKES + `L.investigateLocks([process.argv[1]]).then(() => L.acquire((L.prepare(process.argv[1]), process.argv[1]))())`, dir],
    { env: env({ FAKE: JSON.stringify(now), PROFILE: profile }), encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(dir), false);
});

test("The CLI's gate is not taken as the app's own", async () => {
  const profile = folder(), dir = path.join(folder(), 'gate.lock');
  const cli = await hold({}, { PROFILE: profile }, dir);
  try {
    assert.equal(ask(cli.holder, {}, { PROFILE: profile }), false);
    L.useProfile(profile);
    await L.investigateLocks([dir]);
    assert.throws(() => L.prepare(dir), { code: 'EBUSY' });
  } finally { await cli.kill(); }
  await L.investigateLocks([dir]);
  L.prepare(dir);
  assert.equal(fs.existsSync(dir), false);
});

test('A claim made while the system cannot be asked holds as long as its process, and no longer', async () => {
  const other = await hold({ blocked: true });
  try {
    if (!linux) assert.equal(L.parse(other.holder).start, '0');
    assert.equal(ask(other.holder), false);
    assert.equal(ask(other.holder, { blocked: true }), false);
  } finally { await other.kill(); }
  assert.equal(ask(other.holder, { blocked: true }), true);
});

test('The main thread never waits for the system: an unknown holder counts as alive until it was asked about', async t => {
  const other = await hold();
  try {
    const reused = change(other.holder, { start: String(BigInt(L.parse(other.holder).start) - 5n) });
    const cp = require('node:child_process');
    for (const name of ['execFileSync', 'execSync', 'spawnSync']) t.mock.method(cp, name, assert.fail);
    assert.equal(L.abandoned(reused), linux); // Linux keeps it in memory
    assert.equal(await L.investigate(reused), true);
    assert.equal(L.abandoned(reused), true);
  } finally { await other.kill(); }
});

test('A lock made by a stopped thread is cleared only after that thread has ended', async () => {
  const dir = path.join(folder(), 'gate.lock');
  const thread = new Worker(`const L = require(${JSON.stringify(path.join(lib, 'meeting-lock'))});
    L.acquire(${JSON.stringify(dir)}); require('node:worker_threads').parentPort.postMessage(L.token()); setInterval(() => {}, 1000);`,
  { eval: true, workerData: { callmdHolder: L.holder() } });
  const [holder] = await once(thread, 'message');
  assert.equal(L.parse(holder).run, L.parse(L.token()).run);
  assert.notEqual(L.parse(holder).thread, L.parse(L.token()).thread);
  const { threadId } = thread;
  assert.throws(() => L.prepare(dir), { code: 'EBUSY' });
  await thread.terminate();
  assert.throws(() => L.prepare(dir), { code: 'EBUSY' });
  L.threadEnded(threadId);
  L.prepare(dir);
  assert.equal(fs.existsSync(dir), false);
  // A thread that doesn't know its launch would clear the main thread's locks.
  const stranger = new Worker(`require(${JSON.stringify(path.join(lib, 'meeting-lock'))})`, { eval: true });
  const [error] = await once(stranger, 'error');
  assert.match(error.message, /holder of its launch/);
});

test('The same pid and start ticks after a restart are not taken for the old recorder', { skip: !linux && 'Linux only' }, async () => {
  const other = await hold();
  try {
    assert.equal(ask(other.holder), false);
    assert.equal(ask(change(other.holder, { boot: F })), true);
  } finally { await other.kill(); }
});

test('A lock whose folder goes away with its drive is removed once that is back, also for another thread, and never one that somebody else took meanwhile', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const away = (before) => {
    const root = folder(), dir = path.join(root, 'lock'), release = L.acquire(dir), [holder] = fs.readdirSync(dir);
    fs.renameSync(root, root + '-away');
    release();
    t.mock.timers.tick(60_000);
    before?.(path.join(root + '-away', 'lock'), holder);
    fs.renameSync(root + '-away', root);
    return dir;
  };
  const back = away();
  assert.equal(fs.readdirSync(back).length, 1);
  t.mock.timers.tick(5000); // nobody here asks for it: another thread could be waiting
  assert.equal(fs.existsSync(back), false);
  const again = away();
  L.acquire(again, L.prepare(again))(); // and whoever asks here gets it at once
  assert.equal(fs.existsSync(again), false);
  const other = change(L.token(), { host: F, profile: F }), taken = away((dir, holder) => fs.renameSync(path.join(dir, holder), path.join(dir, other)));
  t.mock.timers.tick(60_000);
  assert.deepEqual(fs.readdirSync(taken), [other], 'another computer has it');
  assert.throws(() => L.prepare(taken), { code: 'EBUSY' });
});

test('A lock on a drive that never comes back is looked for about every five seconds, and holds up no exit', t => {
  const { setTimeout: real } = globalThis, timers = [];
  t.mock.method(globalThis, 'setTimeout', (run, ms) => { const timer = real(run, 1e6); timers.push({ run, ms, timer }); return timer; });
  const root = folder(), release = L.acquire(path.join(root, 'lock'));
  fs.rmSync(root, { recursive: true });
  release();
  for (let n = 0; n < 20; n += 1) {
    assert.equal(timers.length, n + 1, 'one try at a time');
    assert.equal(timers[n].timer.hasRef(), false);
    timers[n].run();
  }
  assert.deepEqual(timers.slice(0, 10).map(({ ms }) => ms), [20, 40, 80, 160, 320, 640, 1280, 2560, 5000, 5000]);
  assert.ok(timers.slice(9).every(({ ms }) => ms === 5000));
});

test('Our own pid from an older launch is dead', () => {
  assert.equal(L.abandoned(change(L.token(), { run: F })), true);
  assert.equal(L.abandoned(L.token()), false);
});

test('A lock that vanishes or cannot be looked at is busy, and says nothing about the call', t => {
  const { readdirSync, lstatSync } = fs;
  for (const [name, real] of [['readdirSync', readdirSync], ['lstatSync', lstatSync]]) for (const code of ['ENOENT', 'EINVAL', 'EPERM', 'EIO']) {
    if (name === 'lstatSync' && code === 'ENOENT') continue; // then there is no lock
    const dir = path.join(folder(), 'gate');
    L.acquire(dir);
    const mock = t.mock.method(fs, name, (file, ...args) => {
      if (file === dir) throw Object.assign(new Error(code), { code });
      return real(file, ...args);
    });
    assert.throws(() => L.prepare(dir), { code: 'EBUSY' }, name + ' ' + code);
    mock.mock.restore();
    assert.equal(fs.readdirSync(dir).length, 1);
  }
});

test('A lock whose move was made but reported as failed is held once and let go again', t => {
  const dir = path.join(folder(), 'lock');
  const real = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    real(from, to);
    throw Object.assign(new Error('late'), { code: 'EIO', syscall: 'rename' });
  });
  const release = L.acquire(dir);
  mock.mock.restore();
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.throws(() => L.prepare(dir), { code: 'EBUSY' }, 'it is held');
  release();
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), []);
});

test("Another computer's holder stays alive when this one can't give its data folder a number", () => {
  // Two computers with other names and the same user name: the same path, not the same folder.
  for (const fake of ['', 'refuses', 'linux']) {
    if (fake === 'linux' && win) continue;
    const temp = folder(), data = path.join(temp, 'data'), calls = path.join(temp, 'calls');
    const run = (host, code) => {
      const r = spawnSync(process.execPath, ['--require', path.join(__dirname, 'fake-drive.cjs'), '-e', `require('node:os').hostname = () => '${host}';
        const fs = require('node:fs');
        require('./drive').ask(fs.realpathSync(${JSON.stringify(calls)})).then(() => { // the calls folder is asked about first, as in the app
          const L = require('./meeting-lock'); L.useProfile(${JSON.stringify(data)}); ${code} });`], { cwd: lib, encoding: 'utf8', timeout: 20000, env: env({ CALLMD_FAKE_DRIVE: fake }) });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    fs.mkdirSync(data);
    fs.mkdirSync(calls);
    const there = change(run('computer-a', 'L.learn().then(() => console.log(L.token()))'), { boot: F });
    fs.renameSync(data, data + '-a');
    fs.mkdirSync(data);
    assert.equal(run('computer-b', `L.investigate('${there}').then(dead => console.log(dead))`), 'false', fake || 'this disk');
  }
});
