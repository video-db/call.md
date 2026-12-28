'use strict';

// Call.md's self-update: a signed feed, a checked download, and a swap that happens only when
// Call.md is idle. The swap runs for real on folders in a temporary directory; nothing is
// installed on this Mac and no app is opened.
require('./temp.cjs');
const test = process.platform === 'darwin' ? require('node:test') : require('node:test').skip;
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const {
  createUpdater,
  verifiedPayload,
  newer,
  sameCertificateAs,
  updateRequirement,
  developerIdRequirement,
  NEXT_BUNDLE_ID,
} = require('../lib/updates');
const { BUNDLE_ID } = require('../lib/after-update');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519'); // a test key only
// Stand-in apps never carry Call.md's own identity: macOS registers any app it finds, and a
// registered copy with Call.md's id can take the permissions meant for the real one.
const TEST_ID = 'io.videodb.callmd.recorder.updater-test';
const sign = (payload, key = privateKey) => {
  const text = JSON.stringify(payload);
  return {
    payload: text,
    signature: crypto.sign(null, Buffer.from(text), key).toString('base64'),
  };
};
const file = (extra) => ({
  url: 'https://artifacts.example/call-md.zip',
  sha256: 'a'.repeat(64),
  size: 10,
  ...extra,
});

test('versions are compared as numbers', () => {
  assert.equal(newer('2.3.10', '2.3.9'), true);
  assert.equal(newer('2.4.0', '2.3.99'), true);
  assert.equal(newer('2.3.9', '2.3.9'), false);
  assert.equal(newer('2.3.8', '2.3.9'), false);
});

test('only a feed signed with Call.md’s key, saying what an update must, is believed', () => {
  const good = { version: '2.3.10', files: { arm64: file() } };
  assert.deepEqual(verifiedPayload(sign(good), publicKey), good);
  // Changed after signing, or signed with another key: nothing.
  const tampered = sign(good);
  tampered.payload = tampered.payload.replace('2.3.10', '9.9.9');
  assert.equal(verifiedPayload(tampered, publicKey), null);
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  assert.equal(verifiedPayload(sign(good, other), publicKey), null);
  // Plain http is refused, except to this Mac; a hash or size that is not one is refused.
  assert.equal(
    verifiedPayload(
      sign({
        ...good,
        files: { arm64: file({ url: 'http://evil.example/z' }) },
      }),
      publicKey,
    ),
    null,
  );
  assert.ok(
    verifiedPayload(
      sign({
        ...good,
        files: { arm64: file({ url: 'http://127.0.0.1:9/z' }) },
      }),
      publicKey,
    ),
  );
  assert.equal(
    verifiedPayload(
      sign({ ...good, files: { arm64: file({ sha256: 'x' }) } }),
      publicKey,
    ),
    null,
  );
  assert.equal(
    verifiedPayload(sign({ ...good, version: 'latest' }), publicKey),
    null,
  );
  assert.equal(verifiedPayload({ payload: 'x' }, publicKey), null);
  assert.equal(verifiedPayload(null, publicKey), null);
});

// A stand-in Call.md.app: right bundle id and version, signed ad hoc as Call.md's builds are.
function fakeApp(where, version, marker, id = TEST_ID) {
  const app = path.join(where, 'Call.md.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(
    path.join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>Call.md</string>
<key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  fs.writeFileSync(
    path.join(app, 'Contents', 'MacOS', 'Call.md'),
    '#!/bin/sh\nexit 0\n',
    { mode: 0o755 },
  );
  if (marker) {
    fs.mkdirSync(path.join(app, 'Contents', 'Resources'));
    fs.writeFileSync(path.join(app, 'Contents', 'Resources', marker), marker);
  }
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '-r', '=designated => identifier "' + id + '"', app], {
    stdio: 'ignore',
  });
  return app;
}

