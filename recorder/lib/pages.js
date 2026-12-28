'use strict';

/**
 * New call pages are private. The owner manages access at
 * <console>/artifact/<id>. Updates preserve that choice. The page is HTML
 * only. Playback uses a stream or a validated player link.
 *
 * Regenerating a call updates the same page, so its link stays the same.
 * A missing page never triggers an automatic replacement.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');
const store = require('./store');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const { deadline } = require('./deadline');
const { userPath } = require('./paths');
const R = require('./review');
const { playable, playerLink, pageStream } = require('./player');
const { SERVERS } = require('./release');

const MAX_TITLE = 200;
const CLOSE_GRACE_MS = 1000;
const PLAYBACK_VERSION = 1;
// Everything the page code decides on is in the record it has just read. A record that changed since is read again first.
const PAGE = { writer: 'page', strict: true };
// The marker of a request that goes out next. A held file is waited for as long as before: a click depends on it.
const REQUEST = { ...PAGE, intent: true, tries: 5 };
const SUPERSEDED = Symbol('page request superseded');
const INVALID_EVIDENCE = Symbol('invalid page evidence');

function receiptVersion(receipt) {
  return receipt && createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
}

// Only tokens whose critical section has ended may be cleaned up by a
// later operation in this process. A live PID alone cannot tell us that.
const finishedHolders = new Map();

function releaseReceiptLock(lock, holder) {
  finishedHolders.delete(lock);
  try {
    if (holder) {
      fs.rmdirSync(holder);
      holder = null;
    }
    fs.rmdirSync(lock);
  } catch (error) {
    if (store.TRANSIENT_IO.has(error.code)) finishedHolders.set(lock, holder);
  }
}

// True while live, the exact abandoned token for cleanup, or null for an
// abandoned empty directory. Menu reads only inspect, never acquire or reap.
function inspectHolder(lock) {
  const [held] = fs.readdirSync(lock);
  if (!held || !/^\d+-[a-f0-9-]+$/.test(held)) {
    return Date.now() - fs.statSync(lock).mtimeMs < 10000 ? true : null;
  }
  try {
    process.kill(Number(held.split('-')[0]), 0);
    return true;
  } catch (error) {
    return error.code === 'ESRCH' ? held : true;
  }
}

// A rename alone cannot stop two processes from replacing the same version.
// Release the lock between attempts, including while waiting for disk access.
function reserve(dir, name, reclaim = true) {
  const lock = userPath(path.join(dir, name));
  const holder = path.join(lock, `${process.pid}-${randomUUID()}`);
  try {
    Gate.notDeleting(path.basename(dir));
  } catch {
    return store.READ_BUSY;
  }
  if (finishedHolders.has(lock)) releaseReceiptLock(lock, finishedHolders.get(lock));
  let created = false;
  try {
    fs.mkdirSync(lock, { mode: store.DIR_MODE });
    created = true;
    fs.mkdirSync(holder, { mode: store.DIR_MODE });
  } catch (error) {
    if (created) {
      releaseReceiptLock(lock, null);
      return store.READ_BUSY;
    }
    if (error.code === 'ENOENT' && !fs.existsSync(dir)) return SUPERSEDED;
    if (error.code === 'EEXIST') {
      // Reap only the observed dead holder. A second cleanup cannot
      // unlink a successor's unique entry or remove a nonempty directory.
      try {
        const holder = inspectHolder(lock);
        if (holder === true) return store.READ_BUSY;
        if (holder) fs.rmdirSync(path.join(lock, holder));
        fs.rmdirSync(lock);
        if (reclaim) return reserve(dir, name, false);
      } catch {
        // A concurrent release or a transient lock. Recheck on the next attempt.
      }
    }
    return store.READ_BUSY;
  }
  return () => {
    releaseReceiptLock(lock, holder);
    if (finishedHolders.has(lock)) releaseReceiptLock(lock, finishedHolders.get(lock));
  };
}

// A lock that stays while a request is out. Made under the call's own lock, so a Delete either sees it or comes first.
function reserveRequest(dir, name, info) {
  const id = path.basename(dir);
  try {
    return Gate.withMutation(id, () => reserve(dir, name), Info.caller(info));
  } catch (error) {
    return error.code === 'EANOTHER' || Gate.gone(id) ? SUPERSEDED : store.READ_BUSY;
  }
}

// Never wait while holding a short lock. Only the POST and DELETE reservations
// span network work. Receipt contention must not prevent writing a reply ahead.
function guarded(dir, names, action) {
  const releases = [];
  try {
    for (const name of names) {
      const release = reserve(dir, name);
      if (typeof release !== 'function') return release;
      releases.push(release);
    }
    return action();
  } finally {
    for (const release of releases.reverse()) release();
  }
}

const receiptLock = '.page-ack.lock';
const postLock = '.page-post.lock';
const removalLock = identity => `.page-delete-${identity}.lock`;
const stageLock = identity => `.page-stage-${identity}.lock`;
const copyFailure = () => ({ ok: false, message: 'Could not copy the link. Try again later.' });

// Dispatch and clipboard writes both require a stable view of the receipt,
// any deletion in progress and the matching write-ahead records.
function guardCreation(dir, identity, action) {
  return guarded(dir, [receiptLock, removalLock(identity), stageLock(identity)], action);
}

function withReceiptLock(dir, action) {
  return guarded(dir, [receiptLock], action);
}

// The durable marker binds each acknowledgement to the original meeting,
// account and request. POSTs have no page ID yet. Preserve their older keys.
function attemptKey(id, info) {
  const work = info?.page_pending;
  const target = work?.post_in_flight && work.post_id ? [work.post_id]
    : work?.patch_id && info.shared_page?.id ? [info.shared_page.id, work.patch_id] : null;
  return target && createHash('sha256').update(JSON.stringify([id, info.page_owner, ...target])).digest('hex');
}

// A removal or missing-page reply concerns one page, even if the meeting
// later changes accounts or receives a replacement.
function pageKey(id, info) {
  if (!id || !info?.page_owner || !info.shared_page?.id) return null;
  return createHash('sha256').update(JSON.stringify([id, info.page_owner, info.shared_page.id, 'page'])).digest('hex');
}

// Pin the dispatch snapshot before the network wait. Even a DELETE with
// no pending update must distinguish that from a later PATCH of the same ID.
function requestBinding(id, info) {
  const creation = info.page_creation;
  return receiptVersion([id, info.page_owner, info.media_owner, info.shared_page?.id,
    creation?.attempt, creation?.target, creation?.page, info.page_pending?.post_id,
    info.page_pending?.patch_id, attemptKey(id, info)]);
}

// A new PATCH marker must not hide evidence that this page is gone.
// The exact request binding inside each record still controls the commit.
function pageIdentity(id, info) {
  // The server assigns the page ID after dispatch. A POST's original
  // request key already includes the meeting, owner and creation attempt.
  if (info.page_pending?.post_in_flight) return attemptKey(id, info);
  return receiptVersion([id, info.page_owner, info.shared_page?.id, info.page_creation?.attempt]);
}

function stagePrefix(identity) {
  return `.page-reply-${identity}-`;
}

function tombstoneFile(dir, identity) {
  return path.join(dir, `.page-removed-${identity}.json`);
}

// A failed readback can leave either the old receipt or this POST's
// exact rejection on disk. No other receipt authorizes cancellation.
function cancelsRejection(ack, current) {
  return ack.status === 'cancelled' && current?.method === 'POST' && current.status === 'rate_limited' &&
    ack.attempt === current.attempt && ack.rejected === receiptVersion(current);
}

function ownsStage(id, info, staged) {
  if (requestBinding(id, info) === staged.binding) return true;
  // The meeting write can complete first. Only its exact accepted POST
  // can complete the receipt, and only until another request takes over.
  const { ack } = staged;
  return ack.method === 'POST' && ack.status === 'accepted' && !attemptKey(id, info) &&
    !info.page_removed && !readOnlyPage(info) && !uncertainPage(info) &&
    ack.attempt === staged.identity && ack.creation?.attempt === ack.attempt &&
    ack.page_id === info.shared_page?.id && matchesCreation(id, info, ack.creation);
}

// Reconciliation and Copy must agree on which non-deletion replies
// still apply. A late response cannot invalidate a newer request.
function appliesToRequest(id, info, staged, current, version) {
  return (staged.version === version || receiptVersion(staged.ack) === version || cancelsRejection(staged.ack, current)) &&
    ownsStage(id, info, staged);
}

// Receipt versions control committing a response. A confirmed deletion
// suppresses links and updates for the entire creation, even across versions.
function stagedReply(dir, id, info, current, { verifiedOnly = false } = {}) {
  if (current !== null && !validAck(current)) return INVALID_EVIDENCE;
  const identity = pageIdentity(id, info);
  const version = receiptVersion(current);
  const deletion = staged => {
    if (staged?.identity !== identity || !matchesRemoval(staged.ack, pageKey(id, info),
      info.shared_page?.id, info.page_creation?.attempt)) return null;
    return { ...staged, superseded: staged.version !== version && receiptVersion(staged.ack) !== version };
  };
  const removed = readEvidence(tombstoneFile(dir, identity));
  if (removed === store.READ_BUSY) return removed;
  if (removed) {
    const tombstone = validStage(removed, identity) && deletion(removed);
    if (!tombstone) return INVALID_EVIDENCE;
    return { ...tombstone, archived: true, superseded: receiptVersion(tombstone.ack) !== version };
  }
  // A POST can be staged before its page ID is known. Include that creation
  // attempt when checking a meeting that finished its own write first.
  const prefixes = [stagePrefix(identity)];
  if (info.page_creation?.attempt && !attemptKey(id, info)) prefixes.push(stagePrefix(info.page_creation.attempt));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return error.code === 'ENOENT' ? null : store.READ_BUSY;
  }
  let matching = null;
  for (const name of names) {
    if (!name.endsWith('.json') || !prefixes.some(prefix => name.startsWith(prefix))) continue;
    const file = path.join(dir, name);
    const staged = readEvidence(file);
    if (staged === store.READ_BUSY || staged === null) return store.READ_BUSY;
    if (!validStage(staged, identity) && !validStage(staged, info.page_creation?.attempt)) return INVALID_EVIDENCE;
    if (!name.startsWith(stagePrefix(staged.identity))) return INVALID_EVIDENCE;
    if (staged.ack.method === 'DELETE') {
      const removal = deletion(staged);
      return removal ? { ...removal, file } : INVALID_EVIDENCE;
    }
    if (verifiedOnly && receiptVersion(staged.ack) !== version) continue;
    if (!appliesToRequest(id, info, staged, current, version)) continue;
    if (!matching || staged.ack.status === 'cancelled') matching = { ...staged, file };
  }
  return matching;
}

// Retain the fact of deletion after the ordinary receipt advances again.
// Never clean up a response just because its filename looks familiar.
function retireStage(dir, id, info, file, current) {
  const staged = store.readInfo(file);
  if (!staged?.ack || receiptVersion(staged.ack) !== receiptVersion(current) || !ownsStage(id, info, staged)) return;
  try {
    Gate.withMutation(id, () => {
      if (current.method === 'DELETE') {
        const identity = pageIdentity(id, info);
        if (staged.identity === identity) fs.renameSync(file, tombstoneFile(dir, identity));
      } else fs.unlinkSync(file);
    }, Info.caller(info));
  } catch {
    // Failed cleanup leaves the same verified evidence available to readers.
  }
}

function patchConflict(id, info, receipt) {
  const work = info?.page_pending;
  const binding = work?.patch_binding;
  if (!binding || binding.request !== work.patch_id) return false;
  return binding.target !== pageKey(id, info) ||
    (receipt !== undefined && receipt?.attempt !== attemptKey(id, info) && receiptVersion(receipt) !== binding.version);
}

// Preserve the original accepted create across PATCHes. A page ID alone
// cannot distinguish a replacement from the page a click was waiting for.
function creationReceipt(id, owner, ack) {
  const page = ack.page_id;
  return { attempt: ack.attempt, page, target: pageKey(id, { page_owner: owner, shared_page: { id: page } }) };
}

// Only a POST can establish this identity. The meeting's copy can
// corroborate a receipt, but a PATCH must never promote it to proof.
function matchesCreation(id, info, receipt) {
  const copy = info.page_creation;
  if (!receipt) return !copy; // Older pages predate creation receipts.
  return Boolean(receipt.attempt && receipt.attempt === copy?.attempt &&
    receipt.target === copy.target && receipt.target === pageKey(id, info) &&
    receipt.page === copy.page && receipt.page === info.shared_page?.id);
}

// One decision at the click, dispatch and local commit boundaries. A live
// POST always wins over the old page, even before its receipt exists.
function removalTarget(id, intent, info) {
  if (!info || info.page_removed || uncertainPage(info) || info.page_owner !== intent.owner ||
      readOnlyPage(info) || patchConflict(id, info) || !validId(info.shared_page?.id)) return null;
  const { posting, creation, legacy } = intent;
  const receipt = posting ? posting.accepted?.creation : creation;
  if (receipt) {
    if (posting && (posting.owner !== intent.owner || posting.attempt !== receipt.attempt)) return null;
    return matchesCreation(id, info, receipt) ? receipt.page : null;
  }
  // Pre-receipt pages have only their committed link. Pin it before any
  // wait and require verified recording ownership. Never downgrade a POST.
  if (posting || !legacy || Object.hasOwn(info, 'page_creation') || legacy !== info.shared_page.id) return null;
  return legacy;
}

function matchesRemoval(receipt, target, pageId, creationAttempt) {
  return receipt?.method === 'DELETE' && validAck(receipt) &&
    target && receipt.target === target && receipt.page_id === pageId &&
    receipt.creationAttempt === creationAttempt;
}

function missingPage(info) {
  const missing = info?.page_pending?.missing;
  return missing?.target && missing.target === pageKey(info.meeting_id, info) ? missing : null;
}

// Older mixes have no render ID. Ignore only signing parameters on the
// same output, preserving path and query parameters that select the media.
function mixOutput(exp) {
  if (exp.render_id) return exp.render_id;
  if (!exp.stream_url) return exp.player_url;
  try {
    const url = new URL(exp.stream_url);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(sig|signature|expires|token|policy|key-pair-id|x-amz-.+)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return exp.stream_url;
  }
}

// Keep this out of requestBinding: a server reply must still be recorded
// if the recording changes while the request is in flight.
function recordingIdentity(info) {
  const exp = info.export || {};
  const tracks = exp.source === 'mix' && Array.isArray(exp.tracks)
    ? exp.tracks.map(t => [t?.rtstream_id, t?.asset_id, t?.side, t?.created_at, t?.start_ms, t?.duration]) : [];
  const output = exp.source === 'mix' ? [mixOutput(exp), exp.length_sec, tracks]
    : exp.video_id || exp.stream_url || exp.player_url;
  return receiptVersion([info.started_at, info.capture_session_id, info.collection_id, exp.source, exp.video_id, output]);
}

// The renderer gets only a digest. An open menu cannot grant authority for
// a different attempt, even if both attempts would show the same label.
function offerKey(id, info, evidence) {
  return receiptVersion([requestBinding(id, info), recordingIdentity(info), info.page_removed, heldKey(info), evidence]);
}

function heldKey(info) {
  if (!uncertainPage(info) && !missingPage(info)?.confirmed) return null;
  return JSON.stringify([info.page_owner, info.shared_page?.id, info.page_pending]);
}

class PageError extends Error {
  constructor(message, { status = 0, code = 'failed' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function validId(id, credential) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) && (!credential || !id.includes(credential));
}

// Never pass a transport error or a response body through to diagnostics. Either can quote the request.
async function request({ fetch, base, credential }, method, id, body) {
  if (method !== 'POST' && !validId(id, credential)) {
    throw new PageError('Invalid page id.', { code: 'invalid' });
  }
  const headers = { accept: 'application/json', 'x-access-token': credential, 'x-videodb-client': 'call-md' };
  if (body) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(`${base}/artifact${id ? '/' + id : ''}`, {
      method,
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const failure = new PageError('Could not reach VideoDB. Try again later.');
    if (method === 'DELETE') failure.cause = { code: error?.name === 'TimeoutError' ? 'timeout' : 'network' };
    throw failure;
  }
  if (res.ok || (id && res.status === 404)) return res;
  if (res.status === 401) throw new PageError('Sign in again to share pages.', { status: 401, code: 'signed_out' });
  if (res.status === 429) throw new PageError('Too many pages shared in the last hour. Try again later.', { status: 429, code: 'rate_limited' });
  if (res.status === 400) throw new PageError('VideoDB did not take the page.', { status: 400, code: 'invalid' });
  if (method === 'POST' && res.status === 503) {
    const reason = await res.json().catch(() => null);
    if (reason?.error === 'account_unavailable') {
      throw new PageError('Could not reach VideoDB. Try again later.', { status: 503, code: 'account_unavailable' });
    }
  }
  throw new PageError(`VideoDB could not share the page (${res.status}).`, { status: res.status });
}

/** Publish the HTML or update the existing link. A failed PATCH must never create a second page. */
async function publishPage({ title, html, collectionId, id = null, beforePost, ...client }) {
  const page = { name: String(title || 'Call').slice(0, MAX_TITLE), content: html };
  if (id) {
    const res = await request(client, 'PATCH', id, page);
    if (!res.ok) throw new PageError('Page not found.', { status: 404, code: 'missing' });
    return { id, url: `${client.console}/artifact/${id}`, updated: true };
  }
  beforePost?.();
  const res = await request(client, 'POST', null, { type: 'private', collection_id: collectionId, ...page });
  const body = await res.json().catch(() => null);
  if (!validId(body?.id, client.credential)) throw new PageError('VideoDB did not return the page.');
  return { id: body.id, url: `${client.console}/artifact/${body.id}`, updated: false };
}

