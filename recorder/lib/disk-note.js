'use strict';

/**
 * A note in the data folder that says the disk module is being used right now. A crash inside the module ends the
 * process and leaves it. A power cut or a process that was ended can leave the same note, so one that is left only
 * means that the module has to pass its trial again. After a second one Delete stays off until the next version.
 *
 *   { version, digest, open, left }   open: in use. left: how many were left, for this version and this module.
 */

const path = require('node:path');
const store = require('./store');

const NAME = 'disk-module.json';
const LIMIT = 2;

class DiskNote {
  constructor(dataDir, version) {
    this.dataDir = dataDir;
    this.version = version;
  }

  /** What the file says. One that is there and can't be understood counts as the last one that is allowed to be left. */
  read() {
    let saved;
    try { saved = store.readJsonStrict(path.join(this.dataDir, NAME)); }
    catch (error) {
      if (error.code === 'ENOENT') return { digest: null, open: false, left: 0 };
      if (error.syscall) throw error;
    }
    if (saved && saved.version !== undefined && saved.version !== this.version) return { digest: null, open: false, left: 0 };
    const { digest, open, left } = saved ?? {};
    return typeof digest === 'string' && typeof open === 'boolean' && Number.isSafeInteger(left) && left >= 0
      ? { digest, open, left } : { digest: null, open: false, left: LIMIT };
  }

  save({ digest, open, left }) {
    store.writeJson(path.join(this.dataDir, 'disk-module.json'), { version: this.version, digest, open, left });
  }

  /** Once per launch, before the trial: counts a note that was left. Whether the module may be tried. */
  launch() {
    const was = this.read();
    if (was.open) this.save({ ...was, open: false, left: was.left + 1 });
    return was.left + (was.open ? 1 : 0) < LIMIT;
  }

  /** Before the module is loaded and before each of its operations. When it can't be written, nothing may run. */
  enter(digest) {
    const was = this.read();
    this.save({ digest, open: true, left: was.digest === null || was.digest === digest ? was.left : 0 });
  }

  leave() {
    try {
      const was = this.read();
      if (was.open) this.save({ ...was, open: false });
    } catch { /* it counts as left: the next launch tries the module again */ }
  }
}

module.exports = { DiskNote };
