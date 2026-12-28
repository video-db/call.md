'use strict';

const path = require('node:path');
const store = require('./store');
const P = require('./paths');
const { witness } = require('./meeting-info');

// A meeting name can be reused, so late work asks before every write whether its folder still holds the call it was
// made for. The call's own record says so. It is compared with itself, never with the folder's name: a person can
// rename that. File numbers can't say it: FAT32, exFAT and some network drives give a folder none, or another one
// while it stays the same folder.
function identity(info) {
  const session = info?.capture_session_id;
  if (!info || (session != null && (typeof session !== 'string' || !session))) return null;
  if (!session && !Number.isFinite(Date.parse(info.started_at))) return null;
  return JSON.stringify({ meeting: info.meeting_id, session, start: info.started_at });
}

function pinWriting(rec, id, known) {
  const dir = P.meetingDir(rec.d.dataDir, id);
  const file = path.join(dir, 'info.json');
  let capture, source, ended = false; // source: the folder's number then, for a record in which something is missing
  // Said once for this work, never with the call's title. A call being deleted ends its work on purpose.
  const end = reason => {
    if (!ended && !rec.deletes?.state(id)) rec.log?.('warn', 'work on a call ended early', { reason });
    ended = true;
    return null;
  };
  const why = info => !info ? 'its record is missing or cannot be read' : identity(info) ? 'another call is in its folder' : 'its record names no recording';

  try {
    const info = store.readInfo(file);
    // A call held by another program is still there: the first read that gets through (see read) fixes the capture.
    // Nothing of the folder is used before that.
    if (info !== store.READ_BUSY || known) {
      const from = info === store.READ_BUSY ? known : info;
      capture = identity(from);
      source = witness(from);
      if (!capture || (known && capture !== identity(known))) return end(why(from));
    }
  } catch (error) {
    return end(String(error.code || error.name));
  }

  function read() {
    if (rec.deletes?.state(id)) return null;
    if (P.meetingDir(rec.d.dataDir, id) !== dir) return end('the calls folder was changed');
    try {
      const info = store.readInfo(file);
      if (info === store.READ_BUSY) return info;
      const now = identity(info);
      if (capture === undefined) [capture, source] = [now, witness(info)];
      return now && capture === now ? info : end(why(info));
    } catch (error) {
      return store.TRANSIENT_IO.has(error.code) ? store.READ_BUSY : end(String(error.code || error.name));
    }
  }

  // Only another call's record, or none, ends the work. A busy read proves
  // neither, and every write checks read() again before it saves anything.
  const current = () => read() !== null;
  return { capture: () => capture, source: () => source, end, get key() { return dir + '\0' + capture; }, dir, file, read, current };
}

// Whether two pins are of the same call. One that is still waiting for its first read is told by its folder.
function sameWriting(a, b) {
  return a.dir === b.dir && (a.capture() === undefined || b.capture() === undefined || a.capture() === b.capture());
}

module.exports = { identity, pinWriting, sameWriting };
