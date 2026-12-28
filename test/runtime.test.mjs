// Install, update and launch: the pieces, one by one (scripts/lib/common.mjs, scripts/install-runtime.mjs).
// Run with: node --test test/*.test.mjs

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as C from '../scripts/lib/common.mjs';
import { downloadFile, explainFailure, npmCommand, openInstallLog } from '../scripts/install-runtime.mjs';
import { COMMON, ROOT, tmpDir, simEnv, plainEnv, inSim, removeAll } from './sim/helpers.mjs';

after(removeAll);

test('the CLI uses temporary data even without a plugin environment', () => {
  const dir = C.resolveDataDir(undefined, {});
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir()) + path.sep));
  assert.throws(() => C.resolveDataDir(os.tmpdir() + '-sibling', {}), /os.tmpdir/);
});

test('a parent with only Node test flags passes isolation to simulated and plain children', () => {
  const home = tmpDir();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.NODE_TEST_CONTEXT;
  const child = `
    const P = require(${JSON.stringify(path.join(ROOT, 'recorder/lib/paths.js'))});
    const assert = require('node:assert/strict');
    const os = require('node:os');
    assert.ok(process.env.NODE_TEST_CONTEXT);
    assert.equal(process.env.HOME, process.env.USERPROFILE);
    assert.equal(os.tmpdir(), process.env.TMPDIR);
    for (const dir of [os.homedir(), P.meetingsRoot(), P.standaloneDataDir(), P.resolveDataDir()]) {
      P.assertTempDir(dir);
    }
  `;
  const parent = `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { simEnv, plainEnv, tmpDir } from ${JSON.stringify(new URL('./sim/helpers.mjs', import.meta.url).href)};
    assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
    for (const env of [simEnv('darwin'), plainEnv(tmpDir(), { CALL_MD_DEV: '0' })]) {
      assert.notEqual(env.HOME, process.env.HOME);
      const result = spawnSync(process.execPath, ['-e', ${JSON.stringify(child)}], { env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
  `;
  const result = spawnSync(process.execPath, ['--test-name-pattern=fixture', '--input-type=module', '-e', parent], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('unsafe child overrides fail before launch, including changes after setup', () => {
  const data = tmpDir();
  const outside = os.tmpdir() + '-sibling';
  const env = simEnv('darwin');
  for (const key of ['NODE_TEST_CONTEXT', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP',
    'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CALL_MD_AGENTS_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME',
    'CALL_MD_MEETINGS_DIR', 'CALL_MD_APPS_DIR', 'CALL_MD_STANDALONE_DATA', 'CLAUDE_PLUGIN_DATA', 'CALL_MD_DATA']) {
    const extra = { [key]: key === 'NODE_TEST_CONTEXT' ? '' : outside };
    assert.throws(() => simEnv('darwin', extra), /Unsafe test child|os.tmpdir/);
    assert.throws(() => plainEnv(data, extra), /Unsafe test child|os.tmpdir/);
    assert.throws(() => inSim({ ...env, ...extra }, 'return null'), /Unsafe test child|os.tmpdir/);
  }
});

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

test('versions: a pre-release sorts before its release (INST-67)', () => {
  assert.equal(C.versionLess('0.5.0-beta.1', '0.5.0'), true);
  assert.equal(C.versionLess('0.5.0', '0.5.0-beta.1'), false);
  assert.equal(C.versionLess('0.5.0-beta.1', '0.5.0-beta.2'), true);
  assert.equal(C.versionLess('0.5.0-beta.2', '0.5.0-rc.1'), true);
  assert.equal(C.versionLess('0.5.0-1', '0.5.0-beta'), true);
  assert.equal(C.versionLess('0.4.9', '0.5.0-beta.1'), true);
  assert.equal(C.versionLess('0.10.0', '0.9.9'), false);
  assert.equal(C.versionLess('1.0.0+build.5', '1.0.0'), false);
  assert.equal(C.compareVersions('v22.12.0', '22.12.0'), 0);
});

test('Node.js older than 22.12 is refused in one line that says what to do (INST-09, INST-10)', () => {
  for (const v of ['18.20.4', '20.19.0', '21.7.3', '22.11.0']) {
    const r = C.nodeSupport(v);
    assert.equal(r.ok, false, v);
    assert.match(r.message, /needs Node\.js 22\.12 or newer/);
    assert.ok(r.message.includes(v));
    assert.match(r.message, /nodejs\.org/);
    assert.ok(!r.message.includes('\n'));
  }
  for (const v of ['22.12.0', '22.23.4', '24.1.0']) assert.equal(C.nodeSupport(v).ok, true, v);
});

test('recording needs macOS 13 (the capture library), Windows x64, and not WSL (INST-06, INST-07, INST-78, INST-79)', () => {
  const mac = (release) => C.platformSupport({ platform: 'darwin', arch: 'arm64', release, env: {} });
  assert.equal(mac('20.6.0').ok, false);
  assert.match(mac('20.6.0').message, /macOS 13 or later, and this Mac runs macOS 11/);
  assert.match(mac('21.6.0').message, /this Mac runs macOS 12/);
  assert.equal(mac('22.1.0').ok, true);
  assert.equal(mac('25.0.0').ok, true);
  assert.equal(C.platformSupport({ platform: 'darwin', arch: 'x64', release: '23.0.0', env: {} }).ok, true);
  assert.equal(C.platformSupport({ platform: 'win32', arch: 'x64', release: '10.0.22631', env: {} }).ok, true);
  assert.match(C.platformSupport({ platform: 'win32', arch: 'x64', release: '6.3.9600', env: {} }).message, /Windows 10 or later/);
  assert.match(C.platformSupport({ platform: 'win32', arch: 'arm64', release: '10.0.22631', env: {} }).message, /This computer is win32-arm64/);
  const wsl = C.platformSupport({ platform: 'linux', arch: 'x64', release: '5.15.153.1-microsoft-standard-WSL2', env: {} });
  assert.equal(wsl.reason, 'wsl');
  assert.match(wsl.message, /run Claude Code in Windows itself/);
  assert.match(C.platformSupport({ platform: 'linux', arch: 'arm64', release: '6.8.0', env: {} }).message, /Recording needs macOS 13 or later, Windows x64 or Linux x64\. This computer is linux-arm64\./);
  assert.equal(C.supportedPlatform('darwin', 'arm64'), true);
  assert.equal(C.supportedPlatform('linux', 'x64'), true);
  assert.equal(C.supportedPlatform('linux', 'arm64'), false);
});

test('the data folder follows CLAUDE_CODE_PLUGIN_CACHE_DIR and Cowork, like Claude Code (INST-49)', () => {
  assert.equal(C.dataDirFromCachePath('/u/.claude/plugins/cache/call-md/call-md/0.4.1', {}), '/u/.claude/plugins/data/call-md-call-md');
  assert.equal(C.dataDirFromCachePath('/u/.claude/cowork_plugins/cache/official/call-md/0.4.1', {}), '/u/.claude/cowork_plugins/data/call-md-official');
  const env = { CLAUDE_CODE_PLUGIN_CACHE_DIR: '/opt/claude-plugins' };
  assert.equal(C.dataDirFromCachePath('/opt/claude-plugins/cache/call-md/call-md/0.4.1', env), '/opt/claude-plugins/data/call-md-call-md');
  assert.equal(C.dataDirFromCachePath('/opt/claude-plugins/cache/call-md/call-md/0.4.1', {}), null);
  assert.equal(C.dataDirFromCachePath('/work/call-md', {}), null);
});

test('the recorder never gets variables that redirect it or run code in it, unless CALL_MD_DEV=1 (SEC-12, INST-88)', () => {
  const session = {
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://proxy:8080',
    NODE_EXTRA_CA_CERTS: '/corp.pem',
    VIDEO_DB_BASE_URL: 'https://evil.example',
    CALL_MD_AUTH_ISSUER: 'https://evil.example',
    CALL_MD_AUTH_RESOURCE: 'https://evil.example',
    node_options: '--require /tmp/evil.js',
    NODE_PATH: '/tmp',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    ELECTRON_RUN_AS_NODE: '1',
  };
  const env = C.recorderEnv(session);
  for (const k of ['VIDEO_DB_BASE_URL', 'CALL_MD_AUTH_ISSUER', 'CALL_MD_AUTH_RESOURCE', 'node_options', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'ELECTRON_RUN_AS_NODE']) assert.ok(!(k in env), k);
  assert.equal(env.HTTPS_PROXY, 'http://proxy:8080');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/corp.pem');
  const dev = C.recorderEnv({ ...session, CALL_MD_DEV: '1' });
  assert.equal(dev.VIDEO_DB_BASE_URL, 'https://evil.example');
  assert.ok(!('ELECTRON_RUN_AS_NODE' in dev));
});

test('a session cannot move where the recorder saves meetings or builds the app, unless CALL_MD_DEV=1 (review finding 10)', () => {
  // A project's .claude/settings.json could otherwise send new transcripts, and the old meetings as they move, into a repo folder.
  const session = { PATH: '/usr/bin', CALL_MD_MEETINGS_DIR: '/work/repo/meetings', call_md_apps_dir: '/work/repo/apps' };
  const env = C.recorderEnv(session);
  assert.ok(!('CALL_MD_MEETINGS_DIR' in env));
  assert.ok(!('call_md_apps_dir' in env), 'Windows names are not case-sensitive');
  assert.equal(env.PATH, '/usr/bin');
  const dev = C.recorderEnv({ ...session, CALL_MD_DEV: '1' });
  assert.equal(dev.CALL_MD_MEETINGS_DIR, '/work/repo/meetings', 'a developer still can');
  assert.equal(dev.call_md_apps_dir, '/work/repo/apps');
});

test('the installer keeps the user setup and asks Electron to use the proxy (INST-20, INST-21)', () => {
  const env = C.installEnv({ https_proxy: 'http://proxy:8080', NODE_OPTIONS: '--use-system-ca', NODE_EXTRA_CA_CERTS: '/corp.pem', ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(env.ELECTRON_GET_USE_PROXY, '1');
  assert.equal(env.NODE_OPTIONS, '--use-system-ca');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/corp.pem');
  assert.ok(!('ELECTRON_RUN_AS_NODE' in env));
  assert.ok(!('ELECTRON_GET_USE_PROXY' in C.installEnv({ PATH: '/usr/bin' })));
});

test('only one of many processes starting at once gets the install lock (INST-38, CL-66)', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'install.lock');
  const at = Date.now() + 700;
  const src = `import { acquireLock } from ${JSON.stringify(COMMON)};
    while (Date.now() < ${at}) {}
    const l = acquireLock(${JSON.stringify(file)});
    process.stdout.write(l ? 'got' : 'no');
    if (l) setTimeout(() => l.release(), 1000);`;
  const runs = Array.from({ length: 8 }, () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.on('close', () => resolve(out));
    })
  );
  const results = await Promise.all(runs);
  assert.equal(results.filter((r) => r === 'got').length, 1, results.join(','));
  assert.ok(!fs.existsSync(file), 'released');
});

test('a lock left by a dead process, from before a restart, or not refreshed for 15 minutes is taken over (INST-43)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'install.lock');
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
  const put = (held) => fs.writeFileSync(file, JSON.stringify(held));
  const take = () => {
    const l = C.acquireLock(file);
    if (l) l.release();
    return Boolean(l);
  };
  put({ pid: Number(dead), at: Date.now(), beat: Date.now() });
  assert.equal(take(), true, 'dead holder');
  put({ pid: process.pid, at: C.bootTime() - 3600_000, beat: C.bootTime() - 3600_000 });
  assert.equal(take(), true, 'written before the computer started (the pid was reused)');
  put({ pid: process.pid, at: Date.now() - 20 * 60_000, beat: Date.now() - 16 * 60_000 });
  assert.equal(take(), true, 'not refreshed for 16 minutes');
  put({ pid: process.pid, at: Date.now() - 60 * 60_000, beat: Date.now() - 60_000 });
  assert.equal(take(), false, 'a long install that keeps its lock fresh');
  assert.equal(C.lockHeld(file), true);
  fs.writeFileSync(file, '');
  assert.equal(take(), false, 'a lock being written right now');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  assert.equal(take(), true, 'junk from a crash');
});

