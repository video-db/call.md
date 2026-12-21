'use strict';

const Education = require('./education');
const { SAMPLE_ID } = require('./sample-call');

const PLATFORM_NAMES = Object.freeze({
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
});

const SAMPLE_CALL_ID = SAMPLE_ID;

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** Display name for a Node platform identifier. */
function platformName(platform) {
  return PLATFORM_NAMES[platform] || 'this platform';
}

/** One-line explanation shown when a See it target cannot be highlighted here. */
function missingTargetNote(reason, platform) {
  if (reason === 'signedIn') return 'Sign in to see this';
  if (reason === 'platform') return `Not on ${platformName(platform)} yet`;
  return null;
}

/**
 * Strip inline markdown (images, links, code spans, emphasis) into plain text runs:
 * [{ text: string, bold: boolean }]. Never emits markup or URLs.
 */
function parseInline(raw) {
  if (typeof raw !== 'string') return [];
  let s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return [];
  // Images -> alt text
  s = s.replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1');
  // Inline links (including optional titles and one level of nested parens in URLs) -> label
  s = s.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1');
  // Reference links -> label
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  // Autolinks -> plain text without angle brackets
  s = s.replace(/<(https?:\/\/[^>]+)>/g, '$1');
  // Inline code spans -> plain text
  s = s.replace(/`([^`]*)`/g, '$1');

  const runs = [];
  const push = (text, bold) => {
    if (!text) return;
    const prev = runs.at(-1);
    if (prev && prev.bold === bold) prev.text += text;
    else runs.push({ text, bold });
  };
  const stripEmphasis = (chunk) =>
    chunk
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/(^|[\s(\[{])_([^_]+)_(?=$|[\s.,;:!?)}\]])/g, '$1$2');

  const boldRe = /\*\*([^*]+)\*\*|__([^_]+)__/g;
  let last = 0;
  let match;
  while ((match = boldRe.exec(s)) !== null) {
    if (match.index > last) push(stripEmphasis(s.slice(last, match.index)), false);
    push(match[1] !== undefined ? match[1] : match[2], true);
    last = boldRe.lastIndex;
  }
  if (last < s.length) push(stripEmphasis(s.slice(last)), false);
  return runs;
}

/**
 * Extract one version's section from bundled CHANGELOG.md as plain blocks:
 * [{ kind: 'heading', text, runs } | { kind: 'bullet', sub, text, runs }].
 */
function parseChangelogSection(markdown, version) {
  if (typeof markdown !== 'string' || typeof version !== 'string' || !VERSION.test(version)) return [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const esc = version.replace(/\./g, '\\.');
  const headRe = new RegExp(`^##\\s+v?${esc}\\s*$`);
  const start = lines.findIndex((line) => headRe.test(line));
  if (start === -1) return [];

  const blocks = [];
  let current = null;
  const finish = () => {
    if (!current) return;
    const runs = parseInline(current.raw);
    const text = runs.map((r) => r.text).join('');
    if (text) blocks.push({ kind: current.kind, ...(current.kind === 'bullet' ? { sub: current.sub } : {}), text, runs });
    current = null;
  };

  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s+/.test(line)) break;
    if (!line.trim()) {
      finish();
      continue;
    }
    if (/^\s*\[[^\]]+\]:\s+\S+/.test(line)) continue;
    const subhead = /^###+\s+(.+)$/.exec(line);
    if (subhead) {
      finish();
      const raw = subhead[1].replace(/\s+#+\s*$/, '').trim();
      const runs = parseInline(raw);
      const text = runs.map((r) => r.text).join('');
      if (text) blocks.push({ kind: 'heading', text, runs });
      continue;
    }
    const bullet = /^-\s+(.+)$/.exec(line);
    if (bullet) {
      finish();
      current = { kind: 'bullet', sub: false, raw: bullet[1].trim() };
      continue;
    }
    const nested = /^\s{2,}(?:-\s+|\d+\.\s+)(.+)$/.exec(line);
    if (nested) {
      finish();
      current = { kind: 'bullet', sub: true, raw: nested[1].trim() };
      continue;
    }
    const cont = /^\s{2,}(\S.*)$/.exec(line);
    if (cont && current && current.kind === 'bullet') {
      current.raw += ` ${cont[1].trim()}`;
      continue;
    }
    // Plain line fallback inside a release section.
    finish();
    const runs = parseInline(line);
    const text = runs.map((r) => r.text).join('');
    if (text) blocks.push({ kind: 'bullet', sub: false, text, runs });
  }
  finish();
  return blocks;
}

/**
 * Resolve a See it target using Education.TARGETS and Education.targetState.
 * Never mutates any setting; when unavailable, returns the nearest page with no pulse and a one-line note.
 */
function resolveSeeIt(targetId, { platform, signedIn, calls = [] } = {}) {
  if (typeof targetId !== 'string' || !Object.hasOwn(Education.TARGETS, targetId)) {
    return { ok: false, reason: 'unknown', surface: null, view: 'calls', section: null, id: null, pulse: null, note: null };
  }
  const target = Education.TARGETS[targetId];
  const check = Education.targetState(targetId, { platform, signedIn });
  if (!check.ok) {
    const note = missingTargetNote(check.reason, platform);
    if (target.view === 'settings') {
      return { ok: false, reason: check.reason, surface: 'window', view: 'settings', section: target.section || 'general', id: null, pulse: null, note };
    }
    return { ok: false, reason: check.reason, surface: 'window', view: 'calls', section: null, id: null, pulse: null, note };
  }
  if (target.view === 'settings') {
    return { ok: true, reason: null, surface: 'window', view: 'settings', section: target.section || 'general', id: null, pulse: target.sel, note: null };
  }
  if (target.view === 'call') {
    const first = Array.isArray(calls) ? calls.find((c) => c && typeof c.id === 'string') : null;
    const id = first ? first.id : target.sample ? SAMPLE_CALL_ID : null;
    if (id) {
      return { ok: true, reason: null, surface: 'window', view: 'call', section: null, id, pulse: target.sel, note: null };
    }
    return { ok: true, reason: null, surface: 'window', view: 'calls', section: null, id: null, pulse: null, note: null };
  }
  if (target.view === 'calls') {
    return { ok: true, reason: null, surface: 'window', view: 'calls', section: null, id: null, pulse: target.sel, note: null };
  }
  return { ok: true, reason: null, surface: 'bar', view: 'calls', section: null, id: null, pulse: targetId === 'bar.record' ? '#record' : null, note: null };
}

module.exports = {
  PLATFORM_NAMES,
  SAMPLE_CALL_ID,
  missingTargetNote,
  parseChangelogSection,
  parseInline,
  platformName,
  resolveSeeIt,
};
