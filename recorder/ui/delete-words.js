'use strict';

/** Every word of Delete that a person reads when they ask for it, in one place. Main sends a reason, never a message. */
(function (root) {
  const here = platform => (platform === 'darwin' ? 'this Mac' : 'this computer');

  /** What Delete removes, and what stays. The sentence and the list have to say the same. */
  function confirm(platform) {
    return {
      title: 'Delete this call?',
      detail: 'This deletes its recording, page and notes.',
      lines: [
        'The call page is taken down',
        'Video and audio are deleted from your VideoDB account',
        `The meeting folder on ${here(platform)} is deleted`,
        'The live transcript’s text stays in VideoDB',
      ],
    };
  }

  const REFUSED = {
    busy: 'This call is still busy. Try Delete again when it’s ready.',
    other: 'This call’s recording is only on the computer that recorded it, so it can’t be deleted here.',
    drive: 'Delete doesn’t work for calls saved on this kind of drive.',
    unmatched: 'Couldn’t find this call’s recording in VideoDB. Nothing was deleted.',
    unavailable: 'Delete isn’t available. Restart or reinstall Call.md.',
  };
  const FAILED = 'That action couldn’t be completed. Please try again.';

  /** The notice for a Delete that was refused. A reason nobody has words for gets the general line. */
  function refused(reason, platform) {
    if (reason === 'restart') return `Delete isn’t available. Restart your ${platform === 'darwin' ? 'Mac' : 'computer'}.`;
    return Object.hasOwn(REFUSED, reason) ? REFUSED[reason] : FAILED;
  }

  const api = { confirm, refused, FAILED };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdDeleteWords = api;
}(typeof globalThis === 'object' ? globalThis : this));
