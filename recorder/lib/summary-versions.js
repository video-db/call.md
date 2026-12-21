'use strict';

/**
 * A call's summary versions, for Rewrite on its page (pure: no files, no time). summary-versions.json in the call's
 * folder keeps up to MAX_VERSIONS, the first summary always among them; the one shown is copied to summary.json and
 * summary.md, so Copy summary, Share and Connect read whichever the person chose without knowing about versions.
 */

const VERSIONS_JSON = 'summary-versions.json';
const MAX_VERSIONS = 5;
const MAX_INSTRUCTION = 2000;
const MAX_RECENT = 3;
const RECENT_CHARS = 120;

/** The person's own words for one rewrite: CRLF to LF, trimmed, at most MAX_INSTRUCTION characters; '' if none. */
function cleanInstruction(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, MAX_INSTRUCTION) : '';
}

const isSummary = (s) => Boolean(s && typeof s === 'object' && !Array.isArray(s) && Array.isArray(s.overview) && s.overview.length);

function cleanEntry(entry) {
  if (!entry || typeof entry !== 'object' || !isSummary(entry.summary)) return null;
  const out = { at: Number.isFinite(entry.at) ? entry.at : 0, engine: typeof entry.engine === 'string' ? entry.engine : 'videodb', summary: entry.summary };
  if (typeof entry.model === 'string') out.model = entry.model;
  const instruction = cleanInstruction(entry.instruction);
  out.instruction = instruction || null;
  return out;
}

/**
 * The versions as saved, or, for a call that has none yet, its ready summary.json as version 1. null when there is no
 * ready summary to start from. A damaged file never loses the summary that summary.json shows.
 */
function readVersions(saved, summaryJson) {
  const list = saved && Array.isArray(saved.versions) ? saved.versions.map(cleanEntry).filter(Boolean).slice(0, MAX_VERSIONS) : [];
  if (list.length) {
    const current = Number.isInteger(saved.current) && saved.current >= 0 && saved.current < list.length ? saved.current : list.length - 1;
    return { current, versions: list };
  }
  if (!summaryJson || summaryJson.status !== 'ready' || !isSummary(summaryJson.summary)) return null;
  const first = cleanEntry({ at: summaryJson.at, engine: summaryJson.engine, model: summaryJson.model, summary: summaryJson.summary, instruction: null });
  return { current: 0, versions: [first] };
}

/** A new version, shown at once. Past MAX_VERSIONS the oldest rewrite goes; the first summary never does. */
function addVersion(state, entry) {
  const clean = cleanEntry(entry);
  if (!state || !clean) return state;
  const versions = [...state.versions, clean];
  while (versions.length > MAX_VERSIONS) versions.splice(1, 1);
  return { current: versions.length - 1, versions };
}

/** The same versions with another one shown, or null for an index that isn't there. */
function selectVersion(state, index) {
  if (!state || !Number.isInteger(index) || index < 0 || index >= state.versions.length) return null;
  return { current: index, versions: state.versions };
}

/** For the call's page: { count, current, list: [{ at, instruction }] }, never the summaries themselves. */
function publicVersions(state) {
  if (!state) return null;
  return { count: state.versions.length, current: state.current, list: state.versions.map((v) => ({ at: v.at, instruction: v.instruction })) };
}

/** The last instructions used, newest first, each once, for the composer's recent chips. */
function recentInstructions(recent, instruction) {
  const words = cleanInstruction(instruction).replace(/\s+/g, ' ').slice(0, RECENT_CHARS);
  const kept = Array.isArray(recent) ? recent.filter((r) => typeof r === 'string' && r.trim() && r !== words) : [];
  return (words ? [words, ...kept] : kept).slice(0, MAX_RECENT);
}

module.exports = { VERSIONS_JSON, MAX_VERSIONS, MAX_INSTRUCTION, MAX_RECENT, cleanInstruction, readVersions, addVersion, selectVersion, publicVersions, recentInstructions };
