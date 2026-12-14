'use strict';

/**
 * Meeting text for Claude, quoted as data. Ask opens Claude or ChatGPT with
 * VideoDB (main.js askIn).
 *
 * Meeting titles come from calendar invites, which anyone can send, so every
 * place that shows one to Claude (the session hook, the live feed, the CLI)
 * quotes it with quoteTitle() and says it is data.
 */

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

module.exports = { cleanText, quoteText, quoteTitle };
