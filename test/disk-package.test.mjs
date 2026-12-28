// The disk addon in a release (scripts/lib/disk-package.mjs, scripts/build-disk-native.mjs): the build stops
// unless the four pinned builds are in the source, exactly one is in each product, and it works.
import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { IN_APP, checkArchiveNames, checkProduct, checkSourceTree, machineOf, openInstaller, probeAddon, probeSteps, stageAddon } from '../scripts/lib/disk-package.mjs';
import { checkNeeds, linuxNeeds, macBuild, windowsNeeds } from '../scripts/lib/disk-runtime.mjs';
import { buildTwice, checkPinnedDigest, checkSources, checkToolchain, filesRead, newestGlibc, openPins, readRecipe, sourceSums } from '../scripts/build-disk-native.mjs';
import { PLUGIN_PARTS, RELEASE_ONLY, codeToSign } from '../scripts/build-standalone.mjs';
import { KEYS, program, putAddons, sha256 } from './sim/disk-addons.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE = require('../recorder/lib/release.json');
const { TARGETS, operations } = require('../recorder/lib/disk-native.js');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-disk-')));

function source() {
  const root = tmp();
  return { root, release: putAddons(root, RELEASE) };
}

/** A finished product with the addon in it: <dir>/resources/app/runtime/native/callmd_disk.node. */
function product(key = 'darwin-arm64') {
  const { root, release } = source();
  const dir = tmp();
  const appDir = path.join(dir, 'resources', 'app');
  fs.mkdirSync(path.join(appDir, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'boot.js'), '// callmd-disk-addon in a script is no program');
  stageAddon({ root, release, key, appDir });
  return { dir, appDir, key, release, addon: path.join(appDir, IN_APP) };
}

test('each target gets its own addon, and only that one', () => {
  for (const key of KEYS) {
    const p = product(key);
    assert.deepEqual(fs.readFileSync(p.addon), program(key));
    checkProduct(p);
    for (const other of KEYS.filter((k) => k !== key)) assert.throws(() => checkProduct({ ...p, key: other }), /is not the disk addon release\.json pins/);
  }
});

test('the source tree holds the four pinned builds and nothing else', () => {
  const at = (root, key = 'win32-x64') => path.join(root, TARGETS[key]);
  const reject = (change, message) => {
    const { root, release } = source();
    const next = change(root, release) || release;
    assert.throws(() => checkSourceTree(root, next), message);
    const appDir = tmp();
    fs.mkdirSync(path.join(appDir, 'runtime'));
    assert.throws(() => stageAddon({ root, release: next, key: 'darwin-arm64', appDir }), message);
    assert.equal(fs.existsSync(path.join(appDir, IN_APP)), false, 'nothing is staged');
  };
  const { root, release } = source();
  checkSourceTree(root, release);
  const extra = /does not belong/;
  reject((r) => fs.rmSync(path.join(r, 'native'), { recursive: true }), /is missing/);
  reject((r) => fs.unlinkSync(at(r)), /is missing/);
  reject((r) => fs.writeFileSync(at(r), 'changed'), /is not the disk addon/);
  reject((r) => fs.writeFileSync(path.join(path.dirname(at(r)), '.hidden'), ''), extra);
  reject((r) => fs.mkdirSync(path.join(r, 'native/disk/release/empty')), extra);
  reject((r) => fs.writeFileSync(path.join(r, 'native/disk/release/README.md'), ''), extra);
  reject((r) => fs.renameSync(at(r), path.join(path.dirname(at(r)), 'CallMD_disk.node')), /does not belong|is missing/);
  reject((r) => { fs.unlinkSync(at(r)); fs.mkdirSync(at(r)); }, extra);
  reject((r) => { fs.renameSync(at(r), path.join(r, 'moved')); fs.symlinkSync(path.join(r, 'moved'), at(r)); }, extra);
  reject((r) => fs.linkSync(at(r), path.join(r, 'second-name')), /is a link/);
  reject((r) => { fs.renameSync(path.dirname(at(r)), path.join(r, 'away')); fs.symlinkSync(path.join(r, 'away'), path.dirname(at(r)), 'junction'); }, extra);
  reject((r) => { fs.renameSync(path.join(r, 'native'), path.join(r, 'away')); fs.symlinkSync(path.join(r, 'away'), path.join(r, 'native'), 'junction'); }, /link/);
  // Each pin right for its bytes, the bytes for another computer.
  reject((r, rel) => {
    const swapped = { 'darwin-arm64': 'darwin-x64', 'darwin-x64': 'darwin-arm64' };
    return putAddons(r, rel, (key) => program(swapped[key] || key));
  }, /is not built for darwin/);
  reject((r, rel) => putAddons(r, rel, () => Buffer.from('not a program')), /is not built for/);
  reject((r, rel) => ({ ...rel, disk: { ...rel.disk, targets: { ...rel.disk.targets, 'linux-x64': { path: TARGETS['linux-x64'], sha256: null } } } }), /pins no disk addon for linux-x64/);
  reject((r, rel) => ({ ...rel, disk: undefined }), /no usable "disk" entry/);
});

