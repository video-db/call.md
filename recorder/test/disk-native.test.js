'use strict';

// The disk addon's loader (lib/disk-native.js): nothing runs before its SHA-256 is checked, and whatever
// is wrong with the addon the answer is "unavailable", never an error, so the app goes on without it.
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ADDON, REASONS, TARGETS, VOLUME_REASON, check, diskPin, load, operations } = require('../lib/disk-native');

const RELEASE = require('../lib/release.json');
const LOADER = path.join(__dirname, '..', 'lib', 'disk-native.js');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const HERE = { platform: 'darwin', arch: 'arm64' };
const refuse = () => {
  throw Object.assign(new Error('x'), { code: 'EINVAL' });
};
const working = (platform = 'darwin') => Object.fromEntries(operations(platform).map((n) => [n, () => refuse()]));

function runtime(bytes = Buffer.from('addon bytes')) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-disk-')));
  fs.mkdirSync(path.join(dir, 'native'));
  if (bytes) fs.writeFileSync(path.join(dir, ADDON), bytes);
  return dir;
}
const pinnedTo = (sum) => ({ disk: { ...RELEASE.disk, targets: Object.fromEntries(Object.entries(TARGETS).map(([k, p]) => [k, { path: p, sha256: sum }])) } });
const good = pinnedTo(sha('addon bytes'));

function expectOff(options, reason) {
  let opened = 0;
  const r = load({ ...HERE, release: good, open: () => { opened += 1; return working(); }, ...options });
  assert.deepEqual({ ...r }, { native: 'unavailable', reason, digest: null, disk: null });
  assert.ok(REASONS.includes(reason));
  return opened;
}

test('the pinned addon loads and offers exactly the platform\'s operations', () => {
  const entered = [];
  const r = load({ ...HERE, runtimeDir: runtime(), release: good, open: () => working(), entering: (d) => entered.push(d) });
  assert.equal(r.native, 'available');
  assert.equal(r.reason, 'ok');
  assert.equal(r.digest, sha('addon bytes'));
  assert.deepEqual(Object.keys(r.disk), ['moveExclusive', 'verifyVolume']);
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.disk));
  assert.deepEqual(entered, [r.digest], 'said once, before the load');
  const win = load({ platform: 'win32', arch: 'x64', runtimeDir: runtime(), release: good, open: () => working('win32') });
  assert.deepEqual(Object.keys(win.disk), ['createPrivateDir', 'moveExclusive', 'verifyPrivate', 'verifyVolume', 'writePrivateStage']);
});

test('a missing addon, folder or runtime is "missing"', () => {
  assert.equal(expectOff({ runtimeDir: runtime(null) }, 'missing'), 0);
  assert.equal(expectOff({ runtimeDir: path.join(runtime(null), 'gone') }, 'missing'), 0);
  assert.equal(expectOff({ runtimeDir: 'relative' }, 'missing'), 0);
  assert.equal(expectOff({ runtimeDir: undefined }, 'missing'), 0);
});

test('bytes that are not the pinned ones never run', () => {
  assert.equal(expectOff({ runtimeDir: runtime(Buffer.from('addon bytez')) }, 'digest'), 0);
  assert.equal(expectOff({ runtimeDir: runtime(Buffer.alloc(0)) }, 'digest'), 0);
  assert.equal(expectOff({ runtimeDir: runtime(), release: pinnedTo(null) }, 'digest'), 0, 'no pin yet');
  assert.equal(expectOff({ runtimeDir: runtime(), release: {} }, 'digest'), 0, 'no disk entry');
});

test('a link, a second name or a folder in the addon\'s place never runs', () => {
  const linked = runtime(null);
  fs.writeFileSync(path.join(linked, 'real'), 'addon bytes');
  fs.symlinkSync(path.join(linked, 'real'), path.join(linked, ADDON));
  assert.equal(expectOff({ runtimeDir: linked }, 'digest'), 0);
  const twice = runtime();
  fs.linkSync(path.join(twice, ADDON), path.join(twice, 'other'));
  assert.equal(expectOff({ runtimeDir: twice }, 'digest'), 0);
  const folder = runtime(null);
  fs.mkdirSync(path.join(folder, ADDON));
  assert.equal(expectOff({ runtimeDir: folder }, 'digest'), 0);
  const through = runtime(null);
  fs.rmdirSync(path.join(through, 'native'));
  fs.symlinkSync(path.join(runtime(), 'native'), path.join(through, 'native'), 'junction');
  assert.equal(expectOff({ runtimeDir: through }, 'digest'), 0);
});

