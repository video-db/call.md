'use strict';
// A hidden check of the Meeting detected card's real app icons on this computer (lib/app-icon.js). It opens no
// window. Run it with Electron, with the app ids to look up after "--":
//   electron test/manual/app-icon-check.cjs -- us.zoom.xos com.google.chrome           (macOS)
//   electron.exe test/manual/app-icon-check.cjs -- zoom.exe chrome.exe slack.exe        (Windows)
//   electron --no-sandbox test/manual/app-icon-check.cjs -- zoom com.slack.slack       (Linux)
// It prints, per id, whether an icon was found, its size and how long the lookup took, then quits.
const path = require('path');
const { app } = require('electron');
if (app.dock) app.dock.hide();
app.whenReady().then(async () => {
  const { createAppIcons } = require(path.join(__dirname, '..', '..', 'recorder', 'lib', 'app-icon.js'));
  const icons = createAppIcons({ getFileIcon: (f, o) => app.getFileIcon(f, o) });
  const ids = process.argv.slice(process.argv.indexOf('--') + 1);
  for (const id of ids) {
    const t = Date.now();
    const url = await icons.iconFor(id);
    console.log(`${id}\t${url ? `found ${url.slice(5, url.indexOf(';'))} ${url.length} B` : 'none (neutral icon)'}\t${Date.now() - t} ms`);
  }
  app.exit(0);
});
