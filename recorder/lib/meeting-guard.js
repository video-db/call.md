'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const P = require('./paths');
const store = require('./store');
const lock = require('./meeting-lock');
const drive = require('./drive');
const { realPath, isOrdinary, withoutCompanions, absent, missingFor, readText, identify } = require('./file-id');
const { stat, stamp, fingerprint, fail } = lock;
const MARKER = '.callmd-deleting';
const RECORDING = '.callmd-recording';
const digest = id => P.profileId(id.normalize('NFC').toLowerCase());
const LIST_LOCK = '.callmd-index.lock';
const active = new Map();
const refused = new Set(); // calls a stuck thread may still be writing: nobody in this launch may

function paths(id) {
  if (!P.isMeetingId(id)) fail('EINVAL');
  const root = realPath(P.userPath(P.meetingsRoot()));
  const dir = path.join(root, id);
  const key = digest(id);
  return { id, root, dir, key, tombstone: path.join(root, '.callmd-deleting-' + key), marker: path.join(dir, MARKER) };
}

function locks(c) {
  return { gate: path.join(c.root, '.callmd-lock-' + c.key), rootLock: path.join(c.root, LIST_LOCK) };
}

/**
 * Before a command, outside every lock: asks the system about whoever holds this call or the list.
 * A holder that can't be looked at now is one nobody asked about, and that counts as alive.
 */
async function investigate(id) {
  const holders = [];
  try {
    const c = paths(id);
    const { gate, rootLock } = locks(c);
    holders.push(lock.holderOf(gate), lock.holderOf(rootLock));
    for (const { dir } of stages(c)) {
      try { holders.push(JSON.parse(fs.readFileSync(path.join(dir, 'control'), 'utf8')).owner); } catch { /* swept by who can read it */ }
    }
  } catch { /* no calls folder yet, or it can't be listed now */ }
  await Promise.all(holders.filter(Boolean).map(lock.investigate));
}

/** Whether another process that hasn't exited holds the list of calls. */
function listHeldElsewhere() {
  try { return lock.heldElsewhere(path.join(realPath(P.userPath(P.meetingsRoot())), LIST_LOCK)); }
  catch { return false; } // no calls folder
}

const GONE_MS = 1000;
/**
 * Whether the call is really gone: the calls folder lists index.md and not the call, at two looks at least
 * a second apart. False whenever that can't be told, so work on a call is only dropped on this answer.
 */
function gone(id) {
  try {
    const c = paths(id);
    return !absent(path.join(c.root, 'index.md')) && missingFor(c.dir)?.ms >= GONE_MS;
  } catch { return false; }
}

/** The identity of a call's folder now, for a caller that has none. */
function look(id) { return fingerprint(paths(id).dir); }

/** Whether the call is being deleted, or was moved away for that. For who would only be told that it is held. */
function deleted(id) {
  try {
    const c = paths(id);
    return Boolean(stat(c.tombstone) || stat(c.marker));
  } catch { return false; }
}

/** Throws while the call is being deleted. For the few writes that don't come through the check below. */
function notDeleting(id) {
  let c;
  try { c = paths(id); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; } // no calls folder yet
  if (stat(c.tombstone) || stat(c.marker)) fail();
}

function tombstonePath(id) { return paths(id).tombstone; }

/** What a record says about which recording it is. An empty value is a missing one. */
const given = value => typeof value === 'string' && value ? value : null;
const whoIs = info => ({ session: given(info.capture_session_id), started: given(info.started_at) });
/**
 * Whether a record is the one of this recording: 'same', 'another', or how much is missing to say so: 'one' or 'both'.
 * who.called: the name in the record the caller read. A person can rename a folder, and its record then still has the old
 * name. Only for work that goes on with what it read there. Without it the record has to name its folder.
 */
function compare(id, who, info) {
  const now = whoIs(info), named = info.meeting_id ?? null;
  if ((named !== null && named !== id && named !== who.called) || now.session !== given(who.session) || now.started !== given(who.started)) return 'another';
  if (!now.session && !now.started) return 'both';
  return now.session && now.started && named !== null ? 'same' : 'one';
}

/**
 * The one check that this folder still holds the call, right before every write into it. The call's own
 * record decides. The folder's number only backs up a record in which something is missing, and only where
 * numbers mean something. While a call is recorded or finished its claim is the second proof.
 * Throws EANOTHER for another call, EDAMAGED for a record that names no recording, and in every other
 * case, where it can't tell now, something to try again.
 */
