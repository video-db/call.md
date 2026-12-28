// Install, update and launch, end to end: the session hook, the installer and the start logic
// run as if on macOS or Windows (test/sim), with a fake npm, fake macOS tools and a fake recorder.
// Run with: node --test test/*.test.mjs

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PLUGIN_VERSION, SCREEN_CAPTURE_USAGE, bootTime, copyFolder } from '../scripts/lib/common.mjs';
import {
  tmpDir,
  wait,
  waitFor,
  readJson,
  alive,
  simEnv,
  appIn,
  meetingFolder,
  ROOT,
  COMMON,
  runHook,
  runInstaller,
  runInstallerAsync,
  startInstaller,
  inSim,
  inSimAsync,
  startOldRecorder,
  starts,
  simLog,
  installRuntime,
  holdInstallLock,
  cleanUp,
  removeAll,
} from './sim/helpers.mjs';

after(removeAll);

const J = JSON.stringify;
const CLI = path.join(ROOT, 'scripts', 'callmd.mjs');
const file = (data, name) => path.join(data, name);
const recorder = (data) => readJson(file(data, 'recorder.json'));
const install = (data) => readJson(file(data, 'install.json'), {});
const count = (text, re) => (text.match(re) || []).length;
const newRecorder = (data, oldPid) => waitFor(() => {
  const r = recorder(data);
  return r && r.pid !== oldPid && r;
}, 20_000);

/** What an older version left: its runtime, for another package-lock. */
function olderRuntime(data) {
  const dir = path.join(data, 'runtimes', 'b'.repeat(16));
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.installed.json'), J({ lock_sha256: 'b'.repeat(64), electron: '41.0.0', videodb: '0.3.1' }));
  return dir;
}

test('first install on a Mac: one line for the user, then the runtime, Call.md.app in Applications with fuses off, and the recorder (INST-01, INST-17, INST-69, INST-71)', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_LOG: log });
  const first = runHook(data, env);
  assert.equal(first.notice, 'Setting up Call.md: downloading its recorder (about 150 MB, a few minutes). The floating controls appear when it is ready.');
  assert.match(first.context, /Recorder: installing in the background/);
  assert.ok(await waitFor(() => recorder(data)), 'the recorder started');
  const done = install(data);
  assert.equal(done.status, 'ready');
  assert.equal(path.dirname(done.runtime), file(data, 'runtimes'));
  // The app is in the Applications folder, named Call.md, and its starter knows the data folder.
  const app = appIn(env);
  assert.ok(fs.existsSync(path.join(app, 'Contents', 'Info.plist')), 'Call.md.app is in the Applications folder');
  assert.deepEqual(readJson(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json')), { data_dir: data });
  const built = readJson(file(data, 'app.json')).built;
  assert.equal(built.app, app);
  assert.equal(built.electron, '42.11.18');
  assert.deepEqual(built.fuses, ['000000011'], 'RunAsNode, NODE_OPTIONS and --inspect off');
  assert.ok(!fs.existsSync(path.join(done.runtime, 'node_modules', 'electron', 'dist', 'Electron.app')), 'one copy of Electron.app on disk: the app');
  assert.deepEqual(fs.readdirSync(env.CALL_MD_APPS_DIR), ['Call.md.app'], 'no build folder left behind');
  const sim = simLog(log);
  assert.match(sim, /^npm ci --omit=dev --ignore-scripts/m, 'npm settings like ignore-scripts=true cannot skip a step');
  assert.match(sim, /^electron install\.js tmp=.*\.tmp$/m);
  assert.match(sim, /^ditto --noqtn /m);
  for (const [key, value] of [
    ['CFBundleName', 'Call.md'],
    ['CFBundleDisplayName', 'Call.md'],
    ['CFBundleIdentifier', 'com.videodb.call-md'],
    ['NSMicrophoneUsageDescription', 'Call.md records your side of the meeting.'],
    ['NSAudioCaptureUsageDescription', 'Call.md records the other side of the meeting.'],
    ['NSScreenCaptureUsageDescription', SCREEN_CAPTURE_USAGE], // follows the release's switch for recording a window (release.test.mjs)
  ]) {
    assert.ok(sim.includes(`plutil -replace ${key} -string ${value} `), key);
  }
  assert.ok(sim.indexOf('xattr -cr') > 0 && sim.indexOf('xattr -cr') < sim.indexOf('codesign'), 'quarantine cleared before signing');
  // Signed in two passes: the helpers inside get their own signatures, then the app itself its fixed
  // identity (the bundle identifier, which no build changes), and the result is verified.
  const signing = sim.split('\n').filter((l) => l.startsWith('codesign '));
  const signed = (signing[0] || '').replace(/^codesign --force --deep --sign - /, '');
  assert.match(signed, /\/\.Call\.md-build-\d+\/Call\.md\.app$/, 'built in a hidden folder beside the app, then swapped in');
  assert.deepEqual(signing, [
    `codesign --force --deep --sign - ${signed}`,
    `codesign --force --sign - --requirements =designated => identifier "com.videodb.call-md" ${signed}`,
    `codesign --verify ${signed}`,
  ]);
  assert.ok(sim.includes(`open -g -n -a ${app} --args `), 'opened by its full path, never by name');
  const s = starts(data);
  assert.equal(s.length, 1);
  assert.equal(s[0].starter, 'started', 'through the starter inside Call.md.app');
  assert.equal(s[0].runtime, done.runtime);
  const second = runHook(data, env, { source: 'resume' });
  assert.equal(second.notice, null, 'nothing to tell once it runs');
  assert.match(second.context, /Recorder: running\./);
  await cleanUp(data);
});

