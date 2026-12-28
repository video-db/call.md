'use strict';

/**
 * The main thread's side of a Delete. The disk is only touched in the call thread (delete-thread.js); what VideoDB is
 * asked is asked here. One Delete, in order:
 *
 *   look      the call thread says whether the call may be deleted and what that is. Nothing has changed yet.
 *   confirm   VideoDB answers for the account, the collection and what finished work made. Any other answer refuses.
 *   aside     the journal, the marker, and the call's folder is moved away. Until the first request it can be put back.
 *   online    the page, then each recording: the intent is saved, account and target are checked, then it is asked for.
 *   files     what this profile keeps elsewhere about the call, then its files, and the journal last.
 *
 * After a crash only the journal continues a Delete (resume). While a recording needs the app, a new Delete is refused
 * and one under way waits.
 */

const path = require('node:path');
const P = require('./paths');
const store = require('./store');
const { deadline } = require('./deadline');
const { rowOf } = require('./delete-checks');
const { lasting } = require('./delete-files');
const { DeleteJournal } = require('./delete-journal');
const { stat } = require('./file-id');
const Gate = require('./meeting-guard');
const { MediaPaused } = require('./media-job');
const { isAuthError } = require('./videodb');

const REQUEST_MS = 30_000;
const PAGE = 'page';

const failed = (code, message = 'The call was not deleted') => Object.assign(new Error(message), { code });

const statusOf = error => Number(error?.response?.status || error?.status || error?.statusCode);

/** A fixed category for the log. An error's own words and codes can hold private data, so neither is ever logged. */
function failureClass(error) {
  const code = error?.cause?.code || error?.code;
  const status = statusOf(error);
  if (code === 'EREFUSED') return 'changed';
  if (['auth', 'busy', 'network', 'unknown_media', 'unavailable', 'damaged'].includes(code)) return code;
  if (['timeout', 'ETIMEDOUT', 'ECONNABORTED'].includes(code) || error?.name === 'TimeoutError' || status === 408 || status === 504 ||
      /Request failed: timeout of \d+ms exceeded/i.test(error?.message || '')) return 'timeout'; // the SDK drops the transport's code
  if (store.TRANSIENT_IO.has(code) || ['ESTUCK', 'ECLOSED', 'ERECORDING'].includes(code)) return 'busy';
  if (code === 'ENOENT' || status === 404) return 'not_found';
  if (code === 'signed_out' || error instanceof MediaPaused || status === 401 || status === 403 || isAuthError(error)) return 'auth';
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code) ||
      status >= 500 || /fetch failed|network|socket hang up|request failed/i.test(error?.message || '')) return 'network';
  return 'unknown';
}
/** What the person is told when the call was left as it is (ui/delete-words.js). */
const REASON = { busy: 'busy', unavailable: 'unavailable', unknown_media: 'unmatched', auth: 'no_access' };

/** The id that finished work made, or null when it made nothing. Only reads: it never starts the work again. */
async function resolveJob(client, { kind, url }) {
  let result;
  try {
    result = await client[kind + 'Status'](url);
  } catch (error) {
    if (error.terminalJob) return null;
    throw error;
  }
  if (kind === 'export') {
    if (result.state === 'none') return null;
    if (result.state === 'ready' && result.assetId) return result.assetId;
  } else if (result.status === 'done') {
    if (kind !== 'upload') return null;
    if (result.videoId) return result.videoId;
  }
  throw failed('unknown_media');
}

/**
 * Where a Delete that didn't finish stopped: 'untouched' before the first request, 'page' when nobody knows whether the
 * page is gone, 'media' when that is so for a recording, or 'local' when only files are left.
 */
function stepOf({ phase, page, gone }) {
  if (phase === 'files') return 'local';
  if (phase !== 'online') return 'untouched';
  return page !== null && !gone.includes(PAGE) ? 'page' : 'media';
}

/** What a Delete under way works on. Its journal has the ids: VideoDB may have named a video that the record didn't. */
const found = assets => ({ video: assets.some(id => id.startsWith('m-')), sounds: assets.some(id => !id.startsWith('m-')) });

