'use strict';

/**
 * Which file or folder a name leads to. One set of rules for every guarded write.
 * An identity is "drive:number:creation time".
 */

const fs = require('node:fs');
const path = require('node:path');

function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/** A folder's real path. Where the system can't say it, as on some RAM disks, it is worked out name by name. */
function realPath(dir) {
  try { return fs.realpathSync.native(dir); } catch { return fs.realpathSync(dir); }
}

const plainName = name => name.normalize('NFC').toLowerCase();
/**
 * Whether a name is really not there. One "no such file" can come from a file that is just being
 * replaced, so its folder has to list without it too, and it still isn't there after that. Throws when
 * its folder can't be listed: then nobody can tell.
 */
function absent(file) {
  if (stat(file)) return false;
  const name = plainName(path.basename(file));
  return !fs.readdirSync(path.dirname(file)).some(other => plainName(other) === name) && !stat(file);
}

/** A file's text, or null when it is really not there. Anything else that is in the way is thrown. */
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' && absent(file)) return null;
    throw error;
  }
}

const away = new Map(); // file -> when it was first found missing, and how often
/** How long and how often a file has been found missing in a row, or null when it is there. Throws when nobody can tell. */
function missingFor(file) {
  if (!absent(file)) {
    away.delete(file);
    return null;
  }
  const seen = away.get(file) ?? { since: performance.now(), looks: 0 };
  seen.looks++;
  away.set(file, seen);
  return { ms: performance.now() - seen.since, looks: seen.looks };
}

/** The identity of a stat, or null when there is none. Whether its number means anything, drive.js says. */
function identify(s) {
  return s ? [s.dev, s.ino, s.birthtimeNs].join(':') : null;
}

/** An ordinary file with one name. */
const isOrdinary = s => Boolean(s?.isFile() && s.nlink === 1n);

/** macOS keeps a "._name" file beside a file on a drive without extended attributes. It counts only beside that file. */
function withoutCompanions(names) {
  const all = new Set(names);
  return names.filter(name => !(name.startsWith('._') && all.has(name.slice(2))));
}

module.exports = { stat, realPath, absent, readText, missingFor, identify, isOrdinary, withoutCompanions };
