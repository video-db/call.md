'use strict';

/**
 * Where a moment of a call is in its recording, when that is the file the capture program wrote (export source "file").
 *
 * The file runs on its own clock. It begins some seconds before the call's start, or later when the capture ended during
 * the call and a later file was sent (delivery.js). Pauses and mutes stay in it as silence on Windows and Linux. On macOS
 * the file leaves them out, so a call with one plays there as it did before this file. The times on the page leave
 * pauses out (review.js), so they are not places in the file. VideoDB's own export and the mix (mix.js) have clocks of
 * their own and are not handled here.
 *
 * All times are seconds since the call's start unless a name says otherwise. Pure.
 */

const { captureRuns, clockFor } = require('./mix');
const { recordingOffset, segmentsFrom } = require('./transcript');

const FIT_SEC = 3; // two lengths this close are the same: stopping takes a moment
const EARLY_SEC = 15; // a call's first file begins at most this long before the call's start (1.8 to 4.8 s measured)
const START_EARLY_SEC = 60; // a saved start further before the call is not this call's
const EDGE_SEC = 2; // a moment this little outside the file is its first or last

/**
 * The file's clock: { began, length, sleeps, lostFrom, headTo }, { unknown: true } when one of several files was sent and its
 * start could not be read, or null when the recording is no such file or its length doesn't show how it fits the call.
 * sleeps: those the file doesn't have. lostFrom: from here on a sleep makes the place uncertain. headTo: before it come
 * only the opening lines filled in from the recording (transcript.js headLines), whose times are the file's own.
 */
function fileClock(raw, { platform = process.platform } = {}) {
  const clock = clockOf(raw, platform);
  if (!clock || clock.unknown) return clock;
  const { events, startedAt } = clockFor(raw);
  const lines = segmentsFrom(events, startedAt); // in order
  const first = lines.find((s) => !s.filled)?.start ?? Infinity; // the first live line
  const head = lines.filter((s) => s.filled && s.start < first);
  if (!head.length) return clock;
  // A clip or a summary names the live line by its whole second, unless an opening line begins in the same second.
  const second = Math.floor(first);
  const live = head.some((s) => s.start >= second) ? first : second;
  return { ...clock, headTo: Math.min(live, Math.max(...head.map((s) => s.end)) + 0.001) };
}

function clockOf(raw, platform) {
  const exp = raw?.info?.export;
  const length = Number(exp?.length_sec);
  if (exp?.source !== 'file' || exp.status !== 'ready' || !(length > 0)) return null;
  const { events, startedAt, endedAt, endSec } = clockFor(raw);
  // Any pause, and any stretch with both sides muted. A sleep is judged by the length below.
  const quiet = endSec - recordingOffset(events.filter((e) => e?.t !== 'slept'), startedAt, endSec);
  if (platform === 'darwin' && quiet > 0) return null;
  const runs = captureRuns(events, startedAt, endedAt);
  const several = runs.length > 1; // the capture ended and ran again: nothing says which run's file this is
  const end = several ? endSec : runs[0]?.to ?? endSec;
  // After a crash the call ends at its last saved line and the file later, so its length proves nothing.
  const cut = events.some((e) => e?.t === 'ended' && e.reason === 'interrupted');
  const asleep = (from) => events
    .filter((e) => (e?.t === 'slept' || e?.t === 'slept_in_pause') && Number.isFinite(e.from) && Number.isFinite(e.to) && e.to > e.from)
    .map((e) => ({ from: Math.max(from, (e.from - startedAt) / 1000), to: Math.min(end, (e.to - startedAt) / 1000) }))
    .filter((s) => s.to > s.from);
  const total = (spans) => spans.reduce((n, s) => n + s.to - s.from, 0);

  const saved = (Date.parse(exp.began_at) - startedAt) / 1000;
  if (saved >= -START_EARLY_SEC && saved < endSec) {
    const sleeps = asleep(saved);
    if (!sleeps.length) return { began: saved, length, sleeps };
    // The length says whether the file has the sleep, when it is known where the file ends.
    const missing = several || cut ? NaN : end - saved - length;
    if (Math.abs(missing) <= FIT_SEC) return { began: saved, length, sleeps: [] };
    if (Math.abs(missing - total(sleeps)) <= FIT_SEC) return { began: saved, length, sleeps };
    return { began: saved, length, sleeps: [], lostFrom: sleeps[0].from };
  }
  if (several) return exp.began_at === undefined ? null : { unknown: true }; // undefined: an earlier version didn't look
  if (cut) return null;
  // Nothing saved: the end of the call and the length tell when its only file began, if that is near the start.
  const fits = (began) => began >= -EARLY_SEC && began <= FIT_SEC;
  const sleeps = asleep(0);
  const [kept, left] = [end - length, end - length - total(sleeps)];
  if (sleeps.length && fits(kept) === fits(left)) return null;
  if (fits(kept)) return { began: kept, length, sleeps: [] };
  return fits(left) ? { began: left, length, sleeps } : null;
}

/** The place of a moment in the file, in seconds, also outside it; null when it isn't known. */
function placeOf(clock, sec) {
  if (clock.unknown || sec >= clock.lostFrom) return null;
  if (sec < clock.headTo) return sec;
  return sec - clock.began - clock.sleeps.reduce((n, s) => n + Math.max(0, Math.min(sec, s.to) - s.from), 0);
}

/** Where to play from: { at }, or { none: 'unknown' | 'outside' } when there is no such place. */
function playFrom(clock, sec) {
  const at = placeOf(clock, sec);
  if (at === null) return { none: 'unknown' };
  if (at < -EDGE_SEC || at >= clock.length + EDGE_SEC) return { none: 'outside' };
  return { at: Math.max(0, Math.min(at, clock.length - 1)) };
}

/** The stretch of the file for a clip: { from, to }, or { none } as in playFrom. */
function clipOf(clock, start, end) {
  const [a, b] = [placeOf(clock, start), placeOf(clock, end)];
  if (a === null || b === null) return { none: 'unknown' };
  const [from, to] = [Math.max(0, a), Math.min(clock.length, b)];
  return to - from < 1 ? { none: 'outside' } : { from, to };
}

/**
 * Where to play from for a time as the page shows it. recording: the review model's, whose clock also has the pauses
 * and sleeps those times leave out: [{ at, sec }]. Without a clock the shown time is the place, as in the other recordings.
 */
function playShown(recording, shown) {
  const clock = recording?.clock;
  if (!clock) return { at: shown };
  return playFrom(clock, clock.skips.reduce((sec, p) => (p.at <= shown + 1e-6 ? sec + p.sec : sec), shown));
}

module.exports = { fileClock, playFrom, clipOf, playShown };
