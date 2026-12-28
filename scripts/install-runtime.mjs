#!/usr/bin/env node
// The recorder's installer and background starter.
//
// It installs the recorder's pinned dependencies (Electron and the VideoDB SDK
// with its capture program) from recorder/package-lock.json into
// <data>/runtimes/<key>, beside any runtime a running recorder still uses. Then
// it opens the recorder, or restarts an older recorder on this version once
// nothing is being recorded or saved. A recorder the user quit stays quit.
//
// What it downloads: npm packages from the npm registry, the Electron binary
// from github.com (checksum-verified by the electron package), and the VideoDB
// capture program from artifacts.videodb.io (checksum-verified by the videodb
// package). HTTPS_PROXY and HTTP_PROXY are used when set.
//
// A runtime that was finished once is never written to again. When something in it is missing or
// damaged, the installer copies what is whole into a new folder beside it (<key>.2, ...), completes and
// checks that one, and only then marks it as installed. The next start uses it. If the repair fails,
// the earlier folder stays as it was. The disk addon (native/) comes from the plugin itself. Without it
// everything but Delete works, so it never holds up an install or a start. A version that changes only the
// addon copies the rest from a finished runtime too, so such an update needs no network.
//
// After a failure the cause goes to install.json (the session hook and the
// doctor show it) and the next try waits an hour, unless --force (ensure, doctor).
//
// Usage: node install-runtime.mjs --data <dir> [--no-launch] [--force]
//        node install-runtime.mjs --capture <runtime>   (internal: the capture download)
//        node install-runtime.mjs --electron <runtime>  (internal: Windows, when Electron's own unpacker cannot load)

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import {
  PLUGIN_ROOT,
  RECORDER_DIR,
  resolveDataDir,
  store,
  lockHash,
  runtimeState,
  runtimeCandidate,
  reusableRuntime,
  packagesHash,
  runtimeFiles,
  missingParts,
  partProblems,
  diskKey,
  diskProblem,
  diskRepairDue,
  markDiskRepair,
  repointLaunch,
  writeInstallStatus,
  installStatus,
  installLogFile,
  paths,
  installEnv,
  acquireLock,
  platformSupport,
  nodeSupport,
  buildMacApp,
  liveRecorder,
  recorderOutdated,
  recorderBusy,
  restartIfOutdated,
  quitByUser,
  startRecorder,
  standaloneApp,
  ensureRecorder,
  copyFolder,
  sleep,
  release,
} from './lib/common.mjs';
import { installAddon, probeAddon } from './lib/disk-runtime.mjs';

const SELF = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);

const MB = 1024 * 1024;
/** Free space an install needs: on macOS Electron is unpacked twice while Call.md.app is built from it, plus its download. */
export const DISK_NEEDED = { darwin: 800 * MB, win32: 550 * MB };

// ------------------------------------------------------------- downloads

