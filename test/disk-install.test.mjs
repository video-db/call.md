// The plugin's own runtime and its disk addon: installed with it, repaired beside it, and never in the way of a start.
// Runs a copy of the plugin whose release.json pins stand-in addons, on a simulated computer (test/sim).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ROOT, tmpDir, simEnv, waitFor, readJson, simLog, starts, alive, cleanUp, removeAll } from './sim/helpers.mjs';
import { putAddons, program } from './sim/disk-addons.mjs';

const require = createRequire(import.meta.url);
const J = JSON.stringify;
const count = (text, re) => (text.match(re) || []).length;

const PLUGIN = tmpDir('callmd-plugin-');
for (const part of ['.claude-plugin', 'scripts', 'recorder', 'test/sim']) {
  fs.cpSync(path.join(ROOT, part), path.join(PLUGIN, part), { recursive: true, filter: (f) => path.basename(f) !== 'node_modules' });
}
const releaseFile = path.join(PLUGIN, 'recorder', 'lib', 'release.json');
fs.writeFileSync(releaseFile, J(putAddons(PLUGIN, readJson(releaseFile))));
const B = require(path.join(PLUGIN, 'recorder', 'boot', 'boot.js'));

after(removeAll);

/** The plugin at another version: the same packages and capture program, other addon pins. */
function atPins(change, run) {
  const now = fs.readFileSync(releaseFile, 'utf8');
  const release = JSON.parse(now);
  for (const target of Object.values(release.disk.targets)) target.sha256 = change(target.sha256);
  fs.writeFileSync(releaseFile, J(release));
  try {
    return run();
  } finally {
    fs.writeFileSync(releaseFile, now);
  }
}
/** Loaded into the installer: text runs with cp, the real fs.promises.cp. */
function preload(c, text) {
  const file = path.join(tmpDir(), 'preload.cjs');
  fs.writeFileSync(file, `const fs = require('fs'); const cp = fs.promises.cp; ${text}`);
  return { NODE_OPTIONS: `${c.env.NODE_OPTIONS} --require ${file}` };
}
const OFFLINE = { SIM_NPM: 'fail', SIM_ELECTRON: 'fail', SIM_CAPTURE_URL: 'http://127.0.0.1:9/capture' };

function computer(platform = 'darwin', extra = {}) {
  const data = tmpDir();
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv(platform, { SIM_LOG: log, SIM_ADDON: 'ok', ...extra });
  const node = (args, more = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, env: { ...env, ...more } });
  return {
    data,
    env,
    log: () => simLog(log),
    install: (args = ['--no-launch'], more) => node([path.join(PLUGIN, 'scripts', 'install-runtime.mjs'), '--data', data, ...args], more),
    hook: () => spawnSync(process.execPath, [path.join(PLUGIN, 'scripts', 'session-start.mjs')], { input: J({ source: 'startup' }), encoding: 'utf8', timeout: 15_000, env: { ...env, CLAUDE_PLUGIN_DATA: data } }),
    ask(code, more) {
      const r = node(['--input-type=module', '-e', `import * as C from ${J(pathToFileURL(path.join(PLUGIN, 'scripts', 'lib', 'common.mjs')).href)}; const data = ${J(data)};\nprocess.stdout.write(JSON.stringify(await (async () => { ${code} })() ?? null));`], more);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    },
    state: () => readJson(path.join(data, 'install.json'), {}),
    recorder: () => readJson(path.join(data, 'recorder.json')),
    repair: () => readJson(path.join(data, 'disk-repair.json')),
    runtimes: () => fs.readdirSync(path.join(data, 'runtimes')).sort(),
    installLog: () => fs.readFileSync(path.join(data, 'logs', 'install.log'), 'utf8'),
  };
}
const addonIn = (runtime) => path.join(runtime, 'native', 'callmd_disk.node');
/** Every file of a folder with its bytes, times and links: what "not touched" means. */
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((f) => {
  const st = fs.lstatSync(path.join(dir, f));
  return [f, st.ino, st.isFile() ? fs.readFileSync(path.join(dir, f), 'latin1') : st.mode];
});