async function serve(t, routes) {
  const server = http.createServer((req, res) => {
    const body = routes[req.url];
    if (body === undefined) return res.writeHead(404).end();
    res.writeHead(200).end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, { tamper = false, updateId = TEST_ID } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'call-md-update-'));
  t.after(() => {
    fs.chmodSync(path.join(root, 'Applications'), 0o755); // a failed test may leave it locked
    fs.rmSync(root, { recursive: true, force: true });
  });
  const installed = path.join(root, 'Applications');
  fs.mkdirSync(installed);
  const appPath = fakeApp(installed, '2.3.10', 'old-build');
  // The release: the new app zipped as the release step does it.
  const build = path.join(root, 'build');
  fs.mkdirSync(build);
  const zip = path.join(root, 'call-md.zip');
  execFileSync('/usr/bin/ditto', [
    '-c',
    '-k',
    '--keepParent',
    fakeApp(build, '2.3.11', 'new-build', updateId),
    zip,
  ]);
  const bytes = fs.readFileSync(zip);
  const base = await serve(t, {
    '/call-md.zip': tamper
      ? Buffer.concat([bytes, Buffer.from('x')]).subarray(1)
      : bytes,
    get '/latest-mac.json'() {
      return JSON.stringify(
        sign({
          platform: 'darwin', version: '2.3.11',
          files: {
            arm64: {
              url: `${base}/call-md.zip`,
              sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
              size: bytes.length,
            },
          },
        }),
      );
    },
  });
  return { root, appPath, base };
}

const make = (s, extra = {}) =>
  createUpdater({
    version: '2.3.10',
    appPath: s.appPath,
    updatesDir: path.join(s.root, 'updates'),
    feedUrl: `${s.base}/latest-mac.json`,
    publicKey,
    arch: 'arm64',
    bundleId: TEST_ID,
    ...extra,
  });

const waitFor = async (check, ms = 15000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
};

test('as Call.md quits the update is checked again, then swapped in once Call.md has exited', async (t) => {
  const s = await setup(t);
  const running = spawn('/bin/sleep', ['30']); // stands in for the running Call.md
  t.after(() => running.kill());
  const updater = make(s, { pid: running.pid });
  await updater.check();
  // An ordinary quit, not to reopen: the swap starts, and waits for Call.md to have gone.
  assert.equal(await updater.applyOnQuit({ reopen: false }), true);
  assert.equal(updater.hasUpdate(), false);
  const dir = path.join(s.root, 'updates', '2.3.11');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(
    fs.existsSync(path.join(dir, 'result')),
    false,
    'not while Call.md runs',
  );
  running.kill();
  await waitFor(() => fs.existsSync(path.join(dir, 'result')));
  assert.equal(
    fs.readFileSync(path.join(dir, 'result'), 'utf8').trim(),
    'installed',
  );
  assert.ok(
    fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'new-build')),
  );
  assert.ok(
    fs.existsSync(
      path.join(dir, 'previous.app', 'Contents', 'Resources', 'old-build'),
    ),
  );
  // The next launch, now 2.3.11, clears it all away.
  make(s, { version: '2.3.11' }).tidy();
  assert.equal(fs.existsSync(dir), false);
});

test('an update held just before it goes in starts nothing and stays ready; the next quit puts it in', async (t) => {
  const s = await setup(t);
  const running = spawn('/bin/sleep', ['30']);
  t.after(() => running.kill());
  const updater = make(s, { pid: running.pid });
  await updater.check();
  const dir = path.join(s.root, 'updates', '2.3.11');
  let asked = 0;
  assert.equal(await updater.applyOnQuit({ reopen: true, held: async () => { asked += 1; return ['saving', 'delivery']; } }), false);
  assert.equal(asked, 1);
  for (const file of ['install.sh', 'result', 'tried', 'previous.app']) assert.equal(fs.existsSync(path.join(dir, file)), false, file);
  assert.equal(updater.hasUpdate(), true);
  assert.equal(updater.shown().state, 'ready');
  assert.ok(fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'old-build')));
  assert.equal(await updater.applyOnQuit({ reopen: false, held: async () => [] }), true);
  running.kill();
  await waitFor(() => fs.existsSync(path.join(dir, 'result')));
  assert.equal(fs.readFileSync(path.join(dir, 'result'), 'utf8').trim(), 'installed');
  assert.ok(fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'new-build')));
});

