// The switches of a release (recorder/lib/release.json): whether Call.md records a window, a
// pinned capture program, and which VideoDB servers the build talks to. The recorder, the
// installer, the app's starter, the command line and the tools all follow them, and what the
// plugin says to people follows them too.
// Cases from the team's case catalogue are named in brackets.

import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { release, WINDOW_RECORDING, lockHash, SCREEN_CAPTURE_USAGE, RECORDER_DIR } from '../scripts/lib/common.mjs';
import { TOOLS, buildTools, INSTRUCTIONS, WINDOW_RECORDING as TOOLS_WINDOW_RECORDING } from '../scripts/mcp-server.mjs';
import { HAS_INTERNAL, NO_INTERNAL, PUBLIC_SAFE, privateNames } from './lib-public-copy.mjs';

const require = createRequire(import.meta.url);
const boot = require('../recorder/boot/boot.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const SUM_A = 'a'.repeat(64);
const SUM_B = 'b'.repeat(64);
const PIN = { version: '0.3.1-window.1', checksums: { 'darwin-arm64': SUM_A, 'darwin-x64': SUM_B } };
/** What the videodb package says about its own capture program. */
const PACKAGE = { baseUrl: 'https://artifacts.videodb.io/capture', version: '0.3.1', checksums: { 'darwin-arm64': '1'.repeat(64), 'darwin-x64': '2'.repeat(64), 'win32-x64': '3'.repeat(64) } };

/** Runs fn as if on another computer: the starter reads process.platform and process.arch itself. */
function as(platform, arch, fn) {
  const was = { platform: Object.getOwnPropertyDescriptor(process, 'platform'), arch: Object.getOwnPropertyDescriptor(process, 'arch') };
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', was.platform);
    Object.defineProperty(process, 'arch', was.arch);
  }
}

test('release.json holds seven switches and nothing else, and every reader sees the same values [REL-01]', () => {
  const file = JSON.parse(read('recorder/lib/release.json'));
  assert.deepEqual(Object.keys(file).sort(), ['analytics', 'capture', 'disk', 'oauth_client_ids', 'servers', 'sign_in', 'window_recording']);
  // The client ID the console issued for Sign in with VideoDB on the real servers: public, never a secret.
  // Another set of servers brings its own in its servers file.
  assert.deepEqual(Object.keys(file.oauth_client_ids), ['production']);
  for (const id of Object.values(file.oauth_client_ids)) assert.ok(id === null || /^vdba_[A-Za-z0-9_-]+$/.test(id), 'a vdba_ client ID or none');
  assert.equal(typeof file.window_recording, 'boolean');
  assert.ok(file.servers === null || file.servers === 'dev', 'the real servers (null) or the development ones ("dev"): nothing else');
  assert.ok(file.capture === null || release.capturePin(file) !== null, 'a pin is null or complete, never half written');
  assert.equal(WINDOW_RECORDING, file.window_recording);
  assert.equal(release.WINDOW_RECORDING, file.window_recording);
  assert.equal(TOOLS_WINDOW_RECORDING, file.window_recording, 'the tools read the same file');
  assert.equal(require('../recorder/lib/capture.js').WINDOW_RECORDING, file.window_recording, 'and so does the recorder');
});

test('a pinned capture program is a version and sha256 checksums for known computers, or it is no pin [REL-02]', () => {
  assert.deepEqual(release.capturePin({ capture: PIN }), PIN);
  assert.deepEqual(release.capturePin({ capture: { version: '1.2.3', checksums: { 'win32-x64': SUM_A } } }), { version: '1.2.3', checksums: { 'win32-x64': SUM_A } });
  // Only the version and the checksums are taken: a pin can never name another download address.
  assert.deepEqual(release.capturePin({ capture: { ...PIN, baseUrl: 'https://elsewhere.example', url: 'https://elsewhere.example/x.tar.gz' } }), PIN);
  const bad = [
    null,
    undefined,
    'v1',
    [],
    {},
    { version: '0.3.1-window.1' },
    { version: '0.3.1-window.1', checksums: {} },
    { version: '0.3.1-window.1', checksums: [] },
    { version: 'latest', checksums: { 'darwin-arm64': SUM_A } },
    { version: '0.3.1/../../x', checksums: { 'darwin-arm64': SUM_A } },
    { version: 'v0.3.1', checksums: { 'darwin-arm64': SUM_A } },
    { version: '0.3.1-window.1', checksums: { 'darwin-arm64': 'abc' } },
    { version: '0.3.1-window.1', checksums: { 'darwin-arm64': SUM_A.toUpperCase() } },
    { version: '0.3.1-window.1', checksums: { 'darwin-arm64': SUM_A, 'linux-arm64': SUM_B } },
    { version: '0.3.1-window.1', checksums: { 'darwin-arm64': SUM_A, 'darwin-x64': 7 } },
  ];
  for (const capture of bad) assert.equal(release.capturePin({ capture }), null, JSON.stringify(capture));
  assert.equal(release.capturePin({}), null);
  assert.equal(release.capturePin(null), null);
});

