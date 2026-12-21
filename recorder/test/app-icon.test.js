'use strict';

// The Meeting detected card's app icon (lib/app-icon.js), on every OS, with fakes for the file system, the helper
// programs and Electron's getFileIcon: nothing real is spawned or read here.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createAppIcons, MAX_DATA_URL } = require('../lib/app-icon');

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
function fakeImage(url = PNG) {
  const img = { isEmpty: () => false, resize: (o) => { img.resized = o; return img; }, toDataURL: () => url };
  return img;
}
function fakes({ files = {}, dirs = {}, exec = () => '', icons = {} } = {}) {
  const calls = { exec: [], icon: [] };
  return {
    calls,
    deps: {
      home: '/home/alex',
      env: {},
      readText: (f) => { if (!(f in files)) throw Object.assign(new Error('nope'), { code: 'ENOENT' }); return files[f]; },
      readFile: (f) => { if (!(f in files)) throw new Error('nope'); return Buffer.from(files[f]); },
      readdir: (dir) => { if (!(dir in dirs)) throw new Error('nope'); return dirs[dir]; },
      exists: (f) => f in files,
      exec: async (cmd, args) => { calls.exec.push([cmd, ...args]); return exec(cmd, args) || ''; },
      getFileIcon: async (file, opts) => { calls.icon.push([file, opts]); return file in icons ? icons[file] : null; },
    },
  };
}

test('macOS: the bundle Spotlight finds; its .icns made a 64 px PNG by sips; getFileIcon when it has none', async () => {
  const plist = '<plist><dict><key>CFBundleIconFile</key><string>ZPLogo</string></dict></plist>';
  const files = { '/Applications/zoom.us.app/Contents/Info.plist': plist, '/Applications/zoom.us.app/Contents/Resources/ZPLogo.icns': 'icns', '/tmp/out.png': 'png-bytes' };
  const removed = [];
  const f = fakes({ files, exec: (cmd, args) => (cmd === '/usr/bin/mdfind' && args[0] === 'kMDItemCFBundleIdentifier == "us.zoom.xos"' ? '/Applications/zoom.us.app\n' : '') });
  const icons = createAppIcons({ ...f.deps, platform: 'darwin', tmpFile: () => '/tmp/out.png', remove: (x) => removed.push(x) });
  assert.equal(await icons.iconFor('us.zoom.xos'), `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`);
  assert.deepEqual(f.calls.exec[1], ['/usr/bin/sips', '-s', 'format', 'png', '-Z', '64', '/Applications/zoom.us.app/Contents/Resources/ZPLogo.icns', '--out', '/tmp/out.png']);
  assert.deepEqual(removed, ['/tmp/out.png'], 'the temp file goes');
  assert.equal(f.calls.icon.length, 0);
  // Asked once per app per run, whatever the answer.
  await icons.iconFor('US.ZOOM.XOS');
  assert.equal(f.calls.exec.length, 2);
  // An app whose icon is only in its asset catalog (no CFBundleIconFile): getFileIcon.
  const g = fakes({ exec: () => '/System/Applications/FaceTime.app', icons: { '/System/Applications/FaceTime.app': fakeImage() } });
  assert.equal(await createAppIcons({ ...g.deps, platform: 'darwin' }).iconFor('com.apple.facetime'), PNG);
  assert.deepEqual(g.calls.icon[0], ['/System/Applications/FaceTime.app', { size: 'large' }]);
});

test('macOS: without Spotlight, the Applications folders are searched by CFBundleIdentifier', async () => {
  const plist = '<plist><dict><key>CFBundleIdentifier</key>\n\t<string>com.tinyspeck.slackmacgap</string></dict></plist>';
  const f = fakes({ dirs: { '/Applications': ['Notes.txt', 'Slack.app'] }, files: { '/Applications/Slack.app/Contents/Info.plist': plist }, icons: { '/Applications/Slack.app': fakeImage() } });
  assert.equal(await createAppIcons({ ...f.deps, platform: 'darwin' }).iconFor('com.tinyspeck.slackmacgap'), PNG);
});