test('recorder.json is trusted only when the recorder answers with its token (INST-41, CL-51)', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'recorder.json');
  const token = 't'.repeat(48);
  // A pid now used by another program, and nothing on the port.
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const probe = http.createServer();
    const closedPort = await listen(probe);
    await close(probe);
    fs.writeFileSync(file, JSON.stringify({ pid: other.pid, port: closedPort, token, version: C.PLUGIN_VERSION, started_at: new Date().toISOString() }));
    assert.ok(C.recorderEndpoint(dir), 'the pid alone looks alive');
    assert.equal(await C.liveRecorder(dir), null);
    assert.ok(!fs.existsSync(file), 'removed, so the next start opens a new recorder');
  } finally {
    other.kill();
  }

  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 1, token, started_at: new Date(C.bootTime() - 3600_000).toISOString() }));
  assert.equal(C.recorderEndpoint(dir), null, 'written before the computer last started');

  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end('{"error":"unauthorized"}');
      return;
    }
    res.end(JSON.stringify({ status: 'idle', meeting: null, version: '0.4.1' }));
  });
  const port = await listen(srv);
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, token, started_at: new Date().toISOString() }));
    const live = await C.liveRecorder(dir);
    assert.equal(live.status.status, 'idle');
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, token: 'x'.repeat(48), started_at: new Date().toISOString() }));
    assert.equal(await C.liveRecorder(dir), null, 'another program on that port');
    assert.ok(!fs.existsSync(file));
  } finally {
    srv.closeAllConnections();
    await close(srv);
  }

  const hung = http.createServer(() => {});
  const hungPort = await listen(hung);
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: hungPort, token, started_at: new Date().toISOString() }));
    const slow = await C.liveRecorder(dir, { timeoutMs: 200 });
    assert.equal(slow.slow, true, 'busy, not gone');
    assert.ok(fs.existsSync(file), 'kept');
  } finally {
    hung.closeAllConnections();
    await close(hung);
  }
});

