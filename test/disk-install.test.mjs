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