test('a file swapped between the check and the load never runs', () => {
  const dir = runtime();
  const swap = () => {
    fs.unlinkSync(path.join(dir, ADDON));
    fs.writeFileSync(path.join(dir, ADDON), 'addon bytes');
  };
  assert.equal(expectOff({ runtimeDir: dir, entering: swap }, 'digest'), 0);
});

test('a failed load, a digest that crashed before and a refused load phase are "load"', () => {
  const dir = runtime();
  assert.equal(expectOff({ runtimeDir: dir, open: () => { throw new Error('/private/path image not found'); } }, 'load'), 0);
  assert.equal(expectOff({ runtimeDir: dir, skip: [sha('addon bytes')] }, 'load'), 0);
  assert.equal(expectOff({ runtimeDir: dir, entering: () => { throw new Error('channel lost'); } }, 'load'), 0);
});

test('anything but the exact operations is "unsupported"', () => {
  const dir = runtime();
  const with_ = (exported, more = {}) => assert.equal(expectOff({ runtimeDir: dir, open: () => exported, ...more }, 'unsupported'), 0);
  with_({});
  with_(null);
  with_({ ...working(), run: refuse });
  with_({ moveExclusive: refuse });
  for (const other of ['text', () => undefined, () => { throw new Error('other'); }]) with_({ ...working(), moveExclusive: other });
  with_(working('darwin'), { platform: 'win32', arch: 'x64' });
  assert.equal(expectOff({ runtimeDir: dir, platform: 'linux', arch: 'arm64' }, 'unsupported'), 0, 'a computer with no build');
});

test('verifyVolume passes only a drive that is known to do it; one it cannot read or does not know is unsupported', () => {
  const dir = runtime();
  const fail = (code) => () => { throw Object.assign(new Error(code), { code }); };
  const asked = (volume, more = {}) => {
    const { disk } = load({ ...HERE, runtimeDir: dir, release: good, open: () => ({ ...working(more.platform), verifyVolume: (...args) => (args.length ? volume() : refuse()) }), ...more });
    try {
      return disk.verifyVolume('/x') ?? 'ok';
    } catch (e) {
      assert.equal(e.reason, e.code === 'ENOTSUP' ? VOLUME_REASON : undefined);
      return e.code;
    }
  };
  const fine = () => undefined;
  const linux = (type) => ({ platform: 'linux', arch: 'x64', typeOf: () => type });
  assert.equal(asked(fine, { platform: 'darwin', arch: 'arm64' }), 'ok');
  for (const type of [0xef53, 0x9123683e, 0x9123683e | 0, 0x58465342]) assert.equal(asked(fine, linux(type)), 'ok');
  for (const type of [0x6969, 0xff534d42 | 0, 0x65735546, 0x794c7630, 0x2fc12fc1, 0]) assert.equal(asked(fine, linux(type)), 'ENOTSUP', 'NFS, SMB, FUSE, overlay, ZFS or unknown');
  assert.equal(asked(fine, { ...linux(0), typeOf: fail('EIO') }), 'ENOTSUP');
  for (const code of ['EIO', 'EACCES', 'ENOTSUP', 'EBUSY']) assert.equal(asked(fail(code), linux(0xef53)), 'ENOTSUP');
  for (const code of ['EINVAL', 'ENOENT', 'ECHANGED']) assert.equal(asked(fail(code), linux(0xef53)), code, 'about the path, not the drive');
  assert.equal(VOLUME_REASON, 'delete_volume_unsupported');
  assert.ok(!REASONS.includes(VOLUME_REASON), 'never taken for a missing or damaged addon');
});

test('only the loader, its check and Delete know verifyVolume, so recording, saving and Rename cannot depend on it', () => {
  const root = path.join(__dirname, '..', '..');
  const users = ['recorder', 'scripts', 'hooks', 'monitors'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(d, f)))
    .filter((f) => /\.(js|cjs|mjs)$/.test(f) && !/node_modules|[\\/]test[\\/]/.test(f) && /verifyVolume|delete_volume_unsupported|VOLUME_REASON/.test(fs.readFileSync(path.join(root, f), 'utf8')))
    .map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(users, ['recorder/lib/delete-disk.js', 'recorder/lib/disk-native.js', 'scripts/lib/disk-probe.cjs']);
});