/** Unpublishes a page. True when it was there. */
async function unpublishPage({ id, ...client }) {
  const res = await request(client, 'DELETE', id);
  return res.ok;
}

// Only the acknowledged page can say it has playback. The recording's
// current links may have arrived long after that page was published.
function recordingOnPage(info) {
  return /^ready(?:$|:)/.test(info?.page_step) && info.page_playback_version === PLAYBACK_VERSION;
}

// Verify the control in the actual document we are about to send.
function sharedPlayback(html, model, stream) {
  const own = pageStream(stream);
  if (own && (html.match(/<video\b[^>]*>/g) || []).some(tag => tag.includes(` data-src="${R.esc(own)}"`))) return true;
  const player = playerLink(model.recording.playerUrl, model.servers);
  return Boolean(player && (html.match(/<a\b[^>]*\bdata-player="(?:watch|listen)"[^>]*>/g) || [])
    .some(tag => tag.includes(` href="${R.esc(player)}"`)));
}

function needsRecordingUpdate(info, { legacy = false } = {}) {
  if (!info || (!legacy && readOnlyPage(info)) || info.page_removed || missingPage(info)?.confirmed || recordingOnPage(info)) return false;
  // An older response could erase page_pending even though its page still shows a waiting step.
  const waiting = info.shared_page?.id && /^(uploading|processing|failed|ready)(:|$)/.test(info.page_step);
  return Boolean((info.page_pending || waiting) && playable(info.export));
}

function publishable(info) {
  if (!info || info.status === 'recording') return false;
  const status = info.export?.status;
  return status === 'ready' || status === 'pending' || (status === 'failed' && Boolean(info.shared_page || info.page_pending || info.page_removed));
}

// A marker without a live request includes crashes before the ID was saved.
// Keep any previous ID for investigation, never as proof of the new page.
function uncertainPage(info, running = false) {
  const work = info?.page_pending;
  if ((work?.post_in_flight && !running) || work?.status === 'uncertain') {
    return pending('uncertain');
  }
  return null;
}

// A legacy link is still readable, but the current login cannot claim it.
function readOnlyPage(info) {
  return !info?.media_owner || info.media_owner !== info.page_owner;
}

// The tray must keep Take Down available even when no link can be handed out.
function hasPage(info) {
  return Boolean(!info?.page_removed && !uncertainPage(info) && !missingPage(info)?.confirmed &&
    SERVERS.console && validId(info?.shared_page?.id));
}

// Both the recorder and the offline CLI resolve links here. Never use the
// stored URL, or infer a creation receipt from the meeting's own copy.
function pageBinding(dir, id, info, receipt) {
  if (!info || info.page_removed || uncertainPage(info)) return {};
  let ack = receipt === undefined ? readReceipt(path.join(dir, 'page-ack.json')) : receipt;
  if (ack === store.READ_BUSY) return ack;
  const staged = stagedReply(dir, id, info, ack);
  if (staged === store.READ_BUSY) return staged;
  if (staged === INVALID_EVIDENCE) return { conflict: pending('invalid'), invalid: true };
  if (staged) ack = staged.ack;
  if (matchesRemoval(ack, pageKey(id, info), info.shared_page?.id, info.page_creation?.attempt)) {
    if (staged?.superseded || ack.binding !== requestBinding(id, info)) {
      return { conflict: pending('conflict'), superseded: true };
    }
    return { removed: true };
  }
  if (ack?.method === 'DELETE' && info.shared_page) return { conflict: pending('invalid'), invalid: true };
  if (patchConflict(id, info, ack) || !matchesCreation(id, info, ack?.creation)) return { conflict: pending('conflict') };
  const url = hasPage(info) ? `${SERVERS.console}/artifact/${info.shared_page.id}` : null;
  return { creation: ack?.creation, url };
}

