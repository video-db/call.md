'use strict';

const { randomUUID } = require('node:crypto');
const { MediaPaused } = require('./media-job');
const store = require('./store');

const HOLD_MS = 120_000;

function clipHold() {
  return { ok: false, status: 'pending', message: "Call.md couldn't confirm whether the clip was made. Ask again in two minutes to check." };
}

// While a replacement is reserved, the previous attempt is still current.
// Only the replacement's durable intent or reply can take its place. Keep
// the unresolved predecessor until the replacement provides a usable clip.
function activateClip(info, key, attempt) {
  const current = info.clip_attempts?.[key];
  if (!attempt || !current) return false;
  if (attempt === current.id) return true;
  if (attempt !== current.reserved) return false;
  const { reserved, ...previous } = current;
  info.clip_attempts[key] = { id: attempt, previous };
  return true;
}

// The meeting owns the current attempt ID independently of the receipt.
// An unreadable receipt can only yield to a matching acknowledgement.
function decideClip(info, key, when, receipt, makeAgain) {
  const rows = Array.isArray(info.clips) ? info.clips : [];
  let current = info.clip_attempts?.[key];
  if (current !== undefined && (typeof current?.id !== 'string' || !current.id)) return null;
  const completed = rows.find(c => c?.clip_key === key && !c.status && (!current || c.clip_attempt === current.id));
  if (completed) return { completed };

  const backup = info.clip_receipts?.[key];
  if (backup && (backup.key !== key || !backup.attempt || !backup.status)) return null;
  let primary;
  try {
    primary = receipt.read();
  } catch (error) {
    if (!(error instanceof MediaPaused)) throw error;
    if (!current || current.rejected || backup?.attempt !== current.id || !['processing', 'done'].includes(backup.status)) return null;
  }
  if (primary?.attempt && current?.reserved === primary.attempt) {
    activateClip(info, key, primary.attempt);
    current = info.clip_attempts[key];
  }
  const active = current?.id;
  // A retired child's receipt may survive best-effort cleanup.
  if (primary?.attempt && current?.retired === primary.attempt) primary = null;
  if (primary?.status === 'rejected' && current?.rejected) return { start: true };
  const attempt = active || primary?.attempt || backup?.attempt;
  const fallback = backup?.attempt === attempt ? backup : null;
  if (primary && (!primary.attempt || primary.attempt !== attempt)) {
    if (primary.status !== 'rejected' || fallback?.status !== 'rejected') return null;
    primary = null;
  }
  if (current?.rejected) return { start: true };
  let saved = primary || fallback;
  if (fallback && (primary?.status === 'starting' || fallback.status === 'rejected')) saved = fallback;
  if (saved?.status === 'rejected') {
    if (current?.previous) return { restore: saved };
    return { start: true, rejected: saved };
  }
  if (saved?.status === 'done') return { attempt, made: saved };
  const pending = rows.filter(c => c?.status === 'rendering' && c.job_url && c.start === when.start && c.end === when.end);
  if (attempt) {
    const matching = pending.filter(c => c.clip_key === key && c.clip_attempt === attempt);
    const row = matching.length === 1 ? matching[0] : null;
    const jobUrl = saved?.jobUrl || row?.job_url;
    if (jobUrl) return { attempt, jobUrl, title: row?.job_url === jobUrl ? row.title : null, legacy: saved?.legacy };
    // A confirmed replacement preserves the original dispatch time in
    // the meeting because its starting marker replaces the original one.
    const dispatchedAt = saved?.status === 'starting' ? saved.dispatched_at : current?.unconfirmed_at;
    if (!active || !Number.isFinite(dispatchedAt)) return null;
    if (Date.now() < dispatchedAt + HOLD_MS) return { reply: clipHold() };
    if (current.confirmation && makeAgain === current.confirmation) return { start: true, confirmed: true, dispatchedAt };
    return { warn: true };
  }

  // Before attempt IDs, a pending row was the only record of a render.
  const exact = pending.filter(c => c.clip_key === key);
  const candidates = exact.length ? exact : pending.filter(c => !c.clip_key);
  if (!candidates.length) return { start: true };
  if (candidates.length !== 1) return null;
  const row = candidates[0];
  return { attempt: row.clip_attempt, jobUrl: row.job_url, title: row.title, legacy: row.clip_attempt ? undefined : when };
}

