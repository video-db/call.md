'use strict';

/**
 * Where the person's own coding agents are installed (Codex, Claude Code), for every part of Call.md that runs one:
 * the ACP client (lib/acp.js) and the meetings job. An app opened from the Finder, the Dock or the Start menu doesn't
 * see a shell's PATH, so the usual install folders are looked in too. Never the copy inside the ChatGPT app, which
 * isn't documented for other apps. Nothing is run here: only names are looked up.
 */

const fs = require('fs');
const P = require('./paths');
const path = require('path');

// The folder for checks and browser sign-ins, or null when it isn't available.
async function checkFolder(env = process.env) {
  let timer;
  try {
    const home = P.userHome(env);
    if (!path.isAbsolute(home)) return null;
    const readable = fs.promises.access(home, fs.constants.R_OK | fs.constants.X_OK).then(() => home);
    return await Promise.race([readable, new Promise((resolve) => { timer = setTimeout(resolve, 15000, null); })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const PROGRAMS = Object.freeze({
  codex: Object.freeze({ name: 'Codex', bins: Object.freeze(['codex']), winBins: Object.freeze(['codex.exe', 'codex.cmd']) }),
  claude: Object.freeze({ name: 'Claude Code', bins: Object.freeze(['claude']), winBins: Object.freeze(['claude.exe', 'claude.cmd']) }),
});

/** nvm's Node versions' bin folders, newest first (an npm install there is per Node version). */
function nvmBins(home, { readdir = fs.readdirSync, env = process.env } = {}) {
  const root = (env && env.NVM_DIR) || path.join(home, '.nvm');
  let versions = [];
  try {
    versions = readdir(P.userPath(path.join(root, 'versions', 'node'), env)).filter((v) => /^v\d+\.\d+\.\d+$/.test(v));
  } catch {
    return [];
  }
  const key = (v) => v.slice(1).split('.').map(Number);
  versions.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  });
  return versions.map((v) => path.join(root, 'versions', 'node', v, 'bin'));
}

/**
 * The folders looked in, in order: the PATH first, then where installers put these programs on each system: the
 * official installer, Homebrew, npm (global, nvm, Volta), bun and pnpm.
 */
function searchFolders({ platform = process.platform, env = process.env, home = P.userHome(env), readdir = fs.readdirSync } = {}) {
  const fromPath = String((env && env.PATH) || '').split(platform === 'win32' ? ';' : path.delimiter).filter(Boolean);
  if (platform === 'win32') {
    const appData = env && env.APPDATA;
    const local = env && env.LOCALAPPDATA;
    return [...fromPath, appData && path.join(appData, 'npm'), local && path.join(local, 'Programs', 'codex'), local && path.join(local, 'pnpm'), path.join(home, '.bun', 'bin'), path.join(home, '.local', 'bin')].filter(Boolean);
  }
  const pnpm = (env && env.PNPM_HOME) || path.join(home, platform === 'darwin' ? path.join('Library', 'pnpm') : path.join('.local', 'share', 'pnpm'));
  return [...fromPath, path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', path.join(home, '.npm-global', 'bin'), ...nvmBins(home, { readdir, env }), path.join(home, '.volta', 'bin'), path.join(home, '.bun', 'bin'), pnpm];
}

/**
 * Windows: npm installs Codex as codex.cmd, a script that starts Node, which starts the real codex.exe. A .cmd can't be
 * started without a shell, and a multi-line prompt can't go through one, so Call.md runs that codex.exe itself: where
 * @openai/codex's launcher (bin/codex.js) finds it, in its platform package's vendor/<target>/bin. Null if it isn't there.
 */
function npmCodexExe(cmdFile, { arch = process.arch, exists = fs.existsSync, env = process.env } = {}) {
  const dir = path.dirname(cmdFile);
  const [pkg, triple] = arch === 'arm64' ? ['codex-win32-arm64', 'aarch64-pc-windows-msvc'] : ['codex-win32-x64', 'x86_64-pc-windows-msvc'];
  const codex = path.join(dir, 'node_modules', '@openai', 'codex');
  const vendors = [path.join(codex, 'node_modules', '@openai', pkg, 'vendor'), path.join(dir, 'node_modules', '@openai', pkg, 'vendor'), path.join(codex, 'vendor')];
  for (const vendor of vendors) {
    for (const sub of ['bin', 'codex']) {
      const file = path.join(vendor, triple, sub, 'codex.exe');
      try {
        if (exists === fs.existsSync) P.userPath(file, env);
        if (exists(file)) return file;
      } catch {
        // unreadable: the next
      }
    }
  }
  return null;
}

/**
 * The program's path, or null. id: 'codex' or 'claude'. On Windows, an npm codex.cmd is resolved to its codex.exe;
 * one that can't be is passed over.
 */
function probeProgram(id, { platform = process.platform, env = process.env, home = P.userHome(env), exists = fs.existsSync, arch = process.arch, readdir = fs.readdirSync } = {}) {
  const p = PROGRAMS[id];
  if (!p) return null;
  // Development and the app checks only: CALL_MD_AGENT_PROGRAMS=codex,claude (or empty, for none) limits what is
  // looked for, so a check can stand for a computer with nothing installed.
  if (env && env.CALL_MD_DEV === '1' && typeof env.CALL_MD_AGENT_PROGRAMS === 'string' && !env.CALL_MD_AGENT_PROGRAMS.split(',').map((x) => x.trim()).includes(id)) return null;
  for (const dir of searchFolders({ platform, home, env, readdir })) {
    if (/ChatGPT\.app/i.test(dir)) continue;
    for (const name of platform === 'win32' ? p.winBins : p.bins) {
      const file = path.join(dir, name);
      try {
        if (exists === fs.existsSync) P.userPath(file, env);
        if (!exists(file)) continue;
        if (platform === 'win32' && id === 'codex' && /\.cmd$/i.test(file)) {
          const exe = npmCodexExe(file, { arch, exists, env });
          if (exe) return exe;
          continue;
        }
        return file;
      } catch {
        // unreadable: the next
      }
    }
  }
  return null;
}

// Several Settings cards ask about the same programs. Share the last result only
// while building that synchronous model. Launches and explicit checks still probe.
let snapshot = null;
function findProgram(id, options) {
  if (snapshot && snapshot.has(id)) return snapshot.get(id);
  return probeProgram(id, options);
}

function programCache({ probe = probeProgram, defer = setImmediate } = {}) {
  let paths = null, pending = false;
  const read = () => new Map(Object.keys(PROGRAMS).map(id => [id, probe(id)]));
  function refresh(changed) {
    if (pending) return;
    pending = true;
    defer(() => {
      pending = false;
      const before = paths;
      paths = read();
      if (before && [...paths].some(([id, file]) => before.get(id) !== file)) changed();
    });
  }
  function use(build) {
    const previous = snapshot;
    snapshot = paths ||= read();
    try { return build(); } finally { snapshot = previous; }
  }
  return { refresh, use };
}

module.exports = { checkFolder, programCache, PROGRAMS, searchFolders, findProgram, npmCodexExe, nvmBins };