test('the installer gets the pinned program only on the computers the pin lists, from the same address [REL-03]', () => {
  const none = release.captureConfig(PACKAGE, { pin: null, platform: 'darwin', arch: 'arm64' });
  assert.equal(none, PACKAGE, 'no pin: the videodb package decides');

  const arm = release.captureConfig(PACKAGE, { pin: PIN, platform: 'darwin', arch: 'arm64' });
  assert.equal(arm.version, '0.3.1-window.1');
  assert.equal(arm.checksums['darwin-arm64'], SUM_A);
  assert.equal(arm.baseUrl, PACKAGE.baseUrl, 'the download address stays the package\'s own');
  assert.equal(arm.checksums['win32-x64'], PACKAGE.checksums['win32-x64']);
  assert.equal(PACKAGE.version, '0.3.1', 'the package\'s own settings are left as they were');
  assert.equal(release.captureConfig(PACKAGE, { pin: PIN, platform: 'darwin', arch: 'x64' }).checksums['darwin-x64'], SUM_B);

  // A computer the pin does not list keeps the package's program.
  assert.equal(release.captureConfig(PACKAGE, { pin: PIN, platform: 'win32', arch: 'x64' }), PACKAGE);
  assert.equal(release.captureConfig(PACKAGE, { pin: PIN, platform: 'linux', arch: 'x64' }), PACKAGE);

  // A package that names a version per computer: the pin wins for this one, the others stay.
  const perPlatform = { ...PACKAGE, platformVersions: { 'darwin-arm64': '0.3.3-managed.2', 'darwin-x64': '0.3.3-managed.2' } };
  const pinned = release.captureConfig(perPlatform, { pin: PIN, platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(pinned.platformVersions, { 'darwin-arm64': '0.3.1-window.1', 'darwin-x64': '0.3.3-managed.2' });
  assert.equal(pinned.version, '0.3.1-window.1');

  // What the SDK's installer downloads from these settings.
  const Installer = require('../test/sim/sdk-installer-url.cjs');
  const want = 'https://artifacts.videodb.io/capture/v0.3.1-window.1/capture-darwin-arm64.tar.gz';
  for (const build of [Installer.url, Installer.urlPerPlatform]) {
    assert.equal(build(arm, 'darwin-arm64'), want);
    assert.equal(build(pinned, 'darwin-arm64'), want, 'either kind of installer downloads the pinned program');
    assert.equal(build(release.captureConfig(PACKAGE, { pin: PIN, platform: 'win32', arch: 'x64' }), 'win32-x64'), 'https://artifacts.videodb.io/capture/v0.3.1/capture-win32-x64.tar.gz');
  }

  // The installer step really goes through it.
  assert.match(read('scripts/install-runtime.mjs'), /new Installer\(config\)/);
  assert.match(read('scripts/install-runtime.mjs'), /const config = release\.captureConfig\(JSON\.parse\(fs\.readFileSync\(paths\.userPath\(path\.join\(dir, 'package\.json'\)\), 'utf8'\)\)\.binaryConfig\);/);
});

test('the capture version a computer gets is the pin\'s, or the package\'s own [REL-04]', () => {
  assert.equal(release.captureVersion(PACKAGE, { pin: null, platform: 'darwin', arch: 'arm64' }), '0.3.1');
  assert.equal(release.captureVersion(PACKAGE, { pin: PIN, platform: 'darwin', arch: 'arm64' }), '0.3.1-window.1');
  assert.equal(release.captureVersion(PACKAGE, { pin: PIN, platform: 'win32', arch: 'x64' }), '0.3.1');
  assert.equal(release.captureVersion({ ...PACKAGE, platformVersions: { 'darwin-arm64': '0.3.3' } }, { pin: null, platform: 'darwin', arch: 'arm64' }), '0.3.3');
  assert.equal(release.captureVersion(undefined, { pin: null, platform: 'darwin', arch: 'arm64' }), 'unknown');
  // The recorder names its runtime by it, so what it learned about an older program is asked again after a new pin.
  assert.match(read('recorder/main.js'), /capture \$\{require\('\.\/lib\/release'\)\.captureVersion\(meta\.binaryConfig\)\}/);
});

test('a pinned capture program makes a runtime of its own; without a pin nothing changes for installs that exist [REL-05]', () => {
  const lock = fs.readFileSync(path.join(RECORDER_DIR, 'package-lock.json'));
  const plain = crypto.createHash('sha256').update(lock).digest('hex');
  assert.equal(lockHash({ pin: null, disk: {} }), plain, 'the same identity as before the switch existed');
  const arm = lockHash({ pin: PIN, platform: 'darwin', arch: 'arm64', disk: {} });
  const intel = lockHash({ pin: PIN, platform: 'darwin', arch: 'x64', disk: {} });
  assert.notEqual(arm, plain);
  assert.notEqual(arm, intel, 'each computer type has its own');
  assert.equal(lockHash({ pin: PIN, platform: 'win32', arch: 'x64', disk: {} }), plain, 'a computer the pin does not list keeps its runtime');
  assert.notEqual(lockHash({ pin: { ...PIN, version: '0.3.1-window.2' }, platform: 'darwin', arch: 'arm64', disk: {} }), arm, 'a new build is a new runtime');
  assert.notEqual(lockHash({ pin: { ...PIN, checksums: { ...PIN.checksums, 'darwin-arm64': SUM_B } }, platform: 'darwin', arch: 'arm64', disk: {} }), arm);
  const pinned = lockHash({ pin: null });
  const other = structuredClone(release.RELEASE);
  for (const target of Object.values(other.disk.targets)) target.sha256 = SUM_B;
  assert.notEqual(pinned, plain, 'the disk addon this release pins counts too');
  assert.notEqual(lockHash({ pin: null, disk: other }), pinned, 'another disk addon is a new runtime');
  if (!release.capturePin()) assert.equal(lockHash({ disk: {} }), plain, 'this release pins nothing');
});

test('the app\'s starter works out the same runtime identity on its own [REL-06]', () => {
  const reader = (json) => (file) => {
    assert.ok(file.endsWith(path.join('lib', 'release.json')));
    return typeof json === 'string' ? json : JSON.stringify(json);
  };
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'x64']]) {
    as(platform, arch, () => {
      assert.equal(boot.pinnedCapture('/x/recorder', reader({ window_recording: true, capture: PIN })), release.captureIdentity({ pin: PIN, platform, arch }), `${platform}-${arch}`);
      assert.equal(boot.pinnedCapture('/x/recorder', reader({ window_recording: false, capture: null })), '');
    });
  }
  as('darwin', 'arm64', () => {
    assert.equal(boot.pinnedCapture('/x/recorder', reader({ capture: PIN })), `\ncapture 0.3.1-window.1 ${SUM_A}`);
    for (const capture of [{ version: 'latest', checksums: PIN.checksums }, { version: PIN.version, checksums: { 'darwin-arm64': 'abc' } }, { version: PIN.version }, 'x', 7]) {
      assert.equal(boot.pinnedCapture('/x/recorder', reader({ capture })), '', JSON.stringify(capture));
      assert.equal(release.captureIdentity({ pin: release.capturePin({ capture }), platform: 'darwin', arch: 'arm64' }), '');
    }
    assert.equal(boot.pinnedCapture('/x/recorder', reader('not json')), '');
    assert.equal(
      boot.pinnedCapture('/x/recorder', () => {
        throw new Error('no such file');
      }),
      ''
    );
  });
  // With this repo's own release.json, on this computer.
  assert.equal(boot.pinnedCapture(RECORDER_DIR), release.captureIdentity());
});

