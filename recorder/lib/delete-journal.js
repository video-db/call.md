'use strict';

/**
 * The private journal of a Delete, in this profile's data folder. It is the only thing that lets Call.md go
 * on with a Delete after a crash: a marker, a moved folder or a name alone never does.
 *
 * Every state of a Delete is a file of its own, <call's key>.<number>.json, written whole, flushed and moved
 * to its name, which is never used twice. So a state is never replaced: the highest number counts, and the
 * one before it is removed after. When the highest can't be read, an earlier one doesn't take its place,
 * because a request may have been sent since. Then nothing is deleted.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const P = require('./paths');
const { stat, identify, absent } = require('./file-id');
const { digest } = require('./meeting-guard');
const { fail, flushNames } = require('./delete-disk');

const FOLDER = 'deletions-v3'; // other formats of earlier test versions are left alone
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const STATE = /^([0-9a-f]{64})\.([1-9]\d{0,8})\.json$/;
const STAGE = new RegExp(`^\\.([0-9a-f]{64})-${UUID}\\.tmp$`);
const MAX_BYTES = 8 * 1024 * 1024;

/**
 * prepared   nothing was asked of VideoDB yet. A crash here is undone.
 * undoing    being put back.
 * online     the first request may have been sent. From here on a Delete can only be finished.
 * files      everything online is gone; the call's files are being removed.
 */
const NEXT = { prepared: ['prepared', 'undoing', 'online', 'files'], undoing: ['undoing'], online: ['online', 'files'], files: ['files'] };
/** What says which Delete this is. It never changes after the first state, but for the files: see save. */
const FIXED = ['v', 'id', 'generation', 'root', 'folder', 'session', 'started', 'collection', 'owner', 'page', 'assets', 'files', 'row'];

const text = value => typeof value === 'string' && value.length > 0;
const orNull = (value, is) => value === null || is(value);
const assetId = value => text(value) && /^[A-Za-z0-9_-]+$/.test(value);
const list = (value, is) => Array.isArray(value) && value.every(is) && new Set(value.map(String)).size === value.length;
/** A name directly in the call's folder. */
const plain = name => text(name) && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);

/** Whether a state is whole and may be acted on. */
function sound(e, key) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  if (Object.keys(e).sort().join() !== [...FIXED, 'number', 'phase', 'asked', 'gone'].sort().join()) return false;
  const targets = ['page', ...(Array.isArray(e.assets) ? e.assets : [])];
  return e.v === 1 && P.isMeetingId(e.id) && digest(e.id) === key && new RegExp(`^${UUID}$`).test(e.generation) &&
    text(e.root) && text(e.folder) && orNull(e.session, text) && orNull(e.started, text) &&
    orNull(e.collection, assetId) && orNull(e.owner, text) && orNull(e.page, text) && list(e.assets, assetId) &&
    // Without an account and a collection there is nothing online that may be asked for.
    (e.owner !== null || (e.page === null && !e.assets.length)) && (e.collection !== null || !e.assets.length) &&
    Array.isArray(e.files) && e.files.every(f => Array.isArray(f) && f.length === 2 && plain(f[0]) && text(f[1])) &&
    new Set(e.files.map(f => f[0])).size === e.files.length && (e.phase === 'files' || e.files.some(f => f[0] === 'info.json')) &&
    e.row && typeof e.row === 'object' && Object.hasOwn(NEXT, e.phase) && Number.isSafeInteger(e.number) &&
    list(e.asked, target => targets.includes(target)) && list(e.gone, target => e.asked.includes(target)) &&
    (!['prepared', 'undoing'].includes(e.phase) || !e.asked.length) &&
    (e.phase !== 'files' || (e.gone.length === e.assets.length + (e.page === null ? 0 : 1)));
}

class DeleteJournal {
  constructor(dataDir, disk) {
    this.dir = path.join(dataDir, FOLDER);
    this.disk = disk;
  }

  names() {
    try { return fs.readdirSync(this.dir); }
    catch (error) {
      if (error.code === 'ENOENT' && absent(this.dir)) return [];
      throw error;
    }
  }
  /** The numbers of a call's states, the newest first. */
  numbers(key) {
    return this.names().map(name => STATE.exec(name)).filter(found => found?.[1] === key).map(found => Number(found[2])).sort((a, b) => b - a);
  }
  file(key, number) { return path.join(this.dir, `${key}.${number}.json`); }

