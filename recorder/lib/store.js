'use strict';

/** Small file helpers: atomic JSON writes, owner-only modes, append-only JSONL. */

const fs = require('fs');
const path = require('path');
const { userPath, isMeetingId, readCallFile } = require('./paths');

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

// Once a recording owns a directory, a delayed writer cannot allocate it.
const reserved = new Set();
function reserve(dir, held) {
  if (held) reserved.add(dir);
  else reserved.delete(dir);
}

function ensureDir(dir, existing = false) {
  if (reserved.has(dir) || path.basename(dir).startsWith('.callmd-deleting-')) throw new Error('Call unavailable');
  if (existing && isMeetingId(path.basename(dir))) {
    if (!fs.lstatSync(userPath(dir)).isDirectory()) throw new Error('Call unavailable');
    return;
  }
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

/** Write to a temp file, then rename, so readers never see half a file. */
function writeFileAtomic(file, data, mode = FILE_MODE, renameOptions) {
  userPath(file);
  ensureDir(path.dirname(file), renameOptions?.existing);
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
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode, renameOptions);
}

// A temporarily unreadable meeting is different from a missing or invalid one.
const READ_BUSY = Symbol('read busy');
const TRANSIENT_IO = new Set([...TRANSIENT, 'EINTR', 'EMFILE', 'ENFILE', 'EIO', 'ENOMEM', 'ESTALE', 'ETIMEDOUT']);

function readContents(file) {
  const parent = path.basename(path.dirname(file));
  return isMeetingId(parent) || parent.startsWith('.callmd-deleting-') || parent === 'media'
    ? readCallFile(file) : fs.readFileSync(userPath(file), 'utf8');
}

function readJsonStrict(file) {
  return JSON.parse(readContents(file));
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

function readIndex(file) {
  try {
    const s = fs.lstatSync(userPath(file));
    if (!s.isFile() || s.nlink !== 1) throw new Error('Invalid meeting index');
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

function readText(file, fallback = '') {
  try {
    return readContents(file);
  } catch {
    return fallback;
  }
}

/** Append one JSON object as a line. Lines are small, so a single write keeps them whole. */
function appendJsonLine(file, value, existing = false) {
  userPath(file);
  ensureDir(path.dirname(file), existing);
  fs.appendFileSync(userPath(file), `${JSON.stringify(value)}\n`, { mode: FILE_MODE });
}

/** Parse a JSONL file, skipping blank or half-written lines. */
function readJsonLines(file, { strict = false } = {}) {
  let text;
  try {
    text = readContents(file);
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

module.exports = {
  FILE_MODE,
  DIR_MODE,
  TRANSIENT,
  TRANSIENT_IO,
  ensureDir,
  reserve,
  readIndex,
  renameRetrying,
  sleepSync,
  writeFileAtomic,
  writeJson,
  readJson,
  readJsonStrict,
  READ_BUSY,
  readInfo,
  withInfo,
  readText,
  appendJsonLine,
  readJsonLines,
};

// Recorder writers may still create profile directories. Only goLive can
// allocate a meeting, even when a callback returns after journal clearance.
module.exports.recorder = Object.assign(Object.create(module.exports), {
  writeFileAtomic: (file, data, mode, options) => module.exports.writeFileAtomic(file, data, mode, { ...options, existing: true }),
  writeJson: (file, data, mode, options) => module.exports.writeJson(file, data, mode, { ...options, existing: true }),
  appendJsonLine: (file, value) => module.exports.appendJsonLine(file, value, true),
});
