// What a release may hold of the disk addon (native/disk): the four pinned builds in the source, and
// exactly one of them, the target's own, in each product. Every check here throws, which stops the build.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { ADDON, TARGETS, diskPin, operations } = require('../../recorder/lib/disk-native.js');
const paths = require('../../recorder/lib/paths.js');

const RELEASE_DIR = 'native/disk/release';
const PROBE = fileURLToPath(new URL('./disk-probe.cjs', import.meta.url));
/** The addon inside an app folder (resources/app). */
export const IN_APP = path.join('runtime', ADDON);
/** native/disk/src/disk.h DISK_MARK: in every build of the addon, whatever the file is called. */
const MARK = Buffer.from('callmd-disk-addon');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** The one target a program file is for ("darwin-arm64", ...), or null: not a program, or several in one. */
export function machineOf(bytes) {
  if (bytes.length < 64) return null;
  if (bytes.readUInt32LE(0) === 0xfeedfacf) return { 0x0100000c: 'darwin-arm64', 0x01000007: 'darwin-x64' }[bytes.readUInt32LE(4)] || null;
  if (bytes.readUInt32BE(0) === 0x7f454c46) return bytes[4] === 2 && bytes[5] === 1 && bytes.readUInt16LE(18) === 62 ? 'linux-x64' : null;
  if (bytes.readUInt16LE(0) === 0x5a4d) {
    const at = bytes.readUInt32LE(0x3c);
    return at + 6 <= bytes.length && bytes.readUInt32LE(at) === 0x4550 && bytes.readUInt16LE(at + 4) === 0x8664 ? 'win32-x64' : null;
  }
  return null;
}

/** One regular file with one name, by its exact spelling, with no link on the way down from root. Its bytes. */
function plainFile(root, rel) {
  let dir = fs.realpathSync.native(root);
  const parts = rel.split(/[\\/]/);
  parts.forEach((part, i) => {
    if (!fs.readdirSync(dir).includes(part)) throw new Error(`${rel} is missing`);
    dir = path.join(dir, part);
    const st = fs.lstatSync(dir);
    if (i < parts.length - 1 ? !st.isDirectory() : !(st.isFile() && st.nlink === 1)) throw new Error(`${rel} is a link or not a regular file`);
  });
  if (fs.realpathSync.native(dir) !== dir) throw new Error(`${rel} is reached through a link`);
  return fs.readFileSync(dir);
}

function pinned(release) {
  const pin = diskPin(release);
  if (!pin) throw new Error('release.json has no usable "disk" entry');
  return pin;
}

function checkBytes(bytes, key, pin, where) {
  const want = pin.targets[key].sha256;
  if (!want) throw new Error(`release.json pins no disk addon for ${key}`);
  if (sha256(bytes) !== want) throw new Error(`${where} is not the disk addon release.json pins for ${key}`);
  if (machineOf(bytes) !== key) throw new Error(`${where} is not built for ${key}`);
}

/** native/disk/release holds the four pinned builds and nothing else: no other file, folder or link, hidden or not. */
export function checkSourceTree(root, release) {
  const pin = pinned(release);
  const want = Object.values(TARGETS);
  const folders = new Set(want.map((f) => path.posix.dirname(f)));
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory() && folders.has(rel)) walk(rel);
      else if (!e.isFile() || !want.includes(rel)) throw new Error(`${rel} does not belong in ${RELEASE_DIR}`);
    }
  };
  if (!fs.existsSync(path.join(root, RELEASE_DIR))) throw new Error(`${RELEASE_DIR} is missing`);
  walk(RELEASE_DIR);
  for (const [key, file] of Object.entries(TARGETS)) checkBytes(plainFile(root, file), key, pin, file);
}

/** Put the target's addon into a new app folder, after checking all four. */
export function stageAddon({ root, release, key, appDir }) {
  checkSourceTree(root, release);
  const to = path.join(appDir, IN_APP);
  fs.mkdirSync(paths.userPath(path.dirname(to)));
  fs.copyFileSync(path.join(root, TARGETS[key]), paths.userPath(to), fs.constants.COPYFILE_EXCL);
  fs.chmodSync(paths.userPath(to), 0o644);
  checkBytes(plainFile(appDir, IN_APP), key, pinned(release), IN_APP);
}

/** Whether a file holds the addon's mark, read in parts: Electron's own files are large. */
function marked(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024 + MARK.length);
    let kept = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, kept, buf.length - kept, null);
      if (n === 0) return false;
      if (buf.subarray(0, kept + n).includes(MARK)) return true;
      const tail = Math.min(MARK.length - 1, kept + n);
      buf.copyWithin(0, kept + n - tail, kept + n);
      kept = tail;
    }
  } finally {
    fs.closeSync(fd);
  }
}