  /** The keys of all calls with a journal, for the launch. */
  keys() { return [...new Set(this.names().map(name => STATE.exec(name)?.[1]).filter(Boolean))]; }

  /** Whether a call has one, also one that can't be read. Then its name is taken and nothing may be written into it. */
  has(id) { return this.numbers(digest(id)).length > 0; }

  /** The state that counts, or null when there is no journal. Throws EDAMAGED for one that can't be trusted. */
  read(key) {
    const [number] = this.numbers(key);
    if (!number) return null;
    this.disk.verify(this.dir, true);
    const file = this.file(key, number);
    const s = this.disk.verify(file);
    if (s.size > BigInt(MAX_BYTES)) fail('EDAMAGED');
    const bytes = fs.readFileSync(file);
    let entry = null;
    try { entry = JSON.parse(bytes.toString('utf8')); } catch { /* damaged */ }
    if (!sound(entry, key) || entry.number !== number || identify(stat(file)) !== identify(s)) fail('EDAMAGED');
    return entry;
  }

  /** Throws unless the journal on the disk is exactly this state. Asked before every step of a Delete. */
  current(entry) {
    const saved = this.read(digest(entry.id));
    if (!saved || !equal(saved, entry)) fail('ESTALE');
  }

  /** The first state of a new Delete. Nothing else may be there for this call, not even a damaged one. */
  begin(facts) {
    const entry = JSON.parse(JSON.stringify({ ...facts, v: 1, generation: randomUUID(), number: 1, phase: 'prepared', asked: [], gone: [] }));
    const key = digest(entry.id);
    this.disk.privateDir(this.dir);
    if (this.numbers(key).length) fail('EEXIST');
    this.put(key, entry);
    return entry;
  }

  /**
   * The next state. entry stays as it was; the new one is returned once it is on the disk. files: a new list, only for
   * a Delete whose files are being removed and only when the person tries it again (delete-steps.js relist).
   */
  save(entry, change) {
    if (Object.keys(change).some(name => !['phase', 'asked', 'gone', ...(entry.phase === 'files' ? ['files'] : [])].includes(name))) fail('EINVAL');
    const next = { ...entry, ...change, number: entry.number + 1 };
    const grows = name => entry[name].every(target => next[name].includes(target));
    if (!NEXT[entry.phase].includes(next.phase) || !grows('asked') || !grows('gone')) fail('EINVAL');
    this.current(entry);
    const key = digest(entry.id);
    this.put(key, next);
    this.dropBefore(key, next.number);
    return next;
  }

  put(key, entry) {
    if (!sound(entry, key)) fail('EINVAL');
    const bytes = Buffer.from(JSON.stringify(entry));
    if (bytes.length > MAX_BYTES) fail('EINVAL');
    const stage = path.join(this.dir, `.${key}-${randomUUID()}.tmp`);
    try {
      this.disk.move(stage, this.file(key, entry.number), identify(this.disk.write(stage, bytes)));
    } catch (error) {
      try { fs.unlinkSync(stage); } catch { /* moved after all, or swept later: it has no say */ }
      throw error;
    }
    // On the disk now: a read that fails here stops the Delete, and the next one goes on from this state.
    this.current(entry);
  }

  /** Earlier states have no say any more. One that is held goes with the next change. */
  dropBefore(key, number) {
    for (const old of this.numbers(key)) if (old < number) try { fs.unlinkSync(this.file(key, old)); } catch { /* next time */ }
  }

  /** The end of a Delete, or of undoing one: the state that counts goes last. */
  end(entry) {
    this.current(entry);
    const key = digest(entry.id);
    this.sweep(key);
    const [last, ...before] = this.numbers(key);
    for (const number of before.reverse()) fs.unlinkSync(this.file(key, number));
    if (before.length) flushNames(this.dir); // else a power cut could bring back an earlier state without the last one
    fs.unlinkSync(this.file(key, last));
    flushNames(this.dir);
  }

  /** The same for every call, at launch: only this thread writes any. */
  sweepAll() { for (const key of new Set(this.names().map(name => STAGE.exec(name)?.[1]).filter(Boolean))) this.sweep(key); }

  /** Removes unfinished states of a call. They never had a say, and hold what the journal holds. */
  sweep(key) {
    for (const name of this.names()) if (STAGE.exec(name)?.[1] === key) fs.unlinkSync(path.join(this.dir, name));
  }
}

module.exports = { DeleteJournal, FOLDER, plain };
