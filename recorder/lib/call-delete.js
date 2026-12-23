'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('node:crypto');
const P = require('./paths');
const store = require('./store');
const local = require('./delete-local');
const { callInfo } = require('./app-data');
const { MediaJob, MediaPaused } = require('./media-job');
const { isAuthError } = require('./videodb');

// Only fixed categories reach diagnostics. Even an error code or a journal
// field can contain private data, so never log either value directly.
function failureClass(error, rec, owner) {
  const code = error?.cause?.code || error?.code;
  const status = Number(error?.response?.status || error?.status || error?.statusCode);
  if (['auth', 'busy', 'not_found', 'network', 'unknown_media'].includes(code)) return code;
  if (['timeout', 'ETIMEDOUT', 'ECONNABORTED'].includes(code) || error?.name === 'TimeoutError' || status === 408 || status === 504) return 'timeout';
  // The SDK wraps Axios timeouts without retaining the transport code.
  if (/Request failed: timeout of \d+ms exceeded/i.test(error?.message || '')) return 'timeout';
  if (store.TRANSIENT_IO.has(code)) return 'busy';
  if (code === 'ENOENT' || status === 404) return 'not_found';
  if (code === 'signed_out' || error?.denied || status === 403 || status === 401 || isAuthError(error)) return 'auth';
  if (error instanceof MediaPaused) {
    const account = rec.pages.owner();
    return !account || (owner && owner !== account) ? 'auth' : 'unknown_media';
  }
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code) ||
      status >= 500 || /fetch failed|network|socket hang up|request failed/i.test(error?.message || '')) return 'network';
  return 'unknown';
}

function failed(code) {
  return Object.assign(new Error('Call deletion failed'), { code });
}

// Earlier versions discarded the track list on a failed mix and the
// upload handle on timeout. Absence in those records is not proof of removal.
function unknownMedia(exp) {
  if (!exp) return false;
  if (exp.media_unknown) return true;
  if (exp.reason === 'mix_failed' && !exp.tracks?.some(track => track.asset_id)) return true;
  if (exp.source === 'mix' && exp.reason === 'no_audio' && !exp.tracks) return true;
  return exp.save?.reason === 'timeout' && !exp.video_id && !exp.save.job_url && !exp.save.no_job;
}

// A timed-out mix can still have live jobs under resume. A status read
// must never start a replacement export or upload just to delete a call.
function media(info, entry) {
  const ids = new Set([info.export?.video_id, info.label?.video_id, ...Object.values(entry.resolved || {})]);
  const jobs = new Map();
  const check = (kind, url) => {
    if (!url) throw failed('unknown_media');
    const key = hash('sha256', kind + ':' + url);
    if (!Object.hasOwn(entry.resolved || {}, key)) jobs.set(key, { kind, url });
  };
  function collect(exp) {
    if (!exp) return;
    if (unknownMedia(exp)) throw failed('unknown_media');
    ids.add(exp.video_id);
    for (const track of exp.tracks || []) {
      ids.add(track.asset_id);
      if (!track.asset_id && track.job_url) check('export', track.job_url);
    }
    if (exp.render?.job_url) check('render', exp.render.job_url);
    if (exp.save?.stage === 'video' && !exp.video_id) check('upload', exp.save.job_url);
    if (exp.save?.stage === 'file' && exp.save.job_url) check('download', exp.save.job_url);
    collect(exp.resume);
    collect(exp.result);
  }
  collect(info.export);
  return { jobs, remaining: [...ids].filter(id => id && !entry.removed.includes(id)) };
}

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

// Only a confirmation in this installation can authorize automatic deletion.
// Never take a deletion instruction from a meeting folder imported or synced from elsewhere.
class CallDeletes {
  constructor(rec) {
    this.rec = rec;
    this.attempt = 0;
    this.dir = path.join(rec.d.dataDir, 'deletions');
    this.pending = new Map();
    this.checking = new Map();
    this.probes = new Set();
    this.deferred = new Map();
    this.delayed = new Map();
    this.blocked = new Set();
    this.running = new Map();
  }