const messages = {
  signed_out: "Sign in to see this call's page",
  failed: 'Waiting for a connection',
  rate_limited: 'Processing…',
  removed: "This call's page is taken down",
  invalid: 'Could not update this page.',
  conflict: 'Call.md will check this page again next time it opens.',
  // A publish reply was lost: the page may exist. Copy link (one fresh publish) is the way on, offered beside it.
  uncertain: "This call's page may already be up",
  recording_failed: 'The recording could not be prepared.',
};

// Legacy pages may have no acknowledgement. A damaged file, an incomplete
// success or a receipt for a different page is never equivalent to absence.
function validAck(ack) {
  if (!ack || !Number.isFinite(ack.ts)) return false;
  const { method, status, attempt, page_id: page, creation } = ack;
  if (method === 'DELETE') return status === 'removed' && validId(page) && digest(ack.target) && digest(ack.binding) &&
    (ack.creationAttempt === undefined || validId(ack.creationAttempt));
  if (!validId(attempt) || !['POST', 'PATCH'].includes(method)) return false;
  if (method === 'PATCH' && !validId(page)) return false;
  if (Object.hasOwn(ack, 'creation') && (!creation || creation.page !== page || !validId(creation.target) || !validId(creation.attempt))) return false;
  if (status === 'accepted') return typeof ack.step === 'string' && validId(page) && (method === 'PATCH' || creation?.attempt === attempt) &&
    /^(uploading|processing|failed|ready:[a-z_]+:[a-z_]+)$/.test(ack.step);
  if (status === 'rate_limited') return Number.isFinite(ack.retryAt);
  if (status === 'cancelled') return method === 'POST';
  return method === 'PATCH' && status === 'missing' && validId(ack.missing?.target) &&
    validId(ack.missing.launch) && typeof ack.missing.confirmed === 'boolean';
}

function digest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validStage(stage, identity) {
  return Boolean(identity && stage?.identity === identity && digest(stage.binding) &&
    (stage.version === null || digest(stage.version)) && validAck(stage.ack) &&
    (stage.ack.method !== 'DELETE' || stage.ack.binding === stage.binding));
}

// Only an absent file permits the legacy path. A malformed or incomplete
// record must not authorize a link, a receipt write or a meeting mutation.
function readEvidence(file) {
  try {
    if (!fs.lstatSync(userPath(file)).isFile()) return INVALID_EVIDENCE;
    return store.readInfo(file) ?? INVALID_EVIDENCE;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return store.TRANSIENT_IO.has(error.code) ? store.READ_BUSY : INVALID_EVIDENCE;
  }
}

function readReceipt(file) {
  const ack = readEvidence(file);
  if (ack === null || ack === store.READ_BUSY) return ack;
  return validAck(ack) ? ack : INVALID_EVIDENCE;
}

function copyRecord(file) {
  if (!fs.lstatSync(userPath(file)).isFile()) throw new Error('Invalid page record');
  return JSON.parse(fs.readFileSync(userPath(file), 'utf8'));
}

// Read only the current creation and its originating POST. This is a
// read-only check: never reconcile or repair evidence to authorize Copy.
function copyEvidence(dir, id, info) {
  const identity = pageIdentity(id, info);
  const identities = new Set([identity]);
  if (info.page_creation?.attempt) identities.add(info.page_creation.attempt);
  const post = info.page_pending?.post_id;
  const attempt = post && receiptVersion([id, info.page_owner, post]);
  if (attempt) identities.add(attempt);
  const target = pageKey(id, info);
  const held = heldKey(info);
  if (info.meeting_id && info.meeting_id !== id) return null;
  if (target && !held && Object.hasOwn(info, 'page_creation') && !info.page_creation) return null;
  const matches = ack => {
    if (!validAck(ack)) return false;
    if (ack.method === 'DELETE') {
      // A previous take-down can precede a deliberate restore.
      return !target && (info.page_removed || uncertainPage(info));
    }
    if (ack.method === 'PATCH' && (ack.page_id !== info.shared_page?.id ||
        (ack.status === 'missing' && ack.missing.target !== target))) return false;
    if (ack.status === 'missing' && ack.missing.confirmed && !held) return false;
    if (uncertainPage(info)) {
      // A lost replacement may retain the previous page's receipt. A
      // success for this very attempt must be reconciled, never replayed.
      if (ack.creation && (ack.creation.target !== target || ack.creation.page !== info.shared_page?.id)) return false;
      return ack.status !== 'accepted' || ack.attempt !== attempt;
    }
    if (!matchesCreation(id, info, ack.creation)) return false;
    if (missingPage(info)?.confirmed) return ack.status === 'missing' &&
      receiptVersion(ack.missing) === receiptVersion(missingPage(info));
    return !target || ack.method === 'PATCH' || ack.status === 'accepted';
  };
  try {
    if (!fs.lstatSync(userPath(dir)).isDirectory() || !fs.lstatSync(userPath(path.join(dir, 'info.json'))).isFile()) return null;
    const primary = 'page-ack.json';
    const relevant = () => fs.readdirSync(userPath(dir)).filter(name => name === primary ||
      [...identities].some(key => name === path.basename(tombstoneFile(dir, key)) ||
        (name.startsWith(stagePrefix(key)) && name.endsWith('.json')))).sort();
    const names = relevant();
    const present = names.includes(primary);
    const ack = present ? copyRecord(path.join(dir, primary)) : null;
    if (present && !matches(ack)) return null;
    if (!present && (info.page_creation || missingPage(info)?.confirmed)) return null;
    if (patchConflict(id, info, ack)) return null;
    const records = [ack];
    const version = receiptVersion(ack);
    for (const name of names) {
      if (name === primary) continue;
      const stage = copyRecord(path.join(dir, name));
      if (!identities.has(stage?.identity) || !validStage(stage, stage.identity) ||
          !name.startsWith(stagePrefix(stage.identity)) || stage.ack.method === 'DELETE') return null;
      if (!appliesToRequest(id, info, stage, ack, version)) continue;
      if (!matches(stage.ack) || (held && receiptVersion(stage.ack) !== version)) return null;
      records.push(stage);
    }
    // An older writer may not yet participate in the publication lock.
    if (JSON.stringify(names) !== JSON.stringify(relevant())) return null;
    return { version, offer: offerKey(id, info, records) };
  } catch (error) {
    return store.TRANSIENT_IO.has(error.code) ? store.READ_BUSY : null;
  }
}

function pending(status = 'pending') {
  const message = messages[status];
  return { ok: false, status, message: message || 'Processing…' };
}

// Persist intent, never the payload. Each attempt reads the newest files, including
// changes made during backoff or while the previous request was in flight.
class PageQueue {
  constructor({ dir, auth, fetch, changed, resuming, warnUncertain, warnHeld, timing, verifyLegacy, deleting = () => false, quitting = () => false }) {
    this.dir = dir;
    this.verifyLegacy = verifyLegacy;
    this.deleting = deleting;
    this.quitting = quitting;
    this.auth = auth;
    this.fetch = fetch;
    this.changed = changed;
    this.resuming = resuming;
    this.warnUncertain = warnUncertain;
    this.warnHeld = warnHeld;
    this.launch = randomUUID();
    this.jobs = new Map();
    this.reads = new Map();
    this.copies = new Map();
    // Unlike jobs, a page generation survives an empty queue. Its promise
    // tells invalidated clicks whether Take Down actually succeeded.
    this.pageGenerations = new Map();
    this.commits = new Set();
    this.delay = timing.pageDebounceMs ?? 500;
    this.resumeGap = timing.pageResumeGapMs ?? 2000;
    this.nextResume = 0;
    this.retry = timing.pageRetryMs ?? 15000;
    this.rateLimit = timing.pageRateLimitMs ?? 60000;
  }

  file(id) {
    return path.join(this.dir(id), 'info.json');
  }

  // A queued update may be waiting for its first read, before it even has a job.
  hasWork(id) {
    return this.jobs.has(id) || this.reads.has(id);
  }

  hasWriter(id) {
    const job = this.jobs.get(id);
    return Boolean(job?.running || job?.removing || this.reads.has(id) || this.copies.has(id));
  }

  cancelQueued(id) {
    clearTimeout(this.jobs.get(id)?.timer);
    this.jobs.delete(id);
  }

  /**
   * The page that a Delete of this call takes down, or null when it has none. info: its record, with the account that
   * was confirmed. Reads only. Throws when the call's own files don't agree on one page.
   */
  deletionTarget(dir, id, info) {
    if (uncertainPage(info)) throw new PageError('Uncertain page');
    if (info.page_removed && !info.shared_page) return null;
    if (!info.shared_page && !info.page_creation && !info.page_pending?.post_id) return null;
    const receipt = readReceipt(path.join(dir, 'page-ack.json'));
    const binding = pageBinding(dir, id, info, receipt);
    if (binding === store.READ_BUSY) throw Object.assign(new PageError('Busy'), { code: 'EBUSY' });
    if (binding.removed) return null;
    if (binding.conflict || binding.invalid || binding.superseded) throw new PageError('Invalid page');
    // As in Take Down, a conflicting creation can never become a legacy link.
    const legacy = receipt === null || (receipt.method === 'PATCH' && receipt.page_id === info.shared_page?.id);
    const target = removalTarget(id, {
      owner: info.media_owner, creation: binding.creation, legacy: legacy && info.shared_page?.id,
    }, info);
    if (!target) throw new PageError('Invalid page');
    return target;
  }

  /** Takes a page down for a Delete. guard(credential): asked right before the request. A page that is gone counts too. */
  async removeFor(guard, target) {
    const credential = await this.auth.credential();
    guard(credential);
    await unpublishPage({ fetch: this.fetch, base: SERVERS.pages, credential, id: target });
  }

  owner(credential) {
    try {
      return this.auth.pageOwner(credential);
    } catch {
      // Unavailable identity must block publishing without interrupting the recording.
      return null;
    }
  }

  owns(info, credential) {
    return !readOnlyPage(info) && info.page_owner === this.owner(credential);
  }

  unavailable() {
    return pending(this.auth.status().signedIn ? 'invalid' : 'signed_out');
  }

  held(id, info) {
    if (missingPage(info)?.confirmed) return pending('invalid');
    return uncertainPage(info, this.jobs.get(id)?.posting);
  }

  // A waiting Quit can follow automatic backoff, but cannot supply a login or authorize another POST.
  recordingIssue(id, info, result) {
    if (info?.page_pending?.conflict || result?.status === 'conflict') return 'conflict';
    if (this.held(id, info) || result?.status === 'uncertain') return 'uncertain';
    if (!result && this.jobs.get(id)?.running) return null;
    if (!this.auth.status().signedIn || !this.owns(info)) return 'signed_out';
    if (result?.status === 'invalid') return result.missing ? 'missing' : 'deferred';
    return null;
  }

