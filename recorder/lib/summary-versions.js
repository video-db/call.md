'use strict';

/**
 * A call's summary versions, for Rewrite on its page (pure: no files, no time). summary-versions.json in the call's
 * folder keeps up to MAX_VERSIONS, the first summary always among them, each with its Markdown body's hash; "current"
 * points at the one shown. lib/summary-commit.js writes it and derives summary.json and summary.md from it.
 */

const { toLanguageCode } = require('./languages');
const VERSIONS_JSON = 'summary-versions.json';
const MAX_VERSIONS = 5;
const MAX_INSTRUCTION = 2000;
const MAX_RECENT = 3;
const RECENT_CHARS = 120;

/** The person's own words for one rewrite: CRLF to LF, trimmed, at most MAX_INSTRUCTION characters; '' if none. */
function cleanInstruction(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, MAX_INSTRUCTION) : '';
}

const isObject = (o) => Boolean(o && typeof o === 'object' && !Array.isArray(o));
const isItem = (row) => isObject(row) && typeof row.text === 'string' && row.text.trim() !== '' && Number.isFinite(row.at) && row.at >= 0 && (row.quote === undefined || typeof row.quote === 'string');
const isRows = (rows) => Array.isArray(rows) && rows.every(isItem);
const SECTION_KEYS = ['keyPoints', 'decisions', 'actionItems', 'extra'];
/**
 * A saved summary as lib/summary-ai.js parseSummary writes it, checked all the way down: a null or malformed item
 * anywhere makes the whole entry invalid (and so the history is refused, never shown half).
 */
function isSummary(s) {
  if (!isObject(s) || !isRows(s.overview) || !s.overview.length) return false;
  // Every array summaryMarkdown and the page read must be there: a version missing one can't be shown.
  if (!['keyPoints', 'decisions', 'actionItems'].every((k) => isRows(s[k]))) return false;
  if (s.extra !== undefined && !(isObject(s.extra) && typeof s.extra.title === 'string' && s.extra.title.trim() && isRows(s.extra.items) && s.extra.items.length)) return false;
  if (s.order !== undefined && !(Array.isArray(s.order) && s.order.every((k) => SECTION_KEYS.includes(k)) && new Set(s.order).size === s.order.length)) return false;
  return true;
}

const HASH = /^[0-9a-f]{64}$/;
const { randomUUID } = require('node:crypto');
const ID = /^[A-Za-z0-9-]{8,64}$/;
const MAX_FILE_HASHES = 16;
const MAX_OWN_HASHES = 512;
const validFileHashes = (value) => Array.isArray(value) && value.length <= MAX_FILE_HASHES && value.every((h) => typeof h === 'string' && HASH.test(h));
const validOwnHashes = (value) => Array.isArray(value) && value.length <= MAX_OWN_HASHES && value.every((h) => typeof h === 'string' && HASH.test(h));
function cleanEntry(entry) {
  if (!entry || typeof entry !== 'object' || !isSummary(entry.summary) || typeof entry.markdown_hash !== 'string' || !HASH.test(entry.markdown_hash)) return null;
  if (entry.file_hashes !== undefined && !validFileHashes(entry.file_hashes)) return null;
  // id: unique per version created, so two rewrites with the same words are still two versions to the page.
  const out = { id: typeof entry.id === 'string' && ID.test(entry.id) ? entry.id : `h${entry.markdown_hash.slice(0, 15)}-${Number.isFinite(entry.at) ? entry.at : 0}`, at: Number.isFinite(entry.at) ? entry.at : 0, engine: typeof entry.engine === 'string' ? entry.engine : 'videodb', summary: entry.summary, markdown_hash: entry.markdown_hash };
  if (typeof entry.model === 'string') out.model = entry.model;
  for (const key of ['fell_back_from', 'fallback_reason']) if (typeof entry[key] === 'string' && entry[key]) out[key] = entry[key];
  if (Array.isArray(entry.file_hashes) && entry.file_hashes.length) out.file_hashes = [...new Set(entry.file_hashes)];
  const instruction = cleanInstruction(entry.instruction);
  out.instruction = instruction || null;
  // The language chosen for that rewrite (a lib/languages.js code), or null for Automatic.
  out.language = toLanguageCode(entry.language) || null;
  return out;
}

/**
 * Saved versions, strictly: every entry valid, at most MAX_VERSIONS, a current one among them. null for anything else,
 * so a damaged file is refused and kept as it is (never quietly trimmed or reseeded over).
 */
