'use strict';

/**
 * A small cross-process lock: a lock file created with O_EXCL ('wx'), so only one process holds it at a time (two
 * Call.md processes, or Call.md and its MCP server, writing a call's summary versions). A lock left by a process that
 * died is taken over once it is older than STALE_MS. The lock file holds no data: removing it never loses anything.
 */

const fs = require('fs');
const { userPath } = require('./paths');

const STALE_MS = 30_000;

/** Runs fn while holding the lock at file; returns fn's value, or `busy` when another process holds it. */
function withLock(file, fn, { busy = null, now = Date.now, staleMs = STALE_MS } = {}) {
  const lock = userPath(file);
  let fd = null;
  for (let attempt = 0; attempt < 2 && fd === null; attempt++) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      let stale = false;
      try { stale = now() - fs.statSync(lock).mtimeMs > staleMs; } catch { stale = true; }
      if (!stale) return busy;
      try { fs.unlinkSync(lock); } catch { /* another process took it over first */ }
    }
  }
  if (fd === null) return busy;
  try {
    try { fs.writeSync(fd, `${process.pid} ${now()}\n`); } catch { /* the lock holds without its note */ }
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lock); } catch { /* gone already */ }
  }
}

module.exports = { withLock, STALE_MS };