test('an install puts in this computer\'s addon, and a new addon is a new runtime', () => {
  for (const [platform, key] of [['darwin', 'darwin-arm64'], ['win32', 'win32-x64']]) {
    const c = computer(platform);
    assert.equal(c.install().status, 0);
    const { status, runtime } = c.state();
    assert.equal(status, 'ready', c.installLog());
    assert.deepEqual(fs.readFileSync(addonIn(runtime)), program(key));
    assert.deepEqual(fs.readdirSync(path.join(runtime, 'native')), ['callmd_disk.node']);
    assert.deepEqual(readJson(path.join(runtime, '.installed.json')).disk, { version: '1.0.0', installed: true });
    const seen = c.ask('const pins = structuredClone(C.release.RELEASE); const mine = pins.disk.targets[`${process.platform}-${process.arch}`]; const before = C.lockHash(); mine.sha256 = "a".repeat(64); return { dir: C.runtimeState(data).dir, before, other: C.lockHash({ disk: pins }), none: C.lockHash({ disk: {} }) };');
    assert.equal(seen.dir, runtime);
    assert.equal(path.basename(runtime), seen.before.slice(0, 16));
    assert.equal(new Set([seen.before, seen.other, seen.none]).size, 3);
  }
});

test('an addon that is not in the plugin holds up nothing: the runtime installs and starts, and a repair is not tried over and over', async () => {
  const c = computer();
  const source = path.join(PLUGIN, 'native', 'disk', 'release', 'darwin-arm64', 'callmd_disk.node');
  fs.renameSync(source, `${source}.away`);
  try {
    c.install([]);
    assert.ok(await waitFor(c.recorder), 'the recorder started');
    const { status, runtime } = c.state();
    assert.equal(status, 'ready');
    assert.equal(readJson(path.join(runtime, '.installed.json')).disk.installed, false);
    assert.deepEqual(c.ask('const rt = C.runtimeState(data); return [rt.ready, C.diskProblem(rt.dir), C.diskRepairDue(data), C.diskRepairDue(data, { force: true })];'), [true, 'missing', false, true]);
    assert.deepEqual(c.runtimes(), [path.basename(runtime)], 'the repair that could not work left nothing');
    const first = c.repair();
    assert.equal(first.tries, 1);
    const again = (patch) => {
      fs.writeFileSync(path.join(c.data, 'disk-repair.json'), J({ ...first, ...patch }));
      return c.ask('return C.diskRepairDue(data);');
    };
    const earlier = new Date(Date.now() - 2 * 3600_000).toISOString();
    assert.equal(again({ at: earlier }), true, 'after an hour');
    assert.equal(again({ at: earlier, tries: 3 }), false, 'three times in all');
    assert.equal(again({ tries: 3, lock_sha256: 'b'.repeat(64) }), true, 'a new version starts over');
  } finally {
    fs.renameSync(`${source}.away`, source);
    await cleanUp(c.data);
  }
});

