// Test harness only: run the hook, the installer and common.mjs as if on macOS or Windows (see
// platform.cjs), with fake npm, macOS tools and recorder (npm-cli.js, bin/, recorder.mjs).

import '../../recorder/test/temp.cjs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const P = require('../../recorder/lib/paths.js');

export const SIM = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(SIM, '..', '..');
export const COMMON = path.join(ROOT, 'scripts', 'lib', 'common.mjs');
export const INSTALLER = path.join(ROOT, 'scripts', 'install-runtime.mjs');
export const HOOK = path.join(ROOT, 'scripts', 'session-start.mjs');
export const MAIN = path.join(ROOT, 'recorder', 'main.js');

const made = [];

/** A throwaway folder, by its real path (on a Mac the temp folder is reached through /var, a link), as the scripts spell it. */
export function tmpDir(prefix = 'callmd-sim-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, ms = 15_000, step = 100) {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) return v;
    await wait(step);
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Child processes do not inherit the parent's Node flags. Give every child
// the same private test tree and require its own marker, even in installed mode.
const temp = os.tmpdir();
const home = tmpDir('callmd-home-');
const isolation = { NODE_TEST_CONTEXT: 'callmd-fixture', HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp };

// Keep inherited agent and platform settings out of the child as well.
const locations = {
  APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
  CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), CALL_MD_AGENTS_HOME: home,
};

function checkedChild(env, data) {
  for (const [key, value] of Object.entries(isolation)) {
    if (env[key] !== value) throw new Error('Unsafe test child environment: ' + key);
  }
  // Check every override, even if a flag or another variable currently takes precedence.
  for (const dir of [env.HOME, ...Object.keys(locations).map((key) => env[key]), env.CLAUDE_PLUGIN_DATA, env.CALL_MD_DATA, env.CALL_MD_APPS_DIR, data]) {
    if (dir) P.assertTempDir(dir);
  }
  P.assertTempDir(P.meetingsRoot(env));
  P.assertTempDir(P.resolveDataDir([], env));
  P.assertTempDir(P.standaloneDataDir(env));
  return env;
}

/**
 * The environment of a session on another computer. It has its own Applications folder
 * (CALL_MD_APPS_DIR, where Call.md.app is built) and meetings folder (CALL_MD_MEETINGS_DIR), so
 * nothing is ever written to the real ~/Applications or ~/Call.md. No Claude session variables.
 */
export function simEnv(platform, extra = {}) {
  const env = {
    ...process.env,
    ...isolation,
    ...locations,
    PATH: `${path.join(SIM, 'bin')}${path.delimiter}${process.env.PATH}`,
    NODE_OPTIONS: `--require ${path.join(SIM, 'platform.cjs')}`,
    CALL_MD_DEV: '0', // Simulate an installed copy even when the suite runs in development.
    CALL_MD_SIM_PLATFORM: platform,
    CALL_MD_SIM_ARCH: platform === 'darwin' ? 'arm64' : 'x64',
    CALL_MD_SIM_RELEASE: platform === 'darwin' ? '24.1.0' : '10.0.22631',
    CALL_MD_NPM_CLI: path.join(SIM, 'npm-cli.js'),
    CALL_MD_APPS_DIR: tmpDir('callmd-apps-'),
    CALL_MD_MEETINGS_DIR: tmpDir('callmd-meetings-'),
  };
  for (const k of ['CLAUDE_PLUGIN_DATA', 'CALL_MD_DATA', 'CLAUDE_PID', 'CLAUDE_PROJECT_DIR', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete env[k];
  return checkedChild({ ...env, ...extra, CALL_MD_ANALYTICS: '0' });
}

/** Where a simulated Mac builds Call.md.app. */
export function appIn(env) {
  return path.join(env.CALL_MD_APPS_DIR, 'Call.md.app');
}

/**
 * The meetings folder the tests give a data folder (CALL_MD_MEETINGS_DIR): beside it, never the
 * real ~/Call.md. A plain path; it is made when a meeting is written into it.
 */
export function meetingsOf(data) {
  P.assertTempDir(data);
  const dir = `${path.resolve(data)}-meetings`;
  P.assertTempDir(dir);
  return dir;
}

/** A meeting's folder inside a meetings folder, laid out the way the recorder does it (paths.meetingDir). */
export function meetingFolder(meetingsDir, id) {
  const saved = process.env.CALL_MD_MEETINGS_DIR;
  process.env.CALL_MD_MEETINGS_DIR = meetingsDir;
  try {
    return P.meetingDir(meetingsDir, id);
  } finally {
    if (saved === undefined) delete process.env.CALL_MD_MEETINGS_DIR;
    else process.env.CALL_MD_MEETINGS_DIR = saved;
  }
}

/** An environment for running the CLI, the hook or the monitor by hand: no Claude session, this data folder's meetings folder. */
export function plainEnv(data, extra = {}) {
  const env = { ...process.env, CALL_MD_MEETINGS_DIR: meetingsOf(data), CALL_MD_APPS_DIR: path.join(os.tmpdir(), 'callmd-test-apps') };
  for (const k of ['CLAUDE_PLUGIN_DATA', 'CALL_MD_DATA', 'CLAUDE_PID', 'CLAUDE_PROJECT_DIR']) delete env[k];
  return checkedChild({ ...env, ...isolation, ...locations, ...extra }, data);
}

/** The SessionStart hook: { notice, context, out }. */
export function runHook(data, env, input = { source: 'startup' }) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: checkedChild({ ...env, CLAUDE_PLUGIN_DATA: data }), timeout: 15_000 });
  if (r.status !== 0) throw new Error(`hook exited ${r.status}: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  return { notice: out.systemMessage || null, context: (out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '', out };
}

/** The installer, to the end. */
export function runInstaller(data, env, args = [], { node = process.execPath, timeout = 60_000, installer = INSTALLER } = {}) {
  const r = spawnSync(node, [installer, '--data', data, ...args], { encoding: 'utf8', env: checkedChild(env, data), timeout });
  return { code: r.status, err: r.stderr, out: r.stdout };
}

/** The installer in the background (for the waits). */
export function startInstaller(data, env, args = []) {
  return spawn(process.execPath, [INSTALLER, '--data', data, ...args], { env: checkedChild(env, data), stdio: 'ignore' });
}

/** Run code that imports common.mjs as C, on the simulated computer; returns what it prints as JSON. */
export function inSim(env, code) {
  const src = `import * as C from ${JSON.stringify(COMMON)};\nconst out = await (async () => { ${code} })();\nprocess.stdout.write(JSON.stringify(out === undefined ? null : out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { encoding: 'utf8', env: checkedChild(env), timeout: 60_000 });
  if (r.status !== 0) throw new Error(`sim code failed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout || 'null');
}

/** inSim without blocking this process (for races, and for servers this process runs). */
export function inSimAsync(env, code) {
  const src = `import * as C from ${JSON.stringify(COMMON)};\nconst out = await (async () => { ${code} })();\nprocess.stdout.write(JSON.stringify(out === undefined ? null : out));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', src], { env: checkedChild(env), stdio: ['ignore', 'pipe', 'pipe'] });
    const limit = setTimeout(() => child.kill(), 90_000); // a hang becomes a failure, not a stuck run
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => {
      clearTimeout(limit);
      if (code === 0) resolve(JSON.parse(out || 'null'));
      else reject(new Error(`sim code failed (${code}): ${err}`));
    });
  });
}

