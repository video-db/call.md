'use strict';

// How the recorder starts (lib/startup.js): switches it refuses on Windows, Restart on Windows, system certificates.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const S = require('../lib/startup');

test('on Windows a debugging switch is refused unless CALL_MD_DEV=1; macOS leaves it to its starter', () => {
  const argv = (...extra) => ['C:\\call-md\\electron.exe', ...extra, 'C:\\plugin\\recorder\\main.js', '--data-dir=C:\\d'];
  assert.equal(S.refusedSwitch({ argv: argv('--remote-debugging-port=9222'), platform: 'win32' }), '--remote-debugging-port=9222');
  assert.equal(S.refusedSwitch({ argv: argv(), execArgv: ['--inspect-brk=0'], platform: 'win32' }), '--inspect-brk=0');
  assert.equal(S.refusedSwitch({ argv: argv('--inspect'), platform: 'win32' }), '--inspect');
  assert.equal(S.refusedSwitch({ argv: argv('--remote-debugging-port=9222'), platform: 'win32', env: { CALL_MD_DEV: '1' } }), null, 'development');
  assert.equal(S.refusedSwitch({ argv: argv('--remote-debugging-port=9222'), platform: 'linux' }), null, 'the app check on Linux');
  assert.equal(S.refusedSwitch({ argv: argv('--remote-debugging-port=9222'), platform: 'darwin' }), null, 'macOS: boot.js refuses it');
  assert.equal(S.refusedSwitch({ argv: argv('--no-sandbox', '--memory-credentials'), platform: 'win32' }), null);
  assert.equal(S.refusedSwitch({ argv: argv('--inspection-report'), platform: 'win32' }), null, 'only the switches themselves');
});

test('Restart on Windows starts the copy launch.json names, with its runtime, else this copy (INST-62)', () => {
  const data = 'C:\\Users\\A\\.claude\\plugins\\data\\call-md-call-md';
  const self = 'C:\\cache\\call-md\\0.4.1\\recorder\\main.js';
  const newer = 'C:\\cache\\call-md\\0.5.0\\recorder\\main.js';
  const there = new Set([newer, 'C:\\rt\\new']);
  const opts = (pointer) => ({ self, runtime: 'C:\\rt\\old', exists: (p) => there.has(p), readJson: (f) => (f === path.join(data, 'launch.json') ? pointer : null) });
  assert.deepEqual(S.relaunchArgs(data, opts({ main: newer, runtime: 'C:\\rt\\new' })), [newer, `--data-dir=${data}`, '--runtime=C:\\rt\\new']);
  assert.deepEqual(S.relaunchArgs(data, opts({ main: newer, runtime: 'C:\\rt\\gone' })), [newer, `--data-dir=${data}`, '--runtime=C:\\rt\\old'], 'a runtime that is gone: this one');
  assert.deepEqual(S.relaunchArgs(data, opts({ main: 'C:\\cache\\call-md\\0.3.0\\recorder\\main.js' })), [self, `--data-dir=${data}`, '--runtime=C:\\rt\\old'], 'a copy that is gone: this one');
  assert.deepEqual(S.relaunchArgs(data, opts({ main: 'C:\\evil.js' })), [self, `--data-dir=${data}`, '--runtime=C:\\rt\\old'], 'only a recorder');
  assert.deepEqual(S.relaunchArgs(data, opts(null)), [self, `--data-dir=${data}`, '--runtime=C:\\rt\\old']);
});

test('the system certificates join Node\'s defaults when Node can read them (INST-21)', () => {
  let set = null;
  const tls = {
    getCACertificates: (kind) => (kind === 'system' ? ['corp-root', 'shared'] : ['bundled', 'shared']),
    setDefaultCACertificates: (list) => {
      set = list;
    },
  };
  assert.equal(S.trustSystemCertificates(tls), 2);
  assert.deepEqual(set, ['bundled', 'shared', 'corp-root']);
  assert.equal(S.trustSystemCertificates({ getCACertificates: () => [] }), 0, 'an older Node: nothing changes');
  set = null;
  assert.equal(S.trustSystemCertificates({ ...tls, getCACertificates: (kind) => (kind === 'system' ? [] : ['bundled']) }), 0);
  assert.equal(set, null);
});