test('a product with a missing, changed, linked or second addon is refused', () => {
  const reject = (change, message) => {
    const p = product();
    change(p);
    assert.throws(() => checkProduct(p), message);
  };
  const second = /a second disk addon/;
  const plugin = (p, name) => {
    const dir = path.join(p.appDir, 'plugin', 'recorder');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, name);
  };
  reject((p) => fs.unlinkSync(p.addon), /is missing/);
  reject((p) => fs.appendFileSync(p.addon, 'x'), /is not the disk addon/);
  reject((p) => { fs.renameSync(p.addon, path.join(p.dir, 'x')); fs.symlinkSync(path.join(p.dir, 'x'), p.addon); }, /is a link/);
  reject((p) => fs.linkSync(p.addon, path.join(p.dir, 'other')), /is a link/);
  reject((p) => fs.copyFileSync(p.addon, plugin(p, 'callmd_disk.node')), second);
  reject((p) => fs.copyFileSync(p.addon, plugin(p, 'renamed.bin')), second);
  reject((p) => fs.writeFileSync(plugin(p, 'foreign.node'), program('win32-x64')), second);
  reject((p) => fs.writeFileSync(plugin(p, 'other-build'), Buffer.concat([program('darwin-arm64'), Buffer.from('changed')])), second);
  reject((p) => fs.writeFileSync(plugin(p, 'large'), Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.alloc(4 * 1024 * 1024 + 5), Buffer.from('callmd-disk-addon')])), second);
  reject((p) => fs.writeFileSync(plugin(p, 'app.asar'), Buffer.concat([Buffer.alloc(300), program('darwin-arm64')])), second);
  reject((p) => fs.writeFileSync(plugin(p, 'Callmd_Disk.node.bak'), ''), second);
  reject((p) => fs.symlinkSync(p.addon, plugin(p, 'link')), second);
  // A link to a folder it is in is a second way to it.
  for (const up of ['.', '..', '../..', '../../../..']) reject((p) => fs.symlinkSync(path.resolve(path.dirname(p.addon), up), plugin(p, 'folder'), 'junction'), second);
  reject((p) => {
    const first = plugin(p, 'first');
    fs.symlinkSync(path.dirname(p.addon), first, 'junction');
    fs.renameSync(first, path.join(p.dir, 'first'));
    fs.symlinkSync(path.join(p.dir, 'first'), plugin(p, 'then'), 'junction');
  }, second);
  reject((p) => fs.writeFileSync(path.join(path.dirname(p.addon), 'more'), ''), /holds more than/);
});

test('links that do not lead to the addon stay, as Mac frameworks have them', () => {
  const p = product();
  fs.mkdirSync(path.join(p.dir, 'Versions', 'A'), { recursive: true });
  fs.symlinkSync(path.join(p.dir, 'Versions', 'A'), path.join(p.dir, 'Versions', 'Current'), 'junction');
  fs.mkdirSync(path.join(p.appDir, 'runtime', 'nat'));
  fs.symlinkSync(path.join(p.appDir, 'runtime', 'nat'), path.join(p.dir, 'near'), 'junction'); // the start of the same path
  checkProduct(p);
});

test('a Mac addon for another macOS, or without a UUID, is neither staged nor accepted, whatever its pin says', () => {
  for (const [options, message] of [[{ minos: 0x000f0000 }, /built for macOS 15\.0, not 13\.0/], [{ minos: 0x000d0100 }, /macOS 13\.1, not/], [{ uuid: false }, /has no UUID/]]) {
    for (const key of ['darwin-arm64', 'darwin-x64']) {
      const { root, release } = source();
      const bytes = (k) => program(k, undefined, k === key ? options : undefined);
      const appDir = tmp();
      fs.mkdirSync(path.join(appDir, 'runtime'));
      assert.throws(() => stageAddon({ root, release: putAddons(root, release, bytes), key, appDir }), message);
      const p = product(key);
      fs.writeFileSync(p.addon, bytes(key));
      const targets = { ...p.release.disk.targets, [key]: { path: TARGETS[key], sha256: sha256(bytes(key)) } };
      assert.throws(() => checkProduct({ ...p, release: { disk: { ...p.release.disk, targets } } }), message);
    }
  }
  assert.deepEqual(macBuild(program('darwin-x64')), { minos: '13.0', uuid: true });
});

