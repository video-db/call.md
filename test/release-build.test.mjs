// The release build's disk image settings and processor check (scripts/build-standalone.mjs, steps
// 3 and 5), and the publish step's signed feed (scripts/publish-update.mjs), without building an app.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diskImageConfig, diskImageName, checkArch, archiveName } from '../scripts/build-standalone.mjs';
import { publish } from '../scripts/publish-update.mjs';
import { MAC_BUNDLE_ID } from '../scripts/lib/common.mjs';

const require = createRequire(import.meta.url);
const { FEED_BASE, FEED_URL, verifiedPayload } = require('../recorder/lib/updates.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the disk image holds the app and an Applications link, as 1.1.0 lays its out, and never signs [RB-01]', () => {
  const c = diskImageConfig({ version: '2.0.1', arch: 'x64', electron: '42.11.18' });
  assert.equal(c.appId, MAC_BUNDLE_ID);
  assert.equal(c.mac.identity, null);
  assert.equal(c.mac.notarize, false);
  assert.deepEqual(c.mac.target, [{ target: 'dmg', arch: ['x64'] }]);
  assert.equal(c.mac.artifactName, 'Call.md-2.0.1-mac-x64.dmg');
  assert.equal(diskImageName('2.0.1', 'x64'), 'Call.md-2.0.1-mac-x64.dmg');
  assert.deepEqual(c.dmg.window, { width: 540, height: 380 });
  assert.deepEqual(c.dmg.contents.map((x) => x.type), ['file', 'link']);
  assert.equal(c.dmg.contents[1].path, '/Applications');
  assert.equal(c.electronVersion, '42.11.18');
  assert.ok(c.dmg.icon.endsWith('build/icon.icns'), 'the mounted disk image has the Call.md icon');
});

test('a build named for one processor refuses an Electron built for another [RB-02]', () => {
  const run = (archs) => () => `${archs}\n`;
  assert.doesNotThrow(() => checkArch({ app: '/x/Call.md.app', arch: 'x64', run: run('x86_64') }));
  assert.doesNotThrow(() => checkArch({ app: '/x/Call.md.app', arch: 'arm64', run: run('x86_64 arm64') }));
  assert.throws(() => checkArch({ app: '/x/Call.md.app', arch: 'x64', run: run('arm64') }), /not x86_64/);
  assert.throws(() => checkArch({ app: '/x/Call.md.app', arch: 'ia32', run: run('i386') }), /no Mac build/);
});

test('updates come from artifacts.videodb.io/call.md, where 2.0 replaces 1.1.0; call.md-v2 is only where 2.0.0 to 2.0.3 look [RB-03]', () => {
  assert.equal(FEED_BASE, 'https://artifacts.videodb.io/call.md');
  assert.equal(FEED_URL, 'https://artifacts.videodb.io/call.md/latest-mac.json');
  assert.equal(require('../recorder/lib/updates.js').PREVIOUS_FEED_BASE, 'https://artifacts.videodb.io/call.md-v2');
});

test('a release made for call.md-v2 (CALL_MD_PUBLISH_TO) carries that project\'s names and links, so 2.0.0 to 2.0.3 take it [RB-10]', () => {
  const run = (code) => execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env: { ...process.env, CALL_MD_PUBLISH_TO: 'call.md-v2' }, encoding: 'utf8' }).trim();
  assert.equal(run("const w = await import('./scripts/build-windows.mjs'); const l = await import('./scripts/build-linux.mjs'); const t = await import('./scripts/lib/publish-target.mjs'); console.log([w.installerName('2.0.4'), l.packageName('2.0.4'), t.PUBLISH_BASE].join(' '))"),
    'call.md-v2-2.0.4-win-x64.exe call.md-v2-2.0.4-linux-x64.deb https://artifacts.videodb.io/call.md-v2');
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', "await import('./scripts/lib/publish-target.mjs')"], { cwd: ROOT, env: { ...process.env, CALL_MD_PUBLISH_TO: 'elsewhere' }, stdio: 'pipe' }));
});

