// The release build's disk image settings and processor check (scripts/build-standalone.mjs, steps
// 3 and 5), and the publish step's signed feed (scripts/publish-update.mjs), without building an app.
import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diskImageConfig, diskImageName, checkArch, archiveName, assemble } from '../scripts/build-standalone.mjs';
import { readAnalyticsKey, analyticsKeyLine, KEY_PATTERN } from '../scripts/lib/analytics-key.mjs';
import { publish } from '../scripts/publish-update.mjs';
import { MAC_BUNDLE_ID, PLUGIN_VERSION } from '../scripts/lib/common.mjs';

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

test('the assembled plugin excludes release tools [RB-06]', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rb06-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'runtime');
  const sdk = path.join(runtime, 'node_modules', 'videodb');
  fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'package.json'), '{}');
  const { appDir, extension } = assemble({ appDir: path.join(root, 'app'), runtime });
  const plugin = path.join(appDir, 'plugin');
  assert.ok(fs.existsSync(path.join(plugin, 'scripts/lib/common.mjs')));
  assert.equal(extension.signed, false, 'unsigned without CALL_MD_MCPB_CERT and CALL_MD_MCPB_KEY');
  for (const file of [
    'package.json', 'package-lock.json', 'node_modules', 'tools/ui-states',
    'scripts/next-version.mjs', 'scripts/bump-version.mjs', 'scripts/assemble-changelog.mjs', 'scripts/lib/release-version.mjs',
    'scripts/build-linux.mjs', 'scripts/build-standalone.mjs', 'scripts/build-windows.mjs',
    'scripts/lib/publish-target.mjs', 'scripts/lib/signing.mjs', 'scripts/publish-update.mjs',
    'scripts/release-cleanup.mjs', 'scripts/release-preflight.mjs', 'scripts/check-ui-states.mjs', 'scripts/build-mcpb.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(plugin, file)), false, file);
  }
  // Claude Desktop's extension is in every build, at the place main.js opens it from, with the app's version.
  const { unzip } = require('../recorder/lib/diagnostics.js');
  const files = unzip(fs.readFileSync(path.join(plugin, 'extension', 'call-md.mcpb')));
  assert.equal(JSON.parse(files['manifest.json']).version, PLUGIN_VERSION);
  assert.ok(files['server/scripts/mcp-desktop.mjs']);
});

test('published files carry the artifacts publisher\'s names, {project}-{version}-mac-{arch}.{ext}, so the feed points at an update package [RB-07]', async () => {
  const { publishedName } = await import('../scripts/publish-update.mjs');
  assert.equal(publishedName(FEED_BASE, '2.0.0', 'arm64', 'zip'), 'call.md-2.0.0-mac-arm64.zip');
  assert.equal(publishedName(FEED_BASE, '2.0.1', 'x64', 'dmg'), 'call.md-2.0.1-mac-x64.dmg');
});

test('Windows setup waits silently for updates and only requests an atomic idle quit', async () => {
  const { UNINSTALL_NSH } = await import('../scripts/build-windows.mjs');
  const dir = path.dirname(UNINSTALL_NSH);
  const setup = fs.readFileSync(path.join(dir, 'setup.nsh'), 'utf8');
  assert.match(setup, /\$\{If\} \$\{Silent\}[\s\S]*?\$\{isUpdated\}\s+!insertmacro checkRecorder "-WaitOnly -Updated"\s+\$\{Else\}/);
  assert.match(setup, /\$0 != 13[\s\S]*?"Continue" 8[\s\S]*?\$\{Loop\}/);
  assert.ok(setup.includes('"Call.md is busy" "Wait for Call.md to finish, or quit it. If it stays open, quit again and choose Quit now when asked. Then try again." "OK" 0'));
  assert.ok(setup.includes('"Call.md is busy" "Call.md is still saving a recording. Wait a few minutes and try again. If this keeps happening, restart your computer." "OK" 0'));
  // The body may hold an apostrophe, so its call is never in single quotes: NSIS would end the text there.
  assert.match(setup, /System::Call `\*\(&w200 "\$\{body\}"\) p\.r4`/);
  // Refused after a restart Call.md asked for: the version still there opens again.
  assert.match(setup, /\$\{Silent\}\s+\$\{AndIf\} \$\{isUpdated\}\s+\$\{AndIf\} \$\{isForceRun\}\s+Exec '"\$INSTDIR\\Call\.md\.exe" --updated'[\s\S]*?SetErrorLevel 2\s+Quit/);
  // Windows can take long to say whose a program is: both questions have a limit.
  const close = fs.readFileSync(path.join(dir, 'close.ps1'), 'utf8');
  assert.match(close, /Get-CimInstance Win32_Process [^|]* -OperationTimeoutSec \d \| Invoke-CimMethod -MethodName GetOwnerSid -OperationTimeoutSec \d\)/);
  assert.equal(close.match(/Get-CimInstance|Invoke-CimMethod/g).length, 2);
  // Setup never ends the recorder: it may still be saving.
  assert.doesNotMatch(close + setup, /Stop-Process|taskkill|\.Kill\(/i);
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('windows-setup.ps1', import.meta.url))]);
  }
});