class CallDeletes {
  /** rec: the recorder. module: delete-module.js, or null where Delete can't run. */
  constructor(rec, module = null) {
    this.rec = rec;
    this.module = module;
    this.attempt = 0;
    this.entries = new Map(); // call -> its journal, as last seen
    this.running = new Map(); // call -> the Delete at work
    this.held = new Map(); // key of a journal nobody has checked yet -> what it says, for the list only, or null
    this.damaged = new Map(); // key of a journal that nobody may act on -> { id, row } of its call that is aside, or null
    this.checking = new Map(); // call in the list whose journal nobody has checked yet -> until that is done
    this.waiting = []; // Deletes that go on once the recording is over
    this.reader = new DeleteJournal(rec.d.dataDir, { verify: file => stat(file) }); // names, and states for the list
  }

  get stopped() { return Boolean(this.rec.closed || this.rec.quitting); }

  /**
   * 'deleting', or what is left of a Delete that stopped, or 'unsure' when its journal is damaged: then nobody can tell
   * what was asked for. undefined: nobody deletes this call.
   */
  state(id) {
    if (this.running.has(id)) return 'deleting';
    if (this.entries.has(id)) return stepOf(this.entries.get(id));
    if ((!this.held.size && !this.damaged.size) || !P.isMeetingId(id)) return;
    const key = Gate.digest(id);
    return this.held.has(key) ? 'deleting' : this.damaged.has(key) ? 'unsure' : undefined;
  }

  /** Whether a name belongs to a call that has a journal. Throws when nobody can tell. */
  taken(id) { return this.reader.has(id); }

  // -------------------------------------------------------------- the list

  /** The Calls list with the calls that are being deleted: their folder is aside, so nothing else lists them. */
  rows(calls) {
    const rows = new Map(calls.map(row => {
      const deletion = this.state(row.id);
      return [row.id, deletion ? { ...row, deletion } : row];
    }));
    const add = (entry, deletion, more) => {
      const { what, ...row } = entry.row;
      rows.set(entry.id, { people: [], ...row, id: entry.id, state: 'none', deletion, deleteProof: entry.generation,
        deletes: { ...what, ...(entry.assets && found(entry.assets)) }, ...more });
    };
    for (const [key, entry] of this.held) if (entry && Gate.digest(entry.id) === key) add(entry, 'deleting', { deletionHeld: true });
    for (const [id, entry] of this.entries) add(entry, this.state(id));
    for (const call of this.damaged.values()) if (call && !rows.has(call.id)) add(call, 'unsure');
    return [...rows.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || b.id.localeCompare(a.id));
  }

  /** What is left of a call to read, from its folder as it is aside, or null when no Delete has it. */
  detail(id) {
    if (!this.state(id)) return null;
    const entry = this.entries.get(id), row = (entry ?? this.damaged.get(Gate.digest(id)))?.row;
    const bare = { readOnly: true, meetingId: id, title: row?.title ?? '', startedAt: row?.startedAt ?? null, durationSec: row?.durationSec ?? null,
      windowApp: row?.app ?? null, segments: [], people: [], summary: '', transcript: '' };
    try {
      const here = P.meetingDir(this.rec.d.dataDir, id); // where it is until it is set aside
      const aside = Gate.tombstonePath(id);
      const dir = entry ? [aside, here].find(at => stat(at) && lasting(Gate.fingerprint(at)) === entry.folder) : stat(here) || !row ? here : aside;
      const R = require('./review');
      const meeting = dir && R.loadMeeting(dir);
      if (!meeting?.info?.started_at) return bare;
      const { title, startedAt, durationSec, segments, people, windowApp, summary } = R.buildReview(meeting, { claudeApp: false });
      const saved = !summary && store.readJson(path.join(dir, 'summary.json'), null)?.summary;
      const lines = saved ? ['overview', 'keyPoints', 'decisions', 'actionItems'].flatMap(part => (Array.isArray(saved[part]) ? saved[part] : [])).map(item => item?.text) : [];
      return { ...bare, title, startedAt, durationSec, segments, people, windowApp,
        summary: summary || lines.filter(line => typeof line === 'string').join('\n'),
        transcript: segments.length ? '' : store.readText(path.join(dir, 'transcript.md')) };
    } catch {
      return bare; // its files are going, or held: the row's own words are enough
    }
  }

