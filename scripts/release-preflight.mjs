#!/usr/bin/env node
// Checks that this checkout is fit to build a Call.md release from, before any build starts.
// Read-only: it fetches origin and the live feed, and changes nothing.
//
//   npm ci --prefix tools/ui-states --ignore-scripts
//   node scripts/release-preflight.mjs
import { releaseHead, checkUiStates } from './check-ui-states.mjs';
import { STEPPING_STONES } from './lib/stepping-stones.mjs';
import { SIGNING_HOME, SIGNING_NAME, NOTARY_PROFILE, signingIdentity } from './lib/signing.mjs';
import { validServerUrl } from '../recorder/lib/analytics.js';
import { readAnalyticsKey } from './lib/analytics-key.mjs';
import { compareVersions } from './lib/common.mjs';
import { readRelease, versionProblems } from './lib/release-version.mjs';
export { changelogTop, versionProblems } from './lib/release-version.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { diskPin } = require('../recorder/lib/disk-native.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export { SIGNING_HOME, compareVersions };
/** Every platform's feed: once a platform is published, every later version must carry it, or its copies lose their updates. */
/** The first version whose updater reads call.md. */
export const FIRST_ON_CALL_MD = '2.0.4';
export const FEEDS = { mac: 'latest-mac.json', win: 'latest-win.json', linux: 'latest-linux.json' };

export function releaseConfigProblems(release) {
  const problems = [];
  if (release.servers !== null) problems.push(`release.json "servers" is ${JSON.stringify(release.servers)}; a release uses production (null)`);
  if (release.sign_in !== 'browser') problems.push(`release.json "sign_in" is ${JSON.stringify(release.sign_in)}; a release uses "browser"`);
  if (!release.oauth_client_ids?.production) problems.push('release.json has no production OAuth client ID');
  for (const platform of ['win32-x64', 'linux-x64']) {
    if (!release.capture?.checksums?.[platform]) problems.push(`release.json pins no capture checksum for ${platform}`);
  }
  const disk = diskPin(release);
  if (!disk) problems.push('release.json has no usable "disk" entry');
  for (const [target, { sha256 }] of Object.entries(disk?.targets || {})) if (!sha256) problems.push(`release.json pins no disk addon for ${target}`);
  return problems;
}

// Asks Apple with the stored credentials. Nothing is submitted.
export function notaryProfileProblem(run = execFileSync) {
  try {
    run('/usr/bin/xcrun', ['notarytool', 'history', '--keychain-profile', NOTARY_PROFILE], { stdio: 'ignore' });
    return null;
  } catch {
    return 'The notary profile could not be read. It may still be present. Have the owner unlock the Mac and retry while their session is active.';
  }
}

export function checkReleaseSource(version, { cwd = ROOT } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  if (git('rev-parse', '--show-prefix')) throw Error('Build from the repository root');
  const dirty = git('status', '--porcelain', '--untracked-files=normal');
  if (dirty) throw Error(`uncommitted changes:\n${dirty}`);
  const expected = releaseHead(git, version, true);
  const head = git('rev-parse', 'HEAD');
  const source = `origin/release/${version} ${expected}`;
  if (head !== expected) throw Error(`HEAD ${head} must match ${source}`);
  return `at ${source}`;
}

