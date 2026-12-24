#!/usr/bin/env node
// Builds Call.md for Windows on a Mac: a per-user installer, call.md-<version>-win-x64.exe (the artifacts publisher names Windows "win").
//
//   1. The recorder's npm packages for Windows (npm ci, without install scripts: there is nothing
//      native in them besides Electron, which electron-builder brings) and the VideoDB SDK's Windows
//      capture program, from the address and checksum the SDK names.
//   2. The app folder, as inside the Mac app (assemble() in build-standalone.mjs): boot.js, plugin/,
//      runtime/ and callmd.json.
//   3. electron-builder packs Electron for Windows (checked against Electron's SHASUMS256.txt) with
//      the Call.md icon and version, puts the app folder in resources/app, and makes a one-click
//      installer into %LOCALAPPDATA%\Programs\call-md that needs no administrator.
//
// The installer is not code-signed (no Windows certificate yet), so SmartScreen warns the first time.
//
// Usage: node scripts/build-windows.mjs [--out <folder>]      (default: dist/)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { extensionLine } from './build-mcpb.mjs';
import { assemble, sha256Of, APP_ICON } from './build-standalone.mjs';
import { readAnalyticsKey, analyticsKeyLine } from './lib/analytics-key.mjs';
import { checkProduct, openInstaller, stageAddon } from './lib/disk-package.mjs';
import { checkReleaseSource } from './release-preflight.mjs';
import { PLUGIN_ROOT, PLUGIN_VERSION, MAC_APP_NAME, paths, release } from './lib/common.mjs';
import { PUBLISH_PROJECT } from './lib/publish-target.mjs';

const require = createRequire(import.meta.url);
const SELF = fileURLToPath(import.meta.url);
const BUILDER_TOOLS = path.join(PLUGIN_ROOT, 'build', 'dmg'); // the electron-builder the disk image uses
const RECORDER_DIR = path.join(PLUGIN_ROOT, 'recorder');
const CACHE = path.join(paths.userHome(), 'Library', 'Caches', 'call-md-release');
const { winInstallerName } = require('../recorder/lib/updates.js');
const ARCH = 'x64';
export const UNINSTALL_NSH = path.join(PLUGIN_ROOT, 'build', 'windows', 'uninstall.nsh');
// The AppUserModelID main.js sets (APP_ID): the installer's Start Menu shortcut carries it, so Windows shows Call.md's notifications.
export const WINDOWS_APP_ID = 'io.videodb.callmd';

export function installerName(version) {
  return winInstallerName(version, PUBLISH_PROJECT);
}

function runner(log) {
  return (cmd, args, { timeoutMs = 10 * 60_000, env = process.env, cwd } = {}) => {
    log(`$ ${cmd} ${args.join(' ')}`);
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, env, cwd, maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw new Error(`${cmd} could not run: ${r.error.code || r.error.message}`);
    if (r.status !== 0) throw new Error(`${cmd} ${r.signal ? `was stopped by ${r.signal}` : `exited with code ${r.status}`}: ${`${r.stdout || ''}\n${r.stderr || ''}`.trim().slice(-1500)}`);
    return r.stdout;
  };
}

function get(url, to) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': 'call-md-release-build' }, timeout: 120_000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return get(new URL(res.headers.location, url).toString(), to).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const out = fs.createWriteStream(paths.userPath(to));
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(to)));
      out.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`${url} stalled`)));
    req.on('error', reject);
  });
}

/** Electron for Windows, kept in the cache once its SHA-256 matches Electron's SHASUMS256.txt. Returns the folder holding the zip. */
async function electronZip(version, log) {
  const name = `electron-v${version}-win32-${ARCH}.zip`;
  const base = `https://github.com/electron/electron/releases/download/v${version}`;
  fs.mkdirSync(paths.userPath(CACHE), { recursive: true });
  const sums = path.join(CACHE, `electron-v${version}-SHASUMS256.txt`);
  if (!fs.existsSync(sums)) await get(`${base}/SHASUMS256.txt`, sums);
  const line = fs.readFileSync(sums, 'utf8').split('\n').find((l) => l.trim().endsWith(`*${name}`));
  if (!line) throw new Error(`Electron's SHASUMS256.txt has no ${name}`);
  const want = line.trim().split(/\s+/)[0];
  const zip = path.join(CACHE, name);
  if (!fs.existsSync(zip) || sha256Of(zip) !== want) {
    log(`   downloading ${name}`);
    const part = `${zip}.part`;
    await get(`${base}/${name}`, part);
    if (sha256Of(part) !== want) throw new Error(`${name} arrived damaged (SHA-256 does not match Electron's)`);
    fs.renameSync(paths.userPath(part), paths.userPath(zip));
  }
  return CACHE;
}

