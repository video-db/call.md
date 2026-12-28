'use strict';

/**
 * Call.md's self-update, ported from Call.md 1.1.0 (src/main/updates/mac.js). A signed feed, a download checked against it, an app checked again before it
 * goes in, and a swap only after Call.md has exited, keeping the old app until the new one is in
 * place. Only the standalone app (the disk image's Call.md.app) updates itself; a plugin's app is
 * built on the person's Mac and updates with the plugin.
 *
 * The feed is artifacts.videodb.io/call.md, where 2.0 replaces 1.1.0; 2.0.0 to 2.0.3 read call.md-v2,
 * and 2.0.4 was published there too to bring them across. It is signed with Call.md's update key, the
 * one 1.1.0 uses, and an update must carry the certificate the running app carries.
 *
 * Windows: the feed is latest-win.json, and its update zip holds the installer
 * (call.md-<version>-win-x64.exe). There is no Windows certificate yet, so the signed feed and
 * the installer's SHA-256 (checked again before it runs) are what is trusted. When Call.md quits,
 * the installer runs silently over the installed app, as 1.1.0's updater runs its installer.
 *
 * Linux: the same again with latest-linux.json, whose update zip holds the Debian package
 * (call.md-<version>-linux-x64.deb). There is no package signature, so the signed feed and the
 * package's SHA-256 are what is trusted. When Call.md quits, pkexec asks for the administrator
 * password and runs the app's own root-owned helper (resources/install-update), which checks the
 * package again and installs it with apt; Call.md then opens again when that was asked.
 */
const { createHash, verify } = require('node:crypto');
// Electron's own fs treats an app.asar inside the downloaded app as a folder and cannot
// delete or copy it; its original-fs sees plain files. Plain Node (the tests) has only fs.
const fs = (() => {
  try {
    return require('original-fs');
  } catch {
    return require('node:fs');
  }
})();
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { PUBLIC_KEY } = require('./update-key');
const { userPath } = require('./paths');
const { BUNDLE_ID } = require('./after-update');

// The one place the address is kept. One feed for both Mac processors, laid out as 1.1.0's:
// latest-mac.json beside v<version>/. scripts/publish-update.mjs reads it too.
// Files are named for the project they are published in ({project}-{version}-{os}-{arch}.{ext}).
const PROJECT = 'call.md';
const FEED_BASE = `https://artifacts.videodb.io/${PROJECT}`;
// Where 2.0.0 to 2.0.3 look; only the release that moves them across is published there.
const PREVIOUS_FEED_BASE = 'https://artifacts.videodb.io/call.md-v2';
const FEED_URL = `${FEED_BASE}/latest-mac.json`;
const WIN_FEED_URL = `${FEED_BASE}/latest-win.json`;
const WIN_UNINSTALLER = 'Uninstall Call.md.exe'; // beside Call.md.exe when the installer put it there
const winInstallerName = (version, project = PROJECT) => `${project}-${version}-win-x64.exe`;
const LINUX_FEED_URL = `${FEED_BASE}/latest-linux.json`;
const linuxPackageName = (version, project = PROJECT) => `${project}-${version}-linux-x64.deb`;
const LINUX_HELPER = path.join('resources', 'install-update'); // inside /opt/Call.md, installed by the package as root's
const LINUX_PACKAGE = 'call-md';
const APP_NAME = 'Call.md.app';
const MAX_FAILURES = 2; // leave ordinary releases for a newer one after this many failed installs
const STEP_RETRY_MS = 4 * 60 * 60 * 1000; // one background check interval
const MAX_SIZE = 800 * 1024 * 1024;

// Swaps the new app in once Call.md has exited, keeping the old one until that has worked
// and putting it back if it has not. Paths arrive as arguments, never inside the script.
const INSTALL_SCRIPT = `#!/bin/sh
PID="$1"; APP="$2"; NEW="$3"; OLD="$4"; RELAUNCH="$5"; RESULT="$6"
i=0
while kill -0 "$PID" 2>/dev/null; do
  sleep 0.5; i=$((i + 1))
  if [ "$i" -gt 600 ]; then echo "timeout" > "$RESULT"; exit 1; fi
done
reopen() { if [ "$RELAUNCH" = "1" ]; then /usr/bin/open -g "$APP"; fi; }
rm -rf "$OLD"
if ! mv "$APP" "$OLD"; then echo "move-old-failed" > "$RESULT"; reopen; exit 1; fi
if ! mv "$NEW" "$APP"; then
  rm -rf "$APP"; mv "$OLD" "$APP"; echo "move-new-failed" > "$RESULT"; reopen; exit 1
fi
echo "installed" > "$RESULT"
reopen
exit 0
`;

