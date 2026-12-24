#!/usr/bin/env node
// Builds the standalone Call.md app: a Call.md.app with the recorder inside it, for people who
// install Call.md from its disk image instead of through a plugin.
//
// Run it on a Mac, once per processor type (Apple silicon, Intel). It does what a plugin install
// does on a user's Mac, in a throwaway folder, and then moves the recorder into the app:
//
//   1. The plugin's own installer (install-runtime.mjs) downloads the pinned Electron and VideoDB
//      SDK with its capture program, checks their checksums, and builds Call.md.app from Electron
//      with its fuses off, exactly as on a user's Mac.
//   2. The app's inside (Contents/Resources/app) becomes: the standalone starter as boot.js
//      (recorder/boot/standalone.js), plugin/ (a copy of this plugin: the recorder, the CLI, the
//      tools, the skills), runtime/ (the recorder's node_modules, without Electron), and
//      callmd.json saying { standalone: true, version }.
//   3. The app gets this version in its Info.plist and is signed with VideoDB's Apple Developer ID
//      (scripts/lib/signing.mjs), every piece of code inside out, under the hardened runtime with a
//      secure timestamp. Then Apple notarises it and the ticket is stapled to it, so a copy
//      downloaded in a browser opens without "Open Anyway", even offline.
//   4. The stapled app is zipped as Call.md-<version>-mac-<arch>.zip, which is what the updater
//      downloads (scripts/publish-update.mjs).
//   5. The disk image people install from, Call.md-<version>-mac-<arch>.dmg: the stapled app and an
//      Applications link, laid out as Call.md 1.1.0's. electron-builder, pinned in build/dmg/, only
//      wraps the finished app; it never signs or changes it. The app is checked again inside the
//      mounted image, then the image itself is signed, notarised and stapled.
//
// Without the Developer ID on this Mac the app is signed ad hoc and nothing is notarised: fine for
// trying a build, never for a release (scripts/release-preflight.mjs).
//
// Usage: node scripts/build-standalone.mjs [--out <folder>] [--no-dmg] [--no-notarize]   (default: dist/)
//   --no-notarize: signed with the Developer ID but not sent to Apple (a quick local build).
//
// Intel: run it with an Intel Node under Rosetta, with that Node first on PATH; the build also sets
// npm_config_arch, so npm and the downloads it starts are Intel too. The build refuses an app whose Electron is
// not built for the processor it is named for.

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signingIdentity, SIGNING_NAME, NOTARY_PROFILE, TEAM_ID } from './lib/signing.mjs';
import { validServerUrl } from '../recorder/lib/analytics.js';
import { readAnalyticsKey, analyticsKeyLine, checkKeyLocation } from './lib/analytics-key.mjs';
import { checkReleaseSource } from './release-preflight.mjs';
import { writeMcpb, extensionLine, MCPB_IN_APP } from './build-mcpb.mjs';
import { IN_APP, checkProduct, probeAddon, stageAddon } from './lib/disk-package.mjs';
import { PLUGIN_ROOT, PLUGIN_VERSION, MAC_APP_NAME, MAC_BUNDLE_ID, BOOT_CONFIG, APP_IDENTITY_REQUIREMENT, store, runtimeState, runtimeElectron, installStatus, installLogFile, appsDir, paths, release } from './lib/common.mjs';

const SELF = fileURLToPath(import.meta.url);
const INSTALLER = path.join(PLUGIN_ROOT, 'scripts', 'install-runtime.mjs');

/** What of the plugin goes into the app: what the recorder, the CLI and the tools need, and the papers. No tests, no docs. */
export const PLUGIN_PARTS = ['.claude-plugin', '.mcp.json', 'hooks', 'monitors', 'recorder', 'scripts', 'skills', 'LICENSE', 'README.md', 'CHANGELOG.md'];
/** Left out of the copy, wherever they are: tests, a developer's own files, and anything hidden that is not named above. */
const SKIPPED_NAMES = new Set(['test', 'node_modules', '.dev-data', '.git', '.DS_Store']);
/** Release tools, used on the Mac that builds a release and never by the app: left out of it. */
export const RELEASE_ONLY = new Set([
  'scripts/build-standalone.mjs', 'scripts/build-windows.mjs', 'scripts/build-linux.mjs',
  'scripts/publish-update.mjs', 'scripts/release-preflight.mjs', 'scripts/check-ui-states.mjs', 'scripts/release-cleanup.mjs',
  'scripts/lib/signing.mjs', 'scripts/lib/publish-target.mjs',
  'scripts/next-version.mjs', 'scripts/bump-version.mjs', 'scripts/assemble-changelog.mjs', 'scripts/lib/release-version.mjs',
  'scripts/build-mcpb.mjs', 'scripts/build-disk-native.mjs', 'scripts/lib/disk-package.mjs', 'scripts/lib/disk-probe.cjs',
]);
/** Left out of the runtime: Electron is the app itself, and .bin holds links for a command line. */
const SKIPPED_MODULES = new Set(['electron', '.bin']);

