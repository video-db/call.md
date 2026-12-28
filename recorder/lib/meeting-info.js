'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const gate = require('./meeting-guard');
const { fail, stat } = require('./meeting-lock');

// Keep the read witness outside the serialized object, including for callers
// that mutate their copy in place. Never infer a base from proposed bytes.
const reads = new WeakMap();
function remember(file, value, raw) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    reads.set(value, { source: gate.fingerprint(path.dirname(file)), raw });
  }
  return value;
}
function witness(value) { return reads.get(value)?.source; }
/**
 * Which call a write is for that goes on with this record: the one it was read from. The name in it goes along, because a
 * folder somebody renamed keeps the old one. Not for Delete and Rename, which need a record that names its folder.
 */
function caller(info) { return { called: info.meeting_id, source: witness(info), ...gate.whoIs(info) }; }
function read(file) {
  // Backup tools give a file a second name (a hard link). Saving replaces the name here, never that one.
  if (!stat(file)?.isFile()) fail();
  const raw = fs.readFileSync(file, 'utf8');
  let value;
  try { value = JSON.parse(raw); } catch { fail(); } // being written by an older version, or damaged
  return remember(file, value, raw);
}

const captureKeys = ['meeting_id', 'started_at', 'capture_session_id', 'collection_id'];
const maps = new Set(['clip_attempts','clip_receipts','clip_retired','direct_clip_attempts','label_attempts']);
function patch(current, before, after, top = true) {
  const out = { ...current };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[key], next = after[key], disk = current[key];
    if (equal(old, next) || equal(disk, next)) continue; // the second: an earlier try, or another writer, did the same
    if (top && maps.has(key)) {
      const merged = patch(disk || {}, old || {}, next || {}, false);
      if (Object.keys(merged).length) out[key] = merged;
      else delete out[key];
      continue;
    }
    if (top && key === 'clips' && Array.isArray(disk) && Array.isArray(next) &&
        equal(next.slice(0, old?.length || 0), old || []) && equal(disk.slice(0, old?.length || 0), old || [])) {
      out[key] = disk.concat(next.slice(old?.length || 0).filter(row => !disk.some(item => equal(item, row))));
      continue;
    }
    if (!equal(old, disk)) fail();
    if (Object.hasOwn(after, key)) Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
    else delete out[key];
  }
  return out;
}

function publish(c, file, raw, next, intent, soon) {
  const data = JSON.stringify(next, null, 2) + '\n';
  const unchanged = () => { if (raw === null ? stat(file) : fs.readFileSync(file, 'utf8') !== raw) fail(); };
  unchanged();
  if (data !== raw) gate.replace(c, file, data, unchanged, intent, soon);
  return remember(file, next, data);
}

// Decision fields are checked even when the writer doesn't change them.
// A conflict returns to the caller's local retry, never to remote dispatch.
function commit(file, value, { base = value, requires = [], strict = false, context, intent, claim, person } = {}) {
  const saved = reads.get(base);
  if (!saved) fail('EINVAL');
  const before = JSON.parse(saved.raw);
  const after = JSON.parse(JSON.stringify(value));
  const id = path.basename(path.dirname(file));
  const run = c => {
    const current = read(file);
    const raw = reads.get(current)?.raw;
    if (!raw || (strict && raw !== saved.raw)) fail();
    for (const key of [...captureKeys, ...requires]) if (!equal(before[key], current[key])) fail();
    const merged = patch(current, before, after);
    // Without a context this is a save on the main thread. One made before a request goes out waits for the drive there too.
    publish(c, file, raw, merged, intent, !context && !intent);
    for (const key of Object.keys(value)) if (!Object.hasOwn(merged, key)) delete value[key];
    Object.assign(value, merged);
    reads.set(value, reads.get(merged));
    return value;
  };
  return context ? run(context) : gate.withMutation(id, run, { ...caller(before), source: saved.source, claim, person });
}

/** What a value was read from, to send with a change made elsewhere; restore() makes a base of it again. */
function base(value) { return reads.get(value)?.raw; }
function restore(raw, source) {
  const value = JSON.parse(raw);
  reads.set(value, { source, raw });
  return value;
}

/**
 * A record in memory that was saved elsewhere, as it was in sent. It takes over what others had changed in the file, keeps
 * what has changed in memory since, and raw is what it goes on from.
 */
function adopt(value, sent, raw, source) {
  const saved = JSON.parse(raw), now = JSON.parse(JSON.stringify(value));
  for (const key of new Set([...Object.keys(sent), ...Object.keys(saved)])) {
    if (equal(sent[key], saved[key]) || !equal(now[key], sent[key])) continue;
    if (Object.hasOwn(saved, key)) value[key] = saved[key]; else delete value[key];
  }
  reads.set(value, { source, raw });
}

module.exports = { adopt, read, remember, witness, caller, commit, publish, base, restore };