test('release.json\'s entry names exactly the four builds at their fixed places', () => {
  assert.ok(diskPin(RELEASE), 'this release\'s own entry is whole');
  const bad = (change) => {
    const disk = structuredClone(RELEASE.disk);
    change(disk);
    assert.equal(diskPin({ disk }), null);
  };
  bad((d) => delete d.targets['linux-x64']);
  bad((d) => { d.targets['linux-arm64'] = { path: 'native/disk/release/linux-arm64/callmd_disk.node', sha256: null }; });
  bad((d) => { d.targets['darwin-x64'].path = 'native/disk/release/darwin-arm64/callmd_disk.node'; });
  bad((d) => { d.targets['darwin-x64'].path = '../callmd_disk.node'; });
  bad((d) => { d.targets['darwin-x64'].sha256 = 'A'.repeat(64); });
  bad((d) => { d.targets['darwin-x64'].url = 'https://example.test'; });
  bad((d) => { d.napi = 9; });
  bad((d) => { d.recipe = '../v1.json'; });
  bad((d) => { d.more = true; });
});

test('in a plain Node process, damaged bytes with a matching pin give "load" and the process lives on', () => {
  const key = `${process.platform}-${process.arch}`;
  if (!TARGETS[key]) return;
  const code = `const r = require(${JSON.stringify(LOADER)}).load({ runtimeDir: process.argv[1], release: JSON.parse(process.argv[2]) }); console.log(r.native, r.reason, r.disk);`;
  const run = (dir, release) => spawnSync(process.execPath, ['-e', code, dir, JSON.stringify(release)], { encoding: 'utf8' });
  const r = run(runtime(), good);
  assert.equal(r.stdout, 'unavailable load null\n', r.stderr);
  assert.equal(r.status, 0);
  assert.equal(run(runtime(null), good).stdout, 'unavailable missing null\n');
  assert.equal(run(runtime(Buffer.from('else')), good).stdout, 'unavailable digest null\n');
});

test('a health check reads the file and never loads or changes it', () => {
  const at = (options) => check({ ...HERE, release: good, ...options });
  const dir = runtime(Buffer.from('else'));
  assert.equal(at({ runtimeDir: runtime() }), 'ok');
  assert.equal(at({ runtimeDir: runtime(null) }), 'missing');
  assert.equal(at({ runtimeDir: path.join(dir, 'gone') }), 'missing');
  assert.equal(at({ runtimeDir: dir }), 'digest');
  assert.equal(fs.readFileSync(path.join(dir, ADDON), 'utf8'), 'else');
  for (const release of [{}, pinnedTo(null)]) assert.equal(at({ runtimeDir: dir, release }), 'unpinned');
  assert.equal(at({ runtimeDir: dir, platform: 'linux', arch: 'arm64' }), 'unpinned');
});

test('while Delete is off nothing loads the addon but its checks: Delete\'s own steps are the only other place', () => {
  const root = path.join(__dirname, '..', '..');
  const files = ['recorder', 'scripts', 'hooks', 'monitors'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(d, f)))
    .filter((f) => /\.(js|cjs|mjs)$/.test(f) && !/node_modules|[\\/]test[\\/]/.test(f));
  const users = files.filter((f) => /disk-native(\.js)?['"]/.test(fs.readFileSync(path.join(root, f), 'utf8'))).map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(users, ['recorder/lib/delete-thread.js', 'recorder/lib/disk-trial.js', 'recorder/lib/release.js', 'scripts/build-disk-native.mjs', 'scripts/lib/common.mjs', 'scripts/lib/disk-package.mjs', 'scripts/lib/disk-probe.cjs', 'scripts/lib/disk-runtime.mjs', 'scripts/release-preflight.mjs']);
  const loads = users.filter((f) => /\bload\b[^\n]*disk-native|diskNative\.load/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(loads, ['recorder/lib/disk-trial.js', 'scripts/lib/disk-probe.cjs'], 'only the checks in a process of their own');
  const main = fs.readFileSync(path.join(root, 'recorder', 'main.js'), 'utf8');
  assert.match(main, /^const DELETE_ENABLED = false;$/m);
  assert.match(main, /deleteModule: DELETE_ENABLED \? new DeleteModule/, 'without it the steps and the trial are never asked for');
});