  file(id) {
    return path.join(this.dir, hash('sha256', id) + '.json');
  }

  // A probe can hold background work without attaching a deletion to an unverified row.
  state(id) {
    if (!P.isMeetingId(id)) return;
    const file = this.file(id);
    return this.probes.has(file) || this.blocked.has(file) ? 'deleting' : this.rowState(id);
  }

  rowState(id) {
    return this.running.has(id) ? 'deleting' : this.pending.get(id)?.step;
  }

  // Keep the normal launch continuation separate from the 500 ms guard.
  // If the delayed pass finds a replacement, it still needs to resume.
  waitForProbe(id) {
    const file = this.file(id);
    if (!this.probes.has(file) && !this.blocked.has(file)) return;
    if (this.deferred.has(file)) return;
    const { promise, resolve } = Promise.withResolvers();
    this.deferred.set(file, resolve);
    return promise;
  }

  release(file) {
    this.deferred.get(file)?.();
    this.deferred.delete(file);
  }

  cancel(file) {
    clearTimeout(this.delayed.get(file));
    this.delayed.delete(file);
  }

  close() {
    for (const file of this.delayed.keys()) this.cancel(file);
    this.deferred.clear();
  }

  // The directory listing only discovers orphans. Never make a normal meeting
  // wait for it, or probe a journal from both routes in the same pass.
  resume(ids = P.listMeetingIds(this.rec.d.dataDir)) {
    const known = new Set();
    for (const id of ids) {
      const file = this.file(id);
      known.add(file);
      this.probe(file, id);
    }
    this.discover(known);
  }

  discover(known, background = false) {
    this.bounded(this.dir, undefined, background, () => {
      let names;
      try {
        names = fs.readdirSync(this.dir);
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = path.join(this.dir, name);
        if (!known.has(file)) this.probe(file);
      }
    }, () => this.discover(known, true));
  }

  current(file, entry) {
    if (this.rec.closed || this.rec.quitting || this.rec.m?.id === entry.id) throw failed('busy');
    local.verify(file, entry);
    return local.inspect(this.rec, entry);
  }

  probe(file, id, background = false, generation = this.pending.get(id)?.generation) {
    if (this.running.has(id)) return;
    this.bounded(file, id, background, () => {
      const entry = local.journal(file);
      if (!entry) {
        if (generation) throw failed('not_found');
        return;
      }
      if (!P.isMeetingId(entry.id) || this.file(entry.id) !== file) throw failed('unknown');
      id = entry.id;
      generation ??= this.pending.get(id)?.generation;
      if (generation && generation !== entry.generation) throw failed('unknown');
      generation = entry.generation;
      if (this.running.has(id)) return;
      local.probe(this.rec, entry);
      // Keep the final generation and identity reads inside this deadline.
      // The consumer admits the verified entry synchronously.
      this.current(file, entry);
      return entry;
    }, () => this.probe(file, id, true, generation));
  }

  // One bounded foreground read and one delayed pass. Do not keep polling a
  // locked profile, or fall through to export recovery while it is ambiguous.
  bounded(file, id, background, read, retry) {
    if (this.probes.has(file) || this.rec.closed || this.rec.quitting) return;
    this.cancel(file);
    this.probes.add(file);
    const end = performance.now() + 500;
    let exhausted = false;
    const consume = result => {
      this.probes.delete(file);
      this.checking.delete(id);
      this.blocked.delete(file);
      if (result?.error) {
        if (result.error instanceof local.Replacement) {
          this.pending.delete(id);
        } else if (file !== this.dir) {
          this.blocked.add(file);
        }
        this.probeFailure(result.error);
      } else if (result) {
        this.start(result.id, false, { resumed: true, entry: result });
      }
      if (!this.blocked.has(file)) this.release(file);
    };
    const check = store.withInfo(file, consume, {
      cancelled: () => this.rec.closed || this.rec.quitting,
      deadline: () => end,
      read: () => {
        try {
          exhausted = false;
          return read();
        } catch (error) {
          if (!store.TRANSIENT_IO.has(error.code)) return { error };
          exhausted = true;
          return store.READ_BUSY;
        }
      },
    });
    if (!check) return;
    const wait = check.finally(() => {
      this.probes.delete(file);
      this.checking.delete(id);
      if (this.rec.closed || this.rec.quitting) return;
      if (exhausted) {
        if (file !== this.dir) this.blocked.add(file);
        if (background) this.probeFailure(failed('busy'));
        else this.delayed.set(file, setTimeout(retry, 2500).unref());
      }
      this.rec.d.callsChanged?.();
    });
    if (id) this.checking.set(id, wait);
  }

