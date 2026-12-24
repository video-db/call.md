// The plugin's first install on a Windows without the Visual C++ Redistributable, where Electron's own unpacker
// does not load: the installer downloads and checks Electron itself and unpacks it with Windows' tar (test/sim).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, waitFor, readJson, simEnv, simLog, starts, inSim, runInstaller, startOldRecorder, cleanUp, removeAll } from './sim/helpers.mjs';

after(removeAll);

const J = JSON.stringify;
const count = (text, re) => (text.match(re) || []).length;
const ADVICE = 'Install the Microsoft Visual C++ Redistributable (x64)';

function computer({ data = tmpDir(), platform = 'win32', tar = true, ...extra } = {}) {
  const windows = path.join(tmpDir(), 'Windows');
  fs.mkdirSync(path.join(windows, 'System32'), { recursive: true });
  const tarFile = path.join(import.meta.dirname, 'sim', 'tar.cjs');
  if (tar) fs.writeFileSync(path.join(windows, 'System32', 'tar.exe'), `#!/bin/sh\nexec "${process.execPath}" "${tarFile}" "$@"\n`, { mode: 0o755 });
  const log = path.join(tmpDir(), 'sim.log');
  const env = simEnv(platform, { SystemRoot: windows, SIM_LOG: log, SIM_ELECTRON: 'noloader', ...extra });
  return {
    data,
    env,
    log: () => simLog(log),
    install: (more = {}, args = ['--no-launch', '--force']) => runInstaller(data, { ...env, ...more }, args).code,
    state: () => readJson(path.join(data, 'install.json'), {}),
    ready: () => inSim(env, `return C.runtimeState(${J(data)}).ready;`),
    electron: () => path.join(inSim(env, `return C.runtimeState(${J(data)}).dir;`), 'node_modules', 'electron'),
    installLog: () => fs.readFileSync(path.join(data, 'logs', 'install.log'), 'utf8'),
  };
}
/** Loaded into the installer before anything else. */
function preload(c, text) {
  const file = path.join(tmpDir(), 'preload.cjs');
  fs.writeFileSync(file, `const fs = require('fs'); ${text}`);
  return { NODE_OPTIONS: `${c.env.NODE_OPTIONS} --require ${file}` };
}
const files = (dir) => fs.readdirSync(dir).sort();

