'use strict';

/**
 * Where everything lives. Recorded meetings are in a folder of their own in
 * the home folder, so they are easy to find and survive an uninstall; the
 * recorder's own files stay in the plugin's data folder. Tests use temporary folders only.
 *
 *   ~/Call.md/ (%USERPROFILE%\Call.md on Windows; see meetingsRoot)
 *     index.md        every meeting, newest first (Call.md format)
 *     <meeting id>/   for example 2026-10-30-1030-design-review/
 *       events.jsonl  final transcript lines, nudges, alerts, lifecycle
 *       info.json     session, stream and export ids
 *       transcript.md readable transcript (Call.md format)
 *       summary.md, summary.json  automatic summary and its transcript references
 *       actions.json  the action items ticked on the call's page
 *       metrics.md    talk ratio, pace, questions
 *       coach-review.md, coach.json   the call review
 *
 *   <data>/ (the plugin's data folder)
 *     recorder.json   how the CLI reaches the running recorder (port, token)
 *     state.json      live status snapshot, readable without the recorder
 *     current.json    the meeting being recorded, or {} when idle
 *     upcoming.json   meetings from the calendar, written by the model
 *     settings.json   hotkeys, language, reminder lead time, coaching
 *     auth.enc        sign-in tokens, encrypted (lib/credentials.js): on macOS and Linux with Call.md's own key
 *                     in credentials.key, on Windows by Windows for this account. The keychain is never asked.
 *     calendar.enc    an earlier build's Google Calendar connection: removed at launch (main.js dropGoogleCalendar)
 *     credentials.key macOS and Linux: the key auth.enc is encrypted with, readable only by this account.
 *                     Made at the first sign-in; signing out leaves it
 *     runtimes/<key>/ the recorder's pinned npm dependencies, one folder per package-lock.json
 *     logs/           recorder.log
 *
 * The standalone app (Call.md.app from Call.md's own installer, with the recorder inside it) keeps
 * the same files in one folder per user instead of a plugin's data folder: see standaloneDataDir.
 * The plugin uses that folder too once the app is installed, so both see the same recorder.
 */

const fs = require('fs');
const { hash } = require('node:crypto');
const os = require('os');
const path = require('path');

const PLUGIN_NAME = 'call-md';
const MEETINGS_FOLDER = 'Call.md'; // in the home folder
const MEETINGS_ENV = 'CALL_MD_MEETINGS_DIR'; // tests and development: meetings go here instead

const STANDALONE_FOLDER = 'Call.md'; // in the user's application data folder
const STANDALONE_ENV = 'CALL_MD_STANDALONE_DATA'; // tests and development: the standalone app's data goes here instead

// A stdin fixture can have --test-name-pattern without NODE_TEST_CONTEXT.
// A caller passing a reduced environment must not turn off the process guard.
function isTestRun(env = process.env) {
  // App arguments can contain literal titles such as "--test".
  return Boolean(process.env.NODE_TEST_CONTEXT || env?.NODE_TEST_CONTEXT ||
    process.execArgv.some((arg) => /^--test(?:$|[-=])/.test(arg)));
}

function assertTempDir(dir, temp = fs.realpathSync(os.tmpdir())) {
  // Normalising a raw path containing link/.. can change which file an OS operation reaches.
  if (dir.split(path.sep).includes('..')) throw new Error('Cannot verify test path with parent traversal under os.tmpdir(): ' + dir);
  const relative = path.relative(temp, realFolder(dir, true));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Refusing to use a test folder outside os.tmpdir(): ' + dir);
  }
}

