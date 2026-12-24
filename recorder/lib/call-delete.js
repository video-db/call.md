'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('node:crypto');
const P = require('./paths');
const store = require('./store');
const J = require('./delete-journal');
const local = require('./delete-local');
const G = require('./meeting-guard');
const R = require('./delete-reservation');
const { callInfo } = require('./app-data');
const { MediaJob, MediaPaused, MediaReceipt, revision } = require('./media-job');
const { isAuthError } = require('./videodb');

// Only fixed categories reach diagnostics. Even an error code or a journal
// field can contain private data, so never log either value directly.
function failureClass(error, rec, owner) {
  const code = error?.cause?.code || error?.code;
  const status = Number(error?.response?.status || error?.status || error?.statusCode);
  if (code === 'active_writer') return 'busy';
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
function media(info) {
  const ids = new Set([info.export?.video_id, info.label?.video_id]);
  const jobs = new Map();
  const check = (kind, url) => {
    if (typeof url !== 'string' || !/^https:\/\//.test(url) || !URL.canParse(url)) throw failed('unknown_media');
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw failed('unknown_media');
    const key = hash('sha256', kind + ':' + url);
    jobs.set(key, { kind, url });
  };
  function collect(exp) {
    if (!exp) return;
    if (exp.status === 'starting' || unknownMedia(exp)) throw failed('unknown_media');
    ids.add(exp.video_id);
    if (exp.label?.video_id) ids.add(exp.label.video_id);
    for (const track of exp.tracks || []) {
      if (unknownMedia(track) || (track.state === 'pending' && !track.job_url && !track.asset_id)) throw failed('unknown_media');
      ids.add(track.asset_id);
      if (!track.asset_id && track.job_url) check('export', track.job_url);
    }
    if (exp.render?.job_url) check('render', exp.render.job_url);
    if ((exp.save?.stage === 'video' || exp.save?.reason === 'timeout') && !exp.video_id && !exp.save.no_job && exp.save.stage !== 'file') check('upload', exp.save.job_url);
    if (exp.save?.stage === 'file' && exp.save.job_url) check('download', exp.save.job_url);
    collect(exp.resume);
    collect(exp.result);
  }
  collect(info.export);
  collect(info.label);
  for (const id of ids) if (id != null && !valid(id)) throw failed('unknown_media');
  return { jobs, remaining: [...ids].filter(Boolean) };
}

function valid(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);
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
    this.dir = P.deletionDir(rec.d.dataDir);
    this.views = new Map();
    this.heldRows = new Map();
    this.pending = new Map();
    this.checking = new Map();
    this.probes = new Set();
    this.deferred = new Map();
    this.delayed = new Map();
    this.blocked = new Set();
    this.detached = new Set();
    this.running = new Map();
  }

  tombstone(id) {
    return P.deletionFolder(id);
  }

  rows(calls) {
    const byId = new Map(calls.map(row => [row.id, row]));
    // A prepared call can still be at its original path. Only overlay
    // the listed capture that was confirmed, never a replacement.
    for (const { id, row, step, generation, proof } of this.heldRows.values()) {
      if (!byId.has(id) || (proof && byId.get(id).deleteProof === proof)) {
        byId.set(id, { ...row, deletion: step, deleteProof: generation });
      }
    }
    for (const [id, entry] of this.pending) {
      byId.set(id, { ...entry.row, deletion: this.rowState(id), deleteProof: entry.generation });
    }
    return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
  }

  detail(id) {
    const file = this.file(id);
    const entry = this.pending.get(id) || this.heldRows.get(file);
    if (!entry) return { ok: false };
    try {
      // Cleanup may already have removed the last notes file. A verified
      // checkpoint is sufficient for display, never for another unlink.
      const saved = this.verifyJournal(file, entry);
      if (saved.phase === 'cleanup' && saved.display) return saved.display;
      const view = local.display(local.inspect(entry));
      this.current(file, entry);
      this.views.set(entry.generation, view);
      return view;
    } catch (error) {
      if (store.TRANSIENT_IO.has(error.code)) return entry.display || this.views.get(entry.generation) || { ok: false };
      return { ok: false };
    }
  }

  file(id) {
    return P.deletionFile(this.rec.d.dataDir, id);
  }

  // A probe can hold background work without attaching a deletion to an unverified row.
  state(id) {
    if (!P.isMeetingId(id)) return;
    const file = this.file(id);
    if (this.detached.has(file)) return;
    if (this.heldRows.has(file)) return this.heldRows.get(file).step;
    return this.probes.has(file) || this.blocked.has(file) ? 'deleting' : this.rowState(id);
  }

  rowState(id) {
    if (!this.pending.has(id)) return;
    return this.running.has(id) ? 'deleting' : this.pending.get(id).step;
  }

  // Keep the normal launch continuation separate from the 500 ms guard.
  // If the delayed pass finds a replacement, it still needs to resume.
  waitForProbe(id) {
    const file = this.file(id);
    if (this.detached.has(file) || (!this.probes.has(file) && !this.blocked.has(file))) return;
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
    // Even if the private directory cannot be listed, a sibling name
    // identifies the one record to probe. The name alone grants no authority.
    this.siblings(known);
    this.discover(known);
  }

  siblings(known, background = false) {
    this.bounded(P.meetingsRoot(), undefined, background, () => {
      if (!J.stat(P.meetingsRoot())) return;
      for (const name of fs.readdirSync(P.meetingsRoot())) {
        if (!/^\.callmd-deleting-[a-f0-9]{64}$/.test(name)) continue;
        const file = path.join(this.dir, name.slice('.callmd-deleting-'.length) + '.json');
        if (!known.has(file)) this.probe(file);
        known.add(file);
      }
    }, () => this.siblings(known, true));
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
        const tmp = J.stage.exec(name);
        if (!tmp && !/^[a-f0-9]{64}\.json(?:\.finish|\.rollback)?$/.test(name)) continue;
        const file = path.join(this.dir, tmp ? tmp[1] + '.json' : name.replace(/\.(finish|rollback)$/, ''));
        if (!known.has(file)) this.probe(file);
        else if (tmp && !this.probes.has(file) && !J.read(file)) J.sweep(file);
        known.add(file);
      }
    }, () => this.discover(known, true));
  }

  verifyJournal(file, entry) {
    if (this.rec.closed || this.rec.quitting || this.rec.m?.id === entry.id) throw failed('busy');
    return J.current(file, entry);
  }

  current(file, entry) {
    this.verifyJournal(file, entry);
    return local.inspect(entry);
  }

  forget(entry) {
    const file = this.file(entry.id);
    this.pending.delete(entry.id);
    this.heldRows.delete(file);
    this.blocked.delete(file);
    this.detached.delete(file);
    this.views.delete(entry.generation);
    store.reserve(P.meetingDir(null, entry.id), false);
    this.release(file);
  }

  probe(file, id, background = false, generation = this.pending.get(id)?.generation ?? this.heldRows.get(file)?.generation) {
    if (this.running.has(id)) return;
    this.bounded(file, id, background, () => {
      const entry = J.read(file);
      if (!entry) {
        if (generation) throw failed('not_found');
        if (!id) J.sweep(file);
        return;
      }
      if (!P.isMeetingId(entry.id) || this.file(entry.id) !== file) throw failed('unknown');
      id = entry.id;
      generation ??= this.pending.get(id)?.generation;
      if (generation && generation !== entry.generation) throw failed('unknown');
      generation = entry.generation;
      if (this.running.has(id)) return;
      if (R.cleanupOnly(entry)) {
        try {
          G.withDelete(id, ctx => {
            if (ctx.source && ctx.source !== entry.capture) {
              // Old private evidence cannot hold up a replacement even
              // if unlinking the receipt itself needs another attempt.
              this.forget(entry);
              this.detached.add(file);
            }
            R.recover(ctx, file, entry);
          });
        } catch (error) {
          if (!this.detached.has(file) && entry.receipt === 'finish') this.heldRows.set(file, entry);
          throw error;
        }
        this.forget(entry);
        if (entry.receipt === 'finish') {
          const attempt = ++this.attempt;
          this.rec.log('info', 'call delete resumed', { attempt });
          this.rec.log('info', 'call delete step', { attempt, step: 'local', outcome: 'ok' });
          this.rec.log('info', 'call delete finished', { attempt, outcome: 'ok' });
        }
        this.rec.d.callsChanged?.();
        return;
      }
      // Keep the final generation and identity reads inside this deadline.
      // The consumer admits the verified entry synchronously.
      try {
        G.withDelete(id, () => this.current(file, entry));
      } catch (error) {
        if (error instanceof local.Replacement) throw error;
        if (store.TRANSIENT_IO.has(error.code)) this.heldRows.set(file, entry);
        else if (entry.phase === 'cleanup' && entry.display) return { error, held: entry };
        throw error;
      }
      return entry;
    }, () => this.probe(file, id, true, generation), end => J.preflight(J.location(file) || file, end));
  }

  // One bounded foreground read and one delayed pass. Do not keep polling a
  // locked profile, or fall through to export recovery while it is ambiguous.
  bounded(file, id, background, read, retry, preflight) {
    if (this.probes.has(file) || this.rec.closed || this.rec.quitting) return;
    this.cancel(file);
    this.probes.add(file);
    const end = performance.now() + 500;
    const consume = result => {
      this.probes.delete(file);
      this.checking.delete(id);
      this.blocked.delete(file);
      if (result?.held) this.heldRows.set(file, result.held);
      else this.heldRows.delete(file);
      if (result?.error) {
        if (result.error instanceof local.Replacement) {
          this.pending.delete(id);
          if (id) store.reserve(P.meetingDir(null, id), false);
        } else if (file !== this.dir) {
          this.blocked.add(file);
        }
        this.probeFailure(result.error);
      } else if (result) {
        this.start(result.id, false, { resumed: true, entry: result, background, end });
      }
      if (!this.blocked.has(file)) this.release(file);
    };
    const cancelled = () => this.rec.closed || this.rec.quitting;
    const run = async () => {
      let waiting = false;
      try {
        for (let delay = 10; !cancelled() && performance.now() < end; delay *= 2) {
          let result;
          try {
            const permissions = preflight?.(end);
            if (permissions) {
              waiting = true;
              await permissions;
              if (cancelled()) return;
            }
            result = J.within(end, read);
          } catch (error) {
            if (!store.TRANSIENT_IO.has(error.code)) return consume({ error });
            const left = end - performance.now();
            if (left <= 1) break;
            waiting = true;
            await new Promise(resolve => setTimeout(resolve, Math.min(delay, left)));
            continue;
          }
          return consume(result);
        }
        if (cancelled()) return;
        if (file !== this.dir) this.blocked.add(file);
        if (background) this.probeFailure(failed('busy'));
        else this.delayed.set(file, setTimeout(retry, 2500).unref());
      } finally {
        this.probes.delete(file);
        this.checking.delete(id);
        if (waiting && !cancelled()) this.rec.d.callsChanged?.();
      }
    };
    const wait = run();
    if (id && this.probes.has(file)) this.checking.set(id, wait);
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

  writer(id) {
    const { saveChecks, exportChecks, mediaWrites, pages } = this.rec;
    return saveChecks?.has(id) || exportChecks?.has(id) || pages.hasWriter?.(id) ||
      (mediaWrites && [...mediaWrites].some(job => job.id === id));
  }

  targets(entry, info) {
    const receipt = new MediaReceipt(this.rec, revision(info));
    // A cached reply must never conceal a replacement on disk.
    const next = receipt.stored(Object.hasOwn(info, 'media_pending'), store.readJsonStrict);
    const cached = this.rec.mediaAnswers.get(receipt.key);
    if ((cached && JSON.stringify(cached.next) !== JSON.stringify(next)) ||
        next?.status === 'starting' || (info.media_pending && !next)) throw failed('unknown_media');
    const { jobs, remaining } = media(next ? { ...info, export: next } : info);
    return { proof: local.deleteProof(entry.directory, info, next), jobs: [...jobs], assets: remaining };
  }

  verifyTargets(entry, { dir, info }) {
    const { proof, jobs, assets } = this.targets(entry, info);
    J.check(proof === entry.proof && info.collection_id === entry.collection && info.capture_session_id === entry.session &&
      (!info.media_owner || info.media_owner === entry.owner) &&
      JSON.stringify([jobs, assets]) === JSON.stringify([entry.jobs, entry.assets]));
    if (entry.page !== undefined || info.shared_page || info.page_creation || info.page_pending) {
      const page = this.rec.pages.deletionTarget(dir, entry.id, {
        ...info, media_owner: entry.owner, page_owner: info.page_owner || entry.owner,
      });
      J.check(page === entry.page);
    }
  }

  prepare(id, proof) {
    const rec = this.rec;
    if (this.writer(id)) throw failed('active_writer');
    if (rec.closed || rec.quitting || rec.m?.id === id) throw failed('busy');
    const call = callInfo(rec.d.dataDir, id, store.readJsonStrict);
    const info = call?.info;
    if (!info?.ended_at || info.meeting_id !== id || info.status === 'recording' ||
        info.export?.status === 'pending' || (info.status === 'processing' && !['failed', 'ready'].includes(info.export?.status))) throw failed('busy');
    const entry = local.confirmation(id, call.dir, info);
    Object.assign(entry, this.targets(entry, info));
    if (proof !== undefined && proof !== entry.proof) throw failed('unknown');
    const hasMedia = entry.jobs.length || entry.assets.length;
    if (hasMedia && !valid(entry.collection)) throw failed('unknown_media');
    const verify = () => {
      if (hasMedia || info.shared_page || info.page_creation || info.page_pending) {
        if (!entry.owner || entry.owner !== rec.pages.owner()) throw failed('signed_out');
        entry.page = rec.pages.deletionTarget(call.dir, id, {
          ...info, media_owner: entry.owner, page_owner: info.page_owner || entry.owner,
        });
      }
      return entry;
    };
    if (!entry.owner && (hasMedia || info.shared_page || info.page_pending)) {
      const owner = rec.pages.owner();
      if (!owner || !entry.session || !entry.collection) throw failed('signed_out');
      const proof = hash('sha256', JSON.stringify([id, entry.session, entry.collection, owner]));
      if (info.media_denied?.includes(proof)) throw failed('auth');
      return new MediaJob(rec, id, info).checkCapture(owner, entry.session, entry.collection).then(result => {
        if (result?.proof !== true) throw failed('auth');
        entry.owner = owner;
        return verify();
      });
    }
    return verify();
  }

  start(id, confirmed = false, { resumed = false, entry, background = false, end, proof } = {}) {
    if (this.running.has(id)) return this.running.get(id);
    const attempt = ++this.attempt;
    const log = (msg, fields = {}) => {
      try {
        this.rec.log(fields.outcome === 'failed' ? 'warn' : 'info', msg, { attempt, ...fields });
      } catch { /* Diagnostics must never interrupt deletion. */ }
    };
    const reject = error => {
      log('call delete step', { step: 'confirm', outcome: 'failed', error_class: failureClass(error, this.rec) });
      const reply = { ok: false, accepted: false };
      if (confirmed && (error?.code === 'active_writer' || error?.code === 'unknown_media')) reply.reason = error.code;
      return reply;
    };
    if (!P.isMeetingId(id)) return reject();
    const file = this.file(id);
    if (this.probes.has(file)) return { ok: false, pending: true };
    this.cancel(file);
    const pending = error => {
      this.probeFailure(error.cause || error);
      this.delayed.set(file, setTimeout(() => this.probe(file, id, true), 2500).unref());
      return { ok: false, pending: true };
    };
    const admit = prepared => {
      if (prepared) {
        if (this.writer(id)) throw failed('active_writer');
        if (this.rec.closed || this.rec.quitting || this.rec.m?.id === id) throw failed('busy');
        J.within(performance.now() + 500, () => G.withDelete(id, ctx => {
          R.confirm(ctx, file, prepared, marked => {
            const snapshot = local.inspect(prepared, marked);
            this.verifyTargets(prepared, snapshot);
            return snapshot;
          });
        }));
        entry = prepared;
      }
      this.blocked.delete(file);
      this.detached.delete(file);
      this.heldRows.delete(file);
      this.pending.set(id, entry);
      this.release(file);
      store.reserve(P.meetingDir(null, id), true);
      this.rec.writing?.get(id)?.abort();
      this.rec.pages.cancelQueued?.(id);
      this.rec.clearLabelRetry(id);
      this.rec.pendingRenames.delete(id);
    };
    let lookup;
    try {
      const held = this.heldRows.get(file);
      if (entry || held || this.pending.has(id)) {
        const previous = this.pending.get(id) || held;
        if (proof !== undefined && (confirmed || proof !== previous?.generation)) return reject();
        entry ??= J.read(file);
        if (!entry || (previous && previous.generation !== entry.generation)) return reject();
        if (R.cleanupOnly(entry)) {
          G.withDelete(id, ctx => R.recover(ctx, file, entry));
          this.forget(entry);
          return { ok: entry.receipt === 'finish', accepted: true };
        }
        if (!resumed) G.withDelete(id, () => this.current(file, entry));
        if (held) resumed = true;
        admit();
      } else {
        const existing = J.read(file);
        if (existing) {
          this.probe(file, id);
          return { ok: false, pending: true };
        }
        if (!confirmed || this.blocked.has(file)) return reject();
        const prepared = this.prepare(id, proof);
        if (prepared?.then) lookup = prepared;
        else admit(prepared);
      }
    } catch (error) {
      if (error.pending) return pending(error);
      if ((this.pending.has(id) || this.heldRows.has(file)) && store.TRANSIENT_IO.has(error.code)) {
        this.probe(file, id);
        return { ok: false, accepted: true };
      }
      return reject(error);
    }
    const done = step => log('call delete step', { step, outcome: 'ok' });
    const task = Promise.resolve().then(async () => {
      if (lookup) {
        try { admit(await lookup); } catch (error) { return error.pending ? pending(error) : reject(error); }
      }
      log(resumed ? 'call delete resumed' : 'call delete started');
      try {
        const restored = await this.remove(entry, done, resumed, end);
        this.forget(entry);
        if (!restored) done('local');
        log('call delete finished', { outcome: restored ? 'restored' : 'ok' });
        return { ok: !restored, accepted: true };
      } catch (error) {
        if (store.TRANSIENT_IO.has(error.code) && !background && !this.rec.closed && !this.rec.quitting) {
          this.delayed.set(file, setTimeout(() => this.probe(file, id, true, entry.generation), 2500).unref());
        }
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

  async remove(entry, done, resumed, end = performance.now() + 500) {
    const { rec } = this;
    const { id, owner } = entry;
    const file = this.file(id);
    const current = () => this.current(file, entry);
    const commit = patch => { current(); J.save(file, entry, patch); };
    const save = patch => G.withDelete(id, () => commit(patch));
    const generation = rec.balanceAccount;
    const guard = key => G.withDelete(id, () => {
      const snapshot = current();
      if (!snapshot.isolated || generation !== rec.balanceAccount || !owner || rec.pages.owner(key) !== owner) throw failed('signed_out');
      this.verifyTargets(entry, snapshot);
      return snapshot;
    });
    if (entry.phase === 'prepared' || entry.phase === 'restoring') {
      // If isolation landed but dispatch intent did not, launch restores
      // the original. After intent even a missing reply is finish-only.
      let complete = false, restore;
      await store.withInfo(file, () => J.within(end, () => {
        try {
          G.withDelete(id, ctx => {
            restore ??= entry.phase === 'restoring' || (resumed && current().isolated);
            if (restore && entry.phase !== 'restoring') commit({ phase: 'restoring' });
            local.move(entry, current, !restore, end);
            if (restore) {
              J.check(!current().isolated);
              R.rollback(ctx, file, entry);
            } else commit({ phase: 'page' });
          });
          complete = true;
        } catch (error) {
          if (!store.TRANSIENT_IO.has(error.code)) throw error;
          return store.READ_BUSY;
        }
      }), { read: () => true, deadline: () => end, cancelled: () => rec.closed || rec.quitting });
      if (!complete) throw failed('EBUSY');
      if (entry.phase === 'restoring') return true;
    }
    if (['local', 'cleanup'].includes(entry.phase)) G.withDelete(id, () => R.sweep(file, entry));
    if (entry.phase === 'page') {
      if (entry.page) {
        guard();
        await rec.pages.removeBound(entry.page, owner, guard, rec.t.deletePageMs ?? 30_000);
      }
      save({ phase: 'media', step: 'media' });
      done('page');
    }
    if (entry.phase === 'media') {
      if (entry.jobs.length || entry.assets.length) {
        guard();
        const client = await rec.client();
        if (!client) throw failed('signed_out');
        const validAccount = () => guard(client.apiKey);
        for (const [key, job] of entry.jobs) {
          if (Object.hasOwn(entry.resolved, key)) continue;
          validAccount();
          const asset = await resolveJob(client, job);
          validAccount();
          if (asset !== null && !valid(asset)) throw failed('unknown_media');
          save({ resolved: { ...entry.resolved, [key]: asset } });
        }
        // Only the frozen jobs, rechecked against the capture by guard(),
        // can contribute a resolved asset to the confirmed list.
        const assets = new Set(entry.assets);
        for (const [key] of entry.jobs) {
          J.check(Object.hasOwn(entry.resolved, key));
          const asset = entry.resolved[key];
          if (asset !== null) assets.add(asset);
        }
        for (const asset of assets) {
          if (entry.removed.includes(asset)) continue;
          validAccount();
          await client.deleteAsset(entry.collection, asset, validAccount);
          validAccount();
          save({ removed: [...entry.removed, asset] });
        }
      }
      save({ phase: 'local', step: 'local' });
      done('media');
    }
    J.check(['local', 'cleanup'].includes(entry.phase));
    local.finish(rec, entry, file, current);
    return false;
  }
}

module.exports = { CallDeletes, unknownMedia };
