'use strict';

/**
 * Meeting text for Claude, quoted as data, and the follow list for a session
 * in the old Ask folder (<data>/ask). Ask itself now opens Claude or ChatGPT
 * with VideoDB (main.js askIn); the Claude Code session it once opened in a
 * terminal is gone.
 *
 * Meeting titles come from calendar invites, which anyone can send, so every
 * place that shows one to Claude (the session hook, the live feed, the CLI)
 * quotes it with quoteTitle() and says it is data.
 */

const path = require('path');
const store = require('./store');

// Control and invisible formatting characters: line breaks, bidi overrides, zero-width marks.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

/** Text from a calendar or a call as one clean line: no hidden characters, at most max characters. */
function cleanText(value, max = 120) {
  const text = String(value == null ? '' : value)
    .replace(HIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : text;
}

/** The same, JSON-quoted, so it reads as a quoted string and cannot close the quote early. */
function quoteText(value, max = 120) {
  return JSON.stringify(cleanText(value, max));
}

/** A meeting title for Claude: quoted, one line, at most 120 characters. */
function quoteTitle(title) {
  return quoteText(cleanText(title) || 'Meeting');
}

/**
 * The data folder's follow list (see scripts/lib/common.mjs): sessions whose
 * folder is exactly the ask folder follow this meeting's live feed. It
 * replaces any earlier entry for that folder, including an unfollow.
 */
function followFromAskDir(dataDir, askDir, meetingId, now = Date.now()) {
  const file = path.join(dataDir, 'follow.json');
  const resolved = path.resolve(askDir);
  const entries = (store.readJson(file, { entries: [] }).entries || []).filter(
    (e) => e && path.resolve(e.dir) !== resolved && (e.mode === 'always' || now - e.at < 24 * 60 * 60 * 1000)
  );
  entries.push({ dir: resolved, mode: 'meeting', meeting_id: meetingId, at: now });
  store.writeJson(file, { entries });
}

module.exports = { followFromAskDir, cleanText, quoteText, quoteTitle };
