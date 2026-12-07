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
  const base = { kind: 'reminder', eventId: event.id, expiresAt: Date.parse(event.start) + REMINDER_LATE_MS, closable: true };
  if (busy) {
    return {
      ...base,
      text: `Your next meeting ${begun ? 'started' : 'starts'} at ${time}.`,
      actions: [
        { id: 'switch', label: `Stop and record ${shortTitle(event.title, 24)}`, primary: true },
        { id: 'skip', label: 'Skip' },
      ],
    };
  }
  return {
    ...base,
    text: `${shortTitle(event.title, 40)} ${begun ? 'started' : 'starts'} at ${time}. Record it?`,
    actions: [
      { id: 'record', label: 'Record', primary: true },
      { id: 'skip', label: 'Skip' },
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
function signInPill({ recording = false, viaConsole = false, note = null } = {}) {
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
    text: recording ? 'Sign in with VideoDB in your browser. Recording starts after that.' : 'Sign in with VideoDB in your browser.',
    actions: [
      { id: 'signin-reopen', label: 'Open again' },
      { id: 'signin-cancel', label: 'Cancel' },
    ],
    closable: true,
  };
}

/** Out of VideoDB credits, with the way to add them. */
function creditsPill({ recording = false } = {}) {
  return {
    kind: 'credits',
    text: recording ? 'Out of VideoDB credits. Add credits to keep recording. No subscription needed.' : 'Out of VideoDB credits. Add credits, then record again. No subscription needed.',
    actions: [{ id: 'billing', label: 'Add credits', primary: true }],
    closable: true,
  };
}

/**
 * "Connect VideoDB to Claude or ChatGPT": the question on the controls that
 * asks a signed-in person to add VideoDB to the assistant they use. Call.md
 * has no plugin of its own; VideoDB's connector is how Claude and ChatGPT work
 * with the recordings. first: the first recording just landed in the account.
 */
function connectPill({ first = false } = {}) {
  return {
    kind: 'connect',
    text: first
      ? 'Your recording is in your VideoDB account. Connect VideoDB to Claude or ChatGPT to work with it there.'
      : 'Work with your recordings in Claude or ChatGPT. Connect VideoDB there, with the account you signed in with.',
    actions: [
      // Equal buttons with the assistants' marks, as on every other surface.
      { id: 'connect-claude', label: 'Claude', mark: 'claude' },
      { id: 'connect-chatgpt', label: 'ChatGPT', mark: 'chatgpt' },
    ],
    closable: true,
  };
}

const CONNECT_ASKS = 2; // asked at most twice by itself: after signing in, and when the first recording is there

/**
 * Whether to ask now, and what to remember (settings.connect). It is asked
 * once after signing in, and once more when the first recording is in the
 * account, unless the person already opened one of the two pages. Never a
 * third time: the menu has both at any time.
 *   moment: 'signin' or 'recording'
 */
function connectAsk(saved, moment) {
  const c = saved && typeof saved === 'object' ? saved : {};
  const asked = Math.max(0, Math.min(CONNECT_ASKS, Number(c.asked) || 0));
  const state = { asked, opened: c.opened === true, signin: c.signin === true, recording: c.recording === true };
  if (moment !== 'signin' && moment !== 'recording') return { ask: false, next: state };
  if (state.opened || state.asked >= CONNECT_ASKS || state[moment]) return { ask: false, next: state };
  return { ask: true, next: { ...state, asked: state.asked + 1, [moment]: true } };
}

/**
 * The page at the end of a browser sign-in offered VideoDB in Claude or
 * ChatGPT (auth.js callbackPage). That is the question after signing in, so
 * the controls do not ask it again a second later. When the page went on to
 * one of them by itself (next.auto), that page counts as opened, like a
 * click on the menu item: Call.md does not ask again. Returns what to
 * remember (settings.connect), or null when the page offered nothing.
 */
function connectPageOffered(saved, next) {
  if (!next || !Array.isArray(next.links) || !next.links.length) return null;
  const state = connectAsk(saved, 'signin').next;
  return next.auto ? { ...state, opened: true } : state;
}

/**
 * A question from the recorder, ready for the controls: every one but
 * "Meeting over?" can be closed with its x, and the button that opens the
 * system's privacy settings says which settings it opens.
 */
function decoratePill(pill, { platform = process.platform } = {}) {
  if (!pill) return null;
  const out = { ...pill, closable: pill.closable !== undefined ? pill.closable : pill.kind !== 'end' };
  if (pill.kind === 'permission' && Array.isArray(pill.actions)) {
    out.actions = pill.actions.map((a) => (a.id === 'settings' && a.label === 'Settings' ? { ...a, label: platform === 'darwin' ? 'Open System Settings' : 'Open Settings' } : a));
  }
  return out;
}

/** A recorder pill that is really the sign-in question (older recorders send it as plain info). */
function isSignInPill(pill, status) {
  return Boolean(pill) && (pill.kind === 'signin' || (pill.kind === 'info' && status === 'signin'));
}

/**
 * Where a short message goes. Controls on screen: there. Hidden: a live-agent
 * alert becomes a notification; a hint and the recording notice wait on the
 * controls (and are dropped if they are stale by the time they show; a
 * recording start shows the controls anyway); a coach tip is skipped (it is
 * in the review) and so is a shortcut tip (it only follows a click on the
 * controls).
 */
function routeFlash(kind, controlsVisible) {
  if (controlsVisible) return 'show';
  if (kind === 'alert') return 'notify';
  if (kind === 'hint' || kind === 'notice') return 'show';
  return 'drop';
}

/** Quitting from the menu asks first only when it would end a recording. */
function quitNeedsConfirm(status) {
  return status === 'recording' || status === 'paused';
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
  connectPill,
  connectAsk,
  connectPageOffered,
  CONNECT_ASKS,
  decoratePill,
  isSignInPill,
  routeFlash,
  quitNeedsConfirm,
};
