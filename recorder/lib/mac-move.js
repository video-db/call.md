'use strict';

/**
 * "Move Call.md to your Applications folder?" (macOS, a copy run from the disk image or Downloads). Electron's
 * app.moveToApplicationsFolder() copies the app there (Electron handles replacement of an existing copy), schedules the
 * new copy to open once this process has exited, and then asks this process to quit. Call.md's own before-quit handler
 * (main.js) cancels a quit that comes before the recorder exists, so asking was not enough: the process stayed
 * alive with no window, the copy in Applications never opened, and it opened at some later quit instead. After a
 * successful move this exits for real (exit), which is what lets the scheduled open happen at once.
 *
 * Returns 'moved' (exit was called: boot stops), 'declined' (Not Now: not asked again for this copy), 'failed' (the
 * move did not happen or threw: boot goes on from here) or null (nothing to ask). Dependencies are injected.
 */
async function offerMove({ isMac, installed, app, dialog, getSettings, setSettings, log, exit }) {
  const movePath = isMac ? app.getPath('exe') : '';
  if (!(isMac && installed && !app.isInApplicationsFolder() && getSettings().move_declined !== movePath)) return null;
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: 'Move Call.md to your Applications folder?',
    detail: 'Call.md updates itself and opens at login only from there.',
    buttons: ['Move to Applications', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) {
    setSettings({ move_declined: movePath }); // Not Now: not asked again for this copy
    return 'declined';
  }
  try {
    if (app.moveToApplicationsFolder()) {
      log('info', 'moved to Applications; exiting so the copy there opens');
      exit();
      return 'moved';
    }
  } catch (error) {
    log('warn', 'could not move to Applications', { error: String(error) });
  }
  return 'failed';
}

module.exports = { offerMove };
