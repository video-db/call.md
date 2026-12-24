// The standalone Call.md app: the Call.md.app with the recorder inside it, in ~/Applications.
// Covered here: its starter (recorder/boot/standalone.js), its data folder, what the plugin does
// while that app is installed (it installs and builds nothing, and uses the app) and the build
// (scripts/build-standalone.mjs).
// The simulated Mac of test/sim runs all of it on any system.
// Cases from the team's case catalogue are named in brackets.
// Run with: node --test test/*.test.mjs

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { tmpDir, removeAll, simEnv, appIn, inSim, runHook, readJson, starts, waitFor, wait, alive, ROOT, HOOK, INSTALLER } from './sim/helpers.mjs';
import { PLUGIN_VERSION, UPDATE_HOW, REINSTALL_HINT, APP_IDENTITY_REQUIREMENT, MAC_BUNDLE_ID } from '../scripts/lib/common.mjs';
import { assemble, pack, archiveName, PLUGIN_PARTS, sha256Of } from '../scripts/build-standalone.mjs';
import { putAddons } from './sim/disk-addons.mjs';
import { stopTestRecordersAfterAll } from './lib-stop-recorders.mjs';

stopTestRecordersAfterAll('callmd-(test-apps|plugin-data-)');

const require = createRequire(import.meta.url);
const S = require('../recorder/boot/standalone.js');
const P = require('../recorder/lib/paths.js');
const Startup = require('../recorder/lib/startup.js');
const CLI = path.join(ROOT, 'scripts', 'callmd.mjs');
const skipOnWindows = { skip: process.platform === 'win32' };

after(removeAll);

/** A runtime folder as the plugin's installer leaves it: the SDK with its capture program, and Electron's package. */
function fakeRuntime() {
  const runtime = tmpDir('callmd-rt-');
  const nm = path.join(runtime, 'node_modules');
  fs.mkdirSync(path.join(nm, 'videodb', 'bin', 'VideoDBCapture.app', 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'videodb', 'package.json'), JSON.stringify({ name: 'videodb', version: '0.3.2', binaryConfig: { version: '1.2.3' } }));
  fs.writeFileSync(path.join(nm, 'videodb', 'bin', 'VideoDBCapture.app', 'Contents', 'MacOS', 'VideoDBCapture'), '#!/bin/sh\n', { mode: 0o755 });
  fs.mkdirSync(path.join(nm, 'electron'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'electron', 'package.json'), JSON.stringify({ name: 'electron', version: '42.11.18' }));
  fs.mkdirSync(path.join(nm, '.bin'), { recursive: true });
  fs.writeFileSync(path.join(nm, '.bin', 'electron'), '');
  fs.mkdirSync(path.join(nm, 'ws'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'ws', 'package.json'), '{"name":"ws"}');
  fs.writeFileSync(path.join(runtime, '.installed.json'), '{}');
  return runtime;
}

/** The standalone app in a simulated Mac's Applications folder, put together by the real build step. */
function standaloneIn(env, { version = PLUGIN_VERSION } = {}) {
  const app = appIn(env);
  fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'app'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), JSON.stringify({ CFBundleIdentifier: MAC_BUNDLE_ID }));
  const { appDir } = assemble({ app, runtime: fakeRuntime(), version });
  // The fake recorder reads its version here, as the real one does.
  const manifest = path.join(appDir, 'plugin', '.claude-plugin', 'plugin.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), version }));
  return { app, appDir };
}

/** A simulated Mac with its own Applications folder and its own standalone data folder. */
function mac(extra = {}) {
  const log = path.join(tmpDir('callmd-simlog-'), 'tools.log');
  return simEnv('darwin', { CALL_MD_STANDALONE_DATA: tmpDir('callmd-standalone-'), SIM_LOG: log, ...extra });
}

const toolLog = (env) => (fs.existsSync(env.SIM_LOG) ? fs.readFileSync(env.SIM_LOG, 'utf8').split('\n').filter(Boolean) : []);