test('a damaged addon is repaired in a folder of its own while the recorder runs on; the next start uses it, and the earlier one goes after that', async () => {
  const c = computer();
  c.install([]);
  const first = await waitFor(c.recorder);
  await waitFor(() => (readJson(path.join(c.data, 'launch-state.json')) || {}).up_at);
  const runtime = c.state().runtime;
  fs.writeFileSync(addonIn(runtime), 'damaged');
  const before = snapshot(runtime);
  assert.equal(c.ask('return C.runtimeState(data).dir;'), runtime, 'damage selects no other folder');
  const control = path.join(c.data, 'sim-recorder.json');
  fs.writeFileSync(control, J({ status: 'recording', meeting: { title: 'A call' } }));
  c.install([]);
  assert.equal(c.repair(), null, 'not while a meeting is recorded');
  fs.rmSync(control);
  const said = JSON.parse(c.hook().stdout);
  assert.match(said.hookSpecificOutput.additionalContext, /Recorder: running\./);
  assert.equal(said.systemMessage, undefined, 'nothing to tell');
  assert.ok(await waitFor(c.repair), 'the session started the repair');
  await waitFor(() => !fs.existsSync(path.join(c.data, 'install.lock')));
  const repaired = `${runtime}.2`;
  assert.equal(c.repair().ok, true, c.installLog());
  assert.deepEqual(fs.readFileSync(addonIn(repaired)), program('darwin-arm64'));
  assert.deepEqual(snapshot(runtime), before, 'the folder in use was not touched');
  assert.ok(alive(first.pid) && c.recorder().pid === first.pid, 'nor was the recorder');
  assert.deepEqual([/^npm ci --/gm, /^electron install/gm, /^ditto /gm].map((re) => count(c.log(), re)), [1, 1, 1], 'nothing was downloaded or built again');
  assert.equal(readJson(path.join(c.data, 'launch.json')).runtime, repaired, 'also for a start by macOS');
  assert.equal(B.runtimeFor(c.data, path.join(PLUGIN, 'recorder', 'main.js'), repaired), repaired);

  const restart = async () => {
    const pid = c.recorder().pid;
    process.kill(pid);
    await waitFor(() => !alive(pid));
    assert.equal(c.ask('return (await C.ensureRecorder(data)).state;'), 'running');
    return starts(c.data).at(-1).runtime;
  };
  assert.equal(await restart(), repaired);
  assert.ok(fs.existsSync(runtime), 'kept until the repair has come up once');
  assert.equal(await restart(), repaired);
  assert.deepEqual(c.runtimes(), [path.basename(repaired)]);
  await cleanUp(c.data);
});

test('a repair that fails leaves the runtime, its marker and launch.json as they were, and Call.md still starts', async () => {
  const c = computer();
  c.install();
  const runtime = c.state().runtime;
  c.ask('C.writeLaunchPointer(data, C.runtimeState(data).dir);');
  fs.rmSync(addonIn(runtime));
  const files = () => [snapshot(runtime), ...['launch.json', 'install.json'].map((f) => fs.readFileSync(path.join(c.data, f), 'utf8'))];
  const before = files();
  assert.equal(c.install(['--no-launch'], { SIM_ADDON: 'broken' }).status, 0);
  assert.equal(c.repair().ok, false);
  assert.match(c.repair().error, /does not work/);
  assert.deepEqual(files(), before);
  assert.deepEqual(c.runtimes(), [path.basename(runtime)]);
  c.install();
  assert.equal(c.repair().tries, 1, 'not again within the hour');
  assert.equal(c.ask('return (await C.ensureRecorder(data)).state;'), 'running');
  assert.equal(starts(c.data).at(-1).runtime, runtime);
  c.install(['--no-launch', '--force']);
  assert.equal(c.repair().ok, true, c.installLog());
  assert.equal(c.ask('return C.runtimeState(data).dir;'), `${runtime}.2`);
  await cleanUp(c.data);
});

test('a program missing from the runtime is put back in a new folder too: offline, the finished one keeps its marker', () => {
  const c = computer('win32');
  c.install();
  const runtime = c.state().runtime;
  fs.rmSync(path.join(runtime, 'node_modules', 'electron', 'dist', 'electron.exe'));
  const before = snapshot(runtime);
  assert.notEqual(c.install(['--no-launch'], { SIM_ELECTRON: 'fail' }).status, 0);
  assert.equal(c.state().status, 'failed');
  assert.deepEqual(snapshot(runtime), before);
  assert.equal(c.ask('return C.runtimeState(data).dir;'), runtime);
  assert.equal(c.install(['--no-launch', '--force']).status, 0);
  assert.equal(c.state().runtime, `${runtime}.2`);
  assert.equal(count(c.log(), /^npm ci --/gm), 1, 'the packages were copied');
  assert.equal(c.ask('return C.runtimeState(data).ready;'), true);
  assert.deepEqual(snapshot(runtime), before);
});