  // ------------------------------------------------------------- the launch

  /** At launch. Without a journal the disk module is never loaded. */
  resume(ids = P.listMeetingIds(this.rec.d.dataDir)) {
    let keys;
    try { keys = this.reader.keys(); } catch (error) {
      this.log('warn', 'call delete step', { step: 'resume', outcome: 'failed', error_class: failureClass(error) });
      return; // the marker and the moved folder still keep every writer out
    }
    for (const key of keys) {
      let entry = null;
      try { entry = this.reader.read(key); } catch { /* the call thread says what it is */ }
      this.held.set(key, entry);
    }
    if (!this.held.size) {
      // What a crash left of a first state: the call is as it was, and nothing else would look for this soon.
      try { this.reader.sweepAll(); } catch { /* the next launch, or the next Delete */ }
      return;
    }
    const done = this.recover();
    for (const id of ids) if (this.held.has(Gate.digest(id))) this.checking.set(id, done.then(() => this.running.get(id)).finally(() => this.checking.delete(id)));
  }

  /** Has the journals checked, and goes on with each. */
  recover() {
    return this.recovering ??= (async () => {
      const { entries, damaged } = await this.step('deleteList', { id: '' });
      for (const key of damaged) this.damage(key);
      for (const entry of entries) {
        this.entries.set(entry.id, entry);
        this.go(entry.id, { resumed: true });
      }
      this.held.clear(); // over since it was seen, or damaged
    })().catch(error => {
      if (this.stopped) return;
      this.log('warn', 'call delete step', { step: 'resume', outcome: 'failed', error_class: failureClass(error) });
      // What the journals say is shown, and "Try again" asks for them again. Nothing is done on that word.
      for (const [key, entry] of this.held) {
        if (entry) this.entries.set(entry.id, entry);
        else if (this.isDamaged(key)) this.damage(key);
        else continue;
        this.held.delete(key);
      }
    }).finally(() => {
      this.recovering = null;
      this.changed();
    });
  }

  isDamaged(key) {
    try { this.reader.read(key); return false; } catch (error) { return error.code === 'EDAMAGED'; }
  }

  /**
   * Nobody acts on this journal any more. The call that is aside stays in the list as long as its own record names it.
   * entry: the last state that was whole, when this launch has seen one.
   */
  damage(key, entry = null) {
    let call = entry && { id: entry.id, row: entry.row };
    try {
      const dir = Gate.asideOf(key), info = store.readJson(path.join(dir, 'info.json'), null);
      if (P.isMeetingId(info?.meeting_id) && Gate.digest(info.meeting_id) === key) call = { id: info.meeting_id, row: rowOf(info, dir) };
    } catch { /* it can't be read: what is known already has to do */ }
    this.damaged.set(key, call);
    this.log('warn', 'call delete step', { step: 'resume', outcome: 'failed', error_class: 'damaged' });
  }

  /** The network is back: every Delete that stopped goes on. */
  retry() {
    if (this.held.size) this.recover();
    for (const id of this.entries.keys()) if (!this.running.has(id)) this.go(id, { resumed: true });
  }

  /**
   * The recording that Deletes waited for is over (recorder.js recordingOver). A call that couldn't be put back while it
   * ran is put back now.
   */
  recordingOver() {
    for (const go of this.waiting.splice(0)) go();
    if (this.held.size) this.recover();
    for (const [id, entry] of this.entries) if (stepOf(entry) === 'untouched' && !this.running.has(id)) this.go(id, { resumed: true });
  }

  // --------------------------------------------------------------- a Delete

