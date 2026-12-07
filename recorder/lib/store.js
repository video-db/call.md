'use strict';

/** Small file helpers: atomic JSON writes, owner-only modes, append-only JSONL. */

const fs = require('fs');
const path = require('path');

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

/** Write to a temp file, then rename, so readers never see half a file. */
function writeFileAtomic(file, data, mode = FILE_MODE) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // keep the original error
    }
    throw error;
  }
  try {
    fs.chmodSync(file, mode);
  } catch {
    // Windows ACLs do not map onto POSIX modes
  }
}

function writeJson(file, value, mode = FILE_MODE) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readText(file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

/** Append one JSON object as a line. Lines are small, so a single write keeps them whole. */
function appendJsonLine(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: FILE_MODE });
}

/** Parse a JSONL file, skipping blank or half-written lines. */
function readJsonLines(file) {
  const out = [];
  for (const line of readText(file).split('\n')) {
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
  ensureDir,
  writeFileAtomic,
  writeJson,
  readJson,
  readText,
  appendJsonLine,
  readJsonLines,
};