test('an update that changes only the addon starts offline: the rest is copied from the finished runtime', async () => {
  const earlier = { 'a version without an addon': () => null, 'a version with another addon': () => 'a'.repeat(64) };
  for (const [name, pin] of Object.entries(earlier)) {
    const c = computer();
    atPins(pin, () => c.install());
    const before = c.state().runtime;
    const files = snapshot(before);
    assert.equal(c.ask('return C.runtimeState(data).ready;'), false, name);
    // As the first use after the update does it: nothing runs, and nothing can be downloaded.
    assert.equal(c.ask('return (await C.ensureRecorder(data)).state;', OFFLINE), 'installing', name);
    assert.ok(await waitFor(c.recorder), `${name}: ${c.installLog()}`);
    const runtime = starts(c.data).at(-1).runtime;
    assert.notEqual(runtime, before);
    assert.equal(runtime, c.ask('return C.runtimeState(data).dir;'));
    assert.deepEqual(fs.readFileSync(addonIn(runtime)), program('darwin-arm64'));
    assert.equal(readJson(path.join(runtime, '.installed.json')).disk.installed, true);
    assert.deepEqual([/^npm ci --/gm, /^electron install/gm, /^ditto /gm].map((re) => count(c.log(), re)), [1, 1, 1], 'nothing was downloaded or built again');
    if (fs.existsSync(before)) assert.deepEqual(snapshot(before), files, 'the finished one was only read');
    await cleanUp(c.data);
  }
});

test('an update offline on Windows, stopped in the copy, is finished by the next try', () => {
  const c = computer('win32');
  atPins(() => null, () => c.install());
  const before = c.state().runtime;
  const files = snapshot(before);
  c.install(['--no-launch'], { ...OFFLINE, ...preload(c, "fs.promises.cp = async (...a) => { await cp(...a); process.kill(process.pid, 'SIGKILL'); };") });
  assert.equal(c.ask('return C.runtimeState(data).ready;'), false);
  fs.writeFileSync(path.join(c.ask('return C.runtimeState(data).dir;'), 'half'), '');
  assert.equal(c.install(['--no-launch', '--force'], OFFLINE).status, 0, c.installLog());
  const { runtime } = c.state();
  assert.equal(c.ask('return C.runtimeState(data).ready;'), true);
  assert.ok(!fs.existsSync(path.join(runtime, 'half')), 'a half copy is not built on');
  assert.deepEqual(fs.readFileSync(addonIn(runtime)), program('win32-x64'));
  assert.deepEqual(snapshot(before), files);
});

test('an update offline from an incomplete runtime fails at once with a clear message', () => {
  for (const platform of ['darwin', 'win32']) {
    const c = computer(platform);
    atPins(() => null, () => c.install());
    const before = c.state().runtime;
    fs.rmSync(path.join(before, 'node_modules', 'videodb', 'bin'), { recursive: true });
    const files = snapshot(before);
    assert.notEqual(c.install(['--no-launch'], OFFLINE).status, 0);
    assert.equal(c.state().status, 'failed');
    const said = c.ask('return await C.ensureRecorder(data);', OFFLINE);
    assert.equal(said.state, 'failed');
    assert.match(said.message, /could not be installed: the connection to .* failed\. Check the internet connection/);
    assert.deepEqual(snapshot(before), files);
    assert.equal(c.install(['--no-launch', '--force']).status, 0, 'online again');
    assert.equal(count(c.log(), /^npm ci --/gm), 1, 'only what was missing was downloaded');
  }
});

