'use strict';

/**
 * The questions with buttons on the floating controls (a meeting reminder,
 * sign-in, a missing permission, "Meeting over?", credits) and where short
 * messages go, as data, so every case can be tested without Electron.
 * main.js shows them and acts on the buttons.
 *
 * Several questions can be open at once (a reminder arrives while sign-in
 * waits): the newest shows, and when it is answered the one before comes
 * back. Each source has its own slot, so clearing one never clears another.
 */

const { shortTitle } = require('./menus');
const { planLimitText } = require('./credits');

const REMINDER_LATE_MS = 5 * 60 * 1000; // a reminder stays answerable until five minutes after the meeting starts

/** US 12-hour time, the way reminders read: "10:30 AM". */
function clockTime(iso) {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

class Questions {
  constructor() {
    this.slots = new Map();
  }

  /** Opens (or replaces) the question in a slot, or closes it with null. Returns the one to show. */
  set(slot, pill) {
    this.slots.delete(slot);
    if (pill) this.slots.set(slot, { ...pill, slot });
    return this.current();
  }

  /** Rewords an open question without moving it in the stack. Returns whether it was open. */
  update(slot, pill) {
    if (!this.slots.has(slot) || !pill) return false;
    this.slots.set(slot, { ...pill, slot });
    return true;
  }

  get(slot) {
    return this.slots.get(slot) || null;
  }

  /** The newest open question, or null; except: slots shown elsewhere (the reminder, in the call card). */
  current(except = []) {
    let last = null;
    for (const pill of this.slots.values()) if (!except.includes(pill.slot)) last = pill;
    return last;
  }
}

/**
 * The reminder for a calendar meeting, worded for now. While another
 * recording is starting, running or saving, it offers to stop that one and
 * record this one; otherwise it asks to record.
 */
function reminderPill(event, now, { busy = false } = {}) {
  const time = clockTime(event.start);
  const begun = Date.parse(event.start) <= now;
  // Skip is the × (its word on hover), never a second button.
  const base = { kind: 'reminder', eventId: event.id, expiresAt: Date.parse(event.start) + REMINDER_LATE_MS, closable: true, skip: 'skip', skipLabel: 'Skip' };
  if (busy) {
    return {
      ...base,
      text: `Your next meeting ${begun ? 'started' : 'starts'} at ${time}.`,
      actions: [
        { id: 'switch', label: `Stop and record ${shortTitle(event.title, 24)}`, primary: true },
        ],
    };
  }
  return {
    ...base,
    text: `${shortTitle(event.title, 40)} ${begun ? 'started' : 'starts'} at ${time}. Record it?`,
    actions: [
      { id: 'record', label: 'Record', primary: true },
    ],
  };
}

const SAME_MEETING_MS = 10 * 60 * 1000; // an event that starts this close to a recording's start is the meeting being recorded

/**
 * Which due reminder to show now (one at a time), and which to put away
 * without asking. While a recording is starting, every due one is that
 * meeting. While one is running, the meeting being recorded (its calendar
 * event, or one starting within ten minutes of the recording) is put away and
 * the next meeting is offered (busy: the question offers to switch).
 *   due: from schedule.dueReminders; now: { status, eventId, startedAt } of the recorder
 * paused (Settings, Pause cards and reminders): none is shown or put away, so a reminder still due
 * when the pause ends shows then.
 */
function pickReminder(due, { status = 'idle', eventId = null, startedAt = null, paused = false } = {}) {
  const list = Array.isArray(due) ? due : [];
  if (!list.length || paused) return { show: null, quiet: [], busy: false };
  if (status === 'starting' || status === 'signin') return { show: null, quiet: list.map((e) => e.id), busy: false };
  if (status === 'recording' || status === 'paused') {
    const isThisMeeting = (e) => (eventId && e.id === eventId) || (Number.isFinite(startedAt) && Math.abs(Date.parse(e.start) - startedAt) <= SAME_MEETING_MS);
    const rest = list.filter((e) => !isThisMeeting(e));
    return { show: rest[0] || null, quiet: list.filter(isThisMeeting).map((e) => e.id), busy: true };
  }
  return { show: list[0], quiet: [], busy: false };
}

/** Whether a reminder can still be answered: inside its late window. */
function reminderLive(pill, now) {
  return Boolean(pill) && Number.isFinite(pill.expiresAt) && now <= pill.expiresAt;
}

/**
 * Sign-in under way in the browser. recording: a recording starts as soon as
 * it is done. viaConsole (the console sign-in, which only a development run
 * uses; a release signs in with VideoDB): the VideoDB console is open, where
 * the person signs in and copies their API key; Paste key takes it from the
 * clipboard. note:
 * why the last Paste key did not work (no key copied, or a key VideoDB
 * refused), said in place of the first line while the question stays.
 */
function signInPill({ recording = false, viaConsole = false, note = null, opening = true, setup = false } = {}) {
  if (viaConsole) {
    return {
      kind: 'signin',
      text: note
        ? String(note)
        : recording
          ? 'Sign in to VideoDB in your browser and copy your API key. Then click Paste key. Recording starts after that.'
          : 'Sign in to VideoDB in your browser and copy your API key. Then click Paste key.',
      actions: [
        { id: 'signin-paste', label: 'Paste key', primary: true },
        { id: 'signin-reopen', label: 'Open again' },
        { id: 'signin-cancel', label: 'Cancel' },
      ],
      closable: true,
    };
  }
  return {
    kind: 'signin',
    text: opening ? 'Opening your browser…' : 'Finish signing in in your browser',
    actions: [
      { id: setup ? 'setup-cancel' : 'signin-cancel', label: 'Cancel', quiet: true },
      ...(opening ? [] : [{ id: setup ? 'setup-browser' : 'signin-reopen', label: 'Open again', quiet: true }]),
    ],
    closable: true,
  };
}

/** Out of VideoDB credits, or of the Free plan's recordings (plan), with the way to add credit. */
function creditsPill({ recording = false, plan = null } = {}) {
  return {
    kind: 'credits',
    text: plan ? `${planLimitText(plan)} No subscription needed.` : recording ? 'Out of VideoDB credits. Add credits to keep recording. No subscription needed.' : 'Out of VideoDB credits. Add credit, then record again. No subscription needed.',
    actions: [
      { id: 'billing', label: plan ? 'Upgrade' : 'Add credit', primary: true },
      ...(recording ? [] : [{ id: 'switch-account', label: 'Switch account', quiet: true }]),
    ],
    closable: true,
  };
}

/**
 * A question from the recorder, ready for the controls: every one but
 * "Meeting over?" can be closed with its x, and the button that opens the
 * system's privacy settings reads "Allow", as everywhere else.
 */
function decoratePill(pill) {
  if (!pill) return null;
  const out = { ...pill, closable: pill.closable !== undefined ? pill.closable : pill.kind !== 'end' };
  if (pill.kind === 'permission' && Array.isArray(pill.actions)) {
    out.actions = pill.actions.map((a) => (a.id === 'settings' && a.label === 'Settings' ? { ...a, label: 'Allow' } : a));
  }
  return out;
}

/** A recorder pill that is really the sign-in question (older recorders send it as plain info). */
function isSignInPill(pill, status) {
  return Boolean(pill) && (pill.kind === 'signin' || (pill.kind === 'info' && status === 'signin'));
}

/**
 * Where a short message goes. Controls on screen: there. Hidden: a live-agent
 * alert becomes a notification; a hint, the Saved card and the recording notice wait on the
 * controls (and are dropped if they are stale by the time they show; a
 * recording start shows the controls anyway); a coach tip is skipped (it is
 * in the review) and so is a shortcut tip (it only follows a click on the
 * controls).
 */
function routeFlash(kind, controlsVisible) {
  if (controlsVisible) return 'show';
  if (kind === 'alert') return 'notify';
  if (kind === 'hint' || kind === 'notice' || kind === 'saved') return 'show';
  return 'drop';
}

/** Quitting from the menu asks first only when it would end a recording. */
function quitNeedsConfirm(status) {
  return status === 'recording' || status === 'paused';
}

/**
 * Quit during a recording (any Quit: the ⋮ list, the menu bar or tray menu, the Dock, ⌘Q): asked on the controls,
 * with Stop and quit as the main button. It stays until it is answered; Cancel and its × leave the recording going.
 */
function quitPill() {
  return {
    kind: 'quit',
    tag: 'Stop the recording and quit?',
    text: 'The recording is saved first. Call.md then stays closed, and meeting reminders stop, until you record again.',
    actions: [
      { id: 'quit-cancel', label: 'Cancel' },
      { id: 'quit-stop', label: 'Stop and quit', primary: true },
    ],
    closable: true,
  };
}

/**
 * Quit again while Call.md waits for a stopped recording to process: asked on the controls, which show for it.
 * Keep processing is the main button, and what its × means.
 */
// waits: Call.md is waiting to close. Not when Record says to quit and reopen (recorder.fileUnlisted): Quit asks first there.
function quitNowPill({ waits = true } = {}) {
  return {
    kind: 'quit-now',
    tag: waits ? 'Your recording is still processing.' : 'Your recording is still saving.',
    text: waits ? 'Call.md closes by itself once it is ready. Quit now, and it finishes the next time Call.md opens.' : 'Quitting now may cut it short.',
    actions: [
      { id: 'quit-now', label: 'Quit now' },
      { id: 'quit-keep', label: 'Keep processing', primary: true },
    ],
    closable: true,
  };
}

/**
 * How Call.md asks something that waits for an answer (main.js ask). A system alert with no window of its own is
 * modal to the whole app on macOS: with another app in front it can open out of sight, and until it is answered no
 * Call.md window takes a click, the floating controls included. So:
 *   'quit' (stop the recording and quit?), 'quit-now' (quit while a recording still processes): 'card', on the
 *     floating controls, which show for it. They exist from launch, before anything can record or process, so a
 *     quit question never needs a window or an alert.
 *   Other questions use 'sheet', on the Call.md window, when it is open or can be opened
 *     (window: true), during a recording too: a sheet holds up that window only, never the controls. With no window
 *     to show while a recording is made or processed (busy): 'notice', a short message on the controls.
 *     'box', an alert of its own, only when neither applies.
 */
function askWay(question, { window = false, busy = false } = {}) {
  if (question === 'quit' || question === 'quit-now') return 'card';
  if (window) return 'sheet';
  return busy ? 'notice' : 'box';
}

module.exports = {
  REMINDER_LATE_MS,
  Questions,
  clockTime,
  reminderPill,
  reminderLive,
  pickReminder,
  signInPill,
  creditsPill,
  decoratePill,
  isSignInPill,
  routeFlash,
  quitNeedsConfirm,
  quitPill,
  quitNowPill,
  askWay,
};
