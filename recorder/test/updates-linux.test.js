'use strict';

// Call.md's self-update on Linux: latest-linux.json, a zip holding the Debian package, and the
// package put in through pkexec and the app's root-owned helper when Call.md quits. Runs on any
// system with zip and python3: the package's fields are stood in for, and nothing is installed.
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createUpdater, LINUX_FEED_URL, LINUX_HELPER, LINUX_INSTALL_SCRIPT, linuxPackageName } = require('../lib/updates');

const zipTool = ['/usr/bin/zip'].find((t) => fs.existsSync(t));
const python = ['/usr/bin/python3'].find((t) => fs.existsSync(t));
const run = zipTool && python ? test : test.skip;
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519'); // a test key only
const sign = (payload) => {
  const text = JSON.stringify(payload);
  return { payload: text, signature: crypto.sign(null, Buffer.from(text), privateKey).toString('base64') };
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const uid = typeof process.getuid === 'function' ? process.getuid() : 0;

/** An installed /opt/Call.md with its helper, and a release 2.0.9 whose zip holds its package. */
function stage({ helper = true, helperMode = 0o755, entries = null, fields = 'Package: call-md\nVersion: 2.0.9\nArchitecture: amd64' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-linupd-'));
  const appPath = path.join(root, 'opt', 'Call.md');
  fs.mkdirSync(path.join(appPath, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(appPath, 'call-md'), 'old');
  if (helper) {
    fs.writeFileSync(path.join(appPath, LINUX_HELPER), '#!/bin/sh\n');
    fs.chmodSync(path.join(appPath, LINUX_HELPER), helperMode);
  }
  const pkexec = path.join(root, 'pkexec');
  fs.writeFileSync(pkexec, '');
  const made = path.join(root, 'made');
  fs.mkdirSync(made);
  const names = entries || [linuxPackageName('2.0.9')];
  for (const n of names) fs.writeFileSync(path.join(made, n), `package ${n}`);
  const zip = path.join(root, 'update.zip');
  execFileSync(zipTool, ['-j', '-X', '-q', zip, ...names.map((n) => path.join(made, n))]);
  const body = fs.readFileSync(zip);
  const url = 'https://artifacts.videodb.io/call.md/v2.0.9/call.md-2.0.9-linux-x64.zip';
  const feed = sign({ version: '2.0.9', platform: 'linux', files: { x64: { url, sha256: sha(body), size: body.length } } });
  const asked = [];
  const fetchImpl = async (u) => {
    asked.push(u);
    if (u === LINUX_FEED_URL) return new Response(JSON.stringify(feed));
    if (u === url) return new Response(body);
    return new Response('', { status: 404 });
  };
  const spawned = [];
  const spawnImpl = (file, args, opts) => {
    spawned.push({ file, args, opts });
    return { on(event, fn) { if (event === 'spawn') setImmediate(fn); }, unref() {} };
  };
  const updater = (version = '2.0.1', extra = {}) =>
    createUpdater({
      version, appPath, updatesDir: path.join(root, 'updates'), platform: 'linux', arch: 'x64', fetchImpl, publicKey, spawnImpl,
      pythonPath: python, pkexecPath: pkexec, rootUid: uid, execPath: path.join(appPath, 'call-md'), pid: 4242,
      debFields: async () => fields, ...extra,
    });
  return { root, appPath, pkexec, asked, spawned, updater, sum: sha(body), debSum: sha(Buffer.from(`package ${names[0]}`)) };
}

run('Linux reads latest-linux.json, downloads the zip and finds its package', async () => {
  const s = stage();
  const u = s.updater();
  await u.checkNow();
  assert.deepEqual(u.shown(), { state: 'ready', version: '2.0.9' });
  assert.equal(s.asked[0], LINUX_FEED_URL);
  assert.equal(u.hasUpdate(), true);
});

run('when Call.md quits, the install script runs pkexec with the helper, the package, its version and checksum', async () => {
  const s = stage();
  const u = s.updater();
  await u.checkNow();
  assert.equal(await u.applyOnQuit({ reopen: true }), true);
  assert.equal(s.spawned.length, 1);
  const { file, args, opts } = s.spawned[0];
  assert.equal(file, '/bin/sh');
  assert.equal(fs.readFileSync(args[0], 'utf8'), LINUX_INSTALL_SCRIPT);
  assert.deepEqual(args.slice(1, 4), ['4242', s.pkexec, path.join(s.appPath, LINUX_HELPER)]);
  assert.equal(path.basename(args[4]), linuxPackageName('2.0.9'));
  assert.deepEqual(args.slice(5, 9), ['2.0.9', s.debSum, path.join(s.appPath, 'call-md'), '1']);
  assert.equal(opts.detached, true);
  const quiet = stage();
  const q = quiet.updater();
  await q.checkNow();
  await q.applyOnQuit({ reopen: false });
  assert.equal(quiet.spawned[0].args[8], '0');
});

run('the checksum handed to the helper is the package’s own (the feed names the zip’s), from the zip checked against the feed', async () => {
  const s = stage();
  const u = s.updater();
  await u.checkNow();
  await u.applyOnQuit({ reopen: false });
  assert.equal(s.spawned[0].args[6], s.debSum);
  assert.notEqual(s.spawned[0].args[6], s.sum);
});

run('a copy without a helper that only root can change, or without pkexec, does not update itself', async () => {
  for (const s of [stage({ helper: false }), stage({ helperMode: 0o777 })]) {
    const u = s.updater();
    await u.checkNow();
    assert.deepEqual(u.shown(), { state: 'unavailable' });
    assert.equal(s.asked.length, 0);
  }
  const s = stage();
  fs.rmSync(s.pkexec);
  const u = s.updater();
  await u.checkNow();
  assert.deepEqual(u.shown(), { state: 'unavailable' });
});

run('a zip holding anything but this version’s package, or a package that is not this Call.md, is refused', async () => {
  const cases = [
    stage({ entries: [linuxPackageName('2.0.9'), 'extra.sh'] }),
    stage({ entries: [linuxPackageName('2.0.8')] }),
    stage({ fields: 'Package: other\nVersion: 2.0.9\nArchitecture: amd64' }),
    stage({ fields: 'Package: call-md\nVersion: 2.0.8\nArchitecture: amd64' }),
    stage({ fields: 'Package: call-md\nVersion: 2.0.9\nArchitecture: arm64' }),
  ];
  for (const s of cases) {
    const u = s.updater();
    await u.checkNow();
    assert.deepEqual(u.shown(), { state: 'failed' });
    assert.equal(u.hasUpdate(), false);
  }
});

run('a feed signed for another system is not believed', async () => {
  const s = stage();
  const u = createUpdater({
    version: '2.0.1', appPath: s.appPath, updatesDir: path.join(s.root, 'updates'), platform: 'linux', arch: 'x64', publicKey,
    pythonPath: python, pkexecPath: s.pkexec, rootUid: uid, debFields: async () => '',
    fetchImpl: async () => new Response(JSON.stringify(sign({ version: '2.0.9', platform: 'win32', files: {} }))),
  });
  await u.checkNow();
  assert.deepEqual(u.shown(), { state: 'failed' });
});

run('a cancelled or failed install counts; after two, that version is left; an installed one is tidied away', async () => {
  const s = stage();
  const dir = path.join(s.root, 'updates', '2.0.9');
  for (const result of ['cancelled', 'failed-100']) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result'), result);
    s.updater('2.0.1').tidy();
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.root, 'updates', 'failures.json'), 'utf8'))['2.0.9'], 2);
  assert.equal(fs.existsSync(dir), false);
  const t = stage();
  const d = path.join(t.root, 'updates', '2.0.9');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'result'), 'installed');
  t.updater('2.0.9').tidy();
  assert.equal(fs.existsSync(d), false);
});

