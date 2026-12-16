'use strict';

/**
 * A quiet clean-up of what older versions of Call.md leave behind, once per version, a few seconds
 * after Call.md starts and never while a recording runs or is processed. Nothing asks the person
 * anything and nothing shows: what it did goes to the log. Whatever cannot be done without a
 * question, or might hold the person's data, is left as it is. Each step is on its own; an error
 * is logged and the next step runs.
 *
 *   other copies (Mac)      another Call.md 2.x app in /Applications or ~/Applications (such as
 *                           call.md-v2.app, which the install script used up to 2.0.4) goes to the
 *                           Trash, never deleted: only when this app runs from an Applications
 *                           folder, the copy is not this app, not running, not newer than this one,
 *                           not the app the Claude plugin builds for itself, signed by the same
 *                           developer as this one (macOS refuses, with a notice, to let an app move
 *                           another developer's), and can be moved without an administrator's
 *                           password. Call.md 1.x stays: it is the only way to open its own calls.
 *   keychain item (Mac)     "call-md Safe Storage" (and "Call.md Safe Storage" from the first plugin
 *                           builds), which versions before 2.0.5 used for the sign-in and this one
 *                           never reads (lib/credentials.js). Deleted only while the login keychain
 *                           is unlocked, as deleting it then never asks, and never when Call.md 1.x's
 *                           data folder is here: 1.x keeps its sign-ins with the same item. Linux's
 *                           keyring is left alone, as removing an entry can ask to unlock it; and
 *                           Windows keeps its sign-in with the system's protection, which stays.
 *   old preferences (Mac)   ~/Library/Preferences/io.videodb.callmd.recorder.plist, once this app has
 *                           its new identifier (com.videodb.call-md) and no other copy here uses the
 *                           old one.
 *   update files            in the data folder's updates/, the folders of versions this one already
 *                           is or is newer than (each holds a download of about 140 MB). A newer
 *                           version's folder, ready or still downloading, stays (lib/updates.js).
 *
 * The version it ran for is kept in settings as tidied_version. Dependencies are injected
 * (fs, run, trash, platform, home) so the decisions can be tested without touching this computer.
 */

const nodeFs = require('fs');
const P = require('./paths');
const path = require('path');
const { execFile } = require('child_process');
const { newer } = require('./updates');

const OLD_ID = 'io.videodb.callmd.recorder'; // 2.0.0 to 2.0.5
const NEW_ID = 'com.videodb.call-md'; // from 2.0.6, and Call.md 1.x's
const APP_IDS = [OLD_ID, NEW_ID];
// call.md-v2.app: the install script up to 2.0.4; call.md.app: the install script now; Call.md.app: the disk image.
const APP_NAMES = ['call.md-v2.app', 'call.md.app', 'Call.md.app'];
// Electron names safeStorage's keychain item after the app's internal name: "call-md" since the first releases, "Call.md" before that.
const KEYCHAIN_ITEMS = ['call-md', 'Call.md'].map((name) => ({ service: `${name} Safe Storage`, account: `${name} Key` }));
// Asks macOS whether a keychain is unlocked, without ever asking the person: SecKeychainGetStatus only reads its state.
const KEYCHAIN_STATUS_SCRIPT = [
  "ObjC.import('Security');",
  'function run(argv) {',
  '  const kc = Ref();',
  "  if ($.SecKeychainOpen(argv[0], kc) !== 0) return '';",
  '  const status = Ref();',
  "  return $.SecKeychainGetStatus(kc[0], status) === 0 ? String(status[0]) : '';",
  '}',
].join('\n');
const UNLOCKED = 1; // kSecUnlockStateStatus
const WRITABLE = 4; // kSecWritePermStatus
const VERSION = /^\d+\.\d+\.\d+$/;

/** file, args -> its output, or null when it failed or took too long. */
function runFile(file, args, timeout = 10_000) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout }, (error, stdout) => resolve(error ? null : String(stdout)));
    } catch {
      resolve(null);
    }
  });
}

function withDefaults(ctx) {
  return {
    platform: process.platform,
    home: P.userHome(),
    fs: nodeFs,
    run: runFile,
    trash: async () => {
      throw new Error('no way to move to the Trash');
    },
    log: () => {},
    ...ctx,
  };
}

const errorText = (error) => String((error && error.message) || error).slice(0, 200);
// The two Applications folders (appDirs: the tests' own).
const applicationsDirs = (ctx) => ctx.appDirs || [P.isTestRun() ? path.join(ctx.home, 'system-apps') : '/Applications', path.join(ctx.home, 'Applications')];