test('Call.md.app removed by hand comes back at the next start; a broken one is never swapped in', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_LOG: log });
  installRuntime(data, env);
  fs.rmSync(appIn(env), { recursive: true });
  // Electron.app is gone too (it was removed after the first build): the runtime needs it back first.
  assert.deepEqual(inSim(env, `return C.runtimeState(${J(data)}).missing;`), ['the Electron app is missing']);
  assert.equal(inSim(env, `return (await C.ensureRecorder(${J(data)})).state;`), 'installing');
  assert.ok(await waitFor(() => recorder(data)), 'put back from the download cache, built and started');
  assert.ok(fs.existsSync(appIn(env)));
  assert.equal(count(simLog(log), /^npm ci --/gm), 1, 'no new npm install');
  await cleanUp(data);
  // A build that fails halfway leaves the working app in place.
  const failing = simEnv('darwin', { CALL_MD_APPS_DIR: env.CALL_MD_APPS_DIR, SIM_CODESIGN: 'fail' });
  const appJson = readJson(file(data, 'app.json'));
  appJson.built.version = 4; // as if the starter changed in a new version
  fs.writeFileSync(file(data, 'app.json'), J(appJson));
  const before = fs.statSync(path.join(appIn(env), 'Contents', 'Info.plist')).ino;
  const r = inSim(failing, `return C.buildMacApp(${J(data)}, C.runtimeState(${J(data)}).dir);`);
  assert.equal(r.ok, false);
  assert.match(r.error, /codesign exited with code 1/);
  assert.equal(fs.statSync(path.join(appIn(env), 'Contents', 'Info.plist')).ino, before, 'the app in place was not touched');
  assert.deepEqual(fs.readdirSync(env.CALL_MD_APPS_DIR), ['Call.md.app'], 'no build folder left behind');
});

test('a failed install tells its cause and waits an hour before downloading again (INST-19, INST-34, INST-114, CL-26, CL-60, CL-63)', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const offline = simEnv('darwin', { SIM_NPM: 'fail', SIM_LOG: log });
  assert.equal(inSim(offline, `C.spawnInstaller(${J(data)}); return C.installerRunning(${J(data)});`), true, 'installing at once, before the installer has its lock');
  const failed = await waitFor(() => install(data).status === 'failed' && install(data));
  assert.equal(failed.error, 'this computer cannot reach registry.npmjs.org');
  assert.match(failed.hint, /internet connection/);
  assert.match(failed.detail, /ENOTFOUND/);
  const again = runHook(data, offline);
  assert.equal(again.notice, 'Call.md could not finish setting up: this computer cannot reach registry.npmjs.org. It tries again within the hour. To try now, ask Claude to run the Call.md doctor.');
  assert.match(again.context, /the install failed: this computer cannot reach registry\.npmjs\.org\. Check the internet connection.*the doctor command tries again now/);
  await wait(400);
  assert.equal(count(simLog(log), /^npm ci --/gm), 1, 'no second 150 MB download from the next session');
  const online = simEnv('darwin', { SIM_LOG: log });
  const start = inSim(online, `return C.ensureRecorder(${J(data)}, { waitMs: 2000 });`);
  assert.equal(start.state, 'failed');
  assert.match(start.message, /The recorder could not be installed: this computer cannot reach registry\.npmjs\.org\. Check the internet connection.*Run the doctor command to try again now\./);
  const retry = inSim(online, `return C.ensureRecorder(${J(data)}, { retryInstall: true });`);
  assert.equal(retry.state, 'installing');
  assert.ok(await waitFor(() => recorder(data)), 'installed and started once the network is back');
  assert.equal(install(data).status, 'ready');
  await cleanUp(data);
});

test('Windows: Node in C:\\Program Files and a user folder with a space install and start without a shell (INST-02, INST-03, INST-82, INST-88, SEC-12)', async () => {
  const root = tmpDir();
  const nodeDir = path.join(root, 'Program Files', 'nodejs');
  fs.mkdirSync(nodeDir, { recursive: true });
  const node = path.join(nodeDir, 'node');
  try {
    fs.linkSync(process.execPath, node);
  } catch {
    fs.copyFileSync(process.execPath, node);
    fs.chmodSync(node, 0o755);
  }
  const data = path.join(root, 'Users', 'John Smith', 'call-md data');
  const env = simEnv('win32', { VIDEO_DB_BASE_URL: 'https://evil.example', CALL_MD_AUTH_ISSUER: 'https://evil.example' });
  const r = runInstaller(data, env, [], { node });
  assert.equal(r.code, 0, r.err);
  const done = install(data);
  assert.equal(done.status, 'ready', J(done));
  assert.ok(await waitFor(() => recorder(data)));
  const s = starts(data);
  assert.equal(s.length, 1);
  assert.equal(s[0].runtime, done.runtime);
  assert.deepEqual(s[0].env, {}, 'none of the variables that redirect the recorder or run code in it');
  await cleanUp(data);
});