export function archiveName(version, arch = process.arch) {
  return `Call.md-${version}-mac-${arch}.zip`;
}

export function diskImageName(version, arch = process.arch) {
  return `Call.md-${version}-mac-${arch}.dmg`;
}

const DMG_TOOLS = path.join(PLUGIN_ROOT, 'build', 'dmg');
export const APP_ICON = path.join(PLUGIN_ROOT, 'build', 'icon.icns');
export const LIPO_ARCH = { arm64: 'arm64', x64: 'x86_64' };

/** electron-builder's settings for the disk image: only the image, around an app that is already built and signed. */
export function diskImageConfig({ version, arch, electron }) {
  return {
    appId: MAC_BUNDLE_ID,
    productName: MAC_APP_NAME,
    electronVersion: electron,
    directories: { output: 'out' },
    mac: { identity: null, notarize: false, target: [{ target: 'dmg', arch: [arch] }], artifactName: diskImageName(version, arch) },
    dmg: {
      title: `${MAC_APP_NAME} ${version}`,
      icon: APP_ICON, // the mounted disk image's own icon
      writeUpdateInfo: false,
      window: { width: 540, height: 380 },
      contents: [
        { x: 140, y: 200, type: 'file' },
        { x: 400, y: 200, type: 'link', path: '/Applications' },
      ],
    },
  };
}

/** The app's own executables must be built for the processor the build is named for. */
export function checkArch({ app, arch = process.arch, run }) {
  const want = LIPO_ARCH[arch];
  if (!want) throw new Error(`no Mac build for ${arch}`);
  const exe = path.join(app, 'Contents', 'MacOS', 'Electron');
  const framework = path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
  for (const file of [exe, framework]) {
    const archs = run('lipo', ['-archs', file]).trim().split(/\s+/);
    if (!archs.includes(want)) throw new Error(`${path.basename(file)} is built for ${archs.join(', ')}, not ${want}. For Intel, run the build with an Intel Node first on PATH.`);
  }
}

/**
 * Step 5: the disk image, from the finished app, then checked: mounted read-only, the app inside
 * must verify and meet the same designated requirement as the app that was built.
 */
