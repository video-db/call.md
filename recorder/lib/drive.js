'use strict';

/**
 * What a drive can promise about its files. exFAT, FAT32 and some network drives give a file another
 * number when it moves, grows or is mounted again, and keep no permissions of their own. Nothing can
 * be recognised by its number there: calls are saved as up to 2.2.0, and Delete is refused.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { workerData } = require('node:worker_threads');
const { stat, numberless } = require('./file-id');

// folder -> { dev, steady }. A thread starts with the main thread's answers: both must take the same identities.
const asked = new Map();
if (workerData?.callmdDrives) adopt(workerData.callmdDrives);

// Another program, such as a virus scanner, can hold a new file for a moment.
const WAITS_MS = [20, 60, 200, 500, 1000];
const SHORT_WAITS_MS = [10, 30];

/**
 * Whether files in this folder keep their number and permissions. Tried once per launch and drive, with
 * the moves a guarded save makes. When it can't be tried, the answer is no: calls are saved plainly.
 * This one answers at once, or after 40 ms at most. find() asks first, before anything waits for it.
 */
function steady(root) {
  const { dev } = fs.lstatSync(root, { bigint: true });
  const before = asked.get(root);
  if (before?.dev === dev) return before.steady;
  let found = attempt(root);
  for (const ms of SHORT_WAITS_MS) {
    if (!found.failed) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    found = attempt(root);
  }
  return keep(root, dev, found);
}

/** The same, with longer waits that don't block. log is told the answer, once. */
async function find(root, log = () => {}) {
  const { dev } = fs.lstatSync(root, { bigint: true });
  if (asked.get(root)?.dev === dev) return asked.get(root).steady;
  let found = attempt(root);
  for (const ms of WAITS_MS) {
    if (!found.failed) break;
    await new Promise(resolve => setTimeout(resolve, ms));
    found = attempt(root);
  }
  if (asked.get(root)?.dev === dev) return asked.get(root).steady; // answered meanwhile: one answer per launch
  log(found.failed ? 'warn' : 'info', 'how calls are saved on this drive', { saves: found.steady ? 'guarded' : 'plain', ...(found.failed && { not_tried: found.failed }) });
  return keep(root, dev, found);
}

function attempt(root) {
  try { return { steady: tryOut(root) }; }
  catch (error) { return { steady: false, failed: String(error.code || error.message) }; }
}

function keep(root, dev, { steady: answer }) {
  asked.set(root, { dev, steady: answer });
  if (answer) numberless.delete(dev);
  else numberless.add(dev);
  return answer;
}

// As long as the two names of a real stage: on FAT32 a longer name can need another place in the folder's
// list, and a file's number there is that place.
const SHORT = '.callmd-test-';
const LONG = '.callmd-drive-try-' + '0'.repeat(60) + '-';

function tryOut(root) {
  const nonce = randomUUID();
  const dir = path.join(root, SHORT + nonce), moved = path.join(root, LONG + nonce);
  const file = path.join(root, SHORT + nonce + '.file');
  const same = (at, was) => {
    const now = stat(at);
    return Boolean(was.ino && now && now.ino === was.ino && now.birthtimeNs === was.birthtimeNs);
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
    for (const left of [dir, moved, file]) try { fs.rmSync(left, { recursive: true, force: true }); } catch {}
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

/** Answers another thread of this launch already has. */
function adopt(answers) {
  for (const [root, answer] of answers) {
    asked.set(root, answer);
    if (answer.steady) numberless.delete(answer.dev);
    else numberless.add(answer.dev);
  }
}

module.exports = { steady, find, adopt, answers: () => [...asked] };
