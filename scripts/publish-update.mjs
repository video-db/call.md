#!/usr/bin/env node
// Makes a Call.md release ready to publish, from what scripts/build-standalone.mjs built, following
// Call.md 1.1.0's scripts/publish-update.js:
//
//   node scripts/publish-update.mjs [--from <folder>]          (default: dist/)
//   CALL_MD_PUBLISH_TO=call.md-v2 for the one release published to call.md-v2 (lib/publish-target.mjs)
//
// dist/release/ then holds exactly what goes to artifacts.videodb.io/<project>/:
// v<version>/ with both disk images, both update zips and a .sha256 beside each; and at the top
// latest-mac.json (the update feed, signed with Call.md's update key) and latest-version.txt.
// Publish through that project of VideoDB's artifacts publisher: the files in v<version>/ and latest-mac.json.
// When dist/ also holds the Windows installer (scripts/build-windows.mjs), v<version>/ gets it, its
// update zip (the installer, zipped: the artifacts publisher counts only zips as update packages) and latest-win.json.
// When dist/ also holds the Linux package (scripts/build-linux.mjs, built on Ubuntu and copied into dist/),
// v<version>/ gets it, its update zip (the package, zipped) and latest-linux.json, the same way.
//
// Each app is checked first: Call.md's bundle ID, this version, signed with Call.md's certificate
// (an ad hoc build cannot update itself), and built for the processor it is named for.
// CALL_MD_RELEASE_ARCHS=arm64 makes a release of one processor type, for a test.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkReleaseSource } from './release-preflight.mjs';
import { PLUGIN_ROOT, PLUGIN_VERSION, MAC_APP_NAME, MAC_BUNDLE_ID, paths, release } from './lib/common.mjs';
import { archiveName, diskImageName, sha256Of, LIPO_ARCH } from './build-standalone.mjs';
import { SIGNING_HOME, SIGNING_NAME, isDeveloperIdRequirement } from './lib/signing.mjs';
import { PUBLISH_BASE, PUBLISH_PROJECT } from './lib/publish-target.mjs';
import { stepsFor } from './lib/stepping-stones.mjs';
import { checkArchiveNames, checkProduct } from './lib/disk-package.mjs';

const require = createRequire(import.meta.url);
const { verifiedPayload, winInstallerName, linuxPackageName } = require('../recorder/lib/updates.js');

export const UPDATE_KEY = process.env.CALL_MD_UPDATE_KEY || path.join(SIGNING_HOME, 'update-signing-key.pem');

const plist = (app, key) => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')]).toString().trim();

/** As the host keeps them: "<sha256>  <name>" on one line, beside the file. */
function checksum(file) {
  const sha = sha256Of(file);
  fs.writeFileSync(paths.userPath(`${file}.sha256`), `${sha}  ${path.basename(file)}\n`);
  return sha;
}