run('an install that failed is reported; closing the password question is not; a script that cannot start is reported at once', async () => {
  const s = stage();
  const dir = path.join(s.root, 'updates', '2.0.9');
  const seen = [];
  const onFailed = (stage) => seen.push(stage);
  for (const [result, reported] of [['cancelled', 0], ['installed', 0], ['timeout', 1], ['not-authorized', 2], ['failed-100', 3]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result'), result);
    s.updater('2.0.1', { onFailed }).tidy();
    assert.deepEqual(seen, Array(reported).fill('apply'), result);
  }
  const t = stage();
  const u = t.updater('2.0.1', { onFailed, spawnImpl: (_file, args, opts) => spawn(path.join(t.root, 'no such program'), args, opts) });
  await u.check();
  assert.equal(await u.applyOnQuit({ reopen: true }), false, 'so Call.md opens again');
  assert.equal(seen.length, 4, 'known before Call.md exits');
  t.updater('2.0.1', { onFailed }).tidy();
  assert.equal(seen.length, 4, 'and once');
});

test('the install script waits for Call.md, maps pkexec’s answers, and reopens Call.md only when asked', () => {
  assert.match(LINUX_INSTALL_SCRIPT, /while kill -0 "\$PID"/);
  assert.match(LINUX_INSTALL_SCRIPT, /"\$PKEXEC" "\$HELPER" "\$DEB" "\$VERSION" "\$SHA"/);
  assert.match(LINUX_INSTALL_SCRIPT, /126\) echo "cancelled"/);
  assert.match(LINUX_INSTALL_SCRIPT, /127\) echo "not-authorized"/);
  assert.match(LINUX_INSTALL_SCRIPT, /if \[ "\$RELAUNCH" = "1" \]; then nohup "\$APP"/);
});