test('a second copy opened by a person gets the window; the plugin starting the recorder does not', () => {
  const S = require('../lib/startup');
  assert.equal(S.openedByPerson(['/Applications/Call.md.app/Contents/MacOS/Call.md']), true);
  assert.equal(S.openedByPerson(['C:\\Call.md\\Call.md.exe', '--allow-file-access-from-files']), true);
  assert.equal(S.openedByPerson(['electron', '/x/recorder/main.js', '--data-dir=/d', '--runtime=/r']), false);
  assert.equal(S.openedByPerson(['electron', '--runtime=/r']), false);
});

test('on Linux, a Wayland session with an X display runs through XWayland so always-on-top holds', () => {
  const wayland = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };
  assert.equal(S.ozonePlatform('linux', wayland), 'x11');
  assert.equal(S.ozonePlatform('linux', { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }), 'x11', 'session type alone');
  assert.equal(S.ozonePlatform('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), 'x11', 'Wayland display alone');
  assert.equal(S.ozonePlatform('linux', { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' }), null, 'no XWayland: stay on Wayland');
  assert.equal(S.ozonePlatform('linux', { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), null, 'the session type wins');
  assert.equal(S.ozonePlatform('linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), null, 'an X11 session');
  assert.equal(S.ozonePlatform('linux', {}), null);
  for (const platform of ['darwin', 'win32']) assert.equal(S.ozonePlatform(platform, wayland), null, platform);
});

test('an X display is reachable when a connect to its socket, or to 6000+N, answers', () => {
  const seen = [];
  const unix = (f) => { seen.push(f); return f === '/tmp/.X11-unix/X1'; };
  const tcp = (host, port) => { seen.push(`${host}:${port}`); return host === 'xhost' && port === 6002; };
  const r = (d) => S.xDisplayReachable(d, { unix, tcp });
  assert.equal(r(':1'), true);
  assert.equal(r(':1.0'), true, 'with a screen');
  assert.equal(r('unix:1'), true);
  assert.equal(r(':0'), false, 'nothing answers');
  assert.equal(r('xhost:2'), true);
  assert.equal(r('xhost:3'), false);
  assert.equal(r('other:2'), false);
  for (const bad of [undefined, '', 'nonsense', ':x']) assert.equal(r(bad), false, String(bad));
  assert.ok(seen.includes('xhost:6002') && seen.includes('/tmp/.X11-unix/X1'));
});

test('a socket file that nothing listens on is not a reachable X display', () => {
  const os = require('os');
  const fs = require('fs');
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x11-'));
  try {
    // A server killed without cleaning up leaves its socket file behind: the file is there, and the connect is refused.
    const left = spawnSync(process.execPath, ['-e', 'require("net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))', path.join(dir, 'X5')]);
    assert.ok(left.signal === 'SIGKILL' && fs.existsSync(path.join(dir, 'X5')), 'a stale socket file');
    assert.equal(S.xDisplayReachable(':5', { dir }), false);
    assert.equal(S.unixReachable(path.join(dir, 'X5')), false);
    assert.equal(S.xDisplayReachable(':6', { dir }), false, 'no file at all');
    // A live one answers.
    const net = require('net');
    const server = net.createServer();
    return new Promise((resolve, reject) => server.listen(path.join(dir, 'X7'), () => {
      try {
        assert.equal(S.xDisplayReachable(':7.0', { dir }), true);
      } catch (error) {
        reject(error);
        return;
      } finally {
        server.close();
      }
      resolve();
    })).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
});

test('the TCP check answers quickly: a listening port is reachable, a closed one is not', async () => {
  const net = require('net');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    assert.equal(S.tcpReachable('127.0.0.1', port), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const t = Date.now();
  assert.equal(S.tcpReachable('127.0.0.1', port), false, 'closed now');
  assert.ok(Date.now() - t < 2000);
  assert.equal(S.tcpReachable('127.0.0.1', port, { spawn: () => { throw new Error('no spawn'); } }), false);
});

test('the start runs again with the flag only when the X display answers, and never more than once', () => {
  const env = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };
  const argv = ['/opt/Call.md/call-md', '--data-dir=/d', '--taskbar-action=record', 'callmd://open?x=1'];
  const up = () => true, down = () => false;
  const go = S.ozoneStart({ platform: 'linux', env, argv, reachable: up });
  assert.deepEqual(go, { want: 'x11', relaunch: true, args: ['--data-dir=/d', '--taskbar-action=record', 'callmd://open?x=1', '--ozone-platform=x11'] },
    'the arguments after the program, in order, and the flag; not the program again');
  // an X display that does not answer: stay on Wayland and say why
  let asked;
  const unreachable = S.ozoneStart({ platform: 'linux', env, argv, reachable: (d) => { asked = d; return false; } });
  assert.deepEqual(unreachable, { want: 'x11', relaunch: false, why: 'the X display does not answer' });
  assert.equal(asked, ':0');
  assert.equal(S.ozoneStart({ platform: 'linux', env: { ...env, DISPLAY: undefined }, argv, reachable: up }).relaunch, false, 'no DISPLAY');
  // loop guards: the flag already in the arguments, or the marker in the environment
  for (const given of ['--ozone-platform=x11', '--ozone-platform=wayland', '--ozone-platform-hint=auto']) {
    const r = S.ozoneStart({ platform: 'linux', env, argv: [...argv, given], reachable: up });
    assert.equal(r.relaunch, false, given);
    assert.equal(r.why, 'asked already', given);
  }
  const marked = S.ozoneStart({ platform: 'linux', env: { ...env, [S.RELAUNCHED]: '1' }, argv, reachable: up });
  assert.deepEqual(marked, { want: 'x11', relaunch: false, why: 'asked already' });
  // a copy that was relaunched checks nothing again
  let checks = 0;
  S.ozoneStart({ platform: 'linux', env: { ...env, [S.RELAUNCHED]: '1' }, argv, reachable: () => { checks++; return true; } });
  assert.equal(checks, 0);
  // nothing to do elsewhere
  for (const [platform, e] of [['darwin', env], ['win32', env], ['linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }]]) {
    assert.deepEqual(S.ozoneStart({ platform, env: e, argv, reachable: () => assert.fail('not asked') }), { want: null, relaunch: false }, platform);
  }
});

test('a relaunched copy clears the marker, so a later start with no flag (the updater) runs again on X', () => {
  const env = { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' };
  const up = () => true;
  const first = S.ozoneStart({ platform: 'linux', env, argv: ['/opt/Call.md/call-md'], reachable: up });
  assert.equal(first.relaunch, true);
  env[S.RELAUNCHED] = '1'; // main.js sets it before relaunching, and the second copy inherits it
  const second = S.ozoneStart({ platform: 'linux', env, argv: ['/opt/Call.md/call-md', ...first.args], reachable: up });
  assert.deepEqual([second.relaunch, second.why], [false, 'asked already']);
  S.clearRelaunchMarker(env);
  assert.equal(env[S.RELAUNCHED], undefined);
  assert.equal(S.ozoneStart({ platform: 'linux', env, argv: ['/opt/Call.md/call-md', ...first.args], reachable: up }).relaunch, false, 'the flag in its arguments still stops a third start');
  // The new version, opened by the updater with no arguments and the environment the second copy left.
  assert.equal(S.ozoneStart({ platform: 'linux', env, argv: ['/opt/Call.md/call-md'], reachable: up }).relaunch, true);
});
