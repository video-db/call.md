#!/usr/bin/env node
// Checks that this checkout is fit to build a Call.md release from, before any build starts.
// Read-only: it fetches origin and the live feed, and changes nothing.
//
//   node scripts/release-preflight.mjs [--trial] [--no-fetch]
//
// --trial reports a checkout that is not origin/main as a warning instead of a failure, for a
// trial build that is never published. The steps around it are in the release owner's runbook.
import { STEPPING_STONES } from './lib/stepping-stones.mjs';
import { SIGNING_HOME, SIGNING_NAME, NOTARY_PROFILE, signingIdentity } from './lib/signing.mjs';
import { validServerUrl } from '../recorder/lib/analytics.js';
import { readAnalyticsKey } from './lib/analytics-key.mjs';
import { compareVersions } from './lib/common.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export { SIGNING_HOME, compareVersions };
/** Every platform's feed: once a platform is published, every later version must carry it, or its copies lose their updates. */
/** The first version whose updater reads call.md. */
export const FIRST_ON_CALL_MD = '2.0.4';
export const FEEDS = { mac: 'latest-mac.json', win: 'latest-win.json', linux: 'latest-linux.json' };

/** The first "## " heading of a changelog, without the hashes. */
export function changelogTop(text) {
  const line = String(text).split('\n').find((l) => l.startsWith('## '));
  return line ? line.slice(3).trim() : '';
}

/** The release's own facts, read from the checkout: each is a problem when it is not what a release needs. */
export function versionProblems({ plugin, marketplace, changelog }) {
  const problems = [];
  const version = plugin.version;
  const listed = (marketplace.plugins || []).map((p) => p.version);
  if (!listed.length || listed.some((v) => v !== version)) problems.push(`marketplace.json says ${listed.join(', ') || 'nothing'}, plugin.json says ${version}`);
  const top = changelogTop(changelog);
  if (top !== version) problems.push(`CHANGELOG's first section is "${top}", not "${version}"`);
  return problems;
}

export function releaseConfigProblems(release) {
  const problems = [];
  if (release.servers !== null) problems.push(`release.json "servers" is ${JSON.stringify(release.servers)}; a release uses production (null)`);
  if (release.sign_in !== 'browser') problems.push(`release.json "sign_in" is ${JSON.stringify(release.sign_in)}; a release uses "browser"`);
  if (!release.oauth_client_ids?.production) problems.push('release.json has no production OAuth client ID');
  for (const platform of ['win32-x64', 'linux-x64']) {
    if (!release.capture?.checksums?.[platform]) problems.push(`release.json pins no capture checksum for ${platform}`);
  }
  return problems;
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

async function fetchText(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const results = [];
  const ok = (msg) => results.push(['ok', msg]);
  const fail = (msg) => results.push(['fail', msg]);
  const warn = (msg) => results.push(['warn', msg]);

  const [major, minor] = process.versions.node.split('.').map(Number);
  (major > 22 || (major === 22 && minor >= 12) ? ok : fail)(`Node ${process.versions.node} (22.12 or later)`);

  if (!args.has('--no-fetch')) git('fetch', '-q', 'origin', 'main');
  const head = git('rev-parse', 'HEAD');
  const main = git('rev-parse', 'origin/main');
  if (head === main) ok(`at origin/main ${head.slice(0, 7)}`);
  else (args.has('--trial') ? warn : fail)(`HEAD ${head.slice(0, 7)} is not origin/main ${main.slice(0, 7)}; release files come only from main`);
  const dirty = git('status', '--porcelain');
  (dirty ? fail : ok)(dirty ? `uncommitted changes:\n${dirty}` : 'working tree clean');

  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
  const version = plugin.version;
  const vp = versionProblems({ plugin, marketplace: JSON.parse(read('.claude-plugin/marketplace.json')), changelog: read('CHANGELOG.md') });
  if (vp.length) vp.forEach(fail); else ok(`version ${version} in plugin.json, marketplace.json and the CHANGELOG`);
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
    // Asks Apple with the stored credentials; nothing is submitted.
    try {
      execFileSync('/usr/bin/xcrun', ['notarytool', 'history', '--keychain-profile', NOTARY_PROFILE], { stdio: 'pipe' });
    } catch {
      missing.push(`the notary profile "${NOTARY_PROFILE}"`);
    }
    (missing.length ? fail : ok)(missing.length ? `this Mac lacks ${missing.join(', ')}; the release could not be signed, notarised or published` : 'Developer ID, notary profile and update key present');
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