test('Windows: the installer and its update zip carry the artifacts publisher\'s win names, and latest-win.json is signed for win32 [RB-08]', async () => {
  const { installerName, installerConfig, WINDOWS_APP_ID } = await import('../scripts/build-windows.mjs');
  const { publishWindows } = await import('../scripts/publish-update.mjs');
  assert.equal(installerName('2.0.2'), 'call.md-2.0.2-win-x64.exe');
  const c = installerConfig({ version: '2.0.2', electron: '42.11.18', electronDist: '/x', icon: '/i.ico', appSource: '/w/builder.json' });
  // The Start Menu shortcut's ID is the one main.js sets, so Windows shows Call.md's notifications; no administrator needed.
  assert.equal(c.appId, WINDOWS_APP_ID);
  assert.equal(c.nsis.perMachine, false);
  assert.equal(c.appId, 'io.videodb.callmd');
  assert.equal(c.productName, 'Call.md');
  assert.equal(c.win.executableName, 'Call.md');
  assert.equal(c.nsis.allowElevation, false);
  assert.equal(c.nsis.createDesktopShortcut, false);
  assert.equal(c.nsis.createStartMenuShortcut, true);
  assert.equal(c.nsis.shortcutName, 'Call.md');
  assert.equal(c.nsis.runAfterFinish, true);
  assert.equal(c.nsis.deleteAppDataOnUninstall, false);
  assert.equal(c.nsis.uninstallDisplayName, 'Call.md');
  for (const icon of [c.win.icon, c.nsis.installerIcon, c.nsis.installerHeaderIcon, c.nsis.uninstallerIcon]) assert.equal(icon, '/i.ico');
  assert.equal(c.nsis.uninstallUrlInfoAbout, 'https://github.com/video-db/call.md/tree/release/2.0.2#readme');
  assert.equal(c.nsis.uninstallUrlHelp, 'https://github.com/video-db/call.md/blob/release/2.0.2/docs/guide.md');
  assert.equal(c.nsis.oneClick, true);
  assert.equal(c.asar, false);
  // Uninstalling removes the Call.md skill from Claude Code and Codex: only a regular file that says Call.md wrote it,
  // never on an update, and the mark is the one recorder/lib/agent-skills.js writes.
  const { UNINSTALL_NSH } = await import('../scripts/build-windows.mjs');
  assert.equal(c.nsis.include, UNINSTALL_NSH);
  const nsh = fs.readFileSync(UNINSTALL_NSH, 'utf8');
  const { MARK } = require('../recorder/lib/agent-skills.js');
  assert.ok(MARK.includes('written by Call.md'));
  assert.match(nsh, /!macro customUnInstall[\s\S]*\$\{ifNot\} \$\{isUpdated\}[\s\S]*\$\{endIf\}\s*!macroend/);
  assert.match(nsh, /'written by Call\.md'/);
  assert.match(nsh, /\$\$env:CLAUDE_CONFIG_DIR[\s\S]*'\.claude'[\s\S]*skills\\call-md-calls\\SKILL\.md[\s\S]*'\.agents\\skills\\call-md-calls\\SKILL\.md'/);
  assert.match(nsh, /ReparsePoint/, 'a link is never followed');
  assert.doesNotMatch(nsh.replace(/^;.*$/gm, '').replace(/\$\$|\$\{[^}]+\}|\$0\b/g, ''), /\$/, 'every PowerShell $ is escaped for NSIS');
  assert.doesNotMatch(nsh, /APPDATA/);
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
  const { publishLinux, checkLinuxZip } = await import('../scripts/publish-update.mjs');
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
  const name = packageName('2.0.2');
  const source = path.join(from, name);
  const mask = process.umask(0o077);
  let r;
  try {
    fs.writeFileSync(source, '!<arch>\ndebian-binary   rest');
    fs.chmodSync(source, 0o600);
    const bad = path.join(root, 'private.zip');
    execFileSync('/usr/bin/zip', ['-j', '-X', '-q', bad, source]);
    assert.throws(() => checkLinuxZip(bad, name), /0644/);
    r = publishLinux({ from, folder, out, version: '2.0.2', key: privateKey, publicKey });
    assert.equal(fs.statSync(source).mode & 0o777, 0o600);
    for (const file of [r.deb, r.zip]) assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.match(execFileSync('/usr/bin/zipinfo', ['-l', r.zip], { encoding: 'utf8' }), /^-rw-r--r-- .+linux-x64\.deb$/m);
    assert.deepEqual(execFileSync('/usr/bin/unzip', ['-p', r.zip, name]), fs.readFileSync(source));
  } finally {
    process.umask(mask);
  }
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

// Product analytics: the Amplitude project API key is added at build time from the release folder, and nothing else.
test('the analytics key comes from amplitude.json, which may hold the API key only, and is never printed [RB-30]', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-amp-'));
  const file = path.join(home, 'amplitude.json');
  const key = 'a1b2c3d4'.repeat(4);
  assert.deepEqual(readAnalyticsKey({ env: {}, home }), { key: null, file, loose: false }, 'no file: no key, and the build goes on');
  assert.equal(analyticsKeyLine({ key: null }), '   analytics key: absent (this build sends no usage data)');
  fs.writeFileSync(file, JSON.stringify({ api_key: key }), { mode: 0o600 });
  const read = readAnalyticsKey({ env: {}, home, platform: 'darwin' });
  assert.equal(read.key, key);
  assert.equal(read.loose, false);
  assert.ok(!analyticsKeyLine(read).includes(key), 'the line never shows the key');
  fs.writeFileSync(file, JSON.stringify({ api_key: key, secret_key: 'b'.repeat(32) }));
  assert.throws(() => readAnalyticsKey({ env: {}, home }), (e) => /may hold only "api_key"; it also has "secret_key"/.test(e.message) && !e.message.includes('b'.repeat(32)));
  fs.writeFileSync(file, JSON.stringify({ api_key: 'not a key' }));
  assert.throws(() => readAnalyticsKey({ env: {}, home }), /is not an Amplitude project API key/);
  fs.writeFileSync(file, 'nope');
  assert.throws(() => readAnalyticsKey({ env: {}, home }), /is not JSON/);
  assert.throws(() => readAnalyticsKey({ env: { CALL_MD_AMPLITUDE_FILE: path.join(home, 'missing.json') }, home }), /does not exist/);
  const other = path.join(home, 'linux.json');
  fs.writeFileSync(other, JSON.stringify({ api_key: key }));
  assert.equal(readAnalyticsKey({ env: { CALL_MD_AMPLITUDE_FILE: other }, home }).key, key, 'the Linux build machine names its copy');
  // The build and the app accept the same keys.
  assert.equal(String(KEY_PATTERN), String(require('../recorder/lib/analytics.js').KEY_PATTERN));
});

