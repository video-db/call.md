'use strict';

/**
 * The recording claim: a file in a live call's folder that says who records it. While its owner is
 * alive no other profile may finish, change or delete the call, so live events need no lock.
 */

const fs = require('node:fs');
const path = require('node:path');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const store = require('./store');
const drive = require('./drive');
const { realPath, absent, missingFor, readText, identify } = require('./file-id');
const lock = require('./meeting-lock');
const { token, stat, fail } = lock;

const file = c => path.join(c.dir, Gate.RECORDING);

/** The claim's text, or null when there really is none. Throws while it is held: then somebody may be recording. */
function read(c) {
  const s = stat(file(c));
  if (s && !s.isFile()) fail();
  return readText(file(c));
}

/** What the claim says, or null when it was read and is damaged: cut short by a power cut, or not a claim. */
function parse(text) {
  try {
    const made = JSON.parse(text);
    return made && typeof made === 'object' && typeof made.owner === 'string' && lock.parse(made.owner) ? made : null;
  } catch { return null; }
}

/**
 * The claim comes before the record, so a call that says it is recording has one. The capture runs by now and this is the main
 * thread, so nothing is waited for here: a Mute pressed now would wait too. onDrive waits for it all in the background.
 */
function begin(c, info) {
  c.claim = JSON.stringify({ owner: token(), source: c.source, id: c.id, started: info.started_at, session: info.capture_session_id });
  write(c, c.claim, false);
  Info.publish(c, path.join(c.dir, 'info.json'), null, info, false, true);
  return c.claim;
}

/**
 * Waits until the drive has what the call's folder began with: the claim, the log, the record, their names and the new folder.
 * Without the record no launch takes the call for one. Nothing stands still meanwhile, neither the main thread nor the log's,
 * and no lock is held. call: as the log has it. Throws when a wait fails, and when the folder is another one than the call's.
 */
async function onDrive({ dir, root, who }) {
  const steady = drive.verdict(root)?.steady === true;
  const wait = async (at, folder) => {
    const handle = await fs.promises.open(at, !folder && process.platform === 'win32' ? 'r+' : 'r');
    try { await handle.sync(); }
    catch (error) { if (!folder || !Gate.noFolderWait(error)) throw error; }
    finally { await handle.close(); }
  };
  for (const name of [Gate.RECORDING, 'events.jsonl', 'info.json']) await wait(path.join(dir, name));
  if (steady && process.platform !== 'win32') for (const at of [dir, root]) await wait(at, true); // as settle does
  if (steady && identify(await fs.promises.lstat(dir, { bigint: true })) !== who.source) fail('ESTALE');
}

/** The record again, after it was lost: with everything it needs on the drive. */
function record(c, info) {
  Info.publish(c, path.join(c.dir, 'info.json'), null, info);
  Gate.settle(c);
  Gate.settle(c, c.root);
}

/**
 * While this process records the call: when either the claim or the record is really gone and the other one
 * is this call's, the lost one is written again from memory. Throws in every other case. The call's folder
 * is never made again, and a call that is being deleted gets nothing.
 */
function mend({ id, who, claim }, info) {
  Gate.withRepair(id, c => {
    const file = path.join(c.dir, 'info.json'), lost = read(c) === null;
    if (lost === absent(file)) fail();
    if (lost) {
      if (Gate.compare(id, who, Info.read(file)) !== 'same') fail();
      return write(c, claim);
    }
    c.claim = claim;
    c.fresh = true; // the claim alone says whose folder it is
    record(c, info);
  }, who);
}

/** Whole or not at all, where the drive can rename a file. The folder was just made, so nothing is in the way. */
function write(c, claim, flush = true) {
  const options = { mode: 0o600, flag: 'wx', flush };
  const temp = Gate.tempName(c, c.dir);
  try {
    fs.writeFileSync(temp, claim, options);
    fs.renameSync(temp, file(c));
  } catch {
    try { fs.unlinkSync(temp); } catch { /* swept with the call's other leftovers */ }
    if (stat(file(c))) return verify(c, claim);
    fs.writeFileSync(file(c), claim, options);
  }
}