test('a Linux addon that needs a newer glibc or another library is neither staged nor accepted, whatever its pin says', () => {
  const key = 'linux-x64';
  const cases = [
    [{ versions: ['GLIBC_2.2.5', 'GLIBC_2.35'] }, /needs GLIBC_2\.35, not GLIBC_2\.34 or older/],
    [{ versions: ['GLIBC_2.34', 'GLIBC_3.0'] }, /needs GLIBC_3\.0/],
    [{ versions: ['GLIBC_2.33', 'GLIBC_ABI_DT_RELR'] }, /needs GLIBC_ABI_DT_RELR/],
    [{ versions: ['GLIBC_PRIVATE'] }, /needs GLIBC_PRIVATE/],
    [{ versions: [] }, /does not say which GLIBC/],
    [{ needed: ['libc.so.6', 'libstdc++.so.6'] }, /needs libc\.so\.6, libstdc\+\+\.so\.6, not libc\.so\.6 alone/],
    [{ needed: ['libgcc_s.so.1'] }, /needs libgcc_s\.so\.1, not/],
    ...['libc.so.7', 'libc.so.6.1', 'libc.so', 'LIBC.so.6'].map((name) => [{ needed: [name] }, /not libc\.so\.6 alone/]),
    [{ versions: ['GLIBC_2.33', 'GLIBCXX_3.4'] }, /needs GLIBCXX_3\.4/],
    ...[[15, 'RPATH'], [29, 'RUNPATH'], [0x7fffffff, 'FILTER'], [0x7ffffffd, 'AUXILIARY'], [0x6ffffefc, 'AUDIT'], [0x6ffffefb, 'DEPAUDIT']].map(([tag, name]) => [{ extras: [tag] }, new RegExp(`has ${name}, which can bring in`)]),
    [{ needed: [] }, /needs no library/],
  ];
  for (const [options, message] of cases) {
    const { root, release } = source();
    const bytes = (k) => program(k, undefined, k === key ? options : undefined);
    const appDir = tmp();
    fs.mkdirSync(path.join(appDir, 'runtime'));
    assert.throws(() => stageAddon({ root, release: putAddons(root, release, bytes), key, appDir }), message);
    assert.equal(fs.existsSync(path.join(appDir, IN_APP)), false);
    const p = product(key);
    fs.writeFileSync(p.addon, bytes(key));
    const targets = { ...p.release.disk.targets, [key]: { path: TARGETS[key], sha256: sha256(bytes(key)) } };
    assert.throws(() => checkProduct({ ...p, release: { disk: { ...p.release.disk, targets } } }), message);
  }
  assert.deepEqual(linuxNeeds(program(key, undefined, { versions: ['GLIBC_2.3.4', 'GLIBC_2.34'] })), { needed: ['libc.so.6'], versions: ['GLIBC_2.3.4', 'GLIBC_2.34'], extras: [] });
  assert.throws(() => linuxNeeds(program(key).subarray(0, 300)));
});

test('a Windows addon that needs another DLL is neither staged nor accepted, whatever its pin says', () => {
  const key = 'win32-x64';
  const cases = [
    [{ imports: ['KERNEL32.dll', 'VCRUNTIME140.dll'] }, /needs VCRUNTIME140\.dll, not/],
    [{ imports: ['kernel32.dll.other.dll'] }, /needs kernel32\.dll\.other\.dll/],
    [{ imports: ['node.exe', 'KERNEL32.dll'] }, /needs node\.exe/],
    [{ imports: [] }, /needs no library/],
    [{ delayed: [] }, /loads nothing at first use/],
    [{ delayed: ['node.exe', 'WS2_32.dll'] }, /loads node\.exe, WS2_32\.dll at first use/],
  ];
  for (const [options, message] of cases) {
    const { root, release } = source();
    const bytes = (k) => program(k, undefined, k === key ? options : undefined);
    const appDir = tmp();
    fs.mkdirSync(path.join(appDir, 'runtime'));
    assert.throws(() => stageAddon({ root, release: putAddons(root, release, bytes), key, appDir }), message);
    assert.equal(fs.existsSync(path.join(appDir, IN_APP)), false);
    const p = product(key);
    fs.writeFileSync(p.addon, bytes(key));
    const targets = { ...p.release.disk.targets, [key]: { path: TARGETS[key], sha256: sha256(bytes(key)) } };
    assert.throws(() => checkProduct({ ...p, release: { disk: { ...p.release.disk, targets } } }), message);
  }
  checkNeeds(program(key, undefined, { imports: ['advapi32.DLL', 'Kernel32.dll'], delayed: ['NODE.EXE'] }), key, 'it');
  assert.deepEqual(windowsNeeds(program(key)), { imports: ['KERNEL32.dll', 'ADVAPI32.dll'], delayed: ['node.exe'] });
  assert.throws(() => checkNeeds(program(key).subarray(0, 600), key, 'it'), /cannot be read/);
});