export function diskImage({ app, out, work, version = PLUGIN_VERSION, arch = process.arch, electron, run }) {
  const builder = path.join(DMG_TOOLS, 'node_modules', 'electron-builder', 'cli.js');
  if (!fs.existsSync(builder)) run('npm', ['ci', '--prefix', DMG_TOOLS, '--ignore-scripts', '--no-audit', '--no-fund']);
  const project = path.join(work, 'dmg');
  fs.rmSync(paths.userPath(project), { recursive: true, force: true });
  fs.mkdirSync(paths.userPath(project), { recursive: true });
  fs.writeFileSync(paths.userPath(path.join(project, 'package.json')), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version, private: true, description: 'Call.md', author: 'VideoDB' }, null, 2)}\n`);
  const configFile = path.join(project, 'builder.json');
  fs.writeFileSync(paths.userPath(configFile), `${JSON.stringify(diskImageConfig({ version, arch, electron }), null, 2)}\n`);
  // Under Rosetta (an Intel build on Apple silicon) this takes well over the usual 10 minutes.
  run(process.execPath, [builder, '--mac', 'dmg', `--${arch}`, '--prepackaged', app, '--projectDir', project, '--config', configFile, '--publish', 'never'], { timeoutMs: 60 * 60_000 });
  const built = path.join(project, 'out', diskImageName(version, arch));
  if (!fs.existsSync(built)) throw new Error(`electron-builder made no ${diskImageName(version, arch)}`);
  fs.mkdirSync(paths.userPath(out), { recursive: true });
  const dmg = path.join(out, diskImageName(version, arch));
  fs.rmSync(paths.userPath(dmg), { force: true });
  fs.renameSync(paths.userPath(built), paths.userPath(dmg));

  const requirement = designatedRequirement(app, run);
  const mount = fs.mkdtempSync(paths.userPath(path.join(work, 'mount-')));
  run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg]);
  try {
    const inside = path.join(mount, `${MAC_APP_NAME}.app`);
    const link = path.join(mount, 'Applications');
    if (!fs.existsSync(inside)) throw new Error(`the disk image holds no ${MAC_APP_NAME}.app`);
    if (!fs.lstatSync(link).isSymbolicLink() || fs.readlinkSync(link) !== '/Applications') throw new Error('the disk image has no Applications link');
    run('codesign', ['--verify', '--deep', '--strict', `-R=${requirement}`, inside]);
    checkProduct({ dir: inside, appDir: path.join(inside, 'Contents', 'Resources', 'app'), key: `darwin-${arch}`, release: release.RELEASE });
  } finally {
    run('hdiutil', ['detach', '-quiet', mount]);
  }
  return { dmg, sha256: sha256Of(dmg), size: fs.statSync(dmg).size };
}

/** The app's designated requirement, as codesign states it ("identifier … and anchor apple generic and …"). */
function designatedRequirement(app, run) {
  const text = run('codesign', ['-d', '-r-', app]);
  const line = text.split('\n').find((l) => l.startsWith('designated => '));
  if (!line) throw new Error(`codesign states no designated requirement for ${app}`);
  return line.slice('designated => '.length).trim();
}

function copyTree(src, dest, skip) {
  fs.cpSync(src, paths.userPath(dest), {
    recursive: true,
    verbatimSymlinks: true, // links inside a package stay links to the same place inside it
    filter: (from) => !skip(from),
  });
}

/**
 * Step 2: turn a Call.md.app built by the plugin into the standalone app, on disk. Works on any
 * system (the tests run it on Linux). Returns { appDir, config }.
 */
export function assemble({ app, appDir: into = null, pluginRoot = PLUGIN_ROOT, runtime, version = PLUGIN_VERSION, now = new Date(), analyticsKey = null, analyticsKeyFile = process.env.CALL_MD_AMPLITUDE_FILE }) {
  if (analyticsKeyFile) checkKeyLocation(analyticsKeyFile, pluginRoot, runtime);
  // into: the folder itself, for the Windows build (scripts/build-windows.mjs), which has no Contents/.
  const appDir = into || path.join(app, 'Contents', 'Resources', 'app');
  if (!into && !fs.existsSync(path.join(app, 'Contents'))) throw new Error(`${app} is not an app`);
  if (!fs.existsSync(path.join(runtime, 'node_modules', 'videodb', 'package.json'))) throw new Error(`the VideoDB SDK is missing from ${runtime}`);
  fs.rmSync(paths.userPath(appDir), { recursive: true, force: true });
  fs.mkdirSync(paths.userPath(appDir), { recursive: true });
  fs.writeFileSync(paths.userPath(path.join(appDir, 'package.json')), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version, private: true, main: 'boot.js' }, null, 2)}\n`);
  fs.copyFileSync(path.join(pluginRoot, 'recorder', 'boot', 'standalone.js'), paths.userPath(path.join(appDir, 'boot.js')));

  const plugin = path.join(appDir, 'plugin');
  fs.mkdirSync(paths.userPath(plugin));
  // A clean status still permits ignored files, including logs and local recorder data.
  const tracked = new Set(execFileSync('git', ['ls-tree', '-r', '-t', '--name-only', '-z', 'HEAD'],
    { cwd: PLUGIN_ROOT, encoding: 'utf8' }).split('\0'));
  for (const part of PLUGIN_PARTS) {
    const from = path.join(pluginRoot, part);
    if (!fs.existsSync(from)) throw new Error(`${part} is missing from the plugin`);
    copyTree(from, path.join(plugin, part), (file) => {
      const relative = path.relative(pluginRoot, file).split(path.sep).join('/');
      return !tracked.has(relative) || SKIPPED_NAMES.has(path.basename(file)) || RELEASE_ONLY.has(relative);
    });
  }
  // Claude Desktop's extension, made from the same files as the app; Connect's Add opens it (scripts/build-mcpb.mjs).
  const extension = writeMcpb(path.join(plugin, MCPB_IN_APP), { root: pluginRoot, version });

  const modules = path.join(runtime, 'node_modules');
  const out = path.join(appDir, 'runtime');
  fs.mkdirSync(paths.userPath(out));
  // main.js asks for the SDK from here; the lock says exactly which packages these are.
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(pluginRoot, 'recorder', file), paths.userPath(path.join(out, file)));
  const keep = runtimePackages(path.join(pluginRoot, 'recorder'));
  copyTree(modules, path.join(out, 'node_modules'), (file) => {
    if (path.dirname(file) === modules && SKIPPED_MODULES.has(path.basename(file))) return true;
    const key = path.relative(runtime, file).split(path.sep).join('/');
    if (keep.packages.has(key)) return false;
    // A package the app never reaches, or a scope folder (@electron) holding only such packages.
    if (keep.known.has(key)) return true;
    return /^node_modules\/@[^/]+$/.test(key) && ![...keep.packages].some((k) => k.startsWith(`${key}/`));
  });

  const sdk = store.readJson(path.join(modules, 'videodb', 'package.json')) || {};
  // Use the same address check as the installed sender, against the actual packaged release.
  const release = store.readJson(path.join(plugin, 'recorder', 'lib', 'release.json'));
  const address = validServerUrl(release?.analytics?.server_url);
  const config = {
    standalone: true,
    version,
    electron: runtimeElectron(runtime),
    videodb: typeof sdk.version === 'string' ? sdk.version : null,
    built_at: now.toISOString(),
    // The Amplitude project API key from the release folder (scripts/lib/analytics-key.mjs); none, no analytics.
    ...(analyticsKey && address ? { analytics_key: analyticsKey } : {}),
  };
  // How the plugin knows this app (standaloneApp in scripts/lib/common.mjs), and the starter that it is whole.
  fs.writeFileSync(paths.userPath(path.join(appDir, BOOT_CONFIG)), `${JSON.stringify(config, null, 2)}\n`);
  return { appDir, config, extension };
}