function parseVersions(saved) {
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.versions)) return null;
  const list = saved.versions.map(cleanEntry);
  if (!list.length || list.length > MAX_VERSIONS || list.some((v) => !v)) return null;
  if (!Number.isInteger(saved.current) || saved.current < 0 || saved.current >= list.length) return null;
  // pending: summary.md as it was when this pointer was written (its body hash and the file's identity), until it has
  // followed. A string is a pointer not yet written (only the hash known).
  const pending = saved.pending;
  const validPending = pending === undefined || pending === null || (typeof pending === 'string' && HASH.test(pending))
    || (pending && typeof pending === 'object' && [pending.hash, pending.text].every((h) => typeof h === 'string' && HASH.test(h)) && ['size', 'mtimeMs', 'ino'].every((k) => Number.isFinite(pending[k])));
  if (!validPending) return null;
  // seen_edit_seq: the sequence of the newest "summary (kept …).md" edit the person has been told about.
  const seen = saved.seen_edit_seq;
  if (seen !== undefined && !(Number.isInteger(seen) && seen >= 0)) return null;
  // own_hashes: full-bytes SHA-256 digests of evicted Call.md versions still matched by kept copies on disk.
  if (saved.own_hashes !== undefined && !validOwnHashes(saved.own_hashes)) return null;
  const ownHashes = Array.isArray(saved.own_hashes) && saved.own_hashes.length ? [...new Set(saved.own_hashes)] : null;
  return { current: saved.current, versions: list, pending: pending || null, ...(Number.isInteger(seen) ? { seen_edit_seq: seen } : {}), ...(ownHashes ? { own_hashes: ownHashes } : {}) };
}

/** Version 1 for a call that has no versions file yet: its ready summary.json. null without one. */
function seedVersions(summaryJson) {
  if (!summaryJson || summaryJson.status !== 'ready' || !isSummary(summaryJson.summary)) return null;
  const fileHashes = validFileHashes(summaryJson.file_hashes) && summaryJson.file_hashes.length ? summaryJson.file_hashes : undefined;
  const first = cleanEntry({ id: `v1-${String(summaryJson.markdown_hash).slice(0, 16)}`, at: summaryJson.at, engine: summaryJson.engine, model: summaryJson.model, summary: summaryJson.summary, markdown_hash: summaryJson.markdown_hash, ...(fileHashes ? { file_hashes: fileHashes } : {}), instruction: null });
  return first ? { current: 0, versions: [first] } : null;
}

/** A new version, shown at once. Past MAX_VERSIONS the oldest rewrite goes; the first summary never does. */
function addVersion(state, entry, { hashesOf = null } = {}) {
  const clean = cleanEntry({ ...entry, id: randomUUID() }); // a new id for every version created
  if (!state || !clean) return state;
  const shown = state.versions[state.current];
  const versions = [...state.versions];
  const own = new Set(Array.isArray(state.own_hashes) ? state.own_hashes.filter((h) => typeof h === 'string' && HASH.test(h)) : []);
  // Past MAX_VERSIONS the oldest rewrite goes, but never the first summary and never the one shown now: summary.md
  // holds it until it follows the new version, and its hash must stay known until then.
  while (versions.length + 1 > MAX_VERSIONS) {
    const i = versions.findIndex((v, k) => k > 0 && v !== shown);
    if (i < 0) break;
    const [evicted] = versions.splice(i, 1);
    if (Array.isArray(evicted.file_hashes)) for (const h of evicted.file_hashes) if (typeof h === 'string' && HASH.test(h)) own.add(h);
    if (typeof hashesOf === 'function') {
      const extra = hashesOf(evicted);
      if (extra) for (const h of extra) if (typeof h === 'string' && HASH.test(h)) own.add(h);
    }
  }
  versions.push(clean);
  const ownList = [...own].slice(-MAX_OWN_HASHES);
  return { current: versions.length - 1, versions, pending: shown.markdown_hash, ...(Number.isInteger(state.seen_edit_seq) ? { seen_edit_seq: state.seen_edit_seq } : {}), ...(ownList.length ? { own_hashes: ownList } : {}) };
}

/** The same versions with another one shown, or null for an index that isn't there. */
function selectVersion(state, index) {
  if (!state || !Number.isInteger(index) || index < 0 || index >= state.versions.length) return null;
  const ownHashes = Array.isArray(state.own_hashes) && state.own_hashes.length ? state.own_hashes : null;
  return { current: index, versions: state.versions, pending: state.versions[state.current].markdown_hash, ...(Number.isInteger(state.seen_edit_seq) ? { seen_edit_seq: state.seen_edit_seq } : {}), ...(ownHashes ? { own_hashes: ownHashes } : {}) };
}

/** For the call's page: { count, current, list: [{ at, instruction, language }] }, never the summaries themselves. */
function publicVersions(state) {
  if (!state) return null;
  // id: a stable name for each version (its body hash, shortened), so the page sees a replaced version as new.
  return { count: state.versions.length, current: state.current, list: state.versions.map((v) => ({ id: v.id, at: v.at, instruction: v.instruction, language: v.language })) };
}

/** The last instructions used, newest first, each once, for the composer's recent chips. */
function recentInstructions(recent, instruction) {
  const words = cleanInstruction(instruction).replace(/\s+/g, ' ').slice(0, RECENT_CHARS);
  const kept = Array.isArray(recent) ? recent.filter((r) => typeof r === 'string' && r.trim() && r !== words) : [];
  return (words ? [words, ...kept] : kept).slice(0, MAX_RECENT);
}

module.exports = { VERSIONS_JSON, MAX_VERSIONS, MAX_INSTRUCTION, MAX_RECENT, MAX_OWN_HASHES, validOwnHashes, cleanInstruction, parseVersions, seedVersions, addVersion, selectVersion, publicVersions, recentInstructions };
