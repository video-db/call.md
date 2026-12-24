'use strict';

/**
 * The optional disk addon (native/disk): an exclusive move and, on Windows, owner-only files and
 * folders. Its SHA-256 is checked against release.json before anything in it runs.
 *
 * load() never throws and never writes. Whatever is wrong with the addon, the answer is
 * { native: 'unavailable', reason, disk: null }, and the caller goes on without it: recording and
 * saving never depend on it. Only the disk process and the offline command line may call load().
 * verifyVolume is for Delete alone, before it writes or asks anything: recording, saving and Rename never call it.
 * It only reads what the drive says of itself, and never creates, opens or changes anything in a meeting.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ADDON = path.join('native', 'callmd_disk.node'); // inside a runtime folder
const NAPI_VERSION = 8;
const MAX_BYTES = 8 * 1024 * 1024; // the real one is tens of kilobytes
const SHA256 = /^[0-9a-f]{64}$/;
const REASONS = Object.freeze(['ok', 'missing', 'digest', 'load', 'unsupported']);

const COMMON = ['moveExclusive', 'verifyVolume'];
const WINDOWS = ['createPrivateDir', 'moveExclusive', 'verifyPrivate', 'verifyVolume', 'writePrivateStage'];

/** What the addon exports on a platform, exactly. */
function operations(platform = process.platform) {
  return platform === 'win32' ? WINDOWS : COMMON;
}

/** The four builds, by "<platform>-<arch>", and where each is in the source. */
const TARGETS = Object.freeze(Object.fromEntries(
  ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'].map((key) => [key, `native/disk/release/${key}/callmd_disk.node`])));

/**
 * release.json's "disk" entry when it is whole, or null: a version, Node-API 8, a recipe with its
 * SHA-256, and exactly the four targets at their fixed paths. A target's sha256 is null until
 * its final bytes exist; nothing loads or ships with it.
 */
function diskPin(release) {
  const pin = release && release.disk;
  if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return null;
  if (Object.keys(pin).sort().join() !== 'napi,recipe,recipe_sha256,targets,version') return null;
  if (typeof pin.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pin.version) || pin.napi !== NAPI_VERSION) return null;
  if (typeof pin.recipe !== 'string' || !/^native\/disk\/recipes\/v\d+\.json$/.test(pin.recipe) || !SHA256.test(pin.recipe_sha256)) return null;
  const targets = pin.targets;
  if (!targets || typeof targets !== 'object' || Object.keys(targets).sort().join() !== Object.keys(TARGETS).sort().join()) return null;
  for (const [key, target] of Object.entries(targets)) {
    if (!target || typeof target !== 'object' || Object.keys(target).sort().join() !== 'path,sha256' || target.path !== TARGETS[key]) return null;
    if (target.sha256 !== null && (typeof target.sha256 !== 'string' || !SHA256.test(target.sha256))) return null;
  }
  return pin;
}

const unavailable = (reason) => Object.freeze({ native: 'unavailable', reason, digest: null, disk: null });

const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((k) => a[k] === b[k]);

/** Every folder from the runtime down is a real one, and the addon is one regular file with one name. */
function trusted(runtimeDir, file) {
  const real = fs.realpathSync.native(runtimeDir);
  const folder = path.dirname(file);
  if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync.native(folder) !== path.join(real, path.dirname(ADDON))) return null;
  const st = fs.lstatSync(file, { bigint: true });
  return st.isFile() && st.nlink === 1n && st.size > 0n && st.size <= BigInt(MAX_BYTES) ? st : null;
}

/** The file's SHA-256 and the identity it was read under, or { reason }. Runs nothing from it. */
function inspect(runtimeDir, expected) {
  const file = path.join(runtimeDir, ADDON);
  let fd = null;
  try {
    const before = trusted(runtimeDir, file);
    if (!before) return { reason: 'digest' };
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true }))) return { reason: 'digest' };
    const digest = crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
    if (digest !== expected || !sameFile(before, fs.fstatSync(fd, { bigint: true }))) return { reason: 'digest' };
    return { file, digest, stat: before };
  } catch (e) {
    return { reason: e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'missing' : 'digest' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // read only: nothing to lose
      }
    }
  }
}

/**
 * How the addon in a runtime folder is, without loading it: 'ok', 'missing', 'digest' (not the pinned file),
 * or 'unpinned' when this release has none for this computer. Never throws, never writes.
 */
