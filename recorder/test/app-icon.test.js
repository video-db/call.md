'use strict';

// The Meeting detected card's app icon (lib/app-icon.js), on every OS, with fakes for the file system, the helper
// programs and Electron's getFileIcon: nothing real is spawned or read here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createAppIcons, MAX_DATA_URL, CACHE_ENTRIES } = require('../lib/app-icon');

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
const PNG_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const NATIVE = 'data:image/png;base64,bmF0aXZl';
const fakeImage = (url = NATIVE) => ({ isEmpty: () => false, toDataURL: () => url });

/** Async fakes. files: path -> string | Buffer; dirs: path -> [names] (also counted as directories). */
function fakes({ files = {}, dirs = {}, exec = () => '', icons = {}, delay = 0 } = {}) {
  const calls = { exec: [], icon: [], read: [] };
  const wait = () => new Promise((r) => (delay ? setTimeout(r, delay) : setImmediate(r)));
  const bytes = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v)));
  return {
    calls,
    deps: {
      home: '/home/alex',
      env: {},
      readFile: async (f) => { await wait(); calls.read.push(f); if (!(f in files)) throw Object.assign(new Error('nope'), { code: 'ENOENT' }); return bytes(files[f]); },
      readdir: async (dir) => { await wait(); if (!(dir in dirs)) throw new Error('nope'); return dirs[dir]; },
      stat: async (f) => {
        await wait();
        if (f in dirs) return { isFile: () => false, isDirectory: () => true, size: 0 };
        if (f in files) return { isFile: () => true, isDirectory: () => false, size: bytes(files[f]).length };
        throw Object.assign(new Error('nope'), { code: 'ENOENT' });
      },
      remove: async () => {},
      tmpFile: () => '/tmp/out.png',
      exec: async (cmd, args) => { calls.exec.push([cmd, ...args]); return exec(cmd, args) || ''; },
      getFileIcon: async (file, opts) => { calls.icon.push([file, opts]); return file in icons ? icons[file] : null; },
    },
  };
}

test('macOS: Spotlight finds the bundle; its .icns becomes a 64 px PNG through sips; an asset-catalog app gets the neutral icon', async () => {
  const plist = '<plist><dict><key>CFBundleIconFile</key><string>ZPLogo</string></dict></plist>';
  const f = fakes({ dirs: { '/Applications/zoom.us.app': [] }, files: { '/Applications/zoom.us.app/Contents/Info.plist': plist, '/Applications/zoom.us.app/Contents/Resources/ZPLogo.icns': 'icns', '/tmp/out.png': PNG_BYTES }, exec: (cmd, args) => (cmd === '/usr/bin/mdfind' && args[0] === 'kMDItemCFBundleIdentifier == "us.zoom.xos"' ? '/Applications/zoom.us.app\n' : '') });
  assert.equal(await createAppIcons({ ...f.deps, platform: 'darwin' }).iconFor('us.zoom.xos'), PNG_URL);
  assert.deepEqual(f.calls.exec[1], ['/usr/bin/sips', '-s', 'format', 'png', '-Z', '64', '/Applications/zoom.us.app/Contents/Resources/ZPLogo.icns', '--out', '/tmp/out.png']);
  // No CFBundleIconFile: getFileIcon is never asked on a Mac (it returns one generic placeholder for every bundle).
  const g = fakes({ dirs: { '/System/Applications/Mail.app': [] }, exec: () => '/System/Applications/Mail.app', icons: { '/System/Applications/Mail.app': fakeImage() } });
  assert.equal(await createAppIcons({ ...g.deps, platform: 'darwin' }).iconFor('com.apple.mail'), null);
  assert.equal(g.calls.icon.length, 0);
  // A CFBundleIconFile that leaves Resources/ is never read.
  const evil = fakes({ dirs: { '/Applications/X.app': [] }, files: { '/Applications/X.app/Contents/Info.plist': '<key>CFBundleIconFile</key><string>../../../../etc/passwd</string>', '/etc/passwd.icns': 'x' }, exec: () => '/Applications/X.app' });
  assert.equal(await createAppIcons({ ...evil.deps, platform: 'darwin' }).iconFor('com.x.app'), null);
  assert.equal(evil.calls.exec.some(([c]) => c === '/usr/bin/sips'), false);
});

