'use strict';

// The marker is a writer veto. Only a matching private journal can authorize
// the owner's actions. All transitions run synchronously inside withDelete
// (or the id portion of withIndex).
const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('node:crypto');
const P = require('./paths');
const G = require('./meeting-guard');
const J = require('./delete-journal');
const { check, stat, fingerprint } = J;

function markerBytes(entry) {
  return Buffer.from(JSON.stringify({ version: 1, generation: entry.generation }));
}

function stage(ctx, entry) {
  return path.join(ctx.root, '.callmd-marker-' + entry.generation + '.tmp');
}

function verifyMarker(dir, entry) {
  const file = path.join(dir, G.MARKER);
  J.verifyBytes(file, entry.markerIdentity, markerBytes(entry));
}

function occupied(dir, info) {
  if (G.hasReservations(dir, info)) return true;
  // A mixed render can have an unresolved predecessor. Only a definitive
  // rejection without a replacement frees the capture for removal.
  for (const key of ['direct_clip_attempts', 'label_attempts', 'clip_receipts']) {
    if (!Object.hasOwn(info, key)) continue;
    const map = info[key];
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length) return true;
  }
  if (Object.hasOwn(info, 'clip_attempts')) {
    const map = info.clip_attempts;
    if (!map || typeof map !== 'object' || Array.isArray(map) ||
        Object.values(map).some(a => a?.rejected !== true || a.reserved || a.previous)) return true;
  }
  return info.clips?.some(clip => clip?.status === 'rendering');
}

function sweep(file, entry) {
  check(G.sweepStages(entry.id, entry.capture) === true);
  J.sweep(file, entry);
}

function forget(file, entry) {
  const target = entry.receipt ? file + '.' + entry.receipt : file;
  J.current(file, entry);
  fs.unlinkSync(target);
  J.syncParent(target);
  check(!J.location(file));
}

function sameDirectory(dir, entry) {
  const s = stat(dir);
  return s?.isDirectory() && fingerprint(s) === entry.directory;
}

// A receipt has no payload or dispatch authority. After marker unlink
// another profile can legitimately reuse S. Never touch that successor.
function release(ctx, file, entry) {
  J.current(file, entry);
  const finish = entry.receipt === 'finish';
  check(finish || entry.receipt === 'rollback');
  const dir = finish ? ctx.tombstone : ctx.dir;
  if (sameDirectory(dir, entry)) {
    const marker = path.join(dir, G.MARKER);
    if (stat(marker)) {
      verifyMarker(dir, entry);
      if (finish) check(!stat(ctx.dir) && fs.readdirSync(dir).length === 1);
      else check(!stat(ctx.tombstone));
      J.current(file, entry);
      fs.unlinkSync(marker);
      J.syncParent(marker);
    }
    if (finish) {
      check(sameDirectory(dir, entry) && fs.readdirSync(dir).length === 0);
      J.current(file, entry);
      fs.rmdirSync(dir);
      J.syncParent(dir);
    }
  } else {
    // A moved or replaced folder cannot prove the old marker was removed.
    for (const candidate of [ctx.dir, ctx.tombstone]) {
      if (stat(candidate)) {
        check(!sameDirectory(candidate, entry));
        excludeMarker(candidate, entry);
      }
    }
  }
  forget(file, entry);
}

function excludeMarker(dir, entry) {
  const s = stat(dir);
  if (!s) return;
  check(s.isDirectory());
  const marker = path.join(dir, G.MARKER);
  if (!stat(marker)) return;
  check(fingerprint(J.verify(marker)) !== entry.markerIdentity);
  const other = JSON.parse(P.readCallFile(marker));
  check(other.version === 1 && typeof other.generation === 'string' && other.generation !== entry.generation);
}

function retire(ctx, file, entry) {
  const tmp = stage(ctx, entry);
  if (entry.phase === 'pre-intent') {
    // Only the intact original at its move source proves non-publication.
    J.verifyBytes(tmp, entry.markerIdentity, markerBytes(entry));
    excludeMarker(ctx.dir, entry);
    excludeMarker(ctx.tombstone, entry);
    J.save(file, entry, { phase: 'never-published' });
  }
  check(entry.phase === 'never-published' && !entry.receipt);
  J.current(file, entry);
  J.syncParent(file);
  if (stat(tmp)) {
    J.verifyBytes(tmp, entry.markerIdentity, markerBytes(entry));
    fs.unlinkSync(tmp);
    J.syncParent(tmp);
  }
  check(!stat(tmp));
  J.sweep(file, entry);
  forget(file, entry);
}

function rollback(ctx, file, entry) {
  check(sameDirectory(ctx.dir, entry) && !stat(ctx.tombstone));
  verifyMarker(ctx.dir, entry);
  check(hash('sha256', P.readCallFile(path.join(ctx.dir, 'info.json'), null)) === entry.digest);
  J.sweep(file, entry);
  J.receipt(file, entry, 'rollback');
  release(ctx, file, entry);
}

function cleanupOnly(entry) {
  return entry.receipt || entry.phase === 'pre-intent' || entry.phase === 'never-published';
}

function recover(ctx, file, entry) {
  check(ctx.id === entry.id);
  J.current(file, entry);
  if (entry.receipt) return release(ctx, file, entry);
  if (entry.phase === 'never-published' || stat(stage(ctx, entry))) return retire(ctx, file, entry);
  check(entry.phase === 'pre-intent');
  rollback(ctx, file, entry);
}

function confirm(ctx, file, entry, inspect) {
  check(ctx.id === entry.id && ctx.source && !ctx.target && !stat(ctx.marker) && !J.location(file));
  const before = inspect(false);
  if (occupied(ctx.dir, before.info)) throw Object.assign(new Error('Writer active'), { code: 'active_writer' });
  J.sweep(file);
  const tmp = stage(ctx, entry);
  const bytes = markerBytes(entry);
  const identity = fingerprint(J.writeStage(tmp, bytes));
  const intent = {
    phase: 'pre-intent', id: entry.id, generation: entry.generation, directory: entry.directory,
    capture: ctx.source, markerIdentity: identity, session: entry.session, digest: entry.digest,
  };
  try {
    J.syncParent(tmp);
    J.save(file, intent);
    J.current(file, intent);
    J.publish(tmp, ctx.marker, identity, bytes);
    Object.assign(entry, { markerIdentity: identity, capture: ctx.source });
    sweep(file, intent);
    const frozen = inspect(true);
    if (occupied(ctx.dir, frozen.info)) throw Object.assign(new Error('Writer active'), { code: 'active_writer' });
    J.save(file, intent, { ...entry, files: frozen.files, phase: 'prepared' });
    Object.assign(entry, intent);
    J.current(file, entry);
  } catch (failure) {
    try {
      const saved = J.read(file);
      if (!saved) {
        check(!intent.serial && !stat(ctx.marker));
        J.verifyBytes(tmp, identity, bytes);
        fs.unlinkSync(tmp);
      } else {
        check(saved.generation === entry.generation && saved.directory === entry.directory &&
          saved.markerIdentity === identity && saved.digest === entry.digest);
        if (saved.phase === 'prepared' && !saved.receipt) {
          J.syncParent(file);
          check(saved.proof === entry.proof);
          verifyMarker(ctx.dir, saved);
          Object.assign(entry, saved);
          return;
        }
        recover(ctx, file, saved);
      }
    } catch (uncertain) {
      throw Object.assign(new Error('Reservation pending'), { pending: true, cause: uncertain });
    }
    throw failure;
  }
}

module.exports = { confirm, verifyMarker, occupied, cleanupOnly, recover, rollback, release, sweep };