  /**
   * The person clicked Delete and confirmed it, or "Try again" on a Delete that stopped. proof: the folder that row was
   * read from, or its Delete. { ok, accepted, reason }: accepted false means that the call is as it was.
   */
  start(id, { confirmed = false, proof } = {}) {
    if (!P.isMeetingId(id)) return Promise.resolve({ ok: false, accepted: false });
    if (this.running.has(id)) return this.running.get(id);
    const entry = this.entries.get(id);
    if (entry) return proof === entry.generation ? this.go(id, { person: true }) : Promise.resolve({ ok: false, accepted: false });
    if (this.state(id)) return Promise.resolve({ ok: false, pending: true });
    if (!confirmed || typeof proof !== 'string' || !proof) return Promise.resolve({ ok: false, accepted: false });
    if (this.stopped || this.atWork(id)) return Promise.resolve({ ok: false, accepted: false, reason: 'busy' });
    return this.run(id, log => this.begin(id, proof, log));
  }

  go(id, { resumed = false, person = false } = {}) {
    if (this.running.has(id)) return this.running.get(id);
    return this.run(id, log => {
      log(resumed ? 'call delete resumed' : 'call delete started');
      return this.finish(id, { person, log });
    });
  }

  run(id, work) {
    const attempt = ++this.attempt;
    const log = (text, fields = {}) => this.log(fields.outcome === 'failed' ? 'warn' : 'info', text, { attempt, ...fields });
    // The row says "Deleting" and no other work of the call begins, from this moment on.
    const task = Promise.resolve().then(() => work(log)).finally(() => {
      this.running.delete(id);
      this.changed();
    });
    this.running.set(id, task);
    this.changed();
    return task;
  }

  /** Work on the call that isn't over, in this process. What the call's record says, the call thread checks. */
  atWork(id) {
    const { rec } = this, info = store.readJson(path.join(P.meetingDir(rec.d.dataDir, id), 'info.json'), null);
    const session = info?.capture_session_id;
    const maps = [rec.saveChecks, rec.exportChecks, rec.exportPolls, rec.savePolls, rec.clipChecks, rec.labelRetries, rec.storedReads,
      rec.headFills, rec.reviewJobs, rec.summaryJobs, rec.writing, rec.heldCalls];
    return !info || rec.m?.id === id || maps.some(work => work?.has(id)) || [...rec.unfinished].some(m => m.id === id) || [...rec.mediaWrites].some(job => job.id === id) ||
      [...rec.outcomeWaits || []].some(wait => wait.meetingId === id) || rec.pages.hasWriter(id) ||
      rec.writes.queue.some(task => task.job.id === id) || rec.stuckCalls().includes(id) ||
      Boolean(session && rec.delivery.holds(session));
  }

  /** A step of the call thread. wait: while a recording needs the app it waits, else it throws ERECORDING. */
  async step(name, job, { wait = true } = {}) {
    for (;;) {
      if (this.stopped) throw failed('ECLOSED');
      const opened = this.module ? await this.module.open() : { refused: 'unavailable' };
      if (opened.refused === 'unavailable') throw failed('unavailable');
      if (this.stopped) throw failed('ECLOSED');
      if (opened.module) {
        try { return await this.rec.writes.run(name, { ...job, module: opened.module }); } catch (error) {
          if (error.code === 'ENOADDON') throw failed('unavailable');
          if (error.code !== 'ERECORDING') throw error;
        }
      }
      if (!wait) throw failed('ERECORDING');
      if (this.rec.writes.recording) await new Promise(resolve => this.waiting.push(resolve));
    }
  }

  /** Until the call is set aside. Every way out of here but the last leaves it as it was. */
  async begin(id, source, log) {
    const refuse = (reason, error_class) => {
      log('call delete step', { step: 'confirm', outcome: 'failed', error_class });
      return { ok: false, accepted: false, reason };
    };
    let aside;
    try {
      const account = this.rec.pages.owner();
      const looked = await this.step('deleteCheck', { id, source, account }, { wait: false });
      if (looked.refused) return refuse(looked.refused, looked.refused);
      const assets = await this.confirm(id, looked);
      if (this.stopped) throw failed('ECLOSED');
      aside = await this.step('deleteAside', { id, source, account, looked, assets }, { wait: false });
    } catch (error) {
      const why = failureClass(error);
      this.holdUnsure(id, error);
      return refuse(error.reason ?? REASON[why] ?? 'failed', why);
    }
    if (aside.refused) return refuse(aside.refused, aside.refused);
    if (aside.pending) {
      // It is on the disk, and putting it back has to wait. The journal says so, also at the next launch.
      if (aside.entry) this.entries.set(id, aside.entry);
      else this.held.set(Gate.digest(id), null);
      return refuse('busy', 'busy');
    }
    this.entries.set(id, aside.entry);
    this.rec.pages.cancelQueued(id);
    log('call delete started');
    return this.finish(id, { log, fresh: true });
  }