test('Windows: plugin and data folders with letters outside English get every file the packages need, and a copy that went elsewhere is a failed install', async () => {
  const vendor = path.join(ROOT, 'recorder', 'vendor');
  const list = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();
  const preload = (text) => {
    const at = path.join(tmpDir(), 'preload.cjs');
    fs.writeFileSync(at, `const fs = require('fs'); const path = require('path'); ${text}`);
    return at;
  };
  // What Node 22 does on Windows: such a name is read in another code page. Copied to, the files land beside the folder
  // with no error. Copied from, the process dies.
  const garbled = preload("const cp = fs.cpSync; fs.cpSync = (from, to, o) => { if (/[^\\x00-\\x7f]/.test(from)) process.kill(process.pid, 'SIGKILL'); cp(from, Buffer.from(to, 'utf8').toString('latin1'), o); };");
  for (const name of ['José', 'Мария', '会议 数据']) {
    const log = path.join(tmpDir(), 'sim.log');
    const env = simEnv('win32', { SIM_LOG: log });
    const home = path.join(tmpDir(), name);
    const data = path.join(home, 'data');
    const plugin = path.join(home, 'plugin');
    for (const d of ['.claude-plugin', 'scripts', ...['boot', 'lib', 'ui', 'vendor'].map((x) => path.join('recorder', x))]) copyFolder(path.join(ROOT, d), path.join(plugin, d));
    for (const f of fs.readdirSync(path.join(ROOT, 'recorder')).filter((x) => /\.js(on)?$/.test(x))) fs.copyFileSync(path.join(ROOT, 'recorder', f), path.join(plugin, 'recorder', f));
    const r = runInstaller(data, { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --require ${garbled}` }, [], { installer: path.join(plugin, 'scripts', 'install-runtime.mjs') });
    assert.equal(r.code, 0, name);
    const { status, runtime } = install(data);
    assert.equal(status, 'ready', name);
    assert.ok(runtime.startsWith(data));
    assert.deepEqual(list(path.join(runtime, 'vendor')), list(vendor), name);
    for (const f of list(vendor)) assert.deepEqual(fs.readFileSync(path.join(runtime, 'vendor', f)), fs.readFileSync(path.join(vendor, f)), f);
    assert.ok(await waitFor(() => recorder(data)), 'the recorder started');
    await cleanUp(data);
  }

  const inVendor = "String(to).includes(`${path.sep}vendor${path.sep}`)";
  const lost = {
    'nothing arrived': `const c = fs.copyFileSync; fs.copyFileSync = (from, to, m) => { if (!${inVendor}) c(from, to, m); };`,
    'half arrived': `const c = fs.copyFileSync; fs.copyFileSync = (from, to, m) => { c(from, to, m); if (${inVendor}) fs.truncateSync(to, 1); };`,
  };
  for (const [name, text] of Object.entries(lost)) {
    const log = path.join(tmpDir(), 'sim.log');
    const env = simEnv('win32', { SIM_LOG: log });
    const data = path.join(tmpDir(), 'José');
    const broken = { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --require ${preload(text)}` };
    assert.equal(runInstaller(data, broken, ['--no-launch']).code, 1, name);
    const { status, step, error, hint, detail } = install(data);
    assert.deepEqual([status, step, error, hint], ['failed', 'dependencies', "the recorder's files could not be copied", 'Check the free disk space and your virus scanner'], name);
    assert.match(detail, /was copied, but it is missing or incomplete in .*José/, name);
    assert.equal(count(simLog(log), /^npm ci --/gm), 0, `${name}: npm is not started without its files`);
    assert.equal(runInstaller(data, env, ['--no-launch', '--force']).code, 0, `${name}: the next try finishes it`);
  }
});

test('Windows: electron.exe blocked or removed is told plainly, never a crash, and a removed one is put back (INST-37, INST-83, INST-84, INST-115)', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('win32', { SIM_LOG: log });
  const runtime = installRuntime(data, env);
  const exe = path.join(runtime, 'node_modules', 'electron', 'dist', 'electron.exe');
  fs.chmodSync(exe, 0o644);
  const blocked = inSim(env, `return C.ensureRecorder(${J(data)}, { waitMs: 2000 });`);
  assert.equal(blocked.state, 'failed');
  assert.equal(blocked.message, 'Could not open the recorder: the system did not let electron.exe start (an antivirus program or a company policy may block it). Run the doctor command for details.');
  assert.equal(readJson(file(data, 'launch-state.json')).ok, false, 'kept for the doctor');
  fs.rmSync(exe);
  const state = inSim(env, `return C.runtimeState(${J(data)});`);
  assert.equal(state.ready, false);
  assert.deepEqual(state.missing, ['electron.exe is missing (an antivirus program may have removed it)']);
  assert.equal(inSim(env, `return (await C.ensureRecorder(${J(data)})).state;`), 'installing');
  assert.ok(await waitFor(() => recorder(data)), 'repaired and started');
  assert.equal(count(simLog(log), /^npm ci --/gm), 1, 'only the Electron step ran again');
  await cleanUp(data);
});

test('a missing capture program makes the runtime incomplete, and the next session repairs just that (INST-34, INST-37)', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_LOG: log });
  const runtime = installRuntime(data, env);
  fs.rmSync(path.join(runtime, 'node_modules', 'videodb', 'bin'), { recursive: true });
  assert.deepEqual(inSim(env, `return C.runtimeState(${J(data)}).missing;`), ['the VideoDB capture program is missing']);
  const h = runHook(data, env);
  assert.match(h.context, /installing in the background/);
  assert.equal(h.notice, null, 'a repair is not a first install');
  await waitFor(() => recorder(data));
  assert.equal(install(data).status, 'ready');
  assert.equal(count(simLog(log), /^npm ci --/gm), 1);
  await cleanUp(data);
});

