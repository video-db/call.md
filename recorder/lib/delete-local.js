'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash, randomUUID } = require('node:crypto');
const P = require('./paths');
const store = require('./store');
const { inspectHolder } = require('./pages');

class Replacement extends Error {}

function requireMatch(ok) {
  if (!ok) throw new Error('Delete evidence changed');
}

function stat(file) {
  return fs.lstatSync(P.userPath(file), { bigint: true, throwIfNoEntry: false });
}

function fingerprint(s) {
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}

function identity(info) {
  return JSON.stringify([info.started_at, info.capture_session_id, info.collection_id]);
}

function fileStamp(s) {
  requireMatch(s?.isFile());
  return [fingerprint(s), s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function inventory(dir) {
  const files = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === 'info.json') continue;
    const s = stat(path.join(dir, name));
    files.push([name, fileStamp(s)]);
  }
  return files;
}

// Only page and media processing may update metadata during remote work.
// Once local cleanup starts, even metadata is frozen.
function metadata(dir, entry, file = path.join(dir, 'info.json')) {
  const s = stat(file);
  const stamp = fileStamp(s);
  const raw = fs.readFileSync(file);
  const info = JSON.parse(raw);
  const content = hash('sha256', raw);
  const digest = stamp + ':' + content;
  // Rename and chmod can change ctime. The file identity and bytes must survive both.
  const staged = [fingerprint(s), s.size, s.mtimeNs, content].join(':');
  requireMatch(fileStamp(stat(file)) === stamp);
  if (info.meeting_id !== entry.id || identity(info) !== entry.identity ||
      (entry.owner && info.media_owner !== entry.owner)) throw new Replacement();
  if (entry.metadata) requireMatch(digest === entry.metadata || staged === entry.nextMetadata);
  return { info, digest, staged, stamp };
}

function confirmation(id, dir, info) {
  const s = stat(dir);
  requireMatch(s?.isDirectory());
  const entry = {
    id, generation: randomUUID(), directory: fingerprint(s), identity: identity(info),
    owner: info.media_owner, step: 'page', removed: [], files: inventory(dir),
  };
  const snapshot = metadata(dir, entry);
  requireMatch(JSON.stringify(snapshot.info) === JSON.stringify(info));
  entry.metadata = snapshot.digest;
  return entry;
}

// Save the exact staged file before replacing metadata. A crash can leave
// either the old file and a temp, or the renamed file with its new ctime.
function writeMetadata(entry, current, save, file, value, mode, options) {
  const { dir } = current();
  requireMatch(file === path.join(dir, 'info.json') && entry.step !== 'local');
  store.writeJson(file, value, mode, {
    ...options,
    rename(from, to) {
      const next = metadata(dir, { ...entry, metadata: undefined }, from);
      requireMatch(JSON.stringify(next.info) === JSON.stringify(value));
      entry.nextMetadata = next.staged;
      const files = new Map(entry.files);
      files.set(path.basename(from), next.stamp);
      entry.files = [...files];
      save();
      current();
      requireMatch(fileStamp(stat(from)) === next.stamp);
      fs.renameSync(from, to);
    },
  });
  settleMetadata(entry, current(), save);
}

function settleMetadata(entry, snapshot, save) {
  if (!entry.nextMetadata) return;
  requireMatch(entry.step !== 'local' && snapshot.digest);
  entry.metadata = snapshot.digest;
  delete entry.nextMetadata;
  save();
}

// An exit during the page commit bypasses the removal lock's finally.
// Only the exact abandoned reservation may be released, never a successor.
function pageLock(dir, holder) {
  const lock = path.dirname(holder);
  requireMatch(path.dirname(lock) === dir);
  return { name: path.basename(lock), directory: fingerprint(stat(lock)),
    token: path.basename(holder), holder: fingerprint(stat(holder)) };
}

function releasePageLock(dir, proof) {
  requireMatch(/^\.page-delete-[a-f0-9]{64}\.lock$/.test(proof.name) && /^\d+-[a-f0-9-]+$/.test(proof.token));
  const lock = path.join(dir, proof.name);
  const s = stat(lock);
  if (!s) return;
  requireMatch(s.isDirectory() && fingerprint(s) === proof.directory);
  const items = fs.readdirSync(lock);
  if (items.length) {
    requireMatch(items.length === 1 && inspectHolder(lock) === proof.token);
    const holder = path.join(lock, proof.token);
    const h = stat(holder);
    requireMatch(h?.isDirectory() && fingerprint(h) === proof.holder);
    fs.rmdirSync(holder);
  }
  fs.rmdirSync(lock);
}

