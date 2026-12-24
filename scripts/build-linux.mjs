#!/usr/bin/env node
// Builds Call.md for Linux on Ubuntu x64: a Debian package, call.md-<version>-linux-x64.deb (the artifacts publisher names Linux "linux").
//
//   1. The recorder's npm packages (npm ci, without install scripts) and the VideoDB SDK's Linux
//      capture program, from the address and checksum the SDK and release.json name.
//   2. The app folder, as inside the Mac app (assemble() in build-standalone.mjs): boot.js, plugin/,
//      runtime/ and callmd.json.
//   3. electron-builder packs Electron for Linux, puts the app folder in resources/app and the update
//      helper in resources/install-update (build/linux; root's once installed), and makes the .deb.
//
// Copy the .deb into dist/ on the release Mac: scripts/publish-update.mjs makes its update zip and
// latest-linux.json there, as for the Windows installer.
//
// Build on Ubuntu 22.04 so the package also installs on newer releases.
//
// Usage: node scripts/build-linux.mjs [--out <folder>]      (default: dist/)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { extensionLine } from './build-mcpb.mjs';
import { assemble, sha256Of } from './build-standalone.mjs';
import { readAnalyticsKey, analyticsKeyLine } from './lib/analytics-key.mjs';
import { checkArchiveNames, checkProduct, probeAddon, stageAddon } from './lib/disk-package.mjs';
import { checkReleaseSource } from './release-preflight.mjs';
import { PLUGIN_ROOT, PLUGIN_VERSION, MAC_APP_NAME, paths, release } from './lib/common.mjs';
import { PUBLISH_PROJECT } from './lib/publish-target.mjs';

const require = createRequire(import.meta.url);
const { linuxPackageName } = require('../recorder/lib/updates.js');
const SELF = fileURLToPath(import.meta.url);
const BUILDER_TOOLS = path.join(PLUGIN_ROOT, 'build', 'dmg'); // the electron-builder the disk image uses
const RECORDER_DIR = path.join(PLUGIN_ROOT, 'recorder');
const ICON = path.join(PLUGIN_ROOT, 'build', 'icon-512.png');
const UPDATE_HELPER = path.join(PLUGIN_ROOT, 'build', 'linux', 'install-update');
// What the system password prompt says for that helper (pkexec reads it from polkit's actions folder).
const UPDATE_POLICY = path.join(PLUGIN_ROOT, 'build', 'linux', 'io.videodb.callmd.update.policy');
const ARCH = 'x64';
export const LINUX_APP_ID = 'io.videodb.callmd';

export const packageName = (version) => linuxPackageName(version, PUBLISH_PROJECT);

function runner(log) {
  return (cmd, args, { timeoutMs = 10 * 60_000, env = process.env, cwd } = {}) => {
    log(`$ ${cmd} ${args.join(' ')}`);
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, env, cwd, maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw new Error(`${cmd} could not run: ${r.error.code || r.error.message}`);
    if (r.status !== 0) throw new Error(`${cmd} ${r.signal ? `was stopped by ${r.signal}` : `exited with code ${r.status}`}: ${`${r.stdout || ''}\n${r.stderr || ''}`.trim().slice(-1500)}`);
    return r.stdout;
  };
}

