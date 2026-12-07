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
//   3. The app gets this version in its Info.plist and is signed again, with the same fixed
//      identity as before, so macOS keeps its permissions from one version to the next.
//   4. It is zipped as Call.md-<version>-mac-<arch>.zip, which is what the updater downloads
//      (scripts/publish-update.mjs).
//   5. The disk image people install from, Call.md-<version>-mac-<arch>.dmg: the signed app and an
//      Applications link, laid out as Call.md 1.1.0's. electron-builder, pinned
//      in build/dmg/, only wraps the finished app; it never signs or changes it. The app is checked
//      again inside the mounted image.
//
// The app carries no Apple Developer ID signature and is not notarized, so macOS holds back a copy
// downloaded in a browser the first time: see the release notes for maintainers.
//
// Usage: node scripts/build-standalone.mjs [--out <folder>] [--no-dmg]      (default: dist/)
//
// Intel: run it with an Intel Node under Rosetta, with that Node first on PATH; the build also sets
// npm_config_arch, so npm and the downloads it starts are Intel too. The build refuses an app whose Electron is
// not built for the processor it is named for.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signingIdentity, withSigningKeychain, SIGNING_HOME } from './lib/signing.mjs';
import { PLUGIN_ROOT, PLUGIN_VERSION, MAC_APP_NAME, MAC_BUNDLE_ID, BOOT_CONFIG, APP_IDENTITY_REQUIREMENT, store, runtimeState, runtimeElectron, installStatus, installLogFile, appsDir } from './lib/common.mjs';

const SELF = fileURLToPath(import.meta.url);
const INSTALLER = path.join(PLUGIN_ROOT, 'scripts', 'install-runtime.mjs');