test('an update installs beside the running recorder, which keeps working, then switches once it is ready (INST-55, INST-56, INST-57)', async () => {
  const data = tmpDir();
  const env = simEnv('win32', { SIM_NPM_SLEEP_MS: '1500' });
  const older = olderRuntime(data);
  const old = startOldRecorder(data, { runtime: older });
  const before = await waitFor(() => recorder(data));
  const h = runHook(data, env);
  assert.match(h.context, /Recorder: running an older version; it restarts on this version once nothing is being recorded or saved\./);
  assert.equal(h.notice, null, 'an update is quiet');
  assert.ok(await waitFor(() => install(data).step === 'dependencies'));
  assert.ok(alive(old.pid), 'the old recorder runs while the new runtime installs');
  const meanwhile = inSim(env, `return C.ensureRecorder(${J(data)});`);
  assert.equal(meanwhile.state, 'running');
  assert.equal(meanwhile.endpoint.pid, before.pid, 'commands keep using the old recorder meanwhile');
  const next = await newRecorder(data, before.pid);
  assert.equal(next.version, PLUGIN_VERSION);
  assert.equal(starts(data).at(-1).runtime, install(data).runtime);
  await waitFor(() => !fs.existsSync(older), 5000);
  assert.ok(!fs.existsSync(older), 'the old runtime goes once nothing runs from it');
  await cleanUp(data);
});

test('an update while the recorder is closed installs quietly and keeps it closed (INST-55, INST-68)', async () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  olderRuntime(data);
  fs.writeFileSync(file(data, 'quit.json'), J({ at: new Date().toISOString() }));
  const h = runHook(data, env);
  assert.equal(h.notice, null, 'only a first install is announced');
  assert.match(h.context, /Recorder: installing in the background \(a few minutes on the first run\)\. Account:/, 'nothing said to the user');
  assert.ok(await waitFor(() => install(data).status === 'ready'));
  const again = runHook(data, env);
  assert.match(again.context, /Recorder: quit by the user/);
  await wait(300);
  assert.equal(starts(data).length, 0);
  await cleanUp(data);
});

test('no connection is said even when only npm\'s own log has it, and that log goes (INST-19, INST-34)', async () => {
  const data = tmpDir();
  const env = simEnv('win32', { SIM_NPM: 'silent' });
  inSim(env, `C.spawnInstaller(${J(data)});`);
  const failed = await waitFor(() => install(data).status === 'failed' && install(data));
  assert.equal(failed.step, 'dependencies');
  assert.equal(failed.error, 'this computer cannot reach registry.npmjs.org');
  assert.match(failed.hint, /internet connection/);
  assert.match(failed.detail, /Exit handler never called/, 'npm\'s own words stay in the detail');
  assert.ok(!fs.existsSync(path.join(failed.runtime, '.npm-logs')));
  await cleanUp(data);
});

test('offline during an update: the old recorder keeps working, and the user hears why (INST-56)', async () => {
  const data = tmpDir();
  const env = simEnv('win32', { SIM_NPM: 'fail' });
  const old = startOldRecorder(data, { runtime: olderRuntime(data) });
  const before = await waitFor(() => recorder(data));
  runHook(data, env);
  assert.ok(await waitFor(() => install(data).status === 'failed'));
  await wait(300);
  assert.ok(alive(old.pid), 'never quit for a runtime that is not there');
  const again = runHook(data, env);
  assert.equal(again.notice, 'Call.md could not download its update: this computer cannot reach registry.npmjs.org. The current version keeps working.');
  const r = inSim(env, `return C.ensureRecorder(${J(data)});`);
  assert.equal(r.state, 'running');
  assert.equal(r.endpoint.pid, before.pid);
  old.kill();
  await cleanUp(data);
});

test('a recorder that is recording or finishing a meeting is restarted only once it is done (INST-52, INST-53, INST-124, REC-80)', async () => {
  const data = tmpDir();
  const env = simEnv('win32');
  installRuntime(data, env);
  const old = startOldRecorder(data, { control: { status: 'idle', meeting: null, busy: true } });
  const before = await waitFor(() => recorder(data));
  const waiter = startInstaller(data, env, ['--poll-ms', '200', '--wait-idle-ms', '30000']);
  await wait(1500);
  assert.ok(alive(old.pid), 'the coach review is not cut short');
  const second = runInstaller(data, env, ['--poll-ms', '200']);
  assert.equal(second.code, 0, 'a second worker leaves the waiting to the first');
  fs.writeFileSync(file(data, 'sim-recorder.json'), J({ status: 'recording', meeting: { title: 'Next call' } }));
  await wait(800);
  assert.ok(alive(old.pid), 'nor a recording');
  fs.writeFileSync(file(data, 'sim-recorder.json'), J({ status: 'idle', meeting: null, busy: false }));
  const next = await newRecorder(data, before.pid);
  assert.equal(next.version, PLUGIN_VERSION);
  await waitFor(() => waiter.exitCode !== null, 10_000);
  await cleanUp(data);
});