/** Step 1: the recorder's packages for Windows, and the SDK's Windows capture program in node_modules/videodb/bin. */
async function windowsRuntime(work, run, log) {
  const runtime = path.join(work, 'runtime');
  fs.mkdirSync(paths.userPath(runtime), { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(RECORDER_DIR, file), paths.userPath(path.join(runtime, file)));
  // A package the lockfile takes from recorder/vendor (the SDK before its release) goes along, as install-runtime.mjs does.
  if (fs.existsSync(path.join(RECORDER_DIR, 'vendor'))) fs.cpSync(path.join(RECORDER_DIR, 'vendor'), paths.userPath(path.join(runtime, 'vendor')), { recursive: true });
  const env = { ...process.env, npm_config_platform: 'win32', npm_config_arch: ARCH, npm_config_os: 'win32', npm_config_cpu: ARCH };
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: runtime, env, timeoutMs: 30 * 60_000 });
  const sdkDir = path.join(runtime, 'node_modules', 'videodb');
  const release = require(path.join(RECORDER_DIR, 'lib', 'release.js'));
  const Installer = require(path.join(sdkDir, 'lib', 'installer.js'));
  const pkg = JSON.parse(fs.readFileSync(path.join(sdkDir, 'package.json'), 'utf8'));
  const config = release.captureConfig(pkg.binaryConfig, { platform: 'win32', arch: ARCH });
  const installer = new Installer(config);
  installer.platform = 'win32';
  installer.arch = ARCH;
  if (!installer.getExpectedChecksum()) throw new Error('the VideoDB SDK names no Windows capture program');
  log(`   capture ${release.captureVersion(pkg.binaryConfig, { platform: 'win32', arch: ARCH })} from ${installer.getDownloadUrl()}`);
  await installer.install();
  for (const file of ['capture.exe', 'recorder.dll']) {
    if (!fs.existsSync(path.join(installer.binDir, file))) throw new Error(`the Windows capture program has no ${file}`);
  }
  return runtime;
}