// Only the page producer can extend the inventory, synchronously around
// its own atomic write or rename. Never discover new receipts by pattern.
function receiptWrite(entry, current, save, target, source) {
  const { dir } = current();
  const allowed = new Map(entry.files);
  for (const file of source ? [source, target] : [target]) {
    requireMatch(path.dirname(file) === dir);
    const s = stat(file);
    if (s || file === source) requireMatch(fileStamp(s) === allowed.get(path.basename(file)));
  }
  return () => {
    current();
    allowed.set(path.basename(target), fileStamp(stat(target)));
    entry.files = [...allowed];
    save();
  };
}

function journal(file) {
  const s = stat(file);
  if (s) requireMatch(s.isFile());
  let entry;
  try {
    entry = store.readJsonStrict(file);
  } catch (error) {
    if (!s && error.code === 'ENOENT') return null;
    throw error;
  }
  requireMatch(entry?.generation && entry.directory && entry.identity && Array.isArray(entry.files) &&
    ['page', 'media', 'local'].includes(entry.step) && (!entry.finalizing || entry.step === 'local') &&
    entry.metadata && (entry.step !== 'local' || !entry.nextMetadata));
  return entry;
}

function verify(file, entry) {
  const saved = journal(file);
  requireMatch(saved?.id === entry.id && saved.generation === entry.generation);
}

function inspect(rec, entry) {
  const dir = P.meetingDir(rec.d.dataDir, entry.id);
  const s = stat(dir);
  if (!s && entry.finalizing) return { dir };
  requireMatch(s?.isDirectory());
  if (fingerprint(s) !== entry.directory) throw new Replacement();
  if (entry.finalizing && !stat(path.join(dir, 'info.json'))) return { dir };
  const { info, digest } = metadata(dir, entry);
  requireMatch(info.ended_at && info.status !== 'recording' && info.export?.status !== 'pending' &&
    (info.status !== 'processing' || ['failed', 'ready'].includes(info.export?.status)));
  return { dir, info, digest };
}

// Only ENOENT means the index is absent. Never use a fallback on a busy file.
function checkIndex(file, id, remove = false) {
  const s = stat(file);
  if (!s) return;
  requireMatch(s.isFile());
  const index = fs.readFileSync(file, 'utf8');
  const kept = index.split('\n').filter(line => !line.startsWith('| ') || !line.includes('](' + id + ') |')).join('\n');
  if (kept === index) return;
  requireMatch(remove);
  store.writeFileAtomic(file, kept);
  checkIndex(file, id);
}

function probe(rec, entry) {
  const { dir } = inspect(rec, entry);
  if (entry.finalizing) {
    checkIndex(rec.paths.index, entry.id);
    if (stat(dir)) requireMatch(!inventory(dir).length);
  }
}

function cleanup(rec, entry, current, save) {
  const { id } = entry;
  const { dir } = current();
  if (!entry.finalizing) {
    const allowed = new Map(entry.files);
    const remaining = inventory(dir);
    // Check the entire set first. Never adopt files added since confirmation.
    for (const [name, stamp] of remaining) requireMatch(allowed.get(name) === stamp);
    for (const [name, stamp] of remaining) {
      current();
      const file = path.join(dir, name);
      const s = stat(file);
      requireMatch(fileStamp(s) === stamp);
      fs.rmSync(file);
    }
    current();
    checkIndex(rec.paths.index, id, true);
    current();
    requireMatch(inventory(dir).length === 0);
    entry.finalizing = true;
    save();
  }

  // This boundary is one-way, even if the process died before unlink.
  checkIndex(rec.paths.index, id);
  const { info } = current();
  if (info) {
    requireMatch(inventory(dir).length === 0);
    current();
    fs.unlinkSync(path.join(dir, 'info.json'));
  }
  current();
  if (stat(dir)) {
    requireMatch(!fs.readdirSync(dir).length);
    current();
    fs.rmdirSync(dir);
  }
  checkIndex(rec.paths.index, id);
  current();
  requireMatch(!stat(dir));
}

module.exports = { Replacement, confirmation, writeMetadata, settleMetadata, pageLock, releasePageLock, receiptWrite, journal, verify, inspect, probe, cleanup };
