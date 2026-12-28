'use strict';

const { hash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { deadline } = require('./deadline');
const { playbackLinks, playable } = require('./player');
const P = require('./paths');
const store = require('./store');
const { noFolderWait } = require('./meeting-guard');

// Old versions could assign page_owner to whoever published first.
function mediaOwner(info) {
  return info?.media_owner;
}

// Startup can add the player derived from the same mix stream before
// saving resumes. Only that local repair is equivalent to a missing link.
function recordingState(exp) {
  if (exp?.status !== 'ready' || exp.source !== 'mix') return exp;
  const { player_url, ...rest } = exp;
  const { playerUrl } = playbackLinks({ streamUrl: exp.stream_url });
  if (!playerUrl || (playable(exp) && player_url !== playerUrl)) return exp;
  return rest;
}

// Ignore unrelated edits (notes, page publication, etc.) but never carry a
// response into a different capture, collection or step of the same meeting.
function revision(info) {
  return hash('sha256', JSON.stringify([
    info.meeting_id, mediaOwner(info), info.capture_session_id, info.collection_id,
    info.capture_local, info.rtstreams, recordingState(info.export), info.media_pending,
  ]));
}

class MediaPaused extends Error {}

// A missing receipt is distinct from one we cannot read. Keep a reply
// in memory until the local commit succeeds, even if both files are busy.
/** Waits, without holding up the main thread, until the drive has a file that was just moved to its name. */
async function onDrive(file) {
  const synced = async (at, flag) => {
    const handle = await fs.promises.open(at, flag);
    try { await handle.sync(); } finally { await handle.close(); }
  };
  await synced(file, 'r+');
  if (process.platform === 'win32') return; // it has no such wait for a folder
  await synced(path.dirname(file), 'r').catch(error => { if (!noFolderWait(error)) throw error; });
}

class MediaReceipt {
  constructor(recorder, key) {
    this.answers = recorder.mediaAnswers;
    this.key = key;
    this.cacheKey = key;
    this.file = path.join(recorder.d.dataDir, 'media', key + '.json');
  }

  stored(required = false, read = store.readJson) {
    try {
      fs.statSync(P.userPath(this.file));
    } catch (error) {
      if (!required && error.code === 'ENOENT') return null;
      throw new MediaPaused();
    }
    const answer = read(this.file);
    if (answer?.revision !== this.key || !answer.next?.status) throw new MediaPaused();
    return answer.next;
  }

  read(required = false) {
    const answer = this.answers.get(this.cacheKey);
    // A provisional marker must not hide a job link saved since the last check.
    if (!answer || answer.next?.status === 'starting') {
      const next = this.stored(required);
      if (next) this.answers.set(this.cacheKey, { revision: this.key, next });
      return next;
    }
    if (answer.revision !== this.key || !answer.next?.status) throw new MediaPaused();
    return answer.next;
  }

  write(next, persist = store.writeJson) {
    const answer = { revision: this.key, next };
    this.answers.set(this.cacheKey, answer);
    persist(this.file, answer);
  }

  /** The call's record has the answer now. Its copy here goes once the drive has that record; until then a power cut could lose both. */
  async handOver(record) {
    this.answers.delete(this.cacheKey);
    try { await onDrive(P.userPath(record)); } catch { return; } // the copy stays: it only counts for the record as it was
    this.clear();
  }

  clear() {
    this.answers.delete(this.cacheKey);
    try { fs.rmSync(P.userPath(this.file), { force: true }); } catch { /* the durable result takes precedence */ }
  }
}

class MediaJob {
  constructor(recorder, id, info, { readCurrent = store.readJson, origin } = {}) {
    this.origin = origin;
    this.readCurrent = readCurrent;
    this.rec = recorder;
    this.id = id;
    this.info = info;
    this.file = path.join(P.meetingDir(recorder.d.dataDir, id), 'info.json');
    this.expected = revision(info);
    this.generation = recorder.balanceAccount;
  }

  // An export check started by Review can outlive the review wait. Another
  // call in the folder gets nothing of it. A folder that can't be reached now,
  // as on a drive that was taken out, is not another call: the reply is kept.
  readForCommit() {
    if (!this.origin) return store.readJson(this.file);
    const info = this.origin.read();
    if (!info && (this.rec.deletes?.state(this.id) || store.readJson(this.file))) throw new MediaPaused();
    return info === store.READ_BUSY ? null : info;
  }

  save(info, options) {
    if (store.writeJson(this.file, info, undefined, { ...options, writer: 'media', requires: ['media_owner', 'export', 'media_pending'], capture: this.origin?.read }) === false) throw new MediaPaused();
  }

  current(info = this.readCurrent(this.file)) {
    if (!info || (this.origin && !this.origin.current()) || this.expected !== revision(info)) throw new MediaPaused();
    return info;
  }

  guard(key, owner = mediaOwner(this.info)) {
    this.guardAccount(key, owner);
    return this.current();
  }

  guardAccount(key, owner) {
    if (!owner || this.rec.closed || this.rec.quitting || this.generation !== this.rec.balanceAccount ||
        owner !== this.rec.pages.owner(key)) throw new MediaPaused();
  }

  // Share a bounded lookup across page recovery, delivery and processing.
  // Missing evidence can be checked next launch. A verified mismatch is
  // final for this account and capture, without excluding the real owner.
  async verifyOwner({ explicit = false } = {}) {
    if (mediaOwner(this.info)) return;
    const { capture_session_id: session, collection_id: collection } = this.info;
    const owner = this.rec.pages.owner();
    if (!session || !collection || !owner) throw new MediaPaused();
    const key = hash('sha256', JSON.stringify([this.id, session, collection, owner]));
    this.guard(undefined, owner);
    const denied = () => Object.assign(new MediaPaused(), { denied: true });
    if (this.info.media_denied?.includes(key)) throw denied();
    const checks = this.rec.ownerChecks;
    // Share one lookup. Only an explicit page action can ask again after
    // an inconclusive answer. A busy disk retains the verified response.
    if (!checks.has(key) || (explicit && checks.get(key) === null)) {
      const check = this.checkCapture(owner, session, collection).catch(() => null);
      checks.set(key, check);
      check.then(result => { if (!result) checks.set(key, null); });
    }
    const result = await checks.get(key);
    if (!result || result.generation !== this.generation || result.revision !== this.expected) throw new MediaPaused();
    const verified = revision({ ...this.info, media_owner: owner });
    for (const delay of [0, 25, 100, 400]) {
      if (delay) await wait(delay);
      const now = this.readForCommit();
      if (!now) continue;
      if (revision(now) === verified) break; // another waiter saved this proof
      if (revision(now) !== this.expected) throw new MediaPaused();
      this.guardAccount(undefined, owner);
      if (now.media_denied?.includes(key)) throw denied();
      try {
        this.saveProof(now, result, key, owner);
        if (result.proof === false) throw denied();
        break;
      } catch (error) {
        if (error instanceof MediaPaused) throw error;
        if (!store.TRANSIENT_IO.has(error.code)) throw new MediaPaused();
      }
    }
    this.expected = verified;
    this.info = this.guard(undefined, owner);
  }

  async checkCapture(owner, session, collection) {
    const limit = this.rec.t.ownerCheckMs ?? 5000;
    const end = performance.now() + limit;
    const lookup = async () => {
      const client = await this.rec.client();
      if (!client) return;
      const guard = () => {
        if (performance.now() >= end) throw new MediaPaused();
        this.guard(client.apiKey, owner);
      };
      guard();
      const user = this.rec.d.auth.status().userId;
      if (!user) return;
      const proof = await client.ownsCapture(session, collection, user);
      guard();
      if (proof === true || proof === false) return { proof };
      // An exact authenticated session may already have a playable
      // recording even when the service omits its owning user.
      if (proof?.videoId && this.info.export?.status === 'pending') {
        const links = await client.videoLinks(collection, proof.videoId, guard);
        guard();
        const { streamUrl, playerUrl } = playbackLinks(links);
        if (playerUrl) return { videoId: proof.videoId, links: { streamUrl, playerUrl, lengthSec: links.lengthSec } };
      }
    };
    const result = await deadline(lookup(), limit, 'Capture ownership check timed out');
    if (!result || performance.now() >= end) return null;
    return { ...result, generation: this.generation, revision: this.expected };
  }

  saveProof(now, result, key, owner) {
    if (result.proof === true) {
      now.media_owner = owner;
      if (now.shared_page?.id === this.info.shared_page?.id && now.page_owner === this.info.page_owner &&
          (!now.shared_page || !now.page_owner)) now.page_owner = owner;
      delete now.media_denied;
    } else if (result.proof === false) {
      now.media_denied = [...(now.media_denied || []), key];
    } else if (now.export?.status === 'pending' && !now.media_pending) {
      const { streamUrl, playerUrl, lengthSec } = result.links;
      now.export = { status: 'ready', video_id: result.videoId, stream_url: streamUrl, player_url: playerUrl, length_sec: lengthSec };
      if (now.status === 'processing') now.status = 'complete';
    } else throw new MediaPaused();
    this.save(now);
  }

  // Persist intent before a chargeable request. If the process disappears
  // before any answer can be saved, the outcome is unknown, never a fresh job.
  begin(key) {
    const info = this.guard(key);
    if (Object.hasOwn(info, 'media_pending')) throw new MediaPaused();
    info.media_pending = randomUUID();
    try {
      this.save(info, { intent: true, tries: 5 });
    } catch {
      throw new MediaPaused();
    }
    this.info = info;
    this.expected = revision(info);
  }

  async recover() {
    // Status reads have no write intent, but can leave a refusal deadline.
    const receipt = new MediaReceipt(this.rec, this.expected);
    const next = receipt.read(Object.hasOwn(this.info, 'media_pending'));
    if (next) await this.commit(next);
  }

  // Only this local operation can outlive a sign-out or shutdown. Keep the
  // reply across polls and, if the meeting file stays busy, across launches.
  async commit(next) {
    this.rec.mediaWrites.add(this);
    const receipt = new MediaReceipt(this.rec, this.expected);
    let backedUp = false;
    for (const delay of [0, 25, 100, 400]) {
      if (delay) await wait(delay);
      let info;
      try {
        info = this.readForCommit();
      } catch (error) {
        // The reply may be paid for: the call takes it up wherever its folder is opened next. A deleted call never does.
        if (!backedUp && !this.rec.deletes?.state(this.id)) try { receipt.write(next); } catch { /* kept in memory */ }
        throw error;
      }
      if (info && revision(info) !== this.expected) throw new MediaPaused();
      if (info) {
        const changedWait = Boolean(info.export?.status_check) !== Boolean(next.status_check);
        // Keep a player repaired while this response was waiting on disk.
        info.export = playable(info.export) && !playable(next) && next.status === 'ready' && next.stream_url === info.export.stream_url
          ? { ...next, player_url: info.export.player_url } : next;
        if (next.status === 'failed' && info.status === 'processing') info.status = 'complete';
        delete info.media_pending;
        let saved = false;
        try {
          this.save(info);
          saved = true;
        } catch {
          // A local fault does not count against the service's attempt limit.
        }
        if (saved) {
          const kept = this.rec.mediaAnswers.has(this.expected);
          this.info = info;
          this.expected = revision(info);
          if (changedWait) this.rec.indexRecording(this.id, info);
          if (kept) await receipt.handOver(this.file);
          return;
        }
      }
      if (!backedUp) {
        try {
          receipt.write(next);
          backedUp = true;
        } catch {
          // Keep the in-memory copy even when both locations are busy.
        }
      }
    }
    throw new MediaPaused();
  }
}

/** The answer kept for a request whose call still says it has none: 'answer_saved', 'answer_unreadable', or null. */
function savedAnswer(recorder, info) {
  try {
    return new MediaReceipt(recorder, revision(info)).read() ? 'answer_saved' : null;
  } catch {
    return 'answer_unreadable';
  }
}

module.exports = { savedAnswer, MediaJob, MediaPaused, MediaReceipt, mediaOwner };
