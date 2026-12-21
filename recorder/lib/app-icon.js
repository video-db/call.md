'use strict';

/**
 * The real icon of the app a call was detected in, for the Meeting detected card: read from this computer only,
 * never fetched. By the id the capture program gives:
 *   macOS    a bundle id ('us.zoom.xos'): the app's bundle, found with Spotlight (mdfind) or in the Applications
 *            folders; its .icns (Info.plist CFBundleIconFile) made a 64 px PNG with the system's sips, else (an app
 *            whose icon is only in its asset catalog) Electron's getFileIcon;
 *   Windows  an executable ('zoom.exe'): the running process's file (or its App Paths entry), and its icon through
 *            getFileIcon. Every helper runs hidden (windowsHide);
 *   Linux    a desktop id ('zoom', 'com.slack.slack'): its .desktop file in the XDG and Flatpak application folders,
 *            and the Icon= it names, as a file or from the icon theme (PNG or SVG).
 * The result is a data: URL, or null when nothing is found (the card then shows a neutral Phosphor icon). One lookup
 * per app per run: results, including null, are kept in memory.
 */

const path = require('path');

const ICON_PX = 64; // drawn at 32 px; twice that for high-density screens
const MAX_DATA_URL = 200_000; // an icon larger than this is not used
const EXEC_MS = 1500;
const SAFE_ID = /^[A-Za-z0-9._ -]{1,128}$/; // ids reach a command line only as arguments, and only these characters

const THEME_SIZES = ['256x256', '128x128', '96x96', '64x64', '48x48', 'scalable'];

function defaults() {
  const fs = require('fs');
  const os = require('os');
  const { execFile } = require('child_process');
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    readFile: (f) => fs.readFileSync(f),
    readText: (f) => fs.readFileSync(f, 'utf8'),
    readdir: (d) => fs.readdirSync(d),
    remove: (f) => { try { fs.unlinkSync(f); } catch { /* a temp file: gone already */ } },
    tmpFile: () => path.join(os.tmpdir(), `callmd-icon-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`),
    exists: (f) => fs.existsSync(f),
    exec: (cmd, args) => new Promise((resolve) => {
      execFile(cmd, args, { timeout: EXEC_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout || '')));
    }),
    getFileIcon: null, // Electron's app.getFileIcon, given by main.js
  };
}

