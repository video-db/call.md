// One disk addon in one runtime folder: checked, put in place, and tried in a process of its own. Used by the
// plugin's installer, so this ships with it, and by the release builds (disk-package.mjs). Every check throws.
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

const PROBE = fileURLToPath(new URL('./disk-probe.cjs', import.meta.url));

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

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

/** The oldest macOS the app runs on: the addon must say the same, also after signing. */
const MAC_FLOOR = '13.0';

/** What a Mac program file says about itself: { minos, uuid }. macOS 26 loads nothing without a UUID. */
export function macBuild(bytes) {
  const said = { minos: null, uuid: false };
  let at = 32;
  for (let left = bytes.readUInt32LE(16); left > 0 && at + 8 <= bytes.length; left -= 1) {
    const size = bytes.readUInt32LE(at + 4);
    if (size < 8 || at + size > bytes.length) break;
    const command = bytes.readUInt32LE(at);
    if (command === 0x1b) said.uuid = true; // LC_UUID
    if (command === 0x32 && size >= 24 && bytes.readUInt32LE(at + 8) === 1) { // LC_BUILD_VERSION, for macOS
      const v = bytes.readUInt32LE(at + 12);
      said.minos = `${v >>> 16}.${(v >>> 8) & 255}${v & 255 ? `.${v & 255}` : ''}`;
    }
    at += size;
  }
  return said;
}

/** The app's own floor on Linux: the addon may ask for nothing newer, and for no other library. */
const LINUX_FLOOR = [2, 34];
const LINUX_LIBRARY = 'libc.so.6';

/** What a Linux program file asks the system for: { needed: [libraries], versions: ["GLIBC_2.33", ...] }. Throws when it cannot be read. */
export function linuxNeeds(bytes) {
  const u16 = (at) => bytes.readUInt16LE(at);
  const u32 = (at) => bytes.readUInt32LE(at);
  const u64 = (at) => Number(bytes.readBigUInt64LE(at));
  const segments = Array.from({ length: u16(56) }, (_, i) => u64(32) + i * u16(54))
    .map((at) => ({ type: u32(at), offset: u64(at + 8), address: u64(at + 16), size: u64(at + 32) }));
  const inFile = (address) => {
    const s = segments.find((p) => p.type === 1 && address >= p.address && address < p.address + p.size); // PT_LOAD
    if (!s) throw new Error('an address in it leads nowhere');
    return address - s.address + s.offset;
  };
  const dynamic = segments.find((p) => p.type === 2); // PT_DYNAMIC
  if (!dynamic) throw new Error('it does not say what it needs');
  const tags = [];
  for (let at = dynamic.offset; at < dynamic.offset + dynamic.size && u64(at) !== 0; at += 16) tags.push([u64(at), u64(at + 8)]);
  const tag = (want) => tags.find(([t]) => t === want)?.[1];
  const strings = inFile(tag(5) ?? -1); // DT_STRTAB
  const text = (offset) => bytes.toString('latin1', strings + offset, bytes.indexOf(0, strings + offset));
  const versions = [];
  // DT_VERNEED, DT_VERNEEDNUM: per library, a chain of the versions asked for.
  for (let left = tag(0x6fffffff) ?? 0, at = left ? inFile(tag(0x6ffffffe) ?? -1) : 0; left > 0; left -= 1, at += u32(at + 12)) {
    for (let n = u16(at + 2), aux = at + u32(at + 8); n > 0; n -= 1, aux += u32(aux + 12)) versions.push(text(u32(aux + 8)));
  }
  return { needed: tags.filter(([t]) => t === 1).map(([, name]) => text(name)), versions };
}

/** Stops unless a Linux addon needs libc alone, and nothing in it newer than the app's own floor. */
export function checkLinuxNeeds(bytes, where) {
  let needs;
  try {
    needs = linuxNeeds(bytes);
  } catch (e) {
    throw new Error(`${where} cannot be read: ${e.message}`);
  }
  if (needs.needed.join() !== LINUX_LIBRARY) throw new Error(`${where} needs ${needs.needed.join(', ') || 'no library'}, not ${LINUX_LIBRARY} alone`);
  if (!needs.versions.length) throw new Error(`${where} does not say which GLIBC it needs`);
  for (const version of needs.versions) {
    const [, major, minor] = /^GLIBC_(\d+)\.(\d+)(?:\.\d+)?$/.exec(version) || []; // no GLIBC_PRIVATE or GLIBC_ABI_...
    if (!major || Number(major) > LINUX_FLOOR[0] || (Number(major) === LINUX_FLOOR[0] && Number(minor) > LINUX_FLOOR[1])) throw new Error(`${where} needs ${version}, not GLIBC_${LINUX_FLOOR.join('.')} or older`);
  }
  return needs;
}

/** One regular file with one name, by its exact spelling, with no link on the way down from root. Its bytes. */
export function plainFile(root, rel) {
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

export function pinned(release) {
  const pin = diskPin(release);
  if (!pin) throw new Error('release.json has no usable "disk" entry');
  return pin;
}

export function checkBytes(bytes, key, pin, where) {
  const want = pin.targets[key].sha256;
  if (!want) throw new Error(`release.json pins no disk addon for ${key}`);
  if (sha256(bytes) !== want) throw new Error(`${where} is not the disk addon release.json pins for ${key}`);
  if (machineOf(bytes) !== key) throw new Error(`${where} is not built for ${key}`);
  if (key.startsWith('darwin')) {
    const { minos, uuid } = macBuild(bytes);
    if (minos !== MAC_FLOOR) throw new Error(`${where} is built for macOS ${minos || '(not said)'}, not ${MAC_FLOOR}`);
    if (!uuid) throw new Error(`${where} has no UUID, so macOS would not load it`);
  }
  if (key === 'linux-x64') checkLinuxNeeds(bytes, where);
}

/** Put this computer's addon into a plugin runtime that is still being installed. Only its own build is looked at. */
export function installAddon({ root, release, key, runtimeDir }) {
  const bytes = plainFile(root, TARGETS[key]);
  checkBytes(bytes, key, pinned(release), TARGETS[key]);
  const to = paths.userPath(path.join(runtimeDir, ADDON));
  fs.rmSync(path.dirname(to), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to));
  fs.writeFileSync(to, bytes, { flag: 'wx', mode: 0o644, flush: true });
  checkBytes(plainFile(runtimeDir, ADDON), key, pinned(release), ADDON);
}

/** What disk-probe.cjs must have done, in order. */
export function probeSteps(platform) {
  const common = ['volume', 'move-file', 'move-folder', 'keep-file', 'keep-folder', 'keep-empty-folder', 'refuse-changed', 'refuse-link'];
  return platform === 'win32' ? [...common, 'private-folder', 'private-stage', 'private-write', 'refuse-open', 'long-paths'] : common;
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