async function fetchText(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

async function main() {
  if (process.argv.length > 2) {
    console.error('Usage: node scripts/release-preflight.mjs');
    process.exitCode = 1;
    return;
  }
  const results = [];
  const ok = (msg) => results.push(['ok', msg]);
  const fail = (msg) => results.push(['fail', msg]);
  const warn = (msg) => results.push(['warn', msg]);

  const [major, minor] = process.versions.node.split('.').map(Number);
  (major > 22 || (major === 22 && minor >= 12) ? ok : fail)(`Node ${process.versions.node} (22.12 or later)`);

  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  const files = readRelease(ROOT);
  const version = files.plugin.version;
  const vp = versionProblems(files);
  if (vp.length) vp.forEach(fail); else ok(`version ${version} in manifests, lockfile, README and CHANGELOG`);
  try {
    ok(checkReleaseSource(version));
    // Use the ref fetched above for the guide as well.
    ok(checkUiStates({ fetch: false }));
  } catch (error) {
    fail(error.message);
  }
  const rp = releaseConfigProblems(JSON.parse(read('recorder/lib/release.json')));
  if (rp.length) rp.forEach(fail); else ok('release.json: production, Sign in with VideoDB, capture pinned for Windows and Linux');

  // The project this build is for (CALL_MD_PUBLISH_TO). A release must beat the newest version in either
  // project, and carry every platform live in either, since 2.0 copies read one and will read the other.
  const { PUBLISH_BASE, PUBLISH_PROJECT } = await import('./lib/publish-target.mjs');
  const { FEED_BASE, PREVIOUS_FEED_BASE } = require('../recorder/lib/updates.js');
  ok(`building for the ${PUBLISH_PROJECT} project (${PUBLISH_BASE})`);
  const lives = {};
  for (const base of [FEED_BASE, PREVIOUS_FEED_BASE]) {
    try { lives[base] = (await fetchText(`${base}/latest-version.txt`)).trim(); } catch (err) { warn(`could not read the live version at ${base}: ${err.message}`); }
  }
  const newest = Object.values(lives).reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b), '0.0.0');
  (compareVersions(version, newest) > 0 ? ok : fail)(`newest published is ${newest}; this release is ${version}${compareVersions(version, newest) > 0 ? '' : ' and must be higher (published files never change)'}`);
  // 2.0.0 to 2.0.3 read call.md-v2: until a release that reads call.md (2.0.4 or later) is live there, nothing goes to call.md.
  if (PUBLISH_PROJECT === 'call.md' && lives[PREVIOUS_FEED_BASE] && compareVersions(lives[PREVIOUS_FEED_BASE], FIRST_ON_CALL_MD) < 0) {
    fail(`call.md-v2 is at ${lives[PREVIOUS_FEED_BASE]}: publish ${FIRST_ON_CALL_MD} or later there first (CALL_MD_PUBLISH_TO=call.md-v2), or those copies never move to call.md`);
  }
  const shipped = [];
  for (const [platform, feed] of Object.entries(FEEDS)) {
    for (const base of [FEED_BASE, PREVIOUS_FEED_BASE]) {
      const res = await fetch(`${base}/${feed}`, { method: 'HEAD' }).catch(() => null);
      if (res?.ok && !shipped.includes(platform)) shipped.push(platform);
    }
  }
  ok(`this release must carry every live platform: ${shipped.join(', ') || 'none found'}`);

  // Stepping stones the feeds will name: each must still be served exactly as it was published.
  for (const stone of STEPPING_STONES) {
    for (const [platform, files] of Object.entries(stone.files || {})) {
      for (const [arch, f] of Object.entries(files)) {
        const res = await fetch(f.url, { method: 'HEAD' }).catch(() => null);
        const size = Number(res?.headers?.get('content-length'));
        let sha = '';
        try { sha = (await fetchText(`${f.url}.sha256`)).trim().split(/\s+/)[0]; } catch { /* missing */ }
        if (!res?.ok || size !== f.size || sha !== f.sha256) fail(`stepping stone ${stone.version} (${platform} ${arch}) is not served as published: ${f.url}`);
      }
    }
  }
  if (STEPPING_STONES.length) ok(`stepping stones still served: ${STEPPING_STONES.map((s) => s.version).join(', ')}`);

  if (process.platform === 'darwin') {
    const missing = [];
    if (!fs.existsSync(path.join(SIGNING_HOME, 'update-signing-key.pem'))) missing.push('the update key (signing folder)');
    try {
      if (!signingIdentity()) missing.push(`"${SIGNING_NAME}" (login keychain)`);
    } catch {
      missing.push(`"${SIGNING_NAME}" (the keychain could not be read)`);
    }
    const notaryProblem = notaryProfileProblem();
    if (notaryProblem) fail(notaryProblem);
    if (missing.length) fail(`this Mac lacks ${missing.join(', ')}; the release could not be signed, notarised or published`);
    else if (!notaryProblem) ok('Developer ID, notary profile and update key present');
    // The Amplitude key (scripts/lib/analytics-key.mjs): without it the build works but sends no usage data.
    try {
      const a = readAnalyticsKey();
      if (!a.key) warn('no amplitude.json in the signing folder: this build will send no usage data');
      else if (a.loose) warn('amplitude.json is readable by other users: chmod 600 it');
      else ok('Amplitude API key present');
      const url = (JSON.parse(fs.readFileSync(path.join(ROOT, 'recorder', 'lib', 'release.json'), 'utf8')).analytics || {}).server_url;
      if (a.key && !validServerUrl(url)) warn('release.json lacks a valid analytics.server_url. The build omits the key and sends no usage data.');
    } catch (error) {
      fail(error.message);
    }
  }
  try {
    const running = execFileSync('pgrep', ['-fl', 'scripts/[b]uild-(standalone|windows|linux)\\.mjs'], { encoding: 'utf8' }).trim();
    if (running) warn(`another build is running; give this one its own TMPDIR:\n${running}`);
  } catch { /* none running */ }

  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
  for (const [kind, msg] of results) console.log(`${mark[kind]}  ${msg}`);
  const failed = results.filter(([k]) => k === 'fail').length;
  console.log(failed ? `\n${failed} check(s) failed: do not build a release from here.` : `\nReady to build ${version}.`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