/** The .app this executable belongs to (…/Call.md.app/Contents/MacOS/Call.md), or null. */
function bundleOf(exe) {
  if (!exe) return null;
  const app = path.resolve(exe, '..', '..', '..');
  return app.endsWith('.app') ? app : null;
}

function sameFile(fs, a, b) {
  try {
    const x = fs.statSync(P.userPath(a));
    const y = fs.statSync(P.userPath(b));
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

async function plistValue(ctx, app, key) {
  const out = await ctx.run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', P.userPath(path.join(app, 'Contents', 'Info.plist'))]);
  return out === null ? null : out.trim();
}

/** The app the Claude plugin builds for itself: its callmd.json names a data folder and is not standalone. */
function pluginBuilt(fs, app) {
  try {
    const config = JSON.parse(fs.readFileSync(P.userPath(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json')), 'utf8'));
    return !(config && config.standalone === true);
  } catch {
    return false; // none (Call.md 1.x has none) or unreadable
  }
}

/** Copies of Call.md in the two Applications folders, by their usual names and by Spotlight; one entry per app on disk. */
async function findCopies(ctx) {
  const dirs = applicationsDirs(ctx);
  const found = [];
  const wanted = APP_NAMES.map((n) => n.toLowerCase());
  for (const dir of dirs) {
    try {
      // As spelled on disk: call.md.app and Call.md.app are one folder on most Macs.
      for (const name of ctx.fs.readdirSync(P.userPath(dir))) if (wanted.includes(name.toLowerCase())) found.push(path.join(dir, name));
    } catch {
      // no such folder
    }
  }
  const query = APP_IDS.map((id) => `kMDItemCFBundleIdentifier == "${id}"`).join(' || ');
  const hits = await ctx.run('/usr/bin/mdfind', [query]);
  // Only what sits directly in an Applications folder: never a disk image, a download, a backup or a build folder.
  for (const hit of String(hits || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (hit.endsWith('.app') && dirs.some((d) => path.dirname(hit).toLowerCase() === d.toLowerCase())) found.push(hit);
  }
  const copies = [];
  const seen = new Set();
  for (const app of found) {
    let stat;
    try {
      stat = ctx.fs.statSync(P.userPath(app));
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const key = `${stat.dev}:${stat.ino}`; // Spotlight finds the same apps again
    if (seen.has(key)) continue;
    seen.add(key);
    copies.push(app);
  }
  return copies;
}

/** The executables running now, lower-cased, or null when that cannot be told. */
async function runningExecutables(ctx) {
  const out = await ctx.run('/bin/ps', ['-axww', '-o', 'comm=']);
  if (out === null) return null;
  return out.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean);
}

/** The developer team an app is signed by (its Team ID), or null for a build signed without one. */
async function teamOf(ctx, app) {
  const out = await ctx.run('/usr/bin/codesign', ['-d', '-r-', app]);
  const match = /subject\.OU\]\s*=\s*"?([A-Z0-9]+)"?/.exec(String(out || ''));
  return match ? match[1] : null;
}

function writable(fs, app) {
  try {
    fs.accessSync(P.userPath(path.dirname(app)), fs.constants.W_OK);
    fs.accessSync(P.userPath(app), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether one copy goes to the Trash: { move, why }.
 *   copy         { path, id, version, same (it is this app), plugin (the plugin's own app), team, writable }
 *   version      this app's version; team: the developer team this app is signed by, or null
 *   processes    the executables running now (lower-cased), or null when unknown
 */
function decideCopy(copy, { version, team = null, processes }) {
  if (!APP_IDS.includes(copy.id)) return { move: false, why: 'not Call.md' };
  if (copy.same) return { move: false, why: 'this app' };
  if (copy.plugin) return { move: false, why: "the Claude plugin's app" };
  if (!VERSION.test(String(copy.version))) return { move: false, why: 'its version is unknown' };
  if (Number(copy.version.split('.')[0]) < 2) return { move: false, why: 'Call.md 1.x' };
  if (newer(copy.version, version)) return { move: false, why: 'newer than this app' };
  if (!processes) return { move: false, why: 'could not tell whether it runs' };
  const inside = `${copy.path.toLowerCase()}/`;
  if (processes.some((p) => p.startsWith(inside))) return { move: false, why: 'running' };
  // macOS lets an app move another app only when the same developer signed both; otherwise it refuses and says so.
  if ((copy.team || null) !== (team || null)) return { move: false, why: 'signed by another developer' };
  if (!copy.writable) return { move: false, why: 'moving it would need an administrator' };
  return { move: true, why: 'an older or the same version' };
}

/** What decideCopy needs to know about one app on disk. */
async function describeCopy(ctx, app, own) {
  return {
    path: app,
    id: await plistValue(ctx, app, 'CFBundleIdentifier'),
    version: await plistValue(ctx, app, 'CFBundleShortVersionString'),
    same: sameFile(ctx.fs, app, own),
    plugin: pluginBuilt(ctx.fs, app),
    team: await teamOf(ctx, app),
    writable: writable(ctx.fs, app),
  };
}

/** This app's own bundle, when it runs from an Applications folder (else null: it may not be the copy kept). */
function ownBundle(ctx) {
  const own = bundleOf(ctx.exe);
  if (!own) return null;
  const dirs = applicationsDirs(ctx).map((d) => d.toLowerCase());
  return dirs.includes(path.dirname(own).toLowerCase()) ? own : null;
}

/**
 * The older copy of Call.md running now that the clean-up would otherwise move to the Trash: { path, version, pid },
 * or null. Every Call.md 2.x shares one data folder and so one single-instance lock: while an older copy runs, this
 * one cannot start, and asks for that copy to be quit first (main.js).
 */
async function runningOlderCopy(input) {
  const ctx = withDefaults(input);
  if (ctx.platform !== 'darwin') return null;
  const own = ownBundle(ctx);
  if (!own) return null;
  const out = await ctx.run('/bin/ps', ['-axww', '-o', 'pid=,comm=']);
  if (!out) return null;
  const procs = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), exe: m[2].toLowerCase() });
  }
  const team = await teamOf(ctx, own);
  for (const app of await findCopies(ctx)) {
    const copy = await describeCopy(ctx, app, own);
    if (!APP_IDS.includes(copy.id)) continue;
    // Only a copy the clean-up would move once closed: an older or the same 2.x, by the same developer, movable.
    if (!decideCopy(copy, { version: ctx.version, team, processes: [] }).move) continue;
    const main = `${app.toLowerCase()}/contents/macos/`;
    const hit = procs.find((p) => p.exe.startsWith(main));
    if (hit) return { path: app, version: copy.version, pid: hit.pid };
  }
  return null;
}

/** Step: other copies of Call.md to the Trash. Resolves to [{ path, version, move, why, moved }]. */
async function tidyCopies(input) {
  const ctx = withDefaults(input);
  if (ctx.platform !== 'darwin') return [];
  // Run from a disk image, Downloads or a build folder, this copy may not be the one kept: nothing moves.
  const own = ownBundle(ctx);
  if (!own) return [];
  const processes = await runningExecutables(ctx);
  const team = await teamOf(ctx, own);
  const results = [];
  for (const app of await findCopies(ctx)) {
    const copy = await describeCopy(ctx, app, own);
    if (!APP_IDS.includes(copy.id)) continue;
    const decision = decideCopy(copy, { version: ctx.version, team, processes });
    const result = { path: app, version: copy.version, ...decision, moved: false };
    if (decision.move) {
      try {
        await ctx.trash(P.userPath(app));
        result.moved = true;
        ctx.log('info', 'tidy: moved an older copy of Call.md to the Trash', { app, version: copy.version });
      } catch (error) {
        ctx.log('warn', 'tidy: could not move an older copy of Call.md to the Trash', { app, error: errorText(error) });
      }
    } else if (!copy.same) {
      ctx.log('info', 'tidy: kept another copy of Call.md', { app, version: copy.version, why: decision.why });
    }
    results.push(result);
  }
  return results;
}

/** Step: the keychain item earlier versions used. Resolves to the services removed, or null when skipped. */
async function tidyKeychain(input) {
  const ctx = withDefaults(input);
  if (ctx.platform !== 'darwin') return null;
  if (ctx.fs.existsSync(P.userPath(path.join(ctx.home, 'Library', 'Application Support', 'call-md')))) {
    ctx.log('info', "tidy: kept the keychain item, as Call.md 1.x's data folder is here");
    return null;
  }
  const keychain = P.userPath(path.join(ctx.home, 'Library', 'Keychains', 'login.keychain-db'));
  const status = Number(String((await ctx.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', KEYCHAIN_STATUS_SCRIPT, keychain])) || '').trim());
  // Locked (or unknown): deleting would ask for the keychain's password, so it waits for another version.
  if (!Number.isInteger(status) || status <= 0 || (status & UNLOCKED) === 0 || (status & WRITABLE) === 0) {
    ctx.log('info', 'tidy: kept the keychain item, as the login keychain is locked');
    return null;
  }
  const removed = [];
  for (const { service, account } of KEYCHAIN_ITEMS) {
    const out = await ctx.run('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account, keychain], 5000);
    if (out === null) continue; // not there
    removed.push(service);
    ctx.log('info', 'tidy: removed the keychain item earlier versions used', { item: service });
  }
  return removed;
}

/** Step: the preferences file of the old identifier. Resolves to true when it was removed. */
async function tidyPreferences(input) {
  const ctx = withDefaults(input);
  if (ctx.platform !== 'darwin') return false;
  const own = bundleOf(ctx.exe);
  if (!own || (await plistValue(ctx, own, 'CFBundleIdentifier')) !== NEW_ID) return false;
  const file = P.userPath(path.join(ctx.home, 'Library', 'Preferences', `${OLD_ID}.plist`));
  if (!ctx.fs.existsSync(file)) return false;
  for (const app of await findCopies(ctx)) {
    if (sameFile(ctx.fs, app, own)) continue;
    if ((await plistValue(ctx, app, 'CFBundleIdentifier')) === OLD_ID) {
      ctx.log('info', 'tidy: kept the old preferences, as another copy of Call.md uses them', { app });
      return false;
    }
  }
  await ctx.run('/usr/bin/defaults', ['delete', OLD_ID]); // the preferences service forgets them too; fails when it holds none
  ctx.fs.rmSync(P.userPath(file), { force: true });
  ctx.log('info', 'tidy: removed the old preferences file', { file });
  return true;
}

/** Step: update folders of versions this one is not older than. Resolves to the versions removed. */
async function tidyUpdates(input) {
  const ctx = withDefaults(input);
  if (!ctx.dataDir || !VERSION.test(String(ctx.version))) return [];
  const dir = path.join(ctx.dataDir, 'updates');
  let names = [];
  try {
    names = ctx.fs.readdirSync(P.userPath(dir));
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names) {
    if (!VERSION.test(name) || newer(name, ctx.version)) continue; // a newer one may be ready or still downloading
    const folder = path.join(dir, name);
    try {
      if (!ctx.fs.lstatSync(P.userPath(folder)).isDirectory()) continue;
      ctx.fs.rmSync(P.userPath(folder), { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      ctx.log('warn', 'tidy: could not remove an installed update', { version: name, error: errorText(error) });
    }
  }
  if (removed.length) ctx.log('info', 'tidy: removed installed updates', { versions: removed });
  return removed;
}

const STEPS = [
  ['other copies', tidyCopies],
  ['keychain item', tidyKeychain],
  ['old preferences', tidyPreferences],
  ['update files', tidyUpdates],
];

/**
 * Runs every step once for this version. Never throws. Resolves to true when it ran.
 *   installed      a built app (a development run tidies nothing)
 *   doneVersion()  the version it last ran for; markDone(version)
 */
async function tidyOnce(input) {
  const ctx = withDefaults(input);
  try {
    if (!ctx.installed || !ctx.version || ctx.doneVersion() === ctx.version) return false;
  } catch {
    return false;
  }
  for (const [name, step] of ctx.steps || STEPS) {
    try {
      await step(ctx);
    } catch (error) {
      try {
        ctx.log('warn', `tidy: skipped ${name}`, { error: errorText(error) });
      } catch {
        // no log
      }
    }
  }
  try {
    ctx.markDone(ctx.version);
  } catch {
    // tried again at the next start
  }
  return true;
}

/**
 * tidyOnce after delayMs, in the background; while busy() (a recording, its processing, quitting)
 * it waits retryMs and looks again. Returns at once and never throws.
 */
function tidyLater({ delayMs = 10_000, retryMs = 5 * 60_000, busy = () => false, setTimer = setTimeout, ...ctx }) {
  const schedule = (ms) => {
    try {
      const timer = setTimer(attempt, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch {
      // nothing tidied this time
    }
  };
  function attempt() {
    let wait;
    try {
      wait = busy();
    } catch {
      wait = true;
    }
    if (wait) return schedule(retryMs);
    tidyOnce(ctx).catch(() => undefined);
  }
  schedule(delayMs);
}

module.exports = {
  tidyLater,
  tidyOnce,
  tidyCopies,
  runningOlderCopy,
  tidyKeychain,
  tidyPreferences,
  tidyUpdates,
  decideCopy,
  findCopies,
  bundleOf,
  KEYCHAIN_ITEMS,
  KEYCHAIN_STATUS_SCRIPT,
  APP_NAMES,
  OLD_ID,
  NEW_ID,
};