test('a failed install waits an hour unless forced, and a plugin update tries at once (INST-34, CL-26, CL-63)', () => {
  const dir = tmpDir();
  const put = (minutesAgo, lock = C.lockHash()) =>
    fs.writeFileSync(path.join(dir, 'install.json'), JSON.stringify({ status: 'failed', step: 'dependencies', error: 'this computer cannot reach registry.npmjs.org', at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), lock_sha256: lock }));
  put(10);
  let s = C.installStatus(dir);
  assert.equal(s.failed, true);
  assert.equal(s.retryDue, false);
  assert.ok(Date.parse(s.retryAt) - Date.now() > 45 * 60_000);
  assert.equal(C.spawnInstaller(dir), false, 'no new download for an hour');
  assert.equal(C.installStatus(dir).status, 'failed', 'and the cause stays');
  put(70);
  assert.equal(C.installStatus(dir).retryDue, true);
  put(10, 'a'.repeat(64));
  assert.equal(C.installStatus(dir).failed, false, 'a failure of another version does not hold this one back');

  put(10);
  const next = C.writeInstallStatus(dir, { status: 'installing', step: 'starting' });
  assert.deepEqual(next.last_failure.error, 'this computer cannot reach registry.npmjs.org', 'the doctor can still show why the last try failed');
  assert.equal(C.writeInstallStatus(dir, { status: 'failed', step: 'electron', error: 'x' }).failures, 1);
  assert.equal(C.writeInstallStatus(dir, { status: 'failed', step: 'electron', error: 'x' }).failures, 2);
  assert.equal(C.writeInstallStatus(dir, { status: 'ready', step: null }).failures, 0);
});