test('a build that differs from the pinned one stops, and no script or workflow writes a pin', () => {
  const [one, two] = ['a'.repeat(64), 'b'.repeat(64)];
  const { recipe } = readRecipe(ROOT);
  const pin = structuredClone(RELEASE.disk);
  for (const key of KEYS) {
    assert.match(recipe.targets[key].unsigned_sha256, /^[0-9a-f]{64}$/, `${key} is pinned before signing`);
    pin.targets[key].sha256 = key.startsWith('darwin') ? two : one; // the Mac's are pinned signed
    assert.equal(checkPinnedDigest(key, one, one, pin), null);
    assert.throws(() => checkPinnedDigest(key, two, one, pin), new RegExp(`${two}.*is not the one the recipe pins for ${key} \\(${one}\\)\\. A new pin needs a review`));
  }
  for (const key of ['win32-x64', 'linux-x64']) assert.throws(() => checkPinnedDigest(key, two, two, pin), /is not the one release\.json pins/);
  // A pin that is taken out is said, never passed over: the recipe's stops the build, release.json's stops the release.
  assert.throws(() => checkToolchain({ image: {}, tools: {}, inputs: {}, unsigned_sha256: null }), /no verified value for unsigned_sha256/);
  pin.targets['linux-x64'].sha256 = null;
  assert.match(checkPinnedDigest('linux-x64', one, one, pin), /pins no final linux-x64 file yet/);
  assert.deepEqual(openPins(recipe.targets), []);
  const build = fs.readFileSync(path.join(ROOT, 'scripts/build-disk-native.mjs'), 'utf8');
  assert.match(build, /= dev \? null : checkPinnedDigest\(key, built\.digests\[0\], target\.unsigned_sha256, pin\);/);
  assert.deepEqual([...build.matchAll(/(?:writeFileSync|copyFileSync)\(([^\n]*)/g)].map((m) => m[1]), ['built.file, file);', "path.join(out, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\\n`);"], 'only into the output folder');
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, '.github/workflows/disk-addon.yml'), 'utf8'), /git (add|commit|push)|continue-on-error|\|\| true|--candidate|--dev/);
});

test('an archive is refused before it is unpacked when a name is in it twice or leads out of it', () => {
  checkArchiveNames(['Call.md.app/', 'Call.md.app/Contents/', 'Call.md.app/Contents/a']);
  assert.throws(() => checkArchiveNames(['a/b', 'a/b']), /twice/);
  assert.throws(() => checkArchiveNames(['a/callmd_disk.node', 'a/CALLMD_disk.node']), /twice/);
  assert.throws(() => checkArchiveNames(['a/é', 'a/e\u0301']), /twice/);
  for (const name of ['../a', 'a/../../b', '/a', 'C:/a', 'a\\..\\b']) assert.throws(() => checkArchiveNames([name]), /outside itself/, name);
});

test('the check in a process of its own passes only on the complete answer', () => {
  const p = product();
  const answer = { native: 'available', reason: 'ok', digest: p.release.disk.targets[p.key].sha256, platform: 'darwin', arch: 'arm64', operations: operations('darwin'), steps: probeSteps('darwin') };
  const probe = (code, timeoutMs) => probeAddon({ runtimeDir: path.join(p.appDir, 'runtime'), key: p.key, release: p.release, args: ['-e', code, '--'], ...(timeoutMs ? { timeoutMs } : {}) });
  const say = (o) => `console.log(${JSON.stringify(JSON.stringify(o))})`;
  probe(say(answer));
  const wrong = /does not work/;
  assert.throws(() => probe(say({ ...answer, native: 'unavailable', reason: 'load' })), wrong, 'a fallback is a failure');
  assert.throws(() => probe(say({ ...answer, steps: answer.steps.slice(1) })), wrong);
  assert.throws(() => probe(say({ ...answer, operations: ['moveExclusive', 'run'] })), wrong);
  assert.throws(() => probe(say({ ...answer, failed: 'EIO' })), wrong);
  assert.throws(() => probe(`${say(answer)}; process.exitCode = 1`), wrong);
  assert.throws(() => probe(''), /gave no answer/);
  assert.throws(() => probe('process.kill(process.pid, "SIGKILL")'), /was stopped by SIGKILL|gave no answer/);
  assert.throws(() => probe('setInterval(() => {}, 1000)', 500), /did not finish/);
  assert.throws(() => probeAddon({ runtimeDir: '/x', key: p.key, release: p.release, command: path.join(p.dir, 'none') }), /could not run/);
});