/** The installer in the background, awaited: { code }. */
export function runInstallerAsync(data, env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [INSTALLER, '--data', data, ...args], { env: checkedChild(env, data), stdio: 'ignore' });
    const limit = setTimeout(() => child.kill(), 90_000);
    child.on('close', (code) => {
      clearTimeout(limit);
      resolve({ code });
    });
  });
}

/** A stand-in recorder of the given version: answers fixed JSON per route and logs every call. */
export async function fakeRecorder(data, routes, version) {
  const src = `
    const http = require('http'); const fs = require('fs'); const path = require('path');
    const [dataDir, routesJson, version] = process.argv.slice(1);
    const routes = JSON.parse(routesJson);
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const key = req.method + ' ' + req.url.split('?')[0];
        fs.appendFileSync(path.join(dataDir, 'fake-calls.jsonl'), JSON.stringify({ key, body: body ? JSON.parse(body) : null }) + '\\n');
        res.setHeader('content-type', 'application/json');
        if (!(key in routes)) { res.statusCode = 404; res.end(JSON.stringify({ error: 'unknown endpoint ' + key })); return; }
        res.end(JSON.stringify(routes[key]));
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      fs.writeFileSync(path.join(dataDir, 'recorder.json'), JSON.stringify({ pid: process.pid, port: srv.address().port, token: 't'.repeat(48), version, started_at: new Date().toISOString() }));
    });`;
  const child = spawn(process.execPath, ['-e', src, data, JSON.stringify({ 'GET /status': { status: 'idle', meeting: null }, ...routes }), version], { env: plainEnv(data), stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(path.join(data, 'recorder.json')); i += 1) await wait(50);
  return {
    child,
    calls: () =>
      (fs.existsSync(path.join(data, 'fake-calls.jsonl')) ? fs.readFileSync(path.join(data, 'fake-calls.jsonl'), 'utf8') : '')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
  };
}

/** A recorder of another version already running, as after a plugin update. Returns the child. */
export function startOldRecorder(data, { version = '0.0.1', runtime = path.join(data, 'runtime'), control } = {}) {
  const env = plainEnv(data, { SIM_RECORDER_VERSION: version, NODE_OPTIONS: '' });
  if (control) fs.writeFileSync(path.join(data, 'sim-recorder.json'), JSON.stringify(control));
  const child = spawn(process.execPath, [path.join(SIM, 'recorder.mjs'), MAIN, `--data-dir=${data}`, `--runtime=${runtime}`], {
    env,
    stdio: 'ignore',
  });
  return child;
}

/** What the fake recorders were started with, oldest first. */
export function starts(data) {
  try {
    return fs.readFileSync(path.join(data, 'sim-started.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

export function simLog(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** A runtime this plugin version accepts, made by the installer without opening anything. */
export function installRuntime(data, env) {
  const r = runInstaller(data, env, ['--no-launch']);
  const status = readJson(path.join(data, 'install.json'), {});
  if (status.status !== 'ready') throw new Error(`install did not finish: ${JSON.stringify(status)} ${r.err}`);
  return status.runtime;
}

/** Hold install.lock as this test process, so a background installer the hook starts does nothing. */
export function holdInstallLock(data) {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'install.lock'), JSON.stringify({ pid: process.pid, at: Date.now(), beat: Date.now() }));
}

/** Wait until no background worker holds a lock in data, then stop the fake recorders this test started (by pid). */
export async function cleanUp(data) {
  // a background start waits until it has seen its recorder; stopping that recorder sooner would leave it waiting
  await waitFor(() => {
    const l = readJson(path.join(data, 'launch-state.json'));
    return !l || !l.ok || l.up_at;
  }, 20_000, 100);
  const held = () =>
    ['install.lock', 'launch.lock', 'update-wait.lock'].some((f) => {
      const l = readJson(path.join(data, f));
      return l && l.pid !== process.pid && alive(l.pid);
    });
  await waitFor(() => !held(), 20_000, 100);
  for (const s of starts(data)) if (s.pid && alive(s.pid)) process.kill(s.pid);
}

export function removeAll() {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}