test('macOS: without Spotlight, the Applications folders are searched by CFBundleIdentifier', async () => {
  const plist = '<plist><dict><key>CFBundleIdentifier</key>\n\t<string>com.tinyspeck.slackmacgap</string></dict></plist>';
  const withIcon = `${plist.replace('</dict>', '')}<key>CFBundleIconFile</key><string>electron.icns</string></dict>`;
  const f = fakes({ dirs: { '/Applications': ['Notes.txt', 'Slack.app'], '/Applications/Slack.app': [] }, files: { '/Applications/Slack.app/Contents/Info.plist': withIcon, '/Applications/Slack.app/Contents/Resources/electron.icns': 'icns', '/tmp/out.png': PNG_BYTES } });
  assert.equal(await createAppIcons({ ...f.deps, platform: 'darwin' }).iconFor('com.tinyspeck.slackmacgap'), PNG_URL);
});

test('Windows: the running process\'s .exe, else App Paths, checked as a real file before its icon is read', async () => {
  const zoom = 'C:\\Users\\alex\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe';
  const running = fakes({ files: { [path.win32.resolve(zoom)]: 'MZ' }, exec: (cmd, args) => (cmd === 'powershell.exe' && args.at(-1).includes("Get-Process -Name 'zoom'") ? `${zoom}\r\n` : ''), icons: { [path.win32.resolve(zoom)]: fakeImage() } });
  assert.equal(await createAppIcons({ ...running.deps, platform: 'win32' }).iconFor('zoom.exe'), NATIVE);
  const slack = 'C:\\Program Files\\Slack\\slack.exe';
  const reg = fakes({ files: { [path.win32.resolve(slack)]: 'MZ' }, exec: (cmd, args) => (cmd === 'reg.exe' && args[1].startsWith('HKLM') ? `\r\n    (Default)    REG_SZ    ${slack}\r\n` : ''), icons: { [path.win32.resolve(slack)]: fakeImage() } });
  assert.equal(await createAppIcons({ ...reg.deps, platform: 'win32' }).iconFor('slack.exe'), NATIVE);
  // A path that doesn't exist, or isn't an .exe, is never handed to getFileIcon.
  const ghost = fakes({ exec: () => 'C:\\nowhere\\ghost.exe\r\n' });
  assert.equal(await createAppIcons({ ...ghost.deps, platform: 'win32' }).iconFor('ghost.exe'), null);
  assert.equal(ghost.calls.icon.length, 0);
  // A package family name has no file here: nothing is run.
  const pkg = fakes();
  assert.equal(await createAppIcons({ ...pkg.deps, platform: 'win32' }).iconFor('msteams_8wekyb3d8bbwe'), null);
  assert.equal(pkg.calls.exec.length, 0);
});

test('Linux: the Icon= file itself is read (never getFileIcon on a PNG), from the theme, Flatpak or an absolute path', async () => {
  const desktop = '[Desktop Entry]\nName=Zoom\nExec=/opt/zoom/ZoomLauncher %U\nIcon=Zoom\n';
  const theme = '/usr/share/icons/hicolor/256x256/apps/Zoom.png';
  const png = fakes({ dirs: { '/usr/share/applications': ['Zoom.desktop'] }, files: { '/usr/share/applications/Zoom.desktop': desktop, [theme]: PNG_BYTES }, icons: { [theme]: fakeImage('data:image/png;base64,TUlNRS10eXBlIGljb24=') } });
  assert.equal(await createAppIcons({ ...png.deps, platform: 'linux' }).iconFor('zoom'), PNG_URL);
  assert.equal(png.calls.icon.length, 0, 'getFileIcon on a PNG gives the PNG type icon, not the app');
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
  const flat = '/home/alex/.local/share/flatpak/exports/share';
  const svg = fakes({ dirs: { [`${flat}/applications`]: ['com.slack.Slack.desktop'] }, files: { [`${flat}/applications/com.slack.Slack.desktop`]: '[Desktop Entry]\nIcon=com.slack.Slack\n', [`${flat}/icons/hicolor/scalable/apps/com.slack.Slack.svg`]: svgText } });
  assert.equal(await createAppIcons({ ...svg.deps, platform: 'linux' }).iconFor('com.slack.slack'), `data:image/svg+xml;base64,${Buffer.from(svgText).toString('base64')}`);
  const wm = fakes({ dirs: { '/usr/share/applications': ['whatsapp-desktop.desktop'] }, files: { '/usr/share/applications/whatsapp-desktop.desktop': '[Desktop Entry]\nStartupWMClass=desktop.whatsapp\nIcon=/opt/wa/icon.png\n', '/opt/wa/icon.png': PNG_BYTES } });
  assert.equal(await createAppIcons({ ...wm.deps, platform: 'linux' }).iconFor('desktop.whatsapp'), PNG_URL);
});