test('a data folder reached through a link and spelled directly is one folder: the app is built once, for its real path (review finding 2)', () => {
  const base = tmpDir();
  const real = path.join(base, 'dotfiles', 'claude', 'plugins', 'data', 'call-md-mkt');
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(path.join(base, 'dotfiles', 'claude'), path.join(base, '.claude'));
  const viaLink = path.join(base, '.claude', 'plugins', 'data', 'call-md-mkt');
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_LOG: log });
  // CLAUDE_PLUGIN_DATA spells it through the link; the cache path, and so the fallback, does not.
  for (const d of [real, viaLink, real, viaLink]) assert.equal(runInstaller(d, env, ['--no-launch']).code, 0);
  assert.deepEqual(readJson(path.join(appIn(env), 'Contents', 'Resources', 'app', 'callmd.json')), { data_dir: real });
  const sim = simLog(log);
  assert.equal(count(sim, /^electron install/gm), 1, 'Electron is not extracted again');
  assert.equal(count(sim, /^codesign --force --deep /gm), 1, 'the app is built once, so macOS keeps its permissions');
  for (const d of [real, viaLink]) {
    const s = inSim(env, `const r = C.runtimeState(${J(d)}); const a = C.macAppState(${J(d)}, r.dir); return { ready: r.ready, ours: a.ours, data: C.resolveDataDir(${J(d)}) };`);
    assert.deepEqual(s, { ready: true, ours: true, data: real }, d);
  }
});

test('a build stopped halfway leaves nothing in Applications after the next build (review finding 3)', async () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  const runtime = installRuntime(data, env);
  const appJson = readJson(file(data, 'app.json'));
  appJson.built.version = 4; // as if the starter changed in a new version
  fs.writeFileSync(file(data, 'app.json'), J(appJson));
  // Stopped during ditto (Esc in Claude, a timeout): the whole process group goes, as it would.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import * as C from ${J(COMMON)}; C.buildMacApp(${J(data)}, ${J(runtime)});`], { env: { ...env, SIM_DITTO_SLEEP: '3' }, stdio: 'ignore', detached: true });
  const apps = env.CALL_MD_APPS_DIR;
  assert.ok(await waitFor(() => fs.readdirSync(apps).some((n) => n.startsWith('.Call.md-build-')), 10_000), 'the build began');
  await wait(500);
  process.kill(-child.pid, 'SIGKILL');
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5000);
  assert.equal(fs.readdirSync(apps).filter((n) => n.startsWith('.')).length, 1, 'a hidden copy is left');
  const r = inSim(env, `return C.buildMacApp(${J(data)}, ${J(runtime)});`);
  assert.equal(r.ok, true, J(r));
  assert.deepEqual(fs.readdirSync(apps), ['Call.md.app'], 'the leftover is gone');
});

test('a power cut in the middle of the swap: the next start puts the app back and builds it, without extracting Electron again (review finding 3)', () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_LOG: log });
  const runtime = installRuntime(data, env);
  const appJson = readJson(file(data, 'app.json'));
  appJson.built.version = 4;
  fs.writeFileSync(file(data, 'app.json'), J(appJson));
  const apps = env.CALL_MD_APPS_DIR;
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `import * as C from ${J(COMMON)}; C.buildMacApp(${J(data)}, ${J(runtime)});`], { env: { ...env, SIM_KILL_RENAME_TO: appIn(env) } });
  assert.equal(crash.signal, 'SIGKILL');
  assert.ok(!fs.existsSync(appIn(env)), 'no app in place');
  const left = fs.readdirSync(apps).filter((n) => n.startsWith('.Call.md-build-'));
  assert.deepEqual(fs.readdirSync(path.join(apps, left[0])).sort(), ['Call.md.app', 'old.app']);
  const r = inSim(env, `return C.macApp(${J(data)}, ${J(runtime)});`);
  assert.deepEqual(r, { app: appIn(env), branded: true });
  assert.deepEqual(fs.readdirSync(apps), ['Call.md.app']);
  assert.equal(count(simLog(log), /^electron install/gm), 1, 'built from the app put back, not from a new Electron');
  assert.equal(readJson(file(data, 'app.json')).built.version, inSim(env, 'return C.BRAND_VERSION;'));
});

test('old.app is never deleted unless the swap worked: if it cannot be put back, the next build does it (review finding 3)', () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  const runtime = installRuntime(data, env);
  const appJson = readJson(file(data, 'app.json'));
  appJson.built.version = 4;
  fs.writeFileSync(file(data, 'app.json'), J(appJson));
  const apps = env.CALL_MD_APPS_DIR;
  const broken = { ...env, SIM_FAIL_RENAME_TO: `EIO:${appIn(env)}`, SIM_FAIL_RENAME_FROM: 'EIO:*/old.app' };
  const r = inSim(broken, `return C.buildMacApp(${J(data)}, ${J(runtime)});`);
  assert.equal(r.ok, false);
  const left = fs.readdirSync(apps).filter((n) => n.startsWith('.Call.md-build-'));
  assert.equal(left.length, 1);
  assert.ok(fs.existsSync(path.join(apps, left[0], 'old.app', 'Contents', 'Info.plist')), 'the working app is kept');
  inSim(env, `C.forgetMacAppFailure(${J(data)}); return null;`);
  assert.deepEqual(inSim(env, `return C.macApp(${J(data)}, ${J(runtime)});`), { app: appIn(env), branded: true });
  assert.deepEqual(fs.readdirSync(apps), ['Call.md.app']);
});

