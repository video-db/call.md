'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash, randomUUID } = require('node:crypto');
const { exclusive: exclusiveMove } = require('./delete-move');
const P = require('./paths');
const G = require('./meeting-guard');
const R = require('./delete-reservation');
const J = require('./delete-journal');
const { check, stat, fingerprint } = J;

class Replacement extends Error {}

function stamp(s) {
  check(s?.isFile() && s.nlink === 1n);
  return [fingerprint(s), s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function inventory(dir) {
  return fs.readdirSync(dir).filter(name => name !== G.MARKER).map(name => [name, stamp(stat(path.join(dir, name)))]);
}

// The renderer only receives an opaque reference to the listed capture.
// Include the full export tree and the revision-matched media reply.
function deleteProof(directory, info, next) {
  return hash('sha256', JSON.stringify([directory, info, next]));
}

function confirmation(id, dir, info) {
  const s = stat(dir);
  check(s?.isDirectory() && !stat(P.deletionFolder(id)) && !stat(path.join(dir, G.MARKER)));
  const files = inventory(dir);
  const raw = P.readCallFile(path.join(dir, 'info.json'), null);
  check(JSON.stringify(JSON.parse(raw)) === JSON.stringify(info));
  const row = {
    id, title: typeof info.title === 'string' ? info.title : 'Meeting',
    startedAt: Date.parse(info.started_at) || null, durationSec: info.duration_sec,
    state: info.export?.status === 'ready' ? 'ready' : 'none', app: info.screen?.app || null, people: [],
  };
  return {
    id, generation: randomUUID(), directory: fingerprint(s), files, row, digest: hash('sha256', raw),
    session: info.capture_session_id, collection: info.collection_id, owner: info.media_owner,
    phase: 'prepared', step: 'page', removed: [], resolved: {},
  };
}

// No path from a checkpoint is used for an unlink. Enumerate the actual
// directory, then match every survivor to the original direct children.
function inspect(entry, marked = true) {
  const source = P.meetingDir(null, entry.id), target = P.deletionFolder(entry.id);
  const s = stat(source);
  if (s && fingerprint(s) !== entry.directory) throw new Replacement();
  const t = stat(target);
  check(!(s && t));
  const partial = entry.phase === 'cleanup';
  check(s || t);
  const dir = s ? source : target;
  check(!s || ['prepared', 'restoring'].includes(entry.phase));
  check((s || t).isDirectory() && fingerprint(s || t) === entry.directory);
  if (marked) R.verifyMarker(dir, entry);
  else check(!stat(path.join(dir, G.MARKER)));
  const originals = new Map(entry.files);
  const files = inventory(dir);
  check(partial || files.length === originals.size);
  for (const [name, value] of files) check(originals.get(name) === value);
  let info;
  if (files.some(([name]) => name === 'info.json')) {
    const raw = P.readCallFile(path.join(dir, 'info.json'), null);
    check(hash('sha256', raw) === entry.digest);
    info = JSON.parse(raw);
    check(info.meeting_id === entry.id);
  } else check(partial && !files.length);
  return { dir, info, files, isolated: !!t };
}

function move(entry, current, isolate, end) {
  const before = current();
  if (before.isolated === isolate) return J.syncParent(before.dir);
  let failure;
  try {
    module.exports.exclusiveMove(before.dir, isolate ? P.deletionFolder(entry.id) : P.meetingDir(null, entry.id), end);
  } catch (error) { failure = error; }
  if (current().isolated !== isolate) throw failure || new Error('Move unconfirmed');
  J.syncParent(before.dir);
}

function display({ dir, files, info }) {
  const text = name => files.some(([n]) => n === name) ? P.readCallFile(path.join(dir, name)) : '';
  const summary = text('summary.md');
  const saved = !summary && text('summary.json');
  // A damaged optional summary must not strand a call already removed
  // online. Keep disk read failures separate from malformed content.
  let sections;
  if (saved) {
    try { sections = JSON.parse(saved)?.summary; } catch { /* transcript only */ }
  }
  const fallback = sections && ['overview', 'keyPoints', 'decisions', 'actionItems']
    .flatMap(key => Array.isArray(sections[key]) ? sections[key].map(item => item?.text) : []).filter(line => typeof line === 'string').join('\n');
  const events = [];
  for (const line of text('events.jsonl').split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* unfinished transcript line */ }
  }
  const model = require('./review').buildReview({ info, summary, events }, { claudeApp: false });
  const { title, meetingId, startedAt, durationSec, segments, people, windowApp } = model;
  return { readOnly: true, title, meetingId, startedAt, durationSec, segments, people, windowApp,
    summary: model.summary || fallback || '', transcript: segments.length ? '' : text('transcript.md') };
}

// Only the meeting column is a link. Do not match a title or a note
// mentioning the same path, and preserve other rows and line endings.
function withoutCall(text, id) {
  return text.split('\n').filter(line => {
    const cells = line.split('|');
    return !(cells[0] === '' && cells[2]?.trim().startsWith('[') && cells[2].trim().endsWith('](' + id + ')'));
  }).join('\n');
}

function indexed(entry, current, remove, action) {
  return G.withIndex(entry.id, ctx => {
    const snapshot = current();
    check(snapshot.isolated && ctx.target === entry.capture);
    G.updateIndexLocked(ctx, text => {
      const kept = withoutCall(text, entry.id);
      check(remove || text === kept);
      return kept;
    });
    ctx.releaseIndex();
    return action(ctx);
  });
}

function finish(rec, entry, file, current) {
  const { id } = entry;
  if (entry.phase === 'local') {
    const notes = display(current());
    indexed(entry, current, true, () => {
      current();
      J.save(file, entry, { display: notes, phase: 'cleanup' });
    });
  }
  indexed(entry, current, false, () => {
    const { dir, files } = current();
    files.sort(([a], [b]) => Number(a === 'info.json') - Number(b === 'info.json'));
    for (const [name, value] of files) {
      current();
      const target = path.join(dir, name);
      check(stamp(stat(target)) === value);
      fs.unlinkSync(target);
    }
    check(!current().files.length);
    J.syncParent(path.join(dir, G.MARKER));
    R.sweep(file, entry);
  });
  indexed(entry, current, false, ctx => {
    check(!current().files.length);
    R.sweep(file, entry);
    J.receipt(file, entry, 'finish');
    R.release(ctx, file, entry);
  });
  rec.indexRecording(id, {});
  rec.sessions.delete(entry.session);
  if (rec.lastMeeting?.id === id) rec.lastMeeting = null;
}

module.exports = { Replacement, deleteProof, confirmation, inspect, move, exclusiveMove, display, finish, withoutCall };
