'use strict';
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
    if (header === -1) throw new Error('Missing meeting index header');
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

function indexMeeting(id, info, failed, delay = 10) {
  try {
    Gate.withIndex(id, c => {
      Gate.check(c, Info.witness(info));
      const current = Info.read(path.join(c.dir, 'info.json'));
      if (current.started_at !== info.started_at || current.capture_session_id !== info.capture_session_id ||
          current.status === 'recording' || !current.ended_at) return;
      Gate.updateIndexLocked(c, text => upsert(text, {
        date: T.isoDate(new Date(current.started_at)), name: current.title,
        path: id, duration: T.formatDuration(current.duration_sec),
      }));
    });
  } catch (error) {
    if (delay <= 160 && ['EBUSY','EPERM','EACCES','EAGAIN'].includes(error.code)) {
      setTimeout(() => indexMeeting(id, info, failed, delay * 2), delay).unref();
    } else failed(error);
  }
}

module.exports = { indexMeeting, upsert };
