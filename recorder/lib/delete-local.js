'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const P = require('./paths');
const store = require('./store');
const J = require('./delete-journal');
const { check, stat, fingerprint } = J;

class Replacement extends Error {}

function stamp(s) {
  check(s?.isFile() && s.nlink === 1n);
  return [fingerprint(s), s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function inventory(dir) {
  return fs.readdirSync(dir).map(name => [name, stamp(stat(path.join(dir, name)))]);
}

// The renderer only receives an opaque reference to the listed capture.
// Include the full export tree and the revision-matched media reply.
function deleteProof(directory, info, next) {
  return hash('sha256', JSON.stringify([directory, info, next]));
}

function confirmation(id, dir, info) {
  const s = stat(dir);
  check(s?.isDirectory() && !stat(P.deletionFolder(id)));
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
function inspect(entry) {
  const source = P.meetingDir(null, entry.id), target = P.deletionFolder(entry.id);
  const s = stat(source);
  if (s && fingerprint(s) !== entry.directory) throw new Replacement();
  const t = stat(target);
  check(!(s && t));
  const partial = entry.phase === 'cleanup';
  if (!s && !t) {
    check(partial);
    return {};
  }
  const dir = s ? source : target;
  check(!s || ['prepared', 'restoring'].includes(entry.phase));
  check((s || t).isDirectory() && fingerprint(s || t) === entry.directory);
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

// libuv's POSIX rename can replace an unrelated empty directory. Use
// RENAME_EXCL / RENAME_NOREPLACE and fail closed if unavailable. Windows
// MoveFileEx already refuses to replace a directory.
function exclusiveMove(from, to) {
  if (process.platform === 'win32') return fs.renameSync(from, to);
  const mac = process.platform === 'darwin';
  const args = mac ? ['--disable-gems', '-rfiddle', '-e',
    'f=Fiddle::Function.new(Fiddle::Handle::DEFAULT["renamex_np"],[Fiddle::TYPE_VOIDP,Fiddle::TYPE_VOIDP,Fiddle::TYPE_INT],Fiddle::TYPE_INT); exit(f.call(ARGV[0],ARGV[1],4)==0 ? 0 : Fiddle.last_error)']
    : ['-I', '-S', '-c',
      'import os,sys,ctypes as c; f=c.CDLL(None,use_errno=True).renameat2; sys.exit(0 if f(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),1)==0 else c.get_errno())'];
  const result = spawnSync(mac ? '/usr/bin/ruby' : '/usr/bin/python3', [...args, from, to], {
    env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 450,
  });
  if (result.status !== 0) {
    const code = [1, 13, 16].includes(result.status) ? 'EBUSY' : 'unknown';
    throw Object.assign(new Error('Could not move call'), { code });
  }
}

function move(entry, current, isolate) {
  const before = current();
  if (before.isolated === isolate) return;
  let failure;
  try {
    module.exports.exclusiveMove(before.dir, isolate ? P.deletionFolder(entry.id) : P.meetingDir(null, entry.id));
  } catch (error) { failure = error; }
  if (current().isolated !== isolate) throw failure || new Error('Move unconfirmed');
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

function index(file, id, remove = false) {
  const raw = store.readIndex(file);
  const kept = raw.split('\n').filter(line => !line.startsWith('| ') || !line.includes('](' + id + ') |')).join('\n');
  if (kept === raw) return;
  check(remove);
  store.writeFileAtomic(file, kept);
  index(file, id);
}

function finish(rec, entry, file, current) {
  const { id } = entry;
  const snapshot = current();
  if (entry.phase === 'local') {
    const notes = display(snapshot);
    current();
    index(rec.paths.index, id, true);
    current();
    J.save(file, entry, { display: notes, phase: 'cleanup' });
  }
  index(rec.paths.index, id);
  const { dir, files } = current();
  if (dir) {
    files.sort(([a], [b]) => Number(a === 'info.json') - Number(b === 'info.json'));
    for (const [name, value] of files) {
      current();
      const target = path.join(dir, name);
      check(stamp(stat(target)) === value);
      fs.unlinkSync(target);
    }
    check(!current().files.length);
    fs.rmdirSync(dir);
  }
  J.sweep(file, entry);
  index(rec.paths.index, id);
  check(!current().dir);
  fs.unlinkSync(file);
  rec.indexRecording(id, {});
  rec.sessions.delete(entry.session);
  if (rec.lastMeeting?.id === id) rec.lastMeeting = null;
}

module.exports = { Replacement, deleteProof, confirmation, inspect, move, exclusiveMove, display, finish };