/** Step 1: the recorder's packages and the SDK's Linux capture program in node_modules/videodb/bin. */
async function linuxRuntime(work, run, log) {
  const runtime = path.join(work, 'runtime');
  fs.mkdirSync(paths.userPath(runtime), { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(RECORDER_DIR, file), paths.userPath(path.join(runtime, file)));
  if (fs.existsSync(path.join(RECORDER_DIR, 'vendor'))) fs.cpSync(path.join(RECORDER_DIR, 'vendor'), paths.userPath(path.join(runtime, 'vendor')), { recursive: true });
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: runtime, timeoutMs: 30 * 60_000 });
  const sdkDir = path.join(runtime, 'node_modules', 'videodb');
  const release = require(path.join(RECORDER_DIR, 'lib', 'release.js'));
  const Installer = require(path.join(sdkDir, 'lib', 'installer.js'));
  const pkg = JSON.parse(fs.readFileSync(path.join(sdkDir, 'package.json'), 'utf8'));
  const config = release.captureConfig(pkg.binaryConfig, { platform: 'linux', arch: ARCH });
  const installer = new Installer(config);
  installer.platform = 'linux';
  installer.arch = ARCH;
  if (!installer.getExpectedChecksum()) throw new Error('the VideoDB SDK names no Linux capture program');
  log(`   capture ${release.captureVersion(pkg.binaryConfig, { platform: 'linux', arch: ARCH })} from ${installer.getDownloadUrl()}`);
  await installer.install();
  if (!fs.existsSync(installer.getBinaryPath())) throw new Error('the Linux capture program is missing after install');
  return runtime;
}

// Only change the staged copy. In particular, never follow npm links out of the package.
export function installLinuxApp(appDir, appOutDir) {
  const dest = path.join(appOutDir, 'resources', 'app');
  fs.rmSync(paths.userPath(dest), { recursive: true, force: true });
  fs.cpSync(appDir, paths.userPath(dest), { recursive: true, verbatimSymlinks: true });
  const helper = path.join(appOutDir, 'resources', 'install-update');
  function normalize(file) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      fs.chmodSync(paths.userPath(file), 0o755);
      for (const name of fs.readdirSync(file)) normalize(path.join(file, name));
    } else if (stat.isFile()) {
      fs.chmodSync(paths.userPath(file), file === helper || (stat.mode & 0o111) ? 0o755 : 0o644);
    } else {
      throw new Error(`Unexpected file in Linux package: ${file}`);
    }
  }
  normalize(appOutDir);
}

// dpkg-deb --contents lists data.tar without extracting the package as the build user.
export function checkLinuxPackage(deb, run = runner(() => {})) {
  const listing = run('dpkg-deb', ['--contents', deb], { env: { ...process.env, LC_ALL: 'C' } });
  const required = new Set(['call-md', 'resources/install-update', 'resources/app/package.json', 'resources/app/callmd.json']);
  for (const line of listing.split('\n')) {
    const match = line.match(/\s(?:\.\/|\/)?opt\/Call\.md(?:\/(.*))?$/);
    if (!match) continue;
    const name = match[1] || '';
    const mode = line.slice(0, 10);
    const executable = mode[0] === 'd' || /[xs]/.test(mode[3] + mode[6]) ||
      name === 'call-md' || name === 'resources/install-update';
    if (mode[7] !== 'r' || (executable && mode[9] !== 'x')) {
      throw new Error(`Inaccessible Linux package entry: ${line}`);
    }
    required.delete(name);
  }
  if (required.size) throw new Error(`Linux package listing missing: ${[...required].join(', ')}`);
}

/** Every path in the package, from the same listing. A link's target is left out. */
export function linuxPackageNames(listing) {
  return listing.split('\n').filter(Boolean).map((line) => {
    const match = line.match(/^\S+\s+\S+\s+\d+\s+\S+\s+\S+\s(.+)$/);
    if (!match) throw new Error(`Unreadable Linux package entry: ${line}`);
    return line[0] === 'l' ? match[1].split(' -> ')[0] : match[1].split(' link to ')[0];
  });
}

// dpkg keeps the modes of existing directories on upgrade. Keep the builder's
// launcher, sandbox and AppArmor setup, and repair only the two package roots.
export function linuxPostInstall(template) {
  const firstLine = template.indexOf('\n');
  if (!template.startsWith('#!') || firstLine < 0) throw new Error('Unexpected Linux after-install template');
  const repair = `
for dir in '/opt/Call.md' '/opt/Call.md/resources'; do
  [ -d "$dir" ] && [ ! -L "$dir" ] || exit 1
  chmod 0755 "$dir" || exit 1
done
`;
  return template.slice(0, firstLine + 1) + repair + template.slice(firstLine + 1);
}

