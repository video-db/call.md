'use strict';

/** The call's row in index.md. A row that can't be written now waits under index_pending in the call. */

const path = require('node:path');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const T = require('./transcript');
const md = require('./export-md');

function upsert(text, entry) {
  const template = md.updateIndex('', entry);
  if (!text) return template;
  const row = template.trimEnd().split('\n').at(-1);
  const lines = text.split(/(?<=\n)/);
  const match = lines.findIndex(line => line.startsWith('| ') && line.includes('](' + entry.path + ') |'));
  if (match !== -1) lines[match] = row + lines[match].match(/(\r?\n)?$/)[0];
  else {
    const header = lines.findIndex(line => line.startsWith('|---'));
    // The person's own text, without a list: it stays, and the list follows it.
    if (header === -1) return text + (text.endsWith('\n') ? '\n' : '\n\n') + template;
    const newline = lines[header].endsWith('\r\n') ? '\r\n' : '\n';
    let at = header + 1;
    while (at < lines.length) {
      const link = /^\| [^|]+ \| .*?\]\(([^)]+)\) \|/.exec(lines[at]);
      if (!link || link[1].localeCompare(entry.path) <= 0) break;
      at++;
    }
    lines.splice(at, 0, (lines[at - 1].endsWith('\n') ? '' : newline) + row + newline);
  }
  return lines.join('');
}

/**
 * Adds or renews the row, reads it back, then clears the mark. source: the call's own folder.
 * True when the row is there, false when the call is no longer this one. Throws while the list or
 * the call is held, and then the mark stays.
 */
function addRow(id, source) {
  return Gate.withIndex(id, c => {
    if (!c.source || c.target || c.source !== source) return false;
    Gate.check(c);
    const file = path.join(c.dir, 'info.json');
    const info = Info.read(file);
    if (info.status === 'recording' || !info.ended_at) return false;
    // Strict: a list that can't be read is left alone, never written again as if it were empty.
    Gate.updateIndexLocked(c, text => upsert(text, {
      date: T.isoDate(new Date(info.started_at)), name: info.title,
      path: id, duration: T.formatDuration(info.duration_sec),
    }));
    if (info.index_pending) {
      const { index_pending, ...rest } = info;
      Info.commit(file, rest, { base: info, context: c });
    }
    return true;
  });
}

module.exports = { addRow, upsert };