function proxyFor(url, env) {
  const u = new URL(url);
  const pick = (...names) => names.map((n) => env[n]).find((v) => typeof v === 'string' && v.trim());
  const proxy = u.protocol === 'https:' ? pick('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy') : pick('HTTP_PROXY', 'http_proxy');
  if (!proxy) return null;
  const host = u.hostname.toLowerCase();
  for (const entry of String(pick('NO_PROXY', 'no_proxy') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (entry === '*') return null;
    const bare = entry.replace(/:\d+$/, '').replace(/^\*?\./, '');
    if (host === bare || host.endsWith(`.${bare}`)) return null;
  }
  return new URL(/^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
}

/** A TCP tunnel to host:port through an HTTP proxy (CONNECT), for an https download. */
function tunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const auth = proxy.username
      ? { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` }
      : {};
    const req = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}`, ...auth },
      timeout: timeoutMs,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) {
        resolve(socket);
        return;
      }
      socket.destroy();
      reject(new Error(res.statusCode === 407 ? 'the proxy needs a sign-in (407)' : `the proxy refused the connection (${res.statusCode})`));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error(`the proxy ${proxy.hostname} did not answer`), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Download url to dest. Follows redirects, goes through HTTPS_PROXY when set,
 * and gives up when no data arrives for stallMs or the whole takes over totalMs.
 * ca: extra trusted certificates (tests).
 */
export async function downloadFile(url, dest, { stallMs = 60_000, totalMs = 15 * 60_000, env = process.env, redirects = 5, ca } = {}) {
  const u = new URL(url);
  const proxy = proxyFor(url, env);
  const secure = u.protocol === 'https:';
  const port = Number(u.port) || (secure ? 443 : 80);
  // One connection per download, closed after it, so nothing keeps the installer waiting.
  const options = { method: 'GET', headers: { 'user-agent': 'call-md-installer', connection: 'close' }, agent: false, timeout: stallMs, host: u.hostname, port, path: `${u.pathname}${u.search}`, ...(ca ? { ca } : {}) };
  let lib = secure ? https : http;
  if (proxy && secure) {
    const socket = await tunnel(proxy, u.hostname, port, stallMs);
    Object.assign(options, { createConnection: () => tls.connect({ socket, servername: u.hostname, ...(ca ? { ca } : {}) }) });
  } else if (proxy) {
    lib = proxy.protocol === 'https:' ? https : http;
    Object.assign(options, { host: proxy.hostname, port: Number(proxy.port) || 80, path: url, headers: { ...options.headers, host: u.host } });
  }
  // The socket's own idle timeout can fire before the stall timer below: then it is a stall too, not a cut.
  let stalled = null;
  const res = await new Promise((resolve, reject) => {
    const req = lib.request(options, resolve);
    req.on('timeout', () => {
      stalled = Object.assign(new Error(`the download from ${u.hostname} stalled`), { code: 'ETIMEDOUT' });
      req.destroy(stalled);
    });
    req.on('error', reject);
    req.end();
  });
  if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
    res.resume();
    if (redirects <= 0) throw new Error(`too many redirects from ${u.hostname}`);
    return downloadFile(new URL(res.headers.location, url).href, dest, { stallMs, totalMs, env, redirects: redirects - 1, ca });
  }
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`Failed to download: ${res.statusCode} from ${u.hostname}`);
  }
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(paths.userPath(dest, env));
    let stall = null;
    let done = false;
    const total = setTimeout(() => fail(Object.assign(new Error(`the download from ${u.hostname} took too long`), { code: 'ETIMEDOUT' })), totalMs);
    function fail(error) {
      if (done) return;
      done = true;
      clearTimeout(stall);
      clearTimeout(total);
      res.destroy();
      out.destroy();
      // The destination may have changed since the stream opened. Never mask the download error.
      try {
        fs.rm(paths.userPath(dest, env), { force: true }, () => reject(error));
      } catch {
        reject(error);
      }
    }
    const arm = () => {
      clearTimeout(stall);
      stall = setTimeout(() => fail(Object.assign(new Error(`the download from ${u.hostname} stalled`), { code: 'ETIMEDOUT' })), stallMs);
    };
    arm();
    res.on('data', arm);
    res.on('error', fail);
    res.on('aborted', () => fail(stalled || new Error(`the download from ${u.hostname} was cut off`)));
    out.on('error', fail);
    out.on('finish', () => {
      if (done) return;
      if (res.complete === false) return fail(stalled || new Error(`the download from ${u.hostname} was cut off`));
      done = true;
      clearTimeout(stall);
      clearTimeout(total);
      res.destroy();
      resolve();
    });
    res.pipe(out);
  });
  return dest;
}

/**
 * --capture: the VideoDB SDK's own capture installer (its folder layout,
 * checksum and macOS signing), with downloadFile in place of its plain
 * https.get, which has no proxy support and no time limit.
 */
async function captureMode(runtime) {
  const dir = path.join(runtime, 'node_modules', 'videodb');
  const Installer = require(paths.userPath(path.join(dir, 'lib', 'installer.js')));
  // The capture program the videodb package names, or the one this release pins for this computer (recorder/lib/release.json).
  const config = release.captureConfig(JSON.parse(fs.readFileSync(paths.userPath(path.join(dir, 'package.json')), 'utf8')).binaryConfig);
  const installer = new Installer(config);
  if (typeof installer.downloadFile === 'function') installer.downloadFile = (url, dest) => downloadFile(url, dest);
  await installer.install();
  // It only prints why a download failed. Fail here, so that the cause is told and a damaged download is tried again.
  if (!fs.existsSync(paths.userPath(runtimeFiles(runtime).capture))) process.exitCode = 1;
}

/** The version of the capture program a runtime was installed with: the pinned one, or the videodb package's own. */
function captureInstalled(runtime) {
  try {
    return release.captureVersion(JSON.parse(fs.readFileSync(paths.userPath(path.join(runtime, 'node_modules', 'videodb', 'package.json')), 'utf8')).binaryConfig);
  } catch {
    return null;
  }
}

// Electron's install.js unpacks with a native module that needs the Visual C++ Redistributable. On a Windows
// without it that module does not load, and the installer does the same work with Windows' own tar.