test('assembly rejects a key in the source or runtime before touching the output [RB-33]', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-key-tree-'));
  const runtime = path.join(root, 'runtime');
  const sdk = path.join(runtime, 'node_modules', 'videodb');
  fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'package.json'), '{}');
  const seed = assemble({ appDir: path.join(root, 'seed'), runtime });
  const pluginRoot = path.join(seed.appDir, 'plugin');
  const appDir = path.join(root, 'output');
  const key = 'd'.repeat(32);
  const check = (file) => {
    const env = { CALL_MD_AMPLITUDE_FILE: file };
    assert.throws(() => {
      const analytics = readAnalyticsKey({ env });
      assemble({ appDir, pluginRoot, runtime, analyticsKey: analytics.key, analyticsKeyFile: analytics.file });
    }, /outside the source and runtime/);
    assert.equal(fs.existsSync(appDir), false);
  };
  for (const dir of [path.join(pluginRoot, 'recorder'), sdk]) {
    const file = path.join(dir, 'amplitude.json');
    fs.writeFileSync(file, JSON.stringify({ api_key: key }));
    check(file);
    const alias = path.join(root, path.basename(dir) + '-alias');
    fs.symlinkSync(dir, alias, 'junction');
    check(path.join(alias, 'amplitude.json'));
    const link = alias + '.json';
    fs.linkSync(file, link);
    check(link);
    fs.unlinkSync(link);
    fs.unlinkSync(file);
  }
});