function verify(c, claim) {
  if (!claim || read(c) !== claim) fail('ESTALE');
}

/** The call's record, just checked, says that it is over: nobody records in this folder, whatever a claim says that is still there. */
function clear(c, info) {
  if (info.status !== 'recording' && stat(file(c))) fs.unlinkSync(file(c));
}

// Up to 2.2.0 a recording had no claim, but the app wrote which call it was recording into
// current.json of its own data folder, and only one app runs per data folder. So a call named there
// when this app starts is this profile's own, and nobody records it any more. That file is cleared at
// every start: what it said is kept beside it until the call is finished.
let proofFile = null;
const PROOFS = 20;
const useProofs = dataDir => { proofFile = path.join(dataDir, 'left-recording.json'); };
/** Throws while the file is held: an unread proof is not a missing one. */
function proofs() {
  const text = proofFile && readText(proofFile);
  try {
    const calls = JSON.parse(text || 'null')?.calls;
    return Array.isArray(calls) ? calls.filter(p => p && typeof p === 'object') : [];
  } catch { return []; }
}

/**
 * At start, after the app's instance lock and before current.json is cleared. Needs useProofs. Throws when
 * current.json can't be read or the proof can't be saved: current.json must then stay as it is.
 */
function keepProof(currentFile) {
  let made = null;
  try { made = JSON.parse(readText(currentFile) || 'null'); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  if (![made?.meeting_id, made?.dir, made?.started_at].every(value => value && typeof value === 'string')) return false;
  const { meeting_id, dir, started_at } = made;
  store.writeJson(proofFile, { calls: [...proofs().filter(p => p.meeting_id !== meeting_id), { meeting_id, dir, started_at }].slice(-PROOFS) });
  return true;
}

function proved(c, info) {
  return proofs().some(p => {
    if (p.meeting_id !== c.id || !info.started_at || p.started_at !== info.started_at || typeof p.dir !== 'string') return false;
    try { return realPath(p.dir) === realPath(c.dir); } catch { return false; }
  });
}

/** The call is finished: what current.json said about it isn't needed any more. */
function dropProof(id) {
  try {
    const calls = proofs();
    if (calls.some(p => p.meeting_id === id)) store.writeJson(proofFile, { calls: calls.filter(p => p.meeting_id !== id) });
  } catch { /* harmless: it only counts for a call that says it is recording */ }
}

// Without that proof (another profile or computer, or an unreadable current.json) the call may be
// recorded by an app that still runs. Its log grows every few minutes, so it has to rest this long.
const REST_MS = 4 * 60 * 60 * 1000;

/**
 * How long until nothing of the call has changed for that time. A file that can't be looked at has just
 * changed, and a log that isn't there counts from when that was first seen.
 */
function restLeft(c, now = Date.now()) {
  const changed = ['events.jsonl', 'info.json', Gate.RECORDING].map(name => {
    const at = path.join(c.dir, name), s = stat(at);
    if (s) return Number(s.mtimeMs);
    const missing = missingFor(at);
    if (missing && name === Gate.RECORDING) return 0; // up to 2.2.0 there was none
    return now - (missing?.ms ?? 0);
  });
  return Math.max(...changed) + REST_MS - now;
}

/**
 * Whether nobody records this call any more, with the claim that is left (null: there is none). Otherwise
 * again says when to ask next, for a call without a whole claim of its own: it only has to rest.
 */
function leftBehind(c, info) {
  const claim = read(c);
  const made = claim && parse(claim);
  if (made?.id === c.id && Gate.compare(c.id, made, info) !== 'another') return { over: lock.abandoned(made.owner), claim };
  if (info.status !== 'recording' || proved(c, info)) return { over: true, claim };
  const again = restLeft(c);
  return again > 0 ? { over: false, claim, again } : { over: true, claim };
}

/** Who holds the claim, for a look-up before the lock is taken. */
function ownerOf(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, Gate.RECORDING), 'utf8')).owner; } catch { return null; }
}

module.exports = { begin, onDrive, mend, verify, clear, leftBehind, useProofs, keepProof, dropProof, ownerOf, read };
