'use strict';

/**
 * Whether file numbers mean something in the calls folder. exFAT, FAT32 and some network drives give a
 * file another number when it moves, grows or is mounted again, and keep no permissions of their own.
 * There calls are saved as up to 2.2.0, and Delete is refused.
 *
 * There is one answer. The main thread asks, before anything is written, and hands it to the call thread
 * with every command. It holds as long as the calls folder is the very one it was made for. Without an
 * answer numbers count for nothing. It never decides whether a call's own record is checked.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { stat, identify } = require('./file-id');

let answer = null; // { root, id, steady }
const idOf = root => identify(fs.lstatSync(root, { bigint: true }));

/** The answer for this folder, or null when there is none for it as it is now. */
function verdict(root) {
  return answer?.root === root && answer.id === idOf(root) ? answer : null;
}

// Another program, such as a virus scanner, can hold a new file for a moment.
const WAITS_MS = [20, 60, 200, 500, 1000];

/** Tries the calls folder out, unless that was done. wanted: asked at the end; an answer that comes too late is thrown away. */
async function ask(root, { log = () => {}, wanted = () => true } = {}) {
  if (verdict(root)) return;
  const id = idOf(root);
  sweepTries(root);
  let steady, failed;
  for (const ms of [0, ...WAITS_MS]) {
    if (ms) await new Promise(resolve => setTimeout(resolve, ms));
    try { steady = tryOut(root); break; } catch (error) { failed = String(error.code || error.message); }
  }
  if (!wanted() || verdict(root) || idOf(root) !== id) return;
  if (steady === undefined) log('warn', 'could not try out how calls are saved on this drive', { saves: 'plain', error: failed });
  else log('info', 'how calls are saved on this drive', { saves: steady ? 'guarded' : 'plain' });
  answer = steady === undefined ? null : { root, id, steady };
}

// As long as the two names of a real stage: on FAT32 a longer name can need another place in the folder's
// list, and a file's number there is that place.
const SHORT = '.callmd-test-';
const LONG = '.callmd-drive-try-' + '0'.repeat(60) + '-';

/** Whether files here keep their number and permissions, through the moves a guarded save makes. Throws when it can't be tried. */
function tryOut(root) {
  const nonce = randomUUID();
  const dir = path.join(root, SHORT + nonce), moved = path.join(root, LONG + nonce);
  const file = path.join(root, SHORT + nonce + '.file');
  const same = (at, was) => {
    const now = stat(at);
    return Boolean(was.ino && now && now.ino === was.ino && now.birthtimeNs === was.birthtimeNs);
  };
  if (onShare(root)) return false;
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
    for (const left of [dir, moved, file]) try { fs.rmSync(left, { recursive: true, force: true }); } catch {}
  }
}

/**
 * A share on Windows, also one with a drive letter: its real path starts with two backslashes. What the server
 * keeps it on can give out other numbers later, after a try that went well. A drive that can't say its real
 * path isn't trusted either.
 */
function onShare(root) {
  try { return fs.realpathSync.native(root).startsWith('\\\\'); } catch { return true; }
}

const TRY = /^\.callmd-(test|drive-try-0{60})-[0-9a-f-]{36}(\.file)?$/;
/** Removes what a crash in the middle of a try left. It is empty, or holds one file of our own. */
function sweepTries(root) {
  let names;
  try { names = fs.readdirSync(root).filter(name => TRY.test(name)); } catch { return; }
  for (const name of names) {
    const at = path.join(root, name);
    try {
      const is = stat(at);
      if (Date.now() - Number(is.mtimeMs) < 3600_000) continue; // another Call.md may be trying now
      if (!is.isDirectory()) fs.unlinkSync(at);
      else {
        fs.rmSync(path.join(at, 'file'), { force: true });
        fs.rmdirSync(at); // only an empty one
      }
    } catch { /* at a later launch */ }
  }
}

/** Whether a folder's own permissions count, instead of one setting for the whole drive. Windows has access lists instead. */
function keepsModes(dir) {
  if (process.platform === 'win32') return true;
  const mode = () => stat(dir).mode & 0o777n;
  if (mode() !== 0o700n || stat(dir).uid !== BigInt(process.getuid())) return false;
  try { fs.chmodSync(dir, 0o500); } catch { return false; }
  const kept = mode() === 0o500n;
  fs.chmodSync(dir, 0o700);
  return kept;
}

module.exports = { verdict, ask, tryOut, handOver: () => answer, take: given => { answer = given; } };