test('correctly pinned bytes that cannot load stop the build', { skip: !TARGETS[`${process.platform}-${process.arch}`] }, () => {
  const p = product(`${process.platform}-${process.arch}`);
  assert.throws(() => probeAddon({ runtimeDir: path.join(p.appDir, 'runtime'), key: p.key, release: p.release }), /does not work: .*"unavailable","reason":"load"/);
  fs.appendFileSync(p.addon, 'x');
  assert.throws(() => probeAddon({ runtimeDir: path.join(p.appDir, 'runtime'), key: p.key, release: p.release }), /does not work: .*"digest"/);
});

test('every build stages and checks the addon, and none of its tools ship', () => {
  assert.ok(!PLUGIN_PARTS.some((part) => part.startsWith('native')), 'the four builds stay out of the plugin copy');
  for (const file of ['scripts/build-disk-native.mjs', 'scripts/lib/disk-package.mjs']) assert.ok(RELEASE_ONLY.has(file), file);
  const text = (f) => fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
  for (const f of ['build-standalone.mjs', 'build-windows.mjs', 'build-linux.mjs']) {
    assert.match(text(f), /\n {4}stageAddon\(\{ root: PLUGIN_ROOT, release: release\.RELEASE, key, appDir \}\);/, f);
    assert.match(text(f), /\n {4}checkProduct\(/, f);
  }
  assert.match(text('build-windows.mjs'), /checkProduct\(\{ \.\.\.openInstaller\(\{ exe: built,/, 'the finished installer too');
  assert.match(text('build-linux.mjs'), /'--extract', built, inside\][\s\S]*checkProduct\(\{ dir: inside,[\s\S]*probeAddon\([\s\S]*copyFileSync\(built,/, 'and the finished package');
  assert.match(text('publish-update.mjs'), /checkArchiveNames\([\s\S]*ditto[\s\S]*checkProduct\(/);
});

test('no command that ships with the app needs a script that does not', () => {
  const seen = new Set(fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/${f}`).filter((f) => !RELEASE_ONLY.has(f)));
  for (const file of seen) {
    for (const [, to] of fs.readFileSync(path.join(ROOT, file), 'utf8').matchAll(/(?:from\s+|import\(|require\(|URL\()'(\.[^']+\.[cm]?js)'/g)) {
      const target = path.posix.join(path.posix.dirname(file), to);
      assert.ok(!RELEASE_ONLY.has(target), `${file} needs ${target}`);
      if (target.startsWith('scripts/')) seen.add(target);
    }
  }
  for (const f of ['scripts/install-runtime.mjs', 'scripts/lib/disk-runtime.mjs', 'scripts/lib/disk-probe.cjs']) assert.ok(seen.has(f), f);
});

test('a finished Windows installer is unpacked in both layers, each checked by its names first', () => {
  const p = product('win32-x64');
  const open = (lists, files = () => {}) => {
    const ran = [];
    const run = (cmd, args) => {
      assert.equal(cmd, '/7za');
      const archive = path.basename(args.at(-1));
      ran.push(`${args[0]} ${archive}`);
      if (args[0] === 'l') return lists[archive].map((n) => `Path = ${n}\r\nSize = 1\r\n`).join('\r\n');
      const dir = args.find((a) => a.startsWith('-o')).slice(2);
      if (archive === 'setup.exe') {
        fs.mkdirSync(path.join(dir, '$PLUGINSDIR'), { recursive: true });
        fs.writeFileSync(path.join(dir, '$PLUGINSDIR', 'app-64.7z'), '7z');
        files(dir);
      } else fs.cpSync(p.dir, dir, { recursive: true });
      return '';
    };
    const opened = openInstaller({ exe: '/x/setup.exe', to: tmp(), sevenZip: '/7za', run });
    return { ran, check: () => checkProduct({ ...opened, key: p.key, release: p.release }) };
  };
  const outer = ['$PLUGINSDIR/System.dll', '$PLUGINSDIR/app-64.7z'];
  const inner = ['resources', 'resources/app'];
  const good = open({ 'setup.exe': outer, 'app-64.7z': inner });
  good.check();
  assert.deepEqual(good.ran, ['l setup.exe', 'x setup.exe', 'l app-64.7z', 'x app-64.7z']);
  assert.throws(open({ 'setup.exe': outer, 'app-64.7z': inner }, (dir) => fs.writeFileSync(path.join(dir, 'callmd_disk.node'), program('win32-x64'))).check, /a second disk addon/, 'beside the app');
  assert.throws(() => open({ 'setup.exe': [...outer, '$PLUGINSDIR/app-arm64.7z'], 'app-64.7z': inner }), /2 app archives/);
  assert.throws(() => open({ 'setup.exe': ['$PLUGINSDIR/System.dll'] }), /0 app archives/);
  assert.throws(() => open({ 'setup.exe': outer, 'app-64.7z': [...inner, 'Resources/app'] }), /twice/);
  assert.throws(() => open({ 'setup.exe': [] }), /lists no files/);
});

test('a finished Debian package gives every path in it once, links by their own name', async () => {
  const { linuxPackageNames } = await import('../scripts/build-linux.mjs');
  const entry = (mode, name) => `${mode} root/root         0 2026-01-01 12:00 ${name}`;
  const names = linuxPackageNames([entry('drwxr-xr-x', './'), entry('-rw-r--r--', './opt/Call.md/a b -> c'), entry('lrwxrwxrwx', './usr/bin/x -> /opt/Call.md/x'), ''].join('\n'));
  assert.deepEqual(names, ['./', './opt/Call.md/a b -> c', './usr/bin/x']);
  checkArchiveNames(names);
  const twice = entry('-rw-r--r--', './opt/Call.md/resources/app/runtime/native/callmd_disk.node');
  assert.throws(() => checkArchiveNames(linuxPackageNames([twice, twice].join('\n'))), /twice/);
  assert.throws(() => linuxPackageNames('dpkg-deb: something else'), /Unreadable/);
});

test('signing the app leaves the pinned addon alone, and signs it like the rest when it changed', () => {
  const app = path.join(tmp(), 'Call.md.app');
  const addon = path.join(app, 'Contents', 'Resources', 'app', IN_APP);
  const other = path.join(app, 'Contents', 'MacOS', 'x.node');
  for (const f of [addon, other]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, program('darwin-arm64'));
  }
  const signed = { file: addon, sha256: sha256(program('darwin-arm64')) };
  assert.deepEqual(codeToSign(app, signed), [other], 'only that file, not another with the same bytes');
  assert.equal(codeToSign(app).length, 2);
  fs.appendFileSync(addon, 'x');
  assert.ok(codeToSign(app, signed).includes(addon));
});

test('programs are told apart by their header', () => {
  for (const key of KEYS) assert.equal(machineOf(program(key)), key);
  const fat = Buffer.alloc(256);
  fat.writeUInt32BE(0xcafebabe, 0);
  for (const bytes of [fat, Buffer.alloc(0), Buffer.from('MZ'), Buffer.alloc(256)]) assert.equal(machineOf(bytes), null);
  const arm = program('linux-x64');
  arm.writeUInt16LE(183, 18);
  assert.equal(machineOf(arm), null);
});

test('the recipe is the pinned one and covers every source file', () => {
  const { recipe } = readRecipe(ROOT);
  checkSources(recipe, ROOT);
  assert.deepEqual(Object.keys(recipe.targets).sort(), [...KEYS].sort());
  assert.throws(() => readRecipe(ROOT, { disk: { ...RELEASE.disk, recipe_sha256: 'a'.repeat(64) } }), /is not the recipe/);
  const copy = tmp();
  for (const file of sourceSums(recipe).keys()) {
    fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(copy, file));
  }
  checkSources(recipe, copy);
  fs.writeFileSync(path.join(copy, 'native/disk/src/more.c'), '');
  assert.throws(() => checkSources(recipe, copy), /more\.c is not in the recipe/);
  fs.unlinkSync(path.join(copy, 'native/disk/src/more.c'));
  fs.appendFileSync(path.join(copy, 'native/disk/src/addon.c'), '\n');
  assert.throws(() => checkSources(recipe, copy), /addon\.c differs/);
  fs.unlinkSync(path.join(copy, 'native/disk/src/addon.c'));
  assert.throws(() => checkSources(recipe, copy), /addon\.c is missing/);
});

test('a release build does not start with an open, wrong or drifted tool', () => {
  assert.deepEqual(openPins({ a: null, b: { c: null, d: 1 }, e: [{ f: null }] }), ['a', 'b.c', 'e.0.f']);
  const target = { image: { name: 'the x runner', runner: 'x1' }, env: {}, tools: { cc: { path: '/cc', version_args: ['-v'], version: '1.2', sha256: 'aa' } }, inputs: { lib: { path: '/lib', sha256: 'aa' } } };
  const ok = { env: { ImageOS: 'x1' }, digest: () => 'aa', exec: () => 'cc 1.2' };
  assert.deepEqual(checkToolchain(target, ok), { cc: 'aa', lib: 'aa' });
  // A candidate may leave a tool's or library's SHA-256 open, nothing else, and still holds the rest to the recipe.
  const open = { ...target, tools: { cc: { ...target.tools.cc, sha256: null } } };
  assert.throws(() => checkToolchain(open, ok), /no verified value for tools\.cc\.sha256/);
  assert.deepEqual(checkToolchain(open, { ...ok, candidate: true }), { cc: 'aa', lib: 'aa' });
  assert.deepEqual(checkToolchain({ ...target, reads: { sha256: null } }, { ...ok, candidate: true }), { cc: 'aa', lib: 'aa' });
  assert.throws(() => checkToolchain({ ...target, reads: { sha256: null } }, ok), /no verified value for reads\.sha256/);
  assert.throws(() => checkToolchain({ ...open, sdk: null }, { ...ok, candidate: true }), /no verified value for sdk$/);
  assert.throws(() => checkToolchain(open, { ...ok, candidate: true, digest: () => 'bb' }), /lib at \/lib is not the pinned one/);
  assert.throws(() => checkToolchain(open, { ...ok, candidate: true, exec: () => 'cc 1.3' }), /not version 1\.2/);
  assert.throws(() => checkToolchain({ ...target, sdk: null }, ok), /no verified value for sdk/);
  assert.throws(() => checkToolchain(target, { ...ok, env: {} }), /this is not the x runner/);
  assert.throws(() => checkToolchain(target, { ...ok, digest: (f) => (f === '/cc' ? 'bb' : 'aa') }), /cc at \/cc is not the pinned one/);
  assert.throws(() => checkToolchain(target, { ...ok, digest: (f) => (f === '/lib' ? 'bb' : 'aa') }), /lib at \/lib is not the pinned one/);
  assert.throws(() => checkToolchain(target, { ...ok, exec: () => 'cc 1.3' }), /not version 1\.2/);
  const out = path.join(tmp(), 'out');
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/build-disk-native.mjs'), ...args], { encoding: 'utf8' });
  assert.match(run('--target', 'linux-arm64', '--out', out).stderr, /--target/);
  assert.match(run('--target', 'darwin-arm64', '--out', path.join(ROOT, 'native/disk/release')).stderr, /outside native/);
  assert.equal(fs.existsSync(out), false);
});

test('the files the compiler and linker read are listed once each, without the build\'s own, and pinned as one list', () => {
  // By their full names: Windows' temp folder may be given in the short form.
  const [work, sys] = [tmp(), tmp()].map((dir) => fs.realpathSync.native(dir));
  for (const f of ['a.h', 'b c.lib', 'crt.o', 'libc.a']) fs.writeFileSync(path.join(sys, f), f);
  fs.writeFileSync(path.join(work, 'own.h'), '');
  fs.writeFileSync(path.join(work, 'own.o'), '');
  const say = {
    make: `addon.o: own.h ${sys}/a.h \\\n  ${sys}/../${path.basename(sys)}/a.h\n`,
    cl: `addon.c\r\nNote: including file:  ${path.join(sys, 'a.h')}\r\nNote: including file:   own.h\r\n`,
    link: `\n    Searching ${path.join(sys, 'b c.lib')}:\n    Searching ${path.join(sys, 'b c.lib')}:\nFinished\n`,
    ld: `${work}/own.o\n${sys}/crt.o\n${sys}/libc.a(x.o)\n(${sys}/libc.a)y.o\n`,
  };
  const read = (listings, said = say) => filesRead({ target: { env: {}, inputs: {}, tools: { cc: { path: 'cc' } }, reads: { steps: listings.map((listing) => ({ tool: 'cc', listing, args: [listing] })) } }, work, exec: (cc, [listing]) => said[listing] });
  const names = (r) => r.files.map((l) => path.basename(l.slice(66)));
  assert.deepEqual(names(read(['cl', 'link'])), ['a.h', 'b c.lib']);
  assert.equal(read(['cl']).files[0], `${sha256('a.h')}  ${path.join(sys, 'a.h')}`);
  if (process.platform !== 'win32') assert.deepEqual(names(read(['make', 'ld'])), ['a.h', 'crt.o', 'libc.a']);
  const before = read(['cl', 'link']);
  assert.equal(before.sha256, sha256(`${before.files.join('\n')}\n`));
  fs.writeFileSync(path.join(sys, 'a.h'), 'changed');
  assert.notEqual(read(['cl', 'link']).sha256, before.sha256);
  assert.throws(() => read(['link'], { link: 'nothing' }), /listed no files/);
  for (const t of Object.values(readRecipe(ROOT).recipe.targets)) assert.equal(t.reads.steps.length >= 2, true);
});

test('an import from any other DLL stops the Windows build, whatever its case', () => {
  const step = readRecipe(ROOT).recipe.targets['win32-x64'].inspect.find((s) => s.args.includes('/dependents'));
  assert.equal(step.ignore_case, true);
  const refuse = new RegExp(step.refuse, 'im');
  for (const dll of ['KERNEL32.dll', 'kernel32.DLL', 'ADVAPI32.dll', 'advapi32.dll']) assert.doesNotMatch(`    ${dll}\r\n`, refuse);
  for (const dll of ['VCRUNTIME140.dll', 'vcruntime140.DLL', 'MSVCP140.DLL', 'kernel32.dll.other.dll', 'api-ms-win-crt-runtime-l1-1-0.dll']) assert.match(`    KERNEL32.dll\r\n    ${dll}\r\n`, refuse);
});

test('a library beyond libc stops the Linux build as its own listing shows it', () => {
  const step = readRecipe(ROOT).recipe.targets['linux-x64'].inspect.find((s) => s.args.includes('-dW'));
  const line = (name) => ` 0x0000000000000001 (NEEDED)             Shared library: [${name}]\n`;
  const [expect, refuse] = [step.expect, step.refuse].map((r) => new RegExp(r, 'm'));
  assert.match(line('libc.so.6'), expect);
  assert.doesNotMatch(line('libc.so.6'), refuse);
  for (const name of ['libgcc_s.so.1', 'libstdc++.so.6', 'libm.so.6', 'libc.so.7', 'libc.so.6.1', 'ld-linux-x86-64.so.2']) assert.match(line('libc.so.6') + line(name), refuse);
  assert.doesNotMatch(line('libm.so.6'), expect);
});

test('two builds that differ, or a result for another computer, give nothing', () => {
  const target = { env: {}, inputs: {}, tools: { cc: { path: 'cc' } }, steps: [{ tool: 'cc', args: ['{work}'] }] };
  const build = (key, make) => buildTwice({ key, target, root: ROOT, scratch: tmp(), exec: (cc, [work]) => fs.writeFileSync(path.join(work, 'callmd_disk.node'), make(work)) });
  assert.equal(build('linux-x64', () => program('linux-x64')).digests[0], sha256(program('linux-x64')));
  assert.throws(() => build('linux-x64', (work) => program('linux-x64', work.slice(-20))), /the two builds differ/);
  assert.throws(() => build('darwin-x64', () => program('darwin-arm64')), /is built for darwin-arm64/);
});

test('a Linux build that needs a newer glibc than the app does is refused', () => {
  assert.equal(newestGlibc('GLIBC_2.2.5 free\nGLIBC_2.33 lstat\nGLIBC_2.4 x\nGLIBC_2.3.4 y', '2.34'), '2.33');
  assert.equal(newestGlibc('GLIBC_2.34', '2.34'), '2.34');
  assert.throws(() => newestGlibc('GLIBC_2.2.5\nGLIBC_2.35', '2.34'), /needs GLIBC_2\.35/);
  assert.throws(() => newestGlibc('nothing', '2.34'), /no GLIBC/);
});

test('the workflow that builds Windows and Linux can only read the source', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/disk-addon.yml'), 'utf8').replaceAll('\r\n', '\n');
  // Also when only a pin, the build or its checks change.
  const [, on] = /^on:\n([\s\S]*?)^permissions:/m.exec(text);
  const watched = ['native/**', '.github/workflows/disk-addon.yml', 'recorder/lib/release.json', 'recorder/lib/disk-native.js', 'scripts/build-disk-native.mjs', 'scripts/lib/disk-*', 'test/disk-addon.test.mjs', 'test/disk-package.test.mjs', 'test/sim/disk-addons.mjs'];
  assert.equal(on, `  pull_request:\n    paths:\n${watched.map((p) => `      - '${p}'\n`).join('')}`);
  assert.match(text, /^permissions:\n {2}contents: read\n/m);
  assert.equal(text.match(/permissions:/g).length, 1);
  assert.doesNotMatch(text, /secrets|workflow_dispatch|pull_request_target|cache/i);
  const uses = [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(uses.map((u) => u.replace(/@[0-9a-f]{40}$/, '@sha')), ['actions/checkout@sha', 'actions/upload-artifact@sha']);
});