const PROGRAM = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca', '7f454c46']);
function mayHoldCode(file) {
  if (/\.(node|asar)$/i.test(file)) return true;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    return PROGRAM.has(head.toString('hex')) || head.toString('latin1', 0, 2) === 'MZ';
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A finished product, whole: the pinned addon for its target at the one place it belongs, and no
 * other copy anywhere, under any name, inside a plugin copy or an .asar.
 *   dir     the product's folder (the .app, win-unpacked, the extracted package)
 *   appDir  its app folder (…/resources/app)
 */
export function checkProduct({ dir, appDir, key, release }) {
  const pin = pinned(release);
  const base = fs.realpathSync.native(dir);
  const at = path.join(fs.realpathSync.native(appDir), IN_APP);
  if (path.relative(base, at).startsWith('..')) throw new Error('the app folder is outside the product');
  checkBytes(plainFile(appDir, IN_APP), key, pin, IN_APP);
  const known = new Set(Object.values(pin.targets).map((t) => t.sha256));
  const walk = (folder) => {
    for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, e.name);
      if (file === at) continue;
      const extra = () => new Error(`a second disk addon is in the product: ${path.relative(base, file)}`);
      if (/callmd_disk/i.test(e.name)) throw extra();
      if (e.isSymbolicLink()) {
        let to = null;
        try {
          to = fs.realpathSync.native(file);
        } catch {
          // leads nowhere
        }
        if (to === at) throw extra();
      } else if (e.isDirectory()) walk(file);
      else if (e.isFile() && mayHoldCode(file)) {
        if (marked(file)) throw extra();
        if (fs.statSync(file).size <= 8 * 1024 * 1024 && known.has(sha256(fs.readFileSync(file)))) throw extra();
      }
    }
  };
  walk(base);
  if (fs.readdirSync(path.dirname(at)).length !== 1) throw new Error(`${path.dirname(IN_APP)} holds more than the disk addon`);
}

/** An archive's entry names, before it is unpacked: none twice, also where only case or accents' form differ, and none leading out. */
export function checkArchiveNames(names) {
  const seen = new Set();
  for (const name of names) {
    const plain = name.replaceAll('\\', '/').replace(/\/$/, '').normalize('NFC').toLowerCase();
    if (plain.startsWith('/') || /^[a-z]:/.test(plain) || plain.split('/').includes('..')) throw new Error(`the archive names a place outside itself: ${name}`);
    if (seen.has(plain)) throw new Error(`the archive holds ${name} twice`);
    seen.add(plain);
  }
}

/** What disk-probe.cjs must have done, in order. */
export function probeSteps(platform) {
  const common = ['move-file', 'move-folder', 'keep-file', 'keep-folder', 'keep-empty-folder', 'refuse-changed', 'refuse-link'];
  return platform === 'win32' ? [...common, 'private-folder', 'private-stage', 'private-write', 'refuse-open'] : common;
}

/**
 * Load the addon from a finished runtime folder in a process of its own and use every operation in a
 * temporary folder. Anything but the complete, expected answer stops the build.
 *   command, args  the Node to run the probe with (default: this one)
 */
export function probeAddon({ runtimeDir, key, release, command = process.execPath, args = [PROBE], env = process.env, timeoutMs = 30_000 }) {
  const pin = pinned(release);
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'callmd-disk-probe-'));
  try {
    const file = path.join(scratch, 'release.json');
    fs.writeFileSync(file, JSON.stringify({ disk: pin }));
    const work = path.join(scratch, 'work');
    fs.mkdirSync(work, { mode: 0o700 });
    const r = spawnSync(command, [...args, runtimeDir, file, work], { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, env: { ...env, CALL_MD_ANALYTICS: '0' } });
    if (r.error) throw new Error(`the disk addon's check ${r.error.code === 'ETIMEDOUT' ? 'did not finish' : `could not run: ${r.error.code}`}`);
    if (r.signal) throw new Error(`the disk addon's check was stopped by ${r.signal}`);
    let said = null;
    try {
      said = JSON.parse(r.stdout);
    } catch {
      throw new Error(`the disk addon's check gave no answer (exit ${r.status})`);
    }
    const [platform, arch] = key.split('-');
    const want = { native: 'available', reason: 'ok', digest: pin.targets[key].sha256, platform, arch, operations: operations(platform), steps: probeSteps(platform) };
    if (r.status !== 0 || JSON.stringify(said) !== JSON.stringify(want)) throw new Error(`the disk addon does not work: ${JSON.stringify(said).slice(0, 400)}`);
    return said;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
