'use strict';

/**
 * "During each call · Open Claude" (Settings, Assistants; the ⋮ list): a few minutes into a recording, once there is
 * enough of the call to read, Ask opens the assistant on the live call, once. The timers and the cards are main.js's;
 * this is only the decision.
 */

// Due at three minutes once there are twelve final lines, from either side; or, on a slow call, at five minutes once
// there are four. Never on silence (a waiting room, a call that hasn't started): fewer than four lines, it waits.
const DUE_MS = 3 * 60 * 1000;
const DUE_LINES = 12;
const SLOW_MS = 5 * 60 * 1000;
const SLOW_LINES = 4;
/** How long the card says "Opening Claude in 4…" before the chat opens. */
const COUNT_MS = 4000;

// Ends that hold for the rest of the call: Don't open, the card's ×, and Not now (where Call.md asks instead).
const CANCELS = new Set(['declined', 'closed', 'not-now']);

/** How many final transcript lines there are so far (lib/recorder.js m.segments), whoever said them. */
function linesOf(segments) {
  return (Array.isArray(segments) ? segments : []).filter((s) => s && String(s.text || '').trim() && (s.src === 'me' || s.src === 'them')).length;
}

/**
 * What to do now: { act: 'wait' | 'count' | 'ask' | 'open' | 'skip', reason }.
 *   on: the switch (settings.assistants.open_during)
 *   assistant: Ask's assistant once it was connected through Call.md, null when none is
 *   elapsedMs: recording time so far; lines: linesOf(m.segments)
 *   paused: the recording is paused; questionShowing: another card with a question is on the controls;
 *   listOpen: a list is open above the bar (the ⋮ list), which a card must not cover
 *   sharing: true or false, 'unknown' where it can't be told (Windows and Linux), null when not looked yet
 *   alreadyAsked: Ask was used on this call; opened: it opened already; cancelled: how the person ended it (CANCELS)
 *   due: the countdown ended, or the person chose Open
 * 'count' starts the countdown (sharing known to be off); 'ask' puts up the card that asks first (sharing unknown).
 * A wait with reason 'look' means only the screen-sharing check is missing. dueMs: the 3 minutes (the app check
 * shortens them; the 5 minutes shorten in step).
 */
function duringCall({ on = false, assistant = null, elapsedMs = 0, lines = 0, paused = false, questionShowing = false, listOpen = false, sharing = null, alreadyAsked = false, cancelled = null, opened = false, due = false, dueMs = DUE_MS } = {}) {
  if (on !== true) return { act: 'skip', reason: 'off' };
  if (opened) return { act: 'skip', reason: 'opened' };
  if (CANCELS.has(cancelled)) return { act: 'skip', reason: cancelled };
  if (alreadyAsked) return { act: 'skip', reason: 'asked' };
  if (!assistant) return { act: 'skip', reason: 'no-assistant' };
  // The person said Open on the card that asks: nothing else holds it up.
  if (due && sharing === 'unknown') return { act: 'open', reason: 'chosen' };
  const elapsed = Number(elapsedMs);
  if (!(elapsed >= dueMs)) return { act: 'wait', reason: 'early' };
  const n = Number(lines) || 0;
  if (!(n >= DUE_LINES || (n >= SLOW_LINES && elapsed >= (dueMs * SLOW_MS) / DUE_MS))) return { act: 'wait', reason: 'lines' };
  if (paused) return { act: 'wait', reason: 'paused' };
  if (questionShowing) return { act: 'wait', reason: 'question' };
  if (listOpen) return { act: 'wait', reason: 'list' };
  if (sharing === null || sharing === undefined) return { act: 'wait', reason: 'look' };
  if (sharing === true) return { act: 'wait', reason: 'sharing' };
  if (sharing === 'unknown') return { act: 'ask', reason: 'unknown-sharing' };
  return due ? { act: 'open', reason: 'ready' } : { act: 'count', reason: 'ready' };
}

/** Whether a skip lasts for the rest of the call (the switch or the assistant can still change). */
function endsForCall(d) {
  return Boolean(d) && d.act === 'skip' && d.reason !== 'off' && d.reason !== 'no-assistant';
}

module.exports = { DUE_MS, DUE_LINES, SLOW_MS, SLOW_LINES, COUNT_MS, linesOf, duringCall, endsForCall };