test('Linux: an empty file, a non-PNG ".png", a non-image absolute path or a path-like theme name gives null', async () => {
  const entry = (icon) => ({ '/usr/share/applications/app.desktop': `[Desktop Entry]\nIcon=${icon}\n` });
  const cases = [
    [entry('/opt/a/empty.png'), { '/opt/a/empty.png': '' }],
    [entry('/opt/a/fake.png'), { '/opt/a/fake.png': 'not a png' }],
    [entry('/etc/shadow'), { '/etc/shadow': 'secret' }],
    [entry('../../../../etc/shadow'), { '/etc/shadow': 'secret' }],
  ];
  for (const [desk, extra] of cases) {
    const f = fakes({ dirs: { '/usr/share/applications': ['app.desktop'] }, files: { ...desk, ...extra } });
    assert.equal(await createAppIcons({ ...f.deps, platform: 'linux' }).iconFor('app'), null, JSON.stringify(desk));
    assert.equal(f.calls.read.includes('/etc/shadow'), false, 'never read');
  }
});

const EXE = 'C:\\Apps\\x.exe';
const winApp = (icons = {}) => ({ files: { [path.win32.resolve(EXE)]: 'MZ' }, exec: (cmd) => (cmd === 'powershell.exe' ? `${EXE}\r\n` : ''), icons: { [path.win32.resolve(EXE)]: fakeImage(), ...icons } });

test('one deadline per lookup: a getFileIcon that never returns gives null', async () => {
  const f = fakes(winApp());
  const icons = createAppIcons({ ...f.deps, platform: 'win32', lookupMs: 50, getFileIcon: () => new Promise(() => {}) });
  const t = Date.now();
  assert.equal(await icons.iconFor('x.exe'), null);
  assert.ok(Date.now() - t < 1000);
});

test('the main process never waits on a scan: a 1 ms timer still fires on time during an 80-file search', async () => {
  const names = Array.from({ length: 80 }, (_, i) => `app${i}.desktop`);
  const files = Object.fromEntries(names.map((n) => [`/usr/share/applications/${n}`, '[Desktop Entry]\nName=x\n']));
  const f = fakes({ dirs: { '/usr/share/applications': names }, files, delay: 2 });
  const lookup = createAppIcons({ ...f.deps, platform: 'linux' }).iconFor('nothing');
  let worst = 0;
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await new Promise((r) => setTimeout(r, 1));
    worst = Math.max(worst, performance.now() - t);
  }
  await lookup;
  assert.ok(worst < 60, `a 1 ms timer took ${worst.toFixed(1)} ms`);
});

test('the cache is bounded and lookups for one app share one search', async () => {
  const f = fakes(winApp());
  const icons = createAppIcons({ ...f.deps, platform: 'win32' });
  const [a, b, c] = await Promise.all([icons.iconFor('x.exe'), icons.iconFor('x.exe'), icons.iconFor('X.EXE')]);
  assert.deepEqual([a, b, c], [NATIVE, NATIVE, NATIVE]);
  assert.equal(f.calls.exec.filter(([cmd]) => cmd === 'powershell.exe').length, 1, 'one search for three asks');
  for (let i = 0; i < CACHE_ENTRIES + 20; i++) await icons.iconFor(`app${i}.exe`);
  assert.ok(icons._cacheSize().entries <= CACHE_ENTRIES);
});