  readLink(id, info) {
    if (info === store.READ_BUSY) return info;
    if (info?.page_pending?.conflict) return { info, conflict: pending('conflict') };
    if (!info?.shared_page && !info?.page_creation && !info?.page_pending?.patch_binding) return { info };
    const binding = this.updateBinding(id, info);
    return binding === store.READ_BUSY ? binding : { info, ...binding };
  }

  copyOffer(id, info = store.readInfo(this.file(id))) {
    if (!info || info === store.READ_BUSY || this.closed || this.quitting() || this.jobs.get(id)?.removing) return null;
    if (info.page_pending?.post_in_flight) {
      try {
        if (inspectHolder(userPath(path.join(this.dir(id), postLock))) === true) return null;
      } catch (error) {
        if (error.code !== 'ENOENT') return null;
      }
    }
    return copyEvidence(this.dir(id), id, info)?.offer || null;
  }

  // Keep the creation from the original result, even when a successor has
  // exactly the same URL. No promise boundary between validation and write.
  commitCopy(id, result, write) {
    const source = result?.source;
    if (!source || result.meeting_id !== id || this.closed || this.quitting()) return false;
    const { owner, identity, generation } = source;
    const dir = this.dir(id);
    return guardCreation(dir, identity, () => {
      if (!owner || owner !== this.owner()) return false;
      const info = store.readInfo(this.file(id));
      if (!hasPage(info) || info.page_owner !== owner || info.media_owner !== source.mediaOwner ||
          (info.media_owner && info.media_owner !== owner) || recordingIdentity(info) !== source.recording ||
          info.page_pending?.conflict || pageIdentity(id, info) !== identity ||
          result.page.url !== `${SERVERS.console}/artifact/${info.shared_page.id}` || !copyEvidence(dir, id, info)?.offer) return false;
      if (this.closed || this.quitting() || this.jobs.get(id)?.removing || this.pageGenerations.get(id) !== generation) return false;
      // Only the single-instance main process changes this account. Keep
      // the last check and clipboard write in one synchronous turn.
      if (owner !== this.owner()) return false;
      write(result.page.url);
      return true;
    }) === true;
  }

  state(id) {
    const link = this.readLink(id, this.readForResume(id));
    if (link === store.READ_BUSY) return pending();
    const { info, url, conflict } = link;
    if (conflict) return conflict;
    const held = this.held(id, info);
    if (held) return held;
    if (info?.page_pending?.post_in_flight) return pending();
    if (info?.page_removed) return pending('removed');
    if (url) return { ok: true, url };
    if (info?.export?.status === 'failed') return pending('recording_failed');
    if (!this.auth.status().signedIn) return pending('signed_out');
    const job = this.jobs.get(id);
    if (job?.waitingForOwner) return pending('invalid');
    return pending(job?.status || info?.page_pending?.status);
  }

  // A meeting has one current page. Replace its acknowledgement atomically,
  // independently of info.json. Removals bind to the page, updates to the request.
  acknowledgementFile(id) {
    return path.join(this.dir(id), 'page-ack.json');
  }

  // The expected version comes from dispatch, before the network wait.
  // Each successful write advances only this request's comparison point.
  compareAndSwapReceipt(id, guard, ack) {
    return withReceiptLock(this.dir(id), () => {
      const file = this.acknowledgementFile(id);
      const current = readReceipt(file);
      if (current === INVALID_EVIDENCE) {
        guard.superseded = pending('invalid');
        return SUPERSEDED;
      }
      const info = store.readInfo(this.file(id));
      if (current === store.READ_BUSY || info === store.READ_BUSY) return store.READ_BUSY;
      const version = receiptVersion(current);
      const next = receiptVersion(ack);
      const alreadyRemoved = version === next && ack.method === 'DELETE' && info?.page_removed &&
        !info.shared_page && !info.page_pending && info.page_owner === guard.owner;
      const advanced = version !== next && version !== guard.version && !cancelsRejection(ack, current);
      if (!info || advanced || (!alreadyRemoved && !guard.owns(info))) {
        guard.superseded = uncertainPage(info) || pending('invalid');
        return SUPERSEDED;
      }
      // A resumed reply has no live request to vouch for it. Revalidate
      // the staged record too, after acquiring the receipt lock.
      if (guard.replay) {
        const staged = readEvidence(guard.staged);
        if (staged === store.READ_BUSY) return staged;
        if (!validStage(staged, guard.replay.identity) || staged.binding !== guard.replay.binding ||
            staged.version !== guard.version || receiptVersion(staged.ack) !== next) {
          guard.superseded = pending('invalid');
          return SUPERSEDED;
        }
      }
      // A deletion also wins over a 404 waiting for local verification.
      if (ack.method === 'PATCH') {
        const staged = stagedReply(this.dir(id), id, info, current);
        if (staged === store.READ_BUSY) return staged;
        if (staged === INVALID_EVIDENCE || staged?.ack.method === 'DELETE') {
          guard.superseded = pending('conflict');
          return SUPERSEDED;
        }
      }
      if (version !== next) {
        if (cancelsRejection(ack, current)) {
          // The rejected POST is now verified. Retire its matching stage
          // before the cancellation supersedes the receipt.
          const prior = stagedReply(this.dir(id), id, info, current, { verifiedOnly: true });
          if (prior?.file) retireStage(this.dir(id), id, info, prior.file, current);
        }
        try {
          store.writeJson(file, ack, undefined, { writer: 'page', info });
        } catch {
          // The meeting can still retain this response while the receipt is busy.
          return info;
        }
        const verified = readReceipt(file);
        if (verified === INVALID_EVIDENCE) {
          guard.superseded = pending('invalid');
          return SUPERSEDED;
        }
        if (verified === store.READ_BUSY || receiptVersion(verified) !== next) return store.READ_BUSY;
      }
      guard.version = next;
      guard.saved = ack;
      if (guard.staged) {
        retireStage(this.dir(id), id, info, guard.staged, ack);
        delete guard.staged;
      }
      return info;
    });
  }

  // Receipt promotion and local removal are separate effects. A restore
  // can start between them. Never write back the discovery snapshot.
  reconcileRemoval(id, info, expected, removalOnly) {
    const dir = this.dir(id);
    const identity = pageIdentity(id, info);
    const version = receiptVersion(expected);
    const result = guardCreation(dir, identity, () => {
      const ack = readReceipt(this.acknowledgementFile(id));
      if (ack === store.READ_BUSY || ack === INVALID_EVIDENCE || receiptVersion(ack) !== version) return store.READ_BUSY;
      const stage = stagedReply(dir, id, info, ack);
      if (stage === store.READ_BUSY || stage === INVALID_EVIDENCE ||
          (stage && (stage.superseded || receiptVersion(stage.ack) !== version))) return store.READ_BUSY;
      const latest = store.readInfo(this.file(id));
      if (!latest || latest === store.READ_BUSY || latest.page_removed || uncertainPage(latest) ||
          pageIdentity(id, latest) !== identity || requestBinding(id, latest) !== ack.binding ||
          (removalOnly && !this.owns(latest))) return latest;
      this.applyRemoval(latest);
      store.writeJson(this.file(id), latest, undefined, PAGE);
      return latest;
    });
    return result === SUPERSEDED ? null : result;
  }

  // Reconcile before scheduling and again after each wait before dispatch.
  readForResume(id, explicit = false, info = store.readInfo(this.file(id)), { removalOnly = false } = {}) {
    const file = this.file(id);
    const attempt = attemptKey(id, info);
    const active = this.jobs.get(id);
    const target = pageKey(id, info);
    // Only the live DELETE may apply its receipt and announce the change.
    // A reader can reconcile it after a restart, when that owner is gone.
    if (target && active?.removal?.target === target) return store.READ_BUSY;
    if ((!attempt && !target) || info.page_removed || (attempt && active?.running && active.attempt === attempt)) return info;
    try {
      let ack = readReceipt(this.acknowledgementFile(id));
      if (ack === store.READ_BUSY) return ack;
      const staged = stagedReply(this.dir(id), id, info, ack);
      if (staged === store.READ_BUSY) return staged;
      if (staged === INVALID_EVIDENCE || (staged && (staged.superseded || !ownsStage(id, info, staged)))) return info;
      const candidate = staged?.ack ?? ack;
      if (removalOnly && !matchesRemoval(candidate, target, info.shared_page?.id, info.page_creation?.attempt)) return info;
      if (staged && !staged.archived) {
        const guard = { version: staged.version, staged: staged.file, replay: staged,
          owns: latest => ownsStage(id, latest, staged) };
        const latest = this.compareAndSwapReceipt(id, guard, staged.ack);
        if (!guard.saved) return store.READ_BUSY;
        info = latest;
        ack = staged.ack;
      }
      if (matchesRemoval(ack, target, info.shared_page?.id, info.page_creation?.attempt) && !uncertainPage(info)) {
        if (ack.binding !== requestBinding(id, info)) return info;
        return this.reconcileRemoval(id, info, ack, removalOnly);
      }
      if (removalOnly || !attempt || patchConflict(id, info, ack)) return info;
      if (ack?.attempt !== attempt && info.page_pending.post_in_flight) {
        // Older builds saved interrupted creates in the meeting log.
        const events = store.readJsonLines(path.join(this.dir(id), 'events.jsonl'), { strict: true });
        const event = events.findLast(e => e?.attempt === attempt && e.t === 'page_created');
        if (!event || receiptVersion(ack) !== (event.previousReceipt ?? null) ||
            (event.binding && event.binding !== requestBinding(id, info))) return info;
        const guard = { version: receiptVersion(ack), owns: latest => attemptKey(id, latest) === attempt &&
          (!event.binding || event.binding === requestBinding(id, latest)) };
        ack = { ...event, method: 'POST', creation: creationReceipt(id, info.page_owner, event) };
        const latest = this.compareAndSwapReceipt(id, guard, ack);
        if (latest === SUPERSEDED) return info;
        if (!guard.saved) return store.READ_BUSY;
        info = latest;
      }
      // A parked PATCH can outlive a lock on the receipt file. Its meeting
      // copy proves only the response, never which POST created this page.
      const reply = info.page_pending.patch_reply;
      if (info.page_pending.patch_id && ack?.attempt !== attempt && reply?.method === 'PATCH' &&
          reply.attempt === attempt && matchesCreation(id, info, ack?.creation)) {
        ack = reply;
      }
      if (ack?.attempt !== attempt || (info.page_pending.patch_id && ack.page_id !== info.shared_page.id)) return info;
      if (info.page_pending.patch_id && !matchesCreation(id, info, ack.creation)) return info;
      if (ack.status === 'cancelled') {
        if (ack.method !== 'POST' || !info.page_pending.post_in_flight || info.shared_page) return info;
        this.applyRemoval(info);
      } else if (ack.status === 'missing') {
        info.page_pending = { status: 'invalid', missing: ack.missing };
      } else if (ack.retryAt) {
        info.page_pending = ack.manual
          ? { status: 'uncertain', post_id: info.page_pending.post_id, retryAt: ack.retryAt }
          : { status: 'rate_limited', retryAt: ack.retryAt, missing: missingPage(info) || undefined };
      } else {
        if (!validId(ack.page_id) || !ack.step) return info;
        this.applyPage(info, ack);
        // Reconcile edits made since dispatch. An already confirmed step
        // is a local no-op, never a second PATCH.
        info.page_pending = {};
      }
      store.writeJson(file, info, undefined, PAGE);
      return info;
    } catch (error) {
      if (explicit && !store.TRANSIENT_IO.has(error.code)) throw error;
      // Never let an unreadable acknowledgement authorize a new request.
      return store.READ_BUSY;
    }
  }

