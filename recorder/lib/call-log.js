'use strict';

/**
 * events.jsonl of the call being recorded. It has one writer: the main thread, from Start until
 * "ended" is in it. Lines are added without a lock, which the recording claim makes safe, and never
 * make the call's folder.
 */

const fs = require('node:fs');
const path = require('node:path');
const { stat, identify, isFile } = require('./file-id');
const { fingerprint, fail } = require('./meeting-lock');

const { O_APPEND, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
const MODE = 0o600;

class CallLog {
  /** Start makes the file, inside the claim's lock. source: the call's own folder. */
  constructor(dir, source) {
    this.dir = dir;
    this.source = source;
    this.file = path.join(dir, 'events.jsonl');
    this.ended = false; // nothing new after "ended"
    this.id = this.make();
  }

  original() {
    if (fingerprint(this.dir) !== this.source) fail('ESTALE');
  }

  make() {
    this.original();
    const fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_CREAT | O_EXCL, MODE);
    try { return identify(fs.fstatSync(fd, { bigint: true })); } finally { fs.closeSync(fd); }
  }

  /** Adds a line. afterPart: the last try may have left part of one, so this starts on a line of its own. */
  append(line, { afterPart = false } = {}) {
    let fd;
    try {
      fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_NOFOLLOW);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Only this one file is made again, and only in the call's own folder.
      this.id = this.make();
      fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_NOFOLLOW);
    }
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (identify(opened) !== this.id) {
        // Another program put a file in its place. It counts only in the call's own folder.
        this.original();
        if (!isFile(stat(this.file), identify(opened))) fail('ESTALE');
      }
      fs.writeFileSync(fd, (afterPart ? '\n' : '') + line + '\n');
      // exFAT and FAT32 give the file another number with its first bytes.
      this.id = identify(fs.fstatSync(fd, { bigint: true }));
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Everything written so far is on the drive, also after a power cut. */
  flush() {
    const fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

module.exports = { CallLog };