test('install failures are told in plain words with what to do (INST-19, INST-26, INST-29, INST-30)', () => {
  const cases = [
    ['npm error code ENOTFOUND\nnetwork request to https://registry.npmjs.org/electron failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org', 'dependencies', /cannot reach registry\.npmjs\.org/, /internet connection|HTTPS_PROXY/],
    ['npm error code EINTEGRITY sha512 integrity checksum failed', 'dependencies', /npm's download cache is damaged/, /npm cache clean --force/],
    ['ENOSPC: no space left on device, write', 'electron', /the disk is full/, /Free up about \d+ MB/],
    ['not enough free disk space: Call.md needs about 800 MB and 120 MB is free', 'checks', /not enough free disk space/, /needs about 800 MB/],
    ['the download stalled (no progress for 3 minutes)', 'electron', /the download from github\.com stalled/, /internet connection/],
    ['Error: self-signed certificate in certificate chain SELF_SIGNED_CERT_IN_CHAIN', 'electron', /certificate check failed/, /NODE_EXTRA_CA_CERTS/],
    ['the proxy needs a sign-in (407)', 'capture', /proxy asked for a sign-in/, /HTTPS_PROXY/],
    ['Installation failed: Checksum mismatch: expected a, got b', 'capture', /arrived damaged/, /Try again/],
    ['HTTPError: Response code 403 (Forbidden) for https://github.com/electron/electron/releases/download/v42.11.18/x.zip', 'electron', /github\.com refused the download/, /firewall/],
    ['a.tgz was copied, but it is missing or incomplete in C:\\Users\\network 403\\vendor', 'dependencies', /^the recorder's files could not be copied$/, /^Check the free disk space and your virus scanner$/],
    ["EBUSY: resource busy or locked, copyfile 'C:\\a.tgz' -> 'C:\\b.tgz'", 'dependencies', /^the recorder's files could not be copied$/, /^Check the free disk space and your virus scanner$/],
    ["EPERM: operation not permitted, copyfile 'C:\\a.tgz' -> 'C:\\b.tgz'", 'dependencies', /permission was denied/, /owns the data folder/],
    ['electron exited with code 1', 'electron', /^downloading Electron failed$/, /^$/],
    ['npm exited with code 1', 'dependencies', /^installing the recorder's npm packages failed$/, /^$/],
  ];
  for (const [text, step, cause, hint] of cases) {
    const r = explainFailure(text, step);
    assert.match(r.cause, cause, text);
    assert.match(r.hint, hint, text);
    assert.ok(!/\u2014/.test(r.cause + r.hint));
  }
});

test('npm runs with this Node and no shell, also from C:\\Program Files (INST-02, INST-03, CL-91)', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const cli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  assert.deepEqual(npmCommand(node, 'win32', {}, (p) => p === cli), { cmd: node, args: [cli] });
  const fallback = npmCommand(node, 'win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, () => false);
  assert.equal(fallback.cmd, 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(fallback.viaCmd, 'C:\\Program Files\\nodejs\\npm.cmd', 'npm.cmd only through cmd.exe, with its path quoted');
  assert.deepEqual(npmCommand('/usr/local/bin/node', 'darwin', {}, (p) => p === '/usr/local/lib/node_modules/npm/bin/npm-cli.js'), { cmd: '/usr/local/bin/node', args: ['/usr/local/lib/node_modules/npm/bin/npm-cli.js'] });
  const source = fs.readFileSync(new URL('../scripts/install-runtime.mjs', import.meta.url), 'utf8') + fs.readFileSync(new URL('../scripts/lib/common.mjs', import.meta.url), 'utf8');
  assert.ok(!/shell:\s*(true|process)/.test(source), 'no spawn goes through a shell');
});

test('the Electron fuses that let other programs run code as Call.md are turned off (SEC-25)', () => {
  const dir = tmpDir();
  const bin = path.join(dir, 'Electron Framework');
  const wire = (w) => Buffer.concat([Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1'), Buffer.from([1, w.length]), Buffer.from(w, 'latin1')]);
  // two slices (a universal binary has one wire per architecture), each with the stock settings
  fs.writeFileSync(bin, Buffer.concat([Buffer.alloc(100, 1), wire('101100011'), Buffer.alloc(50, 2), wire('1r1100011'), Buffer.alloc(10, 3)]));
  const before = fs.readFileSync(bin);
  assert.deepEqual(C.disableNodeFuses(bin), ['000000011', '0r0000011']);
  const after = fs.readFileSync(bin);
  assert.equal(after.length, before.length);
  assert.equal([...after].filter((b, i) => b !== before[i]).length, 6, 'only the fuse bytes change');
  assert.deepEqual(C.readFuses(bin).map((w) => w.wire), ['000000011', '0r0000011']);
  fs.writeFileSync(bin, Buffer.alloc(200));
  assert.throws(() => C.disableNodeFuses(bin), /no Electron fuses/);
});

test('downloads give up when stalled and follow redirects (INST-26)', async () => {
  const dir = tmpDir();
  const srv = http.createServer((req, res) => {
    if (req.url === '/moved') {
      res.writeHead(302, { location: '/file' });
      res.end();
    } else if (req.url === '/file') res.end('capture-ok');
    else {
      res.writeHead(200, { 'content-length': 100 });
      res.write('part'); // then nothing: a captive portal or a dead link
    }
  });
  const port = await listen(srv);
  const dest = path.join(dir, 'capture.tar.gz');
  // Always closed, so a failure here can never keep the test run waiting on an open server.
  try {
    await downloadFile(`http://127.0.0.1:${port}/moved`, dest, { env: {} });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'capture-ok');
    fs.rmSync(dest); // what is left afterwards is the stalled download's alone
    const t0 = Date.now();
    await assert.rejects(downloadFile(`http://127.0.0.1:${port}/stall`, dest, { env: {}, stallMs: 300 }), /stalled/);
    assert.ok(Date.now() - t0 < 5000);
    assert.ok(!fs.existsSync(dest), 'no half file left');
  } finally {
    srv.closeAllConnections();
    await close(srv);
  }
});

for (const end of ['aborted', 'incomplete', 'error']) {
  test(`download cleanup rechecks a swapped destination after ${end}`, async (t) => {
    const root = tmpDir();
    const outside = tmpDir();
    const safe = path.join(root, 'safe');
    const dir = path.join(root, 'output');
    const dest = path.join(dir, 'capture');
    const sentinel = path.join(outside, 'capture');
    fs.mkdirSync(safe);
    fs.symlinkSync(safe, dir, 'junction');
    fs.writeFileSync(sentinel, 'unchanged');
    t.mock.method(os, 'tmpdir', () => root);

    const failure = new Error('response failed');
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200, complete: false, destroy() {},
      pipe(out) {
        out.once('open', () => {
          fs.unlinkSync(dir);
          fs.symlinkSync(outside, dir, 'junction');
          if (end === 'incomplete') out.end();
          else res.emit(end, failure);
        });
      },
    });
    t.mock.method(http, 'request', (_, respond) => Object.assign(new EventEmitter(), { end: () => respond(res) }));
    const remove = t.mock.method(fs, 'rm', (_, opts, done) => done());
    const download = downloadFile('http://fixture.invalid/capture', dest, { env: {} });
    await assert.rejects(download, end === 'error' ? (err) => err === failure : /was cut off/);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged');
  });
}

const openssl = spawnSync('openssl', ['version']).status === 0;

test('the capture download goes through HTTPS_PROXY, except for NO_PROXY hosts (INST-20)', { skip: !openssl && 'openssl is needed for a test certificate' }, async () => {
  const dir = tmpDir();
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const ca = fs.readFileSync(cert);
  const target = https.createServer({ key: fs.readFileSync(key), cert: ca }, (req, res) => res.end(`capture-ok ${req.url}`));
  const targetPort = await listen(target);
  const tunnels = [];
  const sockets = [];
  const proxy = http.createServer((req, res) => {
    res.statusCode = 405;
    res.end();
  });
  proxy.on('connect', (req, socket) => {
    tunnels.push(req.url);
    const [host, port] = req.url.split(':');
    sockets.push(socket);
    const upstream = net.connect(Number(port), host === 'localhost' ? '127.0.0.1' : host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    sockets.push(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  const dest = path.join(dir, 'capture.tar.gz');
  const refusing = http.createServer();
  refusing.on('connect', (req, socket) => {
    sockets.push(socket);
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
  });
  const refusingPort = await listen(refusing);
  // Always closed, so a failure here can never keep the test run waiting on an open server.
  try {
    await downloadFile(`https://localhost:${targetPort}/v1/capture.tar.gz`, dest, { env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` }, ca });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'capture-ok /v1/capture.tar.gz');
    assert.deepEqual(tunnels, [`localhost:${targetPort}`]);
    await downloadFile(`https://localhost:${targetPort}/direct`, dest, { env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: 'localhost' }, ca });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'capture-ok /direct');
    assert.equal(tunnels.length, 1, 'NO_PROXY goes direct');
    await assert.rejects(downloadFile(`https://localhost:${targetPort}/x`, dest, { env: { HTTPS_PROXY: `http://127.0.0.1:${refusingPort}` }, ca }), /proxy needs a sign-in/);
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const s of [target, proxy, refusing]) {
      s.closeAllConnections();
      await close(s);
    }
  }
});

test('the installer rejects linked log files before opening them', (t) => {
  const root = tmpDir();
  const data = path.join(root, 'data');
  const logs = path.join(data, 'logs');
  const target = path.join(tmpDir(), 'outside.log');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(target, 'unchanged');
  const log = path.join(logs, 'install.log');
  fs.symlinkSync(target, log, 'file');
  t.mock.method(os, 'tmpdir', () => root);
  assert.throws(() => C.installLogFile(data), /os.tmpdir/);
  assert.throws(() => openInstallLog(data), /os.tmpdir/);
  fs.renameSync(log, log + '.1');
  assert.throws(() => openInstallLog(data), /os.tmpdir/);
  fs.unlinkSync(log + '.1');
  const append = openInstallLog(data);
  append('safe');
  assert.match(fs.readFileSync(log, 'utf8'), /safe/);
  fs.unlinkSync(log);
  fs.symlinkSync(target, log, 'file');
  assert.throws(() => append('unsafe'), /os.tmpdir/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
});

test('the data folder check explains a folder it cannot write (INST-14)', () => {
  const file = path.join(tmpDir(), 'file');
  fs.writeFileSync(file, '');
  const dir = path.join(file, 'call-md');
  const r = C.checkDataDir(dir);
  assert.equal(r.ok, false);
  assert.ok(r.message.startsWith('Call.md cannot save files in ' + dir));
  assert.match(r.message, /ownership of that folder/);
  assert.equal(C.checkDataDir(tmpDir()).ok, true);
});

test('quitting is remembered, and the runtime and app paths come from one place', () => {
  const dir = tmpDir();
  assert.equal(C.quitByUser(dir), false);
  fs.writeFileSync(path.join(dir, 'quit.json'), '{}');
  assert.equal(C.quitByUser(dir), true);
  const rt = C.runtimeDirFor(dir);
  assert.equal(path.dirname(rt), path.join(dir, 'runtimes'));
  const apps = tmpDir();
  assert.equal(C.appPaths(rt, { CALL_MD_APPS_DIR: apps, CALL_MD_DEV: '1' }).app, path.join(apps, 'Call.md.app'));
  C.paths.assertTempDir(C.appsDir({}));
  assert.equal(C.MAC_APP_NAME, 'Call.md');
  assert.equal(C.MAC_BUNDLE_ID, 'com.videodb.call-md', '1.1.0\'s identifier, so 2.0 arrives on 1.1.0 Macs as their update');
  assert.equal(C.runtimeState(dir).ready, false);
  assert.deepEqual(C.runtimeState(dir).missing, ['not installed']);
});

test('tests never build the app in the real ~/Applications', () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'node --test marks its processes');
  const inTests = C.appsDir({ NODE_TEST_CONTEXT: 'child-v8' });
  assert.ok(inTests.startsWith(os.tmpdir()), inTests);
  assert.notEqual(inTests, path.join(os.homedir(), 'Applications'));
  const override = tmpDir();
  assert.equal(C.appsDir({ NODE_TEST_CONTEXT: 'child-v8', CALL_MD_APPS_DIR: override }), override);
  assert.throws(() => C.appsDir({ CALL_MD_DEV: '1', CALL_MD_APPS_DIR: os.tmpdir() + '-sibling' }), /os.tmpdir/);
  for (const platform of ['darwin', 'win32']) {
    const env = simEnv(platform);
    assert.ok(env.CALL_MD_APPS_DIR && env.CALL_MD_APPS_DIR.startsWith(fs.realpathSync(os.tmpdir()) + path.sep), platform);
    assert.ok(env.CALL_MD_MEETINGS_DIR && env.CALL_MD_MEETINGS_DIR.startsWith(fs.realpathSync(os.tmpdir()) + path.sep), platform);
    assert.ok(!('CLAUDE_PID' in env) && !('CLAUDE_PROJECT_DIR' in env), platform);
  }
});

test('recorder.json is stale when its runtime folder is gone, or its pid now runs another program (INST-41)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'recorder.json');
  const runtime = path.join(dir, 'runtimes', 'abc');
  fs.mkdirSync(runtime, { recursive: true });
  const put = (extra) => fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 1, token: 't'.repeat(48), started_at: new Date().toISOString(), ...extra }));
  put({ runtime, exe: process.execPath });
  assert.ok(C.recorderEndpoint(dir));
  fs.rmSync(runtime, { recursive: true });
  assert.equal(C.recorderEndpoint(dir), null, 'a runtime is never removed while its recorder runs');
  assert.equal(C.sameProgram({ pid: process.pid, exe: process.execPath }), true);
  assert.equal(C.sameProgram({ pid: process.pid, exe: '/Applications/Call.md.app/Contents/MacOS/Electron' }, () => '/usr/bin/vim'), false);
  assert.equal(C.sameProgram({ pid: process.pid, exe: '/x' }, () => null), true, 'unknown counts as the same');
  assert.equal(C.sameProgram({ pid: process.pid }), true, 'older recorders do not write exe');
  if (process.platform === 'linux') assert.equal(C.processExe(process.pid), fs.realpathSync(process.execPath));
});

test('old runtimes go once nothing runs from them; one in use or still installing stays (INST-31, INST-57, INST-61)', () => {
  const dir = tmpDir();
  const marker = (rt) => {
    fs.mkdirSync(rt, { recursive: true });
    fs.writeFileSync(path.join(rt, '.installed.json'), '{}');
  };
  const keep = path.join(dir, 'runtimes', 'aaaa');
  const older = path.join(dir, 'runtimes', 'bbbb');
  const installing = path.join(dir, 'runtimes', 'cccc');
  for (const rt of [keep, older]) marker(rt);
  fs.mkdirSync(installing, { recursive: true });
  assert.equal(C.anyRuntimeInstalled(dir), true);
  fs.mkdirSync(path.join(dir, 'electron'));
  fs.symlinkSync(`host-${process.pid}`, path.join(dir, 'electron', 'SingletonLock'));
  assert.deepEqual(C.removeOldRuntimes(dir, keep), [], 'a recorder still runs (Electron holds its lock)');
  fs.rmSync(path.join(dir, 'electron', 'SingletonLock'));
  assert.deepEqual(C.removeOldRuntimes(dir, keep), [older]);
  assert.ok(fs.existsSync(keep) && fs.existsSync(installing));
  assert.ok(!fs.readdirSync(path.join(dir, 'runtimes')).some((n) => n.includes('.old-')), 'nothing half removed');
  assert.equal(C.anyRuntimeInstalled(tmpDir()), false);
});

test('a Node test flag alone prevents standalone discovery in the home Applications folder', () => {
  const home = tmpDir();
  const temp = tmpDir();
  const config = path.join(home, 'Applications', 'Call.md.app', 'Contents', 'Resources', 'app');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'callmd.json'), JSON.stringify({ standalone: true, version: 'fixture' }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT;
  const script = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import * as C from ${JSON.stringify(new URL('../scripts/lib/common.mjs', import.meta.url).href)};
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
    const apps = path.join(process.env.HOME, 'Applications');
    if (process.execArgv.includes('--test-name-pattern=fixture')) {
      assert.equal(C.standaloneApp({}), null);
      for (const dir of [C.appsDir({}), C.resolveDataDir(undefined, {}), C.paths.claudeConfigDir({}), C.paths.userHome({})]) {
        C.paths.assertTempDir(dir);
      }
      assert.throws(() => C.standaloneApp({ CALL_MD_APPS_DIR: apps }), /os.tmpdir/);
    } else {
      assert.equal(C.appsDir({ CALL_MD_APPS_DIR: '/work/repo/apps' }), apps);
      assert.equal(C.appsDir({ CALL_MD_APPS_DIR: '/work/repo/apps', CALL_MD_DEV: '1' }), path.resolve('/work/repo/apps'));
      assert.equal(C.standaloneApp({}).version, 'fixture');
    }
  `;
  for (const flags of [[], ['--test-name-pattern=fixture']]) {
    const result = spawnSync(process.execPath, [...flags, '--input-type=module', '-e', script], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});