const electronDirOf = (runtime) => path.join(runtime, 'node_modules', 'electron');
const readTrimmed = (file) => {
  try {
    return fs.readFileSync(paths.userPath(file), 'utf8').trim();
  } catch {
    return '';
  }
};
/** What install.js calls installed: Electron's version file and its program. */
function electronWhole(dist, version) {
  const exe = fs.statSync(paths.userPath(path.join(dist, 'electron.exe')), { throwIfNoEntry: false });
  return Boolean(exe && exe.isFile() && exe.size) && readTrimmed(path.join(dist, 'version')).replace(/^v/, '') === version;
}
const electronVersion = (runtime) => JSON.parse(fs.readFileSync(paths.userPath(path.join(electronDirOf(runtime), 'package.json')), 'utf8')).version;

/** The error of a native module that does not load, from under the errors around it, or null. Its code, not its text: Windows translates that. */
function loadError(load) {
  try {
    load();
  } catch (error) {
    for (let e = error, n = 0; e && n < 20; e = e.cause, n += 1) if (e.code === 'ERR_DLOPEN_FAILED') return e;
  }
  return null;
}

const UNPACKER = "Electron's unpacker did not load"; // said only then: without it, install.js failed for another reason
/** In a process of its own: Electron's zip, downloaded and checked as install.js does it, into the runtime's .tmp. */
async function electronMode(runtime) {
  const dir = electronDirOf(runtime);
  const load = createRequire(paths.userPath(path.join(dir, 'install.js')));
  const broken = loadError(() => load('@electron-internal/extract-zip'));
  if (!broken) {
    process.exitCode = 1;
    return;
  }
  const said = String(broken.message).replace(/\s+/g, ' ');
  const [file] = said.match(/[^\\/ ]+\.node\b/) || ['its .node file'];
  console.log(`${UNPACKER}: ${file}, ${broken.code} (${said}). Using Windows' tar.exe`);
  const version = electronVersion(runtime);
  if (electronWhole(path.join(dir, 'dist'), version) && readTrimmed(path.join(dir, 'path.txt')) === 'electron.exe') return;
  const env = process.env;
  const zip = await load('@electron/get').downloadArtifact({
    version,
    artifactName: 'electron',
    force: env.force_no_cache === 'true',
    cacheRoot: env.electron_config_cache,
    // Always the installed package's own list, also when electron_use_remote_checksums asks for a downloaded one.
    checksums: load('./checksums.json'),
    tempDirectory: path.join(runtime, '.tmp'), // where the progress check looks
    platform: 'win32',
    arch: env.ELECTRON_INSTALL_ARCH || env.npm_config_arch || process.arch,
  });
  const to = paths.userPath(path.join(runtime, '.tmp', 'electron.zip'));
  try {
    fs.linkSync(zip, to);
  } catch {
    fs.copyFileSync(zip, to); // the cache is on another drive
  }
}

/** Say what failed and stop. Never the whole error: a download's holds the server's answer, with its cookies, and words that are not the cause. */
function endWith(error) {
  console.error(error.stack || String(error));
  for (let e = error.cause, n = 0; e && n < 20; e = e.cause, n += 1) console.error(`cause: ${e.code || e.name}: ${e.message}`);
  process.exit(1);
}