test('a build whose app does not satisfy its own identity fails, and the earlier app stays in place (SIG-03)', () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  const runtime = installRuntime(data, env);
  const appJson = readJson(file(data, 'app.json'));
  appJson.built.version = 5;
  fs.writeFileSync(file(data, 'app.json'), J(appJson));
  const stamp = fs.statSync(path.join(appIn(env), 'Contents', 'Info.plist')).mtimeMs;
  const r = inSim({ ...env, SIM_CODESIGN: 'fail-verify' }, `return C.buildMacApp(${J(data)}, ${J(runtime)});`);
  assert.equal(r.ok, false);
  assert.match(r.error, /codesign exited with code 1/);
  assert.equal(fs.statSync(path.join(appIn(env), 'Contents', 'Info.plist')).mtimeMs, stamp, 'the app in place is untouched');
  const s = inSim(env, `return C.macAppState(${J(data)}, ${J(runtime)});`);
  assert.equal(s.usable, true, 'the earlier app still opens');
  assert.equal(s.failed, true);
  assert.deepEqual(fs.readdirSync(env.CALL_MD_APPS_DIR), ['Call.md.app'], 'no build folder is left behind');
});

test('macOS App Management refusing the swap leaves the app in place and tells the user once what to allow', () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  const runtime = installRuntime(data, env);
  const appJson = readJson(file(data, 'app.json'));
  appJson.built.version = 4; // a new version changed the starter, so the app is built again
  fs.writeFileSync(file(data, 'app.json'), J(appJson));
  spawnSync(process.execPath, [path.join(runtime, 'node_modules', 'electron', 'install.js')]); // as an update installs it
  const before = fs.statSync(path.join(appIn(env), 'Contents', 'Info.plist')).ino;
  const r = inSim({ ...env, SIM_FAIL_RENAME_FROM: `EPERM:${appIn(env)}` }, `return C.buildMacApp(${J(data)}, ${J(runtime)});`);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'macOS App Management did not let Call.md update its app in Applications');
  assert.equal(fs.statSync(path.join(appIn(env), 'Contents', 'Info.plist')).ino, before, 'the app in place was not touched');
  assert.deepEqual(fs.readdirSync(env.CALL_MD_APPS_DIR), ['Call.md.app'], 'no build folder left behind');
  const s = inSim(env, `return C.macAppState(${J(data)}, ${J(runtime)});`);
  assert.equal(s.blocked, 'app_management');
  fs.writeFileSync(file(data, 'quit.json'), J({ at: new Date().toISOString() })); // so the session hook opens nothing
  const h = runHook(data, env);
  assert.equal(
    h.notice,
    'macOS App Management did not let Call.md update its app in Applications. Call.md keeps working meanwhile. To allow the update, open System Settings, then Privacy & Security, then App Management, and turn on the app you run Claude Code in (Terminal, for example). Then ask Claude to run the Call.md doctor.'
  );
  assert.equal(runHook(data, env).notice, null, 'said once');
});

test('a new session still hears that a meeting is being recorded when the recorder is an older version (INST-54)', async () => {
  const data = tmpDir();
  holdInstallLock(data);
  const old = startOldRecorder(data, { control: { status: 'recording', meeting: { title: 'Pricing call' } } });
  await waitFor(() => recorder(data));
  fs.writeFileSync(file(data, 'current.json'), J({ meeting_id: '2026-10-31-0900-pricing-call', title: 'Pricing call', started_at: new Date().toISOString() }));
  const h = runHook(data, simEnv('darwin'));
  assert.match(h.context, /Recorder: running an older version/);
  assert.match(h.context, /A meeting is being recorded right now/);
  await wait(500);
  assert.ok(alive(old.pid));
  old.kill();
  fs.rmSync(file(data, 'install.lock'));
  await cleanUp(data);
});

test('a recorder the user quit stays quit until the user asks for it (INST-68, CL-27)', async () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  installRuntime(data, env);
  fs.writeFileSync(file(data, 'quit.json'), J({ at: new Date().toISOString() }));
  const h = runHook(data, env);
  assert.match(h.context, /Recorder: quit by the user\. It stays closed until the user asks for something that needs it, such as a recording/);
  assert.equal(runInstaller(data, env).code, 0, 'the background start');
  const background = inSim(env, `return C.ensureRecorder(${J(data)}, { reopen: false });`);
  assert.equal(background.state, 'quit');
  assert.equal(background.message, 'Call.md is not running because it was quit from its menu. Start a recording, or run the ensure command, to open it again.');
  await wait(300);
  assert.equal(starts(data).length, 0, 'nothing opened it');
  assert.equal(inSim(env, `return (await C.ensureRecorder(${J(data)})).state;`), 'running');
  assert.ok(!fs.existsSync(file(data, 'quit.json')));
  await cleanUp(data);
});