test('Electron is unpacked with Windows\' own tar when its unpacker does not load, and the recorder starts from it', async () => {
  const c = computer({ data: path.join(tmpDir(), 'Übung für 会议 1'), electron_config_cache: '/some/cache', force_no_cache: 'true' });
  assert.equal(c.install({}, []), 0, c.installLog());
  assert.ok(await waitFor(() => readJson(path.join(c.data, 'recorder.json'))), 'the recorder started');
  const { status, runtime } = c.state();
  assert.equal(status, 'ready');
  assert.equal(starts(c.data).at(-1).runtime, runtime);
  assert.deepEqual(files(path.join(c.electron(), 'dist')), ['electron.exe', 'version']);
  assert.equal(fs.readFileSync(path.join(c.electron(), 'path.txt'), 'utf8'), 'electron.exe', 'exactly as install.js writes it');
  assert.match(c.log(), /^electron get 42\.11\.18 electron win32 x64 true \/some\/cache$/m, 'the cache settings are Electron\'s');
  assert.match(c.log(), /^tar -xf \.\.\/electron\.zip in=electron found=0$/m, 'in a new empty folder, with no path of the person\'s on the command line');
  assert.match(c.installLog(), /Electron's unpacker did not load: index\.win32-x64-msvc\.node, ERR_DLOPEN_FAILED/);
  assert.ok(!fs.existsSync(path.join(runtime, '.tmp')));
  await cleanUp(c.data);
});

test('a zip with another checksum is never unpacked, also when Electron is asked to use a downloaded list', () => {
  for (const more of [{}, { electron_use_remote_checksums: '1' }, { npm_config_electron_use_remote_checksums: '1' }]) {
    const c = computer({ SIM_ELECTRON_GET: 'damaged', ...more });
    assert.equal(c.install(), 1);
    assert.equal(c.state().error, 'a download from github.com arrived damaged');
    assert.equal(count(c.log(), /^tar /gm), 0);
    assert.ok(!fs.existsSync(path.join(c.electron(), 'dist')));
    assert.equal(c.ready(), false);
  }
});

test('when Windows cannot unpack it either, the person hears what failed and the one thing to do', () => {
  const cases = { 'no tar': { tar: false }, 'tar fails': { SIM_TAR: 'fail' }, 'no program in it': { SIM_TAR: 'no-program' }, 'another version in it': { SIM_TAR: 'other-version' } };
  for (const [name, how] of Object.entries(cases)) {
    const c = computer(how);
    assert.equal(c.install(), 1, name);
    const { status, step, error, hint } = c.state();
    assert.deepEqual([status, step, error, hint], ['failed', 'electron', 'Windows could not unpack Electron', ADVICE], name);
    assert.ok(!fs.existsSync(path.join(c.electron(), 'dist')), name);
    assert.ok(!fs.existsSync(path.join(c.electron(), 'path.txt')), name);
    const said = inSim(c.env, `return await C.ensureRecorder(${J(c.data)});`);
    assert.equal(said.message, `The recorder could not be installed: Windows could not unpack Electron. ${ADVICE}. Run the doctor command to try again now.`, name);
  }
});

test('a download that fails in the fallback keeps its cause, and always has a hint', () => {
  const said = (how) => {
    const c = computer({ SIM_ELECTRON_GET: how });
    assert.equal(c.install(), 1);
    assert.equal(count(c.log(), /^tar /gm), 0);
    for (const text of [c.installLog(), J(c.state())]) assert.doesNotMatch(text, /cookie|x-policy/i, 'nothing of the server\'s answer is kept');
    return [c.state().error, c.state().hint, c.installLog()];
  };
  const [error, hint, log] = said('403');
  assert.deepEqual([error, hint], ['github.com refused the download', 'A firewall or proxy may block it']);
  assert.match(log, /Error: Response code 403 \(Forbidden\)/);
  assert.match(log, /cause: E_ANSWER: refused/, 'the causes under it are said too');
  assert.deepEqual(said('404').slice(0, 2), ['downloading Electron failed', 'Check the internet connection']);
  assert.deepEqual(said('empty').slice(0, 2), ['downloading Electron failed', 'Check the internet connection']);
  assert.deepEqual(said('offline').slice(0, 2), ['this computer cannot reach github.com', 'Check the internet connection, or set HTTPS_PROXY if this network needs a proxy']);
});

test('an install stopped in the unpacking or before path.txt never looks installed, and the next try finishes it', () => {
  const kill = "process.kill(process.pid, 'SIGKILL');";
  const stops = {
    'in the unpacking': () => ({ SIM_TAR: 'stop' }),
    'before path.txt': (c) => preload(c, `const w = fs.writeFileSync; fs.writeFileSync = function (f, ...a) { if (String(f).endsWith('path.txt')) ${kill} return w.call(this, f, ...a); };`),
  };
  for (const [name, stop] of Object.entries(stops)) {
    const c = computer();
    assert.equal(c.install(stop(c)), null, `${name}: killed`);
    assert.equal(c.ready(), false, name);
    assert.equal(fs.existsSync(path.join(c.electron(), 'dist')), name === 'before path.txt', name);
    assert.ok(!fs.existsSync(path.join(c.electron(), 'path.txt')), name);
    assert.equal(c.install(), 0, c.installLog());
    assert.equal(c.ready(), true, name);
    assert.deepEqual(files(path.join(c.electron(), 'dist')), ['electron.exe', 'version'], name);
    assert.equal(count(c.log(), /^npm ci --/gm), 1, 'the packages were kept');
  }
});

test('an Electron already there is replaced only by one that is whole, and never under a recorder that runs from it', async () => {
  const c = computer();
  assert.equal(c.install(), 0, c.installLog());
  const { runtime } = c.state();
  const dist = path.join(c.electron(), 'dist');
  const damage = () => {
    fs.rmSync(path.join(runtime, '.installed.json'), { force: true }); // not finished yet
    fs.writeFileSync(path.join(dist, 'version'), 'half');
    fs.writeFileSync(path.join(dist, 'left'), '');
  };
  damage();
  assert.equal(c.install({ SIM_TAR: 'other-version' }), 1);
  assert.deepEqual(files(dist), ['electron.exe', 'left', 'version'], 'the new one failed its check');
  const old = startOldRecorder(c.data, { runtime });
  await waitFor(() => readJson(path.join(c.data, 'recorder.json')));
  assert.equal(c.install(), 1);
  assert.deepEqual(files(dist), ['electron.exe', 'left', 'version'], 'a recorder runs from it');
  old.kill();
  await waitFor(() => old.exitCode !== null || old.signalCode !== null);
  assert.equal(c.install(), 0, c.installLog());
  assert.deepEqual(files(dist), ['electron.exe', 'version']);
  await cleanUp(c.data);
});

test('any other failure of Electron\'s install, and every failure on a Mac, stays as it was', () => {
  const other = computer({ SIM_ELECTRON: 'fail' });
  assert.equal(other.install(), 1);
  assert.equal(other.state().error, 'github.com refused the download');
  assert.equal(other.state().hint, 'A firewall or proxy may block it');
  const mac = computer({ platform: 'darwin' });
  assert.equal(mac.install(), 1);
  assert.deepEqual([mac.state().error, mac.state().hint], ['downloading Electron failed', '']);
  for (const c of [other, mac]) assert.equal(count(c.log(), /^(electron get|tar) /gm), 0);
  assert.doesNotMatch(mac.installLog(), /--electron/);
});