/**
 * The packages the recorder reaches from its own dependencies, Electron left out, by the lock's
 * paths ("node_modules/ws", "node_modules/a/node_modules/b"). What only Electron's installer uses
 * (@electron/get and its download chain, with prebuilt binaries for other systems) stays out of
 * the app: never loaded, and code Apple would have to check.
 */
export function runtimePackages(recorderDir) {
  const manifest = store.readJson(path.join(recorderDir, 'package.json')) || {};
  const lock = (store.readJson(path.join(recorderDir, 'package-lock.json')) || {}).packages || {};
  const deps = (entry) => Object.keys({ ...entry.dependencies, ...entry.optionalDependencies });
  // Node's lookup: the nearest node_modules/<name> from the package outwards.
  const resolve = (from, name) => {
    for (let base = from; ; base = base.includes('/node_modules/') ? base.slice(0, base.lastIndexOf('/node_modules/')) : '') {
      const key = `${base ? `${base}/` : ''}node_modules/${name}`;
      if (lock[key]) return key;
      if (!base) return null;
    }
  };
  const packages = new Set();
  const queue = deps(manifest).filter((name) => name !== 'electron').map((name) => resolve('', name));
  while (queue.length) {
    const key = queue.pop();
    if (!key || packages.has(key)) continue;
    packages.add(key);
    for (const name of deps(lock[key])) queue.push(resolve(key, name));
  }
  return { packages, known: new Set(Object.keys(lock).filter(Boolean)) };
}

function runner(log) {
  return (cmd, args, { timeoutMs = 10 * 60_000 } = {}) => {
    log(`$ ${cmd} ${args.join(' ')}`);
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs });
    if (r.error) throw new Error(`${cmd} could not run: ${r.error.code || r.error.message}`);
    if (r.status !== 0) {
      const error = new Error(`${cmd} ${r.signal ? `was stopped by ${r.signal}` : `exited with code ${r.status}`}: ${(r.stderr || '').trim().slice(-400)}`);
      error.stdout = r.stdout;
      throw error;
    }
    return r.stdout;
  };
}

/**
 * Step 3: the version macOS shows for the app, and its signature.
 *   identity: { hash } of the Developer ID (scripts/lib/signing.mjs), or null.
 *   signed: { file, sha256 } of the disk addon, which was signed before its SHA-256 was pinned.
 * With the Developer ID: every piece of code (Electron's frameworks and helpers, the capture program
 * and its library, native modules) is signed inside out under the hardened runtime, with a secure
 * timestamp and build/entitlements.mac.plist, then the app, so its designated requirement is the
 * team. Without it: ad hoc with a fixed identifier, as the app the plugin builds on a person's Mac.
 */