const testFolders = new Map();
function testDir(kind, override) {
  const prefix = path.join(os.tmpdir(), 'callmd-test-' + kind + '-');
  if (!override && !testFolders.has(prefix)) {
    const temp = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(prefix);
    testFolders.set(prefix, dir);
    // Some tools import these defaults before the test harness sets up its own tree.
    process.once('exit', () => {
      // TMPDIR may have changed. Check against the original root before deleting.
      try {
        assertTempDir(dir, temp);
      } catch {
        return;
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
  }
  const dir = override ? path.resolve(override) : testFolders.get(prefix);
  assertTempDir(dir);
  return dir;
}

/** Only developers and tests may redirect meetings. */
function meetingsRoot(env = process.env) {
  const set = typeof env?.[MEETINGS_ENV] === 'string' ? env[MEETINGS_ENV].trim() : '';
  if (isTestRun(env)) return testDir('meetings', set);
  if (set && env.CALL_MD_DEV === '1') return path.resolve(set);
  return path.join(userHome(env), MEETINGS_FOLDER);
}

/**
 * The data folder of the standalone app: one per user, the same whoever asks (the app's starter,
 * the CLI, the session hook, the tools). ~/Library/Application Support/Call.md on macOS,
 * %LOCALAPPDATA%\Call.md on Windows, and the XDG data folder elsewhere (development only).
 *
 * CALL_MD_STANDALONE_DATA moves it, only together with CALL_MD_DEV=1 or inside a test run: a
 * project's settings must not move it. A test run that did not set it gets a folder in the temp
 * folder, so no test ever writes to the real one.
 */
function standaloneDataDir(env = process.env, { platform = process.platform, home = userHome(env) } = {}) {
  const set = typeof env?.[STANDALONE_ENV] === 'string' ? env[STANDALONE_ENV].trim() : '';
  if (isTestRun(env)) return testDir('standalone', set);
  if (set && env.CALL_MD_DEV === '1') return path.resolve(set);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', STANDALONE_FOLDER);
  if (platform === 'win32') {
    const local = env && typeof env.LOCALAPPDATA === 'string' && path.win32.isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(local, STANDALONE_FOLDER);
  }
  const xdg = env && typeof env.XDG_DATA_HOME === 'string' && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  return path.join(xdg, STANDALONE_FOLDER);
}

/**
 * A folder's real path, with links resolved, also before it exists: the real path of its nearest
 * existing parent, joined with the rest. ~/.claude reached through a link (dotfiles) and the same
 * folder spelled directly are then one folder, spelled one way.
 */
function realFolder(dir, strict = false) {
  const rest = [];
  let cur = path.resolve(dir);
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch (error) {
      if (strict && error.code !== 'ENOTDIR') {
        // A file in the way is checked on the next iteration. Reject dangling links.
        if (error.code !== 'ENOENT' || fs.lstatSync(cur, { throwIfNoEntry: false })) {
          throw new Error('Cannot verify test folder under os.tmpdir(): ' + dir, { cause: error });
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(dir);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

// Public profile identity. Both the config writer and the desktop child use
// the real directory, so an app update never changes its destination.
function profileId(dir) {
  return require('node:crypto').createHash('sha256').update(dir).digest('hex');
}

/** Resolve the data root from --data-dir=, CLAUDE_PLUGIN_DATA or CALL_MD_DATA, as its real path (see realFolder). */
function resolveDataDir(argv = process.argv, env = process.env) {
  const flag = argv.find((a) => a.startsWith('--data-dir='));
  const dir = flag ? flag.slice('--data-dir='.length) : env.CLAUDE_PLUGIN_DATA || env.CALL_MD_DATA;
  if (isTestRun(env)) return realFolder(testDir('data', dir));
  if (flag || dir) return realFolder(dir);
  return realFolder(findInstalledDataDir(env) || path.join(userHome(env), '.claude', 'plugins', 'data', PLUGIN_NAME));
}

// Resolve filesystem defaults here, including when a caller supplies a reduced environment.
function userHome(env = process.env) {
  return isTestRun(env) ? testDir('home') : os.homedir();
}

function userPath(dir, env = process.env) {
  if (isTestRun(env)) assertTempDir(dir);
  return dir;
}

/** Claude Code's own folder: CLAUDE_CONFIG_DIR when set, else .claude in the home folder (on Windows %USERPROFILE%\.claude). */
function claudeConfigDir(env = process.env, home = userHome(env)) {
  const set = env && typeof env.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  return userPath(set ? path.resolve(set) : path.join(home, '.claude'), env);
}

/**
 * Claude names plugin data folders after the plugin and its marketplace
 * (for example call-md-videodb). When no variable is set, pick the newest
 * folder that starts with the plugin name.
 */
function findInstalledDataDir(env = process.env) {
  if (isTestRun(env)) return null;
  const base = path.join(claudeConfigDir(env), 'plugins', 'data');
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((e) => e.isDirectory() && (e.name === PLUGIN_NAME || e.name.startsWith(`${PLUGIN_NAME}-`) || e.name.startsWith(`${PLUGIN_NAME}@`)))
    .map((e) => {
      const dir = path.join(base, e.name);
      let mtime = 0;
      for (const marker of ['recorder.json', 'state.json', 'settings.json']) {
        try {
          mtime = Math.max(mtime, fs.statSync(path.join(dir, marker)).mtimeMs);
        } catch {
          // marker missing
        }
      }
      return { dir, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return candidates.length ? candidates[0].dir : null;
}

function layout(dataDir) {
  userPath(dataDir);
  const meetings = meetingsRoot();
  const dataPath = (...parts) => userPath(path.join(dataDir, ...parts));
  return {
    root: dataDir,
    recorderJson: dataPath('recorder.json'),
    state: dataPath('state.json'),
    current: dataPath('current.json'),
    upcoming: dataPath('upcoming.json'),
    settings: dataPath('settings.json'),
    auth: dataPath('auth.enc'),
    calendar: dataPath('calendar.enc'),
    credentialsKey: dataPath('credentials.key'),
    runtime: dataPath('runtime'),
    logs: dataPath('logs'),
    log: dataPath('logs', 'recorder.log'),
    meetings,
    index: userPath(path.join(meetings, 'index.md')),
  };
}

/** "Weekly Design Review!" -> "weekly-design-review" (Call.md sanitizeFilename, kept short). */
function slugify(title) {
  const slug = String(title || 'meeting')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[/\\?%*:|"<>.,;!@#$^&()[\]{}'`~+=]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 60)
    .replace(/-$/g, '');
  return slug || 'meeting';
}

/**
 * Text reduced to lowercase words joined by "-", without accents or
 * punctuation, so "Réunion: Q4's plan" and the id "...-reunion-q4-s-plan"
 * compare equal. Used only to match what someone typed against meetings.
 */
function matchKey(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

const pad = (n) => String(n).padStart(2, '0');

/** Meeting ids look like 2026-10-30-1030-design-review. */
function newMeetingId(title, date = new Date(), exists = () => false) {
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  const base = `${stamp}-${slugify(title)}`;
  if (!exists(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

const ID_PATTERN = /^(\d{4})-(\d{2})-(\d{2})-(\d{4}-.+)$/;

function isMeetingId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id) && !id.includes('..') && !/[\\/]/.test(id);
}

/**
 * 2026-10-30-1030-design-review -> ~/Call.md/2026-10-30-1030-design-review.
 * dataDir is not used any more (meetings left the data folder); callers keep passing it.
 */
function meetingDir(dataDir, meetingId) {
  if (!isMeetingId(meetingId)) throw new Error(`Not a meeting id: ${meetingId}`);
  return userPath(path.join(meetingsRoot(), meetingId));
}

// The old deletions/ records do not bind a capture's files or assets.
// Never admit them as tombstone checkpoints, even for a matching id.
function deletionDir(dataDir) {
  return userPath(path.join(dataDir, 'deletions-v2'));
}

function deletionFile(dataDir, id) {
  return path.join(deletionDir(dataDir), hash('sha256', id) + '.json');
}

function deletionFolder(id) {
  return userPath(path.join(meetingsRoot(), '.deleting-' + hash('sha256', id)));
}

/** Path of a meeting folder relative to the meetings folder, where index.md is (for its links). */
function meetingRelPath(meetingId) {
  if (!isMeetingId(meetingId)) throw new Error(`Not a meeting id: ${meetingId}`);
  return meetingId;
}

// A named pipe can hang the main process even on the very first read.
// Do not follow links or block if the file changes between lstat and open.
const callReadFlags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
function readCallFile(file, encoding = 'utf8') {
  if (!fs.lstatSync(userPath(file)).isFile()) throw new Error('Invalid call file');
  return fs.readFileSync(file, { encoding, flag: callReadFlags });
}

/** A meeting's info.json, or null. */
function readInfo(dataDir, meetingId) {
  try {
    return JSON.parse(readCallFile(path.join(meetingDir(dataDir, meetingId), 'info.json')));
  } catch {
    return null;
  }
}

// started_at never changes once a meeting has one, so the long-running recorder reads each info.json once.
const startCache = new Map();

/**
 * When a meeting started, in epoch ms: info.json started_at, or else the
 * local time in its id. Ids carry the local clock, so ids alone sort a
 * Bengaluru morning after a San Francisco evening that came later.
 */
function startedAtOf(dataDir, meetingId) {
  const file = meetingDir(dataDir, meetingId);
  if (startCache.has(file)) return startCache.get(file);
  const info = readInfo(dataDir, meetingId);
  const at = Date.parse(info && info.started_at);
  if (Number.isFinite(at)) {
    startCache.set(file, at);
    return at;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})/.exec(meetingId);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime() : 0;
}

const subdirs = (p) => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};

/** Every meeting folder in the meetings folder (~/Call.md), newest first by when it started. */
function listMeetingIds(dataDir) {
  const ids = subdirs(meetingsRoot()).filter(isMeetingId);
  return ids
    .map((id) => ({ id, at: startedAtOf(dataDir, id) }))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((e) => e.id);
}

/**
 * The meeting someone means, or null: an exact id, "latest" or "last", or
 * words from its title ("design review", "Réunion", "Q4's plan"). Words are
 * compared without case, accents or punctuation against the id and the
 * info.json title. A whole-word phrase match beats a partial one, which
 * beats a match of every word in any order; within each, the newest wins.
 */
function findMeetingId(dataDir, query) {
  const ids = listMeetingIds(dataDir);
  const raw = String(query == null ? '' : query).trim();
  if (!raw || /^(latest|last)$/i.test(raw)) return ids[0] || null;
  if (isMeetingId(raw) && ids.includes(raw)) return raw;
  const want = matchKey(raw);
  if (!want) return null;
  const words = want.split('-');
  const keys = ids.map((id) => {
    const info = readInfo(dataDir, id);
    return { id, keys: [matchKey(id), matchKey(info && info.title)].filter(Boolean) };
  });
  const tiers = [
    (k) => `-${k}-`.includes(`-${want}-`),
    (k) => k.includes(want),
    (k) => words.every((w) => k.includes(w)),
  ];
  for (const fits of tiers) {
    const hit = keys.find((e) => e.keys.some(fits));
    if (hit) return hit.id;
  }
  return null;
}

/** The newest meetings with their titles, for "did you mean" lists. */
function recentMeetings(dataDir, n = 5) {
  return listMeetingIds(dataDir)
    .slice(0, Math.max(0, n))
    .map((id) => {
      const info = readInfo(dataDir, id) || {};
      return { id, title: typeof info.title === 'string' ? info.title : null, started_at: info.started_at || null };
    });
}

module.exports = {
  PLUGIN_NAME,
  isTestRun,
  userHome,
  userPath,
  assertTempDir,
  claudeConfigDir,
  MEETINGS_FOLDER,
  MEETINGS_ENV,
  meetingsRoot,
  STANDALONE_ENV,
  standaloneDataDir,
  realFolder,
  profileId,
  resolveDataDir,
  findInstalledDataDir,
  layout,
  slugify,
  matchKey,
  newMeetingId,
  isMeetingId,
  meetingDir,
  callReadFlags,
  readCallFile,
  deletionDir,
  deletionFile,
  deletionFolder,
  meetingRelPath,
  listMeetingIds,
  findMeetingId,
  recentMeetings,
};