export function packageConfig({ version, electron, appSource }) {
  return {
    appId: LINUX_APP_ID,
    productName: MAC_APP_NAME,
    copyright: 'VideoDB',
    electronVersion: electron,
    asar: false, // the recorder reads its own files and starts the capture program from resources/app
    npmRebuild: false,
    directories: { output: 'out', app: 'placeholder' },
    afterPack: path.join(path.dirname(appSource), 'after-pack.cjs'),
    extraResources: [{ from: UPDATE_HELPER, to: 'install-update' }],
    linux: {
      target: [{ target: 'deb', arch: [ARCH] }],
      icon: ICON,
      executableName: 'call-md',
      category: 'AudioVideo',
      maintainer: 'VideoDB <support@videodb.io>',
      synopsis: 'Record and take notes on your meetings',
      artifactName: packageName(version),
    },
    deb: {
      afterInstall: path.join(path.dirname(appSource), 'after-install.tpl'),
      fpm: [`${path.join(path.dirname(appSource), path.basename(UPDATE_POLICY))}=/usr/share/polkit-1/actions/io.videodb.callmd.update.policy`],
      depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'libpipewire-0.3-0', 'libpulse0'],
    },
  };
}

async function main(args) {
  checkReleaseSource(PLUGIN_VERSION);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const say = (line) => process.stdout.write(`${line}\n`);
  if (process.platform !== 'linux' || process.arch !== ARCH) {
    process.stderr.write(`The Linux package is built on Ubuntu x64 (this is ${process.platform}-${process.arch}).\n`);
    process.exitCode = 1;
    return;
  }
  const out = path.resolve(flag('--out') || 'dist');
  const work = fs.realpathSync(fs.mkdtempSync(paths.userPath(path.join(os.tmpdir(), 'callmd-linux-'))));
  const run = runner(say);
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(RECORDER_DIR, 'package-lock.json'), 'utf8'));
    const electron = lock.packages['node_modules/electron'].version;
    say(`Building Call.md ${PLUGIN_VERSION} for linux-${ARCH} (Electron ${electron}) in ${work}`);
    say('1. The recorder\'s packages and the capture program, for Linux');
    const runtime = await linuxRuntime(work, run, say);
    say('2. The app folder');
    const appDir = path.join(work, 'app');
    const analytics = readAnalyticsKey();
    const { config, extension } = assemble({ appDir, runtime, analyticsKey: analytics.key, analyticsKeyFile: analytics.key ? analytics.file : null });
    say(`   electron ${config.electron || electron}, videodb ${config.videodb}`);
    say(analyticsKeyLine(analytics, config));
    say(extensionLine(extension));
    const key = `linux-${ARCH}`;
    stageAddon({ root: PLUGIN_ROOT, release: release.RELEASE, key, appDir });
    say('3. Electron for Linux and the package');
    const project = path.join(work, 'package');
    fs.mkdirSync(paths.userPath(path.join(project, 'placeholder')), { recursive: true });
    const meta = { name: 'call-md', productName: MAC_APP_NAME, version: PLUGIN_VERSION, private: true, description: 'Call.md', author: { name: 'VideoDB', email: 'support@videodb.io' }, homepage: 'https://videodb.io' };
    fs.writeFileSync(paths.userPath(path.join(project, 'placeholder', 'package.json')), `${JSON.stringify({ ...meta, main: 'boot.js' }, null, 2)}\n`);
    fs.writeFileSync(paths.userPath(path.join(project, 'package.json')), `${JSON.stringify(meta, null, 2)}\n`);
    const policy = path.join(project, path.basename(UPDATE_POLICY));
    fs.copyFileSync(UPDATE_POLICY, paths.userPath(policy));
    fs.chmodSync(paths.userPath(policy), 0o644);
    fs.writeFileSync(
      paths.userPath(path.join(project, 'after-pack.cjs')),
      `exports.default = async ({ appOutDir }) => {
  const { installLinuxApp } = await import(${JSON.stringify(import.meta.url)});
  installLinuxApp(${JSON.stringify(appDir)}, appOutDir);
};
`,
    );
    const configFile = path.join(project, 'builder.json');
    const buildConfig = packageConfig({ version: PLUGIN_VERSION, electron, appSource: configFile });
    fs.writeFileSync(paths.userPath(configFile), `${JSON.stringify(buildConfig, null, 2)}\n`);
    const builder = path.join(BUILDER_TOOLS, 'node_modules', 'electron-builder', 'cli.js');
    if (!fs.existsSync(builder)) run('npm', ['ci', '--prefix', BUILDER_TOOLS, '--ignore-scripts', '--no-audit', '--no-fund']);
    const template = path.join(BUILDER_TOOLS, 'node_modules', 'app-builder-lib', 'templates', 'linux', 'after-install.tpl');
    fs.writeFileSync(paths.userPath(buildConfig.deb.afterInstall), linuxPostInstall(fs.readFileSync(template, 'utf8')));
    // The packager also creates desktop files and parent directories outside appOutDir.
    // Limit the public umask to that child, leaving the private work tree and key alone.
    run('/bin/sh', ['-c', 'umask 022; exec "$@"', 'builder', process.execPath, builder, '--linux', 'deb', `--${ARCH}`, '--projectDir', project, '--config', configFile, '--publish', 'never'], { timeoutMs: 60 * 60_000 });
    const built = path.join(project, 'out', packageName(PLUGIN_VERSION));
    if (!fs.existsSync(built)) throw new Error(`electron-builder made no ${packageName(PLUGIN_VERSION)}`);
    checkLinuxPackage(built, run);
    const unpacked = path.join(project, 'out', 'linux-unpacked');
    for (const part of ['call-md', 'resources/app/boot.js', 'resources/app/callmd.json', 'resources/app/plugin/recorder/main.js', 'resources/app/runtime/node_modules/videodb/package.json', 'resources/install-update']) {
      if (!fs.existsSync(path.join(unpacked, part))) throw new Error(`the Linux app has no ${part}`);
    }
    const packedApp = path.join(unpacked, 'resources', 'app');
    checkProduct({ dir: unpacked, appDir: packedApp, key, release: release.RELEASE });
    // The same in the finished package, unpacked as dpkg would, and used from there.
    checkArchiveNames(linuxPackageNames(run('dpkg-deb', ['--contents', built], { env: { ...process.env, LC_ALL: 'C' } })));
    const inside = path.join(work, 'inside');
    fs.mkdirSync(paths.userPath(inside));
    run('dpkg-deb', ['--extract', built, inside]);
    const debApp = path.join(inside, 'opt', 'Call.md', 'resources', 'app');
    checkProduct({ dir: inside, appDir: debApp, key, release: release.RELEASE });
    probeAddon({ runtimeDir: path.join(debApp, 'runtime'), key, release: release.RELEASE });
    fs.mkdirSync(paths.userPath(out), { recursive: true });
    const deb = path.join(out, packageName(PLUGIN_VERSION));
    fs.rmSync(paths.userPath(deb), { force: true });
    fs.copyFileSync(built, paths.userPath(deb));
    fs.chmodSync(paths.userPath(deb), 0o644);
    say(`\nBuilt ${deb}`);
    say(`  size    ${(fs.statSync(deb).size / (1024 * 1024)).toFixed(1)} MB`);
    say(`  sha256  ${sha256Of(deb)}`);
    fs.rmSync(paths.userPath(work), { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    process.stderr.write(`\nThe build failed: ${error.message}\nThe work folder is kept: ${work}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2));
