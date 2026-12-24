'use strict';

/**
 * The kinds of drive a calls folder can be on. Real exFAT and FAT32 drives: on macOS, small disk
 * images made here; anywhere, the folders named in CALLMD_TEST_VOLUMES (separated as in PATH).
 * Each case runs in its own process with its temporary folder on that drive.
 *   CALLMD_TEST_VOLUMES="E:\;F:\" node --test test/drives.test.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const mounted = [];
function image(name, type) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-')));
  const file = path.join(root, name + '.dmg'), at = path.join(root, 'drive');
  fs.mkdirSync(at);
  execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '64m', '-fs', type, '-volname', 'CALLMD', file]);
  // Not shown in Finder or on the desktop.
  execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', at, file]);
  mounted.push(at);
  return at;
}

const drives = [
  { name: 'this disk', at: () => os.tmpdir() },
  { name: 'a drive that renumbers files and keeps companion files', at: () => os.tmpdir(), fake: true },
  ...(process.platform === 'darwin' ? [
    { name: 'a real exFAT drive', at: () => image('exfat', 'ExFAT') },
    { name: 'a real FAT32 drive', at: () => image('fat32', 'MS-DOS FAT32') },
  ] : []),
  ...(process.env.CALLMD_TEST_VOLUMES || '').split(path.delimiter).filter(Boolean).map(at => ({ name: 'the drive at ' + at, at: () => at })),
].map(drive => {
  let root;
  return { ...drive, at: () => root ??= drive.at() };
});

/** Runs one named case of drive-case.cjs on a drive. */
function onDrive(drive, name, timeout = 120000) {
  const temp = fs.mkdtempSync(path.join(drive.at(), 'callmd-'));
  try {
    const run = spawnSync(process.execPath, [path.join(__dirname, 'drive-case.cjs'), name], {
      env: { ...process.env, CALL_MD_DEV: '1', CALL_MD_ANALYTICS: '0', TMPDIR: temp, TEMP: temp, TMP: temp, HOME: path.join(temp, 'home'),
        CALL_MD_MEETINGS_DIR: path.join(temp, 'calls'), CALL_MD_DATA: path.join(temp, 'data'), CALLMD_FAKE_DRIVE: drive.fake ? '1' : '' },
      encoding: 'utf8', timeout,
    });
    return { status: run.status, output: run.stdout + run.stderr };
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