export function finish({ app, version = PLUGIN_VERSION, run, identity = null, entitlements = ENTITLEMENTS, signed = null }) {
  const plist = path.join(app, 'Contents', 'Info.plist');
  // The Call.md icon (Call.md 1.1.0's), in place of Electron's: Finder, the Dock and the permission prompts show it.
  if (fs.existsSync(APP_ICON) && fs.existsSync(path.join(app, 'Contents', 'Resources'))) {
    fs.copyFileSync(APP_ICON, paths.userPath(path.join(app, 'Contents', 'Resources', 'Call.md.icns')));
    run('plutil', ['-replace', 'CFBundleIconFile', '-string', 'Call.md.icns', plist]);
  }
  run('plutil', ['-replace', 'CFBundleShortVersionString', '-string', version, plist]);
  run('plutil', ['-replace', 'CFBundleVersion', '-string', version, plist]);
  run('xattr', ['-cr', app]);
  if (identity) {
    // Apple's notary service refuses an app with any piece of code not signed by the team, under the
    // hardened runtime, with a secure timestamp; and without library validation switched off, the
    // app loads only code its own team signed. codesign --deep misses loose code (the capture
    // program's library, native modules, Electron's crash handler), so each is signed on its own,
    // the deepest first, and the app last seals them.
    const sign = (code) => run('codesign', ['--force', '--options', 'runtime', '--timestamp', '--entitlements', entitlements, '--sign', identity.hash, code]);
    for (const code of codeToSign(app, signed)) sign(code);
    sign(app);
    run('codesign', ['--verify', '--deep', '--strict', app]);
    return 'developer-id';
  }
  // What is inside Contents/Resources (the plugin, the runtime, the capture program with its own
  // signature) is sealed by this signature as it is; the helpers Electron brings are signed in turn.
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--force', '--sign', '-', '--requirements', APP_IDENTITY_REQUIREMENT, app]);
  run('codesign', ['--verify', app]);
  return 'adhoc';
}

const ENTITLEMENTS = path.join(PLUGIN_ROOT, 'build', 'entitlements.mac.plist');

const MACH_O = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca']);
const BUNDLES = /\.(app|framework|xpc|appex|bundle|plugin)$/;

/**
 * Every piece of code inside the app that needs a signature of its own, in the order to sign it:
 * the deepest first, so each bundle is signed after what is inside it. Bundles (Electron's
 * frameworks and helpers, the capture program's VideoDBCapture.app) and loose Mach-O files (native
 * modules, libraries, helpers). Links are skipped: a framework's Versions/Current points at code
 * listed under its real folder. Empty when the app has no Contents.
 * signed: { file, sha256 } of code whose own signature stays, only while it has exactly those bytes.
 */
export function codeToSign(app, signed = null) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (BUNDLES.test(e.name)) out.push(p);
        walk(p);
      } else if (e.isFile()) {
        let magic = '';
        try {
          const fd = fs.openSync(p, 'r');
          const buf = Buffer.alloc(4);
          fs.readSync(fd, buf, 0, 4, 0);
          fs.closeSync(fd);
          magic = buf.toString('hex');
        } catch {
          magic = '';
        }
        if (MACH_O.has(magic) && !(signed && p === signed.file && sha256Of(p) === signed.sha256)) out.push(p);
      }
    }
  };
  walk(path.join(app, 'Contents'));
  const depth = (p) => p.split(path.sep).length;
  return out.sort((a, b) => depth(b) - depth(a) || a.localeCompare(b));
}

/**
 * The identity a release build signs with: VideoDB's Developer ID when this Mac has it.
 * CALL_MD_LOCAL_SIGN=1 makes it required; CALL_MD_ADHOC=1 builds ad hoc whatever this Mac has.
 */
function releaseIdentity() {
  // Tests (node --test) build ad hoc on any Mac, so what they check never depends on this Mac's keychain.
  if (process.env.CALL_MD_ADHOC === '1' || paths.isTestRun()) return null;
  const identity = signingIdentity();
  if (!identity && process.env.CALL_MD_LOCAL_SIGN === '1') throw new Error(`CALL_MD_LOCAL_SIGN=1, but this Mac's keychain has no valid "${SIGNING_NAME}".`);
  return identity;
}

