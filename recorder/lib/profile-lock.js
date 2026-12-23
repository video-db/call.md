'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// A published lock is always nonempty. In particular, a late cleanup can neither
// unlink a successor's unique child nor rmdir a successor's nonempty directory.
function clean(dir, child) {
  try {
    if (child) fs.unlinkSync(path.join(dir, child));
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

function reclaim(dir, probe) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    const files = fs.readdirSync(dir);
    if (!files.length) return clean(dir); // interrupted between unlink and rmdir
    const match = files.length === 1 && /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(files[0]);
    if (!match || Number(match[1]) > 0x7fffffff) return false;
    try {
      probe(Number(match[1]), 0);
    } catch (error) {
      return error.code === 'ESRCH' && clean(dir, files[0]);
    }
  } catch {
    // A sharing violation, an uncertain PID or a changed lock means contention.
  }
  return false;
}

function acquire(dir, probe = process.kill) {
  const child = process.pid + '-' + randomUUID();
  const staging = dir + '.' + child;
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(staging, child), '', { flag: 'wx', mode: 0o600 });
    // Check an existing holder independently of rename errors. On Windows
    // MoveFileEx can fail even when the destination is an empty directory.
    if (fs.lstatSync(dir, { throwIfNoEntry: false }) && !reclaim(dir, probe)) return null;
    try {
      fs.renameSync(staging, dir);
      return () => clean(dir, child);
    } catch {
      return null;
    }
  } finally {
    clean(staging, child);
  }
}

module.exports = { acquire };
