'use strict';

/**
 * What Delete does with the disk module: files only this person can read, and moves that never replace
 * anything. native: the module's operations (disk-native.js). run: how one is called, in the app through
 * the one guarded call (addon-gate.js), so none runs while a recording needs the app.
 */

const fs = require('node:fs');
const path = require('node:path');
const { stat, identify, isOrdinary } = require('./file-id');

const WINDOWS = process.platform === 'win32';
const fail = (code, message = 'Delete could not go on') => { throw Object.assign(new Error(message), { code }); };
const numbers = s => ({ dev: s.dev, ino: s.ino });

/** Makes the names in a folder last through a power cut. Windows keeps them in its own journal. */
function flushNames(dir) {
  if (WINDOWS) return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

class DeleteDisk {
  constructor(native, run = operation => operation()) {
    this.native = native;
    this.run = run;
  }

  /** Throws ENOTSUP for a drive on which Delete can't be safe. Changes nothing. */
  volume(dir) { this.run(() => this.native.verifyVolume(dir)); }

  /** This person's own folder, made when it isn't there. Its parent has to be. */
  privateDir(dir) {
    if (!stat(dir)) {
      if (WINDOWS) this.run(() => this.native.createPrivateDir(dir));
      else fs.mkdirSync(dir, { mode: 0o700 });
      flushNames(path.dirname(dir));
    }
    this.verify(dir, true);
  }

  /** Throws unless it is an ordinary file, or a folder, that nobody else can read. Its stat. */
  verify(file, folder = false) {
    const s = stat(file);
    if (!s) fail('ENOENT');
    if (folder ? !s.isDirectory() : !isOrdinary(s)) fail('EDAMAGED');
    if (WINDOWS) this.run(() => this.native.verifyPrivate(file, numbers(s)));
    else if (s.uid !== BigInt(process.getuid()) || (s.mode & 0o077n)) fail('EDAMAGED');
    return s;
  }

  /** A new private file with these bytes, flushed. Its stat. */
  write(file, bytes) {
    if (WINDOWS) {
      this.run(() => this.native.writePrivateStage(file));
      this.run(() => this.native.writePrivateStage(file, numbers(stat(file)), new Uint8Array(bytes)));
    } else fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    const s = this.verify(file);
    if (!fs.readFileSync(file).equals(bytes)) fail('EBUSY');
    return s;
  }

  /**
   * Moves a file or folder to a name that is free. Whatever the system answered, both ends are looked at: it
   * returns when the move was made, throws that answer when it wasn't, and EUNSURE when nobody can tell.
   */
  move(from, to, identity) {
    const before = stat(from);
    if (identify(before) !== identity) fail('ESTALE');
    let error = null;
    try { this.run(() => this.native.moveExclusive(from, to, numbers(before))); } catch (caught) { error = caught; }
    let source, target;
    try { source = identify(stat(from)); target = identify(stat(to)); } catch { fail('EUNSURE'); }
    if (source === identity && target !== identity) throw error ?? fail('EBUSY');
    if (source !== null || target !== identity) fail('EUNSURE');
    for (const dir of new Set([path.dirname(to), path.dirname(from)])) flushNames(dir);
  }
}

module.exports = { DeleteDisk, flushNames, fail };