/** What of the plugin goes into the app: what the recorder, the CLI and the tools need, and the papers. No tests, no docs. */
export const PLUGIN_PARTS = ['.claude-plugin', '.mcp.json', 'hooks', 'monitors', 'recorder', 'scripts', 'skills', 'LICENSE', 'README.md', 'CHANGELOG.md'];
/** Left out of the copy, wherever they are: tests, a developer's own files, and anything hidden that is not named above. */
const SKIPPED_NAMES = new Set(['test', 'node_modules', '.dev-data', '.git', '.DS_Store']);
/** Release tools, used on the Mac that builds a release and never by the app: left out of it. */
export const RELEASE_ONLY = new Set(['scripts/build-standalone.mjs', 'scripts/build-windows.mjs', 'scripts/build-linux.mjs', 'scripts/publish-update.mjs', 'scripts/release-preflight.mjs', 'scripts/release-cleanup.mjs', 'scripts/lib/signing.mjs', 'scripts/lib/publish-target.mjs']);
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
  fs.rmSync(project, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version, private: true, description: 'Call.md', author: 'VideoDB' }, null, 2)}\n`);
  const configFile = path.join(project, 'builder.json');
  fs.writeFileSync(configFile, `${JSON.stringify(diskImageConfig({ version, arch, electron }), null, 2)}\n`);
  // Under Rosetta (an Intel build on Apple silicon) this takes well over the usual 10 minutes.
  run(process.execPath, [builder, '--mac', 'dmg', `--${arch}`, '--prepackaged', app, '--projectDir', project, '--config', configFile, '--publish', 'never'], { timeoutMs: 60 * 60_000 });
  const built = path.join(project, 'out', diskImageName(version, arch));
  if (!fs.existsSync(built)) throw new Error(`electron-builder made no ${diskImageName(version, arch)}`);
  fs.mkdirSync(out, { recursive: true });
  const dmg = path.join(out, diskImageName(version, arch));
  fs.rmSync(dmg, { force: true });
  fs.renameSync(built, dmg);

  const requirement = designatedRequirement(app, run);
  const mount = fs.mkdtempSync(path.join(work, 'mount-'));
  run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg]);
  try {
    const inside = path.join(mount, `${MAC_APP_NAME}.app`);
    const link = path.join(mount, 'Applications');
    if (!fs.existsSync(inside)) throw new Error(`the disk image holds no ${MAC_APP_NAME}.app`);
    if (!fs.lstatSync(link).isSymbolicLink() || fs.readlinkSync(link) !== '/Applications') throw new Error('the disk image has no Applications link');
    run('codesign', ['--verify', '--deep', '--strict', `-R=${requirement}`, inside]);
  } finally {
    run('hdiutil', ['detach', '-quiet', mount]);
  }
  return { dmg, sha256: sha256Of(dmg), size: fs.statSync(dmg).size };
}

/** "identifier … and certificate root = H\"…\"", as codesign states the app's designated requirement. */
function designatedRequirement(app, run) {
  const text = run('codesign', ['-d', '-r-', app]);
  const line = text.split('\n').find((l) => l.startsWith('designated => '));
  if (!line) throw new Error(`codesign states no designated requirement for ${app}`);
  return line.slice('designated => '.length).trim();
}

function copyTree(src, dest, skip) {
  fs.cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true, // links inside a package stay links to the same place inside it
    filter: (from) => !skip(from),
  });
}

/**
 * Step 2: turn a Call.md.app built by the plugin into the standalone app, on disk. Works on any
 * system (the tests run it on Linux). Returns { appDir, config }.
 */
export function assemble({ app, appDir: into = null, pluginRoot = PLUGIN_ROOT, runtime, version = PLUGIN_VERSION, now = new Date() }) {
  // into: the folder itself, for the Windows build (scripts/build-windows.mjs), which has no Contents/.
  const appDir = into || path.join(app, 'Contents', 'Resources', 'app');
  if (!into && !fs.existsSync(path.join(app, 'Contents'))) throw new Error(`${app} is not an app`);
  if (!fs.existsSync(path.join(runtime, 'node_modules', 'videodb', 'package.json'))) throw new Error(`the VideoDB SDK is missing from ${runtime}`);
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'package.json'), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version, private: true, main: 'boot.js' }, null, 2)}\n`);
  fs.copyFileSync(path.join(pluginRoot, 'recorder', 'boot', 'standalone.js'), path.join(appDir, 'boot.js'));

  const plugin = path.join(appDir, 'plugin');
  fs.mkdirSync(plugin);
  for (const part of PLUGIN_PARTS) {
    const from = path.join(pluginRoot, part);
    if (!fs.existsSync(from)) throw new Error(`${part} is missing from the plugin`);
    copyTree(from, path.join(plugin, part), (file) => file !== from && (SKIPPED_NAMES.has(path.basename(file)) || RELEASE_ONLY.has(path.relative(pluginRoot, file).split(path.sep).join('/'))));
  }

  const modules = path.join(runtime, 'node_modules');
  const out = path.join(appDir, 'runtime');
  fs.mkdirSync(out);
  // main.js asks for the SDK from here; the lock says exactly which packages these are.
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(pluginRoot, 'recorder', file), path.join(out, file));
  copyTree(modules, path.join(out, 'node_modules'), (file) => path.dirname(file) === modules && SKIPPED_MODULES.has(path.basename(file)));

  const sdk = store.readJson(path.join(modules, 'videodb', 'package.json')) || {};
  const config = {
    standalone: true,
    version,
    electron: runtimeElectron(runtime),
    videodb: typeof sdk.version === 'string' ? sdk.version : null,
    built_at: now.toISOString(),
  };
  // How the plugin knows this app (standaloneApp in scripts/lib/common.mjs), and the starter that it is whole.
  fs.writeFileSync(path.join(appDir, BOOT_CONFIG), `${JSON.stringify(config, null, 2)}\n`);
  return { appDir, config };
}

function runner(log) {
  return (cmd, args, { timeoutMs = 10 * 60_000 } = {}) => {
    log(`$ ${cmd} ${args.join(' ')}`);
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs });
    if (r.error) throw new Error(`${cmd} could not run: ${r.error.code || r.error.message}`);
    if (r.status !== 0) throw new Error(`${cmd} ${r.signal ? `was stopped by ${r.signal}` : `exited with code ${r.status}`}: ${(r.stderr || '').trim().slice(-400)}`);
    return r.stdout;
  };
}

/**
 * Step 3: the version macOS shows for the app, and its signature.
 *   identity: { hash, keychain } of Call.md's release certificate (scripts/lib/signing.mjs), or null.
 * With the certificate: every part (Electron's helpers, the capture program and its library, any
 * native module in Contents/Resources) is signed with it under the hardened runtime and build/entitlements.mac.plist, so the app's
 * designated requirement is the certificate. Without it: ad hoc with a fixed identifier, as the
 * app the plugin builds on a person's Mac.
 */
