// The starter inside Call.md.app (recorder/boot/boot.js): it holds the Microphone and Screen
// Recording permissions, so it starts only the plugin's own recorder (SEC-25, INST-65). The app
// lives in ~/Applications, so it reads the data folder from callmd.json inside itself, and says
// so plainly when the plugin was removed from Claude Code.
// Run with: node --test test/*.test.mjs

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { tmpDir, removeAll } from './sim/helpers.mjs';

const require = createRequire(import.meta.url);
const B = require('../recorder/boot/boot.js');

after(removeAll);

/**
 * <base>/data/<id> with a runtime, <base>/Applications/Call.md.app whose starter names that data
 * folder, <base>/cache with two plugin versions, a development copy and a stranger.
 */
function world() {
  const base = fs.realpathSync(tmpDir('callmd-boot-'));
  const data = path.join(base, 'data', 'call-md-call-md');
  const here = path.join(base, 'Applications', 'Call.md.app', 'Contents', 'Resources', 'app');
  fs.mkdirSync(here, { recursive: true });
  fs.writeFileSync(path.join(here, 'callmd.json'), JSON.stringify({ data_dir: data }));
  const plugin = (root, name = 'call-md', ageMs = 0, lock = 'lock-a') => {
    fs.mkdirSync(path.join(root, 'recorder'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(root, 'recorder', 'package-lock.json'), lock);
    const main = path.join(root, 'recorder', 'main.js');
    fs.writeFileSync(main, '');
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(main, t, t);
    return main;
  };
  /** An installed runtime for a package-lock, as the installer leaves it. */
  const runtimeFor = (lock, at = new Date().toISOString()) => {
    const hash = crypto.createHash('sha256').update(lock).digest('hex');
    const dir = path.join(data, 'runtimes', hash.slice(0, 16));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.installed.json'), JSON.stringify({ lock_sha256: hash, installed_at: at }));
    return dir;
  };
  const cache = path.join(base, 'cache', 'call-md', 'call-md');
  return {
    base,
    data,
    here,
    runtime: runtimeFor('lock-a'),
    runtimeFor,
    old: plugin(path.join(cache, '0.4.1'), 'call-md', 60_000),
    current: plugin(path.join(cache, '0.4.2')),
    dev: plugin(path.join(base, 'src', 'call-md')),
    devSibling: plugin(path.join(base, 'src', 'other-checkout')),
    stranger: plugin(path.join(base, 'tmp', 'evil'), 'call-md'),
    otherPlugin: plugin(path.join(base, 'cache', 'call-md', 'not-call-md', '1.0.0'), 'something-else'),
    pointTo(main, runtime) {
      fs.writeFileSync(path.join(data, 'launch.json'), JSON.stringify({ main, ...(runtime ? { runtime } : {}) }));
    },
  };
}

const EXE = '/Users/x/Applications/Call.md.app/Contents/MacOS/Electron';

test('the starter finds the data folder in the app itself, not from where the app sits', () => {
  const w = world();
  assert.deepEqual(B.readConfig(w.here), { dataDir: w.data });
  const plan = B.planStart([EXE, w.current], w.here);
  assert.equal(plan.dataDir, w.data);
  assert.equal(plan.runtime, w.runtime);
  // An app with no callmd.json (copied by hand, or damaged) starts nothing and says the plugin is gone.
  fs.rmSync(path.join(w.here, 'callmd.json'));
  const none = B.planStart([EXE, w.current], w.here);
  assert.equal(none.main, null);
  assert.equal(none.removed, true);
});

test('the plugin opening the app starts the recorder in its cache, with the folders the app owns', () => {
  const w = world();
  const plan = B.planStart([EXE, w.current, '--data-dir=/attacker/data', '--runtime=/attacker/runtime'], w.here);
  assert.equal(plan.main, w.current);
  assert.deepEqual(plan.argv, [EXE, w.current, `--data-dir=${w.data}`, `--runtime=${w.runtime}`], 'never a runtime or data folder from the arguments');
  assert.equal(B.planStart([EXE, '-psn_0_123456', w.current], w.here).main, w.current, 'the old process serial number argument is fine');
});

test('the runtime is the one launch.json names, else the one the recorder needs, and always inside the data folder', () => {
  const w = world();
  const newer = w.runtimeFor('lock-b', new Date(Date.now() + 1000).toISOString());
  w.pointTo(w.current, newer);
  assert.equal(B.planStart([EXE], w.here).runtime, newer, 'the one launch.json names');
  w.pointTo(w.current, '/attacker/runtime');
  assert.equal(B.planStart([EXE], w.here).runtime, w.runtime, 'a folder outside the data folder is not used; the package-lock picks');
  const outside = path.join(w.base, 'elsewhere');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, '.installed.json'), '{}');
  fs.symlinkSync(outside, path.join(w.data, 'runtimes', 'linked'));
  w.pointTo(w.current, path.join(w.data, 'runtimes', 'linked'));
  assert.equal(B.planStart([EXE], w.here).runtime, w.runtime, 'nor a link inside it that points out');
  fs.rmSync(w.runtime, { recursive: true });
  w.pointTo(w.current);
  assert.equal(B.planStart([EXE], w.here).runtime, newer, 'else the newest installed');
  fs.rmSync(path.join(w.data, 'runtimes'), { recursive: true });
  const plan = B.planStart([EXE], w.here);
  assert.equal(plan.main, null);
  assert.equal(plan.removed, false, 'set up again by the next session, not "removed"');
  assert.match(B.NOT_READY_MESSAGE, /^Call\.md is not set up yet\./);
});

test('a development copy starts when the plugin wrote it into launch.json', () => {
  const w = world();
  w.pointTo(w.dev);
  assert.equal(B.planStart([EXE, w.dev, `--data-dir=${w.data}`, `--runtime=${w.runtime}`], w.here).main, w.dev);
});

