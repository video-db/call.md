'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const P = require('./paths');
const drive = require('./drive');

// A meeting name can be reused. The directory survives a title edit even though
// info.json itself is replaced, and a copied info.json cannot identify a folder.
// Its number can, but only while the drive is proved to keep numbers (drive.js).
// number is null everywhere else, and there the record alone says whose folder it is.
function directory(dir) {
  const stat = fs.lstatSync(P.userPath(dir), { bigint: true });
  if (!stat.isDirectory()) return null;
  const proof = drive.steady(path.dirname(dir));
  return { proof, number: proof && [fs.realpathSync.native(dir), stat.dev, stat.ino, stat.birthtimeNs].join('\0') };
}

/** Whether another folder is proved to be in the place of this one. A number says so only under the proof it was taken with. */
function replaced(was, now) {
  return !now || Boolean(was.proof && was.proof === now.proof && was.number !== now.number);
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
    drive.prove(path.dirname(dir));
    folder = store.retrying(() => directory(dir));
    if (!folder) return null;
    const info = store.readInfo(file);
    // A call held by another program is still there. Its folder is pinned now,
    // and the first read that gets through (see read) fixes the capture.
    if (info !== store.READ_BUSY || known) {
      capture = identity(id, info === store.READ_BUSY ? known : info);
      if (!capture || (known && capture !== identity(id, known))) return null;
    }
    if (replaced(folder, store.retrying(() => directory(dir)))) return null;
  } catch {
    return null;
  }

  function read() {
    if (rec.deletes?.state(id) || P.meetingDir(rec.d.dataDir, id) !== dir) return null;
    try {
      if (replaced(folder, directory(dir))) return null;
      const info = store.readInfo(file);
      if (replaced(folder, directory(dir))) return null;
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
  return { folder, capture: () => capture, get key() { return [dir, folder.number, capture].join('\0'); }, dir, file, read, current };
}

// Whether two pins are of the same call. One that is still waiting for its first read is told by its folder.
function sameWriting(a, b) {
  return a.dir === b.dir && !replaced(a.folder, b.folder) && (a.capture() === undefined || b.capture() === undefined || a.capture() === b.capture());
}

module.exports = { pinWriting, sameWriting };
