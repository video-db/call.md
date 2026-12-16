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
// After a failure the cause goes to install.json (the session hook and the
// doctor show it) and the next try waits an hour, unless --force (ensure, doctor).
//
// Usage: node install-runtime.mjs --data <dir> [--no-launch] [--force]
//        node install-runtime.mjs --capture <runtime>   (internal: the capture download)

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import {
  RECORDER_DIR,
  resolveDataDir,
  store,
  lockHash,
  runtimeState,
  runtimeFiles,
  runtimeProblems,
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
  restartIfOutdated,
  quitByUser,
  startRecorder,
  standaloneApp,
  ensureRecorder,
  sleep,
  release,
} from './lib/common.mjs';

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
}

/** The version of the capture program a runtime was installed with: the pinned one, or the videodb package's own. */
function captureInstalled(runtime) {
  try {
    return release.captureVersion(JSON.parse(fs.readFileSync(paths.userPath(path.join(runtime, 'node_modules', 'videodb', 'package.json')), 'utf8')).binaryConfig);
  } catch {
    return null;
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

/** Install the runtime this plugin version needs, step by step. Returns true when it is ready. */
async function install({ dataDir, log, status, stallMs }) {
  const runtime = runtimeState(dataDir).dir;
  const lock = acquireLock(path.join(dataDir, 'install.lock'), { info: { runtime } });
  if (!lock) {
    log('another install is running');
    return false;
  }
  const logFile = installLogFile(dataDir);
  const beat = setInterval(() => lock.beat(), 30_000);
  const hash = lockHash();
  const env = { ...installEnv(), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', ELECTRON_GET_NO_PROGRESS: '1' };
  const run = (cmd, args, opts) => runStep(cmd, args, { cwd: runtime, env, log, logFile, ...opts });
  let step = 'checks';
  const mark = (s) => {
    step = s;
    status({ status: 'installing', step, runtime, pid: process.pid });
  };
  try {
    log(`install into ${runtime} (Node ${process.versions.node}, ${process.platform}-${process.arch})`);
    mark('checks');
    store.ensureDir(runtime);
    const need = DISK_NEEDED[process.platform];
    let free = null;
    try {
      const s = fs.statfsSync(paths.userPath(runtime));
      free = s.bavail * s.bsize;
    } catch {
      // unknown: go ahead
    }
    if (need && free !== null && free < need) throw new Error(`not enough free disk space: Call.md needs about ${Math.round(need / MB)} MB and ${Math.round(free / MB)} MB is free`);

    const deps = store.readJson(path.join(runtime, '.deps.json'));
    if (!(deps && deps.lock_sha256 === hash && fs.existsSync(paths.userPath(path.join(runtime, 'node_modules'))))) {
      mark('dependencies');
      for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(RECORDER_DIR, f), paths.userPath(path.join(runtime, f)));
      // A package the lockfile takes from the recorder's vendor folder (the SDK before its release) goes along.
      if (fs.existsSync(path.join(RECORDER_DIR, 'vendor'))) fs.cpSync(path.join(RECORDER_DIR, 'vendor'), paths.userPath(path.join(runtime, 'vendor')), { recursive: true });
      fs.rmSync(paths.userPath(path.join(runtime, '.installed.json')), { force: true });
      const npm = npmCommand();
      // --ignore-scripts: Electron and the capture program are separate steps below, with their own time limits
      await run(npm.cmd, [...npm.args, 'ci', '--omit=dev', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { viaCmd: npm.viaCmd });
      store.writeJson(path.join(runtime, '.deps.json'), { lock_sha256: hash, at: new Date().toISOString() });
    }

    mark('electron');
    const temp = path.join(runtime, '.tmp');
    fs.rmSync(paths.userPath(temp), { recursive: true, force: true }); // a half download from a try that failed
    store.ensureDir(temp);
    const electronDir = path.join(runtime, 'node_modules', 'electron');
    // A private temp folder, so the progress check sees only this download.
    await run(process.execPath, [paths.userPath(path.join(electronDir, 'install.js'))], {
      env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp },
      timeoutMs: 30 * 60_000,
      stallMs,
      probe: () => sizeOf(temp) + sizeOf(path.join(electronDir, 'dist')),
    });
    fs.rmSync(paths.userPath(temp), { recursive: true, force: true });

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

    if (process.platform === 'darwin') {
      mark('app');
      // ~/Applications/Call.md.app. While a recorder runs from it, it is built when that one has quit
      // (the next start does it). A failure is kept in app.json (the doctor shows it), and the
      // recorder then runs as Electron.app.
      const built = buildMacApp(dataDir, runtime, { log });
      if (!built.ok) log(`app: ${built.error}`);
    }

    const lockJson = JSON.parse(fs.readFileSync(path.join(RECORDER_DIR, 'package-lock.json'), 'utf8'));
    store.writeJson(path.join(runtime, '.installed.json'), {
      lock_sha256: hash,
      electron: lockJson.packages['node_modules/electron'].version,
      videodb: lockJson.packages['node_modules/videodb'].version,
      capture: captureInstalled(runtime),
      installed_at: new Date().toISOString(),
    });
    const missing = runtimeProblems(runtime, hash, dataDir);
    if (missing.length) {
      fs.rmSync(paths.userPath(path.join(runtime, '.installed.json')), { force: true });
      throw Object.assign(new Error(`the install finished, but ${missing.join(', ')}`), { plain: true });
    }
    log('runtime ready');
    status({ status: 'ready', step: null, runtime });
    return true;
  } catch (error) {
    const text = `${error.output || ''}\n${error.message}`;
    const why = error.plain ? { cause: error.message, hint: '' } : explainFailure(text, step, { dataDir });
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
  } catch (error) {
    log(`installer error: ${error.stack || error}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2));