  // Keep a conflicting edit for the next launch, outside the active queue.
  // Retain the request marker and any backoff while the binding is in doubt.
  parkConflict(id, info, reply) {
    const repeated = Boolean(info.page_pending?.conflict);
    if (!repeated || reply) {
      info.page_pending = { ...info.page_pending, conflict: true };
      if (reply) info.page_pending.patch_reply = reply;
      try {
        store.writeJson(this.file(id), info, undefined, PAGE);
      } catch (error) {
        if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
        throw error;
      }
    }
    const job = this.jobs.get(id);
    if (job) {
      job.dirty = false;
      clearTimeout(job.timer);
      if (!job.running && !job.removing) this.jobs.delete(id);
    }
    const result = { ...pending('conflict'), repeated };
    if (!this.closed) this.changed(id, result, info);
    return result;
  }

  updateBinding(id, info, receipt) {
    const binding = pageBinding(this.dir(id), id, info, receipt);
    if (binding.superseded || binding.invalid) return binding;
    if (binding === store.READ_BUSY || binding.removed) return store.READ_BUSY;
    if (!binding.conflict) return binding;
    const conflict = this.parkConflict(id, info);
    return conflict === store.READ_BUSY ? conflict : { conflict };
  }

  applyRemoval(info) {
    delete info.shared_page;
    delete info.page_title_edit;
    delete info.page_step;
    delete info.page_playback_version;
    delete info.page_pending;
    info.page_creation = null;
    info.page_removed = true;
  }

  applyPage(info, ack) {
    info.shared_page = { id: ack.page_id, url: `${SERVERS.console}/artifact/${ack.page_id}`, shared_at: new Date(ack.ts).toISOString() };
    if (ack.method === 'POST' || ack.t === 'page_created') {
      info.page_creation = ack.creation || creationReceipt(info.meeting_id, info.page_owner, ack);
    }
    if (ack.titleEdit === info.page_title_edit) delete info.page_title_edit;
    info.page_step = ack.step;
    if (ack.playback) info.page_playback_version = ack.playback;
    else delete info.page_playback_version;
  }

  // Classify a legacy page before repairing its player or scheduling a
  // refresh. Do not change the caller's snapshot until the marker is durable.
  markLegacyPlayback(id, info) {
    if (!info.page_owner || info.page_removed || !info.shared_page?.id || info.page_playback_version != null ||
        !/^ready(:|$)/.test(info.page_step) || uncertainPage(info)) return;
    info.page_playback_version = 0;
    try {
      store.writeJson(this.file(id), info, undefined, PAGE);
    } catch (error) {
      delete info.page_playback_version;
      throw error;
    }
  }

  // An earlier click must not authorize a different page after a
  // delayed ownership check. Read the current target at the point of use.
  verifiedPage(initial, read) {
    const info = read();
    if (info.shared_page?.id !== initial.shared_page?.id || info.page_removed !== initial.page_removed ||
        JSON.stringify(info.page_pending) !== JSON.stringify(initial.page_pending)) throw new Error('Page changed');
    if (!this.owns(info)) throw Object.assign(new Error('Page unavailable'), { denied: Boolean(info.page_owner) });
    return info;
  }

  async cancelledCopy(id) {
    return { page: await this.pageGenerations.get(id) };
  }

  // Claim an explicit copy before its first potentially delayed read. Background
  // updates can still mark the job dirty, but cannot inherit that permission.
  copy(id, retryUncertain, expectedPage) {
    if (this.closed || this.quitting()) return { page: copyFailure() };
    // A click during Take Down cannot copy the dead URL or authorize a restore.
    const generation = this.pageGenerations.get(id);
    const current = () => generation === this.pageGenerations.get(id);
    if (this.jobs.get(id)?.removing) return this.cancelledCopy(id);
    const owner = this.owner();
    const active = this.copies.get(id);
    if (retryUncertain && active) {
      return active.owner === owner && active.expectedPage === expectedPage ? active.promise : { page: this.unavailable() };
    }
    let restoreOffered;
    const request = store.withInfo(this.file(id), async ({ info, url, conflict }) => {
      if (!current()) return this.cancelledCopy(id);
      if (conflict) return { page: conflict };
      if (!info) return { page: { ok: false, message: `No meeting ${id}.` } };
      // Pre-ownership links remain readable. Missing ownership never grants
      // a reservation to publish or permission to write the clipboard.
      if (retryUncertain && (!owner || owner !== this.owner() || (info.page_owner && owner !== info.page_owner))) {
        return { page: this.unavailable() };
      }
      if (info.page_removed && !restoreOffered) return { page: pending('removed') };
      // A row can resolve or be taken down while its click waits for the disk.
      if (this.quitting() || this.closed) return { page: copyFailure() };
      let offer = retryUncertain && this.copyOffer(id, info);
      if (retryUncertain && (!offer || (expectedPage !== undefined && expectedPage !== offer))) return { page: copyFailure() };
      if (!url && !info.media_owner && !uncertainPage(info)) {
        try {
          const read = await this.verifyLegacy(id, info);
          if (!current()) return this.cancelledCopy(id);
          const verified = this.verifiedPage(info, read);
          // Ownership proof may add media_owner. Nothing else in the offer
          // may change while the account is being verified.
          if (retryUncertain) {
            if (this.copyOffer(id, { ...verified, media_owner: info.media_owner }) !== offer) return { page: copyFailure() };
            offer = this.copyOffer(id, verified);
            if (!offer) return { page: copyFailure() };
          }
          info = verified;
        } catch {
          return { page: this.unavailable() };
        }
      }
      if (this.closed || this.quitting()) return { page: copyFailure() };
      const { title, page_removed: restored } = info;
      // Carry the authorised evidence through a delayed POST. Never infer
      // legacy ownership from a field that disappeared after the click.
      const source = { owner: info.page_owner, mediaOwner: info.media_owner, recording: recordingIdentity(info),
        identity: pageIdentity(id, info), generation };
      if (url) return { page: { ok: true, url }, title, restored, source };
      const page = await store.patiently(() => this.queue(id, info, { restore: true, immediate: true, retryUncertain, offer }, generation));
      if (!page?.ok || !current()) return { page, title, restored };
      // A create or recovery may have waited on the network. Hand out only
      // the very link that is now independently confirmed on disk.
      return store.withInfo(this.file(id), link => ({
        page: link.conflict || (link.url && link.url === page.url ? page : pending('invalid')), title, restored,
        source: page.identity && { ...source, identity: page.identity },
      }), {
        read: () => this.readLink(id, this.readForResume(id, true)),
        cancelled: () => this.closed || !current(),
      });
    }, {
      read: file => {
        const info = store.readInfo(file);
        // Reconciliation can reveal a completed deletion. Only a click that
        // started on an already removed page may authorize a new publication.
        if (info && info !== store.READ_BUSY) restoreOffered ??= Boolean(info.page_removed);
        if (!retryUncertain && uncertainPage(info)) return { info };
        if (retryUncertain && expectedPage === null && info && info !== store.READ_BUSY) {
          // Recent Calls saw no usable link. Finish a verified take-down
          // only. A different, freshly offered action must request a restore.
          if (this.owns(info)) this.readForResume(id, false, info, { removalOnly: true });
          return { conflict: copyFailure() };
        }
        if (retryUncertain && expectedPage !== undefined && info && info !== store.READ_BUSY &&
            expectedPage !== this.copyOffer(id, info)) return { conflict: copyFailure() };
        return this.readLink(id, this.readForResume(id, retryUncertain, info));
      },
      cancelled: () => this.closed || !current(),
    }).then(result => {
      if (!current()) return this.cancelledCopy(id);
      return result;
    });
    if (!retryUncertain) return request;
    const promise = request.finally(() => {
      if (this.copies.get(id)?.promise === promise) this.copies.delete(id);
    });
    this.copies.set(id, { owner, promise, expectedPage });
    return promise;
  }

  update(id, options = {}) {
    const generation = this.pageGenerations.get(id);
    if (this.jobs.get(id)?.removing) return pending();
    const read = Symbol();
    this.reads.set(id, read);
    const release = () => {
      if (this.reads.get(id) === read) this.reads.delete(id);
    };
    return store.withInfo(this.file(id), info => {
      try {
        const result = this.queue(id, info, options, generation);
        if (result !== store.READ_BUSY) release();
        return result;
      } catch (error) {
        // Keep ownership through every local retry, including consecutive
        // failures writing the first marker. A newer update supersedes it.
        if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
        release();
        throw error;
      }
    }, {
      read: () => this.readForResume(id),
      cancelled: () => this.closed || this.reads.get(id) !== read || generation !== this.pageGenerations.get(id),
    });
  }

  queue(id, info, { restore = false, immediate = false, resumed = false, retryUncertain = false, offer }, generation) {
    if (generation !== this.pageGenerations.get(id) || this.jobs.get(id)?.removing) return pending();
    const file = this.file(id);
    // Changes during a live create still need a PATCH if the create succeeds.
    const held = this.held(id, info);
    // Only a deliberate Copy link can authorize one fresh create. Never
    // persist this permission or pass it on to a timer, refresh or restart.
    if (held && !(retryUncertain && restore && immediate)) return held;
    if (held && info.page_pending.retryAt > Date.now()) return held;
    if (!publishable(info) || (this.deleting(id) && !(retryUncertain && offer))) return pending();
    if (info.page_removed && !restore) return pending('removed');
    if (this.closed || !SERVERS.pages || !SERVERS.console) return pending('invalid');
    if (readOnlyPage(info)) return pending('invalid');
    // In particular, a different account must not undo a take-down, even locally.
    if (restore && !this.owns(info)) return this.unavailable();
    let job = this.jobs.get(id);
    if (immediate && job?.running) return job.running;
    if (!job?.running && !restore) {
      const binding = this.updateBinding(id, info);
      if (binding === store.READ_BUSY) return binding;
      if (binding.conflict) return binding.conflict;
      // A matching receipt makes this pending edit eligible again, including
      // the recording wait if the page still needs its first playable version.
      if (info.page_pending?.conflict) {
        delete info.page_pending.conflict;
        store.writeJson(file, info, undefined, PAGE);
      }
    }
    this.markLegacyPlayback(id, info);
    // Restoring a removed page is permission for this dispatch only. Until
    // its POST marker is durable, a restart must still see a removed page.
    if (!info.page_pending && !info.page_removed) {
      info.page_pending = {};
      store.writeJson(file, info, undefined, PAGE);
    }
    if (!job) {
      const { status, retryAt } = info.page_pending || {};
      job = { status, retryAt, attempts: 0, resumed };
      this.jobs.set(id, job);
    }
    job.recordingPending = needsRecordingUpdate(info);
    if (job.recordingPending && this.owns(info)) this.resuming(id, info);
    job.dirty = true;
    if (job.removing) return pending();
    if (job.running) return job.running;
    return this.schedule(id, job, immediate, held && heldKey(info), Boolean(info.page_removed), offer);
  }

