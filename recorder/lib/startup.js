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
 * session that also has an X display, else null (the platform's own choice). Without DISPLAY, XWayland is not there
 * to use, and Call.md stays on Wayland rather than fail to start.
 */
function ozonePlatform(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return null;
  const wayland = /wayland/i.test(String(env.XDG_SESSION_TYPE || '')) || Boolean(env.WAYLAND_DISPLAY);
  return wayland && env.DISPLAY ? 'x11' : null;
}

module.exports = { DEBUG_SWITCH, refusedSwitch, relaunchArgs, openedByPerson, trustSystemCertificates, ozonePlatform };