test('what the plugin says follows the switch: a release that records no window promises none, and one that does has its capture program pinned [REL-07]', () => {
  const said = ['README.md', 'docs/guide.md', ...fs.readdirSync(path.join(ROOT, 'skills')).map((s) => `skills/${s}/SKILL.md`)];
  const aboutWindows = /screen icon|records? (?:a|one|the) window|recording a window|--window\b|--no-window\b|gray card/i;
  const help = TOOLS.map((t) => `${t.description} ${JSON.stringify(t.inputSchema)}`).join('\n');
  assert.deepEqual(TOOLS.map((t) => JSON.stringify(t.inputSchema)), buildTools({ windowRecording: WINDOW_RECORDING }).map((t) => JSON.stringify(t.inputSchema)));
  if (!WINDOW_RECORDING) {
    for (const file of said) {
      for (const [i, line] of read(file).split('\n').entries()) assert.doesNotMatch(line, aboutWindows, `${file}:${i + 1} talks about recording a window, which this release does not do`);
    }
    assert.doesNotMatch(help, /window|screen icon/i);
    assert.doesNotMatch(INSTRUCTIONS, /window|screen icon/i);
    assert.equal(SCREEN_CAPTURE_USAGE, 'Call.md uses this to record computer audio. It does not record your screen.');
    assert.match(read('skills/record/SKILL.md'), /It does not record the screen or a window\. If the user asks to record their screen or a window, tell them Call\.md records audio only, and ask whether to start the recording anyway\./);
  } else {
    // A capture program that records windows: a pin for both kinds of Mac, or the SDK's own from 0.3.4 on (checked by the SDK's checksum).
    // A pin for Windows alone (capture 0.3.6 there) leaves the Macs on the SDK's own.
    const pin = release.capturePin();
    const sdkCapture = JSON.parse(read('recorder/node_modules/videodb/package.json')).binaryConfig.version;
    const atLeast = (v, min) => { const a = v.split(/[.-]/).map(Number); const b = min.split('.').map(Number); for (let i = 0; i < 3; i += 1) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; return true; };
    assert.ok((pin && pin.checksums['darwin-arm64'] && pin.checksums['darwin-x64']) || atLeast(sdkCapture, '0.3.4'), 'recording a window needs a capture program that can: pinned for both kinds of Mac, or the SDK\'s 0.3.4 or newer');
    assert.match((read('README.md') + read('docs/guide.md')), /screen icon/, 'the README says how to record a window');
    assert.match(help, /window/);
    assert.match(SCREEN_CAPTURE_USAGE, /your main display, unless you choose a window or audio only/);
  }
  for (const text of [SCREEN_CAPTURE_USAGE, ...said.map(read)]) assert.ok(!text.includes(String.fromCharCode(0x2014)), 'no long dashes');
});