  probeFailure(error) {
    try {
      this.rec.log('warn', 'call delete step', {
        attempt: ++this.attempt, step: 'resume', outcome: 'failed', error_class: failureClass(error, this.rec),
      });
    } catch { /* A diagnostic must never interrupt recovery. */ }
  }

  retry() {
    this.resume(new Set([...this.pending.keys(), ...P.listMeetingIds(this.rec.d.dataDir)]));
  }

  start(id, confirmed = false, { resumed = false, entry } = {}) {
    if (this.running.has(id)) return this.running.get(id);
    const attempt = ++this.attempt;
    const log = (msg, fields = {}) => {
      try {
        this.rec.log(fields.outcome === 'failed' ? 'warn' : 'info', msg, { attempt, ...fields });
      } catch { /* Diagnostics must never interrupt deletion. */ }
    };
    const reject = error => {
      log('call delete step', { step: 'confirm', outcome: 'failed', error_class: failureClass(error, this.rec) });
      return { ok: false, accepted: false };
    };
    if (!P.isMeetingId(id)) return reject();
    const file = this.file(id);
    if (this.probes.has(file)) return reject(failed('busy'));
    this.cancel(file);
    const current = () => this.current(file, entry);
    try {
      if (!entry && this.blocked.has(file)) entry = local.journal(file);
      if (entry || this.pending.has(id)) {
        entry ??= local.journal(file);
        const existing = this.pending.get(id);
        if (!entry || entry.id !== id || (existing && existing.generation !== entry.generation)) return reject();
        if (!resumed) current();
      } else {
        if (!confirmed || this.rec.closed || this.rec.quitting ||
            this.rec.m?.id === id || local.journal(file)) return reject();
        // A writer already on the wire cannot use a later confirmation's
        // metadata proof. Let it finish before taking the snapshot.
        const { saveChecks, exportChecks, mediaWrites, pages } = this.rec;
        if (saveChecks?.has(id) || exportChecks?.has(id) || pages?.hasWriter?.(id) ||
            (mediaWrites && [...mediaWrites].some(job => job.id === id))) return reject(failed('busy'));
        const call = callInfo(this.rec.d.dataDir, id, store.readJsonStrict);
        if (!call) return reject();
        entry = local.confirmation(id, call.dir, call.info);
        local.inspect(this.rec, entry);
        store.writeJson(file, entry);
      }
    } catch (error) {
      if (error instanceof local.Replacement) this.pending.delete(id);
      return reject(error);
    }
    this.blocked.delete(file);
    this.pending.set(id, entry);
    this.release(file);
    this.rec.writing?.get(id)?.abort();
    const done = step => log('call delete step', { step, outcome: 'ok' });
    const task = Promise.resolve().then(async () => {
      log(resumed ? 'call delete resumed' : 'call delete started');
      try {
        await this.remove(entry, done, current);
        this.pending.delete(id);
        done('local');
        log('call delete finished', { outcome: 'ok' });
        return { ok: true, accepted: true };
      } catch (error) {
        if (error instanceof local.Replacement) this.pending.delete(id);
        const step = ['page', 'media', 'local'].includes(entry.step) ? entry.step : 'unknown';
        log('call delete step', { step, outcome: 'failed', error_class: failureClass(error, this.rec, entry.owner) });
        log('call delete finished', { outcome: 'failed' });
        return { ok: false, accepted: true };
      }
    }).finally(() => {
      this.running.delete(id);
      this.rec.d.callsChanged?.();
    });
    this.running.set(id, task);
    this.rec.d.callsChanged?.();
    return task;
  }