/**
 * Apple notarises a signed app (as a zip) or disk image, then its ticket is stapled to it, so
 * Gatekeeper accepts it even offline. Refused: Apple's own account of why, from its log.
 *   profile: a notarytool keychain profile on this Mac (scripts/lib/signing.mjs).
 */
export function notarize({ file, work, run, profile = NOTARY_PROFILE }) {
  let upload = file;
  if (file.endsWith('.app')) {
    upload = path.join(work, `${path.basename(file, '.app')}-notarize.zip`);
    fs.rmSync(paths.userPath(upload), { force: true });
    run('ditto', ['-c', '-k', '--keepParent', file, upload]);
  }
  const json = (text) => JSON.parse(String(text || '').trim().split('\n').filter((l) => l.startsWith('{')).pop() || '{}');
  // A team's first submission can wait over an hour; later ones take minutes.
  const waiting = ['--keychain-profile', profile, '--wait', '--timeout', '90m', '--output-format', 'json'];
  let result;
  for (let tries = 1; ; tries += 1) {
    try {
      result = json(run('xcrun', ['notarytool', 'submit', upload, ...waiting], { timeoutMs: 100 * 60_000 }));
      break;
    } catch (error) {
      result = json(error.stdout);
      // The upload went through but the wait lost its connection to Apple: wait on the same
      // submission again rather than uploading a second one.
      const id = result.id || /submissions\/([0-9a-f-]{36})/.exec(`${error.stdout || ''} ${error.message}`)?.[1];
      if (result.status || id) {
        result = { id, ...result };
        break;
      }
      // The upload itself failed (no submission exists): send it again, twice at most.
      if (tries >= 3) throw error;
    }
  }
  if (!result.status || result.status === 'In Progress') {
    const { id } = result;
    for (let attempt = 1; !result.status || result.status === 'In Progress'; attempt += 1) {
      try {
        result = { id, ...json(run('xcrun', ['notarytool', 'wait', id, ...waiting.slice(0, 2), '--timeout', '90m', '--output-format', 'json'], { timeoutMs: 100 * 60_000 })) };
      } catch (again) {
        if (attempt >= 3) throw again;
      }
    }
  }
  if (result.status !== 'Accepted') {
    let why = '';
    try {
      const log = JSON.parse(run('xcrun', ['notarytool', 'log', result.id, '--keychain-profile', profile]));
      why = (log.issues || []).slice(0, 5).map((i) => `${i.path}: ${i.message}`).join('; ');
    } catch { /* the log is a courtesy */ }
    throw new Error(`Apple did not notarise ${path.basename(file)} (${result.status || 'no answer'}${result.id ? `, submission ${result.id}` : ''})${why ? `: ${why}` : ''}`);
  }
  if (upload !== file) fs.rmSync(paths.userPath(upload), { force: true });
  run('xcrun', ['stapler', 'staple', file]);
  run('xcrun', ['stapler', 'validate', file]);
  return result.id;
}

/** What Gatekeeper says on a fresh download: it must accept the app, and the disk image it comes in. */
export function assess({ file, run }) {
  if (file.endsWith('.dmg')) run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-v', file]);
  else run('spctl', ['--assess', '--type', 'exec', '-v', file]);
}

