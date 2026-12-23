'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('node:crypto');
const P = require('./paths');
const store = require('./store');
const { callInfo } = require('./app-data');
const { MediaJob } = require('./media-job');

function identity(info) {
  return JSON.stringify([info.started_at, info.capture_session_id, info.collection_id]);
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
    if (!url) throw new Error('Missing media job');
    const key = hash('sha256', kind + ':' + url);
    if (!Object.hasOwn(entry.resolved || {}, key)) jobs.set(key, { kind, url });
  };
  function collect(exp) {
    if (!exp) return;
    if (unknownMedia(exp)) throw new Error('Recording assets unknown');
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
  throw new Error('Media job unresolved');
}

// Only a confirmation in this installation can authorize automatic deletion.
// Never take a deletion instruction from a meeting folder imported or synced from elsewhere.
class CallDeletes {
  constructor(rec) {
    this.rec = rec;
    this.dir = path.join(rec.d.dataDir, 'deletions');
    this.pending = new Map();
    this.running = new Map();
  }

  file(id) {
    return path.join(this.dir, hash('sha256', id) + '.json');
  }

  state(id) {
    return this.running.has(id) ? 'deleting' : this.pending.get(id)?.step;
  }

  discover() {
    let files;
    try { files = fs.readdirSync(this.dir); } catch (error) {
      if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
      if (error.code !== 'ENOENT') this.rec.log('warn', 'Could not read pending call deletions');
      return [];
    }
    const entries = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const entry = store.readInfo(path.join(this.dir, file));
      if (entry === store.READ_BUSY) return store.READ_BUSY;
      if (P.isMeetingId(entry?.id) && path.basename(this.file(entry.id)) === file) entries.push(entry);
    }
    return entries;
  }

  resume() {
    if (this.discovery) return this.discovery;
    // A busy journal is not an empty journal. Publish the whole set together
    // before any normal meeting recovery or Calls list read can proceed.
    const wait = store.withInfo(this.dir, entries => {
      for (const entry of entries) {
        if (!this.pending.has(entry.id)) this.pending.set(entry.id, entry);
      }
      for (const id of this.pending.keys()) this.start(id);
    }, { read: () => this.discover(), cancelled: () => this.rec.closed });
    if (wait) this.discovery = wait.finally(() => { this.discovery = null; });
    return this.discovery;
  }

  retry() {
    return this.resume();
  }

  start(id, confirmed = false) {
    if (this.running.has(id)) return this.running.get(id);
    const call = callInfo(this.rec.d.dataDir, id);
    const info = call?.info;
    if (!info?.ended_at || info.meeting_id !== id || this.rec.m?.id === id || info.status === 'recording' ||
        info.export?.status === 'pending' || (info.status === 'processing' && !['failed', 'ready'].includes(info.export?.status))) return { ok: false };
    let entry = this.pending.get(id);
    if (!entry) {
      if (!confirmed) return { ok: false };
      entry = { id, identity: identity(info), owner: info.media_owner, step: 'page', removed: [] };
      this.pending.set(id, entry);
    }
    this.rec.writing?.get(id)?.abort();
    const task = Promise.resolve().then(() => this.remove(entry)).then(() => {
      this.pending.delete(id);
      return { ok: true };
    }).catch(() => ({ ok: false })).finally(() => {
      this.running.delete(id);
      this.rec.d.callsChanged?.();
    });
    this.running.set(id, task);
    this.rec.d.callsChanged?.();
    return task;
  }

  async remove(entry) {
    const { rec } = this;
    const { id } = entry;
    const current = () => {
      const call = callInfo(rec.d.dataDir, id);
      if (!call || call.info.meeting_id !== id || identity(call.info) !== entry.identity ||
          (entry.owner && call.info.media_owner !== entry.owner) || rec.closed || rec.quitting || rec.m?.id === id || call.info.export?.status === 'pending') throw new Error('Call changed');
      return call;
    };
    const save = () => store.writeJson(this.file(id), entry);
    const { dir, info } = current();
    save();
    rec.clearLabelRetry(id);
    rec.pendingRenames.delete(id);
    if (entry.step === 'page') {
      if (info.media_owner && rec.pages.owner() !== info.media_owner && (info.shared_page || info.page_pending)) throw new Error('Account changed');
      if (info.shared_page || info.page_pending || info.page_creation || rec.pages.hasWork(id)) {
        const result = await rec.pages.remove(id);
        if (!result?.ok && !current().info.page_removed) throw new Error('Page still present');
      }
      entry.step = 'media';
      save();
    }
    // Wait for a mix upload already on the wire so its video cannot arrive after deletion.
    await Promise.all([rec.saveChecks.get(id), rec.exportChecks.get(id)]);
    // The upload reply can be durable while info.json still says file.
    // Replay only the receipt, never the request, before inspecting the stage.
    const job = new MediaJob(rec, id, current().info);
    try {
      await job.recover();
    } finally {
      rec.mediaWrites.delete(job);
    }
    const latest = job.current(current().info);
    if (latest.shared_page || latest.page_pending || latest.media_pending) throw new Error('Recording still changing');
    const { jobs, remaining } = media(latest, entry);
    if (jobs.size || remaining.length) {
      await job.verifyOwner({ explicit: true });
      // A verified legacy capture gains a media owner during the lookup.
      entry.owner = job.guard().media_owner;
      save();
      const client = await rec.client();
      if (!client) throw new Error('Account unavailable');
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
    entry.step = 'local';
    save();
    // Keep the list row and its retry available even if a file is locked.
    for (const name of fs.readdirSync(dir)) {
      if (name !== 'info.json') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
    const index = store.readText(rec.paths.index);
    const kept = index.split('\n').filter(line => !line.startsWith('| ') || !line.includes('](' + id + ') |')).join('\n');
    if (kept !== index) store.writeFileAtomic(rec.paths.index, kept);
    const file = path.join(dir, 'info.json');
    fs.unlinkSync(file);
    try { fs.rmdirSync(dir); } catch (error) {
      store.writeJson(file, final);
      throw error;
    }
    rec.indexRecording(id, {});
    rec.sessions.delete(final.capture_session_id);
    if (rec.lastMeeting?.id === id) rec.lastMeeting = null;
    try { fs.unlinkSync(this.file(id)); } catch { /* No meeting remains to resume. */ }
  }
}

module.exports = { CallDeletes, unknownMedia };