// Linux: once Call.md has exited, pkexec runs the package's helper as root; Call.md opens again
// when asked, the new version or, when the install did not happen, the old one.
const LINUX_INSTALL_SCRIPT = `#!/bin/sh
PID="$1"; PKEXEC="$2"; HELPER="$3"; DEB="$4"; VERSION="$5"; SHA="$6"; APP="$7"; RELAUNCH="$8"; RESULT="$9"
i=0
while kill -0 "$PID" 2>/dev/null; do
  sleep 0.5; i=$((i + 1))
  if [ "$i" -gt 600 ]; then echo "timeout" > "$RESULT"; exit 1; fi
done
"$PKEXEC" "$HELPER" "$DEB" "$VERSION" "$SHA"
code=$?
case "$code" in
  0) echo "installed" > "$RESULT" ;;
  126) echo "cancelled" > "$RESULT" ;; # the person closed the password question
  127) echo "not-authorized" > "$RESULT" ;; # it could not be asked, or the password was wrong
  *) echo "failed-$code" > "$RESULT" ;;
esac
if [ "$RELAUNCH" = "1" ]; then nohup "$APP" >/dev/null 2>&1 & fi
exit 0
`;

// fetch's own errors when a request, or the rest of its answer, never arrives: most likely offline, not a bad feed.
const noConnection = (error) =>
  ['TimeoutError', 'AbortError'].includes(error.name) || (error.name === 'TypeError' && ['fetch failed', 'terminated'].includes(error.message));

// A network's sign-in page (a hotel, a train) in place of the feed: also no connection yet. The feed's own errors are no 200.
const webPage = (response) =>
  response.status === 511 || (response.ok && /^text\/html\b/i.test(response.headers?.get?.('content-type') || ''));

// A program that cannot start says so a moment later, with 'error': by then Call.md would have quit.
const started = (child) => new Promise((resolve, reject) => {
  child.on('error', reject);
  child.on('spawn', resolve);
});

// "2.3.10" is newer than "2.3.9".
function newer(candidate, current) {
  const parts = (v) =>
    String(v)
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(candidate), parts(current)];
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