function cli(args, env, { data } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args, ...(data ? ['--data', data] : [])], { encoding: 'utf8', env, timeout: 90_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function stopRecorder(dataDir) {
  const info = readJson(path.join(dataDir, 'recorder.json'));
  if (info && alive(info.pid)) {
    process.kill(info.pid);
    await waitFor(() => !alive(info.pid), 5000);
  }
}

// ------------------------------------------------------- the data folder

test('the standalone app has one data folder per user, and only a test or a developer can move it [SA-01]', () => {
  // Exercise installed defaults outside the runner, which always enforces isolation.
  const env = { ...process.env, HOME: tmpDir(), USERPROFILE: tmpDir() };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['-'], { env, encoding: 'utf8', input: String.raw`
    const assert = require('node:assert/strict');
    const P = require(${JSON.stringify(require.resolve('../recorder/lib/paths.js'))});
    assert.equal(P.standaloneDataDir({}, { platform: 'darwin', home: '/Users/ada' }), '/Users/ada/Library/Application Support/Call.md');
    assert.equal(P.standaloneDataDir({ LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' }, { platform: 'win32', home: 'C:\\Users\\ada' }), 'C:\\Users\\ada\\AppData\\Local\\Call.md');
    assert.equal(P.standaloneDataDir({}, { platform: 'win32', home: 'C:\\Users\\ada' }), 'C:\\Users\\ada\\AppData\\Local\\Call.md');
    assert.equal(P.standaloneDataDir({}, { platform: 'linux', home: '/home/ada' }), '/home/ada/.local/share/Call.md');
    // A project's settings can set a variable for the commands a session runs: it must not move the folder.
    assert.equal(P.standaloneDataDir({ CALL_MD_STANDALONE_DATA: '/tmp/elsewhere' }, { platform: 'darwin', home: '/Users/ada' }), '/Users/ada/Library/Application Support/Call.md');
    assert.equal(P.standaloneDataDir({ CALL_MD_STANDALONE_DATA: '/tmp/elsewhere', CALL_MD_DEV: '1' }, { platform: 'darwin', home: '/Users/ada' }), '/tmp/elsewhere');
  ` });
  assert.equal(result.status, 0, result.stderr);
  const folder = tmpDir();
  assert.equal(P.standaloneDataDir({ CALL_MD_STANDALONE_DATA: folder, NODE_TEST_CONTEXT: 'child' }), folder);
  // A test run that set nothing never gets the real folder.
  const inTest = P.standaloneDataDir({ NODE_TEST_CONTEXT: 'child' }, { platform: 'darwin', home: '/Users/ada' });
  assert.ok(inTest.startsWith(os.tmpdir()), inTest);
});

// ------------------------------------------------------------ the starter

test('the starter runs only the recorder inside its own app, on the fixed data folder [SA-02, SEC-25]', () => {
  const env = mac();
  const { appDir } = standaloneIn(env);
  const main = path.join(appDir, 'plugin', 'recorder', 'main.js');
  const runtime = path.join(appDir, 'runtime');
  const plan = S.planStart(['/Applications/Call.md.app/Contents/MacOS/Call.md'], appDir, { env });
  assert.deepEqual(plan, { main, argv: ['/Applications/Call.md.app/Contents/MacOS/Call.md', main, `--data-dir=${env.CALL_MD_STANDALONE_DATA}`, `--runtime=${runtime}`], dataDir: env.CALL_MD_STANDALONE_DATA, runtime });
  // macOS adds its own argument when it opens an app; the recorder's Restart hands back what it was started with.
  assert.equal(S.planStart(['/x', '-psn_0_12345'], appDir, { env }).main, main);
  // Windows' installer opens Call.md after an update with --updated (electron-builder's StartApp); refused, Call.md would not reopen.
  assert.equal(S.planStart(['/x', '--updated'], appDir, { env }).main, main);
  // Call.md opening itself again after an older copy was quit for it: the recorder gets the switch, which moves that copy to the Trash.
  const tidy = S.planStart(['/x', '--tidy-copies-now'], appDir, { env });
  assert.equal(tidy.main, main);
  assert.equal(tidy.argv[tidy.argv.length - 1], '--tidy-copies-now');
  const again = S.planStart(['/x', main, '--data-dir=/tmp/another-folder', '--runtime=/tmp/another-runtime'], appDir, { env });
  assert.equal(again.dataDir, env.CALL_MD_STANDALONE_DATA, 'the folders are worked out again, never taken from the arguments');
  assert.equal(again.runtime, runtime);
  // Anything else is refused: another program to run, a switch, a debugging port.
  for (const args of [['/tmp/evil/recorder/main.js'], ['--inspect=9229'], ['--remote-debugging-port=9222'], [main, '--memory-credentials'], ['.']]) {
    const refused = S.planStart(['/x', ...args], appDir, { env });
    assert.deepEqual([refused.main, refused.refused, refused.removed], [null, true, false], args.join(' '));
    assert.match(refused.reason, /^unexpected arguments: /);
  }
});

