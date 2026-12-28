'use strict';

/**
 * events.jsonl of the call being recorded. It has one writer: the main thread, from Start until
 * "ended" is in it. Lines are added without a lock, which the recording claim makes safe, and never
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
const { stat, identify, absent, missingFor } = require('./file-id');
const { fail } = require('./meeting-lock');

const { O_APPEND, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
const MODE = 0o600;

class CallLog {
  /** Start makes the file, inside the claim's lock, after the claim. c: the call. record: gives its record as it is in memory. lines: what it starts with. */
  constructor(c, record, lines = []) {
    this.record = record;
    const { id, root, dir, key, tombstone, marker, claim } = c;
    // Without a list of calls yet, only the calls folder itself says that a call is gone.
    this.call = { id, root, dir, key, tombstone, marker, claim, listed: !absent(path.join(root, 'index.md')), who: { source: c.source, ...Gate.whoIs(record()) } };
    this.file = path.join(dir, 'events.jsonl');
    this.ended = false; // nothing new after "ended"
    this.lines = [...lines]; // everything written, for as long as the call lasts: the file can be lost meanwhile
    const text = this.text();
    this.size = BigInt(Buffer.byteLength(text));
    fs.writeFileSync(this.file, text, { mode: MODE, flag: O_APPEND | O_WRONLY | O_CREAT | O_EXCL, flush: Boolean(text) });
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
    try { fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_NOFOLLOW); }
    catch (error) { if (error.code !== 'ENOENT' || !absent(this.file)) throw error; }
    try {
      const sure = this.sure();
      if (fd === null) return sure ? null : fail();
      const opened = fs.fstatSync(fd, { bigint: true });
      // Where numbers mean something, the opened file also has to be the one in the checked folder.
      if (!opened.isFile() || (sure && drive.verdict(this.call.root)?.steady && identify(stat(this.file)) !== identify(opened))) fail();
      const whole = !sure || opened.size >= this.size ? fd : null;
      if (whole !== null) fd = null;
      return whole;
    } finally { if (fd !== null) fs.closeSync(fd); }
  }

  /** Adds a line. afterPart: the last try may have left part of one, so this starts on a line of its own. */
  append(line, { afterPart = false } = {}) {
    let fd = this.open();
    if (fd === null) {
      this.restore(); // only this one file is made again
      fd = this.open() ?? fail();
    }
    try {
      const text = (afterPart ? '\n' : '') + line + '\n';
      fs.writeFileSync(fd, text);
      this.lines.push(line);
      this.size += BigInt(Buffer.byteLength(text)); // what this call wrote, wherever that went: a shorter file has lost some of it
    } finally { fs.closeSync(fd); }
  }

  /** Everything written so far is on the drive, also after a power cut. */
  flush() {
    const fd = fs.openSync(this.file, O_APPEND | O_WRONLY | O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

module.exports = { CallLog };