/** The app in an update zip must be the one the updater will accept. */
function checkApp(zip, arch, version) {
  const dir = fs.mkdtempSync(paths.userPath(path.join(os.tmpdir(), 'callmd-publish-')));
  try {
    checkArchiveNames(execFileSync('/usr/bin/zipinfo', ['-1', zip], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean));
    execFileSync('/usr/bin/ditto', ['-x', '-k', zip, dir]);
    const entries = fs.readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== `${MAC_APP_NAME}.app`) throw new Error(`${path.basename(zip)} holds ${entries.join(', ')}, not just ${MAC_APP_NAME}.app`);
    const app = path.join(dir, entries[0]);
    if (plist(app, 'CFBundleIdentifier') !== MAC_BUNDLE_ID) throw new Error(`${path.basename(zip)} is not ${MAC_BUNDLE_ID}`);
    if (plist(app, 'CFBundleShortVersionString') !== version) throw new Error(`${path.basename(zip)} is not version ${version}`);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
    const requirement = spawnSync('/usr/bin/codesign', ['-d', '-r-', app], { encoding: 'utf8' });
    if (requirement.status !== 0 || !isDeveloperIdRequirement(`${requirement.stdout}${requirement.stderr}`)) {
      throw new Error(`The ${arch} build is not signed with "${SIGNING_NAME}"; build it on the release Mac.`);
    }
    // Notarised, with the ticket stapled: what Gatekeeper accepts even before the app is online.
    if (spawnSync('/usr/bin/xcrun', ['stapler', 'validate', app], { encoding: 'utf8' }).status !== 0) {
      throw new Error(`The ${arch} build is not notarised and stapled; build it without --no-notarize.`);
    }
    const archs = execFileSync('/usr/bin/lipo', ['-archs', path.join(app, 'Contents', 'MacOS', 'Electron')]).toString().trim().split(/\s+/);
    if (!archs.includes(LIPO_ARCH[arch])) throw new Error(`The ${arch} build's Electron is built for ${archs.join(', ')}`);
    checkProduct({ dir: app, appDir: path.join(app, 'Contents', 'Resources', 'app'), key: `darwin-${arch}`, release: release.RELEASE });
  } finally {
    let safe = false;
    try {
      paths.userPath(dir);
      safe = true;
    } catch {
      // A changed directory must not replace the verification error.
    }
    if (safe) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The stepping stones older than this version, for one platform's feed; nothing when there are none. */
function withSteps(platform, version) {
  const steps = stepsFor(platform).filter((st) => st.version !== version);
  return steps.length ? { steps } : {};
}

/**
 * The name a file is published under: the artifacts publisher takes only {project}-{version}-{os}-{arch}.{ext}, the project
 * being the feed folder (call.md), and counts a zip as an update package only when it is named so.
 */
export function publishedName(base, version, arch, ext) {
  return `${projectOf(base)}-${version}-mac-${arch}.${ext}`;
}

/** The project a feed address is for: its folder on artifacts. */
export function projectOf(base) {
  return new URL(base).pathname.replace(/^\/+|\/+$/g, '');
}

export function publish({ from = path.join(PLUGIN_ROOT, 'dist'), version = PLUGIN_VERSION, archs = ['arm64', 'x64'], keyFile = UPDATE_KEY, base = PUBLISH_BASE, now = new Date() } = {}) {
  const out = path.join(from, 'release');
  const folder = path.join(out, `v${version}`);
  fs.rmSync(paths.userPath(out), { recursive: true, force: true });
  fs.mkdirSync(paths.userPath(folder), { recursive: true });
  const files = {};
  for (const arch of archs) {
    const zip = path.join(from, archiveName(version, arch));
    const dmg = path.join(from, diskImageName(version, arch));
    for (const needed of [zip, dmg]) if (!fs.existsSync(needed)) throw new Error(`${needed} is missing: build ${arch} first (scripts/build-standalone.mjs)`);
    checkApp(zip, arch, version);
    const shippedDmg = path.join(folder, publishedName(base, version, arch, 'dmg'));
    const shipped = path.join(folder, publishedName(base, version, arch, 'zip'));
    fs.copyFileSync(dmg, paths.userPath(shippedDmg));
    fs.copyFileSync(zip, paths.userPath(shipped));
    checksum(shippedDmg);
    files[arch] = { url: `${base}/v${version}/${path.basename(shipped)}`, sha256: checksum(shipped), size: fs.statSync(shipped).size };
  }
  const payload = JSON.stringify({ version, platform: 'darwin', releasedAt: now.toISOString(), files, ...withSteps('darwin', version) });
  const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
  const feed = { payload, signature: crypto.sign(null, Buffer.from(payload, 'utf8'), key).toString('base64') };
  // The app must accept what was just signed, with the public key it ships with.
  if (!verifiedPayload(feed)) throw new Error('The feed does not verify with recorder/lib/update-key.js.');
  fs.writeFileSync(paths.userPath(path.join(out, 'latest-mac.json')), `${JSON.stringify(feed, null, 2)}\n`);
  const windows = publishWindows({ from, folder, out, version, key, base, now });
  const linux = publishLinux({ from, folder, out, version, key, base, now });
  fs.writeFileSync(paths.userPath(path.join(out, 'latest-version.txt')), `${version}\n`);
  return { out, folder, files, windows, linux };
}

/** The Windows installer and its update zip, and latest-win.json, when dist/ has this version's installer; else null. */
export function publishWindows({ from, folder, out, version, key, base = PUBLISH_BASE, now = new Date(), publicKey = undefined }) {
  const name = winInstallerName(version, projectOf(base));
  const exe = path.join(from, name);
  if (!fs.existsSync(exe)) return null;
  const shippedExe = path.join(folder, name);
  fs.copyFileSync(exe, paths.userPath(shippedExe));
  checksum(shippedExe);
  // The zip holds the installer alone, at its top, as the updater expects.
  const zip = path.join(folder, name.replace(/\.exe$/, '.zip'));
  fs.rmSync(paths.userPath(zip), { force: true });
  execFileSync('/usr/bin/zip', ['-j', '-X', '-q', zip, shippedExe]);
  const files = { x64: { url: `${base}/v${version}/${path.basename(zip)}`, sha256: checksum(zip), size: fs.statSync(zip).size } };
  const payload = JSON.stringify({ version, platform: 'win32', releasedAt: now.toISOString(), files, ...withSteps('win32', version) });
  const feed = { payload, signature: crypto.sign(null, Buffer.from(payload, 'utf8'), key).toString('base64') };
  if (!verifiedPayload(feed, publicKey)) throw new Error('The Windows feed does not verify with recorder/lib/update-key.js.');
  fs.writeFileSync(paths.userPath(path.join(out, 'latest-win.json')), `${JSON.stringify(feed, null, 2)}\n`);
  return { exe: shippedExe, zip, files };
}

export function checkLinuxZip(zip, name) {
  const listing = execFileSync('/usr/bin/zipinfo', ['-l', zip], { encoding: 'utf8' });
  const names = execFileSync('/usr/bin/zipinfo', ['-1', zip], { encoding: 'utf8' });
  if (names !== name + '\n' || !/^-rw-r--r--\s/m.test(listing)) {
    throw new Error(`Expected a single readable 0644 entry for ${name} in ${zip}`);
  }
}

/** The Linux package and its update zip, and latest-linux.json, when dist/ has this version's package; else null. */
export function publishLinux({ from, folder, out, version, key, base = PUBLISH_BASE, now = new Date(), publicKey = undefined }) {
  const name = linuxPackageName(version, projectOf(base));
  const deb = path.join(from, name);
  if (!fs.existsSync(deb)) return null;
  // A Debian package is an ar archive whose first member is debian-binary.
  const head = Buffer.alloc(21);
  const fd = fs.openSync(deb, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.toString('latin1') !== '!<arch>\ndebian-binary') throw new Error(`${name} is not a Debian package`);
  const shippedDeb = path.join(folder, name);
  fs.copyFileSync(deb, paths.userPath(shippedDeb));
  fs.chmodSync(paths.userPath(shippedDeb), 0o644);
  checksum(shippedDeb);
  // The zip holds the package alone, at its top, as the updater expects.
  const zip = path.join(folder, name.replace(/\.deb$/, '.zip'));
  fs.rmSync(paths.userPath(zip), { force: true });
  execFileSync('/usr/bin/zip', ['-j', '-X', '-q', zip, shippedDeb]);
  fs.chmodSync(paths.userPath(zip), 0o644);
  checkLinuxZip(zip, name);
  const files = { x64: { url: `${base}/v${version}/${path.basename(zip)}`, sha256: checksum(zip), size: fs.statSync(zip).size } };
  const payload = JSON.stringify({ version, platform: 'linux', releasedAt: now.toISOString(), files, ...withSteps('linux', version) });
  const feed = { payload, signature: crypto.sign(null, Buffer.from(payload, 'utf8'), key).toString('base64') };
  if (!verifiedPayload(feed, publicKey)) throw new Error('The Linux feed does not verify with recorder/lib/update-key.js.');
  fs.writeFileSync(paths.userPath(path.join(out, 'latest-linux.json')), `${JSON.stringify(feed, null, 2)}\n`);
  return { deb: shippedDeb, zip, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    checkReleaseSource(PLUGIN_VERSION);
    const i = process.argv.indexOf('--from');
    const archs = process.env.CALL_MD_RELEASE_ARCHS ? process.env.CALL_MD_RELEASE_ARCHS.split(',') : undefined;
    const r = publish({ ...(i > 0 ? { from: path.resolve(process.argv[i + 1]) } : {}), ...(archs ? { archs } : {}) });
    console.log(`Release ${PLUGIN_VERSION} ready in ${r.out}.`);
    console.log(`Publish in the ${PUBLISH_PROJECT} project of VideoDB's artifacts publisher: the files in v${PLUGIN_VERSION}/ (disk images and zips) and latest-mac.json${r.windows ? ', with the Windows installer, its zip and latest-win.json' : ''}${r.linux ? ', with the Linux package, its zip and latest-linux.json' : ''}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
