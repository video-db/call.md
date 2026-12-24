'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const P = require('./paths');
const lock = require('./meeting-lock');
const { stageRoot } = require('./meeting-stage');
const { stat, stamp, fingerprint, fail } = lock;
const MARKER = '.callmd-deleting';
const RECORDING = '.callmd-recording';
const digest = id => P.profileId(id.normalize('NFC').toLowerCase());
const active = new Map();

function paths(id) {
  if (!P.isMeetingId(id)) fail('EINVAL');
  const root = fs.realpathSync.native(P.userPath(P.meetingsRoot()));
  const dir = path.join(root, id);
  const key = digest(id);
  return { id, root, dir, key, tombstone: path.join(root, '.callmd-deleting-' + key), marker: path.join(dir, MARKER) };
}

function tombstonePath(id) { return paths(id).tombstone; }
function check(c, expected = c.source) {
  if (stat(c.tombstone) || stat(c.marker)) fail();
  if (fingerprint(c.dir) !== expected) fail('ESTALE');
}

function sync(action, c) {
  if (action.constructor?.name === 'AsyncFunction') fail('EINVAL');
  const value = action(c);
  if (value && typeof value.then === 'function') fail('EINVAL');
  return value;
}

function enter(id, action, index, create) {
  if (active.size) fail();
  if (create) fs.mkdirSync(P.userPath(P.meetingsRoot()), { recursive: true, mode: 0o700 });
  const c = paths(id);
  c.stageRoot = stageRoot(c.root);
  const gate = path.join(c.root, '.callmd-lock-' + c.key);
  const rootLock = path.join(c.root, '.callmd-index.lock');
  // Resolve abandoned holders before either lock. Never wait for a second lock.
  if (index) lock.prepare(rootLock);
  lock.prepare(gate);
  let release, releaseRoot;
  c.releaseIndex = () => { releaseRoot?.(); releaseRoot = null; };
  try {
    if (index) releaseRoot = lock.acquire(rootLock);
    release = lock.acquire(gate);
    c.source = stat(c.dir) ? fingerprint(c.dir) : null;
    c.target = stat(c.tombstone) ? fingerprint(c.tombstone) : null;
    c.indexHeld = () => Boolean(releaseRoot);
    active.set(c.key, c);
    return sync(action, c);
  } finally {
    active.delete(c.key);
    release?.();
    c.releaseIndex();
  }
}

function withDelete(id, action) { return enter(id, action, false, false); }
function withIndex(id, action) { return enter(id, action, true, false); }
function withMutation(id, action, expected) {
  return enter(id, c => {
    check(c, expected);
    return sync(action, c);
  }, false, false);
}