function check(c) {
  if (stat(c.tombstone) || stat(c.marker)) fail();
  const now = fingerprint(c.dir);
  if (c.deleting) return now === c.source || fail('ESTALE');
  const claimed = () => readText(path.join(c.dir, RECORDING)) === c.claim || fail();
  if (c.fresh) return !c.claim || claimed(); // it has no record yet
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(c.dir, 'info.json'), 'utf8')); }
  catch (error) {
    // The record is there and only held. A page's reply can't wait for it: a Quit would lose the reply.
    if (c.who.reply && error.code && error.code !== 'ENOENT') return !c.steady || now === c.who.source || fail();
    if (error.syscall) throw error;
  }
  if (!info || typeof info !== 'object') fail();
  const is = compare(c.id, c.who, info);
  if (is === 'another') fail(drive.verdict(c.root) ? 'EANOTHER' : 'EBUSY'); // another drive may be in its place
  if ((c.claim && info.status === 'recording' && claimed()) || is === 'same' || c.who.person) return true;
  if (is === 'both') fail('EDAMAGED');
  return (drive.verdict(c.root)?.steady && now === c.who.source) || fail();
}

function sync(action, c) {
  if (action.constructor?.name === 'AsyncFunction') fail('EINVAL');
  const value = action(c);
  if (value && typeof value.then === 'function') fail('EINVAL');
  return value;
}

/**
 * Runs an action under the call's lock, and the list's when index is set.
 * who: which call the caller means, { source, session, started }. session and started are null when its
 * record has none. claim: the recording claim, for a call this process records or finishes. person: the
 * person asked for this themselves, as with a rename. reply: what a page's request got back. It names the
 * call, the account and the request itself, so in another call's folder it counts for nothing.
 */
function enter(id, action, { index = false, create = false, who = null, deleting = false } = {}) {
  if (active.size || refused.has(digest(id))) fail();
  if (create) fs.mkdirSync(P.userPath(P.meetingsRoot()), { recursive: true, mode: 0o700 });
  const c = { ...paths(id), who, claim: who?.claim, deleting };
  c.steady = drive.verdict(c.root)?.steady === true;
  const { gate, rootLock } = locks(c);
  // Clear abandoned holders before either lock. Never wait for a second lock.
  if (index) lock.prepare(rootLock);
  lock.prepare(gate);
  let release, releaseRoot;
  c.releaseIndex = () => { releaseRoot?.(); releaseRoot = null; };
  try {
    if (index) releaseRoot = lock.acquire(rootLock);
    release = lock.acquire(gate);
    c.source = missingFor(c.dir) ? null : fingerprint(c.dir);
    c.target = absent(c.tombstone) ? null : fingerprint(c.tombstone);
    c.indexHeld = () => Boolean(releaseRoot);
    active.set(c.key, c);
    return sync(action, c);
  } finally {
    active.delete(c.key);
    release?.();
    c.releaseIndex();
  }
}

function named(who) {
  if (!who || who.session === undefined || who.started === undefined) fail('EINVAL');
  return who;
}
/** Delete recognises a folder it moved by its number, so it is refused where numbers mean nothing. */
function withDelete(id, action, { index = false } = {}) {
  return enter(id, c => {
    if (!c.steady) fail('ENOTSUP');
    return sync(action, c);
  }, { index, deleting: true });
}
function withIndex(id, action, who) {
  return enter(id, c => { check(c); return sync(action, c); }, { index: true, who: named(who) });
}
function withMutation(id, action, who) {
  return enter(id, c => { check(c); return sync(action, c); }, { who: named(who) });
}
/** For the call this process is recording: writes back what went missing in its folder. The folder has to be there. */
function withRepair(id, action, who) {
  return enter(id, c => {
    if (!c.source || c.target || stat(c.marker)) fail();
    return sync(action, c);
  }, { who: named(who) });
}

function claimNew(id, action, reserved) {
  return enter(id, c => {
    if (c.source || c.target || reserved?.(id) || stages(c).length) fail('EEXIST');
    fs.mkdirSync(c.dir, { mode: 0o700 });
    c.source = fingerprint(c.dir);
    c.fresh = true;
    return sync(action, c);
  }, { create: true });
}

/** A thread that was stopped has exited: clears the gate, list lock and stages it left for this call. */
function clearThread(id, thread) {
  lock.threadEnded(thread);
  refuse(id, false);
  enter(id, c => { if (c.source || c.target) sweepStages(id); }, { index: true });
}

/** While a stuck thread may still hold a call, this launch writes nothing into it. */
function refuse(id, on = true) {
  if (on) refused.add(digest(id));
  else refused.delete(digest(id));
}

