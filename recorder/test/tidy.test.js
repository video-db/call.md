'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('../lib/tidy');

const TEAM = 'ABCDE12345';

/** A throwaway home with two Applications folders, and stand-ins for plutil, codesign, ps, mdfind, security, defaults and osascript. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-tidy-'));
  const home = path.join(root, 'home');
  const system = path.join(root, 'Applications'); // stands for /Applications
  const user = path.join(home, 'Applications');
  fs.mkdirSync(system, { recursive: true });
  fs.mkdirSync(user, { recursive: true });
  const apps = new Map(); // path -> { id, version, team }
  const env = { root, home, system, user, apps, processes: [], spotlight: [], keychain: '7', items: new Set(T.KEYCHAIN_ITEMS.map((i) => i.service)), calls: [], trashed: [], logs: [] };
  env.addApp = (dir, name, { id = T.OLD_ID, version = '2.0.4', team = null, config } = {}) => {
    const app = path.join(dir, name);
    fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'app'), { recursive: true });
    if (config) fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'app', 'callmd.json'), JSON.stringify(config));
    apps.set(app, { id, version, team });
    return app;
  };
  env.run = async (file, args) => {
    env.calls.push([file, ...args]);
    if (file === '/usr/bin/plutil') {
      const app = path.resolve(args[args.length - 1], '..', '..');
      const info = apps.get(app);
      if (!info) return null;
      return args[1] === 'CFBundleIdentifier' ? `${info.id}\n` : `${info.version}\n`;
    }
    if (file === '/usr/bin/codesign') {
      const info = apps.get(args[args.length - 1]);
      if (!info) return null;
      return info.team ? `designated => identifier "${info.id}" and anchor apple generic and certificate leaf[subject.OU] = ${info.team}\n` : `designated => identifier "${info.id}" and certificate root = H"7b47"\n`;
    }
    if (file === '/bin/ps') {
      if (env.processes === null) return null;
      // With pid=,comm= each line starts with a process id: 101, 102, … in the order listed.
      const withPid = args.includes('pid=,comm=');
      return `${env.processes.map((p, i) => (withPid ? `  ${101 + i} ${p}` : p)).join('\n')}\n`;
    }
    if (file === '/usr/bin/mdfind') return `${env.spotlight.join('\n')}\n`;
    if (file === '/usr/bin/osascript') return env.keychain === null ? null : `${env.keychain}\n`;
    if (file === '/usr/bin/security') {
      const service = args[args.indexOf('-s') + 1];
      if (!env.items.has(service)) return null;
      env.items.delete(service);
      return 'password has been deleted.\n';
    }
    if (file === '/usr/bin/defaults') return '';
    return null;
  };
  env.ctx = (over = {}) => ({
    platform: 'darwin',
    home,
    appDirs: [system, user],
    version: '2.0.6',
    dataDir: path.join(root, 'data'),
    run: env.run,
    trash: async (p) => {
      env.trashed.push(p);
      fs.rmSync(p, { recursive: true, force: true });
    },
    log: (level, message, fields) => env.logs.push({ level, message, fields }),
    ...over,
  });
  return env;
}

const exeOf = (app) => path.join(app, 'Contents', 'MacOS', 'Call.md');
const base = { id: T.OLD_ID, version: '2.0.4', same: false, plugin: false, team: null, writable: true };
const decide = (over = {}, opts = {}) => T.decideCopy({ path: '/Applications/call.md-v2.app', ...base, ...over }, { version: '2.0.6', team: null, processes: [], ...opts });

test('a copy goes to the Trash only when it is an older or equal Call.md 2.x, not this app, not running, signed alike and movable', () => {
  assert.equal(decide().move, true);
  assert.equal(decide({ version: '2.0.6', id: T.NEW_ID }).move, true); // the same version, a second copy
  assert.deepEqual(decide({ same: true }), { move: false, why: 'this app' });
  assert.deepEqual(decide({ version: '2.0.7' }), { move: false, why: 'newer than this app' });
  assert.deepEqual(decide({ version: '2.1.0' }), { move: false, why: 'newer than this app' });
  assert.deepEqual(decide({}, { processes: ['/applications/call.md-v2.app/contents/macos/call.md'] }), { move: false, why: 'running' });
  assert.deepEqual(decide({}, { processes: null }), { move: false, why: 'could not tell whether it runs' });
  assert.deepEqual(decide({ plugin: true }), { move: false, why: "the Claude plugin's app" });
  assert.deepEqual(decide({ id: T.NEW_ID, version: '1.1.0' }), { move: false, why: 'Call.md 1.x' });
  assert.deepEqual(decide({ version: '42.11.18' }), { move: false, why: 'newer than this app' }); // an Electron copy's own version
  assert.deepEqual(decide({ version: null }), { move: false, why: 'its version is unknown' });
  assert.deepEqual(decide({ id: 'com.example.other' }), { move: false, why: 'not Call.md' });
  assert.deepEqual(decide({ team: TEAM }), { move: false, why: 'signed by another developer' });
  assert.equal(decide({ team: TEAM }, { team: TEAM }).move, true);
  assert.deepEqual(decide({ writable: false }), { move: false, why: 'moving it would need an administrator' });
  // A process of another app whose path only starts the same is not this copy.
  assert.equal(decide({}, { processes: ['/applications/call.md-v2.app copy/contents/macos/call.md'] }).move, true);
});

test('other copies: the older ones in either Applications folder go to the Trash; this app, a newer one, a running one and the plugin\'s app stay', async () => {
  const env = setup();
  const own = env.addApp(env.system, 'call.md.app', { id: T.NEW_ID, version: '2.0.6', config: { standalone: true } });
  const v2 = env.addApp(env.system, 'call.md-v2.app', { version: '2.0.4', config: { standalone: true } });
  const plugin = env.addApp(env.user, 'Call.md.app', { version: '2.0.3', config: { data_dir: '/somewhere' } });
  const renamed = env.addApp(env.user, 'Call.md 2.app', { version: '2.0.5' }); // found by Spotlight only
  const newer = env.addApp(env.system, 'Call.md copy.app', { id: T.NEW_ID, version: '2.0.7' });
  const running = env.addApp(env.system, 'Call.md old.app', { version: '2.0.2' });
  const elsewhere = env.addApp(path.join(env.home, 'Downloads'), 'call.md-v2.app', { version: '2.0.1' });
  env.spotlight = [own, renamed, newer, running, elsewhere, '/Volumes/Call.md/Call.md.app'];
  env.processes = [exeOf(own), exeOf(running), '/usr/sbin/cfprefsd'];
  const results = await T.tidyCopies(env.ctx({ exe: exeOf(own) }));
  assert.deepEqual(env.trashed.sort(), [renamed, v2].sort());
  assert.ok(fs.existsSync(own) && fs.existsSync(plugin) && fs.existsSync(newer) && fs.existsSync(running) && fs.existsSync(elsewhere));
  const why = Object.fromEntries(results.map((r) => [path.basename(r.path), r.why]));
  assert.equal(why['call.md.app'], 'this app');
  assert.equal(why['Call.md.app'], "the Claude plugin's app");
  assert.equal(why['Call.md copy.app'], 'newer than this app');
  assert.equal(why['Call.md old.app'], 'running');
  assert.ok(!results.some((r) => r.path === elsewhere), 'a copy outside the Applications folders is never looked at');
  assert.ok(env.logs.some((l) => l.message.includes('moved an older copy') && l.fields.app === v2));
});

test('other copies: nothing moves when this app runs from outside Applications, off a Mac, or when the processes cannot be listed', async () => {
  for (const [over, prepare] of [
    [{ exe: null }, () => {}],
    [{ platform: 'win32' }, () => {}],
    [{ platform: 'linux' }, () => {}],
    [{}, (env) => (env.processes = null)],
  ]) {
    const env = setup();
    const own = env.addApp(env.system, 'call.md.app', { id: T.NEW_ID, version: '2.0.6' });
    env.addApp(env.system, 'call.md-v2.app', { version: '2.0.4' });
    prepare(env);
    await T.tidyCopies(env.ctx({ exe: exeOf(own), ...over }));
    assert.deepEqual(env.trashed, [], JSON.stringify(over));
  }
  // Run from Downloads (or a disk image): this copy may not be the one kept.
  const env = setup();
  const own = env.addApp(path.join(env.home, 'Downloads'), 'Call.md.app', { id: T.NEW_ID, version: '2.0.6' });
  env.addApp(env.system, 'call.md-v2.app', { version: '2.0.4' });
  await T.tidyCopies(env.ctx({ exe: exeOf(own) }));
  assert.deepEqual(env.trashed, []);
});

test('other copies: a failed move is logged and the next copy is still tried', async () => {
  const env = setup();
  const own = env.addApp(env.system, 'call.md.app', { id: T.NEW_ID, version: '2.0.6' });
  env.addApp(env.system, 'call.md-v2.app', { version: '2.0.4' });
  env.addApp(env.user, 'call.md-v2.app', { version: '2.0.3' });
  let tries = 0;
  const results = await T.tidyCopies(env.ctx({ exe: exeOf(own), trash: async () => { tries += 1; throw new Error('refused'); } }));
  assert.equal(tries, 2);
  assert.ok(results.every((r) => !r.moved));
  assert.equal(env.logs.filter((l) => l.level === 'warn').length, 2);
});

test('keychain item: removed while the login keychain is unlocked, never when locked, never with Call.md 1.x data, never off a Mac', async () => {
  let env = setup();
  assert.deepEqual(await T.tidyKeychain(env.ctx()), ['call-md Safe Storage', 'Call.md Safe Storage']);
  const deletes = env.calls.filter((c) => c[0] === '/usr/bin/security');
  assert.deepEqual(deletes[0], ['/usr/bin/security', 'delete-generic-password', '-s', 'call-md Safe Storage', '-a', 'call-md Key', path.join(env.home, 'Library', 'Keychains', 'login.keychain-db')]);
  assert.ok(!env.calls.some((c) => c.includes('find-generic-password') || c.includes('-g') || c.includes('-w')), 'the secret is never read');

  // Already gone: nothing to say.
  assert.deepEqual(await T.tidyKeychain(env.ctx()), []);

  for (const status of ['2', '3', '0', '', null]) {
    env = setup();
    env.keychain = status;
    assert.equal(await T.tidyKeychain(env.ctx()), null, `status ${status}`);
    assert.ok(!env.calls.some((c) => c[0] === '/usr/bin/security'), `status ${status}: nothing deleted`);
  }

  env = setup();
  fs.mkdirSync(path.join(env.home, 'Library', 'Application Support', 'call-md'), { recursive: true });
  assert.equal(await T.tidyKeychain(env.ctx()), null);
  assert.deepEqual(env.calls, [], 'not even the keychain is looked at');

  for (const platform of ['linux', 'win32']) {
    env = setup();
    assert.equal(await T.tidyKeychain(env.ctx({ platform })), null);
    assert.deepEqual(env.calls, []);
  }
});

test('old preferences: removed only once this app has the new identifier and no other copy uses the old one', async () => {
  const prefs = (env) => {
    const file = path.join(env.home, 'Library', 'Preferences', `${T.OLD_ID}.plist`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'plist');
    return file;
  };
  // Still the old identifier (2.0.5 and earlier): they are this app's own.
  let env = setup();
  let file = prefs(env);
  let own = env.addApp(env.system, 'call.md.app', { id: T.OLD_ID, version: '2.0.5' });
  assert.equal(await T.tidyPreferences(env.ctx({ exe: exeOf(own), version: '2.0.5' })), false);
  assert.ok(fs.existsSync(file));

  // The new identifier, no other copy: the service forgets them and the file goes.
  env = setup();
  file = prefs(env);
  own = env.addApp(env.system, 'call.md.app', { id: T.NEW_ID, version: '2.0.6' });
  assert.equal(await T.tidyPreferences(env.ctx({ exe: exeOf(own) })), true);
  assert.ok(!fs.existsSync(file));
  assert.ok(env.calls.some((c) => c[0] === '/usr/bin/defaults' && c[1] === 'delete' && c[2] === T.OLD_ID));

  // Another copy with the old identifier (one that stayed, the plugin's app): kept.
  env = setup();
  file = prefs(env);
  own = env.addApp(env.system, 'call.md.app', { id: T.NEW_ID, version: '2.0.6' });
  env.addApp(env.user, 'Call.md.app', { id: T.OLD_ID, version: '42.11.18', config: { data_dir: '/x' } });
  assert.equal(await T.tidyPreferences(env.ctx({ exe: exeOf(own) })), false);
  assert.ok(fs.existsSync(file));

  // Off a Mac: nothing.
  env = setup();
  assert.equal(await T.tidyPreferences(env.ctx({ platform: 'win32', exe: 'C:\\Call.md\\Call.md.exe' })), false);
  assert.deepEqual(env.calls, []);
});

test('update files: folders of versions up to this one go; a newer one, ready or downloading, and other files stay', async () => {
  const env = setup();
  const updates = path.join(env.root, 'data', 'updates');
  for (const v of ['2.0.4', '2.0.5', '2.0.6', '2.0.7', '2.1.0']) {
    fs.mkdirSync(path.join(updates, v, 'unpacked'), { recursive: true });
    fs.writeFileSync(path.join(updates, v, 'update.zip'), 'zip');
  }
  fs.mkdirSync(path.join(updates, '2.0.6', 'previous.app'), { recursive: true });
  fs.writeFileSync(path.join(updates, 'failures.json'), '{}');
  fs.mkdirSync(path.join(updates, 'other'));
  for (const platform of ['darwin', 'win32', 'linux']) {
    const removed = await T.tidyUpdates(env.ctx({ platform }));
    if (platform === 'darwin') assert.deepEqual(removed.sort(), ['2.0.4', '2.0.5', '2.0.6']);
    else assert.deepEqual(removed, []);
  }
  assert.deepEqual(fs.readdirSync(updates).sort(), ['2.0.7', '2.1.0', 'failures.json', 'other']);
  assert.ok(fs.existsSync(path.join(updates, '2.0.7', 'update.zip')));
  // No updates folder, or no version: nothing.
  assert.deepEqual(await T.tidyUpdates(env.ctx({ dataDir: path.join(env.root, 'none') })), []);
  assert.deepEqual(await T.tidyUpdates(env.ctx({ version: undefined })), []);
});

test('update files are tidied on Windows and Linux too', async () => {
  for (const platform of ['win32', 'linux']) {
    const env = setup();
    const updates = path.join(env.root, 'data', 'updates');
    fs.mkdirSync(path.join(updates, '2.0.5'), { recursive: true });
    fs.mkdirSync(path.join(updates, '2.0.9'), { recursive: true });
    assert.deepEqual(await T.tidyUpdates(env.ctx({ platform })), ['2.0.5']);
    assert.deepEqual(fs.readdirSync(updates), ['2.0.9']);
  }
});

test('runs once per version, only in a built app, and an error in one step neither stops the others nor throws', async () => {
  const ran = [];
  let done = null;
  const steps = [
    ['one', async () => ran.push('one')],
    ['two', async () => { ran.push('two'); throw new Error('boom'); }],
    ['three', () => { ran.push('three'); throw new Error('sync boom'); }],
    ['four', async () => ran.push('four')],
  ];
  const logs = [];
  const ctx = { installed: true, version: '2.0.6', steps, doneVersion: () => done, markDone: (v) => (done = v), log: (level, message) => logs.push([level, message]) };
  assert.equal(await T.tidyOnce(ctx), true);
  assert.deepEqual(ran, ['one', 'two', 'three', 'four']);
  assert.equal(done, '2.0.6');
  assert.deepEqual(logs, [['warn', 'tidy: skipped two'], ['warn', 'tidy: skipped three']]);

  assert.equal(await T.tidyOnce(ctx), false, 'not again for the same version');
  assert.equal(ran.length, 4);
  assert.equal(await T.tidyOnce({ ...ctx, version: '2.0.7' }), true, 'again after the next update');
  assert.equal(done, '2.0.7');

  assert.equal(await T.tidyOnce({ ...ctx, version: '2.0.8', installed: false }), false, 'a development run tidies nothing');
  assert.equal(await T.tidyOnce({ ...ctx, version: '2.0.8', doneVersion: () => { throw new Error('x'); } }), false);
  assert.equal(await T.tidyOnce({ ...ctx, version: '2.0.8', markDone: () => { throw new Error('x'); }, log: () => { throw new Error('y'); } }), true);
});

test('waits while busy (a recording, its processing, quitting), then tidies once in the background, and never throws', async () => {
  const timers = [];
  const setTimer = (fn, ms) => {
    timers.push({ fn, ms });
    return { unref() {} };
  };
  let busy = true;
  let done = null;
  const ran = [];
  T.tidyLater({ setTimer, delayMs: 10_000, retryMs: 300_000, busy: () => busy, installed: true, version: '2.0.6', steps: [['x', async () => ran.push('x')]], doneVersion: () => done, markDone: (v) => (done = v) });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 10_000);
  assert.deepEqual(ran, [], 'nothing at start');
  timers[0].fn();
  assert.equal(timers.length, 2);
  assert.equal(timers[1].ms, 300_000, 'busy: looks again later');
  assert.deepEqual(ran, []);
  busy = false;
  timers[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ran, ['x']);
  assert.equal(done, '2.0.6');

  // busy() that throws counts as busy; a timer that cannot be set is no error.
  const later = [];
  T.tidyLater({ setTimer: (fn, ms) => later.push(ms) && { unref() {} }, busy: () => { throw new Error('no recorder'); }, installed: true, version: '2.0.6', doneVersion: () => null, markDone: () => {} });
  assert.doesNotThrow(() => T.tidyLater({ setTimer: () => { throw new Error('no timers'); }, installed: true, version: '2.0.6' }));
});

test('an older copy that runs is found with its process, so the newer one can ask for it to be quit; none when it is not running or would be kept', async () => {
  const env = setup();
  const own = env.addApp(env.system, 'Call.md.app', { id: T.NEW_ID, version: '2.0.8', config: { standalone: true } });
  const v2 = env.addApp(env.system, 'call.md-v2.app', { version: '2.0.4', config: { standalone: true } });
  env.processes = ['/usr/sbin/cfprefsd', `${v2}/Contents/Frameworks/Call.md Helper.app/Contents/MacOS/Call.md Helper`, exeOf(v2)];
  assert.deepEqual(await T.runningOlderCopy(env.ctx({ exe: exeOf(own), version: '2.0.8' })), { path: v2, version: '2.0.4', pid: 103 }, 'the app itself, not its helper');
  assert.deepEqual(env.trashed, [], 'nothing moves while it runs');

  // Not running: nothing to ask (the clean-up moves it as before).
  env.processes = ['/usr/sbin/cfprefsd'];
  assert.equal(await T.runningOlderCopy(env.ctx({ exe: exeOf(own), version: '2.0.8' })), null);

  // Running but kept anyway: newer than this one, Call.md 1.x, signed by another developer, or this app run twice.
  for (const [over, why] of [
    [{ version: '2.0.9' }, 'newer'],
    [{ id: T.NEW_ID, version: '1.1.0' }, '1.x'],
    [{ team: TEAM }, 'another developer'],
  ]) {
    const e = setup();
    const mine = e.addApp(e.system, 'Call.md.app', { id: T.NEW_ID, version: '2.0.8' });
    const other = e.addApp(e.system, 'call.md-v2.app', over);
    e.processes = [exeOf(other)];
    assert.equal(await T.runningOlderCopy(e.ctx({ exe: exeOf(mine), version: '2.0.8' })), null, why);
  }
  env.processes = [exeOf(own)];
  assert.equal(await T.runningOlderCopy(env.ctx({ exe: exeOf(own), version: '2.0.8' })), null, 'this app opened twice');
  // Off a Mac, or run from outside the Applications folders: nothing.
  assert.equal(await T.runningOlderCopy(env.ctx({ exe: exeOf(own), platform: 'win32' })), null);
  assert.equal(await T.runningOlderCopy(env.ctx({ exe: '/Volumes/Call.md/Call.md.app/Contents/MacOS/Call.md' })), null);
});
