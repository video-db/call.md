// What a release may hold of the disk addon (native/disk): the four pinned builds in the source, and
// exactly one of them, the target's own, in each product. Every check here throws, which stops the build.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { checkBytes, pinned, plainFile, sha256 } from './disk-runtime.mjs';

const require = createRequire(import.meta.url);
const { ADDON, TARGETS } = require('../../recorder/lib/disk-native.js');
const paths = require('../../recorder/lib/paths.js');

const RELEASE_DIR = 'native/disk/release';
/** The addon inside an app folder (resources/app). */
export const IN_APP = path.join('runtime', ADDON);
/** native/disk/src/disk.h DISK_MARK: in every build of the addon, whatever the file is called. */
const MARK = Buffer.from('callmd-disk-addon');

export { machineOf, probeAddon, probeSteps } from './disk-runtime.mjs';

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
        // Also a link to a folder the addon is in.
        if (to === at || (to && at.startsWith(to.endsWith(path.sep) ? to : to + path.sep))) throw extra();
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

/**
 * Unpack a finished Windows installer the way it installs: the installer's own files, then the app inside them.
 * Each layer's names are checked first. Returns { dir, appDir } for checkProduct.
 *   sevenZip  electron-builder's 7za, which made it.  run(cmd, args) gives its output.
 */
export function openInstaller({ exe, to, sevenZip, run }) {
  const unpack = (archive, dir) => {
    const names = run(sevenZip, ['l', '-slt', '-ba', archive]).split(/\r?\n/).filter((l) => l.startsWith('Path = ')).map((l) => l.slice(7));
    if (!names.length) throw new Error(`${path.basename(archive)} lists no files`);
    checkArchiveNames(names);
    run(sevenZip, ['x', '-y', '-bd', `-o${dir}`, archive]);
    return names;
  };
  const setup = path.join(to, 'setup');
  const inner = unpack(exe, setup).filter((n) => /\.(7z|zip|nsis)$/i.test(n));
  if (inner.length !== 1) throw new Error(`the installer holds ${inner.length} app archives, not one`);
  const archive = path.join(setup, ...inner[0].split(/[\\/]/));
  unpack(archive, path.join(to, 'app'));
  fs.rmSync(paths.userPath(archive));
  return { dir: to, appDir: path.join(to, 'app', 'resources', 'app') };
}