/** Rename, tried for some seconds: a virus scanner may hold what was just written. */
async function renameSoon(from, to) {
  for (let n = 1; ; n += 1) {
    try {
      fs.renameSync(paths.userPath(from), paths.userPath(to));
      return;
    } catch (error) {
      if (n >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await sleep(n * 100);
    }
  }
}

/** Unpack .tmp/electron.zip into a new folder, check it, and only then put it in place. path.txt goes last, as in install.js. */
async function unpackElectron({ dataDir, runtime, run }) {
  const dir = electronDirOf(runtime);
  const dist = path.join(dir, 'dist');
  const temp = path.join(runtime, '.tmp');
  const fresh = path.join(temp, 'electron');
  try {
    fs.mkdirSync(paths.userPath(fresh));
    // Run in the new folder, so no path with spaces or other letters is on tar's command line.
    await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', path.join('..', 'electron.zip')], { cwd: fresh });
    if (!electronWhole(fresh, electronVersion(runtime))) throw new Error('electron.exe or its version file is missing or wrong after unpacking');
    if (fs.existsSync(paths.userPath(dist))) {
      const live = await liveRecorder(dataDir);
      if (live && live.endpoint.runtime && path.relative(live.endpoint.runtime, runtime) === '') throw new Error('a recorder runs from this folder');
      await renameSoon(dist, path.join(temp, 'old-dist')); // left by a try that was stopped
    }
    await renameSoon(fresh, dist);
    fs.writeFileSync(paths.userPath(path.join(dir, 'path.txt')), 'electron.exe');
  } catch (error) {
    throw Object.assign(error, { unpack: true });
  }
}

// --------------------------------------------------------------- failures

const STEP_FAILED = {
  checks: 'a check before installing failed',
  dependencies: "installing the recorder's npm packages failed",
  electron: 'downloading Electron failed',
  capture: 'downloading the VideoDB capture program failed',
  app: 'building the Call.md app failed',
};
const STEP_HOST = { dependencies: 'registry.npmjs.org', electron: 'github.com', capture: 'artifacts.videodb.io' };

/** A plain cause and what to do, from a failed step's output. */
export function explainFailure(text, step, { dataDir = '' } = {}) {
  const t = String(text || '');
  const host = (t.match(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/i) || [])[1] || STEP_HOST[step] || 'the download server';
  // First: the message holds a path, and a folder's name may look like one of the causes below.
  if (/was copied, but it is missing or incomplete in |^(EBUSY|EIO|ENOENT|UNKNOWN): .*copyfile /m.test(t)) return { cause: "the recorder's files could not be copied", hint: 'Check the free disk space and your virus scanner' };
  const disk = /not enough free disk space: (.*)/i.exec(t);
  if (disk) return { cause: 'there is not enough free disk space', hint: disk[1].trim().replace(/\.$/, '') };
  if (/ENOSPC|no space left/i.test(t)) return { cause: 'the disk is full', hint: `Free up about ${Math.round((DISK_NEEDED[process.platform] || 800 * MB) / MB)} MB and try again` };
  if (/EINTEGRITY|integrity checksum failed/i.test(t)) return { cause: "npm's download cache is damaged", hint: 'Run "npm cache clean --force" and try again' };
  if (/Checksum mismatch|checksum/i.test(t)) return { cause: `a download from ${host} arrived damaged`, hint: 'Try again; a company proxy that changes downloads can cause this' };
  if (/\b407\b|needs a sign-in|Proxy Authentication/i.test(t)) return { cause: 'the proxy asked for a sign-in', hint: 'Put the user name and password in HTTPS_PROXY, like http://user:password@proxy:8080' };
  if (/SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|unable to verify|certificate/i.test(t)) {
    return { cause: 'a security certificate check failed (a company network may be inspecting secure traffic)', hint: 'Set NODE_EXTRA_CA_CERTS to the company certificate file, then try again' };
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(t)) return { cause: `this computer cannot reach ${host}`, hint: 'Check the internet connection, or set HTTPS_PROXY if this network needs a proxy' };
  if (/stalled|took too long|ETIMEDOUT|ESOCKETTIMEDOUT|timed out/i.test(t)) return { cause: `the download from ${host} stalled`, hint: 'Check the internet connection and try again' };
  if (/ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|cut off|network/i.test(t)) return { cause: `the connection to ${host} failed`, hint: 'Check the internet connection, or set HTTPS_PROXY if this network needs a proxy' };
  if (/\b40[13]\b/.test(t)) return { cause: `${host} refused the download`, hint: 'A firewall or proxy may block it' };
  if (/EACCES|EPERM|permission denied|operation not permitted/i.test(t)) return { cause: 'permission was denied while writing files', hint: `Check that your user account owns ${dataDir || 'the data folder'}` };
  return { cause: STEP_FAILED[step] || `the install failed at ${step}`, hint: '' };
}

/** The same for Windows' tar in place of Electron's unpacker, where the hint is never empty. */
function explainFallback(error, text, options) {
  const why = explainFailure(text, 'electron', options);
  if (error.unpack && why.cause !== 'the disk is full') return { cause: 'Windows could not unpack Electron', hint: 'Install the Microsoft Visual C++ Redistributable (x64)' };
  return { ...why, hint: why.hint || 'Check the internet connection' };
}

/** The last failed download in npm's own log. npm 10 can end without a cause when there is no connection. */
function npmReason(dir, output) {
  if (/npm (error|ERR!) code /.test(String(output || ''))) return '';
  try {
    const newest = fs.readdirSync(paths.userPath(dir)).sort().pop();
    const lines = fs.readFileSync(paths.userPath(path.join(dir, newest)), 'utf8').match(/https?:\/\/\S+ attempt \d+ failed with \S+/g);
    return lines ? lines.pop() : '';
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------ steps

/** npm itself, run with this Node and no shell, so folders with spaces work (Windows: C:\Program Files\nodejs). */
export function npmCommand(execPath = process.execPath, platform = process.platform, env = process.env, exists = fs.existsSync) {
  if (env.CALL_MD_NPM_CLI) return { cmd: execPath, args: [env.CALL_MD_NPM_CLI] };
  const p = platform === 'win32' ? path.win32 : path.posix;
  const dir = p.dirname(execPath);
  // Windows and nvm-windows: npm sits beside node.exe; macOS and Linux: <prefix>/lib/node_modules
  const candidates = [p.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), p.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  if (typeof env.npm_execpath === 'string' && /npm-cli\.js$/.test(env.npm_execpath)) candidates.unshift(env.npm_execpath);
  for (const c of candidates) if (exists(c)) return { cmd: execPath, args: [c] };
  // npm.cmd needs cmd.exe: its path goes in quotes, and /s keeps them
  if (platform === 'win32') return { cmd: env.ComSpec || 'cmd.exe', args: [], viaCmd: p.join(dir, 'npm.cmd') };
  return { cmd: 'npm', args: [] };
}

/**
 * Run one step without a shell; its output goes to the install log. Rejects
 * with .output (the step's last output) on failure, on timeout, or when
 * probe() (a size) stops changing for stallMs.
 */
function runStep(cmd, cmdArgs, { cwd, env, log, logFile, timeoutMs = 15 * 60_000, probe, stallMs = 3 * 60_000, viaCmd } = {}) {
  const spawnArgs = viaCmd ? ['/d', '/s', '/c', `"${[`"${viaCmd}"`, ...cmdArgs].join(' ')}"`] : cmdArgs;
  log(`$ ${cmd} ${spawnArgs.join(' ')}`);
  return new Promise((resolve, reject) => {
    let out = '';
    let settled = false;
    let child;
    try {
      child = spawn(cmd, spawnArgs, { cwd, env, windowsHide: true, windowsVerbatimArguments: Boolean(viaCmd), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(Object.assign(error, { output: '' }));
      return;
    }
    const keep = (chunk) => {
      const s = chunk.toString('utf8');
      out = (out + s).slice(-20_000);
      try {
        fs.appendFileSync(paths.userPath(logFile), s);
      } catch {
        // the log is best effort
      }
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let last = probe ? probe() : 0;
    let lastChange = Date.now();
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      if (error) reject(Object.assign(error, { output: out }));
      else resolve(out);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(Object.assign(new Error(`timed out after ${Math.round(timeoutMs / 60_000)} minutes`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    const watch = setInterval(() => {
      if (!probe) return;
      const now = probe();
      if (now !== last) {
        last = now;
        lastChange = Date.now();
      } else if (Date.now() - lastChange > stallMs) {
        child.kill();
        const minutes = Math.max(1, Math.round(stallMs / 60_000));
        finish(Object.assign(new Error(`the download stalled (no progress for ${minutes} minute${minutes === 1 ? '' : 's'})`), { code: 'ETIMEDOUT' }));
      }
    }, Math.max(50, Math.min(10_000, stallMs / 3)));
    child.on('error', (error) => finish(error));
    child.on('close', (code, signal) => finish(code === 0 ? null : new Error(`${path.basename(viaCmd || cmd)} exited with ${signal ? `signal ${signal}` : `code ${code}`}`)));
  });
}

function sizeOf(dir) {
  let total = 0;
  const walk = (p) => {
    let entries = [];
    try {
      entries = fs.readdirSync(paths.userPath(p), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f);
      else {
        try {
          total += fs.lstatSync(paths.userPath(f)).size;
        } catch {
          // gone meanwhile
        }
      }
    }
  };
  walk(dir);
  return total;
}

const BUSY_CHECK_MS = 1000;

/** A meeting is recorded or saved right now: an addon's repair waits for another time. */
async function busyNow(dataDir) {
  const live = await liveRecorder(dataDir);
  return Boolean(live) && recorderBusy(live.status);
}

/**
 * Copy a finished runtime into a new folder, all but its marker and addon. .deps.json goes last: the copy is whole.
 * goOn: called between the items, and about once a second within one. It stops the copy by throwing.
 */
async function copyRuntime(from, to, goOn = async () => {}) {
  if (fs.existsSync(paths.userPath(path.join(to, '.deps.json')))) return; // an earlier try got this far
  fs.rmSync(paths.userPath(to), { recursive: true, force: true });
  store.ensureDir(to);
  const last = '.deps.json';
  const names = fs.readdirSync(paths.userPath(from)).filter((name) => !['.installed.json', '.tmp', 'native', last].includes(name));
  let checked = 0;
  const filter = async () => {
    if (Date.now() - checked >= BUSY_CHECK_MS) {
      await goOn();
      checked = Date.now();
    }
    return true;
  };
  for (const name of [...names, last]) {
    checked = 0;
    await fs.promises.cp(paths.userPath(path.join(from, name)), paths.userPath(path.join(to, name)), { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE, filter });
  }
}

/** The disk addon for a runtime's Electron, when the release has one. Returns what is wrong, or null. Never throws. */
function addAddon(runtime, log) {
  if (!release.diskIdentity()) return null;
  try {
    installAddon({ root: PLUGIN_ROOT, release: release.RELEASE, key: diskKey(runtime), runtimeDir: runtime });
    return null;
  } catch (error) {
    log(`disk addon: ${error.message}`);
    return error.message;
  }
}

/**
 * Install the runtime this plugin version needs, step by step. Returns true when it is ready.
 * addonOnly: the runtime works and only its disk addon needs a repair, which gives way to a recording.
 * install.json, which is about whether Call.md can start, is written only when it worked.
 */
async function install({ dataDir, log, status, stallMs, addonOnly = false, force = false }) {
  const lock = acquireLock(path.join(dataDir, 'install.lock'));
  if (!lock) {
    log('another install is running');
    return false;
  }
  const active = runtimeState(dataDir);
  if (addonOnly ? !diskRepairDue(dataDir, { force }) : active.ready) {
    if (!addonOnly) status({ status: 'ready', step: null, runtime: active.dir }); // another installer finished meanwhile
    lock.release();
    return true;
  }
  const runtime = runtimeCandidate(dataDir);
  const repair = path.resolve(runtime) !== path.resolve(active.dir);
  // The rest comes from a finished runtime when there is one: the damaged one's own, or an earlier version's.
  let source = reusableRuntime(dataDir);
  const goOn = async () => {
    if (addonOnly && (await busyNow(dataDir))) throw Object.assign(new Error('the recorder is busy'), { busy: true });
  };
  let installed = false;
  const logFile = installLogFile(dataDir);
  const beat = setInterval(() => lock.beat(), 30_000);
  const hash = lockHash();
  const env = { ...installEnv(), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', ELECTRON_GET_NO_PROGRESS: '1' };
  const run = (cmd, args, opts) => runStep(cmd, args, { cwd: runtime, env, log, logFile, ...opts });
  let step = 'checks';
  const mark = (s) => {
    step = s;
    if (!addonOnly) status({ status: 'installing', step, runtime, pid: process.pid });
  };
  try {
    log(`install into ${runtime} (Node ${process.versions.node}, ${process.platform}-${process.arch})`);
    mark('checks');
    store.ensureDir(runtime);
    const whole = source && !missingParts(source, dataDir).length;
    const need = whole ? Math.min(DISK_NEEDED[process.platform], sizeOf(source)) : DISK_NEEDED[process.platform];
    let free = null;
    try {
      const s = fs.statfsSync(paths.userPath(runtime));
      free = s.bavail * s.bsize;
    } catch {
      // unknown: go ahead
    }
    if (need && free !== null && free < need) throw new Error(`not enough free disk space: Call.md needs about ${Math.round(need / MB)} MB and ${Math.round(free / MB)} MB is free`);

    if (source) {
      log(`the packages, Electron and the capture program come from ${source}`);
      try {
        await copyRuntime(source, runtime, goOn);
      } catch (error) {
        // A repair can wait. A full disk has no room for a download either.
        if (addonOnly || error.code === 'ENOSPC') throw error;
        log(`that copy failed, so everything is downloaded: ${error.message}`);
        source = null;
        fs.rmSync(paths.userPath(runtime), { recursive: true, force: true, maxRetries: 3 });
        store.ensureDir(runtime);
      }
    }
    const deps = store.readJson(path.join(runtime, '.deps.json'));
    if (!(deps && deps.lock_sha256 === packagesHash() && fs.existsSync(paths.userPath(path.join(runtime, 'node_modules'))))) {
      mark('dependencies');
      for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(RECORDER_DIR, f), paths.userPath(path.join(runtime, f)));
      // A package the lockfile takes from the recorder's vendor folder (the SDK before its release) goes along.
      if (fs.existsSync(path.join(RECORDER_DIR, 'vendor'))) copyFolder(path.join(RECORDER_DIR, 'vendor'), path.join(runtime, 'vendor'));
      fs.rmSync(paths.userPath(path.join(runtime, '.installed.json')), { force: true });
      const npm = npmCommand();
      // --ignore-scripts: Electron and the capture program are separate steps below, with their own time limits
      const npmLogs = path.join(runtime, '.npm-logs');
      // Shorter waits than npm's own 10 and 60 seconds between tries, so no connection is said soon.
      const npmEnv = { ...env, npm_config_logs_dir: npmLogs, npm_config_fetch_retries: '2', npm_config_fetch_retry_mintimeout: '2000', npm_config_fetch_retry_maxtimeout: '10000' };
      try {
        await run(npm.cmd, [...npm.args, 'ci', '--omit=dev', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { viaCmd: npm.viaCmd, env: npmEnv });
      } catch (error) {
        const why = npmReason(npmLogs, error.output);
        if (why) log(`npm's own log: ${why}`);
        throw Object.assign(error, { output: `${why}\n${error.output || ''}` });
      } finally {
        fs.rmSync(paths.userPath(npmLogs), { recursive: true, force: true });
      }
      store.writeJson(path.join(runtime, '.deps.json'), { lock_sha256: packagesHash(), at: new Date().toISOString() });
    }

    if (!source || missingParts(runtime, dataDir).includes('electron')) {
      mark('electron');
      const temp = path.join(runtime, '.tmp');
      fs.rmSync(paths.userPath(temp), { recursive: true, force: true }); // a half download from a try that failed
      store.ensureDir(temp);
      const electronDir = electronDirOf(runtime);
      const until = Date.now() + 30 * 60_000;
      // A private temp folder, so the progress check sees only this download.
      const get = (cmd, args, opts) => run(cmd, args, {
        env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp },
        timeoutMs: Math.max(1000, until - Date.now()),
        stallMs,
        probe: () => sizeOf(temp) + sizeOf(path.join(electronDir, 'dist')),
        ...opts,
      });
      try {
        await get(process.execPath, [paths.userPath(path.join(electronDir, 'install.js'))]);
      } catch (error) {
        if (process.platform !== 'win32') throw error;
        try {
          await get(process.execPath, [SELF, '--electron', runtime], { env });
          if (fs.existsSync(paths.userPath(path.join(temp, 'electron.zip')))) await unpackElectron({ dataDir, runtime, run: get });
        } catch (second) {
          if (!second.unpack && !String(second.output).includes(UNPACKER)) throw error;
          throw Object.assign(second, { fallback: true });
        }
      }
      fs.rmSync(paths.userPath(temp), { recursive: true, force: true, maxRetries: 3 });
    }

    if (!fs.existsSync(paths.userPath(runtimeFiles(runtime).capture))) {
      mark('capture');
      for (let attempt = 1; ; attempt += 1) {
        try {
          await run(process.execPath, [SELF, '--capture', runtime], { timeoutMs: 20 * 60_000 });
          break;
        } catch (error) {
          if (attempt >= 2 || !/Checksum mismatch|stalled|took too long|cut off|ECONNRESET|socket hang up/i.test(`${error.output} ${error.message}`)) throw error;
          log('the capture download failed; trying once more');
        }
      }
    }

    if (process.platform === 'darwin' && !addonOnly) {
      mark('app');
      // ~/Applications/Call.md.app. While a recorder runs from it, it is built when that one has quit
      // (the next start does it). A failure is kept in app.json (the doctor shows it), and the
      // recorder then runs as Electron.app.
      const built = buildMacApp(dataDir, runtime, { log });
      if (!built.ok) log(`app: ${built.error}`);
    }

    const lacks = partProblems(missingParts(runtime, dataDir));
    if (lacks.length) throw Object.assign(new Error(`the install finished, but ${lacks.join(', ')}`), { plain: true });
    const addon = addAddon(runtime, log);
    if (addonOnly) {
      // Worth a new folder only when the addon really works here, tried in a process of its own.
      if (addon) throw new Error(addon);
      await goOn();
      const key = diskKey(runtime);
      if (key === `${process.platform}-${process.arch}`) probeAddon({ runtimeDir: runtime, key, release: release.RELEASE });
      else log(`disk addon: the ${key} one is in place. This Node (${process.arch}) cannot try it`);
    }

    const lockJson = JSON.parse(fs.readFileSync(path.join(RECORDER_DIR, 'package-lock.json'), 'utf8'));
    store.writeJson(path.join(runtime, '.installed.json'), {
      lock_sha256: hash,
      electron: lockJson.packages['node_modules/electron'].version,
      videodb: lockJson.packages['node_modules/videodb'].version,
      capture: captureInstalled(runtime),
      ...(release.diskIdentity() ? { disk: { version: release.RELEASE.disk.version, installed: !diskProblem(runtime) } } : {}),
      installed_at: new Date().toISOString(),
    });
    installed = true;
    // From here on the next start uses it. A recorder that runs keeps the folder it started from.
    if (addonOnly) markDiskRepair(dataDir);
    if (repair) repointLaunch(dataDir, runtime);
    log(`runtime ready${repair ? ` (a repair of ${active.dir})` : ''}`);
    status({ status: 'ready', step: null, runtime });
    return true;
  } catch (error) {
    if (addonOnly) {
      log(`disk addon repair: ${error.stack || error}`);
      if (installed) return true;
      try {
        if (!error.busy) markDiskRepair(dataDir, error.message); // giving way is not a failed try
        fs.rmSync(paths.userPath(runtime), { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // the next try starts by clearing it
      }
      return false;
    }
    const text = `${error.output || ''}\n${error.message}`;
    const why = error.plain ? { cause: error.message, hint: '' } : error.fallback ? explainFallback(error, text, { dataDir }) : explainFailure(text, step, { dataDir });
    log(`install failed at ${step}: ${error.stack || error}`);
    try {
      status({ status: 'failed', step, runtime, error: why.cause, hint: why.hint, detail: text.trim().slice(-1500) });
    } catch {
      // the log has it
    }
    process.exitCode = 1;
    return false;
  } finally {
    clearInterval(beat);
    lock.release();
  }
}

/**
 * Open the recorder, or move a running older one to this version. While it is
 * busy (recording, saving, the coach review) one worker waits and tries again.
 */
async function settle({ dataDir, log, waitIdleMs, pollMs }) {
  const until = Date.now() + waitIdleMs;
  let waiter = null;
  try {
    for (;;) {
      const live = await liveRecorder(dataDir);
      if (live) {
        if (!recorderOutdated(live.endpoint)) return;
        const r = await restartIfOutdated(dataDir, { live, log });
        log(`update: ${r}`);
        if (r !== 'busy' || Date.now() > until) return;
        waiter = waiter || acquireLock(path.join(dataDir, 'update-wait.lock'), { staleMs: Math.max(5 * 60_000, 3 * pollMs) });
        if (!waiter) return; // another worker is already waiting
        waiter.beat();
        await sleep(pollMs);
        continue;
      }
      if (quitByUser(dataDir)) {
        log('not opening the recorder: the user quit it');
        return;
      }
      const r = await startRecorder(dataDir, { log });
      log(`open: ${r.state}${r.message ? ` (${r.message})` : ''}`);
      return;
    }
  } finally {
    if (waiter) waiter.release();
  }
}

export function openInstallLog(dataDir) {
  const logFile = installLogFile(dataDir);
  const previousLog = paths.userPath(`${logFile}.1`);
  store.ensureDir(path.dirname(logFile));
  try {
    if (fs.statSync(paths.userPath(logFile)).size > 512 * 1024) fs.renameSync(paths.userPath(logFile), paths.userPath(previousLog));
  } catch {
    // no log yet
  }
  return (line) => fs.appendFileSync(paths.userPath(logFile), `${new Date().toISOString()} ${line}\n`);
}

async function main(args) {
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes('--capture')) {
    await captureMode(path.resolve(flag('--capture')));
    return;
  }
  if (args.includes('--electron')) {
    await electronMode(path.resolve(flag('--electron'))).catch(endWith);
    return;
  }
  const dataDir = resolveDataDir(flag('--data'));
  const log = openInstallLog(dataDir);
  const status = (patch) => writeInstallStatus(dataDir, patch);
  try {
    const support = platformSupport();
    if (!support.ok) {
      status({ status: 'unsupported', step: null, error: support.message });
      return;
    }
    if (standaloneApp()) {
      // The standalone app carries its own recorder: nothing to install, build or update here.
      // Open it, unless the user quit it.
      if (!args.includes('--no-launch')) {
        const r = await ensureRecorder(dataDir, { reopen: false });
        log(`the Call.md app is installed: ${r.state}${r.message ? ` (${r.message})` : ''}`);
      }
      return;
    }
    const node = nodeSupport();
    if (!node.ok) {
      log(node.message);
      status({ status: 'failed', step: 'checks', error: `Node.js ${node.version} is too old (Call.md needs 22.12 or newer)`, hint: 'Install the current Node.js LTS from nodejs.org' });
      process.exitCode = 1;
      return;
    }
    if (!runtimeState(dataDir).ready) {
      const before = installStatus(dataDir);
      if (before.failed && !before.retryDue && !args.includes('--force')) {
        log(`not trying again before ${before.retryAt}: the last install failed (${before.error})`);
        return;
      }
      if (!(await install({ dataDir, log, status, stallMs: Number(flag('--stall-ms')) || 3 * 60_000 }))) return;
    }
    if (!args.includes('--no-launch')) {
      await settle({ dataDir, log, waitIdleMs: Number(flag('--wait-idle-ms')) || 3 * 60 * 60_000, pollMs: Number(flag('--poll-ms')) || 30_000 });
    }
    // After the start, which never waits for this, and not while a meeting is recorded or saved.
    const force = args.includes('--force');
    if (diskRepairDue(dataDir, { force })) {
      if (await busyNow(dataDir)) log('the disk addon is repaired another time: the recorder is busy');
      else await install({ dataDir, log, status, addonOnly: true, force });
    }
  } catch (error) {
    log(`installer error: ${error.stack || error}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2));
