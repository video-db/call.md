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

/** fs.renameSync, tried again a few times when the system refuses it for a moment. */
function renameRetrying(from, to, { tries = 5, rename = fs.renameSync } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(userPath(from), userPath(to));
      return;
    } catch (error) {
      if (attempt >= tries || !TRANSIENT.has(error && error.code)) throw error;
      sleepSync(20 * attempt);
    }
  }
}

function matchesFile(opened, stat) {
  return stat.isFile() && stat.nlink === 1n && stat.ino !== 0n &&
    stat.dev === opened.dev && stat.ino === opened.ino && stat.birthtimeNs === opened.birthtimeNs;
}

// A pathname can point at another call between checking and opening it.
// Open only an empty file, then verify both the capture and the handle before
// giving it any private bytes. A false return means the write was superseded.
function writeForCapture(file, data, mode, check) {
  const tmp = path.join(path.dirname(file), `.callmd-${randomUUID()}.tmp`);
  let opened;
  const matches = (stat, size) => matchesFile(opened, stat) && (size === undefined || stat.size === size);
  const current = () => {
    const info = check();
    if (info === READ_BUSY) throw Object.assign(new Error('Meeting busy'), { code: 'EBUSY' });
    return !!info;
  };
  const stillOurs = size => {
    if (!current()) return false;
    try {
      return matches(fs.lstatSync(tmp, { bigint: true }), size);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  const size = BigInt(Buffer.byteLength(data));
  let saved = false;
  try {
    if (!current()) return false;
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      opened = fs.fstatSync(fd, { bigint: true });
      if (!matches(opened, 0n) || !stillOurs(0n)) return false;
      fs.writeFileSync(fd, data);
      if (!matches(fs.fstatSync(fd, { bigint: true }), size)) return false;
    } finally {
      fs.closeSync(fd);
    }
    if (!stillOurs(size)) return false;
    fs.renameSync(tmp, file);
    saved = true;
  } finally {
    if (opened && !saved) {
      try {
        if (stillOurs()) fs.unlinkSync(tmp);
      } catch {
        // A replacement or an unreadable path is never ours to clean up.
      }
    }
  }
}

/** Write to a temp file, then rename, so readers never see half a file. */
function writeFileAtomic(file, data, mode = FILE_MODE, renameOptions) {
  userPath(file);
  if (renameOptions?.capture) return writeForCapture(file, data, mode, renameOptions.capture);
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

/** Append one JSON object as a line. Lines are small, so a single write keeps them whole. */
function appendJsonLine(file, value, capture) {
  userPath(file);
  if (capture) {
    const current = () => {
      const info = capture();
      return !!info && info !== READ_BUSY;
    };
    if (!current()) return false;
    const fd = fs.openSync(file, 'a', FILE_MODE);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!matchesFile(opened, fs.lstatSync(file, { bigint: true })) || !current()) return false;
      fs.appendFileSync(fd, `${JSON.stringify(value)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return;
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
  ensureDir,
  renameRetrying,
  sleepSync,
  writeFileAtomic,
  writeJson,
  appendLine,
  readJson,
  readJsonStrict,
  READ_BUSY,
  readInfo,
  withInfo,
  readText,
  appendJsonLine,
  readJsonLines,
};
