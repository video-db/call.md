'use strict';

/**
 * Export Diagnostics (Help ▸ and Settings, About), ported from Call.md
 * 1.1.0 (src/main/lib/diagnostics-report.ts and diagnostics.service.ts
 * there): one zip a person can read and choose to share. Nothing is sent
 * anywhere. What goes in and what never does is in the README inside it.
 * The parts here need no Electron; main.js asks where to save and gathers
 * the facts only it knows (permissions, versions).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { userPath } = require('./paths');
const { listLogFiles } = require('./log-files');

const REPORT_DAYS = 7;
const REPORT_MAX_LOG_BYTES = 20 * 1024 * 1024; // the most log text a report carries, newest first

/** Random characters that are easy to read out: no I, L, O, U, 0 or 1. */
function randomCode(length) {
  const alphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
  return Array.from(crypto.randomBytes(length), (b) => alphabet[b % alphabet.length]).join('');
}

/** A short id a person can read out or paste: CM-YYMMDD-XXXX. */
function newReportId(now = new Date()) {
  const suffix = randomCode(4);
  const pad = (n) => String(n).padStart(2, '0');
  return `CM-${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${suffix}`;
}

const SECRET_KEYS = 'api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|session[_-]?token|upload[_-]?token|id[_-]?token|token|password|passwd|secret|client[_-]?secret|authorization|cookie|code[_-]?verifier';