  schedule(id, job, immediate = false, recovery = null, restore = false, offer) {
    if (this.closed || job.removing || job.running) return pending();
    const wait = Math.min(3600000, Math.max(0, (job.retryAt || 0) - Date.now()));
    // A timer and its delayed reads have one owner. Once dispatched, the
    // owner keeps the slot through commit and further edits only mark it dirty.
    const generation = { page: this.pageGenerations.get(id), restore: restore && immediate && !wait, recovery: Boolean(recovery), offer };
    job.generation = generation;
    clearTimeout(job.timer);
    if (immediate && !wait) {
      job.resumed = false;
      return this.run(id, job, generation, recovery);
    }
    job.timer = setTimeout(() => this.run(id, job, generation), Math.max(wait, this.delay));
    job.timer.unref();
    return this.state(id);
  }

  signedIn() {
    // Sign-in can beat the initial read, the first timer or a parked job.
    for (const id of new Set([...this.reads.keys(), ...this.jobs.keys()])) {
      const job = this.jobs.get(id);
      const info = this.readForResume(id);
      if (info === store.READ_BUSY) {
        // This holds Quit only. Dispatch must still verify the account on a fresh read.
        if (job?.recordingPending || this.reads.has(id)) this.resuming(id, null);
      } else if (this.owns(info) && needsRecordingUpdate(info)) this.resuming(id, info);
      if (job && !job.running && (job.waitingForOwner || job.status === 'signed_out')) {
        if (job.status === 'signed_out') job.retryAt = 0;
        this.schedule(id, job);
      }
    }
  }

  // Render, bind the request marker and dispatch from a single snapshot.
  // A POST enters here under the creation guards, before the first await.
  async publishSnapshot(id, info, { client, job, creation, current, url, version }) {
    if (!publishable(info) || (this.deleting(id) && !(job.generation.recovery && job.generation.offer))) return pending();
    let call;
    try {
      call = R.loadMeeting(this.dir(id), info, { whole: true });
    } catch (error) {
      // Another program holds one of the call's files. A page built without it would be wrong, and its step
      // would keep it wrong: send nothing and try again later. A click on Copy link is never replayed.
      const clicked = job.generation.restore || job.generation.recovery;
      // One line for the whole wait, and one for each refused click. Never the error itself: its message has the path.
      if (clicked || !job.fileHeld) this.warnHeld(error.file, error.code || error.name);
      if (clicked) return { superseded: copyFailure() };
      job.fileHeld = true;
      return pending('busy');
    }
    job.fileHeld = false;
    const model = R.buildReview(call);
    // Regeneration can also come from progress, title changes or notes arriving
    // before the player. Send only visible steps, folding those changes into the next one.
    const step = model.pageStage === 'ready' ? ['ready', model.summaryStatus, model.coachStatus].join(':') : model.pageStage;
    if (client.id && !info.page_title_edit && !missingPage(info) && info.page_step === step && (model.pageStage !== 'ready' || recordingOnPage(info))) {
      return { ok: true, updated: true, unchanged: true, id: client.id, url };
    }
    // No invitees on the page, whoever it is shared with (lib/review.js renderSharedHtml).
    const html = R.renderSharedHtml(model, { streamUrl: info.export.stream_url });
    if (model.pageStage === 'ready' && !sharedPlayback(html, model, info.export.stream_url)) return pending();
    // Another resumed job can dispatch during credential renewal. Space
    // actual requests, excluding time spent rendering the first page.
    if (job.resumed && Date.now() < this.nextResume) {
      job.dirty = true;
      return;
    }
    if (!current() || this.closed || (!client.id && this.quitting()) ||
        !this.owns(info) || !this.owns(info, client.credential)) return { superseded: copyFailure() };
    // A crash after dispatch may leave an untracked page. Only server-side
    // idempotency can make a retry safe when the POST response was lost.
    const beforePost = () => {
      // No await between the verified snapshot and this marker.
      delete info.page_removed;
      info.page_creation = null;
      info.page_pending = { post_in_flight: true, post_id: randomUUID() };
      store.writeJson(this.file(id), info, undefined, REQUEST);
      job.attempt = attemptKey(id, info);
      job.optionalPatch = false;
      const posting = { attempt: job.attempt, owner: info.page_owner, prior: info.shared_page?.id };
      job.posting = posting;
      job.guard = { info, version, binding: requestBinding(id, info), identity: pageIdentity(id, info), owns: latest => posting.accepted
        ? !attemptKey(id, latest) && matchesCreation(id, latest, posting.accepted.creation)
        : latest.page_pending?.post_in_flight && posting.prior === latest.shared_page?.id && attemptKey(id, latest) === posting.attempt };
    };
    if (client.id) {
      const previous = missingPage(info);
      job.creation = creation;
      job.pageOwner = info.page_owner;
      job.missing = { target: pageKey(id, info), launch: this.launch, confirmed: Boolean(previous?.launch && previous.launch !== this.launch) };
      const request = randomUUID();
      const binding = { request, target: pageKey(id, info), version };
      info.page_pending = { patch_id: request, patch_binding: binding, missing: previous || undefined };
      store.writeJson(this.file(id), info, undefined, REQUEST);
      job.patchId = request;
      job.guard = { info, version, binding: requestBinding(id, info), identity: pageIdentity(id, info),
        owns: latest => latest.page_pending?.patch_id === request };
      job.attempt = attemptKey(id, info);
      job.pageId = client.id;
    }
    job.previousStep = info.page_step;
    job.previousPlayback = info.page_playback_version;
    if (!this.owns(info, client.credential)) return { superseded: this.unavailable() };
    const publishing = publishPage({ ...client, title: info.title, html, collectionId: info.collection_id || undefined, beforePost });
    if (job.resumed) this.nextResume = Date.now() + this.resumeGap;
    const page = await publishing;
    return { ok: true, ...page, step, titleEdit: info.page_title_edit };
  }

  async send(id, { remove, job, recovery, current = () => true }) {
    let credential;
    try {
      credential = await this.auth.credential();
      if (!current() || this.closed || (job?.generation.offer && this.quitting())) return;
      return await store.withInfo(this.file(id), async ({ info, creation, conflict, url, version }) => {
        if (!current()) return;
        if (conflict) return remove ? conflict : { superseded: conflict };
        const held = uncertainPage(info);
        if (held && !recovery) return held;
        if (!credential) return pending(this.auth.status().signedIn ? 'failed' : 'signed_out');
        if (!info) return pending('invalid');
        if (job?.generation.restore) {
          if (!info.page_removed || info.shared_page) return pending('invalid');
        } else if (info.page_removed) return pending('removed');
        // The login may have changed while the credential was being renewed.
        if (!this.owns(info, credential)) return this.unavailable();
        // Recheck the exact hold after credential renewal, immediately before
        // dispatch. A newer acknowledgement already supplies the requested URL.
        if (recovery && recovery !== heldKey(info)) {
          return { superseded: url ? { ok: true, url } : held || pending('invalid') };
        }
        const client = { fetch: this.fetch, base: SERVERS.pages, console: SERVERS.console, credential, id: recovery ? null : info.shared_page?.id };
        if (info.shared_page && !recovery && !client.id) return pending('invalid');
        if (remove) {
          const target = removalTarget(id, remove, info);
          if (!target) return pending('invalid');
          const binding = requestBinding(id, info);
          remove.guard = { info, version, binding, identity: pageIdentity(id, info), owner: info.page_owner,
            owns: latest => removalTarget(id, remove, latest) === target && requestBinding(id, latest) === binding };
          const release = reserveRequest(this.dir(id), removalLock(remove.guard.identity), info);
          if (typeof release !== 'function') return pending('invalid');
          remove.release = release;
          if (!this.owns(info, credential)) return this.unavailable();
          const deleted = await unpublishPage({ ...client, id: target });
          if (!deleted && !this.owns(info, credential)) return pending('invalid');
          return { ok: true };
        }
        const publish = snapshot => this.publishSnapshot(id, snapshot, { client, job, creation, current, url, version });
        if (client.id) return publish(info);
        // The lease spans the network request and its acknowledgement. A
        // second queue cannot mistake this POST for an abandoned marker.
        const dir = this.dir(id);
        const identity = pageIdentity(id, info);
        const release = reserveRequest(dir, postLock, info);
        if (typeof release !== 'function') {
          if (release === store.READ_BUSY && !job.generation.offer && !recovery) job.dirty = true;
          return { superseded: copyFailure() };
        }
        job.releasePost = release;
        const publishing = guardCreation(dir, identity, () => {
          const latest = store.readInfo(this.file(id));
          if (latest === store.READ_BUSY) return latest;
          if (!latest || requestBinding(id, latest) !== requestBinding(id, info) ||
              latest.page_removed !== info.page_removed || heldKey(latest) !== heldKey(info) ||
              recordingIdentity(latest) !== recordingIdentity(info)) return null;
          const evidence = copyEvidence(dir, id, latest);
          if (evidence === store.READ_BUSY) return evidence;
          if (!evidence || evidence.version !== version || (job.generation.offer && job.generation.offer !== evidence.offer)) return null;
          if (this.closed || this.quitting() || !current()) return null;
          return publish(latest);
        });
        if (!publishing?.then) {
          if (publishing === store.READ_BUSY && !job.generation.offer && !recovery) job.dirty = true;
          return { superseded: copyFailure() };
        }
        return publishing;
      }, {
        read: () => {
          const raw = store.readInfo(this.file(id));
          if (raw === store.READ_BUSY) return raw;
          if (job?.generation?.offer && (job.generation.restore || (recovery && heldKey(raw) === recovery)) &&
              (!raw || this.quitting() || this.copyOffer(id, raw) !== job.generation.offer)) {
            return { conflict: copyFailure() };
          }
          const info = this.readForResume(id, true, raw);
          if (info === store.READ_BUSY) return info;
          const receipt = readReceipt(this.acknowledgementFile(id));
          if (receipt === store.READ_BUSY) return receipt;
          if (receipt === INVALID_EVIDENCE) return { conflict: copyFailure() };
          const binding = remove ? pageBinding(this.dir(id), id, info, receipt) : this.updateBinding(id, info, receipt);
          return binding === store.READ_BUSY ? binding : { info, version: receiptVersion(receipt), ...binding };
        },
        cancelled: () => this.closed || !current(),
      });
    } catch (error) {
      if (!current()) return;
      remove?.onError?.(error);
      // A 404 can also mean this login cannot see the original page.
      if (error instanceof PageError && error.code === 'missing' && job.pageOwner !== this.owner(credential)) return pending('invalid');
      if (job?.posting && error instanceof PageError && error.code === 'account_unavailable') return pending('failed');
      // Only explicit pre-insert rejections clear the marker. A failed fetch,
      // server error or unusable success response cannot rule out acceptance.
      if (job?.posting && !(error instanceof PageError && [400, 401, 429].includes(error.status))) {
        return pending('uncertain');
      }
      // As for recording writes, renew for the next attempt without replaying this write.
      if (error instanceof PageError && error.status === 401) {
        await store.withInfo(this.file(id), info => {
          if (current() && this.owns(info, credential)) this.auth.credential({ refresh: true, used: credential }).catch(() => {});
        }, { cancelled: () => this.closed || !current() });
        if (!current()) return;
        if (this.auth.status().signedIn) return pending('failed');
      }
      return pending(error instanceof PageError ? error.code : 'failed');
    }
  }

