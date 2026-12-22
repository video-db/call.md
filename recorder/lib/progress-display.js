'use strict';

/**
 * The one rule for the number beside "Processing" (the Calls list, the call page's player slot and the menu): a
 * whole percent only while this run of Call.md is sending the recording, before VideoDB has it, and between 0 and
 * 100 exclusive. Otherwise none: no number after it is uploaded (VideoDB's own processing has no number, so a
 * "100%" or an old "70%" would look stuck), none from an earlier run (a progress saved before a quit, until a fresh
 * one arrives), and none rounded up to 100.
 */

const { randomUUID } = require('node:crypto');

/** This run of Call.md: saved progress from another run isn't live. */
const RUN = randomUUID();

/**
 * The percent to show for a delivery { state, percent, uploaded, run }, or null. saved: it was read from disk, so it
 * must carry this run's id to count.
 */
function shownPercent(delivery, { saved = false, run = RUN } = {}) {
  const d = delivery && typeof delivery === 'object' ? delivery : null;
  if (!d || d.state !== 'sending' || d.uploaded === true) return null;
  if (saved && d.run !== run) return null;
  const n = typeof d.percent === 'number' && Number.isFinite(d.percent) ? Math.round(d.percent) : null;
  return n !== null && n > 0 && n < 100 ? n : null;
}

/** The time it should be done, only while a percent shows (an estimate without one would look stuck too). */
function shownEndsAt(delivery, endsAt, opts) {
  return shownPercent(delivery, opts) !== null && Number.isFinite(endsAt) ? endsAt : null;
}

module.exports = { RUN, shownPercent, shownEndsAt };