test('a program of the old Call.md that still runs is left alone, and the update goes in', async (t) => {
  const s = await setup(t);
  const wrote = path.join(s.root, 'wrote');
  const program = path.join(s.appPath, 'Contents', 'MacOS', 'capture');
  fs.writeFileSync(program, '#!/bin/sh\nwhile :; do echo x >> "$1"; sleep 0.1; done\n', { mode: 0o755 });
  const capture = spawn(program, [wrote], { stdio: 'ignore' });
  t.after(() => capture.kill('SIGKILL'));
  await waitFor(() => fs.existsSync(wrote));
  const running = spawn('/bin/sleep', ['30']);
  t.after(() => running.kill());
  const updater = make(s, { pid: running.pid });
  await updater.check();
  assert.equal(await updater.applyOnQuit({ reopen: false }), true);
  running.kill();
  const result = path.join(s.root, 'updates', '2.3.11', 'result');
  await waitFor(() => fs.existsSync(result));
  assert.equal(fs.readFileSync(result, 'utf8').trim(), 'installed');
  const before = fs.statSync(wrote).size;
  await waitFor(() => fs.statSync(wrote).size > before);
  assert.equal(capture.exitCode === null && capture.signalCode === null, true);
  assert.ok(fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'new-build')));
});

test('an update changed on disk after it was checked is not installed', async (t) => {
  const s = await setup(t);
  const updater = make(s, { pid: 999999 });
  await updater.check();
  // Something running as the person changes the downloaded file.
  fs.appendFileSync(
    path.join(s.root, 'updates', '2.3.11', 'update.zip'),
    'tampered',
  );
  assert.equal(await updater.applyOnQuit({ reopen: false }), false);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(
    fs.existsSync(path.join(s.root, 'updates', '2.3.11', 'result')),
    false,
  );
  assert.ok(
    fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'old-build')),
  );
});

test('an install script that cannot start is known before Call.md exits: the update did not go in, reported once', async (t) => {
  const s = await setup(t);
  const seen = [];
  const updater = make(s, { onFailed: (stage) => seen.push(stage), spawnImpl: (_file, args, opts) => spawn(path.join(s.root, 'no such program'), args, opts) });
  await updater.check();
  assert.equal(await updater.applyOnQuit({ reopen: true }), false, 'so Call.md opens again');
  assert.deepEqual(seen, ['apply']);
  make(s, { onFailed: (stage) => seen.push(stage) }).tidy();
  assert.equal(seen.length, 1);
});

test('a download that does not match the feed is never installed', async (t) => {
  const s = await setup(t, { tamper: true });
  const updater = make(s);
  await updater.check();
  assert.equal(updater.status().ready, null);
  assert.ok(
    fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'old-build')),
  );
});

test('nothing is done from a disk image, a folder Call.md cannot write to, or for an older version', async (t) => {
  const s = await setup(t);
  for (const appPath of [
    '/Volumes/Call.md/Call.md.app',
    '/private/var/folders/x/AppTranslocation/y/Call.md.app',
  ]) {
    const updater = make(s, { appPath });
    await updater.check();
    assert.equal(updater.status().ready, null, appPath);
  }
  fs.chmodSync(path.dirname(s.appPath), 0o555);
  try {
    const locked = make(s);
    await locked.check();
    assert.equal(locked.status().ready, null, 'cannot write where Call.md is');
  } finally {
    fs.chmodSync(path.dirname(s.appPath), 0o755);
  }
  const current = make(s, { version: '2.3.11' });
  await current.check();
  assert.equal(current.status().ready, null, 'already this version');
});

test('a version that fails to go in twice is left alone, and the old app is put back', async (t) => {
  const s = await setup(t);
  const updatesDir = path.join(s.root, 'updates');
  const dir = path.join(updatesDir, '2.3.11');
  for (let attempt = 1; attempt <= 2; attempt++) {
    const updater = make(s, { pid: 999999 }); // an exited process: the swap starts at once
    await updater.check();
    assert.ok(updater.status().ready, `attempt ${attempt}`);
    // Call.md's folder cannot be written to at the moment of the swap.
    fs.chmodSync(path.dirname(s.appPath), 0o555);
    assert.equal(
      await updater.applyOnQuit({ reopen: false }),
      true,
      'the swap helper started',
    );
    await waitFor(() => fs.existsSync(path.join(dir, 'result')));
    fs.chmodSync(path.dirname(s.appPath), 0o755);
    assert.equal(
      fs.readFileSync(path.join(dir, 'result'), 'utf8').trim(),
      'move-old-failed',
    );
    assert.ok(
      fs.existsSync(path.join(s.appPath, 'Contents', 'Resources', 'old-build')),
      'the old app still runs',
    );
    make(s).tidy(); // the next launch counts it
  }
  assert.equal(fs.existsSync(dir), false, 'given up on');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  const after = make(s);
  await after.check();
  assert.equal(after.status().ready, null, 'an ordinary release stays blocked even a day later');
});