test('publishing refuses a release that was not built [RB-04]', () => {
  const from = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-publish-test-'));
  try {
    const keyFile = path.join(from, 'key.pem');
    fs.writeFileSync(keyFile, crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.throws(() => publish({ from, version: '2.0.1', archs: ['arm64'], keyFile }), new RegExp(archiveName('2.0.1', 'arm64').replace(/\./g, '\\.')));
  } finally {
    fs.rmSync(from, { recursive: true, force: true });
  }
});

test('a feed signed with another key than the one the app ships with is not accepted [RB-05]', () => {
  const key = crypto.generateKeyPairSync('ed25519').privateKey;
  const payload = JSON.stringify({ version: '2.0.1', platform: 'darwin', files: { arm64: { url: `${FEED_BASE}/v2.0.1/Call.md-2.0.1-mac-arm64.zip`, sha256: 'a'.repeat(64), size: 1 } } });
  const feed = { payload, signature: crypto.sign(null, Buffer.from(payload), key).toString('base64') };
  assert.equal(verifiedPayload(feed), null);
});

test('the release tools stay out of the app: it gets the plugin without the build, publish and signing scripts [RB-06]', async () => {
  const { RELEASE_ONLY } = await import('../scripts/build-standalone.mjs');
  assert.deepEqual([...RELEASE_ONLY].sort(), ['scripts/build-linux.mjs', 'scripts/build-standalone.mjs', 'scripts/build-windows.mjs', 'scripts/lib/publish-target.mjs', 'scripts/lib/signing.mjs', 'scripts/publish-update.mjs', 'scripts/release-cleanup.mjs', 'scripts/release-preflight.mjs']);
});

test('published files carry the artifacts publisher\'s names, {project}-{version}-mac-{arch}.{ext}, so the feed points at an update package [RB-07]', async () => {
  const { publishedName } = await import('../scripts/publish-update.mjs');
  assert.equal(publishedName(FEED_BASE, '2.0.0', 'arm64', 'zip'), 'call.md-2.0.0-mac-arm64.zip');
  assert.equal(publishedName(FEED_BASE, '2.0.1', 'x64', 'dmg'), 'call.md-2.0.1-mac-x64.dmg');
});

test('Windows: the installer and its update zip carry the artifacts publisher\'s win names, and latest-win.json is signed for win32 [RB-08]', async () => {
  const { installerName, installerConfig, WINDOWS_APP_ID } = await import('../scripts/build-windows.mjs');
  const { publishWindows } = await import('../scripts/publish-update.mjs');
  assert.equal(installerName('2.0.2'), 'call.md-2.0.2-win-x64.exe');
  const c = installerConfig({ version: '2.0.2', electron: '42.11.18', electronDist: '/x', icon: '/i.png', appSource: '/w/builder.json' });
  // The Start Menu shortcut's ID is the one main.js sets, so Windows shows Call.md's notifications; no administrator needed.
  assert.equal(c.appId, WINDOWS_APP_ID);
  assert.equal(c.nsis.perMachine, false);
  assert.equal(c.nsis.oneClick, true);
  assert.equal(c.asar, false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rb08-'));
  const from = path.join(root, 'dist');
  const out = path.join(from, 'release');
  const folder = path.join(out, 'v2.0.2');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(from, 'call.md-2.0.2-win-x64.exe'), 'installer');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  assert.equal(publishWindows({ from: root, folder, out, version: '2.0.2', key: privateKey, publicKey }), null, 'no installer, no Windows release');
  const r = publishWindows({ from, folder, out, version: '2.0.2', key: privateKey, publicKey });
  assert.ok(fs.existsSync(path.join(folder, 'call.md-2.0.2-win-x64.exe.sha256')));
  const feed = JSON.parse(fs.readFileSync(path.join(out, 'latest-win.json'), 'utf8'));
  const payload = verifiedPayload(feed, publicKey);
  assert.equal(payload.platform, 'win32');
  assert.equal(payload.files.x64.url, `${FEED_BASE}/v2.0.2/call.md-2.0.2-win-x64.zip`);
  assert.equal(payload.files.x64.size, fs.statSync(r.zip).size);
});

test('Linux: the package and its update zip carry the artifacts publisher\'s linux names, the package carries the update helper, and latest-linux.json is signed for linux [RB-09]', async () => {
  const { packageName, packageConfig, LINUX_APP_ID } = await import('../scripts/build-linux.mjs');
  const { publishLinux } = await import('../scripts/publish-update.mjs');
  assert.equal(packageName('2.0.2'), 'call.md-2.0.2-linux-x64.deb');
  const c = packageConfig({ version: '2.0.2', electron: '42.11.18', appSource: '/w/builder.json' });
  assert.equal(c.appId, LINUX_APP_ID);
  assert.equal(c.asar, false);
  assert.deepEqual(c.linux.target, [{ target: 'deb', arch: ['x64'] }]);
  assert.deepEqual(c.extraResources.map((r) => r.to), ['install-update'], 'the root-owned helper the updater runs through pkexec');
  assert.ok(c.deb.fpm.some((a) => a.endsWith('=/usr/share/polkit-1/actions/io.videodb.callmd.update.policy')), 'the password prompt says Call.md is installing its update');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rb09-'));
  const from = path.join(root, 'dist');
  const out = path.join(from, 'release');
  const folder = path.join(out, 'v2.0.2');
  fs.mkdirSync(folder, { recursive: true });
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  assert.equal(publishLinux({ from, folder, out, version: '2.0.2', key: privateKey, publicKey }), null, 'no package, no Linux release');
  fs.writeFileSync(path.join(from, 'call.md-2.0.2-linux-x64.deb'), 'not a package');
  assert.throws(() => publishLinux({ from, folder, out, version: '2.0.2', key: privateKey, publicKey }), /not a Debian package/);
  fs.writeFileSync(path.join(from, 'call.md-2.0.2-linux-x64.deb'), '!<arch>\ndebian-binary   rest');
  const r = publishLinux({ from, folder, out, version: '2.0.2', key: privateKey, publicKey });
  assert.ok(fs.existsSync(path.join(folder, 'call.md-2.0.2-linux-x64.deb.sha256')));
  const feed = JSON.parse(fs.readFileSync(path.join(out, 'latest-linux.json'), 'utf8'));
  const payload = verifiedPayload(feed, publicKey);
  assert.equal(payload.platform, 'linux');
  assert.equal(payload.files.x64.url, `${FEED_BASE}/v2.0.2/call.md-2.0.2-linux-x64.zip`);
  assert.equal(payload.files.x64.size, fs.statSync(r.zip).size);
});

test('the installed Mac app knows it is installed: no check trusts Electron\'s isPackaged alone, which is false while the program is named Electron [RB-08]', () => {
  const main = fs.readFileSync(new URL('../recorder/main.js', import.meta.url), 'utf8');
  const uses = main.split('\n').filter((line) => line.includes('app.isPackaged') && !line.trim().startsWith('*') && !line.trim().startsWith('//'));
  assert.deepEqual(uses.map((l) => (l.includes('const INSTALLED = app.isPackaged ||') ? 'INSTALLED' : l.includes('electron_packaged: app.isPackaged') ? 'diagnostics' : l.trim())), ['INSTALLED', 'diagnostics']);
  assert.match(main, /const INSTALLED = app\.isPackaged \|\| \(store\.readJson\(path\.join\(__dirname, '\.\.', '\.\.', 'callmd\.json'\)/);
});
