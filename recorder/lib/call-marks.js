'use strict';

/**
 * What a stopped call's log still has to get, kept outside its folder. A drive that is full or doesn't answer can keep the
 * last lines of a call in memory until Call.md closes. Without "ended" the next launch takes the call for one that was cut
 * off, and leaves out what was said after the last line in the log. So Stop and Quit write the call's marks and "ended" into
 * a small file in Call.md's own data folder, and `recover` adds the missing ones to the log first, marked as kept. That
 * brings back the lines VideoDB stored. Words from the recording stay out as after a crash (transcript.js unsureFrom).
 *
 * Kinds and times only: no word, no title and no folder name. The file is named by a digest of the capture session, and
 * says when the recording began and, as a digest too, in which folder it was at Stop. It has all marks of the call, not
 * only the waiting ones: "ended" says that the log is whole, and a power cut can take back lines that were written already.
 *
 * The room for it is taken when the recording starts, as the disk can be full at Stop. Whether that helps depends on the
 * file system: some need new room for every write. All or nothing: a file that is blank, damaged, from another recording or
 * of another folder counts as none, and so does one that doesn't go with the log.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { userPath } = require('./paths');
const { absent } = require('./file-id');
const store = require('./store');

const FOLDER = 'call-marks';
const ROOM = 16 * 1024; // about 250 marks. More are tried too, in a bigger file
const NAME = /^[0-9a-f]{64}\.json$/;
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

const folderOf = (dataDir) => userPath(path.join(dataDir, FOLDER));
/** session: the call's capture session. Without one there is no such file. */
const nameOf = (session) => (session && typeof session === 'string' ? hash(session) + '.json' : null);
const fileOf = (dataDir, session) => (nameOf(session) ? path.join(folderOf(dataDir), nameOf(session)) : null);

/** An event of the log as this file has it, or null for one that isn't a mark. */
function markOf(e) {
  if (e?.t === 'muted') return { ts: e.ts, t: e.t, src: e.src, muted: Boolean(e.muted) };
  return e?.t === 'paused' || e?.t === 'resumed' ? { ts: e.ts, t: e.t } : null;
}

/** Retried for a moment: another program can hold a file that was just made. */
async function patiently(run) {
  for (let left = 5; ; left -= 1) {
    try { return await run(); }
    catch (error) {
      if (!left || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function put(file, flag, text) {
  const handle = await patiently(() => fs.promises.open(file, flag, 0o600));
  try {
    const bytes = Buffer.from(text.padEnd(ROOM));
    for (let at = 0; at < bytes.length;) { // a disk that fills up can take a part of it without an error
      const { bytesWritten } = await handle.write(bytes, at, bytes.length - at, at);
      if (!bytesWritten) throw Object.assign(new Error('No room for the marks of the call'), { code: 'ENOSPC' });
      at += bytesWritten;
    }
    await handle.sync();
  } finally { await handle.close(); }
}

/** Record was pressed: the room for it. */
async function reserve(file) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await put(file, 'w', '');
}

/** ended: the event. marks: all of the call, as markOf gives them. id: the call's folder now. */
async function write(file, { info, id, marks, ended }) {
  const { ts, reason, duration_sec } = ended;
  const text = JSON.stringify({ v: 1, session: info.capture_session_id, started: info.started_at, folder: hash(id), marks, ended: { ts, reason, duration_sec } });
  const line = `${hash(text)} ${text}\n`;
  try { await put(file, 'r+', line); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await put(file, 'w', line);
  }
}

/** What a whole file says, or null. Throws only while it can't be read. */
function read(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (!store.TRANSIENT_IO.has(error.code)) return null; throw error; }
  const end = text.indexOf('\n'), body = text.slice(65, end);
  if (end < 0 || text.slice(0, 65) !== hash(body) + ' ') return null;
  const said = JSON.parse(body);
  return said.v === 1 && Array.isArray(said.marks) && Number.isFinite(said.ended?.ts) ? said : null;
}

const isOf = (said, info, id) => said.session === info.capture_session_id && said.started === info.started_at && said.folder === hash(id);

/**
 * The events that the log of a call without "ended" still has to get, "ended" last. Null when there is no such file for this
 * call and folder, or when its marks don't go on from the log's.
 */
function missing(dataDir, { id, info, events }) {
  const file = fileOf(dataDir, info.capture_session_id), said = file && read(file);
  if (!said || !isOf(said, info, id) || events.some((e) => e?.t === 'ended')) return null;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const had = events.map(markOf).filter(Boolean);
  if (had.length > said.marks.length || !had.every((mark, i) => same(mark, said.marks[i]))) return null;
  const { ts, reason, duration_sec } = said.ended;
  return [...said.marks.slice(had.length), { ts, t: 'ended', reason, duration_sec }].map((e) => ({ ...e, kept: true }));
}

/** The log is on the drive, also after a power cut: from then on its copy here isn't needed. */
async function flush(log) {
  const handle = await patiently(() => fs.promises.open(log, 'r+'));
  try { await handle.sync(); } finally { await handle.close(); }
}

/**
 * `recover` has finished the call. Its file goes once the log is on the drive, and never when the recording went on in
 * another folder. Never throws: what is left goes at a later launch (sweep).
 */
function drop(dataDir, id, info, log) {
  try {
    const file = fileOf(dataDir, info.capture_session_id), said = file && read(file);
    if (!file || (said && !isOf(said, info, id))) return;
    if (said) {
      const fd = fs.openSync(log, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    fs.rmSync(file, { force: true });
  } catch { /* later */ }
}

/** The live call is finished: log is null where nothing was kept. */
async function clear(file, log) {
  if (log) await flush(log);
  await fs.promises.rm(file, { force: true });
}

/** For a call that is being deleted. Returns once its file is gone, or there was none. Throws EBUSY while nobody can tell. */
function remove(dataDir, session) {
  const file = fileOf(dataDir, session);
  if (!file) return;
  try {
    if (absent(folderOf(dataDir))) return; // no recording was made with this version yet
    fs.rmSync(file, { force: true });
    if (!absent(file)) throw new Error('still there');
  } catch { throw Object.assign(new Error('The marks of the call could not be removed'), { code: 'EBUSY' }); }
}

/** The names of the files there are. */
function names(dataDir) {
  try { return fs.readdirSync(folderOf(dataDir)).filter((name) => NAME.test(name)); } catch { return []; }
}

/** At launch: the files of calls that are finished, or gone. logs: the log of each one that is there, by its file's name. */
async function sweep(dataDir, found, logs) {
  for (const name of found) {
    try { await clear(path.join(folderOf(dataDir), name), logs.get(name)); } catch { /* the next launch does it */ }
  }
}

module.exports = { ROOM, nameOf, fileOf, markOf, reserve, write, missing, clear, drop, remove, names, sweep };
