'use strict';

/**
 * The switches of this release, from release.json. The recorder, the
 * installer, the command line and the tools all read them from here.
 *
 *   window_recording  Whether Call.md records a window. Off: audio only, and
 *                     nothing is said about windows anywhere.
 *   capture           The capture program to install instead of the one the
 *                     videodb package names, or null:
 *                     { "version": "1.2.3-window.1",
 *                       "checksums": { "darwin-arm64": "<sha256>", "darwin-x64": "<sha256>" } }
 *                     It replaces the package's own only on the platforms it
 *                     lists, and comes from the same download address. The
 *                     checksum is checked before anything is unpacked.
 *   disk              The optional disk addon: its version, build recipe and the SHA-256 of its
 *                     four builds. Read and checked by disk-native.js.
 *   servers           Which VideoDB servers this build talks to: null for the
 *                     real ones, or "dev" for a copy the team runs against
 *                     VideoDB's development servers. Only these two exist: the
 *                     file can never name an address of its own. The real
 *                     servers are the only ones written in the code. The
 *                     development ones are read from a servers file, and only
 *                     in a development run (CALL_MD_DEV=1): see servers() below.
 *                     A "dev" copy must never be published.
 *   oauth_client_ids  The client ID VideoDB issued for "Sign in with VideoDB" on the real
 *                     servers: { "production": "vdba_..." }, or null. Another set of servers
 *                     brings its own in its servers file.
 *   sign_in           How people sign in: "console" (they sign in to their
 *                     VideoDB account at console.videodb.io and hand Call.md
 *                     the API key from there, so recordings go to that
 *                     account) or "browser" (Sign in with VideoDB: the console's
 *                     sign-in page hands the key back by itself). Anything
 *                     else is "console".
 */

const fs = require('fs');
const { userPath, isTestRun } = require('./paths');
const path = require('path');
const { diskPin } = require('./disk-native');

const RELEASE = require('./release.json');

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'];

const WINDOW_RECORDING = RELEASE.window_recording === true;

/**
 * The VideoDB servers a build talks to. api: where recordings go. console:
 * where people get an API key and add credits. connector: the address an
 * assistant connects to for VideoDB (its MCP server). player: where a
 * recording plays, which is the only site a call's page may embed. pages:
 * where a shared call page is published (it opens at console/artifact/<id>). claude and
 * chatgpt: the pages where a person adds VideoDB to that assistant, which is
 * how they work with their recordings there. Call.md has no plugin or
 * connector of its own: it points to VideoDB's.
 *
 * The real servers are the only set written here. Any other set comes from a
 * servers file (serverSet below), in a development run only.
 */
const SERVER_SETS = Object.freeze({
  production: Object.freeze({
    name: 'production',
    api: 'https://api.videodb.io',
    console: 'https://console.videodb.io',
    connector: 'https://mcp.videodb.io/mcp',
    player: 'https://player.videodb.io',
    pages: 'https://api2.director.videodb.io',
    claude: 'https://claude.ai/directory/videodb',
    chatgpt: 'https://chatgpt.com/plugins/videodb',
    mcpDocs: 'https://videodb.io/agents', // how to connect Claude, ChatGPT and other AI apps to VideoDB
  }),
});

/** A servers file for CALL_MD_SERVERS=dev: the path of a JSON file with name, api, connector, player and optional console, pages and oauth_client_id. */
const SERVERS_FILE_ENV = 'CALL_MD_SERVERS_FILE';
/** Where the VideoDB team keeps its own servers file. That folder is not part of the public copy of the repository. */
const TEAM_SERVERS_FILE = path.join(__dirname, '..', '..', 'docs', 'internal', 'dev-servers.json');
const CLIENT_ID = /^vdba_[A-Za-z0-9_-]{4,200}$/;

/** An error about which servers to use. The app stops at start with its message (main.js). */
function serversError(message) {
  return Object.assign(new Error(message), { code: 'CALL_MD_SERVERS' });
}

/**
 * A set of servers from what a servers file holds, or an error that says what is wrong with it:
 *   { "name": "dev", "api": "https://…", "console": "https://…", "connector": "https://…/mcp",
 *     "player": "https://…", "pages": "https://…", "oauth_client_id": "vdba_…" }
 * Sharing a page needs both "pages" and "console". Leave either out to turn it off.
 * Every address is https. The name is the file's own and never "production". The pages that add
 * VideoDB to Claude and ChatGPT, and the page with the MCP server's setup steps, reach the real
 * servers only, so a set from a file has none whatever the file says.
 */