const RULES = [
  // Bearer and basic credentials, before the key rules below take the word in front of them
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]'],
  // "apiKey": "sk-…", apiKey=…, token: …
  // A prefixed name counts too: videodb_api_key, recorder_token, videodbApiKey.
  [new RegExp(`("[A-Za-z0-9_-]*?(?:${SECRET_KEYS})"\\s*:\\s*)"[^"]*"`, 'gi'), '$1"[redacted]"'],
  [new RegExp(`\\b([A-Za-z0-9_-]*?(?:${SECRET_KEYS})\\s*[=:]\\s*)([^\\s,;"'&]+)`, 'gi'), '$1[redacted]'],
  // VideoDB keys and tokens (sk-…, mcp-…), JWTs
  [/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]'],
  [/\bmcp-[A-Za-z0-9_-]{8,}/g, 'mcp-[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[jwt redacted]'],
  // Signed and token-bearing links: keep the address, drop the query
  [/(https?:\/\/[^\s"'?#]+)\?[^\s"']*/g, '$1?[query redacted]'],
  // Email addresses
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
  // A display's own name, which can be a person's ("Zoe's TV"), in the two messages of recorder.js that say it
  [/(?<="msg":")(?!Display \d+ isn't)(?:[^"\\\n]|\\.)+(?= isn't connected\. Recording audio only\.")/g, 'A display'],
  [/(?<="msg":"Couldn't record )(?!Display \d+\.)(?:[^"\\\n]|\\.)+(?=\. Recording audio only\.")/g, 'a display'],
];

const STAMP = '\\d{4}-\\d{2}-\\d{2}-\\d{4}-'; // how a call's id starts (newMeetingId in paths.js); its title follows
// A title as newMeetingId writes it: no spaces and none of the characters slugify takes out. In a link it can be
// percent-encoded, and in JSON a control character is \u0001.
const TITLE = '(?:[^\\s/\\\\?%*:|"<>.,;!@#$\\^&()\\[\\]{}\'`~+=]|%[0-9A-Fa-f]{2}|\\\\+u[0-9A-Fa-f]{4})+';
// A folder renamed by hand can hold anything: as a whole JSON value, and as a folder in a path.
const RENAMED_VALUE = `(?<="${STAMP})(?:[^"\\\\/\\n]|\\\\+u[0-9A-Fa-f]{4})+(?=")`;
const RENAMED_FOLDER = `(?<=[\\\\/]${STAMP})(?:[^\\\\/":\\n']|'(?=\\p{L})|\\\\+u[0-9A-Fa-f]{4})+(?=[\\\\/])`;

const literal = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** One spelling for a title, however the text around it wrote it (JSON, a link, composed or decomposed accents). */
function plainTitle(title) {
  let out = title;
  try {
    for (let i = 0; i < 2 && out.includes('\\'); i += 1) out = JSON.parse(`"${out}"`);
  } catch {
    // not JSON
  }
  try {
    out = decodeURIComponent(out);
  } catch {
    // not from a link
  }
  return out.normalize('NFC');
}

/**
 * A call's id holds its title, so a report never carries one: this returns a function that puts a code in the title's
 * place, 2026-10-30-1030-design-review -> 2026-10-30-1030-call-7KQ2MX. The same call gets the same code each time that
 * function is used, so its lines can still be matched. The code is random, never worked out from the title: a name
 * could be guessed and checked against it. ids: the calls there are, for folders renamed by hand.
 */
function callCodes(ids = []) {
  const codes = new Map();
  const split = new RegExp(`^(${STAMP})(.+)$`, 'su');
  const plain = new RegExp(`^${TITLE}$`, 'u');
  const renamed = new Set();
  for (const id of ids) {
    const title = split.exec(id)?.[2];
    if (title && !plain.test(title)) for (const form of [title, JSON.stringify(title).slice(1, -1)]) renamed.add(form);
  }
  const known = [...renamed].sort((a, b) => b.length - a.length).map(literal);
  const pattern = new RegExp(`(?<!\\d)(${STAMP})(${[...known, RENAMED_VALUE, RENAMED_FOLDER, TITLE].join('|')})`, 'gu');
  return (text) => text.replace(pattern, (_, stamp, title) => {
    const key = stamp + plainTitle(title);
    if (!codes.has(key)) {
      let code;
      do code = `call-${randomCode(6)}`; while ([...codes.values()].includes(code));
      codes.set(key, code);
    }
    return stamp + codes.get(key);
  });
}

/**
 * The home folder in every way a log writes it: with single, doubled (JSON) or forward slashes, in a file link and
 * percent-encoded, with composed or decomposed accents; on Windows also in another case and with short names, as
 * %TEMP% has them (EXAMPL~1). Never a part of a longer name: C:\Users\Ann is not in C:\Users\Anna.
 */
function homePattern(home) {
  const share = /^[\\/]{2}/.test(home);
  const windows = share || /^[A-Za-z]:/.test(home);
  const parts = home.toWellFormed().split(windows ? /[\\/]+/ : /\/+/).filter(Boolean);
  if (!parts.length) return null;
  const slash = windows ? '(?:[\\\\/]|%5C|%2F)' : '(?:\\/|%2F)';
  const forms = parts.map((part) => {
    const spelled = [part, ...(windows ? [part.toLowerCase(), part.toUpperCase()] : [])].flatMap((p) => [p.normalize('NFC'), p.normalize('NFD')]);
    const all = new Set(spelled.flatMap((p) => [p, encodeURI(p), encodeURIComponent(p)]));
    // Only a name that doesn't fit 8.3 has a short one, and Windows alone knows which.
    const short = windows && !/^(?:[\w-]{1,8}(?:\.[\w-]{1,3})?|[A-Za-z]:)$/.test(part) ? '|[^\\s\\\\/"\':]{1,8}~\\d+(?:\\.[^\\s\\\\/"\'.:]{1,3})?' : '';
    return `(?:${[...all].map(literal).join('|')}${short})`;
  });
  const start = share ? `${slash}+` : windows ? '' : slash;
  const end = '(?![\\p{L}\\p{N}\\p{M}_-]|\\.[\\p{L}\\p{N}]|%(?!5C|2F|2[27])[0-9A-F]{2})';
  return new RegExp(start + forms.join(`${slash}+`) + end, windows ? 'giu' : 'gu');
}

/** Removes the names of calls, keys, tokens, signed links and email addresses; the home folder becomes ~. */
function redact(text, home = os.homedir(), nameCalls = callCodes()) {
  let out = nameCalls(String(text)); // first: a title can look like a key to the rules below
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  const homes = home ? homePattern(home) : null;
  if (homes) out = out.replace(homes, '~');
  return out;
}

/** The newest text that fits the budget, in whole lines. */
function tailWithin(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const tail = Buffer.from(text).subarray(-maxBytes).toString('utf8');
  const firstBreak = tail.indexOf('\n');
  return `[earlier lines left out]\n${firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail}`;
}

const README = `Call.md diagnostics report

This file helps the Call.md team understand a problem you had. Nothing here was sent
anywhere; share it only if you choose to.

What is inside
- report.json: Call.md and system versions, your computer's chip, memory, free disk
  space, language and time zone, permission states, whether and how you are signed in,
  your settings (choices only), the app or the number of the display chosen for recording,
  what Call.md is doing now (recording, or how far sending one has got), an id for this
  launch, and the state of your recent recordings (dates, lengths, VideoDB's id for the
  recording session and whether they reached VideoDB).
- logs/: Call.md's logs from the last ${REPORT_DAYS} days, with what the recorder said about
  itself.

What is never included
- Your VideoDB API key or sign-in tokens.
- Recordings, transcripts, reviews, meeting names, attendees or window titles.

In place of a call's name there is a code, such as call-7KQ2MX. It is made up for this
report, and is the same for that call in every file here.

Keys, tokens, signed links and email addresses are removed before the files are saved
here, and your home folder is shown as ~. You can open every file and read it.
`;

/** The recent meetings, by id and state only: never an attendee or a window. The id holds the title: redact takes it out. */
function recentRecordings(meetingsDir, listIds, n = 20) {
  const out = [];
  for (const id of listIds().slice(0, n)) {
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(userPath(path.join(meetingsDir(id), 'info.json')), 'utf8'));
    } catch {
      info = null;
    }
    if (!info) continue;
    const exp = info.export && typeof info.export === 'object' ? info.export : {};
    out.push({
      id,
      status: info.status || null,
      startedAt: info.started_at || null,
      endedAt: info.ended_at || null,
      captureSessionId: info.capture_session_id || null,
      recording: { status: exp.status || null, stage: exp.stage || null, source: exp.source || null, hasVideo: Boolean(exp.video_id), partial: exp.partial || null, lengthSec: Number.isFinite(exp.length_sec) ? exp.length_sec : null },
    });
  }
  return out;
}

/** The facts without the screen button's words: they can be a display's own name. Its number, or the window's app, stays. */
function withoutDisplayName(facts) {
  if (!facts.recorder?.screen) return facts;
  const { label, ...screen } = facts.recorder.screen;
  return { ...facts, recorder: { ...facts.recorder, screen } };
}

/**
 * The report's files, keyed by their path in the zip. facts: what main.js
 * knows (app, system, permissions, account, settings, recordings, sending).
 * logDirs: [{ dir, current, prefix }] whose recorder*.log files go in;
 * extraLogs: other single files (boot.log, install.log). callIds: every call
 * there is, so that names of folders renamed by hand are found too.
 */
function collectReport(reportId, { facts = {}, callIds = [], logDir = null, extraLogs = [], now = new Date(), home = os.homedir() } = {}) {
  const nameCalls = callCodes(callIds); // one for the whole report: a call has the same code in every file
  const files = {
    'README.txt': Buffer.from(README),
    'report.json': Buffer.from(redact(JSON.stringify({ reportId, createdAt: now.toISOString(), ...withoutDisplayName(facts) }, null, 2), home, nameCalls)),
  };
  const since = new Date(now.getTime() - REPORT_DAYS * 24 * 60 * 60 * 1000);
  let budget = REPORT_MAX_LOG_BYTES;
  const add = (zipName, file) => {
    if (budget <= 0) return;
    let text;
    try {
      text = fs.readFileSync(userPath(file), 'utf8');
    } catch {
      return;
    }
    const kept = tailWithin(redact(text, home, nameCalls), budget);
    budget -= Buffer.byteLength(kept);
    files[zipName] = Buffer.from(kept);
  };
  if (logDir) {
    for (const f of listLogFiles(logDir)) {
      if (new Date(`${f.day}T23:59:59`) < since) continue;
      add(`logs/${f.name}`, path.join(logDir, f.name));
    }
  }
  for (const file of extraLogs) {
    try {
      if (fs.statSync(userPath(file)).mtime < since) continue;
    } catch {
      continue;
    }
    add(`logs/${path.basename(file)}`, file);
  }
  return files;
}

// ------------------------------------------------------------ the zip

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS date and time, as zip headers keep them. */
function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** A zip archive of { name: Buffer }, deflated with Node's zlib: no dependency for a few text files. */
function zip(files, now = new Date()) {
  const { time, date } = dosTime(now);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** The files back out of a zip this module wrote (for the tests). */
function unzip(buf) {
  const out = {};
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen;
    out[name] = zlib.inflateRawSync(buf.subarray(start, start + size));
    if (crc32(out[name]) !== buf.readUInt32LE(at + 14)) throw new Error(`bad crc for ${name}`);
    at = start + size;
  }
  return out;
}

module.exports = { REPORT_DAYS, REPORT_MAX_LOG_BYTES, README, newReportId, callCodes, redact, tailWithin, recentRecordings, collectReport, zip, unzip, crc32 };
