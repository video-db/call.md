'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const P = require('./paths');

// A meeting name can be reused. The directory survives a title edit even though
// info.json itself is replaced, and a copied info.json cannot identify a folder.
function directory(dir) {
  const stat = fs.lstatSync(P.userPath(dir), { bigint: true });
  if (!stat.isDirectory() || !stat.ino) return null;
  return [fs.realpathSync.native(dir), stat.dev, stat.ino, stat.birthtimeNs].join('\0');
}

function identity(id, info) {
  if (!info || (info.meeting_id != null && info.meeting_id !== id)) return null;
  const session = info.capture_session_id;
  if (session != null && (typeof session !== 'string' || !session)) return null;
  if (!session && !Number.isFinite(Date.parse(info.started_at))) return null;
  return JSON.stringify({ session, start: info.started_at });
}

function pinWriting(rec, id, known) {
  const dir = P.meetingDir(rec.d.dataDir, id);
  const file = path.join(dir, 'info.json');
  let folder, capture;
  try {
    folder = store.retrying(() => directory(dir));
    if (!folder) return null;
    const info = store.readInfo(file);
    // A call held by another program is still there. Its folder is pinned now,
    // and the first read that gets through (see read) fixes the capture.
    if (info !== store.READ_BUSY || known) {
      capture = identity(id, info === store.READ_BUSY ? known : info);
      if (!capture || (known && capture !== identity(id, known))) return null;
    }
    if (store.retrying(() => directory(dir)) !== folder) return null;
  } catch {
    return null;
  }

  function read() {
    if (rec.deletes?.state(id) || P.meetingDir(rec.d.dataDir, id) !== dir) return null;
    try {
      if (directory(dir) !== folder) return null;
      const info = store.readInfo(file);
      if (directory(dir) !== folder) return null;
      if (info === store.READ_BUSY) return info;
      const now = identity(id, info);
      if (capture === undefined) capture = now;
      return now && capture === now ? info : null;
    } catch (error) {
      return store.TRANSIENT_IO.has(error.code) ? store.READ_BUSY : null;
    }
  }

  // Only a proven replacement or removal ends the work. A busy read proves
  // neither, and every write checks read() again before it saves anything.
  const current = () => read() !== null;
  return { folder, capture: () => capture, get key() { return folder + '\0' + capture; }, dir, file, read, current };
}

// Whether two pins are of the same call. One that is still waiting for its first read is told by its folder.
function sameWriting(a, b) {
  return a.folder === b.folder && (a.capture() === undefined || b.capture() === undefined || a.capture() === b.capture());
}

module.exports = { pinWriting, sameWriting };