/** electron-builder's settings: Electron for Windows around a placeholder; afterPack puts the real app folder in. */
export function installerConfig({ version, electron, electronDist, icon, appSource }) {
  return {
    appId: WINDOWS_APP_ID,
    productName: MAC_APP_NAME,
    copyright: 'VideoDB',
    electronVersion: electron,
    electronDist,
    asar: false, // the recorder reads its own files and starts capture.exe from resources/app
    npmRebuild: false,
    directories: { output: 'out', app: 'placeholder' },
    afterPack: path.join(path.dirname(appSource), 'after-pack.cjs'),
    win: { target: [{ target: 'nsis', arch: [ARCH] }], icon, executableName: MAC_APP_NAME, artifactName: installerName(version) },
    nsis: {
      oneClick: true,
      installerIcon: icon,
      installerHeaderIcon: icon,
      uninstallerIcon: icon,
      uninstallDisplayName: MAC_APP_NAME,
      uninstallUrlHelp: `https://github.com/video-db/call.md/blob/release/${version}/docs/guide.md`,
      uninstallUrlInfoAbout: `https://github.com/video-db/call.md/tree/release/${version}#readme`,
      perMachine: false,
      allowElevation: false,
      runAfterFinish: true,
      createDesktopShortcut: false,
      createStartMenuShortcut: true,
      shortcutName: MAC_APP_NAME,
      deleteAppDataOnUninstall: false, // the person's meetings and sign-in stay unless they remove them
      include: UNINSTALL_NSH, // removes the Call.md skill added to Claude Code or Codex, only Call.md's (build/windows/uninstall.nsh)
      artifactName: installerName(version),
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
  if (process.platform !== 'darwin') {
    process.stderr.write(`The Windows installer is built on a Mac (this is ${process.platform}-${process.arch}).\n`);
    process.exitCode = 1;
    return;
  }
  const out = path.resolve(flag('--out') || 'dist');
  const work = fs.realpathSync(fs.mkdtempSync(paths.userPath(path.join(os.tmpdir(), 'callmd-windows-'))));
  const run = runner(say);
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(RECORDER_DIR, 'package-lock.json'), 'utf8'));
    const electron = lock.packages['node_modules/electron'].version;
    say(`Building Call.md ${PLUGIN_VERSION} for win32-${ARCH} (Electron ${electron}) in ${work}`);
    say('1. The recorder\'s packages and the capture program, for Windows');
    const runtime = await windowsRuntime(work, run, say);
    say('2. The app folder');
    const appDir = path.join(work, 'app');
    const analytics = readAnalyticsKey();
    const { config, extension } = assemble({ appDir, runtime, analyticsKey: analytics.key, analyticsKeyFile: analytics.key ? analytics.file : null });
    say(`   electron ${config.electron || electron}, videodb ${config.videodb}`);
    say(analyticsKeyLine(analytics, config));
    say(extensionLine(extension));
    const key = `win32-${ARCH}`;
    stageAddon({ root: PLUGIN_ROOT, release: release.RELEASE, key, appDir });
    say('3. Electron for Windows and the installer');
    const electronDist = await electronZip(electron, say);
    const project = path.join(work, 'installer');
    fs.mkdirSync(paths.userPath(path.join(project, 'placeholder')), { recursive: true });
    fs.writeFileSync(paths.userPath(path.join(project, 'placeholder', 'package.json')), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version: PLUGIN_VERSION, private: true, description: 'Call.md', author: 'VideoDB', main: 'boot.js' }, null, 2)}\n`);
    fs.writeFileSync(paths.userPath(path.join(project, 'package.json')), `${JSON.stringify({ name: 'call-md', productName: MAC_APP_NAME, version: PLUGIN_VERSION, private: true, description: 'Call.md', author: 'VideoDB' }, null, 2)}\n`);
    const builder = path.join(BUILDER_TOOLS, 'node_modules', 'electron-builder', 'cli.js');
    if (!fs.existsSync(builder)) run('npm', ['ci', '--prefix', BUILDER_TOOLS, '--ignore-scripts', '--no-audit', '--no-fund']);
    // NSIS needs an actual multi-resolution ICO for the progress window. Reuse the pinned builder's converter.
    const { runIconsTool } = require(path.join(BUILDER_TOOLS, 'node_modules/app-builder-lib/out/toolsets/icons.js'));
    await runIconsTool({ inputFile: APP_ICON, outputFormat: 'ico', outDir: project });
    const icon = path.join(project, 'icon.ico');
    // afterPack: resources/app becomes the app folder built in step 2.
    fs.writeFileSync(
      paths.userPath(path.join(project, 'after-pack.cjs')),
      `const fs = require('fs');\nconst path = require('path');\nconst paths = require(${JSON.stringify(path.join(RECORDER_DIR, 'lib', 'paths.js'))});\nexports.default = async (context) => {\n  const dest = path.join(context.appOutDir, 'resources', 'app');\n  fs.rmSync(paths.userPath(dest), { recursive: true, force: true });\n  fs.cpSync(${JSON.stringify(appDir)}, paths.userPath(dest), { recursive: true });\n};\n`,
    );
    const configFile = path.join(project, 'builder.json');
    fs.writeFileSync(paths.userPath(configFile), `${JSON.stringify(installerConfig({ version: PLUGIN_VERSION, electron, electronDist, icon, appSource: configFile }), null, 2)}\n`);
    run(process.execPath, [builder, '--win', 'nsis', `--${ARCH}`, '--projectDir', project, '--config', configFile, '--publish', 'never'], { timeoutMs: 60 * 60_000 });
    const built = path.join(project, 'out', installerName(PLUGIN_VERSION));
    if (!fs.existsSync(built)) throw new Error(`electron-builder made no ${installerName(PLUGIN_VERSION)}`);
    // What went in, checked in the unpacked copy electron-builder leaves beside the installer.
    const unpacked = path.join(project, 'out', 'win-unpacked');
    for (const part of [`${MAC_APP_NAME}.exe`, 'resources/app/boot.js', 'resources/app/callmd.json', 'resources/app/plugin/recorder/main.js', 'resources/app/runtime/node_modules/videodb/bin/capture.exe']) {
      if (!fs.existsSync(path.join(unpacked, part))) throw new Error(`the Windows app has no ${part}`);
    }
    const packedApp = path.join(unpacked, 'resources', 'app');
    checkProduct({ dir: unpacked, appDir: packedApp, key, release: release.RELEASE });
    const { getPath7za } = require(path.join(BUILDER_TOOLS, 'node_modules/app-builder-lib/out/toolsets/7zip.js'));
    const inside = path.join(work, 'inside');
    fs.mkdirSync(paths.userPath(inside));
    checkProduct({ ...openInstaller({ exe: built, to: inside, sevenZip: await getPath7za(), run }), key, release: release.RELEASE });
    say('   the disk addon is the pinned one, in the app and in the finished installer; it still has to be used on Windows itself before a release');
    fs.mkdirSync(paths.userPath(out), { recursive: true });
    const exe = path.join(out, installerName(PLUGIN_VERSION));
    fs.rmSync(paths.userPath(exe), { force: true });
    fs.renameSync(paths.userPath(built), paths.userPath(exe));
    say(`\nBuilt ${exe}`);
    say(`  size    ${(fs.statSync(exe).size / (1024 * 1024)).toFixed(1)} MB`);
    say(`  sha256  ${sha256Of(exe)}`);
    fs.rmSync(paths.userPath(work), { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    process.stderr.write(`\nThe build failed: ${error.message}\nThe work folder is kept: ${work}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2));