function hasReservations(dir, info) {
  return fs.readdirSync(dir).some(name => name === RECORDING || /^\.(page|clip)-.*\.lock$/i.test(name)) ||
    [info?.direct_clip_attempts, info?.label_attempts].some(attempts => attempts != null &&
      (typeof attempts !== 'object' || Array.isArray(attempts) || Object.keys(attempts).length > 0));
}

function privateStat(file, directory) {
  const s = stat(file);
  if (!s || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n) ||
      (process.platform !== 'win32' && (s.uid !== BigInt(process.getuid()) || (s.mode & 0o077n)))) fail();
  return stamp(s);
}

/** Throws when the file made for a save is gone from its name, or another one took it. */
function own(file, saved) {
  const s = stat(file);
  if (!s || stamp(s) !== saved) throw store.notOurs(file);
  if (privateStat(file, false) !== saved) fail();
}

const numberOf = identity => identity.split(':', 2).join(':');
/**
 * Whether the file that was just moved to this name is the one that was saved. Its text is compared too. Without the
 * creation time: Windows gives a file the one of another file that had the name up to 15 seconds before.
 */
function arrived(file, saved) { return numberOf(privateStat(file, false)) === numberOf(saved); }

/** Whether the drive says that it can't wait for a folder. Every other error is a failed wait. */
const noFolderWait = error => ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code);
/** Waits until the drive has the folder's names. Where a drive can't do that for a folder, there is nothing to wait for. */
function flush(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); }
  catch (error) { if (!noFolderWait(error)) throw error; }
  finally { fs.closeSync(fd); }
}
/**
 * One wait for all files that were moved into the call's folder (or the calls folder) so far. It comes before anything is
 * deleted or marked as done because they are saved, also when an earlier try has saved them: a power cut could keep the mark
 * and lose the file. When it fails, the step has failed, and is tried again. Not where folders have no steady numbers: such
 * a drive may refuse it, and no folder has ever been waited for there.
 */
function settle(c, dir = c.dir) {
  if (active.get(c.key) !== c) fail();
  if (c.steady) flush(dir);
}

function move(dir, to, expected, soon) {
  if (stat(to) || fingerprint(dir) !== expected) fail();
  try { fs.renameSync(dir, to); }
  catch (error) { if (stat(dir) || !stat(to)) throw error; }
  if (stat(dir) || fingerprint(to) !== expected) fail();
  if (!soon) flush(path.dirname(to));
}

function stages(c) {
  return fs.readdirSync(c.root).filter(name => name.startsWith('.callmd-stage-' + c.key + '-'))
    .map(name => ({ name, root: c.root, dir: path.join(c.root, name) }));
}

/** Which of these calls have an unfinished save left beside the calls, for the sweep at launch. */
function leftovers(ids) {
  const root = realPath(P.userPath(P.meetingsRoot()));
  const names = fs.readdirSync(root).filter(name => /^\.callmd-(stage|init|retired|save)-/.test(name));
  return names.length ? ids.filter(id => names.some(name => name.split('-')[2] === digest(id))) : [];
}

const finished = new Set();
const files = names => withoutCompanions(names).filter(name => name !== 'payload' && name !== 'control');
/** Removes a save's folder. folder, control: their identities a moment ago, so one that was swapped in is left alone. */
function retire(c, dir, { owner, nonce }, folder, control, soon) {
  if (fingerprint(dir) !== folder || identify(stat(path.join(dir, 'control'))) !== control || files(fs.readdirSync(dir)).length) fail();
  const payload = path.join(dir, 'payload'), saved = stat(payload);
  if (saved && !isOrdinary(saved)) fail();
  if (saved) fs.unlinkSync(payload);
  const retired = path.join(path.dirname(dir), '.callmd-retired-' + c.key + '-' + nonce);
  unremoved.add(retired); // also when the move reports an error it didn't have
  move(dir, retired, folder, soon);
  clear(retired);
  finished.delete(owner);
}

const unremoved = new Set(); // folders this launch made for a save and couldn't remove yet
/** Removes a folder this process made, with the two files it can have put there. */
function clear(dir) {
  unremoved.add(dir);
  for (const name of ['payload', 'control']) fs.rmSync(path.join(dir, name), { force: true });
  try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  unremoved.delete(dir);
}