// Issue the code only when the warning is shown. Reserving a replacement
// consumes it in the same write, even if that replacement also loses its reply.
function warnClip(file, info, key) {
  const current = info.clip_attempts[key];
  if (!current.confirmation) {
    current.confirmation = randomUUID().replaceAll('-', '').slice(0, 16);
    store.writeJson(file, info);
  }
  return {
    ok: false, status: 'confirmation_required', confirmation: current.confirmation,
    message: 'The clip may already exist. Making it again could use more credits. Make it again?',
  };
}

function removeKey(info, field, key) {
  if (!info[field]) return;
  delete info[field][key];
  if (!Object.keys(info[field]).length) delete info[field];
}

function retireRow(info, key, attempt, jobUrl, legacy) {
  if (!jobUrl) return;
  info.clips = (info.clips || []).filter(c => !(c?.status === 'rendering' && c.job_url === jobUrl &&
    (legacy
      ? !c.clip_attempt && (!c.clip_key || c.clip_key === key) && c.start === legacy.start && c.end === legacy.end
      : c.clip_key === key && c.clip_attempt === attempt)));
}

// Retire the rejected attempt and reserve its replacement in one atomic
// meeting write, under the recording guard, before any billable request.
function reserveClip(file, info, key, decision) {
  const { rejected } = decision;
  if (rejected) {
    retireRow(info, key, rejected.attempt, rejected.rejectedJob, rejected.legacy);
    if (info.clip_receipts?.[key]?.attempt === rejected.attempt) removeKey(info, 'clip_receipts', key);
  }
  const attempt = decision.attempt || randomUUID();
  if (info.clip_attempts?.[key]?.id !== attempt) {
    if (decision.confirmed) {
      const current = info.clip_attempts[key];
      delete current.confirmation;
      current.unconfirmed_at = decision.dispatchedAt;
      current.reserved = attempt;
    } else {
      info.clip_attempts = { ...info.clip_attempts, [key]: { id: attempt } };
    }
    if (decision.legacy) {
      const saved = { status: 'processing', key, attempt, jobUrl: decision.jobUrl, legacy: decision.legacy };
      info.clip_receipts = { ...info.clip_receipts, [key]: saved };
    }
    try {
      store.writeJson(file, info);
    } catch (error) {
      if (!store.TRANSIENT_IO.has(error.code)) throw error;
      return null;
    }
  }
  return attempt;
}

function commitClip(file, info, key, attempt, jobUrl, legacy, clip, beforeDispatch) {
  if (!activateClip(info, key, attempt)) throw new MediaPaused();
  const current = info.clip_attempts[key];
  retireRow(info, key, attempt, jobUrl, legacy);
  if (info.clip_receipts?.[key]?.attempt === attempt) removeKey(info, 'clip_receipts', key);
  if (clip) {
    info.clips = [...(info.clips || []), { ...clip, clip_key: key, clip_attempt: attempt }];
    if (!clip.status) removeKey(info, 'clip_attempts', key);
  } else {
    // A failed replacement cannot resolve an earlier ambiguous render.
    // The old confirmation was consumed when this attempt was reserved.
    if (current.previous) {
      // A blocked start left the previous receipt in place, including
      // any earlier refusal whose removal was also blocked.
      info.clip_attempts[key] = current.previous;
      if (!beforeDispatch) current.previous.retired = attempt;
    } else {
      current.rejected = true;
    }
    if (beforeDispatch) info.clip_attempts[key].before_dispatch = true;
  }
  store.writeJson(file, info);
}

module.exports = { activateClip, decideClip, reserveClip, commitClip, clipHold, warnClip };
