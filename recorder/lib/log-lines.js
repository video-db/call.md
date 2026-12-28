'use strict';

/**
 * How a call's log is read when something in it is unreadable or missing. A write that breaks off leaves a piece of a line, and
 * the line then follows whole. A reader can't tell that from a lost line, which could be a Mute. So the writer leaves proof, in
 * the same write as the line: a line of its own, the mark { repair, next, before }.
 *   repair  how many bytes stand between the last whole event and the mark, whatever they are
 *   next    the checksum of the line that follows it
 *   before  how many events stand before it. Fewer in the file: the log has lost some
 * With a proof that fits, that stretch is a copy that was replaced, and is skipped. Without one, and where events are missing,
 * nothing after the last event before that place is certain (transcript.js unsureFrom). What can be read is never left out.
 *
 * A log without a broken write has no mark and is read as ever. The block that recover adds from call-marks.js has all marks of
 * the call, so a piece right before it hides none. What comes after "ended" says nothing about the call.
 */

const crypto = require('node:crypto');

const MARK = '{"repair":'; // every event starts with its time or its kind
const NEWLINE = 10;
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const isMark = (value) => Boolean(value) && Object.keys(value)[0] === 'repair' && Number.isSafeInteger(value.repair) && Number.isSafeInteger(value.before);
/** What a line says: null for one that can't be read. */
function valueOf(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** The lines with their places: { at, end } in bytes, value (null for a piece), mark. */
function linesOf(bytes) {
  const lines = [];
  for (let at = 0; at < bytes.length;) {
    const found = bytes.indexOf(NEWLINE, at), end = found < 0 ? bytes.length : found;
    const text = bytes.toString('utf8', at, end), value = text.trim() ? valueOf(text) : undefined;
    if (value !== undefined) lines.push({ at, end, value, mark: isMark(value) });
    at = end + 1;
  }
  return lines;
}

/** Whether the mark right before this line proves that everything since `mark.at - repair` was only a try to write it. */
function proves(bytes, lines, mark, line) {
  const from = mark.at - mark.value.repair, whole = bytes.subarray(line.at, line.end);
  if (from < 0 || (from > 0 && bytes[from - 1] !== NEWLINE) || mark.value.next !== hash(whole)) return false;
  const parts = lines.filter(({ at }) => at >= from && at < mark.at).map(({ at, end }) => bytes.subarray(at, end));
  const begins = (part, all) => part.length <= all.length && part.equals(all.subarray(0, part.length));
  const ofMark = (part) => (part.length < MARK.length ? begins(part, Buffer.from(MARK)) : begins(Buffer.from(MARK), part));
  return parts.every((part, i) => begins(part, whole) || (i > 0 && ofMark(part)));
}

/**
 * The events of a log. events.unsure, where it is there: the place in the list from which nothing is certain. It isn't
 * enumerable, so the list looks as always. bytes: gives the file's bytes, asked only where the text doesn't have them all: a
 * piece can end inside a character.
 */
function readLog(text, bytes = () => Buffer.from(text)) {
  const events = [];
  let odd = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const value = valueOf(line);
    if (value === null || isMark(value)) { odd = true; break; }
    events.push(value);
  }
  return odd ? judge(text.includes('\uFFFD') ? bytes() : Buffer.from(text)) : events;
}

function judge(bytes) {
  const lines = linesOf(bytes), kept = [];
  let unsure = Infinity, ended = false, open = []; // since the last event: pieces and marks
  const doubt = () => { unsure = Math.min(unsure, kept.length); };
  for (const line of lines) {
    if (line.value === null || line.mark) {
      open.push(line);
      continue;
    }
    const last = open.at(-1);
    if (ended || !open.length) { /* nothing to judge */ }
    else if (line.value.kept) {
      if (open.some(({ mark, value }) => mark && kept.length < value.before)) doubt();
    } else if (last.mark) {
      const proven = proves(bytes, lines, last, line), from = last.at - last.value.repair;
      if (proven) while (kept.length && kept.at(-1).at >= from) kept.pop(); // a whole copy that lacked its newline
      if (!proven || kept.length < last.value.before) doubt();
    } else doubt();
    open = [];
    kept.push(line);
    ended ||= line.value.t === 'ended';
  }
  // A piece at the very end needs no word here: without "ended" the last whole line is the last certain moment as it is.
  const events = kept.map(({ value }) => value);
  if (unsure < Infinity) Object.defineProperty(events, 'unsure', { value: unsure });
  return events;
}

/**
 * How a log ends. at: where what follows its last whole event begins; pieces: whether there is anything then; open: whether its
 * last line has no newline.
 */
function endOf(bytes) {
  const open = bytes.length > 0 && bytes.at(-1) !== NEWLINE;
  let end = open ? bytes.length : bytes.length - 1, pieces = false;
  while (end > 0) {
    const at = bytes.lastIndexOf(NEWLINE, end - 1) + 1, text = bytes.toString('utf8', at, end);
    if (text.trim()) {
      const value = valueOf(text);
      if (value !== null && !isMark(value)) return { at: Math.min(bytes.length, end + 1), pieces, open };
      pieces = true;
    }
    end = at - 1;
  }
  return { at: 0, pieces, open };
}

/**
 * What has to stand before the next line in a log that a broken write or a loss has changed: a newline, and the mark where
 * something can't be read, or where events are missing (short). before: how many events the log should have by now.
 */
function repair(bytes, line, { before, short = false }) {
  const { at, pieces, open } = endOf(bytes), newline = open ? '\n' : '';
  if (!line || (!pieces && !short)) return newline;
  return `${newline}${MARK}${Math.max(0, bytes.length - at) + newline.length},"next":"${hash(line)}","before":${before}}\n`;
}

module.exports = { readLog, endOf, repair, isMark };
