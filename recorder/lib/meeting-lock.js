'use strict';

/**
 * Short locks as folders, and whose they are. A lock, gate, stage or recording claim carries its
 * holder's name, made here. A holder is taken for dead only on proof: a wrong "dead" would let a
 * second profile finish or delete a call that is still being recorded.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { isMainThread, threadId, workerData } = require('node:worker_threads');
const { profileId } = require('./paths');
const { stat, identify, withoutCompanions } = require('./file-id');
const lookup = require('./system-lookup');
const drive = require('./drive');

function fail(code = 'EBUSY') {
  throw Object.assign(new Error('Meeting unavailable'), { code });
}

function stamp(s) {
  return identify(s) ?? fail();
}

function fingerprint(dir) {
  const s = stat(dir);
  if (!s) fail('ENOENT');
  if (!s.isDirectory()) fail();
  return stamp(s);
}

const NONE = '0'; // a value that isn't known (yet)
const short = text => text ? profileId(text).slice(0, 12) : NONE; // some encrypted home folders allow names of 143 characters

// Every thread of one launch is one holder with its own thread number. A thread that wasn't given
// the launch's id would take the main thread's locks for an older launch's.
const shared = workerData?.callmdHolder;
if (!isMainThread && !shared) throw new Error('A thread needs the holder of its launch');
const own = {
  host: short(os.hostname()),
  boot: short(lookup.bootNow()),
  pid: process.pid,
  start: lookup.birthNow(process.pid) ?? NONE,
  run: short(randomUUID()),
  profile: NONE,
  folder: NONE,
  ...shared,
  thread: threadId,
};

/** The profile this process works for. Its own older locks stay its own when the computer's name changes. */
function useProfile(dataDir) {
  try {
    const real = fs.realpathSync.native(dataDir);
    own.profile = short(real);
    // Two computers can have the same path. Without a steady number the folder stays unknown, so it matches no other.
    if (!drive.tryOut(real)) return;
    const [, number, birth] = fingerprint(real).split(':'); // the drive's number can change with a restart
    own.folder = short(number + ':' + birth);
  } catch {
    // Without it, only the computer's name and boot say whose a lock is.
  }
}

/** Asks for this process's own boot and start time. Until they are known its holders say so. */
let learning = isMainThread ? null : Promise.resolve(); // the main thread asks, and starts a thread with the answers
function learn() {
  learning ??= Promise.all([lookup.boot(), lookup.birth(process.pid)]).then(([boot, start]) => {
    if (boot) own.boot = short(boot);
    if (start) own.start = start;
  });
  return learning;
}

/** What a thread of this launch needs to be the same holder. */
function holder() {
  const { thread, ...rest } = own;
  return rest;
}

const FIELDS = ['host', 'boot', 'pid', 'start', 'run', 'thread', 'profile', 'folder'];
function token() {
  return FIELDS.map(field => own[field]).join('.') + '.' + randomUUID();
}

const HASH = '(?:0|[a-f0-9]{12})';
const TOKEN = new RegExp(`^([a-f0-9]{12})\\.(${HASH})\\.([1-9]\\d{0,9})\\.(0|[1-9]\\d{0,20})\\.([a-f0-9]{12})\\.(\\d{1,9})\\.(${HASH})\\.(${HASH})\\.[a-f0-9-]{36}$`);
function parse(text) {
  const found = TOKEN.exec(text);
  if (!found) return null;
  const made = Object.fromEntries(FIELDS.map((field, i) => [field, found[i + 1]]));
  made.pid = Number(made.pid);
  made.thread = Number(made.thread);
  return made.pid > 0x7fffffff ? null : made;
}

const known = value => value !== NONE;
const same = (made, field) => known(made[field]) && made[field] === own[field];
function thisComputer(made) {
  return made.host === own.host || (process.platform !== 'win32' && same(made, 'boot')) ||
    (same(made, 'profile') && same(made, 'folder'));
}

const DEAD = 'dead', ALIVE = 'alive', UNKNOWN = 'unknown';
const gone = new Set(); // holders proved dead; that never changes back
const ended = new Set(); // threads of this launch that have exited

