'use strict';

/**
 * Windows shows an app's notifications only when a Start Menu shortcut carries its AppUserModelID. Call.md keeps one
 * (it also opens the controls). Only a link that is Call.md's own is rewritten: the installer's link, another copy's
 * and one the person made are left alone, and so is one that cannot be read.
 *
 * Ours: our AppUserModelID, and either the same program or the icon file Call.md writes for it (the program moves
 * when the recorder updates; the installer's link points at the installed app with its own icon).
 * Returns what happened: 'created', 'rewritten', 'current', 'skipped-foreign', 'skipped-unreadable' or 'failed'.
 * One attempt per launch: a failed write is logged, never retried here.
 */
function ensureStartMenuLink({ shell, exists, link, want, log }) {
  let have = null;
  if (exists(link)) {
    try {
      have = shell.readShortcutLink(link);
    } catch (error) {
      log('info', 'start menu shortcut left alone: it cannot be read', { link, error: String(error) });
      return 'skipped-unreadable';
    }
    if (!have || typeof have !== 'object') {
      log('info', 'start menu shortcut left alone: it cannot be read', { link });
      return 'skipped-unreadable';
    }
    const ours = have.appUserModelId === want.appUserModelId && (have.target === want.target || have.icon === want.icon);
    if (!ours) {
      log('info', 'start menu shortcut left alone: it is not Call.md\'s own', { link });
      return 'skipped-foreign';
    }
    if (have.target === want.target && have.args === want.args && have.icon === want.icon && have.description === want.description) return 'current';
  }
  const ok = shell.writeShortcutLink(link, have ? 'replace' : 'create', want);
  log(ok ? 'info' : 'warn', ok ? 'start menu shortcut written' : 'could not write the start menu shortcut', { link });
  return ok ? (have ? 'rewritten' : 'created') : 'failed';
}

module.exports = { ensureStartMenuLink };
