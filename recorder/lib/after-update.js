'use strict';

/**
 * Starting after an update, following Record.md's src/main/after-update.js and
 * Call.md 1.1.0's. macOS ties Screen & System Audio Recording to a build's
 * signature. When a new build is signed differently (a new certificate, as
 * the build-signing work brings), the entry made for the earlier build no
 * longer applies, while System Settings still shows Call.md switched on, and
 * turning it off and on does not help. Call.md then clears its own entry so
 * setup asks afresh. Only this app's entry, only Screen Recording, and no
 * administrator rights; nothing happens when the permission still works.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const P = require('./paths');
const path = require('path');

const RECORDER_ID = 'io.videodb.callmd.recorder'; // 2.0.0 through 2.0.5
const BUNDLE_ID = 'com.videodb.call-md'; // 1.x and 2.0.6 onward

/** A missing grant after an upgrade may belong to the previous bundle ID even when Settings shows Call.md enabled. */
async function afterUpdate({ version, lastVersion, team, lastTeam, packaged, screenStatus, saveVersion, reset = resetScreen }) {
  // A reinstall can lose the version history while macOS keeps the previous signature's entry.
  const firstForTeam = packaged && team && team !== lastTeam;
  if (lastVersion === version && !firstForTeam) return [];
  const askAgain = Boolean(packaged && (firstForTeam || lastVersion) && screenStatus() !== 'granted');
  // Nothing is reset unless the version that asked for it was saved (false: it could not be): else it would be reset
  // again at every launch.
  if (saveVersion(version, askAgain) === false || !askAgain) return [];

  // 2.0.6 changed identity but left 2.0.5's row behind. A direct upgrade and an upgrade through 2.0.6 both need this.
  const ids = /^2\.0\.[0-6]$/.test(lastVersion) ? [RECORDER_ID, BUNDLE_ID] : [BUNDLE_ID];
  const results = [];
  for (const id of ids) {
    const cleared = await reset(id);
    results.push({ id, cleared });
  }
  return results;
}

async function resetScreen(id) {
  // macOS may reject a scoped reset once the old bundle is gone. Never fall back to resetting other apps.
  return (await run('/usr/bin/tccutil', ['reset', 'ScreenCapture', id])) !== null;
}

/**
 * Once, at a start without Screen & System Audio Recording: the entries of Call.md 2.0.0 to 2.0.5
 * (io.videodb.callmd.recorder) are cleared, whatever the data folder says. Someone who removed 2.0.4 and its
 * data, then installed this version, has no last_version, so afterUpdate cannot identify the old bundle and its entry stays
 * switched on in System Settings under the name Call.md while this app is not allowed. macOS clears an entry
 * only while it still knows the app (tccutil: "No such bundle identifier" once it is deleted), so this runs
 * at launch, before the clean-up moves an old copy to the Trash. Resolves to { ScreenCapture, Microphone }:
 * whether each was cleared; null when there was nothing to do.
 *   checked: it ran before; packaged; screenStatus(); markChecked(); reset(service): for the tests
 */
async function resetEarlierBuild({ checked, packaged, screenStatus, markChecked, reset = (service) => run('/usr/bin/tccutil', ['reset', service, RECORDER_ID]) }) {
  if (checked || !packaged) return null;
  let status = null;
  try {
    status = screenStatus();
  } catch {
    status = null;
  }
  if (markChecked() === false) return null; // not saved as done: nothing is reset, and it is tried at a later launch
  if (status === 'granted') return null; // this app records: an old entry does no harm
  const results = {};
  for (const service of ['ScreenCapture', 'Microphone']) results[service] = (await reset(service)) !== null;
  return results;
}

/** Call.md 1.x's id. Installing 2.0 by hand leaves its entries switched on in System Settings, under the same name. */
const OLD_BUNDLE_ID = 'com.videodb.call-md';
const OLD_SERVICES = ['ScreenCapture', 'Microphone', 'Accessibility']; // what 1.x asked for

/**
 * Once: when Call.md 1.x is on this Mac, its permission entries are cleared,
 * so System Settings no longer shows an old "Call.md" switched on while this
 * one asks. The old app and its data stay. Nothing when the old id is this
 * build's own (from 2.0.6). Resolves to true when it cleared them.
 *   checked: it ran before; packaged; markChecked(); found(), reset(): for the tests
 */
async function resetOldApp({ checked, packaged, markChecked, ownId = BUNDLE_ID, found = findOldApp, reset = resetOldEntries }) {
  if (checked || !packaged || ownId === OLD_BUNDLE_ID) return false;
  const present = await found();
  if (markChecked() === false) return false; // not saved as done: nothing is cleared, and it is tried at a later launch
  if (!present) return false;
  await reset();
  return true;
}

const run = (file, args) => new Promise((resolve) => execFile(file, args, { timeout: 5000 }, (error, stdout) => resolve(error ? null : String(stdout))));

/** Whether a 1.x app is on this Mac: Spotlight, else a look in the two Applications folders. */
async function findOldApp({ home = P.userHome(), applications = P.isTestRun() ? path.join(home, 'system-apps') : '/Applications', locate = P.isTestRun() ? async () => '' : run } = {}) {
  P.userPath(home);
  P.userPath(applications);
  const hits = await locate('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == "${OLD_BUNDLE_ID}"`]);
  if (hits && hits.trim()) return true;
  for (const dir of [applications, path.join(home, 'Applications')]) {
    let names = [];
    try {
      names = fs.readdirSync(P.userPath(dir)).filter((n) => n.endsWith('.app') && /call/i.test(n));
    } catch {
      continue;
    }
    for (const n of names) {
      const id = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', P.userPath(path.join(dir, n, 'Contents', 'Info.plist'))]);
      if (id && id.trim() === OLD_BUNDLE_ID) return true;
    }
  }
  return false;
}

async function resetOldEntries() {
  for (const service of OLD_SERVICES) await run('/usr/bin/tccutil', ['reset', service, OLD_BUNDLE_ID]);
}

module.exports = { afterUpdate, resetEarlierBuild, resetOldApp, findOldApp, BUNDLE_ID, OLD_BUNDLE_ID, RECORDER_ID };