  /**
   * The call thread got stuck or ended while it set the call aside, so nobody knows how far it came, and it may still
   * go on. With a journal on the disk the call stays held until the next launch, which puts it back.
   */
  holdUnsure(id, { code }) {
    if (!['ESTUCK', 'EUNSURE', 'ECLOSED'].includes(code)) return;
    const key = Gate.digest(id);
    let entry = null;
    try {
      if (!this.reader.has(id)) return;
      entry = this.reader.read(key);
    } catch { /* it can't be read now: held all the same */ }
    this.held.set(key, entry);
  }

  /** An account that can change while VideoDB is asked. Throws once it isn't the one the call belongs to. */
  guard(owner, generation = this.rec.balanceAccount) {
    return key => {
      if (this.stopped) throw failed('ECLOSED');
      if (!owner || generation !== this.rec.balanceAccount || this.rec.pages.owner(key) !== owner) throw failed('auth');
    };
  }
  async client() {
    const client = await deadline(this.rec.client(), this.limit, 'VideoDB did not answer');
    if (!client) throw failed('auth');
    return client;
  }
  get limit() { return this.rec.t.deleteRequestMs ?? REQUEST_MS; }

  /** Asks VideoDB for everything the call's record can't show by itself. Changes nothing. Answers the ids to delete. */
  async confirm(id, looked) {
    const { rec } = this, { owner, session, collection } = looked;
    if (!owner) return looked.assets; // nothing of this call was ever online
    const guard = this.guard(owner);
    guard();
    const dir = P.meetingDir(rec.d.dataDir, id), info = store.readJsonStrict(path.join(dir, 'info.json'));
    let page;
    try { page = rec.pages.deletionTarget(dir, id, { ...info, media_owner: owner }); } catch { throw failed('busy'); }
    if (page !== looked.page) throw failed('busy');
    const client = await this.client();
    const ask = async question => {
      guard(client.apiKey);
      const answer = await deadline(question(), this.limit, 'VideoDB did not answer');
      guard(client.apiKey);
      return answer;
    };
    try {
      if (collection) await ask(() => client.ownCollection(collection));
    } catch (error) {
      // The call's own account is signed in, so a "forbidden" says that the collection is gone. Signing in can't help.
      if (statusOf(error) === 403 && !looked.confirm) throw failed('unknown_media');
      throw error;
    }
    if (looked.sent && session) {
      // A session takes one recording, so a file that is still here would stay for good, without a word.
      const files = await rec.delivery.undelivered(session);
      guard(client.apiKey);
      if (files === null) throw failed('busy'); // the capture program can't say now
      if (files) throw Object.assign(failed('EREFUSED'), { reason: 'waiting' });
    }
    const assets = new Set(looked.assets);
    for (const job of looked.jobs) {
      const made = await ask(() => resolveJob(client, job));
      if (made) assets.add(made);
    }
    if (!session) {
      if (looked.file) throw failed('unknown_media'); // nothing says which video that became
      return [...assets];
    }
    // The session names the one video VideoDB made of it, also one that came when the app no longer waited for it, which
    // the call's record then doesn't know. Asked last, so that a file that was sent a moment ago counts.
    let video;
    try { video = await ask(() => client.sessionVideo(session, collection)); } catch (error) {
      if (statusOf(error) === 404) throw failed('unknown_media'); // nobody can say what was made
      throw error;
    }
    // The record names no account. VideoDB doesn't say whose a session is, so what counts is that this account can read
    // the collection and the session, and that the session names the recording that this call names too. It never names
    // one that was mixed from sound files.
    if (looked.confirm && !looked.assets.includes(video)) throw failed('unknown_media');
    // It was recorded into a file, and VideoDB has none.
    if (looked.file && !video) throw Object.assign(failed('EREFUSED'), { reason: 'other' });
    if (video) assets.add(video);
    return [...assets];
  }