  run(id, job, generation, recovery = null) {
    const current = () => this.jobs.get(id) === job && job.generation === generation &&
      generation.page === this.pageGenerations.get(id);
    const cancelled = () => this.closed || job.removing || !current();
    if (cancelled()) return pending();
    return store.withInfo(this.file(id), info => {
      if (cancelled()) return pending();
      if (job.running) return job.running;
      info = this.readForResume(id, false, info);
      if (info === store.READ_BUSY) return info;
      const binding = this.updateBinding(id, info);
      if (binding === store.READ_BUSY) return binding;
      if (binding.conflict) return binding.conflict;
      if (info?.page_pending?.status === 'rate_limited') {
        job.retryAt = Math.max(job.retryAt || 0, info.page_pending.retryAt || 0);
      }
      if (job.retryAt > Date.now()) return this.schedule(id, job);
      return this.dispatch(id, job, generation, current, recovery, info);
    }, { cancelled });
  }

  dispatch(id, job, generation, current, recovery, info) {
    // Park without disturbing durable pending work or the original retry deadline.
    job.waitingForOwner = this.auth.status().signedIn && !this.owns(info);
    if (job.waitingForOwner) return pending('invalid');
    // Avoid a credential lookup while we already know the queue must wait.
    if (job.resumed) {
      const now = Date.now();
      if (now < this.nextResume) {
        job.timer = setTimeout(() => this.run(id, job, generation), this.nextResume - now);
        job.timer.unref();
        return;
      }
    }
    clearTimeout(job.timer);
    job.dirty = false;
    job.attempt = job.pageId = null;
    job.optionalPatch = Boolean(!recovery && info?.shared_page?.id && recordingOnPage(info));
    job.running = this.send(id, { job, recovery, current }).then(result => {
      if (!current() || !result) return pending();
      if (result.superseded) return result.superseded;
      if (generation.restore && !job.posting) return result;
      const receivedAt = Date.now();
      const ack = this.acknowledgement(id, job, recovery, result, receivedAt);
      // Only a definite pre-insert rejection can be cancelled. A lost
      // reply remains uncertain even when Take Down is waiting.
      const rejection = job.posting && !job.posting.prior && !recovery && !result.ok && result.status !== 'uncertain';
      const cancelled = rejection && { method: 'POST', status: 'cancelled', attempt: job.attempt, ts: receivedAt,
        rejected: ack?.status === 'rate_limited' ? receiptVersion(ack) : undefined };
      const receipt = () => cancelled && job.posting?.takeDown ? cancelled : ack;
      const previousReceipt = job.guard?.version;
      let logged = false;
      const interruptedCreate = () => {
        if (!job.posting || !result.ok || logged) return;
        try {
          // Keep interrupted POSTs recoverable by builds using the older marker.
          store.appendJsonLine(path.join(this.dir(id), 'events.jsonl'), {
            t: 'page_created', previousReceipt, binding: job.guard.binding, ...ack,
          }, { writer: 'page', info: job.guard.info, reply: true });
          logged = true;
        } catch {
          // Try again at the next local commit.
        }
      };
      const commit = this.saveResponse(id, job.guard, receipt, (latest, checkpoint) => current()
        ? this.commit(id, job, recovery, result, latest, receivedAt, checkpoint) : pending(), {
        waiting: interruptedCreate,
        cancelled: () => !current(),
        onPersist: rejection ? persist => { job.posting.persist = persist; } : undefined,
      });
      return Promise.resolve(commit).then(outcome => {
        if (current() && (!outcome || outcome.status === 'uncertain')) interruptedCreate();
        return outcome;
      });
    }).catch(() => pending('failed')).finally(() => {
      job.releasePost?.();
      delete job.releasePost;
      if (this.jobs.get(id) !== job || job.generation !== generation) return;
      job.posting = false;
      job.running = null;
      if (job.dirty && !job.removing) this.schedule(id, job);
      else if (!job.removing) this.jobs.delete(id);
    });
    return job.running;
  }

  // Keep received replies separate from outstanding network work. A late
  // optional update or removal still gets its bounded local commit.
  saveResponse(id, guard, receipt, consume, { onPersist, ...options } = {}) {
    const file = this.file(id);
    const replyAt = performance.now();
    const persist = () => {
      // Take Down can supersede a saved rate limit while the meeting
      // write backs off. Persist the new disposition before each attempt.
      const ack = receipt();
      if (!ack) return store.readInfo(file);
      if (guard.superseded) return SUPERSEDED;
      if (guard.stagedAck !== ack) {
        // Write ahead of both regular files, even when every read succeeds.
        const { identity, binding, version } = guard;
        const staged = path.join(this.dir(id), `${stagePrefix(identity)}${randomUUID()}.json`);
        try {
          const write = () => {
            store.writeJson(staged, { identity, binding, version, ack }, undefined, { writer: 'page', info: guard.info, reply: true });
            return true;
          };
          // Copy and creation require BOTH locks. Either one alone excludes
          // them while we publish the exact reply ahead of the receipt CAS.
          const dir = this.dir(id);
          const written = guarded(dir, [stageLock(identity)], write);
          if (written !== true && withReceiptLock(dir, write) !== true) return store.READ_BUSY;
          guard.staged = staged;
          guard.stagedAck = ack;
        } catch {
          return store.READ_BUSY;
        }
      }
      return this.compareAndSwapReceipt(id, guard, ack);
    };
    onPersist?.(persist);
    let committed;
    const result = store.withInfo(file, info => {
      if (info === SUPERSEDED) return guard.superseded || pending('invalid');
      if (committed) return committed;
      const ack = receipt();
      const outcome = consume(info, { ack, persisted: guard?.saved === ack });
      const needsReceipt = outcome?.status === 'conflict' || (outcome?.ok && ack?.method === 'POST');
      if (!ack || guard.saved === ack || !needsReceipt) return outcome;
      // The meeting now holds the reply. Retry only the independent write,
      // without reapplying a change or notifying again on each disk attempt.
      committed = outcome;
      return store.READ_BUSY;
    }, {
      ...options,
      read: () => {
        const info = persist();
        if (committed && info !== SUPERSEDED && guard.saved !== receipt()) return store.READ_BUSY;
        return info;
      },
      deadline: () => this.closed
        ? Math.min(this.teardownDeadline, Math.max(this.closedAt, replyAt) + CLOSE_GRACE_MS)
        : committed ? replyAt + CLOSE_GRACE_MS : Infinity,
    });
    if (!result?.then) {
      if (receipt() && guard.saved !== receipt()) persist();
      return result;
    }
    this.commits.add(result);
    return result.then(outcome => outcome ?? committed).finally(() => {
      if (receipt() && guard.saved !== receipt()) persist();
      this.commits.delete(result);
    });
  }

  acknowledgement(id, job, recovery, result, ts) {
    if (!job.attempt || result.unchanged) return null;
    const ack = { ts, attempt: job.attempt, page_id: result.id || job.pageId, method: job.posting ? 'POST' : 'PATCH' };
    if (job.posting && result.ok) ack.creation = creationReceipt(id, job.posting.owner, ack);
    if (!job.posting && job.creation) ack.creation = job.creation;
    if (result.ok) return { ...ack, status: 'accepted', step: result.step, ...(result.titleEdit && { titleEdit: result.titleEdit }), playback: result.step.startsWith('ready:') ? PLAYBACK_VERSION : 0 };
    if (result.status === 'missing' && job.pageId) return { ...ack, status: 'missing', missing: job.missing };
    if (result.status !== 'rate_limited') return null;
    const attempts = !recovery && job.status === result.status ? job.attempts : 0;
    return { ...ack, status: result.status, step: job.previousStep, playback: job.previousPlayback,
      manual: Boolean(recovery), retryAt: ts + Math.min(3600000, this.rateLimit * 2 ** attempts) };
  }

