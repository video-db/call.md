'use strict';

/**
 * Showing another summary version (a Rewrite, or a version chosen on the call's page) changes three files together:
 * summary.md, summary.json and summary-versions.json. This module does that as one commit:
 *
 * - a journal (summary-commit.json) records every file's text before and after, and is written first;
 * - summary.md is written only while it is exactly the text Call.md expects. It is rechecked before every rename
 *   attempt, so an edit the person makes at any moment wins;
 * - if any write fails (a full disk, a locked file), the files already written are put back and the journal goes;
 * - if putting them back fails too, the journal stays, and recoverSummary finishes the job the next time the call is
 *   read, also after a restart. A summary.md the person edited since is never replaced, in a commit or in a recovery.
 *
 * Everything is synchronous, so nothing else in this process runs between the steps.
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');
const { userPath } = require('./paths');
const { VERSIONS_JSON, parseVersions, seedVersions } = require('./summary-versions');

const JOURNAL = 'summary-commit.json';
const FILES = Object.freeze({ md: 'summary.md', versions: VERSIONS_JSON, json: 'summary.json' });
const ORDER = ['md', 'versions', 'json']; // written in this order, put back in the reverse

/** A file's text, null when it doesn't exist, or { error } when it can't be read (never mistaken for missing). */
function readText(file) {
  try {
    return fs.readFileSync(userPath(file), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return { error };
  }
}

const edited = () => Object.assign(new Error('summary.md was edited'), { code: 'SUMMARY_EDITED' });

function defaultIo() {
  return { write: (file, text, opts) => store.writeFileAtomic(file, text, undefined, opts), remove: (file) => fs.unlinkSync(userPath(file)) };
}

/** Puts one file back to its earlier text (or removes it when there was none). summary.md only while it is ours. */
function restore(dir, key, prev, next, io) {
  const file = path.join(dir, FILES[key]);
  const now = readText(file);
  if (now && typeof now === 'object') throw now.error;
  if (now === prev[key]) return;
  if (key === 'md' && now !== next.md) return; // the person's edit since: theirs wins
  if (prev[key] === null) {
    try { io.remove(file); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
  } else {
    io.write(file, prev[key], key === 'md' ? { before: () => { if (readText(file) !== now) throw edited(); } } : {});
  }
}

/** Every file in keys back to prev; true when all of them are, false when one could not be (the journal then stays). */
function rollBack(dir, keys, prev, next, io) {
  let ok = true;
  for (const key of [...keys].reverse()) {
    try { restore(dir, key, prev, next, io); } catch (error) { if (!error || error.code !== 'SUMMARY_EDITED') ok = false; }
  }
  return ok;
}

/**
 * Writes next ({ md, json, versions }: the files' new texts) as one commit, while summary.md is exactly expectMarkdown.
 * { ok: true }, or { ok: false, reason: 'edited' | 'error', error, recovered } where recovered says whether every file
 * is back as it was (otherwise the journal stays for recoverSummary).
 */
function commitSummary(dir, next, { expectMarkdown, io = defaultIo() } = {}) {
  const prev = {};
  for (const key of ORDER) {
    const text = readText(path.join(dir, FILES[key]));
    if (text && typeof text === 'object') return { ok: false, reason: 'error', error: text.error, recovered: true };
    prev[key] = text;
  }
  if (typeof expectMarkdown !== 'string' || prev.md !== expectMarkdown) return { ok: false, reason: 'edited', recovered: true };
  const journal = path.join(dir, JOURNAL);
  try {
    io.write(journal, `${JSON.stringify({ at: Date.now(), prev, next })}\n`);
  } catch (error) {
    return { ok: false, reason: 'error', error, recovered: true }; // nothing changed yet
  }
  const done = [];
  try {
    for (const key of ORDER) {
      const file = path.join(dir, FILES[key]);
      io.write(file, next[key], key === 'md' ? { before: () => { if (readText(file) !== expectMarkdown) throw edited(); } } : {});
      done.push(key);
    }
  } catch (error) {
    const recovered = rollBack(dir, done, prev, next, io);
    if (recovered) { try { io.remove(journal); } catch { /* recoverSummary finds every file as it was */ } }
    return { ok: false, reason: error && error.code === 'SUMMARY_EDITED' ? 'edited' : 'error', error, recovered };
  }
  try { io.remove(journal); } catch { /* recoverSummary finds every file already written and only removes it */ }
  return { ok: true };
}

/**
 * Finishes a commit that was interrupted (a crash, or a roll-back that failed): 'none' with no journal; 'completed'
 * when every file already has its new text; 'rolled-back' when they were put back; 'pending' when that still failed;
 * 'unreadable' for a journal that can't be read (left alone, and Rewrite refused).
 */
function recoverSummary(dir, { io = defaultIo() } = {}) {
  const journal = path.join(dir, JOURNAL);
  const text = readText(journal);
  if (text === null) return 'none';
  if (typeof text !== 'string') return 'unreadable';
  let saved;
  try { saved = JSON.parse(text); } catch { return 'unreadable'; }
  const { prev, next } = saved || {};
  const valid = (o) => o && typeof o === 'object' && ORDER.every((k) => o[k] === null || typeof o[k] === 'string');
  if (!valid(prev) || !valid(next)) return 'unreadable';
  const now = {};
  for (const key of ORDER) {
    const t = readText(path.join(dir, FILES[key]));
    if (t && typeof t === 'object') return 'pending';
    now[key] = t;
  }
  const outcome = ORDER.every((k) => now[k] === next[k]) ? 'completed' : rollBack(dir, ORDER, prev, next, io) ? 'rolled-back' : 'pending';
  if (outcome === 'pending') return outcome;
  try { io.remove(journal); } catch { return 'pending'; }
  return outcome;
}

/**
 * The call's versions: { ok: true, versions } (seeded from summary.json only when summary-versions.json doesn't exist),
 * or { ok: false } when the file can't be read or isn't valid. That file is then left untouched, never overwritten.
 */
function loadVersions(dir, summaryJson) {
  const text = readText(path.join(dir, VERSIONS_JSON));
  if (text === null) {
    const seeded = seedVersions(summaryJson);
    return seeded ? { ok: true, versions: seeded } : { ok: false, reason: 'none' };
  }
  if (typeof text !== 'string') return { ok: false, reason: 'unreadable' };
  let saved;
  try { saved = JSON.parse(text); } catch { return { ok: false, reason: 'unreadable' }; }
  const versions = parseVersions(saved);
  return versions ? { ok: true, versions } : { ok: false, reason: 'unreadable' };
}

module.exports = { JOURNAL, readText, commitSummary, recoverSummary, loadVersions };
