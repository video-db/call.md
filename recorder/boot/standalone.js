'use strict';

/*
 * Call.md starter of the standalone app: the Call.md.app that Call.md's own installer puts in
 * ~/Applications, with the recorder inside it (scripts/build-standalone.mjs builds it). It is
 * copied into the app as boot.js (Contents/Resources/app), where Electron runs it. Beside it:
 *
 *   plugin/      a copy of the Call.md plugin: the recorder (plugin/recorder/main.js), the CLI and the tools
 *   runtime/     the recorder's node_modules: the VideoDB SDK and its capture program
 *   callmd.json  { "standalone": true, "version": "..." }, which is how the plugin knows this app
 *
 * Everything it starts is inside the app, so there is nothing to look for outside it and nothing
 * outside it to trust. The data folder is one fixed folder per user (standaloneDataDir in
 * plugin/recorder/lib/paths.js), never an argument.
 *
 * The app holds the Microphone and Screen & System Audio Recording permissions, so it starts only
 * its own recorder. Windows taskbar commands and the recorder’s own Restart are allowed
 * (the main file and both folders are always worked out again).
 */

const fs = require('fs');
const path = require('path');

const CONFIG = 'callmd.json';
const DAMAGED_MESSAGE = 'Call.md is incomplete, so it cannot start. Install it again with the Call.md installer.';

/** The starter's settings, written into the app when it was built: { standalone, version }, or null. */
function readConfig(here, readFile = fs.readFileSync) {
  try {
    const c = JSON.parse(readFile(path.join(here, CONFIG), 'utf8'));
    return c && c.standalone === true ? { standalone: true, version: typeof c.version === 'string' ? c.version : null } : null;
  } catch {
    return null;
  }
}

/**
 * What to start, checked: { main, argv, dataDir, runtime } with argv the arguments the recorder
 * gets, or { main: null, refused, removed, damaged, reason, dataDir }.
 * refused: something asked this app to run with arguments of its own.
 * damaged: a part of the app is missing (removed is always false: there is no plugin to remove).
 */
/** Arguments the recorder reads, passed on to it. */
const PASSED = ['--tidy-copies-now'];
/** Linux only: the recorder runs itself again on the X display (lib/startup.js ozoneStart). Exactly this one value. */
const OZONE_FLAG = '--ozone-platform=x11';

function planStart(argv, here, deps = {}) {
  const exists = deps.exists || fs.existsSync;
  const realpath = deps.realpath || ((p) => fs.realpathSync.native(p));
  const env = deps.env || process.env;
  const real = (p) => {
    try {
      return realpath(p);
    } catch {
      return null;
    }
  };
  const main = path.join(here, 'plugin', 'recorder', 'main.js');
  const runtime = path.join(here, 'runtime');
  const [exe, ...rest] = argv;
  const mainReal = real(main);
  const ownMain = (a) => !a.startsWith('-') && (path.resolve(a) === main || (mainReal !== null && real(a) === mainReal));
  // -psn_…: macOS's own, when it opens an app. --updated: Windows' installer, when it opens Call.md after an update.
  // --tidy-copies-now: Call.md itself, opening again after an older copy was quit for it (passed on to the recorder).
  // The installed task links carry a single action and never supply a script or profile.
  const task = (deps.platform || process.platform) === 'win32' && rest.length === 1 &&
    /^--taskbar-action=(start|stop|settings|quit)$/.test(rest[0]);
  const linux = (deps.platform || process.platform) === 'linux';
  const passed = (a) => task || PASSED.includes(a) || (linux && a === OZONE_FLAG);
  const extra = rest.filter((a) => !ownMain(a) && !/^--(data-dir|runtime)=/.test(a) && !/^-psn_/.test(a) && a !== '--updated' && !passed(a));
  if (extra.length) return { main: null, refused: true, removed: false, damaged: false, reason: `unexpected arguments: ${extra.join(' ')}`, dataDir: null };
  const missing = [
    [path.join(here, CONFIG), CONFIG],
    [main, 'the recorder'],
    [path.join(runtime, 'node_modules', 'videodb', 'package.json'), 'the VideoDB SDK'],
  ].find(([file]) => !exists(file));
  if (missing) return { main: null, refused: false, removed: false, damaged: true, reason: `${missing[1]} is missing from the app`, dataDir: null };
  if (!readConfig(here, deps.readFile)) return { main: null, refused: false, removed: false, damaged: true, reason: `${CONFIG} does not say this is the standalone app`, dataDir: null };
  let dataDir;
  try {
    const P = deps.paths || require(path.join(here, 'plugin', 'recorder', 'lib', 'paths.js'));
    dataDir = P.standaloneDataDir(env);
  } catch (error) {
    return { main: null, refused: false, removed: false, damaged: true, reason: `the data folder could not be worked out: ${error.message}`, dataDir: null };
  }
  return { main, argv: [exe, main, `--data-dir=${dataDir}`, `--runtime=${runtime}`, ...rest.filter(passed)], dataDir, runtime };
}

function note(dataDir, line) {
  try {
    const { userPath } = require('./plugin/recorder/lib/paths.js');
    const file = userPath(path.join(dataDir, 'logs', 'boot.log'));
    fs.mkdirSync(userPath(path.dirname(file)), { recursive: true, mode: 0o700 });
    fs.appendFileSync(userPath(file), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // nowhere to write
  }
}

if (process.type === 'browser') {
  const plan = planStart(process.argv, __dirname);
  let ready = Boolean(plan.main);
  if (ready) {
    try {
      // The recorder's own files: only this user reads them.
      const { userPath } = require('./plugin/recorder/lib/paths.js');
      fs.mkdirSync(userPath(plan.dataDir), { recursive: true, mode: 0o700 });
    } catch (error) {
      ready = false;
      plan.reason = `the data folder ${plan.dataDir} could not be made: ${error.message}`;
    }
  }
  if (ready) {
    process.argv.splice(0, process.argv.length, ...plan.argv);
    require(plan.main);
  } else {
    const { app, dialog } = require('electron');
    if (plan.dataDir) note(plan.dataDir, `not started: ${plan.reason}`);
    app.whenReady().then(async () => {
      if (!plan.refused) {
        // The app has no Dock icon, so bring the message to the front.
        if (process.platform === 'darwin') app.focus({ steal: true });
        await dialog.showMessageBox({ type: 'warning', title: 'Call.md', message: DAMAGED_MESSAGE, detail: plan.reason, buttons: ['OK'] });
      }
      app.quit();
    });
  }
}

module.exports = { planStart, readConfig, CONFIG, DAMAGED_MESSAGE };
