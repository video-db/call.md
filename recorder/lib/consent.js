'use strict';

/**
 * Telling the other people on a call that it is recorded, in one place.
 *
 * - The notice: when a recording starts, the floating controls show
 *   "Let people know you're recording" with a Copy button. Copy puts a short
 *   line for the meeting chat on the clipboard. It shows on every recording,
 *   unless "Remind me to tell people I'm recording" is off in Settings.
 * - The invite note: when a calendar meeting is recorded, the Claude session
 *   that started or follows the recording is told once that it may offer to
 *   add one line to the invite. Claude asks the user first and does it with a
 *   calendar connector that is already connected. "Note in calendar invites"
 *   in Settings is Ask each time (the default) or Never. The recorder itself
 *   never touches the calendar.
 *
 * main.js, recorder.js, the CLI (scripts/callmd.mjs) and the live feed
 * (scripts/monitor.mjs) read these; the skills quote the same lines.
 */

/** What the card on the controls says. */
const NOTICE_PROMPT = "Let people know you're recording";

/**
 * The line Copy puts on the clipboard, for the meeting chat. screen: the
 * recording takes the screen too, so the line says so.
 */
function recordingNotice({ screen = false } = {}) {
  return `I'm recording this call${screen ? ' and my screen' : ''} with Call.md for notes.`;
}

/** The line for an audio recording. While a window is recorded, main.js copies recordingNotice({ screen: true }). */
const RECORDING_NOTICE = recordingNotice();

const NOTICE_MS = 30_000; // the card stays this long, unless it is copied or closed first
const COPY_ACTION = 'copy-notice';

/** Whether a recording start shows the card: on unless Settings turned it off. */
function noticeOn(settings) {
  return !(settings && settings.recording_notice === false);
}

/** The card, as a short message for the controls' queue (ui/captions.js). */
function noticeMessage(opts = {}) {
  return {
    kind: 'notice',
    tag: '',
    text: NOTICE_PROMPT,
    ms: NOTICE_MS,
    actions: [{ id: COPY_ACTION, label: 'Copy', title: `Copy "${recordingNotice(opts)}" for the meeting chat` }],
  };
}

/** The line Claude may add to a calendar invite, with the user's yes. */
const INVITE_NOTE = 'This call is recorded with Call.md for notes.';

/** "Note in calendar invites" in Settings: Ask each time, or Never. */
const INVITE_NOTE_CHOICES = Object.freeze(['ask', 'never']);
const DEFAULT_INVITE_NOTE = 'ask';
const INVITE_NOTE_LABELS = Object.freeze({ ask: 'Ask each time', never: 'Never' });

/** The saved choice, read the way Settings shows it: anything but Never is Ask each time. */
function inviteNoteSetting(settings) {
  return settings && settings.invite_note === 'never' ? 'never' : DEFAULT_INVITE_NOTE;
}

module.exports = {
  NOTICE_PROMPT,
  RECORDING_NOTICE,
  NOTICE_MS,
  COPY_ACTION,
  INVITE_NOTE,
  INVITE_NOTE_CHOICES,
  INVITE_NOTE_LABELS,
  DEFAULT_INVITE_NOTE,
  recordingNotice,
  noticeOn,
  noticeMessage,
  inviteNoteSetting,
};