export function sha256Of(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Step 4: the zip, with its name, checksum and size. */
export function pack({ app, out, version = PLUGIN_VERSION, arch = process.arch, run }) {
  fs.mkdirSync(paths.userPath(out), { recursive: true });
  const file = archiveName(version, arch);
  const zip = path.join(out, file);
  fs.rmSync(paths.userPath(zip), { force: true });
  // ditto keeps what an app needs (links, permissions, extended attributes) and makes a zip macOS opens as is.
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
  const entry = { file, sha256: sha256Of(zip), size: fs.statSync(zip).size };
  return { zip, entry };
}

async function main(args) {
  checkReleaseSource(PLUGIN_VERSION);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const say = (line) => process.stdout.write(`${line}\n`);
  if (process.platform !== 'darwin') {
    process.stderr.write(`The standalone app is built on a Mac (this is ${process.platform}-${process.arch}).\n`);
    process.exitCode = 1;
    return;
  }
  const out = path.resolve(flag('--out') || 'dist');
  const work = fs.realpathSync(fs.mkdtempSync(paths.userPath(path.join(os.tmpdir(), 'callmd-standalone-'))));
  const data = path.join(work, 'data');
  // Its own Applications folder: the build never touches the Call.md in ~/Applications. Set for this
  // process too: whether the runtime is complete depends on the app that was built from it.
  process.env.CALL_MD_DEV = '1';
  process.env.CALL_MD_APPS_DIR = path.join(work, 'Applications');
  // npm and Electron's download follow npm_config_arch: the app is for the processor this Node runs on.
  const env = { ...process.env, npm_config_arch: process.arch };
  const run = runner(say);
  try {
    say(`Building Call.md ${PLUGIN_VERSION} for mac-${process.arch} in ${work}`);
    say('1. The recorder and the app, as on a user\'s Mac (this downloads Electron and the VideoDB SDK)');
    const installed = spawnSync(process.execPath, [INSTALLER, '--data', data, '--no-launch', '--force'], { env, stdio: 'inherit', timeout: 60 * 60_000 });
    const rt = runtimeState(data);
    const app = path.join(appsDir(env), `${MAC_APP_NAME}.app`);
    if (installed.status !== 0 || !rt.ready || !fs.existsSync(path.join(app, 'Contents', 'Info.plist'))) {
      const inst = installStatus(data);
      throw new Error(`the install did not finish${inst.error ? `: ${inst.error}` : ''}${inst.hint ? ` (${inst.hint})` : ''}. Log: ${installLogFile(data)}`);
    }
    say('2. The recorder moves into the app');
    const analytics = readAnalyticsKey();
    const { config, extension } = assemble({ app, runtime: rt.dir, analyticsKey: analytics.key, analyticsKeyFile: analytics.key ? analytics.file : null });
    say(`   electron ${config.electron}, videodb ${config.videodb}`);
    say(analyticsKeyLine(analytics, config));
    say(extensionLine(extension));
    const key = `darwin-${process.arch}`;
    const appDir = path.join(app, 'Contents', 'Resources', 'app');
    stageAddon({ root: PLUGIN_ROOT, release: release.RELEASE, key, appDir });
    const addon = path.join(appDir, IN_APP);
    // Tests (node --test) build ad hoc from stand-ins that are no real programs.
    const testRun = paths.isTestRun();
    say('3. Version and signature');
    const identity = releaseIdentity();
    if (identity) run('codesign', ['--verify', '--strict', `-R=anchor apple generic and certificate leaf[subject.OU] = "${TEAM_ID}"`, addon]);
    const signed = finish({ app, run, identity, signed: { file: addon, sha256: release.RELEASE.disk.targets[key].sha256 } });
    // Signing the app must leave the pinned addon as it was.
    checkProduct({ dir: app, appDir, key, release: release.RELEASE });
    if (!testRun) probeAddon({ runtimeDir: path.join(appDir, 'runtime'), key, release: release.RELEASE });
    say(signed === 'developer-id' ? `   signed with ${SIGNING_NAME}, hardened runtime` : '   signed ad hoc (no Developer ID on this Mac)');
    if (!testRun) checkArch({ app, run });
    const notarise = Boolean(identity) && !args.includes('--no-notarize') && !testRun;
    if (notarise) {
      say('   notarising (Apple checks the app; this takes minutes)');
      say(`   notarised, submission ${notarize({ file: app, work, run })}; ticket stapled`);
      assess({ file: app, run });
    }
    say('4. Zip');
    const packed = pack({ app, out, run });
    say(`\nBuilt ${packed.zip}`);
    say(`  size    ${(packed.entry.size / (1024 * 1024)).toFixed(1)} MB`);
    say(`  sha256  ${packed.entry.sha256}`);
    if (!args.includes('--no-dmg') && !testRun) {
      say('5. Disk image');
      let image = diskImage({ app, out, work, electron: config.electron, run });
      if (identity) {
        run('codesign', ['--force', '--timestamp', '--sign', identity.hash, image.dmg]);
        if (notarise) {
          say('   notarising the disk image');
          notarize({ file: image.dmg, work, run });
          assess({ file: image.dmg, run });
        }
        // Signing and stapling change the image: its checksum and size are taken after.
        image = { ...image, sha256: sha256Of(image.dmg), size: fs.statSync(image.dmg).size };
      }
      say(`\nBuilt ${image.dmg}`);
      say(`  size    ${(image.size / (1024 * 1024)).toFixed(1)} MB`);
      say(`  sha256  ${image.sha256}`);
    }
    fs.rmSync(paths.userPath(work), { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    process.stderr.write(`\nThe build failed: ${error.message}\nThe work folder is kept: ${work}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2));
