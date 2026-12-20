'use strict';

/**
 * How the recorder starts, as plain functions main.js calls, so they can be
 * tested without Electron: the switches it refuses, how Windows starts it
 * again, and the certificates its own connections trust.
 */

const fs = require('fs');
const { userPath } = require('./paths');
const path = require('path');
const store = require('./store');
const { waylandSession } = require('./session');

/** Switches that would let another program drive the recorder: a debugging port, the inspector. */
const DEBUG_SWITCH = /^--(remote-debugging-port|remote-debugging-pipe|inspect|inspect-brk|inspect-port|inspect-publish-uid)(=|$)/;

/**
 * Windows has no starter that checks what the app may run (macOS has
 * boot/boot.js and the fuses it turns off), so there a debugging switch is
 * refused unless CALL_MD_DEV=1. Returns the switch refused, or null.
 */
function refusedSwitch({ argv = [], execArgv = [], env = {}, platform = process.platform } = {}) {
  if (platform !== 'win32' || env.CALL_MD_DEV === '1') return null;
  return [...argv.slice(1), ...execArgv].find((a) => DEBUG_SWITCH.test(String(a))) || null;
}

/**
 * How Windows starts the recorder again (Restart): the copy launch.json
 * names, with its runtime, else this copy (self) and its runtime. The plugin
 * writes launch.json before each launch, so it names the newest copy, and an
 * update may have removed this one.
 */
function relaunchArgs(dataDir, { self, runtime, exists = (file) => fs.existsSync(userPath(file)), readJson = store.readJson } = {}) {
  const pointer = readJson(path.join(dataDir, 'launch.json'), null) || {};
  const main = typeof pointer.main === 'string' && /[\\/]recorder[\\/]main\.js$/.test(pointer.main) && exists(pointer.main) ? pointer.main : self;
  const rt = typeof pointer.runtime === 'string' && pointer.runtime && exists(pointer.runtime) ? pointer.runtime : runtime;
  return [main, `--data-dir=${dataDir}`, `--runtime=${rt}`];
}

/**
 * A second copy started by a person (the Dock, a pinned taskbar icon, the Start Menu, Finder) rather than by the
 * plugin, which always names the recorder's data folder or runtime (scripts/lib/common.mjs launchRecorder).
 */
function openedByPerson(argv = []) {
  return !argv.some((a) => /^--(data-dir|runtime)=/.test(String(a)));
}

/**
 * Company networks that inspect TLS install their own root certificate in
 * the system. Chromium trusts it already; the VideoDB SDK's connections go
 * through Node, which by default trusts only its own list. When Node can
 * read the system's certificates, they join its defaults. Returns how many.
 */
function trustSystemCertificates(tls = require('tls')) {
  if (!tls || typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') return 0;
  const system = tls.getCACertificates('system');
  if (!Array.isArray(system) || !system.length) return 0;
  tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...system])]);
  return system.length;
}

/**
 * Ubuntu's default desktop is GNOME on Wayland, which ignores always-on-top for Wayland windows, so other windows
 * cover the controls, the transcript and the cards. Run through XWayland, where it holds: 'x11' on Linux in a Wayland
 * session (lib/session.js) that also has an X display, else null (the platform's own choice). Without DISPLAY, XWayland is not there
 * to use, and Call.md stays on Wayland rather than fail to start.
 */
function ozonePlatform(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return null;
  return waylandSession(env) && env.DISPLAY ? 'x11' : null;
}

/** Set on the copy that starts the second one, so a start never runs again more than once, whatever else changes. */
const RELAUNCHED = 'CALL_MD_RELAUNCHED';

/**
 * The relaunched copy reads the marker (ozoneStart) and then clears it: the flag in its arguments is what stops a third
 * start. A marker left in its environment would reach what it starts later (the Linux updater opens the new version with
 * no arguments), which would then never start on the X display.
 */
function clearRelaunchMarker(env = process.env) {
  delete env[RELAUNCHED];
}

/**
 * (The probe needs ELECTRON_RUN_AS_NODE: if a build ever turns off the RunAsNode fuse, it fails closed, Call.md stays on
 * Wayland, and the `staying` field of the display backend log line shows it.)
 * A connect to `target` ({ host, port } or { path }) within `ms`, answered at once (the caller is start-up code that
 * cannot wait for an event loop turn): a short Node child does the connect. Anything but a clean connect counts as
 * unreachable, so a socket file that nothing listens on is not reachable.
 */
function connectReachable(target, { ms = 300, execPath = process.execPath, spawn = require('child_process').spawnSync } = {}) {
  const script = 'const s=require("net").connect(JSON.parse(process.argv[1]),()=>process.exit(0));'
    + 's.setTimeout(+process.argv[2],()=>process.exit(1));s.on("error",()=>process.exit(1));';
  try {
    const r = spawn(execPath, ['-e', script, JSON.stringify(target), String(ms)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: ms + 1500, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

const tcpReachable = (host, port, deps) => connectReachable({ host, port }, deps);
const unixReachable = (file, deps) => connectReachable({ path: file }, deps);

/**
 * Whether the X display in DISPLAY answers. ":N" or ":N.S" (also "unix:N"): a connect to the socket
 * /tmp/.X11-unix/XN. "host:N": a connect to port 6000+N. Anything else is not reachable.
 */
function xDisplayReachable(display, { unix = unixReachable, tcp = tcpReachable, dir = '/tmp/.X11-unix' } = {}) {
  const m = /^([^:]*):(\d+)(?:\.\d+)?$/.exec(String(display || ''));
  if (!m) return false;
  const [, host, n] = m;
  if (host === '' || host === 'unix') return Boolean(unix(`${dir}/X${n}`));
  return Boolean(tcp(host, 6000 + Number(n)));
}

/**
 * What the start does about the display backend: { want, relaunch, args, why }. `want` is ozonePlatform's answer (null:
 * nothing to do). It relaunches, with the same arguments and the flag added, only when the flag was not already given,
 * the marker is not set, and the X display answers. Otherwise it stays on Wayland and `why` says so.
 */
function ozoneStart({ platform = process.platform, env = process.env, argv = process.argv, reachable = xDisplayReachable } = {}) {
  const want = ozonePlatform(platform, env);
  if (!want) return { want: null, relaunch: false };
  if (argv.slice(1).some((a) => String(a).startsWith('--ozone-platform')) || env[RELAUNCHED] === '1') return { want, relaunch: false, why: 'asked already' };
  if (!reachable(env.DISPLAY)) return { want, relaunch: false, why: 'the X display does not answer' };
  return { want, relaunch: true, args: [...argv.slice(1), `--ozone-platform=${want}`] };
}

module.exports = { DEBUG_SWITCH, RELAUNCHED, clearRelaunchMarker, refusedSwitch, relaunchArgs, openedByPerson, trustSystemCertificates, ozonePlatform, ozoneStart, xDisplayReachable, tcpReachable, unixReachable };
