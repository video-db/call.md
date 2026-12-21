'use strict';

/**
 * The real icon of the app a call was detected in, for the Meeting detected card: read from this computer only,
 * never fetched. By the id the capture program gives:
 *   macOS    a bundle id ('us.zoom.xos'): the app's bundle, found with Spotlight (mdfind) or in the Applications
 *            folders; its .icns (Info.plist CFBundleIconFile) made a 64 px PNG with the system's sips. An app
 *            whose icon is only in its asset catalog gets the neutral icon: Electron's getFileIcon gives every
 *            bundle the same generic placeholder there ('normal'), or crashes its helper ('large');
 *   Windows  an executable ('zoom.exe'): the running process's file (or its App Paths entry), and its icon through
 *            getFileIcon;
 *   Linux    a desktop id ('zoom', 'com.slack.slack'): its .desktop file in the XDG and Flatpak application folders,
 *            and the Icon= it names, read as the PNG or SVG file itself.
 *
 * Every lookup has ONE overall deadline (a hung helper or getFileIcon gives null), all file work is asynchronous so
 * the main process never waits on a disk scan, and helpers run with execFile and an argument array, never a shell,
 * hidden on Windows. Paths found in .desktop files, App Paths or process listings are resolved and checked before
 * anything is read: a regular file of the expected kind and size. Results are cached (bounded by count and bytes),
 * and concurrent lookups for one app share one search. A miss is null: the card shows a neutral Phosphor icon.
 */

const path = require('path');

const ICON_PX = 64; // drawn at 32 px; twice that for high-density screens
const MAX_ICON_BYTES = 150_000; // an icon file or result larger than this is not used
const MAX_DATA_URL = 200_000;
const EXEC_MS = 1500; // one helper program
const LOOKUP_MS = 3000; // the whole lookup, whatever it waits on
const CACHE_ENTRIES = 64;
const CACHE_BYTES = 2_000_000;
const SAFE_ID = /^[A-Za-z0-9._ -]{1,128}$/; // ids reach a helper only as arguments, and only these characters
const THEME_SIZES = ['256x256', '128x128', '96x96', '64x64', '48x48', 'scalable'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // all eight bytes
const isPng = (b) => Boolean(b && b.length > PNG_SIGNATURE.length && b.subarray(0, 8).equals(PNG_SIGNATURE));
/**
 * An SVG document: its root element is <svg>, after only an optional BOM, XML declaration, comments, processing
 * instructions and a doctype (an HTML page with an inline <svg> is not one).
 */
function isSvgDocument(text) {
  let t = String(text || '').replace(/^\uFEFF/, '');
  for (;;) {
    const before = t;
    t = t.replace(/^\s+/, '').replace(/^<\?[\s\S]*?\?>/, '').replace(/^<!--[\s\S]*?-->/, '').replace(/^<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/i, '');
    if (t === before) break;
  }
  return /^<svg[\s>/]/.test(t) || /^<svg:svg[\s>/]/.test(t);
}

function defaults() {
  const fs = require('fs');
  const os = require('os');
  const { execFile } = require('child_process');
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    readFile: (f) => fs.promises.readFile(f),
    readdir: (d) => fs.promises.readdir(d),
    stat: (f) => fs.promises.stat(f),
    remove: (f) => fs.promises.unlink(f).catch(() => {}),
    tmpFile: () => path.join(os.tmpdir(), `callmd-icon-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`),
    // execFile with an argument array: no shell, ever. Hidden on Windows. A helper that runs too long is killed.
    exec: (cmd, args) => new Promise((resolve) => {
      execFile(cmd, args, { timeout: EXEC_MS, windowsHide: true, shell: false, encoding: 'utf8', maxBuffer: 256 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout || '')));
    }),
    getFileIcon: null, // Electron's app.getFileIcon, given by main.js
    lookupMs: LOOKUP_MS,
  };
}

const EXPIRED = () => Object.assign(new Error('the lookup ran out of time'), { code: 'ICON_EXPIRED' });
/** d's helpers for one lookup: each refuses to start once ctl.expired (removing a temp file always runs). */
function guarded(d, ctl) {
  const gate = (fn) => (fn ? (...args) => (ctl.expired ? Promise.reject(EXPIRED()) : fn(...args)) : fn);
  return { ...d, exec: gate(d.exec), readFile: gate(d.readFile), readdir: gate(d.readdir), stat: gate(d.stat), getFileIcon: gate(d.getFileIcon), remove: d.remove };
}