test('the packaged Linux start runs again on the X display: its relaunch arguments go back through the starter [SA-02]', () => {
  const env = { ...mac(), XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };
  const { appDir } = standaloneIn(env);
  const exe = '/opt/Call.md/call-md';
  const first = S.planStart([exe], appDir, { env, platform: 'linux' });
  assert.ok(first.main, first.reason);
  // main.js (the recorder) sees the starter's arguments, decides to start again, and hands them back with the flag.
  const start = Startup.ozoneStart({ platform: 'linux', env, argv: first.argv, reachable: () => true });
  assert.equal(start.relaunch, true);
  assert.equal(start.args[start.args.length - 1], '--ozone-platform=x11');
  const second = S.planStart([exe, ...start.args], appDir, { env, platform: 'linux' });
  assert.equal(second.main, first.main, second.reason);
  assert.deepEqual(second.argv, [...first.argv, '--ozone-platform=x11'], 'the flag survives, once, and the folders are worked out again');
  // The second copy does not start a third.
  assert.equal(Startup.ozoneStart({ platform: 'linux', env, argv: second.argv, reachable: () => true }).relaunch, false);
  // Only exactly this value, and only on Linux: another value or another platform is refused as before.
  for (const [platform, arg] of [['darwin', '--ozone-platform=x11'], ['win32', '--ozone-platform=x11'], ['linux', '--ozone-platform=wayland'], ['linux', '--ozone-platform=x11 '], ['linux', '--ozone-platform'], ['linux', '--ozone-platform-hint=x11']]) {
    const refused = S.planStart([exe, arg], appDir, { env, platform });
    assert.deepEqual([refused.main, refused.refused], [null, true], `${platform} ${arg}`);
    assert.match(refused.reason, /^unexpected arguments: /);
  }
});

test('the starter says the app is incomplete when a part is missing, and never that a plugin was removed [SA-03]', () => {
  const env = mac();
  const { appDir } = standaloneIn(env);
  const broken = (change) => {
    const copy = path.join(tmpDir('callmd-broken-'), 'app');
    fs.cpSync(appDir, copy, { recursive: true });
    change(copy);
    return S.planStart(['/x'], copy, { env });
  };
  const cases = [
    [(d) => fs.rmSync(path.join(d, 'plugin', 'recorder', 'main.js')), /the recorder is missing from the app/],
    [(d) => fs.rmSync(path.join(d, 'runtime'), { recursive: true }), /the VideoDB SDK is missing from the app/],
    [(d) => fs.rmSync(path.join(d, 'callmd.json')), /callmd\.json is missing from the app/],
    // The app a plugin builds names a data folder there: it is not this starter's app.
    [(d) => fs.writeFileSync(path.join(d, 'callmd.json'), JSON.stringify({ data_dir: '/tmp/data' })), /does not say this is the standalone app/],
  ];
  for (const [change, reason] of cases) {
    const plan = broken(change);
    assert.deepEqual([plan.main, plan.refused, plan.removed, plan.damaged], [null, false, false, true]);
    assert.match(plan.reason, reason);
  }
  assert.match(S.DAMAGED_MESSAGE, /^Call\.md is incomplete, so it cannot start\. Install it again with the Call\.md installer\.$/);
  assert.deepEqual(S.readConfig(appDir), { standalone: true, version: PLUGIN_VERSION });
});

// ----------------------------------------------------------------- build