test('Check for updates reports up to date, a failed check, and a Call.md that cannot update itself', async (t) => {
  const s = await setup(t);
  const current = make(s, { version: '2.3.11' });
  await current.checkNow();
  assert.equal(current.shown().state, 'current');
  assert.equal(typeof current.shown().checkedAt, 'number');

  const offline = make(s, { feedUrl: `${s.base}/missing.json` });
  await offline.checkNow();
  assert.equal(offline.shown().state, 'failed');
  // A background check that fails changes nothing that is shown.
  const quiet = make(s, { feedUrl: `${s.base}/missing.json` });
  await quiet.check();
  assert.equal(quiet.shown().state, 'idle');

  const fromDisk = make(s, { appPath: '/Volumes/Call.md/Call.md.app' });
  await fromDisk.checkNow();
  assert.equal(fromDisk.shown().state, 'unavailable');
});

test('the next identifier is accepted only under the same certificate root: an ad hoc build or another requirement never', () => {
  const root = 'identifier "io.videodb.callmd.recorder" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4"';
  assert.equal(sameCertificateAs(root, 'com.videodb.call-md'), 'identifier "com.videodb.call-md" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4"');
  assert.equal(sameCertificateAs('cdhash H"0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d"', 'com.videodb.call-md'), null, 'ad hoc: no certificate to hold it to');
  assert.equal(sameCertificateAs('identifier "x" and anchor apple generic', 'com.videodb.call-md'), null);
  assert.equal(sameCertificateAs(root, 'bad" or anchor trusted "x'), null, 'an identifier cannot widen the requirement');
  assert.equal(NEXT_BUNDLE_ID, 'com.videodb.call-md', 'Call.md 1.1.0\'s, which 2.0.6 takes');
});

test('2.0.5, the bridge: its own identifier as installed, Call.md 1.1.0\'s under the same certificate root, nothing else', () => {
  const installed = 'identifier "io.videodb.callmd.recorder" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4"';
  const bridge = { bundleId: 'io.videodb.callmd.recorder', nextBundleId: 'com.videodb.call-md', installed };
  assert.equal(updateRequirement('io.videodb.callmd.recorder', bridge), `(${installed}) or (${developerIdRequirement('io.videodb.callmd.recorder')})`);
  assert.equal(updateRequirement('com.videodb.call-md', bridge), `(identifier "com.videodb.call-md" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4") or (${developerIdRequirement('com.videodb.call-md')})`);
  assert.equal(updateRequirement('com.example.other', bridge), null);
  assert.equal(updateRequirement('com.videodb.call-md', { ...bridge, installed: 'cdhash H"0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d"' }), null, 'ad hoc: no certificate to hold it to');
  assert.equal(updateRequirement('io.videodb.callmd.recorder', { ...bridge, installed: null }), null);
});

test('from 2.0.6 the updater\'s own identifier is Call.md 1.1.0\'s: a 2.0.7 with it goes in, the 2.0.0 to 2.0.5 identifier or any other never', () => {
  assert.equal(BUNDLE_ID, 'com.videodb.call-md', 'what this build\'s updater accepts as its own');
  const installed = 'identifier "com.videodb.call-md" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4"';
  const own = { bundleId: BUNDLE_ID, nextBundleId: NEXT_BUNDLE_ID, installed };
  assert.equal(updateRequirement('com.videodb.call-md', own), `(${installed}) or (${developerIdRequirement('com.videodb.call-md')})`, 'the installed app\'s requirement as it is, or Call.md\'s Developer ID');
  assert.equal(updateRequirement('io.videodb.callmd.recorder', own), null);
  assert.equal(updateRequirement('com.example.other', own), null);
  assert.equal(updateRequirement('com.videodb.call-md', { ...own, nextBundleId: null }), `(${installed}) or (${developerIdRequirement('com.videodb.call-md')})`);
});

