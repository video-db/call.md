'use strict';

/** Small file helpers: atomic JSON writes, owner-only modes, append-only JSONL. */

const fs = require('fs');
const { randomUUID } = require('node:crypto');
const path = require('path');
const { userPath } = require('./paths');

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function ensureDir(dir) {
  fs.mkdirSync(userPath(dir), { recursive: true, mode: DIR_MODE });
}

// Windows: a file another process has open (an antivirus scan, the indexer, a reader) refuses a rename for a moment.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN']);

/** Waits ms milliseconds without returning to the event loop (only for a short retry of a file operation). */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs a short local step, again a few times when the system refuses it for a moment. */
function retrying(run, { tries = 5 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      if (attempt >= tries || !TRANSIENT.has(error && error.code)) throw error;
      sleepSync(20 * attempt);
    }
  }
}

/** fs.renameSync, tried again a few times when the system refuses it for a moment. */
function renameRetrying(from, to, { tries, rename = fs.renameSync } = {}) {
  retrying(() => rename(userPath(from), userPath(to)), { tries });
}

// Whether the capture a write belongs to is still there. A busy read is
// neither yes nor no: it throws, so retrying() asks again.
function stillThere(capture) {
  const info = capture();
  if (info === READ_BUSY) throw Object.assign(new Error('Meeting busy'), { code: 'EBUSY' });
  return !!info;
}

// Whether this is still the temp that was written: a plain file of that size under a name used only once. Its file
// number says nothing: some drives give none, or another one. The capture is checked beside this at every step.
function isTemp(opened, stat) {
  return stat.isFile() && stat.size === opened.size;
}

// The call is still there but the name no longer leads to the file opened for it.
// Unlike a replaced call this is a failure: it is retried on a fresh file, then thrown.
const NOT_OURS = 'ECALLFILE';
const FRESH_FILES = 3;
function notOurs(file) {
  return Object.assign(new Error('Another file took the place of ' + path.basename(file)), { code: NOT_OURS });
}

function freshFiles(run) {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      if (attempt >= FRESH_FILES || error.code !== NOT_OURS) throw error;
    }
  }
}

function statOf(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// A temp another program still held when its save gave up: path -> what it was when it was written.
// It has the call's words in it, so the next save in that folder removes it, or a later launch does.
const leftTemps = new Map();
function removeLeftTemps(dir) {
  for (const [tmp, opened] of leftTemps) {
    if (path.dirname(tmp) !== dir) continue;
    try {
      const stat = statOf(tmp);
      if (stat && isTemp(opened, stat)) fs.unlinkSync(tmp);
      leftTemps.delete(tmp);
    } catch {
      // still held: the save after this one tries again
    }
  }
}

const TEMP_NAME = /^\.callmd-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
const TEMP_AGE_MS = 60_000; // far longer than a save takes; a writer that does lose its temp starts again with a fresh one

/** At launch: removes the temps an earlier run left in a call's folder. pin gives the call's read(), only when there is one to remove. */
function sweepTemps(dir, pin) {
  let names;
  try {
    names = fs.readdirSync(userPath(dir)).filter((entry) => TEMP_NAME.test(entry));
  } catch {
    return; // unreadable: the next launch looks again
  }
  const capture = names.length && pin();
  if (!capture) return;
  for (const name of names) {
    const tmp = path.join(dir, name);
    try {
      const stat = statOf(tmp);
      if (stat?.isFile() && stat.nlink === 1n && Date.now() - Number(stat.mtimeMs) > TEMP_AGE_MS && stillThere(capture)) fs.unlinkSync(tmp);
    } catch {
      // still held: the next launch tries again
    }
  }
}

// A pathname can point at another call between checking and opening it.
// Open only an empty file, then verify both the capture and the file before
// giving it any private bytes. A false return means the call was replaced.
// Every retry checks the capture and the temp again before it goes on.
function writeForCapture(file, data, mode, check, { tries } = {}) {
  const tmp = path.join(path.dirname(file), `.callmd-${randomUUID()}.tmp`);
  const size = BigInt(Buffer.byteLength(data));
  let opened;
  const stillOurs = expected => {
    if (!stillThere(check)) return false;
    const stat = statOf(tmp);
    if (!stat || !isTemp(opened, stat) || (expected !== undefined && stat.size !== expected)) throw notOurs(tmp);
    return true;
  };
  let saved = false;
  try {
    if (!retrying(() => stillThere(check), { tries })) return false;
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      opened = fs.fstatSync(fd, { bigint: true });
      if (!retrying(() => stillOurs(0n), { tries })) return false;
      try {
        fs.writeFileSync(fd, data);
      } finally {
        // How much of it was written, also when that failed half way.
        opened = fs.fstatSync(fd, { bigint: true });
      }
    } finally {
      fs.closeSync(fd);
    }
    const result = retrying(() => {
      if (!stillOurs(size)) return false;
      fs.renameSync(tmp, file);
      saved = true;
    }, { tries });
    if (saved) removeLeftTemps(path.dirname(file));
    return result;
  } finally {
    if (opened && !saved) {
      try {
        retrying(() => { if (stillOurs()) fs.unlinkSync(tmp); }, { tries });
      } catch (error) {
        // A replacement is never ours to clean up. A file that is only held is removed later.
        if (TRANSIENT.has(error.code)) leftTemps.set(tmp, opened);
      }
    }
  }
}

/** Write to a temp file, then rename, so readers never see half a file. */
function writeFileAtomic(file, data, mode = FILE_MODE, renameOptions) {
  userPath(file);
  if (renameOptions?.capture) return freshFiles(() => writeForCapture(file, data, mode, renameOptions.capture, renameOptions));
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(userPath(tmp), data, { mode });
    renameRetrying(tmp, file, renameOptions);
  } catch (error) {
    try {
      fs.unlinkSync(userPath(tmp));
    } catch {
      // keep the original error
    }
    throw error;
  }
  try {
    fs.chmodSync(userPath(file), mode);
  } catch {
    // Windows ACLs do not map onto POSIX modes
  }
}