function serverSet(value, from = 'the servers file') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw serversError(`${from} is not a JSON object with name, api, connector and player`);
  const name = value.name;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(name) || name === 'production') throw serversError(`${from}: "name" is a short lower-case name of its own, never "production"`);
  const address = (key, { origin = true } = {}) => {
    let url = null;
    try {
      url = new URL(value[key]);
    } catch {
      // not an address: said below
    }
    if (typeof value[key] !== 'string' || !url || url.protocol !== 'https:' || url.username || url.password) throw serversError(`${from}: "${key}" must be an https address`);
    return origin ? url.origin : url.toString();
  };
  const id = value.oauth_client_id;
  if (id !== undefined && id !== null && (typeof id !== 'string' || !CLIENT_ID.test(id))) throw serversError(`${from}: "oauth_client_id" is a vdba_ client ID, or left out`);
  return Object.freeze({
    name,
    api: address('api'),
    console: value.console == null ? null : address('console'),
    connector: address('connector', { origin: false }),
    player: address('player'),
    pages: value.pages == null ? null : address('pages'),
    claude: null,
    chatgpt: null,
    mcpDocs: null, // that page names the real server's address, which this set does not use
    oauthClientId: id || null,
  });
}

/**
 * The development set of servers, read from a servers file: the one CALL_MD_SERVERS_FILE names, or
 * else the VideoDB team's own where that folder exists. With neither, or with a file that cannot be
 * used, this throws and says what to set: a run that asked for the development servers never goes
 * on to the real ones by itself.
 */
function serversFromFile(env = process.env, { teamFile = isTestRun(env) ? null : TEAM_SERVERS_FILE } = {}) {
  const named = typeof env[SERVERS_FILE_ENV] === 'string' && env[SERVERS_FILE_ENV].trim() ? path.resolve(env[SERVERS_FILE_ENV].trim()) : null;
  const file = named || (teamFile && fs.existsSync(userPath(teamFile, env)) ? teamFile : null);
  if (!file) {
    throw serversError(
      `the development servers were asked for, and their addresses are not part of this copy of Call.md. Set ${SERVERS_FILE_ENV} to a servers file (JSON with name, api, connector and player), or leave CALL_MD_SERVERS unset to use the production servers.`
    );
  }
  const from = named ? `${SERVERS_FILE_ENV} (${file})` : file;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(userPath(file, env), 'utf8'));
  } catch (e) {
    throw serversError(`${from} could not be read as JSON: ${e.code === 'ENOENT' ? 'there is no such file' : e.message}`);
  }
  return serverSet(value, from);
}

/**
 * Development only (CALL_MD_DEV=1): CALL_MD_SERVERS=production or dev runs this copy against those
 * servers whatever the file says, to try a release's servers before switching the file. A build
 * never reads it without CALL_MD_DEV=1.
 */
function devServers(env = process.env) {
  if (env.CALL_MD_DEV !== '1') return undefined;
  if (env.CALL_MD_SERVERS === 'production') return null;
  if (env.CALL_MD_SERVERS === 'dev') return 'dev';
  return undefined;
}

/**
 * The servers this build talks to: the real ones, unless release.json says exactly "dev" or a
 * development run asks for them (devServers above). Anything else in release.json is the real
 * servers. The development set is never part of a build: it is read from a servers file, and only
 * with CALL_MD_DEV=1, so a release can never be pointed at a file. Without CALL_MD_DEV=1, or
 * without a file, asking for it is an error rather than a quiet start on the real servers.
 */
function servers(release = RELEASE, env = process.env, files = {}) {
  const asked = devServers(env);
  const which = asked !== undefined ? asked : release && release.servers === 'dev' ? 'dev' : null;
  if (which !== 'dev') return SERVER_SETS.production;
  if (env.CALL_MD_DEV !== '1') {
    throw serversError(`release.json asks for the development servers ("servers": "dev"), which only a development run can use: start with CALL_MD_DEV=1 and ${SERVERS_FILE_ENV}=<a servers file>, or set "servers" to null for the production servers.`);
  }
  return serversFromFile(env, files);
}

/**
 * This copy's servers, settled the first time something asks for them (SERVERS below), so the
 * tools that only read the other switches never stop over a servers file they do not use.
 */
let active = null;
function activeServers() {
  if (!active) active = servers();
  return active;
}

/**
 * The client ID VideoDB issued Call.md for "Sign in with VideoDB" on a set of servers ("vdba_..."),
 * or null: one per environment, each working only on its own servers. The real servers' is in
 * release.json (oauth_client_ids.production); another set brings its own in its servers file.
 */
