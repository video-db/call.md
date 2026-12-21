'use strict';

/**
 * A call's summary versions, roll-forward only. summary-versions.json is the one source of truth and the pointer:
 * every version with its Markdown body's hash, and which one is shown ("current"). Showing another version (a
 * Rewrite, or a version chosen on the call's page) is ONE atomic write of that file, the commit. summary.json and
 * summary.md are derived from it afterwards (derive), and readers follow the pointer (committedJson,
 * committedMarkdown) whether or not they have caught up yet.
 *
 * Nothing is ever rolled back or deleted:
 * - a failed write of summary-versions.json changes nothing;
 * - once it is written, the derived files are only brought forward to it, at any later read (also after a restart);
 * - summary.md is replaced only while its body is one Call.md wrote (its hash is one of the versions'), and its
 *   exact text is rechecked before every rename attempt, so the person's own edits always win and are never touched;
 * - every write rechecks the exact text it read, so nothing written by someone else meanwhile is overwritten;
 * - summary.md follows the pointer only from the exact file it was when the pointer was written ("pending": its body
 *   hash and the file's identity). Once it has followed, or the file has been touched since, any other text in it,
 *   an older version restored by the person included, is theirs;
 * - summary.md is replaced by moving the old file aside first and keeping it as "summary (kept <date> <time> #n).md",
 *   never renaming it again; copies whose full bytes do not match a version in history are never pruned, and older
 *   matching copies move to the system Trash when injected (never deleted directly).
 *
 * One writer: only Call.md's main process writes these files. The app holds Electron's single-instance lock, and the
 * CLI and MCP server only read them. Every write here is synchronous, so within that process no two can interleave.
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');
const { userPath } = require('./paths');
const { VERSIONS_JSON, parseVersions, seedVersions, validOwnHashes } = require('./summary-versions');
const SUMMARY = require('./summary-ai');

/** A file's text, null when it doesn't exist, or { error } when it can't be read (never mistaken for missing). */
function readText(file) {
  try {
    return fs.readFileSync(userPath(file), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return { error };
  }
}
/** A file's raw bytes, null when it doesn't exist, or { error } when it can't be read (never mistaken for missing). */
function readBytes(file) {
  try {
    return fs.readFileSync(userPath(file));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return { error };
  }
}
function statFile(file) {
  try { return fs.statSync(userPath(file)); } catch { return null; }
}
const isText = (t) => typeof t === 'string';
const changed = () => Object.assign(new Error('the file changed'), { code: 'SUMMARY_CHANGED' });

function defaultIo() {
  return { write: (file, text, opts) => store.writeFileAtomic(file, text, undefined, opts) };
}

/** Writes text over file only while the file is still exactly `expected` (null: still absent), at every rename attempt. */
function writeIfUnchanged(file, text, expected, io) {
  io.write(file, text, { before: () => { const now = readText(file); if (now && typeof now === 'object') throw now.error; if (now !== expected) throw changed(); } });
}

/** The file's identity: { size, mtimeMs, ino }, or null when it can't be read. */
function identity(file) {
  const st = statFile(file);
  return st ? { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino } : null;
}
const sameFile = (a, b) => Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino);
const fullHash = (input) => require('node:crypto').createHash('sha256').update(Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8')).digest('hex');

const IN_FLIGHT = 'summary.md.in-flight'; // the file being replaced, beside it, until the replacement is settled
const KEEP_BACKUPS = 5; // newest matching kept copies retained; non-matching kept copies are never pruned
const MAX_FILE_HASHES = 16;
// "summary (kept 2026-12-22 10.15.07 #14).md": moved once, never renamed again; #n only ever grows.
const BACKUP = /^summary \(kept (\d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}) #(\d{1,9})\)\.md$/;
const pruneJobs = new Map(); // one active async prune per call folder, coalescing repeated triggers

function scanBackups(dir) {
  let names = [];
  try { names = fs.readdirSync(userPath(dir)); } catch { return null; }
  const found = [], empty = [];
  for (const name of names) {
    const m = BACKUP.exec(name);
    if (!m) continue;
    let st;
    try { st = fs.statSync(userPath(path.join(dir, name))); } catch {
      return null;
    }
    if (!st.isFile()) return null;
    if (st.size === 0) empty.push({ name, seq: Number(m[2]) });
    else found.push({ name, seq: Number(m[2]), size: st.size, dev: st.dev, ino: st.ino, nlink: st.nlink });
  }
  return { backups: found, empty };
}

function backups(dir) {
  const scan = scanBackups(dir);
  return scan ? scan.backups : null;
}

function dropLinkedName(from) {
  fs.unlinkSync(userPath(from)); // the backup holds the same file now: only the old name goes
}

function clearEmptyPlaceholder(file) {
  const id = identity(file);
  if (!id || id.size !== 0) return;
  fs.unlinkSync(userPath(file)); // 0-byte O_EXCL placeholder left by an interrupted rename
}

function clearEmptyBackups(dir, scan = scanBackups(dir)) {
  if (!scan) return false;
  for (const entry of scan.empty) {
    try { clearEmptyPlaceholder(path.join(dir, entry.name)); }
    catch (error) { if (!error || error.code !== 'ENOENT') return false; }
  }
  return true;
}

function stampOf(when) {
  const p = (n) => String(n).padStart(2, '0');
  return `${when.getFullYear()}-${p(when.getMonth() + 1)}-${p(when.getDate())} ${p(when.getHours())}.${p(when.getMinutes())}.${p(when.getSeconds())}`;
}

/** Moves `from` ONCE into a new `#n` kept file without ever replacing an existing one; reconciles interrupted moves first. */
function moveToBackup(from, dir, when = new Date()) {
  const scan = scanBackups(dir);
  if (!scan) return null;
  const fromBytes = readBytes(from);
  if (!Buffer.isBuffer(fromBytes)) return null;
  const fromStat = statFile(from);
  if (!fromStat) return null;
  // Reconcile an interrupted hard-link move before creating any new kept file.
  for (const b of [...scan.backups].sort((a, c) => c.seq - a.seq)) {
    if (fromStat.nlink < 2 || b.dev !== fromStat.dev || b.ino !== fromStat.ino) continue;
    const bBytes = readBytes(path.join(dir, b.name));
    if (!Buffer.isBuffer(bBytes)) return null;
    dropLinkedName(from);
    return b.name;
  }
  // Ignore empty placeholders for sequence numbering, reuse the next one above maxSeq, and clear any others.
  const maxSeq = scan.backups.reduce((n, b) => Math.max(n, b.seq), 0);
  const reuse = scan.empty.filter((e) => e.seq > maxSeq).sort((a, b) => a.seq - b.seq)[0] || null;
  for (const entry of scan.empty) {
    if (entry === reuse) continue;
    try { clearEmptyPlaceholder(path.join(dir, entry.name)); } catch { /* retried on next settle */ }
  }
  if (reuse) {
    const dest = path.join(dir, reuse.name);
    const id = identity(dest);
    if (id && id.size === 0) {
      fs.renameSync(userPath(from), userPath(dest));
      return reuse.name;
    }
  }
  const stamp = stampOf(when);
  for (let seq = maxSeq + 1; ; seq++) {
    const name = `summary (kept ${stamp} #${seq}).md`;
    const dest = path.join(dir, name);
    try {
      fs.linkSync(userPath(from), userPath(dest));
      dropLinkedName(from);
      return name;
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      if (!error || !['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(error.code)) throw error;
    }
    let fd;
    try { fd = fs.openSync(userPath(dest), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600); }
    catch (error) { if (error && error.code === 'EEXIST') continue; throw error; }
    fs.closeSync(fd);
    fs.renameSync(userPath(from), userPath(dest));
    return name;
  }
}

function addHash(list, hash) {
  const next = Array.isArray(list) ? list.filter((h) => h !== hash) : [];
  next.push(hash);
  return next.slice(-MAX_FILE_HASHES);
}

/** Candidate metadata shapes Call.md itself writes into summary.md headers. */
function pureMetas(info) {
  const base = { title: info.title, startedAt: Date.parse(info.started_at), durationSec: info.duration_sec, attendees: info.attendees };
  const list = [base, { ...base, recordingPending: true }];
  if (info.export && info.export.player_url) list.push({ ...base, playerUrl: info.export.player_url });
  return list;
}

/** True iff `text` has exact Call.md header bytes (no BOM, no CRLF, no header edits). */
function isPureHeader(dir, text) {
  if (!isText(text) || text !== SUMMARY.normalizeSummaryText(text)) return false;
  const at = text.search(/^## Overview[ \t]*$/m);
  if (at < 0) return false;
  const infoText = readText(path.join(dir, 'info.json'));
  if (infoText && !isText(infoText)) return false;
  let info = {};
  if (isText(infoText)) { try { info = JSON.parse(infoText) || {}; } catch { return false; } }
  const header = text.slice(0, at);
  const probe = { overview: [{ text: 'x', at: 0 }], keyPoints: [], decisions: [], actionItems: [] };
  for (const meta of pureMetas(info)) {
    const sample = SUMMARY.summaryMarkdown(meta, probe, new Date(0));
    const cut = sample.search(/^## Overview[ \t]*$/m);
    if (cut >= 0 && sample.slice(0, cut) === header) return true;
  }
  return false;
}

function readInfo(dir) {
  const infoText = readText(path.join(dir, 'info.json'));
  if (infoText && !isText(infoText)) return null;
  if (!isText(infoText)) return {};
  try { return JSON.parse(infoText) || {}; } catch { return null; }
}

/** Full-bytes SHA-256 digests for a single version entry, or null if info.json cannot be read. */
function entryByteHashes(dir, entry, infoObj = undefined) {
  if (!entry || typeof entry !== 'object') return [];
  const info = infoObj !== undefined ? infoObj : readInfo(dir);
  if (!info) return null;
  const set = new Set();
  if (Number.isFinite(entry.at)) {
    for (const meta of pureMetas(info)) set.add(fullHash(Buffer.from(SUMMARY.summaryMarkdown(meta, entry.summary, new Date(entry.at)), 'utf8')));
  }
  if (Array.isArray(entry.file_hashes)) for (const h of entry.file_hashes) set.add(h);
  return set;
}

/** Full-bytes SHA-256 digests for live versions only, or null if info.json cannot be read. */
function liveVersionByteHashes(dir, versions) {
  const info = readInfo(dir);
  if (!info) return null;
  const set = new Set();
  for (const entry of versions) {
    for (const h of entryByteHashes(dir, entry, info)) set.add(h);
  }
  return set;
}

/** Full-bytes SHA-256 digests of every live and evicted Call.md version, or null if unknown/invalid. */
function versionByteHashes(dir, history) {
  if (!history || (history.own_hashes !== undefined && !validOwnHashes(history.own_hashes))) return null;
  const live = liveVersionByteHashes(dir, history.versions);
  if (!live) return null;
  if (Array.isArray(history.own_hashes)) for (const h of history.own_hashes) live.add(h);
  return live;
}

/** True iff raw `bytes` match a known version markdown of this call byte-for-byte. */
function isOwnMarkdown(dir, bytes) {
  if (!Buffer.isBuffer(bytes)) return false;
  let history = savedHistory(dir);
  if (history === BUSY || history === false) return false;
  if (!history) {
    const json = committedJson(dir, { readOnly: true });
    if (json === undefined) return false;
    const loaded = loadVersions(dir, json);
    history = loaded.ok ? loaded.versions : null;
  }
  if (!history) return false;
  const valid = versionByteHashes(dir, history);
  return Boolean(valid && valid.has(fullHash(bytes)));
}

/** Records a Call.md-written summary.md byte hash onto summary.json and the current version (best effort). */
function recordOwnMarkdown(dir, bytes, { io = defaultIo() } = {}) {
  if (!Buffer.isBuffer(bytes)) return false;
  const h = fullHash(bytes);
  const bodyHash = SUMMARY.summaryBodyHash(bytes.toString('utf8'));
  let saved = false;
  try {
    const jsonFile = path.join(dir, SUMMARY.SUMMARY_JSON);
    const jsonText = readText(jsonFile);
    if (isText(jsonText)) {
      const json = JSON.parse(jsonText);
      if (json && json.status === 'ready' && json.markdown_hash === bodyHash) {
        const nextHashes = addHash(json.file_hashes, h);
        if (!Array.isArray(json.file_hashes) || !json.file_hashes.includes(h)) {
          writeIfUnchanged(jsonFile, `${JSON.stringify({ ...json, file_hashes: nextHashes }, null, 2)}\n`, jsonText, io);
          saved = true;
        }
      }
    }
  } catch { /* best effort */ }
  try {
    const v = savedHistory(dir, { withText: true });
    if (v && v !== BUSY && !v.pending) {
      const entry = v.versions[v.current];
      if (entry && entry.markdown_hash === bodyHash && (!Array.isArray(entry.file_hashes) || !entry.file_hashes.includes(h))) {
        const { text, ...rest } = v;
        const versions = rest.versions.map((item, i) => (i === rest.current ? { ...item, file_hashes: addHash(item.file_hashes, h) } : item));
        writeIfUnchanged(path.join(dir, VERSIONS_JSON), `${JSON.stringify({ ...rest, versions }, null, 2)}\n`, text, io);
        saved = true;
      }
    }
  } catch { /* best effort */ }
  return saved;
}

function isGoneOnStat(file) {
  try {
    fs.statSync(userPath(file));
    return false;
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT');
  }
}

/** One async prune pass: moves older matching kept copies to Trash, shrinking own_hashes only after confirmed ENOENT. */
async function pruneOnce(dir, { trash, io = defaultIo(), keep = null }) {
  if (typeof trash !== 'function') return;
  if (readBytes(path.join(dir, IN_FLIGHT)) !== null) return;
  const history = savedHistory(dir);
  if (!history || history === BUSY) return;
  if (history.own_hashes !== undefined && !validOwnHashes(history.own_hashes)) return;
  const scan = scanBackups(dir);
  if (!scan || scan.empty.length > 0) return;
  const versionHashes = liveVersionByteHashes(dir, history.versions);
  if (!versionHashes) return;
  const validHashes = new Set([...versionHashes, ...(history.own_hashes || [])]);
  const entries = [];
  for (const b of scan.backups) {
    const bytes = readBytes(path.join(dir, b.name));
    if (!Buffer.isBuffer(bytes)) return;
    entries.push({ ...b, hash: fullHash(bytes) });
  }
  const toTrash = entries
    .filter((b) => validHashes.has(b.hash))
    .sort((a, b) => b.seq - a.seq)
    .slice(KEEP_BACKUPS)
    .filter((old) => old.name !== keep);
  const confirmedGone = new Set();
  const retainedHashes = new Set();
  for (const old of toTrash) {
    if (readBytes(path.join(dir, IN_FLIGHT)) !== null) {
      retainedHashes.add(old.hash);
      continue;
    }
    const target = path.join(dir, old.name);
    let resolved = false;
    try {
      await trash(userPath(target));
      resolved = true;
    } catch {
      resolved = false;
    }
    if (resolved && isGoneOnStat(target)) confirmedGone.add(old.name);
    else retainedHashes.add(old.hash);
  }
  if (confirmedGone.size === 0) return;
  if (readBytes(path.join(dir, IN_FLIGHT)) !== null) return;
  const nowHistory = savedHistory(dir, { withText: true });
  if (!nowHistory || nowHistory === BUSY || nowHistory.pending) return;
  if (!Array.isArray(nowHistory.own_hashes) || !nowHistory.own_hashes.length || !validOwnHashes(nowHistory.own_hashes)) return;
  const nowScan = scanBackups(dir);
  if (!nowScan || nowScan.empty.length > 0) return;
  const nowVersionHashes = liveVersionByteHashes(dir, nowHistory.versions);
  if (!nowVersionHashes) return;
  const remainingFileHashes = new Set();
  for (const b of nowScan.backups) {
    const bytes = readBytes(path.join(dir, b.name));
    if (!Buffer.isBuffer(bytes)) return;
    remainingFileHashes.add(fullHash(bytes));
  }
  const nextOwn = nowHistory.own_hashes.filter((h) => remainingFileHashes.has(h) || nowVersionHashes.has(h) || retainedHashes.has(h));
  if (nextOwn.length !== nowHistory.own_hashes.length) {
    const { text, ...rest } = nowHistory;
    if (nextOwn.length) rest.own_hashes = nextOwn; else delete rest.own_hashes;
    try { writeIfUnchanged(path.join(dir, VERSIONS_JSON), `${JSON.stringify(rest, null, 2)}\n`, text, io); } catch { /* retried on next prune */ }
  }
}

/** Moves older matching kept copies to Trash asynchronously; coalesced to one active prune per call folder. */
function pruneBackups(dir, { trash = null, io = defaultIo(), keep = null } = {}) {
  if (typeof trash !== 'function') return Promise.resolve(false);
  const key = path.resolve(userPath(dir));
  const active = pruneJobs.get(key);
  if (active) {
    active.next = { trash, io, keep: null };
    return active.promise;
  }
  const job = { promise: null, next: null };
  job.promise = (async () => {
    let current = { trash, io, keep };
    while (current) {
      job.next = null;
      try { await pruneOnce(dir, current); } catch { /* silent */ }
      current = job.next;
    }
    return true;
  })().finally(() => {
    pruneJobs.delete(key);
  });
  pruneJobs.set(key, job);
  return job.promise;
}

/** Resolves once any in-flight prune for `dir` (and coalesced follow-up pass) has finished. */
function pruneIdle(dir) {
  const active = pruneJobs.get(path.resolve(userPath(dir)));
  return active ? active.promise : Promise.resolve(true);
}

/** Puts `from` at `to` only if `to` doesn't exist ('linked' for a hard link, 'copied' for an exclusive copy, else false). */
function placeIfAbsent(from, to) {
  try { fs.linkSync(userPath(from), userPath(to)); return 'linked'; } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    if (!error || !['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(error.code)) throw error;
  }
  try { fs.copyFileSync(userPath(from), userPath(to), fs.constants.COPYFILE_EXCL); return 'copied'; } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * The moved-aside file of a replacement, settled; it is never deleted or reclassified. Called right after the swap,
 * and on every read (a crash between steps):
 * - summary.md missing: the swap never finished, so it goes back (placed only if summary.md is still absent); only a
 *   hard link removes the extra name — a copy is a different file, so the original stays as a kept file;
 * - otherwise it is moved ONCE beside summary.md as "summary (kept <date> <time> #n).md".
 * Unknown (it can't be read): left where it is, tried again later. Returns { settled }.
 */
function settleInFlight(dir) {
  const aside = path.join(dir, IN_FLIGHT), md = path.join(dir, 'summary.md');
  let moved = readBytes(aside);
  if (moved === null) {
    clearEmptyBackups(dir);
    return { settled: true };
  }
  if (!Buffer.isBuffer(moved)) return { settled: false };
  const now = readBytes(md);
  if (now !== null && !Buffer.isBuffer(now)) return { settled: false };
  let sameAsMd = false;
  if (now === null) {
    let how;
    try { how = placeIfAbsent(aside, md); } catch { return { settled: false }; }
    if (how === 'linked') {
      sameAsMd = true;
    } else {
      moved = readBytes(aside);
      if (!Buffer.isBuffer(moved)) return { settled: false };
    }
  } else {
    const asideStat = statFile(aside), mdStat = statFile(md);
    if (asideStat && mdStat && asideStat.nlink >= 2 && asideStat.dev === mdStat.dev && asideStat.ino === mdStat.ino) {
      sameAsMd = true;
    }
  }
  if (sameAsMd) {
    try {
      fs.unlinkSync(userPath(aside)); // summary.md holds the same file now: only the extra name goes
      return { settled: true };
    } catch { return { settled: false }; }
  }
  let name;
  try { name = moveToBackup(aside, dir); } catch { return { settled: false }; }
  if (!name) return { settled: false };
  if (!clearEmptyBackups(dir)) return { settled: false };
  return { settled: true, name };
}

/**
 * summary.md replaced while it is still exactly `expected`: the old file is moved aside (summary.md.in-flight), the
 * new one is placed only if summary.md is still absent (an editor may have recreated it), and the moved file is kept
 * as "summary (kept … #n).md" (settleInFlight). Nothing anyone wrote is ever overwritten or deleted. If summary.md
 * was recreated, that file is the person's: ours is kept as a kept copy and nothing is written over theirs.
 */
function replaceMarkdown(dir, text, expected, io) {
  const file = path.join(dir, 'summary.md');
  io.write(file, text, {
    before: () => {
      const now = readText(file);
      if (now && typeof now === 'object') throw now.error;
      if (now !== expected) throw changed();
      if (readText(path.join(dir, IN_FLIGHT)) !== null) throw changed(); // an earlier replacement isn't settled yet
    },
    rename: (from, to) => {
      const aside = path.join(dir, IN_FLIGHT);
      if (io.beforeMove) io.beforeMove(to);
      fs.renameSync(userPath(to), userPath(aside)); // busy: nothing moved, tried again or given up
      if (io.afterMove) io.afterMove(to);
      let placed = false;
      try { placed = placeIfAbsent(from, to); } catch (error) { settleInFlight(dir); throw error; }
      if (placed) { try { fs.unlinkSync(from); } catch { /* the temp name of the file now at summary.md */ } }
      else if (!moveToBackup(from, dir)) throw changed();
      const settled = settleInFlight(dir);
      if (!placed) throw changed(); // summary.md is the person's new file: left as it is
      if (!settled.settled) throw Object.assign(new Error('backup deferred'), { code: 'SUMMARY_DEFERRED' });
    },
  });
}

/**
 * The call's versions: { ok: true, versions, text } (text: the file as read, null when it doesn't exist yet, in which
 * case version 1 is seeded from summary.json), or { ok: false, reason: 'none' | 'unreadable' }. An unreadable or
 * invalid file is refused and never written over.
 */
function loadVersions(dir, summaryJson) {
  const text = readText(path.join(dir, VERSIONS_JSON));
  if (text === null) {
    const seeded = seedVersions(summaryJson);
    return seeded ? { ok: true, versions: seeded, text: null } : { ok: false, reason: 'none' };
  }
  if (!isText(text)) return { ok: false, reason: 'unreadable' };
  let saved;
  try { saved = JSON.parse(text); } catch { return { ok: false, reason: 'unreadable' }; }
  const versions = parseVersions(saved);
  return versions ? { ok: true, versions, text } : { ok: false, reason: 'unreadable' };
}

/**
 * The saved history only (never seeded): { current, versions }, null when there is none, false when it isn't valid,
 * or BUSY when it exists but can't be read right now.
 */
const BUSY = Object.freeze({ busy: true });
function savedHistory(dir, { withText = false } = {}) {
  const text = readText(path.join(dir, VERSIONS_JSON));
  if (text === null) return null;
  if (!isText(text)) return BUSY;
  let versions = null;
  try { versions = parseVersions(JSON.parse(text)); } catch { versions = null; }
  if (!versions) return false;
  return withText ? { ...versions, text } : versions;
}

/** summary.md for `entry` under the header the file has now (title, date, recording link: theirs or Call.md's). */
function markdownFor(dir, entry, current) {
  const info = store.readJson(path.join(dir, 'info.json'), {}) || {};
  const generated = SUMMARY.summaryMarkdown({ title: info.title, startedAt: Date.parse(info.started_at), durationSec: info.duration_sec, attendees: info.attendees, playerUrl: info.export?.player_url, recordingPending: info.export?.status === 'pending' }, entry.summary, Number.isFinite(entry.at) ? new Date(entry.at) : undefined);
  const norm = (t) => String(t || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const kept = norm(current), written = norm(generated);
  const at = kept.search(/^## Overview[ \t]*$/m), from = written.search(/^## Overview[ \t]*$/m);
  return at >= 0 && from >= 0 ? kept.slice(0, at) + written.slice(from) : written;
}

/** summary.json for `entry`, keeping the file's other fields. */
function jsonFor(json, entry) {
  const next = { ...(json && typeof json === 'object' ? json : {}), status: 'ready', engine: entry.engine, summary: entry.summary, markdown_hash: entry.markdown_hash };
  if (entry.model) next.model = entry.model; else delete next.model;
  for (const key of ['fell_back_from', 'fallback_reason']) { if (entry[key]) next[key] = entry[key]; else delete next[key]; }
  if (Array.isArray(entry.file_hashes) && entry.file_hashes.length) next.file_hashes = entry.file_hashes; else delete next.file_hashes;
  delete next.reason; delete next.message;
  return next;
}
const sameSummary = (json, entry) => Boolean(json && json.status === 'ready' && json.markdown_hash === entry.markdown_hash && JSON.stringify(json.summary) === JSON.stringify(entry.summary));

/** Whose summary.md this is: 'current' (the shown version's body), 'behind' (another version Call.md wrote), or 'theirs'. */
function markdownOwner(md, versions, file = null) {
  if (!isText(md)) return 'theirs';
  const hash = SUMMARY.summaryBodyHash(md);
  if (hash === versions.versions[versions.current].markdown_hash) return 'current';
  const p = versions.pending;
  if (!p || typeof p !== 'object' || hash !== p.hash) return 'theirs';
  // Behind only on positive evidence: still the very file the pointer recorded, its identity and its exact text.
  // Anything else (touched in any way, or it can't be stat'ed) is the person's, and nothing is written.
  return file && sameFile(file, p) && fullHash(md) === p.text ? 'behind' : 'theirs';
}

/**
 * Brings summary.json and summary.md forward to the saved pointer. Never back, never a delete. 'none' (no saved
 * history), 'unreadable' (a history that can't be used: nothing touched), 'settled', 'edited' (summary.md is the
 * person's own: left as it is), or 'pending' (a write failed or a file couldn't be read: the next read tries again).
 */
function derive(dir, { io = defaultIo(), trash = null } = {}) {
  let out;
  try { out = deriveSync(dir, io); } catch { return 'pending'; } // never throws to a reader
  if (typeof trash === 'function' && (out === 'settled' || out === 'edited')) {
    pruneBackups(dir, { io, trash }).catch(() => {});
  }
  return out;
}
function deriveSync(dir, io) {
  const versions = savedHistory(dir, { withText: true });
  if (versions === null) return 'none';
  if (versions === BUSY) return 'pending';
  if (versions === false) return 'unreadable';
  const entry = versions.versions[versions.current];
  // A replacement interrupted earlier is settled first (moved back, or kept beside summary.md).
  const inFlight = settleInFlight(dir);
  if (!inFlight.settled) return 'pending';
  const jsonFile = path.join(dir, SUMMARY.SUMMARY_JSON), mdFile = path.join(dir, 'summary.md');
  const jsonText = readText(jsonFile), md = readText(mdFile), mdId = identity(mdFile);
  if ((jsonText && !isText(jsonText)) || (md && !isText(md))) return 'pending';
  if (versions.pending && isText(md) && !mdId) return 'pending'; // its identity can't be read now: unknown, decide nothing
  let json = null;
  try { json = isText(jsonText) ? JSON.parse(jsonText) : null; } catch { json = null; }
  try {
    if (!sameSummary(json, entry)) writeIfUnchanged(jsonFile, `${JSON.stringify(jsonFor(json, entry), null, 2)}\n`, jsonText, io);
    const owner = markdownOwner(md, versions, mdId);
    let wroteHash = null;
    if (owner === 'behind') {
      const preHashes = versionByteHashes(dir, versions);
      const wasOwn = Boolean(preHashes && preHashes.has(fullHash(Buffer.from(md, 'utf8'))));
      const nextMd = markdownFor(dir, entry, md);
      replaceMarkdown(dir, nextMd, md, io);
      if (wasOwn) wroteHash = fullHash(Buffer.from(nextMd, 'utf8'));
    }
    // summary.md has followed (or is the person's own now): nothing is pending. (A hand edit set aside is found from
    // its kept file itself, so a crash here never loses the notice: keptEdit.)
    if (versions.pending) {
      const { text, ...rest } = versions;
      const nextVersions = wroteHash
        ? rest.versions.map((item, i) => (i === rest.current ? { ...item, file_hashes: addHash(item.file_hashes, wroteHash) } : item))
        : rest.versions;
      writeIfUnchanged(path.join(dir, VERSIONS_JSON), `${JSON.stringify({ ...rest, versions: nextVersions, pending: null }, null, 2)}\n`, text, io);
    }
    return owner === 'theirs' ? 'edited' : 'settled';
  } catch {
    return 'pending'; // a full disk, a busy file, or a file changed meanwhile: left as it is, tried again later
  }
}

/**
 * Commits `versions` as the call's summary history: one atomic write of summary-versions.json, only while that file
 * is still exactly `expected` (its text when read; null when it didn't exist). Then the derived files follow.
 * { ok: true, derived } once committed (derived: what derive said), or { ok: false, reason: 'error' | 'changed' } with
 * nothing changed at all.
 */
function commitVersions(dir, versions, expected, { io = defaultIo(), trash = null } = {}) {
  // pending: the version summary.md shows now, recorded with the file's identity, so only this very file follows.
  let pending = null;
  if (typeof versions.pending === 'string') {
    const mdFile = path.join(dir, 'summary.md'), md = readText(mdFile), id = identity(mdFile);
    // Unknown (a read or stat that fails): stop before the history changes at all.
    if ((md !== null && !isText(md)) || (isText(md) && !id)) return { ok: false, reason: 'error', error: Object.assign(new Error('summary.md could not be read'), { code: 'SUMMARY_UNKNOWN' }) };
    if (isText(md) && SUMMARY.summaryBodyHash(md) === versions.pending) pending = { hash: versions.pending, text: fullHash(md), ...id };
  }
  try {
    writeIfUnchanged(path.join(dir, VERSIONS_JSON), `${JSON.stringify({ ...versions, pending }, null, 2)}\n`, expected, io);
  } catch (error) {
    return { ok: false, reason: error && error.code === 'SUMMARY_CHANGED' ? 'changed' : 'error', error };
  }
  return { ok: true, derived: derive(dir, { io, trash }) };
}

/**
 * summary.json as committed: the saved pointer's version (even before the file has caught up), else the file.
 * undefined while the pointer exists but can't be read: callers wait and try again rather than guess.
 */
function committedJson(dir, { io, readOnly = false } = {}) {
  if (!readOnly) derive(dir, io ? { io } : {});
  const versions = savedHistory(dir);
  if (versions === BUSY) return undefined;
  const jsonText = readText(path.join(dir, SUMMARY.SUMMARY_JSON));
  if (jsonText && !isText(jsonText)) return undefined; // busy: wait
  let json = null;
  try { json = isText(jsonText) ? JSON.parse(jsonText) : null; } catch { json = null; }
  if (!versions) return json;
  return jsonFor(json, versions.versions[versions.current]);
}

/**
 * summary.md as committed, for readers (Copy summary, Share, Connect, the page): the file when its body is the shown
 * version's or the person's own; the shown version under the file's header when the file is still another version
 * Call.md wrote; '' when it can't be read now. Never text that isn't committed.
 */
function committedMarkdown(dir, { io, readOnly = false } = {}) {
  if (!readOnly) derive(dir, io ? { io } : {});
  const md = readText(path.join(dir, 'summary.md'));
  if (!isText(md)) return '';
  const versions = savedHistory(dir);
  if (versions === BUSY) return ''; // the pointer can't be read now: wait, rather than risk the wrong version
  if (!versions) return md;
  const id = identity(path.join(dir, 'summary.md'));
  if (versions.pending && !id) return ''; // unknown: wait
  return markdownOwner(md, versions, id) === 'behind' ? markdownFor(dir, versions.versions[versions.current], md) : md;
}

/** Whether the call's summary files can all be read right now (none busy); a page waits while they can't. */
function available(dir) {
  return [VERSIONS_JSON, SUMMARY.SUMMARY_JSON, 'summary.md'].every((name) => { const t = readText(path.join(dir, name)); return t === null || isText(t); });
}

/** Whether a replacement is still pending (summary.md hasn't followed the pointer yet, or can't be read now). */
function replacing(dir) {
  const v = savedHistory(dir);
  return v === BUSY || Boolean(v && v.pending) || readText(path.join(dir, IN_FLIGHT)) !== null;
}

/**
 * The newest kept copy ("summary (kept … #n).md") whose full bytes match no version in history and that the person
 * hasn't been told about yet, or null. Found from the files themselves, so it survives a crash before saying so.
 */
function keptEdit(dir) {
  const v = savedHistory(dir);
  if (v === BUSY || v === false) return null;
  let history = v;
  if (!history) {
    const json = committedJson(dir, { readOnly: true });
    if (json === undefined) return null;
    const loaded = loadVersions(dir, json);
    history = loaded.ok ? loaded.versions : null;
  }
  const validHashes = history ? versionByteHashes(dir, history) : new Set();
  if (!validHashes) return null;
  const seen = v && Number.isInteger(v.seen_edit_seq) ? v.seen_edit_seq : 0;
  const found = backups(dir);
  if (!found) return null;
  for (const b of found.filter((e) => e.seq > seen).sort((a, c) => c.seq - a.seq)) {
    const bytes = readBytes(path.join(dir, b.name));
    if (!Buffer.isBuffer(bytes)) return null;
    if (!validHashes.has(fullHash(bytes))) return b.name;
  }
  return null;
}

/** The person was told about `name`: only it (and older ones) count as told. False when that couldn't be saved. */
function keptEditSeen(dir, name, { io = defaultIo() } = {}) {
  const m = typeof name === 'string' ? BACKUP.exec(name) : null;
  if (!m) return false;
  const v = savedHistory(dir, { withText: true });
  if (!v || v === BUSY) return false;
  const bytes = readBytes(path.join(dir, name));
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return false;
  const validHashes = versionByteHashes(dir, v);
  if (!validHashes || validHashes.has(fullHash(bytes))) return false;
  const { text, ...rest } = v;
  const seen = Math.max(Number.isInteger(rest.seen_edit_seq) ? rest.seen_edit_seq : 0, Number(m[2]));
  try { writeIfUnchanged(path.join(dir, VERSIONS_JSON), `${JSON.stringify({ ...rest, seen_edit_seq: seen }, null, 2)}\n`, text, io); return true; } catch { return false; }
}

module.exports = { IN_FLIGHT, KEEP_BACKUPS, BACKUP, fullHash, entryByteHashes, isPureHeader, isOwnMarkdown, recordOwnMarkdown, pruneBackups, pruneIdle, keptEdit, keptEditSeen, replacing, readText, loadVersions, derive, commitVersions, committedJson, committedMarkdown, markdownOwner, available };
