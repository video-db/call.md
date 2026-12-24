'use strict';

/**
 * Whether file and folder numbers mean something in the calls folder. exFAT, FAT32 and some network drives
 * give a folder no number, or another one while it stays the same folder. A number may only say that a
 * folder was replaced where that was tried out. Everywhere else the call's own record says it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { userPath } = require('./paths');

const stat = file => fs.lstatSync(file, { bigint: true });
const identify = s => [s.dev, s.ino, s.birthtimeNs].join(':');
const answers = new Map(); // calls folder -> { id, steady }, tried once per launch and drive

/** The proof that numbers are steady in this folder as it is now, or null. A drive that was mounted again has none yet. */
function steady(root) {
  const answer = answers.get(root);
  if (!answer?.steady) return null;
  try { return identify(stat(userPath(root))) === answer.id ? answer : null; } catch { return null; }
}

/** The same, after trying it out when there is no answer for this folder. One that can't be tried now is not proved. */
function prove(root) {
  try {
    const id = identify(stat(userPath(root)));
    if (answers.get(root)?.id !== id) answers.set(root, { id, steady: tryOut(root) });
  } catch {
    return null; // asked again for the next piece of work
  }
  return steady(root);
}

// The second name is much longer: on FAT32 it can need another place in the folder's list, and a number there is that place.
const SHORT = '.call.md-test-';
const LONG = '.call.md-drive-try-' + '0'.repeat(60) + '-';

/** Whether a folder and a file keep their number when they are written and moved, and keep their permissions. */
function tryOut(root) {
  const nonce = randomUUID();
  const dir = path.join(root, SHORT + nonce), moved = path.join(root, LONG + nonce);
  const file = path.join(root, SHORT + nonce + '.file');
  const same = (at, was) => {
    const now = stat(at);
    return Boolean(was.ino && now.ino === was.ino && now.birthtimeNs === was.birthtimeNs);
  };
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    if (!keepsModes(dir)) return false;
    const folder = stat(dir);
    fs.writeFileSync(path.join(dir, 'file'), '', { flag: 'wx', mode: 0o600 });
    const empty = stat(path.join(dir, 'file'));
    fs.writeFileSync(path.join(dir, 'file'), 'try');
    fs.renameSync(dir, moved);
    if (!same(moved, folder) || !same(path.join(moved, 'file'), empty)) return false;
    fs.renameSync(path.join(moved, 'file'), file);
    return same(file, empty);
  } finally {
    // A leftover holds nothing of a call.
    for (const left of [dir, moved, file]) try { fs.rmSync(left, { recursive: true, force: true }); } catch { /* held */ }
  }
}

/**
 * Whether a folder's own permissions count, instead of one setting for the whole drive. Linux keeps the numbers of
 * exFAT and FAT32 only until they are mounted again, and this tells those drives apart. Windows has access lists instead.
 */
function keepsModes(dir) {
  if (process.platform === 'win32') return true;
  const mode = () => stat(dir).mode & 0o777n;
  if (mode() !== 0o700n || stat(dir).uid !== BigInt(process.getuid())) return false;
  try { fs.chmodSync(dir, 0o500); } catch { return false; }
  const kept = mode() === 0o500n;
  fs.chmodSync(dir, 0o700);
  return kept;
}

module.exports = { steady, prove };
