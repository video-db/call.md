'use strict';

/** Every word of Delete that a person reads, in one place. Main sends a reason, never a message. */
(function (root) {
  const here = platform => (platform === 'darwin' ? 'this Mac' : 'this computer');

  /**
   * What Delete removes, and what stays. what: { page, video, sounds, links, session, file } of this call (whatIs in
   * lib/delete-media.js). A line is there only when it is true for the call, and a group only when it has a line.
   */
  function confirm(platform, { page, video, sounds, links, session, file } = {}) {
    const media = video ? `The video${sounds ? ' and its sound files' : ''}` : sounds ? 'The sound recording' : '';
    const deleted = [page && 'The call page', media && `${media}, from your VideoDB account`, `The meeting folder on ${here(platform)}`];
    const stays = [
      links && 'Recording and clip links you already shared may keep working',
      session && `The live transcript in VideoDB${file ? '' : ', and maybe its sound'}`,
    ];
    return { title: 'Delete this call?', groups: [['Deleted', deleted.filter(Boolean)], ['Stays', stays.filter(Boolean)]].filter(([, lines]) => lines.length) };
  }

  /** What is gone and what is left of a call that couldn't be deleted, by the step it stopped at (stepOf in lib/call-delete.js). */
  function stopped(step, platform, { page, video, sounds } = {}) {
    const media = video ? 'Video' : sounds ? 'Sound recording' : '';
    if (step === 'untouched') return 'Nothing deleted yet';
    if (step === 'unsure') return `Parts of this call may still be in VideoDB and on ${here(platform)}`;
    if (step === 'page') return `Page may be taken down${media && `. ${media} still in VideoDB`}`;
    if (step === 'media') return `${page ? 'Page taken down. ' : ''}${media || 'Recording'} may still be in VideoDB`;
    const gone = [page && 'page', media.toLowerCase()].filter(Boolean).join(' and ');
    return `${gone && `${gone[0].toUpperCase()}${gone.slice(1)} deleted. `}Some files are still on ${here(platform)}`;
  }

  const REFUSED = {
    busy: 'This call is still busy. Try Delete again when it’s ready.',
    other: 'This call’s recording is only on the computer that recorded it, so it can’t be deleted here.',
    waiting: platform => `Part of this call’s recording is still on ${here(platform)} and not in VideoDB, so it can’t be deleted.`,
    drive: 'Delete doesn’t work for calls saved on this kind of drive.',
    unmatched: 'Couldn’t find this call’s recording in VideoDB. Nothing was deleted.',
    signed_out: 'Sign in to delete this call.',
    account: 'This call was recorded with another account. Sign in with it to delete the call.',
    no_access: 'Sign in with the account that recorded this call to delete it.',
    files: 'This call’s folder also holds files of your own. Move them out, then try Delete again.',
    unavailable: 'Delete isn’t available. Restart or reinstall Call.md.',
  };
  const FAILED = 'That action couldn’t be completed. Please try again.';

  /** The notice for a Delete that was refused. A reason nobody has words for gets the general line. */
  function refused(reason, platform) {
    if (reason === 'restart') return `Delete isn’t available. Restart your ${platform === 'darwin' ? 'Mac' : 'computer'}.`;
    const line = Object.hasOwn(REFUSED, reason) ? REFUSED[reason] : FAILED;
    return typeof line === 'function' ? line(platform) : line;
  }

  const api = { confirm, stopped, refused, FAILED };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdDeleteWords = api;
}(typeof globalThis === 'object' ? globalThis : this));