test('an earlier runtime that cannot be copied is not needed: the update downloads instead, and a repair waits', () => {
  // Part of the packages arrives, then a file is locked, as by a virus scanner.
  const stop = (code) => `fs.promises.cp = async (from, to, o) => { await cp(from, to, o); if (from.endsWith('node_modules')) { fs.writeFileSync(require('path').join(to, 'half'), ''); throw Object.assign(new Error('${code}: a file'), { code: '${code}' }); } };`;
  for (const platform of ['darwin', 'win32']) {
    const c = computer(platform);
    atPins(() => null, () => c.install());
    const before = c.state().runtime;
    const files = snapshot(before);
    assert.notEqual(c.install(['--no-launch'], preload(c, stop('ENOSPC'))).status, 0);
    assert.equal(c.state().error, 'the disk is full');
    assert.equal(count(c.log(), /^npm ci --/gm), 1, 'no download onto a full disk');
    assert.equal(c.install(['--no-launch', '--force'], preload(c, stop('EBUSY'))).status, 0, c.installLog());
    const { status, runtime } = c.state();
    assert.equal(status, 'ready');
    assert.notEqual(runtime, before);
    assert.equal(c.ask('return C.runtimeState(data).ready;'), true);
    assert.deepEqual([/^npm ci --/gm, /^electron install/gm].map((re) => count(c.log(), re)), [2, 2]);
    assert.ok(!fs.existsSync(path.join(runtime, 'node_modules', 'half')), 'nothing of the half copy is kept');
    assert.deepEqual(fs.readFileSync(addonIn(runtime)), program(platform === 'darwin' ? 'darwin-arm64' : 'win32-x64'));
    assert.match(c.installLog(), /that copy failed, so everything is downloaded: EBUSY/);
    assert.deepEqual(snapshot(before), files);

    fs.writeFileSync(addonIn(runtime), 'damaged');
    c.install(['--no-launch', '--force'], preload(c, stop('EBUSY')));
    assert.equal(c.repair().tries, 1);
    assert.ok(!c.runtimes().includes(`${path.basename(runtime)}.2`), 'the repair left nothing');
    assert.equal(count(c.log(), /^npm ci --/gm), 2, 'and downloaded nothing');
    assert.equal(c.ask('return C.runtimeState(data).ready;'), true);
  }
});

test('other packages are never taken from an earlier runtime', () => {
  const c = computer('win32');
  c.install();
  const { runtime } = c.state();
  const deps = path.join(runtime, '.deps.json');
  assert.equal(c.ask('return C.reusableRuntime(data);'), runtime);
  fs.writeFileSync(deps, J({ ...readJson(deps), lock_sha256: 'b'.repeat(64) }));
  assert.equal(c.ask('return C.reusableRuntime(data);'), null);
});

test('the addon is the one for the Electron that is installed, also under an Intel Node on Apple silicon', async () => {
  for (const [electron, node] of [['arm64', 'x64'], ['x64', 'arm64']]) {
    const c = computer('darwin', { CALL_MD_SIM_ARCH: node, SIM_ELECTRON_ARCH: electron });
    c.install();
    const { runtime } = c.state();
    assert.deepEqual(fs.readFileSync(addonIn(runtime)), program(`darwin-${electron}`));
    const seen = c.ask('const rt = C.runtimeState(data); return [rt.dir, C.diskKey(rt.dir), C.diskProblem(rt.dir), C.lockHash()];');
    assert.deepEqual(seen.slice(0, 3), [runtime, `darwin-${electron}`, null]);
    assert.equal(c.ask('return C.lockHash();', { CALL_MD_SIM_ARCH: electron }), seen[3], 'the recorder works out the same runtime');
    fs.writeFileSync(addonIn(runtime), program(`darwin-${node}`));
    assert.equal(c.ask('return C.diskProblem(C.runtimeState(data).dir);'), 'digest', 'the other one is wrong');
    // The Node that repairs it cannot load it: its digest decides.
    c.install(['--no-launch', '--force'], { SIM_ADDON: 'broken' });
    assert.equal(c.repair().ok, true, c.installLog());
    assert.deepEqual(fs.readFileSync(addonIn(`${runtime}.2`)), program(`darwin-${electron}`));
  }
});

