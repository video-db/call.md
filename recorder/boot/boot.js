'use strict';

/*
 * Call.md starter. The plugin builds ~/Applications/Call.md.app from Electron.app and copies
 * this file into it (Contents/Resources/app), where Electron runs it in place of its demo window.
 * callmd.json beside it names the plugin's data folder; the plugin writes it before it signs the app.
 *
 * The plugin opens the app with the recorder's path as an argument. macOS also opens the app by
 * itself, with no arguments: after a permission change (Quit & Reopen), or from Finder, Spotlight
 * or Launchpad. Then the recorder's path comes from launch.json in the data folder, which the
 * plugin writes before it opens the app and the recorder rewrites when it starts.
 *
 * The app holds the Microphone and Screen & System Audio Recording permissions, so it starts only
 * the plugin's own recorder: a recorder/main.js inside Claude Code's plugin cache next to the data
 * folder, or exactly the one launch.json names (a development copy). Other arguments are refused.
 * The data folder comes from callmd.json, and the runtime from inside that data folder, never
 * from the arguments. When the plugin was removed from Claude Code, the app says so and quits.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
// The plugin starter ships with a copy of the shared path guard beside it.
const { userPath } = require(path.basename(__dirname) === 'app' ? './paths.js' : '../lib/paths.js');

const CONFIG = 'callmd.json';
const REMOVED_MESSAGE = 'Call.md was removed from Claude Code. Reinstall the plugin to use it.';
const NOT_READY_MESSAGE = 'Call.md is not set up yet. Start a new Claude Code session, and it finishes setting up by itself.';
const RECORDER_MAIN = /[\\/]recorder[\\/]main\.js$/;

/** <cache>/<marketplace>/<plugin>: the most recently installed version's recorder/main.js. */
function newestMain(pluginCacheDir) {
  let best = null;
  for (const name of fs.readdirSync(userPath(pluginCacheDir))) {
    const candidate = path.join(pluginCacheDir, name, 'recorder', 'main.js');
    try {
      const mtime = fs.statSync(userPath(candidate)).mtimeMs;
      if (!best || mtime > best.mtime) best = { file: candidate, mtime };
    } catch {
      // not a plugin version folder
    }
  }
  return best ? best.file : null;
}

/** Claude Code's plugin cache beside the data folder: <base>/data/<id> -> <base>/cache. */
function pluginCache(dataDir) {
  return path.basename(path.dirname(dataDir)) === 'data' ? path.join(path.dirname(path.dirname(dataDir)), 'cache') : null;
}