  commit(id, job, recovery, result, info, receivedAt, { ack, persisted }) {
    const file = this.file(id);
    // Only the create that wrote a live marker can complete it. A late PATCH
    // must not consume a newer hold, even when its own response was successful.
    if (job.posting && info && (info.page_removed || !info.page_pending?.post_in_flight ||
        job.posting.prior !== info.shared_page?.id || job.attempt !== attemptKey(id, info))) {
      return pending('invalid');
    }
    if (job.pageId && info && !uncertainPage(info)) {
      // Only a new request supersedes this PATCH. The hash also includes
      // the page and owner, which may instead have changed underneath it.
      if (job.patchId !== info.page_pending?.patch_id) return pending('invalid');
      if (job.attempt !== attemptKey(id, info) || !matchesCreation(id, info, job.creation)) {
        return this.parkConflict(id, info, persisted ? null : ack);
      }
    }
    if (recovery && !job.posting && recovery !== heldKey(info)) return pending('invalid');
    const held = this.held(id, info);
    if (held || !info) {
      job.dirty = false;
      if (!held && result.status !== 'uncertain' && !(result.ok && !result.updated)) return pending('invalid');
      const blocked = held || pending('uncertain');
      this.warnUncertain();
      if (!this.closed) this.changed(id, blocked);
      return blocked;
    }
    // Stage job changes until the write succeeds. A local retry consumes
    // the same response, including its original rate limit and attempt count.
    const next = {};
    if (result.ok) {
      if (ack) this.applyPage(info, ack);
      // The response acknowledges the step we sent, not a newer export written in the meantime.
      next.dirty = job.dirty || Boolean(info.page_title_edit) || needsRecordingUpdate(info);
      if (!next.dirty) delete info.page_pending;
      else info.page_pending = {};
      next.attempts = next.retryAt = 0;
      next.status = null;
    } else if (ack?.status === 'cancelled') {
      // The server explicitly rejected this create. A later automatic
      // attempt would undo Take Down, even if it waited through backoff.
      this.applyRemoval(info);
      next.dirty = false;
    } else if (result.status === 'missing') {
      // A second launch must independently confirm the same missing page.
      // Only an explicit copy can replace it, using the ordinary private POST.
      info.page_pending = { status: 'invalid', missing: ack.missing };
      next.dirty = false;
      result = { ...pending('invalid'), missing: true };
    } else if (result.status === 'uncertain' || recovery) {
      // A rejection of a manual retry says nothing about the earlier POST.
      next.dirty = false;
      info.page_pending = { status: 'uncertain', post_id: info.page_pending?.post_id };
      if (ack?.retryAt) info.page_pending.retryAt = ack.retryAt;
      result = pending('uncertain');
    } else {
      const attempts = job.status === result.status ? job.attempts : 0;
      next.attempts = attempts + 1;
      next.retryAt = ack?.retryAt ?? receivedAt + Math.min(60000, this.retry * 2 ** attempts);
      next.status = result.status;
      info.page_pending = { status: next.status, retryAt: next.retryAt, missing: missingPage(info) || undefined };
      next.dirty = true;
    }
    try {
      store.writeJson(file, info, undefined, PAGE);
      if (job.posting && result.ok) job.posting.accepted = ack;
      if (result.ok) result.identity = pageIdentity(id, info);
      if (job.posting && info.page_removed) job.posting.cancelled = true;
      Object.assign(job, next);
    } catch (error) {
      if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
      // Only a dispatched create can have left an ambiguous marker.
      if (!job.posting) throw error;
      job.dirty = false;
      result = pending('uncertain');
      info = null; // The proposed state was not committed.
    }
    if (result.status === 'uncertain') this.warnUncertain();
    job.recordingPending = needsRecordingUpdate(info);
    if (!this.closed && (!job.removing || result.status === 'uncertain')) this.changed(id, result, info);
    return result;
  }

  async remove(id, { timeoutMs, onError } = {}) {
    const job = this.jobs.get(id) || {};
    if (this.closed || job.removing) return pending();
    // Reserve the meeting before even the first read can yield. Queued
    // clicks and updates cannot inherit permission to restore a removed page.
    const removal = Promise.withResolvers();
    let active = true;
    const isCurrent = () => active && this.pageGenerations.get(id) === removal.promise;
    this.pageGenerations.set(id, removal.promise);
    this.reads.delete(id);
    this.copies.delete(id);
    this.jobs.set(id, job);
    job.removing = true;
    clearTimeout(job.timer);
    // A write already on the wire must finish its local acknowledgement
    // before DELETE. Its originating click is still invalidated.
    const posting = job.posting;
    const owner = this.owner();
    const recovering = job.generation?.recovery;
    const intent = { isCurrent, owner, posting, onError, cancellingRestore: job.generation?.restore && !posting };
    if (posting && posting.owner === owner) {
      posting.takeDown = true;
      posting.persist?.();
    }
    if (job.running && job.attempt) {
      job.generation.page = removal.promise;
    } else {
      // A delayed local read or credential has no reply to save. Detach
      // it so it cannot delay deletion or occupy the next page's job.
      job.generation = null;
      job.running = null;
    }
    let result;
    try {
      const file = this.file(id);
      let first = store.readInfo(file);
      const needsReceipt = Boolean(first?.page_creation);
      const pin = !posting && !intent.cancellingRestore;
      let saved = pin && readReceipt(this.acknowledgementFile(id));
      if (pin) {
        // A later click cannot legitimize a changed attempt in the meeting
        // file. The original receipt and the current binding must agree.
        intent.creation = saved?.creation;
        const legacy = saved === null || (saved?.method === 'PATCH' && saved.page_id === first?.shared_page?.id);
        if (!recovering && !intent.creation && legacy &&
            first && first !== store.READ_BUSY && !Object.hasOwn(first, 'page_creation') &&
            !uncertainPage(first) && (!first.page_owner || first.page_owner === owner)) {
          intent.legacy = first.shared_page?.id;
        }
      }
      const operation = store.withInfo(file, initial => this.removeOwned(id, initial, job, intent), {
        read: () => {
          if (saved === store.READ_BUSY) {
            saved = readReceipt(this.acknowledgementFile(id));
            if (saved === store.READ_BUSY) return saved;
            intent.creation = saved?.creation;
            if (intent.creation && (!first || first === store.READ_BUSY || !matchesCreation(id, first, intent.creation))) return null;
            first = undefined;
          }
          const snapshot = first;
          first = undefined;
          return this.readForResume(id, false, snapshot);
        },
        cancelled: () => this.closed || !isCurrent(),
      });
      result = await (timeoutMs == null ? operation : deadline(operation, timeoutMs, 'Page removal timed out'));
      if (result?.status === 'uncertain' || (result?.status === 'invalid' && (posting?.accepted || intent.creation || needsReceipt))) {
        const message = posting?.accepted && !job.removal
          ? 'The page is still up. Choose Take Down again to remove it.'
          : "Call.md couldn't confirm the page was taken down. It may still be up.";
        result = { ...result, message };
      }
      return result;
    } finally {
      // Invalidate delayed reads, credentials and local commits before
      // releasing the removal lock or making a retry available.
      active = false;
      intent.release?.();
      // An overlapping copy must not obscure the removal warning.
      removal.resolve(result?.ok ? pending('removed') : result || pending('invalid'));
      delete job.removal;
      job.removing = false;
      if (job.dirty) this.schedule(id, job);
      else if (!job.running) this.jobs.delete(id);
    }
  }

  async removeOwned(id, initial, job, intent) {
    const { isCurrent, posting, cancellingRestore } = intent;
    if (!isCurrent()) return pending();
    const blocked = uncertainPage(initial, job.posting);
    if (blocked) return blocked;
    if (initial && !initial.media_owner) {
      try {
        const read = await this.verifyLegacy(id, initial);
        if (!isCurrent() || this.closed) return pending();
        initial = this.verifiedPage(initial, read);
      } catch (error) {
        intent.onError?.(error);
        const message = error.denied
          ? 'This page belongs to another account. Sign in with that account to take it down.'
          : "Couldn't take down this page right now. Try again later.";
        return { ok: false, status: 'invalid', message };
      }
    }
    if (!this.owns(initial)) return this.unavailable();
    // No request left this machine. Cancel the pending first publication
    // synchronously so startup cannot mistake it for work to resume.
    if (!posting && !initial.shared_page && !initial.page_removed && initial.page_pending &&
        !initial.page_pending.post_id && !initial.page_pending.patch_id && !intent.creation && !intent.legacy) {
      const work = JSON.stringify(initial.page_pending);
      return store.withInfo(this.file(id), info => {
        if (!isCurrent() || !this.owns(info) || info.page_owner !== intent.owner ||
            info.shared_page || JSON.stringify(info.page_pending) !== work) return pending('invalid');
        this.applyRemoval(info);
        try {
          store.writeJson(this.file(id), info, undefined, { ...PAGE, tries: 1 });
        } catch (error) {
          if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
          throw error;
        }
        job.dirty = false;
        this.changed(id, pending('removed'), info);
        return { ok: true, meeting_id: id, title: info.title, message: 'Page taken down' };
      }, { cancelled: () => this.closed || !isCurrent() });
    }
    const finished = await job.running;
    if (!isCurrent() || this.closed) return pending();
    return store.withInfo(this.file(id), async current => {
      if (!isCurrent()) return pending();
      const held = finished?.status === 'uncertain' ? finished : uncertainPage(current);
      if (held) {
        job.dirty = false;
        return held;
      }
      if (!this.owns(current)) return this.unavailable();
      if (cancellingRestore || posting?.cancelled) {
        if (!current.page_removed || current.shared_page || current.page_pending) return pending('invalid');
        job.dirty = false;
        return { ok: true, meeting_id: id, title: current.title, message: 'Page taken down' };
      }
      const target = removalTarget(id, intent, current);
      if (!target) return pending('invalid');
      const result = await this.send(id, { remove: intent, current: isCurrent });
      if (!isCurrent() || !result?.ok) return result || pending();
      const ack = { ts: Date.now(), method: 'DELETE', status: 'removed', page_id: target,
        target: pageKey(id, current), creationAttempt: current.page_creation?.attempt, binding: intent.guard.binding };
      job.removal = ack;
      return this.saveResponse(id, intent.guard, () => isCurrent() ? ack : null, info => {
        if (!isCurrent()) return pending();
        // A late DELETE acknowledges only the ID it targeted.
        const newer = uncertainPage(info);
        if (newer) {
          job.dirty = false;
          return newer;
        }
        if (!info || info.page_owner !== current.page_owner) return pending('invalid');
        if (info.page_removed) {
          // A write may have landed before reporting a transient error.
          // Accept only this receipt, with no replacement or newer work.
          const saved = readReceipt(this.acknowledgementFile(id));
          if (saved === store.READ_BUSY) return saved;
          if (info.shared_page || info.page_pending || !matchesRemoval(saved, ack.target, ack.page_id, ack.creationAttempt) ||
              saved.ts !== ack.ts) return pending('invalid');
        } else {
          if (removalTarget(id, intent, info) !== target) return pending('invalid');
          this.applyRemoval(info);
          try {
            store.writeJson(this.file(id), info, undefined, { ...PAGE, tries: 1 });
          } catch (error) {
            if (store.TRANSIENT_IO.has(error.code)) return store.READ_BUSY;
            throw error;
          }
        }
        job.dirty = false;
        if (!this.closed) this.changed(id, pending('removed'), info);
        return { ok: true, meeting_id: id, title: info.title, message: 'Page taken down' };
      }, { cancelled: () => !isCurrent() });
    }, { cancelled: () => this.closed || !isCurrent() });
  }

  async close({ deadline = Infinity } = {}) {
    this.closedAt ??= performance.now();
    this.teardownDeadline = Math.min(this.teardownDeadline ?? Infinity, deadline);
    this.closed = true;
    this.reads.clear();
    for (const job of this.jobs.values()) clearTimeout(job.timer);
    // Skip optional requests still on the network. Replies arriving while
    // another request holds shutdown open can add local commits below.
    await Promise.allSettled([...this.jobs.values()].filter(job => !job.optionalPatch).map(job => job.running));
    while (this.commits.size) await Promise.allSettled([...this.commits]);
  }
}

module.exports = { publishPage, unpublishPage, PageError, PageQueue, hasPage, pageBinding, uncertainPage, readOnlyPage, needsRecordingUpdate };