function writeJson(file, value, mode = FILE_MODE, renameOptions) {
  return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode, renameOptions);
}

// A temporarily unreadable meeting is different from a missing or invalid one.
const READ_BUSY = Symbol('read busy');
const UNREAD = Symbol('written, not read back');
const TRANSIENT_IO = new Set([...TRANSIENT, 'EINTR', 'EMFILE', 'ENFILE', 'EIO', 'ENOMEM', 'ESTALE', 'ETIMEDOUT']);

function readJsonStrict(file) {
  return JSON.parse(fs.readFileSync(userPath(file), 'utf8'));
}

function readJson(file, fallback = null, busy = fallback) {
  try {
    return readJsonStrict(file);
  } catch (error) {
    return TRANSIENT_IO.has(error?.code) ? busy : fallback;
  }
}

/** The file is there but the system refuses to read it, for whatever reason (Windows gives some holds the code UNKNOWN). */
const refusedRead = (error) => Boolean(error?.syscall) && error.code !== 'ENOENT';

/**
 * A file that decides a later write: read again for a moment while another program holds it. READ_BUSY when it is still
 * held then, or can't be read for any other reason, so the caller doesn't take it for an empty one; null when it is
 * missing or damaged.
 */
function readJsonHeld(file, { tries } = {}) {
  try {
    return retrying(() => readJsonStrict(file), { tries });
  } catch (error) {
    return refusedRead(error) ? READ_BUSY : null;
  }
}

function readInfo(file) {
  return readJson(file, null, READ_BUSY);
}

// A synchronous local commit can return READ_BUSY to repeat the read and
// merge against fresh data. Never replay a network operation here.
function withInfo(file, consume, { waiting, cancelled, deadline, read = readInfo } = {}) {
  const info = read(file);
  const first = info === READ_BUSY ? READ_BUSY : consume(info);
  if (first !== READ_BUSY) return first;
  waiting?.();
  return (async () => {
    for (let delay = 10; ; delay = Math.min(1000, delay * 2)) {
      const left = (deadline?.() ?? Infinity) - performance.now();
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, left)));
      if (cancelled?.()) return;
      // A close deadline bounds the wait, but always give the disk one last try.
      const next = read(file);
      const result = next === READ_BUSY ? READ_BUSY : consume(next);
      if (result !== READ_BUSY) return result;
      if (deadline && performance.now() >= deadline()) return;
    }
  })();
}

/** strict: only a missing file reads as the fallback; any other failure is thrown. */
function readText(file, fallback = '', { strict = false } = {}) {
  try {
    return fs.readFileSync(userPath(file), 'utf8');
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

// A copy can take the name while the file is open, and the line then went into the file that moved away.
// Only a clear "not there" writes the line again: a file that can't be read now would get it twice.
// Then the answer is UNREAD.
function holdsLine(file, line, from) {
  try {
    return retrying(() => {
      const fd = fs.openSync(file, 'r');
      try {
        const tail = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - from));
        return tail.subarray(0, fs.readSync(fd, tail, 0, tail.length, from)).includes(line);
      } finally {
        fs.closeSync(fd);
      }
    });
  } catch (error) {
    return error.code === 'ENOENT' ? false : UNREAD;
  }
}

/** Append one JSON object as a line. Lines are small, so a single write keeps them whole. */
function appendJsonLine(file, value, capture) {
  userPath(file);
  if (capture) {
    return freshFiles(() => {
      if (!retrying(() => stillThere(capture))) return false;
      const fd = fs.openSync(file, 'a', FILE_MODE);
      try {
        const ours = retrying(() => {
          const stat = statOf(file);
          if (!stillThere(capture)) return false;
          if (!stat?.isFile()) throw notOurs(file);
          return true;
        });
        if (!ours) return false;
        const line = Buffer.from(`${JSON.stringify(value)}\n`), { size } = fs.fstatSync(fd);
        fs.appendFileSync(fd, line);
        const held = holdsLine(file, line, size);
        if (!held) throw notOurs(file);
        if (held === UNREAD) return UNREAD;
      } finally {
        fs.closeSync(fd);
      }
    });
  }
  ensureDir(path.dirname(file));
  fs.appendFileSync(userPath(file), `${JSON.stringify(value)}\n`, { mode: FILE_MODE });
}

/** Parse a JSONL file, skipping blank or half-written lines. */
function readJsonLines(file, { strict = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(userPath(file), 'utf8');
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error;
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a half-written last line is expected while recording
    }
  }
  return out;
}

/** Appends one line. afterPart: the last write may have left part of a line, so this one starts on a line of its own. */
function appendLine(file, line, { afterPart = false } = {}) {
  userPath(file);
  ensureDir(path.dirname(file));
  fs.appendFileSync(userPath(file), `${afterPart ? '\n' : ''}${line}\n`, { mode: FILE_MODE });
}

module.exports = {
  FILE_MODE,
  DIR_MODE,
  TRANSIENT,
  TRANSIENT_IO,
  NOT_OURS,
  ensureDir,
  retrying,
  refusedRead,
  readJsonHeld,
  renameRetrying,
  sleepSync,
  writeFileAtomic,
  writeJson,
  appendLine,
  readJson,
  readJsonStrict,
  READ_BUSY,
  UNREAD,
  readInfo,
  withInfo,
  readText,
  appendJsonLine,
  readJsonLines,
  sweepTemps,
};
