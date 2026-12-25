'use strict';

/**
 * Whether a recording's file has begun. The capture program says "recording" as soon as its capture runs, but it
 * opens the file at the first picture and keeps no sound before that; with a display that gives no picture nothing
 * is ever kept, and nothing says so until Stop. The one sign is its own folder of that recording:
 *   <local data>/videodb-recorder/recordings-v2/rooms/<room>/<recordingId>/
 * It holds relay.json from the start, and a "recording.*" file from the first picture on.
 *
 * Only names and times are read: nothing there is opened, changed or removed. A size says nothing (Windows can show 0 bytes
 * for a file that is open).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ID = /^[A-Za-z0-9_-]{1,160}$/;

/** Where the capture program keeps its recordings, or null when this computer's folder is not known. */
function recordingsRoot({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const base =
    platform === 'win32'
      ? env.LOCALAPPDATA || (home && path.join(home, 'AppData', 'Local'))
      : platform === 'darwin'
        ? home && path.join(home, 'Library', 'Application Support')
        : (env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : home && path.join(home, '.local', 'share'));
  return base ? path.join(base, 'videodb-recorder', 'recordings-v2', 'rooms') : null;
}

/**
 * 'begun', 'waiting' (its folder is there and holds no recording yet), or 'unknown': no id, no such folder, or a
 * folder that can't be read. Unknown is never a reason to touch a recording.
 */
async function recordingBegan(root, recordingId) {
  if (!root || typeof recordingId !== 'string' || !ID.test(recordingId)) return 'unknown';
  let rooms;
  try {
    rooms = await fs.promises.readdir(root);
  } catch {
    return 'unknown';
  }
  for (const room of rooms) {
    let names;
    try {
      names = await fs.promises.readdir(path.join(root, room, recordingId));
    } catch {
      continue; // another process's room, or one that can't be read: this recording may be in the next
    }
    if (names.some((name) => name.startsWith('recording.'))) return 'begun';
    return names.includes('relay.json') ? 'waiting' : 'unknown';
  }
  return 'unknown';
}

const STRAY_MS = 60_000; // a file this much older than its recording has no time to go by

/**
 * When the file of a recording that has begun was made (epoch ms), not before `from`. `to` when it can't be told: no
 * such file, or a disk that keeps no such time.
 */
async function recordingBeganAt(root, recordingId, { from, to }) {
  if (!root || typeof recordingId !== 'string' || !ID.test(recordingId)) return to;
  let at = to;
  for (const room of await fs.promises.readdir(root).catch(() => [])) {
    const dir = path.join(root, room, recordingId);
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      if (!name.startsWith('recording.')) continue;
      const made = await fs.promises.stat(path.join(dir, name)).then((s) => s.birthtimeMs, () => null);
      if (Number.isFinite(made) && made > from - STRAY_MS) at = Math.min(at, made);
    }
  }
  return Math.round(Math.max(from, at));
}

module.exports = { recordingsRoot, recordingBegan, recordingBeganAt };