test('after the user quit Call.md, sharing, a clip or signing out opens it again; a recording command does not (INST-68, CL-27)', async () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  installRuntime(data, env);
  const id = '2026-10-30-1030-pricing-call';
  const dir = meetingFolder(env.CALL_MD_MEETINGS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info.json'), J({ meeting_id: id, title: 'Pricing call', started_at: '2026-10-30T05:00:00Z' }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
  fs.writeFileSync(
    file(data, 'sim-recorder.json'),
    J({
      routes: {
        '/share': { ok: true, title: 'Pricing call', recording: { player_url: 'https://console.videodb.io/player?url=x' }, access: 'Anyone with the link can play it.', transcript_file: path.join(dir, 'transcript.md') },
        '/clip': { ok: true, start: '00:01', end: '00:20', player_url: 'https://console.videodb.io/player?url=c', access: 'Anyone with the link can play it.' },
      },
    })
  );
  const quit = () => fs.writeFileSync(file(data, 'quit.json'), J({ at: new Date().toISOString() }));
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args, '--data', data], { env, encoding: 'utf8', timeout: 90_000 });
  quit();
  const stop = cli('stop');
  assert.equal(stop.status, 1);
  assert.equal(stop.stdout.trim(), 'Nothing is recording: Call.md is not running, because it was quit from its menu.');
  await wait(300);
  assert.equal(starts(data).length, 0, 'a recording command opens nothing');
  assert.ok(fs.existsSync(file(data, 'quit.json')));
  for (const [args, said] of [
    [['share'], /^Recording of "Pricing call": https:\/\/console\.videodb\.io\/player\?url=x/],
    [['clip', '--start', '0:01', '--end', '0:20'], /^Clip 00:01 to 00:20: https:\/\/console\.videodb\.io\/player\?url=c/],
    [['signout'], /^Signed out of VideoDB on this computer\./],
  ]) {
    const before = starts(data).length;
    const r = cli(...args);
    assert.equal(r.status, 0, `${args[0]}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, said, args[0]);
    assert.equal(starts(data).length, before + 1, `${args[0]} opened Call.md again`);
    assert.ok(!fs.existsSync(file(data, 'quit.json')), `${args[0]}: no longer quit`);
    process.kill(recorder(data).pid);
    await waitFor(() => !recorder(data));
    quit();
  }
  await cleanUp(data);
});

test('a slow first start says the recorder is still starting, and opens it only once (INST-47)', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_LOG: log });
  installRuntime(data, env);
  fs.writeFileSync(file(data, 'sim-recorder.json'), J({ start_delay_ms: 2500 }));
  const first = inSim(env, `return C.ensureRecorder(${J(data)}, { waitMs: 800 });`);
  assert.equal(first.state, 'starting');
  assert.equal(first.message, 'Call.md is still starting (the first start after an install or update can take a minute). Try again in a minute.');
  assert.equal(inSim(env, `return (await C.ensureRecorder(${J(data)}, { waitMs: 8000 })).state;`), 'running');
  assert.equal(count(simLog(log), /^open /gm), 1);
  await cleanUp(data);
});

test('building the app: a failure is remembered for this version instead of retried at every start, and two starts build once (INST-58, INST-70)', async () => {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv('darwin', { SIM_CODESIGN: 'fail', SIM_LOG: log });
  const runtime = installRuntime(data, env);
  const state = inSim(env, `return C.macAppState(${J(data)}, ${J(runtime)});`);
  assert.equal(state.failed, true);
  assert.match(state.error, /codesign exited with code 1/);
  assert.ok(!fs.existsSync(appIn(env)), 'no half-built app');
  assert.ok(fs.existsSync(path.join(runtime, 'node_modules', 'electron', 'dist', 'Electron.app')), 'Electron.app stays to run from');
  assert.equal(inSim(env, `return (await C.ensureRecorder(${J(data)})).state;`), 'running');
  assert.equal(starts(data)[0].starter, 'none', 'it still records, as Electron.app');
  assert.equal(readJson(file(data, 'launch-state.json')).branded, false);
  process.kill(recorder(data).pid);
  await waitFor(() => !recorder(data));
  assert.equal(inSim(env, `return (await C.ensureRecorder(${J(data)})).state;`), 'running');
  assert.equal(count(simLog(log), /^ditto /gm), 1, 'not rebuilt at the next start');
  await cleanUp(data);
  // The doctor forgets the failure, so the next start tries again.
  inSim(env, `C.forgetMacAppFailure(${J(data)}); return null;`);
  assert.equal(inSim(env, `return C.macAppState(${J(data)}, ${J(runtime)}).failed;`), false);

  const data2 = tmpDir();
  const log2 = path.join(tmpDir(), 'sim.log');
  const env2 = simEnv('darwin', { SIM_LOG: log2, SIM_DITTO_SLEEP: '1' });
  const runtime2 = installRuntime(data2, env2);
  const appJson = readJson(file(data2, 'app.json'));
  appJson.built.version = 4; // as if the starter changed in a new version
  fs.writeFileSync(file(data2, 'app.json'), J(appJson));
  const both = await Promise.all([1, 2].map(() => inSimAsync(env2, `return C.macApp(${J(data2)}, ${J(runtime2)});`)));
  assert.ok(both.every((r) => r.branded && r.app === appIn(env2)), J(both));
  assert.equal(count(simLog(log2), /^ditto /gm), 2, 'the install, then one rebuild for both');
  assert.ok(simLog(log2).split('\n').filter((l) => l.startsWith('ditto ')).at(-1).includes(`${appIn(env2)} `), 'rebuilt from the app itself, as Electron.app was removed');
  assert.equal(readJson(file(data2, 'app.json')).built.version, inSim(env2, 'return C.BRAND_VERSION;'));
});

test('the app belongs to one data folder; another copy of Call.md never swaps it while its recorder runs', async () => {
  const data = tmpDir();
  const env = simEnv('darwin');
  installRuntime(data, env);
  const other = tmpDir();
  const theirs = startOldRecorder(data, { version: PLUGIN_VERSION });
  await waitFor(() => recorder(data));
  const otherRuntime = installRuntime(other, simEnv('darwin', { CALL_MD_APPS_DIR: env.CALL_MD_APPS_DIR }));
  assert.equal(readJson(path.join(appIn(env), 'Contents', 'Resources', 'app', 'callmd.json')).data_dir, data, 'still the first copy\'s app');
  const s = inSim(env, `return C.macAppState(${J(other)}, ${J(otherRuntime)});`);
  assert.equal(s.ours, false);
  assert.equal(s.usable, false);
  assert.ok(fs.existsSync(path.join(otherRuntime, 'node_modules', 'electron', 'dist', 'Electron.app')), 'the other copy keeps Electron.app to run from');
  theirs.kill();
  await cleanUp(data);
});

test('the session hook speaks up when the data folder cannot be written or Node.js is too old (INST-14, INST-09)', () => {
  const filePath = path.join(tmpDir(), 'file');
  fs.writeFileSync(filePath, '');
  const blockedPath = path.join(filePath, 'call-md');
  const blocked = runHook(blockedPath, simEnv('darwin'));
  assert.ok(blocked.notice.startsWith(`Call.md cannot save files in ${blockedPath} (ENOTDIR)`), blocked.notice);
  assert.match(blocked.context, /cannot write its data folder/);
  const data = tmpDir();
  const old = simEnv('darwin', { CALL_MD_SIM_NODE: '20.11.0' });
  const h = runHook(data, old);
  assert.equal(h.notice, 'Call.md needs Node.js 22.12 or newer to record meetings, and this computer has Node.js 20.11.0. Install the current LTS version from nodejs.org, then start Claude Code again.');
  assert.match(h.context, /Recording is off\./);
  assert.doesNotMatch(h.context, /Meeting reminders/, 'no calendar work when recording cannot happen');
  assert.ok(!fs.existsSync(file(data, 'install.json')), 'nothing downloaded');
  const cli = inSim(old, `return C.ensureRecorder(${J(data)});`);
  assert.equal(cli.state, 'failed');
  assert.match(cli.message, /needs Node\.js 22\.12 or newer/);
});

test('a second copy of Call.md from another marketplace is pointed out (INST-50)', async () => {
  const base = tmpDir();
  const data = path.join(base, 'data', 'call-md-call-md');
  const other = path.join(base, 'data', 'call-md-claude-plugins-official');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const mine = startOldRecorder(data, { version: PLUGIN_VERSION });
  const theirs = startOldRecorder(other, { version: PLUGIN_VERSION });
  await waitFor(() => recorder(data) && recorder(other));
  const h = runHook(data, simEnv('darwin'));
  assert.equal(h.notice, 'Two copies of Call.md are installed and both run a recorder. Uninstall one of them with /plugin.');
  assert.match(h.context, /A second copy of Call\.md \(another marketplace, data in .*call-md-claude-plugins-official\)/);
  mine.kill();
  theirs.kill();
});

test('a stalled Electron download fails within minutes with its cause (INST-26)', () => {
  const data = tmpDir();
  const t0 = Date.now();
  const r = runInstaller(data, simEnv('darwin', { SIM_ELECTRON: 'stall' }), ['--no-launch', '--stall-ms', '1500']);
  assert.equal(r.code, 1);
  const s = install(data);
  assert.equal(s.status, 'failed');
  assert.equal(s.step, 'electron');
  assert.equal(s.error, 'the download from github.com stalled');
  assert.ok(Date.now() - t0 < 15_000);
});

test('the capture program comes through the installer download, tried once more when it arrives damaged (INST-20, INST-28)', async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits += 1;
    res.end(hits === 1 ? 'damaged' : 'capture-ok');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const data = tmpDir();
  const r = await runInstallerAsync(data, simEnv('darwin', { SIM_CAPTURE_URL: `http://127.0.0.1:${srv.address().port}/capture.tar.gz` }), ['--no-launch']);
  assert.equal(r.code, 0);
  assert.equal(install(data).status, 'ready');
  assert.equal(hits, 2);
  srv.closeAllConnections();
  await new Promise((resolve) => srv.close(resolve));
});

test('an install lock left from before a restart does not block the install (INST-43)', () => {
  const data = tmpDir();
  fs.writeFileSync(file(data, 'install.lock'), J({ pid: process.pid, at: bootTime() - 3600_000, beat: bootTime() - 3600_000 }));
  const r = runInstaller(data, simEnv('win32'), ['--no-launch']);
  assert.equal(r.code, 0, r.err);
  assert.equal(install(data).status, 'ready');
  assert.ok(!fs.existsSync(file(data, 'install.lock')));
});

test('install.log is rotated instead of growing forever (INST-35)', () => {
  const data = tmpDir();
  fs.mkdirSync(file(data, 'logs'), { recursive: true });
  fs.writeFileSync(file(data, path.join('logs', 'install.log')), 'x'.repeat(600 * 1024));
  const r = runInstaller(data, simEnv('win32'), ['--no-launch']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.statSync(file(data, path.join('logs', 'install.log.1'))).size, 600 * 1024);
  assert.ok(fs.statSync(file(data, path.join('logs', 'install.log'))).size < 64 * 1024);
});