test('people sign in through the VideoDB console, unless the file says exactly "browser" [REL-18]', () => {
  assert.equal(release.signInMode({ sign_in: 'console' }), 'console');
  assert.equal(release.signInMode({ sign_in: 'browser' }), 'browser');
  for (const sign_in of [undefined, null, '', 'Browser', 'oauth', 'https://evil.example', true, 1, ['browser'], { browser: true }]) {
    assert.equal(release.signInMode({ sign_in }), 'console', JSON.stringify(sign_in));
  }
  assert.equal(release.signInMode(null), 'console');
  // This release: Sign in with VideoDB, on the production servers, with the issued client ID.
  assert.equal(release.SIGN_IN, 'browser');
  assert.equal(JSON.parse(read('recorder/lib/release.json')).sign_in, 'browser');
  assert.equal(JSON.parse(read('recorder/lib/release.json')).servers, null);
  assert.match(release.OAUTH_CLIENT_ID || '', /^vdba_/);
  // The console is the one of this build's servers, never an address of its own.
  assert.equal(release.SERVER_SETS.production.console, 'https://console.videodb.io');
  assert.deepEqual(Object.keys(release.SERVER_SETS), ['production'], 'the real servers are the only set written in the code');
});

/** A made-up set of servers, as a servers file holds one. No test needs the VideoDB team's own file. */
const EXAMPLE_SERVERS = { name: 'dev', api: 'https://api.dev.example', console: 'https://console.dev.example', connector: 'https://mcp.dev.example/mcp', player: 'https://player.dev.example', oauth_client_id: 'vdba_EXAMPLE_client' };
/** Writes a servers file in a temporary folder that goes with the test. Returns its path. */
function serversFile(t, value = EXAMPLE_SERVERS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-servers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'servers.json');
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}
const NO_TEAM_FILE = { teamFile: path.join(os.tmpdir(), 'callmd-no-such-folder', 'dev-servers.json') };