test('Windows: the running process\'s file gives its icon; App Paths when it isn\'t running; helpers run hidden', async () => {
  const running = fakes({ exec: (cmd, args) => (cmd === 'powershell.exe' && args.at(-1).includes("Get-Process -Name 'zoom'") ? 'C:\\Users\\alex\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe\r\n' : ''), icons: { 'C:\\Users\\alex\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe': fakeImage() } });
  assert.equal(await createAppIcons({ ...running.deps, platform: 'win32' }).iconFor('zoom.exe'), PNG);
  const reg = fakes({ exec: (cmd, args) => (cmd === 'reg.exe' && args[1].startsWith('HKLM') ? '\r\n    (Default)    REG_SZ    C:\\Program Files\\Slack\\slack.exe\r\n' : ''), icons: { 'C:\\Program Files\\Slack\\slack.exe': fakeImage() } });
  assert.equal(await createAppIcons({ ...reg.deps, platform: 'win32' }).iconFor('slack.exe'), PNG);
  // A package family name has no file here: the neutral icon, and nothing is run.
  const pkg = fakes();
  assert.equal(await createAppIcons({ ...pkg.deps, platform: 'win32' }).iconFor('msteams_8wekyb3d8bbwe'), null);
  assert.equal(pkg.calls.exec.length, 0);
  // The real helper runner hides every window.
  assert.match(require('fs').readFileSync(path.join(__dirname, '..', 'lib', 'app-icon.js'), 'utf8'), /windowsHide: true/);
});

test('Linux: the .desktop file\'s Icon=, from the icon theme (PNG through getFileIcon, SVG as is) or an absolute path', async () => {
  const desktop = '[Desktop Entry]\nName=Zoom\nExec=/opt/zoom/ZoomLauncher %U\nIcon=Zoom\n';
  const png = fakes({ dirs: { '/usr/share/applications': ['Zoom.desktop'] }, files: { '/usr/share/applications/Zoom.desktop': desktop, '/usr/share/icons/hicolor/256x256/apps/Zoom.png': 'png-bytes' }, icons: { '/usr/share/icons/hicolor/256x256/apps/Zoom.png': fakeImage() } });
  assert.equal(await createAppIcons({ ...png.deps, platform: 'linux' }).iconFor('zoom'), PNG);
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
  const flat = '/home/alex/.local/share/flatpak/exports/share';
  const svg = fakes({ dirs: { [`${flat}/applications`]: ['com.slack.Slack.desktop'] }, files: { [`${flat}/applications/com.slack.Slack.desktop`]: '[Desktop Entry]\nIcon=com.slack.Slack\n', [`${flat}/icons/hicolor/scalable/apps/com.slack.Slack.svg`]: svgText } });
  assert.equal(await createAppIcons({ ...svg.deps, platform: 'linux' }).iconFor('com.slack.slack'), `data:image/svg+xml;base64,${Buffer.from(svgText).toString('base64')}`);
  // Found by StartupWMClass when the file is named otherwise; an absolute Icon= path used as it is.
  const wm = fakes({ dirs: { '/usr/share/applications': ['whatsapp-desktop.desktop'] }, files: { '/usr/share/applications/whatsapp-desktop.desktop': '[Desktop Entry]\nStartupWMClass=desktop.whatsapp\nIcon=/opt/wa/icon.png\n', '/opt/wa/icon.png': 'png' }, icons: { '/opt/wa/icon.png': fakeImage() } });
  assert.equal(await createAppIcons({ ...wm.deps, platform: 'linux' }).iconFor('desktop.whatsapp'), PNG);
});

test('nothing found, an unsafe id, an empty or oversized image, or a failing helper: null, and the card shows the neutral icon', async () => {
  const none = fakes();
  for (const platform of ['darwin', 'win32', 'linux']) assert.equal(await createAppIcons({ ...none.deps, platform }).iconFor('com.unknown.app'), null, platform);
  for (const bad of ['', 'zoom.exe"; rm -rf ~', "x'y", 'a'.repeat(200), null, 42]) assert.equal(await createAppIcons({ ...none.deps, platform: 'win32' }).iconFor(bad), null);
  assert.equal(none.calls.exec.some(([, ...args]) => args.join(' ').includes('rm -rf')), false);
  const empty = fakes({ exec: () => '/Applications/X.app', icons: { '/Applications/X.app': { isEmpty: () => true } } });
  assert.equal(await createAppIcons({ ...empty.deps, platform: 'darwin' }).iconFor('com.x.app'), null);
  const huge = fakes({ exec: () => '/Applications/X.app', icons: { '/Applications/X.app': fakeImage(`data:image/png;base64,${'A'.repeat(MAX_DATA_URL)}`) } });
  assert.equal(await createAppIcons({ ...huge.deps, platform: 'darwin' }).iconFor('com.x.app'), null);
  const throwing = createAppIcons({ ...none.deps, platform: 'darwin', exec: async () => { throw new Error('spawn failed'); } });
  assert.equal(await throwing.iconFor('us.zoom.xos'), null);
});