test('the key goes only into the generated callmd.json; release.json and the copied plugin stay as in the repository [RB-31]', () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rt-'));
  fs.mkdirSync(path.join(runtime, 'node_modules', 'videodb'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'node_modules', 'videodb', 'package.json'), JSON.stringify({ name: 'videodb', version: '0.4.3' }));
  fs.mkdirSync(path.join(runtime, 'node_modules', 'electron'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'node_modules', 'electron', 'package.json'), JSON.stringify({ name: 'electron', version: '42.11.18' }));
  const key = 'c'.repeat(32);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-analytics-'));
  try {
    const build = (pluginRoot, name, analyticsKey) => assemble({ appDir: path.join(scratch, name), pluginRoot, runtime, analyticsKey });
    const seed = build(ROOT, 'seed', null);
    const plugin = path.join(seed.appDir, 'plugin');
    const file = path.join(plugin, 'recorder', 'lib', 'release.json');
    const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const server_url of [null, undefined, 'http://localhost/ingest', 'https://proxy.example.test/?token=test']) {
      fixture.analytics = { server_url };
      fs.writeFileSync(file, JSON.stringify(fixture));
      const off = build(plugin, 'off', key);
      assert.equal('analytics_key' in off.config, false);
      assert.ok(!fs.readFileSync(path.join(off.appDir, 'callmd.json'), 'utf8').includes(key));
      assert.match(analyticsKeyLine({ key }, off.config), /omitted/);
    }
    fixture.analytics = { server_url: 'https://proxy.example.test/2/httpapi' };
    fs.writeFileSync(file, JSON.stringify(fixture));
    const withKey = build(plugin, 'enabled', key);
    assert.match(analyticsKeyLine({ key }, withKey.config), /present/);
    assert.equal(withKey.config.analytics_key, key);
    assert.equal(JSON.parse(fs.readFileSync(path.join(withKey.appDir, 'callmd.json'), 'utf8')).analytics_key, key);
    const release = fs.readFileSync(path.join(withKey.appDir, 'plugin', 'recorder', 'lib', 'release.json'), 'utf8');
    assert.equal(release, fs.readFileSync(file, 'utf8'));
    assert.ok(!release.includes(key));
    const without = build(plugin, 'without', null);
    assert.equal('analytics_key' in without.config, false);
  } finally {
    for (const dir of [scratch, runtime]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('release.json names the analytics server address only: https or null, never a key [RB-32]', () => {
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, 'recorder', 'lib', 'release.json'), 'utf8'));
  assert.deepEqual(Object.keys(release.analytics), ['server_url']);
  const url = release.analytics.server_url;
  assert.ok(url === null || /^https:\/\//.test(url), String(url));
});

test('Linux postinst repairs only the two package directories on install and reinstall', { skip: process.platform === 'win32' }, async t => {
  const { linuxPostInstall, packageConfig } = await import('../scripts/build-linux.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-deb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = packageConfig({ version: '2.1.1', electron: '42.11.18', appSource: path.join(root, 'builder.json') });
  assert.equal(config.deb.afterInstall, path.join(root, 'after-install.tpl'));
  const script = linuxPostInstall('#!/bin/bash\nprintf "configured"\n');
  assert.ok(script.startsWith('#!/bin/bash\n'));
  // Exercise the generated script against a disposable package tree.
  fs.writeFileSync(config.deb.afterInstall, script.replaceAll('/opt/Call.md', './opt/Call.md'));
  const app = path.join(root, 'opt/Call.md');
  const resources = path.join(app, 'resources');
  const configure = () => execFileSync('/bin/bash', [config.deb.afterInstall, 'configure'], { cwd: root, encoding: 'utf8' });
  fs.mkdirSync(resources, { recursive: true });
  const modes = { 'call-md': 0o755, 'chrome-sandbox': 0o4755, 'resources/install-update': 0o755, 'resources/data': 0o600 };
  for (const [name, mode] of Object.entries(modes)) {
    fs.writeFileSync(path.join(app, name), 'unchanged');
    fs.chmodSync(path.join(app, name), mode);
  }
  for (const mode of [0o755, 0o700, 0o755]) {
    for (const dir of [app, resources]) fs.chmodSync(dir, mode);
    assert.equal(configure(), 'configured');
    for (const dir of [app, resources]) assert.equal(fs.statSync(dir).mode & 0o7777, 0o755);
    for (const [name, expected] of Object.entries(modes)) assert.equal(fs.statSync(path.join(app, name)).mode & 0o7777, expected);
  }
  const outside = path.join(root, 'outside');
  fs.renameSync(resources, outside);
  fs.chmodSync(outside, 0o700);
  fs.symlinkSync(outside, resources);
  assert.throws(configure);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o700);
});

