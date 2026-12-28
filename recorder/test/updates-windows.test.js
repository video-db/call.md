'use strict';

// Call.md's self-update on Windows: latest-win.json, a zip holding the installer, and the installer
// run silently when Call.md quits. Runs on any system: the zip is made and read with this
// computer's tar (bsdtar reads zips, as Windows' own tar.exe does) and the installer is never run.
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createUpdater, WIN_FEED_URL, WIN_UNINSTALLER, winInstallerName } = require('../lib/updates');

const tar = ['/usr/bin/tar', '/bin/tar'].find((t) => fs.existsSync(t));
const zipTool = ['/usr/bin/zip'].find((t) => fs.existsSync(t));
const run = zipTool && tar ? test : test.skip;
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519'); // a test key only
const sign = (payload) => {
  const text = JSON.stringify(payload);
  return { payload: text, signature: crypto.sign(null, Buffer.from(text), privateKey).toString('base64') };
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** An installed Call.md folder, and a release 2.0.9 whose zip holds its installer. */
function stage({ uninstaller = true, entries = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-winupd-'));
  const appPath = path.join(root, 'Programs', 'Call.md');
  fs.mkdirSync(appPath, { recursive: true });
  fs.writeFileSync(path.join(appPath, 'Call.md.exe'), 'old');
  if (uninstaller) fs.writeFileSync(path.join(appPath, WIN_UNINSTALLER), 'u');
  const made = path.join(root, 'made');
  fs.mkdirSync(made);
  const names = entries || [winInstallerName('2.0.9')];
  for (const n of names) fs.writeFileSync(path.join(made, n), `installer ${n}`);
  const zip = path.join(root, 'update.zip');
  execFileSync(zipTool, ['-j', '-X', '-q', zip, ...names.map((n) => path.join(made, n))]);
  const body = fs.readFileSync(zip);
  const url = 'https://artifacts.videodb.io/call.md/v2.0.9/call.md-2.0.9-win-x64.zip';
  const feed = sign({ version: '2.0.9', platform: 'win32', files: { x64: { url, sha256: sha(body), size: body.length } } });
  const asked = [];
  const fetchImpl = async (u) => {
    asked.push(u);
    if (u === WIN_FEED_URL) return new Response(JSON.stringify(feed));
    if (u === url) return new Response(body);
    return new Response('', { status: 404 });
  };
  const spawned = [];
  const spawnImpl = (file, args, opts) => {
    spawned.push({ file, args, opts });
    return { on() {}, unref() {} };
  };
  const updater = (version = '2.0.1', extra = {}) =>
    createUpdater({ version, appPath, updatesDir: path.join(root, 'updates'), platform: 'win32', arch: 'x64', fetchImpl, publicKey, spawnImpl, tarPath: tar, ...extra });
  return { root, appPath, asked, spawned, updater, feed };
}

run('Windows reads latest-win.json, downloads the zip and finds its installer', async () => {
  const s = stage();
  const u = s.updater();
  await u.checkNow();
  assert.deepEqual(u.shown(), { state: 'ready', version: '2.0.9' });
  assert.equal(s.asked[0], WIN_FEED_URL);
  assert.equal(u.hasUpdate(), true);
});

run('when Call.md quits, the installer runs silently, reopening Call.md only when asked', async () => {
  const s = stage();
  const u = s.updater();
  await u.checkNow();
  assert.equal(await u.applyOnQuit({ reopen: true }), true);
  assert.equal(s.spawned.length, 1);
  assert.equal(path.basename(s.spawned[0].file), winInstallerName('2.0.9'));
  assert.deepEqual(s.spawned[0].args, ['--updated', '/S', '--force-run']);
  assert.equal(s.spawned[0].opts.detached, true);
  const quiet = stage();
  const q = quiet.updater();
  await q.checkNow();
  await q.applyOnQuit({ reopen: false });
  assert.deepEqual(quiet.spawned[0].args, ['--updated', '/S']);
});

run('an update held just before it goes in starts nothing and counts as no try; the next quit puts it in', async () => {
  const s = stage();
  const u = s.updater();
  await u.checkNow();
  const tried = path.join(s.root, 'updates', '2.0.9', 'tried');
  for (let quit = 0; quit < 3; quit += 1) { // two failed tries would drop the version
    assert.equal(await u.applyOnQuit({ reopen: true, held: async () => ['saving'] }), false);
    assert.deepEqual(s.spawned, []);
    assert.equal(fs.existsSync(tried), false);
    assert.equal(u.hasUpdate(), true);
    assert.deepEqual(u.shown(), { state: 'ready', version: '2.0.9' });
  }
  // The next launch finds it on this computer, with nothing counted against it.
  const next = s.updater();
  next.tidy();
  await next.checkNow();
  assert.equal(next.hasUpdate(), true);
  assert.equal(s.asked.filter((url) => url.endsWith('.zip')).length, 1, 'not downloaded again');
  assert.equal(await next.applyOnQuit({ reopen: false, held: async () => [] }), true);
  assert.equal(s.spawned.length, 1);
  assert.equal(fs.existsSync(tried), true);
});

run('a copy the installer did not put there (no uninstaller beside it) does not update itself', async () => {
  const s = stage({ uninstaller: false });
  const u = s.updater();
  await u.checkNow();
  assert.deepEqual(u.shown(), { state: 'unavailable' });
  assert.equal(s.asked.length, 0);
});

run('a zip holding anything but this version’s installer is refused', async () => {
  const s = stage({ entries: [winInstallerName('2.0.9'), 'extra.dll'] });
  const u = s.updater();
  await u.checkNow();
  assert.deepEqual(u.shown(), { state: 'failed' });
  assert.equal(u.hasUpdate(), false);
});

run('an installer that ran but left the older version counts as a failure; after two, that version is left', async () => {
  const s = stage();
  const dir = path.join(s.root, 'updates', '2.0.9');
  for (let i = 0; i < 2; i += 1) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tried'), '1');
    s.updater('2.0.1').tidy();
  }
  const counts = JSON.parse(fs.readFileSync(path.join(s.root, 'updates', 'failures.json'), 'utf8'));
  assert.equal(counts['2.0.9'], 2);
  assert.equal(fs.existsSync(dir), false);
  // And when it did go in, the folder goes and nothing is counted.
  const t = stage();
  const d = path.join(t.root, 'updates', '2.0.9');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'tried'), '1');
  t.updater('2.0.9').tidy();
  assert.equal(fs.existsSync(d), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.root, 'updates', 'failures.json'), 'utf8')), {});
});

