'use strict';

/**
 * The kinds of drive a calls folder can be on. Real exFAT and FAT32 drives: anywhere, the folders named in
 * CALLMD_TEST_VOLUMES (separated as in PATH); on macOS, small disk images made here with CALLMD_TEST_IMAGES=1. Not
 * without being asked: on macOS 26.5 its own FAT32 driver stopped answering while four processes wrote there ("heavy"),
 * and what waits for it can't be ended before a restart. Use a test computer for that.
 * Each case runs in its own process with its temporary folder on that drive.
 *   CALLMD_TEST_VOLUMES="E:\;F:\" node --test test/drives.test.js
 * CALLMD_TEST_REMOUNT is a command that mounts such a drive again, between a crash and the next launch
 * and during a recording.
 * It runs in sh, or in cmd on Windows, with the drive's folder in CALLMD_VOLUME.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execSync, spawnSync } = require('node:child_process');

const mounted = [], images = new Map();
function image(name, type) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-')));
  const file = path.join(root, name + '.dmg'), at = path.join(root, 'drive');
  fs.mkdirSync(at);
  execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '64m', '-fs', type, '-volname', 'CALLMD', file]);
  // Not shown in Finder or on the desktop.
  execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', at, file]);
  mounted.push(at);
  images.set(at, file);
  return at;
}

/** The command that takes the drive out and puts it back, where that is possible. */
function remounts(drive) {
  const at = drive.at(), file = images.get(at);
  if (file) return `/usr/bin/hdiutil detach -quiet '${at}' && /usr/bin/hdiutil attach -quiet -nobrowse -noautoopen -mountpoint '${at}' '${file}'`;
  return (drive.given && process.env.CALLMD_TEST_REMOUNT) || '';
}

const drives = [
  { name: 'this disk', at: () => os.tmpdir(), kind: 'steady' },
  { name: 'a fake exFAT drive on macOS', at: () => os.tmpdir(), fake: 'mac', kind: 'plain' },
  { name: 'a fake FAT32 drive on Windows', at: () => os.tmpdir(), fake: 'windows', kind: 'plain' },
  ...(process.platform === 'win32' ? [] : [ // these show in a file's mode
    { name: 'a fake FAT32 drive on Linux', at: () => os.tmpdir(), fake: 'linux', kind: 'plain' },
    { name: 'a fake FAT32 drive on Linux mounted for its owner only', at: () => os.tmpdir(), fake: 'private', kind: 'plain' },
  ]),
  ...(process.platform === 'win32' ? [] : [{ name: 'a fake share on Windows that gives a call another number', at: () => os.tmpdir(), fake: 'share', kind: 'plain' }]),
  { name: 'a fake drive that cannot say a real path', at: () => os.tmpdir(), fake: 'nameless', kind: 'plain' },
  { name: 'a drive where nothing can be tried out', at: () => os.tmpdir(), fake: 'refuses', kind: 'plain' },
  ...(process.platform === 'darwin' && process.env.CALLMD_TEST_IMAGES === '1' ? [
    { name: 'a real exFAT drive', at: () => image('exfat', 'ExFAT'), kind: 'plain' },
    { name: 'a real FAT32 drive', at: () => image('fat32', 'MS-DOS FAT32'), kind: 'plain' },
  ] : []),
  ...(process.env.CALLMD_TEST_VOLUMES || '').split(path.delimiter).filter(Boolean).map(at => ({ name: 'the drive at ' + at, at: () => at, given: true })),
].map(drive => {
  let root;
  return { ...drive, at: () => root ??= drive.at() };
});

/** Runs cases of drive-case.cjs one after another in one calls folder on a drive. A drive is mounted again before "sweep". */
function onDrive(drive, names, timeout = 120000) {
  const temp = fs.mkdtempSync(path.join(drive.at(), 'callmd-'));
  try {
    let run, output = '';
    const CALLMD_REMOUNT = remounts(drive), CALLMD_VOLUME = drive.at();
    for (const name of names) {
      if (name === 'sweep' && CALLMD_REMOUNT) execSync(CALLMD_REMOUNT, { stdio: 'inherit', env: { ...process.env, CALLMD_VOLUME } });
      run = spawnSync(process.execPath, [path.join(__dirname, 'drive-case.cjs'), name], {
        env: { ...process.env, CALL_MD_DEV: '1', CALL_MD_ANALYTICS: '0', TMPDIR: temp, TEMP: temp, TMP: temp, HOME: path.join(temp, 'home'),
          CALL_MD_MEETINGS_DIR: path.join(temp, 'calls'), CALL_MD_DATA: path.join(temp, 'data'), CALLMD_FAKE_DRIVE: drive.fake || '', CALLMD_REMOUNT, CALLMD_VOLUME },
        encoding: 'utf8', timeout,
      });
      output += run.stdout + run.stderr;
      if (run.status !== 0) break;
    }
    return { status: run.status, output };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

function detach() {
  for (const at of mounted.splice(0)) {
    try { execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', at]); }
    catch { execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', at]); }
  }
}
process.prependListener('exit', detach); // before temp.cjs removes the folder it is mounted in

module.exports = { drives, onDrive, detach };