test('unsafe ids, empty or oversized images and failing helpers give null; helpers never use a shell', async () => {
  const none = fakes();
  for (const platform of ['darwin', 'win32', 'linux']) assert.equal(await createAppIcons({ ...none.deps, platform }).iconFor('com.unknown.app'), null, platform);
  for (const bad of ['', 'zoom.exe"; rm -rf ~', "x'y", 'a'.repeat(200), null, 42]) assert.equal(await createAppIcons({ ...none.deps, platform: 'win32' }).iconFor(bad), null);
  assert.equal(none.calls.exec.some(([, ...args]) => args.join(' ').includes('rm -rf')), false);
  const empty = fakes(winApp({ [path.win32.resolve(EXE)]: { isEmpty: () => true } }));
  assert.equal(await createAppIcons({ ...empty.deps, platform: 'win32' }).iconFor('x.exe'), null);
  const huge = fakes(winApp({ [path.win32.resolve(EXE)]: fakeImage(`data:image/png;base64,${'A'.repeat(MAX_DATA_URL)}`) }));
  assert.equal(await createAppIcons({ ...huge.deps, platform: 'win32' }).iconFor('x.exe'), null);
  const throwing = createAppIcons({ ...none.deps, platform: 'darwin', exec: async () => { throw new Error('spawn failed'); } });
  assert.equal(await throwing.iconFor('us.zoom.xos'), null);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'app-icon.js'), 'utf8');
  assert.match(src, /execFile\(cmd, args, \{[^}]*windowsHide: true, shell: false/);
  assert.doesNotMatch(src, /\bexec\(\s*`|execSync|spawnSync|shell: true/);
});

test('after the deadline no new helper, scan or getFileIcon starts (the caller got null; the search stops too)', async () => {
  const started = [];
  const slow = (what, value) => async (...args) => { started.push([what, Date.now(), ...args.slice(0, 1)]); await new Promise((r) => setTimeout(r, 60)); return value; };
  const exe = 'C:\\Apps\\x.exe';
  const icons = createAppIcons({
    platform: 'win32', home: 'C:\\Users\\alex', env: {}, lookupMs: 100,
    exec: slow('exec', ''), // nothing running: then both App Paths hives, each slow
    readFile: slow('readFile', Buffer.from('')), readdir: slow('readdir', []), remove: async () => {},
    stat: slow('stat', { isFile: () => true, isDirectory: () => false, size: 10 }),
    getFileIcon: slow('getFileIcon', { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,eA==' }),
  });
  const t0 = Date.now();
  assert.equal(await icons.iconFor('x.exe'), null);
  const expiredAt = Date.now();
  assert.ok(expiredAt - t0 < 400);
  await new Promise((r) => setTimeout(r, 400)); // anything still queued would start in here
  const late = started.filter(([, at]) => at > expiredAt + 5);
  assert.deepEqual(late, [], `started after the deadline: ${JSON.stringify(late)}`);
  assert.ok(!started.some(([what]) => what === 'getFileIcon'), 'the icon read never started');
  void exe;
});

test('only a full PNG signature and an SVG document root count as icons', async () => {
  const { isPng, isSvgDocument } = require('../lib/app-icon');
  assert.equal(isPng(Buffer.from([0x89, 0x50, 0x4e, 0x47])), false, 'four bytes alone');
  assert.equal(isPng(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), false, 'the signature with nothing after it');
  assert.equal(isPng(PNG_BYTES), true);
  assert.equal(isSvgDocument('<html><body><p>hi</p><svg viewBox="0 0 1 1"/></body></html>'), false, 'HTML with an inline <svg>');
  assert.equal(isSvgDocument('<!DOCTYPE html><svg/>'), true, 'a doctype is allowed before the root');
  assert.equal(isSvgDocument('\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"/>'), true);
  assert.equal(isSvgDocument('<div><svg/></div>'), false);
  assert.equal(isSvgDocument('<svgfoo/>'), false);
  // And through the Linux lookup: neither is cached as an icon.
  for (const [name, bytes] of [['/opt/a/short.png', Buffer.from([0x89, 0x50, 0x4e, 0x47])], ['/opt/a/page.svg', '<html><body><svg/></body></html>']]) {
    const f = fakes({ dirs: { '/usr/share/applications': ['app.desktop'] }, files: { '/usr/share/applications/app.desktop': `[Desktop Entry]\nIcon=${name}\n`, [name]: bytes } });
    assert.equal(await createAppIcons({ ...f.deps, platform: 'linux' }).iconFor('app'), null, name);
  }
});