// https, or plain http to this Mac only (for testing a feed locally).
function allowedUrl(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost'].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

// The feed's payload, only when Call.md's key signed it and it says what an update must.
function verifiedPayload(feed, publicKey = PUBLIC_KEY) {
  if (typeof feed?.payload !== 'string' || typeof feed?.signature !== 'string')
    return null;
  try {
    const signed = verify(
      null,
      Buffer.from(feed.payload, 'utf8'),
      publicKey,
      Buffer.from(feed.signature, 'base64'),
    );
    if (!signed) return null;
    const payload = JSON.parse(feed.payload);
    const files = payload?.files;
    if (
      !/^\d+\.\d+\.\d+$/.test(payload?.version) ||
      !files ||
      typeof files !== 'object'
    )
      return null;
    const goodFiles = (list) =>
      list && typeof list === 'object' &&
      Object.values(list).every(
        (file) =>
          allowedUrl(file?.url) &&
          /^[a-f0-9]{64}$/.test(file?.sha256) &&
          Number.isInteger(file?.size) &&
          file.size > 0 &&
          file.size <= MAX_SIZE,
      );
    if (!goodFiles(files)) return null;
    // Stepping stones (optional): a copy older than `below` installs `version` first, a release
    // that changed what older updaters accept (the runbook's update paths).
    if (payload.steps !== undefined) {
      if (!Array.isArray(payload.steps)) return null;
      for (const step of payload.steps)
        if (!/^\d+\.\d+\.\d+$/.test(step?.version) || !/^\d+\.\d+\.\d+$/.test(step?.below) || !goodFiles(step?.files)) return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// The identifier a coming release takes, accepted a release early so copies follow it (accept before
// you change): Call.md 1.1.0's, which 2.0.5 accepted and 2.0.6 took. Equal to this build's own from
// 2.0.6, when it adds nothing (updateRequirement).
const NEXT_BUNDLE_ID = 'com.videodb.call-md';

/** The installed requirement with another identifier, when it pins a certificate root; else null. */
function sameCertificateAs(requirement, id) {
  if (!/^[\w.-]+$/.test(id) || !/certificate root = H"[0-9a-f]{40}"/.test(requirement)) return null;
  const swapped = requirement.replace(/identifier "[^"]+"/, `identifier "${id}"`);
  return swapped === requirement ? null : swapped;
}

// Accept before you change: releases will be signed with VideoDB's Apple Developer ID (team
// 24AGXWZ3H4) instead of Call.md's own certificate. A copy accepts that signature a release before
// the first such build, or it would refuse every update after it. Apple's Developer ID markers
// (the intermediate and the leaf) and the team, never just the team name: only Apple issues them.
// Written as codesign states a Developer ID app's own requirement, so a signed copy adds nothing.
const DEVELOPER_ID_TEAM = '24AGXWZ3H4';
const developerIdRequirement = (id) =>
  `identifier "${id}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "${DEVELOPER_ID_TEAM}"`;

/**
 * The installed requirement, or Call.md's Developer ID signature with the same identifier. Only for a
 * requirement that names a certificate: an ad hoc build (a development copy) names its own hash and
 * keeps refusing everything else.
 */
function withDeveloperId(requirement, id) {
  if (!/^[\w.-]+$/.test(id) || !/certificate root = H"[0-9a-f]{40}"|anchor apple generic/.test(requirement))
    return requirement;
  const developerId = developerIdRequirement(id);
  return requirement === developerId ? requirement : `(${requirement}) or (${developerId})`;
}

/**
 * The requirement an update whose app says `id` must meet, or null when it is refused. This app's own
 * identifier: the installed app's requirement as it is. The next identifier, when it differs from the
 * own one: the same requirement with that identifier, held to the same certificate root. Either may also be
 * met by Call.md's Developer ID signature (withDeveloperId). Anything else: null.
 */
function updateRequirement(id, { bundleId, nextBundleId, installed }) {
  if (!installed) return null;
  if (id === bundleId) return withDeveloperId(installed, id);
  if (nextBundleId && nextBundleId !== bundleId && id === nextBundleId) {
    const swapped = sameCertificateAs(installed, id);
    return swapped && withDeveloperId(swapped, id);
  }
  return null;
}

// The designated requirement an app is signed with, as codesign states it, or null.
async function requirementOf(app) {
  try {
    const text = await run('/usr/bin/codesign', ['-d', '-r-', app]);
    const line = text.split('\n').find((l) => l.startsWith('designated => '));
    return line ? line.slice('designated => '.length).trim() : null;
  } catch {
    return null;
  }
}

const run = (file, args, timeout = 5 * 60 * 1000) =>
  new Promise((resolve, reject) =>
    execFile(file, args, { timeout }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout).trim()),
    ),
  );

function createUpdater({
  enabled = true,
  onState = () => {},
  onFailed = (_stage) => {}, // 'check': the feed or its download was no good, at every check; 'apply': an update did not go in
  now = () => performance.now(),
  version,
  appPath, // the installed Call.md.app
  updatesDir,
  fetchImpl = globalThis.fetch,
  arch = process.arch,
  platform = process.platform,
  feedUrl = platform === 'win32' ? WIN_FEED_URL : platform === 'linux' ? LINUX_FEED_URL : FEED_URL,
  publicKey = PUBLIC_KEY,
  pid = process.pid,
  bundleId = BUNDLE_ID, // tests use another, so their stand-in apps never pass for Call.md
  nextBundleId = NEXT_BUNDLE_ID, // also accepted: the identifier a coming release takes (none while it equals bundleId)
  log = (_message) => {},
  spawnImpl = spawn,
  tarPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), // Windows' own; reads zips
  execPath = process.execPath, // Linux: the app Call.md opens again after an update
  pkexecPath = '/usr/bin/pkexec',
  pythonPath = '/usr/bin/python3', // Linux: reads the update zip (Ubuntu has no unzip by default)
  debFields = (deb) => run('/usr/bin/dpkg-deb', ['-f', deb, 'Package', 'Version', 'Architecture']),
  rootUid = 0, // the helper must belong to root, as the package installs it; tests use their own
}) {
  const WIN = platform === 'win32';
  const LINUX = platform === 'linux';
  let ready = null; // { version, app, dir } once a checked update is waiting
  let busy = null; // the check in progress
  let installing = false;
  let status = { state: 'idle' };
  function show(next) {
    status = next;
    // A closing window must not break the download stream.
    try { onState(next); } catch (error) { log(`update status: ${error.message}`); }
  }
  function failed(stage) {
    try { onFailed(stage); } catch (error) { log(`update failure: ${error.message}`); }
  }
  const failuresFile = path.join(updatesDir, 'failures.json');
  const failures = () => {
    try {
      return JSON.parse(fs.readFileSync(userPath(failuresFile), 'utf8')) || {};
    } catch {
      return {};
    }
  };

  // Somewhere Call.md can replace itself: not a disk image, not a translocated copy.
  function placeable() {
    // Windows: the folder the installer put Call.md in (appPath), with its uninstaller beside it.
    if (WIN) {
      try {
        if (!appPath || !fs.existsSync(userPath(path.join(appPath, WIN_UNINSTALLER)))) return false;
        fs.mkdirSync(userPath(updatesDir), { recursive: true, mode: 0o700 });
        return true;
      } catch {
        return false;
      }
    }
    // Linux: the folder the package put Call.md in (/opt/Call.md), with the root-owned helper in it.
    if (LINUX) {
      try {
        const helper = fs.lstatSync(userPath(path.join(appPath, LINUX_HELPER)));
        if (!helper.isFile() || helper.uid !== rootUid || (helper.mode & 0o022) !== 0) return false;
        if (!fs.existsSync(userPath(pkexecPath))) return false;
        fs.mkdirSync(userPath(updatesDir), { recursive: true, mode: 0o700 });
        return true;
      } catch {
        return false;
      }
    }
    if (!appPath?.endsWith('.app') || appPath.includes('/AppTranslocation/'))
      return false;
    if (appPath.startsWith('/Volumes/')) return false;
    try {
      fs.accessSync(userPath(path.dirname(appPath)), fs.constants.W_OK);
      fs.accessSync(userPath(appPath), fs.constants.W_OK);
      fs.mkdirSync(userPath(updatesDir), { recursive: true, mode: 0o700 });
      // Both moves in the swap must be renames on one volume: a copy across volumes can
      // stop half way and leave no app at all.
      return (
        fs.statSync(userPath(updatesDir)).dev === fs.statSync(userPath(path.dirname(appPath))).dev
      );
    } catch {
      return false;
    }
  }

  // At launch: what an earlier install did, and what is no longer needed.
  function tidy() {
    if (!fs.existsSync(userPath(updatesDir))) return;
    const counts = failures();
    for (const name of fs.readdirSync(userPath(updatesDir))) {
      const dir = path.join(updatesDir, name);
      if (!/^\d+\.\d+\.\d+$/.test(name)) continue;
      let result = '';
      try {
        result = fs.readFileSync(userPath(path.join(dir, 'result')), 'utf8').trim();
      } catch {
        /* not tried yet */
      }
      // Windows' installer writes no result: tried, and this is still the older version, is a failure.
      if (!result && fs.existsSync(userPath(path.join(dir, 'tried')))) {
        result = newer(name, version) ? 'not-installed' : 'installed';
        fs.rmSync(userPath(path.join(dir, 'tried')), { force: true });
      }
      if (result && result !== 'installed') {
        if (result !== 'timeout') {
          counts[name] = (counts[name] || 0) + 1;
          // Only the next signed feed can tell us whether this version is required.
          if (counts[name] >= MAX_FAILURES) {
            counts.lastFailedAt ??= {};
            counts.lastFailedAt[name] = Date.now();
          }
        }
        log(`update ${name} did not go in: ${result}`);
        fs.rmSync(userPath(path.join(dir, 'result')), { force: true });
        if (result !== 'cancelled') failed('apply');
      }
      // Discard a repeatedly failed install, but keep a fresh retry staged across restarts.
      if (
        !newer(name, version) ||
        (result && counts[name] >= MAX_FAILURES) ||
        result === 'installed'
      )
        fs.rmSync(userPath(dir), { recursive: true, force: true });
    }
    fs.writeFileSync(userPath(failuresFile), JSON.stringify(counts));
  }

  async function download(file, to, version) {
    let last = now();
    show({ state: 'downloading', version, progress: 0 });
    const response = await fetchImpl(file.url, {
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    if (!response.ok || !response.body)
      throw new Error(`download answered ${response.status}`);
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > file.size) return done(new Error('download is larger than the feed says'));
        const progress = Math.floor(100 * size / file.size);
        if (progress > status.progress && (progress === 100 || now() - last >= 250)) {
          last = now();
          show({ state: 'downloading', version, progress });
        }
        hash.update(chunk);
        done(null, chunk);
      },
    }), fs.createWriteStream(userPath(to), { mode: 0o600 }));
    show({ state: 'preparing', version });
    if (size !== file.size || hash.digest('hex') !== file.sha256)
      throw new Error('download does not match the feed');
  }

  const sha256Of = (file) =>
    new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      fs.createReadStream(userPath(file))
        .on('error', reject)
        .on('data', (chunk) => hash.update(chunk))
        .on('end', () => resolve(hash.digest('hex')));
    });

  // Unpacks the checked zip afresh and checks the app in it. Nothing left on disk from
  // before is trusted: the folder is Call.md's, but anything running as the person can
  // write to it. Returns the app's path.
  async function unpack(dir, payload, file) {
    const zip = path.join(dir, 'update.zip');
    if (
      !fs.existsSync(userPath(zip)) ||
      fs.statSync(userPath(zip)).size !== file.size ||
      (await sha256Of(zip)) !== file.sha256
    )
      throw new Error('the downloaded update does not match the feed');
    const unpacked = path.join(dir, 'unpacked');
    fs.rmSync(userPath(unpacked), { recursive: true, force: true });
    if (WIN) {
      fs.mkdirSync(userPath(unpacked), { recursive: true });
      await run(tarPath, ['-xf', zip, '-C', unpacked]);
      const name = winInstallerName(payload.version);
      const entries = fs.readdirSync(userPath(unpacked));
      const exe = path.join(unpacked, name);
      // Exactly this version's installer, a real file.
      if (entries.length !== 1 || entries[0] !== name || !fs.lstatSync(userPath(exe)).isFile())
        throw new Error(`the update holds no single ${name}`);
      return exe;
    }
    if (LINUX) {
      const name = linuxPackageName(payload.version);
      fs.mkdirSync(userPath(unpacked), { recursive: true });
      // Exactly this version's package, alone, at the zip's top: anything else is refused before a byte is written.
      await run(pythonPath, ['-I', '-c', 'import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nif z.namelist() != [sys.argv[3]]: sys.exit("unexpected entries")\nz.extract(sys.argv[3], sys.argv[2])', zip, unpacked, name]);
      const deb = path.join(unpacked, name);
      if (fs.readdirSync(userPath(unpacked)).length !== 1 || !fs.lstatSync(userPath(deb)).isFile()) throw new Error(`the update holds no single ${name}`);
      const [pkg, ver, archName] = String(await debFields(deb)).split('\n').map((l) => l.replace(/^[^:]*:\s*/, '').trim());
      if (pkg !== LINUX_PACKAGE) throw new Error('the update is not Call.md');
      if (ver !== payload.version) throw new Error('the update is not the version the feed says');
      if (archName !== 'amd64') throw new Error('the update is not for this processor');
      return deb;
    }
    await run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
    const app = path.join(unpacked, APP_NAME);
    const entries = fs.readdirSync(userPath(unpacked));
    // Exactly Call.md.app, a real folder, not a link to somewhere else.
    if (
      entries.length !== 1 ||
      entries[0] !== APP_NAME ||
      !fs.lstatSync(userPath(app)).isDirectory()
    )
      throw new Error('the update holds no single Call.md.app');
    const plist = path.join(app, 'Contents', 'Info.plist');
    if (!fs.lstatSync(userPath(plist)).isFile())
      throw new Error('the update has no Info.plist');
    const read = (key) =>
      run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
    const id = await read('CFBundleIdentifier');
    if (id !== bundleId && !(nextBundleId && id === nextBundleId))
      throw new Error('the update is not Call.md');
    if ((await read('CFBundleShortVersionString')) !== payload.version)
      throw new Error('the update is not the version the feed says');
    // Once Call.md is signed with its own certificate, an update must be signed with the same
    // one: the running app's requirement names it ("certificate root" for a self-signed
    // one). An ad hoc Call.md names only its own build's hash.
    const installed = await requirementOf(appPath);
    if (!installed) throw new Error('Cannot establish the installed app signing requirement');
    // The next identifier is held to the same certificate: only the identifier in the requirement changes,
    // and only for a release signed with Call.md's certificate (an ad hoc build names its own hash instead).
    const required = updateRequirement(id, { bundleId, nextBundleId, installed });
    if (!required) throw new Error('the update is not signed as Call.md');
    await run('/usr/bin/codesign', [
      '--verify', '--deep', '--strict', `-R=${required}`, app,
    ]);
    return app;
  }

  // Downloads one version, unless its checked zip is already here, and checks it. Leaves
  // `ready` set when it may go in.
  async function stage(payload, file) {
    const dir = path.join(updatesDir, payload.version);
    fs.mkdirSync(userPath(dir), { recursive: true, mode: 0o700 });
    const zip = path.join(dir, 'update.zip');
    let app;
    try {
      if (fs.existsSync(userPath(zip))) show({ state: 'preparing', version: payload.version });
      app = await unpack(dir, payload, file);
    } catch (error) {
      try {
        userPath(zip);
      } catch {
        throw error;
      }
      fs.rmSync(zip, { force: true });
      await download(file, zip, payload.version);
      app = await unpack(dir, payload, file);
    }
    ready = { payload, file, dir, app };
    log(`update ${payload.version} is ready`);
    return ready;
  }

  // Looks for a newer Call.md and downloads it. A check someone asked for says how it went;
  // a background feed failure stays quiet until a visible check or download has begun.
  function check({ manual = false } = {}) {
    if (installing || ready) return Promise.resolve(status);
    if (busy) {
      // A manual check may join a silent feed request, but never replaces visible progress.
      if (manual && !['checking', 'downloading', 'preparing'].includes(status.state)) show({ state: 'checking' });
      return manual ? Promise.resolve(status) : busy;
    }
    if (manual) show({ state: 'checking' });
    busy = lookForUpdate().then(outcome => {
      // A silent feed failure stays quiet. Once progress is visible it must always finish.
      if (outcome.state !== 'failed' || ['checking', 'downloading', 'preparing'].includes(status.state)) show(outcome);
      return status;
    }).finally(() => { busy = null; });
    return busy;
  }
  async function lookForUpdate() {
    try {
      if (!placeable()) return { state: 'unavailable' };
      const response = await fetchImpl(feedUrl, {
        signal: AbortSignal.timeout(30 * 1000),
      });
      if (webPage(response)) throw Object.assign(new Error('a web page answered instead of the feed'), { webPage: true });
      if (!response.ok) throw new Error(`feed answered ${response.status}`);
      let payload = verifiedPayload(await response.json(), publicKey);
      if (!payload || payload.platform !== (WIN ? 'win32' : LINUX ? 'linux' : 'darwin')) throw new Error('the feed is not signed by Call.md');
      const current = { state: 'current', checkedAt: Date.now() };
      // Pick the lowest required step before considering failures. A later release may
      // need a signing certificate or update key that only this step can introduce.
      const step = (payload.steps || [])
        .filter((st) => newer(st.below, version) && newer(st.version, version) && !newer(st.version, payload.version))
        .sort((a, b) => (newer(a.version, b.version) ? 1 : -1))[0];
      if (step) payload = { ...payload, version: step.version, files: step.files };
      if (!newer(payload.version, version)) return current;
      const counts = failures();
      if (counts[payload.version] >= MAX_FAILURES) {
        if (!step) return current;
        // Count-only records from earlier versions can retry immediately. A clock
        // correction must not strand a copy with a failure timestamp in the future.
        const elapsed = current.checkedAt - counts.lastFailedAt?.[payload.version];
        if (elapsed >= 0 && elapsed < STEP_RETRY_MS) return { state: 'failed' };
      }
      const file = payload.files[arch];
      if (!file) return current;
      await stage(payload, file);
      return { state: 'ready', version: payload.version };
    } catch (error) {
      log(`update check: ${error.message}`); // tried again at the next check
      if (!noConnection(error) && !error.webPage) failed('check');
      return { state: 'failed' };
    }
  }

  // Swaps the update in once Call.md has exited, reopening it to the tray when asked. Runs
  // as Call.md quits, never before: a quit that is called off leaves nothing behind. The app
  // is checked again first. True when the script was started.
  async function install({ relaunch, held }) {
    if (!ready || installing) return false;
    installing = true;
    let tried = false; // Windows: the next launch sees that it did not go in (tidy), so it is not reported twice
    try {
      const app = await unpack(ready.dir, ready.payload, ready.file);
      // The last look before anything starts. The checked download stays for the next time.
      const by = held ? await held() : [];
      if (by.length) {
        log(`update ${ready.payload.version} waits for the next quit: ${by.join(', ')}`);
        installing = false;
        return false;
      }
      if (WIN) {
        // The installer waits for Call.md to close and runs silently; --force-run opens Call.md after it.
        fs.writeFileSync(userPath(path.join(ready.dir, 'tried')), String(Date.now()));
        tried = true;
        const child = spawnImpl(app, ['--updated', '/S', ...(relaunch ? ['--force-run'] : [])], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', (error) => log(`installer: ${error.message}`));
        child.unref();
        log(`installing update ${ready.payload.version}`);
        return true;
      }
      const script = path.join(ready.dir, 'install.sh');
      fs.writeFileSync(userPath(script), LINUX ? LINUX_INSTALL_SCRIPT : INSTALL_SCRIPT, { mode: 0o700 });
      fs.rmSync(userPath(path.join(ready.dir, 'result')), { force: true });
      if (LINUX) {
        // The feed's checksum is the zip's; the helper checks the package itself, unpacked from that zip just now.
        const debSha = await sha256Of(app);
        const child = spawnImpl(
          '/bin/sh',
          [script, String(pid), pkexecPath, path.join(appPath, LINUX_HELPER), app, ready.payload.version, debSha, execPath, relaunch ? '1' : '0', path.join(ready.dir, 'result')],
          { detached: true, stdio: 'ignore' },
        );
        await started(child); // else: not installed, and Call.md opens again when that was asked
        child.unref();
        log(`installing update ${ready.payload.version}`);
        return true;
      }
      const child = spawnImpl(
        '/bin/sh',
        [
          script,
          String(pid),
          appPath,
          app,
          path.join(ready.dir, 'previous.app'),
          relaunch ? '1' : '0',
          path.join(ready.dir, 'result'),
        ],
        { detached: true, stdio: 'ignore' },
      );
      await started(child); // else: not installed, and Call.md opens again when that was asked
      child.unref();
      log(`installing update ${ready.payload.version}`);
      return true;
    } catch (error) {
      log(`update not installed: ${error.message}`);
      if (!tried) failed('apply');
      ready = null; // checked again from scratch at the next check
      installing = false;
      return false;
    }
  }

  return {
    // held: asked once the update is checked again, just before it goes in: what it still waits for, in a word each, or an empty list.
    applyOnQuit({ reopen = false, held = null } = {}) {
      if (!enabled || !ready) return Promise.resolve(false);
      return install({ relaunch: reopen, held });
    },
    hasUpdate: () => enabled && !!ready && !installing,
    checkNow: () => enabled ? check({ manual: true }) : Promise.resolve(),
    shown: () => status,
    // For tests and diagnostics.
    check,
    tidy,
    status: () => ({
      ready: ready && { version: ready.payload.version },
      installing,
    }),
  };
}

module.exports = {
  createUpdater,
  verifiedPayload,
  sameCertificateAs,
  updateRequirement,
  developerIdRequirement,
  DEVELOPER_ID_TEAM,
  NEXT_BUNDLE_ID,
  newer,
  INSTALL_SCRIPT,
  LINUX_INSTALL_SCRIPT,
  LINUX_FEED_URL,
  LINUX_HELPER,
  linuxPackageName,
  FEED_BASE,
  PREVIOUS_FEED_BASE,
  PROJECT,
  FEED_URL,
  WIN_FEED_URL,
  WIN_UNINSTALLER,
  winInstallerName,
};