/** The app's icon finder. deps override defaults() (tests give fakes for every OS). */
function createAppIcons(deps = {}) {
  const d = { ...defaults(), ...deps };
  const P = d.platform === 'win32' ? path.win32 : path.posix; // the paths of the OS looked at
  const cache = new Map(); // key -> url | null, oldest first
  let cacheBytes = 0;
  const inFlight = new Map(); // key -> Promise

  /**
   * The search for one lookup, on `g`: d's helpers guarded by that lookup's deadline (guarded). Once it has passed,
   * no new scan, helper program or getFileIcon starts; cleanup (removing a temp file) still runs.
   */
  function makeSearch(g) {
    const text = async (f) => { try { return (await g.readFile(f)).toString('utf8'); } catch { return null; } };
    const list = async (dir) => { try { return await g.readdir(dir); } catch { return []; } };
    /** A path, resolved, that is a regular file within maxBytes (and not empty): its stat, else null. */
    async function regularFile(f, maxBytes = MAX_ICON_BYTES) {
      if (typeof f !== 'string' || !P.isAbsolute(f)) return null;
      const p = P.resolve(f);
      try { const st = await g.stat(p); return st.isFile() && st.size > 0 && st.size <= maxBytes ? p : null; } catch { return null; }
    }
    async function isDir(f) { try { return (await g.stat(P.resolve(f))).isDirectory(); } catch { return false; } }

    async function fromNative(file, size) {
      if (!g.getFileIcon) return null;
      try {
        const img = await g.getFileIcon(file, { size });
        if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return null;
        return img.toDataURL();
      } catch { return null; }
    }

    // ---- macOS
    async function macIcns(app) {
      const plist = await text(P.join(app, 'Contents', 'Info.plist'));
      const m = plist && /<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
      if (!m) return null;
      const name = m[1].endsWith('.icns') ? m[1] : `${m[1]}.icns`;
      const resources = P.join(app, 'Contents', 'Resources');
      const icns = P.resolve(resources, name);
      if (P.dirname(icns) !== resources) return null; // a name that leaves Resources/ is never read
      if (!(await regularFile(icns, 5_000_000))) return null;
      const out = g.tmpFile();
      try {
        await g.exec('/usr/bin/sips', ['-s', 'format', 'png', '-Z', String(ICON_PX), icns, '--out', out]);
        const png = await g.readFile(out);
        return isPng(png) ? `data:image/png;base64,${png.toString('base64')}` : null;
      } catch { return null; } finally { await g.remove(out); }
    }
    async function macBundle(id) {
      const found = (await g.exec('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == "${id}"`])).split('\n').map((l) => l.trim()).find((l) => l.endsWith('.app') && P.isAbsolute(l));
      if (found && (await isDir(found))) return P.resolve(found);
      for (const dir of ['/Applications', '/System/Applications', '/System/Applications/Utilities', P.join(d.home, 'Applications')]) {
        for (const name of await list(dir)) {
          if (!name.endsWith('.app')) continue;
          const plist = await text(P.join(dir, name, 'Contents', 'Info.plist'));
          const m = plist && /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
          if (m && m[1].toLowerCase() === id.toLowerCase()) return P.join(dir, name);
        }
      }
      return null;
    }

    // ---- Windows
    const exeFile = async (p) => (typeof p === 'string' && /\.exe$/i.test(p.trim()) ? regularFile(p.trim(), 500_000_000) : null);
    async function winExe(id) {
      if (!/\.exe$/i.test(id)) return null; // a package family name: no file to read an icon from here
      const base = id.replace(/\.exe$/i, '');
      const running = (await g.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Name '${base}' -ErrorAction SilentlyContinue | Select-Object -First 1).Path`])).trim();
      const fromProcess = await exeFile(running);
      if (fromProcess) return fromProcess;
      for (const hive of ['HKCU', 'HKLM']) {
        const out = await g.exec('reg.exe', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${id}`, '/ve']);
        const m = /REG_(?:EXPAND_)?SZ\s+"?([^"\r\n]+\.exe)"?/i.exec(out);
        const fromReg = m && (await exeFile(m[1]));
        if (fromReg) return fromReg;
      }
      return null;
    }

    // ---- Linux
    function xdgDirs() {
      const data = (d.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter((p) => p && P.isAbsolute(p));
      const home = d.env.XDG_DATA_HOME && P.isAbsolute(d.env.XDG_DATA_HOME) ? d.env.XDG_DATA_HOME : P.join(d.home, '.local', 'share');
      return [home, P.join(home, 'flatpak', 'exports', 'share'), '/var/lib/flatpak/exports/share', ...data, '/var/lib/snapd/desktop'];
    }
    async function desktopFile(id) {
      const want = id.toLowerCase();
      let byField = null;
      for (const root of xdgDirs()) {
        const dir = P.join(root, 'applications');
        for (const name of await list(dir)) {
          if (!name.endsWith('.desktop') || name.includes('/')) continue;
          const stem = name.slice(0, -'.desktop'.length).toLowerCase();
          if (stem === want) return P.join(dir, name);
          if (!byField) {
            const t = (await text(P.join(dir, name))) || '';
            const wm = /^StartupWMClass=(.+)$/m.exec(t), exec = /^Exec=(\S+)/m.exec(t);
            if ((wm && wm[1].trim().toLowerCase() === want) || (exec && P.basename(exec[1]).toLowerCase() === want)) byField = P.join(dir, name);
          }
        }
      }
      return byField;
    }
    async function themeIcon(icon) {
      if (P.isAbsolute(icon)) return /\.(png|svg)$/i.test(icon) ? regularFile(icon) : null;
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(icon)) return null; // a theme name, never a path
      const roots = [P.join(d.home, '.icons'), ...xdgDirs().map((r) => P.join(r, 'icons'))];
      for (const root of roots) {
        for (const size of THEME_SIZES) {
          for (const ext of size === 'scalable' ? ['.svg'] : ['.png', '.svg']) {
            const f = await regularFile(P.join(root, 'hicolor', size, 'apps', icon + ext));
            if (f) return f;
          }
        }
      }
      for (const ext of ['.png', '.svg']) { const f = await regularFile(P.join('/usr/share/pixmaps', icon + ext)); if (f) return f; }
      return null;
    }
    async function linuxIcon(id) {
      const desktop = await desktopFile(id);
      const t = desktop && (await text(desktop));
      const m = t && /^Icon=(.+)$/m.exec(t);
      const file = m && (await themeIcon(m[1].trim()));
      if (!file) return null;
      // The file itself: getFileIcon on a PNG gives the PNG type's icon, not the app's artwork.
      let bytes;
      try { bytes = await g.readFile(file); } catch { return null; }
      if (!bytes || !bytes.length) return null;
      if (/\.png$/i.test(file)) return isPng(bytes) ? `data:image/png;base64,${bytes.toString('base64')}` : null;
      const svg = bytes.toString('utf8');
      return isSvgDocument(svg) ? `data:image/svg+xml;base64,${bytes.toString('base64')}` : null;
    }

    async function lookup(id) {
      if (d.platform === 'darwin') { const app = await macBundle(id); return app ? macIcns(app) : null; }
      if (d.platform === 'win32') { const exe = await winExe(id); return exe ? fromNative(exe, 'large') : null; }
      if (d.platform === 'linux') return linuxIcon(id);
      return null;
    }
    return lookup;
  }


  /** One lookup within the deadline; null when it passes, fails or finds nothing. */
  function bounded(id) {
    const ctl = { expired: false };
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(() => { ctl.expired = true; resolve(null); }, d.lookupMs); });
    return Promise.race([makeSearch(guarded(d, ctl))(id).catch(() => null), deadline]).finally(() => clearTimeout(timer));
  }

  function remember(key, url) {
    const size = url ? url.length : 0;
    cache.set(key, url);
    cacheBytes += size;
    for (const [k, v] of cache) {
      if (cache.size <= CACHE_ENTRIES && cacheBytes <= CACHE_BYTES) break;
      cache.delete(k);
      cacheBytes -= v ? v.length : 0;
    }
  }

  /** The icon for an app id: a data: URL, or null. Never throws; one search per app at a time; cached. */
  function iconFor(id) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return Promise.resolve(null);
    const key = id.toLowerCase();
    if (cache.has(key)) { const url = cache.get(key); cache.delete(key); cache.set(key, url); return Promise.resolve(url); } // most recent last
    if (inFlight.has(key)) return inFlight.get(key);
    const job = bounded(id).then((url) => {
      const ok = typeof url === 'string' && url.startsWith('data:image/') && url.length <= MAX_DATA_URL ? url : null;
      remember(key, ok);
      return ok;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, job);
    return job;
  }

  return { iconFor, _cacheSize: () => ({ entries: cache.size, bytes: cacheBytes }) };
}

module.exports = { isPng, isSvgDocument, createAppIcons, SAFE_ID, MAX_DATA_URL, LOOKUP_MS, CACHE_ENTRIES, CACHE_BYTES };
