'use strict';

/**
 * events.jsonl of the call being recorded. It has one writer, from Start until "ended" is in it: a thread of its own
 * (live-saves.js), or the main thread, which makes the file and takes over where there is no thread. Lines are added without a lock, which the recording claim makes safe, and never
 * make the call's folder. A line that can't be written is thrown back, and the caller keeps it.
 *
 * Whose folder it is has three answers. This call's: write. Another call's, by its own record, or gone: the recorder
 * goes on in a new folder (moveCall). Nobody can tell now: a line is still added, so that no doubt costs an ordinary
 * call its words, but no file takes the place of one that is there.
 */

const fs = require('node:fs');
const path = require('node:path');
const Gate = require('./meeting-guard');
const Claim = require('./recording-owner');
const drive = require('./drive');
const Info = require('./meeting-info');
const T = require('./transcript');
const store = require('./store');
const { stat, identify, absent, missingFor } = require('./file-id');
const { fail } = require('./meeting-lock');
const { endOf, repair } = require('./log-lines');

const { O_APPEND, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
const MODE = 0o600;

class CallLog {
  /** Start makes the file, inside the claim's lock, after the claim. c: the call. record: gives its record as it is in memory. lines: what it starts with. */
  constructor(c, record, lines = []) {
    this.record = record;
    const { id, root, dir, key, tombstone, marker, claim } = c;
    // Without a list of calls yet, only the calls folder itself says that a call is gone.
    this.call = { id, root, dir, key, tombstone, marker, claim, listed: !absent(path.join(root, 'index.md')), who: { source: c.source, ...Gate.whoIs(record()) } };
    this.file = path.join(dir, 'events.jsonl');
    this.lines = [...lines]; // everything written, for as long as the call lasts: the file can be lost meanwhile
    const text = this.text();
    this.size = BigInt(Buffer.byteLength(text));
    fs.writeFileSync(this.file, text, { mode: MODE, flag: O_APPEND | O_WRONLY | O_CREAT | O_EXCL, flush: Boolean(text) });
  }

  /** For the thread that writes from now on, which makes the same log of it (over). */
  state() { return { call: this.call, file: this.file, lines: this.lines, size: this.size }; }
  static over(state) { return Object.assign(Object.create(CallLog.prototype), state); }

  /** Lines that the thread has written. size: the log's by then. */
  took(lines, size = this.size) {
    this.lines.push(...lines);
    this.size = size;
  }

  /**
   * A write of these lines broke off, or the thread ended in it. What is so is read from the file alone, as nobody can say
   * where that write began. Answers how many of the lines are in it (they count as written), and whether it ends with
   * something else than a whole line: a piece, a mark (log-lines.js), or a line that lacks only its newline. Null while the
   * file isn't there: it can come back, with a drive, or restore() makes it again.
   */
  catchUp(lines) {
    if (absent(this.file)) return null;
    const bytes = fs.readFileSync(this.file), there = bytes.toString('utf8').split('\n');
    let known = 0, written = 0;
    for (const line of there) { // pieces of an earlier try and marks can stand between them
      if (!line) continue;
      if (line === this.lines[known]) known += 1;
      else if (line === lines[written]) written += 1;
    }
    // A file that lacks an earlier line stays shorter than it should be, so that restore() still sees it.
    const size = BigInt(bytes.length) + (known < this.lines.length ? 1n : 0n);
    this.took(lines.slice(0, written), size);
    const { pieces, open } = endOf(bytes);
    return { written, part: pieces || open };
  }

  /** After Stop: whether the folder still holds this call, not finished. Throws while nobody can tell. */
  unfinished(record) {
    const info = store.readInfo(path.join(this.call.dir, 'info.json'));
    if (info === store.READ_BUSY || (!info && !Gate.gone(this.call.id))) throw Object.assign(new Error('Meeting busy'), { code: 'EBUSY' });
    return info?.status === 'recording' && info.capture_session_id === record.capture_session_id && info.started_at === record.started_at;
  }

  /** The guard's check, with the claim as second proof. If one of claim and record was lost, it is written again first. */
  check() {
    try { return Gate.check(this.call); }
    catch { Claim.mend(this.call, this.record()); }
    Gate.check(this.call);
  }

  text() { return this.lines.map(line => line + '\n').join(''); }

  /** Why the call can't stay in its folder: 'replaced', when a whole record there names another recording, or 'gone'. Null whenever that can't be told. */
  lost() {
    const { id, dir, who, listed } = this.call;
    try {
      Gate.notDeleting(id);
      if (Gate.gone(id) || (!listed && missingFor(dir)?.ms >= Gate.GONE_MS)) return 'gone';
      const info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8')), now = { id: info.meeting_id, ...Gate.whoIs(info) };
      return ['id', 'session', 'started'].some(key => now[key] && now[key] !== { id, ...who }[key]) ? 'replaced' : null;
    } catch { return null; }
  }

  /** True for this call's folder, false when nobody can tell now. Throws for another call's, and for one that is being deleted. */
  sure() {
    try {
      this.check();
      return true;
    } catch {
      Gate.notDeleting(this.call.id);
      if (this.lost()) fail('EANOTHER');
      return false;
    }
  }

  /** Writes a file of the live call whole or not at all, and never makes its folder. */
  put(file, text, { flush = false } = {}) {
    const temp = Gate.tempName(this.call, this.call.dir);
    try {
      fs.writeFileSync(temp, text, { mode: MODE, flag: 'wx', flush });
      if (!this.sure()) fail();
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* swept with the call's other leftovers */ }
      throw error;
    }
  }

  /** The log was lost or cut short during the call. Everything this call has written goes back first. */
  restore() {
    const text = this.text();
    this.put(this.file, text, { flush: true });
    this.size = BigInt(Buffer.byteLength(text));
  }

  /** The file, opened first and then checked: whatever comes into the folder's place after that doesn't get the line. */
  open() {
    let fd = null;
    try { fd = fs.openSync(this.file, O_APPEND | O_RDWR | O_NOFOLLOW); }
    catch (error) { if (error.code !== 'ENOENT' || !absent(this.file)) throw error; }
    try {
      const sure = this.sure();
      if (fd === null) return sure ? null : fail();
      const opened = fs.fstatSync(fd, { bigint: true });
      // Where numbers mean something, the opened file also has to be the one in the checked folder.
      if (!opened.isFile() || (sure && drive.verdict(this.call.root)?.steady && identify(stat(this.file)) !== identify(opened))) fail();
      const whole = !sure || opened.size >= this.size ? fd : null;
      this.short = whole !== null && opened.size < this.size;
      if (whole !== null) fd = null;
      return whole;
    } finally { if (fd !== null) fs.closeSync(fd); }
  }

  /**
   * Adds lines, in one write. afterPart: the last try may have left part of one, so these start on a line of their own. Then,
   * and in a log that has lost lines and can't be made again now, a mark goes before them (log-lines.js).
   * "ended" says that the log is whole, so it isn't added to one that has lost lines and can't be made again now.
   * When the write breaks off, the error says how many whole lines are in the file (written) and whether the
   * file ends with a piece of one (part); or doubt, when that can't be read now: then catchUp is asked before the next try.
   */
  append(lines, { afterPart = false } = {}) {
    lines = [].concat(lines);
    let fd = this.open();
    if (fd === null) {
      this.restore(); // only this one file is made again
      afterPart = false;
      fd = this.open() ?? fail();
    }
    try {
      const end = this.short ? lines.findIndex((line) => line.includes('"t":"ended"')) : -1; // in what somebody said, these quotes would be escaped
      if (end === 0) fail();
      if (end > 0) {
        this.append(lines.slice(0, end), { afterPart });
        throw Object.assign(new Error('The log has lost lines'), { code: 'EBUSY', written: end, part: false });
      }
      const before = afterPart || this.short ? repair(fs.readFileSync(fd), lines[0], { before: this.lines.length, short: this.short }) : '';
      const text = before + lines.map((line) => line + '\n').join('');
      try { fs.writeFileSync(fd, text); }
      catch (error) {
        let there = null;
        try { there = this.catchUp(lines); } catch { /* not now */ }
        Object.assign(error, there ?? { doubt: true });
        throw error;
      }
      this.took(lines, this.size + BigInt(Buffer.byteLength(text))); // what this call wrote, wherever that went: a shorter file has lost some of it
    } finally { fs.closeSync(fd); }
  }

  /** Everything written so far is on the drive, also after a power cut. */
  flush() {
    const fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

const plain = (error) => ({ message: String(error?.message || error), name: error?.name, code: error?.code, syscall: error?.syscall });

/**
 * One turn of writing for the call being recorded, wherever its writer is: first the lines that wait, in their order, then
 * its record, then transcript.md with the lines that are in the log. Plain data in and out, and it never throws.
 *
 * job: info, the record as it is in memory; lines; afterPart; save: { base, source } when the record is to be saved; page:
 * { title, startedAt, durationSec } for transcript.md; late: "ended" came too late for Stop, so the call may be finished
 * already; last: the call is ending; again: a write of these lines ended without an answer.
 *
 * Answers written, how many lines are in the file; part, whether a piece of the next one is; record, what info.json says
 * now; page, true once written; error, recordError and pageError; over, when the call was finished already; and lost, why
 * the call can't stay in its folder.
 */
function turn(log, { info, lines, afterPart = false, save, page, late, last, again }) {
  const out = { written: 0, part: afterPart, again };
  const at = performance.now();
  const attempt = (key, run) => {
    try { run(); } catch (error) { out[key] = plain(error); }
  };
  log.record = () => info;
  attempt('error', () => {
    if (late) {
      out.lost = log.lost();
      if (out.lost) fail();
      if (!log.unfinished(info)) return void (out.over = true);
    }
    const there = again && lines.length ? log.catchUp(lines) : null;
    if (again && lines.length) Object.assign(out, there ? { ...there, again: false } : { part: true }); // no file: it can come back, with a piece or the lines
    const left = lines.slice(out.written);
    if (!left.length && !out.part) return; // a last line that lacks only its newline still gets it
    try { log.append(left, { afterPart: out.part }); }
    catch (error) {
      out.again = error.part === undefined && Boolean(out.again || error.doubt);
      out.written += error.written ?? 0;
      out.part = error.part ?? out.part; // a full disk can leave part of a line: the next try starts a new one
      throw error;
    }
    Object.assign(out, { again: false, part: false, written: lines.length });
  });
  if (save && !out.over) attempt('recordError', () => {
    const next = Info.restore(save.base, save.source);
    for (const key of Object.keys(next)) if (!Object.hasOwn(info, key)) delete next[key];
    Info.commit(path.join(log.call.dir, 'info.json'), Object.assign(next, info), { claim: log.call.claim });
    out.record = Info.base(next);
    out.recordMs = Math.round(performance.now() - at);
  });
  // Never ahead of the log: a line that is still to be written isn't shown.
  if (page && !out.over) attempt('pageError', () => {
    const { title, startedAt, durationSec } = page;
    log.put(path.join(log.call.dir, 'transcript.md'),
      T.renderTranscriptMarkdown({ title, startedAt, durationSec, live: true }, T.linesFrom(log.lines.map((line) => JSON.parse(line)), startedAt)));
    out.page = true;
  });
  if (last || out.error || out.recordError || out.pageError) out.lost ??= log.lost();
  out.size = log.size;
  return out;
}

module.exports = { CallLog, turn };