/** The app's icon finder. deps override defaults() (tests give fakes for every OS). */
function createAppIcons(deps = {}) {
  const d = { ...defaults(), ...deps };
  const cache = new Map();

  const tryText = (f) => { try { return d.readText(f); } catch { return null; } };
  const tryDir = (dir) => { try { return d.readdir(dir); } catch { return []; } };

  async function fromImage(file) {
    if (!d.getFileIcon) return null;
    try {
      const img = await d.getFileIcon(file, { size: 'large' });
      if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return null;
      const sized = typeof img.resize === 'function' ? img.resize({ width: ICON_PX, height: ICON_PX, quality: 'best' }) : img;
      return sized.toDataURL();
    } catch { return null; }
  }

  // ---- macOS
  /** The bundle's own .icns as a 64 px PNG data: URL, through sips (a system tool; no window), or null. */
  async function macIcns(app) {
    const plist = tryText(path.join(app, 'Contents', 'Info.plist'));
    const m = plist && /<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    if (!m) return null;
    const name = m[1].endsWith('.icns') ? m[1] : `${m[1]}.icns`;
    if (name.includes('/') || name.includes('..')) return null;
    const icns = path.join(app, 'Contents', 'Resources', name);
    if (!d.exists(icns)) return null;
    const out = d.tmpFile();
    try {
      await d.exec('/usr/bin/sips', ['-s', 'format', 'png', '-Z', String(ICON_PX), icns, '--out', out]);
      return `data:image/png;base64,${d.readFile(out).toString('base64')}`;
    } catch { return null; } finally { d.remove(out); }
  }

  async function macBundle(id) {
    const found = (await d.exec('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == "${id}"`])).split('\n').map((l) => l.trim()).find((l) => l.endsWith('.app'));
    if (found) return found;
    const dirs = ['/Applications', '/System/Applications', '/System/Applications/Utilities', path.join(d.home, 'Applications')];
    for (const dir of dirs) {
      for (const name of tryDir(dir)) {
        if (!name.endsWith('.app')) continue;
        const plist = tryText(path.join(dir, name, 'Contents', 'Info.plist'));
        const m = plist && /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
        if (m && m[1].toLowerCase() === id.toLowerCase()) return path.join(dir, name);
      }
    }
    return null;
  }

  // ---- Windows
  async function winExe(id) {
    if (!/\.exe$/i.test(id)) return null; // a package family name: no file to read an icon from here
    const base = id.replace(/\.exe$/i, '');
    const running = (await d.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Name '${base}' -ErrorAction SilentlyContinue | Select-Object -First 1).Path`])).trim();
    if (running && /\.exe$/i.test(running)) return running;
    for (const hive of ['HKCU', 'HKLM']) {
      const out = await d.exec('reg.exe', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${id}`, '/ve']);
      const m = /REG_(?:EXPAND_)?SZ\s+"?([^"\r\n]+\.exe)"?/i.exec(out);
      if (m) return m[1];
    }
    return null;
  }

  // ---- Linux
  function xdgDirs() {
    const data = (d.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(Boolean);
    const home = d.env.XDG_DATA_HOME || path.join(d.home, '.local', 'share');
    return [home, path.join(home, 'flatpak', 'exports', 'share'), '/var/lib/flatpak/exports/share', ...data, '/var/lib/snapd/desktop'];
  }
  function desktopFile(id) {
    const want = id.toLowerCase();
    let byField = null;
    for (const root of xdgDirs()) {
      const dir = path.join(root, 'applications');
      for (const name of tryDir(dir)) {
        if (!name.endsWith('.desktop')) continue;
        const stem = name.slice(0, -'.desktop'.length).toLowerCase();
        if (stem === want) return path.join(dir, name);
        if (!byField) {
          const text = tryText(path.join(dir, name)) || '';
          const wm = /^StartupWMClass=(.+)$/m.exec(text), exec = /^Exec=(\S+)/m.exec(text);
          if ((wm && wm[1].trim().toLowerCase() === want) || (exec && path.basename(exec[1]).toLowerCase() === want)) byField = path.join(dir, name);
        }
      }
    }
    return byField;
  }
  function themeIcon(icon) {
    if (path.isAbsolute(icon)) return d.exists(icon) ? icon : null;
    const roots = xdgDirs().map((r) => path.join(r, 'icons'));
    roots.unshift(path.join(d.home, '.icons'));
    for (const root of roots) {
      for (const size of THEME_SIZES) {
        for (const ext of size === 'scalable' ? ['.svg'] : ['.png', '.svg']) {
          const f = path.join(root, 'hicolor', size, 'apps', icon + ext);
          if (d.exists(f)) return f;
        }
      }
    }
    for (const ext of ['.png', '.svg']) if (d.exists(path.join('/usr/share/pixmaps', icon + ext))) return path.join('/usr/share/pixmaps', icon + ext);
    return null;
  }
  async function linuxIcon(id) {
    const desktop = desktopFile(id);
    const text = desktop && tryText(desktop);
    const m = text && /^Icon=(.+)$/m.exec(text);
    const file = m && themeIcon(m[1].trim());
    if (!file) return null;
    if (file.endsWith('.svg')) {
      const svg = tryText(file);
      return svg && /<svg[\s>]/.test(svg) ? `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` : null;
    }
    const fromNative = await fromImage(file);
    if (fromNative) return fromNative;
    try { return `data:image/png;base64,${d.readFile(file).toString('base64')}`; } catch { return null; }
  }

  async function lookup(id) {
    if (d.platform === 'darwin') { const app = await macBundle(id); return app ? (await macIcns(app)) || fromImage(app) : null; }
    if (d.platform === 'win32') { const exe = await winExe(id); return exe ? fromImage(exe) : null; }
    if (d.platform === 'linux') return linuxIcon(id);
    return null;
  }

  /** The icon for an app id: a data: URL, or null. Never throws, never asks twice. */
  async function iconFor(id) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return null;
    const key = id.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    let url = null;
    try { url = await lookup(id); } catch { url = null; }
    if (typeof url !== 'string' || !url.startsWith('data:image/') || url.length > MAX_DATA_URL) url = null;
    cache.set(key, url);
    return url;
  }

  return { iconFor };
}

module.exports = { createAppIcons, SAFE_ID, MAX_DATA_URL };