run('a check that failed is reported, once each; no connection, and nothing newer, are not', async () => {
  const failures = async (s, extra = {}, version = undefined) => {
    const seen = [];
    await s.updater(version, { onFailed: (stage) => seen.push(stage), ...extra }).check();
    return seen;
  };
  const answer = (body, init) => async () => new Response(body, init);
  assert.deepEqual(await failures(stage()), [], 'an update is ready');
  assert.deepEqual(await failures(stage(), {}, '2.0.9'), [], 'up to date');
  assert.deepEqual(await failures(stage(), { fetchImpl: async () => { throw new TypeError('fetch failed'); } }), [], 'offline');
  const page = (status) => answer('<html>Sign in to the Wi-Fi</html>', { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
  for (const status of [200, 511]) assert.deepEqual(await failures(stage(), { fetchImpl: page(status) }), [], `a hotel's sign-in page, ${status}`);
  assert.deepEqual(await failures(stage(), { fetchImpl: page(404) }), ['check'], 'the feed is missing');
  assert.deepEqual(await failures(stage({ uninstaller: false })), [], 'a copy that cannot update itself');
  const cut = stage();
  const lost = async (url) => (url === WIN_FEED_URL ? new Response(JSON.stringify(cut.feed)) : new Response(new ReadableStream({ start(c) { c.error(new TypeError('terminated')); } })));
  assert.deepEqual(await failures(cut, { fetchImpl: lost }), [], 'cut off during the download');
  assert.deepEqual(await failures(stage(), { fetchImpl: answer('', { status: 503 }) }), ['check']);
  assert.deepEqual(await failures(stage(), { fetchImpl: answer('{"payload":"x"}') }), ['check'], 'not signed by Call.md');
  assert.deepEqual(await failures(stage({ entries: [winInstallerName('2.0.9'), 'extra.dll'] })), ['check'], 'a download that is no good');
  const s = stage();
  await s.updater('2.0.1', { fetchImpl: answer('', { status: 503 }), onFailed() { throw new Error('analytics'); } }).check(); // never in the updater's way
});

run('an update that did not go in is reported once: at Quit, or by the next launch when only that can tell', async () => {
  const s = stage();
  const seen = [];
  const onFailed = (stage) => seen.push(stage);
  const u = s.updater('2.0.1', { onFailed, spawnImpl() { throw new Error('blocked'); } });
  await u.check();
  assert.equal(await u.applyOnQuit({ held: async () => ['saving'] }), false);
  assert.deepEqual(seen, [], 'it only waits');
  assert.equal(await u.applyOnQuit(), false);
  assert.deepEqual(seen, [], 'the installer was tried: the next launch tells');
  s.updater('2.0.1', { onFailed }).tidy();
  s.updater('2.0.1', { onFailed }).tidy();
  assert.deepEqual(seen, ['apply'], 'once, however often Call.md opens');

  const changed = stage();
  const c = changed.updater('2.0.1', { onFailed });
  await c.check();
  fs.appendFileSync(path.join(changed.root, 'updates', '2.0.9', 'update.zip'), 'x');
  assert.equal(await c.applyOnQuit(), false);
  assert.deepEqual(seen, ['apply', 'apply'], 'the download changed after it was checked');
  changed.updater('2.0.1', { onFailed }).tidy();
  assert.equal(seen.length, 2);

  const done = stage();
  const d = done.updater('2.0.1', { onFailed });
  await d.check();
  assert.equal(await d.applyOnQuit(), true);
  done.updater('2.0.9', { onFailed }).tidy();
  assert.equal(seen.length, 2, 'it went in');
});
