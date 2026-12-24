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
const { sameRecorded } = require('./file-id');
const { token, abandoned, stat, fail } = require('./meeting-lock');

function read(c) {
  const file = path.join(c.dir, Gate.RECORDING);
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1n) fail();
  return fs.readFileSync(file, 'utf8');
}

/** The claim comes before the record, so a call that says it is recording has one. */
function begin(c, info) {
  const claim = JSON.stringify({ owner: token(), source: c.source, id: c.id, started: info.started_at, session: info.capture_session_id });
  fs.writeFileSync(path.join(c.dir, Gate.RECORDING), claim, { mode: 0o600, flag: 'wx', flush: true });
  Info.publish(c, path.join(c.dir, 'info.json'), null, info, () => verify(c, claim));
  return claim;
}

function verify(c, claim) {
  if (!claim || read(c) !== claim) fail('ESTALE');
}

function release(c, claim) {
  verify(c, claim);
  fs.unlinkSync(path.join(c.dir, Gate.RECORDING));
}

// Up to 2.2.0 a recording had no claim, but the app wrote which call it was recording into
// current.json of its own data folder, and only one app runs per data folder. So a call named there
// when this app starts is this profile's own, and nobody records it any more. That file is cleared at
// every start: what it said is kept beside it until the call is finished.
let proofFile = null;
const PROOFS = 20;
const useProofs = dataDir => { proofFile = path.join(dataDir, 'left-recording.json'); };
function proofs() {
  const calls = proofFile && store.readJson(proofFile, null)?.calls;
  return Array.isArray(calls) ? calls : [];
}

/** At start, after the app's instance lock and before current.json is cleared. Needs useProofs. */
function keepProof(currentFile) {
  const made = store.readJson(currentFile, null);
  if (![made?.meeting_id, made?.dir, made?.started_at].every(value => value && typeof value === 'string')) return false;
  const { meeting_id, dir, started_at } = made;
  store.writeJson(proofFile, { calls: [...proofs().filter(p => p?.meeting_id !== meeting_id), { meeting_id, dir, started_at }].slice(-PROOFS) });
  return true;
}

function proved(c, info) {
  return proofs().some(p => {
    if (p?.meeting_id !== c.id || !info.started_at || p.started_at !== info.started_at || typeof p.dir !== 'string') return false;
    try { return fs.realpathSync.native(p.dir) === fs.realpathSync.native(c.dir); } catch { return false; }
  });
}

/** The call is finished: what current.json said about it isn't needed any more. */
function dropProof(id) {
  const calls = proofs();
  if (!calls.some(p => p?.meeting_id === id)) return;
  try { store.writeJson(proofFile, { calls: calls.filter(p => p?.meeting_id !== id) }); }
  catch { /* harmless: it only counts for a call that says it is recording */ }
}

// Without that proof (another profile or computer, or an unreadable current.json) the call may be
// recorded by an app that still runs. Its log grows every few minutes, so it has to rest this long.
const REST_MS = 4 * 60 * 60 * 1000;

/** How long until a call without a claim has rested. */
function restLeft(c, now = Date.now()) {
  const last = [path.join(c.dir, 'events.jsonl'), path.join(c.dir, 'info.json')].map(file => Number(stat(file)?.mtimeMs ?? 0));
  return Math.max(...last) + REST_MS - now;
}

/** The claim (null: none was ever made) when nobody records this call any more, or undefined while somebody may. */
function leftBehind(c, info) {
  const claim = read(c);
  if (claim === null) return info.status !== 'recording' || proved(c, info) || restLeft(c) <= 0 ? null : undefined;
  let made;
  try { made = JSON.parse(claim); } catch { return undefined; }
  const ours = sameRecorded(made?.source, c.source) && made.id === c.id && made.started === info.started_at && made.session === info.capture_session_id;
  return ours && abandoned(made.owner) ? claim : undefined;
}

/** Who holds the claim, for a look-up before the lock is taken. */
function ownerOf(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, Gate.RECORDING), 'utf8')).owner; } catch { return null; }
}

module.exports = { begin, verify, release, leftBehind, restLeft, useProofs, keepProof, dropProof, ownerOf, read };
