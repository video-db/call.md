'use strict';

/** Small file helpers: atomic JSON writes, owner-only modes, append-only JSONL. */

const fs = require('fs');
const path = require('path');
const { userPath, isMeetingId } = require('./paths');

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

/** Write to a temp file, then rename, so readers never see half a file. */
function writeFileAtomic(file, data, mode = FILE_MODE, renameOptions) {
  const dir = path.dirname(userPath(file));
  const id = path.basename(dir);
  if (isMeetingId(id) && path.basename(file) !== 'info.json') {
    const gate = require('./meeting-guard');
    return gate.withMutation(id, c => {
      if (gate.fingerprint(dir) !== c.source) throw Object.assign(new Error('Meeting changed'), { code: 'ESTALE' });
      gate.replace(c, file, data, () => gate.check(c));
    });
  }
  ensureDir(dir);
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
  if (renameOptions?.meeting) return require('./meeting-info').commit(file, value, renameOptions.meeting);
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode, renameOptions);
}

// A temporarily unreadable meeting is different from a missing or invalid one.
const READ_BUSY = Symbol('read busy');
const TRANSIENT_IO = new Set([...TRANSIENT, 'EINTR', 'EMFILE', 'ENFILE', 'EIO', 'ENOMEM', 'ESTALE', 'ETIMEDOUT']);

function commitInfo(file, value, options = {}) {
  return module.exports.writeJson(file, value, FILE_MODE, { tries: 1, meeting: options });
}

function readJsonStrict(file) {
  if (path.basename(file) === 'info.json') return require('./meeting-info').read(userPath(file));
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

function readText(file, fallback = '') {
  try {
    return fs.readFileSync(userPath(file), 'utf8');
  } catch {
    return fallback;
  }
}

/** Append one JSON object as a line. Lines are small, so a single write keeps them whole. */
function appendJsonLine(file, value) {
  userPath(file);
  const dir = path.dirname(file);
  const id = path.basename(dir);
  const append = () => fs.appendFileSync(userPath(file), `${JSON.stringify(value)}\n`, { mode: FILE_MODE });
  if (isMeetingId(id)) {
    const gate = require('./meeting-guard');
    return gate.withMutation(id, append, gate.fingerprint(dir));
  }
  ensureDir(dir);
  append();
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
  commitInfo,
  readJson,
  readJsonStrict,
  READ_BUSY,
  readInfo,
  withInfo,
  readText,
  appendJsonLine,
  readJsonLines,
};