test('2.0.9 accepts Call.md signed with VideoDB\'s Developer ID, a release before the first such build', () => {
  const developerId = developerIdRequirement('com.videodb.call-md');
  assert.equal(
    developerId,
    'identifier "com.videodb.call-md" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "24AGXWZ3H4"',
    'Apple\'s Developer ID intermediate and leaf markers and the team: only Apple issues them',
  );
  const selfSigned = 'identifier "com.videodb.call-md" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4"';
  const own = { bundleId: BUNDLE_ID, nextBundleId: NEXT_BUNDLE_ID };
  // Signed with Call.md's own certificate: that certificate, or the Developer ID.
  assert.equal(updateRequirement('com.videodb.call-md', { ...own, installed: selfSigned }), `(${selfSigned}) or (${developerId})`);
  // Already signed with the Developer ID: held to it alone, nothing added.
  assert.equal(updateRequirement('com.videodb.call-md', { ...own, installed: developerId }), developerId);
  // Ad hoc (a development copy): its own hash only, as before.
  const adHoc = 'cdhash H"0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d"';
  assert.equal(updateRequirement('com.videodb.call-md', { ...own, installed: adHoc }), adHoc);
  // Another identifier is refused whatever it is signed with.
  assert.equal(updateRequirement('com.example.other', { ...own, installed: selfSigned }), null);
});

test('a next identifier equal to the own one changes nothing: the update goes in, another identifier is refused', async (t) => {
  const s = await setup(t);
  const same = make(s, { nextBundleId: TEST_ID });
  await same.check();
  assert.ok(same.status().ready, 'the same identifier: ready to go in');
  const o = await setup(t, { updateId: `${TEST_ID}.earlier` }); // stands in for 2.0.0 to 2.0.5's identifier
  const other = make(o, { nextBundleId: TEST_ID });
  await other.check();
  assert.equal(other.status().ready, null, 'another identifier: refused');
  assert.ok(fs.existsSync(path.join(o.appPath, 'Contents', 'Resources', 'old-build')));
});

test('stepping stones in the feed are signed and checked, and a copy below one installs it before the newest', async (t) => {
  const f = { arm64: file() };
  const good = { platform: 'darwin', version: '2.0.7', files: f, steps: [{ below: '2.0.5', version: '2.0.5', files: f }] };
  assert.deepEqual(verifiedPayload(sign(good), publicKey), good);
  assert.equal(verifiedPayload(sign({ ...good, steps: {} }), publicKey), null);
  assert.equal(verifiedPayload(sign({ ...good, steps: [{ below: '2.0.5', version: 'x', files: f }] }), publicKey), null);
  assert.equal(verifiedPayload(sign({ ...good, steps: [{ below: '2.0.5', version: '2.0.5', files: { arm64: file({ url: 'http://evil.example/z' }) } }] }), publicKey), null);
  // Which file each copy goes for: the feed answers, and the download (refused) shows which version was chosen.
  const feedFor = (payload) => async () => ({ ok: true, json: async () => sign(payload) });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'call-md-steps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'Applications');
  fs.mkdirSync(installed);
  const appPath = fakeApp(installed, '2.0.3');
  const steps = { ...good, steps: [{ below: '2.0.5', version: '2.0.5', files: { arm64: file({ url: 'https://artifacts.example/step.zip' }) } }] };
  const go = async (version, payload = steps) => {
    const feed2 = feedFor(payload);
    const urls = [];
    const u = createUpdater({ version, appPath, updatesDir: path.join(root, 'v-' + version), feedUrl: 'https://feed.example/latest-mac.json', publicKey, arch: 'arm64', bundleId: TEST_ID, fetchImpl: async (url) => (urls.push(String(url)), url.endsWith('.json') ? feed2() : { ok: false, status: 404 }) });
    await u.checkNow();
    return urls.filter((x) => !x.endsWith('.json'));
  };
  assert.deepEqual(await go('2.0.4'), ['https://artifacts.example/step.zip'], 'below the stepping stone: it goes there first');
  assert.deepEqual(await go('2.0.5'), ['https://artifacts.example/call-md.zip'], 'at the stepping stone: the newest');
  assert.deepEqual(await go('2.0.6'), ['https://artifacts.example/call-md.zip'], 'past it: the newest');
  assert.deepEqual(await go('2.0.7'), [], 'up to date');

  // Older copies recorded only counts. Even if the newest release also failed, retry the required step.
  const failed = (version, counts) => {
    fs.mkdirSync(path.join(root, 'v-' + version), { recursive: true });
    fs.writeFileSync(path.join(root, 'v-' + version, 'failures.json'), JSON.stringify(counts));
  };
  failed('2.0.2', { '2.0.5': 1 });
  assert.deepEqual(await go('2.0.2'), ['https://artifacts.example/step.zip'], 'one failure: the stepping stone again');
  failed('2.0.8', { '2.0.9': 2 });
  const mac = { ...good, version: '2.1.0', steps: [{ below: '2.0.9', version: '2.0.9', files: steps.steps[0].files }] };
  assert.deepEqual(await go('2.0.8', mac), ['https://artifacts.example/step.zip'], 'two failures: never bypass 2.0.9');
  failed('2.0.1', { '2.0.5': 2, '2.0.7': 2 });
  assert.deepEqual(await go('2.0.1'), ['https://artifacts.example/step.zip'], 'both failed twice: still retry the step');
});