function check({ runtimeDir, release = require('./release.json'), platform = process.platform, arch = process.arch }) {
  const pin = diskPin(release);
  const target = pin && Object.hasOwn(TARGETS, `${platform}-${arch}`) ? pin.targets[`${platform}-${arch}`] : null;
  return target && target.sha256 ? inspect(runtimeDir, target.sha256).reason || 'ok' : 'unpinned';
}

/** Exactly the platform's operations, each refusing arguments it cannot use, without touching the disk. */
function capable(exported, platform) {
  if (!exported || typeof exported !== 'object') return false;
  const names = operations(platform);
  if (Reflect.ownKeys(exported).map(String).sort().join() !== [...names].sort().join()) return false;
  return names.every((name) => {
    if (typeof exported[name] !== 'function') return false;
    try {
      exported[name]();
      return false;
    } catch (e) {
      return e && e.code === 'EINVAL';
    }
  });
}

/** Linux drives known to keep a file's id and to move without replacing, by statfs type: ext2/3/4, Btrfs, XFS, tmpfs, F2FS, bcachefs. ZFS learned that move only in 2.2. */
const LINUX_VOLUMES = new Set([0xef53, 0x9123683e, 0x58465342, 0x01021994, 0xf2f52010, 0xca451a4e]);

/** Why Delete is off for a call on such a drive. Its own reason: nothing is wrong with Call.md, and reinstalling it does not help. */
const VOLUME_REASON = 'delete_volume_unsupported';

/** What is wrong with the path itself, not with its drive. */
const ABOUT_PATH = ['EINVAL', 'ENOENT', 'ECHANGED'];

/**
 * The addon's verifyVolume, strict: a drive that cannot be read or is not known counts as unsupported (ENOTSUP, VOLUME_REASON).
 * Linux file systems cannot say whether they move without replacing, so there only the known ones pass.
 */
function strictVolume(native, platform, typeOf) {
  return (...args) => {
    try {
      native(...args);
      if (platform !== 'linux' || LINUX_VOLUMES.has(typeOf(args[0]) >>> 0)) return;
    } catch (e) {
      if (e && ABOUT_PATH.includes(e.code)) throw e;
    }
    throw Object.assign(new Error('callmd-disk-addon: ENOTSUP (0)'), { code: 'ENOTSUP', system: 0, reason: VOLUME_REASON });
  };
}

function dlopen(file) {
  const mod = { exports: {} };
  process.dlopen(mod, file, os.constants.dlopen ? os.constants.dlopen.RTLD_NOW : undefined);
  return mod.exports;
}

/**
 * The addon in a runtime folder: { native, reason, digest, disk }. disk holds the operations when
 * native is 'available', else null.
 *   runtimeDir  the absolute folder this copy runs from (<data>/runtimes/<key>, or the app's runtime/).
 *               No other place is ever searched.
 *   release     the trusted release.json.
 *   skip        SHA-256s that crashed or hung a process before: they are not loaded again. Nothing is
 *               remembered here, so the caller keeps the digest entering() gave and passes it back.
 *   entering    called with the digest right before the file is loaded, so a crash there can be told
 *               apart. If it throws, nothing is loaded.
 */
function load({ runtimeDir, release = require('./release.json'), skip = [], entering = () => {}, platform = process.platform, arch = process.arch, open = dlopen, typeOf = (p) => fs.statfsSync(p).type } = {}) {
  try {
    const key = `${platform}-${arch}`;
    if (!Object.hasOwn(TARGETS, key) || !(Number(process.versions.napi) >= NAPI_VERSION)) return unavailable('unsupported');
    if (typeof runtimeDir !== 'string' || !path.isAbsolute(runtimeDir)) return unavailable('missing');
    const pin = diskPin(release);
    const found = inspect(runtimeDir, pin ? pin.targets[key].sha256 : null);
    if (found.reason) return unavailable(found.reason);
    if (skip.includes(found.digest)) return unavailable('load');
    let exported;
    try {
      entering(found.digest);
      // Still the file that was read: loading opens it again by name.
      const now = trusted(runtimeDir, found.file);
      if (!now || !sameFile(found.stat, now)) return unavailable('digest');
      exported = open(found.file);
    } catch {
      return unavailable('load');
    }
    if (!capable(exported, platform)) return unavailable('unsupported');
    const disk = Object.freeze({ ...Object.fromEntries(operations(platform).map((name) => [name, exported[name]])), verifyVolume: strictVolume(exported.verifyVolume, platform, typeOf) });
    return Object.freeze({ native: 'available', reason: 'ok', digest: found.digest, disk });
  } catch {
    return unavailable('load');
  }
}

module.exports = { ADDON, NAPI_VERSION, REASONS, TARGETS, VOLUME_REASON, check, diskPin, load, operations };
