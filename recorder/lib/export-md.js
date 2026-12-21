'use strict';

/**
 * Markdown export in Call.md's format (summary.md, transcript.md, metrics.md
 * and index.md), minus visual.md since v1 records audio only.
 *
 * The recorder writes summary.md with the facts it knows, then fills in the
 * overview, key points, decisions and action items when summaries are on.
 * A recap skill can also write it; existing summaries are kept.
 */

const { formatDuration, isoDate } = require('./transcript');

const SUMMARY_PLACEHOLDER = '*Not written yet. Ask for a recap of this meeting and it will be filled in here.*';

/** Meeting text (titles, names) in markdown: a "<" never starts HTML in a viewer. */
const mdText = (s) => String(s == null ? '' : s).replace(/</g, '\\<');

function longDate(date) {
  return date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

function shortTime(date) {
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

/**
 * summary.md. `summary` is optional: {overview, keyPoints:[{topic, points[]}], actionItems[], decisions[]}.
 * Without it the overview carries a placeholder for the recap skill.
 */
function renderSummaryMarkdown(meta, summary = null, now = new Date()) {
  const started = new Date(meta.startedAt);
  const lines = [`# ${mdText(meta.title || 'Meeting')}`, ''];
  lines.push(`**Date:** ${longDate(started)}`);
  lines.push(`**Time:** ${shortTime(started)}`);
  lines.push(`**Duration:** ${formatDuration(meta.durationSec || 0)}`);
  if (meta.description) lines.push(`**Description:** ${mdText(meta.description)}`);
  if (meta.attendees && meta.attendees.length) lines.push(`**Attendees:** ${mdText(meta.attendees.map((a) => (typeof a === 'string' ? a : (a && (a.name || a.email)) || '')).filter(Boolean).join(', '))}`);
  if (meta.playerUrl) lines.push(`**Recording:** [Watch the recording](${meta.playerUrl})`);
  else if (meta.recordingPending) lines.push('**Recording:** being prepared on VideoDB');
  lines.push('', '## Overview', '');
  lines.push(summary && summary.overview ? summary.overview : SUMMARY_PLACEHOLDER);
  lines.push('');
  const sections = {
    keyPoints: () => {
      if (!summary || !Array.isArray(summary.keyPoints) || !summary.keyPoints.length) return;
      lines.push('## Key Discussion Points', '');
      for (const kp of summary.keyPoints) {
        lines.push(`### ${kp.topic}`, '');
        for (const p of kp.points || []) lines.push(`- ${p}`);
        lines.push('');
      }
    },
    decisions: () => {
      if (!summary || !Array.isArray(summary.decisions) || !summary.decisions.length) return;
      lines.push('## Decisions', '');
      for (const d of summary.decisions) lines.push(`- ${d}`);
      lines.push('');
    },
    actionItems: () => {
      if (!summary || !Array.isArray(summary.actionItems) || !summary.actionItems.length) return;
      lines.push('## Action Items', '');
      for (const item of summary.actionItems) lines.push(`- [ ] ${item}`);
      lines.push('');
    },
    // The one section a rewrite may add (lib/summary-ai.js); its title is already Markdown-escaped.
    extra: () => {
      const extra = summary && summary.extra;
      if (!extra || !extra.title || !Array.isArray(extra.items) || !extra.items.length) return;
      lines.push(`## ${extra.title}`, '');
      for (const item of extra.items) lines.push(`- ${item}`);
      lines.push('');
    },
  };
  const usual = ['keyPoints', 'decisions', 'actionItems', 'extra'];
  const asked = summary && Array.isArray(summary.order) ? summary.order.filter((key, i, all) => usual.includes(key) && all.indexOf(key) === i) : [];
  for (const key of [...asked, ...usual.filter((key) => !asked.includes(key))]) sections[key]();
  lines.push('---', `*Exported on ${now.toISOString()}*`, '');
  return lines.join('\n');
}

/** "The other side was muted for 12m, so talk share leaves that time out." or null (under a minute). */
function mutedNote(mutedSec) {
  const me = mutedSec && mutedSec.me >= 60 ? mutedSec.me : 0;
  const them = mutedSec && mutedSec.them >= 60 ? mutedSec.them : 0;
  if (!me && !them) return null;
  const who = me && them ? `You were muted for ${formatDuration(me)} and the other side for ${formatDuration(them)}` : me ? `You were muted for ${formatDuration(me)}` : `The other side was muted for ${formatDuration(them)}`;
  return `${who}, so talk share leaves that time out.`;
}

/**
 * metrics.md, Call.md's sections plus questions and the longest monologue.
 * metrics comes from coach.computeMetrics: talk share counts only the time
 * both sides could be heard, and pace is the words you spoke per minute of
 * your own speaking time, the same numbers as the review page.
 */
function renderMetricsMarkdown(meta, metrics, now = new Date()) {
  const lines = [`# Conversation Metrics: ${mdText(meta.title || 'Meeting')}`, ''];
  lines.push(`**Date:** ${isoDate(new Date(meta.startedAt))}`);
  lines.push(`**Duration:** ${formatDuration(meta.durationSec || 0)}`);
  lines.push('', '---', '');
  if (metrics && metrics.speechSec && metrics.speechSec.me + metrics.speechSec.them > 0) {
    const heard = metrics.heardSec ? metrics.heardSec.me + metrics.heardSec.them : 1;
    lines.push('## Talk Ratio', '');
    if (heard > 0) {
      lines.push(`- **You:** ${Math.round(metrics.talkRatio.me * 100)}%`);
      lines.push(`- **Them:** ${Math.round(metrics.talkRatio.them * 100)}%`);
    } else {
      lines.push('- Not measured, because one side was muted while the other spoke.');
    }
    const muted = mutedNote(metrics.mutedSec);
    if (muted) lines.push(`- ${muted}`);
    lines.push('', '## Speaking Pace', '');
    lines.push(`- **Words per minute:** ${metrics.pace || 'not enough of your speech to measure'}`);
    lines.push('- The words you spoke per minute of your own speaking time.');
    lines.push('', '## Questions', '');
    lines.push(`- **Asked by you:** ${metrics.questions.me}`);
    lines.push(`- **Asked by them:** ${metrics.questions.them}`);
    lines.push('', '## Longest Monologue', '');
    lines.push(`- **You:** ${formatDuration(metrics.longestMonologueSec)}`);
    lines.push('');
  } else {
    lines.push('*No speech was transcribed.*', '');
  }
  lines.push('---', `*Exported on ${now.toISOString()}*`, '');
  return lines.join('\n');
}

const INDEX_HEADER = ['# Call.md Meeting Index', '', 'A chronological index of all recorded meetings.', ''];

/** Parse index.md rows: | Date | [Name](path) | Duration | `path` | */
function parseIndex(text) {
  const entries = [];
  let inTable = false;
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('| Date')) {
      inTable = true;
      continue;
    }
    if (line.startsWith('|---') || !inTable || !line.startsWith('|')) continue;
    const parts = line.split('|').map((p) => p.trim()).filter(Boolean);
    if (parts.length < 3) continue;
    const link = /\[([^\]]+)\]\(([^)]+)\)/.exec(parts[1]);
    if (link) entries.push({ date: parts[0], name: link[1].replace(/\\</g, '<'), path: link[2], duration: parts[2] });
  }
  return entries;
}

/** Insert or replace one meeting in index.md, newest first. */
function updateIndex(text, entry, now = new Date()) {
  const entries = parseIndex(text).filter((e) => e.path !== entry.path);
  entries.push(entry);
  entries.sort((a, b) => b.path.localeCompare(a.path));
  const lines = [...INDEX_HEADER, `*Last updated: ${now.toISOString()}*`, '', '| Date | Meeting | Duration | Path |', '|------|---------|----------|------|'];
  for (const e of entries) {
    const name = mdText(String(e.name).replace(/[|[\]]/g, ' ').replace(/\s+/g, ' ').trim());
    lines.push(`| ${e.date} | [${name}](${e.path}) | ${e.duration} | \`${e.path}\` |`);
  }
  lines.push('');
  return lines.join('\n');
}

module.exports = { SUMMARY_PLACEHOLDER, mdText, mutedNote, renderSummaryMarkdown, renderMetricsMarkdown, parseIndex, updateIndex };
