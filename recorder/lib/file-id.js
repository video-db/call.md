'use strict';

/**
 * Which file or folder a name leads to. One set of rules for every guarded write.
 * An identity is "drive:number:creation time". The parts are compared as fields: on exFAT and
 * FAT32 a file's number can be negative, and it changes when the file gets its first bytes.
 */

const fs = require('node:fs');

function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

const numberless = new Set(); // drives whose numbers mean nothing (drive.js finds them)
const NONE = '0:0:0'; // the identity of everything on such a drive

/** The identity of a stat, or null when there is none. */
function identify(s) {
  if (s && numberless.has(s.dev)) return NONE;
  return s?.ino ? [s.dev, s.ino, s.birthtimeNs].join(':') : null;
}

const parts = id => {
  const list = typeof id === 'string' ? id.split(':') : [];
  return list.length === 3 && list.every(part => /^-?\d+$/.test(part)) ? list : null;
};

/**
 * The file a record was made for while it was empty, found again after a crash. Its first bytes can
 * have given it another number, so it counts by its creation time, on the drive its folder is on.
 * On a drive without steady numbers the rest of the record decides.
 */
function sameBirth(file, recorded, folder) {
  const now = parts(file), then = parts(recorded), at = parts(folder);
  if (now && then && file === NONE) return true;
  return Boolean(now && then && at && now[0] === at[0] && now[2] === then[2]);
}

/**
 * The same file or folder, for an identity that was written down. A drive can get another number
 * when the computer restarts, so only the file's own number and creation time are compared. On a
 * drive without steady numbers this says nothing, and the rest of the record decides.
 */
function sameRecorded(a, b) {
  const one = parts(a), two = parts(b);
  if (one && two && (a === NONE || b === NONE)) return true;
  return Boolean(one && two && one[1] === two[1] && one[2] === two[2]);
}

/** A regular file with one name that is still the one identified earlier. */
function isFile(s, id) {
  return Boolean(id && s?.isFile() && s.nlink === 1n && identify(s) === id);
}

/** macOS keeps a "._name" file beside a file on a drive without extended attributes. It counts only beside that file. */
function withoutCompanions(names) {
  const all = new Set(names);
  return names.filter(name => !(name.startsWith('._') && all.has(name.slice(2))));
}

module.exports = { numberless, stat, identify, sameBirth, sameRecorded, isFile, withoutCompanions };
