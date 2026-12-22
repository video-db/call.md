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

function assets(info) {
  const exp = info.export || {};
  const ids = new Set([exp.video_id || info.label?.video_id, ...(exp.tracks || []).map(t => t.asset_id)]);
  return [...ids].filter(Boolean);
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

  resume() {
    let files;
    try { files = fs.readdirSync(this.dir); } catch (error) {
      if (error.code !== 'ENOENT') this.rec.log('warn', 'Could not read pending call deletions');
      return;
    }
    for (const file of files) {
      const entry = store.readJson(path.join(this.dir, file));
      if (P.isMeetingId(entry?.id) && path.basename(this.file(entry.id)) === file) this.pending.set(entry.id, entry);
    }
    this.retry();
  }

  retry() {
    for (const id of this.pending.keys()) this.start(id);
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
    const exp = current().info.export;
    if (exp?.save?.stage === 'video' && !exp.video_id) await rec.saveStep(id);
    const latest = current().info;
    if (latest.shared_page || latest.page_pending || latest.media_pending ||
        (latest.export?.save?.stage === 'video' && !latest.export.video_id)) throw new Error('Recording still changing');
    const remaining = assets(latest).filter(asset => !entry.removed.includes(asset));
    if (remaining.length) {
      const job = new MediaJob(rec, id, latest);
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
      for (const asset of remaining) {
        guard();
        await client.deleteAsset(latest.collection_id, asset, guard);
        guard();
        entry.removed.push(asset);
        save();
      }
    }
    const final = current().info;
    if (final.shared_page || final.page_pending || assets(final).some(asset => !entry.removed.includes(asset))) throw new Error('Call changed');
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

module.exports = { CallDeletes };