test('anything else asking the app to run code is refused', () => {
  const w = world();
  w.pointTo(w.dev);
  for (const argv of [
    [EXE, w.stranger],
    [EXE, w.otherPlugin],
    [EXE, w.current, '--inspect=9229'],
    [EXE, w.current, '--remote-debugging-port=9222'],
    [EXE, '--js-flags=--allow-natives-syntax', w.current],
    [EXE, w.current, w.dev],
  ]) {
    const plan = B.planStart(argv, w.here);
    assert.equal(plan.main, null, argv.join(' '));
    assert.equal(plan.refused, true, argv.join(' '));
  }
  // a link inside the cache that points outside it
  const link = path.join(w.base, 'cache', 'call-md', 'call-md', '9.9.9');
  fs.symlinkSync(path.dirname(path.dirname(w.stranger)), link);
  assert.equal(B.planStart([EXE, path.join(link, 'recorder', 'main.js')], w.here).main, null);
});

test('opened from Spotlight, Finder or Quit & Reopen with no arguments, it starts what launch.json names, or the newest copy in the cache', () => {
  const w = world();
  w.pointTo(w.current);
  assert.deepEqual(B.planStart([EXE], w.here).argv, [EXE, w.current, `--data-dir=${w.data}`, `--runtime=${w.runtime}`]);
  // the plugin was updated and that copy removed
  w.pointTo(path.join(w.base, 'cache', 'call-md', 'call-md', '0.3.0', 'recorder', 'main.js'));
  assert.equal(B.planStart([EXE], w.here).main, w.current);
  // a deleted development copy: its neighbours are not the plugin (INST-65)
  w.pointTo(path.join(w.base, 'src', 'deleted-checkout', 'recorder', 'main.js'));
  const plan = B.planStart([EXE], w.here);
  assert.equal(plan.main, null);
  assert.equal(plan.refused, false, 'shown with the way out, not refused');
});

test('~/.claude reached through a link: after an update removed the copy launch.json names, the newest copy starts, and a stranger still does not (review finding 2)', () => {
  const base = fs.realpathSync(tmpDir('callmd-bootlink-'));
  const realClaude = path.join(base, 'dotfiles', 'claude');
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(realClaude, { recursive: true });
  fs.symlinkSync(realClaude, path.join(base, 'home', '.claude'));
  const viaLink = path.join(base, 'home', '.claude', 'plugins');
  const data = path.join(viaLink, 'data', 'call-md-mkt'); // as an app built before 0.5.0 shipped wrote it
  fs.mkdirSync(data, { recursive: true });
  const plugin = (ver) => {
    const root = path.join(realClaude, 'plugins', 'cache', 'mkt', 'call-md', ver);
    fs.mkdirSync(path.join(root, 'recorder'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'call-md' }));
    fs.writeFileSync(path.join(root, 'recorder', 'package-lock.json'), 'lock');
    fs.writeFileSync(path.join(root, 'recorder', 'main.js'), '');
    return path.join(root, 'recorder', 'main.js');
  };
  const hash = crypto.createHash('sha256').update('lock').digest('hex');
  fs.mkdirSync(path.join(data, 'runtimes', hash.slice(0, 16)), { recursive: true });
  fs.writeFileSync(path.join(data, 'runtimes', hash.slice(0, 16), '.installed.json'), JSON.stringify({ lock_sha256: hash, installed_at: new Date().toISOString() }));
  const here = path.join(base, 'home', 'Applications', 'Call.md.app', 'Contents', 'Resources', 'app');
  fs.mkdirSync(here, { recursive: true });
  fs.writeFileSync(path.join(here, 'callmd.json'), JSON.stringify({ data_dir: data }));
  const removed = plugin('0.5.0');
  const newer = plugin('0.5.1');
  // The recorder wrote launch.json with its own real path; then the update removed 0.5.0.
  fs.writeFileSync(path.join(data, 'launch.json'), JSON.stringify({ main: removed }));
  fs.rmSync(path.dirname(path.dirname(removed)), { recursive: true });
  const plan = B.planStart([EXE], here);
  assert.equal(plan.main, newer, plan.reason);
  // A pointer to a removed copy outside the cache still finds nothing to start.
  fs.writeFileSync(path.join(data, 'launch.json'), JSON.stringify({ main: path.join(base, 'tmp', 'gone', 'recorder', 'main.js') }));
  assert.equal(B.planStart([EXE], here).main, null);
});

test('after the plugin was uninstalled, opening Call.md from Applications says so plainly and starts nothing', () => {
  assert.equal(B.REMOVED_MESSAGE, 'Call.md was removed from Claude Code. Reinstall the plugin to use it.');
  // claude plugin uninstall: the data folder goes
  const w = world();
  w.pointTo(w.current);
  fs.rmSync(w.data, { recursive: true });
  const gone = B.planStart([EXE], w.here);
  assert.equal(gone.main, null);
  assert.equal(gone.removed, true);
  assert.equal(gone.refused, false);
  // --keep-data: the data folder stays, every copy of the recorder goes
  const k = world();
  k.pointTo(k.current);
  fs.rmSync(path.join(k.base, 'cache'), { recursive: true });
  const kept = B.planStart([EXE], k.here);
  assert.equal(kept.main, null);
  assert.equal(kept.removed, true);
  assert.equal(kept.dataDir, k.data, 'so the reason goes to logs/boot.log');
  const src = fs.readFileSync(new URL('../recorder/boot/boot.js', import.meta.url), 'utf8');
  assert.match(src, /plan\.removed \? REMOVED_MESSAGE/, 'the message is what the app shows');
});