test('Linux staging under umask 077 preserves executables and makes the whole app accessible [RB-34]', async (t) => {
  const { installLinuxApp, checkLinuxPackage } = await import('../scripts/build-linux.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rb34-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'source');
  const pkg = path.join(root, 'package');
  const out = path.join(pkg, 'opt', 'Call.md');
  const app = path.join(out, 'resources/app');
  const mask = process.umask(0o077);
  try {
    fs.mkdirSync(path.join(src, 'runtime/bin'), { recursive: true });
    fs.mkdirSync(path.join(out, 'resources'), { recursive: true });
    for (const file of ['package.json', 'callmd.json', 'runtime/bin/data']) fs.writeFileSync(path.join(src, file), '{}');
    fs.writeFileSync(path.join(src, 'runtime/bin/capture'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(out, 'call-md'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(out, 'resources/install-update'), '');
    fs.symlinkSync(path.join(src, 'callmd.json'), path.join(src, 'link'));
    installLinuxApp(src, out);
    assert.equal(process.umask(), 0o077);
  } finally {
    process.umask(mask);
  }
  const mode = file => fs.statSync(file).mode & 0o7777;
  assert.equal(mode(path.join(src, 'callmd.json')), 0o600, 'a symlink never changes the private source');
  assert.ok(fs.lstatSync(path.join(app, 'link')).isSymbolicLink());
  for (const file of ['', 'resources', 'resources/app', 'resources/app/runtime', 'resources/app/runtime/bin',
    'call-md', 'resources/install-update', 'resources/app/runtime/bin/capture']) {
    assert.equal(mode(path.join(out, file)), 0o755, file);
  }
  for (const file of ['package.json', 'callmd.json', 'runtime/bin/data']) assert.equal(mode(path.join(app, file)), 0o644, file);

  if (process.platform === 'linux' && fs.existsSync('/usr/bin/dpkg-deb')) {
    const deb = path.join(root, 'fixture.deb');
    fs.mkdirSync(path.join(pkg, 'DEBIAN'));
    fs.chmodSync(path.join(pkg, 'DEBIAN'), 0o755);
    fs.writeFileSync(path.join(pkg, 'DEBIAN/control'), 'Package: mode-test\nVersion: 1\nArchitecture: all\nMaintainer: Test\nDescription: test\n');
    const pack = () => execFileSync('/usr/bin/dpkg-deb', ['--build', pkg, deb]);
    pack();
    checkLinuxPackage(deb);
    fs.chmodSync(path.join(app, 'runtime/bin/data'), 0o600);
    pack();
    assert.throws(() => checkLinuxPackage(deb), /Inaccessible.*runtime\/bin\/data/);
  }
});

test('Linux checks every data.tar entry under the app, including directories and paths with spaces [RB-35]', async () => {
  const { checkLinuxPackage } = await import('../scripts/build-linux.mjs');
  const entry = (mode, name) => `${mode} root/root 0 2026-01-01 12:00 ./opt/Call.md/${name}`;
  const good = [
    entry('drwxr-xr-x', ''), entry('-rwxr-xr-x', 'call-md'), entry('-rwxr-xr-x', 'resources/install-update'),
    entry('-rw-r--r--', 'resources/app/callmd.json'), entry('-rw-r--r--', 'resources/app/package.json'),
  ];
  const check = rows => checkLinuxPackage('fixture.deb', () => rows.join('\n'));
  check(good);
  assert.throws(() => check([]), /listing missing/);
  for (const mode of ['-rw-------', 'drwx------', 'drwxr-xr--', 'drwxr-x--x', '-rwxr-xr--']) {
    assert.throws(() => check([...good, entry(mode, 'resources/app/runtime/nested path')]), /Inaccessible.*nested path/);
  }
});