/** The record of an unfinished save, or null when it is damaged. Throws while it is held. */
function bindingOf(c, name, dir) {
  const record = path.join(dir, 'control'), payload = stat(path.join(dir, 'payload'));
  if (files(fs.readdirSync(dir)).length || !isOrdinary(stat(record)) || (payload && !isOrdinary(payload))) return null;
  const text = fs.readFileSync(record, 'utf8');
  try {
    const binding = JSON.parse(text);
    return binding.key === c.key && name === '.callmd-stage-' + c.key + '-' + binding.nonce && lock.parse(binding.owner) ? binding : null;
  } catch { return null; }
}

/**
 * Clears the unfinished saves of a call whose maker is dead: the call's key and the save's own name in its
 * record say whose they are. Answers false when a damaged one was left. Delete refuses those.
 */
function sweepStages(id) {
  const c = active.get(digest(id));
  if (!c || c.id !== id) fail();
  let whole = true;
  for (const { name, dir } of stages(c)) {
    const folder = fingerprint(dir), control = identify(stat(path.join(dir, 'control')));
    const binding = bindingOf(c, name, dir);
    if (!binding && c.deleting) fail();
    if (!binding) whole = false;
    else if (finished.has(binding.owner) || lock.abandoned(binding.owner)) retire(c, dir, binding, folder, control);
    else fail();
  }
  for (const dir of unremoved) try { clear(dir); } catch { /* next time */ }
  // What a crash left before or after that has no words of a call. rmdir only removes an empty folder.
  for (const name of fs.readdirSync(c.root)) {
    if (['init', 'retired'].some(kind => name.startsWith(`.callmd-${kind}-${c.key}-`))) try { fs.rmdirSync(path.join(c.root, name)); } catch { /* not empty */ }
  }
  sweepPlain(c);
  return whole;
}

// A temporary file beside the real one, as up to 2.2.0: for every save, except on macOS and Linux those before a request and
// those of a reply. Its name has the call's key, so whoever holds the call's gate next may remove one a crash left.
const plainName = c => '.callmd-save-' + c.key + '-';
const tempName = (c, dir) => path.join(dir, plainName(c) + randomUUID());
/**
 * A move that reported an error. One that went through all the same counts, except before a request is sent: that is
 * called off, and never tried again, because the next try would find its own mark and send it.
 */
function landed(error, intent, through) {
  if (!through) throw error;
  if (intent) throw Object.assign(new Error('Not sure that it was saved', { cause: error }), { code: 'EUNSURE' });
}

function replacePlainly(c, file, data, before, intent, soon) {
  const temp = tempName(c, path.dirname(file));
  try {
    // Nothing of the call is written before the folder is checked once more with the file open in it.
    const fd = fs.openSync(temp, 'wx', 0o600);
    let saved = null; // which file it is, where numbers say so
    try {
      if (c.steady) saved = stamp(fs.fstatSync(fd, { bigint: true }));
      standing(c);
      if (saved && !soon) own(temp, saved); // last: a folder that was swapped during the check doesn't have this file
      fs.writeFileSync(fd, data, { flush: !soon });
    } finally { fs.closeSync(fd); }
    before();
    standing(c);
    if (saved) own(temp, saved);
    else if (stat(temp)?.size !== BigInt(Buffer.byteLength(data))) throw store.notOurs(file);
    const whole = () => fs.readFileSync(file).equals(Buffer.from(data));
    try { fs.renameSync(temp, file); }
    catch (error) { landed(error, intent, !stat(temp) && whole()); }
    if (saved && (!arrived(file, saved) || !whole())) fail();
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* Swept under the same gate. */ }
    throw error;
  }
}

function sweepPlain(c) {
  for (const dir of [c.dir, c.root]) {
    if (!stat(dir)) continue;
    for (const name of withoutCompanions(fs.readdirSync(dir))) if (name.startsWith(plainName(c))) fs.unlinkSync(path.join(dir, name));
  }
}

const markdownViews = new Set(['transcript.md', 'metrics.md', 'coach-review.md']);

/** Right before the move of every save: the call is still there, or it is where its Delete has put it. */
function standing(c) {
  if (!c.target) check(c);
  else if (fingerprint(c.tombstone) !== c.target || stat(c.dir)) fail();
}