/** The rules in order. start is the process's real start time, null when it can't be read, undefined when nobody asked yet. */
function judge(text, start) {
  if (gone.has(text)) return DEAD;
  const made = parse(text);
  if (!made) return ALIVE;
  if (made.run === own.run) return ended.has(made.thread) ? DEAD : ALIVE;
  if (!thisComputer(made)) return ALIVE;
  const otherBoot = known(made.boot) && known(own.boot) && made.boot !== own.boot;
  if (process.platform === 'linux' && otherBoot) return DEAD; // start times there count from the boot
  try { process.kill(made.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return DEAD; }
  if (made.pid === process.pid) return DEAD;
  if (known(made.start)) {
    if (start === undefined) return UNKNOWN;
    if (start) return start === made.start ? ALIVE : DEAD;
  }
  return process.platform === 'darwin' && otherBoot ? DEAD : ALIVE;
}

/** Whether a holder is proved dead, from what is known now. Never waits: a holder that has to be asked about counts as alive. */
function abandoned(text) {
  const made = parse(text);
  return judge(text, made && process.platform === 'linux' ? lookup.birthNow(made.pid) : undefined) === DEAD;
}

/** Asks about a holder. Runs before a lock is taken, never while one is held. */
async function investigate(text) {
  if (judge(text) === UNKNOWN || !known(own.boot)) {
    await learn();
    const made = parse(text);
    if (judge(text) === UNKNOWN && judge(text, await lookup.birth(made.pid)) === DEAD) gone.add(text);
  }
  return abandoned(text);
}

/** The holder of a lock folder, or null. */
function holderOf(dir) {
  let names;
  try { names = withoutCompanions(fs.readdirSync(dir)); } catch { return null; }
  return names.length === 1 ? names[0] : null;
}

/** Before a command: asks about every holder in its way, together. */
async function investigateLocks(dirs) {
  await Promise.all(dirs.map(holderOf).filter(Boolean).map(investigate));
}

/** Whether another process of this computer holds this lock and isn't proved dead, from what is known now. */
function heldElsewhere(dir) {
  const text = holderOf(dir), made = text && parse(text);
  return Boolean(made && made.run !== own.run && thisComputer(made) && judge(text) !== DEAD);
}

const pending = new Set();
/**
 * Removes a holder and its lock folder. The holder's name is used once, so the folder needs no other
 * proof: a successor's has another name in it and is never empty.
 * held: a lock this thread had. Its holder is gone once it was removed here, or the lock is there without it: somebody else has
 * it by now, and keeps it. A lock that can't be found at all is away, with its folder or its drive, and would come back with it.
 */
function clean(record) {
  const { dir, child, held } = record;
  try {
    if (child && !record.removed) {
      try {
        fs.unlinkSync(path.join(dir, child));
        record.removed = true;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        if (held) fs.readdirSync(dir);
      }
    }
    try { fs.rmdirSync(dir); }
    catch (e) {
      if (e.code === 'ENOENT') return true;
      const names = withoutCompanions(fs.readdirSync(dir));
      return names.length > 0 && !names.includes(child);
    }
    return true;
  } catch { return false; }
}

const AGAIN_MS = isMainThread ? 5000 : 1000; // at the latest. A drive that doesn't answer would hold up the main thread each time
function finish(record, delay = 20) {
  pending.add(record);
  if (clean(record)) return pending.delete(record);
  setTimeout(() => {
    if (pending.has(record)) finish(record, Math.min(AGAIN_MS, delay * 2));
  }, delay).unref();
}

/** Clears an abandoned holder. A lock that vanishes meanwhile, or can't be looked at, is busy: that says nothing about the call. */
function prepare(dir) {
  try { clear(dir); }
  catch (error) { throw error.code === 'EBUSY' ? error : Object.assign(new Error('Meeting unavailable', { cause: error }), { code: 'EBUSY' }); }
}

function clear(dir) {
  for (const old of pending) if (old.dir === dir && clean(old)) pending.delete(old);
  const s = stat(dir);
  if (!s) return;
  if (!s.isDirectory()) fail();
  const files = withoutCompanions(fs.readdirSync(dir));
  if (files.length > 1 || (files.length && !abandoned(files[0]))) fail();
  if (!clean({ dir, child: files[0] })) fail();
}

function acquire(dir) {
  const child = token();
  const temp = dir + '.' + randomUUID();
  fs.mkdirSync(temp, { mode: 0o700 });
  const record = { dir: temp, child };
  try {
    fs.writeFileSync(path.join(temp, child), '', { flag: 'wx', mode: 0o600 });
    // Some drives report an error for a move they have made. Then this is our lock all the same.
    try { fs.renameSync(temp, dir); }
    catch (error) { if (!stat(path.join(dir, child))) throw error; }
    Object.assign(record, { dir, held: true });
    return () => finish(record);
  } catch {
    finish(record);
    finish({ dir, child }); // only ours goes: its name was used once
    fail();
  }
}

/** A thread of this launch has exited: what it held may be cleared. */
function threadEnded(id) {
  ended.add(id);
}
/** For another thread, which can't see that: every one so far. */
const threadsEnded = () => [...ended];

module.exports = { stat, stamp, fingerprint, fail, token, parse, judge, abandoned, investigate, investigateLocks, holderOf,
  heldElsewhere, prepare, acquire, learn, holder, useProfile, threadEnded, threadsEnded, DEAD, ALIVE, UNKNOWN };