function inside(file, dir) {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** The starter's settings, written into the app before it was signed: { dataDir }, or null. */
function readConfig(here, readFile = fs.readFileSync) {
  try {
    const c = JSON.parse(readFile(userPath(path.join(here, CONFIG)), 'utf8'));
    return c && typeof c.data_dir === 'string' && path.isAbsolute(c.data_dir) ? { dataDir: path.resolve(c.data_dir) } : null;
  } catch {
    return null;
  }
}

/**
 * What a capture program pinned by this recorder (lib/release.json beside main.js) adds to its
 * runtime's identity, or ''. The same text as captureIdentity in lib/release.js, built here
 * because the starter ships without lib/release.js: a pin with a version, and a sha256
 * checksum for this computer.
 */
function pinnedCapture(recorderDir, readFile = fs.readFileSync) {
  try {
    const pin = JSON.parse(readFile(path.join(recorderDir, 'lib', 'release.json'), 'utf8')).capture;
    const sum = pin && pin.checksums && pin.checksums[`${process.platform}-${process.arch}`];
    const fine = pin && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(pin.version) && typeof sum === 'string' && /^[0-9a-f]{64}$/.test(sum);
    return fine ? `\ncapture ${pin.version} ${sum}` : '';
  } catch {
    return '';
  }
}

/** What the disk addon pinned by this recorder adds to its runtime's identity, or '': the same text as diskIdentity in lib/release.js. */
function pinnedDisk(recorderDir, readFile = fs.readFileSync) {
  try {
    const pin = JSON.parse(readFile(path.join(recorderDir, 'lib', 'release.json'), 'utf8')).disk;
    const whole = Object.keys(pin).sort().join() === 'napi,recipe,recipe_sha256,targets,version' && pin.napi === 8 && /^\d+\.\d+\.\d+$/.test(pin.version);
    const all = Object.values(pin.targets).map((target) => target.sha256);
    if (!whole || !all.every((sum) => sum === null || (typeof sum === 'string' && /^[0-9a-f]{64}$/.test(sum)))) return '';
    // Every build for this platform: see diskIdentity.
    const sums = ['arm64', 'x64'].map((arch) => (pin.targets[`${process.platform}-${arch}`] || {}).sha256).filter(Boolean);
    return sums.length ? `\ndisk ${pin.version} ${sums.join(' ')}` : '';
  } catch {
    return '';
  }
}

/**
 * The runtime folder (the recorder's node_modules) inside the data folder: the one launch.json
 * names, else the one this recorder's package-lock.json and pinned programs ask for, its latest
 * repair first (runtimeDirFor in scripts/lib/common.mjs), else the newest one installed. null when none is installed.
 */
function runtimeFor(dataDir, main, named, deps = {}) {
  const readFile = deps.readFile || fs.readFileSync;
  const readdir = deps.readdir || fs.readdirSync;
  const realpath = deps.realpath || ((p) => fs.realpathSync.native(p));
  const real = (p) => {
    try {
      return realpath(p);
    } catch {
      return null;
    }
  };
  const runtimes = path.join(dataDir, 'runtimes');
  const marker = (dir) => {
    try {
      return JSON.parse(readFile(userPath(path.join(dir, '.installed.json')), 'utf8'));
    } catch {
      return null;
    }
  };
  /** The real path of an installed runtime folder of this data folder, or null. */
  const ok = (dir) => {
    const r = dir && real(dir);
    if (!r || !marker(r)) return null;
    const rootReal = real(runtimes);
    return rootReal && path.dirname(r) === rootReal ? r : null;
  };
  if (typeof named === 'string' && named) {
    const r = ok(path.resolve(named));
    if (r) return r;
  }
  let names = [];
  try {
    names = readdir(userPath(runtimes));
  } catch {
    names = [];
  }
  try {
    const hash = crypto
      .createHash('sha256')
      .update(readFile(path.join(path.dirname(main), 'package-lock.json')))
      .update(pinnedCapture(path.dirname(main), readFile))
      .update(pinnedDisk(path.dirname(main), readFile))
      .digest('hex');
    const nth = (name) => (name === hash.slice(0, 16) ? 1 : name.startsWith(`${hash.slice(0, 16)}.`) && /^\d+$/.test(name.slice(17)) ? Number(name.slice(17)) : 0);
    for (const name of names.filter(nth).sort((a, b) => nth(b) - nth(a))) {
      const r = ok(path.join(runtimes, name));
      if (r && marker(r).lock_sha256 === hash) return r;
    }
  } catch {
    // no package-lock.json beside it
  }
  let best = null;
  for (const name of names) {
    const r = ok(path.join(runtimes, name));
    const at = r ? Date.parse(marker(r).installed_at) || 0 : -1;
    if (r && (!best || at > best.at)) best = { dir: r, at };
  }
  return best ? best.dir : null;
}

/**
 * What to start, checked: { main, argv, dataDir, runtime } with main the recorder's real path
 * and argv the arguments it gets, or { main: null, refused, removed, reason, dataDir }.
 * refused: something asked this app to run code that is not the plugin's recorder.
 * removed: the plugin is gone from Claude Code (its data folder, or every copy of its recorder).
 */
function planStart(argv, here, deps = {}) {
  const readFile = deps.readFile || fs.readFileSync;
  const exists = deps.exists || fs.existsSync;
  const realpath = deps.realpath || ((p) => fs.realpathSync.native(p));
  const newest = deps.newest || newestMain;
  const config = readConfig(here, readFile);
  const dataDir = config ? config.dataDir : null;
  const [exe, ...rest] = argv;
  const named = rest.filter((a) => RECORDER_MAIN.test(a) && !a.startsWith('-'));
  const extra = rest.filter((a) => !named.includes(a) && !/^--(data-dir|runtime)=/.test(a) && !/^-psn_/.test(a));
  if (extra.length || named.length > 1) return { main: null, refused: true, removed: false, reason: `unexpected arguments: ${[...extra, ...named.slice(1)].join(' ')}`, dataDir };
  if (!dataDir) return { main: null, refused: false, removed: true, reason: `${CONFIG} is missing from the app`, dataDir: null };
  if (!exists(userPath(dataDir))) return { main: null, refused: false, removed: true, reason: `the data folder ${dataDir} is gone`, dataDir: null };
  const real = (p) => {
    try {
      return realpath(p);
    } catch {
      return null;
    }
  };
  let pointer = null;
  try {
    pointer = JSON.parse(readFile(userPath(path.join(dataDir, 'launch.json')), 'utf8')) || null;
  } catch {
    pointer = null;
  }
  const pointerMain = pointer && typeof pointer.main === 'string' ? pointer.main : null;
  const cache = pluginCache(dataDir);
  const cacheReal = cache && real(cache);
  const pointerReal = pointerMain && real(pointerMain);
  /** The real path of the plugin's own recorder/main.js, or null. */
  const trusted = (p) => {
    const r = p && real(p);
    if (!r || !RECORDER_MAIN.test(r)) return null;
    try {
      if (JSON.parse(readFile(path.join(path.dirname(path.dirname(r)), '.claude-plugin', 'plugin.json'), 'utf8')).name !== 'call-md') return null;
    } catch {
      return null;
    }
    if (cacheReal && inside(r, cacheReal)) return r;
    if (pointerReal && pointerReal === r) return r;
    return null;
  };
  let main = null;
  if (named.length) {
    main = trusted(named[0]);
    if (!main) return { main: null, refused: true, removed: false, reason: `not the plugin's recorder: ${named[0]}`, dataDir };
  } else {
    main = trusted(pointerMain);
    // The plugin was updated and that copy removed: the newest copy beside it, still inside the cache.
    // launch.json and callmd.json may spell the cache differently (~/.claude through a link, say), so
    // the plugin's folder (<cache>/<marketplace>/<plugin>, still there) is compared by its real path.
    const pluginDir = pointerMain ? path.dirname(path.dirname(path.dirname(path.resolve(pointerMain)))) : null;
    const pluginReal = pluginDir && real(pluginDir);
    const inCache = Boolean(pointerMain && cache) && (inside(path.resolve(pointerMain), cache) || Boolean(cacheReal && pluginReal && inside(pluginReal, cacheReal)));
    if (!main && inCache) {
      try {
        main = trusted(newest(pluginReal || pluginDir));
      } catch {
        main = null;
      }
    }
  }
  if (!main) return { main: null, refused: false, removed: true, reason: 'no copy of the recorder is left', dataDir };
  const runtime = runtimeFor(dataDir, main, pointer && pointer.runtime, { readFile, readdir: deps.readdir, realpath });
  if (!runtime) return { main: null, refused: false, removed: false, reason: 'no runtime is installed', dataDir };
  return { main, argv: [exe, main, `--data-dir=${dataDir}`, `--runtime=${runtime}`], dataDir, runtime };
}

function note(dataDir, line) {
  try {
    const file = userPath(path.join(dataDir, 'logs', 'boot.log'));
    fs.mkdirSync(userPath(path.dirname(file)), { recursive: true, mode: 0o700 });
    fs.appendFileSync(userPath(file), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // nowhere to write
  }
}

if (process.type === 'browser') {
  const plan = planStart(process.argv, __dirname);
  if (plan.main) {
    process.argv.splice(0, process.argv.length, ...plan.argv);
    require(plan.main);
  } else {
    const { app, dialog } = require('electron');
    if (plan.dataDir) note(plan.dataDir, `not started: ${plan.reason}`);
    app.whenReady().then(async () => {
      if (!plan.refused) {
        // The app has no Dock icon, so bring the message to the front.
        if (process.platform === 'darwin') app.focus({ steal: true });
        await dialog.showMessageBox({ type: plan.removed ? 'info' : 'warning', title: 'Call.md', message: plan.removed ? REMOVED_MESSAGE : NOT_READY_MESSAGE, buttons: ['OK'] });
      }
      app.quit();
    });
  }
}

module.exports = { planStart, readConfig, runtimeFor, pinnedCapture, pinnedDisk, newestMain, pluginCache, CONFIG, REMOVED_MESSAGE, NOT_READY_MESSAGE };