  /** Goes on with a Delete whose journal is on the disk, wherever it stopped. fresh: the person clicked a moment ago. */
  async finish(id, { log, person = false, fresh = false }) {
    const done = step => log('call delete step', { step, outcome: 'ok' });
    try {
      let entry = this.entries.get(id);
      if (!fresh) {
        // Shown, but maybe not checked: when the disk module was off at launch. The call thread's word counts.
        const { entries, damaged } = await this.step('deleteList', { id: '' });
        if (damaged.includes(Gate.digest(id))) {
          this.damage(Gate.digest(id), entry);
          this.entries.delete(id);
          throw failed('damaged');
        }
        entry = entries.find(other => other.id === id) ?? null;
        if (!entry) return this.forget(id, null, log);
        this.entries.set(id, entry);
      }
      if (entry.phase === 'undoing' || (entry.phase === 'prepared' && !fresh)) {
        await this.step('deleteUndo', { id });
        this.entries.delete(id);
        log('call delete finished', { outcome: 'restored' });
        return { ok: false, accepted: true };
      }
      if (entry.phase !== 'files') entry = await this.online(entry, done);
      if (person) await this.step('deleteRelist', { id });
      this.rec.dropDeleted(entry); // before the journal goes: after a crash it is done again
      await this.step('deleteFiles', { id });
      done('local');
      return this.forget(id, entry, log);
    } catch (error) {
      const entry = this.entries.get(id);
      const why = failureClass(error);
      log('call delete step', { step: entry ? stepOf(entry) : 'unknown', outcome: 'failed', error_class: why });
      log('call delete finished', { outcome: 'failed' });
      if (fresh && entry?.phase === 'prepared' && !this.stopped) {
        // Nothing was asked for yet: the call goes back to where it was.
        try {
          await this.step('deleteUndo', { id });
          this.entries.delete(id);
          return { ok: false, accepted: false, reason: REASON[why] ?? 'failed' };
        } catch { /* the row stays, and "Try again" or the next launch puts it back */ }
      }
      return { ok: false, accepted: true };
    }
  }

  /** Takes down the page, then deletes each recording. Every state is on the disk before the next request goes out. */
  async online(entry, done) {
    const { rec } = this;
    const save = async change => {
      const { id, generation, number } = entry;
      entry = await this.step('deleteSave', { id, generation, number, change });
      this.entries.set(id, entry);
    };
    const left = [...(entry.page === null ? [] : [PAGE]), ...entry.assets].filter(target => !entry.gone.includes(target));
    if (left.length) {
      const guard = this.guard(entry.owner);
      guard();
      const client = left.some(target => target !== PAGE) ? await this.client() : null;
      for (const target of left) {
        guard(client?.apiKey);
        if (!entry.asked.includes(target)) await save({ phase: 'online', asked: [...entry.asked, target] });
        let late = false;
        const now = key => {
          if (late) throw failed('timeout');
          guard(key);
        };
        try {
          await deadline(target === PAGE ? rec.pages.removeFor(now, entry.page)
            : client.deleteAsset(entry.collection, target, () => now(client.apiKey)), this.limit, 'VideoDB did not answer');
        } finally { late = true; }
        await save({ gone: [...entry.gone, target] });
        if (target === PAGE) done('page');
      }
    }
    await save({ phase: 'files' });
    done('media');
    return entry;
  }

  /** The end: the call is nowhere any more. */
  forget(id, entry, log) {
    if (entry) this.rec.forgetDeleted(entry);
    this.entries.delete(id);
    log('call delete finished', { outcome: 'ok' });
    return { ok: true, accepted: true };
  }

  changed() { if (!this.rec.closed) this.rec.d.callsChanged?.(); }
  log(...args) { try { this.rec.log(...args); } catch { /* a log line never stops a Delete */ } }
}

module.exports = { CallDeletes, failureClass };
