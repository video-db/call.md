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
 *   read, also after a restart. A summary.md the person edited since is never replaced, in a commit or in a recovery:
 *   when they edited only its header (the new summary's body is still there), the commit is finished instead, so the
 *   history is never lost to their edit;
 * - a journal only ever moves a file from one of its own two texts to the other. A file that holds neither (a later
 *   commit, a person's edit) means the journal is stale: it is dropped and nothing is touched;
 * - until a commit is settled, readers (Copy summary, Share, Connect) get the committed text (committedMarkdown).
 *
 * Everything is synchronous, so nothing else in this process runs between the steps.
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');
const { userPath } = require('./paths');
const { VERSIONS_JSON, parseVersions, seedVersions } = require('./summary-versions');
const { summaryBodyHash } = require('./summary-ai');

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

/**
 * Which way an unfinished commit goes, from the files as they are now: 'back' (put prev back), 'forward' (finish it),
 * or 'stale' (some file holds neither of the journal's texts: leave everything). summary.md decides: Call.md's new text
 * exactly is ours to put back; the new body under a header the person edited is finished; anything else is theirs.
 */
function direction(now, prev, next) {
  for (const key of ['versions', 'json']) if (now[key] !== prev[key] && now[key] !== next[key]) return 'stale';
  // summary.json is written last: once it holds the new text, the commit is done, whatever summary.md says now (a
  // recording link added to its header, the person's own edits). Only finish it; never undo it.
  if (now.json === next.json) return 'forward';
  if (now.md === next.md || now.md === prev.md) return 'back';
  if (typeof now.md === 'string' && typeof next.md === 'string' && summaryBodyHash(now.md) === summaryBodyHash(next.md)) return 'forward';
  return 'back'; // the person's own summary.md: only the other two files go back
}

/** Moves each file still holding `from` to `to` (summary.md only from Call.md's exact text). True when all moved. */
function move(dir, now, from, to, keys, io) {
  let ok = true;
  for (const key of keys) {
    if (now[key] === to[key] || now[key] !== from[key]) continue; // already there, or not ours to change
    const file = path.join(dir, FILES[key]);
    const expected = now[key];
    try {
      if (to[key] === null) {
        try { io.remove(file); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
      } else {
        io.write(file, to[key], { before: () => { if (readText(file) !== expected) throw edited(); } });
      }
    } catch (error) {
      if (!error || error.code !== 'SUMMARY_EDITED') ok = false; // changed meanwhile: theirs, left alone
    }
  }
  return ok;
}

/** The three files' texts now: { md, versions, json }, or null when one can't be read. */
function readAll(dir) {
  const now = {};
  for (const key of ORDER) {
    const t = readText(path.join(dir, FILES[key]));
    if (t && typeof t === 'object') return null;
    now[key] = t;
  }
  return now;
}

/** Settles an unfinished commit from the files as they are: true when nothing is left to do. */
function settle(dir, prev, next, io) {
  const now = readAll(dir);
  if (!now) return false;
  const way = direction(now, prev, next);
  if (way === 'stale') return true;
  if (way === 'forward') return move(dir, now, prev, next, ['versions', 'json'], io);
  return move(dir, now, next, prev, [...ORDER].reverse(), io);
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
    const recovered = settle(dir, prev, next, io);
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
  const saved = readJournal(dir);
  if (saved === null) return 'none';
  if (saved === false) return 'unreadable';
  const { prev, next } = saved;
  const now = readAll(dir);
  if (!now) return 'pending';
  const way = direction(now, prev, next);
  const done = ORDER.every((k) => now[k] === next[k]);
  if (way !== 'stale' && !done && !settle(dir, prev, next, io)) return 'pending';
  try { io.remove(path.join(dir, JOURNAL)); } catch { return 'pending'; }
  return way === 'stale' ? 'stale' : done || way === 'forward' ? 'completed' : 'rolled-back';
}

/** The journal: { prev, next }, null when there is none, or false when it can't be read or isn't valid. */
function readJournal(dir) {
  const text = readText(path.join(dir, JOURNAL));
  if (text === null) return null;
  if (typeof text !== 'string') return false;
  let saved;
  try { saved = JSON.parse(text); } catch { return false; }
  const valid = (o) => o && typeof o === 'object' && ORDER.every((k) => o[k] === null || typeof o[k] === 'string');
  return saved && valid(saved.prev) && valid(saved.next) ? { prev: saved.prev, next: saved.next } : false;
}

/**
 * summary.md as committed, for readers (Copy summary, Share, Connect): an unfinished commit is settled first, and if
 * it still can't be, the text from before it. '' when there is none.
 */
function committedMarkdown(dir, { io = defaultIo() } = {}) {
  const state = recoverSummary(dir, { io });
  if (state === 'pending') {
    const saved = readJournal(dir);
    const now = readText(path.join(dir, FILES.md));
    if (saved && now === saved.next.md) return saved.prev.md || '';
  }
  const text = readText(path.join(dir, FILES.md));
  return typeof text === 'string' ? text : '';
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

module.exports = { JOURNAL, readText, commitSummary, recoverSummary, committedMarkdown, loadVersions };