  async remove(entry, done, current) {
    const { rec } = this;
    const { id } = entry;
    const file = this.file(id);
    const save = () => {
      local.verify(file, entry);
      store.writeJson(file, entry);
    };
    const snapshot = current();
    if (entry.step === 'page' && entry.pageLock) local.releasePageLock(snapshot.dir, entry.pageLock);
    local.settleMetadata(entry, snapshot, save);
    const { info } = snapshot;
    rec.clearLabelRetry(id);
    rec.pendingRenames.delete(id);
    if (entry.step !== 'local') {
      await this.remote(entry, info, current, save, done);
      current();
      entry.step = 'local';
      save();
    }
    local.cleanup(rec, entry, current, save);
    local.verify(file, entry);
    fs.unlinkSync(file);
    rec.indexRecording(id, {});
    if (info) rec.sessions.delete(info.capture_session_id);
    if (rec.lastMeeting?.id === id) rec.lastMeeting = null;
  }

  async remote(entry, info, current, save, done) {
    const { rec } = this;
    const { id } = entry;
    const writeInfo = (...args) => local.writeMetadata(entry, current, save, ...args);
    if (entry.step === 'page') {
      if (info.media_owner && rec.pages.owner() !== info.media_owner && (info.shared_page || info.page_pending)) throw failed('signed_out');
      if (info.shared_page || info.page_pending || info.page_creation || rec.pages.hasWork(id)) {
        let reason;
        const result = await rec.pages.remove(id, {
          writeInfo, checkCurrent: current,
          onLock: holder => {
            entry.pageLock = local.pageLock(current().dir, holder);
            save();
          },
          receiptWrite: (target, source) => local.receiptWrite(entry, current, save, target, source),
          timeoutMs: rec.t.deletePageMs ?? 30_000,
          onError: error => { reason = failureClass(error, rec, entry.owner); },
        });
        if (!result?.ok && !current().info.page_removed) throw failed(reason || result?.status);
      }
      done('page');
      delete entry.pageLock;
      entry.step = 'media';
      save();
    }
    // The upload reply can be durable while info.json still says file.
    // Replay only the receipt, never the request, before inspecting the stage.
    const job = new MediaJob(rec, id, current().info, { readCurrent: store.readJsonStrict, writeInfo });
    try {
      await job.recover();
    } finally {
      rec.mediaWrites.delete(job);
    }
    const latest = job.current(current().info);
    if (latest.shared_page || latest.page_pending || latest.media_pending) throw failed('unknown_media');
    const { jobs, remaining } = media(latest, entry);
    if (jobs.size || remaining.length) {
      await job.verifyOwner({ explicit: true });
      // A verified legacy capture gains a media owner during the lookup.
      entry.owner = job.guard().media_owner;
      current();
      save();
      const client = await rec.client();
      if (!client) throw failed('signed_out');
      const guard = () => {
        current();
        job.guard(client.apiKey);
      };
      for (const [key, pending] of jobs) {
        guard();
        const asset = await resolveJob(client, pending);
        guard();
        // Keep the answer even if a later deletion fails and the job expires.
        entry.resolved ??= {};
        entry.resolved[key] = asset;
        save();
      }
      for (const asset of media(latest, entry).remaining) {
        guard();
        await client.deleteAsset(latest.collection_id, asset, guard);
        guard();
        entry.removed.push(asset);
        save();
      }
    }
    const final = current().info;
    const left = media(final, entry);
    if (final.shared_page || final.page_pending || final.media_pending || left.jobs.size || left.remaining.length) throw new Error('Call changed');
    if (entry.step === 'media') done('media');
  }
}

module.exports = { CallDeletes, unknownMedia };