export function finish({ app, version = PLUGIN_VERSION, run, identity = null, entitlements = ENTITLEMENTS }) {
  const plist = path.join(app, 'Contents', 'Info.plist');
  // The Call.md icon (Call.md 1.1.0's), in place of Electron's: Finder, the Dock and the permission prompts show it.
  if (fs.existsSync(APP_ICON) && fs.existsSync(path.join(app, 'Contents', 'Resources'))) {
    fs.copyFileSync(APP_ICON, path.join(app, 'Contents', 'Resources', 'Call.md.icns'));
    run('plutil', ['-replace', 'CFBundleIconFile', '-string', 'Call.md.icns', plist]);
  }
  run('plutil', ['-replace', 'CFBundleShortVersionString', '-string', version, plist]);
  run('plutil', ['-replace', 'CFBundleVersion', '-string', version, plist]);
  run('xattr', ['-cr', app]);
  if (identity) {
    // codesign --deep signs Contents/Frameworks but never looks in Contents/Resources, where the
    // capture program and any native module sit; left ad hoc they are not the app's, and macOS may
    // attribute capture to them on their own (Record.md's afterPack.js). Inside out: those first.
    for (const code of nestedCode(app)) {
      run('codesign', ['--force', ...(code.endsWith('.app') ? ['--deep'] : []), '--options', 'runtime', '--timestamp=none', '--entitlements', entitlements, '--keychain', identity.keychain, '--sign', identity.hash, code]);
    }
    run('codesign', ['--force', '--deep', '--options', 'runtime', '--timestamp=none', '--entitlements', entitlements, '--keychain', identity.keychain, '--sign', identity.hash, app]);
    run('codesign', ['--verify', '--deep', '--strict', app]);
    return 'certificate';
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

/**
 * The code inside Contents/Resources that needs a signature of its own: app bundles (the capture
 * program's VideoDBCapture.app, signed whole) and loose Mach-O files (native modules, libraries).
 * Empty when the folder is not there.
 */
export function nestedCode(app) {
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
        if (e.name.endsWith('.app')) out.push(p);
        else walk(p);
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
        if (MACH_O.has(magic)) out.push(p);
      }
    }
  };
  walk(path.join(app, 'Contents', 'Resources'));
  return out.sort();
}

/**
 * The certificate a release build signs with: Call.md's own when this Mac has it, as Record.md does.
 * CALL_MD_LOCAL_SIGN=1 makes it required; CALL_MD_ADHOC=1 builds ad hoc whatever this Mac has.
 */
function releaseIdentity() {
  // Tests (node --test) build ad hoc on any Mac, so what they check never depends on this Mac's keychain.
  if (process.env.CALL_MD_ADHOC === '1' || process.env.NODE_TEST_CONTEXT) return null;
  const identity = signingIdentity();
  if (!identity && process.env.CALL_MD_LOCAL_SIGN === '1') throw new Error(`CALL_MD_LOCAL_SIGN=1, but this Mac has no "Call.md Release Signing" certificate in ${SIGNING_HOME}.`);
  return identity;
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
  fs.mkdirSync(out, { recursive: true });
  const file = archiveName(version, arch);
  const zip = path.join(out, file);
  fs.rmSync(zip, { force: true });
  // ditto keeps what an app needs (links, permissions, extended attributes) and makes a zip macOS opens as is.
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
  const entry = { file, sha256: sha256Of(zip), size: fs.statSync(zip).size };
  return { zip, entry };
}

async function main(args) {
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
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-standalone-')));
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
    const { config } = assemble({ app, runtime: rt.dir });
    say(`   electron ${config.electron}, videodb ${config.videodb}`);
    say('3. Version and signature');
    const identity = releaseIdentity();
    const signed = withSigningKeychain(identity, () => finish({ app, run, identity }));
    console.log(signed === 'certificate' ? '   signed with Call.md Release Signing, hardened runtime' : '   signed ad hoc (no Call.md certificate on this Mac)');
    // Tests (node --test) build from a stand-in Electron, which is no Mach-O and makes no disk image worth checking.
    const testRun = Boolean(process.env.NODE_TEST_CONTEXT);
    if (!testRun) checkArch({ app, run });
    say('4. Zip');
    const packed = pack({ app, out, run });
    say(`\nBuilt ${packed.zip}`);
    say(`  size    ${(packed.entry.size / (1024 * 1024)).toFixed(1)} MB`);
    say(`  sha256  ${packed.entry.sha256}`);
    if (!args.includes('--no-dmg') && !testRun) {
      say('5. Disk image');
      const image = diskImage({ app, out, work, electron: config.electron, run });
      say(`\nBuilt ${image.dmg}`);
      say(`  size    ${(image.size / (1024 * 1024)).toFixed(1)} MB`);
      say(`  sha256  ${image.sha256}`);
    }
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    process.stderr.write(`\nThe build failed: ${error.message}\nThe work folder is kept: ${work}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2));