test('a required step retries after each cooldown, even across restarts, without skipping ahead', async (t) => {
  const s = await setup(t);
  const updatesDir = path.join(s.root, 'updates');
  const dir = path.join(updatesDir, '2.3.11');
  const { files } = verifiedPayload(await (await fetch(s.base + '/latest-mac.json')).json(), publicKey);
  const feed = sign({
    platform: 'darwin', version: '2.3.13', files: { arm64: file() },
    steps: [
      { below: '2.3.12', version: '2.3.12', files: { arm64: file() } },
      { below: '2.3.11', version: '2.3.11', files },
    ],
  });
  const downloads = [];
  const launch = () => {
    const updater = make(s, { fetchImpl: async (url, options) => {
      if (url.endsWith('.json')) return { ok: true, json: async () => feed };
      downloads.push(url);
      return url === files.arm64.url ? fetch(url, options) : { ok: false, status: 404 };
    } });
    updater.tidy();
    return updater;
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cooldown = 4 * 60 * 60 * 1000;
  for (let attempt = 1; attempt <= 3; attempt++) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result'), 'move-old-failed');
    const updater = launch();
    if (attempt >= 2) {
      downloads.length = 0;
      await updater.check();
      t.mock.timers.tick(cooldown - 1);
      await launch().checkNow();
      assert.deepEqual(downloads, [], 'neither a later step nor the newest is fetched while waiting');
      t.mock.timers.tick(1);
    }
    const retry = launch();
    await retry.check();
    assert.deepEqual(retry.status().ready, { version: '2.3.11' });
  }
  downloads.length = 0;
  const staged = launch();
  await staged.check();
  assert.deepEqual(staged.status().ready, { version: '2.3.11' });
  assert.deepEqual(downloads, [], 'a restart keeps the fresh retry without downloading it again');
});

test('byte progress is throttled and a manual check never waits on a download or preparation', async t => {
  const s = await setup(t);
  const states = [];
  let elapsed = 0, downloads = 0, stream, bytes, preparing;
  const updater = make(s, {
    now: () => elapsed,
    onState(state) {
      states.push(state);
      if (state.state === 'preparing') preparing = updater.checkNow();
    },
    async fetchImpl(url, options) {
      const response = await fetch(url, options);
      if (!url.endsWith('.zip')) return response;
      downloads++;
      bytes = Buffer.from(await response.arrayBuffer());
      return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
    },
  });
  const background = updater.check();
  await waitFor(() => stream);
  const part = Math.floor(bytes.length / 4);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  elapsed = 249;
  stream.enqueue(bytes.subarray(0, part));
  await flush();
  assert.equal(updater.shown().progress, 0);
  elapsed = 250;
  stream.enqueue(bytes.subarray(part, part * 2));
  await waitFor(() => updater.shown().progress > 0);
  const half = { state: 'downloading', version: '2.3.11', progress: Math.floor(200 * part / bytes.length) };
  assert.deepEqual(updater.shown(), half);
  assert.deepEqual(await Promise.race([updater.checkNow(), flush()]), half, 'returns before the stream finishes');
  assert.deepEqual(updater.shown(), half);
  elapsed = 260;
  stream.enqueue(bytes.subarray(part * 2, part * 3));
  await flush();
  stream.enqueue(bytes.subarray(part * 3));
  stream.close();
  await background;
  assert.equal(downloads, 1);
  assert.deepEqual(await preparing, { state: 'preparing', version: '2.3.11' });
  assert.deepEqual(states.map(s => s.progress ?? s.state), [0, half.progress, 100, 'preparing', 'ready']);
});

test('a background download failure clears visible progress', async t => {
  const states = [];
  const updater = make(await setup(t, { tamper: true }), { onState: s => states.push(s.state) });
  await updater.check();
  assert.ok(states.includes('downloading'));
  assert.equal(updater.shown().state, 'failed');
  assert.equal(updater.hasUpdate(), false);
});