function oauthClientId(release = RELEASE, set = activeServers()) {
  if (set !== SERVER_SETS.production) return set && typeof set.oauthClientId === 'string' && CLIENT_ID.test(set.oauthClientId) ? set.oauthClientId : null;
  const ids = release && release.oauth_client_ids;
  const id = ids && typeof ids === 'object' ? ids.production : null;
  return typeof id === 'string' && CLIENT_ID.test(id) ? id : null;
}

/** How people sign in in this build: 'browser' only when the file says exactly that, otherwise 'console'. */
function signInMode(release = RELEASE) {
  return release && release.sign_in === 'browser' ? 'browser' : 'console';
}

const SIGN_IN = signInMode();

/**
 * The pinned capture program, or null: { version, checksums }. A pin that is
 * not exactly a version and sha256 checksums for known platforms is no pin,
 * so a typing mistake can never point the installer somewhere else.
 */
function capturePin(release = RELEASE) {
  const pin = release && release.capture;
  if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return null;
  if (typeof pin.version !== 'string' || !VERSION.test(pin.version)) return null;
  const sums = pin.checksums;
  if (!sums || typeof sums !== 'object' || Array.isArray(sums)) return null;
  const entries = Object.entries(sums);
  if (!entries.length || !entries.every(([key, sum]) => PLATFORMS.includes(key) && typeof sum === 'string' && SHA256.test(sum))) return null;
  return { version: pin.version, checksums: Object.fromEntries(entries) };
}

/** The pin's { version, checksum } for one platform, or null when the pin does not list it. */
function pinFor(pin, platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  return pin && pin.checksums[key] ? { key, version: pin.version, checksum: pin.checksums[key] } : null;
}

/**
 * The capture settings to install with on this computer: the videodb
 * package's own (its binaryConfig), with the pin's version and checksum in
 * place for this platform when the pin lists it.
 */
function captureConfig(packageConfig, { pin = capturePin(), platform = process.platform, arch = process.arch } = {}) {
  const mine = pinFor(pin, platform, arch);
  if (!mine || !packageConfig || typeof packageConfig !== 'object') return packageConfig;
  const out = { ...packageConfig, version: mine.version, checksums: { ...(packageConfig.checksums || {}), [mine.key]: mine.checksum } };
  // A package that names a version per platform: ours wins for this one.
  if (packageConfig.platformVersions && typeof packageConfig.platformVersions === 'object') out.platformVersions = { ...packageConfig.platformVersions, [mine.key]: mine.version };
  return out;
}

/** The version of the capture program this computer gets: the pin's, or the package's own. */
function captureVersion(packageConfig, { pin = capturePin(), platform = process.platform, arch = process.arch } = {}) {
  const mine = pinFor(pin, platform, arch);
  if (mine) return mine.version;
  const c = packageConfig && typeof packageConfig === 'object' ? packageConfig : {};
  const key = `${platform}-${arch}`;
  return (c.platformVersions && c.platformVersions[key]) || c.version || 'unknown';
}

/**
 * What a pinned capture program adds to a runtime's identity, or '': a
 * runtime installed with another capture program is another runtime. The
 * app's starter (boot/boot.js) builds the same text on its own.
 */
function captureIdentity({ pin = capturePin(), platform = process.platform, arch = process.arch } = {}) {
  const mine = pinFor(pin, platform, arch);
  return mine ? `\ncapture ${mine.version} ${mine.checksum}` : '';
}

/**
 * What the pinned disk addon adds to a runtime's identity, or ''. The pin alone: a damaged or missing file
 * is still the same runtime. Every build for the platform, so an Intel Node and the Apple silicon Electron it
 * installs agree on the runtime. boot/boot.js builds the same text on its own.
 */
function diskIdentity({ release = RELEASE, platform = process.platform } = {}) {
  const pin = diskPin(release);
  const sums = pin ? PLATFORMS.filter((key) => key.startsWith(`${platform}-`)).map((key) => pin.targets[key].sha256).filter(Boolean) : [];
  return sums.length ? `\ndisk ${pin.version} ${sums.join(' ')}` : '';
}

module.exports = { devServers, RELEASE, WINDOW_RECORDING, PLATFORMS, SERVER_SETS, SERVERS_FILE_ENV, SIGN_IN, servers, serverSet, serversFromFile, signInMode, oauthClientId, capturePin, pinFor, captureConfig, captureVersion, captureIdentity, diskIdentity };
// SERVERS: the servers this copy runs against. OAUTH_CLIENT_ID: its client ID for Sign in with VideoDB.
Object.defineProperties(module.exports, {
  SERVERS: { enumerable: true, get: activeServers },
  OAUTH_CLIENT_ID: { enumerable: true, get: () => oauthClientId(RELEASE, activeServers()) },
});