function claimNew(id, action, reserved) {
  return enter(id, c => {
    if (c.source || c.target || reserved?.(id) || stages(c).length) fail('EEXIST');
    fs.mkdirSync(c.dir, { mode: 0o700 });
    c.source = fingerprint(c.dir);
    check(c);
    return sync(action, c);
  }, false, true);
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

function flush(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function move(dir, to, expected) {
  if (stat(to) || privateStat(dir, true) !== expected) fail();
  try { fs.renameSync(dir, to); }
  catch (error) { if (stat(dir) || !stat(to)) throw error; }
  if (stat(dir) || privateStat(to, true) !== expected) fail();
  flush(path.dirname(to));
}

function stages(c) {
  return fs.readdirSync(c.stageRoot).filter(name => name.startsWith('.callmd-stage-' + c.key + '-'));
}

const finished = new Set();
function retire(c, dir, binding, control) {
  const { folder, payload, nonce } = binding;
  if (privateStat(dir, true) !== folder || privateStat(path.join(dir, 'control'), false) !== control) fail();
  const names = fs.readdirSync(dir);
  if (names.some(name => name !== 'payload' && name !== 'control')) fail();
  const file = path.join(dir, 'payload');
  if (stat(file)) {
    if (privateStat(file, false) !== payload) fail();
    fs.unlinkSync(file);
  }
  const retired = path.join(c.stageRoot, '.callmd-retired-' + nonce);
  move(dir, retired, folder);
  const record = path.join(retired, 'control');
  if (privateStat(record, false) !== control) fail();
  fs.unlinkSync(record);
  fs.rmdirSync(retired);
  finished.delete(binding.owner);
}

function sweepStages(id, capture) {
  const c = active.get(digest(id));
  if (!c || c.id !== id || !capture || ![c.source, c.target].includes(capture)) fail();
  for (const name of stages(c)) {
    const dir = path.join(c.stageRoot, name);
    const folder = privateStat(dir, true);
    const record = path.join(dir, 'control');
    const control = privateStat(record, false);
    let binding;
    try { binding = JSON.parse(fs.readFileSync(record, 'utf8')); } catch { fail(); }
    if (binding?.folder !== folder || binding.key !== c.key || binding.capture !== capture ||
        !/^[a-f0-9-]{36}$/.test(binding.nonce) || name !== '.callmd-stage-' + c.key + '-' + binding.nonce ||
        !(finished.has(binding.owner) || lock.abandoned(binding.owner, undefined, true))) fail();
    retire(c, dir, binding, control);
  }
  if (stages(c).length) fail();
  return true;
}

const markdownViews = new Set(['transcript.md', 'metrics.md', 'coach-review.md']);

// Never admit an unbound directory to the sweep. No private payload bytes
// exist until both the record and the directory move have been verified.
function replace(c, file, data, before, capture = c.source, intent = false) {
  if (active.get(c.key) !== c || !capture) fail();
  // Skip only byte-identical private Markdown. On Windows, rewrite to
  // establish the owner-only ACL through the private staging directory.
  const view = !intent && markdownViews.has(path.basename(file)) && fingerprint(path.dirname(file)) === c.source;
  const existing = view ? stat(file) : null;
  if (existing?.isFile() && existing.nlink === 1n && process.platform !== 'win32' &&
      existing.uid === BigInt(process.getuid()) && !(existing.mode & 0o077n) &&
      fs.readFileSync(file).equals(Buffer.from(data))) {
    before();
    return;
  }
  const nonce = randomUUID();
  const temp = path.join(c.stageRoot, '.callmd-init-' + nonce);
  const dir = path.join(c.stageRoot, '.callmd-stage-' + c.key + '-' + nonce);
  const owner = lock.token();
  fs.mkdirSync(temp, { mode: 0o700 });
  const folder = privateStat(temp, true);
  const payload = path.join(temp, 'payload');
  const record = path.join(temp, 'control');
  // Windows needs the stage and its children closed for each move.
  const empty = fs.openSync(payload, 'wx', 0o600);
  let identity;
  try { identity = stamp(fs.fstatSync(empty, { bigint: true })); }
  finally { fs.closeSync(empty); }
  if (privateStat(payload, false) !== identity) fail();
  const binding = { owner, nonce, folder, capture, key: c.key, payload: identity };
  let control;
  try {
    fs.writeFileSync(record, JSON.stringify(binding), { mode: 0o600, flag: 'wx', flush: true });
    control = privateStat(record, false);
    flush(temp);
    move(temp, dir, folder);
    const bound = path.join(dir, 'payload');
    if (privateStat(bound, false) !== binding.payload || privateStat(path.join(dir, 'control'), false) !== control) fail();
    // Reopen without truncation and prove this is still the bound empty file.
    const fd = fs.openSync(bound, 'r+');
    try {
      const current = fs.fstatSync(fd, { bigint: true });
      if (stamp(current) !== binding.payload || current.nlink !== 1n || current.size !== 0n) fail();
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    before();
    if (privateStat(bound, false) !== binding.payload) fail();
    try { fs.renameSync(bound, file); }
    catch (error) { if (intent || stat(bound) || !stat(file) || privateStat(file, false) !== binding.payload) throw error; }
    if (privateStat(file, false) !== binding.payload || !fs.readFileSync(file).equals(Buffer.from(data))) fail();
  } finally {
    // Cleanup cannot change the result of an already committed replacement.
    if (control) {
      finished.add(owner);
      try { retire(c, dir, binding, control); } catch { /* Swept under the same gate on retry or deletion. */ }
    }
  }
}

function readIndex(file) {
  if (!stat(file)) return null;
  if (!stat(file)?.isFile()) fail();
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
      if (!c.target) check(c);
      else if (fingerprint(c.tombstone) !== c.target || stat(c.dir)) fail();
    }, c.target || c.source);
  }
  if ((readIndex(file) ?? '') !== next) fail();
  return next;
}

module.exports = { MARKER, RECORDING, withDelete, withMutation, claimNew, withIndex, sweepStages, updateIndexLocked,
  hasReservations, fingerprint, tombstonePath, check, replace };