// Never admit an unbound directory to the sweep. No private payload bytes
// exist until both the record and the directory move have been verified.
// before: what else has to hold right before the move.
// soon: a small save on the main thread, where Mute, Pause and Stop would wait too. It doesn't wait until the drive has it,
// so a power cut can lose the last one, as up to 2.2.0, and it goes without the folder of its own: half the file calls.
function replace(c, ...save) {
  if (active.get(c.key) !== c) fail();
  store.freshFiles(() => replaceOnce(c, ...save));
}
function replaceOnce(c, file, data, before = () => {}, intent = false, soon = false) {
  // On Windows a file keeps the rights of the folder it was made in, and an open file keeps its folder in place: so it is
  // made beside the old one, and gets the rights the call's folder gives.
  const beside = () => replacePlainly(c, file, data, before, intent, soon);
  if (process.platform === 'win32' || !c.steady || (soon && !c.who?.reply)) return beside();
  // Skip only byte-identical private Markdown.
  const view = !intent && markdownViews.has(path.basename(file)) && fingerprint(path.dirname(file)) === c.source;
  const existing = view ? stat(file) : null;
  if (existing?.isFile() && existing.nlink === 1n &&
      existing.uid === BigInt(process.getuid()) && !(existing.mode & 0o077n) &&
      fs.readFileSync(file).equals(Buffer.from(data))) {
    before();
    standing(c);
    return;
  }
  // A folder of its own waits for the drive five times. Once, for the text, is enough for what can be saved again: its place in
  // the folder is waited for before something rests on it (settle). What a request or its reply says can't be saved again.
  if (!intent && !c.who?.reply) return beside();
  const nonce = randomUUID();
  const temp = path.join(c.root, '.callmd-init-' + c.key + '-' + nonce);
  const dir = path.join(c.root, '.callmd-stage-' + c.key + '-' + nonce);
  const owner = lock.token();
  fs.mkdirSync(temp, { mode: 0o700 });
  let folder, control;
  try {
    folder = privateStat(temp, true);
    const payload = path.join(temp, 'payload');
    const record = path.join(temp, 'control');
    const empty = fs.openSync(payload, 'wx', 0o600);
    let saved;
    try { saved = stamp(fs.fstatSync(empty, { bigint: true })); }
    finally { fs.closeSync(empty); }
    own(payload, saved);
    fs.writeFileSync(record, JSON.stringify({ owner, nonce, key: c.key }), { mode: 0o600, flag: 'wx', flush: !soon });
    control = privateStat(record, false);
    if (!soon) flush(temp);
    move(temp, dir, folder, soon);
    const bound = path.join(dir, 'payload');
    own(bound, saved);
    if (privateStat(path.join(dir, 'control'), false) !== control) fail();
    // Reopen without truncation and prove this is still the bound empty file.
    const fd = fs.openSync(bound, 'r+');
    try {
      const current = fs.fstatSync(fd, { bigint: true });
      if (stamp(current) !== saved || current.nlink !== 1n || current.size !== 0n) fail();
      fs.writeFileSync(fd, data);
      if (!soon) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    before();
    own(bound, saved);
    standing(c);
    try { fs.renameSync(bound, file); }
    catch (error) { landed(error, intent, !stat(bound) && stat(file) && arrived(file, saved)); }
    if (!arrived(file, saved) || !fs.readFileSync(file).equals(Buffer.from(data))) fail();
  } finally {
    // Cleanup cannot change the result of an already committed replacement. However it went, this save is over:
    // what can't be removed now is swept under the same gate, by the next step or a deletion.
    finished.add(owner);
    unremoved.add(temp);
    try {
      if (stat(temp)) clear(temp);
      else if (control) retire(c, dir, { owner, nonce }, folder, control, soon);
      unremoved.delete(temp);
      finished.delete(owner);
    } catch { /* swept later */ }
  }
}

function readIndex(file) {
  if (!stat(file)?.isFile()) {
    if (absent(file)) return null; // only a list that really isn't there is an empty one
    fail();
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}
function updateIndexLocked(c, transform) {
  if (active.get(c.key) !== c || !c.indexHeld()) fail();
  const file = path.join(c.root, 'index.md');
  const original = readIndex(file);
  const next = transform(original ?? '');
  if (typeof next !== 'string') fail('EINVAL');
  if (next !== (original ?? '')) {
    replace(c, file, next, () => {
      if (!c.indexHeld() || readIndex(file) !== original) fail();
    });
  }
  if ((readIndex(file) ?? '') !== next) fail();
  return next;
}

module.exports = { GONE_MS, investigate, listHeldElsewhere, gone, look, deleted, notDeleting, leftovers, whoIs, compare, tempName, MARKER, RECORDING, withDelete, withMutation, withRepair, claimNew, withIndex, clearThread, refuse,
  sweepStages, updateIndexLocked, hasReservations, fingerprint, tombstonePath, check, replace, settle, noFolderWait };