test('a build talks to the real VideoDB servers; the development ones come from a servers file, only in a development run, and never from an address in release.json [REL-17]', (t) => {
  const real = release.servers({ servers: null }, {});
  assert.deepEqual(real, {
    name: 'production',
    api: 'https://api.videodb.io',
    console: 'https://console.videodb.io',
    connector: 'https://mcp.videodb.io/mcp',
    player: 'https://player.videodb.io',
    pages: 'https://api2.director.videodb.io',
    claude: 'https://claude.ai/directory/videodb',
    chatgpt: 'https://chatgpt.com/plugins/videodb',
    mcpDocs: 'https://videodb.io/agents',
  });
  const file = serversFile(t);
  const devRun = { CALL_MD_DEV: '1', CALL_MD_SERVERS_FILE: file };
  const dev = release.servers({ servers: 'dev' }, devRun);
  assert.deepEqual(dev, { name: 'dev', api: 'https://api.dev.example', console: 'https://console.dev.example', connector: 'https://mcp.dev.example/mcp', player: 'https://player.dev.example', pages: null, claude: null, chatgpt: null, mcpDocs: null, oauthClientId: 'vdba_EXAMPLE_client' });
  const pages = 'https://pages.dev.example';
  const withPages = serversFile(t, { ...EXAMPLE_SERVERS, pages });
  assert.deepEqual(release.servers({ servers: 'dev' }, { ...devRun, CALL_MD_SERVERS_FILE: withPages }), { ...dev, pages });
  assert.throws(() => release.serverSet({ ...EXAMPLE_SERVERS, pages: 'http://pages.dev.example' }), /pages/);
  // Anything else is the real servers: the file can never point a build somewhere of its own, with or without a servers file.
  for (const servers of [undefined, '', 'DEV', 'staging', 'https://evil.example', { api: 'https://evil.example' }, ['dev'], true, 1]) {
    assert.equal(release.servers({ servers }, {}), real, JSON.stringify(servers));
    assert.equal(release.servers({ servers }, devRun), real, JSON.stringify(servers));
  }
  assert.equal(release.servers(null, {}), real);
  assert.equal(release.servers({}, {}), real);
  assert.ok(Object.isFrozen(real) && Object.isFrozen(dev));
  assert.equal(release.SERVERS, release.servers(JSON.parse(read('recorder/lib/release.json'))), 'this build follows its own file');
  // A servers file is read only in a development run: without CALL_MD_DEV=1 it changes nothing.
  assert.equal(release.servers({ servers: null }, { CALL_MD_SERVERS: 'dev', CALL_MD_SERVERS_FILE: file }), real);
  assert.equal(release.servers({ servers: null }, { CALL_MD_DEV: '1', CALL_MD_SERVERS_FILE: file }), real, 'and a file by itself selects nothing: production is the default');
  assert.equal(release.servers({ servers: 'dev' }, { ...devRun, CALL_MD_SERVERS: 'production' }), real);
  // A release.json that says "dev" outside a development run is refused, not started on other servers.
  assert.throws(() => release.servers({ servers: 'dev' }, { CALL_MD_SERVERS_FILE: file }), (e) => e.code === 'CALL_MD_SERVERS' && /CALL_MD_DEV=1/.test(e.message) && /CALL_MD_SERVERS_FILE/.test(e.message));
  // Each set has its own client ID for Sign in with VideoDB: the real servers' from release.json, a file's from the file.
  assert.equal(release.oauthClientId({ oauth_client_ids: { production: 'vdba_REAL_client', dev: 'vdba_OTHER_client' } }, real), 'vdba_REAL_client');
  assert.equal(release.oauthClientId({ oauth_client_ids: { production: 'vdba_REAL_client', dev: 'vdba_OTHER_client' } }, dev), 'vdba_EXAMPLE_client');
  assert.equal(release.oauthClientId({ oauth_client_ids: { production: 'vdba_REAL_client' } }, release.serverSet({ ...EXAMPLE_SERVERS, oauth_client_id: undefined })), null, 'a set without one never borrows the real one');
  assert.equal(release.oauthClientId({ oauth_client_ids: { production: 'not an id' } }, real), null);

  // Every place that names a VideoDB server takes it from there.
  assert.match(read('recorder/lib/auth.js'), /apiBase: SERVERS\.api,/);
  assert.equal(require('../recorder/lib/auth.js').authConfig({}, {}).issuer, real.console);
  assert.match(read('recorder/lib/credits.js'), /const CONSOLE_URL = require\('\.\/release'\)\.SERVERS\.console;/);
  assert.match(read('recorder/lib/recorder.js'), /\(s\.auth && s\.auth\.api_base\) \|\| SERVERS\.api\)/);

  // No test build tag anywhere: Settings names the console the key comes from, the review page the connector to add.
  for (const f of ['recorder/main.js', 'recorder/lib/menus.js', 'recorder/ui/settings.js', 'recorder/ui/settings.html']) assert.doesNotMatch(read(f).replace(/\/\/.*$|^\s*\*.*$/gm, ''), /['"`][^'"`]*Test build/i, f);
  const R = require('../recorder/lib/review.js');
  assert.deepEqual(R.connectOffer(real).links.map((l) => l.href), ['https://claude.ai/directory/videodb', 'https://chatgpt.com/plugins/videodb']);
  assert.deepEqual(R.connectOffer(dev).links, [], 'the pages that add VideoDB to an assistant do not reach the test servers');
  assert.match(R.connectOffer(dev).note, /custom connector.*https:\/\/mcp\.dev\.example\/mcp/);
  // A call's page may frame the player of the servers it was written on, and VideoDB's own: nothing else.
  assert.deepEqual(R.playerHosts(real), ['player.videodb.io'], 'the real servers never list another player');
  assert.deepEqual(R.playerHosts(dev), ['player.videodb.io', 'player.dev.example']);
  assert.doesNotMatch(read('recorder/lib/review.js'), /frame-src https:/, 'the page takes its frame list from the servers, never from a written address');
  // And it must be turned back before anything is published: the team's page says so.
  if (HAS_INTERNAL) assert.match(read(path.join('docs', 'internal', 'public-release.md')), /"servers": null/);
  else t.diagnostic(NO_INTERNAL);
});

test('the README says how to find meetings in Claude and ChatGPT through VideoDB, and the skill mentions it once without naming one assistant [CONN-04]', () => {
  const readme = (read('README.md') + read('docs/guide.md'));
  const at = readme.indexOf('## Find your meetings in Claude and ChatGPT');
  assert.ok(at > 0, 'the section is there');
  const section = readme.slice(at, readme.indexOf('\n## ', at + 5));
  // Written for meetings, with the three ways to connect, and the same account everywhere.
  assert.match(section, /find your meeting recordings in Claude or ChatGPT and continue your work there/);
  for (const link of ['https://claude.ai/directory/videodb', 'https://chatgpt.com/plugins/videodb', 'https://mcp.videodb.io/mcp']) assert.ok(section.includes(link), link);
  assert.match(section, /the same VideoDB account you use in Call\.md/);
  for (const item of ['**Connect Claude**', '**Connect ChatGPT**', '**Assistants ▸ Copy MCP Address**', '**Ask Claude**']) assert.ok(section.includes(item), `the menu item, by its name: ${item}`);
  // The MCP server's address is one click in the menu, and the README names the same page for each app.
  assert.match(section, /\*\*Set Up Other Apps\*\* opens \[VideoDB's guide for each app\]/);
  assert.ok(section.includes(release.SERVER_SETS.production.mcpDocs), 'the page with the steps for each app');
  // VideoDB is the common place: the app writes each call there, and the assistant reads the same account.
  assert.match(section, /VideoDB is the common place between the two\. Call\.md writes each call into your VideoDB account\. Claude and ChatGPT read that same account through VideoDB's connector\./);
  // Call.md brings no plugin of its own for this: it points to VideoDB's, under the account the person already has.
  assert.match(section, /Call\.md has no plugin or connector of its own for this\. It uses VideoDB's, and you are already signed in to VideoDB in Call\.md/);
  assert.match(section, /During setup, \*\*Which AI app is your default\?\*\* offers Claude and ChatGPT\. If you click \*\*Skip\*\*, the first Saved card has \*\*Ask\*\* beside Open/);
  // Signing in is Sign in with VideoDB, so the recordings go to that account.
  assert.match(readme, /Call\.md signs in to your VideoDB account, because that is where your recordings go\./);
  assert.match(readme, /1\. Click \*\*Sign in with VideoDB\*\* on the Connect card above the Call\.md controls/);
  // Sign in once: the README says where signing in ends, and what Call.md cannot do for you.
  assert.match(readme, /\*\*Sign in once\.\*\* After you sign in, your browser opens the Call\.md welcome page in the VideoDB console\./);
  assert.match(readme, /Call\.md cannot add VideoDB to your Claude or ChatGPT account: only you can, from there/);
  assert.match(readme, /It checks the name only, opens nothing, and that answer stays on your computer\./);
  // The links are the ones the app itself opens.
  assert.equal(release.SERVER_SETS.production.claude, 'https://claude.ai/directory/videodb');
  assert.equal(release.SERVER_SETS.production.chatgpt, 'https://chatgpt.com/plugins/videodb');
  assert.equal(release.SERVER_SETS.production.connector, 'https://mcp.videodb.io/mcp');
  const { trayMenu, ICONS } = require('../recorder/lib/menus');
  const menu = trayMenu({ signedIn: true, status: 'idle' });
  assert.deepEqual(menu.filter((item) => item.action?.startsWith('connect-')), [
    { label: 'Connect Claude', icon: ICONS.claude, action: 'connect-claude' },
    { label: 'Connect ChatGPT', icon: ICONS.chatgpt, action: 'connect-chatgpt' },
  ]);
  assert.ok(menu.some((item) => item.label === 'Assistants' && item.icon === ICONS.aiApps && item.submenu));
  // What Call.md does for this is open a web page: the privacy section says so.
  assert.match(readme, /\*\*VideoDB in Claude and ChatGPT\.\*\* The two menu items and the connect card only open a web page/);

  const skill = read('skills/call-md/SKILL.md');
  assert.match(skill, /\*\*Finding recordings from any chat\.\*\*/);
  assert.match(skill, /Mention this once, in one line, when it helps/);
  assert.match(skill, /Never connect anything for the user/);
  assert.match(skill, /sign in there with the same VideoDB account/);
  // And how the recording gets to VideoDB on a Mac, so the assistant can say why a link is not there yet.
  assert.match(skill, /Call\.md has to stay open until then/);
  assert.match(readme, /\*\*How the recording gets to your account on a Mac\.\*\*/);
  // Said as the app says it: processing, never sending or where the recording is.
  assert.match(readme, /processing continues the next time Call\.md runs/);
  assert.doesNotMatch(readme, /video file on your Mac|deleted from your Mac|videodb-recorder/);
});

/** Every text file of the repository outside docs/internal must match none of the patterns. */
function namesNothing(patterns) {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(e.name)) continue;
      const file = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (path.relative(ROOT, file) !== path.join('docs', 'internal')) walk(file);
      } else if (/\.(md|json|js|cjs|mjs|html|sh|patch)$/.test(e.name)) files.push(file);
    }
  };
  walk(ROOT);
  assert.ok(files.length > 100, 'the walk found the repo');
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    for (const [i, line] of fs.readFileSync(file, 'utf8').split('\n').entries()) {
      for (const pattern of patterns) assert.doesNotMatch(line, pattern, `${rel}:${i + 1} belongs in docs/internal`);
    }
  }
}