test('a repair gives way to a recording that starts meanwhile, and does not count as a failed try', async () => {
  const c = computer();
  c.install([]);
  await waitFor(c.recorder);
  const { runtime } = c.state();
  fs.writeFileSync(addonIn(runtime), 'damaged');
  const control = path.join(c.data, 'sim-recorder.json');
  const copied = path.join(tmpDir(), 'copied');
  const record = `fs.writeFileSync(${J(control)}, ${J(J({ status: 'recording', meeting: { title: 'A call' } }))});`;
  const probed = path.join(tmpDir(), 'probed');
  const when = {
    'in the copy': `fs.promises.cp = async (...a) => { ${record} fs.appendFileSync(${J(copied)}, 'x'); return cp(...a); };`,
    'before the addon is tried': `const w = fs.writeFileSync; fs.writeFileSync = function (f, ...a) { const r = w.call(this, f, ...a); if (String(f).endsWith('callmd_disk.node')) w(${J(control)}, ${J(J({ status: 'recording', meeting: { title: 'A call' } }))}); return r; };
      const p = require('child_process'); const s = p.spawnSync; p.spawnSync = function (cmd, args, ...a) { if (String(args).includes('disk-probe')) w(${J(probed)}, ''); return s.call(this, cmd, args, ...a); }; require('module').syncBuiltinESMExports();`,
  };
  for (const [name, text] of Object.entries(when)) {
    c.install(['--no-launch'], preload(c, text));
    assert.ok(fs.existsSync(control), name);
    assert.equal(c.repair(), null, name);
    assert.deepEqual(c.runtimes(), [path.basename(runtime)], `${name}: nothing is left`);
    assert.match(c.installLog(), /the recorder is busy/);
    fs.rmSync(control);
  }
  assert.equal(fs.readFileSync(copied, 'utf8'), 'x', 'stopped at the first item');
  assert.ok(!fs.existsSync(probed));
  c.install(['--no-launch']);
  assert.equal(c.repair().ok, true, c.installLog());
  await cleanUp(c.data);
});

test('the starter reads the pins as the scripts do, whole, partly filled or damaged', () => {
  const L = require(path.join(PLUGIN, 'recorder', 'lib', 'release.js'));
  const mine = `${process.platform}-${process.arch}`;
  const edits = {
    whole: () => {},
    'none here': (d) => { d.targets[mine].sha256 = null; },
    'none elsewhere': (d) => { for (const key of Object.keys(d.targets)) if (key !== mine) d.targets[key].sha256 = null; },
    'another case': (d) => { d.targets[mine].sha256 = 'A'.repeat(64); },
    'damaged elsewhere': (d) => { for (const key of Object.keys(d.targets)) if (key !== mine) d.targets[key].sha256 = 'zz'; },
    'no napi': (d) => { delete d.napi; },
    'something more': (d) => { d.x = 1; },
    nothing: (d) => { delete d.targets; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const release = readJson(releaseFile);
    edit(release.disk);
    assert.equal(B.pinnedDisk('/x', () => J(release)), L.diskIdentity({ release }), name);
  }
});

test('the starter picks the runtime the scripts pick: the latest finished repair of its own key', () => {
  const c = computer(process.platform, { CALL_MD_SIM_ARCH: process.arch });
  const hash = c.ask('return C.lockHash();');
  const main = path.join(PLUGIN, 'recorder', 'main.js');
  const key = path.join(c.data, 'runtimes', hash.slice(0, 16));
  const put = (dir, lock = hash) => {
    fs.mkdirSync(dir, { recursive: true });
    if (lock) fs.writeFileSync(path.join(dir, '.installed.json'), J({ lock_sha256: lock, installed_at: new Date().toISOString() }));
  };
  const both = () => [B.runtimeFor(c.data, main), c.ask('return C.runtimeState(data).dir;')];
  put(key);
  assert.deepEqual(both(), [key, key]);
  for (const n of [2, 9, 10]) put(`${key}.${n}`);
  put(`${key}.11`, null); // still being made
  put(`${key}.12`, 'b'.repeat(64));
  put(`${key}.old-5`);
  assert.deepEqual(both(), [`${key}.10`, `${key}.10`]);
  assert.equal(c.ask('return C.runtimeCandidate(data);'), `${key}.13`, 'never a folder with a marker');
});