test('the build puts the recorder, the CLI, the tools and the runtime inside the app, and nothing else [SA-04]', () => {
  const env = mac();
  const { appDir } = standaloneIn(env, { version: '9.8.7' });
  const has = (...p) => fs.existsSync(path.join(appDir, ...p));
  // The starter is the standalone one, byte for byte, under the name Electron runs.
  assert.equal(fs.readFileSync(path.join(appDir, 'boot.js'), 'utf8'), fs.readFileSync(path.join(ROOT, 'recorder', 'boot', 'standalone.js'), 'utf8'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')), { name: 'call-md', productName: 'Call.md', version: '9.8.7', private: true, main: 'boot.js' });
  const config = JSON.parse(fs.readFileSync(path.join(appDir, 'callmd.json'), 'utf8'));
  assert.deepEqual({ ...config, built_at: null }, { standalone: true, version: '9.8.7', electron: '42.11.18', videodb: '0.3.2', built_at: null });
  assert.ok(!('data_dir' in config), 'no data folder is written into the app: it is the same for everyone');
  for (const part of PLUGIN_PARTS) assert.ok(has('plugin', part), `plugin/${part}`);
  for (const file of [['recorder', 'main.js'], ['recorder', 'lib', 'paths.js'], ['recorder', 'ui'], ['scripts', 'callmd.mjs'], ['scripts', 'mcp-server.mjs'], ['scripts', 'lib', 'common.mjs'], ['skills', 'record', 'SKILL.md'], ['.claude-plugin', 'plugin.json']]) {
    assert.ok(has('plugin', ...file), file.join('/'));
  }
  for (const gone of [['test'], ['docs'], ['install'], ['recorder', 'test'], ['recorder', 'node_modules'], ['.git'], ['.github']]) assert.ok(!has('plugin', ...gone), `no ${gone.join('/')}`);
  // The runtime: the SDK and its capture program (still runnable), the other packages, and no Electron (the app is Electron).
  assert.ok(has('runtime', 'node_modules', 'videodb', 'package.json'));
  assert.ok(has('runtime', 'node_modules', 'ws', 'package.json'));
  assert.ok(has('runtime', 'package-lock.json'));
  const capture = path.join(appDir, 'runtime', 'node_modules', 'videodb', 'bin', 'VideoDBCapture.app', 'Contents', 'MacOS', 'VideoDBCapture');
  if (process.platform !== 'win32') assert.ok(fs.statSync(capture).mode & 0o100, 'the capture program is still a program');
  assert.ok(!has('runtime', 'node_modules', 'electron'));
  assert.ok(!has('runtime', 'node_modules', '.bin'));
  // And the starter accepts exactly this layout.
  assert.equal(S.planStart(['/x'], appDir, { env }).main, path.join(appDir, 'plugin', 'recorder', 'main.js'));
  // A build from something that is not an app, or from a runtime without the SDK, stops.
  assert.throws(() => assemble({ app: tmpDir(), runtime: fakeRuntime() }), /is not an app/);
  const app = path.join(tmpDir(), 'Call.md.app');
  fs.mkdirSync(path.join(app, 'Contents'), { recursive: true });
  assert.throws(() => assemble({ app, runtime: tmpDir() }), /the VideoDB SDK is missing/);
});

test('the zip is named for its version and processor, and comes with its checksum and size [SA-05]', skipOnWindows, () => {
  const env = mac();
  const { app } = standaloneIn(env, { version: '2.0.0' });
  const out = tmpDir('callmd-dist-');
  const ran = [];
  const run = (cmd, args) => {
    ran.push([cmd, ...args].join(' '));
    const r = spawnSync(cmd, args, { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
  };
  const arm = pack({ app, out, version: '2.0.0', arch: 'arm64', run });
  assert.equal(path.basename(arm.zip), 'Call.md-2.0.0-mac-arm64.zip');
  assert.equal(archiveName('2.0.0', 'x64'), 'Call.md-2.0.0-mac-x64.zip');
  assert.match(ran[0], /^ditto -c -k --sequesterRsrc --keepParent .*Call\.md\.app .*Call\.md-2\.0\.0-mac-arm64\.zip$/);
  assert.deepEqual(arm.entry, { file: 'Call.md-2.0.0-mac-arm64.zip', sha256: sha256Of(arm.zip), size: fs.statSync(arm.zip).size });
  assert.match(arm.entry.sha256, /^[0-9a-f]{64}$/);
  // The other processor's build of the same version goes beside it.
  const intel = pack({ app, out, version: '2.0.0', arch: 'x64', run });
  assert.equal(path.basename(intel.zip), 'Call.md-2.0.0-mac-x64.zip');
  assert.deepEqual(fs.readdirSync(out).sort(), ['Call.md-2.0.0-mac-arm64.zip', 'Call.md-2.0.0-mac-x64.zip']);
});

// ------------------------------------------------ the plugin and the app

test('the plugin knows the standalone app by what is written inside it, on a Mac only [SA-06]', () => {
  const env = mac();
  assert.equal(inSim(env, 'return C.standaloneApp();'), null, 'no app');
  // The app a plugin builds for its own data folder is not it.
  const app = appIn(env);
  fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'app'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist/>');
  fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json'), JSON.stringify({ data_dir: '/tmp/data' }));
  assert.equal(inSim(env, 'return C.standaloneApp();'), null, 'an app built by a plugin');
  fs.rmSync(app, { recursive: true });
  standaloneIn(env, { version: '2.0.0' });
  assert.deepEqual(inSim(env, 'return C.standaloneApp();'), { app, version: '2.0.0', dataDir: env.CALL_MD_STANDALONE_DATA });
  assert.equal(inSim({ ...env, CALL_MD_SIM_PLATFORM: 'win32', CALL_MD_SIM_ARCH: 'x64' }, 'return C.standaloneApp();'), null, 'Windows has no standalone app yet');
  // A developer can keep working on the plugin's own recorder beside an installed app; a project's settings cannot.
  assert.equal(inSim({ ...env, CALL_MD_DEV: '1', CALL_MD_PLUGIN_RECORDER: '1' }, 'return C.standaloneApp();'), null);
  assert.notEqual(inSim({ ...env, CALL_MD_PLUGIN_RECORDER: '1' }, 'return C.standaloneApp();'), null);
});

test('while the app is installed, every command uses its data folder, whatever folder it was given [SA-07]', () => {
  const env = mac();
  const pluginData = tmpDir('callmd-plugin-data-');
  const before = inSim(env, `return [C.resolveDataDir(${JSON.stringify(pluginData)}), C.resolveDataDir(undefined, { ...process.env, CLAUDE_PLUGIN_DATA: ${JSON.stringify(pluginData)} })];`);
  assert.deepEqual(before, [pluginData, pluginData], 'without the app, the plugin data folder as before');
  standaloneIn(env);
  const after = inSim(env, `return [C.resolveDataDir(${JSON.stringify(pluginData)}), C.resolveDataDir(undefined, { ...process.env, CLAUDE_PLUGIN_DATA: ${JSON.stringify(pluginData)} }), C.resolveDataDir(undefined)];`);
  assert.deepEqual(after, [env.CALL_MD_STANDALONE_DATA, env.CALL_MD_STANDALONE_DATA, env.CALL_MD_STANDALONE_DATA]);
  // The CLI says so, and so does the hook's note to the model.
  assert.match(cli(['path'], env, { data: pluginData }).out, new RegExp(`^${env.CALL_MD_STANDALONE_DATA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('with the app installed, the plugin opens it and installs nothing: no npm, no build, no signing [SA-08]', skipOnWindows, async () => {
  const env = mac();
  const { app, appDir } = standaloneIn(env);
  const data = env.CALL_MD_STANDALONE_DATA;
  const pluginData = tmpDir('callmd-plugin-data-');
  const sealed = fs.readFileSync(path.join(appDir, 'callmd.json'), 'utf8');
  try {
    const r = cli(['ensure', '--wait'], env, { data: pluginData });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /The recorder is running\./);
    // Opened by its full path, with no arguments: the app starts its own recorder.
    const tools = toolLog(env);
    assert.deepEqual(tools.filter((l) => l.startsWith('open ')), [`open -g -a ${app}`]);
    assert.deepEqual(tools.filter((l) => /^(codesign|ditto|plutil|xattr) /.test(l)), [], 'nothing is built or signed');
    const [started] = starts(data);
    assert.equal(started.starter, 'started');
    assert.equal(started.main, path.join(appDir, 'plugin', 'recorder', 'main.js'), 'the recorder inside the app');
    assert.equal(started.runtime, path.join(appDir, 'runtime'));
    // Nothing of the plugin's own install: no runtime, no install status, no app state for a build.
    for (const dir of [data, pluginData]) {
      for (const name of ['runtimes', 'runtime', 'install.json', 'install.lock']) assert.ok(!fs.existsSync(path.join(dir, name)), `${name} in ${dir}`);
    }
    assert.deepEqual(fs.readdirSync(pluginData), [], 'the plugin data folder is not used at all');
    assert.equal(fs.readFileSync(path.join(appDir, 'callmd.json'), 'utf8'), sealed, 'the app is not touched');
    // The status and the doctor describe the app, not an install.
    const status = cli(['status'], env, { data: pluginData });
    assert.match(status.out, new RegExp(`^Recorder: running \\(version ${PLUGIN_VERSION.replace(/\./g, '\\.')}\\)\\.`));
    const doctor = cli(['doctor'], env, { data: pluginData });
    assert.match(doctor.out, new RegExp(`ok {3}Call\\.md app: ${app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, version ${PLUGIN_VERSION.replace(/\./g, '\\.')}, installed by the Call\\.md installer\\. It carries its own recorder, so this plugin installs nothing\\.`));
    assert.match(doctor.out, /ok {3}App identity: fixed, so updates keep its permissions/);
    assert.match(doctor.out, /ok {3}Recorder process: running, pid \d+/);
    assert.doesNotMatch(doctor.out, /Node\.js|Recorder install|Update:/);
    assert.match(doctor.out, new RegExp(`Data folder: ${data.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    // A second ask opens nothing again.
    assert.equal(cli(['ensure'], env, { data: pluginData }).code, 0);
    assert.equal(toolLog(env).filter((l) => l.startsWith('open ')).length, 1);
  } finally {
    await stopRecorder(data);
  }
});

test('the session hook starts the app in the background, and the Node.js rule of the plugin\'s own install does not apply [SA-09]', skipOnWindows, async () => {
  // Node.js 18 would stop the plugin's own install (INST-31); the app brings everything it needs.
  const env = mac({ CALL_MD_SIM_NODE: '18.19.0' });
  standaloneIn(env);
  const data = env.CALL_MD_STANDALONE_DATA;
  const pluginData = tmpDir('callmd-plugin-data-');
  try {
    const first = runHook(pluginData, env);
    assert.equal(first.notice, null, 'nothing to tell the user: nothing is downloaded');
    assert.match(first.context, /Recorder: starting \(the Call\.md app\)\. Account: not signed in yet/);
    assert.ok(first.context.includes(`--data "${data}"`), 'the hook hands the model the app\'s data folder');
    assert.ok(await waitFor(() => readJson(path.join(data, 'recorder.json')), 20_000), 'the background worker opened the app');
    const second = runHook(pluginData, env);
    assert.match(second.context, /Recorder: running \(the Call\.md app\)\./);
    assert.ok(!fs.existsSync(path.join(data, 'runtimes')) && !fs.existsSync(path.join(pluginData, 'runtimes')), 'no install was started');
    // The worker's log says why it installed nothing.
    const logFile = path.join(data, 'logs', 'install.log');
    assert.ok(await waitFor(() => fs.existsSync(logFile) && /the Call\.md app is installed: running/.test(fs.readFileSync(logFile, 'utf8')), 10_000), 'the worker logged it');
  } finally {
    await stopRecorder(data);
  }
});

test('an app older than the plugin keeps running: no restart, and the user hears once how to update it [SA-10]', skipOnWindows, async () => {
  const env = mac();
  standaloneIn(env, { version: '0.0.9' });
  const data = env.CALL_MD_STANDALONE_DATA;
  const pluginData = tmpDir('callmd-plugin-data-');
  try {
    assert.equal(cli(['ensure', '--wait'], env, { data: pluginData }).code, 0);
    const pid = readJson(path.join(data, 'recorder.json')).pid;
    const first = runHook(pluginData, env);
    assert.match(first.context, /Recorder: running \(the Call\.md app\)\. The Call\.md app \(version 0\.0\.9\) is older than this plugin/);
    assert.ok(first.context.includes(UPDATE_HOW));
    assert.equal(first.notice, `Your Call.md app (0.0.9) is older than the Call.md plugin (${PLUGIN_VERSION}). To update it, ${UPDATE_HOW}.`);
    const second = runHook(pluginData, env);
    assert.equal(second.notice, null, 'said once');
    assert.match(second.context, /is older than this plugin/, 'the model still knows');
    // Commands that would restart the plugin's own recorder after an update leave this one alone.
    assert.equal(cli(['ensure'], env, { data: pluginData }).code, 0);
    spawnSync(process.execPath, [INSTALLER, '--data', pluginData], { env, timeout: 30_000 });
    await wait(300);
    assert.equal(readJson(path.join(data, 'recorder.json')).pid, pid, 'the same recorder still runs');
    assert.equal(starts(data).length, 1);
    const doctor = cli(['doctor'], env, { data: pluginData });
    assert.match(doctor.out, new RegExp(`fix {2}Update: the Call\\.md app \\(0\\.0\\.9\\) is older than this plugin \\(${PLUGIN_VERSION.replace(/\./g, '\\.')}\\)`));
    assert.equal(inSim(env, 'return C.standaloneBehind({ version: "99.0.0" });'), null, 'a newer app is fine');
  } finally {
    await stopRecorder(data);
  }
});

test('an app the user quit stays quit until they ask for something; an app that will not open says how to install it again [SA-11]', skipOnWindows, async () => {
  const env = mac();
  standaloneIn(env);
  const data = env.CALL_MD_STANDALONE_DATA;
  const pluginData = tmpDir('callmd-plugin-data-');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'quit.json'), '{}');
  try {
    const hook = runHook(pluginData, env);
    assert.match(hook.context, /Recorder: quit by the user\./);
    spawnSync(process.execPath, [INSTALLER, '--data', pluginData], { env, timeout: 30_000 });
    assert.deepEqual(starts(data), [], 'the background worker did not open it');
    assert.match(cli(['status'], env, { data: pluginData }).out, /^Recorder: not running, because it was quit from its menu\./);
    // Asking for it opens it again.
    assert.equal(cli(['ensure', '--wait'], env, { data: pluginData }).code, 0);
    assert.equal(starts(data).length, 1);
    await stopRecorder(data);
    fs.rmSync(path.join(data, 'launch-state.json'), { force: true });
    const failed = cli(['ensure'], { ...env, SIM_OPEN: 'fail' }, { data: pluginData });
    assert.equal(failed.code, 1);
    assert.match(failed.out + failed.err, new RegExp(`Could not open Call\\.md: macOS could not open Call\\.md\\.app: .*${REINSTALL_HINT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    await stopRecorder(data);
  }
});

// -------------------------------------------- build, install, open, use

// Simulated builds use a real local release ref without contacting the project's remote.
function releaseFixture() {
  const cwd = tmpDir('callmd-source-');
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  for (const file of files.split('\0').filter(Boolean)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(cwd, file));
  }
  // The builds need the four disk addons and their pins.
  const pins = path.join(cwd, 'recorder', 'lib', 'release.json');
  fs.writeFileSync(pins, JSON.stringify(putAddons(cwd, JSON.parse(fs.readFileSync(pins, 'utf8'))), null, 2));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q', '-b', 'release/' + PLUGIN_VERSION);
  git('remote', 'add', 'origin', cwd);
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
  return cwd;
}

test('assembly excludes ignored files from a clean release checkout', () => {
  const pluginRoot = releaseFixture();
  fs.writeFileSync(path.join(pluginRoot, 'recorder', 'local.log'), 'fixture');
  fs.mkdirSync(path.join(pluginRoot, 'recorder', '.prod-data'));
  fs.writeFileSync(path.join(pluginRoot, 'recorder', '.prod-data', 'local.json'), '{}');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: pluginRoot, encoding: 'utf8' }), '');
  const appDir = tmpDir('callmd-app-');
  assemble({ pluginRoot, appDir, runtime: fakeRuntime() });
  const recorder = path.join(appDir, 'plugin', 'recorder');
  assert.ok(fs.existsSync(path.join(recorder, 'main.js')));
  assert.ok(!fs.existsSync(path.join(recorder, 'local.log')));
  assert.ok(!fs.existsSync(path.join(recorder, '.prod-data')));
});

test('all package and publish commands reject a dirty release before creating output', () => {
  const cwd = releaseFixture();
  fs.appendFileSync(path.join(cwd, 'README.md'), 'local edit');
  for (const script of ['build-standalone', 'build-windows', 'build-linux', 'publish-update']) {
    const result = spawnSync(process.execPath, ['scripts/' + script + '.mjs'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 1, script);
    assert.match(result.stderr, /uncommitted changes:[\s\S]*README.md/, script);
    assert.ok(!fs.existsSync(path.join(cwd, 'dist')));
  }
});

/** The whole build on the simulated Mac: the plugin's installer, then the app, signed and zipped. Returns the release folder. */
function buildRelease(env) {
  const out = tmpDir('callmd-release-');
  const r = spawnSync(process.execPath, [path.join(releaseFixture(), 'scripts', 'build-standalone.mjs'), '--out', out], { encoding: 'utf8', env: { ...env, SIM_PLUTIL: 'json' }, timeout: 180_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return { out, said: r.stdout };
}

/** The release's app in the simulated Mac's Applications folder, as dragging it from the disk image puts it there, then opened. */
function installRelease(out, env) {
  const app = appIn(env);
  fs.rmSync(app, { recursive: true, force: true });
  const unpacked = spawnSync('ditto', ['-x', '-k', path.join(out, archiveName(PLUGIN_VERSION, 'arm64')), path.dirname(app)], { encoding: 'utf8', env });
  assert.equal(unpacked.status, 0, unpacked.stderr);
  const opened = spawnSync('open', ['-g', '-a', app], { encoding: 'utf8', env });
  assert.equal(opened.status, 0, opened.stderr);
  return app;
}

test('build, install, open, use: the app the build makes starts its own recorder from the Applications folder, and the plugin then drives it [SA-12]', skipOnWindows, async () => {
  const env = mac();
  const { out, said } = buildRelease(env);
  assert.match(said, new RegExp(`Building Call\\.md ${PLUGIN_VERSION.replace(/\./g, '\\.')} for mac-arm64`));
  const zip = path.join(out, archiveName(PLUGIN_VERSION, 'arm64'));
  assert.ok(said.includes(`Built ${zip}`) && said.includes(`sha256  ${sha256Of(zip)}`), said);
  // The build signed the app the way the plugin signs its own: the fixed identity, then a check.
  const signing = toolLog(env).filter((l) => l.startsWith('codesign ')).slice(-3);
  assert.match(signing[0], /^codesign --force --deep --sign - /);
  assert.ok(signing[1].includes(`--requirements ${APP_IDENTITY_REQUIREMENT}`));
  assert.match(signing[2], /^codesign --verify /);
  // The build worked in its own folders: nothing is in this Mac's Applications folder yet.
  assert.ok(!fs.existsSync(appIn(env)));

  const data = env.CALL_MD_STANDALONE_DATA;
  const pluginData = tmpDir('callmd-plugin-data-');
  try {
    const app = installRelease(out, env);
    assert.equal(readJson(path.join(app, 'Contents', 'Info.plist')).CFBundleIdentifier, MAC_BUNDLE_ID);
    assert.equal(readJson(path.join(app, 'Contents', 'Info.plist')).CFBundleShortVersionString, PLUGIN_VERSION);
    assert.equal(readJson(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json')).standalone, true);
    // Opened, it runs its own recorder on the app's data folder.
    assert.ok(await waitFor(() => readJson(path.join(data, 'recorder.json')), 20_000), 'the app started');
    assert.equal(starts(data)[0].main, path.join(app, 'Contents', 'Resources', 'app', 'plugin', 'recorder', 'main.js'));
    // The plugin now finds that app and uses it.
    assert.deepEqual(inSim(env, 'return C.standaloneApp();'), { app, version: PLUGIN_VERSION, dataDir: data });
    assert.match(cli(['status'], env, { data: pluginData }).out, /^Recorder: running/);
    assert.match(runHook(pluginData, env).context, /Recorder: running \(the Call\.md app\)\./);
  } finally {
    await stopRecorder(data);
  }
});

test('the standalone app in place of the app a plugin built: the plugin moves to the new one and does not build its own over it [SA-15]', skipOnWindows, async () => {
  const env = mac();
  const { out } = buildRelease(env);
  const data = env.CALL_MD_STANDALONE_DATA;
  // A Mac where the plugin installed its own recorder and built its own app, which is running.
  const pluginData = tmpDir('callmd-plugin-data-');
  const built = spawnSync(process.execPath, [INSTALLER, '--data', pluginData], { encoding: 'utf8', env, timeout: 120_000 });
  assert.equal(built.status, 0, built.stderr);
  const old = await waitFor(() => readJson(path.join(pluginData, 'recorder.json')), 20_000);
  assert.ok(old, 'the plugin\'s recorder runs');
  const app = appIn(env);
  assert.equal(readJson(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json')).data_dir, pluginData);
  assert.equal(inSim(env, 'return C.standaloneApp();'), null);
  try {
    // The person quits that Call.md and puts the standalone app in its place.
    await stopRecorder(pluginData);
    installRelease(out, env);
    assert.equal(readJson(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json')).standalone, true, 'the app is the standalone one now');
    assert.ok(await waitFor(() => readJson(path.join(data, 'recorder.json')), 20_000), 'the new app runs');
    // The same plugin, the same commands and the same folder argument now reach the new app.
    assert.deepEqual(inSim(env, `return C.resolveDataDir(${JSON.stringify(pluginData)});`), data);
    assert.match(cli(['status'], env, { data: pluginData }).out, /^Recorder: running/);
    const hook = runHook(pluginData, env);
    assert.match(hook.context, /Recorder: running \(the Call\.md app\)\./);
    assert.equal(starts(data).length, 1);
    // And the plugin does not build its own app over it again.
    spawnSync(process.execPath, [INSTALLER, '--data', pluginData], { env, timeout: 60_000 });
    assert.equal(readJson(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json')).standalone, true);
  } finally {
    await stopRecorder(data);
    await stopRecorder(pluginData);
  }
});

test('the assembled Windows starter passes only a single supported jump list action to its own recorder', () => {
  const env = mac();
  const { appDir } = standaloneIn(env);
  const boot = require(path.join(appDir, 'boot.js'));
  const program = 'C:\\Program Files\\Call.md\\Call.md.exe';
  const plan = (...args) => boot.planStart([program, ...args], appDir, { env, platform: 'win32' });
  const normal = plan();
  assert.ok(normal.main);
  for (const action of ['start', 'stop', 'settings', 'quit']) {
    const flag = '--taskbar-action=' + action;
    assert.deepEqual(plan(flag).argv, [...normal.argv, flag]);
    assert.equal(plan(flag, flag).refused, true);
    assert.equal(plan(flag, '--unexpected').refused, true);
    assert.equal(boot.planStart([program, flag], appDir, { env, platform: 'darwin' }).refused, true);
  }
  assert.equal(plan('--taskbar-action=other').refused, true);
  assert.equal(plan('--taskbar-action=settings', '--taskbar-action=quit').refused, true);
});