// The checks that name nothing private: they run in the public copy too.
test('nothing outside docs/internal names an internal pull request, a decision number, a colleague\'s address, a development server or somebody\'s home folder [REL-16]', () => {
  namesNothing(PUBLIC_SAFE);
});

// The names themselves are the team's own list, which stays in docs/internal: this file names none of them.
test('nothing outside docs/internal names a private repo, a colleague or an internal tool [REL-16]', { skip: HAS_INTERNAL ? false : NO_INTERNAL }, () => {
  namesNothing(privateNames());
  // The team's own pages are there, and say so.
  for (const page of ['distribution.md', 'window-recording.md', 'public-release.md']) {
    assert.match(read(path.join('docs', 'internal', page)), /This page is for the VideoDB team\./, page);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'docs', 'internal', 'window-recording-text.patch')), 'the words to put back when recording a window is turned on');
});

test('a development run can try the production servers (CALL_MD_DEV=1 CALL_MD_SERVERS=production); a build never reads it', () => {
  assert.equal(release.devServers({ CALL_MD_DEV: '1', CALL_MD_SERVERS: 'production' }), null, 'null is the real servers');
  assert.equal(release.devServers({ CALL_MD_DEV: '1', CALL_MD_SERVERS: 'dev' }), 'dev');
  assert.equal(release.devServers({ CALL_MD_SERVERS: 'production' }), undefined, 'without CALL_MD_DEV=1 the file decides');
  assert.equal(release.devServers({ CALL_MD_DEV: '1', CALL_MD_SERVERS: 'https://evil.example' }), undefined);
});

