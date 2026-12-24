// Shared helpers for the Call.md CLI, the session hook, the monitor and the installer.
// Zero dependencies: plain Node 22.12+.

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { machineOf } from './disk-runtime.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(here, '..', '..');
export const RECORDER_DIR = path.join(PLUGIN_ROOT, 'recorder');

const require = createRequire(import.meta.url);
export const paths = require('../../recorder/lib/paths.js');
export const store = require('../../recorder/lib/store.js');
export const transcript = require('../../recorder/lib/transcript.js');
export const coach = require('../../recorder/lib/coach.js');
export const schedule = require('../../recorder/lib/schedule.js');
/** The switches of this release (recorder/lib/release.json): whether it records a window, and a pinned capture program. */
export const release = require('../../recorder/lib/release.js');
export const WINDOW_RECORDING = release.WINDOW_RECORDING;
const diskNative = require('../../recorder/lib/disk-native.js');

const usable = (v) => typeof v === 'string' && v.trim() !== '' && !v.includes('${');

/** This copy of the plugin's version, from its manifest. */
export const PLUGIN_VERSION = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();

/** -1, 0 or 1 for version numbers like 0.4.1 or 0.5.0-beta.1. A pre-release sorts before its release. */
export function compareVersions(a, b) {
  const split = (v) => {
    const [core, pre] = String(v || '0').trim().replace(/^v/i, '').split('+')[0].split(/-(.*)/s);
    return { core: core.split('.').map((x) => parseInt(x, 10) || 0), pre: pre ? pre.split('.') : [] };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i += 1) {
    const d = (x.core[i] || 0) - (y.core[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (x.pre[i] === undefined) return -1;
    if (y.pre[i] === undefined) return 1;
    const nx = /^\d+$/.test(x.pre[i]);
    const ny = /^\d+$/.test(y.pre[i]);
    if (nx && ny && Number(x.pre[i]) !== Number(y.pre[i])) return Number(x.pre[i]) < Number(y.pre[i]) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    if (x.pre[i] !== y.pre[i]) return x.pre[i] < y.pre[i] ? -1 : 1;
  }
  return 0;
}

/** a < b for version numbers. */
export function versionLess(a, b) {
  return compareVersions(a, b) < 0;
}

/**
 * The data folder. While the standalone Call.md app is installed (see standaloneApp), it is
 * that app's folder, whatever was passed: the app runs the recorder there, so the CLI, the hook,
 * the monitor and the tools must look there too.
 *
 * Otherwise the plugin data folder. Order: --data, CLAUDE_PLUGIN_DATA, CALL_MD_DATA,
 * the folder Claude derives from this install's cache path, then the newest
 * call-md* folder under ~/.claude/plugins/data. Always its real path: with
 * ~/.claude reached through a link, CLAUDE_PLUGIN_DATA spells the folder
 * through the link and the cache path does not, and the app built for one
 * spelling must count as built for the other.
 */
export function resolveDataDir(flagValue, env = process.env) {
  const standalone = standaloneApp(env);
  if (standalone) return standalone.dataDir;
  // Never discover installed plugin data from a checkout or the user's home in tests.
  if (paths.isTestRun(env)) return paths.resolveDataDir(usable(flagValue) ? [`--data-dir=${flagValue}`] : [], env);
  if (usable(flagValue)) return paths.realFolder(flagValue);
  if (usable(env.CLAUDE_PLUGIN_DATA)) return paths.realFolder(env.CLAUDE_PLUGIN_DATA);
  if (usable(env.CALL_MD_DATA)) return paths.realFolder(env.CALL_MD_DATA);
  const fromCache = dataDirFromCachePath(PLUGIN_ROOT, env);
  if (fromCache) return paths.realFolder(fromCache);
  return paths.realFolder(paths.findInstalledDataDir(env) || path.join(paths.userHome(env), '.claude', 'plugins', 'data', paths.PLUGIN_NAME));
}

/** Two spellings of one folder (through a link or not). */
export function sameFolder(a, b) {
  return Boolean(a) && Boolean(b) && paths.realFolder(a) === paths.realFolder(b);
}

/**
 * <root>/cache/<marketplace>/<plugin>/<version> -> <root>/data/<plugin>-<marketplace>.
 * <root> is ~/.claude/plugins (cowork_plugins in Cowork), or CLAUDE_CODE_PLUGIN_CACHE_DIR when set:
 * Claude Code keeps cache/ and data/ side by side in it.
 */
export function dataDirFromCachePath(root, env = process.env) {
  const parts = path.resolve(root).split(path.sep);
  const i = parts.lastIndexOf('cache');
  if (i < 1 || parts.length < i + 4) return null;
  const base = parts.slice(0, i).join(path.sep) || path.sep;
  const custom = usable(env.CLAUDE_CODE_PLUGIN_CACHE_DIR) && path.resolve(env.CLAUDE_CODE_PLUGIN_CACHE_DIR) === path.resolve(base);
  if (!custom && !['plugins', 'cowork_plugins'].includes(parts[i - 1])) return null;
  const marketplace = parts[i + 1];
  const plugin = parts[i + 2];
  const id = `${plugin}@${marketplace}`.replace(/[^A-Za-z0-9_-]/g, '-');
  return path.join(base, 'data', id);
}

// ---------------------------------------------------------- requirements

/** Electron 42's installer loads an ES module with require(), which Node can do from 22.12. */
export const MIN_NODE = '22.12.0';
/** The VideoDB capture library is built for macOS 13 (Electron 42 itself needs 12). */
export const MIN_MACOS = 13;
const MIN_DARWIN = 22; // macOS 13

export function nodeSupport(version = process.versions.node) {
  if (!versionLess(version, MIN_NODE)) return { ok: true, version };
  return {
    ok: false,
    version,
    message: `Call.md needs Node.js 22.12 or newer to record meetings, and this computer has Node.js ${version}. Install the current LTS version from nodejs.org, then start Claude Code again.`,
  };
}

/** Darwin 21 -> "12", 25 -> "26" (Apple skipped 16 to 25). */
function macosName(darwin) {
  if (darwin >= 25) return String(darwin + 1);
  if (darwin >= 20) return String(darwin - 9);
  return `10.${darwin - 4}`;
}

function insideWsl(release, env) {
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || /microsoft|wsl/i.test(String(release));
}

/** Can this computer record? {ok} or {ok: false, reason, message}. Checked before anything is downloaded. */
export function platformSupport({ platform = process.platform, arch = process.arch, release = os.release(), env = process.env } = {}) {
  const key = `${platform}-${arch}`;
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    const darwin = parseInt(release, 10);
    if (Number.isFinite(darwin) && darwin < MIN_DARWIN) {
      return { ok: false, reason: 'macos', message: `Recording needs macOS ${MIN_MACOS} or later, and this Mac runs macOS ${macosName(darwin)}.` };
    }
    return { ok: true };
  }
  if (platform === 'win32' && arch === 'x64') {
    const major = parseInt(release, 10);
    if (Number.isFinite(major) && major < 10) return { ok: false, reason: 'windows', message: 'Recording needs Windows 10 or later.' };
    return { ok: true };
  }
  if (platform === 'linux' && insideWsl(release, env)) {
    return { ok: false, reason: 'wsl', message: 'Recording does not work inside WSL. To record meetings, run Claude Code in Windows itself (for example in PowerShell).' };
  }
  if (platform === 'linux' && arch === 'x64') return { ok: true };
  return { ok: false, reason: 'platform', message: `Recording needs macOS ${MIN_MACOS} or later, Windows x64 or Linux x64. This computer is ${key}.` };
}

/** Platform and processor only, unless they are this computer's: then the OS version counts too. */
export function supportedPlatform(platform = process.platform, arch = process.arch) {
  const own = platform === process.platform && arch === process.arch;
  return platformSupport(own ? {} : { platform, arch, release: '', env: {} }).ok;
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** When this computer last started. A file written before that names a pid that now belongs to someone else. */
export function bootTime() {
  return Date.now() - os.uptime() * 1000;
}

function fromBeforeBoot(ms) {
  return Number.isFinite(ms) && ms < bootTime() - 60_000;
}

function readText(file) {
  try {
    return fs.readFileSync(paths.userPath(file), 'utf8');
  } catch {
    return null;
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Delete a file only while it still holds `text`, so a newer copy written meanwhile survives. */
function removeIfUnchanged(file, text) {
  const aside = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.old`;
  try {
    fs.renameSync(paths.userPath(file), paths.userPath(aside));
  } catch {
    return false;
  }
  if (readText(aside) !== text) {
    try {
      fs.linkSync(paths.userPath(aside), paths.userPath(file));
    } catch {
      // a newer one is already in place
    }
  }
  try {
    fs.unlinkSync(paths.userPath(aside));
  } catch {
    // already gone
  }
  return true;
}

// ----------------------------------------------------------------- locks

export const LOCK_STALE_MS = 15 * 60 * 1000;

/** A lock is stale when its holder is gone, it was written before a restart, or it was not refreshed for staleMs. */
export function lockIsStale(held, staleMs = LOCK_STALE_MS) {
  if (!held || !Number.isInteger(held.pid) || !isAlive(held.pid)) return true;
  const beat = Number(held.beat || held.at);
  if (!Number.isFinite(beat) || fromBeforeBoot(beat)) return true;
  return Date.now() - beat > staleMs;
}

/**
 * Take an exclusive lock file, created atomically. A stale lock is taken over.
 * Returns { beat(), release() } or null while someone else holds it. The holder
 * calls beat() at least every few minutes during long work.
 */
export function acquireLock(file, { staleMs = LOCK_STALE_MS, info = {} } = {}) {
  store.ensureDir(path.dirname(file));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const body = JSON.stringify({ pid: process.pid, at: Date.now(), beat: Date.now(), ...info });
    try {
      fs.writeFileSync(paths.userPath(file), body, { flag: 'wx', mode: 0o600 });
      let mine = body;
      return {
        file,
        beat() {
          if (readText(file) !== mine) return false;
          const next = JSON.stringify({ ...parseJson(mine), beat: Date.now() });
          try {
            store.writeFileAtomic(file, next);
            mine = next;
            return true;
          } catch {
            return false;
          }
        },
        release() {
          if (readText(file) !== mine) return;
          try {
            fs.unlinkSync(paths.userPath(file));
          } catch {
            // already gone
          }
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const text = readText(file);
    if (text === null) continue;
    const held = parseJson(text);
    if (!held) {
      // being written right now, or junk: junk older than a few seconds is taken over
      let age = Infinity;
      try {
        age = Date.now() - fs.statSync(paths.userPath(file)).mtimeMs;
      } catch {
        continue;
      }
      if (age < 10_000) return null;
    } else if (!lockIsStale(held, staleMs)) return null;
    removeIfUnchanged(file, text);
  }
  return null;
}

export function lockHeld(file, staleMs = LOCK_STALE_MS) {
  const text = readText(file);
  if (text === null) return false;
  const held = parseJson(text);
  if (!held) {
    try {
      return Date.now() - fs.statSync(paths.userPath(file)).mtimeMs < 10_000;
    } catch {
      return false;
    }
  }
  return !lockIsStale(held, staleMs);
}

// ---------------------------------------------------------------- recorder

/**
 * The running recorder's endpoint from recorder.json, or null. Cheap: checks the pid, when the
 * file was written and that its runtime folder still exists (see liveRecorder for the real check).
 */
export function recorderEndpoint(dataDir) {
  const info = store.readJson(paths.layout(dataDir).recorderJson);
  if (!info || !info.port || !info.token || !isAlive(info.pid)) return null;
  if (fromBeforeBoot(Date.parse(info.started_at))) return null;
  // A runtime is never removed while its recorder runs, so a missing one means the file is stale.
  if (typeof info.runtime === 'string' && info.runtime && !fs.existsSync(paths.userPath(info.runtime))) return null;
  return info;
}

/** The program a process runs, where that is cheap to find out; null when unknown. */
export function processExe(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'linux') return fs.readlinkSync(`/proc/${pid}/exe`);
    if (platform === 'darwin') {
      // The full path of what the process runs; anything else (a bare name) counts as unknown.
      const r = spawnSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
      const exe = r.status === 0 ? String(r.stdout).trim() : '';
      return path.isAbsolute(exe) ? exe : null;
    }
  } catch {
    // unknown
  }
  return null;
}

/** recorder.json names the program that wrote it (exe): false when that pid now runs another program. */
export function sameProgram(info, exeOf = processExe) {
  if (!info || typeof info.exe !== 'string' || !info.exe) return true;
  const actual = exeOf(info.pid);
  if (!actual) return true;
  const norm = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return norm(actual) === norm(info.exe);
}

export function request(endpoint, method, route, body, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: endpoint.port,
        path: route,
        method,
        timeout: timeoutMs,
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          } catch {
            data = { error: 'bad response from the recorder' };
          }
          if (res.statusCode >= 400) reject(Object.assign(new Error(data.error || `HTTP ${res.statusCode}`), { status: res.statusCode, data }));
          else resolve(data);
        });
      }
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('the recorder did not answer in time'), { timedOut: true })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * The running recorder, checked: recorder.json counts only when GET /status
 * answers with its token. A recorder.json that belongs to no recorder (dead or
 * reused pid, closed port, another program on the port) is removed. Returns
 * { endpoint, status } or null. Never starts anything; background commands use
 * it to reach the recorder only when it already runs.
 */
export async function liveRecorder(dataDir, { timeoutMs = 4000 } = {}) {
  const file = paths.layout(dataDir).recorderJson;
  const text = readText(file);
  if (text === null) return null;
  const endpoint = recorderEndpoint(dataDir);
  if (!endpoint) {
    removeIfUnchanged(file, text);
    return null;
  }
  try {
    const status = await request(endpoint, 'GET', '/status', null, timeoutMs);
    if (status && typeof status.status === 'string') return { endpoint, status };
  } catch (error) {
    // alive but too busy to answer: keep it, it is still the recorder, unless its pid now runs another program
    if (error.timedOut && sameProgram(endpoint)) return { endpoint, status: null, slow: true };
  }
  removeIfUnchanged(file, text);
  return null;
}

/** True when the running recorder is an older version than this plugin. */
export function recorderOutdated(info) {
  return Boolean(info) && versionLess(info.version, PLUGIN_VERSION);
}

/** Recording, starting, saving, waiting for sign-in, or still finishing a meeting (coach review, export). */
export function recorderBusy(status) {
  return !status || status.status !== 'idle' || Boolean(status.meeting) || status.busy === true;
}

export function quitByUser(dataDir) {
  return fs.existsSync(paths.userPath(path.join(dataDir, 'quit.json')));
}

function clearQuit(dataDir) {
  try {
    fs.unlinkSync(paths.userPath(path.join(dataDir, 'quit.json')));
  } catch {
    // not quit by the user
  }
}

/** Another copy of Call.md (from another marketplace) whose recorder runs: its data folder, or null. */
export function otherRunningCopy(dataDir) {
  const parent = path.dirname(dataDir);
  if (path.basename(parent) !== 'data') return null;
  let names = [];
  try {
    names = fs.readdirSync(paths.userPath(parent));
  } catch {
    return null;
  }
  for (const name of names) {
    const dir = path.join(parent, name);
    if (dir === dataDir || !(name === paths.PLUGIN_NAME || name.startsWith(`${paths.PLUGIN_NAME}-`))) continue;
    if (recorderEndpoint(dir)) return dir;
  }
  return null;
}

/** Can the data folder be written? {ok} or {ok: false, message}. Creates it when missing. */
export function checkDataDir(dataDir) {
  try {
    const probe = paths.userPath(path.join(dataDir, `.write-check-${process.pid}`));
    store.ensureDir(dataDir);
    fs.writeFileSync(paths.userPath(probe), '');
    fs.unlinkSync(paths.userPath(probe));
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: error.code,
      message: `Call.md cannot save files in ${dataDir} (${error.code || error.message}). This can happen after Claude Code was run with sudo. Ask Claude to give your user account ownership of that folder again.`,
    };
  }
}

// ----------------------------------------------------------------- runtime
//
// <data>/runtimes/<key>/   one folder per recorder/package-lock.json (key: its sha256), so an
//                          update installs beside the running recorder and switches when ready
//   node_modules/          Electron and the VideoDB SDK with its capture program. On macOS,
//                          Electron.app is removed once ~/Applications/Call.md.app is built from it
//                          (see buildMacApp), so only one copy of it stays on disk
//   native/                the disk addon, when this release has one for this computer
//   .installed.json        written last, once everything is in place
// <data>/runtimes/<key>.2, .3 …  repairs of it. A folder with its .installed.json is never written to again:
//                          a repair is a new folder, used from the next start on

/**
 * What a runtime is installed for: the recorder's pinned packages, and the capture
 * program and disk addon this release pins for this computer, when it pins them.
 * The app's starter (recorder/boot/boot.js) works out the same value.
 */
export function lockHash({ pin = release.capturePin(), disk = release.RELEASE, platform = process.platform, arch = process.arch } = {}) {
  const lock = fs.readFileSync(path.join(RECORDER_DIR, 'package-lock.json'));
  return crypto.createHash('sha256').update(lock).update(release.captureIdentity({ pin, platform, arch })).update(release.diskIdentity({ release: disk, platform })).digest('hex');
}

/** The packages and the capture program alone: runtimes that differ only in their disk addon share it, and it is what .deps.json holds. */
export const packagesHash = () => lockHash({ disk: {} });

export function runtimesRoot(dataDir) {
  return path.join(dataDir, 'runtimes');
}

/** <key> is 1, its repairs <key>.2, <key>.3 …; 0 for another key's folder. */
function generation(name, key) {
  if (name === key) return 1;
  return name.startsWith(`${key}.`) && /^[1-9]\d*$/.test(name.slice(key.length + 1)) ? Number(name.slice(key.length + 1)) : 0;
}

/** The folders of one key that have a marker, latest repair first. */
function markedRuntimes(dataDir, key) {
  let names = [];
  try {
    names = fs.readdirSync(paths.userPath(runtimesRoot(dataDir)));
  } catch {
    // none yet
  }
  return names
    .map((name) => ({ dir: path.join(runtimesRoot(dataDir), name), n: generation(name, key) }))
    .filter(({ dir, n }) => n && fs.existsSync(paths.userPath(path.join(dir, '.installed.json'))))
    .sort((a, b) => b.n - a.n);
}

/** The runtime for a key: its latest finished repair. Only the marker counts: damage inside never selects another folder. */
export function runtimeDirFor(dataDir, hash = lockHash()) {
  const latest = markedRuntimes(dataDir, hash.slice(0, 16)).find(({ dir }) => (store.readJson(path.join(dir, '.installed.json')) || {}).lock_sha256 === hash);
  return latest ? latest.dir : path.join(runtimesRoot(dataDir), hash.slice(0, 16));
}

/** Where the installer works: <key> until it was finished once, then the next repair's folder. */
export function runtimeCandidate(dataDir, hash = lockHash()) {
  const key = hash.slice(0, 16);
  const [latest] = markedRuntimes(dataDir, key);
  return path.join(runtimesRoot(dataDir), latest ? `${key}.${latest.n + 1}` : key);
}

/** The programs a runtime needs, for this platform. */
export function runtimeFiles(dir, platform = process.platform) {
  const nm = path.join(dir, 'node_modules');
  const dist = path.join(nm, 'electron', 'dist');
  const bin = path.join(nm, 'videodb', 'bin');
  if (platform === 'darwin') {
    return { sdk: path.join(nm, 'videodb', 'package.json'), electron: path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron'), capture: path.join(bin, 'VideoDBCapture.app', 'Contents', 'MacOS', 'capture') };
  }
  if (platform === 'win32') return { sdk: path.join(nm, 'videodb', 'package.json'), electron: path.join(dist, 'electron.exe'), capture: path.join(bin, 'capture.exe') };
  return { sdk: path.join(nm, 'videodb', 'package.json'), electron: path.join(dist, 'electron'), capture: path.join(bin, 'capture') };
}

const PART_NAMES = {
  sdk: 'the VideoDB SDK is missing',
  electron: process.platform === 'win32' ? 'electron.exe is missing (an antivirus program may have removed it)' : 'the Electron app is missing',
  capture: 'the VideoDB capture program is missing',
};

/** <data>/runtimes/<key> -> <data>. */
function dataDirOfRuntime(dir) {
  const parent = path.dirname(path.resolve(dir));
  return path.basename(parent) === 'runtimes' ? path.dirname(parent) : parent;
}

/**
 * The programs a runtime folder lacks (keys of runtimeFiles). On macOS the Electron part is also there
 * when Call.md.app was built from this runtime's Electron for this data folder (Electron.app itself is
 * removed then, see buildMacApp).
 */
export function missingParts(dir, dataDir = dataDirOfRuntime(dir)) {
  return Object.entries(runtimeFiles(dir))
    .filter(([part, file]) => !fs.existsSync(paths.userPath(file)) && !(part === 'electron' && process.platform === 'darwin' && macAppState(dataDir, dir).usable))
    .map(([part]) => part);
}

export const partProblems = (parts) => parts.map((part) => PART_NAMES[part]);

/**
 * A finished runtime with the packages and capture program this version needs, whatever its disk addon: a new
 * runtime is copied from it, with nothing to download. The most complete one, then the latest. Or null.
 */
export function reusableRuntime(dataDir) {
  const want = packagesHash();
  let names = [];
  try {
    names = fs.readdirSync(paths.userPath(runtimesRoot(dataDir)));
  } catch {
    // none yet
  }
  const [best] = names
    .map((name) => path.join(runtimesRoot(dataDir), name))
    .filter((dir) => !/\.old-\d+$/.test(dir) && (store.readJson(path.join(dir, '.deps.json')) || {}).lock_sha256 === want)
    .map((dir) => ({ dir, missing: missingParts(dir, dataDir), marker: store.readJson(path.join(dir, '.installed.json')) }))
    .filter(({ missing, marker }) => marker && !missing.includes('sdk'))
    .sort((a, b) => a.missing.length - b.missing.length || Date.parse(b.marker.installed_at) - Date.parse(a.marker.installed_at));
  return best ? best.dir : null;
}

/** What is wrong with a runtime folder, in plain words; [] when it is complete. The disk addon is apart: see diskProblem. */
export function runtimeProblems(dir, hash = lockHash(), dataDir = dataDirOfRuntime(dir)) {
  const marker = store.readJson(path.join(dir, '.installed.json'));
  if (!marker) return ['not installed'];
  if (marker.lock_sha256 !== hash) return ['installed for another version'];
  return partProblems(missingParts(dir, dataDir));
}

/** The computer a program file is for ("darwin-arm64", ...), from its header, or null. */
function programKey(file) {
  let fd = null;
  try {
    fd = fs.openSync(paths.userPath(file), 'r');
    const head = Buffer.alloc(4096);
    return machineOf(head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)));
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Which disk addon a runtime needs ("darwin-arm64", ...): the one for the Electron that loads it. That is not
 * always this Node's own: under an Intel Node on Apple silicon, Electron installs itself for Apple silicon.
 */
export function diskKey(dir) {
  const { app, usable: built } = process.platform === 'darwin' ? macAppState(dataDirOfRuntime(dir), dir) : {};
  return (built && programKey(path.join(app, 'Contents', 'MacOS', 'Electron'))) || programKey(runtimeFiles(dir).electron) || `${process.platform}-${process.arch}`;
}

/** 'missing' or 'digest' when a runtime's disk addon needs a repair, else null. Reads the file, never loads it. */
export function diskProblem(dir) {
  const [platform, arch] = diskKey(dir).split('-');
  const health = diskNative.check({ runtimeDir: dir, platform, arch });
  return health === 'missing' || health === 'digest' ? health : null;
}

/**
 * The runtime this plugin version needs: { ready, dir, marker, install, missing }.
 * dir is where it is (ready) or where the installer puts it.
 */
export function runtimeState(dataDir) {
  const hash = lockHash();
  const install = store.readJson(path.join(dataDir, 'install.json'));
  const target = runtimeDirFor(dataDir, hash);
  const targetMarker = store.readJson(path.join(target, '.installed.json'));
  const missing = runtimeProblems(target, hash, dataDir);
  return { ready: missing.length === 0, dir: target, marker: targetMarker, install, missing };
}

/** Some runtime has been installed here before (so an install now is an update or a repair). */
export function anyRuntimeInstalled(dataDir) {
  try {
    return fs.readdirSync(paths.userPath(runtimesRoot(dataDir))).some((name) => fs.existsSync(paths.userPath(path.join(runtimesRoot(dataDir), name, '.installed.json'))));
  } catch {
    return false;
  }
}

/** macOS: Electron's single-instance lock for this data folder names a live process (a recorder runs, maybe without recorder.json). */
function electronInstanceAlive(dataDir) {
  try {
    const target = fs.readlinkSync(path.join(dataDir, 'electron', 'SingletonLock')); // "<host>-<pid>"
    return isAlive(Number(String(target).split('-').pop()));
  } catch {
    return false;
  }
}

/** A recorder for this data folder runs, maybe one still starting that has no recorder.json yet. */
export function recorderRunsHere(dataDir) {
  return Boolean(recorderEndpoint(dataDir)) || electronInstanceAlive(dataDir);
}

/**
 * Remove runtime folders this version does not use. Only call it while no recorder
 * runs (one could be running from them). An install still in progress is left alone,
 * and a folder still in use is kept (Windows cannot rename one, so it is never half deleted).
 * What a repair replaced stays until the recorder has come up from the repair.
 */
export function removeOldRuntimes(dataDir, keep) {
  const removed = [];
  if (recorderRunsHere(dataDir)) return removed;
  const candidates = [];
  try {
    for (const name of fs.readdirSync(paths.userPath(runtimesRoot(dataDir)))) candidates.push(path.join(runtimesRoot(dataDir), name));
  } catch {
    // none yet
  }
  const last = lastLaunch(dataDir);
  const cameUp = Boolean(last && last.up_at && last.runtime && path.resolve(last.runtime) === path.resolve(keep));
  const key = path.basename(keep).split('.')[0];
  for (const dir of candidates) {
    if (path.resolve(dir) === path.resolve(keep)) continue;
    if (!cameUp && generation(path.basename(dir), key) && fs.existsSync(paths.userPath(path.join(dir, '.installed.json')))) continue;
    if (!/\.old-\d+$/.test(dir) && !fs.existsSync(paths.userPath(path.join(dir, '.installed.json')))) {
      try {
        if (Date.now() - fs.statSync(paths.userPath(dir)).mtimeMs < 30 * 60_000) continue;
      } catch {
        continue;
      }
    }
    const aside = `${dir}.old-${process.pid}`;
    try {
      fs.renameSync(paths.userPath(dir), paths.userPath(aside));
    } catch {
      continue; // in use: next time
    }
    try {
      fs.rmSync(paths.userPath(aside), { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // the rest goes next time
    }
    removed.push(dir);
  }
  return removed;
}

// ----------------------------------------------------------------- install

const DISK_REPAIRS = 3; // by itself, for one runtime key: something keeps removing the file then

function diskRepairFile(dataDir) {
  return path.join(dataDir, 'disk-repair.json');
}

/**
 * The installed runtime works, but its disk addon is missing or damaged, and a repair may be tried now:
 * at most once an hour and three times in all, or at once with force (ensure, doctor).
 */
export function diskRepairDue(dataDir, { force = false } = {}) {
  const rt = runtimeState(dataDir);
  if (!rt.ready || !diskProblem(rt.dir)) return false;
  const last = store.readJson(diskRepairFile(dataDir));
  if (force || !last || last.lock_sha256 !== rt.marker.lock_sha256) return true;
  return !(last.tries >= DISK_REPAIRS) && !(Date.now() - Date.parse(last.at) < INSTALL_RETRY_MS);
}

export function markDiskRepair(dataDir, error = null) {
  const hash = lockHash();
  const last = store.readJson(diskRepairFile(dataDir));
  store.writeJson(diskRepairFile(dataDir), { lock_sha256: hash, tries: (last && last.lock_sha256 === hash && last.tries) + 1 || 1, ok: !error, error, at: new Date().toISOString() });
}

const INSTALL_RETRY_MS = 60 * 60 * 1000;

export function installLogFile(dataDir) {
  return paths.userPath(path.join(paths.layout(dataDir).logs, 'install.log'));
}

function installLockFile(dataDir) {
  return path.join(dataDir, 'install.lock');
}

/**
 * Update install.json. A failure is kept as last_failure while the next try runs,
 * and failures counts the tries that failed in a row.
 */
export function writeInstallStatus(dataDir, patch) {
  const file = path.join(dataDir, 'install.json');
  const prev = store.readJson(file) || {};
  const next = { at: new Date().toISOString(), lock_sha256: lockHash(), ...patch };
  if (patch.status !== 'ready') {
    if (prev.status === 'failed' && patch.status !== 'failed') next.last_failure = { error: prev.error, hint: prev.hint, step: prev.step, at: prev.at };
    else if (prev.last_failure && !next.last_failure) next.last_failure = prev.last_failure;
  }
  next.failures = patch.status === 'failed' ? (prev.failures || 0) + 1 : patch.status === 'ready' ? 0 : prev.failures || 0;
  store.writeJson(file, next);
  return next;
}

/** An installer is at work (it holds install.lock, or was started a moment ago). */
export function installerRunning(dataDir) {
  if (lockHeld(installLockFile(dataDir))) return true;
  const s = store.readJson(path.join(dataDir, 'install.json'));
  return Boolean(s && s.status === 'installing' && s.step === 'starting' && Date.now() - Date.parse(s.at) < 2 * 60_000);
}

/**
 * install.json, read for people: { status, step, error, hint, detail, running,
 * failed, retryDue, retryAt, log }. A failure is retried after an hour, or at
 * once with ensure or doctor; an update of the plugin retries at once too.
 */
export function installStatus(dataDir) {
  const s = store.readJson(path.join(dataDir, 'install.json')) || {};
  const running = installerRunning(dataDir);
  const current = !s.lock_sha256 || s.lock_sha256 === lockHash();
  const failed = s.status === 'failed' && current && !running;
  const failedAt = Date.parse(s.at);
  const retryAt = failed && Number.isFinite(failedAt) ? failedAt + INSTALL_RETRY_MS : null;
  return {
    ...s,
    running,
    failed,
    retryDue: !retryAt || Date.now() >= retryAt,
    retryAt: retryAt ? new Date(retryAt).toISOString() : null,
    log: installLogFile(dataDir),
  };
}

/** The environment for the installer and npm: the user's own (proxies, npm settings, certificates). */
export function installEnv(env = process.env) {
  const out = { ...env };
  delete out.ELECTRON_RUN_AS_NODE;
  delete out.ELECTRON_NO_ATTACH_CONSOLE;
  const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some((k) => usable(env[k]));
  // Electron's downloader uses a proxy only when asked to.
  if (proxy && !env.ELECTRON_GET_USE_PROXY) out.ELECTRON_GET_USE_PROXY = '1';
  return out;
}

/**
 * Variables a session could set (a project's .claude/settings.json "env") that would
 * send the recorder's credentials, audio or files elsewhere, or run code inside it.
 * Only a developer (CALL_MD_DEV=1) passes them through.
 */
const DEV_ONLY_ENV = new Set([
  'VIDEO_DB_BASE_URL',
  'CALL_MD_AUTH_ISSUER',
  'CALL_MD_AUTH_RESOURCE',
  'CALL_MD_SERVERS_FILE', // a file that names other VideoDB servers
  'CALL_MD_MEETINGS_DIR', // new transcripts, and the old meetings as they move, into a project folder
  'CALL_MD_APPS_DIR',
  'CALL_MD_QA_PLATFORM', // the app check's stand-in Mac: a recording start and the window picker on Linux
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_V8_COVERAGE',
  'ELECTRON_OVERRIDE_DIST_PATH',
  'ELECTRON_NO_ASAR',
  'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_LOG_FILE',
  'ELECTRON_DEBUG_NOTIFICATIONS',
]);

/** The recorder's environment. (macOS opens the app through LaunchServices, which passes none of the caller's.) */
export function recorderEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    const name = key.toUpperCase(); // Windows names are not case-sensitive
    if (name === 'ELECTRON_RUN_AS_NODE' || name === 'ELECTRON_NO_ATTACH_CONSOLE') delete out[key];
    else if (env.CALL_MD_DEV !== '1' && DEV_ONLY_ENV.has(name)) delete out[key];
  }
  return out;
}

function spawnWorker(dataDir, extra = []) {
  try {
    const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'install-runtime.mjs'), '--data', dataDir, ...extra], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: installEnv(),
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the installer in the background; it opens the recorder when done (unless
 * the user quit it). After a failure it waits an hour unless force is set.
 * Returns false when nothing was started.
 */
export function spawnInstaller(dataDir, { force = false } = {}) {
  if (installerRunning(dataDir)) return false;
  if (!force && !installStatus(dataDir).retryDue) return false;
  try {
    store.ensureDir(dataDir);
    writeInstallStatus(dataDir, { status: 'installing', step: 'starting' });
  } catch {
    // the installer reports what is wrong
  }
  return spawnWorker(dataDir, force ? ['--force'] : []);
}

/**
 * In the background: install if needed, open the recorder if it is not running
 * (unless the user quit it), or restart an older one on this version once it is
 * idle, waiting while a meeting is recorded or saved.
 */
export function spawnEnsure(dataDir) {
  return spawnWorker(dataDir, []);
}

// ------------------------------------------------------- the standalone app
//
// Call.md also comes as an app of its own: Call.md's installer puts Call.md.app in ~/Applications
// with the recorder inside it (recorder/boot/standalone.js is its starter, and
// scripts/build-standalone.mjs builds it). Its callmd.json says { standalone: true }. While that
// app is installed the plugin installs nothing and builds nothing: it uses the app, and the app's
// data folder, so the app, the CLI, the tools and every session share one recorder, one sign-in
// and one set of settings. The installer updates the app, not a plugin update, so the app's
// version can differ from the plugin's: a recorder is never restarted over that.

/** How people install the standalone app, and update it. */
// Until 2.0 replaces Call.md 1.1.0 at artifacts.videodb.io/call.md, it is published beside it.
export const DOWNLOAD_PAGE = 'https://github.com/video-db/call.md#download';
export const UPDATE_HOW = `open Call.md's Settings, About, and click Check for Updates, or download it from ${DOWNLOAD_PAGE}`;
export const REINSTALL_HINT = `To install Call.md again, download it from ${DOWNLOAD_PAGE}`;

/**
 * The standalone Call.md app, when it is the one installed: { app, version, dataDir }, else null.
 * macOS only for now. CALL_MD_PLUGIN_RECORDER=1 with CALL_MD_DEV=1 keeps the plugin's own
 * recorder beside an installed app (development).
 */
export function standaloneApp(env = process.env) {
  if (process.platform !== 'darwin') return null;
  if (env.CALL_MD_DEV === '1' && env.CALL_MD_PLUGIN_RECORDER === '1') return null;
  const { app } = appPaths('', env);
  const config = bootConfig(app, env);
  if (!config || config.standalone !== true) return null;
  return { app, version: typeof config.version === 'string' && config.version ? config.version : null, dataDir: paths.realFolder(paths.standaloneDataDir(env)) };
}

/** The standalone app is older than this plugin: a newer command may get "cannot do this yet" from it. */
export function standaloneBehind(standalone, runningVersion = null) {
  const version = runningVersion || (standalone && standalone.version);
  return Boolean(version) && versionLess(version, PLUGIN_VERSION) ? version : null;
}

// --------------------------------------------------------------- macOS app
//
// ~/Applications/Call.md.app: a copy of Electron.app named Call.md, so Spotlight, Launchpad,
// Finder, the permission prompts and Activity Monitor show Call.md, and tools that look for apps
// can find it. There is one per user. Its starter (Contents/Resources/app/boot.js) reads the data
// folder from callmd.json beside it, which is written before the app is signed.
// <data>/app.json says which app was built, from which Electron, and whether the last build failed.
// CALL_MD_APPS_DIR builds it in another folder: the tests do, and never touch ~/Applications.

/** The recorder's name on macOS: Spotlight, permission prompts, notifications and Activity Monitor show it. */
export const MAC_APP_NAME = 'Call.md';
/** Call.md 1.1.0's identifier since 2.0.6, so 2.0 replaces 1.1.0 as its update (2.0.0 to 2.0.5: io.videodb.callmd.recorder). */
export const MAC_BUNDLE_ID = 'com.videodb.call-md';
/** 2.0.0 to 2.0.5's identifier: an app built with it still has a fixed identity. */
export const EARLIER_MAC_BUNDLE_ID = 'io.videodb.callmd.recorder';
/** Why the app asks for Screen & System Audio Recording, in its Info.plist. */
export const SCREEN_CAPTURE_USAGE = WINDOW_RECORDING
  ? 'Call.md uses this to record computer audio and your main display, unless you choose a window or audio only.'
  : 'Call.md uses this to record computer audio. It does not record your screen.';
// 1: "Call.md.app"; 2: call-md.app; 3: with the starter inside; 4: the starter checks what it
// starts, and other programs cannot run code as the app (fuses); 5: Call.md.app in ~/Applications,
// with the data folder written inside it; 6: signed with a fixed identity (the bundle identifier),
// so macOS keeps its permissions and the keychain its answers across builds
export const BRAND_VERSION = 7;
/** The app's designated requirement: what macOS checks a later build against before it keeps a permission. */
export const APP_IDENTITY_REQUIREMENT = `=designated => identifier "${MAC_BUNDLE_ID}"`;
/** The starter's settings inside the app, beside boot.js. */
export const BOOT_CONFIG = 'callmd.json';

/** ~/Applications, or CALL_MD_APPS_DIR with CALL_MD_DEV=1 or in a test run. Under node --test without it: a folder in the temp folder, never the real one. */
export function appsDir(env = process.env) {
  // Honoured only for developers and tests: a project's settings must not move the app into its folder.
  const override = usable(env.CALL_MD_APPS_DIR) && (paths.isTestRun(env) || env.CALL_MD_DEV === '1');
  return paths.userPath(override ? path.resolve(env.CALL_MD_APPS_DIR) : path.join(paths.userHome(env), 'Applications'), env);
}

/** Where the recorder's app files are. The one place these paths are spelled out. */
export function appPaths(runtime, env = process.env) {
  return {
    app: paths.userPath(path.join(appsDir(env), `${MAC_APP_NAME}.app`), env),
    electronApp: path.join(runtime, 'node_modules', 'electron', 'dist', 'Electron.app'),
    electronExe: path.join(runtime, 'node_modules', 'electron', 'dist', 'electron.exe'),
  };
}

function appStateFile(dataDir) {
  return path.join(dataDir, 'app.json');
}

/** The Electron version a runtime carries, from its package (still there when Electron.app was removed). */
export function runtimeElectron(runtime) {
  const pkg = runtime ? store.readJson(path.join(runtime, 'node_modules', 'electron', 'package.json')) : null;
  return (pkg && typeof pkg.version === 'string' && pkg.version) || null;
}

/** The starter's settings in an app ({ data_dir }), or null. */
export function bootConfig(app, env = process.env) {
  return store.readJson(paths.userPath(path.join(app, 'Contents', 'Resources', 'app', BOOT_CONFIG), env));
}

const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1');
/** Electron fuses (wire format 1) that would let another program run its own code as this app. */
export const NODE_FUSES = { RunAsNode: 0, EnableNodeOptionsEnvironmentVariable: 2, EnableNodeCliInspectArguments: 3 };

/** The Electron binary that carries the fuses inside a macOS app. */
export function fuseBinary(app) {
  const framework = path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework');
  for (const p of [path.join(framework, 'Electron Framework'), path.join(framework, 'Versions', 'A', 'Electron Framework')]) {
    try {
      return fs.realpathSync(paths.userPath(p));
    } catch {
      // try the next
    }
  }
  throw new Error('the Electron framework is missing from the app');
}

/** Each fuse wire in a binary, as a string of 0 (off), 1 (on) and r (removed). */
export function readFuses(binary) {
  const buf = fs.readFileSync(paths.userPath(binary));
  const wires = [];
  for (let i = buf.indexOf(FUSE_SENTINEL); i >= 0; i = buf.indexOf(FUSE_SENTINEL, i + 1)) {
    const at = i + FUSE_SENTINEL.length;
    wires.push({ at, version: buf[at], wire: buf.subarray(at + 2, at + 2 + buf[at + 1]).toString('latin1') });
  }
  return wires;
}

/**
 * Turn off RunAsNode, NODE_OPTIONS and --inspect in an Electron binary (before
 * it is signed), the way @electron/fuses does: the bytes after Electron's fuse
 * sentinel. Returns the wires as they are now.
 */
export function disableNodeFuses(binary) {
  const wires = readFuses(binary);
  if (!wires.length) throw new Error('no Electron fuses found');
  const fd = fs.openSync(paths.userPath(binary), 'r+');
  try {
    for (const { at, version, wire } of wires) {
      if (version !== 1) throw new Error(`unknown Electron fuse format ${version}`);
      for (const index of Object.values(NODE_FUSES)) {
        if (wire[index] === '1') fs.writeSync(fd, Buffer.from('0', 'latin1'), 0, 1, at + 2 + index);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  const after = readFuses(binary);
  for (const { wire } of after) for (const index of Object.values(NODE_FUSES)) if (wire[index] === '1') throw new Error('a fuse did not turn off');
  return after.map((w) => w.wire);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readAppState(dataDir) {
  const s = store.readJson(appStateFile(dataDir));
  return s && typeof s === 'object' ? s : {};
}

function writeAppState(dataDir, patch) {
  try {
    store.writeJson(appStateFile(dataDir), { ...readAppState(dataDir), ...patch });
  } catch {
    // only used to decide when to build again, and for the doctor
  }
}

/**
 * The macOS app as built for this data folder: { app, exists, ours, owner, usable, current,
 * failed, error, ... }. ours: its starter names this data folder (owner is the one it names).
 * usable: it runs this data folder's recorder on this runtime's Electron, an older build too.
 * current: usable and of this BRAND_VERSION. failed: the last build of this BRAND_VERSION failed.
 */
export function macAppState(dataDir, runtime = null, env = process.env) {
  const { app } = appPaths(runtime || dataDir, env);
  const s = readAppState(dataDir);
  const built = s.built && typeof s.built === 'object' ? s.built : null;
  const failure = s.failure && typeof s.failure === 'object' ? s.failure : null;
  const exists = fs.existsSync(paths.userPath(path.join(app, 'Contents', 'Info.plist')));
  const config = exists ? bootConfig(app) : null;
  const owner = config && typeof config.data_dir === 'string' ? config.data_dir : null;
  const ours = sameFolder(owner, dataDir);
  const want = runtimeElectron(runtime);
  const usable = Boolean(built && exists && ours && built.app === app && (!want || built.electron === want));
  return {
    app,
    exists,
    ours,
    owner,
    usable,
    current: usable && built.version === BRAND_VERSION,
    failed: Boolean(failure && failure.version === BRAND_VERSION),
    error: (failure && failure.error) || null,
    hint: (failure && failure.hint) || null,
    blocked: (failure && failure.blocked) || null,
    failedVersion: (failure && failure.plugin_version) || null,
    electron: (built && built.electron) || null,
    fuses: (built && built.fuses) || null,
    builtAt: (built && built.at) || null,
    pluginVersion: (built && built.plugin_version) || null,
    brand: built ? Number(built.version) || 0 : 0,
  };
}

/** A recorder runs from the app: this data folder's, or that of the data folder the app was built for. */
function macAppInUse(dataDir, owner) {
  if (recorderRunsHere(dataDir)) return true;
  return Boolean(owner) && !sameFolder(owner, dataDir) && fs.existsSync(paths.userPath(owner)) && recorderRunsHere(owner);
}

const BUILD_PREFIX = `.${MAC_APP_NAME}-build-`;

/**
 * Builds a process that is gone left behind in the Applications folder (stopped during ditto or
 * codesign, or a power cut). One that died between the two renames of the swap left no app in
 * place: its old.app goes back first. Then the leftover is removed. Call it under app.lock.
 */
function recoverBuilds(apps, app, log) {
  let names = [];
  try {
    names = fs.readdirSync(paths.userPath(apps));
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(BUILD_PREFIX)) continue;
    const pid = Number(name.slice(BUILD_PREFIX.length));
    const dir = path.join(apps, name);
    let mtime = 0;
    try {
      mtime = fs.statSync(paths.userPath(dir)).mtimeMs;
    } catch {
      continue;
    }
    // This process is starting a build under app.lock, so a folder with its own pid is a leftover too.
    if (pid !== process.pid && isAlive(pid) && !fromBeforeBoot(mtime)) continue; // still at work
    const old = path.join(dir, 'old.app');
    if (!fs.existsSync(paths.userPath(path.join(app, 'Contents', 'Info.plist'))) && fs.existsSync(paths.userPath(path.join(old, 'Contents', 'Info.plist')))) {
      try {
        if (fs.existsSync(paths.userPath(app))) fs.rmSync(paths.userPath(app), { recursive: true, force: true }); // a broken remnant, never a working app
        fs.renameSync(paths.userPath(old), paths.userPath(app));
        log(`put back ${app} from a build that did not finish`);
      } catch (error) {
        log(`could not put back ${app} from ${dir}: ${error.message}`);
        continue; // old.app stays where it is, for the next try
      }
    }
    try {
      fs.rmSync(paths.userPath(dir), { recursive: true, force: true, maxRetries: 3 });
      log(`removed ${dir}, left by a build that did not finish`);
    } catch (error) {
      log(`could not remove ${dir}: ${error.message}`);
    }
  }
}

/** What the user reads when macOS App Management refused to let Call.md replace its app. */
export const APP_MANAGEMENT_ERROR = 'macOS App Management did not let Call.md update its app in Applications';
export const APP_MANAGEMENT_HINT =
  'Call.md keeps working meanwhile. To allow the update, open System Settings, then Privacy & Security, then App Management, and turn on the app you run Claude Code in (Terminal, for example). Then ask Claude to run the Call.md doctor.';

/**
 * Build ~/Applications/Call.md.app for this data folder, from the runtime's Electron.app or,
 * once that was removed, from the app itself when it was built from the same Electron. Ad-hoc
 * signed, the same posture as the VideoDB desktop apps. It is built in a hidden folder beside
 * the target and swapped in with a rename, so there is never a half-built app, and only while no
 * recorder runs from it (its helper apps start from it by path). Afterwards Electron.app goes from
 * the runtime, so one copy of it stays on disk.
 * The result, or the error, goes to app.json. Returns { ok, app, error?, busy? }; busy: a recorder
 * runs from the app, so it is built after that one quits.
 */
export function buildMacApp(dataDir, runtime, { log = () => {}, env = process.env } = {}) {
  const { app, electronApp } = appPaths(runtime, env);
  const lockFile = path.join(dataDir, 'app.lock');
  const lock = acquireLock(lockFile, { staleMs: 10 * 60_000 });
  if (!lock) {
    // another process is building it: wait for that one
    const until = Date.now() + 3 * 60_000;
    while (Date.now() < until && lockHeld(lockFile, 10 * 60_000)) sleepSync(500);
    const s = macAppState(dataDir, runtime, env);
    return s.current ? { ok: true, app } : { ok: false, app, error: s.error || 'another build of the app did not finish' };
  }
  const apps = path.dirname(app);
  const work = path.join(apps, `${BUILD_PREFIX}${process.pid}`);
  const old = path.join(work, 'old.app');
  let swapped = false;
  const run = (cmd, args) => {
    log(`$ ${cmd} ${args.join(' ')}`);
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5 * 60 * 1000 });
    if (r.error) throw new Error(`${cmd} could not run: ${r.error.code || r.error.message}`);
    if (r.status !== 0) throw new Error(`${cmd} exited with code ${r.status}: ${(r.stderr || '').trim().slice(-300)}`);
  };
  const busy = { ok: false, busy: true, app, error: 'Call.md is running, so its app is built once it quits' };
  try {
    recoverBuilds(apps, app, log);
    const before = macAppState(dataDir, runtime, env);
    if (before.current) return { ok: true, app }; // built by another process a moment ago
    if (macAppInUse(dataDir, before.owner)) return busy;
    const electron = runtimeElectron(runtime);
    const fromRuntime = fs.existsSync(paths.userPath(path.join(electronApp, 'Contents', 'Info.plist')));
    const source = fromRuntime ? electronApp : before.exists && before.ours && electron && before.electron === electron ? app : null;
    if (!source) throw new Error('Electron.app is missing from the runtime');
    fs.mkdirSync(paths.userPath(apps), { recursive: true });
    // An old.app still here is a working app recoverBuilds could not put back: never deleted, the build waits for the next try.
    if (fs.existsSync(paths.userPath(old))) throw new Error(`the earlier app is still in ${work} and could not be put back`);
    fs.rmSync(paths.userPath(work), { recursive: true, force: true });
    fs.mkdirSync(paths.userPath(work), { recursive: true });
    const next = path.join(work, `${MAC_APP_NAME}.app`);
    run('ditto', ['--noqtn', source, paths.userPath(next)]);
    // The starter: Electron runs Resources/app instead of its demo window, so the app starts the
    // recorder even when macOS opens it without arguments (Quit & Reopen, Finder, Spotlight).
    // Keep its bytes stable: the same files sign to the same identity, so macOS keeps its permissions.
    const appDir = path.join(next, 'Contents', 'Resources', 'app');
    fs.rmSync(paths.userPath(appDir), { recursive: true, force: true });
    fs.mkdirSync(paths.userPath(appDir), { recursive: true });
    fs.writeFileSync(paths.userPath(path.join(appDir, 'package.json')), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version: '1.0.0', private: true, main: 'boot.js' }, null, 2)}\n`);
    fs.copyFileSync(path.join(RECORDER_DIR, 'boot', 'boot.js'), paths.userPath(path.join(appDir, 'boot.js')));
    fs.copyFileSync(path.join(RECORDER_DIR, 'lib', 'paths.js'), paths.userPath(path.join(appDir, 'paths.js')));
    // Where the app is no longer says where the data folder is, so the starter reads it from here.
    fs.writeFileSync(paths.userPath(path.join(appDir, BOOT_CONFIG)), `${JSON.stringify({ data_dir: path.resolve(dataDir) }, null, 2)}\n`);
    const plist = path.join(next, 'Contents', 'Info.plist');
    const set = (key, type, value) => run('plutil', ['-replace', key, `-${type}`, value, paths.userPath(plist)]);
    set('CFBundleName', 'string', MAC_APP_NAME);
    set('CFBundleDisplayName', 'string', MAC_APP_NAME);
    set('CFBundleIdentifier', 'string', MAC_BUNDLE_ID);
    set('NSMicrophoneUsageDescription', 'string', 'Call.md records your side of the meeting.');
    set('NSAudioCaptureUsageDescription', 'string', 'Call.md records the other side of the meeting.');
    set('NSScreenCaptureUsageDescription', 'string', SCREEN_CAPTURE_USAGE);
    let fuses;
    try {
      fuses = disableNodeFuses(fuseBinary(next));
      log(`fuses: ${fuses.join(', ')}`);
    } catch (error) {
      // the app still works; doctor shows that the fuses are on
      fuses = `not set: ${error.message}`;
      log(`fuses ${fuses}`);
    }
    try {
      run('xattr', ['-cr', paths.userPath(next)]); // quarantine and Finder data a host app may have added; codesign refuses some
    } catch (error) {
      log(`xattr: ${error.message}`);
    }
    run('codesign', ['--force', '--deep', '--sign', '-', paths.userPath(next)]);
    // The app's identity, which macOS keeps its permissions for and the keychain its "Always
    // Allow": ad-hoc signing's own is a fingerprint of the exact bytes, which every build changes,
    // so each one made macOS ask for everything again. The bundle identifier does not change.
    // The helpers inside keep the signatures from the pass above; this pass signs only the app.
    run('codesign', ['--force', '--sign', '-', '--requirements', APP_IDENTITY_REQUIREMENT, paths.userPath(next)]);
    // The signature, and that the app satisfies its own identity: one that did not would be
    // refused by macOS at every permission check, so the build fails and the earlier app stays.
    run('codesign', ['--verify', next]);
    if (macAppInUse(dataDir, before.owner)) return busy; // opened from Spotlight meanwhile
    // The swap. macOS App Management may refuse to let this process replace an app (EPERM):
    // then the app in place is untouched, and the user is told what to allow.
    const refused = (error) => (process.platform === 'darwin' && ['EPERM', 'EACCES'].includes(error && error.code) ? Object.assign(new Error(APP_MANAGEMENT_ERROR), { hint: APP_MANAGEMENT_HINT, blocked: 'app_management', cause: error }) : error);
    if (fs.existsSync(paths.userPath(app))) {
      try {
        fs.renameSync(paths.userPath(app), paths.userPath(old));
      } catch (error) {
        throw refused(error);
      }
    }
    try {
      fs.renameSync(paths.userPath(next), paths.userPath(app));
    } catch (error) {
      try {
        if (fs.existsSync(paths.userPath(old))) fs.renameSync(paths.userPath(old), paths.userPath(app));
      } catch (rollbackError) {
        if (!paths.isTestRun()) throw rollbackError;
        // Keep the swap error. The next build can recover old.app.
      }
      throw refused(error);
    }
    swapped = true;
    // Recorded at once, so nothing that fails from here on can make the new app count as a failed build.
    writeAppState(dataDir, {
      built: { app, version: BRAND_VERSION, electron, plugin_version: PLUGIN_VERSION, fuses, at: new Date().toISOString() },
      failure: null,
    });
    if (fromRuntime) {
      // Call.md.app is now the one copy of Electron.app on disk. A later build starts from the app
      // itself, or the installer puts Electron.app back from Electron's download cache.
      try {
        fs.rmSync(paths.userPath(electronApp), { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        log(`could not remove Electron.app from the runtime: ${error.message}`);
      }
    }
    log(`built ${app}`);
    return { ok: true, app };
  } catch (error) {
    log(`building ${app} failed: ${error.message}${error.cause ? ` (${error.cause.message})` : ''}`);
    if (swapped) return { ok: true, app }; // the new app is in place and recorded; only the tidying failed
    writeAppState(dataDir, {
      failure: { version: BRAND_VERSION, plugin_version: PLUGIN_VERSION, error: error.message, ...(error.hint ? { hint: error.hint, blocked: error.blocked } : {}), at: new Date().toISOString() },
    });
    return { ok: false, app, error: error.message, ...(error.hint ? { hint: error.hint } : {}) };
  } finally {
    // old.app is deleted only after a swap that worked. If it could not be put back, the build
    // folder stays, and the next build (recoverBuilds) puts it in place.
    try {
      if (swapped || !fs.existsSync(paths.userPath(old))) fs.rmSync(paths.userPath(work), { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      log(`could not remove ${work}: ${error.message}`);
    }
    lock.release();
  }
}

/**
 * The identity macOS sees in the app's signature, from codesign: { fixed, fingerprint, requirement,
 * error }. fixed: the bundle identifier (builds since BRAND_VERSION 6), so macOS keeps its
 * permissions across updates; fingerprint: ad-hoc signing's own (a hash of one build's bytes),
 * which every update changed.
 */
export function appIdentity(app) {
  const r = spawnSync('codesign', ['-dr', '-', app], { encoding: 'utf8', timeout: 15_000 });
  if (r.error) return { fixed: false, fingerprint: false, requirement: null, error: `codesign could not run: ${r.error.code || r.error.message}` };
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  const line = text.split('\n').find((l) => /^designated\s*=>/.test(l.trim()));
  if (r.status !== 0 || !line) return { fixed: false, fingerprint: false, requirement: null, error: (r.stderr || '').trim().slice(-200) || 'codesign did not show a designated requirement' };
  const requirement = line.trim().replace(/^designated\s*=>\s*/, '');
  const fingerprint = /\bcdhash\b/.test(requirement);
  const fixed = !fingerprint && [MAC_BUNDLE_ID, EARLIER_MAC_BUNDLE_ID].some((id) => requirement.includes(`identifier "${id}"`));
  return { fixed, fingerprint, requirement, error: null };
}

/** The doctor's retry: forget a failed build, so the next start tries again. */
export function forgetMacAppFailure(dataDir) {
  if (readAppState(dataDir).failure) writeAppState(dataDir, { failure: null });
}

/**
 * The app to open for this runtime: Call.md.app, built on first use after an install, an Electron
 * update or a BRAND_VERSION change. A build that failed for this plugin version is not tried again
 * until the next version (or the doctor); an older build of Call.md.app opens instead, else plain
 * Electron.app. Returns { app, branded, error? }, with app null when there is nothing to open.
 */
export function macApp(dataDir, runtime, { log = () => {}, env = process.env } = {}) {
  const { app, electronApp } = appPaths(runtime, env);
  const fallback = (error) => {
    if (macAppState(dataDir, runtime, env).usable) return { app, branded: true, error };
    if (fs.existsSync(paths.userPath(path.join(electronApp, 'Contents', 'Info.plist')))) return { app: electronApp, branded: false, error };
    return { app: null, branded: false, error: error || 'Electron.app is missing from the runtime' };
  };
  const state = macAppState(dataDir, runtime, env);
  if (state.current) return { app, branded: true };
  if (state.failed && state.failedVersion === PLUGIN_VERSION) return fallback(state.error);
  const built = buildMacApp(dataDir, runtime, { log, env });
  if (built.ok) return { app, branded: true };
  return fallback(built.error);
}

/** The one line, once per refusal, when macOS App Management kept Call.md from replacing its app. null when there is nothing to say. */
export function appBlockedNotice(dataDir) {
  if (process.platform !== 'darwin') return null;
  const s = readAppState(dataDir);
  const f = s.failure && typeof s.failure === 'object' ? s.failure : null;
  if (!f || f.blocked !== 'app_management' || f.version !== BRAND_VERSION || s.told_blocked_at === f.at) return null;
  writeAppState(dataDir, { told_blocked_at: f.at });
  return `${APP_MANAGEMENT_ERROR}. ${APP_MANAGEMENT_HINT}`;
}

/** After a repair: launch.json names the repaired folder, for the next start by macOS or a restart on Windows. */
export function repointLaunch(dataDir, runtime) {
  const file = path.join(dataDir, 'launch.json');
  const pointer = store.readJson(file);
  if (!pointer || typeof pointer.runtime !== 'string' || path.dirname(path.resolve(pointer.runtime)) !== path.dirname(path.resolve(runtime))) return;
  if (!generation(path.basename(pointer.runtime), path.basename(runtime).split('.')[0])) return;
  try {
    store.writeJson(file, { ...pointer, runtime });
  } catch {
    // the next start by the plugin writes it
  }
}

/** Where the recorder and its runtime are, for the starter inside the macOS app (see recorder/boot/boot.js). */
export function writeLaunchPointer(dataDir, runtime = null) {
  try {
    store.writeJson(path.join(dataDir, 'launch.json'), { main: path.join(RECORDER_DIR, 'main.js'), version: PLUGIN_VERSION, ...(runtime ? { runtime } : {}), at: new Date().toISOString() });
  } catch {
    // the recorder writes it again when it starts
  }
}

function spawnApp(exe, args, env) {
  const name = path.basename(exe);
  const problem = (error) => {
    if (error.code === 'ENOENT') return `${name} is missing (an antivirus program may have removed it)`;
    if (['EACCES', 'EPERM', 'UNKNOWN'].includes(error.code)) return `the system did not let ${name} start (an antivirus program or a company policy may block it)`;
    return `${name} could not start (${error.code || error.message})`;
  };
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { detached: true, stdio: 'ignore', env });
    } catch (error) {
      resolve({ ok: false, error: problem(error) });
      return;
    }
    child.once('error', (error) => resolve({ ok: false, error: problem(error) }));
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true, pid: child.pid });
    });
  });
}

/**
 * Open the recorder detached so it outlives the Claude session.
 * Returns { ok, error?, app? }.
 */
export async function launchRecorder(dataDir, { log = () => {} } = {}) {
  const rt = runtimeState(dataDir);
  if (!rt.ready) return { ok: false, error: `the recorder is not installed (${rt.missing.join(', ')})` };
  const main = path.join(RECORDER_DIR, 'main.js');
  const args = [main, `--data-dir=${dataDir}`, `--runtime=${rt.dir}`];
  writeLaunchPointer(dataDir, rt.dir);
  if (process.platform === 'darwin') {
    const { app, branded, error } = macApp(dataDir, rt.dir, { log });
    if (!app) return { ok: false, app: null, error: `the Call.md app could not be built (${error})` };
    // Through LaunchServices, so macOS treats the recorder as its own app for permissions. Always by
    // its full path, never by name: VideoDB's separate desktop app is also called call.md.
    const r = spawnSync('open', ['-g', '-n', '-a', app, '--args', ...args], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 60_000 });
    if (r.error) return { ok: false, app, error: `open could not run (${r.error.code || r.error.message})` };
    if (r.status !== 0) return { ok: false, app, error: `macOS could not open ${path.basename(app)}: ${(r.stderr || '').trim().slice(-200) || `exit code ${r.status}`}` };
    return { ok: true, app, branded, brandError: error || null };
  }
  if (process.platform === 'win32') {
    const { electronExe } = appPaths(rt.dir);
    // No windowsHide: it can keep a GUI app's first window from showing.
    return { ...(await spawnApp(electronExe, args, recorderEnv())), app: electronExe };
  }
  return { ok: false, error: `recording is not available on ${process.platform}-${process.arch}` };
}

/**
 * Copy a folder of plain files, one by one, and look for them at the target afterwards. Not fs.cpSync: on Windows
 * with Node 22, letters outside English in the target's path send the files to another folder with no error, and
 * in the source's path they end the process.
 */
export function copyFolder(from, to) {
  fs.mkdirSync(paths.userPath(to), { recursive: true });
  const entries = fs.readdirSync(from, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory()) copyFolder(path.join(from, e.name), path.join(to, e.name));
    else fs.copyFileSync(path.join(from, e.name), paths.userPath(path.join(to, e.name)));
  }
  const there = new Set(fs.readdirSync(paths.userPath(to)));
  for (const e of entries) {
    const whole = there.has(e.name) && (e.isDirectory() || fs.statSync(paths.userPath(path.join(to, e.name))).size === fs.statSync(path.join(from, e.name)).size);
    if (!whole) throw new Error(`${e.name} was copied, but it is missing or incomplete in ${to}`);
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ------------------------------------------------------ start and update

const LAUNCH_WAIT_MS = 20_000;
const FIRST_LAUNCH_WAIT_MS = 60_000;
const RECENT_LAUNCH_MS = 2 * 60_000;

export const INSTALLING_MESSAGE = 'Call.md is installing its recorder (a few minutes the first time). Try again in a minute.';
export const STARTING_MESSAGE = 'Call.md is still starting (the first start after an install or update can take a minute). Try again in a minute.';
export const QUIT_MESSAGE = 'Call.md is not running because it was quit from its menu. Start a recording, or run the ensure command, to open it again.';

function launchLockFile(dataDir) {
  return path.join(dataDir, 'launch.lock');
}

function launchStateFile(dataDir) {
  return path.join(dataDir, 'launch-state.json');
}

/** The last time the recorder was opened: { ok, error, app, at }, or null. */
export function lastLaunch(dataDir) {
  return store.readJson(launchStateFile(dataDir));
}

function markLaunch(dataDir, result) {
  try {
    store.writeJson(launchStateFile(dataDir), { ok: Boolean(result.ok), error: result.error || null, app: result.app || null, runtime: result.runtime || null, branded: result.branded, brand_error: result.brandError || null, at: new Date().toISOString() });
  } catch {
    // only used for messages
  }
}

/** The recorder was seen running after the last launch (it may have quit since). */
function markUp(dataDir) {
  const l = lastLaunch(dataDir);
  if (!l || l.up_at) return;
  try {
    store.writeJson(launchStateFile(dataDir), { ...l, up_at: new Date().toISOString() });
  } catch {
    // only used to tell a start in progress from one that is over
  }
}

/** A launch in the last two minutes whose recorder has not come up yet: wait for it instead of opening another. */
function launchPending(dataDir) {
  const l = lastLaunch(dataDir);
  return Boolean(l && l.ok && !l.up_at && Date.now() - Date.parse(l.at) < RECENT_LAUNCH_MS);
}

/** The first start of a fresh install or a rebuilt app takes longer (macOS checks a new app first). */
function firstStart(dataDir, runtime) {
  if (!fs.existsSync(paths.layout(dataDir).state)) return true;
  const built = Date.parse(macAppState(dataDir, runtime).builtAt);
  return process.platform === 'darwin' && Number.isFinite(built) && Date.now() - built < 15 * 60_000;
}

function failInstallMessage(inst) {
  return `The recorder could not be installed: ${inst.error || 'unknown error'}.${inst.hint ? ` ${inst.hint}.` : ''} Run the doctor command to try again now.`;
}

/**
 * Open the recorder (its runtime is ready and none runs) and wait for it.
 * One process opens it at a time; the others wait for that one.
 * Returns { state: running | starting | failed, endpoint?, message? }.
 */
export async function startRecorder(dataDir, { waitMs, log = () => {} } = {}) {
  const rt = runtimeState(dataDir);
  if (!rt.ready) return { state: 'failed', message: `The recorder is not installed (${rt.missing.join(', ')}). Run the doctor command.` };
  const lock = acquireLock(launchLockFile(dataDir), { staleMs: RECENT_LAUNCH_MS });
  if (lock) {
    try {
      const live = await liveRecorder(dataDir);
      if (live) {
        markUp(dataDir);
        return { state: 'running', endpoint: live.endpoint, status: live.status };
      }
      if (!launchPending(dataDir)) {
        removeOldRuntimes(dataDir, rt.dir);
        const launched = await launchRecorder(dataDir, { log });
        markLaunch(dataDir, { ...launched, runtime: rt.dir });
        if (!launched.ok) return { state: 'failed', message: `Could not open the recorder: ${launched.error}. Run the doctor command for details.` };
      }
    } finally {
      lock.release();
    }
  }
  const until = Date.now() + (waitMs ?? (firstStart(dataDir, rt.dir) ? FIRST_LAUNCH_WAIT_MS : LAUNCH_WAIT_MS));
  while (Date.now() < until) {
    await sleep(500);
    const live = await liveRecorder(dataDir, { timeoutMs: 2000 });
    if (live) {
      markUp(dataDir);
      return { state: 'running', endpoint: live.endpoint, status: live.status };
    }
  }
  if (launchPending(dataDir)) return { state: 'starting', message: STARTING_MESSAGE };
  return { state: 'failed', message: 'The recorder did not start. Run the doctor command for details.' };
}

/**
 * After a plugin update the old recorder keeps running its old code. Restart it
 * on this version, but only when the runtime this version needs is installed
 * (it installs beside the old one first) and the recorder is idle: a recording,
 * a meeting being saved or the coach review are never cut short.
 * Returns current | restarted | busy | installing | failed | not-running.
 */
export async function restartIfOutdated(dataDir, { waitMs = 12_000, live = null, log = () => {} } = {}) {
  const found = live || (await liveRecorder(dataDir));
  if (!found) return 'not-running';
  const info = found.endpoint;
  if (!recorderOutdated(info)) return 'current';
  const rt = runtimeState(dataDir);
  let status = found.status;
  if (!status) {
    try {
      status = await request(info, 'GET', '/status', null, 4000);
    } catch {
      return 'failed';
    }
  }
  if (recorderBusy(status)) {
    if (!rt.ready) spawnInstaller(dataDir);
    return 'busy';
  }
  if (!rt.ready) {
    // Never quit a working recorder for a runtime that is not there yet.
    spawnInstaller(dataDir);
    return installerRunning(dataDir) ? 'installing' : 'failed';
  }
  const lock = acquireLock(launchLockFile(dataDir), { staleMs: RECENT_LAUNCH_MS });
  if (!lock) return 'busy'; // another session is restarting it right now
  try {
    try {
      status = await request(info, 'GET', '/status', null, 4000);
    } catch {
      return 'failed';
    }
    if (recorderBusy(status)) return 'busy';
    let answer = null;
    try {
      answer = await request(info, 'POST', '/quit', { when_idle: true }, 4000);
    } catch {
      // it may drop the connection while quitting
    }
    if (answer && answer.ok === false) return 'busy';
    const until = Date.now() + waitMs;
    while (isAlive(info.pid) && Date.now() < until) await sleep(250);
    if (isAlive(info.pid)) return 'failed';
    removeOldRuntimes(dataDir, rt.dir);
    const launched = await launchRecorder(dataDir, { log });
    markLaunch(dataDir, { ...launched, runtime: rt.dir });
    if (!launched.ok) return 'failed';
    const ready = Date.now() + Math.max(waitMs, firstStart(dataDir, rt.dir) ? FIRST_LAUNCH_WAIT_MS : 0);
    while (Date.now() < ready) {
      await sleep(400);
      const next = recorderEndpoint(dataDir);
      if (next && next.pid !== info.pid) {
        markUp(dataDir);
        return 'restarted';
      }
    }
    return 'failed';
  } finally {
    lock.release();
  }
}

/** Open the standalone app. No arguments: it starts its own recorder on its own data folder. */
function openStandalone(standalone) {
  // Through LaunchServices and by its full path, never by name: another app can be called Call.md.
  const r = spawnSync('open', ['-g', '-a', standalone.app], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 60_000 });
  if (r.error) return { ok: false, app: standalone.app, error: `open could not run (${r.error.code || r.error.message})` };
  if (r.status !== 0) return { ok: false, app: standalone.app, error: `macOS could not open ${path.basename(standalone.app)}: ${(r.stderr || '').trim().slice(-200) || `exit code ${r.status}`}` };
  return { ok: true, app: standalone.app, branded: true, brandError: null };
}

/**
 * ensureRecorder while the standalone app is installed: the app is opened when its recorder does
 * not run. Nothing is installed, built or updated, and a recorder of another version is left
 * running. Returns { state: running | starting | quit | failed, endpoint?, status?, message? }.
 */
async function ensureStandalone(dataDir, standalone, { waitMs, reopen = true } = {}) {
  let live = await liveRecorder(dataDir);
  if (live) return { state: 'running', endpoint: live.endpoint, status: live.status };
  if (!reopen && quitByUser(dataDir)) return { state: 'quit', message: QUIT_MESSAGE };
  try {
    store.ensureDir(dataDir);
  } catch (error) {
    return { state: 'failed', message: `Call.md cannot use its data folder ${dataDir} (${error.code || error.message}).` };
  }
  if (reopen) clearQuit(dataDir);
  // The first start of a newly installed app takes longer (macOS checks a new app first).
  const first = !fs.existsSync(paths.layout(dataDir).state);
  const lock = acquireLock(launchLockFile(dataDir), { staleMs: RECENT_LAUNCH_MS });
  if (lock) {
    try {
      live = await liveRecorder(dataDir);
      if (live) {
        markUp(dataDir);
        return { state: 'running', endpoint: live.endpoint, status: live.status };
      }
      if (!launchPending(dataDir)) {
        const launched = openStandalone(standalone);
        markLaunch(dataDir, launched);
        if (!launched.ok) return { state: 'failed', message: `Could not open Call.md: ${launched.error}. ${REINSTALL_HINT}` };
      }
    } finally {
      lock.release();
    }
  }
  const until = Date.now() + (waitMs ?? (first ? FIRST_LAUNCH_WAIT_MS : LAUNCH_WAIT_MS));
  while (Date.now() < until) {
    await sleep(500);
    live = await liveRecorder(dataDir, { timeoutMs: 2000 });
    if (live) {
      markUp(dataDir);
      return { state: 'running', endpoint: live.endpoint, status: live.status };
    }
  }
  if (launchPending(dataDir)) return { state: 'starting', message: STARTING_MESSAGE };
  return { state: 'failed', message: 'Call.md did not start. Open Call.md from the Applications folder, or run the doctor command for details.' };
}

/** Said once for each pair of versions: the app is older than the plugin, and how to update it. */
function standaloneUpdateNotice(dataDir, version) {
  const key = `${version}<${PLUGIN_VERSION}`;
  if (readAppState(dataDir).told_app_update === key) return null;
  writeAppState(dataDir, { told_app_update: key });
  return `Your Call.md app (${version}) is older than the Call.md plugin (${PLUGIN_VERSION}). To update it, ${UPDATE_HOW}.`;
}

const QUIT_LINE =
  'Recorder: quit by the user. It stays closed until the user asks for something that needs it, such as a recording, a share, a clip or Settings (those commands open it).';

/** sessionCheck while the standalone app is installed: nothing to install, and no restart over a version. */
async function standaloneSessionCheck(dataDir, standalone) {
  const live = await liveRecorder(dataDir, { timeoutMs: 1500 });
  const behind = standaloneBehind(standalone, live && live.endpoint.version);
  const older = behind
    ? ` The Call.md app (version ${behind}) is older than this plugin (${PLUGIN_VERSION}), so a newer command may answer that the app cannot do that yet. The user updates the app themselves: ${UPDATE_HOW}.`
    : '';
  const notice = behind ? standaloneUpdateNotice(dataDir, behind) : null;
  if (live) return { state: 'running', alive: true, line: `Recorder: running (the Call.md app).${older}`, notice };
  if (quitByUser(dataDir)) return { state: 'quit', alive: false, line: `${QUIT_LINE}${older}`, notice };
  if (!launchPending(dataDir)) spawnEnsure(dataDir);
  return { state: 'starting', alive: false, line: `Recorder: starting (the Call.md app).${older}`, notice };
}

/**
 * Make sure the recorder is running, and on this plugin's version when it is
 * idle. Returns { state, endpoint?, status?, message? } with state
 * running | starting | installing | quit | unsupported | failed.
 *
 * reopen: open it even when the user quit it from its menu. True for what the
 *   user asks for (start, ensure, doctor); background commands pass false.
 * retryInstall: try a failed install again now instead of after an hour (ensure, doctor).
 */
export async function ensureRecorder(dataDir, { waitMs, reopen = true, retryInstall = false } = {}) {
  const support = platformSupport();
  if (!support.ok) return { state: 'unsupported', message: support.message };
  const standalone = standaloneApp();
  if (standalone) return ensureStandalone(dataDir, standalone, { waitMs, reopen });
  const node = nodeSupport();
  if (!node.ok) return { state: 'failed', message: node.message };
  if (retryInstall && diskRepairDue(dataDir, { force: true })) spawnWorker(dataDir, ['--force']);
  let live = await liveRecorder(dataDir);
  if (live && recorderOutdated(live.endpoint)) {
    const r = await restartIfOutdated(dataDir, { live });
    // busy: a background worker restarts it once the meeting is saved
    if (r === 'busy') spawnEnsure(dataDir);
    live = await liveRecorder(dataDir);
  }
  if (live) return { state: 'running', endpoint: live.endpoint, status: live.status };
  if (!reopen && quitByUser(dataDir)) return { state: 'quit', message: QUIT_MESSAGE };
  const rt = runtimeState(dataDir);
  if (!rt.ready) {
    const inst = installStatus(dataDir);
    if (inst.running) return { state: 'installing', message: INSTALLING_MESSAGE };
    if (inst.failed && !inst.retryDue && !retryInstall) return { state: 'failed', message: failInstallMessage(inst) };
    spawnInstaller(dataDir, { force: retryInstall });
    return { state: 'installing', message: INSTALLING_MESSAGE };
  }
  if (reopen) clearQuit(dataDir);
  return startRecorder(dataDir, { waitMs });
}

/**
 * What the session hook says and does about the recorder. Never waits for an
 * install or a start: those run in the background. Returns
 * { state, alive, line, notice }: line is for the model, notice (or null) is
 * shown to the user.
 */
export async function sessionCheck(dataDir) {
  const support = platformSupport();
  if (!support.ok) return { state: 'unsupported', alive: false, line: `Recording is not available here. ${support.message} Past meetings can still be read with the CLI.`, notice: null };
  const standalone = standaloneApp();
  if (standalone) return standaloneSessionCheck(dataDir, standalone);
  const node = nodeSupport();
  if (!node.ok) return { state: 'unsupported', alive: false, line: `Recording is off. ${node.message} The user has been told.`, notice: node.message };
  const other = otherRunningCopy(dataDir);
  const twice = other
    ? {
        line: ` A second copy of Call.md (another marketplace, data in ${other}) also runs a recorder; suggest the user uninstall one.`,
        notice: 'Two copies of Call.md are installed and both run a recorder. Uninstall one of them with /plugin.',
      }
    : { line: '', notice: null };
  // A refusal by macOS App Management to replace the app is said once, with what to allow.
  const noticeOr = (fallback) => fallback || twice.notice || appBlockedNotice(dataDir);
  const live = await liveRecorder(dataDir, { timeoutMs: 1500 });
  if (live) {
    if (!recorderOutdated(live.endpoint)) {
      if (diskRepairDue(dataDir)) spawnEnsure(dataDir);
      return { state: 'running', alive: true, line: `Recorder: running.${twice.line}`, notice: noticeOr(null) };
    }
    spawnEnsure(dataDir);
    const inst = installStatus(dataDir);
    return {
      state: 'running',
      alive: true,
      line: `Recorder: running an older version; it restarts on this version once nothing is being recorded or saved.${twice.line}`,
      notice: inst.failed ? `Call.md could not download its update: ${inst.error}. The current version keeps working.` : twice.notice,
    };
  }
  const rt = runtimeState(dataDir);
  if (!rt.ready) {
    const inst = installStatus(dataDir);
    if (inst.running) {
      const fresh = !anyRuntimeInstalled(dataDir);
      return {
        state: 'installing',
        alive: false,
        line: `Recorder: installing in the background.${fresh ? ' The user has been told.' : ''}`,
        notice: fresh ? 'Call.md is still setting up its recorder. The floating controls appear when it is ready.' : null,
      };
    }
    if (inst.failed && !inst.retryDue) {
      const at = new Date(inst.retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return {
        state: 'failed',
        alive: false,
        line: `Recorder: the install failed: ${inst.error}.${inst.hint ? ` ${inst.hint}.` : ''} It tries again by itself after ${at}; the doctor command tries again now. Log: ${inst.log}`,
        notice: `Call.md could not finish setting up: ${inst.error}. It tries again within the hour. To try now, ask Claude to run the Call.md doctor.`,
      };
    }
    const first = !inst.status && !anyRuntimeInstalled(dataDir);
    spawnInstaller(dataDir);
    const notice = first
      ? 'Setting up Call.md: downloading its recorder (about 150 MB, a few minutes). The floating controls appear when it is ready.'
      : inst.failed
        ? 'Call.md is trying its setup again (a few minutes). The floating controls appear when it is ready.'
        : null;
    return {
      state: 'installing',
      alive: false,
      line: `Recorder: installing in the background (a few minutes on the first run).${notice ? ' The user has been told.' : ''}`,
      notice,
    };
  }
  if (quitByUser(dataDir)) {
    return { state: 'quit', alive: false, line: QUIT_LINE, notice: noticeOr(null) };
  }
  if (!launchPending(dataDir)) spawnEnsure(dataDir);
  return { state: 'starting', alive: false, line: `Recorder: starting.${twice.line}`, notice: noticeOr(null) };
}

// -------------------------------------------------------------- follow
//
// follow.json says which Claude Code sessions get a meeting's live feed (scripts/monitor.mjs):
//   { dir, claude_pid, mode: "meeting", meeting_id, at, starter, next }  this meeting, or the next one
//                                     while meeting_id is null (CLI start or follow, the Ask button)
//   { dir, mode: "always", at }       every meeting, for sessions in this folder
//   { dir, claude_pid, mode: "off", meeting_id, at }   unfollow: that meeting's feed stops here at once
// A session is its folder plus, where Claude Code sets CLAUDE_PID, its Claude Code process. Folders
// match exactly: a session in a parent or child folder gets nothing. A "meeting" entry also reaches
// its own process in any folder, so a session that changed folder keeps the meeting it started.
// "off" and the recap offer (starter) go by the process when both sides know it, so they never
// spill over to a second session in the same folder. Entries other than "always" last a day; the
// recorder binds "next meeting" entries when a meeting starts (Recorder.bindFollowers).

const FOLLOW_KEEP_MS = 24 * 60 * 60 * 1000;
const FOLLOW_GRACE_MS = 120_000; // a "next meeting" entry also takes a meeting that began just before it

export function followFile(dataDir) {
  return path.join(dataDir, 'follow.json');
}

export function normalizeDir(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

export function sameDir(a, b) {
  return typeof a === 'string' && typeof b === 'string' && normalizeDir(a) === normalizeDir(b);
}

/** This session: its folder (CLAUDE_PROJECT_DIR, else the working folder) and its Claude Code process. */
export function followerHere(env = process.env, cwd = process.cwd()) {
  const project = typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR.trim() && !env.CLAUDE_PROJECT_DIR.includes('${') ? env.CLAUDE_PROJECT_DIR : cwd;
  const pid = Number(env.CLAUDE_PID);
  return { dir: path.resolve(project), claudePid: Number.isInteger(pid) && pid > 0 ? pid : null };
}

function asFollower(who) {
  if (typeof who === 'string') return { dir: path.resolve(who), claudePid: null };
  return { dir: path.resolve(who.dir), claudePid: who.claudePid || null };
}

/** The same session: the same Claude Code process when both sides know it, else the same folder. */
function sameSession(e, who) {
  if (e.claude_pid && who.claudePid) return e.claude_pid === who.claudePid;
  return sameDir(e.dir, who.dir);
}

/** An entry reaches a session in its exact folder, and a "meeting" entry also its own process. */
function reaches(e, who) {
  if (sameDir(e.dir, who.dir)) return true;
  return e.mode === 'meeting' && Boolean(e.claude_pid && who.claudePid) && e.claude_pid === who.claudePid;
}

function forMeeting(e, current) {
  if (e.meeting_id) return e.meeting_id === current.meeting_id;
  const began = Date.parse(current.started_at);
  return Number.isFinite(began) && began >= Number(e.at) - FOLLOW_GRACE_MS;
}

/** The follow entries still in force. */
export function readFollow(dataDir, now = Date.now()) {
  const data = store.readJson(followFile(dataDir), null);
  const entries = data && Array.isArray(data.entries) ? data.entries : [];
  return entries.filter(
    (e) => e && typeof e.dir === 'string' && ['meeting', 'always', 'off'].includes(e.mode) && (e.mode === 'always' || now - Number(e.at) < FOLLOW_KEEP_MS)
  );
}

/**
 * mode "meeting": this session follows meetingId, or the next meeting while it is null (next: the
 * user asked for the next meeting, so the recorder keeps the entry for a day instead of ten
 * minutes); starter marks the session that started it from Claude, the one asked to offer the
 * recap. "always":
 * sessions in this folder follow every meeting. null (unfollow): this session's entries go, and
 * with a meetingId an "off" entry stops that meeting's feed here at once, auto-follow included.
 * Returns the entry it wrote, or null.
 */
export function setFollow(dataDir, who, mode, meetingId = null, { starter = false, next = false } = {}) {
  const me = asFollower(who);
  const now = Date.now();
  const entries = readFollow(dataDir, now);
  const wasStarter = mode === 'meeting' && meetingId && entries.some((e) => e.mode === 'meeting' && e.starter && e.meeting_id === meetingId && sameSession(e, me));
  const kept = entries.filter((e) => {
    if (mode === 'always') return !(e.mode === 'always' && sameDir(e.dir, me.dir)) && !(e.mode === 'off' && sameSession(e, me));
    if (mode === 'meeting') return !(e.mode !== 'always' && sameSession(e, me));
    return e.mode === 'always' ? !sameDir(e.dir, me.dir) : !sameSession(e, me);
  });
  let entry = null;
  if (mode === 'meeting') {
    entry = { dir: me.dir, claude_pid: me.claudePid, mode, meeting_id: meetingId, at: now, ...(starter || wasStarter ? { starter: true } : {}), ...(next && !meetingId ? { next: true } : {}) };
  }
  else if (mode === 'always') entry = { dir: me.dir, mode, meeting_id: null, at: now };
  else if (meetingId) entry = { dir: me.dir, claude_pid: me.claudePid, mode: 'off', meeting_id: meetingId, at: now };
  if (entry) kept.push(entry);
  store.writeJson(followFile(dataDir), { entries: kept });
  return entry;
}

/** Takes back an entry setFollow wrote, for a start that did not happen. */
export function dropFollow(dataDir, entry) {
  if (!entry) return;
  const same = (e) => e.mode === entry.mode && Number(e.at) === entry.at && sameDir(e.dir, entry.dir) && (e.claude_pid || null) === (entry.claude_pid || null);
  store.writeJson(followFile(dataDir), { entries: readFollow(dataDir).filter((e) => !same(e)) });
}

/** This session ran unfollow during this meeting. */
export function optedOut(dataDir, who, meetingId) {
  if (!meetingId) return false;
  const me = asFollower(who);
  return readFollow(dataDir).some((e) => e.mode === 'off' && e.meeting_id === meetingId && sameSession(e, me));
}

/** The entry that makes this session follow the current meeting, or null. */
export function followEntryFor(dataDir, who, current) {
  if (!current || !current.meeting_id) return null;
  const me = asFollower(who);
  const entries = readFollow(dataDir);
  if (entries.some((e) => e.mode === 'off' && e.meeting_id === current.meeting_id && sameSession(e, me))) return null;
  const hits = entries.filter((e) => reaches(e, me) && (e.mode === 'always' || (e.mode === 'meeting' && forMeeting(e, current))));
  return hits.find((e) => e.mode === 'meeting') || hits[0] || null;
}

/** This session started the meeting from Claude (CLI start), so it is the one to offer the recap. */
export function startedHere(dataDir, who, meeting) {
  if (!meeting || !meeting.meeting_id) return false;
  const me = asFollower(who);
  return readFollow(dataDir).some((e) => e.mode === 'meeting' && e.starter && sameSession(e, me) && forMeeting(e, meeting));
}

// -------------------------------------------------------- invite note
//
// A recording of a calendar meeting: the session that started or follows it is told once that it
// may offer to add one line to the invite (lib/consent.js). Once per meeting, across sessions and
// monitor restarts: the first monitor to claim it says it; the claim is a file in the data folder.

export const consent = require('../../recorder/lib/consent.js');

const INVITE_CLAIM_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function inviteClaimsDir(dataDir) {
  return path.join(dataDir, 'invite-note');
}

/** The calendar event of a meeting being recorded ({ id, start, end, link }), from its info.json, or null. */
export function calendarEventOf(current) {
  if (!current || typeof current.dir !== 'string') return null;
  const info = store.readJson(path.join(current.dir, 'info.json'), null);
  const event = info && info.calendar_event;
  return event && typeof event.id === 'string' && event.id.trim() ? event : null;
}

/** "Note in calendar invites" as saved by Settings: 'ask' (the default) or 'never'. */
export function inviteNoteChoice(dataDir) {
  return consent.inviteNoteSetting(store.readJson(paths.layout(dataDir).settings, {}) || {});
}

/**
 * Claims the invite note of a meeting for this session. True the first time for a meeting, false
 * once any session has claimed it. A data folder that cannot be written does not keep the line from
 * being said. Claims older than a week are removed.
 */
export function claimInviteNote(dataDir, meetingId) {
  if (!paths.isMeetingId(meetingId)) return false;
  const dir = inviteClaimsDir(dataDir);
  try {
    fs.mkdirSync(paths.userPath(dir), { recursive: true });
    for (const name of fs.readdirSync(paths.userPath(dir))) {
      const file = path.join(dir, name);
      try {
        if (Date.now() - fs.statSync(paths.userPath(file)).mtimeMs > INVITE_CLAIM_KEEP_MS) fs.unlinkSync(paths.userPath(file));
      } catch {
        // gone already
      }
    }
    fs.writeFileSync(paths.userPath(path.join(dir, `${meetingId}.json`)), JSON.stringify({ meeting_id: meetingId, pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
    return true;
  } catch (error) {
    return error.code !== 'EEXIST';
  }
}