test('CALL_MD_SERVERS=dev without a servers file stops with a message that names CALL_MD_SERVERS_FILE, and never goes on to the production servers [REL-17]', (t) => {
  const asked = { CALL_MD_DEV: '1', CALL_MD_SERVERS: 'dev' };
  const refused = (fn, said) => assert.throws(fn, (e) => e.code === 'CALL_MD_SERVERS' && said.test(e.message), String(said));
  // No file named, and no team file in this copy.
  refused(() => release.servers({ servers: null }, asked, NO_TEAM_FILE), /Set CALL_MD_SERVERS_FILE to a servers file/);
  refused(() => release.servers({ servers: 'dev' }, { CALL_MD_DEV: '1' }, NO_TEAM_FILE), /CALL_MD_SERVERS_FILE/);
  // A file that is named and is not there, or cannot be used, is an error too: never the team's file or production instead.
  refused(() => release.servers({ servers: null }, { ...asked, CALL_MD_SERVERS_FILE: NO_TEAM_FILE.teamFile }), /CALL_MD_SERVERS_FILE .*there is no such file/);
  refused(() => release.servers({ servers: null }, { ...asked, CALL_MD_SERVERS_FILE: serversFile(t, '{ not json') }), /could not be read as JSON/);
  const bad = (change, said) => refused(() => release.servers({ servers: null }, { ...asked, CALL_MD_SERVERS_FILE: serversFile(t, { ...EXAMPLE_SERVERS, ...change }) }), said);
  bad({ name: 'production' }, /"name"/);
  bad({ name: undefined }, /"name"/);
  bad({ api: 'http://api.dev.example' }, /"api" must be an https address/);
  bad({ console: 'javascript:alert(1)' }, /"console" must be an https address/);
  bad({ connector: undefined }, /"connector" must be an https address/);
  bad({ player: 'https://user:secret@player.dev.example' }, /"player" must be an https address/);
  bad({ oauth_client_id: 'something else' }, /"oauth_client_id"/);
  refused(() => release.servers({ servers: null }, { ...asked, CALL_MD_SERVERS_FILE: serversFile(t, '[]') }), /not a JSON object/);
  // What a file says about the assistants' pages is not followed: those reach the real servers only.
  const set = release.servers({ servers: null }, { ...asked, CALL_MD_SERVERS_FILE: serversFile(t, { ...EXAMPLE_SERVERS, claude: 'https://evil.example', chatgpt: 'https://evil.example', mcpDocs: 'https://evil.example', oauth_client_id: undefined }) });
  assert.deepEqual([set.claude, set.chatgpt, set.mcpDocs, set.oauthClientId], [null, null, null, null]);
  // The team's own file is used when no other is named, where that folder exists.
  const team = serversFile(t, { ...EXAMPLE_SERVERS, name: 'team' });
  assert.equal(release.servers({ servers: null }, asked, { teamFile: team }).name, 'team');
  assert.equal(release.servers({ servers: null }, { ...asked, CALL_MD_SERVERS_FILE: serversFile(t) }, { teamFile: team }).name, 'dev', 'a named file comes first');

  // The same from outside, as the app meets it at start: the recorder's own modules stop, and say what to set.
  const env = { ...process.env, ...asked, CALL_MD_SERVERS_FILE: NO_TEAM_FILE.teamFile };
  delete env.NODE_TEST_CONTEXT;
  const load = (code, withEnv = env) => spawnSync(process.execPath, ['-e', code], { cwd: ROOT, env: withEnv, encoding: 'utf8', timeout: 60_000 });
  const stopped = load("require('./recorder/lib/auth.js')");
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /CALL_MD_SERVERS_FILE \(.*\) could not be read as JSON: there is no such file/);
  // The tools that never talk to a server (the installer, the command line) are not stopped by it.
  const tools = load("console.log(require('./recorder/lib/release.js').WINDOW_RECORDING)");
  assert.equal(tools.status, 0, tools.stderr);
  // With a file, the run is on that file's servers, with its client ID.
  const onFile = load("const r = require('./recorder/lib/release.js'); console.log(JSON.stringify([require('./recorder/lib/auth.js').authConfig({}, {}).issuer, r.OAUTH_CLIENT_ID, require('./recorder/lib/review.js').playerHosts()]))", { ...env, CALL_MD_SERVERS_FILE: serversFile(t) });
  assert.equal(onFile.status, 0, onFile.stderr);
  assert.deepEqual(JSON.parse(onFile.stdout), ['https://console.dev.example', 'vdba_EXAMPLE_client', ['player.videodb.io', 'player.dev.example']]);
  const noConsole = load("const cfg = require('./recorder/lib/auth.js').authConfig(); console.log(JSON.stringify([cfg.consoleUrl, cfg.issuer]))", {
    ...env, CALL_MD_SERVERS_FILE: serversFile(t, { ...EXAMPLE_SERVERS, console: undefined }), CALL_MD_AUTH_ISSUER: 'https://issuer.example',
  });
  assert.equal(noConsole.status, 0, noConsole.stderr);
  assert.deepEqual(JSON.parse(noConsole.stdout), [null, 'https://issuer.example']);
  // And main.js settles the servers before it loads anything else, and stops with the message.
  const main = read('recorder/main.js');
  const settled = main.indexOf("void require('./lib/release').SERVERS;");
  assert.ok(settled > 0 && settled < main.indexOf("require('./lib/auth')"), 'before the modules that use the servers');
  assert.match(main.slice(settled, settled + 400), /e\.code !== 'CALL_MD_SERVERS'\) throw e;\s+process\.stderr\.write\(`Call\.md did not start: \$\{e\.message\}\\n`\);\s+app\.exit\(1\);/);
  // The log says which set a run is on, by its name only.
  assert.match(main, /log\('info', 'recorder ready', \{.*servers: SERVERS\.name \}\);/);
});

test('the development servers are the team\'s own file where its folder is, and nowhere else: without it, asking for them says what to set [REL-17]', (t) => {
  const asked = { CALL_MD_DEV: '1', CALL_MD_SERVERS: 'dev' };
  if (!HAS_INTERNAL) {
    t.diagnostic(NO_INTERNAL);
    assert.throws(() => release.servers({ servers: null }, asked), (e) => e.code === 'CALL_MD_SERVERS' && /Set CALL_MD_SERVERS_FILE to a servers file/.test(e.message));
    return;
  }
  const set = release.servers({ servers: null }, asked);
  assert.equal(set.name, 'dev');
  assert.notEqual(set.console, release.SERVER_SETS.production.console);
  assert.match(release.oauthClientId({}, set) || '', /^vdba_/, 'with its own client ID for Sign in with VideoDB');
  assert.match(read(path.join('docs', 'internal', 'README.md')), /CALL_MD_SERVERS_FILE/, 'and the team\'s page says how to run against it');
});
